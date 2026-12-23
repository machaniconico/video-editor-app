import { describe, expect, it } from "vitest";
import { evaluateVolumeAt, MAX_VOLUME_KEYFRAMES, type VolumeKeyframe } from "../lib/audio-volume-keyframes";
import { clipTimelineDuration } from "../lib/direct-keyframe-edit";
import type { ClipMask, MaskKeyframe, TimelineClip, TimelineTrack } from "../lib/editor-context";
import { interpolateKeyframes, type Keyframe } from "../lib/keyframes";
import { maskGeometryAt } from "../lib/mask-overlay";
import { canJoinThroughEdit, joinThroughEdit, joinTwoThroughEditClips } from "../lib/through-edit";
import { splitTimelineClip } from "../lib/timeline-seek";

const original: TimelineClip = {
  id: "original", sourceUri: "file:///source.mp4", name: "Source", duration: 20,
  timelineOffset: 4, trimStart: 2, trimEnd: 14, speed: 2, volume: 0.75,
};

const mask: ClipMask = {
  id: "mask", shape: "rectangle", x: 10, y: 50, width: 40, height: 40, feather: 0, inverted: false,
};

function volumeKey(time: number, volume: number): VolumeKeyframe {
  return { time, volume, easing: "linear" };
}

function xKey(time: number, value: number): Keyframe {
  return { id: `x-${time}-${value}`, time, property: "x", value, easing: "linear" };
}

function maskKey(time: number, x: number): MaskKeyframe {
  return { id: `mask-${time}-${x}`, time, x, y: mask.y, width: mask.width, height: mask.height, rotation: 0, easing: "linear" };
}

function track(clips: TimelineClip[], id = "video", isLocked = false): TimelineTrack {
  return { id, clips, type: "video", label: id, color: "#fff", volume: 1, isMuted: false, isSolo: false, isLocked };
}

function selectionFor(...tracks: TimelineTrack[]) {
  return new Map(tracks.map(row => [row.id, new Set(row.clips.map(clip => clip.id))]));
}

