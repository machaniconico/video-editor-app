/**
 * Runner negotiation for the look.lut33 feature (RenderPlan v2 slice 2). SPEC .omc/plans/render-plan-v2-lut-spec.md
 * section 6.4: NL-01, NL-02, NL-04, NL-05, NL-06. Test-author file written from the SPEC only; do not edit.
 *
 * NL-03 (all three look names on full capabilities) is PENDING the user's D1 decision; its insertion point is marked
 * `D1-INSERT NL-03` at the bottom of the describe block.
 *
 * NL-01..NL-05 are guards that already pass on the accepted geometry candidate (the runner's `negotiate` is generic).
 * NL-06 needs the real builder: red until `buildRenderPlan` emits the look and honours `omit: ["look.lut33"]`.
 *
 * The hand-written fakes follow the NX/NG harnesses (copied, not imported: those files are locked).
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import { buildRenderPlan } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan/types";

type NativeResult = { uri: string; durationSec: number };
type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(reason: unknown): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function until(cond: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

const GEOMETRY = ["geom.crop", "geom.flip"];
const FULL = ["geom.crop", "geom.flip", "look.lut33"];
const stubPlan = (requires: string[]) => ({ version: 2, requires, marker: "stub", nested: { list: [1, 2, 3] } }) as unknown as RenderPlan;

type CapabilitiesSpec = { absent: true } | { value: unknown };

/** `autoSucceed` resolves every native export at once, so a run that wrongly proceeds fails cleanly instead of hanging. */
function createHarness(options: { capabilities?: CapabilitiesSpec; plan?: unknown; autoSucceed?: boolean } = {}) {
  const log: string[] = [];
  let jobSeq = 0;
  let outSeq = 0;
  const exportCalls: Array<{ planJson: string; outputUri: string; jobId: string; d: Deferred<NativeResult> }> = [];
  const listeners: unknown[] = [];
  const permissionCalls: number[] = [];
  const saveCalls: string[] = [];
  const deleteCalls: string[] = [];
  const sweepCalls: number[] = [];
  const buildPlanCalls: unknown[][] = [];
  const jobIds: string[] = [];
  const outputUris: string[] = [];

  const impl = {
    plan: options.plan as unknown,
    buildPlan: (..._args: unknown[]): unknown => impl.plan,
  };

  const native = {
    export(planJson: string, outputUri: string, jobId: string) {
      log.push("native.export");
      const d = deferred<NativeResult>();
      exportCalls.push({ planJson, outputUri, jobId, d });
      if (options.autoSucceed) d.resolve({ uri: outputUri, durationSec: 5 });
      return d.promise;
    },
    cancel() {
      log.push("native.cancel");
      return Promise.resolve();
    },
    addListener() {
      log.push("native.addListener");
      listeners.push(1);
      return { remove() { log.push("listener.remove"); } };
    },
  } as NativeExportModule & { capabilities?: unknown };
  const spec = options.capabilities ?? { absent: true };
  if ("value" in spec) native.capabilities = spec.value;

  const deps = {
    native,
    buildPlan(...args: unknown[]) {
      log.push("buildPlan");
      buildPlanCalls.push(args);
      return impl.buildPlan(...args);
    },
    requestSavePermission() {
      log.push("requestSavePermission");
      permissionCalls.push(1);
      return Promise.resolve(true);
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
      return Promise.resolve();
    },
    deleteFile(uri: string) {
      log.push("deleteFile");
      deleteCalls.push(uri);
      return Promise.resolve();
    },
    saveToLibrary(uri: string) {
      log.push("saveToLibrary");
      saveCalls.push(uri);
      return Promise.resolve("asset://saved/1");
    },
  } as unknown as ExportDeps;

  const runner = createExportRunner(deps);
  const run = runner.run as unknown as (
    p: unknown, s: unknown, onProgress: (e: unknown) => void, opts?: unknown,
  ) => Promise<string>;

  /** Starts a run; the promise is guarded against unhandled rejection. */
  function start(runProject: unknown, runSettings: unknown, ...opts: unknown[]) {
    const p = run(runProject, runSettings, () => undefined, ...opts);
    p.catch(() => undefined);
    return p;
  }

  async function toEncoding(index = 0) {
    await until(() => exportCalls.length > index, `native.export call #${index + 1}`);
    return exportCalls[index]!;
  }
  function succeed(index = 0) {
    const call = exportCalls[index]!;
    call.d.resolve({ uri: call.outputUri, durationSec: 5 });
  }
  /** Nothing after plan negotiation ran (permission, ids, listener, native). */
  function expectUntouchedAfterPlan(sweeps: number) {
    expect(permissionCalls).toHaveLength(0);
    expect(jobIds).toHaveLength(0);
    expect(outputUris).toHaveLength(0);
    expect(listeners).toHaveLength(0);
    expect(exportCalls).toHaveLength(0);
    expect(saveCalls).toHaveLength(0);
    expect(deleteCalls).toHaveLength(0);
    expect(log).not.toContain("native.addListener");
    expect(log).not.toContain("native.export");
    expect(sweepCalls).toHaveLength(sweeps);
  }

  return { log, runner, impl, exportCalls, permissionCalls, saveCalls, deleteCalls, sweepCalls, buildPlanCalls, start, toEncoding, succeed, expectUntouchedAfterPlan };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error("expected rejection but promise resolved");
    },
    (error: unknown) => error,
  );
}
async function expectUnsupported(p: Promise<unknown>, missing: string[]): Promise<ExportUnsupportedError> {
  const err = await rejection(p);
  expect(err).toBeInstanceOf(ExportError);
  expect((err as ExportError).code).toBe("E_UNSUPPORTED_FEATURE");
  expect(err).toBeInstanceOf(ExportUnsupportedError);
  expect((err as ExportUnsupportedError).missing).toStrictEqual(missing);
  return err as ExportUnsupportedError;
}

