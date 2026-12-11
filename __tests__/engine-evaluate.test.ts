/// <reference types="vite/client" />
/**
 * R3 受け入れテスト(凍結対象): 純 TS の `evaluateFrame(plan, t)`。
 * 正本は Fable preflight 契約(`lib/engine/evaluate.ts` スライス)の §1〜§5。EF-01〜EF-24 は §5 の表に対応する。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュールが無い間は、各テストがフィクスチャの前提を確認したあと公開 API の expect で失敗する。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TextOverlay, TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";
import type { RenderPlan, Sec, TextLayer } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// 契約 §2 の公開型(型の witness。本番モジュールが無くても型検査できるようにする)
// ---------------------------------------------------------------------------

interface VideoLayerState {
  layerId: string;
  clipId: string;
  uri: string;
  sourceTime: Sec;
  crop: { t: number; r: number; b: number; l: number };
  flipH: boolean;
  flipV: boolean;
  look: { lutId: string } | null;
}

interface AudioState {
  layerId: string;
  uri: string;
  sourceTime: Sec;
  gain: number;
}

interface FrameState {
  t: Sec;
  video: VideoLayerState[];
  texts: TextLayer[];
  audio: AudioState[];
}

interface EvaluateErrorShape extends Error {
  code: "UNSUPPORTED_VERSION" | "UNSUPPORTED_FEATURE";
  features: string[];
}

interface EvaluatorModule {
  evaluateFrame: (plan: RenderPlan, t: Sec) => FrameState;
  EvaluateError: new (...args: never[]) => EvaluateErrorShape;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/engine/evaluate.ts";
const evaluatorModules = import.meta.glob<Partial<EvaluatorModule>>("../lib/engine/evaluate.ts", { eager: true });

/** 本番モジュールと公開 API の存在を確認して返す。例外を捕捉する処理の外で呼ぶこと */
function loadEvaluator(): EvaluatorModule {
  const mod = evaluatorModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/engine/evaluate.ts がありません").toBeDefined();
  expect(typeof mod?.evaluateFrame, "lib/engine/evaluate.ts は関数 evaluateFrame を export すること").toBe("function");
  expect(typeof mod?.EvaluateError, "lib/engine/evaluate.ts はクラス EvaluateError を export すること").toBe("function");
  return mod as EvaluatorModule;
}

const evaluate = (plan: RenderPlan, t: Sec): FrameState => loadEvaluator().evaluateFrame(plan, t);

// ---------------------------------------------------------------------------
// 共通ヘルパー(project / clip / track / overlay / deepFreeze は render-plan-v2-geom.test.ts と同じ定義)
// ---------------------------------------------------------------------------

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };

function project(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "geom fixture",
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
    tracks: [],
    ...overrides,
  };
}

function clip(id: string, overrides: Record<string, unknown> = {}): TimelineClip {
  return {
    id,
    sourceUri: `file:///${id}.mp4`,
    name: id,
    duration: 10,
    trimStart: 0,
    trimEnd: 10,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    ...overrides,
  } as TimelineClip;
}

