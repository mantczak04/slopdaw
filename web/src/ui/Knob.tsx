import { onCleanup } from "solid-js";

export interface KnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  valueText: string;
  color: string;
  logarithmic?: boolean;
  bipolar?: boolean;
  disabled?: boolean;
  compact?: boolean;
  onChange: (val: number) => void;
}

const START_ANGLE = -135;
const END_ANGLE = 135;
const CX = 20;
const CY = 20;
const R = 15;

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number): [number, number] {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function describeArc(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const start = Math.min(a0, a1);
  const end = Math.max(a0, a1);
  if (end - start < 0.5) return "";
  const [sx, sy] = polarToCartesian(cx, cy, r, start);
  const [ex, ey] = polarToCartesian(cx, cy, r, end);
  const large = end - start > 180 ? 1 : 0;
  return `M ${sx.toFixed(2)} ${sy.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`;
}

export function Knob(props: KnobProps) {
  const toNorm = (v: number): number => {
    const clamped = Math.max(props.min, Math.min(props.max, v));
    if (props.logarithmic && props.min > 0) {
      return Math.log(clamped / props.min) / Math.log(props.max / props.min);
    }
    return (clamped - props.min) / (props.max - props.min);
  };

  const fromNorm = (t: number): number => {
    const u = Math.max(0, Math.min(1, t));
    if (props.logarithmic && props.min > 0) {
      return props.min * Math.pow(props.max / props.min, u);
    }
    return props.min + u * (props.max - props.min);
  };

  const norm = () => toNorm(props.value);
  const angle = () => START_ANGLE + norm() * (END_ANGLE - START_ANGLE);
  const trackPath = describeArc(CX, CY, R, START_ANGLE, END_ANGLE);

  const activePath = () => {
    const cur = angle();
    if (props.bipolar) {
      return describeArc(CX, CY, R, 0, cur);
    }
    return describeArc(CX, CY, R, START_ANGLE, cur);
  };

  const pointerPos = () => polarToCartesian(CX, CY, 10, angle());

  let cleanupDrag: (() => void) | null = null;
  onCleanup(() => cleanupDrag?.());

  const handleMouseDown = (e: MouseEvent) => {
    if (props.disabled || e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startNorm = norm();

    const onMove = (ev: MouseEvent) => {
      const sensitivity = ev.shiftKey ? 700 : 160;
      const delta = (startY - ev.clientY) / sensitivity;
      props.onChange(fromNorm(startNorm + delta));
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
    const step = (e.shiftKey ? 0.008 : 0.025) * (e.deltaY < 0 ? 1 : -1);
    props.onChange(fromNorm(norm() + step));
  };

  return (
    <div
      class={`knob-wrap ${props.compact ? "compact" : ""} ${props.disabled ? "disabled" : ""}`}
      onMouseDown={handleMouseDown}
      onDblClick={() => !props.disabled && props.onChange(props.defaultValue)}
      onWheel={handleWheel}
      title={`${props.label}: drag up/down (Shift: fine, dbl-click: reset)`}
    >
      <svg class="knob-svg" viewBox="0 0 40 40" width={props.compact ? "24" : "36"} height={props.compact ? "24" : "36"}>
        <path d={trackPath} fill="none" stroke="#27272a" stroke-width="3" stroke-linecap="round" />
        <path
          d={activePath()}
          fill="none"
          stroke={props.disabled ? "#3f3f46" : props.color}
          stroke-width="3"
          stroke-linecap="round"
        />
        <circle cx={CX} cy={CY} r="10.5" fill="#18181d" stroke="#3f3f46" stroke-width="1.2" />
        <line
          x1={CX}
          y1={CY}
          x2={pointerPos()[0]}
          y2={pointerPos()[1]}
          stroke={props.disabled ? "#52525b" : "#f4f4f5"}
          stroke-width="1.8"
          stroke-linecap="round"
        />
      </svg>
      <div class="knob-text">
        {!props.compact && <span class="knob-label">{props.label}</span>}
        <span class="knob-val">{props.valueText}</span>
      </div>
    </div>
  );
}
