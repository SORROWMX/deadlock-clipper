import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeMatchIdBuffer,
  temporalMedianFrame,
  buildConsensusMatches,
} from '../src/hud-ocr.js';

const W = 54;
const H = 11;

function makeFrame(bg = 18) {
  return Buffer.alloc(W * H, bg);
}

// Proportional 4x5 (3x5 for '1') Deadlock-style glyph intensities for synthetic HUD tests
const GLYPHS = {
  '0': { w: 4, p: [0.71, 0.93, 0.94, 0.66, 0.98, 0.42, 0.56, 0.93, 1.00, 0.26, 0.46, 0.98, 0.92, 0.59, 0.67, 0.87, 0.46, 0.90, 0.77, 0.36] },
  '1': { w: 3, p: [0.30, 0.90, 0.90, 0.15, 0.65, 0.95, 0.00, 0.15, 0.90, 0.00, 0.15, 0.90, 0.00, 0.15, 0.85] },
  '2': { w: 4, p: [0.38, 0.83, 1.00, 0.94, 0.03, 0.00, 0.56, 1.00, 0.01, 0.16, 0.83, 0.96, 0.26, 0.81, 1.00, 0.44, 0.48, 0.93, 0.96, 0.94] },
  '3': { w: 4, p: [0.36, 0.87, 0.98, 0.68, 0.01, 0.17, 0.82, 0.64, 0.03, 0.66, 0.98, 0.41, 0.20, 0.29, 0.74, 0.86, 0.36, 0.88, 0.89, 0.35] },
  '4': { w: 4, p: [0.02, 0.03, 0.61, 0.75, 0.04, 0.48, 0.97, 0.85, 0.48, 0.90, 0.84, 0.84, 0.62, 0.74, 0.86, 0.97, 0.01, 0.00, 0.52, 0.72] },
  '5': { w: 4, p: [0.42, 0.94, 0.90, 0.64, 0.42, 0.80, 0.44, 0.11, 0.33, 0.72, 0.86, 0.70, 0.36, 0.32, 0.74, 0.79, 0.60, 0.90, 0.77, 0.35] },
  '6': { w: 4, p: [0.12, 0.78, 0.70, 0.14, 0.64, 1.00, 0.63, 0.21, 0.91, 0.83, 0.80, 0.68, 0.92, 0.53, 0.64, 0.78, 0.51, 0.89, 0.86, 0.40] },
  '7': { w: 4, p: [0.52, 0.86, 0.97, 1.00, 0.11, 0.02, 0.57, 0.85, 0.06, 0.21, 0.89, 0.54, 0.14, 0.65, 0.86, 0.11, 0.10, 0.86, 0.55, 0.00] },
  '8': { w: 4, p: [0.58, 0.96, 0.95, 0.72, 0.66, 0.85, 0.74, 0.77, 0.54, 0.91, 0.90, 0.69, 0.77, 0.70, 0.52, 0.89, 0.46, 0.83, 0.94, 0.55] },
  '9': { w: 4, p: [0.23, 1.00, 0.86, 0.97, 0.66, 0.83, 0.00, 0.79, 0.23, 0.92, 0.91, 1.00, 0.00, 0.03, 0.90, 0.68, 0.00, 0.81, 0.64, 0.02] },
};

function renderMatchId(id, { bg = 18, fg = 140, rowTop = 4, withColon = true, rightEdge = 50, shiftX = 0 } = {}) {
  const buf = makeFrame(bg);
  let totalW = 0;
  for (let i = 0; i < id.length; i++) {
    totalW += GLYPHS[id[i]].w + (i > 0 ? 1 : 0);
  }
  let x = rightEdge - totalW;
  if (withColon && x >= 3) {
    // Draw ':' 2px left of the leading digit
    const cx = x - 2;
    buf[(rowTop + 1) * W + cx] = fg;
    buf[(rowTop + 3) * W + cx] = fg;
  }
  for (const ch of id) {
    const g = GLYPHS[ch];
    for (let y = 0; y < 5; y++) {
      for (let dx = 0; dx < g.w; dx++) {
        const sx = dx - shiftX;
        const x0 = Math.floor(sx);
        const t = sx - x0;
        const v0 = (x0 >= 0 && x0 < g.w) ? g.p[y * g.w + x0] : 0;
        const v1 = (x0 + 1 >= 0 && x0 + 1 < g.w) ? g.p[y * g.w + x0 + 1] : 0;
        const val = v0 * (1 - t) + v1 * t;
        buf[(rowTop + y) * W + (x + dx)] = Math.round(bg + (fg - bg) * val);
      }
    }
    x += g.w + 1;
  }
  return buf;
}

test('temporalMedianFrame rejects transient bright noise while preserving static pixels', () => {
  const f1 = makeFrame(20);
  const f2 = makeFrame(20);
  const f3 = makeFrame(20);
  f1[50] = 200; // single-frame glare spike
  f2[51] = 190;
  f3[52] = 180;
  f1[100] = 130; f2[100] = 132; f3[100] = 131; // static HUD glyph pixel

  const med = temporalMedianFrame([f1, f2, f3]);
  assert.equal(med.length, W * H);
  assert.equal(med[50], 20);
  assert.equal(med[51], 20);
  assert.equal(med[52], 20);
  assert.equal(med[100], 131);
});

test('decodeMatchIdBuffer keeps colon-adjacent leading 1 from turning into 3', () => {
  const buf = renderMatchId('164162399', { withColon: true, rowTop: 4 });
  const decoded = decodeMatchIdBuffer(buf);
  assert.ok(decoded, 'expected valid decode');
  assert.equal(decoded.matchId[0], '1');
  assert.equal(decoded.matchId, '164162399');
});

test('buildConsensusMatches reconciles leading 3->1 only when dominant VOD lead is 1', () => {
  const readings = [
    { matchId: '150001111', confidence: 0.90, minDigitScore: 0.80, contrast: 80, vodS: 100 },
    { matchId: '150001111', confidence: 0.91, minDigitScore: 0.82, contrast: 82, vodS: 102 },
    { matchId: '150002222', confidence: 0.89, minDigitScore: 0.78, contrast: 78, vodS: 2000 },
    { matchId: '150002222', confidence: 0.90, minDigitScore: 0.79, contrast: 79, vodS: 2002 },
    { matchId: '350003333', confidence: 0.86, minDigitScore: 0.75, contrast: 75, vodS: 4000 },
    { matchId: '350003333', confidence: 0.87, minDigitScore: 0.76, contrast: 76, vodS: 4002 },
  ];
  const merged = buildConsensusMatches(readings);
  assert.deepEqual(
    merged.map((m) => m.matchId),
    ['150001111', '150002222', '150003333'],
  );

  // Genuine '3...' VOD must stay '3...'
  const vod3 = buildConsensusMatches([
    { matchId: '350001111', confidence: 0.90, minDigitScore: 0.80, contrast: 80, vodS: 100 },
    { matchId: '350001111', confidence: 0.91, minDigitScore: 0.82, contrast: 82, vodS: 102 },
    { matchId: '350002222', confidence: 0.89, minDigitScore: 0.78, contrast: 78, vodS: 2000 },
    { matchId: '350002222', confidence: 0.90, minDigitScore: 0.79, contrast: 79, vodS: 2002 },
  ]);
  assert.deepEqual(vod3.map((m) => m.matchId), ['350001111', '350002222']);
});
