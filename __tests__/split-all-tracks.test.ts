import { describe, expect, it, vi } from "vitest";
import type { TimelineClip, TimelineTrack, TrackType } from "../lib/editor-context";
import { canSplitAllAtTime, MIN_SPLIT_SEGMENT, splitAllTracksAtPlayhead } from "../lib/split-all-tracks";
import { clipEndTime, splitClipAtPlayhead, timelineToSourceTime } from "../lib/timeline-seek";

function clip(id: string, start = 2, end = 8, speed = 1): TimelineClip {
  return {
    id, name: id, sourceUri: "file:///clip.mp4", duration: 30, volume: 1,
    timelineOffset: start, trimStart: 2, trimEnd: 2 + (end - start) * speed, speed,
  };
}

function track(id: string, clips: TimelineClip[], type: TrackType = "video"): TimelineTrack {
  return { id, clips, type, label: id, volume: 1, isMuted: false, isSolo: false, color: "#fff" };
}

describe("split all tracks at playhead", () => {
  it("splits every intersecting video, audio and BGM clip and keeps unaffected references", () => {
    const earlier = clip("earlier", 0, 1);
    const tracks = [
      track("v", [earlier, clip("video"), clip("overlap", 4, 9)]),
      track("a", [clip("audio", 0, 9)], "audio"),
      track("b", [clip("music", 1, 10)], "bgm"),
      track("empty", []),
    ];
    const newClipId = vi.fn((base: string, index: number) => `${base}-cut-${index}`);
    expect(canSplitAllAtTime(tracks, 5)).toBe(true);
    const result = splitAllTracksAtPlayhead(tracks, 5, newClipId);
    expect(result).toMatchObject({ splitCount: 4, skippedLockedTracks: 0, skippedCompoundCount: 0 });
    expect(result.tracks.map(row => row.clips.map(part => part.id))).toEqual([
      ["earlier", "video", "video-cut-0", "overlap", "overlap-cut-1"],
      ["audio", "audio-cut-2"], ["music", "music-cut-3"], [],
    ]);
    expect(newClipId.mock.calls).toEqual([["video", 0], ["overlap", 1], ["audio", 2], ["music", 3]]);
    expect(result.tracks[0].clips[0]).toBe(earlier);
    expect(result.tracks[3]).toBe(tracks[3]);
    expect(tracks.map(row => row.clips.length)).toEqual([3, 1, 1, 0]);
  });

  it.each([
    { speed: 2, reversed: false, left: [2, 8], right: [8, 14] },
    { speed: 0.5, reversed: false, left: [2, 3.5], right: [3.5, 5] },
    { speed: 2, reversed: true, left: [8, 14], right: [2, 8] },
  ])("preserves source playback at $speed x, reversed=$reversed", ({ speed, reversed, left, right }) => {
    const source = { ...clip("motion", 2, 8, speed), isReversed: reversed };
    const { tracks: [row] } = splitAllTracksAtPlayhead([track("v", [source])], 5);
    expect(row.clips).toMatchObject([
      { timelineOffset: 2, speed, isReversed: reversed, trimStart: left[0], trimEnd: left[1] },
      { timelineOffset: 5, speed, isReversed: reversed, trimStart: right[0], trimEnd: right[1] },
    ]);
    expect(row.clips.map(clipEndTime)).toEqual([5, 8]);
    for (const time of [2, 3.5, 5, 6.5, 8]) {
      expect(timelineToSourceTime(row.clips, time).sourceTime)
        .toBe(timelineToSourceTime([source], time).sourceTime);
    }
  });

  it("reslices clip and mask keyframes and keeps the incoming transition on the left", () => {
    const source = clip("motion");
    const bounds = { x: 0, y: 0, width: 20, height: 20, rotation: 0 };
    source.keyframes = [0, 6].map(time => ({
      id: String(time), property: "x", time, value: time * 10, easing: "linear",
    }));
    source.masks = [{
      ...bounds, id: "mask", shape: "rectangle", inverted: false, feather: 0,
      keyframes: [0, 6].map(time => ({ ...bounds, id: String(time), time, x: time * 10, easing: "linear" })),
    }];
    source.transition = { type: "wipe-left", duration: 0.5 };
    const tracks = [track("v", [source])];
    const [left, right] = splitAllTracksAtPlayhead(tracks, 5, () => "custom").tracks[0].clips;
    expect(left.keyframes).toMatchObject([{ time: 0, value: 0 }, { time: 3, value: 30 }]);
    expect(right.keyframes).toMatchObject([
      { id: "custom-keyframe-0", time: 0, value: 30 }, { time: 3, value: 60 },
    ]);
    expect(left.masks?.[0].keyframes).toMatchObject([{ time: 0, x: 0 }, { time: 3, x: 30 }]);
    expect(right.masks?.[0].keyframes).toMatchObject([
      { id: "custom-mask-0-keyframe-0", time: 0, x: 30 }, { time: 3, x: 60 },
    ]);
    const single = splitClipAtPlayhead(tracks, "v", source.id, 5)[0].clips;
    expect(left.transition).toEqual(source.transition);
    expect(right.transition).toBeUndefined();
    expect([left.transition, right.transition]).toEqual(single.map(part => part.transition));
  });

  it("skips each intersecting locked track once and preserves compounds", () => {
    const compound = { ...clip("group"), compound: { label: "Group", clips: [clip("child")] } };
    const locked = { ...track("locked", [clip("one"), clip("two"), compound]), isLocked: true };
    const otherLocked = { ...track("distant", [clip("earlier", 0, 1)]), isLocked: true };
    const grouped = track("grouped", [compound]);
    const tracks = [locked, otherLocked, grouped];
    expect(canSplitAllAtTime(tracks, 5)).toBe(false);
    const result = splitAllTracksAtPlayhead(tracks, 5);
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ splitCount: 0, skippedLockedTracks: 1, skippedCompoundCount: 1 });

    const mixed = [...tracks, track("mixed", [compound, clip("eligible")])];
    const edited = splitAllTracksAtPlayhead(mixed, 5);
    expect(canSplitAllAtTime(mixed, 5)).toBe(true);
    expect(edited).toMatchObject({ splitCount: 1, skippedLockedTracks: 1, skippedCompoundCount: 2 });
    expect(edited.tracks[0]).toBe(locked);
    expect(edited.tracks[1]).toBe(otherLocked);
    expect(edited.tracks[2]).toBe(grouped);
    expect(edited.tracks[3].clips[0]).toBe(compound);
  });

  it("generates unique right IDs across all tracks, including locked clips and colliding custom IDs", () => {
    const locked = { ...track("locked", [clip("base_R"), clip("base_R_1")]), isLocked: true };
    const tracks = [track("video", [clip("base")]), track("audio", [clip("sound")], "audio"), locked];
    expect(splitAllTracksAtPlayhead(tracks, 5).tracks[0].clips[1].id).toBe("base_R_2");
    const result = splitAllTracksAtPlayhead(tracks, 5, () => "base_R");
    expect(result.tracks.slice(0, 2).map(row => row.clips[1].id)).toEqual(["base_R_2", "base_R_3"]);
  });

  it.each([0, 2, 2.01, 2 + MIN_SPLIT_SEGMENT, 8 - MIN_SPLIT_SEGMENT, 7.99, 8, 10])(
    "returns the original array when %s is at or near an edge or outside any clip",
    time => {
      const tracks = [track("v", [clip("v")])];
      const newClipId = vi.fn();
      expect(canSplitAllAtTime(tracks, time)).toBe(false);
      expect(splitAllTracksAtPlayhead(tracks, time, newClipId).tracks).toBe(tracks);
      expect(newClipId).not.toHaveBeenCalled();
    },
  );

  it.each([NaN, Infinity, -Infinity, -1])("ignores invalid time %s", time => {
    const tracks = [{ ...track("locked", [clip("v")]), isLocked: true }];
    expect(canSplitAllAtTime(tracks, time)).toBe(false);
    const result = splitAllTracksAtPlayhead(tracks, time);
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ splitCount: 0, skippedLockedTracks: 0, skippedCompoundCount: 0 });
  });
});
