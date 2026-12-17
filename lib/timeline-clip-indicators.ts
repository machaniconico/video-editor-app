import { normalizeAudioFade } from "./render-plan/audio-fx";

/** Markers closer than this (seconds) collapse into one diamond. */
export const KEYFRAME_MARKER_BUCKET_SEC = 0.05;
/** Absorbs float error such as 3.05 - 3 = 0.04999…, so markers exactly one bucket apart stay separate. */
const BUCKET_EPSILON = 1e-9;
export const KEYFRAME_MARKER_MIN_PCT = 2;
export const KEYFRAME_MARKER_MAX_PCT = 98;

export type KeyframeMarkerSource = "volume" | "visual";
export type KeyframeMarkerKind = KeyframeMarkerSource | "both";

export interface KeyframeMarkerInput {
  id?: string;
  /** Seconds relative to the clip start. */
  time: number;
  source: KeyframeMarkerSource;
}

export interface ClassifiedKeyframeMarker {
  key: string;
  /** Time of the first marker in the bucket. */
  time: number;
  /** Horizontal position inside the clip, clamped to 2..98. */
  leftPct: number;
  kind: KeyframeMarkerKind;
}

export interface ClipFadeFractions {
  fadeInPct: number;
  fadeOutPct: number;
}

export const KEYFRAME_MARKER_COLORS: Record<KeyframeMarkerKind, string> = {
  visual: "#FFD60A",
  volume: "#30D5C8",
  both: "#FF9F0A",
};

