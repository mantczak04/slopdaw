import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { COMP_PRESETS } from "../audio/compPresets";
import { EQ_PRESETS } from "../audio/eqMath";
import { MASTER_TRACK_ID } from "../audio/sab";
import type { AnalyzerMode } from "../render/EqRenderer";
import type { ProjectController } from "../state/project";
import { Cla2aView } from "./Cla2aView";
import { ProEqView } from "./ProEqView";

type FxPluginId = "eq" | "comp";

export interface FxPanelProps {
  project: ProjectController;
  targetId: number;
  zIndex: number;
  isFocused: boolean;
  cascadeIndex: number;
  onRegisterRenderTick: (targetId: number, tick: (() => void) | null) => void;
}

const DB_RANGES = [12, 24, 30] as const;
const ANALYZER_MODES: readonly { id: AnalyzerMode; label: string }[] = [
  { id: "both", label: "Pre+Post" },
  { id: "post", label: "Post" },
  { id: "pre", label: "Pre" },
  { id: "off", label: "Off" },
];

const MIN_WIN_W = 620;
const MIN_WIN_H = 310;

function clampPos(x: number, y: number, w: number, h: number): [number, number] {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 720;
  const clampedX = Math.max(120 - w, Math.min(vw - 120, x));
  const clampedY = Math.max(4, Math.min(vh - Math.min(36, h), y));
  return [clampedX, clampedY];
}

