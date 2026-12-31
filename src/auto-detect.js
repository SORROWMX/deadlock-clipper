import fs from 'node:fs';
import { visualCache, markSampleFailed } from './visual-cache.js';
import { BADGE_PROFILE, scoreRgbFrame } from './hud-score.js';
import { FFMPEG_PATH, runRawStdout, probeVideo, createAbortError, throwIfAborted } from './ffprobe.js';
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
  fetchMatchMetadata,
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

const BADGE_W = 32;
const BADGE_H = 32;
const FRAME_BYTES = BADGE_W * BADGE_H * 3;
const DEFAULT_PRE_MATCH_ESTIMATE_S = 55;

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
    rawBuf = await runRawStdout(FFMPEG_PATH, args, { signal, timeoutMs: useReconnect ? 20_000 : 10_000 });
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
    '-vf', `fps=${safeFps},${hudCrop(0.12, 0.19, 0.20)},scale=${BADGE_W}:${BADGE_H}:flags=area`,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    'pipe:1',
  ];

  let rawBuf;
  try {
    rawBuf = await runRawStdout(FFMPEG_PATH, args, { signal, timeoutMs: useReconnect ? 30_000 : 12_000 });
  } catch (err) {
    if (signal?.aborted || err.code === 'JOB_CANCELLED') throw createAbortError();
    console.warn('[HUD] FFmpeg sample failed', err.code || err.signal);
    rawBuf = Buffer.alloc(0);
  } finally {
    if (segSlice) await segSlice.cleanup();
  }

  const frameCount = rawBuf.length / FRAME_BYTES;
  if (!Number.isInteger(frameCount) || !frameCount) markSampleFailed();
  if (!Number.isInteger(frameCount)) return [];
  const frames = [];
  for (let i = 0; i < frameCount; i++) {
    const metrics = scoreRgbFrame(rawBuf, i * FRAME_BYTES, BADGE_W * BADGE_H, BADGE_PROFILE);
    frames.push({
      t: Math.round((safeStart + i / safeFps) * 100) / 100,
      idx: i,
      ...metrics,
    });
  }

  // Subtract local median baseline so warm map lighting doesn't cause false positives
  const base = median(frames.map((f) => f.score));
  for (const f of frames) {
    f.baseline = base;
    f.spike = Math.max(0, f.score - base);
  }
  return frames;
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
    preMatchEstimateS = DEFAULT_PRE_MATCH_ESTIMATE_S,
    searchRadiusS = 22,
    maxKills = 5,
    isRemote = false,
    vodId = null,
    signal = null,
  } = {}
) {
  throwIfAborted(signal);
  const hasUtc = Number.isFinite(vodStartUtcS) && vodStartUtcS > 0
    && Number.isFinite(matchStartUtcS) && matchStartUtcS > 0;

  const rawOffsetS = hasUtc ? matchStartUtcS - vodStartUtcS : 0;
  const estimatedOffsetS = Math.round((rawOffsetS + preMatchEstimateS) * 10) / 10;

  const estimate = {
    offsetS: estimatedOffsetS,
    rawOffsetS,
    deltaFromStartTimeS: preMatchEstimateS,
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
    searchRadiusS = Math.max(searchRadiusS, DEFAULT_PRE_MATCH_ESTIMATE_S + 3);
  }

  const validKills = kills.filter((k) => {
    const approx = estimatedOffsetS + k.gameTimeS;
    const margin = hasUtc ? 0 : searchRadiusS;
    return approx + margin >= 5 && (!Number.isFinite(vodDurationS) || approx - margin <= vodDurationS - 5);
  });

  if (!validKills.length) return estimate;

  const sampledKills = pickWellSpacedKills(validKills, maxKills);

  // Coarse sweep: ±searchRadiusS around estimatedOffsetS at 1 fps
  const coarseConcurrency = 4;
  const coarseWindows = await runWithConcurrency(sampledKills, coarseConcurrency, async (k) => {
    const expectedVodS = estimatedOffsetS + k.gameTimeS;
    const winStart = Math.max(0, expectedVodS - searchRadiusS);
    const maxLen = Number.isFinite(vodDurationS)
      ? Math.max(1, vodDurationS - winStart)
      : searchRadiusS * 2 + 4;
    const winDur = Math.min(searchRadiusS * 2 + 4, maxLen);
    const frames = await sampleCenterBadgeScores(videoPath, winStart, winDur, 1, { isRemote, vodId, signal });
    return { kill: k, expectedVodS, frames };
  });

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
  if (!bestCoarse || ((!hasUtc || nonEmptyWindows.length >= 3) && bestCoarse.hits < 2) || bestCoarse.avgSpike < 0.025) {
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
  const fineKills = pickWellSpacedKills(sampledKills, isRemote ? 3 : 5);
  const coarseOffsetS = estimatedOffsetS + bestCoarse.shiftS;
  const fineFps = 10;
  const finePrePadS = 1.5;
  const finePostPadS = 4;
  const fineLen = finePrePadS + finePostPadS;
  const fineWindows = await runWithConcurrency(fineKills, coarseConcurrency, async (k) => {
    const expectedVodS = coarseOffsetS + k.gameTimeS;
    const winStart = Math.max(0, expectedVodS - finePrePadS);
    const maxLen = Number.isFinite(vodDurationS)
      ? Math.max(1, vodDurationS - winStart)
      : fineLen;
    const frames = await sampleCenterBadgeScores(videoPath, winStart, Math.min(fineLen, maxLen), fineFps, { isRemote, vodId, signal });
    return { kill: k, expectedVodS, frames };
  });

  const nonEmptyFine = fineWindows.filter((w) => w.frames.length >= 6);
  let bestFineShift = 0;
  let bestFineAvg = bestCoarse.avgSpike;
  let bestFineHits = bestCoarse.hits;
  let onsetCalibrated = false;

  if (nonEmptyFine.length > 0) {
    const onsetDeltas = [];
    let firstAnchorS = -Infinity;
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
      if (!hasUtc && onsetDeltas.length && w.expectedVodS - firstAnchorS < 5) continue;
      if (!onsetDeltas.length) firstAnchorS = w.expectedVodS;
      onsetDeltas.push(frames[onsetIdx].t - w.expectedVodS);
      spikeSum += spike;
    }

    if (onsetDeltas.length >= (hasUtc ? Math.min(2, sampledKills.length) : 2)) {
      bestFineShift = median(onsetDeltas);
      if (!hasUtc && onsetDeltas.filter(d => Math.abs(d - bestFineShift) <= 1).length < 2) return estimate;
      bestFineAvg = Math.max(spikeSum / onsetDeltas.length, bestCoarse.avgSpike);
      bestFineHits = Math.max(onsetDeltas.length, bestCoarse.hits);
      onsetCalibrated = true;
    }
  }

  if (!hasUtc && !onsetCalibrated) return estimate;
  const isOnset = Boolean(onsetCalibrated);
  const finalOffsetS = Math.round((coarseOffsetS + bestFineShift) * 10) / 10;
  return {
    offsetS: finalOffsetS,
    rawOffsetS,
    deltaFromStartTimeS: Math.round((finalOffsetS - rawOffsetS) * 10) / 10,
    calibrated: true,
    onsetCalibrated: isOnset,
    method: isOnset ? 'kill_badge_onset' : 'kill_badge_calibrated',
    confidence: Math.round(Math.min(1, bestFineAvg / 0.14) * 100) / 100,
    matchedKills: bestFineHits,
    totalCheckedKills: nonEmptyWindows.length,
  };
}

