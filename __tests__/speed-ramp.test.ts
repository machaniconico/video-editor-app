import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import {
  addSpeedRampPoint, applyDragRampMove, applyGuardedRampMove, computeSpeedRampDuration, effectiveAverageSpeed, evaluateSpeedAt, graphYToSpeed,
  isDragTargetIntact, mapSourceToTimelineTime, mapTimelineToSourceTime, MAX_RAMP_POINTS, MIN_RAMP_POINT_GAP, moveSpeedRampPoint,
  removeSpeedRampPoint, sanitizeSpeedRamp, SPEED_RAMP_CUSTOM_TEMPLATES, SPEED_RAMP_PRESETS, speedToGraphY,
  splitSpeedRamp, type RampDragToken, type SpeedRamp,
} from "../lib/speed-ramp";
import { applyRippleTrim, beginRippleTrim, computeRippleTrim } from "../lib/timeline-ripple";
import { resolveRollPair } from "../lib/timeline-roll";
import { clipEndTime, resolvePlaybackTimelinePosition, splitTimelineClip, timelineToSourceTime } from "../lib/timeline-seek";
import { beginSlide } from "../lib/timeline-slide";
import { getSlipBlockReason } from "../lib/timeline-slip";

const rampFrom = (...pairs: [number, number][]): SpeedRamp => ({
  preset: "custom",
  points: pairs.map(([position, speed]) => ({ position, speed })),
});

const linear = rampFrom([0, 1], [1, 3]);
const rampCases = SPEED_RAMP_PRESETS.map(({ id, points }) => ({ preset: id, points }));

function expectWithinTolerance(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-9);
}

describe("speed ramp presets and sanitization", () => {
  it("ships all six localized presets with distinct, canonical non-flat profiles", () => {
    expect(SPEED_RAMP_PRESETS.map(({ id, label }) => [id, label])).toEqual([
      ["montage", "モンタージュ"], ["hero", "ヒーロー"], ["bullet", "バレット"],
      ["jump-in", "加速イン"], ["jump-out", "減速アウト"], ["flash-in", "フラッシュ"],
    ]);
    expect(new Set(rampCases.map(({ points }) => JSON.stringify(points))).size).toBe(6);
    for (const ramp of rampCases) {
      expect(sanitizeSpeedRamp(ramp)).toEqual(ramp);
      expect(new Set(ramp.points.map(({ speed }) => speed)).size).toBeGreaterThan(1);
      expect(ramp.points[0].position).toBe(0);
      expect(ramp.points.at(-1)?.position).toBe(1);
    }
  });

  it("drops invalid points, clamps and sorts valid points, and keeps the last duplicate", () => {
    const dirty = rampFrom(
      [0.8, 8.5], [0.2, 1], [0.2, 4], [NaN, 2], [Infinity, 2],
      [0.5, Infinity], [0.6, NaN], [0.7, -Infinity], [-0.2, 0], [1.5, 6], [1, 7],
    );
    expect(sanitizeSpeedRamp(dirty)).toEqual(rampFrom([0, 0.25], [0.2, 4], [0.8, 8], [1, 7]));
    expect(dirty.points).toHaveLength(11);
  });

  it("extends missing endpoints with edge speeds, including a single valid sample", () => {
    expect(sanitizeSpeedRamp(rampFrom([0.2, 0.5], [0.8, 3]))).toEqual(
      rampFrom([0, 0.5], [0.2, 0.5], [0.8, 3], [1, 3]),
    );
    expect(sanitizeSpeedRamp(rampFrom([0.4, 2]))).toEqual(rampFrom([0, 2], [0.4, 2], [1, 2]));
  });

  it.each([
    undefined, null, {}, { preset: "montage", points: "bad" }, { preset: "custom", points: [null, {}, false] },
    { ...linear, preset: "none" }, { ...linear, preset: "unknown" }, rampFrom(), rampFrom([0.5, NaN]),
  ])("rejects an invalid or inactive ramp (%j)", (input) => {
    expect(sanitizeSpeedRamp(input)).toBeUndefined();
  });
});

const invalidRamps = [
  undefined, null, {}, rampFrom(), rampFrom([0.5, NaN]), { ...linear, preset: "none" },
] as unknown as SpeedRamp[];
const nonFinite = [NaN, Infinity, -Infinity];

describe("custom speed ramp templates", () => {
  it("are three distinct, canonical curves that persist as custom", () => {
    expect(SPEED_RAMP_CUSTOM_TEMPLATES.map(({ id, label }) => [id, label])).toEqual([
      ["slow-focus", "スロー強調"], ["whip", "ウィップ"], ["pulse", "ビートパルス"],
    ]);
    for (const { points } of SPEED_RAMP_CUSTOM_TEMPLATES) {
      const ramp: SpeedRamp = { preset: "custom", points };
      expect(sanitizeSpeedRamp(ramp)).toEqual(ramp);
      expect(points.length).toBeLessThanOrEqual(MAX_RAMP_POINTS);
      const duration = computeSpeedRampDuration(10, ramp);
      expect(Number.isFinite(duration)).toBe(true);
      expect(duration).toBeGreaterThan(0);
      expect(duration).not.toBeCloseTo(10, 3);
    }
  });
});

