import { createSignal } from "solid-js";
import { createStore, reconcile, type SetStoreFunction } from "solid-js/store";
import {
  AudioEngineClient,
  type DecodedAsset,
  type MicChannelMode,
  type MicDeviceInfo,
} from "../audio/AudioEngineClient";
import { AIR_PRESETS, createDefaultAirState, type TrackAirState } from "../audio/airPresets";
import { COMP_PRESETS, createDefaultCompState, type TrackCompState } from "../audio/compPresets";
import {
  DEESSER_PRESETS,
  cloneTrackDeEsser,
  createDefaultTrackDeEsser,
  type TrackDeEsserState,
} from "../audio/deesserPresets";
import { LIMITER_PRESETS, createDefaultLimiterState, type TrackLimiterState } from "../audio/limiterPresets";
import {
  buildScaleNoteMask,
  createDefaultTuneState,
  matchScaleFromMask,
  packTuneFlags,
  rotateNoteMask,
  TUNE_PRESETS,
  TuneInputType,
  type TrackTuneState,
} from "../audio/tunePresets";
import {
  createDefaultEqState,
  EQ_PRESETS,
  EqFilterType,
  EqSlope,
  formatFreq,
  MAX_EQ_BANDS,
  type EqBandState,
  type TrackEqState,
} from "../audio/eqMath";
import { buildPeakPyramid } from "../audio/peaks";
import { ANALYZER_NONE, MASTER_TRACK_ID, MAX_TRACKS, MONITOR_TRACK_NONE, readTelemetryPlayhead } from "../audio/sab";
import type { WavBitDepth } from "../audio/wavEncode";
import type { LiveRecordingPreview } from "../render/TimelineRenderer";
import RenderWorker from "../workers/renderWorker?worker";
import type { OfflineRenderRequest } from "../workers/renderWorker";
import { HistoryManager } from "./history";
import { SelectionManager, type Selectable } from "./selection";
import { ProjectStorageClient } from "./storage";

export interface ClipSelection extends Selectable {
  readonly kind: "clip";
  readonly trackId: number;
  readonly clipId: number;
}

export interface EqBandSelection extends Selectable {
  readonly kind: "eq-band";
  readonly targetId: number;
  readonly bandIdx: number;
}

export type FxPluginId = "tune" | "eq" | "deesser" | "comp" | "air" | "limiter";

export interface FxPluginCatalogItem {
  readonly id: FxPluginId;
  readonly name: string;
  readonly category: string;
  readonly description: string;
}

export const FX_PLUGIN_CATALOG: readonly FxPluginCatalogItem[] = [
  { id: "tune", name: "Auto-Tune", category: "Pitch", description: "Real-Time Vocal Pitch Correction & Formant" },
  { id: "eq", name: "Pro-EQ", category: "EQ", description: "8-Band Parametric EQ & Live FFT" },
  { id: "deesser", name: "Pro-DS De-Esser", category: "Dynamics", description: "Intelligent Sibilance Detector & Split-Band De-Esser" },
  { id: "comp", name: "CLA-2A", category: "Dynamics", description: "Optical Leveling Amplifier" },
  { id: "air", name: "Fresh Air", category: "Exciter", description: "Dynamic Mid & High-Frequency Air Exciter" },
  { id: "limiter", name: "True-Peak Limiter", category: "Mastering", description: "Lookahead Brickwall Limiter & LUFS Meter" },
];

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

export interface FxSlotSelection extends Selectable {
  readonly kind: "fx-slot";
  readonly targetId: number;
  readonly pluginId: FxPluginId;
}

export type ProjectSelection = ClipSelection | EqBandSelection | FxSlotSelection;

export const MIN_CLIP_SAMPLES = 64;

export interface ClipState {
  readonly id: number;
  readonly assetId: number;
  readonly name: string;
  startSample: number;
  offsetSample: number;
  lengthSamples: number;
  gainDb: number;
  fadeInSamples: number;
  fadeOutSamples: number;
}

export interface TrackState {
  readonly id: number;
  name: string;
  readonly color: string;
  gainDb: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  armed: boolean;
  clips: ClipState[];
  eq: TrackEqState;
  comp: TrackCompState;
  air: TrackAirState;
  tune: TrackTuneState;
  limiter: TrackLimiterState;
  deesser: TrackDeEsserState;
  fxChain: FxPluginId[];
}

export interface ProjectSnapshot {
  readonly bpm: number;
  readonly loopEnabled: boolean;
  readonly loopStartSample: number;
  readonly loopEndSample: number;
  readonly masterGainDb: number;
  readonly masterEq: TrackEqState;
  readonly masterComp: TrackCompState;
  readonly masterAir: TrackAirState;
  readonly masterTune: TrackTuneState;
  readonly masterLimiter: TrackLimiterState;
  readonly masterDeEsser: TrackDeEsserState;
  readonly masterFxChain: FxPluginId[];
  readonly tracks: TrackState[];
}

function cloneEq(eq: TrackEqState): TrackEqState {
  return {
    enabled: eq.enabled,
    outputGainDb: eq.outputGainDb,
    bands: eq.bands.map((b) => ({
      index: b.index,
      enabled: b.enabled,
      bypassed: b.bypassed,
      filterType: b.filterType,
      slope: b.slope,
      freqHz: b.freqHz,
      gainDb: b.gainDb,
      q: b.q,
    })),
  };
}

function cloneComp(comp: TrackCompState): TrackCompState {
  return {
    enabled: comp.enabled,
    mode: comp.mode,
    analog: comp.analog,
    peakReduction: comp.peakReduction,
    gain: comp.gain,
    hiFreq: comp.hiFreq,
    mix: comp.mix,
  };
}

function cloneAir(air: TrackAirState): TrackAirState {
  return {
    enabled: air.enabled,
    midAir: air.midAir,
    highAir: air.highAir,
    trimDb: air.trimDb,
    linked: air.linked,
  };
}

function cloneTune(tune: TrackTuneState): TrackTuneState {
  return {
    enabled: tune.enabled,
    inputType: tune.inputType,
    classicMode: tune.classicMode,
    formantEnabled: tune.formantEnabled,
    key: tune.key,
    scale: tune.scale,
    noteMask: tune.noteMask,
    retuneSpeedMs: tune.retuneSpeedMs,
    flexTune: tune.flexTune,
    humanize: tune.humanize,
    naturalVibrato: tune.naturalVibrato,
    transpose: tune.transpose,
    detuneHz: tune.detuneHz,
    throat: tune.throat,
    mix: tune.mix,
  };
}

function cloneLimiter(lim: TrackLimiterState): TrackLimiterState {
  return {
    enabled: lim.enabled,
    gainDb: lim.gainDb,
    ceilingDb: lim.ceilingDb,
    releaseMs: lim.releaseMs,
    autoRelease: lim.autoRelease,
  };
}

function cloneClip(clip: ClipState): ClipState {
  return {
    id: clip.id,
    assetId: clip.assetId,
    name: clip.name,
    startSample: clip.startSample,
    offsetSample: clip.offsetSample,
    lengthSamples: clip.lengthSamples,
    gainDb: clip.gainDb,
    fadeInSamples: clip.fadeInSamples,
    fadeOutSamples: clip.fadeOutSamples,
  };
}

function cloneTrack(track: TrackState, armedOverride = false): TrackState {
  return {
    id: track.id,
    name: track.name,
    color: track.color,
    gainDb: track.gainDb,
    pan: track.pan,
    muted: track.muted,
    solo: track.solo,
    armed: armedOverride,
    clips: track.clips.map(cloneClip),
    eq: cloneEq(track.eq),
    comp: cloneComp(track.comp),
    air: cloneAir(track.air),
    tune: cloneTune(track.tune),
    limiter: cloneLimiter(track.limiter),
    deesser: cloneTrackDeEsser(track.deesser),
    fxChain: [...track.fxChain],
  };
}

function cloneTracks(tracks: readonly TrackState[], armedTrackId: number | null = null): TrackState[] {
  return tracks.map((t) => cloneTrack(t, armedTrackId !== null && t.id === armedTrackId));
}

function eqBandEqual(a: EqBandState, b: EqBandState): boolean {
  return (
    a.enabled === b.enabled &&
    a.bypassed === b.bypassed &&
    a.filterType === b.filterType &&
    a.slope === b.slope &&
    a.freqHz === b.freqHz &&
    a.gainDb === b.gainDb &&
    a.q === b.q
  );
}

function compEqual(a: TrackCompState, b: TrackCompState): boolean {
  return (
    a.enabled === b.enabled &&
    a.mode === b.mode &&
    a.analog === b.analog &&
    a.peakReduction === b.peakReduction &&
    a.gain === b.gain &&
    a.hiFreq === b.hiFreq &&
    a.mix === b.mix
  );
}

function airDspEqual(a: TrackAirState, b: TrackAirState): boolean {
  return (
    a.enabled === b.enabled &&
    a.midAir === b.midAir &&
    a.highAir === b.highAir &&
    a.trimDb === b.trimDb
  );
}

function tuneDspEqual(a: TrackTuneState, b: TrackTuneState): boolean {
  return (
    a.enabled === b.enabled &&
    a.inputType === b.inputType &&
    a.classicMode === b.classicMode &&
    a.formantEnabled === b.formantEnabled &&
    a.noteMask === b.noteMask &&
    a.retuneSpeedMs === b.retuneSpeedMs &&
    a.flexTune === b.flexTune &&
    a.humanize === b.humanize &&
    a.naturalVibrato === b.naturalVibrato &&
    a.transpose === b.transpose &&
    a.detuneHz === b.detuneHz &&
    a.throat === b.throat &&
    a.mix === b.mix
  );
}

function tuneEqual(a: TrackTuneState, b: TrackTuneState): boolean {
  return tuneDspEqual(a, b) && a.key === b.key && a.scale === b.scale;
}

function limiterEqual(a: TrackLimiterState, b: TrackLimiterState): boolean {
  return (
    a.enabled === b.enabled &&
    a.gainDb === b.gainDb &&
    a.ceilingDb === b.ceilingDb &&
    a.releaseMs === b.releaseMs &&
    a.autoRelease === b.autoRelease
  );
}

function deesserEqual(a: TrackDeEsserState, b: TrackDeEsserState): boolean {
  return (
    a.enabled === b.enabled &&
    a.mode === b.mode &&
    a.bandMode === b.bandMode &&
    a.thresholdDb === b.thresholdDb &&
    a.rangeDb === b.rangeDb &&
    a.minFreqHz === b.minFreqHz &&
    a.maxFreqHz === b.maxFreqHz &&
    a.lookahead === b.lookahead &&
    a.audition === b.audition
  );
}

function clipEqual(a: ClipState, b: ClipState): boolean {
  return (
    a.assetId === b.assetId &&
    a.startSample === b.startSample &&
    a.offsetSample === b.offsetSample &&
    a.lengthSamples === b.lengthSamples &&
    a.gainDb === b.gainDb &&
    a.fadeInSamples === b.fadeInSamples &&
    a.fadeOutSamples === b.fadeOutSamples
  );
}

const TRACK_COLORS = [
  "#60a5fa", // steel blue
  "#e87996", // muted rose
  "#4ade80", // sage green
  "#f0b458", // warm sand
  "#a78bfa", // violet
  "#fb7185", // coral
  "#2dd4bf", // teal
  "#fb923c", // amber orange
];

export type AutosaveStatus = "idle" | "saving" | "saved" | "unavailable";

export type BounceRange = "project" | "loop";

export interface BounceOptions {
  readonly bitDepth: WavBitDepth;
  readonly range: BounceRange;
  readonly normalize: boolean;
  readonly onProgress?: (progress: number) => void;
}

export interface BounceResult {
  readonly wavBuffer: ArrayBuffer;
  readonly peakDb: number;
  readonly durationSec: number;
  readonly renderMs: number;
  readonly realtimeFactor: number;
}

interface SerializedAssetMeta {
  readonly id: number;
  readonly name: string;
  readonly sampleRate: number;
  readonly lengthSamples: number;
}

interface SerializedProjectV1 {
  readonly version: 1;
  readonly nextClipId: number;
  readonly nextTakeId: number;
  readonly snapshot: ProjectSnapshot;
  readonly assets: readonly SerializedAssetMeta[];
}

function createDefaultTracks(): TrackState[] {
  return [
    {
      id: 0,
      name: "Beat",
      color: TRACK_COLORS[0]!,
      gainDb: 0,
      pan: 0,
      muted: false,
      solo: false,
      armed: false,
      clips: [],
      eq: { ...createDefaultEqState(), enabled: false },
      comp: { ...createDefaultCompState(), enabled: false },
      air: { ...createDefaultAirState(), enabled: false },
      tune: { ...createDefaultTuneState(), enabled: false },
      limiter: createDefaultLimiterState(),
      deesser: createDefaultTrackDeEsser(),
      fxChain: [],
    },
    {
      id: 1,
      name: "Lead Vocal",
      color: TRACK_COLORS[1]!,
      gainDb: 0,
      pan: 0,
      muted: false,
      solo: false,
      armed: false,
      clips: [],
      eq: { ...createDefaultEqState(), enabled: false },
      comp: { ...createDefaultCompState(), enabled: false },
      air: { ...createDefaultAirState(), enabled: false },
      tune: { ...createDefaultTuneState(), enabled: false },
      limiter: createDefaultLimiterState(),
      deesser: createDefaultTrackDeEsser(),
      fxChain: [],
    },
  ];
}

export class ProjectController {
  readonly audio = new AudioEngineClient();
  readonly assets = new Map<number, DecodedAsset>();
  private readonly storage = new ProjectStorageClient();
  private readonly pendingRestoredPcm = new Map<number, { left: Float32Array; right: Float32Array }>();
  private readonly fallbackPcm = new Map<number, { left: Float32Array; right: Float32Array }>();
  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private opfsAvailable = true;

