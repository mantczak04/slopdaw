import type { TrackAirState } from "../audio/airPresets";
import type { TrackCompState } from "../audio/compPresets";
import type { TrackDeEsserState } from "../audio/deesserPresets";
import type { TrackEqState } from "../audio/eqMath";
import type { TrackLimiterState } from "../audio/limiterPresets";
import { MASTER_TRACK_ID, splitU64 } from "../audio/sab";
import { packTuneFlags, type TrackTuneState } from "../audio/tunePresets";
import { encodeStereoWav, type WavBitDepth } from "../audio/wavEncode";
import type { FxPluginId, ProjectSnapshot } from "../state/project";

interface RenderWasmExports {
  memory: WebAssembly.Memory;
  engine_init(sr: number): void;
  engine_out_l_ptr(): number;
  engine_out_r_ptr(): number;
  engine_alloc_f32(len: number): number;
  engine_free_f32(ptr: number, len: number): void;
  engine_load_asset(assetId: number, leftPtr: number, rightPtr: number, len: number): number;
  engine_set_playing(playing: number): void;
  engine_seek(posLo: number, posHi: number): void;
  engine_set_bpm(bpm: number): void;
  engine_set_loop(enabled: number, sLo: number, sHi: number, eLo: number, eHi: number): void;
  engine_set_metronome(enabled: number): void;
  engine_set_master_gain_db(db: number): void;
  engine_set_track_active(trackId: number, active: number): void;
  engine_set_track_gain_db(trackId: number, db: number): void;
  engine_set_track_pan(trackId: number, pan: number): void;
  engine_set_track_mute(trackId: number, muted: number): void;
  engine_set_track_solo(trackId: number, solo: number): void;
  engine_upsert_clip(
    trackId: number,
    clipId: number,
    assetId: number,
    stLo: number,
    stHi: number,
    ofLo: number,
    ofHi: number,
    lnLo: number,
    lnHi: number,
    gainDb: number,
    fadeInSamples: number,
    fadeOutSamples: number,
  ): number;
  engine_set_eq_enabled(targetId: number, enabled: number): void;
  engine_set_eq_output_gain_db(targetId: number, db: number): void;
  engine_set_eq_band(
    targetId: number,
    bandIdx: number,
    enabled: number,
    bypassed: number,
    filterType: number,
    slope: number,
    freqHz: number,
    gainDb: number,
    q: number,
  ): void;
  engine_set_comp_params(
    targetId: number,
    enabled: number,
    limitMode: number,
    analogMode: number,
    peakReduction: number,
    gain: number,
    hiFreq: number,
    mix: number,
  ): void;
  engine_set_air_params(
    targetId: number,
    enabled: number,
    midAir: number,
    highAir: number,
    trimDb: number,
  ): void;
  engine_set_tune_params(
    targetId: number,
    flags: number,
    retuneSpeedMs: number,
    flexTune: number,
    humanize: number,
    naturalVibrato: number,
    transpose: number,
    detuneHz: number,
    throat: number,
    mix: number,
  ): void;
  engine_set_limiter_params(
    targetId: number,
    enabled: number,
    gainDb: number,
    ceilingDb: number,
    releaseMs: number,
    autoRelease: number,
  ): void;
  engine_set_deesser_params(
    targetId: number,
    enabled: number,
    mode: number,
    bandMode: number,
    thresholdDb: number,
    rangeDb: number,
    minFreqHz: number,
    maxFreqHz: number,
    lookahead: number,
    audition: number,
  ): void;
  engine_set_fx_order(targetId: number, packedLo: number, packedHi: number): void;
  engine_process(numSamples: number): void;
}

export interface OfflineRenderRequest {
  readonly type: "render";
  readonly sampleRate: number;
  readonly startSample: number;
  readonly endSample: number;
  readonly bitDepth: WavBitDepth;
  readonly normalize: boolean;
  readonly snapshot: ProjectSnapshot;
  readonly assets: readonly { id: number; left: Float32Array; right: Float32Array }[];
}

const FX_CODE: Record<FxPluginId, number> = {
  eq: 1,
  comp: 2,
  air: 3,
  tune: 4,
  limiter: 5,
  deesser: 6,
};
const FX_DEFAULT_IDS: readonly FxPluginId[] = ["tune", "eq", "deesser", "comp", "air", "limiter"];

