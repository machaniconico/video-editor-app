/**
 * Same-track roll trim: two adjacent clips share a cut, and moving it changes the
 * left clip's Out and the right clip's In while their outer edges stay put.
 * "Cut" values are timeline seconds; trimStart / trimEnd / duration are source seconds.
 */
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { sanitizeSpeedRamp } from "./speed-ramp";
import { clipEndTimeForEdit as timelineEnd } from "./timeline-seek";
import { collectSnapAnchors } from "./timeline-snap";
import { isTrackLocked } from "./track-lock";

export const ROLL_STEP_SECONDS = 0.5;
const MIN_KEYBOARD_ROLL_SECONDS = 1e-9;
const SNAP_DISTANCE_PX = 8;
const SNAP_MAX_SECONDS = 0.25;
/** Shortest trim in source seconds (same limit as the ordinary trim gesture). */
const MIN_TRIM_SECONDS = 0.5;
/** A split's read-back end may differ from its start by less than this, never by a microsecond. */
const SPLIT_GAP_LIMIT_SECONDS = 0.000001;

/** The grabbed handle. Facing handles of two adjacent clips resolve to the same pair. */
export type RollHandle = "trim-left" | "trim-right";

export type RollRejection = "no-neighbor" | "overlap" | "ambiguous" | "unsupported" | "invalid";

export const ROLL_REJECTION_MESSAGES: Readonly<Record<RollRejection, string>> = {
  "no-neighbor": "ロールできません: このハンドル側に隣接クリップがありません",
  overlap: "ロールできません: クリップが重なっています",
  ambiguous: "ロールできません: 隣接クリップを特定できません",
  unsupported: "ロールできません: 逆再生・静止・速度カーブは対象外です",
  invalid: "ロールできません: クリップの範囲または速度が不正です",
};

export type KeyboardRollBlockReason = RollRejection | "locked" | "limit";

export const KEYBOARD_ROLL_BLOCK_MESSAGES: Readonly<Record<Exclude<KeyboardRollBlockReason, "limit">, string>> = {
  ...ROLL_REJECTION_MESSAGES,
  locked: "トラックがロックされているためロールできません",
};

const rejectionPriority: Record<RollRejection, number> = {
  overlap: 4, unsupported: 3, ambiguous: 2, invalid: 1, "no-neighbor": 0,
};

/** An eligible cut, frozen at gesture start. */
export interface RollPair {
  trackId: string;
  /** Clip and handle the gesture started on */
  clipId: string;
  handle: RollHandle;
  left: TimelineClip;
  right: TimelineClip;
  /** Clips after the right clip; a roll must not disturb them */
  laterClips: TimelineClip[];
  /** Range the cut can move in while both clips stay within their sources */
  minCut: number;
  maxCut: number;
}

export type RollResolution = { pair: RollPair; rejection?: never } | { pair?: never; rejection: RollRejection };

/** The only three fields a roll changes. */
export interface RollProjection {
  leftTrimEnd: number;
  rightTrimStart: number;
  rightTimelineOffset: number;
}

const isPositive = (value: number) => Number.isFinite(value) && value > 0;
const isTime = (value: number) => Number.isFinite(value) && value >= 0;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Spacing of representable values around a source time. */
const sourcePrecision = (value: number) => 2 * Number.EPSILON * Math.abs(value);

/** Gap from |x| to the next larger representable number: one rounding step at x. */
function ulp(x: number): number {
  const magnitude = Math.abs(x);
  if (magnitude < 2 ** -1022) return 2 ** -1074;
  let exponent = Math.floor(Math.log2(magnitude));
  if (2 ** exponent > magnitude) exponent -= 1;
  else if (2 ** (exponent + 1) <= magnitude) exponent += 1;
  return 2 ** (exponent - 52);
}

/** The representable number next to finite `x` in the direction of `target`. */
function stepToward(x: number, target: number): number {
  const direction = Math.sign(target - x);
  // Half a step is exact below a power of two; elsewhere it ties and may round back to x.
  const half = x + (direction * ulp(x)) / 2;
  return half !== x ? half : x + direction * ulp(x);
}

/** a + b === sum + error exactly (Knuth's TwoSum). */
function twoSum(a: number, b: number): [number, number] {
  const sum = a + b;
  const bPart = sum - a;
  const aPart = sum - bPart;
  return [sum, a - aPart + (b - bPart)];
}

