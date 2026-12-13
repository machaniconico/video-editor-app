/**
 * Same-track ripple trim: the dragged clip keeps its timeline start, one of its
 * source edges moves, and the clips after it on the same track follow its new end.
 * Timeline positions are timeline seconds; trimStart / trimEnd are source seconds.
 */
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { sanitizeSpeedRamp } from "./speed-ramp";
import { clipEndTimeForEdit as timelineEnd } from "./timeline-seek";
import { collectSnapAnchors, type SnapPatch } from "./timeline-snap";

const SNAP_DISTANCE_PX = 8;
const SNAP_MAX_SECONDS = 0.25;
/** Shortest trim in source seconds (same limit as the ordinary trim gesture). */
const MIN_TRIM_SECONDS = 0.5;
const MIN_CLIP_DURATION = 0.5;
/** Ceiling for `roundoff`, so that huge numbers cannot hide a real difference. */
const MAX_ROUNDOFF_SECONDS = 1e-9;

export type RippleTrimMode = "trim-left" | "trim-right";

/** Why a ripple trim cannot start. Nothing is written when blocked. */
export type RippleTrimBlock = "overlap" | "invalid" | "unsupported";

/** New geometry for every clip the gesture changes, keyed by clip id within the track. */
export type RippleTrimPatches = ReadonlyMap<string, SnapPatch>;

/** Everything a gesture needs, frozen when it starts. */
export interface RippleTrimSession {
  readonly mode: RippleTrimMode;
  readonly trackId: string;
  readonly clipId: string;
  readonly pixelsPerSecond: number;
  readonly target: Readonly<TimelineClip>;
  /** Every clip on the target track as it was at the start. */
  readonly clips: ReadonlyMap<string, Readonly<TimelineClip>>;
  /** Clips that start at or after the target's end, so they move with it. */
  readonly followerIds: readonly string[];
  /** Snap targets for the target's right end; null when snapping is off. */
  readonly anchors: readonly number[] | null;
}

const isPositive = (value: number) => Number.isFinite(value) && value > 0;

/** Move one float64 step from a nonnegative, finite source time. */
function stepSourceTime(time: number, direction: 1n | -1n): number {
  if (time === 0) return direction === 1n ? Number.MIN_VALUE : -Number.MIN_VALUE;
  const value = new Float64Array([time]);
  const bits = new BigUint64Array(value.buffer);
  bits[0] += direction;
  return value[0];
}

const hasValidSpan = (clip: TimelineClip) =>
  Number.isFinite(clip.timelineOffset) &&
  clip.timelineOffset >= 0 &&
  Number.isFinite(clip.trimStart) &&
  clip.trimStart >= 0 &&
  Number.isFinite(clip.trimEnd) &&
  clip.trimEnd > clip.trimStart &&
  isPositive(clip.speed) &&
  Number.isFinite(timelineEnd(clip)) &&
  // A span too short for its position rounds away to nothing.
  timelineEnd(clip) > clip.timelineOffset;

/**
 * How far floating point arithmetic on these operands can plausibly drift: a few
 * ulps of the largest one. There is no fixed floor, so pass only the numbers that
 * actually take part in the calculation being compared.
 */
const roundoff = (...operands: number[]) =>
  Math.min(MAX_ROUNDOFF_SECONDS, 4 * Number.EPSILON * Math.max(...operands.map(Math.abs)));

/**
 * Noise between `first`'s computed end and `second`'s start. Only these timeline
 * positions count: source times can be far larger without blurring this boundary.
 */
const boundaryRoundoff = (first: TimelineClip, second: TimelineClip) =>
  roundoff(timelineEnd(first), second.timelineOffset);

/**
 * Whether these are the two sides of a Split. It stores the source time at the cut
 * on both clips, rounded at source magnitude, so on the timeline they can miss each
 * other by more than `boundaryRoundoff`. Repeating its expression exactly proves
 * that without loosening the bound for any other pair.
 */
