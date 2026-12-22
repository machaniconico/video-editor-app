import { describe, expect, it } from "vitest";
import {
  MIN_WORK_AREA_SPAN as frame, formatWorkAreaDuration, formatWorkAreaLabel,
  normalizeWorkArea, setWorkAreaIn, setWorkAreaOut, setWorkAreaRange, shouldLoopWorkArea,
  toggleWorkAreaLoop, workAreaPlaybackStartTime, workAreaSnapTimes,
} from "../lib/work-area";

const area = { inPoint: 2, outPoint: 8, loop: true };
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
