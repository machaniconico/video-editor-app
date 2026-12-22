import { describe, expect, it, vi } from "vitest";

import { usePlotGesture as createPlotGesture, type PlotGestureHandlers } from "../components/editor/use-plot-gesture";
import { MAX_VOLUME_KEYFRAMES, type VolumeKeyframe } from "../lib/audio-volume-keyframes";
import {
  clipTimelineDuration,
  collectClipKeyframeTimelineTimes,
  findAdjacentKeyframeTime,
  findCollidingClipKeyframe,
  findNearestHandle,
  isClipKeyframeDragCurrent,
  isVolumeKeyframeDragCurrent,
  isWithinClipDuration,
  moveClipKeyframe,
  moveVolumeKeyframeAtIndex,
  pixelToTimeValue,
  sampleKeyframeCurve,
  timeValueToPixel,
  toggleClipTransformKeyframeAtPlayhead,
  toggleClipVolumeKeyframeAtPlayhead,
  upsertVisibleVolumeKeyframe,
  type PlotBounds,
} from "../lib/direct-keyframe-edit";
import type { ClipMask, TimelineClip, TimelineTrack } from "../lib/editor-context";
import { interpolateKeyframes, type Keyframe } from "../lib/keyframes";
import { computeSpeedRampDuration } from "../lib/speed-ramp";

// The gesture hook runs as a plain function: PanResponder.create hands back its callbacks.
// Outside `mountPlotGesture` every hook call is fresh; inside it, refs and memos persist per slot
// so re-calling the hook behaves like a re-render of the same component.
const hookHost = vi.hoisted(() => ({ slots: null as unknown[] | null, index: 0 }));
vi.mock("react", () => {
  const slot = <T>(init: () => T): T => {
    if (!hookHost.slots) return init();
    const i = hookHost.index++;
    if (!(i in hookHost.slots)) hookHost.slots[i] = init();
    return hookHost.slots[i] as T;
  };
  return {
    useRef: <T>(current: T) => slot(() => ({ current })),
    useMemo: <T>(factory: () => T) => slot(factory),
    useLayoutEffect: (effect: () => void) => effect(),
  };
});
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  PanResponder: { create: (config: object) => config },
}));

const BOUNDS: PlotBounds = { width: 220, height: 120, padX: 10, padY: 10 };

const vol = (time: number, volume: number, easing: VolumeKeyframe["easing"] = "linear"): VolumeKeyframe =>
  ({ time, volume, easing });

const kf = (id: string, time: number, value: number, over: Partial<Keyframe> = {}): Keyframe =>
  ({ id, time, value, property: "opacity", easing: "linear", ...over });

function keyframedClip(id: string, times: number[], overrides: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id, name: id, sourceUri: "clip.mp4", duration: 4, trimStart: 0, trimEnd: 4,
    timelineOffset: 0, speed: 1, volume: 1,
    keyframes: times.map((time, index) => kf(`${id}-${index}`, time, 100)),
    ...overrides,
  };
}

