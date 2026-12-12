export const MAX_TRACKS = 32;
export const MASTER_TRACK_ID = MAX_TRACKS;
export const ANALYZER_NONE = 0xffff;
export const MONITOR_TRACK_NONE = 0xffff;
export const SPECTRUM_BINS = 128;
export const TELEMETRY_HEADER = 7;
export const TELEMETRY_SPECTRUM_PRE_OFFSET = TELEMETRY_HEADER + MAX_TRACKS * 4;
export const TELEMETRY_SPECTRUM_POST_OFFSET = TELEMETRY_SPECTRUM_PRE_OFFSET + SPECTRUM_BINS;
export const COMP_TELEMETRY_STRIDE = 3;
export const COMP_TELEMETRY_TARGETS = MAX_TRACKS + 1;
export const TELEMETRY_COMP_OFFSET = TELEMETRY_SPECTRUM_POST_OFFSET + SPECTRUM_BINS;
export const AIR_TELEMETRY_STRIDE = 2;
export const AIR_TELEMETRY_TARGETS = MAX_TRACKS + 1;
export const TELEMETRY_AIR_OFFSET = TELEMETRY_COMP_OFFSET + COMP_TELEMETRY_TARGETS * COMP_TELEMETRY_STRIDE;
export const TUNE_TELEMETRY_STRIDE = 4;
export const TUNE_TELEMETRY_TARGETS = MAX_TRACKS + 1;
export const TELEMETRY_TUNE_OFFSET = TELEMETRY_AIR_OFFSET + AIR_TELEMETRY_TARGETS * AIR_TELEMETRY_STRIDE;
export const LIMITER_TELEMETRY_STRIDE = 4;
export const LIMITER_TELEMETRY_TARGETS = MAX_TRACKS + 1;
export const TELEMETRY_LIMITER_OFFSET = TELEMETRY_TUNE_OFFSET + TUNE_TELEMETRY_TARGETS * TUNE_TELEMETRY_STRIDE;
export const DEESSER_TELEMETRY_STRIDE = 4;
export const DEESSER_TELEMETRY_TARGETS = MAX_TRACKS + 1;
export const TELEMETRY_DEESSER_OFFSET = TELEMETRY_LIMITER_OFFSET + LIMITER_TELEMETRY_TARGETS * LIMITER_TELEMETRY_STRIDE;
export const WASM_TELEMETRY_LEN = TELEMETRY_DEESSER_OFFSET + DEESSER_TELEMETRY_TARGETS * DEESSER_TELEMETRY_STRIDE;
export const TELEMETRY_MIC_OFFSET = WASM_TELEMETRY_LEN;
export const TELEMETRY_LEN = TELEMETRY_MIC_OFFSET + 3; // [micPeakL, micPeakR, micClipped]

export const REC_RING_FRAMES = 65_536;
export const REC_RING_MASK = REC_RING_FRAMES - 1;
export const REC_HEADER_WORDS = 4; // [writeFrame, readFrame, droppedFrames, _pad]

export const CMD_RING_CAPACITY = 1024;
export const CMD_STRIDE_WORDS = 14;
const HEADER_WORDS = 2; // [writeIdx, readIdx]

export const enum CmdKind {
  SetPlaying = 1,
  Seek = 2,
  SetBpm = 3,
  SetLoop = 4,
  SetMetronome = 5,
  SetMasterGainDb = 6,
  SetTrackActive = 7,
  SetTrackGainDb = 8,
  SetTrackPan = 9,
  SetTrackMute = 10,
  SetTrackSolo = 11,
  UpsertClip = 12,
  RemoveClip = 13,
  SetEqEnabled = 14,
  SetEqOutputGain = 15,
  SetEqBand = 16,
  SetAnalyzerTarget = 17,
  SetCompParams = 18,
  SetFxOrder = 19,
  SetMonitorTrack = 20,
  SetMicConfig = 21,
  SetRecording = 22,
  SetAirParams = 23,
  SetTuneParams = 24,
  SetLimiterParams = 25,
  SetDeEsserParams = 26,
}

export function createCommandRingBuffer(): SharedArrayBuffer {
  const totalWords = HEADER_WORDS + CMD_RING_CAPACITY * CMD_STRIDE_WORDS;
  return new SharedArrayBuffer(totalWords * 4);
}

