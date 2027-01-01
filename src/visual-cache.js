import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { CACHE_DIR, readJsonSafe, writeJsonAtomic, throwIfAborted } from './ffprobe.js';

const sampling = new AsyncLocalStorage();

// A transient FFmpeg failure must not make an incomplete pause table persistent.
export function markSampleFailed() {
  const job = sampling.getStore();
  if (job) job.incomplete = true;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function visualCache(video, { refresh, refreshDetection, signal, onHit, cacheDir = CACHE_DIR }) {
  const source = video.vodId || video.path;
  const version = [5, video.sizeBytes, video.mtimeMs, video.durationS, video.vodStartUtcS,
    video.width, video.height, video.fps, process.env.DEADLOCK_PAUSE_SEARCH_SECONDS];
  return async (kind, dependencies, valid, compute) => {
    throwIfAborted(signal);
    const file = path.join(cacheDir, 'visual_' + digest([source, kind]) + '.json');
    const fingerprint = digest([version, dependencies]);
    const detection = kind === 'ocr' || kind.startsWith('player:');
    if (!refresh && !(refreshDetection && detection)) {
      const cached = await readJsonSafe(file);
      throwIfAborted(signal);
      if (cached?.fingerprint === fingerprint && valid(cached.value)) {
        onHit();
        return cached.value;
      }
    }
    const job = { incomplete: false };
    const value = await sampling.run(job, compute);
    throwIfAborted(signal);
    if (!job.incomplete && valid(value)) {
      await writeJsonAtomic(file, { fingerprint, value }).catch(err => {
        console.warn('Visual cache write failed', err.code);
      });
    }
    return value;
  };
}
