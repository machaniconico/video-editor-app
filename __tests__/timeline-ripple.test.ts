import { describe, it, expect } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import {
  applyRippleTrim,
  beginRippleTrim,
  computeRippleTrim,
  isRippleTrimCurrent,
  type RippleTrimMode,
} from "../lib/timeline-ripple";
import { trimGestureAction } from "../lib/timeline-trim-gesture";

const makeClip = (over: Partial<TimelineClip> = {}): TimelineClip => ({
  id: "a",
  sourceUri: "file:///a.mp4",
  name: "a",
  duration: 16,
  trimStart: 0,
  trimEnd: 2,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...over,
});

const makeTrack = (id: string, clips: TimelineClip[], over: Partial<TimelineTrack> = {}): TimelineTrack => ({
  id,
  type: "video",
  label: id,
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#000000",
  ...over,
});

/** A occupies 3–7 on the timeline (source 2–10 at 2x); P precedes it, B and C follow. */
const target = makeClip({ id: "a", timelineOffset: 3, trimStart: 2, trimEnd: 10, speed: 2 });
const preceding = makeClip({ id: "p" });
const followerB = makeClip({ id: "b", timelineOffset: 8 });
const followerC = makeClip({ id: "c", timelineOffset: 12 });
const mainTrack = makeTrack("v", [preceding, target, followerB, followerC]);
/** Shares the target's clip id on purpose. */
const otherTrack = makeTrack("other", [makeClip({ id: "a", timelineOffset: 6.2 })]);
const tracks = [mainTrack, otherTrack];

const begin = (
  mode: RippleTrimMode,
  {
    from = tracks,
    snapPlayhead = null,
    pixelsPerSecond = 30,
  }: { from?: TimelineTrack[]; snapPlayhead?: number | null; pixelsPerSecond?: number } = {},
) => beginRippleTrim({ tracks: from, trackId: "v", clipId: "a", mode, pixelsPerSecond, snapPlayhead });

const session = (...args: Parameters<typeof begin>) => {
  const result = begin(...args);
  if (!result.ok) throw new Error(`blocked: ${result.reason}`);
  return result.session;
};

/** Runs a whole gesture and returns the committed geometry, or null when nothing changes. */
const drag = (mode: RippleTrimMode, dx: number, options: Parameters<typeof begin>[1] = {}) => {
  const from = options.from ?? tracks;
  const s = session(mode, options);
  const patches = computeRippleTrim(s, dx);
  if (!patches) return null;
  const next = applyRippleTrim(from, s, patches)!;
  const clip = (id: string) => next[0].clips.find((c) => c.id === id)!;
  return {
    next,
    trimStart: clip("a").trimStart,
    trimEnd: clip("a").trimEnd,
    start: clip("a").timelineOffset,
    b: clip("b")?.timelineOffset,
    c: clip("c")?.timelineOffset,
  };
};

/** The main track plus a second track whose clips start at the given anchors. */
const withAnchors = (...starts: number[]) => [
  mainTrack,
  makeTrack(
    "anchors",
    starts.map((timelineOffset, i) => makeClip({ id: `x${i}`, timelineOffset, trimEnd: 20 })),
  ),
];

