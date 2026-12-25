import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { closeAllGaps, closeGapAtPlayhead, closeGapsInWorkArea, closeTrackGaps, countEditableGaps, findAdjacentGap, findTrackGaps } from "../lib/timeline-gaps";

function clip(id: string, timelineOffset: number, sourceLength: number, speed = 1): TimelineClip {
  return {
    id, name: id, sourceUri: "file:///clip.mp4", duration: 30, volume: 1,
    timelineOffset, trimStart: 2, trimEnd: 2 + sourceLength, speed,
  };
}

function track(id: string, clips: TimelineClip[], isLocked = false): TimelineTrack {
  return { id, label: id, type: "video", clips, volume: 1, isMuted: false, isSolo: false, color: "#fff", isLocked };
}

describe("timeline gaps", () => {
  it("returns the input when there are no tracks or gaps", () => {
    const empty: TimelineTrack[] = [];
    const tracks = [track("empty", []), track("contiguous", [clip("a", 0, 2), clip("b", 2, 1)])];
    expect(findTrackGaps(tracks[0])).toEqual([]);
    expect(countEditableGaps(tracks)).toBe(0);
    expect(closeAllGaps(empty).tracks).toBe(empty);
    expect(closeAllGaps(tracks).tracks).toBe(tracks);
  });

  it("uses sanitized timing for detection without rewriting corrupt metadata", () => {
    const broken = { ...clip("broken", Infinity, 2, 0), trimStart: -2, trimEnd: NaN };
    const fallbackSpeed = clip("fallback", -1, 2, NaN);
    const later = clip("later", 4, 2);
    const input = track("video", [later, broken, fallbackSpeed]);

    expect(findTrackGaps(input)).toEqual([{ start: 2, end: 4, duration: 2 }]);
    const result = closeAllGaps([input]);
    expect(result.tracks[0].clips[0]).toEqual({ ...later, timelineOffset: 2 });
    expect(result.tracks[0].clips[1]).toBe(broken);
    expect(result.tracks[0].clips[2]).toBe(fallbackSpeed);
  });

  it("closes leading and internal gaps in unsorted clips and counts each track independently", () => {
    const first = clip("first", 2, 2);
    const middle = clip("middle", 6, 1);
    const last = { ...clip("last", 10, 1), isReversed: true, crop: { top: 5, right: 0, bottom: 0, left: 0 } };
    const video = track("video", [last, first, middle]);
    const continuousClip = clip("continuous", 0, 4);
    const nextClip = clip("next", 5, 2);
    const audio = { ...track("audio", [continuousClip, nextClip]), type: "audio" as const };
    const unchanged = track("unchanged", [clip("a", 0, 1)]);
    const tracks = [video, audio, unchanged];

    expect(findTrackGaps(video)).toEqual([
      { start: 0, end: 2, duration: 2 },
      { start: 4, end: 6, duration: 2 },
      { start: 7, end: 10, duration: 3 },
    ]);
    expect(countEditableGaps(tracks)).toBe(4);
    const result = closeAllGaps(tracks);
    expect(result).toMatchObject({ closedGapCount: 4, totalClosedSec: 8, skippedLockedTracks: 0 });
    const [updatedVideo, updatedAudio, kept] = result.tracks;
    expect(updatedVideo.clips).toEqual([
      { ...last, timelineOffset: 3 }, { ...first, timelineOffset: 0 }, { ...middle, timelineOffset: 2 },
    ]);
    expect(updatedVideo.clips[0].crop).toBe(last.crop);
    expect(updatedAudio.clips[0]).toBe(continuousClip);
    expect(updatedAudio.clips[1]).toEqual({ ...nextClip, timelineOffset: 4 });
    expect(kept).toBe(unchanged);
    expect(video.clips.map(clip => clip.timelineOffset)).toEqual([10, 2, 6]);
    expect(countEditableGaps(result.tracks)).toBe(0);
    expect(closeAllGaps(result.tracks).tracks).toBe(result.tracks);
  });

  it("preserves a contained overlap while closing gaps around its enclosing clip", () => {
    const outer = clip("outer", 3, 7);
    const inner = clip("inner", 6, 1);
    const tail = clip("tail", 12, 2);
    const input = track("video", [inner, tail, outer]);

    expect(findTrackGaps(input)).toEqual([
      { start: 0, end: 3, duration: 3 },
      { start: 10, end: 12, duration: 2 },
    ]);
    const result = closeAllGaps([input]);
    expect(result.tracks[0].clips).toEqual([
      { ...inner, timelineOffset: 3 }, { ...tail, timelineOffset: 7 }, { ...outer, timelineOffset: 0 },
    ]);
    expect(result).toMatchObject({ closedGapCount: 2, totalClosedSec: 5 });
  });

  it("preserves locked references and only counts locked tracks with a qualifying gap", () => {
    const locked = track("locked", [clip("a", 2, 1), clip("b", 4, 1)], true);
    const filled = track("filled", [clip("c", 0.01, 1)], true);
    const empty = track("empty", [], true);
    const lockedTracks = [locked, filled, empty];
    const editable = track("editable", [clip("a", 1, 3)]);

    expect(countEditableGaps(lockedTracks)).toBe(0);
    const noOp = closeAllGaps(lockedTracks);
    expect(noOp.tracks).toBe(lockedTracks);
    expect(noOp).toMatchObject({ closedGapCount: 0, totalClosedSec: 0, skippedLockedTracks: 1 });
    const result = closeAllGaps([locked, editable, filled, empty]);
    expect(result).toMatchObject({ closedGapCount: 1, totalClosedSec: 1, skippedLockedTracks: 1 });
    expect(result.tracks[0]).toBe(locked);
    expect(result.tracks[2]).toBe(filled);
    expect(result.tracks[3]).toBe(empty);
    expect(result.tracks[1].clips[0].timelineOffset).toBe(0);
  });

  it("ignores gaps at or below epsilon and supports a custom threshold", () => {
    const input = track("boundary", [clip("a", 0.009, 0.991), clip("b", 1.01, 0.99), clip("c", 2.0101, 1)]);

    const gaps = findTrackGaps(input);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ start: 2, end: 2.0101 });
    expect(gaps[0].duration).toBeCloseTo(0.0101, 12);
    expect(countEditableGaps([input], 0.02)).toBe(0);
    const tracks = [input];
    expect(closeAllGaps(tracks, 0.02).tracks).toBe(tracks);
    expect(closeAllGaps(tracks).tracks[0].clips[2].timelineOffset).toBeCloseTo(2, 12);
    expect(countEditableGaps(tracks, 0)).toBe(3);
  });

  it("starts the gap at the output end of a constant-speed clip", () => {
    const input = track("speed", [clip("fast", 0, 6, 2), clip("next", 5, 1)]);

    expect(findTrackGaps(input)).toEqual([{ start: 3, end: 5, duration: 2 }]);
    expect(closeAllGaps([input]).tracks[0].clips[1].timelineOffset).toBe(3);
  });

  it("starts the gap at the output end of a variable speed ramp", () => {
    const ramped: TimelineClip = {
      ...clip("ramped", 2, 6, 3), speedRamp: { preset: "custom", points: [
        { position: 0, speed: 1 }, { position: 1, speed: 2 },
      ] },
    };
    const input = track("ramp", [ramped, clip("next", 8, 1)]);
    const rampDuration = 6 * Math.log(2);

    const gaps = findTrackGaps(input);
    expect(gaps).toHaveLength(2);
    expect(gaps[1].start).toBeCloseTo(2 + rampDuration, 12);
    expect(gaps[1].end).toBe(8);
    const result = closeAllGaps([input]);
    expect(result.totalClosedSec).toBeCloseTo(8 - rampDuration, 12);
    expect(result.tracks[0].clips[0].speedRamp).toBe(ramped.speedRamp);
    expect(result.tracks[0].clips[1].timelineOffset).toBeCloseTo(rampDuration, 12);
  });
});

