use slopdaw_dsp::LinearGain;

/// Minimal ABI smoke export; replaced by the full engine ABI in M1.
#[unsafe(no_mangle)]
pub extern "C" fn engine_abi_version() -> u32 {
    let _ = LinearGain::UNITY;
    1
}
