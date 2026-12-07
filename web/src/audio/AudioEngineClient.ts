import workletUrl from "./worklet?worker&url";
import { buildPeakPyramid, type PeakPyramid } from "./peaks";
import { CommandRingWriter, createCommandRingBuffer, createTelemetryBuffer } from "./sab";

const MAX_ASSETS = 128;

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
  readonly commands: CommandRingWriter;
  readonly telemetry: Float32Array;
  private nextAssetId = 0;
  private readonly freeAssetIds: number[] = [];
  private initPromise: Promise<void> | null = null;
  sampleRate = 48_000;

  constructor() {
    this.cmdSab = createCommandRingBuffer();
    this.telemetrySab = createTelemetryBuffer();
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
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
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
        },
        [wasmBytes],
      );
    });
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

    return { id: assetId, name, sampleRate: sr, lengthSamples, peaks };
  }

  freeAsset(assetId: number): void {
    if (!this.freeAssetIds.includes(assetId)) {
      this.freeAssetIds.push(assetId);
    }
    this.node?.port.postMessage({ type: "freeAsset", assetId });
  }
}
