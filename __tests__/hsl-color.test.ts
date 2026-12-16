import { describe, expect, it } from "vitest";
import {
  resolveAdjustmentAtTime,
  sanitizeAdjustmentLayers,
  updateAdjustmentLayer,
  type AdjustmentLayer,
} from "../lib/adjustment-layers";
import { DEFAULT_COLOR_ADJUSTMENTS, type ColorAdjustments } from "../lib/editor-context";
import {
  COLOR_WHEEL_TINT_PRESETS,
  COLOR_WHEEL_ZONES,
  HSL_BANDS,
  applyColorWheels,
  applyHslAdjustments,
  hslBandWeights,
  hslToRgb,
  rgbToHsl,
  sanitizeColorWheels,
  sanitizeHslAdjustments,
  type ColorWheelAdjustments,
  type HslAdjustments,
  type HslBandId,
} from "../lib/engine/hsl-color";
import { bakeLut } from "../lib/engine/lut";
import { bakeProjectLook } from "../lib/render-plan/look";

const close = (actual: number, expected: number, tolerance = 1e-12) => {
  expect(Math.abs(actual - expected), `${actual} vs ${expected}`).toBeLessThanOrEqual(tolerance);
};
const closeRgb = (actual: readonly number[], expected: readonly number[], tolerance = 1e-12) => {
  for (let i = 0; i < 3; i++) close(actual[i], expected[i], tolerance);
};

const ZERO_ADJ = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

const decodeLut = (data: string) => Buffer.from(data, "base64");
const node = (bytes: Buffer, r: number, g: number, b: number) => {
  const index = ((b * 33 + g) * 33 + r) * 3;
  return [bytes[index], bytes[index + 1], bytes[index + 2]];
};

