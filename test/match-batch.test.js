import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchMatchBatch } from '../src/match-batch.js';
import { extractKillsForPlayer } from '../src/deadlock-api.js';

function fixture(t, response) {
  const native = globalThis.fetch;
  t.after(() => { globalThis.fetch = native; });
  globalThis.fetch = (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, 'https://api.deadlock-api.com/v1/matches/metadata');
    assert.equal(url.searchParams.get('include_player_death_details'), 'true');
    assert.equal(new Headers(options.headers).has('X-API-Key'), false);
    return response(url.searchParams, options.signal);
  };
}

function row(match_id) {
  return {
    match_id, start_time: '2026-12-31 23:01:08', duration_s: 2315,
    players: [
      { account_id: 0, player_slot: 12, team: 'Team1', deaths: 1, hero_id: 4,
        death_details: [{ game_time_s: 97, killer_player_slot: 1,
          death_pos: [39.37, 0, 0], killer_pos: [0, 0, 0], death_duration_s: 8 }] },
      { account_id: 0, player_slot: 11, team: 'Team1', deaths: 0 },
      { account_id: 123, player_slot: 1, team: 'Team0', deaths: 0,
        stats_time_stamp_s: [120], stats_net_worth: [1000], stats_headshot_kills: [1] },
    ],
  };
}

test('ClickHouse UTC, player slots, vectors and counters preserve kills without inventing pause data', async t => {
  fixture(t, () => Response.json([row(1), row(2)]));
  const result = await fetchMatchBatch(['1']);
  assert.equal(result.size, 1);
  const match = result.get('1');
  assert.equal(match.match_info.start_time, 1798758068);
  assert.equal(match.match_info.match_pauses, undefined);
  assert.deepEqual(match.match_info.players.map(p => p.team), [0, 1, 1]);
  const { kills } = extractKillsForPlayer(match, 123);
  assert.equal(kills.length, 1);
  assert.equal(kills[0].victimSlot, 12);
  assert.equal(kills[0].distanceM, 1);
  assert.equal(kills[0].killMethod, 'headshot');
});

test('batch deduplicates ids, skips invalid filters and leaves partial results for full fallback', async t => {
  const chunks = [];
  fixture(t, params => {
    const ids = params.get('match_ids').split(',');
    assert.equal(Number(params.get('limit')), ids.length);
    chunks.push(ids.length);
    const rows = ids.map(row);
    rows[0].players[0].death_details = [];
    return Response.json(rows);
  });
  assert.equal((await fetchMatchBatch(['', 'abc', '1&', 0])).size, 0);
  const result = await fetchMatchBatch([1, '1', 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(chunks, [8, 1]);
  assert.equal(result.size, 7);
  assert.equal(result.has('1'), false);
  assert.equal(result.has('9'), false);
});

test('batch preserves HTTP status and Retry-After, including cancellation', async t => {
  let status = 429;
  fixture(t, () => new Response('', { status, headers: { 'Retry-After': '4' } }));
  await assert.rejects(fetchMatchBatch([1]), { status, retryAfterS: 4, code: 'API_RATE_LIMIT' });
  status = 503;
  await assert.rejects(fetchMatchBatch([1]), { status, retryAfterS: 4, code: 'API_HTTP_ERROR' });
  await assert.rejects(fetchMatchBatch([1], { signal: AbortSignal.abort() }), { code: 'JOB_CANCELLED' });
});
