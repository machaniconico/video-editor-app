import type { VideoProject } from "./editor-context";
import type { ExportProgress, ExportSettings } from "./export-service";
import { checkPlanSupport } from "./render-plan/support";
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
  | "E_UNSUPPORTED_FEATURE"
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

/** The native exporter cannot render these plan features. Raised before any permission prompt or native call. */
export class ExportUnsupportedError extends ExportError {
  constructor(readonly missing: string[]) {
    super("E_UNSUPPORTED_FEATURE", `Unsupported plan features: ${missing.join(", ")}`);
    this.name = "ExportUnsupportedError";
  }
}

export interface ExportRunOptions {
  /** Passed to `buildPlan` unchanged. The runner never decides to omit anything on its own. */
  omit?: readonly string[];
}

export interface NativeExportModule {
  /** Plan features the native side renders. Missing or malformed counts as none. */
  capabilities?: unknown;
  export(planJson: string, outputUri: string, jobId: string): Promise<{ uri: string; durationSec: number }>;
  cancel(jobId: string): Promise<void>;
  addListener(
    name: "onProgress",
    listener: (event: { jobId: string; progress: number }) => void,
  ): { remove(): void };
}

export interface ExportDeps {
  native: NativeExportModule | null;
  buildPlan(project: VideoProject, settings: ExportSettings, opts?: ExportRunOptions): RenderPlan;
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

const featureName = /^[\x21-\x7E]{1,64}$/;

function readCapabilities(native: NativeExportModule): string[] {
  try {
    const value = native.capabilities;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

const hasOwn = (value: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(value, key);

// 1 to 64 feature names, every index an own element (a hole is malformed even when the prototype
// supplies a value), strictly ascending in byte order. Names are ASCII, so `<` is byte order.
function isWellFormedRequires(requires: unknown): requires is string[] {
  if (!Array.isArray(requires) || requires.length < 1 || requires.length > 64) return false;
  let previous: string | undefined;
  for (let index = 0; index < requires.length; index += 1) {
    if (!hasOwn(requires, index)) return false;
    const entry: unknown = requires[index];
    if (typeof entry !== "string" || !featureName.test(entry)) return false;
    if (previous !== undefined && !(previous < entry)) return false;
    previous = entry;
  }
  return true;
}

// Mirrors the native check order: version, then the shape of `requires`, then unsupported features.
// Key presence is own-property presence, so an explicit `requires: undefined` counts as present
// (and malformed) just like `null` does natively.
function negotiate(plan: RenderPlan, native: NativeExportModule): void {
  const source = (plan ?? {}) as object;
  const version = hasOwn(source, "version") ? (source as { version?: unknown }).version : undefined;
  const hasRequires = hasOwn(source, "requires");
  if (version !== 1 && version !== 2) throw new ExportError("E_PLAN_VERSION");
  if (!hasRequires) {
    if (version === 2) throw new ExportError("E_PLAN_VERSION");
    return;
  }
  if (version === 1) throw new ExportError("E_PLAN_INVALID");

  const requires = (source as { requires?: unknown }).requires;
  if (!isWellFormedRequires(requires)) throw new ExportError("E_PLAN_INVALID");

  const missing = checkPlanSupport({ requires }, readCapabilities(native));
  if (missing.length > 0) throw new ExportUnsupportedError(missing);
}

export function createExportRunner(deps: ExportDeps) {
  const { native } = deps;
  let activeJob: ExportJob | null = null;

  async function run(
    project: VideoProject,
    settings: ExportSettings,
    onProgress: (progress: ExportProgress) => void,
    opts?: ExportRunOptions,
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
      // Absent options keep the original two-argument call.
      const plan = opts?.omit === undefined
        ? deps.buildPlan(project, settings)
        : deps.buildPlan(project, settings, { omit: opts.omit });
      if (job.cancelled) throw new ExportError("E_CANCELLED");
      negotiate(plan, native);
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
