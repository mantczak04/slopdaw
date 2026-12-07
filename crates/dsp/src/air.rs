use core::f32::consts::PI;

use crate::simd::flush_denormal;
use crate::types::Db;

#[inline]
fn one_pole_coeff(tau_s: f32, sr: f32) -> f32 {
    let dt = 1.0 / (tau_s * sr).max(1.0);
    1.0 - (-dt).exp()
}

/// Stereo 1st-order trapezoidal (TPT) high-pass filter.
/// Has `Re(H) >= 0` across all frequencies so parallel summation never notches dry signal.
#[derive(Copy, Clone, Debug, Default)]
struct TptHp1 {
    g_coeff: f32,
    s_l: f32,
    s_r: f32,
}

impl TptHp1 {
    fn new(cutoff_hz: f32, sr: f32) -> Self {
        let mut f = Self::default();
        f.set_freq(cutoff_hz, sr);
        f
    }

    #[inline]
    fn set_freq(&mut self, cutoff_hz: f32, sr: f32) {
        let fc = cutoff_hz.clamp(10.0, 0.48 * sr);
        let g = (PI * fc / sr).tan();
        self.g_coeff = g / (1.0 + g);
    }

    #[inline(always)]
    fn process(&mut self, x_l: f32, x_r: f32) -> (f32, f32) {
        let v_l = (x_l - self.s_l) * self.g_coeff;
        let lp_l = v_l + self.s_l;
        self.s_l = lp_l + v_l;
        let hp_l = x_l - lp_l;

        let v_r = (x_r - self.s_r) * self.g_coeff;
        let lp_r = v_r + self.s_r;
        self.s_r = lp_r + v_r;
        let hp_r = x_r - lp_r;

        (hp_l, hp_r)
    }

    #[inline]
    fn flush(&mut self) {
        self.s_l = flush_denormal(self.s_l);
        self.s_r = flush_denormal(self.s_r);
    }

    #[inline]
    fn has_tail(&self) -> bool {
        self.s_l.abs() > 1e-6 || self.s_r.abs() > 1e-6
    }
}

/// Stereo 2nd-order Cytomic TPT band-pass filter (`0 dB` gain and `0 deg` phase at `fc`).
#[derive(Copy, Clone, Debug, Default)]
struct TptSvfBp {
    k: f32,
    a1: f32,
    a2: f32,
    a3: f32,
    ic1_l: f32,
    ic2_l: f32,
    ic1_r: f32,
    ic2_r: f32,
}

impl TptSvfBp {
    fn new(freq_hz: f32, q: f32, sr: f32) -> Self {
        let mut f = Self::default();
        f.set_params(freq_hz, q, sr);
        f
    }

    #[inline]
    fn set_params(&mut self, freq_hz: f32, q: f32, sr: f32) {
        let fc = freq_hz.clamp(10.0, 0.48 * sr);
        let q = q.clamp(0.1, 12.0);
        let g = (PI * fc / sr).tan();
        let k = 1.0 / q;
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;
        self.k = k;
        self.a1 = a1;
        self.a2 = a2;
        self.a3 = a3;
    }

    #[inline(always)]
    fn process(&mut self, x_l: f32, x_r: f32) -> (f32, f32) {
        let v3_l = x_l - self.ic2_l;
        let v1_l = self.a1 * self.ic1_l + self.a2 * v3_l;
        let v2_l = self.ic2_l + self.a2 * self.ic1_l + self.a3 * v3_l;
        self.ic1_l = 2.0 * v1_l - self.ic1_l;
        self.ic2_l = 2.0 * v2_l - self.ic2_l;

        let v3_r = x_r - self.ic2_r;
        let v1_r = self.a1 * self.ic1_r + self.a2 * v3_r;
        let v2_r = self.ic2_r + self.a2 * self.ic1_r + self.a3 * v3_r;
        self.ic1_r = 2.0 * v1_r - self.ic1_r;
        self.ic2_r = 2.0 * v2_r - self.ic2_r;

        (self.k * v1_l, self.k * v1_r)
    }

    #[inline]
    fn flush(&mut self) {
        self.ic1_l = flush_denormal(self.ic1_l);
        self.ic2_l = flush_denormal(self.ic2_l);
        self.ic1_r = flush_denormal(self.ic1_r);
        self.ic2_r = flush_denormal(self.ic2_r);
    }

