import type { TimelineTrack, TimelineWorkArea } from "./editor-context";
import { clipEndTime, sanitizeClipTiming } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";
import { isEditableWorkArea } from "./work-area-edit";

const WORK_AREA_EDGE_TOLERANCE = 1e-6;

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

export type CloseTrackGapsResult = {
  tracks: TimelineTrack[];
  closedGapCount: number;
  totalClosedSec: number;
  reason?: "not-found" | "locked" | "no-gaps";
};

export type AdjacentGapResult = { trackId: string; gap: TimelineGap };

export type CloseGapAtPlayheadResult = {
  tracks: TimelineTrack[];
  closed: boolean;
  trackId?: string;
  closedSec: number;
  newPlayheadTime?: number;
  reason?: "locked" | "not-found";
};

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

function preferTrack(tracks: readonly TimelineTrack[], preferredTrackId?: string | null): readonly TimelineTrack[] {
  const index = tracks.findIndex(track => track.id === preferredTrackId);
  if (index <= 0) return tracks;
  return [tracks[index], ...tracks.slice(0, index), ...tracks.slice(index + 1)];
}

export function findAdjacentGap(
  tracks: readonly TimelineTrack[], currentTime: number, direction: "prev" | "next",
  preferredTrackId?: string | null, epsilon = 0.01,
): AdjacentGapResult | null {
  const time = Number.isFinite(currentTime) ? currentTime : 0;
  const eps = Math.max(0, epsilon);
  let result: AdjacentGapResult | null = null;
  let boundary = direction === "prev" ? -Infinity : Infinity;
  for (const track of preferTrack(tracks, preferredTrackId)) {
    for (const gap of findTrackGaps(track, eps)) {
      const isCloser = direction === "prev"
        ? gap.start < time - eps && gap.start > boundary
        : gap.start > time + eps && gap.start < boundary;
      if (isCloser) {
        result = { trackId: track.id, gap };
        boundary = gap.start;
      }
    }
  }
  return result;
}

export function closeGapAtPlayhead(
  tracks: TimelineTrack[], playheadTime: number, preferredTrackId?: string | null, epsilon = 0.01,
): CloseGapAtPlayheadResult {
  const time = Number.isFinite(playheadTime) ? playheadTime : 0;
  const eps = Math.max(0, epsilon);
  const gapAtPlayhead = (track: TimelineTrack) => findTrackGaps(track, eps).find(
    gap => time >= gap.start - eps && time <= gap.end + eps,
  );

  for (const track of preferTrack(tracks, preferredTrackId)) {
    if (isTrackLocked(track)) continue;
    const gap = gapAtPlayhead(track);
    if (!gap) continue;
    const clips = track.clips.map(clip => {
      const start = sanitizeClipTiming(clip).timelineOffset;
      if (start < gap.end - eps) return clip;
      return { ...clip, timelineOffset: Math.max(0, start - gap.duration) };
    });
    const nextTracks = [...tracks];
    nextTracks[tracks.indexOf(track)] = { ...track, clips };
    return { tracks: nextTracks, closed: true, trackId: track.id, closedSec: gap.duration, newPlayheadTime: gap.start };
  }

  const lockedGap = tracks.some(track => isTrackLocked(track) && gapAtPlayhead(track));
  return { tracks, closed: false, closedSec: 0, reason: lockedGap ? "locked" : "not-found" };
}

export function countEditableGaps(tracks: readonly TimelineTrack[], epsilon = 0.01): number {
  let count = 0;
  for (const track of tracks) {
    if (!isTrackLocked(track)) count += findTrackGaps(track, epsilon).length;
  }
  return count;
}

function compactTrackGaps(track: TimelineTrack, epsilon: number, shouldCloseGap?: (gap: TimelineGap) => boolean) {
  let totalClosedSec = 0;
  let closedGapCount = 0;
  let clips = track.clips;
  for (const { clip, index, start, gap } of scanTrack(track, epsilon)) {
    if (gap && (!shouldCloseGap || shouldCloseGap(gap))) {
      totalClosedSec += gap.duration;
      closedGapCount++;
    }
    const timelineOffset = Math.max(0, start - totalClosedSec);
    if (timelineOffset === start) continue;
    if (clips === track.clips) clips = [...clips];
    clips[index] = { ...clip, timelineOffset };
  }
  return { track: clips === track.clips ? track : { ...track, clips }, closedGapCount, totalClosedSec };
}

export function closeTrackGaps(tracks: TimelineTrack[], trackId: string, epsilon = 0.01): CloseTrackGapsResult {
  const trackIndex = tracks.findIndex(track => track.id === trackId);
  const unchanged = { tracks, closedGapCount: 0, totalClosedSec: 0 };
  if (trackIndex === -1) return { ...unchanged, reason: "not-found" };
  const track = tracks[trackIndex];
  if (isTrackLocked(track)) return { ...unchanged, reason: "locked" };

  const result = compactTrackGaps(track, epsilon);
  if (result.closedGapCount === 0) return { ...unchanged, reason: "no-gaps" };
  const nextTracks = [...tracks];
  nextTracks[trackIndex] = result.track;
  return { tracks: nextTracks, closedGapCount: result.closedGapCount, totalClosedSec: result.totalClosedSec };
}

export function closeAllGaps(tracks: TimelineTrack[], epsilon = 0.01): CloseGapsResult {
  return compactGapsAcrossTracks(tracks, epsilon);
}

export function closeGapsInWorkArea(
  tracks: TimelineTrack[], area: TimelineWorkArea | null | undefined, epsilon = 0.01,
): CloseGapsResult {
  if (!isEditableWorkArea(area)) {
    return { tracks, closedGapCount: 0, totalClosedSec: 0, skippedLockedTracks: 0 };
  }
  const { inPoint, outPoint } = area;
  return compactGapsAcrossTracks(tracks, epsilon, gap =>
    gap.start >= inPoint - WORK_AREA_EDGE_TOLERANCE && gap.end <= outPoint + WORK_AREA_EDGE_TOLERANCE,
  );
}

function compactGapsAcrossTracks(
  tracks: TimelineTrack[], epsilon: number, shouldCloseGap?: (gap: TimelineGap) => boolean,
): CloseGapsResult {
  let nextTracks = tracks;
  let closedGapCount = 0;
  let totalClosedSec = 0;
  let skippedLockedTracks = 0;
  tracks.forEach((track, trackIndex) => {
    if (isTrackLocked(track)) {
      if (findTrackGaps(track, epsilon).some(gap => !shouldCloseGap || shouldCloseGap(gap))) skippedLockedTracks++;
      return;
    }
    const result = compactTrackGaps(track, epsilon, shouldCloseGap);
    closedGapCount += result.closedGapCount;
    if (result.track === track) return;
    totalClosedSec += result.totalClosedSec;
    if (nextTracks === tracks) nextTracks = [...tracks];
    nextTracks[trackIndex] = result.track;
  });
  return { tracks: nextTracks, closedGapCount, totalClosedSec, skippedLockedTracks };
}
