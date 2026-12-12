use core::f32::consts::{FRAC_PI_2, TAU};

use crate::air::FreshAirExciter;
use crate::comp::{AnalogMode, CompMode, OptoCompressor};
use crate::deesser::{DeEsser, DeEsserBandMode, DeEsserMode};
use crate::eq::{EqFilterType, EqSlope, ParametricEq};
use crate::fft::{AnalyzerTarget, SpectrumAnalyzer};
use crate::limiter::TruePeakLimiter;
use crate::simd::{apply_gain_ramp, flush_denormal, mix_add_gain, peak_and_sum_sq};
use crate::tune::{AutoTune, TuneInputType};
use crate::types::{Db, Hz, LinearGain, Pan, Samples};

pub const MAX_TRACKS: usize = 32;
pub const MASTER_TARGET_ID: usize = MAX_TRACKS;
pub const ANALYZER_TARGET_NONE: u32 = 0xFFFF;
pub const MONITOR_TRACK_NONE: u32 = 0xFFFF;
pub const MAX_CLIPS_PER_TRACK: usize = 64;
pub const MAX_ASSETS: usize = 128;
pub const MAX_BLOCK_SIZE: usize = 128;
pub const MAX_FX_SLOTS: usize = 6;

#[repr(u8)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum FxKind {
    Eq = 1,
    Comp = 2,
    Air = 3,
    Tune = 4,
    Limiter = 5,
    DeEsser = 6,
}

impl FxKind {
    #[inline]
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::Eq),
            2 => Some(Self::Comp),
            3 => Some(Self::Air),
            4 => Some(Self::Tune),
            5 => Some(Self::Limiter),
            6 => Some(Self::DeEsser),
            _ => None,
        }
    }
}

pub const DEFAULT_FX_ORDER: [FxKind; MAX_FX_SLOTS] = [
    FxKind::Tune,
    FxKind::Eq,
    FxKind::DeEsser,
    FxKind::Comp,
    FxKind::Air,
    FxKind::Limiter,
];

#[inline]
fn unpack_fx_order(packed_lo: u32, packed_hi: u32) -> [FxKind; MAX_FX_SLOTS] {
    let mut order = DEFAULT_FX_ORDER;
    let mut len = 0usize;
    let packed = (packed_lo as u64) | ((packed_hi as u64) << 32);
    for slot in 0..8 {
        if len >= MAX_FX_SLOTS {
            break;
        }
        let byte = ((packed >> (slot * 8)) & 0xFF) as u8;
        if let Some(kind) = FxKind::from_u8(byte)
            && !order[..len].contains(&kind)
        {
            order[len] = kind;
            len += 1;
        }
    }
    for kind in DEFAULT_FX_ORDER {
        if len >= MAX_FX_SLOTS {
            break;
        }
        if !order[..len].contains(&kind) {
            order[len] = kind;
            len += 1;
        }
    }
    order
}

/// Stereo planar audio buffer owned off the real-time path.
#[derive(Clone, Debug)]
pub struct AudioAsset {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
}

