import { createEffect, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { AIR_PRESETS } from "../audio/airPresets";
import { COMP_PRESETS } from "../audio/compPresets";
import { DEESSER_PRESETS } from "../audio/deesserPresets";
import { EQ_PRESETS } from "../audio/eqMath";
import { LIMITER_PRESETS } from "../audio/limiterPresets";
import { MASTER_TRACK_ID } from "../audio/sab";
import { TUNE_PRESETS } from "../audio/tunePresets";
import type { AnalyzerMode } from "../render/EqRenderer";
import { FX_PLUGIN_CATALOG, type FxPluginId, type ProjectController } from "../state/project";
import { AutoTuneView } from "./AutoTuneView";
import { Cla2aView } from "./Cla2aView";
import { DeEsserView } from "./DeEsserView";
import { FreshAirView } from "./FreshAirView";
import { LimiterView } from "./LimiterView";
import { ProEqView } from "./ProEqView";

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

const MIN_WIN_W = 720;
const MIN_WIN_H = 320;

function pluginName(id: FxPluginId): string {
  return FX_PLUGIN_CATALOG.find((p) => p.id === id)?.name ?? id;
}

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
  const initW = Math.min(1020, Math.max(MIN_WIN_W, vw - 32));
  const initH = Math.min(440, Math.max(MIN_WIN_H, vh - 88));
  const cascade = (props.cascadeIndex % 6) * 28;
  const initX = Math.max(12, Math.min(vw - initW - 12, Math.round((vw - initW) * 0.55) + cascade));
  const initY = Math.max(54, Math.min(vh - initH - 32, Math.round((vh - initH) * 0.45) + cascade));

  const [winX, setWinX] = createSignal(initX);
  const [winY, setWinY] = createSignal(initY);
  const [winW, setWinW] = createSignal(initW);
  const [winH, setWinH] = createSignal(initH);

  const [activePlugin, setActivePlugin] = createSignal<FxPluginId | null>(null);
  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [rangeDb, setRangeDb] = createSignal<number>(12);
  const [analyzerMode, setAnalyzerMode] = createSignal<AnalyzerMode>("both");

  createEffect(() => {
    const req = props.project.fxPluginRequest();
    if (req && req.targetId === props.targetId) {
      setActivePlugin(req.pluginId);
    }
  });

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

    const onWindowMouseDown = (e: MouseEvent) => {
      if (
        addMenuOpen() &&
        !(e.target instanceof Element && (e.target.closest(".fx-add-popover") || e.target.closest(".fx-add-btn")))
      ) {
        setAddMenuOpen(false);
      }
    };

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && addMenuOpen()) {
        e.stopImmediatePropagation();
        setAddMenuOpen(false);
      }
    };

    window.addEventListener("resize", onResize);
    window.addEventListener("mousedown", onWindowMouseDown);
    window.addEventListener("keydown", onWindowKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("mousedown", onWindowMouseDown);
      window.removeEventListener("keydown", onWindowKeyDown, true);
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
        air: props.project.masterAir,
        tune: props.project.masterTune,
        limiter: props.project.masterLimiter,
        deesser: props.project.masterDeEsser,
        fxChain: props.project.masterFxChain(),
      };
    }
    const track = props.project.tracks.find((t) => t.id === props.targetId);
    return {
      name: track ? track.name : `Track ${props.targetId + 1}`,
      color: track ? track.color : "#38bdf8",
      eq: track?.eq ?? props.project.masterEq,
      comp: track?.comp ?? props.project.masterComp,
      air: track?.air ?? props.project.masterAir,
      tune: track?.tune ?? props.project.masterTune,
      limiter: track?.limiter ?? props.project.masterLimiter,
      deesser: track?.deesser ?? props.project.masterDeEsser,
      fxChain: track?.fxChain ?? [],
    };
  };

  const displayedPlugin = (): FxPluginId | null => {
    const chain = targetMeta().fxChain;
    const cur = activePlugin();
    if (cur && chain.includes(cur)) return cur;
    return chain[0] ?? null;
  };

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

  const isPluginEnabled = (pluginId: FxPluginId): boolean =>
    props.project.isFxPluginEnabled(props.targetId, pluginId);

  const togglePluginEnabled = (pluginId: FxPluginId) => {
    props.project.toggleFxPluginEnabled(props.targetId, pluginId);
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
          <Show when={displayedPlugin()}>
            {(p) => <span class="fx-title-plugin">{pluginName(p())}</span>}
          </Show>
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

      <div class="fx-body">
        <aside class="fx-sidebar">
          <div class="fx-sidebar-head">
            <span>FX CHAIN</span>
            <span class="fx-chain-count">{targetMeta().fxChain.length}</span>
          </div>

          <div class="fx-chain-list">
            <Show
              when={targetMeta().fxChain.length > 0}
              fallback={<div class="fx-chain-empty">No plugins added</div>}
            >
              <For each={targetMeta().fxChain}>
                {(pluginId, idx) => {
                  const isOn = () => isPluginEnabled(pluginId);
                  const label = pluginName(pluginId);
                  return (
                    <div
                      class={`fx-chain-item ${displayedPlugin() === pluginId ? "viewing" : ""} ${
                        props.project.isFxSlotSelected(props.targetId, pluginId) ? "selected" : ""
                      } ${isOn() ? "" : "bypassed"}`}
                      role="button"
                      tabindex="0"
                      onClick={() => {
                        setActivePlugin(pluginId);
                        props.project.selectFxSlot(props.targetId, pluginId);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setActivePlugin(pluginId);
                          props.project.selectFxSlot(props.targetId, pluginId);
                        }
                      }}
                    >
                      <button
                        class={`fx-led ${isOn() ? "on" : ""}`}
                        title={isOn() ? `Bypass ${label}` : `Enable ${label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          togglePluginEnabled(pluginId);
                        }}
                      />
                      <span class="fx-chain-name">{label}</span>
                      <div class="fx-chain-actions" onClick={(e) => e.stopPropagation()}>
                        <Show when={targetMeta().fxChain.length > 1}>
                          <button
                            class="mini-btn fx-slot-btn"
                            title="Move Up"
                            disabled={idx() === 0}
                            onClick={() => props.project.moveFxPlugin(props.targetId, pluginId, -1)}
                          >
                            ↑
                          </button>
                          <button
                            class="mini-btn fx-slot-btn"
                            title="Move Down"
                            disabled={idx() === targetMeta().fxChain.length - 1}
                            onClick={() => props.project.moveFxPlugin(props.targetId, pluginId, 1)}
                          >
                            ↓
                          </button>
                        </Show>
                        <button
                          class="mini-btn fx-slot-btn danger"
                          title="Remove Plugin (Del)"
                          onClick={() => props.project.removeFxPlugin(props.targetId, pluginId)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  );
                }}
              </For>
            </Show>
          </div>

          <div class="fx-sidebar-footer">
            <Show when={addMenuOpen()}>
              <div class="fx-add-popover">
                <For each={FX_PLUGIN_CATALOG}>
                  {(item) => {
                    const alreadyAdded = () => targetMeta().fxChain.includes(item.id);
                    return (
                      <button
                        class={`fx-add-option ${alreadyAdded() ? "added" : ""}`}
                        disabled={alreadyAdded()}
                        onClick={() => {
                          if (props.project.addFxPlugin(props.targetId, item.id)) {
                            setActivePlugin(item.id);
                          }
                          setAddMenuOpen(false);
                        }}
                      >
                        <div class="fx-add-meta">
                          <span class="fx-add-name">{item.name}</span>
                          <span class="fx-add-desc">{item.description}</span>
                        </div>
                        <span class="fx-add-tag">{alreadyAdded() ? "Added" : item.category}</span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>

            <button
              class="btn primary fx-add-btn"
              onClick={() => setAddMenuOpen((v) => !v)}
            >
              + Add Plugin
            </button>
          </div>
        </aside>

        <div
          class="fx-plugin-pane"
          onMouseDown={() => props.project.selection.clear("fx-slot")}
        >
          <Show
            when={displayedPlugin()}
            fallback={
              <div class="fx-empty-pane">
                <strong>No FX plugins loaded on {targetMeta().name}</strong>
                <span>Click "+ Add Plugin" on the left to insert Auto-Tune, Pro-EQ, Pro-DS De-Esser, CLA-2A, Fresh Air, or True-Peak Limiter.</span>
              </div>
            }
          >
            {(pluginAccessor) => {
              const pluginId = () => pluginAccessor();
              const isOn = () => isPluginEnabled(pluginId());
              const slotNum = () => targetMeta().fxChain.indexOf(pluginId()) + 1;

              return (
                <>
                  <header class="fx-header">
                    <div class="fx-plugin-tab active">
                      <button
                        class={`fx-led ${isOn() ? "on" : ""}`}
                        title={isOn() ? `Bypass ${pluginName(pluginId())}` : `Enable ${pluginName(pluginId())}`}
                        onClick={() => togglePluginEnabled(pluginId())}
                      />
                      <span>{pluginName(pluginId())}</span>
                    </div>

                    <Switch>
                      <Match when={pluginId() === "eq"}>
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
                              <button
                                class={`fx-seg-btn ${rangeDb() === r ? "active" : ""}`}
                                onClick={() => setRangeDb(r)}
                              >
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
                            onInput={(e) =>
                              props.project.setEqOutputGainDb(props.targetId, Number.parseFloat(e.currentTarget.value))
                            }
                            onDblClick={() => props.project.setEqOutputGainDb(props.targetId, 0)}
                          />
                          <span class="control-val">
                            {targetMeta().eq.outputGainDb >= 0
                              ? `+${targetMeta().eq.outputGainDb.toFixed(1)}`
                              : targetMeta().eq.outputGainDb.toFixed(1)}
                          </span>
                        </div>
                      </Match>

                      <Match when={pluginId() === "comp"}>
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

                        <span class="fx-slot-badge">
                          Slot {slotNum()} of {targetMeta().fxChain.length}
                        </span>
                      </Match>

                      <Match when={pluginId() === "air"}>
                        <select
                          class="fx-select"
                          aria-label="Fresh Air Preset"
                          value=""
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            if (val) {
                              props.project.applyAirPreset(props.targetId, val);
                              e.currentTarget.value = "";
                              e.currentTarget.blur();
                            }
                          }}
                        >
                          <option value="" disabled>
                            Presets...
                          </option>
                          <For each={AIR_PRESETS}>{(p) => <option value={p.name}>{p.name}</option>}</For>
                        </select>

                        <div class="spacer" />

                        <span class="fx-slot-badge">
                          Slot {slotNum()} of {targetMeta().fxChain.length}
                        </span>
                      </Match>

                      <Match when={pluginId() === "tune"}>
                        <select
                          class="fx-select"
                          aria-label="Auto-Tune Preset"
                          value=""
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            if (val) {
                              props.project.applyTunePreset(props.targetId, val);
                              e.currentTarget.value = "";
                              e.currentTarget.blur();
                            }
                          }}
                        >
                          <option value="" disabled>
                            Presets...
                          </option>
                          <For each={TUNE_PRESETS}>{(p) => <option value={p.name}>{p.name}</option>}</For>
                        </select>

                        <div class="spacer" />

                        <span class="fx-slot-badge">
                          Slot {slotNum()} of {targetMeta().fxChain.length}
                        </span>
                      </Match>

                      <Match when={pluginId() === "limiter"}>
                        <select
                          class="fx-select"
                          aria-label="Limiter Preset"
                          value=""
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            if (val) {
                              props.project.applyLimiterPreset(props.targetId, val);
                              e.currentTarget.value = "";
                              e.currentTarget.blur();
                            }
                          }}
                        >
                          <option value="" disabled>
                            Presets...
                          </option>
                          <For each={LIMITER_PRESETS}>{(p) => <option value={p.name}>{p.name}</option>}</For>
                        </select>

                        <div class="spacer" />

                        <span class="fx-slot-badge">
                          Slot {slotNum()} of {targetMeta().fxChain.length}
                        </span>
                      </Match>

                      <Match when={pluginId() === "deesser"}>
                        <select
                          class="fx-select"
                          aria-label="De-Esser Preset"
                          value=""
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            if (val) {
                              props.project.applyDeEsserPreset(props.targetId, val);
                              e.currentTarget.value = "";
                              e.currentTarget.blur();
                            }
                          }}
                        >
                          <option value="" disabled>
                            Presets...
                          </option>
                          <For each={DEESSER_PRESETS}>{(p) => <option value={p.name}>{p.name}</option>}</For>
                        </select>

                        <div class="spacer" />

                        <span class="fx-slot-badge">
                          Slot {slotNum()} of {targetMeta().fxChain.length}
                        </span>
                      </Match>
                    </Switch>
                  </header>

                  <Switch>
                    <Match when={pluginId() === "eq"}>
                      <ProEqView
                        project={props.project}
                        targetId={props.targetId}
                        eq={targetMeta().eq}
                        rangeDb={rangeDb()}
                        analyzerMode={props.isFocused ? analyzerMode() : "off"}
                        onRegisterRenderTick={(tick) => props.onRegisterRenderTick(props.targetId, tick)}
                      />
                    </Match>
                    <Match when={pluginId() === "comp"}>
                      <Cla2aView
                        project={props.project}
                        targetId={props.targetId}
                        comp={targetMeta().comp}
                        onRegisterRenderTick={(tick) => props.onRegisterRenderTick(props.targetId, tick)}
                      />
                    </Match>
                    <Match when={pluginId() === "air"}>
                      <FreshAirView
                        project={props.project}
                        targetId={props.targetId}
                        air={targetMeta().air}
                        onRegisterRenderTick={(tick) => props.onRegisterRenderTick(props.targetId, tick)}
                      />
                    </Match>
                    <Match when={pluginId() === "tune"}>
                      <AutoTuneView
                        project={props.project}
                        targetId={props.targetId}
                        tune={targetMeta().tune}
                        onRegisterRenderTick={(tick) => props.onRegisterRenderTick(props.targetId, tick)}
                      />
                    </Match>
                    <Match when={pluginId() === "limiter"}>
                      <LimiterView
                        project={props.project}
                        targetId={props.targetId}
                        limiter={targetMeta().limiter}
                        onRegisterRenderTick={(tick) => props.onRegisterRenderTick(props.targetId, tick)}
                      />
                    </Match>
                    <Match when={pluginId() === "deesser"}>
                      <DeEsserView
                        project={props.project}
                        targetId={props.targetId}
                        deesser={targetMeta().deesser}
                        onRegisterRenderTick={(tick) => props.onRegisterRenderTick(props.targetId, tick)}
                      />
                    </Match>
                  </Switch>
                </>
              );
            }}
          </Show>
        </div>
      </div>

      <div class="fx-resize-handle" title="Resize FX Window" onMouseDown={handleResizeMouseDown} />
    </section>
  );
}
