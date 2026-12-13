/**
 * Pure seek math between the timeline axis (output seconds) and the player's source axis.
 * trimStart / trimEnd are source seconds; timelineOffset and clip ends are timeline seconds.
 */
import type { TimelineClip } from "./editor-context";
import { sliceKeyframesForSubclip } from "./keyframe-split";
import {
  computeSpeedRampDuration, mapSourceToTimelineTime, mapTimelineToSourceTime,
  sanitizeSpeedRamp, splitSpeedRamp,
} from "./speed-ramp";

/** Safe clip speed range; contains the UI range (0.25x-10x) so valid speeds are never changed. */
export const MIN_CLIP_SPEED = 0.0625;
export const MAX_CLIP_SPEED = 16;
/** Bounds corrupt timing values while allowing timelines longer than 24 hours. */
export const MAX_TIMELINE_SECONDS = 10_000_000;
/** Upper bound for ruler ticks, so a tiny interval can never build a huge array. */
export const MAX_RULER_MARKS = 10_000;

type ClipTiming = Pick<TimelineClip, "trimStart" | "trimEnd" | "timelineOffset" | "speed" | "speedRamp">;

/** Clip speed clamped to the safe range; non-finite or non-positive speed plays at 1x. */
export function clipSpeed(clip: Pick<TimelineClip, "speed">): number {
  const s = clip.speed;
  if (!Number.isFinite(s) || s <= 0) return 1;
  return Math.min(MAX_CLIP_SPEED, Math.max(MIN_CLIP_SPEED, s));
}

/** Timeline length clamped to [0, MAX_TIMELINE_SECONDS]; non-finite values become 0. */
export function safeTimelineDuration(duration: number): number {
  return Number.isFinite(duration) && duration > 0 ? Math.min(MAX_TIMELINE_SECONDS, duration) : 0;
}

/** Invalid source timestamps fall back to the start of the source. */
export function sanitizeSourceTime(time: number): number {
  return Number.isFinite(time) && time > 0 ? time : 0;
}

/**
 * Clip timing with corrupt fields repaired; every helper reads timing through this.
 * timelineOffset / trimStart: non-finite or negative -> 0; trimEnd: non-finite or < trimStart -> trimStart.
 */
export function sanitizeClipTiming(clip: ClipTiming): ClipTiming {
  const timelineOffset = Number.isFinite(clip.timelineOffset) && clip.timelineOffset > 0 ? clip.timelineOffset : 0;
  const trimStart = sanitizeSourceTime(clip.trimStart);
  const trimEnd = Number.isFinite(clip.trimEnd) && clip.trimEnd >= trimStart ? clip.trimEnd : trimStart;
  return { timelineOffset, trimStart, trimEnd, speed: clipSpeed(clip), ...(
    clip.speedRamp ? { speedRamp: sanitizeSpeedRamp(clip.speedRamp) } : {}
  ) };
}

function outputDuration(clip: ClipTiming): number {
  const span = clip.trimEnd - clip.trimStart;
  return clip.speedRamp ? computeSpeedRampDuration(span, clip.speedRamp) : span / clip.speed;
}

function sourceOffsetAt(clip: ClipTiming, timelineOffset: number): number {
  return clip.speedRamp
    ? mapTimelineToSourceTime(timelineOffset, clip.trimEnd - clip.trimStart, clip.speedRamp)
    : timelineOffset * clip.speed;
}

/** Timeline second where the clip ends; always finite. */
export function clipEndTime(clip: ClipTiming): number {
  const c = sanitizeClipTiming(clip);
  const length = outputDuration(c);
  return Math.min(MAX_TIMELINE_SECONDS, Number.isFinite(length) ? c.timelineOffset + Math.max(0, length) : c.timelineOffset);
}

/** End used by trim gestures, which validate raw constant-speed geometry themselves. */
export function clipEndTimeForEdit(clip: ClipTiming): number {
  return sanitizeSpeedRamp(clip.speedRamp)
    ? clipEndTime(clip)
    : clip.timelineOffset + (clip.trimEnd - clip.trimStart) / clip.speed;
}

/**
 * Source second where a clip is split at timeline `time`; strictly inside (trimStart, trimEnd)
 * when `time` is strictly inside the clip, undefined otherwise (no split).
 */