const SPLITTER = 2 ** 27 + 1;
const splitHalves = (x: number): [number, number] => {
  const scaled = SPLITTER * x;
  const high = scaled - (scaled - x);
  return [high, x - high];
};

/** a * b === product + error exactly (Dekker), barring overflow and underflow. */
function twoProduct(a: number, b: number): [number, number] {
  const product = a * b;
  const [aHigh, aLow] = splitHalves(a);
  const [bHigh, bLow] = splitHalves(b);
  return [product, aLow * bLow - (product - aHigh * bHigh - aLow * bHigh - aHigh * bLow)];
}

/** What a computed a / b dropped, divided by b. Zero exactly when the division is exact. */
function divisionError(a: number, b: number, quotient: number): number {
  const [product, productError] = twoProduct(quotient, b);
  // a - product is exact (the two are within a factor of two), and so is the remainder.
  return (a - product - productError) / b;
}

/** True when `b` is the representable number right after `a` in direction `direction`. */
function isNextTo(a: number, b: number, direction: number): boolean {
  const step = b - a;
  if (!(step * direction > 0)) return false;
  const middle = a + step / 2;
  return middle === a || middle === b;
}

type RollTiming = Pick<TimelineClip, "timelineOffset" | "trimStart" | "trimEnd" | "speed" | "sourceUri" | "duration" | "speedRamp">;

/**
 * The exact end of the stored values as `high + low`, with `high` the nearest
 * representable time and the sign of `low` telling which side the exact end is
 * on. `low` is 0 only when the exact end is representable. Null when the
 * residuals can't be computed (values close to overflow).
 */
function exactEnd(clip: RollTiming): { high: number; low: number } | null {
  const [span, spanError] = twoSum(clip.trimEnd, -clip.trimStart);
  const length = span / clip.speed;
  const lengthError = divisionError(span, clip.speed, length) + spanError / clip.speed;
  const [end, endError] = twoSum(clip.timelineOffset, length);
  const [high, low] = twoSum(end, endError + lengthError);
  return Number.isFinite(high) && Number.isFinite(low) ? { high, low } : null;
}

/**
 * Whether `time` is where `clip` ends: either the end as this app computes it
 * everywhere, or a representable time next to the exact end of the stored
 * values (only possible when that exact end is not itself representable, such as
 * 0.1 + 0.2 against 0.3). When the arithmetic is exact, only the exact end counts,
 * however far from zero it is.
 */
function endsAt(clip: RollTiming, time: number): boolean {
  if (time === timelineEnd(clip)) return true;
  if (sanitizeSpeedRamp(clip.speedRamp)) return false;
  const exact = exactEnd(clip);
  if (!exact) return false;
  return time === exact.high || (exact.low !== 0 && isNextTo(exact.high, time, Math.sign(exact.low)));
}

function hasUsableSpan(clip: TimelineClip): boolean {
  const end = timelineEnd(clip);
  return isPositive(clip.speed) && Number.isFinite(clip.timelineOffset) && Number.isFinite(end) && end > clip.timelineOffset;
}

/** Both pieces play one source continuously, as the two halves of a split do. */
const isSourceContinuation = (prev: RollTiming, next: RollTiming) =>
  prev.sourceUri === next.sourceUri &&
  prev.duration === next.duration &&
  prev.speed === next.speed &&
  prev.trimEnd === next.trimStart;

/**
 * True when `next` starts where `prev` ends (see `endsAt`). The one exception
 * is a split: when source times are much larger than timeline times, the end
 * read back from its stored source cut is off by more than that. It is accepted
 * only between continuous halves of one source, and only if `next`'s start
 * reproduces the stored cut exactly.
 */
function meets(prev: RollTiming, next: RollTiming): boolean {
  if (!(next.timelineOffset > prev.timelineOffset)) return false;
  if (endsAt(prev, next.timelineOffset)) return true;
  if (!isSourceContinuation(prev, next)) return false;
  const gap = Math.abs(next.timelineOffset - timelineEnd(prev));
  if (sanitizeSpeedRamp(prev.speedRamp)) {
    // Reintegrating a split ramp can shift its end by a few ulps.
    return !!sanitizeSpeedRamp(next.speedRamp) && gap <= Math.min(1e-9, 4 * ulp(next.timelineOffset));
  }
  if (prev.trimStart + (next.timelineOffset - prev.timelineOffset) * prev.speed !== prev.trimEnd) return false;
  // Coarse source times must not hide a real gap or overlap of a microsecond.
  // One step at the start allows for how a start entered as end ± 0.000001 was rounded.
  return gap + ulp(next.timelineOffset) < SPLIT_GAP_LIMIT_SECONDS;
}

