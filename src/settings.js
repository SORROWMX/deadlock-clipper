import fs from 'node:fs';
import { SETTINGS_FILE, writeJsonAtomic } from './ffprobe.js';
import { readStoredJson, serializeUpdates } from './json-store.js';

export const DEFAULT_SEGMENT_CACHE_MAX_MB = 1536;
export const MIN_SEGMENT_CACHE_MAX_MB = 128;
export const MAX_SEGMENT_CACHE_MAX_MB = 10240;

const DEFAULT_SETTINGS = {
  deadlockApiKey: '',
  segmentCacheMaxMb: DEFAULT_SEGMENT_CACHE_MAX_MB,
};

let settingsCache = null;

export function clampSegmentCacheMaxMb(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SEGMENT_CACHE_MAX_MB;
  return Math.min(MAX_SEGMENT_CACHE_MAX_MB, Math.max(MIN_SEGMENT_CACHE_MAX_MB, Math.round(n)));
}

function normalizeSettings(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const key = typeof obj.deadlockApiKey === 'string' ? obj.deadlockApiKey.trim() : '';
  const maxMb = clampSegmentCacheMaxMb(obj.segmentCacheMaxMb ?? DEFAULT_SEGMENT_CACHE_MAX_MB);
  return {
    deadlockApiKey: key,
    segmentCacheMaxMb: maxMb,
  };
}

export function getSettings() {
  if (settingsCache) return { ...settingsCache };
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const raw = fs.readFileSync(SETTINGS_FILE, 'utf8');
      settingsCache = normalizeSettings(JSON.parse(raw));
      return { ...settingsCache };
    }
  } catch {
    // corrupt file fallback
  }
  settingsCache = { ...DEFAULT_SETTINGS };
  return { ...settingsCache };
}

export const saveSettings = serializeUpdates(async (patch = {}) => {
  const raw = await readStoredJson(SETTINGS_FILE, DEFAULT_SETTINGS);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Неверный формат настроек');
  const current = normalizeSettings(raw);
  let nextKey = current.deadlockApiKey;

  if (patch.clearApiKey === true) {
    nextKey = '';
  } else if (typeof patch.deadlockApiKey === 'string') {
    const trimmed = patch.deadlockApiKey.trim();
    if (trimmed !== '') {
      if (trimmed.length > 256 || /[\r\n]/.test(trimmed)) {
        throw new Error('Некорректный формат Deadlock API ключа');
      }
      nextKey = trimmed;
    }
  }

  let nextMaxMb = current.segmentCacheMaxMb;
  if (patch.segmentCacheMaxMb !== undefined && patch.segmentCacheMaxMb !== null && patch.segmentCacheMaxMb !== '') {
    const n = Number(patch.segmentCacheMaxMb);
    if (!Number.isFinite(n)) {
      throw new Error('Некорректный лимит кэша (укажите число МБ)');
    }
    nextMaxMb = clampSegmentCacheMaxMb(n);
  }

  const next = {
    deadlockApiKey: nextKey,
    segmentCacheMaxMb: nextMaxMb,
  };

  await writeJsonAtomic(SETTINGS_FILE, next, { pretty: true });

  settingsCache = next;
  return { ...next };
});

export function getEffectiveApiKey() {
  const s = getSettings();
  if (s.deadlockApiKey) return s.deadlockApiKey;
  const envKey = typeof process.env.DEADLOCK_API_KEY === 'string' ? process.env.DEADLOCK_API_KEY.trim() : '';
  return envKey;
}

export function getApiKeySource() {
  const s = getSettings();
  if (s.deadlockApiKey) return 'settings';
  const envKey = typeof process.env.DEADLOCK_API_KEY === 'string' ? process.env.DEADLOCK_API_KEY.trim() : '';
  if (envKey) return 'env';
  return 'none';
}

export function maskApiKey(key) {
  if (!key) return '';
  if (key.length <= 4) return '••••';
  return `••••${key.slice(-4)}`;
}

export function getPublicSettings() {
  const s = getSettings();
  const effectiveKey = getEffectiveApiKey();
  const apiKeySource = getApiKeySource();
  return {
    hasApiKey: Boolean(effectiveKey),
    apiKeyMasked: effectiveKey ? maskApiKey(effectiveKey) : '',
    apiKeySource,
    segmentCacheMaxMb: s.segmentCacheMaxMb,
  };
}
