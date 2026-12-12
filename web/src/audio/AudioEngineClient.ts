import workletUrl from "./worklet?worker&url";
import RecordWorker from "../workers/recordWorker?worker";
import { buildPeakPyramid, type PeakPyramid } from "./peaks";
import {
  CommandRingWriter,
  createCommandRingBuffer,
  createRecRingBuffer,
  createTelemetryBuffer,
  MONITOR_TRACK_NONE,
} from "./sab";

const MAX_ASSETS = 128;

export type MicChannelMode = 0 | 1 | 2; // 0 = Mono Ch 1, 1 = Mono Ch 2, 2 = Stereo

export interface MicDeviceInfo {
  readonly deviceId: string;
  readonly label: string;
}

export interface RecordingResult {
  readonly left: Float32Array;
  readonly right: Float32Array;
  readonly totalFrames: number;
  readonly droppedFrames: number;
  readonly opfs: boolean;
}

export interface DecodedAsset {
  readonly id: number;
  readonly name: string;
  readonly sampleRate: number;
  readonly lengthSamples: number;
  readonly peaks: PeakPyramid;
}

export class AudioEngineClient {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private readonly cmdSab: SharedArrayBuffer;
  private readonly telemetrySab: SharedArrayBuffer;
  private readonly recSab: SharedArrayBuffer;
  readonly commands: CommandRingWriter;
  readonly telemetry: Float32Array;
  private recWorker: Worker | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private onRecPeaks: ((peaks: Float32Array, totalFrames: number) => void) | null = null;
  private nextAssetId = 0;
  private readonly freeAssetIds: number[] = [];
  private initPromise: Promise<void> | null = null;
  onAssetPcm: ((assetId: number, left: Float32Array, right: Float32Array) => void) | null = null;
  sampleRate = 48_000;

  constructor() {
    this.cmdSab = createCommandRingBuffer();
    this.telemetrySab = createTelemetryBuffer();
    this.recSab = createRecRingBuffer();
    this.commands = new CommandRingWriter(this.cmdSab);
    this.telemetry = new Float32Array(this.telemetrySab);
  }

  async ensureStarted(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initInternal();
    }
    await this.initPromise;
    if (this.ctx && this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
  }

  private async initInternal(): Promise<void> {
    const ctx = new AudioContext({ latencyHint: "interactive" });
    this.ctx = ctx;
    this.sampleRate = ctx.sampleRate;

    const [wasmResp] = await Promise.all([
      fetch("/wasm/engine_wasm.wasm"),
      ctx.audioWorklet.addModule(workletUrl),
    ]);
    if (!wasmResp.ok) {
      throw new Error(`Failed to load WASM engine (${wasmResp.status})`);
    }
    const wasmBytes = await wasmResp.arrayBuffer();

    const node = new AudioWorkletNode(ctx, "slopdaw-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
    });
    node.connect(ctx.destination);
    this.node = node;

