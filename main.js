/**
 * main.js — SilkFlow application state, UI wiring, real-time preview and the
 * frame-accurate export pipeline.
 *
 * Data flow
 * ─────────
 *   file ─► <video> (browser decoder) ─► detectFps() ─► source descriptor
 *                                                   │
 *        ┌──────────────────────────────────────────┴─────────────────────┐
 *        ▼                                                                ▼
 *   Preview (visible canvas)                                    Export (offscreen)
 *   rVFC pushes presented frames into a rolling          seek every source frame → the
 *   P/A/B ring; rAF renders α between them.              same SilkRenderer → WebCodecs
 *                                                        VideoEncoder → custom muxer.
 *
 * The export is deliberately offline and deterministic: one output frame is
 * rendered, encoded, and its VideoFrame closed before moving on, so memory
 * stays flat regardless of clip length.
 */

import { SilkRenderer, shutterFramesFromAngle } from './renderer.js';
import {
  detectFps,
  seekToFrame,
  clamp,
  formatFps,
  formatTimecode,
  formatEta,
} from './video-analyzer.js';
import {
  WebMMuxer,
  MP4Muxer,
  pickVideoCodec,
  CONTAINER_INFO,
  hasWebCodecsEncoder,
} from './muxer.js';
import { generateDemoClip } from './demo.js';
import {
  decodeSourceAudio,
  encodeAudioTrack,
  pickAudioCodec,
  hasAudioEncoder,
} from './audio.js';

/* -------------------------------------------------------------------------- */
/*  DOM                                                                        */
/* -------------------------------------------------------------------------- */

const $ = (id) => document.getElementById(id);

const el = {
  previewFrame: $('preview-frame'),
  dropzone: $('dropzone'),
  dropzoneError: $('dropzone-error'),
  analyzing: $('analyzing'),
  analyzingTitle: $('analyzing-title'),
  analyzingDetail: $('analyzing-detail'),
  analyzingProgress: $('analyzing-progress'),
  stage: $('stage'),
  previewCanvas: $('preview-canvas'),
  playBtn: $('play-btn'),
  restartBtn: $('restart-btn'),
  prevFrameBtn: $('prev-frame-btn'),
  nextFrameBtn: $('next-frame-btn'),
  loopBtn: $('loop-btn'),
  timeline: $('timeline'),
  currentTime: $('current-time'),
  totalTime: $('total-time'),
  compareToggle: $('compare-toggle'),
  compareUi: $('compare-ui'),
  splitRange: $('split-range'),
  compareDivider: $('compare-divider'),
  cmpLabelLeft: $('cmp-label-left'),
  cmpLabelRight: $('cmp-label-right'),
  stageHint: $('stage-hint'),
  cadenceText: $('cadence-text'),
  previewBackend: $('preview-backend'),
  previewBackendText: $('preview-backend-text'),
  sourceName: $('source-name'),
  sourceEmpty: $('source-empty'),
  sourceLoaded: $('source-loaded'),
  replaceBtn: $('replace-btn'),
  browseBtn: $('browse-btn'),
  fileInput: $('file-input'),
  projectName: $('project-name'),
  studioShell: $('studio-shell'),
  studioStatus: $('studio-status'),
  studioStatusText: $('studio-status-text'),
  targetFps: $('target-fps'),
  fpsHelp: $('fps-help'),
  subMinus: $('sub-minus'),
  subPlus: $('sub-plus'),
  subInput: $('subframes-input'),
  formulaText: $('formula-text'),
  outFrames: $('out-frames'),
  cadenceBadge: $('cadence-badge'),
  modeBadge: $('mode-badge'),
  summaryCadence: $('summary-cadence'),
  summaryMode: $('summary-mode'),
  summaryFormat: $('summary-format'),
  summaryEta: $('summary-eta'),
  sbCadence: $('sb-cadence'),
  srcResolution: $('src-resolution'),
  srcDuration: $('src-duration'),
  srcFps: $('src-fps'),
  srcFrames: $('src-frames'),
  srcFpsNote: $('src-fps-note'),
  modeDesc: $('mode-desc'),
  shutterControl: $('shutter-control'),
  decayControl: $('decay-control'),
  angleRange: $('angle-range'),
  angleValue: $('angle-value'),
  exposureText: $('exposure-text'),
  decayRange: $('decay-range'),
  decayValue: $('decay-value'),
  containerControl: $('container-control'),
  qualitySelect: $('quality-select'),
  outWidth: $('out-width'),
  outHeight: $('out-height'),
  videoBitrate: $('video-bitrate'),
  audioBitrate: $('audio-bitrate'),
  includeAudio: $('audio-select'),
  exportNote: document.querySelector('.export-note'),
  exportBtn: $('export-btn'),
  exportBtnLabel: $('export-btn-label'),
  exportBtnEta: $('export-btn-eta'),
  exportHint: $('export-hint'),
  cancelExportBtn: $('cancel-export-btn'),
  exportStatus: $('export-status'),
  exportProgressBar: $('export-progressbar'),
  exportProgressFill: $('export-progress-fill'),
  exportPhase: $('export-phase'),
  exportEta: $('export-eta'),
  exportStopwatch: $('export-stopwatch'),
  etaBadge: $('eta-badge'),
  exportResult: $('export-result'),
  resultTitle: $('result-title'),
  resultMeta: $('result-meta'),
  resultLink: $('result-link'),
  exportModal: $('export-modal'),
  exportDialog: $('export-dialog'),
  exportModalTitle: $('export-modal-title'),
  exportModalDesc: $('export-modal-desc'),
  exportModalState: $('export-modal-state'),
  exportCloseBtn: $('export-close-btn'),
  toastRegion: $('toast-region'),
  sourceVideo: $('source-video'),
  studio: $('studio'),
  menuFileBtn: $('menu-file-btn'),
  menuFile: $('menu-file'),
  menuSettingsBtn: $('menu-settings-btn'),
  menuSettings: $('menu-settings'),
  menuOpenBtn: $('menu-open-btn'),
  menuExportBtn: $('menu-export-btn'),
  menuCloseProjectBtn: $('menu-close-project-btn'),
  settingsQuality: $('settings-quality'),
  settingsWidth: $('settings-width'),
  settingsHeight: $('settings-height'),
  settingsVideoBitrate: $('settings-video-bitrate'),
  settingsAudioBitrate: $('settings-audio-bitrate'),
  settingsAudio: $('settings-audio'),
  settingsPreview: $('settings-preview'),
};

const fpsChips = Array.from(document.querySelectorAll('.fps-chip'));
const modeRadios = Array.from(document.querySelectorAll('input[name="mode"]'));
const modeCards = Array.from(document.querySelectorAll('.mode-card'));
const containerBtns = Array.from(document.querySelectorAll('.seg-btn[data-container]'));
const demoButtons = Array.from(document.querySelectorAll('[data-action="demo"]'));

/* -------------------------------------------------------------------------- */
/*  Constants                                                                  */
/* -------------------------------------------------------------------------- */

const PREVIEW_MAX_WIDTH = 1280;
const MAX_SUBFRAMES = 15;
const MIN_OUTPUT_FPS = 1;
const MAX_OUTPUT_FPS = 3840;
const QUALITY_FACTORS = { standard: 0.05, high: 0.09, master: 0.16 };
const FALLBACK_MAX_DIMENSION = 8192;
const AUDIO_BITRATE_DEFAULT = 160;

const MODE_COPY = {
  crossfade:
    'Each new frame is a straight 50 / 50 opacity mix of its neighbours. Zero motion estimation, zero surprises — ideal for dissolves and gentle slow motion.',
  flow: 'Motion vectors guide every exposure sample along the path of movement, so moving edges stay coherent while stills collect a directional, cinematic blur.',
  trail:
    'Weighted samples accumulate backwards in time with exponential decay. Dial a 180° cinema shutter or push to 360° for long, dreamy light trails.',
};

const MODE_LABEL = { crossfade: 'Linear blend', flow: 'Optical flow', trail: 'Shutter trail' };
const QUALITY_LABEL = { standard: 'Compact', high: 'High', master: 'Master' };

/* -------------------------------------------------------------------------- */
/*  State                                                                      */
/* -------------------------------------------------------------------------- */

const state = {
  /** @type {null | {file: File, url: string, name: string, width: number, height: number, duration: number, fps: number, frameCount: number, fpsInfo: object}} */
  source: null,
  loading: false,
  demoBusy: false,
  playing: false,
  loop: false,
  compare: true,
  split: 0.5,
  targetFps: 90,
  subframes: 2,
  mode: 'flow',
  angle: 180,
  decay: 0.55,
  container: 'webm',
  quality: 'high',
  outputWidth: null,
  outputHeight: null,
  videoBitrateKbps: null,
  audioBitrateKbps: AUDIO_BITRATE_DEFAULT,
  keepAudio: true,
  previewQuality: 'auto',
  availability: { webm: false, mp4: false },
  pausedFrame: 0,
  pausedAlpha: 0.5,
  presentedTime: 0,
  presentedAt: 0,
  hasPresented: false,
  resultUrl: null,
  fpsHelpOverride: null,
  /** @type {SilkRenderer | null} */
  renderer: null,
  /** @type {AbortController | null} */
  exportController: null,
  exportRunning: false,
  exportFraction: 0,
  loadingController: null,
};

/* -------------------------------------------------------------------------- */
/*  Small helpers                                                              */
/* -------------------------------------------------------------------------- */

/** @returns {DOMException} */
function abortError() {
  return new DOMException('The operation was aborted.', 'AbortError');
}

/** @param {unknown} error */
function isAbortError(error) {
  return Boolean(error) && /** @type {any} */ (error).name === 'AbortError';
}

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {number} bytes */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** power;
  return `${value >= 100 || power === 0 ? Math.round(value) : value.toFixed(1)} ${units[power]}`;
}

/** @param {File} file @returns {boolean} */
function looksLikeVideo(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('video/')) return true;
  return /\.(mp4|m4v|mov|webm|ogv|mkv)$/i.test(file.name || '');
}

/** @param {File} file */
function baseName(file) {
  return (file.name || 'clip').replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'clip';
}

/** @param {object} src */
function currentOutFps(src = state.source) {
  if (!src) return state.targetFps;
  return src.fps * (state.subframes + 1);
}

/** @param {object} [src] */
function currentOutFrames(src = state.source) {
  if (!src) return 0;
  return Math.max(1, (src.frameCount - 1) * (state.subframes + 1) + 1);
}

/** Midpoint of source frame `index` in seconds. */
function frameMid(index, src) {
  return Math.min(Math.max(0, src.duration - 0.001), (index + 0.5) / src.fps);
}

/** @param {number} value @param {number} a @param {number} b */
function nearlyEqual(value, a, b = 0.03) {
  return Math.abs(value - a) <= b;
}

/** Round to the nearest positive even pixel dimension. */
function evenDimension(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 2;
  return Math.max(2, Math.round(n / 2) * 2);
}

/** Largest texture / renderbuffer side the active renderer can handle. */
function maxOutputSize(renderer = state.renderer) {
  let maxSize = FALLBACK_MAX_DIMENSION;
  if (renderer?.gl) {
    try {
      const gl = renderer.gl;
      maxSize = Math.min(
        gl.getParameter(gl.MAX_TEXTURE_SIZE) || maxSize,
        gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || maxSize,
        ...Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS) || [maxSize, maxSize]),
      );
    } catch {
      /* keep the conservative default */
    }
  }
  return Math.max(2, Math.floor(maxSize / 2) * 2);
}

/**
 * Clamp/snap requested dimensions to even values that fit the renderer while
 * keeping the source aspect ratio when one side has to be reduced.
 * @param {object} src
 * @param {{width?:number|null,height?:number|null}} [requested]
 * @param {number} [maxSize]
 */
function resolveOutputDimensions(src, requested = null, maxSize = FALLBACK_MAX_DIMENSION) {
  const reqW = requested?.width ?? state.outputWidth ?? src.width;
  const reqH = requested?.height ?? state.outputHeight ?? src.height;
  let width = evenDimension(reqW);
  let height = evenDimension(reqH);
  const limit = Math.max(2, Math.floor(maxSize / 2) * 2);
  if (width > limit || height > limit) {
    const scale = Math.min(limit / width, limit / height);
    width = evenDimension(width * scale);
    height = evenDimension(height * scale);
  }
  if (requested && requested.strictAspect && src?.width && src?.height) {
    // Keep aspect ratio exact when clamping an edited side.
    if (requested.lockAxis === 'width') {
      height = evenDimension((width * src.height) / src.width);
    } else if (requested.lockAxis === 'height') {
      width = evenDimension((height * src.width) / src.height);
    }
    if (width > limit || height > limit) {
      const scale = Math.min(limit / width, limit / height);
      width = evenDimension(width * scale);
      height = evenDimension(height * scale);
    }
  }
  return { width: Math.max(2, width), height: Math.max(2, height) };
}

