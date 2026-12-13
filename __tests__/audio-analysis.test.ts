import { describe, expect, it, vi } from "vitest";
import {
  applySilenceCutToTracks,
  applySyncedSilenceCut,
  computeKeepRangesFromSilence,
  detectBeatMarkers,
  detectSilenceIntervals,
} from "../lib/audio-analysis";
import type { AudioWaveform } from "../lib/audio-waveform";
import { editorReducer, type Keyframe, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import { buildSyncPayload, deriveEditorState, pickSyncFields } from "../lib/editor-sync";
import { clipEndTime } from "../lib/timeline-seek";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));

const waveform = (peaks: readonly number[], duration = peaks.length / 10): AudioWaveform => ({
  duration,
  peaks,
});
const range = (start: number, end: number) => ({ start, end });
const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id,
  name: id,
  sourceUri: "file:///source.mp4",
  duration: 20,
  trimStart: 0,
  trimEnd: 8,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...overrides,
});
const track = (clips: TimelineClip[], id = "video"): TimelineTrack => ({
  clips,
  id,
  label: id,
  type: id === "video" ? "video" : "audio",
  volume: 1,
  color: "#000",
  isMuted: false,
  isSolo: false,
});

const malformedWaveforms: [string, AudioWaveform][] = [
  ["empty peaks", waveform([], 10)],
  ["zero duration", waveform([0, 1], 0)],
  ["negative duration", waveform([0, 1], -1)],
  ["non-finite duration", waveform([0, 1], Infinity)],
  ["NaN duration", waveform([0, 1], NaN)],
  ["NaN peaks", waveform([0, NaN, 1])],
  ["infinite peaks", waveform([0, Infinity, 1])],
  ["negative peaks", waveform([0, -0.1, 1])],
  ["out-of-range peaks", waveform([0, 1.1, 1])],
  ["sparse peaks", waveform(Array<number>(5))],
  ["missing peaks", { duration: 1 } as AudioWaveform],
  ["non-array peaks", { duration: 1, peaks: "0,1" } as unknown as AudioWaveform],
];

describe("detectSilenceIntervals", () => {
  it("finds inclusive quiet runs and pads both sides after checking minimum duration", () => {
    const input = waveform([1, 1, 0.06, 0, 0.02, 0, 0.3, 0, 0, 0.4]);
    const intervals = detectSilenceIntervals(input);
    expect(intervals).toHaveLength(1);
    expect(intervals[0].start).toBeCloseTo(0.25, 12);
    expect(intervals[0].end).toBeCloseTo(0.55, 12);
    expect(detectSilenceIntervals(input, { minSilenceDuration: 0.2, padding: 0 })).toEqual([
      range(0.2, 0.6), range(0.7, 0.9),
    ]);
  });

  it("clamps thresholds to zero and one and skips intervals collapsed by padding", () => {
    const input = waveform([0, 0, 0.05, 0.1], 1);
    expect(detectSilenceIntervals(input, { threshold: -5, padding: 0 })).toEqual([range(0, 0.5)]);
    expect(detectSilenceIntervals(input, { threshold: 5, padding: 0 })).toEqual([range(0, 1)]);
    expect(detectSilenceIntervals(input, { threshold: -5, padding: 0.5 })).toEqual([]);
  });

  it("clips bucket boundaries to the trim and measures the intersected duration", () => {
    const input = waveform([0, 0, 1, 0], 4);
    expect(detectSilenceIntervals(input, { range: range(1.25, 3.75), padding: 0.125 })).toEqual([
      range(1.25, 1.875), range(3.125, 3.75),
    ]);
    expect(detectSilenceIntervals(input, { range: range(-2, 10), padding: 0 })).toEqual([
      range(0, 2), range(3, 4),
    ]);
    expect(detectSilenceIntervals(input, { range: range(1.75, 3.25) })).toEqual([]);
    expect(detectSilenceIntervals(input, { range: range(5, 6) })).toEqual([]);
    expect(detectSilenceIntervals(input, { range: range(NaN, 3) })).toEqual([]);
    expect(detectSilenceIntervals(input, { range: range(3, 1) })).toEqual([]);
  });

  it("handles leading, trailing, all-silent, and all-loud audio", () => {
    expect(detectSilenceIntervals(waveform([0, 1, 0], 3))).toEqual([
      range(0, 0.95), range(2.05, 3),
    ]);
    expect(detectSilenceIntervals(waveform([0, 0, 0], 3))).toEqual([range(0, 3)]);
    expect(detectSilenceIntervals(waveform([1, 1, 1], 3))).toEqual([]);
  });

  it.each(malformedWaveforms)("returns no intervals for %s", (_, input) => {
    expect(detectSilenceIntervals(input)).toEqual([]);
  });
});

