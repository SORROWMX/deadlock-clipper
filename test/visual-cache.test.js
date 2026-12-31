import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../src/ffprobe.js';
import { visualCache, markSampleFailed } from '../src/visual-cache.js';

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
