import { Show, createSignal } from "solid-js";
import type { WavBitDepth } from "../audio/wavEncode";
import type { BounceRange, BounceResult, ProjectController } from "../state/project";

interface ExportModalProps {
  readonly project: ProjectController;
  readonly onClose: () => void;
}

function formatDuration(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}:${rem.toFixed(1).padStart(4, "0")}`;
}

export function ExportModal(props: ExportModalProps) {
  const [fileName, setFileName] = createSignal("slopdaw-mix");
  const [bitDepth, setBitDepth] = createSignal<WavBitDepth>(24);
  const [range, setRange] = createSignal<BounceRange>("project");
  const [normalize, setNormalize] = createSignal(false);
  const [rendering, setRendering] = createSignal(false);
  const [progress, setProgress] = createSignal(0);
  const [error, setError] = createSignal<string | null>(null);
  const [lastResult, setLastResult] = createSignal<BounceResult | null>(null);

  const hasLoop = () => props.project.loopEndSample() > props.project.loopStartSample();
  const projectEndSec = () => props.project.getProjectEndSample() / props.project.audio.sampleRate;
  const loopDurationSec = () =>
    Math.max(0, props.project.loopEndSample() - props.project.loopStartSample()) / props.project.audio.sampleRate;

  const handleBounce = async () => {
    if (rendering()) return;
    setError(null);
    setLastResult(null);
    setProgress(0);
    setRendering(true);

    try {
      const res = await props.project.bounceWav({
        bitDepth: bitDepth(),
        range: range(),
        normalize: normalize(),
        onProgress: (p) => setProgress(p),
      });
      setLastResult(res);
      setProgress(1);

      const safeName = (fileName().trim() || "slopdaw-mix").replace(/\.wav$/i, "");
      const blob = new Blob([res.wavBuffer], { type: "audio/wav" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safeName}.wav`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRendering(false);
    }
  };

  return (
    <div
      class="export-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !rendering()) {
          props.onClose();
        }
      }}
    >
      <div class="export-modal" role="dialog" aria-modal="true" aria-label="Export Audio">
        <div class="export-modal-header">
          <div>
            <div class="export-modal-title">Export Mixdown</div>
            <div class="export-modal-sub">
              Offline Rust/WASM DSP bounce · {Math.round(props.project.audio.sampleRate / 1000)} kHz Stereo
            </div>
          </div>
          <button class="btn subtle" disabled={rendering()} onClick={props.onClose}>
            ✕
          </button>
        </div>

        <div class="export-modal-body">
          <label class="export-field">
            <span class="export-label">File Name</span>
            <div class="export-name-row">
              <input
                class="export-input"
                type="text"
                value={fileName()}
                disabled={rendering()}
                onInput={(e) => setFileName(e.currentTarget.value)}
              />
              <span class="export-ext">.wav</span>
            </div>
          </label>

          <div class="export-field">
            <span class="export-label">Format</span>
            <div class="export-seg-row">
              <button
                class={`export-seg ${bitDepth() === 16 ? "active" : ""}`}
                disabled={rendering()}
                onClick={() => setBitDepth(16)}
              >
                16-bit PCM
              </button>
              <button
                class={`export-seg ${bitDepth() === 24 ? "active" : ""}`}
                disabled={rendering()}
                onClick={() => setBitDepth(24)}
              >
                24-bit PCM
              </button>
              <button
                class={`export-seg ${bitDepth() === 32 ? "active" : ""}`}
                disabled={rendering()}
                onClick={() => setBitDepth(32)}
              >
                32-bit Float
              </button>
            </div>
          </div>

          <div class="export-field">
            <span class="export-label">Range</span>
            <div class="export-seg-row">
              <button
                class={`export-seg ${range() === "project" ? "active" : ""}`}
                disabled={rendering()}
                onClick={() => setRange("project")}
              >
                Entire Project ({formatDuration(projectEndSec())})
              </button>
              <button
                class={`export-seg ${range() === "loop" ? "active" : ""}`}
                disabled={rendering() || !hasLoop()}
                onClick={() => setRange("loop")}
              >
                Loop Region ({formatDuration(loopDurationSec())})
              </button>
            </div>
          </div>

          <label class="export-check">
            <input
              type="checkbox"
              checked={normalize()}
              disabled={rendering()}
              onChange={(e) => setNormalize(e.currentTarget.checked)}
            />
            <span>Normalize peak to -0.3 dBFS</span>
          </label>

          <Show when={rendering() || progress() > 0}>
            <div class="export-progress-wrap">
              <div class="export-progress-track">
                <div class="export-progress-fill" style={{ width: `${Math.round(progress() * 100)}%` }} />
              </div>
              <span class="export-progress-pct">{Math.round(progress() * 100)}%</span>
            </div>
          </Show>

          <Show when={error()}>
            {(msg) => <div class="export-error">{msg()}</div>}
          </Show>

          <Show when={lastResult()}>
            {(res) => (
              <div class="export-summary">
                Rendered {formatDuration(res().durationSec)} in {(res().renderMs / 1000).toFixed(2)}s (
                {res().realtimeFactor.toFixed(1)}× realtime) · Peak {res().peakDb.toFixed(1)} dBFS
              </div>
            )}
          </Show>
        </div>

        <div class="export-modal-footer">
          <button class="btn subtle" disabled={rendering()} onClick={props.onClose}>
            Close
          </button>
          <button
            class="btn primary"
            disabled={rendering() || (range() === "project" && props.project.getProjectEndSample() <= 0)}
            onClick={() => void handleBounce()}
          >
            {rendering() ? "Rendering..." : "Export WAV"}
          </button>
        </div>
      </div>
    </div>
  );
}
