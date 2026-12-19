/**
 * landing.js — the landing-page layer for SilkFlow.
 *
 * 1. #dot-field: a WebGL2 point-sprite "silk" field. Tens of thousands of dots
 *    are arranged along flowing ribbons (plus a faint background dust grid).
 *    The vertex shader displaces them with layered travelling waves, then
 *    bends the sheet around the pointer like cloth under a fingertip. Clicking
 *    sends an expanding ripple through the ribbons.
 * 2. Pointer glow, sticky-nav state, and scroll-reveal choreography.
 *
 * No libraries, no textures — just one draw call per frame.
 */

const hero = document.getElementById('hero');
const canvas = document.getElementById('dot-field');

/* ========================================================================== */
/*  WebGL dot-silk field                                                       */
/* ========================================================================== */

function initDotField() {
  if (!hero || !canvas) return;

  /** @type {WebGL2RenderingContext | null} */
  // Low-end heuristics: fewer CPU cores / less RAM, small screens, reduced
  // motion or data-saver all get a lighter point cloud and a 30 fps budget.
  const reduceMotionEarly = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const compactScreen = window.matchMedia('(max-width: 760px)').matches;
  const lowCores = typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0 && navigator.hardwareConcurrency <= 4;
  const lowMemory = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory > 0 && navigator.deviceMemory <= 4;
  const saveData = Boolean(navigator.connection && navigator.connection.saveData);
  const lowPower = reduceMotionEarly || lowCores || lowMemory || saveData;

  /** @type {WebGL2RenderingContext | null} */
  let gl = null;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      powerPreference: lowPower ? 'default' : 'high-performance',
    });
  } catch {
    gl = null;
  }
  if (!gl) {
    hero.classList.add('no-webgl');
    return;
  }

  /* ---------- Shaders ---------------------------------------------------- */

  const VERTEX = `#version 300 es
precision highp float;

layout(location = 0) in vec4 aData; // x: u, y: v, z: seed, w: layer (0 ribbon, 1 dust)

uniform float uTime;
uniform float uAspect;
uniform vec2 uPointer;
uniform vec2 uPointerVel;
uniform float uPointerActive;
uniform float uDpr;
uniform float uSizeScale;
uniform float uInteractive;
uniform vec4 uRipples[4]; // xy origin, z start time, w strength

out vec3 vColor;
out float vAlpha;

vec3 palette(float t) {
  // Restrained champagne / ivory / bronze ribbon — one warm family, no rainbow.
  vec3 c0 = vec3(0.86, 0.72, 0.53); // champagne
  vec3 c1 = vec3(0.96, 0.89, 0.78); // ivory
  vec3 c2 = vec3(0.76, 0.62, 0.46); // bronze
  vec3 c3 = vec3(0.60, 0.60, 0.66); // graphite
  vec3 c4 = vec3(0.84, 0.74, 0.60); // sand
  float x = clamp(t, 0.0, 1.0) * 4.0;
  if (x < 1.0) return mix(c0, c1, smoothstep(0.0, 1.0, x));
  if (x < 2.0) return mix(c1, c2, smoothstep(0.0, 1.0, x - 1.0));
  if (x < 3.0) return mix(c2, c3, smoothstep(0.0, 1.0, x - 2.0));
  return mix(c3, c4, smoothstep(0.0, 1.0, x - 3.0));
}

void main() {
  float u = aData.x;
  float row = aData.y;
  float seed = aData.z;
  float layer = aData.w;
  float t = uTime;

  vec2 p;
  float z = 0.0;
  float glow = 0.0;
  vec3 color;
  float alpha;
  float size;

  if (layer < 0.5) {
    // ── Silk ribbon ──────────────────────────────────────────────────────
    float aspect = uAspect;
    float twist = row * 2.0 - 1.0;

    // World units: x spans [-aspect, aspect], y spans [-1, 1].
    float x = (u * 2.0 - 1.0) * aspect * 1.2;

    float w1 = sin(u * 5.3 + t * 0.36 + row * 2.9);
    float w2 = sin(u * 2.7 - t * 0.26 + row * 5.4 + 1.4);
    float w3 = cos(u * 8.6 + t * 0.48 - row * 3.6);

    float band = (row - 0.5) * 1.38;
    float y = band + (w1 * 0.225 + w2 * 0.165 + w3 * 0.048) * (0.55 + 0.45 * row);

    // A slow travelling pinch gives the sheet a twisted, fabric-like body.
    y += 0.095 * sin(u * 3.5 + t * 0.3 + twist * 3.1) * (0.35 + 0.65 * abs(twist));
    y += x * -0.105 + 0.075;

    z = 0.42 * sin(u * 4.3 + row * 5.4 + t * 0.34)
      + 0.16 * cos(u * 7.2 - row * 2.3 - t * 0.24);

    p = vec2(x, y) * (1.0 + z * 0.075);

    // Soften the edges of the sheet so it feels endless.
    float edge = smoothstep(0.0, 0.09, u) * (1.0 - smoothstep(0.91, 1.0, u));
    edge *= 1.0 - smoothstep(0.96, 1.28, abs(p.y));

    // ── Pointer vortex ───────────────────────────────────────────────────
    vec2 toM = p - uPointer;
    float dm2 = dot(toM, toM);
    float infl = exp(-dm2 / 0.36) * uPointerActive * uInteractive;

    float ang = infl * (1.5 + 0.32 * sin(t * 0.85 + dm2 * 3.0));
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 rot = vec2(toM.x * cs - toM.y * sn, toM.x * sn + toM.y * cs);

    p = mix(p, uPointer + rot * 0.925, min(infl, 1.0) * 0.92);
    p += uPointerVel * infl * 0.05;
    z += infl * 0.32;
    glow += infl;

    // ── Click ripples ────────────────────────────────────────────────────
    for (int k = 0; k < 4; k++) {
      vec4 rip = uRipples[k];
      float age = t - rip.z;
      if (rip.w > 0.001 && age > 0.0 && age < 2.5) {
        vec2 dv = p - rip.xy;
        float dl = length(dv) + 0.0001;
        float radius = age * 0.90;
        float width = 0.07 + age * 0.024;
        float delta = dl - radius;
        float ring = exp(-(delta * delta) / (width * width));
        float fade = 1.0 - age / 2.5;
        float amp = rip.w * fade * fade;
        p += (dv / dl) * ring * amp * 0.115;
        z += ring * amp * 0.22;
        glow += ring * amp * 0.95;
      }
    }

    float hot = clamp(glow, 0.0, 1.6);

    // Ember on the left, cyan on the right, with a slow hue current.
    float hue = u * 0.78 + row * 0.22 + 0.14 * sin(u * 3.8 + row * 4.2 + t * 0.19);
    color = palette(hue);
    color = mix(color, vec3(1.0, 0.94, 0.84), clamp(hot * 0.72, 0.0, 0.82));

    float shimmer = 0.7 + 0.3 * sin(u * 46.0 + row * 19.0 - t * 1.05 + seed * 6.2831);
    alpha = (0.46 + 0.54 * seed * seed) * shimmer * edge;
    alpha *= 0.66 + 0.4 * smoothstep(-0.62, 0.42, z);
    alpha = clamp(alpha * (1.0 + 0.85 * hot) + hot * 0.3 * (0.3 + 0.7 * seed), 0.0, 1.0);

    size = (1.7 + seed * 3.0) * (0.94 + 0.16 * z) * (1.0 + 1.25 * hot);

    // Final projected position (clip space is aspect-corrected by uAspect).
    p = vec2(p.x / aspect, p.y);
  } else {
    // ── Ambient dust grid ────────────────────────────────────────────────
    float aspect = uAspect;
    p = vec2((u * 2.0 - 1.0) * aspect * 1.04, (row * 2.0 - 1.0) * 1.04);

    float drift = t * 0.2;
    p += 0.022 * vec2(
      sin(row * 9.0 + drift + seed * 6.2831),
      cos(u * 7.5 - drift * 0.8 + seed * 4.7)
    );

    vec2 dv = p - uPointer;
    float dl = length(dv);
    float infl = exp(-(dl * dl) / 0.2) * uPointerActive * uInteractive;
    p += (dv / (dl + 0.0001)) * infl * 0.055;

    float twinkle = 0.55 + 0.45 * sin(t * (0.4 + seed * 1.1) + seed * 41.0 + u * 13.0);
    color = mix(vec3(0.56, 0.56, 0.62), vec3(0.93, 0.88, 0.8), smoothstep(0.0, 1.0, row));

    alpha = (0.09 + 0.38 * seed * seed) * twinkle + infl * 0.42;
    alpha *= 1.0 - smoothstep(0.92, 1.06, abs(row * 2.0 - 1.0));
    size = 0.85 + seed * 1.5 + infl * 1.3;

    p = vec2(p.x / aspect, p.y);
  }

  gl_Position = vec4(p, 0.0, 1.0);
  gl_PointSize = max(1.0, size * uDpr * uSizeScale);
  vColor = color;
  vAlpha = clamp(alpha, 0.0, 1.0);
}`;

  const FRAGMENT = `#version 300 es
precision highp float;

in vec3 vColor;
in float vAlpha;
out vec4 outColor;

void main() {
  // Soft luminous dot: tight gaussian core + feathered halo.
  vec2 q = gl_PointCoord - 0.5;
  float d2 = dot(q, q) * 4.0;
  if (d2 > 1.0) discard;

  float halo = exp(-d2 * 2.5) * (1.0 - smoothstep(0.55, 1.0, d2));
  float core = exp(-d2 * 9.0);
  float a = clamp((halo * 0.9 + core * 0.62) * vAlpha, 0.0, 1.0);

  // Premultiplied output for additive blending (ONE, ONE).
  outColor = vec4(vColor * a, a);
}`;

  /* ---------- Program ---------------------------------------------------- */

  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(log || 'shader compile error');
    }
    return shader;
  };

  let program;
  try {
    const vs = compile(gl.VERTEX_SHADER, VERTEX);
    const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT);
    program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || 'program link error');
    }
  } catch (error) {
    console.warn('[SilkFlow] Dot field shader failed; using CSS fallback.', error);
    hero.classList.add('no-webgl');
    return;
  }

  gl.useProgram(program);

  const U = {};
  for (const name of [
    'uTime', 'uAspect', 'uPointer', 'uPointerVel', 'uPointerActive',
    'uDpr', 'uSizeScale', 'uInteractive', 'uRipples',
  ]) {
    U[name] = gl.getUniformLocation(program, name);
  }

  /* ---------- Geometry --------------------------------------------------- */

  // Deterministic PRNG so the composition is consistent and reproducible.
  let seedState = 0x9e3779b9;
  const rand = () => {
    seedState += 0x6d2b79f5;
    let t = seedState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Point budget: low-end ≈ 3.5k, phone ≈ 7k, desktop ≈ 13k (was ~27k).
  const compact = compactScreen;
  const RIBBONS = lowPower ? 24 : compact ? 34 : 48;
  const PER_RIBBON = lowPower ? 130 : compact ? 190 : 240;
  const DUST_COLS = lowPower ? 26 : compact ? 34 : 52;
  const DUST_ROWS = lowPower ? 14 : compact ? 20 : 30;
  const dprCap = lowPower ? 1 : compact ? 1.25 : 1.5;
  const ribbonPoints = RIBBONS * PER_RIBBON;
  const dustPoints = DUST_COLS * DUST_ROWS;
  const totalPoints = ribbonPoints + dustPoints;
  const data = new Float32Array(totalPoints * 4);

  let ptr = 0;
  // Ribbons: each row is one dotted fiber of the silk sheet.
  for (let r = 0; r < RIBBONS; r += 1) {
    const rowJitter = (rand() - 0.5) * 0.55;
    for (let i = 0; i < PER_RIBBON; i += 1) {
      data[ptr++] = (i + 0.5 + (rand() - 0.5) * 0.8) / PER_RIBBON; // u along fiber
      data[ptr++] = (r + 0.5 + rowJitter) / RIBBONS; // v across sheet
      data[ptr++] = rand(); // seed → size / brightness
      data[ptr++] = 0; // layer: ribbon
    }
  }
  // Dust: jittered lattice across the viewport.
  for (let r = 0; r < DUST_ROWS; r += 1) {
    for (let c = 0; c < DUST_COLS; c += 1) {
      data[ptr++] = (c + 0.5 + (rand() - 0.5) * 0.75) / DUST_COLS;
      data[ptr++] = (r + 0.5 + (rand() - 0.5) * 0.75) / DUST_ROWS;
      data[ptr++] = rand();
      data[ptr++] = 1; // layer: dust
    }
  }

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendEquation(gl.FUNC_ADD);
  gl.blendFunc(gl.ONE, gl.ONE); // additive light on transparent canvas

  /* ---------- State ------------------------------------------------------ */

  const reduceMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reduceMotion = reduceMotionQuery.matches;

  const pointer = {
    x: 0, y: 0, tx: 0, ty: 0, vx: 0, vy: 0,
    active: 0, targetActive: 0, lastX: 0, lastY: 0,
  };
  /** @type {Array<{x: number, y: number, start: number, strength: number}>} */
  const ripples = [
    { x: 0, y: 0, start: -100, strength: 0 },
    { x: 0, y: 0, start: -100, strength: 0 },
    { x: 0, y: 0, start: -100, strength: 0 },
    { x: 0, y: 0, start: -100, strength: 0 },
  ];
  let rippleCursor = 0;
  const rippleUniform = new Float32Array(16);

  let width = 1;
  let height = 1;
  let aspect = 1;
  let flowTime = 0;
  let lastFrame = 0;
  let rafId = null;
  let heroVisible = true;
  let contextLost = false;

  const worldFromEvent = (event) => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return {
      x: ((event.clientX - rect.left) / rect.width * 2 - 1) * (rect.width / rect.height),
      y: 1 - ((event.clientY - rect.top) / rect.height) * 2,
    };
  };

  /* ---------- Sizing ----------------------------------------------------- */

  const resize = () => {
    const rect = hero.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    width = w;
    height = h;
    aspect = rect.width / Math.max(rect.height, 1);
    gl.viewport(0, 0, w, h);
  };

  /* ---------- Frame loop ------------------------------------------------- */

  const renderDotField = (dt) => {
    const speed = reduceMotion ? 0.28 : 1;
    flowTime += dt * speed;

    // Critically-damped-ish smoothing of pointer position, influence, velocity.
    const posEase = 1 - Math.exp(-dt * 11);
    const velEase = 1 - Math.exp(-dt * 6);
    const prevX = pointer.x;
    const prevY = pointer.y;
    pointer.x += (pointer.tx - pointer.x) * posEase;
    pointer.y += (pointer.ty - pointer.y) * posEase;
    pointer.active += (pointer.targetActive - pointer.active) * (1 - Math.exp(-dt * 5));
    const instVx = (pointer.x - prevX) / Math.max(dt, 0.001);
    const instVy = (pointer.y - prevY) / Math.max(dt, 0.001);
    pointer.vx += (Math.max(-3.2, Math.min(3.2, instVx)) - pointer.vx) * velEase;
    pointer.vy += (Math.max(-3.2, Math.min(3.2, instVy)) - pointer.vy) * velEase;

    for (let i = 0; i < 4; i += 1) {
      const r = ripples[i];
      const age = flowTime - r.start;
      const strength = age >= 0 && age < 2.5 ? r.strength : 0;
      rippleUniform[i * 4] = r.x;
      rippleUniform[i * 4 + 1] = r.y;
      rippleUniform[i * 4 + 2] = r.start;
      rippleUniform[i * 4 + 3] = strength;
    }

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(program);

    gl.uniform1f(U.uTime, reduceMotion ? flowTime * 0.55 : flowTime);
    gl.uniform1f(U.uAspect, aspect);
    gl.uniform2f(U.uPointer, pointer.x, pointer.y);
    gl.uniform2f(U.uPointerVel, pointer.vx, pointer.vy);
    gl.uniform1f(U.uPointerActive, pointer.active);
    gl.uniform1f(U.uDpr, Math.min(window.devicePixelRatio || 1, dprCap));
    gl.uniform1f(U.uSizeScale, compact ? 1.34 : 1.2);
    gl.uniform1f(U.uInteractive, 1.0);
    gl.uniform4fv(U.uRipples, rippleUniform);

    gl.bindVertexArray(vao);
    gl.drawArrays(gl.POINTS, 0, totalPoints);
    gl.bindVertexArray(null);
  };

  // Frame pacing: 30 fps budget on low-end / reduced-motion setups, with an
  // automatic fallback if a slow machine can't hold 60 fps.
  let frameInterval = lowPower || reduceMotion ? 30 : 0;
  let lastDrawn = 0;
  let slowStreak = 0;

  const frame = (now) => {
    rafId = null;
    if (!heroVisible || document.hidden || contextLost) return;
    if (frameInterval > 0 && now - lastDrawn < frameInterval) {
      rafId = requestAnimationFrame(frame);
      return;
    }
    const rawDt = Math.max(0.001, (now - lastDrawn) / 1000 || 0.016);
    lastDrawn = now;
    lastFrame = now;
    if (!lowPower && !reduceMotion && frameInterval === 0) {
      // Degrade gracefully to a 30 fps budget if frames consistently run long.
      slowStreak = rawDt > 0.027 ? slowStreak + 1 : Math.max(0, slowStreak - 1);
      if (slowStreak > 45) frameInterval = 30;
    }
    renderDotField(Math.min(0.05, rawDt));
    rafId = requestAnimationFrame(frame);
  };

  const start = () => {
    if (rafId !== null || contextLost) return;
    lastFrame = performance.now();
    lastDrawn = lastFrame;
    rafId = requestAnimationFrame(frame);
  };
  const stop = () => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
  };
  const syncPlayback = () => {
    if (heroVisible && !document.hidden && !contextLost) start();
    else stop();
  };

  /* ---------- Interaction ------------------------------------------------ */

  hero.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch' && event.buttons === 0) return;
    const world = worldFromEvent(event);
    pointer.tx = world.x;
    pointer.ty = world.y;
    pointer.targetActive = 1;
    if (event.pointerType === 'touch') pointer.active = Math.max(pointer.active, 0.6);
  });

  const releasePointer = () => {
    pointer.targetActive = 0;
  };
  hero.addEventListener('pointerleave', releasePointer);
  hero.addEventListener('pointercancel', releasePointer);
  hero.addEventListener('pointerup', (event) => {
    if (event.pointerType === 'touch') releasePointer();
  });

  hero.addEventListener('pointerdown', (event) => {
    // Let links and buttons do their job without spawning a ripple.
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('a, button, input, textarea, select')) return;
    const world = worldFromEvent(event);
    pointer.tx = world.x;
    pointer.ty = world.y;
    pointer.targetActive = 1;
    pointer.active = Math.max(pointer.active, 0.65);
    const ripple = ripples[rippleCursor % ripples.length];
    rippleCursor += 1;
    ripple.x = world.x;
    ripple.y = world.y;
    ripple.start = flowTime;
    ripple.strength = reduceMotion ? 0.55 : 1.0;
  });

  /* ---------- Observers / lifecycle -------------------------------------- */

  const resizeObserver = new ResizeObserver(() => {
    resize();
    if (reduceMotion) renderDotField(0); // keep the static frame crisp after resize
  });
  resizeObserver.observe(hero);

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        // Pause once the hero is (almost) offscreen. Keeping a 2% sliver of
        // the hero visible while the studio fills the viewport would waste GPU
        // time — and on software renderers it can starve video encoding.
        heroVisible = Boolean(entry) && entry.isIntersecting && entry.intersectionRatio >= 0.05;
        syncPlayback();
      },
      { threshold: [0, 0.05, 0.2, 0.5, 1] },
    );
    io.observe(hero);
  }

  document.addEventListener('visibilitychange', syncPlayback);
  if (typeof reduceMotionQuery.addEventListener === 'function') {
    reduceMotionQuery.addEventListener('change', (event) => {
      reduceMotion = event.matches;
    });
  }

  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    contextLost = true;
    stop();
    hero.classList.add('no-webgl');
  });

  resize();
  renderDotField(0);
  syncPlayback();
}

