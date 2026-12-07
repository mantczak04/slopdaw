#![no_std]

/// Core audio unit newtypes and DSP primitives.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Samples(pub u64);

#[derive(Copy, Clone, Debug, Default, PartialEq, PartialOrd)]
pub struct Db(pub f32);

#[derive(Copy, Clone, Debug, Default, PartialEq, PartialOrd)]
pub struct LinearGain(pub f32);

impl LinearGain {
    pub const ZERO: Self = Self(0.0);
    pub const UNITY: Self = Self(1.0);
}
