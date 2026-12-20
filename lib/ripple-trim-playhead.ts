import type { TimelineClip, TimelineTrack } from "./editor-context";
import { MIN_SPLIT_SEGMENT } from "./split-all-tracks";
import { clipEndTime, sanitizeClipTiming, splitTimelineClip } from "./timeline-seek";
import { resolveSelectedClip } from "./timeline-slip";
import { isTrackLocked } from "./track-lock";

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

const EPS = 1e-6;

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

export function rippleTrimToPlayhead(
  tracks: TimelineTrack[], playheadSec: number, direction: RippleTrimDirection,
  target?: { trackId?: string | null; clipId?: string | null },
): RippleTrimPlayheadResult {
  const unchanged = (reason: RippleTrimPlayheadReason): RippleTrimPlayheadResult =>
    ({ tracks, reason, trimmedSec: 0 });
  if (!Number.isFinite(playheadSec) || playheadSec < 0) return unchanged("no_target");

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
    if (!match) return unchanged("no_target");
  }

  const { track, clip } = match;
  if (isTrackLocked(track)) return unchanged("locked_track");
  if (clip.compound) return unchanged("compound_clip");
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
