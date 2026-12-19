import { describe, it, expect } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import {
  clipSpeed,
  clipEndTime,
  computeTimelineDuration,
  clipAtTimelineTime,
  timelineToSourceTime,
  resolvePlaybackTimelinePosition,
  mirrorReversedSourceTime,
  computeDraggedPlayheadTime,
  rulerMarkTimes,
  safeTimelineDuration,
  splitClipAtPlayhead,
  splitSourceTime,
  splitTimelineClip,
  activeClipPlaybackRate,
  sanitizeClipTiming,
  sanitizeSourceTime,
  MIN_CLIP_SPEED,
  MAX_CLIP_SPEED,
  MAX_TIMELINE_SECONDS,
  MAX_RULER_MARKS,
} from "../lib/timeline-seek";
import { collectSnapAnchors, snapClipGesture } from "../lib/timeline-snap";
import { seekVideoPlayer } from "../lib/video-player-seek";
import { rulerTimelineDuration } from "../lib/timeline-ruler";
import { EDITOR_FPS, formatTimecode } from "../lib/editor-timing";

type C = { id: string; trimStart: number; trimEnd: number; timelineOffset: number; speed: number };
const clip = (id: string, trimStart: number, trimEnd: number, timelineOffset: number, speed = 1): C => ({
  id, trimStart, trimEnd, timelineOffset, speed,
});

/** 10s video split at 5s. */
const split = (clip1Offset = 5) => [clip("c0", 0, 5, 0), clip("c1", 5, 10, clip1Offset)];

/** Simulates the editor: seek sets the active clip id, then polling resolves the player time. */
function seekThenPoll(clips: C[], timelineTime: number, playerTime: (seeked: number) => number, playing: boolean) {
  const seek = timelineToSourceTime(clips, timelineTime);
  const activeId = seek.clip?.id ?? null;
  return resolvePlaybackTimelinePosition(playerTime(seek.sourceTime), clips, activeId, playing);
}

describe("bug1: split clip playback enforces the active clip's trim, not clip0's", () => {
  it("bug1: playing split clip1 at 7s stays in clip1", () => {
    const pos = seekThenPoll(split(), 7, (s) => s + 0.1, true);
    expect(pos.clip?.id).toBe("c1");
    expect(pos.seekSourceTime).toBeUndefined();
    expect(pos.timelineTime).toBeCloseTo(7.1);
  });

  it("playing from clip0 into clip1 hands off without snapping back", () => {
    const clips = split();
    const atBoundary = resolvePlaybackTimelinePosition(5, clips, "c0", true);
    expect(atBoundary.clip?.id).toBe("c1");
    expect(atBoundary.seekSourceTime).toBeUndefined();
    expect(atBoundary.timelineTime).toBe(5);
  });

  it("reaching the end of the last clip loops to the first timeline clip", () => {
    const pos = resolvePlaybackTimelinePosition(10, split(), "c1", true);
    expect(pos.clip?.id).toBe("c0");
    expect(pos.seekSourceTime).toBe(0);
    expect(pos.timelineTime).toBe(0);
  });

  it("single trimmed clip keeps the old loop / snap behavior", () => {
    const clips = [clip("a", 2, 8, 0)];
    expect(resolvePlaybackTimelinePosition(8, clips, "a", true).seekSourceTime).toBe(2);
    expect(resolvePlaybackTimelinePosition(1, clips, "a", true).seekSourceTime).toBe(2);
    expect(resolvePlaybackTimelinePosition(5, clips, "a", true).seekSourceTime).toBeUndefined();
  });

  it("before the active clip's trimStart snaps to that clip's start", () => {
    const clips = [clip("a", 0, 3, 0), clip("b", 6, 9, 3)];
    const pos = resolvePlaybackTimelinePosition(4, clips, "b", true);
    expect(pos.clip?.id).toBe("b");
    expect(pos.seekSourceTime).toBe(6);
    expect(pos.timelineTime).toBe(3);
  });

  it("does not enforce bounds while paused", () => {
    const pos = resolvePlaybackTimelinePosition(10, [clip("a", 2, 8, 0)], "a", false);
    expect(pos.seekSourceTime).toBeUndefined();
  });
});