// Slide uses the same boundary and float64 rules as roll, including split clips.
export { meets as rollClipsMeet, stepToward as stepTimelineTime, ulp as timelineUlp };

/**
 * Whether changing `right` into `moved` breaks its relation to `other`. The right
 * clip's end can shift by source rounding: a clip touching it must still touch,
 * and a later one must not be overlapped.
 */
function disturbs(right: TimelineClip, moved: TimelineClip, other: TimelineClip): boolean {
  if (meets(moved, other)) return false;
  return meets(right, other) || (other.timelineOffset >= timelineEnd(right) && other.timelineOffset < timelineEnd(moved));
}

function memberRejection(clip: TimelineClip): RollRejection | null {
  const { timelineOffset, trimStart, trimEnd, duration, speedCurve } = clip;
  if (![timelineOffset, trimStart, trimEnd, duration].every(isTime) || trimEnd > duration) return "invalid";
  // Written both ways so a span stored as `start + 0.5` or `end - 0.5` passes.
  if (!(trimEnd >= trimStart + MIN_TRIM_SECONDS || trimStart <= trimEnd - MIN_TRIM_SECONDS)) return "invalid";
  // A curve that is 1x everywhere changes nothing; anything else is a ramp.
  // Persisted projects are not validated: anything malformed counts as a ramp rather than throwing.
  const points: unknown = speedCurve != null && typeof speedCurve === "object" ? speedCurve.points : undefined;
  const hasRamp =
    speedCurve != null &&
    !(
      Array.isArray(points) &&
      points.every((point: unknown) => {
        if (typeof point !== "object" || point === null) return false;
        const { position, speed } = point as { position?: unknown; speed?: unknown };
        // NaN fails both comparisons, Infinity the second.
        return speed === 1 && typeof position === "number" && position >= 0 && position <= 1;
      })
    );
  if (hasRamp || sanitizeSpeedRamp(clip.speedRamp) || clip.isReversed || clip.freezeFrameAt != null) return "unsupported";
  return null;
}

/**
 * Finds the cut a handle controls. Clips are matched by where they sit on the
 * timeline, never by array order. Clip IDs may repeat across tracks.
 */
export function resolveRollPair(
  tracks: TimelineTrack[],
  trackId: string,
  clipId: string,
  handle: RollHandle,
): RollResolution {
  const matchingTracks = tracks.filter((t) => t.id === trackId);
  if (matchingTracks.length !== 1) return { rejection: "ambiguous" };
  const { clips } = matchingTracks[0];
  const isUniqueId = (id: string) => clips.filter((c) => c.id === id).length === 1;

  if (!isUniqueId(clipId)) return { rejection: "ambiguous" };
  const grabbed = clips.find((c) => c.id === clipId)!;
  if (!clips.every(hasUsableSpan)) return { rejection: "invalid" };

  const neighbors = clips.filter(
    (c) => c !== grabbed && (handle === "trim-right" ? meets(grabbed, c) : meets(c, grabbed)),
  );
  if (neighbors.length === 0) {
    const overlapped = clips.some(
      (c) => c !== grabbed && c.timelineOffset < timelineEnd(grabbed) && timelineEnd(c) > grabbed.timelineOffset,
    );
    return { rejection: overlapped ? "overlap" : "no-neighbor" };
  }
  if (neighbors.length > 1 || !isUniqueId(neighbors[0].id)) return { rejection: "ambiguous" };

  const [left, right] = handle === "trim-right" ? [grabbed, neighbors[0]] : [neighbors[0], grabbed];
  const rejection = memberRejection(left) ?? memberRejection(right);
  if (rejection) return { rejection };

  const start = left.timelineOffset;
  const end = timelineEnd(right);
  const hasThirdOverlap = clips.some((c) => {
    if (c === left || c === right) return false;
    const isBefore = timelineEnd(c) <= start || meets(c, left);
    const isAfter = c.timelineOffset >= end || meets(right, c);
    return !isBefore && !isAfter;
  });
  if (hasThirdOverlap) return { rejection: "overlap" };

  // The range is measured from the cut, the way planCut moves both edges. Where timeline
  // times are coarse, a limit is pulled toward the cut until both edges can move by the
  // full amount, so a roll to the limit never clamps one edge and not the other.
  const cut = right.timelineOffset;
  const fits = (at: number) => {
    const leftOut = left.trimEnd + (at - cut) * left.speed;
    const rightIn = right.trimStart + (at - cut) * right.speed;
    return (
      leftOut <= left.duration &&
      (leftOut >= left.trimStart + MIN_TRIM_SECONDS || left.trimStart <= leftOut - MIN_TRIM_SECONDS) &&
      rightIn >= 0 &&
      (rightIn <= right.trimEnd - MIN_TRIM_SECONDS || rightIn + MIN_TRIM_SECONDS <= right.trimEnd)
    );
  };
  const inward = (limit: number) => {
    let at = limit;
    // A handful of steps covers the rounding of the two divisions above.
    for (let i = 0; i < 8 && at !== cut && !fits(at); i++) at = stepToward(at, cut);
    return fits(at) ? at : cut;
  };
  const minCut = inward(
    Math.max(
      cut - (left.trimEnd - left.trimStart - MIN_TRIM_SECONDS) / left.speed,
      cut - right.trimStart / right.speed,
    ),
  );
  const maxCut = inward(
    Math.min(
      cut + (left.duration - left.trimEnd) / left.speed,
      cut + (right.trimEnd - right.trimStart - MIN_TRIM_SECONDS) / right.speed,
    ),
  );
  if (!Number.isFinite(minCut) || !Number.isFinite(maxCut)) return { rejection: "invalid" };

  const laterClips = clips
    .filter((c) => c !== left && c !== right && (c.timelineOffset >= end || meets(right, c)))
    .map((c) => ({ ...c }));

  return {
    pair: { trackId, clipId, handle, left: { ...left }, right: { ...right }, laterClips, minCut, maxCut },
  };
}

