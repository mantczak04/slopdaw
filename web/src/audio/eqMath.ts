export const MAX_EQ_BANDS = 8;
export const EQ_CURVE_POINTS = 512;
export const MIN_FREQ_HZ = 20;
export const MAX_FREQ_HZ = 20_000;
const LOG_FREQ_SPAN = Math.log(MAX_FREQ_HZ / MIN_FREQ_HZ);

export const enum EqFilterType {
  Bell = 0,
  LowShelf = 1,
  HighShelf = 2,
  LowCut = 3,
  HighCut = 4,
  Notch = 5,
  BandPass = 6,
}

export const enum EqSlope {
  Db12 = 0,
  Db24 = 1,
}

export interface EqBandState {
  readonly index: number;
  enabled: boolean;
  bypassed: boolean;
  filterType: EqFilterType;
  slope: EqSlope;
  freqHz: number;
  gainDb: number;
  q: number;
}

export interface TrackEqState {
  enabled: boolean;
  outputGainDb: number;
  bands: EqBandState[];
}

export const BAND_COLORS: readonly string[] = [
  "#fbbf24", // amber-gold
  "#38bdf8", // sky cyan
  "#f472b6", // pink
  "#34d399", // emerald
  "#a78bfa", // violet
  "#fb7185", // coral-rose
  "#2dd4bf", // teal
  "#f97316", // orange
];

export const FILTER_TYPE_META: readonly { type: EqFilterType; label: string; short: string }[] = [
  { type: EqFilterType.Bell, label: "Bell", short: "Bell" },
  { type: EqFilterType.LowShelf, label: "Low Shelf", short: "LS" },
  { type: EqFilterType.HighShelf, label: "High Shelf", short: "HS" },
  { type: EqFilterType.LowCut, label: "Low Cut", short: "LC" },
  { type: EqFilterType.HighCut, label: "High Cut", short: "HC" },
  { type: EqFilterType.Notch, label: "Notch", short: "Notch" },
  { type: EqFilterType.BandPass, label: "Band Pass", short: "BP" },
];

export interface EqPresetBand {
  filterType: EqFilterType;
  slope: EqSlope;
  freqHz: number;
  gainDb: number;
  q: number;
}

export interface EqPreset {
  readonly name: string;
  readonly bands: readonly EqPresetBand[];
}

export const EQ_PRESETS: readonly EqPreset[] = [
  { name: "Flat", bands: [] },
  {
    name: "Vocal Clean",
    bands: [
      { filterType: EqFilterType.LowCut, slope: EqSlope.Db24, freqHz: 85, gainDb: 0, q: 0.71 },
      { filterType: EqFilterType.Bell, slope: EqSlope.Db12, freqHz: 280, gainDb: -2.5, q: 1.4 },
      { filterType: EqFilterType.Bell, slope: EqSlope.Db12, freqHz: 3200, gainDb: 2.5, q: 1.1 },
      { filterType: EqFilterType.HighShelf, slope: EqSlope.Db12, freqHz: 10_000, gainDb: 2.5, q: 0.71 },
    ],
  },
  {
    name: "Vocal Presence",
    bands: [
      { filterType: EqFilterType.LowCut, slope: EqSlope.Db12, freqHz: 100, gainDb: 0, q: 0.71 },
      { filterType: EqFilterType.Bell, slope: EqSlope.Db12, freqHz: 350, gainDb: -3.0, q: 1.6 },
      { filterType: EqFilterType.Bell, slope: EqSlope.Db12, freqHz: 4500, gainDb: 3.5, q: 1.2 },
      { filterType: EqFilterType.HighShelf, slope: EqSlope.Db12, freqHz: 11_000, gainDb: 3.5, q: 0.71 },
    ],
  },
  {
    name: "Beat Vocal Pocket",
    bands: [
      { filterType: EqFilterType.LowShelf, slope: EqSlope.Db12, freqHz: 90, gainDb: 2.0, q: 0.71 },
      { filterType: EqFilterType.Bell, slope: EqSlope.Db12, freqHz: 2800, gainDb: -2.5, q: 1.0 },
      { filterType: EqFilterType.HighShelf, slope: EqSlope.Db12, freqHz: 10_000, gainDb: -1.5, q: 0.71 },
    ],
  },
  {
    name: "Low-End Tighten",
    bands: [
      { filterType: EqFilterType.LowCut, slope: EqSlope.Db24, freqHz: 35, gainDb: 0, q: 0.71 },
      { filterType: EqFilterType.Bell, slope: EqSlope.Db12, freqHz: 220, gainDb: -2.0, q: 1.5 },
    ],
  },
  {
    name: "Telephone",
    bands: [
      { filterType: EqFilterType.LowCut, slope: EqSlope.Db24, freqHz: 450, gainDb: 0, q: 0.9 },
      { filterType: EqFilterType.Bell, slope: EqSlope.Db12, freqHz: 1400, gainDb: 4.0, q: 1.2 },
      { filterType: EqFilterType.HighCut, slope: EqSlope.Db24, freqHz: 3200, gainDb: 0, q: 0.9 },
    ],
  },
];

