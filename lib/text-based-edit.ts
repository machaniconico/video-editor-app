/**
 * Text-based editing: deleting transcript (caption) lines ripple-cuts their time ranges out of the
 * whole timeline. Pure TypeScript; the clip slicing and time remapping are shared with silence cut.
 */
import { remapTimelineItemsByGaps, rippleTrackByGaps, type TimeRange } from "./audio-analysis";
import { isCaptionOverlay } from "./auto-captions";
import type { BeatMarker, StickerOverlay, TextOverlay, TimelineMarker, TimelineTrack } from "./editor-context";

/**
 * One frame at 30 fps. The user picked exact ranges, so only unplayable slivers are discarded
 * (silence cut's 0.5 s minimum would silently delete speech between two selected lines).
 */
const DEFAULT_MIN_CLIP_DURATION = 1 / 30;
const ADJACENT_EPSILON = 1e-6;

export interface TextBasedCutState {
  tracks: TimelineTrack[];
  textOverlays: TextOverlay[];
  stickers: StickerOverlay[];
  markers: TimelineMarker[];
  beatMarkers: BeatMarker[];
}

export interface TextBasedCutResult extends TextBasedCutState {
  /** Number of merged timeline ranges removed; 0 when nothing was cut. */
  removedCount: number;
  removedTimelineRanges: TimeRange[];
}

export interface TextBasedCutOptions {
  /** Shortest clip piece to keep, in seconds, on both the source and timeline clocks. */
  minClipDuration?: number;
  /** Called for each additional segment of a split clip, with its zero-based index. */
  idFactory?: (clipId: string, index: number) => string;
}

export interface TextBasedCutSummary {
  selectedCount: number;
  rangeCount: number;
  totalRemovedSec: number;
  ranges: TimeRange[];
}

const hasValidTiming = ({ startTime, endTime }: TextOverlay) =>
  Number.isFinite(startTime) && Number.isFinite(endTime) && startTime >= 0 && endTime > startTime;

/** A caption a text-based cut can act on; lines with broken timing are never counted, cut or removed. */
export function isCuttableCaption(overlay: TextOverlay): boolean {
  return isCaptionOverlay(overlay) && hasValidTiming(overlay);
}

/** The only captions a cut counts, cuts and removes; a selected line with broken timing is left alone. */
function validSelectedCaptions(overlays: readonly TextOverlay[], selectedIds: readonly string[]): TextOverlay[] {
  const selected = new Set(selectedIds);
  return overlays.filter((overlay) => selected.has(overlay.id) && isCuttableCaption(overlay));
}

/** Disjoint, ascending timeline ranges covered by the selected captions; touching ranges are merged. */
export function computeCaptionCutRanges(
  overlays: readonly TextOverlay[],
  selectedIds: readonly string[],
): TimeRange[] {
  const ranges = validSelectedCaptions(overlays, selectedIds)
    .map(({ startTime, endTime }) => ({ start: startTime, end: endTime }))
    .sort((a, b) => a.start - b.start);
  const merged: TimeRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end + ADJACENT_EPSILON) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  return merged;
}

export function summarizeTextBasedCut(
  overlays: readonly TextOverlay[],
  selectedIds: readonly string[],
): TextBasedCutSummary {
  const ranges = computeCaptionCutRanges(overlays, selectedIds);
  return {
    selectedCount: validSelectedCaptions(overlays, selectedIds).length,
    rangeCount: ranges.length,
    totalRemovedSec: ranges.reduce((total, { start, end }) => total + (end - start), 0),
    ranges,
  };
}

/** Selected cuttable captions the search hides; invalid-timing lines on screen never offset it. */
export function hiddenSelectedCount(
  overlays: readonly TextOverlay[],
  visible: readonly TextOverlay[],
  selectedIds: readonly string[],
): number {
  const selected = new Set(selectedIds);
  const shown = visible.filter((overlay) => selected.has(overlay.id) && isCuttableCaption(overlay)).length;
  return summarizeTextBasedCut(overlays, selectedIds).selectedCount - shown;
}

/**
 * Project fields to commit in the same history entry as the cut. The saved legacy `textOverlay`
 * is rendered once no overlays are left, so it is cleared whenever the cut leaves none (even if the
 * removed line was edited away from the saved text) or when it copies a removed line.
 */
export function savedTextPatchForCut(
  savedText: string | undefined,
  before: readonly TextOverlay[],
  after: readonly TextOverlay[],
): { textOverlay?: null } {
  if (!savedText) return {};
  if (after.length === 0) return { textOverlay: null };
  const kept = new Set(after.map(({ id }) => id));
  return before.some((overlay) => !kept.has(overlay.id) && overlay.text === savedText) ? { textOverlay: null } : {};
}

/** NFKC folds full-width letters and half-width kana, so either spelling finds the line. */
const searchKey = (text: string) => text.normalize("NFKC").toLowerCase();

/** Caption overlays in timeline order whose text contains `query`; a blank query keeps them all. */
export function filterCaptionsByQuery(overlays: readonly TextOverlay[], query: string): TextOverlay[] {
  const needle = searchKey(query).trim();
  return overlays
    .filter((overlay) => isCaptionOverlay(overlay) && (!needle || searchKey(overlay.text).includes(needle)))
    .sort((a, b) => a.startTime - b.startTime);
}

/**
 * Cuts the selected captions' time out of every track and moves everything else up to match.
 * Speed-ramped, reversed and freeze-frame clips cannot be split, so they are only moved.
 */
export function applyTextBasedCut(
  state: TextBasedCutState,
  selectedIds: readonly string[],
  options: TextBasedCutOptions = {},
): TextBasedCutResult {
  const gaps = computeCaptionCutRanges(state.textOverlays, selectedIds);
  if (gaps.length === 0) {
    return {
      tracks: state.tracks, textOverlays: state.textOverlays, stickers: state.stickers,
      markers: state.markers, beatMarkers: state.beatMarkers, removedCount: 0, removedTimelineRanges: [],
    };
  }

  const usedIds = new Set(state.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
  const rippleOptions = {
    minClipDuration: options.minClipDuration ?? DEFAULT_MIN_CLIP_DURATION,
    idFactory: options.idFactory ?? ((clipId: string, index: number) => `${clipId}-textcut-${index}`),
  };
  const tracks = state.tracks.map((track) => rippleTrackByGaps(track, gaps, rippleOptions, usedIds));
  const removed = new Set(validSelectedCaptions(state.textOverlays, selectedIds));
  const remapped = remapTimelineItemsByGaps(state, gaps);
  // Remapping would clamp or drop a caption with broken timing, so those are carried over as they are.
  const textOverlays = state.textOverlays.flatMap((overlay) => {
    if (removed.has(overlay)) return [];
    if (isCaptionOverlay(overlay) && !hasValidTiming(overlay)) return [overlay];
    return remapTimelineItemsByGaps({ textOverlays: [overlay], stickers: [], markers: [], beatMarkers: [] }, gaps).textOverlays;
  });
  const sameOverlays = textOverlays.length === state.textOverlays.length &&
    textOverlays.every((overlay, index) => overlay === state.textOverlays[index]);

  return {
    ...remapped,
    textOverlays: sameOverlays ? state.textOverlays : textOverlays,
    tracks: tracks.every((track, index) => track === state.tracks[index]) ? state.tracks : tracks,
    removedCount: gaps.length,
    removedTimelineRanges: gaps,
  };
}