describe("adding speed ramp control points", () => {
  it("inserts on the curve without mutating the input", () => {
    const input = rampFrom([0, 1], [1, 3]);
    const result = addSpeedRampPoint(input, 0.25)!;
    expect(result).toEqual({ ramp: rampFrom([0, 1], [0.25, 1.5], [1, 3]), activeIndex: 1 });
    expect(input).toEqual(rampFrom([0, 1], [1, 3]));
    expect(addSpeedRampPoint({ preset: "hero", points: input.points }, 0.5)!.ramp.preset).toBe("custom");
  });

  it("clamps explicit speed and position, and ignores a non-finite speed", () => {
    expect(addSpeedRampPoint(linear, 0.5, 99)!.ramp.points[1].speed).toBe(8);
    expect(addSpeedRampPoint(linear, 0.5, -1)!.ramp.points[1].speed).toBe(0.25);
    for (const speed of nonFinite) expect(addSpeedRampPoint(linear, 0.5, speed)!.ramp.points[1].speed).toBe(2);
    expect(addSpeedRampPoint(linear, -5)!.ramp.points[1].position).toBe(MIN_RAMP_POINT_GAP);
    expect(addSpeedRampPoint(linear, 5)!.ramp.points[1].position).toBe(1 - MIN_RAMP_POINT_GAP);
  });

  it("moves a crowded insert to the middle of the widest segment", () => {
    const result = addSpeedRampPoint(rampFrom([0, 1], [0.2, 2], [1, 1]), 0.21)!;
    expect(result.activeIndex).toBe(2);
    expect(result.ramp.points[2].position).toBeCloseTo(0.6, 12);
  });

  it("redirects a crowded insert out of a tight cluster", () => {
    const cluster = rampFrom([0, 1], [0.02, 1], [0.04, 1], [0.06, 1], [1, 1]);
    const result = addSpeedRampPoint(cluster, 0.03)!;
    expect(result.activeIndex).toBe(4);
    expect(result.ramp.points[4].position).toBeCloseTo(0.53, 12);
  });

  it("always finds room below the point cap, even with the points evenly spread", () => {
    // Pigeonhole: MAX - 1 points leave MAX - 2 segments over [0, 1], so the widest is at least this long.
    expect(1 / (MAX_RAMP_POINTS - 2)).toBeGreaterThanOrEqual(2 * MIN_RAMP_POINT_GAP);
    const even = rampFrom(...Array.from(
      { length: MAX_RAMP_POINTS - 1 }, (_, i) => [i / (MAX_RAMP_POINTS - 2), 1] as [number, number],
    ));
    const { ramp, activeIndex } = addSpeedRampPoint(even, 0.5)!;
    expect(ramp.points).toHaveLength(MAX_RAMP_POINTS);
    const inserted = ramp.points[activeIndex].position;
    expect(inserted - ramp.points[activeIndex - 1].position).toBeCloseTo(0.05, 12);
    expect(ramp.points[activeIndex + 1].position - inserted).toBeCloseTo(0.05, 12);
  });

  it("refuses at or above the point cap and for invalid input", () => {
    // Loaded ramps may exceed the editing cap.
    const packed = rampFrom(...Array.from({ length: 34 }, (_, i) => [i * 0.03, 1] as [number, number]), [1, 1]);
    expect(addSpeedRampPoint(packed, 0.5)).toBeUndefined();

    let ramp = linear;
    while (ramp.points.length < MAX_RAMP_POINTS) ramp = addSpeedRampPoint(ramp, 0.5)!.ramp;
    expect(ramp.points).toHaveLength(MAX_RAMP_POINTS);
    expect(addSpeedRampPoint(ramp, 0.5)).toBeUndefined();
    for (let i = 1; i < ramp.points.length; i++) {
      expect(ramp.points[i].position - ramp.points[i - 1].position).toBeGreaterThanOrEqual(MIN_RAMP_POINT_GAP - 1e-9);
    }

    for (const position of nonFinite) expect(addSpeedRampPoint(linear, position)).toBeUndefined();
    for (const invalid of invalidRamps) expect(addSpeedRampPoint(invalid, 0.5)).toBeUndefined();
  });
});

