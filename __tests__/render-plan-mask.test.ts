/// <reference types="vite/client" />
/**
 * fx.mask(クリップマスクのネイティブ MP4 書き出し)R3 受け入れテスト(凍結対象): normalizeMasks と builder の wire 出力。
 * 正本は SPEC `.omc/plans/render-plan-v2-mask-spec.md` §3・§5・§9.1・§10.2(MK-J-01〜22)・§11。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/mask.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ mask-v2.json は scripts/gen-mask-vectors.mjs が生成する(SPEC から独立に転記したもの)。
 * builder 系の一部(MK-J-01・16・19・20 など)は BASE でも通る PIN を含む。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §9.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface Wire {
  shape: "rectangle" | "ellipse";
  x: number;
  y: number;
  width: number;
  height: number;
  feather: number;
  inverted: boolean;
}

interface MaskModule {
  MASK_FEATURE: "fx.mask";
  MAX_SEGMENT_MASKS: number;
  MASK_SHAPES: readonly string[];
  normalizeMasks(raw: unknown): Wire[] | undefined;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/mask.ts";
const maskModules = import.meta.glob<Partial<MaskModule>>("../lib/render-plan/mask.ts", { eager: true });

function loadMask(): MaskModule {
  const mod = maskModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/mask.ts がありません").toBeDefined();
  expect(mod?.MASK_FEATURE, "mask.ts は定数 MASK_FEATURE を export すること").toBe("fx.mask");
  expect(mod?.MAX_SEGMENT_MASKS).toBe(8);
  expect(typeof mod?.normalizeMasks, "mask.ts は関数 normalizeMasks を export すること").toBe("function");
  return mod as MaskModule;
}

// ---------------------------------------------------------------------------
// 共有ベクタ
// ---------------------------------------------------------------------------

interface NormalizeRow { id: string; input: unknown; expected: Wire[] | null }
interface BuiltRow { id: string; project: Obj; settings: ExportSettings; options?: BuildOpts; json: string }

function loadVectors(): { normalize: NormalizeRow[]; built: BuiltRow[] } {
  const path = join(process.cwd(), "modules/native-export/test-vectors/mask-v2.json");
  expect(existsSync(path), "共有ベクタ mask-v2.json がありません").toBe(true);
  return JSON.parse(readFileSync(path, "utf8"));
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
type BuildOpts = {
  omit?: readonly string[] | "v2";
  derived?: (request: { uri: string; inUs: number; outUs: number }) => string | undefined;
  duck?: { speech: { start: number; end: number }[] };
};

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const E16 = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "fx.mask", "geom.crop", "geom.flip", "key.opacity", "key.transform",
  "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const WIRE_KEYS = ["shape", "x", "y", "width", "height", "feather", "inverted"];
const CHROMA_ON: Obj = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
const LIN = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
const CROP = { top: 10, right: 10, bottom: 10, left: 10 };
const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const TONE = "file:///tone.mp4";
const URI_B = "file:///b.mp4";
const URI_C = "file:///c.mp4";
const DERIVED = "file:///cache/export_1.mp4";

/** UI の既定マスク(編集モデル。id 付き) */
const mask = (o: Obj = {}, id = "mask_1"): Obj => ({
  id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o,
});
const wireOf = (o: Partial<Wire> = {}): Wire => ({ shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o });
const DEFAULT_WIRE = wireOf();
const many = (count: number): Obj[] => Array.from({ length: count }, (_, i) => mask({ x: i }, `m${i}`));

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});
const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: TONE, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (type: string, id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, ...o,
});
const vtrack = (id: string, clips: Obj[], o: Obj = {}): Obj => track("video", id, clips, o);
const stack = (...tracks: Obj[]): Obj => base({ tracks });
/** 単一トラック・単一クリップ */
const solo = (o: Obj = {}): Obj => stack(vtrack("v1", [clip("c1", o)]));
/** 2 本: v1(tone.mp4)の上に v2(b.mp4) */
const pip = (over: Obj = {}, under: Obj = {}): Obj =>
  stack(vtrack("v1", [clip("c1", under)]), vtrack("v2", [clip("c2", { sourceUri: URI_B, ...over })]));
