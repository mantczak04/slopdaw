use core::f32::consts::{FRAC_1_SQRT_2, PI, SQRT_2};

use crate::simd::{apply_gain_ramp, flush_denormal};
use crate::types::{Db, Hz, LinearGain};

pub const MAX_EQ_BANDS: usize = 8;
pub const EQ_SUBBLOCK: usize = 16;

#[repr(u32)]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub enum EqFilterType {
    #[default]
    Bell = 0,
    LowShelf = 1,
    HighShelf = 2,
    LowCut = 3,
    HighCut = 4,
    Notch = 5,
    BandPass = 6,
}

impl EqFilterType {
    #[inline]
    pub fn from_u32(v: u32) -> Self {
        match v {
            0 => Self::Bell,
            1 => Self::LowShelf,
            2 => Self::HighShelf,
            3 => Self::LowCut,
            4 => Self::HighCut,
            5 => Self::Notch,
            6 => Self::BandPass,
            _ => Self::Bell,
        }
    }

    #[inline]
    pub fn is_cut(self) -> bool {
        matches!(self, Self::LowCut | Self::HighCut)
    }
}

#[repr(u32)]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub enum EqSlope {
    #[default]
    Db12 = 0,
    Db24 = 1,
}

impl EqSlope {
    #[inline]
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Db24,
            _ => Self::Db12,
        }
    }
}

#[derive(Copy, Clone, Debug)]
struct SvfCoeffs {
    a1: f32,
    a2: f32,
    a3: f32,
    m0: f32,
    m1: f32,
    m2: f32,
    g: f32,
    k: f32,
}

impl SvfCoeffs {
    const BYPASS: Self = Self {
        a1: 1.0,
        a2: 0.0,
        a3: 0.0,
        m0: 1.0,
        m1: 0.0,
        m2: 0.0,
        g: 1.0,
        k: 1.0,
    };

    #[inline]
    fn compute(
        filter_type: EqFilterType,
        cutoff_hz: f32,
        gain_db: f32,
        q: f32,
        sample_rate: f32,
    ) -> Self {
        let sr = sample_rate.max(8000.0);
        let cutoff = cutoff_hz.clamp(10.0, 0.49 * sr);
        let q = q.clamp(0.1, 24.0);
        let gain_db = gain_db.clamp(-30.0, 30.0);
        let a_amp = 10.0_f32.powf(gain_db * 0.025);
        let tan_wc = (PI * cutoff / sr).tan();

        let (g, k, m0, m1, m2) = match filter_type {
            EqFilterType::LowCut => {
                let k = 1.0 / q;
                (tan_wc, k, 1.0, -k, -1.0)
            }
            EqFilterType::HighCut => {
                let k = 1.0 / q;
                (tan_wc, k, 0.0, 0.0, 1.0)
            }
            EqFilterType::BandPass => {
                let k = 1.0 / q;
                (tan_wc, k, 0.0, k, 0.0)
            }
            EqFilterType::Notch => {
                let k = 1.0 / q;
                (tan_wc, k, 1.0, -k, 0.0)
            }
            EqFilterType::Bell => {
                let k = 1.0 / (q * a_amp);
                (tan_wc, k, 1.0, k * (a_amp * a_amp - 1.0), 0.0)
            }
            EqFilterType::LowShelf => {
                let g = tan_wc / a_amp.sqrt();
                let k = 1.0 / q;
                (g, k, 1.0, k * (a_amp - 1.0), a_amp * a_amp - 1.0)
            }
            EqFilterType::HighShelf => {
                let g = tan_wc * a_amp.sqrt();
                let k = 1.0 / q;
                (
                    g,
                    k,
                    a_amp * a_amp,
                    k * (1.0 - a_amp) * a_amp,
                    1.0 - a_amp * a_amp,
                )
            }
        };

        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;
        Self {
            a1,
            a2,
            a3,
            m0,
            m1,
            m2,
            g,
            k,
        }
    }

    #[inline]
    fn mag_sq(&self, tan_w: f32) -> f32 {
        let w = tan_w / self.g;
        let one_m_w2 = 1.0 - w * w;
        let num_re = self.m0 * one_m_w2 + self.m2;
        let num_im = (self.m0 * self.k + self.m1) * w;
        let den_im = self.k * w;
        let num_sq = num_re * num_re + num_im * num_im;
        let den_sq = one_m_w2 * one_m_w2 + den_im * den_im;
        num_sq / den_sq.max(1.0e-24)
    }
}

#[derive(Copy, Clone, Debug, Default)]
struct SvfState {
    ic1_l: f32,
    ic2_l: f32,
    ic1_r: f32,
    ic2_r: f32,
}

impl SvfState {
    #[inline]
    fn reset(&mut self) {
        *self = Self::default();
    }

