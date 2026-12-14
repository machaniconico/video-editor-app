import { describe, expect, it } from "vitest";

import { contrastRatio, easingGraphColors } from "../lib/editor-layout";
import { sliceKeyframesForSubclip } from "../lib/keyframe-split";
import {
  EASING_CURVE_PRESETS,
  evaluateEasing,
  findEasingCurvePreset,
  interpolateKeyframes,
  sampleEasingCurve,
  sanitizeBezierPoints,
  solveCubicBezier,
  type Keyframe,
} from "../lib/keyframes";

const preset = (id: string) => {
  const found = EASING_CURVE_PRESETS.find((p) => p.id === id);
  if (!found) throw new Error(`missing preset ${id}`);
  return found.bezier;
};

/** Independent reference: invert x(u) by plain bisection, then read y(u). */
function referenceSolve(t: number, [x1, y1, x2, y2]: readonly number[]): number {
  const bez = (a: number, b: number, u: number) => 3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u ** 2 * b + u ** 3;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (bez(x1, x2, mid) < t) lo = mid;
    else hi = mid;
  }
  return bez(y1, y2, (lo + hi) / 2);
}

const kf = (id: string, time: number, value: number, easing: Keyframe["easing"], bezier?: Keyframe["bezier"]): Keyframe => ({
  id,
  time,
  property: "x",
  value,
  easing,
  ...(bezier ? { bezier } : {}),
});

describe("EASING_CURVE_PRESETS", () => {
  it("exposes the nine curated presets with the specified control points", () => {
    expect(EASING_CURVE_PRESETS.map((p) => p.id)).toEqual([
      "linear",
      "ease-in",
      "ease-out",
      "ease-in-out",
      "ease-out-expo",
      "ease-in-out-quint",
      "ease-out-back",
      "ease-in-back",
      "spring-soft",
    ]);
    expect(preset("linear")).toEqual([0, 0, 1, 1]);
    expect(preset("ease-in")).toEqual([0.42, 0, 1, 1]);
    expect(preset("ease-out")).toEqual([0, 0, 0.58, 1]);
    expect(preset("ease-in-out")).toEqual([0.42, 0, 0.58, 1]);
    expect(preset("ease-out-expo")).toEqual([0.16, 1, 0.3, 1]);
    expect(preset("ease-in-out-quint")).toEqual([0.83, 0, 0.17, 1]);
    expect(preset("ease-out-back")).toEqual([0.34, 1.56, 0.64, 1]);
    expect(preset("ease-in-back")).toEqual([0.36, 0, 0.66, -0.56]);
    expect(preset("spring-soft")).toEqual([0.22, 1.28, 0.36, 1]);
  });

  it("keeps every preset within the sanitized range and labelled", () => {
    for (const p of EASING_CURVE_PRESETS) {
      expect(p.label.length).toBeGreaterThan(0);
      expect(sanitizeBezierPoints(p.bezier)).toEqual([...p.bezier]);
    }
  });

  it("maps legacy easings to their preset and custom curves to the matching cubic-bezier preset", () => {
    expect(findEasingCurvePreset("ease-in")?.id).toBe("ease-in");
    expect(findEasingCurvePreset("cubic-bezier", [0.34, 1.56, 0.64, 1])?.id).toBe("ease-out-back");
    expect(findEasingCurvePreset("cubic-bezier", [0.1, 0.2, 0.3, 0.4])).toBeUndefined();
  });
});

describe("sanitizeBezierPoints", () => {
  it("passes valid points through unchanged", () => {
    expect(sanitizeBezierPoints([0.25, 0.1, 0.25, 1])).toEqual([0.25, 0.1, 0.25, 1]);
  });

  it("clamps x to [0, 1] and y to [-1, 2]", () => {
    expect(sanitizeBezierPoints([-0.5, -5, 3, 9])).toEqual([0, -1, 1, 2]);
    expect(sanitizeBezierPoints([2, 1, -1, -2])).toEqual([1, 1, 0, -1]);
  });

  it("replaces NaN / Infinity / non-number entries with linear defaults per component", () => {
    expect(sanitizeBezierPoints([NaN, NaN, NaN, NaN])).toEqual([0, 0, 1, 1]);
    expect(sanitizeBezierPoints([Infinity, -Infinity, Infinity, -Infinity])).toEqual([0, 0, 1, 1]);
    expect(sanitizeBezierPoints(["0.5", null, undefined, {}])).toEqual([0, 0, 1, 1]);
    expect(sanitizeBezierPoints([0.4, NaN, 0.6, 1.5])).toEqual([0.4, 0, 0.6, 1.5]);
  });

  it("returns linear for non-array or too-short input and never aliases the default", () => {
    for (const bad of [undefined, null, 5, "0,0,1,1", {}, [], [0.1, 0.2, 0.3]]) {
      expect(sanitizeBezierPoints(bad)).toEqual([0, 0, 1, 1]);
    }
    const a = sanitizeBezierPoints(undefined);
    a[0] = 0.9;
    expect(sanitizeBezierPoints(undefined)).toEqual([0, 0, 1, 1]);
  });
});

