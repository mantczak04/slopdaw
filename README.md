# slopdaw

A fast, lightweight, browser-based DAW for recording, mixing, and mastering vocals over beats — running 100% locally on client hardware.

Built entirely by AI coding agents.

## What it does

- Import a backing track / beat (WAV, MP3, FLAC, M4A, OGG)
- Set BPM, snap to grid, and use a metronome
- Record vocals from a microphone with low-latency monitoring and latency compensation
- Edit multi-track audio (trim, split, move, fade, gain, volume, pan, mute, solo)
- Mix and master with built-in zero-install plugins (EQ, compressor, de-esser, gate, saturation, delay, reverb, true-peak limiter)
- Render/export locally faster than realtime

## What it does not do

No MIDI, no virtual instruments/synths, no third-party VST/AU hosting, no cloud uploads or accounts.

## Documentation

- [AGENTS.md](AGENTS.md) — rules and workflow for AI agents working on this repo
- [docs/spec.md](docs/spec.md) — product specification, plugin suite, and performance budgets
- [docs/architecture.md](docs/architecture.md) — technical architecture (Rust/WASM SIMD + WebGPU + AudioWorklet + OPFS)
- [docs/decisions/](docs/decisions/) — architecture decision records

## License

[MIT](LICENSE)
