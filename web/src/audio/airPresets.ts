export interface TrackAirState {
  enabled: boolean;
  midAir: number; // 0..100
  highAir: number; // 0..100
  trimDb: number; // -12..+12
  linked: boolean; // UI-only link between midAir and highAir
}

export function createDefaultAirState(): TrackAirState {
  return {
    enabled: true,
    midAir: 0,
    highAir: 0,
    trimDb: 0,
    linked: false,
  };
}

export interface AirPreset {
  readonly name: string;
  readonly state: Omit<TrackAirState, "enabled" | "linked">;
}

export const AIR_PRESETS: readonly AirPreset[] = [
  {
    name: "Init (Flat)",
    state: { midAir: 0, highAir: 0, trimDb: 0 },
  },
  {
    name: "Lead Vocal Sheen",
    state: { midAir: 24, highAir: 34, trimDb: -0.5 },
  },
  {
    name: "Pop Air & Presence",
    state: { midAir: 38, highAir: 52, trimDb: -1.0 },
  },
  {
    name: "Crisp Rap Vocal",
    state: { midAir: 46, highAir: 36, trimDb: -1.0 },
  },
  {
    name: "Silky Doubles",
    state: { midAir: 18, highAir: 58, trimDb: -1.0 },
  },
  {
    name: "Master Bus Shimmer",
    state: { midAir: 10, highAir: 18, trimDb: -0.5 },
  },
];
