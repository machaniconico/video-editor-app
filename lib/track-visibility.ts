import type { TimelineTrack } from "./editor-context";
import { isTrackLocked } from "./track-lock";

export type TrackVisibilityStatus = {
  hiddenCount: number;
  unlockableHiddenCount: number;
  lockedHiddenCount: number;
};

export type TrackVisibilityResult = {
  tracks: TimelineTrack[];
  changedCount: number;
  skippedLockedCount: number;
};

export function getTrackVisibilityStatus(tracks: readonly TimelineTrack[]): TrackVisibilityStatus {
  let hiddenCount = 0;
  let lockedHiddenCount = 0;
  for (const track of tracks) {
    if (track.isHidden !== true) continue;
    hiddenCount++;
    if (isTrackLocked(track)) lockedHiddenCount++;
  }
  return {
    hiddenCount,
    unlockableHiddenCount: hiddenCount - lockedHiddenCount,
    lockedHiddenCount,
  };
}

export function showAllTracks(tracks: TimelineTrack[]): TrackVisibilityResult {
  let changedCount = 0;
  let skippedLockedCount = 0;
  const next = tracks.map(track => {
    if (track.isHidden !== true) return track;
    if (isTrackLocked(track)) {
      skippedLockedCount++;
      return track;
    }
    changedCount++;
    return { ...track, isHidden: false };
  });
  return { tracks: changedCount ? next : tracks, changedCount, skippedLockedCount };
}
