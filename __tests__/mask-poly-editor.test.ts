/**
 * fx.mask.poly のエディタ用純関数と UI 配線の R3 受け入れテスト(凍結対象): MP-U-01〜11。
 * 正本は R3 / S6 の SPEC `fx.mask.poly` §7・§9.2(`lib/mask-overlay.ts`)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import * as overlayModule from "../lib/mask-overlay";
import * as maskModule from "../lib/render-plan/mask";

// ---------------------------------------------------------------------------
// SPEC §7.1・§7.2 の型(型の witness)
// ---------------------------------------------------------------------------

interface Point { x: number; y: number }
type PresetId = "triangle" | "diamond" | "hexagon" | "star";
interface Mask {
  id: string;
  shape: "rectangle" | "ellipse" | "custom";
  inverted: boolean;
  feather: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  keyframes?: unknown[];
  points?: Point[];
}
interface Polygon { id: string; index: number; inverted: boolean; points: Point[]; featherPoints: Point[] | null }
interface EditorModule {
  MASK_POLY_PRESETS: readonly { id: PresetId; label: string; points: readonly Point[] }[];
  createPolyMaskFromPreset(presetId: PresetId, id: string): Mask;
  isPolyClipMask(mask: Mask): boolean;
  clipMaskPointTotal(masks: readonly Mask[] | undefined): number;
  canAddPolyMask(masks: readonly Mask[] | undefined, presetId: PresetId): boolean;
  canApplyPolyPreset(masks: readonly Mask[], id: string, presetId: PresetId): boolean;
  applyPolyPreset(mask: Mask, presetId: PresetId): Mask;
  canAddMaskPoint(masks: readonly Mask[], id: string): boolean;
  addMaskPoint(mask: Mask, afterIndex: number): Mask;
  removeMaskPoint(mask: Mask, index: number): Mask;
  moveMaskPoint(mask: Mask, index: number, patch: { x?: number; y?: number }): Mask;
  computeMaskOverlayPolygons(masks: readonly Mask[] | undefined, frameWidth: number, frameHeight: number): Polygon[];
  countActiveClipMasks(masks: readonly Mask[] | undefined): number;
  canAddClipMask(masks: readonly Mask[] | undefined): boolean;
  computeMaskOverlayRects(masks: readonly Mask[] | undefined, frameWidth: number, frameHeight: number, timeSec?: number): { id: string }[];
  maskGeometryAt(mask: Mask, timeSec: number): unknown;
  toggleMaskKeyframe(mask: Mask, timeSec: number, newId: string): Mask;
}

const NEW_FUNCTIONS = [
  "createPolyMaskFromPreset", "isPolyClipMask", "clipMaskPointTotal", "canAddPolyMask", "canApplyPolyPreset", "applyPolyPreset",
  "canAddMaskPoint", "addMaskPoint", "removeMaskPoint", "moveMaskPoint", "computeMaskOverlayPolygons",
] as const;

function load(): EditorModule {
  const mod = overlayModule as unknown as Partial<EditorModule>;
  expect(Array.isArray(mod.MASK_POLY_PRESETS), "mask-overlay.ts は MASK_POLY_PRESETS を export すること").toBe(true);
  for (const name of NEW_FUNCTIONS) expect(typeof mod[name], `mask-overlay.ts は関数 ${name} を export すること`).toBe("function");
  return mod as EditorModule;
}

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

const pts = (...pairs: [number, number][]): Point[] => pairs.map(([x, y]) => ({ x, y }));
const PRESETS: { id: PresetId; label: string; points: Point[] }[] = [
  { id: "triangle", label: "三角形", points: pts([50, 10], [90, 85], [10, 85]) },
  { id: "diamond", label: "ひし形", points: pts([50, 10], [90, 50], [50, 90], [10, 50]) },
  { id: "hexagon", label: "六角形", points: pts([50, 10], [84.64, 30], [84.64, 70], [50, 90], [15.36, 70], [15.36, 30]) },
  {
    id: "star", label: "星型",
    points: pts([50, 10], [59.4, 37.06], [88.04, 37.64], [65.22, 54.94], [73.51, 82.36], [50, 66], [26.49, 82.36], [34.78, 54.94],
      [11.96, 37.64], [40.6, 37.06]),
  },
];

const rect = (o: Partial<Mask> = {}): Mask => ({
  id: "r1", shape: "rectangle", inverted: false, feather: 10, x: 25, y: 25, width: 50, height: 50, ...o,
});
const poly = (points: Point[], o: Partial<Mask> = {}): Mask => ({
  id: "p1", shape: "custom", inverted: false, feather: 0, x: 0, y: 0, width: 100, height: 100, points, ...o,
});
const triangle = (o: Partial<Mask> = {}): Mask => poly(pts([50, 10], [90, 85], [10, 85]), o);
/** 旧バージョンの custom(points なし) */
const legacy = (o: Partial<Mask> = {}): Mask => rect({ id: "old", shape: "custom", ...o });
const ring = (n: number, o: Partial<Mask> = {}): Mask =>
  poly(Array.from({ length: n }, (_, i) => {
    const a = (2 * Math.PI * i) / n;
    return { x: Math.round((50 + 40 * Math.cos(a)) * 100) / 100, y: Math.round((50 + 40 * Math.sin(a)) * 100) / 100 };
  }), o);

