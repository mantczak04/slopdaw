# slopdaw

slopdaw is an open-source, browser-based digital audio workstation (DAW) for recording, mixing, and mastering vocals over beats, running 100% locally on the client. Licensed under [LICENSE](LICENSE).

All code, docs, and config are written and maintained by AI coding agents. The maintainer sets product direction and approves major decisions. No human reads the code — optimize for runtime speed, low latency, determinism, and machine verifiability, not human-style abstractions.

Agents have no memory across sessions. Everything that matters must live in this repo (`AGENTS.md`, `docs/`, or unit-level `AGENTS.md`).

## Docs

Read these before making changes:

- [docs/spec.md](docs/spec.md) — product scope, core workflow, built-in plugins, non-goals, performance budgets.
- [docs/architecture.md](docs/architecture.md) — threading model, memory layout, real-time invariants, repo layout, milestones.
- [docs/decisions/](docs/decisions/) — architecture decision records (`NNNN-short-title.md`). Read relevant ADRs before touching an area; do not reverse a decision without maintainer approval.

## Status

**M0** (workspace, `scripts/check.sh`, CI), **M1 / v0.1 MVP** (Rust/WASM SIMD128 `AudioWorklet` engine, SAB ring buffers, audio import + demo beat, multi-track volume/pan/mute/solo, WebGPU waveform timeline + playhead + meters), and **M2** (Mic Recording via `getUserMedia` + OPFS streaming worker, Undo/Redo, Clip Editing with trim/split/duplicate/gain/equal-power fades/auto-crossfade/grid snap, and OPFS Project Autosave & Restore) plus **Auto-Tune** (YIN pitch detection + pitch-synchronous grain shifter with Classic / Formant modes), **Pro-EQ** (8-band Cytomic SVF + 2048-pt live FFT), **Pro-DS De-Esser** (Single Vocal / Allround sibilance detector, LR4 Split-Band / Wideband, 5 ms lookahead, sidechain audition, scrolling GR/sibilance display), **CLA-2A** (optical compressor + VU meter + FX chain sidebar), **Fresh Air** (dynamic HF harmonic exciter), **True-Peak Limiter** (1.5 ms lookahead 4× intersample brickwall limiter + ITU-R BS.1770 Momentary/Short-Term LUFS meter), and **Offline WAV Bounce** (faster-than-realtime Web Worker running the same `engine_wasm.wasm` to 16/24-bit PCM with TPDF dither or 32-bit float WAV) are implemented. Next milestones: **M3** (remaining plugins: Reverb, Delay, Noise Gate, Utility, Saturation) and **M4** (MP3/FLAC export, `.slopdaw` archive export/import).

## Stack

- **Audio / DSP engine**: Rust -> WebAssembly (`wasm32-unknown-unknown`, `+simd128`), running in a single `AudioWorkletProcessor` (real-time) and Web Worker (offline bounce).
- **Audio I/O**: Web Audio API (`AudioContext` + `AudioWorklet`) and `getUserMedia` (raw mic capture, browser voice processing disabled).
- **Timeline & visual rendering**: WebGPU (WGSL) for waveforms, playhead, beat grid, FFT spectrum, and meters (plus async GPU compute where beneficial).
- **UI shell**: TypeScript (strict), Vite, SolidJS (controls/chrome only; never in the 60–120 FPS render loop).
- **Local storage**: OPFS (`FileSystemSyncAccessHandle` in Worker) + portable `.slopdaw` archive export/import.
- **IPC**: `SharedArrayBuffer` lock-free SPSC ring buffers (requires COOP/COEP headers).

## Layout

- `crates/dsp/` — zero-alloc Rust DSP core, SIMD kernels, built-in plugins.
- `crates/engine-wasm/` — WASM ABI bindings for real-time worklet and offline render.
- `web/` — Vite + TypeScript + SolidJS UI, WebGPU renderer, audio/storage workers.
- `scripts/check.sh` — single command that verifies the entire repo.

Each unit (`crates/*`, `web/`) gets its own `AGENTS.md` (under 100 lines: purpose, entry points, commands, invariants, pitfalls) and a sibling `CLAUDE.md` containing only `@AGENTS.md`. Read a unit's `AGENTS.md` before modifying it and keep it updated in the same commit.

## Commands

- `./scripts/check.sh` — full repo verification (Rust fmt, clippy native + wasm32, tests, WASM release build, TS typecheck, Vite build). Run after every change; work is not done until it passes.
- `npm --prefix web run dev` — start local dev server with COOP/COEP headers.

## Rules

- **Scope discipline**: Build only what is in [docs/spec.md](docs/spec.md). No MIDI, no virtual instruments, no third-party plugin hosting, no backend/cloud, no speculative abstractions.
- **Real-time audio invariants**: Inside the `AudioWorklet` render path: zero heap allocations, zero locks, zero GC, zero `postMessage` per quantum. Use preallocated linear memory, lock-free ring buffers, and WASM SIMD128 where hot.
- **Small steps & measure first**: Make it work first, verify it, then optimize with benchmarks — keep an optimization/SIMD kernel only if it measurably wins.
- **Compiler over tests**: Encode invariants in types (`Samples(u64)`, `Db(f32)`, `LinearGain(f32)`, exhaustive `match`, strict TS, `clippy`) so invalid states don't compile.
- **Minimal, fast tests only**: Default to **no unit tests** for obvious glue, UI wiring, or straightforward code. Write a test *only* when the logic is tricky and you aren't 100% sure (e.g., DSP filter stability, SIMD vs scalar equivalence, ring-buffer wraparound, sample-accurate loop/crossfade math, zero-alloc audio proof, or a subtle bug reproducer). The entire automated test suite must stay fast (a few seconds total). Delete obsolete or redundant tests.
- **No dead code**: Never leave unused code, `#[allow(dead_code)]`, commented-out fallbacks, or speculative abstractions. Keep the codebase small and flat.
- **Verification**: Run `scripts/check.sh` and check CI after pushing. Do **not** launch or use a browser or browser subagent for manual verification — the maintainer is the end tester; only use a browser if explicitly asked.
- **Dependencies**: Pin exact versions, prefer minimal dependencies, and ensure licenses are compatible with [LICENSE](LICENSE).
- **Language**: Code, comments, docs, and commit messages in English.
- **Decisions**: Record non-obvious technical/product decisions in `docs/decisions/NNNN-short-title.md` (date, context, decision, alternatives, consequences).

## Git

- Commit and push directly to `main` after every visible stage of work (even small ones). Enforced by the `Stop` hooks in `.agents/hooks.json` (Antigravity) and `.claude/settings.json` (Claude Code).
- Conventional Commits: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, with optional scope (e.g. `feat(dsp): add biquad eq`). Imperative, lowercase, no trailing period.
- One logical change per commit; every commit must pass `scripts/check.sh`.
- Never force-push or commit secrets / `.env` files.
- Check CI after pushing; fix a red `main` before anything else.

## Agent Config

This file is the single source of truth for all coding agents (`CLAUDE.md` only contains `@AGENTS.md`; do not add `GEMINI.md`). Keep this file under 150 lines; put module details in unit `AGENTS.md` files. Hooks live in `.agents/hooks.json` (Antigravity) and `.claude/settings.json` (Claude Code).
