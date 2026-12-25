import { getNextTrackColor, type TimelineClip, type TimelineTrack } from "./editor-context";
import { isTrackLocked } from "./track-lock";
import { defaultTrackLabel, MAX_TRACK_LABEL_LENGTH, sanitizeTrackLabel, trackSection } from "./track-meta";

export type CreateTrackResult = { tracks: TimelineTrack[]; newTrack: TimelineTrack };

function orderTracksForNavigation(tracks: readonly TimelineTrack[]): TimelineTrack[] {
  return [
    ...tracks.filter(track => trackSection(track.type) === "video"),
    ...tracks.filter(track => trackSection(track.type) !== "video"),
  ];
}

export function findAdjacentTrack(
  tracks: readonly TimelineTrack[],
  currentTrackId: string | null | undefined,
  direction: "prev" | "next",
): TimelineTrack | null {
  if (!tracks.length) return null;
  const ordered = orderTracksForNavigation(tracks);
  const index = currentTrackId ? ordered.findIndex(track => track.id === currentTrackId) : -1;
  if (index === -1) return direction === "next" ? ordered[0] : ordered[ordered.length - 1];

  const nextIndex = direction === "prev" ? index - 1 : index + 1;
  if (nextIndex < 0 || nextIndex >= ordered.length) return null;
  return ordered[nextIndex];
}

export function findEdgeTrack(
  tracks: readonly TimelineTrack[],
  currentTrackId: string | null | undefined,
  edge: "first" | "last",
): TimelineTrack | null {
  if (!tracks.length) return null;
  const ordered = orderTracksForNavigation(tracks);
  const target = edge === "first" ? ordered[0] : ordered[ordered.length - 1];
  if (currentTrackId && target.id === currentTrackId) return null;
  return target;
}

function uniqueId(base: string, usedIds: ReadonlySet<string>): string {
  let id = base;
  for (let suffix = 1; usedIds.has(id); suffix++) id = `${base}_${suffix}`;
  return id;
}

export function createTrack(
  tracks: readonly TimelineTrack[], type: "video" | "audio", makeId?: () => string,
): CreateTrackResult {
  const sameTypeCount = tracks.filter(track => track.type === type).length;
  const usedIds = new Set(tracks.map(track => track.id));
  const usedLabels = new Set(tracks.map(track => track.label));
  let labelIndex = sameTypeCount;
  while (usedLabels.has(defaultTrackLabel(type, labelIndex))) labelIndex++;

  const newTrack: TimelineTrack = {
    id: uniqueId(makeId?.() || `track_${type}_${sameTypeCount + 1}`, usedIds),
    type,
    label: defaultTrackLabel(type, labelIndex),
    color: getNextTrackColor(type, sameTypeCount),
    clips: [],
    isMuted: false,
    isLocked: false,
    isSolo: false,
    isHidden: false,
    volume: 1,
  };
  const nextTracks = [...tracks];
  if (type === "video") {
    let index = tracks.length;
    while (index > 0 && trackSection(tracks[index - 1].type) !== "video") index--;
    nextTracks.splice(index, 0, newTrack);
  } else {
    nextTracks.push(newTrack);
  }
  return { tracks: nextTracks, newTrack };
}

export type DuplicateTrackResult = {
  tracks: TimelineTrack[];
  duplicated: boolean;
  newTrackId?: string;
  newTrackLabel?: string;
};

// Clip data is made up of plain objects and arrays. Hermes may lack structuredClone.
function cloneClipData<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneClipData) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneClipData(item)])) as T;
  }
  return value;
}

