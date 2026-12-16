export type SpeedRampPoint = { position: number; speed: number };
export type SpeedRampPresetId =
  | "none" | "montage" | "hero" | "bullet"
  | "jump-in" | "jump-out" | "flash-in" | "custom";
export type SpeedRamp = { preset: SpeedRampPresetId; points: SpeedRampPoint[] };

export const MIN_RAMP_SPEED = 0.25;
export const MAX_RAMP_SPEED = 8;

export const SPEED_RAMP_PRESETS: {
  id: Exclude<SpeedRampPresetId, "none" | "custom">;
  label: string;
  points: SpeedRampPoint[];
}[] = [
  { id: "montage", label: "モンタージュ", points: [
    { position: 0, speed: 1 }, { position: 0.2, speed: 3 },
    { position: 0.45, speed: 0.75 }, { position: 0.7, speed: 3 }, { position: 1, speed: 1 },
  ] },
  { id: "hero", label: "ヒーロー", points: [
    { position: 0, speed: 1 }, { position: 0.3, speed: 0.5 },
    { position: 0.55, speed: 0.5 }, { position: 0.8, speed: 2.5 }, { position: 1, speed: 1 },
  ] },
  { id: "bullet", label: "バレット", points: [
    { position: 0, speed: 1 }, { position: 0.25, speed: 1 }, { position: 0.35, speed: 0.25 },
    { position: 0.65, speed: 0.25 }, { position: 0.75, speed: 1 }, { position: 1, speed: 1 },
  ] },
  { id: "jump-in", label: "加速イン", points: [
    { position: 0, speed: 0.5 }, { position: 0.25, speed: 1 },
    { position: 0.55, speed: 3 }, { position: 1, speed: 3 },
  ] },
  { id: "jump-out", label: "減速アウト", points: [
    { position: 0, speed: 3 }, { position: 0.45, speed: 3 },
    { position: 0.75, speed: 1 }, { position: 1, speed: 0.5 },
  ] },
  { id: "flash-in", label: "フラッシュ", points: [
    { position: 0, speed: 8 }, { position: 0.08, speed: 8 },
    { position: 0.25, speed: 1 }, { position: 1, speed: 1 },
  ] },
];

const presetIds = new Set<unknown>(["custom", ...SPEED_RAMP_PRESETS.map(({ id }) => id)]);
const FLAT_SPEED_DELTA = 1e-12;

function clamp(value: number, min: number, max: number): number {
  return Number.isNaN(value) ? min : Math.min(max, Math.max(min, value));
}

/** Discard non-finite points. When positions collide after clamping, the last point wins. */
export function sanitizeSpeedRamp(ramp: unknown): SpeedRamp | undefined {
  if (!ramp || typeof ramp !== "object" || !("preset" in ramp) || !("points" in ramp) ||
      !presetIds.has(ramp.preset) || !Array.isArray(ramp.points)) return undefined;

  const byPosition = new Map<number, SpeedRampPoint>();
  for (const point of ramp.points as unknown[]) {
    if (!point || typeof point !== "object" || !("position" in point) || !("speed" in point) ||
        typeof point.position !== "number" || !Number.isFinite(point.position) ||
        typeof point.speed !== "number" || !Number.isFinite(point.speed)) continue;
    const position = clamp(point.position, 0, 1);
    byPosition.set(position, { position, speed: clamp(point.speed, MIN_RAMP_SPEED, MAX_RAMP_SPEED) });
  }
  const points = [...byPosition.values()].sort((a, b) => a.position - b.position);
  if (points.length === 0) return undefined;
  const first = points[0];
  const last = points[points.length - 1];
  if (first.position > 0) points.unshift({ position: 0, speed: first.speed });
  if (last.position < 1) points.push({ position: 1, speed: last.speed });
  return { preset: ramp.preset as SpeedRampPresetId, points };
}

function speedBetween(left: SpeedRampPoint, right: SpeedRampPoint, position: number): number {
  if (position === right.position) return right.speed;
  const fraction = (position - left.position) / (right.position - left.position);
  return left.speed + (right.speed - left.speed) * fraction;
}

export function evaluateSpeedAt(ramp: SpeedRamp | undefined, normalizedSourcePos: number): number {
  const points = sanitizeSpeedRamp(ramp)?.points;
  if (!points) return 1;
  const position = clamp(normalizedSourcePos, 0, 1);
  const right = points.findIndex((point, index) => index > 0 && point.position >= position);
  return speedBetween(points[right - 1], points[right], position);
}