describe("ripple trim geometry", () => {
  it("left handle: moves source In, keeps the start fixed and pulls followers", () => {
    expect(drag("trim-left", 30)).toMatchObject({ trimStart: 4, trimEnd: 10, start: 3, b: 7, c: 11 });
  });

  it("left handle: dragging left lengthens the clip and pushes followers", () => {
    expect(drag("trim-left", -15)).toMatchObject({ trimStart: 1, trimEnd: 10, start: 3, b: 8.5, c: 12.5 });
  });

  it("right handle: moves source Out and pushes followers", () => {
    expect(drag("trim-right", 60)).toMatchObject({ trimStart: 2, trimEnd: 14, start: 3, b: 10, c: 14 });
  });

  it("right handle: dragging left shortens the clip and pulls followers", () => {
    expect(drag("trim-right", -30)).toMatchObject({ trimStart: 2, trimEnd: 8, start: 3, b: 7, c: 11 });
  });

  it("converts timeline movement to source time at slow speeds", () => {
    // 3–19 on the timeline at 0.5x; +1 timeline second is +0.5 source seconds.
    const slow = [makeTrack("v", [{ ...target, speed: 0.5 }, { ...followerB, timelineOffset: 20 }])];
    expect(drag("trim-left", 30, { from: slow })).toMatchObject({ trimStart: 2.5, start: 3, b: 19 });
  });

  it("clamps the right handle to the source end", () => {
    expect(drag("trim-right", 3000)).toMatchObject({ trimEnd: 16, b: 11, c: 15 });
  });

  it("clamps the left handle to the 0.5 timeline second minimum at 2x", () => {
    expect(drag("trim-left", 3000)).toMatchObject({ trimStart: 9, start: 3, b: 4.5, c: 8.5 });
  });

  it("clamps the left handle to the source start", () => {
    expect(drag("trim-left", -3000)).toMatchObject({ trimStart: 0, start: 3, b: 9, c: 13 });
  });

  it("clamps the right handle to the 0.5 timeline second minimum at 2x", () => {
    expect(drag("trim-right", -3000)).toMatchObject({ trimEnd: 3, b: 4.5, c: 8.5 });
  });

  it("only changes the target and the clips after it on the same track", () => {
    const { next } = drag("trim-left", 30)!;
    expect(next[0].clips[0]).toBe(preceding);
    expect(next[1]).toBe(otherTrack);
    expect(mainTrack.clips).toEqual([preceding, target, followerB, followerC]);
    expect(target.trimStart).toBe(2);
  });

  it("moves a follower that exactly touches the target and keeps it touching", () => {
    const touching = [
      makeTrack("v", [makeClip({ id: "p", trimEnd: 3 }), target, { ...followerB, timelineOffset: 7 }]),
    ];
    expect(drag("trim-left", 30, { from: touching })).toMatchObject({ b: 6 });
  });

  it("does not depend on the order of the clip array", () => {
    const shuffled = [makeTrack("v", [followerC, target, followerB, preceding])];
    expect(drag("trim-right", 60, { from: shuffled })).toMatchObject({ trimEnd: 14, b: 10, c: 14 });
  });

  it("writes nothing without movement", () => {
    expect(computeRippleTrim(session("trim-left"), 0)).toBeNull();
    expect(computeRippleTrim(session("trim-right"), Number.NaN)).toBeNull();
  });

  it("writes nothing when the edge is already at its limit", () => {
    const full = [makeTrack("v", [{ ...target, trimStart: 0, trimEnd: 16 }])];
    expect(drag("trim-left", -30, { from: full })).toBeNull();
    expect(drag("trim-right", 30, { from: full })).toBeNull();
  });
});

describe("ripple trim validation", () => {
  const blocked = (clips: TimelineClip[]) => begin("trim-left", { from: [makeTrack("v", clips)] });

  it.each([
    ["a follower starting inside the target", { ...followerB, timelineOffset: 6.9 }],
    ["an earlier clip ending inside the target", makeClip({ id: "p", trimEnd: 3.1 })],
    ["a clip covering the target", makeClip({ id: "p", trimEnd: 16 })],
    ["a clip within the target", makeClip({ id: "p", timelineOffset: 4, trimEnd: 1 })],
  ])("refuses %s", (_, other) => {
    expect(blocked([target, other])).toEqual({ ok: false, reason: "overlap" });
  });

  it.each<Partial<TimelineClip>>([
    { speed: 0 },
    { speed: Number.NaN },
    { timelineOffset: Number.NaN },
    { timelineOffset: -1 },
    { trimEnd: Number.POSITIVE_INFINITY },
    { trimStart: 5 },
    { trimStart: -1 },
  ])("refuses a track with invalid geometry %o", (over) => {
    expect(blocked([target, { ...followerB, ...over }])).toEqual({ ok: false, reason: "invalid" });
  });

  it.each<Partial<TimelineClip>>([{ duration: Number.NaN }, { duration: 9 }])(
    "refuses a target outside its source %o",
    (over) => {
      expect(blocked([{ ...target, ...over }])).toEqual({ ok: false, reason: "invalid" });
    },
  );

  it("refuses ambiguous or missing identities", () => {
    const invalid = { ok: false, reason: "invalid" };
    expect(blocked([target, { ...followerB, id: "a" }])).toEqual(invalid);
    expect(blocked([target, followerB, { ...followerC, id: "b" }])).toEqual(invalid);
    expect(blocked([followerB])).toEqual(invalid);
    expect(begin("trim-left", { from: [mainTrack, makeTrack("v", [])] })).toEqual(invalid);
  });

  it("ignores overlaps and invalid clips on other tracks", () => {
    const messy = makeTrack("other", [makeClip({ timelineOffset: 4 }), makeClip({ speed: 0 })]);
    expect(begin("trim-left", { from: [mainTrack, messy] }).ok).toBe(true);
  });
});

