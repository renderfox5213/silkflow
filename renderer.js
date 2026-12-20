/**
 * renderer.js — SilkFlow's frame blending & motion-blur engine.
 *
 * Two rendering backends live behind one API:
 *
 *   • WebGL2 (primary) — a single fragment shader computes every output pixel.
 *     Three source frames are kept on the GPU as a rolling triangle (P, A, B),
 *     which is everything the shader needs for interpolation, directional
 *     optical-flow blur, and shutter trails. A small CPU block-matcher turns
 *     consecutive frames into a smooth motion-vector field (RG16F texture).
 *
 *   • Canvas 2D (fallback) — approximates the same modes with weighted
 *     `lighter` compositing when WebGL2 is unavailable. Optical flow is not
 *     available in this path.
 *
 * ── Blending math ──────────────────────────────────────────────────────────
 * Let A be the source frame at time 0 and B the frame at time 1, and let
 * α ∈ [0, 1] be the output frame's position between them.
 *
 * 1. Linear crossfade
 *      I(x, α) = (1 − α)·A(x) + α·B(x)
 *
 * 2. Directional blur with optical flow
 *      Let D(x) be the displacement field (A → B), in UV units. A scene point
 *      at x in the output at relative time τ is at x − τ·D in A and at
 *      x + (1 − τ)·D in B, so
 *
 *        F(x, τ) = (1 − τ)·A(x − τD) + τ·B(x + (1 − τ)D)
 *
 *      An exposure window of `uShutter` source-frame intervals centred on α
 *      is integrated with stratified samples τᵢ = α + (i + j − ½)/N · uShutter:
 *
 *        I(x) = (1/N) · Σ F(x, τᵢ)
 *
 *      At the ends of the window τ leaves [0, 1]; sampling still uses raw τ
 *      (extrapolating the motion) while the A/B weight is clamped, which keeps
 *      exposure continuous across source-frame boundaries.
 *
 * 3. Shutter-angle / trail blur
 *      A trailing shutter integrates the past `uShutter` source intervals:
 *
 *        τᵢ = α − (i + j)/N · uShutter
 *        wᵢ = uDecay ^ (α − τᵢ)                (uDecay is per source frame)
 *        I(x) = Σ wᵢ · F_trail(x, τᵢ) / Σ wᵢ
 *
 *      where F_trail uses P→A when τ < 0 and A→B when τ ∈ [0, 1]. Setting
 *      uDecay = 1 gives a uniform box-filter shutter; smaller values make
 *      older samples fade exponentially.
 *
 * Shutter angle → exposure: a θ° shutter exposes for θ/360 of one output
 * frame. Measured in source-frame intervals that is
 *
 *      uShutter = (θ / 360) · sourceFps / outputFps = (θ / 360) / (subFrames + 1)
 *
 * ── Shader uniforms ────────────────────────────────────────────────────────
 *   uTexP, uTexA, uTexB : sampler2D  frames at source times −1, 0, +1
 *   uFlow               : sampler2D  RG16F motion field, UV displacement A→B
 *   uAlpha              : float      α, position inside the A→B interval
 *   uShutter            : float      exposure length in source-frame intervals
 *   uDecay              : float      per-source-frame weight decay (0, 1]
 *   uMode               : float      0 = crossfade, 1 = flow, 2 = trail
 *   uCompare            : float      0 = processed only, 1 = split comparison
 *   uSplit              : float      x position of the split (UV, 0..1)
 *   uResolution         : vec2       drawing-buffer size in pixels
 *   uHasFlow            : float      1 when uFlow holds a valid field, else 0
 */

const MODE_INDEX = { crossfade: 0, flow: 1, trail: 2 };
const LOWRES_WIDTH = 192;
const FLOW_GRID_WIDTH = 40;

/** Camera-style shutter mapping: 180° → half of one output frame. */
export function shutterFramesFromAngle(angleDegrees, sourceFps, outputFps) {
  const ratio = outputFps > 0 ? sourceFps / outputFps : 1;
  return Math.min(1, Math.max(0, (angleDegrees / 360) * ratio));
}

/* -------------------------------------------------------------------------- */
/*  Motion estimation (CPU, low-resolution block matching)                     */
/* -------------------------------------------------------------------------- */

/**
 * Dense-ish motion estimator: divides a tiny grayscale version of A and B into
 * a 32×~18 grid and, for each cell, finds the integer displacement (dx, dy)
 * that minimises the sum of absolute differences over a 5×5 pixel block.
 *
 *   flow(x, y) = argmin_{d ∈ [−R, R]²} Σ_{p ∈ block} |A(p) − B(p + d)|
 *                + λ·|d|² + μ·|d − d_prev|²
 *
 * The quadratic terms regularise flat/noisy areas and lend temporal stability
 * (the previous interval's field acts as a prior). A 3×3 binomial filter then
 * smooths the grid before it is uploaded as a linearly-filtered float texture.
 * Displacements are converted to UV units with the y axis flipped so the
 * vector points from A's pixel position to B's pixel position in texture space.
 */
