/**
 * Beat-sync helpers: snap anchors, BPM estimation and splitting clips at beat markers.
 * Beat marker times are timeline seconds; trimStart / trimEnd are source seconds.
 */
import type { BeatMarker, TimelineClip, TimelineTrack } from "./editor-context";
import { sliceKeyframesForSubclip } from "./keyframe-split";
import { splitSpeedRamp, type SpeedRamp } from "./speed-ramp";
import { clipEndTime, sanitizeClipTiming, splitSourceTime } from "./timeline-seek";

const ANCHOR_DEDUPE_EPSILON = 1e-6;
const MIN_IBI_SECONDS = 0.2;
const MAX_IBI_SECONDS = 2.5;
const MIN_BPM = 60;
const MAX_BPM = 200;
const DEFAULT_MIN_CLIP_DURATION = 0.25;
const MIN_CLIP_DURATION_FLOOR = 0.05;
const DURATION_EPSILON = 1e-9;
const EPS = 1e-9;

export interface BeatSplitOptions {
  /** Minimum length in seconds, enforced on both the source and timeline clocks. */
  minClipDuration?: number;
  /** Called for each additional segment, with its zero-based index within the whole clip. */
  idFactory?: (clipId: string, index: number) => string;
}

export interface BeatSplitResult {
  tracks: TimelineTrack[];
  splitCount: number;
  createdClipIds: string[];
}

/** Finite, non-negative beat times sorted ascending and deduplicated within 1e-6s. */
export function extractBeatSnapAnchors(beatMarkers: readonly BeatMarker[] | undefined): number[] {
  if (!beatMarkers?.length) return [];
  const times = beatMarkers
    .map((marker) => marker?.time)
    .filter((time): time is number => Number.isFinite(time) && time >= 0)
    .sort((a, b) => a - b);
  const anchors: number[] = [];
  for (const time of times) {
    const previous = anchors[anchors.length - 1];
    if (previous === undefined || time - previous > ANCHOR_DEDUPE_EPSILON) anchors.push(time);
  }
  return anchors;
}

/**
 * Estimated tempo in whole BPM from beat markers, or null when there is not enough
 * usable interval data. Octaves are folded into [60, 200].
 */
export function estimateBpmFromBeats(beatMarkers: readonly BeatMarker[] | undefined): number | null {
  const anchors = extractBeatSnapAnchors(beatMarkers);
  if (anchors.length < 2) return null;
  const intervals: number[] = [];
  for (let i = 1; i < anchors.length; i++) {
    const ibi = anchors[i] - anchors[i - 1];
    if (ibi >= MIN_IBI_SECONDS - EPS && ibi <= MAX_IBI_SECONDS + EPS) intervals.push(ibi);
  }
  if (intervals.length === 0) return null;
  intervals.sort((a, b) => a - b);
  const middle = Math.floor(intervals.length / 2);
  const medianIbi = intervals.length % 2 === 1
    ? intervals[middle]
    : (intervals[middle - 1] + intervals[middle]) / 2;
  let bpm = 60 / medianIbi;
  while (bpm < MIN_BPM - EPS) bpm *= 2;
  while (bpm > MAX_BPM + EPS) bpm /= 2;
  return Math.round(bpm);
}

function meetsMinimum(span: number, minimum: number): boolean {
  return span >= minimum - DURATION_EPSILON;
}

