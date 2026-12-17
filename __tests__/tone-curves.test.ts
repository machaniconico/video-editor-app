import { describe, expect, it, vi } from "vitest";
import { resolveAdjustmentAtTime, sanitizeAdjustmentLayers, updateAdjustmentLayer } from "../lib/adjustment-layers";
import type { AsyncStorageLike } from "../lib/custom-presets";
import { loadCustomPresets, saveColorPreset } from "../lib/custom-presets";
import { DEFAULT_COLOR_ADJUSTMENTS } from "../lib/editor-context";
import type { AdjustmentLayer } from "../lib/editor-context";
import { decodeU8RgbBase64ToCubeLut, sampleCubeLut } from "../lib/engine/cube-lut";
import { bakeLut } from "../lib/engine/lut";
import {
  applyToneCurves,
  defaultCurvePoints,
  evaluateToneCurveChannel,
  isIdentityCurve,
  MAX_CURVE_POINTS,
  moveCurvePoint,
  removeCurvePoint,
  sanitizeToneCurves,
  suggestCurvePoint,
  TONE_CURVE_PRESETS,
  upsertCurvePoint,
  type ToneCurvePoint,
} from "../lib/engine/tone-curves";
import { bakeProjectLook } from "../lib/render-plan/look";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const S_CURVE: ToneCurvePoint[] = [{ x: 0, y: 0 }, { x: 0.25, y: 0.18 }, { x: 0.75, y: 0.82 }, { x: 1, y: 1 }];

describe("sanitizeToneCurves", () => {
  it("rejects non-records and curves with nothing to do", () => {
    for (const value of [undefined, null, 1, "x", [], [[{ x: 0, y: 0 }]], {}, { rgb: "x" }, { rgb: [] }, { rgb: [{ x: 0, y: 0 }] }]) {
      expect(sanitizeToneCurves(value)).toBeUndefined();
    }
  });

  it("drops non-finite and malformed points and clamps the rest into [0, 1]", () => {
    const result = sanitizeToneCurves({
      rgb: [
        { x: NaN, y: 0.5 }, { x: 0.5, y: Infinity }, { x: -Infinity, y: 0 }, { x: "0.5", y: 0.5 }, null, 3, { x: 0.5 },
        { x: -2, y: -1 }, { x: 0.5, y: 0.7 }, { x: 9, y: 4 },
      ],
    });
    expect(result?.rgb).toEqual([{ x: 0, y: 0 }, { x: 0.5, y: 0.7 }, { x: 1, y: 1 }]);
  });

  it("sorts points and merges near-equal x, keeping the last one", () => {
    const result = sanitizeToneCurves({
      red: [{ x: 1, y: 1 }, { x: 0.5, y: 0.2 }, { x: 0.50005, y: 0.9 }, { x: 0, y: 0 }],
    });
    expect(result?.red).toEqual([{ x: 0, y: 0 }, { x: 0.50005, y: 0.9 }, { x: 1, y: 1 }]);
  });

  it("caps a channel at 16 points and keeps its last point", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ x: i / 39, y: Math.min(1, (i / 39) ** 2) }));
    const points = sanitizeToneCurves({ blue: many })?.blue ?? [];
    expect(points).toHaveLength(MAX_CURVE_POINTS);
    expect(points[0]).toEqual(many[0]);
    expect(points[points.length - 1]).toEqual(many[39]);
  });

  it("omits identity channels and returns undefined when nothing else remains", () => {
    expect(sanitizeToneCurves({ rgb: defaultCurvePoints() })).toBeUndefined();
    // A point 5e-5 off the diagonal really changes pixels, so the exact identity check keeps it.
    const nearDiagonal = [{ x: 0, y: 0 }, { x: 0.5, y: 0.50005 }, { x: 1, y: 1 }];
    expect(sanitizeToneCurves({ rgb: nearDiagonal })?.rgb).toEqual(nearDiagonal);
    expect(sanitizeToneCurves({ rgb: [{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 }] })).toBeUndefined();
    const mixed = sanitizeToneCurves({ rgb: defaultCurvePoints(), green: S_CURVE });
    expect(Object.keys(mixed ?? {})).toEqual(["green"]);
  });

  it("ignores unknown and inherited keys", () => {
    const inherited = Object.create({ rgb: S_CURVE });
    expect(sanitizeToneCurves(inherited)).toBeUndefined();
    expect(sanitizeToneCurves({ alpha: S_CURVE, __proto__: { red: S_CURVE } })).toBeUndefined();
    const point = Object.create({ x: 0.5, y: 0.9 });
    // Inherited x / y do not count, so only the identity end points remain.
    expect(sanitizeToneCurves({ rgb: [{ x: 0, y: 0 }, point, { x: 1, y: 1 }] })).toBeUndefined();
  });

  it("survives a hostile JSON payload without touching Object.prototype", () => {
    const payload = JSON.parse('{"__proto__":{"rgb":[{"x":0,"y":0.5},{"x":1,"y":1}]},"constructor":{"red":1}}');
    expect(sanitizeToneCurves(payload)).toBeUndefined();
    expect(({} as Record<string, unknown>).rgb).toBeUndefined();
  });

  it("is idempotent", () => {
    const once = sanitizeToneCurves({ rgb: S_CURVE, blue: [{ x: 1, y: 0.8 }, { x: 0, y: 0.1 }] });
    expect(sanitizeToneCurves(once)).toEqual(once);
  });
});

