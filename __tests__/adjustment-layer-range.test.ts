import { describe, expect, it } from "vitest";
import { defaultAdjustmentRange, resolveAdjustmentLayerRange } from "../lib/adjustment-layers";

describe("resolveAdjustmentLayerRange", () => {
  it("prefers an in-bounds work area over the playhead", () => {
    expect(resolveAdjustmentLayerRange({ inPoint: 4, outPoint: 6 }, 2, 10))
      .toEqual({ startTime: 4, endTime: 6 });
  });

  it.each([
    { inPoint: 8, outPoint: 15, startTime: 8, endTime: 10 },
    { inPoint: -2, outPoint: 3, startTime: 0, endTime: 3 },
  ])("clamps work area $inPoint–$outPoint to the timeline", ({ inPoint, outPoint, startTime, endTime }) => {
    expect(resolveAdjustmentLayerRange({ inPoint, outPoint }, 2, 10)).toEqual({ startTime, endTime });
  });

  it.each([
    { inPoint: 20, outPoint: 30 },
    { inPoint: -5, outPoint: -1 },
    { inPoint: 6, outPoint: 4 },
    { inPoint: 4, outPoint: 4 },
    { inPoint: NaN, outPoint: 5 },
    { inPoint: 4, outPoint: Infinity },
    null,
    undefined,
  ])("uses the default range for unusable work area %j", (workArea) => {
    expect(resolveAdjustmentLayerRange(workArea, 2, 10)).toEqual(defaultAdjustmentRange(2, 10));
  });

  it.each([0, -1, NaN, Infinity])("returns null for invalid timeline duration %s", (duration) => {
    expect(resolveAdjustmentLayerRange({ inPoint: 0, outPoint: 1 }, 0, duration)).toBeNull();
  });
});
