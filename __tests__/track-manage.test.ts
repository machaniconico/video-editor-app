import { describe, expect, it } from "vitest";
import { getNextTrackColor, type TimelineClip, type TimelineTrack } from "../lib/editor-context";
import { countRemovableEmptyTracks, createTrack, duplicateTrack, findAdjacentTrack, findEdgeTrack, removeEmptyTracks, removeTrackById } from "../lib/track-manage";
import { defaultTrackLabel, MAX_TRACK_LABEL_LENGTH } from "../lib/track-meta";

function clip(id: string): TimelineClip {
  return { id, name: id, sourceUri: "source.mp4", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 0, speed: 1, volume: 1 };
}

function track(id: string, type: TimelineTrack["type"], patch?: Partial<TimelineTrack>): TimelineTrack {
  return { id, type, label: id, clips: [], isMuted: false, isSolo: false, volume: 1, color: "#6366F1", ...patch };
}

describe("findAdjacentTrack", () => {
  const tracks = [track("v1", "video"), track("v2", "video"), track("a1", "audio")] as const;

  it("steps through adjacent tracks in both directions, including across track types", () => {
    expect(findAdjacentTrack(tracks, "v1", "next")).toBe(tracks[1]);
    expect(findAdjacentTrack(tracks, "v2", "next")).toBe(tracks[2]);
    expect(findAdjacentTrack(tracks, "a1", "prev")).toBe(tracks[1]);
    expect(findAdjacentTrack(tracks, "v2", "prev")).toBe(tracks[0]);
  });

  it("returns null at either boundary", () => {
    expect(findAdjacentTrack(tracks, "v1", "prev")).toBeNull();
    expect(findAdjacentTrack(tracks, "a1", "next")).toBeNull();
  });

  it("follows visual section order when video and audio tracks are interleaved", () => {
    const interleaved = [tracks[0], tracks[2], tracks[1]];

    expect(findAdjacentTrack(interleaved, "v1", "next")?.id).toBe("v2");
    expect(findAdjacentTrack(interleaved, "v2", "next")?.id).toBe("a1");
    expect(findAdjacentTrack(interleaved, "a1", "prev")?.id).toBe("v2");
    expect(findAdjacentTrack(interleaved, null, "prev")?.id).toBe("a1");
  });

  it("preserves the relative order of BGM and audio within their shared section", () => {
    const interleaved = [tracks[0], track("b1", "bgm"), tracks[2], tracks[1]];

    expect(findAdjacentTrack(interleaved, "v2", "next")?.id).toBe("b1");
    expect(findAdjacentTrack(interleaved, "b1", "next")?.id).toBe("a1");
    expect(findAdjacentTrack(interleaved, "a1", "prev")?.id).toBe("b1");
    expect(findAdjacentTrack(interleaved, null, "prev")?.id).toBe("a1");
  });

  it.each([null, undefined, "unknown"])("starts at the appropriate end for %s", currentTrackId => {
    expect(findAdjacentTrack(tracks, currentTrackId, "next")).toBe(tracks[0]);
    expect(findAdjacentTrack(tracks, currentTrackId, "prev")).toBe(tracks[2]);
  });

  it("returns null in either direction on an empty timeline", () => {
    expect(findAdjacentTrack([], null, "next")).toBeNull();
    expect(findAdjacentTrack([], null, "prev")).toBeNull();
  });
});

describe("findEdgeTrack", () => {
  const audio1 = track("a1", "audio");
  const video1 = track("v1", "video");
  const bgm1 = track("b1", "bgm");
  const video2 = track("v2", "video");
  const tracks = [audio1, video1, bgm1, video2] as const;

  it("selects the first video and last audio-section track in visual order", () => {
    expect(findEdgeTrack(tracks, audio1.id, "first")).toBe(video1);
    expect(findEdgeTrack(tracks, video2.id, "last")).toBe(bgm1);
  });

  it("returns null when the timeline is empty or the requested edge is already selected", () => {
    expect(findEdgeTrack([], null, "first")).toBeNull();
    expect(findEdgeTrack([], null, "last")).toBeNull();
    expect(findEdgeTrack(tracks, video1.id, "first")).toBeNull();
    expect(findEdgeTrack(tracks, bgm1.id, "last")).toBeNull();
  });

  it.each([null, undefined, "unknown"])("selects the requested edge for %s", currentTrackId => {
    expect(findEdgeTrack(tracks, currentTrackId, "first")).toBe(video1);
    expect(findEdgeTrack(tracks, currentTrackId, "last")).toBe(bgm1);
  });
});