describe("ripple trim numeric limits", () => {
  it.each([
    [
      "a follower 0.5us inside the target",
      [makeClip({ trimEnd: 4 }), makeClip({ id: "b", timelineOffset: 3.9999995, trimEnd: 4 })],
    ],
    [
      "an earlier clip ending 0.5us inside the target",
      [makeClip({ timelineOffset: 1, trimEnd: 4 }), makeClip({ id: "p", trimEnd: 1.0000005 })],
    ],
  ])("treats %s as an overlap", (_, clips) => {
    expect(begin("trim-right", { from: [makeTrack("v", clips)] })).toEqual({ ok: false, reason: "overlap" });
  });

  it("treats rounding noise at a shared boundary as touching", () => {
    // 1.1 + 2.2 is 3.3000000000000003.
    const after = [
      makeTrack("v", [makeClip({ timelineOffset: 1.1, trimEnd: 2.2 }), makeClip({ id: "b", timelineOffset: 3.3 })]),
    ];
    expect(drag("trim-right", 30, { from: after })!.b).toBeCloseTo(4.3, 12);

    const before = [
      makeTrack("v", [makeClip({ id: "p", timelineOffset: 1.1, trimEnd: 2.2 }), makeClip({ timelineOffset: 3.3 })]),
    ];
    expect(begin("trim-right", { from: before }).ok).toBe(true);
  });

  it.each<RippleTrimMode>(["trim-left", "trim-right"])("keeps clips exactly touching across repeated %s", (mode) => {
    let current = [
      makeTrack("v", [
        makeClip({ timelineOffset: 0.1, trimStart: 2, trimEnd: 6.3, speed: 3 }),
        makeClip({ id: "b", timelineOffset: 0.1 + (6.3 - 2) / 3 }),
      ]),
    ];
    for (const dx of [7, -3, 11, -13, 5, 17]) {
      const s = session(mode, { from: current });
      current = applyRippleTrim(current, s, computeRippleTrim(s, dx)!)!;
      const [a, b] = current[0].clips;
      expect(b.timelineOffset).toBe(a.timelineOffset + (a.trimEnd - a.trimStart) / a.speed);
    }
  });

  it.each([
    ["the target", [makeClip({ timelineOffset: 3, trimEnd: 0.5, speed: 1e308 })]],
    [
      "a follower",
      [makeClip(), makeClip({ id: "b", timelineOffset: 3, trimEnd: 0.5, speed: 1e308 })],
    ],
  ])("refuses a span that rounds away to nothing on %s", (_, clips) => {
    expect(begin("trim-right", { from: [makeTrack("v", clips)] })).toEqual({ ok: false, reason: "invalid" });
  });

  // 0.5 source seconds at this speed last 5e307 timeline seconds, near the largest number.
  const huge = makeClip({ trimEnd: 0.5, speed: 1e-308 });
  const hugeFollower = { ...huge, id: "b", timelineOffset: 6e307 };

  it.each([
    ["the pointer travel", 0.01, 1e308],
    ["the target's end", 1, 1.7e308],
    ["a follower's start", 1, 1.2e308],
    ["a follower's end", 1, 0.9e308],
  ])("writes nothing when %s overflows", (_, pixelsPerSecond, dx) => {
    const from = [makeTrack("v", [huge, hugeFollower])];
    expect(computeRippleTrim(session("trim-right", { from, pixelsPerSecond }), dx)).toBeNull();
  });

  it("does not let the clamp hide an overflowed drag", () => {
    expect(computeRippleTrim(session("trim-right", { pixelsPerSecond: 0.01 }), 1e308)).toBeNull();
    expect(computeRippleTrim(session("trim-left", { pixelsPerSecond: 0.01 }), -1e308)).toBeNull();
  });

  it("still clamps a very large finite drag", () => {
    expect(drag("trim-right", 1e300)).toMatchObject({ trimEnd: 16, b: 11, c: 15 });
    expect(drag("trim-left", -1e300)).toMatchObject({ trimStart: 0, b: 9, c: 13 });
  });
});

