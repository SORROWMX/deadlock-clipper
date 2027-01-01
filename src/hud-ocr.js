import { FFMPEG_PATH, createAbortError } from './ffprobe.js';
import { runAnalysisFfmpeg } from './analysis-pool.js';
import { fetchSegmentForWindow, getCachedSegmentTimes } from './twitch-vod.js';
import { markSampleFailed } from './visual-cache.js';

function isAbortError(err) {
  return Boolean(err && (err.code === 'JOB_CANCELLED' || err.name === 'AbortError'));
}


// Normalized 4x5 (and 3x5 for '1') grayscale templates extracted from real Deadlock
// bottom-right HUD ("МАТЧ: <id>") at 1280x720. Works on both Russian ("МАТЧ:") and
// English ("MATCH:") clients because the match ID digits are right-aligned at the edge.
const RAW_DIGIT_TEMPLATES = {
  '0': { w: 4, p: [0.709, 0.929, 0.943, 0.663, 0.982, 0.424, 0.561, 0.927, 1.022, 0.262, 0.463, 0.984, 0.923, 0.587, 0.665, 0.869, 0.460, 0.897, 0.769, 0.359] },
  '1': { w: 3, p: [0.513, 0.825, 0.604, 0.385, 0.701, 0.522, 0.295, 0.535, 0.590, 0.307, 0.511, 0.617, 0.263, 0.466, 0.451] },
  '2': { w: 4, p: [0.375, 0.825, 1.013, 0.938, 0.025, 0.000, 0.563, 1.025, 0.013, 0.163, 0.825, 0.963, 0.263, 0.813, 1.000, 0.438, 0.475, 0.925, 0.963, 0.938] },
  '3': { w: 4, p: [0.364, 0.869, 0.976, 0.682, 0.005, 0.171, 0.818, 0.642, 0.032, 0.655, 0.979, 0.407, 0.198, 0.291, 0.741, 0.856, 0.358, 0.878, 0.890, 0.348] },
  '4': { w: 4, p: [0.017, 0.033, 0.613, 0.748, 0.038, 0.476, 0.969, 0.852, 0.483, 0.899, 0.840, 0.841, 0.621, 0.735, 0.862, 0.965, 0.014, 0.000, 0.517, 0.723] },
  '5': { w: 4, p: [0.421, 0.936, 0.904, 0.636, 0.420, 0.802, 0.441, 0.107, 0.330, 0.723, 0.858, 0.701, 0.358, 0.322, 0.739, 0.786, 0.598, 0.902, 0.772, 0.351] },
  '6': { w: 4, p: [0.121, 0.777, 0.697, 0.141, 0.637, 1.007, 0.632, 0.207, 0.912, 0.826, 0.798, 0.678, 0.923, 0.526, 0.639, 0.777, 0.510, 0.886, 0.863, 0.397] },
  '7': { w: 4, p: [0.519, 0.862, 0.974, 0.998, 0.112, 0.018, 0.574, 0.848, 0.063, 0.206, 0.887, 0.536, 0.136, 0.651, 0.861, 0.105, 0.104, 0.862, 0.547, 0.000] },
  '8': { w: 4, p: [0.578, 0.963, 0.945, 0.723, 0.658, 0.847, 0.740, 0.767, 0.539, 0.908, 0.901, 0.686, 0.770, 0.697, 0.521, 0.887, 0.456, 0.825, 0.943, 0.549] },
  '9': { w: 4, p: [0.230, 1.123, 0.857, 0.968, 0.664, 0.829, 0.000, 0.792, 0.225, 0.920, 0.914, 1.080, 0.000, 0.032, 0.898, 0.679, 0.000, 0.813, 0.642, 0.021] },
};

// Secondary right-aligned '1' glyph (common under 720p H.264 chroma alignment next to ':').
const EXTRA_DIGIT_TEMPLATES = [
  {
    digit: '1',
    w: 3,
    p: [0.30, 0.90, 0.90, 0.15, 0.65, 0.95, 0.00, 0.15, 0.90, 0.00, 0.15, 0.90, 0.00, 0.15, 0.85],
  },
];

const GLYPH_H = 5;
const STRIP_W = 54; // x = 1222..1276 in 1280x720 (extra left margin for 8-10 digit IDs)
const STRIP_H = 11; // y = 697..707 in 1280x720 (allows dy = -1..+1 vertical search)
const CROP_REF_W = 1280;
const CROP_REF_H = 720;
const CROP_X0 = 1222;
const CROP_Y0 = 697;

