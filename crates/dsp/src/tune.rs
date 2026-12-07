use core::f32::consts::{FRAC_1_SQRT_2, PI, TAU};

use crate::simd::flush_denormal;

const DELAY_LEN: usize = 4096;
const DELAY_MASK: usize = DELAY_LEN - 1;
const DET_BUF_LEN: usize = 1024;
const DET_BUF_MASK: usize = DET_BUF_LEN - 1;
const HOP_DECIM: usize = 128;
const MAX_TAU_DET: usize = 460;
const MAX_GRAINS: usize = 8;

/// Input voice/instrument range preset (matches Antares Auto-Tune Pro Input Type).
#[repr(u8)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum TuneInputType {
    AltoTenor = 0,
    Soprano = 1,
    LowMale = 2,
    Instrument = 3,
}

impl TuneInputType {
    #[inline]
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Soprano,
            2 => Self::LowMale,
            3 => Self::Instrument,
            _ => Self::AltoTenor,
        }
    }

    #[inline]
    fn freq_bounds(self) -> (f32, f32) {
        match self {
            Self::AltoTenor => (75.0, 720.0),
            Self::Soprano => (160.0, 1100.0),
            Self::LowMale => (55.0, 420.0),
            Self::Instrument => (60.0, 1100.0),
        }
    }
}

#[inline]
fn one_pole_coeff(tau_s: f32, sr: f32) -> f32 {
    let dt = 1.0 / (tau_s * sr).max(1.0);
    1.0 - (-dt).exp()
}

/// Mono 2-pole Cytomic TPT low-pass filter for decimation anti-aliasing & fundamental emphasis.
#[derive(Copy, Clone, Debug, Default)]
struct MonoTptLp2 {
    a1: f32,
    a2: f32,
    a3: f32,
    ic1: f32,
    ic2: f32,
}

impl MonoTptLp2 {
    fn new(cutoff_hz: f32, sr: f32) -> Self {
        let mut f = Self::default();
        f.set_freq(cutoff_hz, sr);
        f
    }

    #[inline]
    fn set_freq(&mut self, cutoff_hz: f32, sr: f32) {
        let fc = cutoff_hz.clamp(40.0, 0.45 * sr);
        let g = (PI * fc / sr).tan();
        let k = 1.0 / FRAC_1_SQRT_2;
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;
        self.a1 = a1;
        self.a2 = a2;
        self.a3 = a3;
    }

    #[inline(always)]
    fn process(&mut self, x: f32) -> f32 {
        let v3 = x - self.ic2;
        let v1 = self.a1 * self.ic1 + self.a2 * v3;
        let v2 = self.ic2 + self.a2 * self.ic1 + self.a3 * v3;
        self.ic1 = 2.0 * v1 - self.ic1;
        self.ic2 = 2.0 * v2 - self.ic2;
        v2
    }

    #[inline]
    fn flush(&mut self) {
        self.ic1 = flush_denormal(self.ic1);
        self.ic2 = flush_denormal(self.ic2);
    }
}

#[derive(Copy, Clone, Debug, Default)]
struct PsolaGrain {
    active: bool,
    read_delay: f32,
    pos: f32,
    len: f32,
}

