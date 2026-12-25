import { MARKER_COLORS, type TimelineMarker, type TimelineTrack, type TimelineWorkArea } from "./editor-context";
import { sanitizeClipTiming } from "./timeline-seek";
import { isEditableWorkArea } from "./work-area-edit";

/**
 * Display and editing rules for timeline markers (pure, so they are testable without rendering).
 *
 * Saved projects may hold malformed marker data, so nothing here trusts the stored type.
 * The stored array and its elements are never mutated, reordered or normalized.
 */

/** Width of the track header column; time 0 sits at this x inside the timeline scroll content. */
export const TIMELINE_ORIGIN_X = 120;
export const MARKER_FLAG_WIDTH = 96;
/** Flags that would overlap are stacked, up to this many rows; the rest are summarized. */
export const MARKER_MAX_ROWS = 3;

const FALLBACK_COLOR = "#FF3B30";
const FALLBACK_LABEL = "メモなし";
/** Hex, rgb()/hsl() and common color names; anything else would paint nothing. */
const COLOR_PATTERN =
  /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(?:rgb|hsl)a?\(\s*[\d.]+%?(?:\s*,\s*[\d.]+%?){2,3}\s*\)|black|white|red|green|blue|yellow|orange|purple|pink|gray|grey)$/i;

export type MarkerView = {
  /** The stored element itself; deletion targets it by reference, not by id. */
  source: TimelineMarker;
  /** Position of the element in the stored array. */
  index: number;
  time: number;
  color: string;
  label: string;
};

export function sameMarkerTargets(a: readonly TimelineMarker[], b: readonly TimelineMarker[]): boolean {
  return a.length === b.length && a.every((source, index) => source === b[index]);
}

export type PlacedMarker = MarkerView & { x: number };

export type RulerFlag = {
  row: number;
  /** Anchor of the first marker; a summary keeps it as its representative position. */
  x: number;
  /** The flag extends leftward because it would not fit before the end of the content. */
  flipped: boolean;
  /** Time-sorted. One marker is a normal flag; two or more are shown as a count summary. */
  markers: PlacedMarker[];
};

/** Time-sorted copy of the markers that can be shown: objects with a finite, non-negative time. */
export function projectMarkers(markers: unknown): MarkerView[] {
  if (!Array.isArray(markers)) return [];
  const views: MarkerView[] = [];
  markers.forEach((source, index) => {
    if (typeof source !== "object" || source === null) return;
    const { time, color, label } = source as Record<string, unknown>;
    if (typeof time !== "number" || !Number.isFinite(time) || time < 0) return;
    views.push({
      source: source as TimelineMarker,
      index,
      time,
      color: typeof color === "string" && COLOR_PATTERN.test(color) ? color : FALLBACK_COLOR,
      label: typeof label === "string" && label ? label : FALLBACK_LABEL,
    });
  });
  return views.sort((a, b) => a.time - b.time || a.index - b.index);
}

/**
 * Flags for the markers within the media, placed on the timeline's horizontal axis.
 * Flags in the same row never overlap. A marker that fits no row joins the last row's latest
 * flag, which keeps its position and span.
 */
export function layoutRulerMarkers(
  markers: unknown,
  duration: number,
  pixelsPerSecond: number,
  contentWidth: number,
): RulerFlag[] {
  const flags: RulerFlag[] = [];
  // Latest flag of each row. Markers arrive in time order, so a new flag fits a row
  // only to the right of that flag's right edge.
  const rows: { flag: RulerFlag; right: number }[] = [];
  for (const view of projectMarkers(markers)) {
    if (!(view.time <= duration)) continue;
    const x = TIMELINE_ORIGIN_X + view.time * pixelsPerSecond;
    const flipped = x + MARKER_FLAG_WIDTH > contentWidth;
    const left = flipped ? x - MARKER_FLAG_WIDTH : x;
    let row = rows.findIndex((r) => r.right <= left);
    if (row === -1) row = rows.length;
    if (row === MARKER_MAX_ROWS) {
      rows[MARKER_MAX_ROWS - 1].flag.markers.push({ ...view, x });
      continue;
    }
    const flag = { row, x, flipped, markers: [{ ...view, x }] };
    flags.push(flag);
    rows[row] = { flag, right: left + MARKER_FLAG_WIDTH };
  }
  return flags;
}

/** Visible and accessibility text of a flag; a summary names every marker it stands for. */
export function describeFlag({ markers }: RulerFlag): { title: string; time: string; accessibilityLabel: string } {
  const from = markers[0].time.toFixed(1);
  const to = markers[markers.length - 1].time.toFixed(1);
  const pairs = markers.map((m) => `「${m.label}」${m.time.toFixed(1)}秒`).join("、");
  const grouped = markers.length > 1;
  return {
    title: grouped ? `${markers.length}件` : markers[0].label,
    time: from === to ? `${from}s` : `${from}–${to}s`,
    accessibilityLabel: grouped ? `マーカー${markers.length}件: ${pairs}` : `マーカー${pairs}`,
  };
}

