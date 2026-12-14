export type KeyframeProperty = "x" | "y" | "scale" | "rotation" | "opacity";

/** CSS-style cubic-bezier control points: P1 = (x1, y1), P2 = (x2, y2). P0 = (0, 0) and P3 = (1, 1) are implicit. */
export type CubicBezierPoints = readonly [x1: number, y1: number, x2: number, y2: number];

export type KeyframeEasing = "linear" | "ease-in" | "ease-out" | "ease-in-out" | "cubic-bezier";

export interface Keyframe {
  id: string;
  /** Time position in seconds (relative to clip start) */
  time: number;
  /** Property being animated */
  property: KeyframeProperty;
  /** Value at this keyframe */
  value: number;
  /** Easing function applied on the segment that ends at this keyframe */
  easing: KeyframeEasing;
  /** Control points [x1, y1, x2, y2]; only read when `easing === "cubic-bezier"` */
  bezier?: [number, number, number, number];
}

export interface KeyframeGroup {
  /** Which clip this keyframe group belongs to */
  clipId: string;
  keyframes: Keyframe[];
}

export const KEYFRAME_PROPERTY_LABELS: Record<KeyframeProperty, { label: string; icon: string; min: number; max: number; step: number; unit: string; defaultValue: number }> = {
  x: { label: "X位置", icon: "arrow.left.and.right", min: -100, max: 100, step: 1, unit: "%", defaultValue: 0 },
  y: { label: "Y位置", icon: "arrow.up.and.down", min: -100, max: 100, step: 1, unit: "%", defaultValue: 0 },
  scale: { label: "スケール", icon: "arrow.up.left.and.arrow.down.right", min: 0, max: 300, step: 1, unit: "%", defaultValue: 100 },
  rotation: { label: "回転", icon: "rotate.right", min: -360, max: 360, step: 1, unit: "°", defaultValue: 0 },
  opacity: { label: "透明度", icon: "circle.lefthalf.filled", min: 0, max: 100, step: 1, unit: "%", defaultValue: 100 },
};

export interface EasingCurvePreset {
  id: string;
  label: string;
  /** Short note on when the curve feels right. */
  description: string;
  /** Easing stored on a keyframe when this preset is picked. The four legacy curves keep their exact formulas. */
  easing: KeyframeEasing;
  /** Nominal control points shown in the curve editor. */
  bezier: CubicBezierPoints;
}

export const EASING_CURVE_PRESETS: readonly EasingCurvePreset[] = [
  { id: "linear", label: "リニア", description: "一定速度", easing: "linear", bezier: [0, 0, 1, 1] },
  { id: "ease-in", label: "イーズイン", description: "ゆっくり加速", easing: "ease-in", bezier: [0.42, 0, 1, 1] },
  { id: "ease-out", label: "イーズアウト", description: "ゆっくり減速", easing: "ease-out", bezier: [0, 0, 0.58, 1] },
  { id: "ease-in-out", label: "イーズ", description: "加速して減速", easing: "ease-in-out", bezier: [0.42, 0, 0.58, 1] },
  { id: "ease-out-expo", label: "エクスポ", description: "SNS向けの鋭いパンチイン", easing: "cubic-bezier", bezier: [0.16, 1, 0.3, 1] },
  { id: "ease-in-out-quint", label: "ウィップ", description: "ドラマチックな急加速", easing: "cubic-bezier", bezier: [0.83, 0, 0.17, 1] },
  { id: "ease-out-back", label: "ポップ", description: "行き過ぎて戻るオーバーシュート", easing: "cubic-bezier", bezier: [0.34, 1.56, 0.64, 1] },
  { id: "ease-in-back", label: "予備動作", description: "一度引いてから動くアンティシペーション", easing: "cubic-bezier", bezier: [0.36, 0, 0.66, -0.56] },
  { id: "spring-soft", label: "ソフトバネ", description: "なめらかに弾んで落ち着く", easing: "cubic-bezier", bezier: [0.22, 1.28, 0.36, 1] },
];