export function splitSourceTime(clip: ClipTiming, time: number): number | undefined {
  const c = sanitizeClipTiming(clip);
  if (!Number.isFinite(time) || time <= c.timelineOffset || time >= clipEndTime(clip)) return undefined;
  const source = c.trimStart + sourceOffsetAt(c, time - c.timelineOffset);
  return Number.isFinite(source) && source > c.trimStart && source < c.trimEnd ? source : undefined;
}

export function splitTimelineClip(clip: TimelineClip, time: number): [TimelineClip, TimelineClip] | undefined {
  const sourceTime = splitSourceTime(clip, time);
  if (sourceTime === undefined) return undefined;
  const timing = sanitizeClipTiming(clip);
  const { timelineOffset, trimStart, trimEnd, speedRamp } = timing;
  const leftDuration = time - timelineOffset;
  const ramps = speedRamp && splitSpeedRamp(speedRamp, (sourceTime - trimStart) / (trimEnd - trimStart));
  const leftId = `${clip.id}_L`;
  const rightId = `${clip.id}_R`;
  const left = {
    ...clip, id: leftId, timelineOffset, trimStart, trimEnd: sourceTime,
    keyframes: sliceKeyframesForSubclip(clip.keyframes, 0, leftDuration, leftId),
  };
  const right = {
    ...clip, id: rightId, timelineOffset: time, trimStart: sourceTime, trimEnd,
    keyframes: sliceKeyframesForSubclip(clip.keyframes, leftDuration, outputDuration(timing) - leftDuration, rightId),
  };
  if (ramps) {
    [left.speedRamp, right.speedRamp] = ramps;
  } else {
    delete left.speedRamp;
    delete right.speedRamp;
  }
  delete left.audioFadeOut;
  delete right.audioFadeIn;
  return [left, right];
}

/** Playback rate for the active clip; `fallback` when the id matches no clip. */
export function activeClipPlaybackRate(
  clips: (Pick<TimelineClip, "speed"> & { id: string })[],
  activeClipId: string | null | undefined,
  fallback: number,
): number {
  const active = clips.find((c) => c.id === activeClipId);
  return active ? clipSpeed(active) : fallback;
}

/** End of the last clip on any track; `fallback` (project duration) only when no clip ends after 0. */
export function computeTimelineDuration(tracks: { clips: ClipTiming[] }[], fallback: number): number {
  let maxEnd = 0;
  for (const track of tracks) {
    for (const clip of track.clips) maxEnd = Math.max(maxEnd, clipEndTime(clip));
  }
  return maxEnd > 0 ? maxEnd : safeTimelineDuration(fallback);
}

/** Clip covering timeline `time`; outside every clip, the clip whose edge is nearest. */
export function clipAtTimelineTime<C extends ClipTiming>(clips: C[], rawTime: number): C | undefined {
  const time = Number.isFinite(rawTime) ? rawTime : 0;
  let nearest: C | undefined;
  let nearestDist = Infinity;
  for (const c of clips) {
    const start = sanitizeClipTiming(c).timelineOffset;
    const end = clipEndTime(c);
    if (time >= start && time <= end) return c;
    const dist = time < start ? start - time : time - end;
    if (dist < nearestDist) {
      nearestDist = dist;
      nearest = c;
    }
  }
  return nearest;
}

/** Source second the player must show for timeline `time` (clamped into the chosen clip's trim). */
export function timelineToSourceTime<C extends ClipTiming>(
  clips: C[],
  time: number,
): { clip: C | undefined; sourceTime: number } {
  const t = Number.isFinite(time) ? Math.max(0, time) : 0;
  const clip = clipAtTimelineTime(clips, t);
  if (!clip) return { clip, sourceTime: t };
  const c = sanitizeClipTiming(clip);
  const raw = c.trimStart + sourceOffsetAt(c, t - c.timelineOffset);
  return { clip, sourceTime: Number.isFinite(raw) ? Math.max(c.trimStart, Math.min(c.trimEnd, raw)) : c.trimStart };
}

export interface PlaybackPosition<C> {
  /** Clip the player is in (undefined when there are no clips). */
  clip: C | undefined;
  /** Playhead position in timeline seconds. */
  timelineTime: number;
  /** Set when playback left the active clip's trim and the player must jump here (source seconds). */
  seekSourceTime?: number;
}

