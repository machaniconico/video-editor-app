/// <reference types="vite/client" />
/**
 * trans.fade(フェード切替効果の書き出し)R3 受け入れテスト(凍結対象): builder の正規化・進行度・混合・先行画像・窓・wire 出力。
 * 正本は SPEC `.omc/plans/render-plan-v2-trans-fade-spec.md` §4・§5・§8.1・§9.1 のファイル A(TF-B-01〜27)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/transition.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * TF-B-24 は既存 6 機能の不変を確かめる PIN で、実装前から通ってよい。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TRANSITION_PRESETS } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §3.2 / §8.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface TransitionIn {
  type: "fade";
  durationSec: number;
}
type TransitionPrior = { kind: "background" } | { kind: "held"; index: number; at: number };
interface SegLike {
  start: number;
  end: number;
  transitionIn?: TransitionIn;
}
interface HeldLike {
  start: number;
  end: number;
  sourceIn: number;
  sourceOut: number;
  speed: number;
  freeze?: { at: number };
}

interface TransitionModule {
  TRANSITION_MIN_SEC: number;
  TRANSITION_MAX_SEC: number;
  normalizeTransitionIn: (raw: unknown, segmentStart: number, segmentEnd: number) => TransitionIn | undefined;
  transitionProgress: (start: number, durationSec: number, t: number) => number;
  fadeMix: (prior: number, current: number, progress: number) => number;
  transitionPrior: (segments: readonly SegLike[], index: number) => TransitionPrior | null;
  transitionWindowUs: (segment: SegLike, outputDurationSec: number) => { startUs: number; endUs: number } | null;
  heldSourceUs: (segment: HeldLike) => number;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/transition.ts";
const transitionModules = import.meta.glob<Partial<TransitionModule>>("../lib/render-plan/transition.ts", { eager: true });
const FUNCTIONS = [
  "normalizeTransitionIn", "transitionProgress", "fadeMix", "transitionPrior", "transitionWindowUs", "heldSourceUs",
] as const;
const CONSTANTS = ["TRANSITION_MIN_SEC", "TRANSITION_MAX_SEC"] as const;

function loadTransition(): TransitionModule {
  const mod = transitionModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/transition.ts がありません").toBeDefined();
  const index = renderPlanIndex as unknown as Record<string, unknown>;
  for (const name of FUNCTIONS) {
    expect(typeof mod?.[name], `transition.ts は関数 ${name} を export すること`).toBe("function");
    expect(index[name], `lib/render-plan/index.ts は ${name} を再 export すること`).toBe(mod?.[name]);
  }
  for (const name of CONSTANTS) {
    expect(typeof mod?.[name], `transition.ts は定数 ${name} を export すること`).toBe("number");
    expect(index[name], `lib/render-plan/index.ts は ${name} を再 export すること`).toBe(mod?.[name]);
  }
  return mod as TransitionModule;
}

const normalize = (raw: unknown, start: number, end: number) => loadTransition().normalizeTransitionIn(raw, start, end);
const progressOf = (start: number, durationSec: number, t: number) => loadTransition().transitionProgress(start, durationSec, t);
const mixOf = (prior: number, current: number, p: number) => loadTransition().fadeMix(prior, current, p);
const priorOf = (segments: readonly SegLike[], index: number) => loadTransition().transitionPrior(segments, index);
const windowOf = (segment: SegLike, outputDurationSec: number) => loadTransition().transitionWindowUs(segment, outputDurationSec);
const heldOf = (segment: HeldLike) => loadTransition().heldSourceUs(segment);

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
const FADE = (duration: unknown = 0.5): Obj => ({ type: "fade", duration });
const TI: TransitionIn = { type: "fade", durationSec: 0.5 };
const NON_FADE = [
  "none", "dissolve", "slide-left", "slide-right", "slide-up", "slide-down", "zoom-in", "zoom-out",
  "wipe-left", "wipe-right", "wipe-up", "wipe-down", "blur", "flash", "rotate", "glitch",
];
const SIX = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "time.freeze"];
const SEVEN = [...SIX, "trans.fade"];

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

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** シード固定の PRNG(mulberry32) */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** 差が tol 以下(ゼロの符号は不問)。tol 0 なら厳密一致 */
function expectClose(got: number, want: number, tol: number, label: string): void {
  expect(typeof got, label).toBe("number");
  expect(Number.isFinite(got), `${label} finite`).toBe(true);
  expect(Math.abs(got - want), `${label}: ${got} vs ${want}`).toBeLessThanOrEqual(tol);
}

