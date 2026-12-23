import { clipTimelineDuration } from "./direct-keyframe-edit";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import type { TrackSelection } from "./multi-select";
import { isTrackLocked } from "./track-lock";
import { trackSection } from "./track-meta";

export type ClipClipboardEntry = {
  sourceTrackId: string;
  trackType: TimelineTrack["type"];
  clip: TimelineClip;
  relativeOffset: number;
};

export type ClipClipboardPayload = {
  entries: ClipClipboardEntry[];
  operation: "copy" | "cut";
};

const VIDEO_OVERLAP_EPSILON = 1e-6;

function overlappingClipEnd(clip: TimelineClip, start: number, duration: number): number | undefined {
  const clipDuration = clipTimelineDuration(clip);
  const clipEnd = clip.timelineOffset + clipDuration;
  if (clipDuration > 0 && start < clipEnd - VIDEO_OVERLAP_EPSILON &&
      clip.timelineOffset < start + duration - VIDEO_OVERLAP_EPSILON) {
    return clipEnd;
  }
  return undefined;
}

// Clip data consists of plain objects and arrays, including on Hermes.
function cloneClipData<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneClipData) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneClipData(item)])) as T;
  }
  return value;
}

function buildPayload(
  clips: Omit<ClipClipboardEntry, "relativeOffset">[],
  operation: ClipClipboardPayload["operation"],
): ClipClipboardPayload | null {
  if (!clips.length) return null;
  const minStart = clips.reduce((min, { clip }) => Math.min(min, clip.timelineOffset), Infinity);
  return {
    operation,
    entries: clips.map(({ sourceTrackId, trackType, clip }) => ({
      sourceTrackId,
      trackType,
      clip: cloneClipData(clip),
      relativeOffset: Math.max(0, clip.timelineOffset - minStart),
    })),
  };
}

export function copySelectedClips(
  tracks: readonly TimelineTrack[],
  selection: TrackSelection | null | undefined,
): ClipClipboardPayload | null {
  if (!selection?.size) return null;
  const collected: Omit<ClipClipboardEntry, "relativeOffset">[] = [];
  for (const track of tracks) {
    const selectedIds = selection.get(track.id);
    if (!selectedIds?.size) continue;
    for (const clip of track.clips) {
      if (selectedIds.has(clip.id)) collected.push({ sourceTrackId: track.id, trackType: track.type, clip });
    }
  }
  return buildPayload(collected, "copy");
}

export function cutSelectedClips(
  tracks: TimelineTrack[],
  selection: TrackSelection | null | undefined,
): { tracks: TimelineTrack[]; clipboard: ClipClipboardPayload | null; cutCount: number; skippedLockedCount: number } {
  if (!selection?.size) return { tracks, clipboard: null, cutCount: 0, skippedLockedCount: 0 };
  const collected: Omit<ClipClipboardEntry, "relativeOffset">[] = [];
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    const selectedIds = selection.get(track.id);
    if (!selectedIds?.size) return track;
    if (isTrackLocked(track)) {
      for (const clip of track.clips) if (selectedIds.has(clip.id)) skippedLockedCount++;
      return track;
    }
    const clips = track.clips.filter(clip => {
      if (!selectedIds.has(clip.id)) return true;
      collected.push({ sourceTrackId: track.id, trackType: track.type, clip });
      return false;
    });
    return clips.length === track.clips.length ? track : { ...track, clips };
  });
  return {
    tracks: collected.length ? nextTracks : tracks,
    clipboard: buildPayload(collected, "cut"),
    cutCount: collected.length,
    skippedLockedCount,
  };
}

