import {
  cacheUriKey,
  clearMediaCache,
  type CacheFsAdapter,
} from "./media-cache";
import { validateProxyParams, validProxySource } from "./proxy-math";
import type { ProxyEntry, ProxyConfig, ProxyState } from "./proxy-media";
import type { ProxyNative } from "../modules/native-export";

interface Dependencies {
  native: ProxyNative | null;
  platform: string;
  cacheRootUri: string;
  cache?: CacheFsAdapter;
  fileExists(uri: string): boolean;
  loadState(): Promise<ProxyState>;
  registerEntry(entry: ProxyEntry): Promise<void>;
  newJobId(): string;
  now(): string;
}
const failures = [
  "E_PLAN_INVALID",
  "E_INPUT_UNREADABLE",
  "E_CODEC_UNSUPPORTED",
  "E_OUTPUT_UNWRITABLE",
  "E_ENCODER",
] as const;
type Failure =
  | (typeof failures)[number]
  | "E_UNKNOWN"
  | "E_RESULT_INVALID"
  | "E_REGISTER";
export type ProxyJobOutcome = { sourceUri: string } & (
  | { status: "created" | "reused"; entry: ProxyEntry }
  | { status: "unsupported" | "cancelled" | "interrupted" }
  | { status: "skipped"; reason: "source-uri" }
  | { status: "failed"; code: Failure }
);
export interface ProxyBatchProgress {
  total: number;
  completed: number;
  failed: number;
  currentSourceUri: string | null;
  currentFraction: number;
  overallFraction: number;
}
export interface ProxyBatchResult {
  outcome:
    | "completed"
    | "cancelled"
    | "interrupted"
    | "output-unwritable"
    | "unsupported";
  created: number;
  reused: number;
  skipped: number;
  failed: number;
  outcomes: ProxyJobOutcome[];
}
type Options<T> = { onProgress?: (value: T) => void; retryFailed?: boolean };
type Listener = (e: { type: "registered"; entry: ProxyEntry }) => void;

export function proxyOutputName(
  sourceUri: string,
  maxResolution: number,
  quality: string,
) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(sourceUri))
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return (
    "proxy_" +
    hash.toString(16).padStart(16, "0") +
    "_" +
    maxResolution +
    (quality === "fast" ? "f" : "b") +
    ".mp4"
  );
}
export function isProxyEntryCurrent(entry: ProxyEntry, config: ProxyConfig) {
  return (
    entry.proxyUri.split("/").pop() ===
    proxyOutputName(entry.sourceUri, config.maxResolution, config.quality)
  );
}
function observe(callback: () => void) {
  try {
    callback();
  } catch {
    /* Observers cannot roll back a committed file. */
  }
}