const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});
const warm = (id: string, a: number, b: number): Obj => ({
  id, label: id, startTime: a, endTime: b, isVisible: true,
  filter: { id: "warm", name: "warm", intensity: 40 }, colorAdjustments: ZERO10,
});

const build = (raw: Obj, options?: BuildOpts): any => buildRenderPlan(raw as unknown as RawProject, S, options as never);
const json = (raw: Obj, options?: BuildOpts): string => JSON.stringify(build(raw, options));
const segsOf = (plan: any, layer = 0): any[] => plan.videoLayers[layer].segments;
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));
/** プロジェクト内の全クリップから masks を取り除いた複製 */
function withoutMasks(raw: Obj): Obj {
  const copy = plain(raw) as { tracks?: { clips?: Obj[] }[] };
  for (const t of copy.tracks ?? []) for (const c of t.clips ?? []) delete c.masks;
  return copy as unknown as Obj;
}
function expectNoMasks(plan: any, label = ""): void {
  const text = JSON.stringify(plan);
  expect(text, `${label} "masks" キー`).not.toContain('"masks"');
  expect(text, `${label} fx.mask`).not.toContain("fx.mask");
}
function thrown(run: () => unknown): any {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw but build returned a plan");
}
function deepFreeze<V>(value: V): V {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
/** run 間・piece 間で masks の配列も要素オブジェクトも共有しない */
function expectUnshared(segments: { masks: Wire[] }[]): void {
  expect(new Set(segments.map((s) => s.masks)).size, "配列が共有されている").toBe(segments.length);
  const elements = segments.flatMap((s) => s.masks);
  expect(new Set(elements).size, "要素オブジェクトが共有されている").toBe(elements.length);
}

// ---------------------------------------------------------------------------

describe("builder: 省略と既定値 (MK-J-01・02)", () => {
  it("MK-J-01 masks が undefined / [] / 非配列 / 全要素不正 / custom だけのとき、masks を消したプランと一致し version も変わらない", () => {
    const reference = json(solo());
    const variants: [string, unknown][] = [
      ["undefined", undefined], ["empty", []], ["number", 3], ["string", "x"], ["object", {}], ["null", null], ["true", true],
      ["all invalid", [null, 3, mask({ shape: "circle" }), mask({ x: "1" }), mask({ height: null })]],
      ["custom only", [mask({ shape: "custom" })]],
    ];
    for (const [label, masks] of variants) {
      const plan = build(solo({ masks }));
      expect(JSON.stringify(plan), label).toBe(reference);
      expectNoMasks(plan, label);
      expect(plan.version, label).toBe(1);
    }
  });

  it("MK-J-02 UI の既定マスクは id を落とした 7 項目で出て、requires が [fx.mask]・version 2", () => {
    const plan = build(solo({ masks: [mask()] }));
    expect(segsOf(plan)).toHaveLength(1);
    expect(segsOf(plan)[0].masks).toStrictEqual([DEFAULT_WIRE]);
    expect(plan.requires).toStrictEqual(["fx.mask"]);
    expect(plan.version).toBe(2);
  });
});

describe("normalizeMasks (MK-J-03〜06)", () => {
  it("MK-J-03 normalize[] の全件で normalizeMasks(input) が expected と一致し、index からも再 export される", () => {
    const rows = loadVectors().normalize;
    const { normalizeMasks, MASK_SHAPES } = loadMask();
    expect(rows.length).toBeGreaterThanOrEqual(40);
    for (const row of rows) {
      const got = normalizeMasks(row.input);
      if (row.expected === null) expect(got, row.id).toBeUndefined();
      else expect(got, row.id).toStrictEqual(row.expected);
    }
    expect([...MASK_SHAPES]).toStrictEqual(["rectangle", "ellipse"]);
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    expect(index.normalizeMasks).toBe(normalizeMasks);
    expect(index.MASK_FEATURE).toBe("fx.mask");
    expect(index.MAX_SEGMENT_MASKS).toBe(8);
    expect(index.MASK_SHAPES).toBe(MASK_SHAPES);
    expect(typeof index.maskCoverage).toBe("function");
    expect(typeof index.masksAlpha).toBe("function");
  });

  it("MK-J-04 JSON で表せない入力: NaN / ±Infinity / undefined は読み飛ばし、-0 は 0、疎配列の穴は読み飛ばし、inverted は true だけが true", () => {
    const { normalizeMasks } = loadMask();
    const good = mask({ shape: "ellipse" }, "good");
    for (const field of ["x", "y", "width", "height", "feather"]) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined]) {
        const label = `${field}=${String(value)}`;
        expect(normalizeMasks([mask({ [field]: value }), good]), label).toStrictEqual([wireOf({ shape: "ellipse" })]);
        expect(normalizeMasks([mask({ [field]: value })]), label).toBeUndefined();
      }
    }
    const zero = normalizeMasks([mask({ x: -0, y: -0, width: -0, height: -0, feather: -0 })])!;
    expect(zero).toHaveLength(1);
    for (const field of ["x", "y", "width", "height", "feather"] as const) expect(Object.is(zero[0]![field], 0), `${field} は +0`).toBe(true);
    const sparse = new Array(3) as unknown[];
    sparse[1] = good;
    expect(normalizeMasks(sparse)).toStrictEqual([wireOf({ shape: "ellipse" })]);
    for (const inverted of [1, "true", undefined, null]) {
      expect(normalizeMasks([mask({ inverted })])![0]!.inverted, String(inverted)).toBe(false);
    }
    expect(normalizeMasks([mask({ inverted: true })])![0]!.inverted).toBe(true);
  });

  it("MK-J-05 クランプ: 範囲外は端に寄せ、範囲内の小数はそのまま", () => {
    const { normalizeMasks } = loadMask();
    const one = (o: Obj) => normalizeMasks([mask(o)])![0]!;
    expect(one({ x: 120 }).x).toBe(100);
    expect(one({ y: -5 }).y).toBe(0);
    expect(one({ width: 100.5 }).width).toBe(100);
    expect(one({ height: 101 }).height).toBe(100);
    expect(one({ feather: 60 }).feather).toBe(50);
    expect(one({ feather: -1 }).feather).toBe(0);
    expect(one({ x: 12.5 }).x).toBe(12.5);
    expect(one({ feather: 7.5 }).feather).toBe(7.5);
  });

  it("MK-J-06 不正な要素と custom を読み飛ばしても順序と値が保たれ、キーは 7 つ・この順", () => {
    const { normalizeMasks } = loadMask();
    const got = normalizeMasks([
      mask({ shape: "custom" }, "c"),
      { inverted: true, feather: 0, height: 4, width: 3, y: 2, x: 1, shape: "ellipse", id: "a", extra: 1 },
      null,
      mask({ x: "9" }, "bad"),
      mask({ x: 7 }, "b"),
    ])!;
    expect(got).toStrictEqual([wireOf({ shape: "ellipse", x: 1, y: 2, width: 3, height: 4, feather: 0, inverted: true }), wireOf({ x: 7 })]);
    for (const element of got) expect(Object.keys(element)).toStrictEqual(WIRE_KEYS);
  });
});

