import { describe, expect, it, vi } from "vitest";
import { editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import { rippleDeleteClips } from "../lib/ripple-delete";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null, setItem: async () => undefined },
}));

function clip(id: string, timelineOffset: number, duration = 2, speed = 1): TimelineClip {
  return { id, name: id, sourceUri: "file://" + id, duration, trimStart: 0, trimEnd: duration,
    timelineOffset, speed, volume: 1 };
}

function row(...clips: TimelineClip[]): TimelineTrack {
  return { id: "v", type: "video", clips, label: "video", color: "#fff", volume: 1, isMuted: false, isSolo: false };
}

const targets = (...ids: string[]) => new Map([["v", new Set(ids)]]);
const offsets = (track: TimelineTrack) => track.clips.map(c => c.timelineOffset);

describe("rippleDeleteClips", () => {
  it("keeps existing gaps and returns survivors in timeline order", () => {
    const track = row(clip("d", 13), clip("b", 4, 3), clip("a", 0), clip("c", 8));
    const result = rippleDeleteClips([track], targets("b"));
    expect(result).toMatchObject({ deletedCount: 1, shiftedCount: 2, skippedLockedCount: 0 });
    expect(offsets(result.tracks[0])).toEqual([0, 5, 10]);
    expect(offsets(track)).toEqual([13, 4, 0, 8]);
    expect(rippleDeleteClips(result.tracks, targets("b")).tracks).toBe(result.tracks);
  });

  it("accumulates only preceding intervals on the selected track", () => {
    const other = { ...row(clip("a", 0)), id: "other" };
    const track = row(clip("a", 0), clip("b", 2), clip("c", 5, 3), clip("d", 9));
    const result = rippleDeleteClips([track, other], targets("a", "c"));
    expect(result).toMatchObject({ deletedCount: 2, shiftedCount: 2 });
    expect(offsets(result.tracks[0])).toEqual([0, 4]);
    expect(result.tracks[1]).toBe(other);
  });

  it("shifts a clip by the part of a removal before its start", () => {
    const track = row(clip("a", 0, 5), clip("b", 4.5, 3.5));
    const result = rippleDeleteClips([track], targets("a"));
    expect(offsets(result.tracks[0])).toEqual([0]);
  });

  it("preserves the original separation of overlapping survivors", () => {
    const track = row(clip("a", 0, 2), clip("b", 5, 4), clip("c", 8, 3));
    const result = rippleDeleteClips([track], targets("a"));
    expect(offsets(result.tracks[0])).toEqual([3, 6]);
  });

  it("keeps the original separation when only the later overlapping survivor would shift", () => {
    const track = row(clip("a", 1, 7), clip("b", 3, 2), clip("c", 4, 3));
    const result = rippleDeleteClips([track], targets("b"));
    expect(offsets(result.tracks[0])).toEqual([1, 4]);
  });

  it("preserves the original separation from a non-adjacent overlapping survivor", () => {
    const track = row(clip("a", 1, 7), clip("b", 2, 1), clip("d", 4, 1), clip("c", 6, 3));
    const result = rippleDeleteClips([track], targets("d"));
    expect(offsets(result.tracks[0])).toEqual([1, 2, 6]);
  });

  it("keeps a shifted clip clear of all earlier survivors that it did not overlap", () => {
    const track = row(clip("a", 0, 6), clip("b", 2, 1), clip("c", 3, 5), clip("d", 7));
    const result = rippleDeleteClips([track], targets("c"));
    expect(offsets(result.tracks[0])).toEqual([0, 2, 6]);
  });

  it("merges overlapping removals and clamps a shifted clip to the previous end", () => {
    const track = row(clip("x", 3, 3), clip("y", 1, 4), clip("a", 2), clip("b", 6), clip("c", 15));
    const result = rippleDeleteClips([track], targets("x", "y"));
    expect(offsets(result.tracks[0])).toEqual([1, 3, 10]);
    expect(result.shiftedCount).toBe(3);
  });

  it("removes a final clip without moving earlier clips", () => {
    const result = rippleDeleteClips([row(clip("a", 0), clip("b", 3))], targets("b"));
    expect(result).toMatchObject({ deletedCount: 1, shiftedCount: 0 });
    expect(offsets(result.tracks[0])).toEqual([0]);
  });

  it("counts only matching locked clips and preserves no-op references", () => {
    const tracks = [{ ...row(clip("a", 0)), isLocked: true }];
    const selection = targets("a", "missing");
    const result = rippleDeleteClips(tracks, selection);
    expect(result).toMatchObject({ deletedCount: 0, shiftedCount: 0, skippedLockedCount: 1 });
    expect(result.tracks).toBe(tracks);
    selection.set("other", new Set(["a"]));
    const mixed = rippleDeleteClips([...tracks, { ...row(clip("a", 1)), id: "other" }], selection);
    expect(mixed.tracks[0]).toBe(tracks[0]);
    expect(mixed).toMatchObject({ deletedCount: 1, skippedLockedCount: 1 });
  });

  it("uses playback duration and tolerates sub-millisecond boundary drift", () => {
    const track = row(clip("a", 1, 6, 2), clip("b", 3.9996), clip("c", 7.1234));
    expect(offsets(rippleDeleteClips([track], targets("a")).tracks[0])).toEqual([1, 4.123]);
  });

  it("undoes removal and movement together across tracks", () => {
    const tracks = [row(clip("a", 0), clip("b", 2)), { ...row(clip("a", 1), clip("c", 5)), id: "other" }];
    const project: VideoProject = {
      id: "p", title: "t", videoUri: "file://a", thumbnailUri: null, duration: 7,
      createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 2, filter: null, textOverlay: null,
      textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks,
    };
    const selection = targets("a").set("other", new Set(["a"]));
    const edited = editorReducer({
      projects: [project], currentProject: project, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: Date.now(),
    }, { type: "UPDATE_TRACKS", updater: prev => rippleDeleteClips(prev, selection).tracks });
    expect(edited.past).toHaveLength(1);
    expect(edited.currentProject?.tracks?.map(offsets)).toEqual([[0], [3]]);
    expect(editorReducer(edited, { type: "UNDO" }).currentProject?.tracks).toEqual(tracks);
  });
});
