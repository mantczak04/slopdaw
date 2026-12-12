export type WavBitDepth = 16 | 24 | 32;

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Encode planar stereo f32 PCM into a standard RIFF WAVE ArrayBuffer.
 * Supports 16-bit PCM (with TPDF dither), 24-bit PCM (with TPDF dither), and 32-bit IEEE float.
 */
export function encodeStereoWav(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  bitDepth: WavBitDepth,
): ArrayBuffer {
  const numFrames = Math.min(left.length, right.length);
  const numChannels = 2;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataBytes = numFrames * blockAlign;
  const isFloat = bitDepth === 32;
  const headerBytes = 44;
  const totalBytes = headerBytes + dataBytes;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, totalBytes - 8, true);
  writeAscii(view, 8, "WAVE");

  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM / IEEE_FLOAT fmt chunk size
  view.setUint16(20, isFloat ? 3 : 1, true); // 1 = PCM, 3 = IEEE Float
  view.setUint16(22, numChannels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, Math.round(sampleRate) * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);

  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  if (bitDepth === 32) {
    let off = headerBytes;
    for (let i = 0; i < numFrames; i++) {
      view.setFloat32(off, left[i] ?? 0, true);
      view.setFloat32(off + 4, right[i] ?? 0, true);
      off += 8;
    }
    return buf;
  }

  // Deterministic LCG for TPDF dithering (no Math.random overhead)
  let seed = 0x9e37_79b9;
  const nextRand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed * (1 / 4294967296);
  };

  if (bitDepth === 16) {
    let off = headerBytes;
    const scale = 32767;
    for (let i = 0; i < numFrames; i++) {
      const l = Math.max(-1, Math.min(1, left[i] ?? 0));
      const r = Math.max(-1, Math.min(1, right[i] ?? 0));
      const dL = nextRand() - nextRand();
      const dR = nextRand() - nextRand();
      const sL = Math.max(-32768, Math.min(32767, Math.round(l * scale + dL)));
      const sR = Math.max(-32768, Math.min(32767, Math.round(r * scale + dR)));
      view.setInt16(off, sL, true);
      view.setInt16(off + 2, sR, true);
      off += 4;
    }
    return buf;
  }

  // 24-bit signed little-endian PCM
  const bytes = new Uint8Array(buf);
  let off = headerBytes;
  const scale = 8388607;
  for (let i = 0; i < numFrames; i++) {
    const l = Math.max(-1, Math.min(1, left[i] ?? 0));
    const r = Math.max(-1, Math.min(1, right[i] ?? 0));
    const dL = nextRand() - nextRand();
    const dR = nextRand() - nextRand();
    const sL = Math.max(-8388608, Math.min(8388607, Math.round(l * scale + dL)));
    const sR = Math.max(-8388608, Math.min(8388607, Math.round(r * scale + dR)));
    bytes[off] = sL & 0xff;
    bytes[off + 1] = (sL >> 8) & 0xff;
    bytes[off + 2] = (sL >> 16) & 0xff;
    bytes[off + 3] = sR & 0xff;
    bytes[off + 4] = (sR >> 8) & 0xff;
    bytes[off + 5] = (sR >> 16) & 0xff;
    off += 6;
  }
  return buf;
}
