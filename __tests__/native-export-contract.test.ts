import { describe, expect, it } from "vitest";
import type { RenderPlan } from "../lib/render-plan/types";
import { createExportRunner, ExportError, ExportUnavailableError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";

// ---------------------------------------------------------------------------
// Hand-written fakes
// ---------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type NativeResult = { uri: string; durationSec: number };
type ProgressEvent = { phase: string; progress: number };

function nativeError(code: string, message = `native ${code}`): Error {
  return Object.assign(new Error(message), { code });
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function until(cond: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

const plan = {
  version: 1,
  marker: "plan-under-test",
  nested: { list: [1, 2, 3], text: "日本語" },
} as unknown as RenderPlan;

const project = { id: "project" } as never;
const settings = { quality: "high", fps: 30, codec: "h264" } as never;

function createHarness(options: { native?: boolean } = {}) {
  const log: string[] = [];
  let jobSeq = 0;
  let outSeq = 0;

  const exportCalls: Array<{
    planJson: string;
    outputUri: string;
    jobId: string;
    d: Deferred<NativeResult>;
  }> = [];
  const cancelCalls: string[] = [];
  const listeners: Array<{
    cb: (e: { jobId: string; progress: number }) => void;
    removed: number;
  }> = [];
  const permissionCalls: number[] = [];
  const saveCalls: string[] = [];
  const deleteCalls: string[] = [];
  const sweepCalls: number[] = [];
  const buildPlanCalls: unknown[][] = [];
  const jobIds: string[] = [];
  const outputUris: string[] = [];

  const impl = {
    buildPlan: (): RenderPlan => plan,
    permission: (): Promise<boolean> => Promise.resolve(true),
    save: (): Promise<string> => Promise.resolve("asset://saved/1"),
    del: (): Promise<void> => Promise.resolve(),
    sweep: (): Promise<void> => Promise.resolve(),
    cancel: (): Promise<void> => Promise.resolve(),
  };

  const native: NativeExportModule = {
    export(planJson: string, outputUri: string, jobId: string) {
      log.push("native.export");
      const d = deferred<NativeResult>();
      exportCalls.push({ planJson, outputUri, jobId, d });
      return d.promise;
    },
    cancel(jobId: string) {
      log.push("native.cancel");
      cancelCalls.push(jobId);
      return impl.cancel();
    },
    addListener(_name: "onProgress", cb: (e: { jobId: string; progress: number }) => void) {
      log.push("native.addListener");
      const entry = { cb, removed: 0 };
      listeners.push(entry);
      return {
        remove() {
          log.push("listener.remove");
          entry.removed += 1;
        },
      };
    },
  };

  const deps = {
    native: options.native === false ? null : native,
    buildPlan(...args: unknown[]) {
      log.push("buildPlan");
      buildPlanCalls.push(args);
      return impl.buildPlan();
    },
    requestSavePermission() {
      log.push("requestSavePermission");
      permissionCalls.push(1);
      return impl.permission();
    },
    newJobId() {
      const id = `job-${++jobSeq}`;
      jobIds.push(id);
      return id;
    },
    newOutputUri() {
      const uri = `file:///cache/export_${++outSeq}.mp4`;
      outputUris.push(uri);
      return uri;
    },
    sweepStale() {
      log.push("sweepStale");
      sweepCalls.push(1);
      return impl.sweep();
    },
    deleteFile(uri: string) {
      log.push("deleteFile");
      deleteCalls.push(uri);
      return impl.del();
    },
    saveToLibrary(uri: string) {
      log.push("saveToLibrary");
      saveCalls.push(uri);
      return impl.save();
    },
  } as unknown as ExportDeps;

  const runner = createExportRunner(deps);

  /** Emit a native progress event to every listener ever registered (even removed ones). */
  function emit(jobId: string, progress: number) {
    for (const l of listeners) l.cb({ jobId, progress });
  }

  /** Start a run; progress events are recorded in `events` and in `log`. */
  function start() {
    const events: ProgressEvent[] = [];
    const onProgress = (p: ProgressEvent) => {
      events.push({ phase: p.phase, progress: p.progress });
      log.push(`progress:${p.phase}:${p.progress}`);
    };
    const p = runner.run(project, settings, onProgress as never);
    // Prevent unhandled-rejection noise; tests still await `p` themselves.
    p.catch(() => undefined);
    return { p, events };
  }

  async function toEncoding(index = 0) {
    await until(() => exportCalls.length > index, `native.export call #${index + 1}`);
    return exportCalls[index]!;
  }

  function succeed(index = 0, overrides: Partial<NativeResult> = {}) {
    const call = exportCalls[index]!;
    call.d.resolve({ uri: call.outputUri, durationSec: 5, ...overrides });
  }

  return {
    log,
    runner,
    native,
    deps,
    impl,
    exportCalls,
    cancelCalls,
    listeners,
    permissionCalls,
    saveCalls,
    deleteCalls,
    sweepCalls,
    buildPlanCalls,
    jobIds,
    outputUris,
    emit,
    start,
    toEncoding,
    succeed,
  };
}

async function expectCode(p: Promise<unknown>, code: string): Promise<ExportError> {
  const err = await p.then(
    () => {
      throw new Error("expected rejection but promise resolved");
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ExportError);
  expect((err as ExportError).code).toBe(code);
  return err as ExportError;
}

const encodingValues = (events: ProgressEvent[]) =>
  events.filter((e) => e.phase === "encoding").map((e) => e.progress);
const savingValues = (events: ProgressEvent[]) =>
  events.filter((e) => e.phase === "saving").map((e) => e.progress);

function expectArrayCloseTo(actual: number[], expected: number[]) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, 6));
}

// ---------------------------------------------------------------------------
// Contract tests NX-01 .. NX-28
// ---------------------------------------------------------------------------

describe("native export contract (createExportRunner)", () => {
  it("NX-01 unavailable: native=null → ExportUnavailableError(code E_UNAVAILABLE), no deps called, onProgress 0 times", async () => {
    const h = createHarness({ native: false });
    const { p, events } = h.start();

    const err = await expectCode(p, "E_UNAVAILABLE");
    expect(err).toBeInstanceOf(ExportUnavailableError);
    expect(h.buildPlanCalls).toHaveLength(0);
    expect(h.permissionCalls).toHaveLength(0);
    expect(h.sweepCalls).toHaveLength(0);
    expect(h.deleteCalls).toHaveLength(0);
    expect(h.saveCalls).toHaveLength(0);
    expect(h.jobIds).toHaveLength(0);
    expect(h.outputUris).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("NX-02 happy path: order buildPlan→requestSavePermission→native.export→saveToLibrary→deleteFile, returns saveToLibrary value", async () => {
    const h = createHarness();
    h.impl.save = () => Promise.resolve("asset://saved/42");
    const { p } = h.start();
    await h.toEncoding();
    h.succeed();

    await expect(p).resolves.toBe("asset://saved/42");
    const ordered = h.log.filter((l) =>
      ["buildPlan", "requestSavePermission", "native.export", "saveToLibrary", "deleteFile"].includes(l),
    );
    expect(ordered).toEqual([
      "buildPlan",
      "requestSavePermission",
      "native.export",
      "saveToLibrary",
      "deleteFile",
    ]);
  });

  it("NX-03 export args: JSON.parse(planJson) deep-equals buildPlan result, outputUri = newOutputUri(), jobId = newJobId()", async () => {
    const h = createHarness();
    const { p } = h.start();
    const call = await h.toEncoding();
    h.succeed();
    await p;

    expect(JSON.parse(call.planJson)).toEqual(plan);
    expect(call.outputUri).toBe(h.outputUris[0]);
    expect(call.jobId).toBe(h.jobIds[0]);
    expect(h.exportCalls).toHaveLength(1);
  });

  it("NX-04 progress mapping: native 0/0.5/1 → encoding 0.05/0.475/0.9, saving 0.9 at save start, saving 1.0 exactly once at the end", async () => {
    const h = createHarness();
    const { p, events } = h.start();
    const call = await h.toEncoding();
    h.emit(call.jobId, 0);
    h.emit(call.jobId, 0.5);
    h.emit(call.jobId, 1);
    h.succeed();
    await p;

    expect(events[0]).toEqual({ phase: "preparing", progress: 0 });
    expectArrayCloseTo(encodingValues(events), [0.05, 0.475, 0.9]);
    expectArrayCloseTo(savingValues(events), [0.9, 1.0]);
    expect(events.filter((e) => e.progress === 1)).toHaveLength(1);
    expect(events[events.length - 1]).toEqual({ phase: "saving", progress: 1 });

    const idx = (needle: string) => h.log.indexOf(needle);
    expect(idx("progress:saving:0.9")).toBeGreaterThan(-1);
    expect(idx("progress:saving:0.9")).toBeLessThan(idx("saveToLibrary"));
    expect(idx("deleteFile")).toBeLessThan(idx("progress:saving:1"));
  });

  it("NX-05 progress monotonic: native 0.4→0.2→0.6 forwards a non-decreasing sequence (0.2 dropped)", async () => {
    const h = createHarness();
    const { p, events } = h.start();
    const call = await h.toEncoding();
    h.emit(call.jobId, 0.4);
    h.emit(call.jobId, 0.2);
    h.emit(call.jobId, 0.6);
    h.succeed();
    await p;

    expectArrayCloseTo(encodingValues(events), [0.05 + 0.85 * 0.4, 0.05 + 0.85 * 0.6]);
    const all = events.map((e) => e.progress);
    for (let i = 1; i < all.length; i++) {
      expect(all[i]!).toBeGreaterThanOrEqual(all[i - 1]!);
    }
  });

  it("NX-06 progress sanitize: NaN/Infinity dropped, -1→0 and 2→1 clamped, every forwarded value within [0,1]", async () => {
    const h = createHarness();
    const { p, events } = h.start();
    const call = await h.toEncoding();
    h.emit(call.jobId, Number.NaN);
    h.emit(call.jobId, Number.POSITIVE_INFINITY);
    h.emit(call.jobId, Number.NEGATIVE_INFINITY);
    h.emit(call.jobId, -1);
    h.emit(call.jobId, 2);
    h.succeed();
    await p;

    expectArrayCloseTo(encodingValues(events), [0.05, 0.9]);
    for (const e of events) {
      expect(Number.isFinite(e.progress)).toBe(true);
      expect(e.progress).toBeGreaterThanOrEqual(0);
      expect(e.progress).toBeLessThanOrEqual(1);
    }
  });

  it("NX-07 progress jobId: events with a different jobId never reach onProgress", async () => {
    const h = createHarness();
    const { p, events } = h.start();
    const call = await h.toEncoding();
    h.emit("someone-else", 0.8);
    h.emit(call.jobId, 0.5);
    h.emit("someone-else", 0.95);
    h.succeed();
    await p;

    expectArrayCloseTo(encodingValues(events), [0.475]);
  });

  it("NX-08 no early 1.0: native progress 1 then E_ENCODER reject → max onProgress value < 1", async () => {
    const h = createHarness();
    const { p, events } = h.start();
    const call = await h.toEncoding();
    h.emit(call.jobId, 1);
    call.d.reject(nativeError("E_ENCODER"));

    await expectCode(p, "E_ENCODER");
    expect(events.length).toBeGreaterThan(0);
    expect(Math.max(...events.map((e) => e.progress))).toBeLessThan(1);
  });

  it.each([
    { label: "success", finish: "success" },
    { label: "failure", finish: "failure" },
    { label: "cancel", finish: "cancel" },
  ] as const)(
    "NX-09 listener: $label → remove() exactly once, events after settle are not delivered",
    async ({ finish }) => {
      const h = createHarness();
      const { p, events } = h.start();
      const call = await h.toEncoding();
      h.emit(call.jobId, 0.3);

      if (finish === "success") {
        h.succeed();
        await p;
      } else if (finish === "failure") {
        call.d.reject(nativeError("E_ENCODER"));
        await expectCode(p, "E_ENCODER");
      } else {
        expect(h.runner.cancel()).toBe(true);
        call.d.reject(nativeError("E_CANCELLED"));
        await expectCode(p, "E_CANCELLED");
      }

      expect(h.listeners).toHaveLength(1);
      expect(h.listeners[0]!.removed).toBe(1);

      const before = events.length;
      h.emit(call.jobId, 0.7);
      await tick();
      expect(events).toHaveLength(before);
    },
  );

  it("NX-10 busy: second run while running → E_BUSY, native.export once in total, second run touches no sweepStale/deleteFile, first run succeeds", async () => {
    const h = createHarness();
    const first = h.start();
    await h.toEncoding();
    expect(h.sweepCalls).toHaveLength(1);

    const second = h.start();
    await expectCode(second.p, "E_BUSY");
    expect(second.events).toHaveLength(0);
    expect(h.sweepCalls).toHaveLength(1);
    expect(h.deleteCalls).toHaveLength(0);
    expect(h.exportCalls).toHaveLength(1);

    h.succeed();
    await expect(first.p).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
  });

  it("NX-11 cancel idle: cancel() with nothing running → false, native.cancel not called", () => {
    const h = createHarness();

    expect(h.runner.cancel()).toBe(false);
    expect(h.cancelCalls).toHaveLength(0);
  });

  it("NX-12 cancel before start: cancel() while permission is pending → true, run rejects E_CANCELLED, native.export and saveToLibrary never called", async () => {
    const h = createHarness();
    const permission = deferred<boolean>();
    h.impl.permission = () => permission.promise;
    const { p } = h.start();
    await until(() => h.permissionCalls.length === 1, "permission request");

    expect(h.runner.cancel()).toBe(true);
    permission.resolve(true);

    await expectCode(p, "E_CANCELLED");
    expect(h.exportCalls).toHaveLength(0);
    expect(h.saveCalls).toHaveLength(0);
    expect(h.cancelCalls).toHaveLength(0);
  });

  it("NX-13 cancel during encode: cancel() → true, native.cancel(jobId) once, native E_CANCELLED → run E_CANCELLED, deleteFile(outputUri) once, no save", async () => {
    const h = createHarness();
    const { p } = h.start();
    const call = await h.toEncoding();

    expect(h.runner.cancel()).toBe(true);
    expect(h.cancelCalls).toEqual([call.jobId]);
    call.d.reject(nativeError("E_CANCELLED"));

    await expectCode(p, "E_CANCELLED");
    expect(h.cancelCalls).toEqual([call.jobId]);
    expect(h.deleteCalls).toEqual([call.outputUri]);
    expect(h.saveCalls).toHaveLength(0);
  });

  it("NX-14 double cancel: cancel() twice → native.cancel once, run rejects exactly once", async () => {
    const h = createHarness();
    const { p } = h.start();
    const call = await h.toEncoding();
    let settleCount = 0;
    p.then(
      () => (settleCount += 1),
      () => (settleCount += 1),
    );

    expect(h.runner.cancel()).toBe(true);
    expect(h.runner.cancel()).toBe(true);
    expect(h.cancelCalls).toEqual([call.jobId]);
    call.d.reject(nativeError("E_CANCELLED"));

    await expectCode(p, "E_CANCELLED");
    await tick();
    expect(settleCount).toBe(1);
    expect(h.cancelCalls).toHaveLength(1);
    expect(h.deleteCalls).toEqual([call.outputUri]);
  });

  it("NX-15 cancel loses race: cancel() then native resolves successfully → E_CANCELLED, deleteFile(outputUri) once, no save, no progress 1", async () => {
    const h = createHarness();
    const { p, events } = h.start();
    const call = await h.toEncoding();

    expect(h.runner.cancel()).toBe(true);
    h.succeed();

    await expectCode(p, "E_CANCELLED");
    expect(h.deleteCalls).toEqual([call.outputUri]);
    expect(h.saveCalls).toHaveLength(0);
    expect(events.filter((e) => e.progress === 1)).toHaveLength(0);
    expect(savingValues(events)).toHaveLength(0);
  });

  it("NX-16 cancel then other error: cancel() then native E_ENCODER → run rejects E_CANCELLED", async () => {
    const h = createHarness();
    const { p } = h.start();
    const call = await h.toEncoding();

    expect(h.runner.cancel()).toBe(true);
    call.d.reject(nativeError("E_ENCODER"));

    await expectCode(p, "E_CANCELLED");
    expect(h.deleteCalls).toEqual([call.outputUri]);
  });

  it("NX-17 cancel during saving: cancel() while saveToLibrary pending → false, native.cancel not called, run succeeds", async () => {
    const h = createHarness();
    const save = deferred<string>();
    h.impl.save = () => save.promise;
    const { p } = h.start();
    await h.toEncoding();
    h.succeed();
    await until(() => h.saveCalls.length === 1, "saveToLibrary call");

    expect(h.runner.cancel()).toBe(false);
    expect(h.cancelCalls).toHaveLength(0);
    save.resolve("asset://saved/late");

    await expect(p).resolves.toBe("asset://saved/late");
    expect(h.cancelCalls).toHaveLength(0);
  });

  it("NX-18 cancel after completion: cancel() → false, native.cancel not called, next run does not fail with E_BUSY", async () => {
    const h = createHarness();
    const first = h.start();
    await h.toEncoding(0);
    h.succeed(0);
    await first.p;

    expect(h.runner.cancel()).toBe(false);
    expect(h.cancelCalls).toHaveLength(0);

    const second = h.start();
    await h.toEncoding(1);
    h.succeed(1);
    await expect(second.p).resolves.toBe("asset://saved/1");
  });

  it("NX-19 native.cancel rejects: no unhandled rejection, run settles with the native.export outcome", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const h = createHarness();
      h.impl.cancel = () => Promise.reject(new Error("cancel boom"));
      const { p } = h.start();
      const call = await h.toEncoding();

      h.runner.cancel();
      call.d.reject(nativeError("E_CANCELLED"));

      const err = await expectCode(p, "E_CANCELLED");
      expect(err.message).not.toContain("cancel boom");
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it.each([
    "E_PLAN_VERSION",
    "E_PLAN_INVALID",
    "E_INPUT_UNREADABLE",
    "E_OUTPUT_UNWRITABLE",
    "E_CODEC_UNSUPPORTED",
    "E_ENCODER",
    "E_INTERRUPTED",
  ])("NX-20 error mapping: native %s → same code, deleteFile once, no save", async (code) => {
    const h = createHarness();
    const { p } = h.start();
    const call = await h.toEncoding();
    call.d.reject(nativeError(code));

    await expectCode(p, code);
    expect(h.deleteCalls).toEqual([call.outputUri]);
    expect(h.saveCalls).toHaveLength(0);
  });

  it("NX-21 unknown error: Error('boom') without code → E_UNKNOWN and message contains 'boom'", async () => {
    const h = createHarness();
    const { p } = h.start();
    const call = await h.toEncoding();
    call.d.reject(new Error("boom"));

    const err = await expectCode(p, "E_UNKNOWN");
    expect(err.message).toContain("boom");
  });

  it("NX-22 permission denied: requestSavePermission false → E_PERMISSION, native.export never called", async () => {
    const h = createHarness();
    h.impl.permission = () => Promise.resolve(false);
    const { p } = h.start();

    await expectCode(p, "E_PERMISSION");
    expect(h.exportCalls).toHaveLength(0);
    expect(h.saveCalls).toHaveLength(0);
  });

  it("NX-23 plan error passthrough: buildPlan throws → same instance rejected (toBe), no permission request", async () => {
    const h = createHarness();
    const planError = new Error("plan broke");
    h.impl.buildPlan = () => {
      throw planError;
    };
    const { p } = h.start();

    await expect(p).rejects.toBe(planError);
    expect(h.permissionCalls).toHaveLength(0);
    expect(h.exportCalls).toHaveLength(0);
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NX-24 save failure: saveToLibrary rejects → E_SAVE, deleteFile(outputUri) once, no progress 1", async () => {
    const h = createHarness();
    h.impl.save = () => Promise.reject(new Error("album write failed"));
    const { p, events } = h.start();
    const call = await h.toEncoding();
    h.succeed();

    await expectCode(p, "E_SAVE");
    expect(h.deleteCalls).toEqual([call.outputUri]);
    expect(events.filter((e) => e.progress === 1)).toHaveLength(0);
  });

  it.each([
    { label: "durationSec NaN", result: () => ({ durationSec: Number.NaN }) },
    { label: "durationSec 0", result: () => ({ durationSec: 0 }) },
    { label: "uri differs from outputUri", result: () => ({ uri: "file:///elsewhere/other.mp4" }) },
  ])("NX-25 invalid native result: $label → E_ENCODER, no save, deleteFile once", async ({ result }) => {
    const h = createHarness();
    const { p } = h.start();
    const call = await h.toEncoding();
    h.succeed(0, result());

    await expectCode(p, "E_ENCODER");
    expect(h.saveCalls).toHaveLength(0);
    expect(h.deleteCalls).toEqual([call.outputUri]);
  });

  it.each([
    { label: "success keeps the success value", fail: false },
    { label: "failure keeps the original code", fail: true },
  ])("NX-26 cleanup failure silent: deleteFile rejects, $label", async ({ fail }) => {
    const h = createHarness();
    h.impl.del = () => Promise.reject(new Error("cleanup exploded"));
    h.impl.save = () => Promise.resolve("asset://saved/ok");
    const { p } = h.start();
    const call = await h.toEncoding();

    if (fail) {
      call.d.reject(nativeError("E_CODEC_UNSUPPORTED"));
      await expectCode(p, "E_CODEC_UNSUPPORTED");
    } else {
      h.succeed();
      await expect(p).resolves.toBe("asset://saved/ok");
    }
    expect(h.deleteCalls).toEqual([call.outputUri]);
  });

  it.each([
    { label: "after failure", mode: "failure" },
    { label: "after cancel", mode: "cancel" },
  ] as const)("NX-27 state reset: $label isRunning() is false and the next run succeeds", async ({ mode }) => {
    const h = createHarness();
    const first = h.start();
    const call = await h.toEncoding(0);
    expect(h.runner.isRunning()).toBe(true);

    if (mode === "failure") {
      call.d.reject(nativeError("E_ENCODER"));
      await expectCode(first.p, "E_ENCODER");
    } else {
      expect(h.runner.cancel()).toBe(true);
      call.d.reject(nativeError("E_CANCELLED"));
      await expectCode(first.p, "E_CANCELLED");
    }
    expect(h.runner.isRunning()).toBe(false);

    const second = h.start();
    await h.toEncoding(1);
    h.succeed(1);
    await expect(second.p).resolves.toBe("asset://saved/1");
    expect(h.runner.isRunning()).toBe(false);
  });

  it.each([
    { label: "sweepStale called once per run (2 runs → 2 calls)", rejects: false, runs: 2 },
    { label: "sweepStale rejecting is ignored and the run continues", rejects: true, runs: 1 },
  ])("NX-28 sweep: $label", async ({ rejects, runs }) => {
    const h = createHarness();
    if (rejects) h.impl.sweep = () => Promise.reject(new Error("sweep failed"));

    for (let i = 0; i < runs; i++) {
      const r = h.start();
      await h.toEncoding(i);
      h.succeed(i);
      await expect(r.p).resolves.toBe("asset://saved/1");
    }
    expect(h.sweepCalls).toHaveLength(runs);
  });
});
