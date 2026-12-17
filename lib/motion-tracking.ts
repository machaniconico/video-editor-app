import type { ClipMask, MaskKeyframe } from "./editor-context";
import { luminance, mix } from "./engine/looks";
import { KEYFRAME_PROPERTY_LABELS, type Keyframe } from "./keyframes";
import { MAX_MASK_KEYFRAMES } from "./render-plan/mask";
import { unitRotation } from "./render-plan/transform";

/** Bounds in top-left picture coordinates, expressed as percentages. */
export interface TrackingRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LumaFrame {
  timeSec: number;
  width: number;
  height: number;
  luma: Float32Array;
  /** Original picture aspect. Null means the frame may include padding. */
  frameAspect?: number | null;
}

export interface TrackSample extends TrackingRegion {
  timeSec: number;
  confidence: number;
  lost: boolean;
}

export interface TrackOptions {
  searchRadiusPct?: number;
  minConfidence?: number;
  templateBlend?: number;
  maxAnalysisWidth?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface TrackResult {
  samples: TrackSample[];
  averageConfidence: number;
  lostCount: number;
  cancelled: boolean;
  frameAspect?: number;
}

export type TrackTargetMode = "mask" | "transform";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const finite = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? value : fallback;
const pixelSize = (value: number) => Number.isSafeInteger(value) && value > 0;
const MIN_VARIANCE = 1e-8;

/** Box-filter RGBA into Rec.709 luma on the 0–255 scale, retaining the picture aspect ratio. */
export function rgbaToLumaFrame(rgba: Uint8Array, width: number, height: number, timeSec: number, maxWidth = 160): LumaFrame {
  if (!pixelSize(width) || !pixelSize(height) || width * height > rgba.length / 4) {
    throw new RangeError("Invalid RGBA frame dimensions");
  }
  const outWidth = Math.min(width, Math.max(1, Math.floor(finite(maxWidth, 160))));
  const outHeight = Math.max(1, Math.round(height * outWidth / width));
  const luma = new Float32Array(outWidth * outHeight);
  const scaleX = width / outWidth;
  const scaleY = height / outHeight;
  const rgb: [number, number, number] = [0, 0, 0];
  for (let y = 0; y < outHeight; y++) {
    const top = y * scaleY;
    const bottom = Math.min(height, (y + 1) * scaleY);
    for (let x = 0; x < outWidth; x++) {
      const left = x * scaleX;
      const right = Math.min(width, (x + 1) * scaleX);
      let sum = 0;
      for (let row = Math.floor(top); row < bottom; row++) {
        const weightY = Math.min(row + 1, bottom) - Math.max(row, top);
        for (let col = Math.floor(left); col < right; col++) {
          const weightX = Math.min(col + 1, right) - Math.max(col, left);
          const i = (row * width + col) * 4;
          rgb[0] = rgba[i];
          rgb[1] = rgba[i + 1];
          rgb[2] = rgba[i + 2];
          sum += weightX * weightY * luminance(rgb);
        }
      }
      luma[y * outWidth + x] = sum / ((right - left) * (bottom - top));
    }
  }
  return { timeSec, width: outWidth, height: outHeight, luma };
}

function clampRegion(region: TrackingRegion): TrackingRegion {
  const width = clamp(finite(region.width, 0), 0, 100);
  const height = clamp(finite(region.height, 0), 0, 100);
  return {
    x: clamp(finite(region.x, 0), 0, 100 - width),
    y: clamp(finite(region.y, 0), 0, 100 - height),
    width,
    height,
  };
}

function frameIsUsable(frame: LumaFrame): boolean {
  return pixelSize(frame.width) && pixelSize(frame.height) && frame.width * frame.height <= frame.luma.length;
}

function templateVariance(values: Float32Array, count: number): { sum: number; variance: number } {
  let sum = 0;
  let squares = 0;
  for (let i = 0; i < count; i++) {
    sum += values[i];
    squares += values[i] * values[i];
  }
  return { sum, variance: squares - sum * sum / count };
}

function peakOffset(left: number, center: number, right: number): number {
  const curvature = left + right - 2 * center;
  return curvature < -MIN_VARIANCE ? clamp((left - right) / (2 * curvature), -0.5, 0.5) : 0;
}

export function trackRegionStep(
  template: Float32Array, tw: number, th: number, frame: LumaFrame, prevRegion: TrackingRegion, opts: TrackOptions = {},
): TrackSample {
  const region = clampRegion(prevRegion);
  const stationary: TrackSample = { ...region, timeSec: finite(frame.timeSec, 0), confidence: 0, lost: true };
  const { width, height, luma } = frame;
  const count = tw * th;
  if (!frameIsUsable(frame) || !pixelSize(tw) || !pixelSize(th) || tw > width || th > height || count > template.length) {
    return stationary;
  }
  const varianceFloor = count * MIN_VARIANCE;
  const { sum: templateSum, variance: varianceT } = templateVariance(template, count);
  if (!(varianceT > varianceFloor)) return stationary;

  const maxX = width - tw;
  const maxY = height - th;
  const fromX = clamp(region.x * width / 100, 0, maxX);
  const fromY = clamp(region.y * height / 100, 0, maxY);
  const radius = clamp(finite(opts.searchRadiusPct, 12), 0, 100) / 100;
  const radiusX = Math.ceil(radius * width);
  const radiusY = Math.ceil(radius * height);
  const minSearchX = Math.max(0, Math.round(fromX) - radiusX);
  const maxSearchX = Math.min(maxX, Math.round(fromX) + radiusX);
  const minSearchY = Math.max(0, Math.round(fromY) - radiusY);
  const maxSearchY = Math.min(maxY, Math.round(fromY) + radiusY);

  function correlate(x: number, y: number): number {
    let dot = 0;
    let sum = 0;
    let squares = 0;
    let i = 0;
    for (let row = y; row < y + th; row++) {
      let j = row * width + x;
      for (let col = 0; col < tw; col++, i++, j++) {
        const pixel = luma[j];
        sum += pixel;
        squares += pixel * pixel;
        dot += pixel * template[i];
      }
    }
    const variance = squares - sum * sum / count;
    return variance > varianceFloor
      ? clamp((dot - sum * templateSum / count) / Math.sqrt(variance * varianceT), -1, 1)
      : Number.NaN;
  }

  let bestX = Math.round(fromX);
  let bestY = Math.round(fromY);
  let best = -Infinity;
  let bestDistance = Infinity;
  function consider(x: number, y: number) {
    const score = correlate(x, y);
    const distance = (x - fromX) ** 2 + (y - fromY) ** 2;
    if (score > best || (score === best && distance < bestDistance)) {
      best = score;
      bestX = x;
      bestY = y;
      bestDistance = distance;
    }
  }

  // A one-pixel refinement tests the coarse winner's neighbors. If the peak is
  // weak, check the other grid positions as well, since textured targets can
  // decorrelate when an odd-pixel shift is sampled on only the coarse grid.
  for (let y = minSearchY; y <= maxSearchY; y += 2) {
    for (let x = minSearchX; x <= maxSearchX; x += 2) consider(x, y);
  }
  const left = Math.max(minSearchX, bestX - 1);
  const right = Math.min(maxSearchX, bestX + 1);
  const top = Math.max(minSearchY, bestY - 1);
  const bottom = Math.min(maxSearchY, bestY + 1);
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) consider(x, y);
  }
  if (best < 0.92) {
    for (let y = minSearchY; y <= maxSearchY; y++) {
      for (let x = minSearchX; x <= maxSearchX; x++) {
        if ((x - minSearchX) % 2 || (y - minSearchY) % 2) consider(x, y);
      }
    }
  }

  if (!(best > 0)) return stationary;
  if (best < clamp(finite(opts.minConfidence, 0.55), 0, 1)) return { ...stationary, confidence: best };
  const dx = bestX > minSearchX && bestX < maxSearchX
    ? peakOffset(correlate(bestX - 1, bestY), best, correlate(bestX + 1, bestY)) : 0;
  const dy = bestY > minSearchY && bestY < maxSearchY
    ? peakOffset(correlate(bestX, bestY - 1), best, correlate(bestX, bestY + 1)) : 0;
  return {
    ...clampRegion({ ...region, x: (bestX + dx) * 100 / width, y: (bestY + dy) * 100 / height }),
    timeSec: stationary.timeSec,
    confidence: best,
    lost: false,
  };
}

