import { sanitizeVolumeKeyframes, sliceVolumeKeyframesForSubclip } from "./audio-volume-keyframes";
import type { CompoundClipData, TimelineClip, TimelineTrack } from "./editor-context";
import { sliceKeyframesForSubclip } from "./keyframe-split";
import {
  clipEndTime, clipSpeed, MAX_CLIP_SPEED, MAX_TIMELINE_SECONDS, MIN_CLIP_SPEED, sanitizeClipTiming,
} from "./timeline-seek";

export const DEFAULT_COMPOUND_LABEL = "複合クリップ";
export const MAX_COMPOUND_LABEL_LENGTH = 80;
export const MAX_COMPOUND_DEPTH = 8;
export const MIN_EXPANDED_CLIP_SECONDS = 1e-6;
export const EXPANSION_TOLERANCE_SECONDS = 1e-7;

export type CompoundTimelineClip = TimelineClip & { compound: CompoundClipData };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0;
const volumeOf = (clip: TimelineClip) => Number.isFinite(clip.volume) && clip.volume >= 0 ? clip.volume : 1;
const labelOf = (value: unknown) =>
  Array.from((typeof value === "string" && value.trim()) || DEFAULT_COMPOUND_LABEL)
    .slice(0, MAX_COMPOUND_LABEL_LENGTH).join("").trimEnd();

export function isCompoundClip(clip: unknown): clip is CompoundTimelineClip {
  return isRecord(clip) && isRecord(clip.compound) && Array.isArray(clip.compound.clips);
}

export type NestRejection =
  | "invalid-id" | "too-few" | "not-found" | "nested"
  | "invalid-timing" | "non-contiguous" | "overlap";
export type NestResult =
  | { ok: true; tracks: TimelineTrack[]; clipId: string }
  | { ok: false; reason: NestRejection };

function isCanonicalTiming(clip: TimelineClip) {
  const timing = sanitizeClipTiming(clip);
  return timing.trimEnd > timing.trimStart &&
    timing.trimStart === clip.trimStart && timing.trimEnd === clip.trimEnd &&
    timing.timelineOffset === clip.timelineOffset && timing.speed === clip.speed &&
    timing.timelineOffset <= MAX_TIMELINE_SECONDS && timing.trimStart <= MAX_TIMELINE_SECONDS &&
    timing.trimEnd <= MAX_TIMELINE_SECONDS && clipEndTime(timing) > timing.timelineOffset;
}

function contentDuration(clips: TimelineClip[]) {
  return clips.reduce((end, clip) => Math.max(end, clipEndTime(clip)), 0);
}

function childSpeedBounds(children: TimelineClip[]) {
  if (children.length === 0) return { min: MIN_CLIP_SPEED, max: MAX_CLIP_SPEED };
  let slowest = MAX_CLIP_SPEED;
  let fastest = MIN_CLIP_SPEED;
  for (const child of children) {
    const speed = clipSpeed(child);
    slowest = Math.min(slowest, speed);
    fastest = Math.max(fastest, speed);
  }
  return { min: MIN_CLIP_SPEED / slowest, max: MAX_CLIP_SPEED / fastest };
}

function trackClips(track: TimelineTrack): TimelineClip[] {
  return Array.isArray(track?.clips) ? track.clips : [];
}

