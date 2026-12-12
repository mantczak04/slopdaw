pub mod air;
pub mod comp;
pub mod deesser;
pub mod engine;
pub mod eq;
pub mod fft;
pub mod limiter;
pub mod simd;
pub mod tune;
pub mod types;

pub use air::FreshAirExciter;
pub use comp::{AnalogMode, CompMode, OptoCompressor, comp_gain_knob_to_db};
pub use deesser::{DeEsser, DeEsserBandMode, DeEsserMode};
pub use engine::{
    ANALYZER_TARGET_NONE, AudioAsset, Clip, DEFAULT_FX_ORDER, Engine, FxKind, MASTER_TARGET_ID,
    MAX_ASSETS, MAX_BLOCK_SIZE, MAX_FX_SLOTS, MAX_TRACKS, MONITOR_TRACK_NONE, Track,
};
pub use eq::{EQ_SUBBLOCK, EqBand, EqFilterType, EqSlope, MAX_EQ_BANDS, ParametricEq};
pub use fft::{
    AnalyzerTarget, FFT_SIZE, SPECTRUM_BINS, SPECTRUM_FLOOR_DB, SPECTRUM_MAX_HZ, SPECTRUM_MIN_HZ,
    SpectrumAnalyzer,
};
pub use limiter::TruePeakLimiter;
pub use tune::{AutoTune, TuneInputType};
pub use types::{Db, Hz, LinearGain, Pan, Samples};

#[cfg(test)]
mod tests {
    use super::*;
    use core::alloc::{GlobalAlloc, Layout};
    use core::cell::Cell;
    use core::f32::consts::{FRAC_1_SQRT_2, TAU};
    use core::sync::atomic::{AtomicUsize, Ordering};
    use std::alloc::System;

    struct CountingAlloc;