describe("createTrack", () => {
  it("inserts an empty video track after the last video and preserves the input", () => {
    const first = Object.freeze(track("v1", "video", { clips: [clip("c1")], isLocked: true, isHidden: true }));
    const second = track("v2", "video");
    const audio = track("a1", "audio");
    const bgm = track("bgm1", "bgm");
    const tracks = Object.freeze([first, second, audio, bgm]);

    const result = createTrack(tracks, "video", () => "new-video");
    expect(result.newTrack).toEqual({
      id: "new-video", type: "video", label: defaultTrackLabel("video", 2), color: getNextTrackColor("video", 2),
      clips: [], isMuted: false, isLocked: false, isSolo: false, isHidden: false, volume: 1,
    });
    expect(result.tracks).toEqual([first, second, result.newTrack, audio, bgm]);
    expect(result.tracks[0]).toBe(first);
    expect(result.tracks[2]).toBe(result.newTrack);
    expect(tracks).toEqual([first, second, audio, bgm]);
  });

  it("appends audio after BGM and numbers it by audio tracks alone", () => {
    const tracks = [track("v1", "video"), track("a1", "audio"), track("bgm1", "bgm")];
    const result = createTrack(tracks, "audio");

    expect(result.tracks).toEqual([...tracks, result.newTrack]);
    expect(result.newTrack).toMatchObject({
      type: "audio", label: defaultTrackLabel("audio", 1), color: getNextTrackColor("audio", 1), clips: [],
    });
  });

  it("inserts the first video track at the start of an audio-only timeline", () => {
    const tracks = [track("a1", "audio"), track("bgm1", "bgm")];
    const result = createTrack(tracks, "video");
    expect(result.tracks).toEqual([result.newTrack, ...tracks]);
    expect(result.newTrack.label).toBe(defaultTrackLabel("video", 0));
  });

  it.each(["video", "audio"] as const)("creates the first %s track on an empty timeline", type => {
    const result = createTrack([], type);
    expect(result.tracks).toEqual([result.newTrack]);
    expect(result.newTrack).toMatchObject({ type, label: defaultTrackLabel(type, 0), color: getNextTrackColor(type, 0) });
    expect(result.newTrack.id).toBeTruthy();
  });

  it.each([
    { type: "video", id: "v2", label: "ビデオ 2", nextLabel: "ビデオ 3", color: "#8B5CF6" },
    { type: "audio", id: "a2", label: "音声 2", nextLabel: "音声 3", color: "#FBBF24" },
  ] as const)("advances the $type label past a collision while cycling color by track count", ({
    type, id, label, nextLabel, color,
  }) => {
    const { newTrack } = createTrack([track(id, type, { label })], type);
    expect(newTrack.label).toBe(nextLabel);
    expect(newTrack.color).toBe(color);
  });

  it("resolves ID collisions across track types even when the ID factory always returns the same ID", () => {
    const tracks = [track("taken", "bgm"), track("taken_1", "audio")];
    const result = createTrack(tracks, "video", () => "taken");
    expect(result.newTrack.id).toBe("taken_2");
    expect(createTrack(result.tracks, "video", () => "taken").newTrack.id).toBe("taken_3");
  });
});

