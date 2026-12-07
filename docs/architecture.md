# Architecture

## Design Philosophy

slopdaw is maintained exclusively by AI coding agents and runs 100% locally in the browser. Architecture choices prioritize:

1. **Deterministic, bare-metal client performance** — WASM SIMD128, flat Struct-of-Arrays (SoA) memory layouts, lock-free ring buffers, and WGSL shaders.
2. **Strict real-time isolation** — audio rendering never competes with GC, DOM layout, or disk I/O.
3. **Static verifiability** — strong type systems (Rust + strict TypeScript), deterministic DSP tests, and single-command verification (`scripts/check.sh`).
4. **Identical real-time and offline DSP** — the exact same compiled Rust DSP graph renders live playback and offline export.

## Tech Stack

| Layer | Technology | Role |
| --- | --- | --- |
| **Audio / DSP Core** | Rust (`crates/dsp`) -> `wasm32-unknown-unknown` + `+simd128` | Mixing, routing, sample-accurate scheduling, all built-in plugins, metering, FFT |
| **WASM Engine ABI** | Rust (`crates/engine-wasm`) | Raw `extern "C"` memory/ring-buffer interface (no `wasm-bindgen` on audio hot path) |
| **Audio I/O** | Web Audio API (`AudioContext` + single `AudioWorkletProcessor`) + `getUserMedia` | Low-latency playback and raw mic capture |
| **Timeline & Visuals** | WebGPU (WGSL) | 60–120 FPS waveforms, beat grid, playhead, clip regions, FFT spectrum, level/GR meters |
| **GPU Compute (Async)** | WebGPU Compute Shaders (where beneficial) | Fast multi-resolution waveform peak-pyramid generation and heavy offline analysis |
| **UI Shell** | TypeScript (strict), Vite, SolidJS | Transport, track headers, mixer strips, plugin knobs, dialogs |
| **Background Workers** | Web Workers + WebCodecs `AudioDecoder` | Audio file decode/encode, OPFS I/O, offline rendering |
| **Local Storage** | OPFS (`FileSystemSyncAccessHandle`) | Fast local storage for audio takes, imported beats, and project state |

> **Why WebGPU is NOT used for real-time audio callbacks:** Web Audio processes 128-sample blocks (~2.67 ms at 48 kHz). GPU command submission and readback are asynchronous and add multi-millisecond latency jitter, causing audible dropouts. Real-time DSP runs on CPU via WASM SIMD128 inside `AudioWorklet`; WebGPU owns rendering (60–120 FPS) and optional async/offline compute.

## Threading & Dataflow

```
+-----------------------------------------------------------------------+
| Main Thread                                                           |
|  - SolidJS UI Shell (transport, mixer controls, plugin knobs, modals) |
|  - WebGPU Renderer (rAF 60-120 FPS: waveforms, grid, meters, FFT)     |
|    reads lock-free Telemetry/Meter snapshot from SharedArrayBuffer    |
+-------------------+-------------------------------+-------------------+
                    | Command RingBuffer (SPSC)     | Worker messages
                    v                               v
+-----------------------------------+   +-------------------------------+
| AudioWorklet Thread (Real-Time)   |   | I/O & Render Web Worker       |
|  - Single AudioWorkletProcessor   |   |  - OPFS SyncAccessHandle I/O  |
|  - Rust/WASM SIMD128 DSP Engine   |   |  - Audio decode (MP3/WAV/etc) |
|  - 128-sample quantum, 0 alloc    |   |  - Peak mipmap generation     |
|  - Writes meter/FFT snapshot      |   |  - Offline bounce (same WASM) |
|  - Streams mic PCM -> Rec RingBuf |-->|  - WAV/MP3/FLAC encoding      |
+-----------------------------------+   +-------------------------------+
```

### Shared Memory & Isolation Requirements
- `SharedArrayBuffer` is used for lock-free SPSC ring buffers:
  1. **UI -> Audio Command Ring**: transport commands, parameter changes, clip/graph updates.
  2. **Audio -> UI Telemetry Buffer**: double/triple-buffered atomic snapshot of playhead sample position, per-track peak/RMS, plugin GR, LUFS, and FFT bins.
  3. **Mic Capture -> I/O Worker Ring**: raw f32 PCM samples from microphone capture for zero-drop streaming to OPFS.
- The dev server and production host **must** serve:
  - `Cross-Origin-Opener-Policy: same-origin`
  - `Cross-Origin-Embedder-Policy: require-corp`

## Real-Time Audio Invariants (Non-Negotiable)

Inside the `AudioWorklet` render callback (`process()`):

1. **Zero heap allocations** — all DSP state, delay lines, FFT scratch buffers, and mixing buses are preallocated during initialization or off-thread graph preparation.
2. **Zero locks or blocking** — communication uses lock-free atomics / SPSC ring buffers only.
3. **Zero JS garbage** — no object/array creation or `postMessage` calls per 128-sample quantum.
4. **De-zippered parameters** — all gain, pan, filter frequency/Q, and dynamics parameters use per-sample or per-block smoothing to avoid clicks/zipper noise.
5. **Denormal protection** — flush subnormals to zero (or add tiny DC offset / handle in DSP loops) so reverb/filter tails never spike CPU.
6. **Sample-accurate timing** — transport position, loop wraps, clip start/end, and fades are computed in integer sample indices (`u64` / `i64`), not floating-point seconds.

