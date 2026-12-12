import ProjectStorageWorker from "../workers/projectStorageWorker?worker";

export interface StoredAssetPcm {
  readonly id: number;
  readonly left: Float32Array;
  readonly right: Float32Array;
}

export interface LoadedOpfsProject {
  readonly available: boolean;
  readonly json: string | null;
  readonly assets: readonly StoredAssetPcm[];
}

type WorkerOutMsg =
  | { type: "ack"; reqId: number; ok: boolean; available: boolean }
  | { type: "assetsLoaded"; reqId: number; available: boolean; assets: StoredAssetPcm[] }
  | { type: "loaded"; reqId: number; available: boolean; json: string | null; assets: StoredAssetPcm[] };

export class ProjectStorageClient {
  private worker: Worker | null = null;
  private nextReqId = 1;
  private readonly pending = new Map<number, (msg: WorkerOutMsg) => void>();

  private ensureWorker(): Worker {
    if (!this.worker) {
      const worker = new ProjectStorageWorker();
      worker.onmessage = (ev: MessageEvent<WorkerOutMsg>) => {
        const msg = ev.data;
        const resolve = this.pending.get(msg.reqId);
        if (resolve) {
          this.pending.delete(msg.reqId);
          resolve(msg);
        }
      };
      this.worker = worker;
    }
    return this.worker;
  }

  private request<T extends WorkerOutMsg>(post: (worker: Worker, reqId: number) => void): Promise<T> {
    const worker = this.ensureWorker();
    const reqId = this.nextReqId++;
    return new Promise<T>((resolve) => {
      this.pending.set(reqId, resolve as (msg: WorkerOutMsg) => void);
      post(worker, reqId);
    });
  }

  async saveProject(json: string): Promise<{ ok: boolean; available: boolean }> {
    const res = await this.request<{ type: "ack"; reqId: number; ok: boolean; available: boolean }>((w, reqId) => {
      w.postMessage({ type: "saveProject", reqId, json });
    });
    return { ok: res.ok, available: res.available };
  }

  async saveAsset(assetId: number, left: Float32Array, right: Float32Array): Promise<boolean> {
    // Copy buffers before transferring to the storage worker so callers can also transfer to the audio worklet.
    const leftCopy = new Float32Array(left);
    const rightCopy = new Float32Array(right);
    const res = await this.request<{ type: "ack"; reqId: number; ok: boolean; available: boolean }>((w, reqId) => {
      w.postMessage({ type: "saveAsset", reqId, assetId, left: leftCopy, right: rightCopy }, [
        leftCopy.buffer,
        rightCopy.buffer,
      ]);
    });
    return res.ok;
  }

  async deleteAsset(assetId: number): Promise<void> {
    await this.request((w, reqId) => {
      w.postMessage({ type: "deleteAsset", reqId, assetId });
    });
  }

  async loadAssets(
    assets: readonly { id: number; lengthSamples: number }[],
  ): Promise<{ available: boolean; assets: readonly StoredAssetPcm[] }> {
    const res = await this.request<{
      type: "assetsLoaded";
      reqId: number;
      available: boolean;
      assets: StoredAssetPcm[];
    }>((w, reqId) => {
      w.postMessage({ type: "loadAssets", reqId, assets });
    });
    return { available: res.available, assets: res.assets };
  }

  async loadProject(): Promise<LoadedOpfsProject> {
    const res = await this.request<{
      type: "loaded";
      reqId: number;
      available: boolean;
      json: string | null;
      assets: StoredAssetPcm[];
    }>((w, reqId) => {
      w.postMessage({ type: "loadProject", reqId });
    });
    return { available: res.available, json: res.json, assets: res.assets };
  }

  async clearProject(): Promise<void> {
    await this.request((w, reqId) => {
      w.postMessage({ type: "clearProject", reqId });
    });
  }
}
