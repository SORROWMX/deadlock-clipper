import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { FFMPEG_PATH, THUMBS_DIR, PREVIEWS_DIR, probeEncoders, runProcess, createAbortError, throwIfAborted } from './ffprobe.js';
import { ensureDataDirs } from './deadlock-api.js';
import { getFfmpegReconnectArgs, fetchSegmentForWindow } from './twitch-vod.js';

export const PRESETS = [
  {
    id: 'center_zoom',
    name: '9:16 Центр (фулл)',
    description: 'Полноэкранный кроп по центру на прицел и бейдж убийства',
    aspect: '9:16',
    resolution: '1080x1920',
    lossless: false,
  },
  {
    id: 'blur_bg',
    name: '9:16 Размытый фон',
    description: 'Размытый вертикальный фон + чёткий геймплей 16:9 по центру',
    aspect: '9:16',
    resolution: '1080x1920',
    lossless: false,
  },
  {
    id: 'blur_bg_killfeed',
    name: '9:16 Фон + Killfeed',
    description: 'Размытый фон + геймплей 16:9 + увеличенный killfeed сверху',
    aspect: '9:16',
    resolution: '1080x1920',
    lossless: false,
  },
  {
    id: 'original_16_9',
    name: '16:9 Оригинал',
    description: 'Быстрая нарезка без перекодирования (-c copy)',
    aspect: '16:9',
    resolution: 'source',
    lossless: true,
  },
];

const thumbInFlight = new Map();
const previewInFlight = new Map();
const MAX_PREVIEW_FILES = 30;
const PREVIEW_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function normalizeFps(value, fallback = 60) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(240, Math.max(1, Math.round(n)));
}

export function normalizeVolume(value, fallback = 100) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(200, Math.max(0, Math.round(n)));
}

function getAudioArgs(volumePercent) {
  const vol = normalizeVolume(volumePercent, 100);
  if (vol === 0) {
    return ['-an'];
  }
  const args = [];
  if (Math.abs(vol - 100) >= 0.5) {
    args.push('-af', `volume=${(vol / 100).toFixed(2)}`);
  }
  args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
  return args;
}

function sanitizeFilenamePart(str) {
  return String(str || '')
    .replace(/:/g, '-')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64) || 'clip';
}

export async function resolveEncoderId(requested) {
  const probe = await probeEncoders();
  if (!requested || requested === 'auto') {
    return probe.defaultEncoder || 'libx264';
  }
  const found = probe.encoders.find((e) => e.id === requested && e.available);
  if (found) return found.id;
  return probe.defaultEncoder || 'libx264';
}

function getVideoEncoderArgs(encoderId, quality = 'balanced') {
  const q = quality === 'fast' || quality === 'high' ? quality : 'balanced';

  switch (encoderId) {
    case 'h264_nvenc': {
      const preset = q === 'fast' ? 'p2' : q === 'high' ? 'p6' : 'p4';
      const cq = q === 'fast' ? '26' : q === 'high' ? '18' : '22';
      return ['-c:v', 'h264_nvenc', '-preset', preset, '-rc', 'vbr', '-cq', cq, '-b:v', '0', '-profile:v', 'high'];
    }
    case 'h264_amf': {
      const amfQ = q === 'fast' ? 'speed' : q === 'high' ? 'quality' : 'balanced';
      const qp = q === 'fast' ? '26' : q === 'high' ? '18' : '22';
      return ['-c:v', 'h264_amf', '-quality', amfQ, '-rc', 'cqp', '-qp_i', qp, '-qp_p', qp];
    }
    case 'h264_qsv': {
      const qsvPreset = q === 'fast' ? 'veryfast' : q === 'high' ? 'slow' : 'medium';
      const gq = q === 'fast' ? '26' : q === 'high' ? '18' : '22';
      return ['-c:v', 'h264_qsv', '-preset', qsvPreset, '-global_quality', gq];
    }
    case 'libx264':
    default: {
      const x264Preset = q === 'fast' ? 'ultrafast' : q === 'high' ? 'medium' : 'veryfast';
      const crf = q === 'fast' ? '25' : q === 'high' ? '18' : '21';
      return ['-c:v', 'libx264', '-preset', x264Preset, '-crf', crf, '-profile:v', 'high'];
    }
  }
}

