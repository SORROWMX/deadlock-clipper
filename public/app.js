// Deadlock Clipper — Offline Vanilla ES Module Frontend

const PRESETS = {
  center_zoom: { label: '9:16 Центр (фулл)', short: '9:16 Центр', portrait: true },
  blur_bg: { label: '9:16 Размытый фон', short: '9:16 Блюр фон', portrait: true },
  blur_bg_killfeed: { label: '9:16 Фон + Killfeed', short: '9:16 + Killfeed', portrait: true },
  original_16_9: { label: '16:9 Оригинал', short: '16:9 Оригинал', portrait: false },
};

const QUALITY_LABELS = {
  fast: 'Быстро',
  balanced: 'Баланс',
  high: 'Максимум',
};

const DETECTION_LABELS = {
  manual: 'Вручную',
  saved_account: 'Сохранённый аккаунт',
  twitch_channel_map: 'Канал Twitch',
  twitch_clip: 'Клип Twitch',
  visual_kill_badge: 'Визуальный автопоиск',
  api_only: 'Deadlock API',
};

const STAGE_LABELS = {
  analyze: 'Анализ',
  clip: 'Клип Twitch',
  probe: 'Проверка видео',
  detect: 'Автопоиск игрока',
  matches: 'Загрузка матчей',
  calibrate: 'Калибровка',
  thumbs: 'Превью',
  export: 'Экспорт',
  render: 'Рендер',
  done: 'Готово',
  cancelled: 'Отменено',
  error: 'Ошибка',
};

// App State
const state = {
  health: null,
  accounts: [],
  selectedAccountId: '', // '' = auto-detect, otherwise steamId3 string
  recentSources: [],
  videoPath: '',
  displaySource: '',
  videoDurationS: 0,
  analyzeResult: null,
  lastMergeGapS: 9,
  matches: [],
  clips: [], // enriched flat array
  activeMatchId: 'all',
  sortMode: 'time', // 'time' | 'score'

  preset: 'blur_bg',
  encoder: 'auto',
  quality: 'balanced',
  fps: 60,
  volume: 100,
  prePadS: 6,
  postPadS: 3,
  mergeGapS: 9,
  outputDir: '',

  previewVolume: 1,
  previewMuted: false,
  lastNonZeroExportVol: 100,

  lastOutputDir: '',
  isAnalyzing: false,
  isExporting: false,
  activeJobId: null,
  isCancelling: false,
  activeRenderClipIds: new Set(),
  eventSource: null,

  // File browser state
  browse: {
    mode: 'file', // 'file' | 'dir'
    dir: '',
    parent: '',
    dirs: [],
    files: [],
    selectedPath: '',
  },

  // Preview modal state
  preview: {
    clipId: null,
    mode: 'source', // 'source' | 'exported'
    draggingScrubber: false,
    reloadTimer: null,
    autoplayPending: false,
    guide916: false,
    prefetched: new Set(),
    readyKeys: new Set(),
    warmupToken: 0,
    hoverTimer: null,
  },

  // Roster modal state
  roster: {
    matchId: '',
    busy: false,
  },
};

// DOM helper
const $ = (id) => document.getElementById(id);

const els = {
  ffmpegDot: $('ffmpegDot'),
  ffmpegStatusText: $('ffmpegStatusText'),
  settingsBtn: $('settingsBtn'),
  staleServerBanner: $('staleServerBanner'),
  staleCheckBtn: $('staleCheckBtn'),
  videoPathInput: $('videoPathInput'),
  sourceKindPill: $('sourceKindPill'),
  sourceKindText: $('sourceKindText'),
  recentBtn: $('recentBtn'),
  recentPopover: $('recentPopover'),
  recentList: $('recentList'),
  recentClearBtn: $('recentClearBtn'),
  browseBtn: $('browseBtn'),
  analyzeBtn: $('analyzeBtn'),
  streamerChips: $('streamerChips'),
  advancedToggleBtn: $('advancedToggleBtn'),
  advancedDot: $('advancedDot'),
  advancedDrawer: $('advancedDrawer'),
  matchIdInput: $('matchIdInput'),
  checkMatchCacheBtn: $('checkMatchCacheBtn'),
  matchCacheStatus: $('matchCacheStatus'),
  allowSteamToggle: $('allowSteamToggle'),
  forceRefetchToggle: $('forceRefetchToggle'),
  apiBanner: $('apiBanner'),
  apiBannerTitle: $('apiBannerTitle'),
  apiBannerBody: $('apiBannerBody'),
  apiBannerAllowSteamBtn: $('apiBannerAllowSteamBtn'),
  apiBannerMatchBtn: $('apiBannerMatchBtn'),
  apiBannerCloseBtn: $('apiBannerCloseBtn'),
  vodMetaStrip: $('vodMetaStrip'),

  presetGrid: $('presetGrid'),
  encoderSelect: $('encoderSelect'),
  qualityGroup: $('qualityGroup'),
  fpsGroup: $('fpsGroup'),
  fpsCustomInput: $('fpsCustomInput'),
  exportVolumeInput: $('exportVolumeInput'),
  exportVolumeResetBtn: $('exportVolumeResetBtn'),
  exportVolumeMuteBtn: $('exportVolumeMuteBtn'),
  exportVolumeIcon: $('exportVolumeIcon'),
  prePadInput: $('prePadInput'),
  postPadInput: $('postPadInput'),
  mergeGapInput: $('mergeGapInput'),
  timingPresetsGroup: $('timingPresetsGroup'),
  outputDirInput: $('outputDirInput'),
  outputDirBrowseBtn: $('outputDirBrowseBtn'),
  outputDirClearBtn: $('outputDirClearBtn'),
  outputDirOpenBtn: $('outputDirOpenBtn'),

  progressPanel: $('progressPanel'),
  progressStageBadge: $('progressStageBadge'),
  progressMessage: $('progressMessage'),
  progressCount: $('progressCount'),
  progressPercent: $('progressPercent'),
  progressBar: $('progressBar'),
  progressFill: $('progressFill'),
  cancelJobBtn: $('cancelJobBtn'),

  matchTabs: $('matchTabs'),
  sortGroup: $('sortGroup'),
  selectTop5Btn: $('selectTop5Btn'),
  selectAllBtn: $('selectAllBtn'),
  deselectAllBtn: $('deselectAllBtn'),
  selectMultiBtn: $('selectMultiBtn'),
  recalcTimingsBtn: $('recalcTimingsBtn'),
  resetSessionBtn: $('resetSessionBtn'),

  emptyState: $('emptyState'),
  emptyTitle: $('emptyTitle'),
  emptyDesc: $('emptyDesc'),
  clipsGrid: $('clipsGrid'),

  selectedCountLabel: $('selectedCountLabel'),
  totalDurationLabel: $('totalDurationLabel'),
  summaryPresetChip: $('summaryPresetChip'),
  summaryEncoderChip: $('summaryEncoderChip'),
  summaryQualityChip: $('summaryQualityChip'),
  openFolderBtn: $('openFolderBtn'),
  exportCapCutBtn: $('exportCapCutBtn'),
  exportBtn: $('exportBtn'),
  exportBtnLabel: $('exportBtnLabel'),

  // Browse modal
  browseModal: $('browseModal'),
  browseModalTitle: $('browseModalTitle'),
  browseUpBtn: $('browseUpBtn'),
  browseDirInput: $('browseDirInput'),
  browseGoBtn: $('browseGoBtn'),
  browseRefreshBtn: $('browseRefreshBtn'),
  browseFilterInput: $('browseFilterInput'),
  browseList: $('browseList'),
  browseSelectedPath: $('browseSelectedPath'),
  browseConfirmBtn: $('browseConfirmBtn'),

  // Preview modal
  previewModal: $('previewModal'),
  previewModalTitle: $('previewModalTitle'),
  previewScoreBadge: $('previewScoreBadge'),
  previewCounter: $('previewCounter'),
  previewSubtitle: $('previewSubtitle'),
  previewSelectToggleBtn: $('previewSelectToggleBtn'),
  previewSelectToggleText: $('previewSelectToggleText'),
  previewGuideToggleBtn: $('previewGuideToggleBtn'),
  previewGuideOverlay: $('previewGuideOverlay'),
  previewModeTabs: $('previewModeTabs'),
  previewSourceTab: $('previewSourceTab'),
  previewExportedTab: $('previewExportedTab'),
  previewStage: $('previewStage'),
  previewVideo: $('previewVideo'),
  previewLoadingOverlay: $('previewLoadingOverlay'),
  previewLoadingText: $('previewLoadingText'),
  previewErrorOverlay: $('previewErrorOverlay'),
  previewErrorText: $('previewErrorText'),
  previewRetryBtn: $('previewRetryBtn'),
  previewEndedOverlay: $('previewEndedOverlay'),
  previewOverlayReplayBtn: $('previewOverlayReplayBtn'),
  previewPlayBtn: $('previewPlayBtn'),
  previewPlayIcon: $('previewPlayIcon'),
  previewReplayBtn: $('previewReplayBtn'),
  previewScrubber: $('previewScrubber'),
  previewTimeLabel: $('previewTimeLabel'),
  previewMuteBtn: $('previewMuteBtn'),
  previewMuteIcon: $('previewMuteIcon'),
  previewVolumeSlider: $('previewVolumeSlider'),
  previewFooterSource: $('previewFooterSource'),
  previewStartMinus: $('previewStartMinus'),
  previewStartPlus: $('previewStartPlus'),
  previewStartVal: $('previewStartVal'),
  previewEndMinus: $('previewEndMinus'),
  previewEndPlus: $('previewEndPlus'),
  previewEndVal: $('previewEndVal'),
  previewFooterExported: $('previewFooterExported'),
  previewExportedMeta: $('previewExportedMeta'),
  previewOpenFolderBtn: $('previewOpenFolderBtn'),
  previewDownloadLink: $('previewDownloadLink'),

  // Roster switch modal
  rosterModal: $('rosterModal'),
  rosterMatchSubtitle: $('rosterMatchSubtitle'),
  rosterMatchBar: $('rosterMatchBar'),
  rosterBody: $('rosterBody'),
  rosterLinkWrap: $('rosterLinkWrap'),
  rosterLinkTwitchToggle: $('rosterLinkTwitchToggle'),

  // Save account modal
  accountModal: $('accountModal'),
  accountForm: $('accountForm'),
  modalSteamIdInput: $('modalSteamIdInput'),
  modalAccountNameInput: $('modalAccountNameInput'),
  accountModalError: $('accountModalError'),
  accountSubmitBtn: $('accountSubmitBtn'),

  // Settings & Cache modal
  settingsModal: $('settingsModal'),
  apiKeyStatusPill: $('apiKeyStatusPill'),
  settingsApiKeyInput: $('settingsApiKeyInput'),
  saveApiKeyBtn: $('saveApiKeyBtn'),
  clearApiKeyBtn: $('clearApiKeyBtn'),
  settingsCacheLimitInput: $('settingsCacheLimitInput'),
  saveCacheLimitBtn: $('saveCacheLimitBtn'),
  cacheTotalLabel: $('cacheTotalLabel'),
  refreshCacheStatsBtn: $('refreshCacheStatsBtn'),
  cacheStatsRows: $('cacheStatsRows'),
  clearAllCacheBtn: $('clearAllCacheBtn'),
  settingsModalFootInfo: $('settingsModalFootInfo'),

  toastContainer: $('toastContainer'),
};

// Formatting helpers
function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

function formatDurationShort(sec) {
  const val = Math.max(0, Number(sec) || 0);
  return `${val.toFixed(1)}с`;
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b <= 0) return '0 Б';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  const val = b / Math.pow(1024, idx);
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(idx >= 3 ? 2 : 1)} ${units[idx]}`;
}

function formatDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatRenderTime(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return `${Math.round(n)}мс`;
  return `${(n / 1000).toFixed(1)}с`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getMultiClass(killCount, multiLabel) {
  const k = Number(killCount) || 1;
  if (k >= 4 || (multiLabel && /^[456789]K/i.test(multiLabel))) return 'k4';
  if (k === 3 || multiLabel === '3K') return 'k3';
  if (k === 2 || multiLabel === '2K') return 'k2';
  return '';
}

function getMultiBadgeText(clip) {
  if (clip.multiLabel) return clip.multiLabel;
  const k = Number(clip.killCount) || 1;
  return k >= 6 ? '6K+' : `${k}K`;
}

function showToast(message, kind = 'info', ttlMs = 4200) {
  const el = document.createElement('div');
  el.className = `toast ${kind === 'ok' ? 'is-ok' : kind === 'err' ? 'is-err' : kind === 'warn' ? 'is-warn' : ''}`;
  el.textContent = message;
  els.toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.18s ease';
    setTimeout(() => el.remove(), 200);
  }, ttlMs);
}

function clearInfoToasts() {
  if (!els.toastContainer) return;
  els.toastContainer.querySelectorAll('.toast.is-ok, .toast:not(.is-err)').forEach((t) => t.remove());
}

// API helper
async function apiFetch(url, options = {}) {
  const init = {
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  };
  const res = await fetch(url, init);
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  if (!res.ok) {
    const errMsg = data?.error || data?.message || `HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return data;
}

// Local preferences & session persistence
const PREFS_KEY = 'deadlock_clipper_prefs_v1';
const SESSION_KEY = 'deadlock_clipper_session_v1';
let sessionSaveTimer = null;
let sessionDirty = false;
let prefsSaveTimer = null;
let prefsDirty = false;

function flushSessionState() {
  if (sessionSaveTimer) {
    clearTimeout(sessionSaveTimer);
    sessionSaveTimer = null;
  }
  if (!sessionDirty) return;
  sessionDirty = false;
  try {
    if (!state.analyzeResult || state.clips.length === 0) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    const payload = {
      savedAt: Date.now(),
      videoPath: state.videoPath,
      displaySource: els.videoPathInput.value.trim(),
      videoDurationS: state.videoDurationS,
      activeMatchId: state.activeMatchId,
      lastMergeGapS: state.lastMergeGapS,
      analyzeResult: {
        ...state.analyzeResult,
        // Keep match metadata & rosters; clips are stored flat with user trims/selection
        matches: state.matches.map((m) => ({ ...m, clips: [] })),
      },
      clips: state.clips.map((c) => ({ ...c, exportError: null })),
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or serialization errors
  }
}

function saveSessionState({ immediate = false } = {}) {
  sessionDirty = true;
  if (immediate) {
    flushSessionState();
    return;
  }
  if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(flushSessionState, 200);
}

function loadSessionState() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return false;
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object' || !Array.isArray(s.clips) || s.clips.length === 0) {
      return false;
    }
    state.videoPath = typeof s.videoPath === 'string' ? s.videoPath : state.videoPath;
    state.displaySource =
      typeof s.displaySource === 'string' && s.displaySource.trim()
        ? s.displaySource.trim()
        : '';
    state.videoDurationS = Number(s.videoDurationS) || 0;
    state.lastMergeGapS = Number(s.lastMergeGapS) || state.mergeGapS;
    state.analyzeResult = s.analyzeResult && typeof s.analyzeResult === 'object' ? s.analyzeResult : null;
    state.matches = Array.isArray(s.analyzeResult?.matches) ? s.analyzeResult.matches : [];
    state.clips = s.clips.filter((c) => c && typeof c === 'object' && c.id != null);
    state.activeMatchId = typeof s.activeMatchId === 'string' ? s.activeMatchId : 'all';
    if (
      state.activeMatchId !== 'all' &&
      !state.matches.some((m) => String(m.matchId) === state.activeMatchId)
    ) {
      state.activeMatchId = 'all';
    }
    return state.clips.length > 0;
  } catch {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch {
      // ignore
    }
    return false;
  }
}

function resetSessionState() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
  closeEventSource();
  state.analyzeResult = null;
  state.displaySource = '';
  state.matches = [];
  state.clips = [];
  state.activeMatchId = 'all';
  state.preview.prefetched.clear();
  state.preview.readyKeys.clear();
  state.preview.warmupToken++;
  syncSourceModeUI();
  els.progressPanel.hidden = true;
  hideApiBanner();
  renderVodMeta(null);
  renderMatchTabs();
  renderClipsGrid();
  updateButtonsState();
  updateExportBar();
  showToast('Сессия сброшена', 'info');
}

function isClipMode() {
  const val = String(els.videoPathInput?.value || '').trim();
  if (!val) return false;
  if (isTwitchClipUrl(val)) return true;
  if (isTwitchVodUrl(val)) return false;
  if (state.analyzeResult?.sourceType === 'twitch_clip') {
    const metaUrl = String(state.analyzeResult?.twitchMeta?.canonicalUrl || '').trim();
    const internalPath = String(state.analyzeResult?.videoPath || '').trim();
    return val === metaUrl || val === internalPath;
  }
  return false;
}

function syncSourceModeUI() {
  document.body.classList.toggle('is-clip-mode', isClipMode());
}

function loadLocalPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.preset && PRESETS[p.preset]) state.preset = p.preset;
    if (p.quality && QUALITY_LABELS[p.quality]) state.quality = p.quality;
    if (p.sortMode === 'time' || p.sortMode === 'score') state.sortMode = p.sortMode;
    if (typeof p.fps === 'number' && Number.isFinite(p.fps) && p.fps >= 1 && p.fps <= 240) {
      state.fps = Math.round(p.fps);
    }
    if (typeof p.volume === 'number' && Number.isFinite(p.volume) && p.volume >= 0 && p.volume <= 200) {
      state.volume = Math.round(p.volume);
      if (state.volume > 0) state.lastNonZeroExportVol = state.volume;
    }
    if (typeof p.previewVolume === 'number' && p.previewVolume >= 0 && p.previewVolume <= 1) {
      state.previewVolume = p.previewVolume;
    }
    if (typeof p.previewMuted === 'boolean') state.previewMuted = p.previewMuted;
    if (typeof p.previewGuide916 === 'boolean') state.preview.guide916 = p.previewGuide916;
    if (typeof p.prePadS === 'number' && p.prePadS >= 0 && p.prePadS <= 30) state.prePadS = p.prePadS;
    if (typeof p.postPadS === 'number' && p.postPadS >= 0 && p.postPadS <= 30) state.postPadS = p.postPadS;
    if (typeof p.mergeGapS === 'number' && p.mergeGapS >= 1 && p.mergeGapS <= 30) state.mergeGapS = p.mergeGapS;
    if (typeof p.videoPath === 'string') state.videoPath = p.videoPath;
    if (typeof p.outputDir === 'string') state.outputDir = p.outputDir;
    if (typeof p.encoder === 'string') state.encoder = p.encoder;
  } catch {
    // Ignore storage errors
  }
}

function flushLocalPrefs() {
  if (prefsSaveTimer) {
    clearTimeout(prefsSaveTimer);
    prefsSaveTimer = null;
  }
  if (!prefsDirty) return;
  prefsDirty = false;
  try {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        preset: state.preset,
        encoder: state.encoder,
        quality: state.quality,
        fps: state.fps,
        volume: state.volume,
        previewVolume: state.previewVolume,
        previewMuted: state.previewMuted,
        previewGuide916: state.preview.guide916,
        prePadS: state.prePadS,
        postPadS: state.postPadS,
        mergeGapS: state.mergeGapS,
        videoPath: state.videoPath,
        outputDir: state.outputDir,
        sortMode: state.sortMode,
      }),
    );
  } catch {
    // Ignore storage errors
  }
}

function saveLocalPrefs({ debounced = false } = {}) {
  prefsDirty = true;
  if (!debounced) {
    flushLocalPrefs();
    return;
  }
  if (prefsSaveTimer) clearTimeout(prefsSaveTimer);
  prefsSaveTimer = setTimeout(flushLocalPrefs, 150);
}

// Health & Encoders
async function loadHealth() {
  try {
    const data = await apiFetch('/api/health');
    state.health = data;

    const encoders = Array.isArray(data.encoders) ? data.encoders : [];
    const activeEnc =
      encoders.find((e) => e.id === data.defaultEncoder && e.available) ||
      encoders.find((e) => e.recommended && e.available) ||
      encoders.find((e) => e.available);

    const isGpu = activeEnc && activeEnc.id !== 'libx264';
    els.ffmpegDot.className = `status-dot ${data.ok ? (isGpu ? 'is-gpu' : 'is-ok') : 'is-err'}`;

    const verShort = data.ffmpegVersion ? String(data.ffmpegVersion).split(' ')[0] : 'FFmpeg';
    const encFull = activeEnc ? activeEnc.label || activeEnc.id : data.defaultEncoder || 'CPU';
    const encId = String(activeEnc?.id || data.defaultEncoder || '').toLowerCase();
    const compactEnc = encId.includes('nvenc')
      ? 'NVENC GPU'
      : encId.includes('amf')
        ? 'AMF GPU'
        : encId.includes('qsv')
          ? 'QSV GPU'
          : 'x264 CPU';
    els.ffmpegStatusText.textContent = data.ok ? compactEnc : 'Нет FFmpeg';
    els.ffmpegStatusText.title = `FFmpeg ${verShort} · ${encFull}\n${data.ffmpegPath || ''}`;

    // Populate encoder dropdown
    els.encoderSelect.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = activeEnc
      ? `Авто (${activeEnc.label || activeEnc.id})`
      : 'Авто (рекомендуется)';
    els.encoderSelect.appendChild(autoOpt);

    for (const enc of encoders) {
      const opt = document.createElement('option');
      opt.value = enc.id;
      const suffix = enc.available
        ? enc.recommended
          ? ' — рекомендуемый'
          : ''
        : ' (недоступен)';
      opt.textContent = `${enc.label || enc.id}${suffix}`;
      if (!enc.available) opt.disabled = true;
      els.encoderSelect.appendChild(opt);
    }

    // Restore preferred encoder if available
    const validEncoder =
      state.encoder === 'auto' || encoders.some((e) => e.id === state.encoder && e.available);
    state.encoder = validEncoder ? state.encoder : 'auto';
    els.encoderSelect.value = state.encoder;
    els.staleServerBanner.hidden = !Boolean(data.stale);
    updateExportBar();
  } catch (err) {
    els.ffmpegDot.className = 'status-dot is-err';
    els.ffmpegStatusText.textContent = 'Сервер недоступен';
    showToast(`Не удалось проверить FFmpeg: ${err.message}`, 'err');
  }
}

async function checkServerStaleness() {
  try {
    const data = await apiFetch('/api/health');
    state.health = data;
    els.staleServerBanner.hidden = !Boolean(data.stale);
  } catch {
    // Ignore transient check errors
  }
}

// Settings & Cache Modal
let armedClearBtn = null;
let armedClearTimer = null;

function disarmClearButton() {
  if (armedClearTimer) {
    clearTimeout(armedClearTimer);
    armedClearTimer = null;
  }
  if (armedClearBtn) {
    armedClearBtn.classList.remove('btn-confirm-armed');
    if (armedClearBtn.dataset.origText) {
      armedClearBtn.textContent = armedClearBtn.dataset.origText;
    }
    armedClearBtn = null;
  }
}

function renderSettingsUI(s) {
  const src = s.apiKeySource || 'none';
  if (s.hasApiKey) {
    const label =
      src === 'env'
        ? `Из env${s.apiKeyMasked ? ` · ${s.apiKeyMasked}` : ''}`
        : `Задан${s.apiKeyMasked ? ` · ${s.apiKeyMasked}` : ''}`;
    els.apiKeyStatusPill.textContent = label;
    els.apiKeyStatusPill.className = 'match-cache-pill is-ok';
    els.clearApiKeyBtn.disabled = src !== 'settings';
  } else {
    els.apiKeyStatusPill.textContent = 'Не задан';
    els.apiKeyStatusPill.className = 'match-cache-pill';
    els.clearApiKeyBtn.disabled = true;
  }
  if (typeof s.segmentCacheMaxMb === 'number') {
    els.settingsCacheLimitInput.value = String(s.segmentCacheMaxMb);
  }
}

function renderCacheStats(stats) {
  if (!stats) {
    els.cacheStatsRows.innerHTML = '<div class="browse-empty">Не удалось загрузить статистику кэша</div>';
    els.cacheTotalLabel.textContent = '—';
    return;
  }
  els.cacheTotalLabel.textContent = `Всего: ${formatBytes(stats.totalBytes || 0)}`;
  const rows = [
    {
      scope: 'segments',
      title: 'Сегменты Twitch',
      meta: `${stats.segments?.files ?? 0} файлов · ${formatBytes(stats.segments?.bytes || 0)}${
        stats.segments?.maxBytes ? ` / ${formatBytes(stats.segments.maxBytes)}` : ''
      }`,
      bytes: stats.segments?.bytes || 0,
      files: stats.segments?.files || 0,
    },
    {
      scope: 'previews',
      title: 'Превью MP4',
      meta: `${stats.previews?.files ?? 0} файлов · ${formatBytes(stats.previews?.bytes || 0)}`,
      bytes: stats.previews?.bytes || 0,
      files: stats.previews?.files || 0,
    },
    {
      scope: 'thumbs',
      title: 'Миниатюры',
      meta: `${stats.thumbs?.files ?? 0} файлов · ${formatBytes(stats.thumbs?.bytes || 0)}`,
      bytes: stats.thumbs?.bytes || 0,
      files: stats.thumbs?.files || 0,
    },
    {
      scope: 'api',
      title: 'Кэш Deadlock API',
      meta: `${stats.api?.files ?? 0} файлов · ${formatBytes(stats.api?.bytes || 0)}`,
      bytes: stats.api?.bytes || 0,
      files: stats.api?.files || 0,
    },
  ];
  els.cacheStatsRows.innerHTML = rows
    .map(
      (r) => `
      <div class="cache-row">
        <div class="cache-row-info">
          <span class="cache-row-name">${r.title}</span>
          <span class="cache-row-meta">${r.meta}</span>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-clear-scope="${r.scope}" ${r.files === 0 ? 'disabled' : ''}>Очистить</button>
      </div>
    `,
    )
    .join('');
  els.clearAllCacheBtn.disabled = (stats.totalBytes || 0) === 0 && rows.every((r) => r.files === 0);
}

async function openSettingsModal() {
  disarmClearButton();
  els.settingsApiKeyInput.value = '';
  els.settingsModal.hidden = false;
  els.settingsModalFootInfo.textContent = state.health?.buildId
    ? `build: ${state.health.buildId}`
    : '';
  await Promise.all([loadSettingsData(), loadCacheStatsData()]);
}

async function loadSettingsData() {
  try {
    const data = await apiFetch('/api/settings');
    renderSettingsUI(data);
  } catch (err) {
    showToast(`Не удалось загрузить настройки: ${err.message}`, 'err');
  }
}

async function loadCacheStatsData() {
  try {
    const data = await apiFetch('/api/cache/stats');
    renderCacheStats(data);
  } catch (err) {
    renderCacheStats(null);
    showToast(`Ошибка статистики кэша: ${err.message}`, 'err');
  }
}

async function handleSaveApiKey() {
  const key = els.settingsApiKeyInput.value.trim();
  if (!key) {
    showToast('Вставьте API-ключ для сохранения', 'warn');
    els.settingsApiKeyInput.focus();
    return;
  }
  els.saveApiKeyBtn.disabled = true;
  try {
    const data = await apiFetch('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ deadlockApiKey: key }),
    });
    els.settingsApiKeyInput.value = '';
    renderSettingsUI(data);
    showToast('API-ключ сохранён', 'ok');
  } catch (err) {
    showToast(`Ошибка сохранения ключа: ${err.message}`, 'err');
  } finally {
    els.saveApiKeyBtn.disabled = false;
  }
}

async function handleClearApiKey() {
  els.clearApiKeyBtn.disabled = true;
  try {
    const data = await apiFetch('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ clearApiKey: true }),
    });
    renderSettingsUI(data);
    showToast('API-ключ удалён', 'info');
  } catch (err) {
    showToast(`Ошибка удаления ключа: ${err.message}`, 'err');
  }
}

async function handleSaveCacheLimit() {
  const mb = Math.round(readNumber(els.settingsCacheLimitInput, 1536, 128, 10240));
  els.saveCacheLimitBtn.disabled = true;
  try {
    const data = await apiFetch('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ segmentCacheMaxMb: mb }),
    });
    renderSettingsUI(data);
    await loadCacheStatsData();
    showToast(`Лимит кэша сегментов: ${mb} МБ`, 'ok');
  } catch (err) {
    showToast(`Ошибка сохранения лимита: ${err.message}`, 'err');
  } finally {
    els.saveCacheLimitBtn.disabled = false;
  }
}

