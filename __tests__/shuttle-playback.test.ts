import { describe, expect, it } from "vitest";
import {
  advanceReverseShuttle, formatShuttleLabel, SHUTTLE_RATES, shouldResetShuttleOnPause, stepShuttleForward,
  stepShuttleReverse, stopShuttle, type ShuttleRate,
} from "../lib/shuttle-playback";

describe("shuttle state", () => {
  it("orders the supported shuttle rates", () => {
    expect(SHUTTLE_RATES).toEqual([-4, -2, -1, 0, 1, 2, 4]);
  });

  it.each<[ShuttleRate, ShuttleRate, ShuttleRate, string | null]>([
    [-4, -4, -2, "逆再生 4x"],
    [-2, -4, -1, "逆再生 2x"],
    [-1, -2, 0, "逆再生 1x"],
    [0, -1, 1, null],
    [1, 0, 2, null],
    [2, 1, 4, "早送り 2x"],
    [4, 2, 4, "早送り 4x"],
  ])("steps in both directions from %s and formats its label", (rate, reverse, forward, label) => {
    expect(stepShuttleReverse(rate)).toBe(reverse);
    expect(stepShuttleForward(rate)).toBe(forward);
    expect(formatShuttleLabel(rate)).toBe(label);
  });

  it("stops at rate zero", () => {
    expect(stopShuttle()).toBe(0);
  });

  it.each<[boolean, boolean, ShuttleRate, boolean]>([
    [true, false, 2, true],
    [true, false, 4, true],
    [true, false, 1, true],
    [false, false, 1, false],
    [true, false, -2, false],
    [true, false, 0, false],
    [true, true, 2, false],
    [false, true, 1, false],
  ])("resets on transition %s → %s at rate %s: %s", (wasPlaying, isPlaying, rate, expected) => {
    expect(shouldResetShuttleOnPause(wasPlaying, isPlaying, rate)).toBe(expected);
  });
});

describe("reverse shuttle timeline", () => {
  const bounds = { minTime: 2, maxTime: 12 };

  it.each<[ShuttleRate, number]>([[-1, 7.5], [-2, 7], [-4, 6]])(
    "moves back at rate %s", (rate, time) => {
      expect(advanceReverseShuttle(8, rate, 0.5, bounds)).toEqual({ time, stop: false });
    },
  );

  it.each([0.5, 1, 20])("stops at the lower bound after a %s second tick", delta => {
    expect(advanceReverseShuttle(3, -2, delta, bounds)).toEqual({ time: 2, stop: true });
  });

  it.each([0.5, 1, 20])("wraps to the upper bound after a %s second tick when looping", delta => {
    expect(advanceReverseShuttle(3, -2, delta, { ...bounds, loop: true })).toEqual({ time: 12, stop: false });
  });

  it.each([2, 1])("stops even with looping enabled when the upper bound is %s", maxTime => {
    expect(advanceReverseShuttle(2, -1, 0.1, { ...bounds, maxTime, loop: true })).toEqual({ time: 2, stop: true });
  });

  it.each([0, 1, 2, 4] as const)("requests a stop without moving at rate %s", rate => {
    expect(advanceReverseShuttle(3, rate, 0.1, bounds)).toEqual({ time: 3, stop: true });
    expect(advanceReverseShuttle(3, rate, NaN, bounds)).toEqual({ time: 3, stop: true });
  });

  it.each([0, -1, NaN, Infinity, -Infinity])("ignores delta %s during reverse playback", delta => {
    expect(advanceReverseShuttle(3, -1, delta, bounds)).toEqual({ time: 3, stop: false });
  });

  it.each([NaN, Infinity, -Infinity])("ignores non-finite input %s during reverse playback", value => {
    expect(advanceReverseShuttle(value, -1, 0.1, bounds)).toEqual({ time: value, stop: false });
    expect(advanceReverseShuttle(3, value as ShuttleRate, 0.1, bounds)).toEqual({ time: 3, stop: value >= 0 });
    expect(advanceReverseShuttle(3, -1, 0.1, { ...bounds, minTime: value })).toEqual({ time: 3, stop: false });
    expect(advanceReverseShuttle(3, -1, 0.1, { ...bounds, maxTime: value })).toEqual({ time: 3, stop: false });
  });
});