function track(type: TimelineTrack["type"], clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack {
  return { id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "#fff", ...overrides };
}

function overlay(id: string, overrides: Partial<TextOverlay> = {}): TextOverlay {
  return {
    id, text: id, fontSize: 10, color: "#fff", position: "center", bold: false, italic: false,
    x: 25, y: 50, rotation: 0, startTime: 0, endTime: 10, ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** x(正の有限数)の直前の倍精度値 */
function prev(x: number): number {
  const float = new Float64Array([x]);
  const bits = new BigUint64Array(float.buffer);
  bits[0] -= 1n;
  return float[0];
}

const EMPTY = (t: Sec): FrameState => ({ t, video: [], texts: [], audio: [] });
const Z = { t: 0, r: 0, b: 0, l: 0 };

const planOf = (overrides: Partial<VideoProject>): RenderPlan => buildRenderPlan(project(overrides), S);
const oneClip = (o: Record<string, unknown> = {}, id = "c1"): RenderPlan =>
  planOf({ tracks: [track("video", [clip(id, o)])] });

const clipTimes = (state: FrameState) => state.video.map((v) => [v.clipId, v.sourceTime]);
const textIds = (state: FrameState) => state.texts.map((text) => text.id);
const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function objectsIn(value: unknown, found = new Set<object>()): Set<object> {
  if (value && typeof value === "object") {
    found.add(value);
    for (const child of Object.values(value)) objectsIn(child, found);
  }
  return found;
}

function hasNegativeZero(value: unknown): boolean {
  if (typeof value === "number") return Object.is(value, -0);
  if (value && typeof value === "object") return Object.values(value).some(hasNegativeZero);
  return false;
}

/** すべての数値を 999 にし、すべての配列に要素を足す */
function scribble(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (typeof record[key] === "number") record[key] = 999;
    else scribble(record[key]);
  }
  if (Array.isArray(value)) value.push(999);
}

// ---------------------------------------------------------------------------
// フィクスチャ(状態を見る前にプラン側の前提を確認する)
// ---------------------------------------------------------------------------

const clipsE = () => [
  clip("A", { trimStart: 2, trimEnd: 6, speed: 2 }),
  clip("B", {
    duration: 8,
    trimStart: 0,
    trimEnd: 4,
    timelineOffset: 3,
    isFlippedH: true,
    crop: { top: 10, right: 0, bottom: 10, left: 0 },
  }),
];

const VIDEO_SEGMENTS_E = [
  { clipId: "A", uri: "file:///A.mp4", start: 0, end: 2, sourceIn: 2, sourceOut: 6, speed: 2 },
  { clipId: "B", uri: "file:///B.mp4", start: 3, end: 7, sourceIn: 0, sourceOut: 4, speed: 1 },
];

function planE(): RenderPlan {
  const plan = planOf({ tracks: [track("video", clipsE())] });
  expect(plan, "フィクスチャ E の前提").toMatchObject({
    version: 2,
    requires: ["geom.crop", "geom.flip"],
    output: { durationSec: 7 },
    videoLayers: [{ id: "video", segments: VIDEO_SEGMENTS_E }],
    audioLayers: [{ id: "video", kind: "clip", segments: [{ gain: 1 }, { gain: 1 }] }],
    texts: [],
  });
  return plan;
}

function golden(name: string): RenderPlan {
  const file = JSON.parse(readFileSync(join(__dirname, "fixtures", "plan-v2-geom-golden.json"), "utf8")) as {
    entries: { name: string; planJson: string }[];
  };
  const entry = file.entries.find((candidate) => candidate.name === name);
  expect(entry, `plan-v2-geom-golden.json にエントリ ${name} がありません`).toBeDefined();
  return JSON.parse(entry!.planJson) as RenderPlan;
}

function planM(): RenderPlan {
  const plan = planOf({
    tracks: [
      track("video", [clip("v")]),
      track("audio", [clip("a1", { trimEnd: 4, volume: 0.5 }), clip("a2", { timelineOffset: 2, trimEnd: 4 })], {
        volume: 0.8,
      }),
    ],
    bgmTrack: { id: "b", title: "T", category: "c", uri: "file:///m.mp3", duration: 30, volume: 0.5 },
    voiceOvers: [{ uri: "file:///vo.m4a", startTime: 1, duration: 2, volume: 1.5 }],
  });
  expect(plan, "フィクスチャ M の前提").toMatchObject({
    output: { durationSec: 10 },
    audioLayers: [
      { id: "video", segments: [{ uri: "file:///v.mp4", start: 0, end: 10, sourceIn: 0, gain: 1 }] },
      { id: "audio", segments: [{ uri: "file:///a1.mp4", start: 0, end: 4, sourceIn: 0, gain: 0.4 }] },
      { id: "audio#1", segments: [{ uri: "file:///a2.mp4", start: 2, end: 6, sourceIn: 0, gain: 0.8 }] },
      { id: "b", segments: [{ uri: "file:///m.mp3", start: 0, end: 10, sourceIn: 0, gain: 0.5 }] },
      { id: "voice-over-0", segments: [{ uri: "file:///vo.m4a", start: 1, end: 3, sourceIn: 0, gain: 1.5 }] },
    ],
  });
  return plan;
}

const DESATURATE = {
  brightness: 0,
  contrast: 0,
  saturation: -100,
  exposure: 0,
  temperature: 0,
  highlights: 0,
  shadows: 0,
  sharpness: 0,
  fade: 0,
  vignetteAmount: 0,
};

function lutIdOf(plan: RenderPlan): string {
  const ids = Object.keys(plan.luts ?? {});
  expect(ids, "look を持つプランの luts はちょうど 1 個").toHaveLength(1);
  return ids[0];
}

function planL(): { plan: RenderPlan; id: string } {
  const plan = planOf({
    tracks: [track("video", [clip("c1", { crop: { top: 10, right: 20, bottom: 30, left: 35 }, isFlippedV: true })])],
    colorAdjustments: DESATURATE,
  });
  expect(plan, "フィクスチャ L の前提").toMatchObject({
    version: 2,
    requires: ["geom.crop", "geom.flip", "look.lut33"],
  });
  const id = lutIdOf(plan);
  expect(plan.videoLayers[0].segments[0].look, "フィクスチャ L の segment.look").toStrictEqual({ lutId: id });
  return { plan, id };
}

function planT(): RenderPlan {
  const plan = planOf({
    tracks: [track("video", [clip("c1")])],
    textOverlays: [
      overlay("t1", { startTime: 1, endTime: 3 }),
      overlay("t2", { startTime: 2, endTime: 5 }),
      overlay("t3"),
    ],
  });
  expect(plan, "フィクスチャ T の前提").toMatchObject({
    output: { durationSec: 10 },
    texts: [
      { id: "t1", start: 1, end: 3 },
      { id: "t2", start: 2, end: 5 },
      { id: "t3", start: 0, end: 10 },
    ],
  });
  return plan;
}

/** 1 クリップの v1 プランを複製し、映像・音声 segment の時間範囲を手で書き換える */
function handEdited(
  range: { start: number; end: number; sourceIn: number; sourceOut: number; speed: number },
  durationSec: number,
): RenderPlan {
  const base = oneClip();
  expect(base, "手改変の元プランの前提").toMatchObject({
    version: 1,
    videoLayers: [{ segments: [{ clipId: "c1" }] }],
    audioLayers: [{ segments: [{ uri: "file:///c1.mp4" }] }],
  });
  const plan = structuredClone(base);
  Object.assign(plan.videoLayers[0].segments[0], range);
  Object.assign(plan.audioLayers[0].segments[0], range);
  plan.output.durationSec = durationSec;
  return plan;
}

const FIVE_TIMES = [0.5, 1, 2.5, 4, 6];

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("evaluateFrame (EF)", () => {
  it("EF-01 区間内は sourceIn + (t−start)×speed", () => {
    const plan = planE();
    expect(evaluate(plan, 0.5).video).toStrictEqual([
      {
        layerId: "video",
        clipId: "A",
        uri: "file:///A.mp4",
        sourceTime: 3,
        crop: Z,
        flipH: false,
        flipV: false,
        look: null,
      },
    ]);
  });

  it("EF-02 半開区間と隙間", () => {
    const plan = planE();
    expect(clipTimes(evaluate(plan, 0)), "t=0").toStrictEqual([["A", 2]]);
    expect(clipTimes(evaluate(plan, 1.875)), "t=1.875").toStrictEqual([["A", 5.75]]);
    expect(evaluate(plan, 2), "t=2(A の end は含まない)").toStrictEqual(EMPTY(2));
    expect(evaluate(plan, 2.5), "t=2.5(隙間)").toStrictEqual(EMPTY(2.5));
    expect(clipTimes(evaluate(plan, 3)), "t=3(B の start は含む)").toStrictEqual([["B", 0]]);
    expect(clipTimes(evaluate(plan, 6.875)), "t=6.875").toStrictEqual([["B", 3.875]]);
    expect(evaluate(plan, 7), "t=7(尺の終端)").toStrictEqual(EMPTY(7));
  });

  it("EF-03 隣接境界は後続だけ、先頭の隙間は空", () => {
    const plan = golden("crop-gap-overlap");
    expect(plan, "golden crop-gap-overlap の前提").toMatchObject({
      output: { durationSec: 14 },
      videoLayers: [
        {
          segments: [
            { clipId: "A", start: 2, end: 6, sourceIn: 0, sourceOut: 4, speed: 1 },
            { clipId: "B", start: 6, end: 14, sourceIn: 2, sourceOut: 10, speed: 1 },
          ],
        },
      ],
    });
    expect(evaluate(plan, 0).video, "t=0").toStrictEqual([]);
    expect(clipTimes(evaluate(plan, 2)), "t=2").toStrictEqual([["A", 0]]);
    expect(clipTimes(evaluate(plan, 5.5)), "t=5.5").toStrictEqual([["A", 3.5]]);
    expect(clipTimes(evaluate(plan, 6)), "t=6(後続の B だけ)").toStrictEqual([["B", 2]]);
    expect(clipTimes(evaluate(plan, 13.5)), "t=13.5").toStrictEqual([["B", 9.5]]);
    expect(evaluate(plan, 14), "t=14").toStrictEqual(EMPTY(14));
  });

  it("EF-04 幾何の表現と既定値", () => {
    const e = planE();
    const linked = golden("crop-flips-linked");
    expect(linked, "golden crop-flips-linked の前提").toMatchObject({
      videoLayers: [
        { segments: [{ start: 0, end: 10, geom: { crop: { t: 0.02, r: 0, b: 0.19, l: 0.11 }, flipH: true, flipV: true } }] },
      ],
    });
    const neutral = golden("neutral-crop");
    expect(neutral, "golden neutral-crop の前提").toMatchObject({
      version: 1,
      videoLayers: [{ segments: [{ start: 0, end: 10 }] }],
    });
    expect(hasKey(neutral.videoLayers[0].segments[0], "geom")).toBe(false);

    const fromE = evaluate(e, 4);
    expect(fromE.video).toHaveLength(1);
    expect(fromE.video[0].crop).toStrictEqual({ t: 0.1, r: 0, b: 0.1, l: 0 });
    expect(fromE.video[0].flipH).toBe(true);
    expect(fromE.video[0].flipV).toBe(false);

    const fromLinked = evaluate(linked, 5);
    expect(fromLinked.video).toHaveLength(1);
    expect(fromLinked.video[0].crop).toStrictEqual({ t: 0.02, r: 0, b: 0.19, l: 0.11 });
    expect(fromLinked.video[0].flipH).toBe(true);
    expect(fromLinked.video[0].flipV).toBe(true);

    const fromNeutral = evaluate(neutral, 5);
    expect(fromNeutral.video).toHaveLength(1);
    expect(fromNeutral.video[0].crop).toStrictEqual(Z);
    expect(fromNeutral.video[0].flipH).toBe(false);
    expect(fromNeutral.video[0].flipV).toBe(false);
    expect(fromNeutral.video[0].look).toBeNull();
  });

  it("EF-05 look は lutId の参照だけ", () => {
    const { plan, id } = planL();
    const data = plan.luts![id].data;
    expect(data.length).toBeGreaterThan(64);

    const state = evaluate(plan, 1);
    expect(state.video).toHaveLength(1);
    expect(state.video[0].look).toStrictEqual({ lutId: id });
    expect(state.video[0].look, "look はプランと同一参照にしない").not.toBe(plan.videoLayers[0].segments[0].look);
    expect(state.video[0].crop).toStrictEqual({ t: 0.1, r: 0.2, b: 0.3, l: 0.35 });
    expect(state.video[0].flipV).toBe(true);
    const serialized = JSON.stringify(state);
    expect(serialized.length).toBeLessThan(1000);
    expect(serialized, "LUT の表の中身を FrameState に含めない").not.toContain(data.slice(0, 64));
  });

  it("EF-06 全 segment が同じ look", () => {
    const plan = planOf({ tracks: [track("video", clipsE())], colorAdjustments: DESATURATE });
    const id = lutIdOf(plan);
    expect(plan, "L の映像を E の 2 クリップに差し替えた前提").toMatchObject({
      version: 2,
      requires: ["geom.crop", "geom.flip", "look.lut33"],
      videoLayers: [
        {
          segments: [
            { clipId: "A", look: { lutId: id } },
            { clipId: "B", look: { lutId: id } },
          ],
        },
      ],
    });

    const atA = evaluate(plan, 1);
    expect(atA.video).toHaveLength(1);
    expect(atA.video[0].look?.lutId).toBe(id);
    const atB = evaluate(plan, 4);
    expect(atB.video).toHaveLength(1);
    expect(atB.video[0].look?.lutId).toBe(id);
    expect(evaluate(plan, 2.5).video).toStrictEqual([]);
  });

  it("EF-07 音声は層順、gain は素通し", () => {
    const plan = planM();
    const layerIds = (t: number) => evaluate(plan, t).audio.map((a) => a.layerId);
    expect(layerIds(0.5), "t=0.5").toStrictEqual(["video", "audio", "b"]);
    expect(layerIds(2.5), "t=2.5").toStrictEqual(["video", "audio", "audio#1", "b", "voice-over-0"]);
    expect(layerIds(3), "t=3").toStrictEqual(["video", "audio", "audio#1", "b"]);
    expect(layerIds(4), "t=4").toStrictEqual(["video", "audio#1", "b"]);
    expect(layerIds(6), "t=6").toStrictEqual(["video", "b"]);
    expect(evaluate(plan, 2.5).audio).toStrictEqual([
      { layerId: "video", uri: "file:///v.mp4", sourceTime: 2.5, gain: 1 },
      { layerId: "audio", uri: "file:///a1.mp4", sourceTime: 2.5, gain: 0.4 },
      { layerId: "audio#1", uri: "file:///a2.mp4", sourceTime: 0.5, gain: 0.8 },
      { layerId: "b", uri: "file:///m.mp3", sourceTime: 2.5, gain: 0.5 },
      { layerId: "voice-over-0", uri: "file:///vo.m4a", sourceTime: 1.5, gain: 1.5 },
    ]);
  });

  it("EF-08 音声窓は映像と独立、速度つき", () => {
    const plan = golden("flip-crop-solo-bgm");
    expect(plan, "golden flip-crop-solo-bgm の前提").toMatchObject({
      output: { durationSec: 10 },
      videoLayers: [{ segments: [{ start: 0, end: 10 }] }],
      audioLayers: [
        {
          id: "bgm",
          segments: [{ uri: "file:///song.mp4", start: 2, end: 6.5, sourceIn: 1, sourceOut: 10, speed: 2, gain: 1 }],
        },
      ],
    });
    const bgm = (sourceTime: number) => [{ layerId: "bgm", uri: "file:///song.mp4", sourceTime, gain: 1 }];
    const rows: [number, AudioState[]][] = [
      [1, []],
      [2, bgm(1)],
      [4, bgm(5)],
      [6.25, bgm(9.5)],
      [6.5, []],
    ];
    for (const [t, audio] of rows) {
      const state = evaluate(plan, t);
      expect(state.audio, `t=${t} の audio`).toStrictEqual(audio);
      expect(state.video, `t=${t} の video`).toHaveLength(1);
    }
  });

  it("EF-09 gain 0 も除外しない", () => {
    const plan = oneClip({ volume: 0 });
    expect(plan, "gain 0 の前提").toMatchObject({
      audioLayers: [{ id: "video", segments: [{ uri: "file:///c1.mp4", start: 0, end: 10, gain: 0 }] }],
    });
    expect(evaluate(plan, 1).audio).toStrictEqual([
      { layerId: "video", uri: "file:///c1.mp4", sourceTime: 1, gain: 0 },
    ]);
  });

  it("EF-10 テキストは [start,end)、プラン順", () => {
    const plan = planT();
    const rows: [number, string[]][] = [
      [0.5, ["t3"]],
      [1, ["t1", "t3"]],
      [2.5, ["t1", "t2", "t3"]],
      [3, ["t2", "t3"]],
      [5, ["t3"]],
      [10, []],
    ];
    for (const [t, ids] of rows) {
      expect(textIds(evaluate(plan, t)), `t=${t}`).toStrictEqual(ids);
    }
  });

  it("EF-11 テキストは複製で、任意キーは有るものだけ", () => {
    const plan = planOf({
      tracks: [track("video", [clip("c1")])],
      textOverlays: [
        overlay("rich", {
          fontFamily: "serif",
          outline: { color: "#000000", width: 2 },
          shadow: { color: "#000000", offsetX: 1, offsetY: 2, blur: 3 },
          background: { color: "#000000", opacity: 0.5, paddingH: 4, paddingV: 2, borderRadius: 3 },
        }),
        overlay("plain"),
      ],
    });
    expect(plan.texts.map((text) => text.id), "テキスト 2 件の前提").toStrictEqual(["rich", "plain"]);
    const [rich, plain] = plan.texts;
    expect(rich.fontFamily).toBe("serif");
    for (const key of ["outline", "shadow", "background"]) {
      expect(hasKey(rich, key), `前提: rich は ${key} を持つ`).toBe(true);
      expect(hasKey(plain, key), `前提: plain は ${key} を持たない`).toBe(false);
    }
    const caption = golden("crop-flip-caption");
    expect(caption, "golden crop-flip-caption の前提").toMatchObject({ texts: [{ id: "title", start: 1, end: 8 }] });

    const state = evaluate(plan, 1);
    expect(state.texts).toHaveLength(2);
    state.texts.forEach((text, i) => {
      expect(text, `texts[${i}]`).toStrictEqual(plan.texts[i]);
      expect(text, `texts[${i}] 本体は複製`).not.toBe(plan.texts[i]);
      expect(text.color, `texts[${i}].color は複製`).not.toBe(plan.texts[i].color);
    });
    const [outRich, outPlain] = state.texts;
    expect(outRich.outline).not.toBe(rich.outline);
    expect(outRich.outline!.color).not.toBe(rich.outline!.color);
    expect(outRich.shadow).not.toBe(rich.shadow);
    expect(outRich.shadow!.color).not.toBe(rich.shadow!.color);
    expect(outRich.background).not.toBe(rich.background);
    expect(outRich.background!.color).not.toBe(rich.background!.color);
    for (const key of ["outline", "shadow", "background"]) {
      expect(hasKey(outPlain, key), `素のテキストに ${key} キーを作らない`).toBe(false);
    }
    expect(outPlain.fontFamily).toBeNull();

    const at1 = evaluate(caption, 1);
    expect(at1.texts).toHaveLength(1);
    expect(at1.texts[0]).toStrictEqual(caption.texts[0]);
    expect(at1.texts[0]).not.toBe(caption.texts[0]);
    expect(at1.texts[0].color).not.toBe(caption.texts[0].color);
    expect(evaluate(caption, 8).texts).toHaveLength(0);
  });

  it("EF-12 隙間でもテキストは出る", () => {
    const plan = planOf({
      tracks: [track("video", clipsE())],
      textOverlays: [overlay("g", { startTime: 2, endTime: 3 })],
    });
    expect(plan, "E にテキスト g を足した前提").toMatchObject({
      videoLayers: [{ segments: VIDEO_SEGMENTS_E }],
      texts: [{ id: "g", start: 2, end: 3 }],
    });
    const state = evaluate(plan, 2.5);
    expect(state.video).toStrictEqual([]);
    expect(state.audio).toStrictEqual([]);
    expect(textIds(state)).toStrictEqual(["g"]);
  });

  it("EF-13 キー順とシリアライズ", () => {
    const plan = planE();
    expect(JSON.stringify(evaluate(plan, 4))).toBe(
      '{"t":4,"video":[{"layerId":"video","clipId":"B","uri":"file:///B.mp4","sourceTime":1,"crop":{"t":0.1,"r":0,"b":0.1,"l":0},"flipH":true,"flipV":false,"look":null}],"texts":[],"audio":[{"layerId":"video","uri":"file:///B.mp4","sourceTime":1,"gain":1}]}',
    );
  });

  it("EF-14 非有限・非数の t は RangeError", () => {
    const plan = planE();
    const { evaluateFrame } = loadEvaluator();
    const invalid: [string, unknown][] = [
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["-Infinity", Number.NEGATIVE_INFINITY],
      ['"1"', "1"],
      ["null", null],
      ["undefined", undefined],
      ["1n", 1n],
      ["true", true],
    ];
    for (const [label, value] of invalid) {
      expect(() => evaluateFrame(plan, value as number), `t=${label}`).toThrow(RangeError);
    }
  });

  it("EF-15 有限なら全域、-0 は 0", () => {
    const plan = planE();
    const atNegativeZero = evaluate(plan, -0);
    expect(atNegativeZero).toStrictEqual(evaluate(plan, 0));
    expect(Object.is(atNegativeZero.t, 0), "出力の t は +0").toBe(true);
    expect(hasNegativeZero(atNegativeZero), "出力に -0 を含めない").toBe(false);
    expect(evaluate(plan, -0.001)).toStrictEqual(EMPTY(-0.001));
    expect(evaluate(plan, -Number.MIN_VALUE)).toStrictEqual(EMPTY(-Number.MIN_VALUE));
    expect(clipTimes(evaluate(plan, Number.MIN_VALUE))).toStrictEqual([["A", 2]]);
    expect(evaluate(plan, Number.MAX_VALUE)).toStrictEqual(EMPTY(Number.MAX_VALUE));
    expect(evaluate(plan, -Number.MAX_VALUE)).toStrictEqual(EMPTY(-Number.MAX_VALUE));
  });

  it("EF-16 出力窓が segment より優先", () => {
    const base = planOf({
      tracks: [track("video", clipsE())],
      textOverlays: [overlay("w", { startTime: 0, endTime: 7 })],
    });
    expect(base, "E にテキスト w を足した前提").toMatchObject({
      output: { durationSec: 7 },
      videoLayers: [{ segments: VIDEO_SEGMENTS_E }],
      texts: [{ id: "w", start: 0, end: 7 }],
    });
    const plan = structuredClone(base);
    plan.output.durationSec = 5;

    const inside = evaluate(plan, 4.75);
    expect(clipTimes(inside)).toStrictEqual([["B", 1.75]]);
    expect(inside.texts).toHaveLength(1);
    expect(inside.audio).toHaveLength(1);
    expect(evaluate(plan, 5)).toStrictEqual(EMPTY(5));
    expect(evaluate(plan, 6)).toStrictEqual(EMPTY(6));
  });

  it("EF-17 sourceOut は上限(丸め)", () => {
    const r = oneClip({ speed: 3 }, "r");
    const rangeR = { start: 0, end: 10 / 3, sourceIn: 0, sourceOut: 10, speed: 3 };
    expect(r, "クリップ r の前提").toMatchObject({
      output: { durationSec: 10 / 3 },
      videoLayers: [{ segments: [rangeR] }],
      audioLayers: [{ segments: [rangeR] }],
    });
    const last = prev(10 / 3);
    expect(last).toBeLessThan(10 / 3);

    const atLast = evaluate(r, last);
    expect(atLast.video).toHaveLength(1);
    expect(atLast.audio).toHaveLength(1);
    for (const sourceTime of [atLast.video[0].sourceTime, atLast.audio[0].sourceTime]) {
      expect(sourceTime).toBe(Math.min(0 + (last - 0) * 3, 10));
      expect(sourceTime).toBeLessThanOrEqual(10);
    }
    expect(evaluate(r, 10 / 3)).toStrictEqual(EMPTY(10 / 3));

    const q = oneClip({ timelineOffset: 0.1, trimStart: 0.3, trimEnd: 7.3, speed: 1.5 }, "q");
    const end = q.videoLayers[0].segments[0].end;
    const rangeQ = { start: 0.1, end, sourceIn: 0.3, sourceOut: 7.3, speed: 1.5 };
    expect(q, "クリップ q の前提").toMatchObject({
      output: { durationSec: end },
      videoLayers: [{ segments: [rangeQ] }],
      audioLayers: [{ segments: [rangeQ] }],
    });
    const final = prev(end);
    const points = [0.1, ...Array.from({ length: 64 }, (_, i) => 0.1 + ((final - 0.1) * (i + 1)) / 65), final];
    for (const t of points) {
      const state = evaluate(q, t);
      expect(state.video, `t=${t} の video`).toHaveLength(1);
      expect(state.audio, `t=${t} の audio`).toHaveLength(1);
      for (const sourceTime of [state.video[0].sourceTime, state.audio[0].sourceTime]) {
        expect(sourceTime, `t=${t}`).toBeGreaterThanOrEqual(0.3);
        expect(sourceTime, `t=${t}`).toBeLessThanOrEqual(7.3);
        expect(sourceTime, `t=${t}`).toBe(Math.min(0.3 + (t - 0.1) * 1.5, 7.3));
      }
    }
  });

  it("EF-18 sourceOut は上限(ソースが短い手改変)", () => {
    const plan = handEdited({ start: 0, end: 4, sourceIn: 1, sourceOut: 2, speed: 1 }, 4);
    const rows: [number, number][] = [
      [0.5, 1.5],
      [1, 2],
      [3, 2],
    ];
    for (const [t, sourceTime] of rows) {
      const state = evaluate(plan, t);
      expect(state.video.map((v) => v.sourceTime), `t=${t} の映像`).toStrictEqual([sourceTime]);
      expect(state.audio.map((a) => a.sourceTime), `t=${t} の音声`).toStrictEqual([sourceTime]);
    }
  });

  it("EF-19 ソースが長ければ speed が優先", () => {
    const plan = handEdited({ start: 0, end: 2, sourceIn: 0, sourceOut: 10, speed: 1 }, 2);
    const state = evaluate(plan, 1.5);
    expect(state.video.map((v) => v.sourceTime)).toStrictEqual([1.5]);
    expect(state.audio.map((a) => a.sourceTime)).toStrictEqual([1.5]);
    expect(evaluate(plan, 2)).toStrictEqual(EMPTY(2));
  });

  it("EF-20 v1 の余剰と予約フィールドは読まない", () => {
    const base = oneClip();
    expect(base, "v1 プランの前提").toMatchObject({ version: 1, videoLayers: [{ segments: [{ clipId: "c1" }] }] });
    const edited = structuredClone(base);
    Object.assign(edited.videoLayers[0].segments[0], {
      look: { lutId: "0".repeat(64) },
      kind: "still",
      transitionIn: { type: "fade", durationSec: 2 },
      keyframes: [{ prop: "opacity", t: 0, v: 0, ease: "linear" }],
      blend: "multiply",
      chroma: { color: [0, 1, 0, 1], similarity: 0.4, smoothness: 0.1 },
    });

    const after = evaluate(edited, 1);
    expect(after).toStrictEqual(evaluate(base, 1));
    expect(after.video).toHaveLength(1);
    expect(after.video[0].look).toBeNull();
    expect(Object.keys(after.video[0])).toStrictEqual([
      "layerId",
      "clipId",
      "uri",
      "sourceTime",
      "crop",
      "flipH",
      "flipV",
      "look",
    ]);
  });

  it("EF-21 未知の機能・版は拒否", () => {
    const base = planE();
    const withRequires = (requires: string[]) => {
      const plan = structuredClone(base);
      (plan as { requires?: string[] }).requires = requires;
      return plan;
    };
    const version3 = structuredClone(base);
    (version3 as { version: number }).version = 3;

    const { evaluateFrame, EvaluateError } = loadEvaluator();
    const thrownBy = (plan: RenderPlan, t: number): unknown => {
      try {
        evaluateFrame(plan, t);
      } catch (error) {
        return error;
      }
      return undefined;
    };

    const cases: [string, RenderPlan, EvaluateErrorShape["code"], string[]][] = [
      ["time.freeze", withRequires(["geom.crop", "geom.flip", "time.freeze"]), "UNSUPPORTED_FEATURE", ["time.freeze"]],
      ["未整列・重複", withRequires(["zz", "geom.crop", "aa", "zz"]), "UNSUPPORTED_FEATURE", ["aa", "zz"]],
      ["version 3", version3, "UNSUPPORTED_VERSION", []],
    ];
    for (const [label, plan, code, features] of cases) {
      // t=-1 は出力窓の外だが、版と requires の検査が先なので投げる
      for (const t of [1, -1]) {
        const error = thrownBy(plan, t);
        expect(error, `${label} t=${t} は EvaluateError`).toBeInstanceOf(EvaluateError);
        expect(error, `${label} t=${t} は Error`).toBeInstanceOf(Error);
        expect((error as EvaluateErrorShape).code, `${label} t=${t} の code`).toBe(code);
        expect((error as EvaluateErrorShape).features, `${label} t=${t} の features`).toStrictEqual(features);
      }
      expect(thrownBy(plan, Number.NaN), `${label} t=NaN は RangeError が先`).toBeInstanceOf(RangeError);
    }
  });

  it("EF-22 決定的で、入力を変えず、参照を共有しない", () => {
    const plans: [string, RenderPlan][] = [
      ["E", planE()],
      ["M", planM()],
      ["L", planL().plan],
      ["T", planT()],
    ];
    const { evaluateFrame } = loadEvaluator();

    const now = vi.spyOn(Date, "now");
    const random = vi.spyOn(Math, "random");
    let nowCalls: number;
    let randomCalls: number;
    try {
      for (const [, plan] of plans) {
        for (const t of FIVE_TIMES) evaluateFrame(plan, t);
      }
      nowCalls = now.mock.calls.length;
      randomCalls = random.mock.calls.length;
    } finally {
      now.mockRestore();
      random.mockRestore();
    }
    expect(nowCalls, "Date.now を使わない").toBe(0);
    expect(randomCalls, "Math.random を使わない").toBe(0);

    for (const [name, plan] of plans) {
      for (const t of FIVE_TIMES) {
        const label = `${name} t=${t}`;
        const snapshot = structuredClone(plan);
        const serialized = JSON.stringify(plan);

        const first = evaluateFrame(plan, t);
        const second = evaluateFrame(plan, t);
        expect(second, `${label}: 同じ入力には同値`).toStrictEqual(first);
        expect(second, `${label}: 呼び出しごとに別オブジェクト`).not.toBe(first);
        expect(JSON.stringify(plan), `${label}: plan を書き換えない`).toBe(serialized);

        const frozen = deepFreeze(structuredClone(plan));
        expect(evaluateFrame(frozen, t), `${label}: deep-freeze 済みでも同値`).toStrictEqual(first);

        const planObjects = objectsIn(plan);
        const shared = [...objectsIn(first)].filter((value) => planObjects.has(value));
        expect(shared.length, `${label}: plan と共有するオブジェクト参照の数`).toBe(0);

        const original = structuredClone(first);
        scribble(first);
        expect(plan, `${label}: 戻り値の書き換えが plan に及ばない`).toStrictEqual(snapshot);
        expect(evaluateFrame(plan, t), `${label}: 戻り値の書き換えが次の評価に及ばない`).toStrictEqual(original);
      }
    }
  });

  it("EF-23 JSON 往復したプランでも同値", () => {
    const plans: [string, RenderPlan][] = [
      ["E", planE()],
      ["M", planM()],
      ["L", planL().plan],
    ];
    for (const [name, plan] of plans) {
      const roundTripped = JSON.parse(JSON.stringify(plan)) as RenderPlan;
      for (const t of FIVE_TIMES) {
        expect(evaluate(roundTripped, t), `${name} t=${t}`).toStrictEqual(evaluate(plan, t));
      }
    }
  });

  it("EF-24 ネイティブ適合ベクトル N", () => {
    const n = oneClip({ timelineOffset: 5, trimEnd: 3, speed: 2 }, "n");
    expect(n, "クリップ n の前提").toMatchObject({
      output: { durationSec: 6.5 },
      videoLayers: [{ segments: [{ start: 5, end: 6.5, sourceIn: 0, sourceOut: 3, speed: 2 }] }],
    });
    const e = planE();

    expect(evaluate(n, 4.5).video, "t=4.5").toStrictEqual([]);
    expect(clipTimes(evaluate(n, 5)), "t=5").toStrictEqual([["n", 0]]);
    expect(clipTimes(evaluate(n, 5.75)), "t=5.75").toStrictEqual([["n", 1.5]]);
    expect(evaluate(n, 6.5).video, "t=6.5").toStrictEqual([]);

    for (let k = 0; k <= 56; k += 1) {
      const t = k / 8;
      const state = evaluate(e, t);
      if (t < 2) {
        expect(clipTimes(state), `t=${t}`).toStrictEqual([["A", 2 + 2 * t]]);
        expect(state.video[0].sourceTime, `t=${t}: 上限は発動しない`).toBeLessThan(6);
      } else if (t >= 3 && t < 7) {
        expect(clipTimes(state), `t=${t}`).toStrictEqual([["B", t - 3]]);
        expect(state.video[0].sourceTime, `t=${t}: 上限は発動しない`).toBeLessThan(4);
      } else {
        expect(state.video, `t=${t}`).toStrictEqual([]);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Round 2(追記のみ): 契約 §1「v1 の look は読まない」は、出力が同じだけでは足りず、プロパティに触れないこと
// ---------------------------------------------------------------------------

/**
 * 本物の v1 golden の映像 segment に、`look` の own accessor を付ける。
 * accessor を付けた後のプランは、評価器に渡すまで走査・複製・シリアライズしないこと。
 */
function neutralWithLookAccessor(get: () => unknown): RenderPlan {
  const plan = golden("neutral-crop");
  expect(plan, "golden neutral-crop の前提").toMatchObject({
    version: 1,
    videoLayers: [{ segments: [{ clipId: "main", start: 0, end: 10 }] }],
  });
  const segment = plan.videoLayers[0].segments[0];
  expect(hasKey(segment, "look"), "前提: 元の v1 segment は look を持たない").toBe(false);
  Object.defineProperty(segment, "look", { configurable: true, enumerable: true, get });
  return plan;
}

describe("evaluateFrame (EF) Round 2", () => {
  it("EF-25 v1 の look は読まない: accessor の読み取りは 0 回", () => {
    let reads = 0;
    const probed = neutralWithLookAccessor(() => {
      reads += 1;
      return { lutId: "0".repeat(64) };
    });
    const { evaluateFrame } = loadEvaluator();

    const state = evaluateFrame(probed, 1);

    expect(reads, "v1 の segment.look は一度も読まないこと(読み取り回数)").toBe(0);
    expect(state.video, "t=1 は映像が有効").toHaveLength(1);
    expect(state.video[0].look, "v1 の look は null").toBeNull();
    expect(state, "look を付けていない v1 とフレーム全体が同じ").toStrictEqual(
      evaluateFrame(golden("neutral-crop"), 1),
    );
  });

  it("EF-25 v1 の look は読まない: 例外を投げる accessor は実行されない", () => {
    let calls = 0;
    const trapped = neutralWithLookAccessor(() => {
      calls += 1;
      throw new Error("v1 の segment.look が読まれた");
    });
    const { evaluateFrame } = loadEvaluator();

    let state: FrameState | undefined;
    expect(() => {
      state = evaluateFrame(trapped, 1);
    }, "v1 の segment.look を読まなければ、呼び出し側に例外は届かない").not.toThrow();

    expect(calls, "例外を内部で握りつぶす場合も含め、getter は実行しないこと").toBe(0);
    expect(state?.video, "t=1 は映像が有効").toHaveLength(1);
    expect(state?.video[0].look, "v1 の look は null").toBeNull();
    expect(state, "look を付けていない v1 とフレーム全体が同じ").toStrictEqual(
      evaluateFrame(golden("neutral-crop"), 1),
    );
  });
});
