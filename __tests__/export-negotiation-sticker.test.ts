/**
 * overlay.sticker の交渉・UI ラベル・paused-frame (ST-N-01〜ST-N-05)。
 * 正本は SPEC `.omc/plans/render-plan-v2-overlay-sticker-spec.md` §7 と §12.2。
 *
 * SPEC から書いた凍結 RED スイート。編集せず SPEC 改訂へエスカレーション。
 * ST-N-01 / ST-N-02 は export-runner が汎用のまま成立することを確かめるガードで、実装前から通ってよい。
 * ST-N-03〜05 は実 buildRenderPlan・FEATURE_LABELS・PREVIEW_OMIT を使うため、実装前は失敗する。
 *
 * ハーネスは export-negotiation-freeze.test.ts を手本にした手書きの偽物(import せず複製。元ファイルは凍結)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import { createPausedFramePreview, PREVIEW_OMIT } from "../lib/preview/paused-frame";
import type { FrameNativeModule } from "../lib/preview/paused-frame";
import { buildRenderPlan } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan/types";

type NativeResult = { uri: string; durationSec: number };
type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function until(cond: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

const STICKER = "overlay.sticker";
const SEVEN = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "time.freeze", "trans.fade"];
const EIGHT = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", STICKER, "time.freeze", "trans.fade"];
const stubPlan = (requires: string[], extra: Record<string, unknown> = {}) =>
  ({ version: 2, requires, marker: "stub", nested: { list: [1, 2, 3] }, ...extra }) as unknown as RenderPlan;

type CapabilitiesSpec = { absent: true } | { value: unknown };

/** `autoSucceed` resolves every native export at once, so a run that wrongly proceeds fails cleanly instead of hanging. */
function createHarness(options: { capabilities?: CapabilitiesSpec; plan?: unknown; autoSucceed?: boolean } = {}) {
  const log: string[] = [];
  let jobSeq = 0;
  let outSeq = 0;
  const exportCalls: Array<{ planJson: string; outputUri: string; jobId: string; d: Deferred<NativeResult> }> = [];
  const listeners: unknown[] = [];
  const permissionCalls: number[] = [];
  const saveCalls: string[] = [];
  const deleteCalls: string[] = [];
  const sweepCalls: number[] = [];
  const buildPlanCalls: unknown[][] = [];
  const jobIds: string[] = [];
  const outputUris: string[] = [];

  const impl = {
    plan: options.plan as unknown,
    buildPlan: (..._args: unknown[]): unknown => impl.plan,
  };

  const native = {
    export(planJson: string, outputUri: string, jobId: string) {
      log.push("native.export");
      const d = deferred<NativeResult>();
      exportCalls.push({ planJson, outputUri, jobId, d });
      if (options.autoSucceed) d.resolve({ uri: outputUri, durationSec: 5 });
      return d.promise;
    },
    cancel() {
      log.push("native.cancel");
      return Promise.resolve();
    },
    addListener() {
      log.push("native.addListener");
      listeners.push(1);
      return { remove() { log.push("listener.remove"); } };
    },
  } as NativeExportModule & { capabilities?: unknown };
  const spec = options.capabilities ?? { absent: true };
  if ("value" in spec) native.capabilities = spec.value as never;

  const deps = {
    native,
    buildPlan(...args: unknown[]) {
      log.push("buildPlan");
      buildPlanCalls.push(args);
      return impl.buildPlan(...args);
    },
    requestSavePermission() {
      log.push("requestSavePermission");
      permissionCalls.push(1);
      return Promise.resolve(true);
    },
    newJobId() {
      const id = `job-${++jobSeq}`;
      jobIds.push(id);
      return id;
    },
    newOutputUri() {
      const uri = `file:///cache/export_${++outSeq}.mp4`;
      outputUris.push(uri);
      return uri;
    },
    sweepStale() {
      log.push("sweepStale");
      sweepCalls.push(1);
      return Promise.resolve();
    },
    deleteFile(uri: string) {
      log.push("deleteFile");
      deleteCalls.push(uri);
      return Promise.resolve();
    },
    saveToLibrary(uri: string) {
      log.push("saveToLibrary");
      saveCalls.push(uri);
      return Promise.resolve("asset://saved/1");
    },
  } as unknown as ExportDeps;

  const runner = createExportRunner(deps);
  const run = runner.run as unknown as (
    p: unknown, s: unknown, onProgress: (e: unknown) => void, opts?: unknown,
  ) => Promise<string>;

  /** Starts a run; the promise is guarded against unhandled rejection. */
  function start(runProject: unknown, runSettings: unknown, ...opts: unknown[]) {
    const p = run(runProject, runSettings, () => undefined, ...opts);
    p.catch(() => undefined);
    return p;
  }

  async function toEncoding(index = 0) {
    await until(() => exportCalls.length > index, `native.export call #${index + 1}`);
    return exportCalls[index]!;
  }
  function succeed(index = 0) {
    const call = exportCalls[index]!;
    call.d.resolve({ uri: call.outputUri, durationSec: 5 });
  }
  /** Nothing after plan negotiation ran (permission, ids, listener, native). */
  function expectUntouchedAfterPlan(sweeps: number) {
    expect(permissionCalls).toHaveLength(0);
    expect(jobIds).toHaveLength(0);
    expect(outputUris).toHaveLength(0);
    expect(listeners).toHaveLength(0);
    expect(exportCalls).toHaveLength(0);
    expect(saveCalls).toHaveLength(0);
    expect(deleteCalls).toHaveLength(0);
    expect(log).not.toContain("native.addListener");
    expect(log).not.toContain("native.export");
    expect(sweepCalls).toHaveLength(sweeps);
  }

  return { runner, impl, exportCalls, permissionCalls, buildPlanCalls, start, toEncoding, succeed, expectUntouchedAfterPlan };
}

