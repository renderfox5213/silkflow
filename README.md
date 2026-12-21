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
- **Frame-accurate export with real audio muxing** to **WebM (VP9/VP8 + Opus)** or **MP4 (H.264 + AAC, with Opus-in-MP4 fallback)** using hand-written, zero-dependency muxers. Source audio is decoded and encoded on-device with WebCodecs and interleaved with video; choose **Mute** for a video-only file.
- **Resolution and bitrate controls.** Output width and height are editable, aspect-locked inputs (rounded to even pixels) shared between the Settings menu and Output panel. Pick an automatic quality-based video bitrate or a fixed 2–40 Mbps value, and an audio bitrate from 64–320 kbps.
- **Live stopwatch and rolling ETA.** Export runs in a blocking render window (the workspace behind it is dimmed and inert until you cancel or dismiss it) with progress, phase, a ticking stopwatch and an ETA based on recent throughput. Finished files download automatically and remain available through **Save again**.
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
| WebCodecs `AudioEncoder` + Web Audio decode | Source-audio muxing | Chromium-based browsers; if unavailable SilkFlow exports video-only with a visible note |
| H.264 encoder | MP4 export | Not every Chromium build ships one; SilkFlow probes codecs and falls back to WebM |
| AAC encoder | MP4 audio | Preferred when available; otherwise SilkFlow falls back to Opus-in-MP4 and says so in the result |
| VP9 or VP8 encoder | WebM export | Broad support in Chromium-based browsers |
| Opus encoder | WebM audio (and MP4 fallback) | Broad support alongside WebCodecs audio |

> **Audio:** When **Keep source audio** is selected, the source track is decoded with the Web Audio API, trimmed or silence-padded to the exported video duration, encoded with `AudioEncoder`, and muxed by the built-in WebM/MP4 muxers. A clip with no decodable audio track (or a browser without `AudioEncoder`) gracefully falls back to a video-only export and reports that in the render result.

## Command-line companion

Need batch renders, scripted pipelines or a terminal workflow? The standalone **SilkFlow CLI** uses the same three modes and motion-estimation approach in a Node.js terminal tool powered by `ffmpeg`, with matching resolution/bitrate controls, audio muxing, a live stopwatch/rolling ETA and an interactive prompt mode.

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

