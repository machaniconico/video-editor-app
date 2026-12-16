import type { ClipMask, MaskKeyframe } from "./editor-context";
import {
  interpolateKeyframes,
  sanitizeBezierPoints,
  solveBezierParameter,
  type Keyframe,
  type KeyframeProperty,
} from "./keyframes";
import { maskStateAt, MAX_MASK_KEYFRAMES, normalizeMasks } from "./render-plan/mask";

const TIME_EPSILON = 1e-9;
const MAX_SAMPLE_ERROR = 0.09;
const MAX_SAMPLE_STEPS = 2048;
// Second-derivative bound of the legacy (quadratic) eased progress curves.
const LEGACY_CURVATURE = 4;
// cubic-bezier segments are re-expressed exactly (De Casteljau). When that is impossible the segment is
// sampled adaptively: worst chord deviation first, until every chord is within this value error. Deviation is
// probed at 1/4, 1/2 and 3/4 of each interval so an inflection sitting on the midpoint cannot hide it.
const BEZIER_CHORD_TOLERANCE = 0.005;
const ADAPTIVE_SEED_INTERVALS = 16;
const ADAPTIVE_MAX_POINTS = 256;
const ADAPTIVE_MAX_DEPTH = 10;
// Below this value change (or normalized extent) rescaling the sub-curve would divide by ~0.
const MIN_VALUE_DELTA = 1e-6;
const MIN_EXTENT = 1e-9;
const RANGE_SLACK = 1e-9;

/** Blossom (polar form) of a cubic Bezier: de Casteljau with a different parameter per level. */
function blossom(p: readonly number[], a: number, b: number, c: number): number {
  const lerp = (from: number, to: number, t: number) => from + (to - from) * t;
  const q0 = lerp(p[0], p[1], a);
  const q1 = lerp(p[1], p[2], a);
  const q2 = lerp(p[2], p[3], a);
  return lerp(lerp(q0, q1, b), lerp(q1, q2, b), c);
}

/** Control points of the Bezier restricted to the parameter range [ua, ub]. */
function subCurve(p: readonly number[], ua: number, ub: number): [number, number, number, number] {
  return [blossom(p, ua, ua, ua), blossom(p, ua, ua, ub), blossom(p, ua, ub, ub), blossom(p, ub, ub, ub)];
}

/**
 * Exact control points for the part of a cubic-bezier segment between two absolute times, normalized to
 * the sub-segment's own [0, 1] time and value range. Undefined when the rescaled points would be
 * ill-conditioned or outside what `sanitizeBezierPoints` accepts (flat peaks, extreme overshoot).
 */
function exactSubBezier(
  [startFrame, endFrame]: [Keyframe, Keyframe],
  fromTime: number,
  toTime: number,
): [number, number, number, number] | undefined {
  const span = endFrame.time - startFrame.time;
  if (!(span > 0)) return undefined;
  const [x1, y1, x2, y2] = sanitizeBezierPoints(endFrame.bezier);
  const fromFraction = Math.min(1, Math.max(0, (fromTime - startFrame.time) / span));
  const toFraction = Math.min(1, Math.max(0, (toTime - startFrame.time) / span));
  const ua = solveBezierParameter(fromFraction, x1, x2);
  const ub = solveBezierParameter(toFraction, x1, x2);
  const px = subCurve([0, x1, x2, 1], ua, ub);
  const py = subCurve([0, y1, y2, 1], ua, ub);
  const dx = px[3] - px[0];
  const dy = py[3] - py[0];
  if (!(dx > MIN_EXTENT) || !(Math.abs(dy) > MIN_EXTENT)) return undefined;
  if (!(Math.abs(dy * (endFrame.value - startFrame.value)) >= MIN_VALUE_DELTA)) return undefined;

  const nx1 = (px[1] - px[0]) / dx;
  const nx2 = (px[2] - px[0]) / dx;
  const ny1 = (py[1] - py[0]) / dy;
  const ny2 = (py[2] - py[0]) / dy;
  const inRange = (value: number, min: number, max: number) =>
    value >= min - RANGE_SLACK && value <= max + RANGE_SLACK;
  if (!inRange(nx1, 0, 1) || !inRange(nx2, 0, 1) || !inRange(ny1, -1, 2) || !inRange(ny2, -1, 2)) return undefined;
  return [
    Math.min(1, Math.max(0, nx1)),
    Math.min(2, Math.max(-1, ny1)),
    Math.min(1, Math.max(0, nx2)),
    Math.min(2, Math.max(-1, ny2)),
  ];
}

