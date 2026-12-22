import { describe, it, expect } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import {
  applyRoll,
  collectRollAnchors,
  isRollPairCurrent,
  planKeyboardRoll,
  projectRoll,
  ROLL_STEP_SECONDS,
  resolveRollPair,
  type RollHandle,
  type RollPair,
} from "../lib/timeline-roll";

const makeClip = (over: Partial<TimelineClip> = {}): TimelineClip => ({
  id: "a",
  sourceUri: "file:///a.mp4",
  name: "a",
  duration: 16,
  trimStart: 0,
  trimEnd: 4,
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

// A: timeline 2..5, source [2,8] of 10 at 2x. B: timeline 5..13, source [1,5] of 8 at 0.5x.
const clipA = (over: Partial<TimelineClip> = {}) =>
  makeClip({ id: "a", timelineOffset: 2, duration: 10, trimStart: 2, trimEnd: 8, speed: 2, ...over });
const clipB = (over: Partial<TimelineClip> = {}) =>
  makeClip({ id: "b", timelineOffset: 5, duration: 8, trimStart: 1, trimEnd: 5, speed: 0.5, ...over });

const fixture = (a: Partial<TimelineClip> = {}, b: Partial<TimelineClip> = {}, extra: TimelineClip[] = []) => [
  makeTrack("main", [
    makeClip({ id: "p", trimEnd: 1 }),
    clipA(a),
    clipB(b),
    makeClip({ id: "c", timelineOffset: 14, trimEnd: 2 }),
    ...extra,
  ]),
  makeTrack("other", [makeClip({ id: "b", timelineOffset: 5.65, trimEnd: 1 })]),
];

const pairOf = (tracks: TimelineTrack[], clipId = "a", handle: RollHandle = "trim-right", trackId = "main") => {
  const resolution = resolveRollPair(tracks, trackId, clipId, handle);
  if (!resolution.pair) throw new Error(`rejected: ${resolution.rejection}`);
  return resolution.pair;
};

const rejectionOf = (tracks: TimelineTrack[], clipId = "a", handle: RollHandle = "trim-right") =>
  resolveRollPair(tracks, "main", clipId, handle).rejection;

/** dx at 30px per second */
const roll = (pair: RollPair, seconds: number, anchors: number[] | null = null) =>
  projectRoll({ pair, dx: seconds * 30, pixelsPerSecond: 30, anchors });

const expectCut = (pair: RollPair, seconds: number, [out, inn, cut]: number[], anchors: number[] | null = null) => {
  const result = roll(pair, seconds, anchors);
  expect(result).not.toBeNull();
  expect(result!.leftTrimEnd).toBeCloseTo(out, 9);
  expect(result!.rightTrimStart).toBeCloseTo(inn, 9);
  expect(result!.rightTimelineOffset).toBeCloseTo(cut, 9);
};

describe("resolveRollPair", () => {
  it("gives the same pair from both facing handles", () => {
    const fromLeft = pairOf(fixture(), "a", "trim-right");
    const fromRight = pairOf(fixture(), "b", "trim-left");
    for (const pair of [fromLeft, fromRight]) {
      expect([pair.left.id, pair.right.id, pair.minCut, pair.maxCut]).toEqual(["a", "b", 3, 6]);
    }
  });

  it("matches by timeline position, not array order", () => {
    const [main, other] = fixture();
    const pair = pairOf([{ ...main, clips: [...main.clips].reverse() }, other]);
    expect([pair.left.id, pair.right.id]).toEqual(["a", "b"]);
  });

  it("has no cut on a handle without a neighbor", () => {
    expect(rejectionOf(fixture(), "a", "trim-left")).toBe("no-neighbor");
    expect(rejectionOf(fixture(), "b", "trim-right")).toBe("no-neighbor");
  });

  it.each([5.2, 5.000001, 5 + 1e-12])("rejects a real gap (right clip at %s)", (timelineOffset) => {
    expect(rejectionOf(fixture({}, { timelineOffset }))).toBe("no-neighbor");
  });

  it.each([4.8, 4.999999, 5 - 1e-12])("rejects a real overlap (right clip at %s)", (timelineOffset) => {
    expect(rejectionOf(fixture({}, { timelineOffset }))).toBe("overlap");
  });

  it("allows rounding of the compared boundary", () => {
    expect(0.1 + 0.7).not.toBe(0.8);
    const tracks = fixture(
      { timelineOffset: 0.1, trimStart: 0, trimEnd: 0.7, speed: 1 },
      { timelineOffset: 0.8 },
    );
    tracks[0].clips = tracks[0].clips.filter((c) => c.id === "a" || c.id === "b");
    expect(pairOf(tracks).right.id).toBe("b");
  });

  it("rejects a third clip over either member", () => {
    for (const timelineOffset of [1.5, 4, 8, 12.5]) {
      const extra = [makeClip({ id: "x", timelineOffset, trimEnd: 0.75 })];
      expect(rejectionOf(fixture({}, {}, extra))).toBe("overlap");
    }
  });

  it("allows clips that only touch the outer edges", () => {
    const extra = [
      makeClip({ id: "x", timelineOffset: 1, trimEnd: 1 }),
      makeClip({ id: "y", timelineOffset: 13, trimEnd: 1 }),
    ];
    expect(pairOf(fixture({}, {}, extra)).right.id).toBe("b");
  });

  it("rejects two candidates at the same cut", () => {
    const extra = [makeClip({ id: "x", timelineOffset: 5, trimEnd: 1 })];
    expect(rejectionOf(fixture({}, {}, extra))).toBe("ambiguous");
  });

  it("rejects repeated IDs within the track and repeated track IDs", () => {
    const duplicate = [makeClip({ id: "b", timelineOffset: 20 })];
    expect(rejectionOf(fixture({}, {}, duplicate))).toBe("ambiguous");
    expect(rejectionOf([...fixture(), makeTrack("main", [])])).toBe("ambiguous");
  });

  it.each<[string, Partial<TimelineClip>]>([
    ["reverse", { isReversed: true }],
    ["freeze at zero", { freezeFrameAt: 0 }],
    ["speed ramp", { speedCurve: { name: "hero", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] } }],
  ])("rejects %s on either member", (_, over) => {
    expect(rejectionOf(fixture(over, {}))).toBe("unsupported");
    expect(rejectionOf(fixture({}, over))).toBe("unsupported");
  });

  it("allows a speed curve that is 1x everywhere", () => {
    const speedCurve = { name: "constant", points: [{ position: 0, speed: 1 }, { position: 1, speed: 1 }] };
    expect(pairOf(fixture({ speedCurve }, {})).left.id).toBe("a");
  });

  it.each<[string, Partial<TimelineClip>]>([
    ["zero speed", { speed: 0 }],
    ["negative speed", { speed: -0.5 }],
    ["NaN speed", { speed: Number.NaN }],
    ["infinite speed", { speed: Number.POSITIVE_INFINITY }],
    ["Out past the source", { duration: 4.9 }],
    ["negative In", { trimStart: -0.1 }],
    ["NaN duration", { duration: Number.NaN }],
    ["span under 0.5s", { trimStart: 4.6, speed: 0.05 }],
  ])("rejects %s", (_, over) => {
    expect(rejectionOf(fixture({}, over), "b", "trim-left")).toBe("invalid");
  });
});

describe("projectRoll", () => {
  const pair = pairOf(fixture());

  it("moves both source edges by their own speed", () => {
    expectCut(pair, 0.5, [9, 1.25, 5.5]);
    expectCut(pair, -1, [6, 0.5, 4]);
  });

  it("clamps to the tighter source edge on each side", () => {
    // Left limit is the right clip's In = 0, right limit is the left clip's duration
    expectCut(pair, -10, [4, 0, 3]);
    expectCut(pair, 10, [10, 1.5, 6]);
  });

  it("stops at the left clip's minimum source length", () => {
    const limited = pairOf(fixture({}, { trimStart: 3, trimEnd: 7 }));
    expectCut(limited, -10, [2.5, 1.625, 2.25]);
    expect(roll(limited, -10)!.leftTrimEnd).toBe(2.5);
  });

  it("stops at the right clip's minimum source length", () => {
    const limited = pairOf(fixture({ duration: 100 }, {}));
    expectCut(limited, 20, [22, 4.5, 12]);
    expect(roll(limited, 20)!.rightTrimStart).toBe(4.5);
  });

  it("returns null for no net movement", () => {
    expect(roll(pair, 0)).toBeNull();
    const atLimit = pairOf(fixture({ duration: 8 }, {}));
    expect(roll(atLimit, 1)).toBeNull();
  });

  it("returns null for unusable pointer input", () => {
    expect(projectRoll({ pair, dx: Number.NaN, pixelsPerSecond: 30, anchors: null })).toBeNull();
    expect(projectRoll({ pair, dx: 15, pixelsPerSecond: 0, anchors: null })).toBeNull();
  });

  it("can be rolled again from its own result, including at a limit", () => {
    for (const seconds of [0.5, -1, 10, -10, 0.1234567]) {
      const tracks = fixture();
      const next = applyRoll(tracks, pairOf(tracks), roll(pairOf(tracks), seconds)!)!;
      expect(pairOf(next).right.id).toBe("b");
    }
  });
});

describe("roll snapping", () => {
  const pair = pairOf(fixture());

  it("collects stationary edges but not the pair's own", () => {
    expect(collectRollAnchors(fixture(), pair, 7)).toEqual([0, 7, 0, 1, 14, 16, 5.65, 6.65]);
  });

  it("keeps an external anchor at the original cut", () => {
    const tracks = [...fixture(), makeTrack("third", [makeClip({ id: "z", timelineOffset: 5, trimEnd: 1 })])];
    const anchors = collectRollAnchors(tracks, pair, 20);
    expect(anchors).toContain(5);
    expect(roll(pair, 0.1, anchors)).toBeNull();
  });

  it("skips hidden tracks", () => {
    const [main, other] = fixture();
    expect(collectRollAnchors([main, { ...other, isHidden: true }], pair, 7)).not.toContain(5.65);
  });

  it("moves the shared cut to a nearby edge", () => {
    expectCut(pair, 0.5, [9.3, 1.325, 5.65], collectRollAnchors(fixture(), pair, 0));
    expect(roll(pair, 0.5, [5.65])!.rightTimelineOffset).toBe(5.65);
  });

  it("caps the snap distance at 0.25s", () => {
    // 8px is 0.267s at 30px per second
    expect(roll(pair, 0.5, [5.76, 5.74])!.rightTimelineOffset).toBe(5.74);
    expect(roll(pair, 0.5, [5.76])!.rightTimelineOffset).toBe(5.5);
  });

  it("limits the snap distance to 8px when zoomed in", () => {
    // 8px is 0.08s at 100px per second
    const zoomed = (anchor: number) =>
      projectRoll({ pair, dx: 50, pixelsPerSecond: 100, anchors: [anchor] })!.rightTimelineOffset;
    expect(zoomed(5.57)).toBe(5.57);
    expect(zoomed(5.59)).toBe(5.5);
  });

  it("prefers the nearest anchor and the earlier one on a tie", () => {
    expect(roll(pair, 0.5, [5.7, 5.55])!.rightTimelineOffset).toBe(5.55);
    expect(roll(pair, 0.5, [5.625, 5.375])!.rightTimelineOffset).toBe(5.375);
  });

  it("ignores anchors the sources can't reach", () => {
    expect(roll(pair, 10, [6.1, 5.9])!.rightTimelineOffset).toBe(5.9);
    expect(roll(pair, -10, [2.9])!.rightTimelineOffset).toBe(3);
  });

  it("does not let large source times widen the reachable range", () => {
    const tracks = [
      makeTrack("main", [
        makeClip({ id: "a", duration: 864005, trimStart: 864000, trimEnd: 864004 }),
        makeClip({ id: "b", timelineOffset: 4, duration: 16, trimStart: 2, trimEnd: 10 }),
      ]),
    ];
    const large = pairOf(tracks);
    expect(large.maxCut).toBe(5);
    expect(roll(large, 1, [5.0000000005, 4.875])!.rightTimelineOffset).toBe(4.875);
    expect(roll(large, 1, [5.0000000005])!.rightTimelineOffset).toBe(5);
  });
});

describe("rolling split clips", () => {
  /** Same arithmetic as splitting at the playhead */
  const split = (clip: TimelineClip, at: number, ids: [string, string]) => {
    const source = clip.trimStart + (at - clip.timelineOffset) * clip.speed;
    return [
      { ...clip, id: ids[0], trimEnd: source },
      { ...clip, id: ids[1], trimStart: source, timelineOffset: at },
    ];
  };

  const whole = makeClip({ duration: 900000, trimStart: 864000, trimEnd: 864010 });
  const [first, rest] = split(whole, 3.3, ["x", "rest"]);
  const [second, third] = split(rest, 6.7, ["y", "z"]);
  const tracks = [makeTrack("main", [first, second, third])];

  it("accepts the rounding a split leaves behind", () => {
    expect(first.trimEnd - first.trimStart).not.toBe(3.3);
    expect(pairOf(tracks, "x").right.id).toBe("y");
    expect(pairOf(tracks, "y").right.id).toBe("z");
  });

  it("still rejects a gap or overlap larger than that rounding", () => {
    for (const error of [1e-9, -1e-9]) {
      const moved = [makeTrack("main", [first, { ...second, timelineOffset: 3.3 + error }, third])];
      expect(resolveRollPair(moved, "main", "x", "trim-right").pair).toBeUndefined();
    }
  });

  it("keeps both cuts usable after rolling either one", () => {
    for (const [grabbed, seconds] of [["x", 0.4], ["x", -0.7], ["y", 0.9], ["y", -1.1]] as const) {
      const next = applyRoll(tracks, pairOf(tracks, grabbed), roll(pairOf(tracks, grabbed), seconds)!)!;
      expect(pairOf(next, "x").right.id).toBe("y");
      expect(pairOf(next, "y").right.id).toBe("z");
    }
  });
});

describe("source times far larger than timeline times", () => {
  const left = makeClip({ id: "a", duration: 864005, trimStart: 864000, trimEnd: 864004 });
  const right = makeClip({
    id: "b",
    sourceUri: "file:///b.mp4",
    timelineOffset: 4,
    duration: 7,
    trimStart: 1,
    trimEnd: 7,
  });
  const tracks = [makeTrack("main", [left, right])];
  const at64 = (seconds: number) =>
    projectRoll({ pair: pairOf(tracks), dx: seconds * 64, pixelsPerSecond: 64, anchors: null });

  it.each([4 + 2e-11, 4 - 2e-11])("rejects unrelated clips that don't touch (right clip at %s)", (timelineOffset) => {
    const apart = [makeTrack("main", [left, { ...right, timelineOffset }])];
    expect(resolveRollPair(apart, "main", "a", "trim-right").pair).toBeUndefined();
    // Sharing the file is not enough without a continuous source cut
    const sameFile = [
      makeTrack("main", [left, { ...right, sourceUri: left.sourceUri, duration: left.duration, timelineOffset }]),
    ];
    expect(resolveRollPair(sameFile, "main", "a", "trim-right").pair).toBeUndefined();
  });

  it("writes nothing for a move the source time can't express", () => {
    expect(at64(2e-11)).toBeNull();
  });

  it("starts the right clip exactly where the stored Out ends", () => {
    const result = at64(0.1)!;
    expect(result.rightTimelineOffset).toBe(result.leftTrimEnd - 864000);
    expect(result.rightTimelineOffset).toBeCloseTo(4.1, 9);
    expect(result.rightTrimStart).toBeCloseTo(1.1, 9);
    expect(result.rightTrimStart + (4 - result.rightTimelineOffset)).toBeCloseTo(1, 12);
    expect(pairOf(applyRoll(tracks, pairOf(tracks), result)!).right.id).toBe("b");
  });

  it("skips a snap target the source times can't land on", () => {
    // Asking for 4.1 lands on 4.099999999976717
    const snap = (anchors: number[]) =>
      projectRoll({ pair: pairOf(tracks), dx: 6.4, pixelsPerSecond: 64, anchors })!.rightTimelineOffset;
    expect(snap([4.1, 4.125])).toBe(4.125);
    expect(snap([4.125, 4.1])).toBe(4.125);
    expect(snap([4.1])).toBe(at64(0.1)!.rightTimelineOffset);
  });

  it("accepts a split whose stored cut reads back inexactly, until its URI changes", () => {
    const cut = 100 + 3.4;
    expect(cut - 100).not.toBe(3.4);
    const head = makeClip({ id: "a", duration: 110, trimStart: 100, trimEnd: cut });
    const tail = makeClip({ id: "b", timelineOffset: 3.4, duration: 110, trimStart: cut, trimEnd: 110 });
    const pair = pairOf([makeTrack("main", [head, tail])], "b", "trim-left");
    const replaced = [makeTrack("main", [head, { ...tail, sourceUri: "file:///new.mp4" }])];
    expect(isRollPairCurrent(replaced, pair)).toBe(false);
    expect(resolveRollPair(replaced, "main", "b", "trim-left").pair).toBeUndefined();
  });
});

describe("timeline times far from zero", () => {
  const origin = 2 ** 30;
  /** Spacing of representable times between 2**30 and 2**31 */
  const step = 2 ** -22;
  const left = makeClip({ id: "a", timelineOffset: origin, duration: 10, trimStart: 0, trimEnd: 4 });
  const right = makeClip({
    id: "b",
    sourceUri: "file:///b.mp4",
    timelineOffset: origin + 4,
    duration: 8,
    trimStart: 1,
    trimEnd: 5,
  });
  const withRightAt = (timelineOffset: number, a: Partial<TimelineClip> = {}, extra: TimelineClip[] = []) => [
    makeTrack("main", [{ ...left, ...a }, { ...right, timelineOffset }, ...extra]),
  ];

  it("pairs clips that meet exactly", () => {
    expect(pairOf(withRightAt(origin + 4)).right.id).toBe("b");
  });

  it.each([1, 4])("rejects a gap of %i representable steps", (steps) => {
    expect(rejectionOf(withRightAt(origin + 4 + steps * step))).toBe("no-neighbor");
  });

  it.each([1, 4])("rejects an overlap of %i representable steps", (steps) => {
    expect(rejectionOf(withRightAt(origin + 4 - steps * step))).toBe("overlap");
  });

  it("rejects a microsecond gap entered as a decimal", () => {
    expect(origin + 4 + 0.000001).toBe(origin + 4 + 4 * step);
    expect(rejectionOf(withRightAt(origin + 4 + 0.000001))).toBe("no-neighbor");
  });

  it("allows only the rounding the sum actually had", () => {
    // The exact end lies 0.4 steps above the rounded one
    const end = origin + 4.1;
    expect(end - origin).not.toBe(4.1);
    for (const at of [end, end + step]) expect(pairOf(withRightAt(at, { trimEnd: 4.1 })).right.id).toBe("b");
    expect(rejectionOf(withRightAt(end - step, { trimEnd: 4.1 }))).toBe("overlap");
    expect(rejectionOf(withRightAt(end + 2 * step, { trimEnd: 4.1 }))).toBe("no-neighbor");
  });

  it("rejects a third clip that overlaps the left one by a step", () => {
    const before = makeClip({ id: "x", sourceUri: "file:///x.mp4", timelineOffset: origin - 4, duration: 8 });
    expect(rejectionOf(withRightAt(origin + 4, {}, [{ ...before, trimEnd: 4 + step }]))).toBe("overlap");
    expect(pairOf(withRightAt(origin + 4, {}, [{ ...before, trimEnd: 4 }])).right.id).toBe("b");
  });

  it("treats a pointer move of a few steps as a real change", () => {
    const pair = pairOf(withRightAt(origin + 4));
    expect(projectRoll({ pair, dx: 1, pixelsPerSecond: 2 ** 20, anchors: null })).toEqual({
      leftTrimEnd: 4 + 4 * step,
      rightTrimStart: 1 + 4 * step,
      rightTimelineOffset: origin + 4 + 4 * step,
    });
  });

  it("does not snap a step past the reachable range", () => {
    const pair = pairOf(withRightAt(origin + 4));
    expect(pair.maxCut).toBe(origin + 7.5);
    const snap = (anchors: number[]) =>
      projectRoll({ pair, dx: 3.5 * 64, pixelsPerSecond: 64, anchors })!.rightTimelineOffset;
    expect(snap([origin + 7.5 + step])).toBe(origin + 7.5);
    expect(snap([origin + 7.5 + step, origin + 7.4375])).toBe(origin + 7.4375);
  });
});

describe("large but exact geometry", () => {
  const pairAt = (offset: number, leftDuration: number) =>
    pairOf([
      makeTrack("main", [
        makeClip({ id: "a", timelineOffset: offset, duration: leftDuration, trimStart: 0, trimEnd: 4 }),
        makeClip({
          id: "b",
          sourceUri: "file:///b.mp4",
          timelineOffset: offset + 4,
          duration: 10,
          trimStart: 1,
          trimEnd: 5,
        }),
      ]),
    ]);

  it.each<[string, number, number]>([
    ["at 2**50, where times are a quarter second apart", 2 ** 50, 10],
    ["with a 1e16 second left source", 0, 1e16],
  ])("rolls %s", (_, offset, leftDuration) => {
    const pair = pairAt(offset, leftDuration);
    expect(projectRoll({ pair, dx: 64, pixelsPerSecond: 64, anchors: null })).toEqual({
      leftTrimEnd: 5,
      rightTrimStart: 2,
      rightTimelineOffset: offset + 5,
    });
  });
});

describe("malformed persisted speed curves", () => {
  it.each<[string, unknown]>([
    ["points as an object", { name: "constant", points: {} }],
    ["points missing", { name: "constant" }],
    ["a null point", { name: "constant", points: [null] }],
    ["a string", "fast"],
  ])("rejects the cut instead of throwing for %s", (_, speedCurve) => {
    const tracks = fixture({ speedCurve: speedCurve as never });
    expect(() => resolveRollPair(tracks, "main", "a", "trim-right")).not.toThrow();
    expect(rejectionOf(tracks)).toBe("unsupported");
    expect(() => resolveRollPair(tracks, "main", "b", "trim-left")).not.toThrow();
  });
});

describe("rounded boundary at a large start time", () => {
  // At 2**50 timeline times are 0.25s apart: the left end 2**50 + 4.125 rounds onto the cut at 2**50 + 4.
  const start = 2 ** 50;
  const original = [
    makeTrack("main", [
      makeClip({ id: "a", timelineOffset: start, duration: 20, trimStart: 0, trimEnd: 4.125 }),
      makeClip({ id: "b", sourceUri: "file:///b.mp4", timelineOffset: start + 4, duration: 20, trimStart: 1, trimEnd: 9 }),
    ]),
  ];
  const rollBy = (tracks: TimelineTrack[], seconds: number) => {
    const pair = pairOf(tracks);
    const projection = projectRoll({ pair, dx: seconds * 64, pixelsPerSecond: 64, anchors: null });
    expect(projection).not.toBeNull();
    return applyRoll(tracks, pair, projection!)!;
  };
  const sourceRanges = (tracks: TimelineTrack[]) =>
    tracks[0].clips.map(({ id, trimStart, trimEnd }) => ({ id, trimStart, trimEnd }));

  it("moves the left Out by exactly the boundary delta", () => {
    const left = rollBy(original, 1)[0].clips[0];
    expect(left.trimEnd).toBe(5.125);
  });

  it("keeps the original source ranges after +1s then -1s", () => {
    const back = rollBy(rollBy(original, 1), -1);
    expect(sourceRanges(back)).toEqual(sourceRanges(original));
  });
});

describe("decimal rounding near zero", () => {
  // Left: .1 + .8 / 4, exactly halfway between .3 and the next representable time
  const withRightAt = (timelineOffset: number) => [
    makeTrack("main", [
      makeClip({ id: "a", timelineOffset: 0.1, duration: 10, trimStart: 0, trimEnd: 0.8, speed: 4 }),
      makeClip({ id: "b", sourceUri: "file:///b.mp4", timelineOffset, duration: 8, trimStart: 1, trimEnd: 5 }),
    ]),
  ];

  it("pairs .1 + .2 with .3 and with the computed sum", () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(pairOf(withRightAt(0.3)).right.id).toBe("b");
    expect(pairOf(withRightAt(0.1 + 0.2)).right.id).toBe("b");
  });

  it("rejects one representable step beyond either", () => {
    const step = 2 ** -54;
    expect(rejectionOf(withRightAt(0.1 + 0.2 + step))).toBe("no-neighbor");
    expect(rejectionOf(withRightAt(0.3 - step))).toBe("overlap");
  });
});