describe("evaluateToneCurveChannel", () => {
  it("returns the end point heights outside the point range and clamps x", () => {
    const points = [{ x: 0.2, y: 0.1 }, { x: 0.8, y: 0.9 }];
    expect(evaluateToneCurveChannel(points, -5)).toBe(0.1);
    expect(evaluateToneCurveChannel(points, 0.2)).toBe(0.1);
    expect(evaluateToneCurveChannel(points, 0.8)).toBe(0.9);
    expect(evaluateToneCurveChannel(points, 7)).toBe(0.9);
    expect(evaluateToneCurveChannel(points, NaN)).toBe(0.1);
    expect(evaluateToneCurveChannel(points, Infinity)).toBe(0.9);
  });

  it("passes through every control point and stays the identity for a straight line", () => {
    for (const point of S_CURVE) expect(evaluateToneCurveChannel(S_CURVE, point.x)).toBeCloseTo(point.y, 12);
    for (let x = 0; x <= 1; x += 0.05) expect(evaluateToneCurveChannel(defaultCurvePoints(), x)).toBeCloseTo(x, 12);
  });

  it("is monotone and never overshoots on steep monotone data (Fritsch-Carlson)", () => {
    const steep = [{ x: 0, y: 0 }, { x: 0.45, y: 0.02 }, { x: 0.5, y: 0.98 }, { x: 1, y: 1 }];
    let previous = -Infinity;
    for (let i = 0; i <= 1000; i++) {
      const y = evaluateToneCurveChannel(steep, i / 1000);
      expect(y).toBeGreaterThanOrEqual(previous - 1e-12);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);
      previous = y;
    }
  });

  it("does not overshoot around a local extremum", () => {
    const peak = [{ x: 0, y: 0.1 }, { x: 0.5, y: 0.9 }, { x: 1, y: 0.2 }];
    for (let i = 0; i <= 1000; i++) {
      const y = evaluateToneCurveChannel(peak, i / 1000);
      expect(y).toBeLessThanOrEqual(0.9 + 1e-12);
      expect(y).toBeGreaterThanOrEqual(0.1 - 1e-12);
    }
  });

  it("keeps flat segments flat", () => {
    const flat = [{ x: 0, y: 0 }, { x: 0.3, y: 0.5 }, { x: 0.7, y: 0.5 }, { x: 1, y: 1 }];
    for (let x = 0.3; x <= 0.7; x += 0.02) expect(evaluateToneCurveChannel(flat, x)).toBeCloseTo(0.5, 12);
  });

  it("never returns NaN for duplicate, very close or unsorted x", () => {
    const rough = [{ x: 0.5, y: 0.2 }, { x: 0.5, y: 0.8 }, { x: 0.50001, y: 0.1 }, { x: 0, y: 0 }, { x: 1, y: 1 }];
    for (let i = 0; i <= 100; i++) {
      const y = evaluateToneCurveChannel(rough, i / 100);
      expect(Number.isFinite(y)).toBe(true);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);
    }
    expect(evaluateToneCurveChannel([], 0.3)).toBe(0.3);
    expect(evaluateToneCurveChannel([{ x: 0.4, y: 0.6 }], 0.9)).toBe(0.6);
  });
});

