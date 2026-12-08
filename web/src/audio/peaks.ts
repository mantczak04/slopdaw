export interface PeakLevel {
  readonly blockSize: number;
  /** Interleaved [min0, max0, min1, max1, ...] */
  readonly data: Float32Array;
  /** Per-bucket RMS amplitude [0..1] */
  readonly rms: Float32Array;
}

export interface PeakPyramid {
  readonly sampleCount: number;
  readonly levels: readonly PeakLevel[];
}

const BLOCK_SIZES = [64, 256, 1024, 4096] as const;

/** Build a multi-resolution min/max peak + RMS pyramid for O(viewport width) waveform rendering. */
export function buildPeakPyramid(left: Float32Array, right: Float32Array): PeakPyramid {
  const sampleCount = Math.min(left.length, right.length);
  const levels: PeakLevel[] = [];

  // Base level (64 samples per peak bucket)
  const baseBlock = BLOCK_SIZES[0];
  const baseCount = Math.max(1, Math.ceil(sampleCount / baseBlock));
  const baseData = new Float32Array(baseCount * 2);
  const baseRms = new Float32Array(baseCount);

  for (let b = 0; b < baseCount; b++) {
    const start = b * baseBlock;
    const end = Math.min(sampleCount, start + baseBlock);
    let minVal = 1.0;
    let maxVal = -1.0;
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = ((left[i] ?? 0) + (right[i] ?? 0)) * 0.5;
      if (s < minVal) minVal = s;
      if (s > maxVal) maxVal = s;
      sumSq += s * s;
    }
    if (start >= end) {
      minVal = 0;
      maxVal = 0;
    }
    baseData[b * 2] = minVal;
    baseData[b * 2 + 1] = maxVal;
    baseRms[b] = start < end ? Math.sqrt(sumSq / (end - start)) : 0;
  }
  levels.push({ blockSize: baseBlock, data: baseData, rms: baseRms });

  // Coarser levels by 4x downsampling previous level
  let prev = baseData;
  let prevRms = baseRms;
  let prevCount = baseCount;
  for (let l = 1; l < BLOCK_SIZES.length; l++) {
    const blockSize = BLOCK_SIZES[l]!;
    const count = Math.max(1, Math.ceil(prevCount / 4));
    const data = new Float32Array(count * 2);
    const rms = new Float32Array(count);
    for (let b = 0; b < count; b++) {
      const start = b * 4;
      const end = Math.min(prevCount, start + 4);
      let minVal = 1.0;
      let maxVal = -1.0;
      let sumRmsSq = 0;
      for (let i = start; i < end; i++) {
        const lo = prev[i * 2] ?? 0;
        const hi = prev[i * 2 + 1] ?? 0;
        const r = prevRms[i] ?? 0;
        if (lo < minVal) minVal = lo;
        if (hi > maxVal) maxVal = hi;
        sumRmsSq += r * r;
      }
      data[b * 2] = minVal;
      data[b * 2 + 1] = maxVal;
      rms[b] = start < end ? Math.sqrt(sumRmsSq / (end - start)) : 0;
    }
    levels.push({ blockSize, data, rms });
    prev = data;
    prevRms = rms;
    prevCount = count;
  }

  return { sampleCount, levels };
}

/** Pick the coarsest pyramid level whose blockSize <= samplesPerPixel. */
export function selectPeakLevel(pyramid: PeakPyramid, samplesPerPixel: number): PeakLevel {
  let chosen = pyramid.levels[0]!;
  for (const level of pyramid.levels) {
    if (level.blockSize <= samplesPerPixel) {
      chosen = level;
    } else {
      break;
    }
  }
  return chosen;
}