    thread_local! {
        static TRACKING: Cell<bool> = const { Cell::new(false) };
    }
    static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);

    unsafe impl GlobalAlloc for CountingAlloc {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            if TRACKING.try_with(Cell::get).unwrap_or(false) {
                ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            }
            unsafe { System.alloc(layout) }
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            unsafe { System.dealloc(ptr, layout) }
        }
    }

    #[global_allocator]
    static GLOBAL: CountingAlloc = CountingAlloc;

    #[test]
    fn process_block_is_zero_alloc_and_handles_loop_wrap() {
        let mut engine = Engine::new(48_000.0);
        // 500-sample synthetic ramp asset
        let left: Vec<f32> = (0..500).map(|i| (i as f32) / 500.0).collect();
        let right: Vec<f32> = (0..500).map(|i| -(i as f32) / 500.0).collect();
        assert!(engine.load_asset(0, left, right));

        engine.set_track_active(0, true);
        engine.set_track_gain_db(0, Db(0.0));
        engine.set_track_pan(0, Pan::new(-0.25));
        assert!(engine.upsert_clip(
            0,
            Clip {
                id: 1,
                asset_id: 0,
                start_sample: Samples(0),
                offset_sample: Samples(0),
                length_samples: Samples(500),
                gain: LinearGain::UNITY,
                fade_in_samples: Samples(32),
                fade_out_samples: Samples(32),
            }
        ));

        engine.set_eq_band(
            0,
            0,
            true,
            false,
            EqFilterType::LowCut,
            EqSlope::Db24,
            Hz(90.0),
            Db(0.0),
            FRAC_1_SQRT_2,
        );
        engine.set_eq_band(
            0,
            1,
            true,
            false,
            EqFilterType::Bell,
            EqSlope::Db12,
            Hz(1200.0),
            Db(4.5),
            1.4,
        );
        engine.set_eq_band(
            0,
            2,
            true,
            false,
            EqFilterType::HighShelf,
            EqSlope::Db12,
            Hz(8000.0),
            Db(-3.0),
            FRAC_1_SQRT_2,
        );
        engine.set_eq_band(
            MASTER_TARGET_ID,
            0,
            true,
            false,
            EqFilterType::Bell,
            EqSlope::Db12,
            Hz(250.0),
            Db(-2.0),
            1.2,
        );
        engine.set_analyzer_target(AnalyzerTarget::Track(0));
        engine.set_comp_params(
            0,
            true,
            CompMode::Compress,
            AnalogMode::Warm,
            55.0,
            46.0,
            100.0,
            1.0,
        );
        engine.set_fx_order_packed(
            0,
            (FxKind::Tune as u32)
                | ((FxKind::Comp as u32) << 8)
                | ((FxKind::Eq as u32) << 16)
                | ((FxKind::Air as u32) << 24),
            (FxKind::DeEsser as u32) | ((FxKind::Limiter as u32) << 8),
        );
        engine.set_deesser_params(
            0,
            true,
            DeEsserMode::SingleVocal,
            DeEsserBandMode::SplitBand,
            -24.0,
            10.0,
            4_500.0,
            11_500.0,
            true,
            false,
        );
        engine.set_deesser_params(
            MASTER_TARGET_ID,
            true,
            DeEsserMode::Allround,
            DeEsserBandMode::SplitBand,
            -20.0,
            6.0,
            5_000.0,
            12_000.0,
            true,
            false,
        );
        engine.set_limiter_params(0, true, 4.0, -1.0, 60.0, true);
        engine.set_limiter_params(MASTER_TARGET_ID, true, 3.0, -1.0, 80.0, true);
        engine.set_tune_params(
            0,
            true,
            TuneInputType::AltoTenor,
            false,
            true,
            0x0FFF,
            10.0,
            15.0,
            20.0,
            0.0,
            0.0,
            440.0,
            100.0,
            1.0,
        );
        engine.set_air_params(0, true, 55.0, 65.0, -1.0);
        engine.set_comp_params(
            MASTER_TARGET_ID,
            true,
            CompMode::Compress,
            AnalogMode::Warm,
            55.0,
            46.0,
            100.0,
            1.0,
        );
        engine.set_air_params(MASTER_TARGET_ID, true, 30.0, 40.0, 0.0);
        engine.set_tune_params(
            MASTER_TARGET_ID,
            true,
            TuneInputType::AltoTenor,
            true,
            false,
            0x0FFF,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            440.0,
            100.0,
            1.0,
        );

        engine.set_loop(true, Samples(100), Samples(300));
        engine.set_metronome(true);
        engine.seek(Samples(250));
        engine.set_playing(true);

        let mut out_l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut out_r = [0.0_f32; MAX_BLOCK_SIZE];

        ALLOC_COUNT.store(0, Ordering::SeqCst);
        TRACKING.with(|t| t.set(true));

        for _ in 0..100 {
            engine.process_block(&mut out_l, &mut out_r);
            for (&l, &r) in out_l.iter().zip(out_r.iter()) {
                assert!(l.is_finite() && r.is_finite());
            }
        }

        // Live input monitoring both while playing and while paused must stay zero-alloc.
        let mut in_l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut in_r = [0.0_f32; MAX_BLOCK_SIZE];
        for i in 0..MAX_BLOCK_SIZE {
            let s = (TAU * 440.0 * (i as f32) / 48_000.0).sin() * 0.25;
            in_l[i] = s;
            in_r[i] = s;
        }
        engine.set_monitor_track(Some(0));
        engine.process_block_with_input(&in_l, &in_r, &mut out_l, &mut out_r);
        assert!(out_l.iter().any(|&v| v.abs() > 1e-4));

        engine.set_playing(false);
        let paused_pos = engine.playhead();
        engine.process_block_with_input(&in_l, &in_r, &mut out_l, &mut out_r);
        assert_eq!(engine.playhead(), paused_pos);
        assert!(out_l.iter().any(|&v| v.abs() > 1e-4));
        for (&l, &r) in out_l.iter().zip(out_r.iter()) {
            assert!(l.is_finite() && r.is_finite());
        }

        TRACKING.with(|t| t.set(false));
        assert_eq!(
            ALLOC_COUNT.load(Ordering::SeqCst),
            0,
            "process_block must never allocate on the heap"
        );
        // Playhead must stay inside [100, 300)
        assert!(engine.playhead().0 >= 100 && engine.playhead().0 < 300);
    }

    #[test]
    fn parametric_eq_matches_analytic_response_and_stays_stable_under_modulation() {
        let sr = 48_000.0;
        let mut eq = ParametricEq::new();
        eq.bands[0].set_params(
            true,
            false,
            EqFilterType::LowCut,
            EqSlope::Db24,
            Hz(180.0),
            Db(0.0),
            FRAC_1_SQRT_2,
            sr,
        );
        eq.bands[1].set_params(
            true,
            false,
            EqFilterType::Bell,
            EqSlope::Db12,
            Hz(1000.0),
            Db(6.0),
            1.4,
            sr,
        );
        eq.bands[2].set_params(
            true,
            false,
            EqFilterType::HighShelf,
            EqSlope::Db12,
            Hz(6000.0),
            Db(-6.0),
            FRAC_1_SQRT_2,
            sr,
        );

        for &test_freq in &[100.0_f32, 1000.0_f32, 8000.0_f32] {
            let mut probe_eq = eq.clone();
            let total_samples = 16_384;
            let skip = 8192;
            let mut sum_sq_in = 0.0_f64;
            let mut sum_sq_out = 0.0_f64;
            let mut idx = 0usize;
            while idx < total_samples {
                let n = (total_samples - idx).min(MAX_BLOCK_SIZE);
                let mut in_l = [0.0_f32; MAX_BLOCK_SIZE];
                let mut l = [0.0_f32; MAX_BLOCK_SIZE];
                let mut r = [0.0_f32; MAX_BLOCK_SIZE];
                for i in 0..n {
                    let s = (TAU * test_freq * ((idx + i) as f32) / sr).sin();
                    in_l[i] = s;
                    l[i] = s;
                    r[i] = s;
                }
                probe_eq.process_block(&mut l[..n], &mut r[..n], sr);
                for (i, (&s_in, &s_out)) in in_l[..n].iter().zip(&l[..n]).enumerate() {
                    if idx + i >= skip {
                        sum_sq_in += (s_in as f64) * (s_in as f64);
                        sum_sq_out += (s_out as f64) * (s_out as f64);
                    }
                }
                idx += n;
            }
            let measured_db = 10.0 * (sum_sq_out / sum_sq_in).log10() as f32;
            let expected_db = eq.magnitude_db(test_freq, sr);
            assert!(
                (measured_db - expected_db).abs() < 0.3,
                "freq={test_freq}Hz measured={measured_db:.2}dB expected={expected_db:.2}dB"
            );
        }

        // Rapid modulation stability test across extreme parameter bounds
        let mut l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut r = [0.0_f32; MAX_BLOCK_SIZE];
        for step in 0..200 {
            let phase = step as f32;
            let freq = if step % 2 == 0 { 25.0 } else { 18_000.0 };
            let gain = if step % 3 == 0 { 24.0 } else { -24.0 };
            let q = if step % 2 == 0 { 0.15 } else { 18.0 };
            eq.bands[1].set_params(
                true,
                false,
                EqFilterType::Bell,
                EqSlope::Db12,
                Hz(freq),
                Db(gain),
                q,
                sr,
            );
            for i in 0..MAX_BLOCK_SIZE {
                let s = (TAU * 440.0 * (phase * MAX_BLOCK_SIZE as f32 + i as f32) / sr).sin() * 0.5;
                l[i] = s;
                r[i] = s;
            }
            eq.process_block(&mut l, &mut r, sr);
            for (&sl, &sr_val) in l.iter().zip(r.iter()) {
                assert!(
                    sl.is_finite()
                        && sr_val.is_finite()
                        && sl.abs() < 100.0
                        && sr_val.abs() < 100.0
                );
            }
        }
    }

    #[test]
    fn fft_analyzer_detects_1khz_tone() {
        let sr = 48_000.0_f32;
        let mut analyzer = SpectrumAnalyzer::new(sr);
        analyzer.set_target(AnalyzerTarget::Master);

        let mut l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut r = [0.0_f32; MAX_BLOCK_SIZE];
        for blk in 0..32 {
            for i in 0..MAX_BLOCK_SIZE {
                let sample_idx = blk * MAX_BLOCK_SIZE + i;
                let s = (TAU * 1000.0 * (sample_idx as f32) / sr).sin();
                l[i] = s;
                r[i] = s;
            }
            analyzer.push_pre(&l, &r);
            analyzer.push_post(&l, &r);
            analyzer.tick();
        }

        let ratio = SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ;
        let bin_1k = ((1000.0_f32 / SPECTRUM_MIN_HZ).ln() / ratio.ln() * SPECTRUM_BINS as f32)
            .floor() as usize;
        let bin_100 = ((100.0_f32 / SPECTRUM_MIN_HZ).ln() / ratio.ln() * SPECTRUM_BINS as f32)
            .floor() as usize;
        let bin_10k = ((10_000.0_f32 / SPECTRUM_MIN_HZ).ln() / ratio.ln() * SPECTRUM_BINS as f32)
            .floor() as usize;

        let peak_1k = analyzer.post_db
            [bin_1k.saturating_sub(1)..=(bin_1k + 1).min(SPECTRUM_BINS - 1)]
            .iter()
            .copied()
            .fold(SPECTRUM_FLOOR_DB, f32::max);
        assert!(
            (-2.0..=1.5).contains(&peak_1k),
            "expected ~0 dB peak near 1 kHz, got {peak_1k:.2} dB"
        );
        assert!(
            analyzer.post_db[bin_100] < -40.0 && analyzer.post_db[bin_10k] < -40.0,
            "expected low noise floor away from 1 kHz: 100Hz={:.2}, 10kHz={:.2}",
            analyzer.post_db[bin_100],
            analyzer.post_db[bin_10k]
        );
    }

    #[test]
    fn opto_compressor_attenuates_smoothly_with_two_stage_release_and_hf_sidechain() {
        let sr = 48_000.0_f32;

        // 1. Flat default (PR=0, Gain=40, Analog=Off) is exact unity bypass.
        let mut flat = OptoCompressor::new(sr);
        let mut l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut r = [0.0_f32; MAX_BLOCK_SIZE];
        let mut ref_l = [0.0_f32; MAX_BLOCK_SIZE];
        for i in 0..MAX_BLOCK_SIZE {
            let s = (TAU * 440.0 * (i as f32) / sr).sin() * 0.4;
            l[i] = s;
            r[i] = s;
            ref_l[i] = s;
        }
        flat.process_block(&mut l, &mut r, sr);
        let max_diff = l
            .iter()
            .zip(ref_l.iter())
            .map(|(a, b)| (a - b).abs())
            .fold(0.0_f32, f32::max);
        assert!(
            max_diff < 1e-6,
            "expected unity bypass, max_diff={max_diff}"
        );

        // 2. Limit mode produces deeper GR than Compress on -6 dBFS 1 kHz sine at PR=60.
        let run_sine = |mode: CompMode, freq: f32, hi_freq: f32| -> OptoCompressor {
            let mut c = OptoCompressor::new(sr);
            c.set_params(true, mode, AnalogMode::Off, 60.0, 40.0, hi_freq, 1.0);
            let blocks = (sr * 0.4) as usize / MAX_BLOCK_SIZE;
            let mut bl = [0.0_f32; MAX_BLOCK_SIZE];
            let mut br = [0.0_f32; MAX_BLOCK_SIZE];
            for b in 0..blocks {
                for i in 0..MAX_BLOCK_SIZE {
                    let s = (TAU * freq * ((b * MAX_BLOCK_SIZE + i) as f32) / sr).sin() * 0.5;
                    bl[i] = s;
                    br[i] = s;
                }
                c.process_block(&mut bl, &mut br, sr);
            }
            c
        };
        let comp_res = run_sine(CompMode::Compress, 1000.0, 100.0);
        let limit_res = run_sine(CompMode::Limit, 1000.0, 100.0);
        assert!(
            limit_res.gr_db > comp_res.gr_db + 1.0 && comp_res.gr_db > 3.0,
            "expected Limit GR ({:.2}) > Compress GR ({:.2})",
            limit_res.gr_db,
            comp_res.gr_db
        );

        // 3. Two-stage release: 300ms burst -> drops at 80ms, retains memory at 150ms, decays to ~0.
        let mut rel = OptoCompressor::new(sr);
        rel.set_params(
            true,
            CompMode::Compress,
            AnalogMode::Off,
            65.0,
            40.0,
            100.0,
            1.0,
        );
        let burst_blocks = (sr * 0.30) as usize / MAX_BLOCK_SIZE;
        let mut bl = [0.0_f32; MAX_BLOCK_SIZE];
        let mut br = [0.0_f32; MAX_BLOCK_SIZE];
        for b in 0..burst_blocks {
            for i in 0..MAX_BLOCK_SIZE {
                let s = (TAU * 1000.0 * ((b * MAX_BLOCK_SIZE + i) as f32) / sr).sin() * 0.6;
                bl[i] = s;
                br[i] = s;
            }
            rel.process_block(&mut bl, &mut br, sr);
        }
        let peak_gr = rel.gr_db;
        let blocks_80ms = (sr * 0.08) as usize / MAX_BLOCK_SIZE;
        let blocks_70ms = (sr * 0.07) as usize / MAX_BLOCK_SIZE;
        for _ in 0..blocks_80ms {
            bl.fill(0.0);
            br.fill(0.0);
            rel.process_block(&mut bl, &mut br, sr);
        }
        let gr_80ms = rel.gr_db;
        for _ in 0..blocks_70ms {
            bl.fill(0.0);
            br.fill(0.0);
            rel.process_block(&mut bl, &mut br, sr);
        }
        let gr_150ms = rel.gr_db;
        assert!(
            gr_80ms < peak_gr * 0.75 && gr_150ms > 0.3,
            "two-stage release failed: peak={peak_gr:.2}, 80ms={gr_80ms:.2}, 150ms={gr_150ms:.2}"
        );
        for _ in 0..3000 {
            bl.fill(0.0);
            br.fill(0.0);
            rel.process_block(&mut bl, &mut br, sr);
            assert!(bl[0].is_finite() && br[0].is_finite());
        }
        assert!(
            rel.gr_db < 0.05,
            "expected release tail to settle, got {:.3}",
            rel.gr_db
        );

        // 4. HI FREQ R37 sidechain emphasis: at hi_freq=0, 5kHz compresses noticeably more than 100Hz.
        let c_100 = run_sine(CompMode::Compress, 100.0, 0.0);
        let c_5k = run_sine(CompMode::Compress, 5000.0, 0.0);
        assert!(
            c_5k.gr_db > c_100.gr_db + 3.0,
            "expected HF sidechain emphasis: 5kHz={:.2} dB vs 100Hz={:.2} dB",
            c_5k.gr_db,
            c_100.gr_db
        );

        // 5. Analog Hot saturation stays finite, bounded, and low DC offset.
        let mut hot = OptoCompressor::new(sr);
        hot.set_params(
            true,
            CompMode::Compress,
            AnalogMode::Hot,
            50.0,
            60.0,
            100.0,
            1.0,
        );
        let mut dc_sum = 0.0_f64;
        let blocks = (sr * 0.5) as usize / MAX_BLOCK_SIZE;
        for b in 0..blocks {
            for i in 0..MAX_BLOCK_SIZE {
                let s = (TAU * 220.0 * ((b * MAX_BLOCK_SIZE + i) as f32) / sr).sin() * 0.5;
                bl[i] = s;
                br[i] = s;
            }
            hot.process_block(&mut bl, &mut br, sr);
            for &s in &bl {
                assert!(s.is_finite() && s.abs() < 4.0);
                if b >= blocks / 2 {
                    dc_sum += s as f64;
                }
            }
        }
        let avg_dc = (dc_sum / ((blocks - blocks / 2) * MAX_BLOCK_SIZE) as f64).abs();
        assert!(avg_dc < 0.01, "expected DC blocker < 0.01, got {avg_dc:.5}");
    }

    #[test]
    fn fresh_air_excites_high_bands_cleanly_without_dc_or_sub_bleed() {
        let sr = 48_000.0_f32;

        // 1. Flat default (0, 0, 0) is exact unity bypass.
        let mut flat = FreshAirExciter::new(sr);
        let mut l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut r = [0.0_f32; MAX_BLOCK_SIZE];
        let mut ref_l = [0.0_f32; MAX_BLOCK_SIZE];
        for i in 0..MAX_BLOCK_SIZE {
            let s = (TAU * 1000.0 * (i as f32) / sr).sin() * 0.3;
            l[i] = s;
            r[i] = s;
            ref_l[i] = s;
        }
        flat.process_block(&mut l, &mut r, sr);
        let max_diff = l
            .iter()
            .zip(ref_l.iter())
            .map(|(a, b)| (a - b).abs())
            .fold(0.0_f32, f32::max);
        assert!(
            max_diff < 1e-6,
            "expected unity bypass, max_diff={max_diff}"
        );

        let measure_gain_db =
            |freq: f32, amp: f32, mid: f32, high: f32, trim_db: f32| -> (f32, FreshAirExciter) {
                let mut air = FreshAirExciter::new(sr);
                air.set_params(true, mid, high, trim_db);
                let total_samples = 16_384;
                let skip = 8_192;
                let mut in_sq = 0.0_f64;
                let mut out_sq = 0.0_f64;
                let mut idx = 0usize;
                let mut bl = [0.0_f32; MAX_BLOCK_SIZE];
                let mut br = [0.0_f32; MAX_BLOCK_SIZE];
                while idx < total_samples {
                    let n = (total_samples - idx).min(MAX_BLOCK_SIZE);
                    for i in 0..n {
                        let s = (TAU * freq * ((idx + i) as f32) / sr).sin() * amp;
                        bl[i] = s;
                        br[i] = s;
                    }
                    air.process_block(&mut bl[..n], &mut br[..n], sr);
                    for (i, &out_s) in bl[..n].iter().enumerate() {
                        if idx + i >= skip {
                            let s_in = (TAU * freq * ((idx + i) as f32) / sr).sin() * amp;
                            in_sq += (s_in as f64) * (s_in as f64);
                            out_sq += (out_s as f64) * (out_s as f64);
                        }
                    }
                    idx += n;
                }
                let db = 10.0 * (out_sq / in_sq).log10() as f32;
                (db, air)
            };

        // 2. Sub-bass isolation: 100 Hz untouched (< 0.5 dB change).
        let (sub_db, _) = measure_gain_db(100.0, 0.25, 80.0, 80.0, 0.0);
        assert!(
            sub_db.abs() < 0.5,
            "expected 100 Hz sub untouched, got {sub_db:.2} dB"
        );

        // 3. Mid Air boost at 3.5 kHz + telemetry energy.
        let (mid_db, mid_st) = measure_gain_db(3500.0, 0.2, 60.0, 0.0, 0.0);
        assert!(
            (2.5..=9.5).contains(&mid_db) && mid_st.mid_energy > 0.02,
            "expected Mid Air boost in +2.5..+9.5 dB, got {mid_db:.2} dB (energy={:.3})",
            mid_st.mid_energy
        );

        // 4. High Air boost at 12 kHz + telemetry energy.
        let (high_db, high_st) = measure_gain_db(12_000.0, 0.2, 0.0, 60.0, 0.0);
        assert!(
            (2.5..=10.5).contains(&high_db) && high_st.high_energy > 0.02,
            "expected High Air boost in +2.5..+10.5 dB, got {high_db:.2} dB (energy={:.3})",
            high_st.high_energy
        );

        // 5. Harmonic synthesis + low DC at 6 kHz.
        let mut harm = FreshAirExciter::new(sr);
        harm.set_params(true, 0.0, 80.0, 0.0);
        let blocks = (sr * 0.4) as usize / MAX_BLOCK_SIZE;
        let mut dc_sum = 0.0_f64;
        let mut bl = [0.0_f32; MAX_BLOCK_SIZE];
        let mut br = [0.0_f32; MAX_BLOCK_SIZE];
        for b in 0..blocks {
            for i in 0..MAX_BLOCK_SIZE {
                let s = (TAU * 6000.0 * ((b * MAX_BLOCK_SIZE + i) as f32) / sr).sin() * 0.35;
                bl[i] = s;
                br[i] = s;
            }
            harm.process_block(&mut bl, &mut br, sr);
            for &s in &bl {
                assert!(s.is_finite() && s.abs() < 4.0);
                if b >= blocks / 2 {
                    dc_sum += s as f64;
                }
            }
        }
        let avg_dc = (dc_sum / ((blocks - blocks / 2) * MAX_BLOCK_SIZE) as f64).abs();
        assert!(
            avg_dc < 0.005,
            "expected low harmonic DC offset (< 0.005), got {avg_dc:.5}"
        );

        // 6. Dynamic sibilance taming: quiet -30 dBFS 12 kHz gets more dB boost than loud -3 dBFS 12 kHz.
        let quiet_amp = 10.0_f32.powf(-30.0 / 20.0);
        let loud_amp = 10.0_f32.powf(-3.0 / 20.0);
        let (quiet_db, _) = measure_gain_db(12_000.0, quiet_amp, 0.0, 70.0, 0.0);
        let (loud_db, _) = measure_gain_db(12_000.0, loud_amp, 0.0, 70.0, 0.0);
        assert!(
            quiet_db > loud_db + 1.5,
            "expected dynamic sibilance taming: quiet={quiet_db:.2} dB vs loud={loud_db:.2} dB"
        );

        // 7. Rapid modulation stability across extreme parameter bounds.
        let mut mod_air = FreshAirExciter::new(sr);
        for step in 0..200 {
            if step % 2 == 0 {
                mod_air.set_params(true, 0.0, 0.0, -12.0);
            } else {
                mod_air.set_params(true, 100.0, 100.0, 12.0);
            }
            for i in 0..MAX_BLOCK_SIZE {
                let s = (TAU * 3000.0 * ((step * MAX_BLOCK_SIZE + i) as f32) / sr).sin() * 0.4;
                bl[i] = s;
                br[i] = s;
            }
            mod_air.process_block(&mut bl, &mut br, sr);
            for (&sl, &sr_val) in bl.iter().zip(br.iter()) {
                assert!(
                    sl.is_finite() && sr_val.is_finite() && sl.abs() < 8.0 && sr_val.abs() < 8.0
                );
            }
        }
    }

    #[test]
    fn autotune_corrects_pitch_to_scale_and_stays_stable() {
        let sr = 48_000.0_f32;

        let dft_mag = |buf: &[f32], target_hz: f32| -> f32 {
            let mut re = 0.0_f64;
            let mut im = 0.0_f64;
            for (i, &s) in buf.iter().enumerate() {
                let ang = (TAU as f64) * (target_hz as f64) * (i as f64) / (sr as f64);
                re += (s as f64) * ang.cos();
                im += (s as f64) * ang.sin();
            }
            ((re * re + im * im).sqrt() / buf.len() as f64) as f32
        };

        let gen_vocal_wave = |freq: f32, idx: usize| -> f32 {
            let ph = TAU * freq * (idx as f32) / sr;
            0.35 * ph.sin()
                + 0.18 * (2.0 * ph).sin()
                + 0.10 * (3.0 * ph).sin()
                + 0.05 * (4.0 * ph).sin()
        };

        // 1. Detuned 430 Hz complex (~40c flat of A4 = 440 Hz) shifts output energy to 440 Hz
        //    in both Classic (resampled grains) and Formant-preserving mode.
        for classic_mode in [true, false] {
            let mut tune = AutoTune::new(sr);
            tune.set_params(
                true,
                TuneInputType::AltoTenor,
                classic_mode,
                !classic_mode,
                0x0FFF,
                2.0,
                0.0,
                0.0,
                0.0,
                0.0,
                440.0,
                100.0,
                1.0,
            );
            let total = 24_000usize;
            let mut out = Vec::with_capacity(total);
            let mut bl = [0.0_f32; MAX_BLOCK_SIZE];
            let mut br = [0.0_f32; MAX_BLOCK_SIZE];
            let mut idx = 0usize;
            while idx < total {
                let n = (total - idx).min(MAX_BLOCK_SIZE);
                for i in 0..n {
                    let s = gen_vocal_wave(430.0, idx + i);
                    bl[i] = s;
                    br[i] = s;
                }
                tune.process_block(&mut bl[..n], &mut br[..n], sr);
                out.extend_from_slice(&bl[..n]);
                idx += n;
            }
            assert!(
                (tune.detected_midi - 68.6).abs() < 0.2,
                "classic={classic_mode}: expected detected_midi ~68.6, got {:.2}",
                tune.detected_midi
            );
            assert!(
                (tune.target_midi - 69.0).abs() < 0.01,
                "classic={classic_mode}: expected target_midi == 69.0, got {:.2}",
                tune.target_midi
            );
            assert!(
                tune.correction_cents > 30.0,
                "classic={classic_mode}: expected correction_cents > 30, got {:.2}",
                tune.correction_cents
            );

            let tail = &out[12_000..];
            let mag_440 = dft_mag(tail, 440.0);
            let mag_430 = dft_mag(tail, 430.0);
            assert!(
                mag_440 > mag_430 * 2.0,
                "classic={classic_mode}: expected 440Hz energy ({mag_440:.4}) > 2x 430Hz ({mag_430:.4})"
            );
        }

        // 2. C Major scale mask (0b1010_1011_0101) excludes F# (bit 6): 370 Hz (F#4=66) snaps to F4(65) or G4(67).
        let c_maj_mask = 0b1010_1011_0101_u16;
        let mut scale_tune = AutoTune::new(sr);
        scale_tune.set_params(
            true,
            TuneInputType::AltoTenor,
            false,
            true,
            c_maj_mask,
            5.0,
            0.0,
            0.0,
            0.0,
            0.0,
            440.0,
            100.0,
            1.0,
        );
        let mut bl = [0.0_f32; MAX_BLOCK_SIZE];
        let mut br = [0.0_f32; MAX_BLOCK_SIZE];
        for b in 0..80 {
            for i in 0..MAX_BLOCK_SIZE {
                let s = gen_vocal_wave(370.0, b * MAX_BLOCK_SIZE + i);
                bl[i] = s;
                br[i] = s;
            }
            scale_tune.process_block(&mut bl, &mut br, sr);
        }
        assert!(
            (scale_tune.target_midi - 65.0).abs() < 0.01
                || (scale_tune.target_midi - 67.0).abs() < 0.01,
            "expected F#4 in C Major to snap to 65 (F4) or 67 (G4), got {:.2}",
            scale_tune.target_midi
        );

        // 3. Rapid parameter modulation across extreme bounds stays finite and bounded.
        let mut mod_tune = AutoTune::new(sr);
        for step in 0..200 {
            let classic = step % 2 == 0;
            mod_tune.set_params(
                true,
                TuneInputType::Instrument,
                classic,
                !classic,
                if step % 3 == 0 { c_maj_mask } else { 0x0FFF },
                if classic { 0.0 } else { 400.0 },
                if classic { 0.0 } else { 100.0 },
                if classic { 0.0 } else { 100.0 },
                if classic { -12.0 } else { 12.0 },
                if classic { -12.0 } else { 12.0 },
                if step % 2 == 0 { 415.0 } else { 465.0 },
                if step % 2 == 0 { 50.0 } else { 200.0 },
                1.0,
            );
            for i in 0..MAX_BLOCK_SIZE {
                let s = gen_vocal_wave(261.63, step * MAX_BLOCK_SIZE + i);
                bl[i] = s;
                br[i] = s;
            }
            mod_tune.process_block(&mut bl, &mut br, sr);
            for (&sl, &sr_val) in bl.iter().zip(br.iter()) {
                assert!(
                    sl.is_finite() && sr_val.is_finite() && sl.abs() < 8.0 && sr_val.abs() < 8.0
                );
            }
        }
    }

    /// At Retune Speed 0 both modes must hold the scale note through input vibrato with no
    /// grain-rate pitch jitter: the output then repeats exactly every 11 periods of A4 (1200
    /// samples at 48 kHz), which a comb filter at that lag measures directly.
    #[test]
    fn autotune_hard_tune_output_is_periodic_under_vibrato() {
        let sr = 48_000.0_f32;
        let total = 36_000usize;
        let mut input = Vec::with_capacity(total);
        let mut phase = 0.0_f32;
        for i in 0..total {
            let cents = -20.0 + 30.0 * (TAU * 5.5 * i as f32 / sr).sin();
            phase = (phase + TAU * 440.0 * (cents / 1200.0).exp2() / sr) % TAU;
            input.push(
                0.35 * phase.sin()
                    + 0.18 * (2.0 * phase).sin()
                    + 0.10 * (3.0 * phase).sin()
                    + 0.05 * (4.0 * phase).sin(),
            );
        }
        let comb_residual = |buf: &[f32]| -> f32 {
            let mut diff = 0.0_f32;
            let mut energy = 0.0_f32;
            for i in 24_000..total {
                let d = buf[i] - buf[i - 1200];
                diff += d * d;
                energy += buf[i] * buf[i] + buf[i - 1200] * buf[i - 1200];
            }
            diff / energy
        };
        let res_in = comb_residual(&input);
        assert!(
            res_in > 0.2,
            "vibrato input should not be periodic: {res_in}"
        );

        for classic_mode in [false, true] {
            let mut tune = AutoTune::new(sr);
            tune.set_params(
                true,
                TuneInputType::AltoTenor,
                classic_mode,
                !classic_mode,
                0x0FFF,
                0.0,
                0.0,
                0.0,
                0.0,
                0.0,
                440.0,
                100.0,
                1.0,
            );
            let mut out = input.clone();
            let mut right = input.clone();
            for (bl, br) in out
                .chunks_mut(MAX_BLOCK_SIZE)
                .zip(right.chunks_mut(MAX_BLOCK_SIZE))
            {
                tune.process_block(bl, br, sr);
            }
            let res_out = comb_residual(&out);
            assert!(
                res_out < 0.002,
                "classic={classic_mode}: hard-tuned output is not periodic at A4: {res_out}"
            );
        }
    }

    #[test]
    fn simd_edge_lengths_and_scalar_equivalence() {
        for len in [0usize, 1, 3, 4, 7, 128, 131] {
            let src: Vec<f32> = (0..len).map(|i| (i as f32 * 0.13).sin()).collect();
            let mut dst_a = vec![0.25_f32; len];
            let mut dst_b = vec![0.25_f32; len];
            simd::mix_add_gain(&mut dst_a, &src, 0.75);
            simd::mix_add_gain_scalar(&mut dst_b, &src, 0.75);
            for (a, b) in dst_a.iter().zip(dst_b.iter()) {
                assert!((a - b).abs() < 1e-6);
            }
            let (pa, sa) = simd::peak_and_sum_sq(&dst_a);
            let (pb, sb) = simd::peak_and_sum_sq_scalar(&dst_b);
            assert!((pa - pb).abs() < 1e-6);
            assert!((sa - sb).abs() < 1e-5);
        }
    }

    #[test]
    fn clip_fades_and_equal_power_crossfade_math() {
        let mut engine = Engine::new(48_000.0);
        let ones = vec![1.0_f32; 512];
        assert!(engine.load_asset(0, ones.clone(), ones));
        engine.set_track_active(0, true);
        engine.set_track_gain_db(0, Db(0.0));
        engine.set_track_pan(0, Pan::CENTER);

        // Single clip with 64-sample fade-in and 64-sample fade-out across 256 samples.
        assert!(engine.upsert_clip(
            0,
            Clip {
                id: 1,
                asset_id: 0,
                start_sample: Samples(0),
                offset_sample: Samples(0),
                length_samples: Samples(256),
                gain: LinearGain::UNITY,
                fade_in_samples: Samples(64),
                fade_out_samples: Samples(64),
            }
        ));
        engine.set_playing(true);

        // Prime track/master gain smoothers on silence first? Track starts at gain_l_smooth = 1.0,
        // pan center has pan_l = cos(pi/4) = FRAC_1_SQRT_2 (~0.7071). Run 2 blocks and check envelope shape.
        // Set track pan to hard left so pan_l = 1.0 (matches initial gain_l_smooth = 1.0 exactly).
        engine.set_track_pan(0, Pan::new(-1.0));
        let mut out_l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut out_r = [0.0_f32; MAX_BLOCK_SIZE];
        engine.process_block(&mut out_l, &mut out_r);
        // Sample 0 is near 0, sample 63 near 1, samples 64..128 are flat 1.0.
        assert!(
            out_l[0] > 0.0 && out_l[0] < 0.03,
            "fade-in start: {}",
            out_l[0]
        );
        assert!(
            out_l[63] > 0.99 && out_l[63] <= 1.0,
            "fade-in end: {}",
            out_l[63]
        );
        assert!((out_l[64] - 1.0).abs() < 1e-5, "flat mid: {}", out_l[64]);
        assert!(
            (out_l[127] - 1.0).abs() < 1e-5,
            "flat mid end: {}",
            out_l[127]
        );

        engine.process_block(&mut out_l, &mut out_r);
        // Samples 128..192 (indices 0..64) flat 1.0, indices 64..128 fade out to ~0.
        assert!((out_l[0] - 1.0).abs() < 1e-5, "flat mid2: {}", out_l[0]);
        assert!(
            (out_l[63] - 1.0).abs() < 1e-5,
            "before fade-out: {}",
            out_l[63]
        );
        assert!(
            out_l[64] > 0.99 && out_l[64] <= 1.0,
            "fade-out start: {}",
            out_l[64]
        );
        assert!(
            out_l[127] > 0.0 && out_l[127] < 0.03,
            "fade-out end: {}",
            out_l[127]
        );

        // Equal-power crossfade: two overlapping clips with 64-sample overlap -> a^2 + b^2 == 1.
        engine.remove_clip(0, 1);
        assert!(engine.upsert_clip(
            0,
            Clip {
                id: 2,
                asset_id: 0,
                start_sample: Samples(0),
                offset_sample: Samples(0),
                length_samples: Samples(128),
                gain: LinearGain::UNITY,
                fade_in_samples: Samples(0),
                fade_out_samples: Samples(64),
            }
        ));
        assert!(engine.upsert_clip(
            0,
            Clip {
                id: 3,
                asset_id: 0,
                start_sample: Samples(64),
                offset_sample: Samples(0),
                length_samples: Samples(128),
                gain: LinearGain::UNITY,
                fade_in_samples: Samples(64),
                fade_out_samples: Samples(0),
            }
        ));
        engine.seek(Samples(64));
        engine.process_block(&mut out_l, &mut out_r);
        // At midpoint of 64-sample crossfade (idx 32), sin(pi/4)+cos(pi/4) = sqrt(2) for coherent DC.
        assert!(
            (out_l[32] - core::f32::consts::SQRT_2).abs() < 0.02,
            "xfade mid: {}",
            out_l[32]
        );
        assert!((out_l[64] - 1.0).abs() < 1e-5, "after xfade: {}", out_l[64]);
    }

    #[test]
    fn true_peak_limiter_enforces_ceiling_and_measures_lufs() {
        let sr = 48_000.0;
        let mut lim = TruePeakLimiter::new(sr);
        lim.set_params(true, 12.0, -1.0, 60.0, true);
        let ceil_lin = Db(-1.0).to_linear().0;

        // Drive a loud 1 kHz stereo sine (+12 dB gain on 0.5 amp -> +6 dBFS) into -1.0 dBTP ceiling.
        let mut l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut r = [0.0_f32; MAX_BLOCK_SIZE];
        let mut max_out = 0.0_f32;
        for blk in 0..400 {
            for i in 0..MAX_BLOCK_SIZE {
                let n = (blk * MAX_BLOCK_SIZE + i) as f32;
                let s = (TAU * 1000.0 * n / sr).sin() * 0.5;
                l[i] = s;
                r[i] = s;
            }
            lim.process_block(&mut l, &mut r, sr);
            for (&sl, &sr_v) in l.iter().zip(r.iter()) {
                assert!(sl.is_finite() && sr_v.is_finite());
                max_out = max_out.max(sl.abs()).max(sr_v.abs());
            }
        }
        assert!(
            max_out <= ceil_lin + 1e-5,
            "limiter exceeded ceiling: max_out={max_out}, ceil={ceil_lin}"
        );
        assert!(lim.gr_db > 3.0, "expected audible GR, got {}", lim.gr_db);
        assert!(
            lim.lufs_momentary > -12.0 && lim.lufs_momentary < 0.0,
            "unexpected momentary LUFS: {}",
            lim.lufs_momentary
        );
    }

    #[test]
    fn deesser_attenuates_sibilance_and_preserves_vowels() {
        let sr = 48_000.0;
        let mut ds = DeEsser::new(sr);
        ds.set_params(
            true,
            DeEsserMode::SingleVocal,
            DeEsserBandMode::SplitBand,
            -24.0,
            10.0,
            4_500.0,
            11_500.0,
            true,
            false,
        );

        let mut l = [0.0_f32; MAX_BLOCK_SIZE];
        let mut r = [0.0_f32; MAX_BLOCK_SIZE];

        // 1. Pure 300 Hz vowel tone should NOT trigger significant de-essing in Single Vocal mode.
        let mut vowel_peak = 0.0_f32;
        for blk in 0..80 {
            for i in 0..MAX_BLOCK_SIZE {
                let n = (blk * MAX_BLOCK_SIZE + i) as f32;
                let s = (TAU * 300.0 * n / sr).sin() * 0.5;
                l[i] = s;
                r[i] = s;
            }
            ds.process_block(&mut l, &mut r, sr);
            if blk > 20 {
                for &v in &l {
                    assert!(v.is_finite());
                    vowel_peak = vowel_peak.max(v.abs());
                }
            }
        }
        assert!(
            ds.gr_db < 0.5,
            "vowel falsely triggered de-esser: gr_db={}",
            ds.gr_db
        );
        assert!(
            (vowel_peak - 0.5).abs() < 0.04,
            "LR4 split-band should preserve 300 Hz level: peak={vowel_peak}"
        );

        // 2. Loud 7 kHz sibilant burst should trigger strong GR bounded by range_db (10 dB).
        let mut sib_peak = 0.0_f32;
        for blk in 0..80 {
            for i in 0..MAX_BLOCK_SIZE {
                let n = (blk * MAX_BLOCK_SIZE + i) as f32;
                let s = (TAU * 7_000.0 * n / sr).sin() * 0.5;
                l[i] = s;
                r[i] = s;
            }
            ds.process_block(&mut l, &mut r, sr);
            if blk > 40 {
                for &v in &l {
                    assert!(v.is_finite());
                    sib_peak = sib_peak.max(v.abs());
                }
            }
        }
        assert!(
            ds.gr_db > 5.0 && ds.gr_db <= 10.1,
            "expected 5..10 dB GR on 7 kHz sibilant, got {}",
            ds.gr_db
        );
        assert!(
            ds.sib_activity > 0.5,
            "expected high sibilance activity, got {}",
            ds.sib_activity
        );
        assert!(
            sib_peak < 0.28,
            "expected 7 kHz sibilant attenuated below 0.28, got {sib_peak}"
        );
    }
}