describe("builder: 上限 MASK_LIMIT (MK-J-07・08)", () => {
  it("MK-J-07 8 個は出る。9 個は MASK_LIMIT。要素 9 個でも有効 8 個なら投げない。omit fx.mask と v2 では投げない", () => {
    expect(segsOf(build(solo({ masks: many(8) })))[0].masks).toHaveLength(8);
    const error = thrown(() => build(solo({ masks: many(9) })));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("MASK_LIMIT");
    const eightValid = [...many(8), mask({ shape: "custom" }, "custom")];
    expect(segsOf(build(solo({ masks: eightValid })))[0].masks).toHaveLength(8);
    for (const omit of [["fx.mask"], "v2"] as const) {
      const plan = build(solo({ masks: many(9) }), { omit });
      expectNoMasks(plan, `omit ${String(omit)}`);
    }
  });

  it("MK-J-08 有効 9 個のクリップがセグメントを出さないときは投げず、requires に fx.mask が無い", () => {
    const nine = many(9);
    const cases: [string, Obj][] = [
      ["先行クリップに覆われる", stack(
        vtrack("v1", [clip("c1")]),
        vtrack("v2", [clip("d1", { sourceUri: URI_B }), clip("d2", { sourceUri: URI_C, duration: 2, trimEnd: 2, timelineOffset: 1, masks: nine })]),
      )],
      ["hidden トラック", stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: URI_B, masks: nine })], { isHidden: true }))],
      ["レイヤー 0 の終端以降", pip({ masks: nine, timelineOffset: 4 })],
    ];
    loadMask();
    for (const [label, project] of cases) {
      const plan = build(project);
      expectNoMasks(plan, label);
      expect(plan.requires ?? [], label).not.toContain("fx.mask");
    }
  });
});

