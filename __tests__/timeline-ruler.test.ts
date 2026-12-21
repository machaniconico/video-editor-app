import { describe, expect, it } from "vitest";

import {
  DEFAULT_VIEWPORT_WIDTH,
  RULER_MAX_MARKS,
  TIMELINE_LEADING,
  clampMoveOffset,
  computeCenterPlayheadScrollX,
  drawableTrimRoom,
  fitSecondsPerScreen,
  maxContentWidth,
  rulerMarkTimes,
  rulerOverscan,
  rulerTimelineDuration,
  snapStaysDrawable,
  timelineExtent,
  timelineSpan,
  type RulerQuery,
} from "../lib/timeline-ruler";
import { computeTimelineDuration, MAX_TIMELINE_SECONDS } from "../lib/timeline-seek";

/** Default zoom: 30 s per screen -> 10 units/s, marks every 5 s (50 units apart). */
const PPS = 10;
const INTERVAL = 5;

function query(over: Partial<RulerQuery> & { duration?: number }): RulerQuery {
  const duration = over.duration ?? 1000;
  const extent = timelineExtent(duration, over.pixelsPerSecond ?? PPS, maxContentWidth(2));
  return {
    scrollX: 0,
    viewportWidth: 300,
    contentWidth: extent.width + TIMELINE_LEADING,
    pixelsPerSecond: PPS,
    interval: INTERVAL,
    maxTime: extent.maxTime,
    ...over,
  };
}

const xOf = (t: number, pps = PPS) => TIMELINE_LEADING + t * pps;

describe("computeCenterPlayheadScrollX", () => {
  const params = { currentTime: 50, pixelsPerSecond: 10, viewportWidth: 400, contentWidth: 1000 };

  it("centers the playhead including the scrollable track header", () => {
    expect(computeCenterPlayheadScrollX(params)).toBe(TIMELINE_LEADING + 500 - 200);
    expect(computeCenterPlayheadScrollX({ ...params, leading: 0 })).toBe(300);
  });

  it("stays within both edges and handles a viewport wider than the content", () => {
    expect(computeCenterPlayheadScrollX({ ...params, currentTime: 1 })).toBe(0);
    expect(computeCenterPlayheadScrollX({ ...params, currentTime: 88 })).toBe(600);
    expect(computeCenterPlayheadScrollX({ ...params, contentWidth: 350 })).toBe(0);
  });

  it.each([NaN, -1, Infinity])("treats invalid geometry (%s) as zero", value => {
    expect(computeCenterPlayheadScrollX({ ...params, currentTime: value })).toBe(0);
    expect(computeCenterPlayheadScrollX({ ...params, pixelsPerSecond: value })).toBe(0);
    expect(computeCenterPlayheadScrollX({ ...params, viewportWidth: value })).toBe(620);
    expect(computeCenterPlayheadScrollX({ ...params, contentWidth: value })).toBe(0);
    expect(computeCenterPlayheadScrollX({ ...params, leading: value })).toBe(300);
  });
});

describe("fitSecondsPerScreen", () => {
  const viewport = { viewportWidth: 360, leadingWidth: TIMELINE_LEADING };

  it.each([4, 239])("fits a %s-second project across the time area", (duration) => {
    const seconds = fitSecondsPerScreen({ ...viewport, duration });
    expect(xOf(duration, 300 / seconds)).toBeCloseTo(viewport.viewportWidth);
  });

  it("accounts for trailing padding and a custom base width", () => {
    const seconds = fitSecondsPerScreen({ ...viewport, duration: 55, trailingPadding: 20, baseWidth: 400 });
    expect(seconds).toBe(100);
    expect(xOf(55, 400 / seconds)).toBe(340);
  });

  it.each([[0.2, 3], [900, 300], [Number.MAX_VALUE, 300]])("clamps a %s-second project to %s", (duration, expected) => {
    expect(fitSecondsPerScreen({ ...viewport, duration })).toBe(expected);
  });

  it.each([NaN, Infinity, 0, -1])("falls back for an invalid duration (%s)", (duration) => {
    expect(fitSecondsPerScreen({ ...viewport, duration })).toBe(30);
  });

  it.each([0, 100, 120, NaN, Infinity])("falls back when the viewport width is unusable (%s)", (viewportWidth) => {
    expect(fitSecondsPerScreen({ ...viewport, viewportWidth, duration: 60 })).toBe(30);
  });

  it("uses the zoom limit when only one layout unit is available", () => {
    expect(fitSecondsPerScreen({ ...viewport, viewportWidth: 121, duration: 2 })).toBe(300);
  });

  it("honors custom limits for both the fit and fallback", () => {
    const params = { ...viewport, minSeconds: 40, maxSeconds: 80 };
    expect(fitSecondsPerScreen({ ...params, duration: 60 })).toBe(75);
    expect(fitSecondsPerScreen({ ...params, duration: 1 })).toBe(40);
    expect(fitSecondsPerScreen({ ...params, duration: 100 })).toBe(80);
    expect(fitSecondsPerScreen({ ...params, duration: 0 })).toBe(40);
  });
});

