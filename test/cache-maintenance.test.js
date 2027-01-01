import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT, touchCacheFile } from '../src/ffprobe.js';
import { pinCacheFile } from '../src/exporter.js';
import { createCacheMaintenance, scopes } from '../src/cache-maintenance.js';

const day = 86400000;
const preview = 'previews/' + 'a'.repeat(40) + '.mp4';
const thumb = 'thumbs/' + 'a'.repeat(40) + '.jpg';
const visual = 'cache/visual_' + 'f'.repeat(64) + '.json';
const clip = 'cache/clips/Twitch_Clip-1.mp4';
const segment = 'cache/segments/123/9.ts';
const match = 'cache/match_123.json';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(ROOT, 'test', 'maintenance-'));
  const opts = { totalCacheMaxMb: 3072, segmentCacheMaxMb: 1536 };
  let busy = false;
  const service = createCacheMaintenance({ root, settings: () => opts, busy: () => busy });
  t.after(async () => { service.stop(); await fs.rm(root, { recursive: true, force: true }); });
  const file = name => path.join(root, name);
  async function add(name, age = 0, size = 10) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), Buffer.alloc(size));
    const time = new Date(Date.now() - age * day);
    await fs.utimes(file(name), time, time);
  }
  async function exists(name) {
    return fs.access(file(name)).then(() => true, () => false);
  }
  return { service, file, add, exists, opts, setBusy: flag => { busy = flag; } };
}

test('cache stats count physical files by category, excluding exports and user data', async t => {
  const { service, add, exists } = await fixture(t);
  const old = 'cache/seg_tmp/seg_99999999_123_abcd.ts';
  const keep = ['accounts.json', 'settings.json', 'match-waiting.json', 'cache/notes.json',
    'cache/clips/Twitch_Clip-1_clips/export.mp4', 'cache/clips/finished.mp4',
    'cache/render_tmp/other.mp4', 'previews/my-video.mp4', 'cache/clips/other.txt'];
  for (const name of [preview, thumb, visual, clip, clip + '.json', segment, match, old, ...keep]) await add(name);
  const stats = await service.stats();
  for (const key of scopes) assert.equal(stats[key].bytes, key === 'clips' ? 20 : 10);
  assert.equal(stats.totalBytes, 80);
  assert.equal(stats.maxBytes, 3 * 1024 ** 3);
  assert.deepEqual(await service.run('visual'), { files: 1, bytes: 10 });
  assert.equal(await exists(match), true);
  assert.deepEqual(await service.run('all'), { files: 7, bytes: 70 });
  assert.equal((await service.stats()).totalBytes, 0);
  for (const name of keep) assert.ok(await exists(name), name);
});

test('apply age limits before global LRU and retain recently used entries', async t => {
  const { service, add, exists, file, opts } = await fixture(t);
  for (const [name, days] of [[preview, 1.1], [thumb, 8], [clip, 8], [clip + '.json', 8],
    [match, 31], [visual, 31], [segment, 10], ['cache/history_1.json', 25]]) await add(name, days);
  await touchCacheFile(file(match));
  await service.run();
  for (const name of [preview, thumb, clip, clip + '.json', visual]) assert.equal(await exists(name), false);
  opts.totalCacheMaxMb = 20 / 1024 ** 2;
  await service.run();
  assert.ok(await exists(match));
  assert.ok(await exists(segment));
  assert.equal(await exists('cache/history_1.json'), false);
  opts.segmentCacheMaxMb = 1 / 1024 ** 2;
  await service.run();
  assert.equal(await exists(segment), false);
});

test('busy tasks, streamed previews and open Twitch clips survive automatic and manual cleanup', async t => {
  const { service, add, exists, file, setBusy } = await fixture(t);
  for (const name of [preview, clip, clip + '.json', match]) await add(name, 35);
  setBusy(true);
  assert.equal((await service.run()).files, 0);
  assert.equal((await service.run('all')).files, 0);
  setBusy(false);
  service.keepClip(file(clip));
  const release = pinCacheFile(file(preview));
  await service.run();
  assert.equal((await service.run('all')).files, 0);
  for (const name of [preview, clip, clip + '.json']) assert.ok(await exists(name));
  release();
  assert.equal((await service.run('previews')).files, 1);
});

test('remove only abandoned temporary cache files and preserve live owners and recent legacy files', async t => {
  const { service, add, exists } = await fixture(t);
  const dead = '99999999.' + randomUUID();
  const old = [segment + '.' + dead + '.tmp', preview + '.' + dead + '.tmp.mp4',
    thumb + '.' + randomUUID() + '.tmp.jpg', clip + '.' + dead + '.tmp',
    'cache/clips/slug.' + dead + '.tmp.mp4.part', match + '.' + dead + '.tmp',
    'cache/render_tmp/render.' + dead + '.tmp.mp4', 'settings.json.' + dead + '.tmp'];
  const live = [segment + '.' + process.pid + '.' + randomUUID() + '.tmp',
    'cache/seg_tmp/seg_' + process.pid + '_123_abcdef.ts', 'thumbs/foreign.tmp.jpg'];
  const recent = thumb + '.' + randomUUID() + '.tmp.jpg';
  for (const name of [...old, ...live]) await add(name, 3);
  await add(recent);
  assert.equal((await service.run()).files, old.length);
  for (const name of [...live, recent]) assert.ok(await exists(name), name);
});

test('preview count limit and competing cleanup requests do not double count deletions', async t => {
  const { service, add } = await fixture(t);
  for (let n = 0; n < 32; n++) await add('previews/' + String(n).padStart(40, '0') + '.mp4');
  const [trim, clear] = await Promise.all([service.run(), service.run('previews')]);
  assert.equal(trim.files, 2);
  assert.equal(clear.files, 30);
});

test('paused previews stay protected until the browser stops renewing them', async t => {
  const { add, file, exists } = await fixture(t);
  let time = Date.now();
  const service = createCacheMaintenance({ root: file(''), now: () => time });
  await add(preview);
  service.keepClip(file(preview));
  time += 90000;
  service.keepClip(file(preview));
  time += 90000;
  await service.run('all');
  assert.ok(await exists(preview));
  time += 31000;
  assert.equal((await service.run('all')).files, 1);
});

test('cache maintenance never follows a linked folder into exports', async t => {
  const { add, file, exists, service } = await fixture(t);
  const output = 'exports/' + path.basename(preview);
  await add(output, 40);
  await fs.symlink(file('exports'), file('previews'), 'junction');
  assert.equal((await service.stats()).totalBytes, 0);
  await service.run('all');
  assert.ok(await exists(output));
});