export function FxPanel(props: FxPanelProps) {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 720;
  const initW = Math.min(860, Math.max(MIN_WIN_W, vw - 48));
  const initH = Math.min(430, Math.max(MIN_WIN_H, vh - 96));
  const cascade = (props.cascadeIndex % 6) * 28;
  const initX = Math.max(12, Math.min(vw - initW - 12, Math.round((vw - initW) * 0.55) + cascade));
  const initY = Math.max(54, Math.min(vh - initH - 32, Math.round((vh - initH) * 0.45) + cascade));

  const [winX, setWinX] = createSignal(initX);
  const [winY, setWinY] = createSignal(initY);
  const [winW, setWinW] = createSignal(initW);
  const [winH, setWinH] = createSignal(initH);

  const [activePlugin, setActivePlugin] = createSignal<FxPluginId>("eq");
  const [rangeDb, setRangeDb] = createSignal<number>(12);
  const [analyzerMode, setAnalyzerMode] = createSignal<AnalyzerMode>("both");

  let cleanupWindowAction: (() => void) | null = null;

  onMount(() => {
    const onResize = () => {
      const nextW = Math.min(winW(), Math.max(MIN_WIN_W, window.innerWidth - 16));
      const nextH = Math.min(winH(), Math.max(MIN_WIN_H, window.innerHeight - 16));
      setWinW(nextW);
      setWinH(nextH);
      const [cx, cy] = clampPos(winX(), winY(), nextW, nextH);
      setWinX(cx);
      setWinY(cy);
    };
    window.addEventListener("resize", onResize);
    onCleanup(() => {
      window.removeEventListener("resize", onResize);
      cleanupWindowAction?.();
    });
  });

  const targetMeta = () => {
    if (props.targetId === MASTER_TRACK_ID) {
      return {
        name: "MASTER BUS",
        color: "#f5c542",
        eq: props.project.masterEq,
        comp: props.project.masterComp,
        compBeforeEq: props.project.masterCompBeforeEq(),
      };
    }
    const track = props.project.tracks.find((t) => t.id === props.targetId);
    return {
      name: track ? track.name : `Track ${props.targetId + 1}`,
      color: track ? track.color : "#38bdf8",
      eq: track?.eq ?? props.project.masterEq,
      comp: track?.comp ?? props.project.masterComp,
      compBeforeEq: track?.compBeforeEq ?? false,
    };
  };

  const orderedPlugins = (): readonly FxPluginId[] =>
    targetMeta().compBeforeEq ? ["comp", "eq"] : ["eq", "comp"];

  const handleTitleMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    props.project.focusFx(props.targetId);
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = winX();
    const origY = winY();

    const onMove = (ev: MouseEvent) => {
      const [cx, cy] = clampPos(origX + (ev.clientX - startX), origY + (ev.clientY - startY), winW(), winH());
      setWinX(cx);
      setWinY(cy);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      cleanupWindowAction = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    cleanupWindowAction = onUp;
  };

  const handleResizeMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    props.project.focusFx(props.targetId);
    const startX = e.clientX;
    const startY = e.clientY;
    const origW = winW();
    const origH = winH();

    const onMove = (ev: MouseEvent) => {
      const maxW = Math.max(MIN_WIN_W, window.innerWidth - winX() - 8);
      const maxH = Math.max(MIN_WIN_H, window.innerHeight - winY() - 8);
      setWinW(Math.max(MIN_WIN_W, Math.min(maxW, origW + (ev.clientX - startX))));
      setWinH(Math.max(MIN_WIN_H, Math.min(maxH, origH + (ev.clientY - startY))));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      cleanupWindowAction = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    cleanupWindowAction = onUp;
  };

  return (
    <section
      class={`fx-window ${props.isFocused ? "focused" : ""}`}
      aria-label={`FX: ${targetMeta().name}`}
      style={{
        left: `${winX()}px`,
        top: `${winY()}px`,
        width: `${winW()}px`,
        height: `${winH()}px`,
        "z-index": props.zIndex,
      }}
      onMouseDown={() => props.project.focusFx(props.targetId)}
    >
      <div class="fx-titlebar" onMouseDown={handleTitleMouseDown}>
        <div class="fx-target-badge">
          <span class="fx-target-dot" style={{ background: targetMeta().color }} />
          <span class="fx-target-name">FX: {targetMeta().name}</span>
          <span class="fx-title-plugin">{activePlugin() === "eq" ? "Pro-EQ" : "CLA-2A"}</span>
        </div>

        <button
          class="mini-btn fx-close-btn"
          title="Close FX Window (Esc)"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => props.project.closeFx(props.targetId)}
        >
          ×
        </button>
      </div>

      <header class="fx-header">
        <div class="fx-chain-tabs">
          <For each={orderedPlugins()}>
            {(pluginId, idx) => {
              const isEq = pluginId === "eq";
              const isOn = () => (isEq ? targetMeta().eq.enabled : targetMeta().comp.enabled);
              const label = isEq ? "Pro-EQ" : "CLA-2A";
              return (
                <>
                  {idx() === 1 && (
                    <button
                      class="mini-btn fx-order-btn"
                      title={`Signal order: ${targetMeta().compBeforeEq ? "CLA-2A -> Pro-EQ" : "Pro-EQ -> CLA-2A"} (click to swap)`}
                      onClick={() => props.project.toggleFxOrder(props.targetId)}
                    >
                      ⇄
                    </button>
                  )}
                  <div
                    class={`fx-plugin-tab ${activePlugin() === pluginId ? "active" : ""}`}
                    onClick={() => setActivePlugin(pluginId)}
                    role="button"
                    tabindex="0"
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setActivePlugin(pluginId);
                      }
                    }}
                  >
                    <button
                      class={`fx-led ${isOn() ? "on" : ""}`}
                      title={isOn() ? `Bypass ${label}` : `Enable ${label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isEq) {
                          props.project.setEqEnabled(props.targetId, !targetMeta().eq.enabled);
                        } else {
                          props.project.setCompParams(props.targetId, { enabled: !targetMeta().comp.enabled });
                        }
                      }}
                    />
                    <span>{label}</span>
                  </div>
                </>
              );
            }}
          </For>
        </div>

        <Show
          when={activePlugin() === "eq"}
          fallback={
            <>
              <select
                class="fx-select"
                aria-label="CLA-2A Preset"
                value=""
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  if (val) {
                    props.project.applyCompPreset(props.targetId, val);
                    e.currentTarget.value = "";
                    e.currentTarget.blur();
                  }
                }}
              >
                <option value="" disabled>
                  Presets...
                </option>
                <For each={COMP_PRESETS}>{(p) => <option value={p.name}>{p.name}</option>}</For>
              </select>

              <div class="spacer" />

              <span class="fx-chain-order-badge" title="Active FX Signal Flow">
                {targetMeta().compBeforeEq ? "CLA-2A → Pro-EQ" : "Pro-EQ → CLA-2A"}
              </span>
            </>
          }
        >
          <select
            class="fx-select"
            aria-label="EQ Preset"
            value=""
            onChange={(e) => {
              const val = e.currentTarget.value;
              if (val) {
                props.project.applyEqPreset(props.targetId, val);
                e.currentTarget.value = "";
                e.currentTarget.blur();
              }
            }}
          >
            <option value="" disabled>
              Presets...
            </option>
            <For each={EQ_PRESETS}>{(p) => <option value={p.name}>{p.name}</option>}</For>
          </select>

          <div class="fx-seg-group" title="Spectrum Analyzer Mode">
            <For each={ANALYZER_MODES}>
              {(m) => (
                <button
                  class={`fx-seg-btn ${analyzerMode() === m.id ? "active" : ""}`}
                  onClick={() => setAnalyzerMode(m.id)}
                >
                  {m.label}
                </button>
              )}
            </For>
          </div>

          <div class="fx-seg-group" title="Display dB Range">
            <For each={DB_RANGES}>
              {(r) => (
                <button class={`fx-seg-btn ${rangeDb() === r ? "active" : ""}`} onClick={() => setRangeDb(r)}>
                  ±{r}
                </button>
              )}
            </For>
          </div>

          <div class="spacer" />

          <div class="fx-output-gain" title="EQ Output Trim (double-click to reset)">
            <span class="fx-out-label">OUT</span>
            <input
              class="slider-sm"
              type="range"
              min="-24"
              max="24"
              step="0.5"
              value={targetMeta().eq.outputGainDb}
              onInput={(e) => props.project.setEqOutputGainDb(props.targetId, Number.parseFloat(e.currentTarget.value))}
              onDblClick={() => props.project.setEqOutputGainDb(props.targetId, 0)}
            />
            <span class="control-val">
              {targetMeta().eq.outputGainDb >= 0
                ? `+${targetMeta().eq.outputGainDb.toFixed(1)}`
                : targetMeta().eq.outputGainDb.toFixed(1)}
            </span>
          </div>
        </Show>
      </header>

      <Show
        when={activePlugin() === "eq"}
        fallback={
          <Cla2aView
            project={props.project}
            targetId={props.targetId}
            comp={targetMeta().comp}
            onRegisterRenderTick={(tick) => props.onRegisterRenderTick(props.targetId, tick)}
          />
        }
      >
        <ProEqView
          project={props.project}
          targetId={props.targetId}
          eq={targetMeta().eq}
          rangeDb={rangeDb()}
          analyzerMode={props.isFocused ? analyzerMode() : "off"}
          onRegisterRenderTick={(tick) => props.onRegisterRenderTick(props.targetId, tick)}
        />
      </Show>

      <div class="fx-resize-handle" title="Resize FX Window" onMouseDown={handleResizeMouseDown} />
    </section>
  );
}