#[inline(always)]
fn read_cubic(buf: &[f32; DELAY_LEN], write_pos: usize, delay: f32) -> f32 {
    let d = delay.clamp(2.0, (DELAY_LEN - 4) as f32);
    let d_int = d.floor() as usize;
    let t = d - d_int as f32;

    let y0 = buf[(write_pos + DELAY_LEN - (d_int - 1)) & DELAY_MASK];
    let y1 = buf[(write_pos + DELAY_LEN - d_int) & DELAY_MASK];
    let y2 = buf[(write_pos + DELAY_LEN - (d_int + 1)) & DELAY_MASK];
    let y3 = buf[(write_pos + DELAY_LEN - (d_int + 2)) & DELAY_MASK];

    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

#[inline]
fn nearest_scale_midi(midi: f32, note_mask: u16, prev_target: Option<f32>, hyst_st: f32) -> f32 {
    let mask = note_mask & 0x0FFF;
    if mask == 0 {
        return midi;
    }
    let center = midi.round() as i32;
    let mut best_note = midi;
    let mut best_dist = f32::MAX;

    for m in (center - 12)..=(center + 12) {
        let pc = m.rem_euclid(12) as u16;
        if (mask & (1 << pc)) != 0 {
            let dist = (midi - m as f32).abs();
            if dist < best_dist {
                best_dist = dist;
                best_note = m as f32;
            }
        }
    }

    if let Some(prev) = prev_target {
        let prev_i = prev.round() as i32;
        let pc = prev_i.rem_euclid(12) as u16;
        if (mask & (1 << pc)) != 0 {
            let cur_dist = (midi - prev_i as f32).abs();
            if cur_dist <= best_dist + hyst_st {
                return prev_i as f32;
            }
        }
    }

    best_note
}

/// Real-time vocal pitch detector & dual-mode pitch shifter (Antares Auto-Tune Pro style).
/// Zero heap allocations after `new()`.
#[derive(Clone, Debug)]
pub struct AutoTune {
    pub enabled: bool,
    pub detected_midi: f32,
    pub target_midi: f32,
    pub correction_cents: f32,
    pub input_cents: f32,

    input_type: TuneInputType,
    classic_mode: bool,
    formant_enabled: bool,
    note_mask: u16,
    retune_speed_ms: f32,
    flex_tune: f32,
    humanize: f32,
    natural_vibrato: f32,
    transpose: f32,
    detune_hz: f32,
    throat: f32,
    mix: f32,

    sample_rate: f32,
    decim_factor: usize,
    decim_phase: usize,
    hp_state: f32,
    det_lpf: MonoTptLp2,
    pm_lpf_state: f32,

    det_ring: [f32; DET_BUF_LEN],
    det_write: usize,
    hop_counter: usize,
    unvoiced_s: f32,

    voiced_valid: bool,
    prev_tau: f32,
    period_samples: f32,
    prev_midi: f32,
    has_prev_midi: bool,
    prev_target_midi: Option<f32>,
    note_hold_s: f32,
    pitch_slow: f32,
    desired_corr_st: f32,
    smoothed_corr_st: f32,
    transpose_smooth: f32,
    pitch_ratio: f32,
    retune_tick: u32,

    buf_l: [f32; DELAY_LEN],
    buf_r: [f32; DELAY_LEN],
    lp_buf: [f32; DELAY_LEN],
    write_pos: usize,

    // Mode 1: Pitch-synchronous dual-tap resampler
    res_delay: [f32; 2],
    res_active: usize,
    res_xf_pos: f32,
    res_xf_len: f32,
    res_xf_active: bool,

    // Mode 2: Formant-preserving TD-PSOLA
    grains: [PsolaGrain; MAX_GRAINS],
    psola_phase: f32,

    formant_blend: f32,
    mix_smooth: f32,
    tail_samples: u32,
}

impl AutoTune {
    pub fn new(sample_rate: f32) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 {
            sample_rate
        } else {
            48_000.0
        };
        let decim = (sr / 24_000.0).round().clamp(1.0, 4.0) as usize;
        Self {
            enabled: false,
            detected_midi: 0.0,
            target_midi: 0.0,
            correction_cents: 0.0,
            input_cents: 0.0,
            input_type: TuneInputType::AltoTenor,
            classic_mode: false,
            formant_enabled: true,
            note_mask: 0x0FFF,
            retune_speed_ms: 20.0,
            flex_tune: 0.0,
            humanize: 0.0,
            natural_vibrato: 0.0,
            transpose: 0.0,
            detune_hz: 440.0,
            throat: 100.0,
            mix: 1.0,
            sample_rate: sr,
            decim_factor: decim,
            decim_phase: 0,
            hp_state: 0.0,
            det_lpf: MonoTptLp2::new(2000.0, sr),
            pm_lpf_state: 0.0,
            det_ring: [0.0; DET_BUF_LEN],
            det_write: 0,
            hop_counter: 0,
            unvoiced_s: 0.0,
            voiced_valid: false,
            prev_tau: 0.0,
            period_samples: sr / 220.0,
            prev_midi: 69.0,
            has_prev_midi: false,
            prev_target_midi: None,
            note_hold_s: 0.0,
            pitch_slow: 69.0,
            desired_corr_st: 0.0,
            smoothed_corr_st: 0.0,
            transpose_smooth: 0.0,
            pitch_ratio: 1.0,
            retune_tick: 0,
            buf_l: [0.0; DELAY_LEN],
            buf_r: [0.0; DELAY_LEN],
            lp_buf: [0.0; DELAY_LEN],
            write_pos: 0,
            res_delay: [192.0, 192.0],
            res_active: 0,
            res_xf_pos: 0.0,
            res_xf_len: 128.0,
            res_xf_active: false,
            grains: [PsolaGrain::default(); MAX_GRAINS],
            psola_phase: 0.0,
            formant_blend: 1.0,
            mix_smooth: 1.0,
            tail_samples: 0,
        }
    }

    pub fn reset(&mut self, sample_rate: f32) {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 {
            sample_rate
        } else {
            48_000.0
        };
        self.enabled = false;
        self.detected_midi = 0.0;
        self.target_midi = 0.0;
        self.correction_cents = 0.0;
        self.input_cents = 0.0;
        self.input_type = TuneInputType::AltoTenor;
        self.classic_mode = false;
        self.formant_enabled = true;
        self.note_mask = 0x0FFF;
        self.retune_speed_ms = 20.0;
        self.flex_tune = 0.0;
        self.humanize = 0.0;
        self.natural_vibrato = 0.0;
        self.transpose = 0.0;
        self.detune_hz = 440.0;
        self.throat = 100.0;
        self.mix = 1.0;

        self.sample_rate = sr;
        self.decim_factor = (sr / 24_000.0).round().clamp(1.0, 4.0) as usize;
        self.decim_phase = 0;
        self.hp_state = 0.0;
        self.det_lpf = MonoTptLp2::new(2000.0, sr);
        self.pm_lpf_state = 0.0;
        self.det_ring.fill(0.0);
        self.det_write = 0;
        self.hop_counter = 0;
        self.unvoiced_s = 0.0;
        self.voiced_valid = false;
        self.prev_tau = 0.0;
        self.period_samples = sr / 220.0;
        self.prev_midi = 69.0;
        self.has_prev_midi = false;
        self.prev_target_midi = None;
        self.note_hold_s = 0.0;
        self.pitch_slow = 69.0;
        self.desired_corr_st = 0.0;
        self.smoothed_corr_st = 0.0;
        self.transpose_smooth = 0.0;
        self.pitch_ratio = 1.0;
        self.retune_tick = 0;
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.lp_buf.fill(0.0);
        self.write_pos = 0;
        self.res_delay = [192.0, 192.0];
        self.res_active = 0;
        self.res_xf_pos = 0.0;
        self.res_xf_len = 128.0;
        self.res_xf_active = false;
        self.grains = [PsolaGrain::default(); MAX_GRAINS];
        self.psola_phase = 0.0;
        self.formant_blend = 1.0;
        self.mix_smooth = 1.0;
        self.tail_samples = 0;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_params(
        &mut self,
        enabled: bool,
        input_type: TuneInputType,
        classic_mode: bool,
        formant_enabled: bool,
        note_mask: u16,
        retune_speed_ms: f32,
        flex_tune: f32,
        humanize: f32,
        natural_vibrato: f32,
        transpose: f32,
        detune_hz: f32,
        throat: f32,
        mix: f32,
    ) {
        self.enabled = enabled;
        self.input_type = input_type;
        self.classic_mode = classic_mode;
        self.formant_enabled = formant_enabled;
        self.note_mask = note_mask & 0x0FFF;
        self.retune_speed_ms = if retune_speed_ms.is_finite() {
            retune_speed_ms.clamp(0.0, 400.0)
        } else {
            20.0
        };
        self.flex_tune = if flex_tune.is_finite() {
            flex_tune.clamp(0.0, 100.0)
        } else {
            0.0
        };
        self.humanize = if humanize.is_finite() {
            humanize.clamp(0.0, 100.0)
        } else {
            0.0
        };
        self.natural_vibrato = if natural_vibrato.is_finite() {
            natural_vibrato.clamp(-12.0, 12.0)
        } else {
            0.0
        };
        self.transpose = if transpose.is_finite() {
            transpose.clamp(-12.0, 12.0)
        } else {
            0.0
        };
        self.detune_hz = if detune_hz.is_finite() {
            detune_hz.clamp(415.0, 465.0)
        } else {
            440.0
        };
        self.throat = if throat.is_finite() {
            throat.clamp(50.0, 200.0)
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
    pub fn is_processing(&self) -> bool {
        self.enabled
    }

    #[inline]
    pub fn has_tail(&self) -> bool {
        self.tail_samples > 0
    }

    #[inline]
    pub fn decay_meters(&mut self) {
        self.correction_cents = flush_denormal(self.correction_cents * 0.80);
        self.input_cents = flush_denormal(self.input_cents * 0.80);
        if self.correction_cents.abs() < 0.05 && self.input_cents.abs() < 0.05 {
            self.detected_midi = 0.0;
            self.target_midi = 0.0;
        }
    }

    #[inline]
    fn ensure_sample_rate(&mut self, sr: f32) {
        if (sr - self.sample_rate).abs() > 1.0 && sr.is_finite() && sr > 0.0 {
            self.sample_rate = sr;
            self.decim_factor = (sr / 24_000.0).round().clamp(1.0, 4.0) as usize;
            self.det_lpf.set_freq(2000.0, sr);
        }
    }

    fn run_yin_hop(&mut self, sr: f32) {
        let decim = self.decim_factor.max(1);
        let fs_det = sr / decim as f32;
        let hop_s = (HOP_DECIM * decim) as f32 / sr;
        let (min_hz, max_hz) = self.input_type.freq_bounds();

        let tau_min = ((fs_det / max_hz).floor() as usize).max(16);
        let tau_max = ((fs_det / min_hz).ceil() as usize).min(MAX_TAU_DET);
        let win_len = tau_max.clamp(256, MAX_TAU_DET);
        let a_start = DET_BUF_LEN - win_len;

        let mut win = [0.0_f32; DET_BUF_LEN];
        for (i, slot) in win.iter_mut().enumerate() {
            *slot = self.det_ring[(self.det_write + i) & DET_BUF_MASK];
        }

        let a = &win[a_start..a_start + win_len];
        let mut sum_sq = 0.0_f32;
        for &s in a {
            sum_sq += s * s;
        }
        let rms = (sum_sq / win_len as f32).sqrt();
        if rms < 0.003 {
            self.on_unvoiced(hop_s);
            return;
        }

        let mut cmndf = [1.0_f32; MAX_TAU_DET + 1];
        let mut running_sum = 0.0_f32;
        for tau in 1..=tau_max {
            let b = &win[a_start - tau..a_start - tau + win_len];
            let mut diff_sum = 0.0_f32;
            for j in 0..win_len {
                let d = a[j] - b[j];
                diff_sum += d * d;
            }
            running_sum += diff_sum;
            cmndf[tau] = if running_sum > 1e-12 {
                diff_sum * (tau as f32) / running_sum
            } else {
                1.0
            };
        }

        let mut first_tau = None;
        let mut t = tau_min;
        while t <= tau_max {
            if cmndf[t] < 0.14 {
                while t < tau_max && cmndf[t + 1] < cmndf[t] {
                    t += 1;
                }
                first_tau = Some(t);
                break;
            }
            t += 1;
        }

        let mut best_tau = tau_min;
        let mut best_val = f32::MAX;
        for (tau, &val) in cmndf.iter().enumerate().take(tau_max + 1).skip(tau_min) {
            if val < best_val {
                best_val = val;
                best_tau = tau;
            }
        }

        let mut chosen_tau = first_tau.unwrap_or(best_tau);
        let mut chosen_val = cmndf[chosen_tau];

        if self.voiced_valid && self.prev_tau >= tau_min as f32 && self.prev_tau <= tau_max as f32 {
            let lo = ((self.prev_tau * 0.88).floor() as usize).clamp(tau_min, tau_max);
            let hi = ((self.prev_tau * 1.12).ceil() as usize).clamp(tau_min, tau_max);
            let mut c_tau = lo;
            let mut c_val = f32::MAX;
            for (tau, &val) in cmndf.iter().enumerate().take(hi + 1).skip(lo) {
                if val < c_val {
                    c_val = val;
                    c_tau = tau;
                }
            }
            if c_val < 0.22 && (chosen_val >= 0.14 || c_val <= chosen_val * 1.45) {
                chosen_tau = c_tau;
                chosen_val = c_val;
            }
        }

        if first_tau.is_none() && chosen_val >= 0.26 {
            self.on_unvoiced(hop_s);
            return;
        }

        let tau_exact = if chosen_tau > 1 && chosen_tau < tau_max {
            let s0 = cmndf[chosen_tau - 1];
            let s1 = cmndf[chosen_tau];
            let s2 = cmndf[chosen_tau + 1];
            let denom = 2.0 * (s0 - 2.0 * s1 + s2);
            if denom.abs() > 1e-12 {
                let delta = ((s0 - s2) / denom).clamp(-0.5, 0.5);
                chosen_tau as f32 + delta
            } else {
                chosen_tau as f32
            }
        } else {
            chosen_tau as f32
        };

        let freq_hz = fs_det / tau_exact.max(1.0);
        if freq_hz < min_hz * 0.85 || freq_hz > max_hz * 1.15 {
            self.on_unvoiced(hop_s);
            return;
        }

        self.voiced_valid = true;
        self.unvoiced_s = 0.0;
        self.prev_tau = tau_exact;
        self.period_samples = (tau_exact * decim as f32).clamp(16.0, 1200.0);

        let midi = 69.0 + 12.0 * (freq_hz / self.detune_hz).log2();
        let pitch_vel_norm = if self.has_prev_midi {
            let vel = ((midi - self.prev_midi) / hop_s.max(1e-4)).abs();
            (vel / 35.0).clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.prev_midi = midi;
        self.has_prev_midi = true;

        let hyst = if self.classic_mode {
            0.12
        } else {
            0.12 + (self.flex_tune * 0.01) * 0.10
        };
        let target = nearest_scale_midi(midi, self.note_mask, self.prev_target_midi, hyst);
        if let Some(prev_t) = self.prev_target_midi
            && (prev_t - target).abs() < 0.1
        {
            self.note_hold_s += hop_s;
        } else {
            self.note_hold_s = 0.0;
            self.pitch_slow = midi;
        }
        self.prev_target_midi = Some(target);

        let slow_alpha = one_pole_coeff(0.12, 1.0 / hop_s.max(1e-4));
        self.pitch_slow += (midi - self.pitch_slow) * slow_alpha;
        let vib_st = (midi - self.pitch_slow).clamp(-1.5, 1.5);
        let hold_vib_ramp = ((self.note_hold_s - 0.10) / 0.12).clamp(0.0, 1.0);

        let pull_scale = if self.classic_mode {
            1.0
        } else {
            let dev = (midi - target).abs();
            let t = ((dev - 0.18) / (0.52 - 0.18)).clamp(0.0, 1.0);
            let ss = t * t * (3.0 - 2.0 * t);
            (1.0 - (self.flex_tune * 0.01) * (0.72 * ss + 0.28 * pitch_vel_norm)).clamp(0.10, 1.0)
        };

        self.detected_midi = midi;
        self.target_midi = target;
        self.input_cents = (midi - target) * 100.0;
        self.desired_corr_st = ((target - midi) * pull_scale
            + (self.natural_vibrato / 12.0) * vib_st * hold_vib_ramp)
            .clamp(-6.0, 6.0);
    }

    #[inline]
    fn on_unvoiced(&mut self, hop_s: f32) {
        self.unvoiced_s += hop_s;
        if self.unvoiced_s > 0.08 {
            self.voiced_valid = false;
            self.has_prev_midi = false;
            self.prev_target_midi = None;
            self.note_hold_s = 0.0;
            self.desired_corr_st *= 0.85;
            self.detected_midi = 0.0;
            self.target_midi = 0.0;
            self.input_cents *= 0.80;
        }
    }

    #[inline(always)]
    fn step_resampler(&mut self, sr: f32, ratio: f32) -> (f32, f32) {
        let t0 = if self.voiced_valid {
            self.period_samples
        } else {
            0.014 * sr
        };
        let mult = (160.0 / t0.max(16.0)).ceil().max(1.0);
        let jump = (mult * t0).clamp(140.0, 1200.0);
        let xf_len = (0.45 * jump).clamp(32.0, 420.0);

        let min_safe = 6.0;
        let max_safe = (DELAY_LEN - 16) as f32;
        let trigger_low = 10.0 + (ratio - 1.0).max(0.0) * (xf_len + 8.0);
        let trigger_high = (trigger_low + jump + 160.0).min(max_safe - 300.0);

        let act = self.res_active;
        let other = 1 - act;
        let delta = 1.0 - ratio;

        if !self.res_xf_active {
            let d_act = self.res_delay[act];
            if delta < -1e-6 && d_act <= trigger_low {
                self.res_delay[other] = (d_act + jump).clamp(min_safe, max_safe);
                self.res_xf_pos = 0.0;
                self.res_xf_len = xf_len;
                self.res_xf_active = true;
            } else if delta > 1e-6 && d_act >= trigger_high {
                self.res_delay[other] = (d_act - jump).clamp(min_safe, max_safe);
                self.res_xf_pos = 0.0;
                self.res_xf_len = xf_len;
                self.res_xf_active = true;
            }
        }

        let (wet_l, wet_r) = if self.res_xf_active {
            let u = (self.res_xf_pos / self.res_xf_len.max(1.0)).clamp(0.0, 1.0);
            let w_b = 0.5 - 0.5 * (PI * u).cos();
            let w_a = 1.0 - w_b;

            let da = self.res_delay[act];
            let db = self.res_delay[other];
            let la = read_cubic(&self.buf_l, self.write_pos, da);
            let ra = read_cubic(&self.buf_r, self.write_pos, da);
            let lb = read_cubic(&self.buf_l, self.write_pos, db);
            let rb = read_cubic(&self.buf_r, self.write_pos, db);

            self.res_xf_pos += 1.0;
            if self.res_xf_pos >= self.res_xf_len {
                self.res_active = other;
                self.res_xf_active = false;
            }
            (la * w_a + lb * w_b, ra * w_a + rb * w_b)
        } else {
            let da = self.res_delay[act];
            (
                read_cubic(&self.buf_l, self.write_pos, da),
                read_cubic(&self.buf_r, self.write_pos, da),
            )
        };

        self.res_delay[0] = (self.res_delay[0] + delta).clamp(3.0, (DELAY_LEN - 8) as f32);
        self.res_delay[1] = (self.res_delay[1] + delta).clamp(3.0, (DELAY_LEN - 8) as f32);

        (wet_l, wet_r)
    }

    #[inline(always)]
    fn step_psola(&mut self, ratio: f32) -> (f32, f32) {
        let t0 = self.period_samples.clamp(24.0, 1000.0);
        let t_out = (t0 / ratio.max(0.35)).clamp(24.0, 1400.0);
        let throat_rate = 100.0 / self.throat.clamp(50.0, 200.0);

        self.psola_phase += 1.0;
        if self.psola_phase >= t_out {
            self.psola_phase -= t_out;
            if let Some(slot) = self.grains.iter_mut().find(|g| !g.active) {
                let g_len = (2.0 * t0).max(1.35 * t_out).clamp(64.0, 2000.0);
                let min_peak = (0.5 * g_len + 0.5 * t0 + 16.0).max(1.5 * t0);
                let base_center = min_peak.clamp(48.0, 2200.0);
                let search_lo = (base_center - 0.5 * t0).max(16.0) as usize;
                let search_hi = (base_center + 0.5 * t0).min(2800.0) as usize;

                let mut peak_d = base_center;
                let mut best_amp = -1.0_f32;
                for d in search_lo..=search_hi {
                    let v = self.lp_buf[(self.write_pos + DELAY_LEN - d) & DELAY_MASK];
                    if v > best_amp {
                        best_amp = v;
                        peak_d = d as f32;
                    }
                }

                let start_raw = peak_d - 0.5 * g_len * (1.0 - throat_rate);
                let min_d = 8.0 + (throat_rate - 1.0).max(0.0) * g_len;
                let max_d = (DELAY_LEN as f32 - 16.0) - (1.0 - throat_rate).max(0.0) * g_len;
                let start_delay = start_raw.clamp(min_d, max_d.max(min_d));

                *slot = PsolaGrain {
                    active: true,
                    read_delay: start_delay,
                    pos: 0.0,
                    len: g_len,
                };
            }
        }

        let mut acc_l = 0.0_f32;
        let mut acc_r = 0.0_f32;
        let mut sum_w = 0.0_f32;
        for grain in &mut self.grains {
            if !grain.active {
                continue;
            }
            let u = (grain.pos / grain.len.max(1.0)).clamp(0.0, 1.0);
            let w = 0.5 - 0.5 * (TAU * u).cos();
            let d = grain.read_delay;
            acc_l += read_cubic(&self.buf_l, self.write_pos, d) * w;
            acc_r += read_cubic(&self.buf_r, self.write_pos, d) * w;
            sum_w += w;

            grain.read_delay =
                (grain.read_delay + 1.0 - throat_rate).clamp(3.0, (DELAY_LEN - 8) as f32);
            grain.pos += 1.0;
            if grain.pos >= grain.len {
                grain.active = false;
            }
        }

        if sum_w > 1e-4 {
            let norm = 1.0 / sum_w.max(0.35);
            (acc_l * norm, acc_r * norm)
        } else {
            (
                read_cubic(&self.buf_l, self.write_pos, 192.0),
                read_cubic(&self.buf_r, self.write_pos, 192.0),
            )
        }
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], sr: f32) {
        let n = left.len().min(right.len());
        if n == 0 {
            return;
        }
        self.ensure_sample_rate(sr);

        let hp_c = one_pole_coeff(1.0 / (TAU * 50.0), sr);
        let pm_c = one_pole_coeff(1.0 / (TAU * 600.0), sr);
        let tr_c = one_pole_coeff(0.008, sr);
        let blend_c = one_pole_coeff(0.010, sr);
        let mix_c = one_pole_coeff(0.008, sr);

        let tau_base = if self.classic_mode {
            if self.retune_speed_ms <= 0.5 {
                0.0010
            } else {
                (self.retune_speed_ms * 0.00075).max(0.0010)
            }
        } else if self.retune_speed_ms <= 0.5 {
            0.0015
        } else {
            self.retune_speed_ms * 0.001
        };

        let mut max_abs = 0.0_f32;
        for i in 0..n {
            let x_l = left[i];
            let x_r = right[i];
            max_abs = max_abs.max(x_l.abs()).max(x_r.abs());

            let mono = 0.5 * (x_l + x_r);
            self.hp_state += hp_c * (mono - self.hp_state);
            let hp = mono - self.hp_state;
            let det_s = self.det_lpf.process(hp);
            self.pm_lpf_state += pm_c * (hp - self.pm_lpf_state);

            self.buf_l[self.write_pos] = x_l;
            self.buf_r[self.write_pos] = x_r;
            self.lp_buf[self.write_pos] = self.pm_lpf_state;

            self.decim_phase += 1;
            if self.decim_phase >= self.decim_factor {
                self.decim_phase = 0;
                self.det_ring[self.det_write] = det_s;
                self.det_write = (self.det_write + 1) & DET_BUF_MASK;
                self.hop_counter += 1;
                if self.hop_counter >= HOP_DECIM {
                    self.hop_counter = 0;
                    self.run_yin_hop(sr);
                }
            }

            let hum_factor =
                (self.humanize * 0.01) * ((self.note_hold_s - 0.14) / 0.35).clamp(0.0, 1.0);
            let tau_eff = tau_base + hum_factor * 0.160;
            let corr_c = one_pole_coeff(tau_eff.max(0.001), sr);
            self.smoothed_corr_st += (self.desired_corr_st - self.smoothed_corr_st) * corr_c;
            self.transpose_smooth += (self.transpose - self.transpose_smooth) * tr_c;

            self.retune_tick = (self.retune_tick + 1) & 15;
            if self.retune_tick == 0 {
                let total_shift_st = self.smoothed_corr_st + self.transpose_smooth;
                self.pitch_ratio = 2.0_f32.powf(total_shift_st / 12.0).clamp(0.35, 2.85);
            }
            let ratio = self.pitch_ratio;

            let res_out = self.step_resampler(sr, ratio);
            let use_psola = self.formant_enabled && !self.classic_mode && self.voiced_valid;
            let target_blend = if use_psola { 1.0 } else { 0.0 };
            self.formant_blend += (target_blend - self.formant_blend) * blend_c;

            let psola_out = if self.formant_blend > 0.001 || use_psola {
                self.step_psola(ratio)
            } else {
                res_out
            };

            let wet_l = res_out.0 + (psola_out.0 - res_out.0) * self.formant_blend;
            let wet_r = res_out.1 + (psola_out.1 - res_out.1) * self.formant_blend;

            self.mix_smooth += (self.mix - self.mix_smooth) * mix_c;
            left[i] = x_l + (wet_l - x_l) * self.mix_smooth;
            right[i] = x_r + (wet_r - x_r) * self.mix_smooth;

            self.write_pos = (self.write_pos + 1) & DELAY_MASK;
        }

        self.correction_cents = self.smoothed_corr_st * 100.0;

        if max_abs > 1e-6 {
            self.tail_samples = DELAY_LEN as u32;
        } else {
            self.tail_samples = self.tail_samples.saturating_sub(n as u32);
        }

        self.hp_state = flush_denormal(self.hp_state);
        self.pm_lpf_state = flush_denormal(self.pm_lpf_state);
        self.det_lpf.flush();
        self.smoothed_corr_st = flush_denormal(self.smoothed_corr_st);
        self.transpose_smooth = flush_denormal(self.transpose_smooth);
        self.desired_corr_st = flush_denormal(self.desired_corr_st);
        self.correction_cents = flush_denormal(self.correction_cents);
        self.input_cents = flush_denormal(self.input_cents);
    }
}