describe("computeKeepRangesFromSilence", () => {
  it("sorts, clamps and unions silence without changing caller data", () => {
    const silence = Object.freeze([
      Object.freeze(range(8, 13)), Object.freeze(range(4, 6)), Object.freeze(range(3, 5)),
      Object.freeze(range(-5, 2)), Object.freeze(range(6, 6.5)), range(NaN, 8), range(9, 7),
    ]);
    expect(computeKeepRangesFromSilence(1, 10, silence)).toEqual([range(2, 3), range(6.5, 8)]);
    expect(silence[0]).toEqual(range(8, 13));
  });

  it("joins short audible islands across the smaller neighboring gap", () => {
    expect(computeKeepRangesFromSilence(0, 8, [range(2, 4), range(4.25, 4.75)])).toEqual([
      range(0, 2), range(4, 8),
    ]);
    expect(computeKeepRangesFromSilence(0, 8, [range(2, 2.5), range(2.75, 6)])).toEqual([
      range(0, 2.75), range(6, 8),
    ]);
    expect(computeKeepRangesFromSilence(0, 8, [range(2, 4), range(4.25, 5)], 0.25)).toEqual([
      range(0, 2), range(4, 4.25), range(5, 8),
    ]);
  });

  it("drops a short trailing noise island separated from speech by a long silence", () => {
    expect(computeKeepRangesFromSilence(0, 60, [range(3, 59.8)], 0.5)).toEqual([range(0, 3)]);
  });

  it("expands only the longest island when all islands are too short and far apart", () => {
    expect(computeKeepRangesFromSilence(0, 60, [range(0.2, 30), range(30.3, 60)], 0.5)).toEqual([
      range(30, 30.5),
    ]);
  });

  it("extends a lone short island within the trim and rejects invalid trims or total silence", () => {
    expect(computeKeepRangesFromSilence(0, 8, [range(0, 7.75)])).toEqual([range(7.5, 8)]);
    expect(computeKeepRangesFromSilence(0, 8, [range(0, 4), range(4.25, 8)])).toEqual([range(4, 4.5)]);
    expect(computeKeepRangesFromSilence(0, 8, [range(-1, 9)])).toEqual([]);
    expect(computeKeepRangesFromSilence(2, 8, [])).toEqual([range(2, 8)]);
    expect(computeKeepRangesFromSilence(2, 2, [])).toEqual([]);
    expect(computeKeepRangesFromSilence(2, Infinity, [])).toEqual([]);
    expect(computeKeepRangesFromSilence(-1, 2, [])).toEqual([]);
  });
});

