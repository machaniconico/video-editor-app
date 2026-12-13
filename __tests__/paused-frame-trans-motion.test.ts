/// <reference types="vite/client" />
/**
 * trans.motion R3 受け入れテスト(凍結対象): 停止フレーム制御が trans.motion でも有効になる。
 * 正本は SPEC `.omc/plans/render-plan-v2-trans-motion-spec.md` §7.4 と §9.2 のファイル D(TM-B-39〜41)。
 *
 * 偽のネイティブを使う。ここで確かめるのは JS の制御ロジックだけで、描画の証拠には数えない。
 * ハーネスは paused-frame-trans-fade.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * TM-B-41 の境界のうち PREVIEW_OMIT、time.freeze だけ・v1 は inactive は PIN で、実装前から通ってよい。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import type { RenderPlan } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §7.4 の公開型(型の witness)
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

const EIGHT = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade"];
const NINE = [...EIGHT, "trans.motion"];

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

const TRANSITION_IN = { type: "slide-left", durationSec: 0.5 };
const FADE_IN = { type: "fade", durationSec: 0.5 };
const OPACITY_KEYS = [
  { prop: "opacity", t: 1, v: 0, ease: "ease-out" },
  { prop: "opacity", t: 2, v: 1, ease: "ease-out" },
];

/** 偽の project。builder も偽物なので、使うのは参照の同一性と、偽プランの `requires` / 切替 / キーだけ */
type PlanSpec = { requires: string[] | null; transitionIn: unknown | null; keyframes: unknown[] | null };
const fakeProject = (spec: PlanSpec): VideoProject => ({ id: "p1", spec }) as unknown as VideoProject;

/** 偽の builder の出力。送信時に texts と audioLayers が空になることを見るため、どちらも非空にする */
function fakePlan({ requires, transitionIn, keyframes }: PlanSpec): RenderPlan {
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

function createHarness(capabilities: string[] | undefined = NINE) {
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

describe("paused frame preview と trans.motion (TM-B-39〜41)", () => {
  it("TM-B-39 trans.motion だけのプランでも描く", async () => {
    const spec: PlanSpec = { requires: ["trans.motion"], transitionIn: TRANSITION_IN, keyframes: null };
    const h = createHarness(NINE);
    h.preview.request(fakeProject(spec), 1.5);
    await h.rendered(1);

    expect(h.renderCalls).toHaveLength(1);
    const sent = JSON.parse(h.renderCalls[0]!.planJson);
    expect(sent.requires).toStrictEqual(["trans.motion"]);
    expect(sent.videoLayers[0].segments[0].transitionIn).toStrictEqual(TRANSITION_IN);
    expect(sent.texts).toStrictEqual([]);
    expect(sent.audioLayers).toStrictEqual([]);
    expect(sent).toStrictEqual(JSON.parse(JSON.stringify({ ...fakePlan(spec), texts: [], audioLayers: [] })));
    expect(h.renderCalls[0]!.frameIndex).toBe(45);
    expect(h.preview.getState()).toStrictEqual({ status: "rendering", frameIndex: 45, shown: null });

    h.succeed(0);
    await h.reached("ready");
    const sequence = h.states
      .map((s) => s.status)
      .filter((s) => s !== "inactive")
      .filter((s, i, all) => i === 0 || all[i - 1] !== s);
    expect(sequence).toStrictEqual(["rendering", "ready"]);
  });

  it("TM-B-40 機能不足では描かず、縮退の再ビルドもしない", async () => {
    const only = createHarness(EIGHT);
    only.preview.request(fakeProject({ requires: ["trans.motion"], transitionIn: TRANSITION_IN, keyframes: null }), 1.5);
    await only.reached("unsupported");
    await settle();
    expect(only.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["trans.motion"] });
    expect(only.renderCalls).toHaveLength(0);

    const both = createHarness(EIGHT);
    both.preview.request(
      fakeProject({ requires: ["trans.fade", "trans.motion"], transitionIn: TRANSITION_IN, keyframes: null }),
      1.5,
    );
    await both.reached("unsupported");
    await settle();
    expect(both.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["trans.motion"] });
    expect(both.renderCalls).toHaveLength(0);
    expect(both.buildCalls, "trans.motion だけを落として描き直さない").toHaveLength(1);
  });

  it("TM-B-41 境界: PREVIEW_OMIT は変わらず、対象機能の無いプランは何もしない", async () => {
    const { PREVIEW_OMIT } = loadModule();
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"]);

    const motion = createHarness(NINE);
    motion.preview.request(fakeProject({ requires: ["trans.motion"], transitionIn: TRANSITION_IN, keyframes: null }), 1.5);
    await motion.rendered(1);
    expect(motion.buildCalls).toHaveLength(1);
    expect(motion.buildCalls[0]![2], "buildPlan に渡る opts").toStrictEqual({ omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"] });

    // fade と opacity キーが混在しても、従来どおり描く
    const mixedFade = createHarness(NINE);
    mixedFade.preview.request(
      fakeProject({ requires: ["key.opacity", "trans.fade"], transitionIn: FADE_IN, keyframes: OPACITY_KEYS }),
      1.5,
    );
    await mixedFade.rendered(1);
    expect(mixedFade.buildCalls[0]![2], "fade でも opts は同じ").toStrictEqual({
      omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"],
    });

    const freezeOnly = createHarness(NINE);
    freezeOnly.preview.request(fakeProject({ requires: ["time.freeze"], transitionIn: null, keyframes: null }), 1.5);
    await settle();
    expect(freezeOnly.buildCalls).toHaveLength(1);
    expect(freezeOnly.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(freezeOnly.renderCalls).toHaveLength(0);

    const v1 = createHarness(NINE);
    v1.preview.request(fakeProject({ requires: null, transitionIn: null, keyframes: null }), 1.5);
    await settle();
    expect(v1.buildCalls).toHaveLength(1);
    expect(v1.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(v1.renderCalls).toHaveLength(0);
  });
});