async function handleClearCacheClick(btn) {
  const scope = btn.dataset.clearScope;
  if (!scope) return;

  // 2-click inline confirmation (no harsh native confirm())
  if (armedClearBtn !== btn) {
    disarmClearButton();
    armedClearBtn = btn;
    btn.dataset.origText = btn.textContent;
    btn.textContent = scope === 'all' ? 'Точно очистить?' : 'Подтвердить';
    btn.classList.add('btn-confirm-armed');
    armedClearTimer = setTimeout(disarmClearButton, 4000);
    return;
  }

  disarmClearButton();
  btn.disabled = true;
  try {
    const data = await apiFetch('/api/cache/clear', {
      method: 'POST',
      body: JSON.stringify({ scope }),
    });
    renderCacheStats(data.stats);
    const clearedText = data.cleared
      ? ` (${data.cleared.files} файлов, ${formatBytes(data.cleared.bytes)})`
      : '';
    showToast(`Кэш очищен${clearedText}`, 'ok');
  } catch (err) {
    showToast(`Ошибка очистки кэша: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

// Accounts (1-click streamer chips)
const RECENT_KEY = 'deadlock_clipper_recent_v1';

function loadRecentSources() {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    state.recentSources = Array.isArray(parsed)
      ? parsed.filter((x) => typeof x === 'string' && x.trim()).slice(0, 6)
      : [];
  } catch {
    state.recentSources = [];
  }
}

function saveRecentSources() {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(state.recentSources.slice(0, 6)));
  } catch {
    // Ignore storage errors
  }
}

function addRecentSource(pathOrUrl) {
  const val = String(pathOrUrl || '').trim();
  if (!val) return;
  state.recentSources = [val, ...state.recentSources.filter((x) => x !== val)].slice(0, 6);
  saveRecentSources();
  if (!els.recentPopover.hidden) renderRecentList();
}

function getSourceDisplayName(src) {
  const m = String(src || '').match(/twitch\.tv\/videos\/(\d+)/i);
  if (m) return `Twitch VOD #${m[1]}`;
  const parts = String(src || '').split(/[\\/]/);
  return parts[parts.length - 1] || src;
}

function renderRecentList() {
  if (state.recentSources.length === 0) {
    els.recentList.innerHTML = '<div class="recent-empty">Пока нет недавних источников</div>';
    return;
  }
  els.recentList.innerHTML = state.recentSources
    .map((src, idx) => {
      const isTw = isTwitchUrl(src);
      const title = getSourceDisplayName(src);
      return `
        <div class="recent-item" data-recent-idx="${idx}" role="menuitem">
          <span class="recent-item-badge ${isTw ? 'is-twitch' : ''}">${isTw ? 'TW' : 'VOD'}</span>
          <span class="recent-item-body">
            <span class="recent-item-title">${escapeHtml(title)}</span>
            <span class="recent-item-path">${escapeHtml(src)}</span>
          </span>
          <button type="button" class="recent-item-remove" data-remove-recent="${idx}" title="Убрать из списка" aria-label="Убрать из списка">×</button>
        </div>
      `;
    })
    .join('');
}

function toggleRecentPopover(forceState) {
  const nextOpen = typeof forceState === 'boolean' ? forceState : els.recentPopover.hidden;
  els.recentPopover.hidden = !nextOpen;
  els.recentBtn.setAttribute('aria-expanded', String(nextOpen));
  if (nextOpen) renderRecentList();
}

function updateAdvancedIndicator() {
  const active = Boolean(
    els.matchIdInput.value.trim() ||
      els.allowSteamToggle.checked ||
      els.forceRefetchToggle.checked,
  );
  els.advancedDot.hidden = !active;
}

function setMatchCacheStatus(text, kind = '') {
  if (!text) {
    els.matchCacheStatus.hidden = true;
    els.matchCacheStatus.textContent = '';
    els.matchCacheStatus.className = 'match-cache-pill';
    return;
  }
  els.matchCacheStatus.textContent = text;
  els.matchCacheStatus.className = `match-cache-pill${kind ? ` is-${kind}` : ''}`;
  els.matchCacheStatus.hidden = false;
}

async function handleCheckMatchCache() {
  const matchId = els.matchIdInput.value.trim();
  if (!matchId) {
    setMatchCacheStatus('Введите Match ID', 'warn');
    els.matchIdInput.focus();
    return;
  }
  els.checkMatchCacheBtn.disabled = true;
  setMatchCacheStatus('Проверка…', '');
  try {
    const data = await apiFetch(`/api/check-match?matchId=${encodeURIComponent(matchId)}`);
    if (data.status === 'local' || data.inLocalCache) {
      setMatchCacheStatus('В локальном кэше', 'ok');
    } else if (data.status === 's3' || data.inS3 === true) {
      setMatchCacheStatus('Есть в кэше S3', 'ok');
    } else {
      setMatchCacheStatus('Нет в базе S3 (нужен ingest солей)', 'warn');
    }
  } catch (err) {
    setMatchCacheStatus(err.message || 'Ошибка проверки', 'err');
  } finally {
    els.checkMatchCacheBtn.disabled = false;
  }
}

function setAdvancedOpen(open) {
  els.advancedDrawer.hidden = !open;
  els.advancedToggleBtn.setAttribute('aria-expanded', String(open));
}

function showApiBanner({
  kind = 'warn',
  title = '',
  message = '',
  showMatchHint = false,
  showAllowSteamBtn = false,
}) {
  els.apiBanner.classList.toggle('is-error', kind === 'error');
  els.apiBannerTitle.textContent = title;
  els.apiBannerBody.textContent = message;
  els.apiBannerMatchBtn.hidden = !showMatchHint;
  els.apiBannerAllowSteamBtn.hidden = !showAllowSteamBtn;
  els.apiBanner.hidden = false;
}

function isNotInS3Error(msg, code) {
  return code === 'NOT_IN_S3' || /не проиндексирован|кэше\s*S3|NOT_IN_S3/i.test(String(msg || ''));
}

function showNotInS3Banner(msg) {
  showApiBanner({
    kind: 'warn',
    title: 'Матч ещё не в кэше S3',
    message: msg,
    showMatchHint: false,
    showAllowSteamBtn: true,
  });
}

function showRateLimitBanner(msg) {
  const raw = String(msg || '').trim();
  const stripped = raw.replace(/^Лимит запросов Deadlock API\s*:?\s*/i, '');
  const hasMatchId = Boolean(els.matchIdInput.value.trim());
  showApiBanner({
    kind: 'error',
    title: 'Лимит запросов Deadlock API',
    message: stripped || raw,
    showMatchHint: !hasMatchId,
  });
}

function hideApiBanner() {
  els.apiBanner.hidden = true;
}

async function loadAccounts() {
  try {
    const data = await apiFetch('/api/accounts');
    state.accounts = Array.isArray(data.accounts) ? data.accounts : [];
    renderStreamerChips();
  } catch (err) {
    console.warn('Accounts load error:', err);
  }
}

function renderStreamerChips(selectSteamId) {
  if (typeof selectSteamId === 'string') {
    state.selectedAccountId = selectSteamId;
  }
  if (
    state.selectedAccountId &&
    !state.accounts.some((a) => String(a.steamId3) === String(state.selectedAccountId))
  ) {
    state.selectedAccountId = '';
  }

  const autoActive = !state.selectedAccountId;
  let html = `
    <button type="button" class="streamer-chip ${autoActive ? 'is-active' : ''}" data-account-id="" role="radio" aria-checked="${autoActive}" title="Автоматический поиск стримера по сохранённым аккаунтам и маркеру убийства">
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M21 21l-4.35-4.35" />
      </svg>
      <span>Автопоиск</span>
    </button>
  `;

  for (const acc of state.accounts) {
    const idStr = String(acc.steamId3);
    const active = state.selectedAccountId === idStr;
    const name = acc.name || `ID ${idStr}`;
    html += `
      <button type="button" class="streamer-chip ${active ? 'is-active' : ''}" data-account-id="${escapeHtml(idStr)}" role="radio" aria-checked="${active}" title="${escapeHtml(name)} — Steam ID3: ${escapeHtml(idStr)}">
        <span>${escapeHtml(name)}</span>
        <span class="streamer-chip-id">${escapeHtml(idStr)}</span>
        <span class="streamer-chip-del" data-delete-account="${escapeHtml(idStr)}" role="button" tabindex="0" title="Удалить аккаунт" aria-label="Удалить ${escapeHtml(name)}">×</span>
      </button>
    `;
  }

  html += `
    <button type="button" class="streamer-chip chip-add" id="addAccountChip" title="Добавить стримера по Steam ID3, ID64 или ссылке на профиль">
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M12 5v14M5 12h14" />
      </svg>
      <span>Добавить</span>
    </button>
  `;

  els.streamerChips.innerHTML = html;
}

async function handleSaveAccount(steamIdRaw, name) {
  const data = await apiFetch('/api/accounts', {
    method: 'POST',
    body: JSON.stringify({ steamId3: String(steamIdRaw).trim(), name: String(name).trim() }),
  });
  const savedId = String(data?.account?.steamId3 || '').trim();
  if (Array.isArray(data?.accounts)) {
    state.accounts = data.accounts;
  } else {
    await loadAccounts();
  }
  const selectId =
    savedId ||
    state.accounts.find((a) => a.name === name)?.steamId3 ||
    String(steamIdRaw).trim();
  renderStreamerChips(String(selectId));
  showToast(`Аккаунт «${name}» добавлен`, 'ok');
}

async function handleDeleteAccount(id) {
  if (!id) return;
  try {
    const data = await apiFetch(`/api/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (Array.isArray(data?.accounts)) {
      state.accounts = data.accounts;
    } else {
      await loadAccounts();
    }
    const nextSel = state.selectedAccountId === String(id) ? '' : state.selectedAccountId;
    renderStreamerChips(nextSel);
    showToast('Аккаунт удалён', 'info');
  } catch (err) {
    showToast(`Ошибка удаления: ${err.message}`, 'err');
  }
}

// Progress Panel
function showProgress({ stage, percent = 0, message = '', current, total, status = 'running' }) {
  els.progressPanel.hidden = false;
  els.progressPanel.classList.toggle('is-done', status === 'done');
  els.progressPanel.classList.toggle('is-error', status === 'error');
  els.progressPanel.classList.toggle('is-cancelled', status === 'cancelled');

  els.progressStageBadge.textContent = STAGE_LABELS[stage] || stage || 'Работа';
  els.progressMessage.textContent = message || 'Выполняется…';

  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  els.progressPercent.textContent = `${pct}%`;
  els.progressFill.style.width = `${pct}%`;
  els.progressBar.setAttribute('aria-valuenow', String(pct));

  if (typeof current === 'number' && typeof total === 'number' && total > 0) {
    els.progressCount.hidden = false;
    els.progressCount.textContent = `${current} / ${total}`;
  } else {
    els.progressCount.hidden = true;
  }

  const canCancel = status === 'running' && (state.isAnalyzing || state.isExporting) && Boolean(state.activeJobId);
  els.cancelJobBtn.hidden = !canCancel;
  if (!canCancel) {
    els.cancelJobBtn.disabled = false;
    els.cancelJobBtn.textContent = 'Отменить';
  }
}

async function cancelActiveJob() {
  const jobId = state.activeJobId;
  if (!jobId || state.isCancelling) return;
  state.isCancelling = true;
  els.cancelJobBtn.disabled = true;
  els.cancelJobBtn.textContent = 'Отмена…';
  try {
    await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
    });
  } catch (err) {
    state.isCancelling = false;
    els.cancelJobBtn.disabled = false;
    els.cancelJobBtn.textContent = 'Отменить';
    showToast(`Не удалось отменить задачу: ${err.message}`, 'err');
  }
}

// Close active SSE & active job persistence
const ACTIVE_JOB_KEY = 'deadlock_clipper_active_job_v1';

function saveActiveJob(jobId, type) {
  try {
    if (!jobId) localStorage.removeItem(ACTIVE_JOB_KEY);
    else localStorage.setItem(ACTIVE_JOB_KEY, JSON.stringify({ jobId, type, savedAt: Date.now() }));
  } catch {
    // Ignore storage errors
  }
}

function loadActiveJob() {
  try {
    const raw = localStorage.getItem(ACTIVE_JOB_KEY);
    if (!raw) return null;
    const j = JSON.parse(raw);
    if (!j || !j.jobId || (j.type !== 'analyze' && j.type !== 'export')) return null;
    return j;
  } catch {
    return null;
  }
}

function clearActiveJob() {
  saveActiveJob(null);
}

function closeEventSource() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function attachAnalyzeJob(jobId) {
  closeEventSource();
  cancelPreviewWarmup();
  clearInfoToasts();
  saveActiveJob(jobId, 'analyze');
  state.activeJobId = jobId;
  state.isCancelling = false;
  state.isAnalyzing = true;
  els.cancelJobBtn.hidden = false;
  els.cancelJobBtn.disabled = false;
  els.cancelJobBtn.textContent = 'Отменить';
  updateButtonsState();

  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);
  state.eventSource = es;

  es.addEventListener('progress', (e) => {
    const data = safeParseJson(e.data);
    if (!data) return;
    showProgress({
      stage: data.stage || 'analyze',
      percent: data.percent ?? 0,
      message: data.message || 'Анализ…',
      current: data.current,
      total: data.total,
    });
  });

  es.addEventListener('done', (e) => {
    const data = safeParseJson(e.data) || {};
    const result = data.result || data;
    closeEventSource();
    clearActiveJob();
    state.activeJobId = null;
    state.isCancelling = false;
    state.isAnalyzing = false;
    handleAnalyzeComplete(result);
  });

  es.addEventListener('cancelled', (e) => {
    const data = safeParseJson(e.data) || {};
    closeEventSource();
    clearActiveJob();
    state.activeJobId = null;
    state.isCancelling = false;
    state.isAnalyzing = false;
    showProgress({
      stage: 'cancelled',
      percent: 0,
      message: data.message || 'Задача отменена пользователем',
      status: 'cancelled',
    });
    showToast('Задача отменена', 'warn');
    updateButtonsState();
  });

  es.addEventListener('error', (e) => {
    if (e.data) {
      const data = safeParseJson(e.data);
      const msg = data?.message || 'Ошибка анализа';
      closeEventSource();
      clearActiveJob();
      state.activeJobId = null;
      state.isCancelling = false;
      state.isAnalyzing = false;
      showProgress({
        stage: 'error',
        percent: 100,
        message: msg,
        status: 'error',
      });
      if (isNotInS3Error(msg, data?.code)) {
        showNotInS3Banner(msg);
      } else if (/429|лимит|quota|next_request_in/i.test(msg)) {
        showRateLimitBanner(msg);
      } else {
        showToast(msg, 'err', 6000);
      }
      updateButtonsState();
    } else if (es.readyState === EventSource.CLOSED && state.isAnalyzing) {
      closeEventSource();
      clearActiveJob();
      state.activeJobId = null;
      state.isCancelling = false;
      state.isAnalyzing = false;
      showProgress({
        stage: 'error',
        percent: 100,
        message: 'Соединение с сервером прервано',
        status: 'error',
      });
      updateButtonsState();
    }
  });
}

function attachExportJob(jobId, totalCount = 0) {
  closeEventSource();
  cancelPreviewWarmup();
  clearInfoToasts();
  saveActiveJob(jobId, 'export');
  state.activeJobId = jobId;
  state.isCancelling = false;
  state.isExporting = true;
  els.cancelJobBtn.hidden = false;
  els.cancelJobBtn.disabled = false;
  els.cancelJobBtn.textContent = 'Отменить';
  updateButtonsState();

  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);
  state.eventSource = es;

  es.addEventListener('progress', (e) => {
    const data = safeParseJson(e.data);
    if (!data) return;

    if (data.clipId && !state.activeRenderClipIds.has(data.clipId)) {
      state.activeRenderClipIds.add(data.clipId);
      refreshClipCard(data.clipId);
    }

    showProgress({
      stage: data.stage || 'export',
      percent: data.percent ?? 0,
      current: data.current,
      total: data.total ?? totalCount,
      message: data.message || 'Экспорт…',
    });
  });

  es.addEventListener('clip_done', (e) => {
    const data = safeParseJson(e.data);
    if (!data || !data.clipId) return;
    const clip = state.clips.find((c) => c.id === data.clipId);
    if (clip) {
      clip.exported = {
        outputPath: data.outputPath,
        sizeBytes: data.sizeBytes,
        durationS: data.durationS,
        renderMs: data.renderMs,
        url: data.url || (data.outputPath ? `/api/output?path=${encodeURIComponent(data.outputPath)}` : ''),
      };
      clip.exportError = null;
    }
    state.activeRenderClipIds.delete(data.clipId);
    refreshClipCard(data.clipId);
  });

  es.addEventListener('done', (e) => {
    const raw = safeParseJson(e.data) || {};
    const data = raw.result || raw;
    closeEventSource();
    clearActiveJob();

    const prevActive = [...state.activeRenderClipIds];
    state.activeRenderClipIds.clear();
    state.activeJobId = null;
    state.isCancelling = false;
    state.isExporting = false;
    for (const id of prevActive) refreshClipCard(id);

    if (data.draftDir) {
      state.lastOutputDir = data.draftDir;
    } else if (data.outputDir) {
      state.lastOutputDir = data.outputDir;
    }

    if (Array.isArray(data.exported)) {
      for (const item of data.exported) {
        const cid = item.clipId || item.id;
        const clip = state.clips.find((c) => c.id === cid);
        if (clip && !clip.exported && item.outputPath) {
          clip.exported = {
            outputPath: item.outputPath,
            sizeBytes: item.sizeBytes,
            durationS: item.durationS,
            renderMs: item.renderMs,
            url: item.url || `/api/output?path=${encodeURIComponent(item.outputPath)}`,
          };
          refreshClipCard(cid);
        }
      }
    }

    const exportedCount = Array.isArray(data.exported) ? data.exported.length : totalCount;
    const encUsed = data.encoderUsed ? ` ${data.encoderUsed}` : '';
    const timeStr = data.totalMs ? ` за ${formatRenderTime(data.totalMs)}` : '';
    const isCapCut = Boolean(data.draftDir);
    const clipCount = Number(data.clipCount) || exportedCount;
    const launch = data.capcutLaunch || null;
    const doneMsg = isCapCut
      ? data.registeredInCapCut !== false
        ? launch?.launched
          ? `Проект CapCut «${data.draftName || 'Draft'}» готов (${clipCount} клип.) — CapCut запущен, проект первый в списке.`
          : launch?.alreadyRunning
            ? `Проект CapCut «${data.draftName || 'Draft'}» готов (${clipCount} клип.). CapCut уже открыт — перезапустите его, чтобы проект появился.`
            : `Проект CapCut «${data.draftName || 'Draft'}» готов (${clipCount} клип.). Перезапустите CapCut, если он открыт.`
        : `Папка CapCut и .edl «${data.draftName || 'Draft'}» готовы (${clipCount} клип.)`
      : `Экспортировано ${exportedCount} ${pluralRu(exportedCount, 'клип', 'клипа', 'клипов')}${timeStr}${encUsed}`;

    showProgress({
      stage: 'done',
      percent: 100,
      current: isCapCut ? clipCount : exportedCount,
      total: totalCount || clipCount,
      message: doneMsg,
      status: 'done',
    });

    const toastKind = isCapCut && launch?.alreadyRunning ? 'warn' : 'ok';
    showToast(doneMsg, toastKind, isCapCut ? 7000 : 4500);
    updateButtonsState();
    saveSessionState();
    setTimeout(() => {
      if (!state.isAnalyzing && !state.isExporting && els.progressPanel.classList.contains('is-done')) {
        els.progressPanel.hidden = true;
      }
    }, 4000);
  });

  es.addEventListener('cancelled', (e) => {
    const data = safeParseJson(e.data) || {};
    closeEventSource();
    clearActiveJob();

    const prevActive = [...state.activeRenderClipIds];
    state.activeRenderClipIds.clear();
    state.activeJobId = null;
    state.isCancelling = false;
    state.isExporting = false;
    for (const id of prevActive) refreshClipCard(id);

    showProgress({
      stage: 'cancelled',
      percent: 0,
      message: data.message || 'Задача отменена пользователем',
      status: 'cancelled',
    });
    showToast('Задача отменена', 'warn');
    updateButtonsState();
    saveSessionState();
  });

  es.addEventListener('error', (e) => {
    if (e.data) {
      const data = safeParseJson(e.data);
      closeEventSource();
      clearActiveJob();
      const prevActive = [...state.activeRenderClipIds];
      state.activeRenderClipIds.clear();
      state.activeJobId = null;
      state.isCancelling = false;
      state.isExporting = false;
      for (const id of prevActive) refreshClipCard(id);
      showProgress({
        stage: 'error',
        percent: 100,
        message: data?.message || 'Ошибка экспорта',
        status: 'error',
      });
      showToast(data?.message || 'Ошибка экспорта клипов', 'err', 6000);
      updateButtonsState();
    } else if (es.readyState === EventSource.CLOSED && state.isExporting) {
      closeEventSource();
      clearActiveJob();
      state.activeRenderClipIds.clear();
      state.activeJobId = null;
      state.isCancelling = false;
      state.isExporting = false;
      renderClipsGrid();
      showProgress({
        stage: 'error',
        percent: 100,
        message: 'Соединение с сервером прервано',
        status: 'error',
      });
      updateButtonsState();
    }
  });
}

async function resumeActiveJobIfAny() {
  const saved = loadActiveJob();
  if (!saved) return;
  try {
    const job = await apiFetch(`/api/jobs/${encodeURIComponent(saved.jobId)}`);
    if (!job || (job.status !== 'running' && job.status !== 'done')) {
      clearActiveJob();
      return;
    }
    showProgress({
      stage: saved.type,
      percent: job.progress ?? 0,
      message: job.message || (saved.type === 'export' ? 'Восстановление экспорта…' : 'Восстановление анализа…'),
    });
    if (saved.type === 'analyze') {
      attachAnalyzeJob(saved.jobId);
    } else {
      attachExportJob(saved.jobId, job.total || state.clips.filter((c) => c.selected).length);
    }
  } catch {
    clearActiveJob();
  }
}

// Analyze flow
async function startAnalyze({ overrideAllowSteam = false } = {}) {
  if (state.isAnalyzing || state.isExporting) return;

  const videoPath = els.videoPathInput.value.trim();
  if (!videoPath) {
    showToast('Укажите путь к видеофайлу или ссылку Twitch', 'warn');
    els.videoPathInput.focus();
    return;
  }

  // Direct Twitch Clip download & load into grid for instant 9:16 export
  if (isTwitchClipUrl(videoPath)) {
    state.videoPath = videoPath;
    addRecentSource(videoPath);
    saveLocalPrefs();
    hideApiBanner();
    closeEventSource();
    state.isAnalyzing = true;
    updateButtonsState();
    showProgress({ stage: 'clip', percent: 25, message: 'Скачивание клипа Twitch...' });
    try {
      const resp = await apiFetch('/api/twitch-clip/import', {
        method: 'POST',
        body: JSON.stringify({ url: videoPath }),
      });
      if (resp?.result) {
        // Keep the original Twitch Clip URL visible in the input while binding state.videoPath to local MP4
        state.displaySource = resp.result.twitchMeta?.canonicalUrl || videoPath;
        state.videoPath = resp.result.videoPath;
        els.videoPathInput.value = state.displaySource;
        updateTwitchBadge();
        handleAnalyzeComplete(resp.result);
        showProgress({
          stage: 'done',
          percent: 100,
          message: resp.cached
            ? 'Клип Twitch загружен из кэша — готов к экспорту 9:16'
            : 'Клип Twitch скачан — готов к экспорту 9:16',
          status: 'done',
        });
        showToast(resp.cached ? 'Клип загружен из кэша' : 'Клип Twitch скачан!', 'ok');
      }
    } catch (err) {
      showProgress({ stage: 'error', percent: 100, message: err.message, status: 'error' });
      showToast(`Ошибка скачивания клипа: ${err.message}`, 'err', 6000);
    } finally {
      state.isAnalyzing = false;
      updateButtonsState();
    }
    return;
  }

  state.videoPath = videoPath;
  state.mergeGapS = readNumber(els.mergeGapInput, 9, 1, 30);
  addRecentSource(videoPath);
  saveLocalPrefs();
  hideApiBanner();

  const manualSteamId = state.selectedAccountId.trim();
  const manualMatchId = els.matchIdInput.value.trim();
  const forceRefetch = els.forceRefetchToggle.checked;
  const allowSteam = overrideAllowSteam || els.allowSteamToggle.checked;
  const payload = {
    videoPath,
    mergeGapS: state.mergeGapS,
    forceAutoDetect: !manualSteamId,
    allowSteam,
  };
  if (manualSteamId) payload.steamId3 = manualSteamId;
  if (manualMatchId) payload.matchId = manualMatchId;
  if (forceRefetch) payload.forceRefetch = true;

  closeEventSource();
  state.isAnalyzing = true;
  updateButtonsState();
  showProgress({
    stage: 'analyze',
    percent: 2,
    message: 'Запуск анализа VOD…',
  });

  try {
    const { jobId } = await apiFetch('/api/analyze', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    attachAnalyzeJob(jobId);
  } catch (err) {
    state.isAnalyzing = false;
    showProgress({
      stage: 'error',
      percent: 100,
      message: err.message,
      status: 'error',
    });
    if (isNotInS3Error(err.message, err.code)) {
      showNotInS3Banner(err.message);
    } else if (/429|лимит|quota|next_request_in/i.test(err.message)) {
      showRateLimitBanner(err.message);
    } else {
      showToast(`Ошибка запуска анализа: ${err.message}`, 'err', 6000);
    }
    updateButtonsState();
  }
}

function handleAnalyzeComplete(result) {
  state.analyzeResult = result;
  state.lastMergeGapS = state.mergeGapS;
  state.videoDurationS = Number(result.durationS) || 0;
  if (result.videoPath) {
    state.videoPath = result.videoPath;
    if (result.sourceType === 'twitch_clip') {
      const clipUrl = result.twitchMeta?.canonicalUrl || state.displaySource || els.videoPathInput.value.trim();
      if (isTwitchClipUrl(clipUrl)) {
        state.displaySource = clipUrl;
        els.videoPathInput.value = clipUrl;
      }
      updateTwitchBadge();
    } else {
      state.displaySource = '';
      els.videoPathInput.value = result.videoPath;
    }
  }
  syncSourceModeUI();

  const matches = Array.isArray(result.matches) ? result.matches : [];
  state.matches = matches;
  state.activeMatchId = 'all';

  const flatClips = [];
  for (const m of matches) {
    const mClips = Array.isArray(m.clips) ? m.clips : [];
    for (const c of mClips) {
      const vodEventS =
        typeof c.vodEventS === 'number'
          ? c.vodEventS
          : typeof c.vodStartS === 'number'
            ? c.vodStartS + 6
            : 0;
      const spanS =
        typeof c.endGameTimeS === 'number' && typeof c.gameTimeS === 'number'
          ? Math.max(0, c.endGameTimeS - c.gameTimeS)
          : 0;

      const isFullClip =
        result.sourceType === 'twitch_clip' || c.multiLabel === 'CLIP';
      // Preserve exact [0..durationS] bounds for imported Twitch clips; apply pre/post padding to kills
      const vodStartS = isFullClip
        ? Math.max(0, Number(c.vodStartS) || 0)
        : Math.max(0, vodEventS - state.prePadS);
      const rawEnd = isFullClip
        ? Number(c.vodEndS) || state.videoDurationS || 30
        : vodEventS + spanS + state.postPadS;
      const vodEndS =
        state.videoDurationS > 0 ? Math.min(state.videoDurationS, rawEnd) : rawEnd;

      flatClips.push({
        ...c,
        matchId: c.matchId ?? m.matchId,
        heroName: m.heroName || `Hero #${m.heroId ?? '?'}`,
        vodEventS,
        spanS,
        vodStartS: round1(vodStartS),
        vodEndS: round1(Math.max(vodStartS + 1, vodEndS)),
        selected: c.selected !== false,
        thumbUrl:
          c.thumbUrl ||
          `/api/thumb?videoPath=${encodeURIComponent(state.videoPath)}&t=${encodeURIComponent(
            vodEventS.toFixed(1),
          )}&w=480`,
        exported: null, // { outputPath, sizeBytes, durationS, renderMs, url }
        exportError: null,
      });
    }
  }

  state.clips = flatClips;

  if (result.warning) {
    showApiBanner({
      kind: 'warn',
      title: result.usedCache ? 'Использованы данные из кэша:' : 'Предупреждение:',
      message: result.warning,
      showMatchHint: false,
    });
  } else {
    hideApiBanner();
  }

  renderVodMeta(result);
  renderMatchTabs();
  renderClipsGrid();
  updateButtonsState();
  updateExportBar();
  saveSessionState();

  const totalClips = flatClips.length;
  if (totalClips > 0) {
    els.progressPanel.hidden = true;
    schedulePreviewWarmup(isTwitchUrl(state.videoPath) ? 3 : 2);
  } else {
    els.progressPanel.hidden = true;
    showToast('Киллы для выбранного окна VOD не найдены', 'warn');
  }

  // Refresh accounts list in case backend auto-saved detected player
  loadAccounts();
}