describe("closeTrackGaps", () => {
  it("closes leading and internal gaps only on the selected track", () => {
    const first = clip("first", 2, 2);
    const second = clip("second", 6, 1);
    const third = clip("third", 10, 1);
    const selected = track("selected", [third, first, second]);
    const other = track("other", [clip("other", 3, 1)]);
    const tracks = [other, selected];

    const result = closeTrackGaps(tracks, "selected");

    expect(result).toEqual({
      tracks: [other, { ...selected, clips: [
        { ...third, timelineOffset: 3 }, { ...first, timelineOffset: 0 }, { ...second, timelineOffset: 2 },
      ] }],
      closedGapCount: 3,
      totalClosedSec: 7,
    });
    expect(result.tracks).not.toBe(tracks);
    expect(result.tracks[0]).toBe(other);
    expect(tracks[1]).toBe(selected);
    expect(selected.clips.map(item => item.timelineOffset)).toEqual([10, 2, 6]);
    expect(findTrackGaps(result.tracks[1])).toEqual([]);
  });

  it.each([
    ["locked", "locked"],
    ["missing", "not-found"],
    ["contiguous", "no-gaps"],
  ])("returns the original tracks for %s with reason %s", (trackId, reason) => {
    const tracks = [
      track("locked", [clip("a", 2, 1)], true),
      track("contiguous", [clip("b", 0, 2), clip("c", 2, 1)]),
      track("editable", [clip("d", 3, 1)]),
    ];

    const result = closeTrackGaps(tracks, trackId);

    expect(result).toEqual({ tracks, closedGapCount: 0, totalClosedSec: 0, reason });
    expect(result.tracks).toBe(tracks);
  });

  it("uses the supplied gap tolerance", () => {
    const tracks = [track("selected", [clip("a", 0.125, 1)])];

    const result = closeTrackGaps(tracks, "selected", 0.125);

    expect(result.reason).toBe("no-gaps");
    expect(result.tracks).toBe(tracks);
    expect(closeTrackGaps(tracks, "selected").totalClosedSec).toBe(0.125);
  });
});