async function expectUnsupported(p: Promise<unknown>, missing: string[]): Promise<ExportUnsupportedError> {
  const err = await p.then(
    () => {
      throw new Error("expected rejection but promise resolved");
    },
    (error: unknown) => error,
  );
  expect(err).toBeInstanceOf(ExportError);
  expect((err as ExportError).code).toBe("E_UNSUPPORTED_FEATURE");
  expect(err).toBeInstanceOf(ExportUnsupportedError);
  expect((err as ExportUnsupportedError).missing).toStrictEqual(missing);
  return err as ExportUnsupportedError;
}

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const fakeProject = { id: "project" } as never;

const sticker = (o: Record<string, unknown> = {}) => ({
  id: "stk_1", emoji: "🔥", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 3, ...o,
});

/** 1 クリップ 10 秒の実プロジェクト。`crop` は既定で付ける */
function realProject(options: { stickers?: unknown[]; clipExtra?: Record<string, unknown>; crop?: boolean } = {}): VideoProject {
  const { stickers, clipExtra = {}, crop = true } = options;
  return {
    id: "project",
    title: "sticker negotiation",
    videoUri: "file:///legacy.mp4",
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
    ...(stickers === undefined ? {} : { stickers }),
    tracks: [{
      id: "video", type: "video", label: "video", isMuted: false, isSolo: false, volume: 1, color: "#fff",
      clips: [{
        id: "c1", sourceUri: "file:///c1.mp4", name: "c1", duration: 10, trimStart: 0, trimEnd: 10,
        timelineOffset: 0, speed: 1, volume: 1,
        ...(crop ? { crop: { top: 10, right: 20, bottom: 30, left: 35 } } : {}),
        ...clipExtra,
      }],
    }],
  } as unknown as VideoProject;
}
const buildAny = buildRenderPlan as unknown as (project: VideoProject, settings: ExportSettings, opts?: { omit?: readonly string[] | "v2" }) => any;
const realBuild = (...args: unknown[]) => buildAny(args[0] as VideoProject, args[1] as ExportSettings, args[2] as { omit?: readonly string[] });

