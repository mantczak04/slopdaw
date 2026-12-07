import { For, onCleanup, onMount } from "solid-js";
import {
  readTelemetryTuneCorrectionCents,
  readTelemetryTuneDetectedMidi,
  readTelemetryTuneInputCents,
  readTelemetryTuneTargetMidi,
} from "../audio/sab";
import {
  midiToNoteName,
  NOTE_NAMES,
  TUNE_INPUT_TYPES,
  TUNE_SCALES,
  TuneInputType,
  type TrackTuneState,
} from "../audio/tunePresets";
import type { ProjectController } from "../state/project";

export interface AutoTuneViewProps {
  project: ProjectController;
  targetId: number;
  tune: TrackTuneState;
  onRegisterRenderTick: (tick: (() => void) | null) => void;
}

const DIAL_TICKS = [0, 20, 40, 60, 80, 100] as const;
const WHITE_KEY_PCS = [0, 2, 4, 5, 7, 9, 11] as const;
const BLACK_KEYS: readonly { pc: number; leftPct: number }[] = [
  { pc: 1, leftPct: 14.2857 },
  { pc: 3, leftPct: 28.5714 },
  { pc: 6, leftPct: 57.1428 },
  { pc: 8, leftPct: 71.4285 },
  { pc: 10, leftPct: 85.7142 },
];

