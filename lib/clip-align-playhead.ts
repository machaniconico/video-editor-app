import type { TimelineTrack } from "./editor-context";
import { clipEndTime, sanitizeClipTiming } from "./timeline-seek";
import { resolveSelectedClip } from "./timeline-slip";
import { isTrackLocked } from "./track-lock";

export type ClipAlignEdge = "start" | "center" | "end";
export type ClipAlignBlockReason = "not-found" | "locked" | "invalid-time" | "before-start" | "already-aligned" | "overlap";
export type ClipAlignResult = {
  tracks: TimelineTrack[];
  aligned: boolean;
  nextOffset?: number;
  reason?: ClipAlignBlockReason;
};

const EPS = 1e-3;

export function alignClipToPlayhead(
  tracks: TimelineTrack[], clipId: string, playheadTime: number, edge: ClipAlignEdge, trackId?: string | null,
): ClipAlignResult {
  const blocked = (reason: ClipAlignBlockReason): ClipAlignResult => ({ tracks, aligned: false, reason });
  if (!Number.isFinite(playheadTime) || playheadTime < 0) return blocked("invalid-time");
  const selected = resolveSelectedClip(tracks, clipId, trackId);
  if (!selected) return blocked("not-found");
  const { track, clip } = selected;
  if (isTrackLocked(track)) return blocked("locked");

  const currentStart = sanitizeClipTiming(clip).timelineOffset;
  const currentEnd = clipEndTime(clip);
  const duration = Math.max(0, currentEnd - currentStart);
  const rawTarget = edge === "start" ? playheadTime : edge === "center" ? playheadTime - duration / 2 : playheadTime - duration;
  if (rawTarget < -1e-4) return blocked("before-start");
  const nextOffset = Math.max(0, Math.round(rawTarget * 1000) / 1000);
  if (!Number.isFinite(nextOffset)) return blocked("invalid-time");
  if (Math.abs(nextOffset - currentStart) < 1e-4) return blocked("already-aligned");

  const nextEnd = nextOffset + duration;
  for (const other of track.clips) {
    if (other === clip) continue;
    const otherStart = sanitizeClipTiming(other).timelineOffset;
    if (otherStart < nextEnd - EPS && nextOffset < clipEndTime(other) - EPS) return blocked("overlap");
  }

  const clips = track.clips.map(c => c === clip ? { ...clip, timelineOffset: nextOffset } : c)
    .sort((a, b) => sanitizeClipTiming(a).timelineOffset - sanitizeClipTiming(b).timelineOffset);
  return { tracks: tracks.map(t => t === track ? { ...track, clips } : t), aligned: true, nextOffset };
}