export function buildFilterGraph(presetId, targetFps = 60) {
  const fps = normalizeFps(targetFps, 60);

  if (presetId === 'center_zoom') {
    return {
      filterComplex:
        `[0:v]fps=${fps},` +
        `crop='min(iw,trunc(ih*9/16/2)*2)':'min(ih,trunc(iw*16/9/2)*2)':(iw-ow)/2:(ih-oh)/2,` +
        `scale=1080:1920:flags=lanczos,setsar=1[v]`,
      mapVideo: '[v]',
    };
  }

  if (presetId === 'blur_bg') {
    // Downscale to 135x240, blur & run eq on 64x fewer pixels before fast_bilinear upscale (~17.6% faster)
    return {
      filterComplex:
        `[0:v]fps=${fps},split=2[bgsrc][fgsrc];` +
        `[bgsrc]scale=135:240:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=135:240,boxblur=7:2,eq=brightness=-0.12:saturation=1.15,scale=1080:1920:flags=fast_bilinear[bg];` +
        `[fgsrc]scale=1080:-2:flags=lanczos[fg];` +
        `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]`,
      mapVideo: '[v]',
    };
  }

  if (presetId === 'blur_bg_killfeed') {
    // Blurred 9:16 bg (eq before upscale) + crisp 16:9 gameplay (1080x608 at y=680) + enlarged top-left killfeed strip
    return {
      filterComplex:
        `[0:v]fps=${fps},split=3[bgsrc][fgsrc][kfsrc];` +
        `[bgsrc]scale=135:240:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=135:240,boxblur=7:2,eq=brightness=-0.14:saturation=1.12,scale=1080:1920:flags=fast_bilinear[bg];` +
        `[fgsrc]scale=1080:-2:flags=lanczos[fg];` +
        `[kfsrc]crop=iw*0.24:ih*0.17:0:ih*0.17,scale=1020:-2:flags=lanczos,pad=iw+6:ih+6:3:3:color=0x0d0f14@0.8[kf];` +
        `[bg][fg]overlay=0:680[mid];` +
        `[mid][kf]overlay=(W-w)/2:680-h-22,setsar=1[v]`,
      mapVideo: '[v]',
    };
  }

  return null;
}

