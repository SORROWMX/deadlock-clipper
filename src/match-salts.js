import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { throwIfAborted } from './ffprobe.js';

const MAX_FILE = 8 * 1024 * 1024;
const MAX_OUTPUT = 32 * 1024 * 1024;

// CMsgMatchMetaData -> CMsgMatchMetaDataContents -> MatchInfo.
// Field numbers from SteamDatabase/Protobufs, deadlock/citadel_gcmessages_common.proto.
// Keep only fields consumed by clip detection and ranking. Prefix * means repeated.
const position = { 1: 'x', 2: 'y', 3: 'z' };
const death = {
  1: 'game_time_s', 2: 'time_to_kill_s', 9: 'killer_player_slot',
  10: ['death_pos', position], 11: ['killer_pos', position], 12: 'death_duration_s',
};
const stats = {
  1: 'time_stamp_s', 2: 'net_worth', 14: 'kills', 15: 'deaths', 16: 'assists',
  48: 'bullet_kills', 49: 'melee_kills', 50: 'ability_kills', 51: 'headshot_kills',
};
const player = {
  1: 'account_id', 2: 'player_slot', 3: ['*death_details', death], 5: ['*stats', stats],
  6: 'team', 8: 'kills', 9: 'deaths', 10: 'assists', 11: 'net_worth', 12: 'hero_id',
};
const match = {
  1: 'duration_s', 2: 'match_outcome', 3: 'winning_team', 4: ['*players', player],
  5: 'start_time', 6: 'match_id', 9: 'game_mode', 10: 'match_mode',
  14: ['*match_pauses', { 1: 'game_time_s', 2: 'pause_duration_s', 3: 'player_slot' }],
  19: ['*mid_boss', { 1: 'team_killed', 2: 'team_claimed', 3: 'destroyed_time_s' }],
};
const envelope = { 2: ['details', { 2: ['match_info', match] }], 3: 'match_id' };

function invalid() {
  throw new Error('Некорректный Protobuf матча Valve.');
}

function decode(bytes, schema, budget) {
  let pos = 0;
  const result = {};
  function integer() {
    let n = 0;
    for (let shift = 0; shift < 70 && pos < bytes.length; shift += 7) {
      const b = bytes[pos++];
      n += (b & 127) * 2 ** shift;
      if (!(b & 128)) return n;
    }
    invalid();
  }
  while (pos < bytes.length) {
    if (--budget.fields < 0) invalid();
    const tag = integer();
    if (tag < 8 || tag > 0xffffffff) invalid();
    const key = schema[tag >>> 3];
    const wire = tag & 7;
    if (wire === 2) {
      const size = integer();
      const end = pos + size;
      if (end > bytes.length) invalid();
      if (key) {
        if (!Array.isArray(key)) invalid();
        const [name, nested] = key;
        const value = decode(bytes.subarray(pos, end), nested, budget);
        if (name.startsWith('*')) (result[name.slice(1)] ??= []).push(value);
        else result[name] = value;
      }
      pos = end;
    } else {
      if (Array.isArray(key)) invalid();
      const isFloat = schema === position || key === 'time_to_kill_s';
      if (key && wire !== (isFloat ? 5 : 0)) invalid();
      if (wire === 0) {
        const value = integer();
        if (key && !Number.isSafeInteger(value)) invalid();
        if (key) result[key] = value;
      } else if (wire === 5 || wire === 1) {
        if (key) {
          result[key] = bytes.readFloatLE(pos);
          if (!Number.isFinite(result[key])) invalid();
        }
        pos += wire === 5 ? 4 : 8;
        if (pos > bytes.length) invalid();
      } else invalid();
    }
  }
  return result;
}

export async function decodeValveMetadata(file, matchId) {
  // Valve currently serves Zstandard frames with a historical .bz2 extension.
  if (file.length > MAX_FILE || file.length < 5 || file.readUInt32LE(0) !== 0xfd2fb528) {
    throw new Error('Неизвестный формат сжатия метаданных Valve.');
  }
  if (!zlib.zstdDecompress) throw new Error('Для распаковки Zstandard нужен Node.js с поддержкой Zstd.');
  const raw = await promisify(zlib.zstdDecompress)(file, {
    maxOutputLength: MAX_OUTPUT,
    params: { [zlib.constants.ZSTD_d_windowLogMax]: 25 },
  });
  const outer = decode(raw, envelope, { fields: 250000 });
  const info = outer.details?.match_info;
  if ((outer.match_id != null && String(outer.match_id) !== String(matchId)) ||
      String(info?.match_id) !== String(matchId) || !info?.players?.length ||
      info.players.length > 64 || !info.start_time || !info.duration_s) invalid();
  info.match_pauses ??= [];
  info.mid_boss ??= [];
  for (const p of info.players) {
    if (p.player_slot == null || !p.hero_id) invalid();
    p.death_details ??= [];
    p.stats ??= [];
  }
  return outer.details;
}

async function download(url, limit, signal) {
  throwIfAborted(signal);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, 15000);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'error' });
    if (!res.ok) {
      await res.body?.cancel();
      const retry = res.headers.get('retry-after');
      const retryAfterS = Number(retry) || Math.ceil((Date.parse(retry) - Date.now()) / 1000);
      throw Object.assign(new Error(`Ошибка загрузки данных матча (HTTP ${res.status}).`), {
        status: res.status, retryAfterS: retryAfterS > 0 ? retryAfterS : null,
      });
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of res.body) {
      length += chunk.length;
      if (length > limit) throw new Error('Файл матча превышает допустимый размер.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
  } catch (error) {
    throwIfAborted(signal);
    if (controller.signal.aborted) throw new Error('Истекло время загрузки данных матча.');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function fetchMatchSalts(matchId, { signal } = {}) {
  try {
    if (!/^[1-9]\d{0,15}$/.test(String(matchId))) throw new Error('Неверный номер матча.');
    const data = JSON.parse(await download(
      `https://api.deadlock-api.com/v1/matches/${matchId}/salts?disable_steam=true`, 32768, signal));
    if (String(data?.match_id) !== String(matchId)) invalid();
    if (data.metadata_salt == null || !data.metadata_url) {
      throw Object.assign(new Error('API не предоставил соль метаданных.'), { saltStatus: 'missing' });
    }
    const { metadata_salt: salt, cluster_id: cluster, metadata_url: url } = data;
    if (![salt, cluster].every(v => Number.isInteger(v) && v >= 0 && v <= 0xffffffff)) invalid();
    const path = `replay${cluster}.valve.net/1422450/${matchId}_${salt}.meta.bz2`;
    if (url !== 'http://' + path && url !== 'https://' + path) throw new Error('Непроверенный URL файла Valve.');
    return data;
  } catch (err) {
    err.saltStatus ??= err.status === 404 ? 'missing' : 'unknown';
    throw err;
  }
}

export async function fetchSaltMetadata(matchId, { signal } = {}) {
  const salts = await fetchMatchSalts(matchId, { signal });
  try {
    const file = await download(salts.metadata_url, MAX_FILE, signal);
    const metadata = await decodeValveMetadata(file, matchId);
    throwIfAborted(signal);
    return metadata;
  } catch (err) {
    err.saltStatus = 'available';
    throw err;
  }
}
