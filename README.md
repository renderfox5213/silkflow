# SilkFlow

**Motion, made effortless.** SilkFlow is an open-source, in-browser motion lab: import a clip, let it detect the native frame rate, generate exact in-between frames with optical-flow interpolation or cinematic motion blur, preview against the original with a split-screen slider, and export a real video file — all on your own device.

Made by [renderfox5213](https://github.com/renderfox5213) · [github.com/renderfox5213/silkflow](https://github.com/renderfox5213/silkflow)

## Highlights

- **Zero uploads.** Files are decoded with the browser's own video decoder and encoded with WebCodecs. Nothing is sent anywhere.
- **Automatic cadence detection.** Native FPS is measured from presented-frame timestamps via `requestVideoFrameCallback`, then snapped to standard rates such as 23.976 / 29.97 / 30 / 59.94 / 60.
- **Interpolation + sub-frames.** Output cadence is always an exact multiple of the source: `targetFps = sourceFps × (subFrames + 1)`, with 0–15 exact sub-frames generated between each pair of original frames. Clips start at **2 sub-frames** (3× native cadence) so the preview is immediately interpolated; presets jump to 60 / 120 / 240 fps (or their NTSC equivalents). Setting sub-frames to 0 leaves the clip unchanged, so export stays disabled until at least one new frame is added.
- **Three blend modes**
  - **Linear blend** — 50/50 crossfade between neighbouring frames.
  - **Optical flow** — block-matched motion vectors guide every exposure sample along the path of movement, with confidence-weighted fallback so sharp text and edges are never bent by uncertain vectors.
  - **Shutter trail** — trailing exposure samples with exponential decay, controlled by a physical shutter angle (0–360°).
- **Dedicated studio workspace.** A separate `studio.html` app shell with a media rail, precision viewer, frame transport and an inspector for cadence, motion and output.
- **Real-time WebGL2 preview.** A rolling three-frame texture ring (P, A, B) feeds a 12-sample GLSL ES 3.00 fragment shader. A Canvas 2D fallback keeps preview and export working without WebGL2.
- **Split-screen comparison.** Drag the divider to compare the untouched original on the left with the processed preview on the right.
- **Frame-accurate export** to **WebM (VP9/VP8)** or **MP4 (H.264)** using hand-written, zero-dependency muxers. Export runs in a blocking render window (the workspace behind it is dimmed and inert until you cancel or dismiss it), auto-downloads the finished file and keeps a "Save again" link. An ETA badge estimates the time up front and updates while rendering.
- **Lightweight by default.** No frameworks, no blur filters, lazy-rendered landing sections, and an adaptive hero point cloud that cuts particle count, pixel ratio and frame rate on low-core / low-memory / mobile devices.
- **Memory-aware.** Object URLs are revoked, `VideoFrame`s are closed immediately, `VideoEncoder`s are closed on every path, and GPU textures/canvases are recycled or released.

## Run it

There is no build step and no dependency to install. Serve the folder over HTTP (ES modules need it) and open it in a modern browser:

```bash
python3 -m http.server 8080
# landing page:  http://localhost:8080/index.html
# studio:        http://localhost:8080/studio.html
# instant demo:  http://localhost:8080/studio.html?demo=1
```

Or use any static server, e.g. `npx serve .`. The studio is a standalone page; the landing page links straight to it.

### Browser support

| Capability | Needed for | Notes |
| --- | --- | --- |
| ES modules, WebGL2 / Canvas 2D | Landing page + preview | All current browsers |
| `requestVideoFrameCallback` | Accurate FPS detection & presentation sync | Chromium, Safari 15.4+, Firefox 132+; falls back to 30 fps assumption |
| WebCodecs `VideoEncoder` | Export + demo clip generator | Chromium-based browsers and Safari 16.4+; Firefox support varies |
| H.264 encoder | MP4 export | Not every Chromium build ships one; SilkFlow probes codecs and falls back to WebM |
| VP9 or VP8 encoder | WebM export | Broad support in Chromium-based browsers |

> **Audio:** v1 writes video tracks only; audio is not muxed. The UI discloses this next to the export controls.

## Command-line companion

Need batch renders, headless processing, or audio muxing? The standalone **SilkFlow CLI** uses the same three modes and motion-estimation approach in a Node.js terminal tool powered by `ffmpeg`.

Install it globally:

```bash
npm install -g https://github.com/renderfox5213/silkflow-cli
```

Then render a clip:

```bash
# Optical-flow motion blur at 60 fps, High quality
silkflow clip.mp4 "optical flow" 60 high

# Shutter trail at 120 fps, Master quality, WebM with audio
silkflow clip.mp4 shutter trail 120 master --format webm

# Native-cadence linear blend
silkflow clip.mp4 "linear blend" high
```

Requires Node.js 18+ and `ffmpeg`/`ffprobe`. See the [CLI repository](https://github.com/renderfox5213/silkflow-cli) for all modes, quality presets, options, and examples.

| | Browser studio | SilkFlow CLI |
| --- | --- | --- |
| Runs in | Browser (WebCodecs + WebGL2) | Terminal (Node.js + ffmpeg) |
| Workflow | Live preview, split compare, scrub, export | Headless file-to-file render |
| Modes | Linear blend, optical flow, shutter trail | Linear blend, optical flow, shutter trail |
| Audio | Video-only export in v1 | Source audio preserved by default (`--mute` to drop) |
| Output | MP4 / WebM download | MP4 / WebM file on disk |
| Best for | Interactive grading and preview | Batch jobs, long clips, scripted pipelines |

## Using the studio

1. Open [studio.html](./studio.html), then drop in an MP4/WebM/MOV (or click **Demo clip** to synthesise a motion-rich clip locally — **Try a demo clip** on the landing page opens `studio.html?demo=1` and generates it automatically).
2. SilkFlow reads the metadata and measures the native FPS with `requestVideoFrameCallback`. The source card shows resolution, duration, measured cadence and confidence.
3. Pick a **Target output FPS** or use the 60 / 120 / 240 presets; the sub-frame stepper is always kept in sync so the cadence stays exact. New clips default to **2 sub-frames** (three output frames per source frame). The formula line shows the multiplier and total output frame count.
4. Choose a **Blend mode** and tune the shutter angle (and decay, in trail mode).
5. Press **Play** for a live preview of interpolated frames, drag the **timeline** to scrub, and toggle **Split view** to compare with the original.
6. Use the top **File** menu to open, demo, export or close a project, and **Settings** to set export quality (Compact / High / Master), export resolution (Original / 75% / 50%) and viewer quality. Pick **WebM** or **MP4** in Output, then hit **Export video**. Export stays disabled while sub-frames are 0 (no new frames would be created). While rendering, a render window takes focus, blocks the workspace behind it and shows progress, phase and live ETA. Cancel any time — nothing is saved. Completed downloads start automatically and remain available through **Save again**.

### Export quality and resolution

Open **Settings** (top menu bar) or use the **Output** panel in the inspector to choose how the exported file is encoded. Quality and resolution affect export only; **Viewer quality** controls preview rendering and never changes the delivered file.

| Quality | Internal value | Target bitrate | Notes |
| --- | --- | --- | --- |
| Compact | `standard` | `0.05 × width × height × outputFps` | Smallest files; good for quick drafts |
| High | `high` | `0.09 × width × height × outputFps` | Default balance of size and detail |
| Master | `master` | `0.16 × width × height × outputFps` | Highest bitrate for detailed footage |

Target bitrate is clamped to 1–80 Mbps after resolution scaling.

| Resolution | Scale | Effect |
| --- | --- | --- |
| Original | 100% | Keep source dimensions |
| 75% | 0.75× | Smaller file and faster render; bitrate scales with pixel area |
| 50% | 0.5× | Draft-friendly output; bitrate scales with pixel area |

Exported dimensions are rounded to even numbers for broad codec compatibility. The live deliverable summary in the Output panel updates with the chosen format, codec, quality, and resolution percentage.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Space` / `K` | Play / pause |
| `←` / `→` | Step one output frame backward / forward |
| `Home` | Jump to the first frame |
| `S` | Toggle split compare |
| `L` | Toggle loop playback |
| `Esc` | Dismiss the render window once it has finished (or failed) |

### Cadence details

Because every in-between frame is inserted between two originals, the cadence relationship is exact:

```
targetFps = sourceFps × (subFrames + 1)          subFrames ∈ [0, 15]

outputFrames = (sourceFrames − 1) × (subFrames + 1) + 1
```

Typing a target FPS that is not a whole multiple of the source snaps to the nearest exact cadence and explains the snap underneath the field. An NTSC source at 29.97 fps maps the 60 fps preset to 59.94 fps, 120 → 119.88, and so on.

## How it works

```
index.html  → landing page only (hero, features, modes, craft, footer)
styles.css  → landing styles + self-hosted fonts
landing.js  → WebGL2 dot-silk hero field, cursor glow, nav + scroll reveals
studio.html → standalone studio app shell (rail, viewer, transport, inspector, render window)
studio.css  → studio styles
main.js     → app state, UI wiring, playback preview, export pipeline, ETA
renderer.js → SilkRenderer (WebGL2/GLSL + Canvas 2D fallback) & MotionEstimator
video-analyzer.js → metadata helpers, rVFC FPS detection, frame-accurate seeks
muxer.js    → WebMMuxer (EBML) & MP4Muxer (ISO BMFF) + codec probing
demo.js     → synthetic demo clip generator (Canvas 2D → WebCodecs → muxer)
assets/     → favicon + self-hosted woff2 fonts
```

### Blending math

Let `A` and `B` be consecutive source frames and `α ∈ [0, 1]` the output frame's position between them.

**Linear crossfade**

```
I(x, α) = (1 − α)·A(x) + α·B(x)
```

**Smart directional blur (optical flow)** — with a displacement field `D(x)` pointing from A to B, the flow-compensated frame at relative time `τ` is

```
F(x, τ) = (1 − clamp(τ))·A(x − τ·D) + clamp(τ)·B(x + (1 − τ)·D)
```

A centred exposure window of `uShutter` source-frame intervals is integrated with 12 stratified, per-pixel-jittered samples:

```
I(x) = (1/N) · Σ F(x, α + (i + jitter)/N · uShutter − uShutter/2)
```

**Shutter trail**

```
τᵢ = α − (i + jitter)/N · uShutter
wᵢ = uDecay^(α − τᵢ)
I(x) = Σ wᵢ · F_trail(x, τᵢ) / Σ wᵢ
```

where `F_trail` blends P→A for `τ < 0` and A→B for `τ ∈ [0, 1]`. `uDecay = 1` is a uniform box shutter; smaller values fade older samples.

**Shutter angle to exposure.** A `θ°` shutter exposes for `θ/360` of one output frame. In source-frame intervals:

```
uShutter = (θ / 360) · sourceFps / outputFps = (θ / 360) / (subFrames + 1)
```

At 180° and 2× interpolation, `uShutter = 0.25`: the exposure spans a quarter of a source-frame interval, equivalent to a 1/120 s exposure at 60 fps.

### Motion estimation

`MotionEstimator` in `renderer.js` downsamples both frames to a 192-pixel-wide luma buffer and divides A into a 40×~23 grid. Each cell is seeded from the temporal prior, zero, and its left/top neighbours, then refined with a coarse-to-fine 8-neighbour hill climb, a parabolic sub-pixel fit, and a match-confidence score. Flat blocks are zeroed. An edge-aware 3×3 filter (weighted by luma similarity and confidence) preserves motion boundaries around text and objects instead of smearing vectors across them. The result is uploaded as an `RGBA16F` texture — `(u, v, confidence)` — in UV units and sampled with hardware bilinear filtering. In the shader, low-confidence cells fall back to a clean crossfade so uncertain vectors never bend sharp type or edges.

### Shader uniforms

| Uniform | Type | Meaning |
| --- | --- | --- |
| `uTexP`, `uTexA`, `uTexB` | `sampler2D` | Source frames at relative times −1, 0, +1 |
| `uFlow` | `sampler2D` | `RG16F` motion field, UV displacement A→B |
| `uAlpha` | `float` | α, position inside the A→B interval |
| `uShutter` | `float` | Exposure length in source-frame intervals |
| `uDecay` | `float` | Per-source-frame weight decay in `(0, 1]` |
| `uMode` | `float` | `0` crossfade, `1` flow, `2` trail |
| `uCompare` | `float` | `1` draws original on the left of the split |
| `uSplit` | `float` | Split position in UV x (`0..1`) |
| `uResolution` | `vec2` | Drawing buffer size in pixels |
| `uHasFlow` | `float` | `1` when the flow texture is valid |

### Export pipeline

1. The source URL is opened in a second, off-screen `<video>`.
2. For each source interval `k`, the B frame is decoded once via a frame-midpoint seek (`seekToFrame`), pushed into the P/A/B ring (which also runs motion estimation in flow mode), and then `subFrames + 1` output frames are rendered at `α = j / (subFrames + 1)`. A final output frame is rendered at `α = 1` on the last source frame.
3. Each rendered frame becomes a `VideoFrame` (timestamp spaced by `1e6 / outputFps` µs), is encoded with `VideoEncoder` (forcing a keyframe roughly every two seconds), and is closed immediately. Backpressure keeps the encoder queue shallow.
4. Encoded chunks are wrapped by `WebMMuxer` or `MP4Muxer`, flushed, and offered as an automatic download.
5. Cancellation via **Cancel render** aborts the loop; `finally` closes any in-flight frame, closes the encoder, disposes the export renderer, and tears down the off-screen video.

ETA logic: before export, a preflight estimate is derived from frame counts, mode, container and quality. During export, progress after each encoded frame gives a smoothed remaining-time estimate from elapsed time, shown in the render window's status row and ETA badge.

## Troubleshooting

- **Export is disabled** — the clip has 0 sub-frames, so no new frames would be created. Raise **Target output FPS** or the sub-frame stepper first.
- **MP4 export is unavailable** — your browser build does not expose an H.264 `VideoEncoder`. Export WebM, or use a Chromium build with H.264 support.
- **Exported file has no audio** — browser exports are video-only in v1. For audio and batch jobs, use the [SilkFlow CLI](https://github.com/renderfox5213/silkflow-cli).
- **Preview feels slow** — lower **Viewer quality** in Settings, or export at 75% / 50% resolution.
- **WebGL2 is unavailable** — SilkFlow falls back to Canvas 2D for preview and export; export still needs WebCodecs.

## Privacy

SilkFlow has no backend, no analytics, no cookies and no network calls at runtime. Fonts are vendored locally. The only bytes that leave the page are the files you explicitly download.

## License

MIT © renderfox5213. See [LICENSE](./LICENSE).
