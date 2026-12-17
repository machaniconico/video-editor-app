/// <reference types="vite/client" />
/**
 * key.transform(x / y / scale / rotation キーフレーム)R3 受け入れテスト(凍結対象): builder の正規化・補間・行列・wire 出力。
 * 正本は SPEC `.omc/plans/keyframe-transform-spec.md` §4・§5・§9.1 のファイル A(KT-B-01〜31, 42〜44)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/transform.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * KT-B-43 / KT-B-44 は既存機能の不変を確かめる PIN で、実装前から通ってよい。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { interpolateKeyframes, KEYFRAME_PROPERTY_LABELS, type Keyframe } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §3.2 / §8.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

type KeyEase = "linear" | "ease-in" | "ease-out" | "ease-in-out";
type TransformProp = "x" | "y" | "scale" | "rotation";

interface TransformKey {
  prop: TransformProp;
  t: number;
  v: number;
  ease: KeyEase;
}
interface OpacityKey {
  prop: "opacity";
  t: number;
  v: number;
  ease: KeyEase;
}
type SegmentKey = OpacityKey | TransformKey;
interface TransformState {
  x: number;
  y: number;
  scale: number;
  rotation: number;
}
interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

interface TransformModule {
  normalizeTransformKeys: (raw: unknown, clipOffset: number) => TransformKey[];
  transformAt: (keys: readonly SegmentKey[], t: number) => TransformState;
  transformMatrix: (state: TransformState, outWidth: number, outHeight: number) => Affine;
  transformDestPoint: (
    state: TransformState,
    outWidth: number,
    outHeight: number,
    x: number,
    y: number,
  ) => { x: number; y: number } | null;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/transform.ts";
const transformModules = import.meta.glob<Partial<TransformModule>>("../lib/render-plan/transform.ts", { eager: true });
const EXPORTS = ["normalizeTransformKeys", "transformAt", "transformMatrix", "transformDestPoint"] as const;

function loadTransform(): TransformModule {
  const mod = transformModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/transform.ts がありません").toBeDefined();
  const index = renderPlanIndex as unknown as Record<string, unknown>;
  for (const name of EXPORTS) {
    expect(typeof mod?.[name], `transform.ts は関数 ${name} を export すること`).toBe("function");
    expect(index[name], `lib/render-plan/index.ts は ${name} を再 export すること`).toBe(mod?.[name]);
  }
  return mod as TransformModule;
}

const normalize = (raw: unknown, clipOffset: number): TransformKey[] => loadTransform().normalizeTransformKeys(raw, clipOffset);
const stateAt = (keys: readonly SegmentKey[], t: number): TransformState => loadTransform().transformAt(keys, t);
const matrixOf = (state: TransformState, w: number, h: number): Affine => loadTransform().transformMatrix(state, w, h);
const destOf = (state: TransformState, w: number, h: number, x: number, y: number) =>
  loadTransform().transformDestPoint(state, w, h, x, y);

// ---------------------------------------------------------------------------
// 共通フィクスチャ(SPEC §9.1)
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

/** CANON。`keyframes` を第 1 引数に取る。派生は clipOverrides / rootOverrides */
const canon = (keyframes: unknown, clipOverrides: Obj = {}, rootOverrides: Obj = {}): Obj =>
  base({ tracks: [vtrack([clip("c1", { ...CANON_CLIP, keyframes, ...clipOverrides })])], ...rootOverrides });

/** `keyframes` キーそのものを持たない CANON */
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

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

