import { describe, expect, it } from "vitest";
import type { ClipMask, MaskKeyframe, TimelineClip } from "../lib/editor-context";
import { sliceMaskKeyframesForSubclip, sliceMasksForSubclip } from "../lib/keyframe-split";
import { maskGeometryAt } from "../lib/mask-overlay";
import { MAX_MASK_KEYFRAMES } from "../lib/render-plan/mask";
import { splitTimelineClip } from "../lib/timeline-seek";

function frame(time: number, patch: Partial<MaskKeyframe> = {}): MaskKeyframe {
  return { id: `mask-key-${time}`, time, x: 0, y: 80, width: 10, height: 95, rotation: -360, easing: "linear", ...patch };
}

function mask(patch: Partial<ClipMask> = {}): ClipMask {
  return { id: "mask", shape: "rectangle", x: 5, y: 5, width: 60, height: 60, feather: 2, inverted: false, ...patch };
}

const clip: TimelineClip = {
  id: "video", name: "Video", sourceUri: "file:///video.mp4", duration: 30,
  trimStart: 4, trimEnd: 24, timelineOffset: 8, speed: 2, volume: 1,
};

const startState = { x: 0, y: 80, width: 10, height: 95, rotation: -360 };
const endState = { x: 100, y: 5, width: 95, height: 15, rotation: 360 };
const fields = ["x", "y", "width", "height", "rotation"] as const;

function expectCurve(original: ClipMask, piece: ClipMask, offset: number, duration: number, tolerance: number) {
  let maxError = 0;
  for (let step = 0; step <= 400; step++) {
    const time = duration * (step / 400);
    const expected = maskGeometryAt(original, offset + time)!;
    const actual = maskGeometryAt(piece, time)!;
    for (const field of fields) maxError = Math.max(maxError, Math.abs(actual[field] - expected[field]));
  }
  expect(maxError).toBeLessThanOrEqual(tolerance);
}

