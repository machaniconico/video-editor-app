/**
 * Pure seek math between the timeline axis (output seconds) and the player's source axis.
 * trimStart / trimEnd are source seconds; timelineOffset and clip ends are timeline seconds.
 */
import { isTrackLocked } from "./track-lock";
import { sliceVolumeKeyframesForSubclip } from "./audio-volume-keyframes";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { sliceKeyframesForSubclip, sliceMasksForSubclip } from "./keyframe-split";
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

type ClipTiming = Pick<TimelineClip, "trimStart" | "trimEnd" | "timelineOffset" | "speed" | "speedRamp" | "isReversed">;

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
  ), ...(clip.isReversed === true ? { isReversed: true } : {}) };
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
 * when `time` is strictly inside the clip, undefined otherwise (no split). Reversed clips play
 * from trimEnd down to trimStart.
 */
export function splitSourceTime(clip: ClipTiming, time: number): number | undefined {
  const c = sanitizeClipTiming(clip);
  if (!Number.isFinite(time) || time <= c.timelineOffset || time >= clipEndTime(clip)) return undefined;
  const sourceOffset = sourceOffsetAt(c, time - c.timelineOffset);
  if (!Number.isFinite(sourceOffset) || sourceOffset <= 0 || sourceOffset >= c.trimEnd - c.trimStart) return undefined;
  const source = c.isReversed === true ? c.trimEnd - sourceOffset : c.trimStart + sourceOffset;
  return Number.isFinite(source) && source > c.trimStart && source < c.trimEnd ? source : undefined;
}

