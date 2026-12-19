import type { TimelineMarker, TimelineTrack, TimelineWorkArea } from "./editor-context";
import { markerSnapTimes } from "./timeline-markers";
import { clipEndTime, computeTimelineDuration, safeTimelineDuration, sanitizeClipTiming } from "./timeline-seek";
import { workAreaSnapTimes } from "./work-area";

export function collectEditPoints({ tracks, markers, workArea, duration, epsilon = 0.001 }: {
  tracks: TimelineTrack[];
  markers?: TimelineMarker[];
  workArea?: TimelineWorkArea;
  duration: number;
  epsilon?: number;
}): number[] {
  const maxTime = safeTimelineDuration(duration) || computeTimelineDuration(tracks, 0);
  if (maxTime === 0) return [0];

  const times = [0, maxTime];
  for (const track of tracks) {
    for (const clip of track.clips) {
      times.push(sanitizeClipTiming(clip).timelineOffset, clipEndTime(clip));
    }
  }
  for (const time of markerSnapTimes(markers)) times.push(time);
  for (const time of workAreaSnapTimes(workArea, Infinity)) times.push(time);

  const sorted = times.map(time => Math.min(maxTime, time)).sort((a, b) => a - b);
  const mergeDistance = Number.isFinite(epsilon) ? Math.max(0, epsilon) : 0.001;
  const points = [0];
  for (const time of sorted) {
    const last = points.length - 1;
    if (time > points[last] + mergeDistance) points.push(time);
    // Keep the exact timeline end when it merges with an interior point.
    else if (time === maxTime && last > 0) points[last] = maxTime;
  }
  return points;
}

export function findAdjacentEditPoint(
  points: readonly number[], currentTime: number, direction: -1 | 1, epsilon = 0.01,
): number | null {
  if (!Number.isFinite(currentTime)) return null;

  const limit = currentTime + direction * epsilon;
  let adjacent: number | null = null;
  for (const point of points) {
    if (direction === -1 ? point < limit : point > limit) {
      if (adjacent === null || (direction === -1 ? point > adjacent : point < adjacent)) adjacent = point;
    }
  }
  return adjacent;
}
