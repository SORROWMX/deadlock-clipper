import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, CACHE_DIR, SEGMENTS_DIR, THUMBS_DIR, PREVIEWS_DIR, ACCOUNTS_FILE, touchCacheFile, readJsonSafe, writeJsonAtomic, throwIfAborted } from './ffprobe.js';
import { fetchMatchSalts } from './match-salts.js';
import { readStoredJson, serializeUpdates } from './json-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BUNDLED_HEROES_FILE = path.join(__dirname, 'heroes-default.json');

const API_BASE = 'https://api.deadlock-api.com';
const HEROES_URL = `${API_BASE}/v1/assets/heroes`;
const USER_AGENT = 'deadlock-clipper/1.0 (+local)';
const HEROES_CACHE_FILE = path.join(CACHE_DIR, 'heroes.json');
const HEROES_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HISTORY_TTL_MS = 10 * 60 * 1000;
const STEAM_ID64_BASE = 76561197960265728n;

const MAX_MATCH_MEM_CACHE = 6;
const matchMetadataMemCache = new Map();
const historyMemCache = new Map();
let heroMapMemCache = null;
let heroFetchFailedAt = 0;
const HERO_RETRY_COOLDOWN_MS = 15 * 60 * 1000;

function getMatchMemCache(id) {
  if (!matchMetadataMemCache.has(id)) return undefined;
  const val = matchMetadataMemCache.get(id);
  void touchCacheFile(path.join(CACHE_DIR, `match_${id}.json`));
  // Refresh LRU order
  matchMetadataMemCache.delete(id);
  matchMetadataMemCache.set(id, val);
  return val;
}

function setMatchMemCache(id, data) {
  if (matchMetadataMemCache.has(id)) {
    matchMetadataMemCache.delete(id);
  }
  matchMetadataMemCache.set(id, data);
  while (matchMetadataMemCache.size > MAX_MATCH_MEM_CACHE) {
    const oldestKey = matchMetadataMemCache.keys().next().value;
    if (oldestKey === undefined) break;
    matchMetadataMemCache.delete(oldestKey);
  }
}

// Bundled offline fallback hero catalog (65 heroes) so portable copies resolve real names with zero network
function loadBundledHeroNames() {
  try {
    const raw = fs.readFileSync(BUNDLED_HEROES_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // minimal safety fallback below
  }
  return { '6': 'Abrams', '13': 'Haze' };
}

const FALLBACK_HERO_NAMES = loadBundledHeroNames();

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(SEGMENTS_DIR, { recursive: true });
  fs.mkdirSync(THUMBS_DIR, { recursive: true });
  fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
}

export function clearApiMemory() {
  matchMetadataMemCache.clear();
  historyMemCache.clear();
  heroMapMemCache = null;
  heroFetchFailedAt = 0;
}

function buildApiHeaders() {
  const headers = {
    'User-Agent': USER_AGENT,
    'Accept': 'application/json',
  };
  return headers;
}

