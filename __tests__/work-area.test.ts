import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack, TimelineWorkArea } from "../lib/editor-context";
import { EDITOR_FPS } from "../lib/editor-timing";
import { computeSelectionTimeRange } from "../lib/timeline-ruler";
import { extractWorkAreaRange, isEditableWorkArea } from "../lib/work-area-edit";
import {
  MIN_WORK_AREA_SPAN as frame, WORK_AREA_SHIFT_STEP_SEC, centerWorkAreaAtPlayhead, computeRangeMidpoint,
  formatWorkAreaDuration, formatWorkAreaLabel, moveWorkAreaEndToPlayhead,
  moveWorkAreaToPlayhead, normalizeWorkArea, resolvePlayRangeTarget, setWorkAreaAll, setWorkAreaBetweenMarkers, setWorkAreaIn,
  setWorkAreaOut, setWorkAreaRange,
  shiftWorkArea, shouldLoopWorkArea,
  toggleWorkAreaLoop, workAreaPlaybackStartTime, workAreaSnapTimes,
} from "../lib/work-area";

const area = { inPoint: 2, outPoint: 8, loop: true };

describe("computeRangeMidpoint", () => {
  it.each([
    [2, 7, 4.5],
    [-4, 6, 3],
    [2, 14, 6],
    [-4, 16, 5],
    [-5, -2, 0],
    [12, 14, 10],
    [3, 3, 3],
  ])("returns %s to %s midpoint at %s on a 10-second timeline", (startTime, endTime, expected) => {
    expect(computeRangeMidpoint({ startTime, endTime }, 10)).toBe(expected);
  });

  it.each([
    [{ inPoint: 2, outPoint: 7.25 }, 4.625],
    [{ inPoint: -3, outPoint: 6 }, 3],
    [{ inPoint: 2, outPoint: 15 }, 6],
  ])("returns the exact midpoint of normalized work area %o", (workArea, expected) => {
    const duration = 10;
    const normalized = normalizeWorkArea(workArea, duration);
    expect(normalized).toBeDefined();
    const midpoint = normalized && computeRangeMidpoint({
      startTime: normalized.inPoint,
      endTime: normalized.outPoint,
    }, duration);
    expect(midpoint).toBe(expected);
  });

  it("rejects an inverted range before clamping", () => {
    expect(computeRangeMidpoint({ startTime: -1, endTime: -2 }, 10)).toBeNull();
  });

  it.each([NaN, Infinity, -Infinity])("rejects the non-finite endpoint %s", time => {
    expect(computeRangeMidpoint({ startTime: time, endTime: 4 }, 10)).toBeNull();
    expect(computeRangeMidpoint({ startTime: 2, endTime: time }, 10)).toBeNull();
  });

  it.each([0, -1, NaN, Infinity, -Infinity])("rejects the invalid duration %s", duration => {
    expect(computeRangeMidpoint({ startTime: 2, endTime: 4 }, duration)).toBeNull();
  });

  it.each([null, undefined])("returns null when the range is %s", range => {
    expect(computeRangeMidpoint(range, 10)).toBeNull();
  });
});