function isTwitchVodUrl(val) {
  return /^(https?:\/\/)?(www\.|m\.)?twitch\.tv\/videos\/\d+/i.test(String(val || '').trim());
}

function isTwitchClipUrl(val) {
  const s = String(val || '').trim();
  return /^(https?:\/\/)?clips\.twitch\.tv\/[A-Za-z0-9_-]+/i.test(s)
    || /^(https?:\/\/)?(www\.|m\.)?twitch\.tv\/[^/?#]+\/clip\/[A-Za-z0-9_-]+/i.test(s);
}

function isTwitchUrl(val) {
  return isTwitchVodUrl(val) || isTwitchClipUrl(val);
}

function updateTwitchBadge() {
  const val = els.videoPathInput.value.trim();
  const btnSpan = els.analyzeBtn?.querySelector('span');
  if (!val) {
    els.sourceKindPill.hidden = true;
    els.sourceKindPill.classList.remove('is-twitch', 'is-local');
    if (btnSpan) btnSpan.textContent = 'Найти киллы';
    return;
  }
  const isClip = isTwitchClipUrl(val);
  const isTw = isClip || isTwitchVodUrl(val);
  els.sourceKindPill.hidden = false;
  els.sourceKindPill.classList.toggle('is-twitch', isTw);
  els.sourceKindPill.classList.toggle('is-local', !isTw);
  els.sourceKindText.textContent = isClip ? 'TWITCH CLIP' : isTw ? 'TWITCH VOD' : 'ЛОКАЛЬНО';
  if (btnSpan) btnSpan.textContent = isClip ? 'Скачать клип' : 'Найти киллы';
  syncSourceModeUI();
}

function renderVodMeta(r) {
  if (!r) {
    els.vodMetaStrip.hidden = true;
    return;
  }
  const parts = [];
  if (r.sourceType === 'twitch' || r.sourceType === 'twitch_clip') {
    const label = r.sourceType === 'twitch_clip' ? 'TWITCH CLIP' : 'TWITCH VOD';
    const titleLbl = r.sourceType === 'twitch_clip' ? 'Клип' : 'Стрим';
    parts.push(`<span class="twitch-pill"><span class="twitch-dot" aria-hidden="true"></span><span>${label}</span></span>`);
    if (r.twitchMeta?.channelName) {
      parts.push(`<span class="meta-item">Канал: <strong>${escapeHtml(r.twitchMeta.channelName)}</strong></span>`);
    }
    if (r.twitchMeta?.title) {
      parts.push(`<span class="meta-item">${titleLbl}: <strong>${escapeHtml(r.twitchMeta.title)}</strong></span>`);
    }
    if (r.twitchMeta?.qualityLabel) {
      parts.push(`<span class="meta-item">Поток: <strong class="mono">${escapeHtml(r.twitchMeta.qualityLabel)}</strong></span>`);
    }
  }
  if (r.width && r.height) {
    parts.push(`<span class="meta-item">Видео: <strong class="mono">${r.width}×${r.height}</strong></span>`);
  }
  if (r.fps) {
    parts.push(`<span class="meta-item">FPS: <strong class="mono">${Math.round(r.fps)}</strong></span>`);
  }
  if (r.durationS) {
    parts.push(`<span class="meta-item">Длина: <strong class="mono">${formatClock(r.durationS)}</strong></span>`);
  }
  const hasRoster = state.matches.some((m) => Array.isArray(m.roster) && m.roster.length > 0);
  if (r.sourceType !== 'twitch_clip' && (r.detectedSteamId3 || r.detectedName)) {
    const idPart = r.detectedSteamId3 ? ` (${escapeHtml(r.detectedSteamId3)})` : '';
    const playerText = r.detectedName
      ? `${escapeHtml(r.detectedName)}${idPart}`
      : escapeHtml(r.detectedSteamId3);
    if (hasRoster) {
      parts.push(
        `<button type="button" class="meta-player-btn" id="switchPlayerBtn" title="Нажмите, чтобы сменить игрока из состава матча (без запросов к API)">Игрок: <strong>${playerText}</strong> <span aria-hidden="true">▾</span></button>`,
      );
    } else {
      parts.push(`<span class="meta-item">Игрок: <strong>${playerText}</strong></span>`);
    }
  }
  if (r.detectionMethod) {
    const lbl = DETECTION_LABELS[r.detectionMethod] || r.detectionMethod;
    parts.push(`<span class="meta-badge is-ok">${escapeHtml(lbl)}</span>`);
  }

  els.vodMetaStrip.innerHTML = parts.join('');
  els.vodMetaStrip.hidden = parts.length === 0;
}

// Match Tabs
function renderMatchTabs() {
  const allActive = state.activeMatchId === 'all';
  let html = `
    <button type="button" class="match-tab ${allActive ? 'is-active' : ''}" data-match="all" role="tab" aria-selected="${allActive}">
      <span class="match-tab-title">Все матчи</span>
      <span class="match-tab-count">${state.clips.length}</span>
    </button>
  `;

  for (const m of state.matches) {
    const idStr = String(m.matchId);
    const isActive = state.activeMatchId === idStr;
    const count = state.clips.filter((c) => String(c.matchId) === idStr).length;
    if (idStr === 'clip') {
      html += `
        <button type="button" class="match-tab ${isActive ? 'is-active' : ''}" data-match="${escapeHtml(idStr)}" role="tab" aria-selected="${isActive}">
          <span class="match-tab-title">${escapeHtml(m.heroName || 'Twitch Clip')}</span>
          <span class="match-tab-id">клип</span>
          <span class="match-tab-count">${count}</span>
        </button>
      `;
      continue;
    }
    const hero = m.heroName || `Hero #${m.heroId ?? '?'}`;
    const kda = `${m.kills ?? 0}/${m.deaths ?? 0}/${m.assists ?? 0}`;

    html += `
      <button type="button" class="match-tab ${isActive ? 'is-active' : ''}" data-match="${escapeHtml(idStr)}" role="tab" aria-selected="${isActive}">
        <span class="match-tab-title">${escapeHtml(hero)}</span>
        <span class="match-tab-kda">${kda}</span>
        <span class="match-tab-id">#${escapeHtml(idStr)}</span>
        <span class="match-tab-count">${count}</span>
      </button>
    `;
  }

  els.matchTabs.innerHTML = html;
}

function getScoreTierClass(score) {
  if (score >= 75) return 'is-hot';
  if (score >= 55) return 'is-good';
  return 'is-low';
}

function formatScoreTooltip(clip) {
  if (Array.isArray(clip.scoreReasons) && clip.scoreReasons.length > 0) {
    return clip.scoreReasons
      .map((r) => `${r.label}: ${r.pts >= 0 ? '+' : ''}${r.pts}`)
      .join('\n');
  }
  return Number.isFinite(clip.score) ? `Оценка: ${clip.score}` : '';
}

function getVisibleClips() {
  const base =
    state.activeMatchId === 'all'
      ? state.clips.slice()
      : state.clips.filter((c) => String(c.matchId) === state.activeMatchId);
  if (state.sortMode === 'score' && !isClipMode()) {
    base.sort((a, b) => {
      const sa = Number.isFinite(a.score) ? a.score : -1;
      const sb = Number.isFinite(b.score) ? b.score : -1;
      if (sb !== sa) return sb - sa;
      return (Number(a.vodStartS) || 0) - (Number(b.vodStartS) || 0);
    });
  } else {
    base.sort((a, b) => (Number(a.vodStartS) || 0) - (Number(b.vodStartS) || 0));
  }
  return base;
}

// Clips Grid rendering
function renderClipsGrid() {
  const visible = getVisibleClips();

  if (state.clips.length === 0) {
    els.clipsGrid.hidden = true;
    els.emptyState.hidden = false;
    els.emptyTitle.textContent = 'Клипы ещё не найдены';
    els.emptyDesc.textContent =
      'Выберите запись стрима выше, при необходимости укажите Steam ID3 или Match ID, и нажмите «Найти киллы».';
    return;
  }

  if (visible.length === 0) {
    els.clipsGrid.hidden = true;
    els.emptyState.hidden = false;
    els.emptyTitle.textContent = 'В этом матче нет клипов';
    els.emptyDesc.textContent = 'Выберите другую вкладку или «Все матчи».';
    return;
  }

  els.emptyState.hidden = true;
  els.clipsGrid.hidden = false;

  const showMatchInfo = state.activeMatchId === 'all';
  els.clipsGrid.innerHTML = visible.map((c, idx) => buildClipCardHtml(c, showMatchInfo, idx)).join('');
}

function buildClipCardHtml(c, showMatchInfo, index = 99) {
  const isEager = index < 6;
  const loadingAttrs = isEager
    ? 'loading="eager" decoding="async" fetchpriority="high"'
    : 'loading="lazy" decoding="async"';
  const dur = Math.max(0.1, c.vodEndS - c.vodStartS);
  const multiClass = getMultiClass(c.killCount, c.multiLabel);
  const multiText = getMultiBadgeText(c);
  const isRendering = state.activeRenderClipIds.has(c.id);
  const isExported = Boolean(c.exported);

  const classes = ['clip-card'];
  if (c.selected) classes.push('is-selected');
  else classes.push('is-unselected');
  if (isRendering) classes.push('is-rendering');
  if (isExported) classes.push('is-exported');

  let statusBadgeHtml = '';
  if (c.exported) {
    const rt = c.exported.renderMs ? ` · ${formatRenderTime(c.exported.renderMs)}` : '';
    statusBadgeHtml = `<span class="badge-done" title="${escapeHtml(c.exported.outputPath || '')}">Готово${rt}</span>`;
  } else if (c.exportError) {
    statusBadgeHtml = `<span class="badge-err" title="${escapeHtml(c.exportError)}">Ошибка</span>`;
  }

  const isClipItem = c.multiLabel === 'CLIP' || c.matchId === 'clip';
  const victimCount = Array.isArray(c.victims) ? c.victims.length : c.killCount || 1;
  const victimsText =
    victimCount > 1 ? `${victimCount} ${pluralRu(victimCount, 'убийство', 'убийства', 'убийств')}` : '1 убийство';
  const metaLeft = isClipItem
    ? `<strong>${escapeHtml(c.heroName || 'Twitch Clip')}</strong> · Клип Twitch`
    : showMatchInfo
      ? `<strong>${escapeHtml(c.heroName)}</strong> · #${escapeHtml(c.matchId)} · ${victimsText}`
      : `${victimsText} · #${escapeHtml(c.matchId)}`;

  const hasScore = !isClipItem && Number.isFinite(c.score);
  const scoreBadgeHtml = hasScore
    ? `<span class="score-pill ${getScoreTierClass(c.score)}" title="${escapeHtml(formatScoreTooltip(c))}">${Math.round(c.score)}</span>`
    : '';
  const visibleTags = !isClipItem && Array.isArray(c.tags) ? c.tags.filter(Boolean).slice(0, 2) : [];
  const tagsRowHtml = visibleTags.length
    ? `<div class="clip-tags-row">${visibleTags.map((t) => `<span class="clip-tag">${escapeHtml(t)}</span>`).join('')}</div>`
    : '';

  return `
    <article class="${classes.join(' ')}" data-clip-id="${escapeHtml(c.id)}">
      <div class="clip-thumb-wrap" data-action="preview" data-clip-id="${escapeHtml(c.id)}">
        <img
          class="clip-thumb-img"
          src="${escapeHtml(c.thumbUrl)}"
          alt="Килл ${escapeHtml(c.gameClock || '')}"
          ${loadingAttrs}
        />
        <div class="clip-thumb-fallback" hidden>${escapeHtml(c.gameClock || 'Превью')}</div>
        <div class="clip-scrim-top"></div>
        <div class="clip-scrim-bottom"></div>

        <label class="clip-check-label" data-stop-preview="1">
          <input type="checkbox" class="clip-checkbox" data-action="toggle-select" data-clip-id="${escapeHtml(c.id)}" ${c.selected ? 'checked' : ''} aria-label="Включить клип ${escapeHtml(c.gameClock || '')}" />
        </label>

        <div class="clip-badges-top-left">
          <span class="badge-multi ${multiClass}">${escapeHtml(multiText)}</span>
          ${scoreBadgeHtml}
        </div>
        <span class="badge-duration">${formatDurationShort(dur)}</span>
        <span class="badge-clock">${escapeHtml(c.gameClock || formatClock(c.gameTimeS || 0))}</span>
        <span class="badge-vod-ts">${formatClock(c.vodEventS ?? c.vodStartS)}</span>

        ${
          isRendering
            ? `<div class="clip-render-overlay"><span class="spinner"></span><span>Рендер…</span></div>`
            : ''
        }
      </div>

      <div class="clip-body">
        <div class="clip-meta-row">
          <span class="clip-meta-left">${metaLeft}</span>
          ${statusBadgeHtml}
        </div>
        ${tagsRowHtml}

        <div class="clip-trim-row">
          <div class="trim-box">
            <span class="trim-box-label">Старт</span>
            <div class="trim-box-controls">
              <button type="button" class="btn btn-nudge" data-action="trim" data-clip-id="${escapeHtml(c.id)}" data-field="start" data-delta="-1" title="Начать на 1 сек раньше">−1с</button>
              <span class="trim-box-val">${formatClock(c.vodStartS)}</span>
              <button type="button" class="btn btn-nudge" data-action="trim" data-clip-id="${escapeHtml(c.id)}" data-field="start" data-delta="1" title="Начать на 1 сек позже">+1с</button>
            </div>
          </div>

          <div class="trim-box">
            <span class="trim-box-label">Конец</span>
            <div class="trim-box-controls">
              <button type="button" class="btn btn-nudge" data-action="trim" data-clip-id="${escapeHtml(c.id)}" data-field="end" data-delta="-1" title="Закончить на 1 сек раньше">−1с</button>
              <span class="trim-box-val">${formatClock(c.vodEndS)}</span>
              <button type="button" class="btn btn-nudge" data-action="trim" data-clip-id="${escapeHtml(c.id)}" data-field="end" data-delta="1" title="Закончить на 1 сек позже">+1с</button>
            </div>
          </div>
        </div>

        <div class="clip-actions-row">
          <button
            type="button"
            class="btn btn-secondary btn-preview-clip${isPreviewReady(c) ? ' is-preview-ready' : ''}"
            data-action="preview"
            data-clip-id="${escapeHtml(c.id)}"
            title="${isPreviewReady(c) ? 'Превью готово' : 'Открыть предпросмотр'}"
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true">
              <path d="M8 5v14l11-7z" />
            </svg>
            <span>Предпросмотр</span>
            <span class="preview-ready-dot" aria-hidden="true"></span>
          </button>
          ${
            isExported
              ? `
                <button type="button" class="btn btn-play-done" data-action="preview-exported" data-clip-id="${escapeHtml(c.id)}" title="Воспроизвести готовый клип">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M20 6L9 17l-5-5" />
                  </svg>
                  <span>Готово</span>
                </button>
                <a class="btn btn-secondary btn-download-clip" href="${escapeHtml((c.exported.url || `/api/output?path=${encodeURIComponent(c.exported.outputPath)}`) + (String(c.exported.url || '').includes('download=') ? '' : '&download=1'))}" download title="Скачать готовый MP4">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                  <span>Скачать</span>
                </a>
              `
              : ''
          }
        </div>
      </div>
    </article>
  `;
}

// Single card DOM update (fast, avoids re-rendering entire grid on trim/export events)
function refreshClipCard(clipId) {
  const clip = state.clips.find((c) => c.id === clipId);
  if (!clip) return;
  const existing = els.clipsGrid.querySelector(`[data-clip-id="${CSS.escape(clipId)}"].clip-card`);
  if (!existing) return;
  const temp = document.createElement('div');
  const visibleIdx = getVisibleClips().findIndex((c) => c.id === clipId);
  temp.innerHTML = buildClipCardHtml(clip, state.activeMatchId === 'all', visibleIdx >= 0 ? visibleIdx : 99).trim();
  existing.replaceWith(temp.firstElementChild);
}

// Timings & Trim
function trimClip(clipId, field, delta) {
  const clip = state.clips.find((c) => c.id === clipId);
  if (!clip) return;

  if (field === 'start') {
    const next = Math.max(0, Math.min(clip.vodEndS - 1, clip.vodStartS + delta));
    clip.vodStartS = round1(next);
  } else {
    const maxEnd = state.videoDurationS > 0 ? state.videoDurationS : Infinity;
    const next = Math.max(clip.vodStartS + 1, Math.min(maxEnd, clip.vodEndS + delta));
    clip.vodEndS = round1(next);
  }

  refreshClipCard(clipId);
  updateExportBar();
  saveSessionState();

  if (state.preview.clipId === clipId && !els.previewModal.hidden) {
    updatePreviewTrimReadout(clip);
    if (state.preview.mode === 'source') {
      clearTimeout(state.preview.reloadTimer);
      state.preview.reloadTimer = setTimeout(() => {
        if (state.preview.clipId === clipId && state.preview.mode === 'source' && !els.previewModal.hidden) {
          applyPreviewMode(clip);
        }
      }, 320);
    }
  }
}

function syncTimingPresetsUI() {
  if (!els.timingPresetsGroup) return;
  els.timingPresetsGroup.querySelectorAll('.timing-pill').forEach((btn) => {
    const match =
      Number(btn.dataset.pre) === state.prePadS &&
      Number(btn.dataset.post) === state.postPadS &&
      Number(btn.dataset.merge) === state.mergeGapS;
    btn.classList.toggle('is-active', match);
    btn.setAttribute('aria-pressed', String(match));
  });
}

function recalcAllTimings({ silent = false } = {}) {
  state.prePadS = readNumber(els.prePadInput, 6, 0, 30);
  state.postPadS = readNumber(els.postPadInput, 3, 0, 30);
  state.mergeGapS = readNumber(els.mergeGapInput, 9, 1, 30);
  syncTimingPresetsUI();
  saveLocalPrefs();

  if (state.clips.length === 0) return;

  for (const c of state.clips) {
    if (c.multiLabel === 'CLIP' || state.analyzeResult?.sourceType === 'twitch_clip') continue;
    const anchor = typeof c.vodEventS === 'number' ? c.vodEventS : c.vodStartS;
    const span = typeof c.spanS === 'number' ? c.spanS : 0;
    const nextStart = Math.max(0, anchor - state.prePadS);
    const rawEnd = anchor + span + state.postPadS;
    const nextEnd = state.videoDurationS > 0 ? Math.min(state.videoDurationS, rawEnd) : rawEnd;
    c.vodStartS = round1(nextStart);
    c.vodEndS = round1(Math.max(nextStart + 1, nextEnd));
  }

  renderClipsGrid();
  updateExportBar();
  saveSessionState();

  if (silent) return;

  if (state.mergeGapS !== state.lastMergeGapS) {
    showToast(
      `Тайминги обновлены (${state.prePadS}с до / ${state.postPadS}с после). Для новой склейки серий (${state.mergeGapS}с) нажмите «Найти киллы».`,
      'warn',
      5500,
    );
  } else {
    showToast(`Тайминги пересчитаны: −${state.prePadS}с / +${state.postPadS}с`, 'ok');
  }
}

// Export flow
async function startExport() {
  if (state.isExporting || state.isAnalyzing) return;

  const selected = getVisibleClips().filter((c) => c.selected);
  if (selected.length === 0) {
    showToast('Выберите хотя бы один клип для экспорта', 'warn');
    return;
  }

  state.outputDir = els.outputDirInput.value.trim();
  saveLocalPrefs();

  const payload = {
    videoPath: state.videoPath,
    preset: state.preset,
    encoder: state.encoder,
    quality: state.quality,
    fps: state.fps,
    volume: state.volume,
    clips: selected.map((c) => ({
      id: c.id,
      matchId: c.matchId,
      vodStartS: c.vodStartS,
      vodEndS: c.vodEndS,
      gameClock: c.gameClock,
      multiLabel: getMultiBadgeText(c),
    })),
  };
  if (state.outputDir) payload.outputDir = state.outputDir;

  closeEventSource();
  state.isExporting = true;
  state.activeRenderClipIds.clear();
  for (const c of selected) {
    c.exportError = null;
  }
  renderClipsGrid();
  updateButtonsState();

  showProgress({
    stage: 'export',
    percent: 1,
    current: 0,
    total: selected.length,
    message: `Запуск экспорта (${selected.length} клип.)…`,
  });

  try {
    const { jobId } = await apiFetch('/api/export', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    attachExportJob(jobId, selected.length);
  } catch (err) {
    state.activeRenderClipIds.clear();
    state.isExporting = false;
    renderClipsGrid();
    showProgress({
      stage: 'error',
      percent: 100,
      message: err.message,
      status: 'error',
    });
    showToast(`Ошибка запуска экспорта: ${err.message}`, 'err', 6000);
    updateButtonsState();
  }
}

async function loadCapCutStatus() {
  try {
    const data = await apiFetch('/api/capcut/status');
    if (data?.available && data.draftRoot) {
      els.exportCapCutBtn.title = `Создать проект CapCut с маркерами киллов (${data.draftRoot})`;
    } else {
      els.exportCapCutBtn.title = 'CapCut не найден — создаст папку с медиа и .edl';
    }
  } catch {
    // Keep default tooltip quietly
  }
}

async function startCapCutExport() {
  if (state.isExporting || state.isAnalyzing) return;

  const selected = getVisibleClips().filter((c) => c.selected);
  if (selected.length === 0) {
    showToast('Выберите хотя бы один клип для проекта CapCut', 'warn');
    return;
  }

  state.outputDir = els.outputDirInput.value.trim();
  saveLocalPrefs();

  const payload = {
    videoPath: state.videoPath,
    preset: state.preset,
    encoder: state.encoder,
    quality: state.quality,
    fps: state.fps,
    volume: state.volume,
    includeMarkers: true,
    clips: selected.map((c) => ({
      id: c.id,
      matchId: c.matchId,
      vodStartS: c.vodStartS,
      vodEndS: c.vodEndS,
      vodEventS: c.vodEventS,
      gameTimeS: c.gameTimeS,
      gameClock: c.gameClock,
      multiLabel: getMultiBadgeText(c),
      score: c.score,
      tags: Array.isArray(c.tags) ? c.tags : undefined,
      victims: Array.isArray(c.victims) ? c.victims : undefined,
      exportedPath: c.exported?.outputPath || c.exportedPath || null,
    })),
  };
  if (state.outputDir) payload.outputDir = state.outputDir;

  closeEventSource();
  state.isExporting = true;
  state.activeRenderClipIds.clear();
  for (const c of selected) {
    c.exportError = null;
  }
  renderClipsGrid();
  updateButtonsState();

  showProgress({
    stage: 'export',
    percent: 1,
    current: 0,
    total: selected.length,
    message: `Сборка проекта CapCut (${selected.length} клип.)…`,
  });

  try {
    const { jobId } = await apiFetch('/api/export/capcut', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    attachExportJob(jobId, selected.length);
  } catch (err) {
    state.activeRenderClipIds.clear();
    state.isExporting = false;
    renderClipsGrid();
    showProgress({
      stage: 'error',
      percent: 100,
      message: err.message,
      status: 'error',
    });
    showToast(`Ошибка экспорта в CapCut: ${err.message}`, 'err', 6000);
    updateButtonsState();
  }
}

async function openOutputFolder(targetPath) {
  const folderPath = targetPath || state.lastOutputDir || els.outputDirInput.value.trim() || 'output';
  try {
    await apiFetch('/api/open-folder', {
      method: 'POST',
      body: JSON.stringify({ path: folderPath }),
    });
  } catch (err) {
    showToast(`Не удалось открыть папку: ${err.message}`, 'err');
  }
}

// Summary & Button States
function updateButtonsState() {
  const busy = state.isAnalyzing || state.isExporting;
  const hasClips = state.clips.length > 0;
  const selectedCount = getVisibleClips().filter((c) => c.selected).length;

  els.analyzeBtn.disabled = busy;
  const isClipInput = isTwitchClipUrl(els.videoPathInput.value.trim());
  els.analyzeBtn.classList.toggle('is-secondary', hasClips && !isClipInput);
  els.analyzeBtn.querySelector('span').textContent = state.isAnalyzing
    ? isClipInput
      ? 'Скачивание…'
      : 'Анализ…'
    : isClipInput
      ? 'Скачать клип'
      : 'Найти киллы';
  els.browseBtn.disabled = busy;

  els.selectTop5Btn.disabled = !hasClips || busy;
  els.selectAllBtn.disabled = !hasClips || busy;
  els.deselectAllBtn.disabled = !hasClips || busy;
  els.selectMultiBtn.disabled = !hasClips || busy;
  els.recalcTimingsBtn.disabled = !hasClips || busy;
  els.resetSessionBtn.hidden = !hasClips;
  els.resetSessionBtn.disabled = busy;

  els.exportCapCutBtn.disabled = busy || selectedCount === 0;
  els.exportBtn.disabled = busy || selectedCount === 0;
  els.exportBtnLabel.textContent = state.isExporting
    ? 'Экспорт…'
    : `Экспортировать (${selectedCount})`;

  const hasCustomDir = Boolean(els.outputDirInput.value.trim());
  els.outputDirClearBtn.hidden = !hasCustomDir;
  const hasFolder = Boolean(state.lastOutputDir || hasCustomDir);
  els.openFolderBtn.disabled = !hasFolder;
}

function updateExportBar() {
  const selected = getVisibleClips().filter((c) => c.selected);
  const totalDur = selected.reduce((sum, c) => sum + Math.max(0, c.vodEndS - c.vodStartS), 0);

  els.selectedCountLabel.textContent = String(selected.length);
  els.totalDurationLabel.textContent = formatClock(Math.round(totalDur));

  els.summaryPresetChip.textContent = PRESETS[state.preset]?.short || state.preset;

  const encoders = state.health?.encoders || [];
  let encText = 'Авто';
  if (state.encoder === 'auto') {
    const defEnc = encoders.find((e) => e.id === state.health?.defaultEncoder);
    const encId = String(defEnc?.id || state.health?.defaultEncoder || '').toLowerCase();
    encText = encId.includes('nvenc')
      ? 'NVENC GPU'
      : encId.includes('amf')
        ? 'AMF GPU'
        : encId.includes('qsv')
          ? 'QSV GPU'
          : defEnc?.label || 'x264 CPU';
  } else {
    const found = encoders.find((e) => e.id === state.encoder);
    encText = found?.label || state.encoder;
  }
  els.summaryEncoderChip.textContent = encText;
  const volSuffix =
    state.volume === 0
      ? ' Без звука'
      : state.volume !== 100
        ? ` ${state.volume}%`
        : '';
  els.summaryQualityChip.textContent = `${QUALITY_LABELS[state.quality] || state.quality} ${state.fps} FPS${volSuffix}`;

  updateButtonsState();
}

// File Browser Modal (supports 'file' and 'dir' modes)
async function openBrowseModal(mode = 'file') {
  state.browse.mode = mode === 'dir' ? 'dir' : 'file';
  const isDir = state.browse.mode === 'dir';
  els.browseModalTitle.textContent = isDir ? 'Выбор папки вывода' : 'Выбор видеофайла';
  els.browseConfirmBtn.textContent = isDir ? 'Выбрать эту папку' : 'Выбрать';
  els.browseModal.hidden = false;
  els.browseFilterInput.value = '';
  state.browse.selectedPath = '';
  els.browseConfirmBtn.disabled = !isDir;
  els.browseSelectedPath.textContent = isDir
    ? 'Перейдите в нужную папку и нажмите «Выбрать эту папку»'
    : 'Выберите файл одинарным или двойным кликом';

  // Guess starting directory
  let initialDir = '';
  if (isDir) {
    initialDir = els.outputDirInput.value.trim() || state.lastOutputDir || '';
  }
  if (!initialDir) {
    const cur = els.videoPathInput.value.trim();
    if (cur && !isTwitchUrl(cur)) {
      const slash = Math.max(cur.lastIndexOf('\\'), cur.lastIndexOf('/'));
      if (slash > 0) {
        initialDir = cur.slice(0, slash);
        if (/^[a-zA-Z]:$/.test(initialDir)) initialDir += '\\';
      }
    }
  }
  await loadBrowseDir(initialDir);
}

async function loadBrowseDir(dir = '') {
  els.browseList.innerHTML = '<div class="browse-empty">Загрузка папки…</div>';
  try {
    const url = dir ? `/api/browse?dir=${encodeURIComponent(dir)}` : '/api/browse';
    const data = await apiFetch(url);
    state.browse.dir = data.dir || '';
    state.browse.parent = data.parent || '';
    state.browse.dirs = Array.isArray(data.dirs) ? data.dirs : [];
    state.browse.files = Array.isArray(data.files) ? data.files : [];
    els.browseDirInput.value = state.browse.dir;
    els.browseUpBtn.disabled = !state.browse.parent || state.browse.parent === state.browse.dir;
    if (state.browse.mode === 'dir') {
      els.browseSelectedPath.textContent = state.browse.dir || 'Выберите папку';
      els.browseConfirmBtn.disabled = !state.browse.dir;
    }
    renderBrowseList();
  } catch (err) {
    els.browseList.innerHTML = `<div class="browse-empty">Ошибка: ${escapeHtml(err.message)}</div>`;
  }
}

function renderBrowseList() {
  const q = els.browseFilterInput.value.trim().toLowerCase();
  const isDir = state.browse.mode === 'dir';
  const dirs = state.browse.dirs.filter((d) => !q || d.name.toLowerCase().includes(q));
  const files = isDir ? [] : state.browse.files.filter((f) => !q || f.name.toLowerCase().includes(q));

  if (dirs.length === 0 && files.length === 0) {
    els.browseList.innerHTML = isDir
      ? '<div class="browse-empty">Подпапок нет — можно выбрать текущую папку кнопкой ниже</div>'
      : '<div class="browse-empty">Подходящие папки или видеофайлы не найдены</div>';
    return;
  }

  let html = '';
  for (const d of dirs) {
    html += `
      <button type="button" class="browse-row" data-kind="dir" data-path="${escapeHtml(d.path)}">
        <span class="browse-row-main">
          <span class="browse-row-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
          </span>
          <span class="browse-row-name">${escapeHtml(d.name)}</span>
        </span>
        <span class="browse-row-meta">Папка</span>
      </button>
    `;
  }

  for (const f of files) {
    const isSel = state.browse.selectedPath === f.path;
    html += `
      <button type="button" class="browse-row ${isSel ? 'is-selected' : ''}" data-kind="file" data-path="${escapeHtml(f.path)}">
        <span class="browse-row-main">
          <span class="browse-row-icon is-file" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2" y="4" width="20" height="16" rx="2" />
              <path d="M10 9l5 3-5 3V9z" />
            </svg>
          </span>
          <span class="browse-row-name">${escapeHtml(f.name)}</span>
        </span>
        <span class="browse-row-meta">
          <span>${formatBytes(f.sizeBytes)}</span>
          <span>${formatDate(f.modified)}</span>
        </span>
      </button>
    `;
  }

  els.browseList.innerHTML = html;
}

function confirmBrowseSelection(chosenPath) {
  if (state.browse.mode === 'dir') {
    const dir = chosenPath || state.browse.dir;
    if (!dir) return;
    els.outputDirInput.value = dir;
    state.outputDir = dir;
    saveLocalPrefs();
    updateButtonsState();
    closeModal('browseModal');
    return;
  }
  const chosen = chosenPath || state.browse.selectedPath;
  if (!chosen) return;
  els.videoPathInput.value = chosen;
  state.videoPath = chosen;
  addRecentSource(chosen);
  updateTwitchBadge();
  saveLocalPrefs();
  closeModal('browseModal');
}

// Match Roster Switch Modal
function openRosterModal() {
  const withRoster = state.matches.filter((m) => Array.isArray(m.roster) && m.roster.length > 0);
  if (withRoster.length === 0) return;

  const activeMatch =
    withRoster.find((m) => String(m.matchId) === state.activeMatchId) || withRoster[0];
  state.roster.matchId = String(activeMatch.matchId);

  const isTw = state.analyzeResult?.sourceType === 'twitch' && Boolean(state.analyzeResult?.twitchMeta?.channelLogin);
  els.rosterLinkWrap.hidden = !isTw;
  els.rosterLinkTwitchToggle.checked = true;

  renderRosterModal();
  els.rosterModal.hidden = false;
}

function renderRosterModal() {
  const withRoster = state.matches.filter((m) => Array.isArray(m.roster) && m.roster.length > 0);
  const match =
    withRoster.find((m) => String(m.matchId) === state.roster.matchId) || withRoster[0];
  if (!match) return;

  state.roster.matchId = String(match.matchId);
  els.rosterMatchSubtitle.textContent = `#${match.matchId} · ${match.heroName || ''}`;

  if (withRoster.length > 1) {
    els.rosterMatchBar.hidden = false;
    els.rosterMatchBar.innerHTML = withRoster
      .map((m) => {
        const active = String(m.matchId) === state.roster.matchId;
        return `<button type="button" class="match-tab ${active ? 'is-active' : ''}" data-roster-match="${escapeHtml(m.matchId)}"><span class="match-tab-title">${escapeHtml(m.heroName || `Hero #${m.heroId}`)}</span><span class="match-tab-id">#${escapeHtml(m.matchId)}</span></button>`;
      })
      .join('');
  } else {
    els.rosterMatchBar.hidden = true;
  }

  const roster = Array.isArray(match.roster) ? match.roster : [];
  const team1 = roster.filter((p) => Number(p.team ?? (p.playerSlot <= 6 ? 1 : 2)) === 1);
  const team2 = roster.filter((p) => !team1.includes(p));

  const renderTeam = (title, players) => `
    <div class="roster-team">
      <div class="roster-team-title">${title}</div>
      ${players
        .map((p) => {
          const isCurrent = Boolean(p.isSelected);
          const hero = p.heroName || `Hero #${p.heroId ?? '?'}`;
          const kda = `${p.kills ?? 0}/${p.deaths ?? 0}/${p.assists ?? 0}`;
          return `
            <button type="button" class="roster-player-row ${isCurrent ? 'is-current' : ''}" data-switch-account="${escapeHtml(p.accountId)}" ${state.roster.busy ? 'disabled' : ''}>
              <span class="roster-player-main">
                <span class="roster-player-hero">${escapeHtml(hero)}</span>
                <span class="roster-player-id">${escapeHtml(p.accountId)}</span>
              </span>
              <span class="roster-player-kda">${kda}</span>
            </button>
          `;
        })
        .join('')}
    </div>
  `;

  els.rosterBody.innerHTML =
    renderTeam('Команда 1', team1) + renderTeam('Команда 2', team2);
}

async function handleSwitchPlayer(accountId) {
  const match = state.matches.find((m) => String(m.matchId) === state.roster.matchId);
  if (!match || state.roster.busy) return;

  state.roster.busy = true;
  renderRosterModal();

  const isTw = state.analyzeResult?.sourceType === 'twitch' && state.analyzeResult?.twitchMeta?.channelLogin;
  const payload = {
    videoPath: state.videoPath,
    matchId: match.matchId,
    steamId3: String(accountId),
    offsetS: match.offsetS,
    prePadS: state.prePadS,
    postPadS: state.postPadS,
    mergeGapS: state.mergeGapS,
  };
  if (isTw && els.rosterLinkTwitchToggle.checked) {
    payload.linkTwitchLogin = state.analyzeResult.twitchMeta.channelLogin;
  }

  try {
    const data = await apiFetch('/api/switch-player', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const updatedMatch = data?.match || data;
    if (!updatedMatch) throw new Error('Пустой ответ сервера');

    const idx = state.matches.findIndex((m) => String(m.matchId) === String(match.matchId));
    if (idx >= 0) state.matches[idx] = updatedMatch;

    // Rebuild clips for that match only
    const otherClips = state.clips.filter((c) => String(c.matchId) !== String(match.matchId));
    const newMatchClips = (Array.isArray(updatedMatch.clips) ? updatedMatch.clips : []).map((c) => {
      const vodEventS =
        typeof c.vodEventS === 'number'
          ? c.vodEventS
          : typeof c.vodStartS === 'number'
            ? c.vodStartS + state.prePadS
            : 0;
      const spanS =
        typeof c.endGameTimeS === 'number' && typeof c.gameTimeS === 'number'
          ? Math.max(0, c.endGameTimeS - c.gameTimeS)
          : 0;
      const vodStartS = Math.max(0, vodEventS - state.prePadS);
      const rawEnd = vodEventS + spanS + state.postPadS;
      const vodEndS = state.videoDurationS > 0 ? Math.min(state.videoDurationS, rawEnd) : rawEnd;
      return {
        ...c,
        matchId: c.matchId ?? updatedMatch.matchId,
        heroName: updatedMatch.heroName || `Hero #${updatedMatch.heroId ?? '?'}`,
        vodEventS,
        spanS,
        vodStartS: round1(vodStartS),
        vodEndS: round1(Math.max(vodStartS + 1, vodEndS)),
        selected: c.selected !== false,
        thumbUrl:
          c.thumbUrl ||
          `/api/thumb?videoPath=${encodeURIComponent(state.videoPath)}&t=${encodeURIComponent(
            vodEventS.toFixed(1),
          )}&w=480`,
        exported: null,
        exportError: null,
      };
    });

    // Preserve match order
    const byMatch = new Map();
    for (const c of [...otherClips, ...newMatchClips]) {
      const key = String(c.matchId);
      if (!byMatch.has(key)) byMatch.set(key, []);
      byMatch.get(key).push(c);
    }
    state.clips = state.matches.flatMap((m) => byMatch.get(String(m.matchId)) || []);
    state.preview.prefetched.clear();
  state.preview.readyKeys.clear();
  state.preview.warmupToken++;

    if (state.analyzeResult) {
      state.analyzeResult.detectedSteamId3 = String(accountId);
      state.analyzeResult.detectedName =
        updatedMatch.playerName ||
        state.accounts.find((a) => String(a.steamId3) === String(accountId))?.name ||
        updatedMatch.heroName ||
        '';
      state.analyzeResult.detectionMethod = 'manual';
    }

    renderVodMeta(state.analyzeResult);
    renderMatchTabs();
    renderClipsGrid();
    updateButtonsState();
    updateExportBar();
    saveSessionState();
    if (payload.linkTwitchLogin) loadAccounts();

    closeModal('rosterModal');
    showToast(`Игрок изменён: ${updatedMatch.heroName || accountId} (${newMatchClips.length} клип.)`, 'ok');
  } catch (err) {
    showToast(`Ошибка смены игрока: ${err.message}`, 'err', 5000);
  } finally {
    state.roster.busy = false;
    if (!els.rosterModal.hidden) renderRosterModal();
  }
}

