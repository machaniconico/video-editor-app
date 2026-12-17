import { describe, expect, it } from "vitest";

import {
  KEYFRAME_MARKER_COLORS,
  classifyClipKeyframes,
  computeClipFadeFractions,
  computeDraggedFadeDuration,
  computeFadeHandlePositions,
  fadeDragCommitPatch,
  fadeOwnerTouchX,
  isFadeOwnerLifted,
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

describe("computeDraggedFadeDuration", () => {
  const base = { startFadeSec: 0, deltaX: 0, pixelsPerSecond: 50, visualDuration: 10 };

  it("grows fade-in when dragging right and shrinks it when dragging left", () => {
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 100 })).toBe(2);
    expect(computeDraggedFadeDuration({ ...base, side: "in", startFadeSec: 2, deltaX: -50 })).toBe(1);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: -100 })).toBe(0);
  });

  it("grows fade-out when dragging left and shrinks it when dragging right", () => {
    expect(computeDraggedFadeDuration({ ...base, side: "out", deltaX: -100 })).toBe(2);
    expect(computeDraggedFadeDuration({ ...base, side: "out", startFadeSec: 2, deltaX: 50 })).toBe(1);
    expect(computeDraggedFadeDuration({ ...base, side: "out", deltaX: 100 })).toBe(0);
  });

  it("keeps the two fades from overlapping", () => {
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 9999, otherFadeSec: 3 })).toBe(7);
    expect(computeDraggedFadeDuration({ ...base, side: "out", deltaX: -9999, otherFadeSec: 4 })).toBe(6);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 9999 })).toBe(10);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 9999, otherFadeSec: 10 })).toBe(0);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 9999, otherFadeSec: 99 })).toBe(0);
  });

  it("never rounds past the available room", () => {
    // 0.76 s of room would round up to 0.8 s; the fade steps down to 0.7 s instead.
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 9999, otherFadeSec: 9.24 })).toBe(0.7);
  });

  it("rounds to 0.1 s and snaps values under 0.05 s to zero", () => {
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 7 })).toBe(0.1);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 6 })).toBe(0.1);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 2.4 })).toBe(0);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 2.5 })).toBe(0.1);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 74 })).toBe(1.5);
    expect(computeDraggedFadeDuration({ ...base, side: "out", deltaX: -2.4 })).toBe(0);
    expect(Object.is(computeDraggedFadeDuration({ ...base, side: "in", deltaX: -3 }), 0)).toBe(true);
  });

  it("returns 0 for unusable geometry", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 100, pixelsPerSecond: bad })).toBe(0);
      expect(computeDraggedFadeDuration({ ...base, side: "out", deltaX: -100, visualDuration: bad })).toBe(0);
    }
  });

  it("treats non-finite start, delta and other-fade values as zero", () => {
    expect(computeDraggedFadeDuration({ ...base, side: "in", startFadeSec: Number.NaN, deltaX: 50 })).toBe(1);
    expect(computeDraggedFadeDuration({ ...base, side: "in", startFadeSec: 1, deltaX: Number.NaN })).toBe(1);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 50, otherFadeSec: Number.NaN })).toBe(1);
    expect(computeDraggedFadeDuration({ ...base, side: "in", deltaX: 50, otherFadeSec: -4 })).toBe(1);
  });
});

describe("computeFadeHandlePositions", () => {
  it("keeps the hit areas apart when the fades meet at the midpoint (50% / 50%)", () => {
    const { inRight, outLeft, inLeft, outRight } = computeFadeHandlePositions(200, 50, 50, 24, 14);
    expect(inRight).toBeLessThanOrEqual(outLeft);
    expect(inLeft).toBeGreaterThanOrEqual(0);
    expect(outRight).toBeLessThanOrEqual(200);
  });

  it("never overlaps for any fade split, including partial and zero fades", () => {
    for (const [fin, fout] of [[0, 0], [10, 90], [90, 10], [49, 51], [51, 49], [100, 0], [0, 100], [60, 40]]) {
      const p = computeFadeHandlePositions(120, fin, fout, 24, 14);
      expect(p.inRight).toBeLessThanOrEqual(p.outLeft);
      expect(p.inLeft).toBeGreaterThanOrEqual(0);
      expect(p.outRight).toBeLessThanOrEqual(120);
    }
  });

  it("places handles on their boundaries when there is room", () => {
    const p = computeFadeHandlePositions(200, 20, 20, 24, 14);
    expect(p.inCenter).toBe(40);
    expect(p.outCenter).toBe(160);
  });

  it("shrinks the handle when the clip is too narrow for two, and tolerates bad input", () => {
    const narrow = computeFadeHandlePositions(20, 50, 50, 24, 14);
    expect(narrow.handleSize).toBe(10);
    expect(narrow.inRight).toBeLessThanOrEqual(narrow.outLeft);
    const bad = computeFadeHandlePositions(Number.NaN, Number.NaN, Number.NaN, Number.NaN);
    expect(Object.values(bad).every((value) => Number.isFinite(value))).toBe(true);
  });
});