export function buildExportArgs({
  videoPath,
  outputPath,
  startS,
  durationS,
  presetId = 'blur_bg',
  encoderId = 'libx264',
  quality = 'balanced',
  fps = 60,
  volume = 100,
  sourceFps = 0,
  isMpegTs = false,
  isRemote = false,
  useCudaDecode = false,
}) {
  const safeStart = Math.max(0, Number(startS) || 0);
  const safeDuration = Math.max(0.5, Number(durationS) || 5);
  const safeFps = normalizeFps(fps, 60);
  const safeVol = normalizeVolume(volume, 100);

  // Two-stage accurate seek for non-copy re-encodes eliminates MPEG-TS initial frozen/duplicate frames
  const needsAccurateTwoStage = presetId !== 'original_16_9'
    || (sourceFps > 0 && Math.abs(safeFps - sourceFps) > 1);
  const leadS = needsAccurateTwoStage && isMpegTs && !isRemote ? Math.min(safeStart, 4) : 0;
  const preSeekS = safeStart - leadS;

  const args = [
    '-hide_banner',
    '-y',
    '-fflags', '+genpts',
    ...(useCudaDecode && presetId !== 'original_16_9' && !isRemote ? ['-hwaccel', 'cuda'] : []),
    ...getFfmpegReconnectArgs(isRemote),
    '-ss', preSeekS.toFixed(3),
    '-i', videoPath,
  ];
  if (leadS > 0.001) {
    args.push('-ss', leadS.toFixed(3));
  }
  args.push('-t', safeDuration.toFixed(3));

  if (presetId === 'original_16_9') {
    const needsVideoReencode = sourceFps > 0 && Math.abs(safeFps - sourceFps) > 1;
    args.push('-map', '0:v:0', '-map', '0:a:0?');
    if (needsVideoReencode) {
      args.push(
        '-vf', `fps=${safeFps},setsar=1`,
        '-fps_mode', 'cfr',
        '-r', String(safeFps),
        ...getVideoEncoderArgs(encoderId, quality),
        '-pix_fmt', 'yuv420p',
        ...getAudioArgs(safeVol)
      );
    } else {
      args.push('-c:v', 'copy');
      if (safeVol === 0) {
        args.push('-an');
      } else if (Math.abs(safeVol - 100) >= 0.5) {
        args.push('-af', `volume=${(safeVol / 100).toFixed(2)}`, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
      } else {
        args.push('-c:a', 'copy');
        if (isMpegTs) {
          args.push('-bsf:a', 'aac_adtstoasc');
        }
      }
      args.push('-avoid_negative_ts', 'make_zero');
    }
    args.push('-movflags', '+faststart', outputPath);
    return args;
  }

  const graph = buildFilterGraph(presetId, safeFps);
  if (!graph) {
    throw new Error(`Неизвестный пресет: ${presetId}`);
  }

  args.push(
    '-filter_complex', graph.filterComplex,
    '-map', graph.mapVideo,
    '-map', '0:a:0?',
    '-fps_mode', 'cfr',
    '-r', String(safeFps),
    ...getVideoEncoderArgs(encoderId, quality),
    '-pix_fmt', 'yuv420p',
    ...getAudioArgs(safeVol),
    '-movflags', '+faststart',
    outputPath
  );

  return args;
}

function parseFfmpegTimeSeconds(line) {
  const m = String(line || '').match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

export async function exportClip({
  videoPath,
  outputDir,
  clip,
  preset = 'blur_bg',
  encoder = 'auto',
  quality = 'balanced',
  fps = 60,
  volume = 100,
  sourceFps = 0,
  isMpegTs = false,
  isRemote = false,
  vodId = null,
  signal = null,
  onProgress,
}) {
  throwIfAborted(signal);
  if (!fs.existsSync(FFMPEG_PATH)) {
    throw new Error(`Не найден ffmpeg.exe: ${FFMPEG_PATH}`);
  }
  await fsp.mkdir(outputDir, { recursive: true });

  const normalizedPreset = PRESETS.some((p) => p.id === preset) ? preset : 'blur_bg';
  const safeFps = normalizeFps(fps, 60);
  const safeVolume = normalizeVolume(volume, 100);
  const needsOriginalVideoReencode = normalizedPreset === 'original_16_9'
    && sourceFps > 0
    && Math.abs(safeFps - sourceFps) > 1;
  const resolvedEncoder = normalizedPreset === 'original_16_9' && !needsOriginalVideoReencode
    ? 'copy'
    : await resolveEncoderId(encoder);

  const startS = Math.max(0, Number(clip.vodStartS) || 0);
  const endS = Math.max(startS + 0.5, Number(clip.vodEndS) || startS + 9);
  const durationS = Math.round((endS - startS) * 1000) / 1000;

  // Reuse cached Twitch .ts segments when possible (zero double/triple CloudFront downloads!)
  let segSlice = null;
  if (isRemote && vodId) {
    segSlice = await fetchSegmentForWindow(vodId, startS, durationS + 0.5, { signal }).catch((err) => {
      if (err?.code === 'JOB_CANCELLED' || signal?.aborted) throw createAbortError();
      return null;
    });
  }
  throwIfAborted(signal);
  const inputTarget = segSlice ? segSlice.filePath : videoPath;
  const effectiveStartS = segSlice ? segSlice.offsetInsideS : startS;
  const effectiveIsRemote = segSlice ? false : isRemote;

  const filename = [
    sanitizeFilenamePart(clip.matchId || 'match'),
    sanitizeFilenamePart(clip.gameClock || `${Math.round(startS)}s`),
    sanitizeFilenamePart(clip.multiLabel || '1K'),
    sanitizeFilenamePart(normalizedPreset),
  ].join('_') + '.mp4';

  const outputPath = path.join(outputDir, filename);
  const startedAt = Date.now();
  const tryCudaDecode = resolvedEncoder === 'h264_nvenc' && normalizedPreset !== 'original_16_9' && !effectiveIsRemote;

  const runEncodeAttempt = (useCudaDecode) => {
    const args = buildExportArgs({
      videoPath: inputTarget,
      outputPath,
      startS: effectiveStartS,
      durationS,
      presetId: normalizedPreset,
      encoderId: resolvedEncoder,
      quality,
      fps: safeFps,
      volume: safeVolume,
      sourceFps,
      isMpegTs,
      isRemote: effectiveIsRemote,
      useCudaDecode,
    });
    let stderrTail = '';
    let abortedDuringRun = false;

    return new Promise((resolve, reject) => {
      let settled = false;
      const proc = spawn(FFMPEG_PATH, args, { windowsHide: true });

      const onAbort = signal
        ? () => {
            abortedDuringRun = true;
            try { proc.kill('SIGKILL'); } catch {}
            if (!settled) {
              settled = true;
              reject(createAbortError());
            }
          }
        : null;

      if (signal && onAbort) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const cleanupAbort = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };

      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderrTail = (stderrTail + text).slice(-4000);
        if (onProgress && !abortedDuringRun) {
          const curS = parseFfmpegTimeSeconds(text);
          if (curS != null) {
            const pct = Math.min(99, Math.max(0, Math.round((curS / durationS) * 100)));
            onProgress(pct, curS);
          }
        }
      });

      proc.on('error', (err) => {
        cleanupAbort();
        if (settled) return;
        settled = true;
        reject(abortedDuringRun ? createAbortError() : err);
      });
      proc.on('close', (code) => {
        cleanupAbort();
        if (settled) return;
        settled = true;
        if (abortedDuringRun || signal?.aborted) {
          reject(createAbortError());
          return;
        }
        if (code !== 0) {
          const errLine = stderrTail.trim().split(/\r?\n/).slice(-4).join(' | ');
          reject(new Error(`FFmpeg завершился с кодом ${code}: ${errLine}`));
          return;
        }
        resolve();
      });
    });
  };

  try {
    try {
      await runEncodeAttempt(tryCudaDecode);
    } catch (err) {
      if (err?.code === 'JOB_CANCELLED' || signal?.aborted) throw err;
      if (tryCudaDecode) {
        await fsp.unlink(outputPath).catch(() => {});
        await runEncodeAttempt(false);
      } else {
        throw err;
      }
    }
  } catch (err) {
    if (err?.code === 'JOB_CANCELLED' || signal?.aborted) {
      await fsp.unlink(outputPath).catch(() => {});
    }
    throw err;
  } finally {
    if (segSlice) await segSlice.cleanup();
  }

  const stat = await fsp.stat(outputPath).catch(() => null);
  if (!stat || stat.size === 0) {
    throw new Error(`Экспортированный файл пуст или не создан: ${outputPath}`);
  }

  const renderMs = Date.now() - startedAt;
  return {
    clipId: clip.id,
    outputPath,
    filename,
    sizeBytes: stat.size,
    durationS,
    fps: safeFps,
    volume: safeVolume,
    renderMs,
    encoderUsed: resolvedEncoder,
    preset: normalizedPreset,
    url: `/api/output?path=${encodeURIComponent(outputPath)}`,
  };
}

