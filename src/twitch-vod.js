import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, DATA_DIR, SEGMENTS_DIR, resolveBinary, runProcess, createAbortError, throwIfAborted } from './ffprobe.js';
import { getSettings, DEFAULT_SEGMENT_CACHE_MAX_MB } from './settings.js';

export const YT_DLP_PATH = resolveBinary('yt-dlp.exe');
const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const CACHE_TTL_MS = 20 * 60 * 1000;
const SEG_TMP_DIR = path.join(DATA_DIR, 'cache', 'seg_tmp');
const MAX_SEG_CACHE_ITEMS = 48;
const MAX_SEG_CACHE_BYTES = 200 * 1024 * 1024;
const MB = 1024 * 1024;

let segmentDiskCacheMaxBytes = (getSettings().segmentCacheMaxMb || DEFAULT_SEGMENT_CACHE_MAX_MB) * MB;
let evictionPromise = null;

const vodCache = new Map();
const playlistCache = new Map(); // vodId -> { fetchedAt, data }
const segmentBufCache = new Map(); // segKey -> { buf, size, ts }
const segmentInFlight = new Map(); // segKey -> Promise<Buffer>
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

// Clean any orphaned temp segment slices from prior runs
try {
  if (fs.existsSync(SEG_TMP_DIR)) {
    for (const f of fs.readdirSync(SEG_TMP_DIR)) {
      if (f.endsWith('.ts') || f.endsWith('.tmp')) {
        fs.unlinkSync(path.join(SEG_TMP_DIR, f));
      }
    }
  }
} catch {
  // ignore cleanup errors
}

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

