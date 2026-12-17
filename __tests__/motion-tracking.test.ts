import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { TimelineClip, VideoProject } from "../lib/editor-context";
import { runClipMotionTracking, runTimelineMotionTracking, type FrameProvider } from "../lib/motion-tracking-service";
import { interpolateKeyframes, type Keyframe } from "../lib/keyframes";
import {
  rgbaToLumaFrame, simplifyTrackSamples, trackRegionSequence, trackRegionStep,
  trackingContainScales, trackSamplesToMaskKeyframes, trackSamplesToTransformKeyframes,
  type LumaFrame, type TrackSample,
} from "../lib/motion-tracking";
import { MAX_MASK_KEYFRAMES } from "../lib/render-plan/mask";
import { normalizeTransformKeys, transformAt, transformMatrix } from "../lib/render-plan/transform";

const width = 100;
const height = 80;
const patchSize = 16;
const texture = Float32Array.from({ length: patchSize ** 2 }, (_, i) => ((Math.imul(i + 17, 2_654_435_761) >>> 16) % 179) / 255 + 0.15);
const initial = { x: 11, y: 12.5, width: 16, height: 20 };

function patchFrame(timeSec: number, x: number, y: number, occluded = false): LumaFrame {
  const luma = new Float32Array(width * height).fill(0.1);
  if (!occluded) {
    for (let row = 0; row < patchSize; row++) {
      luma.set(texture.subarray(row * patchSize, (row + 1) * patchSize), (y + row) * width + x);
    }
  }
  return { timeSec, width, height, luma };
}

function sample(timeSec: number, x: number, y: number): TrackSample {
  return { timeSec, x, y, width: 20, height: 30, confidence: 1, lost: false };
}

describe("motion tracking engine", () => {
  it("box filters each RGBA pixel's Rec.709 luma, including partial source pixels", () => {
    const rgba = Uint8Array.of(255, 0, 0, 0, 0, 255, 0, 255, 0, 0, 255, 255);
    const frame = rgbaToLumaFrame(rgba, 3, 1, 2, 2);
    expect(frame).toMatchObject({ width: 2, height: 1, timeSec: 2 });
    expect(frame.luma[0]).toBeCloseTo((0.2126 + 0.7152 / 2) * 255 / 1.5);
    expect(frame.luma[1]).toBeCloseTo((0.0722 + 0.7152 / 2) * 255 / 1.5);
    expect(() => rgbaToLumaFrame(rgba, 3, 2, 2)).toThrow(RangeError);
  });

  it("tracks a diagonally shifting textured patch across 18 frames and both sampling phases", () => {
    const frames = Array.from({ length: 18 }, (_, i) => patchFrame(i / 4, 11 + 3 * i, 10 + 2 * i));
    const result = trackRegionSequence(frames, initial);
    expect(result.lostCount).toBe(0);
    expect(result.averageConfidence).toBeGreaterThan(0.9);
    expect(result.samples).toHaveLength(frames.length);
    result.samples.forEach((point, i) => {
      expect(Math.abs(point.x - (11 + 3 * i))).toBeLessThanOrEqual(1.5);
      expect(Math.abs(point.y - (10 + 2 * i) * 100 / height)).toBeLessThanOrEqual(1.5);
    });
  });

  it("refines both coordinates to subpixel precision", () => {
    const smooth = (x: number, y: number) =>
      0.5 + 0.16 * Math.cos(x / 2) * Math.sin(y / 3) + 0.22 * Math.cos((x + y) / 7);
    const left = 16;
    const top = 20;
    const dx = 3.35;
    const dy = 2.4;
    const template = Float32Array.from({ length: patchSize ** 2 }, (_, i) => smooth(i % patchSize, Math.floor(i / patchSize)));
    const luma = Float32Array.from({ length: width * height }, (_, i) =>
      smooth(i % width - left - dx, Math.floor(i / width) - top - dy));
    const point = trackRegionStep(template, patchSize, patchSize, { timeSec: 1, width, height, luma }, { ...initial, x: left, y: top * 100 / height });
    expect(point.lost).toBe(false);
    expect(Math.abs(point.x - left - dx)).toBeLessThan(0.18);
    expect(Math.abs(point.y * height / 100 - top - dy)).toBeLessThan(0.18);
  });

  it("holds position through a flat occlusion and recovers with the previous texture", () => {
    const result = trackRegionSequence([
      patchFrame(0, 11, 10), patchFrame(0.25, 14, 12), patchFrame(0.5, 0, 0, true), patchFrame(0.75, 19, 15),
    ], initial);
    expect(result.samples[2]).toMatchObject({ x: result.samples[1].x, y: result.samples[1].y, confidence: 0, lost: true });
    expect(result.samples[3].lost).toBe(false);
    expect(Math.abs(result.samples[3].x - 19)).toBeLessThan(1);
    expect(result.lostCount).toBe(1);
  });

  it("keeps a flat template finite, stationary, and inside the frame", () => {
    const point = trackRegionStep(new Float32Array(patchSize ** 2), patchSize, patchSize, patchFrame(1, 12, 10), {
      x: 95, y: -5, width: 95, height: 16,
    });
    expect(point).toEqual({ x: 5, y: 0, width: 95, height: 16, confidence: 0, lost: true, timeSec: 1 });
  });

  it("reports progress and halts on abort", () => {
    const abort = new AbortController();
    const progress: [number, number][] = [];
    const result = trackRegionSequence([patchFrame(0, 11, 10), patchFrame(1, 12, 11), patchFrame(2, 13, 12)], initial, {
      signal: abort.signal,
      onProgress(done, total) {
        progress.push([done, total]);
        if (done === 2) abort.abort();
      },
    });
    expect(progress).toEqual([[1, 3], [2, 3]]);
    expect(result.cancelled).toBe(true);
    expect(result.samples).toHaveLength(2);
  });
});

