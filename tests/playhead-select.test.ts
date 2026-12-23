import { describe, expect, it } from "vitest";
import { clip, track } from "../__tests__/fixtures/interchange";
import { findAdjacentClip, findClipAtPlayhead, selectBoundaryClip } from "../lib/playhead-select";
import { CUT_EPSILON_SECONDS, splitTimelineClip } from "../lib/timeline-seek";

describe("findClipAtPlayhead", () => {
  const tracks = [track("video", [clip("first"), clip("last", { timelineOffset: 4, speed: 2 })])];
  const last = { trackId: "video", clipId: "last" };

  it("returns null for empty timelines, gaps and non-finite times", () => {
    expect(findClipAtPlayhead([], 0)).toBeNull();
    for (const time of [3, NaN, Infinity, -Infinity]) expect(findClipAtPlayhead(tracks, time)).toBeNull();
  });

  it("includes the start, interior and final edge within tolerance", () => {
    for (const time of [4, 4.5, 5, 5.0001]) expect(findClipAtPlayhead(tracks, time)).toEqual(last);
    expect(findClipAtPlayhead(tracks, 5.0002)).toBeNull();
  });

  it("prefers an incoming clip to an outgoing edge even on a higher track", () => {
    const cut = [track("video", [clip("out")]), track("audio", [clip("in", { timelineOffset: 2 })])];
    expect(findClipAtPlayhead(cut, 2)).toEqual({ trackId: "audio", clipId: "in" });
  });

  it("selects the right split clip when the left edge rounds past the cut", () => {
    const cutTime = 0.2;
    const halves = splitTimelineClip(clip("split", {
      timelineOffset: 0, trimStart: 0.1, trimEnd: 1, speed: 1,
    }), cutTime);
    expect(halves).toBeDefined();
    expect(findClipAtPlayhead([track("video", halves ?? [])], cutTime))
      .toEqual({ trackId: "video", clipId: "split_R" });
  });

  it("cycles in track and start order, skipping hidden tracks and including locked tracks", () => {
    const rows = [
      track("video", [clip("hidden")], { id: "hidden", isHidden: true }),
      track("video", [clip("later", { timelineOffset: 1 }), clip("same")], { isLocked: true }),
      track("audio", [clip("same")]),
    ];
    const first = findClipAtPlayhead(rows, 1);
    expect(first).toEqual({ trackId: "video", clipId: "same" });
    const second = findClipAtPlayhead(rows, 1, first);
    expect(second).toEqual({ trackId: "video", clipId: "later" });
    const third = findClipAtPlayhead(rows, 1, second);
    expect(third).toEqual({ trackId: "audio", clipId: "same" });
    expect(findClipAtPlayhead(rows, 1, third)).toEqual(first);
  });
});