describe("one source with very coarse source times", () => {
  // Source times around 1e12 are 0.0001220703125 apart, hiding microsecond moves
  const head = makeClip({ id: "a", duration: 1e12 + 20, trimStart: 1e12, trimEnd: 1e12 + 4 });
  const tail = makeClip({ id: "b", timelineOffset: 4, duration: 1e12 + 20, trimStart: 1e12 + 4, trimEnd: 1e12 + 8 });
  const withTailAt = (timelineOffset: number) => [makeTrack("main", [head, { ...tail, timelineOffset }])];

  it("pairs halves that meet exactly", () => {
    expect(pairOf(withTailAt(4)).right.id).toBe("b");
  });

  it.each<[number, string]>([
    [4 + 0.000001, "no-neighbor"],
    [4 - 0.000001, "overlap"],
  ])("rejects a microsecond gap or overlap (tail at %s)", (timelineOffset, rejection) => {
    expect(head.trimStart + (timelineOffset - head.timelineOffset)).toBe(head.trimEnd);
    expect(rejectionOf(withTailAt(timelineOffset))).toBe(rejection);
  });
});

describe("a clip after the pair", () => {
  // Rounding in b's large source times moves its end about 5e-11s later
  const a = makeClip({ id: "a", duration: 864006, trimStart: 864000, trimEnd: 864004 });
  const b = makeClip({
    id: "b",
    sourceUri: "file:///b.mp4",
    timelineOffset: 4,
    duration: 864007,
    trimStart: 864001,
    trimEnd: 864005,
    speed: 0.93,
  });
  const bEnd = 4 + (b.trimEnd - b.trimStart) / b.speed;
  const pair = pairOf([makeTrack("main", [a, b])]);
  const projection = projectRoll({ pair, dx: -40, pixelsPerSecond: 64, anchors: null })!;
  const withClipAt = (timelineOffset: number) => [
    makeTrack("main", [a, b, makeClip({ id: "c", sourceUri: "file:///c.mp4", timelineOffset, trimEnd: 1 })]),
  ];

  it("blocks the preview if it was already there to be overlapped", () => {
    const preview = (timelineOffset: number) =>
      projectRoll({ pair: pairOf(withClipAt(timelineOffset)), dx: -40, pixelsPerSecond: 64, anchors: null });
    expect(preview(bEnd + 1e-11)).toBeNull();
    expect(preview(bEnd + 1)).toEqual(projection);
  });

  it.each([bEnd, bEnd + 1e-11])("writes nothing if added mid-gesture and overlapped (at %s)", (timelineOffset) => {
    const latest = withClipAt(timelineOffset);
    expect(isRollPairCurrent(latest, pair)).toBe(true);
    expect(applyRoll(latest, pair, projection)).toBeNull();
  });

  it("still writes if it is out of reach", () => {
    const latest = withClipAt(bEnd + 1);
    const next = applyRoll(latest, pair, projection)!;
    expect(next[0].clips[1].trimStart).toBe(projection.rightTrimStart);
    expect(next[0].clips[2]).toBe(latest[0].clips[2]);
  });
});

