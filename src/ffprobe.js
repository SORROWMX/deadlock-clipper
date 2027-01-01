import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT = path.resolve(__dirname, '..');
export const INSTALL_ROOT = process.env.CLIPPER_INSTALL_ROOT || ROOT;
export const DATA_DIR = path.join(INSTALL_ROOT, 'data');
export const CACHE_DIR = path.join(DATA_DIR, 'cache');
export const SEGMENTS_DIR = path.join(CACHE_DIR, 'segments');
export const THUMBS_DIR = path.join(DATA_DIR, 'thumbs');
export const PREVIEWS_DIR = path.join(DATA_DIR, 'previews');
export const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
export const cacheActivity = new EventEmitter();

// Only cache files whose mtime is not part of a source fingerprint.
export function touchCacheFile(file) {
  const now = new Date();
  return fsp.lutimes(file, now, now).catch(error => {
    if (error.code !== 'ENOENT') console.warn('Cache timestamp:', error.code);
  });
}
export const SHARED_BIN_DIR = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'DeadlockClipper', 'bin')
  : '';

export function resolveBinary(exeName) {
  const localCandidate = path.join(INSTALL_ROOT, 'bin', exeName);
  if (fs.existsSync(localCandidate)) return localCandidate;

  if (SHARED_BIN_DIR) {
    const sharedCandidate = path.join(SHARED_BIN_DIR, exeName);
    if (fs.existsSync(sharedCandidate)) return sharedCandidate;
  }

  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir || /sharex/i.test(dir)) continue;
    const candidate = path.join(dir, exeName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible PATH entry
    }
  }

  return localCandidate;
}

export const FFMPEG_PATH = resolveBinary('ffmpeg.exe');
export const FFPROBE_PATH = resolveBinary('ffprobe.exe');

const ENCODER_CANDIDATES = [
  { id: 'h264_nvenc', label: 'NVIDIA NVENC (GPU)', isHardware: true },
  { id: 'h264_amf', label: 'AMD AMF (GPU)', isHardware: true },
  { id: 'h264_qsv', label: 'Intel Quick Sync (GPU)', isHardware: true },
  { id: 'libx264', label: 'x264 (CPU)', isHardware: false },
];

let cachedVersion = null;
let cachedEncoderProbe = null;
let encoderProbePromise = null;
const probeVideoCache = new Map(); // absPath -> { size, mtimeMs, data }
const MAX_PROBE_CACHE = 64;

export function createAbortError(message = 'Задача отменена пользователем') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'JOB_CANCELLED';
  return err;
}

export function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

export async function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    if (path.dirname(filePath) === CACHE_DIR) await touchCacheFile(filePath);
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

// Concurrent renames onto the same file can fail with EPERM on Windows.
const jsonWrites = new Map();
export async function writeJsonAtomic(filePath, data, { pretty = false } = {}) {
  const key = path.resolve(filePath);
  const payload = typeof data === 'string'
    ? data
    : JSON.stringify(data, null, pretty ? 2 : 0);
  const previous = jsonWrites.get(key);
  const pending = (previous || Promise.resolve()).catch(() => {}).then(() => replaceJson(key, payload));
  jsonWrites.set(key, pending);
  try {
    await pending;
  } finally {
    if (jsonWrites.get(key) === pending) jsonWrites.delete(key);
  }
}

