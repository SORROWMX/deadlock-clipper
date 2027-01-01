import http from 'node:http';
import { demoScores } from './demo-query.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import {
  ROOT,
  INSTALL_ROOT,
  DATA_DIR,
  FFMPEG_PATH,
  FFPROBE_PATH,
  getFfmpegVersion,
  probeEncoders,
  probeVideo,
} from './ffprobe.js';
import {
  ensureDataDirs,
  loadAccounts,
  saveAccount,
  deleteAccount,
  normalizeSteamId3,
  checkMatchCache,
} from './deadlock-api.js';
import { analyzeVod, switchMatchPlayer } from './auto-detect.js';
import { createMatchWaiting } from './match-waiting.js';
import { VERSION, latest, newer, portable, stageUpdate } from './updates.js';
import { cleanupUpdates } from './update-cleanup.js';
import {
  exportClip,
  canCopyVideo,
  generateThumbnail,
  generatePreviewClip,
  computePreviewCacheKey,
  isPreviewCached,
  pinCacheFile,
  resolveEncoderId,
  normalizeFps,
  normalizeVolume,
} from './exporter.js';
import {
  isTwitchVodUrl,
  extractTwitchVodId,
  isTwitchClipUrl,
  downloadTwitchClip,
  resolveTwitchVod,
  canonicalTwitchUrl,
  warmSegmentWindow,
  setSegmentDiskCacheMaxBytes,
} from './twitch-vod.js';
import { createCacheMaintenance, scopes } from './cache-maintenance.js';
import { getSettings, saveSettings, getPublicSettings } from './settings.js';
import { detectCapCutInfoAsync, pickUniqueDraftDir, createCapCutDraft, launchCapCut, refineMarkersToKillFrames } from './capcut-export.js';
import { createPreviewQueue } from './preview-queue.js';
import { fileURLToPath } from 'node:url';

const __serverFilename = fileURLToPath(import.meta.url);
const SRC_DIR = path.dirname(__serverFilename);
const MB = 1024 * 1024;
const STARTED_AT = new Date().toISOString();

const BUILD_ID_TTL_MS = 3000;
let cachedBuildId = null;
let cachedBuildIdAt = 0;

let buildIdScan = null;
async function computeSrcBuildId() {
  if (cachedBuildId && Date.now() - cachedBuildIdAt < BUILD_ID_TTL_MS) return cachedBuildId;
  if (!buildIdScan) {
    buildIdScan = scanBuildId().finally(() => { buildIdScan = null; });
  }
  return buildIdScan;
}

async function scanBuildId() {
  const hash = crypto.createHash('sha1');
  try {
    const entries = (await fsp.readdir(SRC_DIR, { withFileTypes: true }))
      .filter((e) => e.isFile() && /\.(js|json)$/i.test(e.name))
      .map((e) => e.name)
      .sort();
    const stats = await Promise.all(entries.map((name) => fsp.stat(path.join(SRC_DIR, name))));
    stats.forEach((st, i) => hash.update(`${entries[i]}:${st.size}:${Math.floor(st.mtimeMs)}\n`));
  } catch (err) {
    console.warn('Build ID scan failed:', err.code);
    return cachedBuildId || 'unknown';
  }
  cachedBuildId = hash.digest('hex').slice(0, 12);
  cachedBuildIdAt = Date.now();
  return cachedBuildId;
}

const BOOT_BUILD_ID = await computeSrcBuildId();

const PORT = Number(process.env.PORT || 3847);
const PUBLIC_DIR = path.join(ROOT, 'public');
const DEFAULT_BROWSE_DIR = path.join(os.homedir(), 'Downloads', 'vide');
const VIDEO_EXTS = new Set(['.mp4', '.ts', '.mkv', '.mov', '.webm', '.m4v', '.flv']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ts': 'video/mp2t',
};

// ---------------------------------------------------------------------------
// Job Store + SSE Broadcaster (replays buffered events so fast jobs never race)
// ---------------------------------------------------------------------------

const jobs = new Map();
let installing = false;
let cleanup;
let startup = portable && process.env.CLIPPER_ROLLBACK !== '1' &&
  process.env.CLIPPER_AUTO_UPDATE !== '0' ? 'checking' : null;
let startupFailed = false;
const JOB_TTL_MS = 60 * 60 * 1000;

function createJob(type) {
  if (installing) throw new Error('Выполняется обновление приложения.');
  const id = crypto.randomBytes(8).toString('hex');
  const controller = new AbortController();
  const job = {
    id,
    type,
    status: 'running',
    events: [],
    clients: new Set(),
    controller,
    signal: controller.signal,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    result: null,
    error: null,
  };
  jobs.set(id, job);
  return job;
}

function sendSse(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // client disconnected
  }
}

function emitJobEvent(job, event, data) {
  // Ignore stray progress/done/error emissions after a job was explicitly cancelled
  if (job.status !== 'running' && event !== 'cancelled') {
    return;
  }
  job.updatedAt = Date.now();
  // Keep latest progress compact to avoid unbounded memory
  if (event === 'progress') {
    const last = job.events[job.events.length - 1];
    if (last && last.event === 'progress' && last.data.stage === data.stage && last.data.clipId === data.clipId) {
      last.data = data;
    } else {
      job.events.push({ event, data });
    }
  } else {
    job.events.push({ event, data });
  }
  if (event === 'done') {
    job.status = 'done';
    job.result = data;
  } else if (event === 'error') {
    job.status = 'error';
    job.error = data?.message || String(data);
  } else if (event === 'cancelled') {
    job.status = 'cancelled';
    job.error = data?.message || 'Задача отменена пользователем';
  }
  const isTerminal = event === 'done' || event === 'error' || event === 'cancelled';
  for (const res of job.clients) {
    sendSse(res, event, data);
    if (isTerminal) {
      try { res.end(); } catch {}
    }
  }
  if (isTerminal) {
    job.clients.clear();
  }
}

function cancelJob(job) {
  if (!job || job.status !== 'running') {
    return { ok: false, jobId: job?.id, status: job?.status || 'unknown' };
  }
  job.controller.abort();
  emitJobEvent(job, 'cancelled', { message: 'Задача отменена пользователем' });
  return { ok: true, jobId: job.id, status: 'cancelled' };
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (job.status !== 'running' && now - job.updatedAt > JOB_TTL_MS) {
      jobs.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS, HEAD');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length, X-Preview-Duration');
}

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg']);
const GZIP_MIN_BYTES = 1024;
const staticGzipCache = new Map(); // fullPath -> { size, mtimeMs, etag, gzipBuf }

// Module-scope LRU cache for visually snapped preview markers (key -> result[])
const PREVIEW_MARKERS_CACHE_MAX = 100;
const previewMarkersCache = new Map();

function getCachedPreviewMarkers(cacheKey) {
  if (!previewMarkersCache.has(cacheKey)) return null;
  const val = previewMarkersCache.get(cacheKey);
  previewMarkersCache.delete(cacheKey);
  previewMarkersCache.set(cacheKey, val);
  return val;
}

function setCachedPreviewMarkers(cacheKey, markers) {
  if (previewMarkersCache.has(cacheKey)) previewMarkersCache.delete(cacheKey);
  previewMarkersCache.set(cacheKey, markers);
  while (previewMarkersCache.size > PREVIEW_MARKERS_CACHE_MAX) {
    const oldest = previewMarkersCache.keys().next().value;
    if (oldest === undefined) break;
    previewMarkersCache.delete(oldest);
  }
}

