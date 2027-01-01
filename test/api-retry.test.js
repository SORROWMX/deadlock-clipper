import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../src/ffprobe.js';
import { matchRetryDelay } from '../src/deadlock-api.js';
import { runAnalysisMatches } from '../src/analysis-pool.js';

async function fixture(t, respond, batchRows = []) {
  // Keep the mock account, history and metadata out of the user's cache.
  const dir = await mkdtemp(path.join(ROOT, 'test', 'api-fixture-'));
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    await rm(dir, { recursive: true, force: true });
  });
  await cp(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
  const load = name => import(pathToFileURL(path.join(dir, 'src', name)).href);
  const api = await load('deadlock-api.js');
  const { analyzeVod } = await load('auto-detect.js');
  const calls = [];
  const batches = [], salts = [], keys = [];
  const start = 1700000000;
  const ids = [101001, 102002, 103003];
  const options = { videoPath: 'https://www.twitch.tv/videos/987654321', steamId3: '123456789', useHudOcr: false };
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (new Headers(options?.headers).has('x-api-key')) keys.push(url.hostname);
    if (url.hostname === 'gql.twitch.tv') return Response.json({ data: {
      video: { lengthSeconds: 300, createdAt: new Date(start * 1000).toISOString() },
      videoPlaybackAccessToken: { value: 'test', signature: 'test' },
    } });
    if (url.hostname === 'usher.ttvnw.net') return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1280x720,FRAME-RATE=60\nhttps://media.invalid/list.m3u8');
    if (url.pathname.endsWith('/heroes')) return Response.json([]);
    if (url.pathname.endsWith('/match-history')) return Response.json(ids.map((match_id, i) =>
      ({ match_id, start_time: start + 80 * i, match_duration_s: 70 })));
    if (url.pathname.endsWith('/salts')) {
      salts.push(url.searchParams.get('disable_steam'));
      return new Response('', { status: 404 });
    }
    if (url.pathname === '/v1/matches/metadata') {
      batches.push(url.searchParams.get('match_ids'));
      return Response.json(batchRows);
    }
    const id = Number(url.pathname.match(/matches\/(\d+)\/metadata/)?.[1]);
    assert.ok(id, url.pathname);
    calls.push([id, url.searchParams.get('disable_steam')]);
    const success = () => Response.json({ match_info: { match_id: id, start_time: start, match_pauses: [],
      players: [{ account_id: 123456789, player_slot: 0, death_details: [] }] } });
    return respond(id, calls.length, success);
  };
  const { createMatchLoader } = await load('match-loader.js');
  return { api, calls, ids, batches, salts, keys, createMatchLoader, analyze: extra => analyzeVod({ ...options, ...extra }) };
}

test('explicit Twitch account starts history before playback and hero responses arrive', async t => {
  const { analyze } = await fixture(t, (_, n, ok) => ok());
  const fetchMock = globalThis.fetch;
  let release, releaseHeroes;
  const pending = new Promise(resolve => { release = resolve; });
  const heroResponse = new Promise(resolve => { releaseHeroes = resolve; });
  let waited = false;
  const timer = setTimeout(() => { waited = true; release(); releaseHeroes(); }, 2000);
  t.after(() => clearTimeout(timer));
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/match-history')) release();
    if (url.hostname === 'gql.twitch.tv') await pending;
    if (url.pathname.endsWith('/heroes')) await heroResponse;
    if (url.pathname.endsWith('/metadata')) releaseHeroes();
    return fetchMock(input, options);
  };
  const result = await analyze();
  assert.equal(waited, false);
  assert.equal(result.matches.length, 3);
});

