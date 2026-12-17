import type { ClipBlur, ClipMask, TimelineClip } from "./editor-context";
import { BLUR_MODES, BLUR_TARGETS, isBlurRegion, normalizeBlur } from "./render-plan/blur";
import { normalizeMasks } from "./render-plan/mask";

export const BLUR_INTENSITY_MIN = 1;
export const BLUR_INTENSITY_MAX = 100;
export const BLUR_INTENSITY_STEP = 5;
export const DEFAULT_CLIP_BLUR: ClipBlur = { mode: "gaussian", intensity: 50, target: "clip" };
export const BLUR_MODE_LABELS = { gaussian: "ぼかし", mosaic: "モザイク" };
export const BLUR_TARGET_LABELS = { clip: "クリップ全体", mask: "マスク範囲" };

export function sanitizeClipBlur(raw: unknown): ClipBlur | undefined {
  const blur = normalizeBlur(raw, true);
  return blur && { ...blur, target: blur.target ?? "clip" };
}

const clampIntensity = (value: number) => Math.max(BLUR_INTENSITY_MIN, Math.min(BLUR_INTENSITY_MAX, value));

export function patchClipBlur(current: ClipBlur | undefined, patch: Partial<ClipBlur> | null): ClipBlur | undefined {
  if (!patch) return;
  const next = { ...(sanitizeClipBlur(current) ?? DEFAULT_CLIP_BLUR) };
  if (patch.mode && BLUR_MODES.includes(patch.mode)) next.mode = patch.mode;
  if (patch.target && BLUR_TARGETS.includes(patch.target)) next.target = patch.target;
  if (patch.intensity !== undefined && Number.isFinite(patch.intensity)) next.intensity = clampIntensity(patch.intensity);
  return next;
}

export const stepBlurIntensity = (intensity: number, direction: 1 | -1) =>
  clampIntensity(intensity + direction * BLUR_INTENSITY_STEP);

export const hasBlurRegionMasks = (masks: readonly ClipMask[] | undefined) => !!normalizeMasks(masks)?.length;

type BlurClip = Pick<TimelineClip, "blur" | "masks">;

export function blurStatus(clip: BlurClip) {
  const blur = sanitizeClipBlur(clip.blur);
  if (!blur) return "off";
  if (blur.target === "clip") return "clip";
  return hasBlurRegionMasks(clip.masks) ? "region" : "region-no-mask";
}

export const cutMasksOf = (clip: BlurClip) => isBlurRegion(clip.blur) ? undefined : clip.masks;
