/**
 * Read-only real-data sync & detector verification script for Deadlock Clipper.
 * Never writes to D:\deadlock-clipper\data\ or D:\CapCut Drafts or port 3847.
 * All temporary slices/outputs stay inside os.tmpdir() and are cleaned in finally.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FFMPEG_PATH, FFPROBE_PATH } from '../src/ffprobe.js';
import { getMatchInfo, extractKillsForPlayer, resolveOffsetFromTable } from '../src/deadlock-api.js';
import { matchPauseTable, alignHudOnsets, switchMatchPlayer } from '../src/auto-detect.js';
import { clipHudOnsets, scoreKillHud } from '../src/hud-score.js';
import { alignClipMarkers } from '../src/capcut-export.js';

const execFileP = promisify(execFile);
const CACHE_DIR = path.resolve(import.meta.dirname, '..', 'data', 'cache');
const SEG_DIR = path.join(CACHE_DIR, 'segments', '2970488802');
const ACCOUNT_ID = '1890365901';
const TWITCH_VOD_START_UTC_S = 1798398916;
const MATCH_IDS = ['161831593', '161854078', '161874466', '161901771'];
const BASE_PRE_MATCH_S = 57.5;

async function readSegmentStreamOffset(tsPath) {
  try {
    const { stdout } = await execFileP(FFPROBE_PATH, [
      '-v', 'quiet',
      '-select_streams', '2',
      '-read_intervals', '%+2',
      '-show_entries', 'packet_tags=segmentmetadata',
      '-print_format', 'json',
      tsPath,
    ], { windowsHide: true, timeout: 8000 });
    const parsed = JSON.parse(stdout || '{}');
    for (const pkt of (parsed.packets || [])) {
      const raw = pkt?.tags?.segmentmetadata;
      if (raw) {
        const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (Number.isFinite(Number(meta?.stream_offset))) {
          return Number(meta.stream_offset);
        }
      }
    }
  } catch {
    // fallback to index * 10
  }
  return null;
}

async function decodeCenter64x32(tsPath, fps = 10) {
  const vf = `fps=${fps},crop='min(iw,ih*16/9*0.24)':ih*0.19:(iw-ow)/2:ih*0.20,scale=64:32:flags=area`;
  const { stdout } = await execFileP(FFMPEG_PATH, [
    '-hide_banner', '-loglevel', 'error',
    '-i', tsPath,
    '-vf', vf,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    'pipe:1',
  ], { windowsHide: true, timeout: 15000, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

async function decodeDense32x32(tsPath, fps = 10, startS = 0) {
  const vf = `fps=${fps},crop=iw*0.12:ih*0.19:iw*0.44:ih*0.20,scale=32:32:flags=area`;
  const { stdout } = await execFileP(FFMPEG_PATH, [
    '-hide_banner', '-loglevel', 'error',
    '-i', tsPath,
    '-vf', vf,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    'pipe:1',
  ], { windowsHide: true, timeout: 15000, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
  const stride = 32 * 32 * 3;
  const dense = [];
  for (let i = 0; i + stride <= stdout.length; i += stride) {
    dense.push({ t: Math.round((startS + (i / stride) / fps) * 100) / 100, ...scoreKillHud(stdout, i) });
  }
  return dense;
}

async function main() {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dlclip-sync-real-'));
  try {
    if (!fs.existsSync(SEG_DIR)) {
      console.log('SKIP: segment cache not found at', SEG_DIR);
      return;
    }

    const segFiles = (await fsp.readdir(SEG_DIR)).filter((f) => f.endsWith('.ts'));
    const segSet = new Set(segFiles.map((f) => Number(f.slice(0, -3))));
    const segOffsets = new Map();

    // Load all cached matches read-only
    const allKillVodTimes = [];
    const matchResults = [];

    for (const mid of MATCH_IDS) {
      const metaPath = path.join(CACHE_DIR, `match_${mid}.json`);
      if (!fs.existsSync(metaPath)) continue;
      const metadata = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
      const info = getMatchInfo(metadata);
      const pauses = matchPauseTable(info.match_pauses);
      const baseEstOff = Number(info.start_time) - TWITCH_VOD_START_UTC_S + BASE_PRE_MATCH_S;
      const { kills } = extractKillsForPlayer(metadata, ACCOUNT_ID);

      for (const k of kills) {
        const estT = baseEstOff + resolveOffsetFromTable(pauses, 0, k.gameTimeS) + k.gameTimeS;
        allKillVodTimes.push({ mid, gameClock: k.gameClock, estT });
      }

      const killRows = [];
      const denseWindows = [];

      for (const k of kills) {
        const pauseShift = resolveOffsetFromTable(pauses, 0, k.gameTimeS);
        const estT = baseEstOff + pauseShift + k.gameTimeS;
        const segIdx = Math.floor(estT / 10);
        const segCandidates = [segIdx - 1, segIdx, segIdx + 1].filter((idx) => segSet.has(idx));
        if (!segCandidates.includes(segIdx)) continue;

        const segStartList = [];
        for (const idx of segCandidates) {
          if (!segOffsets.has(idx)) {
            const probed = await readSegmentStreamOffset(path.join(SEG_DIR, `${idx}.ts`));
            segOffsets.set(idx, probed ?? idx * 10);
          }
          segStartList.push({ idx, startS: segOffsets.get(idx) });
        }

        // Only decode the exact covering segment (plus neighbor if kill is within 2.5s of edge)
        const primary = segStartList.find((s) => s.idx === segIdx);
        const relInside = estT - primary.startS;
        const toDecode = [primary];
        if (relInside < 2.5) {
          const prev = segStartList.find((s) => s.idx === segIdx - 1);
          if (prev) toDecode.unshift(prev);
        }
        if (relInside > 7.5) {
          const next = segStartList.find((s) => s.idx === segIdx + 1);
          if (next) toDecode.push(next);
        }

        const onsets = [];
        const denseAll = [];
        for (const s of toDecode) {
          const tsPath = path.join(SEG_DIR, `${s.idx}.ts`);
          const buf = await decodeCenter64x32(tsPath, 10);
          const found = clipHudOnsets(buf, 10, s.startS);
          onsets.push(...found);
          if (s.idx === segIdx) {
            const d = await decodeDense32x32(tsPath, 10, s.startS);
            denseAll.push(...d);
          }
        }
        onsets.sort((a, b) => a - b);

        // Pick closest onset within [-2.5, +4.0]s of estimated kill time
        const nearby = onsets.filter((t) => t >= estT - 2.5 && t <= estT + 4.0);
        const aligned = alignClipMarkers([{ _relS: estT }], onsets, estT + 15);
        if (denseAll.length > 0) {
          denseWindows.push({ expectedVodS: estT, dense: denseAll });
        }
        killRows.push({
          gameClock: k.gameClock,
          gameTimeS: k.gameTimeS,
          estVodS: Math.round(estT * 10) / 10,
          segIdx,
          nearbyOnsets: nearby.map((t) => Math.round(t * 100) / 100),
          snapped: aligned[0]._snapped,
          snappedVodS: Math.round(aligned[0]._relS * 100) / 100,
          deltaS: aligned[0]._snapped ? Math.round((aligned[0]._relS - estT) * 100) / 100 : null,
        });
      }

      const hudAlign = alignHudOnsets(denseWindows, baseEstOff, 5);
      const deltas = killRows.filter((r) => r.snapped).map((r) => r.deltaS);
      const medDelta = deltas.length
        ? [...deltas].sort((a, b) => a - b)[Math.floor(deltas.length / 2)]
        : null;
      const outliers = killRows.filter((r) => r.snapped && medDelta != null && Math.abs(r.deltaS - medDelta) > 0.35);

      matchResults.push({
        mid,
        baseEstOff: Math.round(baseEstOff * 10) / 10,
        pausesCount: pauses ? pauses.length - 1 : 0,
        checked: killRows.length,
        snapped: deltas.length,
        missed: killRows.length - deltas.length,
        medDelta,
        outliers: outliers.length,
        hudAlign,
        rows: killRows,
      });
    }

    // False positive check: cached segments strictly >= 30s away from ALL known kills
    // Also probe exact stream_offset of segments to debug the 64x32 clipHudOnsets miss rate!
    const allSegMeta = [];
    for (const idx of [...segSet].sort((a, b) => a - b)) {
      const startS = segOffsets.get(idx) ?? (await readSegmentStreamOffset(path.join(SEG_DIR, `${idx}.ts`))) ?? idx * 10;
      segOffsets.set(idx, startS);
      allSegMeta.push({ idx, startS, midT: startS + 5 });
    }
    const nonKillSegs = allSegMeta
      .filter((s) => allKillVodTimes.every((k) => Math.abs(k.estT - s.midT) >= 15))
      .slice(0, 8);

    const fpResults = [];
    for (const s of nonKillSegs) {
      const tsPath = path.join(SEG_DIR, `${s.idx}.ts`);
      const buf = await decodeCenter64x32(tsPath, 10);
      const onsets = clipHudOnsets(buf, 10, s.startS);
      fpResults.push({ idx: s.idx, startS: s.startS, falseOnsets: onsets.length, onsets: onsets.map((t) => Math.round(t * 10) / 10) });
    }

    // Diagnostic: why did 64x32 clipHudOnsets miss on 161874466 / 161854078? Compare peak (emblem, reward) vs alignHudOnsets!
    const diagSamples = [];
    for (const pair of [
      { mid: '161854078', segIdx: 317, clock: '02:47', estVodS: 3173.5 },
      { mid: '161854078', segIdx: 419, clock: '19:49', estVodS: 4195.5 },
      { mid: '161874466', segIdx: 649, clock: '18:46', estVodS: 6497.5 },
      { mid: '161874466', segIdx: 667, clock: '21:44', estVodS: 6675.5 },
      { mid: '161874466', segIdx: 711, clock: '29:03', estVodS: 7114.5 },
      { mid: '161901771', segIdx: 903, clock: '08:23', estVodS: 9036.5 },
    ]) {
      const tsPath = path.join(SEG_DIR, `${pair.segIdx}.ts`);
      if (!fs.existsSync(tsPath)) continue;
      const startS = segOffsets.get(pair.segIdx) ?? pair.segIdx * 10;
      const buf = await decodeCenter64x32(tsPath, 10);
      const dense = await decodeDense32x32(tsPath, 10, startS);
      const onsets = clipHudOnsets(buf, 10, startS);
      let maxEmblem = 0, maxReward = 0, maxBothT = null, maxBothScore = 0;
      for (const f of dense) {
        if (f.emblem > maxEmblem) maxEmblem = f.emblem;
        if (f.reward > maxReward) maxReward = f.reward;
        if (f.emblem >= 10 && f.reward >= 2 && f.emblem + f.reward > maxBothScore) {
          maxBothScore = f.emblem + f.reward;
          maxBothT = f.t;
        }
      }
      diagSamples.push({ ...pair, segStartS: startS, onsets: onsets.map(t => Math.round(t*10)/10), maxEmblem, maxReward, maxBothT });
    }

    // Check Phase 1 suspicions directly (read-only static + behavioral checks)
    const autoDetectSrc = await fsp.readFile(path.resolve(import.meta.dirname, '..', 'src', 'auto-detect.js'), 'utf8');
    const twitchSrc = await fsp.readFile(path.resolve(import.meta.dirname, '..', 'src', 'twitch-vod.js'), 'utf8');
    const capcutSrc = await fsp.readFile(path.resolve(import.meta.dirname, '..', 'src', 'capcut-export.js'), 'utf8');
    const serverSrc = await fsp.readFile(path.resolve(import.meta.dirname, '..', 'src', 'server.js'), 'utf8');

    const localSampleVod = 'C:\\Users\\SORROW\\Downloads\\vide\\забавный (funny) ctреам) _ на звонке tuborosho - miss (аutro) (1).mp4';
    let switchPlayerCheck = null;
    if (fs.existsSync(localSampleVod)) {
      const sw = await switchMatchPlayer({
        videoPath: localSampleVod,
        matchId: '161831593',
        steamId3: ACCOUNT_ID,
        offsetS: 306.5,
        offsetTable: [
          { fromGameTimeS: 0, offsetS: 306.5 },
          { fromGameTimeS: 738, offsetS: 319.5 },
          { fromGameTimeS: 1145, offsetS: 324.5 },
        ],
      });
      switchPlayerCheck = {
        matchId: sw.match.matchId,
        offsetCalibrated: sw.match.offsetCalibrated,
        onsetCalibrated: sw.match.onsetCalibrated,
        offsetMethod: sw.match.offsetMethod,
        clipCount: sw.match.clips.length,
      };
    }

    const staticAudit = {
      autoDetectOffsetCalibratedBug: /offsetCalibrated:\s*calibration\.calibrated,/.test(autoDetectSrc),
      autoDetectSwitchResetsOnset: /onsetCalibrated:\s*false,/.test(autoDetectSrc),
      twitchPinBeforeStat: /if \(!warmOnly && covering\.length === 1\)[\s\S]{0,250}pinSegmentPath\(diskPath\)/.test(twitchSrc),
      twitchResolveClip403Retry: /res\.status === 401 \|\| res\.status === 403/.test(twitchSrc),
      capcutUsesRegisterDraftGuard: /registerDraft\(/.test(capcutSrc),
      serverSseUsesCloseCleanup: /res\.once\('close',/.test(serverSrc) || /req\.on\('close',/.test(serverSrc),
      serverVideoAllowsAnyExtPath: /sanitizeVideoPath\(/.test(serverSrc),
    };

    // Print report
    console.log('=== REAL SYNC CHECK (READ-ONLY) ===');
    for (const m of matchResults) {
      console.log(
        `\nMatch ${m.mid} | baseEst=${m.baseEstOff}s | pauses=${m.pausesCount} | checked=${m.checked} | snapped=${m.snapped} | missed=${m.missed} | medDelta=${m.medDelta}s | outliers(>0.35s)=${m.outliers} | alignHudOnsets=${m.hudAlign ? m.hudAlign.offsetS + 's (hits=' + m.hudAlign.matchedKills + ')' : 'null'}`
      );
      for (const r of m.rows) {
        console.log(
          `  ${r.gameClock.padStart(5)} | est=${String(r.estVodS).padStart(7)}s | seg=${r.segIdx} | snapped=${String(r.snapped).padEnd(5)} | val=${r.snappedVodS}s | delta=${r.deltaS == null ? 'n/a' : (r.deltaS >= 0 ? '+' : '') + r.deltaS + 's'} | nearby=[${r.nearbyOnsets.join(', ')}]`
        );
      }
    }

    const totalFp = fpResults.reduce((s, r) => s + r.falseOnsets, 0);
    console.log(`\n=== NON-KILL FALSE POSITIVE CHECK (${fpResults.length} segments >= 15s from kills) ===`);
    console.log(`Total false onsets: ${totalFp}`);
    for (const r of fpResults) {
      console.log(`  seg ${r.idx} (start=${r.startS}s): falseOnsets=${r.falseOnsets} [${r.onsets.join(', ')}]`);
    }

    console.log('\n=== DIAGNOSTIC: 64x32 clipHudOnsets vs 32x32 dense peak ===');
    for (const d of diagSamples) {
      console.log(`  ${d.mid} ${d.clock} seg=${d.segIdx} start=${d.segStartS}s est=${d.estVodS}s | maxEmb=${d.maxEmblem} maxRew=${d.maxReward} peakBothT=${d.maxBothT} | clipHudOnsets=[${d.onsets.join(', ')}]`);
    }

    console.log('\n=== SUSPICIONS & STATIC AUDIT ===');
    console.log('staticAudit:', JSON.stringify(staticAudit, null, 2));
    console.log('switchMatchPlayer check:', JSON.stringify(switchPlayerCheck));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