describe("applySilenceCutToTracks", () => {
  it("cuts both silent ends of a 30-second waveform and retains the padded speech", () => {
    const input = waveform(Array.from({ length: 30 }, (_, second) => second >= 5 && second < 20 ? 1 : 0), 30);
    const intervals = detectSilenceIntervals(input);
    expect(intervals).toEqual([range(0, 4.95), range(20.05, 30)]);

    const tracks = [track([clip("target", { duration: 30, trimEnd: 30 })])];
    const result = applySilenceCutToTracks(tracks, "target", intervals);
    expect(result.removedCount).toBe(2);
    expect(result.tracks[0].clips.map(({ trimStart, trimEnd }) => range(trimStart, trimEnd))).toEqual([
      range(4.95, 20.05),
    ]);
  });

  it("ripple-closes multiple gaps and keeps followers' original spacing at 2× speed", () => {
    const before = clip("before", { trimEnd: 2 });
    const target = clip("target", { trimStart: 1, trimEnd: 13, timelineOffset: 2, speed: 2 });
    const touching = clip("touching", { timelineOffset: 8, trimEnd: 1, speed: 0.5 });
    const follower = clip("follower", { timelineOffset: 11, trimEnd: 1 });
    const audio = track([clip("audio")], "audio");
    const video = track([before, target, follower, touching]);
    const tracks = [video, audio];
    for (const item of tracks) {
      item.clips.forEach(Object.freeze);
      Object.freeze(item.clips);
      Object.freeze(item);
    }
    Object.freeze(tracks);
    const result = applySilenceCutToTracks(tracks, target.id, [range(3, 5), range(7, 9), range(11, 13)]);
    expect(result.removedCount).toBe(3);
    expect(result.tracks[1]).toBe(audio);
    expect(result.tracks[0].clips[0]).toBe(before);
    expect(result.tracks[0].clips.map(({ id, trimStart, trimEnd, timelineOffset }) => (
      [id, trimStart, trimEnd, timelineOffset]
    ))).toEqual([
      ["before", 0, 2, 0],
      ["target", 1, 3, 2],
      ["target-silence-1", 5, 7, 3],
      ["target-silence-2", 9, 11, 4],
      ["follower", 0, 1, 8],
      ["touching", 0, 1, 5],
    ]);
    expect(target.trimEnd).toBe(13);
    expect(follower.timelineOffset).toBe(11);
  });

  it("closes leading silence and counts only gaps that actually survive minimum-length merging", () => {
    const tracks = [track([clip("target"), clip("next", { timelineOffset: 8 })])];
    const result = applySilenceCutToTracks(tracks, "target", [range(-1, 1), range(3, 4), range(4.25, 4.5)]);
    expect(result.removedCount).toBe(2);
    expect(result.tracks[0].clips).toMatchObject([
      { trimStart: 1, trimEnd: 3, timelineOffset: 0 },
      { trimStart: 4, trimEnd: 8, timelineOffset: 2 },
      { id: "next", timelineOffset: 6 },
    ]);
  });

  it("retains the target ID and resolves factory collisions deterministically across tracks", () => {
    const tracks = [track([clip("target")]), track([clip("segment"), clip("segment-2")], "audio")];
    const options = { idFactory: () => " segment " };
    const cuts = [range(2, 3), range(5, 6)];
    const first = applySilenceCutToTracks(tracks, "target", cuts, options);
    expect(first.tracks[0].clips.map(({ id }) => id)).toEqual(["target", "segment-3", "segment-4"]);
    expect(applySilenceCutToTracks(tracks, "target", cuts, options)).toEqual(first);
    expect(applySilenceCutToTracks(tracks, "target", cuts, { idFactory: () => " " }).tracks[0].clips[1].id)
      .toBe("target-silence-1");
  });

  it("prevents newly cut pieces below the timeline minimum at fast playback", () => {
    const tracks = [track([clip("target", { speed: 4 })])];
    const result = applySilenceCutToTracks(tracks, "target", [range(2, 3), range(4, 5)]);
    expect(result.removedCount).toBe(1);
    expect(result.tracks[0].clips).toMatchObject([
      { trimStart: 0, trimEnd: 4, timelineOffset: 0 },
      { trimStart: 5, trimEnd: 8, timelineOffset: 1 },
    ]);
  });

  it("does not introduce an overlap or round away touching follower boundaries", () => {
    const target = clip("target", { trimEnd: 3.3, speed: 1.3, timelineOffset: 0.1 });
    const nextOffset = target.timelineOffset + target.trimEnd / target.speed;
    const next = clip("next", { trimEnd: 1.2, speed: 0.8, timelineOffset: nextOffset });
    const last = clip("last", { timelineOffset: nextOffset + next.trimEnd / next.speed });
    const result = applySilenceCutToTracks([track([target, next, last])], "target", [range(0.9, 1.7)]);
    expect(result.removedCount).toBe(1);
    const clips = result.tracks[0].clips;
    clips.slice(1).forEach((following, index) => {
      const preceding = clips[index];
      expect(following.timelineOffset).toBe(preceding.timelineOffset + (preceding.trimEnd - preceding.trimStart) / preceding.speed);
    });
    const overlap = [track([target, { ...next, timelineOffset: 2 }])];
    expect(applySilenceCutToTracks(overlap, "target", [range(0.9, 1.7)]).tracks).toBe(overlap);
  });

  it("preserves the original tracks on a missing clip, no valid cut, or a fully silent clip", () => {
    const tracks = [track([clip("target")])];
    const cases = [
      ["missing", [range(2, 3)]],
      ["target", []],
      ["target", [range(-3, -1), range(8, 10), range(5, 4), range(2, NaN)]],
      ["target", [range(0, 8)]],
      ["target", detectSilenceIntervals(waveform([0], 8))],
    ] as const;
    for (const [id, cuts] of cases) {
      const result = applySilenceCutToTracks(tracks, id, cuts);
      expect(result.tracks).toBe(tracks);
      expect(result.removedCount).toBe(0);
    }
  });

  it.each<Partial<TimelineClip>>([
    { isReversed: true },
    { freezeFrameAt: 0 },
    { speedCurve: { name: "custom", points: [{ position: 0, speed: 2 }] } },
  ])("preserves identity for unsupported clip timing %j", (overrides) => {
    const tracks = [track([clip("target", overrides)])];
    const result = applySilenceCutToTracks(tracks, "target", [range(2, 3)]);
    expect(result.tracks).toBe(tracks);
    expect(result.removedCount).toBe(0);
  });
});

