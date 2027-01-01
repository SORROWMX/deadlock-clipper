import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../src/ffprobe.js';
import { mergeKillsIntoClips, resolveOffsetFromTable, findMatchesInVodWindow } from '../src/deadlock-api.js';
import { computePreviewCacheKey, generateThumbnail, clearDirCache, pinCacheFile } from '../src/exporter.js';
import { createPreviewQueue } from '../src/preview-queue.js';
import { createTaskLimiter } from '../src/analysis-pool.js';
import { visualCache, markSampleFailed } from '../src/visual-cache.js';
import { matchPauseTable, isMatchOffsetCalibrated } from '../src/auto-detect.js';
import { alignClipMarkers } from '../src/capcut-export.js';

// Mirrors public/app.js buildThumbUrl(videoPath, vodEventS, imported)
function clientBuildThumbUrl(videoPath, vodEventS, videoDurationS, imported = false) {
  const maxTime = videoDurationS > 0 ? Math.max(0, videoDurationS - 1) : Infinity;
  const time = imported
    ? Math.max(0.5, videoDurationS * 0.4).toFixed(2)
    : Math.round(Math.min(maxTime, Math.max(0, Number(vodEventS || 0) + 0.4)) * 10) / 10;
  return `/api/thumb?videoPath=${encodeURIComponent(videoPath)}&t=${time}&w=480`;
}

// Mirrors public/app.js flushSessionState() + loadSessionState() clip round-trip
function roundTripSessionClip(clip, videoPath, videoDurationS) {
  const { thumbUrl: _thumb, ...serialized } = clip;
  const parsed = JSON.parse(JSON.stringify(serialized));
  const isImported = parsed.matchId === 'clip' || parsed.multiLabel === 'CLIP';
  return {
    ...parsed,
    thumbUrl:
      parsed.thumbUrl ||
      clientBuildThumbUrl(
        videoPath,
        Number.isFinite(parsed.vodEventS) ? parsed.vodEventS : parsed.vodStartS,
        videoDurationS,
        isImported
      ),
  };
}

test('thumb URL is identical before and after session serialization for regular clips (including +0.4s offset and end cap)', () => {
  const videoPath = 'C:\\VOD\\match.mp4';
  const vodDurationS = 1000;
  const [clip] = mergeKillsIntoClips([{ gameTimeS: 100 }], {
    matchId: 123,
    offsetS: 50,
    videoPath,
    prePadS: 6,
    postPadS: 3,
    vodDurationS,
  });

  const restored = roundTripSessionClip(clip, videoPath, vodDurationS);
  assert.equal(restored.vodEventS, 150);
  assert.equal(restored.thumbUrl, clip.thumbUrl);
  assert.ok(clip.thumbUrl.includes('&t=150.4&'));

  // Near end of VOD: both server and client must cap at vodDurationS - 1
  const [endClip] = mergeKillsIntoClips([{ gameTimeS: 949.8 }], {
    matchId: 123,
    offsetS: 50,
    videoPath,
    prePadS: 6,
    postPadS: 3,
    vodDurationS,
  });
  const restoredEnd = roundTripSessionClip(endClip, videoPath, vodDurationS);
  assert.equal(restoredEnd.thumbUrl, endClip.thumbUrl);
  assert.ok(endClip.thumbUrl.includes('&t=999&'));
});

test('thumb URL matches for imported twitch_clip before and after session round-trip', () => {
  const videoPath = 'C:\\VOD\\clip_slug.mp4';
  const durationS = 27.5;
  const serverThumb = `/api/thumb?videoPath=${encodeURIComponent(videoPath)}&t=${Math.max(0.5, durationS * 0.4).toFixed(2)}&w=480`;
  const imported = {
    id: 'twclip_abc',
    matchId: 'clip',
    multiLabel: 'CLIP',
    vodStartS: 0,
    vodEndS: durationS,
    vodEventS: Math.round((durationS / 2) * 10) / 10,
    thumbUrl: serverThumb,
  };
  const restored = roundTripSessionClip(imported, videoPath, durationS);
  assert.equal(restored.thumbUrl, serverThumb);
});

