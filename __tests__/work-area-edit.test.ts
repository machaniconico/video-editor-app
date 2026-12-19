import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { clipTimelineDuration } from "../lib/direct-keyframe-edit";
import { clipEndTime, splitSourceTime, timelineToSourceTime } from "../lib/timeline-seek";
import { MIN_WORK_AREA_SPAN } from "../lib/work-area";
import { extractWorkAreaRange, liftWorkAreaRange } from "../lib/work-area-edit";

const area = { inPoint: 4, outPoint: 6 };

function clip(id: string, start: number, end: number, speed = 1): TimelineClip {
  return {
    id, name: id, sourceUri: "file:///video.mp4", duration: 30, volume: 1,
    timelineOffset: start, trimStart: 2, trimEnd: 2 + (end - start) * speed, speed,
  };
}

function row(...clips: TimelineClip[]): TimelineTrack {
  return { id: "v", type: "video", label: "V", clips, volume: 1, isMuted: false, isSolo: false, color: "#fff" };
}

describe.each([
  { name: "lift", edit: liftWorkAreaRange, shift: 0 },
  { name: "extract", edit: extractWorkAreaRange, shift: 2 },
])("$name", ({ edit, shift }) => {
  it("handles before, left, inside, spanning, right and after across unlocked tracks", () => {
    const before = clip("before", 0, 4);
    const after = clip("after", 6, 9);
    const tracks = [
      row(before, clip("inside", 4, 6), after),
      { ...row(clip("left", 1, 5), clip("right", 5, 8)), id: "b" },
      { ...row(clip("both", 2, 8)), id: "c" },
    ];
    const result = edit(tracks, area, (id, index) => id + index);
    expect(result).toMatchObject({ removedCount: 1, modifiedCount: shift ? 4 : 3, skippedLockedTracks: 0 });
    const [a, b, c] = result.tracks.map(track => track.clips);
    expect(a).toEqual([before, { ...after, timelineOffset: 6 - shift }]);
    expect(a[0]).toBe(before);
    if (!shift) expect(a[1]).toBe(after);
    expect(b).toMatchObject([
      { id: "left", timelineOffset: 1, trimStart: 2, trimEnd: 5 },
      { id: "right", timelineOffset: 6 - shift, trimStart: 3, trimEnd: 5 },
    ]);
    expect(c).toMatchObject([
      { id: "both", timelineOffset: 2, trimStart: 2, trimEnd: 4 },
      { id: "both0", timelineOffset: 6 - shift, trimStart: 6, trimEnd: 8 },
    ]);
    expect(after.timelineOffset).toBe(6);
  });

  it.each([2, 0.5])("preserves source timing and local animation at %sx", speed => {
    const source = clip("motion", 2, 8, speed);
    const bounds = { x: 0, y: 0, width: 20, height: 20, rotation: 0 };
    source.keyframes = [0, 6].map(time => ({
      id: String(time), property: "x", value: time * 10, time, easing: "linear",
    }));
    source.masks = [{
      ...bounds, id: "mask", shape: "rectangle", inverted: false, feather: 0,
      keyframes: [0, 6].map(time => ({ ...bounds, id: String(time), time, x: time * 10, easing: "linear" })),
    }];
    const parts = edit([row(source)], area).tracks[0].clips;
    expect(parts).toHaveLength(2);
    parts.forEach((part, index) => {
      const start = index ? 6 : 2;
      expect(part.speed).toBe(speed);
      expect(clipTimelineDuration(part)).toBeCloseTo(2);
      expect(part.trimStart).toBe(timelineToSourceTime([source], start).sourceTime);
      expect(part.trimEnd).toBe(timelineToSourceTime([source], start + 2).sourceTime);
      const value = index * 40;
      expect(part.keyframes).toMatchObject([{ time: 0, value }, { time: 2, value: value + 20 }]);
      expect(part.masks?.[0].keyframes).toMatchObject([{ time: 0, x: value }, { time: 2, x: value + 20 }]);
    });
  });

  it("preserves reversed playback and avoids an existing right ID", () => {
    const source = { ...clip("a", 2, 8), isReversed: true };
    const parts = edit([row(clip("a_R", 0, 1), source)], area).tracks[0].clips;
    expect(parts.slice(1)).toMatchObject([{ trimStart: 6, trimEnd: 8 }, { trimStart: 2, trimEnd: 4 }]);
    expect(new Set(parts.map(part => part.id)).size).toBe(3);
  });

  it("protects locked tracks and returns the input on a no-op", () => {
    const locked = { ...row(clip("x", 3, 7), clip("y", 8, 10)), id: "locked", isLocked: true };
    const tracks = [locked, row(clip("early", 1, 3))];
    const result = edit(tracks, area);
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ skippedLockedTracks: 1, modifiedCount: 0, removedCount: 0 });
    expect(edit([locked, row(clip("x", 4, 6))], area).tracks[0]).toBe(locked);
  });

  it("skips partially covered compounds and removes fully covered ones", () => {
    const compound = { label: "group", clips: [clip("child", 0, 1)] };
    const partial = { ...clip("group", 2, 8), compound };
    const partialTrack = row(partial);
    const fullTrack = { ...row({ ...clip("inner", 4, 5), compound }), id: "full" };
    const result = edit([partialTrack, fullTrack], area);
    expect(result.removedCount).toBe(1);
    expect(result.tracks[0]).toBe(partialTrack);
    expect(result.tracks[1].clips).toEqual([]);
  });

  it("rejects missing, nonfinite, reversed and short ranges", () => {
    const tracks = [row(clip("a", 0, 10))];
    for (const invalid of [null, undefined, { inPoint: NaN, outPoint: 4 }, { inPoint: 1, outPoint: Infinity },
      { inPoint: 4, outPoint: 3 }, { inPoint: 0, outPoint: MIN_WORK_AREA_SPAN / 2 }]) {
      expect(edit(tracks, invalid).tracks).toBe(tracks);
    }
  });
});