describe("ripple trim precision", () => {
  it("keeps the minimum duration when a right trim at 2**51 rounds inward", () => {
    const boundary = 2 ** 51;
    const clip = makeClip({ trimStart: boundary - 0.25, trimEnd: boundary + 2, duration: boundary + 10 });
    const from = [makeTrack("v", [clip])];
    const result = drag("trim-right", -256, { from, pixelsPerSecond: 64 })!;
    expect((result.trimEnd - clip.trimStart) / clip.speed).toBeGreaterThanOrEqual(0.5);
    expect(result).toMatchObject({ start: 0, trimStart: clip.trimStart, trimEnd: boundary + 0.5 });
  });

  it("steps the left trim toward the source start when its minimum span rounds away", () => {
    const boundary = 2 ** 52;
    const clip = makeClip({ trimStart: boundary, trimEnd: boundary + 2, duration: boundary + 10 });
    const from = [makeTrack("v", [clip])];
    const result = drag("trim-left", 256, { from, pixelsPerSecond: 64 })!;
    expect(result).toMatchObject({ start: 0, trimStart: boundary + 1, trimEnd: clip.trimEnd });
  });

  /** A single clip occupying 0–4, with room in its source to grow. */
  const solo = makeClip({ trimEnd: 4, duration: 20 });
  const long = { duration: 864000, trimEnd: 864000 };

  it.each([
    ["a very long follower", [solo, makeClip({ ...long, id: "b", timelineOffset: 3.9999999995 })]],
    ["an earlier clip", [makeClip({ ...long, timelineOffset: 1 }), makeClip({ id: "p", trimEnd: 1.0000000005 })]],
  ])("does not let source length hide a 0.5ns overlap with %s", (_, clips) => {
    expect(begin("trim-right", { from: [makeTrack("v", clips)] })).toEqual({ ok: false, reason: "overlap" });
  });

  it("treats 0.1 + 0.2 meeting 0.3 as touching", () => {
    const clips = [makeClip({ timelineOffset: 0.1, trimEnd: 0.2 }), makeClip({ id: "b", timelineOffset: 0.3 })];
    expect(begin("trim-right", { from: [makeTrack("v", clips)] }).ok).toBe(true);
  });

  /** Occupies 0–4 on the timeline, far into its source. */
  const deep = makeClip({ duration: 864020, trimStart: 864000, trimEnd: 864004 });

  it("does not let a late source position hide a 0.5ns overlap", () => {
    const clips = [deep, makeClip({ id: "b", timelineOffset: 3.9999999995, trimEnd: 4 })];
    expect(begin("trim-right", { from: [makeTrack("v", clips)] })).toEqual({ ok: false, reason: "overlap" });
  });

  it("does not let a late source position stretch the snap threshold", () => {
    const from = [makeTrack("v", [deep])];
    expect(drag("trim-right", 64, { from, pixelsPerSecond: 64, snapPlayhead: 5.1250000005 })!.trimEnd).toBe(864005);
  });

  it.each<RippleTrimMode>(["trim-left", "trim-right"])("refuses %s on a trim just past the source end", (mode) => {
    const from = [makeTrack("v", [makeClip({ duration: 4, trimEnd: 4.0000005 })])];
    expect(begin(mode, { from })).toEqual({ ok: false, reason: "invalid" });
  });

  it("accepts a trim that ends exactly at the source end", () => {
    const from = [makeTrack("v", [makeClip({ duration: 4, trimEnd: 4 })])];
    expect(drag("trim-right", -30, { from })!.trimEnd).toBe(3);
  });

  it.each([
    // [pixelsPerSecond, playhead, expected end after dragging one second right from 4]
    [64, 5.125, 5.125],
    [64, 5.1250000005, 5],
    [64, 4.875, 4.875],
    [64, 4.8749999995, 5],
    [8, 5.25, 5.25],
    [8, 5.2500000005, 5],
  ])("at %d px/s with the playhead at %d, ends at %d", (pixelsPerSecond, snapPlayhead, expected) => {
    const from = [makeTrack("v", [solo])];
    expect(drag("trim-right", pixelsPerSecond, { from, pixelsPerSecond, snapPlayhead })!.trimEnd).toBe(expected);
  });

  it("includes a decimal boundary that is only over by rounding", () => {
    // Threshold 0.1s; 1.1 - 1 is 0.10000000000000009.
    const from = [makeTrack("v", [makeClip({ trimEnd: 0.5 })])];
    expect(drag("trim-right", 40, { from, pixelsPerSecond: 80, snapPlayhead: 1.1 })!.trimEnd).toBe(1.1);
  });

  it("treats distances that differ only by rounding as a tie", () => {
    // Proposed end 5.9, between 5.8 and 6.
    const result = drag("trim-left", 33, { from: withAnchors(6, 5.8), snapPlayhead: 0 })!;
    expect(result.trimStart).toBeCloseTo(4.4, 12);
  });

  it("prefers a later anchor that is measurably nearer", () => {
    const result = drag("trim-left", 30, { from: withAnchors(5.9, 6.0999999995), snapPlayhead: 0 })!;
    expect(result.trimStart).toBeCloseTo(3.800000001, 11);
  });

  it("skips an anchor just past the source end for a farther reachable one", () => {
    const from = [
      makeTrack("v", [makeClip({ trimEnd: 4, duration: 5 })]),
      makeTrack("x", [makeClip({ id: "x", timelineOffset: 4.9375 })]),
    ];
    const result = drag("trim-right", 128, { from, pixelsPerSecond: 64, snapPlayhead: 5.0000000005 })!;
    expect(result.trimEnd).toBe(4.9375);
  });

  it("does not let an anchor the rounded source edge cannot land on mask a reachable one", () => {
    // Source times near 2**48 are 1/16s apart, so an end at 1.01s can only be written as 1s.
    const B = 2 ** 48;
    const from = [
      makeTrack("v", [makeClip({ duration: B + 10, trimStart: B, trimEnd: B + 0.5, timelineOffset: 0, speed: 1 })]),
      makeTrack("x", [makeClip({ id: "x", timelineOffset: 1.0625 })]),
    ];
    const result = drag("trim-right", 16, { from, pixelsPerSecond: 32, snapPlayhead: 1.01 })!;
    expect(result.trimEnd).toBe(B + 1.0625);
  });

  it("rejects an unreachable playhead at a late source Out before ranking it against a reachable edge", () => {
    // The right end can reach timeline 5 at most (source Out limit 864005). The playhead
    // 0.5ns past it is only within source-magnitude rounding, so it must not win the ranking.
    const from = [
      makeTrack("v", [makeClip({ duration: 864005, trimStart: 864000, trimEnd: 864004 })]),
      makeTrack("x", [makeClip({ id: "x", timelineOffset: 4.9375 })]),
    ];
    const result = drag("trim-right", 128, { from, pixelsPerSecond: 64, snapPlayhead: 5.0000000005 })!;
    expect(result.trimEnd).toBe(864004.9375);
  });

  it("keeps touching followers touching after a very large shift", () => {
    const from = [
      makeTrack("v", [
        makeClip({ trimEnd: 1000.3, duration: 2000 }),
        makeClip({ id: "b", timelineOffset: 1000.3, trimEnd: 0.7 }),
        makeClip({ id: "c", timelineOffset: 1000.3 + 0.7 }),
      ]),
    ];
    const { next, b, c } = drag("trim-right", -1e6, { from })!;
    expect(b).toBe(0.5);
    expect(c).toBe(0.5 + 0.7);
    const again = beginRippleTrim({
      tracks: next,
      trackId: "v",
      clipId: "b",
      mode: "trim-right",
      pixelsPerSecond: 30,
      snapPlayhead: null,
    });
    expect(again.ok).toBe(true);
  });
});

