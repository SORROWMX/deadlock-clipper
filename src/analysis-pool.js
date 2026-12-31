import { createAbortError, runRawStdout, throwIfAborted } from './ffprobe.js';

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
export async function runAnalysisMatches(ids, { signal, allowSteam }, analyze) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  throwIfAborted(signal);
  signal?.addEventListener('abort', cancel, { once: true });
  let next = 0;
  let error;
  const results = new Array(ids.length);
  async function worker() {
    while (!controller.signal.aborted && next < ids.length) {
      const index = next++;
      try {
        results[index] = await analyze(ids[index], index, controller.signal);
      } catch (err) {
        error ??= err;
        cancel();
      }
    }
  }
  try {
    // A speculative second request must never spend a Steam quota.
    await Promise.all(allowSteam ? [worker()] : [worker(), worker()]);
    throwIfAborted(signal);
    if (error) throw error;
    return results.filter(Boolean);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
