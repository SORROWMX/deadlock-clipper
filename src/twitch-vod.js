import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import {
  ROOT, DATA_DIR, SEGMENTS_DIR, resolveBinary, runProcess, createAbortError,
  throwIfAborted, readJsonSafe, writeJsonAtomic,
} from './ffprobe.js';
import { getSettings, DEFAULT_SEGMENT_CACHE_MAX_MB } from './settings.js';

export const YT_DLP_PATH = resolveBinary('yt-dlp.exe');
const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID?.trim() || 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const CACHE_TTL_MS = 20 * 60 * 1000;
const SEG_TMP_DIR = path.join(DATA_DIR, 'cache', 'seg_tmp');
const MAX_SEG_CACHE_ITEMS = 48;
const MAX_SEG_CACHE_BYTES = 200 * 1024 * 1024;
const MB = 1024 * 1024;

let segmentDiskCacheMaxBytes = (getSettings().segmentCacheMaxMb || DEFAULT_SEGMENT_CACHE_MAX_MB) * MB;
let evictionPromise = null, evictionQueued = false;
const DISK_RESCAN_INTERVAL_MS = 10 * 60 * 1000;
let diskCacheBytes = -1; // -1 means uninitialized; tracked in memory to avoid O(N) stat per write
let diskIndex = new Map();
let scanning = null;
let scanChanges = null;
let diskCacheScannedAt = 0;
const pinnedSegmentPaths = new Map(); // normalized absPath -> refcount
const pendingDeletes = new Map();

async function removeUnusedSegment(filePath) {
  const key = path.resolve(filePath);
  if (pinnedSegmentPaths.has(key) || pendingDeletes.has(key)) return false;
  const removal = fsp.unlink(key).then(() => true, (err) => {
    if (err.code !== 'ENOENT') console.warn('Segment cleanup failed:', err.code);
    else if (diskIndex.has(key)) updateDiskEntry(key, null);
    return false;
  });
  pendingDeletes.set(key, removal);
  try {
    const removed = await removal;
    if (removed && key.startsWith(SEGMENTS_DIR + path.sep) && key.endsWith('.ts')) {
      updateDiskEntry(key, null);
    }
    return removed;
  } finally {
    pendingDeletes.delete(key);
  }
}