describe("bug2: moved split clip sharing a source boundary keeps the seeked clip", () => {
  it("bug2: paused seek to 8s on moved clip1 stays at 8s (not clip0's 5s)", () => {
    const clips = split(8);
    const seek = timelineToSourceTime(clips, 8);
    expect(seek.clip?.id).toBe("c1");
    expect(seek.sourceTime).toBe(5);
    const pos = seekThenPoll(clips, 8, (s) => s, false);
    expect(pos.clip?.id).toBe("c1");
    expect(pos.timelineTime).toBe(8);
  });

  it("without a preferred clip the first matching clip wins (old behavior)", () => {
    expect(resolvePlaybackTimelinePosition(5, split(8), null, false).timelineTime).toBe(5);
  });

  it("preferred clip not holding the time falls back to the clip that does", () => {
    const pos = resolvePlaybackTimelinePosition(2, split(8), "c1", false);
    expect(pos.clip?.id).toBe("c0");
    expect(pos.timelineTime).toBe(2);
  });

  it("unknown preferred id behaves like no preference", () => {
    expect(resolvePlaybackTimelinePosition(7, split(8), "gone", false).clip?.id).toBe("c1");
  });
});

describe("bug3: speed-up shortens the timeline below the project duration", () => {
  it("bug3: 10s clip at 2x gives a 5s timeline", () => {
    expect(computeTimelineDuration([{ clips: [clip("a", 0, 10, 0, 2)] }], 10)).toBe(5);
  });

  it("uses the max clip end across tracks", () => {
    const tracks = [{ clips: [clip("a", 0, 10, 0, 2)] }, { clips: [clip("b", 0, 4, 3)] }];
    expect(computeTimelineDuration(tracks, 10)).toBe(7);
  });

  it("slow-down extends past the project duration", () => {
    expect(computeTimelineDuration([{ clips: [clip("a", 0, 10, 0, 0.5)] }], 10)).toBe(20);
  });

  it("falls back to project duration with no clips or no positive end", () => {
    expect(computeTimelineDuration([], 12)).toBe(12);
    expect(computeTimelineDuration([{ clips: [] }], 12)).toBe(12);
    expect(computeTimelineDuration([{ clips: [clip("a", 5, 5, 0)] }], 12)).toBe(12);
  });

  it("sanitizes a bad fallback", () => {
    expect(computeTimelineDuration([], NaN)).toBe(0);
    expect(computeTimelineDuration([], -3)).toBe(0);
    expect(computeTimelineDuration([], Infinity)).toBe(0);
  });
});