const OPACITY_KEYS = (): Obj[] => [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")];
const SLIDE = (): Obj[] => [kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")];
// 入力順はわざと崩す(KT-B-26 と同じ)
const ALL = (): Obj[] => [
  kf(2, 360, "linear", "rotation"), kf(0, 0, "linear", "rotation"),
  kf(2, 100, "ease-out", "scale"), kf(0, 50, "ease-out", "scale"),
  kf(1, 25, "ease-in", "y"), kf(0, 0, "linear", "y"),
  kf(0.5, 0, "ease-out", "x"), kf(0, -100, "ease-out", "x"),
  ...OPACITY_KEYS(),
];

// ---------------------------------------------------------------------------
// normalizeTransitionIn (TF-B-01〜06)
// ---------------------------------------------------------------------------

describe("normalizeTransitionIn (TF-B-01〜06)", () => {
  it("TF-B-01 オブジェクト以外は捨てる", () => {
    for (const raw of [null, undefined, "fade", 5, true, [], [FADE()]]) {
      expect(normalize(raw, 1, 3), String(JSON.stringify(raw))).toBeUndefined();
    }
  });

  it("TF-B-02 type が fade に厳密一致しなければ捨てる", () => {
    for (const type of [...NON_FADE, "Fade", "FADE", 5, null]) {
      expect(normalize({ type, duration: 0.5 }, 1, 3), `type ${String(type)}`).toBeUndefined();
    }
    expect(normalize({ duration: 0.5 }, 1, 3), "type 欠落").toBeUndefined();
  });

  it("TF-B-03 duration が有限の正の数でなければ捨てる", () => {
    for (const duration of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.5", null, true, 0, -0, -1]) {
      expect(normalize({ type: "fade", duration }, 1, 3), `duration ${String(duration)}`).toBeUndefined();
    }
    expect(normalize({ type: "fade", duration: undefined }, 1, 3), "duration undefined").toBeUndefined();
    expect(normalize({ type: "fade" }, 1, 3), "duration 欠落").toBeUndefined();
  });

  it("TF-B-04 0.1〜2 秒へクランプする", () => {
    const run = (duration: number) => normalize({ type: "fade", duration }, 0, 10);
    const inputs = [0.05, 0.1, 0.2, 0.5, 2, 2.5, 1e6, 1e-9];
    const wants = [0.1, 0.1, 0.2, 0.5, 2, 2, 2, 0.1];
    inputs.forEach((duration, i) => {
      expect(run(duration), `duration ${duration}`).toStrictEqual({ type: "fade", durationSec: wants[i] });
    });
  });

  it("TF-B-05 segment の長さが上限(最小値より優先)", () => {
    expect(normalize(FADE(0.5), 2, 2.25)).toStrictEqual({ type: "fade", durationSec: 0.25 });
    expect(normalize(FADE(2), 1, 3)).toStrictEqual({ type: "fade", durationSec: 2 });
    expect(normalize(FADE(2), 1, 2)).toStrictEqual({ type: "fade", durationSec: 1 });
    expect(normalize(FADE(0.5), 0, 0.0625)).toStrictEqual({ type: "fade", durationSec: 0.0625 });
    expect(normalize(FADE(), 3, 3), "[3, 3)").toBeUndefined();
    expect(normalize(FADE(), 3, 2), "[3, 2)").toBeUndefined();
    expect(normalize(FADE(), Number.NaN, 3), "start NaN").toBeUndefined();
  });

  it("TF-B-06 純粋で、余分なメンバーを出さない", () => {
    const { normalizeTransitionIn } = loadTransition();
    const input = deepFreeze({ type: "fade", duration: 0.5, easing: "x" });
    const before = JSON.stringify(input);
    const now = vi.spyOn(Date, "now");
    const random = vi.spyOn(Math, "random");
    try {
      const result = normalizeTransitionIn(input, 1, 3);
      expect(now).toHaveBeenCalledTimes(0);
      expect(random).toHaveBeenCalledTimes(0);
      expect(result).toStrictEqual(TI);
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
// transitionProgress / fadeMix / transitionPrior / transitionWindowUs / heldSourceUs (TF-B-07〜13)
// ---------------------------------------------------------------------------

describe("進行度・混合・先行画像・窓・保持ソース時刻 (TF-B-07〜13)", () => {
  it("TF-B-07 transitionProgress の代表値(厳密一致)", () => {
    const a: [number, number][] = [[0.5, 0], [1, 0], [1.125, 0.25], [1.25, 0.5], [1.375, 0.75], [1.5, 1], [2, 1]];
    for (const [t, p] of a) expectClose(progressOf(1, 0.5, t), p, 0, `(1, 0.5, ${t})`);
    const b: [number, number][] = [[1, 0], [1.5, 0.25], [2, 0.5], [2.5, 0.75], [3, 1]];
    for (const [t, p] of b) expectClose(progressOf(1, 2, t), p, 0, `(1, 2, ${t})`);
  });

  it("TF-B-08 transitionProgress は不正な引数で RangeError", () => {
    const { transitionProgress } = loadTransition();
    const bad = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1", null, undefined] as unknown[];
    for (const value of bad) {
      const label = String(value);
      expect(() => transitionProgress(value as number, 0.5, 1), `start ${label}`).toThrow(RangeError);
      expect(() => transitionProgress(1, value as number, 1), `durationSec ${label}`).toThrow(RangeError);
      expect(() => transitionProgress(1, 0.5, value as number), `t ${label}`).toThrow(RangeError);
    }
    expect(() => transitionProgress(1, 0, 1), "durationSec 0").toThrow(RangeError);
    expect(() => transitionProgress(1, -1, 1), "durationSec -1").toThrow(RangeError);
  });

  it("TF-B-09 範囲と単調性(seed 固定 2000 組)", () => {
    const { transitionProgress } = loadTransition();
    const rand = prng(20261212);
    for (let i = 0; i < 2000; i++) {
      const start = rand() * 100;
      const durationSec = 0.05 + rand() * 3;
      const times = Array.from({ length: 20 }, () => start + durationSec * (rand() * 4 - 1)).sort((x, y) => x - y);
      let last = -Infinity;
      for (const t of times) {
        const p = transitionProgress(start, durationSec, t);
        expect(p >= 0 && p <= 1, `#${i} p=${p}`).toBe(true);
        expect(p >= last, `#${i} 単調性 t=${t}`).toBe(true);
        last = p;
        if (t <= start) expect(p, `#${i} t<=start`).toBe(0);
        if (t >= start + 2 * durationSec) expect(p, `#${i} t>=start+2D`).toBe(1);
      }
    }
  });

  it("TF-B-10 fadeMix(厳密一致)", () => {
    const cases: [number, number, number, number][] = [
      [0, 1, 0.25, 0.25], [0.5, 0.25, 0.5, 0.375], [230, 0, 0.5, 115], [0, 239, 0.5, 119.5],
      [0.2, 0.6, 1, 0.6], [0.2, 0.6, 2, 0.6], [0.2, 0.6, -1, 0.2],
    ];
    for (const [a, b, p, want] of cases) expectClose(mixOf(a, b, p), want, 0, `mix(${a}, ${b}, ${p})`);
    for (const p of [0, 0.25, 0.5, 0.75, 1]) expectClose(mixOf(0.7, 0.7, p), 0.7, 0, `mix(0.7, 0.7, ${p})`);
    expectClose(mixOf(0.1, 0.3, 0), 0.1, 0, "p = 0");
    expectClose(mixOf(0.1, 0.3, 1), 0.3, 0, "p = 1");
  });

  it("TF-B-11 transitionPrior", () => {
    const adjacent = priorOf([{ start: 0, end: 2 }, { start: 2, end: 4, transitionIn: TI }], 1);
    expect(adjacent).toStrictEqual({ kind: "held", index: 0, at: 2 });
    expect(Object.keys(adjacent as object)).toStrictEqual(["kind", "index", "at"]);
    expect(priorOf([{ start: 0, end: 2 }, { start: 2.5, end: 4, transitionIn: TI }], 1)).toStrictEqual({ kind: "background" });
    expect(priorOf([{ start: 0, end: 2, transitionIn: TI }], 0), "先頭 start 0").toStrictEqual({ kind: "background" });
    expect(priorOf([{ start: 1, end: 3, transitionIn: TI }], 0), "先頭 start 1").toStrictEqual({ kind: "background" });
    expect(priorOf([{ start: 0, end: 2 }, { start: 2, end: 4 }], 1), "切替無し").toBeNull();
    expect(priorOf([{ start: 0, end: 2 }, { start: 2, end: 4 }], 0), "切替無し(先頭)").toBeNull();

    // §4.9 の隣接 4 例
    for (const bStart of [2, 2.0000000001]) {
      expect(priorOf([{ start: 0, end: 2 }, { start: bStart, end: 4, transitionIn: TI }], 1), `B.start ${bStart}`).toStrictEqual({
        kind: "held", index: 0, at: 2,
      });
    }
    expect(priorOf([{ start: 0, end: 2 }, { start: 2.000001, end: 4, transitionIn: TI }], 1), "B.start 2.000001").toStrictEqual({
      kind: "background",
    });
    expect(priorOf([{ start: 0, end: 1.9999996 }, { start: 2, end: 4, transitionIn: TI }], 1), "A.end 1.9999996").toStrictEqual({
      kind: "held", index: 0, at: 1.9999996,
    });

    const list = [{ start: 0, end: 2 }, { start: 2, end: 4, transitionIn: TI }];
    for (const index of [-1, 1.5, list.length]) {
      expect(() => priorOf(list, index), `index ${index}`).toThrow(RangeError);
    }
  });

  it("TF-B-12 transitionWindowUs", () => {
    const seg = (start: number, end: number, durationSec: number): SegLike => ({ start, end, transitionIn: { type: "fade", durationSec } });
    expect(windowOf(seg(1, 3, 0.5), 3)).toStrictEqual({ startUs: 1000000, endUs: 1500000 });
    expect(windowOf(seg(1, 3, 2), 3)).toStrictEqual({ startUs: 1000000, endUs: 3000000 });
    expect(windowOf(seg(1, 3, 2), 2.2)).toStrictEqual({ startUs: 1000000, endUs: 2200000 });
    expect(windowOf(seg(0.1, 1, 0.2), 1)).toStrictEqual({ startUs: 100000, endUs: 300000 });
    expect(windowOf({ start: 1, end: 3 }, 3), "切替無し").toBeNull();
    expect(windowOf(seg(1, 3, 0.5), 1), "出力が窓の開始で終わる").toBeNull();
  });

  it("TF-B-13 heldSourceUs", () => {
    expect(heldOf({ start: 0, end: 2, sourceIn: 0.5, sourceOut: 2.5, speed: 1 })).toBe(2499999);
    expect(heldOf({ start: 0, end: 1, sourceIn: 0, sourceOut: 2, speed: 2 })).toBe(1999999);
    expect(heldOf({ start: 0, end: 1, sourceIn: 0, sourceOut: 2, speed: 1 })).toBe(999999);
    expect(heldOf({ start: 0, end: 2, sourceIn: 0.5, sourceOut: 2.5, speed: 1, freeze: { at: 0.5 } })).toBe(1000000);
    expect(heldOf({ start: 1, end: 3, sourceIn: 1, sourceOut: 3, speed: 1, freeze: { at: 0.25 } })).toBe(250000);
    expect(heldOf({ start: 0, end: 2, sourceIn: 0, sourceOut: 1.5, speed: 1 })).toBe(1499999);
  });
});

// ---------------------------------------------------------------------------
// buildRenderPlan と trans.fade (TF-B-14〜25)
// ---------------------------------------------------------------------------

describe("buildRenderPlan と trans.fade (TF-B-14〜25)", () => {
  it("TF-B-14 代表フィクスチャのプラン", () => {
    loadTransition();
    const plan = build(canon(FADE()));
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["trans.fade"]);
    expect(plan.output.durationSec).toBe(3);
    expect(JSON.stringify(segmentsOf(plan)[0])).toBe(
      '{"clipId":"c1","uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"fit":"contain","transitionIn":{"type":"fade","durationSec":0.5}}',
    );
    expect(Object.keys(plan)).toStrictEqual(["version", "requires", "output", "videoLayers", "audioLayers", "texts"]);
  });

  it("TF-B-15 切替は version / requires / transitionIn 以外を変えない", () => {
    loadTransition();
    const project = (withTransition: boolean): Obj =>
      base({
        tracks: [
          vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 2, trimEnd: 2, ...(withTransition ? { transition: FADE() } : {}) })]),
          vtrack([clip("M", { sourceUri: "file:///music.mp3", duration: 4, trimEnd: 4, volume: 0.5 })], { id: "a1", type: "audio", label: "A1" }),
        ],
        textOverlays: [{
          id: "t1", text: "Hello", fontSize: 24, color: "#ffffff", position: "center", bold: false, italic: false,
          x: 50, y: 50, rotation: 0, startTime: 0, endTime: 4,
        }],
      });
    const fading = build(project(true));
    const plain = build(project(false));
    expect(fading.version).toBe(2);
    expect(fading.requires).toStrictEqual(["trans.fade"]);
    expect(segmentOf(fading, "B").transitionIn).toStrictEqual(TI);
    expect(fading.output.durationSec).toBe(plain.output.durationSec);
    expect(fading.audioLayers).toStrictEqual(plain.audioLayers);
    expect(fading.texts).toStrictEqual(plain.texts);
    delete fading.requires;
    for (const segment of segmentsOf(fading)) delete segment.transitionIn;
    fading.version = 1;
    expect(JSON.stringify(fading)).toBe(JSON.stringify(plain));
  });

  it("TF-B-16 omit", () => {
    loadTransition();
    const plain = plainJson();
    const noFade = build(canon(FADE()), { omit: ["trans.fade"] });
    expect(noFade.version).toBe(1);
    expect(JSON.stringify(noFade), "trans.fade を omit").toBe(plain);
    expect(JSON.stringify(build(canon(FADE()), { omit: "v2" })), "v2").toBe(plain);
    expect(segmentsOf(build(canon(FADE()), { omit: ["trans.dissolve"] }))[0].transitionIn, "未知名は無視").toStrictEqual(TI);

    const both = canon(FADE(), { keyframes: OPACITY_KEYS() });
    expect(build(both).requires, "前提").toStrictEqual(["key.opacity", "trans.fade"]);
    expect(build(both, { omit: ["key.opacity"] }).requires).toStrictEqual(["trans.fade"]);
    const noTransition = build(both, { omit: ["trans.fade"] });
    expect(noTransition.requires).toStrictEqual(["key.opacity"]);
    expect(hasOwn(segmentsOf(noTransition)[0], "transitionIn")).toBe(false);
  });

  it("TF-B-17 7 機能の並びと segment のキー順", () => {
    loadTransition();
    const plan = build(
      canon(
        FADE(),
        {
          crop: { top: 10, right: 0, bottom: 0, left: 0 },
          isFlippedH: true,
          keyframes: [...OPACITY_KEYS(), ...SLIDE()],
          freezeFrameAt: 0.5,
        },
        { colorAdjustments: { ...ZERO_ADJ, saturation: -100 } },
      ),
    );
    expect(plan.requires).toStrictEqual(SEVEN);
    expect(Object.keys(segmentsOf(plan)[0])).toStrictEqual([
      "clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit", "transitionIn", "geom", "keyframes", "look", "freeze",
    ]);
  });

  it("TF-B-18 持ち主と Prior", () => {
    const { transitionPrior } = loadTransition();
    // (a) 隣接
    const a = build(base({ tracks: [vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 2, trimEnd: 2, transition: FADE() })])] }));
    expect(hasOwn(segmentOf(a, "A"), "transitionIn"), "(a) A").toBe(false);
    expect(segmentOf(a, "B").transitionIn, "(a) B").toStrictEqual(TI);
    expect(transitionPrior(segmentsOf(a), 1), "(a) Prior").toStrictEqual({ kind: "held", index: 0, at: 2 });

    // (b) 重なり
    const b = build(
      base({
        tracks: [vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 1, duration: 3, trimEnd: 3, transition: FADE() })])],
      }),
    );
    const bSegment = segmentOf(b, "B");
    expect([bSegment.start, bSegment.end, bSegment.sourceIn], "(b) B は頭を削られる").toStrictEqual([2, 4, 1]);
    expect(bSegment.transitionIn, "(b) B").toStrictEqual(TI);
    expect(hasOwn(segmentOf(b, "A"), "transitionIn"), "(b) A").toBe(false);
    expect(transitionPrior(segmentsOf(b), 1), "(b) Prior").toStrictEqual({ kind: "held", index: 0, at: 2 });

    // (c) 隙間
    const c = build(base({ tracks: [vtrack([clip("A", { trimEnd: 1 }), clip("B", { timelineOffset: 2, trimEnd: 2, transition: FADE() })])] }));
    expect(segmentOf(c, "B").transitionIn, "(c) B").toStrictEqual(TI);
    expect(transitionPrior(segmentsOf(c), 1), "(c) Prior").toStrictEqual({ kind: "background" });

    // (d) 先頭クリップ
    const d = build(base({ tracks: [vtrack([clip("A", { trimEnd: 2, transition: FADE() })])] }));
    expect(segmentOf(d, "A").start, "(d) 前提").toBe(0);
    expect(segmentOf(d, "A").transitionIn, "(d) A").toStrictEqual(TI);
    expect(transitionPrior(segmentsOf(d), 0), "(d) Prior").toStrictEqual({ kind: "background" });

    // (e) 両方に切替
    const e = build(
      base({
        tracks: [vtrack([clip("A", { trimEnd: 2, transition: FADE() }), clip("B", { timelineOffset: 2, trimEnd: 2, transition: FADE() })])],
      }),
    );
    expect(segmentOf(e, "A").transitionIn, "(e) A").toStrictEqual(TI);
    expect(segmentOf(e, "B").transitionIn, "(e) B").toStrictEqual(TI);
  });

  it("TF-B-19 短い入側は D が長さに制限される", () => {
    loadTransition();
    const a = build(base({ tracks: [vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 2, trimEnd: 0.25, transition: FADE() })])] }));
    expect(segmentOf(a, "B").transitionIn).toStrictEqual({ type: "fade", durationSec: 0.25 });

    const b = build(
      base({
        tracks: [vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 1, duration: 1.25, trimEnd: 1.25, transition: FADE() })])],
      }),
    );
    const segment = segmentOf(b, "B");
    expect([segment.start, segment.end]).toStrictEqual([2, 2.25]);
    expect(segment.transitionIn).toStrictEqual({ type: "fade", durationSec: 0.25 });
  });

  it("TF-B-20 出さない場合は切替無しのプランと同一", () => {
    loadTransition();
    const plain = plainJson();
    const dropped: [string, unknown][] = [
      ...NON_FADE.filter((type) => !/^(slide|zoom|wipe)-/.test(type)).map((type): [string, unknown] => [`type ${type}`, { type, duration: 0.5 }]),
      ["duration NaN", FADE(Number.NaN)],
      ["duration 0", FADE(0)],
      ["duration -1", FADE(-1)],
      ['duration "0.5"', FADE("0.5")],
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
        base({ tracks: [vtrack([clip("A", { trimEnd: 5 }), clip("B", { timelineOffset: 1, trimEnd: 2, transition: FADE() })])] }),
      ],
      [
        "非表示の video トラック",
        base({ tracks: [vtrack([clip("hidden", { transition: FADE() })], { id: "v0", isHidden: true }), vtrack([clip("c1")])] }),
      ],
      ["tracks が空のルートからの旧フォールバック", base({ tracks: [], transition: FADE() })],
    ];
    for (const [label, raw] of cases) {
      const plan = build(raw);
      expect(plan.version, label).toBe(1);
      expect(hasOwn(plan, "requires"), label).toBe(false);
      expect(segmentsOf(plan).length, label).toBeGreaterThan(0);
      for (const segment of segmentsOf(plan)) expect(hasOwn(segment, "transitionIn"), label).toBe(false);
    }
  });

  it("TF-B-21 クランプが wire に出る", () => {
    loadTransition();
    expect(segmentsOf(build(canon(FADE(0.05))))[0].transitionIn).toStrictEqual({ type: "fade", durationSec: 0.1 });
    expect(segmentsOf(build(canon(FADE(5))))[0].transitionIn).toStrictEqual({ type: "fade", durationSec: 2 });
  });

  it("TF-B-22 JSON 往復・純粋・決定的", () => {
    loadTransition();
    const input = deepFreeze(canon(FADE()));
    const before = JSON.stringify(input);
    const first = build(input);
    const second = build(input);
    expect(segmentsOf(first)[0].transitionIn).toStrictEqual(TI);
    expect(second).toStrictEqual(first);
    expect(second).not.toBe(first);
    expect(segmentsOf(second)[0].transitionIn).not.toBe(segmentsOf(first)[0].transitionIn);
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.parse(JSON.stringify(first))).toStrictEqual(first);
    expect(JSON.stringify(first)).not.toContain("null");
  });

  it("TF-B-23 他機能と独立", () => {
    loadTransition();
    const overrides = { freezeFrameAt: 0.5, keyframes: [kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")] };
    const plan = build(canon(FADE(), overrides));
    const without = build(canon(undefined, overrides));
    const segment = segmentsOf(plan)[0];
    expect(segment.freeze).toStrictEqual({ at: 1.5 });
    expect(segment.keyframes).toStrictEqual(segmentsOf(without)[0].keyframes);
    expect(segment.keyframes).toStrictEqual([
      { prop: "x", t: 1, v: -1, ease: "ease-out" },
      { prop: "x", t: 1.5, v: 0, ease: "ease-out" },
    ]);
    expect(segment.transitionIn).toStrictEqual(TI);
    expect(plan.requires).toStrictEqual(["key.transform", "time.freeze", "trans.fade"]);
  });

  it("TF-B-24 既存 6 機能は変わらない(PIN)", () => {
    const opacityOnly = build(canon(undefined, { keyframes: OPACITY_KEYS() }));
    expect(opacityOnly.requires).toStrictEqual(["key.opacity"]);
    expect(JSON.stringify(segmentsOf(opacityOnly)[0])).toBe(
      '{"clipId":"c1","uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"fit":"contain","keyframes":[{"prop":"opacity","t":1,"v":0,"ease":"ease-out"},{"prop":"opacity","t":2,"v":1,"ease":"ease-out"}]}',
    );

    const six = build(
      canon(
        undefined,
        { crop: { top: 10, right: 0, bottom: 0, left: 0 }, isFlippedH: true, keyframes: ALL(), freezeFrameAt: 0.5 },
        { colorAdjustments: { ...ZERO_ADJ, saturation: -100 } },
      ),
    );
    expect(six.requires).toStrictEqual(SIX);
    const text = JSON.stringify(six);
    expect(text).not.toContain('"transitionIn"');
    expect(text).not.toContain('"trans.fade"');
  });

  it("TF-B-25 offset の正規化に従う", () => {
    loadTransition();
    for (const timelineOffset of [-3, Number.NaN, null]) {
      const plan = build(base({ tracks: [vtrack([clip("c1", { timelineOffset, transition: FADE() })])] }));
      const segment = segmentsOf(plan)[0];
      expect(segment.start, String(timelineOffset)).toBe(0);
      expect(segment.transitionIn, String(timelineOffset)).toStrictEqual(TI);
    }
  });
});