/**
 * Stationary snap targets for a roll: the origin, the playhead and the edges of
 * every other visible clip. The pair's own edges are left out, so the cut being
 * moved is only a target when something else sits at the same time.
 */
export function collectRollAnchors(tracks: TimelineTrack[], pair: RollPair, playhead: number): number[] {
  const others = tracks.map((t) =>
    t.id === pair.trackId
      ? { ...t, clips: t.clips.filter((c) => c.id !== pair.left.id && c.id !== pair.right.id) }
      : t,
  );
  return collectSnapAnchors(others, pair.trackId, pair.clipId, playhead);
}

/**
 * Source values for a cut already known to be in range. The right clip starts
 * exactly where the new left Out ends, so the cut never has a gap or overlap.
 * Null when the source times can't express the change.
 */
function planCut(pair: RollPair, cut: number): RollProjection | null {
  const { left, right, laterClips } = pair;
  /** How far apart on the timeline this clip's representable source times are */
  const grain = (clip: TimelineClip) => sourcePrecision(clip.trimEnd) / clip.speed;

  // If the right clip's source times are too coarse for this cut, use the
  // nearest cut they can hold, so its far end stays put. Reading the cut back
  // ends in one addition at the cut, so one step of difference is rounding.
  const rightIn = right.trimStart + (cut - right.timelineOffset) * right.speed;
  const rightCut = right.timelineOffset + (rightIn - right.trimStart) / right.speed;
  const wanted = rightCut === cut || isNextTo(cut, rightCut, Math.sign(rightCut - cut)) ? cut : rightCut;

  // Move the stored Out by the boundary delta in source seconds. Recomputing it from
  // the start would read back the rounded timeline boundary and drop source time.
  let leftTrimEnd = clamp(
    left.trimEnd + (wanted - right.timelineOffset) * left.speed,
    left.trimStart + MIN_TRIM_SECONDS,
    left.duration,
  );
  if (leftTrimEnd === left.trimEnd) return null;
  const endAt = (trimEnd: number) => timelineEnd({ ...left, trimEnd });
  let rightTimelineOffset = endAt(leftTrimEnd);
  if (!Number.isFinite(rightTimelineOffset) || rightTimelineOffset === right.timelineOffset) return null;
  let actualDelta = rightTimelineOffset - right.timelineOffset;
  let usesActualDelta = false;
  // Keep the stored source edges in step with the displayed cut. If rounding
  // crossed a source limit, look inward. A midpoint can skip every other cut.
  let at = rightTimelineOffset;
  for (let i = 0; i < 3 && at !== right.timelineOffset; i++, at = stepToward(at, right.timelineOffset)) {
    const delta = at - right.timelineOffset;
    const leftOut = left.trimEnd + delta * left.speed;
    const rightIn = right.trimStart + delta * right.speed;
    if (
      leftOut !== left.trimEnd &&
      rightIn !== right.trimStart &&
      leftOut >= left.trimStart + MIN_TRIM_SECONDS &&
      leftOut <= left.duration &&
      rightIn >= 0 &&
      rightIn <= right.trimEnd - MIN_TRIM_SECONDS &&
      endAt(leftOut) === at
    ) {
      leftTrimEnd = leftOut;
      rightTimelineOffset = at;
      actualDelta = delta;
      usesActualDelta = true;
      break;
    }
  }
  // Where timeline times are coarse, the left clip must still end after it starts.
  if (!(rightTimelineOffset > left.timelineOffset)) return null;
  // Each of the two timeline values ends in one addition at the cut: a step each.
  if (Math.abs(rightTimelineOffset - cut) > 2 * ulp(cut) + grain(left) + grain(right)) {
    return null;
  }

  const actualRightIn = right.trimStart + actualDelta * right.speed;
  const candidates = [
    ...(usesActualDelta
      ? [actualRightIn]
      : [right.trimStart + ((leftTrimEnd - left.trimEnd) / left.speed) * right.speed, actualRightIn]),
    // Computed back from a following split half, to reproduce its source cut exactly
    ...laterClips
      .filter((next) => meets(right, next))
      .map((next) => right.trimEnd - (next.timelineOffset - rightTimelineOffset) * right.speed),
  ];
  // The halves of a split keep sharing one source time when possible.
  if (isSourceContinuation(left, right)) candidates.unshift(leftTrimEnd);

  const farEnd = timelineEnd(right);
  for (const candidate of candidates) {
    const rightTrimStart = clamp(candidate, 0, right.trimEnd - MIN_TRIM_SECONDS);
    if (rightTrimStart === right.trimStart) continue;
    const moved = { ...right, trimStart: rightTrimStart, timelineOffset: rightTimelineOffset };
    const movedEnd = timelineEnd(moved);
    if (!(movedEnd > rightTimelineOffset)) continue;
    // Both ends are computed with a final addition there: a step each.
    if (Math.abs(movedEnd - farEnd) > 2 * ulp(farEnd) + grain(right)) continue;
    if (laterClips.some((next) => disturbs(right, moved, next))) continue;
    return { leftTrimEnd, rightTrimStart, rightTimelineOffset };
  }
  return null;
}