describe("removing speed ramp control points", () => {
  const ramp = rampFrom([0, 1], [0.3, 2], [0.6, 3], [1, 1]);

  it("removes interior points and keeps a valid selection", () => {
    expect(removeSpeedRampPoint(ramp, 1)).toEqual({ ramp: rampFrom([0, 1], [0.6, 3], [1, 1]), activeIndex: 1 });
    expect(removeSpeedRampPoint(ramp, 2)).toEqual({ ramp: rampFrom([0, 1], [0.3, 2], [1, 1]), activeIndex: 2 });
    expect(ramp.points).toHaveLength(4);
  });

  it("refuses endpoints, bad indices and invalid ramps", () => {
    for (const index of [0, 3, -1, 4, 1.5, ...nonFinite]) expect(removeSpeedRampPoint(ramp, index)).toBeUndefined();
    for (const invalid of invalidRamps) expect(removeSpeedRampPoint(invalid, 1)).toBeUndefined();
  });
});

describe("moving speed ramp control points", () => {
  const ramp = rampFrom([0, 1], [0.5, 2], [1, 1]);

  it("locks endpoint positions and clamps speed", () => {
    expect(moveSpeedRampPoint(ramp, 0, 0.4, 99)).toEqual(rampFrom([0, 8], [0.5, 2], [1, 1]));
    expect(moveSpeedRampPoint(ramp, 2, 0.4, 0)).toEqual(rampFrom([0, 1], [0.5, 2], [1, 0.25]));
    expect(ramp).toEqual(rampFrom([0, 1], [0.5, 2], [1, 1]));
  });

  it("keeps interior points a minimum gap from their neighbours", () => {
    expect(moveSpeedRampPoint(ramp, 1, -3, 2)!.points[1].position).toBe(MIN_RAMP_POINT_GAP);
    expect(moveSpeedRampPoint(ramp, 1, 3, 2)!.points[1].position).toBe(1 - MIN_RAMP_POINT_GAP);
    const tight = rampFrom([0, 1], [0.5, 1], [0.505, 2], [1, 1]);
    expect(moveSpeedRampPoint(tight, 2, 0.505, 3)!.points[2]).toEqual({ position: 0.505, speed: 3 });
    expect(moveSpeedRampPoint(tight, 2, 0.1, 2)!.points[2].position).toBe(0.505);
    expect(moveSpeedRampPoint(tight, 2, 0.51, 2)!.points[2].position).toBe(0.51);
  });

  it("keeps the current value for non-finite input and rejects bad indices and ramps", () => {
    for (const value of nonFinite) expect(moveSpeedRampPoint(ramp, 1, value, value)).toEqual(ramp);
    for (const index of [-1, 3, 0.5, ...nonFinite]) expect(moveSpeedRampPoint(ramp, index, 0.5, 2)).toBeUndefined();
    for (const invalid of invalidRamps) expect(moveSpeedRampPoint(invalid, 0, 0, 1)).toBeUndefined();
  });
});

describe("point drag invalidation", () => {
  const [montage, hero] = rampCases;

  it("survives sequential drag steps when each commit becomes the expected curve", () => {
    let expected = montage.points;
    let rendered: SpeedRamp = montage;
    for (const [position, speed] of [[0.22, 3.25], [0.25, 4], [0.3, 5], [0.18, 2.5]] as const) {
      expect(isDragTargetIntact(expected, rendered.points)).toBe(true);
      const next = moveSpeedRampPoint({ preset: "custom", points: expected }, 1, position, speed)!;
      expected = next.points;
      rendered = moveSpeedRampPoint(rendered, 1, position, speed)!;
      expect(isDragTargetIntact(expected, rendered.points)).toBe(true);
    }
  });

  it("drops a drag when undo restores the dragged point itself", () => {
    const edited = moveSpeedRampPoint(montage, 1, 0.2, 3.25)!;
    expect(edited.points[1].speed).toBe(3.25);
    // Drag starts on the edited curve, then Ctrl/Cmd+Z puts point 1 back to 3x; every other point is unchanged.
    expect(isDragTargetIntact(edited.points, montage.points)).toBe(false);
    const dragged = moveSpeedRampPoint(edited, 1, 0.2, 3.5)!;
    expect(isDragTargetIntact(dragged.points, edited.points)).toBe(false);
  });

  it("drops a drag once the curve is replaced, extended or shortened", () => {
    expect(isDragTargetIntact(montage.points, hero.points)).toBe(false);
    expect(isDragTargetIntact(montage.points, addSpeedRampPoint(montage, 0.9)!.ramp.points)).toBe(false);
    expect(isDragTargetIntact(montage.points, removeSpeedRampPoint(montage, 3)!.ramp.points)).toBe(false);
  });
});

