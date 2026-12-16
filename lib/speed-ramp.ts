export type SpeedRampPoint = { position: number; speed: number };
export type SpeedRampPresetId =
  | "none" | "montage" | "hero" | "bullet"
  | "jump-in" | "jump-out" | "flash-in" | "custom";
export type SpeedRamp = { preset: SpeedRampPresetId; points: SpeedRampPoint[] };

export const MIN_RAMP_SPEED = 0.25;
export const MAX_RAMP_SPEED = 8;
/** Editing limits for hand-authored curves. Loading and splitting do not enforce them. */
export const MAX_RAMP_POINTS = 12;
export const MIN_RAMP_POINT_GAP = 0.02;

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

/** Starting shapes that are persisted as `preset: "custom"`, so the saved schema does not change. */
export const SPEED_RAMP_CUSTOM_TEMPLATES: {
  id: "slow-focus" | "whip" | "pulse";
  label: string;
  points: SpeedRampPoint[];
}[] = [
  { id: "slow-focus", label: "スロー強調", points: [
    { position: 0, speed: 1 }, { position: 0.2, speed: 1 }, { position: 0.35, speed: 0.35 },
    { position: 0.65, speed: 0.35 }, { position: 0.8, speed: 1 }, { position: 1, speed: 1 },
  ] },
  { id: "whip", label: "ウィップ", points: [
    { position: 0, speed: 1 }, { position: 0.25, speed: 4 }, { position: 0.5, speed: 0.5 },
    { position: 0.75, speed: 4 }, { position: 1, speed: 1 },
  ] },
  { id: "pulse", label: "ビートパルス", points: [
    { position: 0, speed: 1 }, { position: 0.2, speed: 2.5 }, { position: 0.4, speed: 0.6 },
    { position: 0.6, speed: 2.5 }, { position: 0.8, speed: 0.6 }, { position: 1, speed: 1 },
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

// Absorbs float error such as 0.3 - 0.28 < 0.02.
const GAP_EPSILON = 1e-9;

type SpeedRampEdit = { ramp: SpeedRamp; activeIndex: number };

/** Insert a point; if `position` is crowded, use the middle of the widest free segment instead. */
export function addSpeedRampPoint(
  ramp: SpeedRamp, position: number, speed?: number,
): SpeedRampEdit | undefined {
  const clean = sanitizeSpeedRamp(ramp);
  if (!clean || clean.points.length >= MAX_RAMP_POINTS || !Number.isFinite(position)) return undefined;
  const { points } = clean;

  let insert = clamp(position, MIN_RAMP_POINT_GAP, 1 - MIN_RAMP_POINT_GAP);
  if (points.some((point) => Math.abs(point.position - insert) < MIN_RAMP_POINT_GAP - GAP_EPSILON)) {
    let widest = 0;
    for (let i = 1; i < points.length; i++) {
      const gap = points[i].position - points[i - 1].position;
      if (gap > widest) {
        widest = gap;
        insert = points[i - 1].position + gap / 2;
      }
    }
    if (widest < 2 * MIN_RAMP_POINT_GAP - GAP_EPSILON) return undefined;
  }

  const nextSpeed = speed !== undefined && Number.isFinite(speed) ? speed : evaluateSpeedAt(clean, insert);
  const added = { position: insert, speed: clamp(nextSpeed, MIN_RAMP_SPEED, MAX_RAMP_SPEED) };
  const next = [...points, added].sort((a, b) => a.position - b.position);
  return { ramp: { preset: "custom", points: next }, activeIndex: next.indexOf(added) };
}

/** Remove an interior point. Endpoints always stay. */
export function removeSpeedRampPoint(ramp: SpeedRamp, index: number): SpeedRampEdit | undefined {
  const points = sanitizeSpeedRamp(ramp)?.points;
  if (!points || !Number.isInteger(index) || index <= 0 || index >= points.length - 1) return undefined;
  const remaining = points.filter((_, i) => i !== index);
  return {
    ramp: { preset: "custom", points: remaining },
    activeIndex: Math.min(index, remaining.length - 1),
  };
}

/** Move a point without reordering: endpoints only change speed, interior points stay between neighbours. */
export function moveSpeedRampPoint(
  ramp: SpeedRamp, index: number, position: number, speed: number,
): SpeedRamp | undefined {
  const points = sanitizeSpeedRamp(ramp)?.points;
  if (!points || !Number.isInteger(index) || index < 0 || index >= points.length) return undefined;
  const point = points[index];

  let nextPosition = point.position;
  if (index > 0 && index < points.length - 1 && Number.isFinite(position)) {
    // Loaded or split ramps may already be tighter than the gap; never push such a point unasked.
    const min = Math.min(point.position, points[index - 1].position + MIN_RAMP_POINT_GAP);
    const max = Math.max(point.position, points[index + 1].position - MIN_RAMP_POINT_GAP);
    nextPosition = clamp(position, min, max);
  }
  const nextSpeed = Number.isFinite(speed) ? clamp(speed, MIN_RAMP_SPEED, MAX_RAMP_SPEED) : point.speed;

  const next = points.map((item, i) => (i === index ? { position: nextPosition, speed: nextSpeed } : item));
  return { preset: "custom", points: next };
}

/**
 * `expected` is the curve the drag last committed. Any difference, including on the dragged point itself
 * (e.g. an undo of that point), means the curve was changed under the finger.
 */
export function isDragTargetIntact(
  expected: readonly SpeedRampPoint[],
  current: readonly SpeedRampPoint[],
): boolean {
  return expected.length === current.length && expected.every((point, i) =>
    point.position === current[i].position && point.speed === current[i].speed);
}

/**
 * Apply a drag frame only if the latest curve is still the one the drag last committed (`expected`).
 * Runs inside a functional state updater, so an Undo or external edit queued in the same batch is
 * seen here and the stale frame is dropped (`undefined`) instead of overwriting it.
 */
export function applyGuardedRampMove(
  currentRamp: SpeedRamp | undefined,
  expected: readonly SpeedRampPoint[],
  index: number, position: number, speed: number,
): SpeedRamp | undefined {
  if (!currentRamp || !isDragTargetIntact(expected, currentRamp.points)) return undefined;
  return moveSpeedRampPoint(currentRamp, index, position, speed);
}

/** Shared by every frame of one drag; once a frame is rejected, the whole drag is dead. */
export interface RampDragToken { cancelled: boolean }

/**
 * `applyGuardedRampMove` for a drag session. A rejected (stale) frame cancels the token, and every later
 * frame of the same drag is then dropped without looking at the curve: the graph advances its expected
 * curve before the updater runs, so a later frame could otherwise match a curve restored by Undo.
 */
export function applyDragRampMove(
  currentRamp: SpeedRamp | undefined,
  expected: readonly SpeedRampPoint[],
  token: RampDragToken,
  index: number, position: number, speed: number,
): SpeedRamp | undefined {
  if (token.cancelled) return undefined;
  const next = applyGuardedRampMove(currentRamp, expected, index, position, speed);
  if (!next) token.cancelled = true;
  return next;
}

/** Plot height and speed range of a linear graph, or undefined when the box cannot be drawn into. */
function graphScale(ceiling: number, height: number, padY: number) {
  if (![ceiling, height, padY].every((value) => Number.isFinite(value))) return undefined;
  const plot = height - 2 * padY;
  const range = ceiling - MIN_RAMP_SPEED;
  return Number.isFinite(plot) && plot > 0 && Number.isFinite(range) && range > 0 ? { plot, range } : undefined;
}

/** Y grows downwards: `ceiling` sits at `padY`, `MIN_RAMP_SPEED` at `height - padY`. */
export function speedToGraphY(speed: number, ceiling: number, height: number, padY: number): number {
  const scale = graphScale(ceiling, height, padY);
  if (!scale) return 0;
  // `Number.isFinite` is also false for non-numbers from untyped data; those sit on the floor.
  const value = Number.isFinite(speed) ? speed : MIN_RAMP_SPEED;
  return height - padY - (clamp(value, MIN_RAMP_SPEED, ceiling) - MIN_RAMP_SPEED) / scale.range * scale.plot;
}

export function graphYToSpeed(y: number, ceiling: number, height: number, padY: number): number {
  const scale = graphScale(ceiling, height, padY);
  if (!scale || !Number.isFinite(y)) return 1;
  const speed = MIN_RAMP_SPEED + (height - padY - y) / scale.plot * scale.range;
  return clamp(speed, MIN_RAMP_SPEED, Math.min(ceiling, MAX_RAMP_SPEED));
}