// Background prefetch clips for instant preview (hover, warmup & adjacent stepping)
function getPreviewKey(clip) {
  return `${state.videoPath}|${clip.vodStartS}|${clip.vodEndS}`;
}

function isPreviewReady(clip) {
  return Boolean(clip && state.videoPath && state.preview.readyKeys.has(getPreviewKey(clip)));
}

function markPreviewReady(clip, readyKey) {
  if (!readyKey) return;
  state.preview.readyKeys.add(readyKey);
  if (!clip) return;
  const btn = els.clipsGrid.querySelector(
    `.clip-card[data-clip-id="${CSS.escape(clip.id)}"] .btn-preview-clip`,
  );
  if (btn) {
    btn.classList.add('is-preview-ready');
    btn.title = 'Превью готово';
  }
}

function cancelPreviewWarmup() {
  state.preview.warmupToken++;
}

async function prefetchPreviewClip(clip) {
  if (!clip || !state.videoPath) return false;
  const key = getPreviewKey(clip);
  if (state.preview.readyKeys.has(key)) return true;
  if (state.preview.prefetched.has(key)) return false;
  state.preview.prefetched.add(key);

  const payload = {
    videoPath: state.videoPath,
    start: clip.vodStartS,
    end: clip.vodEndS,
  };
  if (state.analyzeResult?.sourceType === 'twitch' && state.analyzeResult?.twitchMeta?.vodId) {
    payload.vodId = state.analyzeResult.twitchMeta.vodId;
  }
  try {
    const res = await fetch('/api/preview/prefetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data && data.cached === true) {
        markPreviewReady(clip, key);
        return true;
      }
      // Backend kicked off async warm-up; poll once lightly or wait on next open
      return true;
    }
    state.preview.prefetched.delete(key);
    return false;
  } catch {
    state.preview.prefetched.delete(key);
    return false;
  }
}

