# 0004: Auto-Tune Grains Read With a Windowed Sinc and Stay Anchored to Their Pulse

- **Date**: 2026-12-08
- **Status**: Accepted

## Context

ADR 0002 gave Auto-Tune one pitch-synchronous grain engine. An offline bench (synthetic voices with known glottal-closure instants, Hann-FFT harmonic/inter-harmonic measures, heterodyne pitch tracker, forced pitch-ratio steps) found two defects in how the engine reads and places grains:

- **Cubic read interpolation.** Grains were read with a 4-point cubic at a fractional delay. A cubic fractional-delay filter has a gain droop and an image that both depend on the fractional position, and the position changes from grain to grain, so it also amplitude-modulates the output. Measured with a harmonic sweep (Formant mode, 10 cent shift): 12-16 kHz gain -2.3 dB and 16-20 kHz -2.3 dB (ideal 0); the floor between harmonics sat at -42 dB (4-8 kHz), -28 dB (8-12 kHz), -18 dB (12-16 kHz) and -10.5 dB (16-20 kHz) re the harmonics. On speech at zero correction the 16-20 kHz band lost 4.9 dB.
- **Ratio steps moved the pulse.** The read delay was planned at spawn from the pitch ratio of that moment. When the ratio stepped (a scale-note flip, a Retune Speed 0 jump), grains already in flight kept a plan that was now wrong, so their pulse landed off the window centre and the next pulse interval was off. A pulse-train voice with +-80 cent vibrato crossing a note boundary at Retune Speed 0 (chromatic scale) had 13 interval spikes (an interval off both neighbours by more than 3%, worst 5.5%); with a pentatonic scale and +-150 cent vibrato, 14 spikes (worst 15.8%).

## Decision

1. **12-tap Kaiser-windowed sinc** (`SINC_TAPS = 12`, 64 fractional phases, linear blend between neighbouring rows, `SINC_BETA = 7`, unit gain at DC, exact impulse at integer delays), built once in `AutoTune::new` and shared by both channels. Beta 5 was cleaner at the top but regressed the images of rate-not-1 grains (Throat 132: -70 dB re total against -92 for the cubic); beta 7 gives -83 dB there and -44 dB at 16 kHz in the design curve.
2. **Anchored tonal grains.** Each tonal grain tracks its analysis centre (`centre_delay`, one sample older per sample) and every sample re-aims `read_delay` so the centre is read when the window peaks (`phase == 1`). The correction to the free-running read speed is limited to `WARP_MAX = 0.2` (20%) so a large instant ratio step bends the grain's read speed instead of chirping it; a 10% limit left the 3-semitone pentatonic step with spikes up to 15.7%. Pass-through grains stay free-running whole-sample taps.

## Alternatives Considered

### Nearest of 256 sinc phases
- **Rejected**: the phase quantization is itself a noise source (clean Classic 8-16 kHz HNR fell to 4 dB against 46 dB for the cubic). 64 rows with a linear blend measured the same as 256 with a blend.

### A 1-5 ms slew on the pitch ratio
- **Rejected**: it did not remove the pulse-interval blip (the blip is a planning error in grains already in flight, not a click in the ratio), and it delays the correction. Anchoring removed the blip with no delay. Forced instant steps measure clean up to 5 semitones in both modes (HF click 0.0 dB, second-difference ratio step/steady 1.1-1.4 Formant, 1.1-1.8 Classic), so no slew is needed.

### Lower `EPOCH_LOCK` (0.5, 0.25, 0.1)
- **Rejected**: it helped breathy input only modestly (output within 12 cents of the target 58% -> 65-68% at 20% aspiration noise; a perfect-pitch voice measures 79%) and worsened vibrato (+-35 cent pulse vibrato, Retune 0: RMS 1.17 -> 2.03 cents, max 3.97 -> 9.56 at 0.5).

### Past-weighted epoch estimator over two periods
- **Rejected**: two variants tried, both worse overall. A linear taper leaks the DC of `x^2` into the period-rate phase and raised the steady-voice centre sd from 0.52 to 3.21 samples. A Hann taper (no DC leak) lowered the centre sd on breathy input (20% aspiration: 2.48 -> 1.82 samples) but left output pitch accuracy unchanged (within 12 cents 58.4% -> 59.2%), made +-35 cent vibrato at Retune 0 worse (RMS 1.17 -> 1.87 cents, max 3.97 -> 11.2) and cost +11 ns/sample. Grain-centre jitter is therefore not what limits the output pitch on breathy input.

## Consequences

Measured at 48 kHz, before (cubic, free-running) -> after:

| Case | Before | After |
| --- | --- | --- |
| Floor between harmonics, 4-8 / 8-12 / 12-16 / 16-20 kHz | -42 / -28 / -18 / -10.5 dB | -58.7 / -58.4 / -56.7 / -25.8 dB |
| Gain 12-20 kHz, 10 cent shift | -2.3 dB | -0.3 dB |
| Speech on pitch, 16-20 kHz gain | -4.9 dB | -0.6 dB |
| Interval spikes, +-80 cent vibrato, Retune 0, chromatic | 13 | 0 |
| Interval spikes, +-150 cent vibrato, pentatonic | 14 | 0 |
| Interval spikes, +-250 cent vibrato, pentatonic | 22 | 1 (worst 3.7%) |
| Cost (median of the benchmark rows) | 291 ns/sample | 305 ns/sample (+14, about +5%) |
| Latency, phrase benchmark | 8.3 / 7.0 ms | unchanged |

- Steady vibrato, the modal and breathy synthetic voices, and the consonant pass-through are unchanged. Clean-voice noise far below the signal got slightly worse in absolute terms (Throat 132: -92 -> -83 dB re total; Classic +100 cents: -120 -> -110 dB), still inaudible.
- Realized shift equals commanded shift (output f0 = detected f0 x ratio) to within measurement error for steady clean notes up to +-450 cents.
- On breathy input the grain engine stays in its tonal mode (every spawned grain is tonal at 5-40% aspiration), but at 30% and 40% aspiration it spawns 14% and 26% fewer grains than a 220 Hz output needs, i.e. its commanded mark rate is wrong, and only 28% / 16% of the output sits within 12 cents of the target. The shifter realizes the rate it is given, so the cause sits in the period estimate or control path, not in the grain engine; this was not traced further.
- Forced instant ratio steps (detector held on steady A3, bench-only): up to 5 semitones show no HF click in either mode. At 12 semitones the HF click is +3.1 dB (Formant) and +9.8 dB (Classic) over the steady HF level, the second-difference ratio step/steady is 1.34 (Formant) and 3.92 (Classic), and one pulse interval overshoots. Real steps do not exceed about 3 semitones.
- Not fixed: Classic mode transposed up has an alias floor around -14..-5 dB across the band; the analysis centre sits a constant 31 samples after the glottal closure (harmless for steady notes); DC and sub-40 Hz energy at voiced/unvoiced switches were not measured.