function toTimeline(clip: ClipTiming, sourceTime: number): number {
  const c = sanitizeClipTiming(clip);
  const sourceOffset = sourceTime - c.trimStart;
  const t = c.timelineOffset + (c.speedRamp
    ? mapSourceToTimelineTime(sourceOffset, c.trimEnd - c.trimStart, c.speedRamp)
    : sourceOffset / c.speed);
  return Number.isFinite(t) ? Math.min(MAX_TIMELINE_SECONDS, Math.max(0, t)) : c.timelineOffset;
}

/**
 * Map the player's source time to the timeline. Split clips share one source, so several clips
 * can hold the same source second: the preferred (last seeked / playing) clip wins.
 *
 * While playing, the active clip controls transitions in timeline order. A source time
 * below both the active and first clip's starts signals a source loop back to the first clip.
 */
export function resolvePlaybackTimelinePosition<C extends ClipTiming & { id: string }>(
  sourceTime: number,
  clips: C[],
  preferredClipId: string | null | undefined,
  enforceBounds = false,
): PlaybackPosition<C> {
  const preferred = clips.find((c) => c.id === preferredClipId);
  const startOf = (c: C) => sanitizeClipTiming(c).trimStart;
  if (!Number.isFinite(sourceTime)) {
    const clip = preferred ?? clips[0];
    return { clip, timelineTime: clip ? toTimeline(clip, startOf(clip)) : 0 };
  }
  const contains = (c: C) => {
    const { trimStart, trimEnd } = sanitizeClipTiming(c);
    return sourceTime >= trimStart && (enforceBounds ? sourceTime < trimEnd : sourceTime <= trimEnd);
  };
  const holding = preferred && contains(preferred)
    ? preferred
    : !enforceBounds || !preferred ? clips.find(contains) : undefined;
  if (holding) return { clip: holding, timelineTime: toTimeline(holding, sourceTime) };

  const active = preferred ?? clips[0];
  if (!active) return { clip: undefined, timelineTime: Math.min(MAX_TIMELINE_SECONDS, Math.max(0, sourceTime)) };
  if (!enforceBounds) return { clip: active, timelineTime: toTimeline(active, sourceTime) };

  const ordered = clips
    .map((c, i) => ({ c, i, offset: sanitizeClipTiming(c).timelineOffset }))
    .sort((a, b) => a.offset - b.offset || a.i - b.i)
    .map((e) => e.c);
  const first = ordered[0];
  const activeTiming = sanitizeClipTiming(active);
  if (sourceTime < activeTiming.trimStart) {
    const target = sourceTime < startOf(first) ? first : active;
    const start = startOf(target);
    return { clip: target, timelineTime: toTimeline(target, start), seekSourceTime: start };
  }

  const next = ordered[ordered.indexOf(active) + 1];
  if (next && startOf(next) === activeTiming.trimEnd && contains(next)) {
    return { clip: next, timelineTime: toTimeline(next, sourceTime) };
  }
  const target = next ?? first;
  const start = startOf(target);
  return { clip: target, timelineTime: toTimeline(target, start), seekSourceTime: start };
}

/** Playhead time while dragging: start time plus the pointer's page-x travel since the drag began. */
export function computeDraggedPlayheadTime(
  startTime: number,
  startPageX: number,
  pageX: number,
  pixelsPerSecond: number,
  totalDuration: number,
): number {
  const max = safeTimelineDuration(totalDuration);
  const start = Number.isFinite(startTime) ? startTime : 0;
  const dx = pageX - startPageX;
  const delta = Number.isFinite(dx) && Number.isFinite(pixelsPerSecond) && pixelsPerSecond > 0 ? dx / pixelsPerSecond : 0;
  return Math.max(0, Math.min(max, start + delta));
}

/** Ruler tick times 0, interval, 2*interval, ... up to totalDuration (bounded count). */
export function rulerMarkTimes(totalDuration: number, interval: number): number[] {
  const total = safeTimelineDuration(totalDuration);
  if (!Number.isFinite(interval) || interval <= 0) return [0];
  const count = Math.min(MAX_RULER_MARKS, Math.floor(total / interval) + 1);
  const marks: number[] = [];
  for (let i = 0; i < count; i++) marks.push(i * interval);
  return marks;
}