const isSplitBoundary = (first: TimelineClip, second: TimelineClip) =>
  !sanitizeSpeedRamp(first.speedRamp) &&
  first.sourceUri === second.sourceUri &&
  first.speed === second.speed &&
  first.trimEnd === second.trimStart &&
  first.timelineOffset < second.timelineOffset &&
  first.trimStart + (second.timelineOffset - first.timelineOffset) * first.speed === first.trimEnd &&
  // At extreme source magnitudes a single rounding step is itself a real overlap.
  Math.abs(second.timelineOffset - timelineEnd(first)) <= MAX_ROUNDOFF_SECONDS;

/** Whether `first` is over by the time `second` starts. Touching counts. */
const endsBefore = (first: TimelineClip, second: TimelineClip) =>
  timelineEnd(first) <= second.timelineOffset + boundaryRoundoff(first, second) || isSplitBoundary(first, second);

const touches = (first: TimelineClip, second: TimelineClip) =>
  Math.abs(second.timelineOffset - timelineEnd(first)) <= boundaryRoundoff(first, second) ||
  isSplitBoundary(first, second);

const hasUniqueIds = (clips: TimelineClip[]) => new Set(clips.map((c) => c.id)).size === clips.length;

/** The one track with this id, or null when it is missing or ambiguous. */
const findOnlyTrack = (tracks: TimelineTrack[], trackId: string) => {
  const matches = tracks.filter((t) => t.id === trackId);
  return matches.length === 1 ? matches[0] : null;
};

export function beginRippleTrim({
  tracks,
  trackId,
  clipId,
  mode,
  pixelsPerSecond,
  snapPlayhead,
}: {
  tracks: TimelineTrack[];
  trackId: string;
  clipId: string;
  mode: RippleTrimMode;
  pixelsPerSecond: number;
  /** Playhead position when snapping is on, null when it is off. */
  snapPlayhead: number | null;
}): { ok: true; session: RippleTrimSession } | { ok: false; reason: RippleTrimBlock } {
  const invalid = { ok: false, reason: "invalid" } as const;
  const track = findOnlyTrack(tracks, trackId);
  if (!track || !isPositive(pixelsPerSecond)) return invalid;
  const { clips } = track;
  // One unreadable span makes the order of the whole track unknown.
  if (!hasUniqueIds(clips) || !clips.every(hasValidSpan)) return invalid;
  const target = clips.find((c) => c.id === clipId);
  // A trim past the end of the source is invalid however slightly; it is not repaired here.
  if (!target || !Number.isFinite(target.duration) || target.trimEnd > target.duration) return invalid;
  if (sanitizeSpeedRamp(target.speedRamp)) return { ok: false, reason: "unsupported" };

  const others = clips.filter((c) => c !== target);
  if (others.some((c) => !endsBefore(target, c) && !endsBefore(c, target))) {
    return { ok: false, reason: "overlap" };
  }
  const followerIds = others.filter((c) => endsBefore(target, c)).map((c) => c.id);

  let anchors: number[] | null = null;
  if (snapPlayhead !== null) {
    // Followers move with the edge being snapped, so only stationary clips are targets.
    const moving = new Set(followerIds);
    const stationary = tracks.map((t) =>
      t.id === trackId ? { ...t, clips: t.clips.filter((c) => !moving.has(c.id)) } : t,
    );
    anchors = collectSnapAnchors(stationary, trackId, clipId, snapPlayhead);
  }

  return {
    ok: true,
    session: {
      mode,
      trackId,
      clipId,
      pixelsPerSecond,
      target: { ...target },
      clips: new Map(clips.map((c) => [c.id, { ...c }])),
      followerIds,
      anchors,
    },
  };
}

/**
 * Updates for the current pointer position, where `dx` is the total horizontal
 * travel in pixels since the start. Returns null when nothing would change, or
 * when any resulting position cannot be represented as a finite, ordered span.
 *
 * With snapping on, the target's new right end snaps to the nearest reachable
 * anchor within min(8px, 0.25s); ties go to the earlier anchor.
 */
/** Followers as they were at the start, in the order the gesture places them. */
const followersInOrder = (session: RippleTrimSession) =>
  session.followerIds.map((id) => session.clips.get(id)!).sort((a, b) => a.timelineOffset - b.timelineOffset);