describe("speed graph coordinates", () => {
  it("maps the speed range onto the padded box and round-trips", () => {
    expect(speedToGraphY(0.25, 4, 140, 22)).toBe(118);
    expect(speedToGraphY(4, 4, 140, 22)).toBe(22);
    for (const ceiling of [4, 8]) {
      for (let speed = 0.25; speed <= ceiling; speed += 0.25) {
        expectWithinTolerance(graphYToSpeed(speedToGraphY(speed, ceiling, 140, 22), ceiling, 140, 22), speed);
      }
    }
  });

  it("clamps out-of-range values", () => {
    expect(speedToGraphY(99, 4, 140, 22)).toBe(22);
    expect(speedToGraphY(NaN, 4, 140, 22)).toBe(118);
    expect(graphYToSpeed(-100, 4, 140, 22)).toBe(4);
    expect(graphYToSpeed(1000, 4, 140, 22)).toBe(0.25);
    expect(graphYToSpeed(-100, 100, 140, 22)).toBe(8);
  });

  it("returns finite fallbacks for degenerate or non-finite geometry", () => {
    const boxes: [number, number, number][] = [
      [0.25, 140, 22], [NaN, 140, 22], [Infinity, 140, 22], [4, 0, 0], [4, 40, 22], [4, NaN, 22], [4, 140, NaN],
    ];
    for (const [ceiling, height, padY] of boxes) {
      expect(speedToGraphY(1, ceiling, height, padY)).toBe(0);
      expect(graphYToSpeed(50, ceiling, height, padY)).toBe(1);
    }
    for (const y of nonFinite) expect(graphYToSpeed(y, 4, 140, 22)).toBe(1);
    for (const bad of [undefined, null, "2", ...nonFinite] as unknown as number[]) {
      expect(speedToGraphY(bad, 4, 140, 22)).toBe(118);
      expect(speedToGraphY(1, bad, 140, 22)).toBe(0);
      expect(speedToGraphY(1, 4, bad, 22)).toBe(0);
      expect(speedToGraphY(1, 4, 140, bad)).toBe(0);
    }
  });
});

describe("analytical speed ramp time mapping", () => {
  it("interpolates linearly and clamps invalid or out-of-bounds positions", () => {
    expect(evaluateSpeedAt(linear, 0.25)).toBe(1.5);
    expect(evaluateSpeedAt(linear, NaN)).toBe(1);
    expect(evaluateSpeedAt(linear, -1)).toBe(1);
    expect(evaluateSpeedAt(linear, Infinity)).toBe(3);
    expect(evaluateSpeedAt(linear, 2)).toBe(3);
    expect(evaluateSpeedAt(undefined, 0.5)).toBe(1);
  });

  it("integrates flat, near-flat, rising, falling, and mixed segments analytically", () => {
    expect(computeSpeedRampDuration(12, rampFrom([0, 0.5], [1, 0.5]))).toBe(24);
    expectWithinTolerance(computeSpeedRampDuration(12, rampFrom([0, 2], [1, 2 + 5e-10])), 6);
    expectWithinTolerance(computeSpeedRampDuration(12, linear), 6 * Math.log(3));
    expectWithinTolerance(computeSpeedRampDuration(12, rampFrom([0, 3], [1, 1])), 6 * Math.log(3));
    const mixed = rampFrom([0, 1], [0.25, 1], [0.75, 3], [1, 3]);
    expectWithinTolerance(computeSpeedRampDuration(12, mixed), 3 + 3 * Math.log(3) + 1);
    expectWithinTolerance(mapSourceToTimelineTime(3, 12, linear), 6 * Math.log(1.5));
    expectWithinTolerance(mapTimelineToSourceTime(6 * Math.log(1.5), 12, linear), 3);
    expectWithinTolerance(effectiveAverageSpeed(12, linear), 2 / Math.log(3));
  });

  it("clamps mapping inputs and treats missing ramps as 1x", () => {
    expect(mapSourceToTimelineTime(NaN, 12, linear)).toBe(0);
    expect(mapTimelineToSourceTime(-Infinity, 12, linear)).toBe(0);
    expect(mapTimelineToSourceTime(NaN, 12, linear)).toBe(0);
    expect(mapTimelineToSourceTime(Infinity, 12, linear)).toBe(12);
    expect(mapSourceToTimelineTime(Infinity, 12, linear)).toBe(computeSpeedRampDuration(12, linear));
    expect(computeSpeedRampDuration(12, undefined)).toBe(12);
    expect(mapTimelineToSourceTime(7, 12, undefined)).toBe(7);
    for (const invalid of [-1, 0, NaN, Infinity]) {
      expect(computeSpeedRampDuration(invalid, linear)).toBe(0);
      expect(mapTimelineToSourceTime(1, invalid, linear)).toBe(0);
      expect(effectiveAverageSpeed(invalid, linear)).toBe(1);
    }
  });

  it.each([
    ...rampCases,
    rampFrom([0, 1], [1, 1 + 2e-9]),
    rampFrom([0, 8], [0.00001, 0.25], [0.995, 8], [1, 0.25]),
  ])("round-trips 1,000 increasing samples on both axes ($preset)", (ramp) => {
    const span = 147.25;
    const duration = computeSpeedRampDuration(span, ramp);
    expect(duration).toBeGreaterThan(0);
    let previousTimeline = -1;
    let previousSource = -1;
    for (let i = 0; i < 1_000; i++) {
      const s = span * (i / 999);
      const t = duration * (i / 999);
      const mappedTimeline = mapSourceToTimelineTime(s, span, ramp);
      const mappedSource = mapTimelineToSourceTime(t, span, ramp);
      expect(mappedTimeline).toBeGreaterThan(previousTimeline);
      expect(mappedSource).toBeGreaterThan(previousSource);
      expectWithinTolerance(mapTimelineToSourceTime(mappedTimeline, span, ramp), s);
      expectWithinTolerance(mapSourceToTimelineTime(mappedSource, span, ramp), t);
      previousTimeline = mappedTimeline;
      previousSource = mappedSource;
    }
    expect(previousTimeline).toBe(duration);
    expect(previousSource).toBe(span);
  });
});

