import { describe, expect, it, vi } from "vitest";
import { editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import { buildSyncPayload, pickSyncFields } from "../lib/editor-sync";
import { frameNudgeStep } from "../lib/clip-nudge";
import { rollClipsMeet } from "../lib/timeline-roll";
import { MAX_TIMELINE_SECONDS } from "../lib/timeline-seek";
import {
  SLIDE_BLOCK_MESSAGES,
  SLIDE_STEP_SECONDS,
  applySlide,
  beginSlide,
  collectSlideAnchors,
  isSlideCurrent,
  planKeyboardSlide,
  projectSlide,
  type SlideCommand,
} from "../lib/timeline-slide";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const clip = (id: string, timelineOffset: number, timing: Partial<TimelineClip> = {}): TimelineClip => ({
  id, name: id, timelineOffset, sourceUri: `file:///${id}.mp4`,
  duration: 20, trimStart: 0, trimEnd: 4, speed: 1, volume: 1, ...timing,
});

const track = (clips: TimelineClip[], id = "main"): TimelineTrack => ({
  id, clips, type: "video", label: id, volume: 1, color: "#ffffff", isMuted: false, isSolo: false,
});

const fixture = () => [
  track([
    clip("b", 7, { speed: 0.5, trimStart: 1, trimEnd: 3 }),
    clip("far", 11),
    clip("c", 5, { speed: 2 }),
    clip("a", 3, { speed: 2, trimStart: 2, trimEnd: 6, duration: 9 }),
  ]),
  track([clip("c", 3)], "other"),
];

function sessionOf(tracks: TimelineTrack[]) {
  const result = beginSlide(tracks, "main", "c");
  if (!result.ok) throw new Error(`Slide blocked: ${result.reason}`);
  return result.session;
}

function commandAt(tracks: TimelineTrack[], delta: number): SlideCommand {
  const session = sessionOf(tracks);
  const timelineOffset = projectSlide(session, delta)?.get("c")?.timelineOffset;
  if (timelineOffset === undefined) throw new Error("Slide did not project");
  return { session, timelineOffset };
}

const find = (tracks: TimelineTrack[], id: string) => tracks[0].clips.find((item) => item.id === id)!;
const end = (item: TimelineClip) => item.timelineOffset + (item.trimEnd - item.trimStart) / item.speed;
const frameStep = frameNudgeStep(30);

describe("keyboard slide steps", () => {
  it("blocks a fourth left step after moving three frames from 0.1 seconds", () => {
    let tracks = [track([clip("c", 0.1)])];
    for (let step = 1; step <= 3; step++) {
      const plan = planKeyboardSlide(tracks, "main", "c", -1 / 30);
      if (!plan.ok) throw new Error(`Slide blocked on step ${step}: ${plan.reason}`);
      tracks = applySlide(tracks, plan.command);
      expect(find(tracks, "c").timelineOffset).toBeCloseTo(0.1 - step / 30, 12);
    }

    expect(planKeyboardSlide(tracks, "main", "c", -1 / 30)).toEqual({ ok: false, reason: "limit" });
  });

  it("shares messages for each blocked slide reason", () => {
    expect(SLIDE_BLOCK_MESSAGES).toEqual({
      locked: "トラックがロックされているためスライドできません",
      overlap: "クリップが重なっているためスライドできません",
      unsupported: "逆再生・静止・速度カーブのあるクリップはスライドできません",
      invalid: "クリップの範囲または速度が不正なためスライドできません",
    });
  });

  it.each([
    [-frameStep, -1 / 30],
    [frameStep, 1 / 30],
    [-SLIDE_STEP_SECONDS, -0.5],
    [SLIDE_STEP_SECONDS, 0.5],
  ])("slides by an unsnapped %s seconds", (step, delta) => {
    const tracks = fixture();
    const command = commandAt(tracks, step);
    const next = applySlide(tracks, command);
    expect(find(next, "c")).toEqual({ ...find(tracks, "c"), timelineOffset: command.timelineOffset });
    expect(command.timelineOffset).toBeCloseTo(5 + delta, 12);
    expect(find(next, "a").trimEnd).toBeCloseTo(6 + delta * 2, 12);
    expect(find(next, "b").trimStart).toBeCloseTo(1 + delta * 0.5, 12);
    expect(end(find(next, "b"))).toBe(end(find(tracks, "b")));
  });

  it("moves one frame even when the drag projection would snap back", () => {
    const session = sessionOf(fixture());
    expect(projectSlide(session, frameStep, { anchors: [5], pixelsPerSecond: 40 })).toBeNull();
    expect(projectSlide(session, frameStep)?.get("c")?.timelineOffset).toBeCloseTo(5 + 1 / 30, 12);
  });

  it("clamps a coarse step at a gap edge without trimming the neighbour", () => {
    const tracks = [track([clip("a", 0), clip("c", 4.25)])];
    const next = applySlide(tracks, commandAt(tracks, -SLIDE_STEP_SECONDS));
    expect(find(next, "c").timelineOffset).toBe(4);
    expect(find(next, "a")).toBe(find(tracks, "a"));
  });

  it("clamps a coarse step at a touching neighbour's source limit and blocks further movement", () => {
    const tracks = fixture();
    find(tracks, "a").duration = 6.5;
    const next = applySlide(tracks, commandAt(tracks, SLIDE_STEP_SECONDS));
    expect(find(next, "c").timelineOffset).toBe(5.25);
    expect(find(next, "a").trimEnd).toBe(6.5);
    expect(projectSlide(sessionOf(next), frameStep)).toBeNull();
  });
});

describe("slide with adjacent clips", () => {
  it.each([
    [0.75, 5.75, 7.5, 1.375, 7.75],
    [-0.75, 4.25, 4.5, 0.625, 6.25],
    [100, 6.5, 9, 1.75, 8.5],
    [-100, 3.25, 2.5, 0.125, 5.25],
  ])("applies %s seconds as one shared delta at mixed speeds", (delta, offset, leftOut, rightIn, rightOffset) => {
    const original = fixture();
    const { session, timelineOffset } = commandAt(original, delta);
    const patches = projectSlide(session, delta);
    expect(patches).toEqual(new Map([
      ["c", { timelineOffset: offset }],
      ["a", { trimEnd: leftOut }],
      ["b", { trimStart: rightIn, timelineOffset: rightOffset }],
    ]));
    const next = applySlide(original, { session, timelineOffset });
    expect(find(next, "c")).toEqual({ ...find(original, "c"), timelineOffset: offset });
    expect(end(find(next, "a"))).toBe(offset);
    expect(end(find(next, "c"))).toBe(rightOffset);
    expect(end(find(next, "b"))).toBe(end(find(original, "b")));
    expect(find(next, "far")).toBe(find(original, "far"));
    expect(next[1]).toBe(original[1]);
  });

  it("clamps left at the right clip's In point and right at its minimum source span", () => {
    const tracks = fixture();
    const b = find(tracks, "b");
    b.trimStart = 0.125;
    b.trimEnd = 1;
    const a = find(tracks, "a");
    a.duration = 20;
    const session = sessionOf(tracks);
    expect(projectSlide(session, -100)?.get("b")).toEqual({ trimStart: 0, timelineOffset: 6.75 });
    expect(projectSlide(session, 100)?.get("b")).toEqual({ trimStart: 0.5, timelineOffset: 7.75 });
  });

  it("leaves an already short neighbour untouched when the move would shorten it further", () => {
    const tracks = [track([clip("a", 0, { trimEnd: 0.25 }), clip("c", 0.25)])];
    const session = sessionOf(tracks);
    expect(projectSlide(session, -1)).toBeNull();
    expect(projectSlide(session, 0.25)?.get("a")).toEqual({ trimEnd: 0.5 });
  });
});

describe("slide across gaps", () => {
  it("stops at the nearest edge in either direction without changing the other clips", () => {
    const tracks = [track([clip("b", 12), clip("c", 6), clip("a", 0)])];
    for (const [drag, offset] of [[-100, 4], [100, 8]]) {
      const command = commandAt(tracks, drag);
      expect(command.timelineOffset).toBe(offset);
      const next = applySlide(tracks, command);
      expect(find(next, "a")).toBe(find(tracks, "a"));
      expect(find(next, "b")).toBe(find(tracks, "b"));
    }
  });

  it("adjusts only the touching side when the other side is a gap", () => {
    const withLeft = [track([clip("a", 0), clip("c", 4), clip("b", 12)])];
    const withRight = [track([clip("a", 0), clip("c", 6), clip("b", 10, { trimStart: 3, trimEnd: 7 })])];
    expect(projectSlide(sessionOf(withLeft), 100)).toEqual(new Map([["c", { timelineOffset: 8 }], ["a", { trimEnd: 8 }]]));
    expect(projectSlide(sessionOf(withRight), -100)).toEqual(new Map([
      ["c", { timelineOffset: 4 }], ["b", { trimStart: 1, timelineOffset: 8 }],
    ]));
  });

  it("clamps a lone clip to zero or the last start whose end fits the timeline", () => {
    const tracks = [track([clip("c", 3)])];
    expect(commandAt(tracks, -Number.MAX_VALUE).timelineOffset).toBe(0);
    const next = applySlide(tracks, commandAt(tracks, Number.MAX_VALUE));
    expect(end(find(next, "c"))).toBe(MAX_TIMELINE_SECONDS);
  });
});

describe("float64 slide boundaries", () => {
  const fractionalClips = () => [
    clip("a", 11.504162847995758, { duration: 60, trimStart: 4.110527336597443, trimEnd: 55.90606162548065 }),
    clip("c", 63.29969713687897, { duration: 60, trimStart: 6.745244860649109, trimEnd: 39.9685001373291 }),
    clip("b", 96.52295241355895, { duration: 60, trimStart: 15.66368579864502, trimEnd: 41.69483661651611, speed: 1.7 }),
  ] as const;

  function expectFractionalSlide(clips: TimelineClip[], drag: number, expectedDelta: number) {
    const tracks = [track(clips)];
    const command = commandAt(tracks, drag);
    const next = applySlide(tracks, command);
    const target = find(tracks, "c");
    const moved = find(next, "c");
    const delta = moved.timelineOffset - target.timelineOffset;
    expect(Math.sign(delta)).toBe(Math.sign(drag));
    expect(delta).toBeCloseTo(expectedDelta, 9);
    expect(moved).toEqual({ ...target, timelineOffset: command.timelineOffset });
    const originalLeft = find(tracks, "a");
    if (originalLeft) {
      const left = find(next, "a");
      expect(rollClipsMeet(left, moved)).toBe(true);
      expect(left.trimEnd).toBeLessThanOrEqual(left.duration);
      expect(left.trimEnd - left.trimStart).toBeGreaterThanOrEqual(0.5);
      expect(left.trimEnd - originalLeft.trimEnd).toBeCloseTo(delta * left.speed, 10);
      expect(left).toEqual({ ...originalLeft, trimEnd: left.trimEnd });
    }
    const originalRight = find(tracks, "b");
    const right = find(next, "b");
    expect(rollClipsMeet(moved, right)).toBe(true);
    expect(right.trimStart).toBeGreaterThanOrEqual(0);
    expect(right.trimEnd - right.trimStart).toBeGreaterThanOrEqual(0.5);
    expect(right.trimStart - originalRight.trimStart).toBeCloseTo(delta * right.speed, 10);
    expect(end(right)).toBe(end(originalRight));
    expect(right).toEqual({ ...originalRight, trimStart: right.trimStart, timelineOffset: right.timelineOffset });
  }

  it("clamps an overshoot to the left source limit with right speed 1.7", () => {
    const [left, target, right] = fractionalClips();
    expectFractionalSlide([left, target, right], 30, left.duration - left.trimEnd);
  });

  it.each([0.007, 0.01, 100])("projects %s near the left source limit with right speed 0.01", (drag) => {
    const left = clip("a", 67.53032598644495, { duration: 30.800333826007247, trimStart: 0.09498840663582087, trimEnd: 30.787753826007247, speed: 1.7 });
    const target = clip("c", 85.58489388019285, { duration: 60, trimStart: 8.337205862626433, trimEnd: 26.75294087268412 });
    const right = clip("b", 104.00062889025054, { duration: 60, trimStart: 1.2133192596957088, trimEnd: 54.79667196981609, speed: 0.01 });
    expectFractionalSlide([left, target, right], drag, Math.min(drag, 0.0074));
  });

  it("projects an in-range negative drag with right speed 1/3", () => {
    const target = clip("c", 6.778516992926598, { duration: 60, trimStart: 5.228337049484253, trimEnd: 30.208499431610107 });
    const right = clip("b", 31.758679375052452, { duration: 60, trimStart: 14.018663316965103, trimEnd: 44.7933155298233, speed: 1 / 3 });
    const drag = -3.7446755170822144;
    expectFractionalSlide([target, right], drag, drag);
  });

  it("finds an inward cut when clamping onto a much finer timeline grid", () => {
    const left = clip("a", 0.797369540669024, { duration: 60, trimStart: 4.459110803436488, trimEnd: 41.056591756641865, speed: 0.7 });
    const target = clip("c", 53.07948518810528, { duration: 60, trimStart: 0.28413960710167885, trimEnd: 27.17093867249787, speed: 7 });
    const right = clip("b", 56.92045648316188, { duration: 60, trimStart: 1.6172773786820471, trimEnd: 37.81234407797456, speed: 0.01 });
    const limit = (left.trimEnd - left.trimStart - 0.5) / left.speed;
    expectFractionalSlide([left, target, right], -10000, -limit);
  });

  const speeds = [0.01, 1 / 3, 1, 1.7];
  it.each(speeds.flatMap((leftSpeed) => speeds.flatMap((targetSpeed) =>
    speeds.map((rightSpeed) => [leftSpeed, targetSpeed, rightSpeed] as const),
  )))("clamps overshoots at speeds %s / %s / %s", (leftSpeed, targetSpeed, rightSpeed) => {
    const [left, target, right] = fractionalClips();
    left.speed = leftSpeed;
    target.speed = targetSpeed;
    target.timelineOffset = end(left);
    right.speed = rightSpeed;
    right.timelineOffset = end(target);
    const backward = Math.min((left.trimEnd - left.trimStart - 0.5) / leftSpeed, right.trimStart / rightSpeed);
    const forward = Math.min((left.duration - left.trimEnd) / leftSpeed, (right.trimEnd - right.trimStart - 0.5) / rightSpeed);
    expectFractionalSlide([left, target, right], -10000, -backward);
    expectFractionalSlide([left, target, right], 10000, forward);
  });

  it("recognizes decimal rounding and preserves both cuts across a move", () => {
    const tracks = [track([
      clip("a", 0.1, { trimEnd: 0.8, speed: 4 }),
      clip("c", 0.3, { trimEnd: 0.5 }),
      clip("b", 0.8, { trimStart: 1, trimEnd: 4 }),
    ])];
    const session = sessionOf(tracks);
    expect(session.left?.id).toBe("a");
    expect(session.right?.id).toBe("b");
    const next = applySlide(tracks, commandAt(tracks, 0.125));
    expect(find(next, "a").trimEnd).toBe(1.3);
    expect(find(next, "b").trimStart).toBe(1.125);
    expect(end(find(next, "b"))).toBe(end(find(tracks, "b")));
  });

  it("recognizes a split at large source times and can land on the source-time grid", () => {
    const trimStart = 864000;
    const cut = trimStart + 3.3;
    const tracks = [track([
      clip("a", 0, { sourceUri: "file:///same.mp4", duration: 900000, trimStart, trimEnd: cut }),
      clip("c", 3.3, { sourceUri: "file:///same.mp4", duration: 900000, trimStart: cut, trimEnd: trimStart + 8 }),
    ])];
    expect(sessionOf(tracks).left?.id).toBe("a");
    const next = applySlide(tracks, commandAt(tracks, 0.1));
    expect(find(next, "c").timelineOffset).toBeCloseTo(3.4, 9);
    expect(end(find(next, "a"))).toBe(find(next, "c").timelineOffset);
    expect(commandAt(next, -0.1).session.left?.id).toBe("a");
  });

  it("preserves the far end when fractional speeds round the right In", () => {
    const a = clip("a", 1, { trimStart: 1.1, trimEnd: 1.8, speed: 1.3 });
    const c = clip("c", end(a), { trimStart: 0.2, trimEnd: 0.2 + 0.7, speed: 1.2 });
    const b = clip("b", end(c), { trimStart: 1.35, trimEnd: 1.35 + 3.2, speed: 1.7 });
    const tracks = [track([a, c, b])];
    const delta = 0.17;
    const next = applySlide(tracks, commandAt(tracks, delta));
    const moved = find(next, "c");
    const right = find(next, "b");
    const rawIn = b.trimStart + (moved.timelineOffset - c.timelineOffset) * b.speed;
    expect(moved.timelineOffset).toBeCloseTo(c.timelineOffset + delta, 14);
    expect(end({ ...right, trimStart: rawIn })).not.toBe(end(b));
    expect(end(right)).toBe(end(b));
  });

  it("reconstructs the right cut when moving a decimal boundary from 100 to zero", () => {
    const tracks = [track([
      clip("c", 100, { trimEnd: 0.2 }),
      clip("b", 100.2, { duration: 110, trimStart: 100, trimEnd: 104 }),
    ])];
    const next = applySlide(tracks, commandAt(tracks, -100));
    expect(find(next, "c").timelineOffset).toBe(0);
    expect(find(next, "b")).toMatchObject({ timelineOffset: 0.2, trimStart: 0 });
    expect(end(find(next, "b"))).toBe(104.2);
  });

  it("does not absorb a real one-step gap or overlap around an exact cut", () => {
    const start = 2 ** 30;
    const step = 2 ** -22;
    const a = clip("a", start);
    const c = clip("c", start + 4 + step);
    const b = clip("b", start + 8 + 2 * step);
    const session = sessionOf([track([b, c, a])]);
    expect(session.left).toBeUndefined();
    expect(session.right).toBeUndefined();
    expect(projectSlide(session, 1)).toEqual(new Map([["c", { timelineOffset: start + 4 + 2 * step }]]));
    expect(beginSlide([track([a, { ...c, timelineOffset: start + 4 - step }])], "main", "c"))
      .toEqual({ ok: false, reason: "overlap" });
  });

  it("moves both neighbours by the realized delta at a large offset and reverses exactly", () => {
    const start = 2 ** 50;
    const tracks = [track([
      clip("a", start, { trimEnd: 4.125, duration: 5 }),
      clip("c", start + 4),
      clip("b", start + 8, { trimStart: 1, trimEnd: 9 }),
    ])];
    const session = sessionOf(tracks);
    expect(projectSlide(session, 0.1)).toBeNull();
    const next = applySlide(tracks, commandAt(tracks, 100));
    expect(find(next, "a").trimEnd).toBe(4.875);
    expect(find(next, "b").trimStart).toBe(1.75);
    expect(find(next, "b").timelineOffset).toBe(start + 8.75);
    expect(end(find(next, "b"))).toBe(start + 16);
    expect(applySlide(next, commandAt(next, -0.75))).toEqual(tracks);
  });

  it("rejects a move when a coarse Out cannot express the source change", () => {
    const tracks = [track([
      clip("a", 0, { trimStart: 1e16, trimEnd: 1e16 + 4, duration: 1e16 + 20 }),
      clip("c", 4),
    ])];
    expect(projectSlide(sessionOf(tracks), 0.125)).toBeNull();
  });

  it("steps inward on a coarse source grid when its nearest cut exceeds the shared limit", () => {
    const source = 1e16;
    const tracks = [track([
      clip("a", 0, { trimStart: source, trimEnd: source + 4, duration: source + 20 }),
      clip("c", 4),
      clip("b", 8, { trimStart: 1, trimEnd: 5.25 }),
    ])];
    const next = applySlide(tracks, commandAt(tracks, 20));
    expect(find(next, "a").trimEnd).toBe(source + 6);
    expect(find(next, "c").timelineOffset).toBe(6);
    expect(find(next, "b")).toMatchObject({ timelineOffset: 10, trimStart: 3 });
  });

  it.each([0, -0, Number.NaN, Infinity, -Infinity, Number.MIN_VALUE, -Number.MIN_VALUE])(
    "ignores invalid or empty drag %s", (delta) => {
      expect(projectSlide(sessionOf(fixture()), delta)).toBeNull();
    },
  );
});

describe("eligibility and committing", () => {
  it.each<[Partial<TimelineClip>]>([
    { speed: Number.MIN_VALUE }, { speed: 0 }, { timelineOffset: Number.NaN }, { timelineOffset: Number.MIN_VALUE },
    { timelineOffset: 2 ** 60 }, { trimStart: -1 }, { trimEnd: 5, duration: 4.999999999999999 },
    { duration: Infinity }, { trimEnd: Number.MIN_VALUE }, { trimEnd: 0 },
  ].map((timing): [Partial<TimelineClip>] => [timing]))("blocks invalid timing %o", (timing) => {
    expect(beginSlide([track([clip("c", 5, timing)])], "main", "c")).toEqual({ ok: false, reason: "invalid" });
  });

  it.each<[Partial<TimelineClip>]>([
    { isReversed: true },
    { freezeFrameAt: 0 },
    { speedCurve: { name: "constant", points: [null] } as never },
    { speedCurve: { name: "constant", points: [{ position: Infinity, speed: 1 }] } },
    { speedCurve: { name: "constant", points: [{ position: 0, speed: 2 }] } },
  ].map((timing): [Partial<TimelineClip>] => [timing]))("blocks unsupported timing %o on an adjacent clip", (timing) => {
    expect(beginSlide([track([clip("a", 0, timing), clip("c", 4)])], "main", "c"))
      .toEqual({ ok: false, reason: "unsupported" });
  });

  it("accepts an inactive speed curve", () => {
    const curve = { name: "constant", points: [{ position: 0, speed: 1 }, { position: 1, speed: 1 }] } as const;
    const tracks = [track([clip("c", 1, { speedCurve: { ...curve, points: [...curve.points] } })])];
    expect(commandAt(tracks, 1).timelineOffset).toBe(2);
  });

  it("blocks missing, ambiguous, locked and overlapped participants", () => {
    const tracks = fixture();
    expect(beginSlide(tracks, "missing", "c").ok).toBe(false);
    expect(beginSlide(tracks, "main", "missing").ok).toBe(false);
    expect(beginSlide([...tracks, tracks[0]], "main", "c").ok).toBe(false);
    expect(beginSlide([track([clip("c", 0), clip("c", 4)])], "main", "c").ok).toBe(false);
    expect(beginSlide([{ ...tracks[0], isLocked: true }], "main", "c")).toEqual({ ok: false, reason: "locked" });
    const overlap = [track([clip("x", 0, { trimEnd: 8 }), clip("a", 1), clip("c", 5)])];
    expect(beginSlide(overlap, "main", "c")).toEqual({ ok: false, reason: "overlap" });
  });

  it("blocks stale, repeated and infeasible commands without writing", () => {
    const tracks = fixture();
    const cmd = commandAt(tracks, 1);
    const locked = [{ ...tracks[0], isLocked: true }, tracks[1]];
    const next = applySlide(tracks, cmd);
    expect(applySlide(next, cmd)).toBe(next);
    expect(applySlide(locked, cmd)).toBe(locked);
    find(tracks, "a").trimEnd = 5;
    expect(isSlideCurrent(tracks, cmd.session)).toBe(false);
    expect(applySlide(tracks, cmd)).toBe(tracks);
    for (const timelineOffset of [0, 10, 5, Infinity, Number.NaN]) {
      const fresh = fixture();
      expect(applySlide(fresh, { ...cmd, timelineOffset })).toBe(fresh);
    }
  });

  it("preserves metadata and other-track edits, including with frozen inputs", () => {
    const tracks = fixture();
    const cmd = commandAt(tracks, 0.75);
    const clips = tracks[0].clips.map((item) => Object.freeze({ ...item, volume: 0.25 }));
    Object.freeze(clips);
    const latest = [Object.freeze({ ...tracks[0], clips, label: "renamed" }), { ...tracks[1], isHidden: true }];
    Object.freeze(latest);
    const next = applySlide(latest, cmd);
    expect(next[0].label).toBe("renamed");
    expect(find(next, "c").volume).toBe(0.25);
    expect(find(next, "far")).toBe(find(latest, "far"));
    expect(next[1]).toBe(latest[1]);
    expect(find(latest, "c").timelineOffset).toBe(5);
  });
});

describe("slide snapping and history", () => {
  it("considers stationary anchors on both edges and skips unreachable anchors", () => {
    const tracks = fixture();
    const session = sessionOf(tracks);
    expect(collectSlideAnchors(tracks, session, 2)).toEqual([0, 2, 11, 15, 3, 7]);
    const snap = (anchors: number[], delta = 1.4) =>
      projectSlide(session, delta, { anchors, pixelsPerSecond: 40 })?.get("c")?.timelineOffset;
    expect(snap([6.51, 6.375])).toBe(6.375);
    expect(snap([8.375])).toBe(6.375);
    expect(snap([5], 0.125)).toBeUndefined();
  });

  it("syncs all changed edges in one undo entry and restores all of them on redo", () => {
    const tracks = fixture();
    const next = applySlide(tracks, commandAt(tracks, 1));
    const project = { id: "p", tracks, trimStart: 1, trimEnd: 3, speed: 0.5 } as VideoProject;
    const baseline = pickSyncFields({ tracks, textOverlays: [], stickers: [], beatMarkers: [], markers: [] });
    const payload = buildSyncPayload({ ...baseline, tracks: next }, baseline)!;
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, past: [], future: [], lastSyncAt: Date.now(),
      isLoading: false, activePanel: "none", historyRevision: 0, openRevision: 0, projectsRevision: 0,
    };
    const edited = editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload });
    expect(edited.past).toEqual([project]);
    const undone = editorReducer(edited, { type: "UNDO" });
    expect(undone.currentProject?.tracks).toBe(tracks);
    const redone = editorReducer(undone, { type: "REDO" });
    expect(redone.currentProject?.tracks).toBe(next);
    expect(redone.currentProject?.trimStart).toBe(find(next, "b").trimStart);
  });

  it("undoes two consecutive frame steps one at a time", () => {
    const tracks = fixture();
    const project = { id: "p", tracks } as VideoProject;
    const baseline = pickSyncFields({ tracks, textOverlays: [], stickers: [], beatMarkers: [], markers: [] });
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, past: [], future: [], lastSyncAt: Date.now(),
      isLoading: false, activePanel: "none", historyRevision: 0, openRevision: 0, projectsRevision: 0,
    };
    const first = applySlide(tracks, commandAt(tracks, frameStep));
    const second = applySlide(first, commandAt(first, frameStep));
    const firstFields = { ...baseline, tracks: first };
    const firstEdit = editorReducer(state, {
      type: "SYNC_CURRENT_PROJECT", payload: buildSyncPayload(firstFields, baseline)!,
    });
    const secondEdit = editorReducer(firstEdit, {
      type: "SYNC_CURRENT_PROJECT", payload: buildSyncPayload({ ...baseline, tracks: second }, firstFields)!,
    });
    expect(secondEdit.past).toHaveLength(2);
    expect(secondEdit.currentProject?.tracks).toBe(second);
    const undone = editorReducer(secondEdit, { type: "UNDO" });
    expect(undone.currentProject?.tracks).toBe(first);
    expect(editorReducer(undone, { type: "UNDO" }).currentProject?.tracks).toBe(tracks);
  });
});
