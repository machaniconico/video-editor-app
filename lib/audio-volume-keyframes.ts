import { evaluateEasing } from "./keyframes";
import { duckPointGain } from "./render-plan/audio-duck";
import { MAX_TIMELINE_SECONDS } from "./timeline-seek";

export type VolumeEasing = "linear" | "ease-in" | "ease-out" | "ease-in-out";
export interface VolumeKeyframe {
  /** Timeline seconds relative to the clip start. */
  time: number;
  volume: number;
  /** Applies to the interval ending here. */
  easing: VolumeEasing;
}

export const MAX_VOLUME_KEYFRAMES = 128;
export const VOLUME_KEYFRAME_SNAP_SEC = 0.05;
export const VOLUME_KEYFRAME_MIN = 0;
export const VOLUME_KEYFRAME_MAX = 2;
export const VOLUME_KEYFRAME_STEP = 0.05;
export const VOLUME_EASE_STEPS = 8;
export const VOLUME_SLICE_TOLERANCE = 0.02;

type Keys = readonly VolumeKeyframe[] | undefined;

export function sanitizeVolumeKeyframes(raw: unknown): VolumeKeyframe[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byTime = new Map<number, VolumeKeyframe>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { time, volume, easing } = entry;
    if (!Number.isFinite(time) || time < 0 || time > MAX_TIMELINE_SECONDS || !Number.isFinite(volume)) continue;
    byTime.set(time, {
      time: Math.max(0, time),
      volume: Math.max(VOLUME_KEYFRAME_MIN, Math.min(VOLUME_KEYFRAME_MAX, volume)),
      easing: easing === "ease-in" || easing === "ease-out" || easing === "ease-in-out" ? easing : "linear",
    });
  }
  if (!byTime.size) return undefined;
  return [...byTime.values()].sort((a, b) => a.time - b.time).slice(0, MAX_VOLUME_KEYFRAMES);
}

// Batch callers sanitize once, then reuse the same sorted knots for every sample.
function volumeAt(keys: Keys, time: number): number {
  if (!keys?.length) return 1;
  const t = Number.isFinite(time) ? time : 0;
  if (t <= keys[0].time) return keys[0].volume;
  const i = keys.findIndex((key) => key.time > t);
  if (i < 0) return keys[keys.length - 1].volume;
  const a = keys[i - 1], b = keys[i];
  return a.volume + (b.volume - a.volume) * evaluateEasing((t - a.time) / (b.time - a.time), b.easing);
}

export function evaluateVolumeAt(raw: Keys, localTimeSec: number): number {
  return volumeAt(sanitizeVolumeKeyframes(raw), localTimeSec);
}

export function sliceVolumeKeyframesForSubclip(raw: Keys, start: number, duration: number): VolumeKeyframe[] | undefined {
  const keys = sanitizeVolumeKeyframes(raw);
  if (!keys || !Number.isFinite(start) || !Number.isFinite(duration) || start < 0 || duration < 0) return undefined;
  const end = start + duration;
  const first = keys[0], last = keys[keys.length - 1];
  if (end <= first.time || start >= last.time) return [{ time: 0, volume: volumeAt(keys, start), easing: "linear" }];

  const slice = (steps: number) => {
    const result: VolumeKeyframe[] = [];
    const append = (t: number, easing: VolumeEasing = "linear") => {
      const time = t - start;
      if (!result.length || time > result[result.length - 1].time) {
        result.push({ time, volume: volumeAt(keys, t), easing });
      }
    };
    append(Math.max(start, first.time));
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1], b = keys[i];
      const from = Math.max(start, a.time), to = Math.min(end, b.time);
      if (from >= to) continue;
      if (from === a.time && to === b.time) {
        append(to, b.easing);
      } else {
        // A cropped easing cannot in general be expressed by the original easing.
        if (b.easing !== "linear" && a.volume !== b.volume) {
          for (let m = 1; m < steps; m++) append(from + ((to - from) * m) / steps);
        }
        append(to);
      }
    }
    return result;
  };
  const detailed = slice(VOLUME_EASE_STEPS);
  return detailed.length > MAX_VOLUME_KEYFRAMES ? slice(1) : detailed;
}