interface Work {
  done: Promise<ProxyJobOutcome>;
  cancelled: boolean;
  wake?: () => void;
  id?: string;
  listeners: Set<(value: number) => void>;
}
export function createProxyTranscodeService(deps: Dependencies) {
  const native = deps.native;
  const isSupported = () =>
    deps.platform !== "web" &&
    native?.proxyVersion === 1 &&
    typeof native.transcodeProxy === "function";
  const listeners = new Set<Listener>();
  const jobs = new Map<string, Work>();
  const failed = new Map<string, Failure>();
  const batches = new Set<() => void>();
  // Chain the entire registration transaction, so the next configuration reads the committed state.
  let tail: Promise<unknown> = Promise.resolve();
  let pauses = 0;
  function cancelJob(job: Work) {
    if (job.cancelled) return;
    job.cancelled = true;
    job.wake?.();
    if (job.id)
      observe(() => void native?.cancel(job.id!).catch(() => undefined));
  }
  async function execute(
    job: Work,
    sourceUri: string,
    config: ProxyConfig,
    key: string,
    retry: boolean,
  ): Promise<ProxyJobOutcome> {
    const { maxResolution, quality } = config;
    const uri =
      deps.cacheRootUri.replace(/\/?$/, "/") +
      proxyOutputName(sourceUri, maxResolution, quality);
    const partial = uri.replace(/\.mp4$/, ".partial.mp4");
    const clean = (...targets: string[]) =>
      clearMediaCache(
        {
          categories: ["proxies"],
          onlyUris: new Set(targets),
          protectedUris: new Set([sourceUri]),
        },
        deps.cache,
      );
    const failure = (code: Failure): ProxyJobOutcome => ({
      sourceUri,
      status: "failed",
      code,
    });
    const cancelled = { sourceUri, status: "cancelled" } as const;
    if (validateProxyParams(sourceUri, uri, maxResolution, quality))
      return failure("E_PLAN_INVALID");
    const old = (await deps.loadState()).entries[sourceUri];
    if (
      old &&
      isProxyEntryCurrent(old, config) &&
      deps.fileExists(old.proxyUri)
    )
      return { sourceUri, status: "reused", entry: old };
    const previous = failed.get(key);
    if (previous && !retry) return failure(previous);
    if (job.cancelled) return cancelled;
    if ((await clean(uri, partial)).failedCount)
      return failure("E_OUTPUT_UNWRITABLE");
    while (pauses && !job.cancelled)
      await new Promise<void>((resolve) => {
        job.wake = resolve;
      });
    if (job.cancelled) return cancelled;
    const id = deps.newJobId();
    let fraction = 0;
    const subscription = native!.addListener("onProgress", (event) => {
      if (
        event.jobId !== id ||
        job.id !== id ||
        !Number.isFinite(event.progress) ||
        event.progress < fraction
      )
        return;
      fraction = Math.min(1, event.progress);
      for (const listener of job.listeners) observe(() => listener(fraction));
    });
    let committed = false;
    try {
      job.id = id;
      const result = await native!.transcodeProxy!(
        sourceUri,
        uri,
        maxResolution,
        quality,
        id,
      );
      job.id = undefined;
      if (
        !result ||
        result.uri !== uri ||
        ![result.width, result.height].every(
          (v) => Number.isSafeInteger(v) && v > 0 && v % 2 === 0,
        ) ||
        !Number.isSafeInteger(result.sizeBytes) ||
        result.sizeBytes <= 0 ||
        !Number.isFinite(result.durationSec) ||
        result.durationSec <= 0 ||
        !deps.fileExists(uri)
      )
        return failure("E_RESULT_INVALID");
      const entry: ProxyEntry = {
        sourceUri,
        proxyUri: uri,
        createdAt: deps.now(),
        width: result.width,
        height: result.height,
        sizeBytes: result.sizeBytes,
      };
      try {
        await deps.registerEntry(entry);
      } catch {
        return failure("E_REGISTER");
      }
      committed = true;
      for (const listener of listeners)
        observe(() => listener({ type: "registered", entry }));
      // Different file URL spellings can refer to this very same published output.
      if (old && cacheUriKey(old.proxyUri) !== cacheUriKey(uri))
        await clean(old.proxyUri).catch(() => undefined);
      return { sourceUri, status: "created", entry };
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code === "E_CANCELLED") return cancelled;
      if (code === "E_INTERRUPTED" || code === "E_BUSY")
        return { sourceUri, status: "interrupted" };
      return failure(failures.find((c) => c === code) ?? "E_UNKNOWN");
    } finally {
      job.id = undefined;
      observe(() => subscription.remove());
      if (!committed) await clean(uri, partial);
    }
  }
  function ensureProxy(
    sourceUri: string,
    config: ProxyConfig,
    opts: Options<number> = {},
  ): Promise<ProxyJobOutcome> {
    if (!isSupported())
      return Promise.resolve({ sourceUri, status: "unsupported" });
    if (!validProxySource(sourceUri))
      return Promise.resolve({
        sourceUri,
        status: "skipped",
        reason: "source-uri",
      });
    const key = JSON.stringify([
      sourceUri,
      config.maxResolution,
      config.quality,
    ]);
    const shared = jobs.get(key);
    if (shared && !shared.cancelled) {
      if (opts.onProgress) shared.listeners.add(opts.onProgress);
      return shared.done;
    }
    const job: Work = {
      cancelled: false,
      listeners: new Set(opts.onProgress ? [opts.onProgress] : []),
      done: tail
        .then(async (): Promise<ProxyJobOutcome> => {
          while (pauses && !job.cancelled)
            await new Promise<void>((resolve) => {
              job.wake = resolve;
            });
          if (job.cancelled) return { sourceUri, status: "cancelled" };
          return execute(job, sourceUri, config, key, !!opts.retryFailed);
        })
        .catch(
          (): ProxyJobOutcome => ({
            sourceUri,
            status: "failed",
            code: "E_UNKNOWN",
          }),
        )
        .then((result) => {
          if (result.status === "failed") failed.set(key, result.code);
          else if (result.status === "created" || result.status === "reused")
            failed.delete(key);
          if (jobs.get(key) === job) jobs.delete(key);
          return result;
        }),
    };
    tail = job.done;
    jobs.set(key, job);
    return job.done;
  }
  function generateMissing(
    uris: readonly string[],
    config: ProxyConfig,
    opts: Options<ProxyBatchProgress> = {},
  ) {
    const sources = [...new Set(uris)];
    const total = sources.length;
    let stopped = false,
      current: Promise<ProxyJobOutcome> | undefined;
    function cancel() {
      if (!batches.delete(cancel)) return;
      stopped = true;
      for (const job of jobs.values()) if (job.done === current) cancelJob(job);
    }
    batches.add(cancel);
    const result: ProxyBatchResult = {
      outcome: "completed",
      created: 0,
      reused: 0,
      skipped: 0,
      failed: 0,
      outcomes: [],
    };
    function report(currentSourceUri: string | null, currentFraction: number) {
      const completed = result.outcomes.length;
      observe(() =>
        opts.onProgress?.({
          total,
          completed,
          failed: result.failed,
          currentSourceUri,
          currentFraction,
          overallFraction: total ? (completed + currentFraction) / total : 1,
        }),
      );
    }
    async function run() {
      if (!isSupported()) {
        result.outcome = "unsupported";
        return result;
      }
      for (const uri of sources) {
        if (stopped) break;
        current = ensureProxy(uri, config, {
          retryFailed: opts.retryFailed,
          onProgress: (n) => report(uri, n),
        });
        report(uri, 0);
        const item = await current;
        result.outcomes.push(item);
        if (
          item.status === "cancelled" ||
          item.status === "interrupted" ||
          item.status === "unsupported"
        )
          result.outcome = item.status;
        else {
          result[item.status]++;
          if (item.status === "failed" && item.code === "E_OUTPUT_UNWRITABLE")
            result.outcome = "output-unwritable";
        }
        if (result.outcome !== "completed") break;
      }
      if (stopped) result.outcome = "cancelled";
      batches.delete(cancel);
      report(null, 0);
      return result;
    }
    return {
      cancel,
      done: run().finally(() => {
        batches.delete(cancel);
      }),
    };
  }
  return {
    isSupported,
    ensureProxy,
    generateMissing,
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async cancelAll() {
      for (const cancel of batches) cancel();
      for (const job of jobs.values()) cancelJob(job);
      await tail;
    },
    pause() {
      pauses++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (!--pauses) for (const job of jobs.values()) job.wake?.();
      };
    },
  };
}
export type ProxyTranscodeService = ReturnType<
  typeof createProxyTranscodeService
