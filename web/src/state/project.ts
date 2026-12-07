import { createSignal } from "solid-js";
import { AudioEngineClient, type DecodedAsset } from "../audio/AudioEngineClient";
import { MAX_TRACKS } from "../audio/sab";

export interface ClipState {
  readonly id: number;
  readonly assetId: number;
  readonly name: string;
  readonly startSample: number;
  readonly offsetSample: number;
  readonly lengthSamples: number;
  readonly gainDb: number;
}

export interface TrackState {
  readonly id: number;
  readonly name: string;
  readonly color: string;
  readonly gainDb: number;
  readonly pan: number;
  readonly muted: boolean;
  readonly solo: boolean;
  readonly clips: readonly ClipState[];
}

const TRACK_COLORS = [
  "#38bdf8", // sky
  "#f472b6", // pink
  "#34d399", // emerald
  "#fbbf24", // amber
  "#a78bfa", // violet
  "#fb7185", // rose
  "#2dd4bf", // teal
  "#f97316", // orange
];

export class ProjectController {
  readonly audio = new AudioEngineClient();
  readonly assets = new Map<number, DecodedAsset>();

  private nextClipId = 1;

  readonly tracks: () => readonly TrackState[];
  private readonly setTracks: (v: readonly TrackState[] | ((prev: readonly TrackState[]) => readonly TrackState[])) => void;

  readonly bpm: () => number;
  private readonly setBpmSignal: (v: number) => void;

  readonly playing: () => boolean;
  readonly setPlayingUi: (v: boolean) => void;

  readonly loopEnabled: () => boolean;
  private readonly setLoopEnabledSignal: (v: boolean) => void;

  readonly loopStartSample: () => number;
  readonly loopEndSample: () => number;
  private readonly setLoopStartSignal: (v: number) => void;
  private readonly setLoopEndSignal: (v: number) => void;

  readonly metronome: () => boolean;
  private readonly setMetronomeSignal: (v: boolean) => void;

  readonly masterGainDb: () => number;
  private readonly setMasterGainDbSignal: (v: number) => void;

  readonly statusText: () => string;
  readonly setStatusText: (v: string) => void;

  constructor() {
    const [tracks, setTracks] = createSignal<readonly TrackState[]>([
      { id: 0, name: "Beat", color: TRACK_COLORS[0]!, gainDb: 0, pan: 0, muted: false, solo: false, clips: [] },
      { id: 1, name: "Lead Vocal", color: TRACK_COLORS[1]!, gainDb: 0, pan: 0, muted: false, solo: false, clips: [] },
    ]);
    this.tracks = tracks;
    this.setTracks = setTracks;

    const [bpm, setBpm] = createSignal(120);
    this.bpm = bpm;
    this.setBpmSignal = setBpm;

    const [playing, setPlaying] = createSignal(false);
    this.playing = playing;
    this.setPlayingUi = setPlaying;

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

    const [masterGainDb, setMasterGainDb] = createSignal(0);
    this.masterGainDb = masterGainDb;
    this.setMasterGainDbSignal = setMasterGainDb;

    const [statusText, setStatusText] = createSignal("Ready — drop an audio file or load Demo Beat");
    this.statusText = statusText;
    this.setStatusText = setStatusText;
  }

  private syncedOnce = false;

  async ensureAudioReady(): Promise<void> {
    await this.audio.ensureStarted();
    if (!this.syncedOnce) {
      this.syncedOnce = true;
      this.syncAllToEngine();
    }
  }

  private syncAllToEngine(): void {
    const c = this.audio.commands;
    c.setBpm(this.bpm());
    c.setLoop(this.loopEnabled(), this.loopStartSample(), this.loopEndSample());
    c.setMetronome(this.metronome());
    c.setMasterGainDb(this.masterGainDb());
    for (const t of this.tracks()) {
      c.setTrackActive(t.id, true);
      c.setTrackGainDb(t.id, t.gainDb);
      c.setTrackPan(t.id, t.pan);
      c.setTrackMute(t.id, t.muted);
      c.setTrackSolo(t.id, t.solo);
      for (const clip of t.clips) {
        c.upsertClip(t.id, clip.id, clip.assetId, clip.startSample, clip.offsetSample, clip.lengthSamples, clip.gainDb);
      }
    }
  }

  async togglePlay(): Promise<void> {
    await this.ensureAudioReady();
    const next = !this.playing();
    this.setPlayingUi(next);
    this.audio.commands.setPlaying(next);
  }

  async stopAndReturnToZero(): Promise<void> {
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
    this.setBpmSignal(clamped);
    this.audio.commands.setBpm(clamped);
  }

  toggleLoop(): void {
    const next = !this.loopEnabled();
    this.setLoopEnabledSignal(next);
    this.audio.commands.setLoop(next, this.loopStartSample(), this.loopEndSample());
  }

  setLoopRange(startSample: number, endSample: number): void {
    const s = Math.max(0, Math.round(startSample));
    const e = Math.max(s + 1024, Math.round(endSample));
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
    this.setMasterGainDbSignal(db);
    this.audio.commands.setMasterGainDb(db);
  }

