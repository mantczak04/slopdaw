let cachedDevicePromise: Promise<GPUDevice | null> | null = null;

/** Shared WebGPU device singleton so multiple canvases (Timeline + Pro-EQ) never leak GPU contexts. */
export function getSharedGpuDevice(): Promise<GPUDevice | null> {
  if (cachedDevicePromise) return cachedDevicePromise;
  if (typeof navigator === "undefined" || !("gpu" in navigator) || !navigator.gpu) {
    return Promise.resolve(null);
  }
  cachedDevicePromise = (async () => {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) {
        cachedDevicePromise = null;
        return null;
      }
      const device = await adapter.requestDevice();
      device.addEventListener("uncapturederror", (ev) => {
        console.error("WebGPU uncaptured error:", ev.error.message);
      });
      void device.lost.then(() => {
        cachedDevicePromise = null;
      });
      return device;
    } catch {
      cachedDevicePromise = null;
      return null;
    }
  })();
  return cachedDevicePromise;
}
