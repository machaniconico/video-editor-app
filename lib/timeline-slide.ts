/**
 * Same-track slide: move a clip without changing its source range. Its two
 * neighbours, when touching, absorb the same timeline delta at their inside edges.
 */
import { isTrackLocked } from "./track-lock";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { sanitizeSpeedRamp } from "./speed-ramp";
import { rollClipsMeet, stepTimelineTime, timelineUlp } from "./timeline-roll";
import { clipEndTimeForEdit as endOf, MAX_TIMELINE_SECONDS } from "./timeline-seek";
import { collectSnapAnchors, type SnapPatch } from "./timeline-snap";

/** Timeline seconds moved by one coarse keyboard step. */
export const SLIDE_STEP_SECONDS = 0.5;

const MIN_TRIM_SECONDS = 0.5;
const MIN_NORMAL = 2 ** -1022;
const SNAP_DISTANCE_PX = 8;
const SNAP_MAX_SECONDS = 0.25;
const MIN_KEYBOARD_SLIDE_SECONDS = 1e-9;

type SlideClip = Readonly<Pick<TimelineClip, "id" | "sourceUri" | "duration" | "trimStart" | "trimEnd" | "speed" | "timelineOffset" | "speedRamp">>;

export type SlideBlockReason = "invalid" | "locked" | "overlap" | "unsupported";

export const SLIDE_BLOCK_MESSAGES: Readonly<Record<SlideBlockReason, string>> = {
  locked: "トラックがロックされているためスライドできません",
  overlap: "クリップが重なっているためスライドできません",
  unsupported: "逆再生・静止・速度カーブのあるクリップはスライドできません",
  invalid: "クリップの範囲または速度が不正なためスライドできません",
};

/** Geometry and source bounds frozen at the start of a slide. */
export interface SlideSession {
  readonly trackId: string;
  readonly trackType: TimelineTrack["type"];
  readonly clips: ReadonlyMap<string, SlideClip>;
  readonly target: SlideClip;
  readonly before?: SlideClip;
  readonly after?: SlideClip;
  readonly left?: SlideClip;
  readonly right?: SlideClip;
  readonly afterRight?: SlideClip;
}

/** All timing changes for one projection, scoped to the session's track. */
export type SlidePatches = ReadonlyMap<string, Readonly<SnapPatch>>;

export interface SlideCommand {
  readonly session: SlideSession;
  /** The target's offset from a valid projection; revalidated before committing. */
  readonly timelineOffset: number;
}

const isTime = (time: number) => Number.isFinite(time) && (time === 0 || time >= MIN_NORMAL);
const lengthOf = (clip: SlideClip) => (clip.trimEnd - clip.trimStart) / clip.speed;
const roundoff = (time: number) => Math.min(1e-9, 4 * timelineUlp(time));
const hasSpan = (clip: SlideClip) => {
  const length = lengthOf(clip);
  const end = endOf(clip);
  return length >= MIN_NORMAL && isTime(clip.timelineOffset) && Number.isFinite(end) && end > clip.timelineOffset;
};

const validClip = (clip: SlideClip) =>
  [clip.timelineOffset, clip.trimStart, clip.trimEnd, clip.duration, clip.speed].every(isTime) &&
  clip.speed > 0 && clip.trimEnd <= clip.duration && hasSpan(clip);

function supportsSlide(clip: TimelineClip): boolean {
  if (clip.isReversed || clip.freezeFrameAt != null || sanitizeSpeedRamp(clip.speedRamp)) return false;
  const curve: unknown = clip.speedCurve;
  if (curve == null) return true;
  if (typeof curve !== "object" || !("points" in curve) || !Array.isArray(curve.points)) return false;
  return curve.points.every((point: unknown) => {
    if (typeof point !== "object" || point === null) return false;
    const { position, speed } = point as { position?: unknown; speed?: unknown };
    return speed === 1 && typeof position === "number" && position >= 0 && position <= 1;
  });
}

function freezeClip({ id, sourceUri, duration, trimStart, trimEnd, speed, timelineOffset, speedRamp }: TimelineClip): SlideClip {
  return { id, sourceUri, duration, trimStart, trimEnd, speed, timelineOffset, speedRamp };
}

/**
 * Resolve participants by timeline order, independent of array order. Gaps
 * provide movement limits; only clips that share a cut are trimmed.
 */
