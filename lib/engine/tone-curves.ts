/**
 * RGB / luma tone curves. Pure functions only: the same curve is baked into `look.lut33`,
 * so Web scopes, the native realtime preview and native export render identically.
 */

export type ToneCurveChannel = "rgb" | "red" | "green" | "blue";
export type ToneCurvePoint = { x: number; y: number };
export type ToneCurveAdjustments = Partial<Record<ToneCurveChannel, ToneCurvePoint[]>>;

export interface ToneCurveChannelMeta {
  id: ToneCurveChannel;
  /** Short segmented-control label. */
  shortLabel: string;
  label: string;
  /** Data colour of the curve; null means "use the theme foreground". */
  swatchHex: string | null;
}

export interface ToneCurvePreset {
  id: string;
  label: string;
  points: readonly Readonly<ToneCurvePoint>[];
}

export const TONE_CURVE_CHANNELS: readonly ToneCurveChannelMeta[] = [
  { id: "rgb", shortLabel: "RGB", label: "マスター (RGB)", swatchHex: null },
  { id: "red", shortLabel: "R", label: "赤 (Red)", swatchHex: "#FF5A5F" },
  { id: "green", shortLabel: "G", label: "緑 (Green)", swatchHex: "#30D158" },
  { id: "blue", shortLabel: "B", label: "青 (Blue)", swatchHex: "#4C8DFF" },
] as const;

export const TONE_CURVE_PRESETS: readonly ToneCurvePreset[] = [
  { id: "s-curve", label: "Sカーブ", points: [{ x: 0, y: 0 }, { x: 0.25, y: 0.18 }, { x: 0.75, y: 0.82 }, { x: 1, y: 1 }] },
  { id: "film-fade", label: "フィルムフェード", points: [{ x: 0, y: 0.1 }, { x: 0.25, y: 0.27 }, { x: 0.75, y: 0.76 }, { x: 1, y: 0.92 }] },
  { id: "high-key", label: "ハイキー", points: [{ x: 0, y: 0.04 }, { x: 0.5, y: 0.64 }, { x: 1, y: 1 }] },
  { id: "low-key", label: "ローキー", points: [{ x: 0, y: 0 }, { x: 0.5, y: 0.36 }, { x: 1, y: 0.95 }] },
] as const;

export const MAX_CURVE_POINTS = 16;
/** Minimum horizontal distance the editing helpers keep between neighbouring points. */
export const CURVE_POINT_GAP = 0.01;
const MERGE_EPSILON = 1e-4;
/** Slopes at or below this magnitude are treated as flat so tangent ratios cannot overflow. */
const FLAT_SLOPE_EPSILON = 1e-12;

type RGB = readonly [number, number, number];

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** Clamp to [0, 1]; NaN reads as 0 so it can never leak into a pixel. */
function unit(value: number): number {
  return Number.isNaN(value) ? 0 : clamp01(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Keep finite points, clamp them, sort by x and merge near-equal x (the later one wins). */
function cleanPoints(value: unknown): ToneCurvePoint[] {
  if (!Array.isArray(value)) return [];
  const points: { x: number; y: number; order: number }[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || !hasOwn(raw, "x") || !hasOwn(raw, "y")) continue;
    const { x, y } = raw;
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) continue;
    points.push({ x: clamp01(x), y: clamp01(y), order: points.length });
  }
  // `order` is the input index, so "last wins" still holds after sorting by x.
  points.sort((a, b) => a.x - b.x || a.order - b.order);
  const merged: { x: number; y: number; order: number }[] = [];
  for (const point of points) {
    const last = merged[merged.length - 1];
    if (!last || point.x - last.x > MERGE_EPSILON) merged.push(point);
    else if (point.order > last.order) merged[merged.length - 1] = point;
  }
  // Over the cap, the highlight end is kept so the curve still reaches its last point.
  const result = merged.map(({ x, y }) => ({ x, y }));
  if (result.length <= MAX_CURVE_POINTS) return result;
  return [...result.slice(0, MAX_CURVE_POINTS - 1), result[result.length - 1]];
}

