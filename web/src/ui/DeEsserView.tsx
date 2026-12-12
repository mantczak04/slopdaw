import { onCleanup, onMount } from "solid-js";
import { DeEsserBandMode, DeEsserMode, type TrackDeEsserState } from "../audio/deesserPresets";
import {
  readTelemetryDeEsserGr,
  readTelemetryDeEsserInDb,
  readTelemetryDeEsserScDb,
  readTelemetryDeEsserSib,
} from "../audio/sab";
import type { ProjectController } from "../state/project";
import { Knob } from "./Knob";

export interface DeEsserViewProps {
  project: ProjectController;
  targetId: number;
  deesser: TrackDeEsserState;
  onRegisterRenderTick: (tick: (() => void) | null) => void;
}

const HISTORY_LEN = 260;
const FREQ_MIN_LOG = Math.log10(2000);
const FREQ_MAX_LOG = Math.log10(18000);

function freqToNorm(hz: number): number {
  const clamped = Math.max(2000, Math.min(18000, hz));
  return (Math.log10(clamped) - FREQ_MIN_LOG) / (FREQ_MAX_LOG - FREQ_MIN_LOG);
}

function normToFreq(norm: number): number {
  const t = Math.max(0, Math.min(1, norm));
  return Math.round(10 ** (FREQ_MIN_LOG + t * (FREQ_MAX_LOG - FREQ_MIN_LOG)));
}