export function beginSlide(
  tracks: readonly TimelineTrack[],
  trackId: string,
  clipId: string,
): { ok: true; session: SlideSession } | { ok: false; reason: SlideBlockReason } {
  const matches = tracks.filter((track) => track.id === trackId);
  if (matches.length !== 1) return { ok: false, reason: "invalid" };
  const track = matches[0];
  if (isTrackLocked(track)) return { ok: false, reason: "locked" };
  const clips = new Map(track.clips.map((clip) => [clip.id, freezeClip(clip)]));
  const target = clips.get(clipId);
  if (!target || clips.size !== track.clips.length || !track.clips.every(validClip)) {
    return { ok: false, reason: "invalid" };
  }

  const ordered = [...clips.values()].sort((a, b) => a.timelineOffset - b.timelineOffset);
  const index = ordered.indexOf(target);
  const before = ordered[index - 1];
  const after = ordered[index + 1];
  const left = before && rollClipsMeet(before, target) ? before : undefined;
  const right = after && rollClipsMeet(target, after) ? after : undefined;
  const first = left ? index - 1 : index;
  const last = right ? index + 1 : index;
  // A clip further back can overhang the entire immediate predecessor.
  for (let i = 0; i <= last; i++) {
    const start = i < first ? first : i + 1;
    for (let j = start; j < ordered.length; j++) {
      if (ordered[j].timelineOffset >= endOf(ordered[i])) break;
      if (!rollClipsMeet(ordered[i], ordered[j]) || j !== i + 1) return { ok: false, reason: "overlap" };
    }
  }
  const edited = new Set([left?.id, clipId, right?.id]);
  if (track.clips.some((clip) => edited.has(clip.id) && !supportsSlide(clip))) {
    return { ok: false, reason: "unsupported" };
  }
  return { ok: true, session: { trackId, trackType: track.type, clips, target, before, after, left, right, afterRight: right ? ordered[index + 2] : undefined } };
}

/** A slide remains valid while its track's source geometry and eligibility stay the same. */
export function isSlideCurrent(tracks: TimelineTrack[], session: SlideSession): boolean {
  const latest = beginSlide(tracks, session.trackId, session.target.id);
  if (!latest.ok || latest.session.trackType !== session.trackType || latest.session.clips.size !== session.clips.size) return false;
  for (const [id, clip] of latest.session.clips) {
    const original = session.clips.get(id);
    if (!original || (Object.keys(clip) as (keyof SlideClip)[]).some((key) => clip[key] !== original[key])) return false;
  }
  return true;
}

/** Preserve an already-short neighbour, allowing only edits that lengthen it. */
const minimumSpan = (clip: SlideClip) => Math.min(MIN_TRIM_SECONDS, clip.trimEnd - clip.trimStart);

const fitsSource = (clip: SlideClip, original: SlideClip) =>
  validClip(clip) && clip.trimEnd - clip.trimStart >= minimumSpan(original);

const endsBefore = (clip: SlideClip, next: SlideClip) =>
  endOf(clip) <= next.timelineOffset || rollClipsMeet(clip, next);

/** Solve the right In against the realized cut and the original far edge. */
function trimRightAt(right: SlideClip, timelineOffset: number, delta: number): SlideClip | null {
  const requestedIn = right.trimStart + delta * right.speed;
  if (!Number.isFinite(requestedIn) || requestedIn === right.trimStart) return null;
  const farEnd = endOf(right);
  const trimmed = { ...right, trimStart: requestedIn, timelineOffset };
  const direction = Math.sign(delta);
  const fits = () => endOf(trimmed) === farEnd &&
    Math.sign(trimmed.trimStart - right.trimStart) === direction && fitsSource(trimmed, right);
  if (fits()) return trimmed;

  // Invert the span at the stored cut. The original shared delta can be
  // many source ULPs off, especially when the two cuts have different scales.
  trimmed.trimStart = Math.max(0, Math.min(
    right.trimEnd - minimumSpan(right),
    right.trimEnd - (farEnd - timelineOffset) * right.speed,
  ));
  for (let i = 0; i < 4; i++) {
    if (fits()) return trimmed;
    if (endOf(trimmed) === farEnd) break;
    const toward = endOf(trimmed) < farEnd ? -Infinity : Infinity;
    trimmed.trimStart = stepTimelineTime(trimmed.trimStart, toward);
  }
  return null;
}

