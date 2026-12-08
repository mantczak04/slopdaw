# 0004: Auto-Tune Detector Picks the Period by Relative Dip Depth

- **Date**: 2026-12-08
- **Status**: Accepted

## Context

The maintainer reported that Auto-Tune "does not tune enough" on real voice. The YIN stage in `crates/dsp/src/tune.rs` (`run_yin_hop`) had never been stress-tested. An offline bench (glottal-pulse voice with jitter, shimmer, aspiration noise, moving formants, consonants, reverb, beat bleed; 48 and 44.1 kHz; per-hop ground truth) showed:

- **Quiet input was never corrected.** Hops under 0.003 RMS (-50 dBFS, measured after the 2 kHz detector low-pass) counted as silence. A take 24 dB under the bench's nominal -20 dBFS lost 18% of its voiced hops; one 36 dB under lost all of them. Raw `getUserMedia` capture has no gain control, so such levels are normal.
- **Octave-down errors lasted whole notes.** The period was the first CMNDF dip under 0.14, else the global minimum, and any dip near the previous period then won if it was under 0.22 and at most 1.45x the pick. With mild aspiration noise (-14 dB) no dip reached 0.14, the global minimum landed on a multiple of the period, and the continuity rule kept it there: 5% and 25% of voiced hops grossly wrong, runs up to 51 hops (270 ms). At Retune Speed 0 the output follows the target, so each run is an audible octave blip.
- A weak-fundamental soprano note stuck an octave low for 84 hops.

## Decision

1. CMNDF dips are compared at their parabola vertex, not at the integer lag.
2. The period is the shortest lag whose dip is within `min(1.5 * deepest + 0.03, 0.13)` of the deepest dip. The slack is relative because a harmonic's dip sits far above a near-zero deepest dip, while in breathy voice the true period dips only slightly less than its multiples.
3. Continuity keeps the running period while its dip is within 4x the deepest (a longer lag dips deeper), and leaves a running multiple only for a shorter lag whose dip is within 0.03 of it.
4. A hop is voiced under a dip of 0.30, or 0.35 when it continues the running pitch (was 0.26).
5. Silence is under 0.0005 RMS (-66 dBFS) or 32 dB under the recent peak level, which decays at 20 dB/s. The relative part keeps a dying vowel tail from being tracked into the next consonant.

## Alternatives Considered

### Flat slack (0.13) for the shortest-dip rule
- **Rejected**: vowels with a strong second harmonic dip to 0.10-0.19 at half the period; a flat slack took those, giving octave-up runs of 45 hops on note scoops.

### Give the running period twice the slack in both directions
- **Rejected**: a reverb tail one octave above a new note kept the detector an octave high for the whole note (44 hops).

### Leaky accumulation of the difference function across hops (longer effective window)
- **Rejected**: fewer gross errors on very breathy voice (5% to 1.3%) but more missed hops (8% to 17%), slower onsets (18 to 80 ms) and no gain in output pitch accuracy.

### Absolute silence floor only
- **Rejected**: at -66 dBFS the tail of a vowel stayed voiced into a following "s" (input/output correlation of the burst 0.93 against 1.00).

## Consequences

Before -> after, means over two held-out seeds and both sample rates. "Output" is the Retune Speed 0 output against the intended note, 30 ms smoothed, note starts excluded.

| Case | Before | After |
| --- | --- | --- |
| Take at -24 dB: missed voiced hops / output within 10 c | 18% / 86% | 0% / 97% |
| Take at -36 dB: missed voiced hops / output within 10 c | 100% / 20% | 2% / 99% |
| Airy sustained notes: gross pitch errors / longest octave run | 5.2% / 24 hops | 0.3% / 5 hops |
| Airy phrase with consonants: gross errors / output RMS error | 24.5% / 31 c | 0.9% / 12 c |
| Very breathy (-6 dB noise): gross errors / longest run | 22% / 40 hops | 3.3% / 8 hops |
| Soprano sustained: gross errors / longest run | 10.4% / 84 hops | 3.0% / 22 hops |
| Mean onset lock time, all cases | 34.5 ms | 22.3 ms |
| Tonal hops in breath and consonant noise | 0.1% | 0.2% |
| Cost (native, alto/tenor) | 222 ns/sample | 224 ns/sample |

- Clean voice is unchanged (no gross errors before or after; output within 10 c 98-99% of the time).
- Reverb tails are tracked longer (tonal hops in gaps of a wet take 39-50% -> 48-73%); they are pitched and at the previous note's pitch.
- Small regressions: one- to four-hop octave errors where bleed takes over at note ends (-26 dB bleed: 0% -> 0.6% of hops).
- Not fixed: very breathy voice (-6 dB noise) is still corrected worse than it is left alone (output 34 c RMS against 24 c in), creaky and diplophonic voice is mostly untracked, and notes shorter than about 100 ms end before the target settles.
- All numbers come from synthetic voices; the bench is not in the repo.
