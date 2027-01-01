import fs from 'node:fs';
import { visualCache, markSampleFailed } from './visual-cache.js';
import { cachedDemoFacts } from './demo-query.js';
import { checkDemoSync, markerShift } from './demo-sync.js';
import { HUD_FRAME_BYTES, hudCropFilter, scoreWideKillHud, wideHudOnsets } from './hud-score.js';
import { FFMPEG_PATH, probeVideo, createAbortError, throwIfAborted } from './ffprobe.js';
import { runAnalysisFfmpeg, runAnalysisMatches } from './analysis-pool.js';
import {
  loadAccounts,
  saveAccount,
  touchAccount,
  findAccountByTwitchLogin,
  linkTwitchLoginToAccount,
  normalizeSteamId3,
  getHeroMap,
  getHeroName,
  fetchMatchHistoryInfo,
  matchRetryDelay,
  getMatchInfo,
  extractKillsForPlayer,
  extractAllPlayerKills,
  mergeKillsIntoClips,
  resolveOffsetFromTable,
  findMatchesInVodWindow,
} from './deadlock-api.js';
import {
  isTwitchVodUrl,
  resolveTwitchVod,
  getFfmpegReconnectArgs,
  fetchSegmentForWindow,
} from './twitch-vod.js';
import { scanMatchIdsInVod } from './hud-ocr.js';
import { createMatchLoader } from './match-loader.js';
import { createClockReader, measureGameClock, locateClockEvent, bracketClockEvent } from './game-clock.js';

// Bound fallback decoding work only. This value never shifts a clip.
const MAX_BADGE_SEARCH_S = 180;

// HUD size follows frame height. Keep the samples centered even on wide VODs.
function hudCrop(widthRatio, heightRatio, top) {
  const width = `min(iw\\,ih*16/9*${widthRatio})`;
  return `crop=${width}:ih*${heightRatio}:(iw-ow)/2:ih*${top}`;
}

function scoreDeathBannerFrame(buf) {
  const W = 32;
  const H = 16;
  if (!buf || buf.length < W * H * 3) {
    return { hit: false, score: 0, coralRatio: 0, colCoverage: 0, darkRatio: 0 };
  }

  let coralCount = 0;
  let leftTotal = 0;
  let darkCount = 0;
  let rightTotal = 0;
  const colHasCoral = new Array(W).fill(false);

  // Measure solid coral-red "До возрождения:" banner (x=2..21) + dark timer box (x=23..30)
  for (let y = 2; y < H - 2; y++) {
    for (let x = 2; x <= 21; x++) {
      const idx = (y * W + x) * 3;
      const r = buf[idx];
      const g = buf[idx + 1];
      const b = buf[idx + 2];
      leftTotal++;
      // Measured directly from f_02.jpg: coral box RGB ≈ [202..213, 55..66, 67..78]
      if (r >= 170 && g >= 30 && g <= 145 && b >= 40 && b <= 155 && (r - g) >= 85 && (r - b) >= 75 && Math.abs(g - b) <= 38) {
        coralCount++;
        colHasCoral[x] = true;
      }
    }
    for (let x = 23; x <= 30; x++) {
      const idx = (y * W + x) * 3;
      const r = buf[idx];
      const g = buf[idx + 1];
      const b = buf[idx + 2];
      rightTotal++;
      if (r <= 58 && g <= 58 && b <= 58) {
        darkCount++;
      }
    }
  }

  const coralRatio = leftTotal ? coralCount / leftTotal : 0;
  const darkRatio = rightTotal ? darkCount / rightTotal : 0;
  let coveredCols = 0;
  for (let x = 2; x <= 21; x++) {
    if (colHasCoral[x]) coveredCols++;
  }
  const colCoverage = coveredCols / 20;
  const score = coralRatio * 0.6 + colCoverage * 0.2 + darkRatio * 0.2;
  const hit = coralRatio >= 0.35 && colCoverage >= 0.65 && darkRatio >= 0.32;
  return { hit, score, coralRatio, colCoverage, darkRatio };
}

export async function sampleDeathBannerScore(
  videoPath,
  timeS,
  { isRemote = false, vodId = null, signal = null, scanS = 0 } = {}
) {
  throwIfAborted(signal);
  if (!fs.existsSync(FFMPEG_PATH)) {
    return { hit: false, score: 0, coralRatio: 0, colCoverage: 0, darkRatio: 0 };
  }
  const safeTime = Math.max(0, Number(timeS) || 0);

  let segSlice = null;
  if (isRemote && vodId) {
    segSlice = await fetchSegmentForWindow(vodId, safeTime, scanS + 1.5, { signal }).catch((err) => {
      if (err?.code === 'JOB_CANCELLED' || signal?.aborted) throw createAbortError();
      return null;
    });
  }
  const inputPath = segSlice ? segSlice.filePath : videoPath;
  const seekPosS = segSlice ? segSlice.offsetInsideS : safeTime;
  const useReconnect = !segSlice && isRemote;

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    ...getFfmpegReconnectArgs(useReconnect),
    '-ss', seekPosS.toFixed(2),
    '-i', inputPath,
    ...(scanS ? ['-t', String(scanS + 0.5)] : []),
    '-frames:v', String(1 + Math.floor(scanS * 2)),
    '-vf', (scanS ? 'fps=2:start_time=0:round=up,' : '') +
      `${hudCrop(0.17, 0.046, 0.732)},scale=32:16:flags=area`,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    'pipe:1',
  ];

  let rawBuf;
  try {
    rawBuf = await runAnalysisFfmpeg(FFMPEG_PATH, args, { signal, timeoutMs: useReconnect ? 20_000 : 10_000 });
  } catch (err) {
    if (signal?.aborted || err.code === 'JOB_CANCELLED') throw createAbortError();
    console.warn('[HUD] FFmpeg sample failed', err.code || err.signal);
    rawBuf = Buffer.alloc(0);
  } finally {
    if (segSlice) await segSlice.cleanup();
  }

  if (!rawBuf || rawBuf.length === 0) {
    markSampleFailed();
    return { hit: false, score: 0, coralRatio: 0, colCoverage: 0, darkRatio: 0, unreachable: true };
  }
  if (scanS) {
    const bytes = 32 * 16 * 3;
    for (let i = 0; i < Math.floor(rawBuf.length / bytes); i++) {
      const score = scoreDeathBannerFrame(rawBuf.subarray(i * bytes, (i + 1) * bytes));
      if (score.hit) return { ...score, firstHitS: safeTime + i / 2 };
    }
  }
  return scoreDeathBannerFrame(rawBuf);
}

export function buildMatchRoster(metadata, selectedAccountId = '', heroMap = null) {
  const info = getMatchInfo(metadata);
  const players = Array.isArray(info.players) ? info.players : [];
  const roster = players.map((p) => {
    const rawTeam = p.team ?? p.player_slot;
    // Deadlock player_slot: 1..6 = team 1, 7..12 = team 2 (if team field absent)
    const team = typeof p.team === 'number'
      ? (p.team === 0 ? 1 : p.team === 1 ? 2 : p.team)
      : (Number(p.player_slot) <= 6 ? 1 : 2);
    return {
      accountId: String(p.account_id ?? ''),
      playerSlot: Number(p.player_slot ?? 0),
      heroId: p.hero_id ?? null,
      heroName: getHeroName(p.hero_id, heroMap),
      kills: Number(p.kills ?? 0),
      deaths: Number(p.deaths ?? 0),
      assists: Number(p.assists ?? 0),
      team: Number.isFinite(Number(team)) ? Number(team) : 1,
      rawTeam,
      isSelected: selectedAccountId !== '' && String(p.account_id) === String(selectedAccountId),
    };
  });

  // Normalize team labels cleanly to 1/2
  roster.sort((a, b) => a.team - b.team || b.kills - a.kills || a.deaths - b.deaths);
  return roster.map(({ rawTeam, ...rest }) => rest);
}

function extractAllPlayerDeaths(metadata, heroMap = null) {
  const info = getMatchInfo(metadata);
  const players = Array.isArray(info.players) ? info.players : [];
  return players
    .filter((p) => p.account_id != null)
    .map((p) => ({
      accountId: p.account_id,
      playerSlot: p.player_slot,
      heroId: p.hero_id,
      heroName: getHeroName(p.hero_id, heroMap),
      killsCount: Number(p.kills) || 0,
      deathsCount: Number(p.deaths) || 0,
      deaths: (Array.isArray(p.death_details) ? p.death_details : [])
        .map((d) => ({
          gameTimeS: Number(d.game_time_s),
          deathDurationS: Number(d.death_duration_s) || 12,
        }))
        .filter((d) => Number.isFinite(d.gameTimeS) && d.gameTimeS > 0)
        .sort((a, b) => a.gameTimeS - b.gameTimeS),
    }));
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export async function sampleCenterBadgeScores(
  videoPath,
  startS,
  durationS,
  fps = 1,
  { isRemote = false, vodId = null, signal = null } = {}
) {
  throwIfAborted(signal);
  if (!fs.existsSync(FFMPEG_PATH)) return [];
  const safeStart = Math.max(0, Number(startS) || 0);
  const safeDuration = Math.max(0.5, Number(durationS) || 1);
  const safeFps = Math.max(0.5, Number(fps) || 1);

  // Fast path for Twitch VODs: download only the 1–2 covering .ts segments into a tiny local file
  let segSlice = null;
  if (isRemote && vodId) {
    segSlice = await fetchSegmentForWindow(vodId, safeStart, safeDuration, { signal }).catch((err) => {
      if (err?.code === 'JOB_CANCELLED' || signal?.aborted) throw createAbortError();
      return null;
    });
    // If direct segment fetch returned null for a known parsed playlist, don't stall on a 30s FFmpeg HLS timeout
  }
  const inputPath = segSlice ? segSlice.filePath : videoPath;
  const seekPosS = segSlice ? segSlice.offsetInsideS : safeStart;
  const useReconnect = !segSlice && isRemote;

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    ...getFfmpegReconnectArgs(useReconnect),
    '-ss', seekPosS.toFixed(2),
    '-t', safeDuration.toFixed(2),
    '-i', inputPath,
    '-vf', `fps=${safeFps},${hudCropFilter()}`,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    'pipe:1',
  ];

  let rawBuf;
  const decodeTimeoutMs = useReconnect
    ? Math.min(60_000, Math.max(30_000, Math.round(safeDuration * 900)))
    : Math.min(60_000, Math.max(12_000, Math.round(safeDuration * 700)));
  try {
    rawBuf = await runAnalysisFfmpeg(FFMPEG_PATH, args, { signal, timeoutMs: decodeTimeoutMs });
  } catch (err) {
    if (signal?.aborted || err.code === 'JOB_CANCELLED') throw createAbortError();
    console.warn('[HUD] FFmpeg sample failed', err.code || err.signal);
    rawBuf = Buffer.alloc(0);
  } finally {
    if (segSlice) await segSlice.cleanup();
  }

  const frameCount = rawBuf.length / HUD_FRAME_BYTES;
  if (!Number.isInteger(frameCount) || !frameCount) markSampleFailed();
  if (!Number.isInteger(frameCount)) return [];
  const frames = [];
  for (let i = 0; i < frameCount; i++) {
    const metrics = scoreWideKillHud(rawBuf, i * HUD_FRAME_BYTES);
    frames.push({
      t: Math.round((safeStart + i / safeFps) * 100) / 100,
      idx: i,
      ...metrics,
    });
  }

  return normalizeBadgeWindow(frames);
}