describe("bug4: subnormal / invalid speed never yields an infinite duration", () => {
  it("bug4: speed 5e-324 is clamped and durations stay finite", () => {
    const c = clip("a", 0, 10, 0, 5e-324);
    expect(clipSpeed(c)).toBe(MIN_CLIP_SPEED);
    expect(Number.isFinite(clipEndTime(c))).toBe(true);
    const total = computeTimelineDuration([{ clips: [c] }], 10);
    expect(Number.isFinite(total)).toBe(true);
    expect(total).toBeLessThanOrEqual(MAX_TIMELINE_SECONDS);
  });

  it("bug4: ruler marks terminate for Infinity / NaN / negative / huge durations", () => {
    expect(rulerMarkTimes(Infinity, 5)).toEqual([0]);
    expect(rulerMarkTimes(NaN, 5)).toEqual([0]);
    expect(rulerMarkTimes(-10, 5)).toEqual([0]);
    expect(rulerMarkTimes(1e300, 1).length).toBeLessThanOrEqual(MAX_RULER_MARKS);
  });

  it("ruler marks terminate for a non-positive or non-finite interval", () => {
    expect(rulerMarkTimes(10, 0)).toEqual([0]);
    expect(rulerMarkTimes(10, -1)).toEqual([0]);
    expect(rulerMarkTimes(10, NaN)).toEqual([0]);
    expect(rulerMarkTimes(10, 5e-324).length).toBe(MAX_RULER_MARKS);
  });

  it("ruler marks match the old loop for normal input", () => {
    expect(rulerMarkTimes(12, 5)).toEqual([0, 5, 10]);
    expect(rulerMarkTimes(10, 5)).toEqual([0, 5, 10]);
    expect(rulerMarkTimes(0, 1)).toEqual([0]);
  });

  it("clipSpeed: invalid → 1, out of range → clamped, valid UI range unchanged", () => {
    for (const s of [0, -1, NaN, Infinity, -Infinity]) expect(clipSpeed({ speed: s })).toBe(1);
    expect(clipSpeed({ speed: 1000 })).toBe(MAX_CLIP_SPEED);
    expect(clipSpeed({ speed: 0.001 })).toBe(MIN_CLIP_SPEED);
    for (const s of [0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 10]) expect(clipSpeed({ speed: s })).toBe(s);
  });

  it("clipEndTime stays finite and bounded for corrupt fields", () => {
    expect(clipEndTime(clip("a", 0, Infinity, 0))).toBe(0);
    expect(clipEndTime(clip("a", 0, 1e9, 0))).toBe(MAX_TIMELINE_SECONDS);
    expect(clipEndTime(clip("a", 0, NaN, 3))).toBe(3);
    expect(clipEndTime(clip("a", 0, 10, NaN))).toBe(10);
    expect(clipEndTime(clip("a", 8, 2, 1))).toBe(1);
  });

  it("safeTimelineDuration bounds", () => {
    expect(safeTimelineDuration(5)).toBe(5);
    expect(safeTimelineDuration(0)).toBe(0);
    expect(safeTimelineDuration(1e12)).toBe(MAX_TIMELINE_SECONDS);
  });
});

describe("bug5: native playhead drag is relative to the grant position", () => {
  const pps = 10; // 10 px per second

  it("bug5: pressing 10px into the head and dragging 1px left moves the playhead 1px left", () => {
    // Grant at pageX 110 (10px into the head); move to 109.
    expect(computeDraggedPlayheadTime(5, 110, 109, pps, 30)).toBeCloseTo(4.9);
  });

  it("no movement on grant (same pageX)", () => {
    expect(computeDraggedPlayheadTime(5, 110, 110, pps, 30)).toBe(5);
  });

  it("clamps to [0, totalDuration]", () => {
    expect(computeDraggedPlayheadTime(5, 100, 0, pps, 30)).toBe(0);
    expect(computeDraggedPlayheadTime(5, 100, 10_000, pps, 30)).toBe(30);
  });

  it("guards invalid pixelsPerSecond / pageX / startTime / totalDuration", () => {
    expect(computeDraggedPlayheadTime(5, 100, 200, 0, 30)).toBe(5);
    expect(computeDraggedPlayheadTime(5, 100, 200, -1, 30)).toBe(5);
    expect(computeDraggedPlayheadTime(5, 100, 200, NaN, 30)).toBe(5);
    expect(computeDraggedPlayheadTime(5, 100, NaN, pps, 30)).toBe(5);
    expect(computeDraggedPlayheadTime(NaN, 100, 110, pps, 30)).toBe(1);
    expect(computeDraggedPlayheadTime(5, 100, 110, pps, Infinity)).toBe(0);
  });
});