describe("ripple trim after a split", () => {
  /** The same expressions, in the same order, as Split in the timeline. */
  const split = (clip: TimelineClip, cut: number) => {
    const sourceAtCut = clip.trimStart + (cut - clip.timelineOffset) * clip.speed;
    return [
      { ...clip, id: "a", trimEnd: sourceAtCut },
      { ...clip, id: "b", trimStart: sourceAtCut, timelineOffset: cut },
    ];
  };
  const [left, right] = split(makeClip({ duration: 150, trimStart: 100, trimEnd: 110 }), 3.4);
  const leftEnd = left.trimEnd - left.trimStart;

  const beginOn = (clips: TimelineClip[], clipId: string, mode: RippleTrimMode = "trim-right") =>
    beginRippleTrim({
      tracks: [makeTrack("v", clips)],
      trackId: "v",
      clipId,
      mode,
      pixelsPerSecond: 30,
      snapPlayhead: null,
    });

  const edit = (clipId: string, mode: RippleTrimMode, dx: number) => {
    const result = beginOn([left, right], clipId, mode);
    if (!result.ok) throw new Error(`blocked: ${result.reason}`);
    const patches = computeRippleTrim(result.session, dx)!;
    return applyRippleTrim([makeTrack("v", [left, right])], result.session, patches)![0].clips;
  };

  it("has a rounding overhang at the cut", () => {
    expect(leftEnd).toBeGreaterThan(right.timelineOffset);
  });

  it.each<[string, RippleTrimMode, number]>([
    ["a", "trim-left", 30],
    ["a", "trim-right", -30],
    ["b", "trim-left", 30],
    ["b", "trim-left", -30],
    ["b", "trim-right", -30],
  ])("keeps both sides editable after %s %s by %d px", (clipId, mode, dx) => {
    const edited = edit(clipId, mode, dx);
    expect(beginOn(edited, "a").ok).toBe(true);
    expect(beginOn(edited, "b").ok).toBe(true);
  });

  it("moves the later side with a trim of the earlier one", () => {
    const [a, b] = edit("a", "trim-right", -30);
    expect(b.timelineOffset).toBe(a.trimEnd - a.trimStart);
  });

  it("settles the later side onto the cut when its In moves", () => {
    const [a, b] = edit("b", "trim-left", 30);
    expect(a).toEqual(left);
    expect(b.timelineOffset).toBe(leftEnd);
    expect(b.trimStart).toBeCloseTo(104.4, 12);
  });

  it.each<[string, Partial<TimelineClip>]>([
    ["comes from another source", { sourceUri: "file:///other.mp4" }],
    ["has another speed", { speed: 2 }],
    ["does not share the source boundary", { trimStart: 104 }],
    ["starts 0.5ns early", { timelineOffset: 3.3999999995 }],
  ])("refuses an overlap when the later clip %s", (_, over) => {
    const clips = [left, { ...right, ...over }];
    expect(beginOn(clips, "a")).toEqual({ ok: false, reason: "overlap" });
    expect(beginOn(clips, "b")).toEqual({ ok: false, reason: "overlap" });
  });

  it("refuses a 0.5ns overlap between sides that share a late source boundary", () => {
    const clips = [
      makeClip({ duration: 864020, trimStart: 864000, trimEnd: 864004 }),
      makeClip({ id: "b", duration: 864020, trimStart: 864004, trimEnd: 864008, timelineOffset: 3.9999999995 }),
    ];
    expect(beginOn(clips, "a")).toEqual({ ok: false, reason: "overlap" });
  });

  describe("when a clip is relinked during the gesture", () => {
    const relink = (clip: TimelineClip, sourceUri = "file:///other.mp4") => ({ ...clip, sourceUri });
    const started = (clips: TimelineClip[], clipId = "a") => {
      const result = beginOn(clips, clipId);
      if (!result.ok) throw new Error(`blocked: ${result.reason}`);
      return result.session;
    };

    it("cancels when the later side of the cut no longer shares the source", () => {
      const s = started([left, right]);
      const patches = computeRippleTrim(s, -30)!;
      expect(patches).not.toBeNull();
      const latest = [makeTrack("v", [left, relink(right)])];
      // A fresh gesture on the latest tracks is refused, so the running one must be too.
      expect(beginOn(latest[0].clips, "a")).toEqual({ ok: false, reason: "overlap" });
      expect(isRippleTrimCurrent(latest, s)).toBe(false);
      expect(applyRippleTrim(latest, s, patches)).toBeNull();
    });

    it("cancels when the target is relinked, even together with the other side of the cut", () => {
      const s = started([left, right]);
      const patches = computeRippleTrim(s, -30)!;
      const latest = [makeTrack("v", [relink(left), relink(right)])];
      // A fresh gesture would be allowed, but the running one was started on the original media.
      expect(beginOn(latest[0].clips, "a").ok).toBe(true);
      expect(isRippleTrimCurrent(latest, s)).toBe(false);
      expect(applyRippleTrim(latest, s, patches)).toBeNull();
    });

    /** T is followed by B and C, the two sides of a cut whose rounding only Split explains. */
    const lead = makeClip({ id: "a", sourceUri: "file:///lead.mp4", trimEnd: 1 });
    const [cutB, cutC] = split(makeClip({ duration: 150, trimStart: 100, trimEnd: 110, timelineOffset: 1 }), 4.4);
    const chain = [lead, { ...cutB, id: "b" }, { ...cutC, id: "c" }];

    it("cancels when a relink changes how one follower is placed after another", () => {
      const s = started(chain);
      const patches = computeRippleTrim(s, 30)!;
      const latest = [makeTrack("v", [chain[0], chain[1], relink(chain[2])])];
      // Both followers still follow, but C would now keep its gap instead of touching B.
      const fresh = computeRippleTrim(started(latest[0].clips), 30)!;
      expect(fresh.get("c")).not.toEqual(patches.get("c"));
      expect(isRippleTrimCurrent(latest, s)).toBe(false);
      expect(applyRippleTrim(latest, s, patches)).toBeNull();
    });

    it("cancels when the earlier follower of the cut is relinked alone", () => {
      const s = started(chain);
      const latest = [makeTrack("v", [chain[0], relink(chain[1]), chain[2]])];
      expect(isRippleTrimCurrent(latest, s)).toBe(false);
    });

    it("keeps the gesture when a relink leaves every placement the same", () => {
      const s = started(chain);
      const patches = computeRippleTrim(s, 30)!;
      const latest = [makeTrack("v", [chain[0], relink(chain[1]), relink(chain[2])])];
      expect(isRippleTrimCurrent(latest, s)).toBe(true);
      const next = applyRippleTrim(latest, s, patches)![0].clips;
      expect(next.map((c) => c.timelineOffset)).toEqual([
        0,
        patches.get("b")!.timelineOffset,
        patches.get("c")!.timelineOffset,
      ]);
      expect(next[2].sourceUri).toBe("file:///other.mp4");
    });
  });
});

