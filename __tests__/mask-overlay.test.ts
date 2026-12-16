import { describe, expect, it } from "vitest";

import type { ClipMask } from "../lib/editor-context";
import {
  MASK_PRESETS,
  MAX_CLIP_MASKS,
  canAddClipMask,
  canPatchClipMask,
  computeMaskOverlayRects,
  countActiveClipMasks,
  createMaskFromPreset,
  sanitizeMaskValue,
} from "../lib/mask-overlay";
import { MAX_SEGMENT_MASKS, normalizeMasks } from "../lib/render-plan/mask";

const mask = (overrides: Partial<ClipMask> = {}): ClipMask => ({
  id: "m1",
  shape: "rectangle",
  inverted: false,
  feather: 10,
  x: 25,
  y: 25,
  width: 50,
  height: 50,
  ...overrides,
});

const many = (count: number, overrides: Partial<ClipMask> = {}) =>
  Array.from({ length: count }, (_, i) => mask({ id: `m${i}`, ...overrides }));

describe("computeMaskOverlayRects", () => {
  it("矩形マスクをフレーム内のピクセル矩形にする", () => {
    expect(computeMaskOverlayRects([mask()], 400, 200)).toStrictEqual([{
      id: "m1", index: 0, shape: "rectangle", inverted: false,
      left: 100, top: 50, width: 200, height: 100, borderRadius: 0,
      featherInsetX: 20, featherInsetY: 10,
    }]);
  });

  it("楕円の borderRadius は短辺の半分", () => {
    const [rect] = computeMaskOverlayRects([mask({ shape: "ellipse" })], 400, 200);
    expect(rect).toMatchObject({ shape: "ellipse", width: 200, height: 100, borderRadius: 50 });
  });

  it("feather の帯は内向きに幅 × feather%、0 なら帯なし、50 で中心まで届く", () => {
    const at = (feather: number) => computeMaskOverlayRects([mask({ feather })], 400, 200)[0]!;
    expect(at(0)).toMatchObject({ featherInsetX: 0, featherInsetY: 0 });
    expect(at(25)).toMatchObject({ featherInsetX: 50, featherInsetY: 25 });
    expect(at(50)).toMatchObject({ featherInsetX: 100, featherInsetY: 50 });
  });

  it("inverted を引き継ぐ", () => {
    expect(computeMaskOverlayRects([mask({ inverted: true })], 100, 100)[0]!.inverted).toBe(true);
  });

  it("custom は描かず、index はパネル上の番号のまま残る", () => {
    const rects = computeMaskOverlayRects([mask({ id: "c", shape: "custom" }), mask({ id: "r" })], 100, 100);
    expect(rects).toHaveLength(1);
    expect(rects[0]).toMatchObject({ id: "r", index: 1 });
  });

  it("範囲外の値は 0..100(feather は 0..50)に丸める", () => {
    const [rect] = computeMaskOverlayRects([mask({ x: -20, y: 130, width: 250, height: -5, feather: 90 })], 200, 100);
    expect(rect).toMatchObject({ left: 0, top: 100, width: 200, height: 0, featherInsetX: 100, featherInsetY: 0 });
  });

  it("NaN / Infinity を含むマスクは書き出しと同じく除外する", () => {
    for (const field of ["x", "y", "width", "height", "feather"] as const) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const rects = computeMaskOverlayRects([mask({ [field]: value }), mask({ id: "ok" })], 100, 100);
        expect(rects.map((rect) => rect.id), `${field}=${value}`).toStrictEqual(["ok"]);
      }
    }
  });

  it("フレーム寸法が 0 以下や非有限なら空", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computeMaskOverlayRects([mask()], bad, 100), `width=${bad}`).toStrictEqual([]);
      expect(computeMaskOverlayRects([mask()], 100, bad), `height=${bad}`).toStrictEqual([]);
    }
  });

  it("マスクが無ければ空", () => {
    expect(computeMaskOverlayRects(undefined, 100, 100)).toStrictEqual([]);
    expect(computeMaskOverlayRects([], 100, 100)).toStrictEqual([]);
  });
});

