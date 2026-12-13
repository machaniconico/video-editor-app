import { describe, expect, it } from "vitest";

import {
  applyChromaKeyRgba,
  CHROMA_KEY_COLOR_PRESETS,
  computeChromaAlpha,
  DEFAULT_CHROMA_KEY,
  parseHexRgb,
  rgbToYCbCr,
  sanitizeChromaKey,
  suppressColorSpill,
} from "../lib/chroma-key";

const green = { ...DEFAULT_CHROMA_KEY, enabled: true };

describe("parseHexRgb", () => {
  it("parses exactly six hex digits, including lowercase", () => {
    expect(parseHexRgb("#aB08eF")).toEqual([171, 8, 239]);
    expect(parseHexRgb("#000000")).toEqual([0, 0, 0]);
  });

  it.each(["#abc", "00ff00", "#11223344", "#11G233", " #112233", "#112233\n"])(
    "falls back to green for %j",
    (hex) => expect(parseHexRgb(hex)).toEqual([0, 255, 0]),
  );
});

describe("rgbToYCbCr", () => {
  it("uses normalized full-range BT.601 values", () => {
    expect(rgbToYCbCr(0, 0, 0)).toEqual([0, 0, 0]);
    expect(rgbToYCbCr(255, 255, 255)).toEqual([1, 0, 0]);
    const [redY, redCb, redCr] = rgbToYCbCr(255, 0, 0);
    expect(redY).toBeCloseTo(0.299, 5);
    expect(redCb).toBeCloseTo(-0.168736, 5);
    expect(redCr).toBeCloseTo(0.5, 5);
    const [blueY, blueCb, blueCr] = rgbToYCbCr(0, 0, 255);
    expect(blueY).toBeCloseTo(0.114, 5);
    expect(blueCb).toBeCloseTo(0.5, 5);
    expect(blueCr).toBeCloseTo(-0.081312, 5);
  });
});

describe("sanitizeChromaKey", () => {
  it("clamps finite values and restores defaults for nonfinite values", () => {
    expect(sanitizeChromaKey({ ...green, keyColor: "#0047ff", similarity: -20, smoothness: 120, spillSuppression: NaN }))
      .toEqual({ ...green, keyColor: "#0047FF", similarity: 0, smoothness: 100 });
    expect(sanitizeChromaKey({ ...green, similarity: Infinity, smoothness: -Infinity, spillSuppression: Infinity }))
      .toEqual(green);
    expect(sanitizeChromaKey({ enabled: true })).toEqual(green);
  });

  it("accepts older clip settings and keeps their values", () => {
    expect(sanitizeChromaKey({ enabled: true, color: "#0000ff", similarity: 40, smoothness: 10, spillSuppression: 5 }))
      .toEqual({ enabled: true, keyColor: "#0000FF", similarity: 40, smoothness: 10, spillSuppression: 5 });
  });

  it("uses a valid legacy color when the current key color is invalid", () => {
    expect(sanitizeChromaKey({ ...green, keyColor: "bad", color: "#00ff00" })).toEqual(green);
    expect(sanitizeChromaKey({ ...green, color: "#0047FF" })).toEqual(green);
    expect(sanitizeChromaKey({ ...green, keyColor: "bad", color: "bad" })).toBeUndefined();
  });

  it("returns undefined when disabled, absent, or given an invalid key color", () => {
    expect(sanitizeChromaKey()).toBeUndefined();
    expect(sanitizeChromaKey(null)).toBeUndefined();
    expect(sanitizeChromaKey(DEFAULT_CHROMA_KEY)).toBeUndefined();
    expect(sanitizeChromaKey({ ...green, keyColor: "#00F" })).toBeUndefined();
  });
});

