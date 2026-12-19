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