describe("tone curve regressions (Astra R1 blockers)", () => {
  it("never yields NaN for subnormal / tiny slopes", () => {
    const tiny = [{ x: 0, y: 0 }, { x: 0.5, y: 5e-324 }, { x: 1, y: 1 }];
    for (let i = 0; i <= 100; i++) {
      const y = evaluateToneCurveChannel(tiny, i / 100);
      expect(Number.isNaN(y)).toBe(false);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);
    }
    expect(Number.isFinite(evaluateToneCurveChannel(tiny, 0.75))).toBe(true);
    expect(evaluateToneCurveChannel(tiny, 0.25)).toBeCloseTo(0, 9);
    // Tiny slope at the end of the curve as well.
    const tail = [{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 0.5 + 5e-324 }];
    for (let i = 0; i <= 100; i++) expect(Number.isNaN(evaluateToneCurveChannel(tail, i / 100))).toBe(false);
  });

  it("does not treat a truncated diagonal as identity", () => {
    const truncated = [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }];
    expect(isIdentityCurve(truncated)).toBe(false);
    expect(isIdentityCurve([])).toBe(false);
    expect(isIdentityCurve([{ x: 0, y: 0 }])).toBe(false);
    expect(isIdentityCurve([{ x: 0, y: 0 }, { x: 0.9, y: 0.9 }])).toBe(false);
    expect(isIdentityCurve([{ x: 0.1, y: 0.1 }, { x: 1, y: 1 }])).toBe(false);
    expect(isIdentityCurve(defaultCurvePoints())).toBe(true);
    expect(sanitizeToneCurves({ rgb: truncated })?.rgb).toEqual(truncated);
    expect(evaluateToneCurveChannel(truncated, 0)).toBeCloseTo(0.2, 12);
    const [low, mid, high] = applyToneCurves([0, 0.5, 1], { rgb: truncated });
    expect(low).toBeCloseTo(0.2, 12);
    expect(mid).toBeCloseTo(0.5, 12);
    expect(high).toBeCloseTo(0.8, 12);
  });

  it("keeps the later input point when a slightly smaller x comes later (true last-wins)", () => {
    const result = sanitizeToneCurves({
      rgb: [{ x: 0, y: 0 }, { x: 0.50005, y: 0.9 }, { x: 0.5, y: 0.2 }, { x: 1, y: 1 }],
    });
    expect(result?.rgb).toEqual([{ x: 0, y: 0 }, { x: 0.5, y: 0.2 }, { x: 1, y: 1 }]);
    const curve = [{ x: 0, y: 0 }, { x: 0.50005, y: 0.9 }, { x: 0.5, y: 0.2 }, { x: 1, y: 1 }];
    expect(evaluateToneCurveChannel(curve, 0.5)).toBeCloseTo(0.2, 12);
  });
});

