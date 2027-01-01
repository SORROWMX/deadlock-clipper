import { FFMPEG_PATH, throwIfAborted } from './ffprobe.js';
import { runAnalysisFfmpeg } from './analysis-pool.js';
import { fetchSegmentForWindow, getCachedSegmentTimes, getTwitchSegments } from './twitch-vod.js';
import { resolveOffsetFromTable } from './deadlock-api.js';

// Six luma samples per row at the 720p HUD scale, ordered 0..9.
// Compare contrast rather than brightness (the timer background is translucent).
const digits = [
  '478610 986971 950884 950795 974883 788851',
  '007720 589830 469840 108840 459863 489986',
  '478830 977983 402983 269840 898652 999984',
  '378840 877983 357972 168973 854994 788972',
  '227861 279971 797971 987984 888985 335962',
  '777753 998963 988753 876984 865985 798962',
  '378830 897883 977772 985796 972596 798873',
  '788862 888983 248840 799950 689411 599111',
  '588740 975984 987872 899983 964895 888872',
  '689841 976995 853997 898997 865996 798963',
].map(s => {
  const values = [...s.replaceAll(' ', '')].map(Number);
  const mean = values.reduce((a, b) => a + b) / 36;
  const norm = Math.hypot(...values.map(v => v - mean));
  return values.map(v => (v - mean) / norm);
});

const W = 40, H = 36;
function scores(frame, x, y) {
  const best = digits.map(() => -1);
  for (let dx = -1; dx <= 1; dx++) {
    const dots = digits.map(() => 0);
    let sum = 0, sq = 0;
    for (let i = 0; i < 36; i++) {
      const v = frame[(y + Math.floor(i / 6)) * W + x + dx + i % 6];
      sum += v;
      sq += v * v;
      for (let d = 0; d < 10; d++) dots[d] += digits[d][i] * v;
    }
    const norm = Math.sqrt(sq - sum * sum / 36);
    if (norm < 85) continue;
    for (let d = 0; d < 10; d++) best[d] = Math.max(best[d], dots[d] / norm);
  }
  return best;
}

const FPS = 2;
export function movingClock(times) {
  // A paused clock or a single legible digit sequence cannot anchor the timeline.
  const offsets = [];
  for (const [i, t] of times.entries()) {
    if (!Number.isInteger(t)) continue;
    const start = t - i / FPS;
    const support = times.filter((v, j) => Number.isInteger(v) &&
      Math.abs(v - j / FPS - start) <= 0.5);
    if (support.length >= 5 && Math.max(...support) - Math.min(...support) >= 3) {
      offsets.push(start);
    }
  }
  if (offsets.length < 5 || Math.max(...offsets) - Math.min(...offsets) > 1) return null;
  // The HUD truncates to whole seconds. A tick bounds the start time to
  // one sample interval even when a frame in the middle was unreadable.
  return Math.max(...offsets);
}

// One reader per analysis and input video. Cache exact timestamps only:
// rounding would change which ten frames contribute to a vote. Callers share
// the same job cancellation scope, including the two ClickHouse workers.
export function createClockReader(videoPath, read = sampleClock) {
  const cache = new Map();
  return async (start, options) => {
    throwIfAborted(options.signal);
    if (!cache.has(start)) {
      const task = Promise.resolve().then(() => read(videoPath, start, options));
      cache.set(start, task);
      task.then(value => { if (!value) cache.delete(start); }, () => cache.delete(start));
    }
    return cache.get(start);
  };
}