function planSlide(session: SlideSession, timelineOffset: number): SlidePatches | null {
  const { target, left, right, before, after, afterRight } = session;
  const delta = timelineOffset - target.timelineOffset;
  if (!Number.isFinite(delta) || Math.abs(delta) < MIN_NORMAL) return null;
  const moved = { ...target, timelineOffset };
  if (!hasSpan(moved)) return null;
  const patches = new Map<string, SnapPatch>([[target.id, { timelineOffset }]]);

  if (left) {
    // Start with the stored Out, preserving any source fraction hidden by a coarse cut.
    const trimmed = { ...left, trimEnd: left.trimEnd + delta * left.speed };
    if (trimmed.trimEnd === left.trimEnd || !fitsSource(trimmed, left)) return null;
    if (!rollClipsMeet(trimmed, moved)) {
      // A cut rounded at the original offset may no longer meet after a move
      // to a finer timeline grid. Rebuild the Out from the realized cut.
      trimmed.trimEnd = left.trimStart + (timelineOffset - left.timelineOffset) * left.speed;
      if (Math.sign(trimmed.trimEnd - left.trimEnd) !== Math.sign(delta) ||
        !fitsSource(trimmed, left) || !rollClipsMeet(trimmed, moved)) return null;
    }
    patches.set(left.id, { trimEnd: trimmed.trimEnd });
  } else if (before && !endsBefore(before, moved)) {
    return null;
  }

  if (right) {
    const shifted = right.timelineOffset + delta;
    const cut = endOf(moved);
    // Translating a rounded cut back toward zero can expose error from its
    // original magnitude. Rebuild the cut if the discrepancy is only roundoff.
    const rightOffset = Math.abs(shifted - cut) <= roundoff(right.timelineOffset) ? cut : shifted;
    if (Math.sign(rightOffset - right.timelineOffset) !== Math.sign(delta)) return null;
    const trimmed = trimRightAt(right, rightOffset, delta);
    if (!trimmed || !rollClipsMeet(moved, trimmed)) return null;
    if (afterRight && (!endsBefore(trimmed, afterRight) ||
      (rollClipsMeet(right, afterRight) && !rollClipsMeet(trimmed, afterRight)))) return null;
    patches.set(right.id, { trimStart: trimmed.trimStart, timelineOffset: rightOffset });
  } else if (after ? !endsBefore(moved, after) : endOf(moved) > Math.max(endOf(target), MAX_TIMELINE_SECONDS)) {
    return null;
  }
  return patches;
}

/** Stationary edges, the playhead and the origin are slide snap anchors. */
export function collectSlideAnchors(tracks: TimelineTrack[], session: SlideSession, playhead: number): number[] {
  const { trackId, target, left, right } = session;
  const stationary = tracks.map((track) => track.id === trackId
    ? { ...track, clips: track.clips.filter(({ id }) => id !== left?.id && id !== right?.id) }
    : track);
  return collectSnapAnchors(stationary, trackId, target.id, playhead);
}

/**
 * Project a total drag in timeline seconds. Clamp one shared delta before
 * moving any edge, then check the actual stored values for source bounds,
 * ordered spans, and adjacency. A move too small to store atomically is a no-op.
 */