  private nextClipId = 1;
  private nextTakeId = 1;
  private recStartSample = 0;
  private recTrackId: number | null = null;
  private recTransitioning = false;
  private liveRecBuf = new Float32Array(2048);
  private liveRecBuckets = 0;
  private liveRecLengthSamples = 0;

  readonly tracks: readonly TrackState[];
  private readonly setTracks: SetStoreFunction<TrackState[]>;

  readonly masterEq: TrackEqState;
  private readonly setMasterEq: SetStoreFunction<TrackEqState>;

  readonly masterComp: TrackCompState;
  private readonly setMasterComp: SetStoreFunction<TrackCompState>;

  readonly masterAir: TrackAirState;
  private readonly setMasterAir: SetStoreFunction<TrackAirState>;

  readonly masterTune: TrackTuneState;
  private readonly setMasterTune: SetStoreFunction<TrackTuneState>;

  readonly masterLimiter: TrackLimiterState;
  private readonly setMasterLimiter: SetStoreFunction<TrackLimiterState>;

  readonly masterDeEsser: TrackDeEsserState;
  private readonly setMasterDeEsser: SetStoreFunction<TrackDeEsserState>;

  readonly masterFxChain: () => readonly FxPluginId[];
  private readonly setMasterFxChain: (v: readonly FxPluginId[]) => void;

  readonly openFxTargets: () => readonly number[];
  private readonly setOpenFxTargets: (v: readonly number[]) => void;

  readonly fxZOrder: () => readonly number[];
  private readonly setFxZOrder: (v: readonly number[]) => void;

  readonly fxPluginRequest: () => { targetId: number; pluginId: FxPluginId; seq: number } | null;
  private readonly setFxPluginRequest: (v: { targetId: number; pluginId: FxPluginId; seq: number } | null) => void;
  private nextFxReqSeq = 1;

  readonly selection: SelectionManager<ProjectSelection>;
  readonly history = new HistoryManager<ProjectSnapshot>();
  private historyTxDepth = 0;

  readonly bpm: () => number;
  private readonly setBpmSignal: (v: number) => void;

  readonly playing: () => boolean;
  readonly setPlayingUi: (v: boolean) => void;

  readonly recording: () => boolean;
  private readonly setRecordingUi: (v: boolean) => void;

  readonly micDevices: () => readonly MicDeviceInfo[];
  private readonly setMicDevices: (v: readonly MicDeviceInfo[]) => void;

  readonly selectedMicId: () => string;
  private readonly setSelectedMicId: (v: string) => void;

  readonly micChannelMode: () => MicChannelMode;
  private readonly setMicChannelModeSignal: (v: MicChannelMode) => void;

  readonly micGainDb: () => number;
  private readonly setMicGainDbSignal: (v: number) => void;

  readonly monitoring: () => boolean;
  private readonly setMonitoringSignal: (v: boolean) => void;

  readonly latencyOffsetMs: () => number;
  private readonly setLatencyOffsetMsSignal: (v: number) => void;

  readonly loopEnabled: () => boolean;
  private readonly setLoopEnabledSignal: (v: boolean) => void;

  readonly loopStartSample: () => number;
  readonly loopEndSample: () => number;
  private readonly setLoopStartSignal: (v: number) => void;
  private readonly setLoopEndSignal: (v: number) => void;

  readonly metronome: () => boolean;
  private readonly setMetronomeSignal: (v: boolean) => void;

  readonly snapEnabled: () => boolean;
  private readonly setSnapEnabledSignal: (v: boolean) => void;

  readonly masterGainDb: () => number;
  private readonly setMasterGainDbSignal: (v: number) => void;

  readonly statusText: () => string;
  readonly setStatusText: (v: string) => void;

  readonly autosaveStatus: () => AutosaveStatus;
  private readonly setAutosaveStatus: (v: AutosaveStatus) => void;

  constructor() {
    const [tracks, setTracks] = createStore<TrackState[]>(createDefaultTracks());
    this.tracks = tracks;
    this.setTracks = setTracks;

    const [masterEq, setMasterEq] = createStore<TrackEqState>({ ...createDefaultEqState(), enabled: false });
    this.masterEq = masterEq;
    this.setMasterEq = setMasterEq;

    const [masterComp, setMasterComp] = createStore<TrackCompState>({
      ...createDefaultCompState(),
      enabled: false,
    });
    this.masterComp = masterComp;
    this.setMasterComp = setMasterComp;

    const [masterAir, setMasterAir] = createStore<TrackAirState>({
      ...createDefaultAirState(),
      enabled: false,
    });
    this.masterAir = masterAir;
    this.setMasterAir = setMasterAir;

    const [masterTune, setMasterTune] = createStore<TrackTuneState>({
      ...createDefaultTuneState(),
      enabled: false,
    });
    this.masterTune = masterTune;
    this.setMasterTune = setMasterTune;

    const [masterLimiter, setMasterLimiter] = createStore<TrackLimiterState>(createDefaultLimiterState());
    this.masterLimiter = masterLimiter;
    this.setMasterLimiter = setMasterLimiter;

    const [masterDeEsser, setMasterDeEsser] = createStore<TrackDeEsserState>(createDefaultTrackDeEsser());
    this.masterDeEsser = masterDeEsser;
    this.setMasterDeEsser = setMasterDeEsser;

    const [masterFxChain, setMasterFxChain] = createSignal<readonly FxPluginId[]>([]);
    this.masterFxChain = masterFxChain;
    this.setMasterFxChain = setMasterFxChain;

    const [openFxTargets, setOpenFxTargets] = createSignal<readonly number[]>([]);
    this.openFxTargets = openFxTargets;
    this.setOpenFxTargets = setOpenFxTargets;

    const [fxZOrder, setFxZOrder] = createSignal<readonly number[]>([]);
    this.fxZOrder = fxZOrder;
    this.setFxZOrder = setFxZOrder;

    const [fxPluginRequest, setFxPluginRequest] = createSignal<{
      targetId: number;
      pluginId: FxPluginId;
      seq: number;
    } | null>(null);
    this.fxPluginRequest = fxPluginRequest;
    this.setFxPluginRequest = setFxPluginRequest;

    const [bpm, setBpm] = createSignal(120);
    this.bpm = bpm;
    this.setBpmSignal = setBpm;

    const [playing, setPlaying] = createSignal(false);
    this.playing = playing;
    this.setPlayingUi = setPlaying;

    const [recording, setRecordingUi] = createSignal(false);
    this.recording = recording;
    this.setRecordingUi = setRecordingUi;

    const [micDevices, setMicDevices] = createSignal<readonly MicDeviceInfo[]>([]);
    this.micDevices = micDevices;
    this.setMicDevices = setMicDevices;

    const [selectedMicId, setSelectedMicId] = createSignal("");
    this.selectedMicId = selectedMicId;
    this.setSelectedMicId = setSelectedMicId;

    const [micChannelMode, setMicChannelModeSignal] = createSignal<MicChannelMode>(0);
    this.micChannelMode = micChannelMode;
    this.setMicChannelModeSignal = setMicChannelModeSignal;

    const [micGainDb, setMicGainDbSignal] = createSignal(0);
    this.micGainDb = micGainDb;
    this.setMicGainDbSignal = setMicGainDbSignal;

    const [monitoring, setMonitoringSignal] = createSignal(false);
    this.monitoring = monitoring;
    this.setMonitoringSignal = setMonitoringSignal;

    const [latencyOffsetMs, setLatencyOffsetMsSignal] = createSignal(0);
    this.latencyOffsetMs = latencyOffsetMs;
    this.setLatencyOffsetMsSignal = setLatencyOffsetMsSignal;

    const [loopEnabled, setLoopEnabled] = createSignal(true);
    this.loopEnabled = loopEnabled;
    this.setLoopEnabledSignal = setLoopEnabled;

    const [loopStart, setLoopStart] = createSignal(0);
    const [loopEnd, setLoopEnd] = createSignal(48_000 * 8); // 4 bars @ 120 BPM
    this.loopStartSample = loopStart;
    this.loopEndSample = loopEnd;
    this.setLoopStartSignal = setLoopStart;
    this.setLoopEndSignal = setLoopEnd;

    const [metronome, setMetronome] = createSignal(false);
    this.metronome = metronome;
    this.setMetronomeSignal = setMetronome;

    const [snapEnabled, setSnapEnabled] = createSignal(true);
    this.snapEnabled = snapEnabled;
    this.setSnapEnabledSignal = setSnapEnabled;

    const [masterGainDb, setMasterGainDb] = createSignal(0);
    this.masterGainDb = masterGainDb;
    this.setMasterGainDbSignal = setMasterGainDb;

    const [statusText, setStatusText] = createSignal("Ready — drop an audio file or load Demo Beat");
    this.statusText = statusText;
    this.setStatusText = setStatusText;

    const [autosaveStatus, setAutosaveStatus] = createSignal<AutosaveStatus>("idle");
    this.autosaveStatus = autosaveStatus;
    this.setAutosaveStatus = setAutosaveStatus;

    this.audio.onAssetPcm = (assetId, left, right) => {
      if (this.opfsAvailable) {
        void this.storage.saveAsset(assetId, left, right);
      } else {
        this.fallbackPcm.set(assetId, { left: new Float32Array(left), right: new Float32Array(right) });
      }
    };

    this.selection = new SelectionManager<ProjectSelection>({
      onSelect: (item) => {
        const hint = item.remove ? " — press Delete to remove" : "";
        this.setStatusText(`Selected ${item.label}${hint}`);
      },
      onClear: () => {
        if (this.statusText().startsWith("Selected ")) {
          this.setStatusText("Ready");
        }
      },
    });
  }

  private syncedOnce = false;

  private captureSnapshot(): ProjectSnapshot {
    return {
      bpm: this.bpm(),
      loopEnabled: this.loopEnabled(),
      loopStartSample: this.loopStartSample(),
      loopEndSample: this.loopEndSample(),
      masterGainDb: this.masterGainDb(),
      masterEq: cloneEq(this.masterEq),
      masterComp: cloneComp(this.masterComp),
      masterAir: cloneAir(this.masterAir),
      masterTune: cloneTune(this.masterTune),
      masterLimiter: cloneLimiter(this.masterLimiter),
      masterDeEsser: cloneTrackDeEsser(this.masterDeEsser),
      masterFxChain: [...this.masterFxChain()],
      tracks: cloneTracks(this.tracks),
    };
  }

  private recordUndo(label: string, mergeKey?: string): void {
    if (this.historyTxDepth > 0) return;
    const discarded = this.history.push(label, this.captureSnapshot(), mergeKey);
    if (discarded) {
      this.gcUnusedAssets();
    }
    this.scheduleAutosave();
  }

  private runHistoryTx<T>(label: string, fn: () => T): T {
    this.recordUndo(label);
    this.historyTxDepth++;
    try {
      return fn();
    } finally {
      this.historyTxDepth--;
      this.scheduleAutosave();
    }
  }

  private scheduleAutosave(): void {
    if (!this.opfsAvailable) return;
    if (this.autosaveTimer !== null) {
      clearTimeout(this.autosaveTimer);
    }
    this.setAutosaveStatus("saving");
    this.autosaveTimer = setTimeout(() => {
      this.autosaveTimer = null;
      void this.flushAutosave();
    }, 600);
  }

  private async flushAutosave(): Promise<void> {
    if (!this.opfsAvailable) return;
    const snapshot = this.captureSnapshot();
    const usedIds = new Set<number>();
    for (const track of snapshot.tracks) {
      for (const clip of track.clips) {
        usedIds.add(clip.assetId);
      }
    }
    const assets: SerializedAssetMeta[] = [];
    for (const id of usedIds) {
      const asset = this.assets.get(id);
      if (asset) {
        assets.push({
          id: asset.id,
          name: asset.name,
          sampleRate: asset.sampleRate,
          lengthSamples: asset.lengthSamples,
        });
      }
    }
    const payload: SerializedProjectV1 = {
      version: 1,
      nextClipId: this.nextClipId,
      nextTakeId: this.nextTakeId,
      snapshot,
      assets,
    };
    const res = await this.storage.saveProject(JSON.stringify(payload));
    if (!res.available) {
      this.opfsAvailable = false;
      this.setAutosaveStatus("unavailable");
      return;
    }
    this.setAutosaveStatus(res.ok ? "saved" : "idle");
  }

