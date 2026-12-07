import { RecRingReader } from "../audio/sab";

interface SyncAccessHandle {
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  truncate(newSize: number): void;
}

interface FileHandleWithSync extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
}

type WorkerInMsg =
  | { type: "init"; recSab: SharedArrayBuffer }
  | { type: "start"; takeId: number }
  | { type: "stop" };

const DRAIN_FRAMES = 8192;
const PEAK_BLOCK_SIZE = 64;

let reader: RecRingReader | null = null;
const drainBuf = new Float32Array(DRAIN_FRAMES * 2);

let currentTakeId = 0;
let totalFrames = 0;
let syncHandle: SyncAccessHandle | null = null;
let memChunks: Float32Array[] = [];
let usingOpfs = false;
let drainTimer: ReturnType<typeof setInterval> | null = null;

// Incremental 64-sample min/max peak accumulator
let blockCount = 0;
let curMin = 1.0;
let curMax = -1.0;

function resetPeakAccumulator(): void {
  blockCount = 0;
  curMin = 1.0;
  curMax = -1.0;
}

function appendFrames(frames: number): void {
  if (frames <= 0) return;
  const view = drainBuf.subarray(0, frames * 2);

  if (usingOpfs && syncHandle) {
    const byteOffset = totalFrames * 8;
    syncHandle.write(view, { at: byteOffset });
  } else {
    memChunks.push(new Float32Array(view));
  }
  totalFrames += frames;

  const maxBuckets = Math.ceil(frames / PEAK_BLOCK_SIZE) + 1;
  const peaksOut = new Float32Array(maxBuckets * 2);
  let peaksWritten = 0;

  for (let i = 0; i < frames; i++) {
    const l = view[i * 2] ?? 0;
    const r = view[i * 2 + 1] ?? 0;
    const mono = (l + r) * 0.5;
    if (mono < curMin) curMin = mono;
    if (mono > curMax) curMax = mono;
    blockCount++;

    if (blockCount === PEAK_BLOCK_SIZE) {
      peaksOut[peaksWritten * 2] = curMin;
      peaksOut[peaksWritten * 2 + 1] = curMax;
      peaksWritten++;
      curMin = 1.0;
      curMax = -1.0;
      blockCount = 0;
    }
  }

  if (peaksWritten > 0) {
    const trimmed = peaksOut.slice(0, peaksWritten * 2);
    self.postMessage(
      { type: "peaks", peaks: trimmed, totalFrames },
      { transfer: [trimmed.buffer] },
    );
  }
}

function drainAll(): void {
  if (!reader) return;
  for (;;) {
    const frames = reader.drainInto(drainBuf);
    if (frames <= 0) break;
    appendFrames(frames);
  }
}

async function openOpfsTake(takeId: number): Promise<SyncAccessHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    const recDir = await root.getDirectoryHandle("recordings", { create: true });
    const fileHandle = (await recDir.getFileHandle(`take-${takeId}.f32`, {
      create: true,
    })) as FileHandleWithSync;
    if (typeof fileHandle.createSyncAccessHandle !== "function") {
      return null;
    }
    const handle = await fileHandle.createSyncAccessHandle();
    handle.truncate(0);
    return handle;
  } catch {
    return null;
  }
}

async function handleStart(takeId: number): Promise<void> {
  if (drainTimer !== null) {
    clearInterval(drainTimer);
    drainTimer = null;
  }
  if (syncHandle) {
    try {
      syncHandle.close();
    } catch {
      // Ignore close error on stale handle
    }
    syncHandle = null;
  }

  currentTakeId = takeId;
  totalFrames = 0;
  memChunks = [];
  resetPeakAccumulator();
  reader?.clear();

  syncHandle = await openOpfsTake(takeId);
  usingOpfs = syncHandle !== null;

  drainTimer = setInterval(drainAll, 20);
  self.postMessage({ type: "started", takeId, opfs: usingOpfs });
}

async function handleStop(): Promise<void> {
  // Give the AudioWorklet ~15ms to consume SetRecording(false) before final drain.
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  if (drainTimer !== null) {
    clearInterval(drainTimer);
    drainTimer = null;
  }
  drainAll();

  const frames = totalFrames;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);

  if (usingOpfs && syncHandle) {
    const chunkBuf = new Float32Array(DRAIN_FRAMES * 2);
    let readFrames = 0;
    while (readFrames < frames) {
      const n = Math.min(DRAIN_FRAMES, frames - readFrames);
      const sub = chunkBuf.subarray(0, n * 2);
      syncHandle.read(sub, { at: readFrames * 8 });
      for (let i = 0; i < n; i++) {
        left[readFrames + i] = sub[i * 2] ?? 0;
        right[readFrames + i] = sub[i * 2 + 1] ?? 0;
      }
      readFrames += n;
    }
    try {
      syncHandle.flush();
      syncHandle.close();
    } catch {
      // Ignore close failures
    }
    syncHandle = null;
  } else {
    let offset = 0;
    for (const chunk of memChunks) {
      const n = chunk.length >>> 1;
      for (let i = 0; i < n; i++) {
        left[offset + i] = chunk[i * 2] ?? 0;
        right[offset + i] = chunk[i * 2 + 1] ?? 0;
      }
      offset += n;
    }
    memChunks = [];
  }

  const droppedFrames = reader ? reader.droppedFrames() : 0;
  self.postMessage(
    {
      type: "stopped",
      takeId: currentTakeId,
      left,
      right,
      totalFrames: frames,
      droppedFrames,
      opfs: usingOpfs,
    },
    { transfer: [left.buffer, right.buffer] },
  );
}

self.onmessage = (ev: MessageEvent<WorkerInMsg>) => {
  const msg = ev.data;
  if (msg.type === "init") {
    reader = new RecRingReader(msg.recSab);
  } else if (msg.type === "start") {
    void handleStart(msg.takeId);
  } else if (msg.type === "stop") {
    void handleStop();
  }
};