describe("solveCubicBezier", () => {
  it("is exactly 0 at t <= 0 and exactly 1 at t >= 1", () => {
    for (const p of EASING_CURVE_PRESETS) {
      const [x1, y1, x2, y2] = p.bezier;
      expect(solveCubicBezier(0, x1, y1, x2, y2)).toBe(0);
      expect(solveCubicBezier(1, x1, y1, x2, y2)).toBe(1);
    }
  });

  it("clamps t outside [0, 1]", () => {
    expect(solveCubicBezier(-3, 0.42, 0, 0.58, 1)).toBe(0);
    expect(solveCubicBezier(7, 0.42, 0, 0.58, 1)).toBe(1);
    expect(solveCubicBezier(-0.0001, 0.34, 1.56, 0.64, 1)).toBe(0);
    expect(solveCubicBezier(1.0001, 0.34, 1.56, 0.64, 1)).toBe(1);
  });

  it("handles NaN and infinite inputs without throwing or returning NaN", () => {
    expect(solveCubicBezier(NaN, 0.42, 0, 0.58, 1)).toBe(0);
    expect(solveCubicBezier(Infinity, 0.42, 0, 0.58, 1)).toBe(1);
    expect(solveCubicBezier(-Infinity, 0.42, 0, 0.58, 1)).toBe(0);
    for (const t of [0.1, 0.5, 0.9]) {
      expect(Number.isFinite(solveCubicBezier(t, NaN, NaN, Infinity, -Infinity))).toBe(true);
      // Falls back to the linear curve.
      expect(solveCubicBezier(t, NaN, NaN, NaN, NaN)).toBeCloseTo(t, 6);
    }
  });

  it("is the identity for the linear curve [0, 0, 1, 1]", () => {
    for (let i = 0; i <= 100; i++) {
      const t = i / 100;
      expect(solveCubicBezier(t, 0, 0, 1, 1)).toBeCloseTo(t, 6);
    }
  });

  it("is symmetric for ease-in-out (t = 0.5 -> 0.5)", () => {
    expect(solveCubicBezier(0.5, 0.42, 0, 0.58, 1)).toBeCloseTo(0.5, 6);
    expect(solveCubicBezier(0.5, 0.83, 0, 0.17, 1)).toBeCloseTo(0.5, 6);
    for (const t of [0.1, 0.25, 0.4]) {
      const low = solveCubicBezier(t, 0.42, 0, 0.58, 1);
      const high = solveCubicBezier(1 - t, 0.42, 0, 0.58, 1);
      expect(low + high).toBeCloseTo(1, 6);
    }
  });

  it("overshoots above 1 mid-curve for ease-out-back", () => {
    const [x1, y1, x2, y2] = preset("ease-out-back");
    let max = 0;
    for (let i = 1; i < 100; i++) max = Math.max(max, solveCubicBezier(i / 100, x1, y1, x2, y2));
    expect(max).toBeGreaterThan(1.05);
    expect(solveCubicBezier(0.6, x1, y1, x2, y2)).toBeGreaterThan(1);
  });

  it("dips below 0 mid-curve for ease-in-back (anticipation)", () => {
    const [x1, y1, x2, y2] = preset("ease-in-back");
    let min = 0;
    for (let i = 1; i < 100; i++) min = Math.min(min, solveCubicBezier(i / 100, x1, y1, x2, y2));
    expect(min).toBeLessThan(-0.05);
    expect(solveCubicBezier(0.3, x1, y1, x2, y2)).toBeLessThan(0);
  });

  it("matches an independent bisection reference (<= 1e-7) across every preset", () => {
    for (const p of EASING_CURVE_PRESETS) {
      for (let i = 1; i < 200; i++) {
        const t = i / 200;
        const [x1, y1, x2, y2] = p.bezier;
        expect(Math.abs(solveCubicBezier(t, x1, y1, x2, y2) - referenceSolve(t, p.bezier))).toBeLessThanOrEqual(1e-7);
      }
    }
  });

  describe("degenerate / flat-tangent corners", () => {
    const corners: [string, number, number, number, number][] = [
      ["x1 = 0, x2 = 0 (cubic x, flat start)", 0, 0, 0, 1],
      ["x1 = 1, x2 = 1 (flat end)", 1, 0, 1, 1],
      ["x1 = 0.5, x2 = 0.5", 0.5, 0, 0.5, 1],
      ["x1 = 0, x2 = 1 (flat at both ends)", 0, 0.3, 1, 0.7],
      ["x1 = 0, x2 = 0 with overshoot", 0, 1.8, 0, -0.5],
      ["x1 = 1, x2 = 1 with overshoot", 1, -0.5, 1, 1.8],
    ];
    for (const [name, x1, y1, x2, y2] of corners) {
      it(`${name} stays finite, bounded, and matches the reference`, () => {
        let previousX = -1;
        for (let i = 0; i <= 200; i++) {
          const t = i / 200;
          const y = solveCubicBezier(t, x1, y1, x2, y2);
          expect(Number.isFinite(y)).toBe(true);
          expect(y).toBeGreaterThanOrEqual(-1.5);
          expect(y).toBeLessThanOrEqual(2.5);
          // Endpoints are pinned exactly (the double-precision reference itself drifts there when x(u) is flat).
          if (i > 0 && i < 200) expect(Math.abs(y - referenceSolve(t, [x1, y1, x2, y2]))).toBeLessThanOrEqual(1e-6);
          else expect(y).toBe(i === 0 ? 0 : 1);
          expect(t).toBeGreaterThan(previousX);
          previousX = t;
        }
      });
    }

    it("x1 = x2 = 0 with y(u) = u follows x = u^3 exactly", () => {
      // x(u) = u^3, y(u) = u (control y = 1/3, 2/3)  =>  y = cbrt(t)
      for (const t of [0.001, 0.05, 0.3, 0.8]) {
        expect(solveCubicBezier(t, 0, 1 / 3, 0, 2 / 3)).toBeCloseTo(Math.cbrt(t), 5);
      }
    });
  });
});