function compileTemplate(digit, w, p) {
  const n = p.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += p[i];
  const mean = sum / n;
  const vec = new Float64Array(n);
  let normSq = 0;
  for (let i = 0; i < n; i++) {
    const v = p[i] - mean;
    vec[i] = v;
    normSq += v * v;
  }
  return { digit, w, vec, norm: Math.sqrt(normSq) || 1 };
}

const SUBPIXEL_SHIFTS = [-0.25, 0.25];

function shiftTemplateX(p, w, dx) {
  const out = new Array(p.length);
  for (let y = 0; y < GLYPH_H; y++) {
    for (let x = 0; x < w; x++) {
      const sx = x - dx;
      const x0 = Math.floor(sx);
      const t = sx - x0;
      const v0 = (x0 >= 0 && x0 < w) ? p[y * w + x0] : 0;
      const v1 = (x0 + 1 >= 0 && x0 + 1 < w) ? p[y * w + x0 + 1] : 0;
      out[y * w + x] = v0 * (1 - t) + v1 * t;
    }
  }
  return out;
}

// Precompute zero-mean unit-norm vectors (with ±0.25px horizontal phase variants)
// for fast illumination- and subpixel-phase-invariant NCC at 720p H.264.
const DIGIT_TEMPLATES = [
  ...Object.entries(RAW_DIGIT_TEMPLATES).map(([digit, { w, p }]) => ({ digit, w, p })),
  ...EXTRA_DIGIT_TEMPLATES,
].flatMap(({ digit, w, p }) => [
  compileTemplate(digit, w, p),
  ...SUBPIXEL_SHIFTS.map((dx) => compileTemplate(digit, w, shiftTemplateX(p, w, dx))),
]);

function extractNormalizedRow(grayBuf, w, h, rowTop) {
  const bg = [];
  const topRow = Math.max(0, rowTop - 2);
  const botRow = Math.min(h - 1, rowTop + GLYPH_H + 1);
  for (let x = 0; x < w; x++) {
    bg.push(grayBuf[topRow * w + x], grayBuf[botRow * w + x]);
  }
  bg.sort((a, b) => a - b);
  const bgMed = bg[Math.floor(bg.length / 2)];

  const fg = [];
  for (let y = 0; y < GLYPH_H; y++) {
    const ry = rowTop + y;
    for (let x = 4; x < w - 4; x++) {
      fg.push(grayBuf[ry * w + x]);
    }
  }
  fg.sort((a, b) => b - a);
  const fgTop = fg[Math.min(12, fg.length - 1)] || bgMed;
  const contrast = fgTop - bgMed;

  // Compute local horizontal energy in rightmost digits region to reject "МАТЧ: --" / menus
  let activeCols = 0;
  const thr = bgMed + Math.max(12, contrast * 0.35);
  for (let x = 8; x < w - 4; x++) {
    let lit = 0;
    for (let y = 0; y < GLYPH_H; y++) {
      if (grayBuf[(rowTop + y) * w + x] >= thr) lit++;
    }
    if (lit >= 2) activeCols++;
  }

  const data = new Float64Array(w * GLYPH_H);
  const scale = Math.max(1, contrast);
  for (let y = 0; y < GLYPH_H; y++) {
    const ry = rowTop + y;
    for (let x = 0; x < w; x++) {
      const val = (grayBuf[ry * w + x] - bgMed) / scale;
      data[y * w + x] = Math.max(0, Math.min(1.25, val));
    }
  }
  return { data, w, bgMed, fgTop, contrast, activeCols };
}

function nccAt(row, x0, tpl) {
  const { w: tw, vec, norm: tNorm } = tpl;
  if (x0 < 0 || x0 + tw > row.w) return -1;
  const n = tw * GLYPH_H;
  let sum = 0;
  for (let y = 0; y < GLYPH_H; y++) {
    const off = y * row.w + x0;
    for (let x = 0; x < tw; x++) {
      sum += row.data[off + x];
    }
  }
  const mean = sum / n;
  let dot = 0;
  let normSq = 0;
  let k = 0;
  for (let y = 0; y < GLYPH_H; y++) {
    const off = y * row.w + x0;
    for (let x = 0; x < tw; x++) {
      const d = row.data[off + x] - mean;
      dot += d * vec[k++];
      normSq += d * d;
    }
  }
  const pNorm = Math.sqrt(normSq);
  if (pNorm < 0.25) return -1;
  return dot / (pNorm * tNorm);
}