describe("closeGapsInWorkArea", () => {
  it("closes gaps contained in the original range and shifts later clips while preserving other gaps", () => {
    const video = track("video", [2, 5, 8, 11, 14, 17].map(start => clip(String(start), start, 1)));
    const tracks = [video];

    const result = closeGapsInWorkArea(tracks, { inPoint: 4, outPoint: 12.5 });

    expect(result).toMatchObject({ closedGapCount: 2, totalClosedSec: 4, skippedLockedTracks: 0 });
    expect(result.tracks[0].clips.map(item => item.timelineOffset)).toEqual([2, 5, 6, 7, 10, 13]);
    expect(result.tracks[0].clips[1]).toBe(video.clips[1]);
    expect(findTrackGaps(result.tracks[0]).map(({ start, end }) => [start, end])).toEqual([
      [0, 2], [3, 5], [8, 10], [11, 13],
    ]);
    expect(video.clips.map(item => item.timelineOffset)).toEqual([2, 5, 8, 11, 14, 17]);
  });

  it("compacts each editable track and counts each locked track with eligible gaps once", () => {
    const video = track("video", [clip("a", 0, 2), clip("b", 4, 1)]);
    const audio = { ...track("audio", [clip("c", 0, 3), clip("d", 4, 1)]), type: "audio" as const };
    const locked = track("locked", [clip("e", 0, 2), clip("f", 3, 0.5), clip("g", 4, 1)], true);
    const lockedOutside = track("lockedOutside", [clip("h", 1, 1)], true);
    const unchanged = track("unchanged", [clip("i", 0, 2), clip("j", 5, 1)]);

    const result = closeGapsInWorkArea([video, audio, locked, lockedOutside, unchanged], { inPoint: 2, outPoint: 4 });

    expect(result).toMatchObject({ closedGapCount: 2, totalClosedSec: 3, skippedLockedTracks: 1 });
    expect(result.tracks[0].clips[1].timelineOffset).toBe(2);
    expect(result.tracks[1].clips[1].timelineOffset).toBe(3);
    expect(result.tracks[2]).toBe(locked);
    expect(result.tracks[3]).toBe(lockedOutside);
    expect(result.tracks[4]).toBe(unchanged);
  });

  it.each([null, undefined, { inPoint: 4, outPoint: 2 }, { inPoint: NaN, outPoint: 4 }])(
    "keeps the original tracks for an unset or invalid range %j",
    area => {
      const tracks = [track("video", [clip("a", 2, 1)], true)];
      const result = closeGapsInWorkArea(tracks, area);
      expect(result).toEqual({ tracks, closedGapCount: 0, totalClosedSec: 0, skippedLockedTracks: 0 });
      expect(result.tracks).toBe(tracks);
    },
  );

  it("keeps the original tracks when no eligible gap can be closed", () => {
    const editable = track("video", [clip("a", 0, 2), clip("b", 4, 1)]);
    const locked = track("locked", editable.clips, true);
    const tracks = [editable, locked];

    const outside = closeGapsInWorkArea(tracks, { inPoint: 5, outPoint: 7 });
    expect(outside).toEqual({ tracks, closedGapCount: 0, totalClosedSec: 0, skippedLockedTracks: 0 });
    expect(outside.tracks).toBe(tracks);

    const lockedTracks = [locked];
    const lockedOnly = closeGapsInWorkArea(lockedTracks, { inPoint: 2, outPoint: 4 });
    expect(lockedOnly).toEqual({ tracks: lockedTracks, closedGapCount: 0, totalClosedSec: 0, skippedLockedTracks: 1 });
    expect(lockedOnly.tracks).toBe(lockedTracks);
  });

  it("only absorbs floating-point error at the range edges independently of the gap threshold", () => {
    const tracks = [track("video", [clip("a", 0, 2), clip("b", 4, 1)])];

    expect(closeGapsInWorkArea(tracks, { inPoint: 2.0000001, outPoint: 3.9999999 }).closedGapCount).toBe(1);
    expect(closeGapsInWorkArea(tracks, { inPoint: 2.005, outPoint: 4 }).tracks).toBe(tracks);
    expect(closeGapsInWorkArea(tracks, { inPoint: 2, outPoint: 3.995 }).tracks).toBe(tracks);
    expect(closeGapsInWorkArea(tracks, { inPoint: 2, outPoint: 4 }, 2).tracks).toBe(tracks);
  });
});