describe("applyRoll", () => {
  const tracks = fixture();
  const pair = pairOf(tracks);
  const projection = roll(pair, 0.5)!;

  it("changes only three fields of the two clips", () => {
    const next = applyRoll(tracks, pair, projection)!;
    expect(next[0].clips[1]).toEqual({ ...tracks[0].clips[1], trimEnd: 9 });
    expect(next[0].clips[2]).toEqual({ ...tracks[0].clips[2], trimStart: 1.25, timelineOffset: 5.5 });
    expect(next[0].clips[0]).toBe(tracks[0].clips[0]);
    expect(next[0].clips[3]).toBe(tracks[0].clips[3]);
    expect(next[1]).toBe(tracks[1]);
  });

  it("keeps unrelated edits made during the gesture", () => {
    const edited = fixture({ volume: 0.2, name: "renamed" }, { isFlippedH: true });
    const next = applyRoll(edited, pair, projection)!;
    expect(next[0].clips[1]).toMatchObject({ volume: 0.2, name: "renamed", trimEnd: 9 });
    expect(next[0].clips[2]).toMatchObject({ isFlippedH: true, trimStart: 1.25 });
  });

  it.each<[string, TimelineTrack[]]>([
    ["URI", fixture({}, { sourceUri: "file:///new.mp4" })],
    ["duration", fixture({ duration: 11 }, {})],
    ["rate", fixture({ speed: 1, trimEnd: 5 }, {})],
    ["layout", fixture({ timelineOffset: 1.5, trimStart: 1 }, {})],
    ["adjacency", fixture({}, { timelineOffset: 5.2 })],
    ["eligibility", fixture({ isReversed: true }, {})],
    ["new overlap", fixture({}, {}, [makeClip({ id: "x", timelineOffset: 4 })])],
    ["removed track", [fixture()[1]]],
  ])("writes nothing after a %s change", (_, latest) => {
    expect(isRollPairCurrent(latest, pair)).toBe(false);
    expect(applyRoll(latest, pair, projection)).toBeNull();
  });
});

