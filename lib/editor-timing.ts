import type { TimelineClip, TimelineTrack } from "./editor-context";
import { clipSpeed } from "./timeline-seek";
import { sanitizeSpeedRamp } from "./speed-ramp";

/**
 * Timeline timecode, frame stepping and seeking for the editor preview (pure, no React).
 *
 * The grid is a fixed 30 fps non-drop *timeline* grid (the export default; projects store no
 * FPS). It says nothing about the source's decoded frames (VFR, ramps, composition preview).
 *
 * The preview plays project.videoUri only, so a mapping exists only when the timeline is a
 * single, constant-speed, forward clip of that source:
 *   timeline = offset + (source - trimStart) / speed
 */
export const EDITOR_FPS = 30;

/** In frames: values meant to sit on a grid line must not be floored below it. */
const FRAME_EPSILON = 1e-4;
/** Allows slight readback drift when first acknowledging a seek. */
const ACK_TOLERANCE_SECONDS = 0.002;
const ACK_TIMEOUT_MS = 1000;
/**
 * Largest grid frame index the editor steps to. frame -> frame / FPS -> * FPS must come back within
 * FRAME_EPSILON; float64 keeps that (error < ~5e-5 frames) up to 2^37 (about 145 years at 30 fps),
 * well before frames stop being safe integers.
 */
export const MAX_GRID_FRAME = 2 ** 37;
/** Stored trim bounds may overshoot the player's reported duration by rounding. */
const DURATION_SLACK_SECONDS = 0.1;

export interface PreviewSourceState {
  /** The source has loaded (brief re-buffering after that still counts). */
  ready: boolean;
  failed: boolean;
  duration: number;
}

export interface TimingMap {
  /** Changes whenever the source <-> timeline mapping changes. */
  key: string;
  offset: number;
  trimStart: number;
  speed: number;
  /** Exclusive timeline end of the clip. */
  end: number;
  /** First and last grid frames inside [offset, end). */
  firstFrame: number;
  lastFrame: number;
}

export type Timing = { map: TimingMap; reason: null } | { map: null; reason: string };

const unavailable = (reason: string): Timing => ({ map: null, reason });

/** A persisted curve may be malformed: anything but an array of 1x points counts as a ramp. */
function hasSpeedRamp(clip: TimelineClip): boolean {
  if (sanitizeSpeedRamp(clip.speedRamp)) return true;
  if (clip.speedCurve == null) return false;
  const points: unknown = clip.speedCurve.points;
  return !Array.isArray(points) || !points.every((p) => p != null && typeof p === "object" && p.speed === 1);
}

export function resolveTiming(tracks: TimelineTrack[], videoUri: string, source: PreviewSourceState): Timing {
  const visible = tracks.filter((t) => t.type === "video" && !t.isHidden);
  if (visible.length === 0) return unavailable("表示中の映像トラックがありません");
  if (visible[0].clips.length === 0) return unavailable("先頭の映像トラックが空です");
  if (visible.reduce((n, t) => n + t.clips.length, 0) !== 1) return unavailable("複数クリップは未対応です");

  const clip = visible[0].clips[0];
  if (!videoUri || clip.sourceUri !== videoUri) return unavailable("プレビューと異なる素材です");
  if (clip.isReversed) return unavailable("逆再生は未対応です");
  if (clip.freezeFrameAt != null) return unavailable("静止フレームは未対応です");
  if (hasSpeedRamp(clip)) return unavailable("速度カーブは未対応です");

  const { timelineOffset: offset, trimStart, trimEnd, speed } = clip;
  if (
    !Number.isFinite(offset) || offset < 0 ||
    !Number.isFinite(trimStart) || trimStart < 0 ||
    !Number.isFinite(trimEnd) || trimEnd <= trimStart ||
    !Number.isFinite(speed) || speed <= 0
  ) {
    return unavailable("クリップの時間設定が不正です");
  }

  if (source.failed) return unavailable("動画を読み込めません");
  if (!source.ready || !Number.isFinite(source.duration) || source.duration <= 0) {
    return unavailable("動画を読み込み中です");
  }
  if (trimStart >= source.duration || trimEnd > source.duration + DURATION_SLACK_SECONDS) {
    return unavailable("トリム範囲が素材の長さを超えています");
  }

  const end = offset + (Math.min(trimEnd, source.duration) - trimStart) / speed;
  // "+ 0" turns Math.ceil's -0 into 0.
  const firstFrame = Math.ceil(offset * EDITOR_FPS - FRAME_EPSILON) + 0;
  const lastFrame = Math.ceil(end * EDITOR_FPS - FRAME_EPSILON) - 1;
  // Also catches end = Infinity from a speed that underflows the division.
  if (!(lastFrame <= MAX_GRID_FRAME)) return unavailable("クリップの時刻が大きすぎます");
  if (!Number.isFinite(end) || (end - offset) * EDITOR_FPS < 1 - FRAME_EPSILON || lastFrame < firstFrame) {
    return unavailable("クリップが1フレームより短いです");
  }

  return {
    map: { key: [clip.id, offset, trimStart, speed, end].join("|"), offset, trimStart, speed, end, firstFrame, lastFrame },
    reason: null,
  };
}