describe("resolvePlayRangeTarget", () => {
  const earlier: TimelineClip = {
    id: "earlier", name: "Earlier", sourceUri: "earlier.mp4", volume: 1,
    timelineOffset: 4, trimStart: 1, trimEnd: 7, speed: 2, duration: 9,
  };
  const later: TimelineClip = { ...earlier, id: "later", timelineOffset: 8 };
  const tracks: TimelineTrack[] = [{
    id: "video", type: "video", label: "Video", clips: [later, earlier],
    isMuted: false, isSolo: false, volume: 1, color: "#000000",
  }];
  const selectionRange = computeSelectionTimeRange(tracks, new Map([["video", new Set([later.id, earlier.id])]]));

  it("prefers the normalized work area over the selection", () => {
    expect(resolvePlayRangeTarget(area, selectionRange, 12)).toEqual({ startTime: 2, source: "work-area" });
    expect(resolvePlayRangeTarget(area, selectionRange, 1)).toEqual({ startTime: 1 - frame, source: "work-area" });
    expect(resolvePlayRangeTarget(area, undefined, 10)).toEqual({ startTime: 2, source: "work-area" });
  });

  it.each([undefined, null, { inPoint: 2 }, { ...area, outPoint: NaN }])(
    "uses the earliest selected clip when the work area is missing or invalid (%j)", workArea => {
      expect(resolvePlayRangeTarget(workArea, selectionRange, 12)).toEqual({ startTime: 4, source: "clip" });
    },
  );

  it("uses the timeline offset of a single selected clip", () => {
    const range = computeSelectionTimeRange(tracks, new Map([["video", new Set([later.id])]]));
    expect(resolvePlayRangeTarget(undefined, range, 12)).toEqual({ startTime: 8, source: "clip" });
  });

  it.each([[-2, 0], [0, 0], [10, 10], [12, 10], [NaN, 0], [Infinity, 0]])(
    "sanitizes and clamps a selection start of %s to %s", (selectionStart, startTime) => {
      expect(resolvePlayRangeTarget(null, { startTime: selectionStart }, 10)).toEqual({ startTime, source: "clip" });
    },
  );

  it("returns null when neither target is available", () => {
    expect(resolvePlayRangeTarget(undefined, null, 10)).toBeNull();
    expect(resolvePlayRangeTarget({ inPoint: 2 }, undefined, 10)).toBeNull();
  });

  it.each([0, -1, NaN, Infinity])("returns null for timeline duration %s", duration => {
    expect(resolvePlayRangeTarget(area, selectionRange, duration)).toBeNull();
    expect(resolvePlayRangeTarget(null, selectionRange, duration)).toBeNull();
  });
});

describe("mark entire timeline", () => {
  it.each([10, frame])("sets the full %s-second range", duration => {
    expect(setWorkAreaAll(undefined, duration)).toStrictEqual({ inPoint: 0, outPoint: duration, loop: false });
  });

  it.each([true, false])("preserves loop=%s when replacing an existing range", loop => {
    expect(setWorkAreaAll({ ...area, loop }, 10)).toStrictEqual({ inPoint: 0, outPoint: 10, loop });
  });

  it.each([0, -1, NaN, Infinity, -Infinity, frame / 2])("rejects the duration %s", duration => {
    expect(setWorkAreaAll(area, duration)).toBeUndefined();
  });
});

describe("mark between markers", () => {
  const markers = [{ time: 6 }, { time: 2 }, { time: 4 }];

  it.each([
    [3, 2, 4],
    [1, 0, 2],
    [7, 6, 10],
    [4, 4, 6],
    [4 - 0.5e-6, 4, 6],
    [4 - 2e-6, 2, 4],
    [-1, 0, 2],
    [11, 6, 10],
  ])("marks the interval around %s as [%s, %s]", (playhead, inPoint, outPoint) => {
    expect(setWorkAreaBetweenMarkers(undefined, markers, playhead, 10))
      .toStrictEqual({ workArea: { inPoint, outPoint, loop: false } });
  });

  it.each([10, 10 - frame / 2])("falls back to the preceding interval at the terminal marker %s", time => {
    expect(setWorkAreaBetweenMarkers(undefined, [...markers, { time }, { time }], time, 10))
      .toStrictEqual({ workArea: { inPoint: 6, outPoint: time, loop: false } });
  });

  it("uses the timeline start when the only marker is at the end", () => {
    expect(setWorkAreaBetweenMarkers(undefined, [{ time: 10 }], 10, 10))
      .toStrictEqual({ workArea: { inPoint: 0, outPoint: 10, loop: false } });
  });

  it("ignores duplicate and out-of-timeline marker times", () => {
    const mixedMarkers = [...markers, { time: 4 }, { time: -1 }, { time: 11 }, { time: "5" }];
    expect(setWorkAreaBetweenMarkers(undefined, mixedMarkers, 4, 10))
      .toStrictEqual({ workArea: { inPoint: 4, outPoint: 6, loop: false } });
    expect(setWorkAreaBetweenMarkers(undefined, mixedMarkers, 8, 10))
      .toStrictEqual({ workArea: { inPoint: 6, outPoint: 10, loop: false } });
  });

  it.each([
    { invalidMarkers: undefined },
    { invalidMarkers: [] },
    { invalidMarkers: [{ time: -1 }, { time: 11 }, { time: NaN }] },
  ])(
    "reports no markers for $invalidMarkers", ({ invalidMarkers }) => {
      expect(setWorkAreaBetweenMarkers(area, invalidMarkers, 4, 10))
        .toStrictEqual({ workArea: undefined, reason: "no-markers" });
    },
  );

  it.each([[NaN, 10], [Infinity, 10], [2, 0], [2, -1], [2, NaN], [2, Infinity]])(
    "reports no markers for playhead %s and duration %s", (playhead, duration) => {
      expect(setWorkAreaBetweenMarkers(area, markers, playhead, duration))
        .toStrictEqual({ workArea: undefined, reason: "no-markers" });
    },
  );

  it("reports short intervals, including when the preceding terminal interval is also short", () => {
    expect(setWorkAreaBetweenMarkers(area, [{ time: 2 }, { time: 2 + frame / 2 }], 2, 10))
      .toStrictEqual({ workArea: undefined, reason: "too-short" });
    expect(setWorkAreaBetweenMarkers(area, [{ time: 10 - frame / 2 }, { time: 10 }], 10, 10))
      .toStrictEqual({ workArea: undefined, reason: "too-short" });
  });

  it.each([true, false])("preserves loop=%s", loop => {
    expect(setWorkAreaBetweenMarkers({ ...area, loop }, markers, 3, 10))
      .toStrictEqual({ workArea: { inPoint: 2, outPoint: 4, loop } });
  });
});