describe("Astra review regressions", () => {
  it("restores both source edges after a rounded quarter-second roll at 2**50", () => {
    const start = 2 ** 50;
    const original = [
      makeTrack("main", [
        makeClip({ id: "a", timelineOffset: start, duration: 10, trimStart: 0, trimEnd: 4.125 }),
        makeClip({ id: "b", sourceUri: "file:///b.mp4", timelineOffset: start + 4, duration: 10, trimStart: 1, trimEnd: 9 }),
      ]),
    ];
    const move = (tracks: TimelineTrack[], dx: number) => {
      const pair = pairOf(tracks);
      const projection = projectRoll({ pair, dx, pixelsPerSecond: 64, anchors: null })!;
      return applyRoll(tracks, pair, projection)!;
    };

    const forward = move(original, 16);
    expect(forward[0].clips[1].timelineOffset).toBe(start + 4.5);
    expect(move(forward, -32)).toEqual(original);
    expect(forward[0].clips[0].trimEnd).toBe(4.625);
    expect(forward[0].clips[1].trimStart).toBe(1.5);
  });

  it("Astra#2: a roll clamped by the left source end moves both edges by the same source delta and rolls back exactly", () => {
    // At 2**50 timeline times are 0.25s apart; the left end 2**50 + 4.125 rounds onto the cut at 2**50 + 4.
    const S = 2 ** 50;
    const original = [
      makeTrack("main", [
        makeClip({ id: "a", timelineOffset: S, duration: 5, trimStart: 0, trimEnd: 4.125 }),
        makeClip({ id: "b", sourceUri: "file:///b.mp4", timelineOffset: S + 4, duration: 10, trimStart: 1, trimEnd: 9 }),
      ]),
    ];
    const rollBy = (tracks: TimelineTrack[], seconds: number) => {
      const pair = pairOf(tracks);
      const projection = projectRoll({ pair, dx: seconds * 64, pixelsPerSecond: 64, anchors: null });
      expect(projection).not.toBeNull();
      return applyRoll(tracks, pair, projection!)!;
    };
    const ranges = (tracks: TimelineTrack[]) => tracks[0].clips.map(({ id, trimStart, trimEnd }) => ({ id, trimStart, trimEnd }));

    const forward = rollBy(original, 1);
    const [left, right] = forward[0].clips;
    expect(left.trimEnd).toBeLessThanOrEqual(5);
    const moved = left.trimEnd - 4.125;
    expect(moved).toBeGreaterThan(0);
    // A roll: the left Out and the right In move by the same source amount.
    expect(right.trimStart - 1).toBe(moved);
    expect(ranges(rollBy(forward, -moved))).toEqual(ranges(original));
  });

  it.each<[string, unknown]>([
    ["a null point", { points: [null] }],
    ["a named null point", { name: "constant", points: [null] }],
    ["a non-finite position", { name: "constant", points: [{ position: Number.NaN, speed: 1 }] }],
    ["an infinite position", { name: "constant", points: [{ position: Number.POSITIVE_INFINITY, speed: 1 }] }],
    ["a number point", { name: "constant", points: [1] }],
    ["points as a string", { name: "constant", points: "1" }],
  ])("Astra#5: the adjacent clip's %s is unsupported, not a TypeError", (_, speedCurve) => {
    const tracks = fixture({}, { speedCurve: speedCurve as never });
    expect(() => resolveRollPair(tracks, "main", "a", "trim-right")).not.toThrow();
    expect(rejectionOf(tracks)).toBe("unsupported");
    expect(resolveRollPair(tracks, "main", "b", "trim-left").rejection).toBe("unsupported");
  });
});