export async function generateThumbnail({ videoPath, cacheKeyBase = '', timeS, width = 480, isRemote = false, vodId = null }) {
  ensureDataDirs();
  if (!fs.existsSync(FFMPEG_PATH)) {
    throw new Error(`Не найден ffmpeg.exe: ${FFMPEG_PATH}`);
  }

  let inputTarget = videoPath;
  let idPart = cacheKeyBase;

  if (!isRemote) {
    const absPath = path.resolve(videoPath);
    const stat = await fsp.stat(absPath);
    if (!stat.isFile()) {
      throw new Error(`Файл не найден: ${absPath}`);
    }
    inputTarget = absPath;
    idPart = `${absPath}|${stat.size}|${Math.round(stat.mtimeMs)}`;
  } else if (!idPart) {
    idPart = videoPath;
  }

  const safeT = Math.max(0, Math.round((Number(timeS) || 0) * 10) / 10);
  const safeW = Math.min(1280, Math.max(120, Math.round(Number(width) || 480)));
  const key = crypto
    .createHash('sha1')
    .update(`${idPart}|${safeT.toFixed(1)}|${safeW}`)
    .digest('hex');

  const outPath = path.join(THUMBS_DIR, `${key}.jpg`);
  if (fs.existsSync(outPath)) {
    const existing = await fsp.stat(outPath).catch(() => null);
    if (existing && existing.size > 0) return outPath;
  }

  if (thumbInFlight.has(key)) {
    return thumbInFlight.get(key);
  }

  const promise = (async () => {
    const tmpPath = `${outPath}.${process.pid}.tmp.jpg`;
    let segSlice = null;
    try {
      if (isRemote && vodId) {
        segSlice = await fetchSegmentForWindow(vodId, safeT, 1.5).catch(() => null);
      }
      const effectiveInput = segSlice ? segSlice.filePath : inputTarget;
      const effectiveSeek = segSlice ? segSlice.offsetInsideS : safeT;
      const effectiveRemote = segSlice ? false : isRemote;
      const vfChain = `scale=${safeW}:-2:flags=bilinear:out_range=full,format=yuvj420p`;

      const runThumbAttempt = async (preSeekS, postSeekS) => {
        const args = [
          '-hide_banner',
          '-loglevel', 'error',
          '-y',
          ...getFfmpegReconnectArgs(effectiveRemote),
        ];
        if (preSeekS > 0.001) args.push('-ss', preSeekS.toFixed(2));
        args.push('-i', effectiveInput);
        if (postSeekS > 0.001) args.push('-ss', postSeekS.toFixed(2));
        args.push(
          '-frames:v', '1',
          '-vf', vfChain,
          '-strict', 'unofficial',
          '-q:v', '4',
          tmpPath
        );
        await runProcess(FFMPEG_PATH, args, { timeoutMs: effectiveRemote ? 30_000 : 20_000 });
        const st = await fsp.stat(tmpPath).catch(() => null);
        return Boolean(st && st.size > 0);
      };

      // Twitch segment slices are short (~10s): output-seek guarantees an I-frame and avoids 0-frame MPEG-TS seeks
      let ok = segSlice
        ? await runThumbAttempt(0, effectiveSeek)
        : await runThumbAttempt(effectiveSeek, 0);

      if (!ok) {
        await fsp.unlink(tmpPath).catch(() => {});
        const leadS = Math.min(effectiveSeek, segSlice ? effectiveSeek : 4);
        ok = await runThumbAttempt(effectiveSeek - leadS, leadS);
      }
      if (!ok && segSlice) {
        await fsp.unlink(tmpPath).catch(() => {});
        ok = await runThumbAttempt(0, 0);
      }
      if (!ok) {
        throw new Error(`FFmpeg не извлёк кадр превью на t=${safeT.toFixed(1)}s`);
      }

      await fsp.rename(tmpPath, outPath);
      return outPath;
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      if (segSlice) await segSlice.cleanup();
      thumbInFlight.delete(key);
    }
  })();

  thumbInFlight.set(key, promise);
  return promise;
}

