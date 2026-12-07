use crate::simd::flush_denormal;
use crate::types::Db;

#[repr(u32)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum CompMode {
    Compress = 0,
    Limit = 1,
}

impl CompMode {
    #[inline]
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Limit,
            _ => Self::Compress,
        }
    }
}

#[repr(u32)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum AnalogMode {
    Off = 0,
    Warm = 1,
    Hot = 2,
}

impl AnalogMode {
    #[inline]
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Warm,
            2 => Self::Hot,
            _ => Self::Off,
        }
    }
}

/// Convert CLA-2A `GAIN` knob (`0..100`, `40` = unity `0.0 dB`) into makeup gain in dB.
#[inline]
pub fn comp_gain_knob_to_db(gain_knob: f32) -> f32 {
    let g = if gain_knob.is_finite() {
        gain_knob.clamp(0.0, 100.0)
    } else {
        40.0
    };
    if g <= 40.0 {
        (g - 40.0) * 0.6
    } else {
        (g - 40.0) * 0.5
    }
}

#[inline]
fn one_pole_coeff(tau_s: f32, sr: f32) -> f32 {
    let dt = 1.0 / (tau_s * sr).max(1.0);
    1.0 - (-dt).exp()
}

/// Zero-alloc Teletronix LA-2A / Waves CLA-2A style optical leveling amplifier.
/// Models the T4B two-stage photo-cell attack/release memory, R37 HF pre-emphasis,
/// optional asymmetric tube saturation, parallel mix, and ANSI VU metering.
#[derive(Clone, Debug)]
pub struct OptoCompressor {
    pub enabled: bool,
    pub mode: CompMode,
    pub analog: AnalogMode,
    pub peak_reduction: f32,
    pub gain_knob: f32,
    pub hi_freq: f32,
    pub mix: f32,

    pr_smooth: f32,
    makeup_lin_smooth: f32,
    mix_smooth: f32,
    hf_smooth: f32,

    sr: f32,
    a_param: f32,
    a_sc_lp: f32,
    a_atk: f32,
    a_rel_fast: f32,
    a_mem_charge: f32,
    a_dc: f32,

    sc_lp_l: f32,
    sc_lp_r: f32,
    fast_gr: f32,
    slow_gr: f32,
    dc_l: f32,
    dc_r: f32,

    pub gr_db: f32,
    in_vu_sq: f32,
    out_vu_sq: f32,
    pub in_vu_db: f32,
    pub out_vu_db: f32,
}

impl OptoCompressor {
    pub fn new(sample_rate: f32) -> Self {
        let mut comp = Self {
            enabled: true,
            mode: CompMode::Compress,
            analog: AnalogMode::Off,
            peak_reduction: 0.0,
            gain_knob: 40.0,
            hi_freq: 100.0,
            mix: 1.0,
            pr_smooth: 0.0,
            makeup_lin_smooth: 1.0,
            mix_smooth: 1.0,
            hf_smooth: 0.0,
            sr: 0.0,
            a_param: 0.0,
            a_sc_lp: 0.0,
            a_atk: 0.0,
            a_rel_fast: 0.0,
            a_mem_charge: 0.0,
            a_dc: 0.0,
            sc_lp_l: 0.0,
            sc_lp_r: 0.0,
            fast_gr: 0.0,
            slow_gr: 0.0,
            dc_l: 0.0,
            dc_r: 0.0,
            gr_db: 0.0,
            in_vu_sq: 0.0,
            out_vu_sq: 0.0,
            in_vu_db: -24.0,
            out_vu_db: -24.0,
        };
        comp.update_coeffs(sample_rate);
        comp
    }

