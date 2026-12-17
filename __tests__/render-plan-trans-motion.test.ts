/// <reference types="vite/client" />
/**
 * trans.motion(ワイプ・スライド・ズーム切替効果の書き出し)R3 受け入れテスト(凍結対象): builder の正規化・枠の配置・
 * ソース点・wire 出力・共有ベクタ。
 * 正本は SPEC `.omc/plans/render-plan-v2-trans-motion-spec.md` §3・§4・§5・§8.1・§9.1(TM-01〜16 の JS 分)・§9.2 のファイル A(TM-B-17〜31)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/transition-motion.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * TM-08(fade の回帰)と TM-B-28(fade の不変)は既存挙動の PIN で、実装前から通ってよい。
 * 共有ベクタ transition-motion-v2.json(SPEC §10)は別途先行作成される。無い間はベクタを読むテストが失敗する。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TRANSITION_PRESETS } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import {
  buildRenderPlan,
  fadeMix,
  normalizeTransitionIn,
  transitionPrior,
  transitionProgress,
  transitionWindowUs,
} from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §3.2 / §8.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

type MotionType =
  | "slide-left" | "slide-right" | "slide-up" | "slide-down"
  | "zoom-in" | "zoom-out"
  | "wipe-left" | "wipe-right" | "wipe-up" | "wipe-down";

interface TransitionInLike {
  type: "fade" | MotionType;
  durationSec: number;
}

interface MotionFrame {
  priorDx: number; priorDy: number; priorScale: number;
  currentDx: number; currentDy: number; currentScale: number;
  revealX0: number; revealY0: number; revealX1: number; revealY1: number;
  mix: number;
}

interface MotionModule {
  MOTION_TRANSITION_TYPES: readonly string[];
  TRANSITION_ZOOM_GAIN: number;
  isMotionTransitionType: (value: unknown) => boolean;
  normalizeMotionTransitionIn: (raw: unknown, segmentStart: number, segmentEnd: number) => TransitionInLike | undefined;
  motionEdgePx: (progress: number, lengthPx: number) => number;
  motionFrame: (type: MotionType, progress: number, width: number, height: number) => MotionFrame;
  motionReveals: (frame: MotionFrame, x: number, y: number) => boolean;
  motionSourcePoint: (
    dx: number, dy: number, scale: number, width: number, height: number, x: number, y: number,
  ) => [number, number];
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/transition-motion.ts";
const motionModules = import.meta.glob<Partial<MotionModule>>("../lib/render-plan/transition-motion.ts", { eager: true });
const MOTION_FUNCTIONS = [
  "isMotionTransitionType", "normalizeMotionTransitionIn", "motionEdgePx", "motionFrame", "motionReveals", "motionSourcePoint",
] as const;
const MOTION_CONSTANTS = ["MOTION_TRANSITION_TYPES", "TRANSITION_ZOOM_GAIN"] as const;

function loadMotion(): MotionModule {
  const mod = motionModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/transition-motion.ts がありません").toBeDefined();
  for (const name of MOTION_FUNCTIONS) {
    expect(typeof mod?.[name], `transition-motion.ts は関数 ${name} を export すること`).toBe("function");
  }
  for (const name of MOTION_CONSTANTS) {
    expect(mod?.[name], `transition-motion.ts は定数 ${name} を export すること`).toBeDefined();
  }
  return mod as MotionModule;
}

const normalizeMotion = (raw: unknown, start: number, end: number) => loadMotion().normalizeMotionTransitionIn(raw, start, end);
const edgeOf = (progress: number, lengthPx: number) => loadMotion().motionEdgePx(progress, lengthPx);
const frameOf = (type: string, progress: number, width: number, height: number) =>
  loadMotion().motionFrame(type as MotionType, progress, width, height);
const revealsOf = (frame: MotionFrame, x: number, y: number) => loadMotion().motionReveals(frame, x, y);
const pointOf = (dx: number, dy: number, scale: number, width: number, height: number, x: number, y: number) =>
  loadMotion().motionSourcePoint(dx, dy, scale, width, height, x, y);

// ---------------------------------------------------------------------------
// 共通フィクスチャ(SPEC §9)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";

const base = (o: Obj = {}): Obj => ({
  id: "p1",
  title: "t",
  videoUri: "file:///a.mp4",
  thumbnailUri: null,
  duration: 10,
  createdAt: T0,
  updatedAt: T0,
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
  ...o,
});

const clip = (id: string, o: Obj = {}): Obj => ({
  id,
  sourceUri: "file:///a.mp4",
  name: id,
  duration: 10,
  trimStart: 0,
  trimEnd: 10,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...o,
});

const vtrack = (clips: Obj[], o: Obj = {}): Obj => ({
  id: "v1",
  type: "video",
  label: "V1",
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#000",
  isHidden: false,
  ...o,
});

const kf = (time: number, value: number, easing: unknown, property = "opacity"): Obj => ({
  id: "kf_" + property + "_" + time,
  time,
  property,
  value,
  easing,
});

const CANON_CLIP: Obj = { sourceUri: "file:///white.mp4", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1 };
const MOTION = [
  "slide-left", "slide-right", "slide-up", "slide-down", "zoom-in", "zoom-out",
  "wipe-left", "wipe-right", "wipe-up", "wipe-down",
];
const NOT_EXPORTED = ["none", "dissolve", "blur", "flash", "rotate", "glitch"];
const TR = (type: string, duration: unknown = 0.5): Obj => ({ type, duration });
const FADE = (duration: unknown = 0.5): Obj => TR("fade", duration);
const EIGHT = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade"];
const NINE = [...EIGHT, "trans.motion"];
const FADE_IN = { type: "fade", durationSec: 0.5 };

/** CANON。`transition` を第 1 引数に取る(undefined ならキーを付けない)。派生は clipOverrides / rootOverrides */
const canon = (transition: unknown, clipOverrides: Obj = {}, rootOverrides: Obj = {}): Obj =>
  base({
    tracks: [vtrack([clip("c1", { ...CANON_CLIP, ...(transition === undefined ? {} : { transition }), ...clipOverrides })])],
    ...rootOverrides,
  });

/** `transition` キーそのものを持たない CANON */
const canonPlain = (): Obj => base({ tracks: [vtrack([clip("c1", { ...CANON_CLIP })])] });

const ZERO_ADJ = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

