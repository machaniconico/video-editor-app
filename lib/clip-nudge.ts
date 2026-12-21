import type { TimelineTrack } from "./editor-context";
import { clipEndTime, sanitizeClipTiming } from "./timeline-seek";
import { resolveSelectedClip } from "./timeline-slip";
import { isTrackLocked } from "./track-lock";

export const DEFAULT_NUDGE_FPS = 30;
export const NUDGE_COARSE_SEC = 0.5;

export function frameNudgeStep(fps = DEFAULT_NUDGE_FPS): number {
  return 1 / (Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_NUDGE_FPS);
}

export type ClipNudgeBlockReason = "not-found" | "locked" | "invalid-delta" | "at-start" | "overlap";
export type ClipNudgeResult = {
  tracks: TimelineTrack[];
  nudged: boolean;
  nextOffset?: number;
  appliedDelta?: number;
  clamped?: boolean;
  reason?: ClipNudgeBlockReason;
};

const roundSeconds = (seconds: number) => Math.round(seconds * 1000) / 1000;

export function nudgeClipPosition(
  tracks: TimelineTrack[], clipId: string, deltaSeconds: number, trackId?: string | null,
): ClipNudgeResult {
  const blocked = (reason: ClipNudgeBlockReason): ClipNudgeResult => ({ tracks, nudged: false, reason });
  if (!Number.isFinite(deltaSeconds) || Math.abs(deltaSeconds) <= 1e-6) return blocked("invalid-delta");
  const selected = resolveSelectedClip(tracks, clipId, trackId);
  if (!selected) return blocked("not-found");
  const { track, clip } = selected;
  if (isTrackLocked(track)) return blocked("locked");

  const start = sanitizeClipTiming(clip).timelineOffset;
  const end = clipEndTime(clip);
  const duration = Math.max(0, end - start);
  const desiredStart = start + deltaSeconds;
  const backward = deltaSeconds < 0;
  let lower = 0;
  let upper = Infinity;
  for (const other of track.clips) {
    if (other === clip) continue;
    if (backward) {
      const otherEnd = clipEndTime(other);
      if (otherEnd <= start + 1e-3) lower = Math.max(lower, otherEnd);
    } else {
      const otherStart = sanitizeClipTiming(other).timelineOffset;
      if (otherStart >= end - 1e-3) upper = Math.min(upper, otherStart - duration);
    }
  }

  // Round fractional-millisecond boundaries inward without reversing a flush nudge.
  const rounded = roundSeconds(Math.max(lower, Math.min(upper, desiredStart)));
  const nextOffset = backward
    ? Math.min(start, Math.max(rounded, Math.ceil(lower * 1000 - 1e-9) / 1000))
    : Math.max(start, Math.min(rounded, Math.floor(upper * 1000 + 1e-9) / 1000));
  if (!Number.isFinite(nextOffset)) return blocked("invalid-delta");
  if (Math.abs(nextOffset - start) < 1e-4) return blocked(backward && lower <= 1e-4 ? "at-start" : "overlap");

  const clips = track.clips.map(c => c === clip ? { ...clip, timelineOffset: nextOffset } : c)
    .sort((a, b) => sanitizeClipTiming(a).timelineOffset - sanitizeClipTiming(b).timelineOffset);
  return {
    tracks: tracks.map(t => t === track ? { ...track, clips } : t),
    nudged: true, nextOffset, appliedDelta: roundSeconds(nextOffset - start),
    clamped: Math.abs(nextOffset - roundSeconds(desiredStart)) > 1e-3,
  };
}