function normalizeBadgeWindow(frames) {
  // Subtract local median baseline so warm map lighting doesn't cause false positives
  const base = median(frames.map((f) => f.score));
  for (const f of frames) {
    f.baseline = base;
    f.spike = Math.max(0, f.score - base);
  }
  return frames;
}

// Keep only scores, never pixels. This map belongs to one source and one analysis.
async function denseBadgeWindow(videoPath, start, end, opts) {
  const { badgeCache } = opts;
  for (const entry of badgeCache.values()) {
    if (entry.start <= start + 0.001 && entry.end >= end - 0.001) return entry.pending;
  }
  const pending = sampleCenterBadgeScores(videoPath, start, end - start, 10, opts);
  const entry = { start, end, pending };
  if (badgeCache.size >= 48) badgeCache.delete(badgeCache.keys().next().value);
  const key = start + ':' + end;
  badgeCache.set(key, entry);
  try {
    const frames = await pending;
    if (frames.length < Math.floor((end - start) * 10)) badgeCache.delete(key);
    return frames;
  } catch (err) {
    badgeCache.delete(key);
    throw err;
  }
}

function badgeSlice(frames, start, end, coarse = false) {
  const result = [];
  for (const frame of frames) {
    const tick = Math.round((frame.t - start) * 10);
    // FFmpeg's fps=1 selects close to the middle of each second.
    if (tick < 0 || frame.t >= end || (coarse && tick % 10 !== 4)) continue;
    result.push({ ...frame, idx: result.length, t: coarse ? start + Math.floor(tick / 10) : frame.t });
  }
  return normalizeBadgeWindow(result);
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const count = Math.min(limit, items.length);

  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function pickWellSpacedKills(kills, maxCount = 5) {
  if (!Array.isArray(kills) || kills.length === 0) return [];
  const sorted = [...kills].sort((a, b) => a.gameTimeS - b.gameTimeS);
  if (sorted.length <= maxCount) return sorted;

  const picked = [];
  const step = (sorted.length - 1) / (maxCount - 1);
  const used = new Set();
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round(i * step);
    if (!used.has(idx)) {
      used.add(idx);
      picked.push(sorted[idx]);
    }
  }
  return picked;
}

function scoreShiftAcrossWindows(killWindows, shiftS, postWindowS = 2.6) {
  let totalSpike = 0;
  let hits = 0;

  for (const win of killWindows) {
    const targetT = win.expectedVodS + shiftS;
    let bestInWindow = 0;
    for (const f of win.frames) {
      const dt = f.t - targetT;
      if (dt >= -0.4 && dt <= postWindowS) {
        if (f.spike > bestInWindow) bestInWindow = f.spike;
      }
    }
    totalSpike += bestInWindow;
    if (bestInWindow >= 0.04) hits++;
  }

  return {
    shiftS,
    avgSpike: killWindows.length ? totalSpike / killWindows.length : 0,
    totalSpike,
    hits,
    total: killWindows.length,
  };
}

export async function calibrateMatchOffset(
  videoPath,
  kills,
  matchStartUtcS,
  vodStartUtcS,
  {
    vodDurationS = Infinity,
    clockOffsetS = null,
    searchRadiusS = 22,
    maxKills = 5,
    badgeCache = new Map(),
    isRemote = false,
    vodId = null,
    signal = null,
  } = {}
) {
  throwIfAborted(signal);
  const hasUtc = Number.isFinite(vodStartUtcS) && vodStartUtcS > 0
    && Number.isFinite(matchStartUtcS) && matchStartUtcS > 0;

  const rawOffsetS = hasUtc ? matchStartUtcS - vodStartUtcS : 0;
  const clockVerified = Number.isFinite(clockOffsetS);
  const estimatedOffsetS = clockVerified ? clockOffsetS : rawOffsetS;

  const estimate = {
    offsetS: estimatedOffsetS,
    rawOffsetS,
    deltaFromStartTimeS: estimatedOffsetS - rawOffsetS,
    calibrated: false,
    method: hasUtc ? 'api_estimate' : 'missing_utc',
    confidence: 0,
    matchedKills: 0,
    totalCheckedKills: 0,
  };
  if (!Array.isArray(kills) || !kills.length) return estimate;
  // A local recording may start at game time zero with no UTC metadata.
  // Only accept a visual alignment supported by independent kill badges.
  if (!hasUtc) {
    if (isRemote || kills.length < 2) return estimate;
  }

  const validKills = kills.filter((k) => {
    const approx = estimatedOffsetS + k.gameTimeS;
    const margin = clockVerified ? 0 : searchRadiusS;
    return approx + margin >= 5 && (!Number.isFinite(vodDurationS) || approx - margin <= vodDurationS - 5);
  });

  if (!validKills.length && clockVerified) return estimate;

  const sampledKills = pickWellSpacedKills(validKills, maxKills);

  const opts = { isRemote, vodId, signal, badgeCache };
  const windows = sampledKills.map(k => {
    const expectedVodS = estimatedOffsetS + k.gameTimeS;
    const winStart = Math.max(0, expectedVodS - searchRadiusS);
    const end = Math.min(vodDurationS, winStart + searchRadiusS * 2 + 4);
    return { kill: k, expectedVodS, start: winStart, end };
  });

  // Detection probes are narrower than the normal search. Only trust them if
  // independent onsets agree. Otherwise run the original full-radius search.
  const cached = [];
  for (const w of windows) {
    const entry = [...badgeCache.values()].find(e =>
      e.start <= w.expectedVodS - 3 && e.end >= w.expectedVodS + 5);
    if (entry) cached.push({ ...w, dense: await entry.pending });
  }
  const strong = result => result.onsetCalibrated && result.confidence >= 0.9 && result.consistent &&
    (clockVerified || result.matchedKills > Math.min(kills.length, maxKills) / 2);
  if (hasUtc && cached.length >= 2) {
    const reused = fit(cached);
    if (strong(reused)) return reused;
  }

  // Bound merged reads to stay within the Twitch segment and stdout limits.
  const groups = [];
  for (const w of windows) {
    const prev = groups.at(-1);
    if (prev && prev.end >= w.start && w.end - prev.start <= (isRemote ? 40 : 150)) {
      prev.end = Math.max(prev.end, w.end);
      prev.items.push(w);
    } else {
      groups.push({ start: w.start, end: w.end, items: [w] });
    }
  }
  const readGroup = async group => {
    const dense = await denseBadgeWindow(videoPath, group.start, group.end, opts);
    for (const w of group.items) {
      w.dense = dense;
      if (!dense.length || dense.at(-1).t < w.end - 0.2) {
        w.dense = await sampleCenterBadgeScores(videoPath, w.start, w.end - w.start, 10, opts);
      }
    }
  };
  // Avoid a second wave of local probes when three independent anchors agree.
  if (hasUtc && groups.length >= 5) {
    const [middle] = groups.splice(Math.floor(groups.length / 2), 1);
    const anchors = [groups.shift(), middle, groups.pop()];
    await runWithConcurrency(anchors, 3, readGroup);
    const first = fit(anchors.flatMap(g => g.items));
    if (strong(first)) return first;
  }
  await runWithConcurrency(groups, 4, readGroup);
  let result = fit(windows);
  // UTC gives a search origin, never proof of the game clock. Scan forward
  // in overlapping chunks small enough for Twitch's segment limit.
  if (!clockVerified && kills.length >= 2) {
    const radius = isRemote ? 24 : 36;
    const anchors = pickWellSpacedKills(kills, maxKills);
    const supported = candidate => candidate.onsetCalibrated && candidate.matchedKills > anchors.length / 2;
    if (supported(result)) return result;
    for (let from = searchRadiusS; from < MAX_BADGE_SEARCH_S; from += 2 * radius) {
      throwIfAborted(signal);
      const center = rawOffsetS + from + radius;
      const probes = anchors.map(kill => {
        const expectedVodS = center + kill.gameTimeS;
        return { kill, expectedVodS, start: Math.max(0, expectedVodS - radius - 1),
          end: Math.min(vodDurationS, expectedVodS + radius + 4) };
      }).filter(w => w.end - w.start >= 4);
      if (probes.length < 2) continue;
      await runWithConcurrency(probes, 2, w => readGroup({ ...w, items: [w] }));
      const candidate = fitBadgeWindows(probes, estimate, false, center, radius);
      if (supported(candidate)) return candidate;
    }
    return estimate;
  }
  if (!result.onsetCalibrated && result.calibrated) {
    // At search boundaries a fine probe may start before its coarse window.
    const shift = result.offsetS - estimatedOffsetS;
    await runWithConcurrency(windows, 2, async w => {
      const start = Math.max(0, w.expectedVodS + shift - 1.5);
      if (!w.dense.length || w.dense[0].t <= start + 0.01) return;
      w.fine = await sampleCenterBadgeScores(videoPath, start, 5.5, 10, opts);
    });
    if (windows.some(w => w.fine)) return fit(windows);
  }
  return result;

  function fit(selected) {
    return fitBadgeWindows(selected, estimate, clockVerified, estimatedOffsetS, searchRadiusS);
  }
}

