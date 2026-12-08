import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { MASTER_TRACK_ID } from "../audio/sab";
import { FX_PLUGIN_CATALOG, type FxPluginId, type ProjectController } from "../state/project";
import { Knob } from "./Knob";
import { VerticalFader } from "./VerticalFader";

export interface ConsoleTrackMeterRefs {
  peakL: HTMLDivElement;
  peakR: HTMLDivElement;
  rmsL: HTMLDivElement;
  rmsR: HTMLDivElement;
  holdL: HTMLDivElement;
  holdR: HTMLDivElement;
}

export interface ConsoleMasterMeterRefs extends ConsoleTrackMeterRefs {
  rmsReadout: HTMLSpanElement;
  peakReadout: HTMLSpanElement;
  clipBadge: HTMLButtonElement;
}

export interface MixerConsoleProps {
  project: ProjectController;
  onRegisterTrackMeters: (trackId: number, refs: ConsoleTrackMeterRefs | null) => void;
  onRegisterMasterMeters: (refs: ConsoleMasterMeterRefs | null) => void;
  onResetMasterClip: () => void;
}

function formatDb(db: number): string {
  if (db <= -59.5) return "-inf";
  return `${db >= 0 ? "+" : ""}${db.toFixed(1)}`;
}

function formatPan(pan: number): string {
  if (Math.abs(pan) < 0.02) return "C";
  const pct = Math.round(Math.abs(pan) * 100);
  return pan < 0 ? `L${pct}` : `R${pct}`;
}

function pluginShortName(id: FxPluginId): string {
  return FX_PLUGIN_CATALOG.find((p) => p.id === id)?.name ?? id;
}

interface MeterColumnProps {
  onReady: (refs: ConsoleTrackMeterRefs) => void;
  onDispose: () => void;
}

function VerticalStereoMeter(props: MeterColumnProps) {
  let peakL!: HTMLDivElement;
  let peakR!: HTMLDivElement;
  let rmsL!: HTMLDivElement;
  let rmsR!: HTMLDivElement;
  let holdL!: HTMLDivElement;
  let holdR!: HTMLDivElement;

  onMount(() => {
    props.onReady({ peakL, peakR, rmsL, rmsR, holdL, holdR });
    onCleanup(() => props.onDispose());
  });

  return (
    <div class="vmeter-stack" aria-hidden="true">
      <div class="vmeter-ch">
        <div class="vmeter-peak" ref={peakL} />
        <div class="vmeter-rms" ref={rmsL} />
        <div class="vmeter-hold" ref={holdL} />
      </div>
      <div class="vmeter-ch">
        <div class="vmeter-peak" ref={peakR} />
        <div class="vmeter-rms" ref={rmsR} />
        <div class="vmeter-hold" ref={holdR} />
      </div>
    </div>
  );
}

