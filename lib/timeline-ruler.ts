/**
 * Timeline layout geometry (pure, no React): how much of the timeline can be laid out at all,
 * where a time span sits inside that, and which ruler marks intersect the scroll viewport.
 *
 * x of a timeline time t inside the scroll content = TIMELINE_LEADING + t * pixelsPerSecond.
 */
import type { TimelineTrack } from "./editor-context";
import { clipEndTime, computeTimelineDuration, MAX_TIMELINE_SECONDS, sanitizeClipTiming } from "./timeline-seek";

/** Track header column in front of time 0, in layout units (dp / CSS px). */
export const TIMELINE_LEADING = 120;
/** The time area is never narrower than this (existing layout). */
export const TIMELINE_MIN_WIDTH = 300;
export const TIMELINE_ZOOM_BASE_WIDTH = 300;
export const TIMELINE_ZOOM_DEFAULT = 30;
export const TIMELINE_ZOOM_MIN = 3;
export const TIMELINE_ZOOM_MAX = 300;

/** Center the playhead within the scrollable content, including the track header. */
export function computeCenterPlayheadScrollX({
  currentTime, pixelsPerSecond, viewportWidth, contentWidth, leading = TIMELINE_LEADING,
}: {
  currentTime: number;
  pixelsPerSecond: number;
  viewportWidth: number;
  contentWidth: number;
  leading?: number;
}): number {
  const safe = (value: number) => Number.isFinite(value) && value > 0 ? value : 0;
  const playheadX = safe(leading) + safe(currentTime) * safe(pixelsPerSecond);
  const vw = safe(viewportWidth);
  const maxScrollX = Math.max(0, safe(contentWidth) - vw);
  return Math.max(0, Math.min(maxScrollX, playheadX - vw / 2));
}

/** Fit the project duration in the time area, within the timeline's zoom limits. */
export function fitSecondsPerScreen({
  duration,
  viewportWidth,
  leadingWidth,
  trailingPadding = 0,
  minSeconds = TIMELINE_ZOOM_MIN,
  maxSeconds = TIMELINE_ZOOM_MAX,
  baseWidth = TIMELINE_ZOOM_BASE_WIDTH,
}: {
  duration: number;
  viewportWidth: number;
  leadingWidth: number;
  trailingPadding?: number;
  minSeconds?: number;
  maxSeconds?: number;
  baseWidth?: number;
}): number {
  const min = Number.isFinite(minSeconds) && minSeconds > 0 ? minSeconds : TIMELINE_ZOOM_MIN;
  const max = Number.isFinite(maxSeconds) && maxSeconds >= min
    ? maxSeconds
    : Math.max(min, TIMELINE_ZOOM_MAX);
  const availableWidth = viewportWidth - leadingWidth - trailingPadding;
  const valid = Number.isFinite(duration) && duration > 0
    && Number.isFinite(availableWidth) && availableWidth > 0
    && Number.isFinite(baseWidth) && baseWidth > 0;
  const seconds = valid ? (duration / availableWidth) * baseWidth : TIMELINE_ZOOM_DEFAULT;
  return Math.min(max, Math.max(min, seconds));
}

export function computeSelectionTimeRange(
  tracks: readonly TimelineTrack[],
  selection: ReadonlyMap<string, ReadonlySet<string>>,
): { startTime: number; endTime: number } | null {
  let startTime = Infinity;
  let endTime = -Infinity;
  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      const start = sanitizeClipTiming(clip).timelineOffset;
      const end = clipEndTime(clip);
      if (end <= start) continue;
      startTime = Math.min(startTime, start);
      endTime = Math.max(endTime, end);
    }
  }
  return endTime > startTime ? { startTime, endTime } : null;
}

export function computeZoomToRange({
  startTime, endTime, viewportWidth, totalDuration, contentLimit,
  leading = TIMELINE_LEADING, paddingRatio = 0.2,
}: {
  startTime: number;
  endTime: number;
  viewportWidth: number;
  totalDuration: number;
  contentLimit: number;
  leading?: number;
  paddingRatio?: number;
}) {
  const secondsPerScreen = fitSecondsPerScreen({
    duration: (endTime - startTime) * (1 + paddingRatio),
    viewportWidth,
    leadingWidth: leading,
  });
  const pixelsPerSecond = TIMELINE_ZOOM_BASE_WIDTH / secondsPerScreen;
  const contentWidth = timelineExtent(totalDuration, pixelsPerSecond, contentLimit).width + leading;
  const scrollX = computeCenterPlayheadScrollX({
    currentTime: (startTime + endTime) / 2, pixelsPerSecond, viewportWidth, contentWidth, leading,
  });
  return { secondsPerScreen, scrollX };
}

