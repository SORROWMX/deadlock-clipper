// Reusable Playwright smoke + perf + Phase 2 bug-hunt script for Deadlock Clipper.
// Spawns an isolated copy of the app in a temp dir so D:\deadlock-clipper\data
// and port 3847 are never touched.
//
// Usage: node scripts/check-perf.mjs

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const FFMPEG_PATH = path.join(REPO_ROOT, 'bin', 'ffmpeg.exe');
const PLAYWRIGHT_CANDIDATES = [
  'playwright',
  path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'playwright'),
  'C:/Users/SORROW/AppData/Roaming/npm/node_modules/playwright',
];

const SESSION_KEY = 'deadlock_clipper_session_v1';
const PREFS_KEY = 'deadlock_clipper_prefs_v1';
const CLIP_COUNT = 51;
const FIXTURE_DURATION_S = 120;
const VIEWPORTS = [
  { name: '1366x768', width: 1366, height: 768 },
  { name: '1920x1080', width: 1920, height: 1080 },
];

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!candidate) continue;
    try {
      return require(candidate);
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `Playwright not found. Tried: ${PLAYWRIGHT_CANDIDATES.filter(Boolean).join(', ')}`,
  );
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function copyAppToTemp(tempRoot) {
  await fsp.cp(path.join(REPO_ROOT, 'src'), path.join(tempRoot, 'src'), { recursive: true });
  await fsp.cp(path.join(REPO_ROOT, 'public'), path.join(tempRoot, 'public'), { recursive: true });
  await fsp.copyFile(path.join(REPO_ROOT, 'package.json'), path.join(tempRoot, 'package.json'));
  await fsp.mkdir(path.join(tempRoot, 'data'), { recursive: true });

  const srcBin = path.join(REPO_ROOT, 'bin');
  const dstBin = path.join(tempRoot, 'bin');
  if (fs.existsSync(srcBin)) {
    try {
      await fsp.symlink(srcBin, dstBin, 'junction');
    } catch {
      // PATH fallback includes srcBin
    }
  }
}

function createFixtureVideo(outPath) {
  if (!fs.existsSync(FFMPEG_PATH)) {
    throw new Error(`FFmpeg not found at ${FFMPEG_PATH}`);
  }
  execFileSync(
    FFMPEG_PATH,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=320x180:rate=5:duration=${FIXTURE_DURATION_S}`,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-t',
      String(FIXTURE_DURATION_S),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '35',
      '-g',
      '10',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '32k',
      '-movflags',
      '+faststart',
      outPath,
    ],
    { stdio: 'pipe' },
  );
}

function createFixtureHls(hlsDir) {
  fs.mkdirSync(hlsDir, { recursive: true });
  const playlistPath = path.join(hlsDir, 'index.m3u8');
  execFileSync(
    FFMPEG_PATH,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=10:duration=24',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-t',
      '24',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '35',
      '-g',
      '20',
      '-sc_threshold',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '32k',
      '-f',
      'hls',
      '-hls_time',
      '4',
      '-hls_list_size',
      '0',
      '-hls_segment_filename',
      path.join(hlsDir, 'seg_%03d.ts'),
      playlistPath,
    ],
    { stdio: 'pipe' },
  );
  return playlistPath;
}

function buildSeededSession(videoPath) {
  const matchDefs = [
    { matchId: 900001, heroId: 1, heroName: 'Abrams', kills: 18, deaths: 4, assists: 9, count: 17 },
    { matchId: 900002, heroId: 2, heroName: 'Haze', kills: 19, deaths: 3, assists: 6, count: 17 },
    { matchId: 900003, heroId: 3, heroName: 'Wraith', kills: 14, deaths: 5, assists: 11, count: 17 },
  ];

  const clips = [];
  let idx = 0;
  for (const m of matchDefs) {
    for (let i = 0; i < m.count; i++) {
      const vodEventS = Math.round((8 + (idx * (FIXTURE_DURATION_S - 18)) / (CLIP_COUNT - 1)) * 10) / 10;
      const isMulti = idx % 7 === 0;
      const killCount = isMulti ? 2 : 1;
      const vodStartS = Math.round(Math.max(0, vodEventS - 6) * 10) / 10;
      const vodEndS = Math.round(Math.min(FIXTURE_DURATION_S, vodEventS + (isMulti ? 6 : 3)) * 10) / 10;
      const gameTimeS = 60 + idx * 45;
      const mm = Math.floor(gameTimeS / 60);
      const ss = gameTimeS % 60;
      const gameClock = `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
      const score = 15 + ((idx * 17) % 65);
      const tags = [];
      if (idx % 11 === 0) tags.push('Размен');
      if (score >= 50) tags.push('Бёрст');
      else if (score >= 36) tags.push('Мили');

      const victims = isMulti
        ? [
            { accountId: 1000 + idx, heroId: 10, heroName: 'Graves', gameTimeS },
            { accountId: 2000 + idx, heroId: 11, heroName: 'Baba', gameTimeS: gameTimeS + 3 },
          ]
        : [{ accountId: 1000 + idx, heroId: 12, heroName: 'Kelvin', gameTimeS }];

      clips.push({
        id: `perf_${m.matchId}_${idx}`,
        matchId: m.matchId,
        heroName: m.heroName,
        onsetCalibrated: true,
        gameTimeS,
        gameClock,
        endGameTimeS: isMulti ? gameTimeS + 3 : gameTimeS,
        vodEventS,
        vodStartS,
        vodEndS,
        spanS: isMulti ? 3 : 0,
        killCount,
        multiLabel: isMulti ? '2K' : '1K',
        score,
        tags,
        scoreReasons: [{ label: 'Тест', pts: score }],
        victims,
        selected: true,
        exported: null,
        exportError: null,
      });
      idx++;
    }
  }

  return {
    schemaVersion: 2,
    savedAt: Date.now(),
    videoPath,
    displaySource: videoPath,
    videoDurationS: FIXTURE_DURATION_S,
    activeMatchId: 'all',
    lastMergeGapS: 9,
    analyzeResult: {
      videoPath,
      sourceType: 'local',
      durationS: FIXTURE_DURATION_S,
      width: 320,
      height: 180,
      fps: 5,
      detectedSteamId3: '1890365901',
      detectedName: 'PERF_TEST',
      detectionMethod: 'manual',
      matches: matchDefs.map((m) => ({
        matchId: m.matchId,
        heroId: m.heroId,
        heroName: m.heroName,
        offsetS: 0,
        onsetCalibrated: true,
        durationS: 1200,
        kills: m.kills,
        deaths: m.deaths,
        assists: m.assists,
        clips: [],
      })),
    },
    clips,
  };
}