export function projectSlide(
  session: SlideSession,
  timelineDelta: number,
  snap?: { readonly anchors: readonly number[]; readonly pixelsPerSecond: number },
): SlidePatches | null {
  if (!Number.isFinite(timelineDelta) || Math.abs(timelineDelta) < MIN_NORMAL) return null;
  const { left, right, before, after, target } = session;
  const origin = target.timelineOffset;
  const targetEnd = endOf(target);
  const min = Math.max(
    left ? origin - (left.trimEnd - left.trimStart - minimumSpan(left)) / left.speed : before ? endOf(before) : 0,
    right ? origin - right.trimStart / right.speed : 0,
  );
  const max = Math.min(
    left ? origin + (left.duration - left.trimEnd) / left.speed : Infinity,
    right ? origin + (right.trimEnd - right.trimStart - minimumSpan(right)) / right.speed
      : Math.max(targetEnd, after?.timelineOffset ?? MAX_TIMELINE_SECONDS) - lengthOf(target),
  );
  // A rounded boundary can put the computed bound on the wrong side of the
  // starting position; the gesture must never move in the opposite direction.
  const lower = Math.min(min, origin);
  const upper = Math.max(max, origin);
  const proposed = Math.max(lower, Math.min(upper, origin + timelineDelta));
  if (!Number.isFinite(proposed) || proposed === origin) return null;

  if (snap && Number.isFinite(snap.pixelsPerSecond) && snap.pixelsPerSecond > 0) {
    const threshold = Math.min(SNAP_DISTANCE_PX / snap.pixelsPerSecond, SNAP_MAX_SECONDS);
    const proposedEnd = proposed + lengthOf(target);
    let best: { distance: number; at: number; patches: SlidePatches | null } | undefined;
    for (const anchor of snap.anchors) {
      if (!isTime(anchor)) continue;
      for (const edge of ["start", "end"] as const) {
        const at = edge === "start" ? anchor : anchor - lengthOf(target);
        const distance = Math.abs(anchor - (edge === "start" ? proposed : proposedEnd));
        if (at < lower || at > upper || distance > threshold ||
          (edge === "end" && at + lengthOf(target) !== anchor) ||
          (best && (distance > best.distance || (distance === best.distance && at >= best.at)))) continue;
        const patches = planSlide(session, at);
        if (patches || at === origin) best = { distance, at, patches };
      }
    }
    if (best) return best.patches;
  }

  // At an inclusive limit the division and addition can round outwards. Try
  // neighbouring representable positions toward the starting cut.
  let at = proposed;
  for (let i = 0; i < 8 && at !== origin; i++, at = stepTimelineTime(at, origin)) {
    const patches = planSlide(session, at);
    if (patches) return patches;
  }
  // Like roll, check the cuts the source-time grids can express. At a coarse
  // source time that cut can be many timeline steps away from the pointer.
  const delta = proposed - origin;
  const candidates: number[] = [];
  if (left) {
    const trimEnd = left.trimEnd + delta * left.speed;
    if (Number.isFinite(trimEnd) && trimEnd !== left.trimEnd) {
      candidates.push(
        endOf({ ...left, trimEnd }),
        endOf({ ...left, trimEnd: stepTimelineTime(trimEnd, left.trimEnd) }),
      );
    }
  }
  if (right) {
    const trimStart = right.trimStart + delta * right.speed;
    if (Number.isFinite(trimStart) && trimStart !== right.trimStart) {
      const inward = stepTimelineTime(trimStart, right.trimStart);
      candidates.push(
        origin + (trimStart - right.trimStart) / right.speed,
        origin + (inward - right.trimStart) / right.speed,
      );
    }
  }
  for (const candidate of candidates.sort((a, b) => Math.abs(a - proposed) - Math.abs(b - proposed))) {
    if (candidate < lower || candidate > upper || Math.sign(candidate - origin) !== Math.sign(delta)) continue;
    const patches = planSlide(session, candidate);
    if (patches) return patches;
  }

  // Feasibility has holes where the source grids miss a cut. Probe inward
  // in powers of two from the proposed cut, then toward the origin. Once a
  // probe succeeds, bisect toward the preceding rejected cut.
  let rejected = proposed;
  for (let exponent = 52; exponent >= -50; exponent--) {
    const candidate = exponent > 0
      ? proposed - delta * 2 ** -exponent
      : origin + delta * 2 ** (exponent - 2);
    if (candidate === rejected || candidate === origin) continue;
    let patches = planSlide(session, candidate);
    if (!patches) {
      rejected = candidate;
      continue;
    }
    let accepted = candidate;
    for (let i = 0; i < 52; i++) {
      const midpoint = accepted + (rejected - accepted) / 2;
      if (midpoint === accepted || midpoint === rejected) break;
      const projection = planSlide(session, midpoint);
      if (projection) {
        accepted = midpoint;
        patches = projection;
      } else {
        rejected = midpoint;
      }
    }
    return patches;
  }
  return null;
}

/** Plan an unsnapped keyboard step, ignoring sub-nanosecond moves at a limit. */
export function planKeyboardSlide(
  tracks: readonly TimelineTrack[],
  trackId: string,
  clipId: string,
  deltaSeconds: number,
): { ok: true; command: SlideCommand } | { ok: false; reason: SlideBlockReason | "limit" } {
  const started = beginSlide(tracks, trackId, clipId);
  if (!started.ok) return started;

  const { session } = started;
  const timelineOffset = projectSlide(session, deltaSeconds)?.get(clipId)?.timelineOffset;
  if (timelineOffset === undefined ||
    Math.abs(timelineOffset - session.target.timelineOffset) < MIN_KEYBOARD_SLIDE_SECONDS) {
    return { ok: false, reason: "limit" };
  }
  return { ok: true, command: { session, timelineOffset } };
}

/** Apply the projected position to the latest tracks. Stale and no-op commands preserve identity. */
export function applySlide(tracks: TimelineTrack[], { session, timelineOffset }: SlideCommand): TimelineTrack[] {
  if (!isSlideCurrent(tracks, session)) return tracks;
  const patches = planSlide(session, timelineOffset);
  if (!patches) return tracks;
  return tracks.map((track) => track.id !== session.trackId ? track : {
    ...track,
    clips: track.clips.map((clip) => {
      const patch = patches.get(clip.id);
      return patch ? { ...clip, ...patch } : clip;
    }),
  });
}
