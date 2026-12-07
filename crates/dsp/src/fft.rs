use core::f32::consts::TAU;

pub const FFT_SIZE: usize = 2048;
pub const SPECTRUM_BINS: usize = 128;
pub const SPECTRUM_MIN_HZ: f32 = 20.0;
pub const SPECTRUM_MAX_HZ: f32 = 20_000.0;
pub const SPECTRUM_FLOOR_DB: f32 = -96.0;

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub enum AnalyzerTarget {
    #[default]
    None,
    Track(usize),
    Master,
}

/// Zero-alloc real-time 2048-point radix-2 FFT pre/post spectrum analyzer.
pub struct SpectrumAnalyzer {
    sample_rate: f32,
    target: AnalyzerTarget,
    pre_ring: [f32; FFT_SIZE],
    pre_write: usize,
    post_ring: [f32; FFT_SIZE],
    post_write: usize,
    window: [f32; FFT_SIZE],
    twiddle_re: [f32; FFT_SIZE / 2],
    twiddle_im: [f32; FFT_SIZE / 2],
    bit_rev: [u16; FFT_SIZE],
    work_re: [f32; FFT_SIZE],
    work_im: [f32; FFT_SIZE],
    pub pre_db: [f32; SPECTRUM_BINS],
    pub post_db: [f32; SPECTRUM_BINS],
    block_counter: u32,
}

impl SpectrumAnalyzer {
    pub fn new(sample_rate: f32) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 {
            sample_rate
        } else {
            48_000.0
        };

        let mut window = [0.0_f32; FFT_SIZE];
        for (i, w) in window.iter_mut().enumerate() {
            *w = 0.5 * (1.0 - (TAU * (i as f32) / (FFT_SIZE as f32)).cos());
        }

        let mut twiddle_re = [0.0_f32; FFT_SIZE / 2];
        let mut twiddle_im = [0.0_f32; FFT_SIZE / 2];
        for k in 0..(FFT_SIZE / 2) {
            let angle = -TAU * (k as f32) / (FFT_SIZE as f32);
            twiddle_re[k] = angle.cos();
            twiddle_im[k] = angle.sin();
        }

        let bits = FFT_SIZE.trailing_zeros();
        let mut bit_rev = [0_u16; FFT_SIZE];
        for (i, slot) in bit_rev.iter_mut().enumerate() {
            *slot = ((i as u32).reverse_bits() >> (32 - bits)) as u16;
        }

