/// <reference types="vite/client" />
/**
 * audio.duck(Track 1B-2)R3 受け入れテスト(凍結対象): 停止フレーム制御は audio.duck も無視する。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-duck-spec.md` §9.4 と §11.1 のファイル D(AD-J-43〜44)。
 *
 * 偽のネイティブを使う。ここで確かめるのは JS の制御ロジックだけで、描画の証拠には数えない。
 * ハーネスは paused-frame-audio-fx.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * AD-J-44 の PREVIEW_OMIT・trans.motion の送信 JSON・buildPlan の引数は PIN で、実装前から通ってよい。
 * AD-J-43 は paused-frame.ts が audio.duck を除くまで RED。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan";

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

const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };
const FADE = { start: 1, end: 3, inSec: 0.5, outSec: 0.5 };
const DUCK = { points: [[1, 1], [1.5, 0.3], [2.5, 0.3], [3, 1]] };
const TRANSITION_IN = { type: "slide-left", durationSec: 0.5 };
const OPACITY_KEYS = [
  { prop: "opacity", t: 1, v: 0, ease: "ease-out" },
  { prop: "opacity", t: 2, v: 1, ease: "ease-out" },
];

/** 偽の project。builder も偽物なので、使うのは参照の同一性と、偽プランの `requires` / 切替 / キーだけ */
type PlanSpec = { requires: string[] | null; transitionIn: unknown | null; keyframes: unknown[] | null };
const fakeProject = (spec: PlanSpec): VideoProject => ({ id: "p1", spec }) as unknown as VideoProject;

/**
 * 偽の builder の出力。送信時に texts と audioLayers が空になることを見るため、どちらも非空にする。
 * requires に audio.* があれば、音声 segment にも対応する eq / fade / duck を持たせる。
 */
