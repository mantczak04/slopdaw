import {
  BAND_COLORS,
  EQ_CURVE_POINTS,
  evaluateEqCurves,
  type TrackEqState,
} from "../audio/eqMath";
import {
  SPECTRUM_BINS,
  TELEMETRY_SPECTRUM_POST_OFFSET,
  TELEMETRY_SPECTRUM_PRE_OFFSET,
} from "../audio/sab";
import { getSharedGpuDevice } from "./gpu";

export type AnalyzerMode = "both" | "post" | "pre" | "off";

const STORAGE_FLOATS = SPECTRUM_BINS * 2 + EQ_CURVE_POINTS * 2; // 1280 floats (5120 bytes)
const SPEC_MIN_DB = -90.0;
const SPEC_MAX_DB = 6.0;

const WGSL_EQ_SHADER = /* wgsl */ `
struct EqUniforms {
  viewport: vec4<f32>,   // targetW, targetH, rangeDb, gridStepDb
  flags: vec4<f32>,      // showPre, showPost, eqEnabled, hasSelected
  sel_color: vec4<f32>,  // r, g, b, a
  spec_scale: vec4<f32>, // specMinDb, specMaxDb, dpr, _pad
};

@group(0) @binding(0) var<uniform> u: EqUniforms;
@group(0) @binding(1) var<storage, read> data: array<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -3.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(3.0, 1.0),
  );
  return vec4<f32>(pos[vid], 0.0, 1.0);
}

fn db_to_y(db: f32) -> f32 {
  return (0.5 - db / (2.0 * u.viewport.z)) * u.viewport.y;
}

fn spec_db_to_y(db: f32) -> f32 {
  let t = clamp((db - u.spec_scale.x) / max(1.0, u.spec_scale.y - u.spec_scale.x), 0.0, 1.0);
  return (1.0 - t) * u.viewport.y;
}

fn sample_spec(offset: u32, ux: f32) -> f32 {
  let p = clamp(ux, 0.0, 1.0) * 127.0;
  let i0 = u32(floor(p));
  let i1 = min(i0 + 1u, 127u);
  let f = p - f32(i0);
  return mix(data[offset + i0], data[offset + i1], f);
}

fn sample_curve(offset: u32, ux: f32) -> f32 {
  let p = clamp(ux, 0.0, 1.0) * 511.0;
  let i0 = u32(floor(p));
  let i1 = min(i0 + 1u, 511u);
  let f = p - f32(i0);
  return mix(data[offset + i0], data[offset + i1], f);
}

fn curve_dist_css(offset: u32, frag_xy: vec2<f32>, ux: f32, inv_w: f32) -> f32 {
  let dpr = max(1.0, u.spec_scale.z);
  let y_c = db_to_y(sample_curve(offset, ux));
  let y_l = db_to_y(sample_curve(offset, ux - inv_w));
  let y_r = db_to_y(sample_curve(offset, ux + inv_w));
  let slope = (y_r - y_l) * 0.5;
  let dist_px = abs(frag_xy.y - y_c) / sqrt(1.0 + slope * slope);
  return dist_px / dpr;
}

fn spec_dist_css(offset: u32, frag_xy: vec2<f32>, ux: f32, inv_w: f32) -> f32 {
  let dpr = max(1.0, u.spec_scale.z);
  let y_c = spec_db_to_y(sample_spec(offset, ux));
  let y_l = spec_db_to_y(sample_spec(offset, ux - inv_w * 2.0));
  let y_r = spec_db_to_y(sample_spec(offset, ux + inv_w * 2.0));
  let slope = (y_r - y_l) * 0.25;
  let dist_px = abs(frag_xy.y - y_c) / sqrt(1.0 + slope * slope);
  return dist_px / dpr;
}

@fragment
fn fs_main(@builtin(position) frag_pos: vec4<f32>) -> @location(0) vec4<f32> {
  let w = max(1.0, u.viewport.x);
  let h = max(1.0, u.viewport.y);
  let dpr = max(1.0, u.spec_scale.z);
  let inv_w = 1.0 / w;
  let ux = clamp(frag_pos.x * inv_w, 0.0, 1.0);
  let uy = clamp(frag_pos.y / h, 0.0, 1.0);
  let range_db = u.viewport.z;
  let step_db = u.viewport.w;

  // 1. Obsidian studio backdrop with subtle vertical depth
  var col = mix(vec3<f32>(0.036, 0.043, 0.058), vec3<f32>(0.052, 0.062, 0.084), uy);

  // 2. Logarithmic frequency grid (20 Hz .. 20 kHz)
  let log_span = log(1000.0);
  var freqs = array<f32, 14>(
    20.0, 30.0, 40.0, 50.0, 100.0, 200.0, 300.0, 500.0,
    1000.0, 2000.0, 3000.0, 5000.0, 10000.0, 20000.0
  );
  for (var i = 0u; i < 14u; i = i + 1u) {
    let gx = (log(freqs[i] / 20.0) / log_span) * w;
    let dx_css = abs(frag_pos.x - gx) / dpr;
    if (dx_css < 0.75) {
      let is_major = (i == 4u || i == 8u || i == 12u);
      let line_col = select(vec3<f32>(0.11, 0.13, 0.18), vec3<f32>(0.17, 0.21, 0.28), is_major);
      let alpha = (1.0 - smoothstep(0.0, 0.75, dx_css)) * select(0.55, 0.85, is_major);
      col = mix(col, line_col, alpha);
    }
  }

  // 3. Horizontal dB grid + 0 dB centerline
  let db_here = (0.5 - uy) * 2.0 * range_db;
  let nearest_db = round(db_here / step_db) * step_db;
  let dy_css = abs(frag_pos.y - db_to_y(nearest_db)) / dpr;
  if (dy_css < 0.8) {
    let is_zero = abs(nearest_db) < 0.1;
    let line_col = select(vec3<f32>(0.11, 0.13, 0.18), vec3<f32>(0.24, 0.29, 0.38), is_zero);
    let alpha = (1.0 - smoothstep(0.0, 0.8, dy_css)) * select(0.55, 0.9, is_zero);
    col = mix(col, line_col, alpha);
  }

  // 4. Pre-EQ live spectrum
  if (u.flags.x > 0.5) {
    let pre_y = spec_db_to_y(sample_spec(0u, ux));
    if (frag_pos.y > pre_y) {
      let depth = clamp((frag_pos.y - pre_y) / (h * 0.55), 0.0, 1.0);
      let fill_a = mix(0.16, 0.03, depth);
      col = mix(col, vec3<f32>(0.36, 0.45, 0.62), fill_a);
    }
    let d_pre = spec_dist_css(0u, frag_pos.xy, ux, inv_w);
    let edge_pre = (1.0 - smoothstep(0.2, 1.3, d_pre)) * 0.42;
    col = mix(col, vec3<f32>(0.50, 0.60, 0.78), edge_pre);
  }

  // 5. Post-EQ live spectrum
  if (u.flags.y > 0.5) {
    let post_y = spec_db_to_y(sample_spec(128u, ux));
    if (frag_pos.y > post_y) {
      let depth = clamp((frag_pos.y - post_y) / (h * 0.6), 0.0, 1.0);
      let fill_a = mix(0.28, 0.04, depth);
      col = mix(col, vec3<f32>(0.22, 0.72, 0.96), fill_a);
    }
    let d_post = spec_dist_css(128u, frag_pos.xy, ux, inv_w);
    let edge_post = (1.0 - smoothstep(0.25, 1.5, d_post)) * 0.75;
    col = mix(col, vec3<f32>(0.68, 0.91, 1.0), edge_post);
  }

  let zero_y = db_to_y(0.0);

  // 6. Selected / hovered individual band translucent fill & contour
  if (u.flags.w > 0.5) {
    let sel_db = sample_curve(768u, ux);
    let sel_y = db_to_y(sel_db);
    let top_y = min(sel_y, zero_y);
    let bot_y = max(sel_y, zero_y);
    if (frag_pos.y >= top_y && frag_pos.y <= bot_y) {
      let span = max(1.0, bot_y - top_y);
      let proximity = 1.0 - clamp(abs(frag_pos.y - sel_y) / span, 0.0, 1.0);
      let fill_a = mix(0.10, 0.28, proximity) * u.sel_color.a;
      col = mix(col, u.sel_color.rgb, fill_a);
    }
    let d_sel = curve_dist_css(768u, frag_pos.xy, ux, inv_w);
    let edge_sel = (1.0 - smoothstep(0.2, 1.4, d_sel)) * 0.68 * u.sel_color.a;
    col = mix(col, u.sel_color.rgb, edge_sel);
  }

  // 7. Composite Pro-Q 3 golden EQ curve + glow + area fill
  let tot_db = sample_curve(256u, ux);
  let tot_y = db_to_y(tot_db);
  let active = u.flags.z > 0.5;
  let curve_col = select(vec3<f32>(0.44, 0.50, 0.60), vec3<f32>(0.97, 0.77, 0.26), active);
  let core_col = select(vec3<f32>(0.62, 0.68, 0.76), vec3<f32>(1.0, 0.90, 0.56), active);

  let top_tot = min(tot_y, zero_y);
  let bot_tot = max(tot_y, zero_y);
  if (frag_pos.y >= top_tot && frag_pos.y <= bot_tot) {
    let amp_norm = clamp(abs(tot_db) / range_db, 0.0, 1.0);
    let fill_a = select(0.05, mix(0.08, 0.20, amp_norm), active);
    col = mix(col, curve_col, fill_a);
  }

  let d_tot = curve_dist_css(256u, frag_pos.xy, ux, inv_w);
  if (active) {
    let glow = exp(-d_tot * 0.34) * 0.42;
    col = col + curve_col * glow;
  }
  let line_mask = 1.0 - smoothstep(0.65, 1.9, d_tot);
  col = mix(col, core_col, line_mask);

  return vec4<f32>(col, 1.0);
}
`;

