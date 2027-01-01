import { createAbortError, runRawStdout, throwIfAborted } from './ffprobe.js';
import { setTimeout as delay } from 'node:timers/promises';

// Cancel queued work immediately. Running work retains its slot through cleanup.
export function createTaskLimiter(limit) {
  const waiters = new Set();
  let active = 0;
  return async function run(task, signal) {
    throwIfAborted(signal);
    if (active < limit) active++;
    else {
      await new Promise((resolve, reject) => {
        const admit = () => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          waiters.delete(admit);
          reject(createAbortError());
        };
        waiters.add(admit);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    try {
      throwIfAborted(signal);
      return await task();
    } finally {
      const next = waiters.values().next().value;
      if (next) {
        waiters.delete(next);
        next();
      } else active--;
    }
  };
}

const limitAnalysis = createTaskLimiter(4);

export function runAnalysisFfmpeg(exe, args, opts = {}) {
  return limitAnalysis(() => runRawStdout(exe, args, opts), opts.signal);
}

// Each worker owns at most one match. On failure stop the sibling and wait
// for cleanup before allowing the job to emit its terminal event.
export async function runAnalysisMatches(ids, { signal, allowSteam, onProgress, retryDelay, prepare }, analyze) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  throwIfAborted(signal);
  signal?.addEventListener('abort', cancel, { once: true });
  const queue = ids.map((_, index) => ({ index, attempt: 0, readyAt: 0 }));
  let error;
  const results = new Array(ids.length);
  const active = new Map();
  let completed = 0;
  const report = () => onProgress?.({
    active: [...active.keys()], completed, total: ids.length,
    retrying: [...active].filter(([, attempt]) => attempt > 0).map(([index]) => index),
  });
  async function worker() {
    while (!controller.signal.aborted && queue.length) {
      const { index, attempt, readyAt } = queue.shift();
      try {
        active.set(index, attempt);
        report();
        const wait = readyAt - Date.now();
        if (wait > 0) await delay(wait, null, { signal: controller.signal });
        results[index] = await analyze(ids[index], index, controller.signal, attempt);
        if (controller.signal.aborted) return;
        active.delete(index);
        completed++;
        report();
      } catch (err) {
        if (controller.signal.aborted) return;
        const ms = retryDelay?.(err, attempt);
        if (Number.isFinite(ms) && ms >= 0) {
          active.delete(index);
          queue.push({ index, attempt: attempt + 1, readyAt: Date.now() + ms });
          continue;
        }
        error = err;
        cancel();
      }
    }
  }
  try {
    prepare?.(controller.signal);
    // A speculative second request must never spend a Steam quota.
    await Promise.all(allowSteam ? [worker()] : [worker(), worker()]);
    throwIfAborted(signal);
    if (error) throw error;
    return results.filter(Boolean);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