async function waitForServer(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for server at ${baseUrl}`);
}

async function startTempServer(tempRoot, port) {
  const binDir = path.join(REPO_ROOT, 'bin');
  const env = {
    ...process.env,
    PORT: String(port),
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
  };
  const serverEntry = path.join(tempRoot, 'src', 'server.js');
  const child = spawn(process.execPath, [serverEntry], {
    cwd: tempRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForServer(baseUrl);
  } catch (err) {
    child.kill('SIGKILL');
    throw new Error(`${err.message}\nstderr:\n${stderr}`);
  }
  return { child, baseUrl, getStderr: () => stderr };
}

function stopChild(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function makeThumbTracker(page) {
  const events = [];
  const startTimes = new Map();
  let navStart = Date.now();

  const onRequest = (req) => {
    const url = req.url();
    if (!url.includes('/api/thumb')) return;
    startTimes.set(req, Date.now());
    events.push({ url, phase: 'req', at: Date.now() - navStart });
  };
  const onResponse = (res) => {
    const url = res.url();
    if (!url.includes('/api/thumb')) return;
    const req = res.request();
    const t0 = startTimes.get(req) || Date.now();
    events.push({
      url,
      phase: 'res',
      status: res.status(),
      at: Date.now() - navStart,
      durMs: Date.now() - t0,
    });
  };
  page.on('request', onRequest);
  page.on('response', onResponse);

  return {
    reset() {
      events.length = 0;
      startTimes.clear();
      navStart = Date.now();
    },
    getRequests() {
      return events.filter((e) => e.phase === 'req');
    },
    getResponses() {
      return events.filter((e) => e.phase === 'res');
    },
    detach() {
      page.off('request', onRequest);
      page.off('response', onResponse);
    },
  };
}

function canonicalThumbKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.pathname}?${u.searchParams.toString()}`;
  } catch {
    return rawUrl;
  }
}