async function replaceJson(filePath, payload) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tmpPath, payload, 'utf8');
    await fsp.rename(tmpPath, filePath);
    if (filePath.startsWith(CACHE_DIR + path.sep)) cacheActivity.emit('write');
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// Publish completed renders without replacing an earlier export. CapCut imports
// always use independent copies so edits to the source cannot alter a project.
export async function publishMedia(source, destination, { temporary = false } = {}) {
  const { dir, name, ext } = path.parse(destination);
  let link = temporary;
  for (let n = 1; ; n++) {
    const target = n === 1 ? destination : path.join(dir, `${name}_${n}${ext}`);
    try {
      if (link) {
        try {
          await fsp.link(source, target);
        } catch (err) {
          if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV', 'EINVAL'].includes(err.code)) throw err;
          link = false;
        }
      }
      if (!link) await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      return target;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

export function runProcess(exe, args, { timeoutMs = 30_000, maxBuffer = 16 * 1024 * 1024, signal = null, encoding = undefined } = {}) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise((resolve, reject) => {
    let cancelled = false;
    const opts = {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer,
    };
    if (encoding !== undefined) {
      opts.encoding = encoding;
    }
    const child = execFile(
      exe,
      args,
      opts,
      (err, stdout, stderr) => {
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort);
        }
        // Free the worker slot and remove temporary files only after the child exits.
        if (cancelled) return reject(createAbortError());
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      }
    );

    const onAbort = signal
      ? () => {
          cancelled = true;
          try { child.kill('SIGKILL'); } catch {}
        }
      : null;

    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// execFile rejects failed, timed-out and truncated commands; never score partial output.
export async function runRawStdout(exe, args, options = {}) {
  const { stdout } = await runProcess(exe, args, { ...options, encoding: 'buffer' });
  return stdout;
}

export function checkBinariesExist() {
  return {
    ffmpegExists: fs.existsSync(FFMPEG_PATH),
    ffprobeExists: fs.existsSync(FFPROBE_PATH),
  };
}

export async function getFfmpegVersion() {
  if (cachedVersion) return cachedVersion;
  if (!fs.existsSync(FFMPEG_PATH)) {
    return null;
  }
  try {
    const { stdout, stderr } = await runProcess(FFMPEG_PATH, ['-version'], { timeoutMs: 8000 });
    const text = String(stdout || stderr || '');
    const match = text.match(/ffmpeg version\s+([^\s]+)/i);
    cachedVersion = match ? match[1] : text.split(/\r?\n/)[0]?.trim() || 'unknown';
    return cachedVersion;
  } catch {
    return null;
  }
}

function parseFraction(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const s = String(value || '').trim();
  if (!s || s === '0/0') return 0;
  const parts = s.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den !== 0) {
      return num / den;
    }
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function parseIsoUtcSeconds(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  // FFmpeg sometimes outputs "2026-12-27T19:15:17" without trailing Z (UTC in timed_id3)
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)
    ? trimmed
    : trimmed.replace(' ', 'T') + 'Z';
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function extractTimedId3FromText(text) {
  const result = {
    creationTimeIso: null,
    ingestR: null,
    streamOffsetS: null,
  };
  if (!text) return result;

  const ctMatch = text.match(/creation_time\s*:\s*([0-9T:\-.+Z ]+)/i);
  if (ctMatch) {
    result.creationTimeIso = ctMatch[1].trim();
  }
  const ingestMatch = text.match(/ingest_r\s*[:=]\s*"?(\d{10,16})"?/i);
  if (ingestMatch) {
    const raw = Number(ingestMatch[1]);
    if (Number.isFinite(raw)) {
      result.ingestR = raw > 1e12 ? raw / 1000 : raw;
    }
  }
  const offsetMatch = text.match(/stream_offset\s*[:=]\s*"?([0-9.]+)"?/i);
  if (offsetMatch) {
    const raw = Number(offsetMatch[1]);
    if (Number.isFinite(raw)) {
      result.streamOffsetS = raw;
    }
  }
  return result;
}

function parseTimedId3FromTags(tags) {
  const result = {
    creationTimeIso: null,
    ingestR: null,
    streamOffsetS: null,
  };
  if (!tags || typeof tags !== 'object') return result;

  for (const [k, v] of Object.entries(tags)) {
    const lk = k.toLowerCase();
    const sv = String(v ?? '').trim();
    if (!sv) continue;
    if (lk === 'creation_time' && !result.creationTimeIso) {
      result.creationTimeIso = sv;
    } else if (lk.includes('ingest_r') && result.ingestR == null) {
      const n = Number(sv);
      if (Number.isFinite(n)) result.ingestR = n > 1e12 ? n / 1000 : n;
    } else if (lk.includes('stream_offset') && result.streamOffsetS == null) {
      const n = Number(sv);
      if (Number.isFinite(n)) result.streamOffsetS = n;
    } else if (lk.includes('segmentmetadata') || lk.includes('id3')) {
      const nested = extractTimedId3FromText(sv);
      if (!result.creationTimeIso && nested.creationTimeIso) result.creationTimeIso = nested.creationTimeIso;
      if (result.ingestR == null && nested.ingestR != null) result.ingestR = nested.ingestR;
      if (result.streamOffsetS == null && nested.streamOffsetS != null) result.streamOffsetS = nested.streamOffsetS;
    }
  }
  return result;
}

async function probeTimedId3Fallback(videoPath) {
  if (!fs.existsSync(FFMPEG_PATH)) {
    return { creationTimeIso: null, ingestR: null, streamOffsetS: null, hasTimedId3: false };
  }
  try {
    await runProcess(FFMPEG_PATH, ['-hide_banner', '-i', videoPath], { timeoutMs: 12_000 });
    return { creationTimeIso: null, ingestR: null, streamOffsetS: null, hasTimedId3: false };
  } catch (err) {
    const stderr = String(err.stderr || '');
    const parsed = extractTimedId3FromText(stderr);
    return {
      ...parsed,
      hasTimedId3: /timed_id3/i.test(stderr),
    };
  }
}

async function probeTimedId3Packets(videoPath, dataStreamIndex) {
  if (!fs.existsSync(FFPROBE_PATH) || dataStreamIndex == null) return null;
  try {
    const { stdout } = await runProcess(
      FFPROBE_PATH,
      [
        '-v', 'quiet',
        '-read_intervals', '%+5',
        '-select_streams', String(dataStreamIndex),
        '-show_packets',
        '-show_entries', 'packet=pts_time:packet_tags',
        '-print_format', 'json',
        videoPath,
      ],
      { timeoutMs: 10_000, maxBuffer: 4 * 1024 * 1024 }
    );
    const json = JSON.parse(stdout || '{}');
    const packets = Array.isArray(json.packets) ? json.packets : [];
    for (const pkt of packets) {
      if (pkt.tags) {
        const parsed = parseTimedId3FromTags(pkt.tags);
        if (parsed.creationTimeIso || parsed.ingestR != null || parsed.streamOffsetS != null) {
          return parsed;
        }
      }
    }
  } catch {
    // non-fatal fallback
  }
  return null;
}

export async function probeVideo(videoPath, { lightweight = false, signal = null } = {}) {
  throwIfAborted(signal);
  const absPath = path.resolve(videoPath);
  const stat = await fsp.stat(absPath);
  if (!stat.isFile()) {
    throw new Error(`Путь не является файлом: ${absPath}`);
  }

  // Fast cache hit keyed by (absPath, size, mtimeMs) — skips spawning ffprobe on repeat preview/export
  const cached = !lightweight && probeVideoCache.get(absPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return { ...cached.data };
  }

  if (!fs.existsSync(FFPROBE_PATH)) {
    throw new Error(`Не найден ffprobe.exe: ${FFPROBE_PATH}`);
  }

  const { stdout } = await runProcess(
    FFPROBE_PATH,
    [
      '-v', 'quiet',
      '-print_format', 'json',
      ...(lightweight
        ? ['-show_entries', 'format=duration,format_name,start_time:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration,start_time,sample_rate,channels']
        : ['-show_format', '-show_streams']),
      absPath,
    ],
    { timeoutMs: 20_000, maxBuffer: 8 * 1024 * 1024, signal }
  );

  const info = JSON.parse(stdout || '{}');
  const format = info.format || {};
  const streams = Array.isArray(info.streams) ? info.streams : [];

  const videoStream = streams.find((s) => s.codec_type === 'video') || null;
  const audioStream = streams.find((s) => s.codec_type === 'audio') || null;
  const timedId3Stream = streams.find(
    (s) => s.codec_type === 'data' && String(s.codec_name || '').toLowerCase().includes('timed_id3')
  ) || null;

  let fps = 0;
  if (videoStream) {
    fps = parseFraction(videoStream.avg_frame_rate) || parseFraction(videoStream.r_frame_rate) || 0;
    if (fps > 0) fps = Math.round(fps * 100) / 100;
  }

  const durationS = Number(format.duration ?? videoStream?.duration ?? 0) || 0;
  const startTimeS = Number(format.start_time ?? videoStream?.start_time ?? 0) || 0;

  // Gather timed_id3 metadata from stream tags, format tags, first packets, and stderr fallback
  let meta = {
    creationTimeIso: null,
    ingestR: null,
    streamOffsetS: null,
  };
  let hasTimedId3 = Boolean(timedId3Stream);

  const timedTags = parseTimedId3FromTags(timedId3Stream?.tags);
  const sources = [
    timedTags,
    parseTimedId3FromTags(format.tags),
    parseTimedId3FromTags(videoStream?.tags),
  ];
  for (const s of sources) {
    if (!meta.creationTimeIso && s.creationTimeIso) meta.creationTimeIso = s.creationTimeIso;
    if (meta.ingestR == null && s.ingestR != null) meta.ingestR = s.ingestR;
    if (meta.streamOffsetS == null && s.streamOffsetS != null) meta.streamOffsetS = s.streamOffsetS;
  }

  if (!lightweight && timedId3Stream && (!timedTags.creationTimeIso || meta.ingestR == null)) {
    const pktMeta = await probeTimedId3Packets(absPath, timedId3Stream.index);
    if (pktMeta) {
      if (!timedTags.creationTimeIso && pktMeta.creationTimeIso) timedTags.creationTimeIso = pktMeta.creationTimeIso;
      if (meta.ingestR == null && pktMeta.ingestR != null) meta.ingestR = pktMeta.ingestR;
      if (meta.streamOffsetS == null && pktMeta.streamOffsetS != null) meta.streamOffsetS = pktMeta.streamOffsetS;
    }
  }

  if (!lightweight && !timedTags.creationTimeIso && meta.ingestR == null && (timedId3Stream || !meta.creationTimeIso)) {
    const fb = await probeTimedId3Fallback(absPath);
    hasTimedId3 = hasTimedId3 || fb.hasTimedId3;
    if (!meta.creationTimeIso && fb.creationTimeIso) meta.creationTimeIso = fb.creationTimeIso;
    if (meta.ingestR == null && fb.ingestR != null) meta.ingestR = fb.ingestR;
    if (meta.streamOffsetS == null && fb.streamOffsetS != null) meta.streamOffsetS = fb.streamOffsetS;
  }

  // Container creation_time often records a remux, not the original broadcast.
  const ingest = meta.ingestR >= 1e9 && meta.ingestR < 1e10 ? meta.ingestR : null;
  const vodStartUtcS = ingest ?? parseIsoUtcSeconds(timedTags.creationTimeIso);
  const utcSource = ingest != null ? 'ingest_r' : vodStartUtcS != null ? 'timed_id3' : null;
  const creationTimeIso = vodStartUtcS != null ? new Date(vodStartUtcS * 1000).toISOString() : meta.creationTimeIso;

  const result = {
    path: absPath,
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    format: String(format.format_name || 'unknown'),
    durationS,
    startTimeS,
    width: Number(videoStream?.width || 0),
    height: Number(videoStream?.height || 0),
    fps,
    videoCodec: videoStream?.codec_name || null,
    audioCodec: audioStream?.codec_name || null,
    audioSampleRate: Number(audioStream?.sample_rate || 0) || null,
    audioChannels: Number(audioStream?.channels || 0) || null,
    hasTimedId3,
    hasAudio: Boolean(audioStream),
    utcSource,
    creationTimeIso,
    vodStartUtcS,
    ingestR: meta.ingestR,
    streamOffsetS: meta.streamOffsetS,
  };

  if (lightweight) return result;
  if (probeVideoCache.size >= MAX_PROBE_CACHE) {
    const oldestKey = probeVideoCache.keys().next().value;
    if (oldestKey !== undefined) probeVideoCache.delete(oldestKey);
  }
  probeVideoCache.set(absPath, { size: stat.size, mtimeMs: stat.mtimeMs, data: result });
  return { ...result };
}

async function testEncoder(encoderId) {
  if (!fs.existsSync(FFMPEG_PATH)) return false;
  try {
    await runProcess(
      FFMPEG_PATH,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', 'color=c=black:s=256x256:r=30:d=0.2',
        '-c:v', encoderId,
        '-pix_fmt', 'yuv420p',
        '-f', 'null',
        '-',
      ],
      { timeoutMs: 10_000 }
    );
    return true;
  } catch {
    return false;
  }
}

export async function probeEncoders({ forceRefresh = false } = {}) {
  if (cachedEncoderProbe && !forceRefresh) return cachedEncoderProbe;
  if (encoderProbePromise && !forceRefresh) return encoderProbePromise;

  encoderProbePromise = (async () => {
    const results = [];
    for (const candidate of ENCODER_CANDIDATES) {
      const available = await testEncoder(candidate.id);
      results.push({
        id: candidate.id,
        label: candidate.label,
        isHardware: candidate.isHardware,
        available,
        recommended: false,
      });
    }

    const firstAvailable = results.find((e) => e.available);
    const defaultEncoder = firstAvailable ? firstAvailable.id : 'libx264';
    if (firstAvailable) {
      firstAvailable.recommended = true;
    }

    cachedEncoderProbe = {
      encoders: results,
      defaultEncoder,
    };
    return cachedEncoderProbe;
  })();

  try {
    return await encoderProbePromise;
  } finally {
    encoderProbePromise = null;
  }
}
