import { fetchMatchMetadata, storeFullMetadata, matchRetryDelay } from './deadlock-api.js';
import { fetchSaltMetadata } from './match-salts.js';
import { fetchMatchBatch } from './match-batch.js';
import { throwIfAborted } from './ffprobe.js';
import { setTimeout as delay } from 'node:timers/promises';

// A ClickHouse row lacks pause history. Keep it out of the full metadata
// cache, but let a player switch reuse the row for this session.
const partial = new Map();

export function createMatchLoader({ allowSteam = false, reusePartial = false } = {}) {
  let ids = [];
  let blocked, resumeAt = 0;
  let batch;
  const complete = new Set();
  const saltChecks = new Map();
  const pending = new Map();

  function limit(err) {
    if (err.status === 401 || err.status === 403 || err.status === 429) {
      const until = err.status === 429 && err.retryAfterS && !err.steamRequest
        ? Date.now() + err.retryAfterS * 1000 : Infinity;
      if (until >= resumeAt) {
        blocked = err;
        resumeAt = until;
      }
    }
  }

  async function primary(id, signal, attempt) {
    throwIfAborted(signal);
    while (blocked && Date.now() < resumeAt) {
      try {
        return await fetchMatchMetadata(id, { signal, cacheOnly: true });
      } catch (err) {
        if (err.code !== 'NOT_IN_LOCAL_CACHE') throw err;
        if (resumeAt - Date.now() > 10000) {
          throw Object.assign(new Error(blocked.message), { code: blocked.code, matchId: id });
        }
        try {
          await delay(Math.max(0, resumeAt - Date.now()), null, { signal });
        } catch (error) {
          throwIfAborted(signal);
          throw error;
        }
      }
    }
    blocked = null;
    try {
      return await fetchMatchMetadata(id, { signal, allowSteam: allowSteam && !attempt });
    } catch (err) {
      limit(err);
      throw err;
    }
  }

  // At most two readers. Fetch later matches while the first ones decode.
  // Never prefetch with Steam enabled or repeat an in-flight request.
  function prepare(list, signal) {
    ids = list.map(String);
    if (allowSteam || ids.length < 3) return;
    let next = 0;
    function advance() {
      if (signal?.aborted || next >= ids.length || blocked) return;
      const id = ids[next++];
      const job = primary(id, signal, 0).then(data => {
        complete.add(id);
        return { data };
      }, error => ({ error }));
      pending.set(id, job);
      job.then(advance);
    }
    advance();
    advance();
  }

  async function load(id, signal, attempt = 0) {
    id = String(id);
    let error;
    if (pending.has(id) && !attempt) {
      const job = await pending.get(id);
      pending.delete(id);
      throwIfAborted(signal);
      if (job.data) return job.data;
      error = job.error;
    } else {
      try {
        const data = await primary(id, signal, attempt);
        complete.add(id);
        return data;
      } catch (err) { error = err; }
    }
    throwIfAborted(signal);
    if (reusePartial && partial.has(id) && error.matchId) return partial.get(id);
    if (error.matchId !== id || error.retryAfterS || blocked ||
        (error.status && error.status < 500 && error.status !== 404)) throw error;

    // One salts lookup per ID and one shared ClickHouse batch per analysis.
    if (!saltChecks.has(id)) {
      let full;
      try {
        full = await fetchSaltMetadata(id, { signal });
      } catch (err) {
        throwIfAborted(signal);
        saltChecks.set(id, err.saltStatus || 'unknown');
        if (err.saltStatus !== 'available') {
          limit(err);
          if (blocked) {
            throw Object.assign(err, { matchId: id, code: err.status === 429 ? 'API_RATE_LIMIT' : 'API_HTTP_ERROR' });
          }
        }
      }
      if (full) {
        const data = { ...full, saltStatus: 'available' };
        await storeFullMetadata(id, data);
        complete.add(id);
        return { ...data, metadataSource: 'salts' };
      }
    }
    const saltStatus = saltChecks.get(id);
    if (!blocked) {
      if (!batch || !batch.ids.has(id)) {
        const requested = new Set([id, ...ids.filter(key => !complete.has(key))]);
        const promise = fetchMatchBatch([...requested], { signal }).catch(err => {
          limit(err);
          return new Map();
        });
        batch = { ids: requested, promise };
      }
      const row = (await batch.promise).get(id);
      throwIfAborted(signal);
      if (blocked && !row) {
        throw Object.assign(new Error(blocked.message), { code: blocked.code, matchId: id });
      }
      if (row) {
        const data = { ...row, metadataSource: 'clickhouse', saltStatus };
        partial.set(id, data);
        if (partial.size > 16) partial.delete(partial.keys().next().value);
        return data;
      }
    }
    if (matchRetryDelay(error, attempt) === null) {
      error.message += saltStatus === 'available' ? ' Соль есть, но файл Valve не удалось прочитать.'
        : saltStatus === 'missing' ? ' API не предоставил соль метаданных.' : ' Проверить соль не удалось.';
    }
    throw error;
  }

  return { load, prepare };
}