/** Tolerance of the exact identity check; far below one 16-bit code value. */
const IDENTITY_EPSILON = 1e-9;

/**
 * True when the curve maps every input to itself, judged against `compileToneCurve` itself:
 * finite, strictly increasing x spanning exactly [0, 1] (any inset end point clamps), every
 * point on the diagonal, and the compiled spline on the diagonal at each point and at the
 * quarter / mid points of every segment (close points can force flat tangents and bulge it).
 */
export function isIdentityCurve(points: readonly ToneCurvePoint[]): boolean {
  if (points.length < 2) return false;
  for (let i = 0; i < points.length; i++) {
    const { x, y } = points[i];
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return false;
    if (i > 0 && !(x > points[i - 1].x)) return false;
  }
  if (points[0].x !== 0 || points[points.length - 1].x !== 1) return false;
  if (!points.every((point) => Math.abs(point.y - point.x) <= IDENTITY_EPSILON)) return false;
  const fn = compileToneCurve(points);
  const onDiagonal = (x: number) => Math.abs(fn(x) - x) <= IDENTITY_EPSILON;
  for (let i = 0; i < points.length; i++) {
    if (!onDiagonal(points[i].x)) return false;
    if (i === points.length - 1) break;
    const x0 = points[i].x;
    const dx = points[i + 1].x - x0;
    if (!onDiagonal(x0 + dx * 0.25) || !onDiagonal(x0 + dx * 0.5) || !onDiagonal(x0 + dx * 0.75)) return false;
  }
  return true;
}

/** Validate persisted curves. Returns undefined when no channel would change a pixel. */
export function sanitizeToneCurves(value: unknown): ToneCurveAdjustments | undefined {
  if (!isRecord(value)) return undefined;
  const result: ToneCurveAdjustments = {};
  let any = false;
  for (const { id } of TONE_CURVE_CHANNELS) {
    if (!hasOwn(value, id)) continue;
    const points = cleanPoints(value[id]);
    if (points.length < 2 || isIdentityCurve(points)) continue;
    result[id] = points;
    any = true;
  }
  return any ? result : undefined;
}

/**
 * Monotone cubic Hermite interpolation (Fritsch–Carlson). The tangents are limited so that no
 * segment leaves the range of its two end points, which rules out ringing and overshoot.
 */
export function compileToneCurve(input: readonly ToneCurvePoint[]): (x: number) => number {
  const points = cleanPoints(input);
  const count = points.length;
  if (count === 0) return unit;
  if (count === 1) return () => points[0].y;

  const slopes: number[] = [];
  for (let i = 0; i < count - 1; i++) {
    slopes.push((points[i + 1].y - points[i].y) / (points[i + 1].x - points[i].x));
  }
  const tangents = points.map((_, i) => {
    if (i === 0) return slopes[0];
    if (i === count - 1) return slopes[count - 2];
    // A local extremum or a flat neighbour gets a horizontal tangent.
    return slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2;
  });
  for (let i = 0; i < count - 1; i++) {
    const a = tangents[i] / slopes[i];
    const b = tangents[i + 1] / slopes[i];
    // Flat or subnormal slopes make the ratios blow up; treat them as flat.
    if (!Number.isFinite(slopes[i]) || Math.abs(slopes[i]) <= FLAT_SLOPE_EPSILON || !Number.isFinite(a) || !Number.isFinite(b)) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const length = Math.hypot(a, b);
    if (Number.isFinite(length) && length > 3) {
      tangents[i] = (3 / length) * a * slopes[i];
      tangents[i + 1] = (3 / length) * b * slopes[i];
    }
  }

  return (input) => {
    const x = unit(input);
    if (x <= points[0].x) return points[0].y;
    if (x >= points[count - 1].x) return points[count - 1].y;
    let i = 0;
    while (x >= points[i + 1].x) i++;
    const width = points[i + 1].x - points[i].x;
    const t = (x - points[i].x) / width;
    const t2 = t * t;
    const t3 = t2 * t;
    return clamp01(
      (2 * t3 - 3 * t2 + 1) * points[i].y +
      (t3 - 2 * t2 + t) * width * tangents[i] +
      (-2 * t3 + 3 * t2) * points[i + 1].y +
      (t3 - t2) * width * tangents[i + 1],
    );
  };
}

