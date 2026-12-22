/**
 * Pure math for editing keyframes directly on a plot: pixel <-> (time, value) mapping, handle hit
 * testing and the list edits a drag commits. No React, so both keyframe graphs share it.
 */
import {
  evaluateVolumeAt,
  findVolumeKeyframeNear,
  MAX_VOLUME_KEYFRAMES,
  sanitizeVolumeKeyframes,
  VOLUME_KEYFRAME_MAX,
  VOLUME_KEYFRAME_MIN,
  VOLUME_KEYFRAME_SNAP_SEC,
  type VolumeKeyframe,
} from "./audio-volume-keyframes";
import { isCompoundClip } from "./compound-clips";
import {
  interpolateKeyframes, KEYFRAME_PROPERTY_LABELS, type Keyframe, type KeyframeProperty,
} from "./keyframes";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { computeSpeedRampDuration } from "./speed-ramp";
import { MAX_TIMELINE_SECONDS, sanitizeClipTiming } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";

/**
 * Clip length on the timeline, computed from the source span directly. `clipEndTime - offset`
 * cancels badly (10 + 1.2 - 10 = 1.1999999999999993) and would hide a keyframe at the true end.
 * Non-finite or negative lengths become 0.
 */
export function clipTimelineDuration(
  clip: Pick<TimelineClip, "trimStart" | "trimEnd" | "timelineOffset" | "speed" | "speedRamp">,
): number {
  const timing = sanitizeClipTiming(clip);
  const span = timing.trimEnd - timing.trimStart;
  const raw = timing.speedRamp ? computeSpeedRampDuration(span, timing.speedRamp) : span / timing.speed;
  return Number.isFinite(raw) && raw > 0 ? Math.min(MAX_TIMELINE_SECONDS, raw) : 0;
}

export type PlotBounds = { width: number; height: number; padX: number; padY: number };

/**
 * Whether `time` lies inside [0, duration], allowing only float roundoff (not a real off-trim gap).
 * `10 + 1.2 - 10` differs from 1.2 by ~7e-16 and counts as inside; 1 vs 0.9999995 (5e-7) does not.
 * `scale` is the largest magnitude that took part in computing `time` (e.g. the clip offset).
 */
export function isWithinClipDuration(time: number, duration: number, scale = 1): boolean {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0) return false;
  const roundoff = Math.min(1e-9, 1e-11 * Math.max(1, Math.abs(duration), finiteOr(Math.abs(scale), 1)));
  return time >= -roundoff && time <= duration + roundoff;
}

export function collectClipKeyframeTimelineTimes(clip: TimelineClip): number[] {
  if (!Number.isFinite(clip.timelineOffset) || clip.timelineOffset < 0) return [];
  const duration = clipTimelineDuration(clip);
  if (!Number.isFinite(duration) || duration <= 0) return [];

  const times = new Set<number>();
  const keyframeLists: unknown[] = [clip.keyframes, clip.volumeKeyframes];
  if (Array.isArray(clip.masks)) {
    for (const mask of clip.masks) {
      if (mask != null) keyframeLists.push(mask.keyframes);
    }
  }
  for (const keyframes of keyframeLists) {
    if (!Array.isArray(keyframes)) continue;
    for (const kf of keyframes as unknown[]) {
      if (kf == null || typeof kf !== "object" || !("time" in kf) || typeof kf.time !== "number") continue;
      if (isWithinClipDuration(kf.time, duration)) times.add(clip.timelineOffset + kf.time);
    }
  }
  return [...times].sort((a, b) => a - b);
}

const DEFAULT_KEYFRAME_JUMP_EPSILON = 0.005;

