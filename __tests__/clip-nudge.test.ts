import { describe, expect, it, vi } from "vitest";
import { frameNudgeStep, NUDGE_COARSE_SEC, nudgeClipPosition } from "../lib/clip-nudge";
import { editorReducer, type TimelineClip, type TimelineTrack, type TrackType, type VideoProject } from "../lib/editor-context";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("expo-audio", () => ({}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

function clip(id: string, timelineOffset: number): TimelineClip {
  return { id, name: id, sourceUri: "file:///clip.mp4", timelineOffset, trimStart: 0, trimEnd: 2,
    duration: 2, speed: 1, volume: 1 };
}

function row(id: string, clips: TimelineClip[] = [], type: TrackType = "video"): TimelineTrack {
  return { id, label: id.toUpperCase(), clips, type, volume: 1, color: "#fff", isMuted: false, isSolo: false };
}

describe("clip position nudges", () => {
  it("uses a positive finite frame rate or defaults to 30", () => {
    for (const fps of [undefined, 0, -1, NaN, Infinity]) expect(frameNudgeStep(fps)).toBe(1 / 30);
    expect(frameNudgeStep(24)).toBe(1 / 24);
  });

  it.each([
    [frameNudgeStep(), 2.033], [-frameNudgeStep(), 1.967],
    [NUDGE_COARSE_SEC, 2.5], [-NUDGE_COARSE_SEC, 1.5],
  ])("shifts by %s on the selected track only", (delta, offset) => {
    const selected = clip("x", 2);
    const tracks = [row("a", [clip("x", 0)]), row("b", [clip("later", 6), selected])];
    const result = nudgeClipPosition(tracks, "x", delta, "b");
    expect(result).toMatchObject({ nudged: true, nextOffset: offset, clamped: false });
    expect(result.appliedDelta).toBeCloseTo(offset - 2, 6);
    expect(result.tracks[0]).toBe(tracks[0]);
    expect(result.tracks[1].clips).toEqual([{ ...selected, timelineOffset: offset }, clip("later", 6)]);
    expect(tracks[1].clips[1].timelineOffset).toBe(2);
  });

  it.each([
    [0.2, -0.5, 0, "at-start"],
    [2.2, -0.5, 2, "overlap"],
    [2.8, 0.5, 3, "overlap"],
  ] as const)("clamps at %s + %s and blocks a repeated nudge", (start, delta, offset, reason) => {
    const clips = [clip("x", start), clip("right", 5)];
    if (offset !== 0) clips.push(clip("left", 0));
    const result = nudgeClipPosition([row("a", clips)], "x", delta);
    expect(result).toMatchObject({ nudged: true, nextOffset: offset, clamped: true });
    const blocked = nudgeClipPosition(result.tracks, "x", delta);
    expect(blocked).toMatchObject({ nudged: false, reason });
    expect(blocked.tracks).toBe(result.tracks);
  });

  it("rounds inward at fractional cuts and accounts for speed", () => {
    const tracks = [row("a", [clip("left", 0.0003), { ...clip("x", 2.1), speed: 2 }, clip("right", 3.2009)])];
    expect(nudgeClipPosition(tracks, "x", -0.5).nextOffset).toBe(2.001);
    expect(nudgeClipPosition(tracks, "x", 0.5).nextOffset).toBe(2.2);
  });

  it.each([
    ["x", 0, "invalid-delta"], ["x", NaN, "invalid-delta"], ["x", Infinity, "invalid-delta"],
    ["x", 1e-6, "invalid-delta"], ["missing", 1, "not-found"], ["x", 1, "locked"],
  ] as const)("rejects %s with delta %s without changing tracks", (id, delta, reason) => {
    const tracks = [{ ...row("a", [clip("x", 0)]), isLocked: true }];
    const result = nudgeClipPosition(tracks, id, delta);
    expect(result).toMatchObject({ nudged: false, reason });
    expect(result.tracks).toBe(tracks);
  });

  it("undoes consecutive nudges one at a time", () => {
    const tracks = [row("v1", [clip("x", 1)])];
    const project: VideoProject = {
      id: "p", title: "test", videoUri: "file:///clip.mp4", thumbnailUri: null, duration: 8,
      createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 2, filter: null, textOverlay: null,
      textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks,
    };
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };
    const updater = (prev: TimelineTrack[]) => nudgeClipPosition(prev, "x", 0.5).tracks;
    const first = editorReducer(state, { type: "UPDATE_TRACKS", updater });
    const second = editorReducer(first, { type: "UPDATE_TRACKS", updater });
    expect(second.currentProject?.tracks?.[0].clips[0].timelineOffset).toBe(2);
    const undone = editorReducer(second, { type: "UNDO" });
    expect(undone.currentProject?.tracks?.[0].clips[0].timelineOffset).toBe(1.5);
    expect(editorReducer(undone, { type: "UNDO" }).currentProject?.tracks).toEqual(tracks);
  });
});
