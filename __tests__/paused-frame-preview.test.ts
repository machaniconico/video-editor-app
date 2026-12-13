/// <reference types="vite/client" />
/**
 * G004 停止フレーム制御の R3 受け入れテスト(凍結対象)。
 * 正本は SPEC `.omc/plans/keyframe-opacity-preview-spec.md` §7.1 と §10.1(KO-PF-01〜17)。
 *
 * 偽のネイティブを使う。ここで確かめるのは JS の制御ロジックだけで、描画の証拠には数えない(§11)。
 * 本番モジュール lib/preview/paused-frame.ts が無い間は、各テストが公開 API の expect で失敗する。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { PlanError } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §7.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

type FrameResult = { uri: string; width: number; height: number; frameIndex: number };

interface FrameNativeModule {
  capabilities?: unknown;
  renderFrameVersion?: unknown;
  renderFrame(planJson: string, frameIndex: number, outputUri: string, requestId: string): Promise<FrameResult>;
  cancelFrame(requestId: string): Promise<void>;
}

interface PausedFrameDeps {
  native: FrameNativeModule | null;
  buildPlan(project: VideoProject, settings: ExportSettings, opts: { omit: readonly string[] }): RenderPlan;
  newRequestId(): string;
  newOutputUri(): string;
  deleteFile(uri: string): Promise<void>;
  sweepStale(): Promise<void>;
}

type PausedFrameState =
  | { status: "inactive" }
  | { status: "unsupported"; reason: "no-native" | "no-frame-api" | "missing-features" | "empty-timeline"; missing: string[] }
  | { status: "rendering"; frameIndex: number; shown: { uri: string; frameIndex: number } | null }
  | { status: "ready"; image: FrameResult }
  | { status: "error"; code: string };

interface PausedFramePreview {
  request(project: VideoProject, timeSec: number): void;
  clear(): void;
  dispose(): Promise<void>;
  getState(): PausedFrameState;
  subscribe(listener: (state: PausedFrameState) => void): () => void;
}

interface PausedFrameModule {
  PREVIEW_SETTINGS: unknown;
  PREVIEW_OMIT: readonly string[];
  frameIndexAt: (timeSec: number, fps: number, durationSec: number) => number | null;
  createPausedFramePreview: (deps: PausedFrameDeps) => PausedFramePreview;
}

const MODULE_PATH = "../lib/preview/paused-frame.ts";
const previewModules = import.meta.glob<Partial<PausedFrameModule>>("../lib/preview/paused-frame.ts", { eager: true });

function loadModule(): PausedFrameModule {
  const mod = previewModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/preview/paused-frame.ts がありません").toBeDefined();
  expect(typeof mod?.frameIndexAt, "paused-frame.ts は関数 frameIndexAt を export すること").toBe("function");
  expect(typeof mod?.createPausedFramePreview, "paused-frame.ts は関数 createPausedFramePreview を export すること").toBe("function");
  return mod as PausedFrameModule;
}

// ---------------------------------------------------------------------------
// ハーネス
// ---------------------------------------------------------------------------

const FOUR = ["geom.crop", "geom.flip", "key.opacity", "look.lut33"];
const THREE = ["geom.crop", "geom.flip", "look.lut33"];

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(reason: unknown): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await tick();
}
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** 偽の project。builder も偽物なので、使うのは参照の同一性と `keyed` だけ */
const fakeProject = (keyed = true): VideoProject => ({ id: "p1", keyed }) as unknown as VideoProject;

/** 偽の builder の出力。送信時に texts と audioLayers が空になることを見るため、どちらも非空にする */
function fakePlan(keyed: boolean): RenderPlan {
  return {
    version: keyed ? 2 : 1,
    ...(keyed ? { requires: ["key.opacity"] } : {}),
    output: {
      width: 854, height: 480, videoBitrate: 2_500_000, audioBitrate: 128_000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec: 3, background: [0, 0, 0, 1],
    },
    videoLayers: [{
      id: "v1",
      segments: [{
        clipId: "c1", uri: "file:///white.mp4", start: 1, end: 3, sourceIn: 0, sourceOut: 2, speed: 1, fit: "contain",
        ...(keyed
          ? { keyframes: [{ prop: "opacity", t: 1, v: 0, ease: "ease-out" }, { prop: "opacity", t: 2, v: 1, ease: "ease-out" }] }
          : {}),
      }],
    }],
    audioLayers: [{
      id: "v1", kind: "clip",
      segments: [{ uri: "file:///white.mp4", start: 1, end: 3, sourceIn: 0, sourceOut: 2, speed: 1, gain: 1, preservePitch: true }],
    }],
    texts: [{
      id: "t1", text: "A", start: 0, end: 3, x: 10, y: 10, rotationDeg: 0, fontSizePx: 24, fontFamily: null,
      bold: false, italic: false, align: "left", letterSpacingPx: 0, lineHeight: 1, color: [1, 1, 1, 1],
    }],
  } as unknown as RenderPlan;
}

