import { describe, it, expect } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { collectSnapAnchors, snapClipGesture, type SnapMode } from "../lib/timeline-snap";

const makeClip = (over: Partial<TimelineClip> = {}): TimelineClip => ({
  id: "a",
  sourceUri: "file:///a.mp4",
  name: "a",
  duration: 20,
  trimStart: 0,
  trimEnd: 4,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...over,
});

const makeTrack = (id: string, clips: TimelineClip[], over: Partial<TimelineTrack> = {}): TimelineTrack => ({
  id,
  type: "video",
  label: id,
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#000000",
  ...over,
});

const snap = (
  mode: SnapMode,
  dx: number,
  anchors: number[],
  over: Partial<TimelineClip> = {},
  pixelsPerSecond = 30,
) => snapClipGesture({ mode, clip: makeClip(over), dx, pixelsPerSecond, anchors });

describe("collectSnapAnchors", () => {
  it("includes the origin, the playhead and both edges of other clips at their speed", () => {
    const tracks = [
      makeTrack("v1", [makeClip(), makeClip({ id: "b", timelineOffset: 6, trimEnd: 3 })]),
      makeTrack("a1", [makeClip({ id: "c", timelineOffset: 10, trimStart: 2, trimEnd: 10, speed: 2 })], {
        type: "audio",
        isMuted: true,
      }),
    ];
    expect(collectSnapAnchors(tracks, "v1", "a", 2.5)).toEqual([0, 2.5, 6, 9, 10, 14]);
  });

  it("excludes the selected clip by both track and clip id", () => {
    const tracks = [
      makeTrack("v1", [makeClip()]),
      makeTrack("v2", [makeClip({ timelineOffset: 7 })]),
    ];
    expect(collectSnapAnchors(tracks, "v1", "a", Number.NaN)).toEqual([0, 7, 11]);
  });

  it("excludes hidden tracks", () => {
    const tracks = [makeTrack("v2", [makeClip({ id: "b", timelineOffset: 6 })], { isHidden: true })];
    expect(collectSnapAnchors(tracks, "v1", "a", 0)).toEqual([0, 0]);
  });

  it("excludes invalid and degenerate spans", () => {
    const invalid: Partial<TimelineClip>[] = [
      { speed: 0 },
      { speed: -1 },
      { speed: Number.NaN },
      { speed: Number.POSITIVE_INFINITY },
      { trimEnd: 0 },
      { trimStart: 5 },
      { trimEnd: Number.POSITIVE_INFINITY },
      { timelineOffset: Number.NaN },
      { timelineOffset: -1 },
    ];
    const tracks = [makeTrack("v2", invalid.map((over, i) => makeClip({ id: `x${i}`, ...over })))];
    expect(collectSnapAnchors(tracks, "v1", "a", -1)).toEqual([0]);
  });
});

describe("snapClipGesture: right trim", () => {
  it("snaps a 57px drag at 30px/s from 5.9 to exactly 6", () => {
    expect(snap("trim-right", 57, [0, 6, 9])).toEqual({ trimEnd: 6 });
  });

  it.each([
    // [pixelsPerSecond, dx inside the threshold, dx outside it]
    [64, 120, 119], // 8px = 0.125s, inclusive
    [8, 14, 13], // capped at 0.25s, inclusive
    [100, 193, 191], // 8px = 0.08s
  ])("uses min(8px, 0.25s) at %d px/s", (pps, inside, outside) => {
    expect(snap("trim-right", inside, [6], {}, pps)).toEqual({ trimEnd: 6 });
    expect(snap("trim-right", outside, [6], {}, pps)).toBeNull();
  });

  it.each([
    // [speed, anchor, dx, expected source trimEnd]
    [2, 5, 114, 10],
    [0.5, 10, 13.5, 6.5],
  ])("maps the anchor back to source time at %dx", (speed, anchor, dx, trimEnd) => {
    expect(snap("trim-right", dx, [anchor], { timelineOffset: 1, trimStart: 2, trimEnd: 6, speed })).toEqual({
      trimEnd,
    });
  });

  it("does not snap past the source end", () => {
    expect(snap("trim-right", 57, [6], { duration: 5.95 })).toBeNull();
    expect(snap("trim-right", 57, [6], { duration: 6 })).toEqual({ trimEnd: 6 });
  });

  it("keeps at least 0.5 source seconds", () => {
    expect(snap("trim-right", -105, [0.4])).toBeNull();
    expect(snap("trim-right", -102, [0.5])).toEqual({ trimEnd: 0.5 });
  });
});