export class MotionEstimator {
  constructor() {
    this.prevDx = null;
    this.prevDy = null;
    this._lumaA = null;
    this._lumaB = null;
    this._dxs = null;
    this._dys = null;
    this._conf = null;
    this._cellLuma = null;
  }

  /** Forget temporal priors (call when a new clip or export starts). */
  reset() {
    if (this.prevDx) this.prevDx.fill(0);
    if (this.prevDy) this.prevDy.fill(0);
  }

  /**
   * @param {ImageData} imageA low-resolution RGBA frame A
   * @param {ImageData} imageB low-resolution RGBA frame B
   * @param {number} width
   * @param {number} height
   * @returns {{gridW: number, gridH: number, data: Float32Array, width: number, height: number, meanU: number, meanV: number}}
   */
  estimate(imageA, imageB, width, height) {
    const w = width;
    const h = height;
    const pixels = w * h;
    const rawA = imageA.data;
    const rawB = imageB.data;

    const R = 2; // block radius → 5×5 samples
    const S = 9; // search radius in low-resolution pixels
    const PAD = S + R + 1;
    const stride = w + 2 * PAD;
    const ph = h + 2 * PAD;
    const padSize = stride * ph;
    let padA = this._padA;
    let padB = this._padB;
    if (!padA || padA.length !== padSize) {
      padA = this._padA = new Float32Array(padSize);
      padB = this._padB = new Float32Array(padSize);
    }
    // Build edge-replicated padded luma planes once so the inner SAD loop has
    // no bounds checks and reads contiguous rows.
    for (let py = 0; py < ph; py += 1) {
      let sy = py - PAD;
      if (sy < 0) sy = 0;
      else if (sy >= h) sy = h - 1;
      const row = py * stride;
      for (let px = 0; px < stride; px += 1) {
        let sx = px - PAD;
        if (sx < 0) sx = 0;
        else if (sx >= w) sx = w - 1;
        const p = (sy * w + sx) * 4;
        padA[row + px] = 0.2126 * rawA[p] + 0.7152 * rawA[p + 1] + 0.0722 * rawA[p + 2];
        padB[row + px] = 0.2126 * rawB[p] + 0.7152 * rawB[p + 1] + 0.0722 * rawB[p + 2];
      }
    }

    const gw = FLOW_GRID_WIDTH;
    const gh = Math.min(48, Math.max(12, Math.round((gw * h) / w)));
    const cells = gw * gh;

    if (!this.prevDx || this.prevDx.length !== cells) {
      this.prevDx = new Float32Array(cells);
      this.prevDy = new Float32Array(cells);
      this._dxs = new Float32Array(cells);
      this._dys = new Float32Array(cells);
      this._conf = new Float32Array(cells);
      this._cellLuma = new Float32Array(cells);
    }
    const prevDx = this.prevDx;
    const prevDy = this.prevDy;
    const dxs = this._dxs;
    const dys = this._dys;
    const confs = this._conf;
    const cellLuma = this._cellLuma;

    const LAMBDA = 0.06;
    const MU = 0.05;
    const blockCount = (2 * R + 1) * (2 * R + 1);

    // Cost of matching the 5×5 block at (cx, cy) displaced by (dx, dy).
    const blockCost = (cx, cy, dx, dy, priorX, priorY) => {
      const base = (cy + PAD) * stride + (cx + PAD);
      const offset = dy * stride + dx;
      let sad = 0;
      for (let ay = -R; ay <= R; ay += 1) {
        const ra = base + ay * stride;
        const rb = ra + offset;
        for (let ax = -R; ax <= R; ax += 1) {
          const diff = padA[ra + ax] - padB[rb + ax];
          sad += diff < 0 ? -diff : diff;
        }
      }
      return (
        sad +
        LAMBDA * (dx * dx + dy * dy) +
        MU * ((dx - priorX) * (dx - priorX) + (dy - priorY) * (dy - priorY))
      );
    };
    const sadOnly = (cx, cy, dx, dy) => {
      const base = (cy + PAD) * stride + (cx + PAD);
      const offset = dy * stride + dx;
      let sad = 0;
      for (let ay = -R; ay <= R; ay += 1) {
        const ra = base + ay * stride;
        const rb = ra + offset;
        for (let ax = -R; ax <= R; ax += 1) {
          const diff = padA[ra + ax] - padB[rb + ax];
          sad += diff < 0 ? -diff : diff;
        }
      }
      return sad;
    };

    for (let gy = 0; gy < gh; gy += 1) {
      const cy = Math.min(h - 1 - R, Math.max(R, Math.round(((gy + 0.5) * h) / gh - 0.5)));
      for (let gx = 0; gx < gw; gx += 1) {
        const idx = gy * gw + gx;
        const cx = Math.min(w - 1 - R, Math.max(R, Math.round(((gx + 0.5) * w) / gw - 0.5)));

        // Flat blocks have undefined motion; leave them zeroed with no confidence.
        let sum = 0;
        let sumSq = 0;
        const vbase = (cy + PAD) * stride + (cx + PAD);
        for (let ay = -R; ay <= R; ay += 1) {
          const row = vbase + ay * stride;
          for (let ax = -R; ax <= R; ax += 1) {
            const value = padA[row + ax];
            sum += value;
            sumSq += value * value;
          }
        }
        const mean = sum / blockCount;
        const variance = sumSq / blockCount - mean * mean;
        cellLuma[idx] = mean;
        if (variance < 18) {
          dxs[idx] = 0;
          dys[idx] = 0;
          confs[idx] = 0;
          prevDx[idx] = 0;
          prevDy[idx] = 0;
          continue;
        }

        const priorX = prevDx[idx];
        const priorY = prevDy[idx];
        let bestDx = 0;
        let bestDy = 0;
        let bestCost = Infinity;

        // Candidate seeds: temporal prior, zero, left and top neighbours.
        const trySeed = (sx, sy) => {
          const dx = Math.max(-S, Math.min(S, Math.round(sx)));
          const dy = Math.max(-S, Math.min(S, Math.round(sy)));
          const cost = blockCost(cx, cy, dx, dy, priorX, priorY);
          if (cost < bestCost) {
            bestCost = cost;
            bestDx = dx;
            bestDy = dy;
          }
        };
        trySeed(priorX, priorY);
        trySeed(0, 0);
        if (gx > 0) trySeed(dxs[idx - 1], dys[idx - 1]);
        if (gy > 0) trySeed(dxs[idx - gw], dys[idx - gw]);

        // Coarse-to-fine local search (8-neighbour hill climb).
        for (let step = 4; step >= 1; step >>= 1) {
          let improved = true;
          let rounds = 0;
          while (improved && rounds < 2) {
            improved = false;
            rounds += 1;
            for (let oy = -1; oy <= 1; oy += 1) {
              for (let ox = -1; ox <= 1; ox += 1) {
                if (ox === 0 && oy === 0) continue;
                const dx = bestDx + ox * step;
                const dy = bestDy + oy * step;
                if (dx < -S || dx > S || dy < -S || dy > S) continue;
                const cost = blockCost(cx, cy, dx, dy, priorX, priorY);
                if (cost < bestCost - 1e-4) {
                  bestCost = cost;
                  bestDx = dx;
                  bestDy = dy;
                  improved = true;
                }
              }
            }
          }
        }

        // Parabolic sub-pixel refinement.
        let subX = 0;
        let subY = 0;
        const c0 = bestCost;
        if (bestDx > -S && bestDx < S) {
          const cm = blockCost(cx, cy, bestDx - 1, bestDy, priorX, priorY);
          const cp = blockCost(cx, cy, bestDx + 1, bestDy, priorX, priorY);
          const denom = cm - 2 * c0 + cp;
          if (denom > 1e-4) subX = Math.max(-0.5, Math.min(0.5, (0.5 * (cm - cp)) / denom));
        }
        if (bestDy > -S && bestDy < S) {
          const cm = blockCost(cx, cy, bestDx, bestDy - 1, priorX, priorY);
          const cp = blockCost(cx, cy, bestDx, bestDy + 1, priorX, priorY);
          const denom = cm - 2 * c0 + cp;
          if (denom > 1e-4) subY = Math.max(-0.5, Math.min(0.5, (0.5 * (cm - cp)) / denom));
        }

        const bestSad = sadOnly(cx, cy, bestDx, bestDy);
        const normErr = bestSad / (blockCount * 255);
        let conf = 1 - normErr * 3.2;
        if (conf < 0) conf = 0;
        else if (conf > 1) conf = 1;
        conf *= Math.min(1, variance / 80);

        dxs[idx] = bestDx + subX;
        dys[idx] = bestDy + subY;
        confs[idx] = conf;
        prevDx[idx] = bestDx;
        prevDy[idx] = bestDy;
      }
    }

    // Edge-aware 3×3 smoothing: preserve motion boundaries around text/objects.
    const data = new Float32Array(cells * 3);
    let meanU = 0;
    let meanV = 0;
    for (let gy = 0; gy < gh; gy += 1) {
      for (let gx = 0; gx < gw; gx += 1) {
        const idx = gy * gw + gx;
        const baseLuma = cellLuma[idx];
        let sumX = 0;
        let sumY = 0;
        let sumC = 0;
        let total = 0;
        for (let oy = -1; oy <= 1; oy += 1) {
          const ny = Math.min(gh - 1, Math.max(0, gy + oy));
          for (let ox = -1; ox <= 1; ox += 1) {
            const nx = Math.min(gw - 1, Math.max(0, gx + ox));
            const k = ny * gw + nx;
            const dl = cellLuma[k] - baseLuma;
            const edgeW = 1 / (1 + dl * dl * 0.0025);
            const binom = (ox === 0 ? 2 : 1) * (oy === 0 ? 2 : 1);
            const wgt = binom * edgeW * (0.15 + 0.85 * confs[k]);
            sumX += dxs[k] * wgt;
            sumY += dys[k] * wgt;
            sumC += confs[k] * wgt;
            total += wgt;
          }
        }
        const u = sumX / total / w;
        const v = -(sumY / total) / h; // canvas y is down, texture v is up
        const out = idx * 3;
        data[out] = u;
        data[out + 1] = v;
        data[out + 2] = total > 0 ? Math.min(1, sumC / total) : 0;
        meanU += u;
        meanV += v;
      }
    }

    return {
      gridW: gw,
      gridH: gh,
      data,
      width: w,
      height: h,
      meanU: meanU / cells,
      meanV: meanV / cells,
    };
  }
}

