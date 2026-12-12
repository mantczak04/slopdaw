use core::cell::UnsafeCell;
use slopdaw_dsp::{
    ANALYZER_TARGET_NONE, AnalogMode, AnalyzerTarget, Clip, CompMode, Db, DeEsserBandMode,
    DeEsserMode, Engine, EqFilterType, EqSlope, Hz, MASTER_TARGET_ID, MAX_BLOCK_SIZE, MAX_TRACKS,
    MONITOR_TRACK_NONE, Pan, SPECTRUM_BINS, Samples, TuneInputType,
};

pub const TELEMETRY_HEADER: usize = 7;
pub const TELEMETRY_SPECTRUM_PRE_OFFSET: usize = TELEMETRY_HEADER + MAX_TRACKS * 4;
pub const TELEMETRY_SPECTRUM_POST_OFFSET: usize = TELEMETRY_SPECTRUM_PRE_OFFSET + SPECTRUM_BINS;
pub const COMP_TELEMETRY_STRIDE: usize = 3;
pub const COMP_TELEMETRY_TARGETS: usize = MAX_TRACKS + 1;
pub const TELEMETRY_COMP_OFFSET: usize = TELEMETRY_SPECTRUM_POST_OFFSET + SPECTRUM_BINS;
pub const AIR_TELEMETRY_STRIDE: usize = 2;
pub const AIR_TELEMETRY_TARGETS: usize = MAX_TRACKS + 1;
pub const TELEMETRY_AIR_OFFSET: usize =
    TELEMETRY_COMP_OFFSET + COMP_TELEMETRY_TARGETS * COMP_TELEMETRY_STRIDE;
pub const TUNE_TELEMETRY_STRIDE: usize = 4;
pub const TUNE_TELEMETRY_TARGETS: usize = MAX_TRACKS + 1;
pub const TELEMETRY_TUNE_OFFSET: usize =
    TELEMETRY_AIR_OFFSET + AIR_TELEMETRY_TARGETS * AIR_TELEMETRY_STRIDE;
pub const LIMITER_TELEMETRY_STRIDE: usize = 4;
pub const LIMITER_TELEMETRY_TARGETS: usize = MAX_TRACKS + 1;
pub const TELEMETRY_LIMITER_OFFSET: usize =
    TELEMETRY_TUNE_OFFSET + TUNE_TELEMETRY_TARGETS * TUNE_TELEMETRY_STRIDE;
pub const DEESSER_TELEMETRY_STRIDE: usize = 4;
pub const DEESSER_TELEMETRY_TARGETS: usize = MAX_TRACKS + 1;
pub const TELEMETRY_DEESSER_OFFSET: usize =
    TELEMETRY_LIMITER_OFFSET + LIMITER_TELEMETRY_TARGETS * LIMITER_TELEMETRY_STRIDE;
pub const TELEMETRY_LEN: usize =
    TELEMETRY_DEESSER_OFFSET + DEESSER_TELEMETRY_TARGETS * DEESSER_TELEMETRY_STRIDE;

struct WasmState {
    engine: Option<Engine>,
    in_l: [f32; MAX_BLOCK_SIZE],
    in_r: [f32; MAX_BLOCK_SIZE],
    out_l: [f32; MAX_BLOCK_SIZE],
    out_r: [f32; MAX_BLOCK_SIZE],
    telemetry: [f32; TELEMETRY_LEN],
}

/// Single-threaded WASM module state (runs exclusively on one AudioWorklet or Worker thread).
struct GlobalState(UnsafeCell<WasmState>);

// SAFETY: WASM linear memory is owned by a single JS AudioWorklet / Worker thread.
unsafe impl Sync for GlobalState {}

static STATE: GlobalState = GlobalState(UnsafeCell::new(WasmState {
    engine: None,
    in_l: [0.0; MAX_BLOCK_SIZE],
    in_r: [0.0; MAX_BLOCK_SIZE],
    out_l: [0.0; MAX_BLOCK_SIZE],
    out_r: [0.0; MAX_BLOCK_SIZE],
    telemetry: [0.0; TELEMETRY_LEN],
}));