>;
let singleton: Promise<ProxyTranscodeService> | undefined;
export function getProxyService() {
  return (singleton ??= Promise.all([
    import("react-native"),
    import("expo-file-system"),
    import("../modules/native-export"),
    import("./proxy-media"),
  ]).then(([{ Platform }, { File, Paths }, { default: native }, media]) =>
    createProxyTranscodeService({
      platform: Platform.OS,
      native,
      cacheRootUri: Platform.OS === "web" ? "" : Paths.cache.uri,
      fileExists: (uri) => new File(uri).exists,
      loadState: media.loadProxyState,
      registerEntry: media.registerProxyEntry,
      newJobId: () =>
        "proxy-" + Date.now() + "-" + Math.random().toString(36).slice(2),
      now: () => new Date().toISOString(),
    }),
  ));
}
export const proxyExportControl = {
  pause() {
    const release = getProxyService().then(
      (s) => s.pause(),
      () => () => {},
    );
    return () => {
      void release.then((resume) => resume());
    };
  },
  async cancelAll() {
    await getProxyService().then(
      (s) => s.cancelAll(),
      () => undefined,
    );
  },
};
export function guardExportWithProxyPause<A extends unknown[], T>(
  service: Pick<ProxyTranscodeService, "pause" | "cancelAll">,
  run: (...args: A) => Promise<T>,
  cancel: () => boolean,
  makeCancelled: () => Error,
  timeoutMs = 5000,
) {
  let running = false;
  let preparing: (() => void) | undefined;
  return {
    async run(...args: A) {
      if (running)
        throw Object.assign(new Error("Export pending"), { code: "E_BUSY" });
      const resume = service.pause();
      running = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancelled = false;
      try {
        const wait = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          preparing = () => {
            cancelled = true;
            resolve();
          };
        });
        await Promise.race([service.cancelAll(), wait]);
        preparing = undefined;
        if (cancelled) throw makeCancelled();
        return await run(...args);
      } finally {
        running = false;
        clearTimeout(timer);
        preparing = undefined;
        resume();
      }
    },
    cancel() {
      if (!preparing) return cancel();
      preparing();
      return true;
    },
  };
}
