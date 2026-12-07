import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { MicChannelMode } from "./audio/AudioEngineClient";
import {
  MASTER_TRACK_ID,
  readTelemetryMicClip,
  readTelemetryMicPeakL,
  readTelemetryMicPeakR,
  readTelemetryPlayhead,
  readTelemetryPlaying,
  TELEMETRY_HEADER,
} from "./audio/sab";
import { TimelineRenderer, TRACK_HEIGHT_PX } from "./render/TimelineRenderer";
import { ProjectController, type ClipState } from "./state/project";
import { FxPanel } from "./ui/FxPanel";
import "./ui/styles.css";

function formatDb(db: number): string {
  if (db <= -59.5) return "-inf";
  return `${db >= 0 ? "+" : ""}${db.toFixed(1)}`;
}

function formatPan(pan: number): string {
  if (Math.abs(pan) < 0.02) return "C";
  const pct = Math.round(Math.abs(pan) * 100);
  return pan < 0 ? `L${pct}` : `R${pct}`;
}

function formatTimeBarBeat(sample: number, sr: number, bpm: number): string {
  const sec = sample / sr;
  const mins = Math.floor(sec / 60);
  const remSec = sec - mins * 60;
  const beats = (sec * bpm) / 60;
  const bar = Math.floor(beats / 4) + 1;
  const beat = Math.floor(beats % 4) + 1;
  return `${String(mins).padStart(2, "0")}:${remSec.toFixed(2).padStart(5, "0")} | ${bar}.${beat}`;
}

function isTextEditingTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) {
    return !["range", "button", "checkbox", "radio", "submit", "reset", "color", "file"].includes(target.type);
  }
  return false;
}

