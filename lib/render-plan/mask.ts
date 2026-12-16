import type { MaskKeyframeWire, MaskWire, PolyMaskWire, SegmentMaskWire, Sec } from "./types";

export const MASK_FEATURE = "fx.mask" as const;
export const MAX_SEGMENT_MASKS = 8;
export const MASK_SHAPES: readonly MaskWire["shape"][] = ["rectangle", "ellipse"];

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const percent = (value: number, max = 100) => Math.max(0, Math.min(max, value));

export const MASK_KEY_FEATURE = "key.mask" as const;
export const MAX_MASK_KEYFRAMES = 256;
export interface MaskState {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
}

const degrees = (value: number) => Math.max(-360, Math.min(360, value)) || 0;

function normalizeMaskKeys(raw: unknown, offset: Sec): MaskKeyframeWire[] {
  const keys = new Map<Sec, MaskKeyframeWire>();
  if (!Array.isArray(raw)) return [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { time, x, y, width, height, rotation = 0, easing } = entry;
    if (![time, x, y, width, height, rotation].every(finite)) continue;
    const t = offset + time;
    if (!(t >= 0 && t <= 86_400)) continue;
    const ease = easing === "ease-in" || easing === "ease-out" || easing === "ease-in-out" ? easing : "linear";
    keys.set(t, {
      t: t || 0, x: percent(x), y: percent(y), width: percent(width), height: percent(height),
      rotation: degrees(rotation), ease,
    });
  }
  return [...keys.values()].sort((a, b) => a.t - b.t);
}

/** Keep every valid mask. Only the builder can decide whether an emitted clip exceeds the limit. */
export function normalizeMasks(raw: unknown, motion?: { offset: Sec }): SegmentMaskWire[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const masks: SegmentMaskWire[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const { shape, feather, inverted } = item;
    if (shape === "custom") {
      if (!finite(feather) || !Array.isArray(item.points) || item.points.length < MIN_MASK_POINTS) continue;
      const points: PolyMaskWire["points"] = [];
      for (const p of item.points) {
        if (!p || typeof p !== "object" || Array.isArray(p) || !finite(p.x) || !finite(p.y)) break;
        points.push([percent(p.x), percent(p.y)]);
      }
      if (points.length === item.points.length) {
        masks.push({ shape, feather: percent(feather, 50), inverted: inverted === true, points });
      }
      continue;
    }
    const { x, y, width, height } = item;
    if (shape !== "rectangle" && shape !== "ellipse") continue;
    if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || !finite(feather)) continue;
    const mask: MaskWire = {
      shape, x: percent(x), y: percent(y), width: percent(width), height: percent(height),
      feather: percent(feather, 50), inverted: inverted === true,
    };
    if (motion) {
      const rotation = finite(item.rotation) ? degrees(item.rotation) : 0;
      if (rotation) mask.rotation = rotation;
      const keys = normalizeMaskKeys(item.keyframes, motion.offset);
      if (keys.length) mask.keyframes = keys;
    }
    masks.push(mask);
  }
  return masks.length ? masks : undefined;
}

/** Reference coverage in the fitted picture's top-left coordinate system. */
export function maskCoverage(mask: MaskWire, u: number, v: number): number {
  const hw = mask.width / 200;
  const hh = mask.height / 200;
  let s = 0;
  if (hw > 0 && hh > 0) {
    const qx = Math.abs(u - (mask.x / 100 + hw)) / hw;
    const qy = Math.abs(v - (mask.y / 100 + hh)) / hh;
    const d = mask.shape === "ellipse" ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy);
    const f = mask.feather / 50;
    if (f > 0) {
      const t = Math.max(0, Math.min(1, (1 - d) / f));
      s = t * t * (3 - 2 * t);
    } else {
      s = d < 1 ? 1 : 0;
    }
  }
  return mask.inverted ? 1 - s : s;
}

export function masksAlpha(masks: readonly MaskWire[], u: number, v: number): number {
  return masks.reduce((alpha, mask) => alpha * maskCoverage(mask, u, v), 1);
}

function snapshot({ x, y, width, height, rotation = 0 }: MaskWire | MaskKeyframeWire): MaskState {
  return { x, y, width, height, rotation };
}

