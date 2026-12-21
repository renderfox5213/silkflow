/**
 * audio.js — browser-side source-audio decoding and WebCodecs audio encoding.
 *
 * The studio keeps audio entirely on-device: the source file's audio track is
 * decoded with the Web Audio API, trimmed or silence-padded to the exported
 * video duration, and encoded with WebCodecs `AudioEncoder` into chunks that
 * the WebM / MP4 muxers interleave with the video track.
 *
 * WebM uses Opus. MP4 prefers AAC-LC (`mp4a.40.2`) and falls back to Opus in
 * MP4 when the browser has no AAC encoder, with a visible note in the UI.
 */

export const AUDIO_ENCODE_RATE = 48000;
const ENCODE_CHUNK_FRAMES = 1024;

/** @returns {DOMException} */
function abortError() {
  return new DOMException('The audio operation was aborted.', 'AbortError');
}

/** @param {unknown} error */
function isAbortError(error) {
  return Boolean(error) && /** @type {any} */ (error).name === 'AbortError';
}

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {unknown} value @returns {Uint8Array|null} */
function toBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

/** @param {unknown} value @returns {Uint8Array|null} */
function copyBytes(value) {
  const bytes = toBytes(value);
  if (!bytes) return null;
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
}

/** @returns {boolean} */
export function hasAudioEncoder() {
  return typeof globalThis.AudioEncoder !== 'undefined' && typeof globalThis.AudioData !== 'undefined';
}

/**
 * Probe which WebCodecs audio codec to use for a container.
 * MP4 prefers AAC-LC and falls back to Opus; WebM always uses Opus.
 *
 * @param {'webm'|'mp4'} container
 * @param {object} options
 * @param {number} options.channels
 * @param {number} [options.bitrate=160000]
 * @returns {Promise<null | {codec:string,label:string,muxerCodec:'aac'|'opus',config:AudioEncoderConfig,fallback:boolean}>}
 */