export function nestClips(
  tracks: readonly TimelineTrack[],
  trackId: string,
  clipIds: readonly string[],
  options: { id: string; label?: string },
): NestResult {
  if (!validId(options?.id) || tracks.some((track) => trackClips(track).some((clip) => clip?.id === options.id))) {
    return { ok: false, reason: "invalid-id" };
  }
  const ids = new Set(clipIds);
  if (ids.size < 2) return { ok: false, reason: "too-few" };
  const track = tracks.find((candidate) => candidate?.id === trackId);
  const clips = track ? trackClips(track) : [];
  const selected = clips.filter((clip) => ids.has(clip?.id));
  if (new Set(selected.map((clip) => clip.id)).size !== ids.size) return { ok: false, reason: "not-found" };
  if (selected.some(isCompoundClip)) return { ok: false, reason: "nested" };
  if (selected.some((clip) => !isCanonicalTiming(clip))) return { ok: false, reason: "invalid-timing" };

  const intervals = selected.map((clip) => ({ start: clip.timelineOffset, end: clipEndTime(clip) }));
  const origin = intervals.reduce((start, interval) => Math.min(start, interval.start), Infinity);
  const end = intervals.reduce((last, interval) => Math.max(last, interval.end), 0);
  let overlap = false;
  for (const clip of clips) {
    if (!clip || ids.has(clip.id)) continue;
    const start = sanitizeClipTiming(clip).timelineOffset;
    const stop = clipEndTime(clip);
    if (Math.max(start, origin) >= Math.min(stop, end)) continue;
    if (!intervals.some((interval) => Math.max(start, interval.start) < Math.min(stop, interval.end))) {
      return { ok: false, reason: "non-contiguous" };
    }
    overlap = true;
  }
  if (overlap) return { ok: false, reason: "overlap" };

  const inner = selected.map((clip) => {
    const { compound: _compound, ...leaf } = clip;
    return { ...leaf, timelineOffset: clip.timelineOffset - origin };
  });
  const duration = contentDuration(inner);
  const label = labelOf(options.label);
  const outer: CompoundTimelineClip = {
    id: options.id, sourceUri: "", name: label, duration,
    trimStart: 0, trimEnd: duration, timelineOffset: origin, speed: 1, volume: 1,
    compound: { label, clips: inner },
  };
  const first = clips.indexOf(selected[0]);
  return {
    ok: true,
    tracks: tracks.map((candidate) => candidate === track
      ? { ...candidate, clips: clips.flatMap((clip, i) => i === first ? [outer] : ids.has(clip?.id) ? [] : [clip]) }
      : candidate),
    clipId: outer.id,
  };
}

function reserveId(used: Set<string>, base: string): string {
  let id = base;
  let suffix = 2;
  while (used.has(id)) id = `${base}~${suffix++}`;
  used.add(id);
  return id;
}

/** Move one float64 step from a finite, nonnegative timestamp. */
function stepTime(time: number, direction: 1n | -1n): number {
  if (time === 0) return direction === 1n ? Number.MIN_VALUE : -Number.MIN_VALUE;
  const value = new Float64Array([time]);
  const bits = new BigUint64Array(value.buffer);
  bits[0] += direction;
  return value[0];
}

function fitExpansionEnd(clip: TimelineClip, windowStart: number, windowEnd: number) {
  let end = clipEndTime(clip);
  if (end <= windowEnd) return;

  const duration = (clip.trimEnd - clip.trimStart) / clip.speed;
  clip.timelineOffset = Math.max(windowStart, Math.min(clip.timelineOffset, windowEnd - duration));
  end = clipEndTime(clip);
  for (let step = 0; step < 4 && end > windowEnd && clip.timelineOffset > windowStart; step++) {
    clip.timelineOffset = Math.max(windowStart, clip.timelineOffset - (end - windowEnd));
    end = clipEndTime(clip);
  }
  for (let step = 0; step < 8 && end > windowEnd; step++) {
    const excess = (end - windowEnd) * clip.speed;
    if (clip.isReversed === true) {
      clip.trimStart = Math.min(clip.trimEnd, Math.max(stepTime(clip.trimStart, 1n), clip.trimStart + excess));
    } else {
      clip.trimEnd = Math.max(clip.trimStart, Math.min(stepTime(clip.trimEnd, -1n), clip.trimEnd - excess));
    }
    end = clipEndTime(clip);
  }
}

