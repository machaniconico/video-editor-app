import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { countRemovableEmptyTracks, duplicateTrack, removeEmptyTracks } from "../lib/track-manage";
import { MAX_TRACK_LABEL_LENGTH } from "../lib/track-meta";

function clip(id: string): TimelineClip {
  return { id, name: id, sourceUri: "source.mp4", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 0, speed: 1, volume: 1 };
}

function track(id: string, type: TimelineTrack["type"], patch?: Partial<TimelineTrack>): TimelineTrack {
  return { id, type, label: id, clips: [], isMuted: false, isSolo: false, volume: 1, color: "#6366F1", ...patch };
}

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
