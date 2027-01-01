import { throwIfAborted } from './ffprobe.js';

export const BATCH_SIZE = 8;
const STAT_FIELDS = ['time_stamp_s', 'net_worth', 'headshot_kills', 'melee_kills', 'ability_kills'];

function team(value) {
  if (value === 'Team0' || value === 0) return 0;
  if (value === 'Team1' || value === 1) return 1;
  return null;
}

function position(value) {
  if (!value) return null;
  const [x, y, z] = Array.isArray(value) ? value : [value.x, value.y, value.z];
  return [x, y, z].every(Number.isFinite) ? { x, y, z } : null;
}

function normalizeMatch(row) {
  // ClickHouse timestamps have no zone suffix and must not use the local timezone.
  const start = typeof row.start_time === 'number' ? row.start_time
    : Date.parse(String(row.start_time).replace(' ', 'T').replace(/(T\d\d:\d\d:\d\d(?:\.\d+)?)$/, '$1Z')) / 1000;
  if (!Number.isFinite(start) || start <= 0 || !(row.duration_s > 0) || !Array.isArray(row.players) || !row.players.length) return null;

  const players = [];
  const slots = new Set();
  for (const p of row.players) {
    // Opted-out players can share account_id 0. Only slots identify them.
    if (!Number.isInteger(p?.player_slot) || slots.has(p.player_slot) || team(p.team) == null) return null;
    slots.add(p.player_slot);
    const deaths = p.death_details ?? (p.deaths === 0 ? [] : null);
    if (!Array.isArray(deaths) || deaths.length !== p.deaths ||
        deaths.some(d => !Number.isFinite(d?.game_time_s))) return null;

    // Project the five columns used by extractKillsForPlayer instead of every
    // per-player damage, economy and ability statistic.
    const stats = Array.isArray(p.stats_time_stamp_s)
      ? p.stats_time_stamp_s.map((_, i) => Object.fromEntries(
        STAT_FIELDS.map(field => [field, p['stats_' + field]?.[i]])))
      : [];
    players.push({
      account_id: p.account_id, player_slot: p.player_slot, hero_id: p.hero_id,
      team: team(p.team), kills: p.kills, deaths: p.deaths, assists: p.assists,
      net_worth: p.net_worth, stats,
      death_details: deaths.map(d => ({
        ...d, death_pos: position(d.death_pos), killer_pos: position(d.killer_pos),
      })),
    });
  }
  // Missing match_pauses means unknown. An empty array would incorrectly
  // tell the clock synchronizer that this game had no pauses.
  return { match_info: {
    match_id: row.match_id, start_time: start, duration_s: row.duration_s,
    winning_team: team(row.winning_team), players: players.sort((a, b) => a.player_slot - b.player_slot),
    mid_boss: Array.isArray(row.mid_boss) ? row.mid_boss.filter(Boolean).map(b => ({
      ...b, team_killed: team(b.team_killed), team_claimed: team(b.team_claimed),
    })) : [],
  } };
}

function retrySeconds(value) {
  if (!value) return null;
  const seconds = Number.isFinite(Number(value)) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
  return seconds > 0 ? Math.ceil(seconds) : null;
}

async function requestBatch(ids, signal) {
  const params = new URLSearchParams({
    match_ids: ids.join(','), limit: String(ids.length),
    include_info: 'true', include_mid_boss: 'true', include_player_info: 'true',
    include_player_kda: 'true', include_player_death_details: 'true',
    extra_player_columns: STAT_FIELDS.map(field => 'stats.' + field).join(','),
  });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, 25000);
  try {
    const response = await fetch('https://api.deadlock-api.com/v1/matches/metadata?' + params, {
      signal: controller.signal, headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      const status = response.status;
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`Deadlock API (ClickHouse) вернул HTTP ${status}.`), {
        status, code: status === 429 ? 'API_RATE_LIMIT' : 'API_HTTP_ERROR',
        retryAfterS: retrySeconds(response.headers.get('retry-after')), isRateLimit: status === 429,
      });
    }
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new SyntaxError();
    return rows;
  } catch (error) {
    throwIfAborted(signal);
    if (error.status) throw error;
    if (controller.signal.aborted) {
      throw Object.assign(new Error('Истёк срок ожидания ClickHouse.'), { code: 'NETWORK_TIMEOUT' });
    }
    if (error instanceof SyntaxError) {
      throw Object.assign(new Error('Некорректный ответ ClickHouse.'), { code: 'INVALID_METADATA' });
    }
    throw Object.assign(new Error('Не удалось подключиться к ClickHouse.'), { code: 'API_NETWORK_ERROR', cause: error });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

// ClickHouse only. Missing IDs stay absent so the caller can use full metadata.
// Never issue an unfiltered query or speculate with parallel analytics requests.
export async function fetchMatchBatch(ids, { signal } = {}) {
  throwIfAborted(signal);
  const unique = [...new Set(ids.map(String).filter(id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))))];
  const result = new Map();
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    throwIfAborted(signal);
    const chunk = unique.slice(i, i + BATCH_SIZE);
    const rows = await requestBatch(chunk, signal);
    throwIfAborted(signal);
    for (const row of rows) {
      const id = String(row?.match_id);
      if (!chunk.includes(id)) continue;
      const metadata = normalizeMatch(row);
      if (metadata) result.set(id, metadata);
    }
  }
  return result;
}
