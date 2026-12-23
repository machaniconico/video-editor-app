import type { TimelineClip, TimelineTrack } from "./editor-context";
import { MIN_SPLIT_SEGMENT } from "./split-all-tracks";
import { clipEndTime, sanitizeClipTiming, sanitizeSourceTime, splitTimelineClip } from "./timeline-seek";
import { resolveSelectedClip } from "./timeline-slip";
import { isTrackLocked } from "./track-lock";
import { trackSection } from "./track-meta";

export type RippleTrimDirection = "start" | "end";
export type RippleTrimPlayheadReason =
  | "trimmed" | "no_target" | "locked_track" | "compound_clip" | "overlap_track" | "too_short";
export type RippleTrimPlayheadResult = {
  tracks: TimelineTrack[];
  reason: RippleTrimPlayheadReason;
  trimmedSec: number;
  nextPlayheadSec?: number;
  trackId?: string;
  clipId?: string;
};
export type ExtendEditReason =
  | "extended" | "no_target" | "locked_track" | "compound_clip" | "unsupported"
  | "not_outside" | "no_handle" | "blocked_by_neighbor";
export type ExtendEditResult = {
  tracks: TimelineTrack[];
  reason: ExtendEditReason;
  extendedSec: number;
  clamped: boolean;
  trackId?: string;
  clipId?: string;
};

const EPS = 1e-6;

type TrimTarget = { trackId?: string | null; clipId?: string | null };

function hasOverlap(clips: TimelineClip[]) {
  const ranges = clips.map(clip => ({ start: sanitizeClipTiming(clip).timelineOffset, end: clipEndTime(clip) }));
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 0; i < ranges.length; i++) {
    const a = ranges[i];
    for (let j = i + 1; j < ranges.length && ranges[j].start < a.end - EPS; j++) {
      if (a.start < ranges[j].end - EPS) return true;
    }
  }
  return false;
}

function resolveTrimTarget(
  tracks: TimelineTrack[], playheadSec: number, target?: TrimTarget,
): { track: TimelineTrack; clip: TimelineClip } | "no_target" | "locked_track" | "compound_clip" {
  if (!Number.isFinite(playheadSec) || playheadSec < 0) return "no_target";

  const crosses = (clip: TimelineClip) =>
    sanitizeClipTiming(clip).timelineOffset < playheadSec && playheadSec < clipEndTime(clip);
  let match = resolveSelectedClip(tracks, target?.clipId, target?.trackId);
  if (!match || !crosses(match.clip)) {
    match = null;
    const ordered = [...tracks].sort((a, b) => Number(b.type === "video") - Number(a.type === "video"));
    // Keep the first blocked candidate only to explain why no edit was possible.
    search: for (const track of ordered) {
      for (const clip of track.clips) {
        if (!crosses(clip)) continue;
        if (isTrackLocked(track) || clip.compound) {
          match ??= { track, clip };
          continue;
        }
        match = { track, clip };
        break search;
      }
    }
  }

  if (!match) return "no_target";
  const { track, clip } = match;
  if (isTrackLocked(track)) return "locked_track";
  if (clip.compound) return "compound_clip";
  return match;
}

export function rippleTrimToPlayhead(
  tracks: TimelineTrack[], playheadSec: number, direction: RippleTrimDirection, target?: TrimTarget,
): RippleTrimPlayheadResult {
  const unchanged = (reason: RippleTrimPlayheadReason): RippleTrimPlayheadResult =>
    ({ tracks, reason, trimmedSec: 0 });
  const match = resolveTrimTarget(tracks, playheadSec, target);
  if (typeof match === "string") return unchanged(match);
  const { track, clip } = match;
  if (hasOverlap(track.clips)) return unchanged("overlap_track");

  const split = splitTimelineClip(clip, playheadSec, () => [clip.id, clip.id]);
  if (!split) return unchanged("too_short");
  const { timelineOffset } = sanitizeClipTiming(clip);
  const end = clipEndTime(clip);
  const fromStart = direction === "start";
  const updated = fromStart ? { ...split[1], timelineOffset } : split[0];
  if (clipEndTime(updated) - timelineOffset < MIN_SPLIT_SEGMENT) return unchanged("too_short");

  const trimmedSec = fromStart ? playheadSec - timelineOffset : end - playheadSec;
  const clips = track.clips.map(other => {
    if (other === clip) return updated;
    const start = sanitizeClipTiming(other).timelineOffset;
    return start >= end - EPS ? { ...other, timelineOffset: Math.max(0, start - trimmedSec) } : other;
  });
  return {
    tracks: tracks.map(row => row === track ? { ...row, clips } : row),
    reason: "trimmed", trimmedSec, nextPlayheadSec: fromStart ? timelineOffset : playheadSec,
    trackId: track.id, clipId: clip.id,
  };
}

