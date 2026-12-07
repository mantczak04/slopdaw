import { CmdKind, CommandRingReader, TELEMETRY_LEN } from "./sab";

// Minimal AudioWorkletGlobalScope declarations so tsconfig stays clean without DOM/Worklet conflicts.
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}
declare function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void;
declare const sampleRate: number;

interface EngineWasmExports {
  memory: WebAssembly.Memory;
  engine_init(sr: number): void;
  engine_out_l_ptr(): number;
  engine_out_r_ptr(): number;
  engine_telemetry_ptr(): number;
  engine_telemetry_len(): number;
  engine_alloc_f32(len: number): number;
  engine_free_f32(ptr: number, len: number): void;
  engine_load_asset(assetId: number, leftPtr: number, rightPtr: number, len: number): number;
  engine_free_asset(assetId: number): void;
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
  ): number;
  engine_remove_clip(trackId: number, clipId: number): void;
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
  engine_set_analyzer_target(targetId: number): void;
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
  engine_set_fx_order(targetId: number, compBeforeEq: number): void;
  engine_process(numSamples: number): void;
}

type WorkletMessage =
  | { type: "init"; wasmBytes: ArrayBuffer; cmdSab: SharedArrayBuffer; telemetrySab: SharedArrayBuffer }
  | { type: "loadAsset"; assetId: number; left: Float32Array; right: Float32Array }
  | { type: "freeAsset"; assetId: number };

class SlopdawWorkletProcessor extends AudioWorkletProcessor {
  private wasm: EngineWasmExports | null = null;
  private cmdReader: CommandRingReader | null = null;
  private telemetrySab: Float32Array | null = null;
  private outLView: Float32Array | null = null;
  private outRView: Float32Array | null = null;
  private telemetryWasmView: Float32Array | null = null;
  private cachedBuffer: ArrayBuffer | null = null;
  private readonly dispatchBound: (kind: number, base: number, u32: Uint32Array, f32: Float32Array) => void;

  constructor() {
    super();
    this.dispatchBound = this.dispatchCommand.bind(this);
    this.port.onmessage = (ev: MessageEvent<WorkletMessage>) => {
      void this.handleMessage(ev.data);
    };
  }

  private async handleMessage(msg: WorkletMessage): Promise<void> {
    if (msg.type === "init") {
      const instantiated = await WebAssembly.instantiate(msg.wasmBytes, {});
      const exports = instantiated.instance.exports as unknown as EngineWasmExports;
      exports.engine_init(sampleRate);
      this.wasm = exports;
      this.cmdReader = new CommandRingReader(msg.cmdSab);
      this.telemetrySab = new Float32Array(msg.telemetrySab);
      this.refreshViews();
      this.port.postMessage({ type: "ready", sampleRate });
      return;
    }

    if (!this.wasm) return;

    if (msg.type === "loadAsset") {
      const len = Math.min(msg.left.length, msg.right.length);
      const leftPtr = this.wasm.engine_alloc_f32(len);
      const rightPtr = this.wasm.engine_alloc_f32(len);
      const mem = new Float32Array(this.wasm.memory.buffer);
      mem.set(msg.left.subarray(0, len), leftPtr >>> 2);
      mem.set(msg.right.subarray(0, len), rightPtr >>> 2);
      this.wasm.engine_load_asset(msg.assetId, leftPtr, rightPtr, len);
      this.wasm.engine_free_f32(leftPtr, len);
      this.wasm.engine_free_f32(rightPtr, len);
      this.refreshViews();
      this.port.postMessage({ type: "assetLoaded", assetId: msg.assetId });
      return;
    }

    if (msg.type === "freeAsset") {
      this.wasm.engine_free_asset(msg.assetId);
    }
  }

  private refreshViews(): void {
    if (!this.wasm) return;
    const buf = this.wasm.memory.buffer;
    this.cachedBuffer = buf;
    this.outLView = new Float32Array(buf, this.wasm.engine_out_l_ptr(), 128);
    this.outRView = new Float32Array(buf, this.wasm.engine_out_r_ptr(), 128);
    this.telemetryWasmView = new Float32Array(buf, this.wasm.engine_telemetry_ptr(), TELEMETRY_LEN);
  }

