import type { TimelineTrack } from "./editor-context";
import type { TrackSelection } from "./multi-select";
import { clipEndTime, sanitizeClipTiming } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";

export type RippleDeleteResult = {
  tracks: TimelineTrack[];
  deletedCount: number;
  shiftedCount: number;
  skippedLockedCount: number;
};

const EPS = 1e-3;

export function rippleDeleteClips(tracks: TimelineTrack[], targets: TrackSelection): RippleDeleteResult {
  let deletedCount = 0;
  let shiftedCount = 0;
  let skippedLockedCount = 0;

  const next = tracks.map(track => {
    const ids = targets.get(track.id);
    if (!ids?.size) return track;
    const matched = track.clips.filter(clip => ids.has(clip.id));
    if (!matched.length) return track;
    if (isTrackLocked(track)) {
      skippedLockedCount += matched.length;
      return track;
    }
    deletedCount += matched.length;

    const intervals: Array<[number, number]> = [];
    const removed = matched.map(clip => ({
      start: sanitizeClipTiming(clip).timelineOffset, end: clipEndTime(clip),
    })).sort((a, b) => a.start - b.start);
    for (const { start, end } of removed) {
      if (end <= start) continue;
      const last = intervals[intervals.length - 1];
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else intervals.push([start, end]);
    }

    const survivors = track.clips.filter(clip => !ids.has(clip.id))
      .map(clip => ({
        clip, start: sanitizeClipTiming(clip).timelineOffset, end: clipEndTime(clip), nextStart: 0, nextEnd: 0,
      }))
      .sort((a, b) => a.start - b.start);
    let removedCursor = 0;
    let fullShift = 0;
    const clips = survivors.map((timing, index) => {
      const { clip, start } = timing;
      while (removedCursor < intervals.length && intervals[removedCursor][1] <= start) {
        const [from, to] = intervals[removedCursor++];
        fullShift += to - from;
      }
      const currentRemoval = intervals[removedCursor];
      const partialShift = currentRemoval ? Math.max(0, start - currentRemoval[0]) : 0;
      const shift = fullShift + partialShift;

      let offset = start;
      if (shift > 1e-6) {
        let floor = 0;
        for (let prevIndex = 0; prevIndex < index; prevIndex++) {
          const prev = survivors[prevIndex];
          const minimum = prev.end > start + EPS
            ? prev.nextStart + (start - prev.start)
            : prev.nextEnd;
          floor = Math.max(floor, minimum);
        }
        offset = Math.max(floor, Math.round((start - shift) * 1000) / 1000);
      }
      if (Math.abs(offset - start) > 1e-6) shiftedCount++;
      const survivor = offset === clip.timelineOffset ? clip : { ...clip, timelineOffset: offset };
      timing.nextStart = offset;
      timing.nextEnd = clipEndTime(survivor);
      return survivor;
    });
    return { ...track, clips };
  });
  return { tracks: deletedCount ? next : tracks, deletedCount, shiftedCount, skippedLockedCount };
}