/**
 * Decode a single 5px-high normalized strip into a digit string using DP sequence matching
 * over x-positions so proportional glyph widths ('1' vs '4'/'8') align accurately.
 */
function decodeRow(row, { minDigits = 9, maxDigits = 10, minAvgScore = 0.64 } = {}) {
  // Reject flat regions, lobby "МАТЧ: --", or low-contrast frames
  if (row.contrast < 22 || row.activeCols < 22) return null;

  // Match IDs are right-aligned ending around x = 47..51 in our 54px strip (1222+49=1271)
  const w = row.w;
  const NEG = -1e9;
  // dp[count][endX] = { score, prevEnd, digit, x0, s }
  const dp = Array.from({ length: maxDigits + 1 }, () => new Array(w + 1).fill(null));
  // Anchor leftmost digit start tightly (x=0..18) so we don't drop leading '1' or absorb ':'
  for (let x = 0; x <= 18; x++) {
    dp[0][x] = { score: 0, prevEnd: -1, digit: '', x0: x, s: 0 };
  }

  for (let c = 1; c <= maxDigits; c++) {
    for (let tpl of DIGIT_TEMPLATES) {
      const tw = tpl.w;
      for (let x0 = 0; x0 <= w - tw; x0++) {
        // Require a valid predecessor ending within 0..2px left (tight Deadlock kerning)
        let bestPrev = null;
        let bestPrevScore = NEG;
        const pMin = c === 1 ? Math.max(0, x0 - 2) : Math.max(0, x0 - 2);
        const pMax = c === 1 ? x0 : x0;
        for (let px = pMin; px <= pMax; px++) {
          const prev = dp[c - 1][px];
          if (!prev) continue;
        // Small kerning preference: 1px gap is ideal; allow 2px cleanly so '6'/'8' after narrow '1' aren't crushed
        const gap = x0 - px;
        const gapPen = c === 1 ? 0 : gap === 1 ? 0 : gap === 0 ? 0.08 : 0.06;
          const cand = prev.score - gapPen;
          if (cand > bestPrevScore) {
            bestPrevScore = cand;
            bestPrev = { px, cand };
          }
        }
        if (!bestPrev) continue;
        const s = nccAt(row, x0, tpl);
        if (s < 0.25) continue;
        const endX = x0 + tw;
        const total = bestPrev.cand + s;
        const cur = dp[c][endX];
        if (!cur || total > cur.score) {
          dp[c][endX] = { score: total, prevEnd: bestPrev.px, digit: tpl.digit, x0, s };
        }
      }
    }
  }

  let best = null;
  for (let c = minDigits; c <= maxDigits; c++) {
    // Allow right edge between 47 and 52 (in 1280px coords: 1269..1274)
    for (let endX = 46; endX <= 53; endX++) {
      const cell = dp[c][endX];
      if (!cell) continue;
      // Prefer exact 9-digit Deadlock match IDs slightly when scores tie
      const avg = cell.score / c;
      const lenBonus = c === 9 ? 0.015 : 0;
      const rank = avg + lenBonus;
      if (!best || rank > best.rank) {
        best = { c, endX, avg, rank };
      }
    }
  }
  if (!best || best.avg < minAvgScore) return null;

  // Backtrack
  const digits = [];
  const scores = [];
  let c = best.c;
  let endX = best.endX;
  while (c > 0) {
    const node = dp[c][endX];
    if (!node) return null;
    digits.push(node.digit);
    scores.push(node.s);
    endX = node.prevEnd;
    c--;
  }
  digits.reverse();
  scores.reverse();
  const matchId = digits.join('');
  if (!/^\d{9,10}$/.test(matchId) || matchId.startsWith('0')) return null;

  return {
    matchId,
    confidence: Math.round(best.avg * 1000) / 1000,
    minDigitScore: Math.round(Math.min(...scores) * 1000) / 1000,
    contrast: Math.round(row.contrast),
  };
}

/**
 * Pixel-wise temporal median across raw 54x11 grayscale frames from the same segment.
 * Sharpens static HUD match ID digits against moving backgrounds and H.264 noise.
 */