describe("evaluateEasing", () => {
  it("keeps the exact legacy quadratic formulas", () => {
    for (const t of [0, 0.1, 0.25, 0.5, 0.75, 1]) {
      expect(evaluateEasing(t, "linear")).toBe(t);
      expect(evaluateEasing(t, "ease-in")).toBe(t * t);
      expect(evaluateEasing(t, "ease-out")).toBe(t * (2 - t));
      expect(evaluateEasing(t, "ease-in-out")).toBe(t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t);
    }
  });

  it("falls back to linear for a cubic-bezier without (or with broken) points", () => {
    expect(evaluateEasing(0.3, "cubic-bezier")).toBeCloseTo(0.3, 6);
    expect(evaluateEasing(0.3, "cubic-bezier", [NaN, 1, 2])).toBeCloseTo(0.3, 6);
  });

  it("treats unknown easing strings as linear and clamps t", () => {
    expect(evaluateEasing(0.4, "bogus" as never)).toBe(0.4);
    expect(evaluateEasing(-1, "ease-in")).toBe(0);
    expect(evaluateEasing(2, "ease-out")).toBe(1);
    expect(evaluateEasing(NaN, "cubic-bezier", [0.3, 0.3, 0.7, 0.7])).toBe(0);
  });
});

describe("interpolateKeyframes", () => {
  const legacyFormulas = {
    linear: (t: number) => t,
    "ease-in": (t: number) => t * t,
    "ease-out": (t: number) => t * (2 - t),
    "ease-in-out": (t: number) => (t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t),
  } as const;

  it("is backwards compatible for all four legacy easings", () => {
    for (const easing of Object.keys(legacyFormulas) as (keyof typeof legacyFormulas)[]) {
      const frames = [kf("a", 0, 10, "linear"), kf("b", 2, 110, easing)];
      for (const time of [0.2, 0.5, 1, 1.5, 1.9]) {
        const expected = 10 + 100 * legacyFormulas[easing](time / 2);
        expect(interpolateKeyframes(frames, "x", time)).toBe(expected);
      }
    }
  });

  it("holds the first / last value outside the keyframe range and defaults when empty", () => {
    const frames = [kf("a", 1, 20, "linear"), kf("b", 3, 80, "cubic-bezier", [0.2, 0.4, 0.8, 0.6])];
    expect(interpolateKeyframes(frames, "x", 0)).toBe(20);
    expect(interpolateKeyframes(frames, "x", 9)).toBe(80);
    expect(interpolateKeyframes([], "scale", 1)).toBe(100);
  });

  it("interpolates cubic-bezier segments with the destination keyframe's curve", () => {
    const [x1, y1, x2, y2] = preset("ease-out-expo");
    const frames = [kf("a", 0, 0, "linear"), kf("b", 4, 100, "cubic-bezier", [x1, y1, x2, y2])];
    for (const time of [0.4, 1, 2, 3.2]) {
      const expected = 100 * solveCubicBezier(time / 4, x1, y1, x2, y2);
      expect(interpolateKeyframes(frames, "x", time)).toBeCloseTo(expected, 9);
    }
    // Punch-in: well over half-way after a quarter of the time.
    expect(interpolateKeyframes(frames, "x", 1)).toBeGreaterThan(70);
  });

  it("overshoots the target value with ease-out-back", () => {
    const frames = [kf("a", 0, 0, "linear"), kf("b", 1, 100, "cubic-bezier", [...preset("ease-out-back")])];
    let max = 0;
    for (let i = 1; i < 100; i++) max = Math.max(max, interpolateKeyframes(frames, "x", i / 100));
    expect(max).toBeGreaterThan(105);
    expect(interpolateKeyframes(frames, "x", 1)).toBe(100);
  });

  it("treats a cubic-bezier keyframe without bezier data as linear", () => {
    const frames = [kf("a", 0, 0, "linear"), kf("b", 2, 100, "cubic-bezier")];
    expect(interpolateKeyframes(frames, "x", 0.5)).toBeCloseTo(25, 6);
  });

  it("never returns NaN for duplicate-time keyframes", () => {
    const frames = [
      kf("a", 0, 0, "linear"),
      kf("b", 1, 40, "cubic-bezier", [0.34, 1.56, 0.64, 1]),
      kf("c", 1, 90, "cubic-bezier", [0.34, 1.56, 0.64, 1]),
      kf("d", 2, 10, "ease-in"),
    ];
    for (const time of [0, 0.5, 0.999, 1, 1.001, 1.5, 2, 3]) {
      expect(Number.isFinite(interpolateKeyframes(frames, "x", time))).toBe(true);
    }
    expect(interpolateKeyframes(frames, "x", 1)).toBe(40);

    const pair = [kf("a", 1, 10, "linear"), kf("b", 1, 70, "cubic-bezier", [0.2, 0.2, 0.8, 0.8])];
    for (const time of [0.5, 1, 1.5]) {
      expect(Number.isFinite(interpolateKeyframes(pair, "x", time))).toBe(true);
    }
  });
});