impl AudioAsset {
    pub fn len(&self) -> usize {
        self.left.len().min(self.right.len())
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[derive(Copy, Clone, Debug)]
pub struct Clip {
    pub id: u32,
    pub asset_id: usize,
    pub start_sample: Samples,
    pub offset_sample: Samples,
    pub length_samples: Samples,
    pub gain: LinearGain,
    pub fade_in_samples: Samples,
    pub fade_out_samples: Samples,
}

#[derive(Clone, Debug)]
pub struct Track {
    pub active: bool,
    pub gain_target: LinearGain,
    pub pan: Pan,
    pub muted: bool,
    pub solo: bool,
    gain_l_smooth: f32,
    gain_r_smooth: f32,
    pub clips: Vec<Clip>,
    pub eq: ParametricEq,
    pub comp: OptoCompressor,
    pub air: FreshAirExciter,
    pub tune: Box<AutoTune>,
    pub limiter: TruePeakLimiter,
    pub deesser: DeEsser,
    pub fx_order: [FxKind; MAX_FX_SLOTS],
    pub peak_l: f32,
    pub peak_r: f32,
    pub rms_l: f32,
    pub rms_r: f32,
}

impl Track {
    fn new(sample_rate: f32) -> Self {
        Self {
            active: false,
            gain_target: LinearGain::UNITY,
            pan: Pan::CENTER,
            muted: false,
            solo: false,
            gain_l_smooth: 1.0,
            gain_r_smooth: 1.0,
            clips: Vec::with_capacity(MAX_CLIPS_PER_TRACK),
            eq: ParametricEq::new(),
            comp: OptoCompressor::new(sample_rate),
            air: FreshAirExciter::new(sample_rate),
            tune: Box::new(AutoTune::new(sample_rate)),
            limiter: TruePeakLimiter::new(sample_rate),
            deesser: DeEsser::new(sample_rate),
            fx_order: DEFAULT_FX_ORDER,
            peak_l: 0.0,
            peak_r: 0.0,
            rms_l: 0.0,
            rms_r: 0.0,
        }
    }

    #[inline]
    fn decay_meters(&mut self) {
        self.peak_l = flush_denormal(self.peak_l * 0.85);
        self.peak_r = flush_denormal(self.peak_r * 0.85);
        self.rms_l = flush_denormal(self.rms_l * 0.85);
        self.rms_r = flush_denormal(self.rms_r * 0.85);
    }
}

/// Real-time multi-track stereo audio engine.
/// All buffers and track/clip slots are preallocated so `process_block` performs zero heap allocations.
pub struct Engine {
    sample_rate: f32,
    playing: bool,
    playhead: Samples,
    bpm: f32,
    loop_enabled: bool,
    loop_start: Samples,
    loop_end: Samples,
    metronome_enabled: bool,
    master_gain_target: LinearGain,
    master_gain_smooth: f32,
    pub master_peak_l: f32,
    pub master_peak_r: f32,
    pub master_rms_l: f32,
    pub master_rms_r: f32,
    pub tracks: Vec<Track>,
    monitor_track: Option<usize>,
    pub master_eq: ParametricEq,
    pub master_comp: OptoCompressor,
    pub master_air: FreshAirExciter,
    pub master_tune: Box<AutoTune>,
    pub master_limiter: TruePeakLimiter,
    pub master_deesser: DeEsser,
    pub master_fx_order: [FxKind; MAX_FX_SLOTS],
    pub analyzer: Box<SpectrumAnalyzer>,
    assets: Vec<Option<AudioAsset>>,
    scratch_l: [f32; MAX_BLOCK_SIZE],
    scratch_r: [f32; MAX_BLOCK_SIZE],
}

impl Engine {
    pub fn new(sample_rate: f32) -> Self {
        let sr = if sample_rate.is_finite() && sample_rate > 0.0 {
            sample_rate
        } else {
            48_000.0
        };
        let mut tracks = Vec::with_capacity(MAX_TRACKS);
        for _ in 0..MAX_TRACKS {
            tracks.push(Track::new(sr));
        }
        let mut assets = Vec::with_capacity(MAX_ASSETS);
        assets.resize_with(MAX_ASSETS, || None);

        Self {
            sample_rate: sr,
            playing: false,
            playhead: Samples(0),
            bpm: 120.0,
            loop_enabled: false,
            loop_start: Samples(0),
            loop_end: Samples(0),
            metronome_enabled: false,
            master_gain_target: LinearGain::UNITY,
            master_gain_smooth: 1.0,
            master_peak_l: 0.0,
            master_peak_r: 0.0,
            master_rms_l: 0.0,
            master_rms_r: 0.0,
            tracks,
            monitor_track: None,
            master_eq: ParametricEq::new(),
            master_comp: OptoCompressor::new(sr),
            master_air: FreshAirExciter::new(sr),
            master_tune: Box::new(AutoTune::new(sr)),
            master_limiter: TruePeakLimiter::new(sr),
            master_deesser: DeEsser::new(sr),
            master_fx_order: DEFAULT_FX_ORDER,
            analyzer: Box::new(SpectrumAnalyzer::new(sr)),
            assets,
            scratch_l: [0.0; MAX_BLOCK_SIZE],
            scratch_r: [0.0; MAX_BLOCK_SIZE],
        }
    }

    pub fn is_playing(&self) -> bool {
        self.playing
    }

    pub fn playhead(&self) -> Samples {
        self.playhead
    }

    pub fn set_playing(&mut self, playing: bool) {
        self.playing = playing;
    }

    pub fn seek(&mut self, pos: Samples) {
        self.playhead = pos;
    }

    pub fn set_bpm(&mut self, bpm: f32) {
        if bpm.is_finite() {
            self.bpm = bpm.clamp(20.0, 300.0);
        }
    }

    pub fn set_loop(&mut self, enabled: bool, start: Samples, end: Samples) {
        self.loop_enabled = enabled;
        self.loop_start = start;
        self.loop_end = end;
    }

    pub fn set_metronome(&mut self, enabled: bool) {
        self.metronome_enabled = enabled;
    }

    pub fn set_master_gain_db(&mut self, db: Db) {
        self.master_gain_target = db.to_linear();
    }

    /// Off-RT: store decoded stereo PCM in an asset slot.
    pub fn load_asset(&mut self, asset_id: usize, left: Vec<f32>, right: Vec<f32>) -> bool {
        if asset_id >= self.assets.len() || left.len() != right.len() {
            return false;
        }
        self.assets[asset_id] = Some(AudioAsset { left, right });
        true
    }

    /// Off-RT: release an asset slot.
    pub fn free_asset(&mut self, asset_id: usize) {
        if let Some(slot) = self.assets.get_mut(asset_id) {
            *slot = None;
        }
    }

    pub fn set_track_active(&mut self, track_id: usize, active: bool) {
        if let Some(track) = self.tracks.get_mut(track_id) {
            track.active = active;
            if !active {
                track.clips.clear();
                track.eq = ParametricEq::new();
                track.comp = OptoCompressor::new(self.sample_rate);
                track.air = FreshAirExciter::new(self.sample_rate);
                track.tune.reset(self.sample_rate);
                track.limiter = TruePeakLimiter::new(self.sample_rate);
                track.fx_order = DEFAULT_FX_ORDER;
                if self.monitor_track == Some(track_id) {
                    self.monitor_track = None;
                }
            }
        }
    }

    pub fn set_monitor_track(&mut self, track_id: Option<usize>) {
        self.monitor_track = track_id.filter(|&id| id < MAX_TRACKS);
    }

    fn eq_mut(&mut self, target_id: usize) -> Option<&mut ParametricEq> {
        if target_id == MASTER_TARGET_ID {
            Some(&mut self.master_eq)
        } else {
            self.tracks.get_mut(target_id).map(|t| &mut t.eq)
        }
    }

    pub fn set_eq_enabled(&mut self, target_id: usize, enabled: bool) {
        if let Some(eq) = self.eq_mut(target_id) {
            eq.enabled = enabled;
        }
    }

    pub fn set_eq_output_gain_db(&mut self, target_id: usize, db: Db) {
        if let Some(eq) = self.eq_mut(target_id) {
            eq.set_output_gain_db(db);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_eq_band(
        &mut self,
        target_id: usize,
        band_idx: usize,
        enabled: bool,
        bypassed: bool,
        filter_type: EqFilterType,
        slope: EqSlope,
        freq_hz: Hz,
        gain_db: Db,
        q: f32,
    ) {
        let sr = self.sample_rate;
        if let Some(eq) = self.eq_mut(target_id)
            && let Some(band) = eq.bands.get_mut(band_idx)
        {
            band.set_params(
                enabled,
                bypassed,
                filter_type,
                slope,
                freq_hz,
                gain_db,
                q,
                sr,
            );
        }
    }

    pub fn set_analyzer_target(&mut self, target: AnalyzerTarget) {
        self.analyzer.set_target(target);
    }

    fn comp_mut(&mut self, target_id: usize) -> Option<&mut OptoCompressor> {
        if target_id == MASTER_TARGET_ID {
            Some(&mut self.master_comp)
        } else {
            self.tracks.get_mut(target_id).map(|t| &mut t.comp)
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_comp_params(
        &mut self,
        target_id: usize,
        enabled: bool,
        mode: CompMode,
        analog: AnalogMode,
        peak_reduction: f32,
        gain_knob: f32,
        hi_freq: f32,
        mix: f32,
    ) {
        if let Some(comp) = self.comp_mut(target_id) {
            comp.set_params(
                enabled,
                mode,
                analog,
                peak_reduction,
                gain_knob,
                hi_freq,
                mix,
            );
        }
    }

    fn air_mut(&mut self, target_id: usize) -> Option<&mut FreshAirExciter> {
        if target_id == MASTER_TARGET_ID {
            Some(&mut self.master_air)
        } else {
            self.tracks.get_mut(target_id).map(|t| &mut t.air)
        }
    }

    pub fn set_air_params(
        &mut self,
        target_id: usize,
        enabled: bool,
        mid_air: f32,
        high_air: f32,
        trim_db: f32,
    ) {
        if let Some(air) = self.air_mut(target_id) {
            air.set_params(enabled, mid_air, high_air, trim_db);
        }
    }

    fn tune_mut(&mut self, target_id: usize) -> Option<&mut AutoTune> {
        if target_id == MASTER_TARGET_ID {
            Some(&mut self.master_tune)
        } else {
            self.tracks.get_mut(target_id).map(|t| t.tune.as_mut())
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_tune_params(
        &mut self,
        target_id: usize,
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
        if let Some(tune) = self.tune_mut(target_id) {
            tune.set_params(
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

    fn limiter_mut(&mut self, target_id: usize) -> Option<&mut TruePeakLimiter> {
        if target_id == MASTER_TARGET_ID {
            Some(&mut self.master_limiter)
        } else {
            self.tracks.get_mut(target_id).map(|t| &mut t.limiter)
        }
    }

    pub fn set_limiter_params(
        &mut self,
        target_id: usize,
        enabled: bool,
        gain_db: f32,
        ceiling_db: f32,
        release_ms: f32,
        auto_release: bool,
    ) {
        if let Some(lim) = self.limiter_mut(target_id) {
            lim.set_params(enabled, gain_db, ceiling_db, release_ms, auto_release);
        }
    }

    fn deesser_mut(&mut self, target_id: usize) -> Option<&mut DeEsser> {
        if target_id == MASTER_TARGET_ID {
            Some(&mut self.master_deesser)
        } else {
            self.tracks.get_mut(target_id).map(|t| &mut t.deesser)
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_deesser_params(
        &mut self,
        target_id: usize,
        enabled: bool,
        mode: DeEsserMode,
        band_mode: DeEsserBandMode,
        threshold_db: f32,
        range_db: f32,
        min_freq_hz: f32,
        max_freq_hz: f32,
        lookahead: bool,
        audition: bool,
    ) {
        if let Some(ds) = self.deesser_mut(target_id) {
            ds.set_params(
                enabled,
                mode,
                band_mode,
                threshold_db,
                range_db,
                min_freq_hz,
                max_freq_hz,
                lookahead,
                audition,
            );
        }
    }

    pub fn set_fx_order_packed(&mut self, target_id: usize, packed_lo: u32, packed_hi: u32) {
        let order = unpack_fx_order(packed_lo, packed_hi);
        if target_id == MASTER_TARGET_ID {
            self.master_fx_order = order;
        } else if let Some(track) = self.tracks.get_mut(target_id) {
            track.fx_order = order;
        }
    }

    pub fn set_track_gain_db(&mut self, track_id: usize, db: Db) {
        if let Some(track) = self.tracks.get_mut(track_id) {
            track.gain_target = db.to_linear();
        }
    }

    pub fn set_track_pan(&mut self, track_id: usize, pan: Pan) {
        if let Some(track) = self.tracks.get_mut(track_id) {
            track.pan = pan;
        }
    }

    pub fn set_track_mute(&mut self, track_id: usize, muted: bool) {
        if let Some(track) = self.tracks.get_mut(track_id) {
            track.muted = muted;
        }
    }

    pub fn set_track_solo(&mut self, track_id: usize, solo: bool) {
        if let Some(track) = self.tracks.get_mut(track_id) {
            track.solo = solo;
        }
    }

    /// Insert or update a clip on a track (does not allocate while `clips.len() < MAX_CLIPS_PER_TRACK`).
    pub fn upsert_clip(&mut self, track_id: usize, mut clip: Clip) -> bool {
        let Some(track) = self.tracks.get_mut(track_id) else {
            return false;
        };
        let max_len = clip.length_samples.0;
        let fi = clip.fade_in_samples.0.min(max_len);
        let fo = clip.fade_out_samples.0.min(max_len.saturating_sub(fi));
        clip.fade_in_samples = Samples(fi);
        clip.fade_out_samples = Samples(fo);

        if let Some(existing) = track.clips.iter_mut().find(|c| c.id == clip.id) {
            *existing = clip;
            return true;
        }
        if track.clips.len() >= MAX_CLIPS_PER_TRACK {
            return false;
        }
        track.clips.push(clip);
        true
    }

    pub fn remove_clip(&mut self, track_id: usize, clip_id: u32) {
        if let Some(track) = self.tracks.get_mut(track_id) {
            track.clips.retain(|c| c.id != clip_id);
        }
    }

    /// Real-time audio render callback (no live input). Zero heap allocations, zero locks.
    pub fn process_block(&mut self, out_l: &mut [f32], out_r: &mut [f32]) {
        self.process_block_with_input(&[], &[], out_l, out_r);
    }

    /// Real-time audio render callback with optional live stereo mic input monitoring.
    /// Zero heap allocations, zero locks.
    pub fn process_block_with_input(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) {
        let n = out_l.len().min(out_r.len()).min(MAX_BLOCK_SIZE);
        if n == 0 {
            return;
        }
        out_l[..n].fill(0.0);
        out_r[..n].fill(0.0);

        let has_live_input = in_l.len() >= n && in_r.len() >= n;

        if !self.playing {
            if has_live_input
                && let Some(mon_idx) = self.monitor_track
                && self.tracks.get(mon_idx).is_some_and(|t| t.active)
            {
                let any_solo = self.tracks.iter().any(|t| t.active && t.solo);
                let is_inspected = self.analyzer.target() == AnalyzerTarget::Track(mon_idx);
                for (idx, track) in self.tracks.iter_mut().enumerate() {
                    if idx != mon_idx {
                        track.decay_meters();
                        track.comp.decay_meters();
                        track.air.decay_meters();
                        track.tune.decay_meters();
                        track.limiter.decay_meters();
                        track.deesser.decay_meters();
                    }
                }
                self.scratch_l[..n].copy_from_slice(&in_l[..n]);
                self.scratch_r[..n].copy_from_slice(&in_r[..n]);
                Self::process_track_fx_and_mix(
                    &mut self.tracks[mon_idx],
                    &mut self.scratch_l[..n],
                    &mut self.scratch_r[..n],
                    &mut out_l[..n],
                    &mut out_r[..n],
                    self.sample_rate,
                    is_inspected,
                    &mut self.analyzer,
                    any_solo,
                    true,
                );
                self.finish_master_block(&mut out_l[..n], &mut out_r[..n]);
                return;
            }

            for track in &mut self.tracks {
                track.decay_meters();
                track.comp.decay_meters();
                track.air.decay_meters();
                track.tune.decay_meters();
                track.limiter.decay_meters();
                track.deesser.decay_meters();
            }
            self.master_comp.decay_meters();
            self.master_air.decay_meters();
            self.master_tune.decay_meters();
            self.master_limiter.decay_meters();
            self.master_deesser.decay_meters();
            self.analyzer.decay_silent();
            self.master_peak_l = flush_denormal(self.master_peak_l * 0.85);
            self.master_peak_r = flush_denormal(self.master_peak_r * 0.85);
            self.master_rms_l = flush_denormal(self.master_rms_l * 0.85);
            self.master_rms_r = flush_denormal(self.master_rms_r * 0.85);
            return;
        }

        // Split across loop boundary for sample-accurate looping.
        let mut rendered = 0;
        while rendered < n {
            let remaining = n - rendered;
            let chunk = if self.loop_enabled
                && self.loop_end > self.loop_start
                && self.playhead < self.loop_end
            {
                let dist = (self.loop_end.0 - self.playhead.0) as usize;
                remaining.min(dist.max(1))
            } else {
                remaining
            };

            let (sub_in_l, sub_in_r) = if has_live_input {
                (
                    &in_l[rendered..rendered + chunk],
                    &in_r[rendered..rendered + chunk],
                )
            } else {
                (&[][..], &[][..])
            };

            self.render_subblock(
                sub_in_l,
                sub_in_r,
                &mut out_l[rendered..rendered + chunk],
                &mut out_r[rendered..rendered + chunk],
            );

            self.playhead = Samples(self.playhead.0 + chunk as u64);
            if self.loop_enabled
                && self.loop_end > self.loop_start
                && self.playhead >= self.loop_end
            {
                self.playhead = self.loop_start;
            }

            rendered += chunk;
        }

        self.finish_master_block(&mut out_l[..n], &mut out_r[..n]);
    }

    #[allow(clippy::too_many_arguments)]
    fn process_track_fx_and_mix(
        track: &mut Track,
        scratch_l: &mut [f32],
        scratch_r: &mut [f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
        sample_rate: f32,
        is_inspected: bool,
        analyzer: &mut SpectrumAnalyzer,
        any_solo: bool,
        mut has_signal: bool,
    ) {
        let n = scratch_l.len();
        let inv_n = 1.0 / (n as f32);
        let audible = if any_solo { track.solo } else { !track.muted };
        let (pan_l, pan_r) = track.pan.stereo_gains();
        let target_l = if audible {
            track.gain_target.0 * pan_l
        } else {
            0.0
        };
        let target_r = if audible {
            track.gain_target.0 * pan_r
        } else {
            0.0
        };

        for slot in track.fx_order {
            match slot {
                FxKind::Eq => {
                    if is_inspected {
                        analyzer.push_pre(scratch_l, scratch_r);
                    }
                    if track.eq.is_processing() && (has_signal || track.eq.has_tail()) {
                        track.eq.process_block(scratch_l, scratch_r, sample_rate);
                        has_signal = true;
                    }
                    if is_inspected {
                        analyzer.push_post(scratch_l, scratch_r);
                    }
                }
                FxKind::Comp => {
                    if track.comp.is_processing() && (has_signal || track.comp.has_tail()) {
                        track.comp.process_block(scratch_l, scratch_r, sample_rate);
                        has_signal = true;
                    } else {
                        track.comp.decay_meters();
                    }
                }
                FxKind::Air => {
                    if track.air.is_processing() && (has_signal || track.air.has_tail()) {
                        track.air.process_block(scratch_l, scratch_r, sample_rate);
                        has_signal = true;
                    } else {
                        track.air.decay_meters();
                    }
                }
                FxKind::Tune => {
                    if track.tune.is_processing() && (has_signal || track.tune.has_tail()) {
                        track.tune.process_block(scratch_l, scratch_r, sample_rate);
                        has_signal = true;
                    } else {
                        track.tune.decay_meters();
                    }
                }
                FxKind::Limiter => {
                    if track.limiter.is_processing() && (has_signal || track.limiter.has_tail()) {
                        track
                            .limiter
                            .process_block(scratch_l, scratch_r, sample_rate);
                        has_signal = true;
                    } else {
                        track.limiter.decay_meters();
                    }
                }
                FxKind::DeEsser => {
                    if track.deesser.is_processing() && (has_signal || track.deesser.has_tail()) {
                        track
                            .deesser
                            .process_block(scratch_l, scratch_r, sample_rate);
                        has_signal = true;
                    } else {
                        track.deesser.decay_meters();
                    }
                }
            }
        }

        let next_l = track.gain_l_smooth + (target_l - track.gain_l_smooth) * 0.35;
        let next_r = track.gain_r_smooth + (target_r - track.gain_r_smooth) * 0.35;

        if has_signal {
            apply_gain_ramp(scratch_l, track.gain_l_smooth, next_l);
            apply_gain_ramp(scratch_r, track.gain_r_smooth, next_r);

            let (pl, sql) = peak_and_sum_sq(scratch_l);
            let (pr, sqr) = peak_and_sum_sq(scratch_r);
            track.peak_l = pl.max(track.peak_l * 0.85);
            track.peak_r = pr.max(track.peak_r * 0.85);
            track.rms_l = (sql * inv_n).sqrt();
            track.rms_r = (sqr * inv_n).sqrt();

            mix_add_gain(out_l, scratch_l, 1.0);
            mix_add_gain(out_r, scratch_r, 1.0);
        } else {
            track.decay_meters();
        }

        track.gain_l_smooth = next_l;
        track.gain_r_smooth = next_r;
    }

    fn finish_master_block(&mut self, out_l: &mut [f32], out_r: &mut [f32]) {
        let n = out_l.len();
        // Master FX chain in user-chosen slot order + spectrum analysis + gain ramp + metering.
        let inspect_master = self.analyzer.target() == AnalyzerTarget::Master;
        for slot in self.master_fx_order {
            match slot {
                FxKind::Eq => {
                    if inspect_master {
                        self.analyzer.push_pre(out_l, out_r);
                    }
                    if self.master_eq.is_processing() {
                        self.master_eq.process_block(out_l, out_r, self.sample_rate);
                    }
                    if inspect_master {
                        self.analyzer.push_post(out_l, out_r);
                    }
                }
                FxKind::Comp => {
                    if self.master_comp.is_processing() {
                        self.master_comp
                            .process_block(out_l, out_r, self.sample_rate);
                    } else {
                        self.master_comp.decay_meters();
                    }
                }
                FxKind::Air => {
                    if self.master_air.is_processing() {
                        self.master_air
                            .process_block(out_l, out_r, self.sample_rate);
                    } else {
                        self.master_air.decay_meters();
                    }
                }
                FxKind::Tune => {
                    if self.master_tune.is_processing() {
                        self.master_tune
                            .process_block(out_l, out_r, self.sample_rate);
                    } else {
                        self.master_tune.decay_meters();
                    }
                }
                FxKind::Limiter => {
                    if self.master_limiter.is_processing() {
                        self.master_limiter
                            .process_block(out_l, out_r, self.sample_rate);
                    } else {
                        self.master_limiter.decay_meters();
                    }
                }
                FxKind::DeEsser => {
                    if self.master_deesser.is_processing() {
                        self.master_deesser
                            .process_block(out_l, out_r, self.sample_rate);
                    } else {
                        self.master_deesser.decay_meters();
                    }
                }
            }
        }
        self.analyzer.tick();

        let target = self.master_gain_target.0;
        let next = self.master_gain_smooth + (target - self.master_gain_smooth) * 0.35;
        apply_gain_ramp(out_l, self.master_gain_smooth, next);
        apply_gain_ramp(out_r, self.master_gain_smooth, next);
        self.master_gain_smooth = next;

        let (pl, sql) = peak_and_sum_sq(out_l);
        let (pr, sqr) = peak_and_sum_sq(out_r);
        let inv_n = 1.0 / (n as f32);
        self.master_peak_l = pl.max(self.master_peak_l * 0.85);
        self.master_peak_r = pr.max(self.master_peak_r * 0.85);
        self.master_rms_l = (sql * inv_n).sqrt();
        self.master_rms_r = (sqr * inv_n).sqrt();
    }

    fn render_subblock(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) {
        let n = out_l.len();
        let block_start = self.playhead.0;
        let block_end = block_start + n as u64;
        let any_solo = self.tracks.iter().any(|t| t.active && t.solo);
        let has_input = in_l.len() >= n && in_r.len() >= n;

        let analyzer_target = self.analyzer.target();

        for (track_idx, track) in self.tracks.iter_mut().enumerate() {
            if !track.active {
                track.decay_meters();
                track.comp.decay_meters();
                track.air.decay_meters();
                track.tune.decay_meters();
                track.limiter.decay_meters();
                track.deesser.decay_meters();
                continue;
            }

            self.scratch_l[..n].fill(0.0);
            self.scratch_r[..n].fill(0.0);
            let mut has_signal = false;

            if has_input && self.monitor_track == Some(track_idx) {
                mix_add_gain(&mut self.scratch_l[..n], &in_l[..n], 1.0);
                mix_add_gain(&mut self.scratch_r[..n], &in_r[..n], 1.0);
                has_signal = true;
            }

            for clip in &track.clips {
                let clip_start = clip.start_sample.0;
                let clip_end = clip_start.saturating_add(clip.length_samples.0);
                if clip_end <= block_start || clip_start >= block_end {
                    continue;
                }
                let Some(Some(asset)) = self.assets.get(clip.asset_id) else {
                    continue;
                };
                let asset_len = asset.len() as u64;
                if asset_len == 0 {
                    continue;
                }

                let overlap_start = block_start.max(clip_start);
                let overlap_end = block_end.min(clip_end);
                let dst_offset = (overlap_start - block_start) as usize;
                let src_start = clip.offset_sample.0 + (overlap_start - clip_start);
                if src_start >= asset_len {
                    continue;
                }
                let count = ((overlap_end - overlap_start).min(asset_len - src_start)) as usize;
                if count == 0 {
                    continue;
                }
                let src_off = src_start as usize;
                let g = clip.gain.0;
                let clip_len = clip.length_samples.0;
                let fi = clip.fade_in_samples.0.min(clip_len);
                let fo = clip.fade_out_samples.0.min(clip_len.saturating_sub(fi));
                let fade_out_start = clip_len - fo;
                let rel_start = overlap_start - clip_start;
                let rel_end = rel_start + count as u64;

                if rel_start >= fi && rel_end <= fade_out_start {
                    mix_add_gain(
                        &mut self.scratch_l[dst_offset..dst_offset + count],
                        &asset.left[src_off..src_off + count],
                        g,
                    );
                    mix_add_gain(
                        &mut self.scratch_r[dst_offset..dst_offset + count],
                        &asset.right[src_off..src_off + count],
                        g,
                    );
                } else {
                    let fi_end = if rel_start < fi {
                        count.min((fi - rel_start) as usize)
                    } else {
                        0
                    };
                    if fi_end > 0 {
                        let inv_fi = FRAC_PI_2 / (fi as f32);
                        for k in 0..fi_end {
                            let env = (((rel_start + k as u64) as f32 + 0.5) * inv_fi).sin() * g;
                            self.scratch_l[dst_offset + k] += asset.left[src_off + k] * env;
                            self.scratch_r[dst_offset + k] += asset.right[src_off + k] * env;
                        }
                    }

                    let fo_start = if rel_end > fade_out_start {
                        if fade_out_start > rel_start {
                            (fade_out_start - rel_start) as usize
                        } else {
                            0
                        }
                    } else {
                        count
                    };
                    let mid_start = fi_end;
                    let mid_end = fo_start.max(mid_start).min(count);
                    if mid_end > mid_start {
                        let m_len = mid_end - mid_start;
                        mix_add_gain(
                            &mut self.scratch_l
                                [dst_offset + mid_start..dst_offset + mid_start + m_len],
                            &asset.left[src_off + mid_start..src_off + mid_start + m_len],
                            g,
                        );
                        mix_add_gain(
                            &mut self.scratch_r
                                [dst_offset + mid_start..dst_offset + mid_start + m_len],
                            &asset.right[src_off + mid_start..src_off + mid_start + m_len],
                            g,
                        );
                    }

                    if fo_start < count && fo > 0 {
                        let inv_fo = FRAC_PI_2 / (fo as f32);
                        for k in fo_start..count {
                            let rem = clip_len - (rel_start + k as u64);
                            let env = (((rem as f32) - 0.5) * inv_fo).sin() * g;
                            self.scratch_l[dst_offset + k] += asset.left[src_off + k] * env;
                            self.scratch_r[dst_offset + k] += asset.right[src_off + k] * env;
                        }
                    }
                }
                has_signal = true;
            }

            let is_inspected = analyzer_target == AnalyzerTarget::Track(track_idx);
            Self::process_track_fx_and_mix(
                track,
                &mut self.scratch_l[..n],
                &mut self.scratch_r[..n],
                out_l,
                out_r,
                self.sample_rate,
                is_inspected,
                &mut self.analyzer,
                any_solo,
                has_signal,
            );
        }

        if self.metronome_enabled {
            self.render_metronome(out_l, out_r, block_start);
        }
    }

    fn render_metronome(&self, out_l: &mut [f32], out_r: &mut [f32], block_start: u64) {
        let samples_per_beat = ((self.sample_rate as f64) * 60.0 / (self.bpm as f64))
            .round()
            .max(1.0) as u64;
        let click_len = (self.sample_rate * 0.018) as u64; // 18 ms crisp click
        let inv_sr = 1.0 / self.sample_rate;

        for i in 0..out_l.len() {
            let pos = block_start + i as u64;
            let in_beat = pos % samples_per_beat;
            if in_beat < click_len {
                let beat_index = pos / samples_per_beat;
                let freq = if beat_index.is_multiple_of(4) {
                    1200.0_f32
                } else {
                    800.0_f32
                };
                let t = (in_beat as f32) * inv_sr;
                let env = (-t * 220.0).exp();
                let click = (TAU * freq * t).sin() * env * 0.28;
                out_l[i] += click;
                out_r[i] += click;
            }
        }
    }
}
