/**
 * Slip editing: move the source range a clip uses without moving the clip on the timeline.
 * trimStart / trimEnd / duration are source seconds; timelineOffset is timeline seconds.
 */
import { isTrackLocked } from "./track-lock";
import type { TimelineClip, TimelineTrack, TrackType } from "./editor-context";
import { sanitizeSpeedRamp } from "./speed-ramp";

/** Source seconds moved by one press of the earlier / later controls. */
export const SLIP_STEP_SECONDS = 0.5;
/**
 * Rounding allowed in a slipped span, both in source seconds and in the timeline
 * duration it projects to: the smaller of a fraction of the length and a fixed amount.
 */
const LENGTH_TOLERANCE_RATIO = 1e-6;
const LENGTH_TOLERANCE_MAX_SECONDS = 1e-9;

const lengthTolerance = (length: number) => Math.min(length * LENGTH_TOLERANCE_RATIO, LENGTH_TOLERANCE_MAX_SECONDS);

/**
 * a − b as an unevaluated sum hi + lo equal to the exact difference (Knuth's TwoSum),
 * so a rounded subtraction cannot hide a change in the span.
 */
function exactDifference(a: number, b: number): [number, number] {
  const hi = a - b;
  const bVirtual = a - hi;
  const aVirtual = hi + bVirtual;
  const lo = (a - aVirtual) + (bVirtual - b);
  return [hi, lo];
}

/** Gap from a positive finite x to the next larger representable number. */
function ulp(x: number): number {
  if (x < 2 ** -1022) return 2 ** -1074;
  let exponent = Math.floor(Math.log2(x));
  // Math.log2 can round across a power of two; correct it so 2**exponent <= x < 2**(exponent + 1).
  if (2 ** exponent > x) exponent -= 1;
  else if (2 ** (exponent + 1) <= x) exponent += 1;
  return 2 ** (exponent - 52);
}

/** The representable value immediately below a positive finite source time. */
function previousTime(time: number): number {
  const step = ulp(time);
  const halfStep = time - step / 2;
  return halfStep < time ? halfStep : time - step;
}

/** (end − start) − (trimEnd − trimStart) evaluated without losing the residuals of either span. */
function spanDrift(start: number, end: number, trimStart: number, trimEnd: number): number {
  const [newHi, newLo] = exactDifference(end, start);
  const [oldHi, oldLo] = exactDifference(trimEnd, trimStart);
  const [hi, lo] = exactDifference(newHi, oldHi);
  return hi + (lo + (newLo - oldLo));
}

/** How long a span of source seconds lasts on the timeline, as the timeline and renderer compute it. */
const timelineDuration = (trimStart: number, trimEnd: number, speed: number) => (trimEnd - trimStart) / speed;

/** A constant curve leaves the clip speed alone only when every point is a normalized speed-1 point. */
function isInactiveConstantCurve(curve: unknown): boolean {
  if (typeof curve !== "object" || curve === null) return false;
  const { name, points } = curve as { name?: unknown; points?: unknown };
  return (
    name === "constant" &&
    Array.isArray(points) &&
    points.length > 0 &&
    points.every(
      (p: unknown) =>
        typeof p === "object" &&
        p !== null &&
        typeof (p as { position?: unknown }).position === "number" &&
        (p as { position: number }).position >= 0 &&
        (p as { position: number }).position <= 1 &&
        (p as { speed?: unknown }).speed === 1,
    )
  );
}

export type SlipBlockReason =
  | "locked"
  | "missing"
  | "no-source"
  | "reversed"
  | "freeze"
  | "speed-ramp"
  | "invalid"
  | "linked-audio";

export const SLIP_BLOCK_MESSAGES: Readonly<Record<SlipBlockReason, string>> = {
  locked: "トラックのロックを解除してください",
  missing: "クリップをタップして選択してください",
  "no-source": "素材がないため対象外です",
  reversed: "逆再生のクリップは対象外です",
  freeze: "静止フレームのクリップは対象外です",
  "speed-ramp": "速度ランプのクリップは対象外です",
  invalid: "素材の長さ・範囲が不正なため対象外です",
  "linked-audio": "映像の音量用です。映像側をスリップしてください",
};

