/// Flush subnormal values to zero to prevent CPU spikes in DSP feedback paths.
#[inline(always)]
pub fn flush_denormal(x: f32) -> f32 {
    if x.abs() < 1.0e-20 { 0.0 } else { x }
}

/// Add `src[i] * gain` into `dst[i]`.
#[inline]
pub fn mix_add_gain(dst: &mut [f32], src: &[f32], gain: f32) {
    let n = dst.len().min(src.len());
    if n == 0 || gain == 0.0 {
        return;
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        mix_add_gain_simd(&mut dst[..n], &src[..n], gain);
    }

    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        mix_add_gain_scalar(&mut dst[..n], &src[..n], gain);
    }
}

#[inline]
pub fn mix_add_gain_scalar(dst: &mut [f32], src: &[f32], gain: f32) {
    for (d, &s) in dst.iter_mut().zip(src.iter()) {
        *d += s * gain;
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn mix_add_gain_simd(dst: &mut [f32], src: &[f32], gain: f32) {
    use core::arch::wasm32::{f32x4_add, f32x4_mul, f32x4_splat, v128, v128_load, v128_store};

    let n = dst.len();
    let chunks = n / 4;
    let vgain = f32x4_splat(gain);
    let mut i = 0;

    for _ in 0..chunks {
        // SAFETY: `i + 4 <= n <= dst.len().min(src.len())`.
        unsafe {
            let d = v128_load(dst.as_ptr().add(i) as *const v128);
            let s = v128_load(src.as_ptr().add(i) as *const v128);
            let out = f32x4_add(d, f32x4_mul(s, vgain));
            v128_store(dst.as_mut_ptr().add(i) as *mut v128, out);
        }
        i += 4;
    }

    while i < n {
        dst[i] += src[i] * gain;
        i += 1;
    }
}

/// Apply a linear gain ramp from `start_gain` to `end_gain` in-place (de-zippering).
#[inline]
pub fn apply_gain_ramp(buf: &mut [f32], start_gain: f32, end_gain: f32) {
    let n = buf.len();
    if n == 0 {
        return;
    }
    if (start_gain - end_gain).abs() < 1.0e-7 {
        if (end_gain - 1.0).abs() < 1.0e-7 {
            return;
        }
        for s in buf.iter_mut() {
            *s = flush_denormal(*s * end_gain);
        }
        return;
    }
    let step = (end_gain - start_gain) / (n as f32);
    let mut g = start_gain;
    for s in buf.iter_mut() {
        *s = flush_denormal(*s * g);
        g += step;
    }
}

/// Compute `(peak_abs, sum_of_squares)` over `buf`.
#[inline]
pub fn peak_and_sum_sq(buf: &[f32]) -> (f32, f32) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        peak_and_sum_sq_simd(buf)
    }

    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        peak_and_sum_sq_scalar(buf)
    }
}

#[inline]
pub fn peak_and_sum_sq_scalar(buf: &[f32]) -> (f32, f32) {
    let mut peak = 0.0_f32;
    let mut sum_sq = 0.0_f32;
    for &s in buf {
        let a = s.abs();
        if a > peak {
            peak = a;
        }
        sum_sq += s * s;
    }
    (peak, sum_sq)
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn peak_and_sum_sq_simd(buf: &[f32]) -> (f32, f32) {
    use core::arch::wasm32::{
        f32x4_abs, f32x4_add, f32x4_extract_lane, f32x4_max, f32x4_mul, f32x4_splat, v128,
        v128_load,
    };

    let n = buf.len();
    let chunks = n / 4;
    let mut vpeak = f32x4_splat(0.0);
    let mut vsum = f32x4_splat(0.0);
    let mut i = 0;

    for _ in 0..chunks {
        // SAFETY: `i + 4 <= n == buf.len()`.
        unsafe {
            let v = v128_load(buf.as_ptr().add(i) as *const v128);
            vpeak = f32x4_max(vpeak, f32x4_abs(v));
            vsum = f32x4_add(vsum, f32x4_mul(v, v));
        }
        i += 4;
    }

    let mut peak = f32x4_extract_lane::<0>(vpeak)
        .max(f32x4_extract_lane::<1>(vpeak))
        .max(f32x4_extract_lane::<2>(vpeak))
        .max(f32x4_extract_lane::<3>(vpeak));
    let mut sum_sq = f32x4_extract_lane::<0>(vsum)
        + f32x4_extract_lane::<1>(vsum)
        + f32x4_extract_lane::<2>(vsum)
        + f32x4_extract_lane::<3>(vsum);

    while i < n {
        let s = buf[i];
        let a = s.abs();
        if a > peak {
            peak = a;
        }
        sum_sq += s * s;
        i += 1;
    }

    (peak, sum_sq)
}