describe("timeline work area", () => {
  it.each([0, -1, NaN, Infinity])("rejects invalid duration %s", duration => {
    expect(normalizeWorkArea(area, duration)).toBeUndefined();
    expect(setWorkAreaIn(area, 2, duration)).toBeUndefined();
    expect(setWorkAreaOut(area, 8, duration)).toBeUndefined();
    expect(setWorkAreaRange(area, 2, 8, duration)).toBeUndefined();
    expect(toggleWorkAreaLoop(area, duration)).toBeUndefined();
  });

  it("rejects missing and nonfinite points", () => {
    for (const value of [undefined, null, {}, { ...area, inPoint: NaN }, { ...area, outPoint: Infinity }])
      expect(normalizeWorkArea(value, 10)).toBeUndefined();
    expect(setWorkAreaIn(area, NaN, 10)).toBeUndefined();
    expect(setWorkAreaOut(area, Infinity, 10)).toBeUndefined();
  });

  it("clamps and repairs short, equal and inverted spans", () => {
    expect(frame).toBe(1 / 30);
    expect(normalizeWorkArea({ inPoint: -1, outPoint: 20, loop: false }, 10))
      .toStrictEqual({ inPoint: 0, outPoint: 10 });
    for (const outPoint of [1, 2, 2 + frame / 2]) {
      expect(normalizeWorkArea({ ...area, outPoint }, 10)).toEqual({ ...area, outPoint: 2 + frame });
    }
    expect(normalizeWorkArea(area, 1)).toEqual({ inPoint: 1 - frame, outPoint: 1, loop: true });
    expect(normalizeWorkArea(area, frame / 2)).toEqual({ inPoint: 0, outPoint: frame / 2, loop: true });
  });

  it("sets either point independently and resets a conflicting opposite edge", () => {
    expect(setWorkAreaIn(undefined, 3, 10)).toStrictEqual({ inPoint: 3, outPoint: 10 });
    expect(setWorkAreaOut(undefined, 3, 10)).toStrictEqual({ inPoint: 0, outPoint: 3 });
    expect(setWorkAreaIn(area, 4, 10)).toEqual({ ...area, inPoint: 4 });
    expect(setWorkAreaOut(area, 4, 10)).toEqual({ ...area, outPoint: 4 });
    for (const t of [8 - frame, 9]) expect(setWorkAreaIn(area, t, 10)).toEqual({ ...area, inPoint: t, outPoint: 10 });
    for (const t of [2 + frame, 1]) expect(setWorkAreaOut(area, t, 10)).toEqual({ ...area, inPoint: 0, outPoint: t });
    expect(setWorkAreaIn(area, 10 - frame / 2, 10)).toBeUndefined();
    expect(setWorkAreaOut(area, frame / 2, 10)).toBeUndefined();
    expect(setWorkAreaIn(area, 10 - frame, 10)?.outPoint).toBe(10);
  });

  it.each([true, false])("sets the selection range and preserves loop=%s", loop => {
    expect(setWorkAreaRange({ ...area, loop }, 3, 6, 10))
      .toStrictEqual({ inPoint: 3, outPoint: 6, loop });
  });

  it("clamps the selection range and accepts a one-frame span", () => {
    expect(setWorkAreaRange(undefined, -1, 11, 10))
      .toStrictEqual({ inPoint: 0, outPoint: 10, loop: false });
    expect(setWorkAreaRange(area, 2, 2 + frame, 10))
      .toStrictEqual({ inPoint: 2, outPoint: 2 + frame, loop: true });
  });

  it.each([
    [NaN, 4, 10], [2, NaN, 10], [-Infinity, 4, 10], [2, Infinity, 10],
    [4, 2, 10], [2, 2, 10], [2, 2 + frame / 2, 10],
    [-1, frame / 2, 10], [10 - frame / 2, 11, 10], [-1, 1, frame / 2],
  ])("rejects the selection range %s–%s in a %s second timeline", (start, end, duration) => {
    expect(setWorkAreaRange(area, start, end, duration)).toBeUndefined();
  });

  it("omits disabled loop and respects both playback boundaries", () => {
    const off = toggleWorkAreaLoop(area, 10);
    expect(off).toStrictEqual({ inPoint: 2, outPoint: 8 });
    expect(toggleWorkAreaLoop(off, 10)).toEqual(area);
    expect(toggleWorkAreaLoop(undefined, 10)).toBeUndefined();
    for (const fn of [shouldLoopWorkArea, workAreaPlaybackStartTime]) {
      expect(fn(off, 9)).toBeNull();
      expect(fn(undefined, 9)).toBeNull();
      expect(fn(area, Infinity)).toBeNull();
      expect(fn(area, NaN)).toBeNull();
      expect(fn(area, 7.949)).toBeNull();
      expect(fn(area, 7.95)).toBe(2);
      expect(fn(area, 7.95, 0)).toBeNull();
      expect(fn(area, 9)).toBe(2);
    }
    expect(shouldLoopWorkArea(area, 1)).toBeNull();
    expect(workAreaPlaybackStartTime(area, 1.94)).toBe(2);
    expect(workAreaPlaybackStartTime(area, 1.95)).toBeNull();
  });

  it("limits snap anchors and formats labels", () => {
    expect(workAreaSnapTimes(undefined, 10)).toEqual([]);
    expect(workAreaSnapTimes(area, 8)).toEqual([2, 8]);
    expect(workAreaSnapTimes(area, 3)).toEqual([2]);
    expect(workAreaSnapTimes({ inPoint: -1, outPoint: Infinity }, 10)).toEqual([]);
    expect(formatWorkAreaDuration(area)).toBe("6.0秒");
    expect(formatWorkAreaLabel(area)).toBe("IN 0:02 – OUT 0:08 (6.0秒)");
  });
});