# Resolution, bitrates and interactive setup
silkflow clip.mp4 flow 60 high --width 1280 --video-bitrate 8M --audio-bitrate 192k
silkflow --interactive clip.mp4
```

Requires Node.js 18+ and `ffmpeg`/`ffprobe`. See the [CLI repository](https://github.com/renderfox5213/silkflow-cli) for all modes, quality presets, options, and examples.

| | Browser studio | SilkFlow CLI |
| --- | --- | --- |
| Runs in | Browser (WebCodecs + WebGL2) | Terminal (Node.js + ffmpeg) |
| Workflow | Live preview, split compare, scrub, export | Headless file-to-file render or `--interactive` prompts |
| Modes | Linear blend, optical flow, shutter trail | Linear blend, optical flow, shutter trail |
| Audio | Source audio muxed on-device (Opus / AAC, Opus fallback); Mute option | Source audio preserved by default (`--mute` to drop), selectable audio bitrate |
| Resolution / bitrate | Aspect-locked even width/height, Auto or fixed video bitrate, audio bitrate | `--width`/`--height`, `--video-bitrate`, `--audio-bitrate` |
| Progress | Ticking stopwatch + rolling-window ETA | Live stopwatch + rolling-window ETA |
| Output | MP4 / WebM download | MP4 / WebM file on disk |
| Best for | Interactive grading and preview | Batch jobs, long clips, scripted pipelines |

## Using the studio

1. Open [studio.html](./studio.html), then drop in an MP4/WebM/MOV (or click **Demo clip** to synthesise a motion-rich clip locally — **Try a demo clip** on the landing page opens `studio.html?demo=1` and generates it automatically).
2. SilkFlow reads the metadata and measures the native FPS with `requestVideoFrameCallback`. The source card shows resolution, duration, measured cadence and confidence.
3. Pick a **Target output FPS** or use the 60 / 120 / 240 presets; the sub-frame stepper is always kept in sync so the cadence stays exact. New clips default to **2 sub-frames** (three output frames per source frame). The formula line shows the multiplier and total output frame count.
4. Choose a **Blend mode** and tune the shutter angle (and decay, in trail mode).
5. Press **Play** for a live preview of interpolated frames, drag the **timeline** to scrub, and toggle **Split view** to compare with the original.
6. Use the top **File** menu to open, demo, export or close a project, and **Settings** to set export quality (Compact / High / Master), output width/height, video/audio bitrate, audio keep/mute and viewer quality. Pick **WebM** or **MP4** in Output, then hit **Export video**. Export stays disabled while sub-frames are 0 (no new frames would be created). While rendering, a render window takes focus, blocks the workspace behind it and shows progress, phase, a ticking stopwatch and live rolling-window ETA. Cancel any time — nothing is saved. Completed downloads start automatically and remain available through **Save again**; the result line reports whether audio was muxed (Opus/AAC), muted, or skipped for lack of source audio.

### Export quality, resolution and bitrates

Open **Settings** (top menu bar) or use the **Output** panel in the inspector to choose how the exported file is encoded. Every export control is mirrored between the two places (edit either one; the other stays in sync), and they affect export only. **Viewer quality** controls preview rendering and never changes the delivered file.

| Quality | Internal value | Auto target bitrate | Notes |
| --- | --- | --- | --- |
| Compact | `standard` | `0.05 × width × height × outputFps` | Smallest files; good for quick drafts |
| High | `high` | `0.09 × width × height × outputFps` | Default balance of size and detail |
| Master | `master` | `0.16 × width × height × outputFps` | Highest bitrate for detailed footage |

Auto target bitrate is based on the chosen output dimensions (not the source dimensions) and clamped to 1–80 Mbps.

| Control | Options | Notes |
| --- | --- | --- |
| Resolution | Editable width and height inputs | Aspect ratio stays locked to the source; editing one side derives the other. Values are rounded to even pixels and clamped to the renderer's maximum texture size. |
| Video bitrate | Auto, 2 / 4 / 6 / 8 / 12 / 16 / 24 / 40 Mbps | **Auto** uses the quality table above; a fixed value overrides it. |
| Audio bitrate | 64 / 96 / 128 / 160 / 192 / 256 / 320 kbps | Default 160 kbps. |
| Audio | Keep source audio / Mute (video-only) | Default keeps source audio. WebM encodes Opus; MP4 prefers AAC-LC and falls back to Opus-in-MP4 with a note when AAC is unavailable. |

The live deliverable summary in the Output panel updates with the chosen format, codec, quality, output dimensions and audio setting.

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
main.js     → app state, UI wiring, playback preview, export pipeline, stopwatch & rolling ETA
audio.js    → source-audio decode, Opus/AAC encoding and resampling/trim/pad helpers
renderer.js → SilkRenderer (WebGL2/GLSL + Canvas 2D fallback) & MotionEstimator
video-analyzer.js → metadata helpers, rVFC FPS detection, frame-accurate seeks
muxer.js    → WebMMuxer (EBML) & MP4Muxer (ISO BMFF), audio tracks + codec probing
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

1. When **Keep source audio** is enabled, the source file's audio track is decoded with the Web Audio API and a WebCodecs audio codec is probed (Opus for WebM; AAC-LC then Opus for MP4). If decoding or probing fails, export continues video-only and the result explains why.
2. The source URL is opened in a second, off-screen `<video>`, scaled into an export renderer sized to the resolved output width/height.
3. For each source interval `k`, the B frame is decoded once via a frame-midpoint seek (`seekToFrame`), pushed into the P/A/B ring (which also runs motion estimation in flow mode), and then `subFrames + 1` output frames are rendered at `α = j / (subFrames + 1)`. A final output frame is rendered at `α = 1` on the last source frame.
4. Each rendered frame becomes a `VideoFrame` (timestamp spaced by `1e6 / outputFps` µs), is encoded with `VideoEncoder` (forcing a keyframe roughly every two seconds), and is closed immediately. Backpressure keeps the encoder queue shallow.
5. The audio track is trimmed or silence-padded to the exported video duration, encoded into `EncodedAudioChunk`s with `AudioEncoder`, and added to the muxer. Audio chunks are buffered until encoding succeeds so a runtime failure can still fall back to video-only without corrupting the container.
6. Video and audio chunks are interleaved by timestamp and wrapped by `WebMMuxer` (EBML/Matroska with an `A_OPUS` track and OpusHead) or `MP4Muxer` (ISO BMFF with video/audio `trak`s, `esds` for AAC or `dOps` for Opus), flushed, and offered as an automatic download.
7. Cancellation via **Cancel render** aborts the loop and audio encode; `finally` closes any in-flight frame, closes both encoders, disposes the export renderer, and tears down the off-screen video.

Stopwatch and ETA logic: before export, a preflight estimate is derived from output dimensions, frame counts, mode, container, quality and audio work. During export, a timer ticks the elapsed stopwatch several times per second while progress updates feed a rolling-window throughput tracker (recent samples, lightly smoothed) for the remaining-time estimate, shown in the render window's status row and ETA badge.

## Troubleshooting

- **Export is disabled** — the clip has 0 sub-frames, so no new frames would be created. Raise **Target output FPS** or the sub-frame stepper first.
- **MP4 export is unavailable** — your browser build does not expose an H.264 `VideoEncoder`. Export WebM, or use a Chromium build with H.264 support.
- **Exported file has no audio** — check the result line: it reports whether audio was muted, the source had no decodable audio track, `AudioEncoder` was unavailable, or encoding failed. Confirm **Audio** is set to **Keep source audio**, unmute the source track if needed, and check the browser supports WebCodecs audio; for guaranteed batch audio processing use the [SilkFlow CLI](https://github.com/renderfox5213/silkflow-cli).
- **MP4 audio falls back to Opus** — this browser build has no AAC `AudioEncoder`; WebM uses Opus natively, while MP4 carries Opus-in-MP4 with a note in the render result so players that lack Opus-in-MP4 support can be avoided. Use WebM for broad Opus compatibility.
- **Preview feels slow** — lower **Viewer quality** in Settings, or reduce the output width/height in the Output panel.
- **WebGL2 is unavailable** — SilkFlow falls back to Canvas 2D for preview and export; export still needs WebCodecs.

## Privacy

SilkFlow has no backend, no analytics, no cookies and no network calls at runtime. Fonts are vendored locally. The only bytes that leave the page are the files you explicitly download.

## License

MIT © renderfox5213. See [LICENSE](./LICENSE).
