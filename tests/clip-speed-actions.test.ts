import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import {
  adjustClipSpeedOnly, adjustSelectionSpeed, CLIP_SPEED_FINE_STEP, CLIP_SPEED_STEP, resetSelectionSpeed,
  toggleClipsReverse, toggleSelectionReverse,
} from "../lib/clip-speed-actions";
import { compoundSpeedRange } from "../lib/compound-clips";

function clip(id: string, isReversed?: boolean): TimelineClip {
  return {
    id, name: id, sourceUri: `${id}.mp4`, duration: 5, trimStart: 0, trimEnd: 5,
    timelineOffset: 0, speed: 1, volume: 1, isReversed,
  };
}

function track(id: string, clips: TimelineClip[], isLocked = false): TimelineTrack {
  return { id, label: id, type: "video", clips, isLocked, isMuted: false, isSolo: false, volume: 1, color: "#6366F1" };
}

function compoundClip(id: string): TimelineClip {
  return { ...clip(id), compound: { label: id, clips: [{ ...clip("child"), speed: 16 }] } };
}

describe("clip speed reset", () => {
  it("preserves the original selection when a reversed clip is already at normal speed", () => {
    const original = clip("a", true);
    const tracks = [track("first", [original])];

    const result = resetSelectionSpeed(tracks, new Map([["first", new Set(["a"])]]));

    expect(result).toMatchObject({ updatedCount: 0, skippedLockedCount: 0 });
    expect(result.tracks).toBe(tracks);
    expect(result.tracks[0].clips[0]).toBe(original);
    expect(result.tracks[0].clips[0].isReversed).toBe(true);
  });

  it.each([[1, 1], [8, 5]])("resets speed and fits clip-local values with a freeze at %s", (freezeFrameAt, expectedFreeze) => {
    const original: TimelineClip = {
      ...clip("a", true), speed: 2, freezeFrameAt,
      speedRamp: { preset: "custom", points: [{ position: 0, speed: 0.5 }, { position: 1, speed: 0.5 }] },
      speedCurve: { name: "custom", points: [] },
      audioFadeIn: 4, audioFadeOut: 6,
      volumeKeyframes: [{ time: 8, volume: 0.5, easing: "linear" }],
      keyframes: [{ id: "transform", time: 9, property: "x", value: 2, easing: "linear" }],
      masks: [{
        id: "mask", shape: "rectangle", inverted: false, feather: 0, x: 0, y: 0, width: 10, height: 10,
        keyframes: [{ id: "mask-key", time: 10, x: 0, y: 0, width: 10, height: 10, rotation: 0, easing: "linear" }],
      }],
    };
    const snapshot = structuredClone(original);
    const tracks = [track("first", [original])];

    const result = resetSelectionSpeed(tracks, new Map([["first", new Set(["a"])]]));

    expect(result.updatedCount).toBe(1);
    const next = result.tracks[0].clips[0];
    expect(next).toMatchObject({
      speed: 1, speedRamp: undefined, speedCurve: undefined, isReversed: true, freezeFrameAt: expectedFreeze,
      volumeKeyframes: [{ time: 5 }], keyframes: [{ time: 5 }], masks: [{ keyframes: [{ time: 5 }] }],
    });
    expect(next.audioFadeIn).toBeCloseTo(2);
    expect(next.audioFadeOut).toBeCloseTo(3);
    expect(next.volumeKeyframes?.[0]).not.toBe(original.volumeKeyframes?.[0]);
    expect(next.keyframes?.[0]).not.toBe(original.keyframes?.[0]);
    expect(next.masks?.[0].keyframes?.[0]).not.toBe(original.masks?.[0].keyframes?.[0]);
    expect(tracks[0].clips[0]).toBe(original);
    expect(original).toEqual(snapshot);
  });

  it("resets a compound to a speed in its child-derived range and skips locked tracks", () => {
    const original = { ...compoundClip("a"), speed: 0.5 };
    const locked = track("locked", [{ ...clip("b"), speed: 2 }], true);
    const tracks = [track("first", [original]), locked];
    const selection = new Map([["first", new Set(["a"])], ["locked", new Set(["b"])]]);
    const { min, max } = compoundSpeedRange(original);
    expect(max).toBe(1);

    const result = resetSelectionSpeed(tracks, selection);

    expect(result).toMatchObject({ updatedCount: 1, skippedLockedCount: 1 });
    expect(result.tracks[0].clips[0].speed).toBe(Math.min(max, Math.max(min, 1)));
    expect(result.tracks[0].clips[0].compound).toBe(original.compound);
    expect(result.tracks[1]).toBe(locked);
    expect(locked.clips[0].speed).toBe(2);
    expect(resetSelectionSpeed(result.tracks, selection).tracks).toBe(result.tracks);
  });
});