describe("timelineToSourceTime / clipAtTimelineTime boundaries", () => {
  it("maps playback and seeks past 24 hours on a slowed clip", () => {
    const clips = [clip("a", 0, 21601, 0, 0.25)];
    const tracks = [{ clips }];
    const sourceTime = 21600.5;
    const expectedTime = 86402;

    const position = resolvePlaybackTimelinePosition(sourceTime, clips, "a", true);
    expect(position).toEqual({ clip: clips[0], timelineTime: expectedTime });
    expect(formatTimecode(position.timelineTime * EDITOR_FPS)).toBe("24:00:02:00");
    expect(timelineToSourceTime(clips, expectedTime)).toEqual({ clip: clips[0], sourceTime });
    expect(computeTimelineDuration(tracks, 21601)).toBe(86404);
    expect(rulerTimelineDuration(tracks, 21601)).toBe(86404);
  });

  it("maps through speed and offset", () => {
    const clips = [clip("a", 2, 12, 4, 2)];
    expect(timelineToSourceTime(clips, 6)).toEqual({ clip: clips[0], sourceTime: 6 });
  });

  it("clamps into the nearest clip's trim outside every clip", () => {
    const clips = [clip("a", 2, 12, 4, 2)];
    expect(timelineToSourceTime(clips, 0).sourceTime).toBe(2);
    expect(timelineToSourceTime(clips, 100).sourceTime).toBe(12);
  });

  it("split boundary 5s belongs to clip0", () => {
    expect(clipAtTimelineTime(split(), 5)?.id).toBe("c0");
  });

  it("gap picks the nearest edge", () => {
    const clips = split(8);
    expect(clipAtTimelineTime(clips, 6)?.id).toBe("c0");
    expect(clipAtTimelineTime(clips, 7.5)?.id).toBe("c1");
  });

  it("no clips: source time is the (non-negative, finite) timeline time", () => {
    expect(timelineToSourceTime([], 3)).toEqual({ clip: undefined, sourceTime: 3 });
    expect(timelineToSourceTime([], -3).sourceTime).toBe(0);
    expect(timelineToSourceTime([], NaN).sourceTime).toBe(0);
    expect(timelineToSourceTime([], Infinity).sourceTime).toBe(0);
  });

  it("resolve with no clips / non-finite player time", () => {
    expect(resolvePlaybackTimelinePosition(3, [], null, true)).toEqual({ clip: undefined, timelineTime: 3 });
    const pos = resolvePlaybackTimelinePosition(NaN, split(8), "c1", true);
    expect(pos.clip?.id).toBe("c1");
    expect(pos.timelineTime).toBe(8);
    expect(pos.seekSourceTime).toBeUndefined();
  });

  it("resolve with subnormal speed stays finite", () => {
    const pos = resolvePlaybackTimelinePosition(4, [clip("a", 0, 10, 0, 5e-324)], "a", false);
    expect(Number.isFinite(pos.timelineTime)).toBe(true);
  });
});

describe("astra#1: split / width math uses the clamped clip speed", () => {
  const c = clip("a", 0, 10, 0, 5e-324);

  it("astra#1: subnormal-speed clip has a finite width and splits at its visual midpoint at source 5", () => {
    const end = clipEndTime(c);
    expect(Number.isFinite(end)).toBe(true);
    expect(end).toBe(10 / clipSpeed(c));
    const source = splitSourceTime(c, end / 2);
    expect(source).toBeDefined();
    expect(Number.isFinite(source!)).toBe(true);
    expect(source!).toBeGreaterThan(c.trimStart);
    expect(source!).toBeLessThan(c.trimEnd);
    expect(source).toBe(5);
  });

  it("split maps through speed and offset; outside / on an edge does not split", () => {
    const fast = clip("b", 2, 12, 4, 2); // timeline 4..9
    expect(splitSourceTime(fast, 6)).toBe(6);
    expect(splitSourceTime(fast, 4)).toBeUndefined();
    expect(splitSourceTime(fast, 9)).toBeUndefined();
    expect(splitSourceTime(fast, 100)).toBeUndefined();
    expect(splitSourceTime(fast, NaN)).toBeUndefined();
  });
});

describe("astra#2: playing past a clip's end advances to the next timeline clip", () => {
  const clips = [clip("A", 0, 3, 0), clip("B", 6, 9, 3)];

  it("astra#2: source 3 on clipA jumps to clipB.trimStart (not back to clipA)", () => {
    const pos = resolvePlaybackTimelinePosition(3, clips, "A", true);
    expect(pos.clip?.id).toBe("B");
    expect(pos.seekSourceTime).toBe(6);
    expect(pos.timelineTime).toBe(3);
  });

  it("uses timeline order, not array order", () => {
    const reversed = [clip("B", 6, 9, 3), clip("A", 0, 3, 0)];
    expect(resolvePlaybackTimelinePosition(3, reversed, "A", true).clip?.id).toBe("B");
  });

  it("loops to the first clip only after the last one", () => {
    const pos = resolvePlaybackTimelinePosition(9, clips, "B", true);
    expect(pos.clip?.id).toBe("A");
    expect(pos.seekSourceTime).toBe(0);
    expect(pos.timelineTime).toBe(0);
  });
});