function fitBadgeWindows(selected, estimate, clockVerified, estimatedOffsetS, searchRadiusS) {
  const alignment = alignHudOnsets(selected, estimatedOffsetS, searchRadiusS);
  if (alignment) return { ...estimate, ...alignment, deltaFromStartTimeS: alignment.offsetS - estimate.rawOffsetS };
  const coarseWindows = selected.map(w => ({
    ...w, frames: badgeSlice(w.dense, w.start, w.end, true),
  }));
  const { rawOffsetS } = estimate;
  const nonEmptyWindows = coarseWindows.filter((w) => w.frames.length >= 4);
  if (!nonEmptyWindows.length) return estimate;

  let bestCoarse = null;
  for (let shift = -searchRadiusS; shift <= searchRadiusS; shift += 1) {
    const res = scoreShiftAcrossWindows(nonEmptyWindows, shift, 2.6);
    const hitRate = res.hits / res.total;
    const rank = hitRate * 0.6 + Math.min(0.4, res.avgSpike * 2.0);
    if (!bestCoarse || rank > bestCoarse.rank) {
      bestCoarse = { ...res, hitRate, rank };
    }
  }

  // Require meaningful multi-kill visual evidence before overriding the API estimate
  if (!bestCoarse || ((!clockVerified || nonEmptyWindows.length >= 3) && bestCoarse.hits < 2) || bestCoarse.avgSpike < 0.025) {
    return {
      ...estimate,
      confidence: Math.min(1, (bestCoarse?.avgSpike || 0) / 0.12),
      matchedKills: bestCoarse?.hits || 0,
      totalCheckedKills: nonEmptyWindows.length,
    };
  }

  // Precise onset refinement: sample 10 fps around each candidate kill and walk back from peak
  // to the FIRST frame the crimson УБИЙСТВО circle appears (>= 22% of peak, allowing 1 flicker frame).
  // Eliminates the systematic -1.3s..-2.3s early bias from wide-window shift matching.
  const coarseOffsetS = estimatedOffsetS + bestCoarse.shiftS;
  const finePrePadS = 1.5;
  const finePostPadS = 4;
  const fineLen = finePrePadS + finePostPadS;
  const fineWindows = selected.map(w => {
    const expectedVodS = coarseOffsetS + w.kill.gameTimeS;
    const winStart = Math.max(0, expectedVodS - finePrePadS);
    const frames = w.fine || badgeSlice(w.dense, winStart, winStart + fineLen);
    return { expectedVodS, frames };
  });

  const nonEmptyFine = fineWindows.filter((w) => w.frames.length >= 6);
  let bestFineShift = 0;
  let bestFineAvg = bestCoarse.avgSpike;
  let bestFineHits = bestCoarse.hits;
  let onsetCalibrated = false;
  let consistent = false;

  if (nonEmptyFine.length > 0) {
    const onsetDeltas = [];
    let firstAnchorS = -Infinity;
    let weakestSpike = Infinity;
    let spikeSum = 0;
    for (const w of nonEmptyFine) {
      const frames = w.frames;
      const base = median(frames.map((f) => f.score));
      let bestIdx = -1;
      for (let i = 0; i < frames.length; i++) {
        if (bestIdx < 0 || frames[i].score > frames[bestIdx].score) bestIdx = i;
      }
      if (bestIdx < 0) continue;
      const best = frames[bestIdx];
      const spike = best.score - base;
      if (spike < 0.015 || best.coreRatio < 0.004) continue;

      const onsetScore = base + Math.max(0.008, spike * 0.22);
      const onsetCore = Math.max(0.0015, best.coreRatio * 0.22);
      const minWalkT = Math.max(w.expectedVodS - finePrePadS, best.t - 1.4);
      let onsetIdx = bestIdx;
      let misses = 0;
      for (let i = bestIdx - 1; i >= 0; i--) {
        const fr = frames[i];
        if (fr.t < minWalkT) break;
        if (fr.score >= onsetScore && fr.coreRatio >= onsetCore) {
          onsetIdx = i;
          misses = 0;
        } else if (++misses > 1) {
          break;
        }
      }
      if (!clockVerified && onsetDeltas.length && w.expectedVodS - firstAnchorS < 5) continue;
      if (!onsetDeltas.length) firstAnchorS = w.expectedVodS;
      onsetDeltas.push(frames[onsetIdx].t - w.expectedVodS);
      weakestSpike = Math.min(weakestSpike, spike);
      spikeSum += spike;
    }

    if (onsetDeltas.length >= (clockVerified ? Math.min(2, selected.length) : 2)) {
      bestFineShift = median(onsetDeltas);
      consistent = weakestSpike >= 0.06 && onsetDeltas.length === selected.length &&
        selected.every((w, i) => !i || w.expectedVodS - selected[i - 1].expectedVodS >= 5) &&
        Math.max(...onsetDeltas) - Math.min(...onsetDeltas) <= 0.15;
      if (!clockVerified && onsetDeltas.filter(d => Math.abs(d - bestFineShift) <= 1).length < 2) return estimate;
      bestFineAvg = Math.max(spikeSum / onsetDeltas.length, bestCoarse.avgSpike);
      bestFineHits = onsetDeltas.filter(d => Math.abs(d - bestFineShift) <= 1).length;
      onsetCalibrated = true;
    }
  }

  if (!clockVerified && !onsetCalibrated) return estimate;
  const isOnset = Boolean(onsetCalibrated);
  const finalOffsetS = Math.round((coarseOffsetS + bestFineShift) * 10) / 10;
  return {
    offsetS: finalOffsetS,
    rawOffsetS,
    deltaFromStartTimeS: Math.round((finalOffsetS - rawOffsetS) * 10) / 10,
    calibrated: true,
    onsetCalibrated: isOnset,
    consistent,
    method: isOnset ? 'kill_badge_onset' : 'kill_badge_calibrated',
    confidence: Math.round(Math.min(1, bestFineAvg / 0.14) * 100) / 100,
    matchedKills: bestFineHits,
    totalCheckedKills: nonEmptyWindows.length,
  };
}

// Each independent game event gets one vote. A single flash cannot anchor two kills.
export function alignHudOnsets(windows, estimate, radius) {
  const votes = [];
  for (const w of windows) {
    if (votes.length && w.expectedVodS - votes.at(-1).time < 5) continue;
    const deltas = wideHudOnsets(w.dense).map(t => t - w.expectedVodS)
      .filter(delta => Math.abs(delta) <= radius + 0.5);
    if (deltas.length) votes.push({ time: w.expectedVodS, deltas });
  }
  if (votes.length < 2) return null;
  const candidates = votes.flatMap(v => v.deltas).map(center => {
    const shifts = [];
    for (const v of votes) {
      const closest = v.deltas.reduce((a, b) => Math.abs(a - center) <= Math.abs(b - center) ? a : b);
      if (Math.abs(closest - center) <= 0.85) shifts.push(closest);
    }
    return { shift: median(shifts), n: shifts.length };
  }).sort((a, b) => b.n - a.n || Math.abs(a.shift) - Math.abs(b.shift));
  const best = candidates[0];
  if (best.n < 2 || best.n * 2 <= votes.length ||
      candidates.some(c => c.n === best.n && Math.abs(c.shift - best.shift) > 1)) return null;
  return {
    calibrated: true, onsetCalibrated: true, method: 'hud_onset_consensus',
    offsetS: Math.round((estimate + best.shift) * 10) / 10,
    matchedKills: best.n, totalCheckedKills: windows.length,
    confidence: best.n / windows.length, consistent: best.n === windows.length,
  };
}