describe("splitting speed ramps", () => {
  it.each(rampCases)("preserves seam speed, shape and total duration ($preset)", (ramp) => {
    const originalSpan = 79.3;
    for (const split of [0.000001, ramp.points[1].position, 0.43, 0.999999]) {
      const result = splitSpeedRamp(ramp, split);
      expect(result).toBeDefined();
      const [left, right] = result!;
      const leftSpan = originalSpan * split;
      const rightSpan = originalSpan - leftSpan;
      const seam = evaluateSpeedAt(ramp, split);
      expect(left.points.at(-1)).toEqual({ position: 1, speed: seam });
      expect(right.points[0]).toEqual({ position: 0, speed: seam });
      expectWithinTolerance(evaluateSpeedAt(left, 0.4), evaluateSpeedAt(ramp, 0.4 * split));
      expectWithinTolerance(evaluateSpeedAt(right, 0.6), evaluateSpeedAt(ramp, split + 0.6 * (1 - split)));
      expectWithinTolerance(
        computeSpeedRampDuration(leftSpan, left) + computeSpeedRampDuration(rightSpan, right),
        computeSpeedRampDuration(originalSpan, ramp),
      );
    }
  });

  it("rejects invalid splits and inactive ramps", () => {
    for (const position of [-1, 0, 1, 2, NaN, Infinity]) {
      expect(splitSpeedRamp(linear, position)).toBeUndefined();
    }
    expect(splitSpeedRamp({ ...linear, preset: "none" }, 0.5)).toBeUndefined();
  });
});

