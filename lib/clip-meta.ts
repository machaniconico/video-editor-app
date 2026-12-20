import type { TimelineClip, TimelineTrack } from "./editor-context";
import { resolveSelectedClip } from "./timeline-slip";
import { isTrackLocked } from "./track-lock";
import { isValidTrackColor } from "./track-meta";

export { TRACK_COLOR_PALETTE } from "./track-meta";

export const MAX_CLIP_NOTE_LENGTH = 80;
export type ClipMetaPatch = { labelColor?: string | null; note?: string | null };

export function sanitizeClipNote(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  return Array.from(cleaned).slice(0, MAX_CLIP_NOTE_LENGTH).join("").trim() || undefined;
}

export function sanitizeClipLabelColor(raw: unknown): string | undefined {
  return isValidTrackColor(raw) ? raw : undefined;
}

export function resolveClipDisplayColor(clip: Pick<TimelineClip, "labelColor">, trackColor: string): string {
  return sanitizeClipLabelColor(clip.labelColor) ?? trackColor;
}

export function updateClipMeta(
  tracks: TimelineTrack[], clipId: string, patch: ClipMetaPatch, trackId?: string,
): TimelineTrack[] {
  const target = resolveSelectedClip(tracks, clipId, trackId);
  if (!target || isTrackLocked(target.track) || (trackId !== undefined && target.track.id !== trackId)) return tracks;
  const { track, clip } = target;
  const labelColor = patch.labelColor === null ? undefined : sanitizeClipLabelColor(patch.labelColor) ?? clip.labelColor;
  const note = patch.note === undefined ? clip.note : sanitizeClipNote(patch.note);
  if (labelColor === clip.labelColor && note === clip.note) return tracks;

  const next = { ...clip };
  if (labelColor) next.labelColor = labelColor;
  else delete next.labelColor;
  if (note) next.note = note;
  else delete next.note;
  return tracks.map(item => item === track
    ? { ...track, clips: track.clips.map(current => current === clip ? next : current) }
    : item);
}