export function createTelemetryBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(TELEMETRY_LEN * 4);
}

export function createRecRingBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer((REC_HEADER_WORDS + REC_RING_FRAMES * 2) * 4);
}

export function splitU64(value: number): [number, number] {
  const clamped = Math.max(0, Math.floor(value));
  const lo = clamped >>> 0;
  const hi = Math.floor(clamped / 0x1_0000_0000) >>> 0;
  return [lo, hi];
}

export function readTelemetryPlayhead(view: Float32Array): number {
  const lo = view[0] ?? 0;
  const hi = view[1] ?? 0;
  return lo + hi * 16_777_216;
}

export function readTelemetryPlaying(view: Float32Array): boolean {
  return (view[2] ?? 0) > 0.5;
}

export function readTelemetryCompGr(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_COMP_OFFSET + idx * COMP_TELEMETRY_STRIDE] ?? 0;
}

export function readTelemetryCompInVu(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_COMP_OFFSET + idx * COMP_TELEMETRY_STRIDE + 1] ?? -24;
}

export function readTelemetryCompOutVu(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_COMP_OFFSET + idx * COMP_TELEMETRY_STRIDE + 2] ?? -24;
}

export function readTelemetryAirMid(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_AIR_OFFSET + idx * AIR_TELEMETRY_STRIDE] ?? 0;
}

export function readTelemetryAirHigh(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_AIR_OFFSET + idx * AIR_TELEMETRY_STRIDE + 1] ?? 0;
}

export function readTelemetryTuneDetectedMidi(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_TUNE_OFFSET + idx * TUNE_TELEMETRY_STRIDE] ?? 0;
}

export function readTelemetryTuneTargetMidi(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_TUNE_OFFSET + idx * TUNE_TELEMETRY_STRIDE + 1] ?? 0;
}

export function readTelemetryTuneCorrectionCents(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_TUNE_OFFSET + idx * TUNE_TELEMETRY_STRIDE + 2] ?? 0;
}

export function readTelemetryTuneInputCents(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_TUNE_OFFSET + idx * TUNE_TELEMETRY_STRIDE + 3] ?? 0;
}

export function readTelemetryLimiterGr(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_LIMITER_OFFSET + idx * LIMITER_TELEMETRY_STRIDE] ?? 0;
}

export function readTelemetryLimiterTp(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_LIMITER_OFFSET + idx * LIMITER_TELEMETRY_STRIDE + 1] ?? -60;
}

export function readTelemetryLimiterLufsM(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_LIMITER_OFFSET + idx * LIMITER_TELEMETRY_STRIDE + 2] ?? -60;
}

export function readTelemetryLimiterLufsS(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_LIMITER_OFFSET + idx * LIMITER_TELEMETRY_STRIDE + 3] ?? -60;
}

export function readTelemetryDeEsserInDb(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_DEESSER_OFFSET + idx * DEESSER_TELEMETRY_STRIDE] ?? -60;
}

export function readTelemetryDeEsserScDb(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_DEESSER_OFFSET + idx * DEESSER_TELEMETRY_STRIDE + 1] ?? -60;
}

export function readTelemetryDeEsserGr(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_DEESSER_OFFSET + idx * DEESSER_TELEMETRY_STRIDE + 2] ?? 0;
}

export function readTelemetryDeEsserSib(view: Float32Array, targetId: number): number {
  const idx = Math.max(0, Math.min(MASTER_TRACK_ID, targetId >>> 0));
  return view[TELEMETRY_DEESSER_OFFSET + idx * DEESSER_TELEMETRY_STRIDE + 3] ?? 0;
}

export function readTelemetryMicPeakL(view: Float32Array): number {
  return view[TELEMETRY_MIC_OFFSET] ?? 0;
}

export function readTelemetryMicPeakR(view: Float32Array): number {
  return view[TELEMETRY_MIC_OFFSET + 1] ?? 0;
}

export function readTelemetryMicClip(view: Float32Array): boolean {
  return (view[TELEMETRY_MIC_OFFSET + 2] ?? 0) > 0.5;
}

/** Main-thread lock-free SPSC producer for AudioWorklet commands. */
export class CommandRingWriter {
  private readonly header: Int32Array;
  private readonly u32: Uint32Array;
  private readonly f32: Float32Array;

