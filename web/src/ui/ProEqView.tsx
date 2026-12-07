import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import {
  BAND_COLORS,
  bandUsesGain,
  bandUsesSlope,
  dbToNorm,
  EqFilterType,
  EqSlope,
  FILTER_TYPE_META,
  formatFreq,
  freqToNorm,
  MAX_EQ_BANDS,
  normToDb,
  normToFreq,
  type EqBandState,
  type TrackEqState,
} from "../audio/eqMath";
import { EqRenderer, type AnalyzerMode } from "../render/EqRenderer";
import type { ProjectController } from "../state/project";
import { Knob } from "./Knob";

const FREQ_AXIS_LABELS: readonly { hz: number; text: string }[] = [
  { hz: 30, text: "30" },
  { hz: 50, text: "50" },
  { hz: 100, text: "100" },
  { hz: 200, text: "200" },
  { hz: 500, text: "500" },
  { hz: 1000, text: "1k" },
  { hz: 2000, text: "2k" },
  { hz: 5000, text: "5k" },
  { hz: 10_000, text: "10k" },
];

function FilterShapeIcon(props: { type: EqFilterType }) {
  const path = () => {
    switch (props.type) {
      case EqFilterType.Bell:
        return "M 2 11 C 5 11 6 4 9 4 C 12 4 13 11 16 11";
      case EqFilterType.LowShelf:
        return "M 2 5 L 6 5 C 8 5 10 10 12 10 L 16 10";
      case EqFilterType.HighShelf:
        return "M 2 10 L 6 10 C 8 10 10 5 12 5 L 16 5";
      case EqFilterType.LowCut:
        return "M 2 12 C 5 12 7 5 10 5 L 16 5";
      case EqFilterType.HighCut:
        return "M 2 5 L 8 5 C 11 5 13 12 16 12";
      case EqFilterType.Notch:
        return "M 2 5 L 6 5 L 9 12 L 12 5 L 16 5";
      case EqFilterType.BandPass:
        return "M 2 12 L 6 12 L 9 4 L 12 12 L 16 12";
    }
  };
  return (
    <svg viewBox="0 0 18 15" width="16" height="13" aria-hidden="true">
      <path d={path()} fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export interface ProEqViewProps {
  project: ProjectController;
  targetId: number;
  eq: TrackEqState;
  rangeDb: number;
  analyzerMode: AnalyzerMode;
  onRegisterRenderTick: (tick: (() => void) | null) => void;
}

export function ProEqView(props: ProEqViewProps) {
  const [stageW, setStageW] = createSignal(800);
  const [stageH, setStageH] = createSignal(220);
  const [hoveredBandIdx, setHoveredBandIdx] = createSignal<number | null>(null);
  const [draggingBandIdx, setDraggingBandIdx] = createSignal<number | null>(null);

  let stageEl: HTMLDivElement | undefined;
  let canvasEl: HTMLCanvasElement | undefined;
  let renderer: EqRenderer | null = null;

  let activeDrag: {
    bandIdx: number;
    startX: number;
    startY: number;
    origFreq: number;
    origGain: number;
    origQ: number;
    usesGain: boolean;
  } | null = null;

  const enabledBands = createMemo(() => props.eq.bands.filter((b) => b.enabled));
  const selectedBandIdx = () => props.project.selectedEqBand(props.targetId);

  const selectedBand = createMemo<EqBandState | undefined>(() => {
    const sel = selectedBandIdx();
    if (sel === null) return undefined;
    const b = props.eq.bands[sel];
    return b?.enabled ? b : undefined;
  });

  const inspectedBand = createMemo<EqBandState | undefined>(() => {
    const idx = draggingBandIdx() ?? hoveredBandIdx() ?? selectedBandIdx();
    if (idx === null) return undefined;
    const b = props.eq.bands[idx];
    return b?.enabled ? b : undefined;
  });

  onMount(() => {
    if (!canvasEl || !stageEl) return;
    const eqRenderer = new EqRenderer(canvasEl);
    renderer = eqRenderer;
    void eqRenderer.init();

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        setStageW(rect.width);
        setStageH(rect.height);
      }
    });
    ro.observe(stageEl);

    const tick = () => {
      eqRenderer.render(
        props.project.audio.telemetry,
        props.eq,
        props.project.audio.sampleRate,
        selectedBandIdx(),
        hoveredBandIdx(),
        props.rangeDb,
        props.analyzerMode,
      );
    };
    props.onRegisterRenderTick(tick);

    const onMouseMove = (e: MouseEvent) => {
      if (!activeDrag) return;
      if (!props.eq.bands[activeDrag.bandIdx]?.enabled) {
        activeDrag = null;
        setDraggingBandIdx(null);
        return;
      }
      const w = Math.max(100, stageW());
      const h = Math.max(80, stageH());
      const fine = e.shiftKey ? 0.2 : 1.0;
      const dxNorm = ((e.clientX - activeDrag.startX) / w) * fine;
      const dyNorm = ((e.clientY - activeDrag.startY) / h) * fine;

      const origU = freqToNorm(activeDrag.origFreq);
      const nextFreq = normToFreq(origU + dxNorm);

      if (activeDrag.usesGain) {
        const nextGain = Math.max(-30, Math.min(30, activeDrag.origGain - dyNorm * 2 * props.rangeDb));
        props.project.setEqBand(props.targetId, activeDrag.bandIdx, {
          freqHz: nextFreq,
          gainDb: Math.round(nextGain * 10) / 10,
        });
      } else {
        const qFactor = Math.exp(-dyNorm * 3.0);
        const nextQ = Math.max(0.1, Math.min(18.0, activeDrag.origQ * qFactor));
        props.project.setEqBand(props.targetId, activeDrag.bandIdx, {
          freqHz: nextFreq,
          q: Math.round(nextQ * 100) / 100,
        });
      }
    };

    const onMouseUp = () => {
      if (activeDrag) {
        activeDrag = null;
        setDraggingBandIdx(null);
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);

    onCleanup(() => {
      props.onRegisterRenderTick(null);
      ro.disconnect();
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      renderer?.destroy();
      renderer = null;
    });
  });

  const bandPos = (b: EqBandState): { x: number; y: number } => {
    const w = stageW();
    const h = stageH();
    const x = freqToNorm(b.freqHz) * w;
    const displayDb = bandUsesGain(b.filterType) ? b.gainDb : 0;
    const y = Math.max(10, Math.min(h - 10, dbToNorm(displayDb, props.rangeDb) * h));
    return { x, y };
  };

  const handleStageDblClick = (e: MouseEvent) => {
    if (!stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    const u = (e.clientX - rect.left) / Math.max(1, rect.width);
    const v = (e.clientY - rect.top) / Math.max(1, rect.height);
    const freq = normToFreq(u);
    const gain = Math.max(-24, Math.min(24, Math.round(normToDb(v, props.rangeDb) * 10) / 10));

    let type = EqFilterType.Bell;
    let slope = EqSlope.Db12;
    let setGain = gain;
    if (freq < 45 && Math.abs(gain) < 3.5) {
      type = EqFilterType.LowCut;
      slope = EqSlope.Db24;
      setGain = 0;
    } else if (freq > 15_000 && Math.abs(gain) < 3.5) {
      type = EqFilterType.HighCut;
      slope = EqSlope.Db24;
      setGain = 0;
    }

    const idx = props.project.createEqBand(props.targetId, freq, setGain, type, Math.SQRT1_2, slope);
    if (idx !== null) {
      props.project.selectEqBand(props.targetId, idx);
    }
  };

  const handleStageMouseDown = (e: MouseEvent) => {
    if (e.button === 0) {
      props.project.selection.clear();
    }
  };

  const handleBandMouseDown = (b: EqBandState, e: MouseEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    props.project.selectEqBand(props.targetId, b.index);
    setDraggingBandIdx(b.index);
    activeDrag = {
      bandIdx: b.index,
      startX: e.clientX,
      startY: e.clientY,
      origFreq: b.freqHz,
      origGain: b.gainDb,
      origQ: b.q,
      usesGain: bandUsesGain(b.filterType),
    };
  };

  const handleStageWheel = (e: WheelEvent) => {
    const targetBand = hoveredBandIdx() ?? selectedBandIdx();
    if (targetBand === null) return;
    const band = props.eq.bands[targetBand];
    if (!band || !band.enabled) return;
    e.preventDefault();
    const mult = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    const nextQ = Math.max(0.1, Math.min(18.0, band.q * mult));
    props.project.setEqBand(props.targetId, band.index, { q: Math.round(nextQ * 100) / 100 });
  };

  const dbAxisTicks = createMemo(() => {
    const r = props.rangeDb;
    const step = r <= 12 ? 6 : 12;
    const ticks: number[] = [];
    for (let db = r - step; db >= -r + step; db -= step) {
      ticks.push(db);
    }
    return ticks;
  });

  const handleAddBandClick = () => {
    const count = enabledBands().length;
    const defaultFreqs = [100, 350, 1000, 3200, 8000, 60, 500, 12000];
    const f = defaultFreqs[count % defaultFreqs.length] ?? 1000;
    const idx = props.project.createEqBand(props.targetId, f, 0, EqFilterType.Bell, 1.0);
    if (idx !== null) props.project.selectEqBand(props.targetId, idx);
  };

  return (
    <div class="eq-view">
      <div
        class="eq-stage"
        ref={stageEl}
        onMouseDown={handleStageMouseDown}
        onDblClick={handleStageDblClick}
        onWheel={handleStageWheel}
      >
        <canvas class="eq-canvas" ref={canvasEl} />

        <svg class="eq-overlay" viewBox={`0 0 ${stageW()} ${stageH()}`}>
          {/* Frequency axis labels */}
          <For each={FREQ_AXIS_LABELS}>
            {(item) => (
              <text
                class="eq-axis-label"
                x={freqToNorm(item.hz) * stageW() + 3}
                y={stageH() - 5}
              >
                {item.text}
              </text>
            )}
          </For>

          {/* dB axis labels */}
          <For each={dbAxisTicks()}>
            {(db) => (
              <text
                class="eq-axis-label eq-axis-db"
                x={stageW() - 6}
                y={dbToNorm(db, props.rangeDb) * stageH() - 3}
                text-anchor="end"
              >
                {db > 0 ? `+${db}` : `${db}`}
              </text>
            )}
          </For>

          {/* Empty state guidance */}
          <Show when={enabledBands().length === 0}>
            <text
              class="eq-empty-hint"
              x={stageW() * 0.5}
              y={stageH() * 0.5 - 12}
              text-anchor="middle"
            >
              Double-click anywhere to add an EQ band · or choose a preset above
            </text>
          </Show>

          {/* Band node stems & handles */}
          <For each={enabledBands()}>
            {(band) => {
              const pos = () => bandPos(band);
              const color = BAND_COLORS[band.index % BAND_COLORS.length]!;
              const isSelected = () => selectedBandIdx() === band.index;
              const isHovered = () => hoveredBandIdx() === band.index;
              const zeroY = () => dbToNorm(0, props.rangeDb) * stageH();

              return (
                <g
                  class={`eq-node ${band.bypassed ? "bypassed" : ""} ${isSelected() ? "selected" : ""}`}
                  onMouseEnter={() => setHoveredBandIdx(band.index)}
                  onMouseLeave={() => setHoveredBandIdx((cur) => (cur === band.index ? null : cur))}
                  onMouseDown={(e) => handleBandMouseDown(band, e)}
                  onDblClick={(e) => {
                    e.stopPropagation();
                    props.project.setEqBand(props.targetId, band.index, { bypassed: !band.bypassed });
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    props.project.deleteEqBand(props.targetId, band.index);
                  }}
                >
                  <Show when={isSelected() || isHovered()}>
                    <line
                      x1={pos().x}
                      y1={pos().y}
                      x2={pos().x}
                      y2={zeroY()}
                      stroke={color}
                      stroke-width="1"
                      stroke-dasharray="3 3"
                      opacity="0.55"
                    />
                  </Show>
                  <Show when={isSelected()}>
                    <circle
                      cx={pos().x}
                      cy={pos().y}
                      r="14"
                      fill="none"
                      stroke={color}
                      stroke-width="1.5"
                      opacity="0.55"
                    />
                  </Show>
                  <circle
                    cx={pos().x}
                    cy={pos().y}
                    r={isSelected() || isHovered() ? 10 : 8.5}
                    fill={band.bypassed ? "#1f2937" : color}
                    stroke="#0a0c11"
                    stroke-width="2"
                  />
                  <text
                    x={pos().x}
                    y={pos().y + 3.5}
                    text-anchor="middle"
                    class="eq-node-num"
                    fill={band.bypassed ? "#9ca3af" : "#090b10"}
                  >
                    {band.index + 1}
                  </text>
                </g>
              );
            }}
          </For>
        </svg>

        {/* Live floating tooltip for hovered / dragged band */}
        <Show when={inspectedBand()}>
          {(b) => {
            const pos = () => bandPos(b());
            const leftPx = () => Math.max(8, Math.min(stageW() - 180, pos().x + 16));
            const topPx = () => Math.max(8, Math.min(stageH() - 36, pos().y - 28));
            const color = () => BAND_COLORS[b().index % BAND_COLORS.length]!;
            return (
              <div class="eq-tooltip" style={{ left: `${leftPx()}px`, top: `${topPx()}px`, "border-color": color() }}>
                <span class="eq-tip-dot" style={{ background: color() }} />
                <span>{formatFreq(b().freqHz)}</span>
                <Show when={bandUsesGain(b().filterType)}>
                  <span>{b().gainDb >= 0 ? `+${b().gainDb.toFixed(1)}` : b().gainDb.toFixed(1)} dB</span>
                </Show>
                <span>Q {b().q.toFixed(2)}</span>
              </div>
            );
          }}
        </Show>
      </div>

      {/* Bottom FabFilter-style Band Inspector Bar */}
      <div class="eq-band-bar">
        <div class="eq-band-pills">
          <For each={enabledBands()}>
            {(band) => {
              const color = BAND_COLORS[band.index % BAND_COLORS.length]!;
              return (
                <button
                  class={`band-pill ${selectedBandIdx() === band.index ? "selected" : ""} ${
                    band.bypassed ? "bypassed" : ""
                  }`}
                  style={{ "--band-col": color }}
                  onClick={() => props.project.selectEqBand(props.targetId, band.index)}
                  title={`Band ${band.index + 1}: ${formatFreq(band.freqHz)}`}
                >
                  <span class="band-pill-dot" style={{ background: color }} />
                  <span>{band.index + 1}</span>
                </button>
              );
            }}
          </For>
          <Show when={enabledBands().length < MAX_EQ_BANDS}>
            <button class="band-pill add" title="Add EQ Band" onClick={handleAddBandClick}>
              +
            </button>
          </Show>
        </div>

        <Show
          when={selectedBand()}
          fallback={
            <div class="eq-bar-hint">
              Click or double-click curve to add/select a band · Drag node · Scroll for Q · Del or Right-click to delete
            </div>
          }
        >
          {(bandAccessor) => {
            const b = () => bandAccessor();
            const color = () => BAND_COLORS[b().index % BAND_COLORS.length]!;
            const usesGain = () => bandUsesGain(b().filterType);
            const usesSlope = () => bandUsesSlope(b().filterType);
            return (
              <div class="eq-inspector">
                <button
                  class={`mini-btn eq-power-btn ${!b().bypassed ? "on" : ""}`}
                  title={b().bypassed ? "Enable Band" : "Bypass Band"}
                  onClick={() => props.project.setEqBand(props.targetId, b().index, { bypassed: !b().bypassed })}
                >
                  {b().bypassed ? "Off" : "On"}
                </button>

                <div class="eq-shapes">
                  <For each={FILTER_TYPE_META}>
                    {(meta) => (
                      <button
                        class={`eq-shape-btn ${b().filterType === meta.type ? "active" : ""}`}
                        title={meta.label}
                        onClick={() => props.project.setEqBand(props.targetId, b().index, { filterType: meta.type })}
                      >
                        <FilterShapeIcon type={meta.type} />
                      </button>
                    )}
                  </For>
                </div>

                <div class={`eq-slope-group ${usesSlope() ? "" : "disabled"}`}>
                  <button
                    class={`slope-btn ${b().slope === EqSlope.Db12 ? "active" : ""}`}
                    disabled={!usesSlope()}
                    title="12 dB/oct"
                    onClick={() => props.project.setEqBand(props.targetId, b().index, { slope: EqSlope.Db12 })}
                  >
                    12
                  </button>
                  <button
                    class={`slope-btn ${b().slope === EqSlope.Db24 ? "active" : ""}`}
                    disabled={!usesSlope()}
                    title="24 dB/oct"
                    onClick={() => props.project.setEqBand(props.targetId, b().index, { slope: EqSlope.Db24 })}
                  >
                    24
                  </button>
                </div>

                <div class="eq-knobs">
                  <Knob
                    label="FREQ"
                    value={b().freqHz}
                    min={20}
                    max={20_000}
                    defaultValue={1000}
                    logarithmic
                    valueText={formatFreq(b().freqHz)}
                    color={color()}
                    onChange={(v) => props.project.setEqBand(props.targetId, b().index, { freqHz: v })}
                  />
                  <Knob
                    label="GAIN"
                    value={usesGain() ? b().gainDb : 0}
                    min={-30}
                    max={30}
                    defaultValue={0}
                    bipolar
                    disabled={!usesGain()}
                    valueText={usesGain() ? `${b().gainDb >= 0 ? "+" : ""}${b().gainDb.toFixed(1)} dB` : "—"}
                    color={color()}
                    onChange={(v) =>
                      props.project.setEqBand(props.targetId, b().index, { gainDb: Math.round(v * 10) / 10 })
                    }
                  />
                  <Knob
                    label="Q"
                    value={b().q}
                    min={0.1}
                    max={18.0}
                    defaultValue={Math.SQRT1_2}
                    logarithmic
                    valueText={b().q.toFixed(2)}
                    color={color()}
                    onChange={(v) => props.project.setEqBand(props.targetId, b().index, { q: Math.round(v * 100) / 100 })}
                  />
                </div>

                <button
                  class="mini-btn"
                  title="Delete Band (Del / Right-click)"
                  onClick={() => props.project.deleteEqBand(props.targetId, b().index)}
                >
                  ×
                </button>
              </div>
            );
          }}
        </Show>
      </div>
    </div>
  );
}
