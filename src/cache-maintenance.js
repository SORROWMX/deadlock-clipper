import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, cacheActivity, touchCacheFile } from './ffprobe.js';
import { removeUnusedSegment, clearSegmentMemory } from './twitch-vod.js';
import { evictCacheFile } from './exporter.js';
import { clearApiMemory } from './deadlock-api.js';
import { getSettings } from './settings.js';

const DAY = 86400000;
const MB = 1024 * 1024;
const ages = { clips: 7, previews: 1, thumbs: 7, api: 30, visual: 30 };
const counts = { previews: 30, thumbs: 400 };
export const scopes = ['segments', 'clips', 'previews', 'thumbs', 'api', 'visual', 'temporary'];
const apiName = /^(?:history_\d+|match_\d+|demo_\d+|heroes)\.json$/;
const visualName = /^visual_[a-f0-9]{64}\.json$/;
const clipName = /^[a-zA-Z0-9_-]+\.mp4$/;
const thumbName = /^[0-9a-f]{40}\.jpg$/;
const previewName = /^[0-9a-f]{40}\.mp4$/;
const segmentName = /^\d+\.ts$/;
const sliceName = /^seg_(\d+)_\d+_[0-9a-f]+\.ts$/;
const partial = /^(.+?)(?:\.(\d+))?\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp(?:\.(jpg|mp4)(?:\.part)?)?$/;

function classify(area, name) {
  if (area === 'seg_tmp') {
    const slice = sliceName.exec(name);
    return slice && { scope: 'temporary', pid: Number(slice[1]) };
  }
  const tmp = partial.exec(name);
  const base = tmp?.[1] ?? name;
  if (area === 'render_tmp' && base === 'render' && tmp?.[3] === 'mp4') {
    return { scope: 'temporary', pid: Number(tmp[2]) };
  }
  let scope;
  if (area === 'segments' && segmentName.test(base)) scope = 'segments';
  if (area === 'thumbs' && thumbName.test(base)) scope = 'thumbs';
  if (area === 'previews' && previewName.test(base)) scope = 'previews';
  if (area === 'cache' && apiName.test(base)) scope = 'api';
  if (area === 'cache' && visualName.test(base)) scope = 'visual';
  if (area === 'clips' && (clipName.test(base.replace(/\.json$/, '')) ||
      (tmp?.[3] === 'mp4' && /^[a-zA-Z0-9_-]+$/.test(base)))) scope = 'clips';
  if (area === 'data' && tmp && /^(?:accounts|settings|match-waiting)\.json$/.test(base)) scope = 'temporary';
  if (!scope) return null;
  return tmp ? { scope: 'temporary', pid: Number(tmp[2]) } : { scope };
}

async function entries(dir) {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return [];
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

// Never descend into exports, linked directories, or arbitrary children of the clips folder.
async function inventory(root) {
  const groups = new Map();
  async function visit(area, dir) {
    for (const entry of await entries(dir)) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (area === 'data' && ['cache', 'thumbs', 'previews'].includes(entry.name)) await visit(entry.name, file);
        if (area === 'cache' && ['clips', 'segments', 'seg_tmp', 'render_tmp'].includes(entry.name)) {
          await visit(entry.name === 'segments' ? 'vods' : entry.name, file);
        }
        if (area === 'vods' && /^[\w-]+$/.test(entry.name)) await visit('segments', file);
        continue;
      }
      if (!entry.isFile()) continue;
      const type = classify(area, entry.name);
      if (!type) continue;
      const stat = await fs.lstat(file).catch(() => null);
      if (!stat?.isFile()) continue;
      const key = type.scope === 'clips' ? file.replace(/\.json$/, '') : file;
      const item = groups.get(key) || { ...type, key, time: 0, files: [] };
      item.time = Math.max(item.time, stat.mtimeMs);
      const part = { file, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
      // Remove the video first so a locked clip never loses its metadata.
      if (key === file) item.files.unshift(part);
      else item.files.push(part);
      groups.set(key, item);
    }
  }
  await visit('data', root);
  // A standalone MP4 can be a user's export. Only the downloader writes the sidecar.
  return [...groups.values()].filter(item => item.scope !== 'clips' ||
    item.files.some(part => part.file === item.key + '.json'));
}