async function schedulePreviewWarmup(count = 2) {
  if (state.isAnalyzing || state.isExporting || !state.videoPath) return;
  const token = ++state.preview.warmupToken;
  const targets = getVisibleClips().slice(0, count);
  for (const clip of targets) {
    if (token !== state.preview.warmupToken || state.isAnalyzing || state.isExporting) return;
    await prefetchPreviewClip(clip);
  }
}

function prefetchAdjacentClips(clipId) {
  const visible = getVisibleClips();
  const idx = visible.findIndex((c) => c.id === clipId);
  if (idx < 0) return;
  if (idx + 1 < visible.length) prefetchPreviewClip(visible[idx + 1]);
  if (idx - 1 >= 0) prefetchPreviewClip(visible[idx - 1]);
}

function syncPreviewHeaderState(clip) {
  const visible = getVisibleClips();
  const idx = visible.findIndex((c) => c.id === clip.id);
  if (idx >= 0 && visible.length > 0) {
    els.previewCounter.textContent = `${idx + 1} / ${visible.length}`;
    els.previewCounter.hidden = false;
  } else {
    els.previewCounter.hidden = true;
  }

  els.previewSelectToggleBtn.classList.toggle('is-selected', Boolean(clip.selected));
  els.previewSelectToggleText.textContent = clip.selected ? 'Выбран' : 'Пропущен';

  const showGuideBtn = state.preview.mode !== 'exported';
  els.previewGuideToggleBtn.hidden = !showGuideBtn;
  els.previewGuideToggleBtn.classList.toggle('is-active', Boolean(state.preview.guide916));
  els.previewGuideToggleBtn.setAttribute('aria-pressed', String(Boolean(state.preview.guide916)));
  els.previewGuideOverlay.hidden = !showGuideBtn || !state.preview.guide916;
}

function stepPreviewClip(delta) {
  const visible = getVisibleClips();
  if (visible.length === 0) return;
  const idx = visible.findIndex((c) => c.id === state.preview.clipId);
  if (idx < 0) return;
  const nextIdx = (idx + delta + visible.length) % visible.length;
  const nextClip = visible[nextIdx];
  const nextMode = state.preview.mode === 'exported' && nextClip.exported ? 'exported' : 'source';
  openPreviewModal(nextClip.id, nextMode);
}