/** Dimensions currently configured in the UI. */
function currentOutputDimensions(src = state.source, renderer = state.renderer) {
  if (!src) return { width: 2, height: 2 };
  return resolveOutputDimensions(src, null, maxOutputSize(renderer));
}

/** Bitrate in bits/s from output frame size, cadence, quality or explicit override. */
function computeBitrate(src, outFps, quality, dims = null, overrideKbps = state.videoBitrateKbps) {
  if (Number.isFinite(overrideKbps) && overrideKbps > 0) return Math.round(overrideKbps * 1000);
  const factor = QUALITY_FACTORS[quality] || QUALITY_FACTORS.high;
  const size = dims || currentOutputDimensions(src);
  return Math.round(clamp(size.width * size.height * outFps * factor, 1_000_000, 80_000_000));
}

/** Rough preflight estimate (seconds) shown before an export starts. */
function estimateExportSeconds(src) {
  if (!src) return 0;
  const outFrames = currentOutFrames(src);
  const srcFrames = src.frameCount;
  const dims = currentOutputDimensions(src);
  const pixelRatio = clamp((dims.width * dims.height) / Math.max(1, src.width * src.height), 0.15, 4);
  const renderPerFrame =
    (state.mode === 'flow' ? 0.018 : state.mode === 'trail' ? 0.014 : 0.009) * pixelRatio;
  const flowPerSource = state.mode === 'flow' ? 0.012 * pixelRatio : 0;
  const encodePerFrame = state.container === 'mp4' ? 0.006 : 0.009;
  const audioSeconds = state.keepAudio ? src.duration * 0.015 + 0.35 : 0;
  const seconds =
    0.9 +
    outFrames * renderPerFrame +
    srcFrames * (0.035 + flowPerSource) +
    outFrames * encodePerFrame +
    audioSeconds;
  return Math.max(1.5, seconds);
}

/* -------------------------------------------------------------------------- */
/*  Stopwatch & rolling ETA                                                    */
/* -------------------------------------------------------------------------- */

let stopwatchTimer = null;

/** @param {number} seconds */
function formatStopwatch(seconds) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const total = Math.floor(safe);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

/** @param {number} seconds */
function renderStopwatch(seconds) {
  if (!el.exportStopwatch) return;
  el.exportStopwatch.textContent = `⏱ ${formatStopwatch(seconds)}`;
}

/** @param {number} [startedAt] */
function startStopwatch(startedAt = performance.now()) {
  stopStopwatch();
  const origin = startedAt;
  renderStopwatch(0);
  stopwatchTimer = window.setInterval(() => {
    renderStopwatch((performance.now() - origin) / 1000);
  }, 200);
}

/** @param {number|null} [finalSeconds] */
function stopStopwatch(finalSeconds = null) {
  if (stopwatchTimer !== null) {
    window.clearInterval(stopwatchTimer);
    stopwatchTimer = null;
  }
  if (finalSeconds !== null) renderStopwatch(finalSeconds);
}

/**
 * Rolling-window ETA estimator. Uses the throughput over roughly the last six
 * seconds of samples instead of the whole-run average, so startup latency or a
 * brief slow patch doesn't leave a stale ETA. The rate is lightly smoothed.
 */
