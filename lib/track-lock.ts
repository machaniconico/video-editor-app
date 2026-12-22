import type { TimelineTrack } from "./editor-context";

export function isTrackLocked(track: Pick<TimelineTrack, "isLocked"> | null | undefined): boolean {
  return track?.isLocked === true;
}

export function toggleTrackLock(tracks: TimelineTrack[], trackId: string): TimelineTrack[] {
  const target = tracks.find(track => track.id === trackId);
  if (!target) return tracks;
  const next = { ...target };
  if (isTrackLocked(target)) delete next.isLocked;
  else next.isLocked = true;
  return tracks.map(track => track === target ? next : track);
}

export type UnlockAllTracksResult = {
  tracks: TimelineTrack[];
  unlockedCount: number;
};

export function countLockedTracks(tracks: readonly TimelineTrack[]): number {
  return tracks.reduce((count, track) => count + (isTrackLocked(track) ? 1 : 0), 0);
}

export function unlockAllTracks(tracks: TimelineTrack[]): UnlockAllTracksResult {
  let unlockedCount = 0;
  const next = tracks.map(track => {
    if (!isTrackLocked(track)) return track;
    unlockedCount++;
    return { ...track, isLocked: false };
  });
  return { tracks: unlockedCount ? next : tracks, unlockedCount };
}

export function filterEditableTracks(tracks: readonly TimelineTrack[]) {
  return tracks.filter(track => !isTrackLocked(track));
}

// IDs can occur on both sides when tracks share a clip ID. Scope writes by track.
export function partitionUnlockedClipIds(tracks: readonly TimelineTrack[], selected: ReadonlySet<string>) {
  const unlocked = new Set<string>();
  const locked = new Set<string>();
  for (const track of tracks) {
    const destination = isTrackLocked(track) ? locked : unlocked;
    for (const clip of track.clips) if (selected.has(clip.id)) destination.add(clip.id);
  }
  return { unlocked, locked };
}