type Options = { omit?: readonly string[] | "v2" };
const build = (raw: Obj, options?: Options): any => buildRenderPlan(raw as unknown as RawProject, S, options);
const segmentsOf = (plan: any): any[] => plan.videoLayers[0].segments;
const segmentOf = (plan: any, clipId: string): any => segmentsOf(plan).find((s) => s.clipId === clipId);
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plainJson = () => JSON.stringify(build(canonPlain()));

/** 差分不変の比較(SPEC §3.5 の 4)。fade のプラン JSON を motion 種の JSON に写す */
const asMotion = (fadePlanJson: string, type: string): string =>
  fadePlanJson.replaceAll('"type":"fade"', `"type":"${type}"`).replace('"trans.fade"', '"trans.motion"');

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** 差が tol 以下(ゼロの符号は不問)。tol 0 なら厳密一致 */
function expectClose(got: number, want: number, tol: number, label: string): void {
  expect(typeof got, label).toBe("number");
  expect(Number.isFinite(got), `${label} finite`).toBe(true);
  expect(Math.abs(got - want), `${label}: ${got} vs ${want}`).toBeLessThanOrEqual(tol);
}

const OPACITY_KEYS = (): Obj[] => [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")];
const SLIDE_KEYS = (): Obj[] => [kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")];

const FRAME_KEYS: (keyof MotionFrame)[] = [
  "priorDx", "priorDy", "priorScale", "currentDx", "currentDy", "currentScale",
  "revealX0", "revealY0", "revealX1", "revealY1", "mix",
];
const INT_KEYS: (keyof MotionFrame)[] = ["revealX0", "revealY0", "revealX1", "revealY1"];
const REAL_KEYS: (keyof MotionFrame)[] = ["priorDx", "priorDy", "priorScale", "currentDx", "currentDy", "currentScale", "mix"];

// ---------------------------------------------------------------------------
// 共有ベクタ(SPEC §10.2)
// ---------------------------------------------------------------------------

type Prior = { kind: "background" } | { kind: "held"; index: number; at: number };
interface VectorFile {
  schema: number;
  supportedFeatures: string[];
  capabilities: string[];
  types: string[];
  zoomGain: number;
  plans: {
    valid: { id: string; plan: string; transitions: (TransitionInLike | null)[]; priors: (Prior | null)[]; windowsUs: ([number, number] | null)[] }[];
    v1Ignored: { id: string; plan: string }[];
    invalid: { id: string; group: string; expect: string; plan: string }[];
  };
  edges: { id: string; progress: number; lengthPx: number; edge: number }[];
  frames: {
    exact: { id: string; type: string; progress: number; width: number; height: number; frame: MotionFrame }[];
    approx: { id: string; type: string; progress: number; width: number; height: number; frame: MotionFrame }[];
  };
  points: {
    exact: PointEntry[];
    approx: PointEntry[];
  };
  grids: {
    id: string; type: string; progress: number; width: number; height: number;
    prior: number[]; current: number[]; out: number[];
  }[];
}
interface PointEntry {
  id: string; type: string; progress: number; width: number; height: number; x: number; y: number;
  reveals: boolean; prior: [number, number]; current: [number, number];
}

let cachedVectors: VectorFile | undefined;
function loadVectors(): VectorFile {
  if (cachedVectors) return cachedVectors;
  const path = join(process.cwd(), "modules/native-export/test-vectors/transition-motion-v2.json");
  expect(existsSync(path), "transition-motion-v2.json がありません。`node scripts/gen-transition-motion-vectors.mjs` で生成してください").toBe(true);
  cachedVectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
  return cachedVectors;
}

/** §3.4 の導出: segment の type から trans.* の requires を求める */
function transRequires(segments: { transitionIn?: { type: string } }[]): string[] {
  const types = segments.flatMap((s) => (s.transitionIn ? [s.transitionIn.type] : []));
  const out: string[] = [];
  if (types.some((t) => t === "fade")) out.push("trans.fade");
  if (types.some((t) => MOTION.includes(t))) out.push("trans.motion");
  return out;
}

// ---------------------------------------------------------------------------
// TM-01〜TM-09 / TM-15 / TM-16: 共有ベクタと builder
// ---------------------------------------------------------------------------

describe("共有ベクタ: プラン・capabilities・窓・種の判定 (TM-01〜02, 08〜09, 15〜16)", () => {
  const CANONICAL_SEGMENT =
    '{"clipId":"c1","uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"fit":"contain","transitionIn":{"type":"wipe-left","durationSec":0.5}}';

  it("TM-01 代表プラン canonical", () => {
    loadMotion();
    const plan = build(canon(TR("wipe-left")));
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["trans.motion"]);
    expect(JSON.stringify(segmentsOf(plan)[0])).toBe(CANONICAL_SEGMENT);

    const vectors = loadVectors();
    const canonical = vectors.plans.valid.find((p) => p.id === "canonical");
    expect(canonical, "ベクタに canonical がある").toBeDefined();
    expect(segmentsOf(JSON.parse(canonical!.plan))[0]).toStrictEqual(segmentsOf(plan)[0]);
    expect(JSON.stringify(segmentsOf(JSON.parse(canonical!.plan))[0])).toBe(CANONICAL_SEGMENT);
  });

  it("TM-02 plans.valid 全件の transitions と requires が §3.4 の導出と一致", () => {
    loadMotion();
    const vectors = loadVectors();
    const ids = vectors.plans.valid.map((p) => p.id);
    for (const required of [
      "canonical", ...MOTION.map((t) => `each_type_${t}`), "fade_and_motion", "fade_only", "motion_after_gap", "first_at_zero",
      "every_segment", "duration_equals_length", "tiny_duration", "sub_microsecond_gap", "microsecond_gap", "mixed_segments",
      "with_geom_keys_freeze", "prior_with_freeze", "no_transition_v2_geom",
    ]) {
      expect(ids, `必須 plan id ${required}`).toContain(required);
    }
    expect(new Set(ids).size, "plan id の重複なし").toBe(ids.length);

    for (const entry of vectors.plans.valid) {
      const plan = JSON.parse(entry.plan);
      const segments = segmentsOf(plan) as { transitionIn?: { type: string } }[];
      expect(entry.transitions.length, entry.id).toBe(segments.length);
      expect(segments.map((s) => s.transitionIn ?? null), `${entry.id} transitions`).toStrictEqual(entry.transitions);
      const requires: string[] = plan.requires ?? [];
      expect(requires.filter((f) => f.startsWith("trans.")), `${entry.id} requires の trans.*`).toStrictEqual(transRequires(segments));
      expect([...requires].sort(), `${entry.id} requires は昇順`).toStrictEqual(requires);
    }
    for (const type of MOTION) {
      const entry = vectors.plans.valid.find((p) => p.id === `each_type_${type}`)!;
      expect(entry.transitions, `each_type_${type}`).toStrictEqual([null, { type, durationSec: 0.5 }]);
      expect(JSON.parse(entry.plan).requires, `each_type_${type} requires`).toStrictEqual(["trans.motion"]);
    }
    const mixed = vectors.plans.valid.find((p) => p.id === "fade_and_motion")!;
    expect(JSON.parse(mixed.plan).requires).toStrictEqual(["trans.fade", "trans.motion"]);
  });

  it("TM-08 fade の回帰: normalizeTransitionIn は motion 10 種を捨て、fade・進行度・混合は不変(PIN)", () => {
    for (const type of MOTION) {
      expect(normalizeTransitionIn(TR(type), 1, 3), `type ${type}`).toBeUndefined();
    }
    expect(normalizeTransitionIn(TR("fade"), 1, 3)).toStrictEqual({ type: "fade", durationSec: 0.5 });
    expect(transitionProgress(1, 0.5, 1.25)).toBe(0.5);
    expect(fadeMix(230, 0, 0.5)).toBe(115);
  });

  it("TM-09 capabilities と種・ズーム量", () => {
    loadMotion();
    const vectors = loadVectors();
    expect(vectors.capabilities).toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "fx.mask", "fx.blur", "fx.mask.poly", ...NINE, "layer.multi", "key.mask"].sort());
    expect(vectors.capabilities.length).toBe(19);
    expect(vectors.supportedFeatures).toStrictEqual(["geom.crop", "geom.flip"]);
    expect(vectors.types).toStrictEqual(MOTION);
    expect(vectors.zoomGain).toBe(1);
  });

  it("TM-15 窓と先行画像は種に依存しない", () => {
    loadMotion();
    const vectors = loadVectors();
    for (const entry of vectors.plans.valid) {
      const plan = JSON.parse(entry.plan);
      const segments = segmentsOf(plan) as any[];
      expect(entry.priors.length, entry.id).toBe(segments.length);
      expect(entry.windowsUs.length, entry.id).toBe(segments.length);
      segments.forEach((segment, i) => {
        expect(transitionPrior(segments, i), `${entry.id} prior #${i}`).toStrictEqual(entry.priors[i]);
        const window = transitionWindowUs(segment, plan.output.durationSec);
        const want = entry.windowsUs[i];
        expect(window, `${entry.id} window #${i}`).toStrictEqual(want === null ? null : { startUs: want[0], endUs: want[1] });
      });
    }
  });

  it("TM-16 isMotionTransitionType と motionFrame の種判定", () => {
    const { isMotionTransitionType, motionFrame } = loadMotion();
    for (const type of MOTION) expect(isMotionTransitionType(type), type).toBe(true);
    for (const value of [
      "fade", "none", "dissolve", "blur", "flash", "rotate", "glitch", "wipe", "Wipe-Left", "wipe-left ", "wipe_left", "",
      5, null, undefined, {},
    ]) {
      expect(isMotionTransitionType(value), String(JSON.stringify(value))).toBe(false);
    }
    expect(() => motionFrame("fade" as MotionType, 0.5, 1280, 720)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// TM-10〜TM-14: 数式のベクタ
// ---------------------------------------------------------------------------

describe("数式のベクタ: edgePx・frame・ソース点・格子 (TM-10〜14)", () => {
  it("TM-10 edgePx: ベクタ全件と §4.9 の 19 例", () => {
    const vectors = loadVectors();
    expect(vectors.edges.length).toBeGreaterThanOrEqual(200);
    for (const e of vectors.edges) expectClose(edgeOf(e.progress, e.lengthPx), e.edge, 0, e.id);

    const direct: [number, number, number][] = [
      [0, 1280, 0], [0.25, 1280, 320], [0.5, 1280, 640], [1, 1280, 1280], [1 / 3, 1280, 427],
      [0.0003, 1280, 0], [0.0004, 1280, 1], [0.9996, 1280, 1279], [0.9997, 1280, 1280],
      [0.5, 720, 360], [0.75, 720, 540], [0.125, 1080, 135], [0.5, 1081, 541],
      [0.5, 7, 4], [0.5, 5, 3], [0.25, 6, 2], [0.75, 6, 5],
      [-1, 1280, 0], [2, 1280, 1280],
    ];
    expect(direct.length).toBe(19);
    for (const [p, len, want] of direct) expectClose(edgeOf(p, len), want, 0, `edgePx(${p}, ${len})`);
  });

  it("TM-11 frames: exact は 11 フィールド tol 0、approx は整数 4 厳密・実数 7 が 1e-12 以内", () => {
    const vectors = loadVectors();
    expect(vectors.frames.exact.length).toBeGreaterThanOrEqual(400);
    expect(vectors.frames.approx.length).toBeGreaterThanOrEqual(200);
    for (const e of vectors.frames.exact) {
      const got = frameOf(e.type, e.progress, e.width, e.height);
      for (const key of FRAME_KEYS) expectClose(got[key], e.frame[key], 0, `${e.id}.${key}`);
    }
    for (const e of vectors.frames.approx) {
      const got = frameOf(e.type, e.progress, e.width, e.height);
      for (const key of INT_KEYS) expect(got[key], `${e.id}.${key}`).toBe(e.frame[key]);
      for (const key of REAL_KEYS) expectClose(got[key], e.frame[key], 1e-12, `${e.id}.${key}`);
    }
  });

  it("TM-11 §4.9 の frame 13 例", () => {
    const F = (partial: Partial<MotionFrame>): MotionFrame => ({
      priorDx: 0, priorDy: 0, priorScale: 1, currentDx: 0, currentDy: 0, currentScale: 1,
      revealX0: 0, revealY0: 0, revealX1: 1280, revealY1: 720, mix: 1, ...partial,
    });
    const cases: [string, number, MotionFrame][] = [
      ["wipe-right", 0.25, F({ revealX1: 320 })],
      ["wipe-left", 0.25, F({ revealX0: 960 })],
      ["wipe-down", 0.25, F({ revealY1: 180 })],
      ["wipe-up", 0.25, F({ revealY0: 540 })],
      ["slide-left", 0.25, F({ priorDx: -320, currentDx: 960, revealX0: 960 })],
      ["slide-right", 0.25, F({ priorDx: 320, currentDx: -960, revealX1: 320 })],
      ["slide-up", 0.25, F({ priorDy: -180, currentDy: 540, revealY0: 540 })],
      ["slide-down", 0.25, F({ priorDy: 180, currentDy: -540, revealY1: 180 })],
      ["zoom-in", 0.25, F({ priorScale: 1.25, mix: 0.25 })],
      ["zoom-out", 0.25, F({ currentScale: 1.75, mix: 0.25 })],
      ["slide-left", 0, F({ priorDx: 0, currentDx: 1280, revealX0: 1280, revealX1: 1280 })],
      ["slide-right", 1, F({ priorDx: 1280, currentDx: 0 })],
      ["zoom-out", 0, F({ currentScale: 2, mix: 0 })],
    ];
    for (const [type, p, want] of cases) {
      const got = frameOf(type, p, 1280, 720);
      for (const key of FRAME_KEYS) expectClose(got[key], want[key], 0, `${type} p=${p} ${key}`);
    }
  });

  it("TM-12 points: exact は tol 0、approx は 1e-9 以内。reveals は厳密", () => {
    const vectors = loadVectors();
    expect(vectors.points.exact.length).toBeGreaterThanOrEqual(400);
    expect(vectors.points.approx.length).toBeGreaterThanOrEqual(200);
    const check = (list: PointEntry[], tol: number) => {
      for (const e of list) {
        const F = frameOf(e.type, e.progress, e.width, e.height);
        expect(revealsOf(F, e.x, e.y), `${e.id} reveals`).toBe(e.reveals);
        const prior = pointOf(F.priorDx, F.priorDy, F.priorScale, e.width, e.height, e.x, e.y);
        const current = pointOf(F.currentDx, F.currentDy, F.currentScale, e.width, e.height, e.x, e.y);
        expectClose(prior[0], e.prior[0], tol, `${e.id} prior.u`);
        expectClose(prior[1], e.prior[1], tol, `${e.id} prior.v`);
        expectClose(current[0], e.current[0], tol, `${e.id} current.u`);
        expectClose(current[1], e.current[1], tol, `${e.id} current.v`);
      }
    };
    check(vectors.points.exact, 0);
    check(vectors.points.approx, 1e-9);
  });

  it("TM-12 §4.9 のソース点の代表値", () => {
    const at = (type: string, p: number, side: "prior" | "current", x: number, y: number, W = 1280, H = 720): [number, number] => {
      const F = frameOf(type, p, W, H);
      return side === "prior"
        ? pointOf(F.priorDx, F.priorDy, F.priorScale, W, H, x, y)
        : pointOf(F.currentDx, F.currentDy, F.currentScale, W, H, x, y);
    };
    const exact: [string, number, "prior" | "current", number, number, [number, number]][] = [
      ["slide-left", 0.25, "prior", 0, 0, [320.5, 0.5]],
      ["slide-left", 0.25, "prior", 959, 0, [1279.5, 0.5]],
      ["slide-left", 0.25, "current", 960, 0, [0.5, 0.5]],
      ["slide-down", 0.25, "current", 0, 0, [0.5, 540.5]],
      ["slide-down", 0.25, "current", 0, 179, [0.5, 719.5]],
      ["slide-down", 0.25, "prior", 0, 180, [0.5, 0.5]],
      ["zoom-in", 1, "prior", 0, 0, [320.25, 180.25]],
    ];
    for (const [type, p, side, x, y, want] of exact) {
      const got = at(type, p, side, x, y);
      expectClose(got[0], want[0], 0, `${type} p=${p} ${side} (${x},${y}).u`);
      expectClose(got[1], want[1], 0, `${type} p=${p} ${side} (${x},${y}).v`);
    }
    const approx: [string, number, "prior" | "current", number, number, [number, number]][] = [
      ["zoom-in", 0.5, "prior", 0, 0, [213.66666666666669, 120.33333333333334]],
      ["zoom-in", 0.5, "prior", 1279, 719, [1066.3333333333333, 599.6666666666666]],
      ["zoom-in", 0.5, "prior", 640, 360, [640.3333333333334, 360.3333333333333]],
      ["zoom-out", 0.25, "current", 0, 0, [274.57142857142856, 154.57142857142858]],
    ];
    for (const [type, p, side, x, y, want] of approx) {
      const got = at(type, p, side, x, y);
      expectClose(got[0], want[0], 1e-9, `${type} p=${p} ${side} (${x},${y}).u`);
      expectClose(got[1], want[1], 1e-9, `${type} p=${p} ${side} (${x},${y}).v`);
    }
  });

  /** 格子を §4.7 の規範どおりに組む(wipe / slide 用。scale は 1 で、ソース点は画素中心) */
  function composeGrid(g: { type: string; progress: number; width: number; height: number; prior: number[]; current: number[] }): number[] {
    const { width: W, height: H } = g;
    const F = frameOf(g.type, g.progress, W, H);
    const out: number[] = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const useCurrent = revealsOf(F, x, y);
        const [u, v] = useCurrent
          ? pointOf(F.currentDx, F.currentDy, F.currentScale, W, H, x, y)
          : pointOf(F.priorDx, F.priorDy, F.priorScale, W, H, x, y);
        const px = Math.floor(u);
        const py = Math.floor(v);
        expect(u - px, `${g.type} (${x},${y}) ソース点は画素中心`).toBe(0.5);
        expect(v - py, `${g.type} (${x},${y}) ソース点は画素中心`).toBe(0.5);
        expect(px >= 0 && px < W && py >= 0 && py < H, `${g.type} (${x},${y}) ソース点が枠内`).toBe(true);
        out.push((useCurrent ? g.current : g.prior)[py * W + px]!);
      }
    }
    return out;
  }

  it("TM-13 grids: wipe / slide の合成が out と厳密一致", () => {
    const vectors = loadVectors();
    expect(vectors.grids.length).toBeGreaterThanOrEqual(80);
    for (const g of vectors.grids) {
      expect(g.type.startsWith("zoom"), `${g.id} は wipe / slide だけ`).toBe(false);
      expect(composeGrid(g), g.id).toStrictEqual(g.out);
    }
  });

  it("TM-13 §4.9 の 8 例(4×2、p = 0.5)", () => {
    const prior = [10, 11, 12, 13, 14, 15, 16, 17];
    const current = [20, 21, 22, 23, 24, 25, 26, 27];
    const wants: Record<string, number[]> = {
      "wipe-right": [20, 21, 12, 13, 24, 25, 16, 17],
      "wipe-left": [10, 11, 22, 23, 14, 15, 26, 27],
      "wipe-down": [20, 21, 22, 23, 14, 15, 16, 17],
      "wipe-up": [10, 11, 12, 13, 24, 25, 26, 27],
      "slide-left": [12, 13, 20, 21, 16, 17, 24, 25],
      "slide-right": [22, 23, 10, 11, 26, 27, 14, 15],
      "slide-up": [14, 15, 16, 17, 20, 21, 22, 23],
      "slide-down": [24, 25, 26, 27, 10, 11, 12, 13],
    };
    for (const [type, want] of Object.entries(wants)) {
      expect(composeGrid({ type, progress: 0.5, width: 4, height: 2, prior, current }), type).toStrictEqual(want);
    }
  });

  it("TM-14 端点: p ≤ 0 は Prior が恒等、p ≥ 1 は B が恒等で全面", () => {
    const sizes: [number, number][] = [[1280, 720], [1081, 607], [7, 5], [1, 1]];
    for (const type of MOTION) {
      for (const [W, H] of sizes) {
        for (const p of [-1, 0]) {
          const F = frameOf(type, p, W, H);
          const label = `${type} ${W}x${H} p=${p}`;
          expect(F.priorDx === 0 && F.priorDy === 0 && F.priorScale === 1, `${label} Prior が恒等`).toBe(true);
          const empty = F.revealX0 >= F.revealX1 || F.revealY0 >= F.revealY1;
          expect(empty || F.mix === 0, `${label} 表示領域が空か mix 0`).toBe(true);
        }
        for (const p of [1, 2]) {
          const F = frameOf(type, p, W, H);
          const label = `${type} ${W}x${H} p=${p}`;
          expect(F.currentDx === 0 && F.currentDy === 0 && F.currentScale === 1, `${label} B が恒等`).toBe(true);
          expect([F.revealX0, F.revealY0, F.revealX1, F.revealY1], `${label} 表示領域が全面`).toStrictEqual([0, 0, W, H]);
          expect(F.mix, `${label} mix`).toBe(1);
        }
      }
    }
  });

  it("TM-14 枠内: points の使われる側のソース点は [0.5, W-0.5] × [0.5, H-0.5]", () => {
    const vectors = loadVectors();
    const inside = (pt: [number, number], W: number, H: number, slack: number) =>
      pt[0] >= 0.5 - slack && pt[0] <= W - 0.5 + slack && pt[1] >= 0.5 - slack && pt[1] <= H - 0.5 + slack;
    for (const [list, slack] of [[vectors.points.exact, 0], [vectors.points.approx, 1e-9]] as [PointEntry[], number][]) {
      for (const e of list) {
        const F = frameOf(e.type, e.progress, e.width, e.height);
        const p = e.progress;
        let usePrior: boolean;
        let useCurrent: boolean;
        if (p <= 0) {
          usePrior = true;
          useCurrent = false;
        } else if (p >= 1) {
          usePrior = false;
          useCurrent = true;
        } else if (!revealsOf(F, e.x, e.y)) {
          usePrior = true;
          useCurrent = false;
        } else if (F.mix >= 1) {
          usePrior = false;
          useCurrent = true;
        } else {
          usePrior = true;
          useCurrent = true;
        }
        if (usePrior) {
          const pt = pointOf(F.priorDx, F.priorDy, F.priorScale, e.width, e.height, e.x, e.y);
          expect(inside(pt, e.width, e.height, slack), `${e.id} prior ${pt}`).toBe(true);
        }
        if (useCurrent) {
          const pt = pointOf(F.currentDx, F.currentDy, F.currentScale, e.width, e.height, e.x, e.y);
          expect(inside(pt, e.width, e.height, slack), `${e.id} current ${pt}`).toBe(true);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// normalizeMotionTransitionIn (TM-B-17〜21)
// ---------------------------------------------------------------------------

describe("normalizeMotionTransitionIn (TM-B-17〜21)", () => {
  it("TM-B-17 オブジェクト以外は捨てる", () => {
    for (const raw of [null, undefined, "wipe-left", 5, true, [], [TR("wipe-left")]]) {
      expect(normalizeMotion(raw, 1, 3), String(JSON.stringify(raw))).toBeUndefined();
    }
  });

  it("TM-B-18 type が motion 10 種に厳密一致しなければ捨てる", () => {
    for (const type of MOTION) {
      expect(normalizeMotion({ type, duration: 0.5 }, 1, 3), `type ${type}`).toStrictEqual({ type, durationSec: 0.5 });
    }
    for (const type of [
      "fade", ...NOT_EXPORTED, "wipe", "Wipe-Left", "WIPE-LEFT", "wipe-left ", "wipe_left", "wipe‐left", 5, null,
    ]) {
      expect(normalizeMotion({ type, duration: 0.5 }, 1, 3), `type ${String(type)}`).toBeUndefined();
    }
    expect(normalizeMotion({ duration: 0.5 }, 1, 3), "type 欠落").toBeUndefined();
  });

  it("TM-B-19 duration が有限の正の数でなければ捨てる", () => {
    for (const duration of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.5", null, true, 0, -0, -1]) {
      expect(normalizeMotion({ type: "slide-up", duration }, 1, 3), `duration ${String(duration)}`).toBeUndefined();
    }
    expect(normalizeMotion({ type: "slide-up", duration: undefined }, 1, 3), "duration undefined").toBeUndefined();
    expect(normalizeMotion({ type: "slide-up" }, 1, 3), "duration 欠落").toBeUndefined();
  });

  it("TM-B-20 0.1〜2 秒へのクランプと segment の長さの上限", () => {
    const inputs = [0.05, 0.1, 0.2, 0.5, 2, 2.5, 1e6, 1e-9];
    const wants = [0.1, 0.1, 0.2, 0.5, 2, 2, 2, 0.1];
    inputs.forEach((duration, i) => {
      expect(normalizeMotion({ type: "wipe-left", duration }, 0, 10), `duration ${duration}`).toStrictEqual({
        type: "wipe-left", durationSec: wants[i],
      });
    });
    expect(normalizeMotion(TR("wipe-left", 0.5), 2, 2.25)).toStrictEqual({ type: "wipe-left", durationSec: 0.25 });
    expect(normalizeMotion(TR("wipe-left", 2), 1, 2)).toStrictEqual({ type: "wipe-left", durationSec: 1 });
    expect(normalizeMotion(TR("wipe-left", 0.5), 0, 0.0625)).toStrictEqual({ type: "wipe-left", durationSec: 0.0625 });
    expect(normalizeMotion(TR("wipe-left"), 3, 3), "[3, 3)").toBeUndefined();
    expect(normalizeMotion(TR("wipe-left"), 3, 2), "[3, 2)").toBeUndefined();
    expect(normalizeMotion(TR("wipe-left"), Number.NaN, 3), "start NaN").toBeUndefined();
  });

  it("TM-B-21 純粋で、余分なメンバーを出さない", () => {
    const { normalizeMotionTransitionIn } = loadMotion();
    const input = deepFreeze({ type: "zoom-in", duration: 0.5, easing: "x", direction: "left" });
    const before = JSON.stringify(input);
    const now = vi.spyOn(Date, "now");
    const random = vi.spyOn(Math, "random");
    try {
      const result = normalizeMotionTransitionIn(input, 1, 3);
      expect(now).toHaveBeenCalledTimes(0);
      expect(random).toHaveBeenCalledTimes(0);
      expect(result).toStrictEqual({ type: "zoom-in", durationSec: 0.5 });
      expect(Object.keys(result as object)).toStrictEqual(["type", "durationSec"]);
      expect(result).not.toBe(input);
      expect(JSON.stringify(input)).toBe(before);
    } finally {
      now.mockRestore();
      random.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// 数学関数の例外と形 (TM-B-22〜23)
// ---------------------------------------------------------------------------

describe("例外と MotionFrame の形 (TM-B-22〜23)", () => {
  it("TM-B-22 不正な引数は RangeError、motionReveals は投げない", () => {
    const { motionEdgePx, motionFrame, motionSourcePoint, motionReveals } = loadMotion();
    const badProgress = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.5", null, undefined] as unknown[];
    const badLength = [0, -1, 1.5, Number.NaN, "1280", 2 ** 53] as unknown[];
    for (const value of badProgress) {
      expect(() => motionEdgePx(value as number, 1280), `edgePx progress ${String(value)}`).toThrow(RangeError);
      expect(() => motionFrame("wipe-left", value as number, 1280, 720), `frame progress ${String(value)}`).toThrow(RangeError);
    }
    for (const value of badLength) {
      expect(() => motionEdgePx(0.5, value as number), `edgePx lengthPx ${String(value)}`).toThrow(RangeError);
      expect(() => motionFrame("wipe-left", 0.5, value as number, 720), `frame width ${String(value)}`).toThrow(RangeError);
      expect(() => motionFrame("wipe-left", 0.5, 1280, value as number), `frame height ${String(value)}`).toThrow(RangeError);
    }
    for (const type of ["fade", "wipe", 5]) {
      expect(() => motionFrame(type as unknown as MotionType, 0.5, 1280, 720), `frame type ${String(type)}`).toThrow(RangeError);
    }
    for (const scale of [0, -1, Number.NaN]) {
      expect(() => motionSourcePoint(0, 0, scale, 1280, 720, 0, 0), `scale ${scale}`).toThrow(RangeError);
    }
    expect(() => motionSourcePoint(Number.NaN, 0, 1, 1280, 720, 0, 0), "dx NaN").toThrow(RangeError);
    expect(() => motionSourcePoint(0, 0, 1, 1280, 720, "1" as unknown as number, 0), "x 文字列").toThrow(RangeError);
    expect(() => motionSourcePoint(0, 0, 1, Number.POSITIVE_INFINITY, 720, 0, 0), "width Infinity").toThrow(RangeError);

    const F = motionFrame("wipe-right", 0.5, 1280, 720);
    for (const [x, y] of [[-1, 0], [0, -1], [1280, 0], [0, 720], [-1, 720], [1280, 720]] as [number, number][]) {
      expect(() => motionReveals(F, x, y), `(${x}, ${y})`).not.toThrow();
      expect(motionReveals(F, x, y), `(${x}, ${y})`).toBe(false);
    }
  });

  it("TM-B-23 MotionFrame は 11 キーの順で、負のゼロを含まない", () => {
    expect(Object.keys(frameOf("zoom-in", 0.25, 1280, 720))).toStrictEqual(FRAME_KEYS);
    for (const type of MOTION) {
      for (const p of [0, 0.5, 1]) {
        const F = frameOf(type, p, 1280, 720);
        for (const key of FRAME_KEYS) expect(Object.is(F[key], -0), `${type} p=${p} ${key}`).toBe(false);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// buildRenderPlan と trans.motion (TM-B-24〜31)
// ---------------------------------------------------------------------------

/** TM-B-24 の (a)〜(h)。`transition` の type と duration だけが違う、同じ形のプロジェクト */
const DIFF_PROJECTS: [string, (transition: Obj) => Obj][] = [
  ["(a) CANON 単体", (t) => canon(t)],
  [
    "(b) 音声 + text + 隣接 2 クリップ",
    (t) =>
      base({
        tracks: [
          vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 2, trimEnd: 2, transition: t })]),
          vtrack([clip("M", { sourceUri: "file:///music.mp3", duration: 4, trimEnd: 4, volume: 0.5 })], { id: "a1", type: "audio", label: "A1" }),
        ],
        textOverlays: [{
          id: "t1", text: "Hello", fontSize: 24, color: "#ffffff", position: "center", bold: false, italic: false,
          x: 50, y: 50, rotation: 0, startTime: 0, endTime: 4,
        }],
      }),
  ],
  [
    "(c) 重なり",
    (t) =>
      base({
        tracks: [vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 1, duration: 3, trimEnd: 3, transition: t })])],
      }),
  ],
  ["(d) 隙間", (t) => base({ tracks: [vtrack([clip("A", { trimEnd: 1 }), clip("B", { timelineOffset: 2, trimEnd: 2, transition: t })])] })],
  ["(e) 先頭クリップ", (t) => base({ tracks: [vtrack([clip("A", { trimEnd: 2, transition: t })])] })],
  ["(f) 短い入側", (t) => base({ tracks: [vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 2, trimEnd: 0.25, transition: t })])] })],
  [
    "(g) freeze + x キー + opacity キー + crop + flip",
    (t) =>
      base({
        tracks: [vtrack([
          clip("A", { trimEnd: 2 }),
          clip("B", {
            timelineOffset: 2,
            trimEnd: 2,
            transition: t,
            freezeFrameAt: 0.5,
            keyframes: [...OPACITY_KEYS(), ...SLIDE_KEYS()],
            crop: { top: 10, right: 0, bottom: 0, left: 0 },
            isFlippedH: true,
          }),
        ])],
      }),
  ],
];

describe("buildRenderPlan と trans.motion (TM-B-24〜31)", () => {
  it("TM-B-24 差分不変: type を fade から motion 種に替えると JSON が機械的に対応する", () => {
    loadMotion();
    for (const [label, make] of DIFF_PROJECTS) {
      for (const type of MOTION) {
        const fade = JSON.stringify(build(make(FADE())));
        const motion = JSON.stringify(build(make(TR(type))));
        expect(fade, `${label} 前提: fade が出る`).toContain('"type":"fade"');
        expect(motion, `${label} ${type}`).toBe(asMotion(fade, type));
      }
    }
    // (h) クランプ(duration 0.05 と 5)
    for (const duration of [0.05, 5]) {
      for (const type of MOTION) {
        const fade = JSON.stringify(build(canon(FADE(duration))));
        expect(JSON.stringify(build(canon(TR(type, duration)))), `(h) duration ${duration} ${type}`).toBe(asMotion(fade, type));
      }
    }
  });

  it("TM-B-25 omit は該当機能の transitionIn だけを除く", () => {
    loadMotion();
    const plain = plainJson();
    const motionPlan = canon(TR("wipe-left"));
    const noMotion = build(motionPlan, { omit: ["trans.motion"] });
    expect(noMotion.version).toBe(1);
    expect(JSON.stringify(noMotion), "trans.motion を omit").toBe(plain);
    expect(JSON.stringify(build(motionPlan, { omit: "v2" })), "v2").toBe(plain);
    expect(JSON.stringify(build(motionPlan, { omit: ["trans.fade"] })), "trans.fade の omit は motion を残す").toBe(
      JSON.stringify(build(motionPlan)),
    );
    expect(build(motionPlan, { omit: ["trans.fade"] }).requires).toStrictEqual(["trans.motion"]);
    expect(
      segmentsOf(build(motionPlan, { omit: ["trans.wipe"] }))[0].transitionIn,
      "未知名は無視",
    ).toStrictEqual({ type: "wipe-left", durationSec: 0.5 });

    // 混在: A 切替無し、B に fade、C に slide-left
    const three = (tB?: Obj, tC?: Obj): Obj =>
      base({
        tracks: [vtrack([
          clip("A", { trimEnd: 2 }),
          clip("B", { timelineOffset: 2, trimEnd: 2, ...(tB ? { transition: tB } : {}) }),
          clip("C", { timelineOffset: 4, trimEnd: 2, ...(tC ? { transition: tC } : {}) }),
        ])],
      });
    const mixed = three(FADE(), TR("slide-left"));
    const whole = build(mixed);
    expect(whole.requires).toStrictEqual(["trans.fade", "trans.motion"]);
    expect(segmentOf(whole, "B").transitionIn).toStrictEqual(FADE_IN);
    expect(segmentOf(whole, "C").transitionIn).toStrictEqual({ type: "slide-left", durationSec: 0.5 });

    const dropMotion = build(mixed, { omit: ["trans.motion"] });
    expect(dropMotion.requires).toStrictEqual(["trans.fade"]);
    expect(hasOwn(segmentOf(dropMotion, "C"), "transitionIn")).toBe(false);
    expect(segmentOf(dropMotion, "B").transitionIn).toStrictEqual(FADE_IN);
    expect(JSON.stringify(dropMotion), "fade だけのプランと一致").toBe(JSON.stringify(build(three(FADE()))));

    const dropFade = build(mixed, { omit: ["trans.fade"] });
    expect(dropFade.requires).toStrictEqual(["trans.motion"]);
    expect(hasOwn(segmentOf(dropFade, "B"), "transitionIn")).toBe(false);
    expect(segmentOf(dropFade, "C").transitionIn).toStrictEqual({ type: "slide-left", durationSec: 0.5 });

    const dropBoth = build(mixed, { omit: ["trans.fade", "trans.motion"] });
    expect(dropBoth.version).toBe(1);
    expect(JSON.stringify(dropBoth), "両方 omit").toBe(JSON.stringify(build(three())));
  });

  it("TM-B-26 9 機能の並びと segment のキー順", () => {
    loadMotion();
    const raw = base({
      tracks: [vtrack([
        clip("A", { trimEnd: 2 }),
        clip("B", {
          timelineOffset: 2,
          trimEnd: 2,
          transition: FADE(),
          crop: { top: 10, right: 0, bottom: 0, left: 0 },
          isFlippedH: true,
          keyframes: [...OPACITY_KEYS(), ...SLIDE_KEYS()],
          freezeFrameAt: 0.5,
        }),
        clip("C", { timelineOffset: 4, trimEnd: 2, transition: TR("wipe-up") }),
      ])],
      colorAdjustments: { ...ZERO_ADJ, saturation: -100 },
      stickers: [{ id: "stk_1", emoji: "🔥", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 3 }],
    });
    const plan = build(raw);
    expect(plan.requires).toStrictEqual(NINE);
    expect(Object.keys(segmentOf(plan, "C")).slice(0, 9)).toStrictEqual([
      "clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit", "transitionIn",
    ]);
    expect(segmentOf(plan, "C").transitionIn).toStrictEqual({ type: "wipe-up", durationSec: 0.5 });
  });

  it("TM-B-27 出さない場合は切替無しのプランと同一", () => {
    loadMotion();
    const plain = plainJson();
    const dropped: [string, unknown][] = [
      ...NOT_EXPORTED.map((type): [string, unknown] => [`type ${type}`, { type, duration: 0.5 }]),
      ["duration NaN", TR("wipe-left", Number.NaN)],
      ["duration 0", TR("wipe-left", 0)],
      ["duration -1", TR("wipe-left", -1)],
      ['duration "0.5"', TR("wipe-left", "0.5")],
      ["transition null", null],
    ];
    for (const [label, transition] of dropped) {
      const plan = build(canon(transition));
      expect(plan.version, label).toBe(1);
      expect(JSON.stringify(plan), label).toBe(plain);
    }

    const cases: [string, Obj][] = [
      [
        "完全に覆われたクリップ",
        base({ tracks: [vtrack([clip("A", { trimEnd: 5 }), clip("B", { timelineOffset: 1, trimEnd: 2, transition: TR("slide-left") })])] }),
      ],
      [
        "非表示の video トラック",
        base({ tracks: [vtrack([clip("hidden", { transition: TR("slide-left") })], { id: "v0", isHidden: true }), vtrack([clip("c1")])] }),
      ],
      ["tracks が空のルート", base({ tracks: [], transition: TR("slide-left") })],
    ];
    for (const [label, raw] of cases) {
      const plan = build(raw);
      expect(plan.version, label).toBe(1);
      expect(hasOwn(plan, "requires"), label).toBe(false);
      expect(segmentsOf(plan).length, label).toBeGreaterThan(0);
      for (const segment of segmentsOf(plan)) expect(hasOwn(segment, "transitionIn"), label).toBe(false);
    }
  });

  it("TM-B-28 fade の不変(PIN)", () => {
    const plan = build(canon(FADE()));
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["trans.fade"]);
    expect(JSON.stringify(segmentsOf(plan)[0])).toBe(
      '{"clipId":"c1","uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"fit":"contain","transitionIn":{"type":"fade","durationSec":0.5}}',
    );
    expect(JSON.stringify(plan)).not.toContain("trans.motion");

    const text = plainJson();
    expect(text).not.toContain('"transitionIn"');
    expect(text).not.toContain('"trans.fade"');
    expect(text).not.toContain('"trans.motion"');
  });

  it("TM-B-29 調整レイヤー分割との相互作用(§7.6)", () => {
    loadMotion();
    const filt = (id: string) => ({ id, name: id, intensity: 100 });
    const layer = (id: string, startTime: number, endTime: number): Obj => ({
      id, label: `調整 ${id}`, startTime, endTime, isVisible: true, filter: filt("warm"), colorAdjustments: { ...ZERO_ADJ },
    });
    const abProject = (layers: unknown, transition?: Obj): Obj =>
      base({
        tracks: [vtrack([
          clip("A", { sourceUri: "file:///A.mp4", duration: 4, trimEnd: 4 }),
          clip("B", { sourceUri: "file:///B.mp4", duration: 4, trimEnd: 4, timelineOffset: 4, ...(transition ? { transition } : {}) }),
        ])],
        adjustmentLayers: layers,
      });
    const slide1 = { type: "slide-left", durationSec: 1 };

    for (const layers of [[layer("w", 4.5, 7)], [layer("w", 5, 7)], [layer("w", 2, 6)]]) {
      const label = JSON.stringify(layers.map((l) => [l.startTime, l.endTime]));
      const plan = build(abProject(layers, TR("slide-left", 1)));
      const withTransition = segmentsOf(plan).filter((s) => hasOwn(s, "transitionIn"));
      expect(withTransition, `${label} (i) 個数`).toHaveLength(1);
      expect(withTransition[0], `${label} (i) B の最初の segment`).toBe(segmentsOf(plan).filter((s) => s.clipId === "B")[0]);
      expect(withTransition[0].transitionIn, `${label} (i) 値`).toStrictEqual(slide1);
      expect(withTransition[0].end - withTransition[0].start, `${label} (ii) 長さ`).toBeGreaterThanOrEqual(1);
      expect(plan.requires.filter((f: string) => f === "trans.motion"), `${label} (iii)`).toHaveLength(1);
      expect(plan.requires, `${label} requires`).toStrictEqual(["look.lut33", "trans.motion"]);

      const fadePlan = JSON.stringify(build(abProject(layers, FADE(1))));
      expect(JSON.stringify(plan), `${label} (iv) fade と差分不変`).toBe(asMotion(fadePlan, "slide-left"));

      const omitted = build(abProject(layers, TR("slide-left", 1)), { omit: ["trans.motion"] });
      expect(JSON.stringify(omitted), `${label} (v) omit は切替無しと一致`).toBe(JSON.stringify(build(abProject(layers))));
    }
  });

  it("TM-B-30 JSON 往復・純粋・決定的", () => {
    loadMotion();
    const input = deepFreeze(canon(TR("zoom-out")));
    const before = JSON.stringify(input);
    const first = build(input);
    const second = build(input);
    expect(segmentsOf(first)[0].transitionIn).toStrictEqual({ type: "zoom-out", durationSec: 0.5 });
    expect(second).toStrictEqual(first);
    expect(second).not.toBe(first);
    expect(segmentsOf(second)[0].transitionIn).not.toBe(segmentsOf(first)[0].transitionIn);
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.parse(JSON.stringify(first))).toStrictEqual(first);
    expect(JSON.stringify(first)).not.toContain("null");
  });

  it("TM-B-31 定数のピンと再 export", () => {
    const mod = loadMotion();
    expect([...mod.MOTION_TRANSITION_TYPES]).toStrictEqual(MOTION);
    expect(mod.TRANSITION_ZOOM_GAIN).toBe(1);
    for (const type of MOTION) {
      expect(TRANSITION_PRESETS.map((p) => p.type), `TRANSITION_PRESETS に ${type}`).toContain(type);
    }
    expect((renderPlanIndex as unknown as Record<string, unknown>).TRANSITION_MIN_SEC).toBe(0.1);
    expect((renderPlanIndex as unknown as Record<string, unknown>).TRANSITION_MAX_SEC).toBe(2);

    const index = renderPlanIndex as unknown as Record<string, unknown>;
    for (const name of MOTION_FUNCTIONS) {
      expect(index[name], `lib/render-plan/index.ts は ${name} を再 export すること`).toBe(mod[name]);
    }
    for (const name of MOTION_CONSTANTS) {
      expect(index[name], `lib/render-plan/index.ts は ${name} を再 export すること`).toBe(mod[name]);
    }
  });
});