type RenderCall = {
  planJson: string;
  frameIndex: number;
  outputUri: string;
  requestId: string;
  d: Deferred<FrameResult>;
  settled: boolean;
};

type HarnessOptions = {
  native?: null | ((native: Record<string, unknown>) => void);
  buildPlan?: (project: VideoProject) => RenderPlan;
};

function createHarness(options: HarnessOptions = {}) {
  const { createPausedFramePreview } = loadModule();
  const renderCalls: RenderCall[] = [];
  const cancelCalls: string[] = [];
  const deleteCalls: string[] = [];
  const buildCalls: unknown[][] = [];
  const counters = { sweeps: 0, inFlight: 0, maxInFlight: 0 };
  let requestSeq = 0;
  let outputSeq = 0;
  const behaviour = { deleteFile: (): Promise<void> => Promise.resolve() };

  const nativeObject: Record<string, unknown> = {
    capabilities: FOUR,
    renderFrameVersion: 1,
    renderFrame(planJson: string, frameIndex: number, outputUri: string, requestId: string) {
      const d = deferred<FrameResult>();
      renderCalls.push({ planJson, frameIndex, outputUri, requestId, d, settled: false });
      counters.inFlight++;
      counters.maxInFlight = Math.max(counters.maxInFlight, counters.inFlight);
      return d.promise;
    },
    cancelFrame(requestId: string) {
      cancelCalls.push(requestId);
      return Promise.resolve();
    },
  };
  if (typeof options.native === "function") options.native(nativeObject);

  const preview = createPausedFramePreview({
    native: options.native === null ? null : (nativeObject as unknown as FrameNativeModule),
    buildPlan(project, settings, opts) {
      buildCalls.push([project, settings, opts]);
      if (options.buildPlan) return options.buildPlan(project);
      return fakePlan((project as unknown as { keyed: boolean }).keyed);
    },
    newRequestId: () => `req-${++requestSeq}`,
    newOutputUri: () => `file:///cache/preview_frame_${++outputSeq}.png`,
    deleteFile(uri) {
      deleteCalls.push(uri);
      return behaviour.deleteFile();
    },
    sweepStale() {
      counters.sweeps++;
      return Promise.resolve();
    },
  });

  const states: PausedFrameState[] = [];
  preview.subscribe((state) => states.push(state));

  function finish(index: number): RenderCall {
    const call = renderCalls[index]!;
    if (!call.settled) {
      call.settled = true;
      counters.inFlight--;
    }
    return call;
  }
  function succeed(index: number, overrides: Partial<FrameResult> = {}) {
    const call = finish(index);
    call.d.resolve({ uri: call.outputUri, width: 854, height: 480, frameIndex: call.frameIndex, ...overrides });
  }
  function fail(index: number, error: unknown) {
    finish(index).d.reject(error);
  }
  const rendered = (count: number) => until(() => renderCalls.length >= count, `renderFrame call #${count}`);
  const reached = (status: PausedFrameState["status"]) =>
    until(() => preview.getState().status === status, `state ${status}(現在 ${preview.getState().status})`);
  const readyAt = (frameIndex: number) =>
    until(() => {
      const state = preview.getState();
      return state.status === "ready" && state.image.frameIndex === frameIndex;
    }, `ready frame ${frameIndex}`);

  /** 要求して成功させ、ready まで待つ */
  async function show(project: VideoProject, timeSec: number) {
    const index = renderCalls.length;
    preview.request(project, timeSec);
    await rendered(index + 1);
    succeed(index);
    await readyAt(renderCalls[index]!.frameIndex);
    return renderCalls[index]!;
  }

  return { preview, renderCalls, cancelCalls, deleteCalls, buildCalls, counters, behaviour, states, succeed, fail, rendered, reached, readyAt, show };
}

const coded = (code: string) => Object.assign(new Error(code), { code });

// ---------------------------------------------------------------------------
// テスト
// ---------------------------------------------------------------------------