function keyframeTrack(id: string, clips: TimelineClip[], isHidden = false): TimelineTrack {
  return { id, clips, isHidden, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#fff" };
}

describe("toggleClipTransformKeyframeAtPlayhead", () => {
  it("adds all five default transform values at the clip-local time and updates only the target clip", () => {
    const clip = keyframedClip("clip", [], { timelineOffset: 10, keyframes: undefined, volumeKeyframes: [vol(1, 0.5)] });
    const sibling = keyframedClip("sibling", []);
    const otherTrack = keyframeTrack("other", [keyframedClip("clip", [1])]);
    const tracks = [otherTrack, keyframeTrack("target", [sibling, clip])];

    const result = toggleClipTransformKeyframeAtPlayhead(tracks, "target", "clip", 11.25, { idPrefix: "test" });
    expect(result).toMatchObject({ ok: true, action: "added", localTime: 1.25, affectedCount: 5 });
    if (!result.ok) throw new Error(result.reason);
    expect(result.tracks[0]).toBe(otherTrack);
    expect(result.tracks[1].clips[0]).toBe(sibling);
    expect(result.tracks[1].clips[1]).toEqual({
      ...clip,
      keyframes: [["x", 0], ["y", 0], ["scale", 100], ["rotation", 0], ["opacity", 100]].map(([property, value], index) => ({
        id: `test_${property}_${index}`, time: 1.25, property, value, easing: "ease-in-out",
      })),
    });
    expect(tracks[1].clips[1].keyframes).toBeUndefined();
  });

  it("interpolates active properties in canonical order and removes only nearby keyframes on the next toggle", () => {
    const opacityEnd = kf("opacity-end", 2, 100, { easing: "ease-in" });
    const opacityStart = kf("opacity-start", 0, 20);
    const scaleStart = kf("scale-start", 0, 100, { property: "scale" });
    const scaleEnd = kf("scale-end", 2, 180, { property: "scale" });
    const clip = keyframedClip("clip", [], { keyframes: [opacityEnd, opacityStart, scaleStart, scaleEnd] });
    const tracks = [keyframeTrack("track", [clip])];
    const added = toggleClipTransformKeyframeAtPlayhead(tracks, "track", "clip", 1, { idPrefix: "test" });
    expect(added).toMatchObject({ ok: true, action: "added", localTime: 1, affectedCount: 2 });
    if (!added.ok) throw new Error(added.reason);
    expect(added.tracks[0].clips[0].keyframes).toEqual([
      opacityStart, scaleStart,
      kf("test_scale_0", 1, 140, { property: "scale", easing: "ease-in-out" }),
      kf("test_opacity_1", 1, 40, { easing: "ease-in-out" }),
      opacityEnd, scaleEnd,
    ]);

    const removed = toggleClipTransformKeyframeAtPlayhead(added.tracks, "track", "clip", 1.004);
    expect(removed).toMatchObject({ ok: true, action: "removed", localTime: 1.004, affectedCount: 2 });
    if (!removed.ok) throw new Error(removed.reason);
    expect(removed.tracks[0].clips[0].keyframes).toEqual([opacityStart, scaleStart, opacityEnd, scaleEnd]);
  });

  it.each([
    undefined,
    { epsilon: 0.005 },
  ])("removes a keyframe at the 5 ms boundary with options %j", (options) => {
    const clip = keyframedClip("clip", [1], { timelineOffset: 10 });
    const tracks = [keyframeTrack("track", [clip])];

    const result = toggleClipTransformKeyframeAtPlayhead(tracks, "track", "clip", 11.005, options);
    expect(result).toMatchObject({ ok: true, action: "removed", affectedCount: 1 });
    if (!result.ok) throw new Error(result.reason);
    expect(result.tracks[0].clips[0].keyframes).toEqual([]);
  });

  it("keeps a hidden keyframe when toggling at the trim end", () => {
    const hidden = kf("hidden", 2.003, 40, { property: "x" });
    const clip = keyframedClip("clip", [], { duration: 2, trimEnd: 2, timelineOffset: 10, keyframes: [hidden] });
    const tracks = [keyframeTrack("track", [clip])];
    const currentTime = clip.timelineOffset + 2;

    const added = toggleClipTransformKeyframeAtPlayhead(tracks, "track", "clip", currentTime);
    expect(added).toMatchObject({ ok: true, action: "added", localTime: 2, affectedCount: 5 });
    if (!added.ok) throw new Error(added.reason);
    const keys = added.tracks[0].clips[0].keyframes ?? [];
    expect(keys.slice(0, 5).map(({ property, time }) => ({ property, time })))
      .toEqual(["x", "y", "scale", "rotation", "opacity"].map((property) => ({ property, time: 2 })));
    expect(keys[5]).toBe(hidden);

    const removed = toggleClipTransformKeyframeAtPlayhead(added.tracks, "track", "clip", currentTime);
    expect(removed).toMatchObject({ ok: true, action: "removed", affectedCount: 5 });
    if (!removed.ok) throw new Error(removed.reason);
    expect(removed.tracks[0].clips[0].keyframes).toEqual([hidden]);
  });

  it.each([
    [{}, {}, "wrong-track", "clip", 1, "missing"],
    [{}, {}, "track", "wrong-clip", 1, "missing"],
    [{ isLocked: true }, {}, "track", "clip", 1, "locked"],
    [{ type: "audio" }, {}, "track", "clip", 1, "unsupported"],
    [{}, { compound: { label: "Compound", clips: [] } }, "track", "clip", 1, "unsupported"],
    [{}, { timelineOffset: 2 }, "track", "clip", 1, "out-of-range"],
    [{}, { speed: 2 }, "track", "clip", 2.001, "out-of-range"],
    [{}, { trimEnd: 0 }, "track", "clip", 0, "out-of-range"],
    [{}, { timelineOffset: Infinity }, "track", "clip", 1, "out-of-range"],
    [{}, {}, "track", "clip", NaN, "out-of-range"],
  ] satisfies [Partial<TimelineTrack>, Partial<TimelineClip>, string, string, number, string][])("rejects track %j and clip %j at %s/%s time %s with %s", (trackPatch, clipPatch, trackId, clipId, time, reason) => {
    const tracks = [{ ...keyframeTrack("track", [keyframedClip("clip", [], clipPatch)]), ...trackPatch }];
    expect(toggleClipTransformKeyframeAtPlayhead(tracks, trackId, clipId, time)).toEqual({ ok: false, reason });
  });

  it.each([[10 - 1e-12, 0], [12 + 1e-12, 2]])("clamps roundoff at timeline time %s to %s", (time, boundary) => {
    const tracks = [keyframeTrack("track", [keyframedClip("clip", [], { timelineOffset: 10, speed: 2 })])];
    const result = toggleClipTransformKeyframeAtPlayhead(tracks, "track", "clip", time);
    expect(result).toMatchObject({ ok: true, action: "added", localTime: boundary });
    if (!result.ok) throw new Error(result.reason);
    expect(result.tracks[0].clips[0].keyframes?.map((keyframe) => keyframe.time)).toEqual(Array(5).fill(boundary));
  });

  it("assigns a distinct ID if a keyframe has already moved away from its original time", () => {
    const existing = kf("kf_clip_1_opacity_0", 2, 50);
    const clip = keyframedClip("clip", [], { keyframes: [existing] });
    const result = toggleClipTransformKeyframeAtPlayhead([keyframeTrack("track", [clip])], "track", "clip", 1);
    expect(result).toMatchObject({ ok: true, action: "added", affectedCount: 1 });
    if (!result.ok) throw new Error(result.reason);
    const keys = result.tracks[0].clips[0].keyframes!;
    expect(keys[0].id).not.toBe(existing.id);
    expect(keys[1]).toBe(existing);
  });

  it("ignores malformed persisted entries and uses only valid properties when choosing what to add", () => {
    const unknownProperty = { ...kf("unknown", 0, 7), property: "unknown" };
    const keyframes = [null, false, "str", {}, { time: "1" }, { time: NaN }, { time: Infinity }, unknownProperty];
    const clip = keyframedClip("clip", [], { keyframes: keyframes as unknown as Keyframe[] });
    const result = toggleClipTransformKeyframeAtPlayhead([keyframeTrack("track", [clip])], "track", "clip", 1);
    expect(result).toMatchObject({ ok: true, action: "added", affectedCount: 5 });
    if (!result.ok) throw new Error(result.reason);
    expect(result.tracks[0].clips[0].keyframes?.map((keyframe) => keyframe.property))
      .toEqual(["unknown", "x", "y", "scale", "rotation", "opacity"]);
  });
});

describe("toggleClipVolumeKeyframeAtPlayhead", () => {
  it("adds the interpolated volume on a video clip and updates only that clip", () => {
    const volumeKeyframes = [vol(0, 0.5), vol(2, 1.5, "ease-in")];
    const clip = keyframedClip("clip", [1], { timelineOffset: 10, volumeKeyframes });
    const sibling = keyframedClip("sibling", []);
    const other = keyframeTrack("other", [keyframedClip("clip", [])]);
    const tracks = [other, keyframeTrack("track", [clip, sibling])];
    const result = toggleClipVolumeKeyframeAtPlayhead(tracks, "track", "clip", 11);

    expect(result).toMatchObject({ ok: true, action: "added", localTime: 1, volume: 0.75 });
    if (!result.ok) throw new Error(result.reason);
    expect(result.tracks[0]).toBe(other);
    expect(result.tracks[1].clips[1]).toBe(sibling);
    expect(result.tracks[1].clips[0]).toEqual({ ...clip, volumeKeyframes: [volumeKeyframes[0], vol(1, 0.75), volumeKeyframes[1]] });
    expect(clip.volumeKeyframes).toEqual([vol(0, 0.5), vol(2, 1.5, "ease-in")]);
  });

  it.each([11, 11.005])("adds unity gain on audio and removes it at timeline time %s", (removeAt) => {
    const clip = keyframedClip("clip", [], { timelineOffset: 10, volume: 0.35 });
    const tracks: TimelineTrack[] = [{ ...keyframeTrack("track", [clip]), type: "audio" }];
    const added = toggleClipVolumeKeyframeAtPlayhead(tracks, "track", "clip", 11);

    expect(added).toMatchObject({ ok: true, action: "added", localTime: 1, volume: 1 });
    if (!added.ok) throw new Error(added.reason);
    expect(added.tracks[0].clips[0]).toMatchObject({ volume: 0.35, volumeKeyframes: [vol(1, 1)] });

    const removed = toggleClipVolumeKeyframeAtPlayhead(added.tracks, "track", "clip", removeAt);
    expect(removed).toMatchObject({ ok: true, action: "removed", localTime: removeAt - 10 });
    if (!removed.ok) throw new Error(removed.reason);
    expect(removed.tracks[0].clips[0].volumeKeyframes).toBeUndefined();
  });

  it("preserves a nearby hidden volume keyframe when adding and removing at the trim end", () => {
    const hidden = vol(1.003, 0.5, "ease-out");
    const clip = keyframedClip("clip", [], { timelineOffset: 10, trimEnd: 1, volumeKeyframes: [hidden] });
    const tracks = [keyframeTrack("track", [clip])];
    const added = toggleClipVolumeKeyframeAtPlayhead(tracks, "track", "clip", 11 + 1e-12);

    expect(added).toMatchObject({ ok: true, action: "added", localTime: 1, volume: 0.5 });
    if (!added.ok) throw new Error(added.reason);
    expect(added.tracks[0].clips[0].volumeKeyframes).toEqual([vol(1, 0.5), hidden]);

    const removed = toggleClipVolumeKeyframeAtPlayhead(added.tracks, "track", "clip", 11);
    expect(removed).toMatchObject({ ok: true, action: "removed", localTime: 1 });
    if (!removed.ok) throw new Error(removed.reason);
    expect(removed.tracks[0].clips[0].volumeKeyframes).toEqual([hidden]);
  });

  it("preserves keyframes at capacity and still allows a visible keyframe to be removed", () => {
    const hidden = Array.from({ length: MAX_VOLUME_KEYFRAMES - 1 }, (_, index) => vol(index + 5, 0.5));
    const clip = keyframedClip("clip", [], { volumeKeyframes: [vol(0, 1), ...hidden] });
    const tracks = [keyframeTrack("track", [clip])];
    expect(toggleClipVolumeKeyframeAtPlayhead(tracks, "track", "clip", 1)).toEqual({ ok: false, reason: "keyframe-limit" });

    const removed = toggleClipVolumeKeyframeAtPlayhead(tracks, "track", "clip", 0);
    expect(removed).toMatchObject({ ok: true, action: "removed" });
    if (!removed.ok) throw new Error(removed.reason);
    expect(removed.tracks[0].clips[0].volumeKeyframes).toEqual(hidden);
  });

  it.each([
    [{}, {}, "wrong-track", "clip", 1, "missing"],
    [{}, {}, "track", "wrong-clip", 1, "missing"],
    [{ isLocked: true }, {}, "track", "clip", 1, "locked"],
    [{ type: "bgm" }, {}, "track", "clip", 1, "unsupported"],
    [{}, { compound: { label: "Compound", clips: [] } }, "track", "clip", 1, "unsupported"],
    [{}, { timelineOffset: 2 }, "track", "clip", 1, "out-of-range"],
    [{}, { speed: 2 }, "track", "clip", 2.001, "out-of-range"],
    [{}, { trimEnd: 0 }, "track", "clip", 0, "out-of-range"],
    [{}, { timelineOffset: Infinity }, "track", "clip", 1, "out-of-range"],
    [{}, {}, "track", "clip", NaN, "out-of-range"],
  ] satisfies [Partial<TimelineTrack>, Partial<TimelineClip>, string, string, number, string][])("rejects track %j and clip %j at %s/%s time %s with %s", (trackPatch, clipPatch, trackId, clipId, time, reason) => {
    const tracks = [{ ...keyframeTrack("track", [keyframedClip("clip", [], clipPatch)]), ...trackPatch }];
    expect(toggleClipVolumeKeyframeAtPlayhead(tracks, trackId, clipId, time)).toEqual({ ok: false, reason });
  });
});

describe("collectClipKeyframeTimelineTimes", () => {
  it("combines transform, volume and multiple masks in ascending timeline order without duplicates", () => {
    const bounds = { x: 0, y: 0, width: 50, height: 50 };
    const mask = (id: string, time: number): ClipMask => ({
      id, shape: "rectangle", inverted: false, feather: 0, ...bounds,
      keyframes: [{ id: `${id}-key`, time, ...bounds, rotation: 0, easing: "linear" }],
    });
    const clip = keyframedClip("clip", [2, 0], {
      timelineOffset: 10,
      volumeKeyframes: [vol(1.5, 1), vol(2, 0.5)],
      masks: [mask("first", 1), mask("second", 3), mask("duplicate", 1.5)],
    });
    expect(collectClipKeyframeTimelineTimes(clip)).toEqual([10, 11, 11.5, 12, 13]);
  });

  it("keeps clip endpoints and excludes times beyond the speed-adjusted trim", () => {
    const clip = keyframedClip("clip", [-0.01, 0, 1.5, 1.51, NaN, Infinity], {
      trimStart: 1, speed: 2, timelineOffset: 10,
    });
    expect(collectClipKeyframeTimelineTimes(clip)).toEqual([10, 11.5]);
    expect(collectClipKeyframeTimelineTimes({ ...clip, trimEnd: clip.trimStart })).toEqual([]);
    expect(collectClipKeyframeTimelineTimes({ ...clip, trimEnd: NaN })).toEqual([]);
  });

  it("ignores malformed persisted keyframe and mask lists", () => {
    const clip = {
      ...keyframedClip("clip", []),
      keyframes: { time: 1 },
      volumeKeyframes: "invalid",
      masks: { keyframes: [{ time: 2 }] },
    } as unknown as TimelineClip;
    expect(collectClipKeyframeTimelineTimes(clip)).toEqual([]);
  });

  it("keeps valid times alongside malformed persisted entries", () => {
    const clip = {
      ...keyframedClip("clip", []),
      keyframes: [null, 0, { time: "0.5" }, { time: 1 }],
      volumeKeyframes: [undefined, {}, vol(2, 1)],
      masks: [null, { keyframes: { time: 0 } }, { keyframes: [null, { time: 3 }] }],
    } as unknown as TimelineClip;
    expect(collectClipKeyframeTimelineTimes(clip)).toEqual([1, 2, 3]);
  });

  it.each([-1, NaN, Infinity])("rejects the invalid timeline offset %s", (timelineOffset) => {
    expect(collectClipKeyframeTimelineTimes(keyframedClip("clip", [0], { timelineOffset }))).toEqual([]);
  });
});

describe("findAdjacentKeyframeTime", () => {
  const tracks = [
    keyframeTrack("visible", [keyframedClip("clip", [0.5, 3]), keyframedClip("disabled", [0.25], { isDisabled: true })]),
    keyframeTrack("hidden", [keyframedClip("clip", [0.125], { isDisabled: true })], true),
    keyframeTrack("second", [keyframedClip("other", [0, 2], { timelineOffset: 1 })]),
  ];

  it("scopes navigation to the selected clip even when hidden and disabled", () => {
    const selectedClip = { trackId: "hidden", clipId: "clip" };
    expect(findAdjacentKeyframeTime(tracks, 0, "next", { selectedClip })).toBe(0.125);
    expect(findAdjacentKeyframeTime(tracks, 0.125, "next", { selectedClip })).toBeNull();
    expect(findAdjacentKeyframeTime(tracks, 1, "prev", { selectedClip })).toBe(0.125);
  });

  it("returns null for a missing track or clip in the selection", () => {
    for (const selectedClip of [{ trackId: "missing", clipId: "clip" }, { trackId: "visible", clipId: "missing" }]) {
      expect(findAdjacentKeyframeTime(tracks, 0, "next", { selectedClip })).toBeNull();
    }
  });

  it("searches all visible tracks and enabled clips when no clip is selected", () => {
    expect(findAdjacentKeyframeTime(tracks, 0, "next", { selectedClip: null })).toBe(0.5);
    expect(findAdjacentKeyframeTime(tracks, 0.5, "next")).toBe(1);
    expect(findAdjacentKeyframeTime(tracks, 1, "next")).toBe(3);
    expect(findAdjacentKeyframeTime(tracks, 3, "next")).toBeNull();
    expect(findAdjacentKeyframeTime(tracks, 3, "prev")).toBe(1);
    expect(findAdjacentKeyframeTime(tracks, 0.5, "prev")).toBeNull();
  });

  it.each([[30, 1.033], [60, 1.017]])("reaches adjacent frames at %i fps in both directions", (_fps, secondTime) => {
    const adjacentTracks = [keyframeTrack("visible", [keyframedClip("clip", [1, secondTime])])];
    expect(findAdjacentKeyframeTime(adjacentTracks, 1, "next")).toBe(secondTime);
    expect(findAdjacentKeyframeTime(adjacentTracks, secondTime, "prev")).toBe(1);
  });

  it("skips the current keyframe when the playhead jitters within 5 ms", () => {
    const jitterTracks = [keyframeTrack("visible", [keyframedClip("clip", [0.983, 1, 1.017])])];
    expect(findAdjacentKeyframeTime(jitterTracks, 0.997, "next")).toBe(1.017);
    expect(findAdjacentKeyframeTime(jitterTracks, 1.003, "prev")).toBe(0.983);
  });

  const boundaryTracks = [keyframeTrack("boundaries", [keyframedClip("clip", [0.004, 0.005, 0.01, 0.02, 0.025, 0.026])])];

  it("uses strict boundaries at the default margin and accepts a custom margin", () => {
    expect(findAdjacentKeyframeTime(boundaryTracks, 0, "next")).toBe(0.01);
    expect(findAdjacentKeyframeTime(boundaryTracks, 0.025, "prev")).toBe(0.01);
    expect(findAdjacentKeyframeTime(boundaryTracks, 0.025, "next", { epsilon: 0.0005 })).toBe(0.026);
    expect(findAdjacentKeyframeTime(boundaryTracks, 0.025, "prev", { epsilon: -1 })).toBe(0.02);
  });

  it.each([NaN, Infinity, -Infinity])("normalizes non-finite current time and margin (%s)", (invalid) => {
    expect(findAdjacentKeyframeTime(boundaryTracks, invalid, "next")).toBe(0.01);
    expect(findAdjacentKeyframeTime(boundaryTracks, 0, "next", { epsilon: invalid })).toBe(0.01);
    expect(findAdjacentKeyframeTime(boundaryTracks, 0.025, "prev", { epsilon: invalid })).toBe(0.01);
  });
});

describe("timeValueToPixel / pixelToTimeValue", () => {
  it("maps the corners of the plot with value growing upwards", () => {
    expect(timeValueToPixel(0, 0, 4, 0, 2, BOUNDS)).toStrictEqual({ x: 10, y: 110 });
    expect(timeValueToPixel(4, 2, 4, 0, 2, BOUNDS)).toStrictEqual({ x: 210, y: 10 });
    expect(timeValueToPixel(2, 0, 4, -100, 100, BOUNDS)).toStrictEqual({ x: 110, y: 60 });
  });

  it("roundtrips, including a negative value range", () => {
    for (const [time, value] of [[0, -360], [1.25, -90], [3.3, 0], [5, 360]]) {
      const { x, y } = timeValueToPixel(time, value, 5, -360, 360, BOUNDS);
      const back = pixelToTimeValue(x, y, 5, -360, 360, BOUNDS);
      expect(back.time).toBeCloseTo(time, 9);
      expect(back.value).toBeCloseTo(value, 9);
    }
  });

  it("clamps points and touches outside the plot", () => {
    expect(pixelToTimeValue(-500, -500, 4, 0, 2, BOUNDS)).toStrictEqual({ time: 0, value: 2 });
    expect(pixelToTimeValue(500, 500, 4, 0, 2, BOUNDS)).toStrictEqual({ time: 4, value: 0 });
    expect(timeValueToPixel(99, -99, 4, 0, 2, BOUNDS)).toStrictEqual({ x: 210, y: 110 });
  });

  it("stays finite and in range for degenerate input", () => {
    const bad = [Number.NaN, Infinity, -Infinity];
    const bounds: PlotBounds[] = [
      BOUNDS,
      { width: 20, height: 20, padX: 10, padY: 10 },
      { width: 0, height: 0, padX: 10, padY: 10 },
      { width: Number.NaN, height: Infinity, padX: Number.NaN, padY: -Infinity },
    ];
    for (const b of bounds) {
      for (const [duration, min, max] of [[4, 0, 2], [0, 0, 2], [-1, 0, 2], [Number.NaN, 0, 2], [4, 1, 1], [4, 2, 0]]) {
        for (const n of [...bad, 50]) {
          const point = timeValueToPixel(n, n, duration, min, max, b);
          expect(Number.isFinite(point.x) && Number.isFinite(point.y)).toBe(true);
          const { time, value } = pixelToTimeValue(n, n, duration, min, max, b);
          expect(time).toBeGreaterThanOrEqual(0);
          expect(time).toBeLessThanOrEqual(Number.isFinite(duration) ? Math.max(0, duration) : 0);
          expect(value).toBeGreaterThanOrEqual(min);
          expect(value).toBeLessThanOrEqual(Math.max(min, max));
        }
      }
    }
    expect(pixelToTimeValue(100, 100, 0, 0, 2, BOUNDS).time).toBe(0);
    expect(pixelToTimeValue(100, 100, 4, 1, 1, BOUNDS).value).toBe(1);
    expect(pixelToTimeValue(100, 100, 4, 0, 2, { width: 20, height: 20, padX: 10, padY: 10 }))
      .toStrictEqual({ time: 0, value: 0 });
  });
});

describe("findNearestHandle", () => {
  const handles = [{ x: 0, y: 0, item: "a" }, { x: 30, y: 0, item: "b" }, { x: 100, y: 100, item: "c" }];

  it("picks the closest handle within an inclusive radius", () => {
    expect(findNearestHandle(20, 0, handles)).toStrictEqual({ index: 1, item: "b", distance: 10 });
    expect(findNearestHandle(100, 78, handles)).toStrictEqual({ index: 2, item: "c", distance: 22 });
    expect(findNearestHandle(100, 77.9, handles)).toBeNull();
    expect(findNearestHandle(100, 70, handles, 30)?.item).toBe("c");
  });

  it("keeps the earlier handle on a tie", () => {
    expect(findNearestHandle(15, 0, handles)?.item).toBe("a");
  });

  it("ignores non-finite coordinates", () => {
    const broken = [{ x: Number.NaN, y: 0, item: 1 }, { x: 0, y: Infinity, item: 2 }, { x: 5, y: 0, item: 3 }];
    expect(findNearestHandle(0, 0, broken)?.index).toBe(2);
    expect(findNearestHandle(Number.NaN, 0, handles)).toBeNull();
    expect(findNearestHandle(0, 0, [])).toBeNull();
  });
});

describe("moveVolumeKeyframeAtIndex", () => {
  const keys = Object.freeze([vol(0, 1), vol(2, 0.5, "ease-in"), vol(4, 1.5, "ease-out")]);

  it("moves one point, keeps its easing and re-sorts", () => {
    expect(moveVolumeKeyframeAtIndex(keys, 1, 5, 0.75, 6))
      .toStrictEqual([vol(0, 1), vol(4, 1.5, "ease-out"), vol(5, 0.75, "ease-in")]);
  });

  it("clamps time and volume, and keeps the old ones for non-finite input", () => {
    expect(moveVolumeKeyframeAtIndex(keys, 1, -3, 9, 6))
      .toStrictEqual([vol(0, 2, "ease-in"), vol(4, 1.5, "ease-out")]);
    expect(moveVolumeKeyframeAtIndex(keys, 2, 99, -1, 6)![2]).toStrictEqual(vol(6, 0, "ease-out"));
    expect(moveVolumeKeyframeAtIndex(keys, 1, Number.NaN, Infinity, 6)).toStrictEqual([...keys]);
  });

  it("replaces a point it lands on, within the snap tolerance", () => {
    expect(moveVolumeKeyframeAtIndex(keys, 1, 3.95, 0.25, 6))
      .toStrictEqual([vol(0, 1), vol(3.95, 0.25, "ease-in")]);
    expect(moveVolumeKeyframeAtIndex(keys, 1, 3.94, 0.25, 6)).toHaveLength(3);
  });

  it("never replaces a hidden point past the trim end", () => {
    const next = moveVolumeKeyframeAtIndex([vol(1, 2), vol(1.03, 1)], 0, 1, 1.5, 1);
    expect(next).toStrictEqual([vol(1, 1.5), vol(1.03, 1)]);
  });

  it("never drops the moved point itself", () => {
    expect(moveVolumeKeyframeAtIndex([vol(1, 1)], 0, 1.01, 1, 6)).toStrictEqual([vol(1.01, 1)]);
  });

  it("returns the list unchanged for an index that does not exist", () => {
    for (const index of [-1, 3, 1.5, Number.NaN]) {
      expect(moveVolumeKeyframeAtIndex(keys, index, 1, 1, 6)).toStrictEqual([...keys]);
    }
    expect(moveVolumeKeyframeAtIndex(undefined, 0, 1, 1, 6)).toBeUndefined();
  });

  it("keeps a full envelope at its size", () => {
    const full = Array.from({ length: MAX_VOLUME_KEYFRAMES }, (_, i) => vol(i, 1));
    expect(moveVolumeKeyframeAtIndex(full, 0, 0.5, 2, 200)).toHaveLength(MAX_VOLUME_KEYFRAMES);
  });
});

describe("moveClipKeyframe", () => {
  const all = Object.freeze([
    Object.freeze(kf("a", 0, 10, { easing: "cubic-bezier", bezier: [0.2, 0, 0.8, 1] })),
    Object.freeze(kf("b", 2, 80)),
    Object.freeze(kf("s", 1, 100, { property: "scale" })),
  ]);

  it("updates only the target and preserves its other fields and the order", () => {
    const next = moveClipKeyframe(all, "a", 1.23456, 55.4, 4, 0, 100);
    expect(next).toStrictEqual([{ ...all[0], time: 1.23, value: 55 }, all[1], all[2]]);
    expect(next[1]).toBe(all[1]);
    expect(next[2]).toBe(all[2]);
    expect(Object.keys(next[0])).toStrictEqual(Object.keys(all[0]));
    expect(all[0].time).toBe(0);
  });

  it("clamps time and value", () => {
    expect(moveClipKeyframe(all, "b", -1, -50, 4, 0, 100).find((k) => k.id === "b"))
      .toMatchObject({ time: 0, value: 0 });
    expect(moveClipKeyframe(all, "b", 9, 500, 4, 0, 100)[1]).toMatchObject({ time: 4, value: 100 });
    expect(moveClipKeyframe(all, "b", 9, 50, 2.345, 0, 100)[1].time).toBe(2.345);
    expect(Object.is(moveClipKeyframe(all, "b", 1, -0.2, 4, -100, 100)[1].value, 0)).toBe(true);
  });

  it("keeps the old time and value for non-finite input", () => {
    expect(moveClipKeyframe(all, "b", Number.NaN, Infinity, 4, 0, 100)).toStrictEqual([...all]);
  });

  it("changes nothing for an unknown id", () => {
    const next = moveClipKeyframe(all, "missing", 1, 1, 4, 0, 100);
    expect(next).toStrictEqual([...all]);
    next.forEach((item, i) => expect(item).toBe(all[i]));
  });

  it("replaces a same-property point it lands on, so the moved value plays", () => {
    const list = [kf("a", 1, 10), kf("b", 2, 80), kf("s", 1, 100, { property: "scale" }), kf("c", 3, 40)];
    const next = moveClipKeyframe(list, "b", 1, 80, 4, 0, 100);
    expect(next).toStrictEqual([{ ...list[1], time: 1 }, list[2], list[3]]);
    expect(interpolateKeyframes(next, "opacity", 1)).toBe(80);
    const samples = sampleKeyframeCurve(next.filter((k) => k.property === "opacity"), 4, 100, 4);
    expect(samples.find((s) => s.time === 1)?.value).toBe(80);
    expect(list).toHaveLength(4);
  });

  it("treats points within half a time step as colliding, and no further", () => {
    expect(moveClipKeyframe([kf("a", 1.005, 10), kf("b", 2, 80)], "b", 1, 80, 4, 0, 100).map((k) => k.id))
      .toStrictEqual(["b"]);
    expect(moveClipKeyframe([kf("a", 1.01, 10), kf("b", 2, 80)], "b", 1, 80, 4, 0, 100)).toHaveLength(2);
    // The end of a clip is not on the 0.01s grid.
    expect(moveClipKeyframe([kf("a", 2.345, 10), kf("b", 1, 80)], "b", 9, 80, 2.345, 0, 100))
      .toStrictEqual([kf("b", 2.345, 80)]);
  });

  it("returns an unchanged copy for non-finite or inverted arguments", () => {
    const valid = [2, 35, 4, 0, 100] as const;
    const broken: number[][] = [];
    for (let i = 0; i < valid.length; i++) {
      for (const bad of [Number.NaN, Infinity, -Infinity]) broken.push(valid.map((n, j) => (i === j ? bad : n)));
    }
    broken.push([2, 35, -1, 0, 100], [2, 35, 4, 100, 0]);
    for (const [time, value, duration, min, max] of broken) {
      const next = moveClipKeyframe(all, "a", time, value, duration, min, max);
      expect(next).not.toBe(all);
      expect(next).toStrictEqual([...all]);
    }
  });
});

describe("isClipKeyframeDragCurrent", () => {
  const list = [kf("r", 1, 270, { property: "rotation" }), kf("o", 1, 50)];
  const drag = { source: list, id: "r", property: "rotation" as const, duration: 4 };

  it("holds while the lane shows what the drag started from", () => {
    expect(isClipKeyframeDragCurrent(drag, list, "rotation", 4)).toBe(true);
  });

  it("is void after the property, duration or list changes", () => {
    expect(isClipKeyframeDragCurrent(drag, list, "opacity", 4)).toBe(false);
    expect(isClipKeyframeDragCurrent(drag, list, "rotation", 3)).toBe(false);
    expect(isClipKeyframeDragCurrent(drag, [...list], "rotation", 4)).toBe(false);
  });

  it("is void when the dragged point is not of the active property", () => {
    expect(isClipKeyframeDragCurrent({ ...drag, id: "o" }, list, "rotation", 4)).toBe(false);
    expect(isClipKeyframeDragCurrent({ ...drag, id: "gone" }, list, "rotation", 4)).toBe(false);
  });
});

describe("findCollidingClipKeyframe", () => {
  // Same plot as KeyframeTimelineLane: 260px wide, 108px tall, 14px padding, opacity 0..100.
  const LANE: PlotBounds = { width: 260, height: 108, padX: 14, padY: 14 };

  it("turns a tap above an existing point into an edit of that point", () => {
    const all = [kf("low", 2, 10), kf("rot", 2, 45, { property: "rotation" })];
    const tap = pixelToTimeValue(130, 22, 4, 0, 100, LANE);
    const time = Math.round(tap.time * 100) / 100;
    const value = Math.round(tap.value);
    expect({ time, value }).toStrictEqual({ time: 2, value: 90 });
    // The 22px handle radius misses the existing point, so only the time check can catch it.
    const handle = timeValueToPixel(2, 10, 4, 0, 100, LANE);
    expect(findNearestHandle(130, 22, [{ ...handle, item: all[0] }])).toBeNull();

    const colliding = findCollidingClipKeyframe(all, "opacity", time);
    expect(colliding?.id).toBe("low");
    const next = moveClipKeyframe(all, colliding!.id, time, value, 4, 0, 100);
    expect(next.filter((k) => k.property === "opacity")).toStrictEqual([kf("low", 2, 90)]);
    expect(interpolateKeyframes(next, "opacity", 2)).toBe(90);
    expect(next.find((k) => k.id === "rot")).toStrictEqual(all[1]);
  });

  it("matches within 0.005s only, of the same property, closest first", () => {
    const all = [kf("a", 1.004, 10), kf("b", 1, 20), kf("r", 1, 5, { property: "rotation" })];
    expect(findCollidingClipKeyframe(all, "opacity", 1)?.id).toBe("b");
    expect(findCollidingClipKeyframe(all, "opacity", 1.009)?.id).toBe("a");
    expect(findCollidingClipKeyframe(all, "opacity", 1.02)).toBeUndefined();
    expect(findCollidingClipKeyframe(all, "scale", 1)).toBeUndefined();
    expect(findCollidingClipKeyframe(all, "opacity", Number.NaN)).toBeUndefined();
  });
});

describe("hidden off-trim clip keyframes", () => {
  const duration = 1.008;
  const hidden = kf("h", 1.01, 50);

  it("are never matched by a tap at the visible edge", () => {
    expect(findCollidingClipKeyframe([hidden], "opacity", duration, duration)).toBeUndefined();
    // Without the bound the old behaviour (match within 0.005s) still holds.
    expect(findCollidingClipKeyframe([hidden], "opacity", duration)?.id).toBe("h");
    const visible = kf("v", 1.005, 20);
    expect(findCollidingClipKeyframe([hidden, visible], "opacity", duration, duration)?.id).toBe("v");
  });

  it("are never replaced when a visible point is moved onto the edge", () => {
    const all = [kf("v", 0.5, 20), hidden];
    const next = moveClipKeyframe(all, "v", duration, 100, duration, 0, 100);
    expect(next).toStrictEqual([kf("v", duration, 100), hidden]);
  });

  it("keep moved visible times inside [0, duration] even when the 0.01s grid rounds past it", () => {
    const all = [kf("v", 0.5, 20), hidden];
    for (const t of [1.006, 1.008, 1.0099, 5]) {
      const moved = moveClipKeyframe(all, "v", t, 40, duration, 0, 100).find((k) => k.id === "v")!;
      expect(moved.time).toBeLessThanOrEqual(duration);
      expect(moved.time).toBeGreaterThanOrEqual(0);
    }
    expect(moveClipKeyframe(all, "v", -1, 40, duration, 0, 100).find((k) => k.id === "v")!.time).toBe(0);
  });
});

describe("isVolumeKeyframeDragCurrent", () => {
  const keys = [vol(0, 1), vol(3, 0.5)];
  const drag = { clipId: "c1", source: keys, duration: 4 };

  it("holds while the envelope shows what the drag started from", () => {
    expect(isVolumeKeyframeDragCurrent(drag, "c1", keys, 4)).toBe(true);
    expect(isVolumeKeyframeDragCurrent({ ...drag, source: undefined }, "c1", undefined, 4)).toBe(true);
  });

  it("is void after the clip, duration or stored list changes", () => {
    // A draft at t=3s must not commit once the same list sits on a 2s clip.
    expect(isVolumeKeyframeDragCurrent(drag, "c1", keys, 2)).toBe(false);
    expect(isVolumeKeyframeDragCurrent(drag, "c2", keys, 4)).toBe(false);
    expect(isVolumeKeyframeDragCurrent(drag, "c1", [...keys], 4)).toBe(false);
    expect(isVolumeKeyframeDragCurrent(drag, "c1", undefined, 4)).toBe(false);
  });
});

describe("usePlotGesture", () => {
  type Responder = Record<
    "onPanResponderGrant" | "onPanResponderMove" | "onPanResponderRelease" | "onPanResponderTerminate",
    (event?: unknown, state?: unknown) => void
  >;

  function start(grabs: boolean) {
    const handlers = {
      onGrab: vi.fn(() => grabs), onDrag: vi.fn(), onDrop: vi.fn(), onCancel: vi.fn(), onTap: vi.fn(),
    } satisfies PlotGestureHandlers;
    const responder = createPlotGesture(handlers) as unknown as Responder;
    responder.onPanResponderGrant({ nativeEvent: { locationX: 5, locationY: 6 } });
    return { handlers, responder };
  }

  it("commits a grabbed point only on release", () => {
    const { handlers, responder } = start(true);
    responder.onPanResponderMove(null, { dx: 20, dy: 0 });
    responder.onPanResponderRelease();
    expect(handlers.onDrop).toHaveBeenCalledTimes(1);
    expect(handlers.onCancel).not.toHaveBeenCalled();
  });

  it("cancels instead of dropping when the touch is taken away", () => {
    const { handlers, responder } = start(true);
    responder.onPanResponderMove(null, { dx: 20, dy: 0 });
    responder.onPanResponderTerminate();
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    expect(handlers.onDrop).not.toHaveBeenCalled();
    expect(handlers.onTap).not.toHaveBeenCalled();
  });

  function startKeyed(grabs: boolean, sessionKey: string) {
    const handlers: PlotGestureHandlers = {
      onGrab: vi.fn(() => grabs), onDrag: vi.fn(), onDrop: vi.fn(), onCancel: vi.fn(), onTap: vi.fn(), sessionKey,
    };
    const responder = createPlotGesture(handlers) as unknown as Responder;
    responder.onPanResponderGrant({ nativeEvent: { locationX: 140, locationY: 29 } });
    // The hook reads the latest handlers by reference, so mutating the key mimics a re-render.
    return { handlers, responder, rekey: (key: string) => { handlers.sessionKey = key; } };
  }

  it("taps on empty space when the session key is unchanged", () => {
    const { handlers, responder } = startKeyed(false, "A");
    responder.onPanResponderRelease();
    expect(handlers.onTap).toHaveBeenCalledTimes(1);
    expect(handlers.onTap).toHaveBeenCalledWith(140, 29);
  });

  it("drops a pending tap when the edited target changes before release", () => {
    const { handlers, responder, rekey } = startKeyed(false, "A");
    rekey("B");
    responder.onPanResponderRelease();
    expect(handlers.onTap).not.toHaveBeenCalled();
    expect(handlers.onDrop).not.toHaveBeenCalled();
    expect(handlers.onCancel).not.toHaveBeenCalled();
  });

  it("keeps a dropped tap dropped even if the key changes back before release", () => {
    const { handlers, responder, rekey } = startKeyed(false, "A");
    rekey("B");
    responder.onPanResponderMove(null, { dx: 0, dy: 0 });
    rekey("A");
    responder.onPanResponderRelease();
    expect(handlers.onTap).not.toHaveBeenCalled();
  });

  function mountPlotGesture(initial: PlotGestureHandlers) {
    const slots: unknown[] = [];
    const render = (handlers: PlotGestureHandlers) => {
      hookHost.slots = slots;
      hookHost.index = 0;
      try {
        return createPlotGesture(handlers) as unknown as Responder;
      } finally {
        hookHost.slots = null;
      }
    };
    const responder = render(initial);
    return { responder, render };
  }

  it("drops a pending tap when the key re-renders A -> B -> A with no move events", () => {
    const onTap = vi.fn();
    const handlers = (sessionKey: string): PlotGestureHandlers => ({
      onGrab: vi.fn(() => false), onDrag: vi.fn(), onDrop: vi.fn(), onCancel: vi.fn(), onTap, sessionKey,
    });
    const { responder, render } = mountPlotGesture(handlers("A"));
    responder.onPanResponderGrant({ nativeEvent: { locationX: 140, locationY: 29 } });
    expect(render(handlers("B"))).toBe(responder);
    expect(render(handlers("A"))).toBe(responder);
    responder.onPanResponderRelease();
    expect(onTap).toHaveBeenCalledTimes(0);
  });

  it("still taps after re-renders that keep the same session key", () => {
    const onTap = vi.fn();
    const handlers = (): PlotGestureHandlers => ({
      onGrab: vi.fn(() => false), onDrag: vi.fn(), onDrop: vi.fn(), onTap, sessionKey: "A",
    });
    const { responder, render } = mountPlotGesture(handlers());
    responder.onPanResponderGrant({ nativeEvent: { locationX: 140, locationY: 29 } });
    render(handlers());
    responder.onPanResponderRelease();
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it("cancels a grabbed point instead of dropping it when the target changes before release", () => {
    const { handlers, responder, rekey } = startKeyed(true, "A");
    responder.onPanResponderMove(null, { dx: 20, dy: 0 });
    rekey("B");
    responder.onPanResponderRelease();
    expect(handlers.onDrag).toHaveBeenCalledTimes(1);
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    expect(handlers.onDrop).not.toHaveBeenCalled();
    expect(handlers.onTap).not.toHaveBeenCalled();
  });

  it("stops dragging once the target changes mid-drag and cancels exactly once", () => {
    const { handlers, responder, rekey } = startKeyed(true, "A");
    rekey("B");
    responder.onPanResponderMove(null, { dx: 20, dy: 0 });
    responder.onPanResponderMove(null, { dx: 30, dy: 0 });
    responder.onPanResponderRelease();
    expect(handlers.onDrag).not.toHaveBeenCalled();
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    expect(handlers.onDrop).not.toHaveBeenCalled();
    expect(handlers.onTap).not.toHaveBeenCalled();
  });

  it("drags and drops normally when the session key is unchanged", () => {
    const { handlers, responder } = startKeyed(true, "A");
    responder.onPanResponderMove(null, { dx: 20, dy: 0 });
    responder.onPanResponderRelease();
    expect(handlers.onDrag).toHaveBeenCalledWith(20, 0);
    expect(handlers.onDrop).toHaveBeenCalledTimes(1);
    expect(handlers.onCancel).not.toHaveBeenCalled();
  });

  it("does nothing when a press on empty space is taken away", () => {
    const { handlers, responder } = start(false);
    responder.onPanResponderTerminate();
    expect(handlers.onCancel).not.toHaveBeenCalled();
    expect(handlers.onDrop).not.toHaveBeenCalled();
    expect(handlers.onTap).not.toHaveBeenCalled();
  });
});

describe("sampleKeyframeCurve", () => {
  const curve = [kf("b", 3, 100, { easing: "ease-in" }), kf("a", 1, 0)];

  it("matches playback interpolation at every sample", () => {
    const samples = sampleKeyframeCurve(curve, 4, 100);
    expect(samples).toHaveLength(49);
    expect(samples[0]).toStrictEqual({ time: 0, value: 0 });
    expect(samples[48]).toStrictEqual({ time: 4, value: 100 });
    for (const { time, value } of samples) expect(value).toBe(interpolateKeyframes(curve, "opacity", time));
    expect(samples.find((s) => s.time === 2)?.value).toBe(25);
  });

  it("includes keyframe times that fall between steps, in order", () => {
    const samples = sampleKeyframeCurve([kf("a", 0.3, 0), kf("p", 1.1, 100)], 4, 100, 4);
    expect(samples.map((s) => s.time)).toStrictEqual([0, 0.3, 1, 1.1, 2, 3, 4]);
    expect(samples[3].value).toBe(100);
  });

  it("uses the default value without keyframes", () => {
    expect(sampleKeyframeCurve([], 2, 42, 2)).toStrictEqual([
      { time: 0, value: 42 }, { time: 1, value: 42 }, { time: 2, value: 42 },
    ]);
  });

  it("collapses to a single sample for an empty or invalid duration", () => {
    for (const duration of [0, -1, Number.NaN, Infinity]) {
      expect(sampleKeyframeCurve(curve, duration, 100)).toStrictEqual([{ time: 0, value: 0 }]);
    }
    expect(sampleKeyframeCurve(curve, 4, 100, Number.NaN)).toHaveLength(49);
  });
});

describe("sampleKeyframeCurve with non-finite input", () => {
  const good = kf("a", 1, 40);

  it("leaves out keyframes with a non-finite time or value", () => {
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      const list = [kf("v", 0, bad), good, kf("t", bad, 90)];
      expect(sampleKeyframeCurve(list, 4, 100, 4)).toStrictEqual(sampleKeyframeCurve([good], 4, 100, 4));
    }
  });

  it("never emits NaN, even with only broken keyframes and a broken default", () => {
    const samples = sampleKeyframeCurve([kf("v", 0, Number.NaN)], 4, 100, 1);
    expect(samples).toStrictEqual([{ time: 0, value: 100 }, { time: 4, value: 100 }]);
    for (const fallback of [Number.NaN, Infinity]) {
      expect(sampleKeyframeCurve([], 4, fallback, 1).map((s) => s.value)).toStrictEqual([0, 0]);
    }
  });
});

describe("upsertVisibleVolumeKeyframe", () => {
  it("inserts at the visible edge instead of snapping to a hidden past-trim point", () => {
    const keys: VolumeKeyframe[] = [{ time: 1.03, volume: 1, easing: "linear" }];
    expect(upsertVisibleVolumeKeyframe(keys, 1, 2, 1)).toStrictEqual([
      { time: 1, volume: 2, easing: "linear" },
      { time: 1.03, volume: 1, easing: "linear" },
    ]);
    expect(keys).toStrictEqual([{ time: 1.03, volume: 1, easing: "linear" }]);
  });

  it("still updates a nearby visible point, keeping its time and easing", () => {
    const keys: VolumeKeyframe[] = [
      { time: 0.98, volume: 1, easing: "ease-in" },
      { time: 1.03, volume: 1, easing: "linear" },
    ];
    expect(upsertVisibleVolumeKeyframe(keys, 1, 0.5, 1)).toStrictEqual([
      { time: 0.98, volume: 0.5, easing: "ease-in" },
      { time: 1.03, volume: 1, easing: "linear" },
    ]);
  });

  it("clamps time and volume into range", () => {
    expect(upsertVisibleVolumeKeyframe(undefined, 5, 9, 2)).toStrictEqual([{ time: 2, volume: 2, easing: "linear" }]);
    expect(upsertVisibleVolumeKeyframe([], -1, -3, 2)).toStrictEqual([{ time: 0, volume: 0, easing: "linear" }]);
  });

  it("returns the sanitized keys unchanged for a non-positive or non-finite duration", () => {
    const keys: VolumeKeyframe[] = [{ time: 0.5, volume: 1, easing: "linear" }];
    for (const duration of [0, -1, Number.NaN, Infinity]) {
      expect(upsertVisibleVolumeKeyframe(keys, 0.2, 2, duration)).toStrictEqual(keys);
    }
  });

  it("enforces MAX_VOLUME_KEYFRAMES including hidden points", () => {
    const duration = 1;
    // Cap is full of hidden points: one just past the trim (1.03) and the rest far beyond it.
    const keys: VolumeKeyframe[] = [
      { time: 1.03, volume: 1, easing: "linear" },
      ...Array.from({ length: MAX_VOLUME_KEYFRAMES - 1 }, (_, i) => ({
        time: 2 + i * 0.1, volume: 1, easing: "linear" as const,
      })),
    ];
    expect(keys.length).toBe(MAX_VOLUME_KEYFRAMES);
    expect(upsertVisibleVolumeKeyframe(keys, 0.5, 2, duration)).toStrictEqual(
      [...keys].sort((a, b) => a.time - b.time),
    );
    // A hidden point within snap range of the tap is still not mutated, and no insert happens at the cap.
    expect(upsertVisibleVolumeKeyframe(keys, 1, 2, duration)?.find((k) => k.time === 1.03)?.volume).toBe(1);
    expect(upsertVisibleVolumeKeyframe(keys, 1, 2, duration)).toHaveLength(MAX_VOLUME_KEYFRAMES);
  });
});

describe("clipTimelineDuration", () => {
  const base = { trimStart: 0, trimEnd: 1.2, timelineOffset: 10, speed: 1 };

  it("returns the exact span, without the offset cancellation of clipEndTime - offset", () => {
    expect(10 + 1.2 - 10).toBeLessThan(1.2); // the bug this guards against
    expect(clipTimelineDuration(base)).toBe(1.2);
  });

  it("divides the source span by speed", () => {
    expect(clipTimelineDuration({ ...base, trimStart: 1, trimEnd: 5, speed: 2 })).toBe(2);
  });

  it("uses the speed ramp duration when the clip has a ramp", () => {
    const speedRamp = { preset: "custom" as const, points: [{ position: 0, speed: 2 }, { position: 1, speed: 2 }] };
    expect(clipTimelineDuration({ ...base, trimEnd: 4, speedRamp })).toBeCloseTo(
      computeSpeedRampDuration(4, speedRamp), 12,
    );
    expect(clipTimelineDuration({ ...base, trimEnd: 4, speedRamp })).toBeCloseTo(2, 6);
  });

  it("returns 0 for empty, inverted or corrupt timing", () => {
    expect(clipTimelineDuration({ ...base, trimEnd: 0 })).toBe(0);
    expect(clipTimelineDuration({ ...base, trimStart: 3, trimEnd: 1 })).toBe(0);
    expect(clipTimelineDuration({ ...base, trimEnd: Number.NaN })).toBe(0);
    expect(clipTimelineDuration({ ...base, timelineOffset: Number.NaN })).toBe(1.2);
  });
});

describe("isWithinClipDuration", () => {
  it("treats float cancellation of a trimmed span as inside", () => {
    const duration = clipTimelineDuration({ trimStart: 10, trimEnd: 11.2, timelineOffset: 0, speed: 1 });
    expect(duration).toBe(11.2 - 10);
    expect(duration).toBeLessThan(1.2);
    expect(isWithinClipDuration(1.2, duration)).toBe(true);
    const all = [kf("end", 1.2, 40)];
    expect(findCollidingClipKeyframe(all, "opacity", 1.2, duration)?.id).toBe("end");
  });

  it("keeps a real off-trim point hidden", () => {
    expect(isWithinClipDuration(1, 0.9999995)).toBe(false);
  });

  it("treats the playhead at the clip end as inside despite offset cancellation", () => {
    const local = 11.3 - 10;
    expect(local).toBeGreaterThan(1.3);
    expect(isWithinClipDuration(local, 1.3, 10)).toBe(true);
  });

  it("rejects non-finite input, empty durations and negative times", () => {
    expect(isWithinClipDuration(Number.NaN, 1)).toBe(false);
    expect(isWithinClipDuration(0, 0)).toBe(false);
    expect(isWithinClipDuration(0.5, Number.POSITIVE_INFINITY)).toBe(false);
    expect(isWithinClipDuration(-0.001, 1)).toBe(false);
    expect(isWithinClipDuration(0, 1)).toBe(true);
  });
});