describe("sliceMaskKeyframesForSubclip", () => {
  it("samples both cut segments while keeping the easing on an intact segment", () => {
    const original = mask({
      keyframes: [
        frame(0), frame(4, { ...endState, easing: "ease-in" }),
        frame(8, { easing: "ease-out" }), frame(12, { ...endState, easing: "ease-in-out" }),
      ],
    });
    const keys = sliceMaskKeyframesForSubclip(original.keyframes, 1, 10)!;
    expect(keys.filter(({ time }) => time >= 3 && time <= 7)).toMatchObject([
      { time: 3, easing: "linear", ...endState },
      { time: 7, easing: "ease-out", ...startState },
    ]);
    expect(keys[0]).toMatchObject({ time: 0, easing: "linear" });
    expect(keys.at(-1)).toMatchObject({ time: 10, easing: "linear" });
    expectCurve(original, { ...original, keyframes: keys }, 1, 10, 0.15);
  });

  it("uses exact existing keys at a split and filters, clamps, deduplicates and sorts before sampling", () => {
    const keys = [
      frame(4, { ...endState, easing: "ease-out" }),
      frame(2, { x: 35, rotation: 45 }),
      frame(0, { easing: "unknown" as MaskKeyframe["easing"] }),
      frame(2, { id: "winning-duplicate", x: 110, y: -7, width: -2, height: 120, rotation: -477, easing: "ease-in" }),
      frame(2, { x: Infinity }),
      frame(NaN), frame(0.5, { x: Infinity }), frame(0.75, { y: -Infinity }),
      frame(1, { width: NaN }), frame(1.25, { height: Infinity }), frame(1.5, { rotation: NaN }),
    ];
    const left = sliceMaskKeyframesForSubclip(keys, 0, 2)!;
    const right = sliceMaskKeyframesForSubclip(keys, 2, 2)!;
    const exact = { x: 100, y: 0, width: 0, height: 100, rotation: -360, easing: "ease-in" };
    expect(left).toMatchObject([{ time: 0, easing: "linear", ...startState }, { time: 2, ...exact }]);
    expect(right).toMatchObject([{ time: 0, ...exact }, { time: 2, easing: "ease-out", ...endState }]);
  });

  it.each([
    { start: 0, duration: 1, state: startState },
    { start: 6, duration: 1, state: endState },
  ])("uses a single linear hold in a window starting at $start outside the keyframes", ({ start, duration, state }) => {
    const source = [frame(2, { easing: "ease-in" }), frame(5, { ...endState, easing: "ease-out" })];
    expect(sliceMaskKeyframesForSubclip(source, start, duration)).toMatchObject([
      { time: 0, easing: "linear", ...state },
    ]);
  });

  it("keeps a constant state before the first and after the last keyframe within a window", () => {
    const original = mask({ keyframes: [frame(2), frame(4, { ...endState, easing: "ease-in" })] });
    const keys = sliceMaskKeyframesForSubclip(original.keyframes, 1, 4)!;
    expect(keys.map(({ time }) => time)).toEqual([1, 3]);
    const piece = { ...original, keyframes: keys };
    expect(maskGeometryAt(piece, 0)).toEqual(startState);
    expect(maskGeometryAt(piece, 4)).toEqual(endState);
    expectCurve(original, piece, 1, 4, 1e-9);
  });

  it("handles absent frames, invalid values and zero-duration windows", () => {
    const source = [frame(0), frame(2, endState)];
    for (const [start, duration] of [[NaN, 2], [Infinity, 2], [-1, 2], [0, NaN], [0, Infinity], [0, -1], [Number.MAX_VALUE, Number.MAX_VALUE]]) {
      expect(sliceMaskKeyframesForSubclip(source, start, duration)).toBeUndefined();
    }
    expect(sliceMaskKeyframesForSubclip(undefined, 0, 2)).toBeUndefined();
    expect(sliceMaskKeyframesForSubclip([], 0, 2)).toBeUndefined();
    expect(sliceMaskKeyframesForSubclip([frame(0, { rotation: NaN })], 0, 2)).toBeUndefined();
    expect(sliceMaskKeyframesForSubclip(source, 1, 0)).toMatchObject([{ time: 0, x: 50, rotation: 0 }]);
    expect(sliceMasksForSubclip(undefined, 0, 2)).toBeUndefined();
    expect(sliceMasksForSubclip([], 0, 2)).toEqual([]);
    expect(sliceMasksForSubclip([mask({ keyframes: [frame(NaN)] })], 0, 2)).toEqual([mask()]);
  });

  it("shares the remaining points between two cut eased segments without dropping in-window keys", () => {
    const original = mask({
      keyframes: [
        frame(0), ...Array.from({ length: MAX_MASK_KEYFRAMES - 6 }, (_, index) => frame(
          index + 10, { ...endState, easing: "ease-in" },
        )),
        frame(270, { easing: "ease-out" }),
      ],
    });
    const keys = sliceMaskKeyframesForSubclip(original.keyframes, 5, 260)!;
    expect(keys).toHaveLength(MAX_MASK_KEYFRAMES);
    const middle = keys.filter(({ time }) => time >= 5 && time <= 254);
    expect(middle.map(({ time }) => time)).toEqual(Array.from({ length: MAX_MASK_KEYFRAMES - 6 }, (_, i) => i + 5));
    expect(middle[1].easing).toBe("ease-in");
    expect(keys.some(({ time }) => time > 0 && time < 5)).toBe(true);
    expect(keys.some(({ time }) => time > 254 && time < 260)).toBe(true);
    expect(keys[0]).toMatchObject({ time: 0, ...maskGeometryAt(original, 5) });
    expect(keys.at(-1)).toMatchObject({ time: 260, ...maskGeometryAt(original, 265) });
  });

  it("caps oversized source input without losing either boundary", () => {
    const source = Array.from({ length: 300 }, (_, index) => frame(index, { x: index / 3, easing: "ease-in-out" }));
    const keys = sliceMaskKeyframesForSubclip(source, 0.5, 298)!;
    expect(keys).toHaveLength(MAX_MASK_KEYFRAMES);
    expect(keys[0]).toMatchObject({ time: 0, x: 0.5 / 3 });
    expect(keys.at(-1)).toMatchObject({ time: 298, x: 298.5 / 3 });
    expect(keys.every(({ time }, index) => index === 0 || time > keys[index - 1].time)).toBe(true);
  });
});