describe("timeline integration", () => {
  const clip: TimelineClip = {
    id: "clip", name: "Video", sourceUri: "file:///video.mp4",
    duration: 26, trimStart: 2, trimEnd: 14, timelineOffset: 5, speed: 2, volume: 1,
    audioFadeIn: 0.1, audioFadeOut: 0.2,
  };
  const track = (...clips: TimelineClip[]): TimelineTrack[] => [{
    id: "video", label: "Video", type: "video", clips, color: "#fff", isMuted: false, isSolo: false, volume: 1,
  }];
  const ripple = (tracks: TimelineTrack[], clipId = clip.id) =>
    beginRippleTrim({ tracks, trackId: "video", clipId, mode: "trim-right", pixelsPerSecond: 64, snapPlayhead: null });
  const bullet = rampCases.find(({ preset }) => preset === "bullet")!;
  const flashIn = rampCases.find(({ preset }) => preset === "flash-in")!;

  it.each([bullet, flashIn])("blocks a ripple trim of a $preset target at a touching cut", (speedRamp) => {
    const target = { ...clip, speed: 1, speedRamp };
    const follower = { ...clip, id: "b", timelineOffset: clipEndTime(target) };
    expect(ripple(track(target, follower))).toEqual({ ok: false, reason: "unsupported" });
  });

  it.each([bullet, flashIn])("keeps both cuts touching when a $preset follower ripples", (speedRamp) => {
    const follower = { ...clip, id: "b", speed: 1, timelineOffset: clipEndTime(clip), speedRamp };
    const last = { ...clip, id: "c", timelineOffset: clipEndTime(follower) };
    const tracks = track(clip, follower, last);
    const started = ripple(tracks);
    if (!started.ok) throw new Error(started.reason);
    const patches = computeRippleTrim(started.session, 64);
    expect(patches).not.toBeNull();
    const [a, b, c] = applyRippleTrim(tracks, started.session, patches!)![0].clips;
    expect(b.timelineOffset).toBe(clipEndTime(a));
    expect(c.timelineOffset).toBe(clipEndTime(b));
  });

  it("allows ripple after a touching flash-in clip and detects an actual bullet overlap", () => {
    const previous = { ...clip, id: "previous", speed: 1, speedRamp: flashIn };
    const target = { ...clip, timelineOffset: clipEndTime(previous) };
    expect(ripple(track(previous, target)).ok).toBe(true);

    const slower = { ...previous, speedRamp: bullet };
    const overlapping = { ...target, timelineOffset: previous.timelineOffset + 12 };
    expect(ripple(track(slower, overlapping))).toEqual({ ok: false, reason: "overlap" });
  });

  it("rejects an in-flight ripple when a speed ramp is added to its target", () => {
    const tracks = track(clip);
    const started = ripple(tracks);
    if (!started.ok) throw new Error(started.reason);
    const patches = computeRippleTrim(started.session, 64);
    expect(patches).not.toBeNull();
    expect(applyRippleTrim(track({ ...clip, speedRamp: bullet }), started.session, patches!)).toBeNull();
  });

  it("recognizes the flash-in split as an unsupported roll cut from either handle", () => {
    const [left, right] = splitTimelineClip({ ...clip, speed: 1, speedRamp: flashIn }, 6)!;
    const tracks = track(left, right);
    expect(resolveRollPair(tracks, "video", left.id, "trim-right")).toEqual({ rejection: "unsupported" });
    expect(resolveRollPair(tracks, "video", right.id, "trim-left")).toEqual({ rejection: "unsupported" });
  });

  it("rejects roll when only the neighboring clip has a varying ramp with an average speed of 1", () => {
    // For a linear speed segment the average is (endSpeed - startSpeed) / log(endSpeed / startSpeed).
    const speedRamp = rampFrom([0, Math.log(2)], [1, 2 * Math.log(2)]);
    const left = { ...clip, speed: 1, speedRamp };
    const right = { ...clip, id: "b", timelineOffset: clipEndTime(left) };
    expect(effectiveAverageSpeed(left.trimEnd - left.trimStart, speedRamp)).toBeCloseTo(1, 14);
    expect(resolveRollPair(track(left, right), "video", right.id, "trim-left")).toEqual({ rejection: "unsupported" });
  });

  it("blocks slide when it would trim a neighboring ramped clip at a touching cut", () => {
    const [left, right] = splitTimelineClip({ ...clip, speed: 1, speedRamp: flashIn }, 6)!;
    expect(beginSlide(track(left, { ...right, speedRamp: undefined }), "video", right.id))
      .toEqual({ ok: false, reason: "unsupported" });
  });

  it("reports the existing speed-ramp block for slip", () => {
    expect(getSlipBlockReason(track({ ...clip, speedRamp: flashIn }), "video", clip.id)).toBe("speed-ramp");
  });

  it("uses the analytical time for seeking, clip edges, playhead position and split", () => {
    const ramped = { ...clip, speedRamp: linear };
    const splitTime = clip.timelineOffset + 6 * Math.log(1.5);
    const end = clip.timelineOffset + 6 * Math.log(3);
    expectWithinTolerance(clipEndTime(ramped), end);
    expectWithinTolerance(timelineToSourceTime([ramped], splitTime).sourceTime, 5);
    expectWithinTolerance(resolvePlaybackTimelinePosition(5, [ramped], null).timelineTime, splitTime);

    const [left, right] = splitTimelineClip(ramped, splitTime)!;
    expectWithinTolerance(left.trimEnd, 5);
    expect(right.trimStart).toBe(left.trimEnd);
    expect(right.timelineOffset).toBe(splitTime);
    expectWithinTolerance(clipEndTime(left), splitTime);
    expectWithinTolerance(clipEndTime(right), end);
    expect(evaluateSpeedAt(left.speedRamp, 1)).toBe(evaluateSpeedAt(right.speedRamp, 0));
    expect(left.audioFadeOut).toBeUndefined();
    expect(right.audioFadeIn).toBeUndefined();
    expect(splitTimelineClip(ramped, clip.timelineOffset)).toBeUndefined();
    expect(splitTimelineClip(ramped, clipEndTime(ramped))).toBeUndefined();
  });

  it("splits reversed speed-ramped clips preserving playback continuity", () => {
    const reversedRamps = [
      ...rampCases,
      rampFrom([0, 7], [0.1, 7], [0.3, 0.5], [0.65, 4], [1, 0.75]),
    ];
    const seek = (clips: TimelineClip[], time: number) => timelineToSourceTime(clips, time).sourceTime;

    for (const speedRamp of reversedRamps) {
      const original: TimelineClip = { ...clip, speed: 1, speedRamp, isReversed: true };
      const start = original.timelineOffset;
      const end = clipEndTime(original);
      for (const fraction of [0.13, 0.37, 0.5, 0.81]) {
        const splitTime = start + (end - start) * fraction;
        const result = splitTimelineClip(original, splitTime);
        expect(result).toBeDefined();
        const [left, right] = result!;
        expect(left.isReversed).toBe(true);
        expect(right.isReversed).toBe(true);
        expect(right.timelineOffset).toBe(splitTime);
        expectWithinTolerance(clipEndTime(left), splitTime);
        expectWithinTolerance(clipEndTime(right), end);
        // Reversed order: left covers high source seconds, right covers low source seconds.
        expect(left.trimEnd).toBe(original.trimEnd);
        expect(right.trimStart).toBe(original.trimStart);
        expectWithinTolerance(left.trimStart, right.trimEnd);
        expectWithinTolerance(left.trimStart, 2 + 14 - (2 + mapTimelineToSourceTime(splitTime - start, 12, speedRamp)));
        expectWithinTolerance(seek([left], splitTime), seek([original], splitTime));
        expectWithinTolerance(seek([right], splitTime), seek([original], splitTime));

        const steps = 40;
        const times = Array.from({ length: steps + 1 }, (_, i) => start + (end - start) * (i / steps));
        for (const t of [...times, splitTime - 0.001, splitTime, splitTime + 0.001]) {
          expectWithinTolerance(seek([left, right], t), seek([original], t));
        }
        expectWithinTolerance(seek([original], start), original.trimEnd);
        expectWithinTolerance(seek([original], end), original.trimStart);
      }
      expect(splitTimelineClip(original, start)).toBeUndefined();
      expect(splitTimelineClip(original, end)).toBeUndefined();
    }
  });

  it("splits each reversed speed-ramp preset at the seam speed without losing ramp shape", () => {
    for (const { points } of rampCases) {
      const speedRamp = rampFrom(...points.map(({ position, speed }) => [position, speed] as [number, number]));
      const original: TimelineClip = { ...clip, speed: 1, speedRamp, isReversed: true };
      const start = original.timelineOffset;
      const end = clipEndTime(original);
      const splitTime = start + (end - start) * 0.42;
      const forward = mapTimelineToSourceTime(splitTime - start, 12, speedRamp);
      const fraction = forward / 12;
      const seam = evaluateSpeedAt(speedRamp, fraction);
      const [left, right] = splitTimelineClip(original, splitTime)!;
      expect(left.speedRamp).toBeDefined();
      expect(right.speedRamp).toBeDefined();
      expectWithinTolerance(evaluateSpeedAt(left.speedRamp, 1), seam);
      expectWithinTolerance(evaluateSpeedAt(right.speedRamp, 0), seam);
      expectWithinTolerance(
        clipEndTime(left) - left.timelineOffset + clipEndTime(right) - right.timelineOffset,
        end - start,
      );
    }
  });

  it("preserves duration and exact inverses when splitting a near-flat speed ramp", () => {
    const nearFlat = rampFrom([0, 0.25], [1, 0.2500000008]);
    const original: TimelineClip = {
      ...clip, trimStart: 0, trimEnd: 10, timelineOffset: 0, speed: 1,
      speedRamp: nearFlat, isReversed: true,
    };
    const end = clipEndTime(original);
    const splitTime = 20;
    const [left, right] = splitTimelineClip(original, splitTime)!;
    expectWithinTolerance(clipEndTime(left), splitTime);
    expectWithinTolerance(clipEndTime(right), end);
    expect(Math.abs(clipEndTime(right) - end)).toBeLessThan(1e-9);

    const span = 10;
    for (const s of [0, 0.5, 2.5, 5, 7.5, 9.5, 10]) {
      const t = mapSourceToTimelineTime(s, span, nearFlat);
      expectWithinTolerance(mapTimelineToSourceTime(t, span, nearFlat), s);
    }
    for (const [segment, ramp] of [[left, left.speedRamp], [right, right.speedRamp]] as const) {
      const segmentSpan = segment.trimEnd - segment.trimStart;
      for (const s of [0.5, 2.5, 3.75]) {
        const offset = segmentSpan * (s / 5);
        const t = mapSourceToTimelineTime(offset, segmentSpan, ramp);
        expectWithinTolerance(mapTimelineToSourceTime(t, segmentSpan, ramp), offset);
      }
    }
  });

  it("keeps constant-speed trim math and the original optional property shape", () => {
    for (const input of [clip, { ...clip, speedRamp: rampFrom([NaN, 1]) }]) {
      const [left, right] = splitTimelineClip(input, 8)!;
      expect(left.trimEnd).toBe(8);
      expect(right.trimStart).toBe(8);
      expect(left).not.toHaveProperty("speedRamp");
      expect(right).not.toHaveProperty("speedRamp");
    }
  });
});