describe("export negotiation for overlay.sticker (ST-N)", () => {
  it("ST-N-01 overlay.sticker を含むプランは 7 名のネイティブに拒否され、何も始まらない", async () => {
    const h = createHarness({ plan: stubPlan([STICKER]), capabilities: { value: SEVEN }, autoSucceed: true });
    await expectUnsupported(h.start(fakeProject, settings), [STICKER]);
    h.expectUntouchedAfterPlan(1);
    expect(h.buildPlanCalls).toHaveLength(1);
    expect(h.runner.isRunning()).toBe(false);

    // capabilities が無い / 配列でない / 文字列を 1 つも含まない: crop と sticker の両方が足りない(昇順・重複なし)
    const variants: [string, CapabilitiesSpec][] = [
      ["capabilities 無し", { absent: true }],
      ["文字列", { value: "geom.crop" }],
      ["オブジェクト", { value: { 0: "geom.crop", length: 1 } }],
      ["null", { value: null }],
      ["文字列以外だけの配列", { value: [1, null, {}, true] }],
    ];
    for (const [label, capabilities] of variants) {
      const v = createHarness({ plan: stubPlan(["geom.crop", STICKER]), capabilities, autoSucceed: true });
      await expectUnsupported(v.start(fakeProject, settings), ["geom.crop", STICKER]);
      v.expectUntouchedAfterPlan(1);
      expect(v.runner.isRunning(), label).toBe(false);
    }
  });

  it("ST-N-02 8 名のネイティブでは実行され、planJson は渡したプランと一致する", async () => {
    const plan = stubPlan([STICKER], {
      stickers: [{ id: "stk_1", emoji: "🔥", start: 0, end: 3, x: 960, y: 540, sizePx: 192, scale: 1, rotationDeg: 0 }],
    });
    const h = createHarness({ plan, capabilities: { value: EIGHT } });
    const p = h.start(fakeProject, settings);
    const call = await h.toEncoding();
    h.succeed();
    await expect(p).resolves.toBe("asset://saved/1");
    expect(JSON.parse(call.planJson)).toStrictEqual(plan);
    expect(JSON.parse(call.planJson).stickers).toHaveLength(1);
    expect(h.permissionCalls).toHaveLength(1);
  });

  it("ST-N-03 crop + ステッカーを 7 名へ: 拒否 → omit = error.missing で縮退して成功する", async () => {
    const project = realProject({ stickers: [sticker()] });
    // 実 builder: これは実装前は赤
    expect(buildAny(project, settings).requires).toStrictEqual(["geom.crop", STICKER]);

    const h = createHarness({ capabilities: { value: SEVEN }, autoSucceed: true });
    h.impl.buildPlan = realBuild;

    const error = await expectUnsupported(h.start(project, settings), [STICKER]);
    h.expectUntouchedAfterPlan(1); // 保存権限の要求より前に拒否
    expect(h.runner.isRunning()).toBe(false);
    expect(h.buildPlanCalls).toHaveLength(1);

    await expect(h.start(project, settings, { omit: error.missing })).resolves.toBe("asset://saved/1");
    expect(h.buildPlanCalls).toHaveLength(2);
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.requires).toStrictEqual(["geom.crop"]);
    expect("stickers" in sent).toBe(false);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildAny(realProject(), settings)));
    expect(h.permissionCalls).toHaveLength(1);

    // ステッカーだけのプロジェクトでは、再実行の送信 JSON が version 1 で requires キー無し
    const only = realProject({ stickers: [sticker()], crop: false });
    expect(buildAny(only, settings).requires).toStrictEqual([STICKER]);
    const h2 = createHarness({ capabilities: { value: SEVEN }, autoSucceed: true });
    h2.impl.buildPlan = realBuild;
    const error2 = await expectUnsupported(h2.start(only, settings), [STICKER]);
    h2.expectUntouchedAfterPlan(1);
    await expect(h2.start(only, settings, { omit: error2.missing })).resolves.toBe("asset://saved/1");
    const sent2 = JSON.parse(h2.exportCalls[0]!.planJson);
    expect(sent2.version).toBe(1);
    expect("requires" in sent2).toBe(false);
    expect("stickers" in sent2).toBe(false);
  });

  it("ST-N-04 app/export.tsx の FEATURE_LABELS に overlay.sticker のラベルがある", () => {
    const source = readFileSync(join(process.cwd(), "app", "export.tsx"), "utf8");
    expect(source).toMatch(/"overlay\.sticker":\s*"ステッカー"/);
  });

  it("ST-N-05 paused-frame は overlay.sticker を omit する", async () => {
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", STICKER]);

    function harness(project: VideoProject) {
      const renderCalls: { planJson: string; frameIndex: number; outputUri: string; d: Deferred<{ uri: string; width: number; height: number; frameIndex: number }> }[] = [];
      const native = {
        capabilities: SEVEN,
        renderFrameVersion: 1,
        renderFrame(planJson: string, frameIndex: number, outputUri: string) {
          const d = deferred<{ uri: string; width: number; height: number; frameIndex: number }>();
          renderCalls.push({ planJson, frameIndex, outputUri, d });
          return d.promise;
        },
        cancelFrame: () => Promise.resolve(),
      } as unknown as FrameNativeModule;
      let seq = 0;
      const preview = createPausedFramePreview({
        native,
        buildPlan: (p, s, opts) => realBuild(p, s, opts) as RenderPlan,
        newRequestId: () => `req-${++seq}`,
        newOutputUri: () => `file:///cache/preview_frame_${seq}.png`,
        deleteFile: () => Promise.resolve(),
        sweepStale: () => Promise.resolve(),
      });
      return { preview, renderCalls, project };
    }

    // (a) ステッカーだけのプロジェクトは inactive で renderFrame 0 回
    const a = harness(realProject({ stickers: [sticker()], crop: false }));
    expect(buildAny(a.project, settings).requires).toStrictEqual([STICKER]); // omit しなければステッカーはある(実装前は赤)
    a.preview.request(a.project, 0.5);
    for (let i = 0; i < 10; i++) await tick();
    expect(a.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(a.renderCalls).toHaveLength(0);
    await a.preview.dispose();

    // (b) ステッカー + 不透明度キー: 7 名のネイティブでも renderFrame 1 回、送信 JSON に stickers が無く requires は key.opacity だけ
    const opacityKeys = [
      { id: "k0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
      { id: "k1", time: 1, property: "opacity", value: 100, easing: "ease-out" },
    ];
    const b = harness(realProject({ stickers: [sticker()], crop: false, clipExtra: { keyframes: opacityKeys } }));
    expect(buildAny(b.project, settings).requires).toStrictEqual(["key.opacity", STICKER]); // 実装前は赤
    b.preview.request(b.project, 0.5);
    await until(() => b.renderCalls.length === 1, "renderFrame call #1");
    expect(b.renderCalls).toHaveLength(1);
    const sent = JSON.parse(b.renderCalls[0]!.planJson);
    expect("stickers" in sent).toBe(false);
    expect(sent.requires).toStrictEqual(["key.opacity"]);
    expect(sent.texts).toStrictEqual([]);
    const call = b.renderCalls[0]!;
    call.d.resolve({ uri: call.outputUri, width: 854, height: 480, frameIndex: call.frameIndex });
    await until(() => b.preview.getState().status === "ready", "ready");
    expect(b.renderCalls).toHaveLength(1);
    await b.preview.dispose();
  });
});
