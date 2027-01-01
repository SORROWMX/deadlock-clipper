import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createDemoCache, demoScores, downloadDemo, requestDemo } from '../src/demo-query.js';
import { alignDeaths, summarizeDemo, rescore } from '../src/demo-score.js';
import { scoreClipHighlight, mergeKillsIntoClips, extractKillsForPlayer } from '../src/deadlock-api.js';

const info = {players:[
  {player_slot:1,account_id:101,team:0},
  {player_slot:2,account_id:102,team:1,death_details:[10,80,150].map(game_time_s =>
    ({game_time_s,killer_player_slot:1}))},
]};
const events = [640,7200,11700].map(tick => ({
  tick,entindex_attacker:88,entindex_victim:79,killer_ability_id:5,
}));
const damage = events.map(e => ({...e,health_lost:600,victim_health_new:0,victim_health_max:1000,ability_id:5}));
const items = [{id:5,ability_type:'melee'},{id:6,ability_type:'ultimate'}];

const demoUrl = 'https://api.deadlock-api.com/v1/matches/demo/query?private=hidden';
function scenario(t, replies) {
  const delays = [], logs = [];
  const controller = new AbortController();
  t.mock.method(console,'warn',message => logs.push(message));
  const fetchMock = t.mock.method(globalThis,'fetch',async () => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const run = (extra = {}) => requestDemo(demoUrl,{matchId:164411874,stage:'проверка задания',
    signal:controller.signal,sleep:async ms => delays.push(ms),...extra});
  return {run,logs,delays,controller,fetchMock};
}

test('Demo retries resets before headers and during body reads with match and stage diagnostics', async t => {
  const reset = new TypeError('fetch failed',{cause:Object.assign(new Error(),{code:'ECONNRESET'})});
  const broken = new Response(new ReadableStream({start(c) { c.error(new TypeError('terminated')); }}));
  const {run,delays,logs} = scenario(t,[reset,broken,Response.json({ok:true})]);
  assert.deepEqual(await run(),{ok:true});
  assert.deepEqual(delays,[3000,6000]);
  assert.match(logs[0],/#164411874.*проверка задания.*api\.deadlock-api\.com.*1\/3.*ECONNRESET/);
  assert.match(logs[1],/2\/3.*terminated/);
  assert.ok(logs.every(line => !line.includes('private')));
});

test('Demo observes Retry-After, retries timeouts and stops at three requests', async t => {
  const {run,delays,fetchMock} = scenario(t,[
    new Response(null,{status:429,headers:{'retry-after':'9'}}),
    new DOMException('timeout','TimeoutError'),new Response(null,{status:503}),
  ]);
  await assert.rejects(run(),/проверка задания.*3\/3.*HTTP 503/);
  assert.deepEqual(delays,[9000,6000]);
  assert.equal(fetchMock.mock.callCount(),3);
});

test('Demo does not retry missing data, invalid JSON, certificate errors or cancellation', async t => {
  const tls = new TypeError('fetch failed',{cause:Object.assign(new Error(),{code:'CERT_HAS_EXPIRED'})});
  const {run,delays,controller,fetchMock} = scenario(t,[new Response(null,{status:404}),new Response('{'),tls]);
  await assert.rejects(run(),/HTTP 404/);
  await assert.rejects(run(),/некорректный JSON/);
  await assert.rejects(run(),/CERT_HAS_EXPIRED/);
  controller.abort();
  await assert.rejects(run(),/отмена/);
  assert.equal(fetchMock.mock.callCount(),3);
  assert.deepEqual(delays,[]);
});

test('same-second trades use death ticks, including reverse order and exact ties', () => {
  const match = structuredClone(info);
  match.players[0].death_details = [{game_time_s:150,killer_player_slot:2,death_duration_s:8}];
  const groups = mergeKillsIntoClips(extractKillsForPlayer(match,101).kills,{matchId:42,offsetS:0});
  for (const delta of [-45,0,45]) {
    const reverse = {tick:11700+delta,entindex_attacker:79,entindex_victim:88};
    const kills = [...events,reverse].sort((a,b) => a.tick-b.tick);
    const facts = summarizeDemo(match,[kills,damage,[],[],[]],items);
    const clip = rescore(match,101,groups,facts).at(-1);
    assert.equal(clip.tags.includes('После смерти'),delta < 0);
    assert.equal(clip.scoreReasons.some(r => r.pts === -22),delta < 0);
  }
  const mixed = scoreClipHighlight({},[{isPostDeath:true},{isTrade:true}]);
  assert.equal(mixed.tags[0],'После смерти');
  assert.ok(!mixed.scoreReasons.some(r => r.pts === -22));
});

test('Already completed POST needs a separate status GET and only trusted result URLs', {
  skip: !zlib.zstdCompressSync,
}, async t => {
  const id = 'a'.repeat(32);
  const sets = [events,damage,[],[],[]];
  const urls = sets.map((_,i) => 'https://demo-extracts.deadlock-api.com/'+id+'-'+i+'.ndjson.zst');
  const endpoint = 'https://api.deadlock-api.com/v1/matches/demo/query';
  t.mock.method(globalThis,'fetch',async (url,options) => {
    if (url === endpoint) {
      assert.equal(options.method,'POST');
      assert.equal(JSON.parse(options.body).match_id,42);
      return Response.json({status:'done',job_id:id});
    }
    if (url === endpoint+'/'+id) return Response.json({job_id:id,status:'done',match_id:42,result_urls:urls});
    if (url === 'https://api.deadlock-api.com/v1/assets/items') return Response.json(items);
    const rows = sets[urls.indexOf(url)];
    return new Response(zlib.zstdCompressSync(rows.map(x => JSON.stringify(x)).join('\n')));
  });
  assert.equal(Object.keys(await downloadDemo('42',info)).length,3);
  urls[0] = 'https://example.com/0.ndjson.zst';
  await assert.rejects(downloadDemo(42,info),/Unexpected demo URL/);
});

test('Demo uses participant evidence, rejects a different killer or an incomplete timeline', () => {
  assert.equal(alignDeaths(info,events.slice(1)).length,0);
  assert.equal(alignDeaths(info,[...events.slice(0,2),{...events[2],entindex_attacker:3000}]).length,2);
  assert.deepEqual(summarizeDemo(info,[events,[],[],[],[]],items),{});
  assert.equal(Object.keys(summarizeDemo(info,[events,[...damage,damage[0]],[],[],[]],items)).length,2);
});

test('Demo rescoring is stable and only returns display fields, even across a pause', () => {
  const facts = summarizeDemo(info,[events,damage,[{tick:640,hit_entindex:79}],
    [{tick:635,entindex_victim:79,entindex_interrupter:88,ability_id_interrupted:6}],
    [{tick:640,entindex_attacker:88,hp:99,max_hp:1000}]],items);
  const groups = mergeKillsIntoClips(extractKillsForPlayer(info,101).kills,{matchId:42,offsetS:55});
  const old = structuredClone(groups);
  const scores = rescore(info,101,groups,facts);
  assert.equal(scores.length,3);
  assert.deepEqual(scores[0].scoreReasons.map(r => r.pts),[20,25,20,10,20]);
  assert.deepEqual(scores[1].scoreReasons.map(r => r.pts),[20,10,16]);
  assert.deepEqual(Object.keys(scores[0]).sort(),['demoKills','id','score','scoreReasons','tags']);
  assert.deepEqual(scores,rescore(info,101,groups,facts));
  assert.deepEqual(groups,old);
  assert.deepEqual(rescore(info,101,groups,{}),[]);
});

test('Best method only, bonuses once per series and no last-hit penalty for unknown contribution', () => {
  const points = kills => scoreClipHighlight({},kills).scoreReasons.map(r => r.pts);
  assert.deepEqual(points([{killMethod:'ultimate',demo:{share:0.14}}]),[20,-10,12]);
  assert.deepEqual(points([{killMethod:'headshot',demo:{share:null}}]),[20,14]);
  assert.deepEqual(points([{demo:{share:0.1}},{}]),[20,25]);
  assert.deepEqual(points(['melee','heavy'].map(killMethod => ({killMethod,demo:{lowHp:true}}))),[20,25,25,20]);
});

test('Cache coalesces requests, retries failures, replaces stale entries and survives restart', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'demo-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  let calls=0;
  const load = createDemoCache(dir,async () => {
    if (++calls===1) throw new Error('offline');
    return {a:1};
  });
  await writeFile(path.join(dir,'demo_42.json'),JSON.stringify({version:0,facts:{a:2}}));
  await assert.rejects(load(42),/offline/);
  const [a,b] = await Promise.all([load(42),load('42')]);
  assert.deepEqual(a,b);
  assert.equal(calls,2);
  assert.deepEqual(await createDemoCache(dir,assert.fail)(42),{cached:true,facts:{a:1}});
  await assert.rejects(demoScores({matchId:'../1',accountId:1,groups:[]}),/Invalid/);
});
