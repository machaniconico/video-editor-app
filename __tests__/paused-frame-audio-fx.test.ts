/// <reference types="vite/client" />
/**
 * audio.eq / audio.fade(1B)R3 受け入れテスト(凍結対象): 停止フレーム制御は音声機能を無視する。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-fx-spec.md` §8.4 と §10.2 のファイル D(AF-B-42〜45)。
 *
 * 偽のネイティブを使う。ここで確かめるのは JS の制御ロジックだけで、描画の証拠には数えない。
 * ハーネスは paused-frame-trans-motion.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * AF-B-43、AF-B-44 の PREVIEW_OMIT・trans.motion の送信 JSON・v1 は inactive は PIN で、実装前から通ってよい。
 * AF-B-42・45 と AF-B-44 の音声混在の assert は paused-frame.ts が音声機能を除くまで RED。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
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

const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };
const FADE = { start: 1, end: 3, inSec: 0.5, outSec: 0.5 };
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
 * requires に audio.* があれば、音声 segment にも対応する eq / fade を持たせる。
 */
function fakePlan({ requires, transitionIn, keyframes }: PlanSpec): RenderPlan {
  const audioFx = {
    ...(requires?.includes("audio.eq") ? { eq: VOICE } : {}),
    ...(requires?.includes("audio.fade") ? { fade: FADE } : {}),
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

describe("paused frame preview と audio.* (AF-B-42〜45)", () => {
  it("AF-B-42 音声機能は requires から除いて判定・送信し、旧ネイティブでも描ける", async () => {
    const spec: PlanSpec = { requires: ["audio.eq", "audio.fade", "key.opacity"], transitionIn: null, keyframes: OPACITY_KEYS };
    const h = createHarness(NINE);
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

  it("AF-B-43 音声機能だけのプランは何もしない(inactive・描画 0 回)", async () => {
    for (const requires of [["audio.eq"], ["audio.fade"], ["audio.eq", "audio.fade"]]) {
      const h = createHarness(NINE);
      h.preview.request(fakeProject({ requires, transitionIn: null, keyframes: null }), 1.5);
      await settle();
      expect(h.buildCalls, `${requires} build 1 回`).toHaveLength(1);
      expect(h.preview.getState(), `${requires}`).toStrictEqual({ status: "inactive" });
      expect(h.renderCalls, `${requires} 描画`).toHaveLength(0);
    }
  });

  it("AF-B-44 不変: 音声機能を含まないプランの送信 JSON と PREVIEW_OMIT は変わらず、v1 は inactive", async () => {
    const { PREVIEW_OMIT } = loadModule();
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"]);

    const spec: PlanSpec = { requires: ["trans.motion"], transitionIn: TRANSITION_IN, keyframes: null };
    const h = createHarness(NINE);
    h.preview.request(fakeProject(spec), 1.5);
    await h.rendered(1);
    expect(h.renderCalls[0]!.planJson, "音声機能を含まないプランはバイト一致").toBe(
      JSON.stringify({ ...fakePlan(spec), texts: [], audioLayers: [] }),
    );
    expect(h.buildCalls).toHaveLength(1);
    expect(h.buildCalls[0]![2], "buildPlan に渡る opts").toStrictEqual({ omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"] });

    // 音声機能が混ざる場合も、buildPlan に渡す omit は同じ
    const mixed = createHarness(NINE);
    mixed.preview.request(fakeProject({ requires: ["audio.eq", "key.opacity"], transitionIn: null, keyframes: OPACITY_KEYS }), 1.5);
    await mixed.rendered(1);
    expect(mixed.buildCalls[0]![2], "audio 混在でも opts は同じ").toStrictEqual({
      omit: ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"],
    });

    // v1 プラン(requires 無し): 何もせず、送信しない
    const v1 = createHarness(NINE);
    v1.preview.request(fakeProject({ requires: null, transitionIn: null, keyframes: null }), 1.5);
    await settle();
    expect(v1.buildCalls).toHaveLength(1);
    expect(v1.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(v1.renderCalls).toHaveLength(0);

    // time.freeze だけ: 従来どおり inactive
    const freezeOnly = createHarness(NINE);
    freezeOnly.preview.request(fakeProject({ requires: ["time.freeze"], transitionIn: null, keyframes: null }), 1.5);
    await settle();
    expect(freezeOnly.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(freezeOnly.renderCalls).toHaveLength(0);
  });

  it("AF-B-45 不足の報告は音声機能を除く", async () => {
    const h = createHarness(["geom.crop", "geom.flip"]);
    h.preview.request(fakeProject({ requires: ["audio.eq", "trans.motion"], transitionIn: TRANSITION_IN, keyframes: null }), 1.5);
    await h.reached("unsupported");
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["trans.motion"] });
    expect(h.renderCalls).toHaveLength(0);

    const both = createHarness(["geom.crop", "geom.flip"]);
    both.preview.request(
      fakeProject({ requires: ["audio.eq", "audio.fade", "key.opacity", "trans.motion"], transitionIn: TRANSITION_IN, keyframes: OPACITY_KEYS }),
      1.5,
    );
    await both.reached("unsupported");
    await settle();
    expect(both.preview.getState()).toStrictEqual({ status: "unsupported", reason: "missing-features", missing: ["key.opacity", "trans.motion"] });
    expect(both.renderCalls).toHaveLength(0);
    expect(both.buildCalls, "音声機能を落とした再ビルドはしない").toHaveLength(1);
  });
});
