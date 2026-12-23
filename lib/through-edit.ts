import { evaluateVolumeAt, MAX_VOLUME_KEYFRAMES, sliceVolumeKeyframesForSubclip } from "./audio-volume-keyframes";
import { clipTimelineDuration, isWithinClipDuration } from "./direct-keyframe-edit";
import type { MaskKeyframe, TimelineClip, TimelineTrack } from "./editor-context";
import { sliceKeyframesForSubclip, sliceMaskKeyframesForSubclip } from "./keyframe-split";
import { interpolateKeyframes, type Keyframe, type KeyframeProperty } from "./keyframes";
import { maskGeometryAt } from "./mask-overlay";
import type { TrackSelection } from "./multi-select";
import { MAX_MASK_KEYFRAMES, type MaskState } from "./render-plan/mask";
import { sanitizeClipTiming } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";

export const THROUGH_EDIT_EPSILON = 0.005;
const PLAYHEAD_TOLERANCE = 0.05;
const KEYFRAME_TOLERANCE = 1e-4;

const SPLIT_CLIP_FIELDS = new Set([
  "id", "trimStart", "trimEnd", "timelineOffset", "transition", "audioFadeIn", "audioFadeOut",
  "keyframes", "volumeKeyframes", "masks",
]);
const OPTIONAL_CLIP_FLAGS = new Set(["isReversed", "isDisabled", "isFlippedH", "isFlippedV", "isStabilized", "autoDuck"]);
const MASK_KEYFRAME_FIELD = new Set(["keyframes"]);

function within(a: number, b: number, tolerance: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) &&
    Math.abs(a - b) <= tolerance + Number.EPSILON * Math.max(Math.abs(a), Math.abs(b));
}

function isFixedSpeed(clip: TimelineClip): boolean {
  const curve = clip.speedCurve;
  return !sanitizeClipTiming(clip).speedRamp && !(Array.isArray(curve) ? curve.length : curve?.points?.length);
}

function equalFields(left: object, right: object, ignored?: ReadonlySet<string>, defaultFalse?: ReadonlySet<string>): boolean {
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key => {
    if (ignored?.has(key)) return true;
    if (defaultFalse?.has(key)) return deepEqual(a[key] === undefined ? false : a[key], b[key] === undefined ? false : b[key]);
    return deepEqual(a[key], b[key]);
  });
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) return false;
  return equalFields(left, right);
}

function maskStatesMatch(left: MaskState, right: MaskState): boolean {
  return (["x", "y", "width", "height", "rotation"] as const)
    .every(field => within(left[field], right[field], KEYFRAME_TOLERANCE));
}

function hasKeysPastCut(keys: readonly { time: number }[], cut: number): boolean {
  // Trim gestures can leave keys beyond the old end. Keep them from playing on the next half.
  return keys.some(({ time }) => time > cut && !isWithinClipDuration(time, cut));
}

function mergeKeyframes<K extends { time: number }>(
  left: readonly K[], right: readonly K[], cut: number,
  valuesMatch: (a: K, b: K) => boolean,
  anchor: (existing?: K) => K,
): K[] {
  const leftKeys = [...left].sort((a, b) => a.time - b.time);
  const rightKeys = [...right].sort((a, b) => a.time - b.time);
  const last = leftKeys.at(-1);
  const first = rightKeys[0];
  // Only the adjacent keys can represent the same boundary knot.
  if (last && first && within(last.time, cut, KEYFRAME_TOLERANCE) &&
      within(first.time, 0, KEYFRAME_TOLERANCE) &&
      within(last.time, cut + first.time, KEYFRAME_TOLERANCE) && valuesMatch(last, first)) {
    rightKeys.shift();
  }
  const keys = [...leftKeys, ...rightKeys.map(key => ({ ...key, time: cut + key.time }))];
  if (!left.length || !right.length) {
    // Match the flat side exactly, keeping the incoming easing when a key already sits at the cut.
    const index = keys.findIndex(key => key.time === cut);
    if (index < 0) keys.push(anchor());
    else keys[index] = anchor(keys[index]);
  }
  return keys.sort((a, b) => a.time - b.time);
}

