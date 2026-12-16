import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import {
  computeSpeedRampDuration, effectiveAverageSpeed, evaluateSpeedAt, mapSourceToTimelineTime,
  mapTimelineToSourceTime, sanitizeSpeedRamp, SPEED_RAMP_PRESETS, splitSpeedRamp, type SpeedRamp,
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
