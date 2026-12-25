import { describe, expect, it, vi } from "vitest";
import { alignClipToPlayhead } from "../lib/clip-align-playhead";
import { editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("expo-audio", () => ({}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

function clip(id: string, timelineOffset: number): TimelineClip {
  return { id, name: id, sourceUri: "file:///clip.mp4", timelineOffset, trimStart: 0, trimEnd: 2,
    duration: 2, speed: 1, volume: 1 };
}

function row(id: string, clips: TimelineClip[]): TimelineTrack {
  return { id, label: id.toUpperCase(), clips, type: "video", volume: 1, color: "#fff", isMuted: false, isSolo: false };
}

describe("alignClipToPlayhead", () => {
  it("rounds to milliseconds and sorts only the chosen track after crossing another clip", () => {
    const selected = clip("x", 0);
    const other = clip("other", 2);
    const tracks = [row("a", [clip("x", 5)]), row("b", [selected, other])];
    const result = alignClipToPlayhead(tracks, "x", 5.1236, "start", "b");
    expect(result).toMatchObject({ aligned: true, nextOffset: 5.124 });
    expect(result.tracks[0]).toBe(tracks[0]);
    expect(result.tracks[1].clips).toEqual([other, { ...selected, timelineOffset: 5.124 }]);
    expect(tracks[1].clips).toEqual([clip("x", 0), other]);
  });

  it.each([[2, 4], [0.5, 1]])("aligns the end at speed %s", (speed, nextOffset) => {
    const selected = { ...clip("x", 3), speed };
    const result = alignClipToPlayhead([row("a", [selected])], "x", 5, "end");
    expect(result).toMatchObject({ aligned: true, nextOffset });
    expect(result.tracks[0].clips).toEqual([{ ...selected, timelineOffset: nextOffset }]);
  });

  it("aligns the midpoint of a trimmed, sped-up clip to millisecond precision and sorts the track", () => {
    const selected = { ...clip("x", 0), trimStart: 0.25, speed: 2 };
    const other = clip("other", 2);
    const playheadTime = 5.5611;
    const result = alignClipToPlayhead([row("a", [selected, other])], "x", playheadTime, "center");
    expect(result).toMatchObject({ aligned: true, nextOffset: 5.124 });
    expect(result.tracks[0].clips).toEqual([other, { ...selected, timelineOffset: 5.124 }]);
    expect(result.tracks[0].clips[1].timelineOffset + 0.875 / 2).toBeCloseTo(playheadTime, 3);
  });

  it("places the clip at zero when the playhead is exactly half a clip duration from the start", () => {
    const tracks = [row("a", [clip("x", 2)])];
    const result = alignClipToPlayhead(tracks, "x", 1, "center");
    expect(result).toMatchObject({ aligned: true, nextOffset: 0 });
    expect(result.tracks[0].clips[0].timelineOffset).toBe(0);
  });

  it.each([
    ["x", 1.999, "end", "before-start"], ["x", 2, "start", "already-aligned"],
    ["x", 4, "end", "already-aligned"], ["missing", 1, "start", "not-found"],
    ["x", NaN, "start", "invalid-time"], ["x", -1, "end", "invalid-time"],
    ["x", Infinity, "start", "invalid-time"], ["x", 1, "start", "locked"],
    ["x", 4.002, "start", "overlap"], ["x", 7.998, "start", "overlap"],
    ["x", 0.999, "center", "before-start"], ["x", 3, "center", "already-aligned"],
    ["x", 6, "center", "overlap"], ["x", 2, "center", "locked"],
    ["x", NaN, "center", "invalid-time"], ["missing", 2, "center", "not-found"],
  ] as const)("blocks %s at %s (%s) with %s and preserves identity", (id, time, edge, reason) => {
    const tracks = [{ ...row("a", [clip("x", 2), clip("other", 6)]), isLocked: reason === "locked" }];
    const result = alignClipToPlayhead(tracks, id, time, edge);
    expect(result).toMatchObject({ aligned: false, reason });
    expect(result.tracks).toBe(tracks);
  });

  it.each([4, 8])("allows touching the neighboring cut at offset %s", nextOffset => {
    const tracks = [row("a", [clip("x", 2), clip("other", 6)])];
    expect(alignClipToPlayhead(tracks, "x", nextOffset, "start")).toMatchObject({ aligned: true, nextOffset });
  });

  it("tolerates a sub-millisecond rounding error at zero", () => {
    const tracks = [row("a", [clip("x", 2)])];
    expect(alignClipToPlayhead(tracks, "x", 1.99995, "end")).toMatchObject({ aligned: true, nextOffset: 0 });
  });

  it("undoes each alignment in a single step", () => {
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
    const first = editorReducer(state, {
      type: "UPDATE_TRACKS", updater: prev => alignClipToPlayhead(prev, "x", 3, "start").tracks,
    });
    const second = editorReducer(first, {
      type: "UPDATE_TRACKS", updater: prev => alignClipToPlayhead(prev, "x", 8, "end").tracks,
    });
    expect(second.currentProject?.tracks?.[0].clips[0].timelineOffset).toBe(6);
    const undone = editorReducer(second, { type: "UNDO" });
    expect(undone.currentProject?.tracks?.[0].clips[0].timelineOffset).toBe(3);
    expect(editorReducer(undone, { type: "UNDO" }).currentProject?.tracks).toEqual(tracks);
  });
});