function nearest(keys: Keys, time: number): number {
  let index = -1;
  let best = Infinity;
  keys?.forEach((key, i) => {
    const distance = Math.abs(key.time - time);
    const epsilon = Number.EPSILON * Math.max(1, time, key.time);
    if (distance <= VOLUME_KEYFRAME_SNAP_SEC + epsilon && distance < best - epsilon) {
      best = distance;
      index = i;
    }
  });
  return index;
}

export function findVolumeKeyframeNear(raw: Keys, time: number): number {
  return nearest(sanitizeVolumeKeyframes(raw), time);
}

export function upsertVolumeKeyframe(
  raw: VolumeKeyframe[] | undefined, time: number, patch: Partial<Pick<VolumeKeyframe, "volume" | "easing">> = {},
) {
  const keys = sanitizeVolumeKeyframes(raw) ?? [];
  const index = nearest(keys, time);
  if (index < 0 && keys.length >= MAX_VOLUME_KEYFRAMES) return raw;
  const current = keys[index];
  keys[index < 0 ? keys.length : index] = {
    time: current?.time ?? time,
    volume: patch.volume ?? current?.volume ?? volumeAt(keys, time),
    easing: patch.easing ?? current?.easing ?? "linear",
  };
  return sanitizeVolumeKeyframes(keys);
}

export function nudgeVolumeKeyframe(raw: VolumeKeyframe[] | undefined, time: number, delta: number) {
  const keys = sanitizeVolumeKeyframes(raw);
  const volume = keys?.[nearest(keys, time)]?.volume ?? volumeAt(keys, time);
  return upsertVolumeKeyframe(raw, time, { volume: Math.round((volume + delta) * 100) / 100 });
}

export function removeVolumeKeyframe(raw: Keys, time: number) {
  const keys = sanitizeVolumeKeyframes(raw);
  const index = nearest(keys, time);
  if (index >= 0) keys?.splice(index, 1);
  return keys?.length ? keys : undefined;
}

export function sampleVolumeEnvelope(raw: Keys, duration: number, count = 64) {
  const keys = sanitizeVolumeKeyframes(raw);
  const length = Math.max(2, Math.min(256, Math.round(Number.isNaN(count) ? 64 : count)));
  return Array.from({ length }, (_, i) => {
    const x = i / (length - 1);
    return { x, y: volumeAt(keys, x * duration) / VOLUME_KEYFRAME_MAX };
  });
}

export interface VolumeEnvelopeDuck { peak: number; points?: [number, number][] }

export function buildVolumeEnvelopeDuckPoints(
  raw: Keys, anchor: number, from: number, to: number, duckPoints?: readonly (readonly [number, number])[],
): VolumeEnvelopeDuck | undefined {
  if (![anchor, from, to].every(Number.isFinite)) throw new RangeError("Expected finite envelope times");
  const keys = sanitizeVolumeKeyframes(raw);
  if (!keys || to <= from) return undefined;
  const times = new Set<number>([from, to]);
  const include = (t: number) => {
    if (from < t && t < to) times.add(t);
  };
  keys.forEach((b, i) => {
    include(anchor + b.time);
    const a = keys[i - 1];
    if (a && b.easing !== "linear" && a.volume !== b.volume) {
      for (let m = 1; m < VOLUME_EASE_STEPS; m++) include(anchor + a.time + ((b.time - a.time) * m) / VOLUME_EASE_STEPS);
    }
  });
  duckPoints?.forEach(([t]) => include(t));
  let peak = 0;
  const points = [...times].sort((a, b) => a - b).map((t): [number, number] => {
    const gain = volumeAt(keys, t - anchor) * (duckPoints ? duckPointGain(duckPoints, t) : 1);
    peak = Math.max(peak, gain);
    return [t, gain];
  });
  if (!peak) return { peak };
  for (const point of points) point[1] /= peak;
  return points.every(([, gain]) => gain === 1) ? { peak } : { peak, points };
}
