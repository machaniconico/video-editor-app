import { describe, expect, it, vi } from "vitest";
import { applyTrackSelection } from "../lib/multi-select";
import { editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import {
  availableResetCategories, hasResettableAttribute, resetAttributesOnTracks, resetClipAttributes, resetSelectionAttributes,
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

describe("resetSelectionAttributes", () => {
  it("resets all transform fields while preserving audio, speed and effects", () => {
    const original = { ...source(), isFlippedH: true, isFlippedV: true };
    const unselected = clip("unselected", { isFlippedH: true });
    const tracks = [track("video", original, unselected)];
    const selection = new Map([["video", new Set([original.id])]]);

    const result = resetSelectionAttributes(tracks, selection, ["transform"]);
    expect(result.updatedCount).toBe(1);
    expect(result.skippedLockedCount).toBe(0);
    const expected: TimelineClip = { ...original };
    delete expected.keyframes;
    delete expected.isFlippedH;
    delete expected.isFlippedV;
    delete expected.crop;
    expect(result.tracks[0].clips[0]).toStrictEqual(expected);
    expect(result.tracks[0].clips[1]).toBe(unselected);
    expect(original).toStrictEqual({ ...source(), isFlippedH: true, isFlippedV: true });
  });

  it("scopes duplicate clip IDs to the selected track", () => {
    const first = track("video", clip("shared", { isFlippedH: true }));
    const second = { ...track("video", clip("shared", { isFlippedV: true })), id: "second" };
    const result = resetSelectionAttributes([first, second], new Map([[second.id, new Set(["shared"])]]), ["transform"]);

    expect(result.updatedCount).toBe(1);
    expect(result.tracks[0]).toBe(first);
    expect(result.tracks[1].clips[0]).toStrictEqual(clip("shared"));
  });

  it("counts only existing selected clips on locked tracks", () => {
    const locked = { ...track("video", clip("one"), clip("two", { isFlippedH: true }), clip("unselected")), isLocked: true };
    const editable = { ...track("video", clip("one", { isFlippedV: true })), id: "editable" };
    const selection = new Map([[locked.id, new Set(["one", "two", "stale"])], [editable.id, new Set(["one"])]]);
    const result = resetSelectionAttributes([locked, editable], selection, ["transform"]);

    expect(result.skippedLockedCount).toBe(2);
    expect(result.updatedCount).toBe(1);
    expect(result.tracks[0]).toBe(locked);
    expect(result.tracks[1].clips[0]).toStrictEqual(clip("one"));
  });

  it.each(["audio", "bgm"] as const)("skips transform resets on %s tracks", type => {
    const tracks = [track(type, clip("one", { isFlippedH: true }))];
    const result = resetSelectionAttributes(tracks, new Map([[type, new Set(["one"])]]), ["transform"]);

    expect(result).toEqual({ tracks, updatedCount: 0, skippedLockedCount: 0 });
    expect(result.tracks).toBe(tracks);
  });

  it("keeps the same tracks when nothing can be reset", () => {
    const tracks = [track("video", clip("plain", { isFlippedH: false, keyframes: [] }))];
    const selected = new Map([["video", new Set(["plain", "stale"])]]);

    expect(resetSelectionAttributes(tracks, selected, ["transform"]).tracks).toBe(tracks);
    expect(resetSelectionAttributes(tracks, new Map(), ["transform"]).tracks).toBe(tracks);
    expect(resetSelectionAttributes(tracks, selected, []).tracks).toBe(tracks);
  });

  it("resets only audio attributes on selected video, audio and BGM clips", () => {
    const audioAttributes = {
      volume: 0.4,
      volumeKeyframes: [{ time: 1, easing: "linear", volume: 0.5 }],
      audioFadeIn: 1,
      audioFadeOut: 2,
      audioEq: { lowDb: 3, midDb: 0, highDb: -2 },
      autoDuck: true,
      autoDuckAmount: 75,
    } satisfies Partial<TimelineClip>;
    const video = clip("video", {
      speed: 2, isReversed: true, isFlippedH: true, crop: { left: 2, top: 0, bottom: 0, right: 0 },
      keyframes: [{ time: 1, id: "k", property: "x", value: 3, easing: "linear" }],
    });
    const audio = clip("audio", { speed: 0.5 });
    const bgm = clip("bgm", { speed: 1.5 });
    const unselected = clip("unselected", audioAttributes);
    const tracks = [
      track("video", { ...video, ...audioAttributes }, unselected),
      track("audio", { ...audio, ...audioAttributes }),
      track("bgm", { ...bgm, ...audioAttributes }),
    ];
    const selection = new Map(tracks.map(({ id }) => [id, new Set([id])]));

    const result = resetSelectionAttributes(tracks, selection, ["audio"]);

    expect(result.updatedCount).toBe(3);
    expect(result.skippedLockedCount).toBe(0);
    expect(result.tracks.map(({ clips }) => clips[0])).toStrictEqual([video, audio, bgm]);
    expect(result.tracks[0].clips[1]).toBe(unselected);
    expect(tracks[0].clips[0]).toStrictEqual({ ...video, ...audioAttributes });
  });

  it("skips locked audio clips and preserves tracks when editable audio is already at defaults", () => {
    const locked = { ...track("audio", clip("locked", { volume: 0.4, autoDuck: true })), isLocked: true };
    const editable = track("video", clip("default-audio", { audioFadeIn: 0, volumeKeyframes: [], speed: 2 }));
    const tracks = [locked, editable];
    const selection = new Map([
      [locked.id, new Set(["locked", "missing"])],
      [editable.id, new Set(["default-audio"])],
    ]);

    const result = resetSelectionAttributes(tracks, selection, ["audio"]);

    expect(result.updatedCount).toBe(0);
    expect(result.skippedLockedCount).toBe(1);
    expect(result.tracks).toBe(tracks);
  });

  it("resets only effects on selected clips on editable video tracks", () => {
    const effects = {
      chromaKey: { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 },
      blendMode: "multiply",
      isStabilized: true,
      blur: { mode: "gaussian", intensity: 10, target: "clip" },
    } satisfies Partial<TimelineClip>;
    const expected = clip("selected", { speed: 2, volume: 0.5, audioFadeIn: 1, isFlippedH: true });
    const original = { ...expected, ...effects };
    const unselected = clip("unselected", effects);
    const audio = track("audio", clip("selected", effects));
    const locked = { ...track("video", clip("selected", effects)), id: "locked", isLocked: true };
    const tracks = [track("video", original, unselected), audio, locked];
    const selection = new Map(tracks.map(({ id }) => [id, new Set(["selected"])]));

    const result = resetSelectionAttributes(tracks, selection, ["effects"]);

    expect(result.updatedCount).toBe(1);
    expect(result.skippedLockedCount).toBe(1);
    expect(result.tracks[0].clips[0]).toStrictEqual(expected);
    expect(result.tracks[0].clips[1]).toBe(unselected);
    expect(result.tracks[1]).toBe(audio);
    expect(result.tracks[2]).toBe(locked);
    expect(original).toStrictEqual({ ...expected, ...effects });
  });

  it("preserves track and clip identity when selected effects are already at defaults", () => {
    const selected = clip("selected", { blendMode: "normal", isStabilized: false, speed: 2 });
    const tracks = [track("video", selected)];
    const selection = new Map([["video", new Set([selected.id])]]);

    const result = resetSelectionAttributes(tracks, selection, ["effects"]);

    expect(result).toEqual({ tracks, updatedCount: 0, skippedLockedCount: 0 });
    expect(result.tracks).toBe(tracks);
    expect(result.tracks[0].clips[0]).toBe(selected);
  });

  it.each([["transition", "transition"], ["mask", "masks"]] as const)(
    "resets only %s on selected editable video clips",
    (category, field) => {
      const selected = source();
      const expected = { ...selected };
      delete expected[field];
      const unselected = { ...source(), id: "unselected" };
      const audio = track("audio", source());
      const locked = { ...track("video", source()), id: "locked", isLocked: true };
      const tracks = [track("video", selected, unselected), audio, locked];
      const selection = new Map(tracks.map(({ id }) => [id, new Set([selected.id])]));

      const result = resetSelectionAttributes(tracks, selection, [category]);

      expect(result.updatedCount).toBe(1);
      expect(result.skippedLockedCount).toBe(1);
      expect(result.tracks[0].clips[0]).toStrictEqual(expected);
      expect(result.tracks[0].clips[1]).toBe(unselected);
      expect(result.tracks[1]).toBe(audio);
      expect(result.tracks[2]).toBe(locked);
      expect(selected).toStrictEqual(source());
    },
  );

  it.each([
    ["transition", { transition: { type: "none", duration: 0.5 } }],
    ["mask", { masks: [] }],
  ] as const satisfies readonly [string, Partial<TimelineClip>][])(
    "preserves identity when selected %s is already at its default",
    (category, defaults) => {
      const selected = { ...source(), ...defaults };
      const tracks = [track("video", selected)];
      const selection = new Map([["video", new Set([selected.id])]]);

      const result = resetSelectionAttributes(tracks, selection, [category]);

      expect(result).toEqual({ tracks, updatedCount: 0, skippedLockedCount: 0 });
      expect(result.tracks).toBe(tracks);
      expect(result.tracks[0].clips[0]).toBe(selected);
    },
  );
});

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

    const reset = applyTrackSelection(batch.tracks, new Map([["video", new Set(["a", "b"])]]),
      (rows, ids) => resetAttributesOnTracks(rows, ids, ["speed", "audio"]));
    expect(reset.count).toBe(2);
    const restored = editorReducer(applied, { type: "UPDATE_TRACKS", updater: reset.tracks });
    expect(restored.past).toHaveLength(2);
    expect(restored.currentProject?.tracks).toEqual(tracks);
    expect(editorReducer(restored, { type: "UNDO" }).currentProject?.tracks).toEqual(batch.tracks);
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

describe("reset clip attributes", () => {
  const all = ["speed", "audio", "transition", "transform", "effects", "mask", "color"] as const;

  it("ignores explicit defaults, empty arrays and project color", () => {
    const plain = clip("plain", {
      speed: 1, volume: 1, blendMode: "normal", audioFadeIn: 0, audioFadeOut: 0,
      isReversed: false, isFlippedH: false, isFlippedV: false, isStabilized: false, autoDuck: false,
      keyframes: [], masks: [], volumeKeyframes: [], transition: { type: "none", duration: 0.5 },
      crop: { top: 0, left: 0, bottom: 0, right: 0 }, audioEq: { lowDb: 0, midDb: 0, highDb: 0 },
    });
    for (const key of all) {
      expect(hasResettableAttribute(plain, key)).toBe(false);
      expect(hasResettableAttribute(source(), key)).toBe(key !== "color");
    }
    expect(hasResettableAttribute(clip("first", { freezeFrameAt: 0 }), "speed")).toBe(true);
    expect(hasResettableAttribute(clip("mute", { volume: 0 }), "audio")).toBe(true);
    expect(resetClipAttributes(plain, all)).toBe(plain);
    const original = source();
    expect(resetClipAttributes(original, ["color"])).toBe(original);
    expect(resetClipAttributes(original, [])).toBe(original);
  });

  it.each(["audio", "bgm"] as const)("combines only editable supported selections on video and %s", type => {
    const tracks = [
      track("video", clip("v", { isFlippedV: true }), source()),
      track(type, clip("a", { volume: 0, isStabilized: true, masks: source().masks })),
      { ...track("video", clip("l", { speed: 2 })), id: "locked", isLocked: true },
    ];
    const selection = new Map([["video", new Set(["v"])], [type, new Set(["a"])], ["locked", new Set(["l"])]]);
    expect(availableResetCategories(tracks, selection)).toEqual(["audio", "transform"]);
    const ids = new Set(["v", "a", "l"]);
    expect(resetAttributesOnTracks(tracks, ids, ["mask", "effects", "speed"]).tracks).toBe(tracks);
    const result = resetAttributesOnTracks(tracks, ids, all);
    expect(result.updatedCount).toBe(2);
    expect(result.tracks[0].clips[0]).toEqual(clip("v"));
    expect(result.tracks[0].clips[1]).toBe(tracks[0].clips[1]);
    expect(result.tracks[1].clips[0]).toEqual({ ...tracks[1].clips[0], volume: 1 });
    expect(result.tracks[2]).toBe(tracks[2]);
    const again = resetAttributesOnTracks(result.tracks, ids, all);
    expect(again.updatedCount).toBe(0);
    expect(again.tracks).toBe(result.tracks);
  });

  it.each(all.slice(0, 6))("clears only %s and preserves clip metadata", category => {
    const original = { ...source(), note: "keep", isDisabled: true };
    const next = resetClipAttributes(original, [category]);
    expect(next).toMatchObject({ id: original.id, note: "keep", isDisabled: true, timelineOffset: 0 });
    for (const key of all) {
      expect(hasResettableAttribute(next, key)).toBe(key !== category && key !== "color");
    }
    expect(resetClipAttributes(next, [category])).toBe(next);
    expect(original).toEqual({ ...source(), note: "keep", isDisabled: true });
  });

  it("restores required fields and removes all selected optional fields", () => {
    const original = { ...source(), isFlippedH: true, isStabilized: true, autoDuck: true, autoDuckAmount: 85 };
    expect(resetClipAttributes(original, all)).toEqual(clip(original.id, {
      trimStart: 0, trimEnd: 30, duration: 30, timelineOffset: 0,
    }));
  });

  it("fits surviving fades, volume, transform and mask keys without mutating undo data", () => {
    const original = { ...source(), speed: 0.25, trimEnd: 4 };
    const next = resetClipAttributes(original, ["speed"]);
    expect(next.speed).toBe(1);
    expect(next.audioFadeIn).toBeCloseTo(8 / 3);
    expect(next.audioFadeOut).toBeCloseTo(4 / 3);
    expect(next.volumeKeyframes![0].time).toBe(4);
    expect(next.keyframes!.map(k => k.time)).toEqual([2, 4]);
    expect(next.masks![0].keyframes![0].time).toBe(4);
    expect(original).toEqual({ ...source(), speed: 0.25, trimEnd: 4 });
  });

  it("resets a compound to normal speed at the child speed limit", () => {
    const compound = { label: "group", clips: [clip("child", { speed: 16 })] };
    const original = clip("group", { compound, speed: 0.5, speedCurve: { name: "custom", points: [] } });
    const next = resetClipAttributes(original, ["speed"]);
    expect(next).toEqual(clip("group", { compound }));
    expect(next.compound).toBe(compound);
  });
});