/** The target and everything its slip depends on, frozen when a gesture starts. */
export interface SlipSnapshot {
  trackId: string;
  clipId: string;
  trackType: TrackType;
  sourceUri: string;
  duration: number;
  trimStart: number;
  trimEnd: number;
  speed: number;
  timelineOffset: number;
}

export type SlipRange = Pick<TimelineClip, "trimStart" | "trimEnd">;

export interface SlipCommand {
  snapshot: SlipSnapshot;
  /** Requested movement in source seconds, before clamping to the media. */
  sourceDelta: number;
}

/** A seek the preview owes after a slip, so the timeline playhead stays where it is. */
export interface SlipSeek {
  snapshot: SlipSnapshot;
  range: SlipRange;
  sourceTime: number;
  timelineTime: number;
}

/** The clip identified by both ids, or null when there is none or the pair is ambiguous. */
function findTarget(tracks: TimelineTrack[], trackId: string, clipId: string) {
  const matches = tracks
    .filter((track) => track.id === trackId)
    .flatMap((track) => track.clips.filter((clip) => clip.id === clipId).map((clip) => ({ track, clip })));
  return matches.length === 1 ? matches[0] : null;
}

/**
 * The first audio track's clips that share a video source only control that video's
 * volume (see lib/render-plan/build.ts); their own source range is not used.
 */
function isVideoVolumeController(
  tracks: TimelineTrack[],
  track: TimelineTrack,
  clip: TimelineClip,
  fallbackVideoUri: string,
): boolean {
  if (track !== tracks.find((t) => t.type === "audio")) return false;
  const videoTracks = tracks.filter((t) => t.type === "video" && t.clips.length > 0);
  if (videoTracks.length === 0) return clip.sourceUri === fallbackVideoUri;
  return videoTracks.some((t) => t.clips.some((c) => c.sourceUri === clip.sourceUri));
}

/**
 * The selected clip when clip IDs can repeat across tracks: the one on the remembered
 * track, else the only track holding that ID. Null when the pair cannot be resolved.
 */
export function resolveSelectedClip(
  tracks: TimelineTrack[],
  clipId: string | null | undefined,
  trackId: string | null | undefined,
): { track: TimelineTrack; clip: TimelineClip } | null {
  if (!clipId) return null;
  const holders = tracks.filter((t) => t.clips.some((c) => c.id === clipId));
  const track = holders.find((t) => t.id === trackId) ?? (holders.length === 1 ? holders[0] : undefined);
  const clip = track?.clips.find((c) => c.id === clipId);
  return track && clip ? { track, clip } : null;
}

/** Why the clip cannot be slipped, or null when it can. */
export function getSlipBlockReason(
  tracks: TimelineTrack[],
  trackId: string,
  clipId: string,
  fallbackVideoUri = "",
): SlipBlockReason | null {
  const target = findTarget(tracks, trackId, clipId);
  if (!target) return "missing";
  if (isTrackLocked(target.track)) return "locked";
  const { track, clip } = target;
  // Stored projects are not validated, so the URI may not even be a string.
  if (typeof clip.sourceUri !== "string" || !clip.sourceUri.trim()) return "no-source";
  if (clip.isReversed) return "reversed";
  // 0 is a real freeze position, so test for presence rather than truthiness.
  if (clip.freezeFrameAt != null) return "freeze";
  // Only an absent or well-formed constant curve is inactive; anything else, including malformed data, counts as a ramp.
  if (sanitizeSpeedRamp(clip.speedRamp) || (clip.speedCurve != null && !isInactiveConstantCurve(clip.speedCurve))) {
    return "speed-ramp";
  }
  const { duration, trimStart, trimEnd, speed, timelineOffset } = clip;
  if (
    ![duration, trimStart, trimEnd, speed, timelineOffset].every(Number.isFinite) ||
    speed <= 0 ||
    timelineOffset < 0 ||
    trimStart < 0 ||
    trimEnd <= trimStart ||
    trimEnd > duration
  ) {
    return "invalid";
  }
  // The clip must occupy a finite, positive stretch of the timeline (a tiny speed can overflow it),
  // and its end must be representable after its start rather than rounding back onto it.
  const length = timelineDuration(trimStart, trimEnd, speed);
  const end = timelineOffset + length;
  if (!(length > 0) || !Number.isFinite(length) || !Number.isFinite(end) || !(end > timelineOffset)) return "invalid";
  if (isVideoVolumeController(tracks, track, clip, fallbackVideoUri)) return "linked-audio";
  return null;
}