describe("astra#3: playback rate follows the active clip", () => {
  const clips = [clip("c0", 0, 5, 0, 1), clip("c1", 5, 10, 5, 2)];

  it("astra#3: clip1 active -> 2x", () => {
    expect(activeClipPlaybackRate(clips, "c1", 1)).toBe(2);
    expect(activeClipPlaybackRate(clips, "c0", 3)).toBe(1);
  });

  it("unknown / missing id -> fallback", () => {
    expect(activeClipPlaybackRate(clips, "gone", 1.5)).toBe(1.5);
    expect(activeClipPlaybackRate(clips, null, 1.5)).toBe(1.5);
    expect(activeClipPlaybackRate([], "c1", 1)).toBe(1);
  });

  it("active clip with corrupt speed uses the clamped speed", () => {
    expect(activeClipPlaybackRate([clip("x", 0, 1, 0, 5e-324)], "x", 1)).toBe(MIN_CLIP_SPEED);
  });

  it("seek into clip1 then playing selects clip1's rate", () => {
    const seek = timelineToSourceTime(clips, 7);
    expect(activeClipPlaybackRate(clips, seek.clip?.id, 1)).toBe(2);
  });
});

describe("astra#4: corrupt clip timing never yields NaN / Infinity", () => {
  it("astra#4: NaN timelineOffset single clip maps timeline 1s to source 1", () => {
    const clips = [clip("a", 0, 3, NaN, 1)];
    expect(timelineToSourceTime(clips, 1).sourceTime).toBe(1);
  });

  it("sanitizeClipTiming repairs each field", () => {
    expect(sanitizeClipTiming(clip("a", NaN, NaN, -5, 1))).toEqual({ trimStart: 0, trimEnd: 0, timelineOffset: 0, speed: 1 });
    expect(sanitizeClipTiming(clip("a", -2, 4, Infinity, 2))).toEqual({ trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 2 });
    expect(sanitizeClipTiming(clip("a", 5, 3, 1, 1)).trimEnd).toBe(5);
    expect(sanitizeClipTiming(clip("a", 1, Infinity, 1, 1)).trimEnd).toBe(1);
  });

  it("resolvePlaybackTimelinePosition outputs stay finite for corrupt clips", () => {
    const bad = [clip("a", NaN, Infinity, NaN, NaN), clip("b", -1, NaN, -Infinity, 0), clip("c", 0, 3, NaN, 5e-324)];
    for (const src of [0, 1, 3, 10, -1, NaN, Infinity, 1e300]) {
      for (const id of ["a", "b", "c", null]) {
        for (const playing of [true, false]) {
          const pos = resolvePlaybackTimelinePosition(src, bad, id, playing);
          expect(Number.isFinite(pos.timelineTime)).toBe(true);
          if (pos.seekSourceTime !== undefined) expect(Number.isFinite(pos.seekSourceTime)).toBe(true);
        }
      }
    }
  });

  it("timelineToSourceTime / clipAtTimelineTime stay finite for corrupt clips", () => {
    const bad = [clip("a", NaN, Infinity, NaN, NaN), clip("b", -1, NaN, -Infinity, 0)];
    for (const t of [0, 1, 5, NaN, Infinity, -3]) {
      expect(Number.isFinite(timelineToSourceTime(bad, t).sourceTime)).toBe(true);
      expect(clipAtTimelineTime(bad, t)).toBeDefined();
    }
  });
});

