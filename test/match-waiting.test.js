import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { ROOT } from '../src/ffprobe.js';
import { join } from 'node:path';
import { createMatchWaiting } from '../src/match-waiting.js';

const input = { videoPath: 'vod.mp4', steamId3: '123456789', mergeGapS: 9, allowSteam: true, forceRefetch: true };
const id = '164424168';

async function fixture(t, check) {
  const dir = await mkdtemp(join(ROOT, 'test', 'clipper-wait-'));
  const file = join(dir, 'queue.json');
  let time = 1700000000000, timer, queue;
  const restart = async options => {
    queue?.stop();
    queue = createMatchWaiting({
      file, check, now: () => time,
      schedule(run, ms) { return timer = { run, ms }; },
      unschedule(handle) { if (timer === handle) timer = null; },
    });
    await queue.start(options);
    return queue;
  };
  t.after(async () => { queue?.stop(); await rm(dir, { recursive: true, force: true }); });
  return {
    queue: await restart(), restart, file, timer: () => timer,
    tick(seconds) {
      assert.equal(timer.ms, seconds * 1000);
      time += timer.ms;
      const { run } = timer;
      timer = null;
      return run();
    },
  };
}

test('startup update defers pending matches until the running version is selected', async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return null; });
  const token = await f.queue.create(input, [id]);
  const paused = await f.restart({ paused: true });
  assert.equal(f.timer(), null);
  assert.equal(paused.get(token).pending.length, 1);
  paused.resume();
  await f.tick(30);
  assert.equal(calls, 1);
});

test('waiting resumes across restarts, backs off, stores one result and never replays Steam flags', async t => {
  let calls = 0;
  const f = await fixture(t, async (opts, key) => {
    calls++;
    assert.equal(opts.allowSteam, undefined);
    assert.equal(opts.forceRefetch, undefined);
    assert.equal(opts.mergeGapS, 9);
    return calls === 6 ? { matchId: Number(key), clips: [{ id: 'clip' }] } : null;
  });
  const token = await f.queue.create(input, [id, Number(id)]);
  assert.equal(f.queue.get(token).pending.length, 1);
  assert.equal((await readFile(f.file, 'utf8')).includes('allowSteam'), false);
  await f.tick(30);
  const restored = await f.restart();
  assert.equal(restored.get(token).pending[0].attempts, 1);
  for (const seconds of [60, 120, 300, 600, 600]) await f.tick(seconds);
  assert.equal(calls, 6);
  assert.deepEqual((await f.restart()).get(token).ready, [{ matchId: Number(id), clips: [{ id: 'clip' }] }]);
  assert.ok(!f.timer());
});

test('a rate limit delays other checks and a permanent error does not lose ready matches', async t => {
  const calls = [];
  const f = await fixture(t, async (_, key) => {
    calls.push(key);
    if (calls.length === 1) throw Object.assign(new Error('limited'), { status: 429, retryAfterS: 90 });
    if (key === id) throw Object.assign(new Error('no player'), { code: 'NO_MATCHES' });
    return { matchId: Number(key), clips: [] };
  });
  const token = await f.queue.create(input, [id, '123']);
  await f.tick(30);
  const resumed = await f.restart();
  await f.tick(90);
  await f.tick(0);
  assert.deepEqual(calls, [id, '123', id]);
  assert.equal(resumed.get(token).ready[0].matchId, 123);
  assert.equal(resumed.get(token).errors[0].matchId, id);
  assert.ok(!f.timer());
});

test('cancellation during a check discards a late response even after restart', async t => {
  let finish, signal;
  const f = await fixture(t, (_, key, s) => new Promise(resolve => {
    signal = s;
    finish = () => resolve({ matchId: Number(key), clips: [] });
  }));
  const token = await f.queue.create(input, [id]);
  const task = f.tick(30);
  assert.equal(f.queue.get(token).pending[0].checking, true);
  await f.queue.cancel(token);
  assert.ok(signal.aborted);
  finish();
  await task;
  assert.equal((await f.restart()).get(token), null);
  assert.ok(!f.timer());
});
