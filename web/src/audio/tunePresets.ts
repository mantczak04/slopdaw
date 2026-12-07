export const enum TuneInputType {
  AltoTenor = 0,
  Soprano = 1,
  LowMale = 2,
  Instrument = 3,
}

export const TUNE_INPUT_TYPES: readonly { id: TuneInputType; label: string }[] = [
  { id: TuneInputType.AltoTenor, label: "Alto / Tenor" },
  { id: TuneInputType.Soprano, label: "Soprano" },
  { id: TuneInputType.LowMale, label: "Low Male" },
  { id: TuneInputType.Instrument, label: "Instrument" },
];

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;

export interface TuneScaleDef {
  readonly name: string;
  readonly intervals: readonly number[];
}

export const TUNE_SCALES: readonly TuneScaleDef[] = [
  { name: "Chromatic", intervals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  { name: "Major", intervals: [0, 2, 4, 5, 7, 9, 11] },
  { name: "Minor", intervals: [0, 2, 3, 5, 7, 8, 10] },
  { name: "Harmonic Minor", intervals: [0, 2, 3, 5, 7, 8, 11] },
  { name: "Pentatonic Maj", intervals: [0, 2, 4, 7, 9] },
  { name: "Pentatonic Min", intervals: [0, 3, 5, 7, 10] },
  { name: "Dorian", intervals: [0, 2, 3, 5, 7, 9, 10] },
  { name: "Phrygian", intervals: [0, 1, 3, 5, 7, 8, 10] },
  { name: "Blues", intervals: [0, 3, 5, 6, 7, 10] },
];

export function buildScaleNoteMask(key: number, scaleIdx: number): number {
  const scale = TUNE_SCALES[scaleIdx];
  if (!scale) return 0x0fff;
  const root = ((key % 12) + 12) % 12;
  let mask = 0;
  for (const interval of scale.intervals) {
    mask |= 1 << ((root + interval) % 12);
  }
  return mask & 0x0fff;
}

export function matchScaleFromMask(key: number, noteMask: number): number {
  const clean = noteMask & 0x0fff;
  for (let i = 0; i < TUNE_SCALES.length; i++) {
    if (buildScaleNoteMask(key, i) === clean) {
      return i;
    }
  }
  return -1;
}

export function rotateNoteMask(mask: number, delta: number): number {
  const clean = mask & 0x0fff;
  const shift = ((delta % 12) + 12) % 12;
  if (shift === 0) return clean;
  return ((clean << shift) | (clean >>> (12 - shift))) & 0x0fff;
}

export function midiToNoteName(midi: number): string {
  if (!Number.isFinite(midi) || midi <= 0) return "--";
  const rounded = Math.round(midi);
  const name = NOTE_NAMES[((rounded % 12) + 12) % 12] ?? "C";
  const octave = Math.floor(rounded / 12) - 1;
  return `${name}${octave}`;
}

export interface TrackTuneState {
  enabled: boolean;
  inputType: TuneInputType;
  classicMode: boolean;
  formantEnabled: boolean;
  key: number; // 0..11 (C..B)
  scale: number; // 0..8 or -1 (Custom)
  noteMask: number; // 12-bit mask
  retuneSpeedMs: number; // 0..400
  flexTune: number; // 0..100
  humanize: number; // 0..100
  naturalVibrato: number; // -12..+12
  transpose: number; // -12..+12
  detuneHz: number; // 415..465
  throat: number; // 50..200
  mix: number; // 0..100
}

export function createDefaultTuneState(): TrackTuneState {
  return {
    enabled: true,
    inputType: TuneInputType.AltoTenor,
    classicMode: false,
    formantEnabled: true,
    key: 0,
    scale: 0,
    noteMask: 0x0fff,
    retuneSpeedMs: 20,
    flexTune: 0,
    humanize: 0,
    naturalVibrato: 0,
    transpose: 0,
    detuneHz: 440,
    throat: 100,
    mix: 100,
  };
}

export function packTuneFlags(state: TrackTuneState): number {
  return (
    ((state.enabled ? 1 : 0) |
      ((state.inputType & 0x3) << 1) |
      (state.classicMode ? 8 : 0) |
      (state.formantEnabled ? 16 : 0) |
      ((state.noteMask & 0x0fff) << 8)) >>>
    0
  );
}

export interface TunePreset {
  readonly name: string;
  readonly state: Partial<Omit<TrackTuneState, "enabled">>;
}

export const TUNE_PRESETS: readonly TunePreset[] = [
  {
    name: "Init (Chromatic)",
    state: {
      inputType: TuneInputType.AltoTenor,
      classicMode: false,
      formantEnabled: true,
      key: 0,
      scale: 0,
      noteMask: 0x0fff,
      retuneSpeedMs: 20,
      flexTune: 0,
      humanize: 0,
      naturalVibrato: 0,
      transpose: 0,
      detuneHz: 440,
      throat: 100,
      mix: 100,
    },
  },
  {
    name: "Hard Trap / T-Pain",
    state: {
      classicMode: false,
      formantEnabled: true,
      retuneSpeedMs: 0,
      flexTune: 0,
      humanize: 0,
      naturalVibrato: 0,
      throat: 100,
      mix: 100,
    },
  },
  {
    name: "Modern Pop Lead",
    state: {
      classicMode: false,
      formantEnabled: true,
      retuneSpeedMs: 12,
      flexTune: 25,
      humanize: 30,
      naturalVibrato: 0,
      throat: 100,
      mix: 100,
    },
  },
  {
    name: "Natural Transparent",
    state: {
      classicMode: false,
      formantEnabled: true,
      retuneSpeedMs: 45,
      flexTune: 55,
      humanize: 65,
      naturalVibrato: 0,
      throat: 100,
      mix: 100,
    },
  },
  {
    name: "Melodic Rap",
    state: {
      classicMode: false,
      formantEnabled: true,
      retuneSpeedMs: 6,
      flexTune: 15,
      humanize: 15,
      naturalVibrato: 0,
      throat: 100,
      mix: 100,
    },
  },
  {
    name: "Auto-Tune 5 Classic",
    state: {
      classicMode: true,
      formantEnabled: false,
      retuneSpeedMs: 0,
      flexTune: 0,
      humanize: 0,
      naturalVibrato: 0,
      throat: 100,
      mix: 100,
    },
  },
  {
    name: "Deep Formant Layer",
    state: {
      classicMode: false,
      formantEnabled: true,
      retuneSpeedMs: 8,
      flexTune: 0,
      humanize: 10,
      naturalVibrato: 0,
      transpose: 0,
      throat: 132,
      mix: 100,
    },
  },
  {
    name: "High Octave Double",
    state: {
      classicMode: false,
      formantEnabled: true,
      retuneSpeedMs: 5,
      flexTune: 0,
      humanize: 0,
      naturalVibrato: 0,
      transpose: 12,
      throat: 100,
      mix: 80,
    },
  },
];
