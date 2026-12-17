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
