import type { ClipMask, MaskShape } from "./editor-context";
import { MAX_SEGMENT_MASKS, normalizeMasks } from "./render-plan/mask";

/** Same ceiling as the export builder: one clip with more supported masks fails with MASK_LIMIT. */
export const MAX_CLIP_MASKS = MAX_SEGMENT_MASKS;

export type MaskOverlayRect = {
  id: string;
  /** Position in the clip's mask array, so the badge number matches the panel heading. */
  index: number;
  shape: "rectangle" | "ellipse";
  inverted: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
  borderRadius: number;
  /** Width of the feather band, measured inward from the left/right edges. */
  featherInsetX: number;
  /** Height of the feather band, measured inward from the top/bottom edges. */
  featherInsetY: number;
};

/**
 * Pixel rects of the masks the export will actually draw, inside a frame of the given size.
 * Shapes and values go through the export's own `normalizeMasks`: unsupported shapes and
 * non-finite values are dropped, the rest is clamped.
 */
export function computeMaskOverlayRects(
  masks: readonly ClipMask[] | undefined,
  frameWidth: number,
  frameHeight: number,
): MaskOverlayRect[] {
  if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth <= 0 || frameHeight <= 0) return [];
  const rects: MaskOverlayRect[] = [];
  masks?.forEach((mask, index) => {
    const wire = normalizeMasks([mask])?.[0];
    if (!wire) return;
    const width = (frameWidth * wire.width) / 100;
    const height = (frameHeight * wire.height) / 100;
    rects.push({
      id: mask.id,
      index,
      shape: wire.shape,
      inverted: wire.inverted,
      left: (frameWidth * wire.x) / 100,
      top: (frameHeight * wire.y) / 100,
      width,
      height,
      borderRadius: wire.shape === "ellipse" ? Math.min(width, height) / 2 : 0,
      featherInsetX: (width * wire.feather) / 100,
      featherInsetY: (height * wire.feather) / 100,
    });
  });
  return rects;
}

/**
 * Masks that count toward the limit: every supported shape, even with non-finite values,
 * because editing such a mask can make it exportable again.
 */
export function countActiveClipMasks(masks: readonly ClipMask[] | undefined): number {
  return masks?.filter((mask) => mask.shape === "rectangle" || mask.shape === "ellipse").length ?? 0;
}

export function canAddClipMask(masks: readonly ClipMask[] | undefined): boolean {
  return countActiveClipMasks(masks) < MAX_CLIP_MASKS;
}

/**
 * False when the patch would turn a mask the export skips into one it draws while the clip
 * already has the maximum (possible in saved projects holding NaN masks).
 */
export function canPatchClipMask(masks: readonly ClipMask[], id: string, patch: Partial<ClipMask>): boolean {
  const exported = (list: readonly ClipMask[]) => normalizeMasks(list)?.length ?? 0;
  const next = exported(masks.map((mask) => (mask.id === id ? { ...mask, ...patch } : mask)));
  return next <= MAX_CLIP_MASKS || next <= exported(masks);
}

/** Finite 0..max value for sliders and steppers; non-finite input falls back to 0. */
export function sanitizeMaskValue(value: number, max: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : 0;
}

export const MASK_PRESETS = [
  { id: "center", label: "中央50%", x: 25, y: 25, width: 50, height: 50, feather: 10 },
  { id: "full", label: "全面", x: 0, y: 0, width: 100, height: 100, feather: 0 },
  { id: "top", label: "上半分", x: 0, y: 0, width: 100, height: 50, feather: 0 },
  { id: "bottom", label: "下半分", x: 0, y: 50, width: 100, height: 50, feather: 0 },
  { id: "left", label: "左半分", x: 0, y: 0, width: 50, height: 100, feather: 0 },
  { id: "right", label: "右半分", x: 50, y: 0, width: 50, height: 100, feather: 0 },
] as const;

export type MaskPresetId = (typeof MASK_PRESETS)[number]["id"];

export function createMaskFromPreset(shape: MaskShape, presetId: MaskPresetId, id: string): ClipMask {
  const { x, y, width, height, feather } = MASK_PRESETS.find((preset) => preset.id === presetId) ?? MASK_PRESETS[0];
  return { id, shape, inverted: false, feather, x, y, width, height };
}