describe("ripple trim staleness", () => {
  const s = session("trim-left");
  const patches = computeRippleTrim(s, 30)!;
  const editMain = (edit: (clips: TimelineClip[]) => TimelineClip[]) => [
    { ...mainTrack, clips: edit(mainTrack.clips) },
    otherTrack,
  ];
  const editClip = (id: string, over: Partial<TimelineClip>) =>
    editMain((clips) => clips.map((c) => (c.id === id ? { ...c, ...over } : c)));

  it.each([
    ["a follower moved", editClip("b", { timelineOffset: 9 })],
    ["an earlier clip retimed", editClip("p", { speed: 2 })],
    ["the target trimmed", editClip("a", { trimEnd: 9 })],
    ["the target source replaced", editClip("a", { sourceUri: "file:///new.mp4" })],
    ["the target duration changed", editClip("a", { duration: 20 })],
    ["the target removed", editMain((clips) => clips.filter((c) => c.id !== "a"))],
    ["a clip added", editMain((clips) => [...clips, makeClip({ id: "d", timelineOffset: 20 })])],
    ["a clip replaced by a duplicate id", editClip("c", { id: "b", timelineOffset: 8 })],
    ["the track removed", [otherTrack]],
  ])("cancels when %s", (_, latest) => {
    expect(isRippleTrimCurrent(latest, s)).toBe(false);
    expect(applyRippleTrim(latest, s, patches)).toBeNull();
  });

  it("keeps unrelated updates made during the gesture", () => {
    const latest = [
      { ...mainTrack, volume: 0.3, clips: [followerC, preceding, target, { ...followerB, volume: 0.5 }] },
      { ...otherTrack, clips: [makeClip({ timelineOffset: 15 })] },
    ];
    const next = applyRippleTrim(latest, s, patches)!;
    expect(next[0].volume).toBe(0.3);
    expect(next[0].clips.find((c) => c.id === "b")).toMatchObject({ volume: 0.5, timelineOffset: 7 });
    expect(next[1]).toBe(latest[1]);
  });

  it("keeps the gesture when clips placed without a Split boundary are relinked", () => {
    const latest = editMain((clips) =>
      clips.map((c) => (c.id === "a" ? c : { ...c, sourceUri: `file:///${c.id}-relinked.mp4` })),
    );
    expect(isRippleTrimCurrent(latest, s)).toBe(true);
    const next = applyRippleTrim(latest, s, patches)!;
    expect(next[0].clips.find((c) => c.id === "b")).toMatchObject({
      sourceUri: "file:///b-relinked.mp4",
      timelineOffset: 7,
    });
  });
});

