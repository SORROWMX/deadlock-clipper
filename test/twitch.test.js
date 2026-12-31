import test from 'node:test';
import assert from 'node:assert/strict';
import { getTwitchSegments } from '../src/twitch-vod.js';

test('cold Twitch readers share GQL and both playlists even when one reader leaves', async t => {
  const calls = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (input, { signal }) => {
    const url = new URL(input);
    calls.push(url.hostname);
    signal.throwIfAborted();
    switch (url.hostname) {
      case 'gql.twitch.tv':
        return Response.json({ data: {
          video: { lengthSeconds: 10 },
          videoPlaybackAccessToken: { value: 'mock', signature: 'mock' },
        } });
      case 'usher.ttvnw.net':
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1280x720,FRAME-RATE=60\nhttps://media.invalid/list.m3u8');
      case 'media.invalid':
        return new Response('#EXTM3U\n#EXTINF:10,\n0.ts');
      default:
        throw new Error('Unexpected request');
    }
  };
  const id = '987654321';
  const reader = new AbortController();
  const first = getTwitchSegments(id, { signal: reader.signal });
  const others = Array.from({ length: 3 }, () => getTwitchSegments(id));
  reader.abort();
  await assert.rejects(first, { code: 'JOB_CANCELLED' });
  for (const result of await Promise.all(others)) {
    assert.equal(result.segments[0].url, 'https://media.invalid/0.ts');
    assert.equal(result.totalS, 10);
  }
  assert.deepEqual(calls, ['gql.twitch.tv', 'usher.ttvnw.net', 'media.invalid']);
});
