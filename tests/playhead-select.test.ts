import { describe, expect, it } from "vitest";
import { clip, track } from "../__tests__/fixtures/interchange";
import { findClipAtPlayhead } from "../lib/playhead-select";
import { splitTimelineClip } from "../lib/timeline-seek";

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
