/**
 * プロキシ自動トランスコード(proxy-transcode v1) R3 S7 独立受け入れテスト: JS サービス層(lib/proxy-transcode-service.ts)。
 * SPEC /tmp/px-spec.md §2・§3・§5 のみから作成(実装は見ていない)。凍結対象: SPEC 改訂以外で編集しない。
 *
 * SPEC が型を固定していない箇所の前提(実装が従うべき解釈として固定する):
 *  - deps.platform は Platform.OS 相当の文字列("ios" | "android" | "web")。"web" は非対応。
 *  - deps.native は { proxyVersion, transcodeProxy, cancel, addListener("onProgress", cb) → { remove } }。
 *  - deps.fileExists は boolean を返す(同期)。deps.loadState / registerEntry は Promise を返す。
 *  - deps.cache はキャッシュ直下のファイルだけを扱う CacheFsAdapter(rootUri は末尾 "/" 付き)。
 *  - 一時停止(pause)中の ensureProxy は拒否・失敗にせず、解除まで開始を保留する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyCacheEntry } from "../lib/media-cache";
import type { CacheFsAdapter } from "../lib/media-cache";
import { validateProxyParams } from "../lib/proxy-math";
import type { ProxyConfig, ProxyEntry, ProxyState } from "../lib/proxy-media";
import { createProxyTranscodeService, isProxyEntryCurrent, proxyOutputName } from "../lib/proxy-transcode-service";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

// 削除は必ず clearMediaCache({ categories: ["proxies"], onlyUris }, deps.cache) 経由であること(SPEC §3.1-5)を見るための素通しスパイ。
const spies = vi.hoisted(() => ({ clearCalls: [] as unknown[][] }));
vi.mock("../lib/media-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/media-cache")>();
  return {
    ...actual,
    clearMediaCache: (...args: Parameters<typeof actual.clearMediaCache>) => {
      spies.clearCalls.push(args);
      return actual.clearMediaCache(...args);
    },
  };
});

// ---------------------------------------------------------------------------------------------
// 独立参照実装・共通ヘルパー
// ---------------------------------------------------------------------------------------------

const CACHE = "file:///cache/";
const NOW = "2026-12-18T00:00:00.000Z";
const A = "file:///media/a.mp4";
const B = "file:///media/b.mp4";
const C = "file:///media/c.mp4";

/** FNV-1a 64bit(offset 0xcbf29ce484222325 / prime 0x100000001b3)、入力は UTF-8 バイト列。 */
function fnv1a64Hex(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}
const refName = (source: string, maxResolution: number, quality: string) =>
  `proxy_${fnv1a64Hex(source)}_${maxResolution}${quality === "fast" ? "f" : "b"}.mp4`;
const partialOf = (name: string) => name.replace(/\.mp4$/, ".partial.mp4");
const cfg = (over: Partial<ProxyConfig> = {}): ProxyConfig => ({ enabled: true, maxResolution: 720, quality: "balanced", ...over });
const nameOfUri = (uri: string) => decodeURIComponent(uri.slice(uri.lastIndexOf("/") + 1));

const sleep0 = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function flush() {
  for (let i = 0; i < 5; i += 1) await sleep0();
}
async function until(condition: () => boolean, label: string) {
  for (let i = 0; i < 400; i += 1) {
    if (condition()) return;
    await sleep0();
  }
  throw new Error(`timeout waiting for: ${label}`);
}

interface NativeResult { uri: string; width: number; height: number; sizeBytes: number; durationSec: number }
interface Job {
  args: { sourceUri: string; outputUri: string; maxResolution: number; quality: string; jobId: string };
  settled: boolean;
  /** 公開済みファイルを作って resolve する。publish=false ならファイルを作らない。 */
  succeed(over?: Partial<NativeResult>, publish?: boolean): void;
  /** code=null は code を持たない Error。leave は reject 前にキャッシュへ残す残骸のファイル名。 */
  fail(code: string | null, leave?: string[]): void;
  failRaw(value: unknown): void;
}

function createFs() {
  const files = new Map<string, number>();
  const removed: string[] = [];
  const events: string[] = [];
  const adapter: CacheFsAdapter & { list: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } = {
    rootUri: CACHE,
    list: vi.fn(async () => [...files].map(([name, sizeBytes]) => ({ name, sizeBytes }))),
    remove: vi.fn(async (uri: string) => {
      removed.push(uri);
      if (!uri.startsWith(CACHE)) throw new Error(`refusing to delete outside the cache: ${uri}`);
      const name = decodeURIComponent(uri.slice(CACHE.length));
      events.push(`remove:${name}`);
      files.delete(name);
    }),
  };
  return { files, removed, events, adapter };
}
type Fs = ReturnType<typeof createFs>;

function createNative(fs: Fs) {
  const jobs: Job[] = [];
  const listeners = new Set<(event: { jobId: string; progress: number }) => void>();
  const stats = { active: 0, maxActive: 0, auto: false, cancelRejects: false, snapshots: [] as string[][], started: [] as string[] };
  const nativeModule = {
    proxyVersion: 1 as unknown,
    transcodeProxy: vi.fn((sourceUri: string, outputUri: string, maxResolution: number, quality: string, jobId: string) => {
      stats.active += 1;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      stats.snapshots.push([...fs.files.keys()]);
      stats.started.push(sourceUri);
      fs.events.push(`native:start:${sourceUri}`);
      return new Promise<NativeResult>((resolve, reject) => {
        const finish = () => {
          stats.active -= 1;
          job.settled = true;
        };
        const job: Job = {
          args: { sourceUri, outputUri, maxResolution, quality, jobId },
          settled: false,
          succeed(over = {}, publish = true) {
            if (job.settled) return;
            finish();
            if (publish) fs.files.set(nameOfUri(outputUri), 4096);
            fs.events.push(`native:ok:${sourceUri}`);
            resolve({ uri: outputUri, width: 1280, height: 720, sizeBytes: 4096, durationSec: 12.5, ...over });
          },
          fail(code, leave = []) {
            if (job.settled) return;
            finish();
            for (const name of leave) fs.files.set(name, 1);
            fs.events.push(`native:fail:${sourceUri}`);
            reject(code === null ? new Error("native failure") : Object.assign(new Error(code), { code }));
          },
          failRaw(value) {
            if (job.settled) return;
            finish();
            reject(value);
          },
        };
        jobs.push(job);
        if (stats.auto) setTimeout(() => job.succeed(), 0);
      });
    }),
    cancel: vi.fn(async (jobId: string) => {
      fs.events.push(`native:cancel:${jobId}`);
      if (stats.cancelRejects) {
        const job = jobs.find((entry) => entry.args.jobId === jobId);
        queueMicrotask(() => job?.fail("E_CANCELLED"));
      }
    }),
    addListener: vi.fn((name: string, listener: (event: { jobId: string; progress: number }) => void) => {
      if (name !== "onProgress") throw new Error(`unexpected event name: ${name}`);
      listeners.add(listener);
      return { remove: () => void listeners.delete(listener) };
    }),
  };
  return {
    module: nativeModule,
    jobs,
    stats,
    emit(jobId: string, progress: number) {
      for (const listener of [...listeners]) listener({ jobId, progress });
    },
    listenerCount: () => listeners.size,
  };
}

interface HarnessOptions {
  auto?: boolean;
  native?: unknown;
  platform?: string;
  patchNative?: (module: Record<string, unknown>, fs: Fs) => void;
  override?: (deps: Record<string, unknown>) => void;
}

