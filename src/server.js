import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import {
  ROOT,
  FFMPEG_PATH,
  FFPROBE_PATH,
  THUMBS_DIR,
  PREVIEWS_DIR,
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
  getApiCacheStats,
  clearApiCaches,
} from './deadlock-api.js';
import { analyzeVod, switchMatchPlayer } from './auto-detect.js';
import {
  exportClip,
  generateThumbnail,
  generatePreviewClip,
  isPreviewCached,
  resolveEncoderId,
  normalizeFps,
  normalizeVolume,
  getDirCacheStats,
  clearDirCache,
} from './exporter.js';
import {
  isTwitchVodUrl,
  isTwitchClipUrl,
  downloadTwitchClip,
  resolveTwitchVod,
  canonicalTwitchUrl,
  fetchSegmentForWindow,
  getSegmentCacheStats,
  clearSegmentCaches,
  setSegmentDiskCacheMaxBytes,
} from './twitch-vod.js';
import { getSettings, saveSettings, getPublicSettings } from './settings.js';
import { detectCapCutInfo, pickUniqueDraftDir, createCapCutDraft, launchCapCut } from './capcut-export.js';
import { fileURLToPath } from 'node:url';

const __serverFilename = fileURLToPath(import.meta.url);
const SRC_DIR = path.dirname(__serverFilename);
const MB = 1024 * 1024;
const STARTED_AT = new Date().toISOString();

const BUILD_ID_TTL_MS = 3000;
let cachedBuildId = null;
let cachedBuildIdAt = 0;