export async function pickAudioCodec(container, { channels, bitrate = 160000 } = {}) {
  if (!hasAudioEncoder()) return null;
  const ch = Math.max(1, Math.min(2, Math.round(channels || 2)));
  const safeBitrate = Math.max(16_000, Math.min(512_000, Math.round(bitrate || 160000)));
  const candidates =
    container === 'mp4'
      ? [
          { codec: 'mp4a.40.2', label: 'AAC-LC', muxerCodec: 'aac', fallback: false },
          { codec: 'opus', label: 'Opus', muxerCodec: 'opus', fallback: true },
        ]
      : [{ codec: 'opus', label: 'Opus', muxerCodec: 'opus', fallback: false }];

  for (const candidate of candidates) {
    const config = {
      codec: candidate.codec,
      sampleRate: AUDIO_ENCODE_RATE,
      numberOfChannels: ch,
      bitrate: safeBitrate,
    };
    try {
      const support = await AudioEncoder.isConfigSupported(config);
      if (support?.supported) {
        return {
          codec: candidate.codec,
          label: candidate.label,
          muxerCodec: /** @type {'aac'|'opus'} */ (candidate.muxerCodec),
          config,
          fallback: candidate.fallback,
        };
      }
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/** Build an offscreen context used only for decodeAudioData resampling. */
function createDecodeContext() {
  const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (Offline) {
    try {
      return new Offline(1, 1, AUDIO_ENCODE_RATE);
    } catch {
      /* fall through */
    }
  }
  const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (Ctx) {
    try {
      return new Ctx({ sampleRate: AUDIO_ENCODE_RATE });
    } catch {
      try {
        return new Ctx();
      } catch {
        /* unavailable */
      }
    }
  }
  return null;
}

/**
 * Decode the audio track of a video/audio file with the Web Audio API.
 * Returns null when the file has no decodable audio (or the browser cannot
 * decode it); callers fall back to a video-only export.
 *
 * @param {Blob|File} file
 * @returns {Promise<AudioBuffer|null>}
 */
export async function decodeSourceAudio(file) {
  if (!file || typeof file.arrayBuffer !== 'function') return null;
  const context = createDecodeContext();
  if (!context || typeof context.decodeAudioData !== 'function') return null;
  try {
    const raw = await file.arrayBuffer();
    if (!raw || raw.byteLength === 0) return null;
    const buffer = await context.decodeAudioData(raw.slice(0));
    if (!buffer || !Number.isFinite(buffer.duration) || buffer.duration <= 0) return null;
    return buffer;
  } catch (error) {
    if (isAbortError(error)) throw error;
    return null;
  } finally {
    const isOffline =
      typeof OfflineAudioContext !== 'undefined' && context instanceof OfflineAudioContext;
    if (context && typeof context.close === 'function' && !isOffline) {
      try {
        await context.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Prepare planar channel data at 48 kHz, trimmed or silence-padded to the
 * target duration.
 * @param {AudioBuffer} audioBuffer
 * @param {number} targetDuration seconds
 */
function preparePlanarChannels(audioBuffer, targetDuration) {
  const sourceChannels = Math.max(1, audioBuffer.numberOfChannels);
  const numChannels = sourceChannels === 1 ? 1 : 2;
  const targetFrames = Math.max(1, Math.round(Math.max(0.001, targetDuration) * AUDIO_ENCODE_RATE));

  // Use the first stereo pair for multichannel sources (channel order starts
  // with L/R in standard layouts), or the mono channel.
  const source = [];
  for (let c = 0; c < numChannels; c += 1) {
    source.push(audioBuffer.getChannelData(Math.min(c, sourceChannels - 1)));
  }

  const sourceRate = audioBuffer.sampleRate || AUDIO_ENCODE_RATE;
  if (sourceRate === AUDIO_ENCODE_RATE) {
    const out = [];
    for (let c = 0; c < numChannels; c += 1) {
      const channel = new Float32Array(targetFrames);
      const src = source[c];
      channel.set(src.subarray(0, Math.min(src.length, targetFrames)));
      out.push(channel);
    }
    return { channels: out, numChannels, targetFrames };
  }

  // Linear resample when decodeAudioData did not already resample to 48 kHz.
  const ratio = sourceRate / AUDIO_ENCODE_RATE;
  const out = [];
  for (let c = 0; c < numChannels; c += 1) {
    const src = source[c];
    const channel = new Float32Array(targetFrames);
    const srcLength = src.length;
    for (let i = 0; i < targetFrames; i += 1) {
      const position = i * ratio;
      if (position >= srcLength - 1) {
        if (position >= srcLength) break;
        channel[i] = src[srcLength - 1] || 0;
        continue;
      }
      const index = Math.floor(position);
      const fraction = position - index;
      const a = src[index] || 0;
      const b = src[index + 1] || 0;
      channel[i] = a + (b - a) * fraction;
    }
    out.push(channel);
  }
  return { channels: out, numChannels, targetFrames };
}

/**
 * Encode an AudioBuffer into WebCodecs EncodedAudioChunks for the chosen
 * codec, trimming or silence-padding it to exactly `targetDuration` seconds.
 *
 * Chunks are collected and only returned after the encoder flushes cleanly,
 * so a failed audio encode can be discarded without corrupting the muxer.
 *
 * @param {AudioBuffer} audioBuffer
 * @param {number} targetDuration seconds
 * @param {Awaited<ReturnType<typeof pickAudioCodec>>} choice
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {(fraction:number) => void} [options.onProgress]
 * @returns {Promise<{chunks: Array<{chunk:EncodedAudioChunk, metadata:any}>, description:Uint8Array|null, sampleRate:number, channels:number, codec:string, label:string, muxerCodec:'aac'|'opus', fallback:boolean, bitrate:number}>}
 */
export async function encodeAudioTrack(audioBuffer, targetDuration, choice, { signal, onProgress } = {}) {
  if (!choice || !hasAudioEncoder()) throw new Error('No audio encoder is available in this browser.');
  if (signal?.aborted) throw abortError();

  const { channels, numChannels, targetFrames } = preparePlanarChannels(audioBuffer, targetDuration);
  /** @type {Array<{chunk:EncodedAudioChunk, metadata:any}>} */
  const chunks = [];
  /** @type {Uint8Array|null} */
  let description = null;
  let encoderError = null;

  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      const desc = copyBytes(metadata?.decoderConfig?.description);
      if (desc && !description) description = desc;
      const normalized = {
        decoderConfig: {
          ...(metadata?.decoderConfig || {}),
          codec: choice.codec,
          sampleRate: AUDIO_ENCODE_RATE,
          numberOfChannels: numChannels,
          description: desc || description || undefined,
        },
      };
      chunks.push({ chunk, metadata: normalized });
    },
    error: (error) => {
      encoderError = error;
    },
  });

  let finished = false;
  try {
    encoder.configure(choice.config);
    let lastReported = -1;
    for (let start = 0; start < targetFrames; start += ENCODE_CHUNK_FRAMES) {
      if (signal?.aborted) throw abortError();
      if (encoderError) throw encoderError;
      const frames = Math.min(ENCODE_CHUNK_FRAMES, targetFrames - start);
      const planar = new Float32Array(frames * numChannels);
      for (let c = 0; c < numChannels; c += 1) {
        planar.set(channels[c].subarray(start, start + frames), c * frames);
      }
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: AUDIO_ENCODE_RATE,
        numberOfFrames: frames,
        numberOfChannels: numChannels,
        timestamp: Math.round((start * 1_000_000) / AUDIO_ENCODE_RATE),
        data: planar,
      });
      try {
        encoder.encode(audioData);
      } finally {
        audioData.close();
      }

      while (encoder.encodeQueueSize > 8) {
        if (signal?.aborted) throw abortError();
        if (encoderError) throw encoderError;
        await delay(1);
      }

      const fraction = (start + frames) / targetFrames;
      if (onProgress && (fraction >= lastReported + 0.02 || fraction >= 1)) {
        lastReported = fraction;
        onProgress(Math.min(1, fraction));
      }
      if ((start / ENCODE_CHUNK_FRAMES) % 4 === 0) await delay(0);
    }

    if (signal?.aborted) throw abortError();
    if (encoderError) throw encoderError;
    await encoder.flush();
    if (signal?.aborted) throw abortError();
    if (encoderError) throw encoderError;
    onProgress?.(1);
    finished = true;
    return {
      chunks,
      description,
      sampleRate: AUDIO_ENCODE_RATE,
      channels: numChannels,
      codec: choice.codec,
      label: choice.label,
      muxerCodec: choice.muxerCodec,
      fallback: choice.fallback,
      bitrate: choice.config.bitrate,
    };
  } finally {
    try {
      if (encoder.state !== 'closed') encoder.close();
    } catch {
      /* already closed */
    }
    void finished;
  }
}
