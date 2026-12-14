/// <reference types="vite/client" />
/**
 * fx.blend(1D)R3 受け入れテスト(凍結対象): 停止フレーム制御は paused-frame.ts を変更せずに fx.blend を届ける。
 * 正本は SPEC `.omc/plans/render-plan-v2-blend-spec.md` §8(D14)・F11・§10.2(BL-J-20〜23)。
 *
 * 偽のネイティブを使う。ここで確かめるのは JS の制御ロジックだけで、描画の証拠には数えない。
 * builder は本物(blend 付きの実プランが paused-frame を通ることを見るため)。
 * ハーネスは paused-frame-layer-multi.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * BL-J-22 の PREVIEW_OMIT と BL-J-23 は PIN で、実装前から通ってよい。BL-J-20 / 21 は builder が blend を出すまで RED。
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

/** BASE の 14 名(fx.blend が無い) */
const FOURTEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
/** 15 名(fx.blend は index 3) */
const FIFTEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi",
  "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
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

const clipOf = (id: string, uri: string, o: Obj = {}): Obj => ({
  id, sourceUri: uri, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const trackOf = (id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips, ...o,
});

function projectOf(tracks: Obj[]): VideoProject {
  return {
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], tracks,
  } as unknown as VideoProject;
}

/** 実 builder に通す、可視 video トラックを 2 本重ねたプロジェクト。upperOver は 2 本目のクリップの追加項目、baseOver は 1 本目 */
const stackOf = (upperOver: Obj = {}, baseOver: Obj = {}): VideoProject =>
  projectOf([
    trackOf("v1", [clipOf("c1", "file:///tone.mp4", baseOver)]),
    trackOf("v2", [clipOf("c2", "file:///m2.mp4", upperOver)]),
  ]);

type RenderCall = {
  planJson: string;
  frameIndex: number;
  outputUri: string;
  requestId: string;
  d: Deferred<FrameResult>;
  settled: boolean;
};