function formatHz(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`;
}

export function DeEsserView(props: DeEsserViewProps) {
  let canvasEl: HTMLCanvasElement | undefined;
  let grBarEl: HTMLDivElement | undefined;
  let grValEl: HTMLSpanElement | undefined;
  let bandTrackEl: HTMLDivElement | undefined;

  // Ring buffers for lock-free 60-120 FPS Pro-DS scrolling history
  const inHist = new Float32Array(HISTORY_LEN).fill(-60);
  const scHist = new Float32Array(HISTORY_LEN).fill(-60);
  const grHist = new Float32Array(HISTORY_LEN).fill(0);
  const sibHist = new Float32Array(HISTORY_LEN).fill(0);
  let head = 0;

  onMount(() => {
    const tick = () => {
      const tel = props.project.audio.telemetry;
      const inDb = readTelemetryDeEsserInDb(tel, props.targetId);
      const scDb = readTelemetryDeEsserScDb(tel, props.targetId);
      const grDb = readTelemetryDeEsserGr(tel, props.targetId);
      const sib = readTelemetryDeEsserSib(tel, props.targetId);

      inHist[head] = inDb;
      scHist[head] = scDb;
      grHist[head] = grDb;
      sibHist[head] = sib;
      head = (head + 1) % HISTORY_LEN;

      if (grBarEl) {
        const norm = Math.max(0, Math.min(1, grDb / 24));
        grBarEl.style.transform = `scaleY(${norm.toFixed(3)})`;
      }
      if (grValEl) {
        grValEl.textContent = grDb > 0.05 ? `-${grDb.toFixed(1)} dB` : "0.0 dB";
      }

      if (!canvasEl) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvasEl.clientWidth;
      const cssH = canvasEl.clientHeight;
      if (cssW <= 0 || cssH <= 0) return;
      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);
      if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
        canvasEl.width = targetW;
        canvasEl.height = targetH;
      }
      const ctx = canvasEl.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);

      // Background
      const bg = ctx.createLinearGradient(0, 0, 0, cssH);
      bg.addColorStop(0, "#0b1017");
      bg.addColorStop(1, "#0f1620");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, cssW, cssH);

      const dbToY = (db: number) => {
        const clamped = Math.max(-60, Math.min(0, db));
        return ((0 - clamped) / 60) * (cssH - 12) + 6;
      };

      // Subtle dB grid lines
      ctx.strokeStyle = "rgba(148, 163, 184, 0.11)";
      ctx.lineWidth = 1;
      ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillStyle = "rgba(148, 163, 184, 0.45)";
      for (const db of [-12, -24, -36, -48]) {
        const y = Math.round(dbToY(db)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(cssW, y);
        ctx.stroke();
        ctx.fillText(`${db}`, 6, y - 3);
      }

      const stepX = cssW / (HISTORY_LEN - 1);

      // 1. Scrolling input waveform silhouette (translucent cool slate)
      ctx.beginPath();
      ctx.moveTo(0, cssH);
      for (let i = 0; i < HISTORY_LEN; i++) {
        const idx = (head + i) % HISTORY_LEN;
        const x = i * stepX;
        const y = dbToY(inHist[idx]!);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(cssW, cssH);
      ctx.closePath();
      ctx.fillStyle = "rgba(148, 163, 184, 0.20)";
      ctx.fill();

      // Input top stroke
      ctx.beginPath();
      for (let i = 0; i < HISTORY_LEN; i++) {
        const idx = (head + i) % HISTORY_LEN;
        const x = i * stepX;
        const y = dbToY(inHist[idx]!);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = "rgba(203, 213, 225, 0.42)";
      ctx.lineWidth = 1.1;
      ctx.stroke();

      // 2. Signature FabFilter Pro-DS bright green sibilance detection highlights
      for (let i = 0; i < HISTORY_LEN; i++) {
        const idx = (head + i) % HISTORY_LEN;
        const act = sibHist[idx]!;
        if (act <= 0.04) continue;
        const x = i * stepX;
        const yTop = dbToY(Math.max(inHist[idx]!, scHist[idx]!));
        const alpha = Math.min(0.82, 0.18 + act * 0.64);
        ctx.fillStyle = `rgba(52, 211, 153, ${alpha.toFixed(3)})`;
        ctx.fillRect(x, yTop, Math.ceil(stepX + 0.5), cssH - yTop);
      }

      // 3. Threshold dashed line
      const threshY = Math.round(dbToY(props.deesser.thresholdDb)) + 0.5;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = "rgba(52, 211, 153, 0.65)";
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(0, threshY);
      ctx.lineTo(cssW, threshY);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "rgba(52, 211, 153, 0.9)";
      ctx.fillText(`THR ${props.deesser.thresholdDb.toFixed(1)} dB`, cssW - 90, Math.max(13, threshY - 4));

      // 4. Red Gain Reduction trace drawn from top (0 dB) downward
      const grScale = (cssH - 12) / 24;
      ctx.beginPath();
      ctx.moveTo(0, 6);
      for (let i = 0; i < HISTORY_LEN; i++) {
        const idx = (head + i) % HISTORY_LEN;
        const x = i * stepX;
        const y = 6 + Math.min(24, grHist[idx]!) * grScale;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(cssW, 6);
      ctx.closePath();
      ctx.fillStyle = "rgba(239, 68, 68, 0.24)";
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < HISTORY_LEN; i++) {
        const idx = (head + i) % HISTORY_LEN;
        const x = i * stepX;
        const y = 6 + Math.min(24, grHist[idx]!) * grScale;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = "#f87171";
      ctx.lineWidth = 1.8;
      ctx.stroke();

      ctx.restore();
    };

    props.onRegisterRenderTick(tick);
    onCleanup(() => props.onRegisterRenderTick(null));
  });

  const disabled = () => !props.deesser.enabled;

  // Drag threshold directly on the Pro-DS display canvas
  const handleCanvasMouseDown = (e: MouseEvent) => {
    if (disabled() || e.button !== 0 || !canvasEl) return;
    e.preventDefault();
    const rect = canvasEl.getBoundingClientRect();
    const updateFromY = (clientY: number) => {
      const rel = (clientY - rect.top - 6) / Math.max(1, rect.height - 12);
      const db = Math.max(-48, Math.min(0, -rel * 60));
      props.project.setDeEsserParams(props.targetId, { thresholdDb: db });
    };
    updateFromY(e.clientY);
    const onMove = (ev: MouseEvent) => updateFromY(ev.clientY);
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // Interactive Sidechain Frequency Band drag (left edge, right edge, or slide band)
  const startBandDrag = (kind: "min" | "max" | "move", e: MouseEvent) => {
    if (disabled() || e.button !== 0 || !bandTrackEl) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = bandTrackEl.getBoundingClientRect();
    const startX = e.clientX;
    const origMinNorm = freqToNorm(props.deesser.minFreqHz);
    const origMaxNorm = freqToNorm(props.deesser.maxFreqHz);

    const onMove = (ev: MouseEvent) => {
      const dxNorm = (ev.clientX - startX) / Math.max(1, rect.width);
      if (kind === "min") {
        const nextMin = normToFreq(origMinNorm + dxNorm);
        props.project.setDeEsserParams(props.targetId, {
          minFreqHz: Math.min(nextMin, props.deesser.maxFreqHz - 500),
        });
      } else if (kind === "max") {
        const nextMax = normToFreq(origMaxNorm + dxNorm);
        props.project.setDeEsserParams(props.targetId, {
          maxFreqHz: Math.max(nextMax, props.deesser.minFreqHz + 500),
        });
      } else {
        const span = origMaxNorm - origMinNorm;
        const clampedMinNorm = Math.max(0, Math.min(1 - span, origMinNorm + dxNorm));
        const nextMin = normToFreq(clampedMinNorm);
        const nextMax = normToFreq(clampedMinNorm + span);
        props.project.setDeEsserParams(props.targetId, {
          minFreqHz: nextMin,
          maxFreqHz: Math.max(nextMin + 500, nextMax),
        });
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const minPct = () => freqToNorm(props.deesser.minFreqHz) * 100;
  const maxPct = () => freqToNorm(props.deesser.maxFreqHz) * 100;

  return (
    <div class={`deesser-faceplate ${disabled() ? "bypassed" : ""}`}>
      <div class="deesser-top-row">
        <div class="deesser-display-wrap">
          <canvas
            ref={canvasEl}
            class="deesser-canvas"
            title="Drag vertically to adjust Threshold"
            onMouseDown={handleCanvasMouseDown}
          />
          <div class="deesser-brand-overlay">
            <span class="deesser-model">PRO-DS</span>
            <span class="deesser-subtitle">INTELLIGENT SIBILANCE DE-ESSER</span>
          </div>
          <div class="deesser-legend">
            <span class="deesser-legend-item sib">SIBILANCE</span>
            <span class="deesser-legend-item gr">GAIN REDUCTION</span>
          </div>
        </div>

        <div class="deesser-gr-meter">
          <span class="deesser-gr-title">GR</span>
          <div class="deesser-gr-track">
            <div class="deesser-gr-fill" ref={grBarEl} />
          </div>
          <span class="deesser-gr-val" ref={grValEl}>
            0.0 dB
          </span>
        </div>
      </div>

      {/* Sidechain Frequency Band Strip */}
      <div class="deesser-band-row">
        <div class="deesser-band-header">
          <span class="deesser-band-label">SIDECHAIN DETECTION BAND</span>
          <span class="deesser-band-readout">
            {formatHz(props.deesser.minFreqHz)} – {formatHz(props.deesser.maxFreqHz)}
          </span>
        </div>
        <div class="deesser-band-track" ref={bandTrackEl}>
          <div
            class="deesser-band-fill"
            style={{
              left: `${minPct().toFixed(2)}%`,
              width: `${Math.max(2, maxPct() - minPct()).toFixed(2)}%`,
            }}
            onMouseDown={(e) => startBandDrag("move", e)}
            title="Drag to shift detection band"
          >
            <div
              class="deesser-band-handle left"
              onMouseDown={(e) => startBandDrag("min", e)}
              title="Drag to adjust low frequency"
            />
            <div
              class="deesser-band-handle right"
              onMouseDown={(e) => startBandDrag("max", e)}
              title="Drag to adjust high frequency"
            />
          </div>
          <div class="deesser-band-ticks">
            <span>2k</span>
            <span>4k</span>
            <span>6k</span>
            <span>8k</span>
            <span>12k</span>
            <span>18k</span>
          </div>
        </div>
      </div>

      {/* Bottom FabFilter-style Control Deck */}
      <div class="deesser-deck">
        <div class="deesser-knobs">
          <Knob
            label="THRESHOLD"
            value={props.deesser.thresholdDb}
            min={-48}
            max={0}
            defaultValue={-22}
            valueText={`${props.deesser.thresholdDb.toFixed(1)} dB`}
            color="#34d399"
            disabled={disabled()}
            onChange={(v) => props.project.setDeEsserParams(props.targetId, { thresholdDb: v })}
          />
          <Knob
            label="RANGE"
            value={props.deesser.rangeDb}
            min={0}
            max={24}
            defaultValue={8}
            valueText={`-${props.deesser.rangeDb.toFixed(1)} dB`}
            color="#f87171"
            disabled={disabled()}
            onChange={(v) => props.project.setDeEsserParams(props.targetId, { rangeDb: v })}
          />
        </div>

        <div class="deesser-switches">
          <div class="deesser-switch-group">
            <span class="deesser-switch-label">DETECTION</span>
            <div class="deesser-seg">
              <button
                class={`deesser-seg-btn ${props.deesser.mode === DeEsserMode.SingleVocal ? "active" : ""}`}
                disabled={disabled()}
                onClick={() => props.project.setDeEsserParams(props.targetId, { mode: DeEsserMode.SingleVocal })}
              >
                SINGLE VOCAL
              </button>
              <button
                class={`deesser-seg-btn ${props.deesser.mode === DeEsserMode.Allround ? "active" : ""}`}
                disabled={disabled()}
                onClick={() => props.project.setDeEsserParams(props.targetId, { mode: DeEsserMode.Allround })}
              >
                ALLROUND
              </button>
            </div>
          </div>

          <div class="deesser-switch-group">
            <span class="deesser-switch-label">FILTERING</span>
            <div class="deesser-seg">
              <button
                class={`deesser-seg-btn ${props.deesser.bandMode === DeEsserBandMode.SplitBand ? "active" : ""}`}
                disabled={disabled()}
                onClick={() => props.project.setDeEsserParams(props.targetId, { bandMode: DeEsserBandMode.SplitBand })}
              >
                SPLIT BAND
              </button>
              <button
                class={`deesser-seg-btn ${props.deesser.bandMode === DeEsserBandMode.Wideband ? "active" : ""}`}
                disabled={disabled()}
                onClick={() => props.project.setDeEsserParams(props.targetId, { bandMode: DeEsserBandMode.Wideband })}
              >
                WIDEBAND
              </button>
            </div>
          </div>

          <div class="deesser-util-row">
            <button
              class={`deesser-util-btn ${props.deesser.lookahead ? "active" : ""}`}
              disabled={disabled()}
              onClick={() => props.project.setDeEsserParams(props.targetId, { lookahead: !props.deesser.lookahead })}
              title="5 ms lookahead catches sharp 's' and 't' transients cleanly"
            >
              LOOKAHEAD {props.deesser.lookahead ? "5ms" : "OFF"}
            </button>
            <button
              class={`deesser-util-btn audition ${props.deesser.audition ? "active" : ""}`}
              disabled={disabled()}
              onClick={() => props.project.setDeEsserParams(props.targetId, { audition: !props.deesser.audition })}
              title="Solo sidechain detection band to hear targeted sibilance"
            >
              AUDITION
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