describe("applyGuardedRampMove (drag frames inside a batched state updater)", () => {
  const base: SpeedRamp = { preset: "custom", points: [{ position: 0, speed: 3 }, { position: 1, speed: 1 }] };
  type Updater = (ramp: SpeedRamp) => SpeedRamp;
  /** Mirrors SpeedPanel.editRamp: an `undefined` edit leaves the latest ramp untouched. */
  const dragFrame = (expected: SpeedRamp["points"], speed: number): Updater => (current) =>
    applyGuardedRampMove(current, expected, 0, 0, speed) ?? current;
  const undoTo = (snapshot: SpeedRamp): Updater => () => snapshot;
  const flush = (start: SpeedRamp, queue: Updater[]) => queue.reduce((ramp, update) => update(ramp), start);

  it("applies sequential frames queued in one batch, each against the curve the drag last committed", () => {
    const first = moveSpeedRampPoint(base, 0, 0, 3.25)!;
    const result = flush(base, [dragFrame(base.points, 3.25), dragFrame(first.points, 3.5)]);
    expect(result.points[0].speed).toBe(3.5);
  });

  it("drops a stale frame when Undo (3x) lands in the same batch after 3x -> 3.25x", () => {
    const first = moveSpeedRampPoint(base, 0, 0, 3.25)!;
    const committed = flush(base, [dragFrame(base.points, 3.25)]);
    expect(committed.points[0].speed).toBe(3.25);
    // Undo -> 3x and the next move (expected 3.25x -> 3.5x) are queued before React commits.
    const result = flush(committed, [undoTo(base), dragFrame(first.points, 3.5)]);
    expect(result.points[0].speed).toBe(3);
    expect(isDragTargetIntact(moveSpeedRampPoint(first, 0, 0, 3.5)!.points, result.points)).toBe(false);
  });

  it("returns undefined for a missing or changed curve and moves when intact", () => {
    expect(applyGuardedRampMove(undefined, base.points, 0, 0, 2)).toBeUndefined();
    expect(applyGuardedRampMove(base, [{ position: 0, speed: 3.25 }, { position: 1, speed: 1 }], 0, 0, 3.5)).toBeUndefined();
    expect(applyGuardedRampMove(base, base.points, 0, 0, 2)?.points[0].speed).toBe(2);
  });
});