describe("ripple trim snapping", () => {
  it("snaps the right end to another track's clip while using the left handle", () => {
    const result = drag("trim-left", 30, { snapPlayhead: 0 })!;
    expect(result.trimStart).toBeCloseTo(3.6);
    expect(result.start).toBe(3);
    expect(result.b).toBeCloseTo(7.2);
    expect(result.c).toBeCloseTo(11.2);
  });

  it("snaps the right end while using the right handle", () => {
    // Proposed end 8.1; the other clip ends at 8.2.
    const result = drag("trim-right", 33, { snapPlayhead: 0 })!;
    expect(result.trimEnd).toBeCloseTo(12.4);
    expect(result.b).toBeCloseTo(9.2);
  });

  it("snaps to the frozen playhead", () => {
    expect(drag("trim-left", 30, { from: [mainTrack], snapPlayhead: 6.125 })).toMatchObject({
      trimStart: 3.75,
      b: 7.125,
    });
  });

  it("excludes the target and its followers", () => {
    // Near follower B's start (8), then near the target's own end (7).
    expect(drag("trim-right", 28.5, { from: [mainTrack], snapPlayhead: 0 })!.trimEnd).toBeCloseTo(11.9);
    expect(drag("trim-left", 3, { from: [mainTrack], snapPlayhead: 0 })!.trimStart).toBeCloseTo(2.2);
  });

  it("excludes hidden tracks", () => {
    const hidden = [mainTrack, { ...otherTrack, isHidden: true }];
    expect(drag("trim-left", 30, { from: hidden, snapPlayhead: 0 })!.trimStart).toBe(4);
  });

  it("does not snap when snapping is off", () => {
    expect(drag("trim-left", 30)!.trimStart).toBe(4);
  });

  it.each([
    [[5.875, 6.125]],
    [[6.125, 5.875]],
  ])("prefers the earlier of two equally near anchors %o", (starts) => {
    expect(drag("trim-left", 30, { from: withAnchors(...starts), snapPlayhead: 0 })!.trimStart).toBe(4.25);
  });

  it("takes the nearest anchor the source can reach", () => {
    // The right end stops at 10, so 10.05 is nearer but unreachable.
    const right = drag("trim-right", 3000, { from: withAnchors(10.05, 9.85), snapPlayhead: 0 })!;
    expect(right.trimEnd).toBeCloseTo(15.7);
    // The left handle cannot move the end earlier than 3.5.
    const left = drag("trim-left", 3000, { from: withAnchors(3.45, 3.6), snapPlayhead: 0 })!;
    expect(left.trimStart).toBeCloseTo(8.8);
  });

  it.each([
    // [pixelsPerSecond, anchor distance that snaps, distance that does not]
    [64, 0.125, 0.126], // 8px
    [8, 0.25, 0.251], // capped at 0.25s
  ])("uses an inclusive min(8px, 0.25s) at %d px/s", (pixelsPerSecond, inside, outside) => {
    const to = (distance: number) =>
      drag("trim-right", pixelsPerSecond, { from: [mainTrack], pixelsPerSecond, snapPlayhead: 8 + distance })!;
    expect(to(inside).trimEnd).toBeCloseTo(12 + inside * 2);
    expect(to(outside).trimEnd).toBe(12);
  });

  it("does not snap without movement", () => {
    expect(computeRippleTrim(session("trim-left", { snapPlayhead: 7.1 }), 0)).toBeNull();
  });
});