describe("computeChromaAlpha", () => {
  it("removes the green screen and keeps the subject", () => {
    expect(computeChromaAlpha(0, 255, 0, green)).toBe(0);
    expect(computeChromaAlpha(255, 0, 0, green)).toBe(1);
    expect(computeChromaAlpha(0, 255, 0, DEFAULT_CHROMA_KEY)).toBe(1);
  });

  it.each(CHROMA_KEY_COLOR_PRESETS)("removes the exact $label preset", ({ color }) => {
    expect(computeChromaAlpha(...parseHexRgb(color), { ...green, keyColor: color })).toBe(0);
  });

  it("keeps a subject on a blue screen", () => {
    const blue = { ...green, keyColor: "#0047FF" };
    expect(computeChromaAlpha(255, 0, 0, blue)).toBe(1);
  });

  it("uses luma to separate achromatic colors and keeps a saturated subject", () => {
    const white = { ...green, keyColor: "#FFFFFF" };
    const black = { ...green, keyColor: "#000000" };
    expect(computeChromaAlpha(245, 245, 245, white)).toBe(0);
    expect(computeChromaAlpha(10, 10, 10, white)).toBe(1);
    expect(computeChromaAlpha(255, 255, 0, white)).toBe(1);
    expect(computeChromaAlpha(10, 10, 10, black)).toBe(0);
    expect(computeChromaAlpha(245, 245, 245, black)).toBe(1);
  });

  it("keeps warm skin opaque with the default white preset", () => {
    const white = { ...green, keyColor: "#FFFFFF" };
    expect(computeChromaAlpha(224, 172, 105, white)).toBeGreaterThan(0.9);
  });

  it.each([
    { keyColor: "#FEFFFF", nearKeyGray: 245, subjectGrays: [0, 128] },
    { keyColor: "#010000", nearKeyGray: 10, subjectGrays: [128, 255] },
    { keyColor: "#808081", nearKeyGray: 128, subjectGrays: [0, 255] },
  ])("separates $keyColor from grays of different brightness", ({ keyColor, nearKeyGray, subjectGrays }) => {
    const settings = { ...green, keyColor };
    expect(computeChromaAlpha(...parseHexRgb(keyColor), settings)).toBe(0);
    expect(computeChromaAlpha(nearKeyGray, nearKeyGray, nearKeyGray, settings)).toBeLessThan(0.2);
    for (const gray of subjectGrays) {
      expect(computeChromaAlpha(gray, gray, gray, settings)).toBeGreaterThan(0.9);
    }
    expect(computeChromaAlpha(224, 172, 105, settings)).toBeGreaterThan(0.9);
  });

  it.each(["#C0B0A0", "#7F8F7F", "#B0A090", "#607060"])(
    "keys out low-chroma %s but keeps black and white opaque",
    (keyColor) => {
      const settings = { ...green, keyColor };
      expect(computeChromaAlpha(...parseHexRgb(keyColor), settings)).toBe(0);
      expect(computeChromaAlpha(0, 0, 0, settings)).toBe(1);
      expect(computeChromaAlpha(255, 255, 255, settings)).toBe(1);
    },
  );

  it.each(["#00FF00", "#0047FF", "#FF00FF"])(
    "keys chromatic %s by hue only and keeps neutrals, red and skin opaque",
    (keyColor) => {
      const settings = { ...green, keyColor };
      expect(computeChromaAlpha(...parseHexRgb(keyColor), settings)).toBe(0);
      for (const [r, g, b] of [[0, 0, 0], [255, 255, 255], [128, 128, 128], [224, 172, 105]]) {
        expect(computeChromaAlpha(r, g, b, settings)).toBeGreaterThan(0.9);
      }
    },
  );

  it("keeps black and white opaque and the exact key transparent across the low-chroma range", () => {
    for (let hue = 0; hue < 360; hue += 30) {
      for (const [lightness, amp] of [[0.4, 20], [0.55, 30], [0.7, 25], [0.6, 60]]) {
        const rgb = [0, 120, 240].map((shift) =>
          Math.round(255 * lightness + amp * Math.cos(((hue + shift) * Math.PI) / 180)));
        const keyColor = `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
        const settings = { ...green, keyColor };
        expect(computeChromaAlpha(...(rgb as [number, number, number]), settings), keyColor).toBe(0);
        expect(computeChromaAlpha(0, 0, 0, settings), keyColor).toBeGreaterThan(0.99);
        expect(computeChromaAlpha(255, 255, 255, settings), keyColor).toBeGreaterThan(0.99);
      }
    }
  });

  it("uses a monotone smoothstep between the threshold and feather endpoint", () => {
    const settings = { ...green, similarity: 20, smoothness: 40, keyColor: "#000000" };
    const alpha = (v: number) => computeChromaAlpha(v, v, v, settings);
    expect(alpha(51)).toBe(0);
    expect(alpha(153)).toBe(1);
    expect(alpha(102)).toBeCloseTo(0.5);
    expect(alpha(76.5)).toBeCloseTo(0.15625);
    expect(alpha(127.5)).toBeCloseTo(0.84375);
    for (let v = 1; v <= 255; v++) expect(alpha(v)).toBeGreaterThanOrEqual(alpha(v - 1));
  });

  it("supports hard thresholds and the full similarity range", () => {
    expect(computeChromaAlpha(0, 255, 0, { ...green, similarity: 0, smoothness: 0 })).toBe(0);
    expect(computeChromaAlpha(0, 254, 0, { ...green, similarity: 0, smoothness: 0 })).toBe(1);
    expect(computeChromaAlpha(255, 0, 255, { ...green, similarity: 100 })).toBe(0);
  });
});

describe("suppressColorSpill", () => {
  it("neutralizes green spill proportionally without changing BT.601 luma", () => {
    const full = suppressColorSpill(60, 140, 60, { ...green, spillSuppression: 100 });
    const half = suppressColorSpill(60, 140, 60, green);
    expect(full[0]).toBeCloseTo(full[1]);
    expect(full[1]).toBeCloseTo(full[2]);
    expect(half[1]).toBeCloseTo((140 + full[1]) / 2);
    expect(rgbToYCbCr(...full)[0]).toBeCloseTo(rgbToYCbCr(60, 140, 60)[0], 8);
  });

  it("preserves skin, shades of red and achromatic keys", () => {
    expect(suppressColorSpill(220, 170, 130, green)).toEqual([220, 170, 130]);
    expect(suppressColorSpill(230, 10, 30, green)).toEqual([230, 10, 30]);
    expect(suppressColorSpill(60, 140, 60, { ...green, keyColor: "#FFFFFF" })).toEqual([60, 140, 60]);
    expect(suppressColorSpill(60, 140, 60, { ...green, spillSuppression: 0 })).toEqual([60, 140, 60]);
  });

  it("suppresses blue and keeps saturated colors in gamut", () => {
    const rgb = [10, 30, 255] as const;
    const output = suppressColorSpill(...rgb, { ...green, keyColor: "#0047FF", spillSuppression: 100 });
    expect(output[2]).toBeLessThan(rgb[2]);
    for (const channel of output) {
      expect(channel).toBeGreaterThanOrEqual(0);
      expect(channel).toBeLessThanOrEqual(255);
    }
    expect(rgbToYCbCr(...output)[0]).toBeCloseTo(rgbToYCbCr(...rgb)[0], 8);
  });
});

describe("applyChromaKeyRgba", () => {
  it("removes a near-white screen and preserves the subject's color and alpha", () => {
    const input = new Uint8ClampedArray([254, 255, 255, 255, 224, 172, 105, 180]);
    const output = applyChromaKeyRgba(input, { ...green, keyColor: "#FEFFFF" });
    expect([...output]).toEqual([254, 255, 255, 0, 224, 172, 105, 180]);
  });

  it("multiplies source alpha, despills visible pixels, and preserves the input", () => {
    const input = new Uint8ClampedArray([
      0, 255, 0, 255,
      255, 0, 0, 180,
      128, 127, 0, 128,
      110, 120, 110, 255,
      0, 255, 0, 0,
    ]);
    const original = input.slice();
    const output = applyChromaKeyRgba(input, green);
    expect(input).toEqual(original);
    expect(output).not.toBe(input);
    expect([...output.slice(0, 8)]).toEqual([0, 255, 0, 0, 255, 0, 0, 180]);
    expect(output[11]).toBeGreaterThan(0);
    expect(output[11]).toBeLessThan(128);
    expect(output[11]).toBe(Math.round(128 * computeChromaAlpha(128, 127, 0, green)));
    expect(output[15]).toBe(255);
    expect(output[13]).toBeLessThan(input[13]);
    expect(output.slice(16)).toEqual(input.slice(16));
  });

  it("copies a disabled buffer unchanged", () => {
    const input = new Uint8ClampedArray([0, 255, 0, 255]);
    const output = applyChromaKeyRgba(input, DEFAULT_CHROMA_KEY);
    expect(output).toEqual(input);
    expect(output).not.toBe(input);
  });

  it.each([0, 1, 5, 6, 7])("copies a buffer of length %i unchanged", (length) => {
    const input = new Uint8ClampedArray([0, 255, 0, 255, 5, 6, 7].slice(0, length));
    const output = applyChromaKeyRgba(input, green);
    expect(output).toEqual(input);
    expect(output).not.toBe(input);
  });
});
