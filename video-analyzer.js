/**
 * video-analyzer.js — metadata, frame-cadence detection and frame-accurate
 * seeking for SilkFlow's source <video> element.
 *
 * There is no demuxer in the browser, so SilkFlow uses the browser's own
 * decoder through HTMLVideoElement:
 *
 *   • FPS detection  → `requestVideoFrameCallback()` exposes each presented
 *                      frame's media timestamp. We play a short muted burst and
 *                      measure the median mediaTime delta per presented frame.
 *   • Frame capture  → the exporter seeks to the midpoint of each source frame
 *                      and waits for `seeked` + the next presented frame.
 *
 * Everything here is transport-agnostic: it works the same for MP4, WebM and
 * MOV inputs as long as the browser can decode them.
 */

/** Frame rates that cameras, phones and NLEs actually use. */
export const COMMON_FPS = [
  23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 119.88, 120, 144, 240,
];

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** @returns {DOMException} */
function abortError() {
  return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Snap a measured frame rate to the nearest standard cadence when it is within
 * 0.4 %. This turns noisy measurements like 29.9631 into 29.97 or 30.
 *
 * @param {number} rawFps
 * @returns {{fps: number, snapped: boolean}}
 */
export function snapFps(rawFps) {
  if (!Number.isFinite(rawFps) || rawFps <= 0) return { fps: 30, snapped: false };
  let best = null;
  let bestDiff = Infinity;
  for (const candidate of COMMON_FPS) {
    const diff = Math.abs(rawFps - candidate) / candidate;
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  if (best !== null && bestDiff <= 0.004) {
    return { fps: best, snapped: Math.abs(best - rawFps) > 0.005 };
  }
  // Unusual cadence (e.g. 15, 32, 75 fps): keep three decimals of precision.
  return { fps: Math.round(rawFps * 1000) / 1000, snapped: false };
}

/**
 * Format an FPS value without trailing zeros: 30 → "30", 29.97 → "29.97".
 * @param {number} fps
 * @returns {string}
 */
export function formatFps(fps) {
  if (!Number.isFinite(fps)) return '—';
  return String(Math.round(fps * 1000) / 1000);
}

/**
 * Preview timecode: "M:SS.CC" (centiseconds).
 * @param {number} seconds
 * @returns {string}
 */
export function formatTimecode(seconds) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalCentis = Math.floor(safe * 100);
  const minutes = Math.floor(totalCentis / 6000);
  const secs = Math.floor((totalCentis % 6000) / 100);
  const centis = totalCentis % 100;
  return `${minutes}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

/**
 * Human ETA / duration: "0:42", "2:07", or "1:02:09".
 * @param {number} seconds
 * @returns {string}
 */
export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

/**
 * Wait for the browser to present a frame (or resolve after `timeoutMs`).
 * Used after seeks, where `seeked` guarantees decoding finished but a paint
 * (and therefore `drawImage` / texture upload of fresh pixels) may still be
 * one task away.
 *
 * @param {HTMLVideoElement} video
 * @param {number} [timeoutMs=90]
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function waitForPresentedFrame(video, timeoutMs = 90, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    let rvfcId = null;
    let timer = null;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try {
          video.cancelVideoFrameCallback(rvfcId);
        } catch {
          /* the callback already fired */
        }
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(finish, timeoutMs);

    if (typeof video.requestVideoFrameCallback === 'function' && video.readyState >= 2) {
      rvfcId = video.requestVideoFrameCallback(() => {
        rvfcId = null;
        finish();
      });
    } else {
      // Fall back to the next animation frame when rVFC is unavailable.
      requestAnimationFrame(finish);
    }
  });
}

/**
 * Deterministically seek a video element and wait until the target frame can
 * be drawn. Resolves after `seeked` plus a fresh presented frame (or a short
 * safety timeout on browsers where rVFC does not fire while paused).
 *
 * @param {HTMLVideoElement} video
 * @param {number} time target time in seconds
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.presentTimeoutMs=90] fallback if no frame callback arrives
 * @param {number} [options.hardTimeoutMs=1500] final safety net
 * @returns {Promise<void>}
 */
export function seekToFrame(video, time, { signal, presentTimeoutMs = 90, hardTimeoutMs = 1500 } = {}) {
  if (signal?.aborted) return Promise.reject(abortError());

  const duration = Number.isFinite(video.duration) ? video.duration : time;
  const target = clamp(time, 0, Math.max(0, duration - 0.001));

  // Seeking to the current position may not emit `seeked`; just make sure a
  // frame is available and return.
  if (!video.seeking && Math.abs(video.currentTime - target) < 1e-4 && video.readyState >= 2) {
    return waitForPresentedFrame(video, Math.min(presentTimeoutMs, 60), signal);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let rvfcId = null;
    let presentTimer = null;
    let hardTimer = null;

    const cleanup = () => {
      clearTimeout(presentTimer);
      clearTimeout(hardTimer);
      video.removeEventListener('seeked', onSeeked);
      signal?.removeEventListener('abort', onAbort);
      if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try {
          video.cancelVideoFrameCallback(rvfcId);
        } catch {
          /* the callback already fired */
        }
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => fail(abortError());

    const awaitPresentation = () => {
      if (settled) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        rvfcId = video.requestVideoFrameCallback(() => {
          rvfcId = null;
          finish();
        });
        presentTimer = setTimeout(finish, presentTimeoutMs);
      } else {
        requestAnimationFrame(finish);
      }
    };

    const onSeeked = () => {
      if (settled) return;
      if (video.readyState >= 2) awaitPresentation();
      else video.addEventListener('loadeddata', awaitPresentation, { once: true });
    };

    video.addEventListener('seeked', onSeeked, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    hardTimer = setTimeout(finish, hardTimeoutMs);

    try {
      video.currentTime = target;
    } catch (error) {
      fail(error);
      return;
    }

    // If the assignment was a no-op (same time, not seeking), run the
    // presentation wait on the next microtask.
    queueMicrotask(() => {
      if (!settled && !video.seeking && Math.abs(video.currentTime - target) < 1e-4) {
        awaitPresentation();
      }
    });
  });
}

/**
 * Measure a video's native frame rate by inspecting `requestVideoFrameCallback`
 * metadata during a brief muted play.
 *
 * Math
 * ----
 * For consecutive presented frames i and i−1:
 *
 *     Δt = mediaTime_i − mediaTime_{i−1}
 *     Δp = presentedFrames_i − presentedFrames_{i−1}
 *     period_i = Δt / Δp          (seconds per source frame)
 *
 * When the compositor skips a callback, Δp > 1, so dividing by Δp keeps the
 * estimate unbiased. The median period gives the frame rate; the 10th–90th
 * percentile spread tells us whether the clip is variable frame rate (VFR).
 *
 * @param {HTMLVideoElement} video a loaded, paused video element
 * @param {object} [options]
 * @param {number} [options.maxFrames=30] frames to sample before stopping
 * @param {number} [options.maxDurationMs=2200] wall-clock cap for sampling
 * @param {AbortSignal} [options.signal]
 * @param {(progress: {frames: number, target: number, mediaTime: number}) => void} [options.onProgress]
 * @returns {Promise<{
 *   fps: number, rawFps: number, detected: boolean, variable: boolean,
 *   stability: number, confidence: number, sampleCount: number,
 *   method: 'requestVideoFrameCallback' | 'fallback', note: string
 * }>}
 */
export async function detectFps(video, { maxFrames = 30, maxDurationMs = 2200, signal, onProgress } = {}) {
  const fallback = (note, sampleCount = 0) => ({
    fps: 30,
    rawFps: 30,
    detected: false,
    variable: false,
    stability: 0,
    confidence: 0,
    sampleCount,
    method: 'fallback',
    note,
  });

  if (typeof video.requestVideoFrameCallback !== 'function') {
    return fallback('Frame-callback inspection is not supported in this browser; assuming 30 fps.');
  }
  if (signal?.aborted) throw abortError();

  const previousMuted = video.muted;
  video.pause();
  video.muted = true;

  /** @type {Array<{mediaTime: number, presentedFrames: number, now: number}>} */
  const samples = [];

  try {
    // Start from the very first frame so the sample is representative.
    if (Math.abs(video.currentTime) > 1e-4) {
      await seekToFrame(video, 0, { signal });
    } else {
      await waitForPresentedFrame(video, 80, signal).catch(() => {});
    }
    if (signal?.aborted) throw abortError();

    /** @type {'enough' | 'timeout' | 'ended' | 'aborted' | 'play-rejected'} */
    const reason = await new Promise((resolve) => {
      let finished = false;
      let rvfcId = null;
      let overallTimer = null;

      const finish = (why) => {
        if (finished) return;
        finished = true;
        clearTimeout(overallTimer);
        video.removeEventListener('ended', onEnded);
        signal?.removeEventListener('abort', onAbort);
        if (rvfcId !== null) {
          try {
            video.cancelVideoFrameCallback(rvfcId);
          } catch {
            /* already fired */
          }
        }
        video.pause();
        resolve(why);
      };

      const onAbort = () => finish('aborted');
      const onEnded = () => finish('ended');

      const onFrame = (_now, metadata) => {
        if (finished) return;
        const previous = samples[samples.length - 1];
        // Some browsers deliver a duplicate callback for the same frame.
        if (!previous || metadata.mediaTime !== previous.mediaTime) {
          samples.push({
            mediaTime: metadata.mediaTime,
            presentedFrames: metadata.presentedFrames,
            now: _now,
          });
          onProgress?.({ frames: samples.length, target: maxFrames, mediaTime: metadata.mediaTime });
        }
        const nearEnd = Number.isFinite(video.duration) && metadata.mediaTime >= video.duration - 0.02;
        if (samples.length >= maxFrames || nearEnd) {
          finish('enough');
          return;
        }
        rvfcId = video.requestVideoFrameCallback(onFrame);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      video.addEventListener('ended', onEnded, { once: true });
      overallTimer = setTimeout(() => finish('timeout'), maxDurationMs);

      rvfcId = video.requestVideoFrameCallback(onFrame);
      const playResult = video.play();
      if (playResult && typeof playResult.catch === 'function') {
        playResult.catch(() => finish('play-rejected'));
      }
    });

    if (reason === 'aborted') throw abortError();

    if (samples.length < 3) {
      return fallback('Could not sample enough frames to measure cadence; assuming 30 fps.', samples.length);
    }

    // --- Per-frame periods ------------------------------------------------
    /** @type {number[]} */
    const periods = [];
    for (let i = 1; i < samples.length; i += 1) {
      const dt = samples[i].mediaTime - samples[i - 1].mediaTime;
      const dp = Math.max(1, samples[i].presentedFrames - samples[i - 1].presentedFrames);
      if (dt > 0.0002) periods.push(dt / dp);
    }
    if (periods.length < 2) {
      return fallback('Frame timestamps were too irregular to measure cadence; assuming 30 fps.', samples.length);
    }

    periods.sort((a, b) => a - b);
    const quantile = (q) => {
      const position = (periods.length - 1) * q;
      const lower = Math.floor(position);
      const upper = Math.ceil(position);
      const weight = position - lower;
      return periods[lower] * (1 - weight) + periods[upper] * weight;
    };
    const medianPeriod = quantile(0.5);
    if (!Number.isFinite(medianPeriod) || medianPeriod <= 0) {
      return fallback('Frame timestamps were not usable; assuming 30 fps.', samples.length);
    }

    const rawFps = 1 / medianPeriod;
    const p10 = quantile(0.1);
    const p90 = quantile(0.9);
    const spread = (p90 - p10) / medianPeriod;

    const { fps, snapped } = snapFps(rawFps);
    const variable = spread > 0.06;
    const stability = clamp(1 - spread * 2.2, 0, 1);
    const confidence = clamp(stability * Math.min(1, periods.length / 10), 0, 1);

    let note = `Detected ${formatFps(fps)} fps from ${periods.length + 1} presented frames.`;
    if (variable) note = `Irregular frame timing detected (${formatFps(fps)} fps average). Export assumes a constant cadence.`;
    else if (snapped) note = `Measured ${rawFps.toFixed(3)} fps; snapped to standard ${formatFps(fps)} fps.`;

    return {
      fps,
      rawFps,
      detected: true,
      variable,
      stability,
      confidence,
      sampleCount: samples.length,
      method: 'requestVideoFrameCallback',
      note,
    };
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return fallback('Cadence detection failed; assuming 30 fps.');
  } finally {
    video.pause();
    video.muted = previousMuted;
  }
}