export async function sampleClock(videoPath, start, { isRemote, vodId, signal }) {
  throwIfAborted(signal);
  let slice;
  try {
    if (isRemote) {
      slice = await fetchSegmentForWindow(vodId, start, 5, { signal });
      if (!slice) return null;
    }
    const seek = slice?.offsetInsideS ?? start;
    // Decode from the segment boundary. Seeking inside a TS can skip a GOP.
    const raw = await runAnalysisFfmpeg(FFMPEG_PATH, [
      '-v', 'error', '-threads', '6', ...(!slice ? ['-ss', String(seek)] : []),
      '-i', slice?.filePath ?? videoPath, '-an', '-sn',
      '-vf', [
        ...(slice ? ['trim=start=' + seek, 'setpts=PTS-STARTPTS'] : []),
        'fps=' + FPS, 'crop=ih*40/720:ih*36/720:(iw-ow)/2:0',
        'scale=40:36', 'format=gray',
      ].join(','),
      '-frames:v', '10', '-f', 'rawvideo', 'pipe:1',
    ], { signal, timeoutMs: 12000 });
    const times = [];
    for (let i = 0; i + W * H <= raw.length; i += W * H) {
      times.push(readClock(raw.subarray(i, i + W * H))?.time);
    }
    const gameTimeS = movingClock(times);
    return gameTimeS === null ? null : { gameTimeS, vodTimeS: start };
  } catch (error) {
    throwIfAborted(signal);
    console.warn('[clock] sample failed', error.code || error.message);
    return null;
  } finally {
    await slice?.cleanup();
  }
}

// Remove only pauses already elapsed at the time READ on screen. Using the
// predicted game time here would apply the wrong pause near a boundary.
export function fitGameClock(samples, pauses) {
  const votes = [];
  for (const sample of samples) {
    if (!sample || votes.some(v => Math.abs(v.vodTimeS - sample.vodTimeS) < 10)) continue;
    const { gameTimeS, vodTimeS } = sample;
    const elapsed = resolveOffsetFromTable(pauses, 0, gameTimeS);
    votes.push({ vodTimeS, elapsed, base: vodTimeS - gameTimeS - elapsed });
  }
  const median = entries => {
    const sorted = entries.map(v => v.base).sort((a, b) => a - b);
    return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
  };
  const majority = entries => {
    const groups = entries.map(v => entries.filter(w => Math.abs(w.base - v.base) <= 2))
      .sort((a, b) => b.length - a.length);
    const group = groups[0];
    return group?.length >= 2 && group.length * 2 > entries.length ? group : null;
  };
  // Two independent readings on each side can establish a different pause
  // duration even if neither side wins a global majority.
  const groups = pauses.map(row => majority(votes.filter(v => v.elapsed === row.offsetS)));
  const global = majority(votes);
  const regions = groups.filter(Boolean);
  if (!global && regions.length < 2) return null;
  const base = Math.round(median(regions[0] ?? global) * 10) / 10;
  let correction = 0;
  const supported = new Set(global || []);
  const table = pauses.map((row, i) => {
    const local = groups[i];
    if (local) {
      correction = median(local) - base;
      for (const vote of local) supported.add(vote);
    }
    return { ...row, offsetS: Math.round((row.offsetS + correction) * 10) / 10 };
  });
  if (table.some((row, i) => i && row.offsetS < table[i - 1].offsetS)) return null;
  for (let i = 1; i < table.length; i++) {
    table[i].pauseDeltaS = Math.round((table[i].offsetS - table[i - 1].offsetS) * 10) / 10;
  }
  return { base, table, count: supported.size, total: votes.length };
}

export async function measureGameClock(videoPath, info, vodStartUtcS, pauses, options, samples = []) {
  const { vodId, signal, vodDurationS } = options;
  const duration = Number(info.duration_s);
  if (!pauses || !vodStartUtcS || !info.start_time || !(duration > 30)) return null;
  const raw = info.start_time - vodStartUtcS;
  let cached = [], segments = [];
  if (vodId) {
    try {
      cached = await getCachedSegmentTimes(vodId, { signal });
      segments = (await getTwitchSegments(vodId, { signal })).segments;
    } catch (error) {
      throwIfAborted(signal);
      console.warn('[clock] playlist unavailable', error.code);
      return null;
    }
  }
  const probes = [];
  for (const fraction of [0.15, 0.38, 0.65, 0.9, 0.27, 0.78, 0.5]) {
    const game = duration * fraction;
    const target = raw + game + resolveOffsetFromTable(pauses, 0, game);
    if (target < 0 || target + 5 > vodDurationS) continue;
    // Prefer a whole cached segment nearby, keeping the probes independent.
    const nearby = list => list.filter(s => s.durS >= 6 &&
      Math.abs(s.startS - target) < Math.min(120, duration / 10) &&
      probes.every(t => Math.abs(t - s.startS) > 12))
      .sort((a, b) => Math.abs(a.startS - target) - Math.abs(b.startS - target))[0];
    const seg = nearby(cached) || nearby(segments);
    const start = seg ? seg.startS + 0.25 : target;
    if (probes.every(t => Math.abs(t - start) >= 10)) probes.push(start);
  }
  // The first four probes are mandatory. Keep later pairs conditional and
  // feed fitGameClock in probe order, independent of network/decode order.
  const read = options.readClockSample ?? createClockReader(videoPath);
  for (let i = 0; i < probes.length;) {
    const batch = probes.slice(i, i + (i === 0 ? 4 : 2));
    const readings = await Promise.all(batch.map(t => read(t, options)));
    i += batch.length;
    samples.push(...readings.filter(s => s && s.gameTimeS <= duration));
    const fit = fitGameClock(samples, pauses);
    if (fit && fit.count >= 3 && fit.count === fit.total) return fit;
  }
  return fitGameClock(samples, pauses);
}

