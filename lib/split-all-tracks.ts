import { isCompoundClip } from "./compound-clips";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { clipEndTime, sanitizeClipTiming, splitSourceTime, splitTimelineClip } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";

export const MIN_SPLIT_SEGMENT = 0.05;

export interface SplitAllResult {
  tracks: TimelineTrack[];
  splitCount: number;
  skippedLockedTracks: number;
  skippedCompoundCount: number;
}

function crossesPlayhead(clip: TimelineClip, timeSec: number, margin = 0): boolean {
  const { timelineOffset } = sanitizeClipTiming(clip);
  return timelineOffset + margin < timeSec && timeSec < clipEndTime(clip) - margin;
}

export function canSplitAllAtTime(tracks: TimelineTrack[], timeSec: number): boolean {
  if (!Number.isFinite(timeSec) || timeSec < 0) return false;
  return tracks.some(track => !isTrackLocked(track) && track.clips.some(clip =>
    !isCompoundClip(clip) && crossesPlayhead(clip, timeSec, MIN_SPLIT_SEGMENT)
    && splitSourceTime(clip, timeSec) !== undefined,
  ));
}

export function splitAllTracksAtPlayhead(
  tracks: TimelineTrack[],
  timeSec: number,
  newClipId?: (baseId: string, index: number) => string,
): SplitAllResult {
  const result = { tracks, splitCount: 0, skippedLockedTracks: 0, skippedCompoundCount: 0 };
  if (!Number.isFinite(timeSec) || timeSec < 0) return result;

  const usedIds = new Set(tracks.flatMap(track => track.clips.map(clip => clip.id)));
  const next = tracks.map(track => {
    if (isTrackLocked(track)) {
      if (track.clips.some(clip => crossesPlayhead(clip, timeSec))) result.skippedLockedTracks++;
      return track;
    }

    const clips = track.clips.flatMap(clip => {
      if (isCompoundClip(clip)) {
        if (crossesPlayhead(clip, timeSec)) result.skippedCompoundCount++;
        return [clip];
      }
      if (!crossesPlayhead(clip, timeSec, MIN_SPLIT_SEGMENT)) return [clip];

      const halves = splitTimelineClip(clip, timeSec, () => {
        const preferred = newClipId?.(clip.id, result.splitCount) || `${clip.id}_R`;
        let rightId = preferred;
        for (let suffix = 1; usedIds.has(rightId); suffix++) rightId = `${preferred}_${suffix}`;
        usedIds.add(rightId);
        return [clip.id, rightId];
      });
      if (!halves) return [clip];
      result.splitCount++;
      return halves;
    });
    return clips.length === track.clips.length ? track : { ...track, clips };
  });
  if (result.splitCount > 0) result.tracks = next;
  return result;
}
