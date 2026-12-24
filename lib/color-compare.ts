import type { AdjustmentLayer, ColorAdjustments, VideoFilter, VideoProject } from "./editor-context";
import { DEFAULT_COLOR_ADJUSTMENTS } from "./editor-context";
import { isSameValue, stagedEditsOverwrittenBy, type EditorLocalState } from "./editor-sync";
import { sanitizeColorWheels, sanitizeHslAdjustments } from "./engine/hsl-color";
import { sanitizeToneCurves } from "./engine/tone-curves";

/**
 * Colour grading before / after comparison. Pure UI-state helpers: nothing here is persisted or
 * pushed to the undo history; the "before" look is a derived, throwaway copy of the project.
 */
export type ColorCompareMode = "off" | "before" | "split";

export const COLOR_COMPARE_MODE_LABELS: Record<ColorCompareMode, string> = {
  off: "オフ",
  before: "適用前",
  split: "分割比較",
};

export const DEFAULT_SPLIT_RATIO = 0.5;
export const MIN_SPLIT_RATIO = 0.05;
export const MAX_SPLIT_RATIO = 0.95;

const COMPARE_MODES: readonly ColorCompareMode[] = ["off", "before", "split"];

/** Clamps a split position to [MIN, MAX]; anything that is not a finite number becomes the centre. */
export function clampSplitRatio(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SPLIT_RATIO;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, value));
}

/** Split ratio after the divider travelled `deltaX` px inside a frame `frameWidth` px wide. */
export function computeSplitRatioFromDrag(startRatio: number, deltaX: number, frameWidth: number): number {
  if (!Number.isFinite(frameWidth) || frameWidth <= 0 || !Number.isFinite(deltaX)) return clampSplitRatio(startRatio);
  return clampSplitRatio(startRatio + deltaX / frameWidth);
}

/** off → before → split → off. An unknown value restarts the cycle at "before". */
export function nextCompareMode(current: ColorCompareMode): ColorCompareMode {
  const index = COMPARE_MODES.indexOf(current);
  return index < 0 ? "before" : COMPARE_MODES[(index + 1) % COMPARE_MODES.length];
}

export function nextFilterPreset<T extends { id: string }>(
  presets: readonly T[],
  currentFilterId: string | null | undefined,
): T | null {
  if (!presets.length) return null;
  if (!currentFilterId) return presets[1] ?? presets[0];
  const index = presets.findIndex((preset) => preset.id === currentFilterId);
  return index < 0 ? presets[0] : presets[(index + 1) % presets.length];
}

/**
 * The split compare is a paused-frame view: while playing both sides would show the same ungraded
 * video. True only on a real play start (paused → playing) inside the split, so entering the split
 * while already playing (which pauses playback) never immediately exits it again.
 */
export function shouldExitSplitOnPlay(mode: ColorCompareMode, wasPlaying: boolean, isPlaying: boolean): boolean {
  return mode === "split" && !wasPlaying && isPlaying;
}

const SLIDER_KEYS = [
  "brightness", "contrast", "saturation", "exposure", "temperature",
  "highlights", "shadows", "sharpness", "fade", "vignetteAmount",
] as const satisfies readonly (keyof ColorAdjustments)[];

/** True when any slider differs from its default, or HSL / wheels / curves would change a pixel. */
function hasActiveColorAdjustments(adjustments: ColorAdjustments | null | undefined): boolean {
  if (!adjustments) return false;
  for (const key of SLIDER_KEYS) {
    const value = adjustments[key];
    if (typeof value === "number" && Number.isFinite(value) && value !== DEFAULT_COLOR_ADJUSTMENTS[key]) return true;
  }
  return sanitizeHslAdjustments(adjustments.hsl) !== null
    || sanitizeColorWheels(adjustments.colorWheels) !== null
    || sanitizeToneCurves(adjustments.toneCurves) !== undefined;
}

