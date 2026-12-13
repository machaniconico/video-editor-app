import type { Sec, TransitionIn, VideoSegment } from "./types";

export const TRANSITION_MIN_SEC = 0.1;
export const TRANSITION_MAX_SEC = 2;

export type TransitionPrior = { kind: "background" } | { kind: "held"; index: number; at: Sec };
type TransitionSegment = Pick<VideoSegment, "start" | "end" | "transitionIn">;

function us(seconds: Sec): number {
  return Math.round(seconds * 1_000_000);
}

export function normalizeTransitionIn(raw: unknown, segmentStart: Sec, segmentEnd: Sec): TransitionIn | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { type, duration } = raw as { type?: unknown; duration?: unknown };
  if (type !== "fade" || typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) return undefined;
  const length = segmentEnd - segmentStart;
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const clamped = Math.min(Math.max(duration, TRANSITION_MIN_SEC), TRANSITION_MAX_SEC);
  return { type: "fade", durationSec: Math.min(clamped, length) };
}

export function transitionProgress(start: Sec, durationSec: Sec, t: Sec): number {
  if (![start, durationSec, t].every(Number.isFinite) || durationSec <= 0) {
    throw new RangeError("Invalid transition time or duration");
  }
  const elapsed = t - start;
  if (elapsed <= 0) return 0;
  if (elapsed >= durationSec) return 1;
  return elapsed / durationSec;
}

export function fadeMix(prior: number, current: number, progress: number): number {
  if (progress <= 0) return prior;
  if (progress >= 1) return current;
  return prior + (current - prior) * progress;
}

export function transitionPrior(segments: readonly TransitionSegment[], index: number): TransitionPrior | null {
  if (!Number.isInteger(index) || index < 0 || index >= segments.length) throw new RangeError("Invalid segment index");
  const segment = segments[index];
  if (!segment.transitionIn) return null;
  const previous = segments[index - 1];
  if (previous && us(previous.end) === us(segment.start)) return { kind: "held", index: index - 1, at: previous.end };
  return { kind: "background" };
}

export function transitionWindowUs(segment: TransitionSegment, outputDurationSec: Sec): { startUs: number; endUs: number } | null {
  if (!segment.transitionIn) return null;
  const startUs = us(segment.start);
  const endUs = Math.min(us(segment.start + segment.transitionIn.durationSec), us(Math.min(segment.end, outputDurationSec)));
  return endUs <= startUs ? null : { startUs, endUs };
}

export function heldSourceUs(
  segment: Pick<VideoSegment, "start" | "end" | "sourceIn" | "sourceOut" | "speed" | "freeze">,
): number {
  const { start, end, sourceIn, sourceOut, speed, freeze } = segment;
  if (freeze) return us(sourceIn + (freeze.at - start) * speed);
  return us(Math.min(sourceOut, sourceIn + (end - start) * speed)) - 1;
}
