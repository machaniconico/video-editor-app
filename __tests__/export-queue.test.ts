import { describe, expect, it, vi } from "vitest";

import type { VideoProject } from "../lib/editor-context";
import {
  SNS_EXPORT_PRESETS,
  cancelQueuedJobs,
  computeQueueProgress,
  createExportQueue,
  resetFailedJobs,
  resolveShareableUri,
  runExportQueue,
  summarizeQueue,
  togglePresetInQueue,
  type ExportQueueExecutor,
  type ExportQueueJob,
} from "../lib/export-queue";
import { ExportError } from "../lib/export-runner";

const project = { id: "project-1", title: "Demo", aspectRatio: "4:3" } as unknown as VideoProject;
const allIds = SNS_EXPORT_PRESETS.map((preset) => preset.id);

function withStatus(jobs: ExportQueueJob[], statuses: ExportQueueJob["status"][]): ExportQueueJob[] {
  return jobs.map((job, index) => ({ ...job, status: statuses[index] }));
}

describe("SNS_EXPORT_PRESETS", () => {
  it("defines the four SNS presets", () => {
    expect(SNS_EXPORT_PRESETS.map(({ id, aspectRatio, settings }) => ({ id, aspectRatio, settings }))).toEqual([
      { id: "youtube-16x9", aspectRatio: "16:9", settings: { quality: "high", fps: 30, codec: "h264" } },
      { id: "vertical-9x16", aspectRatio: "9:16", settings: { quality: "high", fps: 30, codec: "h264" } },
      { id: "square-1x1", aspectRatio: "1:1", settings: { quality: "high", fps: 30, codec: "h264" } },
      { id: "master-4k", aspectRatio: "16:9", settings: { quality: "uhd", fps: 60, codec: "h265" } },
    ]);
  });

  it("has unique ids and labels", () => {
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(new Set(SNS_EXPORT_PRESETS.map((preset) => preset.label)).size).toBe(allIds.length);
  });
});

describe("queue state helpers", () => {
  it("creates pending jobs in catalog order and ignores unknown or repeated ids", () => {
    const jobs = createExportQueue(["master-4k", "nope", "youtube-16x9", "youtube-16x9"]);
    expect(jobs.map((job) => job.id)).toEqual(["youtube-16x9", "master-4k"]);
    expect(jobs.every((job) => job.status === "pending" && job.progress === 0 && job.message === "")).toBe(true);
    expect(createExportQueue()).toEqual([]);
  });

  it("toggles a preset in and out while keeping catalog order", () => {
    let jobs = createExportQueue(["master-4k"]);
    jobs = togglePresetInQueue(jobs, "youtube-16x9");
    expect(jobs.map((job) => job.id)).toEqual(["youtube-16x9", "master-4k"]);
    jobs = togglePresetInQueue(jobs, "master-4k");
    expect(jobs.map((job) => job.id)).toEqual(["youtube-16x9"]);
    expect(togglePresetInQueue(jobs, "unknown").map((job) => job.id)).toEqual(["youtube-16x9"]);
  });

  it("never removes a running job when toggled", () => {
    const jobs = withStatus(createExportQueue(allIds), ["running", "pending", "pending", "pending"]);
    expect(togglePresetInQueue(jobs, "youtube-16x9")).toEqual(jobs);
  });

  it("resets only failed jobs unless cancelled ones are requested", () => {
    const base = createExportQueue(allIds);
    const jobs: ExportQueueJob[] = [
      { ...base[0], status: "completed", progress: 1, outputUri: "ph://1" },
      { ...base[1], status: "failed", progress: 0.4, message: "失敗しました", errorMessage: "boom" },
      { ...base[2], status: "cancelled", progress: 0.2 },
      { ...base[3], status: "pending" },
    ];
    const reset = resetFailedJobs(jobs);
    expect(reset[0]).toEqual(jobs[0]);
    expect(reset[1]).toEqual({ id: base[1].id, preset: base[1].preset, status: "pending", progress: 0, message: "" });
    expect(reset[2]).toEqual(jobs[2]);
    expect(resetFailedJobs(jobs, true)[2].status).toBe("pending");
  });

  it("computes overall progress", () => {
    expect(computeQueueProgress([])).toBe(0);
    const base = createExportQueue(allIds);
    const jobs: ExportQueueJob[] = [
      { ...base[0], status: "completed", progress: 1 },
      { ...base[1], status: "failed", progress: 0.3 },
      { ...base[2], status: "running", progress: 0.5 },
      { ...base[3], status: "pending", progress: 0 },
    ];
    expect(computeQueueProgress(jobs)).toBeCloseTo((1 + 1 + 0.5 + 0) / 4);
    expect(computeQueueProgress([{ ...base[0], status: "running", progress: Number.NaN }])).toBe(0);
    expect(computeQueueProgress([{ ...base[0], status: "running", progress: 7 }])).toBe(1);
  });

  it("summarizes counts and available actions", () => {
    const jobs = withStatus(createExportQueue(allIds), ["completed", "failed", "cancelled", "pending"]);
    expect(summarizeQueue(jobs)).toEqual({
      total: 4, pending: 1, running: 0, completed: 1, failed: 1, cancelled: 1,
      isRunning: false, canStart: true, canRetry: true,
    });
    const running = withStatus(createExportQueue(allIds), ["running", "pending", "failed", "pending"]);
    expect(summarizeQueue(running)).toMatchObject({ isRunning: true, canStart: false, canRetry: false });
    expect(summarizeQueue([])).toMatchObject({ total: 0, canStart: false, canRetry: false });
  });
});

