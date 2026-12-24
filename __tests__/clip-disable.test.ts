import { describe, expect, it, vi } from "vitest";
import { enableAllClips, filterEnabledTrackClips, isClipDisabled, toggleClipDisabled } from "../lib/clip-disable";
import { editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import { buildRenderPlan } from "../lib/render-plan/build";
import { interchangeTracks } from "../lib/interchange-timeline";
import { renderProjectWav } from "../lib/export-audio";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("expo-audio", () => ({}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

function clip(id: string, overrides: Partial<TimelineClip> = {}): TimelineClip {
  return { id, name: id, sourceUri: `file:///${id}.mp4`, duration: 5, trimStart: 0, trimEnd: 5,
    timelineOffset: 0, speed: 1, volume: 1, ...overrides };
}

function track(type: TimelineTrack["type"], ...clips: TimelineClip[]): TimelineTrack {
  return { id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "#ffffff" };
}

function project(...tracks: TimelineTrack[]): VideoProject {
  return { id: "p", title: "test", videoUri: "file:///legacy.mp4", thumbnailUri: null, duration: 5,
    createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 5, filter: null, textOverlay: null,
    textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks };
}

const settings = { quality: "high", fps: 30, codec: "h264" } as const;

describe("enableAllClips", () => {
  it("restores disabled video, audio and BGM clips while sharing untouched data", () => {
    const enabled = clip("enabled", { isDisabled: false });
    const untouchedTrack = { ...track("audio", clip("untouched")), id: "untouched-audio" };
    const tracks = [
      track("video", clip("video", { isDisabled: true, timelineOffset: 5 }), enabled),
      track("audio", clip("audio", { isDisabled: true })),
      track("bgm", clip("bgm", { isDisabled: true })),
      untouchedTrack,
    ];

    const result = enableAllClips(tracks);

    expect(result).toMatchObject({ count: 3, skippedLocked: 0 });
    expect(result.tracks).not.toBe(tracks);
    expect(result.tracks[0].clips[1]).toBe(enabled);
    expect(result.tracks[3]).toBe(untouchedTrack);
    for (const [index, type] of (["video", "audio", "bgm"] as const).entries()) {
      const original = tracks[index].clips[0];
      const restored = result.tracks[index].clips[0];
      expect(result.tracks[index]).not.toBe(tracks[index]);
      expect(restored).not.toBe(original);
      expect(restored).toStrictEqual(clip(type, { timelineOffset: original.timelineOffset }));
      expect("isDisabled" in restored).toBe(false);
      expect(original.isDisabled).toBe(true);
    }
  });

  it("counts only disabled clips on locked tracks and keeps those tracks intact", () => {
    const locked = {
      ...track("audio", clip("x", { isDisabled: true }), clip("y", { isDisabled: true }), clip("z")),
      isLocked: true,
    };
    const tracks = [track("video", clip("x", { isDisabled: true })), locked];

    const result = enableAllClips(tracks);

    expect(result).toMatchObject({ count: 1, skippedLocked: 2 });
    expect("isDisabled" in result.tracks[0].clips[0]).toBe(false);
    expect(result.tracks[1]).toBe(locked);
    expect(result.tracks[1].clips.map(clip => clip.isDisabled)).toEqual([true, true, undefined]);
  });

  it("enables a disabled child of an enabled compound clip", () => {
    const child = clip("child", { isDisabled: true });
    const group = clip("group", { compound: { label: "Group", clips: [child] } });

    const result = enableAllClips([track("video", group)]);

    expect(result).toMatchObject({ count: 1, skippedLocked: 0 });
    const restored = result.tracks[0].clips[0];
    expect(restored.compound?.clips).toStrictEqual([clip("child")]);
    expect(child.isDisabled).toBe(true);
  });

  it("enables and counts both a disabled compound clip and its disabled child", () => {
    const group = clip("group", {
      isDisabled: true,
      compound: { label: "Group", clips: [clip("child", { isDisabled: true })] },
    });

    const result = enableAllClips([track("video", group)]);

    expect(result).toMatchObject({ count: 2, skippedLocked: 0 });
    expect(result.tracks[0].clips[0]).toStrictEqual(clip("group", {
      compound: { label: "Group", clips: [clip("child")] },
    }));
  });

  it("enables descendants in nested compounds while sharing untouched branches", () => {
    const nested = clip("nested", { compound: { label: "Nested", clips: [clip("off", { isDisabled: true })] } });
    const untouched = clip("untouched", { compound: { label: "Untouched", clips: [clip("on")] } });
    const group = clip("group", { compound: { label: "Group", clips: [nested, untouched] } });
    const parentOnly = clip("parent-only", { isDisabled: true, compound: untouched.compound });

    const result = enableAllClips([track("video", group, parentOnly)]);

    expect(result).toMatchObject({ count: 2, skippedLocked: 0 });
    const [restoredGroup, restoredParent] = result.tracks[0].clips;
    const children = restoredGroup.compound?.clips;
    expect(children?.[0].compound?.clips).toStrictEqual([clip("off")]);
    expect(children?.[1]).toBe(untouched);
    expect(restoredParent.compound).toBe(parentOnly.compound);
  });

  it("counts disabled compound children on locked tracks without changing the input", () => {
    const child = clip("child", { isDisabled: true });
    const group = clip("group", { compound: { label: "Group", clips: [child] } });
    const tracks = [{ ...track("video", group), isLocked: true }];

    const result = enableAllClips(tracks);

    expect(result).toMatchObject({ count: 0, skippedLocked: 1 });
    expect(result.tracks).toBe(tracks);
    expect(child.isDisabled).toBe(true);
  });

  it("returns the input array when nothing can change", () => {
    const enabled = track("video", clip("v"), clip("off", { isDisabled: false }),
      clip("legacy", { isDisabled: "true" as unknown as boolean }));
    const locked = { ...track("audio", clip("l", { isDisabled: true })), isLocked: true };
    const enabledTracks = [enabled];
    const lockedOnly = [enabled, locked];

    expect(enableAllClips(enabledTracks)).toMatchObject({ count: 0, skippedLocked: 0 });
    expect(enableAllClips(enabledTracks).tracks).toBe(enabledTracks);
    expect(enableAllClips(lockedOnly)).toMatchObject({ count: 0, skippedLocked: 1 });
    expect(enableAllClips(lockedOnly).tracks).toBe(lockedOnly);
  });

  it("restores all clips in one undoable reducer update", () => {
    const input = project(track("video", clip("v", { isDisabled: true })), track("audio", clip("a", { isDisabled: true })));
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [input], currentProject: input, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };

    const updated = editorReducer(state, { type: "UPDATE_TRACKS", updater: prev => enableAllClips(prev).tracks });

    expect(updated.currentProject?.tracks).toStrictEqual([track("video", clip("v")), track("audio", clip("a"))]);
    expect(updated.past).toHaveLength(1);
    const undone = editorReducer(updated, { type: "UNDO" });
    expect(undone.past).toHaveLength(0);
    expect(undone.currentProject?.tracks).toStrictEqual(input.tracks);
  });
});

describe("clip enable / disable", () => {
  it("recognizes only literal true", () => {
    for (const value of [null, undefined, {}, { isDisabled: false }, { isDisabled: "true" as unknown as boolean }]) {
      expect(isClipDisabled(value)).toBe(false);
    }
    expect(isClipDisabled({ isDisabled: true })).toBe(true);
  });

  it("targets the selected track, preserves neighbors and removes the key on re-enable", () => {
    const tracks = [track("video", clip("x")), track("audio", clip("x"), clip("y"))];
    const next = toggleClipDisabled(tracks, "x", "audio");
    expect(next[0]).toBe(tracks[0]);
    expect(next[1].clips[1]).toBe(tracks[1].clips[1]);
    expect(next[1].clips[0].isDisabled).toBe(true);
    expect(tracks[1].clips[0]).not.toHaveProperty("isDisabled");
    const restored = toggleClipDisabled(next, "x", "audio");
    expect(restored).toStrictEqual(tracks);
    expect(restored[1].clips[0]).not.toHaveProperty("isDisabled");
    expect(toggleClipDisabled(tracks, "y")[1].clips[1].isDisabled).toBe(true);
  });

  it("returns the same array for locked or missing targets", () => {
    const tracks = [{ ...track("video", clip("v")), isLocked: true }, track("audio", clip("a"))];
    expect(toggleClipDisabled(tracks, "v")).toBe(tracks);
    expect(toggleClipDisabled(tracks, "missing")).toBe(tracks);
    expect(toggleClipDisabled(tracks, "a", "video")).toBe(tracks);
    expect(toggleClipDisabled(tracks, "v", "missing")).toBe(tracks);
  });

  it("records one undo step and ignores a locked edit in the reducer", () => {
    const input = project(track("video", clip("v")), { ...track("audio", clip("a")), isLocked: true });
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [input], currentProject: input, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };
    expect(editorReducer(state, { type: "UPDATE_TRACKS", updater: prev => toggleClipDisabled(prev, "a") })).toBe(state);
    const edited = editorReducer(state, { type: "UPDATE_TRACKS", updater: prev => toggleClipDisabled(prev, "v") });
    expect(edited.past).toHaveLength(1);
    expect(edited.currentProject?.tracks?.[0].clips[0].isDisabled).toBe(true);
    const undone = editorReducer(edited, { type: "UNDO" });
    expect(undone.currentProject?.tracks).toStrictEqual(input.tracks);
    expect(editorReducer(undone, { type: "REDO" }).currentProject?.tracks).toStrictEqual(edited.currentProject?.tracks);
  });

  it("preserves lanes, clip timing and the original timeline", () => {
    const keep = clip("keep", { timelineOffset: 5 });
    const tracks = [track("video", clip("v", { isDisabled: true }), keep), track("audio", clip("a", { isDisabled: true }))];
    const enabled = filterEnabledTrackClips(tracks);
    expect(enabled).toEqual([track("video", keep), track("audio")]);
    expect(enabled[0].clips[0]).toBe(keep);
    expect(tracks[0].clips).toHaveLength(2);
    expect(filterEnabledTrackClips(enabled)).toBe(enabled);
    expect(filterEnabledTrackClips([])).toEqual([]);
  });

  it("excludes disabled video, embedded audio and standalone audio before segment assembly", () => {
    const input = project(track("video", clip("off", { isDisabled: true }), clip("on", { timelineOffset: 5 })),
      track("audio", clip("muted", { isDisabled: true }), clip("music")));
    const plan = buildRenderPlan(input, settings);
    expect(plan.videoLayers.flatMap(layer => layer.segments.map(s => s.clipId))).toEqual(["on"]);
    const uris = [clip("on").sourceUri, clip("music").sourceUri].sort();
    expect(plan.audioLayers.flatMap(layer => layer.segments.map(s => s.uri)).sort()).toEqual(uris);
    expect(interchangeTracks(input, 48000).flatMap(t => t.clips.map(c => c.uri)).sort()).toEqual(uris);
  });

  it("keeps disabled compound children out of both output paths", () => {
    const group = clip("group", { isDisabled: true, compound: { label: "Group", clips: [clip("child")] } });
    const input = project(track("video", group, clip("on", { timelineOffset: 5 })));
    expect(buildRenderPlan(input, settings).videoLayers[0].segments.map(s => s.clipId)).toEqual(["on"]);
    expect(interchangeTracks(input, 48000)[0].clips.map(c => c.uri)).toEqual([clip("on").sourceUri]);
  });

  it("does not restore the legacy source when all video clips are disabled", async () => {
    const input = project(track("video", clip("v", { isDisabled: true })), track("audio", clip("v")));
    expect(() => buildRenderPlan(input, settings)).toThrow(/EMPTY_TIMELINE/);
    await expect(renderProjectWav(input)).rejects.toMatchObject({ reason: "NO_AUDIO" });
  });

  it("does not substitute embedded sound for disabled linked audio", async () => {
    const input = project(track("video", clip("v")), track("audio", clip("v", { isDisabled: true })));
    expect(buildRenderPlan(input, settings).audioLayers).toEqual([]);
    await expect(renderProjectWav(input)).rejects.toMatchObject({ reason: "NO_AUDIO" });
  });
});