/** capabilities に null を渡すと、capabilities を公開しない(古い)ネイティブになる。undefined は既定の 15 名 */
function createHarness(capabilities: string[] | null = FIFTEEN) {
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

describe("paused frame preview と fx.blend (BL-J-20〜23)", () => {
  it("BL-J-20 上位クリップに screen を置いたプロジェクトで renderFrame が 1 回呼ばれ、送るプランの requires は [fx.blend, layer.multi]・上位セグメントは blend: screen", async () => {
    const h = createHarness(FIFTEEN);
    h.preview.request(stackOf({ blendMode: "screen" }), 1.5);
    await h.rendered(1);

    expect(h.renderCalls, "renderFrame は 1 回").toHaveLength(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.version).toBe(2);
    expect(sent.requires).toStrictEqual(["fx.blend", "layer.multi"]);
    expect(sent.videoLayers).toHaveLength(2);
    expect(sent.videoLayers[0].segments).toHaveLength(1);
    expect(sent.videoLayers[1].segments).toHaveLength(1);
    expect(sent.videoLayers[1].segments[0].blend, "blend は omit されずにネイティブへ届く").toBe("screen");
    expect(Object.prototype.hasOwnProperty.call(sent.videoLayers[0].segments[0], "blend"), "レイヤー 0 に blend は付かない").toBe(false);
    expect(sent.videoLayers[0].segments[0].uri).toBe("file:///tone.mp4");
    expect(sent.videoLayers[1].segments[0].uri).toBe("file:///m2.mp4");
    expect(sent.audioLayers).toStrictEqual([]);
    expect(sent.texts).toStrictEqual([]);
    expect(h.renderCalls[0]!.frameIndex).toBe(45);
    expect(h.preview.getState()).toStrictEqual({ status: "rendering", frameIndex: 45, shown: null });

    // buildPlan に渡る opts は BASE の omit のまま(fx.blend を足さない)
    expect(h.buildCalls).toHaveLength(1);
    expect(h.buildCalls[0]![2]).toStrictEqual({ omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"] });

    h.succeed(0);
    await h.reached("ready");
    const sequence = h.states
      .map((s) => s.status)
      .filter((s) => s !== "inactive")
      .filter((s, i, all) => i === 0 || all[i - 1] !== s);
    expect(sequence).toStrictEqual(["rendering", "ready"]);
    expect(h.renderCalls, "ready 後も再送しない").toHaveLength(1);
  });

  it("BL-J-20 補足: 11 モードのどれでも blend が届く。他の機能(chroma)との併用では fit, chroma, blend の順で届く", async () => {
    for (const mode of ["multiply", "overlay", "color-dodge", "soft-light", "exclusion"]) {
      const h = createHarness(FIFTEEN);
      h.preview.request(stackOf({ blendMode: mode }), 1.5);
      await h.rendered(1);
      const sent = JSON.parse(h.renderCalls[0]!.planJson);
      expect(sent.videoLayers[1].segments[0].blend, mode).toBe(mode);
    }
    const keyed = createHarness(FIFTEEN);
    keyed.preview.request(stackOf({ blendMode: "screen", chromaKey: { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 } }), 1.5);
    await keyed.rendered(1);
    const sent = JSON.parse(keyed.renderCalls[0]!.planJson);
    expect(sent.requires).toStrictEqual(["fx.blend", "fx.chroma", "layer.multi"]);
    const names = Object.keys(sent.videoLayers[1].segments[0]);
    expect(names.indexOf("blend")).toBe(names.indexOf("chroma") + 1);
  });

  it("BL-J-21 fx.blend の無い capabilities(BASE の 14 名)では unsupported・missing-features・missing は [fx.blend] で、描画しない", async () => {
    const h = createHarness(FOURTEEN);
    h.preview.request(stackOf({ blendMode: "screen" }), 1.5);
    await h.reached("unsupported");
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["fx.blend"] });
    expect(h.renderCalls).toHaveLength(0);
    expect(h.buildCalls, "再ビルドしない").toHaveLength(1);

    // layer.multi も無い古いネイティブでは、昇順で両方が不足
    const older = createHarness(FOURTEEN.filter((name) => name !== "layer.multi"));
    older.preview.request(stackOf({ blendMode: "screen" }), 1.5);
    await older.reached("unsupported");
    expect(older.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["fx.blend", "layer.multi"] });
    expect(older.renderCalls).toHaveLength(0);

    // capabilities を公開しない(古い)ネイティブも、不足として扱う
    const none = createHarness(null);
    none.preview.request(stackOf({ blendMode: "screen" }), 1.5);
    await none.reached("unsupported");
    expect(none.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["fx.blend", "layer.multi"] });
    expect(none.renderCalls).toHaveLength(0);

    // 14 名のネイティブでも、blendMode の無い 2 レイヤーは従来どおり描画される(後方互換)
    const plainTwo = createHarness(FOURTEEN);
    plainTwo.preview.request(stackOf(), 1.5);
    await plainTwo.rendered(1);
    expect(JSON.parse(plainTwo.renderCalls[0]!.planJson).requires).toStrictEqual(["layer.multi"]);
    // normal を明示しても同じ
    const normal = createHarness(FOURTEEN);
    normal.preview.request(stackOf({ blendMode: "normal" }), 1.5);
    await normal.rendered(1);
    expect(JSON.parse(normal.renderCalls[0]!.planJson).requires).toStrictEqual(["layer.multi"]);
  });

  it("BL-J-22 PREVIEW_OMIT は BASE の 4 名のまま(fx.blend は入らない)", () => {
    const { PREVIEW_OMIT } = loadModule();
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"]);
    expect(PREVIEW_OMIT).not.toContain("fx.blend");
    expect(PREVIEW_OMIT).not.toContain("layer.multi");
  });

  it("BL-J-23 レイヤー 0 だけに blendMode がある単一トラックのプロジェクトでは renderFrame が呼ばれない(BASE と同じ inactive)", async () => {
    const h = createHarness(FIFTEEN);
    h.preview.request(projectOf([trackOf("v1", [clipOf("c1", "file:///tone.mp4", { blendMode: "multiply" })])]), 1.5);
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(h.renderCalls).toHaveLength(0);

    // 2 本目が空(1 本だけ)でも、レイヤー 0 の blendMode は無視されて inactive
    const emptySecond = projectOf([
      trackOf("v1", [clipOf("c1", "file:///tone.mp4", { blendMode: "screen" })]),
      trackOf("v2", []),
    ]);
    const second = createHarness(FIFTEEN);
    second.preview.request(emptySecond, 1.5);
    await settle();
    expect(second.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(second.renderCalls).toHaveLength(0);

    // 2 本目が hidden でも同じ
    const hidden = projectOf([
      trackOf("v1", [clipOf("c1", "file:///tone.mp4")]),
      trackOf("v2", [clipOf("c2", "file:///m2.mp4", { blendMode: "screen" })], { isHidden: true }),
    ]);
    const third = createHarness(FIFTEEN);
    third.preview.request(hidden, 1.5);
    await settle();
    expect(third.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(third.renderCalls).toHaveLength(0);
  });

  it("BL-J-23 補足: レイヤー 0 に blendMode があっても、上位が blend 無しなら requires は layer.multi だけで 14 名のネイティブでも描画される", async () => {
    const h = createHarness(FOURTEEN);
    h.preview.request(stackOf({}, { blendMode: "multiply" }), 1.5);
    await h.rendered(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.requires).toStrictEqual(["layer.multi"]);
    expect(JSON.stringify(sent)).not.toContain('"blend"');
    expect(h.preview.getState().status).toBe("rendering");
  });
});