/**
 * Interior sample times (strictly between `from` and `to`) that keep linear interpolation within
 * BEZIER_CHORD_TOLERANCE of `valueAt`: a uniform seed, then the interval whose midpoint strays furthest
 * from its chord is halved until all are within tolerance or the point budget is spent.
 */
function adaptiveSampleTimes(valueAt: (time: number) => number, from: number, to: number): number[] {
  type Interval = { a: number; b: number; va: number; vb: number; mid: number; vmid: number; deviation: number; depth: number };
  const make = (a: number, va: number, b: number, vb: number, depth: number): Interval => {
    const mid = (a + b) / 2;
    const vmid = valueAt(mid);
    const chordDeviation = (fraction: number) => Math.abs(valueAt(a + (b - a) * fraction) - (va + (vb - va) * fraction));
    const deviation = Math.max(Math.abs(vmid - (va + vb) / 2), chordDeviation(0.25), chordDeviation(0.75));
    return { a, b, va, vb, mid, vmid, deviation, depth };
  };
  const times: number[] = [];
  let intervals: Interval[] = [];
  let previousTime = from;
  let previousValue = valueAt(from);
  for (let i = 1; i <= ADAPTIVE_SEED_INTERVALS; i++) {
    const time = i === ADAPTIVE_SEED_INTERVALS ? to : from + ((to - from) * i) / ADAPTIVE_SEED_INTERVALS;
    const value = valueAt(time);
    intervals.push(make(previousTime, previousValue, time, value, 0));
    if (i < ADAPTIVE_SEED_INTERVALS) times.push(time);
    previousTime = time;
    previousValue = value;
  }
  while (times.length < ADAPTIVE_MAX_POINTS) {
    let worst = -1;
    for (let i = 0; i < intervals.length; i++) {
      if (intervals[i].depth >= ADAPTIVE_MAX_DEPTH) continue;
      if (worst === -1 || intervals[i].deviation > intervals[worst].deviation) worst = i;
    }
    if (worst === -1 || !(intervals[worst].deviation > BEZIER_CHORD_TOLERANCE)) break;
    const { a, b, va, vb, mid, vmid, depth } = intervals[worst];
    times.push(mid);
    intervals = [
      ...intervals.slice(0, worst),
      make(a, va, mid, vmid, depth + 1),
      make(mid, vmid, b, vb, depth + 1),
      ...intervals.slice(worst + 1),
    ];
  }
  return times.sort((x, y) => x - y);
}

