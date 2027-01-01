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

const transient = new Set([
  'ECONNRESET','ECONNREFUSED','ECONNABORTED','ETIMEDOUT','EAI_AGAIN','ENOTFOUND',
  'ENETUNREACH','EHOSTUNREACH','EPIPE','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
]);

export async function requestDemo(url, {matchId,stage,signal,options,read = r => r.json(),sleep = wait}) {
  const label = stage + ' (' + new URL(url).hostname + ')';
  const limit = 3;
  for (let attempt = 1; attempt <= limit; attempt++) {
    const timeout = AbortSignal.timeout(30000);
    let status, retryAfter;
    try {
      signal.throwIfAborted();
      const response = await fetch(url, {...options,redirect:'error',signal:AbortSignal.any([signal,timeout])});
      // Include body consumption: a reset after the headers must restart this file only.
      if (response.ok) return await read(response);
      status = response.status;
      retryAfter = response.headers.get('retry-after');
      await response.body?.cancel();
      throw new Error('HTTP ' + status);
    } catch (err) {
      const code = err.cause?.code || err.code;
      const timedOut = timeout.aborted || err.name === 'TimeoutError';
      const retry = status ? status === 408 || status === 429 || status >= 500 :
        timedOut || transient.has(code) || (!code && err instanceof TypeError &&
          (err.message === 'fetch failed' || err.message === 'terminated'));
      const reason = signal.aborted ? 'общий лимит времени или отмена' :
        status ? 'HTTP ' + status : timedOut ? 'таймаут запроса' :
        err instanceof SyntaxError ? 'некорректный JSON' : code || err.message;
      const detail = `${label}, попытка ${attempt}/${limit}, ${reason}`;
      if (signal.aborted || !retry || attempt === limit) throw new Error(detail,{cause:err});
      const requested = Number.isFinite(Number(retryAfter)) ? Number(retryAfter)*1000 : Date.parse(retryAfter)-Date.now();
      const delay = Math.max(3000 * attempt, requested || 0);
      console.warn(`[Demo Query] Матч #${matchId} · ${detail} · повтор через ${Math.ceil(delay/1000)} с`);
      // A server cooldown longer than the job deadline must not overflow setTimeout.
      try {
        await sleep(Math.min(delay, 240000),null,{signal});
      } catch (cause) {
        throw new Error(detail + ' · ожидание повтора прервано',{cause});
      }
    }
  }
}

async function readCompressed(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8*1024*1024) throw new Error('Demo result too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function unpack(url, signal, matchId, index) {
  if (!/^https:\/\/demo-extracts\.deadlock-api\.com\/[a-f0-9]+-\d+\.ndjson\.zst$/.test(url)) {
    throw new Error('Unexpected demo URL');
  }
  const compressed = await requestDemo(url,{matchId,signal,stage:'файл событий ' + (index+1),read:readCompressed});
  const raw = await promisify(zlib.zstdDecompress)(compressed, {maxOutputLength:32*1024*1024});
  const data = raw.toString().trim();
  return data ? data.split('\n').map(line => JSON.parse(line)) : [];
}

export async function downloadDemo(matchId, info) {
  if (!zlib.zstdDecompress) throw new Error('Node.js lacks zstd support');
  const signal = AbortSignal.timeout(240000);
  let job = await requestDemo(endpoint, {matchId,signal,stage:'создание задания',options:{
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({match_id:Number(matchId),queries,format:'ndjson'}),
  }});
  const id = job.job_id;
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid demo job');
  // POST returns only the id and status even when a previous extraction is ready.
  const status = () => requestDemo(endpoint+'/'+id,{matchId,signal,stage:'проверка задания'});
  if (job.status === 'done') job = await status();
  while (job.status === 'queued' || job.status === 'running') {
    await wait(4000, null, {signal}).catch(cause => {
      throw new Error('ожидание задания · истёк лимит 240 с',{cause});
    });
    job = await status();
  }
  if (job.status !== 'done' || job.job_id !== id || Number(job.match_id) !== Number(matchId) ||
      job.result_urls?.length !== queries.length) throw new Error('Demo unavailable');
  catalog ??= requestDemo('https://api.deadlock-api.com/v1/assets/items',
    {matchId,stage:'справочник способностей',signal:AbortSignal.timeout(45000)})
    .then(items => items.map(({id,type,ability_type}) => ({id,type,ability_type})))
    .catch(err => { catalog = null; throw err; });
  const [items,sets] = await Promise.all([catalog, Promise.all(job.result_urls.map((url,i) => unpack(url,signal,matchId,i)))]);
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