    #[inline]
    fn has_tail(&self) -> bool {
        self.ic1_l.abs() > 1e-6
            || self.ic2_l.abs() > 1e-6
            || self.ic1_r.abs() > 1e-6
            || self.ic2_r.abs() > 1e-6
    }
}

/// 2x-oversampled asymmetric soft waveshaper isolating pure harmonic overtones without fundamental bleed.
#[derive(Copy, Clone, Debug, Default)]
struct HarmonicStage {
    prev_in_l: f32,
    prev_in_r: f32,
    prev_y_l: f32,
    prev_y_r: f32,
}

impl HarmonicStage {
    #[inline(always)]
    fn waveshape_delta(
        x: f32,
        drive: f32,
        bias: f32,
        bias_tanh: f32,
        inv_drive: f32,
        lin_slope: f32,
    ) -> f32 {
        let sat = ((x * drive + bias).tanh() - bias_tanh) * inv_drive;
        sat - x * lin_slope
    }

    #[inline(always)]
    fn process(&mut self, x_l: f32, x_r: f32, drive: f32, bias: f32) -> (f32, f32) {
        let inv_drive = 1.0 / drive;
        let bias_tanh = bias.tanh();
        let lin_slope = 1.0 - bias_tanh * bias_tanh;

        let mid_l = 0.5 * (self.prev_in_l + x_l);
        let y0_l = Self::waveshape_delta(mid_l, drive, bias, bias_tanh, inv_drive, lin_slope);
        let y1_l = Self::waveshape_delta(x_l, drive, bias, bias_tanh, inv_drive, lin_slope);
        let out_l = 0.25 * self.prev_y_l + 0.5 * y0_l + 0.25 * y1_l;
        self.prev_in_l = x_l;
        self.prev_y_l = y1_l;

        let mid_r = 0.5 * (self.prev_in_r + x_r);
        let y0_r = Self::waveshape_delta(mid_r, drive, bias, bias_tanh, inv_drive, lin_slope);
        let y1_r = Self::waveshape_delta(x_r, drive, bias, bias_tanh, inv_drive, lin_slope);
        let out_r = 0.25 * self.prev_y_r + 0.5 * y0_r + 0.25 * y1_r;
        self.prev_in_r = x_r;
        self.prev_y_r = y1_r;

        (out_l, out_r)
    }

    #[inline]
    fn flush(&mut self) {
        self.prev_in_l = flush_denormal(self.prev_in_l);
        self.prev_in_r = flush_denormal(self.prev_in_r);
        self.prev_y_l = flush_denormal(self.prev_y_l);
        self.prev_y_r = flush_denormal(self.prev_y_r);
    }

    #[inline]
    fn has_tail(&self) -> bool {
        self.prev_in_l.abs() > 1e-6
            || self.prev_in_r.abs() > 1e-6
            || self.prev_y_l.abs() > 1e-6
            || self.prev_y_r.abs() > 1e-6
    }
}

#[inline(always)]
fn dynamic_gain(
    env_db: f32,
    tame_thresh_db: f32,
    tame_slope: f32,
    max_tame_db: f32,
    bloom_max_db: f32,
) -> f32 {
    let tame_db = ((env_db - tame_thresh_db).max(0.0) * tame_slope).min(max_tame_db);
    let bloom_db = if env_db > -56.0 && env_db < -18.0 {
        if env_db < -42.0 {
            ((env_db + 56.0) / 14.0) * bloom_max_db
        } else {
            ((-18.0 - env_db) / 24.0) * bloom_max_db
        }
    } else {
        0.0
    };
    ((bloom_db - tame_db) * 0.115_129_25_f32).exp()
}

/// Zero-alloc Slate Digital Fresh Air–style dynamic two-band high-frequency exciter.
/// Combines Dolby-A–style dynamic HF bloom/sibilance taming with 2x-oversampled
/// harmonic shimmer synthesis for Mid Air (~3.4 kHz presence) and High Air (10 kHz+ sheen).
#[derive(Clone, Debug)]
pub struct FreshAirExciter {
    pub enabled: bool,
    pub mid_air: f32,
    pub high_air: f32,
    pub trim_db: f32,

    pub mid_energy: f32,
    pub high_energy: f32,

    mid_smooth: f32,
    high_smooth: f32,
    trim_lin_smooth: f32,

    sr: f32,
    a_param: f32,
    a_mid_atk: f32,
    a_mid_rel: f32,
    a_high_atk: f32,
    a_high_rel: f32,