describe("motion tracking keyframes", () => {
  it("simplifies a straight path and retains corners and endpoints within the cap", () => {
    const straight = Array.from({ length: 12 }, (_, i) => sample(i, i * 2, i * 4));
    expect(simplifyTrackSamples(straight)).toEqual([straight[0], straight[11]]);
    const corner = [sample(0, 0, 0), sample(1, 5, 0), sample(2, 10, 0), sample(3, 10, 5), sample(4, 10, 10)];
    expect(simplifyTrackSamples(corner, 0.6, 3)).toEqual([corner[0], corner[2], corner[4]]);
    const zigzag = Array.from({ length: 300 }, (_, i) => sample(i, i / 3, 40 * (i % 2)));
    const keys = trackSamplesToMaskKeyframes(zigzag, { width: 20, height: 30 }, { maxCount: 999, tolerancePct: 0 });
    expect(keys).toHaveLength(MAX_MASK_KEYFRAMES);
    expect(keys[0].time).toBe(0);
    expect(keys.at(-1)?.time).toBe(299);
  });

  it("keeps the keyframe where a pause turns into fast motion (time-aware simplification)", () => {
    const pauseThenMove = [sample(0, 10, 40), sample(1, 10, 40), sample(2, 50, 40)];
    expect(simplifyTrackSamples(pauseThenMove)).toEqual(pauseThenMove);
    const keys = trackSamplesToMaskKeyframes(pauseThenMove, { width: 20, height: 30 });
    expect(keys.map(({ time }) => time)).toEqual([0, 1, 2]);
    const xAt = (time: number) => {
      const next = keys.findIndex((key) => key.time >= time);
      if (keys[next].time === time) return keys[next].x;
      const [a, b] = [keys[next - 1], keys[next]];
      return a.x + (b.x - a.x) * (time - a.time) / (b.time - a.time);
    };
    expect(xAt(1)).toBe(10);
    expect(xAt(0.5)).toBe(10);
    expect(xAt(1.5)).toBe(30);
  });

  it("simplifies the computed translations so a scale animation on a still subject keeps its keyframes", () => {
    const existing: Keyframe[] = [
      { id: "s0", property: "scale", time: 0, value: 100, easing: "linear" },
      { id: "s1", property: "scale", time: 1, value: 200, easing: "linear" },
      { id: "s2", property: "scale", time: 2, value: 100, easing: "linear" },
    ];
    // Subject centre at (70%, 50%) of a 1000×1000 canvas that the picture fills.
    const still = [0, 1, 2].map((t) => sample(t, 60, 35));
    const transformKeys = normalizeTransformKeys(existing, 0);
    const generated = trackSamplesToTransformKeyframes(still, {
      existingKeyframes: existing, outputAspect: 1, ...trackingContainScales(1, 1),
      scalePct: (t) => transformAt(transformKeys, t).scale * 100,
      rotationDeg: (t) => transformAt(transformKeys, t).rotation,
    });
    expect(generated.filter(({ property }) => property === "x").map(({ time }) => time)).toEqual([0, 1, 2]);
    const keys = normalizeTransformKeys(generated, 0);
    for (const t of [0, 1, 2]) {
      const m = transformMatrix(transformAt(keys, t), 1000, 1000);
      expect(Math.abs(m.a * 700 + m.c * 500 + m.tx - 700)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(m.b * 700 + m.d * 500 + m.ty - 500)).toBeLessThanOrEqual(0.05);
    }
  });

  it("sorts and clamps mask keyframes with finite values", () => {
    const input = [sample(3, 120, -15), sample(1, -1, 110), sample(Number.NaN, 20, 30)];
    expect(trackSamplesToMaskKeyframes(input, { width: 108, height: Number.NaN, rotation: -400 }, { idPrefix: "track" })).toEqual([
      { id: "track-0", time: 1, x: 0, y: 100, width: 100, height: 0, rotation: -360, easing: "linear" },
      { id: "track-1", time: 3, x: 100, y: 0, width: 100, height: 0, rotation: -360, easing: "linear" },
    ]);
  });

  it("uses relative clamped translations and preserves scale, rotation and opacity", () => {
    const existing: Keyframe[] = (["x", "scale", "rotation", "opacity"] as const).map((property, i) => ({
      id: property, property, time: i, value: i + 10, easing: "ease-in",
    }));
    const keys = trackSamplesToTransformKeyframes([sample(1, 10, 20), sample(3, 150, -100)], { existingKeyframes: existing });
    expect(keys.map(({ time }) => time)).toEqual([1, 1, 1, 2, 3, 3, 3]);
    expect(keys.filter(({ property }) => property === "x").map(({ value }) => value)).toEqual([0, -100]);
    expect(keys.filter(({ property }) => property === "y").map(({ value }) => value)).toEqual([0, 100]);
    expect(keys.filter(({ property }) => property !== "x" && property !== "y")).toEqual(existing.slice(1));
  });

  it("counters a positive picture displacement with negative translation on the canvas", () => {
    const samples = [sample(0, 30, 40), sample(1, 40, 40)];
    const generated = trackSamplesToTransformKeyframes(samples);
    expect(generated.filter(({ property }) => property === "x").map(({ value }) => value)).toEqual([0, -10]);
    const keys = normalizeTransformKeys(generated, 0);
    const screenX = samples.map((point) => {
      const transform = transformAt(keys, point.timeSec);
      const matrix = transformMatrix(transform, 100, 100);
      return matrix.a * point.x + matrix.c * point.y + matrix.tx;
    });
    expect(screenX).toEqual([30, 30]);
  });

  it("uses the starting translation and the letterboxed picture dimensions", () => {
    const existing: Keyframe[] = [
      { id: "before", property: "x", time: 0, value: 10, easing: "linear" },
      { id: "after", property: "x", time: 2, value: 30, easing: "linear" },
    ];
    const scales = trackingContainScales(16 / 9, 9 / 16);
    const keys = trackSamplesToTransformKeyframes([sample(1, 20, 20), sample(2, 30, 30)], {
      baseX: interpolateKeyframes(existing, "x", 1), ...scales,
    });
    expect(keys.filter(({ property }) => property === "x").map(({ value }) => value)).toEqual([20, 10]);
    expect(keys.find(({ time, property }) => time === 2 && property === "y")?.value).toBeCloseTo(-10 * (9 / 16) ** 2);
    expect(trackingContainScales(undefined, 9 / 16)).toEqual({ scaleX: 1, scaleY: 1 });
    expect(trackingContainScales(16 / 9)).toEqual({ scaleX: 1, scaleY: 1 });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("falls back to unit scale for %s", (scale) => {
    const keys = trackSamplesToTransformKeyframes([sample(1, 20, 20), sample(2, 30, 30)], { scaleX: scale, scaleY: scale });
    expect(keys.filter(({ time }) => time === 2).map(({ value }) => value)).toEqual([-10, -10]);
  });

  it("omits lost samples in both paths while retaining the original anchor", () => {
    const first = { ...sample(0, 20, 20), lost: true };
    const duplicate = { ...sample(0, 80, 80), lost: true };
    const lost = { ...sample(1, 80, 0), lost: true };
    const recovered = sample(2, 30, 30);
    const trailing = { ...sample(3, 0, 80), lost: true };
    const input = [first, duplicate, lost, recovered, trailing];
    expect(trackSamplesToMaskKeyframes(input, first).map(({ time, x }) => [time, x])).toEqual([[0, 20], [2, 30]]);
    expect(trackSamplesToTransformKeyframes(input).filter(({ property }) => property === "x")
      .map(({ time, value }) => [time, value])).toEqual([[0, 0], [2, -10]]);
    expect(trackSamplesToMaskKeyframes([first, lost], first).map(({ time }) => time)).toEqual([0]);
    expect(trackSamplesToTransformKeyframes([first, lost]).map(({ time }) => time)).toEqual([0, 0]);
  });
});

describe("motion tracking screen-space invariance", () => {
  const outWidth = 1920;
  const outHeight = 1080;
  type Crop = { top: number; right: number; bottom: number; left: number };
  const noCrop: Crop = { top: 0, right: 0, bottom: 0, left: 0 };

  // Independent of trackingContainScales: fit the cropped source into the canvas in pixels.
  function containRect(sourceAspect: number, crop: Crop) {
    const aspect = sourceAspect * (100 - crop.left - crop.right) / (100 - crop.top - crop.bottom);
    const w = Math.min(outWidth, outHeight * aspect);
    const h = Math.min(outHeight, outWidth / aspect);
    return { left: (outWidth - w) / 2, top: (outHeight - h) / 2, w, h };
  }

  function screenPositions(
    samples: TrackSample[], existing: Keyframe[], sourceAspect: number, crop: Crop,
  ) {
    const scales = trackingContainScales(sourceAspect, outWidth / outHeight, crop);
    const transformKeys = normalizeTransformKeys(existing, 0);
    const generated = trackSamplesToTransformKeyframes(samples, {
      existingKeyframes: existing, ...scales, outputAspect: outWidth / outHeight,
      scalePct: (t) => transformAt(transformKeys, t).scale * 100,
      rotationDeg: (t) => transformAt(transformKeys, t).rotation,
    });
    const keys = normalizeTransformKeys(generated, 0);
    const rect = containRect(sourceAspect, crop);
    return {
      generated,
      screen: samples.map((point) => {
        const m = transformMatrix(transformAt(keys, point.timeSec), outWidth, outHeight);
        const px = rect.left + (point.x + point.width / 2) / 100 * rect.w;
        const py = rect.top + (point.y + point.height / 2) / 100 * rect.h;
        return { x: m.a * px + m.c * py + m.tx, y: m.b * px + m.d * py + m.ty };
      }),
    };
  }

  function expectFixed(screen: { x: number; y: number }[]) {
    for (const point of screen.slice(1)) {
      expect(Math.abs(point.x - screen[0].x)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(point.y - screen[0].y)).toBeLessThanOrEqual(0.05);
    }
  }

  const moving = [sample(0, 30, 30), sample(1, 36, 34), sample(2, 41, 27)];
  const constant = (property: "scale" | "rotation", value: number): Keyframe =>
    ({ id: property, property, time: 0, value, easing: "linear" });

  it("halves the x keyframe for a 25% left/right crop of a 16:9 source on 16:9 output", () => {
    const crop = { top: 0, right: 25, bottom: 0, left: 25 };
    expect(trackingContainScales(16 / 9, 16 / 9, crop)).toEqual({ scaleX: 0.5, scaleY: 1 });
    const { generated, screen } = screenPositions([sample(0, 30, 40), sample(1, 40, 40)], [], 16 / 9, crop);
    expect(generated.filter(({ property }) => property === "x").map(({ value }) => value)).toEqual([0, -5]);
    expectFixed(screen);
  });

  it("sanitizes crop like the render plan and ignores unusable aspects", () => {
    expect(trackingContainScales(16 / 9, 16 / 9, { left: 80, right: Number.NaN, top: -5 }))
      .toEqual(trackingContainScales(16 / 9, 16 / 9, { left: 45 }));
    expect(trackingContainScales(16 / 9, 16 / 9, null)).toEqual({ scaleX: 1, scaleY: 1 });
    expect(trackingContainScales(Number.POSITIVE_INFINITY, 16 / 9, noCrop)).toEqual({ scaleX: 1, scaleY: 1 });
  });

  it("keeps the subject fixed under a 150% clip scale", () => {
    const { generated, screen } = screenPositions([sample(0, 30, 40), sample(1, 40, 40)], [constant("scale", 150)], 16 / 9, noCrop);
    expect(generated.filter(({ property }) => property === "x").map(({ value }) => value)).toEqual([0, -15]);
    expectFixed(screen);
    expectFixed(screenPositions(moving, [constant("scale", 150)], 16 / 9, noCrop).screen);
  });

  it("keeps the subject fixed under 150% scale and 30° rotation on 16:9 output", () => {
    expectFixed(screenPositions(moving, [constant("scale", 150), constant("rotation", 30)], 16 / 9, noCrop).screen);
    expectFixed(screenPositions(moving, [constant("scale", 150), constant("rotation", -30)], 4 / 3, noCrop).screen);
  });

  it("keeps the subject fixed with a crop and a scale and rotation that change over time", () => {
    const crop = { top: 0, right: 25, bottom: 0, left: 25 };
    expectFixed(screenPositions(moving, [], 16 / 9, crop).screen);
    const animated: Keyframe[] = [
      { id: "s0", property: "scale", time: 0, value: 100, easing: "linear" },
      { id: "s1", property: "scale", time: 2, value: 140, easing: "linear" },
      { id: "r0", property: "rotation", time: 0, value: 0, easing: "linear" },
      { id: "r1", property: "rotation", time: 2, value: 20, easing: "linear" },
    ];
    expectFixed(screenPositions(moving, animated, 16 / 9, { top: 10, right: 5, bottom: 0, left: 15 }).screen);
  });
});

it("offers motion tracking controls in the mask panel", () => {
  const panel = readFileSync(new URL("../components/editor/mask-fx-panels.tsx", import.meta.url), "utf8");
  expect(panel).toMatch(/export function MotionTrackingControls\b/);
  expect(panel).toContain("<MotionTrackingControls");
  for (const action of ["start", "cancel", "clear", "target-mask", "target-transform"]) {
    expect(panel).toContain(`motion-track-${action}`);
  }
});

const nativeFrames = vi.hoisted(() => ({
  renderFrameVersion: 1,
  platform: { OS: "ios" },
  renderFrame: vi.fn(),
  cancelFrame: vi.fn(),
  thumbnail: vi.fn(),
  read: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("react-native", () => ({ Platform: nativeFrames.platform }));
vi.mock("../modules/native-export", () => ({ default: nativeFrames }));
vi.mock("expo-video-thumbnails", () => ({ getThumbnailAsync: nativeFrames.thumbnail }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache/" },
  File: class {
    uri: string;
    exists = true;
    constructor(parent: string, name = "") {
      this.uri = parent + name;
    }
    bytes() {
      return nativeFrames.read(this.uri);
    }
    delete() {
      nativeFrames.remove(this.uri);
    }
  },
}));

const serviceClip: TimelineClip = {
  id: "test-clip", name: "Test", sourceUri: "file:///video.mp4", duration: 9,
  trimStart: 3, trimEnd: 5.02, timelineOffset: 5, speed: 1, volume: 1,
};
const serviceProject: VideoProject = {
  id: "test-project", title: "Test", videoUri: "file:///different.mp4", thumbnailUri: null,
  duration: 9, createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 9,
  filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
};
const serviceInputs = { project: serviceProject, clip: serviceClip, initialRegion: initial };
const tinyPng = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC", "base64"));

describe("motion tracking service", () => {
  it("captures sequentially from the requested local start, reports progress, and includes the trim end", async () => {
    const events: string[] = [];
    const provider: FrameProvider = {
      async getFrame(time) {
        events.push(`read:${time.toFixed(2)}`);
        return patchFrame(-1, 11, 10);
      },
      dispose() { events.push("dispose"); },
    };
    const result = await runClipMotionTracking({
      ...serviceInputs, startTimeSec: 1.4, provider,
      onProgress: (done, total) => events.push(`progress:${done}/${total}`),
    });
    expect(events).toEqual([
      "read:1.40", "progress:1/4", "read:1.65", "progress:2/4",
      "read:1.90", "progress:3/4", "read:2.02", "progress:4/4", "dispose",
    ]);
    expect(result.samples.map(({ timeSec }) => timeSec.toFixed(2))).toEqual(["1.40", "1.65", "1.90", "2.02"]);
    expect(result).toMatchObject({ cancelled: false, lostCount: 0, frameAspect: 100 / 80 });
  });

  it("clamps requested spacing and spreads up to 120 frames across a long trim", async () => {
    const getFrame = vi.fn(async (time: number) => ({ timeSec: time, width: 1, height: 1, luma: Float32Array.of(3) }));
    const provider = { getFrame };
    const short = await runClipMotionTracking({
      ...serviceInputs, startTimeSec: 0, sampleIntervalSec: 0.01, provider,
      clip: { ...serviceClip, trimEnd: 3.21 },
    });
    expect(short.samples.map(({ timeSec }) => timeSec.toFixed(2))).toEqual(["0.00", "0.10", "0.20", "0.21"]);
    const slow = await runClipMotionTracking({ ...serviceInputs, provider, startTimeSec: 0, sampleIntervalSec: 9 });
    expect(slow.samples.map(({ timeSec }) => timeSec.toFixed(2))).toEqual(["0.00", "1.00", "2.00", "2.02"]);
    getFrame.mockClear();
    const long = await runClipMotionTracking({
      ...serviceInputs, provider, startTimeSec: 2, clip: { ...serviceClip, duration: 303, trimEnd: 303 },
    });
    expect(getFrame).toHaveBeenCalledTimes(120);
    expect(long.samples[0].timeSec).toBe(2);
    expect(long.samples.at(-1)?.timeSec).toBe(300);
    expect(long.samples[1].timeSec - long.samples[0].timeSec).toBeCloseTo(298 / 119);
  });

  it("stops after abort, forwards the signal and awaits cleanup", async () => {
    const controller = new AbortController();
    const getFrame = vi.fn(async () => patchFrame(0, 11, 10));
    const dispose = vi.fn();
    const progress = vi.fn((done: number) => {
      if (done === 2) controller.abort();
    });
    const result = await runClipMotionTracking({
      ...serviceInputs, startTimeSec: 0, provider: { getFrame, dispose }, signal: controller.signal, onProgress: progress,
    });
    expect(result).toMatchObject({ cancelled: true, samples: [] });
    expect(getFrame.mock.calls).toEqual([[0, controller.signal], [0.25, controller.signal]]);
    expect(progress.mock.calls).toEqual([[1, 10], [2, 10]]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("disposes an injected provider on extraction error", async () => {
    const getFrame = vi.fn().mockRejectedValue(new Error("read failed"));
    const dispose = vi.fn();
    await expect(runClipMotionTracking({
      ...serviceInputs, startTimeSec: 0, provider: { getFrame, dispose },
    })).rejects.toThrow("read failed");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("awaits failing cleanup without replacing the tracking result or extraction error", async () => {
    const getFrame = vi.fn().mockResolvedValue(patchFrame(0, 11, 10));
    let finishCleanup: () => void = () => undefined;
    const dispose = vi.fn(() => new Promise<void>((_, reject) => {
      finishCleanup = () => reject(new Error("cleanup failed"));
    }));
    const tracking = runClipMotionTracking({ ...serviceInputs, startTimeSec: 2.02, provider: { getFrame, dispose } });
    const settled = vi.fn();
    void tracking.then(settled);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    finishCleanup();
    await expect(tracking).resolves.toMatchObject({ cancelled: false });

    const error = new Error("read failed");
    getFrame.mockRejectedValueOnce(error);
    dispose.mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(runClipMotionTracking({ ...serviceInputs, startTimeSec: 0, provider: { getFrame, dispose } })).rejects.toBe(error);
  });

  it("maps an editor timeline interval to source offsets and maps keys back", async () => {
    const getFrame = vi.fn(async (time: number) => patchFrame(time, 11, 10));
    const result = await runTimelineMotionTracking({
      ...serviceInputs, startTimeSec: 0.5, clip: { ...serviceClip, speed: 2, isReversed: true },
      sampleIntervalSec: 0.5, provider: { getFrame },
    });
    expect(getFrame.mock.calls.map(([time]) => time.toFixed(2))).toEqual(["1.00", "1.50", "2.00", "2.02"]);
    expect(result.samples.map(({ timeSec }) => timeSec.toFixed(3))).toEqual(["0.500", "0.750", "1.000", "1.010"]);
  });

  it("renders a muted isolated plan, uses the last valid native frame and removes every temporary image", async () => {
    nativeFrames.renderFrame.mockReset().mockImplementation(async (_planJson, frameIndex, uri) => ({ frameIndex, uri }));
    nativeFrames.thumbnail.mockReset().mockResolvedValue({ uri: "file:///cache/probe.jpg", width: 720, height: 1280 });
    nativeFrames.read.mockReset().mockResolvedValue(tinyPng);
    nativeFrames.remove.mockClear();
    const result = await runClipMotionTracking({ ...serviceInputs, startTimeSec: 1.99 });
    expect(result.frameAspect).toBe(720 / 1280);
    expect(result.samples.map(({ timeSec }) => timeSec.toFixed(2))).toEqual(["1.99", "2.02"]);
    const [first, last] = nativeFrames.renderFrame.mock.calls;
    expect(first[1]).toBe(59);
    expect(last[1]).toBe(60);
    expect(first[2]).toMatch(/^file:\/\/\/cache\/tracking_frame_\d+\.png$/);
    expect(last[2]).not.toBe(first[2]);
    expect(JSON.parse(first[0])).toMatchObject({
      output: { width: 270, height: 480, fps: 30 },
      videoLayers: [{ segments: [{ uri: "file:///video.mp4", start: 0, sourceIn: 3, sourceOut: 5.02, speed: 1 }] }],
      audioLayers: [],
    });
    expect(nativeFrames.remove.mock.calls).toEqual([["file:///cache/probe.jpg"], [first[2]], [last[2]]]);
  });

  it("cancels the in-flight native frame and cleans it up after the native request settles", async () => {
    const controller = new AbortController();
    nativeFrames.thumbnail.mockReset().mockRejectedValue(new Error("Probe unavailable"));
    nativeFrames.remove.mockClear();
    nativeFrames.cancelFrame.mockReset();
    nativeFrames.renderFrame.mockReset().mockImplementation(async () => {
      controller.abort();
      throw new Error("Frame cancelled by native");
    });
    const result = await runClipMotionTracking({ ...serviceInputs, startTimeSec: 0, signal: controller.signal });
    const [request] = nativeFrames.renderFrame.mock.calls;
    expect(result.cancelled).toBe(true);
    expect(nativeFrames.cancelFrame.mock.calls).toEqual([[request[3]]]);
    expect(nativeFrames.remove.mock.calls).toEqual([[request[2]]]);
  });

  it("retries a busy native renderer once after the pending preview releases it", async () => {
    nativeFrames.thumbnail.mockReset().mockRejectedValue(new Error("Probe unavailable"));
    nativeFrames.renderFrame.mockReset()
      .mockRejectedValueOnce(Object.assign(new Error("Preview running"), { code: "E_BUSY" }))
      .mockImplementation(async (_planJson, frameIndex, uri) => ({ frameIndex, uri }));
    nativeFrames.read.mockReset().mockResolvedValue(tinyPng);
    const result = await runClipMotionTracking({ ...serviceInputs, startTimeSec: 2.02 });
    expect(result.samples).toHaveLength(1);
    expect(nativeFrames.renderFrame).toHaveBeenCalledTimes(2);
    expect(nativeFrames.renderFrame.mock.calls[1]).toEqual(nativeFrames.renderFrame.mock.calls[0]);
  });

  it("waits for a Web seek and releases the detached media after abort", async () => {
    const controller = new AbortController();
    const seeking = vi.fn();
    const drawImage = vi.fn();
    const load = vi.fn();
    const pause = vi.fn();
    const removeAttribute = vi.fn();
    class TestVideo extends EventTarget {
      readyState = 2;
      duration = serviceClip.duration;
      videoWidth = 100;
      videoHeight = 80;
      seeking = false;
      get currentTime() { return 0; }
      set currentTime(time: number) {
        this.seeking = true;
        seeking(time);
        controller.abort();
      }
      load = load;
      pause = pause;
      removeAttribute = removeAttribute;
    }
    const canvas = { width: 300, height: 150, getContext: () => ({ drawImage }) };
    const createElement = vi.fn((tag: string) => tag === "video" ? new TestVideo() : canvas);
    nativeFrames.platform.OS = "web";
    vi.stubGlobal("document", { createElement });
    try {
      const result = await runClipMotionTracking({ ...serviceInputs, startTimeSec: 0.3, signal: controller.signal });
      expect(result.cancelled).toBe(true);
      expect(createElement.mock.calls).toEqual([["video"], ["canvas"]]);
      expect(seeking.mock.calls).toEqual([[3.3]]);
      expect(drawImage).not.toHaveBeenCalled();
      expect(pause).toHaveBeenCalledOnce();
      expect(removeAttribute.mock.calls).toEqual([["src"]]);
      expect(load).toHaveBeenCalledOnce();
      expect(canvas).toMatchObject({ width: 0, height: 0 });
    } finally {
      vi.unstubAllGlobals();
      nativeFrames.platform.OS = "ios";
    }
  });

  it("reports an unavailable native frame API", async () => {
    const previous = nativeFrames.renderFrameVersion;
    nativeFrames.renderFrameVersion = 0;
    try {
      await expect(runClipMotionTracking({ ...serviceInputs, startTimeSec: 0 })).rejects.toThrow(/この環境では動画のフレームを取得できない/);
    } finally {
      nativeFrames.renderFrameVersion = previous;
    }
  });
});