describe("shiftWorkArea", () => {
  it.each([-5, -1, 1, 5])("nudges a looped work area by %s frames", frames => {
    expect(shiftWorkArea(area, frames / EDITOR_FPS, 10)).toStrictEqual({
      workArea: {
        inPoint: (area.inPoint * EDITOR_FPS + frames) / EDITOR_FPS,
        outPoint: (area.outPoint * EDITOR_FPS + frames) / EDITOR_FPS,
        loop: true,
      },
      shifted: true,
    });
  });

  it.each([
    [-1, frame / 2, 0],
    [1, 4 - frame / 2, 4],
    [-5, 3 * frame, 0],
    [5, 4 - 3 * frame, 4],
  ])("clamps a %s-frame nudge and stops at the boundary", (frames, inPoint, clampedIn) => {
    const current = { inPoint, outPoint: inPoint + 6, loop: true };
    const delta = frames / EDITOR_FPS;
    const result = shiftWorkArea(current, delta, 10);
    expect(result).toMatchObject({ shifted: true, workArea: { outPoint: clampedIn + 6, loop: true } });
    expect(result.workArea?.inPoint).toBeCloseTo(clampedIn, 12);
    expect(shiftWorkArea(result.workArea, delta, 10)).toStrictEqual({
      workArea: result.workArea, shifted: false, reason: "boundary",
    });
  });

  it.each([-1, 1])("keeps a one-frame range on exact boundaries across repeated %s-frame nudges", direction => {
    const startFrame = 2 * EDITOR_FPS;
    let current: TimelineWorkArea | undefined = { inPoint: startFrame / EDITOR_FPS, outPoint: (startFrame + 1) / EDITOR_FPS };
    for (let step = 1; step <= EDITOR_FPS; step++) {
      const inFrame = startFrame + step * direction;
      const result = shiftWorkArea(current, direction / EDITOR_FPS, 10);
      expect(result).toStrictEqual({
        workArea: { inPoint: inFrame / EDITOR_FPS, outPoint: (inFrame + 1) / EDITOR_FPS },
        shifted: true,
      });
      current = result.workArea;
    }
  });

  it("preserves the exact shifted one-frame out point during normalization", () => {
    const { workArea } = shiftWorkArea({ inPoint: 1 / 30, outPoint: 2 / 30 }, 1, 10);
    const normalized = normalizeWorkArea(workArea, 10);
    expect(normalized?.outPoint).toBe(32 / 30);
  });

  function compoundAtOutPoint() {
    const child = {
      id: "child", name: "child", sourceUri: "file:///video.mp4", duration: 1, volume: 1,
      timelineOffset: 0, trimStart: 0, trimEnd: 1, speed: 1,
    };
    return {
      ...child, id: "group", timelineOffset: 32 / 30, compound: { label: "group", clips: [child] },
    };
  }

  it("extracts a normalized one-frame range without cutting the adjacent compound", () => {
    const { workArea } = shiftWorkArea({ inPoint: 1 / 30, outPoint: 2 / 30 }, 1, 10);
    const normalized = normalizeWorkArea(workArea, 10);
    const group = compoundAtOutPoint();
    const inside = { ...group.compound.clips[0], id: "inside", timelineOffset: 31 / 30, trimEnd: 32 / 30 - 31 / 30 };
    const result = extractWorkAreaRange([{
      id: "v", type: "video", label: "V", clips: [inside, group], volume: 1, isMuted: false, isSolo: false, color: "#fff",
    }], normalized);

    expect(result.modifiedCount).toBe(1);
    expect(result.removedCount).toBe(1);
    expect(result.tracks[0].clips).toEqual([{ ...group, timelineOffset: 31 / 30 }]);
  });

  it("extracts up to a compound clip starting exactly at the shifted out frame", () => {
    const { workArea } = shiftWorkArea({ inPoint: 0, outPoint: 2 / 30 }, 1, 10);
    const group = compoundAtOutPoint();
    const result = extractWorkAreaRange([{
      id: "v", type: "video", label: "V", clips: [group], volume: 1, isMuted: false, isSolo: false, color: "#fff",
    }], workArea);

    expect(result.modifiedCount).toBe(1);
    expect(result.tracks[0].clips).toEqual([{ ...group, timelineOffset: 1 }]);
    expect(workArea).toEqual({ inPoint: 1, outPoint: 32 / 30 });
  });

  it("keeps a one-frame range editable after two one-second shifts", () => {
    const first = shiftWorkArea({ inPoint: 0, outPoint: frame }, 1, 10);
    const second = shiftWorkArea(first.workArea, 1, 10);

    expect(first).toMatchObject({ shifted: true, workArea: { inPoint: 1 } });
    expect(isEditableWorkArea(normalizeWorkArea(first.workArea, 10))).toBe(true);
    expect(second).toMatchObject({ shifted: true, workArea: { inPoint: 2 } });
    expect(isEditableWorkArea(normalizeWorkArea(second.workArea, 10))).toBe(true);
  });

  it("shifts one second in either direction and preserves the span and loop state", () => {
    const current = Object.freeze({ inPoint: 2.25, outPoint: 7.75, loop: true });
    expect(WORK_AREA_SHIFT_STEP_SEC).toBe(1);
    expect(shiftWorkArea(current, WORK_AREA_SHIFT_STEP_SEC, 10)).toStrictEqual({
      workArea: { inPoint: 3.25, outPoint: 8.75, loop: true }, shifted: true,
    });
    expect(shiftWorkArea(current, -WORK_AREA_SHIFT_STEP_SEC, 10)).toStrictEqual({
      workArea: { inPoint: 1.25, outPoint: 6.75, loop: true }, shifted: true,
    });
    expect(shiftWorkArea({ ...current, loop: false }, 1, 10)).toStrictEqual({
      workArea: { inPoint: 3.25, outPoint: 8.75 }, shifted: true,
    });
    expect(current).toStrictEqual({ inPoint: 2.25, outPoint: 7.75, loop: true });
  });

  it.each([
    [-10, { ...area, inPoint: 0, outPoint: 6 }],
    [10, { ...area, inPoint: 4, outPoint: 10 }],
  ] as const)("clamps a shift of %s seconds and reports a boundary on the next shift", (delta, clamped) => {
    expect(shiftWorkArea(area, delta, 10)).toStrictEqual({ workArea: clamped, shifted: true });
    expect(shiftWorkArea(clamped, delta, 10)).toStrictEqual({
      workArea: clamped, shifted: false, reason: "boundary",
    });
  });

  it("keeps the out point within a fractional timeline duration", () => {
    const duration = 62 / 30;
    const result = shiftWorkArea({ inPoint: 0, outPoint: 1, loop: true }, 3, duration);
    expect(result).toStrictEqual({
      workArea: { inPoint: 32 / 30, outPoint: duration, loop: true }, shifted: true,
    });
  });

  it.each([-1, 1])("keeps a full-duration work area at the boundary for delta %s", delta => {
    const fullArea = { inPoint: 0, outPoint: 62 / 30 };
    expect(shiftWorkArea(fullArea, delta, fullArea.outPoint)).toStrictEqual({
      workArea: fullArea, shifted: false, reason: "boundary",
    });
  });

  it.each([0, NaN, Infinity, -Infinity])("rejects a shift of %s", delta => {
    const result = shiftWorkArea(area, delta, 10);
    expect(result).toMatchObject({ shifted: false, reason: "no-work-area" });
    expect(result.workArea).toBe(area);
  });
});