describe("timeline and player edge cases", () => {
  const videoClip = (timing: C): TimelineClip => ({
    ...timing,
    sourceUri: "file:///video.mp4",
    name: timing.id,
    duration: 10,
    volume: 1,
  });

  it("advances to the next timeline clip when a later clip starts at the same source boundary", () => {
    const a = clip("A", 0, 3, 0);
    const b = clip("B", 6, 9, 3);
    const c = clip("C", 3, 6, 6);
    expect(resolvePlaybackTimelinePosition(3, [a, b, c], a.id, true)).toEqual({
      clip: b,
      seekSourceTime: 6,
      timelineTime: 3,
    });
  });

  it("returns to the first trim when playback has already looped to source zero", () => {
    const a = clip("A", 2, 4, 0);
    const b = clip("B", 6, 10, 2);
    expect(resolvePlaybackTimelinePosition(0, [b, a], b.id, true)).toEqual({
      clip: a,
      seekSourceTime: 2,
      timelineTime: 0,
    });
    // A timestamp inside the first trim can still be a pre-trim sample for B.
    expect(resolvePlaybackTimelinePosition(3, [a, b], b.id, true)).toEqual({
      clip: b,
      seekSourceTime: 6,
      timelineTime: 2,
    });
  });

  it("uses the same 0.625s edge for rendering and snapping a 10s clip at clamped 32x speed", () => {
    const fast = videoClip(clip("fast", 0, 10, 0, 32));
    const track: TimelineTrack = {
      id: "video",
      type: "video",
      label: "Video",
      clips: [fast],
      isMuted: false,
      isSolo: false,
      volume: 1,
      color: "#000000",
    };
    const edge = clipEndTime(fast);
    expect(edge).toBe(0.625);
    expect(collectSnapAnchors([track], track.id, "dragged", 5)).toContain(edge);
    expect(snapClipGesture({
      mode: "move", clip: fast, dx: 97, pixelsPerSecond: 100, anchors: [1.625],
    })).toEqual({ timelineOffset: 1 });
  });

  it("splits only the selected track when clip IDs repeat and skips invalid cuts", () => {
    const original = videoClip(clip("same", 0, 10, 0));
    const tracks: TimelineTrack[] = ["first", "second"].map(id => ({
      id, type: "video", label: id, clips: [original], isMuted: false, isSolo: false, volume: 1, color: "#000000",
    }));
    expect(splitClipAtPlayhead(tracks, "second", "same", 0)).toBe(tracks);
    expect(splitClipAtPlayhead(tracks, "missing", "same", 4)).toBe(tracks);
    expect(splitClipAtPlayhead(tracks, "second", "missing", 4)).toBe(tracks);
    const next = splitClipAtPlayhead(tracks, "second", "same", 4);
    expect(next[0]).toBe(tracks[0]);
    expect(next[1].clips).toEqual(splitTimelineClip(original, 4));
    expect(tracks[1].clips).toEqual([original]);
  });

  it("keeps audio fades only at the original clip edges after a split", () => {
    const original = videoClip(clip("clip", 0, 10, 0));
    const faded = { ...original, audioFadeIn: 2, audioFadeOut: 2 };
    const [left, right] = splitTimelineClip(faded, 5)!;

    expect(left.audioFadeIn).toBe(2);
    expect(left).not.toHaveProperty("audioFadeOut");
    expect(right).not.toHaveProperty("audioFadeIn");
    expect(right.audioFadeOut).toBe(2);

    for (const half of splitTimelineClip(original, 5)!) {
      expect(half).not.toHaveProperty("audioFadeIn");
      expect(half).not.toHaveProperty("audioFadeOut");
    }
  });

  it("splits reversed constant-speed clips keeping playback continuity and order", () => {
    // Reversed clip plays source 12 -> 2 over timeline 4..9 at 2x.
    const reversed = {
      ...videoClip(clip("rev", 2, 12, 4, 2)),
      isReversed: true,
    };
    const end = clipEndTime(reversed);
    expect(end).toBe(9);
    const splitTime = 6;
    const [left, right] = splitTimelineClip(reversed, splitTime)!;

    // Forward source at 6s is 2 + 2*2 = 6, so mirrored source is 2 + 12 - 6 = 8.
    expect(left.trimStart).toBe(8);
    expect(left.trimEnd).toBe(12);
    expect(left.timelineOffset).toBe(4);
    expect(right.trimStart).toBe(2);
    expect(right.trimEnd).toBe(8);
    expect(right.timelineOffset).toBe(splitTime);
    expect(left.isReversed).toBe(true);
    expect(right.isReversed).toBe(true);
    expect(clipEndTime(left)).toBe(splitTime);
    expect(clipEndTime(right)).toBe(end);
    expect(left).not.toHaveProperty("speedRamp");
    expect(right).not.toHaveProperty("speedRamp");

    const seek = (clips: TimelineClip[], t: number) => timelineToSourceTime(clips, t).sourceTime;
    expect(seek([left, right], 6)).toBe(8);
    expect(seek([left, right], 6.001)).toBeCloseTo(7.998, 9);
    for (const t of [0, 4, 4.5, 5.25, 5.999, 6, 6.001, 6.75, 7.5, 8.5, 9, 10]) {
      expect(seek([left, right], t)).toBeCloseTo(seek([reversed], t), 9);
    }
  });

  it("seeks a reversed clip from trimEnd to trimStart and clamps outside it", () => {
    const reversed = { ...videoClip(clip("rev", 2, 12, 4, 2)), isReversed: true };
    const seek = (t: number, forward?: boolean) => timelineToSourceTime([reversed], t, forward).sourceTime;
    expect([0, 4, 6, 9, 20].map((t) => seek(t))).toEqual([12, 12, 8, 2, 2]);
    // Seeks during playback preview the clip forward.
    expect([4, 6, 9].map((t) => seek(t, true))).toEqual([2, 6, 12]);
  });

  it("maps paused reversed positions back to the seeked time and playing ones forward", () => {
    const reversed = { ...videoClip(clip("rev", 2, 12, 4, 2)), isReversed: true };
    const at = (source: number, playing: boolean) =>
      resolvePlaybackTimelinePosition(source, [reversed], "rev", playing);
    for (const t of [4, 5.25, 6, 9]) {
      const paused = timelineToSourceTime([reversed], t).sourceTime;
      expect(at(paused, false).timelineTime).toBeCloseTo(t, 9);
      // Play/pause reflects the player position, so the playhead does not move.
      const playing = mirrorReversedSourceTime(reversed, paused);
      expect(mirrorReversedSourceTime(reversed, playing)).toBeCloseTo(paused, 9);
      if (t < 9) {
        expect(at(playing, true).timelineTime).toBeCloseTo(t, 9);
        expect(at(playing, true).seekSourceTime).toBeUndefined();
      }
    }
    expect(at(NaN, false).timelineTime).toBe(4);
    expect(mirrorReversedSourceTime(videoClip(clip("fwd", 2, 12, 4, 2)), 3)).toBe(3);
  });

  it("rejects reversed splits on/outside the clip and keeps audio edge fades", () => {
    const reversed = {
      ...videoClip(clip("rev", 2, 12, 4, 2)),
      isReversed: true,
      audioFadeIn: 0.5,
      audioFadeOut: 0.5,
    };
    expect(splitTimelineClip(reversed, 4)).toBeUndefined();
    expect(splitTimelineClip(reversed, 9)).toBeUndefined();
    expect(splitTimelineClip(reversed, 3)).toBeUndefined();
    expect(splitTimelineClip(reversed, 10)).toBeUndefined();
    expect(splitTimelineClip(reversed, NaN)).toBeUndefined();
    expect(splitTimelineClip(reversed, Infinity)).toBeUndefined();
    expect(splitTimelineClip({ ...reversed, trimEnd: NaN }, 5)).toBeUndefined();

    const [left, right] = splitTimelineClip(reversed, 6)!;
    expect(left.audioFadeIn).toBe(0.5);
    expect(left.audioFadeOut).toBeUndefined();
    expect(right.audioFadeIn).toBeUndefined();
    expect(right.audioFadeOut).toBe(0.5);
  });

  it("clamps speeds on both halves when splitting a reversed high-speed clip", () => {
    const reversed = { ...videoClip(clip("fast", 0, 10, 0, 32)), isReversed: true };
    const end = clipEndTime(reversed);
    const splitTime = 0.3125;
    const [left, right] = splitTimelineClip(reversed, splitTime)!;
    expect(left.speed).toBe(MAX_CLIP_SPEED);
    expect(right.speed).toBe(MAX_CLIP_SPEED);
    expect(clipEndTime(left)).toBe(splitTime);
    expect(clipEndTime(right)).toBe(end);
  });

  it("splits a reversed clip at large timestamps without cancellation", () => {
    const reversed = {
      ...videoClip(clip("big", 8388608, 8388618.000000002, 0, 1)),
      isReversed: true,
    };
    const end = clipEndTime(reversed);
    const [left, right] = splitTimelineClip(reversed, 5)!;
    expect(left.trimStart).toBe(right.trimEnd);
    expect(Math.abs(clipEndTime(left) - 5)).toBeLessThan(1e-9);
    expect(Math.abs(clipEndTime(right) - end)).toBeLessThan(1e-9);
  });

  it("lays out a clip with NaN timing at zero and splits it at timeline second 1", () => {
    const broken = videoClip(clip("clip", NaN, 3, NaN));
    expect(sanitizeClipTiming(broken)).toEqual({ timelineOffset: 0, trimStart: 0, trimEnd: 3, speed: 1 });
    expect(clipEndTime(broken)).toBe(3);
    expect(splitSourceTime(broken, 1)).toBe(1);
    expect(splitTimelineClip(broken, 1)).toEqual([
      { ...broken, id: "clip_L", timelineOffset: 0, trimStart: 0, trimEnd: 1 },
      { ...broken, id: "clip_R", timelineOffset: 1, trimStart: 1, trimEnd: 3 },
    ]);
    const invalidEnd = { ...broken, trimEnd: NaN };
    expect(clipEndTime(invalidEnd)).toBe(0);
    expect(splitSourceTime(invalidEnd, 1)).toBeUndefined();
  });

  it("seeks to zero for a NaN trim start and tolerates rejected player and web seeks", () => {
    const player = { currentTime: 4 };
    let webTime = 4;
    const videoElement = {
      set currentTime(time: number) {
        if (!Number.isFinite(time)) throw new TypeError("Non-finite video time");
        webTime = time;
      },
    };
    expect(sanitizeSourceTime(NaN)).toBe(0);
    expect(sanitizeSourceTime(Infinity)).toBe(0);
    expect(sanitizeSourceTime(-1)).toBe(0);
    expect(() => seekVideoPlayer(NaN, player, videoElement)).not.toThrow();
    expect(player.currentTime).toBe(0);
    expect(webTime).toBe(0);

    const unavailable = {
      set currentTime(_time: number) {
        throw new Error("Player unavailable");
      },
    };
    expect(() => seekVideoPlayer(2, unavailable, videoElement)).not.toThrow();
    expect(webTime).toBe(2);
    expect(() => seekVideoPlayer(3, player, unavailable)).not.toThrow();
    expect(player.currentTime).toBe(3);
  });
});

describe("splitSourceTime agrees with splitTimelineClip on reversed clips", () => {
  const reversed = { ...clip("r", 2, 12, 4, 2), isReversed: true }; // timeline 4..9

  it("counts the source down from trimEnd", () => {
    expect(splitSourceTime(reversed, 6)).toBe(8);
    const [left, right] = splitTimelineClip(reversed as Parameters<typeof splitTimelineClip>[0], 6)!;
    expect([left.trimStart, left.trimEnd]).toEqual([8, 12]);
    expect([right.trimStart, right.trimEnd]).toEqual([2, 8]);
  });

  it("does not split outside or on an edge", () => {
    for (const time of [4, 9, 100, NaN]) expect(splitSourceTime(reversed, time)).toBeUndefined();
  });
});