describe("isIdentityCurve exactness (Astra R2 blockers)", () => {
  it("is false when close on-diagonal-ish points bulge the spline (slope between close points)", () => {
    const bulge = [{ x: 0, y: 0 }, { x: 0.5, y: 0.50009 }, { x: 0.50018, y: 0.50009 }, { x: 1, y: 1 }];
    expect(isIdentityCurve(bulge)).toBe(false);
    expect(evaluateToneCurveChannel(bulge, 0.25)).toBeCloseTo(0.31255625, 9);
    const [r, g, b] = applyToneCurves([0.25, 0.25, 0.25], { rgb: bulge });
    expect(r).toBeCloseTo(evaluateToneCurveChannel(bulge, 0.25), 12);
    expect(g).toBeCloseTo(r, 12);
    expect(b).toBeCloseTo(r, 12);
    expect(r).not.toBeCloseTo(0.25, 3);
  });

  it("is false when an end point is inset by less than the merge epsilon (endpoint clamping)", () => {
    const inset = [{ x: 0.00005, y: 0.00005 }, { x: 1, y: 1 }];
    expect(isIdentityCurve(inset)).toBe(false);
    expect(evaluateToneCurveChannel(inset, 0)).toBeCloseTo(0.00005, 12);
    const [low] = applyToneCurves([0, 0, 0], { rgb: inset });
    expect(low).toBeCloseTo(0.00005, 12);
    const insetHigh = [{ x: 0, y: 0 }, { x: 0.99995, y: 0.99995 }];
    expect(isIdentityCurve(insetHigh)).toBe(false);
    expect(applyToneCurves([1, 1, 1], { rgb: insetHigh })[0]).toBeCloseTo(0.99995, 12);
  });

  it("still accepts exact diagonals and rejects unsorted / non-finite input", () => {
    expect(isIdentityCurve(defaultCurvePoints())).toBe(true);
    expect(isIdentityCurve([{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 }])).toBe(true);
    expect(isIdentityCurve([{ x: 0, y: 0 }, { x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }, { x: 0.7, y: 0.7 }, { x: 1, y: 1 }])).toBe(true);
    expect(isIdentityCurve([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0.5, y: 0.5 }])).toBe(false);
    expect(isIdentityCurve([{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 }])).toBe(false);
    expect(isIdentityCurve([{ x: 0, y: 0 }, { x: NaN, y: NaN }, { x: 1, y: 1 }])).toBe(false);
    expect(isIdentityCurve([{ x: 0, y: 0 }, { x: 0.5, y: 0.5 + 1e-6 }, { x: 1, y: 1 }])).toBe(false);
  });
});

describe("applyToneCurves", () => {
  it("leaves pixels alone without curves and clamps its output", () => {
    expect(applyToneCurves([0.2, 0.5, 0.9], {})).toEqual([0.2, 0.5, 0.9]);
    expect(applyToneCurves([2, -1, NaN], {})).toEqual([1, 0, 0]);
  });

  it("applies the master curve first, then red / green / blue", () => {
    const master = [{ x: 0, y: 0.2 }, { x: 1, y: 1 }];
    const red = [{ x: 0, y: 0 }, { x: 0.5, y: 0.25 }, { x: 1, y: 1 }];
    const [r, g, b] = applyToneCurves([0.5, 0.5, 0.5], { rgb: master, red });
    const afterMaster = evaluateToneCurveChannel(master, 0.5);
    expect(r).toBeCloseTo(evaluateToneCurveChannel(red, afterMaster), 12);
    expect(g).toBeCloseTo(afterMaster, 12);
    expect(b).toBeCloseTo(afterMaster, 12);
    // Reversing the order would give a different red, so the composition order is pinned.
    expect(r).not.toBeCloseTo(evaluateToneCurveChannel(master, evaluateToneCurveChannel(red, 0.5)), 3);
  });

  it("treats malformed curves as identity", () => {
    expect(applyToneCurves([0.3, 0.6, 0.9], { rgb: [{ x: NaN, y: 0 }] as ToneCurvePoint[] })).toEqual([0.3, 0.6, 0.9]);
  });
});