describe("moveWorkAreaToPlayhead", () => {
  it("preserves a one-frame range and keeps it editable at the playhead", () => {
    const moved = moveWorkAreaToPlayhead({ inPoint: 0, outPoint: 1 / 30 }, 3, 10);

    expect(moved.shifted).toBe(true);
    expect(isEditableWorkArea(normalizeWorkArea(moved.workArea, 10))).toBe(true);
    expect(moved.workArea).toEqual({ inPoint: 3, outPoint: 91 / 30 });
  });

  it.each([
    [1.25, 1.25, 7.25], [3.5, 3.5, 9.5], [-1, 0, 6], [9, 4, 10],
  ])("moves to playhead %s within the timeline while preserving the span and loop", (playhead, inPoint, outPoint) => {
    const current = Object.freeze({ ...area });
    expect(moveWorkAreaToPlayhead(current, playhead, 10)).toStrictEqual({
      workArea: { inPoint, outPoint, loop: true }, shifted: true,
    });
    expect(current).toStrictEqual(area);
  });

  it.each([2, 2 + 0.5e-6])("reports a boundary when the playhead %s is at the in point", playhead => {
    expect(moveWorkAreaToPlayhead(area, playhead, 10)).toStrictEqual({
      workArea: area, shifted: false, reason: "boundary",
    });
  });

  it.each([NaN, Infinity, -Infinity])("rejects playhead %s", playhead => {
    const result = moveWorkAreaToPlayhead(area, playhead, 10);
    expect(result).toMatchObject({ shifted: false, reason: "no-work-area" });
    expect(result.workArea).toBe(area);
  });
});

