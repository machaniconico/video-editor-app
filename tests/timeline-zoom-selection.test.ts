import { describe, expect, it } from "vitest";
import { clip, track } from "../__tests__/fixtures/interchange";
import {
  computeSelectionTimeRange, computeZoomToRange, TIMELINE_ZOOM_MIN, TIMELINE_ZOOM_MAX,
} from "../lib/timeline-ruler";

describe("computeSelectionTimeRange", () => {
  const tracks = [
    track("video", [clip("same", { timelineOffset: 10, speed: 2 }), clip("empty", { trimEnd: 0 })]),
    track("audio", [clip("same", { timelineOffset: 3 })]),
  ];

  it("ignores empty, missing and zero-duration selections", () => {
    expect(computeSelectionTimeRange(tracks, new Map())).toBeNull();
    expect(computeSelectionTimeRange(tracks, new Map([["video", new Set(["missing", "empty"])]]))).toBeNull();
  });

  it("scopes IDs by track and bounds selected clips in output seconds", () => {
    const selection = new Map([["video", new Set(["same"])]]);
    expect(computeSelectionTimeRange(tracks, selection)).toEqual({ startTime: 10, endTime: 11 });
    selection.set("audio", new Set(["same"]));
    expect(computeSelectionTimeRange(tracks, selection)).toEqual({ startTime: 3, endTime: 11 });
  });
});

describe("computeZoomToRange", () => {
  const layout = { viewportWidth: 420, totalDuration: 100, contentLimit: 10000 };

  it("fits 20% padding into the time area and centers the midpoint", () => {
    const result = computeZoomToRange({ ...layout, startTime: 20, endTime: 30 });
    expect(result.secondsPerScreen).toBe(12);
    expect(result.scrollX).toBe(120 + 25 * 25 - 420 / 2);
  });

  it("clamps zoom and scroll at both extremes", () => {
    expect(computeZoomToRange({ ...layout, startTime: 0, endTime: 0.1 }))
      .toEqual({ secondsPerScreen: TIMELINE_ZOOM_MIN, scrollX: 0 });
    expect(computeZoomToRange({ ...layout, startTime: 0, endTime: 1000, totalDuration: 1000 }).secondsPerScreen)
      .toBe(TIMELINE_ZOOM_MAX);
    expect(computeZoomToRange({ ...layout, startTime: 99, endTime: 100 }).scrollX)
      .toBe(layout.contentLimit - layout.viewportWidth);
  });
});
