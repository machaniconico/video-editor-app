import type { VideoProject } from "./editor-context";
import { formatExportError } from "./export-error-messages";
import { ExportError } from "./export-runner";
import type { ExportProgress, ExportSettings } from "./export-service";

export type ExportQueueJobStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface ExportPreset {
  id: string;
  label: string;
  /** Where the preset is meant to be posted. */
  platforms: string;
  aspectRatio: string;
  settings: ExportSettings;
}

export interface ExportQueueJob {
  id: string;
  preset: ExportPreset;
  status: ExportQueueJobStatus;
  /** 0..1 */
  progress: number;
  message: string;
  outputUri?: string;
  errorMessage?: string;
}

export const SNS_EXPORT_PRESETS: readonly ExportPreset[] = [
  {
    id: "youtube-16x9",
    label: "YouTube 16:9",
    platforms: "YouTube · 横型動画",
    aspectRatio: "16:9",
    settings: { quality: "high", fps: 30, codec: "h264" },
  },
  {
    id: "vertical-9x16",
    label: "リール / TikTok / Shorts 9:16",
    platforms: "Instagram リール · TikTok · YouTube Shorts",
    aspectRatio: "9:16",
    settings: { quality: "high", fps: 30, codec: "h264" },
  },
  {
    id: "square-1x1",
    label: "Instagram 正方形 1:1",
    platforms: "Instagram フィード · Facebook",
    aspectRatio: "1:1",
    settings: { quality: "high", fps: 30, codec: "h264" },
  },
  {
    id: "master-4k",
    label: "4K マスター 16:9",
    platforms: "アーカイブ · 高画質配信 (H.265 / 60fps)",
    aspectRatio: "16:9",
    settings: { quality: "uhd", fps: 60, codec: "h265" },
  },
];

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

function createJob(preset: ExportPreset): ExportQueueJob {
  return { id: preset.id, preset, status: "pending", progress: 0, message: "" };
}

/** A queue of pending jobs, in catalog order. Unknown or repeated preset ids are ignored. */
export function createExportQueue(
  presetIds: readonly string[] = [],
  presets: readonly ExportPreset[] = SNS_EXPORT_PRESETS,
): ExportQueueJob[] {
  const wanted = new Set(presetIds);
  return presets.filter((preset) => wanted.has(preset.id)).map(createJob);
}

/**
 * Adds the preset when absent, removes it when present. A running job is never touched, and the
 * result keeps catalog order.
 */
export function togglePresetInQueue(
  jobs: readonly ExportQueueJob[],
  presetId: string,
  presets: readonly ExportPreset[] = SNS_EXPORT_PRESETS,
): ExportQueueJob[] {
  const existing = jobs.find((job) => job.id === presetId);
  if (existing?.status === "running") return [...jobs];
  const preset = presets.find((candidate) => candidate.id === presetId);
  if (!existing && !preset) return [...jobs];

  const kept = existing ? jobs.filter((job) => job.id !== presetId) : [...jobs, createJob(preset!)];
  const order = new Map(presets.map((candidate, index) => [candidate.id, index]));
  const rank = (job: ExportQueueJob) => order.get(job.id) ?? Number.MAX_SAFE_INTEGER;
  return kept.map((job, index) => ({ job, index }))
    .sort((a, b) => rank(a.job) - rank(b.job) || a.index - b.index)
    .map(({ job }) => job);
}

/** Puts failed jobs (and, on request, cancelled ones) back to pending; every other job is kept as is. */
export function resetFailedJobs(jobs: readonly ExportQueueJob[], includeCancelled = false): ExportQueueJob[] {
  return jobs.map((job) => {
    if (job.status !== "failed" && !(includeCancelled && job.status === "cancelled")) return job;
    return { id: job.id, preset: job.preset, status: "pending", progress: 0, message: "" };
  });
}

/**
 * Overall progress, 0..1. Completed and failed jobs count as done, so the bar reaches 100% once
 * everything has been tried; the others contribute their own progress.
 */