export async function detectPlayerByKillBadge(
  videoPath,
  metadata,
  vodStartUtcS,
  { vodDurationS = Infinity, heroMap = null, isRemote = false, vodId = null, signal = null, onProgress, badgeCache = new Map(), readClockSample } = {}
) {
  throwIfAborted(signal);
  const info = getMatchInfo(metadata);
  const startTimeUtcS = Number(info.start_time || 0);
  if (!vodStartUtcS || !startTimeUtcS) {
    return null;
  }

  const pauses = matchPauseTable(info.match_pauses);
  const clock = await measureGameClock(videoPath, info, vodStartUtcS, pauses,
    { isRemote, vodId, vodDurationS, signal, readClockSample });
  const estimatedOffsetS = clock?.base ?? (startTimeUtcS - vodStartUtcS);
  const pauseOffsets = clock?.table ?? pauses;
  const elapsedEvent = event => ({
    ...event,
    gameTimeS: event.gameTimeS + resolveOffsetFromTable(pauseOffsets, 0, event.gameTimeS),
  });

  // -------------------------------------------------------------------------
  // PHASE 1: DEATH SCREEN ("До возрождения:") — near-zero false positives!
  // Respawn banner persists 10–60 full seconds; only 1 frame needed per death.
  // -------------------------------------------------------------------------
  const deathPlayers = extractAllPlayerDeaths(metadata, heroMap)
    .map(p => ({ ...p, deaths: p.deaths.map(elapsedEvent) }))
    .filter((p) => p.deaths.length > 0)
    .sort((a, b) => b.deaths.length - a.deaths.length);

  if (deathPlayers.length > 0) {
    const deathCandidates = [];
    let deathAborted = false;
    let deathChecked = 0;
    let deathEarlyWinner = null;
    let dIdx = 0;

    const dWorkerCount = Math.min(4, deathPlayers.length);
    const dWorkers = Array.from({ length: dWorkerCount }, async () => {
      while (!deathAborted) {
        const idx = dIdx++;
        if (idx >= deathPlayers.length) return;
        const player = deathPlayers[idx];
        deathChecked++;

        if (onProgress) {
          onProgress({
            stage: 'detect_account',
            percent: 15 + Math.round((deathChecked / deathPlayers.length) * 30),
            message: `Поиск по экрану смерти (${deathChecked}/${deathPlayers.length}): ${player.heroName}...`,
          });
        }

        const validDeaths = player.deaths.filter((d) => {
          const sampleT = estimatedOffsetS + d.gameTimeS + Math.min(4, Math.max(2, d.deathDurationS / 3));
          return sampleT >= 5 && (!Number.isFinite(vodDurationS) || sampleT <= vodDurationS - 5);
        });
        if (validDeaths.length === 0) continue;

        // Use the FIRST 3 deaths (least likely to be shifted by any mid-match pause!)
        const picked = validDeaths.slice(0, 3);
        let hits = 0;
        let totalScore = 0;
        const perDeath = [];

        for (let di = 0; di < picked.length; di++) {
          throwIfAborted(signal);
          if (deathAborted) break;
          const d = picked[di];
          const delayS = Math.min(4, Math.max(2, d.deathDurationS / 3));
          const sampleT = estimatedOffsetS + d.gameTimeS + delayS;
          const res = await sampleDeathBannerScore(videoPath, sampleT, { isRemote, vodId, signal });
          perDeath.push({ gameTimeS: d.gameTimeS, sampleT, ...res });
          totalScore += res.score;
          if (res.hit) hits++;
          // Fast reject: if death #1 clearly lacks respawn banner (and player has >= 2 deaths), skip!
          if (di === 0 && !res.hit && picked.length >= 2 && res.coralRatio < 0.25) {
            break;
          }
        }

        const checkedDeaths = perDeath.length;
        const avgScore = checkedDeaths ? totalScore / checkedDeaths : 0;
        const candidate = {
          player,
          hits,
          total: checkedDeaths,
          totalAvailableDeaths: validDeaths.length,
          hitRate: checkedDeaths ? hits / checkedDeaths : 0,
          avgScore,
          perDeath,
        };
        deathCandidates.push(candidate);

        // Strong unambiguous death-banner match: >= 2 confirmed death screens with high average score
        if (hits >= 2 && avgScore >= 0.55 && hits === checkedDeaths) {
          deathAborted = true;
          deathEarlyWinner = candidate;
          const skipped = Math.max(0, deathPlayers.length - deathChecked);
          if (onProgress && skipped > 0) {
            onProgress({
              stage: 'detect_account',
              percent: 48,
              message: `Игрок найден по экрану смерти: ${player.heroName} (${hits}/${checkedDeaths}) — пропущено ${skipped}.`,
            });
          }
        }
      }
    });

    await Promise.all(dWorkers);

    deathCandidates.sort((a, b) => {
      if (b.hits !== a.hits) return b.hits - a.hits;
      if (b.hitRate !== a.hitRate) return b.hitRate - a.hitRate;
      return b.avgScore - a.avgScore;
    });

    const winner = deathEarlyWinner || deathCandidates[0];
    const runnerUp = deathCandidates.find((c) => String(c.player.accountId) !== String(winner?.player.accountId)) || null;

    const strongSingle = winner && winner.totalAvailableDeaths === 1 && winner.hits === 1 && winner.avgScore >= 0.65;
    const strongMulti = winner && winner.hits >= 2 && winner.avgScore >= 0.48;

    if (strongMulti || strongSingle) {
      return {
        accountId: String(winner.player.accountId),
        heroId: winner.player.heroId,
        heroName: winner.player.heroName,
        confidence: Math.round(Math.min(1, winner.avgScore / 0.72) * 100) / 100,
        margin: runnerUp ? Math.round((winner.avgScore - runnerUp.avgScore) * 1000) / 1000 : winner.avgScore,
        offsetS: estimatedOffsetS,
        hits: winner.hits,
        total: winner.total,
        method: 'death_banner',
        checkedPlayers: deathChecked,
        totalPlayers: deathPlayers.length,
        earlyStopped: Boolean(deathEarlyWinner),
        candidates: deathCandidates.slice(0, 5).map((s) => ({
          accountId: String(s.player.accountId),
          heroName: s.player.heroName,
          avgScore: Math.round(s.avgScore * 1000) / 1000,
          hits: s.hits,
          total: s.total,
        })),
      };
    }
  }

  // -------------------------------------------------------------------------
  // PHASE 2: Fallback kill-badge scan (for 0-death matches or ambiguous ties)
  // -------------------------------------------------------------------------
  const players = extractAllPlayerKills(metadata, heroMap)
    .map(p => ({ ...p, kills: p.kills.map(elapsedEvent) }))
    .filter((p) => p.kills.length > 0 && p.accountId != null)
    .sort((a, b) => b.kills.length - a.kills.length);

  if (players.length === 0) return null;

  const allTimes = players.flatMap((p) => p.kills.map((k) => ({ slot: p.playerSlot, t: k.gameTimeS })));

  let aborted = false;
  let checkedCount = 0;
  let earlyWinner = null;
  const scoredPlayers = [];

  let nextIdx = 0;
  const workerCount = Math.min(4, players.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (!aborted) {
      const idx = nextIdx++;
      if (idx >= players.length) return;
      const player = players[idx];
      checkedCount++;

      if (onProgress) {
        onProgress({
          stage: 'detect_account',
          percent: 25 + Math.round((checkedCount / players.length) * 25),
          message: `Резервный поиск по киллам (${checkedCount}/${players.length}): ${player.heroName}...`,
        });
      }

      const candidates = player.kills
        .filter((k) => {
          const approx = estimatedOffsetS + k.gameTimeS;
          return approx >= 5 && (!Number.isFinite(vodDurationS) || approx <= vodDurationS - 5);
        })
        .map((k) => {
          const nearbyOtherKills = allTimes.filter(
            (other) => other.slot !== player.playerSlot && Math.abs(other.t - k.gameTimeS) <= 4
          ).length;
          return { kill: k, nearbyOtherKills };
        })
        .sort((a, b) => a.nearbyOtherKills - b.nearbyOtherKills || a.kill.gameTimeS - b.kill.gameTimeS);

      const uniquePick = pickWellSpacedKills(
        candidates.slice(0, Math.min(6, candidates.length)).map((c) => c.kill),
        isRemote ? 3 : 4
      );
      if (uniquePick.length === 0) {
        scoredPlayers.push({ player, avgSpike: 0, hits: 0, hitRate: 0, total: 0, rank: 0, offsetS: estimatedOffsetS });
        continue;
      }

      const radiusBefore = isRemote ? 3 : 10;
      const winDuration = isRemote ? 9 : 24;
      const shiftRange = isRemote ? 3 : 10;
      const windows = [];
      const probe = async (start, duration) => {
        const dense = await denseBadgeWindow(videoPath, start, start + duration, { isRemote, vodId, signal, badgeCache });
        return badgeSlice(dense, start, start + duration, true);
      };

      if (isRemote) {
        for (let ki = 0; ki < uniquePick.length; ki++) {
          if (aborted) break;
          const k = uniquePick[ki];
          const expectedVodS = estimatedOffsetS + k.gameTimeS;
          const winStart = Math.max(0, expectedVodS - radiusBefore);
          const maxLen = Number.isFinite(vodDurationS) ? Math.max(1, vodDurationS - winStart) : winDuration;
          const frames = await probe(winStart, Math.min(winDuration, maxLen));
          if (frames.length >= 4) {
            windows.push({ kill: k, expectedVodS, frames });
            const maxSpike = Math.max(...frames.map((f) => f.spike));
            if (ki === 0 && maxSpike < 0.025) break;
          } else {
            break;
          }
        }
      } else {
        const localWin = await runWithConcurrency(uniquePick, 2, async (k) => {
          throwIfAborted(signal);
          if (aborted) return { kill: k, expectedVodS: estimatedOffsetS + k.gameTimeS, frames: [] };
          const expectedVodS = estimatedOffsetS + k.gameTimeS;
          const winStart = Math.max(0, expectedVodS - radiusBefore);
          const maxLen = Number.isFinite(vodDurationS) ? Math.max(1, vodDurationS - winStart) : winDuration;
          const frames = await probe(winStart, Math.min(winDuration, maxLen));
          return { kill: k, expectedVodS, frames };
        });
        for (const w of localWin) {
          if (w.frames.length >= 4) windows.push(w);
        }
      }

      const validWin = windows;
      if (!validWin.length) {
        scoredPlayers.push({ player, avgSpike: 0, hits: 0, hitRate: 0, total: 0, rank: 0, offsetS: estimatedOffsetS });
        continue;
      }

      let best = null;
      for (let shift = -shiftRange; shift <= shiftRange; shift += 1) {
        const res = scoreShiftAcrossWindows(validWin, shift, 2.6);
        const hitRate = res.hits / res.total;
        const rank = hitRate * 0.6 + Math.min(0.4, res.avgSpike * 2.0);
        if (!best || rank > best.rank) {
          best = { ...res, hitRate, rank };
        }
      }

      const result = {
        player,
        avgSpike: best?.avgSpike || 0,
        hits: best?.hits || 0,
        hitRate: best?.hitRate || 0,
        total: validWin.length,
        rank: best?.rank || 0,
        offsetS: estimatedOffsetS + (best?.shiftS || 0),
      };
      scoredPlayers.push(result);

      // Never early-stop solely on a low-kill (<= 3) player's red-center score!
      if (player.kills.length > 3 && result.hits >= 3 && result.hitRate >= 0.85 && result.avgSpike >= 0.08) {
        aborted = true;
        earlyWinner = result;
        const skipped = Math.max(0, players.length - checkedCount);
        if (onProgress && skipped > 0) {
          onProgress({
            stage: 'detect_account',
            percent: 50,
            message: `Игрок найден: ${player.heroName} (${result.hits}/${result.total} киллов) — пропущено ${skipped}.`,
          });
        }
      }
    }
  });

  await Promise.all(workers);

  scoredPlayers.sort((a, b) => (b.rank || 0) - (a.rank || 0));
  const winner = earlyWinner || scoredPlayers[0];
  const runnerUp = scoredPlayers.find((s) => s.player.accountId !== winner?.player.accountId) || null;

  if (!winner || (winner.hits < 2 && winner.avgSpike < 0.08)) {
    return null;
  }

  return {
    accountId: String(winner.player.accountId),
    heroId: winner.player.heroId,
    heroName: winner.player.heroName,
    confidence: Math.round(Math.min(1, winner.avgSpike / 0.14) * 100) / 100,
    margin: runnerUp ? Math.round((winner.avgSpike - runnerUp.avgSpike) * 1000) / 1000 : winner.avgSpike,
    offsetS: winner.offsetS,
    hits: winner.hits,
    total: winner.total,
    method: 'kill_badge',
    checkedPlayers: checkedCount,
    totalPlayers: players.length,
    earlyStopped: Boolean(earlyWinner),
    candidates: scoredPlayers.slice(0, 5).map((s) => ({
      accountId: String(s.player.accountId),
      heroName: s.player.heroName,
      avgSpike: Math.round(s.avgSpike * 1000) / 1000,
      hits: s.hits,
    })),
  };
}