function acceptsGzip(req) {
  const ae = req?.headers?.['accept-encoding'];
  return typeof ae === 'string' && /\bgzip\b/i.test(ae);
}

function sendJson(res, status, payload, req = null) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  if (raw.length >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    zlib.gzip(raw, { level: 4 }, (err, gz) => {
      if (err) {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': raw.length,
          'Cache-Control': 'no-store',
        });
        res.end(raw);
        return;
      }
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Vary': 'Accept-Encoding',
        'Content-Length': gz.length,
        'Cache-Control': 'no-store',
      });
      res.end(gz);
    });
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': raw.length,
    'Cache-Control': 'no-store',
  });
  res.end(raw);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Слишком большой размер запроса');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function sanitizeVideoPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('Не указан путь к видеофайлу');
  }
  const resolved = path.resolve(rawPath);
  const ext = path.extname(resolved).toLowerCase();
  if (!VIDEO_EXTS.has(ext)) {
    throw new Error(`Неподдерживаемое расширение видео: ${ext || '(нет)'}`);
  }
  cache.keepClip(resolved);
  return resolved;
}

function getContentTypeForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

async function streamFileWithRange(req, res, filePath, extraHeaders = {}) {
  res.once('close', pinCacheFile(filePath));
  let stat;
  try {
    stat = await fsp.stat(filePath);
    if (!stat.isFile()) {
      sendJson(res, 404, { error: 'Файл не найден' });
      return;
    }
  } catch {
    sendJson(res, 404, { error: 'Файл недоступен или не существует' });
    return;
  }

  const total = stat.size;
  const contentType = getContentTypeForFile(filePath);
  const rangeHeader = req.headers.range;

  if (!rangeHeader) {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      ...extraHeaders,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeFile(res, filePath, { highWaterMark: 1024 * 1024 });
    return;
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    res.writeHead(416, { 'Content-Range': `bytes */${total}` });
    res.end();
    return;
  }

  let start;
  let end;
  if (match[1] === '' && match[2] !== '') {
    const suffixLen = Number(match[2]);
    start = Math.max(0, total - suffixLen);
    end = total - 1;
  } else {
    start = match[1] === '' ? 0 : Number(match[1]);
    end = match[2] === '' ? Math.min(total - 1, start + 16 * 1024 * 1024 - 1) : Number(match[2]);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
    res.writeHead(416, { 'Content-Range': `bytes */${total}` });
    res.end();
    return;
  }
  end = Math.min(end, total - 1);
  const chunkSize = end - start + 1;

  res.writeHead(206, {
    'Content-Type': contentType,
    'Content-Range': `bytes ${start}-${end}/${total}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': chunkSize,
    'Cache-Control': 'no-cache',
    ...extraHeaders,
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  pipeFile(res, filePath, { start, end, highWaterMark: 1024 * 1024 });
}

function pipeFile(res, filePath, options) {
  if (res.destroyed) return;
  const stream = fs.createReadStream(filePath, options);
  res.once('close', () => stream.destroy());
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

async function streamVideoWithRange(req, res, rawPath, extraHeaders = {}) {
  let filePath;
  try {
    filePath = sanitizeVideoPath(rawPath);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }
  await streamFileWithRange(req, res, filePath, extraHeaders);
}

async function serveStatic(req, res, pathname) {
  const safeRel = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(safeRel);
  } catch {
    sendJson(res, 400, { error: 'Bad URL' });
    return;
  }
  const normalized = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, `.${path.sep}${normalized}`);
  if (!fullPath.startsWith(PUBLIC_DIR + path.sep) && fullPath !== path.join(PUBLIC_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(fullPath);
    if (!stat.isFile()) {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }
  } catch {
    sendJson(res, 404, { error: 'Not Found' });
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const contentType = getContentTypeForFile(fullPath);
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const cacheControl = ['.html', '.css', '.js'].includes(ext) ? 'no-cache' : 'public, max-age=60';

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, {
      'ETag': etag,
      'Cache-Control': cacheControl,
      'Vary': 'Accept-Encoding',
    });
    res.end();
    return;
  }

  if (COMPRESSIBLE_EXTS.has(ext) && stat.size >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    let entry = staticGzipCache.get(fullPath);
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      const raw = await fsp.readFile(fullPath);
      const gzipBuf = await new Promise((resolve, reject) => {
        zlib.gzip(raw, { level: 6 }, (err, out) => (err ? reject(err) : resolve(out)));
      });
      entry = { size: stat.size, mtimeMs: stat.mtimeMs, etag, gzipBuf };
      staticGzipCache.set(fullPath, entry);
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Content-Length': entry.gzipBuf.length,
      'ETag': etag,
      'Cache-Control': cacheControl,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(entry.gzipBuf);
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'ETag': etag,
    'Cache-Control': cacheControl,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(fullPath).pipe(res);
}

function getDefaultBrowseDir() {
  if (fs.existsSync(DEFAULT_BROWSE_DIR)) return DEFAULT_BROWSE_DIR;
  const downloads = path.join(os.homedir(), 'Downloads');
  if (fs.existsSync(downloads)) return downloads;
  return os.homedir();
}

function defaultOutputDirForVideo(videoPath) {
  if (isTwitchVodUrl(videoPath)) {
    const downloads = path.join(os.homedir(), 'Downloads');
    const baseDir = fs.existsSync(downloads) ? downloads : ROOT;
    const match = String(videoPath).match(/(\d{6,})/);
    return path.join(baseDir, `deadlock_twitch_${match ? match[1] : 'vod'}_clips`);
  }
  const dir = path.dirname(videoPath);
  const base = path.parse(videoPath).name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim()
    .slice(0, 60) || 'clips';
  return path.join(dir, `${base}_clips`);
}

let cacheReaders = 0;
const cache = createCacheMaintenance({
  busy: () => cacheReaders > 0 || installing || waiting.busy() ||
    [...jobs.values()].some(job => job.status === 'running'),
});

const requestPreview = createPreviewQueue();

async function servePreview(req, res, rawTarget, startS, endS, padS, background) {
  if (res.destroyed) return;
  if (!rawTarget || ![startS, endS, padS].every(Number.isFinite) || endS <= startS) {
    sendJson(res, 400, { error: 'Требуются корректные videoPath, start и end' });
    return;
  }
  const vodId = extractTwitchVodId(rawTarget);
  let videoPath;
  try {
    videoPath = vodId ? rawTarget : sanitizeVideoPath(rawTarget);
  } catch (error) {
    sendJson(res, 400, { error: error.message });
    return;
  }

  const opts = { videoPath, startS, endS, padS, isRemote: Boolean(vodId), vodId,
    cacheKeyBase: vodId ? `twitch|${vodId}` : '' };
  const reader = new AbortController();
  const disconnect = () => reader.abort();
  res.once('close', disconnect);
  try {
    const keyInfo = await computePreviewCacheKey(opts);
    if (res.destroyed) return;
    res.once('close', pinCacheFile(keyInfo.outPath));
    let preview;
    if (await isPreviewCached(opts, keyInfo)) {
      preview = { outputPath: keyInfo.outPath, durationS: keyInfo.durationS };
      const now = new Date();
      await fsp.utimes(preview.outputPath, now, now).catch(error => {
        console.warn('Не удалось обновить время доступа к предпросмотру', error.code);
      });
    } else {
      preview = await requestPreview(keyInfo.key, async (signal, promoteSignal) => {
        const input = vodId ? (await resolveTwitchVod(rawTarget, { signal })).hlsUrl : videoPath;
        return generatePreviewClip({ ...opts, videoPath: input, signal, background, promoteSignal });
      }, { background, signal: reader.signal });
    }
    if (res.destroyed) return;
    if (background) {
      sendJson(res, 200, { ok: true, cached: true });
    } else {
      await streamVideoWithRange(req, res, preview.outputPath, {
        'X-Preview-Duration': String(preview.durationS),
      });
    }
  } catch (error) {
    if (res.destroyed) return;
    const status = background || error.code === 'PREVIEW_BUSY' ? 503 : error.code === 'ENOENT' ? 404 : 500;
    sendJson(res, status, { ok: false, cached: false, error: error.message });
  } finally {
    res.off('close', disconnect);
  }
}

// ---------------------------------------------------------------------------
// Route Handler
// ---------------------------------------------------------------------------

async function installRelease(version, res) {
  installing = true;
  waiting.stop();
  try {
    await cleanup;
    const id = await stageUpdate(version, { automatic: !res });
    await new Promise((resolve, reject) => {
      process.send({ type: 'activate', id }, error => error ? reject(error) : resolve());
    });
  } catch (error) {
    installing = false;
    await waiting.start().catch(err => console.error(err.message));
    throw error;
  }
  if (res) sendJson(res, 202, { restarting: true, startedAt: STARTED_AT });
  server.close(() => process.exit(75));
  setTimeout(() => process.exit(75), 3000).unref();
}

async function updateOnLaunch() {
  if (!startup) return;
  try {
    const release = await latest(false, 4000);
    if (newer(release.version, VERSION) && !waiting.busy()) {
      startup = 'installing';
      console.log('[update] Installing v' + release.version);
      await installRelease(release.version);
      return;
    }
  } catch (error) {
    startupFailed = true;
    console.warn('[update] Continuing with v' + VERSION, error.message);
  }
  startup = null;
  waiting.resume();
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/version') {
    sendJson(res, 200, { version: VERSION, portable, startup, startupFailed,
      rolledBack: process.env.CLIPPER_ROLLBACK === '1', startedAt: STARTED_AT });
    return;
  }
  if (startup) {
    sendJson(res, 503, { error: 'Приложение запускается. Повторите запрос через несколько секунд.' });
    return;
  }
  if (installing && method !== 'GET' && method !== 'HEAD') {
    sendJson(res, 409, { error: 'Выполняется обновление приложения.' });
    return;
  }
  if (method === 'GET' && pathname === '/api/updates') {
    const release = await latest(url.searchParams.get('manual') === '1');
    sendJson(res, 200, { version: VERSION, portable, release: newer(release.version, VERSION) ? release : null });
    return;
  }
  if (method === 'POST' && pathname === '/api/updates/install') {
    const host = req.headers.host;
    if (!['localhost:' + PORT, '127.0.0.1:' + PORT].includes(host) ||
        req.headers.origin !== 'http://' + host || req.headers['x-clipper-update'] !== 'install') {
      sendJson(res, 403, { error: 'Обновление доступно только из приложения.' });
      return;
    }
    const body = await readJsonBody(req);
    if (!portable || installing || [...jobs.values()].some(j => j.status === 'running') || waiting.busy()) {
      sendJson(res, 409, { error: 'Завершите анализ или экспорт и повторите обновление в установленной сборке.' });
      return;
    }
    try {
      await installRelease(body.version, res);
    } catch (error) {
      sendJson(res, 502, { error: error.message });
    }
    return;
  }

  // GET /api/health
  if (method === 'GET' && pathname === '/api/health') {
    const [ffmpegVersion, encoderInfo, currentBuildId, ok] = await Promise.all([
      getFfmpegVersion(),
      probeEncoders(),
      computeSrcBuildId(),
      Promise.all([fsp.access(FFMPEG_PATH), fsp.access(FFPROBE_PATH)]).then(() => true, () => false),
    ]);
    sendJson(res, 200, {
      ok,
      ffmpegPath: FFMPEG_PATH,
      ffprobePath: FFPROBE_PATH,
      ffmpegVersion: ffmpegVersion || 'missing',
      encoders: encoderInfo.encoders,
      defaultEncoder: encoderInfo.defaultEncoder,
      startedAt: STARTED_AT,
      buildId: BOOT_BUILD_ID,
      currentBuildId,
      stale: BOOT_BUILD_ID !== currentBuildId,
    });
    return;
  }

  // GET /api/settings
  if (method === 'GET' && pathname === '/api/settings') {
    sendJson(res, 200, getPublicSettings());
    return;
  }

  // POST /api/settings
  if (method === 'POST' && pathname === '/api/settings') {
    const body = await readJsonBody(req);
    let saved;
    try {
      saved = await saveSettings({
        segmentCacheMaxMb: body.segmentCacheMaxMb,
        totalCacheMaxMb: body.totalCacheMaxMb,
      });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    await setSegmentDiskCacheMaxBytes(saved.segmentCacheMaxMb * MB);
    await cache.run();
    sendJson(res, 200, { ok: true, ...getPublicSettings() });
    return;
  }

  if (method === 'POST' && pathname === '/api/cache/keep-clip') {
    const { videoPath, startS, endS } = await readJsonBody(req);
    if (typeof videoPath === 'string' && videoPath) {
      const vodId = extractTwitchVodId(videoPath);
      if (!vodId) cache.keepClip(path.resolve(videoPath));
      if (Number.isFinite(startS) && Number.isFinite(endS)) {
        const key = await computePreviewCacheKey({
          videoPath: vodId ? videoPath : sanitizeVideoPath(videoPath), startS, endS,
          isRemote: Boolean(vodId), cacheKeyBase: vodId ? `twitch|${vodId}` : '',
        });
        cache.keepClip(key.outPath);
      }
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/demo') {
    const host = req.headers.host;
    if (!['localhost:' + PORT, '127.0.0.1:' + PORT].includes(host) ||
        req.headers.origin !== 'http://' + host || req.headers['x-clipper-demo'] !== 'score') {
      return sendJson(res, 403, {error:'Только из приложения'});
    }
    const body = await readJsonBody(req, 128 * 1024);
    try {
      sendJson(res, 200, await demoScores(body));
    } catch (err) {
      const match = /^\d{1,15}$/.test(String(body?.matchId)) ? body.matchId : '?';
      console.warn(`[Demo Query] Матч #${match} · ${err.message} · сохранены исходные оценки и таймкоды`);
      sendJson(res, 200, {clips:[], unavailable:true});
    }
    return;
  }

  // GET /api/cache/stats
  if (method === 'GET' && pathname === '/api/cache/stats') {
    const stats = await cache.stats();
    sendJson(res, 200, stats);
    return;
  }

  // POST /api/cache/clear
  if (method === 'POST' && pathname === '/api/cache/clear') {
    const body = await readJsonBody(req);
    const scope = String(body.scope || '').trim().toLowerCase();
    const validScopes = new Set(['all', ...scopes]);
    if (!validScopes.has(scope)) {
      sendJson(res, 400, { error: `Некорректный scope: ${scope || '(пусто)'}` });
      return;
    }

    const cleared = await cache.run(scope);
    const stats = await cache.stats();
    sendJson(res, 200, { ok: true, scope, cleared, stats });
    return;
  }

  // GET /api/accounts
  if (method === 'GET' && pathname === '/api/accounts') {
    const accounts = await loadAccounts();
    sendJson(res, 200, { accounts });
    return;
  }

  // POST /api/accounts
  if (method === 'POST' && pathname === '/api/accounts') {
    const body = await readJsonBody(req);
    let cleanId;
    try {
      cleanId = normalizeSteamId3(body.steamId3);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    const accounts = await saveAccount({
      steamId3: cleanId,
      name: body.name,
    });
    const account = accounts.find((a) => a.steamId3 === cleanId) || null;
    sendJson(res, 200, { ok: true, account, accounts });
    return;
  }

  // DELETE /api/accounts/:steamId3
  if (method === 'DELETE' && pathname.startsWith('/api/accounts/')) {
    const rawId = decodeURIComponent(pathname.slice('/api/accounts/'.length));
    const accounts = await deleteAccount(rawId);
    sendJson(res, 200, { accounts });
    return;
  }

  // GET /api/browse?dir=...
  if (method === 'GET' && pathname === '/api/browse') {
    const requested = url.searchParams.get('dir');
    const dir = requested ? path.resolve(requested) : getDefaultBrowseDir();

    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      sendJson(res, 400, { error: `Не удалось открыть папку: ${err.message}` });
      return;
    }

    const dirs = [];
    const files = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.push({ name: entry.name, path: fullPath });
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!VIDEO_EXTS.has(ext)) continue;
        try {
          const stat = await fsp.stat(fullPath);
          files.push({
            name: entry.name,
            path: fullPath,
            sizeBytes: stat.size,
            modified: stat.mtime.toISOString(),
          });
        } catch {
          // skip unreadable file
        }
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    files.sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified));

    const parentRaw = path.dirname(dir);
    const parent = parentRaw !== dir ? parentRaw : null;
    sendJson(res, 200, { dir, parent, dirs, files }, req);
    return;
  }

  // GET /api/check-match?matchId=...
  if (method === 'GET' && pathname === '/api/check-match') {
    const rawMatchId = String(url.searchParams.get('matchId') || '').replace(/\D+/g, '').trim();
    if (!rawMatchId) {
      sendJson(res, 400, { error: 'Укажите корректный числовой Match ID' });
      return;
    }
    try {
      const status = await checkMatchCache(rawMatchId);
      sendJson(res, 200, status);
    } catch (err) {
      sendJson(res, err?.status || 502, { code: err?.code, error: err?.message || 'Ошибка проверки кэша матча' });
    }
    return;
  }

  const waitingRoute = pathname.match(/^\/api\/waiting\/([a-f0-9-]{36})$/i);
  if (waitingRoute && (method === 'GET' || method === 'DELETE')) {
    await waitingStarted;
    const id = waitingRoute[1];
    if (method === 'DELETE') {
      await waiting.cancel(id);
      sendJson(res, 200, { ok: true });
    } else {
      const state = waiting.get(id);
      if (!state) sendJson(res, 404, { error: 'Очередь ожидания не найдена' });
      else sendJson(res, 200, state, req);
    }
    return;
  }

  // POST /api/analyze
  if (method === 'POST' && pathname === '/api/analyze') {
    const body = await readJsonBody(req);
    const rawTarget = String(body.videoPath || body.twitchUrl || '').trim();
    if (!rawTarget) {
      sendJson(res, 400, { error: 'Не указан путь к видео или ссылка на Twitch VOD' });
      return;
    }

    let targetInput = rawTarget;
    if (!isTwitchVodUrl(rawTarget)) {
      try {
        targetInput = sanitizeVideoPath(rawTarget);
        await fsp.access(targetInput, fs.constants.R_OK);
      } catch (err) {
        sendJson(res, err?.code === 'ENOENT' ? 404 : 400, { error: err.message });
        return;
      }
    }

    if (body.steamId3 && String(body.steamId3).trim()) {
      try {
        body.steamId3 = normalizeSteamId3(body.steamId3);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
    }

    const job = createJob('analyze');
    sendJson(res, 202, { jobId: job.id });

    (async () => {
      try {
        const timing = {
          mergeGapS: body.mergeGapS ?? 9,
          prePadS: body.prePadS ?? 6,
          postPadS: body.postPadS ?? 3,
        };
        const result = await analyzeVod({
          videoPath: targetInput,
          steamId3: body.steamId3,
          matchId: body.matchId,
          ...timing,
          queueMissing: true,
          forceAutoDetect: Boolean(body.forceAutoDetect),
          forceRefetch: Boolean(body.forceRefetch),
          forceRecalibrate: Boolean(body.forceRecalibrate),
          allowSteam: Boolean(body.allowSteam),
          signal: job.signal,
          onProgress: (payload) => emitJobEvent(job, 'progress', payload),
          onMatch: (payload) => emitJobEvent(job, 'match_done', payload),
        });
        if (job.signal.aborted || job.status !== 'running') return;
        if (result.pendingMatchIds?.length && result.detectedSteamId3) {
          try {
            await waitingStarted;
            result.waitingId = await waiting.create({
              videoPath: result.videoPath, steamId3: result.detectedSteamId3, ...timing,
            }, result.pendingMatchIds);
            result.warning = result.warningWithoutPending ?? null;
          } catch (error) {
            console.warn('Cannot save pending matches:', error.message);
            result.warning = [result.warning, 'Не удалось сохранить очередь. Фоновая проверка не запущена.']
              .filter(Boolean).join(' ');
            result.pendingMatchIds = [];
          }
          if (job.signal.aborted || job.status !== 'running') {
            if (result.waitingId) await waiting.cancel(result.waitingId);
            return;
          }
        }
        emitJobEvent(job, 'done', { result });
      } catch (err) {
        if (err?.code === 'JOB_CANCELLED' || job.signal.aborted || job.status !== 'running') {
          if (job.status === 'running') {
            emitJobEvent(job, 'cancelled', { message: 'Задача отменена пользователем' });
          }
          return;
        }
        emitJobEvent(job, 'error', {
          code: err?.code || null,
          message: err?.message || String(err),
        });
      }
    })();
    return;
  }

  // POST /api/switch-player (instant 0-API-hit roster switch from cached match metadata)
  if (method === 'POST' && pathname === '/api/switch-player') {
    const body = await readJsonBody(req);
    const rawTarget = String(body.videoPath || body.twitchUrl || '').trim();
    if (!rawTarget || !body.matchId || !body.steamId3) {
      sendJson(res, 400, { error: 'Требуются videoPath, matchId и steamId3' });
      return;
    }
    try {
      const result = await switchMatchPlayer({
        videoPath: rawTarget,
        matchId: body.matchId,
        steamId3: body.steamId3,
        offsetS: body.offsetS,
        offsetTable: body.offsetTable,
        prePadS: body.prePadS ?? 6,
        postPadS: body.postPadS ?? 3,
        mergeGapS: body.mergeGapS ?? 9,
        linkTwitchLogin: Boolean(body.linkTwitchLogin),
      });
      sendJson(res, 200, result, req);
    } catch (err) {
      const code = err?.status || 400;
      sendJson(res, code, { error: err?.message || 'Не удалось переключить игрока' });
    }
    return;
  }

  // Keep the request open so the client can cancel speculative work.
  if (method === 'POST' && pathname === '/api/preview/prefetch') {
    const body = await readJsonBody(req);
    const rawTarget = String(body.videoPath || (body.vodId ? canonicalTwitchUrl(body.vodId) : '')).trim();
    await servePreview(req, res, rawTarget, Number(body.start), Number(body.end), Number(body.pad || 0), true);
    return;
  }

async function runBatchExport({
  job,
  clips,
  renderIndices,
  exported,
  rawTarget,
  targetInput,
  outputDir,
  preset,
  encoderReq,
  quality,
  fps,
  volume,
  isTwitch,
  labelPrefix = 'Рендер',
  maxPercent = 99,
}) {
  let ffmpegInput = targetInput;
  let isMpegTs = false;
  let sourceFps = 0;
  let sourceDurationS = 0;
  let twitchVodId = null;

  if (isTwitch) {
    emitJobEvent(job, 'progress', {
      stage: 'export',
      percent: 1,
      message: `${labelPrefix}: получение потока Twitch VOD...`,
    });
    const vod = await resolveTwitchVod(targetInput, { signal: job.signal });
    ffmpegInput = vod.hlsUrl;
    twitchVodId = vod.vodId;
    isMpegTs = true;
    sourceFps = vod.fps || 0;
  } else {
    const videoProbe = await probeVideo(targetInput);
    isMpegTs = /mpegts/i.test(videoProbe?.format || '');
    sourceFps = videoProbe?.fps || 0;
    sourceDurationS = videoProbe?.durationS || 0;
  }

  const encoderUsed = renderIndices.every(i => canCopyVideo(
    preset, sourceFps, fps, Number(clips[i].vodStartS), Number(clips[i].vodEndS), sourceDurationS
  ))
    ? 'copy'
    : await resolveEncoderId(encoderReq);

  await fsp.mkdir(outputDir, { recursive: true });
  const isGpuEncoder = encoderUsed === 'h264_nvenc' || encoderUsed === 'h264_amf' || encoderUsed === 'h264_qsv';
  const exportConcurrency = isGpuEncoder && renderIndices.length >= 2 ? 2 : 1;
  const perClipPct = new Array(clips.length).fill(0);
  for (let i = 0; i < clips.length; i++) {
    if (exported[i]) perClipPct[i] = 100;
  }
  const failures = new Array(clips.length);
  let nextPos = 0;
  let completedCount = clips.length - renderIndices.length;
  const activeIndices = new Set();

  const emitOverall = (activeIdx) => {
    if (job.signal.aborted || job.status !== 'running') return;
    const sumPct = perClipPct.reduce((a, b) => a + b, 0);
    const overall = Math.min(maxPercent, Math.round(sumPct / clips.length));
    const activeCount = activeIndices.size;
    const message = activeCount > 1
      ? `${labelPrefix}: готово ${completedCount}/${clips.length}, в работе ${activeCount} (${overall}%) — ${encoderUsed}`
      : `${labelPrefix}: ${Math.min(clips.length, completedCount + 1)}/${clips.length} (${overall}%) — ${encoderUsed}`;
    emitJobEvent(job, 'progress', {
      stage: 'export',
      percent: overall,
      current: Math.min(clips.length, completedCount + Math.max(1, activeCount)),
      total: clips.length,
      clipId: clips[activeIdx]?.id,
      message,
    });
  };

  const runWorker = async () => {
    while (true) {
      if (job.signal.aborted || job.status !== 'running') return;
      const pos = nextPos++;
      if (pos >= renderIndices.length) return;
      const i = renderIndices[pos];
      const clip = clips[i];
      activeIndices.add(i);

      // Gently warm the next Twitch clip's .ts segment while rendering current clip
      if (isTwitch && twitchVodId && pos + exportConcurrency < renderIndices.length) {
        const ahead = clips[renderIndices[pos + exportConcurrency]];
        const aStart = Math.max(0, Number(ahead.vodStartS) || 0);
        const aDur = Math.max(1, (Number(ahead.vodEndS) || aStart + 9) - aStart);
        warmSegmentWindow(twitchVodId, aStart, aDur + 0.5, { signal: job.signal })
          .catch(err => {
            if (!job.signal.aborted) console.warn('Twitch prefetch failed:', err.code || err.name);
          });
      }

      emitOverall(i);
      let resClip;
      try {
        resClip = await exportClip({
          videoPath: ffmpegInput,
          outputDir,
          clip,
          preset,
          encoder: encoderUsed,
          quality,
          fps,
          volume,
          sourceFps,
          sourceDurationS,
          isMpegTs,
          isRemote: isTwitch,
          vodId: twitchVodId,
          signal: job.signal,
          onProgress: (clipPct) => {
            perClipPct[i] = clipPct;
            emitOverall(i);
          },
        });
      } catch (error) {
        if (job.signal.aborted || job.status !== 'running') return;
        failures[i] = { clipId: clip.id, message: error?.message || String(error) };
        emitJobEvent(job, 'clip_error', failures[i]);
        continue;
      } finally {
        activeIndices.delete(i);
        perClipPct[i] = 100;
        completedCount++;
      }

      if (job.signal.aborted || job.status !== 'running') return;
      exported[i] = resClip;
      emitJobEvent(job, 'clip_done', {
        clipId: resClip.clipId,
        outputPath: resClip.outputPath,
        sizeBytes: resClip.sizeBytes,
        durationS: resClip.durationS,
        renderMs: resClip.renderMs,
        url: resClip.url,
      });
    }
  };

  const results = await Promise.allSettled(Array.from({ length: exportConcurrency }, () => runWorker()));
  const workerError = results.find(result => result.status === 'rejected');
  if (workerError) throw workerError.reason;
  return { encoderUsed, failed: failures.filter(Boolean) };
}

  // GET /api/capcut/status
  if (method === 'GET' && pathname === '/api/capcut/status') {
    const info = await detectCapCutInfoAsync();
    sendJson(res, 200, {
      available: info.available,
      draftRoot: info.draftRoot,
      exePath: info.exePath,
      draftCount: info.draftCount,
    });
    return;
  }

  // POST /api/export/capcut
  if (method === 'POST' && pathname === '/api/export/capcut') {
    const body = await readJsonBody(req);
    const rawTarget = String(body.videoPath || body.twitchUrl || '').trim();
    const clips = Array.isArray(body.clips) ? body.clips : [];
    if (clips.length === 0) {
      sendJson(res, 400, { error: 'Не выбрано ни одного клипа для CapCut' });
      return;
    }

    const isTwitch = rawTarget ? isTwitchVodUrl(rawTarget) : false;
    let targetInput = rawTarget;
    if (rawTarget && !isTwitch) {
      try {
        targetInput = sanitizeVideoPath(rawTarget);
        await fsp.access(targetInput, fs.constants.R_OK);
      } catch (err) {
        sendJson(res, err?.code === 'ENOENT' ? 404 : 400, { error: err.message });
        return;
      }
    }

    const preset = String(body.preset || 'blur_bg');
    const encoderReq = String(body.encoder || 'auto');
    const quality = String(body.quality || 'balanced');
    const fps = normalizeFps(body.fps, 60);
    const volume = normalizeVolume(body.volume, 100);
    const includeMarkers = body.includeMarkers !== false;
    const capcut = await detectCapCutInfoAsync();
    const fallbackOutDir = body.outputDir && String(body.outputDir).trim()
      ? path.resolve(String(body.outputDir).trim())
      : (rawTarget ? defaultOutputDirForVideo(targetInput) : path.join(os.homedir(), 'Downloads', 'deadlock_capcut_clips'));
    const targetDraftRoot = capcut.rootMetaPath && capcut.draftRoot ? capcut.draftRoot : fallbackOutDir;
    const matchTag = clips[0]?.matchId && String(clips[0].matchId) !== 'clip' ? `_${clips[0].matchId}` : '';
    const rawProjectName = String(body.projectName || '').trim()
      || `Deadlock${matchTag}_${new Date().toISOString().slice(0, 10)}`;

    const job = createJob('capcut');
    sendJson(res, 202, { jobId: job.id });

    (async () => {
      const totalStartedAt = Date.now();
      try {
        const { draftName, draftDir } = await pickUniqueDraftDir(targetDraftRoot, rawProjectName);
        const mediaDir = path.join(draftDir, 'media');
        await fsp.mkdir(draftDir, { recursive: true });

        const needsRender = [];
        const exported = new Array(clips.length);
        for (let i = 0; i < clips.length; i++) {
          const c = clips[i];
          const existing = c.exportedPath ? path.resolve(String(c.exportedPath)) : '';
          let st = null;
          if (existing) {
            st = await fsp.stat(existing).catch(() => null);
          }
          if (st && st.isFile() && st.size > 0) {
            exported[i] = {
              clipId: c.id,
              outputPath: existing,
              filename: path.basename(existing),
              sizeBytes: st.size,
              durationS: Math.max(0.5, (Number(c.vodEndS) || 0) - (Number(c.vodStartS) || 0)) || 5,
              reused: true,
              url: `/api/output?path=${encodeURIComponent(existing)}`,
            };
          } else {
            needsRender.push(i);
          }
        }

        let encoderUsed = 'reused';
        if (needsRender.length > 0) {
          if (!rawTarget) {
            throw new Error('Не указан путь к видео для рендера недостающих клипов');
          }
          const batchRes = await runBatchExport({
            job,
            clips,
            renderIndices: needsRender,
            exported,
            rawTarget,
            targetInput,
            outputDir: mediaDir,
            preset,
            encoderReq,
            quality,
            fps,
            volume,
            isTwitch,
            labelPrefix: 'Рендер для CapCut',
            maxPercent: 95,
          });
          encoderUsed = batchRes.encoderUsed;
          if (job.signal.aborted || job.status !== 'running') return;
          if (batchRes.failed.length) {
            emitJobEvent(job, 'done', {
              capcutIncomplete: true,
              exported: exported.filter(Boolean),
              failed: batchRes.failed,
              total: clips.length,
              totalMs: Date.now() - totalStartedAt,
              outputDir: mediaDir,
              encoderUsed,
            });
            return;
          }
        } else {
          for (const resClip of exported) {
            emitJobEvent(job, 'clip_done', {
              clipId: resClip.clipId,
              outputPath: resClip.outputPath,
              sizeBytes: resClip.sizeBytes,
              durationS: resClip.durationS,
              renderMs: 0,
              url: resClip.url,
            });
          }
        }

        if (job.signal.aborted || job.status !== 'running') return;

        emitJobEvent(job, 'progress', {
          stage: 'capcut',
          percent: 97,
          message: `Сборка проекта CapCut «${draftName}»...`,
        });

        const draftClips = clips.map((c, i) => ({
          ...c,
          filePath: exported[i]?.outputPath,
          durationS: exported[i]?.durationS,
        }));

        const draft = await createCapCutDraft({
          projectName: draftName,
          clips: draftClips,
          draftRoot: targetDraftRoot,
          draftDir,
          rootMetaPath: capcut.rootMetaPath,
          sourceWidth: body.sourceWidth,
          sourceHeight: body.sourceHeight,
          preset,
          fps,
          includeMarkers,
          registerInCapCut: Boolean(capcut.rootMetaPath),
          signal: job.signal,
        });

        let capcutLaunch = { launched: false, alreadyRunning: false, reason: 'skipped' };
        if (draft.registeredInCapCut && body.autoLaunch !== false && capcut.exePath) {
          capcutLaunch = await launchCapCut(capcut.exePath);
        }

        const totalMs = Date.now() - totalStartedAt;
        emitJobEvent(job, 'done', {
          draftDir: draft.draftDir,
          draftName: draft.draftName,
          edlPath: draft.edlPath,
          clipCount: draft.clipCount,
          markerCount: draft.markerCount,
          totalDurationS: draft.totalDurationS,
          registeredInCapCut: draft.registeredInCapCut,
          registrationWarning: draft.registrationWarning,
          capcutLaunch,
          failed: [],
          total: clips.length,
          exported: exported.filter(Boolean),
          totalMs,
          encoderUsed,
          outputDir: draft.draftDir,
        });
      } catch (err) {
        if (err?.code === 'JOB_CANCELLED' || job.signal.aborted || job.status !== 'running') {
          if (job.status === 'running') {
            emitJobEvent(job, 'cancelled', { message: 'Задача отменена пользователем' });
          }
          return;
        }
        emitJobEvent(job, 'error', { message: err?.message || String(err) });
      }
    })();
    return;
  }

  // POST /api/export
  if (method === 'POST' && pathname === '/api/export') {
    const body = await readJsonBody(req);
    const rawTarget = String(body.videoPath || body.twitchUrl || '').trim();
    if (!rawTarget) {
      sendJson(res, 400, { error: 'Не указан путь к видео или ссылка на Twitch VOD' });
      return;
    }

    const isTwitch = isTwitchVodUrl(rawTarget);
    let targetInput = rawTarget;
    if (!isTwitch) {
      try {
        targetInput = sanitizeVideoPath(rawTarget);
        await fsp.access(targetInput, fs.constants.R_OK);
      } catch (err) {
        sendJson(res, err?.code === 'ENOENT' ? 404 : 400, { error: err.message });
        return;
      }
    }

    const clips = Array.isArray(body.clips) ? body.clips : [];
    if (clips.length === 0) {
      sendJson(res, 400, { error: 'Не выбрано ни одного клипа для экспорта' });
      return;
    }

    const outputDir = body.outputDir && String(body.outputDir).trim()
      ? path.resolve(String(body.outputDir).trim())
      : defaultOutputDirForVideo(targetInput);

    const preset = String(body.preset || 'blur_bg');
    const encoderReq = String(body.encoder || 'auto');
    const quality = String(body.quality || 'balanced');
    const fps = normalizeFps(body.fps, 60);
    const volume = normalizeVolume(body.volume, 100);

    const job = createJob('export');
    sendJson(res, 202, { jobId: job.id });

    (async () => {
      const totalStartedAt = Date.now();
      try {
        const exported = new Array(clips.length);
        const renderIndices = clips.map((_, i) => i);
        const { encoderUsed, failed } = await runBatchExport({
          job,
          clips,
          renderIndices,
          exported,
          rawTarget,
          targetInput,
          outputDir,
          preset,
          encoderReq,
          quality,
          fps,
          volume,
          isTwitch,
          labelPrefix: 'Рендер',
          maxPercent: 99,
        });

        if (job.signal.aborted || job.status !== 'running') return;
        const totalMs = Date.now() - totalStartedAt;
        emitJobEvent(job, 'done', {
          outputDir,
          exported: exported.filter(Boolean),
          failed,
          total: clips.length,
          totalMs,
          encoderUsed,
        });
      } catch (err) {
        if (err?.code === 'JOB_CANCELLED' || job.signal.aborted || job.status !== 'running') {
          if (job.status === 'running') {
            emitJobEvent(job, 'cancelled', { message: 'Задача отменена пользователем' });
          }
          return;
        }
        emitJobEvent(job, 'error', { message: err?.message || String(err) });
      }
    })();
    return;
  }

  // POST /api/jobs/:jobId/cancel
  const cancelMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9_-]+)\/cancel$/);
  if (method === 'POST' && cancelMatch) {
    const job = jobs.get(cancelMatch[1]);
    if (!job) {
      sendJson(res, 404, { error: 'Задача не найдена' });
      return;
    }
    const result = cancelJob(job);
    sendJson(res, 200, result);
    return;
  }

  // GET /api/jobs/:jobId/events (SSE)
  const sseMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9_-]+)\/events$/);
  if (method === 'GET' && sseMatch) {
    const job = jobs.get(sseMatch[1]);
    if (!job) {
      sendJson(res, 404, { error: 'Задача не найдена' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    // Replay buffered events so client never misses events from fast jobs
    for (const ev of job.events) {
      sendSse(res, ev.event, ev.data);
    }

    if (job.status !== 'running') {
      res.end();
      return;
    }

    job.clients.add(res);
    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch {}
    }, 15_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      job.clients.delete(res);
    });
    return;
  }

  // GET /api/jobs/:jobId (convenience JSON snapshot)
  const jobMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9_-]+)$/);
  if (method === 'GET' && jobMatch) {
    const job = jobs.get(jobMatch[1]);
    if (!job) {
      sendJson(res, 404, { error: 'Задача не найдена' });
      return;
    }
    sendJson(res, 200, {
      id: job.id,
      type: job.type,
      status: job.status,
      result: job.result,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    }, req);
    return;
  }

  // GET /api/thumb?videoPath=...&t=...&w=480
  if ((method === 'GET' || method === 'HEAD') && pathname === '/api/thumb') {
    const rawVideoPath = url.searchParams.get('videoPath') || '';
    const vodIdParam = url.searchParams.get('vodId') || '';
    const rawTarget = rawVideoPath || (vodIdParam ? canonicalTwitchUrl(vodIdParam) : '');
    const t = Number(url.searchParams.get('t') || 0);
    const w = Number(url.searchParams.get('w') || 480);

    const vodId = extractTwitchVodId(rawTarget);
    let videoPath;
    try {
      videoPath = vodId ? rawTarget : sanitizeVideoPath(rawTarget);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    if (res.destroyed) return;
    const reader = new AbortController();
    const disconnect = () => reader.abort();
    res.once('close', disconnect);
    let thumbFile;
    try {
      thumbFile = await generateThumbnail({
        videoPath, timeS: t, width: w, signal: reader.signal,
        isRemote: Boolean(vodId), vodId, cacheKeyBase: vodId ? `twitch|${vodId}` : '',
        resolveInput: vodId ? async signal => (await resolveTwitchVod(rawTarget, { signal })).hlsUrl : null,
      });
    } catch (err) {
      if (res.destroyed) return;
      const code = err?.code === 'ENOENT' ? 404 : err?.code === 'PREVIEW_BUSY' ? 503 : 500;
      sendJson(res, code, { error: err?.message || 'Ошибка генерации превью' });
      return;
    } finally {
      res.off('close', disconnect);
    }
    if (res.destroyed) return;
    res.once('close', pinCacheFile(thumbFile));
    const stat = await fsp.stat(thumbFile);
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': stat.size,
      'Cache-Control': 'public, max-age=86400, immutable',
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    pipeFile(res, thumbFile);
    return;
  }

  // POST /api/preview/markers
  if (method === 'POST' && pathname === '/api/preview/markers') {
    const body = await readJsonBody(req);
    const rawVideoPath = String(body.videoPath || '').trim();
    const vodIdParam = String(body.vodId || '').trim();
    const rawTarget = rawVideoPath || (vodIdParam ? canonicalTwitchUrl(vodIdParam) : '');
    const startS = Number(body.start);
    const endS = Number(body.end);
    const padS = Number(body.pad || 0);
    const rawMarkers = Array.isArray(body.markers) ? body.markers.slice(0, 20) : [];

    if (!rawTarget || !Number.isFinite(startS) || !Number.isFinite(endS) || endS <= startS) {
      sendJson(res, 400, { error: 'Некорректные параметры videoPath/start/end' });
      return;
    }

    const sanitized = rawMarkers
      .map((m) => ({
        _relS: Number(m?.relS),
        title: String(m?.label || '').slice(0, 48),
      }))
      .filter((m) => Number.isFinite(m._relS) && m._relS >= 0);

    if (sanitized.length === 0) {
      sendJson(res, 200, { ok: true, ready: true, cached: true, markers: [] });
      return;
    }

    let keyInfo;
    if (isTwitchVodUrl(rawTarget)) {
      const mId = extractTwitchVodId(rawTarget);
      if (!mId) {
        sendJson(res, 400, { error: 'Не удалось определить vodId Twitch' });
        return;
      }
      keyInfo = await computePreviewCacheKey({
        videoPath: rawTarget,
        cacheKeyBase: `twitch|${mId}`,
        startS,
        endS,
        padS,
        isRemote: true,
      });
    } else {
      let safePath;
      try {
        safePath = sanitizeVideoPath(rawTarget);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      keyInfo = await computePreviewCacheKey({
        videoPath: safePath,
        startS,
        endS,
        padS,
        isRemote: false,
      });
    }

    if (res.destroyed) return;
    const reader = new AbortController();
    const disconnect = () => reader.abort();
    res.once('close', disconnect);
    const release = pinCacheFile(keyInfo.outPath);
    try {
      if (!await isPreviewCached(null, keyInfo)) {
        sendJson(res, 200, {
          ok: false,
          ready: false,
          cached: false,
          markers: sanitized.map((m) => ({ relS: m._relS, snapped: false, deltaS: 0 })),
        });
        return;
      }

      const markerCacheKey = `${keyInfo.key}|${sanitized.map((m) => m._relS.toFixed(1)).join(',')}`;
      const cachedMarkers = getCachedPreviewMarkers(markerCacheKey);
      if (cachedMarkers) {
        sendJson(res, 200, { ok: true, ready: true, cached: true, markers: cachedMarkers });
        return;
      }
      const refined = await refineMarkersToKillFrames(
        keyInfo.outPath,
        sanitized.map((m) => ({ ...m, time_range: { start: Math.round(m._relS * 1_000_000), duration: 0 } })),
        'original_16_9',
        keyInfo.durationS,
        reader.signal
      );
      const out = refined.map((m, i) => ({
        relS: Math.round(m._relS * 100) / 100,
        snapped: Boolean(m._snapped),
        deltaS: Math.round((m._relS - sanitized[i]._relS) * 100) / 100,
      }));
      setCachedPreviewMarkers(markerCacheKey, out);
      sendJson(res, 200, { ok: true, ready: true, cached: false, markers: out });
    } catch (err) {
      if (!res.destroyed) sendJson(res, 500, { error: err?.message || 'Ошибка привязки маркеров' });
    } finally {
      res.off('close', disconnect);
      release();
    }
    return;
  }

  // GET /api/preview?videoPath=...&start=...&end=...[&pad=0][&vodId=...]
  if ((method === 'GET' || method === 'HEAD') && pathname === '/api/preview') {
    const rawVideoPath = url.searchParams.get('videoPath') || '';
    const vodIdParam = url.searchParams.get('vodId') || '';
    const rawTarget = rawVideoPath || (vodIdParam ? canonicalTwitchUrl(vodIdParam) : '');
    const startS = Number(url.searchParams.get('start'));
    const endS = Number(url.searchParams.get('end'));
    const padS = Number(url.searchParams.get('pad') || 0);

    await servePreview(req, res, rawTarget, startS, endS, padS, false);
    return;
  }

  // GET /api/video?path=...
  if ((method === 'GET' || method === 'HEAD') && pathname === '/api/video') {
    await streamVideoWithRange(req, res, url.searchParams.get('path'));
    return;
  }

  // POST /api/twitch-clip/import { url }
  if (method === 'POST' && pathname === '/api/twitch-clip/import') {
    const body = await readJsonBody(req);
    const clipUrl = String(body.url || '').trim();
    if (!isTwitchClipUrl(clipUrl)) {
      sendJson(res, 400, { error: 'Укажите корректную ссылку на клип Twitch (clips.twitch.tv/... или twitch.tv/.../clip/...).' });
      return;
    }
    if (res.destroyed) return;
    const reader = new AbortController();
    const disconnect = () => reader.abort();
    res.once('close', disconnect);
    try {
      const dl = await downloadTwitchClip(clipUrl, { signal: reader.signal });
      cache.keepClip(dl.filePath);
      const probed = await probeVideo(dl.filePath, { signal: reader.signal, lightweight: true });
      if (res.destroyed) return;
      const durationS = probed.durationS || dl.durationS || 30;
      const safeId = `twclip_${dl.slug}`;
      const matchId = 'clip';
      const heroLabel = dl.channelName || dl.gameName || 'Twitch Clip';
      const mm = Math.floor(durationS / 60);
      const ss = Math.floor(durationS % 60);
      const durClock = `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
      const clipObj = {
        id: safeId,
        matchId,
        gameTimeS: 0,
        gameClock: durClock,
        endGameTimeS: durationS,
        vodStartS: 0,
        vodEndS: Math.round(durationS * 10) / 10,
        vodEventS: Math.round((durationS / 2) * 10) / 10,
        killCount: 1,
        multiLabel: 'CLIP',
        victims: [],
        heroName: heroLabel,
        thumbUrl: `/api/thumb?videoPath=${encodeURIComponent(dl.filePath)}&t=${Math.max(0.5, durationS * 0.4).toFixed(2)}&w=480`,
        selected: true,
      };
      const result = {
        sourceType: 'twitch_clip',
        videoPath: dl.filePath,
        durationS,
        width: probed.width || 1920,
        height: probed.height || 1080,
        fps: probed.fps || 60,
        startOffsetS: 0,
        vodStartUtc: dl.createdAtUtc,
        detectedSteamId3: '',
        detectedName: dl.channelName || '',
        detectionMethod: 'twitch_clip',
        twitchMeta: {
          vodId: dl.slug,
          title: dl.title,
          channelName: dl.channelName,
          channelLogin: dl.channelLogin,
          createdAtUtc: dl.createdAtUtc,
          lengthSeconds: Math.round(durationS),
          qualityLabel: dl.qualityLabel,
          canonicalUrl: dl.canonicalUrl,
          cached: dl.cached,
        },
        matches: [{
          matchId,
          heroId: 0,
          heroName: heroLabel,
          offsetS: 0,
          startTimeUtc: dl.createdAtUtc,
          durationS: Math.round(durationS),
          kills: 1,
          deaths: 0,
          assists: 0,
          roster: [],
          clips: [clipObj],
        }],
      };
      sendJson(res, 200, { ok: true, cached: dl.cached, result });
    } catch (err) {
      if (!res.destroyed) sendJson(res, 502, { error: err?.message || 'Не удалось скачать клип Twitch' });
    } finally {
      res.off('close', disconnect);
    }
    return;
  }

  // GET /api/output?path=...(&download=1)
  if ((method === 'GET' || method === 'HEAD') && pathname === '/api/output') {
    const outPath = url.searchParams.get('path');
    const isDownload = url.searchParams.get('download') === '1';
    const extra = {};
    if (isDownload && outPath) {
      const base = path.basename(String(outPath));
      const asciiFallback = base.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
      extra['Content-Disposition'] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(base)}`;
    }
    await streamVideoWithRange(req, res, outPath, extra);
    return;
  }

  // POST /api/open-folder { path }
  if (method === 'POST' && pathname === '/api/open-folder') {
    const body = await readJsonBody(req);
    const rawPath = String(body.path || '').trim();
    if (!rawPath) {
      sendJson(res, 400, { error: 'Не указан путь' });
      return;
    }
    const resolved = path.resolve(rawPath);
    let stat;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      sendJson(res, 404, { error: 'Путь не существует' });
      return;
    }
    const args = stat.isDirectory() ? [resolved] : ['/select,', resolved];
    execFile('explorer.exe', args, { windowsHide: false }, () => {});
    sendJson(res, 200, { ok: true, path: resolved });
    return;
  }

  sendJson(res, 404, { error: `Маршрут не найден: ${method} ${pathname}` });
}

