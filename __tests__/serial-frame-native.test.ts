import { describe, expect, it } from "vitest";
import type { FrameImage, FrameNativeModule } from "../lib/preview/paused-frame";
import { serializeFrameNative } from "../lib/preview/serial-frame-native";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Single-slot fake: a second renderFrame while one is in flight rejects with E_BUSY, like native. */
function singleSlotNative() {
  const started: string[] = [];
  const cancelled: string[] = [];
  const pending = new Map<string, { resolve: (image: FrameImage) => void; reject: (error: unknown) => void; uri: string; frameIndex: number }>();
  let inFlight = 0;
  let busyRejections = 0;
  const native: FrameNativeModule = {
    capabilities: ["look.lut33"],
    renderFrameVersion: 1,
    renderFrame(_json, frameIndex, uri, id) {
      if (inFlight > 0) {
        busyRejections++;
        return Promise.reject(Object.assign(new Error("busy"), { code: "E_BUSY" }));
      }
      inFlight++;
      started.push(id);
      return new Promise<FrameImage>((resolve, reject) => {
        pending.set(id, { resolve, reject, uri, frameIndex });
      }).finally(() => { inFlight--; });
    },
    cancelFrame(id) {
      cancelled.push(id);
      const job = pending.get(id);
      pending.delete(id);
      job?.reject(Object.assign(new Error("cancelled"), { code: "E_CANCELLED" }));
      return Promise.resolve();
    },
  };
  const finish = (id: string) => {
    const job = pending.get(id)!;
    pending.delete(id);
    job.resolve({ uri: job.uri, width: 10, height: 10, frameIndex: job.frameIndex });
  };
  return { native, started, cancelled, finish, busy: () => busyRejections };
}

describe("serializeFrameNative", () => {
  it("passes null and modules without renderFrame through unchanged", () => {
    expect(serializeFrameNative(null)).toBeNull();
    const legacy = { capabilities: [] } as unknown as FrameNativeModule;
    expect(serializeFrameNative(legacy)).toBe(legacy);
  });

  it("forwards capabilities and renderFrameVersion", () => {
    const fake = singleSlotNative();
    const wrapped = serializeFrameNative(fake.native)!;
    expect(wrapped.renderFrameVersion).toBe(1);
    expect(wrapped.capabilities).toEqual(["look.lut33"]);
  });

  it("runs overlapping requests one at a time in order (no E_BUSY)", async () => {
    const fake = singleSlotNative();
    const wrapped = serializeFrameNative(fake.native)!;
    const after = wrapped.renderFrame("{}", 3, "file:///a.png", "after");
    const before = wrapped.renderFrame("{}", 3, "file:///b.png", "before");
    await flush();
    expect(fake.started).toEqual(["after"]);
    fake.finish("after");
    await expect(after).resolves.toMatchObject({ uri: "file:///a.png" });
    await flush();
    expect(fake.started).toEqual(["after", "before"]);
    fake.finish("before");
    await expect(before).resolves.toMatchObject({ uri: "file:///b.png" });
    expect(fake.busy()).toBe(0);
  });

  it("a queued request cancelled before its turn never reaches native", async () => {
    const fake = singleSlotNative();
    const wrapped = serializeFrameNative(fake.native)!;
    const first = wrapped.renderFrame("{}", 0, "file:///1.png", "r1");
    const second = wrapped.renderFrame("{}", 0, "file:///2.png", "r2");
    const third = wrapped.renderFrame("{}", 0, "file:///3.png", "r3");
    await wrapped.cancelFrame("r2");
    await expect(second).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(fake.cancelled).toEqual([]);
    fake.finish("r1");
    await first;
    await flush();
    expect(fake.started).toEqual(["r1", "r3"]);
    fake.finish("r3");
    await expect(third).resolves.toMatchObject({ uri: "file:///3.png" });
    expect(fake.busy()).toBe(0);
  });

  it("cancelling the running request forwards to native and frees the slot for the next one", async () => {
    const fake = singleSlotNative();
    const wrapped = serializeFrameNative(fake.native)!;
    const first = wrapped.renderFrame("{}", 0, "file:///1.png", "r1");
    const second = wrapped.renderFrame("{}", 0, "file:///2.png", "r2");
    await flush();
    await wrapped.cancelFrame("r1");
    expect(fake.cancelled).toEqual(["r1"]);
    await expect(first).rejects.toMatchObject({ code: "E_CANCELLED" });
    await flush();
    expect(fake.started).toEqual(["r1", "r2"]);
    fake.finish("r2");
    await expect(second).resolves.toMatchObject({ uri: "file:///2.png" });
    expect(fake.busy()).toBe(0);
  });

  it("a native failure rejects that request only and the queue keeps going", async () => {
    const fake = singleSlotNative();
    const wrapped = serializeFrameNative(fake.native)!;
    const first = wrapped.renderFrame("{}", 0, "file:///1.png", "r1");
    const second = wrapped.renderFrame("{}", 0, "file:///2.png", "r2");
    await flush();
    await fake.native.cancelFrame("r1"); // native-side rejection, not via the wrapper
    await expect(first).rejects.toMatchObject({ code: "E_CANCELLED" });
    await flush();
    fake.finish("r2");
    await expect(second).resolves.toBeDefined();
  });
});
