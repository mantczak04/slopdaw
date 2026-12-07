# crates/engine-wasm

WASM `cdylib` exposing the raw `extern "C"` ABI for `slopdaw-dsp`.

## Purpose
- Bridges `crates/dsp` to the browser `AudioWorkletProcessor` (real-time) and Web Worker (offline render).
- Zero `wasm-bindgen` on the audio hot path; operates directly over WASM linear memory pointers.

## Entry Points
- `src/lib.rs` — exported `extern "C"` functions and linear memory buffer accessors.

## Commands
- `cargo build -p engine-wasm --target wasm32-unknown-unknown --release`
- `cargo clippy -p engine-wasm --target wasm32-unknown-unknown -- -D warnings`

## Invariants
- Never allocate or panic during `engine_process()`.
- Keep exported C ABI flat (`u32`, `i32`, `f32`, `u64`, raw pointers) so JS can call directly with zero wrapper overhead.
- `.cargo/config.toml` enables `+simd128` for `wasm32-unknown-unknown`.
