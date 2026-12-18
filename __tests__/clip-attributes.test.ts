import { describe, expect, it, vi } from "vitest";
import { editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import {
  applyClipAttributes, availableAttributeCategories, copyClipAttributes, pasteAttributesToTracks,
} from "../lib/clip-attributes";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null, setItem: async () => undefined },
}));

function clip(id: string, extra: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id, name: id, sourceUri: `file://${id}`, duration: 15, trimStart: 2, trimEnd: 6,
    timelineOffset: 10, speed: 1, volume: 1, ...extra,
  };
}

function track(type: TimelineTrack["type"], ...clips: TimelineClip[]): TimelineTrack {
  return { id: type, type, clips, label: type, isMuted: false, isSolo: false, volume: 1, color: "#fff" };
}

function source() {
  return clip("映像🎬", {
    trimStart: 0, trimEnd: 30, duration: 30, timelineOffset: 0, speed: 2, volume: 0,
    isReversed: true, freezeFrameAt: 9, audioFadeIn: 6, audioFadeOut: 3, autoDuck: false,
    transition: { type: "fade", duration: 0.5 }, blur: { mode: "gaussian", intensity: 10, target: "clip" },
    crop: { left: 2, top: 0, bottom: 1, right: 0 },
    keyframes: [4, 8].map((time) => ({ time, id: String(time), property: "x", value: time, easing: "linear" })),
    volumeKeyframes: [{ time: 10, easing: "linear", volume: 0.5 }],
    masks: [{
      id: "m", shape: "custom", inverted: false, feather: 2, x: 1, y: 1, width: 20, height: 20,
      points: [{ x: 3, y: 4 }],
      keyframes: [{ id: "k", time: 8, x: 1, y: 1, width: 5, height: 5, rotation: 0, easing: "linear" }],
    }],
  });
}