    await new Promise<void>((resolve) => {
      const onMsg = (ev: MessageEvent<{ type: string; sampleRate?: number }>) => {
        if (ev.data.type === "ready") {
          node.port.removeEventListener("message", onMsg);
          if (ev.data.sampleRate) {
            this.sampleRate = ev.data.sampleRate;
          }
          resolve();
        }
      };
      node.port.addEventListener("message", onMsg);
      node.port.start();
      node.port.postMessage(
        {
          type: "init",
          wasmBytes,
          cmdSab: this.cmdSab,
          telemetrySab: this.telemetrySab,
          recSab: this.recSab,
        },
        [wasmBytes],
      );
    });
  }

  private ensureRecordWorker(): Worker {
    if (!this.recWorker) {
      const worker = new RecordWorker();
      worker.postMessage({ type: "init", recSab: this.recSab });
      this.recWorker = worker;
    }
    return this.recWorker;
  }

  async listMicDevices(): Promise<MicDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    let idx = 1;
    return devices
      .filter((d) => d.kind === "audioinput")
      .map((d) => ({
        deviceId: d.deviceId,
        label: d.label || `Microphone ${idx++}`,
      }));
  }

  async enableMic(deviceId?: string): Promise<MicDeviceInfo[]> {
    await this.ensureStarted();
    const ctx = this.ctx!;
    const node = this.node!;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is not supported in this browser");
    }

    this.disconnectMicStream();

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
      sampleRate: { ideal: this.sampleRate },
    };
    if (deviceId) {
      audioConstraints.deviceId = { exact: deviceId };
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    this.micStream = stream;
    const source = ctx.createMediaStreamSource(stream);
    source.connect(node);
    this.micSource = source;

    return this.listMicDevices();
  }

  private disconnectMicStream(): void {
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
  }

  disableMic(): void {
    this.disconnectMicStream();
    this.commands.setMonitorTrack(MONITOR_TRACK_NONE);
  }

  hasMicStream(): boolean {
    return this.micStream !== null;
  }

  getAutoLatencySeconds(): number {
    if (!this.ctx) return 0;
    return (this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0);
  }

  async startRecording(
    takeId: number,
    onPeaks: (peaks: Float32Array, totalFrames: number) => void,
  ): Promise<{ opfs: boolean }> {
    const worker = this.ensureRecordWorker();
    this.onRecPeaks = onPeaks;

    return new Promise<{ opfs: boolean }>((resolve) => {
      const onMsg = (
        ev: MessageEvent<{ type: string; takeId?: number; opfs?: boolean; peaks?: Float32Array; totalFrames?: number }>,
      ) => {
        if (ev.data.type === "peaks" && ev.data.peaks && ev.data.totalFrames !== undefined) {
          this.onRecPeaks?.(ev.data.peaks, ev.data.totalFrames);
        } else if (ev.data.type === "started" && ev.data.takeId === takeId) {
          worker.removeEventListener("message", onMsg);
          resolve({ opfs: Boolean(ev.data.opfs) });
        }
      };
      worker.addEventListener("message", onMsg);
      worker.postMessage({ type: "start", takeId });
    });
  }

  async stopRecording(): Promise<RecordingResult> {
    const worker = this.ensureRecordWorker();
    return new Promise<RecordingResult>((resolve) => {
      const onMsg = (
        ev: MessageEvent<{
          type: string;
          peaks?: Float32Array;
          left?: Float32Array;
          right?: Float32Array;
          totalFrames?: number;
          droppedFrames?: number;
          opfs?: boolean;
        }>,
      ) => {
        if (ev.data.type === "peaks" && ev.data.peaks && ev.data.totalFrames !== undefined) {
          this.onRecPeaks?.(ev.data.peaks, ev.data.totalFrames);
        } else if (ev.data.type === "stopped") {
          worker.removeEventListener("message", onMsg);
          this.onRecPeaks = null;
          resolve({
            left: ev.data.left ?? new Float32Array(0),
            right: ev.data.right ?? new Float32Array(0),
            totalFrames: ev.data.totalFrames ?? 0,
            droppedFrames: ev.data.droppedFrames ?? 0,
            opfs: Boolean(ev.data.opfs),
          });
        }
      };
      worker.addEventListener("message", onMsg);
      worker.postMessage({ type: "stop" });
    });
  }

  async uploadRawAsset(name: string, left: Float32Array, right: Float32Array): Promise<DecodedAsset> {
    await this.ensureStarted();
    return this.uploadPcmAsset(name, left, right, this.sampleRate, Math.min(left.length, right.length));
  }

  async importAudioFile(file: File): Promise<DecodedAsset> {
    await this.ensureStarted();
    const ctx = this.ctx!;
    const arrayBuf = await file.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrayBuf);
    const len = audioBuf.length;
    const left = new Float32Array(audioBuf.getChannelData(0));
    const right =
      audioBuf.numberOfChannels > 1 ? new Float32Array(audioBuf.getChannelData(1)) : new Float32Array(left);
    return this.uploadPcmAsset(file.name, left, right, audioBuf.sampleRate, len);
  }

  /** Synthesize a clean 4-bar stereo beat at the given BPM for instant local testing. */
  async createDemoBeat(bpm: number): Promise<DecodedAsset> {
    await this.ensureStarted();
    const sr = this.sampleRate;
    const beatsPerBar = 4;
    const bars = 4;
    const totalBeats = beatsPerBar * bars;
    const samplesPerBeat = Math.round((sr * 60) / bpm);
    const len = samplesPerBeat * totalBeats;
    const left = new Float32Array(len);
    const right = new Float32Array(len);

    let noiseSeed = 0x1234_5678;
    const nextNoise = () => {
      noiseSeed = (Math.imul(noiseSeed, 1664525) + 1013904223) >>> 0;
      return (noiseSeed / 0xffff_ffff) * 2 - 1;
    };

    const bassNotes = [55.0, 55.0, 65.41, 49.0]; // A1, A1, C2, G1

    for (let i = 0; i < len; i++) {
      const beatIdx = Math.floor(i / samplesPerBeat);
      const inBeat = (i % samplesPerBeat) / sr;
      const inEighth = (i % Math.floor(samplesPerBeat / 2)) / sr;
      const barIdx = Math.floor(beatIdx / 4) % bassNotes.length;

      // Kick on beats 0 and 2 (plus syncopated 2.5)
      let kick = 0;
      const beatInBar = beatIdx % 4;
      if (beatInBar === 0 || beatInBar === 2) {
        const env = Math.exp(-inBeat * 14);
        const pitch = 48 + 115 * Math.exp(-inBeat * 38);
        kick = Math.sin(2 * Math.PI * pitch * inBeat) * env * 0.65;
      }

      // Snare on beats 1 and 3
      let snare = 0;
      if (beatInBar === 1 || beatInBar === 3) {
        const env = Math.exp(-inBeat * 18);
        snare = (nextNoise() * 0.45 + Math.sin(2 * Math.PI * 190 * inBeat) * 0.35) * env * 0.5;
      }

      // Crisp hi-hat on 8th notes
      const hatEnv = Math.exp(-inEighth * 65);
      const hat = nextNoise() * hatEnv * 0.14;

      // Warm sub bass
      const bassFreq = bassNotes[barIdx] ?? 55.0;
      const bassEnv = Math.exp(-inBeat * 3.5);
      const bass = Math.tanh(Math.sin(2 * Math.PI * bassFreq * (i / sr)) * 1.6) * bassEnv * 0.28;

      // Subtle stereo spread on hat/snare
      left[i] = Math.tanh(kick + snare * 0.95 + hat * 1.1 + bass);
      right[i] = Math.tanh(kick + snare * 1.05 + hat * 0.85 + bass);
    }

    return this.uploadPcmAsset(`demo-beat-${Math.round(bpm)}bpm.wav`, left, right, sr, len);
  }

  private async uploadPcmAsset(
    name: string,
    left: Float32Array,
    right: Float32Array,
    sr: number,
    lengthSamples: number,
  ): Promise<DecodedAsset> {
    const assetId = this.nextAssetId < MAX_ASSETS ? this.nextAssetId++ : (this.freeAssetIds.shift() ?? 0);
    const peaks = buildPeakPyramid(left, right);
    this.onAssetPcm?.(assetId, left, right);
    await this.transferAssetToWorklet(assetId, left, right);
    return { id: assetId, name, sampleRate: sr, lengthSamples, peaks };
  }

  async loadRestoredAsset(assetId: number, left: Float32Array, right: Float32Array): Promise<void> {
    await this.ensureStarted();
    await this.transferAssetToWorklet(assetId, left, right);
  }

  syncAssetIdCounter(usedAssetIds: Iterable<number>): void {
    let maxId = -1;
    const used = new Set<number>();
    for (const id of usedAssetIds) {
      used.add(id);
      if (id > maxId) maxId = id;
    }
    this.nextAssetId = Math.min(MAX_ASSETS, maxId + 1);
    this.freeAssetIds.length = 0;
    for (let i = 0; i < this.nextAssetId; i++) {
      if (!used.has(i)) this.freeAssetIds.push(i);
    }
  }

  resetAssetIds(): void {
    this.nextAssetId = 0;
    this.freeAssetIds.length = 0;
  }

  private async transferAssetToWorklet(assetId: number, left: Float32Array, right: Float32Array): Promise<void> {
    const node = this.node!;
    await new Promise<void>((resolve) => {
      const onMsg = (ev: MessageEvent<{ type: string; assetId?: number }>) => {
        if (ev.data.type === "assetLoaded" && ev.data.assetId === assetId) {
          node.port.removeEventListener("message", onMsg);
          resolve();
        }
      };
      node.port.addEventListener("message", onMsg);
      node.port.postMessage(
        { type: "loadAsset", assetId, left, right },
        [left.buffer, right.buffer],
      );
    });
  }

  freeAsset(assetId: number): void {
    if (!this.freeAssetIds.includes(assetId)) {
      this.freeAssetIds.push(assetId);
    }
    this.node?.port.postMessage({ type: "freeAsset", assetId });
  }
}
