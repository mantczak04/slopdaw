# Product Specification

## Vision

slopdaw is a lightweight, ultra-fast, browser-based DAW built specifically for **recording, mixing, and mastering vocals over beats**. Think Reaper's speed, directness, and low overhead — stripped down to the exact workflow of an artist making a vocal track, running 100% locally in the browser with zero install and zero server backend.

## Core User Workflow

Every feature must directly serve this golden path:

1. **Import beat**: Drag-and-drop an audio file (e.g., a beat downloaded as WAV, MP3, FLAC, M4A, or OGG) onto a track.
2. **Set tempo**: Enter BPM (or tap tempo), enable optional beat grid snap and metronome.
3. **Record vocals**: Create vocal tracks (lead, doubles, ad-libs), select microphone input, arm track, record over the beat with low-latency monitoring and automatic round-trip latency compensation.
4. **Arrange & edit**: Split, trim, move, duplicate, clip-gain, fade in/out, crossfade, mute/solo tracks, loop regions, undo/redo.
5. **Mix**: Adjust track volume and pan, insert and reorder built-in FX chains per track, route vocal tracks to a vocal bus / master bus.
6. **Master**: Apply master bus processing (EQ, glue compression, saturation, true-peak brickwall limiter) with real-time LUFS and peak metering.
7. **Render**: Bounce the finished track locally (faster than realtime) to WAV (16-bit, 24-bit, 32-bit float) or compressed audio (MP3, FLAC, OGG).
8. **Save & restore**: Auto-save locally in browser storage (OPFS) and export/import portable `.slopdaw` project archives.

## Feature Scope

### Transport & Timing
- Play, pause, stop, record, loop region, return-to-zero, scrub/seek.
- Project BPM, time signature (default 4/4), beat/bar ruler, toggleable grid snap, built-in metronome (with count-in option for recording).
- Sample-accurate playback and clip scheduling.

### Tracks & Mixing
- Unlimited audio tracks (practical target: 32+ stereo tracks smoothly on consumer laptops).
- Per-track: name, color, volume fader (dB scale), stereo pan (constant-power), mute, solo, record arm, input monitoring toggle, phase invert, peak/RMS level meter.
- Track FX chain: ordered list of built-in plugins with bypass, reorder, wet/dry mix, and presets.
- Master track with master FX chain, master fader, stereo peak/RMS meter, and LUFS (momentary, short-term, integrated) + True Peak readout.
- Optional simple group/bus tracks (e.g., Vocal Bus) for shared vocal processing.

### Recording
- Raw microphone capture via `getUserMedia` with browser voice processing explicitly disabled (`echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`).
- Input gain/level meter before recording so clipping is immediately visible.
- Automatic + manually adjustable round-trip latency compensation so recorded vocals land on-beat.
- Streaming directly to local storage (OPFS) so long recording sessions do not exhaust RAM.

### Audio Editing
- Non-destructive clip editing: trim start/end, split at playhead, move, duplicate, delete.
- Clip gain, fade-in, fade-out (adjustable curve), automatic crossfade on overlap.
- High-speed zoom (horizontal & vertical) and scroll across waveforms at 60–120 FPS.
- Full undo/redo history for edits and mix changes.

### Built-in Plugin Suite

All plugins are built into the native WASM DSP engine. No external installs, no third-party formats, deterministic offline rendering.

| Plugin | Purpose | Core Controls |
| --- | --- | --- |
| **Auto-Tune** | Real-time vocal pitch correction & formant | Key, Scale, Input Type, Retune Speed, Flex-Tune, Humanize, Natural Vibrato, Classic/Formant, Throat, Transpose, Mix, Pitch Meter |
| **Utility** | Gain staging & cleanup | Gain (dB), Pan, Phase Invert, Mono sum, HPF/LPF |
| **Noise Gate** | Cut room noise between vocal lines | Threshold, Ratio/Range, Attack, Hold, Release |
| **Parametric EQ** | Surgical vocal cleanup & tone shaping | 6–8 bands (HPF, LPF, shelves, bells), Freq, Gain, Q, live pre/post FFT spectrum |
| **De-Esser** | Tame harsh vocal sibilance | Target Freq, Bandwidth, Threshold, Range, Listen mode |
| **Compressor** | Vocal leveling & bus glue | Threshold, Ratio, Attack, Release, Knee, Makeup Gain, GR meter |
| **Saturation** | Harmonic warmth & vocal presence | Drive, Tone/Tilt, Mix, Output |
| **Delay** | Rhythmic vocal space | Time (ms or BPM-synced), Feedback, Stereo/Ping-Pong, HPF/LPF, Mix |
| **Reverb** | Vocal space & depth | Mode (Plate/Room/Hall), Pre-delay, Decay, Damping, HPF/LPF, Mix |
| **True-Peak Limiter** | Mastering loudness without clipping | Ceiling (dBTP), Input Gain / Threshold, Release, GR + LUFS/TP meter |

### Persistence & Export
- Local-first project persistence via OPFS (auto-save without blocking audio).
- Export/import self-contained `.slopdaw` archive (project JSON + audio assets) for backup or moving machines.
- Offline render: WAV (16-bit PCM, 24-bit PCM, 32-bit float), plus compressed export (MP3/FLAC/OGG).

## Explicit Non-Goals

Do **not** add or design around any of the following:

- **No MIDI**: no piano roll, no MIDI tracks, no MIDI hardware I/O.
- **No instruments**: no synths, samplers, drum machines, or soundfonts.
- **No third-party plugins**: no VST2/VST3/AU/CLAP/WAM hosting.
- **No expert/niche bloat**: no notation/score view, video timeline, surround/Atmos, complex modular routing matrices, or sprawling preference trees.
- **No cloud/backend**: no accounts, no server-side audio processing, no telemetry.

## UX Principles

- **Fast & immediate**: Open the browser tab and start working in under a second.
- **Keyboard-first**: Space (play/pause), R (record), S (split), Z/Y (undo/redo), M/O (mute/solo), scroll/pinch zoom.
- **Zero visual lag**: Smooth 60–120 FPS waveforms, playhead, and meters even under heavy DSP load.
- **Clear visual hierarchy**: Dark, high-contrast studio palette; meters and clipping indicators are unmistakable.

## Performance Budgets

| Metric | Target |
| --- | --- |
| Cold load to interactive | < 1.0 s (broadband) |
| Audio quantum | 128 samples @ 48 kHz (2.67 ms) |
| Real-time DSP CPU load | < 30% for 16 stereo tracks + standard vocal/master chains |
| Audio dropouts (xruns) | 0 during normal playback, recording, UI interaction, and autosave |
| Timeline / meter frame rate | 60–120 FPS locked |
| Offline render speed | > 20x realtime (3-min, 16-track vocal session) |