test('prefetch stops at four unconsumed matches, then resumes without duplicate requests', async t => {
  let fourth;
  const ready = new Promise(resolve => { fourth = resolve; });
  const { createMatchLoader, calls } = await fixture(t, (_, n, ok) => {
    if (n === 4) fourth();
    return ok();
  });
  const loader = createMatchLoader();
  const ids = Array.from({ length: 10 }, (_, i) => 104000 + i);
  loader.prepare(ids);
  await ready;
  assert.equal(calls.length, 4);
  for (const id of ids) await loader.load(id);
  assert.deepEqual(calls.map(([id]) => id).sort(), ids);
});

test('ClickHouse returns the first eight independently and preserves rows after a later throttle', async t => {
  const ids = Array.from({ length: 9 }, (_, i) => 105000 + i);
  const rows = ids.slice(0, 8).map(match_id => ({
    match_id, start_time: 1700000000, duration_s: 70,
    players: [{ account_id: 123456789, player_slot: 1, deaths: 0, team: 'Team0' }],
  }));
  const { createMatchLoader, batches } = await fixture(t, () => new Response('', { status: 404 }), rows);
  const fetchMock = globalThis.fetch;
  let throttled = 0;
  globalThis.fetch = async (input, options) => {
    if (new URL(input).searchParams.get('match_ids') === String(ids[8])) {
      throttled++;
      return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
    }
    return fetchMock(input, options);
  };
  const loader = createMatchLoader();
  loader.prepare(ids);
  assert.equal((await loader.load(ids[0])).metadataSource, 'clickhouse');
  assert.deepEqual(batches, [ids.slice(0, 8).join(',')]);
  assert.equal(throttled, 0);
  await assert.rejects(loader.load(ids[8]), { status: 429, retryAfterS: 60 });
  assert.equal((await loader.load(ids[1])).metadataSource, 'clickhouse');
  assert.equal(throttled, 1);
});

test('rechecks missing matches after other matches without repeating Steam or duplicating results', async t => {
  const { analyze, ids, calls } = await fixture(t, (_, n, ok) => n === 1 ? new Response('', { status: 404 }) : ok());
  const partial = [], progress = [];
  const result = await analyze({ allowSteam: true, onMatch: m => partial.push(m.index),
    onProgress: p => { if (p.stage === 'match') progress.push(p); } });
  assert.deepEqual(calls, [[ids[0], null], [ids[1], null], [ids[2], null], [ids[0], 'true']]);
  assert.deepEqual(partial, [1, 2, 0]);
  assert.deepEqual(result.matches.map(m => m.matchId), ids);
  assert.equal(result.warning, null);
  assert.ok(progress.some(p => p.current === 2 && p.message.includes('Повторная проверка')));
  assert.equal(progress.at(-1).current, 3);
  await analyze();
  assert.equal(calls.length, 4);
});

test('API status, invalid responses and network failures remain distinguishable', async t => {
  let response;
  const { api } = await fixture(t, () => response());
  for (const status of [401, 403, 404, 429, 500, 503]) {
    response = () => new Response('', { status, headers: { 'Retry-After': '4' } });
    await assert.rejects(api.fetchMatchMetadata(123456), err => {
      assert.equal(err.status, status);
      assert.equal(err.code === 'MATCH_NOT_FOUND', status === 404);
      assert.equal(matchRetryDelay(err, 0), [404, 429, 500, 503].includes(status) ? 4000 : null);
      if (status === 429) assert.equal(matchRetryDelay({ ...err, steamRequest: true }, 0), null);
      assert.equal(matchRetryDelay(err, 2), null);
      assert.doesNotMatch(err.message, /солей|Steam|S3/);
      return true;
    });
  }
  response = () => new Response('', { status: 503 });
  await assert.rejects(api.checkMatchCache(123456), { status: 503 });
  response = () => new Response('', { status: 404 });
  assert.equal((await api.checkMatchCache(123456)).status, 'not_found');
  response = () => { throw new TypeError('fetch failed'); };
  await assert.rejects(api.fetchMatchMetadata(123456), { code: 'API_NETWORK_ERROR' });
  for (const value of ['{', '{}', '{"players":[]}', '{"match_info":{"match_id":2,"players":[{}]}}']) {
    response = () => new Response(value);
    await assert.rejects(api.fetchMatchMetadata(123456), { code: 'INVALID_METADATA' });
  }
  await assert.rejects(api.fetchMatchMetadata(123456, { cacheOnly: true }), { code: 'NOT_IN_LOCAL_CACHE' });
});

