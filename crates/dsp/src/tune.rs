use core::f32::consts::{FRAC_1_SQRT_2, PI, TAU};

use crate::simd::flush_denormal;

const DELAY_LEN: usize = 8192;
const DELAY_MASK: usize = DELAY_LEN - 1;
const DET_BUF_LEN: usize = 1024;
const DET_BUF_MASK: usize = DET_BUF_LEN - 1;
const HOP_DECIM: usize = 128;
const MAX_TAU_DET: usize = 460;
const MAX_GRAINS: usize = 4;
/// Samples between pitch-ratio / period control points (linearly ramped in between).
const CTRL_PERIOD: u32 = 16;
/// Fraction of the measured epoch error corrected per grain (1.0 = snap, lower = smoother).
const EPOCH_LOCK: f32 = 0.75;
/// Largest change of a grain's read speed (input samples per output sample, relative to its
/// nominal rate) used to keep its pulse on its window centre when the pitch ratio changes under it.
const WARP_MAX: f32 = 0.2;
/// Unvoiced time after which grains stop shifting (two detector hops: rides out a single missed
/// hop, yet keeps consonants from being re-pitched for the whole note-memory holdover).
const TONAL_HOLD_S: f32 = 0.01;
/// Longest pitch period (samples) the shifters are sized for.
const MAX_PERIOD: f32 = 1200.0;
/// A closer scale note must stay closer for this long before a vibrato-sized excursion retargets.
const NOTE_SWITCH_HOLD_S: f32 = 0.03;
/// Margin (semitones) a closer scale note needs before its hold time starts counting.
const NOTE_SWITCH_MIN_ST: f32 = 0.12;
/// Margin (semitones) by which a closer scale note retargets immediately.
const NOTE_SWITCH_NOW_ST: f32 = 0.25;
/// Retune Speed (ms) per correction time constant: a step is 98% corrected after Retune Speed.
const RETUNE_MS_PER_TAU: f32 = 4.0;
/// Width (semitones at Flex-Tune 0) over which correction fades out past the Flex-Tune zone.
const FLEX_FADE_ST: f32 = 0.1;
/// Retune Speed (ms) that Humanize 100 adds on the sustained part of a held note.
const HUMANIZE_MAX_MS: f32 = 200.0;

/// Detector: a shorter lag is taken as the period when its CMNDF dip is within
/// `min(REL * deepest + ABS, MAX)` of the deepest dip.
/// Relative, because a harmonic's dip sits far above a near-zero deepest dip, while in noisy or
/// breathy voice the true period's dip is only somewhat shallower than its multiples'.
const DIP_SLACK_REL: f32 = 1.5;
const DIP_SLACK_ABS: f32 = 0.03;
const DIP_SLACK_MAX: f32 = 0.13;
/// The running period survives a deeper dip at a longer lag while its own is within this factor
/// of it (a reverb tail an octave up dips several times shallower than the new note).
const DIP_STAY_REL: f32 = 4.0;
/// A shorter lag replaces the running period only if its dip is within this of the running one's.
const OCTAVE_ESCAPE: f32 = 0.03;
/// CMNDF dip depth below which a hop is voiced: to start a note, and to stay on the running pitch.
const VOICED_ON: f32 = 0.30;
const VOICED_HOLD: f32 = 0.35;
/// Detector input RMS below which a hop is silence: an absolute floor (-66 dBFS, raw ungained mic
/// takes sit far below full scale) and a fraction of the recent peak level, which decays at
/// `LEVEL_DECAY_DB_S`, so a dying vowel tail is not tracked into the consonant that follows.
const SILENCE_RMS: f32 = 0.0005;
const SILENCE_REL: f32 = 0.01;
const LEVEL_DECAY_DB_S: f32 = 20.0;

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

