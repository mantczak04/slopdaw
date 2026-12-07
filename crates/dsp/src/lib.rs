pub mod engine;
pub mod simd;
pub mod types;

pub use engine::{AudioAsset, Clip, Engine, MAX_ASSETS, MAX_BLOCK_SIZE, MAX_TRACKS, Track};
pub use types::{Db, LinearGain, Pan, Samples};

#[cfg(test)]
mod tests {
    use super::*;
    use core::alloc::{GlobalAlloc, Layout};
    use core::cell::Cell;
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
            }
        ));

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
}
