import { onCleanup } from "solid-js";

const FADER_KNOTS: readonly { db: number; norm: number }[] = [
  { db: -60, norm: 0.0 },
  { db: -48, norm: 0.1 },
  { db: -24, norm: 0.3 },
  { db: -12, norm: 0.52 },
  { db: -6, norm: 0.65 },
  { db: 0, norm: 0.78 },
  { db: 6, norm: 1.0 },
];

export function dbToFaderNorm(db: number): number {
  const first = FADER_KNOTS[0]!;
  const last = FADER_KNOTS[FADER_KNOTS.length - 1]!;
  if (db <= first.db) return first.norm;
  if (db >= last.db) return last.norm;
  for (let i = 0; i < FADER_KNOTS.length - 1; i++) {
    const a = FADER_KNOTS[i]!;
    const b = FADER_KNOTS[i + 1]!;
    if (db >= a.db && db <= b.db) {
      const t = (db - a.db) / (b.db - a.db);
      return a.norm + t * (b.norm - a.norm);
    }
  }
  return first.norm;
}

export function faderNormToDb(norm: number): number {
  const u = Math.max(0, Math.min(1, norm));
  const first = FADER_KNOTS[0]!;
  const last = FADER_KNOTS[FADER_KNOTS.length - 1]!;
  if (u <= first.norm) return first.db;
  if (u >= last.norm) return last.db;
  for (let i = 0; i < FADER_KNOTS.length - 1; i++) {
    const a = FADER_KNOTS[i]!;
    const b = FADER_KNOTS[i + 1]!;
    if (u >= a.norm && u <= b.norm) {
      const t = (u - a.norm) / (b.norm - a.norm);
      return a.db + t * (b.db - a.db);
    }
  }
  return 0;
}

function roundDb(db: number): number {
  return Math.max(-60, Math.min(6, Math.round(db * 2) / 2));
}

export interface VerticalFaderProps {
  valueDb: number;
  accentColor: string;
  ariaLabel: string;
  onChange: (db: number) => void;
  onReset?: () => void;
}

export function VerticalFader(props: VerticalFaderProps) {
  let trackEl: HTMLDivElement | undefined;
  let cleanupDrag: (() => void) | null = null;
  onCleanup(() => cleanupDrag?.());

  const norm = () => dbToFaderNorm(props.valueDb);

  const handleMouseDown = (e: MouseEvent) => {
    if (e.button !== 0 || !trackEl) return;
    e.preventDefault();
    const rect = trackEl.getBoundingClientRect();
    const height = Math.max(24, rect.height);
    const pointerNorm = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / height));
    const currentNorm = norm();
    let startNorm = currentNorm;
    if (Math.abs(pointerNorm - currentNorm) > 0.08) {
      startNorm = pointerNorm;
      props.onChange(roundDb(faderNormToDb(pointerNorm)));
    }
    const startY = e.clientY;

    const onMove = (ev: MouseEvent) => {
      const sens = ev.shiftKey ? height * 3.5 : height;
      const delta = (startY - ev.clientY) / sens;
      props.onChange(roundDb(faderNormToDb(startNorm + delta)));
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
    e.preventDefault();
    const step = (e.shiftKey ? 0.008 : 0.025) * (e.deltaY < 0 ? 1 : -1);
    props.onChange(roundDb(faderNormToDb(norm() + step)));
  };

  const handleDblClick = () => {
    if (props.onReset) props.onReset();
    else props.onChange(0);
  };

  return (
    <div
      ref={trackEl}
      class="vfader-track"
      role="slider"
      tabindex="0"
      aria-label={props.ariaLabel}
      aria-valuemin={-60}
      aria-valuemax={6}
      aria-valuenow={props.valueDb}
      title={`${props.ariaLabel}: drag up/down (Shift: fine, dbl-click: 0 dB)`}
      onMouseDown={handleMouseDown}
      onWheel={handleWheel}
      onDblClick={handleDblClick}
      onKeyDown={(e) => {
        if (e.key === "ArrowUp") {
          e.preventDefault();
          props.onChange(roundDb(props.valueDb + (e.shiftKey ? 0.5 : 1.5)));
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          props.onChange(roundDb(props.valueDb - (e.shiftKey ? 0.5 : 1.5)));
        }
      }}
    >
      <div class="vfader-unity-tick" title="0 dB Unity" />
      <div class="vfader-slot">
        <div
          class="vfader-fill"
          style={{
            height: `${(norm() * 100).toFixed(1)}%`,
            background: props.accentColor,
          }}
        />
      </div>
      <div class="vfader-cap" style={{ bottom: `calc(${(norm() * 100).toFixed(2)}% - 7px)` }}>
        <div class="vfader-cap-slit" style={{ background: props.accentColor }} />
      </div>
    </div>
  );
}
