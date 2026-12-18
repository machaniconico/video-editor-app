/**
 * プロキシ自動トランスコード(proxy-transcode v1) R3 S7 独立受け入れテスト: 書き出し優先と不変条件。
 * SPEC /tmp/px-spec.md §3.3・§3.4・§5 のみから作成(実装は見ていない)。凍結対象: SPEC 改訂以外で編集しない。
 *
 *  - guardExportWithProxyPause(service, run, cancel, makeCancelled, timeoutMs = 5000): { run, cancel }
 *  - 書き出し(buildRenderPlan)は元素材の URI だけを使い、プロキシ URI を一切含まない
 *  - ソースの静的な不変条件(import 禁止)
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import type { CacheFsAdapter } from "../lib/media-cache";
import type { ProxyConfig, ProxyEntry, ProxyState } from "../lib/proxy-media";
import { resolvePlaybackUri } from "../lib/proxy-media";
import { createProxyTranscodeService, guardExportWithProxyPause, proxyOutputName } from "../lib/proxy-transcode-service";
import { buildRenderPlan } from "../lib/render-plan";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const ROOT = join(__dirname, "..");
const CACHE = "file:///cache/";
const NOW = "2026-12-18T00:00:00.000Z";
const SOURCE_A = "file:///media/a.mp4";
const SOURCE_B = "file:///media/b.mp4";
const cfg = (over: Partial<ProxyConfig> = {}): ProxyConfig => ({ enabled: true, maxResolution: 720, quality: "balanced", ...over });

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

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------------------------
// 実サービス + 手動制御のネイティブ(PX-01..03)
// ---------------------------------------------------------------------------------------------

interface ManualJob {
  sourceUri: string;
  outputUri: string;
  jobId: string;
  settled: boolean;
  succeed(): void;
  fail(code: string): void;
}

function createRealService(events: string[] = []) {
  const files = new Map<string, number>();
  const jobs: ManualJob[] = [];
  const state: ProxyState = { config: cfg(), entries: {} };
  const nameOf = (uri: string) => decodeURIComponent(uri.slice(uri.lastIndexOf("/") + 1));
  const cache: CacheFsAdapter = {
    rootUri: CACHE,
    list: async () => [...files].map(([name, sizeBytes]) => ({ name, sizeBytes })),
    remove: async (uri) => {
      files.delete(decodeURIComponent(uri.slice(CACHE.length)));
    },
  };
  const native = {
    proxyVersion: 1,
    transcodeProxy: vi.fn((sourceUri: string, outputUri: string, _max: number, _quality: string, jobId: string) => {
      events.push(`transcode:start:${sourceUri}`);
      return new Promise((resolve, reject) => {
        const job: ManualJob = {
          sourceUri,
          outputUri,
          jobId,
          settled: false,
          succeed() {
            if (job.settled) return;
            job.settled = true;
            files.set(nameOf(outputUri), 4096);
            events.push(`transcode:ok:${sourceUri}`);
            resolve({ uri: outputUri, width: 1280, height: 720, sizeBytes: 4096, durationSec: 5 });
          },
          fail(code: string) {
            if (job.settled) return;
            job.settled = true;
            events.push(`transcode:fail:${sourceUri}:${code}`);
            reject(Object.assign(new Error(code), { code }));
          },
        };
        jobs.push(job);
      });
    }),
    cancel: vi.fn(async (jobId: string) => {
      events.push(`native:cancel:${jobId}`);
    }),
    addListener: vi.fn(() => ({ remove: () => {} })),
  };
  let counter = 0;
  const service = createProxyTranscodeService({
    native,
    platform: "ios",
    cacheRootUri: CACHE,
    cache,
    fileExists: (uri: string) => uri.startsWith(CACHE) && files.has(nameOf(uri)),
    loadState: async () => ({ config: state.config, entries: { ...state.entries } }),
    registerEntry: async (entry: ProxyEntry) => {
      state.entries = { ...state.entries, [entry.sourceUri]: entry };
    },
    newJobId: () => `proxy-${(counter += 1)}`,
    now: () => NOW,
  } as unknown as Parameters<typeof createProxyTranscodeService>[0]);
  return { service, native, jobs, files, state };
}

function cancelledError() {
  return Object.assign(new Error("cancelled"), { code: "E_CANCELLED" });
}

// ---------------------------------------------------------------------------------------------
// 擬似サービス(PX-04 / PX-05: cancelAll の完了を test が制御する)
// ---------------------------------------------------------------------------------------------

function createFakeService() {
  const log: string[] = [];
  let finishCancelAll: () => void = () => {};
  const resume = vi.fn(() => void log.push("resume"));
  const service = {
    pause: vi.fn(() => {
      log.push("pause");
      return resume;
    }),
    cancelAll: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          log.push("cancelAll");
          finishCancelAll = () => {
            log.push("cancelAll:settled");
            resolve();
          };
        }),
    ),
  };
  return { service, resume, log, settleCancelAll: () => finishCancelAll() };
}

describe("proxy-export-invariant: guardExportWithProxyPause", () => {
  it("PX-01 guard は進行中プロキシをキャンセルし、settle 後に run を呼ぶ", async () => {
    const events: string[] = [];
    const h = createRealService(events);
    const proxy = h.service.ensureProxy(SOURCE_A, cfg());
    await until(() => h.jobs.length === 1, "proxy job");
    const run = vi.fn(async (a: string, b: number) => {
      events.push("run");
      return `${a}:${b}`;
    });
    const cancel = vi.fn(() => false);
    const guard = guardExportWithProxyPause(h.service, run, cancel, cancelledError);
    const exported = guard.run("plan", 7);
    await until(() => h.native.cancel.mock.calls.length === 1, "native.cancel");
    expect(h.native.cancel).toHaveBeenCalledWith(h.jobs[0].jobId);
    await flush();
    expect(run).not.toHaveBeenCalled(); // プロキシのネイティブ Promise が settle するまで run しない
    h.jobs[0].fail("E_CANCELLED");
    expect(await exported).toBe("plan:7"); // 引数と戻り値はそのまま通す
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("plan", 7);
    expect(events.indexOf("transcode:fail:file:///media/a.mp4:E_CANCELLED")).toBeGreaterThan(-1);
    expect(events.indexOf("run")).toBeGreaterThan(events.indexOf("transcode:fail:file:///media/a.mp4:E_CANCELLED"));
    expect(events.indexOf("run")).toBeGreaterThan(events.indexOf(`native:cancel:${h.jobs[0].jobId}`));
    expect(await proxy).toMatchObject({ status: "cancelled" });

    // 擬似サービスでの呼び出し順: pause → cancelAll → run
    const fake = createFakeService();
    const run2 = vi.fn(async () => {
      fake.log.push("run");
      return "done";
    });
    const guard2 = guardExportWithProxyPause(fake.service as never, run2, vi.fn(), cancelledError);
    const p2 = guard2.run();
    await until(() => fake.service.cancelAll.mock.calls.length === 1, "cancelAll");
    expect(fake.log).toEqual(["pause", "cancelAll"]);
    expect(run2).not.toHaveBeenCalled();
    fake.settleCancelAll();
    expect(await p2).toBe("done");
    expect(fake.log).toEqual(["pause", "cancelAll", "cancelAll:settled", "run", "resume"]);
  });

  it("PX-02 run 実行中は transcodeProxy が開始されず、settle 後に再開できる", async () => {
    const events: string[] = [];
    const h = createRealService(events);
    let finishRun: (value: string) => void = () => {};
    const run = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          events.push("run:start");
          finishRun = (value) => {
            events.push("run:end");
            resolve(value);
          };
        }),
    );
    const guard = guardExportWithProxyPause(h.service, run, vi.fn(() => false), cancelledError);
    const exported = guard.run();
    await until(() => run.mock.calls.length === 1, "run started");
    // 書き出し中に新しいプロキシ要求が来ても開始されない
    const queued = h.service.ensureProxy(SOURCE_B, cfg());
    const batch = h.service.generateMissing([SOURCE_A], cfg());
    await flush();
    expect(h.native.transcodeProxy).not.toHaveBeenCalled();
    finishRun("exported");
    expect(await exported).toBe("exported");
    // 書き出しが終わると再開できる(保留されていた要求が開始される)
    await until(() => h.jobs.length >= 1, "resumed");
    expect(events.indexOf("run:end")).toBeLessThan(events.indexOf(`transcode:start:${h.jobs[0].sourceUri}`));
    for (let i = 0; i < 2; i += 1) {
      await until(() => h.jobs.length > i, `job ${i}`);
      h.jobs[i].succeed();
    }
    expect(await queued).toMatchObject({ status: "created", sourceUri: SOURCE_B });
    expect((await batch.done).outcome).toBe("completed");
    expect(h.native.transcodeProxy.mock.calls.length).toBe(2);
  });

  it("PX-03 run が reject してもポーズは解除される", async () => {
    const h = createRealService();
    const failure = new Error("export failed");
    const guard = guardExportWithProxyPause(h.service, vi.fn(async () => { throw failure; }), vi.fn(() => false), cancelledError);
    await expect(guard.run()).rejects.toBe(failure);
    const next = h.service.ensureProxy(SOURCE_A, cfg());
    await until(() => h.jobs.length === 1, "ポーズ解除後に開始される");
    h.jobs[0].succeed();
    expect(await next).toMatchObject({ status: "created" });

    // 同期 throw の run でも解除される
    const h2 = createRealService();
    const guard2 = guardExportWithProxyPause(h2.service, (() => { throw failure; }) as () => Promise<void>, vi.fn(() => false), cancelledError);
    await expect(guard2.run()).rejects.toBe(failure);
    const next2 = h2.service.ensureProxy(SOURCE_A, cfg());
    await until(() => h2.jobs.length === 1, "同期 throw 後に開始される");
    h2.jobs[0].succeed();
    expect(await next2).toMatchObject({ status: "created" });

    // 擬似サービスで resume が 1 回だけ呼ばれる(成功・失敗とも)
    for (const outcome of ["ok", "fail"]) {
      const fake = createFakeService();
      const guard3 = guardExportWithProxyPause(
        fake.service as never,
        vi.fn(async () => {
          if (outcome === "fail") throw failure;
          return "ok";
        }),
        vi.fn(),
        cancelledError,
      );
      const p = guard3.run();
      await until(() => fake.service.cancelAll.mock.calls.length === 1, "cancelAll");
      fake.settleCancelAll();
      if (outcome === "fail") await expect(p).rejects.toBe(failure);
      else expect(await p).toBe("ok");
      expect(fake.resume).toHaveBeenCalledTimes(1);
    }
  });

  it("PX-04 準備待ち中の cancel は true を返し、run を呼ばず E_CANCELLED になる", async () => {
    const fake = createFakeService();
    const run = vi.fn(async () => "never");
    const originalCancel = vi.fn(() => false);
    const makeCancelled = vi.fn(cancelledError);
    const guard = guardExportWithProxyPause(fake.service as never, run, originalCancel, makeCancelled);
    const exported = guard.run();
    const settled = exported.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await until(() => fake.service.cancelAll.mock.calls.length === 1, "preparing (cancelAll pending)");
    expect(guard.cancel()).toBe(true);
    const result = await settled;
    expect(result.ok).toBe(false);
    expect((result as { error: { code?: string } }).error).toMatchObject({ code: "E_CANCELLED" });
    expect(run).not.toHaveBeenCalled();
    // 準備が後から終わっても run は呼ばれず、ポーズは解除される
    fake.settleCancelAll();
    await flush();
    expect(run).not.toHaveBeenCalled();
    expect(fake.resume).toHaveBeenCalledTimes(1);

    // 準備待ちでないときの cancel は元の cancel に委譲し、その戻り値を返す
    for (const value of [true, false]) {
      const delegate = vi.fn(() => value);
      const idle = guardExportWithProxyPause(createFakeService().service as never, vi.fn(async () => "x"), delegate, cancelledError);
      expect(idle.cancel()).toBe(value);
      expect(delegate).toHaveBeenCalledTimes(1);
    }
    // run 実行中(準備完了後)の cancel も元の cancel に委譲する
    const fake2 = createFakeService();
    let finish: () => void = () => {};
    const delegate2 = vi.fn(() => true);
    const guard2 = guardExportWithProxyPause(
      fake2.service as never,
      vi.fn(() => new Promise<string>((resolve) => void (finish = () => resolve("x")))),
      delegate2,
      cancelledError,
    );
    const running = guard2.run();
    await until(() => fake2.service.cancelAll.mock.calls.length === 1, "cancelAll 2");
    fake2.settleCancelAll();
    await flush();
    expect(guard2.cancel()).toBe(true);
    expect(delegate2).toHaveBeenCalledTimes(1);
    finish();
    expect(await running).toBe("x");
  });

  it("PX-05 プロキシが 5000ms で settle しなくても run を開始する", async () => {
    vi.useFakeTimers();
    const fake = createFakeService(); // cancelAll は決して settle しない
    const run = vi.fn(async () => "started");
    const guard = guardExportWithProxyPause(fake.service as never, run, vi.fn(() => false), cancelledError);
    const exported = guard.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.service.cancelAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await exported).toBe("started");
    expect(fake.resume).toHaveBeenCalledTimes(1);

    // timeoutMs を指定すればその時間で開始する
    const fake2 = createFakeService();
    const run2 = vi.fn(async () => "started2");
    const guard2 = guardExportWithProxyPause(fake2.service as never, run2, vi.fn(() => false), cancelledError, 100);
    const exported2 = guard2.run();
    await vi.advanceTimersByTimeAsync(99);
    expect(run2).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run2).toHaveBeenCalledTimes(1);
    expect(await exported2).toBe("started2");

    // 5000ms より前に settle すれば待たずに開始する
    const fake3 = createFakeService();
    const run3 = vi.fn(async () => "early");
    const guard3 = guardExportWithProxyPause(fake3.service as never, run3, vi.fn(() => false), cancelledError);
    const exported3 = guard3.run();
    await vi.advanceTimersByTimeAsync(10);
    expect(run3).not.toHaveBeenCalled();
    fake3.settleCancelAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(run3).toHaveBeenCalledTimes(1);
    expect(await exported3).toBe("early");
  });
});

// ---------------------------------------------------------------------------------------------
// 書き出しはプロキシを使わない
// ---------------------------------------------------------------------------------------------

function clip(id: string, sourceUri: string, timelineOffset = 0): TimelineClip {
  return { id, sourceUri, name: id, duration: 10, trimStart: 0, trimEnd: 10, timelineOffset, speed: 1, volume: 1 };
}
function track(type: TimelineTrack["type"], clips: TimelineClip[]): TimelineTrack {
  return { id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "#fff" };
}
function projectWith(tracks: TimelineTrack[]): VideoProject {
  return {
    id: "project",
    title: "PX fixture",
    videoUri: SOURCE_A,
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
    trimStart: 0,
    trimEnd: 10,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks,
  };
}

function collectStrings(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
  else if (value && typeof value === "object") for (const item of Object.values(value)) collectStrings(item, into);
  return into;
}

describe("proxy-export-invariant: 書き出し・保存の不変条件", () => {
  it("PX-06 プロキシ有効かつ登録済みでも buildRenderPlan の出力は元の sourceUri だけを含む", () => {
    const entries: Record<string, ProxyEntry> = {};
    for (const source of [SOURCE_A, SOURCE_B]) {
      entries[source] = {
        sourceUri: source,
        proxyUri: CACHE + proxyOutputName(source, 720, "balanced"),
        createdAt: NOW,
        width: 1280,
        height: 720,
        sizeBytes: 4096,
      };
    }
    const config = cfg();
    // 前提: プレビューでは置換が有効(プロキシが実際に登録・有効であること)
    expect(resolvePlaybackUri(SOURCE_A, config, entries)).toBe(entries[SOURCE_A].proxyUri);
    expect(resolvePlaybackUri(SOURCE_B, config, entries)).toBe(entries[SOURCE_B].proxyUri);

    const project = projectWith([track("video", [clip("a", SOURCE_A), clip("b", SOURCE_B, 10)]), track("audio", [clip("voice", SOURCE_B)])]);
    const before = JSON.stringify(project);
    const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
    const plan = buildRenderPlan(project, settings);
    expect(JSON.stringify(project)).toBe(before);

    const uris = collectStrings(plan).filter((text) => /^(file|content|blob|https?|ph):/i.test(text));
    expect(uris.length).toBeGreaterThan(0);
    for (const uri of uris) expect([SOURCE_A, SOURCE_B], uri).toContain(uri);
    const text = JSON.stringify(plan);
    expect(text).not.toContain("proxy_");
    expect(text).not.toContain(CACHE);
    expect(plan.videoLayers[0].segments.map((segment) => segment.uri)).toEqual([SOURCE_A, SOURCE_B]);
    // プロキシ設定を変えても出力は同一
    expect(JSON.stringify(buildRenderPlan(project, settings))).toBe(text);
  });

  it("PX-07 render-plan・export-*・app/export.tsx は resolvePlaybackUri を import しない", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(name)) files.push(full);
      }
    };
    walk(join(ROOT, "lib", "render-plan"));
    for (const name of readdirSync(join(ROOT, "lib"))) if (/^export-.*\.(ts|tsx)$/.test(name)) files.push(join(ROOT, "lib", name));
    files.push(join(ROOT, "app", "export.tsx"));
    const rels = files.map((file) => relative(ROOT, file));
    // 対象が空振りしていない
    expect(rels.filter((rel) => rel.startsWith("lib/render-plan/")).length).toBeGreaterThanOrEqual(10);
    expect(rels).toContain("lib/export-service.ts");
    expect(rels).toContain("lib/export-runner.ts");
    expect(rels).toContain("app/export.tsx");
    for (const file of files) {
      expect(existsSync(file), file).toBe(true);
      const code = stripComments(readFileSync(file, "utf8"));
      expect(/\bresolvePlaybackUri\b/.test(code), `${relative(ROOT, file)} が resolvePlaybackUri を参照している`).toBe(false);
    }
    // 再生 URI の置換を使うのはプレビュー面(app/editor.tsx)だけ
    const editor = stripComments(readFileSync(join(ROOT, "app", "editor.tsx"), "utf8"));
    expect(/\bresolvePlaybackUri\b/.test(editor)).toBe(true);
  });

  it("PX-08 proxy-transcode-service は editor-context の値・autosave・projectStore を import しない", () => {
    const file = join(ROOT, "lib", "proxy-transcode-service.ts");
    expect(existsSync(file), "lib/proxy-transcode-service.ts が存在する").toBe(true);
    const code = stripComments(readFileSync(file, "utf8"));
    const withoutTypeImports = code.replace(/\bimport\s+type\b[\s\S]*?\bfrom\s*["'][^"']+["']\s*;?/g, "");
    const specifiers = [
      ...[...withoutTypeImports.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1]),
      ...[...withoutTypeImports.matchAll(/\bimport\s*["']([^"']+)["']/g)].map((m) => m[1]),
      ...[...withoutTypeImports.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]),
      ...[...withoutTypeImports.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]),
    ];
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier, `${specifier} は禁止された依存`).not.toMatch(/editor-context|autosave|projectStore|project-store/i);
    }
    // react-native / expo-file-system / ネイティブモジュールは静的 import しない(動的 import は可)
    const staticSpecifiers = [
      ...[...withoutTypeImports.matchAll(/^\s*import\b[^;]*?\bfrom\s*["']([^"']+)["']/gm)].map((m) => m[1]),
      ...[...withoutTypeImports.matchAll(/^\s*import\s*["']([^"']+)["']/gm)].map((m) => m[1]),
      ...[...withoutTypeImports.matchAll(/^\s*export\b[^;]*?\bfrom\s*["']([^"']+)["']/gm)].map((m) => m[1]),
    ];
    for (const specifier of staticSpecifiers) {
      expect(specifier, `${specifier} は静的 import してはならない`).not.toMatch(/^react-native($|\/)|^expo-file-system|native-export|^expo$/);
    }
    // プロジェクトへの書き込み経路を持たない
    expect(code).not.toMatch(/\b(dispatch|saveProject|updateProject|autosave|projectStore)\s*\(/);
  });

  it("PX-09 深く凍結した projects を渡しても一括生成の前後で内容が変わらない", async () => {
    const deepFreeze = <T>(value: T): T => {
      if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value as object)) deepFreeze(child);
      }
      return value;
    };
    const projects = deepFreeze([
      projectWith([track("video", [clip("a", SOURCE_A), clip("b", SOURCE_B, 10)])]),
      { ...projectWith([track("video", [clip("c", "content://media/external/video/media/12")])]), id: "second", videoUri: SOURCE_B },
    ]);
    const frozenConfig = deepFreeze(cfg());
    const before = JSON.stringify(projects);
    const sources = [...new Set(projects.flatMap((project) => [project.videoUri, ...project.tracks.flatMap((t) => t.clips.map((c) => c.sourceUri))]))];
    expect(sources.length).toBeGreaterThanOrEqual(3);

    const h = createRealService();
    const batch = h.service.generateMissing(sources, frozenConfig);
    for (let i = 0; i < sources.length; i += 1) {
      await until(() => h.jobs.length === i + 1, `job ${i}`);
      h.jobs[i].succeed();
    }
    const result = await batch.done;
    expect(result.outcome).toBe("completed");
    expect(result.created).toBe(sources.length);
    expect(JSON.stringify(projects)).toBe(before);
    expect(Object.isFrozen(projects)).toBe(true);
    for (const project of projects) {
      expect(Object.isFrozen(project)).toBe(true);
      expect(Object.isFrozen(project.tracks)).toBe(true);
    }
    // 凍結した設定オブジェクトも変更されない
    expect(frozenConfig).toEqual(cfg());
  });
});

/** 行コメントとブロックコメントを除く(文字列中の // は簡易に保護する)。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}