function expand(window: CompoundTimelineClip, used: Set<string>): TimelineClip[] {
  const outerEnd = clipEndTime(window);
  if (window.trimEnd <= window.trimStart || outerEnd <= window.timelineOffset) return [];

  const result: TimelineClip[] = [];
  let transition = window.transition?.type !== "none" ? window.transition : undefined;
  for (const clip of window.compound.clips) {
    const { timelineOffset, trimStart, trimEnd, speed } = clip;
    const end = timelineOffset + (trimEnd - trimStart) / speed;
    const visibleStart = Math.max(timelineOffset, window.trimStart);
    const visibleEnd = Math.min(end, window.trimEnd);
    if (visibleEnd <= visibleStart) continue;
    const outputStart = window.timelineOffset + (visibleStart - window.trimStart) / window.speed;
    const outputEnd = Math.min(outerEnd, window.timelineOffset + (visibleEnd - window.trimStart) / window.speed);
    if (outputEnd - outputStart < MIN_EXPANDED_CLIP_SECONDS) continue;

    const head = visibleStart - timelineOffset;
    const headCut = visibleStart > timelineOffset;
    const tailCut = visibleEnd < end;
    const reversed = clip.isReversed === true;
    const sourceHead = headCut ? head * speed : 0;
    const sourceTail = tailCut ? (visibleEnd - timelineOffset) * speed : 0;
    const start = reversed ? (tailCut ? trimEnd - sourceTail : trimStart)
      : (headCut ? trimStart + sourceHead : trimStart);
    const stop = reversed ? (headCut ? trimEnd - sourceHead : trimEnd)
      : (tailCut ? trimStart + sourceTail : trimEnd);
    const next: TimelineClip = {
      ...clip,
      ...(window.isDisabled === true ? { isDisabled: true } : {}),
      timelineOffset: outputStart,
      trimStart: Math.max(trimStart, Math.min(trimEnd, start)),
      trimEnd: Math.max(trimStart, Math.min(trimEnd, stop)),
      speed: clipSpeed({ speed: speed * window.speed }),
      volume: Math.min(Number.MAX_VALUE, clip.volume * window.volume),
    };
    fitExpansionEnd(next, window.timelineOffset, outerEnd);
    if (next.trimEnd <= next.trimStart || clipEndTime(next) > outerEnd) continue;

    const id = reserveId(used, used.has(clip.id) ? `${window.id}:${clip.id}` : clip.id);
    next.id = id;
    delete next.compound;
    const frames = Array.isArray(clip.keyframes) ? clip.keyframes : undefined;
    const keyframes = headCut || tailCut
      ? sliceKeyframesForSubclip(
        frames?.filter((frame) => isRecord(frame) && typeof frame.id === "string" && typeof frame.property === "string"),
        head, visibleEnd - visibleStart, id,
      )
      : frames;
    if (keyframes === undefined) delete next.keyframes;
    else if (window.speed !== 1) {
      next.keyframes = keyframes.map((frame) => isRecord(frame) && Number.isFinite(frame.time)
        ? { ...frame, time: Math.min(Number.MAX_VALUE, frame.time / window.speed) }
        : frame);
    } else next.keyframes = keyframes;
    if (headCut || tailCut || window.speed !== 1) {
      const envelope = headCut || tailCut
        ? sliceVolumeKeyframesForSubclip(clip.volumeKeyframes, head, visibleEnd - visibleStart)
        : sanitizeVolumeKeyframes(clip.volumeKeyframes);
      if (!envelope) delete next.volumeKeyframes;
      else next.volumeKeyframes = window.speed === 1 ? envelope
        : envelope.map((key) => ({ ...key, time: key.time / window.speed }));
    }
    if (headCut) delete next.transition;
    else if (isRecord(next.transition) && window.speed !== 1 && Number.isFinite(next.transition.duration)) {
      next.transition = { ...next.transition, duration: Math.min(Number.MAX_VALUE, next.transition.duration / window.speed) };
    }
    if (transition && visibleStart === window.trimStart) {
      next.transition = transition;
      transition = undefined;
    }
    const freeze = clip.freezeFrameAt;
    if (freeze !== undefined && Number.isFinite(freeze) && freeze >= 0) {
      next.freezeFrameAt = Math.min(Number.MAX_VALUE, Math.max(0, freeze - head) / window.speed);
    }
    result.push(next);
  }
  return result;
}

function withoutCompound(clip: TimelineClip): TimelineClip {
  const { compound: _compound, ...rest } = clip;
  return rest;
}

function repairClip(clip: TimelineClip, fields: Partial<TimelineClip>): TimelineClip {
  return (Object.keys(fields) as (keyof TimelineClip)[]).some((key) => clip[key] !== fields[key])
    ? { ...clip, ...fields }
    : clip;
}

// `compound: undefined` (even as an own property) counts as absent.
function hasCompoundKey(clip: TimelineClip): boolean {
  return Object.prototype.hasOwnProperty.call(clip, "compound") && (clip as { compound?: unknown }).compound !== undefined;
}

