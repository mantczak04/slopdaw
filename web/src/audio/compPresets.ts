export const enum CompMode {
  Compress = 0,
  Limit = 1,
}

export const enum AnalogMode {
  Off = 0,
  Warm = 1,
  Hot = 2,
}

export interface TrackCompState {
  enabled: boolean;
  mode: CompMode;
  analog: AnalogMode;
  peakReduction: number; // 0..100
  gain: number; // 0..100 (40 = 0 dB unity)
  hiFreq: number; // 0..100 (100 = flat, lower = more HF sidechain emphasis)
  mix: number; // 0..100 (%)
}

export function createDefaultCompState(): TrackCompState {
  return {
    enabled: true,
    mode: CompMode.Compress,
    analog: AnalogMode.Off,
    peakReduction: 0,
    gain: 40,
    hiFreq: 100,
    mix: 100,
  };
}

/** Exact mirror of Rust `comp_gain_knob_to_db` (40 = 0.0 dB unity). */
export function compGainKnobToDb(gain: number): number {
  const g = Math.max(0, Math.min(100, gain));
  return g <= 40 ? (g - 40) * 0.6 : (g - 40) * 0.5;
}

export interface CompPreset {
  readonly name: string;
  readonly state: Omit<TrackCompState, "enabled">;
}

export const COMP_PRESETS: readonly CompPreset[] = [
  {
    name: "Init (Flat)",
    state: {
      mode: CompMode.Compress,
      analog: AnalogMode.Off,
      peakReduction: 0,
      gain: 40,
      hiFreq: 100,
      mix: 100,
    },
  },
  {
    name: "Lead Vocal Smooth",
    state: {
      mode: CompMode.Compress,
      analog: AnalogMode.Warm,
      peakReduction: 48,
      gain: 46,
      hiFreq: 85,
      mix: 100,
    },
  },
  {
    name: "Aggressive Vocal",
    state: {
      mode: CompMode.Limit,
      analog: AnalogMode.Hot,
      peakReduction: 64,
      gain: 50,
      hiFreq: 70,
      mix: 100,
    },
  },
  {
    name: "Vocal Parallel Crush",
    state: {
      mode: CompMode.Limit,
      analog: AnalogMode.Hot,
      peakReduction: 78,
      gain: 52,
      hiFreq: 90,
      mix: 38,
    },
  },
  {
    name: "Bass Glue",
    state: {
      mode: CompMode.Compress,
      analog: AnalogMode.Warm,
      peakReduction: 44,
      gain: 45,
      hiFreq: 100,
      mix: 100,
    },
  },
  {
    name: "Master Bus Glue",
    state: {
      mode: CompMode.Compress,
      analog: AnalogMode.Warm,
      peakReduction: 32,
      gain: 43,
      hiFreq: 95,
      mix: 85,
    },
  },
];