describe("duplicateTrack", () => {
  it("inserts after the source, preserving its settings while resetting lock and solo", () => {
    const source = track("v1", "video", {
      label: "ビデオ", clips: [clip("v1-clip")], isLocked: true, isSolo: true,
      isMuted: true, isHidden: true, volume: 0.4, pan: -0.3,
    });
    const audio = track("a1", "audio");
    const laterVideo = track("v2", "video");
    const tracks = [audio, source, laterVideo];
    const result = duplicateTrack(tracks, source.id, (prefix, index) => `${prefix}-${index}`);
    expect(result).toMatchObject({ duplicated: true, newTrackId: "track-0", newTrackLabel: "ビデオ コピー" });
    const copy = result.tracks[2];
    expect(copy).toEqual({
      ...source, id: "track-0", label: "ビデオ コピー", isLocked: false, isSolo: false,
      clips: [{ ...source.clips[0], id: "clip-0" }],
    });
    expect(result.tracks[0]).toBe(audio);
    expect(result.tracks[1]).toBe(source);
    expect(result.tracks[3]).toBe(laterVideo);
    expect(tracks).toHaveLength(3);
  });

  it("resolves collisions against existing and generated IDs, including compound children", () => {
    const source = track("taken", "video", { clips: [
      { ...clip("one"), compound: { label: "複合", clips: [clip("taken_3")] } },
      clip("two"),
    ] });
    const audio = track("taken_1", "audio", { clips: [clip("taken_2")] });
    const result = duplicateTrack([source, audio], source.id, () => "taken");
    const copy = result.tracks[1];
    const ids = [copy.id, copy.clips[0].id, copy.clips[0].compound!.clips[0].id, copy.clips[1].id];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every(id => !["taken", "taken_1", "taken_2", "taken_3", "one", "two"].includes(id))).toBe(true);
    const again = duplicateTrack(result.tracks, source.id);
    expect(again.tracks[1].id).not.toBe(copy.id);
    expect(again.tracks[1].clips[0].id).not.toBe(copy.clips[0].id);
  });

  it("deep-clones keyframes, volume automation, masks and compound clips", () => {
    const original: TimelineClip = {
      ...clip("compound"),
      keyframes: [{ id: "key", time: 1, property: "x", value: 10, easing: "cubic-bezier", bezier: [0, 0, 1, 1] }],
      volumeKeyframes: [{ time: 0, volume: 0.7, easing: "linear" }],
      masks: [{ id: "mask", shape: "custom", inverted: false, feather: 0, x: 0, y: 0, width: 100, height: 100, points: [{ x: 5, y: 10 }] }],
      compound: { label: "複合", clips: [{ ...clip("child"), crop: { top: 1, right: 0, bottom: 0, left: 0 } }] },
    };
    const copy = duplicateTrack([track("v1", "video", { clips: [original] })], "v1").tracks[1].clips[0];
    copy.keyframes![0].bezier![0] = 0.5;
    copy.keyframes!.pop();
    copy.volumeKeyframes![0].volume = 0;
    copy.masks![0].points![0].x = 20;
    copy.compound!.label = "別名";
    copy.compound!.clips[0].crop!.top = 50;
    copy.compound!.clips.pop();

    expect(original.keyframes![0].bezier).toEqual([0, 0, 1, 1]);
    expect(original.volumeKeyframes![0].volume).toBe(0.7);
    expect(original.masks![0].points![0].x).toBe(5);
    expect(original.compound!.label).toBe("複合");
    expect(original.compound!.clips[0].crop!.top).toBe(1);
  });

  it("reserves space for the copy suffix without splitting Unicode code points", () => {
    const tracks = [track("v1", "video", { label: "🎬".repeat(30) })];
    const { newTrackLabel } = duplicateTrack(tracks, "v1");
    const suffix = " コピー";
    expect(newTrackLabel).toBe("🎬".repeat(MAX_TRACK_LABEL_LENGTH - suffix.length) + suffix);
  });

  it("returns the input reference for a missing track", () => {
    const tracks = [track("v1", "video")];
    const result = duplicateTrack(tracks, "missing");
    expect(result.duplicated).toBe(false);
    expect(result.tracks).toBe(tracks);
  });
});