export function sliceKeyframesForSubclip(
  keyframes: readonly Keyframe[] | undefined,
  subStartOffsetSec: number,
  subDurationSec: number,
  idPrefix?: string,
): Keyframe[] | undefined {
  const end = subStartOffsetSec + subDurationSec;
  if (!keyframes?.length || !Number.isFinite(subStartOffsetSec) ||
      !Number.isFinite(end) || subStartOffsetSec < 0 || subDurationSec < 0) return undefined;

  const byProperty = new Map<KeyframeProperty, Keyframe[]>();
  for (const keyframe of keyframes) {
    if (!Number.isFinite(keyframe.time) || !Number.isFinite(keyframe.value)) continue;
    const group = byProperty.get(keyframe.property);
    if (group) group.push(keyframe);
    else byProperty.set(keyframe.property, [keyframe]);
  }

  const sliced: Keyframe[] = [];
  const usedIds = new Set(keyframes.map(({ id }) => id));
  const uniqueId = (base: string): string => {
    let id = base;
    let suffix = 2;
    while (usedIds.has(id)) id = `${base}-${suffix++}`;
    usedIds.add(id);
    return id;
  };
  for (const [property, group] of byProperty) {
    group.sort((a, b) => a.time - b.time);
    const first = group[0];
    const last = group[group.length - 1];
    if (last.time < subStartOffsetSec || first.time > end) {
      sliced.push({
        id: uniqueId(`${first.id}-hold`),
        time: 0,
        property,
        value: interpolateKeyframes(group, property, subStartOffsetSec),
        easing: "linear",
      });
      continue;
    }

    const boundary = (time: number, rebasedTime: number): {
      frame: Keyframe;
      easedSegment?: [Keyframe, Keyframe];
    } | undefined => {
      const nextIndex = group.findIndex((keyframe) => keyframe.time >= time);
      if (nextIndex === -1) return undefined;
      const next = group[nextIndex];
      if (next.time === time) return { frame: { ...next, time: rebasedTime } };
      if (nextIndex === 0) return undefined;

      return {
        frame: {
          id: uniqueId(`${next.id}-boundary`),
          time: rebasedTime,
          property,
          value: interpolateKeyframes(group, property, time),
          easing: "linear",
        },
        easedSegment: next.easing === "linear" ? undefined : [group[nextIndex - 1], next],
      };
    };

    const left = boundary(subStartOffsetSec, 0);
    const right = boundary(end, subDurationSec);
    const leftDestination = left?.easedSegment?.[1];
    const rightSource = right?.easedSegment?.[0];
    const retained: Keyframe[] = left ? [left.frame] : [];
    for (const keyframe of group) {
      if (keyframe.time <= subStartOffsetSec || keyframe.time >= end) continue;
      const time = keyframe.time - subStartOffsetSec;
      const previous = retained[retained.length - 1];
      if (keyframe !== leftDestination && keyframe !== rightSource) {
        if (previous && time - previous.time <= TIME_EPSILON) continue;
        if (right && subDurationSec - time <= TIME_EPSILON) continue;
      }
      retained.push({ ...keyframe, time });
    }
    const lastRetained = retained[retained.length - 1];
    const rightTolerance = rightSource || leftDestination?.time === end ? 0 : TIME_EPSILON;
    if (right && (!lastRetained || subDurationSec - lastRetained.time > rightTolerance)) {
      retained.push(right.frame);
    }
    for (let index = 0; index < retained.length; index++) {
      const current = retained[index];
      // Easing belongs to the destination frame. Only replace it on intervals cut by a boundary.
      const segment = (index === 1 ? left?.easedSegment : undefined)
        ?? (index > 0 && current === right?.frame ? right.easedSegment : undefined);
      if (!segment) {
        sliced.push(current);
        continue;
      }

      const [originalStart, originalEnd] = segment;
      const start = retained[index - 1].time;
      const span = current.time - start;
      const { bezier: _bezier, ...linearFrame } = current;
      const valueAt = (time: number) => interpolateKeyframes(segment, property, subStartOffsetSec + time);

      if (originalEnd.easing === "cubic-bezier") {
        // Keep the curve exact: the sub-segment is itself a cubic Bezier.
        const exact = exactSubBezier(segment, subStartOffsetSec + start, subStartOffsetSec + current.time);
        if (exact) {
          sliced.push({ ...linearFrame, easing: "cubic-bezier", bezier: exact });
          continue;
        }
        adaptiveSampleTimes(valueAt, start, current.time).forEach((time, step) => {
          sliced.push({
            id: uniqueId(`${current.id}-sample-${step + 1}`),
            time,
            property,
            value: valueAt(time),
            easing: "linear",
          });
        });
        sliced.push({ ...linearFrame, easing: "linear" });
        continue;
      }

      const fraction = span / (originalEnd.time - originalStart.time);
      // Linear interpolation error is bounded by curvature / 8 times the value change times the squared
      // normalized step size (legacy easings: curvature <= 4, so half the value change).
      const delta = Math.abs(originalEnd.value - originalStart.value);
      // Bound the work for imported values far outside the editor's property ranges.
      const steps = Math.min(MAX_SAMPLE_STEPS, Math.max(32,
        Math.ceil(fraction * Math.sqrt((LEGACY_CURVATURE / 8) * delta / MAX_SAMPLE_ERROR)),
      ));
      for (let step = 1; step < steps; step++) {
        const time = start + span * (step / steps);
        sliced.push({
          id: uniqueId(`${current.id}-sample-${step}`),
          time,
          property,
          value: valueAt(time),
          easing: "linear",
        });
      }
      sliced.push({ ...linearFrame, easing: "linear" });
    }
  }

  if (sliced.length === 0) return undefined;
  sliced.sort((a, b) => a.time - b.time);
  return idPrefix === undefined ? sliced : sliced.map((keyframe, index) => ({
    ...keyframe,
    id: `${idPrefix}-keyframe-${index}`,
  }));
}

const MASK_SAMPLE_ERROR = 0.149;

