use core::f32::consts::{FRAC_1_SQRT_2, PI};

use crate::simd::flush_denormal;
use crate::types::Db;

const MAX_LOOKAHEAD: usize = 512;

#[repr(u8)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum DeEsserMode {
    /// Intelligent vocal sibilance detector (compares HF band to vocal body energy).
    SingleVocal = 0,
    /// Classic level-based band-limited detector for mastering, cymbals, and full mixes.
    Allround = 1,
}

impl DeEsserMode {
    #[inline]
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Allround,
            _ => Self::SingleVocal,
        }
    }
}

#[repr(u8)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum DeEsserBandMode {
    /// Attenuates only the high band above `min_freq_hz` via an LR4 crossover.
    SplitBand = 0,
    /// Attenuates the full-range signal during sibilance.
    Wideband = 1,
}

impl DeEsserBandMode {
    #[inline]
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Wideband,
            _ => Self::SplitBand,
        }
    }
}

#[derive(Copy, Clone, Debug)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl Biquad {
    const fn zeroed() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    #[inline]
    fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = flush_denormal(self.b1 * x - self.a1 * y + self.z2);
        self.z2 = flush_denormal(self.b2 * x - self.a2 * y);
        y
    }

    fn set_butterworth_lp(&mut self, freq_hz: f32, sr: f32) {
        let fc = freq_hz.clamp(20.0, sr * 0.45);
        let k = (PI * fc / sr).tan();
        let norm = 1.0 / (1.0 + k / FRAC_1_SQRT_2 + k * k);
        self.b0 = k * k * norm;
        self.b1 = 2.0 * self.b0;
        self.b2 = self.b0;
        self.a1 = 2.0 * (k * k - 1.0) * norm;
        self.a2 = (1.0 - k / FRAC_1_SQRT_2 + k * k) * norm;
    }

    fn set_butterworth_hp(&mut self, freq_hz: f32, sr: f32) {
        let fc = freq_hz.clamp(20.0, sr * 0.45);
        let k = (PI * fc / sr).tan();
        let norm = 1.0 / (1.0 + k / FRAC_1_SQRT_2 + k * k);
        self.b0 = norm;
        self.b1 = -2.0 * norm;
        self.b2 = norm;
        self.a1 = 2.0 * (k * k - 1.0) * norm;
        self.a2 = (1.0 - k / FRAC_1_SQRT_2 + k * k) * norm;
    }
}

/// Zero-allocation FabFilter Pro-DS-style De-Esser.
///
/// Features:
/// - `SingleVocal` (ratio-aware HF-vs-body sibilance detector) & `Allround` (level-based) modes
/// - `SplitBand` (flat-summing Linkwitz-Riley 4th-order crossover) & `Wideband` processing
/// - Optional 5 ms lookahead delay line for catching sharp 's'/'t' transients cleanly
/// - Sidechain `Audition` mode to solo the detection band
/// - Lock-free telemetry: `[in_level_db, sc_level_db, gr_db, sib_activity]`
#[derive(Clone, Debug)]
pub struct DeEsser {
    pub enabled: bool,
    pub mode: DeEsserMode,
    pub band_mode: DeEsserBandMode,
    pub threshold_db: f32,
    pub range_db: f32,
    pub min_freq_hz: f32,
    pub max_freq_hz: f32,
    pub lookahead: bool,
    pub audition: bool,

    sample_rate: f32,
    lookahead_samples: usize,
    delay_l: [f32; MAX_LOOKAHEAD],
    delay_r: [f32; MAX_LOOKAHEAD],
    delay_pos: usize,

    // Sidechain detection filters (mono linked)
    sc_hp: Biquad,
    sc_lp: Biquad,
    body_lp: Biquad,

    // Split-band Linkwitz-Riley 4th-order crossover (stereo: 2x LP + 2x HP per channel)
    xover_lp1_l: Biquad,
    xover_lp2_l: Biquad,
    xover_hp1_l: Biquad,
    xover_hp2_l: Biquad,
    xover_lp1_r: Biquad,
    xover_lp2_r: Biquad,
    xover_hp1_r: Biquad,
    xover_hp2_r: Biquad,

    // Envelopes & smoothers
    sc_env: f32,
    body_env: f32,
    sib_smooth: f32,
    gr_smooth_db: f32,
    tail_samples: usize,