    #[inline(always)]
    fn process_sample(&mut self, c: &SvfCoeffs, x_l: f32, x_r: f32) -> (f32, f32) {
        let v3_l = x_l - self.ic2_l;
        let v1_l = c.a1 * self.ic1_l + c.a2 * v3_l;
        let v2_l = self.ic2_l + c.a2 * self.ic1_l + c.a3 * v3_l;
        self.ic1_l = 2.0 * v1_l - self.ic1_l;
        self.ic2_l = 2.0 * v2_l - self.ic2_l;
        let y_l = c.m0 * x_l + c.m1 * v1_l + c.m2 * v2_l;

        let v3_r = x_r - self.ic2_r;
        let v1_r = c.a1 * self.ic1_r + c.a2 * v3_r;
        let v2_r = self.ic2_r + c.a2 * self.ic1_r + c.a3 * v3_r;
        self.ic1_r = 2.0 * v1_r - self.ic1_r;
        self.ic2_r = 2.0 * v2_r - self.ic2_r;
        let y_r = c.m0 * x_r + c.m1 * v1_r + c.m2 * v2_r;

        (y_l, y_r)
    }

    #[inline]
    fn flush(&mut self) {
        self.ic1_l = flush_denormal(self.ic1_l);
        self.ic2_l = flush_denormal(self.ic2_l);
        self.ic1_r = flush_denormal(self.ic1_r);
        self.ic2_r = flush_denormal(self.ic2_r);
    }

    #[inline]
    fn is_non_zero(&self) -> bool {
        self.ic1_l != 0.0 || self.ic2_l != 0.0 || self.ic1_r != 0.0 || self.ic2_r != 0.0
    }
}

#[derive(Copy, Clone, Debug)]
pub struct EqBand {
    pub enabled: bool,
    pub bypassed: bool,
    pub filter_type: EqFilterType,
    pub slope: EqSlope,
    target_freq: f32,
    target_gain_db: f32,
    target_q: f32,
    cur_freq: f32,
    cur_gain_db: f32,
    cur_q: f32,
    coeffs1: SvfCoeffs,
    coeffs2: SvfCoeffs,
    dirty: bool,
    state1: SvfState,
    state2: SvfState,
}

impl Default for EqBand {
    fn default() -> Self {
        Self::new()
    }
}

impl EqBand {
    pub fn new() -> Self {
        Self {
            enabled: false,
            bypassed: false,
            filter_type: EqFilterType::Bell,
            slope: EqSlope::Db12,
            target_freq: 1000.0,
            target_gain_db: 0.0,
            target_q: FRAC_1_SQRT_2,
            cur_freq: 1000.0,
            cur_gain_db: 0.0,
            cur_q: FRAC_1_SQRT_2,
            coeffs1: SvfCoeffs::BYPASS,
            coeffs2: SvfCoeffs::BYPASS,
            dirty: false,
            state1: SvfState::default(),
            state2: SvfState::default(),
        }
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.enabled && !self.bypassed
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_params(
        &mut self,
        enabled: bool,
        bypassed: bool,
        filter_type: EqFilterType,
        slope: EqSlope,
        freq_hz: Hz,
        gain_db: Db,
        q: f32,
        sample_rate: f32,
    ) {
        let was_active = self.is_active();
        let shape_changed = self.filter_type != filter_type || self.slope != slope;

        self.enabled = enabled;
        self.bypassed = bypassed;
        self.filter_type = filter_type;
        self.slope = slope;

        let sr = sample_rate.max(8000.0);
        self.target_freq = Hz::clamped(freq_hz.0, 0.49 * sr).0;
        self.target_gain_db = if gain_db.0.is_finite() {
            gain_db.0.clamp(-30.0, 30.0)
        } else {
            0.0
        };
        self.target_q = if q.is_finite() {
            q.clamp(0.1, 24.0)
        } else {
            FRAC_1_SQRT_2
        };

        let now_active = self.is_active();
        if !now_active {
            self.dirty = false;
            return;
        }

        if !was_active || shape_changed {
            if !was_active {
                self.state1.reset();
                self.state2.reset();
            }
            self.cur_freq = self.target_freq;
            self.cur_gain_db = self.target_gain_db;
            self.cur_q = self.target_q;
            self.recompute_coeffs(sr);
            self.dirty = false;
        } else {
            self.dirty = true;
        }
    }

    #[inline]
    fn recompute_coeffs(&mut self, sr: f32) {
        if self.filter_type.is_cut() && self.slope == EqSlope::Db24 {
            const BUTTERWORTH_Q1: f32 = 0.541_196_1;
            const BUTTERWORTH_Q2: f32 = 1.306_563;
            let q2 = (self.cur_q * SQRT_2 * BUTTERWORTH_Q2).clamp(0.1, 24.0);
            self.coeffs1 = SvfCoeffs::compute(
                self.filter_type,
                self.cur_freq,
                self.cur_gain_db,
                BUTTERWORTH_Q1,
                sr,
            );
            self.coeffs2 =
                SvfCoeffs::compute(self.filter_type, self.cur_freq, self.cur_gain_db, q2, sr);
        } else {
            self.coeffs1 = SvfCoeffs::compute(
                self.filter_type,
                self.cur_freq,
                self.cur_gain_db,
                self.cur_q,
                sr,
            );
            self.coeffs2 = SvfCoeffs::BYPASS;
        }
    }

    #[inline]
    fn smooth_and_update(&mut self, sr: f32) {
        if !self.dirty {
            return;
        }
        const ALPHA: f32 = 0.25;
        let df = self.target_freq - self.cur_freq;
        let dg = self.target_gain_db - self.cur_gain_db;
        let dq = self.target_q - self.cur_q;

        if df.abs() < 1.0e-4 && dg.abs() < 1.0e-4 && dq.abs() < 1.0e-4 {
            self.cur_freq = self.target_freq;
            self.cur_gain_db = self.target_gain_db;
            self.cur_q = self.target_q;
            self.dirty = false;
        } else {
            self.cur_freq += df * ALPHA;
            self.cur_gain_db += dg * ALPHA;
            self.cur_q += dq * ALPHA;
        }
        self.recompute_coeffs(sr);
    }

    fn process_slice(&mut self, buf_l: &mut [f32], buf_r: &mut [f32], sr: f32) {
        let two_stage = self.filter_type.is_cut() && self.slope == EqSlope::Db24;
        let n = buf_l.len().min(buf_r.len());
        let mut offset = 0;
        while offset < n {
            let chunk = (n - offset).min(EQ_SUBBLOCK);
            self.smooth_and_update(sr);
            let c1 = self.coeffs1;
            let c2 = self.coeffs2;
            for i in offset..offset + chunk {
                let (y1_l, y1_r) = self.state1.process_sample(&c1, buf_l[i], buf_r[i]);
                if two_stage {
                    let (y2_l, y2_r) = self.state2.process_sample(&c2, y1_l, y1_r);
                    buf_l[i] = y2_l;
                    buf_r[i] = y2_r;
                } else {
                    buf_l[i] = y1_l;
                    buf_r[i] = y1_r;
                }
            }
            offset += chunk;
        }
        self.state1.flush();
        if two_stage {
            self.state2.flush();
        }
    }

    pub fn mag_sq_at(&self, tan_w: f32) -> f32 {
        if !self.is_active() {
            return 1.0;
        }
        let m1 = self.coeffs1.mag_sq(tan_w);
        if self.filter_type.is_cut() && self.slope == EqSlope::Db24 {
            m1 * self.coeffs2.mag_sq(tan_w)
        } else {
            m1
        }
    }
}

#[derive(Clone, Debug)]
pub struct ParametricEq {
    pub enabled: bool,
    output_gain_target: LinearGain,
    output_gain_smooth: f32,
    pub bands: [EqBand; MAX_EQ_BANDS],
}

impl Default for ParametricEq {
    fn default() -> Self {
        Self::new()
    }
}

impl ParametricEq {
    pub fn new() -> Self {
        Self {
            enabled: true,
            output_gain_target: LinearGain::UNITY,
            output_gain_smooth: 1.0,
            bands: [EqBand::new(); MAX_EQ_BANDS],
        }
    }