/** One marker per distinct pixel position in a summary spanning several positions, else none. */
export function summaryTicks({ markers }: RulerFlag): PlacedMarker[] {
  const distinct = markers.filter((m, i) => i === 0 || Math.round(m.x) !== Math.round(markers[i - 1].x));
  return distinct.length > 1 ? distinct : [];
}

/** Append a marker; unusable (non-array) stored data is replaced only by this explicit edit. */
export function appendMarker(current: unknown, marker: TimelineMarker): TimelineMarker[] {
  return Array.isArray(current) ? [...current, marker] : [marker];
}

export type AddMarkersAtSelectedClipsResult = {
  markers: TimelineMarker[];
  addedCount: number;
  skippedExistingCount: number;
};

type AddMarkerOptions = { color?: string; epsilon?: number; makeId?: (index: number) => string };

export function addMarkersAtSelectedClips(
  current: unknown,
  tracks: readonly TimelineTrack[],
  selection: ReadonlyMap<string, ReadonlySet<string>> | null | undefined,
  options?: AddMarkerOptions,
): AddMarkersAtSelectedClipsResult {
  if (!selection?.size) return addMarkersAtPoints(current, [], options);

  const starts: { time: number; name: string }[] = [];
  for (const track of tracks) {
    const selectedIds = selection.get(track.id);
    if (!selectedIds?.size) continue;
    for (const clip of track.clips) {
      if (!selectedIds.has(clip.id)) continue;
      const { timelineOffset: time } = sanitizeClipTiming(clip);
      if (Number.isFinite(time) && time >= 0) starts.push({ time, name: clip.name });
    }
  }
  // Stable sort preserves track and clip order for ties.
  starts.sort((a, b) => a.time - b.time);
  return addMarkersAtPoints(current, starts, options);
}

export function addMarkersAtWorkArea(
  current: unknown,
  workArea: TimelineWorkArea | null | undefined,
  options?: AddMarkerOptions,
): AddMarkersAtSelectedClipsResult {
  if (!isEditableWorkArea(workArea) || workArea.inPoint < 0) return addMarkersAtPoints(current, [], options);
  return addMarkersAtPoints(current, [
    { time: workArea.inPoint, name: "イン点" },
    { time: workArea.outPoint, name: "アウト点" },
  ], options);
}

function addMarkersAtPoints(
  current: unknown,
  sortedPoints: readonly { time: number; name: string }[],
  options?: AddMarkerOptions,
): AddMarkersAtSelectedClipsResult {
  const original: TimelineMarker[] = Array.isArray(current) ? current : [];
  if (sortedPoints.length === 0) return { markers: original, addedCount: 0, skippedExistingCount: 0 };

  const { epsilon, color: requestedColor } = options ?? {};
  const margin = typeof epsilon === "number" && Number.isFinite(epsilon) && epsilon >= 0 ? epsilon : 0.05;
  const color = typeof requestedColor === "string" && COLOR_PATTERN.test(requestedColor) ? requestedColor : FALLBACK_COLOR;
  const existing = projectMarkers(original);
  const added: TimelineMarker[] = [];
  let existingIndex = 0;
  let skippedExistingCount = 0;
  for (const { time, name } of sortedPoints) {
    // Earlier stored markers already outside the margin cannot match later points.
    while (existingIndex < existing.length && time - existing[existingIndex].time > margin) {
      existingIndex++;
    }
    const nextExisting = existing[existingIndex];
    const lastAdded = added[added.length - 1];
    if ((nextExisting && Math.abs(nextExisting.time - time) <= margin) ||
        (lastAdded && Math.abs(lastAdded.time - time) <= margin)) {
      skippedExistingCount++;
      continue;
    }

    const index = added.length;
    const label = typeof name === "string" ? name.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim() : "";
    added.push({
      id: options?.makeId?.(index) ?? `mk_${Date.now()}_${index}`,
      time,
      color,
      label: label || `マーカー ${existing.length + index + 1}`,
    });
  }
  return { markers: added.length ? [...original, ...added] : original, addedCount: added.length, skippedExistingCount };
}

/**
 * Remove exactly one occurrence of `source` from the current array, preferring `index`.
 * If the element is no longer there (stale row), `current` is returned unchanged.
 */
export function removeMarker(current: TimelineMarker[], source: TimelineMarker, index: number): TimelineMarker[] {
  if (!Array.isArray(current)) return current;
  const at = current[index] === source ? index : current.indexOf(source);
  if (at === -1) return current;
  return [...current.slice(0, at), ...current.slice(at + 1)];
}