export default function App() {
  const project = new ProjectController();

  const [scrollSamples, setScrollSamples] = createSignal(0);
  const [samplesPerPixel, setSamplesPerPixel] = createSignal(600);
  const [rendererBackend, setRendererBackend] = createSignal<string>("Init...");
  const [draggingFiles, setDraggingFiles] = createSignal(false);
  const [rulerWidth, setRulerWidth] = createSignal(900);
  const [clipMenu, setClipMenu] = createSignal<{
    x: number;
    y: number;
    trackId: number;
    clipId: number;
    clipName: string;
  } | null>(null);

  let canvasEl: HTMLCanvasElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;
  let timeReadoutEl: HTMLDivElement | undefined;
  let masterMeterL: HTMLDivElement | undefined;
  let masterMeterR: HTMLDivElement | undefined;
  let micMeterL: HTMLDivElement | undefined;
  let micMeterR: HTMLDivElement | undefined;
  let micClipEl: HTMLButtonElement | undefined;
  let micClipLatched = false;
  const trackMeterL = new Map<number, HTMLDivElement>();
  const trackMeterR = new Map<number, HTMLDivElement>();

  let dragClip: {
    trackId: number;
    clipId: number;
    startMouseX: number;
    origStartSample: number;
    moved: boolean;
  } | null = null;
  let scrubbingRuler = false;
  const eqRenderTicks = new Map<number, () => void>();

  const hasAnyClips = createMemo(() => project.tracks.some((t) => t.clips.length > 0));

  const rulerTicks = createMemo(() => {
    const sr = project.audio.sampleRate;
    const bpm = project.bpm();
    const spp = samplesPerPixel();
    const scroll = scrollSamples();
    const width = rulerWidth();
    const samplesPerBar = ((sr * 60) / bpm) * 4;
    const firstBar = Math.max(0, Math.floor(scroll / samplesPerBar));
    const lastBar = Math.ceil((scroll + width * spp) / samplesPerBar);
    const barPx = samplesPerBar / spp;
    const step = barPx < 44 ? Math.ceil(44 / Math.max(1, barPx)) : 1;

    const ticks: { bar: number; leftPx: number }[] = [];
    for (let bar = firstBar; bar <= lastBar; bar++) {
      if (bar % step !== 0) continue;
      const leftPx = (bar * samplesPerBar - scroll) / spp;
      if (leftPx >= -40 && leftPx <= width + 40) {
        ticks.push({ bar: bar + 1, leftPx });
      }
    }
    return ticks;
  });

  onMount(() => {
    if (!canvasEl) return;
    const renderer = new TimelineRenderer(canvasEl);
    let rafId = 0;
    let alive = true;

    void renderer.init().then((backend) => {
      if (alive) setRendererBackend(backend);
    });

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setRulerWidth(entry.contentRect.width);
    });
    resizeObserver.observe(canvasEl);

    const frame = () => {
      if (!alive) return;
      const tel = project.audio.telemetry;
      const playhead = readTelemetryPlayhead(tel);
      const isPlaying = readTelemetryPlaying(tel);

      // Update playhead readout & meters directly on DOM nodes (zero SolidJS reactivity in rAF)
      if (timeReadoutEl) {
        timeReadoutEl.textContent = formatTimeBarBeat(playhead, project.audio.sampleRate, project.bpm());
      }
      if (masterMeterL) {
        const v = Math.min(1, tel[3] ?? 0);
        masterMeterL.style.transform = `scaleX(${v})`;
      }
      if (masterMeterR) {
        const v = Math.min(1, tel[4] ?? 0);
        masterMeterR.style.transform = `scaleX(${v})`;
      }
      if (micMeterL) {
        micMeterL.style.transform = `scaleX(${Math.min(1, readTelemetryMicPeakL(tel))})`;
      }
      if (micMeterR) {
        micMeterR.style.transform = `scaleX(${Math.min(1, readTelemetryMicPeakR(tel))})`;
      }
      if (micClipEl) {
        if (readTelemetryMicClip(tel)) {
          micClipLatched = true;
        }
        micClipEl.classList.toggle("clipped", micClipLatched);
      }
      for (const [trackId, elL] of trackMeterL) {
        const base = TELEMETRY_HEADER + trackId * 4;
        elL.style.transform = `scaleX(${Math.min(1, tel[base] ?? 0)})`;
        const elR = trackMeterR.get(trackId);
        if (elR) elR.style.transform = `scaleX(${Math.min(1, tel[base + 1] ?? 0)})`;
      }
      if (isPlaying !== project.playing()) {
        // Keep UI button synced if engine state changed
        project.setPlayingUi(isPlaying);
      }

      renderer.render(
        {
          scrollSamples: scrollSamples(),
          samplesPerPixel: samplesPerPixel(),
          sampleRate: project.audio.sampleRate,
          bpm: project.bpm(),
          playheadSample: playhead,
          loopEnabled: project.loopEnabled(),
          loopStartSample: project.loopStartSample(),
          loopEndSample: project.loopEndSample(),
          selectedClipId: project.selectedClipId(),
        },
        project.tracks,
        (assetId) => project.assets.get(assetId)?.peaks,
        project.getLiveRecPreview(),
      );

      for (const tick of eqRenderTicks.values()) {
        tick();
      }

      rafId = requestAnimationFrame(frame);
    };
    rafId = requestAnimationFrame(frame);

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const keyLower = e.key.toLowerCase();
        if (keyLower === "z" || keyLower === "y") {
          if (isTextEditingTarget(e.target)) return;
          e.preventDefault();
          const changed = e.shiftKey || keyLower === "y" ? project.redo() : project.undo();
          if (changed) {
            dragClip = null;
            setClipMenu(null);
          }
          return;
        }
      }

      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        void project.togglePlay();
      } else if (e.code === "Enter" || e.code === "Home") {
        e.preventDefault();
        void project.stopAndReturnToZero();
      } else if (e.key === "l" || e.key === "L") {
        project.toggleLoop();
      } else if (e.key === "c" || e.key === "C") {
        project.toggleMetronome();
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        void project.toggleRecord();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (project.selection.removeSelected()) {
          e.preventDefault();
          dragClip = null;
          setClipMenu(null);
        }
      } else if (e.key === "Escape") {
        if (clipMenu()) {
          setClipMenu(null);
        } else if (project.focusedFxTarget() !== null) {
          project.closeFx();
        } else {
          project.selection.clear();
        }
      }
    };

    const onWindowMouseDown = (e: MouseEvent) => {
      project.history.setPointerActive(true);
      if (clipMenu() && !(e.target instanceof Element && e.target.closest(".clip-context-menu"))) {
        setClipMenu(null);
      }
    };

    const onWindowMouseMove = (e: MouseEvent) => {
      if (scrubbingRuler && canvasEl) {
        const rect = canvasEl.getBoundingClientRect();
        const x = Math.max(0, e.clientX - rect.left);
        void project.seek(scrollSamples() + x * samplesPerPixel());
      } else if (dragClip) {
        const dx = e.clientX - dragClip.startMouseX;
        if (!dragClip.moved && Math.abs(dx) < 3) return;
        dragClip.moved = true;
        if (canvasEl) canvasEl.style.cursor = "grabbing";
        const deltaSamples = dx * samplesPerPixel();
        project.moveClip(dragClip.trackId, dragClip.clipId, dragClip.origStartSample + deltaSamples);
      }
    };

    const onWindowMouseUp = () => {
      project.history.setPointerActive(false);
      if (dragClip && canvasEl) {
        canvasEl.style.cursor = "grab";
      }
      scrubbingRuler = false;
      dragClip = null;
    };

    const onWindowBlur = () => {
      project.history.setPointerActive(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onWindowMouseDown);
    window.addEventListener("mousemove", onWindowMouseMove);
    window.addEventListener("mouseup", onWindowMouseUp);
    window.addEventListener("blur", onWindowBlur);

    onCleanup(() => {
      alive = false;
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onWindowMouseDown);
      window.removeEventListener("mousemove", onWindowMouseMove);
      window.removeEventListener("mouseup", onWindowMouseUp);
      window.removeEventListener("blur", onWindowBlur);
    });
  });

  const getTimelineCoords = (clientX: number, clientY: number): { trackIdx: number; sample: number } | null => {
    if (!canvasEl) return null;
    const rect = canvasEl.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    return {
      trackIdx: Math.floor(y / TRACK_HEIGHT_PX),
      sample: scrollSamples() + x * samplesPerPixel(),
    };
  };

  const findClipAt = (trackIdx: number, sample: number): { trackId: number; clip: ClipState } | null => {
    const track = project.tracks[trackIdx];
    if (!track) return null;
    for (let i = track.clips.length - 1; i >= 0; i--) {
      const clip = track.clips[i]!;
      if (sample >= clip.startSample && sample <= clip.startSample + clip.lengthSamples) {
        return { trackId: track.id, clip };
      }
    }
    return null;
  };

  const handleRulerMouseDown = (e: MouseEvent) => {
    if (!canvasEl) return;
    scrubbingRuler = true;
    const rect = canvasEl.getBoundingClientRect();
    const x = Math.max(0, e.clientX - rect.left);
    void project.seek(scrollSamples() + x * samplesPerPixel());
  };

  const handleCanvasMouseDown = (e: MouseEvent) => {
    if (e.button !== 0 || !canvasEl) return;
    setClipMenu(null);
    canvasEl.focus({ preventScroll: true });
    const coords = getTimelineCoords(e.clientX, e.clientY);
    if (!coords) return;

    const hit = findClipAt(coords.trackIdx, coords.sample);
    if (hit) {
      project.selectClip(hit.trackId, hit.clip.id);
      dragClip = {
        trackId: hit.trackId,
        clipId: hit.clip.id,
        startMouseX: e.clientX,
        origStartSample: hit.clip.startSample,
        moved: false,
      };
      return;
    }

    project.selection.clear();
    void project.seek(coords.sample);
  };

  const handleCanvasMouseMove = (e: MouseEvent) => {
    if (dragClip || scrubbingRuler || !canvasEl) return;
    const coords = getTimelineCoords(e.clientX, e.clientY);
    const hit = coords ? findClipAt(coords.trackIdx, coords.sample) : null;
    canvasEl.style.cursor = hit ? "grab" : "";
  };

  const handleCanvasContextMenu = (e: MouseEvent) => {
    const coords = getTimelineCoords(e.clientX, e.clientY);
    const hit = coords ? findClipAt(coords.trackIdx, coords.sample) : null;
    if (!hit) {
      setClipMenu(null);
      return;
    }
    e.preventDefault();
    project.selectClip(hit.trackId, hit.clip.id);
    canvasEl?.focus({ preventScroll: true });
    const menuW = 190;
    const menuH = 68;
    const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX));
    const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY));
    setClipMenu({ x, y, trackId: hit.trackId, clipId: hit.clip.id, clipName: hit.clip.name });
  };

  const handleTimelineWheel = (e: WheelEvent) => {
    e.preventDefault();
    setClipMenu(null);
    if (e.ctrlKey || e.metaKey) {
      const factor = e.deltaY > 0 ? 1.18 : 1 / 1.18;
      const rect = canvasEl?.getBoundingClientRect();
      const cursorX = rect ? Math.max(0, e.clientX - rect.left) : 0;
      const prevSpp = samplesPerPixel();
      const nextSpp = Math.max(16, Math.min(20_000, prevSpp * factor));
      const anchorSample = scrollSamples() + cursorX * prevSpp;
      setSamplesPerPixel(nextSpp);
      setScrollSamples(Math.max(0, anchorSample - cursorX * nextSpp));
    } else {
      const deltaPx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      setScrollSamples((s) => Math.max(0, s + deltaPx * samplesPerPixel()));
    }
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    setDraggingFiles(false);
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;

    let targetTrackId: number | undefined;
    let startSample = 0;
    if (canvasEl) {
      const rect = canvasEl.getBoundingClientRect();
      const x = Math.max(0, e.clientX - rect.left);
      const y = e.clientY - rect.top;
      const trackIdx = Math.floor(y / TRACK_HEIGHT_PX);
      targetTrackId = project.tracks[trackIdx]?.id;
      startSample = Math.max(0, Math.round(scrollSamples() + x * samplesPerPixel()));
    }
    void project.importFiles(files, targetTrackId, startSample);
  };

  return (
    <div class="daw-shell">
      <header class="transport-bar">
        <div class="brand">
          <span>SLOPDAW</span>
          <span class="brand-ver">v0.1</span>
        </div>

        <div class="btn-group">
          <button class="btn" title="Stop & Return to Zero (Enter)" onClick={() => void project.stopAndReturnToZero()}>
            |&lt;
          </button>
          <button
            class={`btn ${project.playing() ? "playing" : ""}`}
            title="Play / Pause (Space)"
            onClick={() => void project.togglePlay()}
          >
            {project.playing() ? "Pause" : "Play"}
          </button>
          <button
            class={`btn rec-btn ${project.recording() ? "recording" : ""}`}
            title="Record / Stop (R)"
            onClick={() => void project.toggleRecord()}
          >
            {project.recording() ? "● Stop Rec" : "● Rec"}
          </button>
          <button
            class={`btn ${project.loopEnabled() ? "active" : ""}`}
            title="Toggle Loop (L)"
            onClick={() => project.toggleLoop()}
          >
            Loop
          </button>
          <button
            class={`btn ${project.metronome() ? "active" : ""}`}
            title="Toggle Metronome (C)"
            onClick={() => project.toggleMetronome()}
          >
            Click
          </button>
        </div>

        <div class="btn-group">
          <button
            class="btn"
            disabled={!project.history.canUndo()}
            title={project.history.undoLabel() ? `Undo ${project.history.undoLabel()} (Ctrl+Z)` : "Undo (Ctrl+Z)"}
            onClick={() => project.undo()}
          >
            ↶
          </button>
          <button
            class="btn"
            disabled={!project.history.canRedo()}
            title={project.history.redoLabel() ? `Redo ${project.history.redoLabel()} (Ctrl+Shift+Z)` : "Redo (Ctrl+Shift+Z)"}
            onClick={() => project.redo()}
          >
            ↷
          </button>
        </div>

        <div class="time-readout" ref={timeReadoutEl}>
          00:00.00 | 1.1
        </div>

        <div class="bpm-box">
          <label for="bpm-input">BPM</label>
          <input
            id="bpm-input"
            class="bpm-input"
            type="number"
            min="20"
            max="300"
            step="1"
            value={project.bpm()}
            onInput={(e) => {
              const val = Number.parseFloat(e.currentTarget.value);
              if (Number.isFinite(val)) project.setBpm(val);
            }}
          />
        </div>

        <div class="btn-group">
          <button class="btn primary" onClick={() => void project.loadDemoBeat()}>
            Demo Beat
          </button>
          <button class="btn" onClick={() => fileInputEl?.click()}>
            Import Audio
          </button>
          <input
            ref={fileInputEl}
            type="file"
            accept="audio/*"
            multiple
            style={{ display: "none" }}
            onChange={(e) => {
              if (e.currentTarget.files && e.currentTarget.files.length > 0) {
                void project.importFiles(e.currentTarget.files);
                e.currentTarget.value = "";
              }
            }}
          />
        </div>

        <div class="spacer" />

        <div class="master-strip">
          <button
            class={`mini-btn fx-btn ${project.hasActiveFx(project.masterFxChain(), project.masterEq, project.masterComp, project.masterAir, project.masterTune) ? "fx-has-active" : ""} ${
              project.isFxOpen(MASTER_TRACK_ID) ? "fx-open" : ""
            }`}
            title="Master Bus FX (Auto-Tune · Pro-EQ · CLA-2A · Fresh Air)"
            onClick={() => project.toggleFx(MASTER_TRACK_ID)}
          >
            FX
          </button>
          <span class="master-label">MASTER</span>
          <input
            class="slider-md"
            type="range"
            min="-60"
            max="6"
            step="0.5"
            value={project.masterGainDb()}
            onInput={(e) => project.setMasterGainDb(Number.parseFloat(e.currentTarget.value))}
            onDblClick={() => project.setMasterGainDb(0)}
          />
          <span class="control-val">{formatDb(project.masterGainDb())}</span>
          <div class="meter-stack">
            <div class="meter-track">
              <div class="meter-fill" ref={masterMeterL} />
            </div>
            <div class="meter-track">
              <div class="meter-fill" ref={masterMeterR} />
            </div>
          </div>
        </div>
      </header>

      <Show when={project.armedTrack()}>
        {(track) => (
          <div class="mic-bar">
            <span class="mic-armed-pill">
              <span class="mic-armed-dot" />
              REC · {track().name}
            </span>

            <select
              class="mic-select"
              aria-label="Microphone Input Device"
              value={project.selectedMicId()}
              disabled={project.recording()}
              onChange={(e) => void project.setMicDevice(e.currentTarget.value)}
            >
              <option value="">Default Microphone</option>
              <For each={project.micDevices()}>
                {(dev) => <option value={dev.deviceId}>{dev.label}</option>}
              </For>
            </select>

            <select
              class="mic-select mic-ch-select"
              aria-label="Input Channel Mode"
              value={String(project.micChannelMode())}
              onChange={(e) => project.setMicChannelMode(Number(e.currentTarget.value) as MicChannelMode)}
            >
              <option value="0">Ch 1 (Mono)</option>
              <option value="1">Ch 2 (Mono)</option>
              <option value="2">Stereo (1+2)</option>
            </select>

            <div class="mic-gain-box" title="Input Gain Trim (double-click to reset)">
              <span class="mic-label">IN GAIN</span>
              <input
                class="slider-sm"
                type="range"
                min="-24"
                max="24"
                step="0.5"
                value={project.micGainDb()}
                onInput={(e) => project.setMicGainDb(Number.parseFloat(e.currentTarget.value))}
                onDblClick={() => project.setMicGainDb(0)}
              />
              <span class="control-val">{formatDb(project.micGainDb())}</span>
            </div>

            <div class="mic-meter-box">
              <div class="mic-meter-stack">
                <div class="meter-track">
                  <div
                    class="meter-fill"
                    ref={(el) => {
                      micMeterL = el;
                      onCleanup(() => {
                        micMeterL = undefined;
                      });
                    }}
                  />
                </div>
                <div class="meter-track">
                  <div
                    class="meter-fill"
                    ref={(el) => {
                      micMeterR = el;
                      onCleanup(() => {
                        micMeterR = undefined;
                      });
                    }}
                  />
                </div>
              </div>
              <button
                class="mic-clip-led"
                title="Input Clip Indicator (click to reset)"
                ref={(el) => {
                  micClipEl = el;
                  micClipLatched = false;
                  onCleanup(() => {
                    micClipEl = undefined;
                    micClipLatched = false;
                  });
                }}
                onClick={() => {
                  micClipLatched = false;
                  micClipEl?.classList.remove("clipped");
                }}
              >
                CLIP
              </button>
            </div>

            <button
              class={`btn mic-mon-btn ${project.monitoring() ? "mon-on" : ""}`}
              title="Toggle Live Input Monitoring (use headphones to avoid feedback)"
              onClick={() => project.toggleMonitoring()}
            >
              {project.monitoring() ? "Mon: On" : "Mon: Off"}
            </button>

            <div class="spacer" />

            <div
              class="mic-lat-box"
              title={`Manual latency offset on top of auto WebAudio latency (~${Math.round(project.audio.getAutoLatencySeconds() * 1000)} ms)`}
            >
              <label for="lat-offset-input">Lat (ms)</label>
              <input
                id="lat-offset-input"
                class="lat-input"
                type="number"
                min="-100"
                max="200"
                step="1"
                value={project.latencyOffsetMs()}
                onInput={(e) => {
                  const val = Number.parseFloat(e.currentTarget.value);
                  if (Number.isFinite(val)) project.setLatencyOffsetMs(val);
                }}
              />
            </div>
          </div>
        )}
      </Show>

      <div class="workspace">
        <aside class="track-sidebar">
          <div class="sidebar-ruler-spacer">
            <span>TRACKS ({project.tracks.length})</span>
            <span>VOL / PAN</span>
          </div>
          <For each={project.tracks}>
            {(track) => (
              <div class={`track-header ${track.armed ? "armed" : ""}`}>
                <div class="track-color-bar" style={{ background: track.color }} />
                <div class="track-top-row">
                  <input
                    class="track-name-input"
                    value={track.name}
                    onInput={(e) => project.renameTrack(track.id, e.currentTarget.value)}
                  />
                  <button
                    class={`mini-btn rec-arm-btn ${track.armed ? "rec-arm-on" : ""}`}
                    title={track.armed ? "Disarm Track" : "Arm Track for Mic Recording"}
                    onClick={() => void project.toggleTrackArm(track.id)}
                  >
                    R
                  </button>
                  <button
                    class={`mini-btn fx-btn ${project.hasActiveFx(track.fxChain, track.eq, track.comp, track.air, track.tune) ? "fx-has-active" : ""} ${
                      project.isFxOpen(track.id) ? "fx-open" : ""
                    }`}
                    title="Track FX (Auto-Tune · Pro-EQ · CLA-2A · Fresh Air)"
                    onClick={() => project.toggleFx(track.id)}
                  >
                    FX
                  </button>
                  <button
                    class={`mini-btn ${track.muted ? "mute-on" : ""}`}
                    title="Mute"
                    onClick={() => project.toggleTrackMute(track.id)}
                  >
                    M
                  </button>
                  <button
                    class={`mini-btn ${track.solo ? "solo-on" : ""}`}
                    title="Solo"
                    onClick={() => project.toggleTrackSolo(track.id)}
                  >
                    S
                  </button>
                  <button class="mini-btn" title="Remove Track" onClick={() => project.removeTrack(track.id)}>
                    x
                  </button>
                </div>

                <div class="track-controls-row">
                  <div class="control-pair">
                    <input
                      class="slider-sm"
                      type="range"
                      min="-60"
                      max="6"
                      step="0.5"
                      value={track.gainDb}
                      onInput={(e) => project.setTrackGainDb(track.id, Number.parseFloat(e.currentTarget.value))}
                      onDblClick={() => project.setTrackGainDb(track.id, 0)}
                    />
                    <span class="control-val">{formatDb(track.gainDb)}</span>
                  </div>
                  <div class="control-pair">
                    <input
                      class="slider-sm"
                      type="range"
                      min="-1"
                      max="1"
                      step="0.02"
                      value={track.pan}
                      onInput={(e) => project.setTrackPan(track.id, Number.parseFloat(e.currentTarget.value))}
                      onDblClick={() => project.setTrackPan(track.id, 0)}
                    />
                    <span class="control-val">{formatPan(track.pan)}</span>
                  </div>
                </div>

                <div class="meter-stack" style={{ width: "100%" }}>
                  <div class="meter-track">
                    <div
                      class="meter-fill"
                      ref={(el) => {
                        trackMeterL.set(track.id, el);
                        onCleanup(() => trackMeterL.delete(track.id));
                      }}
                    />
                  </div>
                  <div class="meter-track">
                    <div
                      class="meter-fill"
                      ref={(el) => {
                        trackMeterR.set(track.id, el);
                        onCleanup(() => trackMeterR.delete(track.id));
                      }}
                    />
                  </div>
                </div>
              </div>
            )}
          </For>
          <div class="add-track-row">
            <button class="btn add-track-btn" onClick={() => project.addTrack()}>
              + Track
            </button>
          </div>
        </aside>

        <section
          class="timeline-pane"
          onDragOver={(e) => {
            e.preventDefault();
            setDraggingFiles(true);
          }}
          onDragLeave={() => setDraggingFiles(false)}
          onDrop={handleDrop}
        >
          <div class="timeline-ruler" onMouseDown={handleRulerMouseDown}>
            <For each={rulerTicks()}>
              {(tick) => (
                <div class="ruler-tick" style={{ left: `${tick.leftPx}px` }}>
                  {tick.bar}
                </div>
              )}
            </For>
          </div>

          <div class="timeline-canvas-wrap">
            <canvas
              ref={canvasEl}
              class="timeline-canvas"
              tabindex="0"
              onMouseDown={handleCanvasMouseDown}
              onMouseMove={handleCanvasMouseMove}
              onMouseLeave={() => {
                if (!dragClip && canvasEl) canvasEl.style.cursor = "";
              }}
              onContextMenu={handleCanvasContextMenu}
              onWheel={handleTimelineWheel}
            />
            <Show when={(!hasAnyClips() && !project.recording()) || draggingFiles()}>
              <div class={`drop-overlay ${draggingFiles() ? "dragging" : ""}`}>
                <div class="drop-hint">
                  <strong>{draggingFiles() ? "Drop audio file to import" : "Drop WAV / MP3 / FLAC / OGG here"}</strong>
                  <br />
                  <span>or click Demo Beat in the toolbar to test playback &amp; waveforms immediately</span>
                </div>
              </div>
            </Show>
          </div>
        </section>
      </div>

      <For each={project.openFxTargets()}>
        {(targetId, index) => (
          <FxPanel
            project={project}
            targetId={targetId}
            zIndex={project.getFxZIndex(targetId)}
            isFocused={project.focusedFxTarget() === targetId}
            cascadeIndex={index()}
            onRegisterRenderTick={(id, tick) => {
              if (tick) eqRenderTicks.set(id, tick);
              else eqRenderTicks.delete(id);
            }}
          />
        )}
      </For>

      <Show when={clipMenu()}>
        {(menu) => (
          <div class="clip-context-menu" style={{ left: `${menu().x}px`, top: `${menu().y}px` }}>
            <div class="clip-menu-header" title={menu().clipName}>
              {menu().clipName}
            </div>
            <button
              class="clip-menu-item danger"
              onClick={() => {
                project.removeClip(menu().trackId, menu().clipId);
                setClipMenu(null);
              }}
            >
              <span>Delete Clip</span>
              <span class="clip-menu-kbd">Del</span>
            </button>
          </div>
        )}
      </Show>

      <footer class="status-bar">
        <span class="badge ok">{rendererBackend()}</span>
        <span class={`badge ${window.crossOriginIsolated ? "ok" : ""}`}>
          SAB: {window.crossOriginIsolated ? "isolated" : "unavailable"}
        </span>
        <span class="badge">{Math.round(project.audio.sampleRate / 1000)} kHz</span>
        <span>{project.statusText()}</span>
        <div class="spacer" />
        <span>Space: Play · R: Rec · Enter: RTZ · Ctrl+Z: Undo · Del: Delete · L: Loop · C: Click · Ctrl+Scroll: Zoom</span>
      </footer>
    </div>
  );
}