describe("ruler marks", () => {
  it("bounds marks by the viewport, not the duration (300 units / 50-unit spacing)", () => {
    for (const duration of [20, 1000, 4_000_000, 4e9, 1e300]) {
      const times = rulerMarkTimes(query({ duration }));
      expect(times[0]).toBe(0);
      expect(times.length).toBeLessThanOrEqual(12);
      // Zero-anchored grid
      times.forEach((t, i) => expect(t).toBe(i * INTERVAL));
    }
  });

  it("stops at the project end like before for short projects", () => {
    expect(rulerMarkTimes(query({ duration: 12 }))).toEqual([0, 5, 10]);
    expect(rulerMarkTimes(query({ duration: 0 }))).toEqual([0]);
  });

  it("is bounded before the first layout (unknown viewport width)", () => {
    for (const viewportWidth of [0, NaN, -5, Infinity]) {
      const times = rulerMarkTimes(query({ duration: 4e9, viewportWidth }));
      const covered = DEFAULT_VIEWPORT_WIDTH + 2 * rulerOverscan(DEFAULT_VIEWPORT_WIDTH);
      expect(times[0]).toBe(0);
      expect(times.length).toBeLessThanOrEqual(Math.ceil(covered / (INTERVAL * PPS)) + 1);
    }
  });

  it("shows time-aligned marks for a scrolled viewport (1000 s, scrollX 1120, width 300)", () => {
    const times = rulerMarkTimes(query({ duration: 1000, scrollX: 1120 }));
    for (const t of [100, 105, 110, 115, 120, 125, 130]) expect(times).toContain(t);
    const overscan = rulerOverscan(300);
    for (const t of times) {
      expect(t % INTERVAL).toBe(0);
      expect(xOf(t)).toBeGreaterThanOrEqual(1120 - overscan);
      expect(xOf(t)).toBeLessThanOrEqual(1120 + 300 + overscan);
    }
    expect(times.length).toBeLessThanOrEqual(12);
  });

  it("follows the same viewport for a large offset (finite, far from 0)", () => {
    // A clip at offset 799_000 s makes the project 800_000 s long (8e6 units, still drawable).
    const scrollX = xOf(799_000);
    const times = rulerMarkTimes(query({ duration: 800_000, scrollX }));
    expect(times).toContain(799_000);
    expect(times).toContain(799_030);
    expect(times.length).toBeLessThanOrEqual(12);
  });

  it("recomputes for a return to the start, zoom and width changes (no stale marks)", () => {
    expect(rulerMarkTimes(query({ duration: 1000, scrollX: 0 }))[0]).toBe(0);

    // Zoom in to 15 s per screen: 20 units/s, still 5 s marks
    const zoomed = rulerMarkTimes(query({ duration: 1000, scrollX: 1120, pixelsPerSecond: 20 }));
    expect(zoomed).toContain(50);
    expect(zoomed).not.toContain(130);
    for (const t of zoomed) expect(Math.abs(xOf(t, 20) - (1120 + 150))).toBeLessThanOrEqual(150 + rulerOverscan(300));

    const wide = rulerMarkTimes(query({ duration: 1000, scrollX: 1120, viewportWidth: 1120 }));
    expect(wide).toContain(200);
    expect(wide.length).toBeLessThanOrEqual(Math.ceil((1120 + 2 * rulerOverscan(1120)) / 50) + 1);
  });

  it("clamps a stale scroll offset after the content shrank", () => {
    const times = rulerMarkTimes(query({ duration: 100, scrollX: 50_000 }));
    // Content is 1120 wide, so the furthest scroll shows its end (t = 100 at x = 1120).
    expect(times).toContain(100);
    expect(times.every((t) => t <= 100)).toBe(true);
  });

  it("matches the long scratch project (4 s at 0.0002x = 20,000 s)", () => {
    for (const viewportWidth of [430, 1120]) {
      const times = rulerMarkTimes(query({ duration: 20_000, scrollX: 6200, viewportWidth }));
      expect(times).toContain(620); // label 10:20
      expect(times.length).toBeLessThanOrEqual(200);
    }
  });

  it("stays small and safe under malformed input", () => {
    const bad: Partial<RulerQuery>[] = [
      { pixelsPerSecond: NaN },
      { pixelsPerSecond: 0 },
      { pixelsPerSecond: -10 },
      { interval: 0 },
      { interval: NaN },
      { maxTime: NaN },
      { maxTime: -1 },
      { scrollX: NaN },
      { scrollX: 1e300, contentWidth: Infinity },
      { scrollX: -1e300 },
      { pixelsPerSecond: 1e-300, maxTime: 1e300 },
      { pixelsPerSecond: 1e300 },
      { viewportWidth: 1e300, maxTime: 1e300, contentWidth: 1e300 },
    ];
    for (const over of bad) {
      const times = rulerMarkTimes(query({ duration: 1000, ...over }));
      expect(times.length).toBeLessThanOrEqual(RULER_MAX_MARKS);
      for (const t of times) expect(Number.isFinite(t)).toBe(true);
    }
  });
});