export function createDefaultEqState(): TrackEqState {
  const bands: EqBandState[] = [];
  for (let i = 0; i < MAX_EQ_BANDS; i++) {
    bands.push({
      index: i,
      enabled: false,
      bypassed: false,
      filterType: EqFilterType.Bell,
      slope: EqSlope.Db12,
      freqHz: 1000,
      gainDb: 0,
      q: 1.0,
    });
  }
  return { enabled: true, outputGainDb: 0, bands };
}

export function bandUsesGain(type: EqFilterType): boolean {
  return type === EqFilterType.Bell || type === EqFilterType.LowShelf || type === EqFilterType.HighShelf;
}

export function bandUsesSlope(type: EqFilterType): boolean {
  return type === EqFilterType.LowCut || type === EqFilterType.HighCut;
}

export function freqToNorm(hz: number): number {
  const clamped = Math.max(MIN_FREQ_HZ, Math.min(MAX_FREQ_HZ, hz));
  return Math.log(clamped / MIN_FREQ_HZ) / LOG_FREQ_SPAN;
}

export function normToFreq(u: number): number {
  const clamped = Math.max(0, Math.min(1, u));
  return MIN_FREQ_HZ * Math.exp(clamped * LOG_FREQ_SPAN);
}

/** Map dB in `[-rangeDb, +rangeDb]` to normalized Y `[0, 1]` (0 = top = +rangeDb, 1 = bottom = -rangeDb). */
export function dbToNorm(db: number, rangeDb: number): number {
  return 0.5 - db / (2 * rangeDb);
}

export function normToDb(v: number, rangeDb: number): number {
  return (0.5 - v) * 2 * rangeDb;
}

export function formatFreq(hz: number): string {
  if (hz >= 1000) {
    return hz >= 10_000 ? `${(hz / 1000).toFixed(1)} kHz` : `${(hz / 1000).toFixed(2)} kHz`;
  }
  return hz >= 100 ? `${Math.round(hz)} Hz` : `${hz.toFixed(1)} Hz`;
}

// Precomputed evaluation tan(pi * f / sr) table per sample rate to stay allocation-free at 120 FPS.
const TAN_W_CACHE = new Map<number, Float32Array>();

function getTanWTable(sampleRate: number): Float32Array {
  const sr = Math.max(8000, sampleRate);
  let table = TAN_W_CACHE.get(sr);
  if (table) return table;
  table = new Float32Array(EQ_CURVE_POINTS);
  const invPts = 1 / (EQ_CURVE_POINTS - 1);
  for (let i = 0; i < EQ_CURVE_POINTS; i++) {
    const f = MIN_FREQ_HZ * Math.exp(i * invPts * LOG_FREQ_SPAN);
    const clampedF = Math.min(0.495 * sr, f);
    table[i] = Math.tan((Math.PI * clampedF) / sr);
  }
  TAN_W_CACHE.set(sr, table);
  return table;
}

interface JsSvfCoeffs {
  g: number;
  k: number;
  m0: number;
  m1: number;
  m2: number;
}

