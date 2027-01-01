import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { CACHE_DIR, readJsonSafe, writeJsonAtomic } from './ffprobe.js';
import { fetchMatchMetadata, getMatchInfo } from './deadlock-api.js';
import { queries } from './demo-queries.js';
import { createTaskLimiter } from './analysis-pool.js';
import { summarizeDemo, rescore } from './demo-score.js';
import { checkDemoSync } from './demo-sync.js';

const endpoint = 'https://api.deadlock-api.com/v1/matches/demo/query';
const version = 3;
let catalog;

async function request(url, signal, options = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { ...options, redirect:'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
    if (response.ok) return response;
    await response.body?.cancel();
    if (attempt >= 2 || (response.status !== 429 && response.status < 500)) {
      throw new Error('Demo HTTP ' + response.status);
    }
    const retry = response.headers.get('retry-after');
    const delay = Number(retry)*1000 || Date.parse(retry)-Date.now() || 0;
    await wait(Math.max(3000 * (attempt+1), delay), null, {signal});
  }
}

async function unpack(url, signal) {
  if (!/^https:\/\/demo-extracts\.deadlock-api\.com\/[a-f0-9]+-\d+\.ndjson\.zst$/.test(url)) {
    throw new Error('Unexpected demo URL');
  }
  const response = await request(url, signal);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8*1024*1024) throw new Error('Demo result too large');
    chunks.push(chunk);
  }
  const raw = await promisify(zlib.zstdDecompress)(Buffer.concat(chunks), {maxOutputLength:32*1024*1024});
  const data = raw.toString().trim();
  return data ? data.split('\n').map(line => JSON.parse(line)) : [];
}

export async function downloadDemo(matchId, info) {
  if (!zlib.zstdDecompress) throw new Error('Node.js lacks zstd support');
  const signal = AbortSignal.timeout(240000);
  let job = await (await request(endpoint, signal, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({match_id:Number(matchId),queries,format:'ndjson'}),
  })).json();
  const id = job.job_id;
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid demo job');
  // POST returns only the id and status even when a previous extraction is ready.
  if (job.status === 'done') job = await (await request(endpoint+'/'+id, signal)).json();
  while (job.status === 'queued' || job.status === 'running') {
    await wait(4000, null, {signal});
    job = await (await request(endpoint+'/'+id, signal)).json();
  }
  if (job.status !== 'done' || job.job_id !== id || Number(job.match_id) !== Number(matchId) ||
      job.result_urls?.length !== queries.length) throw new Error('Demo unavailable');
  catalog ??= request('https://api.deadlock-api.com/v1/assets/items', AbortSignal.timeout(45000))
    .then(r => r.json()).then(items => items.map(({id,type,ability_type}) => ({id,type,ability_type})))
    .catch(err => { catalog = null; throw err; });
  const [items,sets] = await Promise.all([catalog, Promise.all(job.result_urls.map(url => unpack(url,signal)))]);
  return summarizeDemo(info,sets,items);
}

export async function cachedDemoFacts(id, dir = CACHE_DIR) {
  if (!/^[1-9]\d{0,14}$/.test(String(id))) return null;
  const saved = await readJsonSafe(path.join(dir,'demo_'+id+'.json'));
  return saved?.version === version && saved.matchId === String(id) && saved.facts &&
    Object.keys(saved.facts).length ? saved.facts : null;
}

export function createDemoCache(dir = CACHE_DIR, download = downloadDemo) {
  const running = new Map();
  const limit = createTaskLimiter(2);
  async function load(id, info) {
    const file = path.join(dir,'demo_'+id+'.json');
    const saved = await cachedDemoFacts(id,dir);
    if (saved) return {facts:saved,cached:true};
    const facts = await limit(() => download(id,info));
    if (Object.keys(facts).length) {
      await writeJsonAtomic(file,{version,matchId:id,facts}).catch(e => console.warn('[demo cache]',e.code));
    }
    return {facts,cached:false};
  }
  return (id, info) => {
    id = String(id);
    if (!/^[1-9]\d{0,14}$/.test(id)) throw new Error('Invalid match');
    if (!running.has(id)) running.set(id,load(id,info).finally(() => running.delete(id)));
    return running.get(id);
  };
}

const lookup = createDemoCache();
export async function demoScores({matchId,accountId,groups,offsetTable,clockReadings}) {
  if (![matchId,accountId].every(n => /^[1-9]\d{0,14}$/.test(String(n))) ||
      !Array.isArray(groups) || !groups.length || groups.length > 500 ||
      groups.some(g => typeof g?.id !== 'string' || !Array.isArray(g.victims) || !g.victims.length ||
        g.victims.some(v => !Number.isFinite(v?.gameTimeS)))) throw new Error('Invalid demo request');
  const metadata = await fetchMatchMetadata(matchId,{cacheOnly:true});
  const info = getMatchInfo(metadata);
  if (!info.players.some(p => String(p.account_id) === String(accountId))) throw new Error('Unknown player');
  const {facts,cached} = await lookup(matchId,info);
  const sync = checkDemoSync(facts,offsetTable,clockReadings);
  return {cached,clips:rescore(metadata,accountId,groups,facts),sync};
}
