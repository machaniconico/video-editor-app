import { describe, expect, it, vi } from "vitest";
import { getClipTrackMoveAvailability, moveClipBetweenTracks, moveClipToTrackEdge } from "../lib/clip-track-move";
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

describe("moving a clip between tracks", () => {
  const selected = clip("x", 2);
  const source = row("v2", [selected, clip("stay", 6)]);

  it("moves up and back down, preserving clip identity, touching cuts and stable sorted order", () => {
    const tracks = [row("v1", [clip("after", 4), clip("a", 0), clip("b", 0)]), source, row("v3")];
    const up = moveClipBetweenTracks(tracks, "x", "up");
    expect(up).toMatchObject({ moved: true, targetTrackId: "v1", targetTrackLabel: "V1" });
    expect(up.tracks[0].clips.map(c => c.id)).toEqual(["a", "b", "x", "after"]);
    expect(up.tracks[0].clips[2]).toBe(selected);
    expect(up.tracks[1].clips).toEqual([source.clips[1]]);
    expect(up.tracks[2]).toBe(tracks[2]);
    expect(tracks[0].clips.map(c => c.id)).toEqual(["after", "a", "b"]);
    expect(source.clips[0]).toBe(selected);
    expect(moveClipBetweenTracks(up.tracks, "x", "down").tracks[1]).toEqual(source);
  });

  it("restores both tracks in one undo and reapplies the move on redo", () => {
    const tracks = [row("v1"), source];
    const project: VideoProject = {
      id: "p", title: "test", videoUri: "file:///clip.mp4", thumbnailUri: null, duration: 8,
      createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 2, filter: null, textOverlay: null,
      textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks,
    };
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };
    const move = moveClipBetweenTracks(tracks, "x", "up");
    const edited = editorReducer(state, { type: "UPDATE_TRACKS", updater: move.tracks });
    expect(edited.past).toHaveLength(1);
    expect(edited.currentProject?.tracks).toStrictEqual(move.tracks);
    const undone = editorReducer(edited, { type: "UNDO" });
    expect(undone.currentProject?.tracks).toStrictEqual(tracks);
    expect(editorReducer(undone, { type: "REDO" }).currentProject?.tracks).toStrictEqual(move.tracks);
  });

  it("allows audio to BGM but never crosses the video boundary", () => {
    const tracks = [source, row("audio", [clip("voice", 0)], "audio"), row("bgm", [], "bgm")];
    expect(moveClipBetweenTracks(tracks, "voice", "down")).toMatchObject({ moved: true, targetTrackId: "bgm" });
    expect(moveClipBetweenTracks(tracks, "voice", "up").reason).toBe("no-target-track");
    expect(moveClipBetweenTracks(tracks, "x", "down").reason).toBe("no-target-track");
  });

  it.each([
    ["not-found", [row("empty")]],
    ["no-target-track", [source]],
    ["source-locked", [{ ...source, isLocked: true }, row("v3")]],
    ["target-locked", [source, { ...row("v3"), isLocked: true }, row("v4")]],
    ["overlap", [source, row("v3", [clip("other", 3.998)]), row("v4")]],
    ["overlap", [source, row("v3", [clip("other", 0.1)])]],
  ] as const)("preserves the input on %s", (reason, rows) => {
    const tracks = [...rows];
    const result = moveClipBetweenTracks(tracks, "x", "down");
    expect(result).toMatchObject({ moved: false, reason });
    expect(result.tracks).toBe(tracks);
    expect(getClipTrackMoveAvailability(tracks, "x")).toMatchObject({ canMoveDown: false, downReason: reason });
  });

  it("uses playback speed and tolerates sub-millisecond rounding", () => {
    const tracks = [row("v1", [{ ...selected, speed: 2 }]), row("v2", [clip("next", 2.9995)])];
    expect(moveClipBetweenTracks(tracks, "x", "down").moved).toBe(true);
  });

  it("reports both adjacent labels and checks each direction independently", () => {
    const tracks = [row("v1"), row("a", [], "audio"), source, row("v3", [clip("other", 3)])];
    expect(getClipTrackMoveAvailability(tracks, "x")).toEqual({
      canMoveUp: true, upTrackLabel: "V1", canMoveDown: false, downReason: "overlap", downTrackLabel: "V3",
    });
  });

  it("respects the selected track when clip IDs repeat", () => {
    const tracks = [{ ...row("v1", [clip("x", 0)]), isLocked: true }, source, row("v3")];
    const result = moveClipBetweenTracks(tracks, "x", "down", "v2");
    expect(result.tracks[0]).toBe(tracks[0]);
    expect(result.tracks[2].clips).toEqual([selected]);
  });
});