function computeSvfCoeffs(
  filterType: EqFilterType,
  cutoffHz: number,
  gainDb: number,
  q: number,
  sr: number,
  out: JsSvfCoeffs,
): void {
  const cutoff = Math.max(10, Math.min(0.49 * sr, cutoffHz));
  const clampedQ = Math.max(0.1, Math.min(24.0, q));
  const clampedGain = Math.max(-30, Math.min(30, gainDb));
  const aAmp = Math.pow(10, clampedGain * 0.025);
  const tanWc = Math.tan((Math.PI * cutoff) / sr);

  switch (filterType) {
    case EqFilterType.LowCut: {
      const k = 1 / clampedQ;
      out.g = tanWc;
      out.k = k;
      out.m0 = 1;
      out.m1 = -k;
      out.m2 = -1;
      break;
    }
    case EqFilterType.HighCut: {
      const k = 1 / clampedQ;
      out.g = tanWc;
      out.k = k;
      out.m0 = 0;
      out.m1 = 0;
      out.m2 = 1;
      break;
    }
    case EqFilterType.BandPass: {
      const k = 1 / clampedQ;
      out.g = tanWc;
      out.k = k;
      out.m0 = 0;
      out.m1 = k;
      out.m2 = 0;
      break;
    }
    case EqFilterType.Notch: {
      const k = 1 / clampedQ;
      out.g = tanWc;
      out.k = k;
      out.m0 = 1;
      out.m1 = -k;
      out.m2 = 0;
      break;
    }
    case EqFilterType.Bell: {
      const k = 1 / (clampedQ * aAmp);
      out.g = tanWc;
      out.k = k;
      out.m0 = 1;
      out.m1 = k * (aAmp * aAmp - 1);
      out.m2 = 0;
      break;
    }
    case EqFilterType.LowShelf: {
      const g = tanWc / Math.sqrt(aAmp);
      const k = 1 / clampedQ;
      out.g = g;
      out.k = k;
      out.m0 = 1;
      out.m1 = k * (aAmp - 1);
      out.m2 = aAmp * aAmp - 1;
      break;
    }
    case EqFilterType.HighShelf: {
      const g = tanWc * Math.sqrt(aAmp);
      const k = 1 / clampedQ;
      out.g = g;
      out.k = k;
      out.m0 = aAmp * aAmp;
      out.m1 = k * (1 - aAmp) * aAmp;
      out.m2 = 1 - aAmp * aAmp;
      break;
    }
  }
}

function svfMagSq(c: JsSvfCoeffs, tanW: number): number {
  const w = tanW / c.g;
  const oneMW2 = 1 - w * w;
  const numRe = c.m0 * oneMW2 + c.m2;
  const numIm = (c.m0 * c.k + c.m1) * w;
  const denIm = c.k * w;
  const numSq = numRe * numRe + numIm * numIm;
  const denSq = oneMW2 * oneMW2 + denIm * denIm;
  return numSq / Math.max(1e-24, denSq);
}

const tmpC1: JsSvfCoeffs = { g: 1, k: 1, m0: 1, m1: 0, m2: 0 };
const tmpC2: JsSvfCoeffs = { g: 1, k: 1, m0: 1, m1: 0, m2: 0 };
const totalSqScratch = new Float32Array(EQ_CURVE_POINTS);

/** Evaluate exact composite EQ curve and selected band curve into preallocated 512-point arrays (zero alloc). */
export function evaluateEqCurves(
  eq: TrackEqState,
  sampleRate: number,
  selectedBandIdx: number | null,
  outTotalDb: Float32Array,
  outSelectedDb: Float32Array,
): void {
  const sr = Math.max(8000, sampleRate);
  const tanTable = getTanWTable(sr);
  totalSqScratch.fill(1);
  outSelectedDb.fill(0);

  for (let bIdx = 0; bIdx < eq.bands.length; bIdx++) {
    const band = eq.bands[bIdx]!;
    if (!band.enabled) continue;
    const active = !band.bypassed;
    const isSel = selectedBandIdx === band.index;
    if (!active && !isSel) continue;

    const isCut24 =
      (band.filterType === EqFilterType.LowCut || band.filterType === EqFilterType.HighCut) &&
      band.slope === EqSlope.Db24;

    if (isCut24) {
      const butterQ1 = 0.5411961;
      const butterQ2 = 1.306563;
      const q2 = Math.max(0.1, Math.min(24.0, band.q * Math.SQRT2 * butterQ2));
      computeSvfCoeffs(band.filterType, band.freqHz, band.gainDb, butterQ1, sr, tmpC1);
      computeSvfCoeffs(band.filterType, band.freqHz, band.gainDb, q2, sr, tmpC2);
    } else {
      computeSvfCoeffs(band.filterType, band.freqHz, band.gainDb, band.q, sr, tmpC1);
    }

    for (let i = 0; i < EQ_CURVE_POINTS; i++) {
      const tanW = tanTable[i]!;
      let mSq = svfMagSq(tmpC1, tanW);
      if (isCut24) {
        mSq *= svfMagSq(tmpC2, tanW);
      }
      if (active) {
        totalSqScratch[i]! *= mSq;
      }
      if (isSel) {
        outSelectedDb[i] = 10 * Math.log10(Math.max(1e-12, mSq));
      }
    }
  }

  const outOffsetDb = eq.outputGainDb;
  for (let i = 0; i < EQ_CURVE_POINTS; i++) {
    outTotalDb[i] = 10 * Math.log10(Math.max(1e-12, totalSqScratch[i]!)) + outOffsetDb;
  }
}