  constructor(sab: SharedArrayBuffer) {
    this.header = new Int32Array(sab, 0, HEADER_WORDS);
    this.u32 = new Uint32Array(sab);
    this.f32 = new Float32Array(sab);
  }

  private push(writeSlot: (base: number, u32: Uint32Array, f32: Float32Array) => void): boolean {
    const writeIdx = Atomics.load(this.header, 0);
    const readIdx = Atomics.load(this.header, 1);
    const nextWrite = (writeIdx + 1) % CMD_RING_CAPACITY;
    if (nextWrite === readIdx) {
      return false; // Ring full
    }
    const base = HEADER_WORDS + writeIdx * CMD_STRIDE_WORDS;
    writeSlot(base, this.u32, this.f32);
    Atomics.store(this.header, 0, nextWrite);
    return true;
  }

  setPlaying(playing: boolean): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetPlaying;
      u[b + 1] = playing ? 1 : 0;
    });
  }

  seek(samplePos: number): void {
    const [lo, hi] = splitU64(samplePos);
    this.push((b, u) => {
      u[b] = CmdKind.Seek;
      u[b + 1] = lo;
      u[b + 2] = hi;
    });
  }

  setBpm(bpm: number): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetBpm;
      f[b + 1] = bpm;
    });
  }

  setLoop(enabled: boolean, startSample: number, endSample: number): void {
    const [sLo, sHi] = splitU64(startSample);
    const [eLo, eHi] = splitU64(endSample);
    this.push((b, u) => {
      u[b] = CmdKind.SetLoop;
      u[b + 1] = enabled ? 1 : 0;
      u[b + 2] = sLo;
      u[b + 3] = sHi;
      u[b + 4] = eLo;
      u[b + 5] = eHi;
    });
  }

  setMetronome(enabled: boolean): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetMetronome;
      u[b + 1] = enabled ? 1 : 0;
    });
  }

  setMasterGainDb(db: number): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetMasterGainDb;
      f[b + 1] = db;
    });
  }

  setTrackActive(trackId: number, active: boolean): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetTrackActive;
      u[b + 1] = trackId >>> 0;
      u[b + 2] = active ? 1 : 0;
    });
  }

  setTrackGainDb(trackId: number, db: number): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetTrackGainDb;
      u[b + 1] = trackId >>> 0;
      f[b + 2] = db;
    });
  }

  setTrackPan(trackId: number, pan: number): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetTrackPan;
      u[b + 1] = trackId >>> 0;
      f[b + 2] = pan;
    });
  }

  setTrackMute(trackId: number, muted: boolean): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetTrackMute;
      u[b + 1] = trackId >>> 0;
      u[b + 2] = muted ? 1 : 0;
    });
  }

  setTrackSolo(trackId: number, solo: boolean): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetTrackSolo;
      u[b + 1] = trackId >>> 0;
      u[b + 2] = solo ? 1 : 0;
    });
  }

  upsertClip(
    trackId: number,
    clipId: number,
    assetId: number,
    startSample: number,
    offsetSample: number,
    lengthSamples: number,
    gainDb: number,
    fadeInSamples = 0,
    fadeOutSamples = 0,
  ): void {
    const [stLo, stHi] = splitU64(startSample);
    const [ofLo, ofHi] = splitU64(offsetSample);
    const [lnLo, lnHi] = splitU64(lengthSamples);
    this.push((b, u, f) => {
      u[b] = CmdKind.UpsertClip;
      u[b + 1] = trackId >>> 0;
      u[b + 2] = clipId >>> 0;
      u[b + 3] = assetId >>> 0;
      u[b + 4] = stLo;
      u[b + 5] = stHi;
      u[b + 6] = ofLo;
      u[b + 7] = ofHi;
      u[b + 8] = lnLo;
      u[b + 9] = lnHi;
      f[b + 10] = gainDb;
      u[b + 11] = Math.max(0, Math.round(fadeInSamples)) >>> 0;
      u[b + 12] = Math.max(0, Math.round(fadeOutSamples)) >>> 0;
    });
  }

  removeClip(trackId: number, clipId: number): void {
    this.push((b, u) => {
      u[b] = CmdKind.RemoveClip;
      u[b + 1] = trackId >>> 0;
      u[b + 2] = clipId >>> 0;
    });
  }

  setEqEnabled(targetId: number, enabled: boolean): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetEqEnabled;
      u[b + 1] = targetId >>> 0;
      u[b + 2] = enabled ? 1 : 0;
    });
  }

  setEqOutputGainDb(targetId: number, db: number): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetEqOutputGain;
      u[b + 1] = targetId >>> 0;
      f[b + 2] = db;
    });
  }

  setEqBand(
    targetId: number,
    bandIdx: number,
    enabled: boolean,
    bypassed: boolean,
    filterType: number,
    slope: number,
    freqHz: number,
    gainDb: number,
    q: number,
  ): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetEqBand;
      u[b + 1] = targetId >>> 0;
      u[b + 2] = bandIdx >>> 0;
      u[b + 3] = enabled ? 1 : 0;
      u[b + 4] = bypassed ? 1 : 0;
      u[b + 5] = filterType >>> 0;
      u[b + 6] = slope >>> 0;
      f[b + 7] = freqHz;
      f[b + 8] = gainDb;
      f[b + 9] = q;
    });
  }

  setAnalyzerTarget(targetId: number): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetAnalyzerTarget;
      u[b + 1] = targetId >>> 0;
    });
  }

  setCompParams(
    targetId: number,
    enabled: boolean,
    limitMode: number,
    analogMode: number,
    peakReduction: number,
    gain: number,
    hiFreq: number,
    mix: number,
  ): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetCompParams;
      u[b + 1] = targetId >>> 0;
      u[b + 2] = enabled ? 1 : 0;
      u[b + 3] = limitMode >>> 0;
      u[b + 4] = analogMode >>> 0;
      f[b + 5] = peakReduction;
      f[b + 6] = gain;
      f[b + 7] = hiFreq;
      f[b + 8] = mix;
    });
  }

  setAirParams(
    targetId: number,
    enabled: boolean,
    midAir: number,
    highAir: number,
    trimDb: number,
  ): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetAirParams;
      u[b + 1] = targetId >>> 0;
      u[b + 2] = enabled ? 1 : 0;
      f[b + 3] = midAir;
      f[b + 4] = highAir;
      f[b + 5] = trimDb;
    });
  }

  setTuneParams(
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
  ): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetTuneParams;
      u[b + 1] = targetId >>> 0;
      u[b + 2] = flags >>> 0;
      f[b + 3] = retuneSpeedMs;
      f[b + 4] = flexTune;
      f[b + 5] = humanize;
      f[b + 6] = naturalVibrato;
      f[b + 7] = transpose;
      f[b + 8] = detuneHz;
      f[b + 9] = throat;
      f[b + 10] = mix;
    });
  }

  setLimiterParams(
    targetId: number,
    enabled: boolean,
    gainDb: number,
    ceilingDb: number,
    releaseMs: number,
    autoRelease: boolean,
  ): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetLimiterParams;
      u[b + 1] = targetId >>> 0;
      u[b + 2] = enabled ? 1 : 0;
      f[b + 3] = gainDb;
      f[b + 4] = ceilingDb;
      f[b + 5] = releaseMs;
      u[b + 6] = autoRelease ? 1 : 0;
    });
  }

  setDeEsserParams(
    targetId: number,
    enabled: boolean,
    mode: number,
    bandMode: number,
    thresholdDb: number,
    rangeDb: number,
    minFreqHz: number,
    maxFreqHz: number,
    lookahead: boolean,
    audition: boolean,
  ): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetDeEsserParams;
      u[b + 1] = targetId >>> 0;
      u[b + 2] = enabled ? 1 : 0;
      u[b + 3] = mode >>> 0;
      u[b + 4] = bandMode >>> 0;
      f[b + 5] = thresholdDb;
      f[b + 6] = rangeDb;
      f[b + 7] = minFreqHz;
      f[b + 8] = maxFreqHz;
      u[b + 9] = lookahead ? 1 : 0;
      u[b + 10] = audition ? 1 : 0;
    });
  }

  setFxOrder(targetId: number, packedLo: number, packedHi: number): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetFxOrder;
      u[b + 1] = targetId >>> 0;
      u[b + 2] = packedLo >>> 0;
      u[b + 3] = packedHi >>> 0;
    });
  }

  setMonitorTrack(trackId: number): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetMonitorTrack;
      u[b + 1] = trackId >>> 0;
    });
  }

  setMicConfig(gainLin: number, channelMode: number): void {
    this.push((b, u, f) => {
      u[b] = CmdKind.SetMicConfig;
      f[b + 1] = gainLin;
      u[b + 2] = channelMode >>> 0;
    });
  }

  setRecording(recording: boolean): void {
    this.push((b, u) => {
      u[b] = CmdKind.SetRecording;
      u[b + 1] = recording ? 1 : 0;
    });
  }
}