function createHarness(options: HarnessOptions = {}) {
  const fs = createFs();
  const native = createNative(fs);
  native.stats.auto = options.auto === true;
  options.patchNative?.(native.module as unknown as Record<string, unknown>, fs);
  const state: ProxyState = { config: cfg(), entries: {} };
  let counter = 0;
  const deps: Record<string, unknown> = {
    native: "native" in options ? options.native : native.module,
    platform: options.platform ?? "ios",
    cacheRootUri: CACHE,
    cache: fs.adapter,
    fileExists: vi.fn((uri: string) => uri.startsWith(CACHE) && fs.files.has(nameOfUri(uri))),
    loadState: vi.fn(async () => ({ config: state.config, entries: { ...state.entries } })),
    registerEntry: vi.fn(async (entry: ProxyEntry) => {
      fs.events.push(`register:${entry.sourceUri}`);
      state.entries = { ...state.entries, [entry.sourceUri]: entry };
    }),
    newJobId: vi.fn(() => `proxy-${(counter += 1)}`),
    now: vi.fn(() => NOW),
  };
  options.override?.(deps);
  const service = createProxyTranscodeService(deps as unknown as Parameters<typeof createProxyTranscodeService>[0]);
  return {
    service,
    fs,
    native,
    state,
    deps: deps as {
      fileExists: ReturnType<typeof vi.fn>;
      loadState: ReturnType<typeof vi.fn>;
      registerEntry: ReturnType<typeof vi.fn>;
      newJobId: ReturnType<typeof vi.fn>;
      now: ReturnType<typeof vi.fn>;
    },
    events: fs.events,
  };
}
type Harness = ReturnType<typeof createHarness>;

/** 設定一致(または指定 proxyUri)の登録済みエントリと、キャッシュ内の実ファイルを用意する。 */
function seedEntry(h: Harness, source: string, config: ProxyConfig, opts: { file?: boolean; proxyUri?: string } = {}) {
  const name = refName(source, config.maxResolution, config.quality);
  const entry: ProxyEntry = {
    sourceUri: source,
    proxyUri: opts.proxyUri ?? CACHE + name,
    createdAt: "2026-01-01T00:00:00.000Z",
    width: 1280,
    height: 720,
    sizeBytes: 4096,
  };
  h.state.entries = { ...h.state.entries, [source]: entry };
  if (opts.file !== false && entry.proxyUri.startsWith(CACHE)) h.fs.files.set(nameOfUri(entry.proxyUri), 4096);
  return entry;
}

const firstJob = (h: Harness) => h.native.jobs[0];

