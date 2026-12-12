export interface TrackLimiterState {
  enabled: boolean;
  gainDb: number; // 0..24 dB input push
  ceilingDb: number; // -12..0 dBTP
  releaseMs: number; // 5..500 ms
  autoRelease: boolean;
}

export interface LimiterPreset {
  readonly name: string;
  readonly state: Omit<TrackLimiterState, "enabled">;
}

export function createDefaultLimiterState(): TrackLimiterState {
  return {
    enabled: false,
    gainDb: 0,
    ceilingDb: -1.0,
    releaseMs: 80,
    autoRelease: true,
  };
}

export const LIMITER_PRESETS: readonly LimiterPreset[] = [
  {
    name: "Streaming Safe (-1.0 dBTP)",
    state: { gainDb: 4.0, ceilingDb: -1.0, releaseMs: 80, autoRelease: true },
  },
  {
    name: "Loud Trap / Rap Master",
    state: { gainDb: 8.5, ceilingDb: -0.3, releaseMs: 45, autoRelease: true },
  },
  {
    name: "Transparent Vocal Bus",
    state: { gainDb: 3.0, ceilingDb: -1.0, releaseMs: 120, autoRelease: true },
  },
  {
    name: "Punchy Club (-0.5 dBTP)",
    state: { gainDb: 6.5, ceilingDb: -0.5, releaseMs: 35, autoRelease: false },
  },
  {
    name: "Safety Brickwall (0 dB)",
    state: { gainDb: 0.0, ceilingDb: -0.2, releaseMs: 60, autoRelease: true },
  },
];