export function computeQueueProgress(jobs: readonly ExportQueueJob[]): number {
  if (jobs.length === 0) return 0;
  const total = jobs.reduce(
    (sum, job) => sum + (job.status === "completed" || job.status === "failed" ? 1 : clamp01(job.progress)),
    0,
  );
  return clamp01(total / jobs.length);
}

export interface ExportQueueSummary {
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  /** A job is running right now. */
  isRunning: boolean;
  /** Pending jobs exist, so the queue can be started. */
  canStart: boolean;
  /** Failed or cancelled jobs exist that a retry can pick up. */
  canRetry: boolean;
}

export function summarizeQueue(jobs: readonly ExportQueueJob[]): ExportQueueSummary {
  const count = (status: ExportQueueJobStatus) => jobs.filter((job) => job.status === status).length;
  const pending = count("pending");
  const running = count("running");
  const failed = count("failed");
  const cancelled = count("cancelled");
  return {
    total: jobs.length,
    pending,
    running,
    completed: count("completed"),
    failed,
    cancelled,
    isRunning: running > 0,
    canStart: pending > 0 && running === 0,
    canRetry: (failed > 0 || cancelled > 0) && running === 0,
  };
}

export type ExportQueueExecutor = (
  project: VideoProject,
  settings: ExportSettings,
  onProgress: (progress: ExportProgress) => void,
  job: ExportQueueJob,
) => Promise<string>;

export interface RunExportQueueOptions {
  /** Runs one job; resolves with the saved asset uri. Defaults to `runExport` with the job's aspect ratio. */
  executeJob?: ExportQueueExecutor;
  /** Asks the active export to stop. Defaults to `cancelExport`. */
  cancelActive?: () => unknown;
  /** Aborting cancels the active job and every pending one that is eligible to run. */
  signal?: AbortSignal;
  /**
   * When given, only pending jobs with these ids run (and get cancelled on abort); other pending
   * jobs are left untouched.
   */
  targetJobIds?: ReadonlySet<string>;
  /** Receives a fresh snapshot of all jobs after every change. */
  onUpdate?: (jobs: ExportQueueJob[]) => void;
}

// Loaded lazily so the pure queue helpers stay importable without the native export stack.
const defaultExecuteJob: ExportQueueExecutor = async (project, settings, onProgress, job) => {
  const { runExport } = await import("./export-service");
  return runExport({ ...project, aspectRatio: job.preset.aspectRatio }, settings, onProgress);
};

const defaultCancelActive = async () => {
  const { cancelExport } = await import("./export-service");
  return cancelExport();
};

/** Resolves a local `file://` uri for a Photo Library asset id, or null when none is readable. */
export type LocalUriResolver = (assetId: string) => Promise<string | null>;

const defaultLocalUriResolver: LocalUriResolver = async (assetId) => {
  const MediaLibrary = await import("expo-media-library");
  const info = await MediaLibrary.getAssetInfoAsync(assetId);
  return info.localUri ?? null;
};

/**
 * `expo-sharing` only accepts readable local files. A `ph://` Photo Library uri (what iOS exports
 * return) is resolved through its asset's `localUri`; null means nothing shareable is available,
 * so callers must not call `Sharing.shareAsync`. Never throws.
 */
export async function resolveShareableUri(
  uri: string,
  resolveLocalUri: LocalUriResolver = defaultLocalUriResolver,
): Promise<string | null> {
  if (uri.startsWith("file://")) return uri;
  if (!uri.startsWith("ph://")) return uri.includes("://") ? null : uri;
  const assetId = uri.slice("ph://".length).trim();
  if (!assetId) return null;
  try {
    const local = await resolveLocalUri(assetId);
    return local && local.startsWith("file://") ? local : null;
  } catch {
    return null;
  }
}

function markCancelled(job: ExportQueueJob): ExportQueueJob {
  return { ...job, status: "cancelled", message: "キャンセルしました" };
}