async function cleanupOldPreviews() {
  try {
    const entries = await fsp.readdir(PREVIEWS_DIR);
    const files = [];
    const now = Date.now();
    for (const name of entries) {
      if (!name.endsWith('.mp4')) continue;
      const fullPath = path.join(PREVIEWS_DIR, name);
      try {
        const stat = await fsp.stat(fullPath);
        if (now - stat.mtimeMs > PREVIEW_MAX_AGE_MS) {
          await fsp.unlink(fullPath).catch(() => {});
        } else {
          files.push({ fullPath, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // ignore
      }
    }
    if (files.length > MAX_PREVIEW_FILES) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = files.slice(0, files.length - MAX_PREVIEW_FILES);
      for (const f of excess) {
        await fsp.unlink(f.fullPath).catch(() => {});
      }
    }
  } catch {
    // non-fatal cleanup
  }
}

function getPreviewVideoArgs(encoderId) {
  switch (encoderId) {
    case 'h264_nvenc':
      // Ultra-fast preview: zero B-frames, GOP 30 (0.5s seeking), no negative DTS
      return ['-c:v', 'h264_nvenc', '-preset', 'p1', '-rc', 'vbr', '-cq', '25', '-b:v', '0', '-g', '30', '-bf', '0', '-profile:v', 'main'];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '25', '-qp_p', '25', '-g', '30', '-bf', '0'];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '25', '-g', '30', '-bf', '0'];
    case 'libx264':
    default:
      return ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '24', '-g', '30', '-bf', '0', '-profile:v', 'main'];
  }
}