function deepFreeze<V>(value: V): V {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));

function expectPoints(got: Point[] | null, want: [number, number][], label: string): void {
  expect(got, label).not.toBeNull();
  expect(got!.length, `${label}: 点数`).toBe(want.length);
  want.forEach(([x, y], i) => {
    expect(Math.abs(got![i]!.x - x), `${label} [${i}].x: ${got![i]!.x} != ${x}`).toBeLessThanOrEqual(1e-9);
    expect(Math.abs(got![i]!.y - y), `${label} [${i}].y: ${got![i]!.y} != ${y}`).toBeLessThanOrEqual(1e-9);
  });
}

// ---------------------------------------------------------------------------

describe("エディタのカスタムマスク (MP-U-01〜11)", () => {
  it("MP-U-01 MASK_POLY_PRESETS は 4 件で id・label・点列が §7.2 と一致し、全点が 0..100。createPolyMaskFromPreset の結果を normalizeMasks がそのまま通す", () => {
    const { MASK_POLY_PRESETS, createPolyMaskFromPreset } = load();
    expect(MASK_POLY_PRESETS).toHaveLength(4);
    expect(plain(MASK_POLY_PRESETS)).toStrictEqual(PRESETS);
    for (const preset of MASK_POLY_PRESETS) {
      for (const p of preset.points) {
        expect(p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100, `${preset.id} (${p.x}, ${p.y})`).toBe(true);
      }
    }
    const normalize = maskModule.normalizeMasks as unknown as (raw: unknown) => unknown;
    for (const preset of PRESETS) {
      const mask = createPolyMaskFromPreset(preset.id, `new_${preset.id}`);
      expect(mask).toStrictEqual({
        id: `new_${preset.id}`, shape: "custom", inverted: false, feather: 0, x: 0, y: 0, width: 100, height: 100, points: preset.points,
      });
      expect(normalize([mask]), preset.id).toStrictEqual([
        { shape: "custom", feather: 0, inverted: false, points: preset.points.map((p) => [p.x, p.y]) },
      ]);
      // 点列はコピー
      mask.points![0]!.x = 1;
      expect(plain(MASK_POLY_PRESETS), "プリセットは不変").toStrictEqual(PRESETS);
    }
    const a = createPolyMaskFromPreset("triangle", "a");
    const b = createPolyMaskFromPreset("triangle", "b");
    expect(a.points).not.toBe(b.points);
    expect(a.points![0]).not.toBe(b.points![0]);
  });

  it("MP-U-02 points 配列を持つ custom は countActiveClipMasks に数え、持たない custom は数えない。8 個で canAddClipMask は false", () => {
    const { countActiveClipMasks, canAddClipMask, isPolyClipMask } = load();
    expect(isPolyClipMask(triangle())).toBe(true);
    expect(isPolyClipMask(legacy())).toBe(false);
    expect(isPolyClipMask(rect())).toBe(false);
    expect(isPolyClipMask(rect({ points: pts([1, 1], [9, 1], [5, 9]) })), "shape が custom でないものは poly でない").toBe(false);
    expect(countActiveClipMasks([triangle()])).toBe(1);
    expect(countActiveClipMasks([legacy()])).toBe(0);
    expect(countActiveClipMasks([rect(), triangle(), legacy(), rect({ shape: "ellipse" })])).toBe(3);
    expect(countActiveClipMasks(undefined)).toBe(0);
    const seven = [...Array.from({ length: 4 }, (_, i) => rect({ id: `r${i}` })), ...Array.from({ length: 3 }, (_, i) => triangle({ id: `p${i}` }))];
    expect(canAddClipMask(seven)).toBe(true);
    expect(canAddClipMask([...seven, legacy()])).toBe(true);
    expect(canAddClipMask([...seven, triangle({ id: "p8" })])).toBe(false);
  });

  it("MP-U-03 canAddPolyMask と canApplyPolyPreset は合計 32 点を超える操作で false", () => {
    const { canAddPolyMask, canApplyPolyPreset, clipMaskPointTotal } = load();
    const at29 = [ring(16, { id: "a" }), ring(13, { id: "b" })];
    expect(clipMaskPointTotal(at29)).toBe(29);
    expect(clipMaskPointTotal(undefined)).toBe(0);
    expect(clipMaskPointTotal([rect(), legacy()])).toBe(0);
    expect(clipMaskPointTotal([triangle(), poly(pts([1, 1], [9, 9]), { id: "two" })]), "書き出しが読み飛ばす custom は数えない").toBe(3);
    expect(canAddPolyMask(undefined, "star")).toBe(true);
    expect(canAddPolyMask(at29, "triangle"), "29 + 3 = 32").toBe(true);
    expect(canAddPolyMask(at29, "diamond"), "29 + 4 = 33").toBe(false);
    expect(canAddPolyMask([ring(16, { id: "a" }), ring(14, { id: "b" })], "triangle"), "30 + 3 = 33").toBe(false);
    // 件数の上限も効く
    expect(canAddPolyMask(Array.from({ length: 8 }, (_, i) => rect({ id: `r${i}` })), "triangle")).toBe(false);

    const list = [ring(16, { id: "a" }), ring(13, { id: "b" }), triangle({ id: "c" })];
    expect(canApplyPolyPreset(list, "c", "triangle"), "32 - 3 + 3 = 32").toBe(true);
    expect(canApplyPolyPreset(list, "c", "diamond"), "32 - 3 + 4 = 33").toBe(false);
    expect(canApplyPolyPreset(list, "a", "star"), "32 - 16 + 10 = 26").toBe(true);
    expect(canApplyPolyPreset([rect({ id: "x" })], "x", "triangle"), "poly でない").toBe(false);
    expect(canApplyPolyPreset(list, "missing", "triangle")).toBe(false);
  });

  it("MP-U-04 addMaskPoint は中点を直後に挿入し、末尾は先頭との中点。16 点・範囲外・非 poly は同じ参照", () => {
    const { addMaskPoint, canAddMaskPoint } = load();
    const source = triangle();
    const first = addMaskPoint(source, 0);
    expect(first.points).toStrictEqual(pts([50, 10], [70, 47.5], [90, 85], [10, 85]));
    expect(first).toMatchObject({ id: "p1", shape: "custom", inverted: false, feather: 0 });
    expect(addMaskPoint(source, 2).points).toStrictEqual(pts([50, 10], [90, 85], [10, 85], [30, 47.5]));
    for (const index of [-1, 3, 1.5, Number.NaN]) expect(addMaskPoint(source, index), `index ${index}`).toBe(source);
    const full = ring(16);
    expect(addMaskPoint(full, 0)).toBe(full);
    expect(addMaskPoint(ring(15), 0).points).toHaveLength(16);
    for (const other of [rect(), legacy()]) expect(addMaskPoint(other, 0)).toBe(other);

    expect(canAddMaskPoint([source], "p1")).toBe(true);
    expect(canAddMaskPoint([full], "p1"), "16 点").toBe(false);
    expect(canAddMaskPoint([ring(16, { id: "a" }), ring(13, { id: "b" }), triangle({ id: "c" })], "c"), "合計 32").toBe(false);
    expect(canAddMaskPoint([ring(16, { id: "a" }), ring(12, { id: "b" }), triangle({ id: "c" })], "c"), "合計 31").toBe(true);
    expect(canAddMaskPoint([rect()], "r1")).toBe(false);
    expect(canAddMaskPoint([source], "missing")).toBe(false);
  });

  it("MP-U-05 removeMaskPoint は 3 点以下・範囲外・非 poly で同じ参照", () => {
    const { removeMaskPoint } = load();
    const three = triangle();
    expect(removeMaskPoint(three, 0)).toBe(three);
    const two = poly(pts([1, 1], [9, 9]));
    expect(removeMaskPoint(two, 0)).toBe(two);
    const four = poly(pts([50, 10], [90, 50], [50, 90], [10, 50]));
    expect(removeMaskPoint(four, 1).points).toStrictEqual(pts([50, 10], [50, 90], [10, 50]));
    expect(removeMaskPoint(four, 3).points).toStrictEqual(pts([50, 10], [90, 50], [50, 90]));
    for (const index of [-1, 4, 0.5, Number.NaN]) expect(removeMaskPoint(four, index), `index ${index}`).toBe(four);
    for (const other of [rect(), legacy()]) expect(removeMaskPoint(other, 0)).toBe(other);
  });

  it("MP-U-06 moveMaskPoint は 0..100 にクランプし、非有限値・範囲外・変更なしは同じ参照", () => {
    const { moveMaskPoint } = load();
    const source = triangle();
    expect(moveMaskPoint(source, 0, { x: 30 }).points).toStrictEqual(pts([30, 10], [90, 85], [10, 85]));
    expect(moveMaskPoint(source, 1, { y: 20 }).points).toStrictEqual(pts([50, 10], [90, 20], [10, 85]));
    expect(moveMaskPoint(source, 2, { x: -5, y: 150 }).points).toStrictEqual(pts([50, 10], [90, 85], [0, 100]));
    expect(moveMaskPoint(source, 0, { x: Number.NaN, y: 20 }).points![0], "有限値だけ反映").toStrictEqual({ x: 50, y: 20 });
    for (const patch of [{}, { x: Number.NaN }, { y: Number.POSITIVE_INFINITY }, { x: 50 }, { x: 50, y: 10 }]) {
      expect(moveMaskPoint(source, 0, patch), JSON.stringify(patch)).toBe(source);
    }
    expect(moveMaskPoint(poly(pts([0, 0], [100, 0], [50, 100]), { id: "edge" }), 0, { x: -10 }).points![0]).toStrictEqual({ x: 0, y: 0 });
    const clamped = poly(pts([0, 0], [100, 0], [50, 100]));
    expect(moveMaskPoint(clamped, 0, { x: -10 }), "クランプ後に変化が無ければ同じ参照").toBe(clamped);
    for (const index of [-1, 3, 0.5, Number.NaN]) expect(moveMaskPoint(source, index, { x: 1 }), `index ${index}`).toBe(source);
    for (const other of [rect(), legacy()]) expect(moveMaskPoint(other, 0, { x: 1 })).toBe(other);
  });

  it("MP-U-07 applyPolyPreset は points だけを置き換え、id・feather・inverted を保つ", () => {
    const { applyPolyPreset } = load();
    const source = triangle({ id: "keep", feather: 12, inverted: true });
    const got = applyPolyPreset(source, "hexagon");
    expect(got).toStrictEqual({ ...source, points: PRESETS[2]!.points });
    expect(got.points).not.toBe(applyPolyPreset(source, "hexagon").points);
    expect(source.points).toStrictEqual(pts([50, 10], [90, 85], [10, 85]));
  });

  it("MP-U-08 computeMaskOverlayPolygons は px に変換し index を保つ。featherPoints は bbox 中心まわりの 1 − feather/50 倍で、feather 0 と 50 は null", () => {
    const { computeMaskOverlayPolygons } = load();
    const quad = pts([10, 20], [50, 20], [50, 60], [10, 60]);
    const list = [
      rect(),
      poly(quad, { id: "quarter", feather: 25, inverted: true }),
      legacy(),
      poly(quad, { id: "sharp", feather: 0 }),
      poly(pts([1, 1], [9, 9]), { id: "two" }),
      poly(quad, { id: "max", feather: 50 }),
      poly(quad, { id: "nan", feather: Number.NaN }),
    ];
    const got = computeMaskOverlayPolygons(list, 400, 200);
    expect(got.map((p) => [p.id, p.index, p.inverted])).toStrictEqual([["quarter", 1, true], ["sharp", 3, false], ["max", 5, false]]);
    expectPoints(got[0]!.points, [[40, 40], [200, 40], [200, 120], [40, 120]], "quarter points");
    // bbox 中心 (120, 80)、k = 0.5
    expectPoints(got[0]!.featherPoints, [[80, 60], [160, 60], [160, 100], [80, 100]], "quarter feather");
    expect(got[1]!.featherPoints).toBeNull();
    expect(got[2]!.featherPoints).toBeNull();
    // bbox の中心は頂点の平均ではない
    const skew = computeMaskOverlayPolygons([poly(pts([0, 0], [100, 0], [0, 100]), { feather: 25 })], 100, 100);
    expectPoints(skew[0]!.featherPoints, [[25, 25], [75, 25], [25, 75]], "bbox 中心");
    for (const [w, h] of [[0, 200], [400, 0], [-1, 200], [400, -1], [Number.NaN, 200], [400, Number.POSITIVE_INFINITY]]) {
      expect(computeMaskOverlayPolygons(list, w!, h!), `${w}x${h}`).toStrictEqual([]);
    }
    expect(computeMaskOverlayPolygons(undefined, 400, 200)).toStrictEqual([]);
  });

  it("MP-U-09 computeMaskOverlayRects は custom を返さず、maskGeometryAt は points つき custom でも null、toggleMaskKeyframe は同じ参照", () => {
    const { computeMaskOverlayRects, maskGeometryAt, toggleMaskKeyframe } = load();
    expect(computeMaskOverlayRects([triangle(), rect(), legacy()], 400, 200).map((r) => r.id)).toStrictEqual(["r1"]);
    expect(maskGeometryAt(triangle(), 0)).toBeNull();
    expect(maskGeometryAt(triangle({ rotation: 30 }), 5)).toBeNull();
    const source = triangle();
    expect(toggleMaskKeyframe(source, 1, "new")).toBe(source);
  });

  it("MP-U-10 全関数が入力を書き換えない", () => {
    const m = load();
    const source = deepFreeze(triangle({ feather: 25 }));
    const four = deepFreeze(ring(4, { id: "four" }));
    const list = deepFreeze([rect(), source, four, legacy()]);
    const before = plain([source, four, list]);
    m.isPolyClipMask(source);
    m.clipMaskPointTotal(list);
    m.canAddPolyMask(list, "star");
    m.canApplyPolyPreset(list, "p1", "star");
    m.applyPolyPreset(source, "diamond");
    m.canAddMaskPoint(list, "p1");
    m.addMaskPoint(source, 0);
    m.addMaskPoint(source, 2);
    m.removeMaskPoint(four, 1);
    m.moveMaskPoint(source, 0, { x: 1, y: 2 });
    m.computeMaskOverlayPolygons(list, 100, 100);
    m.countActiveClipMasks(list);
    m.computeMaskOverlayRects(list, 100, 100);
    m.maskGeometryAt(source, 0);
    m.toggleMaskKeyframe(source, 0, "k");
    expect(plain([source, four, list])).toStrictEqual(before);
  });

  it("MP-U-11 mask-fx-panels.tsx に「カスタムマスクを追加」と 4 つのプリセット名があり、editor-preview.tsx が Polygon と computeMaskOverlayPolygons を使う", () => {
    const panel = readFileSync(join(process.cwd(), "components/editor/mask-fx-panels.tsx"), "utf8");
    expect(panel).toContain("カスタムマスクを追加");
    for (const { label } of PRESETS) expect(panel, label).toContain(label);
    const preview = readFileSync(join(process.cwd(), "components/editor/editor-preview.tsx"), "utf8");
    expect(preview).toMatch(/\bPolygon\b/);
    expect(preview).toContain("computeMaskOverlayPolygons");
    expect(preview).toContain("react-native-svg");
  });
});
