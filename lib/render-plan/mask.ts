import type { MaskWire } from "./types";

export const MASK_FEATURE = "fx.mask" as const;
export const MAX_SEGMENT_MASKS = 8;
export const MASK_SHAPES: readonly MaskWire["shape"][] = ["rectangle", "ellipse"];

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const percent = (value: number, max = 100) => Math.max(0, Math.min(max, value));

/** Keep every valid mask. Only the builder can decide whether an emitted clip exceeds the limit. */
export function normalizeMasks(raw: unknown): MaskWire[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const masks: MaskWire[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const { shape, x, y, width, height, feather, inverted } = item;
    if (shape !== "rectangle" && shape !== "ellipse") continue;
    if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || !finite(feather)) continue;
    masks.push({
      shape, x: percent(x), y: percent(y), width: percent(width), height: percent(height),
      feather: percent(feather, 50), inverted: inverted === true,
    });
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
