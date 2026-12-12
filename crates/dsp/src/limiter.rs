use core::f32::consts::PI;

use crate::simd::flush_denormal;
use crate::types::Db;

const MAX_LOOKAHEAD: usize = 128;
const LUFS_BLOCKS: usize = 30; // 30 x 100 ms = 3.0 s short-term; last 4 = 400 ms momentary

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
    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = flush_denormal(self.b1 * x - self.a1 * y + self.z2);
        self.z2 = flush_denormal(self.b2 * x - self.a2 * y);
        y
    }

    /// ITU-R BS.1770-4 Stage 1: +4 dB high-shelf head-effect pre-filter.
    fn k_weight_shelf(sr: f32) -> Self {
        let f0 = 1_681.974_5_f64;
        let g_db = 3.999_843_8_f64;
        let q = 0.707_175_24_f64;
        let k = (PI as f64 * f0 / (sr as f64)).tan();
        let vh = 10.0_f64.powf(g_db / 20.0);
        let vb = vh.powf(0.499_666_77);
        let a0 = 1.0 + k / q + k * k;
        let b0 = (vh + vb * k / q + k * k) / a0;
        let b1 = 2.0 * (k * k - vh) / a0;
        let b2 = (vh - vb * k / q + k * k) / a0;
        let a1 = 2.0 * (k * k - 1.0) / a0;
        let a2 = (1.0 - k / q + k * k) / a0;
        Self {
            b0: b0 as f32,
            b1: b1 as f32,
            b2: b2 as f32,
            a1: a1 as f32,
            a2: a2 as f32,
            z1: 0.0,
            z2: 0.0,
        }
    }

    /// ITU-R BS.1770-4 Stage 2: RLB 2nd-order high-pass filter (~38 Hz).
    fn k_weight_hp(sr: f32) -> Self {
        let f0 = 38.135_47_f64;
        let q = 0.500_327_04_f64;
        let k = (PI as f64 * f0 / (sr as f64)).tan();
        let a0 = 1.0 + k / q + k * k;
        let b0 = 1.0 / a0;
        let b1 = -2.0 / a0;
        let b2 = 1.0 / a0;
        let a1 = 2.0 * (k * k - 1.0) / a0;
        let a2 = (1.0 - k / q + k * k) / a0;
        Self {
            b0: b0 as f32,
            b1: b1 as f32,
            b2: b2 as f32,
            a1: a1 as f32,
            a2: a2 as f32,
            z1: 0.0,
            z2: 0.0,
        }
    }
}

/// 4-point Catmull-Rom cubic interpolation at fractional phase `t in (0, 1)`.
#[inline]
fn catmull_rom(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
    let a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let a2 = -0.5 * y0 + 0.5 * y2;
    let a3 = y1;
    ((a0 * t + a1) * t + a2) * t + a3
}

/// Estimate 4x oversampled true peak between y1 and y2 using 4-point cubic interpolation.
#[inline]
fn true_peak_4x(y0: f32, y1: f32, y2: f32, y3: f32) -> f32 {
    let p0 = y1.abs().max(y2.abs());
    let p1 = catmull_rom(y0, y1, y2, y3, 0.25).abs();
    let p2 = catmull_rom(y0, y1, y2, y3, 0.50).abs();
    let p3 = catmull_rom(y0, y1, y2, y3, 0.75).abs();
    p0.max(p1).max(p2).max(p3)
}

/// Zero-allocation lookahead True-Peak Brickwall Limiter with ITU-R BS.1770 LUFS metering.
#[derive(Clone, Debug)]
pub struct TruePeakLimiter {
    pub enabled: bool,
    pub gain_db: f32,
    pub ceiling_db: f32,
    pub release_ms: f32,
    pub auto_release: bool,

    sample_rate: f32,
    lookahead: usize,
    delay_l: [f32; MAX_LOOKAHEAD],
    delay_r: [f32; MAX_LOOKAHEAD],
    gain_ring: [f32; MAX_LOOKAHEAD],
    write_pos: usize,

    // 4-sample histories for 4x intersample true-peak detection (pre and post)
    in_hist_l: [f32; 4],
    in_hist_r: [f32; 4],
    out_hist_l: [f32; 4],
    out_hist_r: [f32; 4],