function bilinear(luma: Float32Array, width: number, height: number, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  return mix(
    mix(luma[y0 * width + x0], luma[y0 * width + x1], x - x0),
    mix(luma[y1 * width + x0], luma[y1 * width + x1], x - x0),
    y - y0,
  );
}

function blendWindow(template: Float32Array, tw: number, th: number, frame: LumaFrame, region: TrackingRegion, blend: number) {
  const left = clamp(region.x * frame.width / 100, 0, frame.width - tw);
  const top = clamp(region.y * frame.height / 100, 0, frame.height - th);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const i = y * tw + x;
      template[i] = mix(template[i], bilinear(frame.luma, frame.width, frame.height, left + x, top + y), blend);
    }
  }
}

/** Keep the current template and finished samples while consuming one frame at a time. */
export function createRegionTracker(initialRegion: TrackingRegion, total: number, opts: TrackOptions = {}) {
  let region = clampRegion(initialRegion);
  const samples: TrackSample[] = [];
  const blend = clamp(finite(opts.templateBlend, 0.15), 0, 1);
  let model: { template: Float32Array; tw: number; th: number; width: number; height: number } | undefined;
  let totalConfidence = 0;
  let lostCount = 0;

  return {
    addFrame(frame: LumaFrame) {
      if (opts.signal?.aborted) return;
      let sample: TrackSample;
      if (!model) {
        const usable = frameIsUsable(frame) && region.width > 0 && region.height > 0;
        const tw = usable ? Math.max(1, Math.round(frame.width * region.width / 100)) : 0;
        const th = usable ? Math.max(1, Math.round(frame.height * region.height / 100)) : 0;
        const template = new Float32Array(tw * th);
        if (usable) blendWindow(template, tw, th, frame, region, 1);
        model = { template, tw, th, width: frame.width, height: frame.height };
        const textured = usable && templateVariance(template, template.length).variance > template.length * MIN_VARIANCE;
        sample = { ...region, timeSec: finite(frame.timeSec, 0), confidence: textured ? 1 : 0, lost: !textured };
      } else if (frame.width !== model.width || frame.height !== model.height) {
        sample = { ...region, timeSec: finite(frame.timeSec, 0), confidence: 0, lost: true };
      } else {
        const { template, tw, th } = model;
        sample = trackRegionStep(template, tw, th, frame, region, opts);
        if (!sample.lost && sample.confidence >= 0.65 && blend > 0) blendWindow(template, tw, th, frame, sample, blend);
        region = { x: sample.x, y: sample.y, width: sample.width, height: sample.height };
      }
      samples.push(sample);
      totalConfidence += sample.confidence;
      lostCount += Number(sample.lost);
      opts.onProgress?.(samples.length, total);
    },
    result(): TrackResult {
      return {
        samples: [...samples],
        averageConfidence: samples.length ? totalConfidence / samples.length : 0,
        lostCount,
        cancelled: opts.signal?.aborted ?? false,
      };
    },
  };
}