export function captureSlip(
  tracks: TimelineTrack[],
  trackId: string,
  clipId: string,
  fallbackVideoUri = "",
): SlipSnapshot | null {
  if (getSlipBlockReason(tracks, trackId, clipId, fallbackVideoUri) !== null) return null;
  const { track, clip } = findTarget(tracks, trackId, clipId)!;
  const { sourceUri, duration, trimStart, trimEnd, speed, timelineOffset } = clip;
  return { trackId, clipId, trackType: track.type, sourceUri, duration, trimStart, trimEnd, speed, timelineOffset };
}

/** True while the target still exists, is eligible, and has the frozen source and geometry. */
export function isSlipCurrent(tracks: TimelineTrack[], snapshot: SlipSnapshot, fallbackVideoUri = ""): boolean {
  const current = captureSlip(tracks, snapshot.trackId, snapshot.clipId, fallbackVideoUri);
  return !!current && (Object.keys(snapshot) as (keyof SlipSnapshot)[]).every((k) => current[k] === snapshot[k]);
}

/** Horizontal pointer travel to source seconds. */
export function slipDeltaFromDrag(dx: number, pixelsPerSecond: number, speed: number): number {
  return pixelsPerSecond > 0 ? (dx / pixelsPerSecond) * speed : Number.NaN;
}

/**
 * Both edges moved by one delta clamped to [-trimStart, duration - trimEnd].
 * The source span may shrink by rounding within tolerance, and the projected
 * timeline end must stay fixed. Returns null if no qualifying move is found.
 */
export function slipRange(snapshot: SlipSnapshot, sourceDelta: number): SlipRange | null {
  const { trimStart, trimEnd, duration, speed, timelineOffset } = snapshot;
  if (!Number.isFinite(sourceDelta)) return null;
  const upper = Math.max(0, duration - trimEnd);
  const move = Math.max(-trimStart, Math.min(upper, sourceDelta));
  // Any representable move counts; the gesture layer already has its own drag threshold.
  if (!Number.isFinite(move) || move === 0) return null;
  const start = Math.max(0, trimStart + move);
  // Land exactly on the end of the media rather than a rounding error away from it.
  const end = move === upper ? duration : Math.min(duration, trimEnd + move);
  if (!(end > 0)) return null;
  const before = timelineDuration(trimStart, trimEnd, speed);
  const timelineEnd = timelineOffset + before;
  if (!Number.isFinite(timelineEnd) || !(timelineEnd > timelineOffset)) return null;
  const sourceTolerance = lengthTolerance(trimEnd - trimStart);
  const timelineTolerance = lengthTolerance(before);
  const fits = (inPoint: number, outPoint: number) => {
    if (inPoint === trimStart || outPoint === trimEnd || !(outPoint > inPoint) || outPoint > duration) return false;
    // Compare the exact spans because rounded subtraction can hide source drift.
    const drift = spanDrift(inPoint, outPoint, trimStart, trimEnd);
    const after = timelineDuration(inPoint, outPoint, speed);
    return (
      drift <= 0 &&
      drift >= -sourceTolerance &&
      Math.abs(after - before) <= timelineTolerance &&
      timelineOffset + after === timelineEnd
    );
  };
  if (fits(start, end)) return { trimStart: start, trimEnd: end };

  // A single source rounding step can cross a timeline rounding boundary. Try
  // correcting the Out first, unless it is pinned to the media end.
  const grew = spanDrift(start, end, trimStart, trimEnd) > 0;
  if (move !== upper) {
    const out = grew ? previousTime(end) : end + ulp(end);
    if (fits(start, out)) return { trimStart: start, trimEnd: out };
  }
  if (start > 0) {
    const inPoint = grew ? start + ulp(start) : previousTime(start);
    if (fits(inPoint, end)) return { trimStart: inPoint, trimEnd: end };
  }
  return null;
}