describe("removeTrackById", () => {
  it.each(["video", "audio"] as const)("removes a %s track with clips without mutating the input", type => {
    const target = track("target", type, { label: "削除対象", clips: [clip("c1")] });
    const remaining = track("remaining", type);
    const tracks = [target, remaining];
    Object.freeze(tracks);

    const result = removeTrackById(tracks, target.id);
    expect(result).toEqual({
      tracks: [remaining], removed: true, removedLabel: target.label, nextSelectedTrackId: remaining.id,
    });
    expect(result.tracks[0]).toBe(remaining);
    expect(tracks).toEqual([target, remaining]);
    expect(target.clips).toEqual([clip("c1")]);
  });

  it("selects the next track in visual order even when the sections are interleaved", () => {
    const v1 = track("v1", "video");
    const a1 = track("a1", "audio");
    const v2 = track("v2", "video");
    const tracks = [v1, a1, v2];

    expect(removeTrackById(tracks, v1.id)).toMatchObject({ tracks: [a1, v2], nextSelectedTrackId: v2.id });
    expect(removeTrackById(tracks, v2.id)).toMatchObject({ tracks: [v1, a1], nextSelectedTrackId: a1.id });
  });

  it("selects the previous visual track after deleting the last visual track", () => {
    const audio = track("a1", "audio");
    const bgm = track("b1", "bgm");
    const video = track("v1", "video");

    expect(removeTrackById([bgm, audio, video], audio.id)).toMatchObject({
      tracks: [bgm, video], removed: true, nextSelectedTrackId: bgm.id,
    });
  });

  it("keeps a locked track and returns its label and ID", () => {
    const target = track("v1", "video", { label: "ロック中", isLocked: true });
    const tracks = [target, track("v2", "video")];
    const result = removeTrackById(tracks, target.id);

    expect(result.tracks).toBe(tracks);
    expect(result).toEqual({
      tracks, removed: false, reason: "locked", removedLabel: target.label, nextSelectedTrackId: target.id,
    });
  });

  it.each(["video", "audio", "bgm"] as const)("keeps the last %s track in its section", type => {
    const target = track("target", type);
    const tracks = [target, track("other", type === "video" ? "bgm" : "video")];
    const result = removeTrackById(tracks, target.id);

    expect(result.tracks).toBe(tracks);
    expect(result).toEqual({
      tracks, removed: false, reason: "last-in-section", removedLabel: target.label, nextSelectedTrackId: target.id,
    });
  });

  it.each(["missing", "", null, undefined])("returns the original tracks for ID %j", id => {
    const tracks = [track("v1", "video")];
    const result = removeTrackById(tracks, id);

    expect(result.tracks).toBe(tracks);
    expect(result).toEqual({ tracks, removed: false, reason: "not-found", nextSelectedTrackId: null });
  });
});

describe("empty track cleanup", () => {
  it("removes unlocked empty tracks and protects locked tracks and tracks with clips", () => {
    const locked = track("locked", "video", { isLocked: true });
    const audio = track("audio", "audio", { clips: [clip("audio-clip")] });
    const tracks = [track("empty video", "video"), track("empty BGM", "bgm"), locked, audio];
    expect(countRemovableEmptyTracks(tracks)).toBe(2);
    const result = removeEmptyTracks(tracks);
    expect(result).toEqual({ tracks: [locked, audio], removedCount: 2, removedLabels: ["empty video", "empty BGM"] });
    expect(result.tracks[0]).toBe(locked);
    expect(result.tracks[1]).toBe(audio);
    expect(tracks).toHaveLength(4);
  });

  it("keeps the first track of each all-empty section, grouping audio with BGM", () => {
    const firstVideo = track("video 1", "video");
    const firstAudio = track("BGM", "bgm");
    const tracks = [firstAudio, firstVideo, track("audio", "audio"), track("video 2", "video")];
    expect(countRemovableEmptyTracks(tracks)).toBe(2);
    const result = removeEmptyTracks(tracks);
    expect(result).toEqual({ tracks: [firstAudio, firstVideo], removedCount: 2, removedLabels: ["audio", "video 2"] });
    expect(countRemovableEmptyTracks(result.tracks)).toBe(0);
    expect(removeEmptyTracks(result.tracks).tracks).toBe(result.tracks);
  });

  it("returns the input reference when no track is removable, including an absent section", () => {
    for (const tracks of [[], [track("BGM", "bgm")], [track("video", "video"), track("audio", "audio")]]) {
      expect(countRemovableEmptyTracks(tracks)).toBe(0);
      const result = removeEmptyTracks(tracks);
      expect(result.tracks).toBe(tracks);
      expect(result).toEqual({ tracks, removedCount: 0, removedLabels: [] });
    }
  });
});