#[inline]
fn state_mut() -> &'static mut WasmState {
    // SAFETY: single-threaded WASM execution; no re-entrant calls.
    unsafe { &mut *STATE.0.get() }
}

#[inline]
fn u64_from_parts(lo: u32, hi: u32) -> u64 {
    (lo as u64) | ((hi as u64) << 32)
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_abi_version() -> u32 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_init(sample_rate: f32) {
    let s = state_mut();
    s.engine = Some(Engine::new(sample_rate));
    s.in_l.fill(0.0);
    s.in_r.fill(0.0);
    s.out_l.fill(0.0);
    s.out_r.fill(0.0);
    s.telemetry.fill(0.0);
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_in_l_ptr() -> *mut f32 {
    state_mut().in_l.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_in_r_ptr() -> *mut f32 {
    state_mut().in_r.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_out_l_ptr() -> *mut f32 {
    state_mut().out_l.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_out_r_ptr() -> *mut f32 {
    state_mut().out_r.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_telemetry_ptr() -> *const f32 {
    state_mut().telemetry.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_telemetry_len() -> usize {
    TELEMETRY_LEN
}

/// Off-RT helper: allocate a contiguous f32 buffer in WASM linear memory for PCM transfer.
#[unsafe(no_mangle)]
pub extern "C" fn engine_alloc_f32(len: usize) -> *mut f32 {
    let mut buf = vec![0.0_f32; len];
    let ptr = buf.as_mut_ptr();
    core::mem::forget(buf);
    ptr
}

/// Off-RT helper: free a buffer allocated by `engine_alloc_f32`.
///
/// # Safety
/// `ptr` and `len` must match a prior `engine_alloc_f32(len)` call and not be freed twice.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn engine_free_f32(ptr: *mut f32, len: usize) {
    if !ptr.is_null() {
        let _ = unsafe { Vec::from_raw_parts(ptr, len, len) };
    }
}

/// Off-RT: copy planar stereo PCM from WASM linear memory into an asset slot.
///
/// # Safety
/// `left_ptr` and `right_ptr` must be valid for `len` floats.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn engine_load_asset(
    asset_id: u32,
    left_ptr: *const f32,
    right_ptr: *const f32,
    len: usize,
) -> u32 {
    let Some(engine) = state_mut().engine.as_mut() else {
        return 0;
    };
    if left_ptr.is_null() || right_ptr.is_null() {
        return 0;
    }
    let left = unsafe { core::slice::from_raw_parts(left_ptr, len) }.to_vec();
    let right = unsafe { core::slice::from_raw_parts(right_ptr, len) }.to_vec();
    u32::from(engine.load_asset(asset_id as usize, left, right))
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_free_asset(asset_id: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.free_asset(asset_id as usize);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_playing(playing: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_playing(playing != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_seek(pos_lo: u32, pos_hi: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.seek(Samples(u64_from_parts(pos_lo, pos_hi)));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_bpm(bpm: f32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_bpm(bpm);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_loop(
    enabled: u32,
    start_lo: u32,
    start_hi: u32,
    end_lo: u32,
    end_hi: u32,
) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_loop(
            enabled != 0,
            Samples(u64_from_parts(start_lo, start_hi)),
            Samples(u64_from_parts(end_lo, end_hi)),
        );
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_metronome(enabled: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_metronome(enabled != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_master_gain_db(db: f32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_master_gain_db(Db(db));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_track_active(track_id: u32, active: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_track_active(track_id as usize, active != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_track_gain_db(track_id: u32, db: f32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_track_gain_db(track_id as usize, Db(db));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_track_pan(track_id: u32, pan: f32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_track_pan(track_id as usize, Pan::new(pan));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_track_mute(track_id: u32, muted: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_track_mute(track_id as usize, muted != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_track_solo(track_id: u32, solo: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_track_solo(track_id as usize, solo != 0);
    }
}

#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_upsert_clip(
    track_id: u32,
    clip_id: u32,
    asset_id: u32,
    start_lo: u32,
    start_hi: u32,
    offset_lo: u32,
    offset_hi: u32,
    len_lo: u32,
    len_hi: u32,
    gain_db: f32,
    fade_in_samples: u32,
    fade_out_samples: u32,
) -> u32 {
    let Some(engine) = state_mut().engine.as_mut() else {
        return 0;
    };
    let ok = engine.upsert_clip(
        track_id as usize,
        Clip {
            id: clip_id,
            asset_id: asset_id as usize,
            start_sample: Samples(u64_from_parts(start_lo, start_hi)),
            offset_sample: Samples(u64_from_parts(offset_lo, offset_hi)),
            length_samples: Samples(u64_from_parts(len_lo, len_hi)),
            gain: Db(gain_db).to_linear(),
            fade_in_samples: Samples(fade_in_samples as u64),
            fade_out_samples: Samples(fade_out_samples as u64),
        },
    );
    u32::from(ok)
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_remove_clip(track_id: u32, clip_id: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.remove_clip(track_id as usize, clip_id);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_eq_enabled(target_id: u32, enabled: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_eq_enabled(target_id as usize, enabled != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_eq_output_gain_db(target_id: u32, db: f32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_eq_output_gain_db(target_id as usize, Db(db));
    }
}

#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_set_eq_band(
    target_id: u32,
    band_idx: u32,
    enabled: u32,
    bypassed: u32,
    filter_type: u32,
    slope: u32,
    freq_hz: f32,
    gain_db: f32,
    q: f32,
) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_eq_band(
            target_id as usize,
            band_idx as usize,
            enabled != 0,
            bypassed != 0,
            EqFilterType::from_u32(filter_type),
            EqSlope::from_u32(slope),
            Hz(freq_hz),
            Db(gain_db),
            q,
        );
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_analyzer_target(target_id: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        let id = target_id as usize;
        let target = if target_id == ANALYZER_TARGET_NONE {
            AnalyzerTarget::None
        } else if id == MASTER_TARGET_ID {
            AnalyzerTarget::Master
        } else if id < MAX_TRACKS {
            AnalyzerTarget::Track(id)
        } else {
            AnalyzerTarget::None
        };
        engine.set_analyzer_target(target);
    }
}

#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_set_comp_params(
    target_id: u32,
    enabled: u32,
    limit_mode: u32,
    analog_mode: u32,
    peak_reduction: f32,
    gain: f32,
    hi_freq: f32,
    mix: f32,
) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_comp_params(
            target_id as usize,
            enabled != 0,
            CompMode::from_u32(limit_mode),
            AnalogMode::from_u32(analog_mode),
            peak_reduction,
            gain,
            hi_freq,
            mix,
        );
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_air_params(
    target_id: u32,
    enabled: u32,
    mid_air: f32,
    high_air: f32,
    trim_db: f32,
) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_air_params(target_id as usize, enabled != 0, mid_air, high_air, trim_db);
    }
}

#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_set_tune_params(
    target_id: u32,
    flags: u32,
    retune_speed_ms: f32,
    flex_tune: f32,
    humanize: f32,
    natural_vibrato: f32,
    transpose: f32,
    detune_hz: f32,
    throat: f32,
    mix: f32,
) {
    if let Some(engine) = state_mut().engine.as_mut() {
        let enabled = (flags & 1) != 0;
        let input_type = TuneInputType::from_u32((flags >> 1) & 0x3);
        let classic_mode = (flags & 8) != 0;
        let formant_enabled = (flags & 16) != 0;
        let note_mask = ((flags >> 8) & 0x0FFF) as u16;
        engine.set_tune_params(
            target_id as usize,
            enabled,
            input_type,
            classic_mode,
            formant_enabled,
            note_mask,
            retune_speed_ms,
            flex_tune,
            humanize,
            natural_vibrato,
            transpose,
            detune_hz,
            throat,
            mix,
        );
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_limiter_params(
    target_id: u32,
    enabled: u32,
    gain_db: f32,
    ceiling_db: f32,
    release_ms: f32,
    auto_release: u32,
) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_limiter_params(
            target_id as usize,
            enabled != 0,
            gain_db,
            ceiling_db,
            release_ms,
            auto_release != 0,
        );
    }
}

#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn engine_set_deesser_params(
    target_id: u32,
    enabled: u32,
    mode: u32,
    band_mode: u32,
    threshold_db: f32,
    range_db: f32,
    min_freq_hz: f32,
    max_freq_hz: f32,
    lookahead: u32,
    audition: u32,
) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_deesser_params(
            target_id as usize,
            enabled != 0,
            DeEsserMode::from_u32(mode),
            DeEsserBandMode::from_u32(band_mode),
            threshold_db,
            range_db,
            min_freq_hz,
            max_freq_hz,
            lookahead != 0,
            audition != 0,
        );
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_fx_order(target_id: u32, packed_lo: u32, packed_hi: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        engine.set_fx_order_packed(target_id as usize, packed_lo, packed_hi);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn engine_set_monitor_track(track_id: u32) {
    if let Some(engine) = state_mut().engine.as_mut() {
        let target = if track_id == MONITOR_TRACK_NONE || (track_id as usize) >= MAX_TRACKS {
            None
        } else {
            Some(track_id as usize)
        };
        engine.set_monitor_track(target);
    }
}

/// Real-time audio render entrypoint (zero allocations).
#[unsafe(no_mangle)]
pub extern "C" fn engine_process(num_samples: usize) {
    let s = state_mut();
    let n = num_samples.min(MAX_BLOCK_SIZE);
    let Some(engine) = s.engine.as_mut() else {
        s.out_l[..n].fill(0.0);
        s.out_r[..n].fill(0.0);
        return;
    };

    engine.process_block_with_input(
        &s.in_l[..n],
        &s.in_r[..n],
        &mut s.out_l[..n],
        &mut s.out_r[..n],
    );

    // Write flat telemetry snapshot (exact 48-bit sample playhead via two 24-bit f32 parts).
    let pos = engine.playhead().0;
    s.telemetry[0] = (pos & 0x00FF_FFFF) as f32;
    s.telemetry[1] = ((pos >> 24) & 0x00FF_FFFF) as f32;
    s.telemetry[2] = if engine.is_playing() { 1.0 } else { 0.0 };
    s.telemetry[3] = engine.master_peak_l;
    s.telemetry[4] = engine.master_peak_r;
    s.telemetry[5] = engine.master_rms_l;
    s.telemetry[6] = engine.master_rms_r;

    for (i, track) in engine.tracks.iter().enumerate() {
        let base = TELEMETRY_HEADER + i * 4;
        s.telemetry[base] = track.peak_l;
        s.telemetry[base + 1] = track.peak_r;
        s.telemetry[base + 2] = track.rms_l;
        s.telemetry[base + 3] = track.rms_r;
    }

    s.telemetry[TELEMETRY_SPECTRUM_PRE_OFFSET..TELEMETRY_SPECTRUM_POST_OFFSET]
        .copy_from_slice(&engine.analyzer.pre_db);
    s.telemetry[TELEMETRY_SPECTRUM_POST_OFFSET..TELEMETRY_COMP_OFFSET]
        .copy_from_slice(&engine.analyzer.post_db);

    for (i, track) in engine.tracks.iter().enumerate() {
        let base = TELEMETRY_COMP_OFFSET + i * COMP_TELEMETRY_STRIDE;
        s.telemetry[base] = track.comp.gr_db;
        s.telemetry[base + 1] = track.comp.in_vu_db;
        s.telemetry[base + 2] = track.comp.out_vu_db;
    }
    let m_base = TELEMETRY_COMP_OFFSET + MASTER_TARGET_ID * COMP_TELEMETRY_STRIDE;
    s.telemetry[m_base] = engine.master_comp.gr_db;
    s.telemetry[m_base + 1] = engine.master_comp.in_vu_db;
    s.telemetry[m_base + 2] = engine.master_comp.out_vu_db;

    for (i, track) in engine.tracks.iter().enumerate() {
        let base = TELEMETRY_AIR_OFFSET + i * AIR_TELEMETRY_STRIDE;
        s.telemetry[base] = track.air.mid_energy;
        s.telemetry[base + 1] = track.air.high_energy;
    }
    let ma_base = TELEMETRY_AIR_OFFSET + MASTER_TARGET_ID * AIR_TELEMETRY_STRIDE;
    s.telemetry[ma_base] = engine.master_air.mid_energy;
    s.telemetry[ma_base + 1] = engine.master_air.high_energy;

    for (i, track) in engine.tracks.iter().enumerate() {
        let base = TELEMETRY_TUNE_OFFSET + i * TUNE_TELEMETRY_STRIDE;
        s.telemetry[base] = track.tune.detected_midi;
        s.telemetry[base + 1] = track.tune.target_midi;
        s.telemetry[base + 2] = track.tune.correction_cents;
        s.telemetry[base + 3] = track.tune.input_cents;
    }
    let mt_base = TELEMETRY_TUNE_OFFSET + MASTER_TARGET_ID * TUNE_TELEMETRY_STRIDE;
    s.telemetry[mt_base] = engine.master_tune.detected_midi;
    s.telemetry[mt_base + 1] = engine.master_tune.target_midi;
    s.telemetry[mt_base + 2] = engine.master_tune.correction_cents;
    s.telemetry[mt_base + 3] = engine.master_tune.input_cents;

    for (i, track) in engine.tracks.iter().enumerate() {
        let base = TELEMETRY_LIMITER_OFFSET + i * LIMITER_TELEMETRY_STRIDE;
        s.telemetry[base] = track.limiter.gr_db;
        s.telemetry[base + 1] = track.limiter.out_tp_db;
        s.telemetry[base + 2] = track.limiter.lufs_momentary;
        s.telemetry[base + 3] = track.limiter.lufs_short_term;
    }
    let ml_base = TELEMETRY_LIMITER_OFFSET + MASTER_TARGET_ID * LIMITER_TELEMETRY_STRIDE;
    s.telemetry[ml_base] = engine.master_limiter.gr_db;
    s.telemetry[ml_base + 1] = engine.master_limiter.out_tp_db;
    s.telemetry[ml_base + 2] = engine.master_limiter.lufs_momentary;
    s.telemetry[ml_base + 3] = engine.master_limiter.lufs_short_term;

    for (i, track) in engine.tracks.iter().enumerate() {
        let base = TELEMETRY_DEESSER_OFFSET + i * DEESSER_TELEMETRY_STRIDE;
        s.telemetry[base] = track.deesser.in_level_db;
        s.telemetry[base + 1] = track.deesser.sc_level_db;
        s.telemetry[base + 2] = track.deesser.gr_db;
        s.telemetry[base + 3] = track.deesser.sib_activity;
    }
    let md_base = TELEMETRY_DEESSER_OFFSET + MASTER_TARGET_ID * DEESSER_TELEMETRY_STRIDE;
    s.telemetry[md_base] = engine.master_deesser.in_level_db;
    s.telemetry[md_base + 1] = engine.master_deesser.sc_level_db;
    s.telemetry[md_base + 2] = engine.master_deesser.gr_db;
    s.telemetry[md_base + 3] = engine.master_deesser.sib_activity;
}
