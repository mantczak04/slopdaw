# 0001: Tech Stack and Browser Architecture

- **Date**: 2026-12-07
- **Status**: Accepted

## Context

slopdaw is a lightweight, high-performance DAW for recording, mixing, and mastering vocals over beats. Key constraints set by the maintainer:

- Runs **100% in the browser** using local client computation (no server processing).
- Must be **fast and heavily optimized** — low audio latency, 60–120 FPS UI, fast offline render.
- Maintained **exclusively by AI coding agents** — raw performance, determinism, and static verifiability matter more than human readability or mainstream familiarity.
- Narrow scope: multi-track audio, mic recording, BPM/grid, essential built-in vocal/mastering plugins, offline render. No MIDI, no instruments, no third-party VST/AU hosting.

## Decision

Adopt the following stack:

1. **Audio & DSP Engine**: **Rust** compiled to **WebAssembly (`wasm32-unknown-unknown`, `+simd128`)**, hosted inside a **single `AudioWorkletProcessor`** for real-time audio and reused in a **Web Worker** for offline rendering. Hot paths use raw `extern "C"` ABI over preallocated linear memory and `SharedArrayBuffer` lock-free ring buffers, with `core::arch::wasm32` SIMD intrinsics where measured beneficial.
2. **Rendering & Async GPU Compute**: **WebGPU (WGSL)** for the timeline canvas (multi-resolution waveforms, grid, playhead, clips), FFT spectrum analyzer, and level/GR meters, plus optional WebGPU compute shaders for async/offline tasks like peak-pyramid generation.
3. **UI Shell**: **TypeScript (strict) + Vite + SolidJS** for non-canvas controls (transport, track headers, mixer strips, plugin parameters, dialogs). SolidJS never runs inside the 60–120 FPS render loop.
4. **Local Storage & I/O**: **OPFS** (`FileSystemSyncAccessHandle` in a dedicated Web Worker) for local audio/project storage, plus portable `.slopdaw` archive import/export.
5. **Cross-Origin Isolation**: Require `COOP: same-origin` and `COEP: require-corp` headers so `SharedArrayBuffer` is available.

## Alternatives Considered

### Pure JavaScript/TypeScript + Web Audio API built-in nodes
- **Rejected**: JS garbage collection causes unpredictable audio glitches; Web Audio's built-in nodes (`BiquadFilterNode`, `DynamicsCompressorNode`, etc.) differ across browsers, lack fine-grained vocal-mixing control (e.g., de-esser, true-peak limiter, LUFS), and do not guarantee bit-identical offline rendering.

### C++ (Emscripten), Zig, or hand-written WAT/Assembly for DSP
- **Rejected as primary language**: Rust compiles through LLVM to the same WASM SIMD128 instructions as C++/Zig and supports explicit `core::arch::wasm32` SIMD intrinsics when hand-tuned kernels are needed. Unlike C++/WAT, Rust provides native `cargo test` for instant DSP verification without a browser, strict memory/aliasing checks that catch agent mistakes at compile time, and deterministic `Cargo.lock` dependency management.

### WebGPU for real-time 128-sample audio DSP
- **Rejected for real-time audio path**: GPU submission and CPU readback are asynchronous and introduce multi-millisecond latency jitter, which breaks 128-sample (~2.67 ms) real-time audio callbacks. WebGPU is instead used where GPUs excel: 60–120 FPS rendering (waveforms, meters, spectrum) and optional async/offline compute.

### Desktop native (Rust/C++ + JUCE/egui)
- **Rejected**: Maintainer explicitly chose browser delivery using local client compute.

### React / Next.js for UI Shell
- **Rejected**: Unnecessary VDOM overhead and bundle weight for a single-page local audio app. SolidJS provides fine-grained reactivity with minimal bundle size and clean TypeScript ergonomics.

## Consequences

- **Pros**:
  - Deterministic, zero-GC, SIMD-accelerated real-time audio and identical fast offline bouncing.
  - Native unit/DSP/benchmark testing via `cargo test` in milliseconds.
  - 60–120 FPS GPU-accelerated timeline decoupled from UI state updates.
  - Zero server costs; works offline once loaded.
- **Cons / Trade-offs**:
  - Deployment requires `COOP`/`COEP` headers (standard on modern static hosts like Cloudflare Pages, Netlify, Vercel, or local dev servers).
  - Targets modern browsers supporting `AudioWorklet`, WASM SIMD128, `SharedArrayBuffer`, OPFS, and WebGPU (fallback renderer can be added later if needed).
  - Rust + TypeScript dual toolchain increases initial M0 setup slightly, offset by a single `scripts/check.sh` entrypoint.