export type LookAdjustmentParams = {
  filterId?: string;
  filterIntensity?: number;
  customLutData?: string;
  colorAdjustments?: ColorAdjustments | null;
  adjustmentLayers?: readonly AdjustmentLayer[];
};

/** Whether there is any grade worth comparing against the untouched original. */
export function hasActiveLookAdjustments(params: LookAdjustmentParams): boolean {
  const { filterId, filterIntensity, customLutData, colorAdjustments, adjustmentLayers } = params;
  // An unset intensity means "full" (the editor defaults it to 100).
  const intensityOn = filterIntensity === undefined || (Number.isFinite(filterIntensity) && filterIntensity > 0);
  if (filterId && filterId !== "original" && intensityOn) return true;
  if (customLutData) return true;
  if (hasActiveColorAdjustments(colorAdjustments)) return true;
  return (adjustmentLayers ?? []).some((layer) => {
    if (!layer.isVisible) return false;
    const { filter } = layer;
    const filterOn = !!filter && (Boolean(filter.customLutData) || (filter.id !== "original" && filter.intensity > 0));
    return filterOn || hasActiveColorAdjustments(layer.colorAdjustments);
  });
}

/** A selected preset can be reset even when its intensity is zero. */
export function hasResettableProjectLook(
  staged: Omit<LookAdjustmentParams, "adjustmentLayers">,
  persisted?: Omit<LookAdjustmentParams, "adjustmentLayers">,
): boolean {
  const isResettable = (look: Omit<LookAdjustmentParams, "adjustmentLayers">) =>
    hasActiveLookAdjustments(look) || Boolean(look.filterId && look.filterId !== "original");
  return isResettable(staged) || (persisted !== undefined && isResettable(persisted));
}

/** Preserve staged edits for Undo, skipping any step that leaves the project look unchanged. */
export function planProjectLookReset(
  local: EditorLocalState,
  project: VideoProject,
  filterName: (id: string) => string,
): Partial<VideoProject>[] {
  const resetPayload = { filter: null, colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS } };
  const stagedCommit = stagedEditsOverwrittenBy(local, project, resetPayload, filterName);
  const payloads: Partial<VideoProject>[] = [];
  let current: Pick<VideoProject, "filter" | "colorAdjustments"> = {
    filter: project.filter,
    colorAdjustments: project.colorAdjustments,
  };
  for (const payload of [stagedCommit, resetPayload]) {
    if (!payload) continue;
    const next = { ...current, ...payload };
    if (isSameValue(current.filter ?? null, next.filter ?? null)
      && isSameValue(current.colorAdjustments ?? DEFAULT_COLOR_ADJUSTMENTS, next.colorAdjustments ?? DEFAULT_COLOR_ADJUSTMENTS)) {
      continue;
    }
    payloads.push(payload);
    current = next;
  }
  return payloads;
}

/**
 * A look-free shallow copy of the project, used only to render the "Before" preview and scopes.
 * The input is never mutated, so the project state and undo history stay untouched.
 */
export function buildBypassedLookProject<T extends VideoProject>(project: T): T {
  return {
    ...project,
    filter: null,
    colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS },
    adjustmentLayers: [],
  };
}

export type StagedLook = {
  filter: VideoFilter | null;
  colorAdjustments: ColorAdjustments;
  adjustmentLayers?: readonly AdjustmentLayer[];
};

/**
 * The project as it would look with the staged (not yet applied) grade, so Compare works before
 * "Apply". A shallow copy: the input, the undo history and the saved project are never touched.
 */
export function buildGradedPreviewProject<T extends VideoProject>(project: T, staged: StagedLook): T {
  return {
    ...project,
    filter: staged.filter,
    colorAdjustments: staged.colorAdjustments,
    adjustmentLayers: staged.adjustmentLayers ? [...staged.adjustmentLayers] : project.adjustmentLayers,
  };
}

export type AlignedSplitFrames<T extends { frameIndex: number }> = { after: T; before: T };