/// One pitch-synchronous grain. `phase` counts output periods since the grain's synthesis mark;
/// the window is centred one period later (on the next mark) and spans `half_width` periods
/// either side, so at `half_width == 1` consecutive windows sum to exactly one.
#[derive(Copy, Clone, Debug, Default)]
struct PsolaGrain {
    active: bool,
    phase: f32,
    half_width: f32,
    read_delay: f32,
    /// Tonal grains re-aim `read_delay` every sample so the analysis centre is read exactly when
    /// the window peaks; unshifted pass-through keeps a fixed whole-sample tap.
    anchored: bool,
    /// Delay of the analysis centre now (grows one sample per sample).
    centre_delay: f32,
    /// Output period (samples) the grain was planned with.
    out_period: f32,
    /// Input samples read per output sample (1 = formants untouched).
    rate: f32,
    gain: f32,
}

/// Taps of the fractional-delay interpolator (Kaiser-windowed sinc). Complex error against an
/// ideal delay stays below -68 dB up to 12 kHz and -44 dB up to 16 kHz at 48 kHz; the 4-point
/// cubic it replaced is at -10 dB at 16 kHz (3 dB droop) and modulated high harmonics by grain.
const SINC_TAPS: usize = 12;
/// Kernel rows per sample of fractional delay; neighbouring rows are blended linearly.
const SINC_PHASES: usize = 64;
/// Kaiser shape. Lower flattens the top octave, higher cuts the images a sweeping fractional
/// delay (read rate != 1) makes of loud low harmonics: -70 dB at 5, -83 dB at 7 (cubic: -92 dB).
const SINC_BETA: f32 = 7.0;
type SincTable = [[f32; SINC_TAPS]; SINC_PHASES + 2];

fn bessel_i0(x: f32) -> f32 {
    let q = 0.25 * x * x;
    let (mut sum, mut term) = (1.0_f32, 1.0_f32);
    for k in 1..24 {
        term *= q / (k * k) as f32;
        sum += term;
    }
    sum
}

/// Kaiser-windowed sinc rows, one per fractional delay `p / SINC_PHASES`, each normalised to unit
/// DC gain. Integer delays give an exact unit impulse (a lossless tap).
fn build_sinc() -> SincTable {
    let half = (SINC_TAPS / 2) as f32;
    let norm = 1.0 / bessel_i0(SINC_BETA);
    let mut table = [[0.0_f32; SINC_TAPS]; SINC_PHASES + 2];
    for (p, row) in table.iter_mut().enumerate() {
        let frac = p as f32 / SINC_PHASES as f32;
        let mut sum = 0.0_f32;
        for (k, slot) in row.iter_mut().enumerate() {
            let x = k as f32 - half + frac;
            let sinc = if x == x.round() {
                if x == 0.0 { 1.0 } else { 0.0 }
            } else {
                (PI * x).sin() / (PI * x)
            };
            let r = x / half;
            *slot = sinc * bessel_i0(SINC_BETA * (1.0 - r * r).max(0.0).sqrt()) * norm;
            sum += *slot;
        }
        for slot in row.iter_mut() {
            *slot /= sum;
        }
    }
    table
}

/// Both channels read `delay` samples behind `write_pos` with one shared kernel row.
#[inline(always)]
fn read_sinc(
    table: &SincTable,
    buf_l: &[f32; DELAY_LEN],
    buf_r: &[f32; DELAY_LEN],
    write_pos: usize,
    delay: f32,
) -> (f32, f32) {
    let d = delay.clamp(
        (SINC_TAPS / 2) as f32,
        (DELAY_LEN - SINC_TAPS / 2 - 2) as f32,
    );
    let d_int = d as usize;
    let pos = (d - d_int as f32) * SINC_PHASES as f32;
    let p = pos as usize;
    let w = pos - p as f32;
    let (row0, row1) = (&table[p], &table[p + 1]);
    let base = write_pos + DELAY_LEN - d_int - SINC_TAPS / 2;
    let (mut l, mut r) = (0.0_f32, 0.0_f32);
    for k in 0..SINC_TAPS {
        let h = row0[k] + w * (row1[k] - row0[k]);
        let i = (base + k) & DELAY_MASK;
        l += h * buf_l[i];
        r += h * buf_r[i];
    }
    (l, r)
}

#[inline]
fn note_in_mask(note: f32, mask: u16) -> bool {
    (mask & (1 << (note.round() as i32).rem_euclid(12))) != 0
}