export function temporalMedianFrame(frames) {
  const frameBytes = STRIP_W * STRIP_H;
  const valid = (Array.isArray(frames) ? frames : []).filter((f) => f && f.length === frameBytes);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];
  const out = Buffer.alloc(frameBytes);
  const vals = new Uint8Array(valid.length);
  const mid = Math.floor(valid.length / 2);
  for (let i = 0; i < frameBytes; i++) {
    for (let f = 0; f < valid.length; f++) vals[f] = valid[f][i];
    vals.sort();
    out[i] = vals[mid];
  }
  return out;
}

/**
 * Decode a raw 54x11 grayscale frame buffer trying vertical alignments dy = -1..+1.
 */
export function decodeMatchIdBuffer(grayBuf) {
  if (!grayBuf || grayBuf.length !== STRIP_W * STRIP_H) return null;
  let best = null;
  for (const rowTop of [3, 2, 4]) {
    const row = extractNormalizedRow(grayBuf, STRIP_W, STRIP_H, rowTop);
    const decoded = decodeRow(row);
    if (decoded && (!best || decoded.confidence > best.confidence)) {
      best = { ...decoded, rowTop };
    }
  }
  return best;
}

// Anchor HUD digits to the bottom right. The HUD scale follows frame height.
// exact=1 prevents YUV chroma alignment from truncating the 11th row.
function matchIdCrop(width, height) {
  const scale = height / CROP_REF_H;
  const x = Math.max(0, width - Math.round((CROP_REF_W - CROP_X0) * scale));
  const y = Math.max(0, height - Math.round((CROP_REF_H - CROP_Y0) * scale));
  const w = Math.min(width - x, Math.max(1, Math.round(STRIP_W * scale)));
  const h = Math.min(height - y, Math.max(1, Math.round(STRIP_H * scale)));
  const crop = `crop=${w}:${h}:${x}:${y}:exact=1`;
  return w === STRIP_W && h === STRIP_H ? crop : `${crop},scale=${STRIP_W}:${STRIP_H}:flags=bilinear`;
}

