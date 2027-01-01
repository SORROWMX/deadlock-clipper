import test from 'node:test';
import assert from 'node:assert/strict';
import { alignHudOnsets, matchPauseTable } from '../src/auto-detect.js';
import { resolveOffsetFromTable } from '../src/deadlock-api.js';
import { alignClipMarkers } from '../src/capcut-export.js';
import { clipHudOnsets, scoreKillHud, scoreWideKillHud, wideHudOnsets } from '../src/hud-score.js';

test('distinct pauses at one game second accumulate without counting repeated records', () => {
  const table = matchPauseTable([0,12,5,12,5].map(pause_duration_s => ({game_time_s:100,pause_duration_s})));
  assert.equal(resolveOffsetFromTable(table,0,99),0);
  assert.equal(resolveOffsetFromTable(table,0,101),17);
});

test('pause records add elapsed time once and preserve game time', () => {
  const rows = [[1145, 5], [738, 0], [738, 13], [1145, 0], [738, 13]];
  const table = matchPauseTable(rows.map(([game_time_s, pause_duration_s]) =>
    ({ game_time_s, pause_duration_s })));
  assert.deepEqual([322, 769, 1060, 2169].map(t => resolveOffsetFromTable(table, 0, t)), [0, 13, 13, 18]);
  assert.equal(matchPauseTable(undefined), null);
  assert.equal(matchPauseTable([]).length, 1);
});

test('short reward bursts align independently of one-second sample boundaries', () => {
  function windowAt(expectedVodS, shift) {
    const dense = Array.from({ length: 60 }, (_, i) => {
      const active = i >= 20 + shift && i < 23 + shift;
      return { t: expectedVodS - 2 + i / 10, emblem: active ? 25 : 0, reward: active ? 10 : 0 };
    });
    return { expectedVodS, dense };
  }
  const first = windowAt(100, 13);
  const second = windowAt(220, 15);
  const unrelated = windowAt(400, -14);
  assert.equal(alignHudOnsets([first, unrelated], 500, 5), null);
  assert.equal(alignHudOnsets([first, first], 500, 5), null);
  assert.equal(alignHudOnsets([first, second, unrelated], 500, 5).offsetS, 501.4);
});

test('a second reward can appear to the right while the first is still visible', () => {
  const buf = Buffer.alloc(60 * 64 * 32 * 3);
  function badge(frame, center) {
    for (let y = 10; y <= 18; y++) {
      for (let x = center - 3; x < center + 3; x++) {
        buf.set(y < 15 ? [211, 26, 13] : [40, 200, 190], 3 * ((frame * 32 + y) * 64 + x));
      }
    }
  }
  for (let i = 10; i < 50; i++) badge(i, 32);
  for (let i = 35; i < 50; i++) badge(i, 47);
  assert.deepEqual(clipHudOnsets(buf, 10, 0), [1, 3.5]);
  const frames = [];
  for (let i = 0; i < 60; i++) {
    frames.push({ t: i / 10, ...scoreWideKillHud(buf, i * 64 * 32 * 3) });
  }
  assert.deepEqual(wideHudOnsets(frames), [1, 3.5]);
});

test('wide 64x32 center scoring matches legacy 32x32 parity without dilution', () => {
  const narrow = Buffer.alloc(32 * 32 * 3);
  const wide = Buffer.alloc(64 * 32 * 3);
  for (let y = 8; y < 18; y++) {
    for (let x = 10; x < 22; x++) {
      narrow.set([210, 25, 20], 3 * (y * 32 + x));
      wide.set([210, 25, 20], 3 * (y * 64 + (x + 16)));
    }
  }
  const n = scoreKillHud(narrow, 0);
  const w = scoreWideKillHud(wide, 0);
  assert.equal(w.pure, n.pure);
  assert.equal(w.coreRatio, n.coreRatio);
  assert.equal(w.score, n.score);
  assert.equal(w.emblem, n.emblem);
  assert.equal(w.reward, n.reward);
});

test('ambiguous and missing markers remain estimates and do not inherit another kill shift', () => {
  const markers = [2, 5, 9].map(_relS => ({ _relS }));
  const result = alignClipMarkers(markers, [1.4, 4.7, 5.3], 12);
  assert.deepEqual(result.map(m => m._snapped), [true, false, false]);
  assert.deepEqual(result.map(m => m._relS), [1.4, 5, 9]);
  assert.equal(result[0].time_range.start, 1400000);
});
