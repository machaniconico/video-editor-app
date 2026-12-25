import type { TimelineWorkArea } from "./editor-context";
import { EDITOR_FPS } from "./editor-timing";
import { markerSnapTimes } from "./timeline-markers";

export const MIN_WORK_AREA_SPAN = 1 / EDITOR_FPS;
export const WORK_AREA_SHIFT_STEP_SEC = 1;

export type PlayRangeTarget = { startTime: number; source: "work-area" | "clip" };

export type MarkBetweenMarkersResult =
  | { workArea: TimelineWorkArea; reason?: never }
  | { workArea: undefined; reason: "no-markers" | "too-short" };

export type ShiftWorkAreaResult = {
  workArea: TimelineWorkArea | undefined;
  shifted: boolean;
  reason?: "no-work-area" | "boundary";
};

const clamp = (time: number, duration: number) => Math.max(0, Math.min(time, duration));

function snapFrameBoundary(time: number, max: number) {
  const snapped = Math.round(time * EDITOR_FPS) / EDITOR_FPS;
  return clamp(Math.abs(snapped - time) <= 1e-6 ? snapped : time, max);
}

function range(inPoint: number, outPoint: number, loop?: boolean): TimelineWorkArea {
  return loop === true ? { inPoint, outPoint, loop } : { inPoint, outPoint };
}

export function normalizeWorkArea(value: Partial<TimelineWorkArea> | null | undefined, duration: number) {
  if (!value || !Number.isFinite(duration) || duration <= 0) return undefined;
  const { inPoint, outPoint, loop } = value;
  if (inPoint === undefined || outPoint === undefined || !Number.isFinite(inPoint) || !Number.isFinite(outPoint)) return undefined;
  const span = Math.min(duration, MIN_WORK_AREA_SPAN);
  const start = clamp(inPoint, duration - span);
  const end = Math.min(duration, outPoint >= start + span - 1e-9 ? outPoint : start + span);
  return end > start ? range(start, end, loop) : undefined;
}

export function resolvePlayRangeTarget(
  workArea: Partial<TimelineWorkArea> | null | undefined,
  selectionRange: { startTime: number } | null | undefined,
  duration: number,
): PlayRangeTarget | null {
  const normalized = normalizeWorkArea(workArea, duration);
  if (normalized) return { startTime: normalized.inPoint, source: "work-area" };
  if (!selectionRange || !Number.isFinite(duration) || duration <= 0) return null;
  const startTime = Number.isFinite(selectionRange.startTime) ? selectionRange.startTime : 0;
  return { startTime: clamp(startTime, duration), source: "clip" };
}

export function computeRangeMidpoint(
  range: { startTime: number; endTime: number } | null | undefined,
  duration: number,
): number | null {
  if (!range || !Number.isFinite(duration) || duration <= 0 ||
    !Number.isFinite(range.startTime) || !Number.isFinite(range.endTime) ||
    range.endTime < range.startTime) return null;

  const start = clamp(range.startTime, duration);
  const end = clamp(range.endTime, duration);
  return clamp((start + end) / 2, duration);
}

export function shiftWorkArea(
  current: TimelineWorkArea | undefined,
  deltaSec: number,
  duration: number,
): ShiftWorkAreaResult {
  const area = normalizeWorkArea(current, duration);
  if (!area || !Number.isFinite(deltaSec) || deltaSec === 0) {
    return { workArea: current, shifted: false, reason: "no-work-area" };
  }

  const span = area.outPoint - area.inPoint;
  const maxIn = Math.max(0, duration - span);
  const rawIn = clamp(area.inPoint + deltaSec, maxIn);
  const nextIn = snapFrameBoundary(rawIn, maxIn);
  const nextOut = snapFrameBoundary(nextIn + span, duration);
  if (Math.abs(nextIn - area.inPoint) <= 1e-6) {
    return { workArea: area, shifted: false, reason: "boundary" };
  }
  return { workArea: range(nextIn, nextOut, area.loop), shifted: true };
}

function alignWorkAreaToPlayhead(
  current: TimelineWorkArea | undefined,
  playheadTime: number,
  duration: number,
  anchor: (area: TimelineWorkArea) => number,
): ShiftWorkAreaResult {
  const area = normalizeWorkArea(current, duration);
  if (!area || !Number.isFinite(playheadTime)) {
    return { workArea: current, shifted: false, reason: "no-work-area" };
  }
  const delta = playheadTime - anchor(area);
  if (Math.abs(delta) <= 1e-6) {
    return { workArea: area, shifted: false, reason: "boundary" };
  }
  return shiftWorkArea(area, delta, duration);
}

export function moveWorkAreaToPlayhead(
  current: TimelineWorkArea | undefined,
  playheadTime: number,
  duration: number,
): ShiftWorkAreaResult {
  return alignWorkAreaToPlayhead(current, playheadTime, duration, area => area.inPoint);
}

