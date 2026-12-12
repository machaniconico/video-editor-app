import type { AudioWaveform } from "./audio-waveform";
import type { BeatMarker, StickerOverlay, TextOverlay, TimelineClip, TimelineMarker, TimelineTrack } from "./editor-context";
import { sliceKeyframesForSubclip } from "./keyframe-split";
import { sanitizeClipTiming } from "./timeline-seek";

export type TimeRange = { start: number; end: number };

export interface SilenceDetectOptions {
  threshold?: number;
  minSilenceDuration?: number;
  padding?: number;
  range?: TimeRange;
}

export interface SilenceCutOptions {
  /** Minimum length in seconds, enforced on both the source and timeline clocks. */
  minClipDuration?: number;
  /** Called for each additional segment, with its zero-based index. */
  idFactory?: (clipId: string, index: number) => string;
}

export interface SilenceCutResult {
  tracks: TimelineTrack[];
  removedCount: number;
}

interface SilenceCutState {
  tracks: TimelineTrack[];
  textOverlays: TextOverlay[];
  stickers: StickerOverlay[];
  markers: TimelineMarker[];
  beatMarkers: BeatMarker[];
}

interface SyncedSilenceCutResult extends SilenceCutState {
  removedCount: number;
  /** Additional clip IDs created across all affected tracks. */
  createdClipCount: number;
  removedTimelineRanges: TimeRange[];
}

type TargetSilenceCut = SilenceCutResult & Pick<SyncedSilenceCutResult, "createdClipCount" | "removedTimelineRanges">;

export interface BeatDetectOptions {
  sensitivity?: number;
  /** Minimum spacing on the source clock, before playback speed is applied. */
  minGap?: number;
  maxMarkers?: number;
  range?: TimeRange;
  timelineOffset?: number;
  speed?: number;
}

const DEFAULT_MIN_CLIP_DURATION = 0.5;

function unitInterval(value: number | undefined, fallback: number): number {
  return value === undefined || Number.isNaN(value) ? fallback : Math.min(1, Math.max(0, value));
}

