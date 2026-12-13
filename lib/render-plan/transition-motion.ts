import { TRANSITION_MAX_SEC, TRANSITION_MIN_SEC } from "./transition";
import type { MotionTransitionType, Sec, TransitionIn } from "./types";

export const MOTION_TRANSITION_TYPES = [
  "slide-left", "slide-right", "slide-up", "slide-down", "zoom-in", "zoom-out",
  "wipe-left", "wipe-right", "wipe-up", "wipe-down",
] as const;
export const TRANSITION_ZOOM_GAIN = 1;

export interface MotionFrame {
  priorDx: number;
  priorDy: number;
  priorScale: number;
  currentDx: number;
  currentDy: number;
  currentScale: number;
  revealX0: number;
  revealY0: number;
  revealX1: number;
  revealY1: number;
  mix: number;
}

export function isMotionTransitionType(value: unknown): value is MotionTransitionType {
  return MOTION_TRANSITION_TYPES.some((type) => type === value);
}

export function normalizeMotionTransitionIn(raw: unknown, segmentStart: Sec, segmentEnd: Sec): TransitionIn | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { type, duration } = raw as { type?: unknown; duration?: unknown };
  if (!isMotionTransitionType(type) || typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) return undefined;
  const length = segmentEnd - segmentStart;
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const clamped = Math.min(Math.max(duration, TRANSITION_MIN_SEC), TRANSITION_MAX_SEC);
  return { type, durationSec: Math.min(clamped, length) };
}

function isPixelLength(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function motionEdgePx(progress: number, lengthPx: number): number {
  if (!Number.isFinite(progress) || !isPixelLength(lengthPx)) throw new RangeError("Invalid motion edge arguments");
  return Math.round(Math.max(0, Math.min(1, progress)) * lengthPx);
}

export function motionFrame(type: MotionTransitionType, progress: number, width: number, height: number): MotionFrame {
  if (!isMotionTransitionType(type) || !Number.isFinite(progress) || !isPixelLength(width) || !isPixelLength(height)) {
    throw new RangeError("Invalid motion frame arguments");
  }
  const p = Math.max(0, Math.min(1, progress));
  const frame: MotionFrame = {
    priorDx: 0, priorDy: 0, priorScale: 1,
    currentDx: 0, currentDy: 0, currentScale: 1,
    revealX0: 0, revealY0: 0, revealX1: width, revealY1: height,
    mix: 1,
  };
  switch (type) {
    case "wipe-right": frame.revealX1 = motionEdgePx(p, width); break;
    case "wipe-left": frame.revealX0 = width - motionEdgePx(p, width); break;
    case "wipe-down": frame.revealY1 = motionEdgePx(p, height); break;
    case "wipe-up": frame.revealY0 = height - motionEdgePx(p, height); break;
    case "slide-left": {
      const step = motionEdgePx(p, width);
      frame.priorDx = 0 - step;
      frame.currentDx = frame.revealX0 = width - step;
      break;
    }
    case "slide-right": {
      const step = motionEdgePx(p, width);
      frame.priorDx = frame.revealX1 = step;
      frame.currentDx = step - width;
      break;
    }
    case "slide-up": {
      const step = motionEdgePx(p, height);
      frame.priorDy = 0 - step;
      frame.currentDy = frame.revealY0 = height - step;
      break;
    }
    case "slide-down": {
      const step = motionEdgePx(p, height);
      frame.priorDy = frame.revealY1 = step;
      frame.currentDy = step - height;
      break;
    }
    case "zoom-in":
      frame.priorScale = 1 + TRANSITION_ZOOM_GAIN * p;
      frame.mix = p;
      break;
    case "zoom-out":
      frame.currentScale = 1 + TRANSITION_ZOOM_GAIN * (1 - p);
      frame.mix = p;
      break;
  }
  return frame;
}

export function motionReveals(frame: MotionFrame, x: number, y: number): boolean {
  return x >= frame.revealX0 && x < frame.revealX1 && y >= frame.revealY0 && y < frame.revealY1;
}

export function motionSourcePoint(
  dx: number, dy: number, scale: number, width: number, height: number, x: number, y: number,
): [number, number] {
  if (![dx, dy, scale, width, height, x, y].every(Number.isFinite) || scale <= 0) {
    throw new RangeError("Invalid motion source point arguments");
  }
  const cx = width / 2;
  const cy = height / 2;
  return [cx + ((x + 0.5) - cx) / scale - dx, cy + ((y + 0.5) - cy) / scale - dy];
}
