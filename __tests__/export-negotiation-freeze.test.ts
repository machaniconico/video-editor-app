/**
 * Runner negotiation for the time.freeze feature (RenderPlan v2 slice 3). SPEC .omc/plans/render-plan-v2-freeze-spec.md
 * section 6.2: NF-01..NF-04. Test-author file written from the SPEC only; do not edit.
 *
 * NF-01..NF-03 are guards that already pass on the LUT core candidate (the runner's `negotiate` is generic).
 * NF-04 needs the real builder: red until `buildRenderPlan` emits the freeze and honours `omit: ["time.freeze"]`.
 *
 * The hand-written fakes follow the NX/NG/NL harnesses (copied, not imported: those files are locked).
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import { buildRenderPlan } from "../lib/render-plan";
import type { Feature, RenderPlan } from "../lib/render-plan/types";

// The one type diagnostic of this file that `pnpm check` may report before implementation (amendment B.4).
const FREEZE: Feature = "time.freeze";

type NativeResult = { uri: string; durationSec: number };
type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function until(cond: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

const THREE = ["geom.crop", "geom.flip", "look.lut33"];
const FOUR = ["geom.crop", "geom.flip", "look.lut33", "time.freeze"];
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
  if ("value" in spec) native.capabilities = spec.value as never;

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

  return { runner, impl, exportCalls, permissionCalls, buildPlanCalls, start, toEncoding, succeed, expectUntouchedAfterPlan };
}

async function expectUnsupported(p: Promise<unknown>, missing: string[]): Promise<ExportUnsupportedError> {
  const err = await p.then(
    () => {
      throw new Error("expected rejection but promise resolved");
    },
    (error: unknown) => error,
  );
  expect(err).toBeInstanceOf(ExportError);
  expect((err as ExportError).code).toBe("E_UNSUPPORTED_FEATURE");
  expect(err).toBeInstanceOf(ExportUnsupportedError);
  expect((err as ExportUnsupportedError).missing).toStrictEqual(missing);
  return err as ExportUnsupportedError;
}

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const fakeProject = { id: "project" } as never;
function realProject(clipExtra: Record<string, unknown> = {}): VideoProject {
  return {
    id: "project",
    title: "freeze negotiation",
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
        ...clipExtra,
      }],
    }],
  } as unknown as VideoProject;
}
const buildAny = buildRenderPlan as unknown as (project: VideoProject, settings: ExportSettings, opts?: { omit?: readonly string[] | "v2" }) => any;

describe("export negotiation for time.freeze (NF)", () => {
  it("NF-01 a plan requiring time.freeze is refused on a three-capability native, before anything else happens", async () => {
    const h = createHarness({ plan: stubPlan(["geom.crop", "time.freeze"]), capabilities: { value: THREE }, autoSucceed: true });
    await expectUnsupported(h.start(fakeProject, settings), ["time.freeze"]);
    h.expectUntouchedAfterPlan(1);
    expect(h.buildPlanCalls).toHaveLength(1);
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NF-02 on four capabilities the plan runs and planJson deep-equals it", async () => {
    const plan = stubPlan(["geom.crop", "time.freeze"]);
    const h = createHarness({ plan, capabilities: { value: FOUR } });
    const p = h.start(fakeProject, settings);
    const call = await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");
    expect(JSON.parse(call.planJson)).toStrictEqual(plan);
    expect(h.permissionCalls).toHaveLength(1);
  });

  it("NF-03 a native without capabilities misses both features, reported ascending", async () => {
    const h = createHarness({ plan: stubPlan(["geom.crop", "time.freeze"]), autoSucceed: true });
    await expectUnsupported(h.start(fakeProject, settings), ["geom.crop", "time.freeze"]);
    h.expectUntouchedAfterPlan(1);
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NF-04 crop plus freeze on a three-capability native: refused first, then omit = error.missing sends the plan of the project without f", async () => {
    const frozen = realProject({ freezeFrameAt: 2 });
    // A real plan: this is red until the builder emits the freeze.
    expect(buildAny(frozen, settings).requires).toStrictEqual(["geom.crop", FREEZE]);

    const h = createHarness({ capabilities: { value: THREE }, autoSucceed: true });
    h.impl.buildPlan = (...args: unknown[]) => buildAny(args[0] as VideoProject, args[1] as ExportSettings, args[2] as { omit?: readonly string[] });

    const error = await expectUnsupported(h.start(frozen, settings), ["time.freeze"]);
    h.expectUntouchedAfterPlan(1); // refused before any permission prompt
    expect(h.runner.isRunning()).toBe(false);
    expect(h.buildPlanCalls).toHaveLength(1);

    await expect(h.start(frozen, settings, { omit: error.missing })).resolves.toBe("asset://saved/1");
    expect(h.buildPlanCalls).toHaveLength(2);
    const call = h.exportCalls[0]!;
    expect(call.planJson).toBe(JSON.stringify(buildAny(realProject(), settings)));
    expect(JSON.parse(call.planJson).requires).toStrictEqual(["geom.crop"]);
    expect(h.permissionCalls).toHaveLength(1);
  });
});
