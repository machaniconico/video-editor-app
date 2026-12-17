import { describe, expect, it } from "vitest";

import {
  KEYFRAME_MARKER_COLORS,
  classifyClipKeyframes,
  computeClipFadeFractions,
  type KeyframeMarkerInput,
} from "../lib/timeline-clip-indicators";

describe("computeClipFadeFractions", () => {
  it("returns zero fractions without fades", () => {
    expect(computeClipFadeFractions({}, 10)).toEqual({ fadeInPct: 0, fadeOutPct: 0 });
    expect(computeClipFadeFractions({ audioFadeIn: 0, audioFadeOut: 0 }, 10)).toEqual({ fadeInPct: 0, fadeOutPct: 0 });
  });

  it("returns zero fractions for zero, negative, NaN or infinite durations", () => {
    for (const duration of [0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computeClipFadeFractions({ audioFadeIn: 1, audioFadeOut: 1 }, duration)).toEqual({
        fadeInPct: 0,
        fadeOutPct: 0,
      });
    }
  });

  it("converts fade seconds to percentages of the clip", () => {
    const { fadeInPct, fadeOutPct } = computeClipFadeFractions({ audioFadeIn: 1, audioFadeOut: 2.5 }, 10);
    expect(fadeInPct).toBeCloseTo(10);
    expect(fadeOutPct).toBeCloseTo(25);
  });

  it("shrinks overlapping fades like the export plan so they never exceed the clip", () => {
    const { fadeInPct, fadeOutPct } = computeClipFadeFractions({ audioFadeIn: 6, audioFadeOut: 6 }, 10);
    expect(fadeInPct).toBeCloseTo(50);
    expect(fadeOutPct).toBeCloseTo(50);
    expect(fadeInPct + fadeOutPct).toBeLessThanOrEqual(100);

    const lopsided = computeClipFadeFractions({ audioFadeIn: 30, audioFadeOut: 10 }, 8);
    expect(lopsided.fadeInPct).toBeCloseTo(75);
    expect(lopsided.fadeOutPct).toBeCloseTo(25);
    expect(lopsided.fadeInPct + lopsided.fadeOutPct).toBeLessThanOrEqual(100);
  });

  it("clamps a single fade longer than the clip to 100%", () => {
    expect(computeClipFadeFractions({ audioFadeIn: 50 }, 5)).toEqual({ fadeInPct: 100, fadeOutPct: 0 });
  });

  it("ignores negative and non-finite fade values", () => {
    const bad = { audioFadeIn: Number.NaN, audioFadeOut: -3 } as { audioFadeIn?: number; audioFadeOut?: number };
    expect(computeClipFadeFractions(bad, 10)).toEqual({ fadeInPct: 0, fadeOutPct: 0 });
    const one = computeClipFadeFractions({ audioFadeIn: Number.POSITIVE_INFINITY, audioFadeOut: 2 }, 10);
    expect(one.fadeInPct).toBe(0);
    expect(one.fadeOutPct).toBeCloseTo(20);
  });

  it("never yields NaN for tiny durations", () => {
    const { fadeInPct, fadeOutPct } = computeClipFadeFractions({ audioFadeIn: 1, audioFadeOut: 1 }, 1e-9);
    expect(Number.isNaN(fadeInPct) || Number.isNaN(fadeOutPct)).toBe(false);
    expect(fadeInPct + fadeOutPct).toBeLessThanOrEqual(100);
  });
});

describe("classifyClipKeyframes", () => {
  const visual = (time: number, id = `v${time}`): KeyframeMarkerInput => ({ id, time, source: "visual" });
  const volume = (time: number, id = `a${time}`): KeyframeMarkerInput => ({ id, time, source: "volume" });

  it("returns nothing for empty input or an unusable duration", () => {
    expect(classifyClipKeyframes([], 10)).toEqual([]);
    expect(classifyClipKeyframes(undefined, 10)).toEqual([]);
    expect(classifyClipKeyframes([visual(1)], 0)).toEqual([]);
    expect(classifyClipKeyframes([visual(1)], Number.NaN)).toEqual([]);
  });

  it("classifies visual-only and volume-only markers with their position", () => {
    const result = classifyClipKeyframes([visual(2), volume(5)], 10);
    expect(result.map(({ kind, leftPct }) => ({ kind, leftPct }))).toEqual([
      { kind: "visual", leftPct: 20 },
      { kind: "volume", leftPct: 50 },
    ]);
  });

  it("merges a visual and a volume keyframe inside the same 0.05s bucket into 'both'", () => {
    const result = classifyClipKeyframes([visual(4), volume(4.03)], 10);
    expect(result).toHaveLength(1);
    expect(result[0].kind).toBe("both");
    expect(result[0].leftPct).toBeCloseTo(40);
  });

  it("deduplicates same-kind markers and keeps ones 0.05s apart separate", () => {
    expect(classifyClipKeyframes([visual(3, "a"), visual(3.02, "b"), visual(3.04, "c")], 10)).toHaveLength(1);
    const apart = classifyClipKeyframes([visual(3, "a"), volume(3.05, "b")], 10);
    expect(apart.map((marker) => marker.kind)).toEqual(["visual", "volume"]);
  });

  it("is independent of input order", () => {
    const result = classifyClipKeyframes([volume(4.03), visual(4), visual(8)], 10);
    expect(result.map((marker) => marker.kind)).toEqual(["both", "visual"]);
  });

  it("clamps out-of-range times to 2..98 and drops non-finite times", () => {
    const result = classifyClipKeyframes(
      [visual(-5, "early"), visual(0.1, "start"), visual(999, "late"), visual(Number.NaN, "nan"), volume(Number.POSITIVE_INFINITY, "inf")],
      10,
    );
    expect(result.map((marker) => marker.key)).toEqual(["early", "start", "late"]);
    expect(result.map((marker) => marker.leftPct)).toEqual([2, 2, 98]);
  });

  it("uses distinct colors per kind", () => {
    expect(KEYFRAME_MARKER_COLORS).toEqual({ visual: "#FFD60A", volume: "#30D5C8", both: "#FF9F0A" });
  });
});
