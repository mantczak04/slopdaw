# crates/dsp

Pure Rust DSP core with zero external crate dependencies (native-testable, WASM SIMD128-ready).

## Purpose
- Owns strong audio newtypes (`Samples`, `Hz`, `Db`, `LinearGain`, `Pan`), multi-track stereo `Engine`, Antares-style `AutoTune`, Cytomic SVF `ParametricEq`, CLA-2A-style `OptoCompressor`, Fresh Air-style `FreshAirExciter`, 2048-pt `SpectrumAnalyzer`, sample-accurate clip scheduling & loop wrapping, metronome, metering, and SIMD128 kernels.
- Identical code runs in `AudioWorklet` (real-time) and Web Worker (offline bounce).

## Entry Points
- `src/lib.rs` — public exports and zero-alloc / EQ analytic / FFT / SIMD equivalence tests.
- `src/types.rs` — `Samples`, `Hz`, `Db`, `LinearGain`, `Pan`.
- `src/air.rs` — zero-alloc Fresh Air-style `FreshAirExciter` (dynamic Mid/High Air HF excitation, 2x-oversampled harmonics, output trim).
- `src/comp.rs` — zero-alloc CLA-2A-style `OptoCompressor` (two-stage T4B optical cell, R37 HF sidechain, tube analog, VU metering).
- `src/eq.rs` — 8-band zero-alloc Cytomic TPT SVF `ParametricEq` (12/24 dB/oct cuts, Bell, Shelves, Notch, BandPass).
- `src/fft.rs` — zero-alloc 2048-pt radix-2 FFT Pre/Post `SpectrumAnalyzer` (`128` log bins, `20 Hz..20 kHz`).
- `src/simd.rs` — WASM SIMD128 + scalar kernels (`mix_add_gain`, `apply_gain_ramp`, `peak_and_sum_sq`).
- `src/tune.rs` — zero-alloc Antares Auto-Tune Pro-style `AutoTune` (`TuneInputType`, decimated YIN detector, Classic dual-tap resampler & Formant TD-PSOLA).
- `src/engine.rs` — `Engine`, `Track`, `Clip`, `AudioAsset`, `FxKind`, `MASTER_TARGET_ID`, `MONITOR_TRACK_NONE`, `process_block_with_input`.

## Commands
- `cargo clippy -p slopdaw-dsp --all-targets -- -D warnings`
- `cargo test -p slopdaw-dsp`

## Invariants
- Zero heap allocations inside `Engine::process_block()` (enforced by `CountingAlloc` test).
- De-zipper track & master gains per block to prevent clicks.
- Flush denormals via `flush_denormal` to prevent CPU spikes.
- Every SIMD128 kernel keeps a scalar reference and differential check across edge lengths (`0, 1, 3, 4, 7, 128, 131`).
