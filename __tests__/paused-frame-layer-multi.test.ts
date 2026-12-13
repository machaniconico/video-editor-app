/// <reference types="vite/client" />
/**
 * layer.multi(1C-2)R3 受け入れテスト(凍結対象): 停止フレーム制御は layer.multi を有効化条件に数える。
 * 正本は SPEC `.omc/plans/render-plan-v2-layer-multi-spec.md` §8 と §10.2(LM-J-40〜44)。
 *
 * 偽のネイティブを使う。ここで確かめるのは JS の制御ロジックだけで、描画の証拠には数えない。
 * builder は本物(2 レイヤーの実プランが paused-frame を通ることを見るため)。
 * ハーネスは paused-frame-chroma.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * LM-J-42 の PREVIEW_OMIT は PIN で、実装前から通ってよい。他は builder が layer.multi を出し、
 * paused-frame.ts が有効化条件に足すまで RED。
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

const TWELVE = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker",
  "time.freeze", "trans.fade", "trans.motion",
];
const THIRTEEN = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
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
const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };

const clipOf = (id: string, uri: string, o: Obj = {}): Obj => ({
  id, sourceUri: uri, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const trackOf = (id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips, ...o,
});

/** 実 builder に通す、可視 video トラックを count 本重ねたプロジェクト。upperOver は 2 本目のクリップの追加項目 */
function stackOf(count: number, upperOver: Obj = {}): VideoProject {
  const tracks: Obj[] = [];
  for (let i = 0; i < count; i++) {
    tracks.push(trackOf(`v${i + 1}`, [clipOf(`c${i + 1}`, i === 0 ? "file:///tone.mp4" : `file:///m${i + 1}.mp4`, i === 1 ? upperOver : {})]));
  }
  return {
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], tracks,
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

/** capabilities に null を渡すと、capabilities を公開しない(古い)ネイティブになる。undefined は既定の 13 名 */
function createHarness(capabilities: string[] | null = THIRTEEN) {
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

describe("paused frame preview と layer.multi (LM-J-40〜44)", () => {
  it("LM-J-40 他の v2 feature を使わない 2 レイヤーのプロジェクトで renderFrame が 1 回呼ばれ、送るプランの requires は layer.multi・videoLayers は 2 要素", async () => {
    const h = createHarness(THIRTEEN);
    h.preview.request(stackOf(2), 1.5);
    await h.rendered(1);

    expect(h.renderCalls, "renderFrame は 1 回").toHaveLength(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.version).toBe(2);
    expect(sent.requires).toStrictEqual(["layer.multi"]);
    expect(sent.videoLayers).toHaveLength(2);
    expect(sent.videoLayers[0].segments).toHaveLength(1);
    expect(sent.videoLayers[1].segments).toHaveLength(1);
    expect(sent.videoLayers[0].segments[0].uri).toBe("file:///tone.mp4");
    expect(sent.videoLayers[1].segments[0].uri).toBe("file:///m2.mp4");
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

  it("LM-J-41 layer.multi の無い capabilities では unsupported・missing-features・missing は layer.multi で、描画しない", async () => {
    for (const capabilities of [TWELVE, ["geom.crop", "geom.flip"]]) {
      const h = createHarness(capabilities);
      h.preview.request(stackOf(2), 1.5);
      await h.reached("unsupported");
      await settle();
      expect(h.preview.getState(), capabilities.join()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["layer.multi"] });
      expect(h.renderCalls).toHaveLength(0);
      expect(h.buildCalls, "再ビルドしない").toHaveLength(1);
    }
    // capabilities を公開しない(古い)ネイティブも、不足として扱う
    const none = createHarness(null);
    none.preview.request(stackOf(2), 1.5);
    await none.reached("unsupported");
    expect(none.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["layer.multi"] });
    expect(none.renderCalls).toHaveLength(0);
  });

  it("LM-J-42 PREVIEW_OMIT は BASE の 4 名のまま(layer.multi は入らない)", () => {
    const { PREVIEW_OMIT } = loadModule();
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"]);
  });

  it("LM-J-42 補足: 2 レイヤーのプロジェクトでも buildPlan に渡る opts は BASE の omit のまま", async () => {
    const h = createHarness(THIRTEEN);
    h.preview.request(stackOf(2), 1.5);
    await h.rendered(1);
    expect(h.buildCalls).toHaveLength(1);
    expect(h.buildCalls[0]![2], "buildPlan に渡る opts").toStrictEqual({ omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"] });
  });

  it("LM-J-43 上位クリップに audioEq があっても、送る requires は layer.multi だけで、音声は送らない", async () => {
    const project = stackOf(2, { audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 });
    const built = buildRenderPlan(project as unknown as RawProject, { quality: "high", fps: 30, codec: "h264" });
    expect(built.requires, "前提: 素の builder は音声機能と layer.multi を要求する").toStrictEqual(["audio.eq", "audio.fade", "layer.multi"]);

    const h = createHarness(THIRTEEN);
    h.preview.request(project, 1.5);
    await h.rendered(1);
    expect(h.renderCalls).toHaveLength(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.requires).toStrictEqual(["layer.multi"]);
    expect(sent.audioLayers).toStrictEqual([]);
    expect(sent.videoLayers).toHaveLength(2);

    // 音声機能だけを持つネイティブ(layer.multi なし)は、音声を落としても layer.multi が不足
    const old = createHarness(TWELVE);
    old.preview.request(project, 1.5);
    await old.reached("unsupported");
    expect(old.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["layer.multi"] });
    expect(old.renderCalls).toHaveLength(0);
  });

  it("LM-J-44 可視 5 本のプロジェクトは { status: error, code: E_UNKNOWN } で、描画しない", async () => {
    const h = createHarness(THIRTEEN);
    h.preview.request(stackOf(5), 1.5);
    await h.reached("error");
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "error", code: "E_UNKNOWN" });
    expect(h.renderCalls).toHaveLength(0);
    // 4 本は描画される
    const four = createHarness(THIRTEEN);
    four.preview.request(stackOf(4), 1.5);
    await four.rendered(1);
    expect(JSON.parse(four.renderCalls[0]!.planJson).videoLayers).toHaveLength(4);
  });

  it("LM-J-40 補足: 1 本だけ(2 本目が空)のプロジェクトは従来どおり inactive のまま", async () => {
    const h = createHarness(THIRTEEN);
    const single = stackOf(2);
    (single as unknown as { tracks: { clips: unknown[] }[] }).tracks[1]!.clips = [];
    h.preview.request(single, 1.5);
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(h.renderCalls).toHaveLength(0);
  });
});
