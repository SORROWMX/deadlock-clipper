import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { FFMPEG_PATH, ROOT, checkBinariesExist, runRawStdout } from '../src/ffprobe.js';
import { calibrateMatchOffset, detectPlayerByKillBadge } from '../src/auto-detect.js';

test('badge probes merge overlaps, reuse detection and require independent anchors', async t => {
  if (!checkBinariesExist().ffmpegExists) return t.skip('FFmpeg unavailable');
  const dir = await mkdtemp(path.join(ROOT, 'test', 'badges-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'hud.mp4');
  const times = [15, 35, 55, 75, 95];
  const expression = times.map(time => `between(t,${time + 1},${time + 2.2})`).join('+');
  await runRawStdout(FFMPEG_PATH, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=10:d=110',
    '-vf', `drawbox=x=150:y=44:w=20:h=16:color=red:t=fill:enable='${expression}'`,
    '-c:v', 'libx264', '-preset', 'ultrafast', video,
  ]);
  const kills = times.map(gameTimeS => ({ gameTimeS }));
  const badgeCache = new Map();
  const opts = { vodDurationS: 110, badgeCache };
  const check = result => {
    assert.ok(result.onsetCalibrated);
    assert.ok(Math.abs(result.offsetS - 1) <= 0.1);
  };
  const merged = await calibrateMatchOffset(video, kills, 1000, 1055, opts);
  check(merged);
  assert.equal(badgeCache.size, 1);
  assert.equal(merged.totalCheckedKills, 5);
  badgeCache.clear();
  const early = await calibrateMatchOffset(video, kills, 1000, 1055, { ...opts, searchRadiusS: 5 });
  check(early);
  assert.equal(early.totalCheckedKills, 3);
  assert.equal(badgeCache.size, 3);
  badgeCache.clear();
  const detected = await detectPlayerByKillBadge(video, { start_time: 1000, players: [
    { account_id: 123, player_slot: 0 },
    { account_id: 456, player_slot: 1, death_details: times.map(game_time_s => ({
      game_time_s, killer_player_slot: 0,
    })) },
  ] }, 1055, opts);
  assert.equal(detected?.accountId, '123');
  const reads = badgeCache.size;
  assert.ok(reads > 0);
  check(await calibrateMatchOffset(video, kills, 1000, 1055, opts));
  assert.equal(badgeCache.size, reads);
});
