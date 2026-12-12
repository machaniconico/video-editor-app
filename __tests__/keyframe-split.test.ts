import { describe, expect, it } from "vitest";
import type { Keyframe, TimelineClip } from "../lib/editor-context";
import { sliceKeyframesForSubclip } from "../lib/keyframe-split";
import { interpolateKeyframes } from "../lib/keyframes";
import { splitTimelineClip } from "../lib/timeline-seek";

function frame(time: number, value: number, easing: Keyframe["easing"] = "linear", property: Keyframe["property"] = "x"): Keyframe {
  return { id: `${property}-${time}`, property, time, value, easing };
}

describe("sliceKeyframesForSubclip", () => {
  it("samples clipped eased segments and preserves the easing of a complete segment", () => {
    const source = Object.freeze([
      Object.freeze(frame(12, 120, "ease-out")),
      Object.freeze(frame(0, 0)),
      Object.freeze(frame(4, 40, "ease-in")),
      Object.freeze(frame(8, 80, "ease-in-out")),
    ]);
    const result = sliceKeyframesForSubclip(source, 2, 8, "piece")!;
    expect(result[0]).toMatchObject({ time: 0, value: 10, easing: "linear" });
    expect(result.filter(({ time }) => time >= 2 && time <= 6)).toMatchObject([
      { time: 2, value: 40, easing: "linear" },
      { time: 6, value: 80, easing: "ease-in-out" },
    ]);
    expect(result[result.length - 1]).toMatchObject({ time: 8, value: 110, easing: "linear" });
    expect(new Set(result.map(({ id }) => id)).size).toBe(result.length);
    expect(result.every(({ id }) => id.startsWith("piece"))).toBe(true);
    expect(source[2].time).toBe(4);
    expect(source[2].easing).toBe("ease-in");
  });

  it("keeps exact boundaries, deduplicates nearby times per property and holds non-overlapping properties", () => {
    const result = sliceKeyframesForSubclip([
      frame(0, 0), frame(2, 20), frame(2 + 5e-10, 99), frame(3, 30),
      frame(5 - 5e-10, 99), frame(5, 50), frame(7, 70),
      frame(2, 75, "linear", "opacity"), frame(3, 50, "linear", "opacity"),
      frame(6, 33, "linear", "rotation"),
    ], 2, 3);
    expect(result).toEqual([
      { ...frame(2, 20), time: 0 },
      { ...frame(2, 75, "linear", "opacity"), time: 0 },
      expect.objectContaining({ time: 0, property: "rotation", value: 33, easing: "linear" }),
      { ...frame(3, 30), time: 1 },
      { ...frame(3, 50, "linear", "opacity"), time: 1 },
      { ...frame(5, 50), time: 3 },
    ]);
  });

  it.each([
    { start: 5, firstTime: 0, lastTime: 2, firstValue: 0, lastValue: 30, held: 30 },
    { start: 0, firstTime: 8, lastTime: 10, firstValue: 40, lastValue: 90, held: 40 },
  ])("holds opacity at $held when slicing from $start outside all its keyframes", ({
    start, firstTime, lastTime, firstValue, lastValue, held,
  }) => {
    const source = [
      frame(firstTime, firstValue, "ease-in", "opacity"),
      frame(lastTime, lastValue, "ease-out", "opacity"),
    ];
    const result = sliceKeyframesForSubclip(source, start, 5, "c")!;
    expect(result).toMatchObject([{ property: "opacity", time: 0, value: held, easing: "linear" }]);
    expect(interpolateKeyframes(result, "opacity", 2.5)).toBe(held);
  });

  it.each(["ease-in", "ease-out", "ease-in-out"] as const)(
    "preserves the %s curve in dense samples across both halves and a slice inside the segment",
    (easing) => {
      const source = [frame(0, 0), frame(10, 100, easing)];
      for (const start of [0, 2.5, 5]) {
        const result = sliceKeyframesForSubclip(source, start, 5)!;
        for (let step = 0; step <= 400; step++) {
          const localTime = step / 80;
          const expected = interpolateKeyframes(source, "x", start + localTime);
          expect(Math.abs(interpolateKeyframes(result, "x", localTime) - expected)).toBeLessThanOrEqual(0.1);
        }
        if (easing === "ease-in" && start === 5) {
          expect(Math.abs(interpolateKeyframes(result, "x", 2.5) - 56.25)).toBeLessThan(0.05);
        }
      }
    },
  );

  it("increases sampling density for a large eased rotation change", () => {
    const source = [frame(0, -360, "linear", "rotation"), frame(10, 360, "ease-in-out", "rotation")];
    const result = sliceKeyframesForSubclip(source, 0, 9)!;
    for (let step = 0; step <= 450; step++) {
      const time = step / 50;
      const expected = interpolateKeyframes(source, "rotation", time);
      expect(Math.abs(interpolateKeyframes(result, "rotation", time) - expected)).toBeLessThanOrEqual(0.1);
    }
  });

  it("keeps both boundaries when an eased slice is shorter than the time deduplication tolerance", () => {
    const source = [frame(0, 0), frame(2e-9, 100, "ease-in")];
    const result = sliceKeyframesForSubclip(source, 1e-9, 0.5e-9)!;
    expect(interpolateKeyframes(result, "x", 0)).toBeCloseTo(25);
    expect(interpolateKeyframes(result, "x", 0.25e-9)).toBeCloseTo(39.0625);
    expect(interpolateKeyframes(result, "x", 0.5e-9)).toBeCloseTo(56.25);
  });

  it("handles absent frames, non-finite inputs and point slices without duplicate boundaries", () => {
    expect(sliceKeyframesForSubclip(undefined, 0, 2)).toBeUndefined();
    expect(sliceKeyframesForSubclip([], 0, 2)).toBeUndefined();
    expect(sliceKeyframesForSubclip([frame(NaN, 0)], 0, 2)).toBeUndefined();
    const source = [frame(NaN, 100), frame(0, 0), frame(2, 10), frame(1, NaN)];
    expect(sliceKeyframesForSubclip(source, NaN, 2)).toBeUndefined();
    expect(sliceKeyframesForSubclip(source, 0, NaN)).toBeUndefined();
    expect(sliceKeyframesForSubclip(source, 0, -1)).toBeUndefined();
    expect(sliceKeyframesForSubclip(source, 0, Infinity)).toBeUndefined();
    expect(sliceKeyframesForSubclip(source, 1, 0)).toMatchObject([{ time: 0, value: 5 }]);
  });
});