## Audio Data Model

- **Internal format**: 32-bit float (`f32`), planar (separate L/R channel arrays for SIMD vectorization), project sample rate (default 48 kHz; resampled on import if needed).
- **Audio assets**: Stored raw in OPFS with a precomputed multi-resolution peak pyramid (min/max pairs at powers-of-two block sizes: 64, 256, 1024, 4096, 16384 samples) so WebGPU can draw any zoom level in O(viewport width) without scanning raw PCM.
- **Graph updates**: Heavy mutations (adding tracks, loading audio buffers, reconfiguring plugin chains) prepare new state off the audio thread and swap atomically/cleanly at quantum boundaries.

## Verification & Agentic Engineering Practices

To keep iteration fast and avoid bloated test suites or silent audio bugs:

- **Default to no unit tests**: Do not write tests for straightforward wiring, state getters/setters, or UI chrome. Add a test only when logic is subtle enough that you aren't 100% sure it is right, when locking down a non-obvious bug fix, or when proving a hard real-time invariant.
- **Types eliminate whole test categories**: Use distinct newtypes (`Samples(u64)`, `Seconds(f64)`, `Db(f32)`, `LinearGain(f32)`) and strict compiler checks (`clippy`, `tsc --noEmit`) instead of runtime assertions or unit tests for unit/state mismatches.
- **SIMD differential checks**: For every WASM SIMD128 kernel, keep one tiny test comparing SIMD output against a simple scalar reference across edge lengths (`0, 1, 3, 4, 7, 128, 131` samples) within `1e-5` — catches lane, tail, and alignment bugs in milliseconds.
- **Zero-alloc audio proof**: Guard `process_block()` in a native Rust test with an allocation-counting/forbidding allocator so any accidental heap allocation in the real-time path fails immediately.
- **Synthetic-signal sanity checks**: Because offline render uses the exact same DSP graph as real-time, verify tricky DSP chains headlessly in Rust using tiny synthetic inputs (impulse, sine, silence) to check for `NaN`/`Inf`, clipping, DC offset, or denormal CPU spikes without launching a browser.
- **Benchmark before keeping optimizations**: Time hot loops over realistic workloads (e.g., 10,000 blocks of 128 samples in release mode) before and after; revert complexity that doesn't measurably win.
- **Keep the repo lean**: Delete dead code, unused flags, and obsolete tests immediately so agent context stays small and fast.

## Planned Repository Layout

```
slopdaw/
├── AGENTS.md
├── CLAUDE.md
├── docs/
│   ├── spec.md
│   ├── architecture.md
│   └── decisions/
│       └── 0001-tech-stack.md
├── crates/
│   ├── dsp/                  # Pure Rust DSP library (native-testable, SIMD128 kernels, plugins)
│   └── engine-wasm/          # WASM binary crate (AudioWorklet + offline render entrypoints)
├── web/
│   ├── src/
│   │   ├── audio/            # AudioContext, AudioWorkletProcessor, SAB ring buffers, mic capture
│   │   ├── render/           # WebGPU (WGSL) timeline, waveform, meter, and spectrum renderers
│   │   ├── workers/          # OPFS storage, audio decode/encode, offline bounce workers
│   │   ├── state/            # Project model, undo/redo, command dispatch
│   │   └── ui/               # SolidJS shell (transport, track headers, mixer, plugin racks)
│   └── package.json
└── scripts/
    └── check.sh              # Single repo-wide check (Rust fmt/clippy/test/wasm + TS/lint/test/build)
```

## Milestones

- **M0 — Workspace & Verification Skeleton**: Cargo workspace (`crates/dsp`, `crates/engine-wasm`), Vite/TS/SolidJS app (`web/`), COOP/COEP headers, `scripts/check.sh`, GitHub Actions CI, Claude `Stop` hook, unit `AGENTS.md` files.
- **M1 — Engine & Playback**: Rust/WASM engine running in `AudioWorklet`, import WAV/MP3 beat, play/pause/seek/loop, multi-track volume/pan/mute/solo, WebGPU waveform timeline + playhead + meters.
- **M2 — Recording & Editing**: Raw mic capture, input monitoring, latency calibration, BPM/metronome/grid snap, clip trim/split/move/fade, undo/redo, OPFS autosave.
- **M3 — Built-in Plugin Suite**: Utility, Noise Gate, Parametric EQ (+ live FFT), De-Esser, Compressor, Saturation, Delay, Reverb, True-Peak Limiter (+ LUFS).
- **M4 — Offline Render & Polish**: Faster-than-realtime WAV/MP3/FLAC export, `.slopdaw` archive import/export, keyboard shortcuts, performance benchmarks.