describe("findAdjacentClip", () => {
  const hit = (clipId: string) => ({ trackId: "video", clipId });
  const tracks = [
    track("video", [
      clip("last", { timelineOffset: 8 }),
      clip("middle", { timelineOffset: 4 }),
      clip("first", { timelineOffset: NaN }),
      clip("same-start", { timelineOffset: 4 }),
    ], { isHidden: true, isLocked: true }),
    track("audio", [clip("other", { timelineOffset: 5 })]),
  ];

  it("orders the selected track by sanitized start and original index", () => {
    expect(findAdjacentClip(tracks, hit("middle"), "prev")).toEqual(hit("first"));
    expect(findAdjacentClip(tracks, hit("middle"), "next")).toEqual(hit("same-start"));
    expect(findAdjacentClip(tracks, hit("same-start"), "prev")).toEqual(hit("middle"));
    expect(findAdjacentClip(tracks, hit("same-start"), "next")).toEqual(hit("last"));
  });

  it("returns null at either end of the selected track", () => {
    expect(findAdjacentClip(tracks, hit("first"), "prev", 10)).toBeNull();
    expect(findAdjacentClip(tracks, hit("last"), "next", 0)).toBeNull();
  });

  it("picks the nearest visible start on each side, excluding the epsilon boundaries", () => {
    const time = 5;
    const rows = [
      track("video", [
        clip("hidden-prev", { timelineOffset: 4.5 }), clip("hidden-next", { timelineOffset: 5.5 }),
      ], { id: "hidden", isHidden: true }),
      track("video", [
        clip("prev", { timelineOffset: 4 }),
        clip("prev-tie", { timelineOffset: 4 }),
        clip("near-prev", { timelineOffset: time - CUT_EPSILON_SECONDS }),
        clip("near-next", { timelineOffset: time + CUT_EPSILON_SECONDS }),
        clip("later", { timelineOffset: 7 }),
      ], { isLocked: true }),
      track("audio", [clip("prev-tie", { timelineOffset: 4 }), clip("next", { timelineOffset: 6 })]),
    ];
    expect(findAdjacentClip(rows, null, "prev", time)).toEqual(hit("prev"));
    expect(findAdjacentClip(rows, undefined, "next", time)).toEqual({ trackId: "audio", clipId: "next" });
  });

  it("returns null without a finite time or an eligible start", () => {
    for (const time of [undefined, NaN, Infinity, -Infinity]) {
      expect(findAdjacentClip(tracks, null, "next", time)).toBeNull();
    }
    expect(findAdjacentClip([], null, "next", 0)).toBeNull();
    expect(findAdjacentClip(tracks, null, "prev", 4)).toBeNull();
    expect(findAdjacentClip(tracks, null, "next", 6)).toBeNull();
  });

  it("falls back to the playhead when the selected clip or track is missing", () => {
    const expected = { trackId: "audio", clipId: "other" };
    expect(findAdjacentClip(tracks, hit("other"), "next", 0)).toEqual(expected);
    expect(findAdjacentClip(tracks, { trackId: "removed", clipId: "other" }, "prev", 6)).toEqual(expected);
  });
});

describe("selectBoundaryClip", () => {
  it("selects both ends of an unsorted preferred track, including a hidden active track", () => {
    const tracks = [
      track("video", [
        clip("active-last", { timelineOffset: 8 }),
        clip("active-first", { timelineOffset: 2, name: "Active first" }),
        clip("middle", { timelineOffset: 4 }),
      ], { isHidden: true }),
      track("audio", [clip("timeline-first"), clip("timeline-last", { timelineOffset: 10 })]),
    ];
    expect(selectBoundaryClip(tracks, "first", "video")).toEqual({
      trackId: "video", clipId: "active-first", clipName: "Active first", timelineOffset: 2,
    });
    expect(selectBoundaryClip(tracks, "last", "video")).toEqual({
      trackId: "video", clipId: "active-last", clipName: "active-last", timelineOffset: 8,
    });
  });

  it.each([undefined, null, "", "unknown", "empty"])("searches visible tracks when the preference is %s", (id) => {
    const tracks = [
      track("video", [clip("hidden-first"), clip("hidden-last", { timelineOffset: 50 })], { id: "hidden", isHidden: true }),
      track("video", [], { id: "empty" }),
      track("video", [clip("middle", { timelineOffset: 5 }), clip("first", { timelineOffset: 1 })]),
      track("audio", [clip("last", { timelineOffset: 9 })]),
    ];
    expect(selectBoundaryClip(tracks, "first", id)?.clipId).toBe("first");
    expect(selectBoundaryClip(tracks, "last", id)?.clipId).toBe("last");
  });

  it.each(["first", "last"] as const)("returns null for %s on a timeline without selectable clips", (edge) => {
    expect(selectBoundaryClip([], edge)).toBeNull();
    expect(selectBoundaryClip([track("video", [])], edge, "video")).toBeNull();
    expect(selectBoundaryClip([track("video", [clip("hidden")], { isHidden: true })], edge)).toBeNull();
  });

  it("uses stored clip order on the preferred track and first encounter in the timeline for ties", () => {
    const tracks = [
      track("video", [clip("first"), clip("second", { timelineOffset: NaN })]),
      track("audio", [clip("other")]),
    ];
    expect(selectBoundaryClip(tracks, "first", "video")?.clipId).toBe("first");
    expect(selectBoundaryClip(tracks, "last", "video")).toEqual({
      trackId: "video", clipId: "second", clipName: "second", timelineOffset: 0,
    });
    expect(selectBoundaryClip(tracks, "first")?.clipId).toBe("first");
    expect(selectBoundaryClip(tracks, "last")?.clipId).toBe("first");
  });
});