// ---------------------------------------------------------------------------
// 共有ベクタ (TF-B-26) と定数のピン (TF-B-27)
// ---------------------------------------------------------------------------

interface VectorFile {
  capabilities: string[];
  supportedFeatures: string[];
  plans: {
    valid: {
      id: string;
      plan: string;
      transitions: (TransitionIn | null)[];
      priors: (TransitionPrior | null)[];
      windowsUs: ([number, number] | null)[];
    }[];
  };
  progress: {
    exact: { id: string; start: number; durationSec: number; t: number; p: number }[];
    approx: { id: string; start: number; durationSec: number; t: number; p: number }[];
  };
  mix: { id: string; prior: number; current: number; progress: number; value: number }[];
  held: {
    id: string;
    segment: { start: number; end: number; sourceIn: number; sourceOut: number; speed: number; freezeAt: number | null };
    sourceUs: number;
  }[];
  windows: {
    id: string;
    segment: { start: number; end: number; durationSec: number };
    outputDurationSec: number;
    windowUs: [number, number] | null;
  }[];
}

describe("共有ベクタ (TF-B-26) と定数 (TF-B-27)", () => {
  it("TF-B-26 共有ベクタと参照実装が一致", () => {
    const path = join(process.cwd(), "modules/native-export/test-vectors/transition-v2.json");
    expect(existsSync(path), "transition-v2.json がありません。`node scripts/gen-transition-vectors.mjs` で生成してください").toBe(true);
    const vectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
    const { transitionProgress, fadeMix, transitionPrior, transitionWindowUs, heldSourceUs } = loadTransition();

    expect(vectors.capabilities).toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", ...[...SEVEN, "layer.multi", "overlay.sticker", "trans.motion", "key.mask"].sort()]);
    expect(vectors.supportedFeatures).toStrictEqual(["geom.crop", "geom.flip"]);

    expect(vectors.progress.exact.length).toBeGreaterThanOrEqual(200);
    expect(vectors.progress.approx.length).toBeGreaterThanOrEqual(200);
    for (const s of vectors.progress.exact) expectClose(transitionProgress(s.start, s.durationSec, s.t), s.p, 0, s.id);
    for (const s of vectors.progress.approx) expectClose(transitionProgress(s.start, s.durationSec, s.t), s.p, 1e-12, s.id);

    expect(vectors.mix.length).toBeGreaterThanOrEqual(100);
    for (const m of vectors.mix) expectClose(fadeMix(m.prior, m.current, m.progress), m.value, 0, m.id);

    expect(vectors.held.length).toBeGreaterThanOrEqual(20);
    for (const h of vectors.held) {
      const { freezeAt, ...rest } = h.segment;
      const segment: HeldLike = freezeAt === null ? rest : { ...rest, freeze: { at: freezeAt } };
      expect(heldSourceUs(segment), h.id).toBe(h.sourceUs);
    }

    expect(vectors.windows.length).toBeGreaterThanOrEqual(20);
    expect(vectors.windows.filter((w) => w.windowUs === null).length).toBeGreaterThanOrEqual(2);
    for (const w of vectors.windows) {
      const got = transitionWindowUs(
        { start: w.segment.start, end: w.segment.end, transitionIn: { type: "fade", durationSec: w.segment.durationSec } },
        w.outputDurationSec,
      );
      expect(got, w.id).toStrictEqual(w.windowUs === null ? null : { startUs: w.windowUs[0], endUs: w.windowUs[1] });
    }

    expect(vectors.plans.valid.map((p) => p.id)).toContain("canonical");
    for (const entry of vectors.plans.valid) {
      const plan = JSON.parse(entry.plan);
      const segments = segmentsOf(plan) as (SegLike & Obj)[];
      expect(entry.transitions.length, entry.id).toBe(segments.length);
      expect(entry.priors.length, entry.id).toBe(segments.length);
      expect(entry.windowsUs.length, entry.id).toBe(segments.length);
      expect(segments.map((s) => s.transitionIn ?? null), `${entry.id} transitions`).toStrictEqual(entry.transitions);
      segments.forEach((segment, i) => {
        expect(transitionPrior(segments, i), `${entry.id} prior #${i}`).toStrictEqual(entry.priors[i]);
        const window = transitionWindowUs(segment, plan.output.durationSec);
        const want = entry.windowsUs[i];
        expect(window, `${entry.id} window #${i}`).toStrictEqual(want === null ? null : { startUs: want[0], endUs: want[1] });
      });
    }
    // 代表プランの segment は builder の実出力と一致する
    const canonical = vectors.plans.valid.find((p) => p.id === "canonical")!;
    expect(segmentsOf(JSON.parse(canonical.plan))[0]).toStrictEqual(segmentsOf(build(canon(FADE())))[0]);
  });

  it("TF-B-27 定数のピン", () => {
    loadTransition();
    const { TRANSITION_MIN_SEC, TRANSITION_MAX_SEC } = transitionModules[MODULE_PATH] as TransitionModule;
    expect(TRANSITION_MIN_SEC).toBe(0.1);
    expect(TRANSITION_MAX_SEC).toBe(2);
    expect(TRANSITION_PRESETS).toEqual(expect.arrayContaining([expect.objectContaining({ type: "fade", label: "フェード" })]));
  });
});