/**
 * Native views position and draw in float32 device pixels (Yoga, Android RenderNode, Core
 * Animation), which stop resolving whole pixels past 2^24. Web engines cap layout widths at about
 * 1.7e7 CSS px (Firefox). Content past the resulting limit is left out, never rescaled.
 */
const MAX_DEVICE_PIXELS = 2 ** 24;
const MAX_LAYOUT_UNITS = 2 ** 23;
const MAX_PIXEL_RATIO = 8;

/** Widest scroll content, leading gutter included, that renders reliably at this pixel ratio. */
export function maxContentWidth(pixelRatio: number): number {
  const ratio = Number.isFinite(pixelRatio) ? Math.min(MAX_PIXEL_RATIO, Math.max(1, pixelRatio)) : 1;
  return Math.floor(Math.min(MAX_LAYOUT_UNITS, MAX_DEVICE_PIXELS / ratio));
}

export interface TimelineExtent {
  /** Laid-out width of the time area (after the leading gutter). */
  width: number;
  /** No time-area coordinate may exceed this (layout units). */
  maxWidth: number;
  /** Latest time drawn at its real position; also the project end when it fits. */
  maxTime: number;
  /** The project continues past maxTime, which is not laid out. */
  truncated: boolean;
}

export function timelineExtent(duration: number, pixelsPerSecond: number, contentLimit: number): TimelineExtent {
  const maxWidth = Math.max(TIMELINE_MIN_WIDTH, contentLimit - TIMELINE_LEADING);
  const d = Number.isFinite(duration) && duration > 0 ? duration : 0;
  if (!(Number.isFinite(pixelsPerSecond) && pixelsPerSecond > 0)) {
    return { width: TIMELINE_MIN_WIDTH, maxWidth, maxTime: 0, truncated: d > 0 };
  }
  const raw = d * pixelsPerSecond;
  return {
    width: Math.min(maxWidth, Math.max(TIMELINE_MIN_WIDTH, raw)),
    maxWidth,
    maxTime: Math.min(d, maxWidth / pixelsPerSecond),
    truncated: raw > maxWidth,
  };
}

export interface TimelineSpan {
  left: number;
  width: number;
  /** The real end lies past maxWidth (or is not a number); the drawn end is not that time. */
  endClipped: boolean;
}

/**
 * Time-area position of [start, start + duration), or null when its start cannot be drawn at its
 * real time. A span running past maxWidth is cut there and flagged.
 */
export function timelineSpan(start: number, duration: number, pixelsPerSecond: number, maxWidth: number): TimelineSpan | null {
  const left = start * pixelsPerSecond;
  // +1: an edge clamped to maxWidth / pps must survive the round trip back to x.
  if (!Number.isFinite(left) || Math.abs(left) > maxWidth + 1) return null;
  const width = duration * pixelsPerSecond;
  const room = maxWidth - left;
  // NaN and +Infinity fail this test too.
  if (!(width <= room)) return { left, width: room, endClipped: true };
  return { left, width, endClipped: false };
}

/**
 * How far (in source seconds, at this speed) an edge now at edgeTime may move later and still be
 * drawn at its real time. Infinity when that cannot be computed, so it never blocks a gesture.
 */
export function drawableTrimRoom(edgeTime: number, speed: number, maxTime: number): number {
  const room = (maxTime - edgeTime) * speed;
  return Number.isNaN(room) ? Infinity : Math.max(0, room);
}

interface ClipTiming {
  timelineOffset: number;
  trimStart: number;
  trimEnd: number;
  speed: number;
}

/**
 * Length the ruler scrolls over. Unlike computeTimelineDuration, a positive stored speed below the
 * playable range is not clamped (4 s at 0.0002x is 20,000 s), only capped at MAX_TIMELINE_SECONDS.
 * Never shorter than computeTimelineDuration, which is what clips are laid out with.
 */
