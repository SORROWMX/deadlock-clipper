import { MARKER_PROFILE, scoreRgbFrame } from './hud-score.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { FFMPEG_PATH, runRawStdout, probeVideo, publishMedia, runProcess, readJsonSafe, writeJsonAtomic, createAbortError, throwIfAborted } from './ffprobe.js';

const CAPCUT_VERSION = 360000;
const CAPCUT_NEW_VERSION = '199.0.0';
const CAPCUT_APP_ID = 359289;
// The schema stays fixed even when a newer editor is installed.
const COMPATIBLE_APP_VERSION = '10.1.0';
const MARKER_COLOR = '#00c1cd';

const PLATFORM_INFO = {
  os: 'windows',
  os_version: os.release() || '10.0.26300',
  app_id: CAPCUT_APP_ID,

  app_source: 'cc',
  device_id: crypto.createHash('md5').update(os.hostname() || 'deadlock-clipper').digest('hex'),
  hard_disk_id: '',
  mac_address: '',
};

async function installedAppVersion(exePath) {
  if (!exePath) return COMPATIBLE_APP_VERSION;
  const dir = path.dirname(exePath);
  const isVersion = (name) => /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(name);
  if (isVersion(path.basename(dir))) return path.basename(dir);
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const versions = entries.filter((e) => e.isDirectory() && isVersion(e.name))
    .map((e) => e.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const version of versions) {
    if (fs.existsSync(path.join(dir, version, 'CapCut.exe'))) return version;
  }
  return COMPATIBLE_APP_VERSION;
}

function makeUuidUpper() {
  return crypto.randomUUID().toUpperCase();
}

function makeUuidLower() {
  return crypto.randomUUID().toLowerCase();
}

function toForwardSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

function unescapeIniPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^"|"$/g, '')
    .replace(/\\\\/g, '\\');
}

function sanitizeDraftName(name) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return cleaned || `Deadlock_${new Date().toISOString().slice(0, 10)}`;
}

// Shared readJsonSafe/writeJsonAtomic imported from ./ffprobe.js