function packFxOrder(chain: readonly FxPluginId[]): [number, number] {
  const ordered: FxPluginId[] = [];
  for (const id of chain) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  for (const id of FX_DEFAULT_IDS) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  const lo =
    ((FX_CODE[ordered[0]!] ?? 4) |
      ((FX_CODE[ordered[1]!] ?? 1) << 8) |
      ((FX_CODE[ordered[2]!] ?? 6) << 16) |
      ((FX_CODE[ordered[3]!] ?? 2) << 24)) >>>
    0;
  const hi = ((FX_CODE[ordered[4]!] ?? 3) | ((FX_CODE[ordered[5]!] ?? 5) << 8)) >>> 0;
  return [lo, hi];
}

function applyEq(w: RenderWasmExports, targetId: number, eq: TrackEqState): void {
  w.engine_set_eq_enabled(targetId, eq.enabled ? 1 : 0);
  w.engine_set_eq_output_gain_db(targetId, eq.outputGainDb);
  for (const b of eq.bands) {
    w.engine_set_eq_band(
      targetId,
      b.index,
      b.enabled ? 1 : 0,
      b.bypassed ? 1 : 0,
      b.filterType,
      b.slope,
      b.freqHz,
      b.gainDb,
      b.q,
    );
  }
}

function applyComp(w: RenderWasmExports, targetId: number, comp: TrackCompState): void {
  w.engine_set_comp_params(
    targetId,
    comp.enabled ? 1 : 0,
    comp.mode,
    comp.analog,
    comp.peakReduction,
    comp.gain,
    comp.hiFreq,
    comp.mix * 0.01,
  );
}

function applyAir(w: RenderWasmExports, targetId: number, air: TrackAirState): void {
  w.engine_set_air_params(targetId, air.enabled ? 1 : 0, air.midAir, air.highAir, air.trimDb);
}

function applyTune(w: RenderWasmExports, targetId: number, tune: TrackTuneState): void {
  w.engine_set_tune_params(
    targetId,
    packTuneFlags(tune),
    tune.retuneSpeedMs,
    tune.flexTune,
    tune.humanize,
    tune.naturalVibrato,
    tune.transpose,
    tune.detuneHz,
    tune.throat,
    tune.mix * 0.01,
  );
}

function applyLimiter(w: RenderWasmExports, targetId: number, lim: TrackLimiterState): void {
  w.engine_set_limiter_params(
    targetId,
    lim.enabled ? 1 : 0,
    lim.gainDb,
    lim.ceilingDb,
    lim.releaseMs,
    lim.autoRelease ? 1 : 0,
  );
}

function applyDeEsser(w: RenderWasmExports, targetId: number, ds: TrackDeEsserState): void {
  w.engine_set_deesser_params(
    targetId,
    ds.enabled ? 1 : 0,
    ds.mode,
    ds.bandMode,
    ds.thresholdDb,
    ds.rangeDb,
    ds.minFreqHz,
    ds.maxFreqHz,
    ds.lookahead ? 1 : 0,
    0, // Never bounce soloed sidechain audition into offline WAV export
  );
}

