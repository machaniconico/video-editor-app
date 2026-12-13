import { describe, it, expect } from "vitest";
import type { TimelineMarker } from "../lib/editor-context";
import {
  appendMarker,
  describeFlag,
  layoutRulerMarkers,
  projectMarkers,
  removeMarker,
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
