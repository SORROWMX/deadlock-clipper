import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDemoSync, markerShift } from '../src/demo-sync.js';
import { planDemoTiming } from '../public/demo-timing.js';

const row = (fromGameTimeS,offsetS) => ({fromGameTimeS,offsetS,pauseDeltaS:0});
const table = [row(0,400),row(100,410)];
const evidence = (pause=18) => [20,45,65,90,110,130,155,190].map((time,i) =>
  ({time,elapsedS:time+42+(i%2)*0.5+(time>=100?pause:0)}));
const sample = (gameTimeS,offset) => ({gameTimeS,vodTimeS:gameTimeS+offset});
const samples = [sample(25,399.5),sample(60,399.8)];

test('corrects cumulative pause error using relative ticks and independent clock readings', () => {
  const sync = checkDemoSync(evidence(),table,[...samples,sample(120,418),sample(180,418)]);
  assert.deepEqual(sync.corrections,[{fromGameTimeS:100,deltaS:8}]);
  assert.equal(sync.table[1].pauseDeltaS,18);
  assert.equal(markerShift(table,sync.table,95),0);
  assert.equal(markerShift(table,sync.table,120),8);
  assert.deepEqual(checkDemoSync(evidence(),sync.table,samples).corrections,[]);
  assert.equal(table[1].offsetS,410);
});

test('missing pause starts at first confirmed event, duplicate pause is removed', () => {
  const missing = checkDemoSync(evidence(),[table[0]],samples);
  assert.deepEqual(missing.corrections,[{fromGameTimeS:110,deltaS:18}]);
  assert.equal(checkDemoSync(evidence(0),table,samples).table[1].offsetS,400);
});

test('a later clock anchor fixes only the early interval and preserves an unobserved short gap', () => {
  const rows = [row(0,402),row(100,409),row(102,418)];
  const readings = [sample(25,399.5),sample(120,417.5),sample(160,417.5)];
  const result = checkDemoSync(evidence(),rows,readings);
  assert.equal(result.anchored,true);
  assert.deepEqual(result.table.map(p => p.offsetS),[400,409,418]);
  assert.deepEqual(result.corrections,[{fromGameTimeS:0,deltaS:-2}]);
});

test('an isolated OCR minute error cannot become a pause', () => {
  const result = checkDemoSync(evidence(10),table,[...samples,sample(120,470)]);
  assert.equal(result.anchored,true);
  assert.deepEqual(result.corrections,[]);
});

test('weak, contradictory, sparse or subsecond evidence leaves visual timing intact', () => {
  for (const [points,reads] of [[evidence(),[]],[evidence(),[samples[0],samples[0]]],
    [evidence(),[...samples,sample(115,410),sample(175,410)]],
    [evidence().slice(0,6),samples],[evidence(10.7),samples]]) {
    assert.deepEqual(checkDemoSync(points,table,reads).corrections,[]);
  }
  assert.equal(checkDemoSync({},table,samples),null);
});

test('a pause within a multi-kill changes only later markers and the end, never edits or exports', () => {
  const {table:next} = checkDemoSync(evidence(),table,samples);
  const clip = {vodStartS:488,vodEndS:525,vodEventS:495,vodLastEventS:520,
    victims:[{gameTimeS:95,vodEventS:495},{gameTimeS:110,vodEventS:520}]};
  const [{patch}] = planDemoTiming([clip],table,next,600);
  assert.deepEqual(patch.victims.map(v => v.vodEventS),[495,528]);
  assert.deepEqual([patch.vodStartS,patch.vodEndS,patch.spanS],[488,533,33]);
  assert.equal(clip.victims[1].vodEventS,520);
  for (const extra of [{manuallyTrimmed:true},{exported:{outputPath:'clip.mp4'}}]) {
    assert.equal(planDemoTiming([{...clip,...extra}],table,next,600),null);
  }
  assert.equal(planDemoTiming([clip],table,next,520),null);
});
