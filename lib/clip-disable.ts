import type { TimelineClip, TimelineTrack } from "./editor-context";
import { isTrackLocked } from "./track-lock";

export function isClipDisabled(clip: Pick<TimelineClip, "isDisabled"> | null | undefined): boolean {
  return clip?.isDisabled === true;
}

export function toggleClipDisabled(tracks: TimelineTrack[], clipId: string, trackId?: string): TimelineTrack[] {
  const target = tracks.find(track => (trackId === undefined || track.id === trackId)
    && track.clips.some(clip => clip.id === clipId));
  if (!target || isTrackLocked(target)) return tracks;
  const clips = target.clips.map(clip => {
    if (clip.id !== clipId) return clip;
    const next = { ...clip };
    if (isClipDisabled(clip)) delete next.isDisabled;
    else next.isDisabled = true;
    return next;
  });
  return tracks.map(track => track === target ? { ...track, clips } : track);
}

export function filterEnabledTrackClips(tracks: TimelineTrack[]): TimelineTrack[] {
  let changed = false;
  const result = tracks.map(track => {
    if (!track.clips.some(isClipDisabled)) return track;
    changed = true;
    return { ...track, clips: track.clips.filter(clip => !isClipDisabled(clip)) };
  });
  return changed ? result : tracks;
}