describe("findAdjacentGap", () => {
  const first = track("first", [clip("a", 2, 2), clip("b", 8, 1)]);
  const second = track("second", [clip("c", 0, 2), clip("d", 3, 3), clip("e", 9, 1)]);
  const tracks = [first, second];

  it("selects the nearest gap start across tracks in either direction", () => {
    expect(findAdjacentGap(tracks, 5, "prev", "second")).toEqual({
      trackId: "first", gap: { start: 4, end: 8, duration: 4 },
    });
    expect(findAdjacentGap(tracks, 5, "next", "first")).toEqual({
      trackId: "second", gap: { start: 6, end: 9, duration: 3 },
    });
  });

  it.each([["prev", 5], ["next", 3]] as const)("breaks %s ties by track preference and order", (direction, time) => {
    const tied = track("tied", [clip("f", 0, 4), clip("g", 7, 1)], true);
    const rows = [first, second, tied];
    expect(findAdjacentGap(rows, time, direction, "tied")).toEqual({
      trackId: "tied", gap: { start: 4, end: 7, duration: 3 },
    });
    expect(findAdjacentGap(rows, time, direction, "missing")?.trackId).toBe("first");
  });

  it("skips the current start and starts within epsilon", () => {
    expect(findAdjacentGap(tracks, 4, "prev")?.gap.start).toBe(2);
    expect(findAdjacentGap(tracks, 4, "next")?.gap.start).toBe(6);
    expect(findAdjacentGap(tracks, 4.005, "prev")?.gap.start).toBe(2);
    expect(findAdjacentGap(tracks, 3.995, "next")?.gap.start).toBe(6);
    expect(findAdjacentGap(tracks, 4.005, "prev", null, -1)?.gap.start).toBe(4);
  });

  it("uses zero for non-finite time and returns null when no gap qualifies", () => {
    expect(findAdjacentGap(tracks, NaN, "next")?.gap.start).toBe(2);
    expect(findAdjacentGap(tracks, NaN, "prev")).toBeNull();
    expect(findAdjacentGap(tracks, 8, "next")).toBeNull();
    expect(findAdjacentGap([track("contiguous", [clip("a", 0, 2)])], 0, "next")).toBeNull();
  });
});