describe("splitTimelineClip keyframes", () => {
  it("splits animated clips on the output clock and gives both halves unique keyframe IDs", () => {
    const clip: TimelineClip = {
      id: "animated", name: "Animated", sourceUri: "file:///clip.mp4", duration: 20,
      trimStart: 4, trimEnd: 16, timelineOffset: 10, volume: 1, speed: 2,
      keyframes: [frame(0, 0), frame(6, 60, "ease-in")],
    };
    const [left, right] = splitTimelineClip(clip, 13)!;
    expect(left).toMatchObject({ trimEnd: 10, timelineOffset: 10 });
    expect(right).toMatchObject({ trimStart: 10, timelineOffset: 13 });
    expect(interpolateKeyframes(left.keyframes!, "x", 0)).toBe(0);
    expect(interpolateKeyframes(left.keyframes!, "x", 3)).toBe(15);
    expect(interpolateKeyframes(right.keyframes!, "x", 0)).toBe(15);
    expect(interpolateKeyframes(right.keyframes!, "x", 1.5)).toBeCloseTo(33.75);
    expect(interpolateKeyframes(right.keyframes!, "x", 3)).toBe(60);
    const allFrames = [...left.keyframes!, ...right.keyframes!];
    expect(new Set(allFrames.map(({ id }) => id)).size).toBe(allFrames.length);
    expect(clip.keyframes![1].time).toBe(6);
  });
});
