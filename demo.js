/**
 * demo.js — synthesises a short, motion-rich clip entirely in the browser.
 *
 * The demo exists so visitors can feel frame interpolation and motion blur
 * without hunting for an MP4 first. Frames are drawn on a Canvas 2D timeline,
 * encoded with WebCodecs, and wrapped by the same WebM / MP4 muxers used by
 * real exports. Prefers MP4 (H.264) and falls back to WebM (VP9) when the
 * browser has no H.264 encoder.
 */

import { WebMMuxer, MP4Muxer, pickVideoCodec, CONTAINER_INFO } from './muxer.js';

const DEMO_WIDTH = 1280;
const DEMO_HEIGHT = 720;
const DEMO_FPS = 30;
const DEMO_DURATION = 4.5;
const DEMO_BITRATE = 6_500_000;

/** @returns {DOMException} */
function abortError() {
  return new DOMException('Demo generation was cancelled.', 'AbortError');
}

/**
 * @param {number} x
 * @param {number} y
 * @param {number} radius
 * @param {string} inner
 * @param {string} outer
 * @param {number} alpha
 */
function glowOrb(ctx, x, y, radius, inner, outer, alpha = 1) {
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
  gradient.addColorStop(0, inner);
  gradient.addColorStop(0.35, outer);
  gradient.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.globalAlpha = alpha;
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
}

/**
 * Draw one synthetic frame of the demo reel.
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} time seconds
 */
