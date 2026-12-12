export const enum DeEsserMode {
  SingleVocal = 0,
  Allround = 1,
}

export const enum DeEsserBandMode {
  SplitBand = 0,
  Wideband = 1,
}

export interface TrackDeEsserState {
  enabled: boolean;
  mode: DeEsserMode;
  bandMode: DeEsserBandMode;
  thresholdDb: number; // -48..0 dB
  rangeDb: number; // 0..24 dB
  minFreqHz: number; // 2000..14000 Hz
  maxFreqHz: number; // 3000..18000 Hz
  lookahead: boolean;
  audition: boolean;
}

export interface DeEsserPreset {
  readonly id: string;
  readonly name: string;
  readonly state: Omit<TrackDeEsserState, "enabled" | "audition">;
}

export function createDefaultTrackDeEsser(): TrackDeEsserState {
  return {
    enabled: false,
    mode: DeEsserMode.SingleVocal,
    bandMode: DeEsserBandMode.SplitBand,
    thresholdDb: -22,
    rangeDb: 8,
    minFreqHz: 4500,
    maxFreqHz: 11500,
    lookahead: true,
    audition: false,
  };
}

export function cloneTrackDeEsser(src: TrackDeEsserState): TrackDeEsserState {
  return {
    enabled: src.enabled,
    mode: src.mode,
    bandMode: src.bandMode,
    thresholdDb: src.thresholdDb,
    rangeDb: src.rangeDb,
    minFreqHz: src.minFreqHz,
    maxFreqHz: src.maxFreqHz,
    lookahead: src.lookahead,
    audition: src.audition,
  };
}

export const DEESSER_PRESETS: readonly DeEsserPreset[] = [
  {
    id: "male-vocal",
    name: "Male Vocal (Transparent)",
    state: {
      mode: DeEsserMode.SingleVocal,
      bandMode: DeEsserBandMode.SplitBand,
      thresholdDb: -22,
      rangeDb: 8,
      minFreqHz: 4200,
      maxFreqHz: 10500,
      lookahead: true,
    },
  },
  {
    id: "female-vocal",
    name: "Female Vocal (Silky)",
    state: {
      mode: DeEsserMode.SingleVocal,
      bandMode: DeEsserBandMode.SplitBand,
      thresholdDb: -24,
      rangeDb: 9,
      minFreqHz: 5500,
      maxFreqHz: 12500,
      lookahead: true,
    },
  },
  {
    id: "rap-pop",
    name: "Bright Rap / Pop",
    state: {
      mode: DeEsserMode.SingleVocal,
      bandMode: DeEsserBandMode.SplitBand,
      thresholdDb: -26,
      rangeDb: 11,
      minFreqHz: 5000,
      maxFreqHz: 13000,
      lookahead: true,
    },
  },
  {
    id: "wideband",
    name: "Classic Wideband",
    state: {
      mode: DeEsserMode.SingleVocal,
      bandMode: DeEsserBandMode.Wideband,
      thresholdDb: -20,
      rangeDb: 6,
      minFreqHz: 4800,
      maxFreqHz: 11500,
      lookahead: true,
    },
  },
  {
    id: "master-highs",
    name: "Mastering High-End Tame",
    state: {
      mode: DeEsserMode.Allround,
      bandMode: DeEsserBandMode.SplitBand,
      thresholdDb: -18,
      rangeDb: 4,
      minFreqHz: 6000,
      maxFreqHz: 14500,
      lookahead: true,
    },
  },
];