export function trackRegionSequence(frames: readonly LumaFrame[], initialRegion: TrackingRegion, opts: TrackOptions = {}): TrackResult {
  const tracker = createRegionTracker(initialRegion, frames.length, opts);
  for (const frame of frames) {
    if (opts.signal?.aborted) break;
    tracker.addFrame(frame);
  }
  return tracker.result();
}

export interface TimedPoint {
  timeSec: number;
  x: number;
  y: number;
}

/**
 * Ramer–Douglas–Peucker over time-ordered points. The error of dropping a point is its distance
 * from the position that linear keyframe interpolation between the kept neighbours yields at the
 * point's own time, so a pause followed by fast motion keeps the keyframe where the motion starts.
 */
export function simplifyTimedPoints<T extends TimedPoint>(
  points: readonly T[], tolerancePct = 0.6, maxCount = MAX_MASK_KEYFRAMES,
): T[] {
  const cap = Math.max(0, Math.floor(finite(maxCount, MAX_MASK_KEYFRAMES)));
  if (!cap || points.length <= 1) return points.slice(0, cap);
  if (cap === 1) return [points[0]];
  const toleranceSq = Math.max(0, finite(tolerancePct, 0.6)) ** 2;
  const keep = new Set([0, points.length - 1]);
  const pending: { start: number; end: number; split: number; error: number }[] = [];

  function inspect(start: number, end: number) {
    const a = points[start];
    const b = points[end];
    const dt = b.timeSec - a.timeSec;
    let error = toleranceSq;
    let split = start;
    for (let i = start + 1; i < end; i++) {
      const p = points[i];
      const u = dt > 0 ? clamp((p.timeSec - a.timeSec) / dt, 0, 1) : 0;
      const distanceSq = (p.x - (a.x + (b.x - a.x) * u)) ** 2 + (p.y - (a.y + (b.y - a.y) * u)) ** 2;
      if (distanceSq > error) {
        error = distanceSq;
        split = i;
      }
    }
    if (split > start) pending.push({ start, end, split, error });
  }

  // Spend the keyframe budget on the largest remaining RDP errors first.
  inspect(0, points.length - 1);
  while (pending.length && keep.size < cap) {
    const farthest = pending.reduce((best, entry, i) => entry.error > pending[best].error ? i : best, 0);
    const [{ start, end, split }] = pending.splice(farthest, 1);
    keep.add(split);
    inspect(start, split);
    inspect(split, end);
  }
  return points.filter((_, index) => keep.has(index));
}

