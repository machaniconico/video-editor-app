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

export interface EnableAllClipsResult {
  tracks: TimelineTrack[];
  count: number;
  skippedLocked: number;
}

function countDisabledRecursive(clip: TimelineClip): number {
  const children = clip.compound?.clips;
  const selfCount = isClipDisabled(clip) ? 1 : 0;
  if (!Array.isArray(children)) return selfCount;
  return children.reduce((total, child) => total + countDisabledRecursive(child), selfCount);
}

function enableClipRecursive(clip: TimelineClip): { clip: TimelineClip; count: number } {
  const children = clip.compound?.clips;
  let childCount = 0;
  const nextChildren = Array.isArray(children) ? children.map(child => {
    const result = enableClipRecursive(child);
    childCount += result.count;
    return result.clip;
  }) : undefined;

  const selfDisabled = isClipDisabled(clip);
  if (!selfDisabled && childCount === 0) return { clip, count: 0 };

  const next = { ...clip };
  if (selfDisabled) delete next.isDisabled;
  if (childCount > 0 && clip.compound && nextChildren) {
    next.compound = { ...clip.compound, clips: nextChildren };
  }
  return { clip: next, count: (selfDisabled ? 1 : 0) + childCount };
}

export function enableAllClips(tracks: TimelineTrack[]): EnableAllClipsResult {
  let count = 0;
  let skippedLocked = 0;
  const nextTracks = tracks.map(track => {
    if (isTrackLocked(track)) {
      for (const clip of track.clips) skippedLocked += countDisabledRecursive(clip);
      return track;
    }
    let trackCount = 0;
    const clips = track.clips.map(clip => {
      const result = enableClipRecursive(clip);
      trackCount += result.count;
      return result.clip;
    });
    if (trackCount === 0) return track;
    count += trackCount;
    return { ...track, clips };
  });
  return { tracks: count ? nextTracks : tracks, count, skippedLocked };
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
