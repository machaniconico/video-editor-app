import { sanitizeBezierPoints, solveCubicBezier } from "../keyframes";
import type { KeyEase, Sec } from "./types";

/**
 * Native exporters only know linear / ease-in / ease-out / ease-in-out. A span whose end keyframe uses
 * `easing: "cubic-bezier"` is exported as piecewise-linear keys that follow the curve: refined where the
 * chord strays most from the (clamped) curve samples, until every chord is within BEZIER_TOLERANCE (normalized easing space, 0 = start value,
 * 1 = end value) or the span has MAX_BEZIER_SEGMENTS chords. Values are clamped to the parser's range, so
 * overshooting curves flatten at the bound instead of failing the plan.
 */
export const BEZIER_TOLERANCE = 0.002;
export const MAX_BEZIER_SEGMENTS = 64;
/** PlanParser (iOS and Android) accepts at most 256 keys per property. */
export const MAX_KEYS_PER_PROP = 256;

export type BezierPoints = [number, number, number, number];

interface WireKey {
  t: Sec;
  v: number;
  ease: KeyEase;
}

/** Sanitized control points when `easing` is "cubic-bezier" with four finite numbers, otherwise undefined. */
export function validBezier(easing: unknown, bezier: unknown): BezierPoints | undefined {
  if (easing !== "cubic-bezier" || !Array.isArray(bezier) || bezier.length < 4) return undefined;
  if (!bezier.slice(0, 4).every((value) => typeof value === "number" && Number.isFinite(value))) return undefined;
  return sanitizeBezierPoints(bezier);
}

// Each curve span is sampled at SAMPLES + 1 points evenly in time and at SAMPLES + 1 points evenly along the
// curve's own parameter, which crowds samples where the curve moves fast in little time (an x1 = 0 handle).
// A chord's error is its worst deviation over every sample it spans, so a short bump or S-curve between two
// keys is seen, not only what a few fixed probes happen to hit.
const SAMPLES = 256;
// A whole span shorter than one native frame-clock tick is kept as a single transition.
const MIN_CURVE_SPAN = 1e-6;

interface Chord {
  i: number;
  j: number;
  err: number;
  /** Sample index of the worst deviation strictly inside (i, j), or -1 when there is none. */
  worst: number;
}

/** A curve span being refined: `us` ascending in [0, 1], `values` the normalized progress (clamped) there. */
interface CurveSpan {
  us: number[];
  values: number[];
  chords: Chord[];
}

function chord(span: Pick<CurveSpan, "us" | "values">, i: number, j: number): Chord {
  const { us, values } = span;
  let err = 0;
  let worst = -1;
  for (let k = i + 1; k < j; k++) {
    const linear = values[i] + ((values[j] - values[i]) * (us[k] - us[i])) / (us[j] - us[i]);
    const deviation = Math.abs(values[k] - linear);
    if (worst < 0 || deviation > err) {
      err = deviation;
      worst = k;
    }
  }
  return { i, j, err, worst };
}

/** Sample positions (fractions of the span) at distinct, representable key times. */
function samplePositions([x1, , x2]: BezierPoints, start: Sec, end: Sec): number[] {
  const raw: number[] = [];
  for (let n = 0; n <= SAMPLES; n++) {
    const s = n / SAMPLES;
    raw.push(s, 3 * (1 - s) * (1 - s) * s * x1 + 3 * (1 - s) * s * s * x2 + s * s * s);
  }
  // Native keys use double-precision seconds. Keep sub-microsecond knots so a steep endpoint
  // still follows the preview when a frame lands within a microsecond of the original key.
  const duration = end - start;
  const us = [0];
  let previous = start;
  for (const fraction of raw.sort((a, b) => a - b)) {
    const t = start + duration * fraction;
    if (!(t > previous && t < end)) continue;
    us.push((t - start) / duration);
    previous = t;
  }
  us.push(1);
  return us;
}

/**
 * Splits the worst chord of all spans (each up to MAX_BEZIER_SEGMENTS chords) at its worst sample until every
 * chord is within BEZIER_TOLERANCE or `budget` extra keys are spent, so a tight key budget goes where the fit
 * is worst.
 */