export function findAdjacentKeyframeTime(
  tracks: readonly TimelineTrack[],
  currentTime: number,
  direction: "prev" | "next",
  options?: { selectedClip?: { trackId: string; clipId: string } | null; epsilon?: number },
): number | null {
  const time = Number.isFinite(currentTime) ? currentTime : 0;
  const { selectedClip, epsilon = DEFAULT_KEYFRAME_JUMP_EPSILON } = options ?? {};
  const margin = Number.isFinite(epsilon) ? Math.max(0, epsilon) : DEFAULT_KEYFRAME_JUMP_EPSILON;
  let times: number[];
  if (selectedClip) {
    const clip = tracks.find((track) => track.id === selectedClip.trackId)
      ?.clips.find((clip) => clip.id === selectedClip.clipId);
    if (!clip) return null;
    times = collectClipKeyframeTimelineTimes(clip);
  } else {
    const visibleTimes = new Set<number>();
    for (const track of tracks) {
      if (track.isHidden) continue;
      for (const clip of track.clips) {
        if (clip.isDisabled) continue;
        for (const keyframeTime of collectClipKeyframeTimelineTimes(clip)) visibleTimes.add(keyframeTime);
      }
    }
    times = [...visibleTimes].sort((a, b) => a - b);
  }

  if (direction === "next") return times.find((keyframeTime) => keyframeTime > time + margin) ?? null;
  for (let i = times.length - 1; i >= 0; i--) {
    if (times[i] < time - margin) return times[i];
  }
  return null;
}

export type ToggleKeyframeBlockReason = "missing" | "locked" | "unsupported" | "out-of-range" | "keyframe-limit";

const TRANSFORM_KEYFRAME_PROPERTIES = ["x", "y", "scale", "rotation", "opacity"] as const;

export function toggleClipTransformKeyframeAtPlayhead(
  tracks: readonly TimelineTrack[],
  trackId: string,
  clipId: string,
  currentTime: number,
  options?: { epsilon?: number; idPrefix?: string },
): { ok: true; tracks: TimelineTrack[]; action: "added" | "removed"; localTime: number; affectedCount: number }
  | { ok: false; reason: Exclude<ToggleKeyframeBlockReason, "keyframe-limit"> } {
  const track = tracks.find((track) => track.id === trackId);
  const clip = track?.clips.find((clip) => clip.id === clipId);
  if (!track || !clip) return { ok: false, reason: "missing" };
  if (isTrackLocked(track)) return { ok: false, reason: "locked" };
  if (track.type !== "video" || isCompoundClip(clip)) {
    return { ok: false, reason: "unsupported" };
  }

  const duration = clipTimelineDuration(clip);
  const localTime = currentTime - clip.timelineOffset;
  if (!Number.isFinite(currentTime) || !Number.isFinite(clip.timelineOffset) || !isWithinClipDuration(localTime, duration)) {
    return { ok: false, reason: "out-of-range" };
  }

  const time = clamp(localTime, 0, duration);
  const { epsilon = DEFAULT_KEYFRAME_JUMP_EPSILON, idPrefix } = options ?? {};
  const margin = Number.isFinite(epsilon) ? Math.max(0, epsilon) : DEFAULT_KEYFRAME_JUMP_EPSILON;
  const existing = Array.isArray(clip.keyframes)
    ? clip.keyframes.filter((kf): kf is Keyframe => kf != null && typeof kf === "object"
      && typeof kf.time === "number" && Number.isFinite(kf.time))
    : [];
  const isVisible = (kf: Keyframe) => isWithinClipDuration(kf.time, duration);
  // Converting from timeline time to clip-local time can carry roundoff from the timeline offset.
  const timelineScale = Math.max(Math.abs(currentTime), Math.abs(clip.timelineOffset));
  const remaining = existing.filter((kf) =>
    !isVisible(kf) || !isSameClipKeyframeTime(kf.time, time, margin, timelineScale));

  let keyframes: Keyframe[];
  let action: "added" | "removed";
  let affectedCount: number;
  if (remaining.length < existing.length) {
    keyframes = remaining;
    action = "removed";
    affectedCount = existing.length - remaining.length;
  } else {
    const visible = existing.filter(isVisible);
    const activeProperties = TRANSFORM_KEYFRAME_PROPERTIES.filter((property) => visible.some((kf) => kf.property === property));
    const properties = activeProperties.length ? activeProperties : TRANSFORM_KEYFRAME_PROPERTIES;
    const basePrefix = `kf_${clip.id}_${time}`;
    let prefix = idPrefix ?? basePrefix;
    // A moved keyframe keeps its original ID even after its old time becomes available.
    if (idPrefix === undefined) {
      for (let suffix = 1; existing.some((kf) => typeof kf.id === "string" && kf.id.startsWith(`${prefix}_`)); suffix++) {
        prefix = `${basePrefix}-${suffix}`;
      }
    }
    const created = properties.map<Keyframe>((property, index) => ({
      id: `${prefix}_${property}_${index}`,
      time,
      property,
      value: interpolateKeyframes(existing, property, time),
      easing: "ease-in-out",
    }));
    keyframes = [...existing, ...created].sort((a, b) => a.time - b.time);
    action = "added";
    affectedCount = created.length;
  }

  const updatedTracks = tracks.map((item) => item === track
    ? { ...track, clips: track.clips.map((item) => item === clip ? { ...clip, keyframes } : item) }
    : item);
  return { ok: true, tracks: updatedTracks, action, localTime: time, affectedCount };
}