describe("builder: キー順・requires・omit (MK-J-09〜13)", () => {
  it("MK-J-09 masks は geom の直後(keyframes の前)、geom が無ければ transitionIn / blend / chroma / fit の最後の直後", () => {
    const keysAfterSpeed = (segment: object) => {
      const keys = Object.keys(segment);
      return keys.slice(keys.indexOf("fit"));
    };
    const m = [mask()];
    const opacity = [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")];
    expect(keysAfterSpeed(segsOf(build(solo({ masks: m })))[0])).toStrictEqual(["fit", "masks"]);
    expect(keysAfterSpeed(segsOf(build(solo({ masks: m, chromaKey: CHROMA_ON })))[0])).toStrictEqual(["fit", "chroma", "masks"]);
    expect(keysAfterSpeed(segsOf(build(pip({ masks: m, blendMode: "multiply" })), 1)[0])).toStrictEqual(["fit", "blend", "masks"]);
    const faded = stack(vtrack("v1", [
      clip("c1"), clip("c2", { sourceUri: URI_B, timelineOffset: 4, transition: { type: "fade", duration: 0.5 }, masks: m }),
    ]));
    expect(keysAfterSpeed(segsOf(build(faded))[1])).toStrictEqual(["fit", "transitionIn", "masks"]);
    expect(keysAfterSpeed(segsOf(build(solo({ masks: m, keyframes: opacity })))[0])).toStrictEqual(["fit", "masks", "keyframes"]);
    const full = build(stack(vtrack("v1", [clip("c1", { masks: m, crop: CROP, keyframes: opacity, freezeFrameAt: 1 })])));
    expect(keysAfterSpeed(segsOf(full)[0])).toStrictEqual(["fit", "geom", "masks", "keyframes", "freeze"]);
    const looked = build({ ...solo({ masks: m, crop: CROP, keyframes: opacity }), adjustmentLayers: [warm("w", 0, 4)] });
    expect(keysAfterSpeed(segsOf(looked)[0])).toStrictEqual(["fit", "geom", "masks", "keyframes", "look"]);
  });

  it("MK-J-09 built[] の全件で JSON.stringify(plan) がベクタの文字列と一致する", () => {
    const rows = loadVectors().built;
    expect(rows.length).toBeGreaterThanOrEqual(14);
    for (const row of rows) {
      expect(JSON.stringify(buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never)), row.id).toBe(row.json);
    }
  });

  it("MK-J-10 全 feature を使うプロジェクトで requires が 16 名の昇順", () => {
    const row = loadVectors().built.find((b) => b.id === "with_all_features");
    expect(row, "ベクタに with_all_features がある").toBeDefined();
    const plan = buildRenderPlan(plain(row!.project) as unknown as RawProject, row!.settings, row!.options as never) as any;
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(E16);
    expect(plan.requires).toHaveLength(16);
  });

  it("MK-J-11 omit fx.mask と v2 は masks を消したプロジェクトとバイト同一。omit geom.crop では残り、未知名は無視", () => {
    const project = pip({ masks: [mask()], chromaKey: CHROMA_ON, blendMode: "screen", crop: CROP }, { masks: [mask({ shape: "ellipse" })] });
    const full = build(project);
    expect(segsOf(full, 0)[0].masks).toStrictEqual([wireOf({ shape: "ellipse" })]);
    expect(segsOf(full, 1)[0].masks).toStrictEqual([DEFAULT_WIRE]);
    const omitted = build(project, { omit: ["fx.mask"] });
    expectNoMasks(omitted, "omit fx.mask");
    expect(JSON.stringify(omitted)).toBe(json(withoutMasks(project), { omit: ["fx.mask"] }));
    expect(JSON.stringify(omitted)).toBe(json(withoutMasks(project)));
    const v1 = build(project, { omit: "v2" });
    expectNoMasks(v1, "v2");
    expect(JSON.stringify(v1)).toBe(json(withoutMasks(project), { omit: "v2" }));
    const noCrop = build(project, { omit: ["geom.crop"] });
    expect(segsOf(noCrop, 1)[0].masks).toStrictEqual([DEFAULT_WIRE]);
    expect(noCrop.requires).toContain("fx.mask");
    expect(json(project, { omit: ["fx.unknown"] })).toBe(JSON.stringify(full));
  });

  it("MK-J-12 omit layer.multi ではレイヤー 0 の masks が残り、上位トラックの masks は出ない", () => {
    const project = pip({ masks: [mask({ shape: "ellipse" })] }, { masks: [mask()] });
    const plan = build(project, { omit: ["layer.multi"] });
    expect(plan.videoLayers).toHaveLength(1);
    expect(segsOf(plan)[0].masks).toStrictEqual([DEFAULT_WIRE]);
    expect(plan.requires).toStrictEqual(["fx.mask"]);
    expect(JSON.stringify(plan)).not.toContain('"ellipse"');
  });

  it("MK-J-13 上位トラックの masks はレイヤー 1 に出て requires が [fx.mask, layer.multi]。両レイヤーは自分のクリップの値を持つ", () => {
    const upperOnly = build(pip({ masks: [mask()] }));
    expect(segsOf(upperOnly, 1)[0].masks).toStrictEqual([DEFAULT_WIRE]);
    expect(hasOwn(segsOf(upperOnly, 0)[0], "masks")).toBe(false);
    expect(upperOnly.requires).toStrictEqual(["fx.mask", "layer.multi"]);
    const both = build(pip({ masks: [mask({ x: 2 })] }, { masks: [mask({ x: 1 })] }));
    expect(segsOf(both, 0)[0].masks).toStrictEqual([wireOf({ x: 1 })]);
    expect(segsOf(both, 1)[0].masks).toStrictEqual([wireOf({ x: 2 })]);
    expect(both.requires).toStrictEqual(["fx.mask", "layer.multi"]);
  });
});

