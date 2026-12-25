import { describe, it, expect } from "vitest";
import { collectSnapAnchors, snapClipGesture } from "../lib/timeline-snap";
import { editorReducer, MARKER_COLORS, type TimelineClip, type TimelineMarker, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import {
  addMarkersAtSelectedClips,
  addMarkersAtWorkArea,
  appendMarker,
  clearAllMarkers,
  cycleMarkerColorAtPlayhead,
  deleteMarkersInWorkArea,
  deleteMarkersOutsideWorkArea,
  describeFlag,
  filterMarkersByColor,
  filterMarkersInRange,
  findAdjacentMarker,
  findMarkerAtPlayhead,
  formatYouTubeChapters,
  markerSnapTimes,
  nudgeMarkerAtPlayhead,
  updateMarker,
  layoutRulerMarkers,
  projectMarkers,
  removeMarker,
  removeMarkersByTargets,
  sameMarkerTargets,
  summaryTicks,
  MARKER_FLAG_WIDTH,
  MARKER_MAX_ROWS,
  type RulerFlag,
} from "../lib/timeline-markers";

const mk = (id: string, time: number, label = id): TimelineMarker => ({ id, time, color: "#007AFF", label });

/** Stored data frozen so any in-place sort or edit throws. */
const frozen = (items: TimelineMarker[]) => {
  items.forEach((m) => Object.freeze(m));
  return Object.freeze(items) as TimelineMarker[];
};

const labels = (flags: RulerFlag[]) => flags.map((f) => f.markers.map((m) => m.label));

/** No flag may cover another, rows stay bounded, and every marker is represented exactly once. */
const expectNothingHidden = (flags: RulerFlag[], expectedLabels: string[]) => {
  const spans = flags.map((f) => ({
    row: f.row,
    left: f.flipped ? f.x - MARKER_FLAG_WIDTH : f.x,
    right: f.flipped ? f.x : f.x + MARKER_FLAG_WIDTH,
  }));
  spans.forEach((a, i) => {
    expect(a.row).toBeLessThan(MARKER_MAX_ROWS);
    spans.slice(i + 1).forEach((b) => {
      if (a.row === b.row) expect(a.right <= b.left || b.right <= a.left).toBe(true);
    });
  });
  expect(labels(flags).flat().sort()).toEqual([...expectedLabels].sort());
};

describe("projectMarkers", () => {
  it("returns nothing for non-array stored data", () => {
    for (const bad of [undefined, null, 0, "markers", {}, { length: 2 }]) {
      expect(projectMarkers(bad)).toEqual([]);
    }
  });

  it("skips null, non-object and unusable-time entries", () => {
    const bad = [null, undefined, 3, "x", {}, { time: "10" }, { time: NaN }, { time: Infinity }, { time: -1 }];
    expect(projectMarkers([...bad, mk("ok", 1)]).map((v) => v.label)).toEqual(["ok"]);
  });

  it("sorts a copy by time and keeps the original order and references", () => {
    const stored = frozen([mk("c", 45), mk("a", 0), mk("b", 10)]);
    const views = projectMarkers(stored);
    expect(views.map((v) => v.label)).toEqual(["a", "b", "c"]);
    expect(views.map((v) => v.index)).toEqual([1, 2, 0]);
    expect(views[0].source).toBe(stored[1]);
    expect(stored.map((m) => m.id)).toEqual(["c", "a", "b"]);
  });

  it("keeps duplicate ids and times as separate rows", () => {
    const stored = frozen([mk("d", 10, "first"), mk("d", 10, "second")]);
    expect(projectMarkers(stored).map((v) => [v.index, v.label])).toEqual([[0, "first"], [1, "second"]]);
  });

  it("substitutes renderable values for a malformed color or label", () => {
    const [view] = projectMarkers([{ id: "m", time: 1, color: 5, label: { a: 1 } }]);
    expect(view.color).toBe("#FF3B30");
    expect(view.label).toBe("メモなし");
  });

  it("falls back for strings that are not colors and keeps real ones", () => {
    const colorOf = (color: string) => projectMarkers([{ ...mk("m", 1), color }])[0].color;
    for (const bad of ["", "not-a-color", "#12", "#12345", "#GGGGGG", "rgb()", "#fff;"]) {
      expect(colorOf(bad)).toBe("#FF3B30");
    }
    const palette = ["#FF3B30", "#FF9500", "#FFD60A", "#34C759", "#007AFF", "#AF52DE", "#FF2D55", "#FFFFFF"];
    for (const good of [...palette, "#fff", "#007AFF80", "rgb(0, 122, 255)", "red"]) {
      expect(colorOf(good)).toBe(good);
    }
  });
});

describe("layoutRulerMarkers", () => {
  const stored = frozen([mk("0", 0), mk("10", 10), mk("45", 45), mk("60", 60), mk("late", 61)]);

  it("places markers at 120 + time * 300 / secondsPerScreen and hides those past the end", () => {
    expect(layoutRulerMarkers(stored, 60, 300 / 30, 720).map((m) => m.x)).toEqual([120, 220, 570, 720]);
    expect(layoutRulerMarkers(stored, 60, 300 / 20, 1020).map((m) => m.x)).toEqual([120, 270, 795, 1020]);
    // The panel still manages the out-of-range marker.
    expect(projectMarkers(stored)).toHaveLength(5);
  });

  it("turns the end marker's flag inward and stacks it clear of its neighbour", () => {
    const placed = layoutRulerMarkers(stored, 60, 10, 720);
    expect(placed.map((m) => m.flipped)).toEqual([false, false, false, true]);
    expect(placed.map((m) => m.row)).toEqual([0, 0, 0, 1]);
  });

  it.each([
    { time: 0, x: 120, flipped: false },
    { time: 10, x: 220, flipped: false },
    { time: 60, x: 720, flipped: true },
  ])("summarizes the overflow of four markers at $time s without hiding a flag", ({ time, x, flipped }) => {
    const flags = layoutRulerMarkers(frozen(["A", "B", "C", "D"].map((id) => mk(id, time))), 60, 10, 720);

    expectNothingHidden(flags, ["A", "B", "C", "D"]);
    expect(labels(flags)).toEqual([["A"], ["B"], ["C", "D"]]);
    expect(flags.map((f) => [f.row, f.x, f.flipped])).toEqual([[0, x, flipped], [1, x, flipped], [2, x, flipped]]);
    const t = time.toFixed(1);
    expect(describeFlag(flags[0])).toEqual({ title: "A", time: `${t}s`, accessibilityLabel: `マーカー「A」${t}秒` });
    expect(describeFlag(flags[2])).toEqual({
      title: "2件",
      time: `${t}s`,
      accessibilityLabel: `マーカー2件: 「C」${t}秒、「D」${t}秒`,
    });
    // A single shared time needs no extra indicator.
    expect(flags.flatMap(summaryTicks)).toEqual([]);
  });

  it("compares real spans between rightward and leftward flags near the end", () => {
    const times = { start: 0, a: 48, b: 50, c: 52, d: 56, e: 60, f: 60 };
    const stored = frozen(Object.entries(times).map(([id, time]) => mk(id, time)));
    const flags = layoutRulerMarkers(stored, 60, 10, 720);

    expectNothingHidden(flags, Object.keys(times));
    expect(labels(flags)).toEqual([["start"], ["a"], ["b"], ["c", "d", "e", "f"]]);
    expect(flags.map((f) => f.row)).toEqual([0, 0, 1, 2]);
    // The summary stays at its first marker and still indicates each distinct time.
    const summary = flags[3];
    expect([summary.x, summary.flipped]).toEqual([640, true]);
    expect(describeFlag(summary).time).toBe("52.0–60.0s");
    expect(summaryTicks(summary).map((m) => m.x)).toEqual([640, 680, 720]);
  });

  it("reuses a row once a later marker clears it", () => {
    const stored = frozen([...["A", "B", "C", "D"].map((id) => mk(id, 10)), mk("next", 20)]);
    const flags = layoutRulerMarkers(stored, 60, 10, 720);
    expect(flags.map((f) => [f.row, f.markers.length])).toEqual([[0, 1], [1, 1], [2, 2], [0, 1]]);
  });

  it.each([300 / 5, 300 / 30, 300 / 120, 300 / 300])("never hides a marker of a crowded project at %s px/s", (pps) => {
    const crowded = Array.from({ length: 200 }, (_, i) => mk(`m${i}`, (i * 37) % 601 / 10));
    const shown = crowded.filter((m) => m.time <= 60).map((m) => m.label);
    expectNothingHidden(layoutRulerMarkers(frozen(crowded), 60, pps, Math.max(60 * pps, 300) + 120), shown);
  });
});

describe("appendMarker", () => {
  it("appends without touching the previous array", () => {
    const stored = frozen([mk("a", 5)]);
    const next = appendMarker(stored, mk("b", 1));
    expect(next.map((m) => m.id)).toEqual(["a", "b"]);
    expect(next[0]).toBe(stored[0]);
  });

  it("starts a new array when the previous value is not an array", () => {
    const added = mk("new", 1);
    for (const bad of [undefined, null, 7, "abc", {}]) {
      expect(appendMarker(bad, added)).toEqual([added]);
    }
  });
});

describe("addMarkersAtSelectedClips", () => {
  const clip = (id: string, timelineOffset: number, name = id): TimelineClip => ({
    id, name, timelineOffset, sourceUri: "file:///source.mp4", duration: 5,
    trimStart: 1, trimEnd: 5, speed: 2, volume: 1,
  });
  const track = (id: string, clips: TimelineClip[], type: TimelineTrack["type"] = "video"): TimelineTrack => ({
    id, clips, type, label: id, isMuted: false, isSolo: false, volume: 1, color: "#fff",
  });

  it("appends selected clip starts chronologically and breaks ties by track and clip order", () => {
    const stored = frozen([mk("late-marker", 12), mk("early-marker", 1)]);
    const tracks = [
      track("video", [clip("later", 8), clip("z", 4, "First at tie"), clip("a", 4), clip("early", 2)]),
      track("audio", [clip("z", 6), clip("across", 4)], "audio"),
    ];
    const selection = new Map([["audio", new Set(["across"])], ["video", new Set(["a", "early", "z", "later"])]]);
    const result = addMarkersAtSelectedClips(stored, tracks, selection, { color: "#fff", makeId: i => `new-${i}` });

    expect(result).toEqual({
      markers: [
        ...stored,
        { id: "new-0", time: 2, label: "early", color: "#fff" },
        { id: "new-1", time: 4, label: "First at tie", color: "#fff" },
        { id: "new-2", time: 8, label: "later", color: "#fff" },
      ],
      addedCount: 3,
      skippedExistingCount: 2,
    });
    expect(result.markers[0]).toBe(stored[0]);
    expect(result.markers[1]).toBe(stored[1]);
  });

  it("skips every start within epsilon of a stored or newly added marker", () => {
    const stored = frozen([mk("existing", 1.125)]);
    const tracks = [track("video", [clip("later", 3.25), clip("start", 3), clip("near-existing", 1)]),
      track("audio", [clip("near-new", 3.125), clip("near-existing", 1.25)], "audio")];
    const selection = new Map(tracks.map(row => [row.id, new Set(row.clips.map(item => item.id))]));
    const result = addMarkersAtSelectedClips(stored, tracks, selection, { epsilon: 0.125 });

    expect(result.addedCount).toBe(2);
    expect(result.skippedExistingCount).toBe(3);
    expect(result.markers.map(marker => marker.time)).toEqual([1.125, 3, 3.25]);
  });

  it.each([undefined, -1, NaN, Infinity])("falls back to the default epsilon for %s", epsilon => {
    const stored = frozen([mk("existing", 1)]);
    const tracks = [track("video", [clip("near", 1.04)])];
    const result = addMarkersAtSelectedClips(stored, tracks, new Map([["video", new Set(["near"])]]), { epsilon });

    expect(result).toEqual({ markers: stored, addedCount: 0, skippedExistingCount: 1 });
    expect(result.markers).toBe(stored);
  });

  it("cleans clip names and numbers unnamed markers by the valid stored count", () => {
    const stored = frozen([null, mk("existing", 0), { time: -1 }] as TimelineMarker[]);
    const tracks = [track("video", [clip("named", 2, "  Scene\u0000\n\u2028\u2029One\t"), clip("blank", 5, " \u2029\r ")])];
    const selection = new Map([["video", new Set(["named", "blank"])]]);
    const result = addMarkersAtSelectedClips(stored, tracks, selection, { color: "invalid" });

    expect(result.markers.slice(0, stored.length)).toEqual(stored);
    expect(result.markers.slice(stored.length)).toEqual([
      { id: expect.stringMatching(/^mk_\d+_0$/), label: "Scene One", time: 2, color: "#FF3B30" },
      { id: expect.stringMatching(/^mk_\d+_1$/), label: "マーカー 3", time: 5, color: "#FF3B30" },
    ]);
  });

  it.each([null, undefined, new Map(), new Map([["video", new Set(["missing"])]])])(
    "preserves the original array when selection is %j",
    selection => {
      const stored = frozen([mk("existing", 1)]);
      const result = addMarkersAtSelectedClips(stored, [track("video", [clip("actual", 2)])], selection);
      expect(result).toEqual({ markers: stored, addedCount: 0, skippedExistingCount: 0 });
      expect(result.markers).toBe(stored);
    },
  );

  it("starts a new array for malformed storage even when there are no additions", () => {
    const tracks = [track("video", [clip("clip", 2)])];
    const malformed = { time: 2 };
    expect(addMarkersAtSelectedClips(malformed, tracks, null)).toEqual({
      markers: [], addedCount: 0, skippedExistingCount: 0,
    });
    expect(addMarkersAtSelectedClips(malformed, tracks, new Map([["video", new Set(["clip"])]]), { makeId: () => "new" }))
      .toEqual({ markers: [{ id: "new", label: "clip", time: 2, color: "#FF3B30" }], addedCount: 1, skippedExistingCount: 0 });
  });
});

describe("addMarkersAtWorkArea", () => {
  const workArea = { inPoint: 0, outPoint: 5 };

  it("adds labeled markers at both endpoints with the requested color and IDs", () => {
    const stored = frozen([mk("inside", 2)]);
    const result = addMarkersAtWorkArea(stored, workArea, { color: "#fff", makeId: i => `point-${i}` });

    expect(result).toEqual({
      markers: [
        stored[0],
        { id: "point-0", time: 0, label: "イン点", color: "#fff" },
        { id: "point-1", time: 5, label: "アウト点", color: "#fff" },
      ],
      addedCount: 2,
      skippedExistingCount: 0,
    });
    expect(result.markers[0]).toBe(stored[0]);
  });

  it.each([
    [0.125, 5, "アウト点"],
    [5.125, 0, "イン点"],
  ])("skips the point near an existing marker at %s and adds the other point", (existing, time, label) => {
    const stored = frozen([mk("existing", existing)]);
    const result = addMarkersAtWorkArea(stored, workArea, { epsilon: 0.125, makeId: i => `point-${i}` });

    expect(result).toEqual({
      markers: [stored[0], { id: "point-0", time, label, color: "#FF3B30" }],
      addedCount: 1,
      skippedExistingCount: 1,
    });
  });

  it("counts both existing points and preserves the original array", () => {
    const stored = frozen([mk("out", 5), mk("in", 0)]);
    const result = addMarkersAtWorkArea(stored, workArea);

    expect(result).toEqual({ markers: stored, addedCount: 0, skippedExistingCount: 2 });
    expect(result.markers).toBe(stored);
  });

  it("skips the out point when it is within epsilon of the added in point", () => {
    const result = addMarkersAtWorkArea([], { inPoint: 0, outPoint: 0.04 });

    expect(result).toEqual({
      markers: [{ id: expect.stringMatching(/^mk_\d+_0$/), time: 0, label: "イン点", color: "#FF3B30" }],
      addedCount: 1,
      skippedExistingCount: 1,
    });
  });

  it.each([
    null, undefined,
    { inPoint: 4, outPoint: 2 },
    { inPoint: 2, outPoint: 2 },
    { inPoint: 0, outPoint: 0.01 },
    { inPoint: NaN, outPoint: 5 },
    { inPoint: 0, outPoint: Infinity },
    { inPoint: -1, outPoint: 5 },
  ])("preserves the original array for an invalid or unset work area %j", area => {
    const stored = frozen([mk("existing", 2)]);
    const result = addMarkersAtWorkArea(stored, area);

    expect(result).toEqual({ markers: stored, addedCount: 0, skippedExistingCount: 0 });
    expect(result.markers).toBe(stored);
  });
});

describe("removeMarker", () => {
  it("removes only the chosen occurrence among duplicate ids and times", () => {
    const stored = frozen([mk("d", 10, "first"), mk("d", 10, "second"), mk("d", 10, "third")]);
    const next = removeMarker(stored, stored[1], 1);
    expect(next.map((m) => m.label)).toEqual(["first", "third"]);
    expect(next[0]).toBe(stored[0]);
    expect(next[1]).toBe(stored[2]);
  });

  it("follows the element if its position changed", () => {
    const stored = frozen([mk("a", 1), mk("b", 2), mk("c", 3)]);
    const shifted = removeMarker(stored, stored[0], 0);
    expect(removeMarker(shifted, stored[2], 2).map((m) => m.id)).toEqual(["b"]);
  });

  it("is a no-op (same reference) for a stale row, even if an equal marker took its place", () => {
    const stored = frozen([mk("d", 10), mk("d", 10)]);
    const after = removeMarker(stored, stored[0], 0);
    expect(removeMarker(after, stored[0], 0)).toBe(after);
    const replaced = frozen([mk("d", 10)]);
    expect(removeMarker(replaced, stored[0], 0)).toBe(replaced);
  });
});

describe("sameMarkerTargets", () => {
  it("compares the length and ordered marker references", () => {
    const first = mk("a", 1);
    const second = mk("b", 12);

    expect(sameMarkerTargets([first, second], [first, second])).toBe(true);
    expect(sameMarkerTargets([first], [second])).toBe(false);
    expect(sameMarkerTargets([first], [{ ...first }])).toBe(false);
    expect(sameMarkerTargets([first, second], [second, first])).toBe(false);
    expect(sameMarkerTargets([first], [first, second])).toBe(false);
  });
});

describe("removeMarkersByTargets", () => {
  it("removes every occurrence of each targeted reference and preserves the other entries in order", () => {
    const first = mk("duplicate", 1);
    const equal = { ...first };
    const second = mk("second", 2);
    const malformed = [null, undefined, { time: NaN }, "legacy"] as unknown as TimelineMarker[];
    const stored = frozen([first, ...malformed, equal, second, first]);

    const result = removeMarkersByTargets(stored, [second, first, first]);

    expect(result.removedCount).toBe(3);
    expect(result.markers).toEqual([...malformed, equal]);
    [...malformed, equal].forEach((entry, index) => expect(result.markers[index]).toBe(entry));
    expect(stored).toHaveLength(8);
  });

  it("preserves the original array for empty or stale targets", () => {
    const stored = frozen([mk("a", 1)]);
    for (const targets of [[], [{ ...stored[0] }]]) {
      const result = removeMarkersByTargets(stored, targets);
      expect(result.markers).toBe(stored);
      expect(result.removedCount).toBe(0);
    }
  });

  it("preserves malformed non-array storage", () => {
    const stored = { length: 1 } as unknown as TimelineMarker[];
    const result = removeMarkersByTargets(stored, [mk("a", 1)]);
    expect(result.markers).toBe(stored);
    expect(result.removedCount).toBe(0);
  });
});

describe("findMarkerAtPlayhead", () => {
  it("returns the exact match with its original reference and index", () => {
    const stored = frozen([mk("later", 1.02), mk("exact", 1), mk("earlier", 0.98)]);
    const target = findMarkerAtPlayhead(stored, 1);
    expect(target?.source).toBe(stored[1]);
    expect(target?.index).toBe(1);
  });

  it("picks the nearest match and includes the epsilon boundary", () => {
    expect(findMarkerAtPlayhead([mk("near", 1.01), mk("far", 0.97)], 1)?.label).toBe("near");
    expect(findMarkerAtPlayhead([mk("boundary", 1.125)], 1, 0.125)?.label).toBe("boundary");
  });

  it("prefers the higher stored index when different times are equally close", () => {
    const stored = frozen([mk("right", 1.125), mk("left", 0.875)]);
    expect(findMarkerAtPlayhead(stored, 1, 0.125)?.index).toBe(1);
  });

  it("returns null when no marker is close enough", () => {
    expect(findMarkerAtPlayhead([mk("outside", 1.06)], 1)).toBeNull();
  });

  it.each([NaN, Infinity, -Infinity, -0.01])("rejects invalid playhead %s even with a zero-second marker", time => {
    expect(findMarkerAtPlayhead([mk("zero", 0)], time)).toBeNull();
  });

  it("treats a negative epsilon as zero", () => {
    expect(findMarkerAtPlayhead([mk("near", 1.01)], 1, -1)).toBeNull();
    expect(findMarkerAtPlayhead([mk("exact", 1)], 1, -1)?.label).toBe("exact");
  });

  it.each([NaN, Infinity, -Infinity])("uses the default margin for epsilon %s", epsilon => {
    expect(findMarkerAtPlayhead([mk("near", 1.04)], 1, epsilon)?.label).toBe("near");
    expect(findMarkerAtPlayhead([mk("outside", 1.06)], 1, epsilon)).toBeNull();
  });

  it("ignores malformed marker data", () => {
    const malformed = [null, { time: "0" }, { time: NaN }, { time: -1 }];
    const valid = mk("valid", 0);
    expect(findMarkerAtPlayhead({ time: 0 }, 0)).toBeNull();
    expect(findMarkerAtPlayhead(malformed, 0)).toBeNull();
    expect(findMarkerAtPlayhead([...malformed, valid], 0)?.source).toBe(valid);
  });

  it("removes only the newest marker among duplicate ids and timestamps", () => {
    const stored = frozen([mk("dup", 1, "first"), mk("elsewhere", 2), mk("dup", 1, "last")]);
    const target = findMarkerAtPlayhead(stored, 1);
    if (!target) throw new Error("Expected a marker at the playhead");
    expect(target.source).toBe(stored[2]);
    expect(removeMarker(stored, target.source, target.index)).toEqual([stored[0], stored[1]]);
  });
});

describe("nudgeMarkerAtPlayhead", () => {
  it.each([
    [1 / 30, 1.033333],
    [-1 / 30, 0.966667],
    [0.5, 1.5],
    [-0.5, 0.5],
  ])("moves by %s seconds from the marker time", (deltaSec, nextTime) => {
    const stored = frozen([mk("target", 1, "Cue")]);
    expect(nudgeMarkerAtPlayhead(stored, 1.02, deltaSec)).toEqual({
      markers: [{ ...stored[0], time: nextTime }], nudged: true, nextTime, label: "Cue",
    });
  });

  it.each([
    [0.1, -0.5, 0],
    [1.9, 0.5, 2],
  ])("clamps %s + %s to %s and stops at the boundary", (time, deltaSec, boundary) => {
    const moved = nudgeMarkerAtPlayhead([mk("edge", time)], time, deltaSec, 2);
    expect(moved.nextTime).toBe(boundary);
    expect(moved.markers[0].time).toBe(boundary);
    const stopped = nudgeMarkerAtPlayhead(moved.markers, boundary, deltaSec, 2);
    expect(stopped).toEqual({ markers: moved.markers, nudged: false, label: "edge", reason: "boundary" });
    expect(stopped.markers).toBe(moved.markers);
  });

  it("keeps a marker beyond the duration in place on a right nudge", () => {
    const stored = frozen([{ id: "m", time: 2.04, label: "m", color: "#fff" }]);
    const result = nudgeMarkerAtPlayhead(stored, 2, 1 / 30, 2);
    expect(result).toEqual({ markers: stored, nudged: false, label: "m", reason: "boundary" });
    expect(result.markers).toBe(stored);
  });

  it("keeps a marker visible and snappable at a fractional duration", () => {
    const duration = 62 / 30;
    const stored = frozen([{ id: "m", time: 2.05, label: "m", color: "#fff" }]);
    const result = nudgeMarkerAtPlayhead(stored, 2.05, 0.5, duration);
    expect(result.nudged).toBe(true);
    expect(result.nextTime).toBeLessThanOrEqual(duration);
    expect(labels(layoutRulerMarkers(result.markers, duration, 100, 1000))).toEqual([["m"]]);
    expect(markerSnapTimes(result.markers, duration)).toContain(result.nextTime);
  });

  it.each([-1, NaN, Infinity, -Infinity])("uses no upper bound for maxTime %s", maxTime => {
    expect(nudgeMarkerAtPlayhead([mk("target", 1)], 1, 0.5, maxTime).nextTime).toBe(1.5);
  });

  it("honors the supplied epsilon and leaves a miss untouched", () => {
    const stored = frozen([mk("target", 1.125)]);
    const miss = nudgeMarkerAtPlayhead(stored, 1, 0.5);
    expect(miss).toEqual({ markers: stored, nudged: false, reason: "not-found" });
    expect(miss.markers).toBe(stored);
    expect(nudgeMarkerAtPlayhead(stored, 1, 0.5, Infinity, 0.125).nextTime).toBe(1.625);
  });

  it.each([NaN, Infinity, -Infinity, 0])("rejects delta %s", deltaSec => {
    const stored = frozen([mk("target", 0)]);
    expect(nudgeMarkerAtPlayhead(stored, 0, deltaSec)).toEqual({ markers: stored, nudged: false, reason: "not-found" });
  });

  it.each([NaN, Infinity, -Infinity])("rejects playhead time %s", time => {
    const stored = frozen([mk("target", 0)]);
    expect(nudgeMarkerAtPlayhead(stored, time, 0.5)).toEqual({ markers: stored, nudged: false, reason: "not-found" });
  });

  it("preserves malformed non-array storage", () => {
    const stored = { time: 0 } as unknown as TimelineMarker[];
    const result = nudgeMarkerAtPlayhead(stored, 0, 0.5);
    expect(result).toEqual({ markers: stored, nudged: false, reason: "not-found" });
    expect(result.markers).toBe(stored);
  });

  it("skips malformed entries and changes only the chosen occurrence", () => {
    const target = mk("dup", 1);
    const stored = frozen([null, target, { time: "1" }, { time: NaN }, { time: -1 }, target] as TimelineMarker[]);
    const moved = nudgeMarkerAtPlayhead(stored, 1, 0.5);
    expect(moved.markers).not.toBe(stored);
    stored.slice(0, -1).forEach((marker, index) => expect(moved.markers[index]).toBe(marker));
    expect(moved.markers[5]).toEqual({ ...target, time: 1.5 });
    expect(stored[5]).toBe(target);
    expect(target.time).toBe(1);
  });

  it("uses the returned time for consecutive frame and coarse nudges", () => {
    const frame = nudgeMarkerAtPlayhead([mk("target", 1)], 1, 1 / 30);
    const coarse = nudgeMarkerAtPlayhead(frame.markers, frame.markers[0].time, 0.5);
    const nextFrame = nudgeMarkerAtPlayhead(coarse.markers, coarse.markers[0].time, -1 / 30);
    expect(nextFrame.nextTime).toBe(1.5);
    expect(nextFrame.markers).toEqual([mk("target", 1.5)]);
  });
});

describe("findAdjacentMarker", () => {
  const stored = frozen([mk("next", 1.06), mk("left", 0.95), mk("here", 1), mk("right", 1.05), mk("prev", 0.94)]);

  it("excludes both epsilon boundaries and keeps the stored reference and index", () => {
    expect(findAdjacentMarker(stored, 1, "prev")?.source).toBe(stored[4]);
    expect(findAdjacentMarker(stored, 1, "next")?.index).toBe(0);
    expect(findAdjacentMarker(stored, 1, "prev", 0)?.label).toBe("left");
    expect(findAdjacentMarker(stored, 1, "next", 0)?.label).toBe("right");
  });

  it("uses zero for non-finite playheads and never wraps around", () => {
    for (const time of [NaN, Infinity, -Infinity]) {
      expect(findAdjacentMarker(stored, time, "next")?.label).toBe("prev");
      expect(findAdjacentMarker(stored, time, "prev")).toBeNull();
    }
    expect(findAdjacentMarker(stored, 1.06, "next")).toBeNull();
    expect(findAdjacentMarker([null, { time: -1 }], 3, "prev")).toBeNull();
    expect(findAdjacentMarker(undefined, 0, "next")).toBeNull();
  });
});

describe("updateMarker", () => {
  it("updates just the indexed occurrence without mutating the original", () => {
    const source = mk("x", 2);
    const stored = frozen([source, mk("x", 2), source]);
    const next = updateMarker(stored, source, 2, { label: "new", color: "#fff" });
    expect(next[0]).toBe(source);
    expect(next[1]).toBe(stored[1]);
    expect(next[2]).toEqual({ ...source, label: "new", color: "#fff" });
    expect(source.label).toBe("x");
  });

  it("follows shifted references, ignores stale rows and preserves color on invalid input", () => {
    const stored = frozen([mk("x", 2)]);
    expect(updateMarker(stored, { ...stored[0] }, 0, { color: "red" })).toBe(stored);
    expect(updateMarker(stored, stored[0], 3, { label: "", color: "bad" })).toEqual([{ ...stored[0], label: "" }]);
    expect(updateMarker(stored, stored[0], 0, { color: "blue" })[0].label).toBe("x");
  });
});

describe("cycleMarkerColorAtPlayhead", () => {
  it("cycles through the default palette in order and wraps to the first color", () => {
    let markers = frozen([{ ...mk("cue", 1), color: MARKER_COLORS[0] }]);
    for (const color of [...MARKER_COLORS.slice(1), MARKER_COLORS[0]]) {
      const result = cycleMarkerColorAtPlayhead(markers, 1);
      expect(result).toEqual({
        markers: [{ ...markers[0], color }],
        changed: true,
        color,
        label: "cue",
      });
      markers = result.markers;
    }
  });

  it("matches colors case-insensitively and skips invalid palette entries", () => {
    const markers = frozen([{ ...mk("cue", 1), color: "#ff3b30" }]);
    const palette = Object.freeze(["#FF3B30", "invalid", 42, "#007AFF"]) as readonly string[];
    expect(cycleMarkerColorAtPlayhead(markers, 1, palette).markers[0].color).toBe("#007AFF");
  });

  it.each(["pink", "invalid", 7, undefined, { toLowerCase: 7 }])("starts at the first color for stored color %j", color => {
    const markers = frozen([{ ...mk("cue", 1), color } as TimelineMarker]);
    const result = cycleMarkerColorAtPlayhead(markers, 1);
    expect(result.changed).toBe(true);
    expect(result.markers[0].color).toBe(MARKER_COLORS[0]);
  });

  it("honors the playhead tolerance and returns the original array on a miss", () => {
    const markers = frozen([mk("cue", 1.125)]);
    const miss = cycleMarkerColorAtPlayhead(markers, 1);
    expect(miss).toEqual({ markers, changed: false, reason: "not-found" });
    expect(miss.markers).toBe(markers);
    expect(cycleMarkerColorAtPlayhead(markers, 1, undefined, 0.125).changed).toBe(true);
  });

  it("returns not-found for malformed non-array storage", () => {
    const markers = { time: 1 } as unknown as TimelineMarker[];
    const result = cycleMarkerColorAtPlayhead(markers, 1);
    expect(result).toEqual({ markers, changed: false, reason: "not-found" });
    expect(result.markers).toBe(markers);
  });

  it("returns empty-palette for empty or entirely invalid palettes", () => {
    const markers = frozen([mk("cue", 1)]);
    for (const palette of [[], ["invalid", "#GGG", 42] as string[]]) {
      const result = cycleMarkerColorAtPlayhead(markers, 1, palette);
      expect(result).toEqual({ markers, changed: false, reason: "empty-palette" });
      expect(result.markers).toBe(markers);
    }
  });

  it("keeps the array when its marker already has the only palette color", () => {
    const markers = frozen([mk("cue", 1)]);
    const result = cycleMarkerColorAtPlayhead(markers, 1, ["#007AFF"]);
    expect(result).toEqual({ markers, changed: false, color: "#007AFF", label: "cue" });
    expect(result.markers).toBe(markers);
  });

  it("changes only the chosen occurrence and preserves malformed siblings and frozen input", () => {
    const target = mk("cue", 1);
    const markers = frozen([target, null, { time: "1" }, mk("elsewhere", 2), target] as TimelineMarker[]);
    const result = cycleMarkerColorAtPlayhead(markers, 1, ["#007AFF", "red"]);
    expect(result.markers).not.toBe(markers);
    markers.slice(0, -1).forEach((marker, index) => expect(result.markers[index]).toBe(marker));
    expect(result.markers[4]).toEqual({ ...target, color: "red" });
    expect(markers[4]).toBe(target);
    expect(target.color).toBe("#007AFF");
  });
});

describe("filterMarkersByColor", () => {
  it("preserves order and references and handles all or absent colors", () => {
    const views = projectMarkers([mk("b", 2), { ...mk("red", 0), color: "red" }, mk("a", 1)]);
    expect(filterMarkersByColor(views, null)).toEqual(views);
    const blue = filterMarkersByColor(views, "#007AFF");
    expect(blue.map((view) => view.label)).toEqual(["a", "b"]);
    expect(blue[0]).toBe(views[1]);
    expect(filterMarkersByColor(views, "green")).toEqual([]);
  });
});

describe("deleteMarkersInWorkArea", () => {
  const area = { inPoint: 1, outPoint: 2 };

  it("removes both endpoints and their epsilon margins, keeping the original order outside", () => {
    const late = mk("late", 2 + 2e-6);
    const early = mk("early", 1 - 2e-6);
    const stored = frozen([
      late, mk("start", 1), mk("end margin", 2 + 1e-6), early,
      mk("middle", 1.5), mk("end", 2), mk("start margin", 1 - 1e-6),
    ]);
    const result = deleteMarkersInWorkArea(stored, area);
    expect(result).toEqual({ markers: [late, early], removedCount: 5 });
    expect(result.markers).not.toBe(stored);
    expect(result.markers[0]).toBe(late);
    expect(result.markers[1]).toBe(early);
  });

  it("counts repeated references and coincident markers, preserving malformed entries and outside IDs", () => {
    const shared = mk("same", 1.5);
    const kept = [mk("same", 3), null, { time: "1.5" }, mk("bad", NaN), mk("negative", -1)] as TimelineMarker[];
    const stored = frozen([shared, ...kept, mk("other", 1.5), shared]);
    const result = deleteMarkersInWorkArea(stored, area);
    expect(result.removedCount).toBe(3);
    expect(result.markers).toHaveLength(kept.length);
    kept.forEach((marker, index) => expect(result.markers[index]).toBe(marker));
  });

  it.each([
    null, undefined, { inPoint: 2, outPoint: 1 }, { inPoint: 1, outPoint: 1 },
    { inPoint: -1, outPoint: 2 }, { inPoint: NaN, outPoint: 2 }, { inPoint: 1, outPoint: NaN },
    { inPoint: -Infinity, outPoint: 2 }, { inPoint: 1, outPoint: Infinity },
  ])("rejects invalid work area %j before checking markers", workArea => {
    for (const markers of [frozen([mk("start", 1)]), frozen([])]) {
      const result = deleteMarkersInWorkArea(markers, workArea);
      expect(result).toMatchObject({ removedCount: 0, reason: "no-work-area" });
      expect(result.markers).toBe(markers);
    }
  });

  it("keeps the original reference for empty, unmatched or non-array marker data", () => {
    for (const markers of [frozen([]), frozen([mk("before", 0), mk("after", 3)]), {} as TimelineMarker[]]) {
      const result = deleteMarkersInWorkArea(markers, area);
      expect(result).toMatchObject({ removedCount: 0, reason: "no-markers" });
      expect(result.markers).toBe(markers);
    }
  });

  it("restores all removed markers in one undo after a live edit", () => {
    const markers = frozen([mk("start", 0), mk("middle", 1), mk("outside", 3)]);
    const workArea = { inPoint: 0, outPoint: 2, loop: true };
    const project: VideoProject = {
      id: "project", title: "Project", videoUri: "file:///video.mp4", thumbnailUri: null,
      duration: 30, createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 30, speed: 1,
      filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, frameLayout: "single", frameSlots: [],
      tracks: [], markers, workArea,
    };
    const start: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, past: [], future: [],
      isLoading: false, activePanel: "none", historyRevision: 0, openRevision: 1, projectsRevision: 0, lastSyncAt: null,
    };
    const result = deleteMarkersInWorkArea(markers, workArea);
    const edited = editorReducer(start, { type: "SYNC_CURRENT_PROJECT", payload: { markers: result.markers } });
    expect(edited.currentProject?.markers).toEqual([markers[2]]);
    expect(edited.currentProject?.workArea).toBe(workArea);
    expect(edited.past).toHaveLength(1);
    expect(editorReducer(edited, { type: "UNDO" }).currentProject).toBe(project);
  });
});

