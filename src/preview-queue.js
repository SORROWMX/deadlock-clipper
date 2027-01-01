// One slot stays available for playback even during a burst of speculative requests.
export function createPreviewQueue({ concurrency = 2, maxWaiting = 8 } = {}) {
  const jobs = new Map();
  const waiting = [];
  const running = new Set();
  const busy = () => Object.assign(new Error('Очередь предпросмотра занята'), { code: 'PREVIEW_BUSY' });

  function drain() {
    while (running.size < concurrency && waiting.length) {
      let index = waiting.findIndex(job => job.viewers > 0);
      if (index < 0) {
        if (running.size && running.size >= concurrency - 1) return;
        index = 0;
      }
      const [job] = waiting.splice(index, 1);
      running.add(job);
      run(job);
    }
  }

  async function run(job) {
    try {
      const result = await job.task(job.abort.signal, job.promote.signal);
      job.readers.forEach(reader => reader.resolve(result));
    } catch (error) {
      job.readers.forEach(reader => reader.reject(error));
    } finally {
      running.delete(job);
      if (jobs.get(job.key) === job) jobs.delete(job.key);
      drain();
    }
  }

  return async function request(key, task, { background, signal }) {
    signal.throwIfAborted();
    let job = jobs.get(key);
    if (!job) {
      if (waiting.length >= maxWaiting) {
        const index = waiting.findIndex(item => !item.viewers);
        if (index < 0) throw busy();
        const [discarded] = waiting.splice(index, 1);
        jobs.delete(discarded.key);
        discarded.readers.forEach(reader => reader.reject(busy()));
      }
      job = { key, task, abort: new AbortController(), promote: new AbortController(), readers: new Set(), viewers: 0 };
      jobs.set(key, job);
      waiting.push(job);
    }
    let reader;
    const result = new Promise((resolve, reject) => { reader = { resolve, reject }; });
    job.readers.add(reader);
    if (!background) {
      job.viewers++;
      // The download may already be queued behind other speculative reads.
      job.promote.abort();
    }
    const disconnect = () => {
      reader.reject(signal.reason);
      job.readers.delete(reader);
      if (!background) job.viewers--;
      if (!job.readers.size && jobs.get(key) === job) {
        jobs.delete(key);
        const index = waiting.indexOf(job);
        if (index !== -1) waiting.splice(index, 1);
        job.abort.abort();
      }
    };
    signal.addEventListener('abort', disconnect, { once: true });
    drain();
    try {
      return await result;
    } finally {
      signal.removeEventListener('abort', disconnect);
    }
  };
}