// Video Preview Modal
function openPreviewModal(clipId, mode = 'source') {
  const clip = state.clips.find((c) => c.id === clipId);
  if (!clip) return;

  state.preview.clipId = clipId;
  state.preview.mode = mode === 'exported' && clip.exported ? 'exported' : 'source';

  els.previewModalTitle.textContent = `${getMultiBadgeText(clip)} · ${clip.gameClock || formatClock(clip.gameTimeS)}`;
  els.previewSubtitle.textContent = `#${clip.matchId} · ${clip.heroName || ''}`;
  if (clip.multiLabel !== 'CLIP' && Number.isFinite(clip.score)) {
    els.previewScoreBadge.textContent = String(Math.round(clip.score));
    els.previewScoreBadge.className = `score-pill ${getScoreTierClass(clip.score)}`;
    els.previewScoreBadge.title = formatScoreTooltip(clip);
    els.previewScoreBadge.hidden = false;
  } else {
    els.previewScoreBadge.hidden = true;
  }

  els.previewModeTabs.hidden = !clip.exported;
  els.previewEndedOverlay.hidden = true;
  els.previewErrorOverlay.hidden = true;
  els.previewModal.hidden = false;

  // Sync player audio preferences
  els.previewVideo.volume = state.previewVolume;
  els.previewVideo.muted = state.previewMuted;
  els.previewVolumeSlider.value = String(Math.round(state.previewVolume * 100));
  syncPreviewMuteIcon();
  syncPreviewHeaderState(clip);

  applyPreviewMode(clip);
  prefetchAdjacentClips(clipId);
}

function applyPreviewMode(clip) {
  const isExported = state.preview.mode === 'exported' && clip.exported;
  els.previewSourceTab.classList.toggle('is-active', !isExported);
  els.previewExportedTab.classList.toggle('is-active', isExported);
  syncPreviewHeaderState(clip);

  els.previewFooterSource.hidden = isExported;
  els.previewFooterExported.hidden = !isExported;
  els.previewEndedOverlay.hidden = true;
  els.previewErrorOverlay.hidden = true;

  const video = els.previewVideo;
  video.pause();
  els.previewScrubber.value = '0';

  const targetUrl = isExported
    ? clip.exported.url || `/api/output?path=${encodeURIComponent(clip.exported.outputPath)}`
    : `/api/preview?videoPath=${encodeURIComponent(state.videoPath)}&start=${encodeURIComponent(
        clip.vodStartS,
      )}&end=${encodeURIComponent(clip.vodEndS)}`;

  if (isExported) {
    const isPortrait = PRESETS[state.preset]?.portrait !== false;
    els.previewStage.classList.toggle('is-portrait', isPortrait);
    const metaParts = [];
    if (clip.exported.sizeBytes) metaParts.push(formatBytes(clip.exported.sizeBytes));
    if (clip.exported.durationS) metaParts.push(`${Number(clip.exported.durationS).toFixed(1)}с`);
    if (clip.exported.renderMs) metaParts.push(`рендер ${formatRenderTime(clip.exported.renderMs)}`);
    els.previewExportedMeta.textContent = metaParts.join(' · ');
    els.previewDownloadLink.href = targetUrl.includes('download=')
      ? targetUrl
      : `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}download=1`;
    els.previewLoadingText.textContent = 'Загрузка клипа…';
  } else {
    els.previewStage.classList.remove('is-portrait');
    updatePreviewTrimReadout(clip);
    els.previewLoadingText.textContent = isTwitchUrl(state.videoPath)
      ? 'Подготовка фрагмента с Twitch…'
      : 'Подготовка превью…';
  }

  els.previewLoadingOverlay.hidden = false;
  state.preview.autoplayPending = true;
  video.setAttribute('data-src-url', targetUrl);
  video.src = targetUrl;
  video.load();
}

function updatePreviewTrimReadout(clip) {
  els.previewStartVal.textContent = formatClock(clip.vodStartS);
  els.previewEndVal.textContent = formatClock(clip.vodEndS);
  const segDur = Math.max(0.1, els.previewVideo.duration || clip.vodEndS - clip.vodStartS);
  const cur = Math.max(0, Math.min(segDur, els.previewVideo.currentTime || 0));
  els.previewTimeLabel.textContent = `${cur.toFixed(1)} / ${segDur.toFixed(1)}с`;
}

function syncPreviewPlayIcon() {
  const paused = els.previewVideo.paused;
  els.previewPlayIcon.innerHTML = paused
    ? '<path d="M8 5v14l11-7z" />'
    : '<rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" />';
}

function syncPreviewMuteIcon() {
  const muted = els.previewVideo.muted || els.previewVideo.volume === 0;
  els.previewMuteIcon.innerHTML = muted
    ? '<path d="M11 5L6 9H2v6h4l5 4V5z" /><path d="M23 9l-6 6M17 9l6 6" />'
    : '<path d="M11 5L6 9H2v6h4l5 4V5z" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07" /><path d="M19.07 4.93a10 10 0 0 1 0 14.14" />';
}

function syncExportVolumeUI() {
  els.exportVolumeInput.value = String(state.volume);
  els.exportVolumeResetBtn.textContent = `${state.volume}%`;
  const muted = state.volume === 0;
  els.exportVolumeIcon.innerHTML = muted
    ? '<path d="M11 5L6 9H2v6h4l5 4V5z" /><path d="M23 9l-6 6M17 9l6 6" />'
    : state.volume > 100
      ? '<path d="M11 5L6 9H2v6h4l5 4V5z" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07" /><path d="M19.07 4.93a10 10 0 0 1 0 14.14" />'
      : '<path d="M11 5L6 9H2v6h4l5 4V5z" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07" />';
}

function replayPreviewSegment() {
  const clip = state.clips.find((c) => c.id === state.preview.clipId);
  if (!clip) return;
  els.previewEndedOverlay.hidden = true;
  els.previewVideo.currentTime = 0;
  els.previewVideo.play().catch(() => {});
}

function closeModal(id) {
  const modal = $(id);
  if (!modal) return;
  modal.hidden = true;
  if (id === 'previewModal') {
    clearTimeout(state.preview.reloadTimer);
    els.previewVideo.pause();
    els.previewLoadingOverlay.hidden = true;
    els.previewErrorOverlay.hidden = true;
    state.preview.clipId = null;
  }
}

