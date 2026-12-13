import { describe, it, expect } from "vitest";
import { ownedTouchStep, releaseTravel } from "../lib/timeline-trim-gesture";

const touch = (identifier: number, pageX: number) => ({ identifier, pageX, pageY: 0 });

describe("ownedTouchStep (native ripple / roll / slip responder events)", () => {
  it("follows only the owning finger", () => {
    expect(ownedTouchStep("1", { identifier: 1, pageX: 130, touches: [touch(1, 130)], changedTouches: [touch(1, 130)] })).toEqual({
      kind: "own",
      x: 130,
    });
  });

  it("cancels when a second finger starts on the same handle while the owner holds still", () => {
    // onResponderStart / onTouchStart for finger 2: no move of the owner, no new grant
    const start = { identifier: 2, pageX: 50, touches: [touch(1, 130), touch(2, 50)], changedTouches: [touch(2, 50)] };
    expect(ownedTouchStep("1", start)).toEqual({ kind: "cancel" });
  });

  it("cancels when the second finger lifts before the owner", () => {
    const end = { identifier: 2, pageX: 50, touches: [touch(1, 130)], changedTouches: [touch(2, 50)] };
    expect(ownedTouchStep("1", end)).toEqual({ kind: "cancel" });
  });

  it("cancels on the owner's release while another finger is still down", () => {
    const release = { identifier: 1, pageX: 130, touches: [touch(2, 50)], changedTouches: [touch(1, 130)] };
    expect(ownedTouchStep("1", release)).toEqual({ kind: "cancel" });
  });

  it("reads the owner's position from changedTouches on its own release", () => {
    const release = { identifier: 1, pageX: 100, touches: [], changedTouches: [touch(1, 100)] };
    expect(ownedTouchStep("1", release)).toEqual({ kind: "own", x: 100 });
  });

  it("ignores events without the owner and without other fingers", () => {
    expect(ownedTouchStep("1", { touches: [], changedTouches: [] })).toEqual({ kind: "ignore" });
  });
});

describe("releaseTravel (web pointerup commits the release position)", () => {
  it("drag 100 → 130 then release back at 100 travels 0px, not the last move's 30px", () => {
    expect(releaseTravel(100, 130, 100)).toBe(0);
  });

  it("uses the last move when the release has no usable position", () => {
    expect(releaseTravel(100, 130, Number.NaN)).toBe(30);
    expect(releaseTravel(100, 130, undefined)).toBe(30);
  });
});

describe("ripple release back at the start writes nothing", () => {
  it("snapping off: down 100, move 130, up 100 commits no patches", async () => {
    const { beginRippleTrim, computeRippleTrim } = await import("../lib/timeline-ripple");
    const clip = { id: "a", sourceUri: "file:///a.mp4", name: "a", duration: 20, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1 };
    const tracks = [{ id: "v", type: "video" as const, label: "v", clips: [clip], isMuted: false, isSolo: false, volume: 1, color: "#000000" }];
    const started = beginRippleTrim({ tracks, trackId: "v", clipId: "a", mode: "trim-right", pixelsPerSecond: 30, snapPlayhead: null });
    if (!started.ok) throw new Error(started.reason);
    expect(computeRippleTrim(started.session, 130 - 100)).not.toBeNull(); // the preview moved
    expect(computeRippleTrim(started.session, releaseTravel(100, 130, 100))).toBeNull();
  });
});
