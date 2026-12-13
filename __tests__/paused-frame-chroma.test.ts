/// <reference types="vite/client" />
/**
 * fx.chroma(1C)R3 受け入れテスト(凍結対象): 停止フレーム制御はクロマキーを有効化条件に数える。
 * 正本は SPEC `.omc/plans/render-plan-v2-chroma-spec.md` §8 と §10.2(CK-J-20〜23)。
 *
 * 偽のネイティブを使う。ここで確かめるのは JS の制御ロジックだけで、描画の証拠には数えない。
 * builder は本物(chroma を持つ実プランが paused-frame を通ることを見るため)。
 * ハーネスは paused-frame-audio-fx.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * CK-J-22 の PREVIEW_OMIT と CK-J-24 の不変部分(フリーズだけ・無効な chromaKey は inactive)は PIN で、実装前から通ってよい。
 * CK-J-20・21・23 と CK-J-22 / 24 の補足は、builder が fx.chroma を出し paused-frame.ts が有効化条件に足すまで RED。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import type { RenderPlan } from "../lib/render-plan";
import { buildRenderPlan } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC の公開型(型の witness)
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
  createPausedFramePreview: (deps: PausedFrameDeps) => PausedFramePreview;
}

const MODULE_PATH = "../lib/preview/paused-frame.ts";
const previewModules = import.meta.glob<Partial<PausedFrameModule>>("../lib/preview/paused-frame.ts", { eager: true });

function loadModule(): PausedFrameModule {
  const mod = previewModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/preview/paused-frame.ts がありません").toBeDefined();
  expect(typeof mod?.createPausedFramePreview, "paused-frame.ts は関数 createPausedFramePreview を export すること").toBe("function");
  return mod as PausedFrameModule;
}

// ---------------------------------------------------------------------------
// ハーネス
// ---------------------------------------------------------------------------

const ELEVEN = [
  "audio.eq", "audio.fade", "geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker",
  "time.freeze", "trans.fade", "trans.motion",
];
const TWELVE = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker",
  "time.freeze", "trans.fade", "trans.motion",
];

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

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const T0 = "2026-01-01T00:00:00.000Z";
const CHROMA_ON: Obj = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
const CHROMA_WIRE = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };
const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };

/** 実 builder に通す 4 秒の 1 クリップ。over にクリップの追加項目を入れる */
function projectOf(over: Obj = {}): VideoProject {
  return {
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [],
    tracks: [{
      id: "v1", type: "video", label: "v1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
      clips: [{
        id: "c1", sourceUri: "file:///tone.mp4", name: "c1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0,
        speed: 1, volume: 1, ...over,
      }],
    }],
  } as unknown as VideoProject;
}

type RenderCall = {
  planJson: string;
  frameIndex: number;
  outputUri: string;
  requestId: string;
  d: Deferred<FrameResult>;
  settled: boolean;
};

/** capabilities に null を渡すと、capabilities を公開しない(古い)ネイティブになる。undefined は既定の 12 名 */
function createHarness(capabilities: string[] | null = TWELVE) {
  const { createPausedFramePreview } = loadModule();
  const renderCalls: RenderCall[] = [];
  const buildCalls: unknown[][] = [];
  let requestSeq = 0;
  let outputSeq = 0;

  const nativeObject: Record<string, unknown> = {
    renderFrameVersion: 1,
    renderFrame(planJson: string, frameIndex: number, outputUri: string, requestId: string) {
      const d = deferred<FrameResult>();
      renderCalls.push({ planJson, frameIndex, outputUri, requestId, d, settled: false });
      return d.promise;
    },
    cancelFrame: () => Promise.resolve(),
  };
  if (capabilities) nativeObject.capabilities = capabilities;

  const preview = createPausedFramePreview({
    native: nativeObject as unknown as FrameNativeModule,
    buildPlan(project, settings, opts) {
      buildCalls.push([project, settings, opts]);
      return buildRenderPlan(project as unknown as RawProject, settings, opts);
    },
    newRequestId: () => `req-${++requestSeq}`,
    newOutputUri: () => `file:///cache/preview_frame_${++outputSeq}.png`,
    deleteFile: () => Promise.resolve(),
    sweepStale: () => Promise.resolve(),
  });

  const states: PausedFrameState[] = [];
  preview.subscribe((state) => states.push(state));

  function succeed(index: number) {
    const call = renderCalls[index]!;
    call.settled = true;
    call.d.resolve({ uri: call.outputUri, width: 854, height: 480, frameIndex: call.frameIndex });
  }
  const rendered = (count: number) => until(() => renderCalls.length >= count, `renderFrame call #${count}`);
  const reached = (status: PausedFrameState["status"]) =>
    until(() => preview.getState().status === status, `state ${status}(現在 ${preview.getState().status})`);

  return { preview, renderCalls, buildCalls, states, succeed, rendered, reached };
}

// ---------------------------------------------------------------------------
// テスト
// ---------------------------------------------------------------------------

