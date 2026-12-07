import { For, onCleanup, onMount } from "solid-js";
import type { TrackAirState } from "../audio/airPresets";
import { readTelemetryAirHigh, readTelemetryAirMid } from "../audio/sab";
import type { ProjectController } from "../state/project";

export interface FreshAirViewProps {
  project: ProjectController;
  targetId: number;
  air: TrackAirState;
  onRegisterRenderTick: (tick: (() => void) | null) => void;
}

const AIR_TICKS = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100] as const;

function dialPolar(cx: number, cy: number, r: number, deg: number): [number, number] {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function describeArc(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const start = Math.min(a0, a1);
  const end = Math.max(a0, a1);
  if (end - start < 0.5) return "";
  const [sx, sy] = dialPolar(cx, cy, r, start);
  const [ex, ey] = dialPolar(cx, cy, r, end);
  const large = end - start > 180 ? 1 : 0;
  return `M ${sx.toFixed(2)} ${sy.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`;
}

interface AirBigDialProps {
  id: string;
  label: string;
  sublabel: string;
  value: number;
  linked: boolean;
  accentColor: string;
  disabled?: boolean;
  haloRef: (el: SVGCircleElement) => void;
  onDragStart?: () => { startMid: number; startHigh: number };
  onLinkedDrag?: (startMid: number, startHigh: number, delta: number) => void;
  onLinkedWheel?: (step: number) => void;
  onLinkedReset?: () => void;
  onChange: (val: number) => void;
}

function AirBigDial(props: AirBigDialProps) {
  let cleanupDrag: (() => void) | null = null;
  onCleanup(() => cleanupDrag?.());

  const cx = 74;
  const cy = 74;
  const rArc = 58;
  const rOuter = 44;
  const rCap = 37;
  const startDeg = -135;
  const endDeg = 135;

  const angle = () => startDeg + (Math.max(0, Math.min(100, props.value)) / 100) * 270;
  const bgArc = describeArc(cx, cy, rArc, startDeg, endDeg);
  const activeArc = () => describeArc(cx, cy, rArc, startDeg, angle());

  const handleMouseDown = (e: MouseEvent) => {
    if (props.disabled || e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startVal = props.value;
    const linkStart = props.linked && props.onDragStart ? props.onDragStart() : null;

    const onMove = (ev: MouseEvent) => {
      const sens = ev.shiftKey ? 5.2 : 1.75;
      const delta = (startY - ev.clientY) / sens;
      if (linkStart && props.onLinkedDrag) {
        props.onLinkedDrag(linkStart.startMid, linkStart.startHigh, delta);
      } else {
        const next = Math.max(0, Math.min(100, startVal + delta));
        props.onChange(Math.round(next * 10) / 10);
      }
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
    if (props.linked && props.onLinkedWheel) {
      props.onLinkedWheel(step);
    } else {
      const next = Math.max(0, Math.min(100, props.value + step));
      props.onChange(Math.round(next * 10) / 10);
    }
  };

  const handleDblClick = () => {
    if (props.disabled) return;
    if (props.linked && props.onLinkedReset) {
      props.onLinkedReset();
    } else {
      props.onChange(0);
    }
  };

  const gradId = `air-cap-${props.id}`;

  return (
    <div
      class={`air-dial-block lg ${props.disabled ? "disabled" : ""}`}
      onMouseDown={handleMouseDown}
      onDblClick={handleDblClick}
      onWheel={handleWheel}
      title={`${props.label}: drag up/down (Shift: fine, dbl-click: reset)`}
    >
      <div class="air-dial-ring-wrap">
        <svg class="air-dial-svg" viewBox="0 0 148 148" width="148" height="148">
          <defs>
            <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="#f8fafc" />
              <stop offset="52%" stop-color="#cbd5e1" />
              <stop offset="100%" stop-color="#94a3b8" />
            </linearGradient>
          </defs>

          {/* Audio-reactive outer excitation halo (mutated directly in rAF) */}
          <circle
            ref={props.haloRef}
            cx={cx}
            cy={cy}
            r={rArc + 5}
            fill="none"
            stroke={props.accentColor}
            stroke-width="3"
            opacity="0"
          />

          {/* Recessed arc track */}
          <path d={bgArc} fill="none" stroke="#cfd8e3" stroke-width="5" stroke-linecap="round" />

          {/* Active icy-cyan arc */}
          <path
            d={activeArc()}
            fill="none"
            stroke={props.disabled ? "#94a3b8" : props.accentColor}
            stroke-width="5"
            stroke-linecap="round"
          />

          {/* Scale ticks */}
          <For each={AIR_TICKS}>
            {(tick) => {
              const deg = startDeg + (tick / 100) * 270;
              const isMajor = tick % 20 === 0;
              const [x0, y0] = dialPolar(cx, cy, rArc - 7, deg);
              const [x1, y1] = dialPolar(cx, cy, rArc - (isMajor ? 11 : 9), deg);
              return (
                <line
                  x1={x0}
                  y1={y0}
                  x2={x1}
                  y2={y1}
                  stroke={isMajor ? "#475569" : "#94a3b8"}
                  stroke-width={isMajor ? "1.6" : "1"}
                  stroke-linecap="round"
                />
              );
            }}
          </For>

          {/* Sculpted silver dial skirt + shadow */}
          <circle cx={cx} cy={cy + 3} r={rOuter} fill="rgba(15, 23, 42, 0.22)" />
          <circle cx={cx} cy={cy} r={rOuter} fill="#e2e8f0" stroke="#94a3b8" stroke-width="1.5" />
          <circle cx={cx} cy={cy} r={rCap} fill={`url(#${gradId})`} stroke="#ffffff" stroke-width="1.2" />

          {/* Pointer */}
          {(() => {
            const [px0, py0] = dialPolar(cx, cy, 14, angle());
            const [px1, py1] = dialPolar(cx, cy, rCap - 4, angle());
            return (
              <line
                x1={px0}
                y1={py0}
                x2={px1}
                y2={py1}
                stroke={props.disabled ? "#64748b" : "#0284c7"}
                stroke-width="3"
                stroke-linecap="round"
              />
            );
          })()}
          <circle cx={cx} cy={cy} r="4" fill="#cbd5e1" stroke="#94a3b8" stroke-width="1" />
        </svg>
        <span class="air-dial-pct">{Math.round(props.value)}%</span>
      </div>

      <div class="air-dial-caption">
        <span class="air-dial-label">{props.label}</span>
        <span class="air-dial-sub">{props.sublabel}</span>
      </div>
    </div>
  );
}

interface AirTrimDialProps {
  value: number;
  disabled?: boolean;
  onChange: (db: number) => void;
}

function AirTrimDial(props: AirTrimDialProps) {
  let cleanupDrag: (() => void) | null = null;
  onCleanup(() => cleanupDrag?.());

  const cx = 32;
  const cy = 32;
  const rArc = 24;
  const angle = () => (Math.max(-12, Math.min(12, props.value)) / 12) * 135;

  const handleMouseDown = (e: MouseEvent) => {
    if (props.disabled || e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startVal = props.value;
    const onMove = (ev: MouseEvent) => {
      const sens = ev.shiftKey ? 22 : 7;
      const next = Math.max(-12, Math.min(12, startVal + (startY - ev.clientY) / sens));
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
    const step = (e.shiftKey ? 0.1 : 0.5) * (e.deltaY < 0 ? 1 : -1);
    const next = Math.max(-12, Math.min(12, props.value + step));
    props.onChange(Math.round(next * 10) / 10);
  };

  const valText = () => `${props.value >= 0 ? "+" : ""}${props.value.toFixed(1)} dB`;

  return (
    <div
      class={`air-dial-block sm ${props.disabled ? "disabled" : ""}`}
      onMouseDown={handleMouseDown}
      onDblClick={() => !props.disabled && props.onChange(0)}
      onWheel={handleWheel}
      title="TRIM (-12..+12 dB): drag up/down (Shift: fine, dbl-click: 0 dB)"
    >
      <svg viewBox="0 0 64 64" width="64" height="64">
        <path
          d={describeArc(cx, cy, rArc, -135, 135)}
          fill="none"
          stroke="#cbd5e1"
          stroke-width="3.2"
          stroke-linecap="round"
        />
        <path
          d={describeArc(cx, cy, rArc, 0, angle())}
          fill="none"
          stroke={props.disabled ? "#94a3b8" : "#0ea5e9"}
          stroke-width="3.2"
          stroke-linecap="round"
        />
        <circle cx={cx} cy={cy + 1.5} r="17" fill="rgba(15, 23, 42, 0.18)" />
        <circle cx={cx} cy={cy} r="17" fill="#e2e8f0" stroke="#94a3b8" stroke-width="1.2" />
        <circle cx={cx} cy={cy} r="13" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1" />
        {(() => {
          const [px0, py0] = dialPolar(cx, cy, 4, angle());
          const [px1, py1] = dialPolar(cx, cy, 15, angle());
          return (
            <line
              x1={px0}
              y1={py0}
              x2={px1}
              y2={py1}
              stroke={props.disabled ? "#64748b" : "#0284c7"}
              stroke-width="2"
              stroke-linecap="round"
            />
          );
        })()}
      </svg>
      <div class="air-dial-caption">
        <span class="air-dial-label">TRIM</span>
        <span class="air-dial-val">{valText()}</span>
      </div>
    </div>
  );
}

export function FreshAirView(props: FreshAirViewProps) {
  let midHaloEl: SVGCircleElement | undefined;
  let highHaloEl: SVGCircleElement | undefined;
  let midBarEl: HTMLDivElement | undefined;
  let highBarEl: HTMLDivElement | undefined;

  onMount(() => {
    let midSmooth = 0;
    let highSmooth = 0;
    const tick = () => {
      const tel = props.project.audio.telemetry;
      const midTarget = readTelemetryAirMid(tel, props.targetId);
      const highTarget = readTelemetryAirHigh(tel, props.targetId);
      midSmooth += (midTarget - midSmooth) * 0.35;
      highSmooth += (highTarget - highSmooth) * 0.35;

      if (midHaloEl) {
        const op = props.air.enabled ? Math.min(0.88, midSmooth * 0.95) : 0;
        midHaloEl.setAttribute("opacity", op.toFixed(3));
        midHaloEl.setAttribute("stroke-width", (2 + midSmooth * 4.5).toFixed(2));
      }
      if (highHaloEl) {
        const op = props.air.enabled ? Math.min(0.88, highSmooth * 0.95) : 0;
        highHaloEl.setAttribute("opacity", op.toFixed(3));
        highHaloEl.setAttribute("stroke-width", (2 + highSmooth * 4.5).toFixed(2));
      }
      if (midBarEl) {
        midBarEl.style.transform = `scaleX(${props.air.enabled ? Math.min(1, midSmooth) : 0})`;
      }
      if (highBarEl) {
        highBarEl.style.transform = `scaleX(${props.air.enabled ? Math.min(1, highSmooth) : 0})`;
      }
    };
    props.onRegisterRenderTick(tick);
    onCleanup(() => props.onRegisterRenderTick(null));
  });

  const clampPct = (v: number) => Math.max(0, Math.min(100, Math.round(v * 10) / 10));

  const handleLinkedDrag = (startMid: number, startHigh: number, delta: number) => {
    props.project.setAirParams(props.targetId, {
      midAir: clampPct(startMid + delta),
      highAir: clampPct(startHigh + delta),
    });
  };

  const handleLinkedWheel = (step: number) => {
    props.project.setAirParams(props.targetId, {
      midAir: clampPct(props.air.midAir + step),
      highAir: clampPct(props.air.highAir + step),
    });
  };

  const handleLinkedReset = () => {
    props.project.setAirParams(props.targetId, { midAir: 0, highAir: 0 });
  };

  return (
    <div class={`air-faceplate ${props.air.enabled ? "" : "bypassed"}`}>
      <div class="air-top-strip">
        <div class="air-brand">
          <span class="air-title">FRESH AIR</span>
          <span class="air-subtitle">DYNAMIC HIGH-FREQUENCY EXCITER</span>
        </div>

        <button
          class={`air-power-btn ${props.air.enabled ? "on" : ""}`}
          onClick={() => props.project.setAirParams(props.targetId, { enabled: !props.air.enabled })}
          title={props.air.enabled ? "Active (click to bypass)" : "Bypassed (click to enable)"}
        >
          <span class="air-power-led" />
          <span>{props.air.enabled ? "ACTIVE" : "BYPASS"}</span>
        </button>

        <div class="air-meters" title="Live Dynamic HF Excitation">
          <div class="air-meter-row">
            <span class="air-meter-tag">MID</span>
            <div class="air-meter-track">
              <div class="air-meter-fill" ref={midBarEl} />
            </div>
          </div>
          <div class="air-meter-row">
            <span class="air-meter-tag">HIGH</span>
            <div class="air-meter-track">
              <div class="air-meter-fill high" ref={highBarEl} />
            </div>
          </div>
        </div>
      </div>

      <div class="air-main-deck">
        <AirBigDial
          id={`mid-${props.targetId}`}
          label="MID AIR"
          sublabel="3.4 kHz PRESENCE"
          value={props.air.midAir}
          linked={props.air.linked}
          accentColor="#0ea5e9"
          disabled={!props.air.enabled}
          haloRef={(el) => {
            midHaloEl = el;
          }}
          onDragStart={() => ({ startMid: props.air.midAir, startHigh: props.air.highAir })}
          onLinkedDrag={handleLinkedDrag}
          onLinkedWheel={handleLinkedWheel}
          onLinkedReset={handleLinkedReset}
          onChange={(v) => props.project.setAirParams(props.targetId, { midAir: v })}
        />

        <div class="air-center-col">
          <button
            class={`air-link-btn ${props.air.linked ? "active" : ""}`}
            disabled={!props.air.enabled}
            onClick={() => props.project.setAirParams(props.targetId, { linked: !props.air.linked })}
            title="Link Mid Air & High Air knobs (preserves relative offset)"
          >
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
              <path
                d="M8.2 11.8a3.2 3.2 0 0 1 0-4.5l2.1-2.1a3.2 3.2 0 0 1 4.5 4.5l-1 1M11.8 8.2a3.2 3.2 0 0 1 0 4.5l-2.1 2.1a3.2 3.2 0 0 1-4.5-4.5l1-1"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
              />
            </svg>
            <span>LINK</span>
          </button>

          <AirTrimDial
            value={props.air.trimDb}
            disabled={!props.air.enabled}
            onChange={(db) => props.project.setAirParams(props.targetId, { trimDb: db })}
          />
        </div>

        <AirBigDial
          id={`high-${props.targetId}`}
          label="HIGH AIR"
          sublabel="10 kHz+ SHIMMER"
          value={props.air.highAir}
          linked={props.air.linked}
          accentColor="#0284c7"
          disabled={!props.air.enabled}
          haloRef={(el) => {
            highHaloEl = el;
          }}
          onDragStart={() => ({ startMid: props.air.midAir, startHigh: props.air.highAir })}
          onLinkedDrag={handleLinkedDrag}
          onLinkedWheel={handleLinkedWheel}
          onLinkedReset={handleLinkedReset}
          onChange={(v) => props.project.setAirParams(props.targetId, { highAir: v })}
        />
      </div>
    </div>
  );
}