export function timelineToSource(map: TimingMap, time: number): number {
  return map.trimStart + (time - map.offset) * map.speed;
}

export function sourceToTimeline(map: TimingMap, source: number): number {
  return map.offset + (source - map.trimStart) / map.speed;
}

const isAtOrPastEnd = (map: TimingMap, time: number) => time * EDITOR_FPS >= map.end * EDITOR_FPS - FRAME_EPSILON;

/** Grid frame shown for a timeline time, limited to the clip. */
export function displayFrame(map: TimingMap, time: number): number {
  if (isAtOrPastEnd(map, time)) return map.lastFrame;
  return Math.min(map.lastFrame, Math.floor(Math.max(time, map.offset) * EDITOR_FPS + FRAME_EPSILON));
}

/** The previous (-1) or next (1) grid frame inside the clip, or null if there is none that way. */
export function adjacentFrame(map: TimingMap, time: number, direction: -1 | 1): number | null {
  if (direction < 0) {
    const frame = Math.min(map.lastFrame, Math.ceil(time * EDITOR_FPS - FRAME_EPSILON) - 1);
    return frame >= map.firstFrame ? frame : null;
  }
  const frame = Math.max(map.firstFrame, Math.floor(time * EDITOR_FPS + FRAME_EPSILON) + 1);
  return frame <= map.lastFrame ? frame : null;
}

/** Continuous seek target inside the clip; the exclusive end goes to the last grid frame. */
export function clampSeekTime(map: TimingMap, time: number): number {
  if (!Number.isFinite(time) || time < map.offset) return map.offset;
  return isAtOrPastEnd(map, time) ? Math.max(map.offset, map.lastFrame / EDITOR_FPS) : time;
}

/** HH:MM:SS:FF for a non-negative grid frame index. */
export function formatTimecode(frame: number): string {
  const seconds = Math.floor(frame / EDITOR_FPS);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, frame % EDITOR_FPS]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

/** Reason shown instead of a timecode while the preview cannot play the clip's rate. */
export const PREVIEW_RATE_REFUSED = "プレビューがこの速度に未対応です";

export interface RateTarget {
  playbackRate: number;
}

/** A media element may keep the rate as float32. */
const RATE_TOLERANCE = 1e-6;

function setRate(target: RateTarget, rate: number, readBack: boolean): boolean {
  try {
    target.playbackRate = rate;
  } catch {
    return false;
  }
  if (!readBack) return true;
  try {
    const applied = target.playbackRate;
    // Unreadable is not a refusal; a different value (silent clamping) is.
    return !Number.isFinite(applied) || Math.abs(applied - rate) <= rate * RATE_TOLERANCE;
  } catch {
    return true;
  }
}

export interface PreviewRateOptions {
  /**
   * Platform.OS. The rate is read back only on "web", where HTMLMediaElement applies it
   * synchronously. expo-video's Android setter posts to the main queue, so an immediate read still
   * returns the old rate; on native only a throwing setter counts as a refusal.
   */
  platform: string;
  /** Rules a rate out before any target sees it. */
  accepts?: (rate: number) => boolean;
}

/**
 * Sets the preview playback rate on every target (null entries are skipped). When the rate is ruled
 * out up front, or a target refuses it (throws; on web also keeps another value), every target is
 * put back to 1x and false is returned. Never throws; never touches the stored project.
 */
export function applyPreviewRate(
  targets: readonly (RateTarget | null | undefined)[],
  rate: number,
  { platform, accepts = () => true }: PreviewRateOptions,
): boolean {
  const readBack = platform === "web";
  let ok = Number.isFinite(rate) && rate > 0;
  try {
    ok = ok && accepts(rate);
  } catch {
    ok = false;
  }
  ok = ok && targets.every((t) => !t || setRate(t, rate, readBack));
  if (!ok) for (const t of targets) if (t) setRate(t, 1, false);
  return ok;
}