describe("paused frame preview (KO-PF)", () => {
  it("KO-PF-01 frameIndexAt", () => {
    const { frameIndexAt } = loadModule();
    const table: [number, number, number, number | null][] = [
      [1.5, 30, 3, 45],
      [1, 30, 3, 30],
      [1.04, 30, 3, 31],
      [0, 30, 3, 0],
      [-1, 30, 3, 0],
      [3, 30, 3, 89],
      [99, 30, 3, 89],
      [2.04, 30, 2.05, 61],
      [Number.NaN, 30, 3, null],
      [Number.POSITIVE_INFINITY, 30, 3, null],
    ];
    for (const [time, fps, duration, want] of table) {
      expect(frameIndexAt(time, fps, duration), `(${time},${fps},${duration})`).toBe(want);
    }
  });

  it("KO-PF-02 ネイティブ無し", async () => {
    const h = createHarness({ native: null });
    h.preview.request(fakeProject(), 1.5);
    await h.reached("unsupported");
    await settle();
    expect(h.preview.getState()).toMatchObject({ status: "unsupported", reason: "no-native" });
    expect(h.buildCalls).toHaveLength(0);
    expect(h.renderCalls).toHaveLength(0);
  });

  it("KO-PF-03 フレーム API 無し", async () => {
    const variants: [string, (native: Record<string, unknown>) => void][] = [
      ["renderFrameVersion 欠落", (n) => { delete n.renderFrameVersion; }],
      ["renderFrameVersion 2", (n) => { n.renderFrameVersion = 2; }],
      ['renderFrameVersion "1"', (n) => { n.renderFrameVersion = "1"; }],
      ["renderFrame 欠落", (n) => { delete n.renderFrame; }],
      ["renderFrame が関数でない", (n) => { n.renderFrame = "renderFrame"; }],
    ];
    for (const [label, mutate] of variants) {
      const h = createHarness({ native: mutate });
      h.preview.request(fakeProject(), 1.5);
      await h.reached("unsupported");
      await settle();
      expect(h.preview.getState(), label).toMatchObject({ status: "unsupported", reason: "no-frame-api" });
      expect(h.renderCalls, label).toHaveLength(0);
    }
  });

  it("KO-PF-04 不透明度を使わないプロジェクトでは何もしない", async () => {
    const h = createHarness();
    h.preview.request(fakeProject(false), 1.5);
    await settle();
    expect(h.buildCalls).toHaveLength(1);
    expect(h.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(h.renderCalls).toHaveLength(0);
  });

  it("KO-PF-05 機能不足では描かない", async () => {
    const variants: [string, (native: Record<string, unknown>) => void][] = [
      ["key.opacity なし", (n) => { n.capabilities = THREE; }],
      ["capabilities 欠落", (n) => { delete n.capabilities; }],
      ["非配列", (n) => { n.capabilities = "key.opacity"; }],
      ["getter が投げる", (n) => {
        Object.defineProperty(n, "capabilities", {
          get() {
            throw new Error("capabilities getter");
          },
          configurable: true,
        });
      }],
    ];
    for (const [label, mutate] of variants) {
      const h = createHarness({ native: mutate });
      h.preview.request(fakeProject(), 1.5);
      await h.reached("unsupported");
      await settle();
      expect(h.preview.getState(), label).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["key.opacity"] });
      expect(h.renderCalls, label).toHaveLength(0);
    }
  });

  it("KO-PF-06 空のタイムラインと builder の例外", async () => {
    const empty = createHarness({
      buildPlan: () => {
        throw new PlanError("EMPTY_TIMELINE");
      },
    });
    empty.preview.request(fakeProject(), 0);
    await empty.reached("unsupported");
    expect(empty.preview.getState()).toMatchObject({ status: "unsupported", reason: "empty-timeline" });

    const broken = createHarness({
      buildPlan: () => {
        throw new Error("builder exploded");
      },
    });
    broken.preview.request(fakeProject(), 0);
    await broken.reached("error");
    expect(broken.preview.getState()).toStrictEqual({ status: "error", code: "E_UNKNOWN" });

    await settle();
    expect(empty.renderCalls).toHaveLength(0);
    expect(broken.renderCalls).toHaveLength(0);
  });

  it("KO-PF-07 正常系の引数", async () => {
    const { PREVIEW_SETTINGS, PREVIEW_OMIT } = loadModule();
    expect(PREVIEW_SETTINGS).toStrictEqual({ quality: "low", fps: 30, codec: "h264" });
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"]);

    const h = createHarness();
    const project = fakeProject();
    h.preview.request(project, 1.5);
    await h.rendered(1);

    expect(h.buildCalls).toHaveLength(1);
    const [passedProject, passedSettings, passedOpts] = h.buildCalls[0]!;
    expect(passedProject).toBe(project);
    expect(passedSettings).toStrictEqual({ quality: "low", fps: 30, codec: "h264" });
    expect(passedOpts).toStrictEqual({ omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"] });

    const call = h.renderCalls[0]!;
    const sent = JSON.parse(call.planJson);
    expect(sent.texts).toStrictEqual([]);
    expect(sent.audioLayers).toStrictEqual([]);
    expect(sent.requires).toStrictEqual(["key.opacity"]);
    expect(sent).toStrictEqual(JSON.parse(JSON.stringify({ ...fakePlan(true), texts: [], audioLayers: [] })));
    expect(call.frameIndex).toBe(45);
    expect(call.outputUri).toBe("file:///cache/preview_frame_1.png");
    expect(call.requestId).toBe("req-1");
    expect(h.preview.getState()).toStrictEqual({ status: "rendering", frameIndex: 45, shown: null });

    h.succeed(0);
    await h.reached("ready");
    expect(h.preview.getState()).toStrictEqual({
      status: "ready",
      image: { uri: call.outputUri, width: 854, height: 480, frameIndex: 45 },
    });
    // 購読直後の通知の有無は規定されていないので inactive を除き、連続する同じ status はまとめる
    const sequence = h.states
      .map((s) => s.status)
      .filter((s) => s !== "inactive")
      .filter((s, i, all) => i === 0 || all[i - 1] !== s);
    expect(sequence).toStrictEqual(["rendering", "ready"]);
  });

  it("KO-PF-08 最新だけを描く", async () => {
    const h = createHarness();
    const project = fakeProject();
    h.preview.request(project, 1);
    await h.rendered(1);
    h.preview.request(project, 1.5);
    h.preview.request(project, 2);
    await settle();
    expect(h.cancelCalls).toStrictEqual([h.renderCalls[0]!.requestId]);
    expect(h.renderCalls, "決着を待ってから次を描く").toHaveLength(1);

    h.fail(0, coded("E_CANCELLED"));
    await h.rendered(2);
    await settle();
    expect(h.renderCalls).toHaveLength(2);
    expect(h.renderCalls[1]!.frameIndex).toBe(60);
    h.succeed(1);
    await h.readyAt(60);
    await settle();
    expect(h.renderCalls.map((c) => c.frameIndex), "t2 は描かない").toStrictEqual([30, 60]);
    expect(h.counters.maxInFlight).toBe(1);
    expect(h.cancelCalls).toHaveLength(1);
  });

  it("KO-PF-09 取り消した要求が成功で返っても出さない", async () => {
    const h = createHarness();
    const project = fakeProject();
    h.preview.request(project, 1);
    await h.rendered(1);
    h.preview.request(project, 1.5);
    h.preview.request(project, 2);
    await settle();

    const stale = h.renderCalls[0]!.outputUri;
    h.succeed(0);
    await h.rendered(2);
    await settle();
    expect(h.deleteCalls).toContain(stale);
    h.succeed(1);
    await h.readyAt(60);

    for (const state of h.states) {
      if (state.status === "ready") expect(state.image.uri).not.toBe(stale);
      if (state.status === "rendering") expect(state.shown?.uri).not.toBe(stale);
    }
    expect(h.preview.getState()).toMatchObject({ status: "ready", image: { uri: h.renderCalls[1]!.outputUri, frameIndex: 60 } });
  });

  it("KO-PF-10 同じ内容の再要求は何もしない", async () => {
    const h = createHarness();
    const project = fakeProject();
    await h.show(project, 1.5);
    h.preview.request(project, 1.5);
    h.preview.request(project, 1.51); // 同じ frameIndex 45
    await settle();
    expect(h.renderCalls).toHaveLength(1);
    expect(h.preview.getState()).toMatchObject({ status: "ready", image: { frameIndex: 45 } });
  });

  it("KO-PF-11 project が変わればプランを作り直して描き直す", async () => {
    const h = createHarness();
    await h.show(fakeProject(), 1.5);
    const second = fakeProject();
    await h.show(second, 1.5);
    expect(h.buildCalls).toHaveLength(2);
    expect(h.renderCalls).toHaveLength(2);

    // 参照が同じ間はプランを作り直さない
    await h.show(second, 2);
    expect(h.buildCalls).toHaveLength(2);
    expect(h.renderCalls).toHaveLength(3);
  });

  it("KO-PF-12 差し替え時に前のファイルを 1 回だけ消す", async () => {
    const h = createHarness();
    const project = fakeProject();
    const first = await h.show(project, 1);
    expect(h.deleteCalls).not.toContain(first.outputUri);
    const second = await h.show(project, 1.5);
    await settle();
    expect(h.deleteCalls.filter((uri) => uri === first.outputUri)).toHaveLength(1);
    expect(h.deleteCalls).not.toContain(second.outputUri);

    h.behaviour.deleteFile = () => Promise.reject(new Error("delete failed"));
    await h.show(project, 2);
    await settle();
    expect(h.deleteCalls.filter((uri) => uri === second.outputUri)).toHaveLength(1);
    expect(h.preview.getState()).toMatchObject({ status: "ready", image: { frameIndex: 60 } });
  });

  it("KO-PF-13 clear", async () => {
    const h = createHarness();
    const project = fakeProject();
    const shown = await h.show(project, 1);
    h.preview.request(project, 1.5);
    await h.rendered(2);
    const pending = h.renderCalls[1]!;

    h.preview.clear();
    await settle();
    expect(h.cancelCalls).toStrictEqual([pending.requestId]);
    expect(h.deleteCalls).toContain(shown.outputUri);
    expect(h.preview.getState()).toStrictEqual({ status: "inactive" });

    const notified = h.states.length;
    h.succeed(1);
    await settle();
    expect(h.deleteCalls).toContain(pending.outputUri);
    expect(h.preview.getState()).toStrictEqual({ status: "inactive" });
    for (const state of h.states.slice(notified)) expect(state.status).toBe("inactive");
    expect(h.renderCalls).toHaveLength(2);
  });

  it("KO-PF-14 dispose と生成時の掃除", async () => {
    const h = createHarness();
    await settle();
    expect(h.counters.sweeps).toBe(1);
    await h.preview.dispose();
    h.preview.request(fakeProject(), 1.5);
    await settle();
    expect(h.renderCalls).toHaveLength(0);
    expect(h.counters.sweeps).toBe(1);
  });

  it("KO-PF-15 ネイティブのエラー", async () => {
    const h = createHarness();
    const project = fakeProject();
    h.preview.request(project, 1.5);
    await h.rendered(1);
    h.fail(0, coded("E_BUSY"));
    await h.reached("error");
    expect(h.preview.getState()).toStrictEqual({ status: "error", code: "E_BUSY" });

    // error は ready ではないので、同じ内容の要求でも描き直す
    await h.show(project, 1.5);
    expect(h.renderCalls).toHaveLength(2);

    h.preview.request(project, 2);
    await h.rendered(3);
    h.fail(2, new Error("no code"));
    await h.reached("error");
    expect(h.preview.getState()).toStrictEqual({ status: "error", code: "E_UNKNOWN" });
  });

  it("KO-PF-16 不正な戻り値", async () => {
    const variants: [string, Partial<FrameResult>][] = [
      ["uri 違い", { uri: "file:///cache/other.png" }],
      ["frameIndex 違い", { frameIndex: 44 }],
      ["幅が NaN", { width: Number.NaN }],
    ];
    for (const [label, overrides] of variants) {
      const h = createHarness();
      h.preview.request(fakeProject(), 1.5);
      await h.rendered(1);
      h.succeed(0, overrides);
      await h.reached("error");
      await settle();
      expect(h.preview.getState(), label).toStrictEqual({ status: "error", code: "E_ENCODER" });
      expect(h.deleteCalls, label).toContain(h.renderCalls[0]!.outputUri);
    }
  });

  it("KO-PF-17 rendering 中は直前の画像を保持し、error では出さない", async () => {
    const h = createHarness();
    const project = fakeProject();
    const first = await h.show(project, 1.5);
    h.preview.request(project, 2);
    await h.rendered(2);
    await h.reached("rendering");
    expect(h.preview.getState()).toMatchObject({
      status: "rendering",
      frameIndex: 60,
      shown: { uri: first.outputUri, frameIndex: 45 },
    });
    h.fail(1, coded("E_ENCODER"));
    await h.reached("error");
    expect(h.preview.getState()).toStrictEqual({ status: "error", code: "E_ENCODER" });
  });
});
