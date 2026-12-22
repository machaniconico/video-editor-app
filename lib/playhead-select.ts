import type { TimelineTrack } from "./editor-context";
import { clipEndTime, CUT_EPSILON_SECONDS, sanitizeClipTiming } from "./timeline-seek";

const END_FALLBACK_EPSILON = 1e-4;

type ClipHit = { trackId: string; clipId: string };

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
      const ordered = track.clips
        .map((clip, index) => ({ clipId: clip.id, index, start: sanitizeClipTiming(clip).timelineOffset }))
        .sort((a, b) => a.start - b.start || a.index - b.index);
      const index = ordered.findIndex(clip => clip.clipId === currentSelected.clipId);
      if (index !== -1) {
        const adjacent = ordered[index + (previous ? -1 : 1)];
        return adjacent ? { trackId: track.id, clipId: adjacent.clipId } : null;
      }
    }
  }

  if (currentTime === undefined || !Number.isFinite(currentTime)) return null;

  const cutoff = currentTime + (previous ? -CUT_EPSILON_SECONDS : CUT_EPSILON_SECONDS);
  let bestStart = previous ? -Infinity : Infinity;
  let hit: ClipHit | null = null;
  for (const track of tracks) {
    if (track.isHidden === true) continue;
    for (const clip of track.clips) {
      const start = sanitizeClipTiming(clip).timelineOffset;
      const isCloser = previous ? start < cutoff && start > bestStart : start > cutoff && start < bestStart;
      if (isCloser) {
        bestStart = start;
        hit = { trackId: track.id, clipId: clip.id };
      }
    }
  }
  return hit;
}
