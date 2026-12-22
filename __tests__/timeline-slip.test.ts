import { describe, it, expect, vi } from "vitest";
import { frameNudgeStep } from "../lib/clip-nudge";
import type { TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import { deriveEditorState } from "../lib/editor-sync";
import { EDITOR_FPS } from "../lib/editor-timing";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan/build";
import {
  applySlip,
  captureSlip,
  getSlipBlockReason,
  planSlipSeek,
  resolveSelectedClip,
  resolveSlipSeek,
  shouldSeekPreviewForSlip,
  slipDeltaFromDrag,
  slipRange,
  SLIP_STEP_SECONDS,
  type SlipCommand,
} from "../lib/timeline-slip";
import { ownedTouchStep } from "../lib/timeline-trim-gesture";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const VIDEO = "file:///a.mp4";
const MUSIC = "file:///music.m4a";

const makeClip = (over: Partial<TimelineClip> = {}): TimelineClip => ({
  id: "a",
  sourceUri: VIDEO,
  name: "a",
  duration: 12,
  trimStart: 2,
  trimEnd: 6,
  timelineOffset: 5,
  speed: 2,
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

const dragCommand = (tracks: TimelineTrack[], dx: number, trackId = "v1", clipId = "a"): SlipCommand => {
  const snapshot = captureSlip(tracks, trackId, clipId, VIDEO)!;
  return { snapshot, sourceDelta: slipDeltaFromDrag(dx, 40, snapshot.speed) };
};

const single = (over: Partial<TimelineClip> = {}) => [makeTrack("v1", [makeClip(over)])];

describe("slip geometry", () => {
  it.each([-frameNudgeStep(EDITOR_FPS), frameNudgeStep(EDITOR_FPS), -SLIP_STEP_SECONDS, SLIP_STEP_SECONDS])(
    "moves the source by the keyboard step %f and keeps the timeline range", (sourceDelta) => {
      const tracks = single();
      const snapshot = captureSlip(tracks, "v1", "a", VIDEO)!;
      const [clip] = applySlip(tracks, { snapshot, sourceDelta }, VIDEO)[0].clips;
      expect(clip.trimStart).toBeCloseTo(snapshot.trimStart + sourceDelta, 12);
      expect(clip.trimEnd).toBeCloseTo(snapshot.trimEnd + sourceDelta, 12);
      expect(clip.timelineOffset).toBe(5);
      expect(clip.timelineOffset + (clip.trimEnd - clip.trimStart) / clip.speed).toBe(7);
    },
  );

  it.each([
    [30, 3.5, 7.5],
    [-200, 0, 4],
    [200, 8, 12],
  ])("drag of %ipx moves the source range to %f..%f and keeps the timeline range", (dx, start, end) => {
    const tracks = single();
    const [clip] = applySlip(tracks, dragCommand(tracks, dx))[0].clips;
    expect(clip).toEqual({ ...makeClip(), trimStart: start, trimEnd: end });
    expect(clip.timelineOffset).toBe(5);
    expect(clip.timelineOffset + (clip.trimEnd - clip.trimStart) / clip.speed).toBe(7);
  });

  it("keeps the actual length of a very short span", () => {
    const tracks = single({ trimStart: 2, trimEnd: 2.125 });
    const [clip] = applySlip(tracks, dragCommand(tracks, 30))[0].clips;
    expect([clip.trimStart, clip.trimEnd]).toEqual([3.5, 3.625]);
  });

  it("writes nothing for no movement, at a boundary, or for a non-finite drag", () => {
    const tracks = single();
    expect(applySlip(tracks, dragCommand(tracks, 0))).toBe(tracks);
    expect(applySlip(tracks, dragCommand(tracks, Number.NaN))).toBe(tracks);
    expect(applySlip(tracks, dragCommand(tracks, Number.POSITIVE_INFINITY))).toBe(tracks);

    const atStart = single({ trimStart: 0, trimEnd: 4 });
    expect(applySlip(atStart, dragCommand(atStart, -30))).toBe(atStart);
    const atEnd = single({ trimStart: 8, trimEnd: 12 });
    expect(applySlip(atEnd, dragCommand(atEnd, 30))).toBe(atEnd);
    const full = single({ trimStart: 0, trimEnd: 12 });
    expect(applySlip(full, dragCommand(full, 30))).toBe(full);
  });

  it("rejects a move that both edges cannot represent equally", () => {
    const snapshot = captureSlip(single({ duration: 2e17, trimStart: 0, trimEnd: 1e17 }), "v1", "a")!;
    expect(slipRange(snapshot, 1)).toBeNull();
  });

  it("writes nothing when the moved span could not keep its length", () => {
    const tracks = single({ trimStart: 0, trimEnd: 8e-17, speed: 8e-17 });
    const snapshot = captureSlip(tracks, "v1", "a")!;
    expect(slipRange(snapshot, 0.5)).toBeNull();
    expect(applySlip(tracks, { snapshot, sourceDelta: 0.5 })).toBe(tracks);
  });

  it("writes nothing when a long span would lose half a second to rounding", () => {
    const tracks = single({ trimStart: 0, trimEnd: 1_000_000.5, duration: 1e16 + 2e6, speed: 1 });
    const snapshot = captureSlip(tracks, "v1", "a")!;
    expect(applySlip(tracks, { snapshot, sourceDelta: 1e16 })).toBe(tracks);
  });

  it.each([
    [2, 2.000001],
    [3.0158711751302083, 7.015871175130208],
  ])("tolerates rounding when moving %f..%f", (trimStart, trimEnd) => {
    const snapshot = captureSlip(single({ trimStart, trimEnd }), "v1", "a")!;
    const range = slipRange(snapshot, 0.5)!;
    expect(range.trimStart).toBe(trimStart + 0.5);
    expect(range.trimEnd - range.trimStart).toBeCloseTo(trimEnd - trimStart, 9);
    const before = (trimEnd - trimStart) / snapshot.speed;
    expect(Math.abs((range.trimEnd - range.trimStart) / snapshot.speed - before)).toBeLessThan(1e-12);
  });

  it("writes nothing when a slow-motion span would change its timeline duration", () => {
    const tracks = single({ trimStart: 0, trimEnd: 1e-9, speed: 1e-16, duration: 12 });
    const snapshot = captureSlip(tracks, "v1", "a")!;
    expect(snapshot).not.toBeNull();
    expect(slipRange(snapshot, 0.5)).toBeNull();
    expect(applySlip(tracks, { snapshot, sourceDelta: 0.5 })).toBe(tracks);
  });

  it("writes nothing when a rounded subtraction would hide a whole source second", () => {
    const tracks = single({ trimStart: 0, trimEnd: 1e16, duration: 2e16, speed: 1 });
    const snapshot = captureSlip(tracks, "v1", "a")!;
    expect(slipRange(snapshot, 3)).toBeNull();
    expect(applySlip(tracks, { snapshot, sourceDelta: 3 })).toBe(tracks);
  });

  it("accepts an exactly representable slow-motion move far below a nanosecond", () => {
    const tracks = single({ trimStart: 0, trimEnd: 0.5, speed: 1e-9 });
    const snapshot = captureSlip(tracks, "v1", "a")!;
    const move = 2 ** -36;
    expect(slipRange(snapshot, move)).toEqual({ trimStart: move, trimEnd: 0.5 + move });
  });
});

describe("slip at a huge timeline offset", () => {
  it("keeps the projected end when a +2s slip rounds the source Out up", () => {
    const timelineOffset = 2 ** 52;
    const trimEnd = 1.4999999999999998;
    const tracks = single({ timelineOffset, trimStart: 0, trimEnd, speed: 1, duration: 10 });
    const snapshot = captureSlip(tracks, "v1", "a")!;
    const range = slipRange(snapshot, 2)!;
    expect(range.trimStart).toBe(2);
    const span = range.trimEnd - range.trimStart;
    expect(timelineOffset + span).toBe(timelineOffset + 1);
    expect(span).toBeLessThanOrEqual(trimEnd);
    expect(applySlip(tracks, { snapshot, sourceDelta: 2 })[0].clips[0]).toMatchObject(range);
  });

  it("accepts a +1s slip of a short span at 2**52, checking the span in source time", () => {
    // 2**52 + 0.5 rounds back onto 2**52, but the source span itself is perfectly valid.
    const tracks = single({ timelineOffset: 2 ** 52, trimStart: 0, trimEnd: 0.5000000000000001, speed: 1, duration: 12 });
    expect(getSlipBlockReason(tracks, "v1", "a")).toBeNull();
    const snapshot = captureSlip(tracks, "v1", "a")!;
    expect(snapshot).not.toBeNull();
    const range = slipRange(snapshot, 1)!;
    expect(range).not.toBeNull();
    expect(range.trimStart).toBe(1 - Number.EPSILON / 2);
    expect(range.trimStart).toBeLessThan(range.trimEnd);
    const next = applySlip(tracks, { snapshot, sourceDelta: 1 });
    expect(next).not.toBe(tracks);
    const clip = next[0].clips[0];
    expect(clip.timelineOffset).toBe(2 ** 52);
    expect(clip.trimStart).toBeLessThan(clip.trimEnd);
    // Keep the source span by stepping the In down one float64 value from 1.
    expect(range.trimEnd - range.trimStart).toBe(0.5000000000000001);
    expect(clip.timelineOffset + (clip.trimEnd - clip.trimStart) / clip.speed).toBe(2 ** 52 + 1);
    expect(getSlipBlockReason(next, "v1", "a")).toBeNull();
    const again = captureSlip(next, "v1", "a")!;
    expect(again).not.toBeNull();
    const back = slipRange(again, -1)!;
    expect(back).not.toBeNull();
    expect(back.trimStart).toBeLessThan(back.trimEnd);
  });
});

describe("slip results stay valid at a huge timeline offset", () => {
  it("slips to the media end when the source span and timeline end can be preserved", () => {
    const tracks = single({ timelineOffset: 2 ** 52, trimStart: 0, trimEnd: 0.75, speed: 1, duration: 2.75 });
    const snapshot = captureSlip(tracks, "v1", "a")!;
    expect(snapshot).not.toBeNull();
    const next = applySlip(tracks, { snapshot, sourceDelta: 2 });
    expect(next[0].clips[0]).toMatchObject({ timelineOffset: 2 ** 52, trimStart: 2, trimEnd: 2.75 });
    expect(getSlipBlockReason(next, "v1", "a")).toBeNull();
  });

  it("keeps the relative source position when planning the paused preview seek", () => {
    const tracks = single({ timelineOffset: 2 ** 52, trimStart: 0, trimEnd: 2, speed: 1, duration: 10 });
    const snapshot = captureSlip(tracks, "v1", "a", VIDEO)!;
    const seek = planSlipSeek(tracks, { snapshot, sourceDelta: 1 }, 0.25, VIDEO)!;
    expect(seek).not.toBeNull();
    expect(seek.sourceTime).toBe(1.25);
  });
});

describe("slip eligibility", () => {
  it.each<[Partial<TimelineClip>, string]>([
    [{ sourceUri: "" }, "no-source"],
    [{ sourceUri: "   " }, "no-source"],
    [{ sourceUri: 5 as unknown as string }, "no-source"],
    [{ isReversed: true }, "reversed"],
    [{ freezeFrameAt: 0 }, "freeze"],
    [{ freezeFrameAt: 1 }, "freeze"],
    [{ speedCurve: { name: "hero", points: [{ position: 0, speed: 0.2 }] } }, "speed-ramp"],
    [{ speedCurve: { name: "constant" } as never }, "speed-ramp"],
    [{ speedCurve: { name: "constant", points: [null] } as never }, "speed-ramp"],
    [{ speedCurve: { name: "constant", points: [{ speed: 1 }] } as never }, "speed-ramp"],
    [{ speedCurve: false as never }, "speed-ramp"],
    [{ speedCurve: { name: "constant", points: [{ position: -2, speed: 1 }] } }, "speed-ramp"],
    [{ speedCurve: { name: "constant", points: [{ position: 1.5, speed: 1 }] } }, "speed-ramp"],
    [{ speedCurve: { name: "constant", points: [{ position: "0", speed: 1 }] } as never }, "speed-ramp"],
    [{ speedCurve: { name: "constant", points: { 0: { position: 0, speed: 1 }, length: 1 } } as never }, "speed-ramp"],
    [{ speed: Number.MIN_VALUE }, "invalid"],
    [{ timelineOffset: Number.MAX_VALUE, speed: 1e-300 }, "invalid"],
    [{ timelineOffset: 2 ** 50 + 4, trimStart: 0, trimEnd: 0.125, speed: 1 }, "invalid"],
    [{ speed: 0 }, "invalid"],
    [{ speed: -1 }, "invalid"],
    [{ speed: Number.NaN }, "invalid"],
    [{ duration: Number.POSITIVE_INFINITY }, "invalid"],
    [{ trimStart: -1 }, "invalid"],
    [{ trimEnd: 13 }, "invalid"],
    [{ trimEnd: 12 + 1e-10 }, "invalid"],
    [{ trimStart: 0, trimEnd: 1e-10, duration: 0 }, "invalid"],
    [{ trimStart: 6, trimEnd: 6 }, "invalid"],
    [{ timelineOffset: Number.NaN }, "invalid"],
  ])("blocks %o as %s", (over, reason) => {
    const tracks = single(over);
    expect(getSlipBlockReason(tracks, "v1", "a")).toBe(reason);
    expect(captureSlip(tracks, "v1", "a")).toBeNull();
    expect(applySlip(tracks, dragCommand(single(), 30))).toBe(tracks);
  });

  it.each([
    undefined,
    null as never,
    { name: "constant", points: [{ position: 0, speed: 1 }, { position: 1, speed: 1 }] },
  ])("accepts the inactive speed curve %o", (speedCurve) => {
    expect(getSlipBlockReason(single({ speedCurve }), "v1", "a")).toBeNull();
  });

  it("accepts an unset freeze and reverse", () => {
    expect(getSlipBlockReason(single({ freezeFrameAt: undefined, isReversed: false }), "v1", "a")).toBeNull();
  });

  it("blocks only the first audio track's clips that share a video source", () => {
    const tracks = [
      makeTrack("v1", [makeClip()]),
      // Same source with a different range is still the video's volume control
      makeTrack("a1", [makeClip({ trimStart: 1, trimEnd: 3 }), makeClip({ id: "m", sourceUri: MUSIC })], { type: "audio" }),
      makeTrack("a2", [makeClip()], { type: "audio" }),
      makeTrack("b1", [makeClip({ sourceUri: MUSIC })], { type: "bgm" }),
    ];
    expect(getSlipBlockReason(tracks, "a1", "a")).toBe("linked-audio");
    expect(getSlipBlockReason(tracks, "a1", "m")).toBeNull();
    expect(getSlipBlockReason(tracks, "a2", "a")).toBeNull();
    expect(getSlipBlockReason(tracks, "b1", "a")).toBeNull();
  });

  it("uses the project video as the linked source when there is no video clip", () => {
    const tracks = [makeTrack("a1", [makeClip()], { type: "audio" })];
    expect(getSlipBlockReason(tracks, "a1", "a", VIDEO)).toBe("linked-audio");
    expect(getSlipBlockReason(tracks, "a1", "a", "file:///other.mp4")).toBeNull();
  });
});

describe("applying against the latest tracks", () => {
  it("changes only the clip matching both ids", () => {
    const tracks = [makeTrack("v1", [makeClip()]), makeTrack("v2", [makeClip()])];
    const next = applySlip(tracks, dragCommand(tracks, 30, "v2"));
    expect(next[0]).toBe(tracks[0]);
    expect(next[1].clips[0].trimStart).toBe(3.5);
  });

  it("keeps metadata and unrelated edits made after the gesture started", () => {
    const tracks = [makeTrack("v1", [makeClip()]), makeTrack("v2", [makeClip({ id: "b" })])];
    const command = dragCommand(tracks, 30);
    const latest = [
      { ...tracks[0], volume: 0.3, clips: [{ ...tracks[0].clips[0], name: "改名", volume: 0.4 }] },
      { ...tracks[1], isHidden: true },
    ];
    const next = applySlip(latest, command);
    expect(next[0]).toEqual({ ...latest[0], clips: [{ ...latest[0].clips[0], trimStart: 3.5, trimEnd: 7.5 }] });
    expect(next[1]).toBe(latest[1]);
  });

  it.each<[string, Partial<TimelineClip>]>([
    ["source", { sourceUri: "file:///replaced.mp4" }],
    ["duration", { duration: 20 }],
    ["rate", { speed: 1 }],
    ["trim start", { trimStart: 2.5 }],
    ["trim end", { trimEnd: 6.5 }],
    ["position", { timelineOffset: 6 }],
    ["reverse", { isReversed: true }],
  ])("rejects a target whose %s changed", (_label, over) => {
    const command = dragCommand(single(), 30);
    const latest = single(over);
    expect(applySlip(latest, command)).toBe(latest);
  });

  it("rejects a removed or ambiguous target", () => {
    const command = dragCommand(single(), 30);
    const removed = [makeTrack("v1", [])];
    expect(applySlip(removed, command)).toBe(removed);
    const ambiguous = [makeTrack("v1", [makeClip(), makeClip()])];
    expect(applySlip(ambiguous, command)).toBe(ambiguous);
  });

  it("applies a command only once", () => {
    const tracks = single();
    const command = dragCommand(tracks, 30);
    const next = applySlip(tracks, command);
    expect(applySlip(next, command)).toBe(next);
  });

  it("works on tracks derived for a legacy project", () => {
    const legacy = { videoUri: VIDEO, duration: 12, speed: 2, trimStart: 2, trimEnd: 6 } as VideoProject;
    const { tracks } = deriveEditorState(legacy);
    const [video, audio] = tracks;
    expect(getSlipBlockReason(tracks, audio.id, audio.clips[0].id, VIDEO)).toBe("linked-audio");
    const next = applySlip(tracks, dragCommand(tracks, 30, video.id, video.clips[0].id), VIDEO);
    expect(next[0].clips[0]).toMatchObject({ trimStart: 3.5, trimEnd: 7.5 });
    expect(next[1]).toBe(audio);
  });
});

describe("selected clip with repeated IDs", () => {
  const tracks = [makeTrack("main", [makeClip()]), makeTrack("other", [makeClip({ name: "B" })])];

  it("resolves the remembered track, not the first holder", () => {
    expect(resolveSelectedClip(tracks, "a", "other")).toEqual({ track: tracks[1], clip: tracks[1].clips[0] });
    expect(resolveSelectedClip(tracks, "a", "main")).toEqual({ track: tracks[0], clip: tracks[0].clips[0] });
  });

  it("resolves nothing when the pair is ambiguous or absent", () => {
    expect(resolveSelectedClip(tracks, "a", null)).toBeNull();
    expect(resolveSelectedClip(tracks, "a", "gone")).toBeNull();
    expect(resolveSelectedClip(tracks, "missing", "main")).toBeNull();
    expect(resolveSelectedClip(tracks, null, "main")).toBeNull();
  });

  it("falls back to the only holder of the ID", () => {
    const one = single();
    expect(resolveSelectedClip(one, "a", "stale")?.track).toBe(one[0]);
  });
});

describe("paused preview seek", () => {
  it("keeps the timeline playhead at 6s while the source time moves from 4s to 5.5s", () => {
    const tracks = single();
    const command = dragCommand(tracks, 30);
    const seek = planSlipSeek(tracks, command, 4)!;
    expect(seek.timelineTime).toBe(6);
    expect(seek.sourceTime).toBe(5.5);
    expect(resolveSlipSeek(seek, applySlip(tracks, command))).toBe(5.5);
  });

  it("does not seek for a clip the preview does not show", () => {
    const tracks = [
      makeTrack("hidden", [makeClip()], { isHidden: true }),
      makeTrack("v1", [makeClip(), makeClip({ id: "second", timelineOffset: 8 })]),
      makeTrack("b1", [makeClip({ sourceUri: MUSIC })], { type: "bgm" }),
    ];
    for (const [trackId, clipId] of [["hidden", "a"], ["v1", "second"], ["b1", "a"]]) {
      expect(planSlipSeek(tracks, dragCommand(tracks, 30, trackId, clipId), 4)).toBeNull();
    }
  });

  it("drops a planned seek when the tracks are not the result of that slip", () => {
    const tracks = single();
    const seek = planSlipSeek(tracks, dragCommand(tracks, 30), 4)!;
    expect(resolveSlipSeek(seek, tracks)).toBeNull();
    expect(resolveSlipSeek(seek, single({ trimStart: 3, trimEnd: 7.5 }))).toBeNull();
  });
});

describe("which preview player a slip may seek", () => {
  // One video track cut into A (shown in the preview) and B, both from the player's source.
  const tracks = [makeTrack("v1", [makeClip({ id: "A" }), makeClip({ id: "B", timelineOffset: 8 })])];
  const slipOf = (clipId: string) => dragCommand(tracks, 30, "v1", clipId);

  it("does not seek A's player when B is slipped while A is previewed", () => {
    const preview = { activeClipId: "A", playerSourceUri: VIDEO };
    expect(shouldSeekPreviewForSlip(tracks, slipOf("B").snapshot, preview)).toBe(false);
    expect(planSlipSeek(tracks, slipOf("B"), 4, VIDEO, preview)).toBeNull();
  });

  it("does not seek when the previewed clip is a later one and the first clip is slipped", () => {
    const preview = { activeClipId: "B", playerSourceUri: VIDEO };
    expect(shouldSeekPreviewForSlip(tracks, slipOf("A").snapshot, preview)).toBe(false);
    expect(planSlipSeek(tracks, slipOf("A"), 4, VIDEO, preview)).toBeNull();
  });

  it("seeks only for the active previewed clip", () => {
    const preview = { activeClipId: "B", playerSourceUri: VIDEO };
    expect(shouldSeekPreviewForSlip(tracks, slipOf("B").snapshot, preview)).toBe(true);
    const seek = planSlipSeek(tracks, slipOf("B"), 4, VIDEO, preview)!;
    expect(seek).not.toBeNull();
    expect(resolveSlipSeek(seek, applySlip(tracks, slipOf("B"), VIDEO))).toBe(seek.sourceTime);
  });

  it("does not seek when the player shows another source", () => {
    const other = [makeTrack("v1", [makeClip({ id: "A", sourceUri: "file:///b.mp4" })])];
    const command = dragCommand(other, 30, "v1", "A");
    const preview = { activeClipId: "A", playerSourceUri: VIDEO };
    expect(shouldSeekPreviewForSlip(other, command.snapshot, preview)).toBe(false);
    expect(planSlipSeek(other, command, 4, VIDEO, preview)).toBeNull();
  });

  it("falls back to the first clip when no clip is active yet", () => {
    expect(shouldSeekPreviewForSlip(tracks, slipOf("A").snapshot, { activeClipId: null, playerSourceUri: VIDEO })).toBe(true);
    expect(shouldSeekPreviewForSlip(tracks, slipOf("B").snapshot, { activeClipId: null, playerSourceUri: VIDEO })).toBe(false);
  });
});

describe("export follows a slip", () => {
  const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
  const project = (tracks: TimelineTrack[]) =>
    ({
      id: "p",
      videoUri: VIDEO,
      duration: 12,
      tracks,
      textOverlays: [],
      textOverlay: null,
      bgmTrack: null,
      filter: null,
    }) as unknown as VideoProject;

  it("shifts the video and its linked audio, and an independent audio source on its own", () => {
    const tracks = [
      makeTrack("v1", [makeClip({ timelineOffset: 0 })]),
      makeTrack("a1", [makeClip({ timelineOffset: 0, volume: 0.5 })], { type: "audio" }),
      makeTrack("b1", [makeClip({ sourceUri: MUSIC, timelineOffset: 0 })], { type: "bgm" }),
    ];

    const videoSlipped = applySlip(tracks, dragCommand(tracks, 30));
    expect(videoSlipped[1]).toBe(tracks[1]);
    const first = buildRenderPlan(project(videoSlipped), settings);
    expect(first.videoLayers[0].segments[0]).toMatchObject({ start: 0, end: 2, sourceIn: 3.5, sourceOut: 7.5 });
    expect(first.audioLayers.find((l) => l.kind === "clip")!.segments[0]).toMatchObject({
      sourceIn: 3.5,
      sourceOut: 7.5,
      gain: 0.5,
    });

    const musicSlipped = applySlip(tracks, dragCommand(tracks, 30, "b1"));
    const second = buildRenderPlan(project(musicSlipped), settings);
    expect(second.videoLayers[0].segments[0]).toMatchObject({ sourceIn: 2, sourceOut: 6 });
    expect(second.audioLayers.find((l) => l.kind === "bgm")!.segments[0]).toMatchObject({
      uri: MUSIC,
      start: 0,
      end: 2,
      sourceIn: 3.5,
      sourceOut: 7.5,
    });
  });
});

describe("Astra review regressions", () => {
  it("Astra#3: rejects a slip to the media end when keeping the timeline end would grow the span", () => {
    const tracks = single({ timelineOffset: 2 ** 52, trimStart: 0, trimEnd: 0.5000000000000001, speed: 1, duration: 2.5 });
    const snapshot = captureSlip(tracks, "v1", "a")!;
    // [2, 2.5] rounds the end onto the timeline start. Moving In one step
    // earlier gives a span longer than the original.
    expect(slipRange(snapshot, 2)).toBeNull();
    expect(applySlip(tracks, { snapshot, sourceDelta: 2 })).toBe(tracks);
  });

  it("Astra#4: the paused preview seek keeps a 0.25s offset into a clip at 2**52 after a +1s slip", () => {
    const tracks = single({ timelineOffset: 2 ** 52, trimStart: 0, trimEnd: 2, speed: 1, duration: 10 });
    const snapshot = captureSlip(tracks, "v1", "a", VIDEO)!;
    // The player reports source seconds, so 0.25s into the clip survives even though 2**52 + 0.25 does not.
    const seek = planSlipSeek(tracks, { snapshot, sourceDelta: 1 }, 0.25, VIDEO)!;
    expect(seek).not.toBeNull();
    expect(seek.sourceTime).toBe(1.25);
    expect(resolveSlipSeek(seek, applySlip(tracks, { snapshot, sourceDelta: 1 }, VIDEO))).toBe(1.25);
  });

  it.each<[string, unknown]>([
    ["a null point", { points: [null] }],
    ["a named null point", { name: "constant", points: [null] }],
    ["a non-finite position", { name: "constant", points: [{ position: Number.NaN, speed: 1 }] }],
    ["an infinite speed", { name: "constant", points: [{ position: 0, speed: Number.POSITIVE_INFINITY }] }],
    ["a number point", { name: "constant", points: [1] }],
  ])("Astra#5: %s is a speed ramp, not a TypeError", (_, speedCurve) => {
    const tracks = single({ speedCurve: speedCurve as never });
    expect(() => getSlipBlockReason(tracks, "v1", "a")).not.toThrow();
    expect(getSlipBlockReason(tracks, "v1", "a")).toBe("speed-ramp");
    expect(captureSlip(tracks, "v1", "a")).toBeNull();
  });

  it("Astra#6: the slip body cancels on a second finger at start or release, without any move", () => {
    const touch = (identifier: number, pageX: number) => ({ identifier, pageX });
    // onResponderStart for finger 2 while the owner holds still
    expect(ownedTouchStep("1", { identifier: 2, pageX: 60, touches: [touch(1, 140), touch(2, 60)], changedTouches: [touch(2, 60)] })).toEqual({ kind: "cancel" });
    // Finger 2 lifting, and the owner releasing while finger 2 is still down
    expect(ownedTouchStep("1", { identifier: 2, pageX: 60, touches: [touch(1, 140)], changedTouches: [touch(2, 60)] })).toEqual({ kind: "cancel" });
    expect(ownedTouchStep("1", { identifier: 1, pageX: 150, touches: [touch(2, 60)], changedTouches: [touch(1, 150)] })).toEqual({ kind: "cancel" });
    // The owner alone still ends the slip at its release position
    expect(ownedTouchStep("1", { identifier: 1, pageX: 150, touches: [], changedTouches: [touch(1, 150)] })).toEqual({ kind: "own", x: 150 });
  });
});