describe("snapClipGesture: left trim", () => {
  it.each([
    // [speed, anchor, dx, expected source trimStart]
    [2, 3, -54, 4],
    [0.5, 5, 13.5, 6.5],
  ])("moves the left edge onto the anchor at %dx", (speed, anchor, dx, trimStart) => {
    expect(snap("trim-left", dx, [anchor], { timelineOffset: 4, trimStart: 6, trimEnd: 14, speed })).toEqual({
      trimStart,
      timelineOffset: anchor,
    });
  });

  it("stops at the timeline origin", () => {
    expect(snap("trim-left", -33, [0], { timelineOffset: 1, trimStart: 5, trimEnd: 9 })).toEqual({
      trimStart: 4,
      timelineOffset: 0,
    });
  });

  it("does not snap before the source start", () => {
    expect(snap("trim-left", -15, [3.4], { timelineOffset: 4, trimStart: 0.5, trimEnd: 4.5 })).toBeNull();
  });

  it("does not cross the 0.5 source second minimum", () => {
    expect(snap("trim-left", 105, [3.6])).toBeNull();
    expect(snap("trim-left", 102, [3.5])).toEqual({ trimStart: 3.5, timelineOffset: 3.5 });
  });
});

describe("snapClipGesture: move", () => {
  it("snaps the leading edge and leaves source trims untouched", () => {
    expect(snap("move", 117, [5], { timelineOffset: 1, speed: 2 })).toEqual({ timelineOffset: 5 });
  });

  it.each([
    // [speed, anchor, dx, expected offset]
    [2, 10, 207, 8],
    [0.5, 20, 327, 12],
  ])("snaps the trailing edge at %dx", (speed, anchor, dx, timelineOffset) => {
    expect(snap("move", dx, [anchor], { timelineOffset: 1, speed })).toEqual({ timelineOffset });
  });

  it("picks whichever edge is nearest", () => {
    const clip = { timelineOffset: 1, speed: 2 }; // 2s long, dragged to 4.9–6.9
    expect(snap("move", 117, [5, 7.05], clip)).toEqual({ timelineOffset: 5 });
    expect(snap("move", 117, [5.14, 7], clip)).toEqual({ timelineOffset: 5 });
  });

  it("does not let a trailing-edge snap go before the origin", () => {
    expect(snap("move", -30, [3.9], { timelineOffset: 1 })).toBeNull();
  });

  it("clamps to the origin", () => {
    expect(snap("move", -300, [0], { timelineOffset: 1 })).toEqual({ timelineOffset: 0 });
  });
});

describe("snapClipGesture: ties and no-ops", () => {
  it("prefers the earlier target regardless of anchor order", () => {
    expect(snap("trim-right", 60, [6.125, 5.875])).toEqual({ trimEnd: 5.875 });
    expect(snap("trim-right", 60, [5.875, 6.125])).toEqual({ trimEnd: 5.875 });
    // 5.9 is not exactly representable; the two distances differ only by float noise.
    expect(snap("trim-right", 57, [6, 5.8])).toEqual({ trimEnd: 5.8 });
  });

  it("prefers the earlier target when both moving edges are equally close", () => {
    const clip = { timelineOffset: 1, speed: 2 }; // dragged to 4.875–6.875 at 64px/s
    expect(snap("move", 248, [7, 5], clip, 64)).toEqual({ timelineOffset: 5 });
    expect(snap("move", 248, [7, 4.75], clip, 64)).toEqual({ timelineOffset: 4.75 });
  });

  it.each<SnapMode>(["move", "trim-left", "trim-right"])("does not snap %s without movement", (mode) => {
    expect(snap(mode, 0, [0.1, 4.1], { timelineOffset: 0 })).toBeNull();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("does not snap with speed %d", (speed) => {
    expect(snap("trim-right", 57, [6], { speed })).toBeNull();
    expect(snap("move", 57, [6], { speed })).toBeNull();
  });

  it.each([0, -30, Number.NaN, Number.POSITIVE_INFINITY])("does not snap with %d px/s", (pps) => {
    expect(snap("trim-right", 57, [6], {}, pps)).toBeNull();
  });

  it("ignores non-finite pointer, clip and anchor values", () => {
    expect(snap("trim-right", Number.NaN, [6])).toBeNull();
    expect(snap("move", 57, [6], { timelineOffset: Number.NaN })).toBeNull();
    expect(snap("trim-right", 57, [6], { duration: Number.NaN })).toBeNull();
    expect(snap("trim-right", 57, [Number.NaN, Number.POSITIVE_INFINITY])).toBeNull();
  });
});