async function fetchTwitchGql(query, variables = {}, timeoutMs = 20_000, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(TWITCH_GQL_URL, {
        method: 'POST',
        headers: {
          'Client-Id': TWITCH_CLIENT_ID,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        body: JSON.stringify({ query, variables }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Twitch GQL HTTP ${res.status}`);
      }
      return await res.json();
    } catch (err) {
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
      clearTimeout(timer);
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

async function resolveViaGql(vodId) {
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

  const json = await fetchTwitchGql(query, { id: String(vodId) });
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  let m3u8Text;
  let usherStatus;
  try {
    const res = await fetch(usherUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: controller.signal,
    });
    usherStatus = res.status;
    m3u8Text = await res.text();
  } catch (err) {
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
    clearTimeout(timer);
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

async function resolveViaYtDlp(vodId) {
  if (!fs.existsSync(YT_DLP_PATH)) {
    throw new Error('bin\\yt-dlp.exe не найден для резервного получения Twitch VOD.');
  }
  const url = canonicalTwitchUrl(vodId);
  const { stdout } = await runProcess(
    YT_DLP_PATH,
    ['--no-playlist', '--dump-json', '-f', 'best[ext=mp4]/best', url],
    { timeoutMs: 30_000, maxBuffer: 12 * 1024 * 1024 }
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

export async function resolveTwitchVod(input, { forceRefresh = false } = {}) {
  const vodId = extractTwitchVodId(input) || (/^\d{6,}$/.test(String(input || '').trim()) ? String(input).trim() : null);
  if (!vodId) {
    throw new Error(`Некорректная ссылка на Twitch VOD: ${input}`);
  }

  const cached = vodCache.get(vodId);
  if (cached && !forceRefresh && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  let data;
  try {
    data = await resolveViaGql(vodId);
  } catch (gqlErr) {
    // Only fall back to yt-dlp if GQL failed due to parsing/network/token quirk (or when yt-dlp exists)
    if (fs.existsSync(YT_DLP_PATH)) {
      try {
        data = await resolveViaYtDlp(vodId);
      } catch (ytErr) {
        const msg = /подписчик|приватн|не найден|удалён/i.test(gqlErr.message)
          ? gqlErr.message
          : `${gqlErr.message} (yt-dlp: ${ytErr.message.slice(0, 140)})`;
        throw new Error(msg);
      }
    } else {
      throw gqlErr;
    }
  }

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

async function evictDiskSegmentsIfNeeded() {
  const { items, totalBytes } = await listDiskSegmentEntries();
  if (totalBytes <= segmentDiskCacheMaxBytes) return;

  items.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remaining = totalBytes;
  const touchedDirs = new Set();

  for (const item of items) {
    if (remaining <= segmentDiskCacheMaxBytes) break;
    try {
      await fsp.unlink(item.fullPath);
      remaining = Math.max(0, remaining - item.size);
      touchedDirs.add(item.dirPath);
    } catch {
      // ignore
    }
  }

  for (const dirPath of touchedDirs) {
    try {
      const rest = await fsp.readdir(dirPath);
      if (rest.length === 0) {
        await fsp.rmdir(dirPath).catch(() => {});
      }
    } catch {
      // ignore
    }
  }
}

function scheduleDiskEviction() {
  if (evictionPromise) return;
  evictionPromise = evictDiskSegmentsIfNeeded()
    .catch(() => {})
    .finally(() => { evictionPromise = null; });
}

export async function getSegmentCacheStats() {
  const { items, totalBytes } = await listDiskSegmentEntries();
  return {
    files: items.length,
    bytes: totalBytes,
    maxBytes: segmentDiskCacheMaxBytes,
    ramFiles: segmentBufCache.size,
    ramBytes: segmentCacheBytes,
  };
}

export async function clearSegmentCaches() {
  segmentBufCache.clear();
  segmentCacheBytes = 0;

  const { items, totalBytes } = await listDiskSegmentEntries();
  const dirs = new Set();
  let files = 0;
  let bytes = 0;

  for (const item of items) {
    dirs.add(item.dirPath);
    try {
      await fsp.unlink(item.fullPath);
      files++;
      bytes += item.size;
    } catch {
      // ignore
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
            await fsp.unlink(path.join(p, f)).catch(() => {});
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

  // Also clean temp concatenated slices
  try {
    if (fs.existsSync(SEG_TMP_DIR)) {
      const tmpEntries = await fsp.readdir(SEG_TMP_DIR);
      for (const f of tmpEntries) {
        if (f.endsWith('.ts') || f.endsWith('.tmp')) {
          await fsp.unlink(path.join(SEG_TMP_DIR, f)).catch(() => {});
        }
      }
    }
  } catch {
    // ignore
  }

  return { files, bytes: bytes || (files > 0 ? totalBytes : 0) };
}

async function writeSegmentToDisk(diskPath, buf) {
  if (!diskPath || !buf || buf.length === 0) return;
  if (buf.length > segmentDiskCacheMaxBytes) return;
  try {
    await fsp.mkdir(path.dirname(diskPath), { recursive: true });
    const tmpPath = `${diskPath}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmpPath, buf);
    await fsp.rename(tmpPath, diskPath);
    scheduleDiskEviction();
  } catch {
    // non-fatal disk cache write failure
  }
}

async function downloadSegmentBuffer(vodId, seg, { signal = null } = {}) {
  throwIfAborted(signal);
  const segUrl = seg.url;
  const cacheKey = `${vodId}:${seg.index}`;

  // L1: RAM LRU
  const ramCached = segmentBufCache.get(cacheKey);
  if (ramCached) {
    ramCached.ts = Date.now();
    return ramCached.buf;
  }

  // L2: Persistent disk LRU
  const diskPath = getSegmentDiskPath(vodId, seg.index);
  if (diskPath) {
    try {
      const st = await fsp.stat(diskPath);
      if (st.isFile() && st.size >= 188) {
        const buf = await fsp.readFile(diskPath);
        if (buf.length >= 188) {
          const now = new Date();
          fsp.utimes(diskPath, now, now).catch(() => {});
          storeInRamCache(cacheKey, buf);
          return buf;
        }
      }
    } catch {
      // miss -> download
    }
  }

  if (segmentInFlight.has(cacheKey)) {
    const buf = await segmentInFlight.get(cacheKey);
    throwIfAborted(signal);
    return buf;
  }

  const promise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    const onAbort = signal ? () => controller.abort() : null;
    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const res = await fetch(segUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Segment HTTP ${res.status}`);
      }
      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length >= 188) {
        storeInRamCache(cacheKey, buf);
        await writeSegmentToDisk(diskPath, buf);
      }
      return buf;
    } catch (err) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      segmentInFlight.delete(cacheKey);
    }
  })();

  segmentInFlight.set(cacheKey, promise);
  return promise;
}

export async function getTwitchSegments(vodIdInput) {
  const vodId = extractTwitchVodId(vodIdInput) || String(vodIdInput || '').trim();
  if (!vodId) return null;

  const cached = playlistCache.get(vodId);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  const vod = await resolveTwitchVod(vodId);
  if (!vod?.hlsUrl) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  let text;
  try {
    const res = await fetch(vod.hlsUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    text = await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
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
  playlistCache.set(vodId, { fetchedAt: Date.now(), data });
  return data;
}

export async function fetchSegmentForWindow(vodIdInput, startS, durS, { signal = null } = {}) {
  throwIfAborted(signal);
  const vodId = extractTwitchVodId(vodIdInput) || String(vodIdInput || '').trim();
  const pl = await getTwitchSegments(vodId);
  if (!pl || !pl.segments.length) return null;

  const safeStart = Math.max(0, Number(startS) || 0);
  const safeEnd = safeStart + Math.max(0.5, Number(durS) || 1);

  const covering = pl.segments.filter((s) => s.endS > safeStart && s.startS < safeEnd);
  if (!covering.length || covering.length > 4) return null;

  try {
    // Download covering segments sequentially to avoid saturating CloudFront TCP
    const buffers = [];
    for (const seg of covering) {
      throwIfAborted(signal);
      buffers.push(await downloadSegmentBuffer(vodId, seg, { signal }));
    }
    const combined = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
    if (!combined || combined.length < 188) return null;

    await fsp.mkdir(SEG_TMP_DIR, { recursive: true });
    const tmpName = `seg_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.ts`;
    const filePath = path.join(SEG_TMP_DIR, tmpName);
    await fsp.writeFile(filePath, combined);

    return {
      filePath,
      offsetInsideS: Math.max(0, safeStart - covering[0].startS),
      segmentCount: covering.length,
      byteSize: combined.length,
      cleanup: () => fsp.unlink(filePath).catch(() => {}),
    };
  } catch (err) {
    if (signal?.aborted || err?.code === 'JOB_CANCELLED') {
      throw createAbortError();
    }
    return null;
  }
}

/**
 * Return timestamps of segments already present in L1 RAM or L2 disk cache
 * so HUD OCR can inspect them for 0 extra network bytes.
 */
export async function getCachedSegmentTimes(vodIdInput) {
  const vodId = extractTwitchVodId(vodIdInput) || String(vodIdInput || '').trim();
  if (!vodId) return [];
  const pl = await getTwitchSegments(vodId);
  if (!pl || !pl.segments.length) return [];

  const cachedIndices = new Set();
  for (const key of segmentBufCache.keys()) {
    if (key.startsWith(`${vodId}:`)) {
      const idx = Number(key.slice(vodId.length + 1));
      if (Number.isInteger(idx)) cachedIndices.add(idx);
    }
  }
  const vodDir = path.join(SEG_DISK_DIR, String(vodId).replace(/[^0-9a-zA-Z_-]/g, ''));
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

async function resolveClipViaGql(slug) {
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

  const json = await fetchTwitchGql(query, { slug });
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

  const safeSlug = slug.replace(/[^A-Za-z0-9_-]/g, '_');
  await fsp.mkdir(CLIPS_CACHE_DIR, { recursive: true });
  const targetPath = path.join(CLIPS_CACHE_DIR, `${safeSlug}.mp4`);

  let meta = null;
  try {
    meta = await resolveClipViaGql(slug);
  } catch (gqlErr) {
    if (!fs.existsSync(YT_DLP_PATH)) throw gqlErr;
    const tmpOut = path.join(CLIPS_CACHE_DIR, `${safeSlug}.${process.pid}.${Date.now()}.tmp.mp4`);
    try {
      await runProcess(YT_DLP_PATH, [
        '--no-warnings',
        '--no-playlist',
        '-f', 'mp4/best[ext=mp4]/best',
        '-o', tmpOut,
        canonicalTwitchClipUrl(slug),
      ], { timeoutMs: 90_000, maxBuffer: 8 * 1024 * 1024, signal });
      if (!fs.existsSync(tmpOut) || (await fsp.stat(tmpOut)).size < 1024) {
        throw gqlErr;
      }
      await fsp.rename(tmpOut, targetPath);
      return {
        slug,
        clipId: slug,
        title: `Twitch Clip ${slug}`,
        channelLogin: '',
        channelName: '',
        gameName: '',
        createdAtUtc: null,
        durationS: 0,
        qualityLabel: 'source',
        canonicalUrl: canonicalTwitchClipUrl(slug),
        filePath: targetPath,
        cached: false,
      };
    } catch (ytErr) {
      await fsp.unlink(tmpOut).catch(() => {});
      if (signal?.aborted || ytErr?.code === 'JOB_CANCELLED') throw createAbortError();
      throw gqlErr;
    }
  }

  try {
    const st = await fsp.stat(targetPath);
    if (st.isFile() && st.size >= 4096) {
      return { ...meta, filePath: targetPath, cached: true };
    }
  } catch {
    // download fresh
  }

  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  const onAbort = signal ? () => controller.abort() : null;
  if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(meta.downloadUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Не удалось скачать клип Twitch (HTTP ${res.status}).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4096) {
      throw new Error('Скачанный файл клипа слишком мал или повреждён.');
    }
    await fsp.writeFile(tmpPath, buf);
    await fsp.rename(tmpPath, targetPath);
    return { ...meta, filePath: targetPath, cached: false };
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
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
