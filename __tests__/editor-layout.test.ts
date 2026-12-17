import { describe, expect, it } from "vitest";

import { previewOverlayBottomShift, previewOverlayScale } from "../lib/editor-layout";

describe("previewOverlayScale", () => {
  it("returns 1 when unknown or roomy", () => {
    expect(previewOverlayScale(0)).toBe(1);
    expect(previewOverlayScale(NaN)).toBe(1);
    expect(previewOverlayScale(-5)).toBe(1);
    expect(previewOverlayScale(280)).toBe(1);
    expect(previewOverlayScale(600)).toBe(1);
  });
  it("scales proportionally and clamps to 0.55", () => {
    expect(previewOverlayScale(140)).toBe(0.55);
    expect(previewOverlayScale(210)).toBeCloseTo(0.75);
    expect(previewOverlayScale(10)).toBe(0.55);
  });
});

describe("previewOverlayBottomShift", () => {
  it("is 0 when the box fits or sizes are unknown", () => {
    expect(previewOverlayBottomShift(200, 50, 40)).toBe(0);
    expect(previewOverlayBottomShift(0, 90, 40)).toBe(0);
    expect(previewOverlayBottomShift(200, 90, 0)).toBe(0);
  });
  it("shifts up by the overflow only", () => {
    expect(previewOverlayBottomShift(200, 90, 40)).toBe(-20);
  });
  it("never pushes above the top edge", () => {
    expect(previewOverlayBottomShift(100, 10, 500)).toBe(-10);
  });
});