export async function analyzeVod({
  videoPath,
  steamId3 = '',
  matchId = '',
  mergeGapS = 9,
  prePadS = 6,
  postPadS = 3,
  forceAutoDetect = false,
  forceRecalibrate = false,
  forceRefetch = false,
  queueMissing = false,
  backgroundRetry = false,
  allowSteam = false,
  useHudOcr = true,
  signal = null,
  onProgress,
  onMatch,
}) {
  throwIfAborted(signal);
  const emit = (payload) => {
    if (signal?.aborted) return;
    if (typeof onProgress === 'function') onProgress(payload);
  };

  const isTwitch = isTwitchVodUrl(videoPath);
  emit({ stage: 'probe', percent: 5, message: isTwitch
    ? 'Получение метаданных и HLS-потока Twitch VOD...'
    : 'Чтение метаданных видео и timed_id3...' });
  const cleanSteamId3 = steamId3 && String(steamId3).trim()
    ? normalizeSteamId3(steamId3)
    : '';
  const cleanMatchId = String(matchId ?? '').replace(/\D+/g, '');
  if (backgroundRetry) {
    if (!cleanSteamId3 || !/^[1-9]\d{0,15}$/.test(String(matchId)) || !Number.isSafeInteger(Number(matchId))) {
      throw Object.assign(new Error('Для фоновой проверки нужны Steam ID3 и номер матча.'), { code: 'INVALID_RETRY' });
    }
    // The scheduler owns retries. Never spend the Steam quota or rediscover the player.
    allowSteam = forceAutoDetect = forceRefetch = useHudOcr = false;
  }
  const { load: loadMetadata, prepare } = createMatchLoader({ allowSteam });
  // An unavailable match must not trigger Twitch authorization or video decoding.
  let preloadedMetadata = backgroundRetry ? await loadMetadata(cleanMatchId, signal) : null;
  throwIfAborted(signal);
  // Observe failures immediately even if the VOD probe fails first. Only the
  // consumer decides whether a failed history lookup requires OCR fallback.
  const observe = promise => {
    const settled = promise.then(value => ({ value }), error => ({ error }));
    return async () => {
      const result = await settled;
      if ('error' in result) throw result.error;
      return result.value;
    };
  };
  const heroes = observe(getHeroMap({ signal }));
  const earlyHistory = isTwitch && cleanSteamId3 && !cleanMatchId && !forceAutoDetect && !forceRefetch
    ? observe(fetchMatchHistoryInfo(cleanSteamId3, { signal })) : null;
  const video = await (isTwitch ? resolveTwitchVod(videoPath, { signal }) : probeVideo(videoPath, { signal }));
  const ffmpegInputPath = isTwitch ? video.hlsUrl : video.path;
  const displayVideoPath = isTwitch ? video.canonicalUrl : video.path;
  const sourceType = isTwitch ? 'twitch' : 'local';
  const twitchMeta = isTwitch ? video.twitchMeta : null;
  const badgeCache = new Map();
  const readClockSample = createClockReader(ffmpegInputPath);
  throwIfAborted(signal);

  const vodStartUtcS = video.vodStartUtcS;
  const vodStartUtc = vodStartUtcS != null ? video.creationTimeIso : null;

  let detectedSteamId3 = '';
  let detectedName = '';
  let detectionMethod = 'api_only';
  let matchedHistoryMatches = [];
  let usedCache = false;
  const warnings = [];
  if (!isTwitch && vodStartUtcS == null && video.creationTimeIso) {
    warnings.push('Дата создания файла не подтверждает начало трансляции. Проверьте синхронизацию клипов.');
  }
  let lastHistoryError = null;
  let manualHistoryFailed = false;
  let ocrMatchIds = [];
  const cachedVisual = visualCache(video, {
    refresh: forceRecalibrate, refreshDetection: forceAutoDetect,
    signal, onHit: () => { usedCache = true; },
  });
  const histories = new Map();
  let stopDiscovery = false;
  async function preloadMatch(id, percent) {
    const [metadata] = await runAnalysisMatches([id], {
      signal, allowSteam, retryDelay: matchRetryDelay,
      onProgress: ({ retrying }) => {
        if (retrying.length) emit({ stage: 'fetch_match', percent, message: `Повторная проверка матча #${id}…` });
      },
    }, (id, _, workerSignal, attempt) => loadMetadata(id, workerSignal, attempt));
    return metadata;
  }
  function historyFor(id, refresh = false) {
    throwIfAborted(signal);
    const key = String(id) + ':' + refresh;
    if (!histories.has(key)) {
      const history = earlyHistory && id === cleanSteamId3 && !refresh
        ? earlyHistory()
        : fetchMatchHistoryInfo(id, { forceRefetch: refresh, signal });
      const request = history.then(hist => {
        if (hist.usedCache) usedCache = true;
        if (hist.warning && !warnings.includes(hist.warning)) warnings.push(hist.warning);
        if (hist.rateLimited) stopDiscovery = true;
        return findMatchesInVodWindow(hist.matches, vodStartUtcS, video.durationS);
      });
      histories.set(key, request);
    }
    return histories.get(key);
  }
  // The broad API window includes matches ending before the VOD. Only actual
  // intersections are evidence for account selection or skipping OCR.
  const overlaps = m => {
    const start = Number(m.start_time ?? m.startTime);
    return start < vodStartUtcS + video.durationS &&
      start + Number(m.match_duration_s ?? m.duration_s ?? 0) >= vodStartUtcS;
  };

  const twitchVodId = isTwitch ? video.vodId : null;
  const twitchChannelLogin = isTwitch ? (twitchMeta?.channelLogin || '').toLowerCase() : '';

  // 1. Manual Steam ID3 (unless user requested forceAutoDetect)
  if (cleanSteamId3 && !forceAutoDetect) {
    detectedSteamId3 = cleanSteamId3;
    detectionMethod = 'manual';
    const saved = backgroundRetry ? [] : await loadAccounts();
    const existing = saved.find((a) => a.steamId3 === cleanSteamId3);
    detectedName = existing?.name || '';
    if (!cleanMatchId && isTwitch && vodStartUtcS != null) {
      emit({ stage: 'history', percent: 12, message: 'Проверка истории выбранного игрока...' });
      try {
        matchedHistoryMatches = await historyFor(detectedSteamId3, Boolean(forceRefetch));
      } catch (err) {
        throwIfAborted(signal);
        lastHistoryError = err;
        manualHistoryFailed = true;
      }
    }
  }

  // 1.5 Instant Twitch channelLogin -> steamId3 lookup (0.001s!)
  if (!detectedSteamId3 && !forceAutoDetect && twitchChannelLogin) {
    const mapped = await findAccountByTwitchLogin(twitchChannelLogin);
    if (mapped) {
      if (cleanMatchId) {
        emit({ stage: 'fetch_match', percent: 14, message: `Загрузка метаданных матча ${cleanMatchId}...` });
        preloadedMetadata = await preloadMatch(cleanMatchId, 14);
        const players = Array.isArray(getMatchInfo(preloadedMetadata)?.players)
          ? getMatchInfo(preloadedMetadata).players
          : [];
        if (players.some((p) => String(p.account_id) === String(mapped.steamId3))) {
          detectedSteamId3 = mapped.steamId3;
          detectedName = mapped.name;
          detectionMethod = 'twitch_channel_map';
          await touchAccount(mapped.steamId3);
        }
      } else if (vodStartUtcS != null) {
        try {
          const inWindow = await historyFor(mapped.steamId3, Boolean(forceRefetch));
          if (inWindow.some(overlaps)) {
            detectedSteamId3 = mapped.steamId3;
            detectedName = mapped.name;
            detectionMethod = 'twitch_channel_map';
            matchedHistoryMatches = inWindow;
            await touchAccount(mapped.steamId3);
          }
        } catch (err) {
          throwIfAborted(signal);
          lastHistoryError = err;
          if (err.isRateLimit) stopDiscovery = true;
        }
      }
    }
  }

  // 2. Check saved accounts against VOD UTC window (cached by default — zero quota waste!)
  if (!isTwitch && !detectedSteamId3 && !forceAutoDetect && vodStartUtcS != null && !cleanMatchId) {
    const accounts = await loadAccounts();
    if (accounts.length > 0) {
      emit({ stage: 'accounts', percent: 12, message: `Проверка сохранённых аккаунтов (${accounts.length})...` });
      // Never spend a force_refetch quota on speculative accounts.
      const candidates = await runWithConcurrency(accounts, 2, async acc => {
        throwIfAborted(signal);
        if (stopDiscovery) return null;
        try {
          const matches = await historyFor(acc.steamId3);
          return { acc, matches, count: matches.filter(overlaps).length };
        } catch (err) {
          throwIfAborted(signal);
          if (err.isRateLimit) stopDiscovery = true;
          if (!lastHistoryError?.isRateLimit) lastHistoryError = err;
          return null;
        }
      });
      const ranked = candidates.filter(c => c?.count).sort((a, b) => b.count - a.count);
      // An unrelated saved player can be online at the same time as an
      // unknown streamer. For Twitch require a matching channel or HUD ID.
      const best = ranked[0];
      if (best?.count >= 2 && best.count !== ranked[1]?.count) {
        detectedSteamId3 = best.acc.steamId3;
        detectedName = best.acc.name;
        detectionMethod = 'saved_account';
        matchedHistoryMatches = forceRefetch ? await historyFor(detectedSteamId3, true) : best.matches;
        await touchAccount(detectedSteamId3);
      }
    }
  }

  // 2.5 HUD OCR match ID scan:
  // - Local VOD: full sparse scan (3-min step, ~4s) to catch omitted matches & enable no-Steam-ID discovery.
  // - Twitch VOD: zero-waste smart scan — if match-history found matches, ONLY probes uncovered gaps >= 25 min
  //   (reusing already-cached segments first + reading 3 frames per 10s segment); if no matches found, sparse 15-min scan.
  if (!cleanMatchId && useHudOcr !== false && video.durationS >= 180) {
    try {
      let windows = null;
      if (isTwitch && vodStartUtcS != null && matchedHistoryMatches.some(overlaps)) {
        const covered = matchedHistoryMatches.filter(overlaps)
          .map((m) => {
            const ms = Number(m.start_time ?? m.startTime ?? 0);
            const dur = Number(m.match_duration_s ?? m.duration_s ?? 2400);
            return { startS: Math.max(0, ms - vodStartUtcS), endS: Math.min(video.durationS, ms - vodStartUtcS + dur + 90) };
          })
          .sort((a, b) => a.startS - b.startS);
        windows = [];
        let cursor = 180;
        for (const c of covered) {
          if (c.startS - cursor >= 1500) windows.push({ startS: cursor, endS: c.startS - 60 });
          cursor = Math.max(cursor, c.endS);
        }
        if (video.durationS - 180 - cursor >= 1500) {
          windows.push({ startS: cursor + 60, endS: video.durationS - 180 });
        }
      }
      const shouldScan = !isTwitch || windows === null || windows.length > 0;
      if (shouldScan) {
        emit({
          stage: 'hud_ocr',
          percent: 18,
          message: isTwitch
            ? 'Умное чтение ID матчей с Twitch (только незаполненные интервалы)...'
            : 'Чтение ID матчей с экрана (МАТЧ: ...)...',
        });
        const scan = await cachedVisual('ocr', windows, result =>
          Array.isArray(result?.matchIds) && result.matchIds.length > 0 &&
          result.matchIds.every(m => /^\d+$/.test(m?.matchId)),
          () => scanMatchIdsInVod(ffmpegInputPath, {
            durationS: video.durationS,
            width: video.width,
            height: video.height,
            isRemote: isTwitch,
            vodId: twitchVodId,
            windows,
            signal,
          }));
        if (scan?.matchIds?.length) {
          ocrMatchIds = scan.matchIds;
        }
      }
    } catch (err) {
      if (err?.code === 'JOB_CANCELLED' || signal?.aborted) throw err;
      // non-fatal OCR failure
    }
  }

  // 3. When matchId is provided (or discovered via HUD OCR) without steamId3: fetch metadata ONCE, check saved accounts first, then visual badge
  let activeMatchId = cleanMatchId || (!detectedSteamId3 && ocrMatchIds.length > 0 ? ocrMatchIds[0].matchId : '');
  const preloadErrors = new Map();
  if ((!detectedSteamId3 || forceAutoDetect) && activeMatchId) {
    if (!preloadedMetadata) {
      // A missing first OCR reading must not prevent identification via another match.
      // Never spend a second Steam request on a speculative candidate.
      const candidates = cleanMatchId || allowSteam ? [activeMatchId] : ocrMatchIds.map(m => m.matchId);
      for (const id of candidates) {
        emit({ stage: 'fetch_match', percent: 22, message: `Загрузка метаданных матча ${id}...` });
        try {
          preloadedMetadata = await preloadMatch(id, 22);
          activeMatchId = id;
          break;
        } catch (err) {
          if (err.matchId !== id || cleanMatchId || allowSteam) throw err;
          preloadErrors.set(id, err);
        }
      }
      if (!preloadedMetadata) throw preloadErrors.values().next().value;
    }

    if (preloadedMetadata && !detectedSteamId3 && !forceAutoDetect) {
      const saved = await loadAccounts();
      const players = Array.isArray(getMatchInfo(preloadedMetadata)?.players)
        ? getMatchInfo(preloadedMetadata).players
        : [];
      const matchingSaved = saved.filter((acc) =>
        players.some((p) => String(p.account_id) === String(acc.steamId3))
      );
      if (matchingSaved.length === 1) {
        detectedSteamId3 = matchingSaved[0].steamId3;
        detectedName = matchingSaved[0].name;
        detectionMethod = 'saved_account';
        await touchAccount(detectedSteamId3);
      }
    }

    if (preloadedMetadata && (!detectedSteamId3 || forceAutoDetect)) {
      const heroMap = await heroes();
      const players = getMatchInfo(preloadedMetadata)?.players || [];
      const visual = await cachedVisual('player:' + activeMatchId,
        ['game-clock-v2', getMatchInfo(preloadedMetadata)?.start_time, getMatchInfo(preloadedMetadata)?.match_pauses,
          players.map(p => [p.account_id, p.hero_id, p.death_details])],
        value => Boolean(value?.accountId && players.some(p => String(p.account_id) === String(value.accountId))),
        () => detectPlayerByKillBadge(ffmpegInputPath, preloadedMetadata, vodStartUtcS, {
          badgeCache, readClockSample,
          vodDurationS: video.durationS,
          heroMap,
          isRemote: isTwitch,
          vodId: twitchVodId,
          signal,
          onProgress: emit,
        }));
      if (visual) {
        detectedSteamId3 = visual.accountId;
        detectedName = visual.heroName ? `${visual.heroName} (авто)` : '';
        detectionMethod = 'visual_kill_badge';
        if (isTwitch && twitchChannelLogin) {
          await linkTwitchLoginToAccount(twitchChannelLogin, detectedSteamId3, twitchMeta?.channelName || '').catch(() => {});
        }
      } else if (!detectedSteamId3) {
        detectionMethod = 'api_only';
      }
    }
  }

  if (!detectedSteamId3) {
    if (lastHistoryError?.isRateLimit) {
      throw lastHistoryError;
    }
    const hint = vodStartUtcS == null
      ? 'В видео не найден timed_id3 UTC. Укажите Steam ID3 и Match ID вручную.'
      : 'Сохранённые аккаунты не совпали с этим VOD. Укажите Steam ID3 один раз (или введите Match ID для визуального автопоиска по бейджу убийства).';
    throw new Error(hint);
  }

  // Save/update manually entered Steam ID3 in accounts.json once we proceed
  if (detectionMethod === 'manual' && !backgroundRetry) {
    try {
      const existing = (await loadAccounts()).find((a) => a.steamId3 === detectedSteamId3);
      if (existing) {
        await touchAccount(detectedSteamId3);
      } else {
        await saveAccount({ steamId3: detectedSteamId3, name: detectedName || `Player ${detectedSteamId3}` });
      }
    } catch {
      // non-fatal
    }
  }

  // Determine which matches to analyze
  let matchIds = [];
  const ocrOnlyIds = new Set();
  const isNearKnownId = (cand, knownList) => {
    for (const k of knownList) {
      if (cand === k) return true;
      if (cand.length >= 7 && k.length >= 7 && (k.endsWith(cand.slice(-7)) || cand.endsWith(k.slice(-7)))) {
        return true;
      }
      if (cand.length === k.length) {
        let diff = 0;
        for (let j = 0; j < cand.length; j++) if (cand[j] !== k[j]) diff++;
        if (diff <= 2) return true;
      }
    }
    return false;
  };

  if (cleanMatchId) {
    matchIds = [cleanMatchId];
  } else {
    if (manualHistoryFailed) {
      if (!ocrMatchIds.length) throw lastHistoryError;
      warnings.push('История игрока недоступна. Проверены только распознанные на экране матчи.');
    } else if (matchedHistoryMatches.length === 0) {
      emit({ stage: 'history', percent: 25, message: `Загрузка истории матчей Steam ID3 ${detectedSteamId3}...` });
      if (vodStartUtcS == null) {
        throw new Error('В видео отсутствует метка времени timed_id3 UTC — укажите Match ID вручную.');
      }
      matchedHistoryMatches = await historyFor(detectedSteamId3, Boolean(forceRefetch));
    }
    matchIds = matchedHistoryMatches.map((m) => String(m.match_id ?? m.matchId)).filter(Boolean);
    // Merge any additional match IDs read straight from the bottom-right HUD ("МАТЧ: ...")
    // Skip near-duplicates (e.g. 1-digit OCR glare typo of an already-known match-history ID!)
    for (const ocr of ocrMatchIds) {
      if (ocr?.matchId && !isNearKnownId(ocr.matchId, matchIds)) {
        matchIds.push(ocr.matchId);
        ocrOnlyIds.add(ocr.matchId);
      }
    }
  }

  if (matchIds.length === 0) {
    throw new Error(
      `Матчи для Steam ID3 ${detectedSteamId3} в окне стрима не найдены (VOD UTC: ${vodStartUtc || 'неизвестно'}).`
    );
  }

  const totalMatches = matchIds.length;
  const matchWarnings = new Array(totalMatches);
  const metadataErrors = new Map();
  const pending = new Set();
  let missingAlignment = false;
  const makeResult = matches => ({
    sourceType, twitchMeta, usedCache,
    warning: [...warnings, ...matchWarnings.filter(Boolean)].join(' ') || null,
    videoPath: displayVideoPath,
    durationS: video.durationS,
    width: video.width,
    height: video.height,
    fps: video.fps,
    format: video.format,
    startOffsetS: video.startTimeS,
    vodStartUtc,
    detectedSteamId3,
    detectedName,
    detectionMethod,
    ocrMatchIds: ocrMatchIds.map(m => m.matchId),
    matches,
  });

  const reportMatches = ({ active, completed, total, retrying }) => {
    const labels = active.map(index => `№${index + 1} (${matchIds[index]})`);
    emit({
      stage: 'match',
      percent: 40 + Math.round(completed / total * 55),
      current: completed,
      total,
      message: retrying.length ? active.map((index, pos) =>
        (retrying.includes(index) ? 'Повторная проверка ' : 'Анализ ') + labels[pos]).join(' · ')
        : labels.length > 1 ? `Параллельный анализ матчей ${labels.join(' и ')}`
        : labels.length ? `Анализ матча ${labels[0]}`
        : completed === total ? 'Все матчи обработаны' : 'Подготовка следующего матча…',
    });
  };
  const analyzeMatch = async (mId, i, signal, attempt) => {
    throwIfAborted(signal);

    let metadata;
    if (cleanMatchId && mId === cleanMatchId && preloadedMetadata) {
      metadata = preloadedMetadata;
    } else if (!cleanMatchId && activeMatchId && mId === activeMatchId && preloadedMetadata) {
      metadata = preloadedMetadata;
    } else {
      try {
        if (preloadErrors.has(mId)) throw preloadErrors.get(mId);
        metadata = await loadMetadata(mId, signal, attempt);
      } catch (err) {
        const missing = err.code === 'MATCH_NOT_FOUND' && err.status === 404;
        if (err.matchId === mId && (!cleanMatchId || (queueMissing && missing)) &&
            (preloadErrors.has(mId) || matchRetryDelay(err, attempt) === null)) {
          metadataErrors.set(i, err);
          const reading = ocrMatchIds.find(m => m.matchId === mId);
          const reliable = !ocrOnlyIds.has(mId) || (reading?.exactCount >= 2 && reading.lastVodS - reading.firstVodS > 10);
          if (missing && reliable && /^[1-9]\d{0,15}$/.test(mId) && Number.isSafeInteger(Number(mId))) {
            pending.add(mId);
          }
          if (err.status !== 404 || reliable) {
            matchWarnings[i] = err.status === 404 ? err.message : `Матч #${mId} пропущен. ${err.message}`;
          }
          return null;
        }
        throw err;
      }
    }

    const info = getMatchInfo(metadata);
    const heroMap = await heroes();
    throwIfAborted(signal);
    const { player, kills } = extractKillsForPlayer(metadata, detectedSteamId3, heroMap);
    if (!player) return null;
    if (metadata.metadataSource === 'clickhouse') {
      matchWarnings[i] = `Матч #${mId} получен из ClickHouse. История пауз недоступна, синхронизация выполнена по видео.`;
    }

    const startTimeUtcS = Number(info.start_time || 0);
    const fromBatch = metadata.metadataSource === 'clickhouse';
    const timing = await cachedVisual(
      'timing:' + mId + ':' + detectedSteamId3,
      [fromBatch ? 'batch-clock-v3' : 'game-clock-v3', startTimeUtcS, info.duration_s, kills, player.death_details, info.match_pauses],
      result => result?.calibration?.calibrated &&
        (result.calibration.clockSamples >= 2 || result.calibration.onsetCalibrated) &&
        Number.isFinite(result.calibration.offsetS) &&
        Array.isArray(result.offsetTable) && result.offsetTable.length > 0 &&
        result.offsetTable.every(row => Number.isFinite(row?.offsetS) && Number.isFinite(row?.fromGameTimeS)) &&
        Array.isArray(result.killsWithOffsets) && (!fromBatch || result.killsWithOffsets.length === kills.length) &&
        result.killsWithOffsets.every(k =>
          Number.isFinite(k?.gameTimeS) && Number.isFinite(k?.resolvedOffsetS)),
      async () => {
        const options = { vodDurationS: video.durationS, isRemote: isTwitch, vodId: twitchVodId, signal, readClockSample };
        // The game clock freezes during a pause, while VOD time keeps moving.
        // Fit the base offset in elapsed time, preserving original game times for the UI.
        const apiPauses = matchPauseTable(info.match_pauses);
        const samples = [];
        const clock = kills.length && await measureGameClock(ffmpegInputPath, info, vodStartUtcS,
          apiPauses ?? matchPauseTable([]), options, samples);
        if (fromBatch && samples.length >= 2 && kills.length) {
          async function checkBadge(kill, offset) {
            const target = kill.gameTimeS + offset;
            if (target < 0 || target >= video.durationS) return null;
            const frames = await denseBadgeWindow(ffmpegInputPath, Math.max(0, target - 3),
              Math.min(video.durationS, target + 4), { ...options, badgeCache });
            const hits = wideHudOnsets(frames).filter(t => Math.abs(t - target) <= 2.5);
            const precise = hits.length === 1 && !kills.some(other =>
              other !== kill && Math.abs(other.gameTimeS - kill.gameTimeS) <= 5);
            return { ...kill, clockOffset: Math.round(offset * 10) / 10, precise,
              resolvedOffsetS: Math.round((precise ? hits[0] - kill.gameTimeS : offset) * 10) / 10 };
          }
          const located = await runWithConcurrency(kills, 2, async kill => {
            const offset = await locateClockEvent(ffmpegInputPath, kill.gameTimeS, samples, options);
            return offset == null ? null : checkBadge(kill, offset);
          });
          // A misread minute can remain consistent over several frames. Check
          // suspect or missing readings against nearby independent events.
          const anchors = located.filter(k => k?.precise);
          const recovered = await runWithConcurrency(kills, 2, async (kill, index) => {
            const current = located[index];
            if (current?.precise) return current;
            const candidates = [...anchors, ...samples.map(s => ({
              gameTimeS: s.gameTimeS, clockOffset: s.vodTimeS - s.gameTimeS,
            }))].sort((a, b) => Math.abs(a.gameTimeS - kill.gameTimeS) - Math.abs(b.gameTimeS - kill.gameTimeS));
            const tried = [];
            for (const candidate of candidates) {
              const offset = candidate.clockOffset;
              if (tried.some(t => Math.abs(t - offset) <= 2)) continue;
              if (current && Math.abs(current.clockOffset - offset) <= 2 &&
                  Math.abs(kill.gameTimeS - candidate.gameTimeS) > 5) return current;
              tried.push(offset);
              const retry = await checkBadge(kill, offset);
              if (retry?.precise) return retry;
              if (tried.length === 3) break;
            }
            return null;
          });
          const checked = await runWithConcurrency(kills, 2, async (kill, index) => {
            const offset = bracketClockEvent(recovered, kill.gameTimeS);
            const event = recovered[index];
            if (offset == null || (event && Math.abs(event.clockOffset - offset) <= 2)) return event;
            return checkBadge(kill, offset);
          });
          const confirmed = checked.filter(Boolean);
          if (confirmed.length) {
            const base = confirmed[0].clockOffset;
            const offsetTable = [{ fromGameTimeS: 0, offsetS: base, pauseDeltaS: 0 }];
            for (const event of confirmed) {
              const delta = event.clockOffset - offsetTable.at(-1).offsetS;
              if (Math.abs(delta) > 2) offsetTable.push({
                fromGameTimeS: event.gameTimeS, offsetS: event.clockOffset, pauseDeltaS: delta,
              });
            }
            const matchedKills = confirmed.filter(k => k.precise).length;
            return {
              calibration: { offsetS: base, calibrated: true, clockSamples: samples.length,
                onsetCalibrated: matchedKills === kills.length, confidence: confirmed.length / kills.length,
                matchedKills, method: 'batch_clock' },
              offsetTable, killsWithOffsets: confirmed,
            };
          }
        }
        const pauses = apiPauses && (clock?.table ?? apiPauses);
        const anchors = pauses ? kills.map(k => ({
          ...k, gameTimeS: k.gameTimeS + resolveOffsetFromTable(pauses, 0, k.gameTimeS),
        })) : kills;
        const rawStart = startTimeUtcS - vodStartUtcS;
        const badge = await calibrateMatchOffset(
          ffmpegInputPath, anchors, startTimeUtcS, vodStartUtcS,
          { ...options, badgeCache, clockOffsetS: clock?.base,
            searchRadiusS: clock || isTwitch ? 5 : 22, maxKills: isTwitch ? 3 : 5 }
        );
        // A weak flash must not override multiple independent clock readings.
        const calibration = clock && (!badge.onsetCalibrated || Math.abs(badge.offsetS - clock.base) > 3)
          ? { offsetS: clock.base, rawOffsetS: rawStart, deltaFromStartTimeS: clock.base - rawStart,
              calibrated: true, onsetCalibrated: false, method: 'game_clock',
              confidence: clock.count / clock.total, matchedKills: 0 }
          : badge;
        if (clock) calibration.clockSamples = clock.count;
        if (kills.length && !clock && !calibration.onsetCalibrated) {
          return { calibration, offsetTable: [], killsWithOffsets: [] };
        }
        const offsetTable = pauses
          ? pauses.map(p => ({ ...p, offsetS: p.offsetS + calibration.offsetS }))
          : await calibratePauseOffsetTable(ffmpegInputPath, player, calibration.offsetS, options);
        const killsWithOffsets = pauses
          ? kills.map(k => ({ ...k, resolvedOffsetS: resolveOffsetFromTable(offsetTable, calibration.offsetS, k.gameTimeS) }))
              .filter(k => k.gameTimeS + k.resolvedOffsetS >= 0 && k.gameTimeS + k.resolvedOffsetS < video.durationS)
          : await resolveKillsWithPauseTable(ffmpegInputPath, kills, offsetTable, calibration.offsetS, options);
        if (clock && calibration.onsetCalibrated) {
          // Reuse already decoded windows for individual isolated kills. The
          // first kill after a pause can differ from the match-wide median.
          for (const kill of killsWithOffsets) {
            const expected = kill.gameTimeS + kill.resolvedOffsetS;
            if (kills.some(k => k.gameTimeS !== kill.gameTimeS && Math.abs(k.gameTimeS - kill.gameTimeS) <= 5)) continue;
            const window = [...badgeCache.values()].find(w => w.start <= expected - 2.5 && w.end >= expected + 2.5);
            if (!window) continue;
            const hits = wideHudOnsets(await window.pending).filter(t => Math.abs(t - expected) <= 2.5);
            if (hits.length === 1) kill.resolvedOffsetS = Math.round((hits[0] - kill.gameTimeS) * 10) / 10;
          }
        }
        return { calibration, offsetTable, killsWithOffsets, clockReadings:samples };
      }
    );
    const { calibration, clockReadings } = timing;
    let { offsetTable, killsWithOffsets } = timing;
    // Keep visual measurements independent of Demo Query. New demo facts can
    // refine an old measurement without another Twitch download or FFmpeg run.
    const facts = !fromBatch && await cachedDemoFacts(mId);
    const demoSync = facts ? checkDemoSync(facts,offsetTable,clockReadings) : null;
    if (demoSync?.corrections.length) {
      const shifted = killsWithOffsets.map(k => ({...k, resolvedOffsetS:k.resolvedOffsetS +
        markerShift(offsetTable,demoSync.table,k.gameTimeS)}));
      if (shifted.every(k => k.gameTimeS+k.resolvedOffsetS >= 0 && k.gameTimeS+k.resolvedOffsetS < video.durationS)) {
        killsWithOffsets = shifted;
        offsetTable = demoSync.table;
      } else demoSync.corrections = [];
    }
    if (fromBatch && killsWithOffsets.length < kills.length) {
      matchWarnings[i] = `Матч #${mId} из ClickHouse. По видео удалось привязать ${killsWithOffsets.length} из ${kills.length} убийств.`;
    }
    if (kills.length && !calibration.onsetCalibrated && !calibration.clockSamples) {
      missingAlignment = true;
      matchWarnings[i] = `Матч #${mId} пропущен. Данные об убийствах получены, но по таймеру и значкам не удалось подтвердить время на видео.`;
      return null;
    }
    const clips = mergeKillsIntoClips(killsWithOffsets, {
      matchId: mId,
      offsetS: calibration.offsetS,
      offsetTable,
      videoPath: displayVideoPath,
      prePadS: Number(prePadS) || 6,
      postPadS: Number(postPadS) || 3,
      mergeGapS: Number(mergeGapS) || 9,
      vodDurationS: video.durationS,
    });

    const pauseSource = Array.isArray(info.match_pauses) ? 'match_pauses' : 'pause_aware_death_banner';
    const offsetMethod = calibration.clockSamples
      ? (calibration.onsetCalibrated ? 'game_clock_and_badges' : 'game_clock')
      : offsetTable.length > 1 ? pauseSource : calibration.method;
    return {
      matchId: Number(mId),
      metadataSource: metadata.metadataSource,
      saltStatus: metadata.saltStatus ?? null,
      heroId: player.hero_id ?? null,
      heroName: getHeroName(player.hero_id, heroMap),
      offsetS: offsetTable[0]?.offsetS ?? calibration.offsetS,
      clockReadings,
      demoCorrections: demoSync?.corrections,
      offsetTable,
      offsetCalibrated: isMatchOffsetCalibrated(calibration, offsetTable, pauseSource),
      onsetCalibrated: Boolean(calibration.onsetCalibrated),
      offsetMethod,
      offsetConfidence: calibration.confidence,
      matchedKills: calibration.matchedKills,
      startTimeUtc: startTimeUtcS ? new Date(startTimeUtcS * 1000).toISOString() : null,
      durationS: Number(info.duration_s || 0),
      kills: Number(player.kills ?? kills.length),
      deaths: Number(player.deaths ?? 0),
      assists: Number(player.assists ?? 0),
      roster: buildMatchRoster(metadata, detectedSteamId3, heroMap),
      clips,
    };
  };

  const matchesOut = await runAnalysisMatches(matchIds, {
    signal, allowSteam, onProgress: reportMatches, retryDelay: backgroundRetry ? undefined : matchRetryDelay,
    prepare: workerSignal => prepare(matchIds.filter(id =>
      !preloadErrors.has(id) && !(preloadedMetadata && id === (cleanMatchId || activeMatchId))), workerSignal),
  }, async (id, index, workerSignal, attempt) => {
    const match = await analyzeMatch(id, index, workerSignal, attempt);
    throwIfAborted(workerSignal);
    if (match) onMatch?.({ index, total: totalMatches, result: makeResult([match]) });
    return match;
  });

  if (matchesOut.length === 0 && !pending.size) {
    if (metadataErrors.size && !missingAlignment) {
      const failures = [...metadataErrors.values()];
      throw failures.find(e => e.status !== 404) ?? failures[0];
    }
    warnings.push(...matchWarnings.filter(Boolean));
    if (warnings.length > 0 && (!cleanMatchId || missingAlignment)) {
      const err = new Error(warnings.join(' '));
      err.code = missingAlignment ? 'SYNC_UNCONFIRMED' : 'NO_MATCHES';
      throw err;
    }
    const err = new Error(`Игрок ${detectedSteamId3} не найден в указанных матчах (${matchIds.join(', ')}).`);
    if (backgroundRetry) err.code = 'NO_MATCHES';
    throw err;
  }

  emit({
    stage: 'done',
    percent: 100,
    message: `Готово! Найдено матчей: ${matchesOut.length}, клипов: ${matchesOut.reduce((s, m) => s + m.clips.length, 0)}`,
  });

  return {
    ...makeResult(matchesOut),
    pendingMatchIds: [...new Set(matchIds.filter(id => pending.has(id)))],
    warningWithoutPending: [...warnings, ...matchWarnings.filter((message, index) =>
      message && !pending.has(matchIds[index]))].join(' ') || null,
  };
}