/**
 * Pairs the graded (after) and look-free (before) paused frames of the split compare. The two
 * frames are rendered one after another, so after a seek one side can briefly hold the new frame
 * while the other still holds the old one: two different frame indices are never shown together.
 * Until a matching pair exists, the last matching pair (`previousAligned`) is held, else nothing.
 * `false` means "no paused frame at all" (web, playing, native surface): there is nothing to hold.
 * When the inputs are the very objects of `previousAligned`, that pair is returned unchanged so the
 * caller can tell a new pair (new object) from the held one by identity.
 */
export function alignSplitFrames<T extends { frameIndex: number }>(
  after: T | null | false | undefined,
  before: T | null | false | undefined,
  previousAligned?: AlignedSplitFrames<T> | null,
): { after: T | null; before: T | null; aligned: AlignedSplitFrames<T> | null } {
  const held = previousAligned ?? null;
  const hold = () => (held ? { after: held.after, before: held.before, aligned: held } : { after: null, before: null, aligned: null });
  if (after && before) {
    if (after.frameIndex !== before.frameIndex) return hold();
    if (held && held.after === after && held.before === before) return { after, before, aligned: held };
    return { after, before, aligned: { after, before } };
  }
  // No original frame will come (not composited): the graded frame alone is never mismatched.
  if (after && before === false) return { after, before: null, aligned: null };
  // Both sides off: paused frames are not shown at all, so do not keep a stale pair on screen.
  if (after === false && before === false) return { after: null, before: null, aligned: null };
  // One side (or both) still rendering.
  return hold();
}

function cssNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

function cssSlider(value: unknown, min = -1): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(1, value / 100)) : 0;
}

/**
 * Approximates the colour sliders with a CSS filter, for the web split compare where no paused
 * frame is composited (the look is otherwise invisible there). Mirrors the LUT engine's mapping:
 * brightness ±50% / exposure ±1 EV multiply, contrast and saturation 0..2, fade = contrast toward
 * grey by up to 25%, highlights / shadows as small brightness + contrast tweaks, warm temperature
 * as sepia and cool as a hue shift. `undefined` when neutral.
 */
export function buildWebColorCssFilter(colorAdj: ColorAdjustments | null | undefined): string | undefined {
  if (!colorAdj) return undefined;
  const parts: string[] = [];
  const brightness = cssSlider(colorAdj.brightness);
  const exposure = cssSlider(colorAdj.exposure);
  const contrast = cssSlider(colorAdj.contrast);
  const saturation = cssSlider(colorAdj.saturation);
  const temperature = cssSlider(colorAdj.temperature);
  const fade = cssSlider(colorAdj.fade, 0);
  const highlights = cssSlider(colorAdj.highlights);
  const shadows = cssSlider(colorAdj.shadows);
  // Highlights brighten by up to ±15% and add up to ±10% contrast; shadows lift by up to ±10% and
  // soften contrast by up to ±15%. Folded into the brightness / contrast terms (always > 0).
  const toneBrightness = (1 + highlights * 0.15) * (1 + shadows * 0.1);
  const toneContrast = (1 + highlights * 0.1) * (1 - shadows * 0.15);
  if (brightness !== 0 || exposure !== 0 || toneBrightness !== 1) {
    parts.push(`brightness(${cssNumber((1 + brightness / 2) * 2 ** exposure * toneBrightness)})`);
  }
  if (contrast !== 0 || toneContrast !== 1) parts.push(`contrast(${cssNumber((1 + contrast) * toneContrast)})`);
  if (fade !== 0) parts.push(`contrast(${cssNumber(1 - fade / 4)})`);
  if (saturation !== 0) parts.push(`saturate(${cssNumber(1 + saturation)})`);
  if (temperature > 0) parts.push(`sepia(${cssNumber(temperature * 0.4)})`);
  if (temperature < 0) parts.push(`hue-rotate(${cssNumber(temperature * 30)}deg)`);
  return parts.length > 0 ? parts.join(" ") : undefined;
}