async function waitForVisibleThumbs(page, timeoutMs = 15000) {
  const start = Date.now();
  await page.waitForSelector('.clip-card', { timeout: 10000 });
  await page.waitForTimeout(300);
  const info = await page.evaluate(async (deadlineMs) => {
    const bar = document.getElementById('exportBar');
    const visibleBottom = bar ? bar.getBoundingClientRect().top : window.innerHeight;
    const cards = Array.from(document.querySelectorAll('.clip-card'));
    const visibleImgs = cards
      .filter((card) => {
        const r = card.getBoundingClientRect();
        return r.bottom > 0 && r.top < visibleBottom;
      })
      .map((card) => card.querySelector('.clip-thumb-img'))
      .filter(Boolean);

    const end = Date.now() + deadlineMs;
    while (Date.now() < end) {
      const done = visibleImgs.every((img) => img.complete && img.naturalWidth > 0);
      if (done && visibleImgs.length > 0) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    const loaded = visibleImgs.filter((img) => img.complete && img.naturalWidth > 0).length;
    const failed = visibleImgs.filter((img) => img.complete && img.naturalWidth === 0).length;
    return {
      totalCards: cards.length,
      visibleCards: visibleImgs.length,
      visibleLoaded: loaded,
      visibleFailed: failed,
    };
  }, timeoutMs);
  return { ...info, elapsedMs: Date.now() - start };
}

async function scrollAndVerifyAllThumbs(page, expectedCount) {
  const step = 500;
  const maxScroll = await page.evaluate(() => document.documentElement.scrollHeight);
  for (let y = 0; y <= maxScroll + step; y += step) {
    await page.evaluate((pos) => window.scrollTo(0, pos), y);
    await page.waitForTimeout(160);
  }
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(300);

  const deadline = Date.now() + 25000;
  let last = null;
  while (Date.now() < deadline) {
    last = await page.evaluate((exp) => {
      const imgs = Array.from(document.querySelectorAll('.clip-thumb-img'));
      const withSrc = imgs.filter((i) => i.hasAttribute('src')).length;
      const loaded = imgs.filter((i) => i.complete && i.naturalWidth > 0).length;
      const broken = imgs.filter(
        (i) => i.style.display === 'none' || (i.hasAttribute('src') && i.complete && i.naturalWidth === 0),
      ).length;
      const empty = imgs.filter((i) => !i.hasAttribute('src') && !i.complete).length;
      return { total: imgs.length, withSrc, loaded, broken, empty, ok: imgs.length === exp && loaded === exp };
    }, expectedCount);
    if (last.ok) break;
    await page.evaluate(() => {
      const pending = document.querySelector('.clip-thumb-img:not([src])');
      if (pending) pending.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(250);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);
  return last;
}

async function checkPreviewMarkerSeek(page) {
  const firstMultiCard = page.locator('.clip-card:has(.badge-multi-inline.k2)').first();
  const targetCard = (await firstMultiCard.count()) > 0 ? firstMultiCard : page.locator('.clip-card').first();
  await targetCard.scrollIntoViewIfNeeded();
  await targetCard.locator('[data-action="preview"]').first().click();
  await page.waitForSelector('#previewModal:not([hidden])', { timeout: 5000 });

  const metaReady = await page.evaluate(async () => {
    const v = document.getElementById('previewVideo');
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      if (v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0) {
        return { ok: true, duration: v.duration, readyState: v.readyState };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: false, duration: v?.duration || 0, readyState: v?.readyState || 0 };
  });

  if (!metaReady.ok) {
    await page.keyboard.press('Escape');
    return { checked: false, reason: `video metadata not ready (readyState=${metaReady.readyState})` };
  }

  const markerCount = await page.locator('#previewScrubberMarkers .scrubber-marker').count();
  if (markerCount === 0) {
    await page.keyboard.press('Escape');
    return { checked: false, reason: 'no scrubber markers rendered' };
  }

  await page.evaluate(() => {
    const v = document.getElementById('previewVideo');
    if (v) v.pause();
  });

  const marker = page.locator('#previewScrubberMarkers .scrubber-marker').last();
  const expectedSeekS = Number(await marker.getAttribute('data-seek-s'));
  await marker.click();

  const seekResult = await page.evaluate(async (target) => {
    const v = document.getElementById('previewVideo');
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      if (v && !v.seeking && Math.abs(v.currentTime - target) <= 0.15) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const actual = v ? v.currentTime : NaN;
    return { actual, target, delta: Math.abs(actual - target) };
  }, expectedSeekS);

  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);

  return {
    checked: true,
    markerCount,
    targetS: Number(seekResult.target.toFixed(2)),
    actualS: Number(seekResult.actual.toFixed(2)),
    deltaS: Number(seekResult.delta.toFixed(3)),
    pass: Number.isFinite(seekResult.delta) && seekResult.delta <= 0.15,
  };
}

async function runViewportSuite(browser, baseUrl, session, vp) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await context.addInitScript(
    ({ sessionKey, prefsKey, sessionObj }) => {
      try {
        localStorage.setItem(sessionKey, JSON.stringify(sessionObj));
        localStorage.setItem(prefsKey, JSON.stringify({ sortMode: 'time', preset: 'blur_bg' }));
      } catch {
        // ignore
      }
    },
    { sessionKey: SESSION_KEY, prefsKey: PREFS_KEY, sessionObj: session },
  );

  const tracker = makeThumbTracker(page);
  const failures = [];

  try {
    // 1. Initial load
    tracker.reset();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const vis = await waitForVisibleThumbs(page);
    const initReqs = tracker.getRequests();
    const initRes = tracker.getResponses();
    const initKeys = new Set(initReqs.map((r) => canonicalThumbKey(r.url)));
    const firstThumbMs = initRes.length ? Math.min(...initRes.map((r) => r.at)) : null;
    const viewportDoneMs = initRes.length ? Math.max(...initRes.map((r) => r.at)) : null;
    const maxAllowedInit = Math.max(vis.visibleCards + 4, Math.ceil(vis.visibleCards * 1.5));
    if (initReqs.length > maxAllowedInit) {
      failures.push(`initial thumb storm: ${initReqs.length} reqs for ${vis.visibleCards} visible cards`);
    }
    if (vis.visibleFailed > 0) failures.push(`visible thumbs failed on load: ${vis.visibleFailed}`);
    if (vis.totalCards !== CLIP_COUNT) failures.push(`expected ${CLIP_COUNT} cards, got ${vis.totalCards}`);

    // 2. Reload check — verify 0 shifted/redundant thumb URLs
    tracker.reset();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForVisibleThumbs(page);
    const reloadReqs = tracker.getRequests();
    const reloadRes = tracker.getResponses();
    const reloadKeys = reloadReqs.map((r) => canonicalThumbKey(r.url));
    const shiftedKeys = [...new Set(reloadKeys.filter((k) => !initKeys.has(k)))];
    const reloadAvgMs = reloadRes.length
      ? Math.round(reloadRes.reduce((s, r) => s + r.durMs, 0) / reloadRes.length)
      : 0;
    if (shiftedKeys.length > 0) {
      failures.push(`reload shifted/new thumb URLs: ${shiftedKeys.length} (${shiftedKeys[0]})`);
    }

    // 3. Toggle sort (По времени -> По крутизне -> По времени)
    const seenKeys = new Set([...initKeys, ...reloadKeys]);
    tracker.reset();
    await page.locator('#sortGroup .seg-btn[data-value="score"]').click();
    await page.waitForTimeout(450);
    await page.locator('#sortGroup .seg-btn[data-value="time"]').click();
    await page.waitForTimeout(450);
    const sortReqs = tracker.getRequests();
    const sortDupes = sortReqs.filter((r) => seenKeys.has(canonicalThumbKey(r.url)));
    if (sortDupes.length > 0) {
      failures.push(`duplicate /api/thumb requests on sort toggle: ${sortDupes.length}`);
    }

    // 4. Scroll through all 51 cards
    const scrollInfo = await scrollAndVerifyAllThumbs(page, CLIP_COUNT);
    if (!scrollInfo.ok || scrollInfo.broken > 0 || scrollInfo.empty > 0) {
      failures.push(
        `not all thumbs loaded after scroll: loaded=${scrollInfo.loaded}/${scrollInfo.total}, broken=${scrollInfo.broken}, empty=${scrollInfo.empty}`,
      );
    }

    // 5. Preview marker seek check
    const markerInfo = await checkPreviewMarkerSeek(page);
    if (markerInfo.checked && !markerInfo.pass) {
      failures.push(
        `marker seek delta too large: target=${markerInfo.targetS}s actual=${markerInfo.actualS}s delta=${markerInfo.deltaS}s`,
      );
    }

    // 6. Errors & overflow
    if (consoleErrors.length > 0) failures.push(`console errors: ${consoleErrors.join(' | ')}`);
    if (pageErrors.length > 0) failures.push(`page errors: ${pageErrors.join(' | ')}`);

    const ov = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
    }));
    if (ov.scrollW > ov.clientW) failures.push(`horizontal overflow: ${ov.scrollW} > ${ov.clientW}`);

    return {
      scenario: `vp:${vp.name}`,
      pass: failures.length === 0,
      details: `vis=${vis.visibleCards} init=${initReqs.length} first=${firstThumbMs ?? '-'}ms vp=${viewportDoneMs ?? '-'}ms reload=${reloadReqs.length}/shift=${shiftedKeys.length}/${reloadAvgMs}ms sort=${sortReqs.length}/dup=${sortDupes.length} all=${scrollInfo.loaded}/${scrollInfo.total} marker=${markerInfo.checked ? `${markerInfo.deltaS}s` : 'skip'} ov=${ov.scrollW}/${ov.clientW} err=${consoleErrors.length}/${pageErrors.length}`,
      failures,
    };
  } finally {
    tracker.detach();
    await context.close();
  }
}

