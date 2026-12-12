# crates/dsp

Pure Rust DSP core with zero external crate dependencies (native-testable, WASM SIMD128-ready).

## Purpose
- Owns strong audio newtypes (`Samples`, `Hz`, `Db`, `LinearGain`, `Pan`), multi-track stereo `Engine`, Antares-style `AutoTune`, Cytomic SVF `ParametricEq`, FabFilter Pro-DS-style `DeEsser`, CLA-2A-style `OptoCompressor`, Fresh Air-style `FreshAirExciter`, lookahead 4× `TruePeakLimiter` + ITU-R BS.1770 LUFS meter, 2048-pt `SpectrumAnalyzer`, sample-accurate clip scheduling with equal-power fades/crossfades & loop wrapping, metronome, metering, and SIMD128 kernels.
- Identical code runs in `AudioWorklet` (real-time) and Web Worker (offline bounce).

## Entry Points
- `src/lib.rs` — public exports and zero-alloc / EQ analytic / FFT / SIMD equivalence tests.
- `src/types.rs` — `Samples`, `Hz`, `Db`, `LinearGain`, `Pan`.
- `src/air.rs` — zero-alloc Fresh Air-style `FreshAirExciter` (dynamic Mid/High Air HF excitation, 2x-oversampled harmonics, output trim).
- `src/comp.rs` — zero-alloc CLA-2A-style `OptoCompressor` (two-stage T4B optical cell, R37 HF sidechain, tube analog, VU metering).
- `src/deesser.rs` — zero-alloc FabFilter Pro-DS-style `DeEsser` (Single Vocal / Allround detection, LR4 Split-Band / Wideband, 5 ms lookahead, sidechain audition).
- `src/eq.rs` — 8-band zero-alloc Cytomic TPT SVF `ParametricEq` (12/24 dB/oct cuts, Bell, Shelves, Notch, BandPass).
- `src/fft.rs` — zero-alloc 2048-pt radix-2 FFT Pre/Post `SpectrumAnalyzer` (`128` log bins, `20 Hz..20 kHz`).
- `src/limiter.rs` — zero-alloc 1.5 ms lookahead 4× intersample `TruePeakLimiter` with auto/manual release and ITU-R BS.1770 K-weighted Momentary & Short-Term LUFS metering.
- `src/simd.rs` — WASM SIMD128 + scalar kernels (`mix_add_gain`, `apply_gain_ramp`, `peak_and_sum_sq`).
- `src/tune.rs` — zero-alloc Antares Auto-Tune Pro-style `AutoTune` (`TuneInputType`, decimated YIN detector, one pitch-synchronous grain shifter: Formant reads grains at the Throat rate, Classic at the pitch ratio). ADRs in `docs/decisions/`: `0002-autotune-grain-engine.md` (shifter), `0003-autotune-control-law.md` (Retune Speed, retargeting, Flex-Tune, Humanize, Natural Vibrato), `0004-autotune-shifter-interpolation-and-anchoring.md`, `0005-autotune-detector-period-pick.md`.
- `src/engine.rs` — `Engine`, `Track`, `Clip`, `AudioAsset`, `FxKind`, `MASTER_TARGET_ID`, `MONITOR_TRACK_NONE`, `process_block_with_input`.

## Commands
- `cargo clippy -p slopdaw-dsp --all-targets -- -D warnings`
- `cargo test -p slopdaw-dsp`

## Invariants
- Zero heap allocations inside `Engine::process_block()` (enforced by `CountingAlloc` test).
- De-zipper track & master gains per block to prevent clicks.
- Flush denormals via `flush_denormal` to prevent CPU spikes.
- `AutoTune` output pitch is `detected + correction`, both per-sample continuous; never drive grain spacing from per-hop values or whole-sample marks (audible stepping).
- Every SIMD128 kernel keeps a scalar reference and differential check across edge lengths (`0, 1, 3, 4, 7, 128, 131`).

## Pitfalls
- `AutoTune` adds one to two pitch periods of latency (about 7-8 ms at A3) that the engine does not compensate.
- The `AutoTune` detector's period pick, continuity and voicing constants trade octave-up against octave-down errors; re-measure breathy, second-harmonic-heavy and reverberant voices before changing one (ADR 0005).
- A grain's window centre must not depend on the pitch ratio, or pitch changes shift the output pulses.
- `AutoTune` grains are read with a 12-tap Kaiser sinc (`build_sinc`, `read_sinc`, beta 7; ADR 0004). Do not lower the tap count, the beta or the 64 phases without rerunning the HF floor and rate-not-1 image measurements; a 4-point cubic loses 2 dB at 12-20 kHz.
- Tonal grains re-aim their read delay every sample so their pulse stays on the window peak when the ratio steps (`PsolaGrain::centre_delay`, `WARP_MAX`). Do not plan the read delay once at spawn.