describe("Astra review regressions", () => {
  it("Astra#1: ranks only snap anchors the float64 source edge can actually land on", () => {
    const B = 2 ** 48; // source times here are 0.0625s apart
    const tracks = [
      makeTrack("main", [makeClip({ id: "a", timelineOffset: 0, trimStart: B, trimEnd: B + 0.5, duration: B + 10 })]),
      makeTrack("other", [makeClip({ id: "x", timelineOffset: 1.0625, trimEnd: 1 })]),
    ];
    // Playhead 1.01 is nearer the proposed end (1s), but B + 1.01 rounds to B + 1.
    const started = beginRippleTrim({ tracks, trackId: "main", clipId: "a", mode: "trim-right", pixelsPerSecond: 64, snapPlayhead: 1.01 });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const patches = computeRippleTrim(started.session, 32)!;
    expect(patches).not.toBeNull();
    const trimEnd = patches.get("a")!.trimEnd!;
    expect(trimEnd).toBe(B + 1.0625);
    expect(0 + (trimEnd - B)).toBe(1.0625);
  });

  it("Astra#5: a malformed persisted speedCurve does not throw", () => {
    for (const speedCurve of [{ points: [null] }, { name: "constant", points: [{ position: Number.NaN, speed: 1 }] }, "fast", { points: {} }]) {
      const tracks = [makeTrack("main", [makeClip({ id: "a", speedCurve: speedCurve as never }), makeClip({ id: "b", timelineOffset: 2, speedCurve: speedCurve as never })])];
      expect(() => {
        const started = beginRippleTrim({ tracks, trackId: "main", clipId: "a", mode: "trim-right", pixelsPerSecond: 64, snapPlayhead: 0 });
        if (started.ok) computeRippleTrim(started.session, 32);
      }).not.toThrow();
    }
  });

  describe("gesture session", () => {
    const owner = (lastX: number) => ({ id: "1", startX: 100, lastX });
    const touch = (identifier: number, pageX: number) => ({ identifier, pageX });
    const rightSession = () => {
      const started = beginRippleTrim({ tracks: [mainTrack], trackId: "v", clipId: "a", mode: "trim-right", pixelsPerSecond: 64, snapPlayhead: null });
      if (!started.ok) throw new Error(started.reason);
      return started.session;
    };

    it("Astra#6: a second finger that lands and lifts without moving cancels; the owner's release never commits", () => {
      // Finger 1 owns the ripple and has moved to 132.
      const moved = trimGestureAction(owner(100), "move", { identifier: 1, pageX: 132, touches: [touch(1, 132)], changedTouches: [touch(1, 132)] });
      expect(moved).toEqual({ kind: "preview", x: 132 });
      // Finger 2 lands on the same handle (onResponderStart), no move in between.
      const start = trimGestureAction(owner(132), "start", { identifier: 2, pageX: 132, touches: [touch(1, 132), touch(2, 132)], changedTouches: [touch(2, 132)] });
      expect(start).toEqual({ kind: "cancel" });
      // Even if the start was missed, finger 2 lifting and the owner releasing with another finger listed cancel too.
      expect(trimGestureAction(owner(132), "end", { identifier: 2, pageX: 132, touches: [touch(1, 132)], changedTouches: [touch(2, 132)] })).toEqual({ kind: "cancel" });
      expect(trimGestureAction(owner(132), "end", { identifier: 1, pageX: 132, touches: [touch(2, 132)], changedTouches: [touch(1, 132)] })).toEqual({ kind: "cancel" });
      // A grant that already sees two fingers cancels as well.
      expect(trimGestureAction(owner(100), "start", { identifier: 1, pageX: 100, touches: [touch(1, 100), touch(2, 100)], changedTouches: [touch(1, 100)] })).toEqual({ kind: "cancel" });
    });

    it("Astra#7: pointerup commits the release position, not the last move (64px/s, 100 -> 132 -> 164)", () => {
      const session = rightSession();
      const up = trimGestureAction(owner(132), "end", { identifier: 1, pageX: 164 });
      expect(up).toEqual({ kind: "commit", x: 164 });
      if (up.kind !== "commit") return;
      const patches = computeRippleTrim(session, up.x - 100)!;
      // +1s on the timeline is +2s of source at 2x: trimEnd 10 -> 12.
      expect(patches.get("a")!.trimEnd).toBe(12);
      // A release without a position falls back to the last move.
      expect(trimGestureAction(owner(132), "end", { identifier: 1 })).toEqual({ kind: "commit", x: 132 });
    });
  });
});