const SLIDE = (): Obj[] => [kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")];
const KX: TransformKey[] = [
  { prop: "x", t: 1, v: -1, ease: "ease-out" },
  { prop: "x", t: 1.5, v: 0, ease: "ease-out" },
];
const FADE = (): Obj[] => [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")];
const KA: OpacityKey[] = [
  { prop: "opacity", t: 1, v: 0, ease: "ease-out" },
  { prop: "opacity", t: 2, v: 1, ease: "ease-out" },
];
// 入力順はわざと崩す
const ALL = (): Obj[] => [
  kf(2, 360, "linear", "rotation"), kf(0, 0, "linear", "rotation"),
  kf(2, 100, "ease-out", "scale"), kf(0, 50, "ease-out", "scale"),
  kf(1, 25, "ease-in", "y"), kf(0, 0, "linear", "y"),
  kf(0.5, 0, "ease-out", "x"), kf(0, -100, "ease-out", "x"),
  ...FADE(),
];
// offset 1 での transform 部分
const KALL: TransformKey[] = [
  { prop: "x", t: 1, v: -1, ease: "ease-out" }, { prop: "x", t: 1.5, v: 0, ease: "ease-out" },
  { prop: "y", t: 1, v: 0, ease: "linear" }, { prop: "y", t: 2, v: 0.25, ease: "ease-in" },
  { prop: "scale", t: 1, v: 0.5, ease: "ease-out" }, { prop: "scale", t: 3, v: 1, ease: "ease-out" },
  { prop: "rotation", t: 1, v: 0, ease: "linear" }, { prop: "rotation", t: 3, v: 360, ease: "linear" },
];
const I: TransformState = { x: 0, y: 0, scale: 1, rotation: 0 };
const st = (o: Partial<TransformState> = {}): TransformState => ({ ...I, ...o });

/** KT-B-02 / KT-B-30 の入力 */
const MIXED_INVALID = (): unknown[] => [
  null,
  [],
  "x",
  kf(0, 50, "linear", "opacity"),
  kf(0, 50, "linear", "skew"),
  { property: "x", time: "0", value: 10, easing: "linear" },
  kf(Number.NaN, 10, "linear", "x"),
  kf(1, Number.POSITIVE_INFINITY, "linear", "y"),
  kf(0.5, 40, "linear", "x"),
];

const key = (prop: TransformProp, t: number, v: number, ease: KeyEase = "linear"): TransformKey => ({ prop, t, v, ease });
const EASES: KeyEase[] = ["linear", "ease-in", "ease-out", "ease-in-out"];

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

/** 各成分の差が tol 以下(ゼロの符号は不問)。tol 0 なら厳密一致 */
function expectClose(got: object | null, want: object, tol: number, label: string): void {
  expect(got, label).not.toBeNull();
  for (const [name, value] of Object.entries(want)) {
    const actual = (got as Record<string, number>)[name];
    expect(typeof actual, `${label}.${name}`).toBe("number");
    expect(Number.isFinite(actual), `${label}.${name} finite`).toBe(true);
    expect(Math.abs((actual as number) - (value as number)), `${label}.${name}: ${actual} vs ${value}`).toBeLessThanOrEqual(tol);
  }
}

const apply = (m: Affine, x: number, y: number) => ({ x: m.a * x + m.c * y + m.tx, y: m.b * x + m.d * y + m.ty });

// ---------------------------------------------------------------------------
// normalizeTransformKeys (KT-B-01〜08)
// ---------------------------------------------------------------------------

describe("normalizeTransformKeys (KT-B-01〜08)", () => {
  it("KT-B-01 配列でない入力は空", () => {
    for (const raw of [null, undefined, {}, "x", 5]) {
      expect(normalize(raw, 0), String(raw)).toStrictEqual([]);
    }
  });

  it("KT-B-02 x / y / scale / rotation の有限な数値だけを拾う", () => {
    expect(normalize(MIXED_INVALID(), 0)).toStrictEqual([{ prop: "x", t: 0.5, v: 0.4, ease: "linear" }]);
  });

  it("KT-B-03 値のクランプと単位変換", () => {
    const run = (property: string, values: number[]) =>
      normalize(values.map((value, i) => kf(i, value, "linear", property)), 0).map((k) => k.v);
    expect(run("x", [-250, -37, 0, 100, 250]), "x").toStrictEqual([-1, -0.37, 0, 1, 1]);
    expect(run("y", [-250, -37, 0, 100, 250]), "y").toStrictEqual([-1, -0.37, 0, 1, 1]);
    expect(run("scale", [-20, 37, 100, 300, 999]), "scale").toStrictEqual([0, 0.37, 1, 3, 3]);
    expect(run("rotation", [-720, -90, 0.5, 360, 1e6]), "rotation").toStrictEqual([-360, -90, 0.5, 360, 360]);
  });

  it("KT-B-04 未知の easing は linear", () => {
    const missing = { id: "kf_3", time: 3, property: "x", value: 50 };
    const unknown = normalize([kf(0, 50, "bounce", "x"), kf(1, 50, null, "x"), kf(2, 50, 5, "x"), missing], 0);
    expect(unknown.map((k) => k.ease)).toStrictEqual(["linear", "linear", "linear", "linear"]);

    const known = normalize(EASES.map((ease, i) => kf(i, 50, ease, "scale")), 0);
    expect(known.map((k) => k.ease)).toStrictEqual(EASES);
  });

  it("KT-B-05 時刻は offset を足した絶対秒、表現できないものだけ落とす", () => {
    const ts = (items: Obj[], offset: number) => normalize(items, offset).map((k) => k.t);
    expect(ts([kf(0.5, 10, "linear", "x")], 1), "(a)").toStrictEqual([1.5]);
    expect(ts([kf(-0.5, 10, "linear", "x"), kf(1, 10, "linear", "x")], 1), "(b)").toStrictEqual([0.5, 2]);
    expect(ts([kf(-0.5, 10, "linear", "x"), kf(1, 10, "linear", "x")], 0), "(c)").toStrictEqual([1]);
    expect(ts([kf(1, 10, "linear", "x")], 86400), "(d)").toStrictEqual([]);
    expect(ts([kf(100, 10, "linear", "x")], 1), "(e)").toStrictEqual([101]);
  });

  it("KT-B-06 同時刻は後勝ち、群の順は x, y, scale, rotation", () => {
    const raw = [
      kf(1, 10, "linear", "x"), kf(0, 150, "linear", "scale"), kf(0, 20, "ease-in", "x"),
      kf(0, 5, "linear", "y"), kf(1, 30, "ease-out", "x"),
    ];
    expect(normalize(raw, 0)).toStrictEqual([
      { prop: "x", t: 0, v: 0.2, ease: "ease-in" },
      { prop: "x", t: 1, v: 0.3, ease: "ease-out" },
      { prop: "y", t: 0, v: 0.05, ease: "linear" },
      { prop: "scale", t: 0, v: 1.5, ease: "linear" },
    ]);
  });

  it("KT-B-07 恒等のプロパティは出さない", () => {
    expect(normalize([kf(0, 0, "linear", "x"), kf(1, 0, "linear", "x")], 0), "x 全 0").toStrictEqual([]);
    expect(normalize([kf(0, 100, "linear", "scale"), kf(1, 100, "linear", "scale")], 0), "scale 全 100").toStrictEqual([]);
    expect(normalize([kf(0, 0, "linear", "rotation")], 0), "rotation 0").toStrictEqual([]);
    expect(normalize([kf(0, -0, "linear", "x")], 0), "x -0").toStrictEqual([]);
    expect(normalize([kf(0, 360, "linear", "rotation")], 0), "rotation 360 は既定値ではない").toHaveLength(1);
    const scaled = normalize([kf(0, 100, "linear", "scale"), kf(1, 400, "linear", "scale")], 0);
    expect(scaled.map((k) => k.v), "scale 100→400").toStrictEqual([1, 3]);
    const mixed = normalize([kf(0, 0, "linear", "x"), kf(1, 0, "linear", "x"), kf(0, 50, "linear", "scale")], 0);
    expect(mixed, "x 全 0 と scale 50").toStrictEqual([{ prop: "scale", t: 0, v: 0.5, ease: "linear" }]);
  });

  it("KT-B-08 純粋で、余分なキーも -0 も出さない", () => {
    const { normalizeTransformKeys } = loadTransform();
    const input = deepFreeze([kf(-0, -0, "linear", "y"), kf(1, 10, "linear", "y")]);
    const before = JSON.stringify(input);
    const now = vi.spyOn(Date, "now");
    const random = vi.spyOn(Math, "random");
    try {
      const keys = normalizeTransformKeys(input, 0);
      expect(now).toHaveBeenCalledTimes(0);
      expect(random).toHaveBeenCalledTimes(0);
      expect(keys).toHaveLength(2);
      for (const k of keys) expect(Object.keys(k)).toStrictEqual(["prop", "t", "v", "ease"]);
      expect(Object.is(keys[0]!.t, 0), "t は +0").toBe(true);
      expect(Object.is(keys[0]!.v, 0), "v は +0").toBe(true);
      expect(keys[0]).not.toBe(input[0]);
      expect(keys[1]).not.toBe(input[1]);
    } finally {
      now.mockRestore();
      random.mockRestore();
    }
    expect(JSON.stringify(input)).toBe(before);
    expect(Object.is(input[0]!.time, -0), "入力の -0 は変えない").toBe(true);
  });
});

// ---------------------------------------------------------------------------
// transformAt (KT-B-09〜14)
// ---------------------------------------------------------------------------

describe("transformAt (KT-B-09〜14)", () => {
  it("KT-B-09 代表フィクスチャの値", () => {
    const keys = [...KA, ...KALL];
    const table: [number, TransformState][] = [
      [0.5, { x: -1, y: 0, scale: 0.5, rotation: 0 }],
      [1, { x: -1, y: 0, scale: 0.5, rotation: 0 }],
      [1.25, { x: -0.25, y: 0.015625, scale: 0.6171875, rotation: 45 }],
      [1.5, { x: 0, y: 0.0625, scale: 0.71875, rotation: 90 }],
      [2, { x: 0, y: 0.25, scale: 0.875, rotation: 180 }],
      [2.5, { x: 0, y: 0.25, scale: 0.96875, rotation: 270 }],
      [3, { x: 0, y: 0.25, scale: 1, rotation: 360 }],
      [4, { x: 0, y: 0.25, scale: 1, rotation: 360 }],
    ];
    for (const [t, want] of table) {
      const got = stateAt(keys, t);
      expect(got, `T=${t}`).toStrictEqual(want);
      expect(Object.keys(got), `T=${t}`).toStrictEqual(["x", "y", "scale", "rotation"]);
    }
  });

  it("KT-B-10 4 種の easing は右側のキーのもの", () => {
    const table: [KeyEase, number[]][] = [
      ["linear", [0.25, 0.5, 0.75]],
      ["ease-in", [0.0625, 0.25, 0.5625]],
      ["ease-out", [0.4375, 0.75, 0.9375]],
      ["ease-in-out", [0.125, 0.5, 0.875]],
    ];
    for (const [ease, wants] of table) {
      const keys = [key("scale", 0, 0), key("scale", 1, 1, ease)];
      [0.25, 0.5, 0.75].forEach((t, i) => expect(stateAt(keys, t).scale, `${ease} T=${t}`).toBe(wants[i]));
    }
    expect(stateAt([key("scale", 0, 0, "ease-in"), key("scale", 2, 1, "linear")], 1).scale).toBe(0.5);
    expect(stateAt([key("scale", 0, 0, "linear"), key("scale", 2, 1, "ease-in")], 1).scale).toBe(0.25);
  });

  it("KT-B-11 既定値と opacity の無視", () => {
    expect(stateAt([], 0)).toStrictEqual(I);
    expect(stateAt(KA, 1.5)).toStrictEqual(I);
    expect(stateAt([key("scale", 0, 2)], 5)).toStrictEqual({ x: 0, y: 0, scale: 2, rotation: 0 });
  });

  it("KT-B-12 端、1 キー、3 キー", () => {
    const keys = [key("x", 1, 0.2), key("x", 2, 0.8)];
    expect(stateAt(keys, -5).x).toBe(0.2);
    expect(stateAt(keys, 0.999).x).toBe(0.2);
    expect(stateAt(keys, 2.001).x).toBe(0.8);
    expect(stateAt(keys, 1e6).x).toBe(0.8);
    for (const t of [0, 3, 9]) expect(stateAt([key("y", 3, 0.4)], t).y, `T=${t}`).toBe(0.4);

    const three = [key("rotation", 0, 90), key("rotation", 1, 0), key("rotation", 2, 90, "ease-in")];
    expect(Object.is(stateAt(three, 1).rotation, 0), "T=1 はキーの値そのもの").toBe(true);
    expect(stateAt(three, 1.5).rotation).toBe(22.5);
  });

  it("KT-B-13 非有限・非数の T は RangeError(空配列でも)", () => {
    const { transformAt } = loadTransform();
    const bad: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1", null, undefined];
    for (const t of bad) {
      expect(() => transformAt(KALL, t as number), String(t)).toThrow(RangeError);
      expect(() => transformAt([], t as number), `empty ${String(t)}`).toThrow(RangeError);
    }
  });

  it("KT-B-14 既存 interpolateKeyframes と一致", () => {
    const { normalizeTransformKeys, transformAt } = loadTransform();
    const random = prng(0x2002);
    const RANGE: Record<TransformProp, [number, number, number]> = {
      x: [-100, 100, 100],
      y: [-100, 100, 100],
      scale: [0, 300, 100],
      rotation: [-360, 360, 1],
    };
    let compared = 0;
    for (const prop of ["x", "y", "scale", "rotation"] as TransformProp[]) {
      const [low, high, unit] = RANGE[prop];
      for (let group = 0; group < 200; group++) {
        const kfs: Keyframe[] = [];
        let time = random() * 2;
        const count = 1 + Math.floor(random() * 6);
        for (let i = 0; i < count; i++) {
          const value = random() < 0.3 ? Math.round(low + random() * (high - low)) : low + random() * (high - low);
          kfs.push({
            id: `${prop}${group}k${i}`, time, property: prop, value, easing: EASES[Math.floor(random() * 4)]!,
          } as Keyframe);
          time += 0.01 + random() * 1.5;
        }
        const keys = normalizeTransformKeys(kfs, 0);
        for (let i = 0; i < 20; i++) {
          const at = i < kfs.length ? kfs[i]!.time : -0.5 + random() * (time + 1);
          const got = transformAt(keys, at)[prop] * unit;
          const want = interpolateKeyframes(kfs, prop, at);
          expect(Math.abs(got - want), `${prop} group ${group} t=${at}: ${got} vs ${want}`).toBeLessThanOrEqual(1e-9);
          compared++;
        }
      }
    }
    expect(compared).toBe(16000);
  });
});

// ---------------------------------------------------------------------------
// transformMatrix / transformDestPoint (KT-B-15〜21)
// ---------------------------------------------------------------------------

describe("transformMatrix と transformDestPoint (KT-B-15〜21)", () => {
  const M = (a: number, b: number, c: number, d: number, tx: number, ty: number): Affine => ({ a, b, c, d, tx, ty });

  it("KT-B-15 恒等", () => {
    expectClose(matrixOf(I, 1280, 720), M(1, 0, 0, 1, 0, 0), 0, "identity");
    for (const [px, py] of [[0.5, 0.5], [0.5, 719.5], [1279.5, 0.5], [640.5, 360.5]] as const) {
      expect(destOf(I, 1280, 720, px, py), `(${px},${py})`).toStrictEqual({ x: px, y: py });
    }
    for (let px = 0.5; px < 1280; px += 16) {
      for (let py = 0.5; py < 720; py += 16) {
        expect(destOf(I, 1280, 720, px, py), `(${px},${py})`).toStrictEqual({ x: px, y: py });
      }
    }
  });

  it("KT-B-16 平行移動の向きと単位", () => {
    expectClose(matrixOf(st({ x: 0.25 }), 1280, 720), M(1, 0, 0, 1, 320, 0), 0, "x 0.25");
    expectClose(matrixOf(st({ y: 0.25 }), 1280, 720), M(1, 0, 0, 1, 0, 180), 0, "y 0.25 は下が正");
    expectClose(matrixOf(st({ x: -1 }), 1280, 720), M(1, 0, 0, 1, -1280, 0), 0, "x -1");
    expectClose(matrixOf(st({ x: 1, y: 1 }), 1080, 1920), M(1, 0, 0, 1, 1080, 1920), 0, "portrait");
  });

  it("KT-B-17 スケールは中心基準", () => {
    const two = matrixOf(st({ scale: 2 }), 1280, 720);
    const half = matrixOf(st({ scale: 0.5 }), 1280, 720);
    expectClose(two, M(2, 0, 0, 2, -640, -360), 0, "scale 2");
    expectClose(half, M(0.5, 0, 0, 0.5, 320, 180), 0, "scale 0.5");
    expectClose(apply(two, 640, 360), { x: 640, y: 360 }, 0, "scale 2 の中心");
    expectClose(apply(half, 640, 360), { x: 640, y: 360 }, 0, "scale 0.5 の中心");
  });

  it("KT-B-18 回転は時計回り、90° の倍数は厳密", () => {
    const rows: [number, Affine][] = [
      [90, M(0, 1, -1, 0, 1000, -280)],
      [-270, M(0, 1, -1, 0, 1000, -280)],
      [-90, M(0, -1, 1, 0, 280, 1000)],
      [270, M(0, -1, 1, 0, 280, 1000)],
      [180, M(-1, 0, 0, -1, 1280, 720)],
      [-180, M(-1, 0, 0, -1, 1280, 720)],
      [360, M(1, 0, 0, 1, 0, 0)],
      [-360, M(1, 0, 0, 1, 0, 0)],
    ];
    for (const [rotation, want] of rows) expectClose(matrixOf(st({ rotation }), 1280, 720), want, 0, `rotation ${rotation}`);
    expectClose(apply(matrixOf(st({ rotation: 90 }), 1280, 720), 0, 0), { x: 1000, y: -280 }, 0, "(0,0) → (1000,-280)");
  });

  it("KT-B-19 合成順は scale → rotation → translation", () => {
    expectClose(matrixOf(st({ x: 0.25, y: -0.5, scale: 0.5 }), 1280, 720), M(0.5, 0, 0, 0.5, 640, -180), 0, "no rotation");
    const state = st({ x: 0.25, y: -0.5, scale: 0.5, rotation: 90 });
    expectClose(matrixOf(state, 1280, 720), M(0, 0.5, -0.5, 0, 1140, -320), 0, "rotation 90");
    expectClose(destOf(state, 1280, 720, 970, 20), { x: 680, y: 340 }, 0, "destPoint");
    expectClose(matrixOf(st({ x: 1, y: 1, scale: 3, rotation: -90 }), 1080, 1920), M(0, -3, 3, 0, -1260, 4500), 0, "portrait");
  });

  it("KT-B-20 退化: scale が 0 以下・NaN", () => {
    expectClose(matrixOf(st({ x: 0.5, y: 0.25, scale: 0, rotation: 45 }), 1280, 720), M(0, 0, 0, 0, 1280, 540), 0, "scale 0");
    for (const scale of [0, -1, Number.NaN]) {
      expect(destOf(st({ scale }), 1280, 720, 640.5, 360.5), `scale ${scale}`).toBeNull();
    }
  });

  it("KT-B-21 一般角と往復", () => {
    expectClose(
      matrixOf(st({ rotation: 30 }), 1280, 720),
      M(0.8660254037844387, 0.49999999999999994, -0.49999999999999994, 0.8660254037844387, 265.7437415779592, -271.7691453623979),
      1e-9,
      "rotation 30",
    );
    const random = prng(0x2021);
    const between = (low: number, high: number) => low + random() * (high - low);
    for (let i = 0; i < 500; i++) {
      const state = {
        x: between(-1, 1), y: between(-1, 1), scale: between(0.01, 3), rotation: between(-360, 360),
      };
      const m = matrixOf(state, 1280, 720);
      const points = [{ x: 0.5, y: 0.5 }, { x: 1279.5, y: 719.5 }, { x: 640.5, y: 360.5 }, { x: between(0, 1280), y: between(0, 720) }];
      for (const p of points) {
        const moved = apply(m, p.x, p.y);
        const back = destOf(state, 1280, 720, moved.x, moved.y);
        expectClose(back, p, 1e-6, `state #${i} (${p.x},${p.y})`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// buildRenderPlan と transform キーフレーム (KT-B-22〜31, 43)
// ---------------------------------------------------------------------------

describe("buildRenderPlan と transform キーフレーム (KT-B-22〜31)", () => {
  it("KT-B-22 代表フィクスチャのプラン", () => {
    loadTransform();
    const plan = build(canon(SLIDE()));
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["key.transform"]);
    expect(plan.output.durationSec).toBe(3);
    expect(JSON.stringify(segmentsOf(plan)[0])).toBe(
      '{"clipId":"c1","uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"fit":"contain","keyframes":[{"prop":"x","t":1,"v":-1,"ease":"ease-out"},{"prop":"x","t":1.5,"v":0,"ease":"ease-out"}]}',
    );
    expect(Object.keys(plan)).toStrictEqual(["version", "requires", "output", "videoLayers", "audioLayers", "texts"]);
  });

  it("KT-B-23 全プロパティ", () => {
    loadTransform();
    const plan = build(canon(ALL()));
    expect(plan.requires).toStrictEqual(["key.opacity", "key.transform"]);
    expect(segmentsOf(plan)[0].keyframes).toStrictEqual([...KA, ...KALL]);
  });

  it("KT-B-24 transform は version / requires / keyframes 以外を変えない", () => {
    loadTransform();
    const keyed = build(canon(SLIDE()));
    expect(keyed.version).toBe(2);
    expect(keyed.requires).toStrictEqual(["key.transform"]);
    expect(segmentsOf(keyed)[0].keyframes).toStrictEqual(KX);
    delete keyed.requires;
    delete segmentsOf(keyed)[0].keyframes;
    keyed.version = 1;
    expect(JSON.stringify(keyed)).toBe(JSON.stringify(build(canonPlain())));
  });

  it("KT-B-25 omit", () => {
    loadTransform();
    const plain = JSON.stringify(build(canonPlain()));

    const noTransform = build(canon(ALL()), { omit: ["key.transform"] });
    expect(segmentsOf(noTransform)[0].keyframes).toStrictEqual(KA);
    expect(noTransform.requires).toStrictEqual(["key.opacity"]);

    const noOpacity = build(canon(ALL()), { omit: ["key.opacity"] });
    expect(segmentsOf(noOpacity)[0].keyframes).toStrictEqual(KALL);
    expect(noOpacity.requires).toStrictEqual(["key.transform"]);

    expect(JSON.stringify(build(canon(ALL()), { omit: ["key.opacity", "key.transform"] })), "両方 omit").toBe(plain);
    expect(JSON.stringify(build(canon(ALL()), { omit: "v2" })), "v2").toBe(plain);

    const unknown = build(canon(ALL()), { omit: ["key.scale"] });
    expect(segmentsOf(unknown)[0].keyframes, "未知名は無視").toStrictEqual([...KA, ...KALL]);
  });

  it("KT-B-26 6 機能の並びと segment のキー順", () => {
    loadTransform();
    const plan = build(
      canon(
        ALL(),
        { crop: { top: 10, right: 0, bottom: 0, left: 0 }, isFlippedH: true, freezeFrameAt: 0.5 },
        { colorAdjustments: { ...ZERO_ADJ, saturation: -100 } },
      ),
    );
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "time.freeze"]);
    expect(Object.keys(segmentsOf(plan)[0]).slice(-5)).toStrictEqual(["fit", "geom", "keyframes", "look", "freeze"]);
  });

  it("KT-B-27 恒等だけなら何も出さない", () => {
    loadTransform();
    const plan = build(
      canon([
        kf(0, 0, "linear", "x"), kf(1, 100, "linear", "scale"), kf(0, 0, "linear", "rotation"), kf(0, 100, "linear", "opacity"),
      ]),
    );
    expect(plan.version).toBe(1);
    expect(hasOwn(plan, "requires")).toBe(false);
    expect(JSON.stringify(plan)).toBe(JSON.stringify(build(canonPlain())));
  });

  it("KT-B-28 キーフレームは持ち主の segment にだけ付き、覆われたクリップは何も要求しない", () => {
    loadTransform();
    const a = build(
      base({ tracks: [vtrack([clip("A", { trimEnd: 1 }), clip("B", { timelineOffset: 1, trimEnd: 2, keyframes: SLIDE() })])] }),
    );
    expect(hasOwn(segmentOf(a, "A"), "keyframes"), "(a) A").toBe(false);
    expect(segmentOf(a, "B").keyframes, "(a) B").toStrictEqual(KX);

    const b = build(
      base({ tracks: [vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 1, trimEnd: 3, keyframes: SLIDE() })])] }),
    );
    expect(segmentOf(b, "B").start, "(b) 前提: B は頭を削られる").toBe(2);
    expect(segmentOf(b, "B").keyframes, "(b)").toStrictEqual(KX);

    const cases: [string, Obj][] = [
      [
        "(c) 完全に覆われたクリップ",
        base({ tracks: [vtrack([clip("A", { trimEnd: 5 }), clip("B", { timelineOffset: 1, trimEnd: 2, keyframes: SLIDE() })])] }),
      ],
      [
        "(c) 非表示の video トラック",
        base({
          tracks: [vtrack([clip("hidden", { keyframes: SLIDE() })], { id: "v0", isHidden: true }), vtrack([clip("c1")])],
        }),
      ],
      ["(c) tracks が空のルートからの旧フォールバック", base({ tracks: [], keyframes: SLIDE() })],
    ];
    for (const [label, raw] of cases) {
      const plan = build(raw);
      expect(plan.version, label).toBe(1);
      expect(hasOwn(plan, "requires"), label).toBe(false);
      expect(segmentsOf(plan).length, label).toBeGreaterThan(0);
      for (const segment of segmentsOf(plan)) expect(hasOwn(segment, "keyframes"), label).toBe(false);
    }
  });

  it("KT-B-29 offset の正規化に従う", () => {
    loadTransform();
    for (const timelineOffset of [-3, Number.NaN, null]) {
      const plan = build(base({ tracks: [vtrack([clip("c1", { timelineOffset, keyframes: SLIDE() })])] }));
      const segment = segmentsOf(plan)[0];
      expect(segment.start, String(timelineOffset)).toBe(0);
      expect(segment.keyframes?.map((k: TransformKey) => k.t), String(timelineOffset)).toStrictEqual([0, 0.5]);
    }
  });

  it("KT-B-30 JSON 往復・純粋・決定的", () => {
    loadTransform();
    const plan = build(base({ tracks: [vtrack([clip("c1", { keyframes: MIXED_INVALID() })])] }));
    const keyframes = segmentsOf(plan)[0].keyframes;
    // MIXED_INVALID は有効な opacity キー(0 秒, 50%)も含む。§5.2 の `[...opacity, ...transform]` の順に両方が出る
    // (SPEC §9.1 の KT-B-30 は transform 側だけを書いていたが、それでは §5.2 と矛盾するのでここで補正した)
    expect(keyframes).toStrictEqual([
      { prop: "opacity", t: 0, v: 0.5, ease: "linear" },
      { prop: "x", t: 0.5, v: 0.4, ease: "linear" },
    ]);
    expect(plan.requires).toStrictEqual(["key.opacity", "key.transform"]);
    expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
    expect(JSON.stringify(keyframes)).not.toContain("null");

    const input = deepFreeze(canon(SLIDE()));
    const before = JSON.stringify(input);
    const first = build(input);
    const second = build(input);
    expect(segmentsOf(first)[0].keyframes).toStrictEqual(KX);
    expect(second).toStrictEqual(first);
    expect(second).not.toBe(first);
    expect(segmentsOf(second)[0].keyframes).not.toBe(segmentsOf(first)[0].keyframes);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("KT-B-31 time.freeze と共存する", () => {
    loadTransform();
    const plan = build(
      canon([...SLIDE(), kf(0, 0, "linear", "rotation"), kf(2, 360, "linear", "rotation")], { freezeFrameAt: 0.5 }),
    );
    const segment = segmentsOf(plan)[0];
    expect(segment.freeze).toStrictEqual({ at: 1.5 });
    expect(segment.keyframes).toStrictEqual([
      ...KX,
      { prop: "rotation", t: 1, v: 0, ease: "linear" },
      { prop: "rotation", t: 3, v: 360, ease: "linear" },
    ]);
    expect(plan.requires).toStrictEqual(["key.transform", "time.freeze"]);
    expect(Object.keys(segment).slice(-3)).toStrictEqual(["fit", "keyframes", "freeze"]);
  });

  it("KT-B-43 既存 5 機能は変わらない(PIN)", () => {
    const opacityOnly = build(canon(FADE()));
    expect(opacityOnly.requires).toStrictEqual(["key.opacity"]);
    expect(JSON.stringify(segmentsOf(opacityOnly)[0])).toBe(
      '{"clipId":"c1","uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"fit":"contain","keyframes":[{"prop":"opacity","t":1,"v":0,"ease":"ease-out"},{"prop":"opacity","t":2,"v":1,"ease":"ease-out"}]}',
    );

    const legacy = build(
      canon(
        FADE(),
        { crop: { top: 10, right: 0, bottom: 0, left: 0 }, isFlippedH: true, freezeFrameAt: 0.5 },
        { colorAdjustments: { ...ZERO_ADJ, saturation: -100 } },
      ),
    );
    expect(legacy.requires).toStrictEqual(["geom.crop", "geom.flip", "key.opacity", "look.lut33", "time.freeze"]);
    const text = JSON.stringify(legacy);
    expect(text).not.toContain('"key.transform"');
    expect(text).not.toContain('"prop":"x"');
  });
});

// ---------------------------------------------------------------------------
// 共有ベクタ (KT-B-42) と UI 値域 (KT-B-44)
// ---------------------------------------------------------------------------

interface VectorFile {
  capabilities: string[];
  supportedFeatures: string[];
  plans: { valid: { id: string; plan: string; opacity: (OpacityKey[] | null)[]; transform: (TransformKey[] | null)[] }[] };
  samples: {
    exact: { id: string; keys: TransformKey[]; t: number; state: TransformState }[];
    approx: { id: string; keys: TransformKey[]; t: number; state: TransformState }[];
  };
  matrices: {
    exact: { id: string; state: TransformState; outWidth: number; outHeight: number; matrix: Affine }[];
    approx: { id: string; state: TransformState; outWidth: number; outHeight: number; matrix: Affine }[];
  };
  points: {
    id: string; state: TransformState; outWidth: number; outHeight: number; x: number; y: number;
    dest: { x: number; y: number } | null;
  }[];
  composite: { id: string }[];
}

describe("共有ベクタ (KT-B-42)", () => {
  it("KT-B-42 共有ベクタと参照実装が一致", () => {
    const path = join(process.cwd(), "modules/native-export/test-vectors/transform-v2.json");
    expect(existsSync(path), "transform-v2.json がありません。`node scripts/gen-transform-vectors.mjs` で生成してください").toBe(true);
    const vectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
    const { transformAt, transformMatrix, transformDestPoint } = loadTransform();

    expect(vectors.capabilities).toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"]);
    expect(vectors.supportedFeatures).toStrictEqual(["geom.crop", "geom.flip"]);

    expect(vectors.samples.exact.length).toBeGreaterThanOrEqual(200);
    expect(vectors.samples.approx.length).toBeGreaterThanOrEqual(200);
    for (const sample of vectors.samples.exact) {
      expectClose(transformAt(sample.keys, sample.t), sample.state, 0, sample.id);
    }
    for (const sample of vectors.samples.approx) {
      expectClose(transformAt(sample.keys, sample.t), sample.state, 1e-12, sample.id);
    }

    expect(vectors.matrices.exact.length).toBeGreaterThanOrEqual(40);
    expect(vectors.matrices.approx.length).toBeGreaterThanOrEqual(40);
    for (const entry of vectors.matrices.exact) {
      expectClose(transformMatrix(entry.state, entry.outWidth, entry.outHeight), entry.matrix, 0, entry.id);
    }
    for (const entry of vectors.matrices.approx) {
      expectClose(transformMatrix(entry.state, entry.outWidth, entry.outHeight), entry.matrix, 1e-9, entry.id);
    }

    expect(vectors.points.length).toBeGreaterThanOrEqual(40);
    expect(vectors.points.filter((p) => p.dest === null).length).toBeGreaterThanOrEqual(2);
    for (const p of vectors.points) {
      const got = transformDestPoint(p.state, p.outWidth, p.outHeight, p.x, p.y);
      if (p.dest === null) expect(got, p.id).toBeNull();
      else expectClose(got, p.dest, 1e-9, p.id);
    }
    expect(vectors.composite.length).toBeGreaterThanOrEqual(20);

    expect(vectors.plans.valid.map((p) => p.id)).toContain("canonical");
    for (const entry of vectors.plans.valid) {
      const segments = segmentsOf(JSON.parse(entry.plan));
      expect(entry.opacity.length, entry.id).toBe(segments.length);
      expect(entry.transform.length, entry.id).toBe(segments.length);
      const pick = (test: (k: SegmentKey) => boolean) =>
        segments.map((s) => {
          const keys = ((s.keyframes ?? []) as SegmentKey[]).filter(test);
          return keys.length ? keys : null;
        });
      expect(pick((k) => k.prop === "opacity"), `${entry.id} opacity`).toStrictEqual(entry.opacity);
      expect(pick((k) => k.prop !== "opacity"), `${entry.id} transform`).toStrictEqual(entry.transform);
    }
    const canonical = vectors.plans.valid.find((p) => p.id === "canonical")!;
    expect(canonical.transform).toStrictEqual([KX]);
    // 代表プランの keyframes は builder の実出力とも一致する
    expect(segmentsOf(build(canon(SLIDE())))[0].keyframes).toStrictEqual(canonical.transform[0]);
  });

  it("KT-B-44 UI 値域のピン", () => {
    expect(KEYFRAME_PROPERTY_LABELS.x).toMatchObject({ min: -100, max: 100, defaultValue: 0, unit: "%" });
    expect(KEYFRAME_PROPERTY_LABELS.y).toMatchObject({ min: -100, max: 100, defaultValue: 0, unit: "%" });
    expect(KEYFRAME_PROPERTY_LABELS.scale).toMatchObject({ min: 0, max: 300, defaultValue: 100, unit: "%" });
    expect(KEYFRAME_PROPERTY_LABELS.rotation).toMatchObject({ min: -360, max: 360, defaultValue: 0, unit: "°" });
  });
});