  async restoreFromOpfs(): Promise<boolean> {
    const loaded = await this.storage.loadProject();
    if (!loaded.available) {
      this.opfsAvailable = false;
      this.setAutosaveStatus("unavailable");
      return false;
    }
    if (!loaded.json) return false;

    let parsed: SerializedProjectV1;
    try {
      parsed = JSON.parse(loaded.json) as SerializedProjectV1;
    } catch {
      return false;
    }
    if (parsed.version !== 1 || !parsed.snapshot || !Array.isArray(parsed.snapshot.tracks)) {
      return false;
    }

    const pcmMap = new Map(loaded.assets.map((a) => [a.id, a]));
    const loadedAssetIds = new Set<number>();
    for (const meta of parsed.assets ?? []) {
      const pcm = pcmMap.get(meta.id);
      if (!pcm) continue;
      const peaks = buildPeakPyramid(pcm.left, pcm.right);
      this.assets.set(meta.id, {
        id: meta.id,
        name: meta.name,
        sampleRate: meta.sampleRate,
        lengthSamples: meta.lengthSamples,
        peaks,
      });
      this.pendingRestoredPcm.set(meta.id, { left: pcm.left, right: pcm.right });
      loadedAssetIds.add(meta.id);
    }

    // Filter out clips whose audio asset failed to load so we never reference missing audio.
    const restoredSnapshot: ProjectSnapshot = {
      ...parsed.snapshot,
      masterLimiter: parsed.snapshot.masterLimiter
        ? cloneLimiter(parsed.snapshot.masterLimiter)
        : createDefaultLimiterState(),
      masterDeEsser: parsed.snapshot.masterDeEsser
        ? cloneTrackDeEsser(parsed.snapshot.masterDeEsser)
        : createDefaultTrackDeEsser(),
      tracks: parsed.snapshot.tracks.map((t) => ({
        ...t,
        limiter: t.limiter ? cloneLimiter(t.limiter) : createDefaultLimiterState(),
        deesser: t.deesser ? cloneTrackDeEsser(t.deesser) : createDefaultTrackDeEsser(),
        clips: t.clips
          .filter((c) => loadedAssetIds.has(c.assetId))
          .map((c) => ({
            ...c,
            fadeInSamples: typeof c.fadeInSamples === "number" ? c.fadeInSamples : 0,
            fadeOutSamples: typeof c.fadeOutSamples === "number" ? c.fadeOutSamples : 0,
          })),
      })),
    };

    const prev = this.captureSnapshot();
    this.nextClipId = Math.max(1, parsed.nextClipId || 1);
    this.nextTakeId = Math.max(1, parsed.nextTakeId || 1);
    this.audio.syncAssetIdCounter(loadedAssetIds);
    this.history.clear();
    this.applySnapshot(prev, restoredSnapshot);
    this.setAutosaveStatus("saved");
    const clipCount = restoredSnapshot.tracks.reduce((sum, t) => sum + t.clips.length, 0);
    this.setStatusText(
      clipCount > 0
        ? `Restored autosaved session (${restoredSnapshot.tracks.length} tracks, ${clipCount} clips)`
        : "Restored autosaved session",
    );
    return true;
  }

  async newProject(): Promise<void> {
    if (this.recording() || this.recTransitioning) return;
    if (this.autosaveTimer !== null) {
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
    }
    this.audio.commands.setPlaying(false);
    this.audio.commands.seek(0);
    this.setPlayingUi(false);

    const prev = this.captureSnapshot();
    const fresh: ProjectSnapshot = {
      bpm: 120,
      loopEnabled: true,
      loopStartSample: 0,
      loopEndSample: this.audio.sampleRate * 8,
      masterGainDb: 0,
      masterEq: { ...createDefaultEqState(), enabled: false },
      masterComp: { ...createDefaultCompState(), enabled: false },
      masterAir: { ...createDefaultAirState(), enabled: false },
      masterTune: { ...createDefaultTuneState(), enabled: false },
      masterLimiter: createDefaultLimiterState(),
      masterDeEsser: createDefaultTrackDeEsser(),
      masterFxChain: [],
      tracks: createDefaultTracks(),
    };

    this.selection.clear();
    this.history.clear();
    this.applySnapshot(prev, fresh);

    for (const assetId of Array.from(this.assets.keys())) {
      this.assets.delete(assetId);
      this.audio.freeAsset(assetId);
    }
    this.pendingRestoredPcm.clear();
    this.fallbackPcm.clear();
    this.audio.resetAssetIds();
    this.nextClipId = 1;
    this.nextTakeId = 1;

    if (this.opfsAvailable) {
      await this.storage.clearProject();
      this.setAutosaveStatus("idle");
    }
    this.setStatusText("Started new project");
  }

  getProjectEndSample(): number {
    let maxEnd = 0;
    for (const track of this.tracks) {
      for (const clip of track.clips) {
        const end = clip.startSample + clip.lengthSamples;
        if (end > maxEnd) maxEnd = end;
      }
    }
    return maxEnd;
  }

  async bounceWav(options: BounceOptions): Promise<BounceResult> {
    const snapshot = this.captureSnapshot();
    const sr = this.audio.sampleRate;
    const startSample = options.range === "loop" ? snapshot.loopStartSample : 0;
    const rawEnd =
      options.range === "loop"
        ? snapshot.loopEndSample
        : this.getProjectEndSample() + Math.round(sr * 0.5); // 0.5s tail for FX decay
    const endSample = Math.max(startSample, rawEnd);
    if (endSample <= startSample) {
      throw new Error("Nothing to export — add audio clips or set a valid loop region");
    }

    const usedIds = new Set<number>();
    for (const track of snapshot.tracks) {
      for (const clip of track.clips) {
        usedIds.add(clip.assetId);
      }
    }

    const assetPcm: { id: number; left: Float32Array; right: Float32Array }[] = [];
    const opfsToLoad: { id: number; lengthSamples: number }[] = [];
    for (const id of usedIds) {
      const pending = this.pendingRestoredPcm.get(id);
      if (pending) {
        assetPcm.push({ id, left: new Float32Array(pending.left), right: new Float32Array(pending.right) });
        continue;
      }
      const fb = this.fallbackPcm.get(id);
      if (fb) {
        assetPcm.push({ id, left: new Float32Array(fb.left), right: new Float32Array(fb.right) });
        continue;
      }
      const meta = this.assets.get(id);
      if (meta) {
        opfsToLoad.push({ id: meta.id, lengthSamples: meta.lengthSamples });
      }
    }

    if (opfsToLoad.length > 0) {
      const loaded = await this.storage.loadAssets(opfsToLoad);
      for (const item of loaded.assets) {
        assetPcm.push({ id: item.id, left: item.left, right: item.right });
      }
    }

    this.setStatusText("Rendering offline WAV mixdown...");
    const worker = new RenderWorker();
    const transfers: Transferable[] = [];
    for (const item of assetPcm) {
      transfers.push(item.left.buffer, item.right.buffer);
    }

    return new Promise<BounceResult>((resolve, reject) => {
      worker.onmessage = (
        ev: MessageEvent<
          | { type: "progress"; progress: number }
          | {
              type: "done";
              wavBuffer: ArrayBuffer;
              peakDb: number;
              durationSec: number;
              renderMs: number;
              realtimeFactor: number;
            }
          | { type: "error"; message: string }
        >,
      ) => {
        const msg = ev.data;
        if (msg.type === "progress") {
          options.onProgress?.(msg.progress);
        } else if (msg.type === "done") {
          worker.terminate();
          this.setStatusText(
            `Exported WAV (${msg.realtimeFactor.toFixed(1)}x realtime, peak ${msg.peakDb.toFixed(1)} dBFS)`,
          );
          resolve({
            wavBuffer: msg.wavBuffer,
            peakDb: msg.peakDb,
            durationSec: msg.durationSec,
            renderMs: msg.renderMs,
            realtimeFactor: msg.realtimeFactor,
          });
        } else if (msg.type === "error") {
          worker.terminate();
          this.setStatusText(`Export failed: ${msg.message}`);
          reject(new Error(msg.message));
        }
      };
      worker.onerror = (err) => {
        worker.terminate();
        reject(new Error(err.message || "Offline render worker crashed"));
      };

      const req: OfflineRenderRequest = {
        type: "render",
        sampleRate: sr,
        startSample,
        endSample,
        bitDepth: options.bitDepth,
        normalize: options.normalize,
        snapshot,
        assets: assetPcm,
      };
      worker.postMessage(req, transfers);
    });
  }

  private gcUnusedAssets(): void {
    const used = new Set<number>();
    for (const t of this.tracks) {
      for (const clip of t.clips) {
        used.add(clip.assetId);
      }
    }
    this.history.forEachSnapshot((snap) => {
      for (const t of snap.tracks) {
        for (const clip of t.clips) {
          used.add(clip.assetId);
        }
      }
    });
    for (const assetId of Array.from(this.assets.keys())) {
      if (!used.has(assetId)) {
        this.assets.delete(assetId);
        this.pendingRestoredPcm.delete(assetId);
        this.fallbackPcm.delete(assetId);
        this.audio.freeAsset(assetId);
        if (this.opfsAvailable) {
          void this.storage.deleteAsset(assetId);
        }
      }
    }
  }

  undo(): boolean {
    if (this.recording() || this.recTransitioning) return false;
    const prev = this.captureSnapshot();
    const entry = this.history.undo(prev);
    if (!entry) return false;
    this.applySnapshot(prev, entry.snapshot);
    this.scheduleAutosave();
    this.setStatusText(`Undid: ${entry.label}`);
    return true;
  }

  redo(): boolean {
    if (this.recording() || this.recTransitioning) return false;
    const prev = this.captureSnapshot();
    const entry = this.history.redo(prev);
    if (!entry) return false;
    this.applySnapshot(prev, entry.snapshot);
    this.scheduleAutosave();
    this.setStatusText(`Redid: ${entry.label}`);
    return true;
  }

  private diffSyncEq(targetId: number, prevEq: TrackEqState, nextEq: TrackEqState): void {
    const c = this.audio.commands;
    if (prevEq.enabled !== nextEq.enabled) {
      c.setEqEnabled(targetId, nextEq.enabled);
    }
    if (prevEq.outputGainDb !== nextEq.outputGainDb) {
      c.setEqOutputGainDb(targetId, nextEq.outputGainDb);
    }
    for (let i = 0; i < MAX_EQ_BANDS; i++) {
      const pa = prevEq.bands[i];
      const nb = nextEq.bands[i];
      if (nb && (!pa || !eqBandEqual(pa, nb))) {
        c.setEqBand(
          targetId,
          nb.index,
          nb.enabled,
          nb.bypassed,
          nb.filterType,
          nb.slope,
          nb.freqHz,
          nb.gainDb,
          nb.q,
        );
      }
    }
  }

  private diffSyncComp(targetId: number, prevComp: TrackCompState, nextComp: TrackCompState): void {
    if (!compEqual(prevComp, nextComp)) {
      this.syncCompToEngine(targetId, nextComp);
    }
  }

  private diffSyncAir(targetId: number, prevAir: TrackAirState, nextAir: TrackAirState): void {
    if (!airDspEqual(prevAir, nextAir)) {
      this.syncAirToEngine(targetId, nextAir);
    }
  }

  private diffSyncTune(targetId: number, prevTune: TrackTuneState, nextTune: TrackTuneState): void {
    if (!tuneDspEqual(prevTune, nextTune)) {
      this.syncTuneToEngine(targetId, nextTune);
    }
  }

  private diffSyncLimiter(targetId: number, prevLim: TrackLimiterState, nextLim: TrackLimiterState): void {
    if (!limiterEqual(prevLim, nextLim)) {
      this.syncLimiterToEngine(targetId, nextLim);
    }
  }

  private diffSyncDeEsser(targetId: number, prevDs: TrackDeEsserState, nextDs: TrackDeEsserState): void {
    if (!deesserEqual(prevDs, nextDs)) {
      this.syncDeEsserToEngine(targetId, nextDs);
    }
  }