export function computeRippleTrim(session: RippleTrimSession, dx: number): RippleTrimPatches | null {
  if (!Number.isFinite(dx) || dx === 0) return null;
  const { mode, target, pixelsPerSecond, anchors } = session;
  const { timelineOffset: start, trimStart, trimEnd, duration, speed } = target;
  const isLeft = mode === "trim-left";

  // `source` below is the source edge being dragged: In for the left handle, Out for the right.
  const original = isLeft ? trimStart : trimEnd;
  const opposite = isLeft ? trimEnd : trimStart;
  const minSourceSpan = Math.max(MIN_TRIM_SECONDS, MIN_CLIP_DURATION * speed);
  const sourceSpan = (source: number) => isLeft ? opposite - source : source - opposite;
  const meetsMinimum = (source: number) => {
    const span = sourceSpan(source);
    return span >= minSourceSpan && span / speed >= MIN_CLIP_DURATION;
  };
  let limit = isLeft ? opposite - minSourceSpan : opposite + minSourceSpan;
  // The arithmetic bound can round toward the other edge, leaving too short a span.
  while (limit >= 0 && limit <= duration && !meetsMinimum(limit)) {
    limit = stepSourceTime(limit, isLeft ? -1n : 1n);
  }
  if (!(limit >= 0 && limit <= duration)) return null;
  const min = isLeft ? 0 : limit;
  const max = isLeft ? limit : duration;
  const clamp = (value: number) => Math.max(min, Math.min(max, value));
  const endFor = (source: number) => start + sourceSpan(source) / speed;

  const requested = original + (dx / pixelsPerSecond) * speed;
  // A large drag clamps as usual, but an overflow must not be hidden by the clamp.
  if (!Number.isFinite(requested)) return null;
  let next = clamp(requested);

  if (anchors) {
    const proposedEnd = endFor(next);
    const threshold = Math.min(SNAP_DISTANCE_PX / pixelsPerSecond, SNAP_MAX_SECONDS);
    // Feasibility is decided first, from the interval the end can actually reach on the
    // timeline: source-magnitude rounding must not let an anchor past it into the ranking.
    const [lowEnd, highEnd] = isLeft ? [endFor(max), endFor(min)] : [endFor(min), endFor(max)];
    const matches: { distance: number; noise: number; anchor: number; source: number }[] = [];
    for (const anchor of anchors) {
      if (!(anchor >= lowEnd - roundoff(anchor, lowEnd) && anchor <= highEnd + roundoff(anchor, highEnd))) continue;
      const distance = Math.abs(proposedEnd - anchor);
      const noise = roundoff(anchor, proposedEnd);
      const source = isLeft ? trimEnd - (anchor - start) * speed : trimStart + (anchor - start) * speed;
      // An anchor counts only if the rounded source edge really puts the end on it: at large
      // source times the nearest representable edge can be far off and must not mask another anchor.
      const landed = endFor(clamp(source));
      if (!(Math.abs(landed - anchor) <= roundoff(anchor, landed, start))) continue;
      if (distance <= threshold + noise) matches.push({ distance, noise, anchor, source });
    }
    if (matches.length > 0) {
      const nearest = matches.reduce((best, m) => (m.distance < best.distance ? m : best));
      next = clamp(
        matches
          .filter((m) => m.distance <= nearest.distance + Math.max(m.noise, nearest.noise))
          .reduce((best, m) => (m.anchor < best.anchor ? m : best)).source,
      );
    }
  }

  if (Math.abs(next - original) <= roundoff(opposite, original, start * speed)) return null;
  const oldEnd = endFor(original);
  if (endFor(next) === oldEnd) return null;
  const targetPatch: SnapPatch = isLeft ? { trimStart: next } : { trimEnd: next };
  if (isLeft) {
    // Moving In breaks the Split boundary that excused a rounding overhang, which
    // would block every later ripple. Start exactly where the earlier side ends.
    const overhang = [...session.clips.values()].find(
      (c) => isSplitBoundary(c, target) && timelineEnd(c) > start + boundaryRoundoff(c, target),
    );
    if (overhang) targetPatch.timelineOffset = timelineEnd(overhang);
  }
  const trimmed = { ...target, ...targetPatch };
  if (!hasValidSpan(trimmed)) return null;
  const newEnd = timelineEnd(trimmed);

  const patches = new Map<string, SnapPatch>([[session.clipId, targetPatch]]);
  const followers = followersInOrder(session);
  let previous = { before: target, after: trimmed };
  for (const follower of followers) {
    // Clips that touched are placed exactly end to start, so rounding cannot turn
    // them into an overlap. Others keep their gap measured from the new end.
    const timelineOffset = touches(previous.before, follower)
      ? timelineEnd(previous.after)
      : newEnd + Math.max(0, follower.timelineOffset - oldEnd);
    const moved = { ...follower, timelineOffset };
    if (!hasValidSpan(moved)) return null;
    patches.set(follower.id, { timelineOffset });
    previous = { before: follower, after: moved };
  }
  return patches;
}