/* -------------------------------------------------------------------------- */
/*  GLSL                                                                       */
/* -------------------------------------------------------------------------- */

const VERTEX_SHADER = `#version 300 es
out vec2 vUv;
void main() {
  // Full-screen triangle generated without vertex buffers.
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUv;
out vec4 outColor;

uniform sampler2D uTexP;
uniform sampler2D uTexA;
uniform sampler2D uTexB;
uniform sampler2D uFlow;

uniform float uAlpha;
uniform float uShutter;
uniform float uDecay;
uniform float uMode;
uniform float uCompare;
uniform float uSplit;
uniform float uHasFlow;
uniform vec2 uResolution;

const int SAMPLES = 12;
const float TAU = 6.28318530718;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Linear crossfade at relative time tau; tau is clamped to the A..B interval.
vec3 sampleCrossfade(float tau) {
  float t = clamp(tau, 0.0, 1.0);
  return mix(texture(uTexA, vUv).rgb, texture(uTexB, vUv).rgb, t);
}

// Flow-compensated frame at relative time tau. Raw tau is used for the
// displacement (allowing mild extrapolation beyond A or B) while the A/B
// blend weight is clamped to [0, 1].
vec3 sampleFlow(float tau, vec2 flow) {
  float t = clamp(tau, 0.0, 1.0);
  vec2 uvA = clamp(vUv - flow * tau, vec2(0.0), vec2(1.0));
  vec2 uvB = clamp(vUv + flow * (1.0 - tau), vec2(0.0), vec2(1.0));
  vec3 a = texture(uTexA, uvA).rgb;
  vec3 b = texture(uTexB, uvB).rgb;
  return mix(a, b, t);
}

// Three-frame trail sample. tau < 0 lives in the P→A interval.
vec3 sampleTrail(float tau) {
  if (tau < 0.0) {
    vec3 p = texture(uTexP, vUv).rgb;
    vec3 a = texture(uTexA, vUv).rgb;
    return mix(p, a, clamp(tau + 1.0, 0.0, 1.0));
  }
  vec3 a = texture(uTexA, vUv).rgb;
  vec3 b = texture(uTexB, vUv).rgb;
  return mix(a, b, clamp(tau, 0.0, 1.0));
}

void main() {
  vec3 color;

  if (uMode < 0.5) {
    // ── 50/50 linear crossfade ──────────────────────────────────────────
    color = sampleCrossfade(uAlpha);
  } else {
    // Stratified / jittered sample placement hides banding in long exposures.
    float jitter = hash12(gl_FragCoord.xy + vec2(floor(uAlpha * 31.0), 7.0));
    vec3 acc = vec3(0.0);
    float wsum = 0.0;

    if (uMode < 1.5) {
      // ── Smart directional blur (optical flow) ─────────────────────────
      // Centred exposure window: [alpha − shutter/2, alpha + shutter/2].
      vec3 flowField = (uHasFlow > 0.5) ? texture(uFlow, vUv).rgb : vec3(0.0);
      vec2 flow = flowField.rg;
      float conf = clamp(flowField.b, 0.0, 1.0);
      for (int i = 0; i < SAMPLES; i++) {
        float offset = ((float(i) + jitter) / float(SAMPLES)) - 0.5;
        float tau = uAlpha + offset * uShutter;
        // Low-confidence/occluded cells fall back to a clean crossfade instead
        // of bending sharp text and edges with a wrong vector.
        vec3 warped = sampleFlow(tau, flow);
        vec3 plain = sampleCrossfade(tau);
        acc += mix(plain, warped, conf);
        wsum += 1.0;
      }
      color = acc / wsum;
    } else {
      // ── Shutter-angle / trail blur ────────────────────────────────────
      // Trailing window: [alpha − shutter, alpha], exponential decay by lag.
      float decay = clamp(uDecay, 0.001, 1.0);
      for (int i = 0; i < SAMPLES; i++) {
        float j = (float(i) + jitter) / float(SAMPLES);
        float lag = j * uShutter;
        float tau = uAlpha - lag;
        float w = pow(decay, lag);
        acc += sampleTrail(tau) * w;
        wsum += w;
      }
      color = acc / wsum;
    }
  }

  if (uCompare > 0.5) {
    // Left of the split: untouched frame B (the latest presented frame).
    // Right of the split: processed output. A hairline marks the seam.
    vec3 original = texture(uTexB, vUv).rgb;
    float mask = step(uSplit, vUv.x);
    color = mix(original, color, mask);

    float px = 1.0 / max(uResolution.x, 1.0);
    float line = 1.0 - smoothstep(0.0, px * 1.35, abs(vUv.x - uSplit));
    color = mix(color, vec3(0.96, 0.94, 0.89), line * 0.55);
  }

  outColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}`;