describe("sampleEasingCurve", () => {
  it("returns steps + 1 points with x strictly increasing from 0 to 1", () => {
    for (const easing of ["linear", "ease-in", "ease-out", "ease-in-out", "cubic-bezier"] as const) {
      const points = sampleEasingCurve(easing, [0.34, 1.56, 0.64, 1], 24);
      expect(points).toHaveLength(25);
      expect(points[0]).toEqual({ x: 0, y: 0 });
      expect(points[24]).toEqual({ x: 1, y: 1 });
      for (let i = 1; i < points.length; i++) expect(points[i].x).toBeGreaterThan(points[i - 1].x);
    }
  });

  it("defaults to 32 steps and clamps steps to [2, 120]", () => {
    expect(sampleEasingCurve("linear")).toHaveLength(33);
    expect(sampleEasingCurve("linear", undefined, 0)).toHaveLength(3);
    expect(sampleEasingCurve("linear", undefined, -10)).toHaveLength(3);
    expect(sampleEasingCurve("linear", undefined, 1000)).toHaveLength(121);
    expect(sampleEasingCurve("linear", undefined, NaN)).toHaveLength(33);
    expect(sampleEasingCurve("linear", undefined, Infinity)).toHaveLength(33);
  });

  it("is deterministic and plots the real legacy formulas", () => {
    expect(sampleEasingCurve("ease-in", undefined, 10)).toEqual(sampleEasingCurve("ease-in", undefined, 10));
    for (const { x, y } of sampleEasingCurve("ease-in", undefined, 10)) expect(y).toBe(x * x);
  });

  it("exposes overshoot and anticipation in the sampled y range", () => {
    const over = sampleEasingCurve("cubic-bezier", preset("ease-out-back"), 60).map((p) => p.y);
    const anticipation = sampleEasingCurve("cubic-bezier", preset("ease-in-back"), 60).map((p) => p.y);
    expect(Math.max(...over)).toBeGreaterThan(1);
    expect(Math.min(...anticipation)).toBeLessThan(0);
    expect(over.every(Number.isFinite)).toBe(true);
  });
});