  addTrack(name?: string): number | null {
    const used = new Set(this.tracks().map((t) => t.id));
    let id = -1;
    for (let i = 0; i < MAX_TRACKS; i++) {
      if (!used.has(i)) {
        id = i;
        break;
      }
    }
    if (id < 0) return null;
    const track: TrackState = {
      id,
      name: name ?? `Track ${id + 1}`,
      color: TRACK_COLORS[id % TRACK_COLORS.length]!,
      gainDb: 0,
      pan: 0,
      muted: false,
      solo: false,
      clips: [],
    };
    this.setTracks((prev) => [...prev, track]);
    this.audio.commands.setTrackActive(id, true);
    this.audio.commands.setTrackGainDb(id, 0);
    this.audio.commands.setTrackPan(id, 0);
    return id;
  }

  removeTrack(trackId: number): void {
    this.setTracks((prev) => prev.filter((t) => t.id !== trackId));
    this.audio.commands.setTrackActive(trackId, false);
  }

  renameTrack(trackId: number, name: string): void {
    this.setTracks((prev) => prev.map((t) => (t.id === trackId ? { ...t, name } : t)));
  }

  setTrackGainDb(trackId: number, db: number): void {
    this.setTracks((prev) => prev.map((t) => (t.id === trackId ? { ...t, gainDb: db } : t)));
    this.audio.commands.setTrackGainDb(trackId, db);
  }

  setTrackPan(trackId: number, pan: number): void {
    this.setTracks((prev) => prev.map((t) => (t.id === trackId ? { ...t, pan } : t)));
    this.audio.commands.setTrackPan(trackId, pan);
  }

  toggleTrackMute(trackId: number): void {
    let next = false;
    this.setTracks((prev) =>
      prev.map((t) => {
        if (t.id !== trackId) return t;
        next = !t.muted;
        return { ...t, muted: next };
      }),
    );
    this.audio.commands.setTrackMute(trackId, next);
  }

  toggleTrackSolo(trackId: number): void {
    let next = false;
    this.setTracks((prev) =>
      prev.map((t) => {
        if (t.id !== trackId) return t;
        next = !t.solo;
        return { ...t, solo: next };
      }),
    );
    this.audio.commands.setTrackSolo(trackId, next);
  }

  moveClip(trackId: number, clipId: number, newStartSample: number): void {
    const start = Math.max(0, Math.round(newStartSample));
    let updated: ClipState | null = null;
    this.setTracks((prev) =>
      prev.map((t) => {
        if (t.id !== trackId) return t;
        return {
          ...t,
          clips: t.clips.map((c) => {
            if (c.id !== clipId) return c;
            updated = { ...c, startSample: start };
            return updated;
          }),
        };
      }),
    );
    if (updated) {
      const c: ClipState = updated;
      this.audio.commands.upsertClip(trackId, c.id, c.assetId, c.startSample, c.offsetSample, c.lengthSamples, c.gainDb);
    }
  }

  async importFiles(files: FileList | File[], targetTrackId?: number, startSample = 0): Promise<void> {
    await this.ensureAudioReady();
    const list = Array.from(files);
    for (let i = 0; i < list.length; i++) {
      const file = list[i]!;
      this.setStatusText(`Decoding ${file.name}...`);
      try {
        const asset = await this.audio.importAudioFile(file);
        this.assets.set(asset.id, asset);
        let trackId = targetTrackId !== undefined && i === 0 ? targetTrackId : undefined;
        if (trackId === undefined) {
          const emptyTrack = this.tracks().find((t) => t.clips.length === 0);
          trackId = emptyTrack ? emptyTrack.id : (this.addTrack(file.name.replace(/\.[^.]+$/, "")) ?? 0);
        }
        this.addClipToTrack(trackId, asset, startSample);
        this.setLoopRange(0, Math.max(this.loopEndSample(), startSample + asset.lengthSamples));
        this.setStatusText(`Loaded ${file.name} (${(asset.lengthSamples / asset.sampleRate).toFixed(1)}s)`);
      } catch (err) {
        this.setStatusText(`Failed to decode ${file.name}: ${String(err)}`);
      }
    }
  }

  async loadDemoBeat(): Promise<void> {
    await this.ensureAudioReady();
    this.setStatusText("Synthesizing 4-bar demo beat...");
    const asset = await this.audio.createDemoBeat(this.bpm());
    this.assets.set(asset.id, asset);
    const beatTrack = this.tracks()[0] ?? null;
    const trackId = beatTrack ? beatTrack.id : (this.addTrack("Beat") ?? 0);
    this.addClipToTrack(trackId, asset, 0);
    this.setLoopRange(0, asset.lengthSamples);
    this.setStatusText(`Loaded ${asset.name} — press Space to play`);
  }

  private addClipToTrack(trackId: number, asset: DecodedAsset, startSample: number): void {
    const clip: ClipState = {
      id: this.nextClipId++,
      assetId: asset.id,
      name: asset.name,
      startSample: Math.max(0, Math.round(startSample)),
      offsetSample: 0,
      lengthSamples: asset.lengthSamples,
      gainDb: 0,
    };
    this.setTracks((prev) =>
      prev.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, clip] } : t)),
    );
    this.audio.commands.upsertClip(
      trackId,
      clip.id,
      clip.assetId,
      clip.startSample,
      clip.offsetSample,
      clip.lengthSamples,
      clip.gainDb,
    );
  }
}