function createEtaTracker({ windowSeconds = 6 } = {}) {
  const samples = [];
  let smoothedRate = 0;
  return {
    reset() {
      samples.length = 0;
      smoothedRate = 0;
    },
    /**
     * @param {number} progress 0..1
     * @param {number} elapsed seconds
     * @returns {number|null} seconds remaining, or null while estimating
     */
    update(progress, elapsed) {
      if (!Number.isFinite(progress) || !Number.isFinite(elapsed)) return null;
      const p = clamp(progress, 0, 1);
      const t = Math.max(0, elapsed);
      if (p <= 0 || p >= 1) return p >= 1 ? 0 : null;
      const last = samples[samples.length - 1];
      if (last && p < last.p - 0.002) {
        samples.length = 0;
        smoothedRate = 0;
      }
      const prev = samples[samples.length - 1];
      if (!prev || t - prev.t >= 0.15 || p - prev.p >= 0.004) {
        samples.push({ t, p });
      }
      const cutoff = t - windowSeconds;
      while (samples.length > 2 && samples[0].t < cutoff) samples.shift();

      let rate = 0;
      if (samples.length >= 2) {
        const first = samples[0];
        const lastSample = samples[samples.length - 1];
        const dt = lastSample.t - first.t;
        const dp = lastSample.p - first.p;
        if (dt > 0.05 && dp > 0) rate = dp / dt;
      }
      if (!(rate > 0)) return null;

      smoothedRate = smoothedRate > 0 ? smoothedRate * 0.62 + rate * 0.38 : rate;
      if (!(smoothedRate > 0)) return null;
      const eta = (1 - p) / smoothedRate;
      return Number.isFinite(eta) ? Math.max(0, eta) : null;
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Toasts & status                                                            */
/* -------------------------------------------------------------------------- */

/** @param {string} message @param {'info'|'ok'|'warn'|'error'} [tone] @param {number} [duration] */
function toast(message, tone = 'info', duration = 4200) {
  if (!el.toastRegion) return;
  while (el.toastRegion.children.length >= 3) el.toastRegion.firstElementChild?.remove();
  const node = document.createElement('div');
  node.className = `toast toast-${tone}`;
  const text = document.createElement('span');
  text.textContent = message;
  node.appendChild(text);
  el.toastRegion.appendChild(node);
  requestAnimationFrame(() => node.classList.add('is-show'));
  window.setTimeout(() => {
    node.classList.remove('is-show');
    window.setTimeout(() => node.remove(), 320);
  }, duration);
}

/** @param {'idle'|'loading'|'ready'|'exporting'|'done'|'error'} kind @param {string} text */
function setStatus(kind, text) {
  if (el.studioStatus) el.studioStatus.dataset.state = kind;
  if (el.studioStatusText) el.studioStatusText.textContent = text;
}

function clearDropError() {
  el.dropzoneError.hidden = true;
  el.dropzoneError.textContent = '';
}

/** @param {string} message */
function showDropError(message) {
  el.dropzoneError.textContent = message;
  el.dropzoneError.hidden = false;
}

/* -------------------------------------------------------------------------- */
/*  View switching                                                             */
/* -------------------------------------------------------------------------- */

/** @param {'empty'|'analyzing'|'stage'} view */
function setView(view) {
  el.dropzone.hidden = view !== 'empty';
  el.analyzing.hidden = view !== 'analyzing';
  el.stage.hidden = view !== 'stage';
  el.previewFrame.dataset.state = view;
}

let analyzingTimer = null;
let analyzingFake = 0;

/** @param {string} title @param {string} detail */
function beginAnalyzing(title, detail) {
  window.clearInterval(analyzingTimer);
  analyzingFake = 0.06;
  el.analyzingTitle.textContent = title;
  el.analyzingDetail.textContent = detail;
  el.analyzingProgress.style.width = '6%';
  setView('analyzing');
  analyzingTimer = window.setInterval(() => {
    analyzingFake += (0.8 - analyzingFake) * 0.07;
    el.analyzingProgress.style.width = `${(analyzingFake * 100).toFixed(1)}%`;
  }, 150);
}

/** @param {number} fraction @param {string} [detail] */
function setAnalyzingProgress(fraction, detail) {
  // Once real progress arrives, the optimistic interval must stop — otherwise
  // it overwrites genuine progress with lower (or stalled) fake values.
  if (analyzingTimer !== null) {
    window.clearInterval(analyzingTimer);
    analyzingTimer = null;
  }
  const pct = clamp(fraction, 0, 1) * 100;
  analyzingFake = Math.max(analyzingFake, pct / 100);
  el.analyzingProgress.style.width = `${pct.toFixed(1)}%`;
  if (detail) el.analyzingDetail.textContent = detail;
}

function endAnalyzing() {
  window.clearInterval(analyzingTimer);
  analyzingTimer = null;
}

/* -------------------------------------------------------------------------- */
/*  Source metadata & control enablement                                       */
/* -------------------------------------------------------------------------- */

const cadenceControls = [
  el.targetFps,
  el.subMinus,
  el.subPlus,
  el.subInput,
  el.angleRange,
  el.decayRange,
  el.qualitySelect,
  el.outWidth,
  el.outHeight,
  el.videoBitrate,
  el.audioBitrate,
  el.includeAudio,
  el.settingsQuality,
  el.settingsWidth,
  el.settingsHeight,
  el.settingsVideoBitrate,
  el.settingsAudioBitrate,
  el.settingsAudio,
];

/** @param {boolean} enabled */
function setCadenceControlsEnabled(enabled) {
  for (const control of cadenceControls) if (control) control.disabled = !enabled;
  for (const radio of modeRadios) radio.disabled = !enabled;
  for (const chip of fpsChips) chip.disabled = !enabled;
  for (const btn of containerBtns) btn.disabled = !enabled;
  if (el.playBtn) el.playBtn.disabled = !enabled;
  if (el.restartBtn) el.restartBtn.disabled = !enabled;
  if (el.prevFrameBtn) el.prevFrameBtn.disabled = !enabled;
  if (el.nextFrameBtn) el.nextFrameBtn.disabled = !enabled;
  if (el.loopBtn) el.loopBtn.disabled = !enabled;
  if (el.timeline) el.timeline.disabled = !enabled;
  if (el.compareToggle) el.compareToggle.disabled = !enabled;
  if (el.exportBtn) el.exportBtn.disabled = !enabled;
}

/** Reflect the loop toggle state in the transport button. */
function syncLoopButton() {
  if (!el.loopBtn) return;
  el.loopBtn.classList.toggle('is-on', state.loop);
  el.loopBtn.setAttribute('aria-pressed', String(state.loop));
}

function resetControlsToEmpty() {
  setCadenceControlsEnabled(false);
  el.replaceBtn.hidden = true;
  el.sourceEmpty.hidden = false;
  el.sourceLoaded.hidden = true;
  el.previewFrame.style.removeProperty('aspect-ratio');
  el.previewFrame.style.removeProperty('--ar');
  el.projectName.textContent = 'Untitled project';
  el.projectName.title = '';
  document.title = 'SilkFlow Studio — Frame interpolation & motion blur';
  state.loop = false;
  syncLoopButton();
  if (el.summaryCadence) el.summaryCadence.textContent = '—';
  if (el.summaryEta) el.summaryEta.textContent = '—';
  if (el.sbCadence) el.sbCadence.textContent = 'No clip loaded';
  el.cadenceText.textContent = 'Awaiting a clip — cadence readout will appear here';
  el.currentTime.textContent = formatTimecode(0);
  el.totalTime.textContent = formatTimecode(0);
  el.timeline.value = '0';
  el.cadenceBadge.textContent = '—';
  el.formulaText.textContent = '—';
  el.outFrames.textContent = '—';
  el.fpsHelp.textContent = 'Load a clip to unlock cadence controls.';
  el.etaBadge.textContent = '—';
  el.exportBtnEta.textContent = '—';
  el.subInput.value = '2';
  el.targetFps.value = '90';
  state.outputWidth = null;
  state.outputHeight = null;
  if (el.outWidth) el.outWidth.value = '';
  if (el.outHeight) el.outHeight.value = '';
  if (el.settingsWidth) el.settingsWidth.value = '';
  if (el.settingsHeight) el.settingsHeight.value = '';
  stopStopwatch(0);
  if (el.exportHint) el.exportHint.textContent = EXPORT_HINT_DEFAULT;
  el.stageHint.textContent = 'Press play to watch frames bloom in real time';
  closeExportModal({ restoreFocus: false });
  el.exportStatus.hidden = false;
  el.exportResult.hidden = true;
  if (el.resultLink) el.resultLink.hidden = false;
  if (el.exportCloseBtn) el.exportCloseBtn.hidden = true;
  el.cancelExportBtn.hidden = true;
  el.exportFraction = 0;
  setExportProgressDom(0, 'Preparing renderer…', null);
  syncPlayButton();
}

function playIconState() {
  el.playBtn.classList.toggle('is-playing', state.playing);
  el.playBtn.setAttribute('aria-label', state.playing ? 'Pause processed preview' : 'Play processed preview');
}

function syncPlayButton() {
  playIconState();
  if (!state.source) return;
  el.playBtn.disabled = state.loading || state.exportRunning;
}

/** @param {object} src */
function populateSourceCard(src) {
  const info = src.fpsInfo || {};
  el.sourceName.textContent = src.file?.name || src.name;
  el.sourceName.title = src.file?.name || src.name;
  el.replaceBtn.hidden = false;
  el.replaceBtn.disabled = false;
  el.sourceEmpty.hidden = true;
  el.sourceLoaded.hidden = false;
  el.srcResolution.textContent = `${src.width} × ${src.height}`;
  el.srcDuration.textContent = formatTimecode(src.duration);
  el.srcFps.textContent = `${formatFps(src.fps)} fps`;
  el.srcFrames.textContent = src.frameCount.toLocaleString('en-US');

  const parts = [];
  if (info.method === 'requestVideoFrameCallback' && info.detected) {
    parts.push(`Measured with rVFC over ${info.sampleCount} frames (${Math.round((info.confidence || 0) * 100)}% confidence).`);
    if (info.rawFps && Math.abs(info.rawFps - src.fps) > 0.02) parts.push(`Raw reading ${formatFps(info.rawFps)} snapped to standard ${formatFps(src.fps)}.`);
    if (info.variable) parts.push('Variable frame rate detected — export uses a constant cadence.');
  } else if (info.note) {
    parts.push(info.note);
  }
  el.srcFpsNote.textContent = parts.join(' ');
}

/** @param {object} src */
function applySourceToUI(src) {
  const displayName = src.file?.name || src.name;
  el.projectName.textContent = displayName;
  el.projectName.title = displayName;
  document.title = `${displayName} — SilkFlow Studio`;
  el.totalTime.textContent = formatTimecode(src.duration);
  el.previewFrame.style.aspectRatio = `${src.width} / ${src.height}`;
  el.previewFrame.style.setProperty('--ar', String(Math.max(0.1, src.width / Math.max(1, src.height))));
  populateSourceCard(src);
  el.fpsHelpOverride = null;
  const initialDims = resolveOutputDimensions(src, { width: src.width, height: src.height }, maxOutputSize(state.renderer));
  state.outputWidth = initialDims.width;
  state.outputHeight = initialDims.height;
  syncDimensionInputs();
  syncExportOptionControls();

  setCadenceControlsEnabled(true);
  // Container buttons are re-enabled only after codec probing succeeds.
  for (const btn of containerBtns) btn.disabled = true;

  el.targetFps.value = formatFps(state.targetFps);
  el.subInput.value = String(state.subframes);
  updateCadenceUI();
  updateModeUI({ rerender: false });
  updateAngleUI({ rerender: false });
  updateDecayUI({ rerender: false });
  updateCompareUI();
  updateRangeFill(el.timeline, 0);
  setStatus('ready', 'Clip ready');
  setBackendLabel();
}

/* -------------------------------------------------------------------------- */
/*  Cadence controls                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Nearest exact cadence that a preset chip should map to for this source.
 * NTSC rates (29.97, 59.94, 23.976) map 60 → 59.94, 120 → 119.88, etc.
 */
function chipTarget(chipFps, srcFps) {
  const multiplier = clamp(Math.round(chipFps / srcFps), 1, MAX_SUBFRAMES + 1);
  return srcFps * multiplier;
}

/** @param {number} percent */
function updateRangeFill(range, percent) {
  if (!range) return;
  range.style.setProperty('--fill', `${clamp(percent, 0, 100).toFixed(2)}%`);
}

function updateCadenceUI() {
  const src = state.source;
  if (!src) return;
  const outFps = src.fps * (state.subframes + 1);
  state.targetFps = outFps;

  const mult = state.subframes + 1;
  el.cadenceBadge.textContent = `${mult}×`;

  // Preset chips: exact standard values, or the NTSC equivalent of them.
  const isNtsc = Math.abs(src.fps * 1.001 - Math.round(src.fps * 1.001)) < 0.02;
  for (const chip of fpsChips) {
    const preset = Number(chip.dataset.fps);
    const standard = isNtsc && src.fps > 1 && chipTarget(preset, src.fps) > src.fps * 1.5 ? preset * 0.999 : preset;
    const active = nearlyEqual(outFps, standard, 0.08);
    chip.classList.toggle('is-active', active);
    chip.setAttribute('aria-pressed', String(active));
  }

  el.formulaText.textContent = `${formatFps(src.fps)} × (1 + ${state.subframes}) = ${formatFps(outFps)} fps`;
  const outFrames = currentOutFrames(src);
  el.outFrames.textContent = `${outFrames.toLocaleString('en-US')} output frames · ${formatTimecode(outFrames / outFps)}`;
  if (el.summaryCadence) el.summaryCadence.textContent = `${formatFps(src.fps)} → ${formatFps(outFps)} fps · ${mult}×`;
  if (el.sbCadence) el.sbCadence.textContent = `${src.width}×${src.height} · ${formatFps(src.fps)} → ${formatFps(outFps)} fps · ${outFrames.toLocaleString('en-US')} frames`;

  el.fpsHelp.textContent =
    state.fpsHelpOverride ||
    `Exact cadence: output FPS is always ${formatFps(src.fps)} fps × a whole number (1–${MAX_SUBFRAMES + 1}). Each multiple adds one sub-frame — currently ${mult}× = ${formatFps(outFps)} fps.`;

  if (!state.playing && !state.loading && !state.exportRunning) {
    updateEstimate();
    updateCompareLabels();
    updateCadenceSummary();
  }
}

function updateCadenceSummary() {
  const src = state.source;
  if (!src) return;
  const outFps = src.fps * (state.subframes + 1);
  const subLabel = state.subframes === 1 ? 'sub-frame' : 'sub-frames';
  el.cadenceText.textContent = `${formatFps(src.fps)} fps → ${formatFps(outFps)} fps · ${state.subframes} ${subLabel} · ${MODE_LABEL[state.mode]}`;
}

/** User typed into the target FPS field. Keeps their raw text until commit. */
function handleTargetFpsInput({ commit = false } = {}) {
  const src = state.source;
  if (!src || state.exportRunning) return;
  const raw = parseFloat(el.targetFps.value);
  if (!Number.isFinite(raw) || raw <= 0) {
    if (commit) {
      el.targetFps.value = formatFps(currentOutFps(src));
      state.fpsHelpOverride = null;
      updateCadenceUI();
      refreshPausedRender();
    }
    return;
  }

  const capped = clamp(raw, MIN_OUTPUT_FPS, MAX_OUTPUT_FPS);
  const multiplier = clamp(Math.round(capped / src.fps), 1, MAX_SUBFRAMES + 1);
  const snapped = src.fps * multiplier;
  const sub = multiplier - 1;

  if (Math.abs(raw - snapped) < 0.02) {
    state.fpsHelpOverride = null;
  } else if (raw < src.fps * 0.98) {
    state.fpsHelpOverride = `${formatFps(raw)} fps is below the ${formatFps(src.fps)} fps source — SilkFlow interpolates in-between frames only, so the cadence stays at ${formatFps(snapped)} fps.`;
  } else if (raw > src.fps * (MAX_SUBFRAMES + 1)) {
    state.fpsHelpOverride = `${formatFps(raw)} fps exceeds the 16× ceiling — snapped to ${formatFps(snapped)} fps (${multiplier}× = ${sub} sub-frames).`;
  } else {
    state.fpsHelpOverride = `${formatFps(raw)} fps isn't a whole multiple of ${formatFps(src.fps)} fps — snapped to ${formatFps(snapped)} fps (${multiplier}× = ${sub} ${sub === 1 ? 'sub-frame' : 'sub-frames'}).`;
  }

  const changed = state.subframes !== sub;
  state.subframes = sub;
  el.subInput.value = String(sub);
  if (commit) {
    el.targetFps.value = formatFps(snapped);
    if (Math.abs(raw - snapped) >= 0.02) state.fpsHelpOverride = null;
  }
  updateCadenceUI();
  if (changed || commit) refreshPausedRender();
}

/** @param {number} next */
function setSubframes(next) {
  const src = state.source;
  if (!src || state.exportRunning) return;
  const sub = clamp(Math.round(Number.isFinite(next) ? next : 0), 0, MAX_SUBFRAMES);
  state.subframes = sub;
  state.fpsHelpOverride = null;
  el.subInput.value = String(sub);
  el.targetFps.value = formatFps(src.fps * (sub + 1));
  updateCadenceUI();
  refreshPausedRender();
}

/** @param {number} presetFps */
function applyFpsPreset(presetFps) {
  const src = state.source;
  if (!src || state.exportRunning) return;
  let multiplier = clamp(Math.round(presetFps / src.fps), 1, MAX_SUBFRAMES + 1);
  // For NTSC cadences, map 60 → 2×, 120 → 4×, 240 → 8× cleanly.
  if (Math.abs(src.fps * 1.001 - Math.round(src.fps * 1.001)) < 0.02) {
    const ntscBase = Math.round(presetFps / 1.001);
    multiplier = clamp(Math.round(ntscBase / src.fps), 1, MAX_SUBFRAMES + 1);
  }
  setSubframes(multiplier - 1);
}

function handleSubInput({ commit = false } = {}) {
  const src = state.source;
  if (!src || state.exportRunning) return;
  const value = Number.parseInt(el.subInput.value, 10);
  if (!Number.isFinite(value)) {
    if (commit) el.subInput.value = String(state.subframes);
    return;
  }
  if (!commit && (value < 0 || value > MAX_SUBFRAMES)) {
    if (commit) setSubframes(value);
    return;
  }
  setSubframes(value);
}

/* -------------------------------------------------------------------------- */
/*  Mode / blur controls                                                       */
/* -------------------------------------------------------------------------- */

function updateModeUI({ rerender = true } = {}) {
  const mode = MODE_LABEL[state.mode] ? state.mode : 'flow';
  state.mode = mode;
  for (const radio of modeRadios) radio.checked = radio.value === mode;
  for (const card of modeCards) card.classList.toggle('is-active', card.dataset.modeCard === mode);
  el.modeDesc.textContent = MODE_COPY[mode];
  el.shutterControl.hidden = mode === 'crossfade';
  el.decayControl.hidden = mode !== 'trail';
  if (el.modeBadge) el.modeBadge.textContent = MODE_LABEL[mode];
  if (el.summaryMode) el.summaryMode.textContent = MODE_LABEL[mode];
  updateCadenceSummary();
  updateCompareLabels();
  updateEstimate();
  if (rerender) refreshPausedRender();
}

/** @param {string} mode */
function setMode(mode) {
  if (!MODE_LABEL[mode] || state.exportRunning) return;
  if (state.mode === mode) {
    updateModeUI({ rerender: false });
    return;
  }
  state.mode = mode;
  updateModeUI({ rerender: false });
  if (state.mode === 'flow' && state.renderer && !state.playing) {
    // Flow was not computed for this interval while in another mode; recompute
    // from the low-resolution A/B pair already cached by the renderer.
    state.renderer.ensureFlow();
  }
  refreshPausedRender();
}

function angleExposureCopy() {
  const src = state.source;
  const angle = state.angle;
  if (!src) return `Exposure window appears once a clip is loaded. (${angle}°)`;
  const outFps = currentOutFps(src);
  const fraction = angle / 360;
  if (fraction <= 0) return 'Shutter closed — crisp frames at the exact output cadence.';
  const seconds = fraction / outFps;
  const intervals = shutterFramesFromAngle(angle, src.fps, outFps);
  const denom = Math.round(1 / seconds);
  const niceTime = denom >= 2 && denom <= 100000 ? `1/${denom} s` : `${(seconds * 1000).toFixed(2)} ms`;
  return `${angle}° shutter → ${niceTime} exposure (${intervals.toFixed(2)} source-frame intervals) at ${formatFps(outFps)} fps.`;
}

function updateAngleUI({ rerender = true } = {}) {
  el.angleValue.textContent = `${state.angle}°`;
  el.exposureText.textContent = angleExposureCopy();
  updateRangeFill(el.angleRange, (state.angle / 360) * 100);
  if (rerender) refreshPausedRender();
}

function updateDecayUI({ rerender = true } = {}) {
  el.decayValue.textContent = `${state.decay.toFixed(2)}×`;
  updateRangeFill(el.decayRange, ((state.decay - 0.05) / 0.95) * 100);
  if (rerender) refreshPausedRender();
}

function handleAngleInput() {
  if (state.exportRunning) return;
  state.angle = clamp(Math.round(Number(el.angleRange.value)), 0, 360);
  updateAngleUI({ rerender: true });
}

function handleDecayInput() {
  if (state.exportRunning) return;
  state.decay = clamp(Number(el.decayRange.value), 0.05, 1);
  updateDecayUI({ rerender: true });
}

/* -------------------------------------------------------------------------- */
/*  Compare / split view                                                       */
/* -------------------------------------------------------------------------- */

function updateCompareLabels() {
  const src = state.source;
  el.cmpLabelLeft.textContent = src ? `Original · ${formatFps(src.fps)} fps` : 'Original';
  el.cmpLabelRight.textContent = `SilkFlow · ${MODE_LABEL[state.mode] || 'Processed'}`;
}

function updateCompareUI() {
  el.compareToggle.classList.toggle('is-on', state.compare);
  el.compareToggle.setAttribute('aria-pressed', String(state.compare));
  el.compareUi.classList.toggle('is-visible', state.compare);
  el.compareDivider.style.left = `${(state.split * 100).toFixed(2)}%`;
  el.splitRange.value = String(state.split * 100);
  updateCompareLabels();
}

/* -------------------------------------------------------------------------- */
/*  Container / export readiness & ETA preview                                 */
/* -------------------------------------------------------------------------- */

function updateContainerUI() {
  for (const btn of containerBtns) {
    const container = btn.dataset.container;
    const active = container === state.container;
    const available = Boolean(state.availability[container]);
    btn.classList.toggle('is-active', active);
    btn.classList.toggle('is-unavailable', !available);
    btn.setAttribute('aria-pressed', String(active));
    if (!available) btn.title = `No ${CONTAINER_INFO[container]?.codecLabel || ''} encoder is available in this browser.`;
    else btn.removeAttribute('title');
  }
  if (el.exportNote) {
    if (!hasWebCodecsEncoder()) {
      el.exportNote.textContent =
        'This browser does not expose WebCodecs video encoding, so export is unavailable here — the live preview still works.';
    } else if (!hasAudioEncoder()) {
      el.exportNote.textContent =
        'Resolution stays aspect-locked and even. Audio encoding is unavailable in this browser, so exports will be video-only.';
    } else {
      el.exportNote.textContent =
        'Aspect-locked, even dimensions. Source audio is kept and muxed on-device (Opus for WebM; AAC for MP4, with Opus fallback).';
    }
  }
  updateSummaryFormat();
}

/** Mirror the current deliverable into the left-rail summary. */
function updateSummaryFormat() {
  if (!el.summaryFormat) return;
  const info = CONTAINER_INFO[state.container] || CONTAINER_INFO.webm;
  const quality = QUALITY_LABEL[state.quality] || 'High';
  const parts = [info.label, info.codecShort, quality];
  if (state.source) {
    const dims = currentOutputDimensions(state.source);
    parts.push(`${dims.width}×${dims.height}`);
    parts.push(state.keepAudio ? `audio ${state.audioBitrateKbps}k` : 'muted');
  }
  el.summaryFormat.textContent = parts.join(' · ');
}

/* -------------------------------------------------------------------------- */
/*  Resolution / bitrate / audio controls                                      */
/* -------------------------------------------------------------------------- */

function syncDimensionInputs(preserve = null) {
  const w = state.outputWidth != null ? String(evenDimension(state.outputWidth)) : '';
  const h = state.outputHeight != null ? String(evenDimension(state.outputHeight)) : '';
  if (el.outWidth && preserve !== el.outWidth) el.outWidth.value = w;
  if (el.outHeight && preserve !== el.outHeight) el.outHeight.value = h;
  if (el.settingsWidth && preserve !== el.settingsWidth) el.settingsWidth.value = w;
  if (el.settingsHeight && preserve !== el.settingsHeight) el.settingsHeight.value = h;
}

function syncExportOptionControls() {
  if (el.videoBitrate) el.videoBitrate.value = state.videoBitrateKbps == null ? 'auto' : String(state.videoBitrateKbps);
  if (el.settingsVideoBitrate) {
    el.settingsVideoBitrate.value = state.videoBitrateKbps == null ? 'auto' : String(state.videoBitrateKbps);
  }
  if (el.audioBitrate) el.audioBitrate.value = String(state.audioBitrateKbps);
  if (el.settingsAudioBitrate) el.settingsAudioBitrate.value = String(state.audioBitrateKbps);
  if (el.includeAudio) el.includeAudio.value = state.keepAudio ? 'keep' : 'mute';
  if (el.settingsAudio) el.settingsAudio.value = state.keepAudio ? 'keep' : 'mute';
}

/**
 * Apply an edit to width or height while keeping the source aspect ratio and
 * even output dimensions. `preserve` is the field the user is typing in so its
 * raw text isn't overwritten until commit/blur.
 */
function applyDimensionEdit(axis, rawValue, { commit = false, preserve = null } = {}) {
  const src = state.source;
  if (!src || state.exportRunning) return;
  const raw = Number(rawValue);
  if (!Number.isFinite(raw) || raw < 2) {
    if (commit) syncDimensionInputs();
    return;
  }
  const maxSize = maxOutputSize(state.renderer);
  let width;
  let height;
  if (axis === 'width') {
    width = evenDimension(raw);
    height = evenDimension((width * src.height) / src.width);
  } else {
    height = evenDimension(raw);
    width = evenDimension((height * src.width) / src.height);
  }
  const resolved = resolveOutputDimensions(src, { width, height, strictAspect: false }, maxSize);
  width = resolved.width;
  height = resolved.height;
  if (width > maxSize || height > maxSize) {
    const scale = Math.min(maxSize / width, maxSize / height);
    width = evenDimension(width * scale);
    height = evenDimension(height * scale);
  }
  state.outputWidth = Math.max(2, width);
  state.outputHeight = Math.max(2, height);
  if (commit) {
    syncDimensionInputs();
  } else {
    syncDimensionInputs(preserve);
  }
  updateEstimate();
  updateSummaryFormat();
}

function handleDimensionControl(axis, input) {
  if (!input) return;
  // The active field stays untouched while typing; the counterpart updates live.
  applyDimensionEdit(axis, input.value, { commit: false, preserve: input });
}

function normalizeDimensionControl(axis, input) {
  if (!input) return;
  applyDimensionEdit(axis, input.value, { commit: true });
  if (input.value === '' && state.source) syncDimensionInputs();
}

function setVideoBitrate(value) {
  if (state.exportRunning) return;
  const parsed = value === 'auto' || value === '' ? null : Number(value);
  state.videoBitrateKbps = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  syncExportOptionControls();
  updateEstimate();
  updateSummaryFormat();
}

function setAudioBitrate(value) {
  if (state.exportRunning) return;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return;
  state.audioBitrateKbps = clamp(Math.round(parsed), 32, 512);
  syncExportOptionControls();
  updateEstimate();
  updateSummaryFormat();
}

function setKeepAudio(value) {
  if (state.exportRunning) return;
  state.keepAudio = value !== 'mute';
  syncExportOptionControls();
  updateEstimate();
  updateSummaryFormat();
}

/** True when the output would actually differ from the source cadence. */
function hasOutputChanges() {
  return Boolean(state.source) && state.subframes > 0;
}

const EXPORT_HINT_DEFAULT =
  'A render window opens while frames are encoded. Cancel any time — nothing leaves this device.';
const EXPORT_HINT_NO_CHANGE =
  'Nothing to export yet — add at least one sub-frame so SilkFlow creates new frames.';

function updateExportReady() {
  const hasChanges = hasOutputChanges();
  const ready =
    hasChanges && !state.loading && !state.exportRunning && Boolean(state.availability[state.container]) && hasWebCodecsEncoder();
  el.exportBtn.disabled = !ready;
  el.exportBtn.title = hasChanges ? '' : 'Add sub-frames to enable export';
  if (el.exportHint) el.exportHint.textContent = hasChanges ? EXPORT_HINT_DEFAULT : EXPORT_HINT_NO_CHANGE;
}

function updateEstimate() {
  const src = state.source;
  if (!src || state.exportRunning) return;
  if (!hasOutputChanges()) {
    el.etaBadge.textContent = 'No changes';
    el.exportBtnEta.textContent = 'No changes';
    if (el.summaryEta) el.summaryEta.textContent = 'Add sub-frames';
  } else {
    const seconds = estimateExportSeconds(src);
    el.etaBadge.textContent = `ETA ≈ ${formatEta(seconds)}`;
    el.exportBtnEta.textContent = `≈ ${formatEta(seconds)}`;
    if (el.summaryEta) el.summaryEta.textContent = `≈ ${formatEta(seconds)}`;
  }
  updateSummaryFormat();
  updateExportReady();
}

function updateExportProgressDom(progress, phase, etaSeconds) {
  const pct = clamp(progress, 0, 1) * 100;
  el.exportFraction = progress;
  el.exportProgressFill.style.width = `${pct.toFixed(1)}%`;
  el.exportProgressBar.setAttribute('aria-valuenow', String(Math.round(pct)));
  el.exportPhase.textContent = phase;
  if (etaSeconds === null) {
    el.exportEta.textContent = 'ETA —';
  } else {
    el.exportEta.textContent = `ETA ${formatEta(etaSeconds)} · ${Math.round(pct)}%`;
  }
}

function setExportProgressDom(progress, phase, etaSeconds) {
  updateExportProgressDom(progress, phase, etaSeconds);
}

/** @param {{ stateLabel: string, title: string, desc: string }} copy */
function setExportModalCopy({ stateLabel, title, desc }) {
  if (el.exportModalState) el.exportModalState.textContent = stateLabel;
  if (el.exportModalTitle) el.exportModalTitle.textContent = title;
  if (el.exportModalDesc) el.exportModalDesc.textContent = desc;
  if (el.exportModal) el.exportModal.dataset.outcome = stateLabel.toLowerCase();
}

/** Open the blocking render window and make the workspace behind it inert. */
function openExportModal() {
  if (!el.exportModal) return;
  el.exportModal.hidden = false;
  el.exportModal.classList.add('is-open');
  document.documentElement.classList.add('export-modal-open');
  if (el.studioShell) {
    el.studioShell.inert = true;
    el.studioShell.classList.add('is-exporting');
  }
  if (el.exportDialog) {
    try {
      el.exportDialog.focus({ preventScroll: true });
    } catch {
      /* older engines ignore options */
    }
  }
}

/** Dismiss the render window and hand control back to the workspace. */
function closeExportModal({ restoreFocus = true } = {}) {
  if (!el.exportModal || el.exportModal.hidden) return;
  el.exportModal.hidden = true;
  el.exportModal.classList.remove('is-open');
  document.documentElement.classList.remove('export-modal-open');
  if (el.studioShell) {
    el.studioShell.inert = false;
    el.studioShell.classList.remove('is-exporting');
  }
  if (restoreFocus && el.exportBtn && !el.exportBtn.disabled) {
    try {
      el.exportBtn.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

/** Probe which containers have a usable WebCodecs encoder for this source. */
async function probeAvailability(src) {
  if (!hasWebCodecsEncoder()) {
    state.availability = { webm: false, mp4: false };
    updateContainerUI();
    updateExportReady();
    return;
  }
  const bitrate = computeBitrate(src, currentOutFps(src), state.quality);
  const [webm, mp4] = await Promise.all([
    pickVideoCodec('webm', src.width, src.height, currentOutFps(src), bitrate).catch(() => null),
    pickVideoCodec('mp4', src.width, src.height, currentOutFps(src), bitrate).catch(() => null),
  ]);
  if (state.source !== src) return;
  state.availability = { webm: Boolean(webm), mp4: Boolean(mp4) };
  for (const btn of containerBtns) btn.disabled = !state.availability[btn.dataset.container];
  if (!state.availability[state.container]) {
    if (state.availability.webm) state.container = 'webm';
    else if (state.availability.mp4) state.container = 'mp4';
  }
  updateContainerUI();
  updateExportReady();
  updateEstimate();
}

/* -------------------------------------------------------------------------- */
/*  Renderer helpers                                                           */
/* -------------------------------------------------------------------------- */

function setBackendLabel() {
  const renderer = state.renderer;
  if (!renderer) return;
  if (renderer.isWebGL) {
    el.previewBackendText.textContent = 'WebGL2 shader engine';
    el.previewBackend.dataset.backend = 'webgl2';
    el.previewBackend.title = 'GLSL ES 3.00 exposure compositor with motion-vector warping.';
  } else {
    el.previewBackendText.textContent = 'Canvas 2D fallback';
    el.previewBackend.dataset.backend = '2d';
    el.previewBackend.title = 'WebGL2 is unavailable, so SilkFlow is approximating the blend with Canvas 2D compositing.';
  }
}

function previewMaxWidth() {
  if (state.previewQuality === 'high') return 1600;
  if (state.previewQuality === 'balanced') return 960;
  return PREVIEW_MAX_WIDTH;
}

function resizePreviewRenderer() {
  const src = state.source;
  const renderer = state.renderer;
  if (!src || !renderer) return;
  const scale = Math.min(1, previewMaxWidth() / Math.max(src.width, 1));
  renderer.resize(Math.max(2, Math.round(src.width * scale)), Math.max(2, Math.round(src.height * scale)));
}

/** Parameters passed to SilkRenderer.render for the current UI state. */
function renderParams(alpha) {
  const src = state.source;
  const outFps = currentOutFps(src);
  return {
    mode: state.mode,
    alpha,
    shutter: shutterFramesFromAngle(state.angle, src.fps, outFps),
    decay: state.decay,
    compare: state.compare,
    split: state.split,
  };
}

/** @param {number} alpha */
function renderProcessed(alpha) {
  if (!state.renderer || !state.source) return;
  state.renderer.render(renderParams(alpha));
}

/** Re-render the paused preview with the latest settings (no seeks). */
function refreshPausedRender() {
  if (!state.source || !state.renderer || state.playing || state.loading || state.exportRunning) return;
  if (state.mode === 'flow') state.renderer.ensureFlow();
  renderProcessed(state.pausedAlpha);
}

/* -------------------------------------------------------------------------- */
/*  Paused preview (frame-accurate)                                            */
/* -------------------------------------------------------------------------- */

let pausedRefreshBusy = false;
let pendingPausedFrame = null;
let pausedRenderToken = 0;

/** @param {number} frameIndex */
function requestPausedPreview(frameIndex) {
  const src = state.source;
  if (!src) return;
  const index = clamp(Math.round(frameIndex), 0, src.frameCount - 1);
  pendingPausedFrame = index;
  state.pausedFrame = index;
  const norm = src.frameCount > 1 ? index / (src.frameCount - 1) : 0;
  updatePausedTimeUI(index, norm);
  void drainPausedPreview();
}

/** @param {number} index @param {number} norm */
function updatePausedTimeUI(index, norm) {
  const src = state.source;
  if (!src) return;
  el.currentTime.textContent = formatTimecode(index / src.fps);
  el.timeline.value = String(Math.round(clamp(norm, 0, 1) * 1000));
  updateRangeFill(el.timeline, clamp(norm, 0, 1) * 100);
}

async function drainPausedPreview() {
  if (pausedRefreshBusy) return;
  pausedRefreshBusy = true;
  try {
    while (pendingPausedFrame !== null) {
      const src = state.source;
      if (!src || state.playing || state.loading || state.exportRunning) {
        pendingPausedFrame = null;
        break;
      }
      const target = pendingPausedFrame;
      pendingPausedFrame = null;
      const token = ++pausedRenderToken;
      await renderPausedFrameNow(target, token, src);
    }
  } finally {
    pausedRefreshBusy = false;
    if (pendingPausedFrame !== null && state.source && !state.playing && !state.loading && !state.exportRunning) {
      void drainPausedPreview();
    }
  }
}

/**
 * Decode source frame `index` (A) and, when available, the next one (B), then
 * render the frame halfway between them. The ring becomes [A, A, B], so flow
 * mode can compute A→B immediately.
 * @param {number} index
 * @param {number} token
 * @param {object} src
 */
async function renderPausedFrameNow(index, token, src) {
  const video = el.sourceVideo;
  const renderer = state.renderer;
  if (!video || !renderer) return;
  const i = clamp(Math.round(index), 0, src.frameCount - 1);
  const hasNext = i < src.frameCount - 1;
  const alpha = hasNext ? 0.5 : 0;

  try {
    await seekToFrame(video, frameMid(i, src), { presentTimeoutMs: 90 });
    if (token !== pausedRenderToken || state.playing || state.source !== src || state.loading || state.exportRunning) return;
    renderer.reset(video);

    if (hasNext) {
      await seekToFrame(video, frameMid(i + 1, src), { presentTimeoutMs: 90 });
      if (token !== pausedRenderToken || state.playing || state.source !== src || state.loading || state.exportRunning) return;
      renderer.pushFrame(video, { estimateFlow: state.mode === 'flow' });
    }
    if (state.mode === 'flow') renderer.ensureFlow();

    state.pausedFrame = i;
    state.pausedAlpha = alpha;
    renderProcessed(alpha);
    updatePausedTimeUI(i, src.frameCount > 1 ? i / (src.frameCount - 1) : 0);
    updateCadenceSummary();
    el.stageHint.textContent = hasNext
      ? `Showing the in-between · ½ frame ${i} → ${i + 1} at ${formatFps(currentOutFps(src))} fps`
      : 'Last source frame · press Restart or scrub back';
  } catch (error) {
    if (!isAbortError(error)) console.warn('[SilkFlow] Paused preview failed:', error);
  }
}

/* -------------------------------------------------------------------------- */
/*  Real-time playback                                                         */
/* -------------------------------------------------------------------------- */

let playbackRaf = null;
let rvfcId = null;

function registerPresentedFrameCallback() {
  const video = el.sourceVideo;
  if (state.playing === false || rvfcId !== null) return;
  if (typeof video.requestVideoFrameCallback !== 'function') return;
  rvfcId = video.requestVideoFrameCallback((_now, metadata) => {
    rvfcId = null;
    if (!state.playing) return;
    state.renderer?.pushFrame(video, { estimateFlow: state.mode === 'flow' });
    const presented = Number(metadata?.mediaTime);
    state.presentedTime = Number.isFinite(presented) ? presented : video.currentTime;
    state.presentedAt = performance.now();
    state.hasPresented = true;
    registerPresentedFrameCallback();
  });
}

function cancelPresentedFrameCallback() {
  const video = el.sourceVideo;
  if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
    try {
      video.cancelVideoFrameCallback(rvfcId);
    } catch {
      /* already fired */
    }
  }
  rvfcId = null;
}

function stopPlayback({ keepPendingPaused = false } = {}) {
  if (state.playing) {
    state.playing = false;
    cancelPresentedFrameCallback();
    if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
    playbackRaf = null;
    el.sourceVideo.pause();
  }
  if (!keepPendingPaused) {
    pendingPausedFrame = null;
    pausedRenderToken += 1;
  }
  syncPlayButton();
}

function playbackTick() {
  playbackRaf = null;
  const src = state.source;
  if (!state.playing || !src) return;
  const video = el.sourceVideo;
  const time = video.currentTime;

  if (video.ended || time >= src.duration - 0.002) {
    void finishPlaybackAtEnd();
    return;
  }

  let alpha = 1;
  if (state.hasPresented) {
    // Wall-clock anchor avoids media-clock jitter between presented frames.
    const wallElapsed = Math.max(0, (performance.now() - state.presentedAt) / 1000);
    const rate = video.playbackRate || 1;
    alpha = clamp(wallElapsed * rate * src.fps, 0, 1);
  }
  renderProcessed(alpha);

  el.currentTime.textContent = formatTimecode(time);
  const norm = clamp(time / src.duration, 0, 1);
  el.timeline.value = String(Math.round(norm * 1000));
  updateRangeFill(el.timeline, norm * 100);
  el.stageHint.textContent = `Live preview · ${formatFps(currentOutFps(src))} fps output from ${formatFps(src.fps)} fps source`;

  playbackRaf = requestAnimationFrame(playbackTick);
}

async function startPlayback() {
  const src = state.source;
  if (!src || state.loading || state.exportRunning || state.playing) return;
  const video = el.sourceVideo;

  state.playing = true;
  state.hasPresented = false;
  state.presentedAt = 0;
  pendingPausedFrame = null;
  pausedRenderToken += 1;
  syncPlayButton();
  el.stageHint.textContent = 'Buffering frames…';

  try {
    await seekToFrame(video, frameMid(state.pausedFrame, src), { presentTimeoutMs: 50 });
    if (!state.playing || state.source !== src || state.loading || state.exportRunning) return;
    state.renderer.reset(video);
    registerPresentedFrameCallback();
    await video.play();
    if (!state.playing) return;
    if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
    playbackRaf = requestAnimationFrame(playbackTick);
  } catch (error) {
    if (!isAbortError(error)) {
      console.warn('[SilkFlow] Playback failed:', error);
      toast('Playback could not start. Try scrubbing the timeline instead.', 'error');
    }
    state.playing = false;
    cancelPresentedFrameCallback();
    syncPlayButton();
    el.stageHint.textContent = 'Playback stopped';
  }
}

function pausePlayback() {
  if (!state.playing) return;
  const src = state.source;
  const time = el.sourceVideo.currentTime;
  stopPlayback({ keepPendingPaused: true });
  cancelPresentedFrameCallback();
  if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
  playbackRaf = null;
  if (!src) return;
  const frame = clamp(Math.floor(time * src.fps), 0, src.frameCount - 1);
  requestPausedPreview(frame);
}

async function finishPlaybackAtEnd() {
  const src = state.source;
  stopPlayback({ keepPendingPaused: true });
  cancelPresentedFrameCallback();
  if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
  playbackRaf = null;
  if (!src) return;
  if (state.loop) {
    // Seamless loop: jump back to the first frame and play through again.
    state.pausedFrame = 0;
    void startPlayback();
    return;
  }
  state.pausedFrame = src.frameCount - 1;
  requestPausedPreview(src.frameCount - 1);
}

/** Step the paused viewer by whole source frames (← / → or transport buttons). */
function stepFrame(delta) {
  const src = state.source;
  if (!src || state.loading || state.exportRunning) return;
  let base = state.pausedFrame;
  if (state.playing) {
    base = clamp(Math.floor(el.sourceVideo.currentTime * src.fps), 0, src.frameCount - 1);
    stopPlayback({ keepPendingPaused: true });
    cancelPresentedFrameCallback();
    if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
    playbackRaf = null;
  }
  const target = clamp(base + delta, 0, src.frameCount - 1);
  if (target !== base || state.playing) requestPausedPreview(target);
  else if (!state.playing) requestPausedPreview(target);
}

/** Toggle looping for preview playback (L or transport button). */
function toggleLoop() {
  if (!state.source) return;
  state.loop = !state.loop;
  syncLoopButton();
  toast(state.loop ? 'Preview playback will loop.' : 'Preview loop off.', 'info', 2200);
}

function togglePlayback() {
  if (!state.source || state.loading || state.exportRunning) return;
  if (state.playing) pausePlayback();
  else void startPlayback();
}

function restartPlayback() {
  const src = state.source;
  if (!src || state.loading || state.exportRunning) return;
  const wasPlaying = state.playing;
  stopPlayback();
  cancelPresentedFrameCallback();
  if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
  playbackRaf = null;
  state.pausedFrame = 0;
  if (wasPlaying) {
    void startPlayback();
  } else {
    requestPausedPreview(0);
  }
}

/* -------------------------------------------------------------------------- */
/*  Video element loading                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Attach an object URL to a <video> and resolve once the first frame is
 * decoded (`loadeddata`), or reject on media error / timeout / abort.
 * @param {HTMLVideoElement} video
 * @param {string} url
 * @param {AbortSignal} [signal]
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
function attachVideoSource(video, url, signal, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    let timer = null;
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onLoaded = () => settle(resolve);
    const onError = () => settle(reject, new Error(describeMediaError(video.error)));
    const onAbort = () => settle(reject, abortError());

    video.pause();
    video.removeAttribute('src');
    video.load();
    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = window.setTimeout(() => settle(reject, new Error('Timed out while opening the video.')), timeoutMs);
    video.src = url;
    video.load();
  });
}

/** @param {MediaError | null} error */
function describeMediaError(error) {
  switch (error?.code) {
    case 2:
      return 'A network error interrupted reading the video.';
    case 3:
      return 'The video data is corrupt or uses a codec this browser cannot decode.';
    case 4:
      return 'This browser cannot decode that video format. Try an MP4 (H.264) or WebM (VP9/VP8) file.';
    default:
      return 'This video could not be loaded. It may be corrupt or use an unsupported codec.';
  }
}

/** Empty the hidden decoder and release the current source clip. */
function releaseSource({ keepView = false } = {}) {
  endAnalyzing();
  stopPlayback();
  cancelPresentedFrameCallback();
  if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
  playbackRaf = null;
  pendingPausedFrame = null;
  pausedRenderToken += 1;

  const video = el.sourceVideo;
  video.pause();
  video.removeAttribute('src');
  video.load();

  if (state.source) {
    URL.revokeObjectURL(state.source.url);
    state.source = null;
  }
  state.availability = { webm: false, mp4: false };
  state.fpsHelpOverride = null;
  state.hasPresented = false;
  if (!keepView) resetControlsToEmpty();
}

/** Release the previous export download URL. */
function clearResult() {
  el.exportResult.hidden = true;
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = null;
  el.resultLink.href = '#';
}

/* -------------------------------------------------------------------------- */
/*  Load a user file or generated demo clip                                    */
/* -------------------------------------------------------------------------- */

/** @param {File} file */
async function handleFile(file) {
  if (!file) return;
  if (state.exportRunning) {
    toast('An export is running — cancel it or wait for it to finish before loading another clip.', 'warn');
    return;
  }
  if (state.loading || state.demoBusy) {
    toast('Still preparing the current clip — one moment.', 'warn');
    return;
  }
  if (!looksLikeVideo(file)) {
    const message = `“${file.name || 'That file'}” doesn't look like a video. Choose an MP4, WebM or MOV file.`;
    showDropError(message);
    toast(message, 'warn');
    return;
  }

  clearDropError();
  clearResult();
  setView('analyzing');
  releaseSource({ keepView: true });
  state.loading = true;
  setCadenceControlsEnabled(false);
  setStatus('loading', 'Reading clip');
  el.exportStatus.hidden = true;
  beginAnalyzing('Unwrapping frames…', `Reading ${file.name || 'your clip'} with the browser decoder.`);

  const controller = new AbortController();
  state.loadingController = controller;
  const url = URL.createObjectURL(file);
  const video = el.sourceVideo;

  try {
    await attachVideoSource(video, url, controller.signal);
    if (controller.signal.aborted) throw abortError();
    if (!video.videoWidth || !video.videoHeight) throw new Error('The file contains no video track SilkFlow can read.');
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      throw new Error('The clip duration could not be read. Try re-encoding it as a standard MP4.');
    }

    setAnalyzingProgress(0.24, 'Measuring the native frame cadence with rVFC…');
    const fpsInfo = await detectFps(video, {
      signal: controller.signal,
      maxFrames: 30,
      maxDurationMs: 2200,
      onProgress: ({ frames, target }) => {
        const done = target > 0 ? frames / target : 0;
        if (!controller.signal.aborted) setAnalyzingProgress(0.24 + 0.64 * clamp(done, 0, 1));
      },
    });
    if (controller.signal.aborted) throw abortError();
    setAnalyzingProgress(0.92, 'Polishing the first frame…');
    await seekToFrame(video, 0, { signal: controller.signal });
    if (controller.signal.aborted) throw abortError();

    const fps = fpsInfo.fps > 0 ? fpsInfo.fps : 30;
    const frameCount = Math.max(1, Math.round(video.duration * fps));
    /** @type {object} */
    const src = {
      file,
      url,
      name: file.name || 'clip',
      width: Math.round(video.videoWidth),
      height: Math.round(video.videoHeight),
      duration: video.duration,
      fps,
      frameCount,
      fpsInfo,
    };

    endAnalyzing();
    setAnalyzingProgress(1);
    state.source = src;
    state.pausedFrame = 0;
    state.pausedAlpha = frameCount > 1 ? 0.5 : 0;
    state.subframes = 2; // default to 3× native cadence (two inserted frames)
    state.targetFps = fps * 3;
    state.loading = false;
    state.loadingController = null;

    resizePreviewRenderer();
    applySourceToUI(src);
    setView('stage');
    requestPausedPreview(0);
    // Codec probing is independent of the first preview render.
    void probeAvailability(src).then(() => {
      if (state.source === src && state.availability[state.container] === false) {
        const msg = 'This browser has no usable WebCodecs encoder for this clip size — preview works, but export is unavailable.';
        el.exportNote.textContent = msg;
      }
    });
  } catch (error) {
    endAnalyzing();
    if (state.loadingController === controller) state.loadingController = null;
    URL.revokeObjectURL(url);
    if (state.source?.url === url) state.source = null;
    video.removeAttribute('src');
    video.load();
    state.loading = false;
    state.availability = { webm: false, mp4: false };
    resetControlsToEmpty();
    setView('empty');
    setStatus('error', 'Could not read clip');
    if (isAbortError(error)) {
      toast('Loading was cancelled.', 'info');
    } else {
      const message = error?.message || 'That video could not be loaded.';
      console.warn('[SilkFlow] Load failed:', error);
      showDropError(message);
      toast(message, 'error', 6000);
    }
  } finally {
    if (state.loadingController === controller) state.loadingController = null;
    if (state.loading) state.loading = false;
  }
}

/* -------------------------------------------------------------------------- */
/*  Demo clip generator                                                        */
/* -------------------------------------------------------------------------- */

async function handleDemo() {
  if (state.exportRunning) {
    toast('An export is running — cancel it or wait for it to finish before loading the demo.', 'warn');
    return;
  }
  if (state.loading || state.demoBusy) {
    toast('Still preparing a clip — one moment.', 'warn');
    return;
  }

  clearDropError();
  state.demoBusy = true;
  // While the demo synthesises, the previous clip (if any) is locked out.
  setCadenceControlsEnabled(false);
  el.replaceBtn.disabled = true;
  setView('analyzing');
  setStatus('loading', 'Generating demo');
  beginAnalyzing('Synthesising a demo reel…', 'Drawing 135 frames and encoding them locally — no downloads, no uploads.');

  try {
    const file = await generateDemoClip({
      onProgress: (progress) => {
        setAnalyzingProgress(clamp(progress, 0, 1) * 0.96, progress < 0.98 ? 'Drawing & encoding frames locally…' : 'Wrapping the demo clip…');
      },
    });
    endAnalyzing();
    state.demoBusy = false;
    await handleFile(file);
  } catch (error) {
    endAnalyzing();
    state.demoBusy = false;
    el.replaceBtn.disabled = false;
    if (state.source) {
      applySourceToUI(state.source);
      void probeAvailability(state.source);
      setView('stage');
      setStatus('ready', 'Clip ready');
      requestPausedPreview(state.pausedFrame);
    } else {
      setView('empty');
      setStatus('error', 'Demo unavailable');
    }
    const message = error?.message || 'The demo clip could not be generated in this browser.';
    console.warn('[SilkFlow] Demo generation failed:', error);
    if (!state.source) showDropError(message);
    toast(message, 'error', 6000);
  }
}

/* -------------------------------------------------------------------------- */
/*  Export pipeline                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Output dimensions must be even for H.264 / VP9 and must fit inside the
 * renderer's maximum texture / renderbuffer size.
 * @param {object} src
 * @param {SilkRenderer|null} renderer
 * @param {{width?:number,height?:number}} [requested]
 */
function computeOutputDimensions(src, renderer, requested = null) {
  return resolveOutputDimensions(src, requested, maxOutputSize(renderer));
}

/** @param {string} filename */
function triggerDownload(filename, url) {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function cancelExport() {
  if (!state.exportRunning || !state.exportController) return;
  el.cancelExportBtn.disabled = true;
  el.exportPhase.textContent = 'Cancelling…';
  el.exportEta.textContent = 'Stopping encoder';
  state.exportController.abort();
}

async function runExport() {
  const src = state.source;
  if (!src || state.exportRunning || state.loading) return;
  if (!hasWebCodecsEncoder()) {
    toast('WebCodecs video encoding is not available in this browser.', 'error');
    return;
  }
  if (!hasOutputChanges()) {
    toast('Nothing to export yet — add at least one sub-frame first.', 'warn');
    return;
  }
  if (!state.availability[state.container]) {
    toast(`No ${CONTAINER_INFO[state.container]?.label || ''} encoder is available in this browser. Try the other container.`, 'warn');
    return;
  }

  // Freeze every setting for the duration of this export.
  const outFps = currentOutFps(src);
  const subframes = state.subframes;
  const mode = state.mode;
  const decay = state.decay;
  const container = state.container;
  const quality = state.quality;
  const shutter = shutterFramesFromAngle(state.angle, src.fps, outFps);
  const outFrames = currentOutFrames(src);
  const intervals = Math.max(0, src.frameCount - 1);
  const plannedDims = resolveOutputDimensions(src, null, maxOutputSize(state.renderer));
  const plannedBitrate = computeBitrate(src, outFps, quality, plannedDims, state.videoBitrateKbps);
  const keepAudio = state.keepAudio;
  const audioBitrateKbps = state.audioBitrateKbps;
  const info = CONTAINER_INFO[container];
  const keyEvery = Math.max(1, Math.round(outFps * 2));

  if (src.frameCount < 2) {
    toast('This clip only has a single frame — there are no intervals to interpolate.', 'warn');
    return;
  }

  // Stop any preview playback; the stage stays paused behind the export UI.
  if (state.playing) {
    stopPlayback();
    cancelPresentedFrameCallback();
    if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
    playbackRaf = null;
  }
  pendingPausedFrame = null;
  pausedRenderToken += 1;

  clearResult();
  const controller = new AbortController();
  state.exportController = controller;
  state.exportRunning = true;
  const signal = controller.signal;
  const startedAt = performance.now();

  setExportModalCopy({
    stateLabel: 'Rendering',
    title: 'Rendering your video',
    desc: `${src.file?.name || src.name} → ${plannedDims.width}×${plannedDims.height} · ${formatFps(outFps)} fps · ${outFrames.toLocaleString('en-US')} frames · ${info.label} / ${info.codecLabel} · ${MODE_LABEL[mode] || 'Processed'}${keepAudio ? ' · audio' : ' · muted'}`,
  });
  el.exportStatus.hidden = false;
  el.exportResult.hidden = true;
  if (el.resultLink) el.resultLink.hidden = true;
  if (el.exportCloseBtn) {
    el.exportCloseBtn.hidden = true;
    el.exportCloseBtn.textContent = 'Done';
  }
  el.cancelExportBtn.hidden = false;
  el.cancelExportBtn.disabled = false;
  el.exportBtnLabel.textContent = 'Exporting…';
  el.exportBtn.disabled = true;
  el.exportBtnEta.textContent = 'Preparing…';
  el.etaBadge.textContent = 'ETA …';
  openExportModal();
  startStopwatch(startedAt);
  setStatus('exporting', 'Preparing export');

  let lastPaint = 0;
  /** @param {number} progress @param {string} phase @param {number|null} etaSeconds @param {boolean} [force] */
  const paint = (progress, phase, etaSeconds, force = false) => {
    const now = performance.now();
    if (!force && now - lastPaint < 75) return;
    lastPaint = now;
    if (etaSeconds === null) {
      updateExportProgressDom(progress, phase, 0);
      el.exportEta.textContent = progress < 0.999 ? 'Estimating…' : '—';
      if (!force) return;
    } else {
      updateExportProgressDom(progress, phase, etaSeconds);
    }
    if (progress < 1) {
      el.etaBadge.textContent = etaSeconds === null ? 'ETA …' : `ETA ${formatEta(etaSeconds)}`;
      el.exportBtnEta.textContent = etaSeconds === null ? 'Preparing…' : `≈ ${formatEta(etaSeconds)} left`;
      setStatus('exporting', `Rendering · ${Math.round(progress * 100)}%`);
    }
  };

  let exportRenderer = null;
  let exportVideo = null;
  let encoder = null;
  let frame = null;
  let muxer = null;
  let blob = null;
  let encoderError = null;
  let outcome = 'none';
  let outW = plannedDims.width;
  let outH = plannedDims.height;
  let bitrate = plannedBitrate;
  /** @type {null | {choice:any, buffer:AudioBuffer, channels:number, bitrate:number}} */
  let audioPlan = null;
  let audioStatus = keepAudio ? 'video only' : 'muted';
  let audioNote = null;

  try {
    paint(0, 'Preparing renderer…', null, true);
    el.exportEta.textContent = 'Estimating…';

    // Decode source audio first so a missing/unsupported track falls back to a
    // video-only export before any frames are rendered.
    if (keepAudio) {
      if (!hasAudioEncoder()) {
        audioStatus = 'video only';
        audioNote = 'No WebCodecs audio encoder is available — exported video only.';
      } else {
        paint(0.003, 'Decoding source audio…', null, true);
        el.exportEta.textContent = 'Estimating…';
        const audioSource = src.file || src.blob || null;
        let decoded = null;
        try {
          decoded = await decodeSourceAudio(audioSource);
        } catch (error) {
          if (signal.aborted || isAbortError(error)) throw error;
          decoded = null;
        }
        if (signal.aborted) throw abortError();
        if (decoded && decoded.duration > 0.002) {
          const channels = decoded.numberOfChannels === 1 ? 1 : 2;
          const choice = await pickAudioCodec(container, {
            channels,
            bitrate: audioBitrateKbps * 1000,
          });
          if (signal.aborted) throw abortError();
          if (choice) {
            audioPlan = { choice, buffer: decoded, channels, bitrate: audioBitrateKbps * 1000 };
            audioStatus = `${choice.label} audio`;
            if (choice.fallback) {
              audioNote = 'AAC encoding is unavailable in this browser — using Opus audio in the MP4 container.';
            }
          } else {
            audioStatus = 'video only';
            audioNote = `No ${container === 'mp4' ? 'AAC/Opus' : 'Opus'} audio encoder is available — exported video only.`;
          }
        } else {
          audioStatus = 'video only';
          audioNote = 'No decodable source audio track was found — exported video only.';
        }
      }
      if (signal.aborted) throw abortError();
    }

    const exportCanvas = document.createElement('canvas');
    exportRenderer = new SilkRenderer(exportCanvas, { preserveDrawingBuffer: true, preferWebGL: true });
    const dims = computeOutputDimensions(src, exportRenderer, { width: plannedDims.width, height: plannedDims.height });
    outW = dims.width;
    outH = dims.height;
    bitrate = computeBitrate(src, outFps, quality, dims, state.videoBitrateKbps);
    exportRenderer.resize(outW, outH);
    exportCanvas.width = outW;
    exportCanvas.height = outH;

    if (signal.aborted) throw abortError();
    paint(0.01, 'Choosing encoder…', null, true);
    const choice = await pickVideoCodec(container, outW, outH, outFps, bitrate);
    if (signal.aborted) throw abortError();
    if (!choice) {
      throw new Error(
        `No working ${info.label} (${info.codecLabel}) encoder was found for ${outW}×${outH} at ${formatFps(outFps)} fps in this browser.` +
          (container === 'mp4' ? ' Try WebM (VP9) instead.' : ''),
      );
    }

    const audioMuxConfig = audioPlan
      ? container === 'mp4'
        ? {
            codec: audioPlan.choice.muxerCodec,
            sampleRate: 48000,
            channels: audioPlan.channels,
            bitrate: audioPlan.bitrate,
          }
        : {
            codecId: 'A_OPUS',
            sampleRate: 48000,
            channels: audioPlan.channels,
            bitrate: audioPlan.bitrate,
          }
      : null;

    muxer =
      container === 'mp4'
        ? new MP4Muxer({ width: outW, height: outH, frameRate: outFps, audio: audioMuxConfig })
        : new WebMMuxer({ width: outW, height: outH, frameRate: outFps, codecId: choice.muxerCodec, audio: audioMuxConfig });

    encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        // EncodedVideoChunk has no close(); the muxer copies the bytes it needs.
        try {
          muxer.addChunk(chunk, metadata);
        } catch (error) {
          encoderError = error;
        }
      },
      error: (error) => {
        encoderError = error;
      },
    });
    encoder.configure(choice.config);

    // A detached, off-screen <video> decodes the source frames for export.
    exportVideo = document.createElement('video');
    exportVideo.className = 'source-video export-video';
    exportVideo.muted = true;
    exportVideo.playsInline = true;
    exportVideo.preload = 'auto';
    exportVideo.setAttribute('aria-hidden', 'true');
    exportVideo.tabIndex = -1;
    document.body.appendChild(exportVideo);

    paint(0.015, 'Opening source for export…', null, true);
    await attachVideoSource(exportVideo, src.url, signal);

    await seekToFrame(exportVideo, frameMid(0, src), { signal, presentTimeoutMs: 35 });
    if (signal.aborted) throw abortError();
    exportRenderer.reset(exportVideo);

    // Reserve room for audio encoding and muxing when audio will be written.
    const videoEnd = audioPlan ? 0.925 : 0.985;
    const etaTracker = createEtaTracker();
    let outIndex = 0;

    /** Render, encode, and release one output frame. */
    const emitFrame = async (alpha) => {
      if (signal.aborted) throw abortError();
      if (encoderError) throw encoderError;
      exportRenderer.render({ mode, alpha, shutter, decay, compare: false, split: 0.5 });
      const timestamp = Math.round((outIndex * 1_000_000) / outFps);
      const duration = Math.max(1, Math.round(1_000_000 / outFps));
      frame = new VideoFrame(exportCanvas, { timestamp, duration });
      const keyFrame = outIndex % keyEvery === 0;
      try {
        encoder.encode(frame, { keyFrame });
      } finally {
        frame.close();
        frame = null;
      }
      outIndex += 1;

      // Backpressure: never let more than a handful of frames queue up.
      while (encoder.encodeQueueSize > 6) {
        if (signal.aborted) throw abortError();
        if (encoderError) throw encoderError;
        await delay(2);
      }

      const videoFraction = outIndex / outFrames;
      const progress = 0.02 + (videoEnd - 0.02) * videoFraction;
      const elapsed = (performance.now() - startedAt) / 1000;
      const eta = etaTracker.update(videoFraction, elapsed);
      paint(progress, `Rendering & encoding · ${outIndex.toLocaleString('en-US')} / ${outFrames.toLocaleString('en-US')} frames`, eta, false);

      // Yield to the event loop regularly so Cancel and the progress bar stay live.
      if (outIndex % 2 === 0) {
        await delay(0);
        if (signal.aborted) throw abortError();
      }
    };

    for (let k = 0; k < intervals; k += 1) {
      if (signal.aborted) throw abortError();
      if (encoderError) throw encoderError;
      // Decode the B frame of interval k (source frame k+1) and slide the
      // three-frame ring: before [k-1, k, k+1], after [k, k+1, k+2].
      await seekToFrame(exportVideo, frameMid(k + 1, src), { signal, presentTimeoutMs: 35 });
      if (signal.aborted) throw abortError();
      exportRenderer.pushFrame(exportVideo, { estimateFlow: mode === 'flow' });
      for (let j = 0; j <= subframes; j += 1) {
        await emitFrame(j / (subframes + 1));
      }
    }
    // The very last output frame lands exactly on the final source frame.
    if (subframes > 0 || intervals > 0) await emitFrame(1);

    if (outIndex !== outFrames) {
      console.warn(`[SilkFlow] Frame count mismatch: rendered ${outIndex}, expected ${outFrames}.`);
    }
    if (signal.aborted) throw abortError();
    if (encoderError) throw encoderError;

    updateExportProgressDom(videoEnd + 0.002, 'Flushing encoder…', 0);
    el.exportEta.textContent = 'Flushing encoder…';
    el.etaBadge.textContent = 'Finalising';
    el.exportBtnEta.textContent = 'Flushing…';
    setStatus('exporting', 'Finalising export');
    await encoder.flush();
    if (signal.aborted) throw abortError();
    if (encoderError) throw encoderError;
    encoder.close();

    // Encode the source audio after the video pass. Chunks are buffered until
    // the encoder flushes cleanly, so a runtime audio failure can be discarded
    // without leaving a half-written audio track in the muxer.
    if (audioPlan) {
      if (signal.aborted) throw abortError();
      paint(videoEnd + 0.004, 'Encoding audio…', null, true);
      el.exportEta.textContent = 'Encoding audio…';
      const audioStart = performance.now();
      const audioTracker = createEtaTracker();
      let lastAudioPaint = 0;
      try {
        const encoded = await encodeAudioTrack(audioPlan.buffer, outFrames / outFps, audioPlan.choice, {
          signal,
          onProgress: (fraction) => {
            const now = performance.now();
            if (now - lastAudioPaint < 75 && fraction < 1) return;
            lastAudioPaint = now;
            const overall = videoEnd + 0.006 + 0.058 * fraction;
            const eta = audioTracker.update(fraction, (now - audioStart) / 1000);
            paint(overall, `Encoding audio · ${Math.round(fraction * 100)}%`, eta, false);
          },
        });
        if (signal.aborted) throw abortError();
        for (const item of encoded.chunks) muxer.addAudioChunk(item.chunk, item.metadata);
        audioStatus = encoded.fallback
          ? `${encoded.label} audio (AAC unavailable)`
          : `${encoded.label} audio`;
        if (encoded.fallback) {
          audioNote = 'AAC encoding is unavailable in this browser — using Opus audio in the MP4 container.';
        }
      } catch (audioError) {
        if (signal.aborted || isAbortError(audioError)) throw audioError;
        console.warn('[SilkFlow] Audio encoding failed; exporting video only:', audioError);
        audioStatus = 'video only';
        audioNote = `Audio encoding failed — exported video only (${audioError?.message || audioError}).`;
        toast(audioNote, 'warn', 5600);
      }
    }

    if (signal.aborted) throw abortError();
    paint(0.992, audioPlan ? 'Muxing audio & video…' : 'Writing container…', null, true);
    el.exportEta.textContent = 'Writing container…';
    el.etaBadge.textContent = 'Finalising';
    el.exportBtnEta.textContent = 'Writing…';
    setStatus('exporting', 'Writing container');
    blob = muxer.finalize();
    if (!blob || blob.size === 0) throw new Error('The encoder produced an empty file.');
    if (signal.aborted) throw abortError();

    const filename = `${baseName(src.file)}-silkflow-${formatFps(outFps)}fps-${mode}.${info.ext}`;
    const url = URL.createObjectURL(blob);
    state.resultUrl = url;
    const size = formatBytes(blob.size);
    const elapsed = (performance.now() - startedAt) / 1000;
    stopStopwatch(elapsed);

    outcome = 'success';
    paint(1, `Done — ${outFrames.toLocaleString('en-US')} frames at ${formatFps(outFps)} fps`, elapsed, true);
    el.exportEta.textContent = `Completed in ${formatStopwatch(elapsed)}`;
    el.etaBadge.textContent = 'Done';
    el.exportBtnEta.textContent = 'Ready to save';
    el.exportBtnLabel.textContent = 'Export video';
    el.resultTitle.textContent = 'Export ready';
    el.resultMeta.textContent = `${outW}×${outH} · ${outFrames.toLocaleString('en-US')} frames · ${size} · ${formatStopwatch(elapsed)} · ${audioStatus}`;
    el.resultMeta.title = audioNote ? `${filename}\n${audioNote}` : filename;
    el.resultLink.href = url;
    el.resultLink.download = filename;
    el.resultLink.hidden = false;
    el.exportResult.hidden = false;
    el.exportStatus.hidden = true;
    el.cancelExportBtn.hidden = true;
    el.exportCloseBtn.hidden = false;
    el.exportCloseBtn.textContent = 'Done';
    setExportModalCopy({
      stateLabel: 'Ready',
      title: 'Export ready',
      desc: `${filename} — the download has started automatically.${audioNote ? ` ${audioNote}` : ''}`,
    });
    setStatus('done', 'Export ready');
    triggerDownload(filename, url);
    window.setTimeout(() => {
      try {
        el.exportCloseBtn?.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }, 60);
    toast(`Export ready — ${filename} (${size}).`, 'ok', 5200);
  } catch (error) {
    const cancelled = signal.aborted || isAbortError(error);
    const elapsed = (performance.now() - startedAt) / 1000;
    stopStopwatch(elapsed);
    outcome = cancelled ? 'cancel' : 'error';
    if (cancelled) {
      paint(Math.max(0, state.exportFraction), 'Export cancelled', null, true);
      el.exportEta.textContent = 'No file was written';
      el.etaBadge.textContent = 'Cancelled';
      toast('Export cancelled — nothing was saved.', 'info');
    } else {
      const message = error?.message || String(error);
      console.error('[SilkFlow] Export failed:', error);
      paint(Math.max(0, state.exportFraction), `Export failed: ${message}`, null, true);
      el.exportEta.textContent = 'No file was written';
      el.etaBadge.textContent = 'Failed';
      el.exportStatus.hidden = true;
      el.exportResult.hidden = true;
      el.cancelExportBtn.hidden = true;
      el.exportCloseBtn.hidden = false;
      el.exportCloseBtn.textContent = 'Close';
      setExportModalCopy({ stateLabel: 'Failed', title: 'Export failed', desc: message });
      window.setTimeout(() => {
        try {
          el.exportCloseBtn?.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }, 60);
      toast(`Export failed: ${message}`, 'error', 6500);
    }
  } finally {
    stopStopwatch();
    if (frame) {
      try {
        frame.close();
      } catch {
        /* already closed */
      }
    }
    if (encoder) {
      try {
        if (encoder.state !== 'closed') encoder.close();
      } catch {
        /* ignore */
      }
    }
    if (exportRenderer) {
      try {
        exportRenderer.dispose();
      } catch {
        /* ignore */
      }
    }
    if (exportVideo) {
      exportVideo.pause();
      exportVideo.removeAttribute('src');
      exportVideo.load();
      exportVideo.remove();
    }

    state.exportRunning = false;
    state.exportController = null;
    el.cancelExportBtn.hidden = true;
    el.cancelExportBtn.disabled = false;
    el.exportBtnLabel.textContent = 'Export video';

    // Success and failure stay visible in the render window until dismissed;
    // a cancelled render simply closes it.
    if (outcome === 'cancel' || outcome === 'none') closeExportModal();

    if (outcome !== 'success') {
      // Restore status and the preflight estimate for the next attempt.
      if (state.source === src) setStatus('ready', 'Clip ready');
      el.exportBtnEta.textContent = '—';
      if (state.source === src) updateEstimate();
    }
    syncPlayButton();
    updateExportReady();
    if (state.source === src) requestPausedPreview(state.pausedFrame);
  }
}

/* -------------------------------------------------------------------------- */
/*  Events                                                                     */
/* -------------------------------------------------------------------------- */

function openFilePicker() {
  if (state.exportRunning) {
    toast('An export is running — cancel it or wait before loading another clip.', 'warn');
    return;
  }
  if (state.loading || state.demoBusy) {
    toast('Still preparing the current clip — one moment.', 'warn');
    return;
  }
  if (el.fileInput) {
    el.fileInput.value = '';
    el.fileInput.click();
  }
}

function bindEvents() {
  /* ---------- File input & dropzone -------------------------------------- */
  el.browseBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    openFilePicker();
  });
  el.replaceBtn?.addEventListener('click', () => openFilePicker());

  el.dropzone?.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('button, a, input')) return;
    openFilePicker();
  });
  el.dropzone?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.target instanceof Element && event.target.closest('button, a, input')) return;
    event.preventDefault();
    openFilePicker();
  });

  el.fileInput?.addEventListener('change', () => {
    const file = el.fileInput.files && el.fileInput.files[0];
    el.fileInput.value = '';
    if (file) void handleFile(file);
  });

  /* ---------- Drag & drop ------------------------------------------------- */
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  const canDrop = () => !state.exportRunning && !state.loading && !state.demoBusy;

  el.previewFrame?.addEventListener('dragenter', (event) => {
    if (!hasFiles(event) || !canDrop()) return;
    event.preventDefault();
    el.previewFrame.classList.add('is-dragover');
  });
  el.previewFrame?.addEventListener('dragover', (event) => {
    if (!hasFiles(event) || !canDrop()) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    el.previewFrame.classList.add('is-dragover');
  });
  el.previewFrame?.addEventListener('dragleave', (event) => {
    if (event.relatedTarget instanceof Node && el.previewFrame.contains(event.relatedTarget)) return;
    el.previewFrame.classList.remove('is-dragover');
  });
  el.previewFrame?.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    el.previewFrame.classList.remove('is-dragover');
    if (!canDrop()) {
      toast('An export is running — cancel it or wait before loading another clip.', 'warn');
      return;
    }
    const file = event.dataTransfer?.files?.[0];
    if (file) void handleFile(file);
  });
  // Never let a stray drop navigate the page away from the app.
  window.addEventListener('dragover', (event) => {
    if (hasFiles(event)) event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (hasFiles(event)) event.preventDefault();
  });

  /* ---------- Demo buttons ------------------------------------------------ */
  for (const button of demoButtons) {
    button.addEventListener('click', (event) => void handleDemo(event));
  }

  /* ---------- Cadence ----------------------------------------------------- */
  el.targetFps?.addEventListener('input', () => handleTargetFpsInput({ commit: false }));
  el.targetFps?.addEventListener('change', () => handleTargetFpsInput({ commit: true }));
  el.targetFps?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleTargetFpsInput({ commit: true });
      el.targetFps.blur();
    }
  });
  for (const chip of fpsChips) {
    chip.addEventListener('click', () => applyFpsPreset(Number(chip.dataset.fps)));
  }
  el.subMinus?.addEventListener('click', () => setSubframes(state.subframes - 1));
  el.subPlus?.addEventListener('click', () => setSubframes(state.subframes + 1));
  el.subInput?.addEventListener('input', () => handleSubInput({ commit: false }));
  el.subInput?.addEventListener('change', () => handleSubInput({ commit: true }));
  el.subInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleSubInput({ commit: true });
      el.subInput.blur();
    }
  });

  /* ---------- Blend mode / blur ------------------------------------------ */
  for (const radio of modeRadios) {
    radio.addEventListener('change', () => {
      if (radio.checked) setMode(radio.value);
    });
  }
  el.angleRange?.addEventListener('input', handleAngleInput);
  el.decayRange?.addEventListener('input', handleDecayInput);

  /* ---------- Export settings -------------------------------------------- */
  for (const btn of containerBtns) {
    btn.addEventListener('click', () => {
      if (btn.disabled || state.exportRunning) return;
      const container = btn.dataset.container;
      if (!state.availability[container]) {
        toast(`No ${CONTAINER_INFO[container]?.label || ''} encoder is available in this browser.`, 'warn');
        return;
      }
      state.container = container;
      updateContainerUI();
      updateEstimate();
    });
  }
  el.qualitySelect?.addEventListener('change', () => {
    if (state.exportRunning) return;
    state.quality = el.qualitySelect.value in QUALITY_FACTORS ? el.qualitySelect.value : 'high';
    if (el.settingsQuality) el.settingsQuality.value = state.quality;
    updateEstimate();
    updateSummaryFormat();
  });
  el.settingsQuality?.addEventListener('change', () => {
    if (state.exportRunning) return;
    state.quality = el.settingsQuality.value in QUALITY_FACTORS ? el.settingsQuality.value : 'high';
    if (el.qualitySelect) el.qualitySelect.value = state.quality;
    updateEstimate();
    updateSummaryFormat();
  });
  /* ---------- Resolution, bitrate & audio controls ----------------------- */
  const bindDimension = (axis, input) => {
    if (!input) return;
    input.addEventListener('input', () => {
      if (state.exportRunning) return;
      handleDimensionControl(axis, input);
    });
    input.addEventListener('change', () => {
      if (state.exportRunning) return;
      normalizeDimensionControl(axis, input);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        input.blur();
      }
    });
  };
  bindDimension('width', el.outWidth);
  bindDimension('height', el.outHeight);
  bindDimension('width', el.settingsWidth);
  bindDimension('height', el.settingsHeight);

  el.videoBitrate?.addEventListener('change', () => setVideoBitrate(el.videoBitrate.value));
  el.settingsVideoBitrate?.addEventListener('change', () => setVideoBitrate(el.settingsVideoBitrate.value));
  el.audioBitrate?.addEventListener('change', () => setAudioBitrate(el.audioBitrate.value));
  el.settingsAudioBitrate?.addEventListener('change', () => setAudioBitrate(el.settingsAudioBitrate.value));
  el.includeAudio?.addEventListener('change', () => setKeepAudio(el.includeAudio.value));
  el.settingsAudio?.addEventListener('change', () => setKeepAudio(el.settingsAudio.value));

  el.settingsPreview?.addEventListener('change', () => {
    state.previewQuality = ['high', 'balanced'].includes(el.settingsPreview.value) ? el.settingsPreview.value : 'auto';
    if (state.source && state.renderer) {
      resizePreviewRenderer();
      if (!state.playing) refreshPausedRender();
    }
  });

  /* ---------- Top menus --------------------------------------------------- */
  const menuTriggers = [el.menuFileBtn, el.menuSettingsBtn].filter(Boolean);
  const menuPopovers = [el.menuFile, el.menuSettings].filter(Boolean);
  const closeMenus = () => {
    for (const pop of menuPopovers) pop.hidden = true;
    for (const trigger of menuTriggers) trigger.setAttribute('aria-expanded', 'false');
  };
  const toggleMenu = (trigger, popover) => {
    if (!trigger || !popover) return;
    const willOpen = popover.hidden;
    closeMenus();
    if (willOpen) {
      popover.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
    }
  };
  el.menuFileBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleMenu(el.menuFileBtn, el.menuFile);
  });
  el.menuSettingsBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleMenu(el.menuSettingsBtn, el.menuSettings);
  });
  for (const pop of menuPopovers) pop.addEventListener('click', (event) => event.stopPropagation());
  document.addEventListener('click', closeMenus);
  el.menuOpenBtn?.addEventListener('click', () => {
    closeMenus();
    el.fileInput?.click();
  });
  el.menuExportBtn?.addEventListener('click', () => {
    closeMenus();
    if (el.exportBtn?.disabled) {
      toast(state.source ? 'Add at least one sub-frame to export.' : 'Load a clip to export.', 'warn');
      return;
    }
    void runExport();
  });
  el.menuCloseProjectBtn?.addEventListener('click', () => {
    closeMenus();
    if (state.exportRunning) {
      toast('Cancel the current export before closing the project.', 'warn');
      return;
    }
    clearResult();
    releaseSource();
    setView('empty');
    setStatus('idle', 'Waiting for a clip');
    toast('Project closed.', 'info', 1800);
  });
  for (const item of document.querySelectorAll('.menu-item')) {
    if (item.id !== 'menu-open-btn' && item.id !== 'menu-export-btn' && item.id !== 'menu-close-project-btn') {
      item.addEventListener('click', closeMenus);
    }
  }
  el.exportBtn?.addEventListener('click', () => void runExport());
  el.cancelExportBtn?.addEventListener('click', cancelExport);
  el.exportCloseBtn?.addEventListener('click', () => {
    if (!state.exportRunning) closeExportModal();
  });
  el.exportModal?.addEventListener('click', (event) => {
    if (state.exportRunning || !el.exportModal.classList.contains('is-open')) return;
    if (event.target === el.exportModal || event.target.classList?.contains('export-modal-backdrop')) {
      closeExportModal();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (menuPopovers.some((pop) => !pop.hidden)) {
        closeMenus();
        return;
      }
      if (!el.exportModal || el.exportModal.hidden || state.exportRunning) return;
      event.preventDefault();
      closeExportModal();
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    if (!mod || event.altKey) return;
    if (event.key.toLowerCase() === 'o') {
      event.preventDefault();
      if (!state.exportRunning && !state.loading) el.fileInput?.click();
    } else if (event.key.toLowerCase() === 'e') {
      event.preventDefault();
      if (!state.exportRunning && !el.exportBtn?.disabled) void runExport();
    }
  });

  /* ---------- Playback ---------------------------------------------------- */
  el.playBtn?.addEventListener('click', togglePlayback);
  el.restartBtn?.addEventListener('click', restartPlayback);
  el.prevFrameBtn?.addEventListener('click', () => stepFrame(-1));
  el.nextFrameBtn?.addEventListener('click', () => stepFrame(1));
  el.loopBtn?.addEventListener('click', toggleLoop);
  el.timeline?.addEventListener('input', () => {
    const src = state.source;
    if (!src || state.exportRunning || state.loading) return;
    const norm = clamp(Number(el.timeline.value) / 1000, 0, 1);
    if (state.playing) stopPlayback({ keepPendingPaused: true });
    cancelPresentedFrameCallback();
    if (playbackRaf !== null) cancelAnimationFrame(playbackRaf);
    playbackRaf = null;
    updateRangeFill(el.timeline, norm * 100);
    const frameIndex = Math.round(norm * (src.frameCount - 1));
    requestPausedPreview(frameIndex);
  });
  el.sourceVideo?.addEventListener('ended', () => {
    if (state.playing) void finishPlaybackAtEnd();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.playing) pausePlayback();
  });

  /* ---------- Compare / split -------------------------------------------- */
  el.compareToggle?.addEventListener('click', () => {
    if (state.exportRunning || !state.source) return;
    state.compare = !state.compare;
    updateCompareUI();
    if (!state.playing) refreshPausedRender();
  });
  el.splitRange?.addEventListener('input', () => {
    if (state.exportRunning) return;
    state.split = clamp(Number(el.splitRange.value) / 100, 0, 1);
    el.compareDivider.style.left = `${(state.split * 100).toFixed(2)}%`;
    if (!state.playing) refreshPausedRender();
  });

  /* ---------- Keyboard shortcuts ------------------------------------------ */
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (!state.source || state.loading || state.exportRunning) return;
    switch (event.key) {
      case ' ':
      case 'k':
      case 'K':
        event.preventDefault();
        togglePlayback();
        break;
      case 'ArrowLeft':
        event.preventDefault();
        stepFrame(-1);
        break;
      case 'ArrowRight':
        event.preventDefault();
        stepFrame(1);
        break;
      case 'Home':
        event.preventDefault();
        restartPlayback();
        break;
      case 's':
      case 'S':
        if (el.compareToggle && !el.compareToggle.disabled) {
          event.preventDefault();
          el.compareToggle.click();
        }
        break;
      case 'l':
      case 'L':
        event.preventDefault();
        toggleLoop();
        break;
      default:
        break;
    }
  });

  /* ---------- Cleanup on navigation -------------------------------------- */
  window.addEventListener('pagehide', () => {
    if (state.exportController) state.exportController.abort();
    clearResult();
    if (state.source) {
      URL.revokeObjectURL(state.source.url);
      state.source = null;
    }
    try {
      state.renderer?.dispose();
    } catch {
      /* context may already be gone */
    }
  });
}

