import type { TimelineTrack } from "./editor-context";
import { isTrackLocked } from "./track-lock";

export type TrackAudioResetStatus = {
  mutedCount: number;
  soloCount: number;
  unlockableMutedCount: number;
  unlockableSoloCount: number;
  lockedMutedCount: number;
  lockedSoloCount: number;
};

export type TrackAudioResetResult = {
  tracks: TimelineTrack[];
  changedCount: number;
  skippedLockedCount: number;
};

export function getTrackAudioResetStatus(tracks: TimelineTrack[]): TrackAudioResetStatus {
  let mutedCount = 0, soloCount = 0, lockedMutedCount = 0, lockedSoloCount = 0;
  for (const track of tracks) {
    const locked = isTrackLocked(track);
    if (track.isMuted === true) {
      mutedCount++;
      if (locked) lockedMutedCount++;
    }
    if (track.isSolo === true) {
      soloCount++;
      if (locked) lockedSoloCount++;
    }
  }
  return {
    mutedCount, soloCount, lockedMutedCount, lockedSoloCount,
    unlockableMutedCount: mutedCount - lockedMutedCount,
    unlockableSoloCount: soloCount - lockedSoloCount,
  };
}

function resetFlag(tracks: TimelineTrack[], flag: "isMuted" | "isSolo"): TrackAudioResetResult {
  let changedCount = 0, skippedLockedCount = 0;
  const next = tracks.map(track => {
    if (track[flag] !== true) return track;
    if (isTrackLocked(track)) {
      skippedLockedCount++;
      return track;
    }
    changedCount++;
    return { ...track, [flag]: false };
  });
  return { tracks: changedCount ? next : tracks, changedCount, skippedLockedCount };
}

export function unmuteAllTracks(tracks: TimelineTrack[]): TrackAudioResetResult {
  return resetFlag(tracks, "isMuted");
}

export function clearAllTrackSolo(tracks: TimelineTrack[]): TrackAudioResetResult {
  return resetFlag(tracks, "isSolo");
}