function parseRateLimitSeconds(bodyText, retryAfterHeader) {
  if (bodyText) {
    try {
      const json = JSON.parse(bodyText);
      const nextIn = Number(json?.next_request_in ?? json?.error?.next_request_in ?? json?.retry_after);
      if (Number.isFinite(nextIn) && nextIn > 0) return Math.ceil(nextIn);
    } catch {
      const m = String(bodyText).match(/next_request_in["']?\s*[:=]\s*(\d+)/i);
      if (m) return Number(m[1]);
    }
  }
  const ra = Number(retryAfterHeader);
  if (Number.isFinite(ra) && ra > 0) return Math.ceil(ra);
  if (retryAfterHeader && !Number.isFinite(ra)) {
    const seconds = Math.ceil((Date.parse(retryAfterHeader) - Date.now()) / 1000);
    if (seconds > 0) return seconds;
  }
  return null;
}

function formatRateLimitMessage(waitSeconds) {
  const waitText = waitSeconds ? `Повторите через ${waitSeconds} с.` : 'Повторите позже.';
  return `Лимит запросов Deadlock API (HTTP 429). ${waitText}`;
}

async function fetchJson(url, { timeoutMs = 25_000, retries = 1, signal } = {}) {
  let host = url;
  try { host = new URL(url).host; } catch {}

  for (let attempt = 0; attempt <= retries; attempt++) {
    throwIfAborted(signal);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: buildApiHeaders(),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        if (res.status === 429) {
          const waitS = parseRateLimitSeconds('', res.headers.get('retry-after')) ??
            parseRateLimitSeconds(body, null);
          const err = new Error(formatRateLimitMessage(waitS));
          err.status = 429;
          err.code = 'API_RATE_LIMIT';
          err.isRateLimit = true;
          err.retryAfterS = waitS;
          throw err;
        }
        const err = new Error(`Deadlock API вернул HTTP ${res.status}.`);
        err.status = res.status;
        err.code = 'API_HTTP_ERROR';
        err.retryAfterS = parseRateLimitSeconds('', res.headers.get('retry-after'));
        if (err.retryAfterS) err.message += ` Повторите через ${err.retryAfterS} с.`;
        throw err;
      }
      return await res.json();
    } catch (err) {
      throwIfAborted(signal);
      const isTimeout = err?.name === 'AbortError' || /operation was aborted/i.test(err?.message || '');
      if (isTimeout) {
        if (attempt < retries) continue;
        const friendly = new Error(
          `Таймаут запроса к ${host} (${Math.round(timeoutMs / 1000)} сек). Проверьте интернет, антивирус или VPN (возможна блокировка доступа).`
        );
        friendly.code = 'NETWORK_TIMEOUT';
        throw friendly;
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Smart Steam ID normalization (ID3 / [U:1:ID3] / ID64 / profile URL / STEAM_0:X:Y)
// ---------------------------------------------------------------------------

export function normalizeSteamId3(rawInput) {
  const raw = String(rawInput ?? '').trim();
  if (!raw) {
    throw new Error('Укажите Steam ID3, Steam ID64, [U:1:...] или ссылку steamcommunity.com/profiles/...');
  }

  // Reject vanity /id/<name> URLs cleanly
  if (/steamcommunity\.com\/id\//i.test(raw)) {
    throw new Error(
      'Короткая ссылка steamcommunity.com/id/... не поддерживается без Steam API. Вставьте Steam ID3, Steam ID64, [U:1:...] или ссылку вида steamcommunity.com/profiles/7656119...'
    );
  }

  // Profile URL: https://steamcommunity.com/profiles/76561199850631629
  const profileMatch = raw.match(/steamcommunity\.com\/profiles\/(\d{15,20})/i);
  if (profileMatch) {
    const id64 = BigInt(profileMatch[1]);
    if (id64 <= STEAM_ID64_BASE) {
      throw new Error('Некорректный Steam ID64 в ссылке профиля.');
    }
    return String(id64 - STEAM_ID64_BASE);
  }

  // SteamID3 bracketed: [U:1:1890365901]
  const u3Match = raw.match(/^\[?\s*U:1:(\d+)\s*\]?$/i);
  if (u3Match) {
    return String(BigInt(u3Match[1]));
  }

  // Legacy SteamID: STEAM_0:1:945182950
  const legacyMatch = raw.match(/^STEAM_[0-5]:([01]):(\d+)$/i);
  if (legacyMatch) {
    const x = BigInt(legacyMatch[1]);
    const y = BigInt(legacyMatch[2]);
    return String(y * 2n + x);
  }

  // Pure digits: SteamID64 (>= 76561197960265728) or SteamID3
  if (/^\d+$/.test(raw)) {
    const n = BigInt(raw);
    if (n <= 0n) {
      throw new Error('Некорректный Steam ID.');
    }
    if (n >= STEAM_ID64_BASE) {
      return String(n - STEAM_ID64_BASE);
    }
    if (n > 4294967295n) {
      throw new Error('Число не похоже ни на Steam ID3, ни на Steam ID64.');
    }
    return String(n);
  }

  throw new Error(
    'Не удалось распознать Steam ID. Поддерживаются форматы: 1890365901, [U:1:1890365901], 76561199850631629, STEAM_0:X:Y или ссылка steamcommunity.com/profiles/...'
  );
}

// ---------------------------------------------------------------------------
// Saved accounts management (data/accounts.json)
// ---------------------------------------------------------------------------

function normalizeAccount(entry) {
  if (!entry || !entry.steamId3) return null;
  let steamId3;
  try {
    steamId3 = normalizeSteamId3(entry.steamId3);
  } catch {
    return null;
  }
  const twitchLogins = Array.isArray(entry.twitchLogins)
    ? [...new Set(entry.twitchLogins.map((l) => String(l || '').trim().toLowerCase()).filter(Boolean))]
    : [];
  return {
    steamId3,
    name: String(entry.name || `Player ${steamId3}`).trim() || `Player ${steamId3}`,
    lastSeen: entry.lastSeen || entry.lastUsedAt || new Date().toISOString(),
    ...(twitchLogins.length ? { twitchLogins } : {}),
  };
}

export async function loadAccounts() {
  ensureDataDirs();
  const data = await readStoredJson(ACCOUNTS_FILE, []);
  const arr = Array.isArray(data) ? data : data?.accounts;
  if (!Array.isArray(arr)) throw new Error('Неверный формат файла аккаунтов');
  const seen = new Set();
  const normalized = [];
  for (const item of arr) {
    const acc = normalizeAccount(item);
    if (acc && !seen.has(acc.steamId3)) {
      seen.add(acc.steamId3);
      normalized.push(acc);
    }
  }
  return normalized.sort((a, b) => Date.parse(b.lastSeen || 0) - Date.parse(a.lastSeen || 0));
}

const updateAccounts = serializeUpdates(async (mutate) => {
  const accounts = await loadAccounts();
  if (mutate(accounts) === false) return;
  accounts.sort((a, b) => Date.parse(b.lastSeen || 0) - Date.parse(a.lastSeen || 0));
  await writeJsonAtomic(ACCOUNTS_FILE, accounts);
  return accounts;
});

export async function saveAccount({ steamId3, name }) {
  const cleanId = normalizeSteamId3(steamId3);
  const cleanName = String(name || '').trim();
  return updateAccounts((accounts) => {
    const account = accounts.find((a) => a.steamId3 === cleanId);
    const next = {
      steamId3: cleanId,
      name: cleanName || account?.name || `Player ${cleanId}`,
      lastSeen: new Date().toISOString(),
    };
    if (account) Object.assign(account, next);
    else accounts.unshift(next);
  });
}

export async function findAccountByTwitchLogin(login) {
  const clean = String(login || '').trim().toLowerCase();
  if (!clean) return null;
  const accounts = await loadAccounts();
  return accounts.find((a) => Array.isArray(a.twitchLogins) && a.twitchLogins.includes(clean)) || null;
}

export async function linkTwitchLoginToAccount(login, steamId3, name = '') {
  const cleanLogin = String(login || '').trim().toLowerCase();
  if (!cleanLogin) return null;
  const cleanId = normalizeSteamId3(steamId3);
  return updateAccounts((accounts) => linkLogin(accounts, cleanLogin, cleanId, name));
}

function linkLogin(accounts, cleanLogin, cleanId, name) {
  const now = new Date().toISOString();

  // Remove this login from any previously linked account so channel mapping stays 1:1
  for (const acc of accounts) {
    if (acc.steamId3 !== cleanId && Array.isArray(acc.twitchLogins)) {
      acc.twitchLogins = acc.twitchLogins.filter((l) => l !== cleanLogin);
      if (acc.twitchLogins.length === 0) delete acc.twitchLogins;
    }
  }

  const idx = accounts.findIndex((a) => a.steamId3 === cleanId);
  if (idx >= 0) {
    const existingLogins = Array.isArray(accounts[idx].twitchLogins) ? accounts[idx].twitchLogins : [];
    if (!existingLogins.includes(cleanLogin)) {
      accounts[idx].twitchLogins = [...existingLogins, cleanLogin];
    }
    accounts[idx].lastSeen = now;
    if (name && (!accounts[idx].name || accounts[idx].name.startsWith('Player '))) {
      accounts[idx].name = String(name).trim();
    }
  } else {
    accounts.unshift({
      steamId3: cleanId,
      name: String(name || cleanLogin).trim() || `Player ${cleanId}`,
      lastSeen: now,
      twitchLogins: [cleanLogin],
    });
  }
}

export async function touchAccount(steamId3, name = '') {
  let cleanId;
  try {
    cleanId = normalizeSteamId3(steamId3);
  } catch {
    return;
  }
  await updateAccounts((accounts) => {
    const account = accounts.find((a) => a.steamId3 === cleanId);
    if (!account) return false;
    account.lastSeen = new Date().toISOString();
    if (name && (!account.name || account.name.startsWith('Player '))) account.name = String(name).trim();
  });
}

export async function deleteAccount(steamId3) {
  let cleanId;
  try {
    cleanId = normalizeSteamId3(steamId3);
  } catch {
    cleanId = String(steamId3 ?? '').replace(/\D+/g, '').trim();
  }
  return updateAccounts((accounts) => {
    const idx = accounts.findIndex((a) => a.steamId3 === cleanId);
    if (idx >= 0) accounts.splice(idx, 1);
  });
}

// ---------------------------------------------------------------------------
// Heroes metadata (cached from assets.deadlock-api.com)
// ---------------------------------------------------------------------------

function normalizeHeroMap(raw) {
  const map = {};
  const list = Array.isArray(raw) ? raw : Object.values(raw || {});
  for (const h of list) {
    if (!h || h.id == null) continue;
    const name = h.name || h.class_name || `Hero #${h.id}`;
    map[String(h.id)] = String(name);
  }
  return map;
}

export async function getHeroMap({ signal } = {}) {
  throwIfAborted(signal);
  if (heroMapMemCache && Object.keys(heroMapMemCache).length > 0) {
    return heroMapMemCache;
  }

  ensureDataDirs();
  const cached = await readJsonSafe(HEROES_CACHE_FILE, null);
  if (cached?.map && Date.now() - Number(cached.fetchedAt || 0) < HEROES_TTL_MS) {
    heroMapMemCache = { ...FALLBACK_HERO_NAMES, ...cached.map };
    return heroMapMemCache;
  }

  if (Date.now() - heroFetchFailedAt > HERO_RETRY_COOLDOWN_MS) {
    try {
      const raw = await fetchJson(HEROES_URL, { timeoutMs: 10_000, signal });
      const map = normalizeHeroMap(raw);
      if (Object.keys(map).length > 0) {
        heroMapMemCache = { ...FALLBACK_HERO_NAMES, ...map };
        await writeJsonAtomic(HEROES_CACHE_FILE, { fetchedAt: Date.now(), map });
        return heroMapMemCache;
      }
    } catch {
      throwIfAborted(signal);
      heroFetchFailedAt = Date.now();
      // Fallback to stale disk cache or minimal verified names below
    }
  }

  if (cached?.map) {
    heroMapMemCache = { ...FALLBACK_HERO_NAMES, ...cached.map };
    return heroMapMemCache;
  }
  return { ...FALLBACK_HERO_NAMES };
}

export function getHeroName(heroId, heroMap = heroMapMemCache) {
  if (heroId == null) return 'Unknown';
  const key = String(heroId);
  const found = heroMap?.[key] || FALLBACK_HERO_NAMES[key];
  return found || `Hero #${heroId}`;
}

// ---------------------------------------------------------------------------
// Match History & Match Metadata
// ---------------------------------------------------------------------------

export async function fetchMatchHistoryInfo(steamId3, { forceRefetch = false, maxAgeMs = HISTORY_TTL_MS, signal } = {}) {
  throwIfAborted(signal);
  const cleanId = normalizeSteamId3(steamId3);

  const mem = historyMemCache.get(cleanId);
  if (mem && !forceRefetch && Date.now() - mem.fetchedAt < maxAgeMs) {
    void touchCacheFile(path.join(CACHE_DIR, `history_${cleanId}.json`));
    return { matches: mem.matches, usedCache: true, stale: false, warning: null };
  }

  ensureDataDirs();
  const cacheFile = path.join(CACHE_DIR, `history_${cleanId}.json`);
  const disk = await readJsonSafe(cacheFile, null);

  if (!forceRefetch && disk?.matches && Date.now() - Number(disk.fetchedAt || 0) < maxAgeMs) {
    historyMemCache.set(cleanId, { fetchedAt: disk.fetchedAt, matches: disk.matches });
    return { matches: disk.matches, usedCache: true, stale: false, warning: null };
  }

  try {
    // Only append force_refetch when explicitly requested (it consumes strict history refresh quota!)
    const query = forceRefetch ? '?force_refetch=true' : '';
    const data = await fetchJson(`${API_BASE}/v1/players/${cleanId}/match-history${query}`, {
      timeoutMs: 20_000,
      signal,
      retries: forceRefetch ? 0 : 1,
    });
    const matches = Array.isArray(data) ? data : (Array.isArray(data?.matches) ? data.matches : []);
    const record = { fetchedAt: Date.now(), matches };
    historyMemCache.set(cleanId, record);
    await writeJsonAtomic(cacheFile, record);
    return { matches, usedCache: false, stale: false, warning: null };
  } catch (err) {
    throwIfAborted(signal);
    if (disk?.matches && Array.isArray(disk.matches)) {
      historyMemCache.set(cleanId, { fetchedAt: disk.fetchedAt || 0, matches: disk.matches });
      const warning = err?.isRateLimit
        ? `${err.message} Показаны сохранённые матчи из кэша.`
        : `Deadlock API временно недоступен — использованы сохранённые матчи из кэша.`;
      return { matches: disk.matches, usedCache: true, stale: true, warning, rateLimited: Boolean(err?.isRateLimit) };
    }
    throw err;
  }
}

export async function fetchMatchHistory(steamId3, options = {}) {
  const info = await fetchMatchHistoryInfo(steamId3, options);
  return info.matches;
}

function validMetadata(data, id) {
  const info = getMatchInfo(data);
  return Array.isArray(info.players) && info.players.length > 0 &&
    (info.match_id == null || String(info.match_id) === id);
}

// Only retry failed metadata reads, never rendering, synchronization or Steam.
export function matchRetryDelay(error, attempt) {
  if (!error?.matchId || error.retryAfterS > 10 || attempt >= 2) return null;
  if (error.status === 429) return error.retryAfterS && !error.steamRequest ? error.retryAfterS * 1000 : null;
  const transient = [404, 408, 500, 502, 503, 504].includes(error.status) ||
    ['NETWORK_TIMEOUT', 'API_NETWORK_ERROR', 'INVALID_METADATA'].includes(error.code);
  const backoff = [2000, 8000][attempt];
  if (!transient || !backoff) return null;
  return Math.max(backoff, (error.retryAfterS || 0) * 1000);
}

export async function fetchMatchMetadata(matchId, { allowSteam = false, cacheOnly = false, signal } = {}) {
  throwIfAborted(signal);
  const cleanId = String(matchId ?? '').replace(/\D+/g, '').trim();
  if (!cleanId) {
    throw new Error('Некорректный Match ID');
  }

  const memHit = getMatchMemCache(cleanId);
  if (memHit) {
    return { ...memHit, metadataSource: 'local' };
  }

  ensureDataDirs();
  const cacheFile = path.join(CACHE_DIR, `match_${cleanId}.json`);
  const cached = await readJsonSafe(cacheFile, null);
  if (validMetadata(cached, cleanId)) {
    setMatchMemCache(cleanId, cached);
    return { ...cached, metadataSource: 'local' };
  }

  if (cacheOnly) {
    const err = new Error(`Матч #${cleanId} отсутствует в локальном кэше.`);
    err.code = 'NOT_IN_LOCAL_CACHE';
    throw err;
  }

  // Safe by default: disable_steam=true guarantees we NEVER burn the strict 2 req/h IP Steam quota
  const query = allowSteam ? '' : '?disable_steam=true';
  let data;
  try {
    data = await fetchJson(`${API_BASE}/v1/matches/${cleanId}/metadata${query}`, { timeoutMs: 25_000, signal, retries: 0 });
  } catch (err) {
    throwIfAborted(signal);
    if (err.status === 404) {
      err.code = 'MATCH_NOT_FOUND';
      err.message = `Deadlock API не вернул матч #${cleanId} (HTTP 404). Данные могут появиться позже.`;
    } else if (err.status === 401 || err.status === 403) {
      err.message = `Доступ к Deadlock API отклонён (HTTP ${err.status}). Проверьте доступ к сервису.`;
    } else if (err instanceof SyntaxError) {
      err.code = 'INVALID_METADATA';
      err.message = 'Deadlock API вернул некорректный JSON.';
    } else if (err instanceof TypeError) {
      err.code = 'API_NETWORK_ERROR';
      err.message = 'Не удалось подключиться к Deadlock API.';
    }
    err.matchId = cleanId;
    err.steamRequest = allowSteam;
    throw err;
  }

  if (!validMetadata(data, cleanId)) {
    throw Object.assign(new Error(`Deadlock API вернул неполные или неверные данные матча #${cleanId}.`),
      { code: 'INVALID_METADATA', matchId: cleanId });
  }

  await storeFullMetadata(cleanId, data);
  return { ...data, metadataSource: 'api' };
}

export async function storeFullMetadata(cleanId, data) {
  if (!/^\d+$/.test(cleanId) || !validMetadata(data, cleanId)) throw new Error('Неверные данные матча');
  const cacheFile = path.join(CACHE_DIR, `match_${cleanId}.json`);
  setMatchMemCache(cleanId, data);
  // Compact JSON saves ~30-40% disk space and serialization overhead on 4-8 MB match files
  await writeJsonAtomic(cacheFile, data, { pretty: false });
}

export async function checkMatchCache(matchId) {
  const cleanId = String(matchId ?? '').replace(/\D+/g, '').trim();
  if (!cleanId) {
    throw new Error('Некорректный Match ID');
  }

  if (getMatchMemCache(cleanId)) {
    return { matchId: cleanId, inLocalCache: true, inS3: null, status: 'local' };
  }

  ensureDataDirs();
  const cacheFile = path.join(CACHE_DIR, `match_${cleanId}.json`);
  const cached = await readJsonSafe(cacheFile, null);
  if (validMetadata(cached, cleanId)) {
    setMatchMemCache(cleanId, cached);
    return { matchId: cleanId, inLocalCache: true, inS3: null, status: 'local' };
  }

  try {
    await fetchMatchMetadata(cleanId, { allowSteam: false });
    return { matchId: cleanId, inLocalCache: false, inS3: true, status: 's3' };
  } catch (err) {
    if (err?.code === 'MATCH_NOT_FOUND') {
      const saltStatus = await fetchMatchSalts(cleanId).then(() => 'available', e => e.saltStatus || 'unknown');
      const note = saltStatus === 'available' ? 'Соль метаданных доступна. При анализе проверим файл Valve.'
        : saltStatus === 'missing' ? 'API пока не вернул соль метаданных.' : 'Проверить соль не удалось.';
      return {
        matchId: cleanId,
        inLocalCache: false,
        inS3: null,
        status: 'not_found',
        saltStatus,
        message: `${err.message} ${note}`,
      };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Formatting, Kill Extraction, and Multi-Kill Merging
// ---------------------------------------------------------------------------

export function formatGameClock(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatMultiLabel(count) {
  const n = Math.max(1, Number(count) || 1);
  if (n >= 6) return '6K+';
  return `${n}K`;
}

export function getMatchInfo(metadata) {
  return metadata?.match_info || metadata || {};
}

function calcDistanceUnits(a, b) {
  if (!a || !b) return null;
  const dx = Number(a.x) - Number(b.x);
  const dy = Number(a.y) - Number(b.y);
  const dz = Number(a.z) - Number(b.z);
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return null;
  return Math.hypot(dx, dy, dz);
}

function getSortedStats(player) {
  if (!Array.isArray(player?.stats) || player.stats.length === 0) return [];
  return [...player.stats]
    .filter((s) => s && Number.isFinite(Number(s.time_stamp_s)))
    .sort((a, b) => Number(a.time_stamp_s) - Number(b.time_stamp_s));
}

function getNetWorthAt(sortedStats, finalNw, gameTimeS) {
  const cutoff = gameTimeS + 60;
  let snap = null;
  for (const s of sortedStats) {
    if (Number(s.time_stamp_s) <= cutoff) snap = s;
    else break;
  }
  const nw = Number(snap?.net_worth ?? finalNw);
  return Number.isFinite(nw) ? nw : 0;
}

function inferKillMethods(sortedStats, kills) {
  if (!sortedStats.length || !kills.length) return;
  for (let i = 0; i < kills.length; i++) {
    const k = kills[i];
    // Find enclosing snapshot interval (prev.time_stamp_s < gameTimeS <= next.time_stamp_s)
    let prev = null;
    let next = null;
    for (const s of sortedStats) {
      const ts = Number(s.time_stamp_s);
      if (ts < k.gameTimeS) prev = s;
      else { next = s; break; }
    }
    if (!next) continue;
    const lo = prev ? Number(prev.time_stamp_s) : -Infinity;
    const hi = Number(next.time_stamp_s);
    const countInInterval = kills.filter((other) => other.gameTimeS > lo && other.gameTimeS <= hi).length;
    if (countInInterval < 1) continue;

    // Missing counters are not evidence of a zero baseline in a later snapshot.
    const hits = [];
    for (const method of ['melee', 'headshot', 'ability']) {
      const field = method + '_kills';
      if (next[field] == null || (prev && prev[field] == null)) continue;
      const delta = Number(next[field]) - (prev ? Number(prev[field]) : 0);
      if (delta > 0) hits.push({ method, delta });
    }
    // Assign when every kill in the interval is unambiguously of the same single method
    // (e.g. delta === 2 for melee across 2 kills, with no other method changing).
    if (hits.length === 1 && hits[0].delta === countInInterval) {
      k.killMethod = hits[0].method;
    }
  }
}

export function extractKillsForPlayer(metadata, accountId, heroMap = null) {
  const info = getMatchInfo(metadata);
  const players = Array.isArray(info.players) ? info.players : [];
  const target = players.find((p) => String(p.account_id) === String(accountId));
  if (!target) {
    return { player: null, kills: [] };
  }

  const killerSlot = target.player_slot;
  const targetTeam = target.team;
  const targetStats = getSortedStats(target);
  const targetFinalNw = Number(target.net_worth) || 0;
  const ownDeaths = (Array.isArray(target.death_details) ? target.death_details : [])
    .map((d) => ({
      gameTimeS: Number(d.game_time_s),
      deathDurationS: Math.max(0, Number(d.death_duration_s) || 0),
    }))
    .filter((d) => Number.isFinite(d.gameTimeS));
  const ownDeathTimes = ownDeaths.map((d) => d.gameTimeS);

  const midBossTimes = (Array.isArray(info.mid_boss) ? info.mid_boss : [])
    .map((b) => Number(b?.destroyed_time_s))
    .filter((t) => Number.isFinite(t) && t > 0);

  const teammateDeaths = [];
  for (const mate of players) {
    if (mate.player_slot === killerSlot || mate.team !== targetTeam) continue;
    const deaths = Array.isArray(mate.death_details) ? mate.death_details : [];
    for (const d of deaths) {
      const dt = Number(d.game_time_s);
      if (Number.isFinite(dt)) {
        teammateDeaths.push({ gameTimeS: dt, pos: d.death_pos || null });
      }
    }
  }

  const kills = [];

  for (const victim of players) {
    if (victim.player_slot === killerSlot) continue;
    const deaths = Array.isArray(victim.death_details) ? victim.death_details : [];
    const victimStats = getSortedStats(victim);
    const victimFinalNw = Number(victim.net_worth) || 0;

    for (const d of deaths) {
      if (d.killer_player_slot !== killerSlot) continue;
      const gameTimeS = Number(d.game_time_s);
      if (!Number.isFinite(gameTimeS)) continue;

      const rawTtk = d.time_to_kill_s;
      const ttkNum = rawTtk == null ? NaN : Number(rawTtk);
      const timeToKillS = Number.isFinite(ttkNum) && ttkNum >= 0 ? Math.round(ttkNum * 100) / 100 : null;

      const distUnits = calcDistanceUnits(d.killer_pos, d.death_pos);
      const distanceM = distUnits != null ? Math.round((distUnits / 39.37) * 10) / 10 : null;

      const deathDurationS = Number(d.death_duration_s) || 0;
      const playerNw = getNetWorthAt(targetStats, targetFinalNw, gameTimeS);
      const victimNw = getNetWorthAt(victimStats, victimFinalNw, gameTimeS);
      const netWorthDiff = Math.round(victimNw - playerNw);
      const isHighValueTarget = playerNw > 0 && (victimNw >= playerNw * 1.25 || netWorthDiff >= 6000);

      const nearMidBossTime = midBossTimes.some((bt) => Math.abs(bt - gameTimeS) <= 35);
      const isLateGame = deathDurationS >= 55;
      const isTrade = ownDeathTimes.some((dt) => dt >= gameTimeS - 1 && dt <= gameTimeS + 5);
      const isPostDeath = ownDeaths.some(
        (d) => d.deathDurationS > 0 && gameTimeS > d.gameTimeS && gameTimeS <= d.gameTimeS + d.deathDurationS
      );

      let isRevenge = false;
      if (d.death_pos) {
        for (const md of teammateDeaths) {
          const dt = gameTimeS - md.gameTimeS;
          if (dt > 0 && dt <= 8) {
            const mateDist = calcDistanceUnits(d.death_pos, md.pos);
            if (mateDist != null && mateDist < 984) {
              isRevenge = true;
              break;
            }
          }
        }
      }

      kills.push({
        gameTimeS,
        gameClock: formatGameClock(gameTimeS),
        victimAccountId: victim.account_id ?? null,
        victimHeroId: victim.hero_id ?? null,
        victimHeroName: getHeroName(victim.hero_id, heroMap),
        victimSlot: victim.player_slot ?? null,
        deathDurationS,
        timeToKillS,
        distanceM,
        netWorthDiff,
        isHighValueTarget,
        nearMidBossTime,
        isLateGame,
        isTrade,
        isPostDeath,
        isRevenge,
        killMethod: null,
      });
    }
  }

  kills.sort((a, b) => a.gameTimeS - b.gameTimeS);
  inferKillMethods(targetStats, kills);
  return { player: target, kills };
}

export function extractAllPlayerKills(metadata, heroMap = null) {
  const info = getMatchInfo(metadata);
  const players = Array.isArray(info.players) ? info.players : [];
  const bySlot = new Map();

  for (const p of players) {
    bySlot.set(p.player_slot, {
      accountId: p.account_id,
      playerSlot: p.player_slot,
      heroId: p.hero_id,
      heroName: getHeroName(p.hero_id, heroMap),
      killsCount: Number(p.kills) || 0,
      deathsCount: Number(p.deaths) || 0,
      assistsCount: Number(p.assists) || 0,
      kills: [],
    });
  }

  for (const victim of players) {
    const deaths = Array.isArray(victim.death_details) ? victim.death_details : [];
    for (const d of deaths) {
      const killer = bySlot.get(d.killer_player_slot);
      if (!killer || killer.playerSlot === victim.player_slot) continue;
      const gameTimeS = Number(d.game_time_s);
      if (!Number.isFinite(gameTimeS)) continue;
      killer.kills.push({
        gameTimeS,
        gameClock: formatGameClock(gameTimeS),
        victimAccountId: victim.account_id ?? null,
        victimHeroId: victim.hero_id ?? null,
        victimHeroName: getHeroName(victim.hero_id, heroMap),
      });
    }
  }

  for (const entry of bySlot.values()) {
    entry.kills.sort((a, b) => a.gameTimeS - b.gameTimeS);
  }
  return Array.from(bySlot.values());
}

export function resolveOffsetFromTable(offsetTable, fallbackOffsetS, gameTimeS) {
  if (!Array.isArray(offsetTable) || offsetTable.length === 0) return fallbackOffsetS;
  let chosen = offsetTable[0].offsetS;
  for (const entry of offsetTable) {
    if (entry.fromGameTimeS <= gameTimeS) {
      chosen = entry.offsetS;
    } else {
      break;
    }
  }
  return chosen;
}

const TAG_PRIORITY = {
  'На грани': 99,
  'Сбил ульту': 97,
  'Тяжёлый удар': 92,
  'Ульта': 81,
  'Соло-урон': 77,
  'Добивание': 76,
  'Ваншот': 100,
  'После смерти': 101,
  'Размен': 95,
  'Мид-босс ±35 с': 60,
  'Мили': 85,
  'Хедшот': 82,
  'Дальний': 80,
  'Жирная цель': 78,
  'Месть': 75,
  'Способность': 72,
  'В упор': 70,
  'Бёрст': 68,
  'Лейт': 60,
  'Затяжной': 10,
};

export function scoreClipHighlight(clip, kills) {
  const list = Array.isArray(kills) ? kills : [];
  const killCount = clip.killCount ?? list.length;
  const multiLabel = clip.multiLabel || formatMultiLabel(killCount);

  let score = 20;
  const scoreReasons = [{ label: 'Базовый килл', pts: 20 }];
  const tagSet = new Set();

  // Multi-kill bonus
  let multiPts = 0;
  if (killCount >= 5) multiPts = 80;
  else if (killCount === 4) multiPts = 65;
  else if (killCount === 3) multiPts = 45;
  else if (killCount === 2) multiPts = 25;
  if (multiPts > 0) {
    score += multiPts;
    scoreReasons.push({ label: `Серия ${multiLabel}`, pts: multiPts });
  }

  // Fastest valid timeToKillS
  let fastestTtk = null;
  for (const k of list) {
    if (typeof k.timeToKillS === 'number' && Number.isFinite(k.timeToKillS) && k.timeToKillS >= 0) {
      if (fastestTtk == null || k.timeToKillS < fastestTtk) fastestTtk = k.timeToKillS;
    }
  }
  if (fastestTtk != null) {
    if (fastestTtk <= 2.5) {
      score += 24;
      scoreReasons.push({ label: 'Ваншот', pts: 24 });
      tagSet.add('Ваншот');
    } else if (fastestTtk <= 5) {
      score += 14;
      scoreReasons.push({ label: 'Бёрст', pts: 14 });
      tagSet.add('Бёрст');
    } else if (fastestTtk > 20 && killCount === 1) {
      score -= 8;
      scoreReasons.push({ label: 'Затяжной', pts: -8 });
      tagSet.add('Затяжной');
    }
  }

  // Unambiguous kill method (pick highest-value method in multi-kill group)
  const methodPriority = { heavy: 5, melee: 4, headshot: 3, ultimate: 2, ability: 1 };
  let bestMethod = null;
  for (const k of list) {
    if (k.killMethod && (bestMethod == null || (methodPriority[k.killMethod] || 0) > (methodPriority[bestMethod] || 0))) {
      bestMethod = k.killMethod;
    }
  }
  function bonus(label, pts) {
    score += pts;
    scoreReasons.push({ label, pts });
    tagSet.add(label);
  }
  if (list.some(k => k.demo?.lowHp)) bonus('На грани', 25);
  if (list.some(k => k.demo?.interrupted)) bonus('Сбил ульту', 20);
  if (list.some(k => k.demo?.share > 0.85)) bonus('Соло-урон', 10);
  else if (list.length && list.every(k => k.demo?.share != null && k.demo.share < 0.15)) bonus('Добивание', -10);
  if (bestMethod === 'heavy') {
    bonus('Тяжёлый удар', 20);
  } else if (bestMethod === 'ultimate') {
    bonus('Ульта', 12);
  } else if (bestMethod === 'melee') {
    score += 16;
    scoreReasons.push({ label: 'Мили', pts: 16 });
    tagSet.add('Мили');
  } else if (bestMethod === 'headshot') {
    score += 14;
    scoreReasons.push({ label: 'Хедшот', pts: 14 });
    tagSet.add('Хедшот');
  } else if (bestMethod === 'ability') {
    score += 4;
    scoreReasons.push({ label: 'Способность', pts: 4 });
    tagSet.add('Способность');
  }

  // Best distance
  let maxDist = null;
  let minDist = null;
  for (const k of list) {
    if (typeof k.distanceM === 'number' && Number.isFinite(k.distanceM)) {
      if (maxDist == null || k.distanceM > maxDist) maxDist = k.distanceM;
      if (minDist == null || k.distanceM < minDist) minDist = k.distanceM;
    }
  }
  if (maxDist != null && maxDist >= 35) {
    score += 12;
    scoreReasons.push({ label: 'Дальний', pts: 12 });
    tagSet.add('Дальний');
  } else if (minDist != null && minDist <= 4 && bestMethod !== 'melee' && bestMethod !== 'heavy') {
    score += 6;
    scoreReasons.push({ label: 'В упор', pts: 6 });
    tagSet.add('В упор');
  }

  if (list.some((k) => k.isHighValueTarget)) {
    score += 12;
    scoreReasons.push({ label: 'Жирная цель', pts: 12 });
    tagSet.add('Жирная цель');
  }
  // Time proximity alone cannot establish that the fight took place at the pit.
  if (list.some((k) => k.nearMidBossTime)) {
    tagSet.add('Мид-босс ±35 с');
  }
  if (list.some((k) => k.isLateGame)) {
    score += 6;
    scoreReasons.push({ label: 'Лейт', pts: 6 });
    tagSet.add('Лейт');
  }
  if (list.some((k) => k.isRevenge)) {
    score += 8;
    scoreReasons.push({ label: 'Месть', pts: 8 });
    tagSet.add('Месть');
  }
  if (list.some((k) => k.isTrade)) {
    score -= 18;
    scoreReasons.push({ label: 'Размен', pts: -18 });
    tagSet.add('Размен');
  }
  if (list.some(k => k.isPostDeath)) {
    tagSet.add('После смерти');
    if (list.every(k => k.isPostDeath)) {
      score -= 22;
      scoreReasons.push({ label: 'После смерти', pts: -22 });
    }
  }

  const clampedScore = Math.max(1, Math.min(100, Math.round(score)));
  const tags = Array.from(tagSet)
    .sort((a, b) => (TAG_PRIORITY[b] || 0) - (TAG_PRIORITY[a] || 0))
    .slice(0, 3);

  return {
    score: clampedScore,
    tags,
    scoreReasons,
  };
}

export function mergeKillsIntoClips(
  kills,
  {
    matchId,
    offsetS,
    offsetTable = null,
    videoPath = '',
    prePadS = 6,
    postPadS = 3,
    mergeGapS = 9,
    vodDurationS = Infinity,
  }
) {
  if (!Array.isArray(kills) || kills.length === 0) return [];
  const sorted = [...kills].sort((a, b) => a.gameTimeS - b.gameTimeS);
  const groups = [];

  for (const kill of sorted) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && kill.gameTimeS - lastGroup[lastGroup.length - 1].gameTimeS <= mergeGapS) {
      lastGroup.push(kill);
    } else {
      groups.push([kill]);
    }
  }

  const maxVod = Number.isFinite(vodDurationS) && vodDurationS > 0 ? vodDurationS : Infinity;

  return groups.map((group) => {
    const first = group[0];
    const last = group[group.length - 1];
    const eventTimes = group.map((kill) => {
      const offset = kill.resolvedOffsetS ?? resolveOffsetFromTable(offsetTable, offsetS, kill.gameTimeS);
      return Math.round((offset + kill.gameTimeS) * 10) / 10;
    });
    const vodEventS = eventTimes[0];
    const vodLastEventS = eventTimes[eventTimes.length - 1];
    const rawStart = vodEventS - prePadS;
    const rawEnd = vodLastEventS + postPadS;
    const vodStartS = Math.round(Math.max(0, rawStart) * 10) / 10;
    const vodEndS = Math.round(Math.min(maxVod, Math.max(vodStartS + 1, rawEnd)) * 10) / 10;
    const maxThumb = Number.isFinite(maxVod) ? Math.max(0, maxVod - 1.0) : Infinity;
    const thumbT = Math.round(Math.min(maxThumb, Math.max(0, vodEventS + 0.4)) * 10) / 10;

    const clipBase = {
      id: `${matchId}_${Math.round(first.gameTimeS)}`,
      matchId: Number(matchId),
      gameTimeS: first.gameTimeS,
      gameClock: formatGameClock(first.gameTimeS),
      endGameTimeS: last.gameTimeS,
      vodStartS,
      vodEndS,
      vodEventS,
      vodLastEventS,
      killCount: group.length,
      multiLabel: formatMultiLabel(group.length),
      victims: group.map((k, index) => ({
        vodEventS: eventTimes[index],
        accountId: k.victimAccountId,
        heroId: k.victimHeroId,
        heroName: k.victimHeroName,
        gameTimeS: k.gameTimeS,
        gameClock: k.gameClock,
      })),
      thumbUrl: videoPath
        ? `/api/thumb?videoPath=${encodeURIComponent(videoPath)}&t=${thumbT}&w=480`
        : '',
      selected: true,
    };

    const highlight = scoreClipHighlight(clipBase, group);
    return {
      ...clipBase,
      score: highlight.score,
      tags: highlight.tags,
      scoreReasons: highlight.scoreReasons,
    };
  });
}

export function findMatchesInVodWindow(history, vodStartUtcS, vodDurationS) {
  if (!Array.isArray(history) || vodStartUtcS == null || !Number.isFinite(vodStartUtcS)) {
    return [];
  }
  const vodEndUtcS = vodStartUtcS + (Number(vodDurationS) || 0);
  const windowStart = vodStartUtcS - 2 * 60;
  const windowEnd = vodEndUtcS + 5 * 60;

  return history
    .filter((m) => {
      const start = Number(m.start_time ?? m.startTime ?? 0);
      if (!Number.isFinite(start) || start <= 0) return false;
      const duration = Number(m.match_duration_s ?? m.duration_s ?? 0) || 0;
      if (duration > 0) {
        const end = start + duration;
        return end >= windowStart && start <= windowEnd;
      }
      // Without duration metadata, keep matches that may have started shortly before the VOD.
      return start >= vodStartUtcS - 40 * 60 && start <= windowEnd;
    })
    .sort((a, b) => Number(a.start_time ?? 0) - Number(b.start_time ?? 0));
}