export function isMatchOffsetCalibrated(calibration, offsetTable, pauseSource = null) {
  if (Boolean(calibration?.calibrated)) return true;
  // Visually detected death-banner pauses confirm VOD alignment; raw API match_pauses alone do not.
  return pauseSource !== 'match_pauses' && Array.isArray(offsetTable) && offsetTable.length > 1;
}
export function matchPauseTable(records) {
  if (!Array.isArray(records)) return null;
  const completed = new Map();
  const seen = new Set();
  for (const row of records) {
    const time = row?.game_time_s, duration = row?.pause_duration_s;
    if (!Number.isFinite(time) || time < 0 || !Number.isFinite(duration) || duration <= 0) continue;
    // Deduplicate identical pause records while summing distinct consecutive pauses at the same game second.
    const key = `${time}:${duration}`;
    if (seen.has(key)) continue;
    seen.add(key);
    completed.set(time, (completed.get(time) || 0) + duration);
  }
  if (records.length && !completed.size) return null;
  const table = [{ fromGameTimeS: 0, offsetS: 0, pauseDeltaS: 0 }];
  for (const [fromGameTimeS, pauseDeltaS] of [...completed].sort((a, b) => a[0] - b[0])) {
    table.push({ fromGameTimeS, pauseDeltaS, offsetS: table.at(-1).offsetS + pauseDeltaS });
  }
  return table;
}