  private applySnapshot(prev: ProjectSnapshot, next: ProjectSnapshot): void {
    const armedTrackId = this.armedTrack()?.id ?? null;
    const restoredTracks = cloneTracks(next.tracks, armedTrackId);
    if (armedTrackId !== null && !restoredTracks.some((t) => t.id === armedTrackId)) {
      this.audio.disableMic();
    }

    this.setBpmSignal(next.bpm);
    this.setLoopEnabledSignal(next.loopEnabled);
    this.setLoopStartSignal(next.loopStartSample);
    this.setLoopEndSignal(next.loopEndSample);
    this.setMasterGainDbSignal(next.masterGainDb);
    this.setMasterEq(reconcile(cloneEq(next.masterEq)));
    this.setMasterComp(reconcile(cloneComp(next.masterComp)));
    this.setMasterAir(reconcile(cloneAir(next.masterAir)));
    this.setMasterTune(reconcile(cloneTune(next.masterTune)));
    this.setMasterLimiter(reconcile(cloneLimiter(next.masterLimiter)));
    this.setMasterDeEsser(reconcile(cloneTrackDeEsser(next.masterDeEsser)));
    this.setMasterFxChain([...next.masterFxChain]);
    this.setTracks(reconcile(restoredTracks, { key: "id" }));

    const nextTrackIds = new Set(next.tracks.map((t) => t.id));
    for (const openId of this.openFxTargets()) {
      if (openId !== MASTER_TRACK_ID && !nextTrackIds.has(openId)) {
        this.closeFx(openId);
      }
    }

    const nextTrackMap = new Map(next.tracks.map((t) => [t.id, t]));
    this.selection.clearWhere((sel) => {
      if (sel.kind === "clip") {
        const track = nextTrackMap.get(sel.trackId);
        return !track || !track.clips.some((c) => c.id === sel.clipId);
      }
      if (sel.kind === "eq-band") {
        const chain = sel.targetId === MASTER_TRACK_ID ? next.masterFxChain : nextTrackMap.get(sel.targetId)?.fxChain;
        const eq = sel.targetId === MASTER_TRACK_ID ? next.masterEq : nextTrackMap.get(sel.targetId)?.eq;
        return !chain?.includes("eq") || !eq?.bands[sel.bandIdx]?.enabled;
      }
      const chain = sel.targetId === MASTER_TRACK_ID ? next.masterFxChain : nextTrackMap.get(sel.targetId)?.fxChain;
      return !chain?.includes(sel.pluginId);
    });

    if (!this.syncedOnce) return;

    const c = this.audio.commands;
    if (prev.bpm !== next.bpm) {
      c.setBpm(next.bpm);
    }
    if (
      prev.loopEnabled !== next.loopEnabled ||
      prev.loopStartSample !== next.loopStartSample ||
      prev.loopEndSample !== next.loopEndSample
    ) {
      c.setLoop(next.loopEnabled, next.loopStartSample, next.loopEndSample);
    }
    if (prev.masterGainDb !== next.masterGainDb) {
      c.setMasterGainDb(next.masterGainDb);
    }

    this.diffSyncEq(MASTER_TRACK_ID, prev.masterEq, next.masterEq);
    this.diffSyncComp(MASTER_TRACK_ID, prev.masterComp, next.masterComp);
    this.diffSyncAir(MASTER_TRACK_ID, prev.masterAir, next.masterAir);
    this.diffSyncTune(MASTER_TRACK_ID, prev.masterTune, next.masterTune);
    this.diffSyncLimiter(MASTER_TRACK_ID, prev.masterLimiter, next.masterLimiter);
    this.diffSyncDeEsser(MASTER_TRACK_ID, prev.masterDeEsser, next.masterDeEsser);
    const [prevMasterLo, prevMasterHi] = packFxOrder(prev.masterFxChain);
    const [nextMasterLo, nextMasterHi] = packFxOrder(next.masterFxChain);
    if (prevMasterLo !== nextMasterLo || prevMasterHi !== nextMasterHi) {
      c.setFxOrder(MASTER_TRACK_ID, nextMasterLo, nextMasterHi);
    }

    const prevTrackMap = new Map(prev.tracks.map((t) => [t.id, t]));
    for (const prevTrack of prev.tracks) {
      if (!nextTrackMap.has(prevTrack.id)) {
        c.setTrackActive(prevTrack.id, false);
      }
    }

    for (const nextTrack of next.tracks) {
      const prevTrack = prevTrackMap.get(nextTrack.id);
      if (!prevTrack) {
        c.setTrackActive(nextTrack.id, true);
        c.setTrackGainDb(nextTrack.id, nextTrack.gainDb);
        c.setTrackPan(nextTrack.id, nextTrack.pan);
        c.setTrackMute(nextTrack.id, nextTrack.muted);
        c.setTrackSolo(nextTrack.id, nextTrack.solo);
        this.syncEqToEngine(nextTrack.id, nextTrack.eq);
        this.syncCompToEngine(nextTrack.id, nextTrack.comp);
        this.syncAirToEngine(nextTrack.id, nextTrack.air);
        this.syncTuneToEngine(nextTrack.id, nextTrack.tune);
        this.syncLimiterToEngine(nextTrack.id, nextTrack.limiter);
        this.syncDeEsserToEngine(nextTrack.id, nextTrack.deesser);
        const [lo, hi] = packFxOrder(nextTrack.fxChain);
        c.setFxOrder(nextTrack.id, lo, hi);
        for (const clip of nextTrack.clips) {
          c.upsertClip(
            nextTrack.id,
            clip.id,
            clip.assetId,
            clip.startSample,
            clip.offsetSample,
            clip.lengthSamples,
            clip.gainDb,
            clip.fadeInSamples,
            clip.fadeOutSamples,
          );
        }
        continue;
      }

      if (prevTrack.gainDb !== nextTrack.gainDb) c.setTrackGainDb(nextTrack.id, nextTrack.gainDb);
      if (prevTrack.pan !== nextTrack.pan) c.setTrackPan(nextTrack.id, nextTrack.pan);
      if (prevTrack.muted !== nextTrack.muted) c.setTrackMute(nextTrack.id, nextTrack.muted);
      if (prevTrack.solo !== nextTrack.solo) c.setTrackSolo(nextTrack.id, nextTrack.solo);

      this.diffSyncEq(nextTrack.id, prevTrack.eq, nextTrack.eq);
      this.diffSyncComp(nextTrack.id, prevTrack.comp, nextTrack.comp);
      this.diffSyncAir(nextTrack.id, prevTrack.air, nextTrack.air);
      this.diffSyncTune(nextTrack.id, prevTrack.tune, nextTrack.tune);
      this.diffSyncLimiter(nextTrack.id, prevTrack.limiter, nextTrack.limiter);
      this.diffSyncDeEsser(nextTrack.id, prevTrack.deesser, nextTrack.deesser);
      const [prevLo, prevHi] = packFxOrder(prevTrack.fxChain);
      const [nextLo, nextHi] = packFxOrder(nextTrack.fxChain);
      if (prevLo !== nextLo || prevHi !== nextHi) {
        c.setFxOrder(nextTrack.id, nextLo, nextHi);
      }

      const prevClips = new Map(prevTrack.clips.map((cl) => [cl.id, cl]));
      const nextClips = new Set(nextTrack.clips.map((cl) => cl.id));
      for (const pc of prevTrack.clips) {
        if (!nextClips.has(pc.id)) {
          c.removeClip(nextTrack.id, pc.id);
        }
      }
      for (const nc of nextTrack.clips) {
        const pc = prevClips.get(nc.id);
        if (!pc || !clipEqual(pc, nc)) {
          c.upsertClip(
            nextTrack.id,
            nc.id,
            nc.assetId,
            nc.startSample,
            nc.offsetSample,
            nc.lengthSamples,
            nc.gainDb,
            nc.fadeInSamples,
            nc.fadeOutSamples,
          );
        }
      }
    }
  }

  async ensureAudioReady(): Promise<void> {
    await this.audio.ensureStarted();
    if (this.pendingRestoredPcm.size > 0) {
      const entries = Array.from(this.pendingRestoredPcm.entries());
      this.pendingRestoredPcm.clear();
      for (const [assetId, pcm] of entries) {
        await this.audio.loadRestoredAsset(assetId, pcm.left, pcm.right);
      }
    }
    if (!this.syncedOnce) {
      this.syncedOnce = true;
      this.syncAllToEngine();
    }
  }

  private syncEqToEngine(targetId: number, eq: TrackEqState): void {
    const c = this.audio.commands;
    c.setEqEnabled(targetId, eq.enabled);
    c.setEqOutputGainDb(targetId, eq.outputGainDb);
    for (const band of eq.bands) {
      c.setEqBand(
        targetId,
        band.index,
        band.enabled,
        band.bypassed,
        band.filterType,
        band.slope,
        band.freqHz,
        band.gainDb,
        band.q,
      );
    }
  }

  private syncCompToEngine(targetId: number, comp: TrackCompState): void {
    this.audio.commands.setCompParams(
      targetId,
      comp.enabled,
      comp.mode,
      comp.analog,
      comp.peakReduction,
      comp.gain,
      comp.hiFreq,
      comp.mix * 0.01,
    );
  }

  private syncAirToEngine(targetId: number, air: TrackAirState): void {
    this.audio.commands.setAirParams(targetId, air.enabled, air.midAir, air.highAir, air.trimDb);
  }

