import { createSignal, For, onCleanup, onMount } from "solid-js";
import { AnalogMode, compGainKnobToDb, CompMode, type TrackCompState } from "../audio/compPresets";
import { readTelemetryCompGr, readTelemetryCompInVu, readTelemetryCompOutVu } from "../audio/sab";
import type { ProjectController } from "../state/project";

export interface Cla2aViewProps {
  project: ProjectController;
  targetId: number;
  comp: TrackCompState;
  onRegisterRenderTick: (tick: (() => void) | null) => void;
}

type VuDisplayMode = "gr" | "out" | "in";

interface VuScalePoint {
  readonly db: number;
  readonly deg: number;
  readonly label: string;
  readonly major: boolean;
}

// Single source of truth for both SVG dial graduations and needle angle interpolation.
const VU_SCALE_POINTS: readonly VuScalePoint[] = [
  { db: -20, deg: -44, label: "20", major: true },
  { db: -10, deg: -32, label: "10", major: true },
  { db: -7, deg: -22, label: "7", major: true },
  { db: -5, deg: -14, label: "5", major: false },
  { db: -3, deg: -4, label: "3", major: true },
  { db: -2, deg: 3, label: "2", major: false },
  { db: -1, deg: 10, label: "1", major: false },
  { db: 0, deg: 18, label: "0", major: true },
  { db: 1, deg: 26, label: "1", major: false },
  { db: 2, deg: 34, label: "2", major: false },
  { db: 3, deg: 43, label: "3", major: true },
];

function vuDbToDeg(db: number): number {
  const first = VU_SCALE_POINTS[0]!;
  const last = VU_SCALE_POINTS[VU_SCALE_POINTS.length - 1]!;
  if (db <= first.db) return first.deg;
  if (db >= last.db) return last.deg;
  for (let i = 0; i < VU_SCALE_POINTS.length - 1; i++) {
    const a = VU_SCALE_POINTS[i]!;
    const b = VU_SCALE_POINTS[i + 1]!;
    if (db >= a.db && db <= b.db) {
      const t = (db - a.db) / (b.db - a.db);
      return a.deg + t * (b.deg - a.deg);
    }
  }
  return first.deg;
}

const VU_PIVOT_X = 120;
const VU_PIVOT_Y = 126;

function vuPolar(r: number, deg: number): [number, number] {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [VU_PIVOT_X + r * Math.cos(rad), VU_PIVOT_Y + r * Math.sin(rad)];
}

function dialPolar(cx: number, cy: number, r: number, deg: number): [number, number] {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

interface VintageDialProps {
  label: string;
  value: number;
  defaultValue: number;
  valueText: string;
  size: "lg" | "sm";
  disabled?: boolean;
  onChange: (val: number) => void;
}

const DIAL_TICKS = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100] as const;