describe("deleteMarkersOutsideWorkArea", () => {
  const area = { inPoint: 1, outPoint: 2 };

  it("removes only markers outside the range, retaining boundaries and stored order", () => {
    const before = mk("shared-id", 0);
    const after = mk("after", 3);
    const end = mk("end", 2);
    const middle = mk("shared-id", 1.5);
    const start = mk("start", 1);
    const margin = mk("margin", 2 + 1e-6);
    const malformed = mk("bad", NaN);
    const retained = [end, middle, malformed, start, margin];
    const stored = frozen([after, end, before, middle, malformed, start, before, margin]);

    const result = deleteMarkersOutsideWorkArea(stored, area);
    expect(result.removedCount).toBe(3);
    expect(result.reason).toBeUndefined();
    expect(result.markers).toHaveLength(retained.length);
    retained.forEach((marker, index) => expect(result.markers[index]).toBe(marker));
  });

  it.each([null, undefined, { inPoint: 2, outPoint: 1 }, { inPoint: 1, outPoint: 1 },
    { inPoint: -1, outPoint: 2 }, { inPoint: NaN, outPoint: 2 }, { inPoint: 1, outPoint: Infinity },
  ])("preserves the original markers for invalid work area %j", workArea => {
    for (const markers of [frozen([mk("outside", 3)]), frozen([])]) {
      const result = deleteMarkersOutsideWorkArea(markers, workArea);
      expect(result).toMatchObject({ removedCount: 0, reason: "no-work-area" });
      expect(result.markers).toBe(markers);
    }
  });

  it("preserves the original markers when all are inside or marker data is empty or non-array", () => {
    for (const markers of [frozen([mk("start", 1), mk("middle", 1.5), mk("end", 2)]), frozen([]), {} as TimelineMarker[]]) {
      const result = deleteMarkersOutsideWorkArea(markers, area);
      expect(result).toMatchObject({ removedCount: 0, reason: "no-markers" });
      expect(result.markers).toBe(markers);
    }
  });
});

