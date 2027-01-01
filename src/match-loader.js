import { fetchMatchMetadata, storeFullMetadata, matchRetryDelay } from './deadlock-api.js';
import { fetchSaltMetadata } from './match-salts.js';
import { BATCH_SIZE, fetchMatchBatch } from './match-batch.js';
import { throwIfAborted } from './ffprobe.js';
import { setTimeout as delay } from 'node:timers/promises';

// A ClickHouse row lacks pause history. Keep it out of the full metadata
// cache, but let a player switch reuse the row for this session.
const partial = new Map();

export function createMatchLoader({ allowSteam = false, reusePartial = false } = {}) {
  let ids = [];
  let blocked, resumeAt = 0;
  const batches = new Map();
  let batchTail = Promise.resolve();
  let advance;
  const complete = new Set();
  const demanded = new Set();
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
    ids = [...new Set(list.map(String))];
    if (allowSteam || ids.length < 3) return;
    let next = 0, active = 0;
    // Two workers can each consume a match and keep one more ready.
    advance = () => {
      while (!signal?.aborted && next < ids.length && !blocked && active < 2 && pending.size < 4) {
        const id = ids[next++];
        if (demanded.has(id)) continue;
        active++;
        const job = primary(id, signal, 0).then(data => {
          complete.add(id);
          return { data };
        }, error => ({ error }));
        pending.set(id, job);
        job.then(() => { active--; advance(); });
      }
    };
    advance();
  }

  // Request the next group only when needed. A slow or failed later group
  // cannot delay or replace results already delivered to earlier callers.
  function batchFor(id, signal) {
    if (batches.has(id)) return batches.get(id);
    const group = [id];
    for (const key of ids) {
      if (key !== id && !complete.has(key) && !batches.has(key)) group.push(key);
      if (group.length === BATCH_SIZE) break;
    }
    const job = batchTail.then(async () => {
      throwIfAborted(signal);
      if (blocked) return { error: blocked };
      try {
        return { rows: await fetchMatchBatch(group, { signal }) };
      } catch (error) {
        throwIfAborted(signal);
        limit(error);
        if (error.retryAfterS && !blocked) {
          blocked = error;
          resumeAt = Date.now() + error.retryAfterS * 1000;
        }
        // The retry gate in primary() enforces Retry-After before demand
        // can create a fresh group. Do not replay a failed promise forever.
        if (error.retryAfterS) for (const key of group) batches.delete(key);
        return { error };
      }
    });
    batchTail = job;
    for (const key of group) batches.set(key, job);
    return job;
  }

  async function load(id, signal, attempt = 0) {
    id = String(id);
    demanded.add(id);
    let error;
    if (pending.has(id) && !attempt) {
      const job = await pending.get(id);
      pending.delete(id);
      throwIfAborted(signal);
      advance();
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
    // A later throttle must not discard rows acquired by a successful batch.
    if (blocked && batches.has(id)) {
      const row = (await batches.get(id)).rows?.get(id);
      throwIfAborted(signal);
      if (row) return rememberPartial(id, row);
    }
    if (error.matchId !== id || error.retryAfterS || blocked ||
        (error.status && error.status < 500 && error.status !== 404)) throw error;

    // One salts lookup per ID and shared ClickHouse batches.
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
      const { rows, error: batchError } = await batchFor(id, signal);
      const row = rows?.get(id);
      throwIfAborted(signal);
      if (batchError?.retryAfterS) {
        throw Object.assign(new Error(batchError.message), batchError, { matchId: id });
      }
      if (blocked && !row) {
        throw Object.assign(new Error(blocked.message), { code: blocked.code, matchId: id });
      }
      if (row) return rememberPartial(id, row);
    }
    if (matchRetryDelay(error, attempt) === null) {
      error.message += saltStatus === 'available' ? ' Соль есть, но файл Valve не удалось прочитать.'
        : saltStatus === 'missing' ? ' API не предоставил соль метаданных.' : ' Проверить соль не удалось.';
    }
    throw error;
  }

  function rememberPartial(id, row) {
    const data = { ...row, metadataSource: 'clickhouse', saltStatus: saltChecks.get(id) ?? 'unknown' };
    partial.set(id, data);
    if (partial.size > 16) partial.delete(partial.keys().next().value);
    return data;
  }

  return { load, prepare };
}
