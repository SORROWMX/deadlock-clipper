import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { fetchMatchSalts, fetchSaltMetadata, decodeValveMetadata } from '../src/match-salts.js';

const salts = {
  match_id: 42, cluster_id: 123, metadata_salt: 765,
  metadata_url: 'http://replay123.valve.net/1422450/42_765.meta.bz2',
};

function mock(t, respond) {
  const saved = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved; });
  globalThis.fetch = (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers, undefined);
    return respond(url);
  };
}

function fixture() {
  const msg = (field, bytes) => [field * 8 + 2, bytes.length, ...bytes];
  const player = [8, 77, 16, 3, 96, 7, ...msg(3, [8, 10, 72, 1])];
  const info = [8, 90, 40, 100, 48, 42, ...msg(4, player), ...msg(14, [8, 8, 16, 4])];
  return zlib.zstdCompressSync(Buffer.from([8, 1, ...msg(2, msg(2, info)), 24, 42]));
}

test('salts fallback unpacks the Valve envelope, nested deaths and pauses', { skip: !zlib.zstdCompressSync }, async t => {
  const file = fixture();
  mock(t, url => {
    if (url === salts.metadata_url) return new Response(file);
    assert.equal(url, 'https://api.deadlock-api.com/v1/matches/42/salts?disable_steam=true');
    return Response.json(salts);
  });
  const result = await fetchSaltMetadata('42');
  const info = result.match_info;
  assert.equal(info.match_id, 42);
  assert.deepEqual(info.match_pauses, [{ game_time_s: 8, pause_duration_s: 4 }]);
  assert.deepEqual(info.players[0].death_details, [{ game_time_s: 10, killer_player_slot: 1 }]);
  await assert.rejects(decodeValveMetadata(file, 43), /Protobuf/);
  await assert.rejects(decodeValveMetadata(zlib.zstdCompressSync(Buffer.from([18, 123])), 42), /Protobuf/);
});

test('missing salts, service errors and unavailable CDN files are distinct', async t => {
  let reply;
  mock(t, url => url === salts.metadata_url ? new Response('', { status: 404 }) : reply);
  reply = Response.json({ match_id: 42, metadata_salt: null });
  await assert.rejects(fetchMatchSalts(42), { saltStatus: 'missing' });
  reply = new Response('', { status: 429, headers: { 'Retry-After': '8' } });
  await assert.rejects(fetchMatchSalts(42), { saltStatus: 'unknown', status: 429, retryAfterS: 8 });
  reply = Response.json(salts);
  await assert.rejects(fetchSaltMetadata(42), { saltStatus: 'available', status: 404 });
});

test('strict Valve URL, size and cancellation checks run before decoding', async t => {
  let reply, calls = 0;
  mock(t, () => { calls++; return reply; });
  for (const metadata_url of [salts.metadata_url + '?next=1', salts.metadata_url.replace('123.', '123.fake.'),
      salts.metadata_url.replace('42_', '43_')]) {
    reply = Response.json({ ...salts, metadata_url });
    await assert.rejects(fetchSaltMetadata(42), /URL/);
  }
  reply = new Response(Buffer.alloc(32769));
  await assert.rejects(fetchSaltMetadata(42), /размер/);
  await assert.rejects(fetchSaltMetadata(42, { signal: AbortSignal.abort() }), { code: 'JOB_CANCELLED' });
  assert.equal(calls, 4);
});