function sanitizeLeaf(clip: TimelineClip): TimelineClip | undefined {
  const timing = sanitizeClipTiming(clip);
  timing.timelineOffset = Math.min(timing.timelineOffset, MAX_TIMELINE_SECONDS);
  timing.trimStart = Math.min(timing.trimStart, MAX_TIMELINE_SECONDS);
  timing.trimEnd = Math.min(timing.trimEnd, MAX_TIMELINE_SECONDS);
  if (clipEndTime(timing) <= timing.timelineOffset) return undefined;
  const leaf = hasCompoundKey(clip) ? withoutCompound(clip) : clip;
  return repairClip(leaf, {
    ...timing,
    duration: Number.isFinite(clip.duration) && clip.duration >= 0 ? clip.duration : timing.trimEnd,
    sourceUri: typeof clip.sourceUri === "string" ? clip.sourceUri : "",
    name: typeof clip.name === "string" ? clip.name : "",
    volume: volumeOf(clip),
  });
}

function sanitizeClip(clip: TimelineClip, depth: number): TimelineClip {
  if (!isRecord(clip) || !hasCompoundKey(clip)) return clip;
  if (!isCompoundClip(clip)) return withoutCompound(clip);

  const label = labelOf(clip.compound.label);
  const inner: TimelineClip[] = [];
  const ids = new Set<string>();
  // Expansion reserves the IDs of its siblings, including those still to be expanded.
  const childIds = new Map<string, number>();
  for (const child of clip.compound.clips) {
    if (isRecord(child) && validId(child.id)) childIds.set(child.id, (childIds.get(child.id) ?? 0) + 1);
  }
  const occupied = new Set(childIds.keys());
  for (const child of clip.compound.clips) {
    if (!isRecord(child) || !validId(child.id)) continue;
    if (isCompoundClip(child)) {
      releaseOuterId(childIds, child.id);
      if (!childIds.has(child.id) && !ids.has(child.id)) occupied.delete(child.id);
      if (depth < MAX_COMPOUND_DEPTH) {
        const nested = sanitizeClip(child, depth + 1) as CompoundTimelineClip;
        for (const expanded of expand(nested, occupied)) {
          const leaf = sanitizeLeaf(expanded);
          if (leaf) {
            ids.add(leaf.id);
            inner.push(leaf);
          }
        }
      }
      continue;
    }
    const leaf = sanitizeLeaf(child);
    if (!leaf) continue;
    const id = reserveId(ids, leaf.id);
    occupied.add(id);
    inner.push(repairClip(leaf, { id }));
  }
  const duration = contentDuration(inner);
  const timing = sanitizeClipTiming(clip);
  const { min, max } = childSpeedBounds(inner);
  const trimEnd = Math.min(timing.trimEnd, duration);
  const clips = inner.length === clip.compound.clips.length &&
    inner.every((child, index) => child === clip.compound.clips[index]) ? clip.compound.clips : inner;
  const compound = clips === clip.compound.clips && label === clip.compound.label
    ? clip.compound : { ...clip.compound, label, clips };
  return repairClip(clip, {
    ...timing, compound, duration, sourceUri: "", trimEnd,
    timelineOffset: Math.min(timing.timelineOffset, MAX_TIMELINE_SECONDS),
    trimStart: Math.min(timing.trimStart, trimEnd),
    speed: Math.min(max, Math.max(min, timing.speed)),
    name: typeof clip.name === "string" ? clip.name : label,
    volume: volumeOf(clip),
  });
}

export function sanitizeCompoundClips(tracks: TimelineTrack[]): TimelineTrack[] {
  if (!Array.isArray(tracks)) return tracks;
  let next = tracks;
  tracks.forEach((track, trackIndex) => {
    if (!Array.isArray(track?.clips)) return;
    let clips = track.clips;
    track.clips.forEach((clip, clipIndex) => {
      const clean = sanitizeClip(clip, 1);
      if (clean === clip) return;
      if (clips === track.clips) clips = [...track.clips];
      clips[clipIndex] = clean;
    });
    if (clips === track.clips) return;
    if (next === tracks) next = [...tracks];
    next[trackIndex] = { ...track, clips };
  });
  return next;
}

