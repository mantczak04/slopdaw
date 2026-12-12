import { selectPeakLevel, type PeakPyramid } from "../audio/peaks";
import type { TrackState } from "../state/project";
import { getSharedGpuDevice } from "./gpu";

export const TRACK_HEIGHT_PX = 72;

export interface LiveRecordingPreview {
  readonly trackId: number;
  readonly startSample: number;
  readonly lengthSamples: number;
  readonly blockSize: number;
  readonly peaks: Float32Array;
  readonly bucketCount: number;
}

export interface TimelineView {
  scrollSamples: number;
  samplesPerPixel: number;
  sampleRate: number;
  bpm: number;
  playheadSample: number;
  loopEnabled: boolean;
  loopStartSample: number;
  loopEndSample: number;
  selectedClipId: number | null;
}

const WGSL_QUAD_SHADER = /* wgsl */ `
struct Viewport {
  width: f32,
  height: f32,
  _pad0: f32,
  _pad1: f32,
};

struct Quad {
  pos_size: vec4<f32>, // x, y, w, h in CSS pixels
  color: vec4<f32>,    // r, g, b, a
};

@group(0) @binding(0) var<uniform> vp: Viewport;
@group(0) @binding(1) var<storage, read> quads: array<Quad>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 1.0),
  );
  let q = quads[iid];
  let p = q.pos_size.xy + corners[vid] * q.pos_size.zw;
  let ndc_x = (p.x / vp.width) * 2.0 - 1.0;
  let ndc_y = 1.0 - (p.y / vp.height) * 2.0;

  var out: VsOut;
  out.pos = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
  out.color = q.color;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return in.color;
}
`;

const MAX_QUADS = 131_072;
const FLOATS_PER_QUAD = 8;

function hexToRgba(hex: string, alpha: number): [number, number, number, number] {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  const num = Number.parseInt(clean, 16);
  if (Number.isNaN(num)) return [0.3, 0.7, 0.9, alpha];
  return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255, alpha];
}