// Phase 2 Scenario A: Slow Twitch VOD HLS segments vs fast thumbnails + cache hit + abort cleanup
async function runSlowTwitchVodThumbTest(tempRoot) {
  const hlsDir = path.join(tempRoot, 'hls');
  createFixtureHls(hlsDir);
  const m3u8Text = await fsp.readFile(path.join(hlsDir, 'index.m3u8'), 'utf8');
  const segHits = new Map();

  const mockSrv = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const p = reqUrl.pathname;
    if (p === '/gql') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            video: {
              id: '123456',
              title: 'Mock VOD',
              lengthSeconds: 24,
              createdAt: '2026-01-01T00:00:00Z',
              publishedAt: '2026-01-01T00:00:00Z',
              status: 'RECORDED',
              broadcastType: 'ARCHIVE',
              owner: { login: 'mock', displayName: 'Mock' },
              game: { name: 'Deadlock' },
            },
            videoPlaybackAccessToken: { value: 'tok', signature: 'sig' },
          },
        }),
      );
      return;
    }
    if (p.startsWith('/vod/')) {
      const origin = `http://127.0.0.1:${mockSrv.address().port}`;
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(
        `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=320x180,FRAME-RATE=10\n${origin}/hls/index.m3u8\n`,
      );
      return;
    }
    if (p === '/hls/index.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(m3u8Text);
      return;
    }
    if (p.startsWith('/hls/seg_')) {
      const name = path.basename(p);
      segHits.set(name, (segHits.get(name) || 0) + 1);
      // Inject 400ms delay on seg_000 and seg_001; 20ms on seg_002..seg_005
      const delayMs = name === 'seg_000.ts' || name === 'seg_001.ts' ? 400 : 20;
      await new Promise((r) => setTimeout(r, delayMs));
      const buf = await fsp.readFile(path.join(hlsDir, name));
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      res.end(buf);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockPort = mockSrv.address().port;

  // Spawn isolated Node worker importing tempRoot/src/exporter.js with fetch rerouted to local mock HLS.
  const workerScript = `
    import { createRequire } from 'node:module';
    const mockOrigin = ${JSON.stringify(`http://127.0.0.1:${mockPort}`)};
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) => {
      const raw = typeof input === 'string' ? input : input.url;
      let target = raw;
      if (raw.includes('gql.twitch.tv/gql')) target = mockOrigin + '/gql';
      else if (raw.includes('usher.ttvnw.net/vod/')) target = mockOrigin + '/vod/123456.m3u8';
      return origFetch(target, init);
    };
    const { generateThumbnail } = await import('./src/exporter.js');
    const vodId = '123456';
    const vodUrl = 'https://www.twitch.tv/videos/' + vodId;

    const t0 = Date.now();
    // Kick off 2 slow segments (t=1s -> seg_000, t=5s -> seg_001) and 2 fast segments (t=10s -> seg_002, t=14s -> seg_003) concurrently
    const timed = (label, timeS) =>
      generateThumbnail({
        videoPath: vodUrl,
        cacheKeyBase: 'twitch|' + vodId,
        timeS,
        width: 320,
        isRemote: true,
        vodId,
      }).then((outPath) => ({ label, ms: Date.now() - t0, file: outPath || '' }));
    const results = await Promise.all([
      timed('slow0', 1.0),
      timed('slow1', 5.0),
      timed('fast2', 10.0),
      timed('fast3', 14.0),
    ]);

    // Repeat fast2 to verify thumbnail cache hit (should not re-hit segment server)
    const tCache = Date.now();
    await generateThumbnail({
      videoPath: vodUrl,
      cacheKeyBase: 'twitch|' + vodId,
      timeS: 10.0,
      width: 320,
      isRemote: true,
      vodId,
    });
    const cacheMs = Date.now() - tCache;

    // Abort check on a fresh uncached segment (t=18s -> seg_004)
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 5);
    let abortedCode = null;
    try {
      await generateThumbnail({
        videoPath: vodUrl,
        cacheKeyBase: 'twitch|' + vodId,
        timeS: 18.0,
        width: 320,
        isRemote: true,
        vodId,
        signal: ac.signal,
      });
    } catch (err) {
      abortedCode = typeof err?.code === 'string' ? err.code : err?.name || String(err?.code ?? 'ERR');
    }

    console.log(JSON.stringify({ results, cacheMs, abortedCode }));
  `;

  try {
    const out = await new Promise((resolve, reject) => {
      const binDir = path.join(REPO_ROOT, 'bin');
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], {
        cwd: tempRoot,
        env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));
      child.on('exit', (code) => {
        if (code !== 0) reject(new Error(`HLS worker exit ${code}: ${stderr || stdout}`));
        else resolve(stdout.trim());
      });
    });

    const data = JSON.parse(out.split(/\r?\n/).pop());
    const byLabel = Object.fromEntries(data.results.map((r) => [r.label, r]));
    const failures = [];
    const fastMax = Math.max(byLabel.fast2.ms, byLabel.fast3.ms);
    const slowMin = Math.min(byLabel.slow0.ms, byLabel.slow1.ms);

    // Check fast thumbnails are not stalled behind slow 400ms segments
    if (fastMax > slowMin + 120) {
      failures.push(`fast thumbs stalled behind slow segments: fastMax=${fastMax}ms slowMin=${slowMin}ms`);
    }
    if ((segHits.get('seg_002.ts') || 0) !== 1) {
      failures.push(`expected 1 fetch for seg_002.ts (cache hit on repeat), got ${segHits.get('seg_002.ts') || 0}`);
    }
    if (data.abortedCode !== 'JOB_CANCELLED' && data.abortedCode !== 'AbortError') {
      failures.push(`expected JOB_CANCELLED/AbortError on aborted thumb, got ${data.abortedCode}`);
    }

    return {
      scenario: 'slow-twitch-hls',
      pass: failures.length === 0,
      details: `slow=${byLabel.slow0.ms}/${byLabel.slow1.ms}ms fast=${byLabel.fast2.ms}/${byLabel.fast3.ms}ms repeat=${data.cacheMs}ms seg2Hits=${segHits.get('seg_002.ts') || 0} abort=${data.abortedCode}`,
      failures,
    };
  } finally {
    mockSrv.close();
  }
}

// Phase 2 Scenario B: Rapid preview clip switching A -> B -> A with delayed stale /api/preview/markers
async function runPreviewMarkerRaceTest(browser, baseUrl, session) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await context.addInitScript(
    ({ sessionKey, prefsKey, sessionObj }) => {
      localStorage.setItem(sessionKey, JSON.stringify(sessionObj));
      localStorage.setItem(prefsKey, JSON.stringify({ sortMode: 'time', preset: 'blur_bg' }));
    },
    { sessionKey: SESSION_KEY, prefsKey: PREFS_KEY, sessionObj: session },
  );

  let callCount = 0;
  await page.route('**/api/preview/markers', async (route) => {
    const idx = ++callCount;
    const body = JSON.parse(route.request().postData() || '{}');
    const rel = body.markers?.[0]?.relS ?? 5;
    if (idx === 1) {
      // Stale first A — arrives LAST
      await new Promise((r) => setTimeout(r, 700));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, ready: true, cached: false, markers: [{ relS: 1.11, snapped: true, deltaS: -4.89 }] }),
      });
    } else if (idx === 2) {
      // Stale B — arrives second
      await new Promise((r) => setTimeout(r, 450));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, ready: true, cached: false, markers: [{ relS: 2.22, snapped: true, deltaS: -3.78 }] }),
      });
    } else {
      // Fresh second A — arrives FIRST
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, ready: true, cached: false, markers: [{ relS: Math.min(8.0, rel + 1.25), snapped: true, deltaS: 1.25 }] }),
      });
    }
  });

  const failures = [];
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.clip-card', { timeout: 10000 });

    // Open clip A (index 1, non-multi)
    await page.locator('.clip-card').nth(1).locator('[data-action="preview"]').first().click();
    await page.waitForSelector('#previewModal:not([hidden])');
    await page.waitForTimeout(180);

    // Rapid switch A -> B -> A
    await page.locator('#previewNextBtn').click();
    await page.waitForTimeout(180);
    await page.locator('#previewPrevBtn').click();

    // Wait for all delayed stale routes to settle
    await page.waitForTimeout(1050);

    const state = await page.evaluate(() => {
      const wrap = document.getElementById('previewScrubberMarkers');
      const markers = Array.from(document.querySelectorAll('#previewScrubberMarkers .scrubber-marker'));
      return {
        isRefining: Boolean(wrap?.classList.contains('is-refining')),
        count: markers.length,
        seeks: markers.map((m) => Number(m.getAttribute('data-seek-s'))),
        titles: markers.map((m) => m.getAttribute('title') || ''),
      };
    });

    if (state.isRefining) failures.push('scrubber markers stuck in .is-refining');
    if (state.seeks.some((s) => Math.abs(s - 1.11) < 0.05 || Math.abs(s - 2.22) < 0.05)) {
      failures.push(`stale marker overwrote fresh clip A: seeks=${JSON.stringify(state.seeks)}`);
    }
    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      failures.push(`errors: c=${consoleErrors.join(';')} p=${pageErrors.join(';')}`);
    }

    return {
      scenario: 'preview-marker-race',
      pass: failures.length === 0,
      details: `calls=${callCount} refining=${state.isRefining} seeks=${JSON.stringify(state.seeks)}`,
      failures,
    };
  } finally {
    await context.close();
  }
}

// Phase 2 Scenario C: Session reset clears grid immediately, clears localStorage, survives reload
async function runSessionResetTest(browser, baseUrl, session) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await context.addInitScript(
    ({ sessionKey, sessionObj }) => {
      // Only seed on first navigation so reload checks persistence of cleared state
      if (!sessionStorage.getItem('__perf_seeded')) {
        sessionStorage.setItem('__perf_seeded', '1');
        localStorage.setItem(sessionKey, JSON.stringify(sessionObj));
      }
    },
    { sessionKey: SESSION_KEY, sessionObj: session },
  );

  const failures = [];
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.clip-card', { timeout: 10000 });
    const beforeCount = await page.locator('.clip-card').count();
    await page.locator('#resetSessionBtn').click();
    await page.waitForTimeout(150);

    const afterReset = await page.evaluate((key) => ({
      cards: document.querySelectorAll('.clip-card').length,
      gridHidden: Boolean(document.getElementById('clipsGrid')?.hidden),
      emptyVisible: !document.getElementById('emptyState')?.hidden,
      storedSession: localStorage.getItem(key),
    }), SESSION_KEY);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(250);
    const afterReload = await page.evaluate((key) => ({
      cards: document.querySelectorAll('.clip-card').length,
      storedSession: localStorage.getItem(key),
    }), SESSION_KEY);

    if (beforeCount !== CLIP_COUNT) failures.push(`expected ${CLIP_COUNT} before reset, got ${beforeCount}`);
    if (afterReset.cards !== 0 || !afterReset.gridHidden || !afterReset.emptyVisible) {
      failures.push(`reset left stale UI: ${JSON.stringify(afterReset)}`);
    }
    if (afterReset.storedSession !== null) failures.push('localStorage session not cleared on reset');
    if (afterReload.cards !== 0 || afterReload.storedSession !== null) {
      failures.push(`stale cards returned after reload: ${JSON.stringify(afterReload)}`);
    }
    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      failures.push(`errors: c=${consoleErrors.join(';')} p=${pageErrors.join(';')}`);
    }

    return {
      scenario: 'session-reset',
      pass: failures.length === 0,
      details: `before=${beforeCount} afterReset=${afterReset.cards} afterReload=${afterReload.cards} ls=${afterReload.storedSession === null ? 'null' : 'present'}`,
      failures,
    };
  } finally {
    await context.close();
  }
}

// Phase 2 Scenario D: Parallel analysis mock SSE (matches 1 & 2 overlap, finish 2 before 1, start 3)
async function runParallelAnalyzeSseTest(browser, baseUrl, fixtureVideo) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await context.addInitScript(() => {
    window.__mockSseEmit = null;
    class MockEventSource {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.listeners = new Map();
        window.__mockSseEmit = (type, payload) => {
          const list = this.listeners.get(type) || [];
          const evt = { data: JSON.stringify(payload) };
          for (const fn of list) fn(evt);
        };
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      close() {
        this.readyState = 2;
      }
    }
    window.EventSource = MockEventSource;
  });

  await page.route('**/api/analyze', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ jobId: 'mock_parallel_job' }),
    });
  });

  const makeMatch = (idx, id, hero) => ({
    matchId: id,
    heroId: idx + 1,
    heroName: hero,
    offsetS: 0,
    onsetCalibrated: true,
    durationS: 1200,
    kills: 10,
    deaths: 2,
    assists: 5,
    clips: [
      {
        id: `m_${id}_0`,
        matchId: id,
        heroName: hero,
        gameTimeS: 60 + idx * 100,
        gameClock: `0${idx + 1}:00`,
        vodEventS: 12 + idx * 15,
        vodStartS: 6 + idx * 15,
        vodEndS: 15 + idx * 15,
        killCount: 1,
        multiLabel: '1K',
        score: 40 + idx * 5,
        tags: [],
        victims: [{ accountId: 1, heroId: 2, heroName: 'Kelvin', gameTimeS: 60 + idx * 100 }],
        selected: true,
      },
    ],
  });

  const failures = [];
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.fill('#videoPathInput', fixtureVideo);
    await page.locator('#analyzeBtn').click();
    await page.waitForFunction(() => typeof window.__mockSseEmit === 'function', { timeout: 5000 });

    const snap = () =>
      page.evaluate(() => ({
        hidden: Boolean(document.getElementById('progressPanel')?.hidden),
        msg: document.getElementById('progressMessage')?.textContent || '',
        count: document.getElementById('progressCount')?.textContent || '',
        bannerHidden: Boolean(document.getElementById('apiBanner')?.hidden),
        tabs: Array.from(document.querySelectorAll('#matchTabs .match-tab .match-tab-title')).map((e) => e.textContent),
        cards: document.querySelectorAll('.clip-card').length,
      }));

    // Step 1: Matches 1 & 2 overlapping + seed a visible warning banner before match_done
    await page.evaluate(() => {
      const banner = document.getElementById('apiBanner');
      const title = document.getElementById('apiBannerTitle');
      const body = document.getElementById('apiBannerBody');
      if (title) title.textContent = 'Предупреждение:';
      if (body) body.textContent = 'Тест сохранения баннера';
      if (banner) banner.hidden = false;
      window.__mockSseEmit('progress', {
        stage: 'match',
        percent: 20,
        current: 0,
        total: 3,
        message: 'Анализ: Матч 1, Матч 2',
      });
    });
    const s0 = await snap();

    // Step 2: Finish match 2 BEFORE match 1, then start match 3
    await page.evaluate(({ m2, videoPath }) => {
      window.__mockSseEmit('match_done', { index: 1, result: { videoPath, sourceType: 'local', durationS: 120, matches: [m2] } });
      window.__mockSseEmit('progress', {
        stage: 'match',
        percent: 50,
        current: 1,
        total: 3,
        message: 'Анализ: Матч 1, Матч 3',
      });
    }, { m2: makeMatch(1, 7002, 'Haze'), videoPath: fixtureVideo });
    const s1 = await snap();

    // Step 3: Finish match 1
    await page.evaluate(({ m1, videoPath }) => {
      window.__mockSseEmit('match_done', { index: 0, result: { videoPath, sourceType: 'local', durationS: 120, matches: [m1] } });
      window.__mockSseEmit('progress', {
        stage: 'match',
        percent: 80,
        current: 2,
        total: 3,
        message: 'Анализ: Матч 3',
      });
    }, { m1: makeMatch(0, 7001, 'Abrams'), videoPath: fixtureVideo });
    const s2 = await snap();

    // Step 4: Finish match 3 and complete job (no warning -> banner should now hide)
    await page.evaluate(({ m1, m2, m3, videoPath }) => {
      window.__mockSseEmit('match_done', { index: 2, result: { videoPath, sourceType: 'local', durationS: 120, matches: [m3] } });
      window.__mockSseEmit('progress', { stage: 'match', percent: 95, current: 3, total: 3, message: 'Финализация…' });
      window.__mockSseEmit('done', { result: { videoPath, sourceType: 'local', durationS: 120, matches: [m1, m2, m3] } });
    }, { m1: makeMatch(0, 7001, 'Abrams'), m2: makeMatch(1, 7002, 'Haze'), m3: makeMatch(2, 7003, 'Wraith'), videoPath: fixtureVideo });
    const s3 = await snap();

    const counts = [s0.count, s1.count, s2.count];
    if (!s0.msg.includes('Матч 1') || !s0.msg.includes('Матч 2')) {
      failures.push(`overlapping matches not shown: "${s0.msg}"`);
    }
    if (s0.count !== 'Завершено 0 из 3' || s1.count !== 'Завершено 1 из 3' || s2.count !== 'Завершено 2 из 3') {
      failures.push(`non-monotonic progress counts: ${JSON.stringify(counts)}`);
    }
    if (s1.bannerHidden || s2.bannerHidden) {
      failures.push(`#apiBanner hidden prematurely on partial match_done: s1=${s1.bannerHidden} s2=${s2.bannerHidden}`);
    }
    if (!s3.bannerHidden) {
      failures.push('#apiBanner remained visible after final done without warning');
    }
    // Check out-of-order match_done kept tabs sorted by matchIndex (Abrams before Haze before Wraith)
    const tabOrder = s3.tabs.slice(1).join(',');
    if (tabOrder !== 'Abrams,Haze,Wraith') {
      failures.push(`match tabs out of order after out-of-order SSE: "${tabOrder}"`);
    }
    if (s3.cards !== 3) failures.push(`expected 3 final cards, got ${s3.cards}`);
    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      failures.push(`errors: c=${consoleErrors.join(';')} p=${pageErrors.join(';')}`);
    }

    return {
      scenario: 'parallel-sse-progress',
      pass: failures.length === 0,
      details: `counts=[${counts.join(' -> ')}] banner=[${s0.bannerHidden},${s1.bannerHidden},${s2.bannerHidden}->${s3.bannerHidden}] tabs=[${tabOrder}] cards=${s3.cards}`,
      failures,
    };
  } finally {
    await context.close();
  }
}