// Helpers
function safeParseJson(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function readNumber(input, fallback, min, max) {
  const v = Number.parseFloat(input.value);
  if (!Number.isFinite(v)) return fallback;
  const clamped = Math.max(min, Math.min(max, v));
  input.value = String(clamped);
  return clamped;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function pluralRu(n, one, few, many) {
  const abs = Math.abs(Math.floor(n)) % 100;
  const d = abs % 10;
  if (abs > 10 && abs < 20) return many;
  if (d > 1 && d < 5) return few;
  if (d === 1) return one;
  return many;
}

// Bind UI Events
function bindEvents() {
  // Source panel
  els.browseBtn.addEventListener('click', () => openBrowseModal('file'));
  els.analyzeBtn.addEventListener('click', () => startAnalyze());
  els.videoPathInput.addEventListener('input', updateTwitchBadge);
  els.videoPathInput.addEventListener('change', () => {
    const val = els.videoPathInput.value.trim();
    if (!(isClipMode() && state.displaySource && val === state.displaySource)) {
      state.videoPath = val;
    }
    updateTwitchBadge();
    saveLocalPrefs();
  });

  // Recent sources popover
  els.recentBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleRecentPopover();
  });

  els.recentList.addEventListener('click', (e) => {
    const removeBtn = e.target.closest('[data-remove-recent]');
    if (removeBtn) {
      e.stopPropagation();
      const idx = Number(removeBtn.dataset.removeRecent);
      if (Number.isFinite(idx)) {
        state.recentSources.splice(idx, 1);
        saveRecentSources();
        renderRecentList();
      }
      return;
    }
    const item = e.target.closest('[data-recent-idx]');
    if (!item) return;
    const src = state.recentSources[Number(item.dataset.recentIdx)];
    if (src) {
      els.videoPathInput.value = src;
      state.videoPath = src;
      updateTwitchBadge();
      saveLocalPrefs();
      toggleRecentPopover(false);
    }
  });

  els.recentClearBtn.addEventListener('click', () => {
    state.recentSources = [];
    saveRecentSources();
    renderRecentList();
  });

  document.addEventListener('click', (e) => {
    if (!els.recentPopover.hidden && !e.target.closest('#recentWrap')) {
      toggleRecentPopover(false);
    }
  });

  // Streamer chips (delegation)
  els.streamerChips.addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-delete-account]');
    if (delBtn) {
      e.stopPropagation();
      handleDeleteAccount(delBtn.dataset.deleteAccount);
      return;
    }
    if (e.target.closest('#addAccountChip')) {
      els.modalAccountNameInput.value = state.analyzeResult?.detectedName || '';
      els.modalSteamIdInput.value = state.analyzeResult?.detectedSteamId3
        ? String(state.analyzeResult.detectedSteamId3)
        : '';
      els.accountModalError.hidden = true;
      els.accountModal.hidden = false;
      if (!els.modalAccountNameInput.value) els.modalAccountNameInput.focus();
      else els.modalSteamIdInput.focus();
      return;
    }
    const chip = e.target.closest('.streamer-chip[data-account-id]');
    if (!chip) return;
    renderStreamerChips(chip.dataset.accountId || '');
  });

  // Advanced drawer toggle
  els.advancedToggleBtn.addEventListener('click', () => {
    setAdvancedOpen(els.advancedDrawer.hidden);
  });
  els.matchIdInput.addEventListener('input', () => {
    updateAdvancedIndicator();
    setMatchCacheStatus('');
  });
  els.checkMatchCacheBtn.addEventListener('click', handleCheckMatchCache);
  els.allowSteamToggle.addEventListener('change', updateAdvancedIndicator);
  els.forceRefetchToggle.addEventListener('change', updateAdvancedIndicator);

  // Friendly API banner
  els.apiBannerCloseBtn.addEventListener('click', hideApiBanner);
  els.apiBannerAllowSteamBtn.addEventListener('click', () => {
    startAnalyze({ overrideAllowSteam: true });
  });
  els.apiBannerMatchBtn.addEventListener('click', () => {
    setAdvancedOpen(true);
    els.matchIdInput.focus();
  });

  els.accountForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = els.modalSteamIdInput.value.trim();
    const name = els.modalAccountNameInput.value.trim();
    if (!sid || !name) return;
    els.accountModalError.hidden = true;
    els.accountSubmitBtn.disabled = true;
    try {
      await handleSaveAccount(sid, name);
      closeModal('accountModal');
    } catch (err) {
      els.accountModalError.textContent = err.message || 'Не удалось сохранить аккаунт';
      els.accountModalError.hidden = false;
    } finally {
      els.accountSubmitBtn.disabled = false;
    }
  });

  // Presets
  els.presetGrid.addEventListener('click', (e) => {
    const card = e.target.closest('.preset-card');
    if (!card) return;
    const preset = card.dataset.preset;
    if (!preset || !PRESETS[preset]) return;
    state.preset = preset;
    syncPresetUI();
    saveLocalPrefs();
    updateExportBar();
  });

  // Encoder / Quality / FPS / Timings / Output Dir
  els.encoderSelect.addEventListener('change', () => {
    state.encoder = els.encoderSelect.value;
    saveLocalPrefs();
    updateExportBar();
  });

  els.qualityGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    state.quality = btn.dataset.value;
    syncSegmentedUI(els.qualityGroup, state.quality);
    saveLocalPrefs();
    updateExportBar();
  });

  els.fpsGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    state.fps = Math.max(1, Math.min(240, Math.round(Number(btn.dataset.value) || 60)));
    els.fpsCustomInput.value = String(state.fps);
    syncSegmentedUI(els.fpsGroup, String(state.fps));
    saveLocalPrefs();
    updateExportBar();
  });

  els.fpsCustomInput.addEventListener('input', () => {
    const v = Number.parseInt(els.fpsCustomInput.value, 10);
    if (Number.isFinite(v) && v >= 1 && v <= 240) {
      state.fps = v;
      syncSegmentedUI(els.fpsGroup, String(state.fps));
      saveLocalPrefs();
      updateExportBar();
    }
  });

  els.fpsCustomInput.addEventListener('change', () => {
    state.fps = Math.round(readNumber(els.fpsCustomInput, 60, 1, 240));
    els.fpsCustomInput.value = String(state.fps);
    syncSegmentedUI(els.fpsGroup, String(state.fps));
    saveLocalPrefs();
    updateExportBar();
  });

  els.exportVolumeInput.addEventListener('input', () => {
    state.volume = Math.max(0, Math.min(200, Math.round(Number(els.exportVolumeInput.value) || 0)));
    if (state.volume > 0) state.lastNonZeroExportVol = state.volume;
    syncExportVolumeUI();
    saveLocalPrefs({ debounced: true });
    updateExportBar();
  });

  els.exportVolumeResetBtn.addEventListener('click', () => {
    state.volume = 100;
    state.lastNonZeroExportVol = 100;
    syncExportVolumeUI();
    saveLocalPrefs();
    updateExportBar();
  });

  els.exportVolumeMuteBtn.addEventListener('click', () => {
    if (state.volume > 0) {
      state.lastNonZeroExportVol = state.volume;
      state.volume = 0;
    } else {
      state.volume = state.lastNonZeroExportVol || 100;
    }
    syncExportVolumeUI();
    saveLocalPrefs();
    updateExportBar();
  });

  els.timingPresetsGroup.addEventListener('click', (e) => {
    const pill = e.target.closest('.timing-pill');
    if (!pill) return;
    els.prePadInput.value = pill.dataset.pre;
    els.postPadInput.value = pill.dataset.post;
    els.mergeGapInput.value = pill.dataset.merge;
    recalcAllTimings();
  });

  els.prePadInput.addEventListener('change', () => {
    recalcAllTimings({ silent: true });
  });
  els.prePadInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') recalcAllTimings();
  });

  els.postPadInput.addEventListener('change', () => {
    recalcAllTimings({ silent: true });
  });
  els.postPadInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') recalcAllTimings();
  });

  els.mergeGapInput.addEventListener('change', () => {
    state.mergeGapS = readNumber(els.mergeGapInput, 9, 1, 30);
    syncTimingPresetsUI();
    saveLocalPrefs();
  });
  els.mergeGapInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') recalcAllTimings();
  });

  els.outputDirInput.addEventListener('input', () => {
    state.outputDir = els.outputDirInput.value.trim();
    saveLocalPrefs();
    updateButtonsState();
  });

  els.outputDirBrowseBtn.addEventListener('click', () => openBrowseModal('dir'));
  els.outputDirClearBtn.addEventListener('click', () => {
    els.outputDirInput.value = '';
    state.outputDir = '';
    saveLocalPrefs();
    updateButtonsState();
    showToast('Папка вывода сброшена на авто', 'info');
  });
  els.outputDirOpenBtn.addEventListener('click', () => {
    openOutputFolder(els.outputDirInput.value.trim() || state.lastOutputDir || 'output');
  });

  // Roster switch trigger inside vodMetaStrip
  els.vodMetaStrip.addEventListener('click', (e) => {
    if (e.target.closest('#switchPlayerBtn')) {
      openRosterModal();
    }
  });

  els.rosterMatchBar.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-roster-match]');
    if (!tab) return;
    state.roster.matchId = tab.dataset.rosterMatch;
    renderRosterModal();
  });

  els.rosterBody.addEventListener('click', (e) => {
    const row = e.target.closest('[data-switch-account]');
    if (!row) return;
    handleSwitchPlayer(row.dataset.switchAccount);
  });

  // Preview header actions (select toggle & 9:16 guide)
  els.previewSelectToggleBtn.addEventListener('click', () => {
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    if (!clip) return;
    clip.selected = !clip.selected;
    const card = els.clipsGrid.querySelector(`.clip-card[data-clip-id="${CSS.escape(clip.id)}"]`);
    if (card) {
      card.classList.toggle('is-selected', clip.selected);
      card.classList.toggle('is-unselected', !clip.selected);
      const cb = card.querySelector('.clip-checkbox');
      if (cb) cb.checked = clip.selected;
    }
    syncPreviewHeaderState(clip);
    updateExportBar();
    saveSessionState();
  });

  els.previewGuideToggleBtn.addEventListener('click', () => {
    state.preview.guide916 = !state.preview.guide916;
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    if (clip) syncPreviewHeaderState(clip);
    saveLocalPrefs();
  });

  // Match Tabs
  els.matchTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.match-tab');
    if (!tab) return;
    state.activeMatchId = tab.dataset.match || 'all';
    renderMatchTabs();
    renderClipsGrid();
    updateExportBar();
    saveSessionState();
    schedulePreviewWarmup(2);
  });

  // Sort toggle
  els.sortGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const nextSort = btn.dataset.value === 'score' ? 'score' : 'time';
    if (state.sortMode === nextSort) return;
    state.sortMode = nextSort;
    syncSegmentedUI(els.sortGroup, state.sortMode);
    saveLocalPrefs({ debounced: true });
    renderClipsGrid();
  });

  // Toolbar
  els.selectTop5Btn.addEventListener('click', () => {
    const visible = getVisibleClips();
    const ranked = visible.slice().sort((a, b) => {
      const sa = Number.isFinite(a.score) ? a.score : -1;
      const sb = Number.isFinite(b.score) ? b.score : -1;
      if (sb !== sa) return sb - sa;
      return (Number(a.vodStartS) || 0) - (Number(b.vodStartS) || 0);
    });
    const topIds = new Set(ranked.slice(0, 5).map((c) => c.id));
    for (const c of visible) c.selected = topIds.has(c.id);
    els.clipsGrid.querySelectorAll('.clip-card').forEach((card) => {
      const isTop = topIds.has(card.dataset.clipId);
      card.classList.toggle('is-selected', isTop);
      card.classList.toggle('is-unselected', !isTop);
      const cb = card.querySelector('.clip-checkbox');
      if (cb) cb.checked = isTop;
    });
    updateExportBar();
    saveSessionState();
    const count = topIds.size;
    showToast(count >= 5 ? 'Выбраны топ-5 клипов' : `Выбраны топ-${count} клип(ов)`, 'info');
  });

  els.selectAllBtn.addEventListener('click', () => {
    for (const c of getVisibleClips()) c.selected = true;
    els.clipsGrid.querySelectorAll('.clip-card').forEach((card) => {
      card.classList.add('is-selected');
      card.classList.remove('is-unselected');
      const cb = card.querySelector('.clip-checkbox');
      if (cb) cb.checked = true;
    });
    updateExportBar();
    saveSessionState();
  });

  els.deselectAllBtn.addEventListener('click', () => {
    for (const c of getVisibleClips()) c.selected = false;
    els.clipsGrid.querySelectorAll('.clip-card').forEach((card) => {
      card.classList.remove('is-selected');
      card.classList.add('is-unselected');
      const cb = card.querySelector('.clip-checkbox');
      if (cb) cb.checked = false;
    });
    updateExportBar();
    saveSessionState();
  });

  els.selectMultiBtn.addEventListener('click', () => {
    let count = 0;
    for (const c of getVisibleClips()) {
      const isMulti = (Number(c.killCount) || 1) >= 2;
      c.selected = isMulti;
      if (isMulti) count++;
    }
    renderClipsGrid();
    updateExportBar();
    saveSessionState();
    showToast(`Выбраны только серии 2K+: ${count}`, 'info');
  });

  els.recalcTimingsBtn.addEventListener('click', () => recalcAllTimings());
  els.resetSessionBtn.addEventListener('click', resetSessionState);

  // Clips grid delegation
  els.clipsGrid.addEventListener('change', (e) => {
    const target = e.target;
    if (target.dataset.action === 'toggle-select') {
      const clip = state.clips.find((c) => c.id === target.dataset.clipId);
      if (clip) {
        clip.selected = target.checked;
        const card = target.closest('.clip-card');
        if (card) {
          card.classList.toggle('is-selected', clip.selected);
          card.classList.toggle('is-unselected', !clip.selected);
        }
        updateExportBar();
        saveSessionState();
      }
    }
  });

  els.clipsGrid.addEventListener('click', (e) => {
    if (e.target.closest('[data-stop-preview]')) return;
    const actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    const clipId = actionEl.dataset.clipId;
    if (action === 'trim') {
      trimClip(clipId, actionEl.dataset.field, Number(actionEl.dataset.delta));
    } else if (action === 'preview') {
      openPreviewModal(clipId, 'source');
    } else if (action === 'preview-exported') {
      openPreviewModal(clipId, 'exported');
    }
  });

  // Hover/focus prefetch on clip cards (150ms debounce)
  els.clipsGrid.addEventListener(
    'mouseenter',
    (e) => {
      const card = e.target.closest?.('.clip-card');
      if (!card || state.isAnalyzing || state.isExporting) return;
      const clipId = card.dataset.clipId;
      clearTimeout(state.preview.hoverTimer);
      state.preview.hoverTimer = setTimeout(() => {
        const clip = state.clips.find((c) => c.id === clipId);
        if (clip && !state.isAnalyzing && !state.isExporting) {
          prefetchPreviewClip(clip);
        }
      }, 150);
    },
    true,
  );

  els.clipsGrid.addEventListener(
    'mouseleave',
    (e) => {
      if (e.target.closest?.('.clip-card')) {
        clearTimeout(state.preview.hoverTimer);
      }
    },
    true,
  );

  els.clipsGrid.addEventListener('focusin', (e) => {
    const card = e.target.closest?.('.clip-card');
    if (!card || state.isAnalyzing || state.isExporting) return;
    const clip = state.clips.find((c) => c.id === card.dataset.clipId);
    if (clip) prefetchPreviewClip(clip);
  });

  els.clipsGrid.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || !img.classList?.contains('clip-thumb-img')) return;
    if (!img.dataset.retried) {
      img.dataset.retried = '1';
      const rawSrc = img.getAttribute('src') || '';
      if (rawSrc) {
        const sep = rawSrc.includes('?') ? '&' : '?';
        img.src = `${rawSrc}${sep}r=1`;
        return;
      }
    }
    img.style.display = 'none';
    if (img.nextElementSibling) img.nextElementSibling.hidden = false;
  }, true);

  // Export bar
  els.exportCapCutBtn.addEventListener('click', startCapCutExport);
  els.exportBtn.addEventListener('click', startExport);
  els.openFolderBtn.addEventListener('click', () => openOutputFolder());

  // Browse modal
  els.browseUpBtn.addEventListener('click', () => {
    if (state.browse.parent) loadBrowseDir(state.browse.parent);
  });
  els.browseGoBtn.addEventListener('click', () => {
    loadBrowseDir(els.browseDirInput.value.trim());
  });
  els.browseDirInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') loadBrowseDir(els.browseDirInput.value.trim());
  });
  els.browseRefreshBtn.addEventListener('click', () => loadBrowseDir(state.browse.dir));
  els.browseFilterInput.addEventListener('input', renderBrowseList);
  els.browseConfirmBtn.addEventListener('click', () => confirmBrowseSelection());

  els.browseList.addEventListener('click', (e) => {
    const row = e.target.closest('.browse-row');
    if (!row) return;
    const { kind, path } = row.dataset;
    if (kind === 'dir') {
      loadBrowseDir(path);
    } else {
      state.browse.selectedPath = path;
      els.browseSelectedPath.textContent = path;
      els.browseConfirmBtn.disabled = false;
      renderBrowseList();
    }
  });

  els.browseList.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.browse-row');
    if (row && row.dataset.kind === 'file') {
      confirmBrowseSelection(row.dataset.path);
    }
  });

  // Preview modal events
  els.previewSourceTab.addEventListener('click', () => {
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    if (!clip) return;
    state.preview.mode = 'source';
    applyPreviewMode(clip);
  });

  els.previewExportedTab.addEventListener('click', () => {
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    if (!clip || !clip.exported) return;
    state.preview.mode = 'exported';
    applyPreviewMode(clip);
  });

  els.previewPlayBtn.addEventListener('click', () => {
    if (els.previewVideo.paused) {
      els.previewEndedOverlay.hidden = true;
      els.previewVideo.play().catch(() => {});
    } else {
      state.preview.autoplayPending = false;
      els.previewVideo.pause();
    }
  });

  els.previewReplayBtn.addEventListener('click', replayPreviewSegment);
  els.previewOverlayReplayBtn.addEventListener('click', replayPreviewSegment);

  els.previewMuteBtn.addEventListener('click', () => {
    state.previewMuted = !els.previewVideo.muted;
    els.previewVideo.muted = state.previewMuted;
    syncPreviewMuteIcon();
    saveLocalPrefs();
  });

  els.previewVolumeSlider.addEventListener('input', () => {
    const vol = Math.max(0, Math.min(1, Number(els.previewVolumeSlider.value) / 100));
    state.previewVolume = vol;
    state.previewMuted = vol === 0;
    els.previewVideo.volume = vol;
    els.previewVideo.muted = state.previewMuted;
    syncPreviewMuteIcon();
    saveLocalPrefs({ debounced: true });
  });

  els.previewRetryBtn.addEventListener('click', () => {
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    if (clip) applyPreviewMode(clip);
  });

  els.previewVideo.addEventListener('play', syncPreviewPlayIcon);
  els.previewVideo.addEventListener('pause', syncPreviewPlayIcon);

  els.previewVideo.addEventListener('canplay', () => {
    els.previewLoadingOverlay.hidden = true;
    els.previewErrorOverlay.hidden = true;
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    if (clip && state.preview.autoplayPending && !els.previewModal.hidden && els.previewEndedOverlay.hidden) {
      state.preview.autoplayPending = false;
      els.previewVideo.play().catch(() => {});
    }
  });

  els.previewVideo.addEventListener('waiting', () => {
    if (!els.previewModal.hidden && els.previewErrorOverlay.hidden) {
      els.previewLoadingText.textContent = 'Буферизация…';
      els.previewLoadingOverlay.hidden = false;
    }
  });

  els.previewVideo.addEventListener('playing', () => {
    els.previewLoadingOverlay.hidden = true;
  });

  els.previewVideo.addEventListener('error', () => {
    if (!els.previewVideo.getAttribute('src')) return;
    els.previewLoadingOverlay.hidden = true;
    const err = els.previewVideo.error;
    const msg =
      err?.code === 4
        ? 'Формат видео не поддерживается браузером или сервер вернул ошибку.'
        : err?.code === 2
          ? 'Сетевая ошибка при загрузке превью.'
          : 'Не удалось воспроизвести превью клипа.';
    els.previewErrorText.textContent = msg;
    els.previewErrorOverlay.hidden = false;
  });

  els.previewVideo.addEventListener('timeupdate', () => {
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    if (!clip) return;
    const v = els.previewVideo;
    const dur = Math.max(
      0.1,
      Number.isFinite(v.duration) && v.duration > 0
        ? v.duration
        : state.preview.mode === 'exported'
          ? clip.exported?.durationS || 1
          : clip.vodEndS - clip.vodStartS,
    );
    if (!state.preview.draggingScrubber) {
      els.previewScrubber.value = String(Math.round(Math.max(0, Math.min(1, v.currentTime / dur)) * 1000));
    }
    els.previewTimeLabel.textContent = `${v.currentTime.toFixed(1)} / ${dur.toFixed(1)}с`;
  });

  els.previewVideo.addEventListener('ended', () => {
    els.previewEndedOverlay.hidden = false;
  });

  els.previewScrubber.addEventListener('input', () => {
    state.preview.draggingScrubber = true;
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    if (!clip) return;
    const v = els.previewVideo;
    const ratio = Number(els.previewScrubber.value) / 1000;
    const dur = Math.max(
      0.1,
      Number.isFinite(v.duration) && v.duration > 0
        ? v.duration
        : state.preview.mode === 'exported'
          ? clip.exported?.durationS || 1
          : clip.vodEndS - clip.vodStartS,
    );
    els.previewEndedOverlay.hidden = true;
    v.currentTime = ratio * dur;
    els.previewTimeLabel.textContent = `${(ratio * dur).toFixed(1)} / ${dur.toFixed(1)}с`;
  });

  els.previewScrubber.addEventListener('change', () => {
    state.preview.draggingScrubber = false;
  });

  els.previewStartMinus.addEventListener('click', () => {
    if (state.preview.clipId) trimClip(state.preview.clipId, 'start', -1);
  });
  els.previewStartPlus.addEventListener('click', () => {
    if (state.preview.clipId) trimClip(state.preview.clipId, 'start', 1);
  });
  els.previewEndMinus.addEventListener('click', () => {
    if (state.preview.clipId) trimClip(state.preview.clipId, 'end', -1);
  });
  els.previewEndPlus.addEventListener('click', () => {
    if (state.preview.clipId) trimClip(state.preview.clipId, 'end', 1);
  });

  els.previewOpenFolderBtn.addEventListener('click', () => {
    const clip = state.clips.find((c) => c.id === state.preview.clipId);
    const dir = clip?.exported?.outputPath
      ? clip.exported.outputPath.replace(/[\\/][^\\/]+$/, '')
      : state.lastOutputDir;
    openOutputFolder(dir);
  });

  // Modal close buttons & backdrop click
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) closeModal(backdrop.id);
    });
  });

  // Header settings & stale banner & cancel job
  els.settingsBtn.addEventListener('click', openSettingsModal);
  els.staleCheckBtn.addEventListener('click', checkServerStaleness);
  els.cancelJobBtn.addEventListener('click', cancelActiveJob);
  els.saveApiKeyBtn.addEventListener('click', handleSaveApiKey);
  els.clearApiKeyBtn.addEventListener('click', handleClearApiKey);
  els.saveCacheLimitBtn.addEventListener('click', handleSaveCacheLimit);
  els.refreshCacheStatsBtn.addEventListener('click', loadCacheStatsData);
  els.clearAllCacheBtn.addEventListener('click', () => handleClearCacheClick(els.clearAllCacheBtn));
  els.cacheStatsRows.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-clear-scope]');
    if (btn) handleClearCacheClick(btn);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkServerStaleness();
    } else {
      flushSessionState();
      flushLocalPrefs();
    }
  });

  window.addEventListener('beforeunload', () => {
    flushSessionState();
    flushLocalPrefs();
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!els.recentPopover.hidden) toggleRecentPopover(false);
      else if (!els.settingsModal.hidden) closeModal('settingsModal');
      else if (!els.rosterModal.hidden) closeModal('rosterModal');
      else if (!els.accountModal.hidden) closeModal('accountModal');
      else if (!els.previewModal.hidden) closeModal('previewModal');
      else if (!els.browseModal.hidden) closeModal('browseModal');
      return;
    }

    if (els.previewModal.hidden) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (e.key === ' ') {
      if (tag !== 'BUTTON') {
        e.preventDefault();
        els.previewPlayBtn.click();
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      stepPreviewClip(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      stepPreviewClip(1);
    } else if (e.code === 'KeyQ' && state.preview.clipId) {
      e.preventDefault();
      trimClip(state.preview.clipId, 'start', -1);
    } else if (e.code === 'KeyE' && state.preview.clipId) {
      e.preventDefault();
      trimClip(state.preview.clipId, 'start', 1);
    } else if (e.code === 'KeyA' && state.preview.clipId) {
      e.preventDefault();
      trimClip(state.preview.clipId, 'end', -1);
    } else if (e.code === 'KeyD' && state.preview.clipId) {
      e.preventDefault();
      trimClip(state.preview.clipId, 'end', 1);
    } else if (e.code === 'KeyX' && state.preview.clipId) {
      e.preventDefault();
      els.previewSelectToggleBtn.click();
    }
  });
}

function syncPresetUI() {
  els.presetGrid.querySelectorAll('.preset-card').forEach((card) => {
    const active = card.dataset.preset === state.preset;
    card.classList.toggle('is-active', active);
    card.setAttribute('aria-checked', String(active));
  });
}

function syncSegmentedUI(container, activeVal) {
  container.querySelectorAll('.seg-btn').forEach((btn) => {
    const active = btn.dataset.value === activeVal;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  });
}

// Init
function init() {
  loadLocalPrefs();
  loadRecentSources();
  const restored = loadSessionState();

  const initialInput =
    state.analyzeResult?.sourceType === 'twitch_clip'
      ? state.analyzeResult?.twitchMeta?.canonicalUrl || state.displaySource || state.videoPath
      : state.videoPath;
  els.videoPathInput.value = initialInput;
  syncSourceModeUI();
  updateTwitchBadge();
  updateAdvancedIndicator();
  els.outputDirInput.value = state.outputDir;
  els.prePadInput.value = String(state.prePadS);
  els.postPadInput.value = String(state.postPadS);
  els.mergeGapInput.value = String(state.mergeGapS);
  els.fpsCustomInput.value = String(state.fps);
  syncPresetUI();
  syncSegmentedUI(els.qualityGroup, state.quality);
  syncSegmentedUI(els.fpsGroup, String(state.fps));
  syncSegmentedUI(els.sortGroup, state.sortMode);
  syncExportVolumeUI();
  syncTimingPresetsUI();

  bindEvents();

  if (restored) {
    renderVodMeta(state.analyzeResult);
    renderMatchTabs();
    renderClipsGrid();
  }
  updateButtonsState();
  updateExportBar();

  loadHealth();
  loadCapCutStatus();
  loadAccounts();
  resumeActiveJobIfAny();
}

init();
