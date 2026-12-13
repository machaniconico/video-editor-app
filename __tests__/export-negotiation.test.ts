/**
 * Runner capability negotiation for RenderPlan v2 (SPEC section 4, tests NG-01..NG-12). Frozen RED suite.
 * Hand fakes follow the NX harness in __tests__/native-export-contract.test.ts (copied, not imported:
 * that file is locked and exports nothing).
 *
 * Seam note: SPEC section 1 declares `checkPlanSupport(plan, capabilities)` but not its module. The tests
 * accept it from lib/render-plan (index) or lib/export-runner, whichever exports it.
 */
import { describe, expect, it } from "vitest";
import * as renderPlanModule from "../lib/render-plan";
import * as runnerModule from "../lib/export-runner";
import { createExportRunner, ExportError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import type { RenderPlan } from "../lib/render-plan/types";

// ---------------------------------------------------------------------------
// New surface, looked up dynamically so a missing export is a test failure, not a tsc error.
// ---------------------------------------------------------------------------

const runnerExports = runnerModule as unknown as Record<string, unknown>;
const renderPlanExports = renderPlanModule as unknown as Record<string, unknown>;

const ExportUnsupportedError = runnerExports.ExportUnsupportedError as
  | (new (...args: any[]) => ExportError & { missing: string[] })
  | undefined;

type CheckPlanSupport = (plan: unknown, capabilities: readonly string[]) => string[];
function checkPlanSupport(): CheckPlanSupport {
  const found = renderPlanExports.checkPlanSupport ?? runnerExports.checkPlanSupport;
  expect(typeof found, "checkPlanSupport must be exported from lib/render-plan or lib/export-runner").toBe("function");
  return found as CheckPlanSupport;
}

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

const BOTH = ["geom.crop", "geom.flip"];
const v1Plan = { version: 1, marker: "plan-v1", nested: { list: [1, 2, 3], text: "日本語" } } as unknown as RenderPlan;
const v2Plan = { version: 2, requires: BOTH, marker: "plan-v2", nested: { list: [1, 2, 3] } } as unknown as RenderPlan;

const project = { id: "project" } as never;
const settings = { quality: "high", fps: 30, codec: "h264" } as never;

type CapabilitiesSpec = { absent: true } | { value: unknown } | { throws: true };

function createHarness(options: { capabilities?: CapabilitiesSpec; plan?: unknown } = {}) {
  const log: string[] = [];
  let jobSeq = 0;
  let outSeq = 0;

  const exportCalls: Array<{ planJson: string; outputUri: string; jobId: string; d: Deferred<NativeResult> }> = [];
  const cancelCalls: string[] = [];
  const listeners: Array<{ cb: (e: { jobId: string; progress: number }) => void; removed: number }> = [];
  const permissionCalls: number[] = [];
  const saveCalls: string[] = [];
  const deleteCalls: string[] = [];
  const sweepCalls: number[] = [];
  const buildPlanCalls: unknown[][] = [];
  const jobIds: string[] = [];
  const outputUris: string[] = [];

  const impl = {
    plan: (options.plan ?? v1Plan) as unknown,
    buildPlan: (..._args: unknown[]): unknown => impl.plan,
    permission: (): Promise<boolean> => Promise.resolve(true),
    save: (): Promise<string> => Promise.resolve("asset://saved/1"),
    del: (): Promise<void> => Promise.resolve(),
    sweep: (): Promise<void> => Promise.resolve(),
    cancel: (): Promise<void> => Promise.resolve(),
  };

  const native = {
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
  } as NativeExportModule & { capabilities?: unknown };

  const spec = options.capabilities ?? { absent: true };
  if ("value" in spec) {
    (native as { capabilities?: unknown }).capabilities = spec.value;
  } else if ("throws" in spec) {
    Object.defineProperty(native, "capabilities", {
      enumerable: true,
      get() {
        log.push("capabilities.getter");
        throw new Error("capabilities getter exploded");
      },
    });
  }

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
      return impl.permission();
    },
    newJobId() {
      log.push("newJobId");
      const id = `job-${++jobSeq}`;
      jobIds.push(id);
      return id;
    },
    newOutputUri() {
      log.push("newOutputUri");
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
  const run = runner.run as unknown as (
    p: unknown, s: unknown, onProgress: (e: unknown) => void, opts?: unknown,
  ) => Promise<string>;

  /** Starts a run (optionally with the new fourth argument); the promise is guarded against unhandled rejection. */
  function start(...opts: unknown[]) {
    const p = run(project, settings, () => undefined, ...opts);
    p.catch(() => undefined);
    return p;
  }

  function startExpectingRefusal(...opts: unknown[]) {
    impl.permission = () => Promise.resolve(false);
    return start(...opts);
  }

  async function toEncoding(index = 0) {
    await until(() => exportCalls.length > index, `native.export call #${index + 1}`);
    return exportCalls[index]!;
  }

  function succeed(index = 0) {
    const call = exportCalls[index]!;
    call.d.resolve({ uri: call.outputUri, durationSec: 5 });
  }

  /** The "nothing else was called" set shared by NG-03, NG-05, NG-09. */
  function expectUntouchedAfterPlan(opts: { sweeps?: number } = {}) {
    expect(permissionCalls).toHaveLength(0);
    expect(jobIds).toHaveLength(0);
    expect(outputUris).toHaveLength(0);
    expect(listeners).toHaveLength(0);
    expect(exportCalls).toHaveLength(0);
    expect(cancelCalls).toHaveLength(0);
    expect(saveCalls).toHaveLength(0);
    expect(deleteCalls).toHaveLength(0);
    expect(log).not.toContain("native.addListener");
    expect(log).not.toContain("native.export");
    if (opts.sweeps !== undefined) expect(sweepCalls).toHaveLength(opts.sweeps);
  }

  return {
    log, runner, native, impl, exportCalls, cancelCalls, listeners, permissionCalls, saveCalls, deleteCalls,
    sweepCalls, buildPlanCalls, jobIds, outputUris, start, startExpectingRefusal, toEncoding, succeed, expectUntouchedAfterPlan,
  };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error("expected rejection but promise resolved");
    },
    (error: unknown) => error,
  );
}