export async function pickUniqueDraftDir(draftRoot, baseName) {
  const safeBase = sanitizeDraftName(baseName);
  await fsp.mkdir(draftRoot, { recursive: true });
  for (let n = 1; ; n++) {
    const draftName = n === 1 ? safeBase : `${safeBase}_${n}`;
    const draftDir = path.join(draftRoot, draftName);
    try {
      await fsp.mkdir(draftDir);
      return { draftName, draftDir };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

let cachedCapCutExe = { path: null, checkedAt: 0 };
let cachedCapCutInfo = { data: null, checkedAt: 0 };
let capCutInfoPromise = null;
const CAPCUT_INFO_TTL_MS = 30_000;

function extractExePathFromRegLine(stdout) {
  const text = String(stdout || '');
  // Match quoted path ending in CapCut.exe (e.g. "D:\CapCut\CapCut.exe" "%1") or bare path
  const quoted = text.match(/"([^"]*?CapCut\.exe)"/i);
  if (quoted && quoted[1] && fs.existsSync(quoted[1])) return path.resolve(quoted[1]);
  const bare = text.match(/([A-Za-z]:\\[^\r\n"]*?CapCut\.exe)/i);
  if (bare && bare[1] && fs.existsSync(bare[1])) return path.resolve(bare[1]);
  // InstallLocation / installDir value containing a directory
  const dirMatch = text.match(/\bREG_(?:EXPAND_)?SZ\s+([A-Za-z]:\\[^\r\n"]+)/i);
  if (dirMatch && dirMatch[1]) {
    const dir = dirMatch[1].trim().replace(/,0$/, '');
    if (/CapCut\.exe$/i.test(dir) && fs.existsSync(dir)) return path.resolve(dir);
    const inside = path.join(dir, 'CapCut.exe');
    if (fs.existsSync(inside)) return path.resolve(inside);
  }
  return null;
}

function getStandardCapCutExeCandidates() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localAppData, 'CapCut', 'Apps', 'CapCut.exe'),
    path.join(localAppData, 'CapCut', 'CapCut.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'CapCut', 'CapCut.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'CapCut', 'CapCut.exe'),
    path.join(process.env.ProgramW6432 || 'C:\\Program Files', 'CapCut', 'CapCut.exe'),
  ];
  for (const letter of ['C', 'D', 'E', 'F', 'G']) {
    candidates.push(`${letter}:\\CapCut\\CapCut.exe`);
    candidates.push(`${letter}:\\Programs\\CapCut\\CapCut.exe`);
  }
  return candidates;
}

async function queryRegValueAsync(key, valueName = null) {
  try {
    const args = valueName ? ['query', key, '/v', valueName] : ['query', key, '/ve'];
    const { stdout } = await runProcess('reg', args, { timeoutMs: 2500, maxBuffer: 64 * 1024 });
    return String(stdout || '');
  } catch {
    return '';
  }
}

async function detectCapCutExePathAsync() {
  if (process.platform !== 'win32') return null;
  if (Date.now() - cachedCapCutExe.checkedAt < CAPCUT_INFO_TTL_MS) {
    if (!cachedCapCutExe.path || fs.existsSync(cachedCapCutExe.path)) {
      return cachedCapCutExe.path;
    }
  }

  // 1) Fast standard Windows locations & common drive roots first (avoids spawning reg.exe!)
  let found = getStandardCapCutExeCandidates().find((p) => fs.existsSync(p)) || null;

  // 2) Fallback: async registry probes (non-blocking) for custom install paths
  if (!found) {
    const regProbes = [
      ['HKCU\\Software\\Classes\\capcut\\shell\\open\\command', null],
      ['HKLM\\SOFTWARE\\Classes\\capcut\\shell\\open\\command', null],
      ['HKCU\\Software\\ByteDance\\CapCut\\Common', 'installDir'],
      ['HKCU\\Software\\ByteDance\\CapCut', 'installDir'],
      ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CapCut', 'InstallLocation'],
      ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CapCut', 'DisplayIcon'],
      ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CapCut', 'InstallLocation'],
      ['HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CapCut', 'InstallLocation'],
    ];
    for (const [key, val] of regProbes) {
      const out = await queryRegValueAsync(key, val);
      const exe = extractExePathFromRegLine(out);
      if (exe) {
        found = exe;
        break;
      }
    }
  }

  cachedCapCutExe = { path: found, checkedAt: Date.now() };
  return found;
}

export async function detectCapCutInfoAsync({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedCapCutInfo.data && Date.now() - cachedCapCutInfo.checkedAt < CAPCUT_INFO_TTL_MS) {
    return { ...cachedCapCutInfo.data };
  }
  if (!forceRefresh && capCutInfoPromise) {
    return capCutInfoPromise;
  }

  capCutInfoPromise = (async () => {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const defaultDraftRoot = path.join(localAppData, 'CapCut', 'User Data', 'Projects', 'com.lveditor.draft');
    const rootMetaCandidate = path.join(defaultDraftRoot, 'root_meta_info.json');
    const globalSettingPath = path.join(localAppData, 'CapCut', 'User Data', 'Config', 'globalSetting');

    const exePath = await detectCapCutExePathAsync();

    let draftRoot = null;
    try {
      const content = await fsp.readFile(globalSettingPath, 'utf8');
      const m = content.match(/^currentCustomDraftPath=(.+)$/m);
      if (m && m[1]) {
        const parsed = unescapeIniPath(m[1]);
        if (parsed) draftRoot = path.resolve(parsed);
      }
    } catch {
      // globalSetting missing or unreadable
    }

    const rootMetaStat = await fsp.stat(rootMetaCandidate).catch(() => null);
    const rootMetaPath = rootMetaStat?.isFile() ? rootMetaCandidate : null;
    let draftCount = 0;
    if (rootMetaPath) {
      const meta = await readJsonSafe(rootMetaPath, null);
      const store = Array.isArray(meta?.all_draft_store) ? meta.all_draft_store : [];
      draftCount = store.length;
      if (!draftRoot && store[0]?.draft_root_path) {
        draftRoot = path.resolve(store[0].draft_root_path);
      }
    }

    if (!draftRoot && fs.existsSync(defaultDraftRoot)) {
      draftRoot = defaultDraftRoot;
    }

    const data = {
      available: Boolean((rootMetaPath && draftRoot) || exePath),
      draftRoot: draftRoot || null,
      rootMetaPath,
      exePath,
      draftCount,
    };
    cachedCapCutInfo = { data, checkedAt: Date.now() };
    return { ...data };
  })();

  try {
    return await capCutInfoPromise;
  } finally {
    capCutInfoPromise = null;
  }
}

export function detectCapCutInfo() {
  if (cachedCapCutInfo.data && Date.now() - cachedCapCutInfo.checkedAt < CAPCUT_INFO_TTL_MS) {
    return { ...cachedCapCutInfo.data };
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const defaultDraftRoot = path.join(localAppData, 'CapCut', 'User Data', 'Projects', 'com.lveditor.draft');
  const rootMetaCandidate = path.join(defaultDraftRoot, 'root_meta_info.json');
  const globalSettingPath = path.join(localAppData, 'CapCut', 'User Data', 'Config', 'globalSetting');
  const exePath = (cachedCapCutExe.path && fs.existsSync(cachedCapCutExe.path))
    ? cachedCapCutExe.path
    : (process.platform === 'win32' ? getStandardCapCutExeCandidates().find((p) => fs.existsSync(p)) || null : null);

  let draftRoot = null;
  if (fs.existsSync(globalSettingPath)) {
    try {
      const content = fs.readFileSync(globalSettingPath, 'utf8');
      const m = content.match(/^currentCustomDraftPath=(.+)$/m);
      if (m && m[1]) {
        const parsed = unescapeIniPath(m[1]);
        if (parsed) draftRoot = path.resolve(parsed);
      }
    } catch {
      // ignore
    }
  }

  const rootMetaPath = fs.existsSync(rootMetaCandidate) ? rootMetaCandidate : null;
  let draftCount = 0;
  if (rootMetaPath) {
    try {
      const meta = JSON.parse(fs.readFileSync(rootMetaPath, 'utf8'));
      const store = Array.isArray(meta?.all_draft_store) ? meta.all_draft_store : [];
      draftCount = store.length;
      if (!draftRoot && store[0]?.draft_root_path) {
        draftRoot = path.resolve(store[0].draft_root_path);
      }
    } catch {
      // ignore
    }
  }

  if (!draftRoot && fs.existsSync(defaultDraftRoot)) {
    draftRoot = defaultDraftRoot;
  }

  const data = {
    available: Boolean((rootMetaPath && draftRoot) || exePath),
    draftRoot: draftRoot || null,
    rootMetaPath,
    exePath,
    draftCount,
  };
  cachedCapCutInfo = { data, checkedAt: Date.now() };
  return { ...data };
}

export async function isCapCutRunning({ strict = false } = {}) {
  if (process.platform !== 'win32') return false;
  try {
    const res = await runProcess('tasklist', ['/FI', 'IMAGENAME eq CapCut.exe', '/NH'], { timeoutMs: 3000 });
    return /CapCut\.exe/i.test(String(res?.stdout || ''));
  } catch {
    // tasklist may fail on machines where WMI is unavailable.
    try {
      const { stdout } = await runProcess('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '[System.Diagnostics.Process]::GetProcessesByName("CapCut").Length',
      ], { timeoutMs: 4000 });
      if (!/^\d+$/.test(stdout.trim())) throw new Error('Invalid process count');
      return Number(stdout) > 0;
    } catch (err) {
      if (strict) throw err;
      return false;
    }
  }
}

export async function launchCapCut(exePath) {
  if (!exePath || !fs.existsSync(exePath)) {
    return { launched: false, alreadyRunning: false, reason: 'not_found' };
  }
  if (await isCapCutRunning()) {
    return { launched: false, alreadyRunning: true, reason: 'already_running' };
  }
  try {
    const child = spawn(exePath, [], {
      cwd: path.dirname(exePath),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return { launched: true, alreadyRunning: false, reason: 'ok' };
  } catch (err) {
    return { launched: false, alreadyRunning: false, reason: err?.message || 'spawn_failed' };
  }
}

function buildKillMarkersForClip(clip, durS) {
  if (clip.matchId === 'clip' || clip.multiLabel === 'CLIP') return [];
  const startS = Number(clip.vodStartS) || 0;
  const maxS = Math.max(0.1, durS - 0.05);
  const labelPrefix = clip.multiLabel && clip.multiLabel !== 'CLIP' ? `${clip.multiLabel} ` : '';
  const items = [];

  const pushMarker = (relS, title) => {
    if (!Number.isFinite(relS) || relS < 0 || relS > durS + 0.5) return;
    const clampedS = Math.max(0, Math.min(maxS, relS));
    const startUs = Math.round(clampedS * 1_000_000);
    items.push({
      id: makeUuidUpper(),
      time_range: { start: startUs, duration: 0 },
      color: MARKER_COLOR,
      title: String(title || 'Килл').slice(0, 48),
      _relS: clampedS,
      _us: startUs,
    });
  };

  if (Array.isArray(clip.killTimesS) && clip.killTimesS.length > 0) {
    for (let i = 0; i < clip.killTimesS.length; i++) {
      const kt = Number(clip.killTimesS[i]);
      const rel = kt >= startS - 2 && kt <= startS + durS + 2 ? kt - startS : kt;
      pushMarker(rel, `${labelPrefix}${clip.gameClock || ''}`.trim() || `Килл ${i + 1}`);
    }
  } else if (Array.isArray(clip.victims) && clip.victims.length > 0 && Number.isFinite(Number(clip.vodEventS))) {
    const baseEventS = Number(clip.vodEventS);
    const baseGameS = Number(clip.gameTimeS);
    for (let i = 0; i < clip.victims.length; i++) {
      const v = clip.victims[i];
      let rel;
      if (v?.vodEventS != null && Number.isFinite(Number(v.vodEventS))) {
        rel = Number(v.vodEventS) - startS;
      } else if (Number.isFinite(Number(v?.gameTimeS)) && Number.isFinite(baseGameS)) {
        rel = (baseEventS + (Number(v.gameTimeS) - baseGameS)) - startS;
      } else if (i === 0) {
        rel = baseEventS - startS;
      } else {
        continue;
      }
      const victimPart = v?.heroName ? ` ${v.heroName}` : '';
      const clockPart = v?.gameClock || clip.gameClock || '';
      const title = clip.victims.length > 1
        ? `${clip.multiLabel || `${clip.victims.length}K`} ${clockPart}${victimPart}`.trim()
        : `${labelPrefix}${clockPart}${victimPart}`.trim();
      pushMarker(rel, title || 'Килл');
    }
  } else if (Number.isFinite(Number(clip.vodEventS))) {
    const rel = Number(clip.vodEventS) - startS;
    if (rel >= 0 && rel <= durS) {
      pushMarker(rel, `${labelPrefix}${clip.gameClock || 'Килл'}`.trim());
    }
  }

  return items;
}

const SNAP_W = 120;
const SNAP_H = 68;
const SNAP_FPS = 10;

export async function refineMarkersToKillFrames(filePath, markers, preset, durationS, signal = null, sourceAspect = 16 / 9) {
  throwIfAborted(signal);
  if (!Array.isArray(markers) || markers.length === 0 || !fs.existsSync(FFMPEG_PATH)) {
    return markers;
  }
  const minNom = Math.min(...markers.map((m) => m._relS));
  const maxNom = Math.max(...markers.map((m) => m._relS));
  const winStart = Math.max(0, minNom - 1.2);
  const winEnd = Math.min(durationS, maxNom + 3.4);
  const winDur = Math.max(0.6, winEnd - winStart);

  // Match the foreground geometry in exporter.js (scale=1080:-2).
  const fgHeight = Math.max(2, Math.round(540 / sourceAspect) * 2);
  const outerCrop = preset === 'blur_bg'
    ? `crop=iw:${Math.min(1920, fgHeight)}:0:(ih-oh)/2,`
    : preset === 'blur_bg_killfeed'
      ? `crop=iw:${Math.min(1240, fgHeight)}:0:680,`
      : '';
  const vf = `fps=${SNAP_FPS},${outerCrop}crop=iw*0.72:ih*0.58:iw*0.14:ih*0.14,scale=${SNAP_W}:${SNAP_H}:flags=fast_bilinear`;
  let buf;
  try {
    buf = await runRawStdout(FFMPEG_PATH, [
      '-hide_banner', '-loglevel', 'error', '-ss', winStart.toFixed(2), '-t', winDur.toFixed(2),
      '-i', filePath, '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ], { timeoutMs: 8000, signal });
  } catch (err) {
    if (signal?.aborted || err.code === 'JOB_CANCELLED') throw createAbortError();
    console.warn('[CapCut] Marker scan failed', err.code || err.signal);
    return markers;
  }
  const totalPx = SNAP_W * SNAP_H;
  const frameBytes = totalPx * 3;
  const count = buf.length / frameBytes;
  if (!Number.isInteger(count) || count < 4) return markers;
  const frames = [];
  for (let f = 0; f < count; f++) {
    const { score, pure } = scoreRgbFrame(buf, f * frameBytes, totalPx, MARKER_PROFILE);
    frames.push({ t: winStart + f / SNAP_FPS, score, pure });
  }
  const sorted = frames.map((x) => x.score).sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)] || 0;
  const maxAllowedS = Math.max(0.1, durationS - 0.05);

  return markers.map((m) => {
    let bestIdx = -1;
    for (let i = 0; i < frames.length; i++) {
      const fr = frames[i];
      if (fr.t < m._relS - 1.0 || fr.t > m._relS + 3.2) continue;
      if (bestIdx < 0 || fr.score > frames[bestIdx].score) bestIdx = i;
    }
    if (bestIdx < 0) return { ...m, _snapped: false };
    const best = frames[bestIdx];
    if (best.score - med < 0.003 || best.pure < 10) return { ...m, _snapped: false };

    // Walk backwards from peak to the FIRST frame the red kill circle appears (allow 1 flicker frame)
    const onsetScore = med + Math.max(0.002, (best.score - med) * 0.22);
    const onsetPure = Math.max(4, Math.floor(best.pure * 0.22));
    const minWalkT = Math.max(m._relS - 1.0, best.t - 1.4);
    let onsetIdx = bestIdx;
    let misses = 0;
    for (let i = bestIdx - 1; i >= 0; i--) {
      const fr = frames[i];
      if (fr.t < minWalkT) break;
      if (fr.score >= onsetScore && fr.pure >= onsetPure) {
        onsetIdx = i;
        misses = 0;
      } else if (++misses > 1) {
        break;
      }
    }

    const snappedS = Math.max(0, Math.min(maxAllowedS, Math.round(frames[onsetIdx].t * 100) / 100));
    const snappedUs = Math.round(snappedS * 1_000_000);
    return {
      ...m,
      time_range: { ...m.time_range, start: snappedUs },
      _relS: snappedS,
      _us: snappedUs,
      _deltaS: snappedS - m._relS,
      _snapped: true,
    };
  });
}

export function applyMedianShiftToMarkers(markers, deltas, durationS) {
  if (!Array.isArray(markers) || markers.length === 0 || !Array.isArray(deltas) || deltas.length === 0) {
    return markers;
  }
  const sorted = [...deltas].filter((d) => Number.isFinite(d)).sort((a, b) => a - b);
  if (sorted.length === 0) return markers;
  const medDelta = sorted[Math.floor(sorted.length / 2)];
  const maxAllowedS = Math.max(0.1, (Number(durationS) || 0) - 0.05);
  return markers.map((m) => {
    if (m._snapped) return m;
    const shiftedS = Math.max(0, Math.min(maxAllowedS, Math.round((m._relS + medDelta) * 100) / 100));
    const shiftedUs = Math.round(shiftedS * 1_000_000);
    return {
      ...m,
      time_range: m.time_range ? { ...m.time_range, start: shiftedUs } : { start: shiftedUs, duration: 0 },
      _relS: shiftedS,
      _us: shiftedUs,
      _deltaS: Math.round((shiftedS - m._relS) * 100) / 100,
    };
  });
}

function formatEdlTimecode(seconds, fps = 60) {
  const safeFps = Math.max(1, Math.round(Number(fps) || 60));
  const totalFrames = Math.max(0, Math.round((Number(seconds) || 0) * safeFps));
  const ff = totalFrames % safeFps;
  const totalSec = Math.floor(totalFrames / safeFps);
  const ss = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const mm = totalMin % 60;
  const hh = Math.floor(totalMin / 60);
  return [
    String(hh).padStart(2, '0'),
    String(mm).padStart(2, '0'),
    String(ss).padStart(2, '0'),
    String(ff).padStart(2, '0'),
  ].join(':');
}

function buildEdlContent(projectName, entries, fps) {
  const lines = [
    `TITLE: ${projectName}`,
    'FCM: NON-DROP FRAME',
    '',
  ];
  let recCursorS = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const num = String(i + 1).padStart(3, '0');
    const srcIn = formatEdlTimecode(0, fps);
    const srcOut = formatEdlTimecode(e.durationS, fps);
    const recIn = formatEdlTimecode(recCursorS, fps);
    const recOut = formatEdlTimecode(recCursorS + e.durationS, fps);
    lines.push(`${num}  AX       AA/V  C        ${srcIn} ${srcOut} ${recIn} ${recOut}`);
    lines.push(`* FROM CLIP NAME: ${path.basename(e.filePath)}`);
    lines.push(`* SOURCE FILE: ${e.filePath}`);
    for (const m of e.markers) {
      const mTc = formatEdlTimecode(recCursorS + m._relS, fps);
      lines.push(`* MARKER: ${mTc} ${m.title}`);
    }
    lines.push('');
    recCursorS += e.durationS;
  }
  return lines.join('\r\n');
}

async function generateCoverJpeg(sourceVideoPath, destPaths, seekS = 1.0) {
  if (!sourceVideoPath || !fs.existsSync(sourceVideoPath) || !fs.existsSync(FFMPEG_PATH)) {
    return false;
  }
  const firstDest = destPaths[0];
  await fsp.mkdir(path.dirname(firstDest), { recursive: true });
  const tmpPath = `${firstDest}.${process.pid}.tmp.jpg`;
  try {
    await runProcess(
      FFMPEG_PATH,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-ss', Math.max(0, Number(seekS) || 0).toFixed(2),
        '-i', sourceVideoPath,
        '-frames:v', '1',
        '-vf', 'scale=480:-2:flags=bilinear:out_range=full,format=yuvj420p',
        '-strict', 'unofficial',
        '-q:v', '4',
        tmpPath,
      ],
      { timeoutMs: 20_000 }
    );
    await fsp.rename(tmpPath, firstDest);
    for (let i = 1; i < destPaths.length; i++) {
      await fsp.mkdir(path.dirname(destPaths[i]), { recursive: true });
      await fsp.copyFile(firstDest, destPaths[i]);
    }
    return true;
  } catch {
    await fsp.unlink(tmpPath).catch(() => {});
    return false;
  }
}

function buildEmptyMaterials() {
  return {
    flowers: [],
    videos: [],
    tail_leaders: [],
    audios: [],
    images: [],
    texts: [],
    effects: [],
    stickers: [],
    canvases: [],
    transitions: [],
    audio_effects: [],
    audio_fades: [],
    beats: [],
    material_animations: [],
    placeholders: [],
    placeholder_infos: [],
    speeds: [],
    common_mask: [],
    chromas: [],
    text_templates: [],
    realtime_denoises: [],
    audio_pannings: [],
    audio_pitch_shifts: [],
    video_trackings: [],
    hsl: [],
    drafts: [],
    color_curves: [],
    hsl_curves: [],
    primary_color_wheels: [],
    log_color_wheels: [],
    video_effects: [],
    ai_text_effects: [],
    ai_generate_holders: [],
    audio_balances: [],
    handwrites: [],
    manual_deformations: [],
    manual_beautys: [],
    plugin_effects: [],
    sound_channel_mappings: [],
    green_screens: [],
    shapes: [],
    material_colors: [],
    digital_humans: [],
    digital_human_model_dressing: [],
    smart_crops: [],
    ai_translates: [],
    audio_track_indexes: [],
    loudnesses: [],
    vocal_beautifys: [],
    vocal_separations: [],
    smart_relights: [],
    time_marks: [],
    multi_language_refs: [],
    video_shadows: [],
    video_strokes: [],
    video_radius: [],
  };
}

// An atomic rename alone cannot protect a read/modify/write sequence.
// Serialize cooperating clippers and leave the index alone if the editor owns it.
async function registerDraft(metaPath, entry, signal) {
  const lockPath = metaPath + '.deadlock-clipper.lock';
  const lock = await fsp.open(lockPath, 'wx');
  try {
    if (await isCapCutRunning({ strict: true })) {
      return 'CapCut запущен. Проект сохранён в папке, индекс CapCut не изменён.';
    }
    const original = await fsp.readFile(metaPath, 'utf8');
    const meta = JSON.parse(original);
    if (!Array.isArray(meta?.all_draft_store)) throw new Error('Invalid CapCut index');
    try {
      await fsp.copyFile(metaPath, metaPath + '.bak', fs.constants.COPYFILE_EXCL);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const others = meta.all_draft_store.filter((d) => toForwardSlash(d?.draft_fold_path) !== entry.draft_fold_path);
    meta.all_draft_store = [entry, ...others];
    meta.draft_ids = Math.max((Number(meta.draft_ids) || 0) + 1, meta.all_draft_store.length);
    const tmp = metaPath + '.' + crypto.randomUUID() + '.tmp';
    try {
      await fsp.writeFile(tmp, JSON.stringify(meta), { flag: 'wx' });
      if (await fsp.readFile(metaPath, 'utf8') !== original) {
        return 'Индекс CapCut изменился. Проект сохранён отдельно, индекс не перезаписан.';
      }
      throwIfAborted(signal);
      await fsp.rename(tmp, metaPath);
      return null;
    } finally {
      await fsp.unlink(tmp).catch((err) => {
        if (err.code !== 'ENOENT') console.warn('[CapCut] Temporary file cleanup failed', err.code);
      });
    }
  } finally {
    await lock.close();
    await fsp.unlink(lockPath);
  }
}

export async function createCapCutDraft({
  projectName,
  clips,
  draftRoot = null,
  draftDir: explicitDraftDir = null,
  rootMetaPath = null,
  preset = 'blur_bg',
  sourceWidth = null,
  sourceHeight = null,
  fps = 60,
  includeMarkers = true,
  coverSourcePath = null,
  registerInCapCut = true,
  signal = null,
}) {
  throwIfAborted(signal);
  if (!Array.isArray(clips) || clips.length === 0) {
    throw new Error('Нет клипов для создания проекта CapCut');
  }

  const detected = await detectCapCutInfoAsync();
  const platformInfo = { ...PLATFORM_INFO, app_version: await installedAppVersion(detected.exePath) };
  const effectiveRoot = draftRoot || (explicitDraftDir ? path.dirname(explicitDraftDir) : detected.draftRoot);
  if (!effectiveRoot) {
    throw new Error('Не указана папка для сохранения проекта CapCut');
  }
  const effectiveMetaPath = rootMetaPath === undefined ? detected.rootMetaPath : rootMetaPath;

  let draftName;
  let draftDir;
  if (explicitDraftDir) {
    draftDir = path.resolve(explicitDraftDir);
    draftName = path.basename(draftDir);
    await fsp.mkdir(draftDir, { recursive: true });
  } else {
    const picked = await pickUniqueDraftDir(effectiveRoot, projectName);
    draftName = picked.draftName;
    draftDir = picked.draftDir;
    await fsp.mkdir(draftDir, { recursive: true });
  }

  const draftId = makeUuidUpper();
  const timelineId = makeUuidUpper();
  const projectUuid = makeUuidUpper();
  const nowSec = Math.floor(Date.now() / 1000);
  const nowUs = Date.now() * 1000;
  const safeFps = Math.max(1, Math.min(240, Math.round(Number(fps) || 60)));

  const mediaDir = path.join(draftDir, 'media');
  await fsp.mkdir(mediaDir, { recursive: true });
  const probeClip = async (clip) => {
    throwIfAborted(signal);
    const source = path.resolve(clip.filePath || clip.outputPath || clip.exportedPath || '');
    const filePath = path.relative(mediaDir, path.dirname(source)) === ''
      ? source
      : await publishMedia(source, path.join(mediaDir, path.basename(source)));
    const probed = await probeVideo(filePath, { lightweight: true, signal });
    if (!probed.videoCodec) throw new Error(`Нет видеодорожки: ${filePath}`);
    const durationS = probed?.durationS && probed.durationS > 0
      ? probed.durationS
      : Math.max(0.5, Number(clip.durationS) || (Number(clip.vodEndS) - Number(clip.vodStartS)) || 5);
    const isVertical = preset !== 'original_16_9';
    const width = probed?.width || (isVertical ? 1080 : 1920);
    const height = probed?.height || (isVertical ? 1920 : 1080);
    const markers = includeMarkers !== false ? buildKillMarkersForClip(clip, durationS) : [];
    return {
      clip,
      filePath,
      filePathPosix: toForwardSlash(filePath),
      fileName: path.basename(filePath),
      createTimeSec: Math.floor(probed.mtimeMs / 1000),
      sizeBytes: probed.sizeBytes,
      durationS,
      durationUs: Math.round(durationS * 1_000_000),
      width,
      height,
      hasAudio: probed?.hasAudio !== false,
      markers,
    };
  };
  // Keep the timeline in input order and wait for pending copies on failure.
  const probedEntries = new Array(clips.length);
  let nextProbe = 0;
  let probeError;
  const probeWorker = async () => {
    while (!probeError && nextProbe < clips.length) {
      const index = nextProbe++;
      try {
        probedEntries[index] = await probeClip(clips[index]);
      } catch (err) {
        probeError ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, clips.length) }, probeWorker));
  if (probeError) throw probeError;
  throwIfAborted(signal);
  const totalMaterialBytes = probedEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0);

  // Zero-config visual snap: only run for clips that were NOT already onset-calibrated in auto-detect
  if (includeMarkers !== false && probedEntries.length > 0) {
    const ratio = Number(sourceWidth) / Number(sourceHeight);
    const sourceAspect = ratio >= 0.25 && ratio <= 8 ? ratio : 16 / 9;
    const withMarkers = probedEntries.filter((e) => e.markers.length > 0 && !e.clip?.onsetCalibrated);
    const SNAP_CONCURRENCY = Math.min(3, withMarkers.length || 1);
    let nextSnapIdx = 0;
    const snapWorker = async () => {
      while (true) {
        throwIfAborted(signal);
        const idx = nextSnapIdx++;
        if (idx >= withMarkers.length) return;
        const entry = withMarkers[idx];
        entry.markers = await refineMarkersToKillFrames(entry.filePath, entry.markers, preset, entry.durationS, signal, sourceAspect);
      }
    };
    await Promise.all(Array.from({ length: SNAP_CONCURRENCY }, () => snapWorker()));
    throwIfAborted(signal);
    const shiftsByMatch = new Map();
    for (const entry of withMarkers) {
      const mId = String(entry.clip?.matchId || '');
      for (const m of entry.markers) {
        if (m._snapped && Number.isFinite(m._deltaS)) {
          if (!shiftsByMatch.has(mId)) shiftsByMatch.set(mId, []);
          shiftsByMatch.get(mId).push(m._deltaS);
        }
      }
    }
    for (const entry of withMarkers) {
      const mId = String(entry.clip?.matchId || '');
      const deltas = shiftsByMatch.get(mId);
      if (!deltas || deltas.length === 0) continue;
      entry.markers = applyMedianShiftToMarkers(entry.markers, deltas, entry.durationS);
    }
  }

  const canvasWidth = preset === 'original_16_9' ? (probedEntries[0]?.width || 1920) : 1080;
  const canvasHeight = preset === 'original_16_9' ? (probedEntries[0]?.height || 1080) : 1920;

  const materials = buildEmptyMaterials();
  const segments = [];
  const metaVideoItems = [
    {
      ai_group_type: '',
      create_time: nowSec,
      duration: 33333,
      enter_from: 0,
      extra_info: '',
      file_Path: '',
      height: 0,
      id: makeUuidLower(),
      import_time: nowSec,
      import_time_ms: nowUs,
      item_source: 1,
      material_color_tag: '',
      md5: '',
      metetype: 'none',
      roughcut_time_range: { duration: 33333, start: 0 },
      sub_time_range: { duration: -1, start: -1 },
      type: 0,
      width: 0,
    },
  ];
  const virtualStoreItems = [{ child_id: metaVideoItems[0].id, parent_id: '' }];

  let cursorUs = 0;
  for (let i = 0; i < probedEntries.length; i++) {
    const e = probedEntries[i];
    const videoId = makeUuidUpper();
    const localMatId = makeUuidLower();
    const speedId = makeUuidUpper();
    const placeholderId = makeUuidUpper();
    const canvasId = makeUuidUpper();
    const soundMapId = makeUuidUpper();
    const beatId = makeUuidUpper();
    const colorId = makeUuidUpper();
    const vocalSepId = makeUuidUpper();

    const extraRefs = [];
    if (e.markers.length > 0) {
      const timeMarkId = makeUuidUpper();
      materials.time_marks.push({
        id: timeMarkId,
        mark_items: e.markers.map((m) => ({
          id: m.id,
          time_range: m.time_range,
          color: m.color,
          title: m.title,
        })),
      });
      extraRefs.push(timeMarkId);
    }
    extraRefs.push(speedId, placeholderId, canvasId, soundMapId, beatId, colorId, vocalSepId);

    materials.videos.push({
      id: videoId,
      unique_id: crypto.createHash('md5').update(`${e.filePathPosix}:${i}`).digest('hex'),
      type: 'video',
      duration: e.durationUs,
      path: e.filePathPosix,
      media_path: '',
      local_id: '',
      has_audio: e.hasAudio,
      reverse_path: '',
      intensifies_path: '',
      reverse_intensifies_path: '',
      intensifies_audio_path: '',
      cartoon_path: '',
      width: e.width,
      height: e.height,
      category_id: '',
      category_name: 'local',
      material_id: '',
      material_name: e.fileName,
      material_url: '',
      crop: {
        upper_left_x: 0.0,
        upper_left_y: 0.0,
        upper_right_x: 1.0,
        upper_right_y: 0.0,
        lower_left_x: 0.0,
        lower_left_y: 1.0,
        lower_right_x: 1.0,
        lower_right_y: 1.0,
      },
      crop_ratio: 'free',
      audio_fade: null,
      crop_scale: 1.0,
      extra_type_option: 0,
      stable: { stable_level: 0, matrix_path: '', time_range: { start: 0, duration: 0 } },
      matting: {
        flag: 0,
        path: '',
        interactiveTime: [],
        has_use_quick_brush: false,
        strokes: [],
        has_use_quick_eraser: false,
        expansion: 0,
        feather: 0,
        reverse: false,
        custom_matting_id: '',
        enable_matting_stroke: false,
        is_clould: false,
        mask_video_path: '',
        cloud_product_fps: 0.0,
        usage: '',
      },
      source: 0,
      source_platform: 0,
      formula_id: '',
      check_flag: 62978047,
      video_algorithm: {
        algorithms: [],
        time_range: null,
        path: '',
        gameplay_configs: [],
        ai_in_painting_config: [],
        complement_frame_config: null,
        motion_blur_config: null,
        deflicker: null,
        noise_reduction: null,
        quality_enhance: null,
        super_resolution: null,
        ai_background_configs: [],
        smart_complement_frame: null,
        aigc_generate: null,
        aigc_generate_list: [],
        mouth_shape_driver: null,
        ai_expression_driven: null,
        ai_motion_driven: null,
        image_interpretation: null,
        story_video_modify_video_config: {
          task_id: '',
          is_overwrite_last_video: false,
          tracker_task_id: '',
          generate_id: '',
          generate_card_id: '',
        },
        skip_algorithm_index: [],
      },
      is_unified_beauty_mode: false,
      is_set_beauty_mode: false,
      object_locked: null,
      smart_motion: null,
      multi_camera_info: null,
      freeze: null,
      picture_from: 'none',
      picture_set_category_id: '',
      picture_set_category_name: '',
      team_id: '',
      local_material_id: localMatId,
      origin_material_id: '',
      request_id: '',
      has_sound_separated: false,
      is_text_edit_overdub: false,
      is_ai_generate_content: false,
      is_video_copilot_aigc_content: false,
      aigc_type: 'none',
      is_copyright: false,
      aigc_history_id: '',
      aigc_item_id: '',
      local_material_from: '',
      smart_match_info: null,
      beauty_face_preset_infos: [],
      beauty_body_preset_id: '',
      beauty_face_auto_preset: { preset_id: '', name: '', rate_map: '', scene: '' },
      beauty_face_auto_preset_infos: [],
      beauty_body_auto_preset: null,
      live_photo_timestamp: -1,
      live_photo_cover_path: '',
      content_feature_info: null,
      corner_pin: null,
      surface_trackings: [],
      video_mask_stroke: { resource_id: '', path: '', type: '', color: '', size: 0, alpha: 0, distance: 0, texture: 0, horizontal_shift: 0, vertical_shift: 0 },
      video_mask_shadow: { resource_id: '', path: '', color: '', alpha: 0, blur: 0, distance: 0, angle: 0 },
      pre_applied_vip_materials: [],
      workflow_node_id: '',
    });

    materials.speeds.push({ id: speedId, type: 'speed', mode: 0, speed: 1.0, curve_speed: null });
    materials.placeholder_infos.push({ id: placeholderId, type: 'placeholder_info', meta_type: 'none', res_path: '', res_text: '', error_path: '', error_text: '' });
    materials.canvases.push({ id: canvasId, type: 'canvas_color', color: '', blur: 0.0, image: '', album_image: '', image_id: '', image_name: '', source_platform: 0, team_id: '' });
    materials.sound_channel_mappings.push({ id: soundMapId, type: '', audio_channel_mapping: 0, is_config_open: false });
    materials.beats.push({
      id: beatId,
      type: 'beats',
      enable_ai_beats: false,
      gear: 404,
      gear_count: 0,
      mode: 404,
      user_beats: e.markers.map((m) => m._us),
      user_delete_ai_beats: null,
      ai_beats: { melody_url: '', melody_path: '', beats_url: '', beats_path: '', melody_percents: [0.6], beat_speed_infos: [] },
    });
    materials.material_colors.push({
      id: colorId,
      is_color_clip: false,
      is_gradient: false,
      solid_color: '',
      gradient_colors: [],
      gradient_percents: [],
      gradient_angle: 90,
      width: 0,
      height: 0,
    });
    materials.vocal_separations.push({
      id: vocalSepId,
      type: 'vocal_separation',
      choice: 0,
      removed_sounds: [],
      time_range: null,
      production_path: '',
      final_algorithm: '',
      enter_from: '',
    });

    segments.push({
      id: makeUuidUpper(),
      source_timerange: { start: 0, duration: e.durationUs },
      target_timerange: { start: cursorUs, duration: e.durationUs },
      render_timerange: { start: 0, duration: 0 },
      desc: '',
      state: 0,
      speed: 1.0,
      is_loop: false,
      is_tone_modify: false,
      reverse: false,
      intensifies_audio: false,
      cartoon: false,
      volume: 1.0,
      last_nonzero_volume: 1.0,
      clip: {
        scale: { x: 1.0, y: 1.0 },
        rotation: 0.0,
        rotation3d: [],
        transform: { x: 0.0, y: 0.0 },
        flip: { vertical: false, horizontal: false },
        alpha: 1.0,
      },
      uniform_scale: { on: true, value: 1.0 },
      material_id: videoId,
      extra_material_refs: extraRefs,
      render_index: 0,
      keyframe_refs: [],
      enable_lut: true,
      enable_adjust: true,
      enable_hsl: false,
      visible: true,
      group_id: '',
      enable_color_curves: true,
      enable_hsl_curves: true,
      track_render_index: 0,
      hdr_settings: { mode: 1, intensity: 1.0, nits: 1000 },
      hdr_vivid_settings: null,
      enable_color_wheels: true,
      track_attribute: 0,
      is_placeholder: false,
      template_id: '',
      enable_smart_color_adjust: false,
      template_scene: 'default',
      common_keyframes: [],
      caption_info: null,
      responsive_layout: { enable: false, target_follow: '', size_layout: 0, horizontal_pos_layout: 0, vertical_pos_layout: 0 },
      enable_color_match_adjust: false,
      enable_color_correct_adjust: false,
      enable_adjust_mask: false,
      raw_segment_id: '',
      lyric_keyframes: null,
      enable_video_mask: true,
      digital_human_template_group_id: '',
      color_correct_alg_result: '',
      source: 'segmentsourcenormal',
      enable_mask_stroke: false,
      enable_mask_shadow: false,
      enable_color_adjust_pro: false,
      segment_color_tag: '',
      lumi_occlusion: null,
    });

    metaVideoItems.push({
      ai_group_type: '',
      create_time: e.createTimeSec,
      duration: e.durationUs,
      enter_from: 0,
      extra_info: e.fileName,
      file_Path: e.filePathPosix,
      height: e.height,
      id: localMatId,
      import_time: nowSec + i,
      import_time_ms: nowUs + i * 1000,
      item_source: 1,
      material_color_tag: '',
      md5: '',
      metetype: 'video',
      roughcut_time_range: { duration: e.durationUs, start: 0 },
      sub_time_range: { duration: -1, start: -1 },
      type: 0,
      width: e.width,
    });
    virtualStoreItems.push({ child_id: localMatId, parent_id: '' });

    cursorUs += e.durationUs;
  }

  const totalDurationUs = cursorUs;
  const totalDurationS = Math.round((totalDurationUs / 1_000_000) * 100) / 100;

  const draftContent = {
    id: timelineId,
    version: CAPCUT_VERSION,
    new_version: CAPCUT_NEW_VERSION,
    name: '',
    duration: totalDurationUs,
    create_time: 0,
    update_time: 0,
    fps: safeFps,
    is_drop_frame_timecode: false,
    color_space: 0,
    config: {
      video_mute: false,
      record_audio_last_index: 1,
      extract_audio_last_index: 1,
      original_sound_last_index: 1,
      subtitle_recognition_id: '',
      subtitle_taskinfo: [],
      lyrics_recognition_id: '',
      lyrics_taskinfo: [],
      subtitle_sync: true,
      lyrics_sync: true,
      voice_change_sync: false,
      sticker_max_index: 1,
      adjust_max_index: 1,
      material_save_mode: 0,
      export_range: null,
      maintrack_adsorb: true,
      combination_max_index: 1,
      attachment_info: [],
      zoom_info_params: null,
      system_font_list: [],
      multi_language_mode: 'none',
      multi_language_main: 'none',
      multi_language_current: 'none',
      multi_language_list: [],
      subtitle_keywords_config: null,
      use_float_render: false,
      hdr_vivid: false,
    },
    canvas_config: {
      ratio: 'original',
      width: canvasWidth,
      height: canvasHeight,
      background: null,
    },
    tracks: [
      {
        id: makeUuidUpper(),
        type: 'video',
        segments,
        flag: 0,
        attribute: 0,
        name: '',
        is_default_name: true,
        track_color_tag: '',
      },
    ],
    group_container: null,
    materials,
    keyframes: {
      videos: [],
      audios: [],
      texts: [],
      stickers: [],
      filters: [],
      adjusts: [],
      handwrites: [],
      effects: [],
    },
    keyframe_graph_list: [],
    platform: platformInfo,
    last_modified_platform: platformInfo,
    mutable_config: null,
    cover: null,
    retouch_cover: null,
    extra_info: null,
    relationships: [],
    mixed_track_mode_on: false,
    render_index_track_mode_on: true,
    free_render_index_mode_on: false,
    static_cover_image_path: '',
    source: 'default',
    time_marks: null,
    path: '',
    lyrics_effects: [],
    uneven_animation_template_info: {
      composition: '',
      content: '',
      order: '',
      sub_template_info_list: [],
    },
    draft_type: 'video',
    smart_ads_info: { page_from: '', routine: '', draft_url: '' },
    function_assistant_info: {
      smart_rec_applied: false,
      fixed_rec_applied: false,
      auto_adjust: false,
      auto_adjust_segid_list: [],
      color_correction: false,
      color_correction_segid_list: [],
      enhance_quality: false,
      smooth_slow_motion: false,
      deflicker_segid_list: [],
      video_noise_segid_list: [],
      enhance_quality_segid_list: [],
      smart_segid_list: [],
      retouch: false,
      retouch_segid_list: [],
      enhande_voice: false,
      enhance_voice_segid_list: [],
      audio_noise_segid_list: [],
      auto_caption: false,
      auto_caption_segid_list: [],
      auto_caption_template_id: '',
      caption_opt: false,
      caption_opt_segid_list: [],
      eye_correction: false,
      eye_correction_segid_list: [],
      normalize_loudness: false,
      normalize_loudness_segid_list: [],
      normalize_loudness_audio_denoise_segid_list: [],
      auto_adjust_fixed: false,
      auto_adjust_fixed_value: 50,
      color_correction_fixed: false,
      color_correction_fixed_value: 50,
      normalize_loudness_fixed: false,
      enhande_voice_fixed: false,
      retouch_fixed: false,
      enhance_quality_fixed: false,
      smooth_slow_motion_fixed: false,
      fps: { num: 0, den: 1 },
    },
  };

  const draftFoldPosix = toForwardSlash(draftDir);
  const draftRootWin = path.resolve(effectiveRoot);
  const driveMatch = draftRootWin.match(/^([A-Za-z]:)/);
  const storageDevice = driveMatch ? driveMatch[1].toUpperCase() : '';

  const draftMetaInfo = {
    cloud_draft_cover: false,
    cloud_draft_sync: false,
    cloud_package_completed_time: '',
    draft_cloud_capcut_purchase_info: '',
    draft_cloud_last_action_download: false,
    draft_cloud_package_type: '',
    draft_cloud_purchase_info: '',
    draft_cloud_template_id: '',
    draft_cloud_tutorial_info: '',
    draft_cloud_videocut_purchase_info: '',
    draft_cover: 'draft_cover.jpg',
    draft_deeplink_url: '',
    draft_enterprise_info: {
      draft_enterprise_extra: '',
      draft_enterprise_id: '',
      draft_enterprise_name: '',
      enterprise_material: [],
    },
    draft_fold_path: draftFoldPosix,
    draft_has_unfinished_aigc_video_effect: false,
    draft_id: draftId,
    draft_is_ae_produce: false,
    draft_is_ai_packaging_used: false,
    draft_is_ai_shorts: false,
    draft_is_ai_translate: false,
    draft_is_article_video_draft: false,
    draft_is_cloud_temp_draft: false,
    draft_is_from_deeplink: 'false',
    draft_is_infinite_canvas_draft: false,
    draft_is_invisible: false,
    draft_is_pippit_draft: false,
    draft_is_web_article_video: false,
    draft_materials: [
      { type: 0, value: metaVideoItems },
      { type: 1, value: [] },
      { type: 2, value: [] },
      { type: 3, value: [] },
      { type: 6, value: [] },
      { type: 7, value: [] },
      { type: 8, value: [] },
    ],
    draft_materials_copied_info: [],
    draft_name: draftName,
    draft_need_rename_folder: false,
    draft_new_version: '',
    draft_removable_storage_device: storageDevice,
    draft_root_path: draftRootWin,
    draft_segment_extra_info: [],
    draft_timeline_materials_size_: totalMaterialBytes,
    draft_type: '',
    draft_web_article_video_enter_from: '',
    pippit_avatar_url: '',
    pippit_extra_info: '',
    pippit_id: '',
    pippit_user_name: '',
    tm_draft_cloud_completed: '',
    tm_draft_cloud_entry_id: -1,
    tm_draft_cloud_modified: 0,
    tm_draft_cloud_parent_entry_id: -1,
    tm_draft_cloud_space_id: -1,
    tm_draft_cloud_user_id: -1,
    tm_draft_create: nowUs,
    tm_draft_modified: nowUs,
    tm_draft_removed: 0,
    tm_duration: totalDurationUs,
  };

  const timelinesProject = {
    config: {
      color_space: -1,
      hdr_vivid: false,
      mixed_track_mode_on: false,
      render_index_track_mode_on: false,
      use_float_render: false,
    },
    create_time: nowUs,
    id: projectUuid,
    main_timeline_id: timelineId,
    timelines: [
      {
        create_time: nowUs,
        id: timelineId,
        is_marked_delete: false,
        name: 'Временная шкала 01',
        update_time: nowUs,
      },
    ],
    update_time: nowUs,
    version: 0,
  };

  const draftVirtualStore = {
    draft_materials: [],
    draft_virtual_store: [
      {
        type: 0,
        value: [
          {
            creation_time: 0,
            display_name: '',
            filter_type: 0,
            id: '',
            import_time: 0,
            import_time_us: 0,
            material_color_tag: '',
            sort_sub_type: 0,
            sort_type: 0,
            subdraft_filter_type: 0,
          },
        ],
      },
      { type: 1, value: virtualStoreItems },
      { type: 2, value: [] },
    ],
  };

  const timelineLayout = {
    dockItems: [
      {
        dockIndex: 0,
        ratio: 1,
        timelineIds: [timelineId],
        timelineNames: ['Временная шкала 01'],
      },
    ],
    layoutOrientation: 1,
  };

  const attachmentPcCommon = {
    ai_packaging_infos: [],
    ai_packaging_report_info: {
      caption_id_list: [],
      commercial_material: '',
      material_source: '',
      method: '',
      page_from: '',
      style: '',
      task_id: '',
      text_style: '',
      tos_id: '',
      video_category: '',
    },
    broll: {
      ai_packaging_infos: [],
      ai_packaging_report_info: {
        caption_id_list: [],
        commercial_material: '',
        material_source: '',
        method: '',
        page_from: '',
        style: '',
        task_id: '',
        text_style: '',
        tos_id: '',
        video_category: '',
      },
    },
    commercial_music_category_ids: [],
    pc_feature_flag: 0,
    recognize_tasks: [],
    reference_lines_config: {
      horizontal_lines: [],
      is_lock: false,
      is_visible: false,
      vertical_lines: [],
    },
    safe_area_type: 0,
    template_item_infos: [],
    unlock_template_ids: [],
  };

  const draftSettings = [
    '[General]',
    `draft_create_time=${nowSec}`,
    `draft_last_edit_time=${nowSec}`,
    'real_edit_seconds=0',
    'real_edit_keys=0',
    '',
  ].join('\r\n');

  // Create supporting subdirectories expected by CapCut Desktop
  const timelineDir = path.join(draftDir, 'Timelines', timelineId);
  await Promise.all([
    fsp.mkdir(timelineDir, { recursive: true }),
    fsp.mkdir(path.join(timelineDir, 'attachment', 'patch'), { recursive: true }),
    fsp.mkdir(path.join(timelineDir, 'common_attachment'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'common_attachment'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'Resources', 'audioAlg'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'Resources', 'videoAlg'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'Resources', 'restore_lut'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'adjust_mask'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'matting'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'qr_upload'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'smart_crop'), { recursive: true }),
    fsp.mkdir(path.join(draftDir, 'subdraft'), { recursive: true }),
  ]);

  const edlPath = path.join(draftDir, `${draftName}.edl`);
  const edlContent = buildEdlContent(draftName, probedEntries, safeFps);

  // Serialize draft_content.json and attachment_pc_common.json once for root + Timelines/<id>
  const draftContentJson = JSON.stringify(draftContent);
  const attachmentJson = JSON.stringify(attachmentPcCommon);

  await Promise.all([
    writeJsonAtomic(path.join(draftDir, 'draft_content.json'), draftContentJson),
    writeJsonAtomic(path.join(timelineDir, 'draft_content.json'), draftContentJson),
    writeJsonAtomic(path.join(draftDir, 'Timelines', 'project.json'), timelinesProject),
    writeJsonAtomic(path.join(draftDir, 'draft_meta_info.json'), draftMetaInfo),
    writeJsonAtomic(path.join(draftDir, 'draft_virtual_store.json'), draftVirtualStore),
    writeJsonAtomic(path.join(draftDir, 'timeline_layout.json'), timelineLayout),
    writeJsonAtomic(path.join(draftDir, 'attachment_pc_common.json'), attachmentJson),
    writeJsonAtomic(path.join(timelineDir, 'attachment_pc_common.json'), attachmentJson),
    fsp.writeFile(path.join(draftDir, 'draft_settings'), draftSettings, 'utf8'),
    fsp.writeFile(edlPath, edlContent, 'utf8'),
  ]);

  const coverSrc = coverSourcePath && fs.existsSync(coverSourcePath)
    ? coverSourcePath
    : probedEntries[0]?.filePath;
  const coverSeekS = probedEntries[0]?.markers?.[0]?._relS ?? Math.min(2, (probedEntries[0]?.durationS || 4) / 2);
  await generateCoverJpeg(
    coverSrc,
    [path.join(draftDir, 'draft_cover.jpg'), path.join(timelineDir, 'draft_cover.jpg')],
    coverSeekS
  );

  let registeredInCapCut = false;
  let registrationWarning = null;
  if (registerInCapCut && effectiveMetaPath) {
    const storeEntry = {
      cloud_draft_cover: false,
      cloud_draft_sync: false,
      draft_cloud_last_action_download: false,
      draft_cloud_purchase_info: '',
      draft_cloud_template_id: '',
      draft_cloud_tutorial_info: '',
      draft_cloud_videocut_purchase_info: '',
      draft_cover: `${draftFoldPosix}\\draft_cover.jpg`,
      draft_fold_path: draftFoldPosix,
      draft_id: draftId,
      draft_is_ai_shorts: false,
      draft_is_cloud_temp_draft: false,
      draft_is_infinite_canvas_draft: false,
      draft_is_invisible: false,
      draft_is_pippit_draft: false,
      draft_is_web_article_video: false,
      draft_json_file: `${draftFoldPosix}\\draft_content.json`,
      draft_name: draftName,
      draft_new_version: '',
      draft_root_path: draftRootWin,
      draft_timeline_materials_size: totalMaterialBytes,
      draft_type: '',
      draft_web_article_video_enter_from: '',
      pippit_avatar_url: '',
      pippit_extra_info: '',
      pippit_id: '',
      pippit_user_name: '',
      streaming_edit_draft_ready: true,
      tm_draft_cloud_completed: '',
      tm_draft_cloud_entry_id: -1,
      tm_draft_cloud_modified: 0,
      tm_draft_cloud_parent_entry_id: -1,
      tm_draft_cloud_space_id: -1,
      tm_draft_cloud_user_id: -1,
      tm_draft_create: nowUs,
      tm_draft_modified: nowUs,
      tm_draft_removed: 0,
      tm_duration: totalDurationUs,
    };
    try {
      registrationWarning = await registerDraft(effectiveMetaPath, storeEntry, signal);
      registeredInCapCut = !registrationWarning;
    } catch (err) {
      throwIfAborted(signal);
      console.warn('[CapCut] Index registration failed', err.code || err.name);
      registrationWarning = 'Проект сохранён в папке, но не удалось обновить индекс CapCut.';
    }
  }

  return {
    draftDir,
    draftName,
    draftId,
    timelineId,
    edlPath,
    clipCount: probedEntries.length,
    markerCount: probedEntries.reduce((acc, e) => acc + e.markers.length, 0),
    totalDurationS,
    registeredInCapCut,
    registrationWarning,
  };
}