export function removeMarkersByTargets(
  current: TimelineMarker[],
  targets: readonly TimelineMarker[],
): { markers: TimelineMarker[]; removedCount: number } {
  if (!Array.isArray(current) || targets.length === 0) return { markers: current, removedCount: 0 };
  const targetSet = new Set(targets);
  let removedCount = 0;
  const markers = current.filter((marker) => {
    if (!targetSet.has(marker)) return true;
    removedCount++;
    return false;
  });
  return { markers: removedCount === 0 ? current : markers, removedCount };
}

export type DeleteMarkersInWorkAreaResult = {
  markers: TimelineMarker[];
  removedCount: number;
  reason?: "no-work-area" | "no-markers";
};

export function deleteMarkersInWorkArea(
  markers: TimelineMarker[],
  workArea: { inPoint: number; outPoint: number } | null | undefined,
): DeleteMarkersInWorkAreaResult {
  return deleteMarkersRelativeToWorkArea(markers, workArea, "inside");
}

export function deleteMarkersOutsideWorkArea(
  markers: TimelineMarker[],
  workArea: { inPoint: number; outPoint: number } | null | undefined,
): DeleteMarkersInWorkAreaResult {
  return deleteMarkersRelativeToWorkArea(markers, workArea, "outside");
}

function deleteMarkersRelativeToWorkArea(
  markers: TimelineMarker[],
  workArea: { inPoint: number; outPoint: number } | null | undefined,
  region: "inside" | "outside",
): DeleteMarkersInWorkAreaResult {
  if (!workArea || !Number.isFinite(workArea.inPoint) || !Number.isFinite(workArea.outPoint) ||
      workArea.inPoint < 0 || workArea.outPoint <= workArea.inPoint) {
    return { markers, removedCount: 0, reason: "no-work-area" };
  }
  if (!Array.isArray(markers) || markers.length === 0) {
    return { markers, removedCount: 0, reason: "no-markers" };
  }
  const projected = projectMarkers(markers);
  const insideTargets = filterMarkersInRange(projected, workArea.inPoint, workArea.outPoint).map(view => view.source);
  let targets = insideTargets;
  if (region === "outside") {
    const insideSources = new Set(insideTargets);
    targets = projected.filter(view => !insideSources.has(view.source)).map(view => view.source);
  }
  const result = removeMarkersByTargets(markers, targets);
  if (result.removedCount === 0) return { markers, removedCount: 0, reason: "no-markers" };
  return result;
}

export function clearAllMarkers(current: unknown): { markers: TimelineMarker[]; removedCount: number } {
  if (!Array.isArray(current)) return { markers: [], removedCount: 0 };
  const removedCount = projectMarkers(current).length;
  return { markers: removedCount === 0 ? current : [], removedCount };
}

export function findMarkerAtPlayhead(markers: unknown, currentTime: number, epsilon = 0.05): MarkerView | null {
  if (!Number.isFinite(currentTime) || currentTime < 0) return null;

  const margin = Number.isFinite(epsilon) ? Math.max(0, epsilon) : 0.05;
  let closest: MarkerView | null = null;
  let closestDistance = margin;
  for (const view of projectMarkers(markers)) {
    const distance = Math.abs(view.time - currentTime);
    if (distance > closestDistance) continue;
    if (distance === closestDistance && closest && view.index <= closest.index) continue;
    closest = view;
    closestDistance = distance;
  }
  return closest;
}

export type NudgeMarkerResult = {
  markers: TimelineMarker[];
  nudged: boolean;
  nextTime?: number;
  label?: string;
  reason?: "not-found" | "boundary";
};

export function nudgeMarkerAtPlayhead(
  markers: TimelineMarker[],
  currentTime: number,
  deltaSec: number,
  maxTime = Infinity,
  epsilon = 0.05,
): NudgeMarkerResult {
  if (!Array.isArray(markers) || !Number.isFinite(deltaSec) || deltaSec === 0) {
    return { markers, nudged: false, reason: "not-found" };
  }
  const target = findMarkerAtPlayhead(markers, currentTime, epsilon);
  if (!target) return { markers, nudged: false, reason: "not-found" };

  const upperBound = Number.isFinite(maxTime) && maxTime >= 0 ? maxTime : Infinity;
  const upper = deltaSec > 0 ? Math.max(target.time, upperBound) : upperBound;
  const rawNext = Math.max(0, Math.min(upper, target.time + deltaSec));
  const nextTime = Math.min(upper, Math.round(rawNext * 1e6) / 1e6);
  if (Math.abs(nextTime - target.time) <= 1e-6) {
    return { markers, nudged: false, label: target.label, reason: "boundary" };
  }

  const at = markers[target.index] === target.source ? target.index : markers.indexOf(target.source);
  if (at === -1) return { markers, nudged: false, reason: "not-found" };
  const next = markers.slice();
  next[at] = { ...target.source, time: nextTime };
  return { markers: next, nudged: true, nextTime, label: target.label };
}

