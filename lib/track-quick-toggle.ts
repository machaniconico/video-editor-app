import type { TimelineTrack } from "./editor-context";
import { isTrackLocked } from "./track-lock";

export type TrackToggleFlag = "isMuted" | "isSolo" | "isLocked" | "isHidden";

export function resolveTargetTrackIds(
  tracks: readonly TimelineTrack[],
  selection: ReadonlyMap<string, ReadonlySet<string>> | null | undefined,
  selectedClipTrackId: string | null | undefined,
  selectedTrackId: string | null | undefined,
): Set<string> | null {
  const existingIds = new Set(tracks.map(track => track.id));
  if (selection?.size) {
    const selectedIds = new Set([...selection.keys()].filter(id => existingIds.has(id)));
    if (selectedIds.size) return selectedIds;
  }
  if (selectedClipTrackId && existingIds.has(selectedClipTrackId)) return new Set([selectedClipTrackId]);
  if (selectedTrackId && existingIds.has(selectedTrackId)) return new Set([selectedTrackId]);
  return null;
}

export function resolveActiveTrackId(
  tracks: readonly TimelineTrack[],
  selectedClipTrackId: string | null | undefined,
  selectedTrackId: string | null | undefined,
): string | null {
  const targetTrackIds = resolveTargetTrackIds(tracks, null, selectedClipTrackId, selectedTrackId);
  return targetTrackIds?.values().next().value ?? null;
}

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

export function getTrackMixQuickState(tracks: readonly TimelineTrack[], trackId: string) {
  const target = tracks.find(track => track.id === trackId);
  const others = target ? tracks.filter(track => track.id !== trackId && !isTrackLocked(track)) : [];
  return {
    isExclusiveSolo: target?.isSolo === true && others.every(track => track.isSolo !== true),
    allOtherUnlockedMuted: others.length > 0 && others.every(track => track.isMuted === true),
    hasEligibleOtherTracks: others.length > 0,
    isTargetLocked: isTrackLocked(target),
  };
}

export function soloExclusiveTrack(tracks: readonly TimelineTrack[], trackId: string) {
  const target = tracks.find(track => track.id === trackId);
  const targetLocked = isTrackLocked(target);
  if (!target || targetLocked) {
    return {
      tracks: tracks as TimelineTrack[], changedCount: 0, skippedLockedCount: targetLocked ? 1 : 0,
      targetLocked, missing: !target, soloActive: target?.isSolo === true,
    };
  }

  const soloActive = !getTrackMixQuickState(tracks, trackId).isExclusiveSolo;
  let changedCount = 0, skippedLockedCount = 0;
  const next = tracks.map(track => {
    if (!soloActive && track !== target) return track;
    const isSolo = track === target && soloActive;
    if (Boolean(track.isSolo) === isSolo) return track;
    if (isTrackLocked(track)) {
      skippedLockedCount++;
      return track;
    }
    changedCount++;
    return { ...track, isSolo };
  });
  return {
    tracks: changedCount ? next : tracks as TimelineTrack[], changedCount, skippedLockedCount,
    targetLocked, missing: false, soloActive,
  };
}

export function toggleMuteOtherTracks(tracks: readonly TimelineTrack[], trackId: string) {
  const missing = !tracks.some(track => track.id === trackId);
  const ids = new Set<string>();
  if (!missing) {
    for (const track of tracks) if (track.id !== trackId) ids.add(track.id);
  }
  const result = toggleTracksFlag(tracks, ids, "isMuted");
  return {
    tracks: result.tracks, changedCount: result.changedCount, skippedLockedCount: result.skippedLockedCount,
    missing, noOtherTracks: !missing && !ids.size, mutedOthers: result.nextValue,
  };
}

export function toggleHideOtherTracks(tracks: readonly TimelineTrack[], trackId: string) {
  const target = tracks.find(track => track.id === trackId);
  const missing = !target;
  const unsupportedTarget = Boolean(target && target.type !== "video");
  const ids = new Set<string>();
  if (!missing && !unsupportedTarget) {
    for (const track of tracks) {
      if (track.id !== trackId && track.type === "video") ids.add(track.id);
    }
  }
  const result = toggleTracksFlag(tracks, ids, "isHidden");
  return {
    tracks: result.tracks, changedCount: result.changedCount, skippedLockedCount: result.skippedLockedCount,
    missing, unsupportedTarget, noOtherVideoTracks: !missing && !unsupportedTarget && !ids.size,
    hiddenOthers: result.nextValue,
  };
}

export function toggleLockOtherTracks(tracks: readonly TimelineTrack[], trackId: string) {
  const missing = !tracks.some(track => track.id === trackId);
  const ids = new Set<string>();
  if (!missing) {
    for (const track of tracks) if (track.id !== trackId) ids.add(track.id);
  }
  const result = toggleTracksFlag(tracks, ids, "isLocked");
  return {
    tracks: result.tracks, changedCount: result.changedCount,
    missing, noOtherTracks: !missing && !ids.size, lockedOthers: result.nextValue,
  };
}
