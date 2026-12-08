# 0002: Auto-Tune Uses One Pitch-Synchronous Grain Engine

- **Date**: 2026-12-08
- **Status**: Accepted; decision 5 (note retargeting) superseded by 0003, grain interpolation refined by 0004, detector period pick by 0005

## Context

The first Auto-Tune (`crates/dsp/src/tune.rs`) ran two shifters: a dual-tap resampler for Classic mode and a TD-PSOLA path for Formant mode, crossfaded on every voiced/unvoiced flip. The maintainer reported audible stepping ("each tick changes the tune"). An offline bench (synthetic additive and pulse-train voices, heterodyne pitch tracker, harmonic-residual measure) localized it:

- Formant mode (the default and 7 of 8 presets) jittered on a perfectly in-tune note: 3.2 cents RMS at A3, 4.2 at A4, harmonic residual -26 dB. Grain marks were whole-sample, and every grain re-picked its pitch mark with an integer argmax.
- Grain spacing was `period / ratio`, where the period jumped once per detector hop (5.3 ms) and the ratio was smoothed, so moving pitch got a hop-rate staircase.
- At Retune Speed 0 a +-35 cent vibrato left 6 cents RMS (Formant) and 10 cents RMS (Classic) because the correction lagged the detector.
- Vibrato crossing a note boundary flipped the target every cycle (17 flips in 1.6 s), making the output worse than the input.
- Consonants were crossfaded between two shifters at different delays (input/output correlation 0.05-0.10 on an "s" burst).

## Decision

1. **One grain engine for both modes.** Grains are spawned at synthesis marks from a phase accumulator, windowed in the phase domain (smoothstep, centred on the next mark, sums to exactly one at unity). Formant mode reads grains at the Throat rate; Classic mode reads them at the pitch ratio, so formants move with the pitch as with a resampler. The dual-tap resampler and the mode crossfade are deleted.
2. **Output pitch is set directly.** The detected pitch is ramped per sample across each hop; the correction follows `target - detected` with the Retune Speed time constant; the mark rate is `detected + correction + transpose`. At Retune Speed 0 the two detector terms cancel, so the output sits on the scale note regardless of detector lag or noise. The Flex-Tune pull and Natural Vibrato terms are ramped across the hop the same way, since they multiply straight into the correction.
3. **Analysis marks are locked, not picked.** Each grain's centre is the previous centre moved by whole input periods, then pulled 75% of the way to the energy centre of that period (phase of the period-rate component of `x^2`). This is sub-sample smooth and keeps period-estimate error out of the output pitch.
4. **Unvoiced input passes through** as unity-rate grains on a whole-sample tap (lossless: no pitch shift and no Throat), switched after two unvoiced hops (10 ms) rather than the 80 ms note-memory holdover.
5. **Note retargeting**: a scale note that is clearly closer (0.7 st margin) wins at once; a marginal win must persist 45 ms. *(Superseded by 0003: 0.25 st wins at once, a lead over 0.12 st must persist 30 ms.)*

## Alternatives Considered

### Keep the resampler for Classic and delay its read tap to match detector lag
- **Rejected**: needs about 12 ms of extra latency to flatten vibrato at Retune Speed 0, and still transposes consonants. Routing Classic through the grain engine costs about 2 ms and measures cleaner.

### Keep peak-picked pitch marks with sub-sample interpolation
- **Rejected**: an argmax flips between similar peaks within a period; the energy-phase estimate is a smooth function of the waveform and independent of polarity.

### Step analysis marks by the estimated period only
- **Rejected**: period-estimate error then becomes output pitch error, losing the exact hold at Retune Speed 0.

## Consequences

Measured at 48 kHz, before -> after:

| Case | Before | After |
| --- | --- | --- |
| Formant, in-tune A3: harmonic residual | -26 dB | -46 dB |
| Formant, steady note pitch jitter (A3 / A4) | 2.7 / 4.2 c RMS | 0.5 / 0.9 c RMS |
| +-35 c vibrato at Retune 0, residual (Formant / Classic) | 6.1 / 9.8 c RMS | 1.2 / 1.3 c RMS |
| +-45 c vibrato across a note boundary: target flips | 17 | 0 |
| "s" burst input/output correlation | 0.05-0.10 | 0.99-1.00 |
| Latency (A3-B3 phrase), Formant / Classic | 8-9 / 3.5-4.3 ms | 7-8.3 ms both |
| Cost (native, per sample, alto/tenor range) | 295-320 ns | about 290 ns |

- Latency is one to two pitch periods and is not reported to the engine (there is no plugin delay compensation). Classic mode gained about 2-4 ms.
- Pitch micro-variation (jitter) is rebuilt from the detector's contour rather than passed through, so output is slightly steadier than the input even at slow Retune Speeds.
- Classic mode no longer transposes unvoiced sounds, and Throat does not colour them (reading noise at a non-unity rate dulled an "s" by 2.5-5 dB).
- All numbers come from synthetic voices; the bench is not in the repo.
- Raising pitch in Formant mode uses a window of two output periods (shorter than two input periods). At +12 semitones the spectral envelope error is 1.3 dB RMS against 0.3 dB before, in exchange for stable pitch (0.2 c against 5.6 c) and level (-1.2 dB against -6 dB).
- Known residual: with deep vibrato at Retune Speed 0, each repeated period shifts the lock by about 1.5 samples (an 8-10 cent bump lasting 6 ms, roughly twice a second). Centring the epoch window always would remove it for half a period more latency.
- Detection cost dominates and is unchanged; the YIN hop (5.3 ms) and window were not touched.
