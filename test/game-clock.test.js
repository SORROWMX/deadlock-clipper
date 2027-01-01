import test from 'node:test';
import assert from 'node:assert/strict';
import { readClock, movingClock, fitGameClock, locateClockEvent, bracketClockEvent,
  measureGameClock, createClockReader } from '../src/game-clock.js';

test('rejects isolated minute jumps without interpolating across a pause', () => {
  const event = (gameTimeS, clockOffset) => ({ gameTimeS, clockOffset, precise: true });
  const events = [event(769, 318.7), event(1060, 438.2), event(1087, 318.2), event(2169, 324.2)];
  assert.equal(bracketClockEvent(events, 1060), 318.5);
  assert.equal(bracketClockEvent(events, 1100), null);
  assert.equal(bracketClockEvent(events, 750), null);
});
import { matchPauseTable } from '../src/auto-detect.js';

test('clock follows the expanded HUD and rejects blank frames', () => {
  const frame = Buffer.alloc(40 * 36, 17);
  assert.equal(readClock(frame), null);
  const strip = [
    '0011111111000001111110001110001111111111',
    '0011111110699840211006990008841111111111',
    '0011111107b89b9464115abb06aaa51111111111',
    '0011111105506b96c805a9ab068aa50111111111',
    '111111111148a942435aa8ab731aa50111111111',
    '1111111127ab9764864999ab856aa84011111111',
    '1111111129abaa86b803349a16abaa7011111111',
    '1111111113333331321111330233332011111111',
  ].join('');
  frame.set([...strip].map(c => parseInt(c, 16) * 17), 40 * 18);
  assert.equal(readClock(frame).time, 161);
});

test('rejects a stopped timer and ignores a single misread minute', () => {
  assert.equal(movingClock(Array(10).fill(188)), null);
  assert.equal(movingClock([97, 97, 98, 98, 39, 99, 100, 100, 101, 101]), 97);
});

const sample = (gameTimeS, vodTimeS) => ({ gameTimeS, vodTimeS });
test('clock reads the four mandatory probes together and preserves order on a shared second pass', async () => {
  const pending = [];
  const readClockSample = createClockReader('one.mp4', (_, t) => new Promise(resolve => {
    pending.push(() => resolve(sample(t - 100, t)));
  }));
  const scan = readings => measureGameClock('one.mp4', { duration_s: 1000, start_time: 300 },
    200, matchPauseTable([]), { vodDurationS: 1500, readClockSample }, readings);
  const first = [], second = [];
  const task = scan(first);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 4);
  pending.reverse().forEach(fn => fn());
  assert.equal((await task).count, 4);
  assert.deepEqual(first.map(s => s.gameTimeS), [150, 380, 650, 900]);
  assert.equal((await scan(second)).count, 4);
  assert.deepEqual(second, first);
  assert.equal(pending.length, 4);
});

test('duplicate ClickHouse probes share successful exact frames only and honour cancellation', async () => {
  let calls = 0;
  const readClockSample = createClockReader('one.mp4', (_, t) => {
    calls++;
    if (calls === 1) throw Error('transient');
    return calls === 2 ? null : sample(t - 100, t);
  });
  const opts = { vodDurationS: 1500, readClockSample };
  await assert.rejects(readClockSample(298, opts), /transient/);
  assert.equal(await readClockSample(298, opts), null);
  const locate = t => locateClockEvent('one.mp4', t, [sample(100, 200)], opts);
  assert.deepEqual(await Promise.all([locate(200), locate(200)]), [100, 100]);
  assert.equal(calls, 3);
  await locate(200.01);
  assert.equal(calls, 4);
  await assert.rejects(readClockSample(298, { signal: AbortSignal.abort() }), { code: 'JOB_CANCELLED' });
});
test('ClickHouse fallback relocates a kill after a pause and rejects unreadable clocks', async () => {
  const anchors = [sample(100, 500), sample(130, 530)];
  const opts = { vodDurationS: 1500 };
  const offset = await locateClockEvent('', 450, anchors, opts, (_, t) => sample(t - 480, t));
  assert.equal(offset, 480);
  assert.equal(await locateClockEvent('', 450, anchors, opts, () => null), null);
});
test('reconstructs the start from the displayed game time across five pauses', () => {
  const pauses = matchPauseTable([[188,33],[242,33],[244,33],[1353,33],[1360,25]]
    .map(([game_time_s, pause_duration_s]) => ({ game_time_s, pause_duration_s })));
  const fit = fitGameClock([sample(245.5, 856), sample(779, 1389),
    sample(1402.5, 2072), sample(1981.5, 2651), sample(1500, 2500)], pauses);
  assert.equal(fit.count, 4);
  assert.ok(Math.abs(fit.base - 511.25) < 0.1);
  assert.ok(Math.abs(fit.base + fit.table.at(-1).offsetS - 669.5) < 0.1);
});

test('independent readings around a pause override its incorrect duration', () => {
  const pauses = matchPauseTable([{ game_time_s: 200, pause_duration_s: 25 }]);
  const fit = fitGameClock([sample(40, 440), sample(140, 540),
    sample(270, 730), sample(580, 1040)], pauses);
  assert.equal(fit.base, 400);
  assert.equal(fit.table[1].pauseDeltaS, 60);
  assert.equal(pauses[1].pauseDeltaS, 25);
});

test('duplicates or conflicting anchors cannot confirm a timeline', () => {
  const pauses = matchPauseTable([]);
  assert.equal(fitGameClock([sample(10, 410), sample(12, 412)], pauses), null);
  assert.equal(fitGameClock([sample(10, 410), null, sample(60, 520)], pauses), null);
});