export function centerWorkAreaAtPlayhead(
  current: TimelineWorkArea | undefined,
  playheadTime: number,
  duration: number,
): ShiftWorkAreaResult {
  return alignWorkAreaToPlayhead(current, playheadTime, duration, area => (area.inPoint + area.outPoint) / 2);
}

export function moveWorkAreaEndToPlayhead(
  current: TimelineWorkArea | undefined,
  playheadTime: number,
  duration: number,
): ShiftWorkAreaResult {
  return alignWorkAreaToPlayhead(current, playheadTime, duration, area => area.outPoint);
}

export function setWorkAreaRange(
  current: TimelineWorkArea | undefined,
  startTime: number,
  endTime: number,
  duration: number,
): TimelineWorkArea | undefined {
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return undefined;
  const inPoint = clamp(startTime, duration);
  const outPoint = clamp(endTime, duration);
  // Reject undersized selections before normalization can extend them.
  if (outPoint <= inPoint || outPoint < inPoint + MIN_WORK_AREA_SPAN) return undefined;

  const loop = current?.loop ?? false;
  const area = normalizeWorkArea({ inPoint, outPoint, loop }, duration);
  return area && { ...area, loop };
}

export function setWorkAreaAll(current: TimelineWorkArea | undefined, duration: number): TimelineWorkArea | undefined {
  if (!Number.isFinite(duration) || duration <= 0) return undefined;
  return setWorkAreaRange(current, 0, duration, duration);
}

export function setWorkAreaBetweenMarkers(
  current: TimelineWorkArea | undefined,
  markers: unknown,
  playheadTime: number,
  duration: number,
): MarkBetweenMarkersResult {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(playheadTime)) {
    return { workArea: undefined, reason: "no-markers" };
  }
  const times = markerSnapTimes(markers, duration);
  if (!times.length) return { workArea: undefined, reason: "no-markers" };

  const epsilon = 1e-6;
  const time = clamp(playheadTime, duration);
  const nextIndex = times.findIndex(markerTime => markerTime > time + epsilon);
  const leftIndex = (nextIndex === -1 ? times.length : nextIndex) - 1;
  let startTime = times[leftIndex] ?? 0;
  let endTime = times[leftIndex + 1] ?? duration;

  if (leftIndex >= 0 && endTime === duration && Math.abs(time - startTime) <= epsilon &&
    endTime - startTime < MIN_WORK_AREA_SPAN) {
    endTime = startTime;
    startTime = times[leftIndex - 1] ?? 0;
  }

  const workArea = setWorkAreaRange(current, startTime, endTime, duration);
  return workArea ? { workArea } : { workArea: undefined, reason: "too-short" };
}

export function setWorkAreaIn(current: TimelineWorkArea | undefined, time: number, duration: number) {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration < MIN_WORK_AREA_SPAN) return undefined;
  const start = clamp(time, duration);
  if (start > duration - MIN_WORK_AREA_SPAN) return undefined;
  const end = current && start < current.outPoint - MIN_WORK_AREA_SPAN ? Math.min(current.outPoint, duration) : duration;
  return range(start, end, current?.loop);
}

export function setWorkAreaOut(current: TimelineWorkArea | undefined, time: number, duration: number) {
  if (!Number.isFinite(time) || !Number.isFinite(duration)) return undefined;
  const end = clamp(time, duration);
  if (end < MIN_WORK_AREA_SPAN) return undefined;
  const start = current && end > current.inPoint + MIN_WORK_AREA_SPAN ? Math.max(0, current.inPoint) : 0;
  return range(start, end, current?.loop);
}

export function toggleWorkAreaLoop(current: TimelineWorkArea | undefined, duration: number) {
  const area = normalizeWorkArea(current, duration);
  return area && range(area.inPoint, area.outPoint, !area.loop);
}

export function shouldLoopWorkArea(area: TimelineWorkArea | undefined, currentTime: number, epsilon = 0.05) {
  return area?.loop === true && Number.isFinite(currentTime) && currentTime >= area.outPoint - epsilon
    ? area.inPoint : null;
}

export function workAreaPlaybackStartTime(area: TimelineWorkArea | undefined, currentTime: number, epsilon = 0.05) {
  if (area?.loop === true && Number.isFinite(currentTime) && currentTime < area.inPoint - epsilon) return area.inPoint;
  return shouldLoopWorkArea(area, currentTime, epsilon);
}

export function workAreaSnapTimes(area: TimelineWorkArea | undefined, maxTime: number) {
  return area ? [area.inPoint, area.outPoint].filter(t => Number.isFinite(t) && t >= 0 && t <= maxTime) : [];
}

export function formatWorkAreaDuration(area: TimelineWorkArea) {
  const seconds = area.outPoint - area.inPoint;
  return seconds.toFixed(seconds < 0.1 ? 2 : 1) + "秒";
}

export function formatTimelineTime(seconds: number) {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatWorkAreaLabel(area: TimelineWorkArea) {
  return `IN ${formatTimelineTime(area.inPoint)} – OUT ${formatTimelineTime(area.outPoint)} (${formatWorkAreaDuration(area)})`;
}