    fn update_coeffs(&mut self, sample_rate: f32) {
        let sr = if sample_rate.is_finite() && sample_rate > 1000.0 {
            sample_rate
        } else {
            48_000.0
        };
        self.sr = sr;
        self.a_param = one_pole_coeff(0.015, sr);
        // ~1 kHz split for R37 HF pre-emphasis
        let tau_sc = 1.0 / (core::f32::consts::TAU * 1000.0);
        self.a_sc_lp = one_pole_coeff(tau_sc, sr);
        self.a_atk = one_pole_coeff(0.010, sr);
        self.a_rel_fast = one_pole_coeff(0.060, sr);
        self.a_mem_charge = one_pole_coeff(0.140, sr);
        let tau_dc = 1.0 / (core::f32::consts::TAU * 10.0);
        self.a_dc = one_pole_coeff(tau_dc, sr);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_params(
        &mut self,
        enabled: bool,
        mode: CompMode,
        analog: AnalogMode,
        peak_reduction: f32,
        gain_knob: f32,
        hi_freq: f32,
        mix: f32,
    ) {
        self.enabled = enabled;
        self.mode = mode;
        self.analog = analog;
        self.peak_reduction = if peak_reduction.is_finite() {
            peak_reduction.clamp(0.0, 100.0)
        } else {
            0.0
        };
        self.gain_knob = if gain_knob.is_finite() {
            gain_knob.clamp(0.0, 100.0)
        } else {
            40.0
        };
        self.hi_freq = if hi_freq.is_finite() {
            hi_freq.clamp(0.0, 100.0)
        } else {
            100.0
        };
        self.mix = if mix.is_finite() {
            mix.clamp(0.0, 1.0)
        } else {
            1.0
        };
    }

    #[inline]
    pub fn has_tail(&self) -> bool {
        self.fast_gr > 1e-3
            || self.slow_gr > 1e-3
            || self.dc_l.abs() > 1e-6
            || self.dc_r.abs() > 1e-6
    }

    #[inline]
    pub fn is_processing(&self) -> bool {
        self.enabled
            && (self.peak_reduction > 0.05
                || (self.gain_knob - 40.0).abs() > 0.05
                || self.analog != AnalogMode::Off
                || self.pr_smooth > 0.05
                || self.has_tail())
    }

    #[inline]
    pub fn decay_meters(&mut self) {
        self.fast_gr = flush_denormal(self.fast_gr * 0.90);
        self.slow_gr = flush_denormal(self.slow_gr * 0.985);
        self.gr_db = self.fast_gr.max(self.slow_gr * 0.52);
        self.in_vu_sq = flush_denormal(self.in_vu_sq * 0.88);
        self.out_vu_sq = flush_denormal(self.out_vu_sq * 0.88);
        self.in_vu_db = (10.0 * self.in_vu_sq.max(1e-10).log10() + 18.0).clamp(-24.0, 6.0);
        self.out_vu_db = (10.0 * self.out_vu_sq.max(1e-10).log10() + 18.0).clamp(-24.0, 6.0);
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], sample_rate: f32) {
        let n = left.len().min(right.len());
        if n == 0 {
            return;
        }
        if (sample_rate - self.sr).abs() > 1.0 {
            self.update_coeffs(sample_rate);
        }

        let mut in_sum_sq = 0.0_f32;
        for (&l, &r) in left[..n].iter().zip(right[..n].iter()) {
            in_sum_sq += 0.5 * (l * l + r * r);
        }

        let slow_tau_s = (0.65 + 0.075 * self.slow_gr).clamp(0.65, 2.2);
        let a_rel_slow = one_pole_coeff(slow_tau_s, self.sr);

        let makeup_lin_target = Db(comp_gain_knob_to_db(self.gain_knob)).to_linear().0;
        let hf_target = (100.0 - self.hi_freq) * 0.01;
        let slope = match self.mode {
            CompMode::Compress => 1.0 - 1.0 / 3.2,
            CompMode::Limit => 1.0 - 1.0 / 12.0,
        };
        let knee_w = 10.0_f32;
        let half_w = 5.0_f32;

        let (drive, bias, bias_tanh) = match self.analog {
            AnalogMode::Off => (1.0_f32, 0.0_f32, 0.0_f32),
            AnalogMode::Warm => {
                let d = 1.3_f32;
                let b = 0.045_f32;
                (d, b, b.tanh())
            }
            AnalogMode::Hot => {
                let d = 1.9_f32;
                let b = 0.085_f32;
                (d, b, b.tanh())
            }
        };
        let inv_drive = 1.0 / drive;
        let use_analog = self.analog != AnalogMode::Off;

        let mut out_sum_sq = 0.0_f32;
        for (l_slot, r_slot) in left[..n].iter_mut().zip(right[..n].iter_mut()) {
            let dry_l = *l_slot;
            let dry_r = *r_slot;

            self.pr_smooth += self.a_param * (self.peak_reduction - self.pr_smooth);
            self.makeup_lin_smooth += self.a_param * (makeup_lin_target - self.makeup_lin_smooth);
            self.mix_smooth += self.a_param * (self.mix - self.mix_smooth);
            self.hf_smooth += self.a_param * (hf_target - self.hf_smooth);

            // R37 HF pre-emphasis filter in sidechain
            self.sc_lp_l = flush_denormal(self.sc_lp_l + self.a_sc_lp * (dry_l - self.sc_lp_l));
            self.sc_lp_r = flush_denormal(self.sc_lp_r + self.a_sc_lp * (dry_r - self.sc_lp_r));
            let low_w = 1.0 - 0.75 * self.hf_smooth;
            let high_w = 1.0 + 0.45 * self.hf_smooth;
            let sc_l = low_w * self.sc_lp_l + high_w * (dry_l - self.sc_lp_l);
            let sc_r = low_w * self.sc_lp_r + high_w * (dry_r - self.sc_lp_r);

            let det = (0.5 * (sc_l * sc_l + sc_r * sc_r)).sqrt();

            let raw_gr_db = if self.pr_smooth > 0.001 {
                let pr_norm = (self.pr_smooth * 0.01).clamp(0.0, 1.0);
                let thresh_db = -42.0 * pr_norm.powf(1.15);
                let env_db = 20.0 * det.max(1e-6).log10();
                let over = env_db - thresh_db;
                let gr = if over <= -half_w {
                    0.0
                } else if over >= half_w {
                    slope * over
                } else {
                    let t = over + half_w;
                    slope * (t * t) / (2.0 * knee_w)
                };
                gr.clamp(0.0, 36.0)
            } else {
                0.0
            };

            // Two-stage T4B optical cell attack / release + memory
            let a_fast = if raw_gr_db > self.fast_gr {
                self.a_atk
            } else {
                self.a_rel_fast
            };
            let a_slow = if raw_gr_db > self.slow_gr {
                self.a_mem_charge
            } else {
                a_rel_slow
            };
            self.fast_gr = flush_denormal(self.fast_gr + a_fast * (raw_gr_db - self.fast_gr));
            self.slow_gr = flush_denormal(self.slow_gr + a_slow * (raw_gr_db - self.slow_gr));

            let gr = self.fast_gr.max(self.slow_gr * 0.52);
            // 10^(-gr/20) = exp(-gr * ln(10)/20)
            let att = (-gr * 0.115_129_25_f32).exp();

            let mut wet_l = dry_l * att * self.makeup_lin_smooth;
            let mut wet_r = dry_r * att * self.makeup_lin_smooth;

            if use_analog {
                let sat_l = ((wet_l * drive + bias).tanh() - bias_tanh) * inv_drive;
                let sat_r = ((wet_r * drive + bias).tanh() - bias_tanh) * inv_drive;
                self.dc_l = flush_denormal(self.dc_l + self.a_dc * (sat_l - self.dc_l));
                self.dc_r = flush_denormal(self.dc_r + self.a_dc * (sat_r - self.dc_r));
                wet_l = sat_l - self.dc_l;
                wet_r = sat_r - self.dc_r;
            }

            let mix = self.mix_smooth;
            let dry_mix = 1.0 - mix;
            let out_l = flush_denormal(dry_l * dry_mix + wet_l * mix);
            let out_r = flush_denormal(dry_r * dry_mix + wet_r * mix);

            *l_slot = out_l;
            *r_slot = out_r;
            out_sum_sq += 0.5 * (out_l * out_l + out_r * out_r);
        }

        let inv_n = 1.0 / (n as f32);
        let in_mean_sq = in_sum_sq * inv_n;
        let out_mean_sq = out_sum_sq * inv_n;
        let vu_alpha = 1.0 - (-(n as f32) / (0.3 * self.sr)).exp();

        self.in_vu_sq = flush_denormal(self.in_vu_sq + vu_alpha * (in_mean_sq - self.in_vu_sq));
        self.out_vu_sq = flush_denormal(self.out_vu_sq + vu_alpha * (out_mean_sq - self.out_vu_sq));
        self.in_vu_db = (10.0 * self.in_vu_sq.max(1e-10).log10() + 18.0).clamp(-24.0, 6.0);
        self.out_vu_db = (10.0 * self.out_vu_sq.max(1e-10).log10() + 18.0).clamp(-24.0, 6.0);
        self.gr_db = self.fast_gr.max(self.slow_gr * 0.52);
    }
}