function drawDemoFrame(ctx, time) {
  const W = DEMO_WIDTH;
  const H = DEMO_HEIGHT;
  const cx = W / 2;
  const cy = H / 2;

  // ── Backdrop ────────────────────────────────────────────────────────────
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#07070c');
  bg.addColorStop(0.5, '#0e0b17');
  bg.addColorStop(1, '#07101b');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Slow ambient glows.
  glowOrb(ctx, 260 + Math.sin(time * 0.5) * 60, 160, 520, 'rgba(255,120,60,0.22)', 'rgba(255,120,60,0.06)');
  glowOrb(ctx, 1040 + Math.cos(time * 0.4) * 60, 600, 560, 'rgba(90,110,255,0.24)', 'rgba(90,110,255,0.06)');

  // Dot lattice.
  ctx.save();
  for (let gy = 0; gy < 18; gy += 1) {
    for (let gx = 0; gx < 32; gx += 1) {
      const px = (gx + 0.5) * (W / 32);
      const py = (gy + 0.5) * (H / 18) + Math.sin(gx * 0.5 + time * 1.4 + gy * 0.3) * 5;
      const brightness = 0.1 + 0.12 * (0.5 + 0.5 * Math.sin(gx * 0.7 + gy * 0.9 + time * 2.0));
      ctx.fillStyle = `rgba(210,216,255,${brightness.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(px, py, 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();

  // ── Dotted silk ribbons ─────────────────────────────────────────────────
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const palettes = [
    [24, 100, 62],
    [330, 96, 65],
    [255, 95, 68],
    [205, 95, 64],
  ];
  for (let ribbon = 0; ribbon < 4; ribbon += 1) {
    const hueBase = palettes[ribbon];
    for (let i = 0; i < 96; i += 1) {
      const u = i / 95;
      const x = -40 + u * (W + 80);
      const phase = ribbon * 1.35 + time * (0.9 + ribbon * 0.17);
      const y =
        cy +
        (ribbon - 1.5) * 62 +
        Math.sin(u * 5.4 + phase) * (72 + ribbon * 10) +
        Math.sin(u * 11.0 - time * 1.7 + ribbon * 0.8) * 22 +
        Math.sin(time * 0.8 + ribbon) * 26;
      const size = 1.4 + 2.6 * Math.pow(0.5 + 0.5 * Math.sin(i * 0.7 + ribbon * 2.0 + time * 3.0), 2);
      ctx.fillStyle = `hsla(${hueBase[0] + u * 30}, ${hueBase[1]}%, ${hueBase[2]}%, ${(0.2 + 0.55 * Math.sin(u * Math.PI)).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(x, y, size, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();

  // ── Rotating segmented rings ────────────────────────────────────────────
  const ringX = cx + Math.cos(time * 0.9) * 40;
  const ringY = cy + Math.sin(time * 1.1) * 24;
  ctx.save();
  ctx.translate(ringX, ringY);
  for (let ring = 0; ring < 3; ring += 1) {
    const radius = 180 + ring * 52;
    const rotation = time * (ring % 2 === 0 ? 0.75 : -0.55) + ring * 1.2;
    ctx.save();
    ctx.rotate(rotation);
    ctx.lineWidth = 5 - ring;
    ctx.lineCap = 'round';
    const grad = ctx.createLinearGradient(-radius, -radius, radius, radius);
    grad.addColorStop(0, 'rgba(255,184,110,0.95)');
    grad.addColorStop(0.5, 'rgba(255,96,150,0.75)');
    grad.addColorStop(1, 'rgba(110,190,255,0.8)');
    ctx.strokeStyle = grad;
    for (let seg = 0; seg < 4; seg += 1) {
      const start = seg * (Math.PI / 2) + 0.16;
      ctx.beginPath();
      ctx.arc(0, 0, radius, start, start + Math.PI / 2 - 0.42);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Tick marks orbiting the rings.
  for (let k = 0; k < 36; k += 1) {
    const angle = (k / 36) * Math.PI * 2 + time * 0.35;
    const radius = 206 + Math.sin(time * 2.0 + k * 0.6) * 8;
    const px = Math.cos(angle) * radius;
    const py = Math.sin(angle) * radius;
    ctx.fillStyle = 'rgba(255,255,255,0.42)';
    ctx.beginPath();
    ctx.arc(px, py, 1.6, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // ── Fast glowing orbs with ghost trails ─────────────────────────────────
  const orbs = [
    {
      x: cx + Math.cos(time * 1.7 + 0.4) * 430,
      y: cy + Math.sin(time * 2.5 + 0.2) * 200,
      r: 54,
      inner: 'rgba(255,240,214,0.98)',
      outer: 'rgba(255,128,60,0.6)',
    },
    {
      x: cx + Math.cos(time * 1.25 + 2.4) * 500,
      y: cy + Math.sin(time * 2.05 + 1.2) * 170,
      r: 40,
      inner: 'rgba(224,248,255,0.98)',
      outer: 'rgba(70,160,255,0.55)',
    },
    {
      x: cx + Math.sin(time * 2.9 + 1.0) * 330,
      y: cy + Math.cos(time * 2.2 + 0.5) * 215,
      r: 30,
      inner: 'rgba(255,232,246,0.98)',
      outer: 'rgba(255,70,170,0.55)',
    },
  ];

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const orb of orbs) {
    // 7 ghost samples t − k·Δt paint a dotted motion streak.
    for (let k = 7; k >= 1; k -= 1) {
      const past = time - k * 0.042;
      const x =
        orb === orbs[0]
          ? cx + Math.cos(past * 1.7 + 0.4) * 430
          : orb === orbs[1]
            ? cx + Math.cos(past * 1.25 + 2.4) * 500
            : cx + Math.sin(past * 2.9 + 1.0) * 330;
      const y =
        orb === orbs[0]
          ? cy + Math.sin(past * 2.5 + 0.2) * 200
          : orb === orbs[1]
            ? cy + Math.sin(past * 2.05 + 1.2) * 170
            : cy + Math.cos(past * 2.2 + 0.5) * 215;
      glowOrb(ctx, x, y, orb.r * (1 - k * 0.07), orb.inner, orb.outer, 0.045 * (8 - k));
    }
    glowOrb(ctx, orb.x, orb.y, orb.r * 2.1, orb.inner, orb.outer, 0.9);
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    ctx.beginPath();
    ctx.arc(orb.x, orb.y, orb.r * 0.16, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // ── Editorial overlay ───────────────────────────────────────────────────
  ctx.save();
  ctx.textBaseline = 'alphabetic';
  ctx.font = '500 15px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillStyle = 'rgba(255,244,230,0.7)';
  ctx.fillText('SILKFLOW  /  DEMO REEL  /  30 FPS SOURCE', 56, 66);

  // Tiny live timecode, right aligned.
  const timecode = time.toFixed(2).padStart(5, '0');
  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(255,244,230,0.56)';
  ctx.fillText(`T+${timecode}s`, W - 56, 66);
  ctx.textAlign = 'left';

  // Moving title: noticeably tests interpolation without being unreadable.
  const titleDrift = Math.sin(time * 0.85) * 14;
  ctx.font = 'italic 400 92px "Instrument Serif", Georgia, serif';
  ctx.fillStyle = '#fff4e6';
  ctx.fillText('Motion, made', 54 + titleDrift, H - 96);
  const grad = ctx.createLinearGradient(60, 0, 560, 0);
  grad.addColorStop(0, '#ffc27a');
  grad.addColorStop(0.5, '#ff7a6f');
  grad.addColorStop(1, '#c69bff');
  ctx.fillStyle = grad;
  ctx.fillText('effortless.', 430 + titleDrift * 1.4, H - 40);
  ctx.restore();

  // ── Bottom scan / progress strip ────────────────────────────────────────
  const progress = (time / DEMO_DURATION) % 1;
  ctx.fillStyle = 'rgba(255,255,255,0.1)';
  ctx.fillRect(56, H - 28, W - 112, 2);
  const barGrad = ctx.createLinearGradient(56, 0, W - 56, 0);
  barGrad.addColorStop(0, '#ffb36b');
  barGrad.addColorStop(1, '#8b78ff');
  ctx.fillStyle = barGrad;
  ctx.fillRect(56, H - 28, (W - 112) * progress, 2);

  // ── Film grain-ish flicker dots (also make each frame unique) ───────────
  const flicker = Math.floor(time * DEMO_FPS);
  for (let k = 0; k < 26; k += 1) {
    const fx = ((Math.sin((k + 1) * 12.9898 + flicker * 7.233) * 43758.5453) % 1 + 1) % 1;
    const fy = ((Math.sin((k + 1) * 78.233 + flicker * 3.171) * 12543.853) % 1 + 1) % 1;
    ctx.fillStyle = `rgba(255,255,255,${0.05 + (k % 5) * 0.015})`;
    ctx.fillRect(fx * W, fy * H, 1.6, 1.6);
  }
}

/**
 * Generate the demo clip as a `File` that can be fed straight into the studio.
 * @param {object} [options]
 * @param {(progress: number) => void} [options.onProgress] 0..1
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<File>}
 */
export async function generateDemoClip({ onProgress, signal } = {}) {
  if (typeof VideoEncoder === 'undefined') {
    throw new Error('This browser does not support WebCodecs video encoding, so the demo clip cannot be generated.');
  }
  if (signal?.aborted) throw abortError();

  // Make sure the page's fonts are ready so the demo title renders correctly.
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }

  const burn = DEMO_BITRATE;
  let choice = await pickVideoCodec('mp4', DEMO_WIDTH, DEMO_HEIGHT, DEMO_FPS, burn);
  if (!choice) choice = await pickVideoCodec('webm', DEMO_WIDTH, DEMO_HEIGHT, DEMO_FPS, burn);
  if (!choice) throw new Error('No supported WebCodecs video encoder was found in this browser.');
  if (signal?.aborted) throw abortError();

  const info = CONTAINER_INFO[choice.container];
  const canvas = document.createElement('canvas');
  canvas.width = DEMO_WIDTH;
  canvas.height = DEMO_HEIGHT;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Could not create a 2D canvas for the demo clip.');

  const muxer =
    choice.container === 'mp4'
      ? new MP4Muxer({ width: DEMO_WIDTH, height: DEMO_HEIGHT, frameRate: DEMO_FPS })
      : new WebMMuxer({ width: DEMO_WIDTH, height: DEMO_HEIGHT, frameRate: DEMO_FPS, codecId: choice.muxerCodec });

  let encoderError = null;
  /** @type {VideoEncoder} */
  let encoder;
  try {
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
  } catch (error) {
    throw new Error(`Could not start the ${info.label} encoder: ${error?.message || error}`);
  }

  const totalFrames = Math.round(DEMO_DURATION * DEMO_FPS);
  const frameDurationUs = Math.round(1_000_000 / DEMO_FPS);
  let frame = null;

  try {
    for (let i = 0; i < totalFrames; i += 1) {
      if (signal?.aborted) throw abortError();
      if (encoderError) throw encoderError;

      const time = i / DEMO_FPS;
      drawDemoFrame(ctx, time);

      frame = new VideoFrame(canvas, {
        timestamp: i * frameDurationUs,
        duration: frameDurationUs,
      });
      try {
        encoder.encode(frame, { keyFrame: i % (DEMO_FPS * 2) === 0 });
      } finally {
        frame.close();
        frame = null;
      }

      // Keep the encoder queue shallow so memory stays flat.
      while (encoder.encodeQueueSize > 6) {
        if (signal?.aborted) throw abortError();
        if (encoderError) throw encoderError;
        await new Promise((resolve) => setTimeout(resolve, 4));
      }

      if (i % 4 === 0) {
        onProgress?.((i + 1) / totalFrames);
        // Yield to the UI thread so progress stays buttery.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    await encoder.flush();
    if (encoderError) throw encoderError;
    encoder.close();

    const blob = muxer.finalize();
    onProgress?.(1);
    return new File([blob], `silkflow-demo.${info.ext}`, { type: info.mime });
  } catch (error) {
    if (frame) {
      try {
        frame.close();
      } catch {
        /* already closed */
      }
    }
    try {
      if (encoder.state !== 'closed') encoder.close();
    } catch {
      /* ignore */
    }
    throw error;
  }
}