describe("point editing helpers", () => {
  it("defaultCurvePoints / isIdentityCurve", () => {
    expect(defaultCurvePoints()).toEqual([{ x: 0, y: 0 }, { x: 1, y: 1 }]);
    expect(isIdentityCurve(defaultCurvePoints())).toBe(true);
    expect(isIdentityCurve(S_CURVE)).toBe(false);
  });

  it("upsertCurvePoint inserts in order, updates a near-x point and respects the cap", () => {
    const base = defaultCurvePoints();
    const added = upsertCurvePoint(base, { x: 0.5, y: 0.7 });
    expect(added).toEqual([{ x: 0, y: 0 }, { x: 0.5, y: 0.7 }, { x: 1, y: 1 }]);
    expect(base).toEqual(defaultCurvePoints());
    const updated = upsertCurvePoint(added, { x: 0.504, y: 0.3 });
    expect(updated).toEqual([{ x: 0, y: 0 }, { x: 0.5, y: 0.3 }, { x: 1, y: 1 }]);
    expect(upsertCurvePoint(added, { x: 0.52, y: 0.4 })).toHaveLength(4);
    expect(upsertCurvePoint(base, { x: NaN, y: 0.5 })).toBe(base);
    expect(upsertCurvePoint(base, { x: 5, y: -5 })).toEqual([{ x: 0, y: 0 }, { x: 1, y: 0 }]);

    let full = defaultCurvePoints();
    for (let i = 1; i < 30; i++) full = upsertCurvePoint(full, { x: i / 30, y: i / 30 });
    expect(full).toHaveLength(MAX_CURVE_POINTS);
    expect(upsertCurvePoint(full, { x: 0.015, y: 0.5 })).toBe(full);
  });

  it("moveCurvePoint pins the end points in x and clamps interior points between neighbours", () => {
    expect(moveCurvePoint(S_CURVE, 0, 0.4, 0.3)[0]).toEqual({ x: 0, y: 0.3 });
    expect(moveCurvePoint(S_CURVE, 3, 0.4, 0.6)[3]).toEqual({ x: 1, y: 0.6 });
    expect(moveCurvePoint(S_CURVE, 1, 0.9, 0.5)[1].x).toBeCloseTo(0.74, 12);
    expect(moveCurvePoint(S_CURVE, 1, -1, 0.5)[1].x).toBeCloseTo(0.01, 12);
    expect(moveCurvePoint(S_CURVE, 2, 0.1, 2)[2].x).toBeCloseTo(0.26, 12);
    expect(moveCurvePoint(S_CURVE, 2, 0.1, 2)[2].y).toBe(1);
    expect(moveCurvePoint(S_CURVE, 2, 0.3, 0.5)[2]).toEqual({ x: 0.3, y: 0.5 });
    expect(moveCurvePoint(S_CURVE, 1, 0.3, -3)[1]).toEqual({ x: 0.3, y: 0 });
    expect(S_CURVE[1]).toEqual({ x: 0.25, y: 0.18 });
  });

  it("moveCurvePoint ignores bad input and handles neighbours closer than two gaps", () => {
    expect(moveCurvePoint(S_CURVE, 9, 0.5, 0.5)).toBe(S_CURVE);
    expect(moveCurvePoint(S_CURVE, 1.5, 0.5, 0.5)).toBe(S_CURVE);
    expect(moveCurvePoint(S_CURVE, 1, NaN, 0.5)).toBe(S_CURVE);
    const tight = [{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 0.51, y: 0.5 }, { x: 1, y: 1 }];
    const moved = moveCurvePoint(tight, 1, 0.9, 0.5);
    expect(moved[1].x).toBeLessThan(moved[2].x);
    expect(moved[1].x).toBeGreaterThan(moved[0].x);
  });

  it("removeCurvePoint never removes an end point", () => {
    expect(removeCurvePoint(S_CURVE, 0)).toBe(S_CURVE);
    expect(removeCurvePoint(S_CURVE, 3)).toBe(S_CURVE);
    expect(removeCurvePoint(S_CURVE, -1)).toBe(S_CURVE);
    expect(removeCurvePoint(S_CURVE, 1)).toEqual([S_CURVE[0], S_CURVE[2], S_CURVE[3]]);
    expect(removeCurvePoint(defaultCurvePoints(), 1)).toEqual(defaultCurvePoints());
  });

  it("suggestCurvePoint lands on the curve in the widest gap", () => {
    expect(suggestCurvePoint(S_CURVE)?.x).toBeCloseTo(0.5, 12);
    const suggestion = suggestCurvePoint(S_CURVE);
    expect(suggestion?.y).toBeCloseTo(evaluateToneCurveChannel(S_CURVE, 0.5), 12);
    expect(suggestCurvePoint([{ x: 0, y: 0 }])).toBeNull();
    const full = Array.from({ length: MAX_CURVE_POINTS }, (_, i) => ({ x: i / 15, y: i / 15 }));
    expect(suggestCurvePoint(full)).toBeNull();
  });

  it("every preset survives sanitizing unchanged", () => {
    for (const preset of TONE_CURVE_PRESETS) {
      expect(sanitizeToneCurves({ rgb: preset.points })?.rgb).toEqual(preset.points);
    }
  });
});