function clampPct(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

/**
 * Audio fade ramps of a clip as percentages of its visual width. Uses the same non-overlap
 * shrinking as the export plan, so `fadeInPct + fadeOutPct <= 100` and the result is never NaN.
 */
export function computeClipFadeFractions(
  clip: { audioFadeIn?: number; audioFadeOut?: number },
  visualDuration: number,
): ClipFadeFractions {
  if (!(Number.isFinite(visualDuration) && visualDuration > 0)) return { fadeInPct: 0, fadeOutPct: 0 };
  const fade = normalizeAudioFade(clip.audioFadeIn, clip.audioFadeOut, 0, visualDuration);
  if (!fade) return { fadeInPct: 0, fadeOutPct: 0 };
  const fadeInPct = clampPct((fade.inSec / visualDuration) * 100);
  // Floating-point rounding must never push the sum past the clip width.
  const fadeOutPct = Math.min(clampPct((fade.outSec / visualDuration) * 100), 100 - fadeInPct);
  return { fadeInPct, fadeOutPct };
}

export interface DraggedFadeParams {
  side: "in" | "out";
  /** Fade length (seconds) when the drag began. */
  startFadeSec: number;
  /** Horizontal finger travel in pixels since the drag began (right is positive). */
  deltaX: number;
  /** Pixels that one second of the clip occupies under the handle. */
  pixelsPerSecond: number;
  visualDuration: number;
  /** Length of the opposite fade; the two fades may never overlap. */
  otherFadeSec?: number;
}

const FADE_STEP_SEC = 0.1;

/**
 * Fade length after dragging a fade handle: the in-handle grows rightwards, the out-handle leftwards.
 * Clamped so the two fades never overlap (as `normalizeAudioFade` would otherwise shrink them) and
 * rounded to 0.1 s, so values under 0.05 s snap to 0. Unusable geometry yields 0.
 */
export function computeDraggedFadeDuration(params: DraggedFadeParams): number {
  const { side, startFadeSec, deltaX, pixelsPerSecond, visualDuration, otherFadeSec } = params;
  if (!(Number.isFinite(pixelsPerSecond) && pixelsPerSecond > 0)) return 0;
  if (!(Number.isFinite(visualDuration) && visualDuration > 0)) return 0;
  const start = Number.isFinite(startFadeSec) ? Math.max(0, startFadeSec) : 0;
  const travel = Number.isFinite(deltaX) ? deltaX : 0;
  const other = Number.isFinite(otherFadeSec) ? Math.min(visualDuration, Math.max(0, otherFadeSec as number)) : 0;
  const ceiling = Math.max(0, visualDuration - other);
  const raw = start + (side === "in" ? travel : -travel) / pixelsPerSecond;
  const clamped = Math.min(ceiling, Math.max(0, raw));
  const rounded = Math.round(clamped / FADE_STEP_SEC) * FADE_STEP_SEC;
  // Rounding up must not push past the ceiling; step down to the last 0.1 s that fits.
  const fitted = rounded > ceiling ? Math.floor(ceiling / FADE_STEP_SEC + 1e-9) * FADE_STEP_SEC : rounded;
  return Math.round(fitted * 10) / 10;
}

export interface FadeHandlePositions {
  /** Hit width actually used; shrunk when the clip is too narrow for two handles. */
  handleSize: number;
  inCenter: number;
  outCenter: number;
  inLeft: number;
  inRight: number;
  outLeft: number;
  outRight: number;
}

/**
 * Horizontal placement of the fade-in / fade-out handles inside a clip body of `clipWidth` pixels.
 * Each handle sits on its fade boundary but is kept on its own half of the clip, so even when
 * `fadeInPct + fadeOutPct === 100` the two hit areas touch at most (`inRight <= outLeft`) and the
 * later-rendered one can never steal the other's touch. `inset` keeps the centres off the clip edges.
 */
export function computeFadeHandlePositions(
  clipWidth: number,
  fadeInPct: number,
  fadeOutPct: number,
  handleSize: number,
  inset = 0,
): FadeHandlePositions {
  const width = Number.isFinite(clipWidth) ? Math.max(0, clipWidth) : 0;
  const size = Math.min(Number.isFinite(handleSize) ? Math.max(0, handleSize) : 0, width / 2);
  const half = size / 2;
  const mid = width / 2;
  const edge = Math.min(Math.max(half, Number.isFinite(inset) ? inset : 0), mid - half);
  const inX = (clampPct(fadeInPct) / 100) * width;
  const outX = width - (clampPct(fadeOutPct) / 100) * width;
  const inCenter = Math.min(Math.max(inX, edge), mid - half);
  const outCenter = Math.min(Math.max(outX, mid + half), width - edge);
  return {
    handleSize: size,
    inCenter,
    outCenter,
    inLeft: inCenter - half,
    inRight: inCenter + half,
    outLeft: outCenter - half,
    outRight: outCenter + half,
  };
}

/**
 * Horizontal position of the finger that owns a fade drag, or null when the event belongs to another
 * finger. `touchId` is the identifier captured on grant (null when the platform gave none, e.g. a mouse).
 */
export function fadeOwnerTouchX(
  touchId: string | null,
  event: {
    identifier?: number | string;
    pageX?: number;
    changedTouches?: readonly { identifier: number | string; pageX: number }[];
  },
): number | null {
  if (touchId === null) return Number.isFinite(event.pageX) ? (event.pageX as number) : null;
  const changed = event.changedTouches ?? [];
  if (changed.length > 0) {
    const own = changed.find((touch) => String(touch.identifier) === touchId);
    return own && Number.isFinite(own.pageX) ? own.pageX : null;
  }
  if (event.identifier !== undefined) {
    return String(event.identifier) === touchId && Number.isFinite(event.pageX) ? (event.pageX as number) : null;
  }
  // Nothing identifies the touch, so it cannot be attributed to another finger.
  return Number.isFinite(event.pageX) ? (event.pageX as number) : null;
}

/**
 * True when the finger that grabbed the fade handle is no longer down: `touches` (the fingers still on
 * screen) is reported and does not include it. Moves after that come from another finger and are ignored.
 */
export function isFadeOwnerLifted(
  touchId: string | null,
  event: { touches?: readonly { identifier: number | string }[] },
): boolean {
  if (touchId === null || !Array.isArray(event.touches)) return false;
  return !event.touches.some((touch) => String(touch.identifier) === touchId);
}

/**
 * Clip fields written when a fade drag is committed: only the dragged side, so the other side keeps
 * its stored value (an `undefined` fade must stay `undefined` to keep the linked-clip fallback alive).
 * Returns null when the dragged value did not change.
 */
export function fadeDragCommitPatch(
  side: "in" | "out",
  startFadeSec: number,
  draggedFadeSec: number,
): { audioFadeIn: number } | { audioFadeOut: number } | null {
  if (draggedFadeSec === startFadeSec) return null;
  return side === "in" ? { audioFadeIn: draggedFadeSec } : { audioFadeOut: draggedFadeSec };
}

/**
 * Groups markers that sit within `KEYFRAME_MARKER_BUCKET_SEC` of the first marker of their group,
 * remembering whether the group holds volume keyframes, visual keyframes, or both.
 * Non-finite times are dropped; out-of-range times are clamped onto the clip edges.
 */
export function classifyClipKeyframes(
  keyframes: readonly KeyframeMarkerInput[] | undefined,
  visualDuration: number,
): ClassifiedKeyframeMarker[] {
  if (!keyframes?.length || !(Number.isFinite(visualDuration) && visualDuration > 0)) return [];
  const sorted = keyframes
    .map((marker, index) => ({ marker, index }))
    .filter(({ marker }) => marker && Number.isFinite(marker.time))
    .sort((a, b) => a.marker.time - b.marker.time || a.index - b.index);

  const buckets: { key: string; time: number; volume: boolean; visual: boolean }[] = [];
  for (const { marker, index } of sorted) {
    let bucket = buckets[buckets.length - 1];
    if (!bucket || marker.time - bucket.time >= KEYFRAME_MARKER_BUCKET_SEC - BUCKET_EPSILON) {
      bucket = { key: marker.id ?? `${marker.source}-${index}`, time: marker.time, volume: false, visual: false };
      buckets.push(bucket);
    }
    if (marker.source === "volume") bucket.volume = true;
    else bucket.visual = true;
  }

  return buckets.map(({ key, time, volume, visual }) => ({
    key,
    time,
    leftPct: Math.min(KEYFRAME_MARKER_MAX_PCT, Math.max(KEYFRAME_MARKER_MIN_PCT, (time / visualDuration) * 100)),
    kind: volume && visual ? "both" : volume ? "volume" : "visual",
  }));
}