describe("centerWorkAreaAtPlayhead", () => {
  it("moves a range to the playhead midpoint while preserving its span and loop", () => {
    const current = Object.freeze({ ...area });
    expect(centerWorkAreaAtPlayhead(current, 6, 10)).toStrictEqual({
      workArea: { inPoint: 3, outPoint: 9, loop: true }, shifted: true,
    });
  });

  it.each([
    [1, { ...area, inPoint: 0, outPoint: 6 }],
    [9, { ...area, inPoint: 4, outPoint: 10 }],
  ] as const)("clamps at playhead %s and reports a boundary once clamped", (playhead, clamped) => {
    expect(centerWorkAreaAtPlayhead(area, playhead, 10)).toStrictEqual({ workArea: clamped, shifted: true });
    expect(centerWorkAreaAtPlayhead(clamped, playhead, 10)).toStrictEqual({
      workArea: clamped, shifted: false, reason: "boundary",
    });
  });

  it.each([5, 5 + 0.5e-6])("reports a boundary when the playhead %s is at the midpoint", playhead => {
    expect(centerWorkAreaAtPlayhead(area, playhead, 10)).toStrictEqual({
      workArea: area, shifted: false, reason: "boundary",
    });
  });

  it.each([NaN, Infinity, -Infinity])("rejects playhead %s", playhead => {
    const result = centerWorkAreaAtPlayhead(area, playhead, 10);
    expect(result).toMatchObject({ shifted: false, reason: "no-work-area" });
    expect(result.workArea).toBe(area);
  });
});

