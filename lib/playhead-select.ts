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