describe("clearAllMarkers", () => {
  it("clears all valid markers with a fresh array without changing the original", () => {
    const stored = frozen([mk("late", 12), mk("first", 0)]);
    const result = clearAllMarkers(stored);
    expect(result).toEqual({ markers: [], removedCount: 2 });
    expect(result.markers).not.toBe(stored);
    expect(stored).toHaveLength(2);
  });

  it("counts each projectable occurrence and clears malformed entries alongside them", () => {
    const shared = mk("same", 1);
    const stored = Object.freeze([shared, null, { time: "1" }, { time: 1 }, shared, mk("same", 1)]);
    expect(clearAllMarkers(stored)).toEqual({ markers: [], removedCount: 4 });
  });

  it("keeps the original reference for empty and wholly malformed arrays", () => {
    for (const stored of [Object.freeze([]), Object.freeze([null, { time: "1" }, mk("bad", Infinity), mk("negative", -1)])]) {
      const result = clearAllMarkers(stored);
      expect(result.removedCount).toBe(0);
      expect(result.markers).toBe(stored);
    }
  });

  it.each([undefined, null, "markers", { markers: [] }])("returns empty markers for non-array input %j", stored => {
    expect(clearAllMarkers(stored)).toEqual({ markers: [], removedCount: 0 });
  });
});

