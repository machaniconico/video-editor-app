import type { BlendModeWire } from "./types";

export const BLEND_FEATURE = "fx.blend" as const;

/** The 11 wire modes, in the order of the spec. */
export const BLEND_MODES: readonly BlendModeWire[] = [
  "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion",
];

/** Exact match on a string only; "normal", other cases, spaces and non-strings are not blend modes. */
export function normalizeBlend(raw: unknown): BlendModeWire | undefined {
  if (typeof raw !== "string") return undefined;
  return BLEND_MODES.find((mode) => mode === raw);
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** B(Cb, Cs) of the separable W3C blend modes. Inputs are clamped to 0..1. */
export function blendChannel(mode: BlendModeWire, backdrop: number, source: number): number {
  const cb = clamp01(backdrop);
  const cs = clamp01(source);
  switch (mode) {
    case "multiply":
      return cb * cs;
    case "screen":
      return cb + cs - cb * cs;
    case "overlay":
      return cb <= 0.5 ? 2 * cb * cs : cs + (2 * cb - 1) - cs * (2 * cb - 1);
    case "darken":
      return Math.min(cb, cs);
    case "lighten":
      return Math.max(cb, cs);
    case "color-dodge":
      if (cb <= 0) return 0;
      if (cs >= 1) return 1;
      return Math.min(1, cb / (1 - cs));
    case "color-burn":
      if (cb >= 1) return 1;
      if (cs <= 0) return 0;
      return 1 - Math.min(1, (1 - cb) / cs);
    case "hard-light":
      return cs <= 0.5 ? 2 * cb * cs : cb + (2 * cs - 1) - cb * (2 * cs - 1);
    case "soft-light": {
      if (cs <= 0.5) return cb - (1 - 2 * cs) * cb * (1 - cb);
      const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb);
      return cb + (2 * cs - 1) * (d - cb);
    }
    case "difference":
      return Math.abs(cb - cs);
    case "exclusion":
      return cb + cs - 2 * cb * cs;
  }
}

/** Composite a premultiplied source over an opaque backdrop. `mode` undefined is plain source-over. */
export function blendOver(
  mode: BlendModeWire | undefined,
  src: readonly [number, number, number, number],
  backdrop: readonly [number, number, number],
  opacity: number,
): [number, number, number] {
  const o = clamp01(opacity);
  const a = src[3];
  const alphaS = a * o;
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const cb = backdrop[i];
    if (alphaS === 0) {
      out[i] = clamp01(cb);
    } else if (mode) {
      const cs = a > 0 ? clamp01(src[i] / a) : 0;
      out[i] = clamp01((1 - alphaS) * cb + alphaS * blendChannel(mode, cb, cs));
    } else {
      out[i] = clamp01((1 - alphaS) * cb + src[i] * o);
    }
  }
  return out;
}
