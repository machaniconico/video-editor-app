/**
 * Clip-edge snapping for timeline move / trim gestures.
 * Anchors and edges are timeline seconds; trimStart / trimEnd are source seconds.
 */
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { clipEndTime, clipSpeed } from "./timeline-seek";

const SNAP_DISTANCE_PX = 8;
const SNAP_MAX_SECONDS = 0.25;
/** Shortest trim in source seconds (same limit as the non-snapping trim gesture). */
const MIN_TRIM_SECONDS = 0.5;
/** Absorbs floating point noise at inclusive limits and ties. */
const EPSILON = 1e-9;

export type SnapMode = "move" | "trim-left" | "trim-right";

/** The clip fields a snapped gesture changes. */
export type SnapPatch = Partial<Pick<TimelineClip, "trimStart" | "trimEnd" | "timelineOffset">>;

const isPositive = (value: number) => Number.isFinite(value) && value > 0;

/**
 * Snap targets for a gesture on one clip: the origin, the playhead, and both
 * edges of every other clip on a visible track.
 */
export function collectSnapAnchors(
  tracks: TimelineTrack[],
  trackId: string,
  clipId: string,
  playhead: number,
  extraAnchors?: readonly number[],
): number[] {
  const anchors = [0];
  if (Number.isFinite(playhead) && playhead >= 0) anchors.push(playhead);

  for (const track of tracks) {
    if (track.isHidden) continue;
    for (const clip of track.clips) {
      if (track.id === trackId && clip.id === clipId) continue;
      if (!isPositive(clip.speed)) continue;
      const start = clip.timelineOffset;
      const end = clipEndTime(clip);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
      anchors.push(start, end);
    }
  }
  if (extraAnchors) {
    for (const anchor of extraAnchors) {
      if (Number.isFinite(anchor) && anchor >= 0) anchors.push(anchor);
    }
  }
  return anchors;
}

/**
 * Returns the snapped clip fields for the current pointer position, or null when
 * nothing should snap (the caller then keeps its unsnapped geometry).
 *
 * `clip` is the clip as it was when the gesture started and `dx` is the total
 * horizontal pointer travel in pixels. The nearest anchor within
 * min(8px, 0.25s) wins; ties go to the earlier anchor.
 */
export function snapClipGesture({
  mode,
  clip,
  dx,
  pixelsPerSecond,
  anchors,
}: {
  mode: SnapMode;
  clip: TimelineClip;
  dx: number;
  pixelsPerSecond: number;
  anchors: readonly number[];
}): SnapPatch | null {
  const { timelineOffset, trimStart, trimEnd, duration } = clip;
  if (dx === 0 || !Number.isFinite(dx) || !isPositive(pixelsPerSecond) || !isPositive(clip.speed)) return null;
  if (!Number.isFinite(timelineOffset) || !Number.isFinite(trimStart) || !Number.isFinite(trimEnd)) return null;
  if (trimEnd <= trimStart || (mode === "trim-right" && !Number.isFinite(duration))) return null;

  const speed = clipSpeed(clip);
  const threshold = Math.min(SNAP_DISTANCE_PX / pixelsPerSecond, SNAP_MAX_SECONDS);
  const delta = dx / pixelsPerSecond;
  const matches: { distance: number; target: number; patch: SnapPatch }[] = [];

  const consider = (edge: number, target: number, patch: SnapPatch) => {
    const distance = Math.abs(edge - target);
    if (distance <= threshold + EPSILON) matches.push({ distance, target, patch });
  };
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  const isWithin = (value: number, min: number, max: number) =>
    min <= max && value >= min - EPSILON && value <= max + EPSILON;

  for (const target of anchors) {
    if (!Number.isFinite(target) || target < 0) continue;

    if (mode === "move") {
      const length = (trimEnd - trimStart) / speed;
      const leading = Math.max(0, timelineOffset + delta);
      consider(leading, target, { timelineOffset: target });
      // Snapping the trailing edge must not push the clip before the origin.
      if (target - length >= -EPSILON) {
        consider(leading + length, target, { timelineOffset: Math.max(0, target - length) });
      }
    } else if (mode === "trim-left") {
      const max = trimEnd - MIN_TRIM_SECONDS;
      const proposed = clamp(trimStart + delta, 0, max);
      const snapped = trimStart + (target - timelineOffset) * speed;
      if (!isWithin(snapped, 0, max)) continue;
      const edge = Math.max(0, timelineOffset + (proposed - trimStart) / speed);
      consider(edge, target, { trimStart: clamp(snapped, 0, max), timelineOffset: target });
    } else {
      const min = trimStart + MIN_TRIM_SECONDS;
      const proposed = clamp(trimEnd + delta, min, duration);
      const snapped = trimStart + (target - timelineOffset) * speed;
      if (!isWithin(snapped, min, duration)) continue;
      const edge = timelineOffset + (proposed - trimStart) / speed;
      consider(edge, target, { trimEnd: clamp(snapped, min, duration) });
    }
  }

  if (matches.length === 0) return null;
  const nearest = Math.min(...matches.map((m) => m.distance));
  return matches
    .filter((m) => m.distance <= nearest + EPSILON)
    .reduce((best, m) => (m.target < best.target ? m : best)).patch;
}