function VintageDial(props: VintageDialProps) {
  let cleanupDrag: (() => void) | null = null;
  onCleanup(() => cleanupDrag?.());

  const angle = () => -135 + (Math.max(0, Math.min(100, props.value)) / 100) * 270;

  const handleMouseDown = (e: MouseEvent) => {
    if (props.disabled || e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startVal = props.value;
    const onMove = (ev: MouseEvent) => {
      const sens = ev.shiftKey ? 5.5 : 1.75;
      const next = Math.max(0, Math.min(100, startVal + (startY - ev.clientY) / sens));
      props.onChange(Math.round(next * 10) / 10);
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
    const step = (e.shiftKey ? 0.5 : 2.5) * (e.deltaY < 0 ? 1 : -1);
    const next = Math.max(0, Math.min(100, props.value + step));
    props.onChange(Math.round(next * 10) / 10);
  };

  const isLarge = props.size === "lg";
  const box = isLarge ? 124 : 56;
  const cx = box / 2;
  const cy = box / 2;
  const rOuter = isLarge ? 35 : 19;
  const rInner = isLarge ? 26 : 13;

  return (
    <div
      class={`cla-dial-block ${isLarge ? "lg" : "sm"} ${props.disabled ? "disabled" : ""}`}
      onMouseDown={handleMouseDown}
      onDblClick={() => !props.disabled && props.onChange(props.defaultValue)}
      onWheel={handleWheel}
      title={`${props.label}: drag up/down (Shift: fine, dbl-click: reset)`}
    >
      <svg class="cla-dial-svg" viewBox={`0 0 ${box} ${box}`} width={box} height={box}>
        {/* Graduated scale ticks */}
        <For each={DIAL_TICKS}>
          {(tick) => {
            const deg = -135 + (tick / 100) * 270;
            const isMajor = tick % 20 === 0;
            const r0 = rOuter + 4;
            const r1 = rOuter + (isMajor ? 9 : 6.5);
            const [x0, y0] = dialPolar(cx, cy, r0, deg);
            const [x1, y1] = dialPolar(cx, cy, r1, deg);
            const [tx, ty] = dialPolar(cx, cy, rOuter + 17, deg);
            return (
              <g>
                <line
                  x1={x0}
                  y1={y0}
                  x2={x1}
                  y2={y1}
                  stroke={isMajor ? "#dbe3ef" : "#7b8799"}
                  stroke-width={isMajor ? "1.5" : "1"}
                  stroke-linecap="round"
                />
                {isLarge && isMajor && (
                  <text class="cla-dial-num" x={tx} y={ty + 3} text-anchor="middle">
                    {tick}
                  </text>
                )}
              </g>
            );
          }}
        </For>

        {/* Subtle outer shadow ring */}
        <circle cx={cx} cy={cy + 2} r={rOuter} fill="rgba(0,0,0,0.55)" />

        {/* Bakelite skirt + fluted crown */}
        <circle
          cx={cx}
          cy={cy}
          r={rOuter}
          fill={isLarge ? "#171a20" : "#222731"}
          stroke="#465063"
          stroke-width={isLarge ? "2" : "1.4"}
        />
        {isLarge && (
          <circle
            cx={cx}
            cy={cy}
            r={rOuter - 4}
            fill="none"
            stroke="#2a303c"
            stroke-width="3"
            stroke-dasharray="4 3"
          />
        )}
        <circle
          cx={cx}
          cy={cy}
          r={rInner}
          fill={isLarge ? "#1e232c" : "#2b3240"}
          stroke="#3b4455"
          stroke-width="1"
        />

        {/* Rotating pointer */}
        {(() => {
          const [px0, py0] = dialPolar(cx, cy, isLarge ? 7 : 3, angle());
          const [px1, py1] = dialPolar(cx, cy, rOuter - 3, angle());
          return (
            <line
              x1={px0}
              y1={py0}
              x2={px1}
              y2={py1}
              stroke="#f8fafc"
              stroke-width={isLarge ? "2.6" : "2"}
              stroke-linecap="round"
            />
          );
        })()}
        <circle cx={cx} cy={cy} r={isLarge ? 3 : 2} fill="#64748b" />
      </svg>

      <div class="cla-dial-caption">
        <span class="cla-dial-label">{props.label}</span>
        <span class="cla-dial-val">{props.valueText}</span>
      </div>
    </div>
  );
}

const VU_MODES: readonly { id: VuDisplayMode; label: string }[] = [
  { id: "gr", label: "GR" },
  { id: "out", label: "OUT" },
  { id: "in", label: "IN" },
];

const ANALOG_MODES: readonly { id: AnalogMode; label: string }[] = [
  { id: AnalogMode.Off, label: "OFF" },
  { id: AnalogMode.Warm, label: "WARM" },
  { id: AnalogMode.Hot, label: "HOT" },
];

export function Cla2aView(props: Cla2aViewProps) {
  const [meterMode, setMeterMode] = createSignal<VuDisplayMode>("gr");
  let needleEl: SVGGElement | undefined;
  let grReadoutEl: HTMLSpanElement | undefined;

  onMount(() => {
    let needleDeg = vuDbToDeg(-24);
    const tick = () => {
      const tel = props.project.audio.telemetry;
      const gr = readTelemetryCompGr(tel, props.targetId);
      const inVu = readTelemetryCompInVu(tel, props.targetId);
      const outVu = readTelemetryCompOutVu(tel, props.targetId);
      const mode = meterMode();
      const targetDb = mode === "gr" ? -gr : mode === "out" ? outVu : inVu;
      const targetDeg = vuDbToDeg(targetDb);

      needleDeg += (targetDeg - needleDeg) * 0.28;
      if (needleEl) {
        needleEl.style.transform = `rotate(${needleDeg.toFixed(2)}deg)`;
      }
      if (grReadoutEl) {
        grReadoutEl.textContent = gr > 0.05 ? `-${gr.toFixed(1)} dB` : "0.0 dB";
      }
    };
    props.onRegisterRenderTick(tick);
    onCleanup(() => props.onRegisterRenderTick(null));
  });

  const gainDbText = () => {
    const db = compGainKnobToDb(props.comp.gain);
    return `${db >= 0 ? "+" : ""}${db.toFixed(1)} dB`;
  };

  const redArcPath = () => {
    const [sx, sy] = vuPolar(74, vuDbToDeg(0));
    const [ex, ey] = vuPolar(74, vuDbToDeg(3));
    return `M ${sx.toFixed(1)} ${sy.toFixed(1)} A 74 74 0 0 1 ${ex.toFixed(1)} ${ey.toFixed(1)}`;
  };

  const mainArcPath = () => {
    const [sx, sy] = vuPolar(74, vuDbToDeg(-20));
    const [ex, ey] = vuPolar(74, vuDbToDeg(0));
    return `M ${sx.toFixed(1)} ${sy.toFixed(1)} A 74 74 0 0 1 ${ex.toFixed(1)} ${ey.toFixed(1)}`;
  };

  return (
    <div class={`cla-faceplate ${props.comp.enabled ? "" : "bypassed"}`}>
      <span class="cla-screw tl" />
      <span class="cla-screw tr" />
      <span class="cla-screw bl" />
      <span class="cla-screw br" />

      {/* Top silkscreen + power jewel + R37 HI FREQ screw */}
      <div class="cla-top-strip">
        <div class="cla-brand-plate">
          <span class="cla-model">CLA-2A</span>
          <span class="cla-subtitle">ELECTRO-OPTICAL LEVELING AMPLIFIER</span>
        </div>

        <button
          class={`cla-jewel-btn ${props.comp.enabled ? "on" : ""}`}
          onClick={() => props.project.setCompParams(props.targetId, { enabled: !props.comp.enabled })}
          title={props.comp.enabled ? "Power On (click to bypass)" : "Bypassed (click to enable)"}
        >
          <span class="cla-jewel-lamp" />
          <span class="cla-jewel-label">{props.comp.enabled ? "POWER ON" : "BYPASS"}</span>
        </button>

        <VintageDial
          label="HI FREQ (R37)"
          value={props.comp.hiFreq}
          defaultValue={100}
          valueText={props.comp.hiFreq >= 99.5 ? "FLAT" : `${Math.round(props.comp.hiFreq)}%`}
          size="sm"
          disabled={!props.comp.enabled}
          onChange={(v) => props.project.setCompParams(props.targetId, { hiFreq: v })}
        />
      </div>

      {/* Main 3-column vintage hardware faceplate */}
      <div class="cla-main-deck">
        {/* Left: Limit/Compress toggle + Gain dial */}
        <div class="cla-side-col">
          <div class="cla-toggle-box">
            <span class={`cla-toggle-txt ${props.comp.mode === CompMode.Limit ? "active" : ""}`}>LIMIT</span>
            <button
              class={`cla-metal-switch ${props.comp.mode === CompMode.Limit ? "up" : "down"}`}
              disabled={!props.comp.enabled}
              onClick={() =>
                props.project.setCompParams(props.targetId, {
                  mode: props.comp.mode === CompMode.Limit ? CompMode.Compress : CompMode.Limit,
                })
              }
              title="Toggle Compress (~3:1) / Limit (~12:1)"
            >
              <span class="cla-switch-bat" />
            </button>
            <span class={`cla-toggle-txt ${props.comp.mode === CompMode.Compress ? "active" : ""}`}>COMP</span>
          </div>

          <VintageDial
            label="GAIN"
            value={props.comp.gain}
            defaultValue={40}
            valueText={gainDbText()}
            size="lg"
            disabled={!props.comp.enabled}
            onChange={(v) => props.project.setCompParams(props.targetId, { gain: v })}
          />
        </div>

        {/* Center: Analog backlit VU meter + Mix / Analog strip */}
        <div class="cla-center-col">
          <div class="cla-vu-bezel">
            <svg class="cla-vu-svg" viewBox="0 0 240 124">
              <defs>
                <radialGradient id={`vu-glow-${props.targetId}`} cx="50%" cy="62%" r="65%">
                  <stop offset="0%" stop-color="#ffe8b0" />
                  <stop offset="68%" stop-color="#e5b85c" />
                  <stop offset="100%" stop-color="#a87928" />
                </radialGradient>
              </defs>

              <rect
                x="6"
                y="6"
                width="228"
                height="112"
                rx="6"
                fill={`url(#vu-glow-${props.targetId})`}
                stroke="#231c10"
                stroke-width="2"
              />

              {/* Scale arcs */}
              <path d={mainArcPath()} fill="none" stroke="#1e1b16" stroke-width="2.2" />
              <path d={redArcPath()} fill="none" stroke="#b91c1c" stroke-width="3" />

              {/* Scale ticks & labels */}
              <For each={VU_SCALE_POINTS}>
                {(pt) => {
                  const isRed = pt.db > 0;
                  const r0 = 74;
                  const r1 = pt.major ? 83 : 79;
                  const [x0, y0] = vuPolar(r0, pt.deg);
                  const [x1, y1] = vuPolar(r1, pt.deg);
                  const [tx, ty] = vuPolar(93, pt.deg);
                  return (
                    <g>
                      <line
                        x1={x0}
                        y1={y0}
                        x2={x1}
                        y2={y1}
                        stroke={isRed ? "#b91c1c" : "#1e1b16"}
                        stroke-width={pt.major ? "1.8" : "1.1"}
                      />
                      <text
                        x={tx}
                        y={ty + 3}
                        text-anchor="middle"
                        class="cla-vu-num"
                        fill={isRed ? "#b91c1c" : "#1e1b16"}
                      >
                        {pt.label}
                      </text>
                    </g>
                  );
                }}
              </For>

              <text x="120" y="74" text-anchor="middle" class="cla-vu-tag">
                {meterMode() === "gr" ? "GAIN REDUCTION" : meterMode() === "out" ? "OUTPUT VU" : "INPUT VU"}
              </text>
              <text x="192" y="96" text-anchor="middle" class="cla-vu-plus">
                + dB
              </text>

              {/* Animated VU needle (mutated directly in rAF) */}
              <g
                ref={needleEl}
                style={{
                  "transform-origin": `${VU_PIVOT_X}px ${VU_PIVOT_Y}px`,
                  transform: `rotate(${vuDbToDeg(-24).toFixed(2)}deg)`,
                }}
              >
                <line
                  x1={VU_PIVOT_X}
                  y1={VU_PIVOT_Y}
                  x2={VU_PIVOT_X}
                  y2={VU_PIVOT_Y - 86}
                  stroke="#18140f"
                  stroke-width="2"
                  stroke-linecap="round"
                />
              </g>

              {/* Pivot cap */}
              <path d="M 102 118 A 18 18 0 0 1 138 118 Z" fill="#171920" />
            </svg>

            <div class="cla-vu-footer">
              <div class="fx-seg-group" title="VU Meter Display Source">
                <For each={VU_MODES}>
                  {(m) => (
                    <button
                      class={`fx-seg-btn ${meterMode() === m.id ? "active" : ""}`}
                      onClick={() => setMeterMode(m.id)}
                    >
                      {m.label}
                    </button>
                  )}
                </For>
              </div>
              <span class="cla-gr-readout" ref={grReadoutEl}>
                0.0 dB
              </span>
            </div>
          </div>

          <div class="cla-center-utils">
            <VintageDial
              label="MIX"
              value={props.comp.mix}
              defaultValue={100}
              valueText={`${Math.round(props.comp.mix)}%`}
              size="sm"
              disabled={!props.comp.enabled}
              onChange={(v) => props.project.setCompParams(props.targetId, { mix: v })}
            />

            <div class="cla-analog-col">
              <span class="cla-dial-label">ANALOG</span>
              <div class="fx-seg-group" title="Tube Output Harmonic Coloring">
                <For each={ANALOG_MODES}>
                  {(a) => (
                    <button
                      class={`fx-seg-btn ${props.comp.analog === a.id ? "active" : ""}`}
                      disabled={!props.comp.enabled}
                      onClick={() => props.project.setCompParams(props.targetId, { analog: a.id })}
                    >
                      {a.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </div>
        </div>

        {/* Right: Peak Reduction dial */}
        <div class="cla-side-col">
          <div class="cla-ratio-badge">
            <span class="cla-ratio-kicker">RESPONSE</span>
            <span class="cla-ratio-val">{props.comp.mode === CompMode.Limit ? "12:1 OPT" : "3:1 OPT"}</span>
          </div>

          <VintageDial
            label="PEAK REDUCTION"
            value={props.comp.peakReduction}
            defaultValue={0}
            valueText={props.comp.peakReduction.toFixed(1)}
            size="lg"
            disabled={!props.comp.enabled}
            onChange={(v) => props.project.setCompParams(props.targetId, { peakReduction: v })}
          />
        </div>
      </div>
    </div>
  );
}