describe("applySyncedSilenceCut", () => {
  function fixture() {
    const text = (id: string, startTime: number, endTime: number) => ({
      id, text: id, fontSize: 24, color: "#FFF", position: "bottom" as const,
      bold: false, italic: false, x: 50, y: 80, rotation: 0, startTime, endTime,
    });
    const keyframes: Keyframe[] = [0, 8].map((time) => ({
      id: `frame-${time}`, time, value: time * 10, property: "x", easing: "linear",
    }));
    const times = [0, 2, 2.5, 3, 5, 6, 7, 9, 9.5, 10, 11];
    return {
      tracks: [
        track([clip("target", { trimStart: 4, trimEnd: 20, timelineOffset: 2, speed: 2, keyframes })]),
        track([clip("audio", { trimStart: 3, trimEnd: 14, timelineOffset: 1 })], "audio"),
      ],
      textOverlays: [text("shorten", 1, 6), text("drop", 5.25, 6.5), text("shift", 8, 11)],
      stickers: [
        { id: "collapse", emoji: "★", x: 50, y: 50, scale: 1, rotation: 0, startTime: 5, endTime: 7 },
        { id: "keep", emoji: "✓", x: 50, y: 50, scale: 1, rotation: 0, startTime: 6, endTime: 8 },
      ],
      markers: times.map((time) => ({ id: String(time), time, color: "#FFF", label: String(time) })),
      beatMarkers: times.map((time) => ({ time })),
    };
  }

  const cuts = [range(18, 20), range(4, 6), range(10, 14)];

  it("ripples the actual timeline gaps through video, audio, captions, stickers and both marker types", () => {
    const state = fixture();
    const snapshot = structuredClone(state);
    const result = applySyncedSilenceCut(state, "target", cuts);
    expect(result.removedTimelineRanges).toEqual([range(2, 3), range(5, 7), range(9, 10)]);
    expect(result.removedCount).toBe(3);
    expect(result.createdClipCount).toBe(4);
    expect(result.tracks[0].clips).toMatchObject([
      { trimStart: 6, trimEnd: 10, timelineOffset: 2, keyframes: [{ time: 0, value: 10 }, { time: 2, value: 30 }] },
      { trimStart: 14, trimEnd: 18, timelineOffset: 4, keyframes: [{ time: 0, value: 50 }, { time: 2, value: 70 }] },
    ]);
    expect(result.tracks[1].clips).toMatchObject([
      { trimStart: 3, trimEnd: 4, timelineOffset: 1 },
      { trimStart: 5, trimEnd: 7, timelineOffset: 2 },
      { trimStart: 9, trimEnd: 11, timelineOffset: 4 },
      { trimStart: 12, trimEnd: 14, timelineOffset: 6 },
    ]);
    expect(result.textOverlays.map(({ id, startTime, endTime }) => [id, startTime, endTime])).toEqual([
      ["shorten", 1, 4], ["shift", 5, 7],
    ]);
    expect(result.stickers).toEqual([{ ...state.stickers[1], startTime: 4, endTime: 5 }]);
    expect(result.markers.map(({ id }) => id)).toEqual(["0", "2", "3", "5", "7", "9", "10", "11"]);
    const expectedTimes = [0, 2, 2, 4, 4, 6, 6, 7];
    expect(result.markers.map(({ time }) => time)).toEqual(expectedTimes);
    expect(result.beatMarkers.map(({ time }) => time)).toEqual(expectedTimes);
    expect(state).toEqual(snapshot);
  });

  it("uses the final keep ranges when minimum-length handling restores silence or discards a sliver", () => {
    const state = fixture();
    state.tracks[0].clips = [clip("target")];
    const result = applySyncedSilenceCut(state, "target", [range(1, 2), range(2.25, 2.5), range(4, 7.75)]);
    expect(result.removedTimelineRanges).toEqual([range(1, 2), range(4, 8)]);
  });

  it("leaves linked items untouched when sync is off and preserves every input reference on a no-op", () => {
    const state = fixture();
    const isolated = applySyncedSilenceCut(state, "target", cuts, { syncAllTracks: false });
    expect(isolated.tracks[0]).not.toBe(state.tracks[0]);
    expect(isolated.tracks[1]).toBe(state.tracks[1]);
    expect(isolated.createdClipCount).toBe(1);
    const unchanged = applySyncedSilenceCut(state, "target", [range(4, 20)]);
    expect(unchanged.tracks).toBe(state.tracks);
    expect(unchanged).toMatchObject({ removedCount: 0, createdClipCount: 0, removedTimelineRanges: [] });
    for (const key of ["textOverlays", "stickers", "markers", "beatMarkers"] as const) {
      expect(isolated[key]).toBe(state[key]);
      expect(unchanged[key]).toBe(state[key]);
    }
  });

  it.each<Partial<TimelineClip>>([
    { isReversed: true },
    { freezeFrameAt: 0 },
    { speedCurve: { name: "custom", points: [{ position: 0, speed: 2 }] } },
  ])("preserves special timing %j, leaves clearance and drops new slivers", (special) => {
    const state = fixture();
    const protectedClip = clip("protected", { timelineOffset: 5, trimEnd: 3, ...special });
    const next = clip("next", { timelineOffset: 8, trimEnd: 1 });
    const sliver = clip("sliver", { timelineOffset: 2.75, trimEnd: 1 });
    state.tracks = [track([clip("target")]), track([next, protectedClip, sliver], "audio")];
    const result = applySyncedSilenceCut(state, "target", [range(3, 7)]);
    const [after, preserved] = result.tracks[1].clips;
    expect(result.tracks[1].clips).toHaveLength(2);
    expect(preserved).toEqual({ ...protectedClip, timelineOffset: 3 });
    expect(after.timelineOffset).toBe(clipEndTime(preserved));
  });

  it("rebases keyframes on a linked audio clip and avoids ID collisions across tracks", () => {
    const state = fixture();
    state.tracks[1].clips = [clip("audio", {
      trimStart: 1, trimEnd: 17, speed: 2, timelineOffset: 2,
      keyframes: state.tracks[0].clips[0].keyframes,
    })];
    const result = applySyncedSilenceCut(state, "target", cuts, { idFactory: () => "target" });
    expect(result.tracks[0].clips[1].id).toBe("target-2");
    expect(result.tracks[1].clips).toMatchObject([
      { id: "audio", keyframes: [{ time: 0, value: 10 }, { time: 2, value: 30 }] },
      { id: "target-3", keyframes: [{ time: 0, value: 50 }, { time: 2, value: 70 }] },
    ]);
  });

  it("leaves existing overlaps before a removed gap unchanged", () => {
    const state = fixture();
    const audio = track([
      clip("long", { trimEnd: 5 }),
      clip("overlapping", { timelineOffset: 3, trimEnd: 1 }),
    ], "audio");
    state.tracks = [track([clip("target", { trimEnd: 20 })]), audio];
    const result = applySyncedSilenceCut(state, "target", [range(10, 12)]);
    expect(result.tracks[1]).toBe(audio);
  });

  it("shifts existing overlaps after a gap by the same amount as their markers", () => {
    const state = fixture();
    const audio = track([
      clip("long", { timelineOffset: 5, trimEnd: 5 }),
      clip("overlapping", { timelineOffset: 6, trimEnd: 1 }),
    ], "audio");
    state.tracks = [track([clip("target", { trimEnd: 20 })]), audio];
    const result = applySyncedSilenceCut(state, "target", [range(0, 2)]);
    expect(result.tracks[1].clips.map(({ timelineOffset }) => timelineOffset)).toEqual([3, 4]);
    expect(result.beatMarkers).toContainEqual({ time: 4 });
  });

  it("commits all five fields in one history entry and restores them in one undo and redo", () => {
    const project: VideoProject = {
      ...fixture(), id: "project", title: "Project", videoUri: "file:///source.mp4", duration: 20,
      createdAt: "", updatedAt: "", trimStart: 4, trimEnd: 20, speed: 2,
      thumbnailUri: null, filter: null, textOverlay: null, bgmTrack: null, frameLayout: "single", frameSlots: [],
    };
    const start: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, past: [], future: [],
      isLoading: false, activePanel: "none", historyRevision: 0, openRevision: 1, projectsRevision: 0, lastSyncAt: null,
    };
    const beforeCut = editorReducer(start, { type: "SYNC_CURRENT_PROJECT", payload: { title: "Renamed" }, at: 1000 });
    const before = pickSyncFields(deriveEditorState(beforeCut.currentProject!));
    const after = pickSyncFields(applySyncedSilenceCut(before, "target", cuts));
    const payload = buildSyncPayload(after, before)!;
    expect(payload).toMatchObject(after);
    const edited = editorReducer(beforeCut, { type: "SYNC_CURRENT_PROJECT", payload });
    expect(edited.past).toHaveLength(2);
    const undone = editorReducer(edited, { type: "UNDO" });
    expect(undone.currentProject).toBe(beforeCut.currentProject);
    expect(pickSyncFields(deriveEditorState(undone.currentProject!))).toEqual(before);
    const redone = editorReducer(undone, { type: "REDO" });
    expect(pickSyncFields(deriveEditorState(redone.currentProject!))).toEqual(after);
  });
});