export type UnnestRejection = "not-found" | "not-compound";
export type UnnestResult =
  | { ok: true; tracks: TimelineTrack[]; clipIds: string[] }
  | { ok: false; reason: UnnestRejection };

function clipIdCounts(tracks: readonly TimelineTrack[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const track of tracks) {
    for (const clip of trackClips(track)) {
      if (clip) counts.set(clip.id, (counts.get(clip.id) ?? 0) + 1);
    }
  }
  return counts;
}

function releaseOuterId(counts: Map<string, number>, id: string) {
  const count = counts.get(id) ?? 0;
  if (count > 1) counts.set(id, count - 1);
  else counts.delete(id);
}

export function unnestClip(tracks: readonly TimelineTrack[], clipId: string, trackId?: string): UnnestResult {
  const trackIndex = tracks.findIndex((track) => (trackId === undefined || track?.id === trackId)
    && trackClips(track).some((clip) => clip?.id === clipId));
  if (trackIndex === -1) return { ok: false, reason: "not-found" };
  const track = tracks[trackIndex];
  const index = track.clips.findIndex((clip) => clip?.id === clipId);
  const clip = track.clips[index];
  if (!isCompoundClip(clip)) return { ok: false, reason: "not-compound" };
  const counts = clipIdCounts(tracks);
  releaseOuterId(counts, clipId);
  const leaves = expand(sanitizeClip(clip, 1) as CompoundTimelineClip, new Set(counts.keys()));
  const next = [...tracks];
  next[trackIndex] = { ...track, clips: [...track.clips.slice(0, index), ...leaves, ...track.clips.slice(index + 1)] };
  return { ok: true, tracks: next, clipIds: leaves.map((leaf) => leaf.id) };
}

export function flattenCompoundClips(tracks: TimelineTrack[]): TimelineTrack[] {
  const clean = sanitizeCompoundClips(tracks);
  if (!Array.isArray(clean)) return clean;
  if (!clean.some((track) => trackClips(track).some(isCompoundClip))) return clean;
  const counts = clipIdCounts(clean);
  const used = new Set(counts.keys());
  return clean.map((track) => {
    const clips = trackClips(track);
    if (!clips.some((clip) => clip && hasCompoundKey(clip))) return track;
    return { ...track, clips: clips.flatMap((clip) => {
      if (!isCompoundClip(clip)) {
        return [clip && hasCompoundKey(clip) ? withoutCompound(clip) : clip];
      }
      releaseOuterId(counts, clip.id);
      if (!counts.has(clip.id)) used.delete(clip.id);
      const leaves = expand(clip, used);
      for (const leaf of leaves) counts.set(leaf.id, 1);
      return leaves;
    }) };
  });
}

export function nestRangeIds(track: TimelineTrack, anchorId: string, targetId: string): string[] {
  const clips = trackClips(track);
  const anchor = clips.find((clip) => clip?.id === anchorId);
  const target = clips.find((clip) => clip?.id === targetId);
  if (!anchor || !target) return [];
  if (anchor === target) return [anchorId];
  const startOf = (clip: TimelineClip) => sanitizeClipTiming(clip).timelineOffset;
  const from = Math.min(startOf(anchor), startOf(target));
  const to = Math.max(startOf(anchor), startOf(target));
  return clips.filter((clip) => clip && startOf(clip) >= from && startOf(clip) <= to)
    .sort((a, b) => startOf(a) - startOf(b)).map((clip) => clip.id);
}

export function nestRejectionMessage(reason: NestRejection): string {
  return {
    "invalid-id": "クリップの識別子が重複しています。",
    "too-few": "クリップを2個以上選んでください。",
    "not-found": "対象のクリップが見つかりません。",
    nested: "複合クリップは先に展開してください。",
    "invalid-timing": "選んだクリップの時間範囲を確認してください。",
    "non-contiguous": "範囲内に未選択のクリップがあります。",
    overlap: "未選択のクリップと範囲が重なっています。",
  }[reason];
}

export function compoundSpeedRange(clip: TimelineClip): { min: number; max: number } {
  if (!isCompoundClip(clip)) return { min: 0.25, max: 10 };
  const { min, max } = childSpeedBounds(sanitizeClip(clip, 1).compound?.clips ?? []);
  return { min: Math.max(0.25, min), max: Math.min(10, max) };
}