  private syncTuneToEngine(targetId: number, tune: TrackTuneState): void {
    this.audio.commands.setTuneParams(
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

  private syncLimiterToEngine(targetId: number, lim: TrackLimiterState): void {
    this.audio.commands.setLimiterParams(
      targetId,
      lim.enabled,
      lim.gainDb,
      lim.ceilingDb,
      lim.releaseMs,
      lim.autoRelease,
    );
  }

  private syncDeEsserToEngine(targetId: number, ds: TrackDeEsserState): void {
    this.audio.commands.setDeEsserParams(
      targetId,
      ds.enabled,
      ds.mode,
      ds.bandMode,
      ds.thresholdDb,
      ds.rangeDb,
      ds.minFreqHz,
      ds.maxFreqHz,
      ds.lookahead,
      ds.audition,
    );
  }

  private syncAllToEngine(): void {
    const c = this.audio.commands;
    c.setBpm(this.bpm());
    c.setLoop(this.loopEnabled(), this.loopStartSample(), this.loopEndSample());
    c.setMetronome(this.metronome());
    c.setMasterGainDb(this.masterGainDb());
    this.syncEqToEngine(MASTER_TRACK_ID, this.masterEq);
    this.syncCompToEngine(MASTER_TRACK_ID, this.masterComp);
    this.syncAirToEngine(MASTER_TRACK_ID, this.masterAir);
    this.syncTuneToEngine(MASTER_TRACK_ID, this.masterTune);
    this.syncLimiterToEngine(MASTER_TRACK_ID, this.masterLimiter);
    this.syncDeEsserToEngine(MASTER_TRACK_ID, this.masterDeEsser);
    const [mLo, mHi] = packFxOrder(this.masterFxChain());
    c.setFxOrder(MASTER_TRACK_ID, mLo, mHi);
    for (const t of this.tracks) {
      c.setTrackActive(t.id, true);
      c.setTrackGainDb(t.id, t.gainDb);
      c.setTrackPan(t.id, t.pan);
      c.setTrackMute(t.id, t.muted);
      c.setTrackSolo(t.id, t.solo);
      this.syncEqToEngine(t.id, t.eq);
      this.syncCompToEngine(t.id, t.comp);
      this.syncAirToEngine(t.id, t.air);
      this.syncTuneToEngine(t.id, t.tune);
      this.syncLimiterToEngine(t.id, t.limiter);
      this.syncDeEsserToEngine(t.id, t.deesser);
      const [tLo, tHi] = packFxOrder(t.fxChain);
      c.setFxOrder(t.id, tLo, tHi);
      for (const clip of t.clips) {
        c.upsertClip(
          t.id,
          clip.id,
          clip.assetId,
          clip.startSample,
          clip.offsetSample,
          clip.lengthSamples,
          clip.gainDb,
          clip.fadeInSamples,
          clip.fadeOutSamples,
        );
      }
    }
    const front = this.focusedFxTarget();
    c.setAnalyzerTarget(front ?? ANALYZER_NONE);
    const armed = this.armedTrack();
    c.setMonitorTrack(this.monitoring() && armed ? armed.id : MONITOR_TRACK_NONE);
    c.setMicConfig(10 ** (this.micGainDb() / 20), this.micChannelMode());
  }

  armedTrack(): TrackState | undefined {
    return this.tracks.find((t) => t.armed);
  }

  getLiveRecPreview(): LiveRecordingPreview | null {
    if (!this.recording() || this.recTrackId === null) return null;
    return {
      trackId: this.recTrackId,
      startSample: this.recStartSample,
      lengthSamples: this.liveRecLengthSamples,
      blockSize: 64,
      peaks: this.liveRecBuf,
      bucketCount: this.liveRecBuckets,
    };
  }

  private pushLiveRecPeaks(chunk: Float32Array, totalFrames: number): void {
    this.liveRecLengthSamples = totalFrames;
    const needed = this.liveRecBuckets * 2 + chunk.length;
    if (needed > this.liveRecBuf.length) {
      let nextLen = this.liveRecBuf.length;
      while (nextLen < needed) nextLen *= 2;
      const grown = new Float32Array(nextLen);
      grown.set(this.liveRecBuf.subarray(0, this.liveRecBuckets * 2));
      this.liveRecBuf = grown;
    }
    this.liveRecBuf.set(chunk, this.liveRecBuckets * 2);
    this.liveRecBuckets += chunk.length >>> 1;
  }

  private syncMicConfigToEngine(): void {
    this.audio.commands.setMicConfig(10 ** (this.micGainDb() / 20), this.micChannelMode());
  }

  async toggleTrackArm(trackId: number): Promise<void> {
    const track = this.tracks.find((t) => t.id === trackId);
    if (!track) return;

    if (this.recording()) {
      await this.stopRecording();
    }

    if (track.armed) {
      this.setTracks((t) => t.id === trackId, "armed", false);
      this.audio.disableMic();
      this.setStatusText(`Disarmed ${track.name}`);
      return;
    }

    this.setTracks(() => true, "armed", false);
    this.setTracks((t) => t.id === trackId, "armed", true);
    try {
      const devices = await this.audio.enableMic(this.selectedMicId() || undefined);
      this.setMicDevices(devices);
      this.syncMicConfigToEngine();
      this.audio.commands.setMonitorTrack(this.monitoring() ? trackId : MONITOR_TRACK_NONE);
      this.setStatusText(`Armed ${track.name} — press R or Rec to record`);
    } catch (err) {
      this.setTracks((t) => t.id === trackId, "armed", false);
      this.setStatusText(`Mic error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async setMicDevice(deviceId: string): Promise<void> {
    this.setSelectedMicId(deviceId);
    if (this.armedTrack() && !this.recording()) {
      try {
        const devices = await this.audio.enableMic(deviceId || undefined);
        this.setMicDevices(devices);
        this.syncMicConfigToEngine();
      } catch (err) {
        this.setStatusText(`Mic switch error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  setMicChannelMode(mode: MicChannelMode): void {
    this.setMicChannelModeSignal(mode);
    this.syncMicConfigToEngine();
  }

  setMicGainDb(db: number): void {
    const clamped = Math.max(-24, Math.min(24, Math.round(db * 10) / 10));
    this.setMicGainDbSignal(clamped);
    this.syncMicConfigToEngine();
  }

  toggleMonitoring(): void {
    const next = !this.monitoring();
    this.setMonitoringSignal(next);
    const armed = this.armedTrack();
    this.audio.commands.setMonitorTrack(next && armed ? armed.id : MONITOR_TRACK_NONE);
  }

  setLatencyOffsetMs(ms: number): void {
    const clamped = Math.max(-100, Math.min(200, Math.round(ms)));
    this.setLatencyOffsetMsSignal(clamped);
  }

  async toggleRecord(): Promise<void> {
    if (this.recTransitioning) return;
    if (this.recording()) {
      await this.stopRecording();
      return;
    }

    this.recTransitioning = true;
    try {
      await this.ensureAudioReady();
      let armed = this.armedTrack();
      if (!armed) {
        const target =
          this.tracks.find((t) => t.id === 1) ?? this.tracks[0] ?? this.tracks.find((t) => t.id === this.addTrack("Vocal"));
        if (!target) return;
        this.setTracks(() => true, "armed", false);
        this.setTracks((t) => t.id === target.id, "armed", true);
        armed = this.armedTrack();
      }
      if (!armed) return;

      if (!this.audio.hasMicStream()) {
        const devices = await this.audio.enableMic(this.selectedMicId() || undefined);
        this.setMicDevices(devices);
      }

      this.syncMicConfigToEngine();
      this.audio.commands.setMonitorTrack(this.monitoring() ? armed.id : MONITOR_TRACK_NONE);

      const takeId = this.nextTakeId++;
      this.recTrackId = armed.id;
      this.recStartSample = readTelemetryPlayhead(this.audio.telemetry);
      this.liveRecBuckets = 0;
      this.liveRecLengthSamples = 0;

      const { opfs } = await this.audio.startRecording(takeId, (peaks, totalFrames) => {
        this.pushLiveRecPeaks(peaks, totalFrames);
      });

      this.audio.commands.setLoop(false, this.loopStartSample(), this.loopEndSample());
      this.audio.commands.setRecording(true);
      this.audio.commands.setPlaying(true);
      this.setRecordingUi(true);
      this.setPlayingUi(true);
      this.setStatusText(`Recording on ${armed.name}${opfs ? " (OPFS)" : ""} — press R or Rec to stop`);
    } catch (err) {
      if (this.tracks.some((t) => t.armed) && !this.audio.hasMicStream()) {
        this.setTracks(() => true, "armed", false);
      }
      this.recTrackId = null;
      this.setRecordingUi(false);
      this.setStatusText(`Mic error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.recTransitioning = false;
    }
  }

  async stopRecording(): Promise<void> {
    if (!this.recording()) return;
    this.recTransitioning = true;
    const targetTrackId = this.recTrackId;
    const recStart = this.recStartSample;

    try {
      this.audio.commands.setRecording(false);
      this.audio.commands.setPlaying(false);
      this.audio.commands.setLoop(this.loopEnabled(), this.loopStartSample(), this.loopEndSample());
      this.setRecordingUi(false);
      this.setPlayingUi(false);

      const res = await this.audio.stopRecording();
      this.recTrackId = null;
      this.liveRecBuckets = 0;
      this.liveRecLengthSamples = 0;

      if (res.totalFrames < 64 || targetTrackId === null || !this.tracks.some((t) => t.id === targetTrackId)) {
        this.setStatusText("Recording too short — discarded");
        return;
      }

      const sr = this.audio.sampleRate;
      const autoSec = this.audio.getAutoLatencySeconds();
      const totalCompSamples = Math.round((autoSec + this.latencyOffsetMs() / 1000) * sr);
      const startSample = totalCompSamples < 0 ? Math.max(0, recStart + totalCompSamples) : recStart;
      const offsetSample =
        totalCompSamples > 0 ? Math.min(Math.max(0, res.totalFrames - 64), totalCompSamples) : 0;
      const lengthSamples = Math.max(1, res.totalFrames - offsetSample);

      const takeLabel = `take-${this.nextTakeId - 1}.wav`;
      const asset = await this.audio.uploadRawAsset(takeLabel, res.left, res.right);
      this.runHistoryTx(`Record ${takeLabel}`, () => {
        this.assets.set(asset.id, asset);
        this.addClipToTrack(targetTrackId, asset, startSample, offsetSample, lengthSamples);
        this.setLoopRange(0, Math.max(this.loopEndSample(), startSample + lengthSamples));
      });

      const durSec = (lengthSamples / sr).toFixed(1);
      const compMs = Math.round((totalCompSamples / sr) * 1000);
      const dropWarn = res.droppedFrames > 0 ? ` · ${res.droppedFrames} dropped` : "";
      this.setStatusText(
        `Recorded ${takeLabel} (${durSec}s${res.opfs ? ", OPFS" : ""}, lat ${compMs} ms${dropWarn})`,
      );
    } finally {
      this.recTransitioning = false;
    }
  }

  async togglePlay(): Promise<void> {
    if (this.recording()) {
      await this.stopRecording();
      return;
    }
    await this.ensureAudioReady();
    const next = !this.playing();
    this.setPlayingUi(next);
    this.audio.commands.setPlaying(next);
  }

  async stopAndReturnToZero(): Promise<void> {
    if (this.recording()) {
      await this.stopRecording();
    }
    await this.ensureAudioReady();
    this.setPlayingUi(false);
    this.audio.commands.setPlaying(false);
    this.audio.commands.seek(0);
  }

  async seek(samplePos: number): Promise<void> {
    await this.ensureAudioReady();
    this.audio.commands.seek(Math.max(0, Math.round(samplePos)));
  }

  setBpm(bpm: number): void {
    const clamped = Math.max(20, Math.min(300, Math.round(bpm * 10) / 10));
    if (clamped === this.bpm()) return;
    this.recordUndo("Change BPM", "bpm");
    this.setBpmSignal(clamped);
    this.audio.commands.setBpm(clamped);
  }

  toggleLoop(): void {
    this.recordUndo("Toggle Loop");
    const next = !this.loopEnabled();
    this.setLoopEnabledSignal(next);
    this.audio.commands.setLoop(next, this.loopStartSample(), this.loopEndSample());
  }

  setLoopRange(startSample: number, endSample: number): void {
    const s = Math.max(0, Math.round(startSample));
    const e = Math.max(s + 1024, Math.round(endSample));
    if (s === this.loopStartSample() && e === this.loopEndSample()) return;
    this.recordUndo("Change Loop Range", "loop-range");
    this.setLoopStartSignal(s);
    this.setLoopEndSignal(e);
    this.audio.commands.setLoop(this.loopEnabled(), s, e);
  }

  toggleMetronome(): void {
    const next = !this.metronome();
    this.setMetronomeSignal(next);
    this.audio.commands.setMetronome(next);
  }

  setMasterGainDb(db: number): void {
    if (db === this.masterGainDb()) return;
    this.recordUndo("Master Volume", "master:gain");
    this.setMasterGainDbSignal(db);
    this.audio.commands.setMasterGainDb(db);
  }

  addTrack(name?: string): number | null {
    const used = new Set(this.tracks.map((t) => t.id));
    let id = -1;
    for (let i = 0; i < MAX_TRACKS; i++) {
      if (!used.has(i)) {
        id = i;
        break;
      }
    }
    if (id < 0) return null;
    this.recordUndo("Add Track");
    const track: TrackState = {
      id,
      name: name ?? `Track ${id + 1}`,
      color: TRACK_COLORS[id % TRACK_COLORS.length]!,
      gainDb: 0,
      pan: 0,
      muted: false,
      solo: false,
      armed: false,
      clips: [],
      eq: { ...createDefaultEqState(), enabled: false },
      comp: { ...createDefaultCompState(), enabled: false },
      air: { ...createDefaultAirState(), enabled: false },
      tune: { ...createDefaultTuneState(), enabled: false },
      limiter: createDefaultLimiterState(),
      deesser: createDefaultTrackDeEsser(),
      fxChain: [],
    };
    this.setTracks(this.tracks.length, track);
    this.audio.commands.setTrackActive(id, true);
    this.audio.commands.setTrackGainDb(id, 0);
    this.audio.commands.setTrackPan(id, 0);
    this.audio.commands.setEqEnabled(id, false);
    this.syncCompToEngine(id, track.comp);
    this.syncAirToEngine(id, track.air);
    this.syncTuneToEngine(id, track.tune);
    this.syncLimiterToEngine(id, track.limiter);
    this.syncDeEsserToEngine(id, track.deesser);
    const [lo, hi] = packFxOrder(track.fxChain);
    this.audio.commands.setFxOrder(id, lo, hi);
    return id;
  }

  removeTrack(trackId: number): void {
    const track = this.tracks.find((t) => t.id === trackId);
    if (!track) return;
    if (track.armed) {
      if (this.recording()) {
        void this.stopRecording();
      }
      this.audio.disableMic();
    }
    this.recordUndo(`Remove ${track.name}`);
    this.selection.clearWhere(
      (s) =>
        (s.kind === "clip" && s.trackId === trackId) ||
        ((s.kind === "eq-band" || s.kind === "fx-slot") && s.targetId === trackId),
    );
    this.closeFx(trackId);
    this.setTracks((prev) => prev.filter((t) => t.id !== trackId));
    this.audio.commands.setTrackActive(trackId, false);
    this.gcUnusedAssets();
  }

  selectedClipId(): number | null {
    const sel = this.selection.current();
    return sel?.kind === "clip" ? sel.clipId : null;
  }

  selectedEqBand(targetId: number): number | null {
    const sel = this.selection.current();
    return sel?.kind === "eq-band" && sel.targetId === targetId ? sel.bandIdx : null;
  }

  selectClip(trackId: number, clipId: number): void {
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (!clip) return;
    this.selection.select({
      kind: "clip",
      key: `${trackId}:${clipId}`,
      label: clip.name,
      trackId,
      clipId,
      remove: () => this.removeClip(trackId, clipId),
    });
  }

  selectEqBand(targetId: number, bandIdx: number): void {
    const band = this.getEqState(targetId)?.bands[bandIdx];
    if (!band || !band.enabled) return;
    this.focusFx(targetId);
    this.selection.select({
      kind: "eq-band",
      key: `${targetId}:${bandIdx}`,
      label: `EQ Band ${bandIdx + 1} (${formatFreq(band.freqHz)})`,
      targetId,
      bandIdx,
      remove: () => this.deleteEqBand(targetId, bandIdx),
    });
  }

  removeClip(trackId: number, clipId: number): boolean {
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (!clip) return false;
    this.recordUndo(`Remove ${clip.name}`);
    this.setTracks((t) => t.id === trackId, "clips", (clips) => clips.filter((c) => c.id !== clipId));
    this.selection.clearWhere((s) => s.kind === "clip" && s.trackId === trackId && s.clipId === clipId);
    this.audio.commands.removeClip(trackId, clipId);
    this.gcUnusedAssets();
    this.setStatusText(`Removed ${clip.name}`);
    return true;
  }

  focusedFxTarget(): number | null {
    const z = this.fxZOrder();
    return z.length > 0 ? z[z.length - 1]! : null;
  }

  isFxOpen(targetId: number): boolean {
    return this.openFxTargets().includes(targetId);
  }

  getFxZIndex(targetId: number): number {
    const idx = this.fxZOrder().indexOf(targetId);
    return idx >= 0 ? 40 + idx : 40;
  }

  openFx(targetId: number): void {
    if (!this.openFxTargets().includes(targetId)) {
      this.setOpenFxTargets([...this.openFxTargets(), targetId]);
    }
    const z = this.fxZOrder();
    if (z[z.length - 1] !== targetId) {
      this.setFxZOrder([...z.filter((id) => id !== targetId), targetId]);
      this.audio.commands.setAnalyzerTarget(targetId);
    }
  }

  focusFx(targetId: number): void {
    const z = this.fxZOrder();
    if (!this.openFxTargets().includes(targetId) || z[z.length - 1] === targetId) return;
    this.setFxZOrder([...z.filter((id) => id !== targetId), targetId]);
    this.audio.commands.setAnalyzerTarget(targetId);
  }

  closeFx(targetId?: number): void {
    const target = targetId ?? this.focusedFxTarget();
    if (target === null) return;
    if (!this.openFxTargets().includes(target)) return;
    this.selection.clearWhere((s) => (s.kind === "eq-band" || s.kind === "fx-slot") && s.targetId === target);
    this.setOpenFxTargets(this.openFxTargets().filter((id) => id !== target));
    const nextZ = this.fxZOrder().filter((id) => id !== target);
    this.setFxZOrder(nextZ);
    const nextFront = nextZ.length > 0 ? nextZ[nextZ.length - 1]! : ANALYZER_NONE;
    this.audio.commands.setAnalyzerTarget(nextFront);
  }

  toggleFx(targetId: number): void {
    if (!this.isFxOpen(targetId)) {
      this.openFx(targetId);
    } else if (this.focusedFxTarget() !== targetId) {
      this.focusFx(targetId);
    } else {
      this.closeFx(targetId);
    }
  }

  openFxPlugin(targetId: number, pluginId: FxPluginId): void {
    this.openFx(targetId);
    this.focusFx(targetId);
    this.setFxPluginRequest({ targetId, pluginId, seq: this.nextFxReqSeq++ });
  }

  isFxPluginEnabled(targetId: number, pluginId: FxPluginId): boolean {
    if (pluginId === "eq") return this.getEqState(targetId)?.enabled ?? false;
    if (pluginId === "comp") return this.getCompState(targetId)?.enabled ?? false;
    if (pluginId === "air") return this.getAirState(targetId)?.enabled ?? false;
    if (pluginId === "limiter") return this.getLimiterState(targetId)?.enabled ?? false;
    if (pluginId === "deesser") return this.getDeEsserState(targetId)?.enabled ?? false;
    return this.getTuneState(targetId)?.enabled ?? false;
  }

  toggleFxPluginEnabled(targetId: number, pluginId: FxPluginId): void {
    const next = !this.isFxPluginEnabled(targetId, pluginId);
    if (pluginId === "eq") {
      this.setEqEnabled(targetId, next);
    } else if (pluginId === "comp") {
      this.setCompParams(targetId, { enabled: next });
    } else if (pluginId === "air") {
      this.setAirParams(targetId, { enabled: next });
    } else if (pluginId === "limiter") {
      this.setLimiterParams(targetId, { enabled: next });
    } else if (pluginId === "deesser") {
      this.setDeEsserParams(targetId, { enabled: next });
    } else {
      this.setTuneParams(targetId, { enabled: next });
    }
  }

  getEqState(targetId: number): TrackEqState | undefined {
    if (targetId === MASTER_TRACK_ID) return this.masterEq;
    return this.tracks.find((t) => t.id === targetId)?.eq;
  }

  getCompState(targetId: number): TrackCompState | undefined {
    if (targetId === MASTER_TRACK_ID) return this.masterComp;
    return this.tracks.find((t) => t.id === targetId)?.comp;
  }

  getAirState(targetId: number): TrackAirState | undefined {
    if (targetId === MASTER_TRACK_ID) return this.masterAir;
    return this.tracks.find((t) => t.id === targetId)?.air;
  }

  getTuneState(targetId: number): TrackTuneState | undefined {
    if (targetId === MASTER_TRACK_ID) return this.masterTune;
    return this.tracks.find((t) => t.id === targetId)?.tune;
  }

  getLimiterState(targetId: number): TrackLimiterState | undefined {
    if (targetId === MASTER_TRACK_ID) return this.masterLimiter;
    return this.tracks.find((t) => t.id === targetId)?.limiter;
  }

  getDeEsserState(targetId: number): TrackDeEsserState | undefined {
    if (targetId === MASTER_TRACK_ID) return this.masterDeEsser;
    return this.tracks.find((t) => t.id === targetId)?.deesser;
  }

  getFxChain(targetId: number): readonly FxPluginId[] {
    if (targetId === MASTER_TRACK_ID) return this.masterFxChain();
    return this.tracks.find((t) => t.id === targetId)?.fxChain ?? [];
  }

  hasActiveFx(
    chain: readonly FxPluginId[],
    eq: TrackEqState,
    comp: TrackCompState,
    air: TrackAirState,
    tune: TrackTuneState,
    limiter?: TrackLimiterState,
    deesser?: TrackDeEsserState,
  ): boolean {
    return chain.some((p) =>
      p === "eq"
        ? eq.enabled
        : p === "comp"
          ? comp.enabled
          : p === "air"
            ? air.enabled
            : p === "limiter"
              ? (limiter?.enabled ?? false)
              : p === "deesser"
                ? (deesser?.enabled ?? false)
                : tune.enabled,
    );
  }

  isFxSlotSelected(targetId: number, pluginId: FxPluginId): boolean {
    const sel = this.selection.current();
    return sel?.kind === "fx-slot" && sel.targetId === targetId && sel.pluginId === pluginId;
  }

  selectFxSlot(targetId: number, pluginId: FxPluginId): void {
    if (!this.getFxChain(targetId).includes(pluginId)) return;
    this.focusFx(targetId);
    const meta = FX_PLUGIN_CATALOG.find((p) => p.id === pluginId);
    this.selection.select({
      kind: "fx-slot",
      key: `${targetId}:${pluginId}`,
      label: meta ? meta.name : pluginId,
      targetId,
      pluginId,
      remove: () => this.removeFxPlugin(targetId, pluginId),
    });
  }

  private setFxChain(targetId: number, chain: FxPluginId[]): void {
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterFxChain(chain);
    } else {
      this.setTracks((t) => t.id === targetId, "fxChain", chain);
    }
    const [lo, hi] = packFxOrder(chain);
    this.audio.commands.setFxOrder(targetId, lo, hi);
  }

  private resetEqDisabled(targetId: number, enabled: boolean): void {
    const fresh = { ...createDefaultEqState(), enabled };
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterEq(fresh);
    } else {
      this.setTracks((t) => t.id === targetId, "eq", fresh);
    }
    const c = this.audio.commands;
    c.setEqEnabled(targetId, enabled);
    c.setEqOutputGainDb(targetId, 0);
    for (const band of fresh.bands) {
      c.setEqBand(
        targetId,
        band.index,
        false,
        false,
        band.filterType,
        band.slope,
        band.freqHz,
        band.gainDb,
        band.q,
      );
    }
  }

  private resetCompState(targetId: number, enabled: boolean): void {
    const fresh = { ...createDefaultCompState(), enabled };
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterComp(fresh);
    } else {
      this.setTracks((t) => t.id === targetId, "comp", fresh);
    }
    this.audio.commands.setCompParams(
      targetId,
      fresh.enabled,
      fresh.mode,
      fresh.analog,
      fresh.peakReduction,
      fresh.gain,
      fresh.hiFreq,
      fresh.mix * 0.01,
    );
  }

  private resetAirState(targetId: number, enabled: boolean): void {
    const fresh = { ...createDefaultAirState(), enabled };
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterAir(fresh);
    } else {
      this.setTracks((t) => t.id === targetId, "air", fresh);
    }
    this.audio.commands.setAirParams(targetId, fresh.enabled, fresh.midAir, fresh.highAir, fresh.trimDb);
  }

  private resetTuneState(targetId: number, enabled: boolean): void {
    const fresh = { ...createDefaultTuneState(), enabled };
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterTune(fresh);
    } else {
      this.setTracks((t) => t.id === targetId, "tune", fresh);
    }
    this.syncTuneToEngine(targetId, fresh);
  }

  private resetLimiterState(targetId: number, enabled: boolean): void {
    const fresh = { ...createDefaultLimiterState(), enabled };
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterLimiter(fresh);
    } else {
      this.setTracks((t) => t.id === targetId, "limiter", fresh);
    }
    this.syncLimiterToEngine(targetId, fresh);
  }

  private resetDeEsserState(targetId: number, enabled: boolean): void {
    const fresh = { ...createDefaultTrackDeEsser(), enabled };
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterDeEsser(fresh);
    } else {
      this.setTracks((t) => t.id === targetId, "deesser", fresh);
    }
    this.syncDeEsserToEngine(targetId, fresh);
  }

  addFxPlugin(targetId: number, pluginId: FxPluginId): boolean {
    const chain = this.getFxChain(targetId);
    if (chain.includes(pluginId)) return false;
    const meta = FX_PLUGIN_CATALOG.find((p) => p.id === pluginId);
    const label = `Add ${meta ? meta.name : pluginId}`;
    this.runHistoryTx(label, () => {
      const nextChain: FxPluginId[] = [...chain, pluginId];
      if (pluginId === "eq") {
        this.resetEqDisabled(targetId, true);
      } else if (pluginId === "comp") {
        this.resetCompState(targetId, true);
      } else if (pluginId === "air") {
        this.resetAirState(targetId, true);
      } else if (pluginId === "limiter") {
        this.resetLimiterState(targetId, true);
      } else if (pluginId === "deesser") {
        this.resetDeEsserState(targetId, true);
      } else {
        this.resetTuneState(targetId, true);
      }
      this.setFxChain(targetId, nextChain);
      this.setStatusText(label);
    });
    return true;
  }

  removeFxPlugin(targetId: number, pluginId: FxPluginId): boolean {
    const chain = this.getFxChain(targetId);
    if (!chain.includes(pluginId)) return false;
    const meta = FX_PLUGIN_CATALOG.find((p) => p.id === pluginId);
    const label = `Remove ${meta ? meta.name : pluginId}`;
    this.runHistoryTx(label, () => {
      const nextChain = chain.filter((id) => id !== pluginId);
      if (pluginId === "eq") {
        this.resetEqDisabled(targetId, false);
      } else if (pluginId === "comp") {
        this.resetCompState(targetId, false);
      } else if (pluginId === "air") {
        this.resetAirState(targetId, false);
      } else if (pluginId === "limiter") {
        this.resetLimiterState(targetId, false);
      } else if (pluginId === "deesser") {
        this.resetDeEsserState(targetId, false);
      } else {
        this.resetTuneState(targetId, false);
      }
      this.setFxChain(targetId, nextChain);
      this.selection.clearWhere(
        (s) =>
          (s.kind === "fx-slot" && s.targetId === targetId && s.pluginId === pluginId) ||
          (pluginId === "eq" && s.kind === "eq-band" && s.targetId === targetId),
      );
      this.setStatusText(label);
    });
    return true;
  }

  moveFxPlugin(targetId: number, pluginId: FxPluginId, delta: -1 | 1): void {
    const chain = [...this.getFxChain(targetId)];
    const idx = chain.indexOf(pluginId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= chain.length) return;
    this.recordUndo("Reorder FX");
    const swapped = chain[nextIdx]!;
    chain[nextIdx] = pluginId;
    chain[idx] = swapped;
    this.setFxChain(targetId, chain);
  }

  setCompParams(targetId: number, patch: Partial<TrackCompState>): void {
    const cur = this.getCompState(targetId);
    if (!cur) return;
    const next: TrackCompState = {
      enabled: patch.enabled ?? cur.enabled,
      mode: patch.mode ?? cur.mode,
      analog: patch.analog ?? cur.analog,
      peakReduction: Math.max(0, Math.min(100, patch.peakReduction ?? cur.peakReduction)),
      gain: Math.max(0, Math.min(100, patch.gain ?? cur.gain)),
      hiFreq: Math.max(0, Math.min(100, patch.hiFreq ?? cur.hiFreq)),
      mix: Math.max(0, Math.min(100, patch.mix ?? cur.mix)),
    };
    if (compEqual(cur, next)) return;
    const isToggle = next.enabled !== cur.enabled || next.mode !== cur.mode || next.analog !== cur.analog;
    this.recordUndo("Adjust CLA-2A", isToggle ? undefined : `comp:${targetId}:knob`);
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterComp(next);
    } else {
      this.setTracks((t) => t.id === targetId, "comp", next);
    }
    this.audio.commands.setCompParams(
      targetId,
      next.enabled,
      next.mode,
      next.analog,
      next.peakReduction,
      next.gain,
      next.hiFreq,
      next.mix * 0.01,
    );
  }

  applyCompPreset(targetId: number, presetName: string): void {
    const preset = COMP_PRESETS.find((p) => p.name === presetName);
    if (!preset) return;
    this.runHistoryTx(`CLA-2A Preset: ${preset.name}`, () => {
      this.setCompParams(targetId, { enabled: true, ...preset.state });
    });
  }

  setLimiterParams(targetId: number, patch: Partial<TrackLimiterState>): void {
    const cur = this.getLimiterState(targetId);
    if (!cur) return;
    const next: TrackLimiterState = {
      enabled: patch.enabled ?? cur.enabled,
      gainDb: Math.max(0, Math.min(24, Math.round((patch.gainDb ?? cur.gainDb) * 10) / 10)),
      ceilingDb: Math.max(-12, Math.min(0, Math.round((patch.ceilingDb ?? cur.ceilingDb) * 10) / 10)),
      releaseMs: Math.max(5, Math.min(500, Math.round(patch.releaseMs ?? cur.releaseMs))),
      autoRelease: patch.autoRelease ?? cur.autoRelease,
    };
    if (limiterEqual(cur, next)) return;

    const discrete = next.enabled !== cur.enabled || next.autoRelease !== cur.autoRelease;
    this.recordUndo("Adjust True-Peak Limiter", discrete ? undefined : `limiter:${targetId}`);

    if (targetId === MASTER_TRACK_ID) {
      this.setMasterLimiter(next);
    } else {
      this.setTracks((t) => t.id === targetId, "limiter", next);
    }
    this.syncLimiterToEngine(targetId, next);
  }

  applyLimiterPreset(targetId: number, presetName: string): void {
    const preset = LIMITER_PRESETS.find((p) => p.name === presetName);
    if (!preset) return;
    this.runHistoryTx(`Limiter Preset: ${preset.name}`, () => {
      this.setLimiterParams(targetId, { enabled: true, ...preset.state });
    });
  }

  setDeEsserParams(targetId: number, patch: Partial<TrackDeEsserState>): void {
    const cur = this.getDeEsserState(targetId);
    if (!cur) return;
    const minFreq = Math.max(2000, Math.min(14000, Math.round(patch.minFreqHz ?? cur.minFreqHz)));
    const maxFreq = Math.max(minFreq + 500, Math.min(18000, Math.round(patch.maxFreqHz ?? cur.maxFreqHz)));
    const next: TrackDeEsserState = {
      enabled: patch.enabled ?? cur.enabled,
      mode: patch.mode ?? cur.mode,
      bandMode: patch.bandMode ?? cur.bandMode,
      thresholdDb: Math.max(-48, Math.min(0, Math.round((patch.thresholdDb ?? cur.thresholdDb) * 10) / 10)),
      rangeDb: Math.max(0, Math.min(24, Math.round((patch.rangeDb ?? cur.rangeDb) * 10) / 10)),
      minFreqHz: minFreq,
      maxFreqHz: maxFreq,
      lookahead: patch.lookahead ?? cur.lookahead,
      audition: patch.audition ?? cur.audition,
    };
    if (deesserEqual(cur, next)) return;

    const discrete =
      next.enabled !== cur.enabled ||
      next.mode !== cur.mode ||
      next.bandMode !== cur.bandMode ||
      next.lookahead !== cur.lookahead ||
      next.audition !== cur.audition;
    this.recordUndo("Adjust Pro-DS De-Esser", discrete ? undefined : `deesser:${targetId}`);

    if (targetId === MASTER_TRACK_ID) {
      this.setMasterDeEsser(next);
    } else {
      this.setTracks((t) => t.id === targetId, "deesser", next);
    }
    this.syncDeEsserToEngine(targetId, next);
  }

  applyDeEsserPreset(targetId: number, presetName: string): void {
    const preset = DEESSER_PRESETS.find((p) => p.name === presetName);
    if (!preset) return;
    this.runHistoryTx(`De-Esser Preset: ${preset.name}`, () => {
      this.setDeEsserParams(targetId, { enabled: true, audition: false, ...preset.state });
    });
  }

  setAirParams(targetId: number, patch: Partial<TrackAirState>): void {
    const cur = this.getAirState(targetId);
    if (!cur) return;
    const clampPct = (v: number) => Math.max(0, Math.min(100, Math.round(v * 10) / 10));
    const clampTrim = (v: number) => Math.max(-12, Math.min(12, Math.round(v * 10) / 10));
    const next: TrackAirState = {
      enabled: patch.enabled ?? cur.enabled,
      midAir: clampPct(patch.midAir ?? cur.midAir),
      highAir: clampPct(patch.highAir ?? cur.highAir),
      trimDb: clampTrim(patch.trimDb ?? cur.trimDb),
      linked: patch.linked ?? cur.linked,
    };
    if (airDspEqual(cur, next) && cur.linked === next.linked) return;
    const isToggle = next.enabled !== cur.enabled || next.linked !== cur.linked;
    this.recordUndo("Adjust Fresh Air", isToggle ? undefined : `air:${targetId}:knob`);
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterAir(next);
    } else {
      this.setTracks((t) => t.id === targetId, "air", next);
    }
    if (
      patch.enabled !== undefined ||
      patch.midAir !== undefined ||
      patch.highAir !== undefined ||
      patch.trimDb !== undefined
    ) {
      this.audio.commands.setAirParams(targetId, next.enabled, next.midAir, next.highAir, next.trimDb);
    }
  }

  applyAirPreset(targetId: number, presetName: string): void {
    const preset = AIR_PRESETS.find((p) => p.name === presetName);
    if (!preset) return;
    this.runHistoryTx(`Fresh Air Preset: ${preset.name}`, () => {
      this.setAirParams(targetId, { enabled: true, ...preset.state });
    });
  }

  setTuneParams(targetId: number, patch: Partial<TrackTuneState>): void {
    const cur = this.getTuneState(targetId);
    if (!cur) return;
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
    const round1 = (v: number) => Math.round(v * 10) / 10;
    const inputRaw = patch.inputType ?? cur.inputType;
    const inputType = (inputRaw >= 0 && inputRaw <= 3 ? inputRaw : TuneInputType.AltoTenor) as TuneInputType;
    const next: TrackTuneState = {
      enabled: patch.enabled ?? cur.enabled,
      inputType,
      classicMode: patch.classicMode ?? cur.classicMode,
      formantEnabled: patch.formantEnabled ?? cur.formantEnabled,
      key: ((Math.round(patch.key ?? cur.key) % 12) + 12) % 12,
      scale: patch.scale ?? cur.scale,
      noteMask: (patch.noteMask ?? cur.noteMask) & 0x0fff,
      retuneSpeedMs: round1(clamp(patch.retuneSpeedMs ?? cur.retuneSpeedMs, 0, 400)),
      flexTune: round1(clamp(patch.flexTune ?? cur.flexTune, 0, 100)),
      humanize: round1(clamp(patch.humanize ?? cur.humanize, 0, 100)),
      naturalVibrato: round1(clamp(patch.naturalVibrato ?? cur.naturalVibrato, -12, 12)),
      transpose: Math.round(clamp(patch.transpose ?? cur.transpose, -12, 12)),
      detuneHz: round1(clamp(patch.detuneHz ?? cur.detuneHz, 415, 465)),
      throat: round1(clamp(patch.throat ?? cur.throat, 50, 200)),
      mix: round1(clamp(patch.mix ?? cur.mix, 0, 100)),
    };
    if (tuneEqual(cur, next)) return;

    const discrete =
      next.enabled !== cur.enabled ||
      next.key !== cur.key ||
      next.scale !== cur.scale ||
      next.noteMask !== cur.noteMask ||
      next.inputType !== cur.inputType ||
      next.classicMode !== cur.classicMode ||
      next.formantEnabled !== cur.formantEnabled ||
      next.transpose !== cur.transpose;
    this.recordUndo("Adjust Auto-Tune", discrete ? undefined : `tune:${targetId}:knob`);
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterTune(next);
    } else {
      this.setTracks((t) => t.id === targetId, "tune", next);
    }
    if (!tuneDspEqual(cur, next)) {
      this.syncTuneToEngine(targetId, next);
    }
  }

  setTuneKey(targetId: number, newKey: number): void {
    const cur = this.getTuneState(targetId);
    if (!cur) return;
    const key = ((Math.round(newKey) % 12) + 12) % 12;
    if (key === cur.key) return;
    const noteMask =
      cur.scale >= 0 ? buildScaleNoteMask(key, cur.scale) : rotateNoteMask(cur.noteMask, key - cur.key);
    this.setTuneParams(targetId, { key, noteMask });
  }

  setTuneScale(targetId: number, scaleIdx: number): void {
    const cur = this.getTuneState(targetId);
    if (!cur || scaleIdx < 0) return;
    const noteMask = buildScaleNoteMask(cur.key, scaleIdx);
    this.setTuneParams(targetId, { scale: scaleIdx, noteMask });
  }

  toggleTuneNote(targetId: number, pitchClass: number): void {
    const cur = this.getTuneState(targetId);
    if (!cur) return;
    const pc = ((Math.round(pitchClass) % 12) + 12) % 12;
    const nextMask = (cur.noteMask ^ (1 << pc)) & 0x0fff;
    const matchedScale = matchScaleFromMask(cur.key, nextMask);
    this.setTuneParams(targetId, { noteMask: nextMask, scale: matchedScale });
  }

  applyTunePreset(targetId: number, presetName: string): void {
    const preset = TUNE_PRESETS.find((p) => p.name === presetName);
    if (!preset) return;
    this.runHistoryTx(`Auto-Tune Preset: ${preset.name}`, () => {
      this.setTuneParams(targetId, { enabled: true, ...preset.state });
    });
  }

  setEqEnabled(targetId: number, enabled: boolean): void {
    const cur = this.getEqState(targetId);
    if (!cur || cur.enabled === enabled) return;
    this.recordUndo("Toggle Pro-EQ");
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterEq("enabled", enabled);
    } else {
      this.setTracks((t) => t.id === targetId, "eq", "enabled", enabled);
    }
    this.audio.commands.setEqEnabled(targetId, enabled);
  }

  setEqOutputGainDb(targetId: number, db: number): void {
    const cur = this.getEqState(targetId);
    const clamped = Math.max(-24, Math.min(24, Math.round(db * 10) / 10));
    if (!cur || cur.outputGainDb === clamped) return;
    this.recordUndo("Pro-EQ Output", `eq:${targetId}:out`);
    if (targetId === MASTER_TRACK_ID) {
      this.setMasterEq("outputGainDb", clamped);
    } else {
      this.setTracks((t) => t.id === targetId, "eq", "outputGainDb", clamped);
    }
    this.audio.commands.setEqOutputGainDb(targetId, clamped);
  }

  setEqBand(targetId: number, bandIdx: number, patch: Partial<Omit<EqBandState, "index">>): void {
    if (bandIdx < 0 || bandIdx >= MAX_EQ_BANDS) return;
    const eq = this.getEqState(targetId);
    const cur = eq?.bands[bandIdx];
    if (!cur) return;

    const next: EqBandState = {
      index: bandIdx,
      enabled: patch.enabled ?? cur.enabled,
      bypassed: patch.bypassed ?? cur.bypassed,
      filterType: patch.filterType ?? cur.filterType,
      slope: patch.slope ?? cur.slope,
      freqHz: Math.max(20, Math.min(20_000, patch.freqHz ?? cur.freqHz)),
      gainDb: Math.max(-30, Math.min(30, patch.gainDb ?? cur.gainDb)),
      q: Math.max(0.1, Math.min(18.0, patch.q ?? cur.q)),
    };
    if (eqBandEqual(cur, next)) return;

    const discrete =
      next.enabled !== cur.enabled ||
      next.bypassed !== cur.bypassed ||
      next.filterType !== cur.filterType ||
      next.slope !== cur.slope;
    this.recordUndo(`Adjust EQ Band ${bandIdx + 1}`, discrete ? undefined : `eq:${targetId}:band:${bandIdx}`);

    if (targetId === MASTER_TRACK_ID) {
      this.setMasterEq("bands", bandIdx, next);
    } else {
      this.setTracks((t) => t.id === targetId, "eq", "bands", bandIdx, next);
    }

    this.audio.commands.setEqBand(
      targetId,
      bandIdx,
      next.enabled,
      next.bypassed,
      next.filterType,
      next.slope,
      next.freqHz,
      next.gainDb,
      next.q,
    );
  }

  createEqBand(
    targetId: number,
    freqHz: number,
    gainDb: number,
    filterType = EqFilterType.Bell,
    q = Math.SQRT1_2,
    slope = EqSlope.Db12,
  ): number | null {
    const eq = this.getEqState(targetId);
    if (!eq) return null;
    const slot = eq.bands.find((b) => !b.enabled);
    if (!slot) return null;
    this.runHistoryTx(`Add EQ Band ${slot.index + 1}`, () => {
      this.setEqBand(targetId, slot.index, {
        enabled: true,
        bypassed: false,
        filterType,
        slope,
        freqHz,
        gainDb,
        q,
      });
    });
    return slot.index;
  }

  deleteEqBand(targetId: number, bandIdx: number): boolean {
    const band = this.getEqState(targetId)?.bands[bandIdx];
    if (!band || !band.enabled) return false;
    this.runHistoryTx(`Delete EQ Band ${bandIdx + 1}`, () => {
      this.setEqBand(targetId, bandIdx, { enabled: false, bypassed: false });
      this.selection.clearWhere((s) => s.kind === "eq-band" && s.targetId === targetId && s.bandIdx === bandIdx);
      this.setStatusText(`Removed EQ Band ${bandIdx + 1}`);
    });
    return true;
  }

  applyEqPreset(targetId: number, presetName: string): void {
    const preset = EQ_PRESETS.find((p) => p.name === presetName);
    if (!preset) return;
    this.runHistoryTx(`EQ Preset: ${preset.name}`, () => {
      for (let i = 0; i < MAX_EQ_BANDS; i++) {
        const pBand = preset.bands[i];
        if (pBand) {
          this.setEqBand(targetId, i, {
            enabled: true,
            bypassed: false,
            filterType: pBand.filterType,
            slope: pBand.slope,
            freqHz: pBand.freqHz,
            gainDb: pBand.gainDb,
            q: pBand.q,
          });
        } else {
          this.setEqBand(targetId, i, { enabled: false, bypassed: false });
        }
      }
      this.setEqEnabled(targetId, true);
      if (preset.bands.length > 0) {
        this.selectEqBand(targetId, 0);
      } else {
        this.selection.clearWhere((s) => s.kind === "eq-band" && s.targetId === targetId);
      }
    });
  }

  renameTrack(trackId: number, name: string): void {
    const track = this.tracks.find((t) => t.id === trackId);
    if (!track || track.name === name) return;
    this.recordUndo("Rename Track", `track:${trackId}:name`);
    this.setTracks((t) => t.id === trackId, "name", name);
  }

  setTrackGainDb(trackId: number, db: number): void {
    const track = this.tracks.find((t) => t.id === trackId);
    if (!track || track.gainDb === db) return;
    this.recordUndo(`Track Volume (${track.name})`, `track:${trackId}:gain`);
    this.setTracks((t) => t.id === trackId, "gainDb", db);
    this.audio.commands.setTrackGainDb(trackId, db);
  }

  setTrackPan(trackId: number, pan: number): void {
    const track = this.tracks.find((t) => t.id === trackId);
    if (!track || track.pan === pan) return;
    this.recordUndo(`Track Pan (${track.name})`, `track:${trackId}:pan`);
    this.setTracks((t) => t.id === trackId, "pan", pan);
    this.audio.commands.setTrackPan(trackId, pan);
  }

  toggleTrackMute(trackId: number): void {
    const track = this.tracks.find((t) => t.id === trackId);
    if (!track) return;
    this.recordUndo(`Toggle Mute (${track.name})`);
    const next = !track.muted;
    this.setTracks((t) => t.id === trackId, "muted", next);
    this.audio.commands.setTrackMute(trackId, next);
  }

  toggleTrackSolo(trackId: number): void {
    const track = this.tracks.find((t) => t.id === trackId);
    if (!track) return;
    this.recordUndo(`Toggle Solo (${track.name})`);
    const next = !track.solo;
    this.setTracks((t) => t.id === trackId, "solo", next);
    this.audio.commands.setTrackSolo(trackId, next);
  }

  toggleSnap(): void {
    const next = !this.snapEnabled();
    this.setSnapEnabledSignal(next);
    this.setStatusText(`Grid snap ${next ? "ON" : "OFF"}`);
  }

  snapSample(sample: number, samplesPerPixel: number, bypass = false): number {
    const clamped = Math.max(0, Math.round(sample));
    if (bypass || !this.snapEnabled()) return clamped;
    const samplesPerBeat = (this.audio.sampleRate * 60) / this.bpm();
    const beatPx = samplesPerBeat / samplesPerPixel;
    let step = samplesPerBeat;
    if (beatPx >= 96) {
      step = samplesPerBeat / 4; // 16th note
    } else if (beatPx >= 40) {
      step = samplesPerBeat / 2; // 8th note
    } else if (beatPx < 12) {
      step = samplesPerBeat * 4; // bar
    }
    return Math.max(0, Math.round(Math.round(clamped / step) * step));
  }

  private syncClipToEngine(trackId: number, clip: ClipState): void {
    this.audio.commands.upsertClip(
      trackId,
      clip.id,
      clip.assetId,
      clip.startSample,
      clip.offsetSample,
      clip.lengthSamples,
      clip.gainDb,
      clip.fadeInSamples,
      clip.fadeOutSamples,
    );
  }

  /** Automatically crossfade overlapping clips on the same track. */
  private applyAutoCrossfades(trackId: number, editedClipId: number): void {
    const track = this.tracks.find((t) => t.id === trackId);
    const edited = track?.clips.find((c) => c.id === editedClipId);
    if (!track || !edited) return;

    const editedStart = edited.startSample;
    const editedEnd = editedStart + edited.lengthSamples;
    let editedFi = edited.fadeInSamples;
    let editedFo = edited.fadeOutSamples;
    let editedChanged = false;

    for (const other of track.clips) {
      if (other.id === editedClipId) continue;
      const otherStart = other.startSample;
      const otherEnd = otherStart + other.lengthSamples;

      // Case A: other precedes edited and overlaps edited's start
      if (otherStart < editedStart && otherEnd > editedStart && otherEnd < editedEnd) {
        const overlap = Math.min(otherEnd - editedStart, edited.lengthSamples, other.lengthSamples);
        const nextOtherFo = Math.min(overlap, other.lengthSamples - other.fadeInSamples);
        if (other.fadeOutSamples !== nextOtherFo) {
          this.setTracks(
            (t) => t.id === trackId,
            "clips",
            (c) => c.id === other.id,
            "fadeOutSamples",
            nextOtherFo,
          );
          const updatedOther = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === other.id);
          if (updatedOther) this.syncClipToEngine(trackId, updatedOther);
        }
        const nextEditedFi = Math.min(overlap, edited.lengthSamples - editedFo);
        if (editedFi !== nextEditedFi) {
          editedFi = nextEditedFi;
          editedChanged = true;
        }
      }

      // Case B: edited precedes other and overlaps other's start
      if (editedStart < otherStart && editedEnd > otherStart && editedEnd < otherEnd) {
        const overlap = Math.min(editedEnd - otherStart, edited.lengthSamples, other.lengthSamples);
        const nextOtherFi = Math.min(overlap, other.lengthSamples - other.fadeOutSamples);
        if (other.fadeInSamples !== nextOtherFi) {
          this.setTracks(
            (t) => t.id === trackId,
            "clips",
            (c) => c.id === other.id,
            "fadeInSamples",
            nextOtherFi,
          );
          const updatedOther = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === other.id);
          if (updatedOther) this.syncClipToEngine(trackId, updatedOther);
        }
        const nextEditedFo = Math.min(overlap, edited.lengthSamples - editedFi);
        if (editedFo !== nextEditedFo) {
          editedFo = nextEditedFo;
          editedChanged = true;
        }
      }
    }

    if (editedChanged) {
      this.setTracks(
        (t) => t.id === trackId,
        "clips",
        (c) => c.id === editedClipId,
        { fadeInSamples: editedFi, fadeOutSamples: editedFo },
      );
      const updated = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === editedClipId);
      if (updated) this.syncClipToEngine(trackId, updated);
    }
  }

  moveClip(trackId: number, clipId: number, newStartSample: number): void {
    const start = Math.max(0, Math.round(newStartSample));
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (!clip || clip.startSample === start) return;
    this.recordUndo(`Move ${clip.name}`, `clip:${trackId}:${clipId}:move`);
    this.setTracks((t) => t.id === trackId, "clips", (c) => c.id === clipId, "startSample", start);
    const updated = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (updated) this.syncClipToEngine(trackId, updated);
    this.applyAutoCrossfades(trackId, clipId);
  }

  trimClipStart(trackId: number, clipId: number, newStartSample: number): void {
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (!clip) return;
    const origEnd = clip.startSample + clip.lengthSamples;
    const minStart = Math.max(0, clip.startSample - clip.offsetSample);
    const maxStart = origEnd - MIN_CLIP_SAMPLES;
    const clampedStart = Math.max(minStart, Math.min(maxStart, Math.round(newStartSample)));
    const delta = clampedStart - clip.startSample;
    if (delta === 0) return;

    const nextOffset = clip.offsetSample + delta;
    const nextLength = clip.lengthSamples - delta;
    const nextFi = Math.min(clip.fadeInSamples, nextLength);
    const nextFo = Math.min(clip.fadeOutSamples, nextLength - nextFi);

    this.recordUndo(`Trim ${clip.name}`, `clip:${trackId}:${clipId}:trim-start`);
    this.setTracks((t) => t.id === trackId, "clips", (c) => c.id === clipId, {
      startSample: clampedStart,
      offsetSample: nextOffset,
      lengthSamples: nextLength,
      fadeInSamples: nextFi,
      fadeOutSamples: nextFo,
    });
    const updated = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (updated) this.syncClipToEngine(trackId, updated);
    this.applyAutoCrossfades(trackId, clipId);
  }

  trimClipEnd(trackId: number, clipId: number, newEndSample: number): void {
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (!clip) return;
    const asset = this.assets.get(clip.assetId);
    const maxLen = asset ? Math.max(MIN_CLIP_SAMPLES, asset.lengthSamples - clip.offsetSample) : clip.lengthSamples;
    const nextLength = Math.max(MIN_CLIP_SAMPLES, Math.min(maxLen, Math.round(newEndSample) - clip.startSample));
    if (nextLength === clip.lengthSamples) return;

    const nextFo = Math.min(clip.fadeOutSamples, nextLength);
    const nextFi = Math.min(clip.fadeInSamples, nextLength - nextFo);

    this.recordUndo(`Trim ${clip.name}`, `clip:${trackId}:${clipId}:trim-end`);
    this.setTracks((t) => t.id === trackId, "clips", (c) => c.id === clipId, {
      lengthSamples: nextLength,
      fadeInSamples: nextFi,
      fadeOutSamples: nextFo,
    });
    const updated = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (updated) this.syncClipToEngine(trackId, updated);
    this.applyAutoCrossfades(trackId, clipId);
  }

  setClipGainDb(trackId: number, clipId: number, gainDb: number): void {
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    const clamped = Math.max(-24, Math.min(24, Math.round(gainDb * 10) / 10));
    if (!clip || clip.gainDb === clamped) return;
    this.recordUndo(`Clip Gain (${clip.name})`, `clip:${trackId}:${clipId}:gain`);
    this.setTracks((t) => t.id === trackId, "clips", (c) => c.id === clipId, "gainDb", clamped);
    const updated = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (updated) this.syncClipToEngine(trackId, updated);
  }

  setClipFadeIn(trackId: number, clipId: number, fadeInSamples: number): void {
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (!clip) return;
    const maxFi = Math.max(0, clip.lengthSamples - clip.fadeOutSamples);
    const clamped = Math.max(0, Math.min(maxFi, Math.round(fadeInSamples)));
    if (clip.fadeInSamples === clamped) return;
    this.recordUndo(`Fade In (${clip.name})`, `clip:${trackId}:${clipId}:fade-in`);
    this.setTracks((t) => t.id === trackId, "clips", (c) => c.id === clipId, "fadeInSamples", clamped);
    const updated = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (updated) this.syncClipToEngine(trackId, updated);
  }

  setClipFadeOut(trackId: number, clipId: number, fadeOutSamples: number): void {
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (!clip) return;
    const maxFo = Math.max(0, clip.lengthSamples - clip.fadeInSamples);
    const clamped = Math.max(0, Math.min(maxFo, Math.round(fadeOutSamples)));
    if (clip.fadeOutSamples === clamped) return;
    this.recordUndo(`Fade Out (${clip.name})`, `clip:${trackId}:${clipId}:fade-out`);
    this.setTracks((t) => t.id === trackId, "clips", (c) => c.id === clipId, "fadeOutSamples", clamped);
    const updated = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (updated) this.syncClipToEngine(trackId, updated);
  }

  resetClipFades(trackId: number, clipId: number): void {
    const clip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (!clip || (clip.fadeInSamples === 0 && clip.fadeOutSamples === 0)) return;
    this.recordUndo(`Reset Fades (${clip.name})`);
    this.setTracks((t) => t.id === trackId, "clips", (c) => c.id === clipId, {
      fadeInSamples: 0,
      fadeOutSamples: 0,
    });
    const updated = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (updated) this.syncClipToEngine(trackId, updated);
  }

  splitClipAt(trackId: number, clipId: number, splitSample: number): boolean {
    const track = this.tracks.find((t) => t.id === trackId);
    const clip = track?.clips.find((c) => c.id === clipId);
    if (!track || !clip) return false;

    const cut = Math.round(splitSample);
    const leftLen = cut - clip.startSample;
    const rightLen = clip.lengthSamples - leftLen;
    if (leftLen < MIN_CLIP_SAMPLES || rightLen < MIN_CLIP_SAMPLES) return false;

    this.recordUndo(`Split ${clip.name}`);
    const leftFi = Math.min(clip.fadeInSamples, leftLen);
    const rightFo = Math.min(clip.fadeOutSamples, rightLen);

    this.setTracks((t) => t.id === trackId, "clips", (c) => c.id === clipId, {
      lengthSamples: leftLen,
      fadeInSamples: leftFi,
      fadeOutSamples: 0,
    });
    const leftClip = this.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
    if (leftClip) this.syncClipToEngine(trackId, leftClip);

    const rightClip: ClipState = {
      id: this.nextClipId++,
      assetId: clip.assetId,
      name: clip.name,
      startSample: cut,
      offsetSample: clip.offsetSample + leftLen,
      lengthSamples: rightLen,
      gainDb: clip.gainDb,
      fadeInSamples: 0,
      fadeOutSamples: rightFo,
    };
    this.setTracks((t) => t.id === trackId, "clips", (clips) => [...clips, rightClip]);
    this.syncClipToEngine(trackId, rightClip);
    this.selectClip(trackId, rightClip.id);
    this.setStatusText(`Split ${clip.name}`);
    return true;
  }

  splitAtPlayhead(): boolean {
    const playhead = Math.round(readTelemetryPlayhead(this.audio.telemetry));
    const sel = this.selection.current();
    if (sel?.kind === "clip") {
      if (this.splitClipAt(sel.trackId, sel.clipId, playhead)) {
        return true;
      }
    }

    const targets: { trackId: number; clipId: number }[] = [];
    for (const track of this.tracks) {
      for (const clip of track.clips) {
        const leftLen = playhead - clip.startSample;
        const rightLen = clip.lengthSamples - leftLen;
        if (leftLen >= MIN_CLIP_SAMPLES && rightLen >= MIN_CLIP_SAMPLES) {
          targets.push({ trackId: track.id, clipId: clip.id });
        }
      }
    }
    if (targets.length === 0) return false;

    this.runHistoryTx(targets.length === 1 ? "Split Clip" : `Split ${targets.length} Clips`, () => {
      for (const t of targets) {
        this.splitClipAt(t.trackId, t.clipId, playhead);
      }
    });
    return true;
  }

  duplicateClip(trackId: number, clipId: number): boolean {
    const track = this.tracks.find((t) => t.id === trackId);
    const clip = track?.clips.find((c) => c.id === clipId);
    if (!track || !clip) return false;

    this.recordUndo(`Duplicate ${clip.name}`);
    const dup: ClipState = {
      id: this.nextClipId++,
      assetId: clip.assetId,
      name: clip.name,
      startSample: clip.startSample + clip.lengthSamples,
      offsetSample: clip.offsetSample,
      lengthSamples: clip.lengthSamples,
      gainDb: clip.gainDb,
      fadeInSamples: clip.fadeInSamples,
      fadeOutSamples: clip.fadeOutSamples,
    };
    this.setTracks((t) => t.id === trackId, "clips", (clips) => [...clips, dup]);
    this.syncClipToEngine(trackId, dup);
    this.selectClip(trackId, dup.id);
    this.setStatusText(`Duplicated ${clip.name}`);
    return true;
  }

  duplicateSelectedClip(): boolean {
    const sel = this.selection.current();
    if (sel?.kind !== "clip") return false;
    return this.duplicateClip(sel.trackId, sel.clipId);
  }

  async importFiles(files: FileList | File[], targetTrackId?: number, startSample = 0): Promise<void> {
    await this.ensureAudioReady();
    const list = Array.from(files);
    if (list.length === 0) return;

    const decoded: { fileName: string; trackHint?: number; asset: DecodedAsset }[] = [];
    for (let i = 0; i < list.length; i++) {
      const file = list[i]!;
      this.setStatusText(`Decoding ${file.name}...`);
      try {
        const asset = await this.audio.importAudioFile(file);
        decoded.push({
          fileName: file.name,
          trackHint: targetTrackId !== undefined && i === 0 ? targetTrackId : undefined,
          asset,
        });
      } catch (err) {
        this.setStatusText(`Failed to decode ${file.name}: ${String(err)}`);
      }
    }
    if (decoded.length === 0) return;

    const label = decoded.length === 1 ? `Import ${decoded[0]!.fileName}` : `Import ${decoded.length} Audio Files`;
    this.runHistoryTx(label, () => {
      let maxEnd = this.loopEndSample();
      for (const item of decoded) {
        this.assets.set(item.asset.id, item.asset);
        let trackId = item.trackHint;
        if (trackId === undefined || !this.tracks.some((t) => t.id === trackId)) {
          const emptyTrack = this.tracks.find((t) => t.clips.length === 0);
          trackId = emptyTrack ? emptyTrack.id : (this.addTrack(item.fileName.replace(/\.[^.]+$/, "")) ?? 0);
        }
        this.addClipToTrack(trackId, item.asset, startSample);
        maxEnd = Math.max(maxEnd, startSample + item.asset.lengthSamples);
      }
      this.setLoopRange(0, maxEnd);
      if (decoded.length === 1) {
        const a = decoded[0]!.asset;
        this.setStatusText(`Loaded ${decoded[0]!.fileName} (${(a.lengthSamples / a.sampleRate).toFixed(1)}s)`);
      } else {
        this.setStatusText(`Loaded ${decoded.length} audio files`);
      }
    });
  }

  async loadDemoBeat(): Promise<void> {
    await this.ensureAudioReady();
    this.setStatusText("Synthesizing 4-bar demo beat...");
    const asset = await this.audio.createDemoBeat(this.bpm());
    this.runHistoryTx("Load Demo Beat", () => {
      this.assets.set(asset.id, asset);
      const beatTrack = this.tracks[0] ?? null;
      const trackId = beatTrack ? beatTrack.id : (this.addTrack("Beat") ?? 0);
      this.addClipToTrack(trackId, asset, 0);
      this.setLoopRange(0, asset.lengthSamples);
      this.setStatusText(`Loaded ${asset.name} — press Space to play`);
    });
  }

  private addClipToTrack(
    trackId: number,
    asset: DecodedAsset,
    startSample: number,
    offsetSample = 0,
    lengthSamples = asset.lengthSamples,
  ): void {
    const clip: ClipState = {
      id: this.nextClipId++,
      assetId: asset.id,
      name: asset.name,
      startSample: Math.max(0, Math.round(startSample)),
      offsetSample: Math.max(0, Math.round(offsetSample)),
      lengthSamples: Math.max(1, Math.round(lengthSamples)),
      gainDb: 0,
      fadeInSamples: 0,
      fadeOutSamples: 0,
    };
    this.setTracks((t) => t.id === trackId, "clips", (clips) => [...clips, clip]);
    this.syncClipToEngine(trackId, clip);
  }
}