/**
 * Cancels the running job and every targeted pending job (all pending when `targetJobIds` is
 * omitted); everything else is unchanged. Returns a new array.
 */
export function cancelQueuedJobs(
  jobs: readonly ExportQueueJob[],
  targetJobIds?: ReadonlySet<string>,
): ExportQueueJob[] {
  return jobs.map((job) => (
    job.status === "running" || (job.status === "pending" && (!targetJobIds || targetJobIds.has(job.id)))
      ? markCancelled(job)
      : job
  ));
}

function isCancellation(error: unknown): boolean {
  return error instanceof ExportError && error.code === "E_CANCELLED";
}

function failureText(error: unknown): string {
  const { title, message } = formatExportError(error);
  return message ? `${title} ${message}` : title;
}

/**
 * Runs the pending jobs one after another. A failing job is recorded and the next one still runs.
 * Aborting `signal` stops the active export and cancels everything that has not started.
 * Resolves with the final job list; never rejects because of a job.
 */
export async function runExportQueue(
  project: VideoProject,
  jobs: readonly ExportQueueJob[],
  options: RunExportQueueOptions = {},
): Promise<ExportQueueJob[]> {
  const { executeJob = defaultExecuteJob, cancelActive = defaultCancelActive, signal, onUpdate, targetJobIds } = options;
  const isTarget = (job: ExportQueueJob) => !targetJobIds || targetJobIds.has(job.id);
  let current: ExportQueueJob[] = jobs.map((job) => ({ ...job }));

  const publish = () => {
    try {
      onUpdate?.(current.map((job) => ({ ...job })));
    } catch {
      // A broken observer must not stop the queue.
    }
  };
  const patch = (index: number, changes: Partial<ExportQueueJob>) => {
    current = current.map((job, i) => (i === index ? { ...job, ...changes } : job));
    publish();
  };
  const cancelRemaining = () => {
    current = current.map((job) => (job.status === "pending" && isTarget(job) ? markCancelled(job) : job));
    publish();
  };

  let jobActive = false;
  let cancelRequested = false;
  const onAbort = () => {
    if (!jobActive || cancelRequested) return;
    cancelRequested = true;
    try {
      void Promise.resolve(cancelActive()).catch(() => {});
    } catch {
      // The job settles on its own; a failing cancel hook must not break the queue.
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for (let index = 0; index < current.length; index += 1) {
      if (current[index].status !== "pending" || !isTarget(current[index])) continue;
      if (signal?.aborted) {
        cancelRemaining();
        break;
      }

      patch(index, { status: "running", progress: 0, message: "準備中…", outputUri: undefined, errorMessage: undefined });
      // An observer may abort synchronously while handling the "running" update; the abort event
      // fired before the job was active, so re-check here and never start the export.
      if (signal?.aborted) {
        patch(index, { status: "cancelled", message: "キャンセルしました" });
        cancelRemaining();
        break;
      }
      jobActive = true;
      cancelRequested = false;
      const job = current[index];
      try {
        const uri = await executeJob(
          { ...project, aspectRatio: job.preset.aspectRatio },
          { ...job.preset.settings },
          (p) => {
            // The runner reports asynchronously; a late event must not touch a settled job.
            if (current[index].status === "running") patch(index, { progress: clamp01(p.progress), message: p.message });
          },
          job,
        );
        patch(index, { status: "completed", progress: 1, message: "保存しました", outputUri: uri });
      } catch (error) {
        // Only a real cancellation marks the job cancelled. A save error after a rejected cancel
        // (e.g. during "saving") stays "failed"; the abort check below still cancels the rest.
        if (isCancellation(error)) {
          patch(index, { status: "cancelled", message: "キャンセルしました" });
        } else {
          patch(index, { status: "failed", message: "失敗しました", errorMessage: failureText(error) });
        }
      } finally {
        jobActive = false;
      }

      if (signal?.aborted) {
        cancelRemaining();
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  return current.map((job) => ({ ...job }));
}