describe("fadeOwnerTouchX", () => {
  const touch = (identifier: number, pageX: number) => ({ identifier, pageX });

  it("follows the finger that grabbed the handle", () => {
    expect(fadeOwnerTouchX("1", { identifier: 1, pageX: 50, changedTouches: [touch(1, 50)] })).toBe(50);
  });

  it("ignores events that only carry another finger", () => {
    expect(fadeOwnerTouchX("1", { identifier: 2, pageX: 300, changedTouches: [touch(2, 300)] })).toBeNull();
    expect(fadeOwnerTouchX("1", { identifier: 2, pageX: 300 })).toBeNull();
  });

  it("picks the owner out of a multi-touch move", () => {
    expect(fadeOwnerTouchX("1", { identifier: 2, pageX: 300, changedTouches: [touch(2, 300), touch(1, 75)] })).toBe(75);
  });

  it("accepts any event when the grant carried no identifier (mouse)", () => {
    expect(fadeOwnerTouchX(null, { pageX: 12 })).toBe(12);
    expect(fadeOwnerTouchX(null, { pageX: Number.NaN })).toBeNull();
  });
});

describe("isFadeOwnerLifted", () => {
  const touch = (identifier: number) => ({ identifier });

  it("is false while the owner is still down", () => {
    expect(isFadeOwnerLifted("1", { touches: [touch(1), touch(2)] })).toBe(false);
  });

  it("is true once only another finger remains", () => {
    expect(isFadeOwnerLifted("1", { touches: [touch(2)] })).toBe(true);
    expect(isFadeOwnerLifted("1", { touches: [] })).toBe(true);
  });

  it("is false when touches are not reported or the grant had no identifier", () => {
    expect(isFadeOwnerLifted("1", {})).toBe(false);
    expect(isFadeOwnerLifted(null, { touches: [touch(2)] })).toBe(false);
  });

  it("drops the second finger's move after the owner lifted (owner-lifts-first sequence)", () => {
    // The second finger's own move would otherwise be attributed by fadeOwnerTouchX only if it were the owner.
    const move = { identifier: 2, pageX: 300, changedTouches: [{ identifier: 2, pageX: 300 }], touches: [touch(2)] };
    expect(isFadeOwnerLifted("1", move)).toBe(true);
    // The terminal release from the second finger carries no owner position; the caller still commits.
    const release = { identifier: 2, pageX: 300, changedTouches: [{ identifier: 2, pageX: 300 }], touches: [] };
    expect(fadeOwnerTouchX("1", release)).toBeNull();
  });
});

describe("fadeDragCommitPatch", () => {
  it("writes only audioFadeIn for a fade-in drag, leaving an undefined audioFadeOut undefined", () => {
    const patch = fadeDragCommitPatch("in", 0, 1.5);
    expect(patch).toEqual({ audioFadeIn: 1.5 });
    const clip: { audioFadeIn?: number; audioFadeOut?: number } = { audioFadeOut: undefined, ...patch };
    expect(clip.audioFadeOut).toBeUndefined();
    expect("audioFadeOut" in (patch ?? {})).toBe(false);
  });

  it("writes only audioFadeOut for a fade-out drag", () => {
    const patch = fadeDragCommitPatch("out", 2, 0.5);
    expect(patch).toEqual({ audioFadeOut: 0.5 });
    expect("audioFadeIn" in (patch ?? {})).toBe(false);
  });

  it("returns null when the dragged side did not change", () => {
    expect(fadeDragCommitPatch("in", 1, 1)).toBeNull();
    expect(fadeDragCommitPatch("out", 0, 0)).toBeNull();
  });
});