export function pasteClipsAtPlayhead(
  tracks: TimelineTrack[],
  clipboard: ClipClipboardPayload | null | undefined,
  playheadTime: number,
  preferredTrackId?: string | null,
  makeId?: (index: number) => string,
): {
  tracks: TimelineTrack[];
  pastedCount: number;
  skippedCount: number;
  pastedSelection: TrackSelection;
  firstPasted: { trackId: string; clipId: string } | null;
} {
  const pastedSelection = new Map<string, Set<string>>();
  const entries = clipboard?.entries;
  if (!entries?.length) return { tracks, pastedCount: 0, skippedCount: 0, pastedSelection, firstPasted: null };

  const baseTime = Number.isFinite(playheadTime) && playheadTime > 0 ? playheadTime : 0;
  const usedIds = new Set<string>();
  function collectClipIds(clip: TimelineClip) {
    usedIds.add(clip.id);
    clip.compound?.clips.forEach(collectClipIds);
  }
  for (const track of tracks) track.clips.forEach(collectClipIds);
  for (const { clip } of entries) collectClipIds(clip);

  const stamp = makeId ? "" : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let clipIndex = 0;
  function renewClipIds(clip: TimelineClip) {
    const index = clipIndex++;
    const base = makeId?.(index) || `clip_${stamp}_${index}`;
    let id = base;
    for (let suffix = 1; usedIds.has(id); suffix++) id = `${base}_${suffix}`;
    usedIds.add(id);
    clip.id = id;
    clip.compound?.clips.forEach(renewClipIds);
  }

  const unlockedTracks = tracks.filter(track => !isTrackLocked(track));
  const singleSource = entries.every(entry => entry.sourceTrackId === entries[0].sourceTrackId);
  const preferredTrack = singleSource ? unlockedTracks.find(track => track.id === preferredTrackId) : undefined;
  const additions = new Map<TimelineTrack, TimelineClip[]>();
  function clipsOnTrack(track: TimelineTrack): TimelineClip[] {
    return [...track.clips, ...(additions.get(track) ?? [])];
  }
  let pastedCount = 0;
  let skippedCount = 0;
  let firstPasted: { trackId: string; clipId: string } | null = null;
  const pending: {
    entry: ClipClipboardEntry;
    clip: TimelineClip;
    target: TimelineTrack;
    compatibleTracks: TimelineTrack[];
  }[] = [];
  for (const entry of entries) {
    const section = trackSection(entry.trackType);
    const compatibleTracks = unlockedTracks.filter(track => trackSection(track.type) === section);
    const destination = preferredTrack && trackSection(preferredTrack.type) === section
      ? preferredTrack
      : compatibleTracks.find(track => track.id === entry.sourceTrackId) ?? compatibleTracks[0];
    if (!destination) {
      skippedCount++;
      continue;
    }

    const clip = cloneClipData(entry.clip);
    renewClipIds(clip);
    pending.push({ entry, clip, target: destination, compatibleTracks });
  }

  // Allocate IDs in clipboard order, then place equal-time entries in their original order.
  pending.sort((a, b) => a.entry.relativeOffset - b.entry.relativeOffset);
  const lastEndByDestTrack = new Map<string, number>();
  const lastEndBySourceTrack = new Map<string, number>();
  let lastVideoStart = 0;
  for (const { entry, clip, target, compatibleTracks } of pending) {
    let destination = target;
    const desiredOffset = Math.max(0, baseTime + entry.relativeOffset);
    clip.timelineOffset = desiredOffset;
    if (trackSection(entry.trackType) === "video") {
      const duration = clipTimelineDuration(clip);
      const minOffset = Math.max(
        desiredOffset,
        lastVideoStart,
        lastEndBySourceTrack.get(entry.sourceTrackId) ?? 0,
      );
      const overlaps = (clips: TimelineClip[], offset: number) =>
        clips.some(other => overlappingClipEnd(other, offset, duration) !== undefined);
      const isTrackFreeAtMin = (track: TimelineTrack) =>
        minOffset >= (lastEndByDestTrack.get(track.id) ?? 0) &&
        !(duration > 0 && overlaps(clipsOnTrack(track), minOffset));
      if (isTrackFreeAtMin(target)) {
        destination = target;
        clip.timelineOffset = minOffset;
      } else {
        const freeTrack = compatibleTracks.find(track => track !== target && isTrackFreeAtMin(track));
        if (freeTrack) {
          destination = freeTrack;
          clip.timelineOffset = minOffset;
        } else {
          destination = target;
          clip.timelineOffset = Math.max(minOffset, lastEndByDestTrack.get(target.id) ?? 0);
          if (duration > 0) {
            const destinationClips = clipsOnTrack(target);
            destinationClips.sort((a, b) => a.timelineOffset - b.timelineOffset);
            for (const other of destinationClips) {
              clip.timelineOffset = overlappingClipEnd(other, clip.timelineOffset, duration) ?? clip.timelineOffset;
            }
          }
        }
      }
      lastVideoStart = Math.max(lastVideoStart, clip.timelineOffset);
      const end = clip.timelineOffset + duration;
      lastEndByDestTrack.set(destination.id, Math.max(lastEndByDestTrack.get(destination.id) ?? 0, end));
      lastEndBySourceTrack.set(entry.sourceTrackId, Math.max(lastEndBySourceTrack.get(entry.sourceTrackId) ?? 0, end));
    }
    const clips = additions.get(destination) ?? [];
    clips.push(clip);
    additions.set(destination, clips);
    const ids = pastedSelection.get(destination.id) ?? new Set<string>();
    ids.add(clip.id);
    pastedSelection.set(destination.id, ids);
    firstPasted ??= { trackId: destination.id, clipId: clip.id };
    pastedCount++;
  }

  const nextTracks = pastedCount ? tracks.map(track => {
    if (!additions.has(track)) return track;
    const clips = clipsOnTrack(track);
    if (trackSection(track.type) === "video") clips.sort((a, b) => a.timelineOffset - b.timelineOffset);
    return { ...track, clips };
  }) : tracks;
  return { tracks: nextTracks, pastedCount, skippedCount, pastedSelection, firstPasted };
}