describe("moveWorkAreaEndToPlayhead", () => {
  it.each([7.25, 9.5])("aligns the end to playhead %s while preserving the span and loop", playhead => {
    const current = Object.freeze({ ...area });
    expect(moveWorkAreaEndToPlayhead(current, playhead, 10)).toStrictEqual({
      workArea: { inPoint: playhead - 6, outPoint: playhead, loop: true }, shifted: true,
    });
  });

  it.each([
    [1, { ...area, inPoint: 0, outPoint: 6 }],
    [11, { ...area, inPoint: 4, outPoint: 10 }],
  ] as const)("clamps at playhead %s and reports a boundary once clamped", (playhead, clamped) => {
    expect(moveWorkAreaEndToPlayhead(area, playhead, 10)).toStrictEqual({ workArea: clamped, shifted: true });
    expect(moveWorkAreaEndToPlayhead(clamped, playhead, 10)).toStrictEqual({
      workArea: clamped, shifted: false, reason: "boundary",
    });
  });

  it.each([8, 8 + 0.5e-6])("reports a boundary when playhead %s is at the out point", playhead => {
    expect(moveWorkAreaEndToPlayhead(area, playhead, 10)).toStrictEqual({
      workArea: area, shifted: false, reason: "boundary",
    });
  });

  it.each([NaN, Infinity, -Infinity])("rejects playhead %s", playhead => {
    const result = moveWorkAreaEndToPlayhead(area, playhead, 10);
    expect(result).toMatchObject({ shifted: false, reason: "no-work-area" });
    expect(result.workArea).toBe(area);
  });
});

it("rejects a work area with a genuinely undersized span", () => {
  expect(isEditableWorkArea({ inPoint: 0, outPoint: 0.01 })).toBe(false);
});

it.each([
  shiftWorkArea, moveWorkAreaToPlayhead, centerWorkAreaAtPlayhead, moveWorkAreaEndToPlayhead,
])("%s rejects missing or invalid work areas", move => {
  const invalid = { inPoint: NaN, outPoint: 8 };
  expect(move(undefined, 1, 10)).toStrictEqual({ workArea: undefined, shifted: false, reason: "no-work-area" });
  expect(move(invalid, 1, 10)).toStrictEqual({ workArea: invalid, shifted: false, reason: "no-work-area" });
  expect(move(area, 1, Infinity)).toStrictEqual({ workArea: area, shifted: false, reason: "no-work-area" });
});
