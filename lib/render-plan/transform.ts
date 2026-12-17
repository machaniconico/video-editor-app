import { expandBezierKeys, validBezier, type BezierPoints } from "./bezier-expand";
import type { Sec, SegmentKey, TransformKey, TransformProp } from "./types";

export interface TransformState {
  x: number;
  y: number;
  scale: number;
  rotation: number;
}

export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

const PROPS = ["x", "y", "scale", "rotation"] as const;
const IDENTITY: TransformState = { x: 0, y: 0, scale: 1, rotation: 0 };
const RANGES = {
  x: [-100, 100],
  y: [-100, 100],
  scale: [0, 300],
  rotation: [-360, 360],
} as const;

export function normalizeTransformKeys(raw: unknown, clipOffset: Sec): TransformKey[] {
  if (!Array.isArray(raw)) return [];
  const groups: Record<TransformProp, Map<Sec, TransformKey>> = {
    x: new Map(), y: new Map(), scale: new Map(), rotation: new Map(),
  };
  const curves: Record<TransformProp, Map<Sec, BezierPoints | undefined>> = {
    x: new Map(), y: new Map(), scale: new Map(), rotation: new Map(),
  };
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { property: prop, time, value, easing, bezier } = entry as Record<string, unknown>;
    if (prop !== "x" && prop !== "y" && prop !== "scale" && prop !== "rotation") continue;
    if (typeof time !== "number" || typeof value !== "number" ||
        !Number.isFinite(time) || !Number.isFinite(value)) continue;
    const t = clipOffset + time;
    if (!(t >= 0 && t <= 86_400)) continue;
    const [min, max] = RANGES[prop];
    const v = Math.max(min, Math.min(value, max)) / (prop === "rotation" ? 1 : 100);
    const ease = easing === "ease-in" || easing === "ease-out" || easing === "ease-in-out" ? easing : "linear";
    groups[prop].set(t, { prop, t: t || 0, v: v || 0, ease });
    curves[prop].set(t, validBezier(easing, bezier));
  }
  return PROPS.flatMap((prop) => {
    const keys = [...groups[prop].values()];
    if (!keys.some((key) => key.v !== IDENTITY[prop])) return [];
    keys.sort((a, b) => a.t - b.t);
    const [min, max] = RANGES[prop];
    const scale = prop === "rotation" ? 1 : 100;
    return expandBezierKeys(keys, keys.map((key) => curves[prop].get(key.t)), [min / scale, max / scale],
      (t, v, ease) => ({ prop, t, v, ease }));
  });
}

function valueAt(keys: readonly SegmentKey[], prop: TransformProp, t: Sec): number {
  let left: TransformKey | undefined;
  for (const right of keys) {
    if (right.prop !== prop) continue;
    if (t <= right.t) {
      if (!left || t === right.t) return right.v;
      const u = (t - left.t) / (right.t - left.t);
      let e = u;
      switch (right.ease) {
        case "ease-in": e = u * u; break;
        case "ease-out": e = u * (2 - u); break;
        case "ease-in-out": e = u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u; break;
      }
      return left.v + (right.v - left.v) * e;
    }
    left = right;
  }
  return left?.v ?? IDENTITY[prop];
}

export function transformAt(keys: readonly SegmentKey[], t: Sec): TransformState {
  if (!Number.isFinite(t)) throw new RangeError("Transform time must be finite");
  return {
    x: valueAt(keys, "x", t),
    y: valueAt(keys, "y", t),
    scale: valueAt(keys, "scale", t),
    rotation: valueAt(keys, "rotation", t),
  };
}

export function unitRotation(deg: number): readonly [number, number] {
  if (deg % 90 === 0) {
    const quadrants = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
    return quadrants[((deg / 90) % 4 + 4) % 4];
  }
  const rad = deg * Math.PI / 180;
  return [Math.cos(rad), Math.sin(rad)];
}

export function transformMatrix(state: TransformState, outWidth: number, outHeight: number): Affine {
  const cx = outWidth / 2;
  const cy = outHeight / 2;
  const dx = state.x * outWidth;
  const dy = state.y * outHeight;
  const [cos, sin] = unitRotation(state.rotation);
  const a = state.scale * cos;
  const b = state.scale * sin;
  const c = 0 - b;
  const d = a;
  const tx = cx + dx - (a * cx + c * cy);
  const ty = cy + dy - (b * cx + d * cy);
  return { a, b, c, d, tx, ty };
}

export function transformDestPoint(
  state: TransformState, outWidth: number, outHeight: number, x: number, y: number,
): { x: number; y: number } | null {
  if (!(state.scale > 0)) return null;
  const cx = outWidth / 2;
  const cy = outHeight / 2;
  const ux = x - cx - state.x * outWidth;
  const uy = y - cy - state.y * outHeight;
  const [cos, sin] = unitRotation(state.rotation);
  return {
    x: cx + (cos * ux + sin * uy) / state.scale,
    y: cy + (cos * uy - sin * ux) / state.scale,
  };
}