/**
 * Geometry for the current pointer position, or null when the cut is where it
 * started. `dx` is the total horizontal pointer travel in pixels. `anchors` is
 * null when snapping is off; otherwise the nearest reachable anchor within
 * min(8px, 0.25s) wins, and ties go to the earlier one.
 */
export function projectRoll({
  pair,
  dx,
  pixelsPerSecond,
  anchors,
}: {
  pair: RollPair;
  dx: number;
  pixelsPerSecond: number;
  anchors: readonly number[] | null;
}): RollProjection | null {
  if (dx === 0 || !Number.isFinite(dx) || !isPositive(pixelsPerSecond)) return null;

  const { minCut, maxCut } = pair;
  const origin = pair.right.timelineOffset;
  const delta = dx / pixelsPerSecond;
  const [moved, movedError] = twoSum(origin, delta);
  const proposed = clamp(moved, minCut, maxCut);

  if (anchors) {
    const threshold = Math.min(SNAP_DISTANCE_PX / pixelsPerSecond, SNAP_MAX_SECONDS);
    // What computing the pointer position actually rounded away (0 when exact)
    const pointerError = Math.abs(movedError) + Math.abs(divisionError(dx, pixelsPerSecond, delta));
    const proposalError = Number.isFinite(pointerError) ? pointerError : 0;
    let best: { at: number; distance: number; error: number; projection: RollProjection | null } | null = null;

    for (const at of anchors) {
      // Reachability is decided first, so an out-of-range anchor can't shadow a valid one.
      if (!Number.isFinite(at) || at < minCut || at > maxCut) continue;
      const [difference, differenceError] = twoSum(at, -proposed);
      const distance = Math.abs(difference);
      const error = Math.abs(differenceError);
      if (distance > threshold + proposalError + error) continue;
      // The pointer error shifts the two distances in opposite directions at worst.
      const margin = best ? 2 * proposalError + error + best.error : 0;
      if (best && !(distance < best.distance - margin || (distance <= best.distance + margin && at < best.at))) {
        continue;
      }
      // Snapping back onto the starting cut means "no change", not "unsnapped".
      const isOrigin = at === origin;
      const projection = isOrigin ? null : planCut(pair, at);
      // An anchor counts only if the sources can actually put the cut on it.
      if (isOrigin || (projection && endsAt({ ...pair.left, trimEnd: projection.leftTrimEnd }, at))) {
        best = { at, distance, error, projection };
      }
    }
    if (best) return best.projection;
  }

  return proposed === origin ? null : planCut(pair, proposed);
}

