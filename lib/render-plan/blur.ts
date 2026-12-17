import { masksAlphaAt } from "./mask";
import type { RGBA, SegmentMaskWire, VideoSegment } from "./types";

export const BLUR_FEATURE = "fx.blur" as const;
export const BLUR_MODES = ["gaussian", "mosaic"] as const;
export const BLUR_TARGETS = ["clip", "mask"] as const;
export const GAUSS_TAPS = [1, 6, 15, 20, 15, 6, 1] as const;
export const GAUSS_DENOMINATOR = 4096;
export const GAUSS_STEP_DIVISOR = 10000;
export const MOSAIC_BLOCK_DIVISOR = 1000;
export const MOSAIC_MIN_BLOCK = 2;
export type SegmentBlur = NonNullable<VideoSegment["blur"]>;
export type BlurSampler = (x: number, y: number) => RGBA;

export function normalizeBlur(raw: unknown, hasMasks: boolean): SegmentBlur | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { mode, intensity, target } = raw as Partial<SegmentBlur>;
  if (!mode || !BLUR_MODES.includes(mode) || typeof intensity !== "number" || !Number.isFinite(intensity) || intensity <= 0) return;
  const blur: SegmentBlur = { mode, intensity: Math.min(100, intensity) };
  if (target === "mask") {
    if (!hasMasks) return;
    blur.target = target;
  }
  return blur;
}

export const isBlurRegion = (raw: unknown) => normalizeBlur(raw, true)?.target === "mask";

function scaledIntensity(intensity: number, width: number, height: number) {
  if (![intensity, width, height].every(v => Number.isFinite(v) && v > 0) || intensity > 100) {
    throw new RangeError("Invalid blur intensity or picture size");
  }
  return intensity * Math.min(width, height);
}

export const gaussianStepPx = (intensity: number, width: number, height: number) =>
  scaledIntensity(intensity, width, height) / GAUSS_STEP_DIVISOR;

export const mosaicBlockPx = (intensity: number, width: number, height: number) =>
  Math.max(MOSAIC_MIN_BLOCK, Math.floor(scaledIntensity(intensity, width, height) / MOSAIC_BLOCK_DIVISOR + 0.5));

const clampQ = (q: number, size: number) => Math.max(0.5, Math.min(q, size - 0.5));

export function mosaicSamplePoint(x: number, y: number, block: number, width: number, height: number): [number, number] {
  const center = (q: number) => Math.floor(q / block) * block + Math.floor(block / 2) + 0.5;
  return [clampQ(center(x), width), clampQ(center(y), height)];
}

export function mosaicAt(sample: BlurSampler, x: number, y: number, block: number, width: number, height: number): RGBA {
  return sample(...mosaicSamplePoint(x, y, block, width, height));
}

export function gaussianAt(sample: BlurSampler, x: number, y: number, step: number, width: number, height: number): RGBA {
  const sum: RGBA = [0, 0, 0, 0];
  for (let j = -3; j <= 3; j++) {
    for (let i = -3; i <= 3; i++) {
      const pixel = sample(clampQ(x + i * step, width), clampQ(y + j * step, height));
      const weight = GAUSS_TAPS[i + 3] * GAUSS_TAPS[j + 3];
      for (let c = 0; c < 4; c++) sum[c] += weight * pixel[c];
    }
  }
  return sum.map(v => v / GAUSS_DENOMINATOR) as RGBA;
}

export function blurMix(original: RGBA, fx: RGBA, m: number): RGBA {
  const scale = fx[3] > 0 ? original[3] / fx[3] : 0;
  const channel = (c: number) => original[c] * (1 - m) + fx[c] * scale * m;
  return [channel(0), channel(1), channel(2), original[3]];
}

export function blurSegmentPixel(sample: BlurSampler, blur: SegmentBlur, masks: readonly SegmentMaskWire[] | undefined,
  x: number, y: number, t: number, width: number, height: number): RGBA {
  const m = masks ? masksAlphaAt(masks, x / width, y / height, t, width / height) : 1;
  if (blur.target === "mask" && m === 0) return sample(x, y);
  const fx = blur.mode === "gaussian"
    ? gaussianAt(sample, x, y, gaussianStepPx(blur.intensity, width, height), width, height)
    : mosaicAt(sample, x, y, mosaicBlockPx(blur.intensity, width, height), width, height);
  return blur.target === "mask" ? blurMix(sample(x, y), fx, m) : fx.map(v => v * m) as RGBA;
}

export function bilinearSampler(bytes: ArrayLike<number>, width: number, height: number): BlurSampler {
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const index = (v: number, size: number) => Math.max(0, Math.min(size - 1, v));
  const read = (x: number, y: number, c: number) => bytes[4 * (index(y, height) * width + index(x, width)) + c] / 255;
  return (x, y) => {
    const x0 = Math.floor(x - 0.5), y0 = Math.floor(y - 0.5);
    const row = (y: number, c: number) => lerp(read(x0, y, c), read(x0 + 1, y, c), x - 0.5 - x0);
    return [0, 1, 2, 3].map(c => lerp(row(y0, c), row(y0 + 1, c), y - 0.5 - y0)) as RGBA;
  };
}