function groupTransformKeys(keys: Keyframe[] | undefined): Map<KeyframeProperty, Keyframe[]> {
  const groups = new Map<KeyframeProperty, Keyframe[]>();
  for (const key of keys ?? []) {
    const group = groups.get(key.property);
    if (group) group.push(key);
    else groups.set(key.property, [key]);
  }
  return groups;
}

function mergeTransformKeys(left: TimelineClip, right: TimelineClip, cut: number): Keyframe[] | null {
  const leftGroups = groupTransformKeys(left.keyframes);
  const rightGroups = groupTransformKeys(right.keyframes);
  const keys: Keyframe[] = [];
  for (const property of new Set([...leftGroups.keys(), ...rightGroups.keys()])) {
    const a = leftGroups.get(property) ?? [];
    const b = rightGroups.get(property) ?? [];
    const leftValue = interpolateKeyframes(a, property, cut);
    const rightValue = interpolateKeyframes(b, property, 0);
    if (!within(leftValue, rightValue, KEYFRAME_TOLERANCE)) return null;

    const leftKeys = hasKeysPastCut(a, cut) ? sliceKeyframesForSubclip(a, 0, cut) ?? [] : a;
    const merged = mergeKeyframes<Keyframe>(leftKeys, b, cut,
      (first, second) => within(first.value, second.value, KEYFRAME_TOLERANCE),
      existing => ({
        id: `${left.id}-join-${cut}-${property}`, time: cut, property, easing: "linear", ...existing,
        value: a.length ? rightValue : leftValue,
      }));
    for (const key of merged) keys.push(key);
  }
  return keys.sort((a, b) => a.time - b.time);
}

function mergeMasks(left: TimelineClip, right: TimelineClip, cut: number): TimelineClip["masks"] | null {
  if (!left.masks || !right.masks) return left.masks === right.masks ? undefined : null;
  if (left.masks.length !== right.masks.length) return null;

  const masks = [];
  for (const [index, mask] of left.masks.entries()) {
    const continuation = right.masks[index];
    if (!equalFields(mask, continuation, MASK_KEYFRAME_FIELD)) return null;
    const a = mask.keyframes ?? [];
    const b = continuation.keyframes ?? [];
    if (!a.length && !b.length) {
      masks.push(mask);
      continue;
    }
    const leftState = maskGeometryAt(mask, cut);
    const rightState = maskGeometryAt(continuation, 0);
    if (!leftState || !rightState || !maskStatesMatch(leftState, rightState)) return null;

    const keyId = `${left.id}-join-${cut}-mask-${index}`;
    const leftKeys = hasKeysPastCut(a, cut) ? sliceMaskKeyframesForSubclip(a, 0, cut, keyId) ?? [] : a;
    const keyframes = mergeKeyframes<MaskKeyframe>(leftKeys, b, cut, maskStatesMatch, existing => ({
      id: keyId, time: cut, easing: "linear", ...existing,
      ...(a.length ? rightState : leftState),
    }));
    if (keyframes.length > MAX_MASK_KEYFRAMES) return null;
    masks.push({ ...mask, keyframes });
  }
  return masks;
}