export function findAdjacentMarker(
  markers: unknown,
  currentTime: number,
  direction: "prev" | "next",
  epsilon = 0.05,
): MarkerView | null {
  const time = Number.isFinite(currentTime) ? currentTime : 0;
  const margin = Number.isFinite(epsilon) ? Math.max(0, epsilon) : 0.05;
  const views = projectMarkers(markers);
  if (direction === "next") return views.find((view) => view.time > time + margin) ?? null;
  for (let i = views.length - 1; i >= 0; i--) {
    if (views[i].time < time - margin) return views[i];
  }
  return null;
}

export function updateMarker(
  current: TimelineMarker[],
  source: TimelineMarker,
  index: number,
  patch: { label?: string; color?: string },
): TimelineMarker[] {
  if (!Array.isArray(current)) return current;
  const at = current[index] === source ? index : current.indexOf(source);
  if (at === -1) return current;
  const label = typeof patch.label === "string" ? patch.label : source.label;
  const color = typeof patch.color === "string" && COLOR_PATTERN.test(patch.color) ? patch.color : source.color;
  if (label === source.label && color === source.color) return current;
  const next = current.slice();
  next[at] = { ...source, label, color };
  return next;
}

export type CycleMarkerColorResult = {
  markers: TimelineMarker[];
  changed: boolean;
  color?: string;
  label?: string;
  reason?: "not-found" | "empty-palette";
};

export function cycleMarkerColorAtPlayhead(
  markers: TimelineMarker[],
  currentTime: number,
  palette: readonly string[] = MARKER_COLORS,
  epsilon = 0.05,
): CycleMarkerColorResult {
  const validPalette = palette.filter(color => typeof color === "string" && COLOR_PATTERN.test(color));
  if (validPalette.length === 0) return { markers, changed: false, reason: "empty-palette" };
  if (!Array.isArray(markers)) return { markers, changed: false, reason: "not-found" };

  const target = findMarkerAtPlayhead(markers, currentTime, epsilon);
  if (!target) return { markers, changed: false, reason: "not-found" };

  const storedColor = target.source.color;
  const currentColor = typeof storedColor === "string" ? storedColor.toLowerCase() : undefined;
  const index = validPalette.findIndex(color => currentColor === color.toLowerCase());
  const nextColor = validPalette[(index + 1) % validPalette.length];
  const updated = updateMarker(markers, target.source, target.index, { color: nextColor });
  return { markers: updated, changed: updated !== markers, color: nextColor, label: target.label };
}

export function filterMarkersByColor(views: MarkerView[], color: string | null): MarkerView[] {
  return color === null ? views : views.filter((view) => view.color === color);
}

export function filterMarkersInRange(views: readonly MarkerView[], startTime: number, endTime: number): MarkerView[] {
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) return [];
  const epsilon = 1e-6;
  return views.filter(({ time }) => time >= startTime - epsilon && time <= endTime + epsilon);
}

export function markerSnapTimes(markers: unknown, maxTime = Infinity): number[] {
  const times = new Set<number>();
  for (const { time } of projectMarkers(markers)) {
    if (time > maxTime) break;
    times.add(time);
  }
  return [...times];
}

function chapterTime(seconds: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const prefix = hours ? `${hours}:${pad(minutes)}` : seconds === 0 ? "0" : pad(minutes);
  return `${prefix}:${pad(seconds % 60)}`;
}

function chapterLabel(label: string): string {
  return label.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

export function formatYouTubeChapters(
  markers: unknown,
  { includeStartChapter = true, defaultStartLabel = "イントロ" }: {
    includeStartChapter?: boolean;
    defaultStartLabel?: string;
  } = {},
): { text: string; count: number; warnings: string[] } {
  const views = projectMarkers(markers);
  const lines: string[] = [];
  const warnings: string[] = [];
  if (views.length && views[0].time >= 1) {
    if (includeStartChapter) lines.push(`0:00 ${chapterLabel(defaultStartLabel) || "イントロ"}`);
    else warnings.push("最初のチャプターが 0:00 から始まっていません。");
  }
  let previous = -1;
  for (const view of views) {
    const second = Math.floor(view.time);
    const stamp = chapterTime(second);
    if (second === previous) {
      warnings.push(`${stamp} のマーカーが重複したため、最初のメモだけを使用しました。`);
      continue;
    }
    lines.push(`${stamp} ${chapterLabel(view.label) || FALLBACK_LABEL}`);
    previous = second;
  }
  return { text: lines.join("\n"), count: lines.length, warnings };
}