export function rulerTimelineDuration(tracks: { clips: ClipTiming[] }[], fallback: number): number {
  let duration = computeTimelineDuration(tracks, fallback);
  for (const track of tracks) {
    for (const clip of track.clips) {
      if (!(Number.isFinite(clip.speed) && clip.speed > 0)) continue;
      const { timelineOffset, trimStart, trimEnd } = sanitizeClipTiming(clip);
      // An empty clip adds nothing; a subnormal speed divides to Infinity, which the cap absorbs.
      if (trimEnd > trimStart) {
        duration = Math.max(duration, Math.min(MAX_TIMELINE_SECONDS, timelineOffset + (trimEnd - trimStart) / clip.speed));
      }
    }
  }
  return duration;
}

/**
 * Whether a snapped gesture keeps the edge it edits at or before maxTime (a trim-right moves the
 * end; a move or trim-left moves the start). Undecidable (NaN) geometry is not blocked.
 */
export function snapStaysDrawable(
  mode: string,
  clip: ClipTiming,
  patch: Partial<Pick<ClipTiming, "timelineOffset" | "trimStart" | "trimEnd">>,
  maxTime: number,
): boolean {
  const offset = patch.timelineOffset ?? clip.timelineOffset;
  if (mode !== "trim-right") return !(offset > maxTime);
  const end = offset + ((patch.trimEnd ?? clip.trimEnd) - (patch.trimStart ?? clip.trimStart)) / clip.speed;
  return !(end > maxTime);
}

/**
 * Latest offset a moved clip may take and still start at a drawn x. Ordinary moves stay far below
 * it; only a move toward the platform layout limit is stopped there, so no clip is written to a
 * place the timeline cannot show.
 */
export function clampMoveOffset(offset: number, maxTime: number): number {
  return offset > maxTime ? maxTime : offset;
}

/** Viewport assumed before the scroll view reports its layout. */
export const DEFAULT_VIEWPORT_WIDTH = 1024;
/** Hard cap on mounted marks, whatever the inputs. */
export const RULER_MAX_MARKS = 1000;
const MIN_OVERSCAN = 60;

/** Extra width rendered on each side of the viewport, so fast scrolling does not show gaps. */
export function rulerOverscan(viewportWidth: number): number {
  return Math.max(MIN_OVERSCAN, Math.round(viewportWidth / 3));
}

export interface RulerQuery {
  scrollX: number;
  viewportWidth: number;
  /** Scroll content width including the leading gutter; stale scroll offsets are clamped to it. */
  contentWidth: number;
  pixelsPerSecond: number;
  /** Seconds between marks; marks sit on multiples of it from time 0. */
  interval: number;
  /** Last time that may get a mark. */
  maxTime: number;
}

/**
 * Times of the ruler marks inside the viewport widened by rulerOverscan on both sides.
 * Iterates integer mark indices; work and output are bounded by the window, never by duration.
 */
export function rulerMarkTimes(q: RulerQuery): number[] {
  const { pixelsPerSecond: pps, interval, maxTime } = q;
  const spacing = interval * pps;
  if (!(Number.isFinite(spacing) && spacing > 0 && interval > 0 && maxTime >= 0)) return [];

  const viewport = Number.isFinite(q.viewportWidth) && q.viewportWidth > 0 ? q.viewportWidth : DEFAULT_VIEWPORT_WIDTH;
  const maxScroll = Number.isFinite(q.contentWidth) ? Math.max(0, q.contentWidth - viewport) : 0;
  const scrollX = Number.isFinite(q.scrollX) ? Math.min(maxScroll, Math.max(0, q.scrollX)) : 0;
  const overscan = rulerOverscan(viewport);

  const first = Math.max(0, Math.ceil((scrollX - overscan - TIMELINE_LEADING) / spacing));
  const last = Math.min(
    Math.floor(maxTime / interval),
    Math.floor((scrollX + viewport + overscan - TIMELINE_LEADING) / spacing),
    first + RULER_MAX_MARKS - 1,
  );
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return [];

  const times: number[] = [];
  for (let i = first; i <= last; i++) times.push(i * interval);
  return times;
}
