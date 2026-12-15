/// <reference types="vite/client" />
/**
 * fx.mask R3 受け入れテスト(凍結対象): 停止フレーム制御が fx.mask を届ける。
 * 正本は SPEC `.omc/plans/render-plan-v2-mask-spec.md` §8・§10.2(MK-J-30〜34)。
 *
 * 偽のネイティブを使う。ここで確かめるのは JS の制御ロジックだけで、描画の証拠には数えない。
 * builder は本物(masks 付きの実プランが paused-frame を通ることを見るため)。
 * ハーネスは paused-frame-blend.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * MK-J-32 は PIN で、実装前から通ってよい。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import type { RenderPlan } from "../lib/render-plan";
import { buildRenderPlan } from "../lib/render-plan";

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
  | { status: "unsupported"; reason: string; missing: string[] }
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
  PREVIEW_OMIT: readonly string[];
  createPausedFramePreview: (deps: PausedFrameDeps) => PausedFramePreview;
}

const MODULE_PATH = "../lib/preview/paused-frame.ts";
const previewModules = import.meta.glob<Partial<PausedFrameModule>>("../lib/preview/paused-frame.ts", { eager: true });

function loadModule(): PausedFrameModule {
  const mod = previewModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/preview/paused-frame.ts がありません").toBeDefined();
  expect(typeof mod?.createPausedFramePreview).toBe("function");
  return mod as PausedFrameModule;
}

/** BASE の 15 名(fx.mask が無い) */
const FIFTEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi",
  "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
/** 16 名(fx.mask は index 5) */
const SIXTEEN = [...FIFTEEN.slice(0, 5), "fx.mask", ...FIFTEEN.slice(5)];
const OMIT_FOUR = ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"];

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
const mask = (o: Obj = {}, id = "mask_1"): Obj => ({
  id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o,
});
const DEFAULT_WIRE = { shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false };

/** 可視 video トラック 1 本・クリップ 1 つのプロジェクト。over はクリップの追加項目 */
function soloOf(over: Obj = {}): VideoProject {
  const clip = { id: "c1", sourceUri: "file:///tone.mp4", name: "c1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...over };
  const track = { id: "v1", type: "video", label: "v1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips: [clip] };
  return {
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], tracks: [track],
  } as unknown as VideoProject;
}

type RenderCall = { planJson: string; frameIndex: number; outputUri: string; requestId: string; d: Deferred<FrameResult> };

function createHarness(capabilities: string[] = SIXTEEN) {
  const { createPausedFramePreview } = loadModule();
  const renderCalls: RenderCall[] = [];
  const buildCalls: unknown[][] = [];
  let requestSeq = 0;
  let outputSeq = 0;

  const native = {
    capabilities,
    renderFrameVersion: 1,
    renderFrame(planJson: string, frameIndex: number, outputUri: string, requestId: string) {
      const d = deferred<FrameResult>();
      renderCalls.push({ planJson, frameIndex, outputUri, requestId, d });
      return d.promise;
    },
    cancelFrame: () => Promise.resolve(),
  };

  const preview = createPausedFramePreview({
    native: native as unknown as FrameNativeModule,
    buildPlan(project, settings, opts) {
      buildCalls.push([project, settings, opts]);
      return buildRenderPlan(project as unknown as RawProject, settings, opts);
    },
    newRequestId: () => `req-${++requestSeq}`,
    newOutputUri: () => `file:///cache/preview_frame_${++outputSeq}.png`,
    deleteFile: () => Promise.resolve(),
    sweepStale: () => Promise.resolve(),
  });

  function succeed(index: number) {
    const call = renderCalls[index]!;
    call.d.resolve({ uri: call.outputUri, width: 854, height: 480, frameIndex: call.frameIndex });
  }
  const rendered = (count: number) => until(() => renderCalls.length >= count, `renderFrame call #${count}`);
  const reached = (status: PausedFrameState["status"]) =>
    until(() => preview.getState().status === status, `state ${status}(現在 ${preview.getState().status})`);

  return { preview, renderCalls, buildCalls, succeed, rendered, reached };
}

describe("paused frame preview と fx.mask (MK-J-30〜34)", () => {
  it("MK-J-30 マスクだけを持つ単一トラックで renderFrame が 1 回呼ばれ、requires は [fx.mask]・セグメントが masks を持つ", async () => {
    const h = createHarness();
    h.preview.request(soloOf({ masks: [mask()] }), 1.5);
    await h.rendered(1);
    expect(h.renderCalls).toHaveLength(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.version).toBe(2);
    expect(sent.requires).toStrictEqual(["fx.mask"]);
    expect(sent.videoLayers[0].segments[0].masks).toStrictEqual([DEFAULT_WIRE]);
    expect(h.renderCalls[0]!.frameIndex).toBe(45);
    h.succeed(0);
    await h.reached("ready");
    expect(h.renderCalls, "ready 後も再送しない").toHaveLength(1);
  });

  it("MK-J-31 fx.mask の無い 15 名のネイティブでは unsupported・missing [fx.mask] で、描画しない", async () => {
    const h = createHarness(FIFTEEN);
    h.preview.request(soloOf({ masks: [mask()] }), 1.5);
    await h.reached("unsupported");
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["fx.mask"] });
    expect(h.renderCalls).toHaveLength(0);
  });

  it("MK-J-32 PREVIEW_OMIT は BASE の 4 名のまま", () => {
    const { PREVIEW_OMIT } = loadModule();
    expect([...PREVIEW_OMIT]).toStrictEqual(OMIT_FOUR);
  });

  it("MK-J-33 マスクと crop を併せ持つクリップは requires [fx.mask] で送られ、masks を持ち geom を持たない", async () => {
    const h = createHarness();
    h.preview.request(soloOf({ masks: [mask()], crop: { top: 10, right: 10, bottom: 10, left: 10 } }), 1.5);
    await h.rendered(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.requires).toStrictEqual(["fx.mask"]);
    const segment = sent.videoLayers[0].segments[0];
    expect(segment.masks).toStrictEqual([DEFAULT_WIRE]);
    expect(Object.prototype.hasOwnProperty.call(segment, "geom")).toBe(false);
    expect(h.buildCalls[0]![2]).toStrictEqual({ omit: OMIT_FOUR });
  });

  it("MK-J-34 有効マスク 9 個のクリップでは renderFrame が呼ばれず、状態が error / E_UNKNOWN", async () => {
    const h = createHarness();
    h.preview.request(soloOf({ masks: Array.from({ length: 9 }, (_, i) => mask({ x: i }, `m${i}`)) }), 1.5);
    await h.reached("error");
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "error", code: "E_UNKNOWN" });
    expect(h.renderCalls).toHaveLength(0);
  });
});