    // Smoothed parameters & gain envelope
    gain_smooth: f32,
    ceiling_smooth: f32,
    env_gain: f32,
    slow_env_gain: f32,

    // ITU-R BS.1770 K-weighting filters and 100ms sliding energy ring
    kw_shelf_l: Biquad,
    kw_hp_l: Biquad,
    kw_shelf_r: Biquad,
    kw_hp_r: Biquad,
    lufs_block_len: usize,
    lufs_accum: f32,
    lufs_count: usize,
    lufs_ring: [f32; LUFS_BLOCKS],
    lufs_ring_idx: usize,
    lufs_blocks_filled: usize,

    // Telemetry (read by UI at 60-120 FPS)
    pub gr_db: f32,
    pub out_tp_db: f32,
    pub lufs_momentary: f32,
    pub lufs_short_term: f32,
}

impl TruePeakLimiter {
    pub fn new(sample_rate: f32) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 {
            sample_rate
        } else {
            48_000.0
        };
        let lookahead = ((sr * 0.0015).round() as usize).clamp(16, MAX_LOOKAHEAD - 1);
        let lufs_block_len = ((sr * 0.1).round() as usize).max(1);
        Self {
            enabled: false,
            gain_db: 0.0,
            ceiling_db: -1.0,
            release_ms: 80.0,
            auto_release: true,
            sample_rate: sr,
            lookahead,
            delay_l: [0.0; MAX_LOOKAHEAD],
            delay_r: [0.0; MAX_LOOKAHEAD],
            gain_ring: [1.0; MAX_LOOKAHEAD],
            write_pos: 0,
            in_hist_l: [0.0; 4],
            in_hist_r: [0.0; 4],
            out_hist_l: [0.0; 4],
            out_hist_r: [0.0; 4],
            gain_smooth: 1.0,
            ceiling_smooth: Db(-1.0).to_linear().0,
            env_gain: 1.0,
            slow_env_gain: 1.0,
            kw_shelf_l: Biquad::k_weight_shelf(sr),
            kw_hp_l: Biquad::k_weight_hp(sr),
            kw_shelf_r: Biquad::k_weight_shelf(sr),
            kw_hp_r: Biquad::k_weight_hp(sr),
            lufs_block_len,
            lufs_accum: 0.0,
            lufs_count: 0,
            lufs_ring: [0.0; LUFS_BLOCKS],
            lufs_ring_idx: 0,
            lufs_blocks_filled: 0,
            gr_db: 0.0,
            out_tp_db: -60.0,
            lufs_momentary: -60.0,
            lufs_short_term: -60.0,
        }
    }

    pub fn set_params(
        &mut self,
        enabled: bool,
        gain_db: f32,
        ceiling_db: f32,
        release_ms: f32,
        auto_release: bool,
    ) {
        self.enabled = enabled;
        if gain_db.is_finite() {
            self.gain_db = gain_db.clamp(0.0, 24.0);
        }
        if ceiling_db.is_finite() {
            self.ceiling_db = ceiling_db.clamp(-12.0, 0.0);
        }
        if release_ms.is_finite() {
            self.release_ms = release_ms.clamp(5.0, 500.0);
        }
        self.auto_release = auto_release;
    }

    #[inline]
    pub fn is_processing(&self) -> bool {
        self.enabled
    }

    #[inline]
    pub fn has_tail(&self) -> bool {
        self.env_gain < 0.9995 || self.out_tp_db > -59.0
    }

    #[inline]
    pub fn decay_meters(&mut self) {
        self.gr_db = flush_denormal(self.gr_db * 0.85);
        self.out_tp_db = (self.out_tp_db - 0.6).max(-60.0);
        self.lufs_momentary = (self.lufs_momentary - 0.4).max(-60.0);
        self.lufs_short_term = (self.lufs_short_term - 0.2).max(-60.0);
    }

    fn ensure_sample_rate(&mut self, sr: f32) {
        if (sr - self.sample_rate).abs() > 1.0 && sr.is_finite() && sr > 0.0 {
            self.sample_rate = sr;
            self.lookahead = ((sr * 0.0015).round() as usize).clamp(16, MAX_LOOKAHEAD - 1);
            self.lufs_block_len = ((sr * 0.1).round() as usize).max(1);
            self.kw_shelf_l = Biquad::k_weight_shelf(sr);
            self.kw_hp_l = Biquad::k_weight_hp(sr);
            self.kw_shelf_r = Biquad::k_weight_shelf(sr);
            self.kw_hp_r = Biquad::k_weight_hp(sr);
        }
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], sample_rate: f32) {
        if !self.enabled {
            self.decay_meters();
            return;
        }
        self.ensure_sample_rate(sample_rate);
        let n = left.len().min(right.len());
        if n == 0 {
            return;
        }

        let target_gain = Db(self.gain_db).to_linear().0;
        let target_ceil = Db(self.ceiling_db).to_linear().0.max(0.05);
        let param_coeff = 1.0 - (-1.0 / (0.005 * self.sample_rate)).exp();

        let att_coeff = 1.0 - (-3.0 / (self.lookahead as f32)).exp();
        let rel_fast_sec = (self.release_ms * 0.001).max(0.005);
        let rel_fast_coeff = 1.0 - (-1.0 / (rel_fast_sec * self.sample_rate)).exp();
        let rel_slow_sec = (rel_fast_sec * 4.5).clamp(0.12, 1.5);
        let rel_slow_coeff = 1.0 - (-1.0 / (rel_slow_sec * self.sample_rate)).exp();

        let mut block_min_gain = 1.0_f32;
        let mut block_out_tp = 0.0_f32;

        for i in 0..n {
            self.gain_smooth += (target_gain - self.gain_smooth) * param_coeff;
            self.ceiling_smooth += (target_ceil - self.ceiling_smooth) * param_coeff;
            let ceil = self.ceiling_smooth;

            let xl = left[i] * self.gain_smooth;
            let xr = right[i] * self.gain_smooth;

            // Update 4-sample input history & compute 4x true-peak estimate
            self.in_hist_l[0] = self.in_hist_l[1];
            self.in_hist_l[1] = self.in_hist_l[2];
            self.in_hist_l[2] = self.in_hist_l[3];
            self.in_hist_l[3] = xl;

            self.in_hist_r[0] = self.in_hist_r[1];
            self.in_hist_r[1] = self.in_hist_r[2];
            self.in_hist_r[2] = self.in_hist_r[3];
            self.in_hist_r[3] = xr;

            let tp_l = true_peak_4x(
                self.in_hist_l[0],
                self.in_hist_l[1],
                self.in_hist_l[2],
                self.in_hist_l[3],
            );
            let tp_r = true_peak_4x(
                self.in_hist_r[0],
                self.in_hist_r[1],
                self.in_hist_r[2],
                self.in_hist_r[3],
            );
            let tp = tp_l.max(tp_r);
            let req_gain = if tp > ceil { ceil / tp } else { 1.0 };

            // Read delayed sample from lookahead buffer
            let read_pos = (self.write_pos + MAX_LOOKAHEAD - self.lookahead) & (MAX_LOOKAHEAD - 1);
            let dl = self.delay_l[read_pos];
            let dr = self.delay_r[read_pos];

            // Store current sample & required gain in ring
            self.delay_l[self.write_pos] = xl;
            self.delay_r[self.write_pos] = xr;
            self.gain_ring[self.write_pos] = req_gain;
            self.write_pos = (self.write_pos + 1) & (MAX_LOOKAHEAD - 1);

            // Find minimum required gain across the lookahead window
            let mut min_g = 1.0_f32;
            let mut idx = read_pos;
            for _ in 0..self.lookahead {
                let g = self.gain_ring[idx];
                if g < min_g {
                    min_g = g;
                }
                idx = (idx + 1) & (MAX_LOOKAHEAD - 1);
            }

            // Smooth attack & dual-stage release
            if min_g < self.env_gain {
                self.env_gain += (min_g - self.env_gain) * att_coeff;
            } else if self.auto_release {
                // Blend fast recovery on short transients with slow floor on sustained limiting
                let target_rel = self.slow_env_gain.min(min_g);
                self.env_gain += (target_rel - self.env_gain) * rel_fast_coeff;
            } else {
                self.env_gain += (min_g - self.env_gain) * rel_fast_coeff;
            }
            if min_g < self.slow_env_gain {
                self.slow_env_gain += (min_g - self.slow_env_gain) * (att_coeff * 0.25);
            } else {
                self.slow_env_gain += (min_g - self.slow_env_gain) * rel_slow_coeff;
            }

            // Apply brickwall gain + transparent safety ceiling clamp
            let g = self.env_gain.min(req_gain.max(min_g)).clamp(0.0, 1.0);
            if g < block_min_gain {
                block_min_gain = g;
            }

            let yl = (dl * g).clamp(-ceil, ceil);
            let yr = (dr * g).clamp(-ceil, ceil);
            left[i] = yl;
            right[i] = yr;

            // Post-limiter 4x True Peak metering
            self.out_hist_l[0] = self.out_hist_l[1];
            self.out_hist_l[1] = self.out_hist_l[2];
            self.out_hist_l[2] = self.out_hist_l[3];
            self.out_hist_l[3] = yl;

            self.out_hist_r[0] = self.out_hist_r[1];
            self.out_hist_r[1] = self.out_hist_r[2];
            self.out_hist_r[2] = self.out_hist_r[3];
            self.out_hist_r[3] = yr;

            let out_tp = true_peak_4x(
                self.out_hist_l[0],
                self.out_hist_l[1],
                self.out_hist_l[2],
                self.out_hist_l[3],
            )
            .max(true_peak_4x(
                self.out_hist_r[0],
                self.out_hist_r[1],
                self.out_hist_r[2],
                self.out_hist_r[3],
            ));
            if out_tp > block_out_tp {
                block_out_tp = out_tp;
            }

            // ITU-R BS.1770 K-weighted LUFS accumulation (100 ms blocks)
            let kl = self.kw_hp_l.process(self.kw_shelf_l.process(yl));
            let kr = self.kw_hp_r.process(self.kw_shelf_r.process(yr));
            self.lufs_accum += kl * kl + kr * kr;
            self.lufs_count += 1;
            if self.lufs_count >= self.lufs_block_len {
                let mean_sq = self.lufs_accum / (self.lufs_block_len as f32);
                self.lufs_ring[self.lufs_ring_idx] = mean_sq;
                self.lufs_ring_idx = (self.lufs_ring_idx + 1) % LUFS_BLOCKS;
                if self.lufs_blocks_filled < LUFS_BLOCKS {
                    self.lufs_blocks_filled += 1;
                }
                self.lufs_accum = 0.0;
                self.lufs_count = 0;

                // Momentary LUFS (last 4 x 100 ms = 400 ms)
                let m_count = self.lufs_blocks_filled.min(4);
                let mut m_sum = 0.0_f32;
                for k in 0..m_count {
                    let idx = (self.lufs_ring_idx + LUFS_BLOCKS - 1 - k) % LUFS_BLOCKS;
                    m_sum += self.lufs_ring[idx];
                }
                let m_mean = m_sum / (m_count as f32);
                self.lufs_momentary = if m_mean > 1e-10 {
                    (-0.691 + 10.0 * m_mean.log10()).clamp(-60.0, 6.0)
                } else {
                    -60.0
                };

                // Short-Term LUFS (last 30 x 100 ms = 3.0 s)
                let s_count = self.lufs_blocks_filled;
                let mut s_sum = 0.0_f32;
                for k in 0..s_count {
                    let idx = (self.lufs_ring_idx + LUFS_BLOCKS - 1 - k) % LUFS_BLOCKS;
                    s_sum += self.lufs_ring[idx];
                }
                let s_mean = s_sum / (s_count as f32);
                self.lufs_short_term = if s_mean > 1e-10 {
                    (-0.691 + 10.0 * s_mean.log10()).clamp(-60.0, 6.0)
                } else {
                    -60.0
                };
            }
        }

        let inst_gr_db = if block_min_gain < 0.9999 {
            (-20.0 * block_min_gain.max(1e-4).log10()).clamp(0.0, 30.0)
        } else {
            0.0
        };
        self.gr_db = inst_gr_db.max(self.gr_db * 0.88);

        let inst_tp_db = if block_out_tp > 1e-6 {
            (20.0 * block_out_tp.log10()).clamp(-60.0, 6.0)
        } else {
            -60.0
        };
        self.out_tp_db = inst_tp_db.max(self.out_tp_db - 0.35);
    }
}
