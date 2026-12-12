interface SyncAccessHandle {
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  truncate(newSize: number): void;
  getSize(): number;
}

interface FileHandleWithSync extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
}

interface DirHandleWithEntries extends FileSystemDirectoryHandle {
  keys(): AsyncIterableIterator<string>;
}

type StorageInMsg =
  | { type: "saveProject"; reqId: number; json: string }
  | { type: "saveAsset"; reqId: number; assetId: number; left: Float32Array; right: Float32Array }
  | { type: "deleteAsset"; reqId: number; assetId: number }
  | { type: "loadAssets"; reqId: number; assets: { id: number; lengthSamples: number }[] }
  | { type: "loadProject"; reqId: number }
  | { type: "clearProject"; reqId: number };

interface LoadedAssetPcm {
  readonly id: number;
  readonly left: Float32Array;
  readonly right: Float32Array;
}

const PROJECT_DIR = "project";
const ASSETS_DIR = "assets";
const PROJECT_FILE = "project.json";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function getDirs(): Promise<{ projDir: DirHandleWithEntries; assetsDir: DirHandleWithEntries } | null> {
  if (!navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const projDir = (await root.getDirectoryHandle(PROJECT_DIR, { create: true })) as DirHandleWithEntries;
    const assetsDir = (await projDir.getDirectoryHandle(ASSETS_DIR, { create: true })) as DirHandleWithEntries;
    return { projDir, assetsDir };
  } catch {
    return null;
  }
}

async function writeBytes(dir: FileSystemDirectoryHandle, name: string, bytes: Uint8Array): Promise<boolean> {
  const fh = (await dir.getFileHandle(name, { create: true })) as FileHandleWithSync;
  if (typeof fh.createSyncAccessHandle !== "function") return false;
  const handle = await fh.createSyncAccessHandle();
  try {
    handle.truncate(0);
    if (bytes.byteLength > 0) {
      handle.write(bytes, { at: 0 });
    }
    handle.flush();
    return true;
  } finally {
    handle.close();
  }
}

async function readBytes(dir: FileSystemDirectoryHandle, name: string): Promise<Uint8Array | null> {
  let fh: FileHandleWithSync;
  try {
    fh = (await dir.getFileHandle(name, { create: false })) as FileHandleWithSync;
  } catch {
    return null;
  }
  if (typeof fh.createSyncAccessHandle !== "function") return null;
  const handle = await fh.createSyncAccessHandle();
  try {
    const size = handle.getSize();
    if (size <= 0) return null;
    const out = new Uint8Array(size);
    handle.read(out, { at: 0 });
    return out;
  } finally {
    handle.close();
  }
}

async function handleSaveProject(reqId: number, json: string): Promise<void> {
  const dirs = await getDirs();
  if (!dirs) {
    self.postMessage({ type: "ack", reqId, ok: false, available: false });
    return;
  }
  try {
    const ok = await writeBytes(dirs.projDir, PROJECT_FILE, encoder.encode(json));
    self.postMessage({ type: "ack", reqId, ok, available: ok });
  } catch {
    self.postMessage({ type: "ack", reqId, ok: false, available: true });
  }
}

async function handleSaveAsset(
  reqId: number,
  assetId: number,
  left: Float32Array,
  right: Float32Array,
): Promise<void> {
  const dirs = await getDirs();
  if (!dirs) {
    self.postMessage({ type: "ack", reqId, ok: false, available: false });
    return;
  }
  try {
    const len = Math.min(left.length, right.length);
    const fh = (await dirs.assetsDir.getFileHandle(`asset-${assetId}.f32`, { create: true })) as FileHandleWithSync;
    if (typeof fh.createSyncAccessHandle !== "function") {
      self.postMessage({ type: "ack", reqId, ok: false, available: false });
      return;
    }
    const handle = await fh.createSyncAccessHandle();
    try {
      handle.truncate(0);
      const leftView = new Uint8Array(left.buffer, left.byteOffset, len * 4);
      const rightView = new Uint8Array(right.buffer, right.byteOffset, len * 4);
      handle.write(leftView, { at: 0 });
      handle.write(rightView, { at: len * 4 });
      handle.flush();
    } finally {
      handle.close();
    }
    self.postMessage({ type: "ack", reqId, ok: true, available: true });
  } catch {
    self.postMessage({ type: "ack", reqId, ok: false, available: true });
  }
}

async function handleDeleteAsset(reqId: number, assetId: number): Promise<void> {
  const dirs = await getDirs();
  if (!dirs) {
    self.postMessage({ type: "ack", reqId, ok: false, available: false });
    return;
  }
  try {
    await dirs.assetsDir.removeEntry(`asset-${assetId}.f32`);
  } catch {
    // Already removed or never saved
  }
  self.postMessage({ type: "ack", reqId, ok: true, available: true });
}

