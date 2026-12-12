import { onCleanup, onMount } from "solid-js";
import type { TrackLimiterState } from "../audio/limiterPresets";
import {
  readTelemetryLimiterGr,
  readTelemetryLimiterLufsM,
  readTelemetryLimiterLufsS,
  readTelemetryLimiterTp,
} from "../audio/sab";
import type { ProjectController } from "../state/project";
import { Knob } from "./Knob";

export interface LimiterViewProps {
  project: ProjectController;
  targetId: number;
  limiter: TrackLimiterState;
  onRegisterRenderTick: (tick: (() => void) | null) => void;
}

function formatLufs(val: number): string {
  if (val <= -59.5) return "-inf";
  return val.toFixed(1);
}

function formatTp(val: number): string {
  if (val <= -59.5) return "-inf";
  return `${val > 0 ? "+" : ""}${val.toFixed(1)}`;
}

export function LimiterView(props: LimiterViewProps) {
  let grBarEl: HTMLDivElement | undefined;
  let grValEl: HTMLSpanElement | undefined;
  let tpBarEl: HTMLDivElement | undefined;
  let tpValEl: HTMLSpanElement | undefined;
  let lufsMEl: HTMLSpanElement | undefined;
  let lufsSEl: HTMLSpanElement | undefined;

  onMount(() => {
    const tick = () => {
      const tel = props.project.audio.telemetry;
      const gr = readTelemetryLimiterGr(tel, props.targetId);
      const tp = readTelemetryLimiterTp(tel, props.targetId);
      const lufsM = readTelemetryLimiterLufsM(tel, props.targetId);
      const lufsS = readTelemetryLimiterLufsS(tel, props.targetId);

      if (grBarEl) {
        const norm = Math.max(0, Math.min(1, gr / 18));
        grBarEl.style.transform = `scaleY(${norm.toFixed(3)})`;
      }
      if (grValEl) {
        grValEl.textContent = gr > 0.05 ? `-${gr.toFixed(1)} dB` : "0.0 dB";
      }
      if (tpBarEl) {
        const norm = Math.max(0, Math.min(1, (tp + 48) / 48));
        tpBarEl.style.transform = `scaleY(${norm.toFixed(3)})`;
      }
      if (tpValEl) {
        tpValEl.textContent = `${formatTp(tp)} dBTP`;
        tpValEl.classList.toggle("hot", tp > props.limiter.ceilingDb + 0.05);
      }
      if (lufsMEl) {
        lufsMEl.textContent = formatLufs(lufsM);
      }
      if (lufsSEl) {
        lufsSEl.textContent = formatLufs(lufsS);
      }
    };
    props.onRegisterRenderTick(tick);
    onCleanup(() => props.onRegisterRenderTick(null));
  });

  const disabled = () => !props.limiter.enabled;

  return (
    <div class={`limiter-faceplate ${disabled() ? "bypassed" : ""}`}>
      <div class="limiter-controls">
        <div class="limiter-brand-row">
          <span class="limiter-model">SLOP-L2</span>
          <span class="limiter-subtitle">4× TRUE-PEAK BRICKWALL LIMITER · ITU-R BS.1770 LUFS</span>
        </div>

        <div class="limiter-knobs">
          <Knob
            label="GAIN"
            value={props.limiter.gainDb}
            min={0}
            max={24}
            defaultValue={0}
            valueText={`+${props.limiter.gainDb.toFixed(1)} dB`}
            color="#f59e0b"
            disabled={disabled()}
            onChange={(v) => props.project.setLimiterParams(props.targetId, { gainDb: v })}
          />
          <Knob
            label="CEILING"
            value={props.limiter.ceilingDb}
            min={-12}
            max={0}
            defaultValue={-1.0}
            valueText={`${props.limiter.ceilingDb.toFixed(1)} dBTP`}
            color="#ef4444"
            disabled={disabled()}
            onChange={(v) => props.project.setLimiterParams(props.targetId, { ceilingDb: v })}
          />
          <Knob
            label="RELEASE"
            value={props.limiter.releaseMs}
            min={5}
            max={500}
            defaultValue={80}
            valueText={`${Math.round(props.limiter.releaseMs)} ms`}
            color="#38bdf8"
            logarithmic
            disabled={disabled()}
            onChange={(v) => props.project.setLimiterParams(props.targetId, { releaseMs: v })}
          />
        </div>

        <div class="limiter-mode-row">
          <button
            class={`limiter-toggle-btn ${props.limiter.autoRelease ? "active" : ""}`}
            disabled={disabled()}
            onClick={() =>
              props.project.setLimiterParams(props.targetId, { autoRelease: !props.limiter.autoRelease })
            }
          >
            AUTO RELEASE: {props.limiter.autoRelease ? "ON" : "MANUAL"}
          </button>
          <span class="limiter-spec-tag">1.5 ms Lookahead · 4× Intersample TP</span>
        </div>
      </div>

      <div class="limiter-meters">
        <div class="limiter-bar-col">
          <span class="limiter-meter-title">GR</span>
          <div class="limiter-bar-track gr">
            <div class="limiter-bar-fill gr" ref={grBarEl} />
          </div>
          <span class="limiter-meter-val" ref={grValEl}>
            0.0 dB
          </span>
        </div>

        <div class="limiter-bar-col">
          <span class="limiter-meter-title">OUT TP</span>
          <div class="limiter-bar-track tp">
            <div class="limiter-bar-fill tp" ref={tpBarEl} />
          </div>
          <span class="limiter-meter-val" ref={tpValEl}>
            -inf dBTP
          </span>
        </div>

        <div class="limiter-lufs-stack">
          <div class="limiter-lufs-box">
            <span class="limiter-lufs-label">MOMENTARY (400ms)</span>
            <div class="limiter-lufs-readout">
              <span class="limiter-lufs-num" ref={lufsMEl}>
                -inf
              </span>
              <span class="limiter-lufs-unit">LUFS</span>
            </div>
          </div>
          <div class="limiter-lufs-box">
            <span class="limiter-lufs-label">SHORT-TERM (3s)</span>
            <div class="limiter-lufs-readout">
              <span class="limiter-lufs-num" ref={lufsSEl}>
                -inf
              </span>
              <span class="limiter-lufs-unit">LUFS</span>
            </div>
          </div>
          <div class="limiter-lufs-ref">Streaming Target: -14 LUFS · -1.0 dBTP</div>
        </div>
      </div>
    </div>
  );
}