test('rate limit stops outgoing metadata requests but keeps available matches', async t => {
  const { analyze, calls, ids } = await fixture(t, (_, n, ok) =>
    n === 1 ? ok() : new Response('', { status: 429 }));
  const r = await analyze({ allowSteam: true });
  assert.deepEqual(r.matches.map(m => m.matchId), [ids[0]]);
  assert.match(r.warning, /429/);
  assert.equal(calls.length, 2);
});

test('cancellation interrupts the retry delay', async () => {
  const controller = new AbortController();
  let calls = 0;
  const work = runAnalysisMatches(['1'], {
    signal: controller.signal, retryDelay: matchRetryDelay,
    onProgress: p => { if (p.retrying.length) controller.abort(); },
  }, async () => {
    calls++;
    throw Object.assign(new Error('unavailable'), { status: 503, matchId: '1' });
  });
  await assert.rejects(work, { code: 'JOB_CANCELLED' });
  assert.equal(calls, 1);
});

test('a short Retry-After on anonymous 429 pauses reads, a long one stops retries', async t => {
  const { analyze, calls } = await fixture(t, (_, n, ok) => n === 1
    ? new Response('{"retry_after":300}', { status: 429, headers: { 'Retry-After': '1' } }) : ok());
  const start = performance.now();
  const result = await analyze({ matchId: '101001' });
  assert.ok(performance.now() - start >= 990);
  assert.equal(result.matches.length, 1);
  assert.deepEqual(calls, [[101001, 'true'], [101001, 'true']]);
  for (const status of [429, 503, 504]) {
    assert.equal(matchRetryDelay({ status, matchId: '1', retryAfterS: 90 }, 0), null);
  }
});

test('persistent 503 and 404 stop after two retries, preserving other matches', async t => {
  const { analyze, ids, calls } = await fixture(t, (id, _, ok) =>
    id === ids[1] ? ok() : new Response('', { status: id === ids[0] ? 503 : 404 }));
  const r = await analyze();
  assert.deepEqual(r.matches.map(m => m.matchId), [ids[1]]);
  assert.match(r.warning, /101001.*503/);
  assert.match(r.warning, /103003.*404/);
  assert.deepEqual(ids.map(id => calls.filter(([n]) => n === id).length), [3, 1, 3]);
  assert.ok(calls.every(([, disabled]) => disabled === 'true'));
});

test('one ClickHouse batch rescues missing matches without credentials or poisoning full cache', async t => {
  const original = process.env.DEADLOCK_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.DEADLOCK_API_KEY;
    else process.env.DEADLOCK_API_KEY = original;
  });
  process.env.DEADLOCK_API_KEY = 'ignored-by-design';
  const rows = [101001, 102002, 103003].map(match_id => ({
    match_id, start_time: 1700000000, duration_s: 70,
    players: [{ account_id: 123456789, player_slot: 1, deaths: 0, team: 'Team0' }],
  }));
  const { api, analyze, batches, salts, keys, ids } = await fixture(t,
    () => new Response('', { status: 404 }), rows);
  const result = await analyze();
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].split(',').map(Number).sort(), ids);
  assert.deepEqual(salts, ['true', 'true', 'true']);
  assert.deepEqual(keys, []);
  assert.deepEqual(result.matches.map(m => m.metadataSource), Array(3).fill('clickhouse'));
  assert.ok(result.matches.every(m => m.saltStatus === 'missing'));
  await assert.rejects(api.fetchMatchMetadata(ids[0], { cacheOnly: true }), { code: 'NOT_IN_LOCAL_CACHE' });
});
