import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeJsonAtomic } from './ffprobe.js';

const delays = [30, 60, 120, 300, 600];
const delayMs = attempts => delays[Math.min(attempts, delays.length - 1)] * 1000;
const validId = id => typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));

// Persist only the original source and clip settings. Never replay a user's
// Steam permission, force-refresh flags, callbacks or temporary HLS URL.
function savedInput({ videoPath, steamId3, prePadS, postPadS, mergeGapS }) {
  if (!videoPath || !steamId3) throw new Error('Для ожидания нужны видео и выбранный игрок.');
  return { videoPath, steamId3, prePadS, postPadS, mergeGapS };
}

function recover(session) {
  if (!session?.id || !session.input?.videoPath || !session.input.steamId3 ||
      !Array.isArray(session.ready) || !Array.isArray(session.errors) ||
      !Array.isArray(session.pending)) return null;
  const seen = new Set([...session.ready, ...session.errors].map(item => String(item?.matchId)));
  const pending = session.pending.filter(item => {
    if (!validId(item?.matchId) || seen.has(item.matchId) || !Number.isFinite(item.nextAt) ||
        !Number.isSafeInteger(item.attempts) || item.attempts < 0) return false;
    seen.add(item.matchId);
    return true;
  });
  return { ...session, input: savedInput(session.input), pending };
}

export function createMatchWaiting({
  file, check, now = Date.now, schedule = setTimeout, unschedule = clearTimeout,
}) {
  let state = { version: 1, blockedUntil: 0, sessions: [] };
  let timer, active, stopped = true;
  let writes = Promise.resolve();

  // Serialize durable updates, never hold the write queue during a network
  // request. A cancelled check cannot restore a session deleted meanwhile.
  function commit(change) {
    const operation = writes.then(async () => {
      const next = change(state);
      if (!next) return;
      await writeJsonAtomic(file, next);
      state = next;
    });
    writes = operation.catch(() => {});
    return operation;
  }

  function earliest() {
    let first;
    for (const session of state.sessions) {
      for (const item of session.pending) {
        if (!first || item.nextAt < first.item.nextAt) first = { session, item };
      }
    }
    return first;
  }

  function arm(minWait = 0) {
    if (timer != null) unschedule(timer);
    timer = null;
    if (stopped || active) return;
    const first = earliest();
    if (!first) return;
    const wait = Math.max(first.item.nextAt, state.blockedUntil) - now();
    timer = schedule(run, Math.min(2147483647, Math.max(minWait, wait)));
    timer?.unref?.();
  }

  function complete(current, id, item, match, error) {
    const session = current.sessions.find(s => s.id === id);
    if (!session?.pending.includes(item)) return;
    const at = now();
    const { matchId } = item;
    const pending = session.pending.filter(p => p !== item);
    const next = { ...session, pending };
    let blockedUntil = current.blockedUntil;
    if (match) {
      next.ready = [...session.ready, match];
    } else {
      const limited = error?.status === 429 || error?.code === 'API_RATE_LIMIT';
      const retryAfter = Number(error?.retryAfterS);
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        blockedUntil = Math.max(blockedUntil, at + retryAfter * 1000);
      } else if (limited) blockedUntil = Math.max(blockedUntil, at + delayMs(delays.length));
      const missing = !error || error.status === 404 || error.code === 'MATCH_NOT_FOUND';
      const transient = limited || error?.status >= 500 || error?.status === 408 ||
        ['NETWORK_TIMEOUT', 'API_NETWORK_ERROR', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN']
          .includes(error?.code ?? error?.cause?.code);
      const failures = missing || transient ? 0 : (item.failures || 0) + 1;
      const permanent = !missing && !transient && (error.status >= 400 ||
        ['NO_MATCHES', 'ENOENT', 'EACCES', 'INVALID_METADATA'].includes(error.code) || failures >= 3);
      if (permanent) {
        next.errors = [...session.errors, { matchId, message: error.message || 'Не удалось обработать матч.' }];
      } else {
        const attempts = item.attempts + 1;
        pending.push({ matchId, attempts, failures, nextAt: at + delayMs(attempts) });
      }
    }
    if (!pending.length) next.finishedAt = at;
    return { ...current, blockedUntil, sessions: current.sessions.map(s => s === session ? next : s) };
  }

  async function run() {
    timer = null;
    if (stopped || active) return;
    const first = earliest();
    if (!first || Math.max(first.item.nextAt, state.blockedUntil) > now()) return arm();
    const { session, item } = first;
    const controller = new AbortController();
    active = { id: session.id, item, controller };
    let match, error, minWait = 0;
    try {
      try {
        match = await check({ ...session.input }, item.matchId, controller.signal);
        if (match && String(match.matchId) !== item.matchId) {
          match = null;
          throw Object.assign(new Error('Получен другой матч.'), { code: 'INVALID_METADATA' });
        }
      } catch (err) {
        error = err;
      }
      if (!controller.signal.aborted) {
        await commit(current => complete(current, session.id, item, match, error));
      }
    } catch (err) {
      // Avoid spinning on the still-due entry if the disk is unavailable.
      minWait = delayMs(0);
      console.warn('Не удалось сохранить очередь матчей', err.code || err.message);
    } finally {
      active = null;
      arm(minWait);
    }
  }

  async function start({ paused = false } = {}) {
    if (!stopped) return;
    await writes;
    let saved;
    try {
      saved = JSON.parse(await readFile(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (saved) {
      if (saved.version !== 1 || !Array.isArray(saved.sessions)) throw new Error('Неизвестный формат очереди матчей.');
      state = { version: 1, blockedUntil: Number.isFinite(saved.blockedUntil) ? saved.blockedUntil : 0,
        sessions: saved.sessions.map(recover).filter(Boolean) };
    }
    stopped = false;
    if (!paused) arm();
  }

  async function create(input, matchIds) {
    const ids = [...new Set(matchIds.map(String))].filter(validId);
    if (!ids.length) return null;
    const id = randomUUID();
    const createdAt = now();
    const session = { id, input: savedInput(input), createdAt, ready: [], errors: [],
      pending: ids.map(matchId => ({ matchId, attempts: 0, nextAt: createdAt + delayMs(0) })) };
    await commit(current => {
      const sessions = [...current.sessions, session];
      // Keep results across restarts even if the browser closed before polling.
      // Bound the completed backlog without silently dropping active matches.
      const completed = sessions.filter(s => !s.pending.length);
      const expired = new Set(completed.slice(0, -16));
      return { ...current, sessions: sessions.filter(s => !expired.has(s)) };
    });
    arm();
    return id;
  }

  function get(id) {
    const session = state.sessions.find(s => s.id === id);
    if (!session) return null;
    return { id, ready: session.ready, errors: session.errors,
      pending: session.pending.map(item => ({
        matchId: item.matchId, attempts: item.attempts, nextAt: Math.max(item.nextAt, state.blockedUntil),
        checking: active?.item === item && !active.controller.signal.aborted,
      })) };
  }

  async function cancel(id) {
    if (active?.id === id) active.controller.abort();
    await commit(current => {
      const sessions = current.sessions.filter(s => s.id !== id);
      if (sessions.length !== current.sessions.length) return { ...current, sessions };
    });
    arm();
  }

  function stop() {
    stopped = true;
    active?.controller.abort();
    arm();
  }

  return { start, resume: () => arm(), create, get, cancel, stop, busy: () => Boolean(active) };
}
