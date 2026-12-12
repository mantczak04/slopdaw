# crates/engine-wasm

WASM `cdylib` exposing the raw `extern "C"` ABI for `slopdaw-dsp`.

## Purpose
- Bridges `crates/dsp` to the browser `AudioWorkletProcessor` (real-time) and Web Worker (offline render).
- Zero `wasm-bindgen` on the audio hot path; operates directly over WASM linear memory pointers.

## Entry Points
- `src/lib.rs` — exported `extern "C"` functions (`engine_init`, `engine_process`, transport/track/clip/asset/EQ/comp/air/tune/limiter/deesser/FX-order/monitor/analyzer setters, `engine_in_l_ptr`, `engine_in_r_ptr`, `engine_out_l_ptr`, `engine_out_r_ptr`, `engine_telemetry_ptr`).

## Commands
- `cargo build -p engine-wasm --target wasm32-unknown-unknown --release`
- `cargo clippy -p engine-wasm --target wasm32-unknown-unknown -- -D warnings`

## Invariants
- Never allocate or panic during `engine_process()`.
- Telemetry layout: `[playhead_lo24, playhead_hi24, playing, master_peak_l, master_peak_r, master_rms_l, master_rms_r, track0..31 (peak_l, peak_r, rms_l, rms_r), spectrum_pre[128], spectrum_post[128], comp0..32 (gr_db, in_vu_db, out_vu_db), air0..32 (mid_energy, high_energy), tune0..32 (detected_midi, target_midi, correction_cents, input_cents), limiter0..32 (gr_db, out_tp_db, lufs_m, lufs_s), deesser0..32 (in_level_db, sc_level_db, gr_db, sib_activity)]` (`952` floats).
- `.cargo/config.toml` enables `+simd128` for `wasm32-unknown-unknown`.