    // Block telemetry
    pub in_level_db: f32,
    pub sc_level_db: f32,
    pub gr_db: f32,
    pub sib_activity: f32,
}

impl DeEsser {
    pub fn new(sample_rate: f32) -> Self {
        let sr = sample_rate.max(8_000.0);
        let lookahead_samples = ((0.005 * sr).round() as usize).clamp(1, MAX_LOOKAHEAD - 1);
        let mut d = Self {
            enabled: false,
            mode: DeEsserMode::SingleVocal,
            band_mode: DeEsserBandMode::SplitBand,
            threshold_db: -22.0,
            range_db: 8.0,
            min_freq_hz: 4_500.0,
            max_freq_hz: 11_500.0,
            lookahead: true,
            audition: false,
            sample_rate: sr,
            lookahead_samples,
            delay_l: [0.0; MAX_LOOKAHEAD],
            delay_r: [0.0; MAX_LOOKAHEAD],
            delay_pos: 0,
            sc_hp: Biquad::zeroed(),
            sc_lp: Biquad::zeroed(),
            body_lp: Biquad::zeroed(),
            xover_lp1_l: Biquad::zeroed(),
            xover_lp2_l: Biquad::zeroed(),
            xover_hp1_l: Biquad::zeroed(),
            xover_hp2_l: Biquad::zeroed(),
            xover_lp1_r: Biquad::zeroed(),
            xover_lp2_r: Biquad::zeroed(),
            xover_hp1_r: Biquad::zeroed(),
            xover_hp2_r: Biquad::zeroed(),
            sc_env: 0.0,
            body_env: 0.0,
            sib_smooth: 0.0,
            gr_smooth_db: 0.0,
            tail_samples: 0,
            in_level_db: -60.0,
            sc_level_db: -60.0,
            gr_db: 0.0,
            sib_activity: 0.0,
        };
        d.update_filters();
        d
    }

    #[inline]
    pub fn is_processing(&self) -> bool {
        self.enabled
    }

    #[inline]
    pub fn has_tail(&self) -> bool {
        self.tail_samples > 0
    }

    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        let sr = sample_rate.max(8_000.0);
        if (sr - self.sample_rate).abs() > 1.0 {
            self.sample_rate = sr;
            self.lookahead_samples = ((0.005 * sr).round() as usize).clamp(1, MAX_LOOKAHEAD - 1);
            self.reset();
        }
        self.update_filters();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_params(
        &mut self,
        enabled: bool,
        mode: DeEsserMode,
        band_mode: DeEsserBandMode,
        threshold_db: f32,
        range_db: f32,
        min_freq_hz: f32,
        max_freq_hz: f32,
        lookahead: bool,
        audition: bool,
    ) {
        let was_enabled = self.enabled;
        let min_f = min_freq_hz.clamp(2_000.0, 14_000.0);
        let max_f = max_freq_hz.clamp(min_f + 500.0, 18_000.0);
        let freq_changed =
            (min_f - self.min_freq_hz).abs() > 0.5 || (max_f - self.max_freq_hz).abs() > 0.5;

        self.enabled = enabled;
        self.mode = mode;
        self.band_mode = band_mode;
        self.threshold_db = threshold_db.clamp(-48.0, 0.0);
        self.range_db = range_db.clamp(0.0, 24.0);
        self.min_freq_hz = min_f;
        self.max_freq_hz = max_f;
        self.lookahead = lookahead;
        self.audition = audition;

        if freq_changed {
            self.update_filters();
        }
        if !enabled && was_enabled {
            self.reset();
        }
    }

    pub fn reset(&mut self) {
        self.delay_l.fill(0.0);
        self.delay_r.fill(0.0);
        self.delay_pos = 0;
        self.sc_hp.reset();
        self.sc_lp.reset();
        self.body_lp.reset();
        self.xover_lp1_l.reset();
        self.xover_lp2_l.reset();
        self.xover_hp1_l.reset();
        self.xover_hp2_l.reset();
        self.xover_lp1_r.reset();
        self.xover_lp2_r.reset();
        self.xover_hp1_r.reset();
        self.xover_hp2_r.reset();
        self.sc_env = 0.0;
        self.body_env = 0.0;
        self.sib_smooth = 0.0;
        self.gr_smooth_db = 0.0;
        self.tail_samples = 0;
        self.in_level_db = -60.0;
        self.sc_level_db = -60.0;
        self.gr_db = 0.0;
        self.sib_activity = 0.0;
    }

