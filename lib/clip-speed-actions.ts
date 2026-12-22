import { fitDurationDependentAttributes, resetSpeed } from "./clip-attributes";
import { isCompoundClip } from "./compound-clips";
import { clipTimelineDuration } from "./direct-keyframe-edit";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import type { TrackSelection } from "./multi-select";
import { isTrackLocked } from "./track-lock";

type SpeedEditResult = {
  tracks: TimelineTrack[];
  updatedCount: number;
  skippedLockedCount: number;
};

type ReverseResult = SpeedEditResult & {
  skippedCompoundCount: number;
  nextReversed: boolean;
};

export function hasResettableSpeed(clip: TimelineClip, standardSpeed = resetSpeed(clip)): boolean {
  return clip.speed !== standardSpeed || clip.speedCurve != null || clip.speedRamp != null;
}

export function resetClipSpeedOnly(clip: TimelineClip): TimelineClip {
  const speed = resetSpeed(clip);
  if (!hasResettableSpeed(clip, speed)) return clip;

  const next = { ...clip, speed, speedCurve: undefined, speedRamp: undefined };
  const duration = clipTimelineDuration(next);
  if (next.freezeFrameAt !== undefined) {
    next.freezeFrameAt = Math.min(duration, Math.max(0, next.freezeFrameAt));
  }
  fitDurationDependentAttributes(next, duration);
  return next;
}

export function resetSelectionSpeed(
  tracks: readonly TimelineTrack[], selection: ReadonlyMap<string, ReadonlySet<string>>,
): SpeedEditResult {
  let updatedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    const ids = selection.get(track.id);
    if (!ids?.size) return track;
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(clip => ids.has(clip.id)).length;
      return track;
    }

    const before = updatedCount;
    const clips = track.clips.map(clip => {
      if (!ids.has(clip.id)) return clip;
      const next = resetClipSpeedOnly(clip);
      if (next !== clip) updatedCount++;
      return next;
    });
    return updatedCount === before ? track : { ...track, clips };
  });
  return { tracks: updatedCount ? nextTracks : tracks as TimelineTrack[], updatedCount, skippedLockedCount };
}

export function toggleClipsReverse(
  tracks: readonly TimelineTrack[], targetClipIds: ReadonlySet<string>,
): ReverseResult {
  return toggleReverse(tracks, () => targetClipIds);
}

export function toggleSelectionReverse(tracks: readonly TimelineTrack[], selection: TrackSelection): ReverseResult {
  return toggleReverse(tracks, track => selection.get(track.id));
}

function toggleReverse(
  tracks: readonly TimelineTrack[], getTargetIds: (track: TimelineTrack) => ReadonlySet<string> | undefined,
): ReverseResult {
  let skippedLockedCount = 0;
  let skippedCompoundCount = 0;
  let nextReversed = false;
  let hasUnlockedTargets = false;
  for (const track of tracks) {
    const ids = getTargetIds(track);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) {
        skippedLockedCount++;
      } else if (isCompoundClip(clip)) {
        skippedCompoundCount++;
      } else {
        hasUnlockedTargets = true;
        if (clip.isReversed !== true) nextReversed = true;
      }
    }
  }

  if (!hasUnlockedTargets) {
    return { tracks: tracks as TimelineTrack[], updatedCount: 0, skippedLockedCount, skippedCompoundCount, nextReversed };
  }

  let updatedCount = 0;
  const nextTracks = tracks.map(track => {
    const ids = getTargetIds(track);
    if (!ids?.size || isTrackLocked(track)) return track;
    const before = updatedCount;
    const clips = track.clips.map(clip => {
      if (!ids.has(clip.id) || isCompoundClip(clip) || clip.isReversed === nextReversed) return clip;
      updatedCount++;
      return { ...clip, isReversed: nextReversed };
    });
    return updatedCount === before ? track : { ...track, clips };
  });
  return { tracks: updatedCount ? nextTracks : tracks as TimelineTrack[], updatedCount, skippedLockedCount, skippedCompoundCount, nextReversed };
}