function summarize(items, settings) {
  const stats = Object.fromEntries(scopes.map(key => [key, { files: 0, bytes: 0 }]));
  stats.totalBytes = 0;
  stats.maxBytes = settings.totalCacheMaxMb * MB;
  stats.segments.maxBytes = settings.segmentCacheMaxMb * MB;
  for (const item of items) {
    for (const part of item.files) {
      stats[item.scope].files++;
      stats[item.scope].bytes += part.size;
      stats.totalBytes += part.size;
    }
  }
  return stats;
}

function orphan(item, now) {
  // Old builds did not record the owner of JSON and media scratch files.
  if (!item.pid) return now - item.time > DAY;
  try { process.kill(item.pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

export function createCacheMaintenance({ root = DATA_DIR, settings = getSettings, busy = () => false,
  now = Date.now } = {}) {
  const leases = new Map();
  const clips = path.join(root, 'cache', 'clips');
  const previews = path.join(root, 'previews');
  let tail = Promise.resolve(), timer, interval;
  function keepClip(file) {
    if (!file) return;
    const preview = path.dirname(file) === previews && previewName.test(path.basename(file));
    if (!preview && (path.dirname(file) !== clips || !clipName.test(path.basename(file)))) return;
    const time = now();
    if ((leases.get(file) || 0) < time + 90000) void touchCacheFile(preview ? file : file + '.json');
    leases.set(file, time + 120000);
  }

  async function sweep(scope) {
    const items = await inventory(root);
    const stats = summarize(items, settings());
    const cleared = { files: 0, bytes: 0 };
    const time = now();
    for (const [file, until] of leases) if (until <= time) leases.delete(file);
    if (!busy() && (scope === 'all' || scope === 'segments')) clearSegmentMemory();
    if (!busy() && (scope === 'all' || scope === 'api')) clearApiMemory();
    const dirs = new Set();
    const oldest = items.sort((a, b) => a.time - b.time);
    async function remove(item) {
      const { key, scope: kind } = item;
      if (leases.has(key) || busy()) return;
      if (kind === 'temporary' && !orphan(item, time)) return;
      // Revalidate after the asynchronous scan. A read or replacement may have refreshed the entry.
      for (const part of item.files) {
        const st = await fs.lstat(part.file).catch(() => null);
        if (!st || !st.isFile() || st.ino !== part.ino || st.mtimeMs !== part.mtimeMs || st.size !== part.size) return;
      }
      if (leases.has(key) || busy()) return;
      for (const part of item.files) {
        const unlink = kind === 'segments' ? removeUnusedSegment : evictCacheFile;
        if (!await unlink(part.file)) break;
        if (kind === 'segments') dirs.add(path.dirname(part.file));
        cleared.files++;
        cleared.bytes += part.size;
        stats[kind].files--;
        stats[kind].bytes -= part.size;
        stats.totalBytes -= part.size;
      }
    }
    const candidates = [];
    for (const item of oldest) {
      if (busy()) break;
      const kind = item.scope;
      if (scope) {
        if (scope === 'all' || scope === kind) await remove(item);
      } else if (kind === 'temporary' || time - item.time > (ages[kind] ?? Infinity) * DAY ||
          stats[kind].files > (counts[kind] ?? Infinity) ||
          (kind === 'segments' && stats.segments.bytes > stats.segments.maxBytes)) {
        await remove(item);
      } else candidates.push(item);
    }
    for (const item of candidates) {
      if (busy() || stats.totalBytes <= stats.maxBytes) break;
      await remove(item);
    }
    for (const dir of dirs) await fs.rmdir(dir).catch(() => {});
    if (interval && busy()) schedule();
    return cleared;
  }

  function run(scope) {
    const operation = tail.then(() => sweep(scope));
    tail = operation.catch(error => console.warn('Cache cleanup:', error.message));
    return operation;
  }
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (busy()) schedule();
      else void run();
    }, 5000);
    timer.unref();
  }
  function start() {
    if (interval) return;
    cacheActivity.on('write', schedule);
    interval = setInterval(schedule, 5 * 60000);
    interval.unref();
    schedule();
  }
  function stop() {
    cacheActivity.off('write', schedule);
    clearInterval(interval);
    clearTimeout(timer);
    interval = timer = null;
  }
  return { start, stop, keepClip, run, stats: async () => summarize(await inventory(root), settings()) };
}