// Without a pause log a single offset can put an entire group of kills in
// the wrong minute. Seek by the difference between the target and HUD times.
export async function locateClockEvent(videoPath, gameTimeS, anchors, options, read = sampleClock) {
  const nearest = [...anchors].sort((a, b) =>
    Math.abs(a.gameTimeS - gameTimeS) - Math.abs(b.gameTimeS - gameTimeS))[0];
  if (!nearest) return null;
  let offset = nearest.vodTimeS - nearest.gameTimeS;
  const visited = new Set();
  for (const displacement of [-2, 4, -8, 10, -14]) {
    const start = Math.max(0, gameTimeS + offset + displacement);
    if (start + 5 > options.vodDurationS || visited.has(start)) continue;
    visited.add(start);
    const sample = options.readClockSample
      ? await options.readClockSample(start, options) : await read(videoPath, start, options);
    if (!sample) continue;
    const measured = sample.vodTimeS - sample.gameTimeS;
    if (Math.abs(measured - offset) <= 2) return measured;
    offset = measured;
  }
  return null;
}

// Pauses can increase the offset. An isolated jump between two agreeing
// badge anchors cannot be a pause, even if an unrelated badge was visible.
export function bracketClockEvent(events, time) {
  let left, right;
  for (const e of events) {
    if (!e?.precise) continue;
    if (e.gameTimeS < time && (!left || left.gameTimeS < e.gameTimeS)) left = e;
    if (e.gameTimeS > time && (!right || right.gameTimeS > e.gameTimeS)) right = e;
  }
  if (!left || !right || Math.abs(left.clockOffset - right.clockOffset) > 2) return null;
  return Math.round((left.clockOffset + right.clockOffset) * 5) / 10;
}

export function readClock(frame) {
  // The timer moves vertically when the HUD expands.
  let peak = 0, y = 0;
  for (let j = 1; j < H - 6; j++) {
    let contrast = 0;
    for (let x = 9; x < 30; x++) {
      const at = j * W + x;
      contrast += frame[at] + frame[at + 5 * W] - frame[at - W] - frame[at + 6 * W];
    }
    if (contrast > peak) { peak = contrast; y = j; }
  }
  if (peak < 1050) return null;
  let best = null;
  for (const positions of [[9, 18, 25], [5, 11, 21, 28]]) {
    const parts = positions.map((x, i) => {
      const candidates = scores(frame, x, y);
      if (i === positions.length - 2) candidates.length = 6;
      if (positions.length === 4 && !i) candidates[0] = -1;
      const score = Math.max(...candidates);
      return { value: candidates.indexOf(score), score };
    });
    const score = parts.reduce((s, p) => s + p.score, 0) / parts.length;
    if (score < 0.62 || parts.some(p => p.score < 0.36) || score <= best?.score) continue;
    const [s, tens, m, minutes = 0] = parts.reverse().map(p => p.value);
    best = { time: (minutes * 10 + m) * 60 + tens * 10 + s, score };
  }
  return best;
}