describe("bakeProjectLook integration", () => {
  it("returns null for absent and identity curves", () => {
    expect(bakeProjectLook(null, { toneCurves: { rgb: defaultCurvePoints() } })).toBeNull();
    expect(bakeProjectLook(null, { toneCurves: undefined })).toBeNull();
    expect(bakeProjectLook(null, { toneCurves: { rgb: [{ x: NaN, y: 0 }] } })).toBeNull();
  });

  it("bakes an S-curve into a valid, non-identity 33x33x33 LUT", () => {
    const baked = bakeProjectLook(null, { toneCurves: { rgb: S_CURVE } });
    expect(baked).not.toBeNull();
    expect(baked?.size).toBe(33);
    expect(baked?.format).toBe("u8rgb");
    expect(baked?.lutId).not.toBe(bakeLut([]).lutId);
    const lut = decodeU8RgbBase64ToCubeLut(baked?.data ?? "");
    expect(lut).not.toBeNull();
    if (!lut) return;
    const [dark] = sampleCubeLut(lut, [0.25, 0.25, 0.25]);
    const [bright] = sampleCubeLut(lut, [0.75, 0.75, 0.75]);
    expect(dark).toBeCloseTo(0.18, 1);
    expect(bright).toBeCloseTo(0.82, 1);
    const [r, g, b] = sampleCubeLut(lut, [0, 0.5, 1]);
    expect([r, g, b].every((v) => v >= 0 && v <= 1)).toBe(true);
  });

  it("bakes per-channel curves into a colour shift", () => {
    const baked = bakeProjectLook(null, { toneCurves: { blue: [{ x: 0, y: 0.2 }, { x: 1, y: 1 }] } });
    const lut = baked && decodeU8RgbBase64ToCubeLut(baked.data);
    expect(lut).toBeTruthy();
    if (!lut) return;
    const [r, g, b] = sampleCubeLut(lut, [0, 0, 0]);
    expect(r).toBeCloseTo(0, 2);
    expect(g).toBeCloseTo(0, 2);
    expect(b).toBeCloseTo(0.2, 1);
  });

  it("is deterministic and runs after the other colour controls", () => {
    const a = bakeProjectLook(null, { toneCurves: { rgb: S_CURVE } });
    const b = bakeProjectLook(null, { toneCurves: { rgb: S_CURVE } });
    expect(a?.lutId).toBe(b?.lutId);
    const withContrast = bakeProjectLook(null, { contrast: 30, toneCurves: { rgb: S_CURVE } });
    expect(withContrast?.lutId).not.toBe(a?.lutId);
  });
});

const makeLayer = (id: string, extra: Partial<AdjustmentLayer["colorAdjustments"]> = {}): AdjustmentLayer => ({
  id,
  label: id,
  startTime: 0,
  endTime: 10,
  isVisible: true,
  filter: null,
  colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS, ...extra },
});