/* -------------------------------------------------------------------------- */
/*  GL helpers                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * @param {WebGL2RenderingContext} gl
 * @param {number} type
 * @param {string} source
 * @returns {WebGLShader}
 */
function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Could not allocate a WebGL shader.');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || 'unknown shader error';
    gl.deleteShader(shader);
    throw new Error(`Shader compilation failed: ${log}`);
  }
  return shader;
}

/**
 * @param {WebGL2RenderingContext} gl
 * @param {string} vertexSource
 * @param {string} fragmentSource
 * @returns {WebGLProgram}
 */
function createProgram(gl, vertexSource, fragmentSource) {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (!program) throw new Error('Could not allocate a WebGL program.');
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || 'unknown link error';
    gl.deleteProgram(program);
    throw new Error(`Shader linking failed: ${log}`);
  }
  return program;
}

/**
 * @param {WebGL2RenderingContext} gl
 * @returns {WebGLTexture}
 */
function createFrameTexture(gl) {
  const texture = gl.createTexture();
  if (!texture) throw new Error('Could not allocate a WebGL texture.');
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return texture;
}

/** @param {unknown} source @returns {number} source aspect ratio (w / h) */
function sourceAspect(source) {
  const width = Number(source?.videoWidth || source?.width || 16);
  const height = Number(source?.videoHeight || source?.height || 9);
  return width > 0 && height > 0 ? width / height : 16 / 9;
}