    fn update_filters(&mut self) {
        let sr = self.sample_rate;
        self.sc_hp.set_butterworth_hp(self.min_freq_hz, sr);
        self.sc_lp.set_butterworth_lp(self.max_freq_hz, sr);
        let body_fc = (self.min_freq_hz * 0.55).clamp(250.0, 3_500.0);
        self.body_lp.set_butterworth_lp(body_fc, sr);

        self.xover_lp1_l.set_butterworth_lp(self.min_freq_hz, sr);
        self.xover_lp2_l.set_butterworth_lp(self.min_freq_hz, sr);
        self.xover_hp1_l.set_butterworth_hp(self.min_freq_hz, sr);
        self.xover_hp2_l.set_butterworth_hp(self.min_freq_hz, sr);

        self.xover_lp1_r.set_butterworth_lp(self.min_freq_hz, sr);
        self.xover_lp2_r.set_butterworth_lp(self.min_freq_hz, sr);
        self.xover_hp1_r.set_butterworth_hp(self.min_freq_hz, sr);
        self.xover_hp2_r.set_butterworth_hp(self.min_freq_hz, sr);
    }

    #[inline]
    pub fn decay_meters(&mut self) {
        self.gr_db = flush_denormal(self.gr_db * 0.85);
        self.sib_activity = flush_denormal(self.sib_activity * 0.85);
        self.in_level_db = (self.in_level_db - 2.0).max(-60.0);
        self.sc_level_db = (self.sc_level_db - 2.0).max(-60.0);
    }