export async function calibratePauseOffsetTable(
  videoPath,
  player,
  baseOffsetS,
  { vodDurationS = Infinity, isRemote = false, vodId = null, signal = null } = {}
) {
  throwIfAborted(signal);
  const table = [{ fromGameTimeS: 0, offsetS: Math.round(baseOffsetS * 10) / 10, pauseDeltaS: 0 }];
  const rawDeaths = Array.isArray(player?.death_details) ? player.death_details : [];
  if (rawDeaths.length === 0) return table;

  const deaths = rawDeaths
    .map((d) => ({
      gameTimeS: Number(d.game_time_s),
      deathDurationS: Number(d.death_duration_s) || 12,
    }))
    .filter((d) => Number.isFinite(d.gameTimeS) && d.gameTimeS > 0 && (!isRemote || d.deathDurationS >= 8))
    .sort((a, b) => a.gameTimeS - b.gameTimeS);

  const stepS = isRemote ? 10 : 6;
  // Cap work per death. Longer pauses can be enabled without changing detection logic.
  const configuredLimit = Number(process.env.DEADLOCK_PAUSE_SEARCH_SECONDS);
  const maxDeltaS = Number.isFinite(configuredLimit) && configuredLimit > 0
    ? Math.max(stepS, Math.min(900, configuredLimit))
    : isRemote ? 150 : 240;
  const maxChecks = isRemote ? 10 : 20;
  let currentOffsetS = Math.round(baseOffsetS * 10) / 10;

  // Fast-path: check the LAST death first! If no pause shifted the end of the match, skip ALL intermediate checks!
  const inVodDeaths = deaths.filter((d) => {
    const sampleDelayS = Math.min(4, Math.max(2, d.deathDurationS / 3));
    const expectedVodS = currentOffsetS + d.gameTimeS + sampleDelayS;
    return expectedVodS >= 5 && (!Number.isFinite(vodDurationS) || expectedVodS <= vodDurationS - 5);
  });
  if (inVodDeaths.length >= 2) {
    const lastD = inVodDeaths[inVodDeaths.length - 1];
    const lastDelayS = Math.min(4, Math.max(2, lastD.deathDurationS / 3));
    const lastCheck = await sampleDeathBannerScore(videoPath, currentOffsetS + lastD.gameTimeS + lastDelayS, { isRemote, vodId, signal });
    if (!lastCheck.unreachable && lastCheck.hit) {
      return table;
    }
  }

  let checked = 0;
  let lastCheckedGt = -999;

  for (const d of inVodDeaths) {
    throwIfAborted(signal);
    if (checked >= maxChecks) break;
    // Skip closely clustered deaths already checked in same minute
    if (d.gameTimeS - lastCheckedGt < 45 && checked > 0) continue;

    const sampleDelayS = Math.min(4, Math.max(2, d.deathDurationS / 3));
    const sampleGt = d.gameTimeS + sampleDelayS;
    const expectedVodS = currentOffsetS + sampleGt;
    if (expectedVodS < 5 || (Number.isFinite(vodDurationS) && expectedVodS > vodDurationS - 5)) continue;

    checked++;
    lastCheckedGt = d.gameTimeS;
    const check = await sampleDeathBannerScore(videoPath, expectedVodS, { isRemote, vodId, signal });
    if (check.unreachable || check.hit) continue;

    // Pause detected! Sweep forward monotonically to find the respawn banner again.
    let foundDelta = null;
    for (let delta = stepS; delta <= maxDeltaS; delta += stepS) {
      throwIfAborted(signal);
      const probeT = currentOffsetS + delta + sampleGt;
      if (Number.isFinite(vodDurationS) && probeT > vodDurationS - 3) break;
      const s = await sampleDeathBannerScore(videoPath, probeT, { isRemote, vodId, signal });
      if (s.unreachable) break;
      if (s.hit) {
        foundDelta = delta;
        break;
      }
    }

    if (foundDelta != null) {
      // The preceding probe was negative. Decode just this interval once at 2 Hz.
      let hi = currentOffsetS + foundDelta + sampleGt;
      let lo = hi - stepS;
      const scan = await sampleDeathBannerScore(videoPath, lo, { isRemote, vodId, signal, scanS: stepS });
      const foundOnset = scan.hit && scan.firstHitS > lo;
      if (foundOnset) hi = scan.firstHitS;
      // Keep accurate seeks as a fallback for truncated or discontinuous streams.
      while (!foundOnset && hi - lo > 1.0) {
        throwIfAborted(signal);
        const mid = (lo + hi) / 2;
        const s = await sampleDeathBannerScore(videoPath, mid, { isRemote, vodId, signal });
        if (s.unreachable) { hi = NaN; break; }
        if (s.hit) {
          hi = mid;
        } else {
          lo = mid;
        }
      }
      if (!Number.isFinite(hi)) continue;
      const onsetVodS = hi;
      const newOffsetS = Math.round((onsetVodS - d.gameTimeS) * 10) / 10;
      const pauseDeltaS = Math.round((newOffsetS - currentOffsetS) * 10) / 10;
      if (pauseDeltaS >= 1.5) {
        table.push({
          fromGameTimeS: d.gameTimeS,
          offsetS: newOffsetS,
          pauseDeltaS,
        });
        currentOffsetS = newOffsetS;
      }
    }
  }

  return table;
}

