import { createSignal, For, Show } from "solid-js";
import { EQ_PRESETS } from "../audio/eqMath";
import { MASTER_TRACK_ID } from "../audio/sab";
import type { AnalyzerMode } from "../render/EqRenderer";
import type { ProjectController } from "../state/project";
import { ProEqView } from "./ProEqView";

export interface FxPanelProps {
  project: ProjectController;
  targetId: number;
  onRegisterRenderTick: (tick: (() => void) | null) => void;
}

const DB_RANGES = [12, 24, 30] as const;
const ANALYZER_MODES: readonly { id: AnalyzerMode; label: string }[] = [
  { id: "both", label: "Pre+Post" },
  { id: "post", label: "Post" },
  { id: "pre", label: "Pre" },
  { id: "off", label: "Off" },
];

export function FxPanel(props: FxPanelProps) {
  const [rangeDb, setRangeDb] = createSignal<number>(12);
  const [analyzerMode, setAnalyzerMode] = createSignal<AnalyzerMode>("both");
  const [selectedBandIdx, setSelectedBandIdx] = createSignal<number | null>(null);

  const targetMeta = () => {
    if (props.targetId === MASTER_TRACK_ID) {
      return { name: "MASTER BUS", color: "#f5c542", eq: props.project.masterEq };
    }
    const track = props.project.tracks.find((t) => t.id === props.targetId);
    return {
      name: track ? track.name : `Track ${props.targetId + 1}`,
      color: track ? track.color : "#38bdf8",
      eq: track?.eq ?? props.project.masterEq,
    };
  };

  return (
    <section class="fx-panel" aria-label="FX Rack">
      <header class="fx-header">
        <div class="fx-target-badge">
          <span class="fx-target-dot" style={{ background: targetMeta().color }} />
          <span class="fx-target-name">{targetMeta().name}</span>
        </div>

        <div class="fx-plugin-tab active">
          <button
            class={`fx-led ${targetMeta().eq.enabled ? "on" : ""}`}
            title={targetMeta().eq.enabled ? "Bypass Pro-EQ" : "Enable Pro-EQ"}
            onClick={() => props.project.setEqEnabled(props.targetId, !targetMeta().eq.enabled)}
          />
          <span>Pro-EQ</span>
        </div>

        <select
          class="fx-select"
          aria-label="EQ Preset"
          value=""
          onChange={(e) => {
            const val = e.currentTarget.value;
            if (val) {
              const firstIdx = props.project.applyEqPreset(props.targetId, val);
              setSelectedBandIdx(firstIdx);
              e.currentTarget.value = "";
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

        <button class="mini-btn" title="Close FX Rack (Esc)" onClick={() => props.project.closeFx()}>
          ×
        </button>
      </header>

      <Show when={targetMeta().eq}>
        {(eqAccessor) => (
          <ProEqView
            project={props.project}
            targetId={props.targetId}
            eq={eqAccessor()}
            rangeDb={rangeDb()}
            analyzerMode={analyzerMode()}
            selectedBandIdx={selectedBandIdx()}
            onSelectBand={setSelectedBandIdx}
            onRegisterRenderTick={props.onRegisterRenderTick}
          />
        )}
      </Show>
    </section>
  );
}