export function duplicateTrack(
  tracks: TimelineTrack[], trackId: string, makeId?: (prefix: string, index: number) => string,
): DuplicateTrackResult {
  const index = tracks.findIndex(track => track.id === trackId);
  if (index < 0) return { tracks, duplicated: false };

  const target = tracks[index];
  const usedIds = new Set(tracks.map(track => track.id));
  function collectClipIds(clip: TimelineClip) {
    usedIds.add(clip.id);
    clip.compound?.clips.forEach(collectClipIds);
  }
  for (const track of tracks) track.clips.forEach(collectClipIds);

  const stamp = makeId ? "" : `_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  function nextId(prefix: string, position: number) {
    const base = makeId?.(prefix, position) || `${prefix}${stamp}_${position}`;
    const id = uniqueId(base, usedIds);
    usedIds.add(id);
    return id;
  }

  const newTrackId = nextId("track", 0);
  let clipIndex = 0;
  function renewClipIds(clip: TimelineClip) {
    clip.id = nextId("clip", clipIndex++);
    clip.compound?.clips.forEach(renewClipIds);
  }
  const clips = cloneClipData(target.clips);
  clips.forEach(renewClipIds);

  const suffix = " コピー";
  const fallback = defaultTrackLabel(target.type, 0);
  const base = Array.from(sanitizeTrackLabel(target.label, fallback))
    .slice(0, MAX_TRACK_LABEL_LENGTH - suffix.length).join("").trimEnd();
  const newTrackLabel = sanitizeTrackLabel(base + suffix, fallback + suffix);
  const copy = { ...target, id: newTrackId, label: newTrackLabel, clips, isLocked: false, isSolo: false };
  const nextTracks = [...tracks];
  nextTracks.splice(index + 1, 0, copy);
  return { tracks: nextTracks, duplicated: true, newTrackId, newTrackLabel };
}

export type RemoveTrackReason = "not-found" | "locked" | "last-in-section";

export type RemoveTrackResult = {
  tracks: TimelineTrack[];
  removed: boolean;
  reason?: RemoveTrackReason;
  removedLabel?: string;
  nextSelectedTrackId: string | null;
};

export function removeTrackById(
  tracks: TimelineTrack[], trackId: string | null | undefined,
): RemoveTrackResult {
  const target = trackId ? tracks.find(track => track.id === trackId) : undefined;
  if (!target) return { tracks, removed: false, reason: "not-found", nextSelectedTrackId: null };

  const { label: removedLabel, id } = target;
  if (isTrackLocked(target)) {
    return { tracks, removed: false, reason: "locked", removedLabel, nextSelectedTrackId: id };
  }

  const section = trackSection(target.type);
  if (tracks.filter(track => trackSection(track.type) === section).length <= 1) {
    return { tracks, removed: false, reason: "last-in-section", removedLabel, nextSelectedTrackId: id };
  }

  const nextSelectedTrack = findAdjacentTrack(tracks, id, "next") ?? findAdjacentTrack(tracks, id, "prev");
  return {
    tracks: tracks.filter(track => track.id !== id),
    removed: true,
    removedLabel,
    nextSelectedTrackId: nextSelectedTrack?.id ?? null,
  };
}

export type RemoveEmptyTracksResult = {
  tracks: TimelineTrack[];
  removedCount: number;
  removedLabels: string[];
};

function removableEmptyTrackIndices(tracks: TimelineTrack[]): Set<number> {
  const sectionsWithSurvivors = new Set(tracks
    .filter(track => track.clips.length > 0 || isTrackLocked(track))
    .map(track => trackSection(track.type)));
  const removable = new Set<number>();
  tracks.forEach((track, index) => {
    if (track.clips.length > 0 || isTrackLocked(track)) return;
    const section = trackSection(track.type);
    if (sectionsWithSurvivors.has(section)) removable.add(index);
    else sectionsWithSurvivors.add(section);
  });
  return removable;
}

export function countRemovableEmptyTracks(tracks: TimelineTrack[]): number {
  return removableEmptyTrackIndices(tracks).size;
}

export function removeEmptyTracks(tracks: TimelineTrack[]): RemoveEmptyTracksResult {
  const removable = removableEmptyTrackIndices(tracks);
  if (removable.size === 0) return { tracks, removedCount: 0, removedLabels: [] };

  return {
    tracks: tracks.filter((_, index) => !removable.has(index)),
    removedCount: removable.size,
    removedLabels: Array.from(removable, index => tracks[index].label),
  };
}