describe("clip speed adjustment", () => {
  it.each([[-CLIP_SPEED_STEP, 0.75], [CLIP_SPEED_STEP, 1.25]])("steps by %s", (delta, expected) => {
    expect(adjustClipSpeedOnly(clip("a"), delta).speed).toBe(expected);
  });

  it.each([NaN, Infinity, 0, -1])("uses normal speed as the base for invalid speed %s", speed => {
    expect(adjustClipSpeedOnly({ ...clip("a"), speed }, CLIP_SPEED_STEP).speed).toBe(1.25);
  });

  it("rounds the adjusted speed to two decimal places", () => {
    expect(adjustClipSpeedOnly({ ...clip("a"), speed: 1.234 }, CLIP_SPEED_STEP).speed).toBe(1.48);
  });

  it.each([[0.3, -0.25, 0.25], [9.9, 0.25, 10]])(
    "clamps from %s and preserves clip and track identity at the limit",
    (speed, delta, limit) => {
      const adjusted = adjustClipSpeedOnly({ ...clip("a"), speed }, delta);
      expect(adjusted.speed).toBe(limit);
      expect(adjustClipSpeedOnly(adjusted, delta)).toBe(adjusted);
      const tracks = [track("first", [adjusted])];
      const result = adjustSelectionSpeed(tracks, new Map([["first", new Set(["a"])]]), delta);
      expect(result).toEqual({ tracks, updatedCount: 0, skippedLockedCount: 0 });
      expect(result.tracks).toBe(tracks);
    },
  );

  it.each([
    [16, CLIP_SPEED_STEP, 10],
    [0.0625, -CLIP_SPEED_STEP, 0.31],
  ])("preserves out-of-range speed %s when nudged outward", (speed, delta, inwardSpeed) => {
    const original = { ...clip("a"), speed };
    const adjusted = adjustClipSpeedOnly(original, delta);

    expect(adjusted).toBe(original);
    expect(adjusted.speed).toBe(speed);
    expect(adjustClipSpeedOnly(original, -delta).speed).toBe(inwardSpeed);
  });

  it("preserves a compound clip above its child-derived range when nudged faster", () => {
    const original = { ...compoundClip("a"), speed: 1.25 };
    const { max } = compoundSpeedRange(original);

    expect(original.speed).toBeGreaterThan(max);
    expect(adjustClipSpeedOnly(original, CLIP_SPEED_STEP)).toBe(original);
    expect(adjustClipSpeedOnly(original, -CLIP_SPEED_STEP).speed).toBe(max);
  });

  it("clamps to both child-derived compound speed bounds", () => {
    const original = {
      ...clip("a"),
      compound: {
        label: "a",
        clips: [{ ...clip("fast-child"), speed: 16 }, { ...clip("slow-child"), speed: 0.125 }],
      },
    };
    expect(adjustClipSpeedOnly({ ...original, speed: 0.6 }, -CLIP_SPEED_STEP).speed).toBe(0.5);
    const faster = adjustClipSpeedOnly({ ...original, speed: 0.9 }, CLIP_SPEED_STEP);
    expect(faster.speed).toBe(1);
    expect(faster.compound).toBe(original.compound);
  });

  it("clears variable speed and fits clip-local values without mutating the original", () => {
    const original: TimelineClip = {
      ...clip("a", true), speed: 1.75, freezeFrameAt: 4, audioFadeOut: 4,
      speedRamp: { preset: "custom", points: [{ position: 0, speed: 0.5 }, { position: 1, speed: 1 }] },
      speedCurve: { name: "custom", points: [] },
      volumeKeyframes: [{ time: 4, volume: 0.5, easing: "linear" }],
      keyframes: [{ id: "transform", time: 4, property: "x", value: 2, easing: "linear" }],
    };
    const snapshot = structuredClone(original);

    expect(adjustClipSpeedOnly(original, CLIP_SPEED_STEP)).toMatchObject({
      speed: 2, speedRamp: undefined, speedCurve: undefined, isReversed: true,
      freezeFrameAt: 2.5, audioFadeOut: 2.5,
      volumeKeyframes: [{ time: 2.5 }], keyframes: [{ time: 2.5 }],
    });
    expect(adjustClipSpeedOnly({ ...original, speed: 10 }, CLIP_SPEED_STEP)).toMatchObject({
      speed: 10, speedRamp: undefined, speedCurve: undefined,
    });
    expect(original).toEqual(snapshot);
  });

  it("adjusts selected clips, reports the last changed speed and counts locked clips", () => {
    const unselected = clip("unselected");
    const locked = track("locked", [clip("a"), clip("b"), clip("c")], true);
    const tracks = [track("first", [clip("a"), unselected]), track("second", [{ ...clip("b"), speed: 2 }]), locked];
    const selection = new Map([["first", new Set(["a"])], ["second", new Set(["b"])], ["locked", new Set(["a", "b"])]]);

    const result = adjustSelectionSpeed(tracks, selection, CLIP_SPEED_STEP);
    expect(result).toMatchObject({ updatedCount: 2, skippedLockedCount: 2, lastSpeed: 2.25 });
    expect(result.tracks[0].clips[0].speed).toBe(1.25);
    expect(result.tracks[0].clips[1]).toBe(unselected);
    expect(result.tracks[1].clips[0].speed).toBe(2.25);
    expect(result.tracks[2]).toBe(locked);

    const lockedOnly = adjustSelectionSpeed(tracks, new Map([["locked", new Set(["a"])]]), CLIP_SPEED_STEP);
    expect(lockedOnly).toEqual({ tracks, updatedCount: 0, skippedLockedCount: 1 });
    expect(lockedOnly.tracks).toBe(tracks);
  });

  it.each([0, NaN, Infinity, -Infinity])("preserves clips and tracks for delta %s", delta => {
    const original = clip("a");
    const tracks = [track("first", [original]), track("locked", [clip("b")], true)];
    const selection = new Map([["first", new Set(["a"])], ["locked", new Set(["b"])]]);
    expect(adjustClipSpeedOnly(original, delta)).toBe(original);
    const result = adjustSelectionSpeed(tracks, selection, delta);
    expect(result).toEqual({ tracks, updatedCount: 0, skippedLockedCount: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("fine clip speed adjustment", () => {
  const selection = new Map([["first", new Set(["a"])]]);

  it("adjusts speed by 0.1x in either direction and rounds successive steps", () => {
    const tracks = [track("first", [clip("a")])];
    const faster = adjustSelectionSpeed(tracks, selection, CLIP_SPEED_FINE_STEP);
    expect(faster.tracks[0].clips[0].speed).toBe(1.1);
    expect(adjustSelectionSpeed(faster.tracks, selection, CLIP_SPEED_FINE_STEP).tracks[0].clips[0].speed).toBe(1.2);
    expect(adjustSelectionSpeed(tracks, selection, -CLIP_SPEED_FINE_STEP).tracks[0].clips[0].speed).toBe(0.9);

    const slowTracks = [track("first", [{ ...clip("a"), speed: 0.7 }])];
    expect(adjustSelectionSpeed(slowTracks, selection, CLIP_SPEED_FINE_STEP).tracks[0].clips[0].speed).toBe(0.8);
  });

  it.each([[0.3, -CLIP_SPEED_FINE_STEP, 0.25], [9.95, CLIP_SPEED_FINE_STEP, 10]])(
    "clamps a fine step from %s and preserves identity at the limit",
    (speed, delta, limit) => {
      const tracks = [track("first", [{ ...clip("a"), speed }])];
      const adjusted = adjustSelectionSpeed(tracks, selection, delta);
      expect(adjusted.tracks[0].clips[0].speed).toBe(limit);
      const atLimit = adjustSelectionSpeed(adjusted.tracks, selection, delta);
      expect(atLimit.updatedCount).toBe(0);
      expect(atLimit.tracks).toBe(adjusted.tracks);
    },
  );

  it.each([-CLIP_SPEED_FINE_STEP, CLIP_SPEED_FINE_STEP])("skips locked selected clips for a step of %s", delta => {
    const tracks = [track("first", [clip("a")], true)];
    const result = adjustSelectionSpeed(tracks, selection, delta);
    expect(result).toEqual({ tracks, updatedCount: 0, skippedLockedCount: 1 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("clip reverse toggle", () => {
  it("toggles a single clip on and then off", () => {
    const original = Object.freeze({ ...clip("a"), speed: 2 });
    const untouched = clip("b");
    const tracks = [track("first", [original, untouched])];
    const ids = new Set(["a"]);

    const enabled = toggleClipsReverse(tracks, ids);
    expect(enabled).toMatchObject({ updatedCount: 1, skippedLockedCount: 0, nextReversed: true });
    expect(enabled.tracks[0].clips[0]).toEqual({ ...original, isReversed: true });
    expect(enabled.tracks[0].clips[1]).toBe(untouched);

    const disabled = toggleClipsReverse(enabled.tracks, ids);
    expect(disabled).toMatchObject({ updatedCount: 1, skippedLockedCount: 0, nextReversed: false });
    expect(disabled.tracks[0].clips[0]).toEqual({ ...original, isReversed: false });
  });

  it("toggles a mixed selection across tracks on together, then off together", () => {
    const reversed = clip("a", true);
    const tracks = [track("first", [reversed]), track("second", [clip("b", false)])];
    const selection = new Map([["first", new Set(["a"])], ["second", new Set(["b"])]]);

    const enabled = toggleSelectionReverse(tracks, selection);
    expect(enabled).toMatchObject({ updatedCount: 1, skippedLockedCount: 0, nextReversed: true });
    expect(enabled.tracks.map(row => row.clips[0].isReversed)).toEqual([true, true]);
    expect(enabled.tracks[0]).toBe(tracks[0]);
    expect(enabled.tracks[0].clips[0]).toBe(reversed);

    const disabled = toggleSelectionReverse(enabled.tracks, selection);
    expect(disabled).toMatchObject({ updatedCount: 2, skippedLockedCount: 0, nextReversed: false });
    expect(disabled.tracks.map(row => row.clips[0].isReversed)).toEqual([false, false]);
  });

  it("scopes a duplicate clip ID to its selected track", () => {
    const tracks = [track("first", [clip("shared", true)]), track("second", [clip("shared", false)])];
    const selection = new Map([["first", new Set(["shared"])]]);

    const result = toggleSelectionReverse(tracks, selection);
    expect(result).toMatchObject({ updatedCount: 1, skippedLockedCount: 0, nextReversed: false });
    expect(result.tracks[0].clips[0].isReversed).toBe(false);
    expect(result.tracks[1]).toBe(tracks[1]);
  });

  it("counts selected clips on locked tracks and excludes them from the toggle decision", () => {
    const locked = track("locked", [clip("b"), clip("c"), clip("untargeted")], true);
    const tracks = [track("editable", [clip("a", true)]), locked];
    const selection = new Map([["editable", new Set(["a"])], ["locked", new Set(["b", "c"])]]);

    const result = toggleSelectionReverse(tracks, selection);
    expect(result).toMatchObject({ updatedCount: 1, skippedLockedCount: 2, nextReversed: false });
    expect(result.tracks[0].clips[0].isReversed).toBe(false);
    expect(result.tracks[1]).toBe(locked);

    const lockedOnly = toggleSelectionReverse(tracks, new Map([["locked", new Set(["b", "c"])]]));
    expect(lockedOnly).toMatchObject({ updatedCount: 0, skippedLockedCount: 2 });
    expect(lockedOnly.tracks).toBe(tracks);
  });

  it("returns the original tracks for an empty selection", () => {
    const tracks = [track("first", [clip("a")])];
    for (const result of [toggleClipsReverse(tracks, new Set()), toggleSelectionReverse(tracks, new Map())]) {
      expect(result).toMatchObject({ updatedCount: 0, skippedLockedCount: 0 });
      expect(result.tracks).toBe(tracks);
    }
  });

  it("returns the original tracks for a compound-only selection through either entry point", () => {
    const tracks = [track("first", [compoundClip("a")])];
    const ids = new Set(["a"]);
    const selection = new Map([["first", ids]]);

    for (const result of [toggleClipsReverse(tracks, ids), toggleSelectionReverse(tracks, selection)]) {
      expect(result).toMatchObject({ updatedCount: 0, skippedCompoundCount: 1, skippedLockedCount: 0, nextReversed: false });
      expect(result.tracks).toBe(tracks);
    }
  });

  it("toggles only the normal clip and ignores compounds when deciding the direction", () => {
    const compound = compoundClip("b");
    const tracks = [track("first", [clip("a", true), compound])];
    const selection = new Map([["first", new Set(["a", "b"])]]);

    const result = toggleSelectionReverse(tracks, selection);

    expect(result).toMatchObject({ updatedCount: 1, skippedCompoundCount: 1, nextReversed: false });
    expect(result.tracks[0].clips[0].isReversed).toBe(false);
    expect(result.tracks[0].clips[1]).toBe(compound);
  });

  it("reports locked targets alongside compound targets when neither can be reversed", () => {
    const tracks = [track("first", [compoundClip("a")]), track("locked", [clip("b")], true)];
    const selection = new Map([["first", new Set(["a"])], ["locked", new Set(["b"])]]);

    const result = toggleSelectionReverse(tracks, selection);

    expect(result).toMatchObject({ updatedCount: 0, skippedCompoundCount: 1, skippedLockedCount: 1 });
    expect(result.tracks).toBe(tracks);
  });
});