    mid_bp: TptSvfBp,
    high_hp: TptHp1,
    high_exc_bp: TptSvfBp,
    mid_harm: HarmonicStage,
    mid_harm_hp: TptHp1,
    high_harm: HarmonicStage,
    high_harm_hp: TptHp1,

    mid_env: f32,
    high_env: f32,
}

impl FreshAirExciter {
    pub fn new(sample_rate: f32) -> Self {
        let mut air = Self {
            enabled: true,
            mid_air: 0.0,
            high_air: 0.0,
            trim_db: 0.0,
            mid_energy: 0.0,
            high_energy: 0.0,
            mid_smooth: 0.0,
            high_smooth: 0.0,
            trim_lin_smooth: 1.0,
            sr: 0.0,
            a_param: 0.0,
            a_mid_atk: 0.0,
            a_mid_rel: 0.0,
            a_high_atk: 0.0,
            a_high_rel: 0.0,
            mid_bp: TptSvfBp::default(),
            high_hp: TptHp1::default(),
            high_exc_bp: TptSvfBp::default(),
            mid_harm: HarmonicStage::default(),
            mid_harm_hp: TptHp1::default(),
            high_harm: HarmonicStage::default(),
            high_harm_hp: TptHp1::default(),
            mid_env: 0.0,
            high_env: 0.0,
        };
        air.update_coeffs(sample_rate);
        air
    }

    fn update_coeffs(&mut self, sample_rate: f32) {
        let sr = if sample_rate.is_finite() && sample_rate > 1000.0 {
            sample_rate
        } else {
            48_000.0
        };
        self.sr = sr;
        self.a_param = one_pole_coeff(0.015, sr);
        self.a_mid_atk = one_pole_coeff(0.003, sr);
        self.a_mid_rel = one_pole_coeff(0.065, sr);
        self.a_high_atk = one_pole_coeff(0.002, sr);
        self.a_high_rel = one_pole_coeff(0.055, sr);

        self.mid_bp = TptSvfBp::new(3400.0, 0.70, sr);
        self.high_hp = TptHp1::new(9500.0, sr);
        self.high_exc_bp = TptSvfBp::new(6200.0, 0.85, sr);
        self.mid_harm_hp = TptHp1::new(2600.0, sr);
        self.high_harm_hp = TptHp1::new(8500.0, sr);
    }

    pub fn set_params(&mut self, enabled: bool, mid_air: f32, high_air: f32, trim_db: f32) {
        self.enabled = enabled;
        self.mid_air = if mid_air.is_finite() {
            mid_air.clamp(0.0, 100.0)
        } else {
            0.0
        };
        self.high_air = if high_air.is_finite() {
            high_air.clamp(0.0, 100.0)
        } else {
            0.0
        };
        self.trim_db = if trim_db.is_finite() {
            trim_db.clamp(-12.0, 12.0)
        } else {
            0.0
        };
    }

    #[inline]
    pub fn has_tail(&self) -> bool {
        self.mid_env > 1e-5
            || self.high_env > 1e-5
            || self.mid_bp.has_tail()
            || self.high_hp.has_tail()
            || self.high_exc_bp.has_tail()
            || self.mid_harm.has_tail()
            || self.mid_harm_hp.has_tail()
            || self.high_harm.has_tail()
            || self.high_harm_hp.has_tail()
    }

    #[inline]
    pub fn is_processing(&self) -> bool {
        self.enabled
            && (self.mid_air > 0.05
                || self.high_air > 0.05
                || self.trim_db.abs() > 0.05
                || self.mid_smooth > 0.05
                || self.high_smooth > 0.05
                || (self.trim_lin_smooth - 1.0).abs() > 1e-4
                || self.has_tail())
    }