function hexToRgbNorm(hex: string): [number, number, number] {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  const num = Number.parseInt(clean, 16);
  if (Number.isNaN(num)) return [0.96, 0.77, 0.26];
  return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
}

export class EqRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly storageData = new Float32Array(STORAGE_FLOATS);
  private readonly uniformData = new Float32Array(16);

  private readonly preSlice: Float32Array;
  private readonly postSlice: Float32Array;
  private readonly totalCurve: Float32Array;
  private readonly selectedCurve: Float32Array;

  private device: GPUDevice | null = null;
  private gpuCtx: GPUCanvasContext | null = null;
  private pipeline: GPURenderPipeline | null = null;
  private uniformBuf: GPUBuffer | null = null;
  private storageBuf: GPUBuffer | null = null;
  private bindGroup: GPUBindGroup | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private destroyed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.preSlice = this.storageData.subarray(0, SPECTRUM_BINS);
    this.postSlice = this.storageData.subarray(SPECTRUM_BINS, SPECTRUM_BINS * 2);
    this.totalCurve = this.storageData.subarray(SPECTRUM_BINS * 2, SPECTRUM_BINS * 2 + EQ_CURVE_POINTS);
    this.selectedCurve = this.storageData.subarray(SPECTRUM_BINS * 2 + EQ_CURVE_POINTS, STORAGE_FLOATS);
  }

  async init(): Promise<void> {
    const device = await getSharedGpuDevice();
    if (this.destroyed) return;

    if (device) {
      try {
        const ctx = this.canvas.getContext("webgpu");
        if (ctx) {
          const format = navigator.gpu.getPreferredCanvasFormat();
          ctx.configure({ device, format, alphaMode: "opaque" });

          const module = device.createShaderModule({ code: WGSL_EQ_SHADER });
          const pipeline = device.createRenderPipeline({
            layout: "auto",
            vertex: { module, entryPoint: "vs_main" },
            fragment: {
              module,
              entryPoint: "fs_main",
              targets: [{ format }],
            },
            primitive: { topology: "triangle-list" },
          });

          const uniformBuf = device.createBuffer({
            size: this.uniformData.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          });
          const storageBuf = device.createBuffer({
            size: this.storageData.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: uniformBuf } },
              { binding: 1, resource: { buffer: storageBuf } },
            ],
          });

          if (this.destroyed) {
            uniformBuf.destroy();
            storageBuf.destroy();
            ctx.unconfigure();
            return;
          }

          this.device = device;
          this.gpuCtx = ctx;
          this.pipeline = pipeline;
          this.uniformBuf = uniformBuf;
          this.storageBuf = storageBuf;
          this.bindGroup = bindGroup;
          return;
        }
      } catch {
        // Fallback to Canvas2D below.
      }
    }

    this.ctx2d = this.canvas.getContext("2d");
  }

  destroy(): void {
    this.destroyed = true;
    this.uniformBuf?.destroy();
    this.storageBuf?.destroy();
    this.gpuCtx?.unconfigure();
    this.uniformBuf = null;
    this.storageBuf = null;
    this.bindGroup = null;
    this.pipeline = null;
    this.gpuCtx = null;
    this.device = null;
  }

  render(
    telemetry: Float32Array,
    eq: TrackEqState,
    sampleRate: number,
    selectedBandIdx: number | null,
    hoveredBandIdx: number | null,
    rangeDb: number,
    analyzerMode: AnalyzerMode,
  ): void {
    if (this.destroyed) return;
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

    // Copy pre/post spectrum slices directly out of SharedArrayBuffer telemetry (zero alloc)
    for (let i = 0; i < SPECTRUM_BINS; i++) {
      this.preSlice[i] = telemetry[TELEMETRY_SPECTRUM_PRE_OFFSET + i] ?? -96;
      this.postSlice[i] = telemetry[TELEMETRY_SPECTRUM_POST_OFFSET + i] ?? -96;
    }

    const activeInspectIdx = hoveredBandIdx ?? selectedBandIdx;
    const inspectedBand = activeInspectIdx !== null ? eq.bands[activeInspectIdx] : undefined;
    const hasSelected = inspectedBand !== undefined && inspectedBand.enabled;

    evaluateEqCurves(eq, sampleRate, hasSelected ? inspectedBand.index : null, this.totalCurve, this.selectedCurve);

    const showPre = analyzerMode === "both" || analyzerMode === "pre" ? 1 : 0;
    const showPost = analyzerMode === "both" || analyzerMode === "post" ? 1 : 0;
    const gridStepDb = rangeDb <= 12 ? 3 : 6;
    const [sr, sg, sb] = hasSelected ? hexToRgbNorm(BAND_COLORS[inspectedBand.index % BAND_COLORS.length]!) : [1, 1, 1];
    const selAlpha = hasSelected && inspectedBand.bypassed ? 0.35 : 1.0;

    if (this.device && this.gpuCtx && this.pipeline && this.uniformBuf && this.storageBuf && this.bindGroup) {
      this.uniformData[0] = targetW;
      this.uniformData[1] = targetH;
      this.uniformData[2] = rangeDb;
      this.uniformData[3] = gridStepDb;
      this.uniformData[4] = showPre;
      this.uniformData[5] = showPost;
      this.uniformData[6] = eq.enabled ? 1 : 0;
      this.uniformData[7] = hasSelected ? 1 : 0;
      this.uniformData[8] = sr;
      this.uniformData[9] = sg;
      this.uniformData[10] = sb;
      this.uniformData[11] = selAlpha;
      this.uniformData[12] = SPEC_MIN_DB;
      this.uniformData[13] = SPEC_MAX_DB;
      this.uniformData[14] = dpr;
      this.uniformData[15] = 0;

      this.device.queue.writeBuffer(this.uniformBuf, 0, this.uniformData);
      this.device.queue.writeBuffer(this.storageBuf, 0, this.storageData);

      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: this.gpuCtx.getCurrentTexture().createView(),
            clearValue: { r: 0.04, g: 0.047, b: 0.065, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, this.bindGroup);
      pass.draw(3, 1, 0, 0);
      pass.end();
      this.device.queue.submit([encoder.finish()]);
      return;
    }

    this.renderCanvas2D(cssW, cssH, dpr, rangeDb, gridStepDb, showPre > 0, showPost > 0, eq.enabled, hasSelected, [sr, sg, sb]);
  }

  private renderCanvas2D(
    cssW: number,
    cssH: number,
    dpr: number,
    rangeDb: number,
    gridStepDb: number,
    showPre: boolean,
    showPost: boolean,
    eqEnabled: boolean,
    hasSelected: boolean,
    selRgb: [number, number, number],
  ): void {
    const ctx = this.ctx2d;
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#0a0c12";
    ctx.fillRect(0, 0, cssW, cssH);

    const freqs = [20, 30, 40, 50, 100, 200, 300, 500, 1000, 2000, 3000, 5000, 10000, 20000];
    const logSpan = Math.log(1000);
    for (const f of freqs) {
      const x = (Math.log(f / 20) / logSpan) * cssW;
      ctx.strokeStyle = f === 100 || f === 1000 || f === 10000 ? "#242c3d" : "#161b26";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cssH);
      ctx.stroke();
    }

    const dbToY = (db: number) => (0.5 - db / (2 * rangeDb)) * cssH;
    const specToY = (db: number) => {
      const t = Math.max(0, Math.min(1, (db - SPEC_MIN_DB) / (SPEC_MAX_DB - SPEC_MIN_DB)));
      return (1 - t) * cssH;
    };

    for (let db = -rangeDb; db <= rangeDb; db += gridStepDb) {
      const y = dbToY(db);
      ctx.strokeStyle = db === 0 ? "#2f394e" : "#161b26";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(cssW, y);
      ctx.stroke();
    }

    const drawSpec = (bins: Float32Array, fill: string, stroke: string) => {
      ctx.beginPath();
      ctx.moveTo(0, cssH);
      for (let i = 0; i < SPECTRUM_BINS; i++) {
        const x = (i / (SPECTRUM_BINS - 1)) * cssW;
        ctx.lineTo(x, specToY(bins[i]!));
      }
      ctx.lineTo(cssW, cssH);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < SPECTRUM_BINS; i++) {
        const x = (i / (SPECTRUM_BINS - 1)) * cssW;
        const y = specToY(bins[i]!);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    };

    if (showPre) drawSpec(this.preSlice, "rgba(92,115,158,0.14)", "rgba(130,155,200,0.45)");
    if (showPost) drawSpec(this.postSlice, "rgba(56,189,248,0.22)", "rgba(170,232,255,0.75)");

    const zeroY = dbToY(0);
    if (hasSelected) {
      const r = Math.round(selRgb[0] * 255);
      const g = Math.round(selRgb[1] * 255);
      const b = Math.round(selRgb[2] * 255);
      ctx.beginPath();
      ctx.moveTo(0, zeroY);
      for (let i = 0; i < EQ_CURVE_POINTS; i++) {
        ctx.lineTo((i / (EQ_CURVE_POINTS - 1)) * cssW, dbToY(this.selectedCurve[i]!));
      }
      ctx.lineTo(cssW, zeroY);
      ctx.closePath();
      ctx.fillStyle = `rgba(${r},${g},${b},0.18)`;
      ctx.fill();
    }

    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    for (let i = 0; i < EQ_CURVE_POINTS; i++) {
      ctx.lineTo((i / (EQ_CURVE_POINTS - 1)) * cssW, dbToY(this.totalCurve[i]!));
    }
    ctx.lineTo(cssW, zeroY);
    ctx.closePath();
    ctx.fillStyle = eqEnabled ? "rgba(245,197,66,0.14)" : "rgba(100,116,139,0.08)";
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < EQ_CURVE_POINTS; i++) {
      const x = (i / (EQ_CURVE_POINTS - 1)) * cssW;
      const y = dbToY(this.totalCurve[i]!);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = eqEnabled ? "#f5c542" : "#748296";
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}