/* -------------------------------------------------------------------------- */
/*  Boot                                                                       */
/* -------------------------------------------------------------------------- */

function boot() {
  if (!el.previewCanvas) return;

  // Primary preview renderer. If WebGL2 shader setup fails, SilkRenderer swaps
  // in a fresh canvas for its Canvas 2D fallback — re-query it afterwards.
  state.renderer = new SilkRenderer(el.previewCanvas, { preserveDrawingBuffer: false, preferWebGL: true });
  el.previewCanvas = state.renderer.canvas;
  el.previewCanvas.classList.add('preview-canvas');
  if (!el.previewCanvas.isConnected) el.stage.prepend(el.previewCanvas);
  setBackendLabel();

  bindEvents();
  resetControlsToEmpty();
  syncExportOptionControls();
  updateModeUI({ rerender: false });
  updateAngleUI({ rerender: false });
  updateDecayUI({ rerender: false });
  updateCompareUI();
  updateContainerUI();

  // Show the current ETA estimate formula worth: refresh on resize is not
  // needed (the drawing buffer has a fixed source-based resolution).
  setView('empty');

  // Landing page's “Try a demo clip” CTA links to studio.html?demo=1, which
  // kicks off local demo generation as soon as the workspace is ready.
  let autoDemo = false;
  try {
    autoDemo = new URLSearchParams(window.location.search).get('demo') === '1';
  } catch {
    autoDemo = false;
  }
  if (autoDemo) window.setTimeout(() => void handleDemo(), 180);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}