/** AudioWorklet-side lock-free SPSC consumer. Zero allocations per drain. */
export class CommandRingReader {
  private readonly header: Int32Array;
  readonly u32: Uint32Array;
  readonly f32: Float32Array;

  constructor(sab: SharedArrayBuffer) {
    this.header = new Int32Array(sab, 0, HEADER_WORDS);
    this.u32 = new Uint32Array(sab);
    this.f32 = new Float32Array(sab);
  }

  drain(dispatch: (kind: number, base: number, u32: Uint32Array, f32: Float32Array) => void): void {
    let readIdx = Atomics.load(this.header, 1);
    const writeIdx = Atomics.load(this.header, 0);
    while (readIdx !== writeIdx) {
      const base = HEADER_WORDS + readIdx * CMD_STRIDE_WORDS;
      const kind = this.u32[base] ?? 0;
      dispatch(kind, base, this.u32, this.f32);
      readIdx = (readIdx + 1) % CMD_RING_CAPACITY;
      Atomics.store(this.header, 1, readIdx);
    }
  }
}

/** AudioWorklet-side lock-free SPSC stereo PCM capture writer. Zero allocations per quantum. */
export class RecRingWriter {
  private readonly header: Int32Array;
  private readonly data: Float32Array;

  constructor(sab: SharedArrayBuffer) {
    this.header = new Int32Array(sab, 0, REC_HEADER_WORDS);
    this.data = new Float32Array(sab, REC_HEADER_WORDS * 4);
  }