    #[inline]
    pub fn decay_meters(&mut self) {
        self.mid_energy = flush_denormal(self.mid_energy * 0.85);
        self.high_energy = flush_denormal(self.high_energy * 0.85);
        self.mid_env = flush_denormal(self.mid_env * 0.85);
        self.high_env = flush_denormal(self.high_env * 0.85);
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], sample_rate: f32) {
        let n = left.len().min(right.len());
        if n == 0 {
            return;
        }
        if (sample_rate - self.sr).abs() > 1.0 {
            self.update_coeffs(sample_rate);
        }

        let trim_lin_target = Db(self.trim_db).to_linear().0;
        let mut mid_sum_sq = 0.0_f32;
        let mut high_sum_sq = 0.0_f32;

        for (l_slot, r_slot) in left[..n].iter_mut().zip(right[..n].iter_mut()) {
            let dry_l = *l_slot;
            let dry_r = *r_slot;

            self.mid_smooth += self.a_param * (self.mid_air - self.mid_smooth);
            self.high_smooth += self.a_param * (self.high_air - self.high_smooth);
            self.trim_lin_smooth += self.a_param * (trim_lin_target - self.trim_lin_smooth);

            let a_mid = (self.mid_smooth * 0.01).clamp(0.0, 1.0).powf(1.25);
            let a_high = (self.high_smooth * 0.01).clamp(0.0, 1.0).powf(1.25);

            let (mb_l, mb_r) = self.mid_bp.process(dry_l, dry_r);
            let (hh_l, hh_r) = self.high_hp.process(dry_l, dry_r);
            let (he_l, he_r) = self.high_exc_bp.process(dry_l, dry_r);

            let mid_det = (0.5 * (mb_l * mb_l + mb_r * mb_r)).sqrt();
            let high_det = (0.5 * (hh_l * hh_l + hh_r * hh_r)).sqrt();

            let a_m = if mid_det > self.mid_env {
                self.a_mid_atk
            } else {
                self.a_mid_rel
            };
            let a_h = if high_det > self.high_env {
                self.a_high_atk
            } else {
                self.a_high_rel
            };
            self.mid_env = flush_denormal(self.mid_env + a_m * (mid_det - self.mid_env));
            self.high_env = flush_denormal(self.high_env + a_h * (high_det - self.high_env));

            let (mid_add_l, mid_add_r) = if a_mid > 1e-4 {
                let mid_env_db = 20.0 * self.mid_env.max(1e-5).log10();
                let dyn_mid = dynamic_gain(mid_env_db, -18.0, 0.45, 7.0, 2.6);
                let drive_m = 1.0 + 2.2 * a_mid;
                let (h_l, h_r) = self.mid_harm.process(mb_l, mb_r, drive_m, 0.18);
                let (mh_l, mh_r) = self.mid_harm_hp.process(h_l, h_r);
                let scale = a_mid * dyn_mid;
                (
                    (mb_l * 1.85 + mh_l * 0.34) * scale,
                    (mb_r * 1.85 + mh_r * 0.34) * scale,
                )
            } else {
                (0.0, 0.0)
            };

            let (high_add_l, high_add_r) = if a_high > 1e-4 {
                let high_env_db = 20.0 * self.high_env.max(1e-5).log10();
                let dyn_high = dynamic_gain(high_env_db, -22.0, 0.50, 8.0, 2.4);
                let drive_h = 1.0 + 2.8 * a_high;
                let (h_l, h_r) = self.high_harm.process(he_l, he_r, drive_h, 0.24);
                let (hharm_l, hharm_r) = self.high_harm_hp.process(h_l, h_r);
                let scale = a_high * dyn_high;
                (
                    (hh_l * 2.25 + hharm_l * 0.45) * scale,
                    (hh_r * 2.25 + hharm_r * 0.45) * scale,
                )
            } else {
                (0.0, 0.0)
            };

            mid_sum_sq += 0.5 * (mid_add_l * mid_add_l + mid_add_r * mid_add_r);
            high_sum_sq += 0.5 * (high_add_l * high_add_l + high_add_r * high_add_r);

            *l_slot = flush_denormal((dry_l + mid_add_l + high_add_l) * self.trim_lin_smooth);
            *r_slot = flush_denormal((dry_r + mid_add_r + high_add_r) * self.trim_lin_smooth);
        }

        self.mid_bp.flush();
        self.high_hp.flush();
        self.high_exc_bp.flush();
        self.mid_harm.flush();
        self.mid_harm_hp.flush();
        self.high_harm.flush();
        self.high_harm_hp.flush();

        let inv_n = 1.0 / (n as f32);
        let mid_target = ((mid_sum_sq * inv_n).sqrt() * 5.0).sqrt().clamp(0.0, 1.0);
        let high_target = ((high_sum_sq * inv_n).sqrt() * 5.0).sqrt().clamp(0.0, 1.0);

        self.mid_energy = flush_denormal(if mid_target > self.mid_energy {
            self.mid_energy + 0.45 * (mid_target - self.mid_energy)
        } else {
            self.mid_energy * 0.85
        });
        self.high_energy = flush_denormal(if high_target > self.high_energy {
            self.high_energy + 0.45 * (high_target - self.high_energy)
        } else {
            self.high_energy * 0.85
        });
    }
}