    /// Process stereo planar block in-place. Zero allocations.
    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], sample_rate: f32) {
        if !self.enabled {
            self.decay_meters();
            return;
        }
        if (sample_rate - self.sample_rate).abs() > 1.0 && sample_rate > 0.0 {
            self.set_sample_rate(sample_rate);
        }

        let n = left.len().min(right.len());
        if n == 0 {
            return;
        }

        let sr = self.sample_rate;
        let sc_atk = (-1.0 / (0.000_4 * sr)).exp();
        let sc_rel = (-1.0 / (0.028 * sr)).exp();
        let body_atk = (-1.0 / (0.001_0 * sr)).exp();
        let body_rel = (-1.0 / (0.040 * sr)).exp();
        let sib_atk = (-1.0 / (0.001_0 * sr)).exp();
        let sib_rel = (-1.0 / (0.025 * sr)).exp();

        let gr_atk_sec = if self.lookahead { 0.001_5 } else { 0.000_5 };
        let gr_atk = (-1.0 / (gr_atk_sec * sr)).exp();
        let gr_rel = (-1.0 / (0.045 * sr)).exp();

        let la = self.lookahead_samples;
        let use_la = self.lookahead;
        let is_single_vocal = self.mode == DeEsserMode::SingleVocal;
        let is_split_band = self.band_mode == DeEsserBandMode::SplitBand;
        let thresh = self.threshold_db;
        let max_range = self.range_db;
        let audition = self.audition;

        let mut block_in_peak = 0.0_f32;
        let mut block_sc_peak = 0.0_f32;
        let mut block_gr_max = 0.0_f32;
        let mut block_sib_max = 0.0_f32;

        for i in 0..n {
            let in_l = left[i];
            let in_r = right[i];
            let mono = 0.5 * (in_l + in_r);

            block_in_peak = block_in_peak.max(in_l.abs().max(in_r.abs()));

            // 1. Sidechain band filter (un-delayed input for lookahead anticipation)
            let sc_sig = self.sc_lp.process(self.sc_hp.process(mono));
            let sc_abs = sc_sig.abs();
            block_sc_peak = block_sc_peak.max(sc_abs);

            // Fast sidechain envelope
            let sc_c = if sc_abs > self.sc_env { sc_atk } else { sc_rel };
            self.sc_env = flush_denormal(sc_c * self.sc_env + (1.0 - sc_c) * sc_abs);

            // Vocal body reference envelope (used in Single Vocal mode)
            let body_sig = self.body_lp.process(mono);
            let body_abs = body_sig.abs();
            let body_c = if body_abs > self.body_env {
                body_atk
            } else {
                body_rel
            };
            self.body_env = flush_denormal(body_c * self.body_env + (1.0 - body_c) * body_abs);

            // 2. Sibilance detection & target gain reduction (dB)
            let sc_db = if self.sc_env > 1e-6 {
                20.0 * self.sc_env.log10()
            } else {
                -120.0
            };

            // 4 dB soft knee above threshold
            let diff = sc_db - thresh;
            let over_db = if diff <= -2.0 {
                0.0
            } else if diff < 2.0 {
                let k = diff + 2.0;
                0.125 * k * k
            } else {
                diff
            };

            let target_gr_db = if is_single_vocal {
                let ratio = self.sc_env / (self.body_env + 1e-5);
                let w_raw = ((ratio - 0.25) / 0.55).clamp(0.0, 1.0);
                let w = w_raw * w_raw * (3.0 - 2.0 * w_raw);
                let sib_c = if w > self.sib_smooth {
                    sib_atk
                } else {
                    sib_rel
                };
                self.sib_smooth = flush_denormal(sib_c * self.sib_smooth + (1.0 - sib_c) * w);
                (over_db * self.sib_smooth).min(max_range)
            } else {
                let act = (over_db / 6.0).clamp(0.0, 1.0);
                let sib_c = if act > self.sib_smooth {
                    sib_atk
                } else {
                    sib_rel
                };
                self.sib_smooth = flush_denormal(sib_c * self.sib_smooth + (1.0 - sib_c) * act);
                over_db.min(max_range)
            };

            // Smooth gain reduction envelope in dB
            let gr_c = if target_gr_db > self.gr_smooth_db {
                gr_atk
            } else {
                gr_rel
            };
            self.gr_smooth_db =
                flush_denormal(gr_c * self.gr_smooth_db + (1.0 - gr_c) * target_gr_db);

            let gr_cur = self.gr_smooth_db;
            block_gr_max = block_gr_max.max(gr_cur);
            if gr_cur > 0.15 {
                block_sib_max = block_sib_max.max(self.sib_smooth.max((gr_cur / 6.0).min(1.0)));
            }

            // 3. Lookahead delay line (always kept warm so toggling lookahead doesn't glitch)
            let w_pos = self.delay_pos;
            self.delay_l[w_pos] = in_l;
            self.delay_r[w_pos] = in_r;
            let r_pos = (w_pos + MAX_LOOKAHEAD - la) % MAX_LOOKAHEAD;
            self.delay_pos = (w_pos + 1) % MAX_LOOKAHEAD;

            let (proc_l, proc_r) = if use_la {
                (self.delay_l[r_pos], self.delay_r[r_pos])
            } else {
                (in_l, in_r)
            };

            // 4. Gain reduction application (Split Band LR4 vs Wideband) or Sidechain Audition
            if audition {
                left[i] = sc_sig;
                right[i] = sc_sig;
            } else {
                let gr_lin = Db(-gr_cur).to_linear().0;
                if is_split_band {
                    let low_l = self.xover_lp2_l.process(self.xover_lp1_l.process(proc_l));
                    let high_l = self.xover_hp2_l.process(self.xover_hp1_l.process(proc_l));
                    let low_r = self.xover_lp2_r.process(self.xover_lp1_r.process(proc_r));
                    let high_r = self.xover_hp2_r.process(self.xover_hp1_r.process(proc_r));
                    left[i] = low_l + high_l * gr_lin;
                    right[i] = low_r + high_r * gr_lin;
                } else {
                    left[i] = proc_l * gr_lin;
                    right[i] = proc_r * gr_lin;
                }
            }
        }

        let in_db = if block_in_peak > 1e-3 {
            (20.0 * block_in_peak.log10()).clamp(-60.0, 0.0)
        } else {
            -60.0
        };
        let sc_db = if block_sc_peak > 1e-3 {
            (20.0 * block_sc_peak.log10()).clamp(-60.0, 0.0)
        } else {
            -60.0
        };

        if block_in_peak > 1e-6 {
            self.tail_samples = if use_la { la + 256 } else { 256 };
        } else {
            self.tail_samples = self.tail_samples.saturating_sub(n);
        }

        self.in_level_db = in_db;
        self.sc_level_db = sc_db;
        self.gr_db = block_gr_max;
        self.sib_activity = block_sib_max;
    }
}
