# crates/dsp

Pure Rust, `#![no_std]`-compatible DSP core (native-testable, WASM SIMD128-ready).

## Purpose
- Owns strong audio newtypes (`Samples`, `Db`, `LinearGain`, `Pan`), mixing/routing engine, sample-accurate clip scheduling, built-in plugins, metering, and SIMD128 kernels.
- Identical code runs in `AudioWorklet` (real-time) and Web Worker (offline bounce).

## Entry Points
- `src/lib.rs` — public DSP types and engine API.

## Commands
- `cargo clippy -p slopdaw-dsp --all-targets -- -D warnings`
- `cargo test -p slopdaw-dsp`

## Invariants
- Zero heap allocations inside `process_block()` and all per-quantum DSP paths.
- De-zipper gain, pan, and filter parameters to prevent clicks.
- Flush/prevent denormals in recursive filters and reverb tails.
- Every SIMD128 kernel must have a scalar fallback and a differential test across edge lengths (`0, 1, 3, 4, 7, 128, 131`).
- Keep dependencies at zero (or strictly `#![no_std]` if ever justified).