export function trimToPlayhead(
  tracks: TimelineTrack[], playheadSec: number, direction: RippleTrimDirection, target?: TrimTarget,
): RippleTrimPlayheadResult {
  const unchanged = (reason: RippleTrimPlayheadReason): RippleTrimPlayheadResult =>
    ({ tracks, reason, trimmedSec: 0 });
  const match = resolveTrimTarget(tracks, playheadSec, target);
  if (typeof match === "string") return unchanged(match);
  const { track, clip } = match;

  const split = splitTimelineClip(clip, playheadSec, () => [clip.id, clip.id]);
  if (!split) return unchanged("too_short");
  const updated = direction === "start" ? split[1] : split[0];
  if (clipEndTime(updated) - sanitizeClipTiming(updated).timelineOffset < MIN_SPLIT_SEGMENT) {
    return unchanged("too_short");
  }

  const trimmedSec = direction === "start"
    ? playheadSec - sanitizeClipTiming(clip).timelineOffset
    : clipEndTime(clip) - playheadSec;
  const clips = track.clips.map(other => other === clip ? updated : other);
  return {
    tracks: tracks.map(row => row === track ? { ...row, clips } : row),
    reason: "trimmed", trimmedSec, nextPlayheadSec: playheadSec, trackId: track.id, clipId: clip.id,
  };
}

function extensionNeighborLimit(
  track: TimelineTrack, clip: TimelineClip, edge: number, fromStart: boolean,
): number {
  if (trackSection(track.type) !== "video") return Infinity;

  let limit = fromStart ? edge : Infinity;
  for (const other of track.clips) {
    if (other === clip) continue;
    const start = sanitizeClipTiming(other).timelineOffset;
    const end = clipEndTime(other);
    if (start < edge - EPS && end > edge + EPS) return 0;
    if (fromStart && end <= edge + EPS) limit = Math.min(limit, edge - end);
    if (!fromStart && start >= edge - EPS) limit = Math.min(limit, start - edge);
  }
  return Math.max(0, limit);
}

function shiftKeyframes<T extends { time: number }>(keyframes: T[], delta: number): T[] {
  return keyframes.map(keyframe => ({ ...keyframe, time: keyframe.time + delta }));
}

export function extendEditToPlayhead(
  tracks: TimelineTrack[], playheadSec: number, direction: RippleTrimDirection, target?: TrimTarget,
): ExtendEditResult {
  const unchanged = (reason: ExtendEditReason): ExtendEditResult =>
    ({ tracks, reason, extendedSec: 0, clamped: false });
  if (!Number.isFinite(playheadSec) || playheadSec < 0) return unchanged("no_target");
  const match = resolveSelectedClip(tracks, target?.clipId, target?.trackId);
  if (!match) return unchanged("no_target");
  const { track, clip } = match;
  if (isTrackLocked(track)) return unchanged("locked_track");
  if (clip.compound) return unchanged("compound_clip");
  const rampPoints = Array.isArray(clip.speedRamp) ? clip.speedRamp : clip.speedRamp?.points;
  if (rampPoints?.length || clip.freezeFrameAt !== undefined) return unchanged("unsupported");

  const { timelineOffset: clipStart, trimStart, trimEnd, speed } = sanitizeClipTiming(clip);
  const duration = sanitizeSourceTime(clip.duration);
  const fromStart = direction === "start";
  const edge = fromStart ? clipStart : clipEndTime(clip);
  if (fromStart ? playheadSec >= edge - EPS : playheadSec <= edge + EPS) return unchanged("not_outside");
  const requestedDelta = fromStart ? edge - playheadSec : playheadSec - edge;

  const extendLowerSourceEdge = fromStart !== Boolean(clip.isReversed);
  const maxByHandle = (extendLowerSourceEdge ? trimStart : Math.max(0, duration - trimEnd)) / speed;
  const maxByNeighbor = extensionNeighborLimit(track, clip, edge, fromStart);
  const actualDelta = Math.min(requestedDelta, maxByHandle, maxByNeighbor, fromStart ? clipStart : Infinity);
  if (actualDelta <= EPS) {
    return unchanged(maxByNeighbor <= EPS && maxByHandle > EPS ? "blocked_by_neighbor" : "no_handle");
  }

  const sourceDelta = actualDelta * speed;
  const updated: TimelineClip = {
    ...clip,
    timelineOffset: fromStart ? Math.max(0, clipStart - actualDelta) : clipStart,
    trimStart: extendLowerSourceEdge ? Math.max(0, trimStart - sourceDelta) : trimStart,
    trimEnd: extendLowerSourceEdge ? trimEnd : Math.min(duration, trimEnd + sourceDelta),
  };
  if (fromStart) {
    // Keep existing keyframes at the same absolute timeline positions.
    if (clip.keyframes) updated.keyframes = shiftKeyframes(clip.keyframes, actualDelta);
    if (clip.volumeKeyframes) updated.volumeKeyframes = shiftKeyframes(clip.volumeKeyframes, actualDelta);
    if (clip.masks) {
      updated.masks = clip.masks.map(mask => mask.keyframes
        ? { ...mask, keyframes: shiftKeyframes(mask.keyframes, actualDelta) }
        : mask);
    }
  }

  const clips = track.clips.map(other => other === clip ? updated : other);
  return {
    tracks: tracks.map(row => row === track ? { ...row, clips } : row),
    reason: "extended", extendedSec: actualDelta, clamped: actualDelta < requestedDelta - EPS,
    trackId: track.id, clipId: clip.id,
  };
}