test('preview cache key is symmetric for identical clip bounds and sensitive to pad/source changes', async t => {
  const dir = await mkdtemp(path.join(ROOT, 'test', 'inv-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.mp4');
  await writeFile(file, '0123456789');

  const k1 = await computePreviewCacheKey({ videoPath: file, startS: 10.2, endS: 23.8, padS: 0 });
  const k2 = await computePreviewCacheKey({ videoPath: path.resolve(file), startS: 10.2, endS: 23.8, padS: 0 });
  const kPad = await computePreviewCacheKey({ videoPath: file, startS: 10.2, endS: 23.8, padS: 1 });
  const kEq = await computePreviewCacheKey({ videoPath: file, startS: 9.2, endS: 24.8, padS: 0 });

  assert.equal(k1.key, k2.key);
  assert.equal(kPad.key, kEq.key, 'padS=1 around [10.2, 23.8] must share cache key with [9.2, 24.8]');
  assert.notEqual(k1.key, kPad.key);

  // Remote Twitch cache keys must ignore signed URL drift when cacheKeyBase is stable
  const r1 = await computePreviewCacheKey({
    videoPath: 'https://cdn.example/a.m3u8?sig=1',
    cacheKeyBase: 'twitch|2970488802',
    startS: 100,
    endS: 112,
    isRemote: true,
  });
  const r2 = await computePreviewCacheKey({
    videoPath: 'https://cdn.example/b.m3u8?sig=2',
    cacheKeyBase: 'twitch|2970488802',
    startS: 100,
    endS: 112,
    isRemote: true,
  });
  assert.equal(r1.key, r2.key);
});

test('clip bounds and CapCut marker offsets stay consistent across multiple pauses inside one multi-kill', () => {
  const pauses = matchPauseTable([
    { game_time_s: 100, pause_duration_s: 0 },
    { game_time_s: 100, pause_duration_s: 12 },
    { game_time_s: 104, pause_duration_s: 5 },
  ]);
  const baseOffsetS = 300;
  const offsetTable = pauses.map(p => ({ ...p, offsetS: p.offsetS + baseOffsetS }));
  const [clip] = mergeKillsIntoClips(
    [{ gameTimeS: 98 }, { gameTimeS: 102 }, { gameTimeS: 106 }],
    {
      matchId: 777,
      offsetS: baseOffsetS,
      offsetTable,
      prePadS: 6,
      postPadS: 3,
      mergeGapS: 9,
      vodDurationS: 2000,
    }
  );

  // Offsets: 98 -> 300 (398), 102 -> 312 (414), 106 -> 317 (423)
  assert.deepEqual(clip.victims.map(v => v.vodEventS), [398, 414, 423]);
  assert.equal(clip.vodEventS, 398);
  assert.equal(clip.vodLastEventS, 423);
  assert.equal(clip.vodStartS, 392);
  assert.equal(clip.vodEndS, 426);
  assert.equal(clip.killCount, 3);
  assert.equal(clip.multiLabel, '3K');

  // CapCut relative marker positions derive cleanly from victim.vodEventS - clip.vodStartS
  const relMarkers = clip.victims.map(v => ({ _relS: v.vodEventS - clip.vodStartS }));
  assert.deepEqual(relMarkers.map(m => m._relS), [6, 22, 31]);

  const aligned = alignClipMarkers(relMarkers, [6.2, 22.1, 31.3], clip.vodEndS - clip.vodStartS);
  assert.deepEqual(aligned.map(m => m._snapped), [true, true, true]);
  assert.deepEqual(aligned.map(m => m._relS), [6.2, 22.1, 31.3]);
});

test('preview queue keeps one playback slot free during slow background prefetch burst and recovers after abort', async () => {
  const request = createPreviewQueue({ concurrency: 2, maxWaiting: 4 });
  const bgAbort1 = new AbortController();
  const bgAbort2 = new AbortController();
  let releaseBg;
  const bgGate = new Promise(resolve => { releaseBg = resolve; });
  let bgStarted = 0;

  const bg1 = request('bg1', async signal => {
    bgStarted++;
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      bgGate.then(resolve);
    });
    return 'bg1';
  }, { background: true, signal: bgAbort1.signal });

  // Second background task must stay queued because concurrency-1 is reserved for active viewer playback
  const bg2 = request('bg2', async () => {
    bgStarted++;
    return 'bg2';
  }, { background: true, signal: bgAbort2.signal });

  await Promise.resolve();
  assert.equal(bgStarted, 1, 'second speculative background job must not steal the reserved viewer slot');

  // Foreground viewer request must run immediately even while bg1 is blocked
  const fgResult = await request('fg', async () => 'fg-ready', {
    background: false,
    signal: new AbortController().signal,
  });
  assert.equal(fgResult, 'fg-ready');

  // Abort bg1 -> bg2 proceeds and queue remains healthy
  bgAbort1.abort();
  await assert.rejects(bg1);
  assert.equal(await bg2, 'bg2');
  assert.equal(bgStarted, 2);
  releaseBg();
});