function planJoin(left: TimelineClip, right: TimelineClip) {
  if (left.compound || right.compound || !left.sourceUri ||
      left.freezeFrameAt != null || right.freezeFrameAt != null ||
      !isFixedSpeed(left) || !isFixedSpeed(right) ||
      !Number.isFinite(left.speed) || !Number.isFinite(left.volume) ||
      (right.transition && right.transition.type !== "none") ||
      (left.audioFadeOut ?? 0) > 0 || (right.audioFadeIn ?? 0) > 0 ||
      !equalFields(left, right, SPLIT_CLIP_FIELDS, OPTIONAL_CLIP_FLAGS)) return null;

  const cut = clipTimelineDuration(left);
  if (cut <= 0 || clipTimelineDuration(right) <= 0 ||
      !within(left.timelineOffset + cut, right.timelineOffset, THROUGH_EDIT_EPSILON)) return null;

  // Reversed clips play from trimEnd to trimStart, so their shared source edge is swapped.
  const contiguous = left.isReversed
    ? within(left.trimStart, right.trimEnd, THROUGH_EDIT_EPSILON) && left.trimEnd > right.trimStart
    : within(left.trimEnd, right.trimStart, THROUGH_EDIT_EPSILON) && right.trimEnd > left.trimStart;
  if (!contiguous) return null;

  const a = left.volumeKeyframes ?? [];
  const b = right.volumeKeyframes ?? [];
  let volumeKeyframes: TimelineClip["volumeKeyframes"];
  if (a.length || b.length) {
    if (!within(evaluateVolumeAt(a, cut), evaluateVolumeAt(b, 0), KEYFRAME_TOLERANCE)) return null;
    if (a.length > MAX_VOLUME_KEYFRAMES || b.length > MAX_VOLUME_KEYFRAMES) return null;
    const leftKeys = hasKeysPastCut(a, cut) ? sliceVolumeKeyframesForSubclip(a, 0, cut) ?? [] : a;
    volumeKeyframes = mergeKeyframes(leftKeys, b, cut,
      (first, second) => within(first.volume, second.volume, KEYFRAME_TOLERANCE),
      existing => ({ time: cut, easing: "linear", ...existing, volume: 1 }));
    if (volumeKeyframes.length > MAX_VOLUME_KEYFRAMES) return null;
  }

  const keyframes = mergeTransformKeys(left, right, cut);
  const masks = mergeMasks(left, right, cut);
  return keyframes && masks !== null ? { keyframes: keyframes.length ? keyframes : undefined, volumeKeyframes, masks } : null;
}

export function canJoinThroughEdit(left: TimelineClip, right: TimelineClip): boolean {
  return planJoin(left, right) !== null;
}

export function joinTwoThroughEditClips(left: TimelineClip, right: TimelineClip): TimelineClip | null {
  const plan = planJoin(left, right);
  if (!plan) return null;
  const merged: TimelineClip = {
    ...left,
    trimStart: left.isReversed ? right.trimStart : left.trimStart,
    trimEnd: left.isReversed ? left.trimEnd : right.trimEnd,
    keyframes: plan.keyframes,
  };
  if (plan.volumeKeyframes) merged.volumeKeyframes = plan.volumeKeyframes;
  else delete merged.volumeKeyframes;
  if (plan.masks) merged.masks = plan.masks;
  if (right.audioFadeOut === undefined) delete merged.audioFadeOut;
  else merged.audioFadeOut = right.audioFadeOut;
  return merged;
}

type JoinOptions = {
  playheadTime: number;
  selectedTrackId?: string | null;
  selectedClipId?: string | null;
  selection?: TrackSelection | null;
};

type JoinResult = {
  tracks: TimelineTrack[];
  joined: boolean;
  joinedCount: number;
  trackId?: string;
  mergedClipId?: string;
  reason?: "locked" | "not-found";
};

type Pair = [left: TimelineClip, right: TimelineClip];

function chronologicalClips(track: TimelineTrack): TimelineClip[] {
  // Array.sort is stable, so equal offsets retain their order from the track.
  return [...track.clips].sort((a, b) => a.timelineOffset - b.timelineOffset);
}