it("skips an entire extract track with a partially covered compound and edits other tracks", () => {
  const compound = { ...clip("group", 2, 8), compound: { label: "group", clips: [clip("child", 0, 1)] } };
  const later = clip("later", 9, 11);
  const protectedTrack = row(compound, later);
  const editableTrack = { ...row(clip("inside", 4, 6), clip("after", 6, 9)), id: "editable" };

  const result = extractWorkAreaRange([protectedTrack, editableTrack], area);

  expect(result.tracks[0]).toBe(protectedTrack);
  const [keptCompound, keptLater] = result.tracks[0].clips;
  expect(clipEndTime(keptCompound)).toBeLessThanOrEqual(keptLater.timelineOffset);
  expect(result.tracks[1].clips).toMatchObject([{ id: "after", timelineOffset: 4 }]);
  expect(result).toMatchObject({ removedCount: 1, modifiedCount: 1 });
});

it("preserves the entire track if a clip overhangs OUT and cannot be split", () => {
  // The source timestamp's precision rounds the requested boundary back to trimStart.
  const trimStart = 2 ** 55;
  const unsplittable = { ...clip("unsplittable", 2, 10), trimStart, trimEnd: trimStart + 8 };
  expect(splitSourceTime(unsplittable, area.outPoint)).toBeUndefined();
  const tracks = [row(clip("later", 11, 13), unsplittable)];
  const result = extractWorkAreaRange(tracks, area);

  expect(result).toMatchObject({ removedCount: 0, modifiedCount: 0 });
  expect(result.tracks).toBe(tracks);
});

it("rejects a ripple collision with a clip that cannot be trimmed at IN", () => {
  const trimStart = 2 ** 55;
  const unsplittable = { ...clip("unsplittable", 0, 8), trimStart, trimEnd: trimStart + 8 };
  const range = { inPoint: 5, outPoint: 9 };
  const tracks = [row(unsplittable, clip("later", 9, 11))];

  expect(splitSourceTime(unsplittable, range.inPoint)).toBeUndefined();
  expect(extractWorkAreaRange(tracks, range).tracks).toBe(tracks);
});

it("places a clip starting at a fractional OUT exactly at IN", () => {
  const range = { inPoint: 0.1, outPoint: 0.9 };
  const before = { ...clip("before", 0, 0.5), trimStart: 0, trimEnd: 0.5 };
  const tracks = [row(before, clip("after", 0.9, 2.9))];

  expect(extractWorkAreaRange(tracks, range).tracks[0].clips).toMatchObject([
    { id: "before", trimEnd: 0.1 },
    { id: "after", timelineOffset: 0.1 },
  ]);
});

it("closes empty space only for extract", () => {
  const tracks = [row(clip("later", 9, 11))];
  expect(liftWorkAreaRange(tracks, area).tracks).toBe(tracks);
  expect(extractWorkAreaRange(tracks, area).tracks[0].clips[0].timelineOffset).toBe(7);
});