describe("builder: ramp・freeze・reverse・調整レイヤー (MK-J-14〜18)", () => {
  it("MK-J-14 speedRamp の全 piece が同値の masks を持ち、piece 間で共有しない", () => {
    const segments = segsOf(build(solo({ speedRamp: LIN, masks: [mask(), mask({ shape: "ellipse" }, "m2")] })));
    expect(segments.length).toBeGreaterThanOrEqual(2);
    for (const s of segments) expect(s.masks).toStrictEqual([DEFAULT_WIRE, wireOf({ shape: "ellipse" })]);
    expectUnshared(segments);
  });

  it("MK-J-15 freeze 付きセグメントと ramp の still() セグメントが masks を持つ", () => {
    const frozen = segsOf(build(solo({ freezeFrameAt: 1, masks: [mask()] })));
    expect(frozen).toHaveLength(1);
    expect(frozen[0].freeze).toStrictEqual({ at: 1 });
    expect(frozen[0].masks).toStrictEqual([DEFAULT_WIRE]);
    const ramped = segsOf(build(solo({ speedRamp: LIN, freezeFrameAt: 1.5, masks: [mask()] })));
    const still = ramped.at(-1);
    expect(still.speed, "最後は静止形(still)").toBe(1);
    expect(hasOwn(still, "freeze")).toBe(true);
    for (const s of ramped) expect(s.masks, `[${s.start}, ${s.end})`).toStrictEqual([DEFAULT_WIRE]);
    expectUnshared(ramped);
  });

  it("MK-J-16 reverse が解決されたセグメント(派生 URI)が masks を持つ。未解決時の DERIVED_MISSING は BASE と同じ", () => {
    const project = solo({ isReversed: true, masks: [mask()] });
    const plan = build(project, { derived: () => DERIVED });
    expect(segsOf(plan)[0].uri).toBe(DERIVED);
    expect(segsOf(plan)[0].masks).toStrictEqual([DEFAULT_WIRE]);
    for (const options of [undefined, { derived: () => undefined }] as (BuildOpts | undefined)[]) {
      const withMask = thrown(() => build(project, options));
      const without = thrown(() => build(solo({ isReversed: true }), options));
      expect(withMask.code).toBe("DERIVED_MISSING");
      expect(without.code).toBe("DERIVED_MISSING");
      expect(withMask.message).toBe(without.message);
    }
  });

  it("MK-J-17 調整レイヤーの境界で分かれた全 run が masks を持ち、共有せず、キー順が保たれる", () => {
    const project = { ...solo({ crop: CROP, masks: [mask()] }), adjustmentLayers: [warm("w", 1, 3)] };
    const segments = segsOf(build(project));
    expect(segments).toHaveLength(3);
    for (const s of segments) {
      expect(s.masks).toStrictEqual([DEFAULT_WIRE]);
      const keys = Object.keys(s);
      expect(keys.indexOf("masks")).toBe(keys.indexOf("geom") + 1);
    }
    expect(hasOwn(segments[1], "look")).toBe(true);
    expect(Object.keys(segments[1]).indexOf("masks")).toBeLessThan(Object.keys(segments[1]).indexOf("look"));
    expectUnshared(segments);
  });

  it("MK-J-18 同じトラックの片方のクリップだけが masks を持つと、そのセグメントだけキーがある", () => {
    const project = stack(vtrack("v1", [clip("c1", { masks: [mask()] }), clip("c2", { sourceUri: URI_B, timelineOffset: 4 })]));
    const segments = segsOf(build(project));
    expect(segments.map((s) => s.clipId)).toStrictEqual(["c1", "c2"]);
    expect(segments[0].masks).toStrictEqual([DEFAULT_WIRE]);
    expect(hasOwn(segments[1], "masks")).toBe(false);
  });
});