function computeSrcBuildId({ force = false } = {}) {
  if (!force && cachedBuildId && Date.now() - cachedBuildIdAt < BUILD_ID_TTL_MS) {
    return cachedBuildId;
  }
  const hash = crypto.createHash('sha1');
  try {
    const entries = fs.readdirSync(SRC_DIR, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(js|json)$/i.test(e.name))
      .map((e) => e.name)
      .sort();
    for (const name of entries) {
      try {
        const st = fs.statSync(path.join(SRC_DIR, name));
        hash.update(`${name}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
      } catch {
        // skip unreadable file
      }
    }
  } catch {
    // ignore
  }
  cachedBuildId = hash.digest('hex').slice(0, 12);
  cachedBuildIdAt = Date.now();
  return cachedBuildId;
}

const BOOT_BUILD_ID = computeSrcBuildId({ force: true });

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
const JOB_TTL_MS = 60 * 60 * 1000;

function createJob(type) {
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
  return resolved;
}

function getContentTypeForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

async function streamFileWithRange(req, res, filePath, extraHeaders = {}) {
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
    fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 }).pipe(res);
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

  const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 1024 * 1024 });
  req.on('close', () => stream.destroy());
  stream.on('error', () => {
    try { res.destroy(); } catch {}
  });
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
  const cacheControl = pathname === '/' || ext === '.html' ? 'no-cache' : 'public, max-age=60';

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

async function collectCacheStats() {
  const [segments, previews, thumbs, api] = await Promise.all([
    getSegmentCacheStats(),
    getDirCacheStats(PREVIEWS_DIR, ['.mp4']),
    getDirCacheStats(THUMBS_DIR, ['.jpg', '.jpeg']),
    getApiCacheStats(),
  ]);
  return {
    segments: { files: segments.files, bytes: segments.bytes, maxBytes: segments.maxBytes },
    previews: { files: previews.files, bytes: previews.bytes },
    thumbs: { files: thumbs.files, bytes: thumbs.bytes },
    api: { files: api.files, bytes: api.bytes },
    totalBytes: segments.bytes + previews.bytes + thumbs.bytes + api.bytes,
  };
}

// Bounded background prefetch queue (max 2 concurrent) with shared previewInFlight dedup
const MAX_PREFETCH_CONCURRENCY = 2;
let activePrefetches = 0;
const prefetchQueue = [];
const queuedPrefetchKeys = new Set();

function enqueuePreviewPrefetch(key, taskFn) {
  if (queuedPrefetchKeys.has(key)) return;
  queuedPrefetchKeys.add(key);
  prefetchQueue.push({ key, taskFn });
  drainPrefetchQueue();
}

function drainPrefetchQueue() {
  while (activePrefetches < MAX_PREFETCH_CONCURRENCY && prefetchQueue.length > 0) {
    const item = prefetchQueue.shift();
    activePrefetches++;
    Promise.resolve()
      .then(() => item.taskFn())
      .catch(() => {})
      .finally(() => {
        activePrefetches--;
        queuedPrefetchKeys.delete(item.key);
        drainPrefetchQueue();
      });
  }
}

function normalizePrefetchKey(rawTarget, startS, endS, padS) {
  return `${rawTarget}|${Number(startS).toFixed(2)}|${Number(endS).toFixed(2)}|${Number(padS || 0).toFixed(2)}`;
}

// ---------------------------------------------------------------------------
// Route Handler
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method || 'GET';

  // GET /api/health
  if (method === 'GET' && pathname === '/api/health') {
    const [ffmpegVersion, encoderInfo] = await Promise.all([
      getFfmpegVersion(),
      probeEncoders(),
    ]);
    const ok = fs.existsSync(FFMPEG_PATH) && fs.existsSync(FFPROBE_PATH);
    const currentBuildId = computeSrcBuildId();
    const pubSettings = getPublicSettings();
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
      hasApiKey: pubSettings.hasApiKey,
      apiKeySource: pubSettings.apiKeySource,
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
        deadlockApiKey: body.deadlockApiKey,
        clearApiKey: body.clearApiKey === true,
        segmentCacheMaxMb: body.segmentCacheMaxMb,
      });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    setSegmentDiskCacheMaxBytes(saved.segmentCacheMaxMb * MB);
    sendJson(res, 200, { ok: true, ...getPublicSettings() });
    return;
  }

  // GET /api/cache/stats
  if (method === 'GET' && pathname === '/api/cache/stats') {
    const stats = await collectCacheStats();
    sendJson(res, 200, stats);
    return;
  }

  // POST /api/cache/clear
  if (method === 'POST' && pathname === '/api/cache/clear') {
    const body = await readJsonBody(req);
    const scope = String(body.scope || '').trim().toLowerCase();
    const validScopes = new Set(['all', 'segments', 'previews', 'thumbs', 'api']);
    if (!validScopes.has(scope)) {
      sendJson(res, 400, { error: `Некорректный scope: ${scope || '(пусто)'}` });
      return;
    }

    let files = 0;
    let bytes = 0;
    const addCleared = (r) => {
      files += r?.files || 0;
      bytes += r?.bytes || 0;
    };

    if (scope === 'all' || scope === 'segments') {
      addCleared(await clearSegmentCaches());
    }
    if (scope === 'all' || scope === 'previews') {
      addCleared(await clearDirCache(PREVIEWS_DIR, ['.mp4']));
    }
    if (scope === 'all' || scope === 'thumbs') {
      addCleared(await clearDirCache(THUMBS_DIR, ['.jpg', '.jpeg']));
    }
    if (scope === 'all' || scope === 'api') {
      addCleared(await clearApiCaches());
    }

    const stats = await collectCacheStats();
    sendJson(res, 200, { ok: true, scope, cleared: { files, bytes }, stats });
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
      sendJson(res, err?.status === 429 ? 429 : 500, { error: err?.message || 'Ошибка проверки кэша матча' });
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
        const result = await analyzeVod({
          videoPath: targetInput,
          steamId3: body.steamId3,
          matchId: body.matchId,
          mergeGapS: body.mergeGapS ?? 9,
          prePadS: body.prePadS ?? 6,
          postPadS: body.postPadS ?? 3,
          forceAutoDetect: Boolean(body.forceAutoDetect),
          forceRefetch: Boolean(body.forceRefetch),
          allowSteam: Boolean(body.allowSteam),
          signal: job.signal,
          onProgress: (payload) => emitJobEvent(job, 'progress', payload),
        });
        if (job.signal.aborted || job.status !== 'running') return;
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
        prePadS: body.prePadS ?? 6,
        postPadS: body.postPadS ?? 3,
        mergeGapS: body.mergeGapS ?? 9,
        linkTwitchLogin: Boolean(body.linkTwitchLogin),
      });
      sendJson(res, 200, result, req);
    } catch (err) {
      const code = err?.code === 'NOT_IN_S3' ? 404 : 400;
      sendJson(res, code, { error: err?.message || 'Не удалось переключить игрока' });
    }
    return;
  }

  // POST /api/preview/prefetch (fire-and-forget cache warmup for next/prev clip)
  if (method === 'POST' && pathname === '/api/preview/prefetch') {
    const body = await readJsonBody(req);
    const rawTarget = String(body.videoPath || (body.vodId ? canonicalTwitchUrl(body.vodId) : '')).trim();
    const startS = Number(body.start);
    const endS = Number(body.end);
    const padS = Number(body.pad || 0);

    if (!rawTarget || !Number.isFinite(startS) || !Number.isFinite(endS) || endS <= startS) {
      sendJson(res, 400, { error: 'Требуются корректные videoPath, start и end' });
      return;
    }

    if (isTwitchVodUrl(rawTarget)) {
      resolveTwitchVod(rawTarget)
        .then(async (vod) => {
          const cached = await isPreviewCached({
            videoPath: vod.hlsUrl,
            cacheKeyBase: `twitch|${vod.vodId}`,
            startS,
            endS,
            padS,
            isRemote: true,
          });
          sendJson(res, 202, { ok: true, cached });
          if (!cached) {
            const pKey = normalizePrefetchKey(`twitch|${vod.vodId}`, startS, endS, padS);
            enqueuePreviewPrefetch(pKey, () =>
              generatePreviewClip({
                videoPath: vod.hlsUrl,
                cacheKeyBase: `twitch|${vod.vodId}`,
                startS,
                endS,
                padS,
                isRemote: true,
                vodId: vod.vodId,
              })
            );
          }
        })
        .catch(() => sendJson(res, 202, { ok: false, cached: false }));
      return;
    }

    let safePath;
    try {
      safePath = sanitizeVideoPath(rawTarget);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }

    const cached = await isPreviewCached({ videoPath: safePath, startS, endS, padS, isRemote: false });
    sendJson(res, 202, { ok: true, cached });
    if (!cached) {
      const pKey = normalizePrefetchKey(safePath, startS, endS, padS);
      enqueuePreviewPrefetch(pKey, () =>
        generatePreviewClip({ videoPath: safePath, startS, endS, padS, isRemote: false })
      );
    }
    return;
  }

  // GET /api/capcut/status
  if (method === 'GET' && pathname === '/api/capcut/status') {
    const info = detectCapCutInfo();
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
    const capcut = detectCapCutInfo();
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

        let ffmpegInput = targetInput;
        let isMpegTs = false;
        let sourceFps = 0;
        let twitchVodId = null;

        const needsRender = [];
        const exported = new Array(clips.length);
        for (let i = 0; i < clips.length; i++) {
          const c = clips[i];
          const existing = c.exportedPath ? path.resolve(String(c.exportedPath)) : '';
          let validExisting = false;
          if (existing) {
            try {
              const st = await fsp.stat(existing);
              validExisting = st.isFile() && st.size > 0;
            } catch {
              validExisting = false;
            }
          }
          if (validExisting) {
            const st = await fsp.stat(existing);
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

        let encoderUsed = 'copy';
        if (needsRender.length > 0) {
          if (!rawTarget) {
            throw new Error('Не указан путь к видео для рендера недостающих клипов');
          }
          if (isTwitch) {
            emitJobEvent(job, 'progress', {
              stage: 'export',
              percent: 1,
              message: 'Получение потока Twitch VOD для CapCut...',
            });
            const vod = await resolveTwitchVod(targetInput);
            ffmpegInput = vod.hlsUrl;
            twitchVodId = vod.vodId;
            isMpegTs = true;
            sourceFps = vod.fps || 0;
          } else {
            const videoProbe = await probeVideo(targetInput).catch(() => null);
            isMpegTs = /mpegts/i.test(videoProbe?.format || '');
            sourceFps = videoProbe?.fps || 0;
          }

          const needsOriginalReencode = preset === 'original_16_9'
            && sourceFps > 0
            && Math.abs(fps - sourceFps) > 1;
          encoderUsed = preset === 'original_16_9' && !needsOriginalReencode
            ? 'copy'
            : await resolveEncoderId(encoderReq);

          await fsp.mkdir(mediaDir, { recursive: true });
          const isGpuEncoder = encoderUsed === 'h264_nvenc' || encoderUsed === 'h264_amf' || encoderUsed === 'h264_qsv';
          const exportConcurrency = isGpuEncoder && needsRender.length >= 2 ? 2 : 1;
          const perClipPct = new Array(clips.length).fill(0);
          for (let i = 0; i < clips.length; i++) {
            if (exported[i]) perClipPct[i] = 100;
          }
          let nextPos = 0;
          let completedCount = clips.length - needsRender.length;
          const activeIndices = new Set();

          const emitOverall = (activeIdx, fallbackMsg = '') => {
            if (job.signal.aborted || job.status !== 'running') return;
            const sumPct = perClipPct.reduce((a, b) => a + b, 0);
            const overall = Math.min(95, Math.round(sumPct / clips.length));
            const activeCount = activeIndices.size;
            const message = activeCount > 1
              ? `Рендер для CapCut: готово ${completedCount}/${clips.length}, в работе ${activeCount} (${overall}%) — ${encoderUsed}`
              : (fallbackMsg || `Рендер для CapCut ${Math.min(clips.length, completedCount + 1)}/${clips.length} (${overall}%) — ${encoderUsed}`);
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
              if (pos >= needsRender.length) return;
              const i = needsRender[pos];
              const clip = clips[i];
              activeIndices.add(i);

              if (isTwitch && twitchVodId && pos + exportConcurrency < needsRender.length) {
                const ahead = clips[needsRender[pos + exportConcurrency]];
                const aStart = Math.max(0, Number(ahead.vodStartS) || 0);
                const aDur = Math.max(1, (Number(ahead.vodEndS) || aStart + 9) - aStart);
                fetchSegmentForWindow(twitchVodId, aStart, aDur + 0.5, { signal: job.signal })
                  .then((seg) => seg?.cleanup?.())
                  .catch(() => {});
              }

              emitOverall(i);
              const resClip = await exportClip({
                videoPath: ffmpegInput,
                outputDir: mediaDir,
                clip,
                preset,
                encoder: encoderUsed,
                quality,
                fps,
                volume,
                sourceFps,
                isMpegTs,
                isRemote: isTwitch,
                vodId: twitchVodId,
                signal: job.signal,
                onProgress: (clipPct) => {
                  perClipPct[i] = clipPct;
                  emitOverall(i);
                },
              });

              if (job.signal.aborted || job.status !== 'running') return;
              activeIndices.delete(i);
              perClipPct[i] = 100;
              completedCount++;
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

          await Promise.all(Array.from({ length: exportConcurrency }, () => runWorker()));
        } else {
          encoderUsed = 'reused';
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
          preset,
          fps,
          includeMarkers,
          registerInCapCut: Boolean(capcut.rootMetaPath),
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
          capcutLaunch,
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
        let ffmpegInput = targetInput;
        let isMpegTs = false;
        let sourceFps = 0;
        let twitchVodId = null;

        if (isTwitch) {
          emitJobEvent(job, 'progress', {
            stage: 'export',
            percent: 1,
            message: 'Получение потока Twitch VOD для экспорта...',
          });
          const vod = await resolveTwitchVod(targetInput);
          ffmpegInput = vod.hlsUrl;
          twitchVodId = vod.vodId;
          isMpegTs = true;
          sourceFps = vod.fps || 0;
        } else {
          const videoProbe = await probeVideo(targetInput).catch(() => null);
          isMpegTs = /mpegts/i.test(videoProbe?.format || '');
          sourceFps = videoProbe?.fps || 0;
        }

        const needsOriginalReencode = preset === 'original_16_9'
          && sourceFps > 0
          && Math.abs(fps - sourceFps) > 1;
        const encoderUsed = preset === 'original_16_9' && !needsOriginalReencode
          ? 'copy'
          : await resolveEncoderId(encoderReq);

        await fsp.mkdir(outputDir, { recursive: true });
        const exported = new Array(clips.length);
        const isGpuEncoder = encoderUsed === 'h264_nvenc' || encoderUsed === 'h264_amf' || encoderUsed === 'h264_qsv';
        const exportConcurrency = isGpuEncoder && clips.length >= 2 ? 2 : 1;
        const perClipPct = new Array(clips.length).fill(0);
        let nextClipIdx = 0;
        let completedCount = 0;
        const activeIndices = new Set();

        const emitOverallExport = (activeIdx, fallbackMsg = '') => {
          if (job.signal.aborted || job.status !== 'running') return;
          const sumPct = perClipPct.reduce((a, b) => a + b, 0);
          const overall = Math.min(99, Math.round(sumPct / clips.length));
          const activeCount = activeIndices.size;
          const message = activeCount > 1
            ? `Рендер: готово ${completedCount}/${clips.length}, в работе ${activeCount} (${overall}%) — ${encoderUsed}`
            : (fallbackMsg || `Рендер клипа ${Math.min(clips.length, completedCount + 1)}/${clips.length} (${overall}%) — ${encoderUsed}`);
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
            const i = nextClipIdx++;
            if (i >= clips.length) return;
            const clip = clips[i];
            activeIndices.add(i);

            // Gently warm the next Twitch clip's .ts segment while rendering current clip
            if (isTwitch && twitchVodId && i + exportConcurrency < clips.length) {
              const ahead = clips[i + exportConcurrency];
              const aStart = Math.max(0, Number(ahead.vodStartS) || 0);
              const aDur = Math.max(1, (Number(ahead.vodEndS) || aStart + 9) - aStart);
              fetchSegmentForWindow(twitchVodId, aStart, aDur + 0.5, { signal: job.signal })
                .then((seg) => seg?.cleanup?.())
                .catch(() => {});
            }

            emitOverallExport(i);

            const resClip = await exportClip({
              videoPath: ffmpegInput,
              outputDir,
              clip,
              preset,
              encoder: encoderUsed,
              quality,
              fps,
              volume,
              sourceFps,
              isMpegTs,
              isRemote: isTwitch,
              vodId: twitchVodId,
              signal: job.signal,
              onProgress: (clipPct) => {
                perClipPct[i] = clipPct;
                emitOverallExport(i);
              },
            });

            if (job.signal.aborted || job.status !== 'running') return;
            activeIndices.delete(i);
            perClipPct[i] = 100;
            completedCount++;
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

        await Promise.all(Array.from({ length: exportConcurrency }, () => runWorker()));

        if (job.signal.aborted || job.status !== 'running') return;
        const totalMs = Date.now() - totalStartedAt;
        emitJobEvent(job, 'done', {
          outputDir,
          exported: exported.filter(Boolean),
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

    let thumbFile;
    if (isTwitchVodUrl(rawTarget)) {
      try {
        const vod = await resolveTwitchVod(rawTarget);
        thumbFile = await generateThumbnail({
          videoPath: vod.hlsUrl,
          cacheKeyBase: `twitch|${vod.vodId}`,
          timeS: t,
          width: w,
          isRemote: true,
          vodId: vod.vodId,
        });
      } catch (err) {
        sendJson(res, 500, { error: err?.message || 'Ошибка генерации превью Twitch' });
        return;
      }
    } else {
      let safePath;
      try {
        safePath = sanitizeVideoPath(rawTarget);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      try {
        thumbFile = await generateThumbnail({ videoPath: safePath, timeS: t, width: w });
      } catch (err) {
        const code = err?.code === 'ENOENT' ? 404 : 500;
        sendJson(res, code, { error: err?.message || 'Ошибка генерации превью' });
        return;
      }
    }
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
    fs.createReadStream(thumbFile).pipe(res);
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

    if (!rawTarget) {
      sendJson(res, 400, { error: 'Не указан videoPath или vodId' });
      return;
    }
    if (!Number.isFinite(startS) || !Number.isFinite(endS) || endS <= startS) {
      sendJson(res, 400, { error: 'Некорректный диапазон start/end' });
      return;
    }

    let preview;
    if (isTwitchVodUrl(rawTarget)) {
      try {
        const vod = await resolveTwitchVod(rawTarget);
        preview = await generatePreviewClip({
          videoPath: vod.hlsUrl,
          cacheKeyBase: `twitch|${vod.vodId}`,
          startS,
          endS,
          padS,
          isRemote: true,
          vodId: vod.vodId,
        });
      } catch (err) {
        sendJson(res, 500, { error: err?.message || 'Ошибка подготовки предпросмотра Twitch' });
        return;
      }
    } else {
      let safePath;
      try {
        safePath = sanitizeVideoPath(rawTarget);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      try {
        const videoProbe = await probeVideo(safePath).catch(() => null);
        const isMpegTs = /mpegts/i.test(videoProbe?.format || '');
        preview = await generatePreviewClip({
          videoPath: safePath,
          startS,
          endS,
          padS,
          isMpegTs,
          isRemote: false,
        });
      } catch (err) {
        const code = err?.code === 'ENOENT' ? 404 : 500;
        sendJson(res, code, { error: err?.message || 'Ошибка подготовки предпросмотра' });
        return;
      }
    }

    await streamVideoWithRange(req, res, preview.outputPath, {
      'X-Preview-Duration': String(preview.durationS),
    });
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
    try {
      const dl = await downloadTwitchClip(clipUrl);
      const probed = await probeVideo(dl.filePath);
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
      sendJson(res, 502, { error: err?.message || 'Не удалось скачать клип Twitch' });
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
      await handleApi(req, res, url);
    } else {
      await serveStatic(req, res, url.pathname);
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
  const ver = await getFfmpegVersion();
  const enc = await probeEncoders();
  console.log(`[deadlock-clipper] http://localhost:${PORT}`);
  console.log(`[deadlock-clipper] ffmpeg: ${FFMPEG_PATH} (${ver || 'MISSING'})`);
  console.log(`[deadlock-clipper] default encoder: ${enc.defaultEncoder}`);
});

function shutdown() {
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