describe("timeline extent", () => {
  it("leaves ordinary projects unchanged", () => {
    expect(timelineExtent(20_000, 10, maxContentWidth(3))).toMatchObject({ width: 200_000, maxTime: 20_000, truncated: false });
    expect(timelineExtent(12, 10, maxContentWidth(3))).toMatchObject({ width: 300, maxTime: 12, truncated: false });
  });

  it("caps the laid-out width in device pixels, leading gutter included (4 s at 1e-9x)", () => {
    for (const ratio of [1, 2, 2.625, 3, 4]) {
      const limit = maxContentWidth(ratio);
      const extent = timelineExtent(4e9, 10, limit);
      expect(extent.truncated).toBe(true);
      expect((extent.width + TIMELINE_LEADING) * ratio).toBeLessThanOrEqual(2 ** 24);
      expect(extent.width + TIMELINE_LEADING).toBeLessThanOrEqual(2 ** 23);
      expect(extent.maxTime * 10).toBeLessThanOrEqual(extent.maxWidth + 1e-6);
      expect(extent.maxTime).toBeLessThan(4e9);
    }
  });

  it("falls back to the minimum width for malformed durations and zoom", () => {
    for (const duration of [NaN, -1, Infinity]) {
      expect(timelineExtent(duration, 10, maxContentWidth(2))).toMatchObject({ width: 300, maxTime: 0 });
    }
    expect(timelineExtent(100, NaN, maxContentWidth(2)).width).toBe(300);
    expect(maxContentWidth(NaN)).toBe(maxContentWidth(1));
    expect(maxContentWidth(1e300)).toBeGreaterThan(1_000_000);
  });
});

