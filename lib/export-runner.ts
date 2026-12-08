import type { VideoProject } from "./editor-context";
import type { ExportProgress, ExportSettings } from "./export-service";
import type { RenderPlan } from "./render-plan/types";

const nativeErrorCodes = [
  "E_BUSY",
  "E_CANCELLED",
  "E_PLAN_VERSION",
  "E_PLAN_INVALID",
  "E_INPUT_UNREADABLE",
  "E_OUTPUT_UNWRITABLE",
  "E_CODEC_UNSUPPORTED",
  "E_ENCODER",
  "E_INTERRUPTED",
] as const;

export type ExportErrorCode =
  | (typeof nativeErrorCodes)[number]
  | "E_UNAVAILABLE"
  | "E_PERMISSION"
  | "E_SAVE"
  | "E_UNKNOWN";

export class ExportError extends Error {
  constructor(readonly code: ExportErrorCode, message: string = code) {
    super(message);
    this.name = "ExportError";
  }
}

export class ExportUnavailableError extends ExportError {
  constructor() {
    super("E_UNAVAILABLE");
    this.name = "ExportUnavailableError";
  }
}

export interface NativeExportModule {
  export(planJson: string, outputUri: string, jobId: string): Promise<{ uri: string; durationSec: number }>;
  cancel(jobId: string): Promise<void>;
  addListener(
    name: "onProgress",
    listener: (event: { jobId: string; progress: number }) => void,
  ): { remove(): void };
}

export interface ExportDeps {
  native: NativeExportModule | null;
  buildPlan(project: VideoProject, settings: ExportSettings): RenderPlan;
  requestSavePermission(): Promise<boolean>;
  newJobId(): string;
  newOutputUri(): string;
  sweepStale(): Promise<void>;
  deleteFile(uri: string): Promise<void>;
  saveToLibrary(uri: string): Promise<string>;
}

type ExportStage =
  | { phase: "preparing" | "saving" | "cleanup" }
  | { phase: "encoding"; jobId: string };

type ExportJob = {
  stage: ExportStage;
  cancelled: boolean;
};

function errorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
}

async function ignoreFailure(operation: () => Promise<void> | void): Promise<void> {
  try {
    await operation();
  } catch {
    // Best-effort operations must preserve the export outcome.
  }
}

function normalizeFilePath(uri: string): string {
  return decodeURIComponent(uri.slice("file://".length))
    .replace(/\/+$/, "")
    .replace(/^\/private(?=\/var(?:\/|$))/, "");
}

function matchesOutputUri(uri: string | undefined, outputUri: string): boolean {
  if (uri === outputUri) return true;
  if (typeof uri !== "string" || !uri.startsWith("file:///") || !outputUri.startsWith("file:///")) {
    return false;
  }
  try {
    return normalizeFilePath(uri) === normalizeFilePath(outputUri);
  } catch {
    return false;
  }
}

export function createExportRunner(deps: ExportDeps) {
  const { native } = deps;
  let activeJob: ExportJob | null = null;

  async function run(
    project: VideoProject,
    settings: ExportSettings,
    onProgress: (progress: ExportProgress) => void,
  ): Promise<string> {
    if (!native) throw new ExportUnavailableError();
    if (activeJob) throw new ExportError("E_BUSY");

    const job: ExportJob = { stage: { phase: "preparing" }, cancelled: false };
    activeJob = job;
    const reportProgress = (progress: ExportProgress) => {
      void ignoreFailure(() => onProgress(progress));
    };

    try {
      reportProgress({ phase: "preparing", progress: 0, message: "書き出しを準備中…" });
      await ignoreFailure(() => deps.sweepStale());
      const plan = deps.buildPlan(project, settings);
      if (job.cancelled) throw new ExportError("E_CANCELLED");
      if (!(await deps.requestSavePermission())) throw new ExportError("E_PERMISSION");
      if (job.cancelled) throw new ExportError("E_CANCELLED");

      let jobId: string;
      let outputUri: string;
      try {
        jobId = deps.newJobId();
        outputUri = deps.newOutputUri();
      } catch (error) {
        if (error instanceof ExportError) throw error;
        throw new ExportError("E_UNKNOWN", errorMessage(error));
      }
      let listener: { remove(): void } | undefined;
      let assetUri: string;

      try {
        const planJson = JSON.stringify(plan);
        let lastProgress = 0;
        listener = native.addListener("onProgress", (event) => {
          if (job.stage.phase !== "encoding" || job.cancelled || event.jobId !== jobId) return;
          if (!Number.isFinite(event.progress)) return;
          const progress = Math.max(0, Math.min(1, event.progress));
          if (progress < lastProgress) return;
          lastProgress = progress;
          reportProgress({ phase: "encoding", progress: 0.05 + 0.85 * progress, message: "書き出し中…" });
        });
        if (job.cancelled) throw new ExportError("E_CANCELLED");

        job.stage = { phase: "encoding", jobId };
        let result: Awaited<ReturnType<NativeExportModule["export"]>>;
        try {
          result = await native.export(planJson, outputUri, jobId);
        } catch (error) {
          const nativeCode = error && typeof error === "object" && "code" in error ? error.code : undefined;
          const code = nativeErrorCodes.find((knownCode) => knownCode === nativeCode);
          throw new ExportError(code ?? "E_UNKNOWN", errorMessage(error));
        }

        const validResult =
          matchesOutputUri(result?.uri, outputUri) &&
          Number.isFinite(result.durationSec) &&
          result.durationSec > 0;
        if (job.cancelled) throw new ExportError("E_CANCELLED");
        if (!validResult) throw new ExportError("E_ENCODER");

        job.stage = { phase: "saving" };
        reportProgress({ phase: "saving", progress: 0.9, message: "保存中…" });
        try {
          assetUri = await deps.saveToLibrary(outputUri);
        } catch (error) {
          throw new ExportError("E_SAVE", errorMessage(error));
        }
      } finally {
        job.stage = { phase: "cleanup" };
        await ignoreFailure(() => listener?.remove());
        await ignoreFailure(() => deps.deleteFile(outputUri));
      }

      reportProgress({ phase: "saving", progress: 1, message: "保存しました" });
      return assetUri;
    } catch (error) {
      if (job.cancelled) throw new ExportError("E_CANCELLED");
      throw error;
    } finally {
      activeJob = null;
    }
  }

  function cancel(): boolean {
    const job = activeJob;
    if (!job || job.stage.phase === "saving" || job.stage.phase === "cleanup") return false;
    if (job.cancelled) return true;

    job.cancelled = true;
    if (native && job.stage.phase === "encoding") {
      const { jobId } = job.stage;
      void ignoreFailure(() => native.cancel(jobId));
    }
    return true;
  }

  return { run, cancel, isRunning: () => activeJob !== null };
}
