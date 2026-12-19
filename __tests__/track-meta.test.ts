import { describe, expect, it } from "vitest";
import { createDefaultTracks, getNextTrackColor } from "../lib/editor-context";
import {
  defaultTrackColor, defaultTrackLabel, getTrackReorderInfo, isValidTrackColor, MAX_TRACK_LABEL_LENGTH,
  moveTrack, sanitizeTrackLabel, TRACK_COLOR_PALETTE, trackSection, updateTrackMeta,
} from "../lib/track-meta";

describe("track metadata", () => {
  it("uses eight distinct named colors including the editor defaults", () => {
    const colors = TRACK_COLOR_PALETTE.map(entry => entry.color);
    expect(new Set(colors).size).toBe(8);
    expect(TRACK_COLOR_PALETTE).toHaveLength(8);
    for (const entry of TRACK_COLOR_PALETTE) {
      expect(entry.label.trim()).toBeTruthy();
      expect(isValidTrackColor(entry.color)).toBe(true);
    }
    for (const type of ["video", "audio", "bgm"] as const) {
      expect(defaultTrackColor(type)).toBe(getNextTrackColor(type, 0));
      expect(colors).toContain(defaultTrackColor(type));
    }
    expect(defaultTrackLabel("video", 0)).toBe("ビデオ 1");
    expect(defaultTrackLabel("audio", 1)).toBe("音声 2");
    expect(defaultTrackLabel("bgm", 2)).toBe("BGM 3");
  });

  it("normalizes control characters and counts Unicode code points", () => {
    expect(MAX_TRACK_LABEL_LENGTH).toBe(24);
    for (const raw of [null, undefined, 1, {}, "", " \n\t "]) {
      expect(sanitizeTrackLabel(raw, "元")).toBe("元");
    }
    expect(sanitizeTrackLabel(" A\r\nB\x00C\u2028D\x7fE ", "元")).toBe("A B C D E");
    for (const char of ["音", "🎬"]) {
      expect(sanitizeTrackLabel(char.repeat(25), "元")).toBe(char.repeat(24));
    }
    expect(sanitizeTrackLabel("あ".repeat(23) + " 末", "元")).toBe("あ".repeat(23));
  });

  it("accepts only six hexadecimal digits with a leading hash", () => {
    expect(isValidTrackColor("#aBc012")).toBe(true);
    for (const value of [null, 0, ["#123456"], "", "#abc", "abcdef", "#12345678", "#12345z", "#123456 "]) {
      expect(isValidTrackColor(value)).toBe(false);
    }
  });

  it("keeps references for missing targets, invalid values and normalized no-ops", () => {
    const tracks = createDefaultTracks("main", 10);
    const { id, label, color } = tracks[0];
    expect(updateTrackMeta(tracks, "missing", { label: "別" })).toBe(tracks);
    for (const patch of [{}, { label: " ", color: "#fff" }, { label: ` ${label}\n`, color }]) {
      expect(updateTrackMeta(tracks, id, patch)).toBe(tracks);
    }
  });

  it("edits locked tracks immutably and applies valid fields independently", () => {
    const tracks = createDefaultTracks("main", 10);
    tracks[0].isLocked = true;
    const original = tracks[0];
    const next = updateTrackMeta(tracks, original.id, { label: " 台詞 ", color: "#ab1234" });
    expect(next[0]).toEqual({ ...original, label: "台詞", color: "#ab1234" });
    expect(next[0].clips).toBe(original.clips);
    expect(next[1]).toBe(tracks[1]);
    expect(original.label).toBe("ビデオ 1");
    expect(updateTrackMeta(next, original.id, { label: "声", color: "bad" })[0]).toMatchObject({ label: "声", color: "#ab1234" });
    expect(updateTrackMeta(next, original.id, { color: "#112233" })[0]).toMatchObject({ label: "台詞", color: "#112233" });
  });
});

describe("track reorder", () => {
  it("groups BGM with audio and reports a single track's section boundaries", () => {
    expect(trackSection("video")).toBe("video");
    expect(trackSection("audio")).toBe("audio");
    expect(trackSection("bgm")).toBe("audio");
    const tracks = createDefaultTracks("main", 10);
    const [video, audio] = tracks;
    for (const track of tracks) {
      expect(getTrackReorderInfo(tracks, track.id)).toEqual({
        index: 0, total: 1, canMoveUp: false, canMoveDown: false,
      });
    }
    expect(moveTrack(tracks, video.id, "down")).toBe(tracks);
    expect(moveTrack(tracks, audio.id, "up")).toBe(tracks);
  });

  it("reports first and last positions within the section and preserves boundary and missing no-ops", () => {
    const [video, audio] = createDefaultTracks("main", 10);
    const bgm = { ...audio, id: "bgm", type: "bgm" as const };
    const tracks = [audio, video, bgm];
    expect(getTrackReorderInfo(tracks, audio.id)).toEqual({
      index: 0, total: 2, canMoveUp: false, canMoveDown: true,
    });
    expect(getTrackReorderInfo(tracks, bgm.id)).toEqual({
      index: 1, total: 2, canMoveUp: true, canMoveDown: false,
    });
    expect(getTrackReorderInfo(tracks, "missing")).toBeNull();
    expect(moveTrack(tracks, audio.id, "up")).toBe(tracks);
    expect(moveTrack(tracks, bgm.id, "down")).toBe(tracks);
    expect(moveTrack(tracks, "missing", "up")).toBe(tracks);
    expect(moveTrack(tracks, "missing", "down")).toBe(tracks);
  });

  it("swaps same-section slots across mixed track types and keeps track and clip references", () => {
    const [video, audio] = createDefaultTracks("main", 10);
    const bgm = { ...audio, id: "bgm", type: "bgm" as const, isLocked: true };
    const secondVideo = { ...video, id: "v2", clips: [] };
    const before = [video, audio, secondVideo, bgm];
    const tracks = [...before];
    const next = moveTrack(tracks, bgm.id, "up");
    expect(next).not.toBe(tracks);
    [video, bgm, secondVideo, audio].forEach((track, index) => {
      expect(next[index]).toBe(track);
      expect(next[index].clips).toBe(track.clips);
    });
    before.forEach((track, index) => expect(tracks[index]).toBe(track));

    const videoMoved = moveTrack(next, video.id, "down");
    [secondVideo, bgm, video, audio].forEach((track, index) => {
      expect(videoMoved[index]).toBe(track);
    });
  });

  it("moves one position at a time using the latest order", () => {
    const [video, audio] = createDefaultTracks("main", 10);
    const bgm = { ...audio, id: "bgm", type: "bgm" as const, clips: [] };
    const secondAudio = { ...audio, id: "a2", clips: [] };
    const tracks = [audio, video, bgm, secondAudio];
    const firstMove = moveTrack(tracks, audio.id, "down");
    expect(firstMove).toEqual([bgm, video, audio, secondAudio]);
    expect(getTrackReorderInfo(firstMove, audio.id)).toEqual({
      index: 1, total: 3, canMoveUp: true, canMoveDown: true,
    });

    const secondMove = moveTrack(firstMove, audio.id, "down");
    expect(secondMove).toEqual([bgm, video, secondAudio, audio]);
    expect(moveTrack(secondMove, audio.id, "down")).toBe(secondMove);
    expect(moveTrack(secondMove, audio.id, "up")).toEqual(firstMove);
  });
});
