// Deadlock Clipper — Offline Vanilla ES Module Frontend
import { planDemoTiming } from './demo-timing.js';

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
  match: 'Анализ',
  fetch_match: 'Матч',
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
  clipById: new Map(),
  activeMatchId: 'all',
  scoreFilter: 'all', // 'all' | 'good' (36+) | 'top' (50+)
  onlyMulti: false,
  hideTrades: false,
  onlySelected: false,
  sortMode: 'time', // 'time' | 'score'
  lastSelectedAnchorId: null,
  lastSelectionSnapshot: null,
  storageQuotaWarned: false,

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
  progressHideTimer: null,
  activeModalId: null,
  modalReturnFocus: new Map(),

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
    playingKey: null,
    guide916: false,
    playbackRate: 1,
    prefetchQueue: [],
    activePrefetch: new Map(),
    readyKeys: new Set(),
    snappedMarkersCache: new Map(),
    markerRequest: null,
    warmupToken: 0,
    hoverTimer: null,
    lastHoverCardId: null,
    focusTimer: null,
    maxPrefetchConcurrency: 2,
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
  forceRecalibrateToggle: $('forceRecalibrateToggle'),
  visualSearchToggle: $('visualSearchToggle'),
  apiBanner: $('apiBanner'),
  waitingBanner: $('waitingBanner'),
  waitingStatus: $('waitingStatus'),
  stopWaitingBtn: $('stopWaitingBtn'),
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
  recalcTimingsBtn: $('recalcTimingsBtn'),
  resetSessionBtn: $('resetSessionBtn'),
  clipsFilterBar: $('clipsFilterBar'),
  filterChips: $('filterChips'),
  onlyMultiToggle: $('onlyMultiToggle'),
  onlyMultiCount: $('onlyMultiCount'),
  hideTradesToggle: $('hideTradesToggle'),
  onlySelectedToggle: $('onlySelectedToggle'),
  onlySelectedCount: $('onlySelectedCount'),
  retryErrorsBtn: $('retryErrorsBtn'),
  emptyResetFilterBtn: $('emptyResetFilterBtn'),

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
  previewNavPill: $('previewNavPill'),
  previewPrevBtn: $('previewPrevBtn'),
  previewNextBtn: $('previewNextBtn'),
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
  previewPosterBg: $('previewPosterBg'),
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
  previewScrubberMarkers: $('previewScrubberMarkers'),
  previewTimeLabel: $('previewTimeLabel'),
  previewSpeedGroup: $('previewSpeedGroup'),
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
  previewDurPill: $('previewDurPill'),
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
  settingsCacheLimitInput: $('settingsCacheLimitInput'),
  settingsTotalLimitInput: $('settingsTotalLimitInput'),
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

function showToast(message, kind = 'info', ttlMs = 4200, action = null, dedupeKey = '') {
  if (dedupeKey && els.toastContainer) {
    els.toastContainer.querySelectorAll(`.toast[data-dedupe-key="${CSS.escape(dedupeKey)}"]`).forEach((n) => n.remove());
  }
  const el = document.createElement('div');
  el.className = `toast ${kind === 'ok' ? 'is-ok' : kind === 'err' ? 'is-err' : kind === 'warn' ? 'is-warn' : ''}`;
  if (dedupeKey) el.dataset.dedupeKey = dedupeKey;
  const textSpan = document.createElement('span');
  textSpan.className = 'toast-text';
  textSpan.textContent = message;
  el.appendChild(textSpan);

  let removeTimer = null;
  let fadeTimer = null;
  const dismiss = () => {
    if (removeTimer) clearTimeout(removeTimer);
    if (fadeTimer) clearTimeout(fadeTimer);
    el.remove();
  };

  if (action && action.label && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action-btn';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      action.onClick();
      dismiss();
    });
    el.appendChild(btn);
  }

  els.toastContainer.appendChild(el);
  fadeTimer = setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.18s ease';
    removeTimer = setTimeout(() => el.remove(), 200);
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
    throw Object.assign(new Error(errMsg), { status: res.status });
  }
  return data;
}

// Local preferences & session persistence
const PREFS_KEY = 'deadlock_clipper_prefs_v1';
const SESSION_KEY = 'deadlock_clipper_session_v1';
const SESSION_VERSION = 2;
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
    if (!state.analyzeResult || (!state.clips.length && !state.analyzeResult.waitingId)) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    const payload = {
      schemaVersion: SESSION_VERSION,
      savedAt: Date.now(),
      videoPath: state.videoPath,
      displaySource: state.displaySource,
      videoDurationS: state.videoDurationS,
      activeMatchId: state.activeMatchId,
      lastMergeGapS: state.lastMergeGapS,
      analyzeResult: {
        ...state.analyzeResult,
        // Keep match metadata & rosters; clips are stored flat with user trims/selection
        matches: state.matches.map((m) => ({ ...m, clips: [] })),
      },
      clips: state.clips.map((c) => {
        const { thumbUrl: _thumb, ...rest } = c;
        return rest;
      }),
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(payload));
    state.storageQuotaWarned = false;
  } catch (err) {
    if (!state.storageQuotaWarned) {
      state.storageQuotaWarned = true;
      const isQuota = err && (err.name === 'QuotaExceededError' || err.code === 22);
      showToast(
        isQuota
          ? 'Сессия слишком большая для автосохранения (лимит браузера)'
          : 'Не удалось автосохранить сессию в браузере',
        'warn',
        5500,
      );
    }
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
    if (!s || typeof s !== 'object' || !Array.isArray(s.clips)) {
      return false;
    }
    const version = s.schemaVersion ?? 1;
    if (![1, SESSION_VERSION].includes(version) || !s.analyzeResult || typeof s.analyzeResult !== 'object') return false;
    // Legacy sessions could store an unsubmitted path next to the previous analysis.
    const source = s.analyzeResult.videoPath || s.videoPath;
    if (typeof source !== 'string' || !source.trim()) return false;
    s.clips = s.clips.filter((c) => c?.id != null && Number.isFinite(c.vodStartS)
      && Number.isFinite(c.vodEndS) && c.vodEndS > c.vodStartS);
    if (!s.clips.length && !s.analyzeResult.waitingId) return false;
    state.videoPath = source;
    state.displaySource =
      typeof s.displaySource === 'string' && s.displaySource.trim()
        ? s.displaySource.trim()
        : '';
    state.videoDurationS = Number(s.videoDurationS) || 0;
    state.lastMergeGapS = Number(s.lastMergeGapS) || state.mergeGapS;
    state.analyzeResult = s.analyzeResult;
    state.matches = Array.isArray(s.analyzeResult.matches)
      ? s.analyzeResult.matches.map((m) => ({ ...m, clips: [] }))
      : [];
    state.clips = s.clips.map((c) => ({
      ...c,
      thumbUrl: c.thumbUrl || buildThumbUrl(state.videoPath, Number.isFinite(c.vodEventS) ? c.vodEventS : c.vodStartS, isImportedClip(c)),
      exportError: typeof c.exportError === 'string' ? c.exportError : null,
    }));
    rebuildClipIndex();
    state.activeMatchId = typeof s.activeMatchId === 'string' ? s.activeMatchId : 'all';
    resetFiltersState();
    state.lastSelectedAnchorId = null;
    state.lastSelectionSnapshot = null;
    if (
      state.activeMatchId !== 'all' &&
      !state.matches.some((m) => String(m.matchId) === state.activeMatchId)
    ) {
      state.activeMatchId = 'all';
    }
    if (version === 1) saveSessionState();
    return true;
  } catch (err) {
    console.debug('[loadSessionState]', err.name);
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch (err) {
      console.debug('[loadSessionState]', err.name);
      // ignore
    }
    return false;
  }
}

function resetSessionState() {
  $('demoStatus').hidden = true;
  disconnectWaiting(true);
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = null;
  sessionDirty = false;
  state.videoPath = '';
  state.videoDurationS = 0;
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch (err) {
    console.debug('[resetSessionState]', err.name);
    // ignore
  }
  closeEventSource();
  state.analyzeResult = null;
  state.displaySource = '';
  state.matches = [];
  state.clips = [];
  rebuildClipIndex();
  state.activeMatchId = 'all';
  resetFiltersState();
  state.lastSelectedAnchorId = null;
  state.lastSelectionSnapshot = null;
  resetPreviewSession();
  syncSourceModeUI();
  els.progressPanel.hidden = true;
  hideApiBanner();
  renderVodMeta(null);
  renderMatchTabs();
  renderClipsGrid();
  updateExportBar();
  showToast('Сессия сброшена', 'info');
}

// The text box is a draft. Only a completed analysis owns the active timeline.
function isClipMode() {
  return state.analyzeResult?.sourceType === 'twitch_clip';
}

function isImportedClip(clip) {
  return clip?.matchId === 'clip' || clip?.multiLabel === 'CLIP';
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
    if (typeof p.videoPath === 'string') els.videoPathInput.value = p.videoPath;
    if (typeof p.outputDir === 'string') state.outputDir = p.outputDir;
    if (typeof p.encoder === 'string') state.encoder = p.encoder;
  } catch (err) {
    console.debug('[loadLocalPrefs]', err.name);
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
        videoPath: els.videoPathInput.value.trim(),
        outputDir: state.outputDir,
        sortMode: state.sortMode,
      }),
    );
  } catch (err) {
    console.debug('[flushLocalPrefs]', err.name);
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

    // Populate encoder dropdown with compact labels so sidebar select never truncates awkwardly
    const shortEncLabel = (enc) => {
      const id = String(enc?.id || '').toLowerCase();
      if (id.includes('nvenc')) return 'NVIDIA NVENC (GPU)';
      if (id.includes('amf')) return 'AMD AMF (GPU)';
      if (id.includes('qsv')) return 'Intel QSV (GPU)';
      if (id === 'libx264' || id.includes('x264')) return 'CPU (libx264)';
      return String(enc?.label || enc?.id || 'CPU').replace(/\s*[—-]\s*рекомендуем.*$/i, '').trim();
    };

    els.encoderSelect.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = activeEnc
      ? `Авто · ${shortEncLabel(activeEnc)}`
      : 'Авто';
    els.encoderSelect.appendChild(autoOpt);

    for (const enc of encoders) {
      const opt = document.createElement('option');
      opt.value = enc.id;
      const suffix = enc.available ? '' : ' (недоступен)';
      opt.textContent = `${shortEncLabel(enc)}${suffix}`;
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
  } catch (err) {
    console.debug('[checkServerStaleness]', err.name);
    // Ignore transient check errors
  }
}

let offeredRelease, updating = false;
async function checkUpdates(manual = false) {
  const check = $('checkUpdate'), install = $('installUpdate'), status = $('updateStatus');
  if (check.disabled || updating) return;
  check.disabled = true;
  status.textContent = 'Проверяем версию…';
  try {
    const info = await apiFetch('/api/version');
    $('currentVersion').textContent = 'v' + info.version;
    if (info.startupFailed && !manual) {
      status.textContent = 'Автообновление не удалось. Запущена текущая версия. Можно повторить проверку вручную.';
      return;
    }
    if (info.rolledBack && !manual) {
      status.textContent = 'Обновление не запустилось. Восстановлена предыдущая версия.';
      showToast(status.textContent, 'warn', 10000);
      return;
    }
    if (!info.portable && !manual) {
      status.textContent = 'Автоустановка доступна в сборке, запущенной через start.bat.';
      return;
    }
    const { release, portable } = await apiFetch('/api/updates' + (manual ? '?manual=1' : ''));
    offeredRelease = release;
    install.hidden = !portable || !release;
    $('updateBanner').hidden = !release || manual || !$('settingsModal').hidden;
    $('updateNotes').hidden = !release;
    $('updateNotes').textContent = release?.notes || '';
    if (!release) {
      status.textContent = 'Установлена актуальная версия.';
      return;
    }
    const label = 'Доступна версия v' + release.version + ' · ' + Math.ceil(release.size / 1024) + ' КБ';
    $('updateHeadline').textContent = label;
    status.textContent = label + (portable ? '' : '. Для обновления рабочей копии используйте Git.');
  } catch (error) {
    status.textContent = 'Не удалось проверить обновления. ' + error.message;
  } finally { check.disabled = false; }
}

async function installUpdate() {
  if (!offeredRelease || updating) return;
  if (state.isAnalyzing || state.isExporting || state.roster.busy) {
    return showToast('Дождитесь завершения текущей задачи.', 'warn');
  }
  updating = true;
  const status = $('updateStatus');
  $('installUpdate').disabled = $('checkUpdate').disabled = true;
  try {
    flushSessionState();
    saveLocalPrefs();
    status.textContent = 'Загружаем и проверяем обновление…';
    const response = await apiFetch('/api/updates/install', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Clipper-Update': 'install' },
      body: JSON.stringify({ version: offeredRelease.version }),
    });
    status.textContent = 'Перезапускаем приложение…';
    for (let i = 0; i < 80; i++) {
      await new Promise(resolve => setTimeout(resolve, 750));
      const current = await apiFetch('/api/version', { signal: AbortSignal.timeout(1500) }).catch(() => null);
      if (current && current.startedAt !== response.startedAt) {
        flushSessionState();
        location.reload();
        return;
      }
    }
    throw new Error('Сервер не ответил. Запустите start.bat.');
  } catch (error) {
    status.textContent = 'Не удалось обновить приложение. ' + error.message;
    showToast(status.textContent, 'warn', 8000);
  } finally {
    updating = false;
    $('installUpdate').disabled = $('checkUpdate').disabled = false;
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
  els.settingsTotalLimitInput.value = String(s.totalCacheMaxMb ?? 3072);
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
  els.cacheTotalLabel.textContent = formatBytes(stats.totalBytes) + ' / ' + formatBytes(stats.maxBytes);
  const rows = Object.entries({
    segments: 'Сегменты Twitch', clips: 'Клипы Twitch', previews: 'Превью MP4',
    thumbs: 'Миниатюры', api: 'Deadlock API', visual: 'Синхронизация', temporary: 'Временные файлы',
  }).map(([scope, title]) => {
    const { files = 0, bytes = 0, maxBytes } = stats[scope] || {};
    const limit = maxBytes ? ' / ' + formatBytes(maxBytes) : '';
    return { scope, title, files, meta: files + ' файлов · ' + formatBytes(bytes) + limit };
  });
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
  openModal('settingsModal');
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

async function handleSaveCacheLimit() {
  const total = Math.round(readNumber(els.settingsTotalLimitInput, 3072, 128, 102400));
  const mb = Math.round(readNumber(els.settingsCacheLimitInput, 1536, 128, 10240));
  els.saveCacheLimitBtn.disabled = true;
  try {
    const data = await apiFetch('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ segmentCacheMaxMb: mb, totalCacheMaxMb: total }),
    });
    renderSettingsUI(data);
    await loadCacheStatsData();
    showToast(`Общий лимит кэша — ${data.totalCacheMaxMb} МБ`, 'ok');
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
    showToast(`Удалено${clearedText}. Занятые файлы сохранены.`, 'ok');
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
  } catch (err) {
    console.debug('[loadRecentSources]', err.name);
    state.recentSources = [];
  }
}