describe("clip attributes", () => {
  it("records metadata, keeps zero and false and omits empty collections and project color", () => {
    const copied = copyClipAttributes(clip("素材", { volume: 0, isFlippedH: false, masks: [], keyframes: [] }));
    expect(copied).toMatchObject({ clipId: "素材", clipName: "素材", copiedAt: expect.any(Number) });
    expect(availableAttributeCategories(copied)).toEqual(["speed", "audio", "transform"]);
    expect(copied.categories.color.hasValue).toBe(false);
    expect(copied.categories.audio.values.volume).toBe(0);
  });

  it("isolates nested source data and each paste", () => {
    const original = source();
    const copied = copyClipAttributes(original);
    original.masks![0].points![0].x = 90;
    const first = applyClipAttributes(clip("a"), copied, ["mask"]);
    expect(first.masks![0].points![0].x).toBe(3);
    first.masks![0].points![0].x = 12;
    expect(applyClipAttributes(clip("b"), copied, ["mask"]).masks![0].points![0].x).toBe(3);
    expect(original.masks![0].points![0].x).toBe(90);
    expect(copied.categories.mask.values.masks![0].keyframes![0].time).toBe(8);
  });

  it("preserves target identity, source, timing and compound data even for all categories", () => {
    const target = clip("target", { compound: { label: "group", clips: [clip("child")] } });
    const copied = copyClipAttributes(source());
    const result = applyClipAttributes(target, copied, availableAttributeCategories(copied));
    expect(result).toMatchObject({ ...target, speed: 2, volume: 0, isReversed: true, autoDuck: false });
    expect(result.compound).toBe(target.compound);
    expect(target.speed).toBe(1);
    expect(result.transition).toEqual(source().transition);
    expect(result.blur).toEqual(source().blur);
  });

  it.each([
    { speed: 5, expected: 2 },
    { speed: 0.25, expected: 0.5 },
  ])("removes variable speed and clamps $speed before fitting compound timing", ({ speed, expected }) => {
    const target = clip("group", {
      compound: { label: "group", clips: [clip("slow", { speed: 0.125 }), clip("fast", { speed: 8 })] },
    });
    const points = [{ position: 0, speed: 4 }, { position: 1, speed: 4 }];
    const copied = copyClipAttributes({
      ...source(), speed, speedRamp: { preset: "custom", points }, speedCurve: { name: "custom", points },
    });
    const result = applyClipAttributes(target, copied, ["audio", "transform", "mask", "speed"]);
    expect(result.speedRamp).toBeUndefined();
    expect(result.speedCurve).toBeUndefined();
    expect(result.speed).toBe(expected);
    const duration = 4 / expected;
    expect(result.audioFadeIn).toBeCloseTo(duration * 2 / 3);
    expect(result.audioFadeOut).toBeCloseTo(duration / 3);
    expect(result.volumeKeyframes![0].time).toBe(duration);
    expect(result.keyframes!.map((key) => key.time)).toEqual([duration / 2, duration]);
    expect(result.masks![0].keyframes![0].time).toBe(duration);
    expect(result.freezeFrameAt).toBe(duration);
    expect(result.compound).toBe(target.compound);
  });

  it("replaces only selected groups and clears stale speed curves", () => {
    const target = clip("t", { speedCurve: { name: "custom", points: [] }, isStabilized: true });
    const result = applyClipAttributes(target, copyClipAttributes(source()), ["speed"]);
    expect(result).toEqual({ ...clip("t"), speed: 2, isReversed: true, freezeFrameAt: 2, isStabilized: true });
    expect(applyClipAttributes(target, copyClipAttributes(source()), [])).toBe(target);
  });

  it("fits fades and all animation families after speed changes regardless of selection order", () => {
    const result = applyClipAttributes(clip("t"), copyClipAttributes(source()), ["audio", "transform", "mask", "speed"]);
    expect(result.audioFadeIn).toBeCloseTo(4 / 3);
    expect(result.audioFadeOut).toBeCloseTo(2 / 3);
    expect(result.volumeKeyframes![0].time).toBe(2);
    expect(result.keyframes!.map((key) => key.time)).toEqual([1, 2]);
    expect(result.masks![0].keyframes![0].time).toBe(2);
  });

  it("uses target ramp timing and handles invalid fades and zero duration", () => {
    const target = clip("t", { speedRamp: { preset: "custom", points: [{ position: 0, speed: 4 }, { position: 1, speed: 4 }] } });
    const copied = copyClipAttributes(clip("s", { audioFadeIn: -2, audioFadeOut: 8 }));
    expect(applyClipAttributes(target, copied, ["audio"])).toMatchObject({ audioFadeIn: 0, audioFadeOut: 1 });
    expect(applyClipAttributes(clip("empty", { trimEnd: 2 }), copied, ["audio"]).audioFadeOut).toBe(0);
  });

  it.each(["audio", "bgm"] as const)("guards visual groups on %s", (type) => {
    const tracks = [track(type, clip("a"))];
    const ids = new Set(["a"]);
    const copied = copyClipAttributes(source());
    expect(pasteAttributesToTracks(tracks, ids, copied, ["effects", "mask", "transform", "transition"]).tracks).toBe(tracks);
    const result = pasteAttributesToTracks(tracks, ids, copied, ["audio", "mask"]);
    expect(result.updatedCount).toBe(1);
    expect(result.tracks[0].clips[0]).toMatchObject({ volume: 0 });
    expect(result.tracks[0].clips[0].masks).toBeUndefined();
  });

  it("returns the exact original array when nothing applies", () => {
    const tracks = [track("video", clip("a"))];
    const copied = copyClipAttributes(clip("s"));
    for (const result of [
      pasteAttributesToTracks(tracks, new Set(), copied, ["audio"]),
      pasteAttributesToTracks(tracks, new Set(["missing"]), copied, ["audio"]),
      pasteAttributesToTracks(tracks, new Set(["a"]), copied, []),
      pasteAttributesToTracks(tracks, new Set(["a"]), copied, ["mask"]),
    ]) {
      expect(result.tracks).toBe(tracks);
      expect(result.updatedCount).toBe(0);
    }
  });

  it("undoes and redoes a batch with one history entry through UPDATE_TRACKS", () => {
    const tracks = [track("video", clip("a"), clip("b"))];
    const project: VideoProject = {
      id: "p", title: "t", videoUri: "file://a", thumbnailUri: null, duration: 15,
      createdAt: "", updatedAt: "", trimStart: 2, trimEnd: 6, filter: null, textOverlay: null,
      textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks,
    };
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };
    const batch = pasteAttributesToTracks(tracks, new Set(["a", "b"]), copyClipAttributes(source()), ["speed", "audio"]);
    const applied = editorReducer(state, { type: "UPDATE_TRACKS", updater: batch.tracks, at: 1000 });
    expect(applied.past).toHaveLength(1);
    expect(applied.currentProject?.speed).toBe(2);
    const undone = editorReducer(applied, { type: "UNDO" });
    expect(undone.currentProject?.tracks).toEqual(tracks);
    expect(editorReducer(undone, { type: "REDO" }).currentProject?.tracks).toEqual(batch.tracks);
  });

  it("updates multiple clips independently and shares unaffected tracks and clips", () => {
    const tracks = [track("video", clip("a"), clip("b"), clip("c")), track("audio", clip("d"))];
    const result = pasteAttributesToTracks(tracks, new Set(["a", "c"]), copyClipAttributes(source()), ["transform"]);
    expect(result.updatedCount).toBe(2);
    const [a, b, c] = result.tracks[0].clips;
    expect(a.crop).toEqual(source().crop);
    expect(a.crop).not.toBe(c.crop);
    expect(c.crop).toEqual(a.crop);
    expect(b).toBe(tracks[0].clips[1]);
    expect(result.tracks[1]).toBe(tracks[1]);
    expect(tracks[0].clips[0].crop).toBeUndefined();
  });
});