export function MixerConsole(props: MixerConsoleProps) {
  const [insertPopover, setInsertPopover] = createSignal<{
    targetId: number;
    left: number;
    bottom: number;
  } | null>(null);

  let masterPeakL!: HTMLDivElement;
  let masterPeakR!: HTMLDivElement;
  let masterRmsL!: HTMLDivElement;
  let masterRmsR!: HTMLDivElement;
  let masterHoldL!: HTMLDivElement;
  let masterHoldR!: HTMLDivElement;
  let masterRmsReadout!: HTMLSpanElement;
  let masterPeakReadout!: HTMLSpanElement;
  let masterClipBadge!: HTMLButtonElement;

  onMount(() => {
    props.onRegisterMasterMeters({
      peakL: masterPeakL,
      peakR: masterPeakR,
      rmsL: masterRmsL,
      rmsR: masterRmsR,
      holdL: masterHoldL,
      holdR: masterHoldR,
      rmsReadout: masterRmsReadout,
      peakReadout: masterPeakReadout,
      clipBadge: masterClipBadge,
    });

    const onWindowMouseDown = (e: MouseEvent) => {
      if (
        insertPopover() &&
        !(e.target instanceof Element && (e.target.closest(".mixer-fx-popover") || e.target.closest(".mixer-fx-add")))
      ) {
        setInsertPopover(null);
      }
    };
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && insertPopover()) {
        setInsertPopover(null);
      }
    };
    window.addEventListener("mousedown", onWindowMouseDown);
    window.addEventListener("keydown", onWindowKeyDown);
    onCleanup(() => {
      props.onRegisterMasterMeters(null);
      window.removeEventListener("mousedown", onWindowMouseDown);
      window.removeEventListener("keydown", onWindowKeyDown);
    });
  });

  const toggleInsertPopover = (targetId: number, e: MouseEvent) => {
    const cur = insertPopover();
    if (cur && cur.targetId === targetId) {
      setInsertPopover(null);
      return;
    }
    const btn = e.currentTarget as HTMLElement;
    const rect = btn.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - 196, rect.left));
    const bottom = Math.max(40, window.innerHeight - rect.top + 6);
    setInsertPopover({ targetId, left, bottom });
  };

  return (
    <section class="mixer-console" aria-label="Studio Console Mixer">
      <div class="mixer-strips">
        <For each={props.project.tracks}>
          {(track) => (
            <div class={`mixer-strip ${track.armed ? "armed" : ""}`}>
              <div class="mixer-strip-head">
                <span class="mixer-strip-dot" style={{ background: track.color }} />
                <span class="mixer-strip-name" title={track.name}>
                  {track.name}
                </span>
              </div>

              <div class="mixer-fx-stack">
                <For each={track.fxChain}>
                  {(pluginId) => {
                    const isOn = () => props.project.isFxPluginEnabled(track.id, pluginId);
                    return (
                      <div class={`mixer-fx-slot ${isOn() ? "on" : "bypassed"}`}>
                        <button
                          class={`mixer-fx-led ${isOn() ? "on" : ""}`}
                          title={isOn() ? `Bypass ${pluginShortName(pluginId)}` : `Enable ${pluginShortName(pluginId)}`}
                          onClick={() => props.project.toggleFxPluginEnabled(track.id, pluginId)}
                        />
                        <button
                          class="mixer-fx-name"
                          title={`Open ${pluginShortName(pluginId)}`}
                          onClick={() => props.project.openFxPlugin(track.id, pluginId)}
                        >
                          {pluginShortName(pluginId)}
                        </button>
                        <button
                          class="mixer-fx-remove"
                          title={`Remove ${pluginShortName(pluginId)}`}
                          onClick={() => props.project.removeFxPlugin(track.id, pluginId)}
                        >
                          ×
                        </button>
                      </div>
                    );
                  }}
                </For>
                <Show when={track.fxChain.length < FX_PLUGIN_CATALOG.length}>
                  <button
                    class="mixer-fx-add"
                    title="Insert FX Plugin"
                    onClick={(e) => toggleInsertPopover(track.id, e)}
                  >
                    + Insert
                  </button>
                </Show>
              </div>

              <div class="mixer-pan-row">
                <Knob
                  compact
                  bipolar
                  label="Pan"
                  value={track.pan}
                  min={-1}
                  max={1}
                  defaultValue={0}
                  valueText={formatPan(track.pan)}
                  color={track.color}
                  onChange={(v) => props.project.setTrackPan(track.id, Math.round(v * 50) / 50)}
                />
                <div class="mixer-rms-btns">
                  <button
                    class={`mini-btn rec-arm-btn ${track.armed ? "rec-arm-on" : ""}`}
                    title={track.armed ? "Disarm Track" : "Arm Track"}
                    onClick={() => void props.project.toggleTrackArm(track.id)}
                  >
                    R
                  </button>
                  <button
                    class={`mini-btn ${track.muted ? "mute-on" : ""}`}
                    title="Mute"
                    onClick={() => props.project.toggleTrackMute(track.id)}
                  >
                    M
                  </button>
                  <button
                    class={`mini-btn ${track.solo ? "solo-on" : ""}`}
                    title="Solo"
                    onClick={() => props.project.toggleTrackSolo(track.id)}
                  >
                    S
                  </button>
                </div>
              </div>

              <div class="mixer-fader-row">
                <div class="mixer-db-scale" aria-hidden="true">
                  <span>0</span>
                  <span>-12</span>
                  <span>-24</span>
                  <span>-48</span>
                </div>
                <VerticalFader
                  valueDb={track.gainDb}
                  accentColor={track.color}
                  ariaLabel={`${track.name} Volume`}
                  onChange={(db) => props.project.setTrackGainDb(track.id, db)}
                  onReset={() => props.project.setTrackGainDb(track.id, 0)}
                />
                <VerticalStereoMeter
                  onReady={(refs) => props.onRegisterTrackMeters(track.id, refs)}
                  onDispose={() => props.onRegisterTrackMeters(track.id, null)}
                />
              </div>

              <div
                class="mixer-db-pill"
                title="Track Gain (double-click to reset)"
                onDblClick={() => props.project.setTrackGainDb(track.id, 0)}
              >
                {formatDb(track.gainDb)} dB
              </div>
            </div>
          )}
        </For>
      </div>

      {/* Pinned Master Bus Strip */}
      <div class="mixer-master-strip">
        <div class="mixer-strip-head">
          <span class="mixer-master-title">MASTER BUS</span>
          <button
            ref={masterClipBadge}
            class="mixer-clip-badge"
            title="Master Peak Clip Indicator (click to clear)"
            onClick={() => props.onResetMasterClip()}
          >
            SAFE
          </button>
        </div>

        <div class="mixer-fx-stack master">
          <For each={props.project.masterFxChain()}>
            {(pluginId) => {
              const isOn = () => props.project.isFxPluginEnabled(MASTER_TRACK_ID, pluginId);
              return (
                <div class={`mixer-fx-slot ${isOn() ? "on" : "bypassed"}`}>
                  <button
                    class={`mixer-fx-led ${isOn() ? "on" : ""}`}
                    title={isOn() ? `Bypass ${pluginShortName(pluginId)}` : `Enable ${pluginShortName(pluginId)}`}
                    onClick={() => props.project.toggleFxPluginEnabled(MASTER_TRACK_ID, pluginId)}
                  />
                  <button
                    class="mixer-fx-name"
                    title={`Open Master ${pluginShortName(pluginId)}`}
                    onClick={() => props.project.openFxPlugin(MASTER_TRACK_ID, pluginId)}
                  >
                    {pluginShortName(pluginId)}
                  </button>
                  <button
                    class="mixer-fx-remove"
                    title={`Remove Master ${pluginShortName(pluginId)}`}
                    onClick={() => props.project.removeFxPlugin(MASTER_TRACK_ID, pluginId)}
                  >
                    ×
                  </button>
                </div>
              );
            }}
          </For>
          <Show when={props.project.masterFxChain().length < FX_PLUGIN_CATALOG.length}>
            <button
              class="mixer-fx-add"
              title="Insert Master FX"
              onClick={(e) => toggleInsertPopover(MASTER_TRACK_ID, e)}
            >
              + Insert
            </button>
          </Show>
        </div>

        <div class="mixer-master-body">
          <div class="mixer-master-lcd">
            <div class="mixer-lcd-block">
              <span class="mixer-lcd-label">RMS</span>
              <span class="mixer-lcd-val ok" ref={masterRmsReadout}>
                -inf
              </span>
            </div>
            <div class="mixer-lcd-block">
              <span class="mixer-lcd-label">PEAK HOLD</span>
              <span class="mixer-lcd-val" ref={masterPeakReadout}>
                -inf
              </span>
            </div>
            <div
              class="mixer-master-out"
              title="Master Output Gain (double-click to reset)"
              onDblClick={() => props.project.setMasterGainDb(0)}
            >
              OUT {formatDb(props.project.masterGainDb())} dB
            </div>
          </div>

          <div class="mixer-master-fader-col">
            <VerticalFader
              valueDb={props.project.masterGainDb()}
              accentColor="#f59e0b"
              ariaLabel="Master Output Gain"
              onChange={(db) => props.project.setMasterGainDb(db)}
              onReset={() => props.project.setMasterGainDb(0)}
            />
            <div class="vmeter-stack tall" aria-hidden="true">
              <div class="vmeter-ch">
                <div class="vmeter-peak" ref={masterPeakL} />
                <div class="vmeter-rms" ref={masterRmsL} />
                <div class="vmeter-hold" ref={masterHoldL} />
              </div>
              <div class="vmeter-ch">
                <div class="vmeter-peak" ref={masterPeakR} />
                <div class="vmeter-rms" ref={masterRmsR} />
                <div class="vmeter-hold" ref={masterHoldR} />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Fixed-position Insert FX Popover so it never clips inside horizontal scroll */}
      <Show when={insertPopover()}>
        {(pop) => {
          const chain = () => props.project.getFxChain(pop().targetId);
          return (
            <div
              class="mixer-fx-popover"
              style={{
                left: `${pop().left}px`,
                bottom: `${pop().bottom}px`,
              }}
            >
              <For each={FX_PLUGIN_CATALOG}>
                {(item) => {
                  const added = () => chain().includes(item.id);
                  return (
                    <button
                      class={`mixer-fx-option ${added() ? "added" : ""}`}
                      disabled={added()}
                      onClick={() => {
                        props.project.addFxPlugin(pop().targetId, item.id);
                        props.project.openFxPlugin(pop().targetId, item.id);
                        setInsertPopover(null);
                      }}
                    >
                      <span>{item.name}</span>
                      <span class="mixer-fx-cat">{added() ? "Added" : item.category}</span>
                    </button>
                  );
                }}
              </For>
            </div>
          );
        }}
      </Show>
    </section>
  );
}