describe("HSL / RGB conversion", () => {
  const colors: [number, number, number][] = [
    [1, 0, 0], [0, 1, 0], [0, 0, 1],
    [1, 1, 0], [0, 1, 1], [1, 0, 1],
    [0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [0.25, 0.25, 0.25],
    [0.12, 0.34, 0.56], [0.9, 0.1, 0.45], [0.03, 0.87, 0.21],
    [0.75, 0.45, 0.05], [0.33, 0.66, 0.99], [0.61, 0.22, 0.78],
  ];

  it("round-trips primaries, secondaries, grays and arbitrary colours within 1e-12", () => {
    for (const rgb of colors) {
      const [h, s, l] = rgbToHsl(rgb);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(360);
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(1);
      expect(l).toBeGreaterThanOrEqual(0);
      expect(l).toBeLessThanOrEqual(1);
      closeRgb(hslToRgb(h, s, l), rgb);
    }
  });

  it("produces canonical hues for primaries and secondaries", () => {
    expect(rgbToHsl([1, 0, 0])[0]).toBe(0);
    close(rgbToHsl([1, 1, 0])[0], 60);
    close(rgbToHsl([0, 1, 0])[0], 120);
    close(rgbToHsl([0, 1, 1])[0], 180);
    close(rgbToHsl([0, 0, 1])[0], 240);
    close(rgbToHsl([1, 0, 1])[0], 300);
  });

  it("clamps and survives NaN/Infinity inputs", () => {
    expect(hslToRgb(200, 2, 1.5)).toEqual([1, 1, 1]);
    expect(hslToRgb(200, -1, -0.5)).toEqual([0, 0, 0]);
    expect(hslToRgb(Number.NaN, Number.NaN, Number.NaN)).toEqual([0, 0, 0]);
    expect(hslToRgb(Number.POSITIVE_INFINITY, 0.5, Number.POSITIVE_INFINITY)).toBeDefined();
    const hsl = rgbToHsl([Number.NaN, Number.POSITIVE_INFINITY, -5]);
    expect(hsl.every((value) => Number.isFinite(value))).toBe(true);
    expect(hsl).toEqual([0, 0, 0]);
  });
});

describe("hslBandWeights", () => {
  const ids = HSL_BANDS.map((band) => band.id);

  it("exports 8 bands in hue order with Japanese labels and metadata", () => {
    expect(HSL_BANDS.map((band) => band.id)).toEqual(["red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta"]);
    expect(HSL_BANDS.map((band) => band.centerHue)).toEqual([0, 30, 60, 120, 180, 240, 280, 320]);
    expect(HSL_BANDS.map((band) => band.label)).toEqual(["赤", "オレンジ", "黄", "緑", "アクア", "青", "紫", "マゼンタ"]);
    for (const band of HSL_BANDS) expect(band.swatchHex).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(COLOR_WHEEL_ZONES.map((zone) => zone.label)).toEqual(["シャドウ", "ミッドトーン", "ハイライト"]);
    expect(COLOR_WHEEL_TINT_PRESETS.map((preset) => preset.label)).toEqual([
      "ニュートラル", "ウォーム", "ティール", "シアン", "アンバー", "ローズ", "バイオレット",
    ]);
  });

  it("sums to 1 and keeps every weight in [0, 1] across the full hue circle including wrap-around", () => {
    for (let hue = 0; hue < 360; hue += 1.5) {
      const weights = hslBandWeights(hue);
      let sum = 0;
      let nonZero = 0;
      for (const id of ids) {
        const weight = weights[id];
        expect(weight, `${id}@${hue}`).toBeGreaterThanOrEqual(0);
        expect(weight, `${id}@${hue}`).toBeLessThanOrEqual(1);
        if (weight > 0) nonZero += 1;
        sum += weight;
      }
      close(sum, 1);
      expect(nonZero).toBeLessThanOrEqual(2);
    }
    // Wrap-around segment 320 -> 360 (= 0)
    for (const hue of [320, 325, 340, 350, 359.999]) {
      const weights = hslBandWeights(hue);
      close(weights.red + weights.magenta, 1);
      expect(weights.magenta).toBeGreaterThanOrEqual(0);
      expect(weights.red).toBeGreaterThanOrEqual(0);
    }
    expect(hslBandWeights(-30)).toEqual(hslBandWeights(330));
    expect(hslBandWeights(390)).toEqual(hslBandWeights(30));
    expect(hslBandWeights(720)).toEqual(hslBandWeights(0));
  });

  it("returns exactly 1 at each band centre", () => {
    for (const band of HSL_BANDS) {
      const weights = hslBandWeights(band.centerHue);
      expect(weights[band.id]).toBe(1);
      for (const id of ids) if (id !== band.id) expect(weights[id]).toBe(0);
    }
  });

  it("is C1-smooth across all 8 band boundaries", () => {
    const boundaries = [0, 30, 60, 120, 180, 240, 280, 320, 360];
    const eps = 1e-4;
    for (const boundary of boundaries) {
      const left = hslBandWeights(boundary - eps);
      const center = hslBandWeights(boundary);
      const right = hslBandWeights(boundary + eps);
      for (const id of ids) {
        expect(Math.abs(left[id] - center[id]), `${id} left continuity @${boundary}`).toBeLessThan(1e-6);
        expect(Math.abs(right[id] - center[id]), `${id} right continuity @${boundary}`).toBeLessThan(1e-6);
        const slopeLeft = (center[id] - left[id]) / eps;
        const slopeRight = (right[id] - center[id]) / eps;
        expect(Math.abs(slopeLeft - slopeRight), `${id} C1 @${boundary}`).toBeLessThan(1e-2);
      }
    }
    // Interpolate the wrap segment smoothly (not a hard step)
    const mid = hslBandWeights(340);
    expect(mid.magenta).toBeGreaterThan(0.2);
    expect(mid.red).toBeGreaterThan(0.2);
  });
});

describe("applyHslAdjustments", () => {
  it("is an exact identity when empty or all zero", () => {
    const rgb = [0.4, 0.2, 0.7] as const;
    expect(applyHslAdjustments(rgb, {})).toEqual([0.4, 0.2, 0.7]);
    expect(applyHslAdjustments(rgb, { red: { hue: 0, saturation: 0, luminance: 0 } })).toEqual([0.4, 0.2, 0.7]);
  });

  it("never tints neutral grays, black or white", () => {
    const all: HslAdjustments = {
      red: { hue: 100, saturation: 80, luminance: 100 },
      orange: { hue: -100, saturation: -100, luminance: 100 },
      yellow: { hue: 50, saturation: 50, luminance: -100 },
      green: { hue: 100, saturation: 100, luminance: 100 },
      aqua: { hue: 100, saturation: 100, luminance: 100 },
      blue: { hue: 100, saturation: 100, luminance: 100 },
      purple: { hue: 100, saturation: 100, luminance: 100 },
      magenta: { hue: 100, saturation: 100, luminance: 100 },
    };
    for (const gray of [[0, 0, 0], [0.25, 0.25, 0.25], [0.5, 0.5, 0.5], [0.9, 0.9, 0.9], [1, 1, 1]] as const) {
      const result = applyHslAdjustments(gray, all);
      closeRgb(result, gray);
    }
  });

  it("shifts red without affecting blue", () => {
    const shifted = applyHslAdjustments([1, 0, 0], { red: { hue: 100 } });
    // red hue 0 + 100 * 0.30 = 30 degrees
    closeRgb(shifted, hslToRgb(30, 1, 0.5));
    expect(shifted).not.toEqual([1, 0, 0]);
    const blue = applyHslAdjustments([0, 0, 1], { red: { hue: 100 } });
    closeRgb(blue, [0, 0, 1]);
  });

  it("desaturates red at saturation -100 while leaving blue saturated", () => {
    const red = applyHslAdjustments([1, 0, 0], { red: { saturation: -100 } });
    closeRgb(red, [0.5, 0.5, 0.5]);
    const blue = applyHslAdjustments([0, 0, 1], { red: { saturation: -100 } });
    closeRgb(blue, [0, 0, 1]);
  });

  it("raises luminance and keeps channel values clamped", () => {
    const brighter = applyHslAdjustments([1, 0, 0], { red: { luminance: 100 } });
    closeRgb(brighter, hslToRgb(0, 1, 0.85));
    expect(brighter[0] + brighter[1] + brighter[2]).toBeGreaterThan(1);
    const darker = applyHslAdjustments([1, 0, 0], { red: { luminance: -100 } });
    closeRgb(darker, hslToRgb(0, 1, 0.15));
    for (const channel of [...brighter, ...darker]) {
      expect(channel).toBeGreaterThanOrEqual(0);
      expect(channel).toBeLessThanOrEqual(1);
    }
  });
});

describe("applyColorWheels", () => {
  it("is an exact identity when empty or all zero", () => {
    const rgb = [0.3, 0.4, 0.5] as const;
    expect(applyColorWheels(rgb, {})).toEqual([0.3, 0.4, 0.5]);
    expect(applyColorWheels(rgb, {
      shadows: { hue: 0, strength: 0, luminance: 0 },
      midtones: { hue: 200, strength: 0, luminance: 0 },
      highlights: { hue: 60, strength: 0 },
    })).toEqual([0.3, 0.4, 0.5]);
  });

  it("shadows wheel strongly tints dark pixels and barely affects bright pixels", () => {
    const wheels: ColorWheelAdjustments = { shadows: { hue: 200, strength: 100 } };
    const dark = applyColorWheels([0.1, 0.1, 0.1], wheels);
    const bright = applyColorWheels([0.95, 0.95, 0.95], wheels);
    const darkDelta = Math.max(...dark.map((value, index) => Math.abs(value - 0.1)));
    const brightDelta = Math.max(...bright.map((value, index) => Math.abs(value - 0.95)));
    expect(darkDelta).toBeGreaterThan(0.02);
    expect(brightDelta).toBeLessThan(0.002);
  });

  it("highlights wheel strongly tints bright pixels and barely affects dark pixels", () => {
    const wheels: ColorWheelAdjustments = { highlights: { hue: 30, strength: 100 } };
    const dark = applyColorWheels([0.1, 0.1, 0.1], wheels);
    const bright = applyColorWheels([0.95, 0.95, 0.95], wheels);
    const darkDelta = Math.max(...dark.map((value, index) => Math.abs(value - 0.1)));
    const brightDelta = Math.max(...bright.map((value, index) => Math.abs(value - 0.95)));
    expect(brightDelta).toBeGreaterThan(0.02);
    expect(darkDelta).toBeLessThan(0.002);
  });

  it("luminance offset shifts brightness without adding hue", () => {
    const base = [0.3, 0.3, 0.3] as const;
    const brighter = applyColorWheels(base, { shadows: { hue: 0, strength: 0, luminance: 100 } });
    const darker = applyColorWheels(base, { shadows: { hue: 0, strength: 0, luminance: -100 } });
    close(brighter[1], brighter[0]);
    close(brighter[2], brighter[0]);
    close(darker[1], darker[0]);
    close(darker[2], darker[0]);
    expect(brighter[0]).toBeGreaterThan(base[0]);
    expect(darker[0]).toBeLessThan(base[0]);
  });

  it("pure hue tint produces zero-mean channel displacement and outputs stay in [0, 1]", () => {
    const base = [0.5, 0.5, 0.5] as const;
    const tinted = applyColorWheels(base, { midtones: { hue: 200, strength: 100 } });
    close((tinted[0] - 0.5) + (tinted[1] - 0.5) + (tinted[2] - 0.5), 0, 1e-12);
    expect(tinted).not.toEqual([0.5, 0.5, 0.5]);

    // Arithmetic zero-mean tint vector at neutral gray and hue 0.
    const tintedRed = applyColorWheels(base, { midtones: { hue: 0, strength: 100 } });
    close((tintedRed[0] - 0.5) + (tintedRed[1] - 0.5) + (tintedRed[2] - 0.5), 0, 1e-12);
    closeRgb(tintedRed, [0.7, 0.4, 0.4], 1e-12);

    const extreme: ColorWheelAdjustments = {
      shadows: { hue: 200, strength: 100, luminance: 100 },
      midtones: { hue: 120, strength: 100, luminance: 100 },
      highlights: { hue: 330, strength: 100, luminance: 100 },
    };
    for (const rgb of [[0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [1, 0, 0], [0, 0, 1]] as const) {
      const result = applyColorWheels(rgb, extreme);
      for (const channel of result) {
        expect(channel).toBeGreaterThanOrEqual(0);
        expect(channel).toBeLessThanOrEqual(1);
        expect(Number.isFinite(channel)).toBe(true);
      }
    }
  });

  it("sanitizes non-finite RGB channels before applying wheels", () => {
    const result = applyColorWheels([Number.NaN, 0.5, 0.5], { midtones: { hue: 0, strength: 100 } });
    for (const channel of result) {
      expect(Number.isFinite(channel)).toBe(true);
      expect(channel).toBeGreaterThanOrEqual(0);
      expect(channel).toBeLessThanOrEqual(1);
    }
    expect(applyColorWheels([Number.POSITIVE_INFINITY, Number.NaN, -5], {})).toEqual([0, 0, 0]);
    expect(applyHslAdjustments([Number.NaN, Number.POSITIVE_INFINITY, 0.5], {})).toEqual([0, 0, 0.5]);
    expect(rgbToHsl([Number.NaN, 0.5, 0.5])).toEqual([180, 1, 0.25]);
  });
});

describe("sanitizers", () => {
  it("sanitizeHslAdjustments rejects malformed input, clamps ranges and drops zero bands", () => {
    for (const bad of [null, undefined, 5, "x", [], true]) {
      expect(sanitizeHslAdjustments(bad)).toBeNull();
    }
    expect(sanitizeHslAdjustments({})).toBeNull();
    expect(sanitizeHslAdjustments({ red: { hue: 0, saturation: 0, luminance: 0 } })).toBeNull();
    expect(sanitizeHslAdjustments({ red: "invalid", blue: [] })).toBeNull();
    expect(sanitizeHslAdjustments({
      red: { hue: 200, saturation: -500, luminance: Number.NaN },
      blue: { hue: Number.POSITIVE_INFINITY, saturation: 50 },
      green: { hue: 0, saturation: 0, luminance: 0 },
      purple: 42,
    })).toEqual({
      red: { hue: 100, saturation: -100, luminance: 0 },
      blue: { hue: 0, saturation: 50, luminance: 0 },
    });
  });

  it("sanitizeColorWheels rejects malformed input, normalizes hue and clamps strength/luminance", () => {
    for (const bad of [null, undefined, 5, "x", [], true]) {
      expect(sanitizeColorWheels(bad)).toBeNull();
    }
    expect(sanitizeColorWheels({})).toBeNull();
    expect(sanitizeColorWheels({ shadows: { hue: 100, strength: 0, luminance: 0 } })).toBeNull();
    expect(sanitizeColorWheels({ shadows: { hue: 390, strength: 200, luminance: 500 } })).toEqual({
      shadows: { hue: 30, strength: 100, luminance: 100 },
    });
    expect(sanitizeColorWheels({ midtones: { hue: -30, strength: -5, luminance: -200 } })).toEqual({
      midtones: { hue: 330, strength: 0, luminance: -100 },
    });
    expect(sanitizeColorWheels({
      shadows: { hue: Number.NaN, strength: 25, luminance: Number.NaN },
      midtones: { hue: 720, strength: 0, luminance: 10 },
      highlights: { hue: 10, strength: 0, luminance: 0 },
    })).toEqual({
      shadows: { hue: 0, strength: 25, luminance: 0 },
      midtones: { hue: 0, strength: 0, luminance: 10 },
    });
  });

  it("sanitizers reject inherited outer and inner properties", () => {
    expect(sanitizeHslAdjustments(Object.create({ red: { hue: 50 } }))).toBeNull();
    expect(sanitizeHslAdjustments({ red: Object.create({ hue: 50 }) })).toBeNull();
    expect(sanitizeHslAdjustments({ red: Object.create({ saturation: -20, luminance: 30 }) })).toBeNull();
    expect(sanitizeColorWheels(Object.create({ shadows: { strength: 50 } }))).toBeNull();
    expect(sanitizeColorWheels({ shadows: Object.create({ strength: 50 }) })).toBeNull();
    expect(sanitizeColorWheels({ shadows: Object.create({ luminance: 40 }) })).toBeNull();
  });
});

describe("LUT and look baking integration", () => {
  const identity = bakeLut([]);

  it("treats empty or zero HSL / colour wheels as absent (same null / lutId)", () => {
    expect(bakeProjectLook(null, null)).toBeNull();
    expect(bakeProjectLook(null, { ...ZERO_ADJ })).toBeNull();
    expect(bakeProjectLook(null, {
      ...ZERO_ADJ,
      hsl: { red: { hue: 0, saturation: 0, luminance: 0 }, blue: { saturation: 0 } },
      colorWheels: { shadows: { hue: 120, strength: 0, luminance: 0 } },
    })).toBeNull();
    expect(bakeProjectLook(null, {
      ...ZERO_ADJ,
      hsl: { red: { hue: Number.NaN, saturation: Number.POSITIVE_INFINITY } },
      colorWheels: { midtones: { hue: 10, strength: -5, luminance: 0 } },
    })).toBeNull();

    const white = bakeLut([{ type: "hsl", hsl: {} }]);
    expect(white.lutId).toBe(identity.lutId);
    const zeroWheels = bakeLut([{ type: "wheels", wheels: { highlights: { hue: 90, strength: 0, luminance: 0 } } }]);
    expect(zeroWheels.lutId).toBe(identity.lutId);

    const base = bakeProjectLook(null, { ...ZERO_ADJ, brightness: 10 });
    const same = bakeProjectLook(null, {
      ...ZERO_ADJ, brightness: 10,
      hsl: { red: { hue: 0, saturation: 0, luminance: 0 } },
      colorWheels: { shadows: { hue: 0, strength: 0, luminance: 0 } },
    });
    expect(base).not.toBeNull();
    expect(same?.lutId).toBe(base?.lutId);
  });

  it("bakes non-zero HSL adjustments into a valid 33^3 table that shifts the target colour", () => {
    const look = bakeProjectLook(null, {
      ...ZERO_ADJ,
      hsl: { red: { saturation: -100 } },
    });
    expect(look).not.toBeNull();
    expect(look!.size).toBe(33);
    expect(look!.format).toBe("u8rgb");
    expect(look!.data.length).toBe(143_748);
    expect(look!.lutId).not.toBe(identity.lutId);
    const bytes = decodeLut(look!.data);
    expect(bytes.length).toBe(107_811);
    // Pure red at the LUT corner becomes neutral gray; blue stays blue.
    expect(node(bytes, 32, 0, 0)).toEqual([128, 128, 128]);
    expect(node(bytes, 0, 0, 32)).toEqual([0, 0, 255]);

    const direct = bakeLut([{ type: "hsl", hsl: { red: { saturation: -100 } } }]);
    expect(direct.lutId).toBe(look!.lutId);
  });

  it("bakes non-zero colour wheels into a valid 33^3 table that shifts the target colour", () => {
    const look = bakeProjectLook(null, {
      ...ZERO_ADJ,
      colorWheels: { shadows: { hue: 200, strength: 100 } },
    });
    expect(look).not.toBeNull();
    expect(look!.size).toBe(33);
    expect(look!.format).toBe("u8rgb");
    expect(look!.data.length).toBe(143_748);
    expect(look!.lutId).not.toBe(identity.lutId);
    const bytes = decodeLut(look!.data);
    expect(bytes.length).toBe(107_811);
    // Black has full shadow weight, so the shadows wheel tints it; white is nearly untouched.
    expect(node(bytes, 0, 0, 0)).not.toEqual([0, 0, 0]);
    expect(node(bytes, 32, 32, 32)).toEqual([255, 255, 255]);

    const direct = bakeLut([{ type: "wheels", wheels: { shadows: { hue: 200, strength: 100 } } }]);
    expect(direct.lutId).toBe(look!.lutId);
  });

  it("stacks colour, HSL and wheels effects in order", () => {
    const stacked = bakeLut([
      { type: "color", params: { brightness: 10 } },
      { type: "hsl", hsl: { red: { hue: 50 } } },
      { type: "wheels", wheels: { shadows: { hue: 200, strength: 40 } } },
    ]);
    const colorOnly = bakeLut([{ type: "color", params: { brightness: 10 } }]);
    const hslOnly = bakeLut([{ type: "hsl", hsl: { red: { hue: 50 } } }]);
    expect(stacked.lutId).not.toBe(identity.lutId);
    expect(stacked.lutId).not.toBe(colorOnly.lutId);
    expect(stacked.lutId).not.toBe(hslOnly.lutId);
  });
});

describe("adjustment layers keep HSL / colour wheels", () => {
  const layer = (id: string, color: Partial<ColorAdjustments> = {}): AdjustmentLayer => ({
    id, label: id, startTime: 0, endTime: 10, isVisible: true, filter: null,
    colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS, ...color },
  });
  const baseColor = (): ColorAdjustments => ({
    ...DEFAULT_COLOR_ADJUSTMENTS,
    hsl: { red: { hue: 60, saturation: -40, luminance: 0 } },
    colorWheels: { shadows: { hue: 200, strength: 40, luminance: 0 } },
  });

  it("preserves the project's HSL and wheels under a layer that has neither", () => {
    const resolved = resolveAdjustmentAtTime([layer("a", { brightness: 10 })], 1, { colorAdjustments: baseColor() });
    expect(resolved.layerIds).toEqual(["a"]);
    expect(resolved.colorAdjustments).toEqual({ ...baseColor(), brightness: 10 });
  });

  it("preserves them outside every layer's range too", () => {
    const resolved = resolveAdjustmentAtTime([layer("a")], 20, { colorAdjustments: baseColor() });
    expect(resolved.colorAdjustments).toEqual(baseColor());
  });

  it("sums HSL bands with clamping and overrides wheel zones in stack order", () => {
    const base = baseColor();
    const resolved = resolveAdjustmentAtTime([
      layer("a", {
        hsl: { red: { hue: 80, saturation: -90 }, blue: { luminance: 20 } },
        colorWheels: { shadows: { hue: 30, strength: 10 }, highlights: { hue: 40, strength: 20 } },
      }),
      layer("b", { colorWheels: { highlights: { hue: 300, strength: 50 } } }),
    ], 1, { colorAdjustments: base });
    expect(resolved.colorAdjustments.hsl).toEqual({
      red: { hue: 100, saturation: -100, luminance: 0 },
      blue: { hue: 0, saturation: 0, luminance: 20 },
    });
    expect(resolved.colorAdjustments.colorWheels).toEqual({
      shadows: { hue: 30, strength: 10, luminance: 0 },
      highlights: { hue: 300, strength: 50, luminance: 0 },
    });
    expect(base).toEqual(baseColor());
  });

  it("applies a layer's HSL and wheels when the project has none", () => {
    const color = { hsl: baseColor().hsl, colorWheels: baseColor().colorWheels };
    const resolved = resolveAdjustmentAtTime([layer("a", color)], 1);
    expect(resolved.colorAdjustments).toEqual(baseColor());
  });

  it("omits the keys when neither the project nor the layers use them", () => {
    const resolved = resolveAdjustmentAtTime([layer("a", { brightness: 5, hsl: {}, colorWheels: {} })], 1, {
      colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS },
    });
    expect(resolved.colorAdjustments).not.toHaveProperty("hsl");
    expect(resolved.colorAdjustments).not.toHaveProperty("colorWheels");
  });

  it("returns copies, not references into the inputs", () => {
    const base = baseColor();
    const resolved = resolveAdjustmentAtTime([layer("a")], 1, { colorAdjustments: base });
    resolved.colorAdjustments.hsl!.red!.hue = -1;
    resolved.colorAdjustments.colorWheels!.shadows!.strength = 1;
    expect(base).toEqual(baseColor());
  });

  it("sanitizes persisted layer HSL and wheels, keeping canonical layers identical", () => {
    const [dirty] = sanitizeAdjustmentLayers([layer("a", {
      hsl: { red: { hue: 500 } },
      colorWheels: { midtones: { hue: 390, strength: 200 } },
    })]);
    expect(dirty.colorAdjustments.hsl).toEqual({ red: { hue: 100, saturation: 0, luminance: 0 } });
    expect(dirty.colorAdjustments.colorWheels).toEqual({ midtones: { hue: 30, strength: 100, luminance: 0 } });

    const canonical = [dirty, layer("b", baseColor()), layer("c")];
    expect(sanitizeAdjustmentLayers(canonical)).toBe(canonical);
    expect(canonical[2].colorAdjustments).not.toHaveProperty("hsl");
    expect(canonical[2].colorAdjustments).not.toHaveProperty("colorWheels");
  });

  it("keeps HSL and wheels across updates and ignores equal values", () => {
    const layers = [layer("a", baseColor())];
    expect(updateAdjustmentLayer(layers, "a", {
      colorAdjustments: { hsl: baseColor().hsl, colorWheels: baseColor().colorWheels },
    })).toBe(layers);
    const [updated] = updateAdjustmentLayer(layers, "a", { colorAdjustments: { contrast: 10 } });
    expect(updated.colorAdjustments).toEqual({ ...baseColor(), contrast: 10 });
    const [cleared] = updateAdjustmentLayer(layers, "a", { colorAdjustments: { hsl: undefined } });
    expect(cleared.colorAdjustments).not.toHaveProperty("hsl");
    expect(cleared.colorAdjustments.colorWheels).toEqual(baseColor().colorWheels);
  });
});
