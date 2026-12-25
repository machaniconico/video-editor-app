import type { TimelineClip, TimelineTrack } from "./editor-context";
import { clipEndTime, sanitizeClipTiming } from "./timeline-seek";
import { resolveSelectedClip } from "./timeline-slip";
import { isTrackLocked } from "./track-lock";
import { trackSection, type TrackMoveDirection, type TrackMoveEdge } from "./track-meta";

export type ClipTrackMoveBlockReason = "not-found" | "source-locked" | "no-target-track" | "target-locked" | "overlap";
export type ClipTrackMoveResult = {
  tracks: TimelineTrack[];
  moved: boolean;
  targetTrackId?: string;
  targetTrackLabel?: string;
  reason?: ClipTrackMoveBlockReason;
};
export type ClipTrackMoveAvailability = {
  canMoveUp: boolean;
  canMoveDown: boolean;
  upReason?: ClipTrackMoveBlockReason;
  downReason?: ClipTrackMoveBlockReason;
  upTrackLabel?: string;
  downTrackLabel?: string;
};

const EPS = 1e-3;
const startOf = (clip: TimelineClip) => sanitizeClipTiming(clip).timelineOffset;

function destination(
  tracks: TimelineTrack[], selected: ReturnType<typeof resolveSelectedClip>, move: TrackMoveDirection | TrackMoveEdge,
): { target?: TimelineTrack; reason?: ClipTrackMoveBlockReason } {
  if (!selected) return { reason: "not-found" };
  const { track, clip } = selected;
  if (isTrackLocked(track)) return { reason: "source-locked" };
  const section = trackSection(track.type);
  const step = move === "up" || move === "bottom" ? -1 : 1;
  const startIndex = move === "top" ? 0
    : move === "bottom" ? tracks.length - 1
    : tracks.indexOf(track) + step;
  for (let i = startIndex; i >= 0 && i < tracks.length; i += step) {
    const target = tracks[i];
    if (trackSection(target.type) !== section) continue;
    if (target === track && (move === "top" || move === "bottom")) break;
    if (isTrackLocked(target)) return { target, reason: "target-locked" };
    const start = startOf(clip);
    const end = clipEndTime(clip);
    if (target.clips.some(other => startOf(other) < end - EPS && start < clipEndTime(other) - EPS)) {
      return { target, reason: "overlap" };
    }
    return { target };
  }
  return { reason: "no-target-track" };
}

function moveClip(
  tracks: TimelineTrack[], clipId: string, move: TrackMoveDirection | TrackMoveEdge, trackId?: string | null,
): ClipTrackMoveResult {
  const selected = resolveSelectedClip(tracks, clipId, trackId);
  const { target, reason } = destination(tracks, selected, move);
  if (!selected || !target || reason) return { tracks, moved: false, reason };
  const { track, clip } = selected;
  const next = [...tracks];
  next[tracks.indexOf(track)] = { ...track, clips: track.clips.filter(c => c !== clip) };
  next[tracks.indexOf(target)] = { ...target, clips: [...target.clips, clip].sort((a, b) => startOf(a) - startOf(b)) };
  return { tracks: next, moved: true, targetTrackId: target.id, targetTrackLabel: target.label };
}

export function moveClipBetweenTracks(
  tracks: TimelineTrack[], clipId: string, direction: TrackMoveDirection, trackId?: string | null,
): ClipTrackMoveResult {
  return moveClip(tracks, clipId, direction, trackId);
}

export function moveClipToTrackEdge(
  tracks: TimelineTrack[], clipId: string, edge: TrackMoveEdge, trackId?: string | null,
): ClipTrackMoveResult {
  return moveClip(tracks, clipId, edge, trackId);
}

export function getClipTrackMoveAvailability(
  tracks: TimelineTrack[], clipId: string, trackId?: string | null,
): ClipTrackMoveAvailability {
  const selected = resolveSelectedClip(tracks, clipId, trackId);
  const up = destination(tracks, selected, "up");
  const down = destination(tracks, selected, "down");
  return {
    canMoveUp: !up.reason, canMoveDown: !down.reason,
    upReason: up.reason, downReason: down.reason,
    upTrackLabel: up.target?.label, downTrackLabel: down.target?.label,
  };
}