async function expectCode(p: Promise<unknown>, code: string): Promise<ExportError> {
  const err = await rejection(p);
  expect(err).toBeInstanceOf(ExportError);
  expect((err as ExportError).code).toBe(code);
  return err as ExportError;
}

async function expectUnsupported(p: Promise<unknown>, missing: string[]) {
  const err = await expectCode(p, "E_UNSUPPORTED_FEATURE");
  expect(typeof ExportUnsupportedError, "ExportUnsupportedError must be exported from lib/export-runner").toBe("function");
  expect(err).toBeInstanceOf(ExportUnsupportedError);
  expect((err as ExportError & { missing: string[] }).missing).toStrictEqual(missing);
  return err;
}

// ---------------------------------------------------------------------------

describe("export capability negotiation (NG)", () => {
  it("NG-01 a v1 plan runs on a native without capabilities, in order, and ships without requires", async () => {
    const h = createHarness({ plan: v1Plan });
    const p = h.start();
    const call = await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");

    const ordered = h.log.filter((entry) => ["buildPlan", "requestSavePermission", "native.export"].includes(entry));
    expect(ordered).toStrictEqual(["buildPlan", "requestSavePermission", "native.export"]);
    const sent = JSON.parse(call.planJson);
    expect(sent).toStrictEqual(JSON.parse(JSON.stringify(v1Plan)));
    expect(Object.prototype.hasOwnProperty.call(sent, "requires")).toBe(false);
  });

  it("NG-02 a v2 plan runs when both features are supported and is sent unchanged", async () => {
    const h = createHarness({ plan: v2Plan, capabilities: { value: ["geom.crop", "geom.flip"] } });
    const p = h.start();
    const call = await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");
    expect(JSON.parse(call.planJson)).toStrictEqual(JSON.parse(JSON.stringify(v2Plan)));
    expect(h.permissionCalls).toHaveLength(1);
  });

  it("NG-03 a v2 plan on a native without capabilities is refused before anything else happens", async () => {
    const h = createHarness({ plan: v2Plan });
    await expectUnsupported(h.startExpectingRefusal(), ["geom.crop", "geom.flip"]);
    h.expectUntouchedAfterPlan({ sweeps: 1 });
    expect(h.buildPlanCalls).toHaveLength(1);
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NG-04 partial capabilities report only the missing feature", async () => {
    const h = createHarness({ plan: v2Plan, capabilities: { value: ["geom.crop"] } });
    await expectUnsupported(h.startExpectingRefusal(), ["geom.flip"]);
    h.expectUntouchedAfterPlan({ sweeps: 1 });
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NG-04 capabilities that are a superset of requires do not block", async () => {
    const h = createHarness({ plan: v2Plan, capabilities: { value: ["geom.crop", "geom.flip", "look.lut"] } });
    const p = h.start();
    await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");
  });

  it.each([
    ["null", { value: null }],
    ['"geom.crop" (a string)', { value: "geom.crop" }],
    ['{0:"geom.crop"} (an object)', { value: { 0: "geom.crop" } }],
    ["[1, null] (no string elements)", { value: [1, null] }],
    ["a throwing getter", { throws: true as const }],
  ] as [string, CapabilitiesSpec][])("NG-05 capabilities %s count as none", async (_label, capabilities) => {
    const h = createHarness({ plan: v2Plan, capabilities });
    await expectUnsupported(h.startExpectingRefusal(), ["geom.crop", "geom.flip"]);
    h.expectUntouchedAfterPlan({ sweeps: 1 });
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NG-05 only the string elements of a mixed capabilities array count", async () => {
    const h = createHarness({ plan: v2Plan, capabilities: { value: ["geom.flip", 7, "geom.crop"] } });
    const p = h.start();
    await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");
  });

  it("NG-06 an explicit omit is passed verbatim to buildPlan once and succeeds on a stale native", async () => {
    const h = createHarness({ plan: v1Plan });
    const omit = ["geom.crop", "geom.flip"];
    const p = h.start({ omit });
    await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");

    expect(h.buildPlanCalls).toHaveLength(1);
    const [passedProject, passedSettings, passedOpts] = h.buildPlanCalls[0] as [unknown, unknown, { omit: string[] }];
    expect(passedProject).toBe(project);
    expect(passedSettings).toBe(settings);
    expect(passedOpts.omit).toBe(omit);
    expect(passedOpts).toStrictEqual({ omit: ["geom.crop", "geom.flip"] });
  });

  it("NG-07 after a refused run, the next run without options asks buildPlan for no omit and is refused again", async () => {
    const h = createHarness({ plan: v2Plan });
    await expectUnsupported(h.startExpectingRefusal(), ["geom.crop", "geom.flip"]);
    await expectUnsupported(h.startExpectingRefusal(), ["geom.crop", "geom.flip"]);

    expect(h.buildPlanCalls).toHaveLength(2);
    for (const call of h.buildPlanCalls) {
      const opts = call[2] as { omit?: unknown } | undefined;
      expect(opts?.omit).toBeUndefined();
    }
    expect(h.sweepCalls).toHaveLength(2);
    h.expectUntouchedAfterPlan({ sweeps: 2 });
  });

  it("NG-08 an omit that still yields a v2 plan is refused after exactly one buildPlan call", async () => {
    const h = createHarness({ plan: v2Plan });
    await expectUnsupported(h.startExpectingRefusal({ omit: ["geom.crop", "geom.flip"] }), ["geom.crop", "geom.flip"]);
    expect(h.buildPlanCalls).toHaveLength(1);
    h.expectUntouchedAfterPlan({ sweeps: 1 });
    expect(h.runner.isRunning()).toBe(false);
  });

  it.each([
    ["version 3", { version: 3, requires: ["geom.crop"] }, "E_PLAN_VERSION"],
    ["version 3 without requires", { version: 3 }, "E_PLAN_VERSION"],
    ["version 0", { version: 0 }, "E_PLAN_VERSION"],
    ["v2 without requires", { version: 2 }, "E_PLAN_VERSION"],
    ["v2 with requires []", { version: 2, requires: [] }, "E_PLAN_INVALID"],
    ["v2 with requires \"x\"", { version: 2, requires: "x" }, "E_PLAN_INVALID"],
    ["v2 with requires [1]", { version: 2, requires: [1] }, "E_PLAN_INVALID"],
    ["v1 with requires", { version: 1, requires: ["geom.crop"] }, "E_PLAN_INVALID"],
    ["v1 with requires []", { version: 1, requires: [] }, "E_PLAN_INVALID"],
  ] as [string, unknown, string][])("NG-09 %s throws %s without touching permission or native", async (_label, plan, code) => {
    // Even a fully capable native must not rescue a malformed plan.
    const h = createHarness({ plan, capabilities: { value: ["geom.crop", "geom.flip"] } });
    await expectCode(h.startExpectingRefusal(), code);
    h.expectUntouchedAfterPlan();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NG-10 a cancel during a pending sweepStale still wins over an unsupported plan", async () => {
    const h = createHarness({ plan: v2Plan });
    const sweep = deferred<void>();
    h.impl.sweep = () => sweep.promise;
    const p = h.start();
    await until(() => h.sweepCalls.length === 1, "sweepStale call");

    expect(h.runner.cancel()).toBe(true);
    sweep.resolve();

    const err = await expectCode(p, "E_CANCELLED");
    expect(typeof ExportUnsupportedError, "ExportUnsupportedError must exist even when cancel wins").toBe("function");
    expect(err).not.toBeInstanceOf(ExportUnsupportedError);
    h.expectUntouchedAfterPlan({ sweeps: 1 });
    expect(h.runner.isRunning()).toBe(false);
  });

  it("NG-11 checkPlanSupport returns [] when the plan has no requires", () => {
    const check = checkPlanSupport();
    expect(check({ version: 1 }, [])).toStrictEqual([]);
    expect(check({ version: 1 }, ["geom.crop"])).toStrictEqual([]);
    expect(check({ version: 1, requires: undefined }, [])).toStrictEqual([]);
  });

  it("NG-11 checkPlanSupport returns the missing features ascending and unique", () => {
    const check = checkPlanSupport();
    const plan = { version: 2, requires: ["geom.flip", "geom.crop", "geom.flip", "adjustment"] };
    expect(check(plan, [])).toStrictEqual(["adjustment", "geom.crop", "geom.flip"]);
    expect(check(plan, ["geom.crop"])).toStrictEqual(["adjustment", "geom.flip"]);
    expect(check(plan, ["geom.crop", "geom.flip", "adjustment", "look.lut"])).toStrictEqual([]);
  });

  it("NG-11 checkPlanSupport is pure: frozen inputs are neither mutated nor rejected", () => {
    const check = checkPlanSupport();
    const requires = Object.freeze(["geom.flip", "geom.crop"]);
    const plan = Object.freeze({ version: 2, requires });
    const capabilities = Object.freeze(["geom.crop"]);
    let result: string[] = [];
    expect(() => {
      result = check(plan, capabilities);
    }).not.toThrow();
    expect(result).toStrictEqual(["geom.flip"]);
    expect(requires).toStrictEqual(["geom.flip", "geom.crop"]);
    expect(capabilities).toStrictEqual(["geom.crop"]);
    expect(check(plan, capabilities)).toStrictEqual(result);
  });

  it("NG-12 a native E_PLAN_VERSION for a v2 plan surfaces as the same code, deleteFile once, no save", async () => {
    const h = createHarness({ plan: v2Plan, capabilities: { value: ["geom.crop", "geom.flip"] } });
    const p = h.start();
    const call = await h.toEncoding();
    call.d.reject(nativeError("E_PLAN_VERSION"));

    await expectCode(p, "E_PLAN_VERSION");
    expect(h.deleteCalls).toStrictEqual([call.outputUri]);
    expect(h.saveCalls).toHaveLength(0);
    expect(h.runner.isRunning()).toBe(false);
  });
});