export async function detectPlayerByKillBadge(
  videoPath,
  metadata,
  vodStartUtcS,
  { vodDurationS = Infinity, heroMap = null, isRemote = false, vodId = null, signal = null, onProgress } = {}
) {
  throwIfAborted(signal);
  const info = getMatchInfo(metadata);
  const startTimeUtcS = Number(info.start_time || 0);
  if (!vodStartUtcS || !startTimeUtcS) {
    return null;
  }

  const estimatedOffsetS = startTimeUtcS - vodStartUtcS + DEFAULT_PRE_MATCH_ESTIMATE_S;

  // -------------------------------------------------------------------------
  // PHASE 1: DEATH SCREEN ("До возрождения:") — near-zero false positives!
  // Respawn banner persists 10–60 full seconds; only 1 frame needed per death.
  // -------------------------------------------------------------------------
  const deathPlayers = extractAllPlayerDeaths(metadata, heroMap)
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

      if (isRemote) {
        for (let ki = 0; ki < uniquePick.length; ki++) {
          if (aborted) break;
          const k = uniquePick[ki];
          const expectedVodS = estimatedOffsetS + k.gameTimeS;
          const winStart = Math.max(0, expectedVodS - radiusBefore);
          const maxLen = Number.isFinite(vodDurationS) ? Math.max(1, vodDurationS - winStart) : winDuration;
          const frames = await sampleCenterBadgeScores(videoPath, winStart, Math.min(winDuration, maxLen), 1, { isRemote, vodId, signal });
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
          const frames = await sampleCenterBadgeScores(videoPath, winStart, Math.min(winDuration, maxLen), 1, { isRemote, vodId, signal });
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
  forceRefetch = false,
  allowSteam = false,
  useHudOcr = true,
  signal = null,
  onProgress,
}) {
  throwIfAborted(signal);
  const emit = (payload) => {
    if (signal?.aborted) return;
    if (typeof onProgress === 'function') onProgress(payload);
  };

  const isTwitch = isTwitchVodUrl(videoPath);
  let video;
  let ffmpegInputPath;
  let displayVideoPath;
  let sourceType = 'local';
  let twitchMeta = null;

  if (isTwitch) {
    emit({ stage: 'probe', percent: 5, message: 'Получение метаданных и HLS-потока Twitch VOD...' });
    video = await resolveTwitchVod(videoPath, { signal });
    ffmpegInputPath = video.hlsUrl;
    displayVideoPath = video.canonicalUrl;
    sourceType = 'twitch';
    twitchMeta = video.twitchMeta;
  } else {
    emit({ stage: 'probe', percent: 5, message: 'Чтение метаданных видео и timed_id3...' });
    video = await probeVideo(videoPath, { signal });
    ffmpegInputPath = video.path;
    displayVideoPath = video.path;
  }

  const heroMap = await getHeroMap({ signal });
  throwIfAborted(signal);

  const vodStartUtcS = video.vodStartUtcS;
  const vodStartUtc = vodStartUtcS != null ? video.creationTimeIso : null;

  const cleanSteamId3 = steamId3 && String(steamId3).trim()
    ? normalizeSteamId3(steamId3)
    : '';
  const cleanMatchId = String(matchId ?? '').replace(/\D+/g, '').trim();

  let detectedSteamId3 = '';
  let detectedName = '';
  let detectionMethod = 'api_only';
  let matchedHistoryMatches = [];
  let preloadedMetadata = null;
  let usedCache = false;
  const warnings = [];
  if (!isTwitch && vodStartUtcS == null && video.creationTimeIso) {
    warnings.push('Дата создания файла не подтверждает начало трансляции. Проверьте синхронизацию клипов.');
  }
  let lastHistoryError = null;
  let manualHistoryFailed = false;
  let ocrMatchIds = [];
  const cachedVisual = visualCache(video, {
    refresh: forceAutoDetect || forceRefetch, signal, onHit: () => { usedCache = true; },
  });
  const histories = new Map();
  let stopDiscovery = false;
  function historyFor(id, refresh = false) {
    throwIfAborted(signal);
    const key = String(id) + ':' + refresh;
    if (!histories.has(key)) {
      const request = fetchMatchHistoryInfo(id, { forceRefetch: refresh, signal }).then(hist => {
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
    const saved = await loadAccounts();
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
        preloadedMetadata = await fetchMatchMetadata(cleanMatchId, { allowSteam: Boolean(allowSteam), signal });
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
  const activeMatchId = cleanMatchId || (!detectedSteamId3 && ocrMatchIds.length > 0 ? ocrMatchIds[0].matchId : '');
  if ((!detectedSteamId3 || forceAutoDetect) && activeMatchId) {
    if (!preloadedMetadata) {
      emit({ stage: 'fetch_match', percent: 22, message: `Загрузка метаданных матча ${activeMatchId}...` });
      try {
        preloadedMetadata = await fetchMatchMetadata(activeMatchId, { allowSteam: Boolean(allowSteam), signal });
      } catch (err) {
        throwIfAborted(signal);
        if (cleanMatchId) throw err;
        preloadedMetadata = null;
      }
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
      const players = getMatchInfo(preloadedMetadata)?.players || [];
      const visual = await cachedVisual('player:' + activeMatchId,
        [getMatchInfo(preloadedMetadata)?.start_time, players.map(p => [p.account_id, p.hero_id, p.death_details])],
        value => Boolean(value?.accountId && players.some(p => String(p.account_id) === String(value.accountId))),
        () => detectPlayerByKillBadge(ffmpegInputPath, preloadedMetadata, vodStartUtcS, {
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
  if (detectionMethod === 'manual') {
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

  const matchesOut = [];
  const totalMatches = matchIds.length;
  let nextMetadata;
  const loadMetadata = id => fetchMatchMetadata(id, { allowSteam: Boolean(allowSteam), signal });

  for (let i = 0; i < totalMatches; i++) {
    throwIfAborted(signal);
    const mId = matchIds[i];
    const basePct = 40 + Math.round((i / totalMatches) * 55);
    emit({
      stage: 'match',
      percent: basePct,
      current: i + 1,
      total: totalMatches,
      message: `Анализ матча ${mId} (${i + 1}/${totalMatches})...`,
    });

    let metadata;
    if (cleanMatchId && mId === cleanMatchId && preloadedMetadata) {
      metadata = preloadedMetadata;
    } else if (!cleanMatchId && activeMatchId && mId === activeMatchId && preloadedMetadata) {
      metadata = preloadedMetadata;
    } else {
      try {
        if (nextMetadata?.id === mId) {
          const pending = nextMetadata;
          nextMetadata = null;
          const result = await pending.promise;
          if (result.error) throw result.error;
          metadata = result.metadata;
        } else {
          metadata = await loadMetadata(mId);
        }
      } catch (err) {
        if (err?.code === 'NOT_IN_S3' && !cleanMatchId) {
          // Only warn for confirmed match-history IDs; silently drop OCR glare guesses not in S3
          if (!ocrOnlyIds.has(mId)) {
            warnings.push(`Матч #${mId} пропущен: ещё не проиндексирован в кэше S3.`);
          }
          continue;
        }
        throw err;
      }
    }

    const info = getMatchInfo(metadata);
    const { player, kills } = extractKillsForPlayer(metadata, detectedSteamId3, heroMap);
    if (!player) {
      continue;
    }

    // Only overlap the next S3 read with this match's visual work. Paid
    // Steam requests must wait until the corresponding match is reached.
    const nextId = matchIds[i + 1];
    if (!allowSteam && nextId && !(nextId === activeMatchId && preloadedMetadata)) {
      nextMetadata = {
        id: nextId,
        promise: loadMetadata(nextId).then(metadata => ({ metadata }), error => ({ error })),
      };
    }

    const startTimeUtcS = Number(info.start_time || 0);
    const timing = await cachedVisual(
      'timing:' + mId + ':' + detectedSteamId3,
      [startTimeUtcS, kills, player.death_details],
      result => result?.calibration?.calibrated && Number.isFinite(result.calibration.offsetS) &&
        Array.isArray(result.offsetTable) && result.offsetTable.length > 0 &&
        result.offsetTable.every(row => Number.isFinite(row?.offsetS) && Number.isFinite(row?.fromGameTimeS)) &&
        Array.isArray(result.killsWithOffsets) && result.killsWithOffsets.every(k =>
          Number.isFinite(k?.gameTimeS) && Number.isFinite(k?.resolvedOffsetS)),
      async () => {
        const options = { vodDurationS: video.durationS, isRemote: isTwitch, vodId: twitchVodId, signal };
        const calibration = await calibrateMatchOffset(
          ffmpegInputPath, kills, startTimeUtcS, vodStartUtcS,
          { ...options, preMatchEstimateS: DEFAULT_PRE_MATCH_ESTIMATE_S,
            searchRadiusS: isTwitch ? 5 : 22, maxKills: isTwitch ? 3 : 5 }
        );
        const offsetTable = await calibratePauseOffsetTable(ffmpegInputPath, player, calibration.offsetS, options);
        const killsWithOffsets = await resolveKillsWithPauseTable(
          ffmpegInputPath, kills, offsetTable, calibration.offsetS, options
        );
        return { calibration, offsetTable, killsWithOffsets };
      }
    );
    const { calibration, offsetTable, killsWithOffsets } = timing;
    if (!calibration.calibrated) {
      warnings.push(`Матч #${mId}: визуальная синхронизация не подтверждена. Начальное смещение ${calibration.offsetS} с, проверьте таймкоды.`);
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

    matchesOut.push({
      matchId: Number(mId),
      heroId: player.hero_id ?? null,
      heroName: getHeroName(player.hero_id, heroMap),
      offsetS: calibration.offsetS,
      offsetTable,
      offsetCalibrated: calibration.calibrated || offsetTable.length > 1,
      onsetCalibrated: Boolean(calibration.onsetCalibrated),
      offsetMethod: offsetTable.length > 1 ? 'pause_aware_death_banner' : calibration.method,
      offsetConfidence: calibration.confidence,
      matchedKills: calibration.matchedKills,
      startTimeUtc: startTimeUtcS ? new Date(startTimeUtcS * 1000).toISOString() : null,
      durationS: Number(info.duration_s || 0),
      kills: Number(player.kills ?? kills.length),
      deaths: Number(player.deaths ?? 0),
      assists: Number(player.assists ?? 0),
      roster: buildMatchRoster(metadata, detectedSteamId3, heroMap),
      clips,
    });
  }

  if (matchesOut.length === 0) {
    if (warnings.length > 0 && !cleanMatchId) {
      const err = new Error(warnings.join(' '));
      err.code = 'NOT_IN_S3';
      throw err;
    }
    throw new Error(`Игрок ${detectedSteamId3} не найден в указанных матчах (${matchIds.join(', ')}).`);
  }

  emit({
    stage: 'done',
    percent: 100,
    message: `Готово! Найдено матчей: ${matchesOut.length}, клипов: ${matchesOut.reduce((s, m) => s + m.clips.length, 0)}`,
  });

  return {
    sourceType,
    twitchMeta,
    usedCache,
    warning: warnings.length ? warnings.join(' ') : null,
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
    ocrMatchIds: ocrMatchIds.map((m) => m.matchId),
    matches: matchesOut,
  };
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

  const resolved = [];
  for (const k of kills) {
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
      resolved.push({ ...k, resolvedOffsetS: chosenOff });
    }
  }
  return resolved;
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
  const metadata = await fetchMatchMetadata(cleanMatchId, { allowSteam: false });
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