/** Split one clip at beat markers inside its timeline span, keeping every piece at least minClipDuration. */
export function splitClipAtBeatMarkers(
  tracks: readonly TimelineTrack[],
  trackId: string,
  clipId: string,
  beatMarkers: readonly BeatMarker[],
  options: BeatSplitOptions = {},
): BeatSplitResult {
  const unchanged = (): BeatSplitResult => ({ tracks: [...tracks], splitCount: 0, createdClipIds: [] });
  const track = tracks.find((candidate) => candidate.id === trackId);
  const target = track?.clips.find((clip) => clip.id === clipId);
  if (!track || !target) return unchanged();

  const timing = sanitizeClipTiming(target);
  const clipStart = timing.timelineOffset;
  const clipEnd = clipEndTime(timing);
  if (!Number.isFinite(clipStart) || !Number.isFinite(clipEnd) || clipEnd <= clipStart ||
      timing.trimEnd <= timing.trimStart) {
    return unchanged();
  }

  const requestedMinimum = options.minClipDuration;
  const minimum = requestedMinimum === undefined || !Number.isFinite(requestedMinimum)
    ? DEFAULT_MIN_CLIP_DURATION
    : Math.max(MIN_CLIP_DURATION_FLOOR, requestedMinimum);

  const beatTimes = extractBeatSnapAnchors(beatMarkers)
    .filter((time) => time > clipStart && time < clipEnd);

  // Reversed clips play from trimEnd down to trimStart, so a forward source clock mirrors inside the trim.
  const reversed = target.isReversed === true;
  const sourceAt = (time: number): number | undefined => {
    const forward = splitSourceTime(timing, time);
    if (forward === undefined) return undefined;
    return reversed ? timing.trimStart + timing.trimEnd - forward : forward;
  };

  // Greedy selection from left to right keeps each piece viable on both clocks.
  const selected: { time: number; source: number }[] = [];
  let previousTime = clipStart;
  let previousSource = reversed ? timing.trimEnd : timing.trimStart;
  for (const time of beatTimes) {
    const source = sourceAt(time);
    if (source === undefined) continue;
    if (!meetsMinimum(time - previousTime, minimum)) continue;
    if (!meetsMinimum(clipEnd - time, minimum)) continue;
    if (!meetsMinimum(reversed ? previousSource - source : source - previousSource, minimum)) continue;
    if (!meetsMinimum(reversed ? source - timing.trimStart : timing.trimEnd - source, minimum)) continue;
    selected.push({ time, source });
    previousTime = time;
    previousSource = source;
  }
  if (selected.length === 0) return unchanged();

  const usedIds = new Set(tracks.flatMap((candidate) => candidate.clips.map((clip) => clip.id)));
  const factory = options.idFactory ?? ((id: string, index: number) => `${id}_beat_${index}`);
  const nextId = (index: number): string => {
    const produced = factory(target.id, index);
    const base = typeof produced === "string" && produced.trim() ? produced.trim() : `${target.id}_beat_${index}`;
    let id = base;
    let suffix = 2;
    while (usedIds.has(id)) id = `${base}-${suffix++}`;
    usedIds.add(id);
    return id;
  };

  const boundaries = [clipStart, ...selected.map((point) => point.time), clipEnd];
  const sourceBoundaries = reversed
    ? [timing.trimEnd, ...selected.map((point) => point.source), timing.trimStart]
    : [timing.trimStart, ...selected.map((point) => point.source), timing.trimEnd];
  const segmentCount = boundaries.length - 1;
  const createdClipIds: string[] = [];
  let remainingRamp: SpeedRamp | undefined = timing.speedRamp;

  const segments: TimelineClip[] = [];
  for (let index = 0; index < segmentCount; index++) {
    const segmentStart = boundaries[index];
    const segmentEnd = boundaries[index + 1];
    const segTrimStart = reversed ? sourceBoundaries[index + 1] : sourceBoundaries[index];
    const segTrimEnd = reversed ? sourceBoundaries[index] : sourceBoundaries[index + 1];
    const id = index === 0 ? target.id : nextId(index);
    const segment: TimelineClip = {
      ...target,
      id,
      timelineOffset: segmentStart,
      trimStart: segTrimStart,
      trimEnd: segTrimEnd,
      speed: timing.speed,
      keyframes: sliceKeyframesForSubclip(
        target.keyframes,
        segmentStart - clipStart,
        segmentEnd - segmentStart,
        id,
      ),
    };
    if (timing.speedRamp) {
      if (index < segmentCount - 1) {
        // Ramp positions follow playback order (from trimEnd when reversed, as in render-plan/build.ts),
        // so the head of the ramp always belongs to this segment and only source distances are needed.
        const playbackEnd = reversed ? timing.trimStart : timing.trimEnd;
        const remainingSource = Math.abs(playbackEnd - sourceBoundaries[index]);
        const consumed = Math.abs(sourceBoundaries[index + 1] - sourceBoundaries[index]);
        const fraction = remainingSource > 0 ? consumed / remainingSource : 1;
        const split = remainingRamp ? splitSpeedRamp(remainingRamp, fraction) : undefined;
        if (split) {
          [segment.speedRamp, remainingRamp] = split;
        } else {
          delete segment.speedRamp;
        }
      } else if (remainingRamp) {
        segment.speedRamp = remainingRamp;
      }
    }
    if (index > 0) {
      delete segment.transition;
      createdClipIds.push(id);
      if (target.audioFadeIn === undefined) delete segment.audioFadeIn;
      else segment.audioFadeIn = 0;
    }
    if (index < segmentCount - 1) {
      if (target.audioFadeOut === undefined) delete segment.audioFadeOut;
      else segment.audioFadeOut = 0;
    }
    segments.push(segment);
  }

  const nextTracks = tracks.map((candidate) => {
    if (candidate !== track) return candidate;
    const clips = candidate.clips.flatMap((clip) => clip === target ? segments : [clip]);
    return { ...candidate, clips };
  });
  return { tracks: nextTracks, splitCount: segments.length - 1, createdClipIds };
}