  resetDropped(): void {
    Atomics.store(this.header, 2, 0);
  }

  pushStereo(inL: Float32Array, inR: Float32Array, n: number): void {
    const w = Atomics.load(this.header, 0) & REC_RING_MASK;
    const r = Atomics.load(this.header, 1) & REC_RING_MASK;
    const used = (w - r) & REC_RING_MASK;
    const free = REC_RING_MASK - used;
    const toWrite = Math.min(n, free);
    if (toWrite < n) {
      Atomics.add(this.header, 2, n - toWrite);
    }
    for (let i = 0; i < toWrite; i++) {
      const slot = ((w + i) & REC_RING_MASK) * 2;
      this.data[slot] = inL[i] ?? 0;
      this.data[slot + 1] = inR[i] ?? 0;
    }
    Atomics.store(this.header, 0, (w + toWrite) & REC_RING_MASK);
  }
}

/** Worker-side lock-free SPSC stereo PCM capture consumer. Zero allocations per drain. */
export class RecRingReader {
  private readonly header: Int32Array;
  private readonly data: Float32Array;

  constructor(sab: SharedArrayBuffer) {
    this.header = new Int32Array(sab, 0, REC_HEADER_WORDS);
    this.data = new Float32Array(sab, REC_HEADER_WORDS * 4);
  }

  clear(): void {
    const w = Atomics.load(this.header, 0) & REC_RING_MASK;
    Atomics.store(this.header, 1, w);
    Atomics.store(this.header, 2, 0);
  }

  droppedFrames(): number {
    return Atomics.load(this.header, 2);
  }

  drainInto(dstInterleaved: Float32Array): number {
    const maxFrames = dstInterleaved.length >>> 1;
    const r = Atomics.load(this.header, 1) & REC_RING_MASK;
    const w = Atomics.load(this.header, 0) & REC_RING_MASK;
    const avail = (w - r) & REC_RING_MASK;
    const count = Math.min(avail, maxFrames);
    for (let i = 0; i < count; i++) {
      const slot = ((r + i) & REC_RING_MASK) * 2;
      dstInterleaved[i * 2] = this.data[slot] ?? 0;
      dstInterleaved[i * 2 + 1] = this.data[slot + 1] ?? 0;
    }
    if (count > 0) {
      Atomics.store(this.header, 1, (r + count) & REC_RING_MASK);
    }
    return count;
  }
}