describe("keyframe split with cubic-bezier", () => {
  const bezier: [number, number, number, number] = [0.34, 1.56, 0.64, 1];

  it("keeps bezier on keyframes that survive an uncut segment", () => {
    const frames = [
      kf("a", 0, 0, "linear"),
      kf("b", 2, 100, "cubic-bezier", bezier),
      kf("c", 4, 50, "linear"),
    ];
    const sliced = sliceKeyframesForSubclip(frames, 0, 3)!;
    const kept = sliced.find((frame) => frame.value === 100)!;
    expect(kept.easing).toBe("cubic-bezier");
    expect(kept.bezier).toEqual(bezier);
  });

  it("reproduces the original curve (including overshoot) across a cut segment, bezier only on cubic-bezier frames", () => {
    const frames = [kf("a", 0, 0, "linear"), kf("b", 4, 100, "cubic-bezier", bezier)];
    const sliced = sliceKeyframesForSubclip(frames, 1, 2)!;
    for (const frame of sliced) {
      if (frame.easing === "linear") expect(frame.bezier).toBeUndefined();
      else expect(frame.bezier).toHaveLength(4);
    }
    let worst = 0;
    for (let i = 0; i <= 40; i++) {
      const local = (i / 40) * 2;
      const original = interpolateKeyframes(frames, "x", 1 + local);
      worst = Math.max(worst, Math.abs(interpolateKeyframes(sliced, "x", local) - original));
    }
    expect(worst).toBeLessThan(0.01);
  });
});