export function simplifyTrackSamples(
  samples: readonly TrackSample[], tolerancePct = 0.6, maxCount = MAX_MASK_KEYFRAMES,
): TrackSample[] {
  return simplifyTimedPoints(samples, tolerancePct, maxCount);
}

interface KeyframeOptions {
  idPrefix?: string;
  maxCount?: number;
  tolerancePct?: number;
}

/** A constant value, or the value the clip has at a clip-relative time. */
type TimedValue = number | ((timeSec: number) => number);

interface TransformKeyframeOptions extends KeyframeOptions {
  existingKeyframes?: readonly Keyframe[];
  baseX?: number;
  baseY?: number;
  /** Contained picture size as a fraction of the output canvas (see `trackingContainScales`). */
  scaleX?: number;
  scaleY?: number;
  /** Clip scale in percent (100 = unscaled), as the `scale` keyframe stores it. */
  scalePct?: TimedValue;
  /** Clip rotation in degrees, clockwise on screen, as the `rotation` keyframe stores it. */
  rotationDeg?: TimedValue;
  /** Output width / height. Defaults to 16:9. */
  outputAspect?: number;
}

export interface TrackingCrop {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

// Same sanitizing as the render plan: a finite percent in [0, 45], anything else is 0.
const cropInset = (value: number | undefined) => clamp(finite(value, 0), 0, 45);

/**
 * Size of the contained picture as fractions of the output canvas. Tracked coordinates are
 * percentages of the cropped picture, and export fits the cropped picture with `contain`.
 */
export function trackingContainScales(frameAspect?: number, outputAspect?: number, crop?: TrackingCrop | null) {
  const output = finite(outputAspect, 0);
  const keptX = 100 - cropInset(crop?.left) - cropInset(crop?.right);
  const keptY = 100 - cropInset(crop?.top) - cropInset(crop?.bottom);
  const frame = finite(frameAspect, 0) * keptX / keptY;
  if (!(frame > 0) || !Number.isFinite(frame) || !(output > 0)) return { scaleX: 1, scaleY: 1 };
  return { scaleX: Math.min(1, frame / output), scaleY: Math.min(1, output / frame) };
}

function validSample(sample: TrackSample) {
  return Number.isFinite(sample.x) && Number.isFinite(sample.y)
    && Number.isFinite(sample.timeSec) && sample.timeSec >= 0;
}

function orderTrackedSamples(samples: readonly TrackSample[], first: TrackSample | undefined = samples.find(validSample)): TrackSample[] {
  if (!first) return [];
  const times = new Map<number, TrackSample>();
  for (const sample of samples) if (!sample.lost && validSample(sample)) times.set(sample.timeSec, sample);
  times.set(first.timeSec, first);
  return [...times.values()].sort((a, b) => a.timeSec - b.timeSec);
}

export function trackSamplesToMaskKeyframes(
  samples: readonly TrackSample[], baseMask: Pick<ClipMask, "width" | "height" | "rotation">, opts: KeyframeOptions = {},
): MaskKeyframe[] {
  const count = Math.min(MAX_MASK_KEYFRAMES, finite(opts.maxCount, MAX_MASK_KEYFRAMES));
  const path = simplifyTrackSamples(orderTrackedSamples(samples), opts.tolerancePct, count);
  return path.map((sample, i) => ({
    id: `${opts.idPrefix ?? "motion-mask"}-${i}`,
    time: sample.timeSec,
    x: clamp(sample.x, 0, 100),
    y: clamp(sample.y, 0, 100),
    width: clamp(finite(baseMask.width, 0), 0, 100),
    height: clamp(finite(baseMask.height, 0), 0, 100),
    rotation: clamp(finite(baseMask.rotation, 0), -360, 360),
    easing: "linear",
  }));
}

function timedValue(value: TimedValue | undefined, timeSec: number, fallback: number): number {
  return finite(typeof value === "function" ? value(timeSec) : value, fallback);
}

export function trackSamplesToTransformKeyframes(
  samples: readonly TrackSample[], opts: TransformKeyframeOptions = {},
): Keyframe[] {
  const keys = (opts.existingKeyframes ?? []).filter(({ property }) => property !== "x" && property !== "y");
  const origin = samples.find(validSample);
  if (origin) {
    const base = { x: finite(opts.baseX, 0), y: finite(opts.baseY, 0) };
    const fit = { x: finite(opts.scaleX, 1), y: finite(opts.scaleY, 1) };
    const scaleX = fit.x > 0 ? fit.x : 1;
    const scaleY = fit.y > 0 ? fit.y : 1;
    const requestedAspect = finite(opts.outputAspect, 0);
    const aspect = requestedAspect > 0 ? requestedAspect : 16 / 9;
    // Clip scale and rotation as transformMatrix applies them about the canvas centre, in pixels:
    // (px, py) -> s * (cos px - sin py, sin px + cos py). Inputs and outputs are percent of the
    // canvas width (x) and height (y), so the aspect converts between the two pixel axes.
    const linearAt = (timeSec: number) => {
      const s = timedValue(opts.scalePct, timeSec, 100) / 100;
      const [cos, sin] = unitRotation(timedValue(opts.rotationDeg, timeSec, 0));
      return (x: number, y: number) => ({ x: s * (cos * x - sin * y / aspect), y: s * (sin * x * aspect + cos * y) });
    };
    const center = (sample: TrackSample) => ({
      x: sample.x + finite(sample.width, 0) / 2,
      y: sample.y + finite(sample.height, 0) / 2,
    });
    const start = center(origin);
    // Subject position relative to the canvas centre at the origin, in canvas percent.
    const anchor = { x: (start.x - 50) * scaleX, y: (start.y - 50) * scaleY };
    const atOrigin = linearAt(origin.timeSec)(anchor.x, anchor.y);
    const limits = { x: KEYFRAME_PROPERTY_LABELS.x, y: KEYFRAME_PROPERTY_LABELS.y };
    // Compute every translation first, then simplify the emitted values: a time-varying clip scale
    // or rotation moves the translation even while the tracked subject stands still.
    const translations = orderTrackedSamples(samples, origin).map((sample) => {
      // Screen position = centre + translation + M(t)(P(t) - centre). Holding it at its origin value
      // gives translation(t) = base - [M(t)(P(t) - P0) + M(t)(P0 - centre) - M0(P0 - centre)].
      const linear = linearAt(sample.timeSec);
      const point = center(sample);
      const moved = linear((point.x - start.x) * scaleX, (point.y - start.y) * scaleY);
      const drift = linear(anchor.x, anchor.y);
      return {
        timeSec: sample.timeSec,
        x: clamp(base.x - (moved.x + (drift.x - atOrigin.x)), limits.x.min, limits.x.max),
        y: clamp(base.y - (moved.y + (drift.y - atOrigin.y)), limits.y.min, limits.y.max),
      };
    });
    const path = simplifyTimedPoints(translations, opts.tolerancePct, opts.maxCount);
    for (const [i, translation] of path.entries()) {
      for (const property of ["x", "y"] as const) {
        keys.push({
          id: `${opts.idPrefix ?? "motion-transform"}-${property}-${i}`, time: translation.timeSec,
          property, value: translation[property], easing: "linear",
        });
      }
    }
  }
  return keys.sort((a, b) => a.time - b.time);
}