const pulses = (duration: number, interval: number) => {
  const peaks = Array<number>(duration * 100).fill(0);
  for (let index = interval * 100; index < peaks.length; index += interval * 100) peaks[index] = 0.9;
  return waveform(peaks, duration);
};

describe("detectBeatMarkers", () => {
  it("detects 120 BPM pulses as ordered source times", () => {
    expect(detectBeatMarkers(pulses(3, 0.5))).toEqual([0.5, 1, 1.5, 2, 2.5].map((time) => ({ time })));
  });

  it("enforces minimum spacing, preferring stronger nearby attacks", () => {
    const input = waveform([0, 0, 0.6, 0, 0.9, 0, 0, 0, 0, 0.8], 1);
    expect(detectBeatMarkers(input).map(({ time }) => time)).toEqual([0.4, 0.9]);
    expect(detectBeatMarkers(input, { minGap: 0 }).map(({ time }) => time)).toEqual([0.2, 0.4, 0.9]);
    const times = detectBeatMarkers(pulses(4, 0.1), { minGap: 0.31 }).map(({ time }) => time);
    expect(times.length).toBeGreaterThan(1);
    times.slice(1).forEach((time, index) => expect(time - times[index]).toBeGreaterThanOrEqual(0.31));
  });

  it("caps markers including a cap of zero and honors the default cap", () => {
    expect(detectBeatMarkers(pulses(3, 0.5), { maxMarkers: 2 })).toEqual([{ time: 0.5 }, { time: 1 }]);
    expect(detectBeatMarkers(pulses(3, 0.5), { maxMarkers: 0 })).toEqual([]);
    expect(detectBeatMarkers(pulses(110, 0.5))).toHaveLength(200);
  });

  it("adjusts the local threshold with bounded sensitivity", () => {
    const input = waveform([0, 0.9, 0, 0.3, 0, 0.9, 0], 0.7);
    const low = detectBeatMarkers(input, { sensitivity: 0, minGap: 0 });
    const high = detectBeatMarkers(input, { sensitivity: 1, minGap: 0 });
    expect(high.length).toBeGreaterThan(low.length);
    expect(high.some(({ time }) => Math.abs(time - 0.3) < 1e-9)).toBe(true);
    expect(detectBeatMarkers(input, { sensitivity: -2, minGap: 0 })).toEqual(low);
    expect(detectBeatMarkers(input, { sensitivity: 3, minGap: 0 })).toEqual(high);
  });

  it("maps a half-open source trim to the timeline, with its given offset and speed", () => {
    const input = pulses(3, 0.5);
    expect(detectBeatMarkers(input, { range: range(1, 2.5), timelineOffset: 7, speed: 2 })).toEqual([
      { time: 7 }, { time: 7.25 }, { time: 7.5 },
    ]);
    expect(detectBeatMarkers(input, { range: range(0.75, 1.25), timelineOffset: 2, speed: 0.5 })).toEqual([
      { time: 2.5 },
    ]);
    expect(detectBeatMarkers(input, { range: range(5, 6) })).toEqual([]);
    expect(detectBeatMarkers(input, { range: range(1, Infinity) })).toEqual([]);
  });

  it("uses the clamped zero baseline for a negative source range start", () => {
    expect(detectBeatMarkers(pulses(5, 1), { range: range(-1, 5), timelineOffset: 2, speed: 2 })).toEqual([
      { time: 2.5 }, { time: 3 }, { time: 3.5 }, { time: 4 },
    ]);
  });

  it("ignores flat, silent and strictly decreasing envelopes", () => {
    for (const peaks of [[0, 0, 0], [0.9, 0.9, 0.9], [0.8, 0.4, 0.2]]) {
      expect(detectBeatMarkers(waveform(peaks))).toEqual([]);
    }
  });

  it.each(malformedWaveforms)("returns no beats for %s", (_, input) => {
    expect(detectBeatMarkers(input)).toEqual([]);
  });
});
