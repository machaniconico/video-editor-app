import type { TimelineTrack } from "./editor-context";
import { clipEndTime, CUT_EPSILON_SECONDS, sanitizeClipTiming } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";

export type ClipSwapDirection = "prev" | "next";
export type ClipSwapAvailability = { canPrev: boolean; canNext: boolean };

type ClipSwapStatus = "swapped" | "locked" | "boundary" | "overlap" | "not-found";

function orderedClips(track: TimelineTrack) {
  return track.clips
    .map((clip, originalIndex) => ({ clip, originalIndex, start: sanitizeClipTiming(clip).timelineOffset }))
    .sort((a, b) => a.start - b.start || a.originalIndex - b.originalIndex);
}

export function getClipSwapAvailability(
  tracks: readonly TimelineTrack[], trackId: string, clipId: string,
): ClipSwapAvailability {
  const unavailable = { canPrev: false, canNext: false };
  const track = tracks.find(candidate => candidate.id === trackId);
  if (!track || isTrackLocked(track)) return unavailable;

  const ordered = orderedClips(track);
  const index = ordered.findIndex(({ clip }) => clip.id === clipId);
  return index < 0 ? unavailable : { canPrev: index > 0, canNext: index < ordered.length - 1 };
}

export function swapClipWithNeighbor(
  tracks: readonly TimelineTrack[], trackId: string, clipId: string, direction: ClipSwapDirection,
): { tracks: TimelineTrack[]; status: ClipSwapStatus } {
  const blocked = (status: Exclude<ClipSwapStatus, "swapped">) => ({ tracks: tracks as TimelineTrack[], status });
  const track = tracks.find(candidate => candidate.id === trackId);
  if (!track) return blocked("not-found");

  const ordered = orderedClips(track);
  const index = ordered.findIndex(({ clip }) => clip.id === clipId);
  if (index < 0) return blocked("not-found");
  if (isTrackLocked(track)) return blocked("locked");

  const neighborIndex = index + (direction === "prev" ? -1 : 1);
  if (neighborIndex < 0 || neighborIndex >= ordered.length) return blocked("boundary");

  const first = ordered[Math.min(index, neighborIndex)];
  const second = ordered[Math.max(index, neighborIndex)];
  const firstEnd = clipEndTime(first.clip);
  const secondEnd = clipEndTime(second.clip);
  if (second.start < firstEnd - CUT_EPSILON_SECONDS) return blocked("overlap");

  const firstDuration = Math.max(0, firstEnd - first.start);
  const secondDuration = Math.max(0, secondEnd - second.start);
  const gap = Math.max(0, second.start - firstEnd);
  const newSecondStart = first.start;
  const newSecondEnd = newSecondStart + secondDuration;
  const newFirstStart = newSecondEnd + gap;
  const newFirstEnd = newFirstStart + firstDuration;

  for (const other of ordered) {
    if (other === first || other === second) continue;
    const otherEnd = clipEndTime(other.clip);
    if ((other.start < newSecondEnd - CUT_EPSILON_SECONDS && newSecondStart < otherEnd - CUT_EPSILON_SECONDS)
      || (other.start < newFirstEnd - CUT_EPSILON_SECONDS && newFirstStart < otherEnd - CUT_EPSILON_SECONDS)) {
      return blocked("overlap");
    }
  }

  const clips = [...track.clips];
  clips[first.originalIndex] = { ...second.clip, timelineOffset: newSecondStart };
  clips[second.originalIndex] = { ...first.clip, timelineOffset: newFirstStart };
  return { tracks: tracks.map(candidate => candidate === track ? { ...track, clips } : candidate), status: "swapped" };
}