function nonnegative(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function isRange(range: TimeRange): boolean {
  return Number.isFinite(range?.start) && Number.isFinite(range?.end) && range.end > range.start;
}

function waveformRange(waveform: AudioWaveform, range?: TimeRange): TimeRange | undefined {
  if (!waveform || !Number.isFinite(waveform.duration) || waveform.duration <= 0 ||
      !Array.isArray(waveform.peaks) || waveform.peaks.length === 0) return undefined;
  for (const peak of waveform.peaks) {
    if (!Number.isFinite(peak) || peak < 0 || peak > 1) return undefined;
  }

  const requested = range ?? { start: 0, end: waveform.duration };
  if (!isRange(requested)) return undefined;
  const clipped = { start: Math.max(0, requested.start), end: Math.min(waveform.duration, requested.end) };
  return isRange(clipped) ? clipped : undefined;
}

function meetsDuration(start: number, end: number, duration: number): boolean {
  const roundoff = Math.min(1e-9, 4 * Number.EPSILON * Math.max(Math.abs(start), Math.abs(end), duration));
  return end - start >= duration - roundoff;
}

export function detectSilenceIntervals(waveform: AudioWaveform, options: SilenceDetectOptions = {}): TimeRange[] {
  const range = waveformRange(waveform, options.range);
  if (!range) return [];
  const threshold = unitInterval(options.threshold, 0.06);
  const minimum = nonnegative(options.minSilenceDuration, 0.4);
  const padding = nonnegative(options.padding, 0.05);
  const { peaks, duration } = waveform;
  const bucketTime = (index: number) => (index / peaks.length) * duration;
  const ranges: TimeRange[] = [];
  let firstQuiet = -1;

  for (let index = 0; index <= peaks.length; index++) {
    if (index < peaks.length && peaks[index] <= threshold) {
      if (firstQuiet === -1) firstQuiet = index;
    } else if (firstQuiet !== -1) {
      const start = Math.max(range.start, bucketTime(firstQuiet));
      const end = Math.min(range.end, bucketTime(index));
      const paddedStart = start === range.start ? start : start + padding;
      const paddedEnd = end === range.end ? end : end - padding;
      if (paddedEnd > paddedStart && meetsDuration(start, end, minimum)) {
        ranges.push({ start: paddedStart, end: paddedEnd });
      }
      firstQuiet = -1;
    }
  }
  return ranges;
}

export function computeKeepRangesFromSilence(
  trimStart: number,
  trimEnd: number,
  silenceRanges: readonly TimeRange[],
  minClipDuration = DEFAULT_MIN_CLIP_DURATION,
): TimeRange[] {
  if (trimStart < 0 || !isRange({ start: trimStart, end: trimEnd })) return [];
  const minimum = nonnegative(minClipDuration, DEFAULT_MIN_CLIP_DURATION);
  const silence = silenceRanges
    .filter(isRange)
    .map(({ start, end }) => ({ start: Math.max(trimStart, start), end: Math.min(trimEnd, end) }))
    .filter(isRange)
    .sort((a, b) => a.start - b.start);

  const keep = subtractRanges(trimStart, trimEnd, silence);
  if (keep.length === 0) return [];

  const longest = keep.reduce((best, range) => range.end - range.start > best.end - best.start ? range : best);
  if (!meetsDuration(longest.start, longest.end, minimum)) {
    // Extend the longest island just enough to reach the minimum within the trim.
    const start = Math.max(trimStart, Math.min(longest.start, trimEnd - minimum));
    return [{ start, end: Math.min(trimEnd, start + minimum) }];
  }

  // Save short islands across the smaller neighboring gap when the gap is short enough.
  const merged: TimeRange[] = [];
  for (const [index, range] of keep.entries()) {
    let current = range;
    const pending = merged[merged.length - 1];
    if (pending && !meetsDuration(pending.start, pending.end, minimum) && current.start - pending.end <= minimum) {
      current = { start: pending.start, end: current.end };
      merged.pop();
    }
    if (!meetsDuration(current.start, current.end, minimum) && merged.length) {
      const left = merged[merged.length - 1];
      const right = keep[index + 1];
      const leftGap = current.start - left.end;
      if (leftGap <= minimum && (!right || leftGap <= right.start - current.end)) {
        current = { start: left.start, end: current.end };
        merged.pop();
      }
    }
    merged.push(current);
  }
  return merged.filter(({ start, end }) => meetsDuration(start, end, minimum));
}

/** Return the parts of [start, end] outside the sorted gaps. */
function subtractRanges(start: number, end: number, gaps: readonly TimeRange[]): TimeRange[] {
  const keep: TimeRange[] = [];
  let cursor = start;
  for (const gap of gaps) {
    if (gap.start >= end) break;
    if (gap.end <= cursor) continue;
    if (gap.start > cursor) keep.push({ start: cursor, end: gap.start });
    cursor = gap.end;
  }
  if (cursor < end) keep.push({ start: cursor, end });
  return keep;
}

function endOnTimeline(clip: TimelineClip): number {
  const timing = sanitizeClipTiming(clip);
  return timing.timelineOffset + (timing.trimEnd - timing.trimStart) / timing.speed;
}

function hasSpecialTiming(clip: TimelineClip): boolean {
  return Boolean(clip.isReversed || clip.speedCurve || clip.freezeFrameAt != null);
}

function newSegmentId(usedIds: Set<string>, options: SilenceCutOptions, clipId: string, index: number): string {
  const base = options.idFactory?.(clipId, index).trim() || `${clipId}-silence-${index}`;
  let id = base;
  let suffix = 2;
  while (usedIds.has(id)) id = `${base}-${suffix++}`;
  usedIds.add(id);
  return id;
}

export function applySilenceCutToTracks(
  tracks: TimelineTrack[],
  clipId: string,
  silenceRanges: readonly TimeRange[],
  options: SilenceCutOptions = {},
): SilenceCutResult {
  const result = cutTargetTrack(tracks, clipId, silenceRanges, options);
  return { tracks: result.tracks, removedCount: result.removedCount };
}

function cutTargetTrack(
  tracks: TimelineTrack[],
  clipId: string,
  silenceRanges: readonly TimeRange[],
  options: SilenceCutOptions,
): TargetSilenceCut {
  const unchanged = { tracks, removedCount: 0, createdClipCount: 0, removedTimelineRanges: [] };
  const track = tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
  const target = track?.clips.find((clip) => clip.id === clipId);
  if (!track || !target || hasSpecialTiming(target)) return unchanged;

  const { trimStart, trimEnd, speed, timelineOffset } = sanitizeClipTiming(target);
  const minimum = nonnegative(options.minClipDuration, DEFAULT_MIN_CLIP_DURATION);
  const minSourceDuration = Math.max(minimum, minimum * speed);
  if (!Number.isFinite(minSourceDuration) || !meetsDuration(trimStart, trimEnd, minSourceDuration)) return unchanged;
  const ranges = computeKeepRangesFromSilence(trimStart, trimEnd, silenceRanges, minSourceDuration);
  if (ranges.length === 0) return unchanged;

  const oldEnd = endOnTimeline(target);
  if (!Number.isFinite(oldEnd)) return unchanged;
  // Use the complement of the final keep ranges, including any discarded audible slivers.
  const toTimeline = (time: number) => timelineOffset + (time - trimStart) / speed;
  const removedTimelineRanges = subtractRanges(trimStart, trimEnd, ranges)
    .map(({ start, end }) => ({ start: toTimeline(start), end: toTimeline(end) }))
    .filter(isRange);
  const removedCount = removedTimelineRanges.length;
  if (removedCount === 0) return unchanged;

  const usedIds = new Set(tracks.flatMap((candidate) => candidate.clips.map((clip) => clip.id)));
  let nextOffset = timelineOffset;
  const segments: TimelineClip[] = [];
  for (const [index, range] of ranges.entries()) {
    const id = index === 0 ? target.id : newSegmentId(usedIds, options, target.id, index);
    const segment = {
      ...target,
      id,
      trimStart: range.start,
      trimEnd: range.end,
      timelineOffset: nextOffset,
      speed,
      keyframes: sliceKeyframesForSubclip(target.keyframes, (range.start - trimStart) / speed, (range.end - range.start) / speed, id),
    };
    // An incoming transition belongs to the first surviving segment.
    if (index > 0) delete segment.transition;
    const end = endOnTimeline(segment);
    if (!Number.isFinite(end) || end <= nextOffset) return unchanged;
    segments.push(segment);
    nextOffset = end;
  }
  if (nextOffset >= oldEnd) return unchanged;

  const moved = new Map<TimelineClip, TimelineClip>();
  let previousOldEnd = oldEnd;
  let previousNewEnd = nextOffset;
  const ordered = track.clips.filter((clip) => clip !== target)
    .sort((a, b) => a.timelineOffset - b.timelineOffset);
  for (const clip of ordered) {
    const start = sanitizeClipTiming(clip).timelineOffset;
    const end = endOnTimeline(clip);
    const roundoff = Math.min(1e-9, 4 * Number.EPSILON * Math.max(start, previousOldEnd));
    if (end <= timelineOffset) continue;
    if (start < previousOldEnd - roundoff || !Number.isFinite(end)) return unchanged;

    // Keep each follower's original gap, placing touching clips exactly end-to-start.
    const shifted = { ...clip, timelineOffset: previousNewEnd + Math.max(0, start - previousOldEnd) };
    previousOldEnd = end;
    previousNewEnd = endOnTimeline(shifted);
    moved.set(clip, shifted);
  }

  const clips = track.clips.flatMap((clip) => clip === target ? segments : [moved.get(clip) ?? clip]);
  return {
    tracks: tracks.map((item) => item === track ? { ...track, clips } : item),
    removedCount,
    createdClipCount: segments.length - 1,
    removedTimelineRanges,
  };
}

function remapTimelineTime(time: number, gaps: readonly TimeRange[]): number {
  let removed = 0;
  for (const { start, end } of gaps) {
    if (time < start) break;
    if (time <= end) return Math.max(0, start - removed);
    removed += end - start;
  }
  return Math.max(0, time - removed);
}

function rippleTrack(
  track: TimelineTrack,
  gaps: readonly TimeRange[],
  options: SilenceCutOptions,
  usedIds: Set<string>,
): TimelineTrack {
  const minimum = nonnegative(options.minClipDuration, DEFAULT_MIN_CLIP_DURATION);
  const pieces = track.clips.flatMap((clip) => {
    const { trimStart, trimEnd, speed, timelineOffset: start } = sanitizeClipTiming(clip);
    const end = endOnTimeline(clip);
    const overlapsCut = gaps.some((gap) => start < gap.end && end > gap.start);
    if (!overlapsCut || hasSpecialTiming(clip)) {
      return [{ start, end, clip }];
    }

    const kept: (TimeRange & { clip: TimelineClip })[] = [];
    for (const span of subtractRanges(start, end, gaps)) {
      const sourceStart = span.start === start ? trimStart : trimStart + (span.start - start) * speed;
      const sourceEnd = span.end === end ? trimEnd : trimStart + (span.end - start) * speed;
      if (sourceEnd <= sourceStart || !meetsDuration(sourceStart, sourceEnd, minimum) ||
          !meetsDuration(span.start, span.end, minimum)) continue;

      const id = kept.length === 0 ? clip.id : newSegmentId(usedIds, options, clip.id, kept.length);
      const segment = {
        ...clip,
        id,
        trimStart: sourceStart,
        trimEnd: sourceEnd,
        speed,
        keyframes: sliceKeyframesForSubclip(clip.keyframes, span.start - start, span.end - span.start, id),
      };
      if (kept.length > 0) delete segment.transition;
      kept.push({ ...span, clip: segment });
    }
    return kept;
  });

  const byStart = [...pieces].sort((a, b) => a.start - b.start);
  const byEnd = pieces.filter(({ start, end }) => end > start).sort((a, b) => a.end - b.end);
  let nextEnd = 0;
  let precedingEnd = 0;
  for (const piece of byStart) {
    // Reserve space only for pieces that originally ended before this one.
    // This prevents new overlaps without pulling already-overlapping clips out of sync.
    while (nextEnd < byEnd.length && byEnd[nextEnd].end <= piece.start) {
      precedingEnd = Math.max(precedingEnd, endOnTimeline(byEnd[nextEnd++].clip));
    }
    const offset = Math.max(remapTimelineTime(piece.start, gaps), precedingEnd);
    if (offset !== piece.clip.timelineOffset) piece.clip = { ...piece.clip, timelineOffset: offset };
  }
  const clips = pieces.map(({ clip }) => clip);
  return clips.length === track.clips.length && clips.every((clip, index) => clip === track.clips[index])
    ? track
    : { ...track, clips };
}

function remapItems<T>(items: T[], remap: (item: T) => T | undefined): T[] {
  const next = items.flatMap((item) => {
    const mapped = remap(item);
    return mapped === undefined ? [] : [mapped];
  });
  return next.length === items.length && next.every((item, index) => item === items[index]) ? items : next;
}

export function applySyncedSilenceCut(
  state: SilenceCutState,
  clipId: string,
  silenceRanges: readonly TimeRange[],
  options: SilenceCutOptions & { syncAllTracks?: boolean } = {},
): SyncedSilenceCutResult {
  const cut = cutTargetTrack(state.tracks, clipId, silenceRanges, options);
  const result = {
    tracks: cut.tracks, textOverlays: state.textOverlays, stickers: state.stickers,
    markers: state.markers, beatMarkers: state.beatMarkers,
    removedCount: cut.removedCount, createdClipCount: cut.createdClipCount,
    removedTimelineRanges: cut.removedTimelineRanges,
  };
  if (cut.removedCount === 0 || options.syncAllTracks === false) return result;

  const gaps = cut.removedTimelineRanges;
  const usedIds = new Set([...state.tracks, ...cut.tracks].flatMap((track) => track.clips.map((clip) => clip.id)));
  const initialIdCount = usedIds.size;
  const tracks = cut.tracks.map((track, index) =>
    track === state.tracks[index] ? rippleTrack(track, gaps, options, usedIds) : track);
  const remapOverlay = <T extends TextOverlay | StickerOverlay>(overlay: T): T | undefined => {
    const startTime = remapTimelineTime(overlay.startTime, gaps);
    const endTime = remapTimelineTime(overlay.endTime, gaps);
    if (endTime <= startTime) return undefined;
    return startTime === overlay.startTime && endTime === overlay.endTime ? overlay : { ...overlay, startTime, endTime };
  };
  const remapMarker = <T extends BeatMarker | TimelineMarker>(marker: T): T | undefined => {
    if (gaps.some(({ start, end }) => marker.time > start && marker.time < end)) return undefined;
    const time = remapTimelineTime(marker.time, gaps);
    return time === marker.time ? marker : { ...marker, time };
  };

  return {
    ...result,
    tracks,
    createdClipCount: cut.createdClipCount + usedIds.size - initialIdCount,
    textOverlays: remapItems(state.textOverlays, remapOverlay),
    stickers: remapItems(state.stickers, remapOverlay),
    markers: remapItems(state.markers, remapMarker),
    beatMarkers: remapItems(state.beatMarkers, remapMarker),
  };
}

export function detectBeatMarkers(waveform: AudioWaveform, options: BeatDetectOptions = {}): BeatMarker[] {
  const range = waveformRange(waveform, options.range);
  if (!range) return [];
  const sensitivity = unitInterval(options.sensitivity, 0.5);
  const minGap = nonnegative(options.minGap, 0.25);
  const maxMarkers = Math.floor(nonnegative(options.maxMarkers, 200));
  if (maxMarkers === 0) return [];

  const { peaks, duration } = waveform;
  const flux = peaks.map((peak, index) => index === 0 ? 0 : Math.max(0, peak - peaks[index - 1]));
  const prefix = [0];
  for (const onset of flux) prefix.push(prefix[prefix.length - 1] + onset);
  const radius = Math.max(2, Math.ceil((0.25 / duration) * peaks.length));
  const candidates: { time: number; onset: number }[] = [];
  for (let index = 1; index < flux.length; index++) {
    const time = (index / peaks.length) * duration;
    if (time < range.start || time >= range.end) continue;
    const onset = flux[index];
    if (onset <= flux[index - 1] || onset < (flux[index + 1] ?? 0)) continue;
    const left = Math.max(0, index - radius);
    const right = Math.min(flux.length, index + radius + 1);
    const mean = (prefix[right] - prefix[left]) / (right - left);
    const threshold = mean * (3.5 - 2.5 * sensitivity);
    if (onset >= threshold) candidates.push({ time, onset });
  }

  // Prefer the stronger attack when nearby peaks compete for the same marker.
  candidates.sort((a, b) => b.onset - a.onset || a.time - b.time);
  const selected: number[] = [];
  for (const { time } of candidates) {
    if (selected.every((other) => meetsDuration(Math.min(time, other), Math.max(time, other), minGap))) {
      selected.push(time);
      if (selected.length >= maxMarkers) break;
    }
  }
  const requestedSpeed = options.speed ?? 1;
  const speed = Number.isFinite(requestedSpeed) && requestedSpeed > 0 ? requestedSpeed : 1;
  const timelineOffset = nonnegative(options.timelineOffset, 0);
  return selected.sort((a, b) => a - b)
    .map((time) => ({ time: timelineOffset + (time - range.start) / speed }))
    .filter(({ time }) => Number.isFinite(time));
}