/** Step the nearest eligible cut without snapping. Equal distances favor the Out point. */
export function planKeyboardRoll(
  tracks: TimelineTrack[],
  trackId: string,
  clipId: string,
  deltaSeconds: number,
  playheadSeconds: number,
): { ok: true; pair: RollPair; projection: RollProjection } | { ok: false; reason: KeyboardRollBlockReason } {
  const matches = tracks.filter(track => track.id === trackId);
  if (matches.length !== 1) return { ok: false, reason: "ambiguous" };
  if (isTrackLocked(matches[0])) return { ok: false, reason: "locked" };
  if (!Number.isFinite(deltaSeconds) || deltaSeconds === 0) return { ok: false, reason: "limit" };

  const out = resolveRollPair(tracks, trackId, clipId, "trim-right");
  const start = resolveRollPair(tracks, trackId, clipId, "trim-left");
  if (!out.pair && !start.pair) {
    const reason = rejectionPriority[out.rejection] >= rejectionPriority[start.rejection]
      ? out.rejection : start.rejection;
    return { ok: false, reason };
  }

  const distance = (cut: RollPair) => Math.abs(cut.right.timelineOffset - playheadSeconds);
  const pair = start.pair && (!out.pair || (Number.isFinite(playheadSeconds) && distance(start.pair) < distance(out.pair)))
    ? start.pair : out.pair!;
  const projection = projectRoll({ pair, dx: deltaSeconds, pixelsPerSecond: 1, anchors: null });
  if (!projection || Math.abs(projection.rightTimelineOffset - pair.right.timelineOffset) < MIN_KEYBOARD_ROLL_SECONDS) {
    return { ok: false, reason: "limit" };
  }
  return { ok: true, pair, projection };
}

const FROZEN_FIELDS = ["id", "sourceUri", "duration", "trimStart", "trimEnd", "timelineOffset", "speed"] as const;

/** Whether the frozen cut is still eligible and neither clip's geometry or source changed. */
export function isRollPairCurrent(tracks: TimelineTrack[], pair: RollPair): boolean {
  const { pair: latest } = resolveRollPair(tracks, pair.trackId, pair.clipId, pair.handle);
  if (!latest) return false;
  return FROZEN_FIELDS.every(
    (key) => latest.left[key] === pair.left[key] && latest.right[key] === pair.right[key],
  );
}

/**
 * Applies a projection to the latest tracks, keeping any unrelated edits made
 * during the gesture. Returns null if the cut is no longer the one that was
 * grabbed, or the result would no longer fit the clips after it.
 */
export function applyRoll(
  tracks: TimelineTrack[],
  pair: RollPair,
  projection: RollProjection,
): TimelineTrack[] | null {
  if (!isRollPairCurrent(tracks, pair)) return null;

  // The projection may predate changes to other clips: check it against them again.
  const { clips } = tracks.find((t) => t.id === pair.trackId)!;
  const right = clips.find((c) => c.id === pair.right.id)!;
  const moved = { ...right, trimStart: projection.rightTrimStart, timelineOffset: projection.rightTimelineOffset };
  if (clips.some((c) => c.id !== pair.left.id && c.id !== right.id && disturbs(right, moved, c))) return null;

  return tracks.map((t) => {
    if (t.id !== pair.trackId) return t;
    return {
      ...t,
      clips: t.clips.map((c) => {
        if (c.id === pair.left.id) return { ...c, trimEnd: projection.leftTrimEnd };
        if (c.id === pair.right.id) {
          return { ...c, trimStart: projection.rightTrimStart, timelineOffset: projection.rightTimelineOffset };
        }
        return c;
      }),
    };
  });
}
