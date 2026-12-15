import type { AudioWaveform } from "./audio-waveform";
import type { VideoProject } from "./editor-context";
import { resolveDuckingSpeechIntervals } from "./export-ducking";
import type { ExportProgress, ExportSettings } from "./export-service";
import { AUDIO_DUCK_FEATURE, type DuckInput, type DuckSource } from "./render-plan/audio-duck";
import { checkPlanSupport } from "./render-plan/support";
import { REVERSE_FEATURE, reverseLimitExceeded, reverseRequestKey, type ReverseRequest, type ReverseResolver } from "./render-plan/reverse";
import { PlanError, type RenderPlan } from "./render-plan/types";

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

export type ReverseUnsupportedReason = "unavailable" | "limit" | "source";

export class ExportUnsupportedError extends ExportError {
  constructor(readonly missing: string[], readonly reverseReason?: ReverseUnsupportedReason) {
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
  reverseVersion?: unknown;
  renderReverse?(sourceUri: string, inUs: number, outUs: number, outputUri: string, jobId: string):
    Promise<{ uri: string; durationSec: number; frameCount: number }>;
  export(planJson: string, outputUri: string, jobId: string): Promise<{ uri: string; durationSec: number }>;
  cancel(jobId: string): Promise<void>;
  addListener(
    name: "onProgress",
    listener: (event: { jobId: string; progress: number }) => void,
  ): { remove(): void };
}

type BuildPlanOptions = ExportRunOptions & { derived?: ReverseResolver; loudnessGain?: number };

export interface ExportDeps {
  native: NativeExportModule | null;
  buildPlan(project: VideoProject, settings: ExportSettings, opts?: BuildPlanOptions & { duck?: DuckInput }): RenderPlan;
  /** With `readWaveform`, enables automatic ducking: the speech sources of the plan built with the same arguments. */
  planDuckSources?(project: VideoProject, settings: ExportSettings, opts?: BuildPlanOptions): readonly DuckSource[];
  readWaveform?(uri: string): Promise<AudioWaveform | null>;
  /** Optional linear loudness gain for the native plan. Errors or non-finite values fall back to 1. */
  resolveLoudnessGain?(project: VideoProject): Promise<number> | number;
  requestSavePermission(): Promise<boolean>;
  newJobId(): string;
  newOutputUri(): string;
  sweepStale(): Promise<void>;
  deleteFile(uri: string): Promise<void>;
  saveToLibrary(uri: string): Promise<string>;
}

type ExportStage =
  | { phase: "preparing" | "saving" | "cleanup" }
  | { phase: "encoding"; jobId: string; reverseIndex?: number };

type ExportJob = {
  stage: ExportStage;
  cancelled: boolean;
  /** Resolves once `cancel()` marks the job, so best-effort awaits can stop waiting. */
  cancelSignal: Promise<void>;
  signalCancel(): void;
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
function missingPlanFeatures(plan: RenderPlan, native: NativeExportModule): string[] {
  const source = (plan ?? {}) as object;
  const version = hasOwn(source, "version") ? (source as { version?: unknown }).version : undefined;
  const hasRequires = hasOwn(source, "requires");
  if (version !== 1 && version !== 2) throw new ExportError("E_PLAN_VERSION");
  if (!hasRequires) {
    if (version === 2) throw new ExportError("E_PLAN_VERSION");
    return [];
  }
  if (version === 1) throw new ExportError("E_PLAN_INVALID");

  const requires = (source as { requires?: unknown }).requires;
  if (!isWellFormedRequires(requires)) throw new ExportError("E_PLAN_INVALID");

  return checkPlanSupport({ requires }, readCapabilities(native));
}

function reverseUnsupported(native: NativeExportModule, requests: readonly ReverseRequest[]): ReverseUnsupportedReason | undefined {
  if (requests.length === 0) return;
  try {
    if (native.reverseVersion !== 1 || typeof native.renderReverse !== "function") return "unavailable";
  } catch {
    return "unavailable";
  }
  if (requests.some(reverseLimitExceeded)) return "limit";
}

function validReverseRequest(value: unknown): value is ReverseRequest {
  if (!value || typeof value !== "object") return false;
  const { uri, inUs, outUs } = value as Partial<ReverseRequest>;
  return typeof uri === "string" && uri.trim() !== "" &&
    typeof inUs === "number" && Number.isSafeInteger(inUs) &&
    typeof outUs === "number" && Number.isSafeInteger(outUs) && inUs >= 0 && inUs < outUs;
}

function nativeFailure(error: unknown): ExportError {
  const nativeCode = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const code = nativeErrorCodes.find((knownCode) => knownCode === nativeCode);
  return new ExportError(code ?? "E_UNKNOWN", errorMessage(error));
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

    let signalCancel = () => {};
    const cancelSignal = new Promise<void>((resolve) => {
      signalCancel = resolve;
    });
    const job: ExportJob = { stage: { phase: "preparing" }, cancelled: false, cancelSignal, signalCancel };
    activeJob = job;
    const reportProgress = (progress: ExportProgress) => {
      void ignoreFailure(() => onProgress(progress));
    };

    try {
      reportProgress({ phase: "preparing", progress: 0, message: "書き出しを準備中…" });
      await ignoreFailure(() => deps.sweepStale());
      let loudnessGain: number | undefined;
      if (deps.resolveLoudnessGain && !job.cancelled) {
        try {
          // A pending analysis must not hold the runner busy after cancel().
          const resolved = await Promise.race([deps.resolveLoudnessGain(project), job.cancelSignal]);
          if (typeof resolved === "number" && Number.isFinite(resolved) && resolved > 0 && resolved !== 1) {
            loudnessGain = resolved;
          }
        } catch {
          // Loudness analysis is best-effort and must never fail an export.
        }
      }
      if (job.cancelled) throw new ExportError("E_CANCELLED");
      const buildOptions: BuildPlanOptions | undefined =
        opts?.omit === undefined && loudnessGain === undefined
          ? undefined
          : {
              ...(opts?.omit === undefined ? {} : { omit: opts.omit }),
              ...(loudnessGain === undefined ? {} : { loudnessGain }),
            };
      // The options of the last successful `buildPlan` call; undefined when it took two arguments.
      let planOptions: BuildPlanOptions | undefined = buildOptions;
      let derivedUris: string[] = [];
      let requests: readonly ReverseRequest[] = [];
      let plan: RenderPlan;
      try {
        plan = buildOptions ? deps.buildPlan(project, settings, buildOptions) : deps.buildPlan(project, settings);
      } catch (error) {
        if (!(error instanceof PlanError) || error.code !== "DERIVED_MISSING") throw error;
        if (!Array.isArray(error.missing) || !error.missing.length || !Array.from(error.missing).every(validReverseRequest)) {
          throw new ExportError("E_PLAN_INVALID");
        }
        requests = error.missing;
        try {
          derivedUris = requests.map(() => deps.newOutputUri());
        } catch (cause) {
          throw new ExportError("E_UNKNOWN", errorMessage(cause));
        }
        try {
          const uriByRequest = new Map<string, string>();
          for (const [index, request] of requests.entries()) {
            const key = reverseRequestKey(request);
            if (!uriByRequest.has(key)) uriByRequest.set(key, derivedUris[index]);
          }
          const derivedOptions: BuildPlanOptions = {
            ...buildOptions,
            derived: (request) => uriByRequest.get(reverseRequestKey(request)),
          };
          plan = deps.buildPlan(project, settings, derivedOptions);
          planOptions = derivedOptions;
        } catch (cause) {
          if (cause instanceof PlanError && cause.code === "DERIVED_MISSING") throw new ExportError("E_PLAN_INVALID");
          throw cause;
        }
      }
      const { planDuckSources, readWaveform } = deps;
      let duckSources: readonly DuckSource[] = [];
      if (planDuckSources && readWaveform) {
        duckSources = planOptions ? planDuckSources(project, settings, planOptions) : planDuckSources(project, settings);
      }
      const duckPending = duckSources.length > 0;
      if (job.cancelled) throw new ExportError("E_CANCELLED");
      const missing = missingPlanFeatures(plan, native);
      const reason = reverseUnsupported(native, requests);
      if (reason) missing.push(REVERSE_FEATURE);
      // Negotiated before any speech is found: a clip that may duck needs the feature.
      if (duckPending && !readCapabilities(native).includes(AUDIO_DUCK_FEATURE)) missing.push(AUDIO_DUCK_FEATURE);
      if (missing.length > 0) throw new ExportUnsupportedError([...new Set(missing)].sort(), reason);
      if (!(await deps.requestSavePermission())) throw new ExportError("E_PERMISSION");
      if (job.cancelled) throw new ExportError("E_CANCELLED");

      let outputUri: string | undefined;
      let listener: { remove(): void } | undefined;
      let assetUri: string;
      try {
        let jobId: string;
        try {
          jobId = deps.newJobId();
          outputUri = deps.newOutputUri();
        } catch (error) {
          if (error instanceof ExportError) throw error;
          throw new ExportError("E_UNKNOWN", errorMessage(error));
        }
        let planJson = JSON.stringify(plan);
        let lastProgress = 0;
        const reverseMessage = "逆再生を準備中…";
        listener = native.addListener("onProgress", (event) => {
          const stage = job.stage;
          if (stage.phase !== "encoding" || job.cancelled || event.jobId !== stage.jobId) return;
          if (!Number.isFinite(event.progress)) return;
          const progress = Math.max(0, Math.min(1, event.progress));
          const next = requests.length ? event.progress : progress;
          if (next < lastProgress) return;
          lastProgress = next;
          if (stage.reverseIndex !== undefined) {
            reportProgress({
              phase: "preparing",
              progress: 0.05 + 0.35 * (stage.reverseIndex + progress) / requests.length,
              message: reverseMessage,
            });
          } else {
            reportProgress({
              phase: "encoding",
              progress: requests.length ? 0.4 + 0.5 * progress : 0.05 + 0.85 * progress,
              message: "書き出し中…",
            });
          }
        });
        if (job.cancelled) throw new ExportError("E_CANCELLED");

        if (requests.length) {
          reportProgress({ phase: "preparing", progress: 0.05, message: reverseMessage });
          for (const [index, request] of requests.entries()) {
            if (job.cancelled) throw new ExportError("E_CANCELLED");
            const uri = derivedUris[index];
            let reverseId: string;
            try {
              reverseId = deps.newJobId();
            } catch (error) {
              throw new ExportError("E_UNKNOWN", errorMessage(error));
            }
            if (job.cancelled) throw new ExportError("E_CANCELLED");
            lastProgress = -Infinity;
            job.stage = { phase: "encoding", jobId: reverseId, reverseIndex: index };
            let result;
            try {
              result = await native.renderReverse!(request.uri, request.inUs, request.outUs, uri, reverseId);
            } catch (error) {
              const failure = nativeFailure(error);
              if (failure.code === "E_CODEC_UNSUPPORTED") throw new ExportUnsupportedError([REVERSE_FEATURE], "source");
              throw failure;
            } finally {
              job.stage = { phase: "preparing" };
            }
            if (job.cancelled) throw new ExportError("E_CANCELLED");
            if (!result || !matchesOutputUri(result.uri, uri) || !Number.isFinite(result.durationSec) ||
                result.durationSec <= 0 || Math.abs(Math.round(result.durationSec * 1_000_000) - (request.outUs - request.inUs)) > 1) {
              throw new ExportError("E_ENCODER");
            }
          }
          lastProgress = -Infinity;
        }
        if (job.cancelled) throw new ExportError("E_CANCELLED");

        if (duckPending && readWaveform) {
          reportProgress({ phase: "preparing", progress: requests.length ? 0.4 : 0.05, message: "音声を解析中…" });
          const speech = await resolveDuckingSpeechIntervals(duckSources, readWaveform, {
            isCancelled: () => job.cancelled,
          });
          if (job.cancelled) throw new ExportError("E_CANCELLED");
          if (speech.length > 0) {
            let ducked: RenderPlan;
            try {
              ducked = deps.buildPlan(project, settings, { ...planOptions, duck: { speech } });
            } catch (error) {
              if (error instanceof PlanError && error.code === "DERIVED_MISSING") throw new ExportError("E_PLAN_INVALID");
              throw error;
            }
            const unsupported = missingPlanFeatures(ducked, native);
            if (unsupported.length > 0) throw new ExportUnsupportedError([...new Set(unsupported)].sort());
            planJson = JSON.stringify(ducked);
          }
        }

        job.stage = { phase: "encoding", jobId };
        let result: Awaited<ReturnType<NativeExportModule["export"]>>;
        try {
          result = await native.export(planJson, outputUri, jobId);
        } catch (error) {
          throw nativeFailure(error);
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
        const finalUri = outputUri;
        if (finalUri !== undefined) await ignoreFailure(() => deps.deleteFile(finalUri));
        for (const uri of derivedUris) await ignoreFailure(() => deps.deleteFile(uri));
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
    job.signalCancel();
    if (native && job.stage.phase === "encoding") {
      const { jobId } = job.stage;
      void ignoreFailure(() => native.cancel(jobId));
    }
    return true;
  }

  return { run, cancel, isRunning: () => activeJob !== null };
}