async function readAssetPcmList(
  assetsDir: FileSystemDirectoryHandle,
  assetMeta: readonly { id: number; lengthSamples: number }[],
): Promise<{ assets: LoadedAssetPcm[]; transfers: Transferable[] }> {
  const assets: LoadedAssetPcm[] = [];
  const transfers: Transferable[] = [];
  for (const meta of assetMeta) {
    if (typeof meta.id !== "number" || typeof meta.lengthSamples !== "number" || meta.lengthSamples <= 0) {
      continue;
    }
    const raw = await readBytes(assetsDir, `asset-${meta.id}.f32`);
    const expectedBytes = meta.lengthSamples * 8;
    if (!raw || raw.byteLength < expectedBytes) continue;
    const left = new Float32Array(meta.lengthSamples);
    const right = new Float32Array(meta.lengthSamples);
    new Uint8Array(left.buffer).set(raw.subarray(0, meta.lengthSamples * 4));
    new Uint8Array(right.buffer).set(raw.subarray(meta.lengthSamples * 4, expectedBytes));
    assets.push({ id: meta.id, left, right });
    transfers.push(left.buffer, right.buffer);
  }
  return { assets, transfers };
}

async function handleLoadAssets(
  reqId: number,
  assetMeta: readonly { id: number; lengthSamples: number }[],
): Promise<void> {
  const dirs = await getDirs();
  if (!dirs) {
    self.postMessage({ type: "assetsLoaded", reqId, available: false, assets: [] });
    return;
  }
  try {
    const { assets, transfers } = await readAssetPcmList(dirs.assetsDir, assetMeta);
    self.postMessage({ type: "assetsLoaded", reqId, available: true, assets }, { transfer: transfers });
  } catch {
    self.postMessage({ type: "assetsLoaded", reqId, available: true, assets: [] });
  }
}

async function handleLoadProject(reqId: number): Promise<void> {
  const dirs = await getDirs();
  if (!dirs) {
    self.postMessage({ type: "loaded", reqId, available: false, json: null, assets: [] });
    return;
  }
  try {
    const jsonBytes = await readBytes(dirs.projDir, PROJECT_FILE);
    if (!jsonBytes) {
      self.postMessage({ type: "loaded", reqId, available: true, json: null, assets: [] });
      return;
    }
    const json = decoder.decode(jsonBytes);
    const parsed = JSON.parse(json) as { assets?: { id: number; lengthSamples: number }[] };
    const assetMeta = Array.isArray(parsed.assets) ? parsed.assets : [];
    const { assets, transfers } = await readAssetPcmList(dirs.assetsDir, assetMeta);
    self.postMessage({ type: "loaded", reqId, available: true, json, assets }, { transfer: transfers });
  } catch {
    self.postMessage({ type: "loaded", reqId, available: true, json: null, assets: [] });
  }
}

async function handleClearProject(reqId: number): Promise<void> {
  const dirs = await getDirs();
  if (!dirs) {
    self.postMessage({ type: "ack", reqId, ok: false, available: false });
    return;
  }
  try {
    try {
      await dirs.projDir.removeEntry(PROJECT_FILE);
    } catch {
      // Ignore missing project.json
    }
    if (typeof dirs.assetsDir.keys === "function") {
      const names: string[] = [];
      for await (const key of dirs.assetsDir.keys()) {
        names.push(key);
      }
      for (const name of names) {
        try {
          await dirs.assetsDir.removeEntry(name);
        } catch {
          // Ignore removal error
        }
      }
    }
    self.postMessage({ type: "ack", reqId, ok: true, available: true });
  } catch {
    self.postMessage({ type: "ack", reqId, ok: false, available: true });
  }
}

// Serialize all OPFS operations in FIFO order so concurrent saves never race on SyncAccessHandle.
let opQueue: Promise<void> = Promise.resolve();

self.onmessage = (ev: MessageEvent<StorageInMsg>) => {
  const msg = ev.data;
  opQueue = opQueue.then(async () => {
    switch (msg.type) {
      case "saveProject":
        await handleSaveProject(msg.reqId, msg.json);
        break;
      case "saveAsset":
        await handleSaveAsset(msg.reqId, msg.assetId, msg.left, msg.right);
        break;
      case "deleteAsset":
        await handleDeleteAsset(msg.reqId, msg.assetId);
        break;
      case "loadAssets":
        await handleLoadAssets(msg.reqId, msg.assets);
        break;
      case "loadProject":
        await handleLoadProject(msg.reqId);
        break;
      case "clearProject":
        await handleClearProject(msg.reqId);
        break;
    }
  });
};