// A real project for the end-to-end case. Quality "high" and the default clip keep it independent of the media.
const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const fakeProject = { id: "project" } as never;
function realProject(overrides: Record<string, unknown> = {}): VideoProject {
  return {
    id: "project",
    title: "look negotiation",
    videoUri: "file:///legacy.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
    trimStart: 0,
    trimEnd: 10,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [{
      id: "video", type: "video", label: "video", isMuted: false, isSolo: false, volume: 1, color: "#fff",
      clips: [{
        id: "c1", sourceUri: "file:///c1.mp4", name: "c1", duration: 10, trimStart: 0, trimEnd: 10,
        timelineOffset: 0, speed: 1, volume: 1,
        crop: { top: 10, right: 20, bottom: 30, left: 35 },
      }],
    }],
    ...overrides,
  } as unknown as VideoProject;
}
const warm40 = { id: "warm", name: "warm", intensity: 40 };
const buildAny = buildRenderPlan as unknown as (project: VideoProject, settings: ExportSettings, opts?: { omit?: readonly string[] | "v2" }) => any;

describe("export negotiation for look.lut33 (NL)", () => {
  it("NL-01 a plan requiring look.lut33 is refused on a geometry-only native, before anything else happens", async () => {
    const h = createHarness({ plan: stubPlan(["geom.crop", "look.lut33"]), capabilities: { value: GEOMETRY } });
    await expectUnsupported(h.start(fakeProject, settings), ["look.lut33"]);
    h.expectUntouchedAfterPlan(1);
    expect(h.buildPlanCalls).toHaveLength(1);
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NL-02b with the real builder: the plan of crop plus warm 40 runs on full capabilities with its data unchanged", async () => {
    const plan = buildAny(realProject({ filter: warm40 }), settings);
    // A real plan: this is red until the builder emits the look.
    expect(plan.requires).toStrictEqual(["geom.crop", "look.lut33"]);
    const [id] = Object.keys(plan.luts);
    expect(plan.luts[id].data).toHaveLength(143_748);

    const h = createHarness({ plan, capabilities: { value: FULL } });
    const p = h.start(fakeProject, settings);
    const call = await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");

    expect(call.planJson).toBe(JSON.stringify(plan));
    const sent = JSON.parse(call.planJson);
    expect(sent.luts[id].data).toBe(plan.luts[id].data);
    expect(sent.luts[id].data).toHaveLength(143_748);
    expect(sent).toStrictEqual(JSON.parse(JSON.stringify(plan)));
    expect(h.permissionCalls).toHaveLength(1);
  });

  it("NL-02 on full capabilities a plan with a 143,748-character payload runs and is sent byte for byte", async () => {
    const data = "A".repeat(143_748);
    const id = "0".repeat(64);
    const plan = { ...stubPlan(["look.lut33"]), luts: { [id]: { size: 33, format: "u8rgb", data } } } as unknown as RenderPlan;
    const h = createHarness({ plan, capabilities: { value: FULL } });
    const p = h.start(fakeProject, settings);
    const call = await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");
    expect(call.planJson).toBe(JSON.stringify(plan));
    expect(JSON.parse(call.planJson).luts[id].data.length).toBe(143_748);
  });

  // D1-INSERT NL-03: requires all three look names on full capabilities -> missing ["look.sharpness","look.vignette"]. Pending D1.

  it("NL-04 a native without capabilities misses both features, reported ascending", async () => {
    const h = createHarness({ plan: stubPlan(["geom.flip", "look.lut33"]) });
    await expectUnsupported(h.start(fakeProject, settings), ["geom.flip", "look.lut33"]);
    h.expectUntouchedAfterPlan(1);
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NL-05 omit [look.lut33] reaches buildPlan verbatim exactly once, and a geometry-only v2 result runs on a geometry-only native", async () => {
    const h = createHarness({ plan: stubPlan(GEOMETRY), capabilities: { value: GEOMETRY } });
    const omit = ["look.lut33"];
    const p = h.start(fakeProject, settings, { omit });
    const call = await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");

    expect(h.buildPlanCalls).toHaveLength(1);
    const [passedProject, passedSettings, passedOpts] = h.buildPlanCalls[0] as [unknown, unknown, { omit: string[] }];
    expect(passedProject).toBe(fakeProject);
    expect(passedSettings).toBe(settings);
    expect(passedOpts.omit).toBe(omit);
    expect(passedOpts).toStrictEqual({ omit: ["look.lut33"] });
    expect(JSON.parse(call.planJson).requires).toStrictEqual(GEOMETRY);
  });

  it("NL-06 crop plus warm 40 on a geometry-only native: refused first, then omit = error.missing sends the plan of the project without the filter", async () => {
    const h = createHarness({ capabilities: { value: GEOMETRY }, autoSucceed: true });
    h.impl.buildPlan = (...args: unknown[]) => buildAny(args[0] as VideoProject, args[1] as ExportSettings, args[2] as { omit?: readonly string[] });
    const filtered = realProject({ filter: warm40 });

    const error = await expectUnsupported(h.start(filtered, settings), ["look.lut33"]);
    h.expectUntouchedAfterPlan(1); // refused before any permission prompt
    expect(h.runner.isRunning()).toBe(false);
    expect(h.buildPlanCalls).toHaveLength(1);
    expect((h.buildPlanCalls[0] as unknown[])[2]).toBeUndefined();

    await expect(h.start(filtered, settings, { omit: error.missing })).resolves.toBe("asset://saved/1");
    const call = h.exportCalls[0]!;

    expect(h.buildPlanCalls).toHaveLength(2);
    const expected = JSON.stringify(buildAny(realProject({ filter: null }), settings));
    expect(call.planJson).toBe(expected);
    const sent = JSON.parse(call.planJson);
    expect(sent.requires).toStrictEqual(["geom.crop"]);
    expect(Object.prototype.hasOwnProperty.call(sent, "luts")).toBe(false);
    expect(h.permissionCalls).toHaveLength(1);
  });
});