async function resolveKillsWithPauseTable(videoPath, kills, offsetTable, baseOffsetS, { isRemote = false, vodId = null, vodDurationS = Infinity, signal = null } = {}) {
  throwIfAborted(signal);
  if (!Array.isArray(offsetTable) || offsetTable.length <= 1) {
    return kills
      .filter((k) => {
        const vodEventS = baseOffsetS + k.gameTimeS;
        return vodEventS >= 0 && (!Number.isFinite(vodDurationS) || vodDurationS <= 0 || vodEventS <= vodDurationS - 0.5);
      })
      .map((k) => ({ ...k, resolvedOffsetS: baseOffsetS }));
  }

  const resolved = await runWithConcurrency(kills, 2, async k => {
    throwIfAborted(signal);
    // Check if kill falls in a pause interval (between table[i-1] and table[i])
    let chosenOff = resolveOffsetFromTable(offsetTable, baseOffsetS, k.gameTimeS);
    const nextPauseIdx = offsetTable.findIndex((e) => e.fromGameTimeS > k.gameTimeS);
    if (nextPauseIdx > 0) {
      const prevOff = offsetTable[nextPauseIdx - 1].offsetS;
      const nextOff = offsetTable[nextPauseIdx].offsetS;
      if (nextOff - prevOff >= 2) {
        // Check crimson УБИЙСТВО badge at BOTH candidate offsets (works on local AND Twitch via L2 disk .ts cache!)
        const checkDur = isRemote ? 3 : 4;
        const [aFrames, bFrames] = await Promise.all([
          sampleCenterBadgeScores(videoPath, prevOff + k.gameTimeS - 0.5, checkDur, 2, { isRemote, vodId, signal }),
          sampleCenterBadgeScores(videoPath, nextOff + k.gameTimeS - 0.5, checkDur, 2, { isRemote, vodId, signal }),
        ]);
        const aMax = aFrames.length ? Math.max(...aFrames.map((f) => f.spike)) : 0;
        const bMax = bFrames.length ? Math.max(...bFrames.map((f) => f.spike)) : 0;
        chosenOff = bMax > aMax + 0.01 ? nextOff : prevOff;
      }
    }
    const vodEventS = chosenOff + k.gameTimeS;
    if (vodEventS >= 0 && (!Number.isFinite(vodDurationS) || vodDurationS <= 0 || vodEventS <= vodDurationS - 0.5)) {
      return { ...k, resolvedOffsetS: chosenOff };
    }
    return null;
  });
  return resolved.filter(Boolean);
}

export async function switchMatchPlayer({
  videoPath,
  matchId,
  steamId3,
  offsetS,
  offsetTable = null,
  prePadS = 6,
  postPadS = 3,
  mergeGapS = 9,
  linkTwitchLogin = false,
}) {
  const cleanMatchId = String(matchId ?? '').replace(/\D+/g, '').trim();
  if (!cleanMatchId) throw new Error('Некорректный Match ID');
  const cleanSteamId3 = normalizeSteamId3(steamId3);

  const heroMap = await getHeroMap().catch(() => ({}));
  // Reads permanent local cache first — zero API hits!
  const metadata = await createMatchLoader({ reusePartial: true }).load(cleanMatchId);
  const info = getMatchInfo(metadata);
  const { player, kills } = extractKillsForPlayer(metadata, cleanSteamId3, heroMap);
  if (!player) {
    throw new Error(`Игрок ${cleanSteamId3} не найден в матче #${cleanMatchId}.`);
  }

  const isTwitch = isTwitchVodUrl(videoPath);
  let displayVideoPath = videoPath;
  let vodDurationS = Infinity;
  let twitchLogin = '';

  if (isTwitch) {
    const vod = await resolveTwitchVod(videoPath).catch(() => null);
    if (vod) {
      displayVideoPath = vod.canonicalUrl;
      vodDurationS = vod.durationS || Infinity;
      twitchLogin = (vod.twitchMeta?.channelLogin || '').toLowerCase();
      if (linkTwitchLogin && twitchLogin) {
        await linkTwitchLoginToAccount(twitchLogin, cleanSteamId3, vod.twitchMeta?.channelName || '').catch(() => {});
      }
    }
  } else {
    const pv = await probeVideo(videoPath);
    if (pv?.durationS) vodDurationS = pv.durationS;
    if (pv?.path) displayVideoPath = pv.path;
  }

  const startTimeUtcS = Number(info.start_time || 0);
  const effectiveOffsetS = Number.isFinite(Number(offsetS)) ? Number(offsetS) : 0;
  const pauses = Array.isArray(offsetTable)
    ? offsetTable.filter((p) => Number.isFinite(p?.fromGameTimeS) && Number.isFinite(p.offsetS))
      .sort((a, b) => a.fromGameTimeS - b.fromGameTimeS)
    : [];

  const inVodKills = kills.filter((k) => {
    const vodEventS = resolveOffsetFromTable(pauses, effectiveOffsetS, k.gameTimeS) + k.gameTimeS;
    return vodEventS >= 0 && (!Number.isFinite(vodDurationS) || vodDurationS <= 0 || vodEventS <= vodDurationS - 0.5);
  });

  const clips = mergeKillsIntoClips(inVodKills, {
    matchId: cleanMatchId,
    offsetS: effectiveOffsetS,
    offsetTable: pauses,
    videoPath: displayVideoPath,
    prePadS: Number(prePadS) || 6,
    postPadS: Number(postPadS) || 3,
    mergeGapS: Number(mergeGapS) || 9,
    vodDurationS,
  });

  return {
    match: {
      matchId: Number(cleanMatchId),
      metadataSource: metadata.metadataSource,
      saltStatus: metadata.saltStatus ?? null,
      heroId: player.hero_id ?? null,
      heroName: getHeroName(player.hero_id, heroMap),
      offsetS: effectiveOffsetS,
      offsetTable: pauses,
      onsetCalibrated: false,
      offsetCalibrated: true,
      offsetMethod: 'manual_switch',
      startTimeUtc: startTimeUtcS ? new Date(startTimeUtcS * 1000).toISOString() : null,
      durationS: Number(info.duration_s || 0),
      kills: Number(player.kills ?? kills.length),
      deaths: Number(player.deaths ?? 0),
      assists: Number(player.assists ?? 0),
      roster: buildMatchRoster(metadata, cleanSteamId3, heroMap),
      clips,
    },
    detectedSteamId3: cleanSteamId3,
    twitchLinked: Boolean(linkTwitchLogin && twitchLogin),
  };
}