export function splitTimelineClip(
  clip: TimelineClip,
  time: number,
  createIds?: () => [string, string],
): [TimelineClip, TimelineClip] | undefined {
  const timing = sanitizeClipTiming(clip);
  const { timelineOffset, trimStart, trimEnd, speedRamp } = timing;
  const sourceTime = splitSourceTime(clip, time);
  if (sourceTime === undefined) return undefined;
  const span = trimEnd - trimStart;
  const sourceOffset = sourceOffsetAt(timing, time - timelineOffset);
  const reversed = clip.isReversed === true;
  const leftDuration = time - timelineOffset;
  const rightDuration = outputDuration(timing) - leftDuration;
  // Ramp positions follow playback order, which is the same forward time fraction for both directions.
  const rampFraction = sourceOffset / span;
  const ramps = speedRamp && splitSpeedRamp(speedRamp, rampFraction);
  const [leftId, rightId] = createIds?.() ?? [`${clip.id}_L`, `${clip.id}_R`];
  const left = {
    ...clip, id: leftId, timelineOffset, speed: timing.speed,
    trimStart: reversed ? sourceTime : trimStart,
    trimEnd: reversed ? trimEnd : sourceTime,
    keyframes: sliceKeyframesForSubclip(clip.keyframes, 0, leftDuration, leftId),
  };
  const right = {
    ...clip, id: rightId, timelineOffset: time, speed: timing.speed,
    trimStart: reversed ? trimStart : sourceTime,
    trimEnd: reversed ? sourceTime : trimEnd,
    keyframes: sliceKeyframesForSubclip(clip.keyframes, leftDuration, rightDuration, rightId),
  };
  if (clip.blur) {
    left.blur = { ...clip.blur };
    right.blur = { ...clip.blur };
  }
  if (clip.masks !== undefined) {
    left.masks = sliceMasksForSubclip(clip.masks, 0, leftDuration, leftId);
    right.masks = sliceMasksForSubclip(clip.masks, leftDuration, rightDuration, rightId);
  } else {
    delete left.masks;
    delete right.masks;
  }
  if (ramps) {
    [left.speedRamp, right.speedRamp] = ramps;
  } else {
    delete left.speedRamp;
    delete right.speedRamp;
  }
  left.volumeKeyframes = sliceVolumeKeyframesForSubclip(clip.volumeKeyframes, 0, leftDuration);
  right.volumeKeyframes = sliceVolumeKeyframesForSubclip(clip.volumeKeyframes, leftDuration, rightDuration);
  if (!left.volumeKeyframes) delete left.volumeKeyframes;
  if (!right.volumeKeyframes) delete right.volumeKeyframes;
  delete left.audioFadeOut;
  delete right.audioFadeIn;
  delete right.transition;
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

/**
 * Reflects a source second inside a reversed clip's trim, converting between the true reversed
 * frame (shown while paused) and the forward-only player's position (while playing). Its own
 * inverse; returns `sourceTime` unchanged for forward clips and non-finite input.
 */
export function mirrorReversedSourceTime(clip: ClipTiming, sourceTime: number): number {
  const c = sanitizeClipTiming(clip);
  if (!c.isReversed || !Number.isFinite(sourceTime)) return sourceTime;
  return Math.max(c.trimStart, Math.min(c.trimEnd, c.trimEnd - (sourceTime - c.trimStart)));
}

/**
 * Source second the player must show for timeline `time` (clamped into the chosen clip's trim).
 * Reversed clips run from trimEnd down to trimStart. `forwardPreview` ignores the reversal, for
 * seeks during playback: the preview player can only run forward.
 */
export function timelineToSourceTime<C extends ClipTiming>(
  clips: C[],
  time: number,
  forwardPreview = false,
): { clip: C | undefined; sourceTime: number } {
  const t = Number.isFinite(time) ? Math.max(0, time) : 0;
  const clip = clipAtTimelineTime(clips, t);
  if (!clip) return { clip, sourceTime: t };
  const c = sanitizeClipTiming(clip);
  const reversed = c.isReversed === true && !forwardPreview;
  const sourceOffset = sourceOffsetAt(c, t - c.timelineOffset);
  const raw = reversed ? c.trimEnd - sourceOffset : c.trimStart + sourceOffset;
  const fallback = reversed ? c.trimEnd : c.trimStart;
  return { clip, sourceTime: Number.isFinite(raw) ? Math.max(c.trimStart, Math.min(c.trimEnd, raw)) : fallback };
}

/** Absorbs float error between a clip's computed end and the next clip's offset. */
export const CUT_EPSILON_SECONDS = 1e-6;

/**
 * Clip and forward-preview source second that playback continues from at timeline `time`. On a cut
 * the incoming clip wins, whereas timelineToSourceTime keeps the outgoing one.
 */
export function playingSourceAt<C extends ClipTiming>(
  clips: C[],
  time: number,
): { clip: C | undefined; sourceTime: number } {
  const running = clips.filter((c) =>
    sanitizeClipTiming(c).timelineOffset <= time + CUT_EPSILON_SECONDS && time < clipEndTime(c) - CUT_EPSILON_SECONDS);
  return timelineToSourceTime(running.length > 0 ? running : clips, time, true);
}

export interface PlaybackPosition<C> {
  /** Clip the player is in (undefined when there are no clips). */
  clip: C | undefined;
  /** Playhead position in timeline seconds. */
  timelineTime: number;
  /** Set when playback left the active clip's trim and the player must jump here (source seconds). */
  seekSourceTime?: number;
}

function toTimeline(clip: ClipTiming, sourceTime: number, forwardPreview: boolean): number {
  const c = sanitizeClipTiming(clip);
  // Offset along playback order: reversed clips count down from trimEnd.
  const sourceOffset = c.isReversed && !forwardPreview ? c.trimEnd - sourceTime : sourceTime - c.trimStart;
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
 *
 * `enforceBounds` means playing. The preview player only runs forward, so reversed clips then map
 * like forward ones; paused positions follow the reversed mapping of timelineToSourceTime.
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
    return { clip, timelineTime: clip ? toTimeline(clip, startOf(clip), true) : 0 };
  }
  const contains = (c: C) => {
    const { trimStart, trimEnd } = sanitizeClipTiming(c);
    return sourceTime >= trimStart && (enforceBounds ? sourceTime < trimEnd : sourceTime <= trimEnd);
  };
  const holding = preferred && contains(preferred)
    ? preferred
    : !enforceBounds || !preferred ? clips.find(contains) : undefined;
  if (holding) return { clip: holding, timelineTime: toTimeline(holding, sourceTime, enforceBounds) };

  const active = preferred ?? clips[0];
  if (!active) return { clip: undefined, timelineTime: Math.min(MAX_TIMELINE_SECONDS, Math.max(0, sourceTime)) };
  if (!enforceBounds) return { clip: active, timelineTime: toTimeline(active, sourceTime, false) };

  const ordered = clips
    .map((c, i) => ({ c, i, offset: sanitizeClipTiming(c).timelineOffset }))
    .sort((a, b) => a.offset - b.offset || a.i - b.i)
    .map((e) => e.c);
  const first = ordered[0];
  const activeTiming = sanitizeClipTiming(active);
  if (sourceTime < activeTiming.trimStart) {
    const target = sourceTime < startOf(first) ? first : active;
    const start = startOf(target);
    return { clip: target, timelineTime: toTimeline(target, start, true), seekSourceTime: start };
  }

  const next = ordered[ordered.indexOf(active) + 1];
  if (next && startOf(next) === activeTiming.trimEnd && contains(next)) {
    return { clip: next, timelineTime: toTimeline(next, sourceTime, true) };
  }
  const target = next ?? first;
  const start = startOf(target);
  return { clip: target, timelineTime: toTimeline(target, start, true), seekSourceTime: start };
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

// Shared by the timeline button and keyboard command. Clip IDs can repeat across tracks.
export function splitClipAtPlayhead(tracks: TimelineTrack[], trackId: string, clipId: string, time: number) {
  const track = tracks.find(t => t.id === trackId);
  if (!track || isTrackLocked(track)) return tracks;
  const index = track.clips.findIndex(c => c.id === clipId);
  if (index === -1) return tracks;
  const halves = splitTimelineClip(track.clips[index], time);
  if (!halves) return tracks;
  const clips = [...track.clips];
  clips.splice(index, 1, ...halves);
  return tracks.map(t => t === track ? { ...t, clips } : t);
}