describe("mask の上限", () => {
  it("上限は書き出しビルダーと同じ 8", () => {
    expect(MAX_CLIP_MASKS).toBe(MAX_SEGMENT_MASKS);
    expect(MAX_CLIP_MASKS).toBe(8);
  });

  it("7 個までは追加でき、8 個以上は追加できない", () => {
    expect(canAddClipMask(undefined)).toBe(true);
    expect(canAddClipMask(many(7))).toBe(true);
    expect(canAddClipMask(many(8))).toBe(false);
    expect(canAddClipMask(many(9))).toBe(false);
  });

  it("custom は数えず、非有限値を持つ矩形・楕円は数える", () => {
    const custom = mask({ id: "c", shape: "custom" });
    expect(countActiveClipMasks([...many(7), custom])).toBe(7);
    expect(canAddClipMask([...many(7), custom])).toBe(true);
    const withNaN = [...many(7), custom, mask({ id: "n", x: Number.NaN })];
    expect(countActiveClipMasks(withNaN)).toBe(8);
    expect(canAddClipMask(withNaN)).toBe(false);
  });

  it("有効 8 個 + NaN 矩形 1 個では、プリセットや微調整で NaN 側を有効化できない", () => {
    const masks = [...many(8), mask({ id: "n", x: Number.NaN })];
    const { x, y, width, height } = MASK_PRESETS[0];
    expect(canPatchClipMask(masks, "n", { x, y, width, height })).toBe(false);
    expect(canPatchClipMask(masks, "n", { x: 2 })).toBe(false);
    expect(canPatchClipMask(masks, "m0", { x, y, width, height })).toBe(true);
    expect(canPatchClipMask(masks, "n", { inverted: true })).toBe(true);
  });

  it("有効 7 個 + NaN 矩形 1 個なら、NaN 側にプリセットを適用できる", () => {
    const masks = [...many(7), mask({ id: "n", x: Number.NaN })];
    expect(canPatchClipMask(masks, "n", { x: 0 })).toBe(true);
  });
});

describe("sanitizeMaskValue", () => {
  it("有限値は 0..max に丸め、非有限値は 0 にする", () => {
    expect(sanitizeMaskValue(30, 50)).toBe(30);
    expect(sanitizeMaskValue(-1, 100)).toBe(0);
    expect(sanitizeMaskValue(90, 50)).toBe(50);
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(sanitizeMaskValue(value, 100), `${value}`).toBe(0);
    }
  });
});

describe("MASK_PRESETS", () => {
  it("中央・全面・上下左右の半分を持ち、すべてフレーム内に収まる", () => {
    expect(MASK_PRESETS.map((preset) => preset.id)).toStrictEqual(["center", "full", "top", "bottom", "left", "right"]);
    for (const preset of MASK_PRESETS) {
      expect(preset.x + preset.width, preset.id).toBeLessThanOrEqual(100);
      expect(preset.y + preset.height, preset.id).toBeLessThanOrEqual(100);
    }
  });

  it("createMaskFromPreset は書き出しがそのまま受け付けるマスクを作る", () => {
    for (const preset of MASK_PRESETS) {
      const made = createMaskFromPreset("ellipse", preset.id, "id1");
      expect(made).toStrictEqual({
        id: "id1", shape: "ellipse", inverted: false, feather: preset.feather,
        x: preset.x, y: preset.y, width: preset.width, height: preset.height,
      });
      expect(normalizeMasks([made])).toHaveLength(1);
    }
  });

  it("中央プリセットは従来の追加ボタンの初期値と同じ", () => {
    expect(createMaskFromPreset("rectangle", "center", "m1")).toStrictEqual(mask());
  });
});
