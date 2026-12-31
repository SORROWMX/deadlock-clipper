import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskLimiter, runAnalysisFfmpeg, runAnalysisMatches } from '../src/analysis-pool.js';

test('cancelled thumbnails leave the queue and active decoders keep their slot until cleanup', async () => {
  const limit = createTaskLimiter(1);
  const active = new AbortController();
  const queued = new AbortController();
  const events = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = limit(async () => {
    await gate;
    events.push('cleanup');
  }, active.signal);
  const second = limit(() => events.push('cancelled'), queued.signal);
  const last = limit(() => events.push('next'));
  active.abort();
  queued.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.deepEqual(events, []);
  release();
  await Promise.all([first, last]);
  assert.deepEqual(events, ['cleanup', 'next']);
});

test('matches can finish out of order while the final timeline stays ordered', async () => {
  const finished = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const work = runAnalysisMatches([1, 2, 3], {}, async id => {
    if (id === 1) await gate;
    finished.push(id);
    if (id === 2) release();
    return id === 3 ? null : id;
  });
  assert.deepEqual(await work, [1, 2]);
  assert.equal(finished[0], 2);
});

test('progress tracks active matches and counts completions in finish order', async () => {
  const updates = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await runAnalysisMatches([101, 102, 103], {
    onProgress: ({ active, completed, total }) => {
      assert.equal(total, 3);
      updates.push([active, completed]);
    },
  }, async id => {
    if (id === 101) await gate;
    if (id === 103) release();
    return id;
  });
  assert.deepEqual(updates.slice(0, 4), [
    [[0], 0], [[0, 1], 0], [[0], 1], [[0, 2], 1],
  ]);
  assert.deepEqual(updates.at(-1), [[], 3]);
});

test('Steam-enabled analysis never starts a speculative second request', async () => {
  const started = [];
  await assert.rejects(runAnalysisMatches([1, 2], { allowSteam: true }, async id => {
    started.push(id);
    await Promise.resolve();
    throw new Error('quota');
  }), /quota/);
  assert.deepEqual(started, [1]);
});

test('fatal analysis errors cancel and drain the sibling before returning', async () => {
  const started = [];
  let cleaned = false;
  await assert.rejects(runAnalysisMatches([1, 2, 3], {}, async (id, index, signal) => {
    started.push(id);
    if (id === 1) throw new Error('metadata failed');
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    cleaned = true;
  }), /metadata failed/);
  assert.deepEqual(started, [1, 2]);
  assert.equal(cleaned, true);
});

test('cancelling a queued decoder releases its wait without leaking slots', async () => {
  const decoder = new AbortController();
  const running = Array.from({ length: 4 }, () =>
    runAnalysisFfmpeg(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { signal: decoder.signal }));
  const queued = new AbortController();
  const pending = runAnalysisFfmpeg('nonexistent-binary', [], { signal: queued.signal });
  queued.abort();
  try {
    await assert.rejects(pending, { code: 'JOB_CANCELLED' });
  } finally {
    decoder.abort();
    await Promise.allSettled(running);
  }
  const value = await runAnalysisFfmpeg(process.execPath, ['-e', 'process.stdout.write("ok")']);
  assert.equal(value.toString(), 'ok');
});
