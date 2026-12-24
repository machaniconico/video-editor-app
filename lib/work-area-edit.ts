import type { TimelineClip, TimelineTrack, TimelineWorkArea } from "./editor-context";
import { clipEndTime, sanitizeClipTiming, splitTimelineClip } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";
import { MIN_WORK_AREA_SPAN } from "./work-area";

export interface WorkAreaEditResult {
  tracks: TimelineTrack[];
  removedCount: number;
  modifiedCount: number;
  skippedLockedTracks: number;
}

type NewClipId = (baseId: string, index: number) => string;
const EPS = 1e-6;
const WORK_AREA_SPAN_EPS = 1e-9;

export function isEditableWorkArea(area: TimelineWorkArea | null | undefined): area is TimelineWorkArea {
  return !!area && Number.isFinite(area.inPoint) && Number.isFinite(area.outPoint)
    && Number.isFinite(area.outPoint - area.inPoint) && area.outPoint - area.inPoint >= MIN_WORK_AREA_SPAN - WORK_AREA_SPAN_EPS;
}

function hasClipOverlap(clips: TimelineClip[]): boolean {
  const ranges = clips.map(clip => ({ start: sanitizeClipTiming(clip).timelineOffset, end: clipEndTime(clip) }));
  ranges.sort((a, b) => a.start - b.start);
  let previousEnd = 0;
  for (const { start, end } of ranges) {
    if (end <= start) continue;
    if (start < previousEnd) return true;
    previousEnd = end;
  }
  return false;
}

function editRange(
  tracks: TimelineTrack[], area: TimelineWorkArea | null | undefined, ripple: boolean, newClipId?: NewClipId,
): WorkAreaEditResult {
  const result = { tracks, removedCount: 0, modifiedCount: 0, skippedLockedTracks: 0 };
  if (!isEditableWorkArea(area)) return result;
  const { inPoint, outPoint } = area;
  // An extract shifts the following clips to the cut, so even a small overhang must be trimmed.
  const edgeTolerance = ripple ? 0 : EPS;
  const ids = new Set(tracks.flatMap(track => track.clips.map(clip => clip.id)));
  let index = 0;
  function rightId(base: string) {
    const preferred = newClipId?.(base, index++) || base + "_R";
    let id = preferred;
    for (let suffix = 1; ids.has(id); suffix++) id = preferred + "_" + suffix;
    ids.add(id);
    return id;
  }

  const next = tracks.map(track => {
    if (isTrackLocked(track)) {
      result.skippedLockedTracks++;
      return track;
    }
    // Stage the whole track before counting edits or assigning split IDs.
    const clips: TimelineClip[] = [];
    const splitRightClips: TimelineClip[] = [];
    let removedCount = 0;
    let modifiedCount = 0;
    for (const clip of track.clips) {
      const start = sanitizeClipTiming(clip).timelineOffset;
      const end = clipEndTime(clip);
      if (start >= outPoint - edgeTolerance) {
        const offset = Math.max(0, inPoint + (start - outPoint));
        if (ripple && offset !== start) {
          clips.push({ ...clip, timelineOffset: offset });
          modifiedCount++;
        } else clips.push(clip);
        continue;
      }
      if (end <= inPoint + edgeTolerance) {
        clips.push(clip);
        continue;
      }
      const keepLeft = start < inPoint - edgeTolerance;
      const keepRight = end > outPoint + edgeTolerance;
      if (!keepLeft && !keepRight) {
        removedCount++;
        continue;
      }
      if (clip.compound) {
        if (ripple) return track;
        clips.push(clip);
        continue;
      }
      // Cut the original independently at each boundary so ramps and animated
      // masks/keyframes are sampled only once, just like a playhead split.
      const left = keepLeft ? splitTimelineClip(clip, inPoint)?.[0] : undefined;
      const right = keepRight ? splitTimelineClip(clip, outPoint)?.[1] : undefined;
      if ((keepLeft && !left) || (keepRight && !right)) {
        if (ripple && keepRight) return track;
        clips.push(clip);
        continue;
      }
      if (left) clips.push({ ...left, id: clip.id });
      if (right) {
        const nextRight = { ...right, id: clip.id, timelineOffset: ripple ? Math.max(0, inPoint) : outPoint };
        clips.push(nextRight);
        if (left) splitRightClips.push(nextRight);
      }
      modifiedCount++;
    }
    if ((!removedCount && !modifiedCount) || (ripple && hasClipOverlap(clips))) return track;
    for (const clip of splitRightClips) clip.id = rightId(clip.id);
    result.removedCount += removedCount;
    result.modifiedCount += modifiedCount;
    return { ...track, clips };
  });
  if (result.removedCount || result.modifiedCount) result.tracks = next;
  return result;
}

export function liftWorkAreaRange(
  tracks: TimelineTrack[], workArea: TimelineWorkArea | null | undefined, newClipId?: NewClipId,
): WorkAreaEditResult {
  return editRange(tracks, workArea, false, newClipId);
}

export function extractWorkAreaRange(
  tracks: TimelineTrack[], workArea: TimelineWorkArea | null | undefined, newClipId?: NewClipId,
): WorkAreaEditResult {
  return editRange(tracks, workArea, true, newClipId);
}