describe("planKeyboardRoll", () => {
  const three = () => [makeTrack("main", [
    clipA(), clipB(), makeClip({ id: "c", timelineOffset: 13, trimStart: 1 }),
  ])];

  it.each([
    [5.1, "trim-left", 5],
    [12.9, "trim-right", 13],
    [9, "trim-right", 13],
    [NaN, "trim-right", 13],
    [-Infinity, "trim-right", 13],
  ] as const)("chooses the nearest cut at playhead %s without snapping", (time, handle, cut) => {
    const plan = planKeyboardRoll(three(), "main", "b", -1 / 30, time);
    expect(plan).toMatchObject({ ok: true, pair: { handle } });
    if (plan.ok) expect(plan.projection.rightTimelineOffset).toBeCloseTo(cut - 1 / 30, 12);
  });

  it("uses the only eligible side even when the playhead is at the opposite end", () => {
    expect(planKeyboardRoll(fixture(), "main", "a", 0.5, 2)).toMatchObject({ ok: true, pair: { handle: "trim-right" } });
    expect(planKeyboardRoll(fixture(), "main", "b", 0.5, 13)).toMatchObject({ ok: true, pair: { handle: "trim-left" } });
  });

  it("rejects missing, duplicate and locked tracks", () => {
    const locked = makeTrack("main", [clipA(), clipB()], { isLocked: true });
    for (const tracks of [[], [locked, locked]]) {
      expect(planKeyboardRoll(tracks, "main", "a", 0.5, 5)).toEqual({ ok: false, reason: "ambiguous" });
    }
    expect(planKeyboardRoll([locked], "main", "a", 0.5, 5)).toEqual({ ok: false, reason: "locked" });
  });

  it("reports overlap before unsupported and unsupported before no-neighbor", () => {
    const reversed = clipB({ isReversed: true });
    const reasonFor = (clips: TimelineClip[]) => planKeyboardRoll([makeTrack("main", clips)], "main", "a", 0.5, 5);
    expect(reasonFor([clipA(), reversed, makeClip({ id: "x" })])).toEqual({ ok: false, reason: "overlap" });
    expect(reasonFor([clipA(), reversed])).toEqual({ ok: false, reason: "unsupported" });
    expect(reasonFor([clipA()])).toEqual({ ok: false, reason: "no-neighbor" });
  });

  it("avoids Undo entries for invalid steps and sub-nanosecond room at the source limit", () => {
    for (const delta of [0, NaN, Infinity, -Infinity]) {
      expect(planKeyboardRoll(fixture(), "main", "a", delta, 5)).toEqual({ ok: false, reason: "limit" });
    }
    const tracks = fixture({ duration: 8 + 1e-9 });
    expect(roll(pairOf(tracks), 0.5)?.rightTimelineOffset).toBeGreaterThan(5);
    expect(planKeyboardRoll(tracks, "main", "a", 0.5, 5)).toEqual({ ok: false, reason: "limit" });
  });

  it("replans consecutive rolls against the last applied cut and stops at the boundary", () => {
    let tracks = fixture();
    for (const cut of [5.5, 6]) {
      const plan = planKeyboardRoll(tracks, "main", "b", ROLL_STEP_SECONDS, 5);
      if (!plan.ok) throw new Error(plan.reason);
      tracks = applyRoll(tracks, plan.pair, plan.projection)!;
      expect(pairOf(tracks).right.timelineOffset).toBe(cut);
    }
    expect(tracks).toEqual(fixture({ trimEnd: 10 }, { timelineOffset: 6, trimStart: 1.5 }));
    expect(planKeyboardRoll(tracks, "main", "b", ROLL_STEP_SECONDS, 5)).toEqual({ ok: false, reason: "limit" });
  });
});