describe("filterMarkersInRange", () => {
  const views = projectMarkers([
    mk("too early", 1 - 2e-6),
    mk("start margin", 1 - 1e-6),
    mk("start", 1),
    mk("middle", 1.5),
    mk("end", 2),
    mk("end margin", 2 + 1e-6),
    mk("too late", 2 + 2e-6),
  ]);

  it("includes both boundaries and the epsilon margin, preserving view order and references", () => {
    const result = filterMarkersInRange(views, 1, 2);
    expect(result.map((view) => view.label)).toEqual(["start margin", "start", "middle", "end", "end margin"]);
    result.forEach((view, index) => expect(view).toBe(views[index + 1]));
  });

  it("allows equal bounds", () => {
    expect(filterMarkersInRange(views, 1.5, 1.5)).toEqual([views[3]]);
  });

  it.each([[NaN, 2], [1, NaN], [-Infinity, 2], [1, Infinity], [2, 1], [1 + 5e-7, 1]])(
    "returns no views for invalid bounds %s to %s",
    (start, end) => expect(filterMarkersInRange(views, start, end)).toEqual([]),
  );
});

describe("markerSnapTimes", () => {
  it("supplies move and both trim gestures with the same marker anchor", () => {
    const anchors = collectSnapAnchors([], "track", "clip", 0, [8, ...markerSnapTimes([mk("cue", 2)], 10)]);
    const clip = {
      id: "clip", name: "clip", sourceUri: "file:///clip.mp4", duration: 10,
      timelineOffset: 0, trimStart: 0, trimEnd: 4, speed: 1, volume: 1,
    };
    const gesture = { clip, anchors, pixelsPerSecond: 30 };
    expect(snapClipGesture({ ...gesture, mode: "move", dx: 59 })).toEqual({ timelineOffset: 2 });
    expect(snapClipGesture({ ...gesture, mode: "trim-left", dx: 59 })).toEqual({ timelineOffset: 2, trimStart: 2 });
    expect(snapClipGesture({ ...gesture, mode: "trim-right", dx: -59 })).toEqual({ trimEnd: 2 });
  });

  it("deduplicates exact seconds only, sorts, and includes the upper bound", () => {
    const markers = [2, NaN, -1, 1.1, 0, 1.2, 1.1, Infinity, "2"].map((time) => ({ time }));
    expect(markerSnapTimes(markers)).toEqual([0, 1.1, 1.2, 2]);
    expect(markerSnapTimes(markers, 1.2)).toEqual([0, 1.1, 1.2]);
    expect(markerSnapTimes(markers, 0)).toEqual([0]);
    expect(markerSnapTimes(null)).toEqual([]);
  });
});