/// Nearest enabled scale note to `midi` (`mask` must not be empty).
#[inline]
fn nearest_scale_midi(midi: f32, mask: u16) -> f32 {
    let center = midi.round() as i32;
    let mut best_note = midi;
    let mut best_dist = f32::MAX;
    for m in (center - 12)..=(center + 12) {
        let dist = (midi - m as f32).abs();
        if dist < best_dist && note_in_mask(m as f32, mask) {
            best_dist = dist;
            best_note = m as f32;
        }
    }
    best_note
}

/// Real-time vocal pitch detector & pitch-synchronous grain shifter (Antares Auto-Tune Pro
/// style). Zero heap allocations after `new()`.
///
/// One grain engine serves both modes: Formant mode reads grains at the Throat rate so the
/// spectral envelope stays put, Classic mode reads them at the pitch ratio so formants move with
/// the pitch like a resampler.
///
/// Detection runs once per hop; everything that reaches the shifters is continuous: the detected
/// pitch is ramped per sample, the correction follows it with the Retune Speed time constant and
/// the output pitch is `detected + correction`, so at Retune Speed 0 it sits exactly on the scale
/// note regardless of detector lag.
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

    det_ring: [f32; DET_BUF_LEN],
    det_write: usize,
    level_peak: f32,
    hop_counter: usize,
    unvoiced_s: f32,

    voiced_valid: bool,
    prev_tau: f32,
    prev_target_midi: Option<f32>,
    switch_pending_s: f32,
    note_hold_s: f32,
    pitch_slow: f32,
    pitch_centre: f32,

    // Per-sample control path
    in_midi: f32,
    midi_inc: f32,
    target_note: f32,
    pull_scale: f32,
    pull_inc: f32,
    vib_term: f32,
    vib_inc: f32,
    ramp_left: u32,
    corr_coeff: f32,
    corr_st: f32,
    transpose_smooth: f32,
    ctrl_tick: u32,
    ratio: f32,
    ratio_inc: f32,
    inv_period: f32,
    inv_period_inc: f32,

    sinc: SincTable,
    buf_l: [f32; DELAY_LEN],
    buf_r: [f32; DELAY_LEN],
    mono_buf: [f32; DELAY_LEN],
    write_pos: usize,

    // Pitch-synchronous overlap-add shifter
    grains: [PsolaGrain; MAX_GRAINS],
    syn_phase: f32,
    ana_delay: f32,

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
            det_ring: [0.0; DET_BUF_LEN],
            det_write: 0,
            level_peak: 0.0,
            hop_counter: 0,
            unvoiced_s: 0.0,
            voiced_valid: false,
            prev_tau: 0.0,
            prev_target_midi: None,
            switch_pending_s: 0.0,
            note_hold_s: 0.0,
            pitch_slow: 69.0,
            pitch_centre: 69.0,
            in_midi: 57.0,
            midi_inc: 0.0,
            target_note: 57.0,
            pull_scale: 1.0,
            pull_inc: 0.0,
            vib_term: 0.0,
            vib_inc: 0.0,
            ramp_left: 0,
            corr_coeff: 1.0,
            corr_st: 0.0,
            transpose_smooth: 0.0,
            ctrl_tick: 0,
            ratio: 1.0,
            ratio_inc: 0.0,
            inv_period: 220.0 / sr,
            inv_period_inc: 0.0,
            sinc: build_sinc(),
            buf_l: [0.0; DELAY_LEN],
            buf_r: [0.0; DELAY_LEN],
            mono_buf: [0.0; DELAY_LEN],
            write_pos: 0,
            grains: [PsolaGrain::default(); MAX_GRAINS],
            syn_phase: 0.0,
            ana_delay: 0.0,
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
        self.det_ring.fill(0.0);
        self.det_write = 0;
        self.level_peak = 0.0;
        self.hop_counter = 0;
        self.unvoiced_s = 0.0;
        self.voiced_valid = false;
        self.prev_tau = 0.0;
        self.prev_target_midi = None;
        self.switch_pending_s = 0.0;
        self.note_hold_s = 0.0;
        self.pitch_slow = 69.0;
        self.pitch_centre = 69.0;
        self.in_midi = 57.0;
        self.midi_inc = 0.0;
        self.target_note = 57.0;
        self.pull_scale = 1.0;
        self.pull_inc = 0.0;
        self.vib_term = 0.0;
        self.vib_inc = 0.0;
        self.ramp_left = 0;
        self.corr_coeff = 1.0;
        self.corr_st = 0.0;
        self.transpose_smooth = 0.0;
        self.ctrl_tick = 0;
        self.ratio = 1.0;
        self.ratio_inc = 0.0;
        self.inv_period = 220.0 / sr;
        self.inv_period_inc = 0.0;
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.mono_buf.fill(0.0);
        self.write_pos = 0;
        self.grains = [PsolaGrain::default(); MAX_GRAINS];
        self.syn_phase = 0.0;
        self.ana_delay = 0.0;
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

    /// One-pole coefficient pulling the correction toward the scale note (1.0 = instant).
    /// Retune Speed is the time to (nearly) complete a correction, so the time constant is a
    /// quarter of it; Humanize lengthens it on the sustained part of held notes.
    #[inline]
    fn retune_coeff(&self, sr: f32) -> f32 {
        let base_ms = self.retune_speed_ms * if self.classic_mode { 0.75 } else { 1.0 };
        let hold = ((self.note_hold_s - 0.14) / 0.35).clamp(0.0, 1.0);
        let retune_ms = base_ms + self.humanize * 0.01 * hold * HUMANIZE_MAX_MS;
        let tau_s = retune_ms * 0.001 / RETUNE_MS_PER_TAU;
        if tau_s < 0.0001 {
            1.0
        } else {
            one_pole_coeff(tau_s, sr)
        }
    }

    /// Scale note to correct toward. A closer note wins at once when it is clearly closer (a new
    /// sung note); a marginal win must persist, so vibrato across a note boundary does not flip
    /// the target every cycle. With every note bypassed the nearest semitone is tracked (for the
    /// meters and note-hold timing) but not corrected toward.
    #[inline]
    fn select_target(&mut self, midi: f32, hop_s: f32) -> f32 {
        let mask = if self.note_mask == 0 {
            0x0FFF
        } else {
            self.note_mask
        };
        let best = nearest_scale_midi(midi, mask);
        let target = match self.prev_target_midi {
            Some(cur) if cur != best && note_in_mask(cur, mask) => {
                let margin = (midi - cur).abs() - (midi - best).abs();
                if margin > NOTE_SWITCH_MIN_ST {
                    self.switch_pending_s += hop_s;
                } else {
                    self.switch_pending_s = 0.0;
                }
                if margin >= NOTE_SWITCH_NOW_ST || self.switch_pending_s >= NOTE_SWITCH_HOLD_S {
                    best
                } else {
                    cur
                }
            }
            _ => best,
        };
        if self.prev_target_midi != Some(target) {
            self.switch_pending_s = 0.0;
        }
        target
    }

    /// Flex-Tune: share of the correction applied at `midi`. Correction only acts inside a zone
    /// around the target that shrinks as Flex-Tune rises (the whole span to the midpoint toward
    /// the neighbouring scale note at 0, nothing at 100); outside it the voice passes through.
    #[inline]
    fn flex_pull(&self, midi: f32, target: f32) -> f32 {
        let keep = 1.0 - self.flex_tune * 0.01;
        if keep >= 1.0 {
            return 1.0;
        }
        let up = midi >= target;
        let mut gap = 12.0;
        for step in 1..12 {
            let n = target + if up { step as f32 } else { -(step as f32) };
            if note_in_mask(n, self.note_mask) {
                gap = step as f32;
                break;
            }
        }
        let zone = 0.5 * gap * keep * keep;
        let fade = FLEX_FADE_ST * keep;
        if fade <= 1e-4 {
            return 0.0;
        }
        let t = ((zone + fade - (midi - target).abs()) / fade).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    }

    fn run_yin_hop(&mut self, sr: f32) {
        let decim = self.decim_factor.max(1);
        let fs_det = sr / decim as f32;
        let hop_len = (HOP_DECIM * decim) as u32;
        let hop_s = hop_len as f32 / sr;
        let (min_hz, max_hz) = self.input_type.freq_bounds();

        // Search the same 15% past the range top that the final range check accepts, or a note
        // at the edge has its dip cut off and reads as a multiple.
        let tau_min = ((fs_det / (max_hz * 1.15)).floor() as usize).max(16);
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
        self.level_peak =
            rms.max(self.level_peak * 10.0_f32.powf(-LEVEL_DECAY_DB_S * hop_s / 20.0));
        if rms < SILENCE_RMS.max(SILENCE_REL * self.level_peak) {
            self.on_unvoiced(hop_s);
            return;
        }

        let mut cmndf = [1.0_f32; MAX_TAU_DET + 2];
        let mut running_sum = 0.0_f32;
        for tau in 1..=tau_max + 1 {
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

        // Dips are judged at their parabola vertex: a period that falls between two lags (high
        // notes are 20-40 lags long) would otherwise look shallower than its own multiples.
        let dip = |t: usize| -> Option<(f32, f32)> {
            let (s0, s1, s2) = (cmndf[t - 1], cmndf[t], cmndf[t + 1]);
            if s1 >= s0 || s1 > s2 {
                return None;
            }
            let delta = (0.5 * (s0 - s2) / (s0 - 2.0 * s1 + s2)).clamp(-0.5, 0.5);
            Some((t as f32 + delta, s1 - 0.25 * (s0 - s2) * delta))
        };
        let mut deepest = f32::MAX;
        for t in tau_min..=tau_max {
            if let Some((_, v)) = dip(t) {
                deepest = deepest.min(v);
            }
        }
        // The period is the shortest lag whose dip is about as deep as the deepest one: multiples
        // of the period dip just as low, and at note onsets or in breathy voice no dip is near
        // zero, so an absolute threshold falls through to a multiple.
        let slack = (DIP_SLACK_REL * deepest + DIP_SLACK_ABS).min(DIP_SLACK_MAX);
        let mut pick = None;
        for t in tau_min..=tau_max {
            if let Some((tau, v)) = dip(t)
                && v <= deepest + slack
            {
                pick = Some((tau, v));
                break;
            }
        }
        let Some((mut tau_exact, mut dip_val)) = pick else {
            self.on_unvoiced(hop_s);
            return;
        };

        // Continuity: stay on the running period while its dip is still good. Without this a
        // vowel with a strong second harmonic flips an octave up whenever a pitch change smears
        // the true dip, and a noisy hop drops to a multiple. The only way off a running multiple
        // is a shorter pick that dips practically as deep (then the running one was an octave
        // error, typically picked from the half-filled window of a note onset).
        let mut continuous = false;
        if self.voiced_valid {
            let lo = ((self.prev_tau * 0.88).floor() as usize).max(tau_min);
            let hi = ((self.prev_tau * 1.12).ceil() as usize).min(tau_max);
            let mut near: Option<(f32, f32)> = None;
            for t in lo..=hi {
                if let Some((tau, v)) = dip(t)
                    && near.is_none_or(|(_, nv)| v < nv)
                {
                    near = Some((tau, v));
                }
            }
            if let Some((n_tau, n_val)) = near {
                let keep = if n_tau < tau_exact {
                    n_val <= (DIP_STAY_REL * deepest).min(deepest + 2.0 * DIP_SLACK_MAX)
                } else {
                    n_tau > tau_exact * 1.12 && dip_val > n_val + OCTAVE_ESCAPE
                };
                if keep {
                    tau_exact = n_tau;
                    dip_val = n_val;
                }
            }
            continuous = (tau_exact / self.prev_tau - 1.0).abs() <= 0.12;
        }

        if dip_val >= if continuous { VOICED_HOLD } else { VOICED_ON } {
            self.on_unvoiced(hop_s);
            return;
        }

        let freq_hz = fs_det / tau_exact.max(1.0);
        if freq_hz < min_hz * 0.85 || freq_hz > max_hz * 1.15 {
            self.on_unvoiced(hop_s);
            return;
        }

        let midi = 69.0 + 12.0 * (freq_hz / self.detune_hz).log2();
        let was_voiced = self.voiced_valid;
        self.voiced_valid = true;
        self.unvoiced_s = 0.0;
        self.prev_tau = tau_exact;

        let target = self.select_target(midi, hop_s);
        if let Some(prev_t) = self.prev_target_midi
            && (prev_t - target).abs() < 0.1
        {
            self.note_hold_s += hop_s;
        } else {
            self.note_hold_s = 0.0;
            self.pitch_slow = midi;
            self.pitch_centre = midi;
        }
        self.prev_target_midi = Some(target);

        // Vibrato is the pitch minus its centre (two 80 ms poles: 89% of a 5.5 Hz vibrato).
        let slow_alpha = one_pole_coeff(0.08, 1.0 / hop_s.max(1e-4));
        self.pitch_slow += (midi - self.pitch_slow) * slow_alpha;
        self.pitch_centre += (self.pitch_slow - self.pitch_centre) * slow_alpha;
        let vib_st = (midi - self.pitch_centre).clamp(-1.5, 1.5);
        let hold_vib_ramp = ((self.note_hold_s - 0.10) / 0.12).clamp(0.0, 1.0);

        let pull_scale = if self.classic_mode {
            1.0
        } else {
            self.flex_pull(midi, target)
        };
        // Natural Vibrato scales the sung vibrato depth (-12 removes it, +12 doubles it) before
        // correction, so it acts with every scale note bypassed and vanishes at Retune Speed 0.
        let vib_term = (self.natural_vibrato / 12.0) * vib_st * hold_vib_ramp;
        // Everything multiplied into the per-sample correction glides across the hop; a per-hop
        // step in any of them is an audible pitch staircase at fast Retune Speeds.
        if was_voiced {
            let k = 1.0 / hop_len as f32;
            self.midi_inc = (midi - self.in_midi) * k;
            self.pull_inc = (pull_scale - self.pull_scale) * k;
            self.vib_inc = (vib_term - self.vib_term) * k;
            self.ramp_left = hop_len;
        } else {
            self.in_midi = midi;
            self.pull_scale = pull_scale;
            self.vib_term = vib_term;
            self.ramp_left = 0;
        }
        self.target_note = target;
        self.corr_coeff = self.retune_coeff(sr);

        self.detected_midi = midi;
        self.target_midi = target;
        self.input_cents = (midi - target) * 100.0;
    }

    #[inline]
    fn on_unvoiced(&mut self, hop_s: f32) {
        self.unvoiced_s += hop_s;
        if self.unvoiced_s > 0.08 {
            self.voiced_valid = false;
            self.prev_target_midi = None;
            self.switch_pending_s = 0.0;
            self.note_hold_s = 0.0;
            self.detected_midi = 0.0;
            self.target_midi = 0.0;
            self.input_cents *= 0.80;
        }
    }

    /// Where the energy of the pitch period around `centre_delay` sits relative to it, in samples
    /// (positive = later): the phase of the period-rate component of the squared signal, scaled
    /// by how concentrated that energy is. Sub-sample smooth, unlike a peak pick.
    #[inline]
    fn epoch_offset(&self, centre_delay: f32, period: f32) -> f32 {
        let newest = (centre_delay - 0.5 * period).round().max(1.0);
        let w = TAU / period;
        let (rot_s, rot_c) = w.sin_cos();
        let (mut s, mut c) = (w * (newest - centre_delay)).sin_cos();
        let base = self.write_pos + DELAY_LEN - newest as usize;
        let mut re = 0.0_f32;
        let mut im = 0.0_f32;
        let mut total = 0.0_f32;
        for k in 0..period.round() as usize {
            let v = self.mono_buf[(base - k) & DELAY_MASK];
            let e = v * v;
            re += e * c;
            im += e * s;
            total += e;
            let c_next = c * rot_c - s * rot_s;
            s = s * rot_c + c * rot_s;
            c = c_next;
        }
        if total < 1e-12 {
            return 0.0;
        }
        let concentration = ((re * re + im * im).sqrt() / total * 5.0).min(1.0);
        -im.atan2(re) / w * concentration
    }

    /// Start a grain at a synthesis mark. Its analysis centre is the previous centre moved by
    /// whole input periods (so consecutive grains stay phase-coherent) to hold the delay, then
    /// eased toward the period's energy centre so output pitch never inherits period-estimate
    /// error and the window stays on the glottal pulse.
    #[inline]
    fn spawn_grain(&mut self, period: f32, inc: f32, shift: f32, rate: f32, tonal: bool) {
        let out_period = 1.0 / inc;
        // Cover at most one input period either side of the centre (two output periods when that
        // is shorter). The centre must not depend on the ratio or pitch changes would shift the
        // output pulses.
        let half_width = (shift / rate).clamp(0.35, 1.0);
        // Smallest centre delay that keeps a faster-than-realtime grain behind the write head.
        let d_min = (out_period * (half_width * (rate - 1.0) - 1.0)).max(0.0) + 8.0;
        let steps = ((self.ana_delay - d_min) / period - 0.5).round();
        let mut d = self.ana_delay - steps * period;
        if tonal {
            d -= EPOCH_LOCK * self.epoch_offset(d, period);
            if d < d_min {
                // Too close to the write head: fall back one period and re-lock there, since the
                // estimated period alone is not exact enough to stay on the pulse.
                d += period;
                d = (d - EPOCH_LOCK * self.epoch_offset(d, period)).max(d_min);
            }
        }
        self.ana_delay = d;

        let to_centre = (1.0 - self.syn_phase) * out_period;
        let mut read_delay = d + rate * to_centre;
        if !tonal {
            // Unshifted pass-through needs no sub-sample timing; a whole-sample tap is lossless.
            read_delay = read_delay.round();
        }
        if let Some(slot) = self.grains.iter_mut().find(|g| !g.active) {
            *slot = PsolaGrain {
                active: true,
                phase: self.syn_phase,
                half_width,
                read_delay,
                anchored: tonal,
                centre_delay: d,
                out_period,
                rate,
                // Keep loudness steady when the pulse rate or pulse length changes.
                gain: (rate / shift).sqrt(),
            };
        }
    }

    /// One output sample of the grain shifter. `resample` reads grains at the pitch ratio
    /// (Classic: formants follow the pitch); otherwise at `formant_rate` (Throat).
    #[inline(always)]
    fn step_shifter(&mut self, period: f32, formant_rate: f32, resample: bool) -> (f32, f32) {
        // Unvoiced input passes through as unity-rate grains (no pitch, no Throat): windows sum to
        // one at a fixed delay.
        let tonal = self.voiced_valid && self.unvoiced_s < TONAL_HOLD_S;
        let shift = if tonal { self.ratio } else { 1.0 };
        let inc = self.inv_period * shift;

        self.ana_delay += 1.0;
        self.syn_phase += inc;
        if self.syn_phase >= 1.0 {
            self.syn_phase -= 1.0;
            let rate = if !tonal {
                1.0
            } else if resample {
                shift
            } else {
                formant_rate
            };
            self.spawn_grain(period, inc, shift, rate, tonal);
        }

        let mut acc_l = 0.0_f32;
        let mut acc_r = 0.0_f32;
        for grain in &mut self.grains {
            if !grain.active {
                continue;
            }
            let x = ((grain.phase - 1.0) / grain.half_width).abs();
            if x < 1.0 {
                let t = 1.0 - x;
                let w = t * t * (3.0 - 2.0 * t) * grain.gain;
                let (l, r) = read_sinc(
                    &self.sinc,
                    &self.buf_l,
                    &self.buf_r,
                    self.write_pos,
                    grain.read_delay,
                );
                acc_l += l * w;
                acc_r += r * w;
            }
            grain.phase += inc;
            if grain.anchored {
                // The window peaks when `phase` reaches 1, which moves if the pitch ratio changed
                // since the grain was planned; steer the read position so the pulse still arrives
                // then, at a bounded speed so a large step cannot chirp the grain.
                grain.centre_delay += 1.0;
                let want = grain.centre_delay + grain.rate * (1.0 - grain.phase) * grain.out_period;
                let free = grain.read_delay + 1.0 - grain.rate;
                grain.read_delay = free + (want - free).clamp(-WARP_MAX, WARP_MAX);
            } else {
                grain.read_delay += 1.0 - grain.rate;
            }
            if grain.phase >= 1.0 + grain.half_width {
                grain.active = false;
            }
        }
        (acc_l, acc_r)
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], sr: f32) {
        let n = left.len().min(right.len());
        if n == 0 {
            return;
        }
        self.ensure_sample_rate(sr);

        let hp_c = one_pole_coeff(1.0 / (TAU * 50.0), sr);
        let tr_c = one_pole_coeff(0.008, sr);
        let mix_c = one_pole_coeff(0.008, sr);
        let release_c = one_pole_coeff(0.030, sr);
        self.corr_coeff = self.retune_coeff(sr);
        let formant_rate = 100.0 / self.throat;
        let resample = self.classic_mode || !self.formant_enabled;
        let ctrl_k = 1.0 / CTRL_PERIOD as f32;

        let mut max_abs = 0.0_f32;
        for i in 0..n {
            let x_l = left[i];
            let x_r = right[i];
            max_abs = max_abs.max(x_l.abs()).max(x_r.abs());

            let mono = 0.5 * (x_l + x_r);
            self.hp_state += hp_c * (mono - self.hp_state);
            let hp = mono - self.hp_state;
            let det_s = self.det_lpf.process(hp);

            self.buf_l[self.write_pos] = x_l;
            self.buf_r[self.write_pos] = x_r;
            self.mono_buf[self.write_pos] = hp;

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

            if self.ramp_left > 0 {
                self.ramp_left -= 1;
                self.in_midi += self.midi_inc;
                self.pull_scale += self.pull_inc;
                self.vib_term += self.vib_inc;
            }
            if self.voiced_valid {
                let desired = if self.note_mask == 0 {
                    0.0
                } else {
                    ((self.target_note - self.in_midi - self.vib_term) * self.pull_scale)
                        .clamp(-6.0, 6.0)
                };
                self.corr_st += (desired - self.corr_st) * self.corr_coeff;
            } else {
                self.corr_st -= self.corr_st * release_c;
            }
            self.transpose_smooth += (self.transpose - self.transpose_smooth) * tr_c;

            if self.ctrl_tick == 0 {
                let ratio = ((self.corr_st + self.vib_term + self.transpose_smooth) * (1.0 / 12.0))
                    .exp2()
                    .clamp(0.35, 2.85);
                let inv_period = (self.detune_hz * ((self.in_midi - 69.0) * (1.0 / 12.0)).exp2()
                    / sr)
                    .clamp(1.0 / MAX_PERIOD, 1.0 / 16.0);
                self.ratio_inc = (ratio - self.ratio) * ctrl_k;
                self.inv_period_inc = (inv_period - self.inv_period) * ctrl_k;
            }
            self.ctrl_tick = (self.ctrl_tick + 1) % CTRL_PERIOD;
            self.ratio += self.ratio_inc;
            self.inv_period += self.inv_period_inc;
            let period = 1.0 / self.inv_period;

            let (wet_l, wet_r) = self.step_shifter(period, formant_rate, resample);

            self.mix_smooth += (self.mix - self.mix_smooth) * mix_c;
            left[i] = x_l + (wet_l - x_l) * self.mix_smooth;
            right[i] = x_r + (wet_r - x_r) * self.mix_smooth;

            self.write_pos = (self.write_pos + 1) & DELAY_MASK;
        }

        self.correction_cents = self.corr_st * 100.0;

        if max_abs > 1e-6 {
            self.tail_samples = DELAY_LEN as u32;
        } else {
            self.tail_samples = self.tail_samples.saturating_sub(n as u32);
        }

        self.hp_state = flush_denormal(self.hp_state);
        self.det_lpf.flush();
        self.corr_st = flush_denormal(self.corr_st);
        self.transpose_smooth = flush_denormal(self.transpose_smooth);
        self.correction_cents = flush_denormal(self.correction_cents);
        self.input_cents = flush_denormal(self.input_cents);
    }
}