    pub fn set_output_gain_db(&mut self, db: Db) {
        self.output_gain_target = db.to_linear();
    }

    #[inline]
    pub fn is_processing(&self) -> bool {
        if !self.enabled {
            return false;
        }
        self.bands.iter().any(EqBand::is_active)
            || (self.output_gain_target.0 - 1.0).abs() > 1.0e-6
            || (self.output_gain_smooth - 1.0).abs() > 1.0e-6
    }

    #[inline]
    pub fn has_tail(&self) -> bool {
        self.enabled
            && self.bands.iter().any(|b| {
                b.is_active()
                    && (b.state1.is_non_zero()
                        || (b.filter_type.is_cut()
                            && b.slope == EqSlope::Db24
                            && b.state2.is_non_zero()))
            })
    }

    /// Process stereo planar buffers in-place. Zero heap allocations.
    pub fn process_block(&mut self, buf_l: &mut [f32], buf_r: &mut [f32], sample_rate: f32) {
        if !self.enabled {
            return;
        }
        let sr = sample_rate.max(8000.0);
        for band in &mut self.bands {
            if band.is_active() {
                band.process_slice(buf_l, buf_r, sr);
            }
        }

        let target = self.output_gain_target.0;
        let next = self.output_gain_smooth + (target - self.output_gain_smooth) * 0.35;
        apply_gain_ramp(buf_l, self.output_gain_smooth, next);
        apply_gain_ramp(buf_r, self.output_gain_smooth, next);
        self.output_gain_smooth = next;
    }

    /// Exact steady-state magnitude response in dB at `freq_hz` (including output gain).
    pub fn magnitude_db(&self, freq_hz: f32, sample_rate: f32) -> f32 {
        if !self.enabled {
            return 0.0;
        }
        let sr = sample_rate.max(8000.0);
        let tan_w = (PI * freq_hz.clamp(1.0, 0.495 * sr) / sr).tan();
        let mut total_sq = 1.0_f32;
        for band in &self.bands {
            total_sq *= band.mag_sq_at(tan_w);
        }
        let out_g = self.output_gain_target.0;
        total_sq *= out_g * out_g;
        10.0 * total_sq.max(1.0e-12).log10()
    }
}
