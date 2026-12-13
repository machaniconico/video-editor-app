import { expect, it, vi } from "vitest";
import { createExportRunner, ExportError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import type { RenderPlan } from "../lib/render-plan/types";

const outputUri = "file:///var/cache/out.mp4";
const assetUri = "asset://saved/1";
const project = {} as Parameters<ExportDeps["buildPlan"]>[0];
const settings = {} as Parameters<ExportDeps["buildPlan"]>[1];

function createHarness() {
  let listener: Parameters<NativeExportModule["addListener"]>[1] | undefined;
  const native = {
    export: vi.fn<NativeExportModule["export"]>(async (_plan, uri) => ({ uri, durationSec: 1 })),
    cancel: vi.fn(async () => {}),
    addListener: vi.fn<NativeExportModule["addListener"]>((_name, callback) => {
      listener = callback;
      return { remove: vi.fn() };
    }),
  };
  const deps = {
    native,
    buildPlan: vi.fn(() => ({ version: 1 }) as RenderPlan),
    requestSavePermission: vi.fn(async () => true),
    newJobId: vi.fn(() => "job-1"),
    newOutputUri: vi.fn(() => outputUri),
    sweepStale: vi.fn(async () => {}),
    deleteFile: vi.fn(async (_uri: string) => {}),
    saveToLibrary: vi.fn(async (_uri: string) => assetUri),
  } satisfies ExportDeps;
  const runner = createExportRunner(deps);

  return {
    deps,
    native,
    runner,
    run: (onProgress: Parameters<typeof runner.run>[2] = () => {}) =>
      runner.run(project, settings, onProgress),
    emitProgress: () => {
      if (!listener) throw new Error("Missing native progress listener");
      listener({ jobId: "job-1", progress: 0.5 });
    },
  };
}

it.each(["deny", "reject"] as const)(
  "ADD-A cancel while permission is pending takes priority when permission returns %s",
  async (outcome) => {
    const { deps, native, runner, run } = createHarness();
    let finishPermission!: () => void;
    const permission = new Promise<boolean>((resolve, reject) => {
      finishPermission = () => {
        if (outcome === "deny") resolve(false);
        else reject(new Error("permission request failed"));
      };
    });
    deps.requestSavePermission.mockReturnValueOnce(permission);

    const result = run();
    await vi.waitFor(() => expect(deps.requestSavePermission).toHaveBeenCalledOnce());
    expect(runner.cancel()).toBe(true);
    finishPermission();

    await expect(result).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(native.export).not.toHaveBeenCalled();
    expect(deps.saveToLibrary).not.toHaveBeenCalled();
    expect(runner.isRunning()).toBe(false);
  },
);

it("ADD-A cancel during buildPlan takes priority over its throw", async () => {
  const { deps, runner, run } = createHarness();
  deps.buildPlan.mockImplementationOnce(() => {
    expect(runner.cancel()).toBe(true);
    throw new Error("buildPlan failed");
  });

  await expect(run()).rejects.toMatchObject({ code: "E_CANCELLED" });
  expect(deps.requestSavePermission).not.toHaveBeenCalled();
});

it("ADD-A cancellation before the permission request does not prompt for access", async () => {
  const { deps, native, runner, run } = createHarness();
  const result = run();
  expect(runner.cancel()).toBe(true);

  await expect(result).rejects.toMatchObject({ code: "E_CANCELLED" });
  expect(deps.requestSavePermission).not.toHaveBeenCalled();
  expect(native.export).not.toHaveBeenCalled();
  expect(runner.isRunning()).toBe(false);
});

it("ADD-A buildPlan without cancellation preserves the thrown instance", async () => {
  const { deps, run } = createHarness();
  const error = new Error("buildPlan failed");
  deps.buildPlan.mockImplementationOnce(() => {
    throw error;
  });

  await expect(run()).rejects.toBe(error);
  expect(deps.requestSavePermission).not.toHaveBeenCalled();
});

it.each([
  { phase: "preparing", progress: 0 },
  { phase: "encoding", progress: 0.475 },
  { phase: "saving", progress: 0.9 },
  { phase: "saving", progress: 1 },
])("ADD-D progress throwing at $phase/$progress preserves success", async ({ phase, progress }) => {
  const { deps, native, run, emitProgress } = createHarness();
  native.export.mockImplementationOnce(async (_plan, uri) => {
    emitProgress();
    return { uri, durationSec: 1 };
  });
  const onProgress = vi.fn<NonNullable<Parameters<typeof run>[0]>>((event) => {
    if (event.phase === phase && Math.abs(event.progress - progress) < 1e-8) {
      throw new Error("progress callback failed");
    }
  });

  await expect(run(onProgress)).resolves.toBe(assetUri);
  expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
    phase,
    progress: expect.closeTo(progress),
  }));
  expect(deps.saveToLibrary.mock.calls).toEqual([[outputUri]]);
  expect(deps.deleteFile.mock.calls).toEqual([[outputUri]]);
});

