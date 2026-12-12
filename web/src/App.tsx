import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { MicChannelMode } from "./audio/AudioEngineClient";
import {
  MASTER_TRACK_ID,
  MAX_TRACKS,
  readTelemetryMicClip,
  readTelemetryMicPeakL,
  readTelemetryMicPeakR,
  readTelemetryPlayhead,
  readTelemetryPlaying,
  TELEMETRY_HEADER,
} from "./audio/sab";
import { TimelineRenderer, TRACK_HEIGHT_PX } from "./render/TimelineRenderer";
import { ProjectController, type ClipState } from "./state/project";
import { ExportModal } from "./ui/ExportModal";
import { FxPanel } from "./ui/FxPanel";
import {
  MixerConsole,
  type ConsoleMasterMeterRefs,
  type ConsoleTrackMeterRefs,
} from "./ui/MixerConsole";
import "./ui/styles.css";

const MIN_SPP = 16;
const MAX_SPP = 20_000;

function formatDb(db: number): string {
  if (db <= -59.5) return "-inf";
  return `${db >= 0 ? "+" : ""}${db.toFixed(1)}`;
}

function ampToMeterNorm(amp: number): number {
  if (amp <= 1e-4) return 0;
  const db = 20 * Math.log10(amp);
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

function ampToDbText(amp: number): string {
  if (amp <= 1e-4) return "-inf";
  const db = 20 * Math.log10(amp);
  return db >= 0 ? `+${db.toFixed(1)}` : db.toFixed(1);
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

function updateHold(cur: number, prev: number, framesLeft: number): [number, number] {
  if (cur >= prev) return [cur, 45];
  if (framesLeft > 0) return [prev, framesLeft - 1];
  const decayed = prev * 0.93;
  return [decayed < 1e-4 ? 0 : decayed, 0];
}

export default function App() {
  const project = new ProjectController();

  const [scrollSamples, setScrollSamples] = createSignal(0);
  const [samplesPerPixel, setSamplesPerPixel] = createSignal(600);
  const [mixerOpen, setMixerOpen] = createSignal(true);
  const [exportOpen, setExportOpen] = createSignal(false);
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
  let rulerPlayheadEl: HTMLDivElement | undefined;
  let masterMiniMeterL: HTMLDivElement | undefined;
  let masterMiniMeterR: HTMLDivElement | undefined;
  let micMeterL: HTMLDivElement | undefined;
  let micMeterR: HTMLDivElement | undefined;
  let micClipEl: HTMLButtonElement | undefined;
  let micClipLatched = false;

  const trackHeaderMeterL = new Map<number, HTMLDivElement>();
  const trackHeaderMeterR = new Map<number, HTMLDivElement>();
  const consoleTrackMeters = new Map<number, ConsoleTrackMeterRefs>();
  let consoleMasterMeters: ConsoleMasterMeterRefs | null = null;

  const trackHoldL = new Float32Array(MAX_TRACKS);
  const trackHoldR = new Float32Array(MAX_TRACKS);
  const trackHoldFramesL = new Uint8Array(MAX_TRACKS);
  const trackHoldFramesR = new Uint8Array(MAX_TRACKS);
  let masterHoldL = 0;
  let masterHoldR = 0;
  let masterHoldFramesL = 0;
  let masterHoldFramesR = 0;
  let masterClipLatched = false;

  type ClipDragMode = "move" | "trim-start" | "trim-end" | "fade-in" | "fade-out";

  let dragClip: {
    mode: ClipDragMode;
    trackId: number;
    clipId: number;
    startMouseX: number;
    origStartSample: number;
    origEndSample: number;
    origFadeIn: number;
    origFadeOut: number;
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

  const rulerLoopStyle = createMemo(() => {
    if (!project.loopEnabled()) return null;
    const start = project.loopStartSample();
    const end = project.loopEndSample();
    if (end <= start) return null;
    const scroll = scrollSamples();
    const spp = samplesPerPixel();
    const width = rulerWidth();
    const x0 = (start - scroll) / spp;
    const x1 = (end - scroll) / spp;
    if (x1 < 0 || x0 > width) return null;
    const left = Math.max(0, x0);
    const right = Math.min(width, x1);
    return { left: `${left}px`, width: `${Math.max(2, right - left)}px` };
  });

  const visibleClipLabels = createMemo(() => {
    const scroll = scrollSamples();
    const spp = samplesPerPixel();
    const width = rulerWidth();
    const labels: { id: number; name: string; leftPx: number; topPx: number; maxWidthPx: number }[] = [];
    for (let tIdx = 0; tIdx < project.tracks.length; tIdx++) {
      const track = project.tracks[tIdx]!;
      for (const clip of track.clips) {
        const x0 = (clip.startSample - scroll) / spp;
        const x1 = (clip.startSample + clip.lengthSamples - scroll) / spp;
        if (x1 < 0 || x0 > width || x1 - x0 < 30) continue;
        const leftPx = Math.max(4, x0 + 6);
        const maxWidthPx = Math.min(x1, width) - leftPx - 6;
        if (maxWidthPx < 18) continue;
        const gainSuffix = clip.gainDb !== 0 ? ` (${clip.gainDb > 0 ? "+" : ""}${clip.gainDb.toFixed(1)} dB)` : "";
        labels.push({
          id: clip.id,
          name: `${clip.name}${gainSuffix}`,
          leftPx,
          topPx: tIdx * TRACK_HEIGHT_PX + 4,
          maxWidthPx,
        });
      }
    }
    return labels;
  });

  const zoomSliderVal = () => Math.log(samplesPerPixel() / MIN_SPP) / Math.log(MAX_SPP / MIN_SPP);

  const setZoomFromNorm = (t: number) => {
    const u = Math.max(0, Math.min(1, t));
    const nextSpp = MIN_SPP * Math.pow(MAX_SPP / MIN_SPP, u);
    const centerSample = scrollSamples() + rulerWidth() * 0.5 * samplesPerPixel();
    setSamplesPerPixel(nextSpp);
    setScrollSamples(Math.max(0, centerSample - rulerWidth() * 0.5 * nextSpp));
  };

  const fitTimelineToProject = () => {
    let maxEnd = 0;
    for (const track of project.tracks) {
      for (const clip of track.clips) {
        const end = clip.startSample + clip.lengthSamples;
        if (end > maxEnd) maxEnd = end;
      }
    }
    if (maxEnd <= 0) {
      setSamplesPerPixel(600);
      setScrollSamples(0);
      return;
    }
    const width = Math.max(320, rulerWidth() - 32);
    const spp = Math.max(MIN_SPP, Math.min(MAX_SPP, maxEnd / width));
    setSamplesPerPixel(spp);
    setScrollSamples(0);
  };

  onMount(() => {
    if (!canvasEl) return;
    const renderer = new TimelineRenderer(canvasEl);
    let rafId = 0;
    let alive = true;

    void renderer.init().then((backend) => {
      if (alive) setRendererBackend(backend);
    });
    void project.restoreFromOpfs();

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
      const scroll = scrollSamples();
      const spp = samplesPerPixel();
      const width = rulerWidth();

      // Update playhead readout, ruler cap & meters directly on DOM nodes (zero SolidJS reactivity in rAF)
      if (timeReadoutEl) {
        timeReadoutEl.textContent = formatTimeBarBeat(playhead, project.audio.sampleRate, project.bpm());
      }
      if (rulerPlayheadEl) {
        const playX = (playhead - scroll) / spp;
        if (playX >= -6 && playX <= width + 6) {
          rulerPlayheadEl.style.display = "block";
          rulerPlayheadEl.style.transform = `translateX(${playX}px)`;
        } else {
          rulerPlayheadEl.style.display = "none";
        }
      }

      const mPeakL = tel[3] ?? 0;
      const mPeakR = tel[4] ?? 0;
      const mRmsL = tel[5] ?? 0;
      const mRmsR = tel[6] ?? 0;
      if (masterMiniMeterL) {
        masterMiniMeterL.style.transform = `scaleX(${ampToMeterNorm(mPeakL)})`;
      }
      if (masterMiniMeterR) {
        masterMiniMeterR.style.transform = `scaleX(${ampToMeterNorm(mPeakR)})`;
      }

      [masterHoldL, masterHoldFramesL] = updateHold(mPeakL, masterHoldL, masterHoldFramesL);
      [masterHoldR, masterHoldFramesR] = updateHold(mPeakR, masterHoldR, masterHoldFramesR);
      if (mPeakL >= 0.99 || mPeakR >= 0.99) {
        masterClipLatched = true;
      }

      if (consoleMasterMeters) {
        const m = consoleMasterMeters;
        const holdNormL = ampToMeterNorm(masterHoldL);
        const holdNormR = ampToMeterNorm(masterHoldR);
        m.peakL.style.transform = `scaleY(${ampToMeterNorm(mPeakL)})`;
        m.peakR.style.transform = `scaleY(${ampToMeterNorm(mPeakR)})`;
        m.rmsL.style.transform = `scaleY(${ampToMeterNorm(mRmsL)})`;
        m.rmsR.style.transform = `scaleY(${ampToMeterNorm(mRmsR)})`;
        m.holdL.style.bottom = `${(holdNormL * 100).toFixed(1)}%`;
        m.holdL.style.opacity = holdNormL > 0 ? "1" : "0";
        m.holdR.style.bottom = `${(holdNormR * 100).toFixed(1)}%`;
        m.holdR.style.opacity = holdNormR > 0 ? "1" : "0";
        m.rmsReadout.textContent = ampToDbText(Math.max(mRmsL, mRmsR));
        m.peakReadout.textContent = ampToDbText(Math.max(masterHoldL, masterHoldR));
        m.clipBadge.textContent = masterClipLatched ? "CLIP" : "SAFE";
        m.clipBadge.classList.toggle("clipped", masterClipLatched);
      }

      if (micMeterL) {
        micMeterL.style.transform = `scaleX(${ampToMeterNorm(readTelemetryMicPeakL(tel))})`;
      }
      if (micMeterR) {
        micMeterR.style.transform = `scaleX(${ampToMeterNorm(readTelemetryMicPeakR(tel))})`;
      }
      if (micClipEl) {
        if (readTelemetryMicClip(tel)) {
          micClipLatched = true;
        }
        micClipEl.classList.toggle("clipped", micClipLatched);
      }

      for (const [trackId, elL] of trackHeaderMeterL) {
        const base = TELEMETRY_HEADER + trackId * 4;
        elL.style.transform = `scaleX(${ampToMeterNorm(tel[base] ?? 0)})`;
        const elR = trackHeaderMeterR.get(trackId);
        if (elR) elR.style.transform = `scaleX(${ampToMeterNorm(tel[base + 1] ?? 0)})`;
      }

      for (const [trackId, refs] of consoleTrackMeters) {
        if (trackId < 0 || trackId >= MAX_TRACKS) continue;
        const base = TELEMETRY_HEADER + trackId * 4;
        const pL = tel[base] ?? 0;
        const pR = tel[base + 1] ?? 0;
        const rL = tel[base + 2] ?? 0;
        const rR = tel[base + 3] ?? 0;
        const [nHoldL, nFramesL] = updateHold(pL, trackHoldL[trackId] ?? 0, trackHoldFramesL[trackId] ?? 0);
        const [nHoldR, nFramesR] = updateHold(pR, trackHoldR[trackId] ?? 0, trackHoldFramesR[trackId] ?? 0);
        trackHoldL[trackId] = nHoldL;
        trackHoldR[trackId] = nHoldR;
        trackHoldFramesL[trackId] = nFramesL;
        trackHoldFramesR[trackId] = nFramesR;

        const holdNormL = ampToMeterNorm(nHoldL);
        const holdNormR = ampToMeterNorm(nHoldR);
        refs.peakL.style.transform = `scaleY(${ampToMeterNorm(pL)})`;
        refs.peakR.style.transform = `scaleY(${ampToMeterNorm(pR)})`;
        refs.rmsL.style.transform = `scaleY(${ampToMeterNorm(rL)})`;
        refs.rmsR.style.transform = `scaleY(${ampToMeterNorm(rR)})`;
        refs.holdL.style.bottom = `${(holdNormL * 100).toFixed(1)}%`;
        refs.holdL.style.opacity = holdNormL > 0 ? "1" : "0";
        refs.holdR.style.bottom = `${(holdNormR * 100).toFixed(1)}%`;
        refs.holdR.style.opacity = holdNormR > 0 ? "1" : "0";
      }

      if (isPlaying !== project.playing()) {
        project.setPlayingUi(isPlaying);
      }

      renderer.render(
        {
          scrollSamples: scroll,
          samplesPerPixel: spp,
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
        if (keyLower === "d") {
          if (isTextEditingTarget(e.target)) return;
          e.preventDefault();
          if (project.duplicateSelectedClip()) {
            dragClip = null;
            setClipMenu(null);
          }
          return;
        }
        if (keyLower === "e") {
          if (isTextEditingTarget(e.target)) return;
          e.preventDefault();
          setExportOpen((v) => !v);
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
      } else if ((e.key === "l" || e.key === "L") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        project.toggleLoop();
      } else if ((e.key === "c" || e.key === "C") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        project.toggleMetronome();
      } else if ((e.key === "x" || e.key === "X") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setMixerOpen((v) => !v);
      } else if ((e.key === "r" || e.key === "R") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        void project.toggleRecord();
      } else if ((e.key === "s" || e.key === "S") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (project.splitAtPlayhead()) {
          dragClip = null;
          setClipMenu(null);
        }
      } else if ((e.key === "g" || e.key === "G") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        project.toggleSnap();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (project.selection.removeSelected()) {
          e.preventDefault();
          dragClip = null;
          setClipMenu(null);
        }
      } else if (e.key === "Escape") {
        if (exportOpen()) {
          setExportOpen(false);
        } else if (clipMenu()) {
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
        if (!dragClip.moved && Math.abs(dx) < 2) return;
        dragClip.moved = true;
        const spp = samplesPerPixel();
        const deltaSamples = dx * spp;
        const bypassSnap = e.altKey;
        if (dragClip.mode === "move") {
          if (canvasEl) canvasEl.style.cursor = "grabbing";
          const targetStart = project.snapSample(dragClip.origStartSample + deltaSamples, spp, bypassSnap);
          project.moveClip(dragClip.trackId, dragClip.clipId, targetStart);
        } else if (dragClip.mode === "trim-start") {
          if (canvasEl) canvasEl.style.cursor = "col-resize";
          const targetStart = project.snapSample(dragClip.origStartSample + deltaSamples, spp, bypassSnap);
          project.trimClipStart(dragClip.trackId, dragClip.clipId, targetStart);
        } else if (dragClip.mode === "trim-end") {
          if (canvasEl) canvasEl.style.cursor = "col-resize";
          const targetEnd = project.snapSample(dragClip.origEndSample + deltaSamples, spp, bypassSnap);
          project.trimClipEnd(dragClip.trackId, dragClip.clipId, targetEnd);
        } else if (dragClip.mode === "fade-in") {
          if (canvasEl) canvasEl.style.cursor = "ew-resize";
          project.setClipFadeIn(dragClip.trackId, dragClip.clipId, dragClip.origFadeIn + deltaSamples);
        } else if (dragClip.mode === "fade-out") {
          if (canvasEl) canvasEl.style.cursor = "ew-resize";
          project.setClipFadeOut(dragClip.trackId, dragClip.clipId, dragClip.origFadeOut - deltaSamples);
        }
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

  const getTimelineCoords = (
    clientX: number,
    clientY: number,
  ): { trackIdx: number; sample: number; xPx: number; yInTrackPx: number } | null => {
    if (!canvasEl) return null;
    const rect = canvasEl.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const trackIdx = Math.floor(y / TRACK_HEIGHT_PX);
    return {
      trackIdx,
      sample: scrollSamples() + x * samplesPerPixel(),
      xPx: x,
      yInTrackPx: y - trackIdx * TRACK_HEIGHT_PX,
    };
  };

  const hitTestClipZone = (
    clip: ClipState,
    xPx: number,
    yInTrackPx: number,
  ): ClipDragMode => {
    const scroll = scrollSamples();
    const spp = samplesPerPixel();
    const x0 = (clip.startSample - scroll) / spp;
    const x1 = (clip.startSample + clip.lengthSamples - scroll) / spp;
    const widthPx = x1 - x0;

    if (widthPx >= 22 && yInTrackPx >= 0 && yInTrackPx <= 16) {
      const fiHandleX = x0 + clip.fadeInSamples / spp;
      const foHandleX = x1 - clip.fadeOutSamples / spp;
      if (Math.abs(xPx - fiHandleX) <= 8) return "fade-in";
      if (Math.abs(xPx - foHandleX) <= 8) return "fade-out";
    }
    if (widthPx >= 14) {
      if (xPx - x0 <= 7) return "trim-start";
      if (x1 - xPx <= 7) return "trim-end";
    }
    return "move";
  };

  const cursorForClipZone = (mode: ClipDragMode): string => {
    if (mode === "trim-start" || mode === "trim-end") return "col-resize";
    if (mode === "fade-in" || mode === "fade-out") return "ew-resize";
    return "grab";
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
      const mode = hitTestClipZone(hit.clip, coords.xPx, coords.yInTrackPx);
      dragClip = {
        mode,
        trackId: hit.trackId,
        clipId: hit.clip.id,
        startMouseX: e.clientX,
        origStartSample: hit.clip.startSample,
        origEndSample: hit.clip.startSample + hit.clip.lengthSamples,
        origFadeIn: hit.clip.fadeInSamples,
        origFadeOut: hit.clip.fadeOutSamples,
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
    if (hit && coords) {
      const mode = hitTestClipZone(hit.clip, coords.xPx, coords.yInTrackPx);
      canvasEl.style.cursor = cursorForClipZone(mode);
    } else {
      canvasEl.style.cursor = "";
    }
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
    const menuW = 220;
    const menuH = 216;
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
      const nextSpp = Math.max(MIN_SPP, Math.min(MAX_SPP, prevSpp * factor));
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
        {/* Left Zone: Brand, Import/Demo, Undo/Redo */}
        <div class="transport-left">
          <div class="brand">
            <span class="brand-led" />
            <span>SLOPDAW</span>
          </div>

          <div class="btn-group">
            <button class="btn" title="Import Audio File" onClick={() => fileInputEl?.click()}>
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5">
                <path d="M2 4.5h4.2l1.3 1.5H14v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.5z" />
              </svg>
              <span>Import</span>
            </button>
            <button class="btn subtle" title="Load Built-in Demo Beat" onClick={() => void project.loadDemoBeat()}>
              Demo
            </button>
            <button
              class="btn subtle"
              title="Export Mixdown to WAV (Ctrl+E)"
              onClick={() => setExportOpen(true)}
            >
              Export
            </button>
            <button
              class="btn subtle"
              title="Start a New Empty Project (clears autosave)"
              onClick={() => {
                if (!hasAnyClips() || window.confirm("Start a new empty project and clear the autosaved session?")) {
                  void project.newProject();
                }
              }}
            >
              New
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

          <div class="btn-seg-group">
            <button
              class="btn-seg"
              disabled={!project.history.canUndo()}
              title={project.history.undoLabel() ? `Undo ${project.history.undoLabel()} (Ctrl+Z)` : "Undo (Ctrl+Z)"}
              onClick={() => project.undo()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6">
                <path d="M5 6H2V3M2 6a6 6 0 1 1 1.5 5.5" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
            <button
              class="btn-seg"
              disabled={!project.history.canRedo()}
              title={project.history.redoLabel() ? `Redo ${project.history.redoLabel()} (Ctrl+Shift+Z)` : "Redo (Ctrl+Shift+Z)"}
              onClick={() => project.redo()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6">
                <path d="M11 6h3V3M14 6a6 6 0 1 0-1.5 5.5" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
          </div>
        </div>

        {/* Center Zone: Hardware LCD Transport Well */}
        <div class="transport-lcd">
          <div class="lcd-btn-group">
            <button
              class="lcd-btn"
              title="Stop & Return to Zero (Enter)"
              onClick={() => void project.stopAndReturnToZero()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
                <rect x="3" y="3.5" width="1.8" height="9" rx="0.5" />
                <path d="M12.5 3.5L6.2 8l6.3 4.5V3.5z" />
              </svg>
            </button>
            <button
              class={`lcd-btn play ${project.playing() ? "playing" : ""}`}
              title="Play / Pause (Space)"
              onClick={() => void project.togglePlay()}
            >
              <Show
                when={project.playing()}
                fallback={
                  <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
                    <path d="M5 3.2l8 4.8-8 4.8V3.2z" />
                  </svg>
                }
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
                  <rect x="4" y="3.2" width="2.8" height="9.6" rx="0.6" />
                  <rect x="9.2" y="3.2" width="2.8" height="9.6" rx="0.6" />
                </svg>
              </Show>
            </button>
            <button
              class={`lcd-btn rec ${project.recording() ? "recording" : ""}`}
              title="Record / Stop (R)"
              onClick={() => void project.toggleRecord()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor">
                <circle cx="8" cy="8" r="4" />
              </svg>
            </button>
            <button
              class={`lcd-btn loop ${project.loopEnabled() ? "active" : ""}`}
              title="Toggle Loop (L)"
              onClick={() => project.toggleLoop()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6">
                <path
                  d="M11.5 3.5L13.5 5.5 11.5 7.5M4.5 12.5L2.5 10.5 4.5 8.5M13 5.5H5a2.5 2.5 0 0 0-2.5 2.5M3 10.5h8a2.5 2.5 0 0 0 2.5-2.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </button>
            <button
              class={`lcd-btn click ${project.metronome() ? "active" : ""}`}
              title="Toggle Metronome (C)"
              onClick={() => project.toggleMetronome()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5">
                <path d="M4.5 13.5L7 2.5h2l2.5 11h-7zM8 10.5l3-4.5" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
            <button
              class={`lcd-btn snap ${project.snapEnabled() ? "active" : ""}`}
              title="Toggle Grid Snap (G) — Hold Alt while dragging to bypass"
              onClick={() => project.toggleSnap()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5">
                <path d="M4 3v5a4 4 0 0 0 8 0V3M4 6h2.2M9.8 6H12" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
            <button
              class="lcd-btn"
              title="Split Clip at Playhead (S)"
              onClick={() => project.splitAtPlayhead()}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5">
                <path d="M8 2v12M4.5 5.5L2.5 8l2 2.5M11.5 5.5l2 2.5-2 2.5" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
          </div>

          <div class="time-readout" ref={timeReadoutEl}>
            00:00.00 | 1.1
          </div>

          <div class="bpm-box">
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
            <label for="bpm-input">BPM</label>
          </div>
        </div>

        {/* Right Zone: Console Toggle & Master Mini-Strip */}
        <div class="transport-right">
          <button
            class={`btn mixer-toggle-btn ${mixerOpen() ? "active" : ""}`}
            title="Toggle Studio Console Mixer (X)"
            onClick={() => setMixerOpen((v) => !v)}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5">
              <path d="M3.5 3v10M8 3v10M12.5 3v10" stroke-linecap="round" />
              <rect x="2" y="5" width="3" height="2" rx="0.5" fill="currentColor" />
              <rect x="6.5" y="9" width="3" height="2" rx="0.5" fill="currentColor" />
              <rect x="11" y="4" width="3" height="2" rx="0.5" fill="currentColor" />
            </svg>
            <span>Mixer</span>
          </button>

          <div class="master-mini">
            <button
              class={`mini-btn fx-btn ${
                project.hasActiveFx(
                  project.masterFxChain(),
                  project.masterEq,
                  project.masterComp,
                  project.masterAir,
                  project.masterTune,
                  project.masterLimiter,
                  project.masterDeEsser,
                )
                  ? "fx-has-active"
                  : ""
              } ${project.isFxOpen(MASTER_TRACK_ID) ? "fx-open" : ""}`}
              title="Master Bus FX (Auto-Tune · Pro-EQ · Pro-DS · CLA-2A · Fresh Air · Limiter)"
              onClick={() => project.toggleFx(MASTER_TRACK_ID)}
            >
              FX
            </button>
            <span class="master-label">MASTER</span>
            <div class="meter-stack">
              <div class="meter-track">
                <div class="meter-fill" ref={masterMiniMeterL} />
              </div>
              <div class="meter-track">
                <div class="meter-fill" ref={masterMiniMeterR} />
              </div>
            </div>
            <span
              class="control-val"
              title="Master Gain (double-click to reset)"
              onDblClick={() => project.setMasterGainDb(0)}
            >
              {formatDb(project.masterGainDb())}
            </span>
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
                class="studio-range slider-sm"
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
        {/* Slim 220px Track Headers (72px each) */}
        <aside class="track-sidebar">
          <div class="sidebar-ruler-spacer">
            <span>TRACKS ({project.tracks.length})</span>
            <span>ARM · M · S</span>
          </div>
          <For each={project.tracks}>
            {(track) => {
              const fxCount = () => track.fxChain.length;
              const fxActive = () =>
                project.hasActiveFx(
                  track.fxChain,
                  track.eq,
                  track.comp,
                  track.air,
                  track.tune,
                  track.limiter,
                  track.deesser,
                );
              return (
                <div class={`track-header ${track.armed ? "armed" : ""}`}>
                  <div class="track-color-bar" style={{ background: track.color }} />
                  <div class="track-top-row">
                    <input
                      class="track-name-input"
                      value={track.name}
                      onInput={(e) => project.renameTrack(track.id, e.currentTarget.value)}
                    />
                    <button
                      class={`mini-btn fx-btn ${fxActive() ? "fx-has-active" : ""} ${
                        project.isFxOpen(track.id) ? "fx-open" : ""
                      }`}
                      title="Track FX (Auto-Tune · Pro-EQ · CLA-2A · Fresh Air)"
                      onClick={() => project.toggleFx(track.id)}
                    >
                      {fxCount() > 0 ? `FX ${fxCount()}` : "FX"}
                    </button>
                    <button
                      class="mini-btn track-del-btn"
                      title="Remove Track"
                      onClick={() => project.removeTrack(track.id)}
                    >
                      ×
                    </button>
                  </div>

                  <div class="track-bottom-row">
                    <div class="track-rms-btns">
                      <button
                        class={`mini-btn rec-arm-btn ${track.armed ? "rec-arm-on" : ""}`}
                        title={track.armed ? "Disarm Track" : "Arm Track for Mic Recording"}
                        onClick={() => void project.toggleTrackArm(track.id)}
                      >
                        R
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
                    </div>

                    <div class="meter-stack track-micro-meter">
                      <div class="meter-track">
                        <div
                          class="meter-fill"
                          ref={(el) => {
                            trackHeaderMeterL.set(track.id, el);
                            onCleanup(() => trackHeaderMeterL.delete(track.id));
                          }}
                        />
                      </div>
                      <div class="meter-track">
                        <div
                          class="meter-fill"
                          ref={(el) => {
                            trackHeaderMeterR.set(track.id, el);
                            onCleanup(() => trackHeaderMeterR.delete(track.id));
                          }}
                        />
                      </div>
                    </div>

                    <span class="control-val track-db-val">{formatDb(track.gainDb)}</span>
                  </div>
                </div>
              );
            }}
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
          {/* 2-Tier Ruler (30px): Loop Bracket Lane + Bar Ticks + Playhead Cap */}
          <div class="timeline-ruler" onMouseDown={handleRulerMouseDown}>
            <div class="ruler-loop-lane">
              <Show when={rulerLoopStyle()}>
                {(style) => <div class="ruler-loop-bar" style={style()} />}
              </Show>
            </div>
            <div class="ruler-ticks-lane">
              <For each={rulerTicks()}>
                {(tick) => (
                  <div class="ruler-tick" style={{ left: `${tick.leftPx}px` }}>
                    {tick.bar}
                  </div>
                )}
              </For>
              <div class="ruler-playhead-cap" ref={rulerPlayheadEl} />
            </div>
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
            <div class="timeline-clip-labels" aria-hidden="true">
              <For each={visibleClipLabels()}>
                {(lbl) => (
                  <div
                    class="clip-label"
                    style={{
                      left: `${lbl.leftPx}px`,
                      top: `${lbl.topPx}px`,
                      "max-width": `${lbl.maxWidthPx}px`,
                    }}
                  >
                    {lbl.name}
                  </div>
                )}
              </For>
            </div>
            <Show when={(!hasAnyClips() && !project.recording()) || draggingFiles()}>
              <div class={`drop-overlay ${draggingFiles() ? "dragging" : ""}`}>
                <div class="drop-hint">
                  <strong>{draggingFiles() ? "Drop audio file to import" : "Drop WAV / MP3 / FLAC / OGG here"}</strong>
                  <br />
                  <span>or click Demo in the toolbar to test playback &amp; waveforms immediately</span>
                </div>
              </div>
            </Show>
          </div>
        </section>
      </div>

      <Show when={mixerOpen()}>
        <MixerConsole
          project={project}
          onRegisterTrackMeters={(trackId, refs) => {
            if (refs) consoleTrackMeters.set(trackId, refs);
            else consoleTrackMeters.delete(trackId);
          }}
          onRegisterMasterMeters={(refs) => {
            consoleMasterMeters = refs;
          }}
          onResetMasterClip={() => {
            masterClipLatched = false;
            if (consoleMasterMeters) {
              consoleMasterMeters.clipBadge.textContent = "SAFE";
              consoleMasterMeters.clipBadge.classList.remove("clipped");
            }
          }}
        />
      </Show>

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
        {(menu) => {
          const activeClip = () =>
            project.tracks.find((t) => t.id === menu().trackId)?.clips.find((c) => c.id === menu().clipId);
          return (
            <div class="clip-context-menu" style={{ left: `${menu().x}px`, top: `${menu().y}px` }}>
              <div class="clip-menu-header" title={menu().clipName}>
                {menu().clipName}
              </div>
              <Show when={activeClip()}>
                {(clip) => (
                  <div class="clip-menu-gain">
                    <div class="clip-menu-gain-row">
                      <span>Clip Gain</span>
                      <span class="clip-menu-kbd">{formatDb(clip().gainDb)} dB</span>
                    </div>
                    <input
                      class="studio-range"
                      type="range"
                      min="-24"
                      max="24"
                      step="0.5"
                      value={clip().gainDb}
                      title="Double-click to reset to 0.0 dB"
                      onInput={(e) =>
                        project.setClipGainDb(menu().trackId, menu().clipId, Number.parseFloat(e.currentTarget.value))
                      }
                      onDblClick={() => project.setClipGainDb(menu().trackId, menu().clipId, 0)}
                    />
                  </div>
                )}
              </Show>
              <button
                class="clip-menu-item"
                onClick={() => {
                  project.splitClipAt(
                    menu().trackId,
                    menu().clipId,
                    Math.round(readTelemetryPlayhead(project.audio.telemetry)),
                  );
                  setClipMenu(null);
                }}
              >
                <span>Split at Playhead</span>
                <span class="clip-menu-kbd">S</span>
              </button>
              <button
                class="clip-menu-item"
                onClick={() => {
                  project.duplicateClip(menu().trackId, menu().clipId);
                  setClipMenu(null);
                }}
              >
                <span>Duplicate Clip</span>
                <span class="clip-menu-kbd">Ctrl+D</span>
              </button>
              <button
                class="clip-menu-item"
                onClick={() => {
                  project.resetClipFades(menu().trackId, menu().clipId);
                  setClipMenu(null);
                }}
              >
                <span>Reset Fades</span>
              </button>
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
          );
        }}
      </Show>

      <Show when={exportOpen()}>
        <ExportModal project={project} onClose={() => setExportOpen(false)} />
      </Show>

      <footer class="status-bar">
        <span class="engine-health">
          <span class="health-dot" />
          {rendererBackend()} · {Math.round(project.audio.sampleRate / 1000)} kHz
        </span>
        <Show when={!window.crossOriginIsolated}>
          <span class="badge warn">SAB: unavailable</span>
        </Show>
        <Show when={project.autosaveStatus() !== "idle"}>
          <span class={`badge ${project.autosaveStatus() === "unavailable" ? "warn" : ""}`}>
            {project.autosaveStatus() === "saving"
              ? "Saving..."
              : project.autosaveStatus() === "saved"
                ? "OPFS Saved"
                : "OPFS: off"}
          </span>
        </Show>
        <span class="status-msg">{project.statusText()}</span>
        <div class="spacer" />
        <span class="shortcut-hint">Space: Play · R: Rec · S: Split · Ctrl+D: Dup · G: Snap · Ctrl+Z: Undo · Del: Delete</span>
        <div class="zoom-bar" title="Timeline Horizontal Zoom">
          <span class="zoom-label">Zoom</span>
          <input
            class="studio-range zoom-range"
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={zoomSliderVal()}
            onInput={(e) => setZoomFromNorm(Number.parseFloat(e.currentTarget.value))}
          />
          <button class="fit-btn" onClick={fitTimelineToProject} title="Fit Project to Timeline">
            Fit
          </button>
        </div>
      </footer>
    </div>
  );
}