describe("runExportQueue", () => {
  it("runs pending jobs sequentially with the preset aspect ratio and settings", async () => {
    const events: string[] = [];
    let concurrent = 0;
    const calls: { aspectRatio: string; settings: unknown }[] = [];
    const executeJob: ExportQueueExecutor = async (p, settings, onProgress, job) => {
      concurrent += 1;
      expect(concurrent).toBe(1);
      events.push(`start:${job.id}`);
      calls.push({ aspectRatio: String(p.aspectRatio), settings });
      onProgress({ phase: "encoding", progress: 0.5, message: "書き出し中…" });
      await Promise.resolve();
      events.push(`end:${job.id}`);
      concurrent -= 1;
      return `asset://${job.id}`;
    };

    const result = await runExportQueue(project, createExportQueue(allIds), { executeJob, cancelActive: vi.fn() });

    expect(events).toEqual(allIds.flatMap((id) => [`start:${id}`, `end:${id}`]));
    expect(calls).toEqual(SNS_EXPORT_PRESETS.map((preset) => ({ aspectRatio: preset.aspectRatio, settings: preset.settings })));
    expect(result.map((job) => job.status)).toEqual(["completed", "completed", "completed", "completed"]);
    expect(result.map((job) => job.outputUri)).toEqual(allIds.map((id) => `asset://${id}`));
    expect(result.every((job) => job.progress === 1)).toBe(true);
    expect(project.aspectRatio).toBe("4:3");
  });

  it("publishes snapshots as jobs progress", async () => {
    const snapshots: ExportQueueJob[][] = [];
    const executeJob: ExportQueueExecutor = async (_p, _s, onProgress) => {
      onProgress({ phase: "encoding", progress: 0.25, message: "書き出し中…" });
      return "asset://ok";
    };
    await runExportQueue(project, createExportQueue(["youtube-16x9"]), {
      executeJob,
      onUpdate: (jobs) => snapshots.push(jobs),
    });
    expect(snapshots.map((jobs) => [jobs[0].status, jobs[0].progress])).toEqual([
      ["running", 0],
      ["running", 0.25],
      ["completed", 1],
    ]);
    expect(snapshots[1][0].message).toBe("書き出し中…");
  });

  it("records a failure and keeps going, then retries only the failed job", async () => {
    let failSquare = true;
    const executeJob: ExportQueueExecutor = async (_p, _s, _onProgress, job) => {
      if (job.id === "square-1x1" && failSquare) throw new ExportError("E_ENCODER");
      return `asset://${job.id}`;
    };
    const first = await runExportQueue(project, createExportQueue(allIds), { executeJob });
    expect(first.map((job) => job.status)).toEqual(["completed", "completed", "failed", "completed"]);
    expect(first[2].errorMessage).toContain("動画を作成できませんでした");
    expect(first[2].outputUri).toBeUndefined();

    failSquare = false;
    const seen: string[] = [];
    const second = await runExportQueue(project, resetFailedJobs(first), {
      executeJob: async (...args) => {
        seen.push(args[3].id);
        return executeJob(...args);
      },
    });
    expect(seen).toEqual(["square-1x1"]);
    expect(second.map((job) => job.status)).toEqual(["completed", "completed", "completed", "completed"]);
    expect(second[2].errorMessage).toBeUndefined();
    expect(second[0].outputUri).toBe("asset://youtube-16x9");
  });

  it("formats unknown errors instead of crashing", async () => {
    const result = await runExportQueue(project, createExportQueue(["youtube-16x9"]), {
      executeJob: async () => {
        throw new Error("native exploded");
      },
    });
    expect(result[0].status).toBe("failed");
    expect(result[0].errorMessage).toContain("動画を書き出せませんでした");
  });

  it("skips jobs that are not pending", async () => {
    const jobs = withStatus(createExportQueue(allIds), ["completed", "pending", "failed", "cancelled"]);
    const executeJob = vi.fn<ExportQueueExecutor>(async () => "asset://x");
    const result = await runExportQueue(project, jobs, { executeJob });
    expect(executeJob).toHaveBeenCalledTimes(1);
    expect(result.map((job) => job.status)).toEqual(["completed", "completed", "failed", "cancelled"]);
  });

  it("cancels the active job and every pending job mid-run", async () => {
    const controller = new AbortController();
    let rejectActive!: (error: unknown) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const executeJob = vi.fn<ExportQueueExecutor>((_p, _s, _onProgress, job) => {
      if (job.id === "youtube-16x9") return Promise.resolve("asset://youtube-16x9");
      markStarted();
      return new Promise<string>((_resolve, reject) => {
        rejectActive = reject;
      });
    });
    const cancelActive = vi.fn(() => rejectActive(new ExportError("E_CANCELLED")));

    const running = runExportQueue(project, createExportQueue(allIds), {
      executeJob,
      cancelActive,
      signal: controller.signal,
    });
    await started;
    controller.abort();
    const result = await running;

    expect(cancelActive).toHaveBeenCalledTimes(1);
    expect(executeJob).toHaveBeenCalledTimes(2);
    expect(result.map((job) => job.status)).toEqual(["completed", "cancelled", "cancelled", "cancelled"]);
  });

  it("does not start anything when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const executeJob = vi.fn<ExportQueueExecutor>(async () => "asset://x");
    const cancelActive = vi.fn();
    const result = await runExportQueue(project, createExportQueue(allIds), {
      executeJob,
      cancelActive,
      signal: controller.signal,
    });
    expect(executeJob).not.toHaveBeenCalled();
    expect(cancelActive).not.toHaveBeenCalled();
    expect(result.every((job) => job.status === "cancelled")).toBe(true);
  });

  it("keeps a job that finished despite the cancel request as completed", async () => {
    const controller = new AbortController();
    const executeJob: ExportQueueExecutor = async (_p, _s, _onProgress, job) => {
      if (job.id === "youtube-16x9") controller.abort();
      return `asset://${job.id}`;
    };
    const result = await runExportQueue(project, createExportQueue(allIds), {
      executeJob,
      cancelActive: vi.fn(),
      signal: controller.signal,
    });
    expect(result.map((job) => job.status)).toEqual(["completed", "cancelled", "cancelled", "cancelled"]);
  });

  it("records a real save error as failed when cancel was rejected during saving, then cancels the rest", async () => {
    const controller = new AbortController();
    let rejectActive!: (error: unknown) => void;
    let markSaving!: () => void;
    const saving = new Promise<void>((resolve) => {
      markSaving = resolve;
    });
    const executeJob = vi.fn<ExportQueueExecutor>((_p, _s, onProgress) => {
      onProgress({ progress: 0.95, message: "保存中…" } as Parameters<typeof onProgress>[0]);
      markSaving();
      return new Promise<string>((_resolve, reject) => {
        rejectActive = reject;
      });
    });
    const cancelActive = vi.fn(() => false);

    const running = runExportQueue(project, createExportQueue(["youtube-16x9", "vertical-9x16"]), {
      executeJob,
      cancelActive,
      signal: controller.signal,
    });
    await saving;
    controller.abort();
    rejectActive(new ExportError("E_SAVE"));
    const result = await running;

    expect(cancelActive).toHaveBeenCalledTimes(1);
    expect(executeJob).toHaveBeenCalledTimes(1);
    expect(result.map((job) => job.status)).toEqual(["failed", "cancelled"]);
    expect(result[0].errorMessage).toBeTruthy();
  });

  it("is a no-op for an empty queue", async () => {
    const executeJob = vi.fn<ExportQueueExecutor>();
    const onUpdate = vi.fn();
    expect(await runExportQueue(project, [], { executeJob, onUpdate })).toEqual([]);
    expect(executeJob).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("runs only targetJobIds on retry and leaves unrelated pending jobs untouched", async () => {
    const jobs = withStatus(createExportQueue(["youtube-16x9", "square-1x1"]), ["failed", "pending"]);
    const retried = resetFailedJobs(jobs, true);
    const seen: string[] = [];
    const result = await runExportQueue(project, retried, {
      targetJobIds: new Set(["youtube-16x9"]),
      executeJob: async (...args) => {
        seen.push(args[3].id);
        return `asset://${args[3].id}`;
      },
    });
    expect(seen).toEqual(["youtube-16x9"]);
    expect(result.map((job) => job.status)).toEqual(["completed", "pending"]);
  });

  it("aborting a targeted run cancels only target pending jobs", async () => {
    const controller = new AbortController();
    const jobs = createExportQueue(["youtube-16x9", "vertical-9x16", "square-1x1"]);
    const result = await runExportQueue(project, jobs, {
      targetJobIds: new Set(["youtube-16x9", "vertical-9x16"]),
      signal: controller.signal,
      cancelActive: vi.fn(),
      executeJob: async (_p, _s, _o, job) => {
        controller.abort();
        return `asset://${job.id}`;
      },
    });
    expect(result.map((job) => job.status)).toEqual(["completed", "cancelled", "pending"]);
  });

  it("honours a synchronous abort() inside onUpdate when a job turns running", async () => {
    const controller = new AbortController();
    const executeJob = vi.fn<ExportQueueExecutor>(async () => "asset://x");
    const cancelActive = vi.fn();
    const result = await runExportQueue(project, createExportQueue(allIds), {
      executeJob,
      cancelActive,
      signal: controller.signal,
      onUpdate: (snapshot) => {
        if (snapshot.some((job) => job.status === "running")) controller.abort();
      },
    });
    expect(executeJob).not.toHaveBeenCalled();
    expect(cancelActive).not.toHaveBeenCalled();
    expect(result.every((job) => job.status === "cancelled")).toBe(true);
  });
});

describe("resolveShareableUri", () => {
  it("passes file:// uris through without resolving", async () => {
    const resolver = vi.fn();
    expect(await resolveShareableUri("file:///tmp/a.mp4", resolver)).toBe("file:///tmp/a.mp4");
    expect(resolver).not.toHaveBeenCalled();
  });

  it("resolves ph:// uris to the asset's local file uri", async () => {
    const resolver = vi.fn(async () => "file:///var/a.mp4");
    expect(await resolveShareableUri("ph://ABC-123/L0/001", resolver)).toBe("file:///var/a.mp4");
    expect(resolver).toHaveBeenCalledWith("ABC-123/L0/001");
  });

  it("returns null when ph:// has no readable local file or resolving throws", async () => {
    expect(await resolveShareableUri("ph://ABC", async () => null)).toBeNull();
    expect(await resolveShareableUri("ph://ABC", async () => "ph://ABC")).toBeNull();
    expect(await resolveShareableUri("ph://ABC", async () => { throw new Error("denied"); })).toBeNull();
    expect(await resolveShareableUri("ph://", async () => "file:///x")).toBeNull();
  });

  it("returns null for a whitespace-only ph:// id without calling the resolver", async () => {
    const resolver = vi.fn(async () => "file:///x");
    expect(await resolveShareableUri("ph://   ", resolver)).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe("cancelQueuedJobs", () => {
  const base = () => withStatus(createExportQueue(allIds), ["running", "pending", "pending", "completed"]);

  it("cancels running and targeted pending jobs only", () => {
    const jobs = base();
    const result = cancelQueuedJobs(jobs, new Set([jobs[1].id]));
    expect(result.map((job) => job.status)).toEqual(["cancelled", "cancelled", "pending", "completed"]);
    expect(result[1].message).toBe("キャンセルしました");
  });

  it("cancels every pending job without targetJobIds and keeps failed/completed", () => {
    const jobs = withStatus(createExportQueue(allIds), ["failed", "pending", "pending", "completed"]);
    expect(cancelQueuedJobs(jobs).map((job) => job.status)).toEqual(["failed", "cancelled", "cancelled", "completed"]);
  });

  it("does not mutate its input", () => {
    const jobs = base();
    const snapshot = JSON.parse(JSON.stringify(jobs));
    const result = cancelQueuedJobs(jobs);
    expect(result).not.toBe(jobs);
    expect(jobs).toEqual(snapshot);
  });
});
