# crates/dsp

Pure Rust DSP core with zero external crate dependencies (native-testable, WASM SIMD128-ready).

## Purpose
- Owns strong audio newtypes (`Samples`, `Db`, `LinearGain`, `Pan`), multi-track stereo `Engine`, sample-accurate clip scheduling & loop wrapping, metronome, metering, and SIMD128 kernels.
- Identical code runs in `AudioWorklet` (real-time) and Web Worker (offline bounce).

## Entry Points
- `src/lib.rs` — public exports and zero-alloc / SIMD equivalence tests.
- `src/types.rs` — `Samples`, `Db`, `LinearGain`, `Pan`.
- `src/simd.rs` — WASM SIMD128 + scalar kernels (`mix_add_gain`, `apply_gain_ramp`, `peak_and_sum_sq`).
- `src/engine.rs` — `Engine`, `Track`, `Clip`, `AudioAsset`.

## Commands
- `cargo clippy -p slopdaw-dsp --all-targets -- -D warnings`
- `cargo test -p slopdaw-dsp`

## Invariants
- Zero heap allocations inside `Engine::process_block()` (enforced by `CountingAlloc` test).
- De-zipper track & master gains per block to prevent clicks.
- Flush denormals via `flush_denormal` to prevent CPU spikes.
- Every SIMD128 kernel keeps a scalar reference and differential check across edge lengths (`0, 1, 3, 4, 7, 128, 131`).
