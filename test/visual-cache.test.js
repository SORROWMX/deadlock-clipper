import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../src/ffprobe.js';
import { visualCache, markSampleFailed } from '../src/visual-cache.js';

test('refreshing player detection preserves unchanged timing unless recalibration is requested', async t => {
  const cacheDir = await mkdtemp(path.join(ROOT, 'test', 'visual-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let calls = 0;
  const run = async (refreshDetection, refresh, pause = 0) => {
    const scan = visualCache({ vodId: '42' }, { cacheDir, refreshDetection, refresh, onHit() {} });
    const load = (kind, deps = []) => scan(kind, deps, Number.isInteger, async () => ++calls);
    return [await load('ocr'), await load('player:7'), await load('timing:7:8', [pause])];
  };
  assert.deepEqual(await run(false, false), [1, 2, 3]);
  assert.deepEqual(await run(true, false), [4, 5, 3]);
  assert.deepEqual(await run(false, false, 5), [4, 5, 6]);
  assert.deepEqual(await run(false, true, 5), [7, 8, 9]);
});

test('visual cache skips incomplete scans and invalidates on source or input changes', async t => {
  const cacheDir = await mkdtemp(path.join(ROOT, 'test', 'visual-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let hits = 0, calls = 0;
  const scan = (mtimeMs, windows, refresh = false) => {
    const cached = visualCache({ path: 'fixture.mp4', mtimeMs }, {
      cacheDir, refresh, onHit: () => hits++,
    });
    return cached('ocr', windows, Array.isArray, async () => {
      await Promise.resolve();
      if (++calls === 1) markSampleFailed();
      return [calls];
    });
  };
  assert.deepEqual(await scan(1, []), [1]);
  assert.deepEqual(await scan(1, []), [2]);
  assert.deepEqual(await scan(1, []), [2]);
  assert.deepEqual(await scan(2, []), [3]);
  assert.deepEqual(await scan(2, [10]), [4]);
  assert.deepEqual(await scan(2, [10], true), [5]);
  assert.equal(hits, 1);
});