function saveRecentSources() {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(state.recentSources.slice(0, 6)));
  } catch (err) {
    console.debug('[saveRecentSources]', err.name);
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
      els.visualSearchToggle.checked ||
      els.forceRecalibrateToggle.checked ||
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
      setMatchCacheStatus('Данные доступны в Deadlock API', 'ok');
    } else {
      setMatchCacheStatus(data.message || 'Данные матча пока недоступны', 'warn');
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

function showMissingMatchBanner(msg) {
  showApiBanner({
    kind: 'warn',
    title: 'Данные матча пока недоступны',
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

// The server owns the retry schedule. The browser only reads its local
// snapshot, including after reload, and never starts another VOD analysis.
let waiting = null;

function disconnectWaiting(cancel = false) {
  const queue = waiting;
  if (!queue) return;
  waiting = null;
  clearInterval(queue.timer);
  els.waitingBanner.hidden = true;
  if (cancel) {
    apiFetch(queue.url, { method: 'DELETE' }).catch(err => {
      if (err.status !== 404) showToast('Не удалось отменить предыдущую очередь на сервере', 'warn');
    });
  }
}

function finishWaiting() {
  disconnectWaiting();
  delete state.analyzeResult.waitingId;
  delete state.analyzeResult.pendingMatchIds;
  if (!state.clips.length) renderClipsGrid();
  updateButtonsState();
  saveSessionState({ immediate: true });
}

async function stopWaiting() {
  const queue = waiting;
  if (!queue) return;
  els.stopWaitingBtn.disabled = true;
  try {
    await apiFetch(queue.url, { method: 'DELETE', signal: AbortSignal.timeout(10000) });
  } catch (err) {
    if (waiting !== queue) return;
    if (err.status !== 404) {
      els.stopWaitingBtn.disabled = false;
      showToast('Не удалось остановить ожидание. Проверьте подключение к серверу.', 'warn');
      return;
    }
  }
  if (waiting === queue) finishWaiting();
}

function appendWaitingMatches(ready) {
  const added = [];
  for (const match of ready) {
    if (state.matches.some(m => String(m.matchId) === String(match.matchId))) continue;
    state.matches.push({ ...match, clips: [] });
    for (const clip of match.clips || []) {
      state.clips.push(normalizeClip(clip, match));
    }
    added.push('#' + match.matchId);
  }
  if (!added.length) return;
  state.analyzeResult.matches = state.matches;
  rebuildClipIndex();
  renderVodMeta(state.analyzeResult);
  renderMatchTabs();
  const visible = getVisibleClips();
  renderClipsGrid(visible, true);
  updateExportBar(visible);
  const playing = getClipById(state.preview.clipId);
  if (playing && !els.previewModal.hidden) syncPreviewHeaderState(playing);
  showToast('Получены данные ' + added.join(', '), 'ok');
  queueDemoScores();
  saveSessionState({ immediate: true });
}

async function pollWaiting(queue) {
  queue.fetching = true;
  try {
    const data = await apiFetch(queue.url, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (waiting !== queue || state.isAnalyzing || state.isExporting || state.roster.busy) return;
    if (data?.id !== queue.id || !Array.isArray(data.pending) || !Array.isArray(data.ready)) {
      throw new Error('Некорректный ответ очереди');
    }
    queue.offline = false;
    queue.pending = data.pending;
    state.analyzeResult.pendingMatchIds = data.pending.map(item => String(item.matchId));
    appendWaitingMatches(data.ready);
    const errors = (data.errors || []).filter(item => !queue.reported.has(item.matchId));
    if (errors.length) {
      errors.forEach(item => queue.reported.add(item.matchId));
      showApiBanner({ title: 'Проверка матча завершилась ошибкой',
        message: errors.map(item => '#' + item.matchId + ' — ' + item.message).join(' '), showMatchHint: false });
    }
    if (!data.pending.length) return finishWaiting();
    const next = Math.min(...data.pending.map(item => item.checking ? 0 : item.nextAt));
    queue.pollAt = Math.max(Date.now() + 2000, Math.min(next, Date.now() + 15000));
  } catch (err) {
    if (waiting !== queue) return;
    if (err.status === 404) {
      finishWaiting();
      showApiBanner({ title: 'Очередь не найдена', message: 'Запустите поиск ещё раз.', showMatchHint: false });
      return;
    }
    queue.offline = true;
    queue.pollAt = Date.now() + 5000;
  } finally {
    queue.fetching = false;
  }
}

function connectWaiting() {
  const { waitingId: id, pendingMatchIds = [] } = state.analyzeResult;
  if (!id) return;
  const queue = waiting = {
    id, url: '/api/waiting/' + encodeURIComponent(id), pollAt: 0, reported: new Set(),
    pending: pendingMatchIds.map(matchId => ({ matchId })),
  };
  els.waitingBanner.hidden = false;
  els.stopWaitingBtn.disabled = false;
  function tick() {
    const now = Date.now();
    const labels = queue.pending.map(item => {
      const secs = Math.ceil((item.nextAt - now) / 1000);
      const status = queue.offline ? '' : item.checking ? 'проверяем' :
        secs > 0 ? 'проверка через ' + formatClock(secs) : 'уточняем статус';
      return '#' + item.matchId + (status ? ' · ' + status : '');
    });
    if (queue.offline) labels.push('Восстанавливаем соединение с сервером…');
    els.waitingStatus.textContent = labels.join('  /  ');
    if (!queue.fetching && now >= queue.pollAt && !state.isAnalyzing && !state.isExporting && !state.roster.busy) {
      pollWaiting(queue);
    }
  }
  queue.timer = setInterval(tick, 1000);
  tick();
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
      <svg class="streamer-row-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M21 21l-4.35-4.35" />
      </svg>
      <span class="streamer-row-name">Автопоиск</span>
      <span class="streamer-row-meta">авто</span>
    </button>
  `;

  for (const acc of state.accounts) {
    const idStr = String(acc.steamId3);
    const active = state.selectedAccountId === idStr;
    const name = acc.name || `ID ${idStr}`;
    html += `
      <div class="streamer-chip streamer-account ${active ? 'is-active' : ''}">
        <button type="button" class="streamer-select" data-account-id="${escapeHtml(idStr)}" role="radio" aria-checked="${active}" title="${escapeHtml(name)} — Steam ID3: ${escapeHtml(idStr)}">
          <span class="streamer-row-name">${escapeHtml(name)}</span>
          <span class="streamer-chip-id mono">${escapeHtml(idStr)}</span>
        </button>
        <button type="button" class="streamer-chip-del" data-delete-account="${escapeHtml(idStr)}" title="Удалить аккаунт" aria-label="Удалить ${escapeHtml(name)}">×</button>
      </div>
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
  els.progressPanel.classList.toggle('is-match-analysis', stage === 'match');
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
    els.progressCount.textContent = stage === 'match'
      ? `Завершено ${current} из ${total}`
      : `${current} / ${total}`;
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

function saveActiveJob(jobId, type, renderKeys) {
  try {
    if (!jobId) localStorage.removeItem(ACTIVE_JOB_KEY);
    else localStorage.setItem(ACTIVE_JOB_KEY, JSON.stringify({
      jobId, type, savedAt: Date.now(), renderKeys: renderKeys && [...renderKeys],
    }));
  } catch (err) {
    console.debug('[saveActiveJob]', err.name);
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
  } catch (err) {
    console.debug('[loadActiveJob]', err.name);
    return null;
  }
}

function clearActiveJob() {
  saveActiveJob(null);
}

function clearProgressHideTimer() {
  if (state.progressHideTimer) {
    clearTimeout(state.progressHideTimer);
    state.progressHideTimer = null;
  }
}

function closeEventSource() {
  clearProgressHideTimer();
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function bindJobLifecycle(jobId, kind, { renderKeys, onReset, onProgress, onDone, onCancelled, onServerError, onDisconnect, extraEvents }) {
  closeEventSource();
  cancelPreviewWarmup();
  clearInfoToasts();
  saveActiveJob(jobId, kind, renderKeys);
  state.activeJobId = jobId;
  state.isCancelling = false;
  if (kind === 'analyze') state.isAnalyzing = true;
  else state.isExporting = true;
  els.cancelJobBtn.hidden = false;
  els.cancelJobBtn.disabled = false;
  els.cancelJobBtn.textContent = 'Отменить';
  updateButtonsState();

  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);
  state.eventSource = es;

  const finishJobState = () => {
    closeEventSource();
    clearActiveJob();
    state.activeJobId = null;
    state.isCancelling = false;
    if (kind === 'analyze') state.isAnalyzing = false;
    else {
      state.isExporting = false;
      queueMicrotask(applyPendingDemoTiming);
    }
    if (onReset) onReset();
  };

  if (onProgress) {
    es.addEventListener('progress', (e) => {
      const data = safeParseJson(e.data);
      if (data) onProgress(data);
    });
  }

  if (extraEvents) {
    for (const [eventName, handler] of Object.entries(extraEvents)) {
      es.addEventListener(eventName, (e) => {
        const data = safeParseJson(e.data);
        if (data) handler(data);
      });
    }
  }

  es.addEventListener('done', (e) => {
    const data = safeParseJson(e.data) || {};
    finishJobState();
    onDone(data);
  });

  es.addEventListener('cancelled', (e) => {
    const data = safeParseJson(e.data) || {};
    finishJobState();
    showProgress({
      stage: 'cancelled',
      percent: 0,
      message: data.message || 'Задача отменена пользователем',
      status: 'cancelled',
    });
    showToast('Задача отменена', 'warn');
    updateButtonsState();
    if (onCancelled) onCancelled(data);
  });

  es.addEventListener('error', (e) => {
    if (e.data) {
      const data = safeParseJson(e.data);
      finishJobState();
      onServerError(data);
      updateButtonsState();
    } else if (
      es.readyState === EventSource.CLOSED &&
      (kind === 'analyze' ? state.isAnalyzing : state.isExporting)
    ) {
      finishJobState();
      showProgress({
        stage: 'error',
        percent: 100,
        message: 'Соединение с сервером прервано',
        status: 'error',
      });
      updateButtonsState();
      if (onDisconnect) onDisconnect();
    }
  });
}

function attachAnalyzeJob(jobId) {
  const keepPartial = () => {
    if (state.analyzeResult?.partialJobId !== jobId) return;
    saveSessionState({ immediate: true });
    showToast(`Сохранены готовые клипы (${state.clips.length}). Анализ не завершён.`, 'warn');
  };
  bindJobLifecycle(jobId, 'analyze', {
    extraEvents: {
      match_done: ({ result, index }) => {
        // A cancelled replacement analysis must not orphan the current queue.
        if (state.analyzeResult?.waitingId) return;
        if (state.activeJobId !== jobId || !Number.isInteger(index) || !result?.matches?.[0]) return;
        applyAnalysis(result, jobId, index);
      },
    },
    onCancelled: keepPartial,
    onDisconnect: keepPartial,
    onProgress: (data) => {
      showProgress({
        stage: data.stage || 'analyze',
        percent: data.percent ?? 0,
        message: data.message || 'Анализ…',
        current: data.current,
        total: data.total,
      });
    },
    onDone: (data) => {
      applyAnalysis(data.result || data, jobId);
    },
    onServerError: (data) => {
      keepPartial();
      const msg = data?.message || 'Ошибка анализа';
      showProgress({ stage: 'error', percent: 100, message: msg, status: 'error' });
      if (data?.code === 'MATCH_NOT_FOUND') {
        showMissingMatchBanner(msg);
      } else if (/429|лимит|quota|next_request_in/i.test(msg)) {
        showRateLimitBanner(msg);
      } else {
        showToast(msg, 'err', 6000);
      }
    },
  });
}

function attachExportJob(jobId, totalCount = 0, renderKeys = new Map()) {
  const completed = new Set();
  function recordResult(item, failed = false) {
    const id = item.clipId || item.id;
    if (!id || completed.has(id)) return;
    completed.add(id);
    state.activeRenderClipIds.delete(id);
    const clip = getClipById(id);
    if (!clip) return;
    // Both live events and the final job snapshot refer to the original trim and settings.
    const key = renderKeys.get(id);
    if (key === renderKey(clip) && (failed || item.outputPath)) {
      clip.exportError = failed ? String(item.message || 'Ошибка экспорта') : null;
      clip.exported = failed ? null : {
        renderKey: key,
        portrait: PRESETS[state.preset]?.portrait !== false,
        outputPath: item.outputPath,
        sizeBytes: item.sizeBytes,
        durationS: item.durationS,
        renderMs: item.renderMs,
        url: item.url || `/api/output?path=${encodeURIComponent(item.outputPath)}`,
      };
      if (state.preview.clipId === id) {
        els.previewModeTabs.hidden = failed;
        if (state.preview.mode === 'exported') applyPreviewMode(clip);
      }
      saveSessionState();
    }
    refreshClipCard(id);
  }
  const clearActiveRenderCards = () => {
    const prevActive = [...state.activeRenderClipIds];
    state.activeRenderClipIds.clear();
    for (const id of prevActive) refreshClipCard(id);
  };

  bindJobLifecycle(jobId, 'export', {
    renderKeys,
    onReset: clearActiveRenderCards,
    onProgress: (data) => {
      if (data.clipId && !completed.has(data.clipId) && !state.activeRenderClipIds.has(data.clipId)) {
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
    },
    extraEvents: {
      clip_done: (data) => recordResult(data),
      clip_error: (data) => recordResult(data, true),
    },
    onDone: (raw) => {
      const data = raw.result || raw;
      if (data.draftDir) state.lastOutputDir = data.draftDir;
      else if (data.outputDir) state.lastOutputDir = data.outputDir;

      if (Array.isArray(data.exported)) for (const item of data.exported) recordResult(item);
      const failures = Array.isArray(data.failed) ? data.failed : [];
      for (const item of failures) recordResult(item, true);

      const exportedCount = Array.isArray(data.exported) ? data.exported.length : totalCount;
      const encUsed = data.encoderUsed ? ` ${data.encoderUsed}` : '';
      const timeStr = data.totalMs ? ` за ${formatRenderTime(data.totalMs)}` : '';
      const isCapCut = Boolean(data.draftDir);
      const clipCount = Number(data.clipCount) || exportedCount;
      const launch = data.capcutLaunch || null;
      const doneMsg = failures.length
        ? `Экспортировано ${exportedCount}, ошибок: ${failures.length}. ${data.capcutIncomplete
          ? 'Проект не собран. Нажмите «В CapCut» повторно, готовые клипы будут использованы.'
          : failures[0].message || ''}`
        : isCapCut
        ? data.registeredInCapCut !== false
          ? launch?.launched
            ? `Проект CapCut «${data.draftName || 'Draft'}» готов (${clipCount} клип.) — CapCut запущен, проект первый в списке.`
            : launch?.alreadyRunning
              ? `Проект CapCut «${data.draftName || 'Draft'}» готов (${clipCount} клип.). CapCut уже открыт — перезапустите его, чтобы проект появился.`
              : `Проект CapCut «${data.draftName || 'Draft'}» готов (${clipCount} клип.). Перезапустите CapCut, если он открыт.`
          : `Папка CapCut и .edl «${data.draftName || 'Draft'}» готовы. ${data.registrationWarning || 'Проект не добавлен в список CapCut.'}`
        : `Экспортировано ${exportedCount} ${pluralRu(exportedCount, 'клип', 'клипа', 'клипов')}${timeStr}${encUsed}`;

      showProgress({
        stage: failures.length ? 'error' : 'done',
        percent: 100,
        current: isCapCut ? clipCount : exportedCount + failures.length,
        total: data.total || totalCount || clipCount,
        message: doneMsg,
        status: failures.length ? 'error' : 'done',
      });

      const toastKind = failures.length && !exportedCount ? 'err'
        : failures.length || (isCapCut && (launch?.alreadyRunning || data.registeredInCapCut === false)) ? 'warn' : 'ok';
      showToast(doneMsg, toastKind, isCapCut ? 7000 : 4500);
      renderFilterBar();
      updateButtonsState();
      saveSessionState();
      clearProgressHideTimer();
      state.progressHideTimer = setTimeout(() => {
        state.progressHideTimer = null;
        if (!state.isAnalyzing && !state.isExporting && els.progressPanel.classList.contains('is-done')) {
          els.progressPanel.hidden = true;
        }
      }, 4000);
    },
    onCancelled: () => {
      renderFilterBar();
      saveSessionState();
    },
    onServerError: (data) => {
      const msg = data?.message || 'Ошибка экспорта';
      showProgress({ stage: 'error', percent: 100, message: msg, status: 'error' });
      showToast(msg, 'err', 6000);
      renderFilterBar();
    },
    onDisconnect: () => {
      renderFilterBar();
    },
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
      const keys = new Map(Array.isArray(saved.renderKeys) ? saved.renderKeys.filter(Array.isArray) : []);
      attachExportJob(saved.jobId, job.total || keys.size, keys);
    }
  } catch (err) {
    console.debug('[resumeActiveJobIfAny]', err.name);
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
        applyAnalysis(resp.result);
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
    forceAutoDetect: !manualSteamId && els.visualSearchToggle.checked,
    allowSteam,
  };
  if (manualSteamId) payload.steamId3 = manualSteamId;
  if (manualMatchId) payload.matchId = manualMatchId;
  if (forceRefetch) payload.forceRefetch = true;
  if (els.forceRecalibrateToggle.checked) payload.forceRecalibrate = true;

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
    if (err.code === 'MATCH_NOT_FOUND') {
      showMissingMatchBanner(err.message);
    } else if (/429|лимит|quota|next_request_in/i.test(err.message)) {
      showRateLimitBanner(err.message);
    } else {
      showToast(`Ошибка запуска анализа: ${err.message}`, 'err', 6000);
    }
    updateButtonsState();
  }
}

function buildThumbUrl(videoPath, vodEventS, imported = false) {
  // Match the server's cache key when restoring a session without thumbnail URLs.
  const maxTime = state.videoDurationS > 0 ? Math.max(0, state.videoDurationS - 1) : Infinity;
  const time = imported
    ? Math.max(0.5, state.videoDurationS * 0.4).toFixed(2)
    : Math.round(Math.min(maxTime, Math.max(0, Number(vodEventS || 0) + 0.4)) * 10) / 10;
  return `/api/thumb?videoPath=${encodeURIComponent(videoPath)}&t=${time}&w=480`;
}

function rebuildClipIndex() {
  const map = new Map();
  for (const c of state.clips) {
    if (c && c.id != null) map.set(c.id, c);
  }
  state.clipById = map;
}

function getClipById(clipId) {
  return state.clipById.get(clipId) || null;
}

function normalizeClip(c, m, isFullClip = false) {
  const vodEventS =
    typeof c.vodEventS === 'number'
      ? c.vodEventS
      : typeof c.vodStartS === 'number'
        ? c.vodStartS + state.prePadS
        : 0;
  const lastEvent = c.vodLastEventS ?? c.victims?.at(-1)?.vodEventS;
  const spanS = Number.isFinite(lastEvent)
    ? Math.max(0, lastEvent - vodEventS)
    : Math.max(0, (c.endGameTimeS - c.gameTimeS) || 0);
  const vodStartS = isFullClip
    ? Math.max(0, Number(c.vodStartS) || 0)
    : Math.max(0, vodEventS - state.prePadS);
  const rawEnd = isFullClip
    ? Number(c.vodEndS) || state.videoDurationS || 30
    : vodEventS + spanS + state.postPadS;
  const vodEndS = state.videoDurationS > 0 ? Math.min(state.videoDurationS, rawEnd) : rawEnd;

  return {
    ...c,
    matchId: c.matchId ?? m.matchId,
    heroName: m.heroName || `Hero #${m.heroId ?? '?'}`,
    vodEventS,
    spanS,
    vodStartS: round1(vodStartS),
    vodEndS: round1(Math.max(vodStartS + 1, vodEndS)),
    selected: c.selected !== false,
    thumbUrl: c.thumbUrl || buildThumbUrl(state.videoPath, vodEventS, isFullClip),
    exported: null,
    exportError: null,
  };
}

const demoJobs = new WeakMap();
let activeDemos = 0;

function queueDemoScores() {
  const status = $('demoStatus');
  const jobs = [];
  for (const match of state.matches) {
    const clips = state.clips.filter(c => String(c.matchId) === String(match.matchId) &&
      !isImportedClip(c) && c.victims?.length);
    const accountId = match.roster?.find(p => p.isSelected)?.accountId || state.analyzeResult?.detectedSteamId3;
    if (!clips.length || !accountId) continue;
    if (!demoJobs.has(match)) demoJobs.set(match, {match, clips, accountId, phase:'queued'});
    jobs.push(demoJobs.get(match));
  }
  status.hidden = !jobs.length;
  if (!jobs.length) return;
  renderDemoStatus(jobs);
  for (const job of jobs) {
    if (activeDemos >= 2) break;
    if (job.phase !== 'queued') continue;
    job.phase = 'running';
    activeDemos++;
    loadDemoScores(job).catch(err => {
      job.note = 'нет данных';
      console.warn('[Demo Query]', err.message);
    }).finally(() => {
      activeDemos--;
      job.phase = 'done';
      if (!state.analyzeResult?.partialJobId) queueDemoScores();
    });
  }
}

function renderDemoStatus(jobs) {
  const status = $('demoStatus');
  const finished = jobs.filter(j => j.phase === 'done');
  const updated = jobs.flatMap(j => j.clips).reduce((n,c) => n + (c.demoKills || 0), 0);
  const total = jobs.flatMap(j => j.clips).reduce((n,c) => n + c.victims.length, 0);
  status.textContent = finished.length < jobs.length
    ? 'Демо ' + finished.length + '/' + jobs.length
    : updated ? 'Демо · ' + updated + '/' + total + ' киллов' : 'Базовые оценки';
  status.title = 'Demo Query · для неподтверждённых убийств сохранены базовые оценки.\n' +
    jobs.map(j => '#' + j.match.matchId + ' · ' + (j.note || 'в обработке')).join('\n');
}

function demoTimingNote(corrections) {
  return 'синхронизация уточнена · ' + corrections.map(c =>
    formatClock(c.fromGameTimeS) + ' (' + (c.deltaS > 0 ? '+' : '') + c.deltaS + ' с)').join(', ');
}

function applyPendingDemoTiming() {
  if (state.isExporting) return;
  let processed = false;
  for (const match of state.matches) {
    const job = demoJobs.get(match);
    if (!job?.pending || job.clips.some(c => c.id === state.preview.clipId)) continue;
    const sync = job.pending;
    processed = true;
    job.pending = null;
    const changes = planDemoTiming(job.clips,match.offsetTable,sync.table,state.videoDurationS || Infinity);
    if (!changes) {
      job.note = 'таймкоды сохранены, коррекция при повторном анализе';
      continue;
    }
    for (const {clip,patch} of changes) {
      const oldKey = getPreviewKey(clip);
      state.preview.activePrefetch.get(oldKey)?.abort();
      state.preview.readyKeys.delete(oldKey);
      state.preview.snappedMarkersCache.delete(getClipMarkersKey(clip));
      Object.assign(clip,patch,{thumbUrl:buildThumbUrl(state.videoPath,patch.vodEventS)});
      refreshClipCard(clip.id);
    }
    match.offsetTable = sync.table;
    match.offsetS = sync.table[0].offsetS;
    match.demoCorrections = sync.corrections;
    job.note = demoTimingNote(sync.corrections);
    const visible = getVisibleClips();
    renderClipsGrid(visible,true);
    updateExportBar(visible);
    saveSessionState();
  }
  if (processed) renderDemoStatus(state.matches.map(m => demoJobs.get(m)).filter(Boolean));
}

async function loadDemoScores(job) {
  const {match, clips, accountId} = job;
  const groups = clips.map(c => ({id:c.id, victims:c.victims.map(({gameTimeS,accountId}) => ({gameTimeS,accountId}))}));
  const data = await apiFetch('/api/demo', {
    method:'POST', headers:{'Content-Type':'application/json','X-Clipper-Demo':'score'},
    body:JSON.stringify({matchId:match.matchId, accountId, groups,
      offsetTable:match.offsetTable, clockReadings:match.clockReadings}),
  });
  if (!state.matches.includes(match)) return;
  job.note = data.clips.length ? (data.cached ? 'из кэша' : 'готово') : 'нет подтверждения';
  if (match.demoCorrections?.length) job.note += ' · ' + demoTimingNote(match.demoCorrections);
  else if (data.sync?.anchored) job.note += ' · сверено участков ' + data.sync.checked;
  else if (data.sync) job.note += ' · недостаточно показаний таймера';
  if (!match.demoCorrections?.length && data.sync?.corrections.length) {
    job.pending = data.sync;
    job.note = 'коррекция после закрытия предпросмотра или окончания экспорта';
    applyPendingDemoTiming();
  }
  const changed = new Set();
  for (const {id,score,tags,scoreReasons,demoKills} of data.clips) {
    const clip = getClipById(id);
    if (!clips.includes(clip)) continue;
    Object.assign(clip,{score,tags,scoreReasons,demoKills});
    changed.add(id);
  }
  if (!changed.size) return;
  const visible = getVisibleClips();
  renderClipsGrid(visible, true, changed);
  updateExportBar(visible);
  const playing = getClipById(state.preview.clipId);
  if (playing && !els.previewModal.hidden) syncPreviewHeaderState(playing);
  saveSessionState();
}

function applyAnalysis(result, jobId = null, matchIndex = null) {
  const partial = matchIndex !== null;
  const continuing = jobId && state.analyzeResult?.partialJobId === jobId;
  const matches = Array.isArray(result.matches) ? result.matches : [];
  // SSE replays completed matches on reconnect. Keep local trims and choices.
  if (partial && continuing && state.matches.some(m => m.matchId === matches[0].matchId)) return;
  if (!continuing) {
    $('demoStatus').hidden = true;
    disconnectWaiting(state.analyzeResult?.waitingId !== result.waitingId);
    resetPreviewSession();
    state.lastMergeGapS = state.mergeGapS;
    state.activeMatchId = 'all';
    resetFiltersState();
    state.lastSelectedAnchorId = null;
    state.lastSelectionSnapshot = null;
  }
  state.analyzeResult = { ...result, matches: [], partialJobId: partial ? jobId : null };
  state.videoDurationS = Number(result.durationS) || 0;
  if (!continuing && result.videoPath) {
    state.videoPath = result.videoPath;
    if (result.sourceType === 'twitch_clip') {
      const clipUrl = result.twitchMeta?.canonicalUrl || els.videoPathInput.value.trim();
      if (isTwitchClipUrl(clipUrl)) {
        state.displaySource = clipUrl;
        els.videoPathInput.value = clipUrl;
      }
    } else {
      state.displaySource = '';
      els.videoPathInput.value = result.videoPath;
    }
  }
  updateTwitchBadge();
  syncSourceModeUI();

  const flatClips = partial && continuing ? state.clips : [];
  const slimMatches = partial && continuing ? state.matches : [];
  for (const m of matches) {
    const mClips = Array.isArray(m.clips) ? m.clips : [];
    for (const c of mClips) {
      const isFullClip = isClipMode() || isImportedClip(c);
      flatClips.push((continuing && getClipById(c.id)) || normalizeClip(c, m, isFullClip));
    }
    // Drop nested clips copy from RAM once flattened into state.clips
    slimMatches.push({ ...m, clips: [], ...(partial ? { matchIndex } : {}) });
  }

  if (partial) slimMatches.sort((a, b) => a.matchIndex - b.matchIndex);
  state.matches = slimMatches;
  state.analyzeResult.matches = slimMatches;
  state.clips = flatClips;
  rebuildClipIndex();

  if (!partial) {
    if (result.warning) {
      showApiBanner({
        kind: 'warn',
        title: 'Предупреждение',
        message: result.warning,
        showMatchHint: false,
      });
    } else {
      hideApiBanner();
    }
  }

  renderVodMeta(result);
  renderMatchTabs();
  const visible = getVisibleClips();
  renderClipsGrid(visible, continuing);
  updateExportBar(visible);
  const playing = getClipById(state.preview.clipId);
  if (playing && !els.previewModal.hidden) syncPreviewHeaderState(playing);
  saveSessionState({ immediate: Boolean(result.waitingId) });
  if (partial) return;
  connectWaiting();
  queueDemoScores();

  const totalClips = flatClips.length;
  if (totalClips > 0) {
    els.progressPanel.hidden = true;
    schedulePreviewWarmup(isTwitchUrl(state.videoPath) ? 3 : 2);
  } else {
    els.progressPanel.hidden = true;
    if (!result.waitingId) showToast('Киллы для выбранного окна VOD не найдены', 'warn');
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
}

function renderVodMeta(r) {
  if (!r) {
    els.vodMetaStrip.hidden = true;
    return;
  }
  const rows = [];

  if (r.sourceType === 'twitch' || r.sourceType === 'twitch_clip') {
    const ch = r.twitchMeta?.channelName
      ? `<strong class="meta-channel">${escapeHtml(r.twitchMeta.channelName)}</strong>`
      : '';
    const rawQ = String(r.twitchMeta?.qualityLabel || '').replace(/\s*\([^)]*\)\s*/g, '').trim();
    const q = rawQ ? `<span class="meta-dim meta-qual mono">${escapeHtml(rawQ)}</span>` : '';
    if (ch || q) {
      rows.push(`<div class="meta-row-top">${ch}${q}</div>`);
    }
    if (r.twitchMeta?.title) {
      rows.push(`<div class="meta-title-line" title="${escapeHtml(r.twitchMeta.title)}">${escapeHtml(r.twitchMeta.title)}</div>`);
    }
  }

  const tech = [];
  if (r.width && r.height) tech.push(`${r.width}×${r.height}`);
  if (r.fps) tech.push(`${Math.round(r.fps)} FPS`);
  if (r.durationS) tech.push(formatClock(r.durationS));
  if (tech.length) {
    rows.push(`<div class="meta-tech-line mono">${tech.join(' / ')}</div>`);
  }

  const hasRoster = state.matches.some((m) => Array.isArray(m.roster) && m.roster.length > 0);
  if (r.sourceType !== 'twitch_clip' && (r.detectedSteamId3 || r.detectedName)) {
    const idPart = r.detectedSteamId3 ? ` (${escapeHtml(r.detectedSteamId3)})` : '';
    const playerText = r.detectedName
      ? `${escapeHtml(r.detectedName)}${idPart}`
      : escapeHtml(r.detectedSteamId3);
    const methodLbl = r.detectionMethod ? DETECTION_LABELS[r.detectionMethod] || r.detectionMethod : '';
    const badgeHtml = methodLbl ? `<span class="meta-method-pill">${escapeHtml(methodLbl)}</span>` : '';
    if (hasRoster) {
      rows.push(
        `<div class="meta-player-row"><button type="button" class="meta-player-btn" id="switchPlayerBtn" title="Нажмите, чтобы сменить игрока из состава матча (без запросов к API)"><span class="meta-player-text">${escapeHtml(r.detectedName || r.detectedSteamId3)}${r.detectedName && r.detectedSteamId3 ? ` <span class="meta-dim mono">${escapeHtml(r.detectedSteamId3)}</span>` : ''}</span><span aria-hidden="true">▾</span></button>${badgeHtml}</div>`,
      );
    } else {
      rows.push(`<div class="meta-player-row"><span class="meta-item"><strong>${playerText}</strong></span>${badgeHtml}</div>`);
    }
  } else if (r.detectionMethod) {
    const methodLbl = DETECTION_LABELS[r.detectionMethod] || r.detectionMethod;
    rows.push(`<div class="meta-player-row"><span class="meta-method-pill">${escapeHtml(methodLbl)}</span></div>`);
  }

  els.vodMetaStrip.innerHTML = rows.join('');
  els.vodMetaStrip.hidden = rows.length === 0;
}

// Match Tabs
const matchSources = new Map([
  ['local', ['Кэш', 'Локальный кэш']],
  ['api', ['API', 'Deadlock API']],
  ['salts', ['Соли', 'Файл матча по соли']],
  ['clickhouse', ['ClickHouse', 'ClickHouse']],
]);
const saltLabels = new Map([
  ['available', 'Соли доступны'],
  ['missing', 'Соли не найдены'],
  ['unknown', 'Наличие солей не подтверждено'],
]);

function matchSourceInfo(match) {
  const [label, source] = matchSources.get(match.metadataSource) || [];
  const details = [source, saltLabels.get(match.saltStatus)].filter(Boolean).join(' · ');
  return { label, details };
}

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
    const { label, details } = matchSourceInfo(m);

    html += `
      <button type="button" class="match-tab ${isActive ? 'is-active' : ''}" data-match="${escapeHtml(idStr)}" role="tab" aria-selected="${isActive}" ${details ? `title="${details}" aria-description="${details}"` : ''}>
        <span class="match-tab-title">${escapeHtml(hero)}</span>
        <span class="match-tab-kda">${kda}</span>
        <span class="match-tab-id">#${escapeHtml(idStr)}</span>
        ${label ? `<span class="match-tab-source">${label}</span>` : ''}
        <span class="match-tab-count">${count}</span>
      </button>
    `;
  }

  els.matchTabs.innerHTML = html;
}

const PENALTY_TAGS = new Set(['Размен', 'Затяжной', 'После смерти']);
const BONUS_TAGS = new Set(['Мид-босс', 'Мид-босс ±35 с', 'Способность', 'Ваншот', 'Бёрст', 'Мили', 'Хедшот', 'Дальний']);

function getClipScore(clip) {
  if (!clip || isImportedClip(clip)) return NaN;
  const raw = clip.score;
  if (raw === null || raw === undefined || raw === '') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function getScoreTierClass(score) {
  if (score >= 50) return 'is-top';
  if (score >= 36) return 'is-good';
  if (score >= 22) return 'is-mid';
  return 'is-low';
}

function getScoreTierLabel(score) {
  if (score >= 50) return 'Топ';
  if (score >= 36) return 'Хороший';
  if (score >= 22) return 'Средний';
  return 'Слабый';
}

function getClipTagClass(tag) {
  if (PENALTY_TAGS.has(tag)) return 'clip-tag is-penalty';
  if (BONUS_TAGS.has(tag)) return 'clip-tag is-bonus';
  return 'clip-tag';
}

function formatScoreTooltip(clip) {
  const s = getClipScore(clip);
  const header = Number.isFinite(s)
    ? `Оценка: ${Math.round(s)}/100 (${getScoreTierLabel(s)})`
    : '';
  if (Array.isArray(clip.scoreReasons) && clip.scoreReasons.length > 0) {
    const lines = clip.scoreReasons.map(
      (r) => `${r.label}: ${r.pts >= 0 ? '+' : ''}${r.pts}`,
    );
    if (clip.demoKills) lines.push('Demo Query · подтверждено ' + clip.demoKills + '/' + clip.killCount);
    return header ? `${header}\n${lines.join('\n')}` : lines.join('\n');
  }
  return header;
}

function compareClipsByScore(a, b) {
  const sa = getClipScore(a);
  const sb = getClipScore(b);
  const fa = Number.isFinite(sa) ? sa : -1;
  const fb = Number.isFinite(sb) ? sb : -1;
  if (fb !== fa) return fb - fa;
  const ka = Number(a.killCount) || 1;
  const kb = Number(b.killCount) || 1;
  if (kb !== ka) return kb - ka;
  return (Number(a.vodEventS ?? a.vodStartS) || 0) - (Number(b.vodEventS ?? b.vodStartS) || 0);
}

function hasAnyMissingScores(clips) {
  if (isClipMode() || !Array.isArray(clips) || clips.length === 0) return false;
  return clips.some((c) => !isImportedClip(c) && !Number.isFinite(getClipScore(c)));
}

function resetFiltersState() {
  state.scoreFilter = 'all';
  state.onlyMulti = false;
  state.hideTrades = false;
  state.onlySelected = false;
}

function hasActiveFilters() {
  return state.scoreFilter !== 'all' || state.onlyMulti || state.hideTrades || state.onlySelected;
}

function isTradeClip(c) {
  // The card only keeps three tags. Demo bonuses can push a trade out of that list.
  return Boolean(c.tags?.includes('Размен') || c.scoreReasons?.some(r => r.label === 'Размен'));
}

function isMultiClip(c) {
  return (Number(c.killCount) || 1) >= 2;
}

function clipMatchesScore(c, scoreFilter) {
  if (!scoreFilter || scoreFilter === 'all') return true;
  const s = getClipScore(c);
  if (!Number.isFinite(s)) return false;
  if (scoreFilter === 'top') return s >= 50;
  if (scoreFilter === 'good') return s >= 36;
  return true;
}

function getMatchClips() {
  return state.activeMatchId === 'all'
    ? state.clips
    : state.clips.filter((c) => String(c.matchId) === state.activeMatchId);
}

function getVisibleClips({ sorted = true } = {}) {
  const matchClips = getMatchClips();
  const base = isClipMode()
    ? matchClips.slice()
    : matchClips.filter(
        (c) =>
          clipMatchesScore(c, state.scoreFilter) &&
          (!state.onlyMulti || isMultiClip(c)) &&
          (!state.hideTrades || !isTradeClip(c)) &&
          (!state.onlySelected || Boolean(c.selected)),
      );
  if (!sorted) return base;
  if (state.sortMode === 'score' && !isClipMode()) {
    base.sort(compareClipsByScore);
  } else {
    base.sort((a, b) => (Number(a.vodEventS ?? a.vodStartS) || 0) - (Number(b.vodEventS ?? b.vodStartS) || 0));
  }
  return base;
}

function renderFilterBar() {
  const errorCount = state.clips.reduce((n, c) => n + (c.exportError ? 1 : 0), 0);
  els.retryErrorsBtn.hidden = errorCount === 0;
  if (errorCount) els.retryErrorsBtn.textContent = `Повторить ошибки (${errorCount})`;
  if (!els.clipsFilterBar) return;
  const show = state.clips.length > 0 && !isClipMode();
  els.clipsFilterBar.hidden = !show;
  if (!show) return;

  const matchClips = getMatchClips();
  const scoreCounts = { all: 0, good: 0, top: 0 };
  let multiCount = 0;
  let tradeCount = 0;
  let selectedCount = 0;

  for (const c of matchClips) {
    const tr = isTradeClip(c);
    const mu = isMultiClip(c);
    const se = Boolean(c.selected);
    const scOk = clipMatchesScore(c, state.scoreFilter);
    if (tr) tradeCount++;

    // Score segment counts reflect active toggles (multi / no-trade / selected)
    if ((!state.onlyMulti || mu) && (!state.hideTrades || !tr) && (!state.onlySelected || se)) {
      scoreCounts.all++;
      if (clipMatchesScore(c, 'good')) scoreCounts.good++;
      if (clipMatchesScore(c, 'top')) scoreCounts.top++;
    }
    // Toggle counts reflect current score filter + the other active toggles
    if (scOk && (!state.hideTrades || !tr) && (!state.onlySelected || se) && mu) {
      multiCount++;
    }
    if (scOk && (!state.onlyMulti || mu) && (!state.hideTrades || !tr) && se) {
      selectedCount++;
    }
  }

  els.filterChips.querySelectorAll('.seg-btn').forEach((btn) => {
    const f = btn.dataset.filter;
    const active = f === state.scoreFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
    const badge = btn.querySelector('.filter-count');
    if (badge && Object.prototype.hasOwnProperty.call(scoreCounts, f)) {
      badge.textContent = String(scoreCounts[f]);
    }
  });

  if (els.onlyMultiToggle) {
    els.onlyMultiToggle.classList.toggle('is-active', state.onlyMulti);
    els.onlyMultiToggle.setAttribute('aria-pressed', String(state.onlyMulti));
  }
  if (els.onlyMultiCount) {
    els.onlyMultiCount.textContent = String(multiCount);
  }

  if (els.hideTradesToggle) {
    els.hideTradesToggle.classList.toggle('is-active', state.hideTrades);
    els.hideTradesToggle.setAttribute('aria-pressed', String(state.hideTrades));
    els.hideTradesToggle.title =
      tradeCount > 0
        ? `Скрыть клипы с тегом Размен (${tradeCount})`
        : 'Скрыть клипы с тегом Размен';
  }

  if (els.onlySelectedToggle) {
    els.onlySelectedToggle.classList.toggle('is-active', state.onlySelected);
    els.onlySelectedToggle.setAttribute('aria-pressed', String(state.onlySelected));
  }
  if (els.onlySelectedCount) {
    els.onlySelectedCount.textContent = String(selectedCount);
  }

}

// Clips Grid rendering
function renderFilteredClips() {
  const visible = getVisibleClips();
  renderClipsGrid(visible);
  updateExportBar(visible);
}

// Native lazy loading may request several screens of expensive Twitch frames.
// Observe after layout so content-visibility can skip distant cards.
const pendingThumbs = new Set();
const thumbObserver = new IntersectionObserver(entries => {
  for (const { target: img, isIntersecting } of entries) {
    if (!img.isConnected) continue;
    if (isIntersecting) {
      pendingThumbs.add(img);
      if (!img.hasAttribute('src')) img.src = img.dataset.thumbSrc;
    } else {
      pendingThumbs.delete(img);
      if (!img.complete) img.removeAttribute('src');
    }
  }
}, { rootMargin: '0px 0px -' + $('exportBar').offsetHeight + 'px 0px' });

function observeGridThumbs() {
  thumbObserver.disconnect();
  for (const img of pendingThumbs) {
    if (!img.isConnected && !img.complete) img.removeAttribute('src');
  }
  pendingThumbs.clear();
  for (const img of els.clipsGrid.querySelectorAll('.clip-thumb-img')) {
    if (!img.complete || !img.hasAttribute('src')) thumbObserver.observe(img);
  }
}

function loadingGridThumbs() {
  return [...pendingThumbs].filter(img => img.isConnected && !img.complete);
}

function renderClipsGrid(precomputedVisible = null, reuseCards = false, changedScores = null) {
  const visible = Array.isArray(precomputedVisible) ? precomputedVisible : getVisibleClips();
  if (!visible.length) {
    els.clipsGrid.replaceChildren();
    observeGridThumbs();
  }

  if (state.clips.length === 0) {
    els.clipsGrid.hidden = true;
    els.emptyState.hidden = false;
    els.emptyTitle.textContent = 'Клипы ещё не найдены';
    els.emptyDesc.textContent =
      'Выберите запись стрима выше, при необходимости укажите Steam ID3 или Match ID, и нажмите «Найти киллы».';
    if (state.analyzeResult?.waitingId) {
      els.emptyTitle.textContent = 'Ждём данные об убийствах';
      els.emptyDesc.textContent = 'Клипы появятся автоматически, когда данные матча станут доступны.';
    }
    if (els.emptyResetFilterBtn) els.emptyResetFilterBtn.hidden = true;
    return;
  }

  if (visible.length === 0) {
    els.clipsGrid.hidden = true;
    els.emptyState.hidden = false;
    const hasFilter = hasActiveFilters() && !isClipMode();
    if (hasFilter) {
      els.emptyTitle.textContent = 'По этому фильтру клипов нет';
      els.emptyDesc.textContent = 'Измените комбинацию фильтров или сбросьте их на «Все».';
    } else {
      els.emptyTitle.textContent = 'В этом матче нет клипов';
      els.emptyDesc.textContent = 'Выберите другую вкладку или «Все матчи».';
    }
    if (els.emptyResetFilterBtn) els.emptyResetFilterBtn.hidden = !hasFilter;
    return;
  }

  if (els.emptyResetFilterBtn) els.emptyResetFilterBtn.hidden = true;

  els.emptyState.hidden = true;
  els.clipsGrid.hidden = false;

  const showMatchInfo = state.activeMatchId === 'all';
  if (reuseCards) {
    // Insert new cards in sort order without disturbing focused controls or reloading thumbnails.
    const grid = els.clipsGrid;
    const cards = new Map(Array.from(grid.children, el => [el.dataset.clipId, el]));
    const template = document.createElement('template');
    visible.forEach((clip, index) => {
      let card = cards.get(clip.id);
      if (!card) {
        template.innerHTML = buildClipCardHtml(clip, showMatchInfo, index);
        card = template.content.firstElementChild;
      } else {
        cards.delete(clip.id);
        card.dataset.index = index;
        if (changedScores?.has(clip.id)) {
          template.innerHTML = buildClipCardHtml(clip, showMatchInfo, index);
          const fresh = template.content.firstElementChild;
          for (const name of ['is-tier-top','is-tier-good']) card.classList.toggle(name, fresh.classList.contains(name));
          for (const row of ['.clip-meta-row','.clip-sub-row']) card.querySelector(row).replaceWith(fresh.querySelector(row));
        }
      }
      if (grid.children[index] !== card) grid.insertBefore(card, grid.children[index] || null);
    });
    for (const card of cards.values()) card.remove();
  } else {
    els.clipsGrid.innerHTML = visible.map((c, idx) => buildClipCardHtml(c, showMatchInfo, idx)).join('');
  }
  observeGridThumbs();
}

function buildClipCardHtml(c, showMatchInfo, index = 99) {
  const dur = Math.max(0.1, c.vodEndS - c.vodStartS);
  const multiClass = getMultiClass(c.killCount, c.multiLabel);
  const multiText = getMultiBadgeText(c);
  const isRendering = state.activeRenderClipIds.has(c.id);
  const isExported = hasCurrentRender(c);

  const classes = ['clip-card'];
  if (c.selected) classes.push('is-selected');
  else classes.push('is-unselected');
  if (isRendering) classes.push('is-rendering');
  if (isExported) classes.push('is-exported');

  let statusBadgeHtml = '';
  if (isExported) {
    const rt = c.exported.renderMs ? ` (${formatRenderTime(c.exported.renderMs)})` : '';
    statusBadgeHtml = `<button type="button" class="badge-done-inline" data-action="preview-exported" data-clip-id="${escapeHtml(c.id)}" title="Воспроизвести готовый клип${rt}">✓ Готово</button>`;
  } else if (c.exportError) {
    statusBadgeHtml = `<span class="badge-err" title="${escapeHtml(c.exportError)}">Ошибка</span>`;
  }

  const isClipItem = isImportedClip(c);
  const scoreVal = getClipScore(c);
  const hasScore = !isClipItem && Number.isFinite(scoreVal);
  const tierClass = hasScore ? getScoreTierClass(scoreVal) : '';
  const hasTradeTag = isTradeClip(c);
  if (hasScore) {
    if (tierClass === 'is-top') classes.push('is-tier-top');
    else if (tierClass === 'is-good') classes.push('is-tier-good');
  }

  const metaLeft = isClipItem
    ? `<strong>${escapeHtml(c.heroName || 'Twitch Clip')}</strong>`
    : showMatchInfo
      ? `<strong>${escapeHtml(c.heroName)}</strong> <span class="meta-dim mono">#${escapeHtml(c.matchId)}</span>`
      : `<strong>#${escapeHtml(c.matchId)}</strong>`;

  const scoreNumHtml = hasScore
    ? `<span class="score-num ${tierClass}${hasTradeTag ? ' is-trade' : ''}" title="${escapeHtml(formatScoreTooltip(c))}">${Math.round(scoreVal)}</span>`
    : '';
  const visibleTags = !isClipItem && Array.isArray(c.tags) ? c.tags.filter(Boolean).slice(0, 2) : [];
  const tagsHtml = visibleTags.map((t) => `<span class="${getClipTagClass(t)}">${escapeHtml(t)}</span>`).join('');
  const clockStr = escapeHtml(c.gameClock || formatClock(c.gameTimeS || 0));

  return `
    <article class="${classes.join(' ')}" data-clip-id="${escapeHtml(c.id)}" data-index="${index}">
      <div class="clip-thumb-wrap" data-action="preview" data-clip-id="${escapeHtml(c.id)}">
        <img
          class="clip-thumb-img"
          data-thumb-src="${escapeHtml(c.thumbUrl)}"
          alt="Килл ${clockStr}"
          decoding="async"
        />
        <div class="clip-thumb-fallback" hidden>${clockStr || 'Превью'}</div>
        <div class="clip-scrim-bottom"></div>

        <label class="clip-check-label" data-stop-preview="1" title="Shift+клик — выделить диапазон">
          <input type="checkbox" class="clip-checkbox" data-action="toggle-select" data-clip-id="${escapeHtml(c.id)}" ${c.selected ? 'checked' : ''} title="Shift+клик — выделить диапазон" aria-label="Включить клип ${clockStr}" />
        </label>

        <span class="badge-duration">${formatDurationShort(dur)}</span>

        ${
          isRendering
            ? `<div class="clip-render-overlay"><span class="spinner"></span><span>Рендер…</span></div>`
            : ''
        }
      </div>

      <div class="clip-body">
        <div class="clip-meta-row">
          <span class="clip-meta-left">${metaLeft}</span>
          ${scoreNumHtml}
        </div>

        <div class="clip-sub-row">
          <span class="badge-multi-inline ${multiClass}">${escapeHtml(multiText)}</span>
          <span class="clip-clock-inline">${clockStr}</span>
          ${statusBadgeHtml}
          ${tagsHtml}
        </div>

        <div class="clip-trim-row">
          <div class="trim-inline">
            <span class="trim-inline-label">Старт</span>
            <button type="button" class="btn btn-nudge" data-action="trim" data-clip-id="${escapeHtml(c.id)}" data-field="start" data-delta="-1" title="Начать на 1 сек раньше">−</button>
            <span class="trim-inline-val">${formatClock(c.vodStartS)}</span>
            <button type="button" class="btn btn-nudge" data-action="trim" data-clip-id="${escapeHtml(c.id)}" data-field="start" data-delta="1" title="Начать на 1 сек позже">+</button>
          </div>
          <span class="trim-inline-sep" aria-hidden="true"></span>
          <div class="trim-inline">
            <span class="trim-inline-label">Конец</span>
            <button type="button" class="btn btn-nudge" data-action="trim" data-clip-id="${escapeHtml(c.id)}" data-field="end" data-delta="-1" title="Закончить на 1 сек раньше">−</button>
            <span class="trim-inline-val">${formatClock(c.vodEndS)}</span>
            <button type="button" class="btn btn-nudge" data-action="trim" data-clip-id="${escapeHtml(c.id)}" data-field="end" data-delta="1" title="Закончить на 1 сек позже">+</button>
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
            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
              <path d="M8 5v14l11-7z" />
            </svg>
            <span>Предпросмотр</span>
            <span class="preview-ready-dot" aria-hidden="true"></span>
          </button>
          ${
            isExported
              ? `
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
function refreshClipCard(clipId, card = null) {
  const clip = getClipById(clipId);
  if (!clip) return;
  const existing = card || els.clipsGrid.querySelector(`[data-clip-id="${CSS.escape(clipId)}"].clip-card`);
  if (!existing) return;
  const temp = document.createElement('div');
  temp.innerHTML = buildClipCardHtml(clip, state.activeMatchId === 'all', Number(existing.dataset.index ?? 99)).trim();
  const oldImg = existing.querySelector('.clip-thumb-img');
  const newImg = temp.querySelector('.clip-thumb-img');
  if (oldImg.dataset.thumbSrc === newImg.dataset.thumbSrc && !oldImg.style.display) {
    newImg.replaceWith(oldImg);
  } else {
    thumbObserver.unobserve(oldImg);
    pendingThumbs.delete(oldImg);
    if (!oldImg.complete) oldImg.removeAttribute('src');
    thumbObserver.observe(newImg);
  }
  existing.replaceWith(temp.firstElementChild);
}

// Timings & Trim
function trimClip(clipId, field, delta) {
  const clip = getClipById(clipId);
  if (!clip) return;

  const oldKey = getPreviewKey(clip);
  state.preview.snappedMarkersCache.delete(getClipMarkersKey(clip));
  if (field === 'start') {
    const next = Math.max(0, Math.min(clip.vodEndS - 1, clip.vodStartS + delta));
    clip.vodStartS = round1(next);
  } else {
    const maxEnd = state.videoDurationS > 0 ? state.videoDurationS : Infinity;
    const next = Math.max(clip.vodStartS + 1, Math.min(maxEnd, clip.vodEndS + delta));
    clip.vodEndS = round1(next);
  }
  if (oldKey !== getPreviewKey(clip)) {
    clip.exported = null;
    clip.manuallyTrimmed = true;
  }
  state.preview.activePrefetch.get(oldKey)?.abort();
  state.preview.readyKeys.delete(oldKey);

  refreshClipCard(clipId);
  updateExportBar();
  saveSessionState();

  if (state.preview.clipId === clipId && !els.previewModal.hidden) {
    els.previewModeTabs.hidden = !hasCurrentRender(clip);
    if (!hasCurrentRender(clip) && state.preview.mode === 'exported') {
      state.preview.mode = 'source';
      applyPreviewMode(clip);
      return;
    }
    cancelMarkerRefinement();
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
    if (isImportedClip(c)) continue;
    const previousKey = getPreviewKey(c);
    const anchor = typeof c.vodEventS === 'number' ? c.vodEventS : c.vodStartS;
    const span = typeof c.spanS === 'number' ? c.spanS : 0;
    const nextStart = Math.max(0, anchor - state.prePadS);
    const rawEnd = anchor + span + state.postPadS;
    const nextEnd = state.videoDurationS > 0 ? Math.min(state.videoDurationS, rawEnd) : rawEnd;
    c.vodStartS = round1(nextStart);
    c.manuallyTrimmed = false;
    c.vodEndS = round1(Math.max(nextStart + 1, nextEnd));
    if (previousKey !== getPreviewKey(c)) c.exported = null;
  }

  resetPreviewSession();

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
function renderKey(clip) {
  return JSON.stringify([state.videoPath, clip.vodStartS, clip.vodEndS, state.preset,
    state.encoder, state.quality, state.fps, state.volume]);
}

function hasCurrentRender(clip) {
  return Boolean(clip?.exported?.outputPath && clip.exported.renderKey === renderKey(clip));
}

async function launchExportJob({ endpoint, buildPayload, startMessage, errorToastPrefix, emptyToast, targetClips }) {
  if (state.isExporting || state.isAnalyzing) return;

  const selected = Array.isArray(targetClips)
    ? targetClips
    : getVisibleClips().filter((c) => c.selected);
  if (selected.length === 0) {
    showToast(emptyToast || 'Выберите хотя бы один клип для экспорта', 'warn');
    return;
  }

  state.outputDir = els.outputDirInput.value.trim();
  saveLocalPrefs();

  const renderKeys = new Map(selected.map((c) => [c.id, renderKey(c)]));
  const payload = buildPayload(selected);
  if (state.outputDir) payload.outputDir = state.outputDir;

  closeEventSource();
  state.isExporting = true;
  state.activeRenderClipIds.clear();
  // Keep failed clips retryable until a successful result arrives, even if the request fails.
  renderFilterBar();
  updateButtonsState();

  showProgress({
    stage: 'export',
    percent: 1,
    current: 0,
    total: selected.length,
    message: startMessage(selected.length),
  });

  try {
    const { jobId } = await apiFetch(endpoint, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    attachExportJob(jobId, selected.length, renderKeys);
  } catch (err) {
    state.activeRenderClipIds.clear();
    state.isExporting = false;
    applyPendingDemoTiming();
    showProgress({
      stage: 'error',
      percent: 100,
      message: err.message,
      status: 'error',
    });
    showToast(`${errorToastPrefix}: ${err.message}`, 'err', 6000);
    renderFilterBar();
    updateButtonsState();
  }
}

function buildBaseExportPayload(selected) {
  return {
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
}

function startExport() {
  return launchExportJob({
    endpoint: '/api/export',
    buildPayload: buildBaseExportPayload,
    startMessage: (n) => `Запуск экспорта (${n} клип.)…`,
    errorToastPrefix: 'Ошибка запуска экспорта',
    emptyToast: 'Выберите хотя бы один клип для экспорта',
  });
}

function retryFailedExports() {
  const failed = state.clips.filter((c) => Boolean(c.exportError));
  return launchExportJob({
    endpoint: '/api/export',
    targetClips: failed,
    buildPayload: buildBaseExportPayload,
    startMessage: (n) => `Повтор экспорта (${n} клип.)…`,
    errorToastPrefix: 'Ошибка повторного экспорта',
    emptyToast: 'Нет клипов с ошибками экспорта',
  });
}

async function loadCapCutStatus() {
  try {
    const data = await apiFetch('/api/capcut/status');
    if (data?.available && data.draftRoot) {
      els.exportCapCutBtn.title = `Создать проект CapCut с маркерами киллов (${data.draftRoot})`;
    } else {
      els.exportCapCutBtn.title = 'CapCut не найден — создаст папку с медиа и .edl';
    }
  } catch (err) {
    console.debug('[loadCapCutStatus]', err.name);
    // Keep default tooltip quietly
  }
}

function startCapCutExport() {
  return launchExportJob({
    endpoint: '/api/export/capcut',
    buildPayload: (selected) => ({
      videoPath: state.videoPath,
      sourceWidth: state.analyzeResult?.width,
      sourceHeight: state.analyzeResult?.height,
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
        vodLastEventS: c.vodLastEventS,
        exportedPath: hasCurrentRender(c) ? c.exported.outputPath : null,
      })),
    }),
    startMessage: (n) => `Сборка проекта CapCut (${n} клип.)…`,
    errorToastPrefix: 'Ошибка экспорта в CapCut',
    emptyToast: 'Выберите хотя бы один клип для проекта CapCut',
  });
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
function updateButtonsState(selectedCount = getVisibleClips({ sorted: false }).filter((c) => c.selected).length) {
  const busy = state.isAnalyzing || state.isExporting;
  const hasClips = state.clips.length > 0;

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

  const reviewing = state.isAnalyzing && state.activeJobId && state.analyzeResult?.partialJobId === state.activeJobId;
  const selectionDisabled = !hasClips || (busy && !reviewing);
  els.selectTop5Btn.disabled = selectionDisabled;
  els.selectAllBtn.disabled = selectionDisabled;
  els.deselectAllBtn.disabled = selectionDisabled;
  const switchPlayer = $('switchPlayerBtn');
  if (switchPlayer) switchPlayer.disabled = busy;
  els.recalcTimingsBtn.disabled = !hasClips || busy;
  els.retryErrorsBtn.disabled = busy;
  els.resetSessionBtn.hidden = !hasClips && !state.analyzeResult?.waitingId;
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

let lastRenderSettings;
function updateExportBar(visible = getVisibleClips({ sorted: false })) {
  const settings = JSON.stringify([state.preset, state.encoder, state.quality, state.fps, state.volume]);
  if (lastRenderSettings !== settings) {
    lastRenderSettings = settings;
    els.clipsGrid.querySelectorAll('.clip-card').forEach((card) => {
      const clip = getClipById(card.dataset.clipId);
      if (clip?.exported && card.classList.contains('is-exported') !== hasCurrentRender(clip)) {
        refreshClipCard(clip.id, card);
      }
    });
  }
  const selected = visible.filter((c) => c.selected);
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

  renderFilterBar();
  updateButtonsState(selected.length);
}

// File Browser Modal (supports 'file' and 'dir' modes)
async function openBrowseModal(mode = 'file') {
  state.browse.mode = mode === 'dir' ? 'dir' : 'file';
  const isDir = state.browse.mode === 'dir';
  els.browseModalTitle.textContent = isDir ? 'Выбор папки вывода' : 'Выбор видеофайла';
  els.browseConfirmBtn.textContent = isDir ? 'Выбрать эту папку' : 'Выбрать';
  openModal('browseModal');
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
  openModal('rosterModal');
}

function renderRosterModal() {
  const withRoster = state.matches.filter((m) => Array.isArray(m.roster) && m.roster.length > 0);
  const match =
    withRoster.find((m) => String(m.matchId) === state.roster.matchId) || withRoster[0];
  if (!match) return;

  state.roster.matchId = String(match.matchId);
  els.rosterMatchSubtitle.textContent = [`#${match.matchId}`, match.heroName, matchSourceInfo(match).details]
    .filter(Boolean).join(' · ');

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
    offsetTable: match.offsetTable,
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
    if (!state.matches.includes(match) || state.videoPath !== payload.videoPath) return;
    const updatedMatch = data?.match || data;
    if (!updatedMatch) throw new Error('Пустой ответ сервера');

    const idx = state.matches.findIndex((m) => String(m.matchId) === String(match.matchId));
    if (idx >= 0) state.matches[idx] = {
      ...updatedMatch,
      clockReadings: match.clockReadings,
      demoCorrections: match.demoCorrections,
      metadataSource: match.metadataSource ?? updatedMatch.metadataSource,
      saltStatus: updatedMatch.saltStatus ?? match.saltStatus,
      clips: [],
    };

    // Rebuild clips for that match only
    const otherClips = state.clips.filter((c) => String(c.matchId) !== String(match.matchId));
    const newMatchClips = (Array.isArray(updatedMatch.clips) ? updatedMatch.clips : []).map((c) =>
      normalizeClip(c, updatedMatch, false),
    );

    // Preserve match order
    const byMatch = new Map();
    for (const c of [...otherClips, ...newMatchClips]) {
      const key = String(c.matchId);
      if (!byMatch.has(key)) byMatch.set(key, []);
      byMatch.get(key).push(c);
    }
    state.clips = state.matches.flatMap((m) => byMatch.get(String(m.matchId)) || []);
    rebuildClipIndex();
    state.lastSelectedAnchorId = null;
    state.lastSelectionSnapshot = null;
    resetPreviewSession();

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
    updateExportBar();
    saveSessionState();
    if (payload.linkTwitchLogin) loadAccounts();
    queueDemoScores();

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

function cancelMarkerRefinement() {
  state.preview.markerRequest?.abort();
  state.preview.markerRequest = null;
}

function resetPreviewSession() {
  if (!els.previewModal.hidden) closeModal('previewModal');
  cancelMarkerRefinement();
  cancelPreviewWarmup();
  clearTimeout(state.preview.hoverTimer);
  clearTimeout(state.preview.focusTimer);
  clearTimeout(state.preview.reloadTimer);
  state.preview.lastHoverCardId = null;
  state.preview.readyKeys.clear();
  state.preview.snappedMarkersCache.clear();
}

function cancelPreviewWarmup() {
  state.preview.warmupToken++;
  state.preview.prefetchQueue.length = 0;
  for (const request of state.preview.activePrefetch.values()) request.abort();
  state.preview.activePrefetch.clear();
}

function drainPreviewQueue() {
  const { prefetchQueue, activePrefetch, maxPrefetchConcurrency } = state.preview;
  while (prefetchQueue.length && activePrefetch.size < maxPrefetchConcurrency) {
    prefetchPreviewClip(prefetchQueue.shift());
  }
}

async function prefetchPreviewClip(clip) {
  if (!clip || !state.videoPath) return false;
  const key = getPreviewKey(clip);
  if (state.preview.readyKeys.has(key)) return true;
  const { activePrefetch, maxPrefetchConcurrency } = state.preview;
  if (activePrefetch.has(key) || activePrefetch.size >= maxPrefetchConcurrency) return false;
  const request = new AbortController();
  const { signal } = request;
  activePrefetch.set(key, request);
  const timeout = setTimeout(() => request.abort(), 60000);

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
      signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 200) {
      const data = await res.json();
      if (signal.aborted || key !== getPreviewKey(clip)) return false;
      if (data?.ok === true && data.cached === true) {
        markPreviewReady(clip, key);
        return true;
      }
    }
    return false;
  } catch (err) {
    if (signal.aborted) return false;
    console.debug('[prefetchPreviewClip]', err.name);
    return false;
  } finally {
    clearTimeout(timeout);
    if (activePrefetch.get(key) === request) {
      activePrefetch.delete(key);
      drainPreviewQueue();
    }
  }
}

async function schedulePreviewWarmup(count = 2) {
  if (state.isAnalyzing || state.isExporting || !state.videoPath) return;
  const token = ++state.preview.warmupToken;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await Promise.allSettled(loadingGridThumbs().map(img => img.decode()));
  const targets = getVisibleClips().slice(0, count);
  for (const clip of targets) {
    if (token !== state.preview.warmupToken || state.isAnalyzing || state.isExporting || loadingGridThumbs().length) return;
    await prefetchPreviewClip(clip);
  }
}

function prefetchAdjacentClips(clipId) {
  const visible = getVisibleClips();
  const idx = visible.findIndex((c) => c.id === clipId);
  if (idx < 0) return;
  // Keep only the latest neighbours when the user holds an arrow key.
  state.preview.prefetchQueue = [visible[idx + 1], visible[idx - 1]].filter(Boolean);
  drainPreviewQueue();
}

function syncPreviewHeaderState(clip) {
  els.previewSubtitle.textContent = [`#${clip.matchId} ${clip.heroName || ''}`.trim(),
    clip.tags?.includes('После смерти') && 'После смерти'].filter(Boolean).join(' · ');
  const score = getClipScore(clip);
  els.previewScoreBadge.hidden = !Number.isFinite(score);
  if (Number.isFinite(score)) {
    els.previewScoreBadge.textContent = String(Math.round(score));
    els.previewScoreBadge.className = `score-num preview-score-num ${getScoreTierClass(score)}${isTradeClip(clip) ? ' is-trade' : ''}`;
    els.previewScoreBadge.title = formatScoreTooltip(clip);
  }
  const visible = getVisibleClips();
  const idx = visible.findIndex((c) => c.id === clip.id);
  if (idx >= 0 && visible.length > 0) {
    els.previewCounter.textContent = `${idx + 1} / ${visible.length}`;
    if (els.previewNavPill) els.previewNavPill.hidden = false;
    if (els.previewPrevBtn) els.previewPrevBtn.disabled = visible.length <= 1;
    if (els.previewNextBtn) els.previewNextBtn.disabled = visible.length <= 1;
  } else {
    if (els.previewNavPill) els.previewNavPill.hidden = true;
  }

  els.previewSelectToggleBtn.classList.toggle('is-selected', Boolean(clip.selected));
  els.previewSelectToggleText.textContent = clip.selected ? 'Выбран' : 'Пропущен';

  const showGuideBtn = state.preview.mode !== 'exported';
  els.previewGuideToggleBtn.hidden = !showGuideBtn;
  els.previewGuideToggleBtn.classList.toggle('is-active', Boolean(state.preview.guide916));
  els.previewGuideToggleBtn.setAttribute('aria-pressed', String(Boolean(state.preview.guide916)));
  els.previewGuideOverlay.hidden = !showGuideBtn || !state.preview.guide916;
}

function buildClipMarkerPoints(clip) {
  if (!clip || isImportedClip(clip)) return [];
  const dur = Math.max(0.1, Number(clip.vodEndS) - Number(clip.vodStartS));
  const baseStart = Number(clip.vodStartS) || 0;
  const anchorVod = typeof clip.vodEventS === 'number' ? clip.vodEventS : baseStart + dur * 0.5;
  const baseGameT = typeof clip.gameTimeS === 'number' ? clip.gameTimeS : null;
  const victims = Array.isArray(clip.victims) ? clip.victims : [];
  const isMulti = (Number(clip.killCount) || 1) >= 2;
  const points = [];

  if (victims.length > 0) {
    victims.forEach((v, idx) => {
      const vg = typeof v?.gameTimeS === 'number' ? v.gameTimeS : null;
      if (Number.isFinite(v?.vodEventS) || (vg !== null && baseGameT !== null)) {
        const rel = (Number.isFinite(v.vodEventS) ? v.vodEventS : anchorVod + vg - baseGameT) - baseStart;
        const label = `${isMulti ? `${idx + 1}/${victims.length} ` : ''}${v.heroName || formatClock(vg ?? 0)}`;
        points.push({ relS: rel, label, multi: isMulti });
      }
    });
  }
  if (points.length === 0) {
    points.push({
      relS: anchorVod - baseStart,
      label: `${getMultiBadgeText(clip)} · ${clip.gameClock || formatClock(clip.gameTimeS || 0)}`,
      multi: isMulti,
    });
  }

  return points.filter((p) => Number.isFinite(p.relS) && p.relS >= 0 && p.relS <= dur + 0.5);
}

function getClipMarkersKey(clip) {
  return `${clip.id}|${getPreviewKey(clip)}`;
}

function clipNeedsMarkerRefine(clip) {
  return clip && !isImportedClip(clip) && state.preview.mode === 'source' && state.videoPath
    && !state.preview.snappedMarkersCache.has(getClipMarkersKey(clip));
}

function renderScrubberMarkers(clip, overridePoints = null) {
  if (!els.previewScrubberMarkers) return;
  if (!clip || isImportedClip(clip)) {
    els.previewScrubberMarkers.classList.remove('is-refining');
    els.previewScrubberMarkers.innerHTML = '';
    return;
  }
  const dur = Math.max(0.1, Number(clip.vodEndS) - Number(clip.vodStartS));
  const cacheKey = getClipMarkersKey(clip);
  const hasCached = state.preview.snappedMarkersCache.has(cacheKey);
  const points =
    Array.isArray(overridePoints)
      ? overridePoints
      : hasCached
        ? state.preview.snappedMarkersCache.get(cacheKey)
        : buildClipMarkerPoints(clip);

  // Match timing predicts the clip boundaries. Confirm individual markers on the preview.
  const waitRefine = !Array.isArray(overridePoints) && !hasCached && clipNeedsMarkerRefine(clip);
  els.previewScrubberMarkers.classList.toggle('is-refining', waitRefine);

  els.previewScrubberMarkers.innerHTML = points
    .filter((p) => Number.isFinite(p.relS) && p.relS >= 0 && p.relS <= dur + 0.5)
    .map((p) => {
      const pct = Math.max(1, Math.min(99, (p.relS / dur) * 100));
      const seekT = Math.max(0, p.relS);
      const status = p.snapped ? 'По кадру' : 'Примерное время';
      const deltaTxt = p.snapped && typeof p.deltaS === 'number' && Math.abs(p.deltaS) >= 0.05
        ? ` (${p.deltaS >= 0 ? '+' : ''}${p.deltaS.toFixed(1)}с)`
        : '';
      const title = escapeHtml(`${status} · ${p.label || ''}${deltaTxt}`);
      return `<button type="button" class="scrubber-marker${p.multi ? ' is-multi' : ''}${p.snapped ? ' is-snapped' : ''}" data-seek-s="${seekT.toFixed(2)}" style="left:${pct.toFixed(2)}%" title="${title}" aria-label="${title}"></button>`;
    })
    .join('');
}

async function refinePreviewMarkers(clip) {
  if (!clipNeedsMarkerRefine(clip) || state.preview.markerRequest) return;
  const cacheKey = getClipMarkersKey(clip);
  const basePoints = buildClipMarkerPoints(clip);
  if (basePoints.length === 0) {
    els.previewScrubberMarkers?.classList.remove('is-refining');
    return;
  }

  const request = new AbortController();
  state.preview.markerRequest = request;
  const payload = {
    videoPath: state.videoPath,
    start: clip.vodStartS,
    end: clip.vodEndS,
    pad: 0,
    markers: basePoints.map((p) => ({ relS: Number(p.relS.toFixed(3)), label: p.label })),
  };
  if (state.analyzeResult?.sourceType === 'twitch' && state.analyzeResult?.twitchMeta?.vodId) {
    payload.vodId = state.analyzeResult.twitchMeta.vodId;
  }

  try {
    const res = await fetch('/api/preview/markers', {
      signal: request.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !data.ok || !data.ready || !Array.isArray(data.markers)) return;

    const merged = basePoints.map((bp, idx) => {
      const m = data.markers[idx];
      if (!m || !Number.isFinite(Number(m.relS))) return bp;
      return {
        ...bp,
        relS: Number(m.relS),
        snapped: Boolean(m.snapped),
        deltaS: typeof m.deltaS === 'number' ? m.deltaS : undefined,
      };
    });
    if (request.signal.aborted || getClipMarkersKey(clip) !== cacheKey || els.previewModal.hidden) return;
    state.preview.snappedMarkersCache.set(cacheKey, merged);
    renderScrubberMarkers(clip, merged);
  } catch (err) {
    if (!request.signal.aborted) console.debug('[refinePreviewMarkers]', err.message);
  } finally {
    if (request === state.preview.markerRequest) {
      state.preview.markerRequest = null;
      els.previewScrubberMarkers?.classList.remove('is-refining');
    }
  }
}

function syncPreviewSpeedUI() {
  if (!els.previewSpeedGroup) return;
  const cur = Number(state.preview.playbackRate) || 1;
  els.previewSpeedGroup.querySelectorAll('.preview-speed-btn').forEach((btn) => {
    const active = Math.abs(Number(btn.dataset.speed) - cur) < 0.01;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  });
}

function stepPreviewClip(delta) {
  const visible = getVisibleClips();
  if (visible.length === 0) return;
  const idx = visible.findIndex((c) => c.id === state.preview.clipId);
  if (idx < 0) return;
  const nextIdx = (idx + delta + visible.length) % visible.length;
  const nextClip = visible[nextIdx];
  const nextMode = state.preview.mode === 'exported' && hasCurrentRender(nextClip) ? 'exported' : 'source';
  openPreviewModal(nextClip.id, nextMode);
}

// Video Preview Modal
function openPreviewModal(clipId, mode = 'source') {
  const clip = getClipById(clipId);
  if (!clip) return;

  state.preview.clipId = clipId;
  state.preview.mode = mode === 'exported' && hasCurrentRender(clip) ? 'exported' : 'source';

  els.previewModalTitle.textContent = `${getMultiBadgeText(clip)} · ${clip.gameClock || formatClock(clip.gameTimeS)}`;

  els.previewModeTabs.hidden = !hasCurrentRender(clip);
  els.previewEndedOverlay.hidden = true;
  els.previewErrorOverlay.hidden = true;
  openModal('previewModal');

  // Sync player audio preferences
  els.previewVideo.volume = state.previewVolume;
  els.previewVideo.muted = state.previewMuted;
  els.previewVolumeSlider.value = String(Math.round(state.previewVolume * 100));
  syncPreviewMuteIcon();
  syncPreviewHeaderState(clip);

  applyPreviewMode(clip);
  prefetchAdjacentClips(clipId);
}

function isCurrentPreview() {
  const video = els.previewVideo;
  return !els.previewModal.hidden && state.preview.clipId != null
    && video.hasAttribute('src') && video.currentSrc === video.src;
}

function applyPreviewMode(clip) {
  cancelMarkerRefinement();
  clearTimeout(state.preview.reloadTimer);
  state.preview.draggingScrubber = false;
  const isExported = state.preview.mode === 'exported' && hasCurrentRender(clip);
  if (!isExported) state.preview.mode = 'source';
  els.previewSourceTab.classList.toggle('is-active', !isExported);
  els.previewExportedTab.classList.toggle('is-active', isExported);
  syncPreviewHeaderState(clip);

  els.previewFooterSource.hidden = isExported;
  els.previewFooterExported.hidden = !isExported;
  els.previewEndedOverlay.hidden = true;
  els.previewErrorOverlay.hidden = true;

  const video = els.previewVideo;
  video.pause();
  video.playbackRate = Number(state.preview.playbackRate) || 1;
  syncPreviewSpeedUI();
  els.previewScrubber.value = '0';

  const expectedDur = Math.max(
    0.1,
    isExported ? clip.exported?.durationS || clip.vodEndS - clip.vodStartS : clip.vodEndS - clip.vodStartS,
  );
  els.previewTimeLabel.textContent = `0.0 / ${expectedDur.toFixed(1)}с`;

  if (els.previewPosterBg) {
    if (clip.thumbUrl) {
      els.previewPosterBg.src = clip.thumbUrl;
      els.previewPosterBg.hidden = false;
    } else {
      els.previewPosterBg.hidden = true;
    }
  }
  // Reserve the frame before the browser knows the video's intrinsic size.
  const { width, height } = state.analyzeResult ?? {};
  const ratio = Number(width) / Number(height);
  els.previewStage.style.setProperty('--source-ratio', Number.isFinite(ratio) && ratio > 0 ? String(ratio) : '16 / 9');
  els.previewStage.classList.add('is-loading');
  renderScrubberMarkers(clip);

  const targetUrl = isExported
    ? clip.exported.url || `/api/output?path=${encodeURIComponent(clip.exported.outputPath)}`
    : `/api/preview?videoPath=${encodeURIComponent(state.videoPath)}&start=${encodeURIComponent(
        clip.vodStartS,
      )}&end=${encodeURIComponent(clip.vodEndS)}`;

  if (isExported) {
    const isPortrait = clip.exported.portrait ?? (PRESETS[state.preset]?.portrait !== false);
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
    updatePreviewTrimReadout(clip, 0, expectedDur);
    els.previewLoadingText.textContent = isTwitchUrl(state.videoPath)
      ? 'Подготовка фрагмента с Twitch…'
      : 'Подготовка превью…';
  }

  els.previewLoadingOverlay.hidden = false;
  state.preview.autoplayPending = true;
  video.setAttribute('data-src-url', targetUrl);
  state.preview.playingKey = isExported ? null : getPreviewKey(clip);
  // Loading the new resource also aborts the previous media request.
  video.src = targetUrl;
  video.load();
  if (!isExported) keepOpenClip();
}

function updatePreviewTrimReadout(clip, forceCur = null, forceDur = null) {
  els.previewStartVal.textContent = formatClock(clip.vodStartS);
  els.previewEndVal.textContent = formatClock(clip.vodEndS);
  const clipDur = Math.max(0.1, clip.vodEndS - clip.vodStartS);
  if (els.previewDurPill) els.previewDurPill.textContent = `${clipDur.toFixed(1)}с`;
  const segDur = forceDur !== null ? Math.max(0.1, forceDur) : Math.max(0.1, els.previewVideo.duration || clipDur);
  const cur = forceCur !== null ? forceCur : Math.max(0, Math.min(segDur, els.previewVideo.currentTime || 0));
  els.previewTimeLabel.textContent = `${cur.toFixed(1)} / ${segDur.toFixed(1)}с`;
  renderScrubberMarkers(clip);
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

function playPreview() {
  els.previewVideo.play().catch((err) => {
    // Switching clips interrupts pending play() promises.
    if (err.name !== 'AbortError') console.debug('[playPreview]', err.name);
  });
}

function replayPreviewSegment() {
  const clip = getClipById(state.preview.clipId);
  if (!clip) return;
  els.previewEndedOverlay.hidden = true;
  els.previewVideo.currentTime = 0;
  playPreview();
}

function getTopVisibleModal() {
  const ids = ['settingsModal', 'rosterModal', 'accountModal', 'previewModal', 'browseModal'];
  for (const id of ids) {
    const el = $(id);
    if (el && !el.hidden) return el;
  }
  return null;
}

function openModal(id) {
  const modal = $(id);
  if (!modal) return;
  const active = document.activeElement;
  if (active && active instanceof HTMLElement && !modal.contains(active)) {
    state.modalReturnFocus.set(id, active);
  }
  modal.hidden = false;
  state.activeModalId = id;
}

function closeModal(id) {
  const modal = $(id);
  if (!modal) return;
  modal.hidden = true;
  if (id === 'previewModal') {
    clearTimeout(state.preview.reloadTimer);
    cancelMarkerRefinement();
    state.preview.autoplayPending = false;
    els.previewVideo.pause();
    els.previewVideo.removeAttribute('src');
    els.previewVideo.load();
    state.preview.playingKey = null;
    state.preview.prefetchQueue.length = 0;
    els.previewLoadingOverlay.hidden = true;
    els.previewErrorOverlay.hidden = true;
    state.preview.clipId = null;
    queueMicrotask(applyPendingDemoTiming);
  }
  if (state.activeModalId === id) {
    const nextTop = getTopVisibleModal();
    state.activeModalId = nextTop ? nextTop.id : null;
  }
  const returnTarget = state.modalReturnFocus.get(id);
  state.modalReturnFocus.delete(id);
  if (returnTarget && returnTarget.isConnected && typeof returnTarget.focus === 'function') {
    requestAnimationFrame(() => returnTarget.focus());
  }
}

function trapModalFocus(e, modal) {
  const focusable = Array.from(
    modal.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => !el.hidden && el.offsetParent !== null);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || !modal.contains(active)) {
      e.preventDefault();
      last.focus();
    }
  } else if (active === last || !modal.contains(active)) {
    e.preventDefault();
    first.focus();
  }
}

// Helpers
function safeParseJson(str) {
  try {
    return JSON.parse(str);
  } catch (err) {
    console.debug('[safeParseJson]', err.name);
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
      openModal('accountModal');
      if (!els.modalAccountNameInput.value) els.modalAccountNameInput.focus();
      else els.modalSteamIdInput.focus();
      return;
    }
    const chip = e.target.closest('[data-account-id]');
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
  els.forceRecalibrateToggle.addEventListener('change', updateAdvancedIndicator);
  els.visualSearchToggle.addEventListener('change', updateAdvancedIndicator);

  // Friendly API banner
  els.apiBannerCloseBtn.addEventListener('click', hideApiBanner);
  els.stopWaitingBtn.addEventListener('click', stopWaiting);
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
    const clip = getClipById(state.preview.clipId);
    if (!clip) return;
    if (state.onlySelected && clip.selected && !isClipMode()) {
      const visible = getVisibleClips();
      const index = visible.indexOf(clip);
      if (index >= 0) visible.splice(index, 1);
      clip.selected = false;
      state.lastSelectedAnchorId = null;
      renderClipsGrid(visible);
      updateExportBar(visible);
      saveSessionState();
      const next = visible[index] || visible.at(-1);
      if (next) openPreviewModal(next.id, state.preview.mode);
      else closeModal('previewModal');
      return;
    }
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
    const clip = getClipById(state.preview.clipId);
    if (clip) syncPreviewHeaderState(clip);
    saveLocalPrefs();
  });

  // Match Tabs
  els.matchTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.match-tab');
    if (!tab) return;
    state.activeMatchId = tab.dataset.match || 'all';
    state.lastSelectedAnchorId = null;
    renderMatchTabs();
    renderFilteredClips();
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
    const visible = getVisibleClips();
    renderClipsGrid(visible);
    if (nextSort === 'score' && hasAnyMissingScores(visible)) {
      showToast('У части клипов нет баллов (старая сессия) — нажмите «Найти киллы»', 'warn', 5000);
    }
  });

  // Score segmented filter (Все / 36+ / 50+)
  els.filterChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const nextFilter = btn.dataset.filter || 'all';
    if (state.scoreFilter === nextFilter) return;
    state.scoreFilter = nextFilter;
    state.lastSelectedAnchorId = null;
    renderFilteredClips();
  });

  // Independent toggles: Серии 2K+, Без разменов, Выбранные
  els.onlyMultiToggle.addEventListener('click', () => {
    state.onlyMulti = !state.onlyMulti;
    state.lastSelectedAnchorId = null;
    renderFilteredClips();
  });

  els.hideTradesToggle.addEventListener('click', () => {
    state.hideTrades = !state.hideTrades;
    state.lastSelectedAnchorId = null;
    renderFilteredClips();
  });

  els.onlySelectedToggle.addEventListener('click', () => {
    state.onlySelected = !state.onlySelected;
    state.lastSelectedAnchorId = null;
    renderFilteredClips();
  });

  // Empty-state reset filters button
  els.emptyResetFilterBtn.addEventListener('click', () => {
    resetFiltersState();
    state.lastSelectedAnchorId = null;
    renderFilteredClips();
  });

  // Retry failed exports only
  els.retryErrorsBtn.addEventListener('click', () => retryFailedExports());

  // Bulk selection helpers (in-place update + Undo snapshot)
  function syncCardSelectionInPlace(isSelectedFn) {
    if (state.onlySelected) {
      renderClipsGrid();
      return;
    }
    els.clipsGrid.querySelectorAll('.clip-card').forEach((card) => {
      const checked = Boolean(isSelectedFn(card.dataset.clipId));
      card.classList.toggle('is-selected', checked);
      card.classList.toggle('is-unselected', !checked);
      const cb = card.querySelector('.clip-checkbox');
      if (cb) cb.checked = checked;
    });
  }

  function restoreSelectionSnapshot() {
    const snap = state.lastSelectionSnapshot;
    if (!snap) return;
    state.lastSelectionSnapshot = null;
    for (const c of state.clips) {
      if (snap.has(c.id)) c.selected = snap.get(c.id);
    }
    syncCardSelectionInPlace((id) => Boolean(getClipById(id)?.selected));
    updateExportBar();
    saveSessionState();
  }

  function applyBulkSelection(applyFn, toastMsg) {
    state.lastSelectionSnapshot = new Map(state.clips.map((c) => [c.id, Boolean(c.selected)]));
    const result = applyFn();
    syncCardSelectionInPlace((id) => Boolean(getClipById(id)?.selected));
    updateExportBar();
    saveSessionState();
    if (toastMsg) {
      showToast(
        typeof toastMsg === 'function' ? toastMsg(result) : toastMsg,
        'info',
        5500,
        {
          label: 'Отменить',
          onClick: restoreSelectionSnapshot,
        },
        'bulk-undo',
      );
    }
  }

  // Toolbar
  els.selectTop5Btn.addEventListener('click', () => {
    const visible = getVisibleClips();
    if (hasAnyMissingScores(visible)) {
      showToast('У части клипов нет баллов (старая сессия) — нажмите «Найти киллы»', 'warn', 5000);
    }
    applyBulkSelection(
      () => {
        const ranked = visible.slice().sort(compareClipsByScore);
        const topIds = new Set(ranked.slice(0, 5).map((c) => c.id));
        for (const c of visible) c.selected = topIds.has(c.id);
        return topIds.size;
      },
      (count) => (count >= 5 ? 'Выбраны топ-5 клипов' : `Выбраны топ-${count} клип(ов)`),
    );
  });

  els.selectAllBtn.addEventListener('click', () => {
    applyBulkSelection(() => {
      const visible = getVisibleClips();
      for (const c of visible) c.selected = true;
      return visible.length;
    }, (count) => `Выбраны все видимые (${count})`);
  });

  els.deselectAllBtn.addEventListener('click', () => {
    applyBulkSelection(() => {
      const visible = getVisibleClips();
      for (const c of visible) c.selected = false;
      return visible.length;
    }, 'Выбор снят');
  });

  els.recalcTimingsBtn.addEventListener('click', () => recalcAllTimings());
  els.resetSessionBtn.addEventListener('click', resetSessionState);

  // Clips grid delegation (supports Shift+Click range selection)
  els.clipsGrid.addEventListener('click', (e) => {
    const target = e.target;
    if (target.dataset?.action === 'toggle-select') {
      const clipId = target.dataset.clipId;
      const clip = getClipById(clipId);
      if (!clip) return;
      const nextChecked = Boolean(target.checked);

      if (e.shiftKey && state.lastSelectedAnchorId && state.lastSelectedAnchorId !== clipId) {
        const visible = getVisibleClips();
        const a = visible.findIndex((c) => c.id === state.lastSelectedAnchorId);
        const b = visible.findIndex((c) => c.id === clipId);
        if (a >= 0 && b >= 0) {
          const lo = Math.min(a, b);
          const hi = Math.max(a, b);
          for (let i = lo; i <= hi; i++) visible[i].selected = nextChecked;
          syncCardSelectionInPlace((id) => Boolean(getClipById(id)?.selected));
          state.lastSelectedAnchorId = clipId;
          updateExportBar();
          saveSessionState();
          return;
        }
      }

      clip.selected = nextChecked;
      state.lastSelectedAnchorId = clipId;
      if (state.onlySelected) {
        renderClipsGrid();
      } else {
        const card = target.closest('.clip-card');
        if (card) {
          card.classList.toggle('is-selected', clip.selected);
          card.classList.toggle('is-unselected', !clip.selected);
        }
      }
      updateExportBar();
      saveSessionState();
      return;
    }

    if (target.closest('[data-stop-preview]')) return;
    const actionEl = target.closest('[data-action]');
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

  // Hover/focus prefetch on clip cards (deduplicated per card + 150ms debounce)
  els.clipsGrid.addEventListener(
    'pointerover',
    (e) => {
      const card = e.target.closest?.('.clip-card');
      if (!card || state.isAnalyzing || state.isExporting) return;
      if (e.relatedTarget && card.contains(e.relatedTarget)) return;
      const clipId = card.dataset.clipId;
      if (clipId === state.preview.lastHoverCardId) return;
      state.preview.lastHoverCardId = clipId;
      clearTimeout(state.preview.hoverTimer);
      state.preview.hoverTimer = setTimeout(() => {
        const clip = getClipById(clipId);
        if (clip && !state.isAnalyzing && !state.isExporting && !loadingGridThumbs().length) {
          prefetchPreviewClip(clip);
        }
      }, 150);
    },
  );

  els.clipsGrid.addEventListener(
    'pointerout',
    (e) => {
      const card = e.target.closest?.('.clip-card');
      if (!card) return;
      if (e.relatedTarget && card.contains(e.relatedTarget)) return;
      if (card.dataset.clipId === state.preview.lastHoverCardId) {
        state.preview.lastHoverCardId = null;
      }
      clearTimeout(state.preview.hoverTimer);
    },
  );

  els.clipsGrid.addEventListener('focusin', (e) => {
    const card = e.target.closest?.('.clip-card');
    if (!card || state.isAnalyzing || state.isExporting) return;
    if (e.relatedTarget && card.contains(e.relatedTarget)) return;
    const clipId = card.dataset.clipId;
    clearTimeout(state.preview.focusTimer);
    state.preview.focusTimer = setTimeout(() => {
      const clip = getClipById(clipId);
      if (clip && !state.isAnalyzing && !state.isExporting && !loadingGridThumbs().length) {
        prefetchPreviewClip(clip);
      }
    }, 150);
  });

  els.clipsGrid.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || !img.classList?.contains('clip-thumb-img')) return;
    if (!img.hasAttribute('src')) return;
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
    const clip = getClipById(state.preview.clipId);
    if (!clip) return;
    state.preview.mode = 'source';
    applyPreviewMode(clip);
  });

  els.previewExportedTab.addEventListener('click', () => {
    const clip = getClipById(state.preview.clipId);
    if (!hasCurrentRender(clip)) return;
    state.preview.mode = 'exported';
    applyPreviewMode(clip);
  });

  els.previewPlayBtn.addEventListener('click', () => {
    if (els.previewVideo.paused) {
      els.previewEndedOverlay.hidden = true;
      playPreview();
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
    const clip = getClipById(state.preview.clipId);
    if (clip) applyPreviewMode(clip);
  });

  els.previewVideo.addEventListener('play', syncPreviewPlayIcon);
  els.previewVideo.addEventListener('pause', syncPreviewPlayIcon);

  els.previewVideo.addEventListener('click', () => {
    els.previewPlayBtn.click();
  });

  if (els.previewPrevBtn) {
    els.previewPrevBtn.addEventListener('click', () => stepPreviewClip(-1));
  }
  if (els.previewNextBtn) {
    els.previewNextBtn.addEventListener('click', () => stepPreviewClip(1));
  }

  if (els.previewSpeedGroup) {
    els.previewSpeedGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.preview-speed-btn');
      if (!btn) return;
      const rate = Number(btn.dataset.speed) || 1;
      state.preview.playbackRate = rate;
      els.previewVideo.playbackRate = rate;
      syncPreviewSpeedUI();
    });
  }

  if (els.previewScrubberMarkers) {
    els.previewScrubberMarkers.addEventListener('click', (e) => {
      const marker = e.target.closest('.scrubber-marker');
      if (!marker) return;
      e.stopPropagation();
      const seekS = Math.max(0, Number(marker.dataset.seekS) || 0);
      els.previewEndedOverlay.hidden = true;
      els.previewVideo.currentTime = seekS;
    });
  }

  els.previewVideo.addEventListener('canplay', () => {
    if (!isCurrentPreview() || els.previewVideo.error || els.previewVideo.readyState < 3) return;
    els.previewLoadingOverlay.hidden = true;
    els.previewErrorOverlay.hidden = true;
    els.previewStage.classList.remove('is-loading');
    els.previewVideo.playbackRate = Number(state.preview.playbackRate) || 1;
    const clip = getClipById(state.preview.clipId);
    if (clip && state.preview.autoplayPending && !els.previewModal.hidden && els.previewEndedOverlay.hidden) {
      state.preview.autoplayPending = false;
      playPreview();
    }
    if (clip && state.preview.mode !== 'exported') {
      if (state.preview.playingKey !== getPreviewKey(clip)) return;
      markPreviewReady(clip, state.preview.playingKey);
      refinePreviewMarkers(clip);
    }
  });

  els.previewVideo.addEventListener('waiting', () => {
    if (!isCurrentPreview() || els.previewVideo.readyState >= 3) return;
    if (!els.previewModal.hidden && els.previewErrorOverlay.hidden) {
      els.previewLoadingText.textContent = 'Буферизация…';
      els.previewLoadingOverlay.hidden = false;
    }
  });

  els.previewVideo.addEventListener('playing', () => {
    if (!isCurrentPreview() || els.previewVideo.paused) return;
    els.previewLoadingOverlay.hidden = true;
    els.previewStage.classList.remove('is-loading');
  });

  els.previewVideo.addEventListener('error', () => {
    if (!isCurrentPreview() || !els.previewVideo.error) return;
    if (state.preview.readyKeys.delete(state.preview.playingKey)) refreshClipCard(state.preview.clipId);
    cancelMarkerRefinement();
    els.previewStage.classList.remove('is-loading');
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
    if (!isCurrentPreview()) return;
    const clip = getClipById(state.preview.clipId);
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
    if (!isCurrentPreview() || !els.previewVideo.ended) return;
    els.previewEndedOverlay.hidden = false;
  });

  els.previewScrubber.addEventListener('input', () => {
    state.preview.draggingScrubber = true;
    const clip = getClipById(state.preview.clipId);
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
    const clip = getClipById(state.preview.clipId);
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
  $('reviewUpdate').addEventListener('click', () => {
    $('updateBanner').hidden = true;
    openSettingsModal();
  });
  $('dismissUpdate').addEventListener('click', () => { $('updateBanner').hidden = true; });
  $('checkUpdate').addEventListener('click', () => checkUpdates(true));
  $('installUpdate').addEventListener('click', installUpdate);
  els.staleCheckBtn.addEventListener('click', checkServerStaleness);
  els.cancelJobBtn.addEventListener('click', cancelActiveJob);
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

  // Global keyboard shortcuts & modal focus trap
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      const topModal = getTopVisibleModal();
      if (topModal) trapModalFocus(e, topModal);
      return;
    }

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
function keepOpenClip() {
  const current = !els.previewModal.hidden && state.preview.mode === 'source'
    ? getClipById(state.preview.clipId) : null;
  if ((!isClipMode() && !current) || !state.videoPath) return;
  apiFetch('/api/cache/keep-clip', {
    method: 'POST', body: JSON.stringify({
      videoPath: state.videoPath, startS: current?.vodStartS, endS: current?.vodEndS,
    }),
  }).catch(error => console.debug('Clip retention:', error.message));
}

function init() {
  loadLocalPrefs();
  loadRecentSources();
  const restored = loadSessionState();
  keepOpenClip();
  setInterval(keepOpenClip, 45000);

  if (restored) {
    els.videoPathInput.value = isClipMode()
      ? state.analyzeResult.twitchMeta?.canonicalUrl || state.displaySource || state.videoPath
      : state.videoPath;
  }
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
    connectWaiting();
    queueDemoScores();
    renderVodMeta(state.analyzeResult);
    renderMatchTabs();
    renderClipsGrid();
    if (hasAnyMissingScores(state.clips)) {
      showApiBanner({
        kind: 'warn',
        title: 'Сохранённая сессия устарела:',
        message: 'Баллы крутизны отсутствуют — нажмите «Найти киллы», чтобы пересчитать оценки.',
        showMatchHint: false,
      });
    }
  }
  updateExportBar();

  loadHealth();
  loadCapCutStatus();
  loadAccounts();
  resumeActiveJobIfAny();
  checkUpdates();
}

init();
