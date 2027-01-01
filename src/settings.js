import fs from 'node:fs';
import { SETTINGS_FILE, writeJsonAtomic } from './ffprobe.js';
import { readStoredJson, serializeUpdates } from './json-store.js';

export const DEFAULT_SEGMENT_CACHE_MAX_MB = 1536;
export const MIN_SEGMENT_CACHE_MAX_MB = 128;
export const MAX_SEGMENT_CACHE_MAX_MB = 10240;
export const DEFAULT_TOTAL_CACHE_MAX_MB = 3072;

const DEFAULT_SETTINGS = {
  totalCacheMaxMb: DEFAULT_TOTAL_CACHE_MAX_MB,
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
  const maxMb = clampSegmentCacheMaxMb(obj.segmentCacheMaxMb ?? DEFAULT_SEGMENT_CACHE_MAX_MB);
  const total = Number(obj.totalCacheMaxMb ?? DEFAULT_TOTAL_CACHE_MAX_MB);
  return {
    totalCacheMaxMb: Number.isFinite(total) ? Math.min(102400, Math.max(128, Math.round(total))) : DEFAULT_TOTAL_CACHE_MAX_MB,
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
  let nextMaxMb = current.segmentCacheMaxMb;
  if (patch.segmentCacheMaxMb !== undefined && patch.segmentCacheMaxMb !== null && patch.segmentCacheMaxMb !== '') {
    const n = Number(patch.segmentCacheMaxMb);
    if (!Number.isFinite(n)) {
      throw new Error('Некорректный лимит кэша (укажите число МБ)');
    }
    nextMaxMb = clampSegmentCacheMaxMb(n);
  }

  const totalCacheMaxMb = Number(patch.totalCacheMaxMb ?? current.totalCacheMaxMb);
  if (!Number.isFinite(totalCacheMaxMb) || totalCacheMaxMb < 128 || totalCacheMaxMb > 102400) {
    throw new Error('Общий лимит кэша должен быть от 128 до 102400 МБ');
  }
  const next = {
    ...raw,
    totalCacheMaxMb: Math.round(totalCacheMaxMb),
    segmentCacheMaxMb: nextMaxMb,
  };

  await writeJsonAtomic(SETTINGS_FILE, next, { pretty: true });

  settingsCache = normalizeSettings(next);
  return { ...settingsCache };
});

export function getPublicSettings() {
  return getSettings();
}