function joinSelectedPairs(tracks: TimelineTrack[], selection: TrackSelection): JoinResult {
  let joinedCount = 0;
  let trackId: string | undefined;
  let mergedClipId: string | undefined;
  let hasLockedCut = false;
  const updatedTracks = tracks.map(track => {
    const ids = selection.get(track.id);
    if (!ids || ids.size < 2) return track;

    const locked = isTrackLocked(track);
    const replacements = new Map<string, TimelineClip | null>();
    let previous: TimelineClip | undefined;
    for (const clip of chronologicalClips(track)) {
      if (previous && ids.has(previous.id) && ids.has(clip.id)) {
        if (locked) {
          if (canJoinThroughEdit(previous, clip)) hasLockedCut = true;
        } else {
          const merged = joinTwoThroughEditClips(previous, clip);
          if (merged) {
            trackId ??= track.id;
            mergedClipId ??= merged.id;
            joinedCount++;
            replacements.set(merged.id, merged);
            replacements.set(clip.id, null);
            previous = merged;
            continue;
          }
        }
      }
      previous = clip;
    }
    return replacements.size ? {
      ...track,
      clips: track.clips.flatMap(clip => {
        const replacement = replacements.get(clip.id);
        return replacement === null ? [] : [replacement ?? clip];
      }),
    } : track;
  });
  return joinedCount
    ? { tracks: updatedTracks, joined: true, joinedCount, trackId, mergedClipId }
    : { tracks, joined: false, joinedCount: 0, reason: hasLockedCut ? "locked" : "not-found" };
}

export function joinThroughEdit(tracks: TimelineTrack[], options: JoinOptions): JoinResult {
  const { playheadTime, selectedTrackId, selectedClipId, selection } = options;
  if (selection && tracks.reduce((count, track) =>
    count + track.clips.filter(clip => selection.get(track.id)?.has(clip.id)).length, 0) >= 2) {
    return joinSelectedPairs(tracks, selection);
  }

  const unchanged = (reason: "locked" | "not-found"): JoinResult => ({ tracks, joined: false, joinedCount: 0, reason });
  const preferred = tracks.find(track => track.id === selectedTrackId);
  const joinPair = (track: TimelineTrack, [left, right]: Pair): JoinResult => {
    const merged = joinTwoThroughEditClips(left, right);
    if (!merged) return unchanged("not-found");
    const clips = track.clips.filter(clip => clip !== right).map(clip => clip === left ? merged : clip);
    return {
      tracks: tracks.map(row => row === track ? { ...row, clips } : row),
      joined: true,
      joinedCount: 1,
      trackId: track.id,
      mergedClipId: merged.id,
    };
  };

  if (selectedTrackId && selectedClipId) {
    if (!preferred) return unchanged("not-found");
    if (isTrackLocked(preferred)) return unchanged("locked");
    const clips = chronologicalClips(preferred);
    const index = clips.findIndex(clip => clip.id === selectedClipId);
    if (index < 0) return unchanged("not-found");

    const pairs: Pair[] = [];
    if (index + 1 < clips.length) pairs.push([clips[index], clips[index + 1]]);
    if (index > 0) pairs.push([clips[index - 1], clips[index]]);
    const joinable = pairs.filter(([left, right]) => canJoinThroughEdit(left, right));
    const nearPlayhead = joinable.filter(([, right]) => within(playheadTime, right.timelineOffset, PLAYHEAD_TOLERANCE))
      .sort((a, b) => Math.abs(playheadTime - a[1].timelineOffset) - Math.abs(playheadTime - b[1].timelineOffset));
    const pair = nearPlayhead[0] ?? joinable[0];
    return pair ? joinPair(preferred, pair) : unchanged("not-found");
  }

  let hasLockedCut = false;
  const orderedTracks = preferred ? [preferred, ...tracks.filter(track => track !== preferred)] : tracks;
  for (const track of orderedTracks) {
    const clips = chronologicalClips(track);
    for (let index = 1; index < clips.length; index++) {
      const left = clips[index - 1];
      const right = clips[index];
      if (!within(playheadTime, right.timelineOffset, PLAYHEAD_TOLERANCE) || !canJoinThroughEdit(left, right)) continue;
      if (!isTrackLocked(track)) return joinPair(track, [left, right]);
      hasLockedCut = true;
      break;
    }
  }
  return unchanged(hasLockedCut ? "locked" : "not-found");
}
