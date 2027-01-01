import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mergeKillsIntoClips } from '../src/deadlock-api.js';
import { canCopyVideo, pinCacheFile, clearDirCache } from '../src/exporter.js';
import { createPreviewQueue } from '../src/preview-queue.js';
import { readStoredJson, serializeUpdates } from '../src/json-store.js';
import { calibrateMatchOffset, calibratePauseOffsetTable } from '../src/auto-detect.js';
import { checkBinariesExist, FFMPEG_PATH, ROOT, publishMedia, runRawStdout } from '../src/ffprobe.js';

test('parallel renders preserve existing exports and draft copies survive source edits', async t => {
  const dir = await mkdtemp(path.join(ROOT, 'test', 'publish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'clip.mp4');
  await writeFile(destination, 'original');
  const paths = await Promise.all(['one', 'two'].map(async name => {
    const source = path.join(dir, name + '.tmp.mp4');
    await writeFile(source, name);
    return publishMedia(source, destination, { temporary: true });
  }));
  assert.equal(new Set(paths).size, 2);
  assert.equal(await readFile(destination, 'utf8'), 'original');
  const draft = await publishMedia(paths[0], path.join(dir, 'draft.mp4'));
  await writeFile(paths[0], 'edited');
  assert.equal(await readFile(draft, 'utf8'), 'one');
  assert.equal(await readFile(paths[1], 'utf8'), 'two');
});

test('a pause between kills affects both the last marker and the clip end', () => {
  const [clip] = mergeKillsIntoClips([{ gameTimeS: 10 }, { gameTimeS: 15 }], {
    matchId: 1, offsetS: 30, prePadS: 6, postPadS: 3,
    offsetTable: [{ fromGameTimeS: 0, offsetS: 30 }, { fromGameTimeS: 12, offsetS: 50 }],
  });
  assert.deepEqual(clip.victims.map(v => v.vodEventS), [40, 65]);
  assert.deepEqual([clip.vodStartS, clip.vodLastEventS, clip.vodEndS], [34, 65, 68]);
});

test('copy requires a known frame rate and original layout', () => {
  for (const fps of [0, NaN, 30]) assert.equal(canCopyVideo('original_16_9', fps, 60), false);
  assert.equal(canCopyVideo('original_16_9', 59.94, 60), true);
  assert.equal(canCopyVideo('original_16_9', 60, 60, 1.25), false);
  assert.equal(canCopyVideo('original_16_9', 60, 60, 0, 1, 4), false);
  assert.equal(canCopyVideo('original_16_9', 60, 60, 0, 4, 4), true);
  assert.equal(canCopyVideo('blur_bg', 60, 60), false);
});

test('cache clearing respects multiple readers, active encodes and idempotent release', async t => {
  const dir = await mkdtemp(path.join(ROOT, 'test', 'cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ['read.mp4', 'old.jpg', 'a.tmp.jpg', 'b.tmp.mp4']) await writeFile(path.join(dir, file), 'x');
  const release = pinCacheFile(path.join(dir, 'read.mp4'));
  const other = pinCacheFile(path.join(dir, 'read.mp4'));
  assert.equal((await clearDirCache(dir)).files, 1);
  release();
  release();
  assert.equal((await clearDirCache(dir)).files, 0);
  other();
  assert.equal((await clearDirCache(dir)).files, 1);
});

test('concurrent updates run in order even after errors and corrupt JSON is preserved', async t => {
  const dir = await mkdtemp(path.join(ROOT, 'test', 'json-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'store.json');
  await writeFile(file, '{');
  await assert.rejects(readStoredJson(file, []), /JSON/);
  const update = serializeUpdates(async value => {
    if (!value) throw new Error('test');
    const data = await readStoredJson(file, []);
    await writeFile(file, JSON.stringify([...data, value]));
  });
  await writeFile(file, '[]');
  await Promise.all([update(1), assert.rejects(update(0)), update(2)]);
  assert.deepEqual(await readStoredJson(file), [1, 2]);
});

test('shared preview is cancelled only after the last viewer leaves', async () => {
  const request = createPreviewQueue();
  const a = new AbortController(), b = new AbortController();
  let started = 0, worker;
  const task = signal => new Promise(resolve => {
    started++;
    worker = signal;
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const first = request('same', task, { signal: a.signal });
  const second = request('same', task, { signal: b.signal });
  a.abort();
  await assert.rejects(first);
  assert.equal(started, 1);
  assert.equal(worker.aborted, false);
  b.abort();
  await assert.rejects(second);
  assert.equal(worker.aborted, true);
  assert.equal(await request('same', async () => 42, { signal: new AbortController().signal }), 42);
});

test('playback promotes an in-flight prefetch without cancelling or duplicating it', async () => {
  const request = createPreviewQueue();
  const background = new AbortController();
  const viewer = new AbortController();
  let finish, active, promoted;
  const task = (signal, promoteSignal) => new Promise(resolve => {
    active = signal;
    promoted = promoteSignal;
    finish = resolve;
  });
  const preload = request('clip', task, { signal: background.signal, background: true });
  assert.equal(promoted.aborted, false);
  const play = request('clip', () => assert.fail('duplicate decode'), { signal: viewer.signal });
  assert.equal(promoted.aborted, true);
  background.abort();
  await assert.rejects(preload);
  assert.equal(active.aborted, false);
  finish('ready');
  assert.equal(await play, 'ready');
});

test('raw stdout rejects a failed process even with partial data', async () => {
  await assert.rejects(runRawStdout(process.execPath, ['-e', 'process.stdout.write("abc"); process.exitCode = 1']), { code: 1 });
});

test('cancelling a running process returns a cancellation error', async () => {
  const controller = new AbortController();
  const task = runRawStdout(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { signal: controller.signal });
  controller.abort();
  await assert.rejects(task, { code: 'JOB_CANCELLED' });
});

test('without UTC a single event is insufficient for visual alignment', async () => {
  const result = await calibrateMatchOffset('', [{ gameTimeS: 10 }], 1000, null);
  assert.equal(result.calibrated, false);
  assert.equal(result.method, 'missing_utc');
});

test('pause refinement finds the banner onset between coarse probes', async t => {
  if (!checkBinariesExist().ffmpegExists) return t.skip('FFmpeg unavailable');
  const dir = await mkdtemp(path.join(ROOT, 'test', 'pause-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'pause.mp4');
  await runRawStdout(FFMPEG_PATH, [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=640x360:r=10:d=32',
    '-vf', "drawbox=x=266:y=263:w=73:h=17:color=0xce404b:t=fill:enable='between(t,23,30)'",
    '-c:v', 'libx264', '-preset', 'ultrafast', file,
  ]);
  const table = await calibratePauseOffsetTable(file, {
    death_details: [{ game_time_s: 10, death_duration_s: 12 }],
  }, 0, { vodDurationS: 32 });
  assert.equal(table.length, 2);
  assert.ok(Math.abs(table[1].offsetS - 13) <= 0.5);
});

test('two independent badges can align a recording without UTC', async t => {
  if (!checkBinariesExist().ffmpegExists) return t.skip('FFmpeg unavailable');
  const dir = await mkdtemp(path.join(ROOT, 'test', 'hud-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'hud.mp4');
  await runRawStdout(FFMPEG_PATH, [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=10:d=24',
    '-vf', "drawbox=x=150:y=44:w=20:h=16:color=red:t=fill:enable='between(t,8,9.3)+between(t,18,19.3)'",
    '-c:v', 'libx264', '-preset', 'ultrafast', video,
  ]);
  const result = await calibrateMatchOffset(video, [{ gameTimeS: 6 }, { gameTimeS: 16 }], 1000, null, { vodDurationS: 24 });
  assert.equal(result.onsetCalibrated, true);
  assert.ok(Math.abs(result.offsetS - 2) <= 0.2, JSON.stringify(result));
});