async function grabCornerGray(videoPath, timeS, { width = 1280, height = 720, isRemote = false, vodId = null, signal = null } = {}) {
  let inputPath = videoPath;
  let seekS = Math.max(0, timeS);
  let cleanupSlice = null;

  try {
    if (isRemote && vodId) {
      const seg = await fetchSegmentForWindow(vodId, Math.max(0, timeS), 2, { signal });
      if (seg && seg.filePath) {
        inputPath = seg.filePath;
        seekS = Math.max(0, seg.offsetInsideS);
        cleanupSlice = seg.cleanup;
      }
    }

    const vf = `${matchIdCrop(width, height)},format=gray`;

    const args = ['-hide_banner', '-loglevel', 'error'];
    if (isRemote && !cleanupSlice) {
      args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3');
    }
    args.push('-ss', seekS.toFixed(2), '-i', inputPath, '-vf', vf, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1');

    const buf = await runAnalysisFfmpeg(FFMPEG_PATH, args, {
      timeoutMs: isRemote ? 15_000 : 8_000,
      maxBuffer: 256 * 1024,
      signal,
    });
    if (!buf || buf.length !== STRIP_W * STRIP_H) {
      markSampleFailed();
      return null;
    }
    return buf;
  } catch (err) {
    if (isAbortError(err)) throw err;
    markSampleFailed();
    return null;
  } finally {
    if (cleanupSlice) await cleanupSlice();
  }
}

/**
 * Read "МАТЧ: <id>" from a single frame at timeS.
 * Returns { matchId, confidence, minDigitScore, contrast, vodS } or null.
 */
export async function readMatchIdAt(videoPath, timeS, opts = {}) {
  const buf = await grabCornerGray(videoPath, timeS, opts);
  const decoded = decodeMatchIdBuffer(buf);
  if (!decoded) return null;
  return { ...decoded, vodS: Math.round(timeS * 10) / 10 };
}

function runWithConcurrency(items, concurrency, worker, signal = null) {
  return new Promise((resolve, reject) => {
    const results = new Array(items.length);
    let idx = 0;
    let active = 0;
    let settled = false;

    const next = () => {
      if (settled) return;
      if (signal?.aborted) {
        settled = true;
        const err = new Error('Задача отменена пользователем');
        err.code = 'JOB_CANCELLED';
        return reject(err);
      }
      if (idx >= items.length && active === 0) {
        settled = true;
        return resolve(results);
      }
      while (active < concurrency && idx < items.length && !settled) {
        const cur = idx++;
        active++;
        Promise.resolve(worker(items[cur], cur))
          .then((val) => {
            results[cur] = val;
            active--;
            next();
          })
          .catch((err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
      }
    };
    next();
  });
}

/**
 * Group close readings (e.g. from the same match) and run per-digit majority voting
 * so a single snow/sky frame misreading one digit is cleanly overridden by consensus.
 */
function buildConsensusMatches(readings) {
  const valid = readings.filter((r) => r && r.matchId).sort((a, b) => a.vodS - b.vodS);
  if (valid.length === 0) return [];

  const maxMinDigit = (arr) => Math.max(...arr.map((r) => r.minDigitScore));
  const avgMinDigit = (arr) => arr.reduce((s, r) => s + r.minDigitScore, 0) / arr.length;

  // Group time-overlapping readings that are Hamming <= 2 apart (same match, occasional 1-digit glare typo)
  // and run contrast-weighted majority voting per digit position!
  const hamming = (a, b) => {
    if (a.length !== b.length) return 99;
    let d = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
    return d;
  };

  // Require decent confidence per reading before voting
  const good = valid.filter((r) => r.confidence >= 0.72);
  if (good.length === 0) return [];

  const groups = [];
  for (const r of good) {
    let matchedGroup = null;
    for (const g of groups) {
      const timeGap = r.vodS - g.lastVodS;
      if (timeGap <= 1500 && hamming(r.matchId, g.seedId) <= 2) {
        matchedGroup = g;
        break;
      }
    }
    if (matchedGroup) {
      matchedGroup.readings.push(r);
      matchedGroup.lastVodS = Math.max(matchedGroup.lastVodS, r.vodS);
    } else {
      groups.push({ seedId: r.matchId, firstVodS: r.vodS, lastVodS: r.vodS, readings: [r] });
    }
  }

  // Merge groups that bridged into the same match via an early typo
  const results = [];
  for (const g of groups) {
    const len = g.seedId.length;
    const digits = [];
    for (let pos = 0; pos < len; pos++) {
      const votes = new Map();
      for (const r of g.readings) {
        if (r.matchId.length !== len) continue;
        // Weight dark sharp frames heavily (snow/sky glare frames get much lower weight)
        const contrastW = r.contrast >= 65 ? 2.5 : r.contrast >= 48 ? 1.5 : 0.6;
        const w = contrastW * r.confidence * (0.5 + r.minDigitScore);
        const ch = r.matchId[pos];
        votes.set(ch, (votes.get(ch) || 0) + w);
      }
      let bestCh = g.seedId[pos];
      let bestW = -1;
      for (const [ch, w] of votes.entries()) {
        if (w > bestW) { bestW = w; bestCh = ch; }
      }
      digits.push(bestCh);
    }
    const consensusId = digits.join('');
    const exactHits = g.readings.filter((r) => r.matchId === consensusId);
    const scoreSource = exactHits.length ? exactHits : g.readings;
    const avgConfidence = scoreSource.reduce((s, r) => s + r.confidence, 0) / scoreSource.length;

    if (g.readings.length >= 2 || (avgConfidence >= 0.84 && maxMinDigit(g.readings) >= 0.72)) {
      results.push({
        matchId: consensusId,
        count: g.readings.length,
        exactCount: exactHits.length,
        avgConfidence: Math.round(avgConfidence * 1000) / 1000,
        avgMinDigit: Math.round(avgMinDigit(scoreSource) * 1000) / 1000,
        maxMinDigit: Math.round(maxMinDigit(scoreSource) * 1000) / 1000,
        firstVodS: g.firstVodS,
        lastVodS: g.lastVodS,
      });
    }
  }

  // Final dedup if two groups converged to the same consensus ID
  const byId = new Map();
  for (const r of results) {
    const prev = byId.get(r.matchId);
    if (!prev) {
      byId.set(r.matchId, r);
    } else {
      prev.count += r.count;
      prev.exactCount += r.exactCount;
      prev.firstVodS = Math.min(prev.firstVodS, r.firstVodS);
      prev.lastVodS = Math.max(prev.lastVodS, r.lastVodS);
      prev.avgConfidence = Math.round(((prev.avgConfidence + r.avgConfidence) / 2) * 1000) / 1000;
      prev.maxMinDigit = Math.max(prev.maxMinDigit, r.maxMinDigit);
    }
  }

  // Reconcile single-digit leading glyph confusions (e.g. ':' next to '1' read as '3')
  // against the dominant leading digit of high-confidence matches in the same VOD (no hardcoded IDs).
  const deduped = [...byId.values()].sort((a, b) => a.firstVodS - b.firstVodS);
  if (deduped.length >= 2) {
    const leadVotes = new Map();
    for (const r of deduped) {
      if (r.matchId.length >= 9) {
        const ch = r.matchId[0];
        leadVotes.set(ch, (leadVotes.get(ch) || 0) + r.count * r.avgConfidence);
      }
    }
    let dominantLead = null;
    let dominantWeight = 0;
    let totalWeight = 0;
    for (const [ch, w] of leadVotes.entries()) {
      totalWeight += w;
      if (w > dominantWeight) {
        dominantWeight = w;
        dominantLead = ch;
      }
    }
    if (dominantLead && dominantWeight >= totalWeight * 0.6) {
      const reconciled = new Map();
      for (const r of deduped) {
        const fixedId = (r.matchId[0] === '3' && dominantLead === '1' && r.matchId.length >= 9)
          ? dominantLead + r.matchId.slice(1)
          : r.matchId;
        const prev = reconciled.get(fixedId);
        if (!prev) {
          reconciled.set(fixedId, { ...r, matchId: fixedId });
        } else {
          prev.count += r.count;
          prev.exactCount += r.exactCount;
          prev.firstVodS = Math.min(prev.firstVodS, r.firstVodS);
          prev.lastVodS = Math.max(prev.lastVodS, r.lastVodS);
          prev.avgConfidence = Math.round(((prev.avgConfidence + r.avgConfidence) / 2) * 1000) / 1000;
          prev.maxMinDigit = Math.max(prev.maxMinDigit, r.maxMinDigit);
        }
      }
      return [...reconciled.values()].sort((a, b) => a.firstVodS - b.firstVodS);
    }
  }

  return deduped;
}

export { buildConsensusMatches };

/**
 * Read up to 3 frames inside ONE already-downloaded 10s Twitch .ts segment
 * (costs ~30ms CPU and 0 extra network bytes) to beat glare/TAB/ESC frames.
 */
async function readFramesFromSegment(videoPath, timeS, { width = 1280, height = 720, vodId = null, signal = null } = {}) {
  let cleanupSlice = null;
  try {
    const seg = await fetchSegmentForWindow(vodId, Math.max(0, timeS), 1, { signal });
    if (!seg?.filePath) {
      markSampleFailed();
      return [];
    }
    cleanupSlice = seg.cleanup;

    const cropFilter = matchIdCrop(width, height);

    // Extract up to 5 frames spaced ~2s apart inside the ~10s segment in ONE FFmpeg call
    // (0 extra network bytes, massively boosts consensus against glare/TAB/ESC)
    const vf = `fps=0.5,${cropFilter},format=gray`;
    const frameBytes = STRIP_W * STRIP_H;
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-i', seg.filePath,
      '-vf', vf,
      '-frames:v', '5',
      '-f', 'rawvideo', 'pipe:1',
    ];
    const buf = await runAnalysisFfmpeg(FFMPEG_PATH, args, {
      timeoutMs: 10_000,
      maxBuffer: frameBytes * 10,
      signal,
    });
    if (!buf?.length || buf.length % frameBytes) {
      markSampleFailed();
      return [];
    }
    const count = Math.floor(buf.length / frameBytes);
    const frames = [];
    const out = [];
    for (let i = 0; i < count; i++) {
      const slice = buf.subarray(i * frameBytes, (i + 1) * frameBytes);
      frames.push(slice);
      const decoded = decodeMatchIdBuffer(slice);
      if (decoded) out.push({ ...decoded, vodS: Math.round((timeS + i * 2) * 10) / 10 });
    }
    // Add pixel-wise temporal median frame to sharpen static digits over moving backgrounds & H.264 noise
    if (frames.length >= 3) {
      const denoised = temporalMedianFrame(frames);
      const medDecoded = decodeMatchIdBuffer(denoised);
      if (medDecoded) {
        out.push({ ...medDecoded, contrast: Math.round(medDecoded.contrast * 1.25), vodS: Math.round(timeS * 10) / 10 });
      }
    }
    return out;
  } catch (err) {
    if (isAbortError(err)) throw err;
    markSampleFailed();
    return [];
  } finally {
    if (cleanupSlice) await cleanupSlice();
  }
}

/**
 * Scan the VOD sparsely and extract all Deadlock match IDs displayed in bottom-right HUD.
 * On remote Twitch VODs:
 *  - Reuses already-cached L1/L2 segments (0 extra network bytes) before downloading new ones.
 *  - Reads 3 frames inside EACH downloaded 10s segment (single FFmpeg call, beats snow/TAB/ESC).
 *  - Supports optional `windows: [{ startS, endS }]` to probe only uncovered gaps!
 */
export async function scanMatchIdsInVod(videoPath, {
  durationS = 0,
  width = 1280,
  height = 720,
  isRemote = false,
  vodId = null,
  sampleIntervalS = null,
  windows = null,
  reuseCachedFirst = true,
  signal = null,
  onProgress = null,
} = {}) {
  const t0 = Date.now();
  if (!Number.isFinite(durationS) || durationS < 60) {
    return { matchIds: [], samplesChecked: 0, elapsedMs: 0, bytesDownloaded: 0 };
  }

  const interval = sampleIntervalS || (isRemote ? 900 : 180);
  const scanRanges = Array.isArray(windows) && windows.length > 0
    ? windows.filter((w) => w && w.endS - w.startS >= 120)
    : [{ startS: Math.min(180, durationS * 0.05), endS: durationS - 60 }];

  if (scanRanges.length === 0) {
    return { matchIds: [], samplesChecked: 0, rawHits: 0, reusedSegments: 0, elapsedMs: 0 };
  }

  const cachedSegs = isRemote && vodId && reuseCachedFirst
    ? await getCachedSegmentTimes(vodId, { signal }).catch(err => {
        if (isAbortError(err)) throw err;
        return [];
      })
    : [];

  let reusedSegments = 0;
  const times = [];

  for (const range of scanRanges) {
    const rStart = Math.max(0, range.startS);
    const rEnd = Math.min(durationS - 30, range.endS);
    if (rEnd <= rStart) continue;

    // Build evenly spaced sample points inside this range
    const pts = [];
    if (rEnd - rStart <= interval * 1.15) {
      pts.push(Math.round((rStart + rEnd) / 2));
    } else {
      for (let t = rStart; t < rEnd; t += interval) {
        pts.push(Math.round(t));
      }
    }

    // For remote Twitch: snap any probe point within ±240s to an already-cached segment (0 bytes downloaded!)
    for (const t of pts) {
      if (cachedSegs.length > 0) {
        let bestSeg = null;
        let bestDist = 240;
        for (const seg of cachedSegs) {
          const mid = (seg.startS + seg.endS) / 2;
          const dist = Math.abs(mid - t);
          if (dist < bestDist) {
            bestDist = dist;
            bestSeg = seg;
          }
        }
        if (bestSeg) {
          const snapped = Math.round(bestSeg.startS + 0.5);
          if (!times.includes(snapped)) {
            times.push(snapped);
            reusedSegments++;
          }
          continue;
        }
      }
      if (!times.includes(t)) times.push(t);
    }
  }

  times.sort((a, b) => a - b);
  const concurrency = isRemote ? 2 : 4;
  let done = 0;

  const perProbeReadings = await runWithConcurrency(times, concurrency, async (t) => {
    let found = [];
    if (isRemote && vodId) {
      found = await readFramesFromSegment(videoPath, t, { width, height, vodId, signal });
      // Single retry +60s if a 10s segment hit pure glare / menu / lobby
      if (found.length === 0 && t + 65 < durationS - 30) {
        found = await readFramesFromSegment(videoPath, t + 60, { width, height, vodId, signal });
      }
    } else {
      const single = await readMatchIdAt(videoPath, t, { width, height, isRemote: false, signal });
      if (single) found = [single];
    }
    done++;
    if (onProgress) {
      onProgress({ done, total: times.length, vodS: t, found: found[0]?.matchId || null });
    }
    return found;
  }, signal);

  const flatReadings = perProbeReadings.flat();
  const matchIds = buildConsensusMatches(flatReadings);
  return {
    matchIds,
    samplesChecked: times.length,
    reusedSegments,
    rawHits: flatReadings.length,
    elapsedMs: Date.now() - t0,
  };
}