export async function computePreviewCacheKey({ videoPath, cacheKeyBase = '', startS, endS, padS = 0, isRemote = false }) {
  let idPart = cacheKeyBase;
  if (!isRemote) {
    const absPath = path.resolve(videoPath);
    const stat = await fsp.stat(absPath);
    if (!stat.isFile()) {
      throw new Error(`Файл не найден: ${absPath}`);
    }
    idPart = `${absPath}|${stat.size}|${Math.round(stat.mtimeMs)}`;
  } else if (!idPart) {
    idPart = videoPath;
  }

  const safePad = Math.max(0, Math.min(10, Number(padS) || 0));
  const safeStart = Math.max(0, (Number(startS) || 0) - safePad);
  const safeEnd = Math.max(safeStart + 0.5, (Number(endS) || safeStart + 9) + safePad);
  const durationS = Math.round((safeEnd - safeStart) * 1000) / 1000;

  const key = crypto
    .createHash('sha1')
    .update(`preview_v3|${idPart}|${safeStart.toFixed(2)}|${safeEnd.toFixed(2)}`)
    .digest('hex');
  return { key, safeStart, safeEnd, durationS, outPath: path.join(PREVIEWS_DIR, `${key}.mp4`) };
}

export async function isPreviewCached(opts) {
  try {
    const { outPath } = await computePreviewCacheKey(opts);
    const st = await fsp.stat(outPath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

export async function getDirCacheStats(dirPath, exts = null) {
  let files = 0;
  let bytes = 0;
  try {
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (exts && !exts.includes(path.extname(entry.name).toLowerCase())) continue;
      try {
        const st = await fsp.stat(path.join(dirPath, entry.name));
        files++;
        bytes += st.size;
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore missing dir
  }
  return { files, bytes };
}

export async function clearDirCache(dirPath, exts = null) {
  let files = 0;
  let bytes = 0;
  try {
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (exts && !exts.includes(ext)) continue;
      const fullPath = path.join(dirPath, entry.name);
      try {
        const st = await fsp.stat(fullPath);
        await fsp.unlink(fullPath);
        files++;
        bytes += st.size;
      } catch {
        // ignore locked/in-use files
      }
    }
  } catch {
    // ignore missing dir
  }
  return { files, bytes };
}

export async function generatePreviewClip({
  videoPath,
  cacheKeyBase = '',
  startS,
  endS,
  padS = 0,
  isRemote = false,
  vodId = null,
  signal = null,
}) {
  throwIfAborted(signal);
  ensureDataDirs();
  fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
  if (!fs.existsSync(FFMPEG_PATH)) {
    throw new Error(`Не найден ffmpeg.exe: ${FFMPEG_PATH}`);
  }

  const inputTarget = isRemote ? videoPath : path.resolve(videoPath);
  const { key, safeStart, durationS, outPath } = await computePreviewCacheKey({
    videoPath,
    cacheKeyBase,
    startS,
    endS,
    padS,
    isRemote,
  });

  if (fs.existsSync(outPath)) {
    const existing = await fsp.stat(outPath).catch(() => null);
    if (existing && existing.size > 0) {
      const now = new Date();
      fsp.utimes(outPath, now, now).catch(() => {});
      return { outputPath: outPath, durationS, cached: true };
    }
  }

  if (previewInFlight.has(key)) {
    return previewInFlight.get(key);
  }

  const promise = (async () => {
    const tmpPath = `${outPath}.${process.pid}.tmp.mp4`;
    // 4s pre-roll decode guarantees a real I-frame before safeStart so zero frames are duplicated
    const leadS = Math.min(safeStart, isRemote ? 3 : 4);
    const preSeekS = safeStart - leadS;
    let segSlice = null;
    try {
      if (isRemote && vodId) {
        segSlice = await fetchSegmentForWindow(vodId, preSeekS, durationS + leadS + 0.5, { signal }).catch((err) => {
          if (err?.code === 'JOB_CANCELLED' || signal?.aborted) throw createAbortError();
          return null;
        });
      }
      throwIfAborted(signal);
      const effectiveInput = segSlice ? segSlice.filePath : inputTarget;
      const effectivePreSeek = segSlice ? segSlice.offsetInsideS : preSeekS;
      const effectiveRemote = segSlice ? false : isRemote;
      const reconnect = getFfmpegReconnectArgs(effectiveRemote);

      const encId = await resolveEncoderId('auto');
      const runEncode = async (codecId) => {
        const args = [
          '-hide_banner',
          '-loglevel', 'error',
          '-y',
          '-fflags', '+genpts',
          ...reconnect,
          '-ss', effectivePreSeek.toFixed(3),
          '-i', effectiveInput,
        ];
        if (leadS > 0.001) {
          args.push('-ss', leadS.toFixed(3));
        }
        args.push(
          '-t', durationS.toFixed(3),
          '-map', '0:v:0',
          '-map', '0:a:0?',
          '-vf', 'setsar=1',
          '-fps_mode', 'cfr',
          '-r', '60',
          ...getPreviewVideoArgs(codecId),
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac',
          '-b:a', '128k',
          '-ar', '48000',
          '-ac', '2',
          '-af', 'aresample=async=1:first_pts=0',
          '-movflags', '+faststart',
          tmpPath
        );
        await runProcess(FFMPEG_PATH, args, { timeoutMs: effectiveRemote ? 60_000 : 35_000, signal });
      };

      try {
        await runEncode(encId);
      } catch (encErr) {
        if (encErr?.code === 'JOB_CANCELLED' || signal?.aborted) {
          throw createAbortError();
        }
        if (encId !== 'libx264') {
          await fsp.unlink(tmpPath).catch(() => {});
          await runEncode('libx264');
        } else {
          throw encErr;
        }
      }

      const finalStat = await fsp.stat(tmpPath).catch(() => null);
      if (!finalStat || finalStat.size === 0) {
        throw new Error('Не удалось создать предпросмотр MP4');
      }
      await fsp.rename(tmpPath, outPath);
      cleanupOldPreviews().catch(() => {});
      return { outputPath: outPath, durationS, cached: false };
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      if (segSlice) await segSlice.cleanup();
      previewInFlight.delete(key);
    }
  })();

  previewInFlight.set(key, promise);
  return promise;
}
