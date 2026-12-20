import type { TimelineTrack } from "./editor-context";
import { clipEndTime, sanitizeClipTiming } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";

export interface TimelineGap {
  start: number;
  end: number;
  duration: number;
}

export interface CloseGapsResult {
  tracks: TimelineTrack[];
  closedGapCount: number;
  totalClosedSec: number;
  skippedLockedTracks: number;
}

function* scanTrack(track: TimelineTrack, epsilon: number) {
  const ordered = track.clips.map((clip, index) => ({
    clip, index, start: sanitizeClipTiming(clip).timelineOffset,
  })).sort((a, b) => a.start - b.start);
  let coveredUntil = 0;
  for (const { clip, index, start } of ordered) {
    // Compare the endpoints so 1.01 at an end of 1 stays within a 0.01 tolerance.
    const gap = start > coveredUntil + Math.max(0, epsilon)
      ? { start: coveredUntil, end: start, duration: start - coveredUntil }
      : undefined;
    yield { clip, index, start, gap };
    coveredUntil = Math.max(coveredUntil, clipEndTime(clip));
  }
}

export function findTrackGaps(track: TimelineTrack, epsilon = 0.01): TimelineGap[] {
  const gaps: TimelineGap[] = [];
  for (const { gap } of scanTrack(track, epsilon)) {
    if (gap) gaps.push(gap);
  }
  return gaps;
}

export function countEditableGaps(tracks: readonly TimelineTrack[], epsilon = 0.01): number {
  let count = 0;
  for (const track of tracks) {
    if (!isTrackLocked(track)) count += findTrackGaps(track, epsilon).length;
  }
  return count;
}

export function closeAllGaps(tracks: TimelineTrack[], epsilon = 0.01): CloseGapsResult {
  let nextTracks = tracks;
  let closedGapCount = 0;
  let totalClosedSec = 0;
  let skippedLockedTracks = 0;
  tracks.forEach((track, trackIndex) => {
    if (isTrackLocked(track)) {
      if (findTrackGaps(track, epsilon).length > 0) skippedLockedTracks++;
      return;
    }
    let shift = 0;
    let clips = track.clips;
    for (const { clip, index, start, gap } of scanTrack(track, epsilon)) {
      if (gap) {
        shift += gap.duration;
        closedGapCount++;
      }
      const timelineOffset = Math.max(0, start - shift);
      if (timelineOffset === start) continue;
      if (clips === track.clips) clips = [...clips];
      clips[index] = { ...clip, timelineOffset };
    }
    if (clips === track.clips) return;
    totalClosedSec += shift;
    if (nextTracks === tracks) nextTracks = [...tracks];
    nextTracks[trackIndex] = { ...track, clips };
  });
  return { tracks: nextTracks, closedGapCount, totalClosedSec, skippedLockedTracks };
}