function fakePlan({ requires, transitionIn, keyframes }: PlanSpec): RenderPlan {
  const audioFx = {
    ...(requires?.includes("audio.eq") ? { eq: VOICE } : {}),
    ...(requires?.includes("audio.fade") ? { fade: FADE } : {}),
    ...(requires?.includes("audio.duck") ? { duck: DUCK } : {}),
  };
  return {
    version: requires ? 2 : 1,
    ...(requires ? { requires } : {}),
    output: {
      width: 854, height: 480, videoBitrate: 2_500_000, audioBitrate: 128_000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec: 3, background: [0, 0, 0, 1],
    },
    videoLayers: [{
      id: "v1",
      segments: [{
        clipId: "c1", uri: "file:///white.mp4", start: 1, end: 3, sourceIn: 0, sourceOut: 2, speed: 1, fit: "contain",
        ...(transitionIn ? { transitionIn } : {}),
        ...(keyframes ? { keyframes } : {}),
      }],
    }],
    audioLayers: [{
      id: "v1", kind: "clip",
      segments: [{ uri: "file:///white.mp4", start: 1, end: 3, sourceIn: 0, sourceOut: 2, speed: 1, gain: 1, preservePitch: true, ...audioFx }],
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

/** buildPlan が偽(既定)か、本物の builder(real: true)かを選べるハーネス */
function createHarness(capabilities: string[] | undefined = THIRTEEN, real = false) {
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
      if (real) return buildRenderPlan(project, settings, opts);
      return fakePlan((project as unknown as { spec: PlanSpec }).spec);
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

describe("paused frame preview と audio.duck (AD-J-43〜44)", () => {
  it("AD-J-43 audio.duck は requires から除いて判定・送信し、旧ネイティブでも描ける。音声機能だけなら何もしない", async () => {
    const spec: PlanSpec = { requires: ["audio.duck", "key.opacity"], transitionIn: null, keyframes: OPACITY_KEYS };
    const h = createHarness(THIRTEEN);
    h.preview.request(fakeProject(spec), 1.5);
    await h.rendered(1);

    expect(h.renderCalls, "renderFrame は 1 回").toHaveLength(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.requires).toStrictEqual(["key.opacity"]);
    expect(sent.audioLayers).toStrictEqual([]);
    expect(sent.texts).toStrictEqual([]);
    expect(h.renderCalls[0]!.planJson).toBe(
      JSON.stringify({ ...fakePlan(spec), requires: ["key.opacity"], texts: [], audioLayers: [] }),
    );
    expect(h.renderCalls[0]!.planJson, "duck 語彙は送られない").not.toContain("duck");
    expect(h.renderCalls[0]!.frameIndex).toBe(45);
    expect(h.preview.getState()).toStrictEqual({ status: "rendering", frameIndex: 45, shown: null });

    h.succeed(0);
    await h.reached("ready");
    const sequence = h.states
      .map((s) => s.status)
      .filter((s) => s !== "inactive")
      .filter((s, i, all) => i === 0 || all[i - 1] !== s);
    expect(sequence).toStrictEqual(["rendering", "ready"]);

    // audio.duck だけ、audio.duck + 他の音声機能だけ → inactive・描画 0 回
    for (const requires of [["audio.duck"], ["audio.duck", "audio.eq", "audio.fade"], ["audio.duck", "audio.eq"], ["audio.duck", "audio.fade"]]) {
      const only = createHarness(THIRTEEN);
      only.preview.request(fakeProject({ requires, transitionIn: null, keyframes: null }), 1.5);
      await settle();
      expect(only.buildCalls, `${requires} build 1 回`).toHaveLength(1);
      expect(only.preview.getState(), `${requires}`).toStrictEqual({ status: "inactive" });
      expect(only.renderCalls, `${requires} 描画`).toHaveLength(0);
    }

    // 不足の報告は audio.duck を除く(capabilities に audio.duck があるかどうかに関係なく)
    const missing = createHarness(["geom.crop", "geom.flip"]);
    missing.preview.request(fakeProject({ requires: ["audio.duck", "trans.motion"], transitionIn: TRANSITION_IN, keyframes: null }), 1.5);
    await missing.reached("unsupported");
    await settle();
    expect(missing.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["trans.motion"] });
    expect(missing.renderCalls).toHaveLength(0);
    expect(missing.buildCalls, "audio.duck を落とした再ビルドはしない").toHaveLength(1);
  });

  it("AD-J-44 不変: PREVIEW_OMIT と buildPlan の引数は変わらず、本物の builder + ダッキング BED でも duck は送られない", async () => {
    const { PREVIEW_OMIT } = loadModule();
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"]);

    // buildPlan に渡るオプションの Object.keys は ["omit"] だけ(duck を渡さない)
    const spec: PlanSpec = { requires: ["audio.duck", "key.opacity"], transitionIn: null, keyframes: OPACITY_KEYS };
    const fake = createHarness(THIRTEEN);
    fake.preview.request(fakeProject(spec), 1.5);
    await fake.rendered(1);
    expect(fake.buildCalls).toHaveLength(1);
    expect(Object.keys(fake.buildCalls[0]![2] as object)).toStrictEqual(["omit"]);
    expect(fake.buildCalls[0]![2]).toStrictEqual({ omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"] });

    // 実 builder + ダッキングする BED + opacity キーのプロジェクト
    const project = {
      id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
      trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
      frameLayout: "single", frameSlots: [],
      tracks: [
        {
          id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
          clips: [{
            id: "c1", sourceUri: "file:///voice.mp4", name: "c1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1,
            keyframes: [
              { id: "kf_a", time: 0, property: "opacity", value: 0, easing: "ease-out" },
              { id: "kf_b", time: 1, property: "opacity", value: 100, easing: "ease-out" },
            ],
          }],
        },
        {
          id: "b1", type: "bgm", label: "B1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
          clips: [{
            id: "b1", sourceUri: "file:///bed.m4a", name: "b1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1,
            autoDuck: true, autoDuckAmount: 50,
          }],
        },
      ],
    } as unknown as VideoProject;
    const real = createHarness(THIRTEEN, true);
    real.preview.request(project, 1.5);
    await real.rendered(1);
    expect(real.renderCalls[0]!.planJson, "送信 JSON に duck 語彙を含まない").not.toMatch(/"duck"|audio\.duck/);
    expect(JSON.parse(real.renderCalls[0]!.planJson).requires).toStrictEqual(["key.opacity"]);
    expect(Object.keys(real.buildCalls[0]![2] as object)).toStrictEqual(["omit"]);

    // trans.motion だけの偽プランは、従来どおり texts と audioLayers だけが空になる(バイト一致)
    const motion: PlanSpec = { requires: ["trans.motion"], transitionIn: TRANSITION_IN, keyframes: null };
    const h = createHarness(THIRTEEN);
    h.preview.request(fakeProject(motion), 1.5);
    await h.rendered(1);
    expect(h.renderCalls[0]!.planJson).toBe(JSON.stringify({ ...fakePlan(motion), texts: [], audioLayers: [] }));
  });
});