async function main() {
  const { chromium } = loadPlaywright();
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'deadlock-perf-'));
  let server = null;
  let browser = null;

  try {
    await copyAppToTemp(tempRoot);
    const fixtureVideo = path.join(tempRoot, 'fixture.mp4');
    createFixtureVideo(fixtureVideo);
    const session = buildSeededSession(fixtureVideo);
    const port = await getFreePort();
    server = await startTempServer(tempRoot, port);

    browser = await chromium.launch({ headless: true });
    const results = [];
    for (const vp of VIEWPORTS) {
      results.push(await runViewportSuite(browser, server.baseUrl, session, vp));
    }
    results.push(await runSlowTwitchVodThumbTest(tempRoot));
    results.push(await runPreviewMarkerRaceTest(browser, server.baseUrl, session));
    results.push(await runSessionResetTest(browser, server.baseUrl, session));
    results.push(await runParallelAnalyzeSseTest(browser, server.baseUrl, fixtureVideo));

    console.log('\n=== Deadlock Clipper Perf & Phase 2 Bug-Hunt ===');
    console.table(
      results.map((r) => ({
        scenario: r.scenario,
        status: r.pass ? 'PASS' : 'FAIL',
        details: r.details,
      })),
    );

    const anyFailed = results.some((r) => !r.pass);
    if (anyFailed) {
      console.error('\nFailures:');
      for (const r of results) {
        for (const f of r.failures) console.error(`  [${r.scenario}] ${f}`);
      }
      process.exitCode = 1;
    } else {
      console.log('\nALL PHASE 2 CHECKS PASSED');
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await stopChild(server.child);
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[check-perf] fatal:', err?.stack || err);
  process.exit(1);
});