function refine(spans: readonly CurveSpan[], budget: number): void {
  for (let added = 0; added < budget; added++) {
    let worstSpan: CurveSpan | undefined;
    let worstIndex = -1;
    for (const span of spans) {
      if (span.chords.length >= MAX_BEZIER_SEGMENTS) continue;
      span.chords.forEach((candidate, index) => {
        if (candidate.err > BEZIER_TOLERANCE && (!worstSpan || candidate.err > worstSpan.chords[worstIndex].err)) {
          worstSpan = span;
          worstIndex = index;
        }
      });
    }
    if (!worstSpan) return;
    const { i, j, worst } = worstSpan.chords[worstIndex];
    worstSpan.chords.splice(worstIndex, 1, chord(worstSpan, i, worst), chord(worstSpan, worst, j));
  }
}

/**
 * At most MAX_KEYS_PER_PROP keys, first and last kept: when there are more (many input keyframes), keys are
 * picked worst-fit first, each split adding the key farthest from the line between the keys kept around it.
 */
function decimate<K extends WireKey>(keys: K[]): K[] {
  if (keys.length <= MAX_KEYS_PER_PROP) return keys;
  const span = { us: keys.map((key) => key.t), values: keys.map((key) => key.v) };
  const chords = [chord(span, 0, keys.length - 1)];
  const kept = new Set([0, keys.length - 1]);
  while (kept.size < MAX_KEYS_PER_PROP) {
    let index = -1;
    chords.forEach((candidate, n) => {
      if (candidate.worst >= 0 && (index < 0 || candidate.err > chords[index].err)) index = n;
    });
    if (index < 0) break;
    const { i, j, worst } = chords[index];
    kept.add(worst);
    chords.splice(index, 1, chord(span, i, worst), chord(span, worst, j));
  }
  return keys.filter((_, index) => kept.has(index));
}

/**
 * `keys` sorted by strictly ascending t, one property; `beziers[i]` is the curve of the span ending at `keys[i]`.
 * Without any curve (index >= 1) the input array is returned as is, so plans without cubic-bezier keep their bytes.
 */
export function expandBezierKeys<K extends WireKey>(
  keys: readonly K[],
  beziers: readonly (BezierPoints | undefined)[],
  [min, max]: readonly [number, number],
  make: (t: Sec, v: number, ease: KeyEase) => K,
): K[] {
  if (keys.length < 2 || !beziers.slice(1, keys.length).some(Boolean)) return decimate(keys as K[]);
  const clamp = (v: number) => Math.min(max, Math.max(min, v)) || 0;
  const valueAt = (a: K, b: K, points: BezierPoints, u: number) => clamp(a.v + (b.v - a.v) * solveCubicBezier(u, ...points));

  const spans = new Map<number, CurveSpan>();
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1];
    const b = keys[i];
    const points = beziers[i];
    if (!points || b.v === a.v || b.t - a.t < MIN_CURVE_SPAN) continue;
    const us = samplePositions(points, a.t, b.t);
    const values = us.map((u) => (valueAt(a, b, points, u) - a.v) / (b.v - a.v));
    spans.set(i, { us, values, chords: [chord({ us, values }, 0, us.length - 1)] });
  }
  // PlanParser accepts 256 keys per property: curve keys only fill what the input keys leave.
  refine([...spans.values()], Math.max(0, MAX_KEYS_PER_PROP - keys.length));

  const out: K[] = [keys[0]];
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1];
    const b = keys[i];
    const points = beziers[i];
    if (!points) {
      out.push(b);
      continue;
    }
    let previous = a.t;
    const span = spans.get(i);
    for (const u0 of span?.chords.slice(1).map((piece) => span.us[piece.i]) ?? []) {
      const t = a.t + (b.t - a.t) * u0;
      if (!(t > previous && t < b.t)) continue;
      out.push(make(t, valueAt(a, b, points, u0), "linear"));
      previous = t;
    }
    out.push(make(b.t, b.v, "linear"));
  }
  return decimate(out);
}