const LINEAR_BEZIER: [number, number, number, number] = [0, 0, 1, 1];
const BEZIER_X_RANGE = [0, 1] as const;
const BEZIER_Y_RANGE = [-1, 2] as const;
// Newton only returns early when x(u) is this close to t AND the last step was tiny.
const SOLVER_TOLERANCE = 1e-15;
const NEWTON_STEP_TOLERANCE = 1e-14;
// Below this |dx/du| Newton is unreliable (flat tangent / inflection), so go straight to bisection.
const MIN_NEWTON_SLOPE = 1e-9;
// Bisection stops once the parameter bracket is this narrow (or after the iteration cap).
const PARAMETER_TOLERANCE = 1e-14;
const MAX_BISECTION_STEPS = 64;
// Veltkamp splitter (2^27 + 1) for the error-free product below.
const SPLITTER = 134217729;

function clampTo(value: number, [min, max]: readonly [number, number]): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Normalize untrusted control points. x values are clamped to [0, 1] so x(u) stays monotonic (invertible),
 * y values to [-1, 2] (room for overshoot / anticipation). Anything that is not four finite numbers
 * falls back to the linear curve.
 */
export function sanitizeBezierPoints(points: unknown): [number, number, number, number] {
  if (!Array.isArray(points) || points.length < 4) return [...LINEAR_BEZIER];
  const [x1, y1, x2, y2] = points as unknown[];
  const pick = (value: unknown, fallback: number, range: readonly [number, number]) =>
    typeof value === "number" && Number.isFinite(value) ? clampTo(value, range) : fallback;
  return [
    pick(x1, 0, BEZIER_X_RANGE),
    pick(y1, 0, BEZIER_Y_RANGE),
    pick(x2, 1, BEZIER_X_RANGE),
    pick(y2, 1, BEZIER_Y_RANGE),
  ];
}

/** Find the preset whose easing and control points match, or undefined for a custom curve. */
export function findEasingCurvePreset(easing: KeyframeEasing, bezier?: readonly number[]): EasingCurvePreset | undefined {
  if (easing !== "cubic-bezier") return EASING_CURVE_PRESETS.find((preset) => preset.easing === easing);
  const points = sanitizeBezierPoints(bezier);
  return EASING_CURVE_PRESETS.find(
    (preset) => preset.easing === "cubic-bezier" && preset.bezier.every((value, index) => Math.abs(value - points[index]) < 1e-9),
  );
}

/**
 * Invert the bezier x(u) curve: find the parameter `u` with x(u) = t for control x values (x1, x2).
 * x values must already be sanitized to [0, 1] so x(u) is monotonic. Converges on `u` itself (not on
 * |x(u) - t|), because where dx/du ~ 0 a tiny x error hides a large u error.
 */
/**
 * ((ax*u + bx)*u + cx)*u - t evaluated with compensated Horner (error-free sum / product), so the sign is
 * right even where the residual is ~1e-30. Plain Horner has ~1e-16 noise, and at an inflection with
 * dx/du = 0 (x1 = 1, x2 = 0 gives x(u) - 1/2 = 4(u - 1/2)^3) that noise alone hides a ~3e-6 error in u.
 */
function bezierXResidual(u: number, ax: number, bx: number, cx: number, t: number): number {
  const uc = SPLITTER * u;
  const uh = uc - (uc - u);
  const ul = u - uh;
  let s = ax;
  let compensation = 0;
  for (const coefficient of [bx, cx, -t]) {
    // twoProduct(s, u)
    const product = s * u;
    const sc = SPLITTER * s;
    const sh = sc - (sc - s);
    const sl = s - sh;
    const productError = ((sh * uh - product) + sh * ul + sl * uh) + sl * ul;
    // twoSum(product, coefficient)
    const sum = product + coefficient;
    const virtual = sum - product;
    const sumError = (product - (sum - virtual)) + (coefficient - virtual);
    compensation = compensation * u + (productError + sumError);
    s = sum;
  }
  return s + compensation;
}