  private dispatchCommand(kind: number, b: number, u: Uint32Array, f: Float32Array): void {
    const w = this.wasm;
    if (!w) return;
    switch (kind) {
      case CmdKind.SetPlaying:
        w.engine_set_playing(u[b + 1] ?? 0);
        break;
      case CmdKind.Seek:
        w.engine_seek(u[b + 1] ?? 0, u[b + 2] ?? 0);
        break;
      case CmdKind.SetBpm:
        w.engine_set_bpm(f[b + 1] ?? 120);
        break;
      case CmdKind.SetLoop:
        w.engine_set_loop(u[b + 1] ?? 0, u[b + 2] ?? 0, u[b + 3] ?? 0, u[b + 4] ?? 0, u[b + 5] ?? 0);
        break;
      case CmdKind.SetMetronome:
        w.engine_set_metronome(u[b + 1] ?? 0);
        break;
      case CmdKind.SetMasterGainDb:
        w.engine_set_master_gain_db(f[b + 1] ?? 0);
        break;
      case CmdKind.SetTrackActive:
        w.engine_set_track_active(u[b + 1] ?? 0, u[b + 2] ?? 0);
        break;
      case CmdKind.SetTrackGainDb:
        w.engine_set_track_gain_db(u[b + 1] ?? 0, f[b + 2] ?? 0);
        break;
      case CmdKind.SetTrackPan:
        w.engine_set_track_pan(u[b + 1] ?? 0, f[b + 2] ?? 0);
        break;
      case CmdKind.SetTrackMute:
        w.engine_set_track_mute(u[b + 1] ?? 0, u[b + 2] ?? 0);
        break;
      case CmdKind.SetTrackSolo:
        w.engine_set_track_solo(u[b + 1] ?? 0, u[b + 2] ?? 0);
        break;
      case CmdKind.UpsertClip:
        w.engine_upsert_clip(
          u[b + 1] ?? 0,
          u[b + 2] ?? 0,
          u[b + 3] ?? 0,
          u[b + 4] ?? 0,
          u[b + 5] ?? 0,
          u[b + 6] ?? 0,
          u[b + 7] ?? 0,
          u[b + 8] ?? 0,
          u[b + 9] ?? 0,
          f[b + 10] ?? 0,
        );
        break;
      case CmdKind.RemoveClip:
        w.engine_remove_clip(u[b + 1] ?? 0, u[b + 2] ?? 0);
        break;
      case CmdKind.SetEqEnabled:
        w.engine_set_eq_enabled(u[b + 1] ?? 0, u[b + 2] ?? 0);
        break;
      case CmdKind.SetEqOutputGain:
        w.engine_set_eq_output_gain_db(u[b + 1] ?? 0, f[b + 2] ?? 0);
        break;
      case CmdKind.SetEqBand:
        w.engine_set_eq_band(
          u[b + 1] ?? 0,
          u[b + 2] ?? 0,
          u[b + 3] ?? 0,
          u[b + 4] ?? 0,
          u[b + 5] ?? 0,
          u[b + 6] ?? 0,
          f[b + 7] ?? 1000,
          f[b + 8] ?? 0,
          f[b + 9] ?? Math.SQRT1_2,
        );
        break;
      case CmdKind.SetAnalyzerTarget:
        w.engine_set_analyzer_target(u[b + 1] ?? 0);
        break;
      case CmdKind.SetCompParams:
        w.engine_set_comp_params(
          u[b + 1] ?? 0,
          u[b + 2] ?? 1,
          u[b + 3] ?? 0,
          u[b + 4] ?? 0,
          f[b + 5] ?? 0,
          f[b + 6] ?? 40,
          f[b + 7] ?? 100,
          f[b + 8] ?? 1,
        );
        break;
      case CmdKind.SetFxOrder:
        w.engine_set_fx_order(u[b + 1] ?? 0, u[b + 2] ?? 0);
        break;
    }
  }

  override process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const outBus = outputs[0];
    if (!outBus || outBus.length === 0) return true;
    const outL = outBus[0];
    const outR = outBus[1];
    if (!outL) return true;

    const w = this.wasm;
    if (!w || !this.cmdReader || !this.telemetrySab) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    // Refresh views only if WASM linear memory grew off-RT.
    if (this.cachedBuffer !== w.memory.buffer) {
      this.refreshViews();
    }

    this.cmdReader.drain(this.dispatchBound);

    const n = outL.length;
    w.engine_process(n);

    const srcL = this.outLView;
    const srcR = this.outRView;
    if (srcL && srcR) {
      for (let i = 0; i < n; i++) {
        outL[i] = srcL[i] ?? 0;
      }
      if (outR) {
        for (let i = 0; i < n; i++) {
          outR[i] = srcR[i] ?? 0;
        }
      }
    }

    const srcTel = this.telemetryWasmView;
    if (srcTel) {
      for (let i = 0; i < TELEMETRY_LEN; i++) {
        this.telemetrySab[i] = srcTel[i] ?? 0;
      }
    }

    return true;
  }
}

registerProcessor("slopdaw-processor", SlopdawWorkletProcessor);
