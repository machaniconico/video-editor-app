import type { TimelineTrack } from "./editor-context";
import { clipEndTime, CUT_EPSILON_SECONDS, sanitizeClipTiming } from "./timeline-seek";

const END_FALLBACK_EPSILON = 1e-4;

type ClipHit = { trackId: string; clipId: string };
type BoundaryClipHit = ClipHit & { clipName: string; timelineOffset: number };

function orderedTrackClips(track: TimelineTrack) {
  return track.clips
    .map((clip, index) => ({ clip, index, start: sanitizeClipTiming(clip).timelineOffset }))
    .sort((a, b) => a.start - b.start || a.index - b.index);
}

export function findClipAtPlayhead(
  tracks: readonly TimelineTrack[],
  currentTime: number,
  currentSelected?: ClipHit | null,
): ClipHit | null {
  if (!Number.isFinite(currentTime)) return null;

  const primary: ClipHit[] = [];
  const fallback: ClipHit[] = [];
  for (const track of tracks) {
    if (track.isHidden === true) continue;
    const hits = [];
    for (const clip of track.clips) {
      const start = sanitizeClipTiming(clip).timelineOffset;
      if (start > currentTime + CUT_EPSILON_SECONDS) continue;
      const end = clipEndTime(clip);
      if (currentTime <= end + END_FALLBACK_EPSILON) hits.push({ start, end, clipId: clip.id });
    }
    for (const { clipId, end } of hits.sort((a, b) => a.start - b.start)) {
      const list = currentTime < end - CUT_EPSILON_SECONDS ? primary : fallback;
      list.push({ trackId: track.id, clipId });
    }
  }

  // An incoming clip on any track takes precedence over an outgoing edge.
  const candidates = primary.length ? primary : fallback;
  if (!candidates.length) return null;
  const index = candidates.findIndex(hit =>
    hit.trackId === currentSelected?.trackId && hit.clipId === currentSelected.clipId);
  return candidates[(index + 1) % candidates.length];
}

export function findAdjacentClip(
  tracks: readonly TimelineTrack[],
  currentSelected: ClipHit | null | undefined,
  direction: "prev" | "next",
  currentTime?: number,
): ClipHit | null {
  const previous = direction === "prev";
  if (currentSelected) {
    const track = tracks.find(track => track.id === currentSelected.trackId);
    if (track) {
      const ordered = orderedTrackClips(track);
      const index = ordered.findIndex(({ clip }) => clip.id === currentSelected.clipId);
      if (index !== -1) {
        const adjacent = ordered[index + (previous ? -1 : 1)];
        return adjacent ? { trackId: track.id, clipId: adjacent.clip.id } : null;
      }
    }
  }

  if (currentTime === undefined || !Number.isFinite(currentTime)) return null;

  const cutoff = currentTime + (previous ? -CUT_EPSILON_SECONDS : CUT_EPSILON_SECONDS);
  const hit = findVisibleClipBeyondStart(tracks, previous, cutoff);
  return hit ? { trackId: hit.trackId, clipId: hit.clipId } : null;
}

function findVisibleClipBeyondStart(
  tracks: readonly TimelineTrack[],
  previous: boolean,
  cutoff: number,
): BoundaryClipHit | null {
  let bestStart = previous ? -Infinity : Infinity;
  let hit: BoundaryClipHit | null = null;
  for (const track of tracks) {
    if (track.isHidden === true) continue;
    for (const clip of track.clips) {
      const start = sanitizeClipTiming(clip).timelineOffset;
      const isCloser = previous ? start < cutoff && start > bestStart : start > cutoff && start < bestStart;
      if (isCloser) {
        bestStart = start;
        hit = { trackId: track.id, clipId: clip.id, clipName: clip.name, timelineOffset: start };
      }
    }
  }
  return hit;
}

export function selectBoundaryClip(
  tracks: readonly TimelineTrack[],
  edge: "first" | "last",
  preferredTrackId?: string | null,
): BoundaryClipHit | null {
  const track = preferredTrackId ? tracks.find(track => track.id === preferredTrackId) : undefined;
  if (track?.clips.length) {
    const ordered = orderedTrackClips(track);
    const { clip, start } = ordered[edge === "first" ? 0 : ordered.length - 1];
    return { trackId: track.id, clipId: clip.id, clipName: clip.name, timelineOffset: start };
  }

  const last = edge === "last";
  return findVisibleClipBeyondStart(tracks, last, last ? Infinity : -Infinity);
}