async function runOfflineRender(req: OfflineRenderRequest): Promise<void> {
  const t0 = performance.now();
  const totalFrames = Math.max(0, Math.round(req.endSample - req.startSample));
  if (totalFrames <= 0) {
    self.postMessage({ type: "error", message: "Render range is empty" });
    return;
  }

  const resp = await fetch("/wasm/engine_wasm.wasm");
  if (!resp.ok) {
    self.postMessage({ type: "error", message: `Failed to fetch WASM engine (${resp.status})` });
    return;
  }
  const wasmBytes = await resp.arrayBuffer();
  const instantiated = await WebAssembly.instantiate(wasmBytes, {});
  const w = instantiated.instance.exports as unknown as RenderWasmExports;

  w.engine_init(req.sampleRate);

  for (const asset of req.assets) {
    const len = Math.min(asset.left.length, asset.right.length);
    if (len <= 0) continue;
    const leftPtr = w.engine_alloc_f32(len);
    const rightPtr = w.engine_alloc_f32(len);
    const mem = new Float32Array(w.memory.buffer);
    mem.set(asset.left.subarray(0, len), leftPtr >>> 2);
    mem.set(asset.right.subarray(0, len), rightPtr >>> 2);
    w.engine_load_asset(asset.id, leftPtr, rightPtr, len);
    w.engine_free_f32(leftPtr, len);
    w.engine_free_f32(rightPtr, len);
  }

  const snap = req.snapshot;
  w.engine_set_bpm(snap.bpm);
  w.engine_set_loop(0, 0, 0, 0, 0);
  w.engine_set_metronome(0);
  w.engine_set_master_gain_db(snap.masterGainDb);
  applyEq(w, MASTER_TRACK_ID, snap.masterEq);
  applyComp(w, MASTER_TRACK_ID, snap.masterComp);
  applyAir(w, MASTER_TRACK_ID, snap.masterAir);
  applyTune(w, MASTER_TRACK_ID, snap.masterTune);
  applyLimiter(w, MASTER_TRACK_ID, snap.masterLimiter);
  if (snap.masterDeEsser) applyDeEsser(w, MASTER_TRACK_ID, snap.masterDeEsser);
  const [mLo, mHi] = packFxOrder(snap.masterFxChain);
  w.engine_set_fx_order(MASTER_TRACK_ID, mLo, mHi);

  for (const t of snap.tracks) {
    w.engine_set_track_active(t.id, 1);
    w.engine_set_track_gain_db(t.id, t.gainDb);
    w.engine_set_track_pan(t.id, t.pan);
    w.engine_set_track_mute(t.id, t.muted ? 1 : 0);
    w.engine_set_track_solo(t.id, t.solo ? 1 : 0);
    applyEq(w, t.id, t.eq);
    applyComp(w, t.id, t.comp);
    applyAir(w, t.id, t.air);
    applyTune(w, t.id, t.tune);
    applyLimiter(w, t.id, t.limiter);
    if (t.deesser) applyDeEsser(w, t.id, t.deesser);
    const [tLo, tHi] = packFxOrder(t.fxChain);
    w.engine_set_fx_order(t.id, tLo, tHi);
    for (const clip of t.clips) {
      const [stLo, stHi] = splitU64(clip.startSample);
      const [ofLo, ofHi] = splitU64(clip.offsetSample);
      const [lnLo, lnHi] = splitU64(clip.lengthSamples);
      w.engine_upsert_clip(
        t.id,
        clip.id,
        clip.assetId,
        stLo,
        stHi,
        ofLo,
        ofHi,
        lnLo,
        lnHi,
        clip.gainDb,
        clip.fadeInSamples >>> 0,
        clip.fadeOutSamples >>> 0,
      );
    }
  }

  const [seekLo, seekHi] = splitU64(req.startSample);
  w.engine_seek(seekLo, seekHi);
  w.engine_set_playing(1);

  const outL = new Float32Array(totalFrames);
  const outR = new Float32Array(totalFrames);

  let wasmBuf = w.memory.buffer;
  let blockL = new Float32Array(wasmBuf, w.engine_out_l_ptr(), 128);
  let blockR = new Float32Array(wasmBuf, w.engine_out_r_ptr(), 128);

  let rendered = 0;
  let peak = 0;
  let lastProgressAt = 0;

  while (rendered < totalFrames) {
    const chunk = Math.min(128, totalFrames - rendered);
    w.engine_process(chunk);
    if (w.memory.buffer !== wasmBuf) {
      wasmBuf = w.memory.buffer;
      blockL = new Float32Array(wasmBuf, w.engine_out_l_ptr(), 128);
      blockR = new Float32Array(wasmBuf, w.engine_out_r_ptr(), 128);
    }
    for (let i = 0; i < chunk; i++) {
      const l = blockL[i] ?? 0;
      const r = blockR[i] ?? 0;
      outL[rendered + i] = l;
      outR[rendered + i] = r;
      const al = Math.abs(l);
      const ar = Math.abs(r);
      if (al > peak) peak = al;
      if (ar > peak) peak = ar;
    }
    rendered += chunk;
    if (rendered - lastProgressAt >= 65_536 || rendered === totalFrames) {
      lastProgressAt = rendered;
      self.postMessage({ type: "progress", progress: (rendered / totalFrames) * 0.92 });
    }
  }

  if (req.normalize && peak > 1e-6) {
    const targetPeak = Math.pow(10, -0.3 / 20); // -0.3 dBFS
    const scale = targetPeak / peak;
    for (let i = 0; i < totalFrames; i++) {
      outL[i] = (outL[i] ?? 0) * scale;
      outR[i] = (outR[i] ?? 0) * scale;
    }
    peak = targetPeak;
  }

  self.postMessage({ type: "progress", progress: 0.95 });
  const wavBuffer = encodeStereoWav(outL, outR, req.sampleRate, req.bitDepth);
  const renderMs = Math.max(1, performance.now() - t0);
  const durationSec = totalFrames / req.sampleRate;
  const realtimeFactor = durationSec / (renderMs / 1000);
  const peakDb = peak > 1e-7 ? 20 * Math.log10(peak) : -120;

  self.postMessage(
    {
      type: "done",
      wavBuffer,
      peakDb,
      durationSec,
      renderMs,
      realtimeFactor,
    },
    { transfer: [wavBuffer] },
  );
}

self.onmessage = (ev: MessageEvent<OfflineRenderRequest>) => {
  if (ev.data.type === "render") {
    runOfflineRender(ev.data).catch((err) => {
      self.postMessage({ type: "error", message: String(err) });
    });
  }
};