beforeEach(() => {
  spies.clearCalls.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------------------------
// 命名
// ---------------------------------------------------------------------------------------------

describe("proxy-transcode-service: 命名(PN)", () => {
  it("PN-01 proxyOutputName は FNV-1a 64 の既知値と一致する", () => {
    expect(proxyOutputName("a", 720, "balanced")).toBe("proxy_af63dc4c8601ec8c_720b.mp4");
    expect(proxyOutputName("foobar", 480, "fast")).toBe("proxy_85944171f73967e8_480f.mp4");
    expect(proxyOutputName("", 720, "fast")).toBe("proxy_cbf29ce484222325_720f.mp4"); // 空文字は offset basis
    expect(proxyOutputName("a", 480, "balanced")).toBe("proxy_af63dc4c8601ec8c_480b.mp4");
    expect(proxyOutputName("a", 720, "fast")).toBe("proxy_af63dc4c8601ec8c_720f.mp4");
    // 参照実装との一致
    for (const source of ["a", "foobar", "file:///m/a.mp4", "content://media/external/video/media/12"]) {
      for (const max of [480, 720] as const) {
        for (const quality of ["fast", "balanced"] as const) {
          expect(proxyOutputName(source, max, quality), `${source} ${max} ${quality}`).toBe(refName(source, max, quality));
        }
      }
    }
    // 決定的: 同じ入力は同じ名前、違う入力は違う名前
    expect(proxyOutputName("file:///m/a.mp4", 720, "balanced")).toBe(proxyOutputName("file:///m/a.mp4", 720, "balanced"));
    expect(proxyOutputName("file:///m/a.mp4", 720, "balanced")).not.toBe(proxyOutputName("file:///m/b.mp4", 720, "balanced"));
  });

  it("PN-02 非 ASCII の sourceUri は UTF-8 バイト列でハッシュされる", () => {
    const sources = [
      "file:///m/日本語.mp4",
      "file:///m/é.mp4",
      "file:///m/😀.mp4",
      "file:///m/한국어 파일.mp4",
      "file:///m/\u00e9.mp4", // NFC
      "file:///m/e\u0301.mp4", // NFD(正規化しない: NFC と別名になる)
    ];
    for (const source of sources) {
      expect(proxyOutputName(source, 720, "balanced"), source).toBe(refName(source, 720, "balanced"));
    }
    expect(proxyOutputName(sources[4], 720, "balanced")).not.toBe(proxyOutputName(sources[5], 720, "balanced"));
    // UTF-16 コードユニットをそのままバイトとして扱った場合の値とは違う(UTF-8 であること)
    let utf16 = 0xcbf29ce484222325n;
    for (const unit of "é") {
      utf16 ^= BigInt(unit.charCodeAt(0));
      utf16 = (utf16 * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    expect(proxyOutputName("é", 720, "balanced")).not.toBe(`proxy_${utf16.toString(16).padStart(16, "0")}_720b.mp4`);
    expect(proxyOutputName("é", 720, "balanced")).toBe(refName("é", 720, "balanced"));
  });

  it("PN-03 生成名は proxies に分類され、出力規則を満たし、encodeURIComponent で不変である", () => {
    const sources = ["a", "foobar", "file:///m/a.mp4", "content://media/external/video/media/12", "file:///m/日本語 #1?.mp4", "file:///m/😀.mp4", "x".repeat(4000)];
    for (const source of sources) {
      for (const max of [480, 720] as const) {
        for (const quality of ["fast", "balanced"] as const) {
          const name = proxyOutputName(source, max, quality);
          const id = `${source.slice(0, 30)} ${max} ${quality}`;
          expect(name, id).toMatch(/^proxy_[0-9a-f]{16}_(480|720)[fb]\.mp4$/);
          expect(name, id).toMatch(/^proxy_[a-z0-9_]{1,80}\.mp4$/);
          expect(classifyCacheEntry(name), id).toBe("proxies");
          expect(encodeURIComponent(name), id).toBe(name);
          if (!/[#?]/.test(source) && validateProxyParams(source, `${CACHE}${name}`, max, quality) !== "source-uri") {
            expect(validateProxyParams(source, `${CACHE}${name}`, max, quality), id).toBeNull();
          }
        }
      }
    }
    expect(validateProxyParams("file:///m/a.mp4", CACHE + proxyOutputName("file:///m/a.mp4", 720, "balanced"), 720, "balanced")).toBeNull();
  });

  it("PN-04 .partial.mp4 も proxies に分類される", () => {
    for (const source of ["a", "foobar", "file:///m/日本語.mp4"]) {
      for (const max of [480, 720] as const) {
        for (const quality of ["fast", "balanced"] as const) {
          const partial = partialOf(proxyOutputName(source, max, quality));
          expect(partial).toMatch(/^proxy_[0-9a-f]{16}_(480|720)[fb]\.partial\.mp4$/);
          expect(classifyCacheEntry(partial), partial).toBe("proxies");
          expect(encodeURIComponent(partial), partial).toBe(partial);
        }
      }
    }
  });

  it("PN-05 isProxyEntryCurrent は名前が設定と一致するときだけ true になる", () => {
    const source = "file:///m/a.mp4";
    const entry = (name: string, src = source): ProxyEntry => ({
      sourceUri: src,
      proxyUri: CACHE + name,
      createdAt: NOW,
      sizeBytes: 1,
    });
    const current = entry(refName(source, 720, "balanced"));
    expect(isProxyEntryCurrent(current, cfg())).toBe(true);
    expect(isProxyEntryCurrent(current, cfg({ maxResolution: 480 }))).toBe(false);
    expect(isProxyEntryCurrent(current, cfg({ quality: "fast" }))).toBe(false);
    expect(isProxyEntryCurrent(current, cfg({ maxResolution: 480, quality: "fast" }))).toBe(false);
    expect(isProxyEntryCurrent(entry(refName(source, 480, "fast")), cfg({ maxResolution: 480, quality: "fast" }))).toBe(true);
    // 別の素材のハッシュ、旧形式の名前、partial 名、空の名前は現行ではない
    expect(isProxyEntryCurrent(entry(refName("file:///m/b.mp4", 720, "balanced")), cfg())).toBe(false);
    expect(isProxyEntryCurrent(entry("proxy_a.mp4"), cfg())).toBe(false);
    expect(isProxyEntryCurrent(entry(partialOf(refName(source, 720, "balanced"))), cfg())).toBe(false);
    expect(isProxyEntryCurrent({ ...current, proxyUri: "file:///cache/" }, cfg())).toBe(false);
    // 要素はファイル名(basename)で判定する: 一致する名前なら true
    expect(isProxyEntryCurrent({ ...current, proxyUri: `${CACHE}${refName(source, 720, "balanced")}` }, cfg())).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// 単一ソース
// ---------------------------------------------------------------------------------------------

describe("proxy-transcode-service: ensureProxy(PS)", () => {
  it("PS-01 Web・native なし・transcodeProxy 未実装・proxyVersion 不一致は unsupported で、ストレージとネイティブに触れない", async () => {
    const scenarios: [string, HarnessOptions][] = [
      ["web", { platform: "web" }],
      ["native なし", { native: null }],
      ["transcodeProxy 未実装", { patchNative: (m) => void delete m.transcodeProxy }],
      ["transcodeProxy が関数でない", { patchNative: (m) => void (m.transcodeProxy = "nope") }],
      ["proxyVersion 2", { patchNative: (m) => void (m.proxyVersion = 2) }],
      ["proxyVersion 0", { patchNative: (m) => void (m.proxyVersion = 0) }],
      ["proxyVersion 文字列", { patchNative: (m) => void (m.proxyVersion = "1") }],
      ["proxyVersion なし", { patchNative: (m) => void (m.proxyVersion = undefined) }],
    ];
    for (const [label, options] of scenarios) {
      const h = createHarness({ auto: true, ...options });
      seedEntry(h, A, cfg());
      expect(h.service.isSupported(), `${label}: isSupported`).toBe(false);
      const outcome = await h.service.ensureProxy(A, cfg());
      expect(outcome, label).toMatchObject({ sourceUri: A, status: "unsupported" });
      expect(h.deps.loadState, `${label}: loadState`).not.toHaveBeenCalled();
      expect(h.deps.registerEntry, `${label}: registerEntry`).not.toHaveBeenCalled();
      expect(h.deps.fileExists, `${label}: fileExists`).not.toHaveBeenCalled();
      expect(h.deps.newJobId, `${label}: newJobId`).not.toHaveBeenCalled();
      expect(h.fs.adapter.list, `${label}: cache.list`).not.toHaveBeenCalled();
      expect(h.fs.adapter.remove, `${label}: cache.remove`).not.toHaveBeenCalled();
      expect(h.native.stats.started, `${label}: transcodeProxy`).toEqual([]);
      for (const fn of [h.native.module.transcodeProxy, h.native.module.cancel, h.native.module.addListener]) {
        if (vi.isMockFunction(fn)) expect(fn, label).not.toHaveBeenCalled();
      }
    }
    expect(createHarness().service.isSupported()).toBe(true);
    expect(createHarness({ platform: "android" }).service.isSupported()).toBe(true);
  });

  it("PS-02 設定一致の登録済みプロキシが存在すれば reused でネイティブを呼ばない", async () => {
    const h = createHarness({ auto: true });
    const entry = seedEntry(h, A, cfg());
    const listener = vi.fn();
    h.service.subscribe(listener);
    const outcome = await h.service.ensureProxy(A, cfg());
    expect(outcome).toMatchObject({ sourceUri: A, status: "reused", entry });
    expect(h.native.module.transcodeProxy).not.toHaveBeenCalled();
    expect(h.deps.registerEntry).not.toHaveBeenCalled();
    expect(h.fs.removed).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  });

  it("PS-03 未登録なら決定的な出力名で transcodeProxy を呼び、成功後に登録する", async () => {
    const h = createHarness({ auto: true });
    const listener = vi.fn();
    h.service.subscribe(listener);
    const outcome = await h.service.ensureProxy(A, cfg());
    const expectedOut = CACHE + refName(A, 720, "balanced");
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    const [source, output, maxResolution, quality, jobId] = h.native.module.transcodeProxy.mock.calls[0];
    expect([source, output, maxResolution, quality]).toEqual([A, expectedOut, 720, "balanced"]);
    expect(jobId).toMatch(/^proxy-/);
    expect(outcome).toMatchObject({
      sourceUri: A,
      status: "created",
      entry: { sourceUri: A, proxyUri: expectedOut, createdAt: NOW, width: 1280, height: 720, sizeBytes: 4096 },
    });
    expect(h.deps.registerEntry).toHaveBeenCalledTimes(1);
    expect(h.deps.registerEntry.mock.calls[0][0]).toMatchObject({ sourceUri: A, proxyUri: expectedOut, sizeBytes: 4096 });
    // 登録はネイティブの成功後
    expect(h.events.indexOf(`register:${A}`)).toBeGreaterThan(h.events.indexOf(`native:ok:${A}`));
    expect(h.events.indexOf(`native:ok:${A}`)).toBeGreaterThan(-1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toMatchObject({ type: "registered", entry: { sourceUri: A, proxyUri: expectedOut } });
    // 2 回目は再利用される
    const again = await h.service.ensureProxy(A, cfg());
    expect(again).toMatchObject({ status: "reused" });
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    // 別設定でも決定的な名前: 480 fast
    const h2 = createHarness({ auto: true });
    await h2.service.ensureProxy(A, cfg({ maxResolution: 480, quality: "fast" }));
    expect(h2.native.module.transcodeProxy.mock.calls[0].slice(0, 4)).toEqual([A, CACHE + refName(A, 480, "fast"), 480, "fast"]);
  });

  it("PS-04 maxResolution が違う既存エントリは再生成し、登録後に旧ファイルだけ削除する", async () => {
    const h = createHarness({ auto: true });
    const old = seedEntry(h, A, cfg({ maxResolution: 480 }));
    const oldName = nameOfUri(old.proxyUri);
    const newName = refName(A, 720, "balanced");
    const outcome = await h.service.ensureProxy(A, cfg());
    expect(outcome).toMatchObject({ status: "created", entry: { proxyUri: CACHE + newName } });
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    expect(h.fs.removed).toEqual([CACHE + oldName]);
    expect([...h.fs.files.keys()]).toEqual([newName]);
    expect(h.state.entries[A].proxyUri).toBe(CACHE + newName);
    expect(h.events.indexOf(`remove:${oldName}`)).toBeGreaterThan(h.events.indexOf(`register:${A}`));

    // 命名規則外(旧形式)の proxyUri もキャッシュ内なら登録後に削除される
    const h2 = createHarness({ auto: true });
    seedEntry(h2, A, cfg(), { proxyUri: `${CACHE}proxy_legacy.mp4` });
    h2.fs.files.set("proxy_legacy.mp4", 10);
    const outcome2 = await h2.service.ensureProxy(A, cfg());
    expect(outcome2).toMatchObject({ status: "created" });
    expect(h2.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    expect(h2.fs.removed).toEqual([`${CACHE}proxy_legacy.mp4`]);
    expect([...h2.fs.files.keys()]).toEqual([refName(A, 720, "balanced")]);
    expect(h2.events.indexOf("remove:proxy_legacy.mp4")).toBeGreaterThan(h2.events.indexOf(`register:${A}`));
  });

  it("PS-05 quality が違う既存エントリは再生成する", async () => {
    const h = createHarness({ auto: true });
    const old = seedEntry(h, A, cfg({ quality: "fast" }));
    const outcome = await h.service.ensureProxy(A, cfg({ quality: "balanced" }));
    expect(outcome).toMatchObject({ status: "created", entry: { proxyUri: CACHE + refName(A, 720, "balanced") } });
    expect(h.native.module.transcodeProxy.mock.calls[0].slice(0, 4)).toEqual([A, CACHE + refName(A, 720, "balanced"), 720, "balanced"]);
    expect(h.fs.files.has(nameOfUri(old.proxyUri))).toBe(false);
    expect(h.fs.files.has(refName(A, 720, "balanced"))).toBe(true);
    expect(h.events.indexOf(`remove:${nameOfUri(old.proxyUri)}`)).toBeGreaterThan(h.events.indexOf(`register:${A}`));
  });

  it("PS-06 エントリはあるがファイルが無い場合は再生成する", async () => {
    const h = createHarness({ auto: true });
    seedEntry(h, A, cfg(), { file: false });
    const name = refName(A, 720, "balanced");
    expect(h.fs.files.has(name)).toBe(false);
    const outcome = await h.service.ensureProxy(A, cfg());
    expect(outcome).toMatchObject({ status: "created", entry: { proxyUri: CACHE + name } });
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    // 旧 proxyUri は新しい出力と同一ファイルなので、登録後に削除してはならない
    expect(h.fs.files.has(name)).toBe(true);
    expect(h.fs.removed).toEqual([]);
    expect(h.state.entries[A].proxyUri).toBe(CACHE + name);
  });

  it("PS-07 キャッシュ外を指す旧 proxyUri には削除を試みない", async () => {
    // キャッシュ外 + 同じ basename のファイルがキャッシュ内にある → 触ってはいけない
    const h = createHarness({ auto: true });
    seedEntry(h, A, cfg(), { proxyUri: "file:///other/proxy_old.mp4" });
    h.fs.files.set("proxy_old.mp4", 10);
    const outcome = await h.service.ensureProxy(A, cfg());
    expect(outcome).toMatchObject({ status: "created" });
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    expect(h.fs.removed.filter((uri) => !uri.startsWith(CACHE))).toEqual([]);
    expect(h.fs.removed).not.toContain(`${CACHE}proxy_old.mp4`);
    expect(h.fs.files.has("proxy_old.mp4")).toBe(true);
    expect(h.state.entries[A].proxyUri).toBe(CACHE + refName(A, 720, "balanced"));
    for (const call of spies.clearCalls) {
      expect(call[1], "clearMediaCache は deps.cache を使う").toBe(h.fs.adapter);
      expect((call[0] as { categories?: string[] }).categories).toEqual(["proxies"]);
    }

    // キャッシュ内でも proxies 以外(書き出しファイルなど)を指す旧 proxyUri は消さない
    const h2 = createHarness({ auto: true });
    seedEntry(h2, A, cfg(), { proxyUri: `${CACHE}export_9.mp4` });
    h2.fs.files.set("export_9.mp4", 10);
    await h2.service.ensureProxy(A, cfg());
    expect(h2.fs.files.has("export_9.mp4")).toBe(true);
    expect(h2.fs.removed).not.toContain(`${CACHE}export_9.mp4`);

    // 親ディレクトリ脱出を含む proxyUri は削除経路に乗らない
    const h3 = createHarness({ auto: true });
    seedEntry(h3, A, cfg(), { proxyUri: `${CACHE}proxy_a.mp4?x=/../../etc` });
    await h3.service.ensureProxy(A, cfg());
    expect(h3.fs.removed.filter((uri) => !uri.startsWith(CACHE))).toEqual([]);
    expect(h3.fs.removed.some((uri) => uri.includes(".."))).toBe(false);
  });

  it("PS-08 同一 sourceUri への並行呼び出しはネイティブ 1 回に集約され同じ結果を返す", async () => {
    const h = createHarness();
    const p1 = h.service.ensureProxy(A, cfg());
    const p2 = h.service.ensureProxy(A, cfg());
    const p3 = h.service.ensureProxy(A, cfg());
    await until(() => h.native.jobs.length === 1, "first job");
    await flush();
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    firstJob(h).succeed();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toMatchObject({ status: "created", sourceUri: A });
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    expect(h.deps.registerEntry).toHaveBeenCalledTimes(1);
    // 完了後の次の呼び出しは(設定一致なので)再利用
    expect(await h.service.ensureProxy(A, cfg())).toMatchObject({ status: "reused" });
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
  });

  it("PS-09 異なる sourceUri は直列実行され、同時のネイティブジョブは 1 つだけである", async () => {
    const h = createHarness();
    const promises = [A, B, C].map((source) => h.service.ensureProxy(source, cfg()));
    await until(() => h.native.jobs.length === 1, "A started");
    await flush();
    expect(h.native.jobs).toHaveLength(1);
    expect(h.native.stats.started).toEqual([A]);
    h.native.jobs[0].succeed();
    await until(() => h.native.jobs.length === 2, "B started");
    await flush();
    expect(h.native.jobs).toHaveLength(2);
    expect(h.native.stats.started).toEqual([A, B]);
    h.native.jobs[1].succeed();
    await until(() => h.native.jobs.length === 3, "C started");
    await flush();
    h.native.jobs[2].succeed();
    const results = await Promise.all(promises);
    expect(results.map((r) => r.status)).toEqual(["created", "created", "created"]);
    expect(h.native.stats.started).toEqual([A, B, C]); // FIFO
    expect(h.native.stats.maxActive).toBe(1);
    const jobIds = h.native.jobs.map((job) => job.args.jobId);
    expect(new Set(jobIds).size).toBe(3);
    for (const id of jobIds) expect(id).toMatch(/^proxy-/);
  });

  it("PS-10 開始前に同名の出力と partial の残骸を削除する", async () => {
    const h = createHarness({ auto: true });
    const name = refName(A, 720, "balanced");
    h.fs.files.set(name, 99);
    h.fs.files.set(partialOf(name), 99);
    h.fs.files.set(refName(B, 720, "balanced"), 99); // 他素材のプロキシは残す
    h.fs.files.set("export_1.mp4", 99); // proxies 以外は残す
    const outcome = await h.service.ensureProxy(A, cfg());
    expect(outcome).toMatchObject({ status: "created" });
    // ネイティブが呼ばれた時点で、同名の出力と partial は存在しない
    expect(h.native.stats.snapshots).toHaveLength(1);
    expect(h.native.stats.snapshots[0]).not.toContain(name);
    expect(h.native.stats.snapshots[0]).not.toContain(partialOf(name));
    expect(h.native.stats.snapshots[0]).toContain(refName(B, 720, "balanced"));
    expect(h.native.stats.snapshots[0]).toContain("export_1.mp4");
    expect(h.events.indexOf(`remove:${name}`)).toBeLessThan(h.events.indexOf(`native:start:${A}`));
    expect(h.events.indexOf(`remove:${partialOf(name)}`)).toBeLessThan(h.events.indexOf(`native:start:${A}`));
    expect(h.fs.files.has("export_1.mp4")).toBe(true);
    expect(h.fs.files.has(refName(B, 720, "balanced"))).toBe(true);
    // 削除は clearMediaCache({ categories: ["proxies"], onlyUris }, deps.cache) 経由
    expect(spies.clearCalls.length).toBeGreaterThan(0);
    const onlyUris = new Set<string>();
    for (const call of spies.clearCalls) {
      const options = call[0] as { categories?: string[]; onlyUris?: ReadonlySet<string> };
      expect(options.categories).toEqual(["proxies"]);
      expect(options.onlyUris).toBeInstanceOf(Set);
      expect(call[1]).toBe(h.fs.adapter);
      for (const uri of options.onlyUris ?? []) onlyUris.add(uri);
    }
    expect(onlyUris.has(CACHE + name)).toBe(true);
    expect(onlyUris.has(CACHE + partialOf(name))).toBe(true);
    expect(h.fs.removed).not.toContain(CACHE + refName(B, 720, "balanced"));
  });

  it("PS-11 ネイティブの reject では登録せず failed(code) を返し、残骸を掃除する", async () => {
    const codes = ["E_ENCODER", "E_INPUT_UNREADABLE", "E_CODEC_UNSUPPORTED", "E_OUTPUT_UNWRITABLE", "E_PLAN_INVALID"];
    for (const code of codes) {
      const h = createHarness();
      const name = refName(A, 720, "balanced");
      const p = h.service.ensureProxy(A, cfg());
      await until(() => h.native.jobs.length === 1, code);
      firstJob(h).fail(code, [name, partialOf(name)]);
      expect(await p, code).toMatchObject({ sourceUri: A, status: "failed", code });
      expect(h.deps.registerEntry, code).not.toHaveBeenCalled();
      expect(h.fs.files.has(name), `${code}: 出力の残骸`).toBe(false);
      expect(h.fs.files.has(partialOf(name)), `${code}: partial の残骸`).toBe(false);
    }
    // code を持たない reject と Error ではない reject は E_UNKNOWN
    for (const raw of [undefined, null, "boom", 42, {}] as unknown[]) {
      const h = createHarness();
      const p = h.service.ensureProxy(A, cfg());
      await until(() => h.native.jobs.length === 1, "raw reject");
      firstJob(h).failRaw(raw);
      expect(await p, String(raw)).toMatchObject({ status: "failed", code: "E_UNKNOWN" });
      expect(h.deps.registerEntry).not.toHaveBeenCalled();
    }
    const h = createHarness();
    const p = h.service.ensureProxy(A, cfg());
    await until(() => h.native.jobs.length === 1, "no code");
    firstJob(h).fail(null);
    expect(await p).toMatchObject({ status: "failed", code: "E_UNKNOWN" });
  });

  it("PS-12 不正な戻り値は E_RESULT_INVALID で、出力を削除し登録しない", async () => {
    const name = refName(A, 720, "balanced");
    const bad: [string, Partial<NativeResult> | null, boolean?][] = [
      ["uri が要求と違う", { uri: `${CACHE}proxy_other_720b.mp4` }],
      ["uri なし", { uri: undefined }],
      ["width が奇数", { width: 1281 }],
      ["width が 0", { width: 0 }],
      ["width が負", { width: -2 }],
      ["width が非整数", { width: 1280.5 }],
      ["width が NaN", { width: NaN }],
      ["width なし", { width: undefined }],
      ["height が奇数", { height: 721 }],
      ["height が 0", { height: 0 }],
      ["height が Infinity", { height: Infinity }],
      ["sizeBytes が 0", { sizeBytes: 0 }],
      ["sizeBytes が負", { sizeBytes: -1 }],
      ["sizeBytes が非整数", { sizeBytes: 10.5 }],
      ["sizeBytes が safe integer 超過", { sizeBytes: 2 ** 53 }],
      ["sizeBytes が NaN", { sizeBytes: NaN }],
      ["sizeBytes なし", { sizeBytes: undefined }],
      ["durationSec が 0", { durationSec: 0 }],
      ["durationSec が負", { durationSec: -1 }],
      ["durationSec が NaN", { durationSec: NaN }],
      ["durationSec が Infinity", { durationSec: Infinity }],
      ["durationSec なし", { durationSec: undefined }],
      ["出力ファイルが存在しない", {}, false],
    ];
    for (const [label, over, publish] of bad) {
      const h = createHarness();
      const p = h.service.ensureProxy(A, cfg());
      await until(() => h.native.jobs.length === 1, label);
      firstJob(h).succeed(over ?? {}, publish ?? true);
      expect(await p, label).toMatchObject({ sourceUri: A, status: "failed", code: "E_RESULT_INVALID" });
      expect(h.deps.registerEntry, label).not.toHaveBeenCalled();
      expect(h.fs.files.has(name), `${label}: 出力は削除される`).toBe(false);
    }
    // resolve の値そのものが無い・オブジェクトでない場合
    for (const raw of [undefined, null, "ok", 7] as unknown[]) {
      const h = createHarness({
        patchNative: (m, fs) => void (m.transcodeProxy = vi.fn(async (_s: string, output: string) => {
          fs.files.set(nameOfUri(output), 4096);
          return raw;
        })),
      });
      const outcome = await h.service.ensureProxy(A, cfg());
      expect(outcome, String(raw)).toMatchObject({ status: "failed", code: "E_RESULT_INVALID" });
      expect(h.deps.registerEntry).not.toHaveBeenCalled();
      expect(h.fs.files.has(name)).toBe(false);
    }
    // 正常な戻り値(寸法が元素材と違っても偶数の正の整数なら有効)は登録される
    const ok = createHarness();
    const p = ok.service.ensureProxy(A, cfg());
    await until(() => ok.native.jobs.length === 1, "valid");
    firstJob(ok).succeed({ width: 720, height: 1280, sizeBytes: 123456, durationSec: 0.5 });
    expect(await p).toMatchObject({ status: "created", entry: { width: 720, height: 1280, sizeBytes: 123456 } });
  });

  it("PS-13 登録失敗は出力を削除し E_REGISTER を返す", async () => {
    const variants: [string, () => unknown][] = [
      ["reject", () => vi.fn(async () => { throw new Error("storage full"); })],
      ["同期 throw", () => vi.fn(() => { throw new Error("storage full"); })],
    ];
    for (const [label, make] of variants) {
      const h = createHarness({ auto: true, override: (deps) => void (deps.registerEntry = make()) });
      const old = seedEntry(h, A, cfg({ maxResolution: 480 }));
      const listener = vi.fn();
      h.service.subscribe(listener);
      const outcome = await h.service.ensureProxy(A, cfg());
      const name = refName(A, 720, "balanced");
      expect(outcome, label).toMatchObject({ sourceUri: A, status: "failed", code: "E_REGISTER" });
      expect(h.fs.files.has(name), `${label}: 出力は削除される`).toBe(false);
      expect(listener, `${label}: registered は通知されない`).not.toHaveBeenCalled();
      // 登録に失敗したので旧エントリのファイルは(まだ有効なので)消さない
      expect(h.fs.files.has(nameOfUri(old.proxyUri)), `${label}: 旧ファイル`).toBe(true);
    }
  });

  it("PS-14 進捗は自ジョブの jobId だけを 0..1・単調非減少で通知し、終了後に購読解除する", async () => {
    const h = createHarness();
    const seen: number[] = [];
    const p = h.service.ensureProxy(A, cfg(), { onProgress: (fraction) => void seen.push(fraction) });
    await until(() => h.native.jobs.length === 1, "job");
    const own = firstJob(h).args.jobId;
    expect(h.native.listenerCount()).toBeGreaterThan(0);
    h.native.emit(own, 0.2);
    h.native.emit("proxy-other", 0.9); // 他ジョブ(他の export など)の進捗は無視
    h.native.emit("export-1", 0.95);
    h.native.emit(own, 0.1); // 後退は通知しない
    h.native.emit(own, NaN); // 不正値は無視
    h.native.emit(own, 0.5);
    h.native.emit(own, 1.7); // 範囲外は 1 に丸めるか無視する
    h.native.emit(own, -3);
    await flush();
    firstJob(h).succeed();
    await p;
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen).toContain(0.2);
    expect(seen).toContain(0.5);
    expect(seen).not.toContain(0.9);
    expect(seen).not.toContain(0.95);
    for (const value of seen) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    for (let i = 1; i < seen.length; i += 1) expect(seen[i], `seen[${i}]`).toBeGreaterThanOrEqual(seen[i - 1]);
    expect(h.native.listenerCount()).toBe(0);
    // 終了後の進捗は届かない
    const before = seen.length;
    h.native.emit(own, 1);
    expect(seen.length).toBe(before);
    // 失敗で終わっても購読解除される
    const h2 = createHarness();
    const p2 = h2.service.ensureProxy(A, cfg(), { onProgress: () => {} });
    await until(() => h2.native.jobs.length === 1, "job2");
    h2.native.jobs[0].fail("E_ENCODER");
    await p2;
    expect(h2.native.listenerCount()).toBe(0);
  });

  it("PS-15 E_CANCELLED は cancelled で登録しない", async () => {
    const h = createHarness();
    const p = h.service.ensureProxy(A, cfg());
    await until(() => h.native.jobs.length === 1, "job");
    firstJob(h).fail("E_CANCELLED", [partialOf(refName(A, 720, "balanced"))]);
    expect(await p).toMatchObject({ sourceUri: A, status: "cancelled" });
    expect(h.deps.registerEntry).not.toHaveBeenCalled();
    expect(h.native.listenerCount()).toBe(0);
    // cancelled は失敗メモに残らない: 再度呼べばネイティブが呼ばれる
    h.native.stats.auto = true;
    const again = await h.service.ensureProxy(A, cfg());
    expect(again).toMatchObject({ status: "created" });
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(2);
  });

  it("PS-16 キャンセル要求後に resolve した出力は登録して created を返す", async () => {
    const h = createHarness();
    const p = h.service.ensureProxy(A, cfg());
    await until(() => h.native.jobs.length === 1, "job");
    const jobId = firstJob(h).args.jobId;
    const cancelAll = h.service.cancelAll();
    await until(() => h.native.module.cancel.mock.calls.length === 1, "native.cancel");
    expect(h.native.module.cancel).toHaveBeenCalledWith(jobId);
    firstJob(h).succeed(); // ネイティブ側は公開直前だった
    expect(await p).toMatchObject({ sourceUri: A, status: "created", entry: { proxyUri: CACHE + refName(A, 720, "balanced") } });
    await cancelAll;
    expect(h.deps.registerEntry).toHaveBeenCalledTimes(1);
    expect(h.fs.files.has(refName(A, 720, "balanced"))).toBe(true);
    expect(h.state.entries[A]).toBeDefined();
  });

  it("PS-17 E_INTERRUPTED と E_BUSY は interrupted で失敗メモに残らない", async () => {
    for (const code of ["E_INTERRUPTED", "E_BUSY"]) {
      const h = createHarness();
      const p = h.service.ensureProxy(A, cfg());
      await until(() => h.native.jobs.length === 1, code);
      firstJob(h).fail(code);
      expect(await p, code).toMatchObject({ sourceUri: A, status: "interrupted" });
      expect(h.deps.registerEntry, code).not.toHaveBeenCalled();
      // 失敗メモに残らない: 再試行(retryFailed なし)でもネイティブが呼ばれ、成功すれば created
      h.native.stats.auto = true;
      const retry = await h.service.ensureProxy(A, cfg());
      expect(retry, code).toMatchObject({ status: "created" });
      expect(h.native.module.transcodeProxy, code).toHaveBeenCalledTimes(2);
    }
  });

  it("PS-18 非一時的な失敗は自動再試行されず、retryFailed で再試行される", async () => {
    const h = createHarness();
    const p = h.service.ensureProxy(A, cfg());
    await until(() => h.native.jobs.length === 1, "job");
    firstJob(h).fail("E_ENCODER");
    expect(await p).toMatchObject({ status: "failed", code: "E_ENCODER" });
    // 同一セッション・同じ (sourceUri, 設定) はネイティブを呼ばず、同じ失敗を返す
    for (let i = 0; i < 2; i += 1) {
      expect(await h.service.ensureProxy(A, cfg())).toMatchObject({ sourceUri: A, status: "failed", code: "E_ENCODER" });
    }
    expect(await h.service.ensureProxy(A, cfg(), { retryFailed: false })).toMatchObject({ status: "failed", code: "E_ENCODER" });
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    // 設定が違えば別の (sourceUri, 設定): 試行される
    const other = h.service.ensureProxy(A, cfg({ maxResolution: 480 }));
    await until(() => h.native.jobs.length === 2, "other config");
    h.native.jobs[1].succeed();
    expect(await other).toMatchObject({ status: "created" });
    // 別素材も試行される
    const different = h.service.ensureProxy(B, cfg());
    await until(() => h.native.jobs.length === 3, "other source");
    h.native.jobs[2].succeed();
    expect(await different).toMatchObject({ status: "created" });
    // retryFailed: true で再試行される
    const retry = h.service.ensureProxy(A, cfg(), { retryFailed: true });
    await until(() => h.native.jobs.length === 4, "retry");
    expect(h.native.jobs[3].args.sourceUri).toBe(A);
    expect(h.native.jobs[3].args.maxResolution).toBe(720);
    h.native.jobs[3].succeed();
    expect(await retry).toMatchObject({ status: "created" });
    // 成功したので以後は再利用
    expect(await h.service.ensureProxy(A, cfg())).toMatchObject({ status: "reused" });
  });

  it("PS-19 https・blob・ph のソースは skipped でネイティブを呼ばない", async () => {
    const h = createHarness({ auto: true });
    for (const source of ["https://x/a.mp4", "http://x/a.mp4", "blob:x", "ph://A/L0/001", "/m/a.mp4", "file:///m/../a.mp4", "FILE:///m/a.mp4", ""]) {
      const outcome = await h.service.ensureProxy(source, cfg());
      expect(outcome, JSON.stringify(source)).toMatchObject({ sourceUri: source, status: "skipped", reason: "source-uri" });
    }
    expect(h.native.module.transcodeProxy).not.toHaveBeenCalled();
    expect(h.deps.registerEntry).not.toHaveBeenCalled();
    expect(h.fs.removed).toEqual([]);
    // file:/// と content:// は変換対象
    expect(await h.service.ensureProxy("content://media/external/video/media/12", cfg())).toMatchObject({ status: "created" });
    expect(await h.service.ensureProxy(A, cfg())).toMatchObject({ status: "created" });
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(2);
  });

  it("PS-20 依存が throw しても ensureProxy は reject しない", async () => {
    const statuses = ["created", "reused", "unsupported", "cancelled", "interrupted", "skipped", "failed"];
    const thrower = (message: string) => vi.fn(() => { throw new Error(message); });
    const rejecter = (message: string) => vi.fn(async () => { throw new Error(message); });
    const scenarios: [string, HarnessOptions, boolean?][] = [
      ["loadState が reject", { auto: true, override: (d) => void (d.loadState = rejecter("load")) }],
      ["loadState が同期 throw", { auto: true, override: (d) => void (d.loadState = thrower("load")) }],
      ["fileExists が throw(エントリあり)", { auto: true, override: (d) => void (d.fileExists = thrower("exists")) }, true],
      ["fileExists が throw(エントリなし)", { auto: true, override: (d) => void (d.fileExists = thrower("exists")) }],
      ["registerEntry が throw", { auto: true, override: (d) => void (d.registerEntry = thrower("register")) }],
      ["newJobId が throw", { auto: true, override: (d) => void (d.newJobId = thrower("jobid")) }],
      ["now が throw", { auto: true, override: (d) => void (d.now = thrower("now")) }],
      ["cache.list が reject", { auto: true, override: (d) => void (d.cache = { rootUri: CACHE, list: rejecter("list"), remove: rejecter("remove") }) }],
      ["cache.remove が reject", { auto: true, override: (d) => void (d.cache = { rootUri: CACHE, list: async () => [{ name: refName(A, 720, "balanced"), sizeBytes: 1 }], remove: rejecter("remove") }) }],
      ["addListener が throw", { auto: true, patchNative: (m) => void (m.addListener = thrower("listen")) }],
      ["transcodeProxy が同期 throw", { patchNative: (m) => void (m.transcodeProxy = thrower("native")) }],
      ["transcodeProxy が reject", { patchNative: (m) => void (m.transcodeProxy = rejecter("native")) }],
    ];
    for (const [label, options, seeded] of scenarios) {
      const h = createHarness(options);
      if (seeded) seedEntry(h, A, cfg({ maxResolution: 480 }));
      const outcome = await h.service.ensureProxy(A, cfg());
      expect(outcome, label).toBeDefined();
      expect(outcome.sourceUri, label).toBe(A);
      expect(statuses, label).toContain(outcome.status);
    }
    // ネイティブの同期 throw / 任意の reject は failed(E_UNKNOWN)
    for (const make of [thrower("native"), rejecter("native")]) {
      const h = createHarness({ patchNative: (m) => void (m.transcodeProxy = make) });
      expect(await h.service.ensureProxy(A, cfg())).toMatchObject({ status: "failed", code: "E_UNKNOWN" });
      expect(h.deps.registerEntry).not.toHaveBeenCalled();
    }
    // 登録の throw は E_REGISTER
    const h = createHarness({ auto: true, override: (d) => void (d.registerEntry = thrower("register")) });
    expect(await h.service.ensureProxy(A, cfg())).toMatchObject({ status: "failed", code: "E_REGISTER" });
  });

  it("PS-21 registered の通知は登録後かつ旧ファイル削除より前である", async () => {
    const h = createHarness({ auto: true });
    const old = seedEntry(h, A, cfg({ maxResolution: 480 }));
    const oldName = nameOfUri(old.proxyUri);
    const listener = vi.fn((event: { type: string; entry: ProxyEntry }) => {
      h.events.push(`listener:${event.type}:${event.entry.sourceUri}`);
      // 通知の時点で、新しい登録は完了し、旧ファイルはまだ存在する
      expect(h.state.entries[A].proxyUri).toBe(CACHE + refName(A, 720, "balanced"));
      expect(h.fs.files.has(oldName)).toBe(true);
    });
    const unsubscribe = h.service.subscribe(listener);
    await h.service.ensureProxy(A, cfg());
    const iRegister = h.events.indexOf(`register:${A}`);
    const iNotify = h.events.indexOf(`listener:registered:${A}`);
    const iRemove = h.events.indexOf(`remove:${oldName}`);
    expect(iRegister).toBeGreaterThan(-1);
    expect(iNotify).toBeGreaterThan(iRegister);
    expect(iRemove).toBeGreaterThan(iNotify);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toMatchObject({ type: "registered", entry: { sourceUri: A } });
    // 購読解除後は通知されない
    unsubscribe();
    await h.service.ensureProxy(B, cfg());
    expect(listener).toHaveBeenCalledTimes(1);
    expect(h.state.entries[B]).toBeDefined();
  });
});

// ---------------------------------------------------------------------------------------------
// 一括生成
// ---------------------------------------------------------------------------------------------

describe("proxy-transcode-service: generateMissing(PB)", () => {
  it("PB-01 重複を除いた入力順に 1 件ずつ処理する", async () => {
    const h = createHarness({ auto: true });
    const batch = h.service.generateMissing([A, B, A, C, B], cfg());
    const result = await batch.done;
    expect(h.native.stats.started).toEqual([A, B, C]);
    expect(h.native.stats.maxActive).toBe(1);
    expect(result).toMatchObject({ outcome: "completed", created: 3, reused: 0, skipped: 0, failed: 0 });
    expect(result.outcomes.map((o) => o.sourceUri)).toEqual([A, B, C]);
    expect(result.outcomes.every((o) => o.status === "created")).toBe(true);
  });

  it("PB-02 一致済みは reused に数え、未作成分だけトランスコードする", async () => {
    const h = createHarness({ auto: true });
    seedEntry(h, A, cfg());
    const result = await h.service.generateMissing([A, B, C], cfg()).done;
    expect(h.native.stats.started).toEqual([B, C]);
    expect(result).toMatchObject({ outcome: "completed", created: 2, reused: 1, skipped: 0, failed: 0 });
    expect(result.outcomes.map((o) => o.status)).toEqual(["reused", "created", "created"]);
    // 変換不可スキームは skipped に数える
    const h2 = createHarness({ auto: true });
    const r2 = await h2.service.generateMissing([A, "https://x/a.mp4", "blob:x"], cfg()).done;
    expect(r2).toMatchObject({ outcome: "completed", created: 1, skipped: 2, failed: 0 });
    expect(h2.native.stats.started).toEqual([A]);
  });

  it("PB-03 onProgress の overallFraction は単調非減少で、完了時に 1 になる", async () => {
    const h = createHarness();
    const progress: { total: number; completed: number; failed: number; currentSourceUri: string | null; currentFraction: number; overallFraction: number }[] = [];
    const batch = h.service.generateMissing([A, B, C], cfg(), { onProgress: (p) => void progress.push({ ...p }) });
    for (let i = 0; i < 3; i += 1) {
      await until(() => h.native.jobs.length === i + 1, `job ${i}`);
      h.native.emit(h.native.jobs[i].args.jobId, 0.5);
      await flush();
      h.native.jobs[i].succeed();
    }
    const result = await batch.done;
    expect(result.outcome).toBe("completed");
    expect(progress.length).toBeGreaterThanOrEqual(4);
    for (let i = 0; i < progress.length; i += 1) {
      const p = progress[i];
      expect(p.total, `#${i} total`).toBe(3);
      expect(p.overallFraction, `#${i} 範囲`).toBeGreaterThanOrEqual(0);
      expect(p.overallFraction, `#${i} 範囲`).toBeLessThanOrEqual(1);
      expect(p.currentFraction, `#${i} 範囲`).toBeGreaterThanOrEqual(0);
      expect(p.currentFraction, `#${i} 範囲`).toBeLessThanOrEqual(1);
      if (i > 0) {
        expect(p.overallFraction, `#${i} 単調`).toBeGreaterThanOrEqual(progress[i - 1].overallFraction);
        expect(p.completed, `#${i} completed 単調`).toBeGreaterThanOrEqual(progress[i - 1].completed);
      }
    }
    // overallFraction = (completed + currentFraction) / total
    const mid = progress.find((p) => p.completed === 1 && p.currentFraction === 0.5);
    expect(mid).toBeDefined();
    expect(mid!.overallFraction).toBeCloseTo(1.5 / 3, 6);
    expect(mid!.currentSourceUri).toBe(B);
    const first = progress.find((p) => p.completed === 0 && p.currentFraction === 0.5);
    expect(first?.currentSourceUri).toBe(A);
    expect(first?.overallFraction).toBeCloseTo(0.5 / 3, 6);
    const last = progress[progress.length - 1];
    expect(last.overallFraction).toBe(1);
    expect(last.completed).toBe(3);
  });

  it("PB-04 空リストは即 completed になる", async () => {
    const h = createHarness({ auto: true });
    const progress: number[] = [];
    const batch = h.service.generateMissing([], cfg(), { onProgress: (p) => void progress.push(p.overallFraction) });
    const result = await batch.done;
    expect(result).toMatchObject({ outcome: "completed", created: 0, reused: 0, skipped: 0, failed: 0, outcomes: [] });
    for (const value of progress) expect(value).toBe(1); // total=0 のとき overallFraction は 1
    expect(h.native.module.transcodeProxy).not.toHaveBeenCalled();
    expect(() => batch.cancel()).not.toThrow();
  });

  it("PB-05 cancel は進行中ジョブに native.cancel を送り、残りを開始せず cancelled になる", async () => {
    const h = createHarness();
    const batch = h.service.generateMissing([A, B, C], cfg());
    await until(() => h.native.jobs.length === 1, "A started");
    const jobId = firstJob(h).args.jobId;
    batch.cancel();
    await until(() => h.native.module.cancel.mock.calls.length >= 1, "native.cancel");
    expect(h.native.module.cancel).toHaveBeenCalledWith(jobId);
    firstJob(h).fail("E_CANCELLED");
    const result = await batch.done;
    expect(result.outcome).toBe("cancelled");
    expect(result).toMatchObject({ created: 0, failed: 0 });
    await flush();
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(1); // B, C は開始されない
    expect(h.deps.registerEntry).not.toHaveBeenCalled();

    // キャンセル要求後に resolve した出力は登録されて created に数えられるが、残りは開始しない
    const h2 = createHarness();
    const batch2 = h2.service.generateMissing([A, B], cfg());
    await until(() => h2.native.jobs.length === 1, "A2 started");
    batch2.cancel();
    await until(() => h2.native.module.cancel.mock.calls.length >= 1, "native.cancel 2");
    h2.native.jobs[0].succeed();
    const result2 = await batch2.done;
    expect(result2.outcome).toBe("cancelled");
    expect(result2.created).toBe(1);
    await flush();
    expect(h2.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
    expect(h2.state.entries[A]).toBeDefined();

    // 開始直後の cancel: 残りは開始されず cancelled になる(先頭の 1 件は準備中の可能性があるため許容する)
    const h3 = createHarness({ auto: true });
    const batch3 = h3.service.generateMissing([A, B, C], cfg());
    batch3.cancel();
    const result3 = await batch3.done;
    expect(result3.outcome).toBe("cancelled");
    expect(h3.native.stats.started).not.toContain(B);
    expect(h3.native.stats.started).not.toContain(C);
    expect(result3.created).toBeLessThanOrEqual(1);
  });

  it("PB-06 cancel は冪等で、完了後は何もしない", async () => {
    const h = createHarness();
    const batch = h.service.generateMissing([A, B], cfg());
    await until(() => h.native.jobs.length === 1, "A started");
    expect(() => {
      batch.cancel();
      batch.cancel();
      batch.cancel();
    }).not.toThrow();
    await until(() => h.native.module.cancel.mock.calls.length >= 1, "native.cancel");
    for (const call of h.native.module.cancel.mock.calls) expect(call).toEqual([firstJob(h).args.jobId]);
    firstJob(h).fail("E_CANCELLED");
    const result = await batch.done;
    expect(result.outcome).toBe("cancelled");
    // 完了後の cancel は何もしない
    const cancelCalls = h.native.module.cancel.mock.calls.length;
    expect(() => batch.cancel()).not.toThrow();
    await flush();
    expect(h.native.module.cancel.mock.calls.length).toBe(cancelCalls);
    expect(await batch.done).toBe(result);

    // 正常完了したバッチへの cancel は結果を変えず、ネイティブも呼ばない
    const h2 = createHarness({ auto: true });
    const batch2 = h2.service.generateMissing([A], cfg());
    const done2 = await batch2.done;
    expect(done2.outcome).toBe("completed");
    batch2.cancel();
    batch2.cancel();
    await flush();
    expect(h2.native.module.cancel).not.toHaveBeenCalled();
    expect((await batch2.done).outcome).toBe("completed");
    expect(h2.native.module.transcodeProxy).toHaveBeenCalledTimes(1);
  });

  it("PB-07 E_ENCODER の 1 件では止まらず次へ進む", async () => {
    const h = createHarness();
    const batch = h.service.generateMissing([A, B, C], cfg());
    await until(() => h.native.jobs.length === 1, "A");
    h.native.jobs[0].succeed();
    await until(() => h.native.jobs.length === 2, "B");
    h.native.jobs[1].fail("E_ENCODER");
    await until(() => h.native.jobs.length === 3, "C は B の失敗後に開始される");
    h.native.jobs[2].succeed();
    const result = await batch.done;
    expect(result).toMatchObject({ outcome: "completed", created: 2, reused: 0, skipped: 0, failed: 1 });
    expect(result.outcomes.map((o) => o.status)).toEqual(["created", "failed", "created"]);
    expect(result.outcomes[1]).toMatchObject({ sourceUri: B, status: "failed", code: "E_ENCODER" });
    expect(h.state.entries[A]).toBeDefined();
    expect(h.state.entries[B]).toBeUndefined();
    expect(h.state.entries[C]).toBeDefined();
  });

  it("PB-08 E_OUTPUT_UNWRITABLE で残りを中止し output-unwritable になる", async () => {
    const h = createHarness();
    const batch = h.service.generateMissing([A, B, C], cfg());
    await until(() => h.native.jobs.length === 1, "A");
    h.native.jobs[0].succeed();
    await until(() => h.native.jobs.length === 2, "B");
    h.native.jobs[1].fail("E_OUTPUT_UNWRITABLE");
    const result = await batch.done;
    expect(result.outcome).toBe("output-unwritable");
    expect(result.created).toBe(1);
    await flush();
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(2); // C は開始されない
    expect(result.outcomes.map((o) => o.sourceUri)).toEqual([A, B]);
  });

  it("PB-09 E_INTERRUPTED で残りを中止し interrupted になる", async () => {
    for (const code of ["E_INTERRUPTED", "E_BUSY"]) {
      const h = createHarness();
      const batch = h.service.generateMissing([A, B, C], cfg());
      await until(() => h.native.jobs.length === 1, `${code} A`);
      h.native.jobs[0].succeed();
      await until(() => h.native.jobs.length === 2, `${code} B`);
      h.native.jobs[1].fail(code);
      const result = await batch.done;
      expect(result.outcome, code).toBe("interrupted");
      expect(result.created, code).toBe(1);
      expect(result.failed, code).toBe(0); // 失敗には数えない
      await flush();
      expect(h.native.module.transcodeProxy, code).toHaveBeenCalledTimes(2);
    }
  });

  it("PB-10 非対応環境は unsupported で即終了する", async () => {
    for (const options of [{ platform: "web" }, { native: null }, { patchNative: (m: Record<string, unknown>) => void (m.proxyVersion = 2) }] as HarnessOptions[]) {
      const h = createHarness({ auto: true, ...options });
      const batch = h.service.generateMissing([A, B], cfg());
      const result = await batch.done;
      expect(result.outcome).toBe("unsupported");
      expect(result).toMatchObject({ created: 0, failed: 0 });
      expect(h.native.module.transcodeProxy).not.toHaveBeenCalled();
      expect(h.deps.loadState).not.toHaveBeenCalled();
      expect(h.deps.registerEntry).not.toHaveBeenCalled();
      expect(() => batch.cancel()).not.toThrow();
    }
  });

  it("PB-11 done は reject しない", async () => {
    const outcomes = ["completed", "cancelled", "interrupted", "output-unwritable", "unsupported"];
    const boom = (message: string) => vi.fn(async () => { throw new Error(message); });
    const scenarios: [string, HarnessOptions][] = [
      ["loadState が reject", { auto: true, override: (d) => void (d.loadState = boom("load")) }],
      ["registerEntry が reject", { auto: true, override: (d) => void (d.registerEntry = boom("register")) }],
      ["fileExists が throw", { auto: true, override: (d) => void (d.fileExists = vi.fn(() => { throw new Error("exists"); })) }],
      ["transcodeProxy が同期 throw", { patchNative: (m) => void (m.transcodeProxy = vi.fn(() => { throw new Error("native"); })) }],
      ["native.cancel が reject", { patchNative: (m) => void (m.cancel = boom("cancel")) }],
      ["onProgress が throw", { auto: true }],
    ];
    for (const [label, options] of scenarios) {
      const h = createHarness(options);
      const onProgress = label === "onProgress が throw" ? () => { throw new Error("listener"); } : undefined;
      const batch = h.service.generateMissing([A, B], cfg(), onProgress ? { onProgress } : undefined);
      if (label === "native.cancel が reject") {
        await until(() => h.native.jobs.length === 1, label);
        expect(() => batch.cancel()).not.toThrow();
        await flush();
        h.native.jobs[0].fail("E_CANCELLED");
      }
      const result = await batch.done;
      expect(result, label).toBeDefined();
      expect(outcomes, label).toContain(result.outcome);
      expect(Array.isArray(result.outcomes), label).toBe(true);
    }
  });

  it("PB-12 各件の直前に loadState を読み直す", async () => {
    const h = createHarness();
    const batch = h.service.generateMissing([A, B], cfg());
    await until(() => h.native.jobs.length === 1, "A started");
    const loadsBefore = h.deps.loadState.mock.calls.length;
    // A の実行中に B のプロキシが別経路で登録された(最初に読んだ状態は古い)
    seedEntry(h, B, cfg());
    firstJob(h).succeed();
    const result = await batch.done;
    expect(h.native.stats.started).toEqual([A]); // B は再利用され、トランスコードされない
    expect(result).toMatchObject({ outcome: "completed", created: 1, reused: 1, failed: 0 });
    expect(result.outcomes.map((o) => o.status)).toEqual(["created", "reused"]);
    expect(h.deps.loadState.mock.calls.length).toBeGreaterThan(loadsBefore); // B の直前にも読んでいる
    // 件数分以上読んでいる
    const h2 = createHarness({ auto: true });
    await h2.service.generateMissing([A, B, C], cfg()).done;
    expect(h2.deps.loadState.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("PB-13 2 つのバッチが同じソースを含んでもネイティブ呼び出しは重複しない", async () => {
    const h = createHarness({ auto: true });
    const first = h.service.generateMissing([A, B], cfg());
    const second = h.service.generateMissing([B, C], cfg());
    const [r1, r2] = await Promise.all([first.done, second.done]);
    expect([...h.native.stats.started].sort()).toEqual([A, B, C]);
    expect(h.native.module.transcodeProxy).toHaveBeenCalledTimes(3);
    expect(h.native.stats.maxActive).toBe(1);
    expect(r1.outcome).toBe("completed");
    expect(r2.outcome).toBe("completed");
    expect(r1.created + r1.reused).toBe(2);
    expect(r2.created + r2.reused).toBe(2);
    expect(r1.failed + r2.failed).toBe(0);
    expect(Object.keys(h.state.entries).sort()).toEqual([A, B, C]);
    expect(h.deps.registerEntry).toHaveBeenCalledTimes(3);
  });

  it("PB-14 cancelAll はネイティブ Promise が全て settle してから resolve する", async () => {
    const h = createHarness();
    const batch = h.service.generateMissing([A, B], cfg());
    await until(() => h.native.jobs.length === 1, "A started");
    let resolved = false;
    const all = h.service.cancelAll().then(() => {
      resolved = true;
    });
    await until(() => h.native.module.cancel.mock.calls.length >= 1, "native.cancel");
    expect(h.native.module.cancel).toHaveBeenCalledWith(firstJob(h).args.jobId);
    await flush();
    expect(resolved).toBe(false); // native.cancel が返っても、ジョブの Promise が settle するまで待つ
    firstJob(h).fail("E_CANCELLED");
    await all;
    expect(resolved).toBe(true);
    expect(firstJob(h).settled).toBe(true);
    expect((await batch.done).outcome).toMatch(/^(cancelled|interrupted)$/);

    // ジョブがなければ即 resolve する
    const idle = createHarness();
    await expect(idle.service.cancelAll()).resolves.toBeUndefined();
    expect(idle.native.module.cancel).not.toHaveBeenCalled();
  });
});