export class TimelineRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly quadData = new Float32Array(MAX_QUADS * FLOATS_PER_QUAD);
  private quadCount = 0;

  // WebGPU resources
  private device: GPUDevice | null = null;
  private gpuCtx: GPUCanvasContext | null = null;
  private pipeline: GPURenderPipeline | null = null;
  private uniformBuf: GPUBuffer | null = null;
  private storageBuf: GPUBuffer | null = null;
  private bindGroup: GPUBindGroup | null = null;
  private readonly vpUniform = new Float32Array(4);

  // Fallback Canvas2D context if WebGPU is unavailable on the host
  private ctx2d: CanvasRenderingContext2D | null = null;

  backend: "WebGPU" | "Canvas2D" = "WebGPU";

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  async init(): Promise<"WebGPU" | "Canvas2D"> {
    const device = await getSharedGpuDevice();
    if (device) {
      try {
        const ctx = this.canvas.getContext("webgpu");
        if (ctx) {
          const format = navigator.gpu.getPreferredCanvasFormat();
          ctx.configure({ device, format, alphaMode: "opaque" });

          const module = device.createShaderModule({ code: WGSL_QUAD_SHADER });
          const pipeline = device.createRenderPipeline({
            layout: "auto",
            vertex: { module, entryPoint: "vs_main" },
            fragment: {
              module,
              entryPoint: "fs_main",
              targets: [
                {
                  format,
                  blend: {
                    color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
                    alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                  },
                },
              ],
            },
            primitive: { topology: "triangle-list" },
          });

          const uniformBuf = device.createBuffer({
            size: 16,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          const storageBuf = device.createBuffer({
            size: this.quadData.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: uniformBuf } },
              { binding: 1, resource: { buffer: storageBuf } },
            ],
          });

          this.device = device;
          this.gpuCtx = ctx;
          this.pipeline = pipeline;
          this.uniformBuf = uniformBuf;
          this.storageBuf = storageBuf;
          this.bindGroup = bindGroup;
          this.backend = "WebGPU";
          return "WebGPU";
        }
      } catch {
        // Fall through to Canvas2D fallback.
      }
    }

    this.ctx2d = this.canvas.getContext("2d");
    this.backend = "Canvas2D";
    return "Canvas2D";
  }

  private pushQuad(x: number, y: number, w: number, h: number, r: number, g: number, b: number, a: number): void {
    if (this.quadCount >= MAX_QUADS || w <= 0 || h <= 0) return;
    const o = this.quadCount * FLOATS_PER_QUAD;
    this.quadData[o] = x;
    this.quadData[o + 1] = y;
    this.quadData[o + 2] = w;
    this.quadData[o + 3] = h;
    this.quadData[o + 4] = r;
    this.quadData[o + 5] = g;
    this.quadData[o + 6] = b;
    this.quadData[o + 7] = a;
    this.quadCount++;
  }

  private pushWaveformBars(
    visX0: number,
    visX1: number,
    clipY: number,
    clipH: number,
    startSample: number,
    offsetSample: number,
    lengthSamples: number,
    data: Float32Array,
    rms: Float32Array | undefined,
    blockSize: number,
    bucketCount: number,
    view: TimelineView,
    r: number,
    g: number,
    b: number,
    a: number,
    gainLinear = 1.0,
    fadeInSamples = 0,
    fadeOutSamples = 0,
  ): void {
    if (bucketCount <= 0) return;
    const waveTop = clipY + 17;
    const waveH = Math.max(8, clipH - 20);
    const midY = waveTop + waveH * 0.5;
    const halfH = waveH * 0.46;
    const visGain = Math.max(0.05, Math.min(2.5, gainLinear));
    const fi = Math.min(fadeInSamples, lengthSamples);
    const fo = Math.min(fadeOutSamples, Math.max(0, lengthSamples - fi));
    const foStart = lengthSamples - fo;

    const pxStart = Math.floor(visX0);
    const pxEnd = Math.ceil(visX1);
    for (let px = pxStart; px < pxEnd; px++) {
      const sampleAtPx = view.scrollSamples + px * view.samplesPerPixel;
      const sampleInClip = sampleAtPx - startSample;
      if (sampleInClip < 0 || sampleInClip >= lengthSamples) continue;
      const assetSample = sampleInClip + offsetSample;

      let env = visGain;
      if (fi > 0 && sampleInClip < fi) {
        env *= Math.sin(((sampleInClip + 0.5) / fi) * (Math.PI * 0.5));
      } else if (fo > 0 && sampleInClip >= foStart) {
        const rem = lengthSamples - sampleInClip;
        env *= Math.sin((Math.max(0, rem - 0.5) / fo) * (Math.PI * 0.5));
      }

      const b0 = Math.floor(assetSample / blockSize);
      const b1 = Math.max(b0 + 1, Math.ceil((assetSample + view.samplesPerPixel) / blockSize));
      let minV = 0;
      let maxV = 0;
      let maxRms = 0;
      const clampedB0 = Math.max(0, Math.min(bucketCount - 1, b0));
      const clampedB1 = Math.max(clampedB0 + 1, Math.min(bucketCount, b1));
      for (let idx = clampedB0; idx < clampedB1; idx++) {
        const lo = data[idx * 2] ?? 0;
        const hi = data[idx * 2 + 1] ?? 0;
        if (lo < minV) minV = lo;
        if (hi > maxV) maxV = hi;
        if (rms) {
          const rv = rms[idx] ?? 0;
          if (rv > maxRms) maxRms = rv;
        }
      }
      const scaledMax = Math.max(-1, Math.min(1, maxV * env));
      const scaledMin = Math.max(-1, Math.min(1, minV * env));
      const peakTopY = midY - scaledMax * halfH;
      const peakBotY = midY - scaledMin * halfH;
      const peakH = Math.max(1.2, peakBotY - peakTopY);
      this.pushQuad(px, peakTopY, 1, peakH, r, g, b, a * 0.42);

      const rmsAmp = Math.min(1, (rms ? maxRms : Math.max(Math.abs(minV), Math.abs(maxV)) * 0.56) * env);
      const rmsHalfPx = Math.max(0.6, rmsAmp * halfH);
      this.pushQuad(px, midY - rmsHalfPx, 1, rmsHalfPx * 2, r, g, b, a * 0.96);
    }
  }

  render(
    view: TimelineView,
    tracks: readonly TrackState[],
    getPeaks: (assetId: number) => PeakPyramid | undefined,
    liveRec?: LiveRecordingPreview | null,
  ): void {
    const dpr = window.devicePixelRatio || 1;
    const cssW = this.canvas.clientWidth;
    const cssH = this.canvas.clientHeight;
    if (cssW <= 0 || cssH <= 0) return;

    const targetW = Math.floor(cssW * dpr);
    const targetH = Math.floor(cssH * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    this.quadCount = 0;

    // 1. Track lane alternating Warm Obsidian backgrounds + armed tint + dividers
    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i]!;
      const y = i * TRACK_HEIGHT_PX;
      if (y > cssH) break;
      const shade = i % 2 === 0 ? 0.048 : 0.06;
      this.pushQuad(0, y, cssW, TRACK_HEIGHT_PX, shade, shade, shade + 0.008, 1.0);
      if (track.armed) {
        this.pushQuad(0, y, cssW, TRACK_HEIGHT_PX, 0.93, 0.27, 0.27, 0.045);
      }
      this.pushQuad(0, y + TRACK_HEIGHT_PX - 1, cssW, 1, 1.0, 1.0, 1.0, 0.06);
    }

    // 2. Beat & bar grid lines
    const samplesPerBeat = (view.sampleRate * 60) / view.bpm;
    const firstBeat = Math.floor(view.scrollSamples / samplesPerBeat);
    const visibleSamples = cssW * view.samplesPerPixel;
    const lastBeat = Math.ceil((view.scrollSamples + visibleSamples) / samplesPerBeat);
    const beatPx = samplesPerBeat / view.samplesPerPixel;
    const beatStep = beatPx < 10 ? 4 : 1;

    for (let b = Math.max(0, firstBeat); b <= lastBeat; b++) {
      if (b % beatStep !== 0) continue;
      const x = (b * samplesPerBeat - view.scrollSamples) / view.samplesPerPixel;
      if (x < -1 || x > cssW + 1) continue;
      const isBar = b % 4 === 0;
      if (isBar) {
        this.pushQuad(x, 0, 1, cssH, 1.0, 1.0, 1.0, 0.085);
      } else {
        this.pushQuad(x, 0, 1, cssH, 1.0, 1.0, 1.0, 0.03);
      }
    }

    // 3. Loop region highlight (Warm Studio Amber)
    if (view.loopEnabled && view.loopEndSample > view.loopStartSample) {
      const lx0 = (view.loopStartSample - view.scrollSamples) / view.samplesPerPixel;
      const lx1 = (view.loopEndSample - view.scrollSamples) / view.samplesPerPixel;
      const cx0 = Math.max(0, lx0);
      const cx1 = Math.min(cssW, lx1);
      if (cx1 > cx0) {
        this.pushQuad(cx0, 0, cx1 - cx0, cssH, 0.96, 0.62, 0.04, 0.055);
        this.pushQuad(cx0, 0, cx1 - cx0, 2, 0.96, 0.62, 0.04, 0.85);
      }
    }

    // 4. Clips & dual-layer Peak + RMS waveforms
    for (let tIdx = 0; tIdx < tracks.length; tIdx++) {
      const track = tracks[tIdx]!;
      const laneY = tIdx * TRACK_HEIGHT_PX;
      if (laneY > cssH) break;
      const [cr, cg, cb] = hexToRgba(track.color, 1.0);

      for (const clip of track.clips) {
        const x0 = (clip.startSample - view.scrollSamples) / view.samplesPerPixel;
        const x1 = (clip.startSample + clip.lengthSamples - view.scrollSamples) / view.samplesPerPixel;
        if (x1 < 0 || x0 > cssW) continue;

        const visX0 = Math.max(0, x0);
        const visX1 = Math.min(cssW, x1);
        const visW = visX1 - visX0;
        const clipY = laneY + 3;
        const clipH = TRACK_HEIGHT_PX - 7;
        const isSelected = view.selectedClipId === clip.id;

        // Clip body + 15px colored header strip + 2px top accent bar
        if (isSelected) {
          this.pushQuad(
            visX0,
            clipY,
            visW,
            clipH,
            Math.min(1, cr * 0.22 + 0.06),
            Math.min(1, cg * 0.22 + 0.06),
            Math.min(1, cb * 0.22 + 0.06),
            0.96,
          );
          this.pushQuad(visX0, clipY, visW, 15, cr, cg, cb, 0.36);
          this.pushQuad(visX0, clipY, visW, 2, cr * 0.6 + 0.4, cg * 0.6 + 0.4, cb * 0.6 + 0.4, 1.0);
        } else {
          this.pushQuad(visX0, clipY, visW, clipH, cr * 0.14 + 0.04, cg * 0.14 + 0.04, cb * 0.14 + 0.048, 0.92);
          this.pushQuad(visX0, clipY, visW, 15, cr, cg, cb, 0.22);
          this.pushQuad(visX0, clipY, visW, 2, cr, cg, cb, 0.95);
        }

        // Waveform bars (2 quads per pixel: outer peak + inner RMS core)
        const waveR = isSelected ? cr * 0.72 + 0.28 : cr;
        const waveG = isSelected ? cg * 0.72 + 0.28 : cg;
        const waveB = isSelected ? cb * 0.72 + 0.28 : cb;
        const waveA = isSelected ? (track.muted ? 0.44 : 1.0) : track.muted ? 0.32 : 0.92;
        const peaks = getPeaks(clip.assetId);
        const clipGainLin = clip.gainDb === 0 ? 1.0 : Math.pow(10, clip.gainDb / 20);
        if (peaks) {
          const level = selectPeakLevel(peaks, view.samplesPerPixel);
          this.pushWaveformBars(
            visX0,
            visX1,
            clipY,
            clipH,
            clip.startSample,
            clip.offsetSample,
            clip.lengthSamples,
            level.data,
            level.rms,
            level.blockSize,
            level.data.length >>> 1,
            view,
            waveR,
            waveG,
            waveB,
            waveA,
            clipGainLin,
            clip.fadeInSamples,
            clip.fadeOutSamples,
          );
        }

        // Fade-in / fade-out curved shading and top-corner drag handles
        const fadeTop = clipY + 15;
        const fadeH = Math.max(4, clipH - 15);
        const fiPx = clip.fadeInSamples / view.samplesPerPixel;
        if (fiPx >= 1.5) {
          const fx0 = Math.max(visX0, x0);
          const fx1 = Math.min(visX1, x0 + fiPx);
          const step = Math.max(1, Math.floor((fx1 - fx0) / 48));
          for (let px = fx0; px < fx1; px += step) {
            const w = Math.min(step, fx1 - px);
            const t = Math.max(0, Math.min(1, (px + w * 0.5 - x0) / fiPx));
            const env = Math.sin(t * Math.PI * 0.5);
            const curveY = fadeTop + (1 - env) * fadeH;
            this.pushQuad(px, fadeTop, w, Math.max(0, curveY - fadeTop), 0.02, 0.02, 0.03, 0.48);
            this.pushQuad(px, curveY - 0.75, w, 1.5, 0.98, 0.85, 0.45, 0.9);
          }
        }
        const foPx = clip.fadeOutSamples / view.samplesPerPixel;
        if (foPx >= 1.5) {
          const fx0 = Math.max(visX0, x1 - foPx);
          const fx1 = Math.min(visX1, x1);
          const step = Math.max(1, Math.floor((fx1 - fx0) / 48));
          for (let px = fx0; px < fx1; px += step) {
            const w = Math.min(step, fx1 - px);
            const t = Math.max(0, Math.min(1, (x1 - (px + w * 0.5)) / foPx));
            const env = Math.sin(t * Math.PI * 0.5);
            const curveY = fadeTop + (1 - env) * fadeH;
            this.pushQuad(px, fadeTop, w, Math.max(0, curveY - fadeTop), 0.02, 0.02, 0.03, 0.48);
            this.pushQuad(px, curveY - 0.75, w, 1.5, 0.98, 0.85, 0.45, 0.9);
          }
        }
        if ((isSelected || fiPx >= 2) && x1 - x0 >= 22) {
          const hx = x0 + fiPx;
          if (hx >= 0 && hx <= cssW) {
            this.pushQuad(hx - 3, clipY + 3, 6, 6, 0.98, 0.82, 0.35, isSelected ? 0.96 : 0.65);
          }
        }
        if ((isSelected || foPx >= 2) && x1 - x0 >= 22) {
          const hx = x1 - foPx;
          if (hx >= 0 && hx <= cssW) {
            this.pushQuad(hx - 3, clipY + 3, 6, 6, 0.98, 0.82, 0.35, isSelected ? 0.96 : 0.65);
          }
        }

        // Clip borders drawn on top of waveform bars
        if (isSelected) {
          const bw = 2;
          this.pushQuad(visX0, clipY, visW, bw, 0.96, 0.62, 0.04, 0.96);
          this.pushQuad(visX0, clipY + clipH - bw, visW, bw, 0.96, 0.62, 0.04, 0.96);
          if (x0 >= -1) {
            this.pushQuad(Math.max(0, x0), clipY, bw, clipH, 0.96, 0.62, 0.04, 0.96);
          }
          if (x1 <= cssW + 1) {
            this.pushQuad(Math.min(cssW, x1) - bw, clipY, bw, clipH, 0.96, 0.62, 0.04, 0.96);
          }
        } else {
          this.pushQuad(visX0, clipY + clipH - 1, visW, 1, cr, cg, cb, 0.35);
          if (x0 >= -1) {
            this.pushQuad(Math.max(0, x0), clipY, 1, clipH, cr, cg, cb, 0.45);
          }
          if (x1 <= cssW + 1) {
            this.pushQuad(Math.min(cssW, x1) - 1, clipY, 1, clipH, cr, cg, cb, 0.45);
          }
        }
      }
      if (liveRec && liveRec.trackId === track.id && liveRec.lengthSamples > 0) {
        const rx0 = (liveRec.startSample - view.scrollSamples) / view.samplesPerPixel;
        const rx1 = (liveRec.startSample + liveRec.lengthSamples - view.scrollSamples) / view.samplesPerPixel;
        if (rx1 >= 0 && rx0 <= cssW) {
          const visX0 = Math.max(0, rx0);
          const visX1 = Math.min(cssW, rx1);
          const visW = visX1 - visX0;
          const clipY = laneY + 3;
          const clipH = TRACK_HEIGHT_PX - 7;

          this.pushQuad(visX0, clipY, visW, clipH, 0.24, 0.07, 0.09, 0.9);
          this.pushQuad(visX0, clipY, visW, 15, 0.94, 0.27, 0.27, 0.28);
          this.pushQuad(visX0, clipY, visW, 2, 0.94, 0.27, 0.27, 0.98);
          this.pushWaveformBars(
            visX0,
            visX1,
            clipY,
            clipH,
            liveRec.startSample,
            0,
            liveRec.lengthSamples,
            liveRec.peaks,
            undefined,
            liveRec.blockSize,
            liveRec.bucketCount,
            view,
            0.96,
            0.42,
            0.46,
            0.95,
          );
          this.pushQuad(visX0, clipY + clipH - 1, visW, 1, 0.94, 0.27, 0.27, 0.75);
          if (rx0 >= -1) this.pushQuad(Math.max(0, rx0), clipY, 1, clipH, 0.94, 0.27, 0.27, 0.85);
          if (rx1 <= cssW + 1) this.pushQuad(Math.min(cssW, rx1) - 1, clipY, 1, clipH, 0.94, 0.27, 0.27, 0.85);
        }
      }
    }

    // 5. Playhead cursor (crimson 2px; triangle cap lives in ruler)
    const playX = (view.playheadSample - view.scrollSamples) / view.samplesPerPixel;
    if (playX >= -2 && playX <= cssW + 2) {
      this.pushQuad(playX - 1, 0, 2, cssH, 0.94, 0.27, 0.27, 0.96);
    }

    if (this.device && this.gpuCtx && this.pipeline && this.uniformBuf && this.storageBuf && this.bindGroup) {
      this.vpUniform[0] = cssW;
      this.vpUniform[1] = cssH;
      this.device.queue.writeBuffer(this.uniformBuf, 0, this.vpUniform);
      if (this.quadCount > 0) {
        this.device.queue.writeBuffer(
          this.storageBuf,
          0,
          this.quadData.buffer,
          0,
          this.quadCount * FLOATS_PER_QUAD * 4,
        );
      }

      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: this.gpuCtx.getCurrentTexture().createView(),
            clearValue: { r: 0.039, g: 0.039, b: 0.047, a: 1.0 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      if (this.quadCount > 0) {
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, this.bindGroup);
        pass.draw(6, this.quadCount, 0, 0);
      }
      pass.end();
      this.device.queue.submit([encoder.finish()]);
      return;
    }

    // Fallback Canvas2D path
    const ctx2d = this.ctx2d;
    if (ctx2d) {
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx2d.fillStyle = "#0a0a0c";
      ctx2d.fillRect(0, 0, cssW, cssH);
      for (let i = 0; i < this.quadCount; i++) {
        const o = i * FLOATS_PER_QUAD;
        const r = Math.round((this.quadData[o + 4] ?? 0) * 255);
        const g = Math.round((this.quadData[o + 5] ?? 0) * 255);
        const b = Math.round((this.quadData[o + 6] ?? 0) * 255);
        const a = this.quadData[o + 7] ?? 1;
        ctx2d.fillStyle = `rgba(${r},${g},${b},${a})`;
        ctx2d.fillRect(this.quadData[o]!, this.quadData[o + 1]!, this.quadData[o + 2]!, this.quadData[o + 3]!);
      }
    }
  }
}
