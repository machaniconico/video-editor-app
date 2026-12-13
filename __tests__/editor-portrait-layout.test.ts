import { describe, expect, it } from "vitest";

import {
  PORTRAIT_LAYOUT_DEFAULTS,
  computePortraitLayoutBudget,
  readableTextOn,
  contrastRatio,
  blendOver,
  readableAccentOn,
  type PortraitLayoutBudgetInput,
} from "../lib/editor-layout";

const D = PORTRAIT_LAYOUT_DEFAULTS;

// Window height minus the top/bottom safe-area insets the screen container consumes.
const PHONES = [
  { name: "375x667 (SE)", viewportHeight: 667, safeAreaVertical: 20 },
  { name: "390x844", viewportHeight: 844, safeAreaVertical: 47 + 34 },
  { name: "430x900", viewportHeight: 900, safeAreaVertical: 59 + 34 },
  { name: "430x932", viewportHeight: 932, safeAreaVertical: 59 + 34 },
] as const;

function stackHeight(input: PortraitLayoutBudgetInput) {
  const budget = computePortraitLayoutBudget(input);
  return {
    budget,
    total:
      D.headerHeight + budget.previewMinHeight + (input.hasClipBar ? D.clipBarHeight : 0) +
      budget.timelineMaxHeight + budget.panelHeight + D.toolbarHeight,
  };
}

