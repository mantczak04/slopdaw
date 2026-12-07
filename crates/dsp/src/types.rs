use core::f32::consts::FRAC_PI_4;

/// Sample-accurate timeline position or duration in audio frames.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Samples(pub u64);

/// Frequency in Hertz, safely clamped for audio DSP filters.
#[derive(Copy, Clone, Debug, Default, PartialEq, PartialOrd)]
pub struct Hz(pub f32);

impl Hz {
    #[inline]
    pub fn clamped(val: f32, max_hz: f32) -> Self {
        let hi = max_hz.max(10.0);
        if !val.is_finite() {
            Self(1000.0_f32.clamp(10.0, hi))
        } else {
            Self(val.clamp(10.0, hi))
        }
    }
}

/// Decibel value (0.0 dB = unity, <= -96.0 dB = silence).
#[derive(Copy, Clone, Debug, Default, PartialEq, PartialOrd)]
pub struct Db(pub f32);

impl Db {
    pub const NEG_INF_THRESHOLD: f32 = -96.0;

    #[inline]
    pub fn to_linear(self) -> LinearGain {
        if self.0 <= Self::NEG_INF_THRESHOLD || !self.0.is_finite() {
            LinearGain::ZERO
        } else {
            LinearGain(10.0_f32.powf(self.0 * 0.05))
        }
    }
}

/// Linear amplitude multiplier.
#[derive(Copy, Clone, Debug, Default, PartialEq, PartialOrd)]
pub struct LinearGain(pub f32);

impl LinearGain {
    pub const ZERO: Self = Self(0.0);
    pub const UNITY: Self = Self(1.0);
}

/// Stereo pan in `[-1.0, 1.0]` (`-1.0` = hard left, `0.0` = center, `1.0` = hard right).
#[derive(Copy, Clone, Debug, Default, PartialEq, PartialOrd)]
pub struct Pan(f32);

impl Pan {
    pub const CENTER: Self = Self(0.0);

    #[inline]
    pub fn new(value: f32) -> Self {
        if !value.is_finite() {
            return Self::CENTER;
        }
        Self(value.clamp(-1.0, 1.0))
    }

    /// Constant-power stereo panning gains `(left, right)`.
    /// At center (`0.0`), both channels receive `1.0` (0 dB pan law for stereo tracks)
    /// while smoothly attenuating the opposite channel as pan moves toward +/-1.0.
    #[inline]
    pub fn stereo_gains(self) -> (f32, f32) {
        // Constant-power law normalized so center = (1.0, 1.0) -> sqrt(2) * cos/sin
        let angle = (self.0 + 1.0) * FRAC_PI_4;
        let l = angle.cos() * core::f32::consts::SQRT_2;
        let r = angle.sin() * core::f32::consts::SQRT_2;
        (l.min(1.0), r.min(1.0))
    }
}
