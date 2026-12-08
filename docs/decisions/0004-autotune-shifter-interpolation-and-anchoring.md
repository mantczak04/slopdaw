# 0004: Auto-Tune Grains Read With a Windowed Sinc and Stay Anchored to Their Pulse

- **Date**: 2026-12-08
- **Status**: Accepted

## Context

ADR 0002 gave Auto-Tune one pitch-synchronous grain engine. An offline bench (synthetic voices with known glottal-closure instants, Hann-FFT harmonic/inter-harmonic measures, heterodyne pitch tracker, forced pitch-ratio steps) found two defects in how the engine reads and places grains:

- **Cubic read interpolation.** Grains were read with a 4-point cubic at a fractional delay. A cubic fractional-delay filter has a gain droop and an image that both depend on the fractional position, and the position changes from grain to grain, so it also amplitude-modulates the output. Measured with a harmonic sweep (Formant mode, 10 cent shift): 12-16 kHz gain -2.3 dB and 16-20 kHz -2.3 dB (ideal 0); the floor between harmonics sat at -42 dB (4-8 kHz), -28 dB (8-12 kHz), -18 dB (12-16 kHz) and -10.5 dB (16-20 kHz) re the harmonics. On speech at zero correction the 16-20 kHz band lost 4.9 dB.
- **Ratio steps moved the pulse.** The read delay was planned at spawn from the pitch ratio of that moment. When the ratio stepped (a scale-note flip, a Retune Speed 0 jump), grains already in flight kept a plan that was now wrong, so their pulse landed off the window centre: the next pulse interval was off by one period-fraction and the pulse height dipped. With Retune Speed 0 and a +-80 cent vibrato crossing a note boundary the output interval track had 13 spikes above 5% of a period; with a pentatonic scale and +-150 cent vibrato, 14 (3-semitone gaps).

## Decision

1. **12-tap Kaiser-windowed sinc** (`SINC_TAPS = 12`, 64 fractional phases, linear blend between neighbouring rows, `SINC_BETA = 7`, unit gain at DC, exact impulse at integer delays), built once in `AutoTune::new` and shared by both channels. Beta 5 was cleaner at the top but regressed the images of rate-not-1 grains (Throat 132: -70 dB re total vs -92 for cubic), beta 7 gives -83 dB there and -44 dB at 16 kHz in the design curve.
2. **Anchored tonal grains.** Each tonal grain tracks its analysis centre (`centre_delay`, one sample older per sample) and every sample re-aims `read_delay` so the centre is read when the window peaks (`phase == 1`). The correction to the free-running read speed is limited to `WARP_MAX = 0.2` (20%) so a large instant ratio step bends the grain's read speed instead of chirping it; the 3-semitone pentatonic step needs more than the 10% first tried. Pass-through grains stay free-running whole-sample taps.

## Alternatives Considered

### Nearest of 256 sinc phases
- **Rejected**: the phase quantization is itself a noise source (clean Classic 8-16 kHz HNR fell to 4 dB against 46 dB for the cubic). 64 rows with a linear blend measured the same as 256 with a blend.

### A 1-5 ms slew on the pitch ratio
- **Rejected**: it did not remove the pulse-interval blip (the blip is a planning error in grains already in flight, not a click in the ratio), and it delays the correction. Anchoring removed the blip with no delay. Instant semitone steps measure clean in Formant mode (second-difference ratio out/in 1.0-1.3 up to 5 semitones, 12 semitones about +3 dB), so no slew is needed.

### Lower `EPOCH_LOCK` (0.5, 0.25, 0.1) or a two-period tapered epoch estimator for breathy voices
- **Rejected**: lowering the lock helped the breathy-voice centre jitter only modestly (output pitch within 12 cents 58% -> 65-68% at 20% aspiration noise, ideal 79%) and worsened vibrato (+-35 cent vibrato, Retune 0: RMS 1.17 -> 2.03 cents at 0.5). A two-period window made the steady case worse (centre sd 0.52 -> 3.21 samples) because period-estimate error accumulates over the older period.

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
| Cost | 291-294 ns/sample | 304-310 ns/sample (+13-15 ns, about +5%) |
| Latency, phrase benchmark | 8.3 / 7.0 ms | unchanged |

- Steady vibrato, the modal and breathy synthetic voices, and the consonant pass-through are unchanged. Clean-voice noise far below the signal got slightly worse in absolute terms (Throat 132: -92 -> -83 dB re total; Classic +100 cents: -120 -> -110 dB), still inaudible.
- Achieved shift equals commanded shift (output f0 = detected f0 x ratio) to within measurement error for steady notes up to +-450 cents; tonal grains stay on through 40% aspiration noise. "Not tuning enough" therefore comes from the detector and control law, not the shifter.
- Forced 12-semitone ratio steps click (+3 dB Formant, +10 dB Classic over the steady second difference); real steps do not exceed about 3 semitones. Classic mode's click grows with the step (1.8x at 5 semitones).
- Not fixed: Classic mode transposed up has an alias floor around -14..-5 dB across the band; breathy voices at 20% aspiration have grain-centre jitter of 2.5 samples (against 0.5 modal); the analysis centre sits a constant 31 samples after the glottal closure (harmless for steady notes).