describe("review blocker regressions (2B)", () => {
  const worstSplitError = (frames: Keyframe[], offset: number, duration: number, step: number) => {
    const sliced = sliceKeyframesForSubclip(frames, offset, duration)!;
    let worst = 0;
    for (let local = 0; local <= duration + 1e-9; local += step) {
      const t = Math.min(local, duration);
      worst = Math.max(worst, Math.abs(interpolateKeyframes(sliced, "x", t) - interpolateKeyframes(frames, "x", offset + t)));
    }
    return { worst, sliced };
  };

  it("B1: steep bezier [0,1,0,1] split at 3s stays within 0.01 of the original, including at 1/60s", () => {
    const frames = [kf("a", 0, 0, "linear"), kf("b", 4, 100, "cubic-bezier", [0, 1, 0, 1])];
    const sliced = sliceKeyframesForSubclip(frames, 3, 1)!;
    const at = (t: number) => Math.abs(interpolateKeyframes(sliced, "x", t) - interpolateKeyframes(frames, "x", 3 + t));
    expect(at(1 / 60)).toBeLessThan(0.01);
    expect(worstSplitError(frames, 3, 1, 1 / 60).worst).toBeLessThan(0.01);
    // The tail piece [0, 3s] is exact too.
    expect(worstSplitError(frames, 0, 3, 1 / 60).worst).toBeLessThan(0.01);
    // And a piece cut on both sides.
    expect(worstSplitError(frames, 1, 2, 1 / 60).worst).toBeLessThan(0.01);
  });

  it("B1: every preset curve stays within 0.05 on left, right and middle cuts (exact or adaptive fallback)", () => {
    for (const p of EASING_CURVE_PRESETS.filter((entry) => entry.easing === "cubic-bezier")) {
      const frames = [kf("a", 0, 0, "linear"), kf("b", 4, 100, "cubic-bezier", [...p.bezier])];
      for (const [offset, duration] of [[1, 3], [0, 2.5], [1, 2], [2.9, 0.5]] as const) {
        expect(worstSplitError(frames, offset, duration, 1 / 60).worst, `${p.id} ${offset}+${duration}`).toBeLessThan(0.05);
      }
    }
  });

  it("B1: falls back to adaptive sampling (< 0.05) when rescaling is ill-conditioned", () => {
    // Overshoot curve cut around its flat peak: the sub-segment value change is ~0, so the rescale is skipped.
    const frames = [kf("a", 0, 0, "linear"), kf("b", 4, 100, "cubic-bezier", [0.34, 1.56, 0.64, 1])];
    for (const [offset, duration] of [[0.5, 3.5], [1.2, 1], [1.6, 0.4], [2, 1.5]] as const) {
      const { worst, sliced } = worstSplitError(frames, offset, duration, 1 / 120);
      expect(worst).toBeLessThan(0.05);
      expect(sliced.length).toBeLessThan(80);
    }
  });

  it("B2: solveCubicBezier converges on the parameter where x(u) = u^3 is flat", () => {
    expect(Math.abs(solveCubicBezier(1e-13, 0, 1 / 3, 0, 2 / 3) - Math.cbrt(1e-13))).toBeLessThan(1e-9);
    for (const t of [1e-12, 1e-9, 1e-6, 1e-3, 0.3]) {
      expect(Math.abs(solveCubicBezier(t, 0, 1 / 3, 0, 2 / 3) - Math.cbrt(t))).toBeLessThan(1e-9);
    }
  });

  it("B3: easing graph curve, end dots and handles reach 4.5:1 against the canvas in both themes", () => {
    const themes = {
      light: { surface: "#16162A", foreground: "#F5F5F7", muted: "#8A8A9A", primary: "#6C5CE7", warning: "#FFB800" },
      dark: { surface: "#16162A", foreground: "#F5F5F7", muted: "#9BA1A6", primary: "#A29BFE", warning: "#FBBF24" },
    };
    for (const [name, palette] of Object.entries(themes)) {
      const { background, curve, handle } = easingGraphColors(palette);
      expect(contrastRatio(curve, background), `${name} curve`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(handle, background), `${name} handle`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("review blocker regressions (2B round 2)", () => {
  it("B1: ease-in-out-quint x -100→100 over 4s split at 1.3s stays within 0.01 across the right piece", () => {
    const frames = [kf("a", 0, -100, "linear"), kf("b", 4, 100, "cubic-bezier", [0.83, 0, 0.17, 1])];
    const offset = 1.3;
    const duration = 4 - offset;
    const sliced = sliceKeyframesForSubclip(frames, offset, duration)!;
    const at = (t: number) => interpolateKeyframes(sliced, "x", t);
    expect(Math.abs(at(0.6) - interpolateKeyframes(frames, "x", offset + 0.6))).toBeLessThan(0.01);
    expect(interpolateKeyframes(frames, "x", offset + 0.6)).toBeCloseTo(-26.59975, 5);
    expect(Math.abs(at(0.6) - -26.59975)).toBeLessThan(0.01);
    let worst = 0;
    for (let i = 0; i <= 2700; i++) {
      const t = (duration * i) / 2700;
      worst = Math.max(worst, Math.abs(at(t) - interpolateKeyframes(frames, "x", offset + t)));
    }
    expect(worst).toBeLessThan(0.01);
    // The left piece [0, 1.3s] as well.
    const left = sliceKeyframesForSubclip(frames, 0, offset)!;
    let worstLeft = 0;
    for (let i = 0; i <= 1300; i++) {
      const t = (offset * i) / 1300;
      worstLeft = Math.max(worstLeft, Math.abs(interpolateKeyframes(left, "x", t) - interpolateKeyframes(frames, "x", t)));
    }
    expect(worstLeft).toBeLessThan(0.01);
  });

  it("B2: solveCubicBezier at the horizontal inflection x1=1, x2=0 resolves t=0.5 exactly", () => {
    expect(Math.abs(solveCubicBezier(0.5, 1, 0, 0, 1) - 0.5)).toBeLessThan(1e-11);
    for (const t of [0.49, 0.499, 0.4999, 0.5001, 0.501, 0.51]) {
      const y = solveCubicBezier(t, 1, 0, 0, 1);
      expect(Math.abs(y - referenceSolve(t, [1, 0, 0, 1]))).toBeLessThan(1e-9);
    }
  });
});