describe("moving a clip to a track edge", () => {
  const selected = clip("x", 2);
  const source = row("source", [selected, clip("stay", 6)]);

  it.each([
    ["top", 1],
    ["bottom", 5],
  ] as const)("moves directly to the %s compatible track", (edge, targetIndex) => {
    const tracks = [
      row("audio", [], "audio"),
      row("top", [clip("after", 4), clip("before", 0)]),
      row("near-top", [clip("overlap", 2)]),
      source,
      { ...row("near-bottom"), isLocked: true },
      row("bottom", [clip("after", 4), clip("before", 0)]),
      row("bgm", [], "bgm"),
    ];
    const result = moveClipToTrackEdge(tracks, "x", edge);

    expect(result).toMatchObject({ moved: true, targetTrackId: edge, targetTrackLabel: edge.toUpperCase() });
    expect(result.tracks[targetIndex].clips.map(c => c.id)).toEqual(["before", "x", "after"]);
    expect(result.tracks[targetIndex].clips[1]).toBe(selected);
    expect(result.tracks[3].clips).toEqual([source.clips[1]]);
    tracks.forEach((track, index) => {
      if (index !== targetIndex && index !== 3) expect(result.tracks[index]).toBe(track);
    });
    expect(tracks[targetIndex].clips.map(c => c.id)).toEqual(["after", "before"]);
    expect(source.clips[0]).toBe(selected);
  });

  it.each([
    ["top", "not-found", [row("empty")]],
    ["top", "no-target-track", [row("audio", [], "audio"), source, row("bottom")]],
    ["bottom", "no-target-track", [row("top"), source, row("bgm", [], "bgm")]],
    ["top", "no-target-track", [source]],
    ["bottom", "no-target-track", [source]],
    ["bottom", "source-locked", [{ ...source, isLocked: true }, row("bottom")]],
    ["top", "target-locked", [{ ...row("top"), isLocked: true }, row("available"), source]],
    ["bottom", "overlap", [source, row("available"), row("bottom", [clip("other", 3.998)])]],
  ] as const)("preserves all tracks moving %s when blocked by %s", (edge, reason, rows) => {
    const tracks = [...rows];
    const result = moveClipToTrackEdge(tracks, "x", edge);
    expect(result).toEqual({ tracks, moved: false, reason });
    expect(result.tracks).toBe(tracks);
  });

  it("uses playback speed and the same overlap tolerance as adjacent moves", () => {
    const tracks = [
      row("source", [{ ...selected, speed: 2 }]), row("near"), row("bottom", [clip("next", 2.9995)]),
    ];
    expect(moveClipToTrackEdge(tracks, "x", "bottom")).toMatchObject({ moved: true, targetTrackId: "bottom" });
  });

  it("moves audio and BGM clips within the same section", () => {
    const voice = clip("voice", 0);
    const tracks = [row("video-top"), row("bgm", [], "bgm"), row("audio", [voice], "audio"), row("video-bottom")];
    const result = moveClipToTrackEdge(tracks, "voice", "top");
    expect(result).toMatchObject({ moved: true, targetTrackId: "bgm" });
    expect(moveClipToTrackEdge(result.tracks, "voice", "bottom")).toMatchObject({ moved: true, targetTrackId: "audio" });
  });

  it("uses the explicit track ID to resolve a repeated clip ID", () => {
    const tracks = [row("copy", [clip("x", 0)]), source, row("bottom")];
    expect(moveClipToTrackEdge(tracks, "x", "bottom")).toMatchObject({ moved: false, reason: "not-found" });
    const result = moveClipToTrackEdge(tracks, "x", "bottom", "source");
    expect(result.tracks[0]).toBe(tracks[0]);
    expect(result.tracks[2].clips[0]).toBe(selected);
  });
});
