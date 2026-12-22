import { describe, expect, it } from "vitest";
import { getClipSwapAvailability, swapClipWithNeighbor } from "../lib/clip-reorder";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { clipEndTime } from "../lib/timeline-seek";

function clip(id: string, timelineOffset: number, duration: number, speed = 1): TimelineClip {
  return {
    id, name: id, sourceUri: `${id}.mp4`, duration, trimStart: 0, trimEnd: duration,
    timelineOffset, speed, volume: 1,
  };
}

function track(clips: TimelineClip[], isLocked = false): TimelineTrack {
  return {
    id: "video", label: "Video", type: "video", clips, isLocked,
    isMuted: false, isSolo: false, volume: 1, color: "#6366F1",
  };
}

describe("swapClipWithNeighbor", () => {
  it.each([
    ["short", "next"],
    ["long", "prev"],
  ] as const)("swaps adjacent clips with different durations from %s (%s)", (id, direction) => {
    const short = clip("short", 1, 2);
    const long = clip("long", 3, 5);
    const before = clip("before", 0, 1);
    const after = clip("after", 8, 1);
    const otherTrack = { ...track([clip("other", 1, 7)]), id: "other" };
    const tracks = [track([before, short, long, after]), otherTrack];

    const result = swapClipWithNeighbor(tracks, "video", id, direction);

    expect(result.status).toBe("swapped");
    expect(result.tracks[0].clips).toEqual([
      before, { ...long, timelineOffset: 1 }, { ...short, timelineOffset: 6 }, after,
    ]);
    expect(clipEndTime(result.tracks[0].clips[2])).toBe(clipEndTime(long));
    expect(result.tracks[0].clips[0]).toBe(before);
    expect(result.tracks[0].clips[3]).toBe(after);
    expect(result.tracks[1]).toBe(otherTrack);
    expect(tracks[0].clips).toEqual([before, short, long, after]);
    expect(short.timelineOffset).toBe(1);
    expect(long.timelineOffset).toBe(3);
  });

  it("preserves the gap and bounding span when the clips are stored out of order", () => {
    const first = clip("first", 2, 2);
    const second = clip("second", 7, 5);
    const result = swapClipWithNeighbor([track([second, first])], "video", "first", "next");

    expect(result.status).toBe("swapped");
    const [movedFirst, movedSecond] = result.tracks[0].clips;
    expect(movedSecond).toEqual({ ...second, timelineOffset: 2 });
    expect(movedFirst).toEqual({ ...first, timelineOffset: 10 });
    expect(movedFirst.timelineOffset - clipEndTime(movedSecond)).toBe(3);
    expect(clipEndTime(movedFirst)).toBe(clipEndTime(second));
  });

  it("uses timeline duration for speed-adjusted clips", () => {
    const regular = clip("regular", 2, 2);
    const fast = clip("fast", 4, 6, 2);
    const result = swapClipWithNeighbor([track([regular, fast])], "video", "fast", "prev");

    expect(result.status).toBe("swapped");
    const [movedFast, movedRegular] = result.tracks[0].clips;
    expect(movedFast).toEqual({ ...fast, timelineOffset: 2 });
    expect(clipEndTime(movedFast)).toBe(5);
    expect(movedRegular.timelineOffset).toBe(5);
    expect(clipEndTime(movedRegular)).toBe(clipEndTime(fast));
  });

  it.each([
    ["first", "prev"],
    ["second", "next"],
  ] as const)("preserves the tracks reference at the %s clip boundary (%s)", (id, direction) => {
    const tracks = [track([clip("first", 0, 2), clip("second", 2, 5)])];
    const result = swapClipWithNeighbor(tracks, "video", id, direction);
    expect(result.status).toBe("boundary");
    expect(result.tracks).toBe(tracks);
  });

  it("preserves the tracks reference on a locked track", () => {
    const tracks = [track([clip("first", 0, 2), clip("second", 2, 5)], true)];
    const result = swapClipWithNeighbor(tracks, "video", "first", "next");
    expect(result.status).toBe("locked");
    expect(result.tracks).toBe(tracks);
  });

  it.each([
    ["an overlapping pair", [clip("first", 0, 3), clip("second", 2, 5)]],
    ["a collision with another clip", [clip("first", 0, 2), clip("second", 4, 3), clip("other", 5, 1)]],
  ] as const)("preserves the tracks reference for %s", (_, clips) => {
    const tracks = [track([...clips])];
    const result = swapClipWithNeighbor(tracks, "video", "first", "next");
    expect(result.status).toBe("overlap");
    expect(result.tracks).toBe(tracks);
  });

  it.each([["missing", "first"], ["video", "missing"]])("preserves tracks when %s / %s is missing", (trackId, clipId) => {
    const tracks = [track([clip("first", 0, 2)], true)];
    const result = swapClipWithNeighbor(tracks, trackId, clipId, "next");
    expect(result.status).toBe("not-found");
    expect(result.tracks).toBe(tracks);
  });
});

describe("getClipSwapAvailability", () => {
  it("uses sanitized start times and original order for ties", () => {
    const tracks = [track([clip("last", 3, 2), clip("first", 0, 1), clip("middle", -1, 1)])];
    expect(getClipSwapAvailability(tracks, "video", "first")).toEqual({ canPrev: false, canNext: true });
    expect(getClipSwapAvailability(tracks, "video", "middle")).toEqual({ canPrev: true, canNext: true });
    expect(getClipSwapAvailability(tracks, "video", "last")).toEqual({ canPrev: true, canNext: false });
  });

  it("disables both directions for single clips, locks and missing selections", () => {
    const unavailable = { canPrev: false, canNext: false };
    const clips = [clip("first", 0, 2), clip("second", 2, 5)];
    const tracks = [track(clips)];
    expect(getClipSwapAvailability([track([clips[0]])], "video", "first")).toEqual(unavailable);
    expect(getClipSwapAvailability([track(clips, true)], "video", "first")).toEqual(unavailable);
    expect(getClipSwapAvailability(tracks, "missing", "first")).toEqual(unavailable);
    expect(getClipSwapAvailability(tracks, "video", "missing")).toEqual(unavailable);
  });
});