describe("closeGapAtPlayhead", () => {
  it("closes only the targeted gap with unsorted clips and preserves the input", () => {
    const first = clip("first", 2, 2);
    const middle = clip("middle", 6, 1);
    const last = clip("last", 10, 1);
    const video = track("video", [last, first, middle]);
    const other = track("other", [clip("a", 6, 1)]);
    const tracks = [video, other];

    const result = closeGapAtPlayhead(tracks, 5);
    expect(result).toMatchObject({ closed: true, trackId: "video", closedSec: 2, newPlayheadTime: 4 });
    expect(result.tracks[0].clips).toEqual([
      { ...last, timelineOffset: 8 }, first, { ...middle, timelineOffset: 4 },
    ]);
    expect(result.tracks[0].clips[1]).toBe(first);
    expect(findTrackGaps(result.tracks[0])).toEqual([
      { start: 0, end: 2, duration: 2 }, { start: 5, end: 8, duration: 3 },
    ]);
    expect(result.tracks[1]).toBe(other);
    expect(tracks[0]).toBe(video);
    expect(video.clips.map(clip => clip.timelineOffset)).toEqual([10, 2, 6]);
  });

  it("prefers an editable track with a gap under the playhead", () => {
    const first = track("first", [clip("a", 3, 1)]);
    const second = track("second", [clip("b", 2, 1)]);
    const result = closeGapAtPlayhead([first, second], 1, "second");
    expect(result).toMatchObject({ closed: true, trackId: "second", closedSec: 2, newPlayheadTime: 0 });
    expect(result.tracks[0]).toBe(first);
    expect(result.tracks[1].clips[0].timelineOffset).toBe(0);
  });

  it("falls back from a locked preference to an unlocked track with a gap", () => {
    const locked = track("locked", [clip("a", 3, 1)], true);
    const filled = track("filled", [clip("b", 0, 4)]);
    const editable = track("editable", [clip("c", 2, 1)]);
    const result = closeGapAtPlayhead([filled, locked, editable], 1, "locked");
    expect(result).toMatchObject({ closed: true, trackId: "editable", closedSec: 2 });
    expect(result.tracks[0]).toBe(filled);
    expect(result.tracks[1]).toBe(locked);
  });

  it("reports locked and not-found separately without replacing the input", () => {
    const locked = track("locked", [clip("a", 2, 2)], true);
    const filled = track("filled", [clip("b", 0, 4)]);
    const tracks = [locked, filled];
    const lockedResult = closeGapAtPlayhead(tracks, 1);
    expect(lockedResult).toMatchObject({ closed: false, closedSec: 0, reason: "locked" });
    expect(lockedResult.tracks).toBe(tracks);
    const notFound = closeGapAtPlayhead(tracks, 3);
    expect(notFound).toMatchObject({ closed: false, closedSec: 0, reason: "not-found" });
    expect(notFound.tracks).toBe(tracks);
  });

  it.each([0, 2, 2.005, NaN])("closes the leading gap at %s and seeks to zero", time => {
    const tracks = [track("video", [clip("a", 2, 2), clip("b", 5, 1)])];
    const result = closeGapAtPlayhead(tracks, time);
    expect(result).toMatchObject({ closed: true, closedSec: 2, newPlayheadTime: 0 });
    expect(result.tracks[0].clips.map(clip => clip.timelineOffset)).toEqual([0, 3]);
  });
});