/* ========================================================================== */
/*  Cursor glow                                                                */
/* ========================================================================== */

function initPointerGlow() {
  const glow = document.getElementById('pointer-glow');
  if (!glow) return;
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (!finePointer) return;
  // Skip the extra animated layer on low-end devices and reduced-motion setups.
  const lowCores = typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0 && navigator.hardwareConcurrency <= 4;
  const lowMemory = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory > 0 && navigator.deviceMemory <= 4;
  if (lowCores || lowMemory || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  let targetX = window.innerWidth / 2;
  let targetY = window.innerHeight / 2;
  let x = targetX;
  let y = targetY;
  let active = false;
  let raf = null;

  const tick = () => {
    x += (targetX - x) * 0.14;
    y += (targetY - y) * 0.14;
    glow.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    if (active && (Math.abs(targetX - x) > 0.4 || Math.abs(targetY - y) > 0.4)) {
      raf = requestAnimationFrame(tick);
    } else {
      raf = null;
    }
  };

  window.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    targetX = event.clientX;
    targetY = event.clientY;
    if (!active) {
      active = true;
      x = targetX;
      y = targetY;
      glow.classList.add('is-visible');
    }
    if (raf === null) raf = requestAnimationFrame(tick);
  });
  document.addEventListener('pointerleave', () => {
    active = false;
    glow.classList.remove('is-visible');
  });
}

/* ========================================================================== */
/*  Nav + scroll reveal                                                        */
/* ========================================================================== */

function initPageChrome() {
  const nav = document.getElementById('site-nav');
  if (nav) {
    const syncNav = () => nav.classList.toggle('is-scrolled', window.scrollY > 24);
    syncNav();
    window.addEventListener('scroll', syncNav, { passive: true });
  }

  const year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());

  const reveals = Array.from(document.querySelectorAll('[data-reveal]'));
  if (!reveals.length) return;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (reduceMotion || !('IntersectionObserver' in window)) {
    for (const el of reveals) el.classList.add('is-visible');
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.12, rootMargin: '0px 0px -6% 0px' },
  );
  for (const el of reveals) observer.observe(el);
}

function boot() {
  initDotField();
  initPointerGlow();
  initPageChrome();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