it("ADD-D progress throwing during encoding preserves the native failure", async () => {
  const { deps, native, run, emitProgress } = createHarness();
  native.export.mockImplementationOnce(async () => {
    emitProgress();
    throw Object.assign(new Error("native failed"), { code: "E_ENCODER" });
  });

  await expect(run((event) => {
    if (event.phase === "encoding") throw new Error("progress callback failed");
  })).rejects.toMatchObject({ code: "E_ENCODER", message: "native failed" });
  expect(deps.saveToLibrary).not.toHaveBeenCalled();
  expect(deps.deleteFile.mock.calls).toEqual([[outputUri]]);
});

it.each(["newJobId", "newOutputUri"] as const)(
  "ADD-C/E %s maps a non-ExportError to E_UNKNOWN even with a known code",
  async (factory) => {
    const { deps, native, runner, run } = createHarness();
    deps[factory].mockImplementationOnce(() => {
      throw Object.assign(new Error("factory failed"), { code: "E_ENCODER" });
    });

    const result = run();
    await expect(result).rejects.toBeInstanceOf(ExportError);
    await expect(result).rejects.toMatchObject({ code: "E_UNKNOWN", message: "factory failed" });
    expect(native.export).not.toHaveBeenCalled();
    expect(deps.deleteFile).not.toHaveBeenCalled();
    expect(runner.isRunning()).toBe(false);
  },
);

it("ADD-C/E factory ExportError keeps its identity", async () => {
  const { deps, run } = createHarness();
  const error = new ExportError("E_OUTPUT_UNWRITABLE");
  deps.newOutputUri.mockImplementationOnce(() => {
    throw error;
  });
  await expect(run()).rejects.toBe(error);
});

it.each([
  ["percent encoding", "file:///var/cache/%E5%8B%95%20%E7%94%BB.mp4", "file:///var/cache/動 画.mp4"],
  ["trailing slash", outputUri, `${outputUri}/`],
  ["iOS var alias", "file:///private/var/cache/out.mp4", outputUri],
])("ADD-uri accepts equivalent file URIs with %s", async (_label, requested, returned) => {
  const { deps, native, run } = createHarness();
  deps.newOutputUri.mockReturnValueOnce(requested);
  native.export.mockResolvedValueOnce({ uri: returned, durationSec: 1 });

  await expect(run()).resolves.toBe(assetUri);
  expect(deps.saveToLibrary.mock.calls).toEqual([[requested]]);
  expect(deps.deleteFile.mock.calls).toEqual([[requested]]);
});

it.each([
  ["alias boundary", "file:///variable/out.mp4", "file:///private/variable/out.mp4"],
  ["malformed escape", "file:///var/cache/%25zz.mp4", "file:///var/cache/%zz.mp4"],
])("ADD-uri rejects different paths at the %s", async (_label, requested, returned) => {
  const { deps, native, run } = createHarness();
  deps.newOutputUri.mockReturnValueOnce(requested);
  native.export.mockResolvedValueOnce({ uri: returned, durationSec: 1 });

  await expect(run()).rejects.toMatchObject({ code: "E_ENCODER" });
  expect(deps.saveToLibrary).not.toHaveBeenCalled();
  expect(deps.deleteFile.mock.calls).toEqual([[requested]]);
});