describe("adjustment layers", () => {
  it("sanitizes layer curves and keeps canonical data by reference", () => {
    const canonical = makeLayer("a", { toneCurves: { rgb: S_CURVE } });
    const [again] = sanitizeAdjustmentLayers([canonical]);
    expect(again).toBe(canonical);
    const [fixed] = sanitizeAdjustmentLayers([makeLayer("a", { toneCurves: { rgb: [{ x: 5, y: 5 }, { x: NaN, y: 0 }] as ToneCurvePoint[] } })]);
    expect(fixed.colorAdjustments.toneCurves).toBeUndefined();
  });

  it("an unchanged update returns the same layers array", () => {
    const layers = [makeLayer("a", { toneCurves: { rgb: S_CURVE } })];
    expect(updateAdjustmentLayer(layers, "a", { colorAdjustments: { toneCurves: { rgb: S_CURVE.map((p) => ({ ...p })) } } })).toBe(layers);
  });

  it("merges active layers per channel, later layers winning", () => {
    const red1 = [{ x: 0, y: 0 }, { x: 1, y: 0.5 }];
    const red2 = [{ x: 0, y: 0.1 }, { x: 1, y: 1 }];
    const green = [{ x: 0, y: 0.3 }, { x: 1, y: 1 }];
    const layers = [
      makeLayer("a", { toneCurves: { red: red1, rgb: S_CURVE } }),
      makeLayer("b", { toneCurves: { red: red2, green } }),
    ];
    const { colorAdjustments } = resolveAdjustmentAtTime(layers, 1, { colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS, toneCurves: { blue: red1 } } });
    expect(colorAdjustments.toneCurves).toEqual({ rgb: S_CURVE, red: red2, green, blue: red1 });
    expect(resolveAdjustmentAtTime(layers, 11).colorAdjustments.toneCurves).toBeUndefined();
    expect(resolveAdjustmentAtTime(layers.map((l) => ({ ...l, isVisible: false })), 1).colorAdjustments.toneCurves).toBeUndefined();
  });

  it("does not mutate the base adjustments", () => {
    const base = { ...DEFAULT_COLOR_ADJUSTMENTS, toneCurves: { rgb: S_CURVE } };
    const copy = JSON.parse(JSON.stringify(base));
    resolveAdjustmentAtTime([makeLayer("a", { toneCurves: { rgb: [{ x: 0, y: 0.5 }, { x: 1, y: 1 }] } })], 1, { colorAdjustments: base });
    expect(base).toEqual(copy);
  });
});

describe("custom colour presets", () => {
  function memoryStorage() {
    let value: string | null = null;
    return {
      getItem: async (_key: string) => value,
      setItem: async (_key: string, contents: string) => { value = contents; },
    } satisfies AsyncStorageLike;
  }

  it("persists sanitized tone curves and drops invalid ones", async () => {
    const adapter = memoryStorage();
    await saveColorPreset(adapter, {
      id: "curves", name: "カーブ", createdAt: 1,
      colorAdjustments: {
        ...DEFAULT_COLOR_ADJUSTMENTS,
        toneCurves: { rgb: [{ x: 1, y: 1 }, { x: 0, y: 0 }, { x: 0.5, y: 0.7 }, { x: 0.5, y: 0.6 }], green: defaultCurvePoints() },
      },
    });
    await saveColorPreset(adapter, {
      id: "bad", name: "不正", createdAt: 2,
      colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS, toneCurves: { rgb: "nope" } as never },
    });
    const { colorPresets } = await loadCustomPresets(adapter);
    const byId = Object.fromEntries(colorPresets.map((preset) => [preset.id, preset]));
    expect(byId.curves.colorAdjustments.toneCurves).toEqual({ rgb: [{ x: 0, y: 0 }, { x: 0.5, y: 0.6 }, { x: 1, y: 1 }] });
    expect(byId.bad.colorAdjustments.toneCurves).toBeUndefined();
    expect("toneCurves" in byId.bad.colorAdjustments).toBe(false);
  });
});