export function maskStateAt(mask: MaskWire, t: Sec): MaskState {
  if (!Number.isFinite(t)) throw new RangeError("Mask time must be finite");
  const keys = mask.keyframes;
  if (!keys?.length) return snapshot(mask);
  if (t <= keys[0].t) return snapshot(keys[0]);
  const right = keys.findIndex((key) => t < key.t);
  if (right < 0) return snapshot(keys[keys.length - 1]);
  const a = keys[right - 1], b = keys[right];
  if (t === a.t) return snapshot(a);
  const u = (t - a.t) / (b.t - a.t);
  let e = u;
  switch (b.ease) {
    case "ease-in": e = u * u; break;
    case "ease-out": e = u * (2 - u); break;
    case "ease-in-out": e = u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u; break;
  }
  const mix = (p: keyof MaskState) => a[p] + (b[p] - a[p]) * e;
  return { x: mix("x"), y: mix("y"), width: mix("width"), height: mix("height"), rotation: mix("rotation") };
}

export function maskCoverageAt(mask: MaskWire, u: number, v: number, t: Sec, aspect: number): number {
  if (!finite(aspect) || aspect <= 0) throw new RangeError("Mask aspect must be positive and finite");
  const state = maskStateAt(mask, t);
  if (!state.rotation) return maskCoverage({ ...mask, ...state }, u, v);
  const hw = state.width / 200, hh = state.height / 200;
  if (hw <= 0 || hh <= 0) return mask.inverted ? 1 : 0;
  const du = u - (state.x / 100 + hw), dv = v - (state.y / 100 + hh);
  const theta = state.rotation * Math.PI / 180;
  const rc = Math.cos(theta), rx = Math.sin(theta) / aspect, ry = Math.sin(theta) * aspect;
  const qx = Math.abs(du * rc + dv * rx) / hw, qy = Math.abs(dv * rc - du * ry) / hh;
  const d = mask.shape === "ellipse" ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy);
  const f = mask.feather / 50;
  let s = d < 1 ? 1 : 0;
  if (f > 0) {
    const z = Math.max(0, Math.min(1, (1 - d) / f));
    s = z * z * (3 - 2 * z);
  }
  return mask.inverted ? 1 - s : s;
}

export function masksAlphaAt(masks: readonly SegmentMaskWire[], u: number, v: number, t: Sec, aspect: number): number {
  return masks.reduce((alpha, mask) => alpha * (isPolyMask(mask)
    ? polyMaskCoverage(mask, u, v, aspect) : maskCoverageAt(mask, u, v, t, aspect)), 1);
}

export const MASK_POLY_FEATURE = "fx.mask.poly" as const;
export const MIN_MASK_POINTS = 3;
export const MAX_MASK_POINTS = 16;
export const MAX_SEGMENT_MASK_POINTS = 32;

export function isPolyMask(mask: SegmentMaskWire): mask is PolyMaskWire {
  return mask.shape === "custom";
}

export function polyMaskUniforms(mask: PolyMaskWire, aspect: number) {
  if (!finite(aspect) || aspect <= 0) throw new RangeError("Mask aspect must be positive and finite");
  const xs = mask.points.map(([x]) => x), ys = mask.points.map(([, y]) => y);
  const radius = Math.min((Math.max(...xs) - Math.min(...xs)) / 100 * aspect,
    (Math.max(...ys) - Math.min(...ys)) / 100) / 2;
  return {
    points: mask.points.map(([x, y]): [number, number] => [x / 100 * aspect, y / 100]),
    band: mask.feather / 50 * radius, inverted: mask.inverted,
  };
}

export function polyMaskCoverage(mask: PolyMaskWire, u: number, v: number, aspect: number): number {
  const { points, band, inverted } = polyMaskUniforms(mask, aspect);
  const x = u * aspect;
  let inside = false, distance = Infinity;
  for (let i = 0; i < points.length; i++) {
    const [ax, ay] = points[i], [bx, by] = points[(i + 1) % points.length];
    const ex = bx - ax, ey = by - ay, wx = x - ax, wy = v - ay;
    if ((ay > v) !== (by > v) && x < ax + wy / ey * ex) inside = !inside;
    const length2 = ex * ex + ey * ey;
    const h = length2 > 0 ? Math.max(0, Math.min(1, (wx * ex + wy * ey) / length2)) : 0;
    const dx = wx - ex * h, dy = wy - ey * h;
    distance = Math.min(distance, Math.sqrt(dx * dx + dy * dy));
  }
  const t = band > 0 ? Math.min(1, distance / band) : 1;
  const s = inside ? t * t * (3 - 2 * t) : 0;
  return inverted ? 1 - s : s;
}