describe("computePortraitLayoutBudget: common phones", () => {
  for (const phone of PHONES) {
    for (const hasClipBar of [false, true]) {
      for (const hasActivePanel of [false, true]) {
        const label = `${phone.name} clipBar=${hasClipBar} panel=${hasActivePanel}`;

        it(`${label}: stack fits the available height with zero overlap`, () => {
          const input = { ...phone, hasClipBar, hasActivePanel };
          const { budget, total } = stackHeight(input);
          expect(total).toBeLessThanOrEqual(phone.viewportHeight - phone.safeAreaVertical);
          expect(budget.previewMinHeight).toBeGreaterThanOrEqual(D.minPreviewHeight);
        });

        it(`${label}: panel obeys its caps`, () => {
          const { budget } = stackHeight({ ...phone, hasClipBar, hasActivePanel });
          if (!hasActivePanel) {
            expect(budget.panelHeight).toBe(0);
          } else {
            expect(budget.panelHeight).toBeGreaterThanOrEqual(D.minPanelHeight);
            expect(budget.panelHeight).toBeLessThanOrEqual(D.maxPanelHeight);
          }
        });
      }
    }
  }

  it("430x900 with clip bar and panel open keeps the preview and a usable timeline (reported collapse)", () => {
    const { budget, total } = stackHeight({
      viewportHeight: 900, safeAreaVertical: 93, hasClipBar: true, hasActivePanel: true,
    });
    expect(budget.previewMinHeight).toBe(D.minPreviewHeight);
    expect(budget.timelineMaxHeight).toBeGreaterThanOrEqual(D.minTimelineHeight);
    expect(total).toBeLessThanOrEqual(807);
  });

  it("375x667 with clip bar and panel open still keeps the full preview minimum", () => {
    const { budget } = stackHeight({ viewportHeight: 667, safeAreaVertical: 20, hasClipBar: true, hasActivePanel: true });
    expect(budget.previewMinHeight).toBe(D.minPreviewHeight);
    expect(budget.panelHeight).toBeGreaterThanOrEqual(D.minPanelHeight);
  });

  it("opening the clip bar never grows the panel or the preview requirement", () => {
    for (const phone of PHONES) {
      const without = computePortraitLayoutBudget({ ...phone, hasClipBar: false, hasActivePanel: true });
      const withBar = computePortraitLayoutBudget({ ...phone, hasClipBar: true, hasActivePanel: true });
      expect(withBar.panelHeight).toBeLessThanOrEqual(without.panelHeight);
      expect(withBar.timelineMaxHeight).toBeLessThanOrEqual(without.timelineMaxHeight);
      expect(withBar.previewMinHeight).toBe(without.previewMinHeight);
    }
  });

  it("returns whole, non-negative pixel values", () => {
    const budget = computePortraitLayoutBudget({
      viewportHeight: 733.7, safeAreaVertical: 51.3, hasClipBar: true, hasActivePanel: true,
    });
    for (const value of Object.values(budget)) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("computePortraitLayoutBudget: custom inputs", () => {
  it("honours explicit chrome heights and the panel cap", () => {
    const input = {
      viewportHeight: 1000, safeAreaVertical: 0, hasClipBar: true, hasActivePanel: true,
      headerHeight: 50, toolbarHeight: 60, clipBarHeight: 100, timelineHeight: 200, minPreviewHeight: 200, maxPanelHeight: 220,
    };
    const budget = computePortraitLayoutBudget(input);
    expect(budget.previewMinHeight).toBe(200);
    expect(budget.panelHeight).toBe(220);
    expect(budget.timelineMaxHeight).toBe(200);
    expect(50 + 200 + 100 + budget.timelineMaxHeight + budget.panelHeight + 60).toBeLessThanOrEqual(1000);
  });

  it("without a panel the timeline takes up to its wanted height", () => {
    const budget = computePortraitLayoutBudget({ viewportHeight: 900, safeAreaVertical: 93, hasClipBar: false, hasActivePanel: false });
    expect(budget.panelHeight).toBe(0);
    expect(budget.timelineMaxHeight).toBeGreaterThan(0);
    expect(budget.timelineMaxHeight).toBeLessThanOrEqual(D.timelineHeight);
  });
});

describe("computePortraitLayoutBudget: tiny and degenerate screens", () => {
  it("scales the preview minimum down on short viewports instead of overflowing", () => {
    const short = computePortraitLayoutBudget({ viewportHeight: 480, hasClipBar: false, hasActivePanel: false });
    const shorter = computePortraitLayoutBudget({ viewportHeight: 400, hasClipBar: false, hasActivePanel: false });
    expect(short.previewMinHeight).toBeLessThan(D.minPreviewHeight);
    expect(short.previewMinHeight).toBeGreaterThanOrEqual(D.shortPreviewFloor);
    expect(shorter.previewMinHeight).toBeLessThanOrEqual(short.previewMinHeight);
    expect(computePortraitLayoutBudget({ viewportHeight: 560, hasClipBar: false, hasActivePanel: false }).previewMinHeight)
      .toBe(D.minPreviewHeight);
  });

  it("560px and below still fit when the chrome fits", () => {
    for (const viewportHeight of [560, 520, 480, 440]) {
      for (const hasClipBar of [false, true]) {
        for (const hasActivePanel of [false, true]) {
          const { total } = stackHeight({ viewportHeight, safeAreaVertical: 0, hasClipBar, hasActivePanel });
          expect(total).toBeLessThanOrEqual(viewportHeight);
        }
      }
    }
  });

  it("gives the remaining space to the panel when there is no room for its minimum", () => {
    const budget = computePortraitLayoutBudget({ viewportHeight: 380, safeAreaVertical: 0, hasClipBar: false, hasActivePanel: true });
    expect(budget.panelHeight).toBeLessThan(D.minPanelHeight);
    expect(budget.panelHeight + budget.timelineMaxHeight + budget.previewMinHeight + D.headerHeight + D.toolbarHeight)
      .toBeLessThanOrEqual(380);
  });

  it("returns zeros for NaN / Infinity / negative / zero viewport heights", () => {
    for (const viewportHeight of [Number.NaN, Infinity, -Infinity, -100, 0]) {
      const budget = computePortraitLayoutBudget({ viewportHeight, hasClipBar: true, hasActivePanel: true });
      expect(budget).toEqual({ previewMinHeight: 0, panelHeight: 0, timelineMaxHeight: 0 });
    }
  });

  it("a viewport smaller than the fixed chrome yields zeros, never negatives", () => {
    const budget = computePortraitLayoutBudget({ viewportHeight: 100, hasClipBar: true, hasActivePanel: true });
    expect(budget).toEqual({ previewMinHeight: 0, panelHeight: 0, timelineMaxHeight: 0 });
  });

  it("a safe area larger than the viewport is clamped to zero available height", () => {
    const budget = computePortraitLayoutBudget({ viewportHeight: 300, safeAreaVertical: 900, hasClipBar: false, hasActivePanel: true });
    expect(budget).toEqual({ previewMinHeight: 0, panelHeight: 0, timelineMaxHeight: 0 });
  });

  it("falls back to defaults for invalid optional inputs", () => {
    const base = { viewportHeight: 844, safeAreaVertical: 81, hasClipBar: true, hasActivePanel: true };
    const expected = computePortraitLayoutBudget(base);
    const garbage = computePortraitLayoutBudget({
      ...base,
      safeAreaVertical: Number.NaN,
      headerHeight: -5,
      toolbarHeight: Infinity,
      timelineHeight: Number.NaN,
      clipBarHeight: -1,
      minPreviewHeight: Number.NaN,
      maxPanelHeight: -20,
    });
    const defaultsOnly = computePortraitLayoutBudget({ ...base, safeAreaVertical: 0 });
    expect(garbage).toEqual(defaultsOnly);
    for (const value of Object.values(garbage)) expect(Number.isFinite(value)).toBe(true);
    expect(expected.previewMinHeight).toBeGreaterThan(0);
  });

  it("a zero panel cap yields a zero-height panel", () => {
    const budget = computePortraitLayoutBudget({
      viewportHeight: 844, safeAreaVertical: 81, hasClipBar: false, hasActivePanel: true, maxPanelHeight: 0,
    });
    expect(budget.panelHeight).toBe(0);
  });
});

describe("readableTextOn", () => {
  const ratio = (a: string, b: string) => {
    const lum = (hex: string) => {
      const [r, g, bl] = [1, 3, 5].map((i) => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  it("meets AA contrast on both scheme primaries (theme.config.js)", () => {
    for (const primary of ["#6C5CE7", "#A29BFE"]) {
      expect(ratio(readableTextOn(primary), primary)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("picks white on dark and near-black on light backgrounds, white for unparsable input", () => {
    expect(readableTextOn("#000000")).toBe("#FFFFFF");
    expect(readableTextOn("#fff")).toBe("#0A0A0F");
    expect(readableTextOn("rgba(0,0,0,1)")).toBe("#FFFFFF");
    expect(readableTextOn("")).toBe("#FFFFFF");
  });
});

describe("toolbar / apply-button contrast (theme.config.js, AA 4.5:1)", () => {
  const SURFACE = "#16162A";
  const schemes = {
    light: { primary: "#6C5CE7", error: "#FF3B30", muted: "#8A8A9A" },
    dark: { primary: "#A29BFE", error: "#F87171", muted: "#9BA1A6" },
  } as const;

  for (const [scheme, c] of Object.entries(schemes)) {
    it(`${scheme}: expanded/active toolbar label on the surface and on the active sub-tool chip`, () => {
      const label = readableAccentOn(SURFACE, c.primary);
      expect(contrastRatio(label, SURFACE)).toBeGreaterThanOrEqual(4.5);
      const chip = blendOver(SURFACE, c.primary, 0x15 / 255);
      expect(contrastRatio(readableAccentOn(chip, c.primary), chip)).toBeGreaterThanOrEqual(4.5);
    });

    it(`${scheme}: apply-button text on primary and on error fills`, () => {
      expect(contrastRatio(readableTextOn(c.primary), c.primary)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(readableTextOn(c.error), c.error)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("the light primary alone fails on the toolbar surface (regression guard for B3)", () => {
    expect(contrastRatio("#6C5CE7", SURFACE)).toBeLessThan(4.5);
  });

  it("keeps an already-legible accent unchanged and tolerates unparsable colours", () => {
    expect(readableAccentOn(SURFACE, "#A29BFE")).toBe("#A29BFE");
    expect(readableAccentOn("not-a-colour", "#6C5CE7")).toBe("#6C5CE7");
    expect(contrastRatio("x", "#000000")).toBe(1);
  });

  it("accent text clears 4.5:1 on the surface and on a primary-tinted surface for both primaries", () => {
    for (const primary of ["#6C5CE7", "#A29BFE"]) {
      expect(contrastRatio(readableAccentOn(SURFACE, primary), SURFACE)).toBeGreaterThanOrEqual(4.5);
      const tinted = blendOver(SURFACE, primary, 0.2);
      expect(contrastRatio(readableAccentOn(tinted, primary), tinted)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