/** Integral in normalized source units. Midpoint speed for flat segments; log1p for the rest. */
function segmentDuration(left: SpeedRampPoint, right: SpeedRampPoint, position: number): number {
  const distance = position - left.position;
  const delta = right.speed - left.speed;
  const span = right.position - left.position;
  if (Math.abs(delta) <= FLAT_SPEED_DELTA) {
    return distance / (left.speed + delta * (distance / (2 * span)));
  }
  return span * Math.log1p((delta / left.speed) * (distance / span)) / delta;
}

function validSpan(sourceSpanSec: number): boolean {
  return Number.isFinite(sourceSpanSec) && sourceSpanSec > 0;
}

export function computeSpeedRampDuration(sourceSpanSec: number, ramp: SpeedRamp | undefined): number {
  return mapSourceToTimelineTime(sourceSpanSec, sourceSpanSec, ramp);
}

export function mapSourceToTimelineTime(
  sourceOffsetSec: number, sourceSpanSec: number, ramp: SpeedRamp | undefined,
): number {
  if (!validSpan(sourceSpanSec)) return 0;
  const source = clamp(sourceOffsetSec, 0, sourceSpanSec);
  const points = sanitizeSpeedRamp(ramp)?.points;
  if (!points) return source;
  const position = source / sourceSpanSec;
  let elapsed = 0;
  for (let i = 1; i < points.length; i++) {
    const right = points[i];
    elapsed += segmentDuration(points[i - 1], right, Math.min(position, right.position));
    if (position <= right.position) break;
  }
  return elapsed * sourceSpanSec;
}

export function mapTimelineToSourceTime(
  timelineOffsetSec: number, sourceSpanSec: number, ramp: SpeedRamp | undefined,
): number {
  if (!validSpan(sourceSpanSec)) return 0;
  const points = sanitizeSpeedRamp(ramp)?.points;
  if (!points) return clamp(timelineOffsetSec, 0, sourceSpanSec);

  const timeline = clamp(timelineOffsetSec, 0, Infinity);
  if (timeline === 0) return 0;
  let elapsed = 0;
  for (let i = 1; i < points.length; i++) {
    const left = points[i - 1];
    const right = points[i];
    const next = elapsed + segmentDuration(left, right, right.position);
    if (timeline <= next * sourceSpanSec) {
      if (timeline === next * sourceSpanSec) return right.position * sourceSpanSec;
      const remaining = (timeline - elapsed * sourceSpanSec) / sourceSpanSec;
      const span = right.position - left.position;
      const delta = right.speed - left.speed;
      const distance = Math.abs(delta) <= FLAT_SPEED_DELTA
        ? (remaining * left.speed) / (1 - (remaining * delta) / (2 * span))
        : (span * left.speed / delta) * Math.expm1(delta * (remaining / span));
      return clamp(left.position + distance, left.position, right.position) * sourceSpanSec;
    }
    elapsed = next;
  }
  return sourceSpanSec;
}

export function splitSpeedRamp(
  ramp: SpeedRamp, splitNormalizedPos: number,
): [SpeedRamp, SpeedRamp] | undefined {
  const clean = sanitizeSpeedRamp(ramp);
  if (!clean || !(splitNormalizedPos > 0 && splitNormalizedPos < 1)) return undefined;
  const seam = evaluateSpeedAt(clean, splitNormalizedPos);
  const left: SpeedRampPoint[] = [];
  const right: SpeedRampPoint[] = [{ position: 0, speed: seam }];
  for (const point of clean.points) {
    if (point.position < splitNormalizedPos) {
      left.push({ position: point.position / splitNormalizedPos, speed: point.speed });
    } else if (point.position > splitNormalizedPos) {
      right.push({
        position: (point.position - splitNormalizedPos) / (1 - splitNormalizedPos),
        speed: point.speed,
      });
    }
  }
  left.push({ position: 1, speed: seam });
  return [{ preset: "custom", points: left }, { preset: "custom", points: right }];
}

export function effectiveAverageSpeed(sourceSpanSec: number, ramp: SpeedRamp | undefined): number {
  return validSpan(sourceSpanSec) ? sourceSpanSec / computeSpeedRampDuration(sourceSpanSec, ramp) : 1;
}
