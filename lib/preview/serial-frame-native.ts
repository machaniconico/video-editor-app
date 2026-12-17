import type { FrameImage, FrameNativeModule } from "./paused-frame";

/**
 * The native frame renderer has a single slot: a second `renderFrame` while one is in flight is
 * rejected with E_BUSY. Every paused-frame preview (e.g. the graded "after" and the bypassed
 * "before" of the split compare) goes through one shared wrapper so calls run strictly one at a
 * time, in request order. A request cancelled while still queued never reaches native and rejects
 * with E_CANCELLED (callers ignore rejections of jobs they cancelled).
 */
export function serializeFrameNative(native: FrameNativeModule | null): FrameNativeModule | null {
  if (!native || typeof native.renderFrame !== "function") return native;
  let tail: Promise<void> = Promise.resolve();
  const queued = new Map<string, () => void>();
  return {
    get capabilities() {
      return native.capabilities;
    },
    get renderFrameVersion() {
      return native.renderFrameVersion;
    },
    renderFrame(planJson, frameIndex, outputUri, requestId) {
      return new Promise<FrameImage>((resolve, reject) => {
        let cancelled = false;
        queued.set(requestId, () => {
          cancelled = true;
          queued.delete(requestId);
          reject(Object.assign(new Error("Frame request cancelled before it started"), { code: "E_CANCELLED" }));
        });
        tail = tail.then(async () => {
          if (cancelled) return;
          queued.delete(requestId);
          try {
            resolve(await native.renderFrame(planJson, frameIndex, outputUri, requestId));
          } catch (error) {
            reject(error);
          }
        });
      });
    },
    cancelFrame(requestId) {
      const cancelQueued = queued.get(requestId);
      if (cancelQueued) {
        cancelQueued();
        return Promise.resolve();
      }
      return native.cancelFrame(requestId);
    },
  };
}