describe("ruler timeline duration", () => {
  const tracks = (speed: number, trimEnd = 4, timelineOffset = 0) => [
    { clips: [{ trimStart: 0, trimEnd, timelineOffset, speed }] },
  ];

  it("keeps an extreme slow speed unclamped, so the ruler reaches 620 s (4 s at 0.0002x)", () => {
    const duration = rulerTimelineDuration(tracks(0.0002), 4);
    expect(duration).toBeCloseTo(20_000, 6);
    expect(timelineExtent(duration, PPS, maxContentWidth(2))).toMatchObject({ width: duration * PPS, truncated: false });
    expect(rulerMarkTimes(query({ duration, scrollX: 6200 }))).toContain(620);
  });

  it("includes the offset and takes the latest end across tracks", () => {
    expect(rulerTimelineDuration([...tracks(1, 4, 3), ...tracks(0.0002, 4, 10)], 4)).toBeCloseTo(20_010, 6);
  });

  it.each([5e-324, 1e-320, 1e-9])("caps a tiny speed at the finite maximum: %s", (speed) => {
    expect(rulerTimelineDuration(tracks(speed), 4)).toBe(MAX_TIMELINE_SECONDS);
  });

  it.each([0.0625, 0.5, 1, 2, 16, 100, 0, -1, NaN, Infinity])(
    "matches the clip layout length from the playable range up, and for invalid speeds: %s",
    (speed) => {
      expect(rulerTimelineDuration(tracks(speed, 400), 4)).toBe(computeTimelineDuration(tracks(speed, 400), 4));
    },
  );

  it("falls back to the project duration when no clip ends after 0", () => {
    expect(rulerTimelineDuration([], 12)).toBe(12);
    expect(rulerTimelineDuration(tracks(5e-324, 0), 12)).toBe(12);
    expect(rulerTimelineDuration([], Infinity)).toBe(0);
  });
});

describe("timeline span", () => {
  const maxWidth = maxContentWidth(4) - TIMELINE_LEADING;

  it("is exact inside the drawable width", () => {
    expect(timelineSpan(3, 2, 10, maxWidth)).toEqual({ left: 30, width: 20, endClipped: false });
  });

  it("cuts a span running past the drawable width and flags its end", () => {
    const span = timelineSpan(0, 4e9, 10, maxWidth)!;
    expect(span).toMatchObject({ left: 0, width: maxWidth, endClipped: true });
    expect(timelineSpan(0, Infinity, 10, maxWidth)).toMatchObject({ width: maxWidth, endClipped: true });
    expect(timelineSpan(0, NaN, 10, maxWidth)).toMatchObject({ width: maxWidth, endClipped: true });
  });

  it("skips spans whose start is not drawable", () => {
    expect(timelineSpan(1e16, 4, 10, maxWidth)).toBeNull();
    expect(timelineSpan(NaN, 4, 10, maxWidth)).toBeNull();
    expect(timelineSpan(-1e16, 4, 10, maxWidth)).toBeNull();
  });
});

describe("moves and snaps at the drawable edge", () => {
  const clip = { timelineOffset: 10, trimStart: 0, trimEnd: 4, speed: 1 };

  it("leaves ordinary moves alone and stops one at the limit", () => {
    expect(clampMoveOffset(500, 838_848.8)).toBe(500);
    expect(clampMoveOffset(1e16, 838_848.8)).toBe(838_848.8);
    expect(clampMoveOffset(NaN, 838_848.8)).toBeNaN(); // unchanged, as before
  });

  it("keeps a clip moved to the limit drawable (round trip back to x)", () => {
    for (const ratio of [1, 2.625, 3, 4]) {
      const extent = timelineExtent(4e9, 10, maxContentWidth(ratio));
      const offset = clampMoveOffset(1e12, extent.maxWidth / 10);
      expect(timelineSpan(offset, 4, 10, extent.maxWidth)).not.toBeNull();
    }
  });

  it("drops snaps that put the edited edge past the limit", () => {
    expect(snapStaysDrawable("move", clip, { timelineOffset: 90 }, 100)).toBe(true);
    expect(snapStaysDrawable("move", clip, { timelineOffset: 101 }, 100)).toBe(false);
    expect(snapStaysDrawable("trim-left", clip, { trimStart: 1, timelineOffset: 101 }, 100)).toBe(false);
    expect(snapStaysDrawable("trim-right", clip, { trimEnd: 4 }, 14)).toBe(true);
    expect(snapStaysDrawable("trim-right", clip, { trimEnd: 6 }, 14)).toBe(false);
    // The end of a move may run past the limit (it is drawn cut), only the start matters.
    expect(snapStaysDrawable("move", clip, { timelineOffset: 99 }, 100)).toBe(true);
  });
});

describe("drawable trim room", () => {
  it("limits how far an edge may move later, in source seconds", () => {
    expect(drawableTrimRoom(90, 2, 100)).toBe(20);
    expect(drawableTrimRoom(110, 2, 100)).toBe(0);
    expect(drawableTrimRoom(NaN, 2, 100)).toBe(Infinity);
  });
});