export function sliceMaskKeyframesForSubclip(
  keyframes: readonly MaskKeyframe[] | undefined,
  subStartOffsetSec: number,
  subDurationSec: number,
  idPrefix = "mask",
): MaskKeyframe[] | undefined {
  const start = subStartOffsetSec;
  const end = start + subDurationSec;
  if (!keyframes?.length || !Number.isFinite(start) || !Number.isFinite(end) ||
      start < 0 || subDurationSec < 0) return undefined;

  // Normalization and interpolation depend on the keyframes alone when the mask is animated.
  const [mask] = normalizeMasks([{
    shape: "rectangle", x: 0, y: 0, width: 0, height: 0, feather: 0, keyframes,
  }], { offset: 0 }) ?? [];
  if (!mask || mask.shape === "custom" || !mask.keyframes?.length) return undefined;

  const keys = mask.keyframes;
  const stateAt = (time: number) => maskStateAt(mask, time);
  const first = keys[0].t;
  const last = keys[keys.length - 1].t;
  if (last < start || first > end) {
    return [{ ...stateAt(start), id: `${idPrefix}-keyframe-0`, time: 0, easing: "linear" }];
  }

  const from = Math.max(start, first);
  const to = Math.min(end, last);
  const times = [from];
  for (const { t } of keys) {
    if (from < t && t < to) times.push(t);
  }
  if (from < to) times.push(to);
  // An oversized input still keeps both endpoints and an evenly spaced subset by keyframe index.
  const retained = times.length <= MAX_MASK_KEYFRAMES ? times : Array.from(
    { length: MAX_MASK_KEYFRAMES },
    (_, index) => times[Math.round(index * (times.length - 1) / (MAX_MASK_KEYFRAMES - 1))],
  );
  const toLocalTime = (time: number) => time === end && time !== start ? subDurationSec : time - start;
  const sliced: MaskKeyframe[] = [];
  const append = (time: number, easing: MaskKeyframe["easing"]) => {
    sliced.push({
      ...stateAt(time), id: `${idPrefix}-keyframe-${sliced.length}`, time: toLocalTime(time), easing,
    });
  };

  let next = keys.findIndex(({ t }) => t >= from);
  append(from, keys[next].t === from ? keys[next].ease : "linear");
  const segments = retained.slice(1).map((right, index) => {
    const left = retained[index];
    while (keys[next].t < right) next++;
    const a = keys[next - 1];
    const b = keys[next];
    const intact = a.t === left && b.t === right;
    const easing = intact ? b.ease : "linear";
    let error = 0;
    if (!intact && a.t <= left && b.ease !== "linear") {
      const delta = Math.max(
        Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width),
        Math.abs(a.height - b.height), Math.abs(a.rotation - b.rotation),
      );
      const fraction = (right - left) / (b.t - a.t);
      // Chord error is bounded by curvature / 8 times the change and squared normalized span.
      const curvature = b.ease === "ease-in-out" ? LEGACY_CURVATURE : 2;
      error = (curvature / 8) * delta * fraction ** 2;
    }
    return { left, right, easing, error, steps: 1 };
  });

  // Keep the original frames first. Share the remaining budget between the cut segments,
  // adding a step to the segment with the largest remaining error bound.
  const cuts = segments.filter(({ error }) => error > MASK_SAMPLE_ERROR);
  for (let budget = MAX_MASK_KEYFRAMES - retained.length; budget > 0; budget--) {
    let worst = MASK_SAMPLE_ERROR;
    let cut: (typeof cuts)[number] | undefined;
    for (const segment of cuts) {
      const error = segment.error / segment.steps ** 2;
      if (error > worst) {
        cut = segment;
        worst = error;
      }
    }
    if (!cut) break;
    cut.steps++;
  }
  for (const { left, right, easing, steps } of segments) {
    for (let step = 1; step < steps; step++) {
      const time = left + (right - left) * (step / steps);
      const local = toLocalTime(time);
      if (local > sliced[sliced.length - 1].time && local < toLocalTime(right)) {
        append(time, "linear");
      }
    }
    append(right, easing);
  }
  return sliced;
}

export function sliceMasksForSubclip(
  masks: readonly ClipMask[] | undefined,
  subStartOffsetSec: number,
  subDurationSec: number,
  idPrefix = "clip",
): ClipMask[] | undefined {
  return masks?.map(({ points, keyframes, ...mask }, index) => {
    const sliced = mask.shape === "custom" ? undefined : sliceMaskKeyframesForSubclip(
      keyframes, subStartOffsetSec, subDurationSec, `${idPrefix}-${mask.id}-${index}`,
    );
    return {
      ...mask,
      ...(points && { points: points.map((point) => ({ ...point })) }),
      ...(sliced && { keyframes: sliced }),
    };
  });
}