test('task limiter isolates waiting aborts and never deadlocks remaining slots', async () => {
  const limit = createTaskLimiter(1);
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });

  const first = limit(async () => {
    await gate;
    return 'first';
  });

  const cancelledAc = new AbortController();
  const queuedCancelled = limit(async () => 'never', cancelledAc.signal);
  const third = limit(async () => 'third');

  cancelledAc.abort();
  await assert.rejects(queuedCancelled, { code: 'JOB_CANCELLED' });

  releaseFirst();
  assert.equal(await first, 'first');
  assert.equal(await third, 'third');
});

test('visualCache never persists failed samples and invalidates on source metadata or dependency change', async t => {
  const cacheDir = await mkdtemp(path.join(ROOT, 'test', 'inv-vc-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));

  let hits = 0;
  let calls = 0;
  const runScan = (video, deps, fail = false, refresh = false) =>
    visualCache(video, { cacheDir, refresh, onHit: () => { hits++; } })(
      'timing',
      deps,
      v => Array.isArray(v?.rows),
      async () => {
        calls++;
        if (fail) markSampleFailed();
        return { rows: [calls] };
      }
    );

  const baseVideo = { path: 'sample.mp4', sizeBytes: 100, mtimeMs: 10, durationS: 60, vodStartUtcS: 1000, width: 1280, height: 720, fps: 60 };
  assert.deepEqual(await runScan(baseVideo, [1, 2], true), { rows: [1] });
  assert.deepEqual(await runScan(baseVideo, [1, 2], false), { rows: [2] });
  assert.equal(hits, 0, 'failed sample must not populate cache');

  assert.deepEqual(await runScan(baseVideo, [1, 2], false), { rows: [2] });
  assert.equal(hits, 1, 'successful sample must hit cache');

  // Invalidations: width change, dependency change, explicit refresh
  assert.deepEqual(await runScan({ ...baseVideo, width: 1920 }, [1, 2]), { rows: [3] });
  assert.deepEqual(await runScan({ ...baseVideo, width: 1920 }, [1, 3]), { rows: [4] });
  assert.deepEqual(await runScan({ ...baseVideo, width: 1920 }, [1, 3], false, true), { rows: [5] });
  assert.equal(hits, 1);
});

test('pinCacheFile prevents cache clearing until all concurrent readers release', async t => {
  const dir = await mkdtemp(path.join(ROOT, 'test', 'inv-pin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'thumb.jpg');
  await writeFile(target, 'jpeg-bytes');

  const rel1 = pinCacheFile(target);
  const rel2 = pinCacheFile(target);
  assert.equal((await clearDirCache(dir, ['.jpg'])).files, 0);
  assert.equal(await readFile(target, 'utf8'), 'jpeg-bytes');

  rel1();
  rel1(); // idempotent double release must not unpin rel2
  assert.equal((await clearDirCache(dir, ['.jpg'])).files, 0);

  rel2();
  assert.equal((await clearDirCache(dir, ['.jpg'])).files, 1);
});

test('generateThumbnail aborts cleanly when reader signal is already aborted', async t => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    generateThumbnail({ videoPath: 'nonexistent.mp4', timeS: 1, width: 480, signal: ac.signal }),
    { code: 'JOB_CANCELLED' }
  );
});

test('resolveOffsetFromTable handles unsorted/empty tables safely', () => {
  assert.equal(resolveOffsetFromTable(null, 42, 100), 42);
  assert.equal(resolveOffsetFromTable([], 42, 100), 42);
  const table = [
    { fromGameTimeS: 0, offsetS: 10 },
    { fromGameTimeS: 500, offsetS: 25 },
  ];
  assert.equal(resolveOffsetFromTable(table, 0, 100), 10);
  assert.equal(resolveOffsetFromTable(table, 0, 500), 25);
  assert.equal(resolveOffsetFromTable(table, 0, 999), 25);
});

test('isMatchOffsetCalibrated distinguishes visual death-banner pauses from raw API match_pauses', () => {
  const twoRowTable = [{ fromGameTimeS: 0, offsetS: 300 }, { fromGameTimeS: 738, offsetS: 313 }];
  const oneRowTable = [{ fromGameTimeS: 0, offsetS: 300 }];
  assert.equal(isMatchOffsetCalibrated({ calibrated: true }, oneRowTable, 'match_pauses'), true);
  assert.equal(isMatchOffsetCalibrated({ calibrated: false }, twoRowTable, 'match_pauses'), false);
  assert.equal(isMatchOffsetCalibrated({ calibrated: false }, twoRowTable, 'pause_aware_death_banner'), true);
  assert.equal(isMatchOffsetCalibrated({ calibrated: false }, oneRowTable, 'pause_aware_death_banner'), false);
});

test('generateThumbnail normalizes remote fetch AbortError to JOB_CANCELLED', async t => {
  const origFetch = globalThis.fetch;
  const ac = new AbortController();
  globalThis.fetch = async (_url, opts) => {
    setTimeout(() => ac.abort(), 5);
    await new Promise((_, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(Object.assign(new DOMException('aborted', 'AbortError'))), { once: true });
    });
  };
  t.after(() => { globalThis.fetch = origFetch; });
  await assert.rejects(
    generateThumbnail({
      videoPath: 'https://www.twitch.tv/videos/999999999',
      cacheKeyBase: 'twitch|999999999',
      timeS: 10,
      width: 480,
      isRemote: true,
      vodId: '999999999',
      signal: ac.signal,
    }),
    { code: 'JOB_CANCELLED' }
  );
});

test('findMatchesInVodWindow excludes matches that finished before the VOD started', () => {
  const vodStart = 1_798_757_658;
  const vodDur = 9_581;
  const history = [
    // Ended 816s before the stream began (real case: Viscous #164132818)
    { match_id: 164132818, start_time: vodStart - 1478, match_duration_s: 662 },
    // Started 20 min before the stream, overlapped 10 min into the stream
    { match_id: 2, start_time: vodStart - 1200, match_duration_s: 1800 },
    // Fully inside the stream
    { match_id: 164190833, start_time: vodStart + 7526, match_duration_s: 1807 },
    // Missing duration metadata, started 30 min before VOD
    { match_id: 4, start_time: vodStart - 1800, match_duration_s: 0 },
  ];
  const ids = findMatchesInVodWindow(history, vodStart, vodDur).map(m => m.match_id);
  assert.deepEqual(ids, [4, 2, 164190833]);
});