/**
 * Applies a slip to the latest tracks, changing only the target's trimStart / trimEnd.
 * Returns the same array when the command is stale, ineligible or a no-op.
 */
export function applySlip(tracks: TimelineTrack[], command: SlipCommand, fallbackVideoUri = ""): TimelineTrack[] {
  const { snapshot, sourceDelta } = command;
  if (!isSlipCurrent(tracks, snapshot, fallbackVideoUri)) return tracks;
  const range = slipRange(snapshot, sourceDelta);
  if (!range) return tracks;
  return tracks.map((track) =>
    track.id !== snapshot.trackId
      ? track
      : { ...track, clips: track.clips.map((c) => (c.id === snapshot.clipId ? { ...c, ...range } : c)) },
  );
}

/** What the editor preview player is showing when a slip is committed. */
export interface SlipPreviewState {
  /** Video clip the player is in; null / unknown means the first clip of the track. */
  activeClipId?: string | null;
  /** Source loaded in the preview player; omitted when it is not known. */
  playerSourceUri?: string;
}

/**
 * The clip the editor preview shows: the active clip of the first visible video
 * track, or that track's first clip when no clip is active (or it is gone).
 */
function previewClip(tracks: TimelineTrack[], activeClipId?: string | null) {
  const track = tracks.find((t) => t.type === "video" && !t.isHidden);
  const clip = track?.clips.find((c) => c.id === activeClipId) ?? track?.clips[0];
  return track && clip ? { track, clip } : null;
}

/**
 * Whether committing a slip of `snapshot` should live-seek the preview player:
 * only when the slipped clip is the one the preview shows and the player has its
 * source loaded. Slipping any other clip must leave the player where it is.
 */
export function shouldSeekPreviewForSlip(
  tracks: TimelineTrack[],
  snapshot: SlipSnapshot,
  preview: SlipPreviewState = {},
): boolean {
  const shown = previewClip(tracks, preview.activeClipId);
  if (!shown || shown.track.id !== snapshot.trackId || shown.clip.id !== snapshot.clipId) return false;
  if (shown.clip.sourceUri !== snapshot.sourceUri) return false;
  return preview.playerSourceUri === undefined || preview.playerSourceUri === snapshot.sourceUri;
}

/**
 * Seek needed when `command` is about to be applied to `tracks` while the player is at
 * `playerTime` (source seconds). Null when the preview does not show the target.
 */
export function planSlipSeek(
  tracks: TimelineTrack[],
  command: SlipCommand,
  playerTime: number,
  fallbackVideoUri = "",
  preview: SlipPreviewState = {},
): SlipSeek | null {
  const { snapshot, sourceDelta } = command;
  if (!shouldSeekPreviewForSlip(tracks, snapshot, preview)) return null;
  if (!Number.isFinite(playerTime) || !isSlipCurrent(tracks, snapshot, fallbackVideoUri)) return null;
  const range = slipRange(snapshot, sourceDelta);
  if (!range) return null;
  const { timelineOffset, trimStart, speed, duration } = snapshot;
  const timelineTime = Math.max(0, timelineOffset + (playerTime - trimStart) / speed);
  // Keep the player's position relative to the clip in source seconds. Going through the
  // timeline time would add a huge timelineOffset and round the fraction away.
  const relative = Math.max(playerTime - trimStart, -timelineOffset * speed);
  const sourceTime = Math.max(0, Math.min(duration, range.trimStart + relative));
  return { snapshot, range, sourceTime, timelineTime };
}

/** The planned source time, only if `tracks` really is the result of that slip. */
export function resolveSlipSeek(seek: SlipSeek, tracks: TimelineTrack[]): number | null {
  const preview = previewClip(tracks, seek.snapshot.clipId);
  if (!preview) return null;
  const { track, clip } = preview;
  const { snapshot, range } = seek;
  const matches =
    track.id === snapshot.trackId &&
    clip.id === snapshot.clipId &&
    clip.sourceUri === snapshot.sourceUri &&
    clip.speed === snapshot.speed &&
    clip.timelineOffset === snapshot.timelineOffset &&
    clip.trimStart === range.trimStart &&
    clip.trimEnd === range.trimEnd;
  return matches ? seek.sourceTime : null;
}