/* -------------------------------------------------------------------------- */
/*  SilkRenderer                                                               */
/* -------------------------------------------------------------------------- */

export class SilkRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} [options]
   * @param {boolean} [options.preserveDrawingBuffer=false]
   * @param {boolean} [options.preferWebGL=true]
   */
  constructor(canvas, { preserveDrawingBuffer = false, preferWebGL = true } = {}) {
    /** @type {HTMLCanvasElement} */
    this.canvas = canvas;
    /** @type {'webgl2' | '2d'} */
    this.backend = '2d';
    this.width = 1;
    this.height = 1;
    this.gl = null;
    this.program = null;
    this.uniforms = null;
    this.estimator = new MotionEstimator();
    this._textures = []; // [P, A, B]
    this._flowTexture = null;
    this._flowValid = false;
    this._flowPacked = null;
    this._lastFlow = null;
    this._low = null; // [{canvas, ctx}, ...] for P, A, B
    this._frames2d = []; // fallback ring: [P, A, B]
    this._ctx2d = null;
    this._disposed = false;

    if (preferWebGL) this._initWebGL(preserveDrawingBuffer);
    if (!this.gl) this._initFallback2D();
  }

  /** @param {boolean} preserveDrawingBuffer */
  _initWebGL(preserveDrawingBuffer) {
    /** @type {WebGL2RenderingContext | null} */
    let gl = null;
    try {
      gl = this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer,
        powerPreference: 'high-performance',
      });
    } catch {
      gl = null;
    }
    if (!gl) return; // No WebGL2 context was created — the same canvas can still provide 2D.

    try {
      const program = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER);
      this.gl = gl;
      this.program = program;
      this.backend = 'webgl2';

      gl.useProgram(program);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.DITHER);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

      this.uniforms = {
        uTexP: gl.getUniformLocation(program, 'uTexP'),
        uTexA: gl.getUniformLocation(program, 'uTexA'),
        uTexB: gl.getUniformLocation(program, 'uTexB'),
        uFlow: gl.getUniformLocation(program, 'uFlow'),
        uAlpha: gl.getUniformLocation(program, 'uAlpha'),
        uShutter: gl.getUniformLocation(program, 'uShutter'),
        uDecay: gl.getUniformLocation(program, 'uDecay'),
        uMode: gl.getUniformLocation(program, 'uMode'),
        uCompare: gl.getUniformLocation(program, 'uCompare'),
        uSplit: gl.getUniformLocation(program, 'uSplit'),
        uHasFlow: gl.getUniformLocation(program, 'uHasFlow'),
        uResolution: gl.getUniformLocation(program, 'uResolution'),
      };

      gl.uniform1i(this.uniforms.uTexP, 0);
      gl.uniform1i(this.uniforms.uTexA, 1);
      gl.uniform1i(this.uniforms.uTexB, 2);
      gl.uniform1i(this.uniforms.uFlow, 3);

      this._textures = [createFrameTexture(gl), createFrameTexture(gl), createFrameTexture(gl)];
      this._flowTexture = createFrameTexture(gl);
      this._resetFlowTexture();
    } catch (error) {
      // Shader/program setup failed after a WebGL2 context was created. A
      // canvas cannot switch context types, so swap in a fresh 2D canvas.
      console.warn('[SilkFlow] WebGL2 initialisation failed; using Canvas 2D fallback.', error);
      this.gl = null;
      this.backend = '2d';
      this.canvas = this._replaceCanvasFor2D(this.canvas);
    }
  }

  /**
   * Replace a canvas whose WebGL context cannot be used with a clone that can
   * obtain a 2D context. DOM canvases keep their attributes; offscreen export
   * canvases simply become a new canvas element.
   * @param {HTMLCanvasElement} canvas
   * @returns {HTMLCanvasElement}
   */
  _replaceCanvasFor2D(canvas) {
    const replacement = /** @type {HTMLCanvasElement} */ (canvas.cloneNode(false));
    if (canvas.isConnected) canvas.replaceWith(replacement);
    canvas.width = 1;
    canvas.height = 1;
    return replacement;
  }

  /** Initialise the Canvas 2D compatibility renderer. */
  _initFallback2D() {
    this.backend = '2d';
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('This browser provides neither WebGL2 nor Canvas 2D rendering.');
    this._ctx2d = ctx;
  }

  /** @returns {boolean} true when the real shader pipeline is active */
  get isWebGL() {
    return this.backend === 'webgl2';
  }

  /**
   * Resize the drawing buffer. Textures keep their own source resolution.
   * @param {number} width
   * @param {number} height
   */
  resize(width, height) {
    const w = Math.max(2, Math.round(width));
    const h = Math.max(2, Math.round(height));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.width = w;
    this.height = h;

    if (this.gl) {
      this.gl.viewport(0, 0, w, h);
    } else {
      this._ensureFallbackCanvases();
    }
  }

  /** Create/resize the three 2D ring canvases used by the fallback renderer. */
  _ensureFallbackCanvases() {
    const change = this._frames2d.length !== 3 || this._frames2d.some((c) => c.width !== this.width || c.height !== this.height);
    if (!change) return;
    this._frames2d = [0, 1, 2].map(() => {
      const canvas = document.createElement('canvas');
      canvas.width = this.width;
      canvas.height = this.height;
      return canvas;
    });
  }

  /**
   * Allocate (or reuse) the low-resolution scratch canvases used for motion
   * estimation. Their row count follows the source aspect ratio.
   * @param {number} aspect
   */
  _ensureLowres(aspect) {
    const w = LOWRES_WIDTH;
    const h = Math.min(256, Math.max(48, Math.round(LOWRES_WIDTH / aspect)));
    if (this._low && this._low[0].canvas.width === w && this._low[0].canvas.height === h) return;
    this._low = [0, 1, 2].map(() => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      return { canvas, ctx };
    });
    this.estimator.reset();
  }

  /** @param {{canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D}} slot @param {CanvasImageSource} source */
  _drawLowres(slot, source) {
    slot.ctx.globalAlpha = 1;
    slot.ctx.globalCompositeOperation = 'source-over';
    slot.ctx.drawImage(source, 0, 0, slot.canvas.width, slot.canvas.height);
  }

  /** @param {{ctx: CanvasRenderingContext2D}} slot @returns {ImageData} */
  _readLowres(slot) {
    return slot.ctx.getImageData(0, 0, slot.canvas.width, slot.canvas.height);
  }

  /**
   * Upload one image/video/canvas frame into a texture (with Y flipped so
   * UV (0,0) is the bottom-left of the picture).
   * @param {WebGLTexture} texture
   * @param {CanvasImageSource} source
   */
  _uploadFrameTexture(texture, source) {
    const gl = this.gl;
    if (!gl || !texture) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  /** Allocate/reset the RG16F motion field texture to zero. */
  _resetFlowTexture() {
    const gl = this.gl;
    if (!gl) return;
    gl.activeTexture(gl.TEXTURE0 + 3);
    gl.bindTexture(gl.TEXTURE_2D, this._flowTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array([0, 0, 0, 1]));
    this._flowValid = false;
  }

  /**
   * Upload a motion field as a linearly-filtered RG16F texture. The estimator
   * works top-down while texture rows run bottom-up, so rows are reversed in
   * a reusable staging buffer.
   * @param {ReturnType<MotionEstimator['estimate']>} result
   */
  _uploadFlow(result) {
    const gl = this.gl;
    if (!gl || !result) return;
    const { gridW, gridH, data } = result;
    const values = gridW * gridH * 3;
    if (!this._flowPacked || this._flowPacked.length !== values) this._flowPacked = new Float32Array(values);
    const rowValues = gridW * 3;
    for (let y = 0; y < gridH; y += 1) {
      const sourceStart = y * rowValues;
      const targetStart = (gridH - 1 - y) * rowValues;
      this._flowPacked.set(data.subarray(sourceStart, sourceStart + rowValues), targetStart);
    }

    gl.activeTexture(gl.TEXTURE0 + 3);
    gl.bindTexture(gl.TEXTURE_2D, this._flowTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, gridW, gridH, 0, gl.RGBA, gl.FLOAT, this._flowPacked);
    this._flowValid = true;
    this._lastFlow = result;
  }

  /** Recompute a motion field for the current A→B pair (e.g. after switching
   *  into optical-flow mode while paused). @returns {boolean} */
  ensureFlow() {
    if (!this.gl) return false;
    if (this._flowValid) return true;
    if (!this._low) return false;
    const a = this._low[1];
    const b = this._low[2];
    const result = this.estimator.estimate(this._readLowres(a), this._readLowres(b), a.canvas.width, a.canvas.height);
    this._uploadFlow(result);
    return this._flowValid;
  }

  /**
   * Reset the rolling history so P = A = B = `source`. Call after a seek, on
   * load, or at the start of an export. The current motion field is zeroed.
   * @param {CanvasImageSource} source
   */
  reset(source) {
    if (this._disposed) return;

    if (this.gl) {
      this._uploadFrameTexture(this._textures[0], source);
      this._uploadFrameTexture(this._textures[1], source);
      this._uploadFrameTexture(this._textures[2], source);
      this._ensureLowres(sourceAspect(source));
      const [lowP, lowA, lowB] = this._low;
      this._drawLowres(lowA, source);
      lowP.ctx.clearRect(0, 0, lowP.canvas.width, lowP.canvas.height);
      lowP.ctx.drawImage(lowA.canvas, 0, 0);
      lowB.ctx.clearRect(0, 0, lowB.canvas.width, lowB.canvas.height);
      lowB.ctx.drawImage(lowA.canvas, 0, 0);
      this.estimator.reset();
      this._resetFlowTexture();
      this._lastFlow = null;
      return;
    }

    this._ensureFallbackCanvases();
    for (const canvas of this._frames2d) {
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    }
    this._flowValid = false;
    this._lastFlow = null;
  }

  /**
   * Push a newly decoded frame into the rolling history.
   *
   * Before: [P, A, B]. Afterwards: [A, B, newFrame] — so A→B now represents
   * the newest source-frame interval. The previous P texture is recycled for
   * the incoming frame, so no WebGL texture allocations happen per frame.
   *
   * @param {CanvasImageSource} source
   * @param {object} [options]
   * @param {boolean} [options.estimateFlow=true]
   * @returns {ReturnType<MotionEstimator['estimate']> | null}
   */
  pushFrame(source, { estimateFlow = true } = {}) {
    if (this._disposed) return null;

    if (this.gl) {
      // The old P slot is free; fill it with the incoming frame.
      this._uploadFrameTexture(this._textures[0], source);
      const [lowScratch, lowOldA, lowOldB] = this._low;
      this._drawLowres(lowScratch, source);

      let flow = null;
      if (estimateFlow) {
        // After rotation the new A→B interval is old B → incoming frame.
        const oldB = this._readLowres(lowOldB);
        const fresh = this._readLowres(lowScratch);
        flow = this.estimator.estimate(oldB, fresh, lowScratch.canvas.width, lowScratch.canvas.height);
        this._uploadFlow(flow);
      } else {
        this._flowValid = false;
        this._lastFlow = null;
      }

      // Rotate: [P, A, B] ← [A, B, new].
      this._low = [lowOldA, lowOldB, lowScratch];
      this._textures = [this._textures[1], this._textures[2], this._textures[0]];
      return flow;
    }

    // Canvas 2D fallback ring.
    this._ensureFallbackCanvases();
    const scratch = this._frames2d[0];
    const ctx = scratch.getContext('2d', { alpha: false });
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(source, 0, 0, scratch.width, scratch.height);
    this._frames2d = [this._frames2d[1], this._frames2d[2], scratch];
    this._flowValid = false;
    return null;
  }

  /**
   * Render one processed frame.
   *
   * @param {object} [options]
   * @param {'crossfade'|'flow'|'trail'} [options.mode='crossfade']
   * @param {number} [options.alpha=0.5] position between source frames A and B
   * @param {number} [options.shutter=0] exposure window in source-frame intervals
   * @param {number} [options.decay=0.55] trail weight decay per source frame
   * @param {boolean} [options.compare=false] draw the original/processed split
   * @param {number} [options.split=0.5] split position in UV x (0..1)
   */
  render({ mode = 'crossfade', alpha = 0.5, shutter = 0, decay = 0.55, compare = false, split = 0.5 } = {}) {
    if (this._disposed) return;
    const safeAlpha = Math.min(1, Math.max(0, alpha));
    const safeShutter = Math.min(1.25, Math.max(0, shutter));
    const safeDecay = Math.min(1, Math.max(0.001, decay));
    const safeSplit = Math.min(1, Math.max(0, split));
    const modeIndex = MODE_INDEX[mode] ?? 0;

    if (this.gl) {
      const gl = this.gl;
      gl.viewport(0, 0, this.width, this.height);
      gl.useProgram(this.program);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._textures[0]);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this._textures[1]);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this._textures[2]);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this._flowTexture);

      const u = this.uniforms;
      gl.uniform1f(u.uAlpha, safeAlpha);
      gl.uniform1f(u.uShutter, safeShutter);
      gl.uniform1f(u.uDecay, safeDecay);
      gl.uniform1f(u.uMode, modeIndex);
      gl.uniform1f(u.uCompare, compare ? 1 : 0);
      gl.uniform1f(u.uSplit, safeSplit);
      gl.uniform1f(u.uHasFlow, this._flowValid ? 1 : 0);
      gl.uniform2f(u.uResolution, this.width, this.height);

      gl.bindVertexArray(null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return;
    }

    this._render2D({ mode, alpha: safeAlpha, shutter: safeShutter, decay: safeDecay, compare, split: safeSplit });
  }

  /**
   * Canvas 2D compatibility renderer. Weighted samples are accumulated with
   * additive (`lighter`) compositing on a black base, which implements the
   * same weighted-average equations as the shader (without flow warping).
   * @param {{mode: string, alpha: number, shutter: number, decay: number, compare: boolean, split: number}} options
   */
  _render2D({ mode, alpha, shutter, decay, compare, split }) {
    const ctx = this._ctx2d;
    if (!ctx || this._frames2d.length !== 3) return;
    const w = this.width;
    const h = this.height;
    const [P, A, B] = this._frames2d;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);

    if (mode === 'crossfade') {
      ctx.drawImage(A, 0, 0, w, h);
      if (alpha > 0) {
        ctx.globalAlpha = alpha;
        ctx.drawImage(B, 0, 0, w, h);
      }
      ctx.globalAlpha = 1;
    } else {
      ctx.globalCompositeOperation = 'lighter';
      const SAMPLES = 10;
      let total = 0;
      /** @type {Array<{weight: number, tau: number}>} */
      const samples = [];
      for (let i = 0; i < SAMPLES; i += 1) {
        let tau = 0;
        let weight = 1;
        if (mode === 'flow') {
          const offset = (i + 0.5) / SAMPLES - 0.5;
          tau = alpha + offset * shutter;
        } else {
          const lag = (i / (SAMPLES - 1)) * shutter;
          tau = alpha - lag;
          weight = Math.pow(decay, lag);
        }
        total += weight;
        samples.push({ weight, tau });
      }
      for (const { weight, tau } of samples) {
        const norm = weight / total;
        if (tau < 0) {
          const t = Math.min(1, tau + 1);
          ctx.globalAlpha = norm * (1 - t);
          ctx.drawImage(P, 0, 0, w, h);
          ctx.globalAlpha = norm * t;
          ctx.drawImage(A, 0, 0, w, h);
        } else {
          const t = Math.min(1, tau);
          ctx.globalAlpha = norm * (1 - t);
          ctx.drawImage(A, 0, 0, w, h);
          ctx.globalAlpha = norm * t;
          ctx.drawImage(B, 0, 0, w, h);
        }
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }

    if (compare) {
      const splitX = Math.round(split * w);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitX, h);
      ctx.clip();
      ctx.drawImage(B, 0, 0, w, h);
      ctx.restore();
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.fillRect(splitX - 1, 0, 2, h);
    }
    ctx.restore();
  }

  /** Release every GPU texture, canvas, and context owned by this renderer. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;

    if (this.gl) {
      const gl = this.gl;
      try {
        for (const texture of this._textures) gl.deleteTexture(texture);
        if (this._flowTexture) gl.deleteTexture(this._flowTexture);
        if (this.program) gl.deleteProgram(this.program);
        const lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      } catch {
        /* context may already be gone */
      }
    }

    this._textures = [];
    this._flowTexture = null;
    this._low = null;
    this._frames2d = [];
    this._flowPacked = null;
    this._lastFlow = null;
    this.gl = null;
    this.program = null;
    this.uniforms = null;
    this._ctx2d = null;
  }
}
