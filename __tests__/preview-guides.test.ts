import { describe, expect, it } from "vitest";
import {
  computeGuideGeometry, nextPreviewGuideMode, PREVIEW_GUIDE_MODES,
  previewGuideAccessibilityLabel, previewGuideLabel,
} from "../lib/preview-guides";

describe("preview guide controls", () => {
  it("cycles through every guide and returns to off", () => {
    expect(PREVIEW_GUIDE_MODES).toEqual(["off", "thirds", "safe", "sns"]);
    expect(PREVIEW_GUIDE_MODES.map(nextPreviewGuideMode)).toEqual(["thirds", "safe", "sns", "off"]);
  });

  it.each([
    ["off", "ガイド", "オフ", "三分割"],
    ["thirds", "三分割", "三分割", "セーフ"],
    ["safe", "セーフ", "セーフ", "SNS枠"],
    ["sns", "SNS枠", "SNS枠", "オフ"],
  ] as const)("labels %s and announces the next action", (mode, label, current, next) => {
    expect(previewGuideLabel(mode)).toBe(label);
    expect(previewGuideAccessibilityLabel(mode)).toBe(`プレビューガイド: ${current}（タップで${next}へ切替）`);
  });
});

describe("computeGuideGeometry", () => {
  it.each([0, -1, NaN, Infinity, -Infinity])("rejects either invalid dimension (%s)", value => {
    for (const mode of PREVIEW_GUIDE_MODES) {
      expect(computeGuideGeometry(mode, value, 900)).toBeNull();
      expect(computeGuideGeometry(mode, 1600, value)).toBeNull();
    }
  });

  describe.each([[1600, 900], [900, 1600]])("%d × %d", (w, h) => {
    it("renders nothing when off", () => {
      expect(computeGuideGeometry("off", w, h)).toBeNull();
    });

    it("divides both axes in thirds and centers the cross", () => {
      expect(computeGuideGeometry("thirds", w, h)).toEqual({
        mode: "thirds", vertical: [w / 3, 2 * w / 3], horizontal: [h / 3, 2 * h / 3],
        center: { cx: w / 2, cy: h / 2 },
      });
    });

    it("insets the action and title frames equally on opposite edges", () => {
      expect(computeGuideGeometry("safe", w, h)).toEqual({
        mode: "safe",
        actionRect: { left: w / 20, top: h / 20, width: w * 0.9, height: h * 0.9 },
        titleRect: { left: w / 10, top: h / 10, width: w * 0.8, height: h * 0.8 },
      });
    });

    it("keeps the SNS action rail clear of the bottom tint", () => {
      expect(computeGuideGeometry("sns", w, h)).toEqual({
        mode: "sns",
        safeRect: { left: 0, top: h * 0.12, width: w * 0.84, height: h * 0.66 },
        topZone: { left: 0, top: 0, width: w, height: h * 0.12 },
        rightZone: { left: w * 0.84, top: h / 2, width: w * 0.16, height: expect.closeTo(h * 0.28) },
        bottomZone: { left: 0, top: h * 0.78, width: w, height: h * 0.22 },
      });
    });
  });
});