export function toggleClipVolumeKeyframeAtPlayhead(
  tracks: readonly TimelineTrack[],
  trackId: string,
  clipId: string,
  currentTime: number,
  options?: { epsilon?: number },
): { ok: true; tracks: TimelineTrack[]; action: "added" | "removed"; localTime: number; volume?: number }
  | { ok: false; reason: ToggleKeyframeBlockReason } {
  const track = tracks.find((track) => track.id === trackId);
  const clip = track?.clips.find((clip) => clip.id === clipId);
  if (!track || !clip) return { ok: false, reason: "missing" };
  if (isTrackLocked(track)) return { ok: false, reason: "locked" };
  if ((track.type !== "video" && track.type !== "audio") || isCompoundClip(clip)) {
    return { ok: false, reason: "unsupported" };
  }

  const duration = clipTimelineDuration(clip);
  const localTime = currentTime - clip.timelineOffset;
  const timelineScale = Math.max(Math.abs(currentTime), Math.abs(clip.timelineOffset));
  if (!Number.isFinite(currentTime) || !Number.isFinite(clip.timelineOffset)
    || !isWithinClipDuration(localTime, duration, timelineScale)) {
    return { ok: false, reason: "out-of-range" };
  }

  const time = clamp(localTime, 0, duration);
  const { epsilon = DEFAULT_KEYFRAME_JUMP_EPSILON } = options ?? {};
  const margin = Number.isFinite(epsilon) ? Math.max(0, epsilon) : DEFAULT_KEYFRAME_JUMP_EPSILON;
  const sanitized = sanitizeVolumeKeyframes(clip.volumeKeyframes) ?? [];
  const isVisible = (keyframe: VolumeKeyframe) => isWithinClipDuration(keyframe.time, duration);
  const visible = sanitized.filter(isVisible);
  const hidden = sanitized.filter((keyframe) => !isVisible(keyframe));
  const remaining = visible.filter((keyframe) => !isSameClipKeyframeTime(keyframe.time, time, margin, timelineScale));
  const removed = remaining.length < visible.length;
  if (!removed && sanitized.length >= MAX_VOLUME_KEYFRAMES) return { ok: false, reason: "keyframe-limit" };

  const volume = removed ? undefined : evaluateVolumeAt(sanitized, time);
  const volumeKeyframes = sanitizeVolumeKeyframes(volume === undefined
    ? [...remaining, ...hidden]
    : [...visible, { time, volume, easing: "linear" }, ...hidden]);
  const updatedTracks = tracks.map((item) => item === track
    ? { ...track, clips: track.clips.map((item) => item === clip ? { ...clip, volumeKeyframes } : item) }
    : item);
  return volume === undefined
    ? { ok: true, tracks: updatedTracks, action: "removed", localTime: time }
    : { ok: true, tracks: updatedTracks, action: "added", localTime: time, volume };
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Drawable length of one axis; 0 when the padding leaves no room. */
function innerSize(size: number, pad: number): number {
  return Math.max(0, finiteOr(size, 0) - 2 * Math.max(0, finiteOr(pad, 0)));
}

/** Position of `value` inside [min, max] as 0..1; 0 for an empty or invalid range. */
function fractionOf(value: number, min: number, max: number): number {
  if (!(max > min) || !Number.isFinite(max - min)) return 0;
  return clamp((finiteOr(value, min) - min) / (max - min), 0, 1);
}

/** Pixel position of a point; time runs left to right, value bottom to top. Always inside the plot. */
export function timeValueToPixel(
  time: number, value: number, duration: number, minVal: number, maxVal: number, bounds: PlotBounds,
): { x: number; y: number } {
  const padX = Math.max(0, finiteOr(bounds.padX, 0));
  const padY = Math.max(0, finiteOr(bounds.padY, 0));
  const height = innerSize(bounds.height, padY);
  return {
    x: padX + fractionOf(time, 0, duration) * innerSize(bounds.width, padX),
    y: padY + (1 - fractionOf(value, minVal, maxVal)) * height,
  };
}

/** Inverse of `timeValueToPixel`, clamped to [0, duration] x [minVal, maxVal]. */
export function pixelToTimeValue(
  px: number, py: number, duration: number, minVal: number, maxVal: number, bounds: PlotBounds,
): { time: number; value: number } {
  const padX = Math.max(0, finiteOr(bounds.padX, 0));
  const padY = Math.max(0, finiteOr(bounds.padY, 0));
  const width = innerSize(bounds.width, padX);
  const height = innerSize(bounds.height, padY);
  const length = Math.max(0, finiteOr(duration, 0));
  const low = finiteOr(minVal, 0);
  const high = Math.max(low, finiteOr(maxVal, low));
  const tx = width > 0 ? clamp((finiteOr(px, padX) - padX) / width, 0, 1) : 0;
  const ty = height > 0 ? clamp(1 - (finiteOr(py, padY + height) - padY) / height, 0, 1) : 0;
  return { time: clamp(tx * length, 0, length), value: clamp(low + ty * (high - low), low, high) };
}

/** Closest handle within `hitRadiusPx` (inclusive); ties keep the earlier handle. */
export function findNearestHandle<T>(
  px: number, py: number, handles: readonly { x: number; y: number; item: T }[], hitRadiusPx = 22,
): { index: number; item: T; distance: number } | null {
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  let best: { index: number; item: T; distance: number } | null = null;
  for (let index = 0; index < handles.length; index++) {
    const { x, y, item } = handles[index];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const distance = Math.hypot(x - px, y - py);
    if (distance <= hitRadiusPx && (!best || distance < best.distance)) best = { index, item, distance };
  }
  return best;
}

/**
 * Moves the point at `index` of the sanitized list. Its easing travels with it, and any other point
 * it lands on (within the snap tolerance the volume editor treats as "the same point") is replaced.
 * Hidden points past the trim end (`time > duration`) are never replaced: they are not on screen.
 */
export function moveVolumeKeyframeAtIndex(
  keys: readonly VolumeKeyframe[] | undefined, index: number, nextTime: number, nextVolume: number, duration: number,
): VolumeKeyframe[] | undefined {
  const sorted = sanitizeVolumeKeyframes(keys);
  const target = sorted?.[index];
  if (!sorted || !target) return sorted;
  const time = clamp(finiteOr(nextTime, target.time), 0, Math.max(0, finiteOr(duration, 0)));
  const volume = clamp(finiteOr(nextVolume, target.volume), VOLUME_KEYFRAME_MIN, VOLUME_KEYFRAME_MAX);
  const maxTime = Math.max(0, finiteOr(duration, 0));
  const others = sorted.filter((key, i) =>
    i !== index && (!isWithinClipDuration(key.time, maxTime)
      || Math.abs(key.time - time) > VOLUME_KEYFRAME_SNAP_SEC + Number.EPSILON * Math.max(1, time, key.time)));
  return sanitizeVolumeKeyframes([...others, { time, volume, easing: target.easing }]);
}

/** Half of the 0.01s time grid: two keyframes of one property this close are the same point. */
const CLIP_KEYFRAME_COLLISION_SEC = 0.005;

function isSameClipKeyframeTime(a: number, b: number, margin = CLIP_KEYFRAME_COLLISION_SEC, scale = 1): boolean {
  return Math.abs(a - b) <= margin + Number.EPSILON * Math.max(scale, Math.abs(a), Math.abs(b), 1);
}

/**
 * Keyframe of `property` that a new point at `time` would land on (same tolerance as
 * `moveClipKeyframe`), closest first. A tap there must edit it instead of adding a second point at
 * the same time, which playback would ignore. With `maxVisibleTime`, hidden points past it (off-trim)
 * are ignored, so a tap at the visible edge never grabs them.
 */
export function findCollidingClipKeyframe(
  keyframes: readonly Keyframe[], property: KeyframeProperty, time: number, maxVisibleTime?: number,
): Keyframe | undefined {
  if (!Number.isFinite(time)) return undefined;
  let best: Keyframe | undefined;
  for (const kf of keyframes) {
    if (kf.property !== property || !Number.isFinite(kf.time) || !isSameClipKeyframeTime(kf.time, time)) continue;
    if (maxVisibleTime !== undefined && !isWithinClipDuration(kf.time, maxVisibleTime)) continue;
    if (!best || Math.abs(kf.time - time) < Math.abs(best.time - time)) best = kf;
  }
  return best;
}

/**
 * Moves one clip keyframe; time snaps to 0.01s and value to the precision of its property. Another
 * keyframe of the same property that it lands on is replaced, so the moved value is the one that
 * plays; hidden points past the trim end (`time > duration`) are never replaced. The moved time
 * stays inside [0, duration] even when the 0.01s grid would round past it. Non-finite or inverted
 * input leaves the list as it was.
 */
export function moveClipKeyframe(
  allKeyframes: readonly Keyframe[], id: string, nextTime: number, nextValue: number,
  duration: number, minVal: number, maxVal: number,
): Keyframe[] {
  const target = allKeyframes.find((kf) => kf.id === id);
  const usable = [nextTime, nextValue, duration, minVal, maxVal].every(Number.isFinite)
    && duration >= 0 && maxVal >= minVal;
  if (!target || !usable) return [...allKeyframes];
  const time = clamp(Math.round(nextTime * 100) / 100, 0, duration);
  const scale = (KEYFRAME_PROPERTY_LABELS[target.property]?.step ?? 1) >= 1 ? 1 : 10;
  // `+ 0` turns a rounded -0 into 0.
  const value = clamp(Math.round(nextValue * scale) / scale, minVal, maxVal) + 0;
  const collides = (kf: Keyframe) =>
    kf.property === target.property && isWithinClipDuration(kf.time, duration) && isSameClipKeyframeTime(kf.time, time);
  return allKeyframes
    .filter((kf) => kf.id === id || !collides(kf))
    .map((kf) => (kf.id === id ? { ...kf, time, value } : kf));
}

/** What a drag on a clip keyframe lane was started against. */
export type ClipKeyframeDragTarget = {
  source: readonly Keyframe[];
  id: string;
  property: KeyframeProperty;
  duration: number;
};

/**
 * False once the lane shows another property, clip length or keyframe list: the bounds or the data
 * the drag was computed from are gone, so its draft must be neither drawn nor committed.
 */
export function isClipKeyframeDragCurrent(
  drag: ClipKeyframeDragTarget, keyframes: readonly Keyframe[], property: KeyframeProperty, duration: number,
): boolean {
  return drag.source === keyframes && drag.property === property && drag.duration === duration
    && keyframes.some((kf) => kf.id === drag.id && kf.property === property);
}

/**
 * Value curve of one property, evaluated exactly like playback. Keyframe times are sampled in
 * addition to the even steps, so the drawn line passes through every handle. Keyframes with a
 * non-finite time or value are left out.
 */
export function sampleKeyframeCurve(
  propertyKeyframes: readonly Keyframe[], duration: number, defaultValue: number, steps = 48,
): { time: number; value: number }[] {
  const length = Math.max(0, finiteOr(duration, 0));
  const count = Number.isFinite(steps) ? Math.min(256, Math.max(1, Math.round(steps))) : 48;
  const keys = propertyKeyframes.filter((kf) => Number.isFinite(kf.time) && Number.isFinite(kf.value));
  const times = new Set<number>();
  for (let i = 0; i <= count; i++) times.add(length === 0 ? 0 : (length * i) / count);
  for (const { time } of keys) {
    if (time > 0 && time < length) times.add(time);
  }
  const property = keys[0]?.property;
  const fallback = finiteOr(defaultValue, 0);
  return [...times]
    .sort((a, b) => a - b)
    .map((time) => ({ time, value: property ? interpolateKeyframes(keys, property, time) : fallback }));
}

/** What a drag on the volume envelope was started against. */
export type VolumeKeyframeDragTarget = {
  clipId: string;
  source: readonly VolumeKeyframe[] | undefined;
  duration: number;
};

/**
 * False once the envelope shows another clip, clip length or stored list: the drag's time bounds
 * or index no longer describe what is on screen, so its draft must be neither drawn nor committed.
 */
export function isVolumeKeyframeDragCurrent(
  drag: VolumeKeyframeDragTarget, clipId: string, source: readonly VolumeKeyframe[] | undefined, duration: number,
): boolean {
  return drag.clipId === clipId && drag.source === source && drag.duration === duration;
}

/**
 * Tap-to-add on the volume graph. Only points inside [0, duration] can snap, so a hidden point past
 * the trim end is never mutated by a tap at the visible edge; it stays untouched next to the new one.
 */
export function upsertVisibleVolumeKeyframe(
  keys: readonly VolumeKeyframe[] | undefined, time: number, volume: number, duration: number,
): VolumeKeyframe[] | undefined {
  const sanitized = sanitizeVolumeKeyframes(keys);
  if (!Number.isFinite(duration) || duration <= 0) return sanitized;
  const clampedTime = clamp(finiteOr(time, 0), 0, duration);
  const clampedVolume = clamp(finiteOr(volume, VOLUME_KEYFRAME_MIN), VOLUME_KEYFRAME_MIN, VOLUME_KEYFRAME_MAX);
  const all = sanitized ?? [];
  const visible = all.filter((k) => isWithinClipDuration(k.time, duration));
  const hidden = all.filter((k) => !isWithinClipDuration(k.time, duration));
  const index = findVolumeKeyframeNear(visible, clampedTime);
  if (index >= 0) {
    const updated = visible.map((k, i) => (i === index ? { ...k, volume: clampedVolume } : k));
    return sanitizeVolumeKeyframes([...updated, ...hidden]);
  }
  if (all.length >= MAX_VOLUME_KEYFRAMES) return sanitized;
  const inserted: VolumeKeyframe = { time: clampedTime, volume: clampedVolume, easing: "linear" };
  return sanitizeVolumeKeyframes([...visible, inserted, ...hidden].sort((a, b) => a.time - b.time));
}