describe("paused frame preview と fx.chroma (CK-J-20〜23)", () => {
  it("CK-J-20 chroma だけのプロジェクトで renderFrame が 1 回呼ばれ、送るプランの requires は fx.chroma・セグメントは chroma を持つ", async () => {
    const h = createHarness(TWELVE);
    h.preview.request(projectOf({ chromaKey: CHROMA_ON }), 1.5);
    await h.rendered(1);

    expect(h.renderCalls, "renderFrame は 1 回").toHaveLength(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.version).toBe(2);
    expect(sent.requires).toStrictEqual(["fx.chroma"]);
    expect(sent.videoLayers[0].segments).toHaveLength(1);
    expect(sent.videoLayers[0].segments[0].chroma).toStrictEqual(CHROMA_WIRE);
    expect(sent.audioLayers).toStrictEqual([]);
    expect(sent.texts).toStrictEqual([]);
    expect(h.renderCalls[0]!.frameIndex).toBe(45);
    expect(h.preview.getState()).toStrictEqual({ status: "rendering", frameIndex: 45, shown: null });

    h.succeed(0);
    await h.reached("ready");
    const sequence = h.states
      .map((s) => s.status)
      .filter((s) => s !== "inactive")
      .filter((s, i, all) => i === 0 || all[i - 1] !== s);
    expect(sequence).toStrictEqual(["rendering", "ready"]);
    expect(h.renderCalls, "ready 後も再送しない").toHaveLength(1);
  });

  it("CK-J-21 fx.chroma の無い capabilities では unsupported・missing-features・missing は fx.chroma で、描画しない", async () => {
    for (const capabilities of [ELEVEN, ["geom.crop", "geom.flip"]]) {
      const h = createHarness(capabilities);
      h.preview.request(projectOf({ chromaKey: CHROMA_ON }), 1.5);
      await h.reached("unsupported");
      await settle();
      expect(h.preview.getState(), capabilities.join()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["fx.chroma"] });
      expect(h.renderCalls).toHaveLength(0);
      expect(h.buildCalls, "再ビルドしない").toHaveLength(1);
    }
    // capabilities を公開しない(古い)ネイティブも、不足として扱う
    const none = createHarness(null);
    none.preview.request(projectOf({ chromaKey: CHROMA_ON }), 1.5);
    await none.reached("unsupported");
    expect(none.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["fx.chroma"] });
    expect(none.renderCalls).toHaveLength(0);
  });

  it("CK-J-22 PREVIEW_OMIT は BASE の 4 名のまま(fx.chroma は入らない)", () => {
    const { PREVIEW_OMIT } = loadModule();
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"]);
  });

  it("CK-J-22 補足: chroma のプロジェクトでも buildPlan に渡る opts は BASE の omit のまま", async () => {
    const h = createHarness(TWELVE);
    h.preview.request(projectOf({ chromaKey: CHROMA_ON }), 1.5);
    await h.rendered(1);
    expect(h.buildCalls).toHaveLength(1);
    expect(h.buildCalls[0]![2], "buildPlan に渡る opts").toStrictEqual({ omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"] });
  });

  it("CK-J-23 chroma と audio.eq を併用すると、送る requires は fx.chroma だけで、音声は送らない", async () => {
    const project = projectOf({ chromaKey: CHROMA_ON, audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 });
    const built = buildRenderPlan(project as unknown as RawProject, { quality: "high", fps: 30, codec: "h264" });
    expect(built.requires, "前提: 素の builder は音声機能と fx.chroma を要求する").toStrictEqual(["audio.eq", "audio.fade", "fx.chroma"]);

    const h = createHarness(TWELVE);
    h.preview.request(project, 1.5);
    await h.rendered(1);
    expect(h.renderCalls).toHaveLength(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.requires).toStrictEqual(["fx.chroma"]);
    expect(sent.audioLayers).toStrictEqual([]);
    expect(sent.videoLayers[0].segments[0].chroma).toStrictEqual(CHROMA_WIRE);

    // 音声機能だけを持つネイティブ(fx.chroma なし)は、音声を落としても fx.chroma が不足
    const old = createHarness(ELEVEN);
    old.preview.request(project, 1.5);
    await old.reached("unsupported");
    expect(old.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["fx.chroma"] });
    expect(old.renderCalls).toHaveLength(0);
  });

  it("CK-J-24 不変: chromaKey の無い・無効なプロジェクトの振る舞いは変わらない(フリーズだけは inactive)", async () => {
    const freezeOnly = createHarness(TWELVE);
    freezeOnly.preview.request(projectOf({ freezeFrameAt: 1 }), 1.5);
    await settle();
    expect(freezeOnly.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(freezeOnly.renderCalls).toHaveLength(0);

    // 無効な chromaKey は何も足さず、plain と同じ inactive
    const disabled = createHarness(TWELVE);
    disabled.preview.request(projectOf({ chromaKey: { ...CHROMA_ON, enabled: false } }), 1.5);
    await settle();
    expect(disabled.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(disabled.renderCalls).toHaveLength(0);
  });

  it("CK-J-24 補足: opacity キーと chroma の併用は両方を要求し(昇順)、opacity だけの描画は従来どおり", async () => {
    const keys = [
      { id: "k0", time: 0, property: "opacity", value: 0, easing: "linear" },
      { id: "k1", time: 1, property: "opacity", value: 100, easing: "linear" },
    ];
    const both = createHarness(TWELVE);
    both.preview.request(projectOf({ chromaKey: CHROMA_ON, keyframes: keys }), 1.5);
    await both.rendered(1);
    expect(JSON.parse(both.renderCalls[0]!.planJson).requires).toStrictEqual(["fx.chroma", "key.opacity"]);
    const opacityOnly = createHarness(TWELVE);
    opacityOnly.preview.request(projectOf({ keyframes: keys }), 1.5);
    await opacityOnly.rendered(1);
    expect(JSON.parse(opacityOnly.renderCalls[0]!.planJson).requires).toStrictEqual(["key.opacity"]);
  });
});
