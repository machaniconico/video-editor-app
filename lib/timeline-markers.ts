import type { TimelineMarker } from "./editor-context";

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