describe("splitTimelineClip masks", () => {
  it.each(["linear", "ease-in", "ease-out", "ease-in-out"] as const)(
    "keeps %s animation continuous on the local output clock of fast forward and reversed clips",
    (easing) => {
      const original = mask({ shape: "ellipse", keyframes: [frame(0), frame(10, { ...endState, easing })] });
      for (const isReversed of [false, true]) {
        const [left, right] = splitTimelineClip({ ...clip, masks: [original], isReversed }, 11)!;
        expect([left.trimEnd, right.trimStart]).toEqual(isReversed ? [24, 4] : [10, 10]);
        const [leftMask] = left.masks!;
        const [rightMask] = right.masks!;
        const boundary = maskGeometryAt(original, 3);
        expect(maskGeometryAt(leftMask, 3)).toEqual(boundary);
        expect(maskGeometryAt(rightMask, 0)).toEqual(boundary);
        expect(leftMask.keyframes!.at(-1)!.time).toBe(3);
        expect(rightMask.keyframes!.at(-1)!.time).toBe(7);
        if (easing === "linear") {
          expect(leftMask.keyframes).toHaveLength(2);
          expect(rightMask.keyframes).toHaveLength(2);
        }
        const tolerance = easing === "linear" ? 1e-9 : 0.15;
        expectCurve(original, leftMask, 0, 3, tolerance);
        expectCurve(original, rightMask, 3, 7, tolerance);
      }
    },
  );

  it("clones mixed masks and generates unique IDs across both halves without mutating the input", () => {
    const frames = [frame(0), frame(10, endState)];
    for (const key of frames) Object.freeze(key);
    Object.freeze(frames);
    const points = [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }];
    for (const point of points) Object.freeze(point);
    Object.freeze(points);
    const masks = [
      Object.freeze(mask({ keyframes: frames })),
      Object.freeze(mask({ id: "static", shape: "ellipse" })),
      Object.freeze(mask({ id: "polygon", shape: "custom", points })),
      Object.freeze(mask({ keyframes: frames })),
    ];
    Object.freeze(masks);
    const original = Object.freeze({ ...clip, masks });
    const [left, right] = splitTimelineClip(original, 13)!;
    const ids: string[] = [];
    for (const half of [left, right]) {
      expect(half.masks).not.toBe(masks);
      expect(half.masks![1]).toEqual(masks[1]);
      expect(half.masks![2]).toEqual(masks[2]);
      expect(half.masks![2].points).not.toBe(points);
      for (const [index, point] of half.masks![2].points!.entries()) expect(point).not.toBe(points[index]);
      half.masks!.forEach((result, index) => expect(result).not.toBe(masks[index]));
      for (const key of half.masks!.flatMap(({ keyframes }) => keyframes ?? [])) {
        expect(key.id.startsWith(half.id)).toBe(true);
        expect(frames).not.toContain(key);
        ids.push(key.id);
      }
    }
    expect(left.masks![2].points![0]).not.toBe(right.masks![2].points![0]);
    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(ids.length);
    expect(original.masks[0].keyframes).toEqual([frame(0), frame(10, endState)]);
    expect(original.masks[2].points).toEqual([{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }]);
  });

  it("omits masks when the input has no masks or explicitly has undefined masks", () => {
    for (const original of [clip, { ...clip, masks: undefined }]) {
      for (const half of splitTimelineClip(original, 13)!) expect(half).not.toHaveProperty("masks");
    }
  });
});