describe("join through-edit", () => {
  it.each([false, true])("round-trips a split at 2x speed (reversed: %s)", isReversed => {
    const clip: TimelineClip = {
      ...original, isReversed, transition: { type: "dissolve", duration: 0.3 },
      audioFadeIn: 0.3, audioFadeOut: 0.4,
    };
    const [left, right] = splitTimelineClip(clip, 6)!;
    const row = track([left, right]);
    const result = joinThroughEdit([row], { playheadTime: 6, selectedTrackId: row.id, selectedClipId: right.id });
    const [merged] = result.tracks[0].clips;

    expect(result).toMatchObject({ joined: true, joinedCount: 1, trackId: row.id, mergedClipId: left.id });
    expect(result.tracks[0].clips).toHaveLength(1);
    expect(merged).toMatchObject({ ...clip, id: left.id });
    expect(clipTimelineDuration(merged)).toBe(clipTimelineDuration(clip));
    expect(left.audioFadeOut).toBeUndefined();
    expect(right.audioFadeIn).toBeUndefined();
  });

  it("heals two cuts across a three-segment selection in chronological order", () => {
    const [a, tail] = splitTimelineClip(original, 6)!;
    const [b, c] = splitTimelineClip(tail, 8)!;
    const row = track([c, a, b]);
    const result = joinThroughEdit([row], {
      playheadTime: 100, selectedTrackId: row.id, selectedClipId: c.id, selection: selectionFor(row),
    });
    expect(result).toMatchObject({ joined: true, joinedCount: 2, mergedClipId: a.id, trackId: row.id });
    expect(result.tracks[0].clips).toHaveLength(1);
    expect(result.tracks[0].clips[0]).toMatchObject({ ...original, id: a.id });
    expect(row.clips).toEqual([c, a, b]);
  });

  it("joins the preferred track within 50ms without a selected clip, even when its clips are unsorted", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    const first = track([left, right], "first");
    const preferred = track([right, left], "preferred");
    const rows = [first, preferred];

    expect(joinThroughEdit(rows, { playheadTime: 6.051, selectedTrackId: preferred.id }).tracks).toBe(rows);
    const result = joinThroughEdit(rows, { playheadTime: 6.05, selectedTrackId: preferred.id });
    expect(result).toMatchObject({ joined: true, trackId: preferred.id, mergedClipId: left.id });
    expect(result.tracks[0]).toBe(first);
    expect(result.tracks[1].clips[0]).toMatchObject({ ...original, id: left.id });
  });

  it("prefers a selected clip's nearby cut and otherwise tries its next cut first", () => {
    const [a, tail] = splitTimelineClip(original, 6)!;
    const [b, c] = splitTimelineClip(tail, 8)!;
    const row = track([c, b, a]);
    const options = { selectedTrackId: row.id, selectedClipId: b.id };
    expect(joinThroughEdit([row], { ...options, playheadTime: 6.04 }).mergedClipId).toBe(a.id);
    expect(joinThroughEdit([row], { ...options, playheadTime: 8 }).mergedClipId).toBe(b.id);
    expect(joinThroughEdit([row], { ...options, playheadTime: 1 }).mergedClipId).toBe(b.id);
    const different = track([{ ...c, sourceUri: "file:///other.mp4" }, b, a]);
    expect(joinThroughEdit([different], { ...options, playheadTime: 8 }).mergedClipId).toBe(a.id);
  });

  it("requires both neighbors to be selected and keeps clip IDs scoped to each track", () => {
    const [a, tail] = splitTimelineClip(original, 6)!;
    const [b, c] = splitTimelineClip(tail, 8)!;
    const first = track([a, b, c], "first");
    const second = track([a, b, c], "second");
    const rows = [first, second];
    const selection = new Map([[first.id, new Set([a.id, c.id])], [second.id, new Set([b.id])]]);
    const result = joinThroughEdit(rows, { playheadTime: 6, selectedTrackId: first.id, selectedClipId: b.id, selection });
    expect(result.reason).toBe("not-found");
    expect(result.tracks).toBe(rows);
  });

  it("reports locked cuts in each mode and can still join an unlocked track", () => {
    const clips = splitTimelineClip(original, 6)!;
    const locked = track(clips, "locked", true);
    const unlocked = track(clips, "unlocked");
    const rows = [locked];
    for (const options of [{}, { selection: selectionFor(locked) },
      { selectedTrackId: locked.id, selectedClipId: clips[0].id }]) {
      const result = joinThroughEdit(rows, { playheadTime: 6, ...options });
      expect(result).toMatchObject({ joined: false, joinedCount: 0, reason: "locked" });
      expect(result.tracks).toBe(rows);
    }

    for (const selection of [null, selectionFor(locked, unlocked)]) {
      const result = joinThroughEdit([locked, unlocked], { playheadTime: 6, selectedTrackId: locked.id, selection });
      expect(result).toMatchObject({ joined: true, joinedCount: 1, trackId: unlocked.id });
      expect(result.tracks[0]).toBe(locked);
    }
  });

  it.each([
    ["different media", { sourceUri: "file:///different.mp4" }],
    ["missing media", { sourceUri: "" }],
    ["a timeline gap over 5ms", { timelineOffset: 6.006 }],
    ["a timeline overlap over 5ms", { timelineOffset: 5.994 }],
    ["removed middle footage", { trimStart: 6.02 }],
    ["different speed", { speed: 2.01 }],
    ["different volume", { volume: 0.5 }],
    ["different reverse state", { isReversed: true }],
    ["different enabled state", { isDisabled: true }],
    ["horizontal flip", { isFlippedH: true }],
    ["vertical flip", { isFlippedV: true }],
    ["crop", { crop: { top: 5, right: 0, bottom: 0, left: 0 } }],
    ["chroma key", { chromaKey: { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 } }],
    ["blend mode", { blendMode: "multiply" }],
    ["blur", { blur: { mode: "gaussian", intensity: 10, target: "clip" } }],
    ["stabilization", { isStabilized: true }],
    ["audio EQ", { audioEq: { lowDb: 0, midDb: 1, highDb: 0 } }],
    ["auto-ducking", { autoDuck: true }],
    ["a mask on only one half", { masks: [mask] }],
    ["an incoming audio fade at the cut", { audioFadeIn: 0.3 }],
    ["a compound clip", { compound: { label: "Compound", clips: [original] } }],
    ["a freeze frame at the start", { freezeFrameAt: 0 }],
    ["a speed curve", { speedCurve: { name: "custom", points: [{ position: 0, speed: 1 }] } }],
    ["a speed ramp", { speedRamp: { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] } }],
    ["a transition on the cut", { transition: { type: "fade", duration: 0.2 } }],
  ] satisfies [string, Partial<TimelineClip>][])("rejects %s", (_reason, change) => {
    const [left, right] = splitTimelineClip(original, 6)!;
    const modified = { ...right, ...change };
    expect(canJoinThroughEdit(left, modified)).toBe(false);
    expect(joinTwoThroughEditClips(left, modified)).toBeNull();
  });

  it("accepts 5ms rounding differences and an explicit none transition", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    expect(canJoinThroughEdit(left, {
      ...right, timelineOffset: right.timelineOffset + 0.005, trimStart: right.trimStart + 0.005,
      transition: { type: "none", duration: 0 },
    })).toBe(true);
  });

  it("rejects an outgoing audio fade at the cut", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    expect(canJoinThroughEdit({ ...left, audioFadeOut: 0.3 }, right)).toBe(false);
  });

  it("compares values and order in nested static clip and mask settings", () => {
    const polygon: ClipMask = { ...mask, id: "polygon", shape: "custom", points: [{ x: 0, y: 0 }, { x: 10, y: 20 }, { x: 20, y: 0 }] };
    const clip: TimelineClip = { ...original, masks: [mask, polygon], audioEq: { lowDb: 0, midDb: 1, highDb: 0 } };
    const [left, right] = splitTimelineClip(clip, 6)!;
    expect(canJoinThroughEdit(left, {
      ...right, isFlippedH: false, isDisabled: undefined, isReversed: false, autoDuck: false,
      audioEq: { highDb: 0, lowDb: 0, midDb: 1 },
    })).toBe(true);

    expect(canJoinThroughEdit(left, { ...right, audioEq: { lowDb: 0, midDb: 2, highDb: 0 } })).toBe(false);
    for (const masks of [[mask], [polygon, mask], [{ ...mask, feather: 1 }, polygon],
      [mask, { ...polygon, points: [...polygon.points!].reverse() }]]) {
      expect(canJoinThroughEdit(left, { ...right, masks })).toBe(false);
    }
  });

  it("rejects discontinuous volume and transform channels when only one half is keyed", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    expect(canJoinThroughEdit(left, { ...right, volumeKeyframes: [volumeKey(0, 0.2)] })).toBe(false);
    expect(canJoinThroughEdit(left, { ...right, keyframes: [xKey(0, 20)] })).toBe(false);
  });

  it.each([0, 1])("keeps the unkeyed left half flat when the right-hand keys start at %s", firstTime => {
    const [left, right] = splitTimelineClip(original, 6)!;
    const merged = joinTwoThroughEditClips({ ...left, masks: [mask] }, {
      ...right,
      volumeKeyframes: [volumeKey(firstTime, 1), volumeKey(2, 0.2)],
      keyframes: [
        xKey(firstTime, 0), xKey(2, 20),
        { ...xKey(firstTime, 100), id: "scale-start", property: "scale" },
        { ...xKey(2, 150), id: "scale-end", property: "scale" },
        { ...xKey(firstTime, 100), id: "opacity-start", property: "opacity" },
        { ...xKey(2, 50), id: "opacity-end", property: "opacity" },
      ],
      masks: [{ ...mask, keyframes: [maskKey(firstTime, mask.x), maskKey(2, 50)] }],
    })!;

    expect(evaluateVolumeAt(merged.volumeKeyframes, 1)).toBe(1);
    expect(evaluateVolumeAt(merged.volumeKeyframes, 4)).toBe(0.2);
    for (const [property, start, end] of [["x", 0, 20], ["scale", 100, 150], ["opacity", 100, 50]] as const) {
      expect(interpolateKeyframes(merged.keyframes!, property, 1)).toBe(start);
      expect(interpolateKeyframes(merged.keyframes!, property, 4)).toBe(end);
    }
    expect(maskGeometryAt(merged.masks![0], 1)?.x).toBe(mask.x);
    expect(maskGeometryAt(merged.masks![0], 4)?.x).toBe(50);
    expect(merged.volumeKeyframes).toContainEqual(volumeKey(2, 1));
  });

  it("keeps the unkeyed right half flat when left-hand keys reach their defaults early", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    const merged = joinTwoThroughEditClips({
      ...left,
      volumeKeyframes: [volumeKey(0, 0.2), volumeKey(1, 1)],
      keyframes: [xKey(0, 20), xKey(1, 0)],
      masks: [{ ...mask, keyframes: [maskKey(0, 50), maskKey(1, mask.x)] }],
    }, { ...right, masks: [mask] })!;

    expect(evaluateVolumeAt(merged.volumeKeyframes, 3)).toBe(1);
    expect(interpolateKeyframes(merged.keyframes!, "x", 3)).toBe(0);
    expect(maskGeometryAt(merged.masks![0], 3)?.x).toBe(mask.x);
    expect(merged.volumeKeyframes?.at(-1)).toEqual(volumeKey(2, 1));
    expect(merged.keyframes?.at(-1)).toMatchObject({ time: 2, value: 0 });
    expect(merged.masks?.[0].keyframes?.at(-1)).toMatchObject({ time: 2, x: mask.x });
  });

  it("rejects discontinuities at the boundary in keyed volume, transform and mask channels", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    expect(joinTwoThroughEditClips(
      { ...left, keyframes: [xKey(2, 100)] },
      { ...right, keyframes: [xKey(0, 0), xKey(2, 0)] },
    )).toBeNull();
    expect(canJoinThroughEdit(
      { ...left, volumeKeyframes: [volumeKey(2, 0.5)] },
      { ...right, volumeKeyframes: [volumeKey(0, 0.2)] },
    )).toBe(false);
    const keyedMask = { ...mask, keyframes: [maskKey(0, 50)] };
    for (const leftMask of [mask, { ...mask, keyframes: [maskKey(2, 20)] }]) {
      expect(canJoinThroughEdit({ ...left, masks: [leftMask] }, { ...right, masks: [keyedMask] })).toBe(false);
    }
  });

  it("deduplicates the shared knot and preserves nearby keys that change the transform", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    const merged = joinTwoThroughEditClips(
      { ...left, keyframes: [xKey(1.99995, 0), xKey(2, 10)] },
      { ...right, keyframes: [xKey(0, 10), xKey(0.00004, 0), xKey(2, 20)] },
    );
    expect(merged?.keyframes?.map(key => key.time)).toEqual([1.99995, 2, 2.00004, 4]);
    expect(interpolateKeyframes(merged!.keyframes!, "x", 2.00004)).toBe(0);
  });

  it("keeps keys beyond the left trim from playing on an unkeyed right half", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    const merged = joinTwoThroughEditClips({
      ...left,
      volumeKeyframes: [volumeKey(0, 0.5), volumeKey(4, 1.5)],
      keyframes: [xKey(0, -20), xKey(4, 20)],
      masks: [{ ...mask, keyframes: [maskKey(0, 0), maskKey(4, 20)] }],
    }, { ...right, masks: [mask] })!;

    expect(evaluateVolumeAt(merged.volumeKeyframes, 1)).toBe(0.75);
    expect(evaluateVolumeAt(merged.volumeKeyframes, 3)).toBe(1);
    expect(interpolateKeyframes(merged.keyframes!, "x", 1)).toBe(-10);
    expect(interpolateKeyframes(merged.keyframes!, "x", 3)).toBe(0);
    expect(maskGeometryAt(merged.masks![0], 1)?.x).toBe(5);
    expect(maskGeometryAt(merged.masks![0], 3)?.x).toBe(mask.x);
  });

  it("checks the volume keyframe limit after accounting for boundary deduplication and anchors", () => {
    const [left, right] = splitTimelineClip(original, 6)!;
    const full = Array.from({ length: MAX_VOLUME_KEYFRAMES }, (_, index) => volumeKey(2 * index / (MAX_VOLUME_KEYFRAMES - 1), 1));
    expect(canJoinThroughEdit({ ...left, volumeKeyframes: full }, right)).toBe(true);
    expect(canJoinThroughEdit({ ...left, volumeKeyframes: full.slice(0, -1) }, right)).toBe(true);
    expect(canJoinThroughEdit(left, { ...right, volumeKeyframes: full.map(key => ({ ...key, time: key.time + 0.5 })) })).toBe(false);

    const keyedLeft = { ...left, volumeKeyframes: full };
    expect(joinTwoThroughEditClips(keyedLeft, { ...right, volumeKeyframes: [volumeKey(0, 1)] })?.volumeKeyframes)
      .toHaveLength(MAX_VOLUME_KEYFRAMES);
    expect(canJoinThroughEdit(keyedLeft, { ...right, volumeKeyframes: [volumeKey(0, 1), volumeKey(1, 0.5)] })).toBe(false);
  });

  it("merges clip-local transform, volume and mask keys while keeping separate channels at the cut", () => {
    const clip: TimelineClip = {
      ...original,
      isReversed: true,
      keyframes: [
        { id: "x1", time: 1, property: "x", value: 0, easing: "linear" },
        { id: "x2", time: 5, property: "x", value: 40, easing: "linear" },
        { id: "y1", time: 1, property: "y", value: 10, easing: "linear" },
        { id: "y2", time: 5, property: "y", value: 50, easing: "linear" },
      ],
      volumeKeyframes: [{ time: 1, volume: 0.25, easing: "linear" }, { time: 5, volume: 1.25, easing: "linear" }],
      masks: [{
        id: "mask", shape: "rectangle", x: 10, y: 50, width: 40, height: 40, feather: 0, inverted: false,
        keyframes: [
          { id: "m1", time: 1, x: 10, y: 50, width: 40, height: 40, rotation: 0, easing: "linear" },
          { id: "m2", time: 5, x: 50, y: 50, width: 40, height: 40, rotation: 0, easing: "linear" },
        ],
      }],
    };
    const [left, right] = splitTimelineClip(clip, 7)!;
    const shifted = {
      ...right,
      keyframes: right.keyframes?.map(key => key.time === 0 ? { ...key, time: 0.00005 } : key),
      volumeKeyframes: right.volumeKeyframes?.map(key => key.time === 0 ? { ...key, time: 0.00005 } : key),
    };
    const merged = joinTwoThroughEditClips(left, shifted);

    for (const [property, values] of [["x", [0, 20, 40]], ["y", [10, 30, 50]]] as const) {
      const keys = merged?.keyframes?.filter(key => key.property === property);
      expect(keys?.map(key => key.time)).toEqual([1, 3, 5]);
      expect(keys?.map(key => key.value)).toEqual(values);
    }
    expect(merged?.volumeKeyframes?.map(({ time, volume }) => [time, volume])).toEqual([[1, 0.25], [3, 0.75], [5, 1.25]]);
    expect(merged?.masks?.[0].keyframes?.map(({ time, x }) => [time, x])).toEqual([[1, 10], [3, 30], [5, 50]]);
    expect(left.keyframes?.map(key => key.time)).toEqual([1, 1, 3, 3]);
    expect(shifted.keyframes?.map(key => key.time)).toEqual([0.00005, 0.00005, 2, 2]);
  });
});