// ---------------------------------------------------------------------------
// Server Bootstrap
// ---------------------------------------------------------------------------

ensureDataDirs();
setSegmentDiskCacheMaxBytes(getSettings().segmentCacheMaxMb * MB);

const waiting = createMatchWaiting({
  file: path.join(DATA_DIR, 'match-waiting.json'),
  async check(input, matchId, signal) {
    try {
      const result = await analyzeVod({
        ...input, matchId, signal, backgroundRetry: true,
        allowSteam: false, forceRefetch: false, useHudOcr: false,
      });
      const match = result.matches.find(m => String(m.matchId) === matchId);
      if (!match) throw Object.assign(new Error('Матч не найден для выбранного игрока.'), { code: 'NO_MATCHES' });
      return match;
    } catch (error) {
      if (error.code === 'MATCH_NOT_FOUND' && String(error.matchId) === matchId) return null;
      throw error;
    }
  },
});
let waitingStarted;

const server = http.createServer(async (req, res) => {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || `localhost:${PORT}`}`);
  } catch {
    sendJson(res, 400, { error: 'Invalid URL' });
    return;
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      const reading = /^\/api\/(?:analyze|switch-player|check-match|thumb|video|preview|twitch-clip|export)(?:\/|$)/.test(url.pathname);
      if (reading) cacheReaders++;
      try { await handleApi(req, res, url); }
      finally { if (reading) cacheReaders--; }
    } else {
      const launching = startup && ['/', '/index.html'].includes(url.pathname);
      await serveStatic(req, res, launching ? '/startup.html' : url.pathname);
    }
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
    } else {
      try { res.end(); } catch {}
    }
  }
});

server.listen(PORT, '127.0.0.1', async () => {
  // Only the instance that actually acquired the port may resume saved work.
  waitingStarted = waiting.start({ paused: Boolean(startup) });
  waitingStarted.catch(error => console.error('Cannot restore match queue:', error.message));
  if (process.send && process.env.CLIPPER_INSTALL_ROOT) {
    await waitingStarted.catch(() => {});
    const ready = () => process.send({ type: 'ready' });
    if (portable) {
      cleanup = cleanupUpdates(INSTALL_ROOT, ROOT, {
        ready, rollback: process.env.CLIPPER_ROLLBACK === '1',
      }).catch(error =>
        console.warn('[update] Cleanup skipped:', error.message));
    } else ready();
    await updateOnLaunch();
    if (installing) return;
  }
  cache.start();
  const ver = await getFfmpegVersion();
  const enc = await probeEncoders();
  console.log(`[deadlock-clipper] http://localhost:${PORT}`);
  console.log(`[deadlock-clipper] ffmpeg: ${FFMPEG_PATH} (${ver || 'MISSING'})`);
  console.log(`[deadlock-clipper] default encoder: ${enc.defaultEncoder}`);
});

function shutdown() {
  cache.stop();
  waiting.stop();
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      try { job.controller.abort(); } catch {}
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
if (process.send && process.env.CLIPPER_INSTALL_ROOT) process.on('disconnect', shutdown);