export function solveBezierParameter(t: number, x1: number, x2: number): number {
  if (Number.isNaN(t) || t <= 0) return 0;
  if (t >= 1) return 1;
  const ax = 1 + 3 * x1 - 3 * x2;
  const bx = 3 * x2 - 6 * x1;
  const cx = 3 * x1;
  const residual = (u: number) => bezierXResidual(u, ax, bx, cx, t);
  const slopeX = (u: number) => (3 * ax * u + 2 * bx) * u + cx;

  let u = t;
  for (let i = 0; i < 8; i++) {
    const slope = slopeX(u);
    // Flat tangent / inflection: Newton stalls or explodes, so hand over to bisection.
    if (!(Math.abs(slope) >= MIN_NEWTON_SLOPE)) break;
    const step = residual(u) / slope;
    const next = u - step;
    if (!(next >= 0 && next <= 1)) break;
    u = next;
    if (Math.abs(step) <= NEWTON_STEP_TOLERANCE && Math.abs(residual(u)) <= SOLVER_TOLERANCE) return u;
  }

  let low = 0;
  let high = 1;
  for (let i = 0; i < MAX_BISECTION_STEPS && high - low > PARAMETER_TOLERANCE; i++) {
    const mid = (low + high) / 2;
    if (residual(mid) < 0) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

/**
 * CSS-style cubic-bezier easing: maps progress `t` (x axis) to eased progress (y axis).
 * Newton-Raphson with a bisection fallback; exact 0 at t <= 0 and exact 1 at t >= 1.
 */
export function solveCubicBezier(t: number, x1: number, y1: number, x2: number, y2: number): number {
  if (Number.isNaN(t) || t <= 0) return 0;
  if (t >= 1) return 1;
  const [cx1, cy1, cx2, cy2] = sanitizeBezierPoints([x1, y1, x2, y2]);
  const u = solveBezierParameter(t, cx1, cx2);
  const ay = 1 + 3 * cy1 - 3 * cy2;
  const by = 3 * cy2 - 6 * cy1;
  const cy = 3 * cy1;
  return ((ay * u + by) * u + cy) * u;
}

/** Eased progress for any supported easing. `t` is clamped to [0, 1]. */
export function evaluateEasing(t: number, easing: KeyframeEasing, bezier?: readonly number[]): number {
  const p = Number.isNaN(t) ? 0 : Math.min(1, Math.max(0, t));
  switch (easing) {
    case "ease-in":
      return p * p;
    case "ease-out":
      return p * (2 - p);
    case "ease-in-out":
      return p < 0.5 ? 2 * p * p : -1 + (4 - 2 * p) * p;
    case "cubic-bezier": {
      const [x1, y1, x2, y2] = sanitizeBezierPoints(bezier);
      return solveCubicBezier(p, x1, y1, x2, y2);
    }
    case "linear":
    default:
      return p;
  }
}

/** Deterministic curve samples (`steps + 1` points, x = i / steps) for drawing the easing graph. */
export function sampleEasingCurve(
  easing: KeyframeEasing,
  bezier?: readonly number[],
  steps = 32,
): { x: number; y: number }[] {
  const count = Number.isFinite(steps) ? Math.min(120, Math.max(2, Math.round(steps))) : 32;
  const points: { x: number; y: number }[] = [];
  for (let i = 0; i <= count; i++) {
    const x = i / count;
    points.push({ x, y: evaluateEasing(x, easing, bezier) });
  }
  return points;
}

/**
 * Interpolate a keyframe value at a given time.
 * Returns the interpolated value between surrounding keyframes.
 */
export function interpolateKeyframes(
  keyframes: Keyframe[],
  property: KeyframeProperty,
  time: number,
): number {
  const propertyKfs = keyframes
    .filter((kf) => kf.property === property)
    .sort((a, b) => a.time - b.time);

  if (propertyKfs.length === 0) {
    return KEYFRAME_PROPERTY_LABELS[property].defaultValue;
  }

  // Before first keyframe
  if (time <= propertyKfs[0].time) return propertyKfs[0].value;
  // After last keyframe
  if (time >= propertyKfs[propertyKfs.length - 1].time) return propertyKfs[propertyKfs.length - 1].value;

  // Find surrounding keyframes
  for (let i = 0; i < propertyKfs.length - 1; i++) {
    const kfA = propertyKfs[i];
    const kfB = propertyKfs[i + 1];
    if (time >= kfA.time && time <= kfB.time) {
      const span = kfB.time - kfA.time;
      // Duplicate-time keyframes: jump straight to the later value instead of dividing by zero.
      if (!(span > 0)) return kfB.value;
      const easedT = evaluateEasing((time - kfA.time) / span, kfB.easing, kfB.bezier);
      return kfA.value + (kfB.value - kfA.value) * easedT;
    }
  }

  return propertyKfs[0].value;
}