describe("applyDragRampMove (cancellation token shared by one drag's frames)", () => {
  const base: SpeedRamp = { preset: "custom", points: [{ position: 0, speed: 3 }, { position: 1, speed: 1 }] };
  type Updater = (ramp: SpeedRamp) => SpeedRamp;
  /** Mirrors SpeedPanel.movePoint for drag frames: an `undefined` edit leaves the latest ramp untouched. */
  const dragFrame = (expected: SpeedRamp["points"], token: RampDragToken, speed: number): Updater => (current) =>
    applyDragRampMove(current, expected, token, 0, 0, speed) ?? current;
  const undoTo = (snapshot: SpeedRamp): Updater => () => snapshot;
  const flush = (start: SpeedRamp, queue: Updater[]) => queue.reduce((ramp, update) => update(ramp), start);
  const at = (speed: number) => moveSpeedRampPoint(base, 0, 0, speed)!;

  it("keeps Undo (3x) when the queue is Undo(3x) -> move(3x) -> move(3.5x) after committing 3.25x", () => {
    const token: RampDragToken = { cancelled: false };
    const committed = flush(base, [dragFrame(base.points, token, 3.25)]);
    expect(committed.points[0].speed).toBe(3.25);
    expect(token.cancelled).toBe(false);
    // The graph advanced its expected curve to 3.25x -> 3x before the updaters ran, so frame two expects 3x.
    const result = flush(committed, [
      undoTo(base),
      dragFrame(at(3.25).points, token, 3),
      dragFrame(at(3).points, token, 3.5),
    ]);
    expect(result.points[0].speed).toBe(3);
    expect(result).toBe(base);
    expect(token.cancelled).toBe(true);
  });

  it("without the token the same queue would overwrite Undo, proving the token is what blocks it", () => {
    const committed = flush(base, [(c) => applyGuardedRampMove(c, base.points, 0, 0, 3.25) ?? c]);
    const result = flush(committed, [
      undoTo(base),
      (c) => applyGuardedRampMove(c, at(3.25).points, 0, 0, 3) ?? c,
      (c) => applyGuardedRampMove(c, at(3).points, 0, 0, 3.5) ?? c,
    ]);
    expect(result.points[0].speed).toBe(3.5);
  });

  it("drops every frame once cancelled, and cancels on a missing curve", () => {
    const cancelled: RampDragToken = { cancelled: true };
    expect(applyDragRampMove(base, base.points, cancelled, 0, 0, 2)).toBeUndefined();
    const missing: RampDragToken = { cancelled: false };
    expect(applyDragRampMove(undefined, base.points, missing, 0, 0, 2)).toBeUndefined();
    expect(missing.cancelled).toBe(true);
    const live: RampDragToken = { cancelled: false };
    expect(applyDragRampMove(base, base.points, live, 0, 0, 2)?.points[0].speed).toBe(2);
    expect(live.cancelled).toBe(false);
  });
});