function polar(cx: number, cy: number, r: number, deg: number): [number, number] {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function describeArc(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const start = Math.min(a0, a1);
  const end = Math.max(a0, a1);
  if (end - start < 0.5) return "";
  const [sx, sy] = polar(cx, cy, r, start);
  const [ex, ey] = polar(cx, cy, r, end);
  const large = end - start > 180 ? 1 : 0;
  return `M ${sx.toFixed(2)} ${sy.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`;
}

interface TuneDialProps {
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  valueText: string;
  size: "lg" | "sm";
  bipolar?: boolean;
  retuneCurve?: boolean;
  integer?: boolean;
  disabled?: boolean;
  onChange: (val: number) => void;
}

function TuneDial(props: TuneDialProps) {
  let cleanupDrag: (() => void) | null = null;
  onCleanup(() => cleanupDrag?.());

  const toNorm = (v: number): number => {
    const clamped = Math.max(props.min, Math.min(props.max, v));
    if (props.retuneCurve && props.max > 0) {
      return Math.pow(clamped / props.max, 0.42);
    }
    return (clamped - props.min) / (props.max - props.min);
  };

  const fromNorm = (t: number): number => {
    const u = Math.max(0, Math.min(1, t));
    const raw =
      props.retuneCurve && props.max > 0
        ? props.max * Math.pow(u, 1 / 0.42)
        : props.min + u * (props.max - props.min);
    if (props.integer) return Math.round(raw);
    return Math.round(raw * 10) / 10;
  };

  const norm = () => toNorm(props.value);
  const angle = () => -135 + norm() * 270;

  const handleMouseDown = (e: MouseEvent) => {
    if (props.disabled || e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startNorm = norm();

    const onMove = (ev: MouseEvent) => {
      const sens = ev.shiftKey ? 560 : 150;
      props.onChange(fromNorm(startNorm + (startY - ev.clientY) / sens));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      cleanupDrag = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    cleanupDrag = onUp;
  };

  const handleWheel = (e: WheelEvent) => {
    if (props.disabled) return;
    e.preventDefault();
    const dir = e.deltaY < 0 ? 1 : -1;
    if (props.integer) {
      props.onChange(Math.max(props.min, Math.min(props.max, Math.round(props.value + dir))));
      return;
    }
    const step = (e.shiftKey ? 0.006 : 0.03) * dir;
    props.onChange(fromNorm(norm() + step));
  };

  const isLg = props.size === "lg";
  const box = isLg ? 84 : 50;
  const cx = box / 2;
  const cy = box / 2;
  const rArc = isLg ? 33 : 19;
  const rKnob = isLg ? 23 : 13;

  return (
    <div
      class={`tune-dial-block ${props.size} ${props.disabled ? "disabled" : ""}`}
      onMouseDown={handleMouseDown}
      onDblClick={() => !props.disabled && props.onChange(props.defaultValue)}
      onWheel={handleWheel}
      title={`${props.label}: drag up/down (Shift: fine, dbl-click: reset)`}
    >
      <svg class="tune-dial-svg" viewBox={`0 0 ${box} ${box}`} width={box} height={box}>
        <path
          d={describeArc(cx, cy, rArc, -135, 135)}
          fill="none"
          stroke="#1e293b"
          stroke-width={isLg ? "3.5" : "2.5"}
          stroke-linecap="round"
        />
        <path
          d={describeArc(cx, cy, rArc, props.bipolar ? 0 : -135, angle())}
          fill="none"
          stroke={props.disabled ? "#475569" : "#22d3ee"}
          stroke-width={isLg ? "3.5" : "2.5"}
          stroke-linecap="round"
        />
        <For each={DIAL_TICKS}>
          {(tick) => {
            const deg = -135 + (tick / 100) * 270;
            const [x0, y0] = polar(cx, cy, rArc + (isLg ? 4 : 2.5), deg);
            const [x1, y1] = polar(cx, cy, rArc + (isLg ? 7 : 4.5), deg);
            return (
              <line
                x1={x0}
                y1={y0}
                x2={x1}
                y2={y1}
                stroke="#64748b"
                stroke-width={isLg ? "1.3" : "1"}
                stroke-linecap="round"
              />
            );
          }}
        </For>
        <circle cx={cx} cy={cy + 1.5} r={rKnob} fill="rgba(0, 0, 0, 0.55)" />
        <circle cx={cx} cy={cy} r={rKnob} fill="#18202c" stroke="#3b495e" stroke-width="1.3" />
        <circle cx={cx} cy={cy} r={rKnob - (isLg ? 5 : 3)} fill="#222c3c" stroke="#2d394b" stroke-width="1" />
        {(() => {
          const [px0, py0] = polar(cx, cy, isLg ? 5 : 3, angle());
          const [px1, py1] = polar(cx, cy, rKnob - 2, angle());
          return (
            <line
              x1={px0}
              y1={py0}
              x2={px1}
              y2={py1}
              stroke={props.disabled ? "#64748b" : "#38bdf8"}
              stroke-width={isLg ? "2.6" : "2"}
              stroke-linecap="round"
            />
          );
        })()}
      </svg>
      <div class="tune-dial-caption">
        <span class="tune-dial-label">{props.label}</span>
        <span class="tune-dial-val">{props.valueText}</span>
      </div>
    </div>
  );
}

const MCX = 120;
const MCY = 104;
const MR = 80;
const METER_CENTS = [-100, -50, -25, 0, 25, 50, 100] as const;

export function AutoTuneView(props: AutoTuneViewProps) {
  let needleEl: SVGGElement | undefined;
  let corrArcEl: SVGPathElement | undefined;
  let noteReadoutEl: HTMLDivElement | undefined;
  let centsReadoutEl: HTMLDivElement | undefined;
  const keyEls = new Map<number, HTMLButtonElement>();
  let detuneCleanup: (() => void) | null = null;

  onMount(() => {
    let smoothNeedleDeg = 0;
    let lastDetPc = -1;
    let lastTargetPc = -1;
    let lastArcPath = "";

    const tick = () => {
      const tel = props.project.audio.telemetry;
      const detMidi = readTelemetryTuneDetectedMidi(tel, props.targetId);
      const tgtMidi = readTelemetryTuneTargetMidi(tel, props.targetId);
      const corrCents = readTelemetryTuneCorrectionCents(tel, props.targetId);
      const inCents = readTelemetryTuneInputCents(tel, props.targetId);

      const active = props.tune.enabled && detMidi > 0 && tgtMidi > 0;
      const targetDeg = active ? Math.max(-90, Math.min(90, (inCents / 100) * 90)) : 0;
      smoothNeedleDeg += (targetDeg - smoothNeedleDeg) * 0.32;

      if (needleEl) {
        needleEl.style.transform = `rotate(${smoothNeedleDeg.toFixed(2)}deg)`;
        needleEl.style.opacity = active ? "1" : "0.32";
      }

      if (corrArcEl) {
        const corrDeg = Math.max(-90, Math.min(90, (corrCents / 100) * 90));
        const arcPath = props.tune.enabled && Math.abs(corrDeg) >= 0.8 ? describeArc(MCX, MCY, MR - 9, 0, corrDeg) : "";
        if (arcPath !== lastArcPath) {
          corrArcEl.setAttribute("d", arcPath);
          lastArcPath = arcPath;
        }
      }

      if (noteReadoutEl) {
        const tgtName = active ? midiToNoteName(tgtMidi + props.tune.transpose) : "--";
        if (noteReadoutEl.textContent !== tgtName) {
          noteReadoutEl.textContent = tgtName;
        }
      }

      if (centsReadoutEl) {
        if (active) {
          const inTxt = `${inCents >= 0 ? "+" : ""}${Math.round(inCents)}c`;
          const corrTxt = `${corrCents >= 0 ? "+" : ""}${Math.round(corrCents)}c`;
          centsReadoutEl.textContent = `IN ${inTxt} · CORR ${corrTxt}`;
        } else {
          centsReadoutEl.textContent = props.tune.enabled ? "WAITING FOR PITCH" : "BYPASSED";
        }
      }

      const detPc = active ? ((Math.round(detMidi) % 12) + 12) % 12 : -1;
      const tgtPc = active ? ((Math.round(tgtMidi) % 12) + 12) % 12 : -1;
      if (detPc !== lastDetPc) {
        if (lastDetPc >= 0) keyEls.get(lastDetPc)?.classList.remove("live-in");
        if (detPc >= 0) keyEls.get(detPc)?.classList.add("live-in");
        lastDetPc = detPc;
      }
      if (tgtPc !== lastTargetPc) {
        if (lastTargetPc >= 0) keyEls.get(lastTargetPc)?.classList.remove("live-target");
        if (tgtPc >= 0) keyEls.get(tgtPc)?.classList.add("live-target");
        lastTargetPc = tgtPc;
      }
    };

    props.onRegisterRenderTick(tick);
    onCleanup(() => {
      props.onRegisterRenderTick(null);
      detuneCleanup?.();
    });
  });

  const handleDetuneMouseDown = (e: MouseEvent) => {
    if (!props.tune.enabled || e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startVal = props.tune.detuneHz;
    const onMove = (ev: MouseEvent) => {
      const sens = ev.shiftKey ? 14 : 4;
      const next = Math.max(415, Math.min(465, startVal + (startY - ev.clientY) / sens));
      props.project.setTuneParams(props.targetId, { detuneHz: next });
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      detuneCleanup = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    detuneCleanup = onUp;
  };

  const disabled = () => !props.tune.enabled;
  const isClassic = () => props.tune.classicMode;
  const isFormantOn = () => props.tune.formantEnabled && !props.tune.classicMode;

  const isKeyInScale = (pc: number) => (props.tune.noteMask & (1 << pc)) !== 0;

  return (
    <div class={`tune-faceplate ${disabled() ? "bypassed" : ""}`}>
      {/* Top control strip */}
      <div class="tune-top-strip">
        <div class="tune-brand">
          <span class="tune-title">AUTO-TUNE PRO</span>
          <span class="tune-subtitle">REAL-TIME PITCH &amp; FORMANT</span>
        </div>

        <button
          class={`tune-power-btn ${props.tune.enabled ? "on" : ""}`}
          onClick={() => props.project.setTuneParams(props.targetId, { enabled: !props.tune.enabled })}
          title={props.tune.enabled ? "Active (click to bypass)" : "Bypassed (click to enable)"}
        >
          <span class="tune-power-led" />
          <span>{props.tune.enabled ? "ACTIVE" : "BYPASS"}</span>
        </button>

        <div class="tune-selectors">
          <label class="tune-select-field">
            <span>KEY</span>
            <select
              class="tune-select"
              disabled={disabled()}
              value={String(props.tune.key)}
              onChange={(e) => props.project.setTuneKey(props.targetId, Number(e.currentTarget.value))}
            >
              <For each={NOTE_NAMES}>{(n, i) => <option value={String(i())}>{n}</option>}</For>
            </select>
          </label>

          <label class="tune-select-field">
            <span>SCALE</span>
            <select
              class="tune-select"
              disabled={disabled()}
              value={String(props.tune.scale)}
              onChange={(e) => {
                const idx = Number(e.currentTarget.value);
                if (idx >= 0) props.project.setTuneScale(props.targetId, idx);
              }}
            >
              <For each={TUNE_SCALES}>{(s, i) => <option value={String(i())}>{s.name}</option>}</For>
              <option value="-1" disabled>
                Custom
              </option>
            </select>
          </label>

          <label class="tune-select-field">
            <span>INPUT</span>
            <select
              class="tune-select"
              disabled={disabled()}
              value={String(props.tune.inputType)}
              onChange={(e) =>
                props.project.setTuneParams(props.targetId, {
                  inputType: Number(e.currentTarget.value) as TuneInputType,
                })
              }
            >
              <For each={TUNE_INPUT_TYPES}>{(t) => <option value={String(t.id)}>{t.label}</option>}</For>
            </select>
          </label>
        </div>

        <div class="tune-mode-pills">
          <button
            class={`tune-pill classic ${isClassic() ? "on" : ""}`}
            disabled={disabled()}
            onClick={() => props.project.setTuneParams(props.targetId, { classicMode: !props.tune.classicMode })}
            title="Classic Mode (Auto-Tune 5 sound; disables Flex-Tune & Formant)"
          >
            CLASSIC
          </button>
          <button
            class={`tune-pill formant ${isFormantOn() ? "on" : ""}`}
            disabled={disabled() || isClassic()}
            onClick={() =>
              props.project.setTuneParams(props.targetId, { formantEnabled: !props.tune.formantEnabled })
            }
            title="Formant Preservation (TD-PSOLA)"
          >
            FORMANT
          </button>
          <button
            class="tune-detune-pill"
            disabled={disabled()}
            onMouseDown={handleDetuneMouseDown}
            onDblClick={() => !disabled() && props.project.setTuneParams(props.targetId, { detuneHz: 440 })}
            onWheel={(e) => {
              if (disabled()) return;
              e.preventDefault();
              const step = (e.shiftKey ? 0.1 : 1) * (e.deltaY < 0 ? 1 : -1);
              props.project.setTuneParams(props.targetId, { detuneHz: props.tune.detuneHz + step });
            }}
            title="Reference pitch A4 (415..465 Hz, drag or dbl-click 440 Hz)"
          >
            A4 {props.tune.detuneHz.toFixed(1)}
          </button>
        </div>
      </div>

      {/* Main 3-column deck */}
      <div class="tune-main-deck">
        <div class="tune-knob-col">
          <TuneDial
            label="RETUNE SPEED"
            value={props.tune.retuneSpeedMs}
            min={0}
            max={400}
            defaultValue={20}
            valueText={props.tune.retuneSpeedMs <= 0.4 ? "0 ms (HARD)" : `${Math.round(props.tune.retuneSpeedMs)} ms`}
            size="lg"
            retuneCurve
            disabled={disabled()}
            onChange={(v) => props.project.setTuneParams(props.targetId, { retuneSpeedMs: v })}
          />
          <TuneDial
            label="FLEX-TUNE"
            value={props.tune.flexTune}
            min={0}
            max={100}
            defaultValue={0}
            valueText={`${Math.round(props.tune.flexTune)}`}
            size="lg"
            disabled={disabled() || isClassic()}
            onChange={(v) => props.project.setTuneParams(props.targetId, { flexTune: v })}
          />
        </div>

        <div class="tune-center-col">
          <div class="tune-meter-card">
            <svg class="tune-meter-svg" viewBox="0 0 240 120">
              <path
                d={describeArc(MCX, MCY, MR, -90, 90)}
                fill="none"
                stroke="#1e293b"
                stroke-width="6"
                stroke-linecap="round"
              />
              <path
                ref={corrArcEl}
                d=""
                fill="none"
                stroke="#22d3ee"
                stroke-width="6"
                stroke-linecap="round"
              />

              <For each={METER_CENTS}>
                {(c) => {
                  const deg = (c / 100) * 90;
                  const isCenter = c === 0;
                  const [x0, y0] = polar(MCX, MCY, MR - 5, deg);
                  const [x1, y1] = polar(MCX, MCY, MR + (isCenter ? 7 : 4), deg);
                  const [tx, ty] = polar(MCX, MCY, MR + 13, deg);
                  return (
                    <g>
                      <line
                        x1={x0}
                        y1={y0}
                        x2={x1}
                        y2={y1}
                        stroke={isCenter ? "#38bdf8" : "#64748b"}
                        stroke-width={isCenter ? "2" : "1.2"}
                      />
                      <text x={tx} y={ty + 3} text-anchor="middle" class="tune-meter-tick">
                        {c === 0 ? "0" : c > 0 ? `+${c}` : String(c)}
                      </text>
                    </g>
                  );
                }}
              </For>

              <g
                ref={needleEl}
                style={{
                  "transform-origin": `${MCX}px ${MCY}px`,
                  transform: "rotate(0deg)",
                }}
              >
                <line
                  x1={MCX}
                  y1={MCY}
                  x2={MCX}
                  y2={MCY - (MR - 14)}
                  stroke="#f8fafc"
                  stroke-width="2.2"
                  stroke-linecap="round"
                />
                <circle cx={MCX} cy={MCY - (MR - 16)} r="3" fill="#f59e0b" />
              </g>
              <circle cx={MCX} cy={MCY} r="4.5" fill="#38bdf8" />
            </svg>

            <div class="tune-meter-readouts">
              <div class="tune-note-readout" ref={noteReadoutEl}>
                --
              </div>
              <div class="tune-cents-readout" ref={centsReadoutEl}>
                {disabled() ? "BYPASSED" : "WAITING FOR PITCH"}
              </div>
            </div>
          </div>

          <div class="tune-mini-knobs">
            <TuneDial
              label="TRANSPOSE"
              value={props.tune.transpose}
              min={-12}
              max={12}
              defaultValue={0}
              valueText={`${props.tune.transpose > 0 ? "+" : ""}${props.tune.transpose} st`}
              size="sm"
              bipolar
              integer
              disabled={disabled()}
              onChange={(v) => props.project.setTuneParams(props.targetId, { transpose: v })}
            />
            <TuneDial
              label="THROAT"
              value={props.tune.throat}
              min={50}
              max={200}
              defaultValue={100}
              valueText={`${Math.round(props.tune.throat)}%`}
              size="sm"
              disabled={disabled() || !isFormantOn()}
              onChange={(v) => props.project.setTuneParams(props.targetId, { throat: v })}
            />
            <TuneDial
              label="MIX"
              value={props.tune.mix}
              min={0}
              max={100}
              defaultValue={100}
              valueText={`${Math.round(props.tune.mix)}%`}
              size="sm"
              disabled={disabled()}
              onChange={(v) => props.project.setTuneParams(props.targetId, { mix: v })}
            />
          </div>
        </div>

        <div class="tune-knob-col">
          <TuneDial
            label="HUMANIZE"
            value={props.tune.humanize}
            min={0}
            max={100}
            defaultValue={0}
            valueText={`${Math.round(props.tune.humanize)}`}
            size="lg"
            disabled={disabled()}
            onChange={(v) => props.project.setTuneParams(props.targetId, { humanize: v })}
          />
          <TuneDial
            label="NAT VIBRATO"
            value={props.tune.naturalVibrato}
            min={-12}
            max={12}
            defaultValue={0}
            valueText={`${props.tune.naturalVibrato >= 0 ? "+" : ""}${props.tune.naturalVibrato.toFixed(1)}`}
            size="lg"
            bipolar
            disabled={disabled()}
            onChange={(v) => props.project.setTuneParams(props.targetId, { naturalVibrato: v })}
          />
        </div>
      </div>

      {/* Interactive 12-note scale piano strip */}
      <div class="tune-keyboard-wrap">
        <div class="tune-keyboard" aria-label="Scale Note Filter">
          <For each={WHITE_KEY_PCS}>
            {(pc) => (
              <button
                ref={(el) => {
                  keyEls.set(pc, el);
                  onCleanup(() => keyEls.delete(pc));
                }}
                class={`tune-key white ${isKeyInScale(pc) ? "in-scale" : ""}`}
                disabled={disabled()}
                onClick={() => props.project.toggleTuneNote(props.targetId, pc)}
                title={`Toggle ${NOTE_NAMES[pc]} in scale`}
              >
                <span class="tune-key-dot" />
                <span class="tune-key-name">{NOTE_NAMES[pc]}</span>
              </button>
            )}
          </For>
          <For each={BLACK_KEYS}>
            {(bk) => (
              <button
                ref={(el) => {
                  keyEls.set(bk.pc, el);
                  onCleanup(() => keyEls.delete(bk.pc));
                }}
                class={`tune-key black ${isKeyInScale(bk.pc) ? "in-scale" : ""}`}
                style={{ left: `${bk.leftPct}%` }}
                disabled={disabled()}
                onClick={() => props.project.toggleTuneNote(props.targetId, bk.pc)}
                title={`Toggle ${NOTE_NAMES[bk.pc]} in scale`}
              >
                <span class="tune-key-dot" />
                <span class="tune-key-name">{NOTE_NAMES[bk.pc]}</span>
              </button>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}