export function evaluateToneCurveChannel(points: readonly ToneCurvePoint[], x: number): number {
  return compileToneCurve(points)(x);
}

/** Precompiled form of {@link applyToneCurves}, for baking many pixels with one set of curves. */
export function createToneCurveTransform(curves: ToneCurveAdjustments): (rgb: RGB) => [number, number, number] {
  const safe = sanitizeToneCurves(curves);
  const compile = (channel: ToneCurveChannel) => {
    const points = safe?.[channel];
    return points ? compileToneCurve(points) : unit;
  };
  const master = compile("rgb");
  const channels = [compile("red"), compile("green"), compile("blue")] as const;
  return (rgb) => [
    channels[0](master(rgb[0])),
    channels[1](master(rgb[1])),
    channels[2](master(rgb[2])),
  ];
}

/** Master curve first on all three channels, then the red / green / blue curves. */
export function applyToneCurves(rgb: RGB, curves: ToneCurveAdjustments): [number, number, number] {
  return createToneCurveTransform(curves)(rgb);
}

// ---- Point editing ----------------------------------------------------------
// Each helper returns the input array itself when the edit is not allowed.

export function defaultCurvePoints(): ToneCurvePoint[] {
  return [{ x: 0, y: 0 }, { x: 1, y: 1 }];
}

/** Index of the point an upsert at `x` would update, or -1. */
export function findCurvePointNearX(points: readonly ToneCurvePoint[], x: number): number {
  let best = -1;
  let bestDistance = CURVE_POINT_GAP - 1e-9;
  points.forEach((point, index) => {
    const distance = Math.abs(point.x - x);
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

/** Add a point, or set the height of the point already at (about) that x. */
export function upsertCurvePoint(points: ToneCurvePoint[], point: ToneCurvePoint): ToneCurvePoint[] {
  if (!isFiniteNumber(point.x) || !isFiniteNumber(point.y)) return points;
  const x = clamp01(point.x);
  const y = clamp01(point.y);
  const near = findCurvePointNearX(points, x);
  if (near >= 0) return points.map((entry, index) => (index === near ? { x: entry.x, y } : entry));
  if (points.length >= MAX_CURVE_POINTS) return points;
  return [...points, { x, y }].sort((a, b) => a.x - b.x);
}

/** End points stay at x = 0 / x = 1; interior points stay strictly between their neighbours. */
export function moveCurvePoint(points: ToneCurvePoint[], index: number, x: number, y: number): ToneCurvePoint[] {
  if (!Number.isInteger(index) || index < 0 || index >= points.length) return points;
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) return points;
  let nextX: number;
  if (index === 0) nextX = 0;
  else if (index === points.length - 1) nextX = 1;
  else {
    const low = points[index - 1].x + CURVE_POINT_GAP;
    const high = points[index + 1].x - CURVE_POINT_GAP;
    // Persisted points can sit closer than two gaps; the midpoint keeps them ordered.
    nextX = low > high ? (points[index - 1].x + points[index + 1].x) / 2 : Math.max(low, Math.min(high, x));
  }
  return points.map((entry, i) => (i === index ? { x: nextX, y: clamp01(y) } : entry));
}

export function removeCurvePoint(points: ToneCurvePoint[], index: number): ToneCurvePoint[] {
  if (!Number.isInteger(index) || index <= 0 || index >= points.length - 1) return points;
  return points.filter((_, i) => i !== index);
}

/** A point on the existing curve in the middle of its widest gap; null when no more fit. */
export function suggestCurvePoint(points: readonly ToneCurvePoint[]): ToneCurvePoint | null {
  if (points.length < 2 || points.length >= MAX_CURVE_POINTS) return null;
  let start = 0;
  let width = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const gap = points[i + 1].x - points[i].x;
    if (gap > width) {
      start = points[i].x;
      width = gap;
    }
  }
  if (width < CURVE_POINT_GAP * 2) return null;
  const x = start + width / 2;
  return { x, y: evaluateToneCurveChannel(points, x) };
}