describe("builder: hidden・音声・併用・不変性 (MK-J-19〜22)", () => {
  it("MK-J-19 hidden トラックの masks は出力に現れない。tracks の無いレガシープロジェクトは masks を出さない", () => {
    const hidden = stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: URI_B, masks: [mask()] })], { isHidden: true }));
    expect(json(hidden)).toBe(json(stack(vtrack("v1", [clip("c1")]))));
    expectNoMasks(build(hidden), "hidden");
    expectNoMasks(build(base({ tracks: [] })), "レガシー");
    const noTracks = base();
    delete noTracks.tracks;
    expectNoMasks(build(noTracks), "tracks 無し");
  });

  it("MK-J-20 どの audio セグメントにも masks が無い", () => {
    const project = stack(
      vtrack("v1", [clip("c1", { masks: [mask()] })]),
      vtrack("v2", [clip("c2", { sourceUri: URI_B, masks: [mask()], audioFadeIn: 1 })], { volume: 0.5 }),
      track("audio", "a1", [clip("a1c", { sourceUri: "file:///voice.m4a", masks: [mask()] })]),
      track("bgm", "b1", [clip("b1c", { sourceUri: "file:///bed.m4a", masks: [mask()] })]),
    );
    const plan = build(project);
    expect(plan.requires).toContain("fx.mask");
    expect(plan.audioLayers.length).toBeGreaterThanOrEqual(4);
    for (const layer of plan.audioLayers) for (const s of layer.segments) expect(hasOwn(s, "masks"), layer.id).toBe(false);
    expect(JSON.stringify(plan.audioLayers)).not.toContain("masks");
  });

  it("MK-J-21 chromaKey・blendMode・masks・crop を併せ持つ上位クリップの requires とキー順", () => {
    const plan = build(pip({ chromaKey: CHROMA_ON, blendMode: "multiply", masks: [mask()], crop: CROP }));
    expect(plan.requires).toStrictEqual(["fx.blend", "fx.chroma", "fx.mask", "geom.crop", "layer.multi"]);
    const interesting = ["fit", "chroma", "blend", "geom", "masks"];
    expect(Object.keys(segsOf(plan, 1)[0]).filter((k) => interesting.includes(k))).toStrictEqual(interesting);
  });

  it("MK-J-22 深く凍結した clip.masks でプランを作れ、入力は変わらない", () => {
    const masks = [mask({ x: 120 }), mask({ shape: "custom" }, "c")];
    const project = deepFreeze(solo({ masks }));
    const before = plain(project);
    const plan = build(project);
    expect(segsOf(plan)[0].masks).toStrictEqual([wireOf({ x: 100 })]);
    expect(project).toStrictEqual(before);
  });
});