/**
 * Whether the target track still has the layout the session was computed from.
 * Edits that do not affect geometry (volume, name, other tracks...) are fine.
 *
 * A clip's source matters only where it decides a Split boundary. When another
 * clip is relinked, the session stays current only if every decision the gesture
 * relies on comes out the same: whether that clip follows the target, whether it
 * overlaps it, and whether it touches its neighbour in the follower chain.
 */
export function isRippleTrimCurrent(tracks: TimelineTrack[], session: RippleTrimSession): boolean {
  const track = findOnlyTrack(tracks, session.trackId);
  if (!track || track.clips.length !== session.clips.size || !hasUniqueIds(track.clips)) return false;
  const geometryKept = track.clips.every((clip) => {
    const was = session.clips.get(clip.id);
    if (!was) return false;
    if (
      clip.timelineOffset !== was.timelineOffset ||
      clip.trimStart !== was.trimStart ||
      clip.trimEnd !== was.trimEnd ||
      clip.speed !== was.speed ||
      timelineEnd(clip) !== timelineEnd(was) ||
      Boolean(sanitizeSpeedRamp(clip.speedRamp)) !== Boolean(sanitizeSpeedRamp(was.speedRamp))
    ) {
      return false;
    }
    return clip.id !== session.clipId || (clip.duration === was.duration && clip.sourceUri === was.sourceUri);
  });
  if (!geometryKept) return false;

  const relinked = new Set(
    track.clips.filter((c) => c.sourceUri !== session.clips.get(c.id)!.sourceUri).map((c) => c.id),
  );
  if (relinked.size === 0) return true;
  const latest = new Map(track.clips.map((c) => [c.id, c]));

  // The target itself is unchanged (checked above), so only the other side of each pair can differ.
  const { target } = session;
  for (const id of relinked) {
    const was = session.clips.get(id)!;
    const now = latest.get(id)!;
    // Together these decide membership, the overlap block and the Split overhang of the left handle.
    if (endsBefore(target, now) !== endsBefore(target, was) || endsBefore(now, target) !== endsBefore(was, target)) {
      return false;
    }
  }
  let previousId = session.clipId;
  for (const follower of followersInOrder(session)) {
    if (
      (relinked.has(previousId) || relinked.has(follower.id)) &&
      touches(session.clips.get(previousId)!, follower) !== touches(latest.get(previousId)!, latest.get(follower.id)!)
    ) {
      return false;
    }
    previousId = follower.id;
  }
  return true;
}

/** Applies the previewed updates to the latest tracks, or returns null if they no longer fit. */
export function applyRippleTrim(
  tracks: TimelineTrack[],
  session: RippleTrimSession,
  patches: RippleTrimPatches,
): TimelineTrack[] | null {
  if (!isRippleTrimCurrent(tracks, session)) return null;
  return tracks.map((track) => {
    if (track.id !== session.trackId) return track;
    return {
      ...track,
      clips: track.clips.map((clip) => {
        const patch = patches.get(clip.id);
        return patch ? { ...clip, ...patch } : clip;
      }),
    };
  });
}
