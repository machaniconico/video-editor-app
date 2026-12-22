import type { TimelineTrack } from "./editor-context";
import { isTrackLocked } from "./track-lock";

export type TrackToggleFlag = "isMuted" | "isSolo" | "isLocked" | "isHidden";

export function toggleTracksFlag(
  tracks: readonly TimelineTrack[],
  trackIds: ReadonlySet<string>,
  flag: TrackToggleFlag,
): {
  tracks: TimelineTrack[];
  changedCount: number;
  skippedLockedCount: number;
  skippedUnsupportedCount: number;
  nextValue: boolean;
} {
  if (!trackIds.size) {
    return { tracks: tracks as TimelineTrack[], changedCount: 0, skippedLockedCount: 0, skippedUnsupportedCount: 0, nextValue: false };
  }

  const eligible = new Set<TimelineTrack>();
  let skippedLockedCount = 0;
  let skippedUnsupportedCount = 0;
  let nextValue = false;
  for (const track of tracks) {
    if (!trackIds.has(track.id)) continue;
    if (flag === "isHidden" && track.type !== "video") {
      skippedUnsupportedCount++;
      continue;
    }
    if (flag !== "isLocked" && isTrackLocked(track)) {
      skippedLockedCount++;
      continue;
    }
    eligible.add(track);
    if (track[flag] !== true) nextValue = true;
  }

  let changedCount = 0;
  const next = tracks.map(track => {
    if (!eligible.has(track) || Boolean(track[flag]) === nextValue) return track;
    changedCount++;
    return { ...track, [flag]: nextValue };
  });
  return { tracks: changedCount ? next : tracks as TimelineTrack[], changedCount, skippedLockedCount, skippedUnsupportedCount, nextValue };
}
