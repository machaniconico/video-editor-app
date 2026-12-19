import { describe, expect, it } from "vitest";
import { collectEditPoints, findAdjacentEditPoint } from "../lib/edit-points";
import type { TimelineClip, TimelineMarker, TimelineTrack } from "../lib/editor-context";

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, sourceUri: "file:///clip.mp4", name: id, duration: 8, trimStart: 0, trimEnd: 8,
  timelineOffset: 0, speed: 1, volume: 1, ...overrides,
});

const track = (type: TimelineTrack["type"], clips: TimelineClip[]): TimelineTrack => ({
  id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "#FFFFFF",
});

const marker = (time: number): TimelineMarker => ({ id: `marker-${time}`, time, label: "メモ", color: "#FFFFFF" });

describe("collectEditPoints", () => {
  it("collects trimmed clip edges across tracks, markers and work area in timeline order", () => {
    const tracks = [
      track("video", [clip("video", { timelineOffset: 9, trimStart: 2, speed: 2 })]),
      track("audio", [clip("audio", { timelineOffset: 2, trimEnd: 3, isDisabled: true })]),
    ];
    expect(collectEditPoints({
      tracks, markers: [marker(11), marker(3)], workArea: { inPoint: 1, outPoint: 10 }, duration: 15,
    })).toEqual([0, 1, 2, 3, 5, 9, 10, 11, 12, 15]);
  });

  it("uses the speed ramp when calculating the clip end", () => {
    const tracks = [track("video", [clip("ramp", {
      timelineOffset: 1,
      speedRamp: { preset: "custom", points: [{ position: 0, speed: 2 }, { position: 1, speed: 2 }] },
    })])];
    expect(collectEditPoints({ tracks, duration: 10 })).toEqual([0, 1, 5, 10]);
  });

  it("merges coincident and nearby points while retaining the timeline boundaries", () => {
    const tracks = [track("video", [clip("video", { timelineOffset: 2, trimEnd: 3 })])];
    const markers = [marker(0.0005), marker(2), marker(2.001), marker(2.002), marker(9.9995)];
    expect(collectEditPoints({ tracks, markers, duration: 10 })).toEqual([0, 2, 2.002, 5, 10]);
    expect(collectEditPoints({ tracks, markers, duration: 10, epsilon: 0 })).toEqual([
      0, 0.0005, 2, 2.001, 2.002, 5, 9.9995, 10,
    ]);
  });

  it.each([0, -1, NaN, Infinity])("returns only zero for an empty timeline with duration %s", duration => {
    expect(collectEditPoints({ tracks: [track("video", [])], markers: [marker(1)], duration })).toEqual([0]);
  });

  it("uses the clip span when no positive duration is supplied", () => {
    const tracks = [track("video", [clip("video", { timelineOffset: 3, trimEnd: 4, speed: 2 })])];
    expect(collectEditPoints({ tracks, markers: [marker(4)], duration: 0 })).toEqual([0, 3, 4, 5]);
  });

  it("sanitizes invalid clip timing and clamps points to a positive duration", () => {
    const tracks = [track("video", [
      clip("invalid", { timelineOffset: -2, trimStart: NaN, trimEnd: 4, speed: NaN }),
      clip("beyond", { timelineOffset: 20 }),
      clip("non-finite", { timelineOffset: NaN, trimEnd: Infinity }),
    ])];
    expect(collectEditPoints({
      tracks, markers: [marker(NaN), marker(-3), marker(20)], workArea: { inPoint: -15, outPoint: 10 }, duration: 8,
    })).toEqual([0, 4, 8]);
  });
});

describe("findAdjacentEditPoint", () => {
  const points = [0, 2, 3, 5];

  it("moves past the current point and excludes the epsilon boundary in both directions", () => {
    expect(findAdjacentEditPoint(points, 2, -1)).toBe(0);
    expect(findAdjacentEditPoint(points, 2, 1)).toBe(3);
    expect(findAdjacentEditPoint(points, 2.005, -1)).toBe(0);
    expect(findAdjacentEditPoint(points, 1.995, 1)).toBe(3);
    expect(findAdjacentEditPoint(points, 2.5, -1, 0.5)).toBe(0);
    expect(findAdjacentEditPoint(points, 2.5, 1, 0.5)).toBe(5);
    expect(findAdjacentEditPoint(points, 2.5, -1, 0)).toBe(2);
    expect(findAdjacentEditPoint(points, 2.5, 1, 0)).toBe(3);
  });

  it("finds the nearest points on either side regardless of input order", () => {
    expect(findAdjacentEditPoint([5, 0, 3, 2], 2.5, -1)).toBe(2);
    expect(findAdjacentEditPoint([5, 0, 3, 2], 2.5, 1)).toBe(3);
  });

  it("returns null at either limit or with an empty point list", () => {
    expect(findAdjacentEditPoint(points, 0, -1)).toBeNull();
    expect(findAdjacentEditPoint(points, 5, 1)).toBeNull();
    expect(findAdjacentEditPoint([], 3, 1)).toBeNull();
  });

  it.each([NaN, Infinity, -Infinity])("rejects a non-finite playhead (%s)", time => {
    expect(findAdjacentEditPoint(points, time, -1)).toBeNull();
    expect(findAdjacentEditPoint(points, time, 1)).toBeNull();
  });
});