/**
 * The timing the editor may show: none while the preview cannot play the clip's own rate, either
 * because it is outside the range the editor plays (clipSpeed clamps it) or because the player
 * refused it. A preview running at another rate must not pass for frame-accurate timing.
 */
export function gateTimingByPreviewRate(timing: Timing, refusedRate: number | null): Timing {
  const { map } = timing;
  if (map && (clipSpeed(map) !== map.speed || refusedRate === map.speed)) return unavailable(PREVIEW_RATE_REFUSED);
  return timing;
}

export interface TransportPlayer {
  currentTime: number;
  readonly playing: boolean;
  pause(): void;
}

/** Position of a player or <video>, or null when reading it throws or is not finite. */
export function readPlayerTime(player: { readonly currentTime: number }): number | null {
  try {
    const time = player.currentTime;
    return Number.isFinite(time) ? time : null;
  } catch {
    return null;
  }
}

interface SeekClaim {
  player: TransportPlayer;
  key: string;
  time: number;
  source: number;
  issuedAt: number;
  acknowledgedSource: number | null;
}

/** Android seeks in whole milliseconds and divides the millisecond position by 1000f. */
function androidSeekReadback(source: number): number {
  return Math.fround(Math.fround(Math.trunc(source * 1000)) / 1000);
}

/**
 * Holds the latest paused seek target. The player applies seeks asynchronously and reports them
 * with limited precision, so while it agrees with the target (or has not caught up yet, for a
 * bounded time) the exact claimed timeline time wins over the reported one.
 */
export function createFrameTransport(now: () => number = Date.now) {
  let claim: SeekClaim | null = null;
  let soughtPlayer: TransportPlayer | null = null;

  /**
   * Current timeline time of the player, or null when its position is unreadable.
   * Drops a claim the player no longer agrees with (or can no longer confirm).
   */
  function observe(player: TransportPlayer, map: TimingMap): number | null {
    const reported = readPlayerTime(player);
    if (reported !== null && claim && claim.player === player && claim.key === map.key) {
      if (claim.acknowledgedSource !== null) {
        if (reported === claim.acknowledgedSource) return claim.time;
      } else {
        // Keep the general tolerance below one frame. Android's exact rounded result
        // can be farther away when multiple targets share one reported timestamp.
        const tolerance = Math.min(ACK_TOLERANCE_SECONDS, (map.speed / EDITOR_FPS) * 0.75);
        if (Math.abs(reported - claim.source) <= tolerance || reported === androidSeekReadback(claim.source)) {
          claim.acknowledgedSource = reported;
          return claim.time;
        }
        if (now() - claim.issuedAt < ACK_TIMEOUT_MS) return claim.time;
      }
    }
    claim = null;
    return reported === null ? null : sourceToTimeline(map, reported);
  }

  /** Returns null, recording nothing, when the player rejects the seek. */
  function apply(player: TransportPlayer, map: TimingMap, time: number, hold: boolean): number | null {
    const source = timelineToSource(map, time);
    try {
      player.currentTime = source;
    } catch {
      return null;
    }
    claim = hold ? { player, key: map.key, time, source, issuedAt: now(), acknowledgedSource: null } : null;
    soughtPlayer = player;
    return time;
  }

  return {
    observe,
    /** Pause and move one grid frame. Returns the new timeline time, or null at a clip bound or on a player error. */
    step(player: TransportPlayer, map: TimingMap, direction: -1 | 1): number | null {
      try {
        player.pause();
      } catch {
        return null;
      }
      const current = observe(player, map);
      if (current === null) return null;
      const frame = adjacentFrame(map, current, direction);
      return frame === null ? null : apply(player, map, frame / EDITOR_FPS, true);
    },
    /** Continuous seek; keeps the play state. Returns the clamped timeline time, or null on a player error. */
    seek(player: TransportPlayer, map: TimingMap, time: number): number | null {
      if (observe(player, map) === null) return null;
      let playing: boolean;
      try {
        playing = player.playing;
      } catch {
        return null;
      }
      return apply(player, map, clampSeekTime(map, time), !playing);
    },
    cancel(): void {
      claim = null;
    },
    hasClaim: () => claim !== null,
    /** True once the user has positioned this player, so startup code must not rewind it. */
    hasSought: (player: TransportPlayer) => soughtPlayer === player,
  };
}