function pinSegmentPath(diskPath) {
  const key = path.resolve(diskPath);
  pinnedSegmentPaths.set(key, (pinnedSegmentPaths.get(key) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (pinnedSegmentPaths.get(key) || 1) - 1;
    if (next <= 0) {
      pinnedSegmentPaths.delete(key);
      if (diskCacheBytes > segmentDiskCacheMaxBytes && diskIndex.has(key)) scheduleDiskEviction();
    } else pinnedSegmentPaths.set(key, next);
  };
}

const vodCache = new Map();
const playlistCache = new Map(); // vodId -> { fetchedAt, data }
const segmentBufCache = new Map(); // segKey -> { buf, size, ts }
const inFlight = new Map();

// A caller cancels its own wait. The last departing caller stops the actual transfer.
async function shareTransfer(key, signal, task, background = false, promoteSignal) {
  throwIfAborted(signal);
  let transfer = inFlight.get(key);
  if (!transfer) {
    const controller = new AbortController();
    transfer = { controller, readers: 0, background, promotions: new Set() };
    transfer.promise = task(controller.signal, transfer).finally(() => {
      if (inFlight.get(key) === transfer) inFlight.delete(key);
    });
    inFlight.set(key, transfer);
  }
  if (!background) transfer.background = false; // Promote a speculative request when a viewer joins.
  if (promoteSignal) transfer.promotions.add(promoteSignal);
  transfer.readers++;
  let onAbort;
  try {
    if (!signal) return await transfer.promise;
    const canceled = new Promise((_, reject) => {
      onAbort = () => reject(createAbortError());
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([transfer.promise, canceled]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (--transfer.readers === 0 && inFlight.get(key) === transfer) {
      inFlight.delete(key);
      transfer.controller.abort();
    }
  }
}

function timedRequest(signal, timeoutMs) {
  throwIfAborted(signal);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    },
  };
}

// Give foreground jobs priority but allow the oldest background job every fifth turn.
function isBackground(transfer) {
  if (!transfer.background) return false;
  for (const signal of transfer.promotions) if (signal.aborted) return false;
  return true;
}

function segmentQueue(limit) {
  const waiting = new Set();
  let active = 0, skips = 0;
  return async (signal, transfer, task) => {
    throwIfAborted(signal);
    if (active < limit) active++;
    else await new Promise((resolve, reject) => {
      const job = { transfer, admit() {
        signal.removeEventListener('abort', cancel);
        resolve();
      } };
      const cancel = () => {
        waiting.delete(job);
        reject(createAbortError());
      };
      signal.addEventListener('abort', cancel, { once: true });
      waiting.add(job);
    });
    try {
      throwIfAborted(signal);
      return await task();
    } finally {
      const first = waiting.values().next().value;
      if (!first) { active--; skips = 0; }
      else {
        let next = first;
        if (isBackground(first.transfer) && skips < 4) {
          for (const job of waiting) {
            if (!isBackground(job.transfer)) { next = job; break; }
          }
        }
        skips = next === first ? 0 : skips + 1;
        waiting.delete(next);
        next.admit();
      }
    }
  };
}

const withSegmentSlot = segmentQueue(4);
const withDiskSlot = segmentQueue(2);
// Bound downloaded buffers waiting for a slow disk.
const withPipelineSlot = segmentQueue(6);

let segmentCacheBytes = 0;

export function setSegmentDiskCacheMaxBytes(maxBytes) {
  const n = Number(maxBytes);
  if (!Number.isFinite(n) || n <= 0) return;
  segmentDiskCacheMaxBytes = Math.round(n);
  scheduleDiskEviction();
}

export function getSegmentDiskCacheMaxBytes() {
  return segmentDiskCacheMaxBytes;
}

// Other app instances can share this directory. Skip live owners during cleanup.
async function removeOrphanSlices() {
  const entries = await fsp.readdir(SEG_TMP_DIR);
  for (const name of entries) {
    const owner = /^seg_(\d+)_\d+_[\da-f]+\.ts$/i.exec(name);
    if (!owner) continue;
    try {
      process.kill(Number(owner[1]), 0);
    } catch (err) {
      if (err.code === 'ESRCH') await removeUnusedSegment(path.join(SEG_TMP_DIR, name));
    }
  }
}

let orphanCleanup;

export function extractTwitchClipSlug(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim();
  const m1 = s.match(/^(?:https?:\/\/)?clips\.twitch\.tv\/([A-Za-z0-9_-]+)(?:[/?#]|$)/i);
  if (m1) return m1[1];
  const m2 = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/[^/?#]+\/clip\/([A-Za-z0-9_-]+)(?:[/?#]|$)/i);
  if (m2) return m2[1];
  return null;
}

export function isTwitchClipUrl(input) {
  return extractTwitchClipSlug(input) !== null;
}

export function canonicalTwitchClipUrl(slug) {
  return `https://clips.twitch.tv/${slug}`;
}

export function extractTwitchVodId(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim();
  const match = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/videos\/(\d+)(?:[/?#]|$)/i)
    || s.match(/^twitch:(\d+)$/i);
  return match ? match[1] : null;
}

export function isTwitchVodUrl(input) {
  return extractTwitchVodId(input) !== null;
}

export function canonicalTwitchUrl(vodId) {
  return `https://www.twitch.tv/videos/${vodId}`;
}

export function getFfmpegReconnectArgs(isRemote) {
  if (!isRemote) return [];
  return [
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-rw_timeout', '15000000',
  ];
}

async function fetchTwitchGql(query, variables = {}, signal, timeoutMs = 20_000, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const request = timedRequest(signal, timeoutMs);
    try {
      const res = await fetch(TWITCH_GQL_URL, {
        method: 'POST',
        headers: {
          'Client-Id': TWITCH_CLIENT_ID,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        body: JSON.stringify({ query, variables }),
        signal: request.signal,
      });
      if (!res.ok) {
        throw new Error(`Twitch GQL HTTP ${res.status}`);
      }
      return await res.json();
    } catch (err) {
      throwIfAborted(signal);
      const isTimeout = err?.name === 'AbortError' || /operation was aborted/i.test(err?.message || '');
      if (isTimeout) {
        if (attempt < retries) continue;
        const friendly = new Error(
          `Таймаут запроса к Twitch (gql.twitch.tv, ${Math.round(timeoutMs / 1000)} сек). Проверьте интернет или VPN — Twitch может ограничивать соединение.`
        );
        friendly.code = 'NETWORK_TIMEOUT';
        throw friendly;
      }
      throw err;
    } finally {
      request.dispose();
    }
  }
}

function parseMasterM3u8(text) {
  const lines = String(text || '').split(/\r?\n/);
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = line.slice('#EXT-X-STREAM-INF:'.length);
    const url = (lines[i + 1] || '').trim();
    if (!url || url.startsWith('#')) continue;

    const resMatch = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bwMatch = attrs.match(/BANDWIDTH=(\d+)/i);
    const fpsMatch = attrs.match(/FRAME-RATE=([0-9.]+)/i);
    const videoMatch = attrs.match(/VIDEO="([^"]+)"/i);

    const width = resMatch ? Number(resMatch[1]) : 0;
    const height = resMatch ? Number(resMatch[2]) : 0;
    const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;
    const fps = fpsMatch ? Math.round(Number(fpsMatch[1]) * 100) / 100 : 0;
    const qualityId = videoMatch ? videoMatch[1] : '';

    if (/audio_only/i.test(qualityId) || (width === 0 && height === 0)) continue;

    variants.push({
      url,
      width,
      height,
      fps,
      bandwidth,
      qualityId,
      qualityLabel: qualityId === 'chunked'
        ? `${height || ''}p${fps >= 50 ? Math.round(fps) : ''} (Source)`.trim()
        : (height ? `${height}p${fps >= 50 ? Math.round(fps) : ''}` : qualityId || 'auto'),
    });
  }

  return variants;
}

function pickBestVariant(variants) {
  if (!variants.length) return null;
  // Prefer 720p60/1080p60/chunked H.264 streams — balance crispness + fast remote FFmpeg seek
  const scored = variants.map((v) => {
    let score = v.bandwidth / 1_000_000;
    if (/chunked/i.test(v.qualityId)) score += 100;
    if (v.height >= 1080) score += 40;
    else if (v.height >= 720) score += 35;
    if (v.fps >= 55) score += 20;
    return { v, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0].v;
}

async function resolveViaGql(vodId, signal) {
  const query = `
    query VodInfoAndToken($id: ID!) {
      video(id: $id) {
        id
        title
        lengthSeconds
        createdAt
        publishedAt
        status
        broadcastType
        owner {
          login
          displayName
        }
        game {
          name
        }
      }
      videoPlaybackAccessToken(
        id: $id
        params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }
      ) {
        value
        signature
      }
    }
  `;

  const json = await fetchTwitchGql(query, { id: String(vodId) }, signal);
  const video = json?.data?.video;
  if (!video) {
    throw new Error(`Twitch VOD ${vodId} не найден (возможно, удалён или неверный ID).`);
  }

  const token = json?.data?.videoPlaybackAccessToken;
  if (!token?.value || !token?.signature) {
    throw new Error(`Twitch VOD ${vodId} недоступен для воспроизведения (приватный или только для подписчиков).`);
  }

  const params = new URLSearchParams({
    nauth: token.value,
    nauthsig: token.signature,
    allow_source: 'true',
    allow_audio_only: 'false',
    fast_bread: 'true',
    p: String(Math.floor(Math.random() * 9_000_000 + 1_000_000)),
    supported_codecs: 'avc1',
  });

  const usherUrl = `https://usher.ttvnw.net/vod/${vodId}.m3u8?${params.toString()}`;
  const request = timedRequest(signal, 20_000);
  let m3u8Text;
  let usherStatus;
  try {
    const res = await fetch(usherUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: request.signal,
    });
    usherStatus = res.status;
    m3u8Text = await res.text();
  } catch (err) {
    throwIfAborted(signal);
    const isTimeout = err?.name === 'AbortError' || /operation was aborted/i.test(err?.message || '');
    if (isTimeout) {
      const friendly = new Error(
        `Таймаут загрузки плейлиста Twitch (usher.ttvnw.net, 20 сек). Проверьте интернет или VPN.`
      );
      friendly.code = 'NETWORK_TIMEOUT';
      throw friendly;
    }
    throw err;
  } finally {
    request.dispose();
  }

  if (usherStatus === 403 || /subscriber|forbidden/i.test(m3u8Text)) {
    throw new Error(`Twitch VOD ${vodId} доступен только подписчикам или защищён.`);
  }
  if (usherStatus === 404) {
    throw new Error(`Поток Twitch VOD ${vodId} не найден (404).`);
  }
  if (usherStatus >= 400) {
    throw new Error(`Не удалось получить HLS-поток Twitch (HTTP ${usherStatus}).`);
  }

  const variants = parseMasterM3u8(m3u8Text);
  const best = pickBestVariant(variants);
  if (!best) {
    throw new Error(`В плейлисте Twitch VOD ${vodId} не найден поддерживаемый H.264 видеопоток.`);
  }

  const createdAtIso = video.createdAt || video.publishedAt || null;
  const vodStartUtcS = createdAtIso ? Date.parse(createdAtIso) / 1000 : null;

  return {
    sourceType: 'twitch',
    vodId: String(vodId),
    canonicalUrl: canonicalTwitchUrl(vodId),
    hlsUrl: best.url,
    variants,
    durationS: Number(video.lengthSeconds) || 0,
    width: best.width || 1280,
    height: best.height || 720,
    fps: best.fps || 60,
    format: 'hls',
    startTimeS: 0,
    vodStartUtcS: Number.isFinite(vodStartUtcS) ? vodStartUtcS : null,
    creationTimeIso: createdAtIso,
    isMpegTs: true,
    isRemote: true,
    twitchMeta: {
      vodId: String(vodId),
      title: String(video.title || `Twitch VOD ${vodId}`),
      channelName: String(video.owner?.displayName || video.owner?.login || 'Unknown'),
      channelLogin: String(video.owner?.login || ''),
      gameName: String(video.game?.name || ''),
      createdAtUtc: createdAtIso,
      lengthSeconds: Number(video.lengthSeconds) || 0,
      qualityLabel: best.qualityLabel,
      status: String(video.status || 'recorded'),
    },
  };
}

async function resolveViaYtDlp(vodId, signal) {
  if (!fs.existsSync(YT_DLP_PATH)) {
    throw new Error('bin\\yt-dlp.exe не найден для резервного получения Twitch VOD.');
  }
  const url = canonicalTwitchUrl(vodId);
  const { stdout } = await runProcess(
    YT_DLP_PATH,
    ['--no-playlist', '--dump-json', '-f', 'best[ext=mp4]/best', url],
    { timeoutMs: 30_000, maxBuffer: 12 * 1024 * 1024, signal }
  );
  const info = JSON.parse(stdout);
  if (!info?.url) {
    throw new Error(`yt-dlp не вернул URL потока для Twitch VOD ${vodId}.`);
  }

  const createdAtUtc = info.timestamp
    ? new Date(info.timestamp * 1000).toISOString()
    : (info.release_timestamp ? new Date(info.release_timestamp * 1000).toISOString() : null);
  const vodStartUtcS = createdAtUtc ? Date.parse(createdAtUtc) / 1000 : null;
  const qualityLabel = info.format_note || (info.height ? `${info.height}p${info.fps ? Math.round(info.fps) : ''}` : 'best');

  return {
    sourceType: 'twitch',
    vodId: String(vodId),
    canonicalUrl: url,
    hlsUrl: info.url,
    variants: [],
    durationS: Number(info.duration) || 0,
    width: Number(info.width) || 1280,
    height: Number(info.height) || 720,
    fps: Number(info.fps) || 60,
    format: 'hls',
    startTimeS: 0,
    vodStartUtcS: Number.isFinite(vodStartUtcS) ? vodStartUtcS : null,
    creationTimeIso: createdAtUtc,
    isMpegTs: true,
    isRemote: true,
    twitchMeta: {
      vodId: String(vodId),
      title: String(info.title || `Twitch VOD ${vodId}`),
      channelName: String(info.uploader || info.channel || 'Unknown'),
      channelLogin: String(info.uploader_id || ''),
      gameName: String(info.categories?.[0] || ''),
      createdAtUtc,
      lengthSeconds: Number(info.duration) || 0,
      qualityLabel,
      status: String(info.live_status || 'recorded'),
    },
  };
}

export async function resolveTwitchVod(input, { forceRefresh = false, signal = null } = {}) {
  throwIfAborted(signal);
  const vodId = extractTwitchVodId(input) || (/^\d{6,}$/.test(String(input || '').trim()) ? String(input).trim() : null);
  if (!vodId) {
    throw new Error(`Некорректная ссылка на Twitch VOD: ${input}`);
  }

  const cached = vodCache.get(vodId);
  if (cached && !forceRefresh && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  return shareTransfer('vod:' + vodId, signal, shared => loadVod(vodId, shared));
}

async function loadVod(vodId, signal) {
  let data;
  try {
    data = await resolveViaGql(vodId, signal);
  } catch (gqlErr) {
    throwIfAborted(signal);
    // Only fall back to yt-dlp if GQL failed due to parsing/network/token quirk (or when yt-dlp exists)
    if (fs.existsSync(YT_DLP_PATH)) {
      try {
        data = await resolveViaYtDlp(vodId, signal);
      } catch (ytErr) {
        throwIfAborted(signal);
        const msg = /подписчик|приватн|не найден|удалён/i.test(gqlErr.message)
          ? gqlErr.message
          : `${gqlErr.message} (yt-dlp: ${ytErr.message.slice(0, 140)})`;
        throw new Error(msg);
      }
    } else {
      throw gqlErr;
    }
  }

  throwIfAborted(signal);
  vodCache.set(vodId, { fetchedAt: Date.now(), data });
  return data;
}

// ---------------------------------------------------------------------------
// Direct .m3u8 Segment Parsing + L1 RAM LRU & L2 Persistent Disk LRU Cache
// Eliminates re-fetching/re-parsing 1,500-segment playlists and survives restarts
// ---------------------------------------------------------------------------

function evictSegmentCacheIfNeeded() {
  while (segmentBufCache.size > MAX_SEG_CACHE_ITEMS || segmentCacheBytes > MAX_SEG_CACHE_BYTES) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, v] of segmentBufCache.entries()) {
      if (v.ts < oldestTs) {
        oldestTs = v.ts;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    const entry = segmentBufCache.get(oldestKey);
    segmentCacheBytes = Math.max(0, segmentCacheBytes - (entry?.size || 0));
    segmentBufCache.delete(oldestKey);
  }
}

function storeInRamCache(cacheKey, buf) {
  if (!buf || buf.length === 0 || buf.length > MAX_SEG_CACHE_BYTES / 2) return;
  const prev = segmentBufCache.get(cacheKey);
  if (prev) {
    segmentCacheBytes = Math.max(0, segmentCacheBytes - prev.size);
  }
  segmentBufCache.set(cacheKey, { buf, size: buf.length, ts: Date.now() });
  segmentCacheBytes += buf.length;
  evictSegmentCacheIfNeeded();
}

function sanitizeSegPathPart(value) {
  return String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function getSegmentDiskPath(vodId, segIndex) {
  const safeVod = sanitizeSegPathPart(vodId);
  const safeIdx = Number.isInteger(segIndex) && segIndex >= 0 ? String(segIndex) : null;
  if (!safeVod || safeIdx === null) return null;
  return path.join(SEGMENTS_DIR, safeVod, `${safeIdx}.ts`);
}

async function listDiskSegmentEntries() {
  const items = [];
  let totalBytes = 0;
  try {
    const vodDirs = await fsp.readdir(SEGMENTS_DIR, { withFileTypes: true });
    for (const d of vodDirs) {
      if (!d.isDirectory()) continue;
      const vodDirPath = path.join(SEGMENTS_DIR, d.name);
      let entries;
      try {
        entries = await fsp.readdir(vodDirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of entries) {
        if (!f.isFile() || !f.name.endsWith('.ts')) continue;
        const fullPath = path.join(vodDirPath, f.name);
        try {
          const st = await fsp.stat(fullPath);
          items.push({ fullPath, dirPath: vodDirPath, size: st.size, mtimeMs: st.mtimeMs });
          totalBytes += st.size;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // segments dir missing
  }
  return { items, totalBytes };
}

function updateDiskEntry(fullPath, size, mtimeMs = Date.now()) {
  const item = size == null ? null : { fullPath, dirPath: path.dirname(fullPath), size, mtimeMs };
  // Replay concurrent writes, touches and deletions over a directory snapshot.
  scanChanges?.set(fullPath, item);
  if (diskCacheBytes < 0) return;
  diskCacheBytes -= diskIndex.get(fullPath)?.size || 0;
  if (item) {
    diskIndex.set(fullPath, item);
    diskCacheBytes += size;
  } else diskIndex.delete(fullPath);
}

async function ensureDiskCacheAccounting(force = false) {
  if (scanning) return scanning;
  if (!force && diskCacheBytes >= 0 && Date.now() - diskCacheScannedAt < DISK_RESCAN_INTERVAL_MS) return;
  scanChanges = new Map();
  scanning = listDiskSegmentEntries().then(({ items, totalBytes }) => {
    diskIndex = new Map(items.map(item => [item.fullPath, item]));
    diskCacheBytes = totalBytes;
    diskCacheScannedAt = Date.now();
    const changes = scanChanges;
    scanChanges = null;
    for (const [file, item] of changes) updateDiskEntry(file, item?.size, item?.mtimeMs);
  }).finally(() => { scanning = null; scanChanges = null; });
  return scanning;
}

async function evictDiskSegmentsIfNeeded(force = false) {
  await ensureDiskCacheAccounting(force);
  if (diskCacheBytes <= segmentDiskCacheMaxBytes) return;
  const items = [...diskIndex.values()].sort((a, b) => a.mtimeMs - b.mtimeMs);
  const dirs = new Set();
  for (const item of items) {
    if (diskCacheBytes <= segmentDiskCacheMaxBytes) break;
    // A read or replacement may have refreshed this entry since sorting.
    if (diskIndex.get(item.fullPath) !== item) continue;
    if (await removeUnusedSegment(item.fullPath)) dirs.add(item.dirPath);
  }
  for (const item of diskIndex.values()) dirs.delete(item.dirPath);
  for (const dir of dirs) {
    // rmdir only succeeds for an empty directory.
    await fsp.rmdir(dir).catch(() => {});
  }
}

function scheduleDiskEviction(force = false) {
  if (evictionPromise) {
    if (diskCacheBytes > segmentDiskCacheMaxBytes) evictionQueued = true;
    return;
  }
  if (!force && diskCacheBytes >= 0 && diskCacheBytes <= segmentDiskCacheMaxBytes && Date.now() - diskCacheScannedAt < DISK_RESCAN_INTERVAL_MS) {
    return;
  }
  evictionPromise = evictDiskSegmentsIfNeeded(force)
    .catch((err) => console.warn('Segment eviction failed:', err.code))
    .finally(() => {
      evictionPromise = null;
      if (evictionQueued) { evictionQueued = false; scheduleDiskEviction(); }
    });
}

export async function getSegmentCacheStats() {
  await ensureDiskCacheAccounting(true);
  return {
    files: diskIndex.size,
    bytes: diskCacheBytes,
    maxBytes: segmentDiskCacheMaxBytes,
    ramFiles: segmentBufCache.size,
    ramBytes: segmentCacheBytes,
  };
}

export async function clearSegmentCaches() {
  segmentBufCache.clear();
  segmentCacheBytes = 0;
  const { items } = await listDiskSegmentEntries();
  const dirs = new Set();
  let files = 0;
  let bytes = 0;

  for (const item of items) {
    dirs.add(item.dirPath);
    if (await removeUnusedSegment(item.fullPath)) {
      files++;
      bytes += item.size;
    }
  }

  // Also clean any stray .tmp files inside SEGMENTS_DIR and empty vodId dirs
  try {
    const vodDirs = await fsp.readdir(SEGMENTS_DIR, { withFileTypes: true });
    for (const d of vodDirs) {
      if (!d.isDirectory()) continue;
      const p = path.join(SEGMENTS_DIR, d.name);
      dirs.add(p);
      try {
        const sub = await fsp.readdir(p);
        for (const f of sub) {
          if (f.endsWith('.tmp')) {
            await removeUnusedSegment(path.join(p, f));
          }
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  for (const dirPath of dirs) {
    try {
      const rest = await fsp.readdir(dirPath);
      if (rest.length === 0) {
        await fsp.rmdir(dirPath).catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  await removeOrphanSlices().catch((err) => {
    if (err.code !== 'ENOENT') console.warn('Temporary segment cleanup failed:', err.code);
  });

  await ensureDiskCacheAccounting(true);
  return { files, bytes };
}

async function writeSegmentToDisk(diskPath, buf) {
  if (!diskPath || !buf || buf.length === 0) return;
  if (buf.length > segmentDiskCacheMaxBytes) return;
  const tmpPath = `${diskPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const releaseTmp = pinSegmentPath(tmpPath);
  const releaseTarget = pinSegmentPath(diskPath);
  try {
    await pendingDeletes.get(path.resolve(diskPath));
    await fsp.mkdir(path.dirname(diskPath), { recursive: true });
    const prevStat = await fsp.stat(diskPath).catch(() => null);
    if (prevStat?.size >= 188) return;
    await fsp.writeFile(tmpPath, buf);
    await fsp.rename(tmpPath, diskPath);
    updateDiskEntry(diskPath, buf.length);
    scheduleDiskEviction();
  } catch (err) {
    console.warn('Segment cache write failed:', err.code);
    await fsp.unlink(tmpPath).catch(() => {});
  } finally {
    releaseTmp();
    releaseTarget();
  }
}

async function downloadSegmentBuffer(vodId, seg, { signal, background, promoteSignal }) {
  throwIfAborted(signal);
  const cacheKey = `${vodId}:${seg.index}`;

  // L1: RAM LRU
  const ramCached = segmentBufCache.get(cacheKey);
  if (ramCached) {
    ramCached.ts = Date.now();
    return ramCached.buf;
  }

  const diskPath = getSegmentDiskPath(vodId, seg.index);
  return shareTransfer('segment:' + cacheKey, signal, (shared, transfer) =>
    readOrFetchSegment(seg.url, cacheKey, diskPath, shared, transfer), background, promoteSignal);
}

async function readOrFetchSegment(segUrl, cacheKey, diskPath, signal, transfer) {
  // L2: Persistent disk LRU. Coalesce concurrent reads, including the timestamp update.
  if (diskPath) {
    const release = pinSegmentPath(diskPath);
    try {
      await pendingDeletes.get(path.resolve(diskPath));
      const st = await fsp.stat(diskPath);
      if (st.isFile() && st.size >= 188) {
        const buf = await fsp.readFile(diskPath);
        if (buf.length >= 188) {
          const now = new Date();
          await fsp.utimes(diskPath, now, now).catch((err) => {
            if (err.code !== 'ENOENT') console.warn('Segment timestamp update failed:', err.code);
          });
          updateDiskEntry(diskPath, buf.length, now.getTime());
          storeInRamCache(cacheKey, buf);
          return buf;
        }
      }
    } catch {
      // miss -> download
    } finally {
      release();
    }
  }

  return withPipelineSlot(signal, transfer, async () => {
    const buf = await withSegmentSlot(signal, transfer, () => fetchSegmentBytes(segUrl, signal));
    await withDiskSlot(signal, transfer, () => writeSegmentToDisk(diskPath, buf));
    storeInRamCache(cacheKey, buf);
    return buf;
  });
}

async function fetchSegmentBytes(url, signal) {
  const request = timedRequest(signal, 30_000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: request.signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Object.assign(new Error('Segment HTTP ' + res.status), { status: res.status });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 188) throw new Error('Empty Twitch segment');

    return buf;
  } finally {
    request.dispose();
  }
}

export async function getTwitchSegments(vodIdInput, { refreshOnAuthError = true, signal = null } = {}) {
  throwIfAborted(signal);
  const vodId = extractTwitchVodId(vodIdInput) || String(vodIdInput || '').trim();
  if (!vodId) return null;

  const cached = playlistCache.get(vodId);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  return shareTransfer('playlist:' + vodId, signal, shared => loadPlaylist(vodId, refreshOnAuthError, shared));
}

async function loadPlaylist(vodId, refreshOnAuthError, signal) {
  const vod = await resolveTwitchVod(vodId, { signal });
  if (!vod?.hlsUrl) return null;

  const request = timedRequest(signal, 25_000);
  let text;
  try {
    const res = await fetch(vod.hlsUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: request.signal,
    });
    if (refreshOnAuthError && (res.status === 401 || res.status === 403)) {
      await res.body?.cancel();
      vodCache.delete(vodId);
      return loadPlaylist(vodId, false, signal);
    }
    if (!res.ok) return null;
    text = await res.text();
  } catch {
    throwIfAborted(signal);
    return null;
  } finally {
    request.dispose();
  }

  // Fallback cleanly to FFmpeg HLS URL if encrypted or using byte-ranges
  if (/#EXT-X-BYTERANGE/i.test(text)) return null;
  if (/#EXT-X-KEY:(?!.*METHOD=NONE)/i.test(text)) return null;

  const lines = text.split(/\r?\n/);
  const segments = [];
  let cursorS = 0;
  let pendingDurS = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const m = line.match(/^#EXTINF:([0-9.]+)/);
      if (m) pendingDurS = Number(m[1]);
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pendingDurS != null && Number.isFinite(pendingDurS) && pendingDurS > 0) {
      let resolvedUrl;
      try {
        resolvedUrl = new URL(line, vod.hlsUrl).toString();
      } catch {
        resolvedUrl = line;
      }
      const startS = cursorS;
      const endS = cursorS + pendingDurS;
      segments.push({
        index: segments.length,
        startS,
        endS,
        durS: pendingDurS,
        url: resolvedUrl,
      });
      cursorS = endS;
      pendingDurS = null;
    }
  }

  if (segments.length === 0) return null;
  const data = { segments, totalS: cursorS };
  throwIfAborted(signal);
  playlistCache.set(vodId, { fetchedAt: Date.now(), data });
  return data;
}

// Same playlist and ordered segment range imply identical bytes. Each reader
// owns its own seek offset and lease, including while writev is in progress.
const sharedSlices = new WeakMap();

async function writeSlice(filePath, buffers) {
  await fsp.mkdir(SEG_TMP_DIR, { recursive: true });
  orphanCleanup ??= removeOrphanSlices().catch((err) => {
    if (err.code !== 'ENOENT') console.warn('Temporary segment cleanup failed:', err.code);
  });
  const file = await fsp.open(filePath, 'wx');
  try {
    let chunks = buffers;
    while (chunks.length) {
      let { bytesWritten } = await file.writev(chunks);
      if (!bytesWritten) throw new Error('Empty Twitch segment write');
      let i = 0;
      while (i < chunks.length && bytesWritten >= chunks[i].length) bytesWritten -= chunks[i++].length;
      chunks = chunks.slice(i);
      if (bytesWritten) chunks[0] = chunks[0].subarray(bytesWritten);
    }
  } finally {
    await file.close();
  }
}

async function leaseSlice(playlist, covering, buffers, start, signal) {
  let slices = sharedSlices.get(playlist);
  if (!slices) sharedSlices.set(playlist, slices = new Map());
  const key = covering.map(s => s.index).join(',');
  let slice = slices.get(key);
  if (!slice) {
    const name = `seg_${process.pid}_${Date.now()}_${crypto.randomBytes(8).toString('hex')}.ts`;
    const filePath = path.join(SEG_TMP_DIR, name);
    slice = {
      readers: 0, filePath, release: pinSegmentPath(filePath),
      size: buffers.reduce((sum, buf) => sum + buf.length, 0),
      ready: writeSlice(filePath, buffers),
    };
    slices.set(key, slice);
  }
  slice.readers++;
  let released = false;
  const cleanup = async () => {
    if (released) return;
    released = true;
    if (--slice.readers) return;
    slices.delete(key);
    slice.release();
    await removeUnusedSegment(slice.filePath);
  };
  try {
    await slice.ready;
    throwIfAborted(signal);
    return {
      filePath: slice.filePath,
      offsetInsideS: Math.max(0, start - covering[0].startS),
      segmentCount: covering.length, byteSize: slice.size, zeroCopy: false, cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function warmSegmentWindow(vodId, startS, durS, { signal = null } = {}) {
  return loadSegmentWindow(vodId, startS, durS, signal, true);
}

export function fetchSegmentForWindow(vodId, startS, durS, { signal = null, background = false, promoteSignal } = {}) {
  return loadSegmentWindow(vodId, startS, durS, signal, false, background, promoteSignal);
}

async function loadSegmentWindow(vodIdInput, startS, durS, signal, warmOnly, background = warmOnly, promoteSignal) {
  throwIfAborted(signal);
  const vodId = extractTwitchVodId(vodIdInput) || String(vodIdInput || '').trim();

  let requestedPlaylist;
  const tryFetch = async (forceRefresh) => {
    // Late 403s must not invalidate a newer generation.
    if (forceRefresh && playlistCache.get(vodId)?.data === requestedPlaylist) {
      playlistCache.delete(vodId);
      vodCache.delete(vodId);
    }
    const pl = await getTwitchSegments(vodId, { refreshOnAuthError: !forceRefresh, signal });
    throwIfAborted(signal);
    if (!pl || !pl.segments.length) return null;
    requestedPlaylist = pl;

    const safeStart = Math.max(0, Number(startS) || 0);
    const safeEnd = safeStart + Math.max(0.5, Number(durS) || 1);

    const covering = pl.segments.filter((s) => s.endS > safeStart && s.startS < safeEnd);
    if (!covering.length || covering.length > 8) return null;

    // Reserve the path before stat and wait out any deletion already in progress.
    const buffers = [];
    if (!warmOnly && covering.length === 1) {
      const seg = covering[0];
      const diskPath = getSegmentDiskPath(vodId, seg.index);
      if (diskPath) {
        const release = pinSegmentPath(diskPath);
        let handedOff = false;
        try {
          await pendingDeletes.get(path.resolve(diskPath));
          let st = await fsp.stat(diskPath).catch(() => null);
          if (!st?.isFile() || st.size < 188) {
            buffers.push(await downloadSegmentBuffer(vodId, seg, { signal, background, promoteSignal }));
            st = await fsp.stat(diskPath).catch(() => null);
          }
          if (st?.isFile() && st.size >= 188) {
            const now = new Date();
            await fsp.utimes(diskPath, now, now).catch((err) => console.warn('Segment timestamp update failed:', err.code));
            throwIfAborted(signal);
            updateDiskEntry(diskPath, st.size, now.getTime());
            handedOff = true;
            return {
              filePath: diskPath,
              offsetInsideS: Math.max(0, safeStart - seg.startS),
              segmentCount: 1,
              byteSize: st.size,
              zeroCopy: true,
              cleanup: async () => { release(); },
            };
          }
        } finally {
          if (!handedOff) release();
        }
      }
    }

    if (!buffers.length) {
      // Limit speculative work per window too. Preserve playlist order regardless of completion order.
      const windowController = new AbortController();
      const cancel = () => windowController.abort();
      signal?.addEventListener('abort', cancel, { once: true });
      let next = 0;
      const worker = async () => {
        while (next < covering.length) {
          throwIfAborted(windowController.signal);
          const index = next++;
          const bytes = await downloadSegmentBuffer(vodId, covering[index], { signal: windowController.signal, background, promoteSignal });
          if (!warmOnly) buffers[index] = bytes;
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(3, covering.length) }, worker));
      } catch (error) {
        cancel();
        throw error;
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    }
    throwIfAborted(signal);
    if (warmOnly) return true;
    return leaseSlice(pl, covering, buffers, safeStart, signal);
  };

  try {
    return await tryFetch(false);
  } catch (err) {
    if (signal?.aborted || err?.code === 'JOB_CANCELLED') {
      throw createAbortError();
    }
    // Stale CloudFront signed URL (401/403): invalidate caches once and retry with fresh playlist
    if (err?.status === 401 || err?.status === 403) {
      try {
        return await tryFetch(true);
      } catch (retryErr) {
        if (signal?.aborted || retryErr?.code === 'JOB_CANCELLED') {
          throw createAbortError();
        }
        return null;
      }
    }
    return null;
  }
}

/**
 * Return timestamps of segments already present in L1 RAM or L2 disk cache
 * so HUD OCR can inspect them for 0 extra network bytes.
 */
export async function getCachedSegmentTimes(vodIdInput, { signal = null } = {}) {
  const vodId = extractTwitchVodId(vodIdInput) || String(vodIdInput || '').trim();
  if (!vodId) return [];
  const pl = await getTwitchSegments(vodId, { signal });
  if (!pl || !pl.segments.length) return [];

  const cachedIndices = new Set();
  for (const key of segmentBufCache.keys()) {
    if (key.startsWith(`${vodId}:`)) {
      const idx = Number(key.slice(vodId.length + 1));
      if (Number.isInteger(idx)) cachedIndices.add(idx);
    }
  }
  const vodDir = path.join(SEGMENTS_DIR, sanitizeSegPathPart(vodId));
  try {
    if (fs.existsSync(vodDir)) {
      const files = await fsp.readdir(vodDir);
      for (const f of files) {
        if (f.endsWith('.ts')) {
          const idx = Number(f.slice(0, -3));
          if (Number.isInteger(idx)) cachedIndices.add(idx);
        }
      }
    }
  } catch {
    // ignore
  }

  return [...cachedIndices]
    .sort((a, b) => a - b)
    .map((idx) => pl.segments[idx])
    .filter(Boolean)
    .map((s) => ({ index: s.index, startS: s.startS, endS: s.endS, durS: s.durS }));
}

// ---------------------------------------------------------------------------
// Twitch Clips (clips.twitch.tv/<slug> or twitch.tv/<ch>/clip/<slug>)
// ---------------------------------------------------------------------------

const CLIPS_CACHE_DIR = path.join(DATA_DIR, 'cache', 'clips');

async function resolveClipViaGql(slug, signal) {
  const query = `query ClipInfo($slug: ID!) {
    clip(slug: $slug) {
      id
      slug
      title
      createdAt
      durationSeconds
      viewCount
      thumbnailURL
      broadcaster { login displayName }
      game { name }
      videoQualities { frameRate quality sourceURL }
      playbackAccessToken(params: { platform: "web", playerType: "site" }) {
        signature
        value
      }
    }
  }`;

  const json = await fetchTwitchGql(query, { slug }, signal);
  const clip = json?.data?.clip;
  if (!clip) {
    throw new Error(`Twitch клип «${slug}» не найден (возможно, удалён или неверная ссылка).`);
  }

  const quals = Array.isArray(clip.videoQualities) ? clip.videoQualities.filter((q) => q && q.sourceURL) : [];
  if (quals.length === 0) {
    throw new Error(`У клипа «${slug}» нет доступных видеопотоков.`);
  }
  quals.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0) || (Number(b.frameRate) || 0) - (Number(a.frameRate) || 0));
  const best = quals[0];
  const token = clip.playbackAccessToken;
  let downloadUrl = best.sourceURL;
  if (token?.signature && token?.value) {
    const sep = downloadUrl.includes('?') ? '&' : '?';
    downloadUrl = `${downloadUrl}${sep}sig=${encodeURIComponent(token.signature)}&token=${encodeURIComponent(token.value)}`;
  }

  return {
    slug: clip.slug || slug,
    clipId: clip.id || slug,
    title: clip.title || `Twitch Clip ${slug}`,
    channelLogin: (clip.broadcaster?.login || '').toLowerCase(),
    channelName: clip.broadcaster?.displayName || clip.broadcaster?.login || '',
    gameName: clip.game?.name || '',
    createdAtUtc: clip.createdAt || null,
    durationS: Number(clip.durationSeconds) || 0,
    qualityLabel: best.quality ? `${best.quality}p${best.frameRate ? Math.round(best.frameRate) : ''}` : 'source',
    downloadUrl,
    canonicalUrl: canonicalTwitchClipUrl(clip.slug || slug),
  };
}

export async function downloadTwitchClip(urlInput, { signal = null } = {}) {
  throwIfAborted(signal);
  const slug = extractTwitchClipSlug(urlInput);
  if (!slug) {
    throw new Error('Некорректная ссылка на клип Twitch (ожидается clips.twitch.tv/... или twitch.tv/.../clip/...).');
  }

  return shareTransfer('clip:' + slug, signal, shared => loadClip(slug, shared));
}

async function loadClip(slug, signal) {
  const safeSlug = slug.replace(/[^A-Za-z0-9_-]/g, '_');
  await fsp.mkdir(CLIPS_CACHE_DIR, { recursive: true });
  const targetPath = path.join(CLIPS_CACHE_DIR, `${safeSlug}.mp4`);

  const metaPath = targetPath + '.json';
  const st = await fsp.stat(targetPath).catch(() => null);
  const existing = st?.isFile() && st.size >= 4096;
  if (existing) {
    const saved = await readJsonSafe(metaPath);
    throwIfAborted(signal);
    if (saved?.version === 1 && saved.slug === slug && saved.size === st.size &&
        saved.mtimeMs === st.mtimeMs && saved.meta?.clipId) {
      return { ...saved.meta, filePath: targetPath, cached: true };
    }
  }

  async function remember(metadata, cached) {
    // Only persist public metadata. The signed playback URL expires and belongs in memory only.
    const { downloadUrl, ...publicMeta } = metadata;
    try {
      const { size, mtimeMs } = await fsp.stat(targetPath);
      await writeJsonAtomic(metaPath, { version: 1, slug, size, mtimeMs, meta: publicMeta });
    } catch (error) {
      console.warn('Twitch clip metadata cache failed:', error.code);
    }
    return { ...publicMeta, filePath: targetPath, cached };
  }

  const fallback = {
    slug, clipId: slug, title: `Twitch Clip ${slug}`, channelLogin: '', channelName: '',
    gameName: '', createdAtUtc: null, durationS: 0, qualityLabel: 'source',
    canonicalUrl: canonicalTwitchClipUrl(slug),
  };
  let meta = null;
  try {
    meta = await resolveClipViaGql(slug, signal);
  } catch (gqlErr) {
    throwIfAborted(signal);
    if (existing) return remember(fallback, true);
    if (!fs.existsSync(YT_DLP_PATH)) throw gqlErr;
    const tmpOut = path.join(CLIPS_CACHE_DIR, `${safeSlug}.${process.pid}.${crypto.randomUUID()}.tmp.mp4`);
    try {
      await runProcess(YT_DLP_PATH, [
        '--no-warnings',
        '--no-playlist',
        '-f', 'mp4/best[ext=mp4]/best',
        '-o', tmpOut,
        canonicalTwitchClipUrl(slug),
      ], { timeoutMs: 90_000, maxBuffer: 8 * 1024 * 1024, signal });
      if (!fs.existsSync(tmpOut) || (await fsp.stat(tmpOut)).size < 4096) {
        throw gqlErr;
      }
      throwIfAborted(signal);
      await fsp.rename(tmpOut, targetPath);
      return remember(fallback, false);
    } catch (ytErr) {
      await fsp.unlink(tmpOut).catch(() => {});
      await fsp.unlink(tmpOut + '.part').catch(() => {});
      if (signal?.aborted || ytErr?.code === 'JOB_CANCELLED') throw createAbortError();
      if (ytErr !== gqlErr) console.warn('Twitch clip fallback failed:', ytErr.code || ytErr.name);
      throw gqlErr;
    }
  }

  throwIfAborted(signal);
  if (existing) return remember(meta, true);
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const request = timedRequest(signal, 90_000);
  try {
    const fetchMedia = () => fetch(meta.downloadUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: request.signal,
    });
    let res = await fetchMedia();
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throwIfAborted(signal);
      meta = await resolveClipViaGql(slug, request.signal);
      res = await fetchMedia();
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Не удалось скачать клип Twitch (HTTP ${res.status}).`);
    }
    if (!res.body) throw new Error('Пустой ответ Twitch');
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath, { flags: 'wx' }), {
      signal: request.signal,
    });
    const { size } = await fsp.stat(tmpPath);
    const expected = Number(res.headers.get('content-length'));
    if (size < 4096 || (expected > 0 && !res.headers.get('content-encoding') && size !== expected)) {
      throw new Error('Скачанный файл клипа слишком мал или повреждён.');
    }
    throwIfAborted(signal);
    await fsp.rename(tmpPath, targetPath);
    return remember(meta, false);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    if (signal?.aborted || err?.code === 'JOB_CANCELLED') throw createAbortError();
    if (err?.name === 'AbortError' || /operation was aborted/i.test(err?.message || '')) {
      const friendly = new Error('Таймаут скачивания клипа Twitch (90 сек). Проверьте интернет или VPN.');
      friendly.code = 'NETWORK_TIMEOUT';
      throw friendly;
    }
    throw err;
  } finally {
    request.dispose();
  }
}
