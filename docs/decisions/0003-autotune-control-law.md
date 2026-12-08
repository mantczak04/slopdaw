# 0003: Auto-Tune Control Law Follows the Antares Documentation

- **Date**: 2026-12-08
- **Status**: Accepted (supersedes decision 5 of 0002: 0.7 st / 45 ms retargeting)

## Context

After 0002 the maintainer reported that Auto-Tune "still sounds mid" and is "not tuning enough". An offline bench (synthetic pulse-train voice; scale runs at 90/120/160 BPM sung +-35 c off, held notes 30-50 c off, legato slides, scooped onsets, vibrato of +-20/45/80 c, the Flex-Tune tutorial from the manual, breathy input) compared the output pitch contour with how Antares documents the controls. Sources: the Auto-Tune Realtime Advanced manual (Antares/UA), which describes the same controls as Auto-Tune Pro, and Molina Villota et al., "Dynamic Pitch Warping for Expressive Vocal Retuning", DAFx 2023, which measured the Auto-Tune plugin's output. It reports that Retune 50 ms corrects a small vibrato and 100-200 ms does not.

Gaps found:

- **Retune Speed.** It was used directly as the one-pole time constant. Retune 50 left 84% of a +-20 c vibrato and Retune 20 left 56%, against the DAFx measurement that Retune 50 removes it.
- **Retargeting.** A new note needed a 0.7 st margin, or a 45 ms hold. In chromatic 16th-note runs at 160 BPM with notes sung up to 35 c off, Retune 0 spent 26% of each note on the wrong semitone (steady error 27 c). Scooped onsets sat one semitone low for 80-100 ms after the voice had crossed the midpoint.
- **Natural Vibrato.** It added `(nv/12)*vibrato` to the correction, so -12 inverted the vibrato rather than removing it. At Retune 24, -12 gave 12.1 c RMS against 8.7 c at 0. The manual says the control increases or diminishes the existing vibrato and still acts when correction is bypassed.
- **Flex-Tune.** It scaled the correction down by at most 72% far from the note, so the voice never passed through. The manual says correction applies only inside a zone that narrows as the control rises, and the sweep "transition[s] to the next note without correction".

## Decision

1. **Retune Speed is the correction time.** The time constant is Retune Speed / 4, so a step is 98% complete after Retune Speed ms. Classic mode keeps its 0.75x. Humanize adds up to 200 ms of Retune Speed on the sustained part of a held note.
2. **Retargeting.** A closer scale note wins at once when it leads by 0.25 st (12.5 c past the midpoint). A lead over 0.12 st must persist for 30 ms.
3. **Natural Vibrato scales the sung vibrato before correction.** The output pitch is `detected + v + correction`, where `v = (nv/12) * (detected - centre)` and the correction follows `target - detected - v`. The vibrato centre uses two 80 ms poles. With every note bypassed, the nearest semitone is tracked for metering and hold timing but is not corrected toward.
4. **Flex-Tune is a correction zone.** The full correction applies within `half-gap * (1 - flex/100)^2` of the target, where half-gap is half the distance to the neighbouring scale note on the voice's side. It fades to none over `0.1 st * (1 - flex/100)` beyond that. The pitch-velocity term and the flex-dependent hysteresis are removed.
5. **Presets.** Flex-Tune is 0 in Modern Pop (was 25), Natural Transparent (was 55) and Melodic Rap (was 15). With the zone law, even Flex 5-10 left held notes 20-50 c off and let +-45 c vibrato peaks through, so these presets get their expression from Retune Speed and Humanize only. Every preset now lands held notes 30-50 c off within 1 c.

## Alternatives Considered

### Keep Retune Speed as the time constant
- **Rejected**: it contradicts the DAFx measurement on vibrato and was the main reason correction sounded weak.

### Pure nearest-note targeting, as Antares does by default
- **Rejected**: the documented default flips on vibrato near a note boundary. 0002 removed that (a +-45 c vibrato still gives 0 flips).

### A Flex-Tune zone fixed in cents
- **Rejected**: with a sparse scale, raising Flex from 0 to 1 would jump the zone from the whole gap to about 50 c.

## Consequences

Bench numbers at 48 kHz, before -> after:

| Case | Before | After |
| --- | --- | --- |
| Chromatic 16ths @160 BPM, Retune 0: wrong-note time / steady error | 26% / 27 c | 0% / 0.5 c |
| Same, Init (Retune 20): wrong / steady error / time to land | 38% / 37 c / 57 ms | 0% / 0.7 c / 28 ms |
| Held notes 30-50 c off, Init: time to land (within 20 c) | 62 ms | 41 ms |
| Scooped onset, Retune 0: on the note from | 100-150 ms | 80 ms |
| +-20 c vibrato residual at Retune 20 / 50 / 100 / 200 | 7.8 / 11.8 / 13.1 / 13.5 c | 2.4 / 5.4 / 8.9 / 11.8 c |
| Natural Vibrato at Retune 24: -12 / 0 / +12 | 12.1 / 8.7 / 14.8 c | 0.5 / 2.8 / 5.9 c |
| Flex tutorial (triad, Retune 0): time following the input at Flex 10 / 55 | 0.3 / 0.3% | 15 / 79% |

- The Retune Speed scale (/4), the Flex-Tune zone shape and the Humanize range are fits to the documented behaviour. Antares does not publish them, so they are not exact matches.
- Natural Vibrato no longer acts at Retune Speed 0, where all pitch variation is suppressed (manual).
- A vibrato of +-80 c around a note now flips the target on every crossing (27 flips in 1.6 s), as Antares does without "Targeting Ignores Vibrato". Before, it flipped 13 times and sat 31 c flat.
- Moderate Flex-Tune lets vibrato peaks that leave the zone pass uncorrected.
- After reaching the note, no preset overshoots by more than 20 c (the bench's landing tolerance). A one-pole cannot overshoot.
- Natural Vibrato +12 at Retune Speed 0 no longer puts the sung vibrato back on a hard-tuned note.
