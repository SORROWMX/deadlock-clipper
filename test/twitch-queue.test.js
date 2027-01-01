import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT } from '../src/ffprobe.js';

const vod = '123456789';
const bytes = i => Buffer.alloc(376, i);
async function fixture(t, segment) {
  const dir = await fs.mkdtemp(path.join(ROOT, 'test', 'segment-fixture-'));
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await fs.cp(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
  const api = await import(pathToFileURL(path.join(dir, 'src', 'twitch-vod.js')).href);
  let generation = 0;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'gql.twitch.tv') return Response.json({ data: {
      video: { lengthSeconds: 100 }, videoPlaybackAccessToken: { value: 'test', signature: 'test' },
    } });
    if (url.hostname === 'usher.ttvnw.net') return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1280x720,FRAME-RATE=60\nhttps://media.invalid/list.m3u8');
    if (url.pathname === '/list.m3u8') {
      generation++;
      return new Response('#EXTM3U\n' + Array.from({ length: 10 }, (_, i) =>
        '#EXTINF:10,\n' + i + '.ts?v=' + generation).join('\n'));
    }
    const i = Number(url.pathname.slice(1, -3));
    return segment ? segment(i, Number(url.searchParams.get('v'))) : new Response(bytes(i));
  };
  await api.getTwitchSegments(vod);
  await api.getSegmentCacheStats();
  return { api, generation: () => generation, folder: path.join(dir, 'data', 'cache', 'segments', vod) };
}

test('overlapping readers share ordered bytes and keep separate seeks and cleanup', async t => {
  const { api } = await fixture(t);
  const [a, b] = await Promise.all([8, 9].map(start => api.fetchSegmentForWindow(vod, start, 14)));
  assert.equal(a.filePath, b.filePath);
  assert.deepEqual([a.offsetInsideS, b.offsetInsideS], [8, 9]);
  await a.cleanup();
  await a.cleanup();
  assert.deepEqual(await fs.readFile(b.filePath), Buffer.concat([bytes(0), bytes(1), bytes(2)]));
  await b.cleanup();
  await assert.rejects(fs.stat(a.filePath), { code: 'ENOENT' });
});

test('a late 403 reuses the already refreshed playlist', async t => {
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const { api, generation } = await fixture(t, async (i, version) => {
    if (version !== 1) return new Response(bytes(i));
    if (i === 1) await gate;
    return new Response('', { status: 403 });
  });
  const slow = api.warmSegmentWindow(vod, 11, 1);
  assert.equal(await api.warmSegmentWindow(vod, 1, 1), true);
  unblock();
  assert.equal(await slow, true);
  assert.equal(generation(), 2);
});

test('disk eviction skips a pinned reader and tracks later additions', async t => {
  const { api, folder } = await fixture(t);
  api.setSegmentDiskCacheMaxBytes(752);
  const lease = await api.fetchSegmentForWindow(vod, 1, 1);
  await api.warmSegmentWindow(vod, 11, 1);
  await delay(15);
  await api.warmSegmentWindow(vod, 21, 1);
  for (let i = 0; i < 100 && (await fs.readdir(folder)).length > 2; i++) await delay(10);
  assert.deepEqual((await fs.readdir(folder)).sort(), ['0.ts', '2.ts']);
  await lease.cleanup();
  assert.equal((await api.getSegmentCacheStats()).bytes, 752);
});

test('promoted prefetch takes the next network slot before background traffic', async t => {
  const order = [];
  const releases = [];
  const { api } = await fixture(t, async i => {
    order.push(i);
    if (i < 4) await new Promise(resolve => { releases.push(resolve); });
    return new Response(bytes(i));
  });
  const pending = [0, 1, 2, 3].map(i => api.warmSegmentWindow(vod, 10 * i, 1));
  for (let i = 0; i < 100 && order.length < 4; i++) await delay(10);
  const promotion = new AbortController();
  pending.push(api.warmSegmentWindow(vod, 41, 1));
  await delay(25);
  const urgent = api.fetchSegmentForWindow(vod, 51, 1, { background: true, promoteSignal: promotion.signal });
  await delay(25);
  promotion.abort();
  assert.equal(order.length, 4);
  releases.shift()();
  await (await urgent).cleanup();
  for (const release of releases) release();
  await Promise.all(pending);
  assert.equal(order[4], 5);
});

test('slow disk writers do not occupy network slots or grow without bounds', async t => {
  let downloaded = 0, writing = 0, peak = 0, resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const { api, folder } = await fixture(t, i => {
    downloaded++;
    return new Response(bytes(i));
  });
  const original = fs.writeFile;
  t.after(() => { fs.writeFile = original; });
  fs.writeFile = async (file, ...args) => {
    if (path.dirname(file) !== folder) return original(file, ...args);
    peak = Math.max(peak, ++writing);
    try {
      await gate;
      return await original(file, ...args);
    } finally { writing--; }
  };
  const pending = Array.from({ length: 8 }, (_, i) => api.warmSegmentWindow(vod, 10 * i, 1));
  for (let i = 0; i < 100 && (downloaded < 6 || writing < 2); i++) await delay(10);
  const stalled = [downloaded, writing];
  resume();
  assert.ok((await Promise.all(pending)).every(Boolean));
  assert.deepEqual(stalled, [6, 2]);
  assert.equal(peak, 2);
  assert.equal(downloaded, 8);
});
