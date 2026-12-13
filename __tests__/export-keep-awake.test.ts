import { beforeEach, describe, expect, it, vi } from "vitest";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";

import { startAwakeExport } from "../lib/export-keep-awake";
import { ExportError } from "../lib/export-runner";

vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: vi.fn(),
  deactivateKeepAwake: vi.fn(),
}));

const activate = vi.mocked(activateKeepAwakeAsync);
const deactivate = vi.mocked(deactivateKeepAwake);
const tag = "video-export-test";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  activate.mockReset().mockResolvedValue(undefined);
  deactivate.mockReset().mockResolvedValue(undefined);
});

describe("export keep-awake", () => {
  it("activates once before starting and releases once after success", async () => {
    const activation = deferred();
    const encoding = deferred();
    activate.mockReturnValue(activation.promise);
    const start = vi.fn(async () => {
      await encoding.promise;
      return "file:///export.mp4";
    });

    const job = startAwakeExport(tag, start, vi.fn());
    expect(activate.mock.calls).toEqual([[tag]]);
    expect(start).not.toHaveBeenCalled();
    activation.resolve();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(deactivate).not.toHaveBeenCalled();

    encoding.resolve();
    await expect(job.result).resolves.toBe("file:///export.mp4");
    expect(deactivate.mock.calls).toEqual([[tag]]);
  });

  it("releases once after failure and preserves the error", async () => {
    const error = new ExportError("E_INTERRUPTED");
    const job = startAwakeExport(tag, vi.fn().mockRejectedValue(error), vi.fn());
    await expect(job.result).rejects.toBe(error);
    expect(deactivate.mock.calls).toEqual([[tag]]);
  });

  it("waits for a cancelled export to settle before releasing", async () => {
    const settle = deferred();
    const error = new ExportError("E_CANCELLED");
    const start = vi.fn(async () => {
      await settle.promise;
      throw error;
    });
    const cancel = vi.fn(() => true);
    const job = startAwakeExport(tag, start, cancel);

    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(job.cancel()).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(deactivate).not.toHaveBeenCalled();

    settle.resolve();
    await expect(job.result).rejects.toBe(error);
    expect(deactivate.mock.calls).toEqual([[tag]]);
  });

  it("releases on unmount during encoding, then does not release again at settlement", async () => {
    const settle = deferred();
    const start = vi.fn(() => settle.promise);
    const cancel = vi.fn(() => true);
    const job = startAwakeExport(tag, start, cancel);

    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    job.dispose();
    await vi.waitFor(() => expect(deactivate.mock.calls).toEqual([[tag]]));
    expect(cancel).toHaveBeenCalledOnce();
    settle.resolve();
    await job.result;
    expect(deactivate.mock.calls).toEqual([[tag]]);
  });

  it.each(["cancel", "dispose"] as const)("handles %s while activation is pending", async (action) => {
    const activation = deferred();
    activate.mockReturnValue(activation.promise);
    const start = vi.fn();
    const cancel = vi.fn();
    const job = startAwakeExport(tag, start, cancel);
    job[action]();
    expect(deactivate).not.toHaveBeenCalled();

    activation.resolve();
    await expect(job.result).rejects.toMatchObject({ code: "E_CANCELLED" });
    expect(start).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(deactivate.mock.calls).toEqual([[tag]]);
  });

  it("logs a failed activation and still runs the export", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = new Error("Activation failed");
    activate.mockRejectedValue(error);
    try {
      const start = vi.fn().mockResolvedValue("file:///export.mp4");
      const job = startAwakeExport(tag, start, vi.fn());
      await expect(job.result).resolves.toBe("file:///export.mp4");
      expect(warning).toHaveBeenCalledWith(expect.any(String), error);
      expect(start).toHaveBeenCalledOnce();
      expect(deactivate.mock.calls).toEqual([[tag]]);
    } finally {
      warning.mockRestore();
    }
  });

  it("preserves the export result if release fails", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = new Error("Release failed");
    deactivate.mockRejectedValue(error);
    try {
      const job = startAwakeExport(tag, vi.fn().mockResolvedValue("file:///export.mp4"), vi.fn());
      await expect(job.result).resolves.toBe("file:///export.mp4");
      expect(warning).toHaveBeenCalledWith(expect.any(String), error);
      expect(deactivate.mock.calls).toEqual([[tag]]);
    } finally {
      warning.mockRestore();
    }
  });
});