        Self {
            sample_rate: sr,
            target: AnalyzerTarget::None,
            pre_ring: [0.0; FFT_SIZE],
            pre_write: 0,
            post_ring: [0.0; FFT_SIZE],
            post_write: 0,
            window,
            twiddle_re,
            twiddle_im,
            bit_rev,
            work_re: [0.0; FFT_SIZE],
            work_im: [0.0; FFT_SIZE],
            pre_db: [SPECTRUM_FLOOR_DB; SPECTRUM_BINS],
            post_db: [SPECTRUM_FLOOR_DB; SPECTRUM_BINS],
            block_counter: 0,
        }
    }

    #[inline]
    pub fn target(&self) -> AnalyzerTarget {
        self.target
    }

    pub fn set_target(&mut self, target: AnalyzerTarget) {
        if self.target != target {
            self.target = target;
            self.pre_ring.fill(0.0);
            self.post_ring.fill(0.0);
            self.pre_write = 0;
            self.post_write = 0;
            self.pre_db.fill(SPECTRUM_FLOOR_DB);
            self.post_db.fill(SPECTRUM_FLOOR_DB);
            self.block_counter = 0;
        }
    }

    #[inline]
    pub fn push_pre(&mut self, l: &[f32], r: &[f32]) {
        let mut idx = self.pre_write;
        for (&ls, &rs) in l.iter().zip(r.iter()) {
            self.pre_ring[idx] = 0.5 * (ls + rs);
            idx = (idx + 1) & (FFT_SIZE - 1);
        }
        self.pre_write = idx;
    }

    #[inline]
    pub fn push_post(&mut self, l: &[f32], r: &[f32]) {
        let mut idx = self.post_write;
        for (&ls, &rs) in l.iter().zip(r.iter()) {
            self.post_ring[idx] = 0.5 * (ls + rs);
            idx = (idx + 1) & (FFT_SIZE - 1);
        }
        self.post_write = idx;
    }

    pub fn decay_silent(&mut self) {
        for v in &mut self.pre_db {
            *v = (*v - 0.45).max(SPECTRUM_FLOOR_DB);
        }
        for v in &mut self.post_db {
            *v = (*v - 0.45).max(SPECTRUM_FLOOR_DB);
        }
    }

    /// Compute one alternating Pre/Post FFT frame every 2 blocks (~93 Hz update per trace).
    pub fn tick(&mut self) {
        if self.target == AnalyzerTarget::None {
            return;
        }
        let phase = self.block_counter & 3;
        self.block_counter = self.block_counter.wrapping_add(1);
        if phase == 0 {
            self.compute_trace(true);
        } else if phase == 2 {
            self.compute_trace(false);
        }
    }

    fn compute_trace(&mut self, is_pre: bool) {
        let (ring, write_pos) = if is_pre {
            (&self.pre_ring, self.pre_write)
        } else {
            (&self.post_ring, self.post_write)
        };

        for i in 0..FFT_SIZE {
            let src_idx = (write_pos + i) & (FFT_SIZE - 1);
            let rev = self.bit_rev[i] as usize;
            self.work_re[rev] = ring[src_idx] * self.window[i];
            self.work_im[rev] = 0.0;
        }

        self.run_fft_inplace();

        let sr = self.sample_rate;
        let nyquist_bin = (FFT_SIZE / 2 - 1) as f32;
        let ratio = SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ;
        let inv_bins = 1.0 / (SPECTRUM_BINS as f32);
        let fft_scale = 4.0 / (FFT_SIZE as f32);

        let out_db = if is_pre {
            &mut self.pre_db
        } else {
            &mut self.post_db
        };
        let work_re = &self.work_re;
        let work_im = &self.work_im;

        for (b, slot) in out_db.iter_mut().enumerate() {
            let f_lo = SPECTRUM_MIN_HZ * ratio.powf((b as f32) * inv_bins);
            let f_hi = SPECTRUM_MIN_HZ * ratio.powf(((b + 1) as f32) * inv_bins);
            let f_mid = SPECTRUM_MIN_HZ * ratio.powf(((b as f32) + 0.5) * inv_bins);

            let k_lo = (f_lo * (FFT_SIZE as f32) / sr).clamp(1.0, nyquist_bin);
            let k_hi = (f_hi * (FFT_SIZE as f32) / sr).clamp(k_lo, nyquist_bin);
            let k_mid = (f_mid * (FFT_SIZE as f32) / sr).clamp(1.0, nyquist_bin);

            let mag = if k_hi - k_lo < 1.0 {
                let i0 = (k_mid.floor() as usize).min(FFT_SIZE / 2 - 1);
                let i1 = (i0 + 1).min(FFT_SIZE / 2 - 1);
                let frac = k_mid - (i0 as f32);
                let m0 = Self::bin_mag(work_re, work_im, i0);
                let m1 = Self::bin_mag(work_re, work_im, i1);
                m0 + (m1 - m0) * frac
            } else {
                let i0 = (k_lo.floor() as usize).clamp(1, FFT_SIZE / 2 - 1);
                let i1 = (k_hi.ceil() as usize).clamp(i0, FFT_SIZE / 2 - 1);
                let mut peak = 0.0_f32;
                for k in i0..=i1 {
                    let m = Self::bin_mag(work_re, work_im, k);
                    if m > peak {
                        peak = m;
                    }
                }
                peak
            };

            let amp = mag * fft_scale;
            let raw_db = if amp > 1.0e-6 {
                20.0 * amp.log10()
            } else {
                SPECTRUM_FLOOR_DB
            };
            // FabFilter Pro-Q 3 style +3 dB/oct visual tilt centered around 1 kHz
            let tilt = 3.0 * (f_mid / 1000.0).log2();
            let target_db = (raw_db + tilt).clamp(SPECTRUM_FLOOR_DB, 12.0);
            let alpha = if target_db > *slot { 0.65 } else { 0.14 };
            *slot += (target_db - *slot) * alpha;
        }
    }

    #[inline(always)]
    fn bin_mag(work_re: &[f32; FFT_SIZE], work_im: &[f32; FFT_SIZE], k: usize) -> f32 {
        let re = work_re[k];
        let im = work_im[k];
        (re * re + im * im).sqrt()
    }

    fn run_fft_inplace(&mut self) {
        let mut size = 2;
        while size <= FFT_SIZE {
            let half = size >> 1;
            let step = FFT_SIZE / size;
            let mut start = 0;
            while start < FFT_SIZE {
                let mut tw_idx = 0;
                for j in 0..half {
                    let wr = self.twiddle_re[tw_idx];
                    let wi = self.twiddle_im[tw_idx];
                    let even = start + j;
                    let odd = even + half;
                    let ore = self.work_re[odd];
                    let oim = self.work_im[odd];
                    let tr = wr * ore - wi * oim;
                    let ti = wr * oim + wi * ore;
                    let ere = self.work_re[even];
                    let eim = self.work_im[even];
                    self.work_re[even] = ere + tr;
                    self.work_im[even] = eim + ti;
                    self.work_re[odd] = ere - tr;
                    self.work_im[odd] = eim - ti;
                    tw_idx += step;
                }
                start += size;
            }
            size <<= 1;
        }
    }
}