describe("formatYouTubeChapters", () => {
  it("floors seconds, sanitizes labels, and formats the hour boundary", () => {
    const markers = frozen([mk("end", 3661.9), mk("intro", 0.2), mk("hour", 3600),
      mk("before", 3599.99), mk("x", 62.7, "  A\r\nB\tC\u0000D\u2028E  ")]);
    expect(formatYouTubeChapters(markers)).toEqual({
      text: "0:00 intro\n01:02 A B C D E\n59:59 before\n1:00:00 hour\n1:01:01 end",
      count: 5, warnings: [],
    });
  });

  it("keeps the earliest entry in each second and reports discarded duplicates", () => {
    const result = formatYouTubeChapters([mk("later", 10.9), mk("first", 10), mk("tie", 10)], { includeStartChapter: true });
    expect(result.text).toBe("0:00 イントロ\n00:10 first");
    expect(result.count).toBe(2);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain("00:10");
  });

  it("supports custom and omitted start chapters and never creates a phantom empty export", () => {
    const markers = [mk("part", 120, "\t ")];
    expect(formatYouTubeChapters(markers, { includeStartChapter: true, defaultStartLabel: "開始\n映像" }).text)
      .toBe("0:00 開始 映像\n02:00 メモなし");
    const result = formatYouTubeChapters(markers, { includeStartChapter: false });
    expect(result.text).toBe("02:00 メモなし");
    expect(result.count).toBe(1);
    expect(result.warnings[0]).toContain("0:00");
    expect(formatYouTubeChapters([null, { time: -1 }])).toEqual({ text: "", count: 0, warnings: [] });
  });
});
