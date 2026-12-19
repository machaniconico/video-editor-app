import { describe, expect, it } from "vitest";
import { createDefaultTracks, getNextTrackColor } from "../lib/editor-context";
import {
  defaultTrackColor, defaultTrackLabel, isValidTrackColor, MAX_TRACK_LABEL_LENGTH,
  sanitizeTrackLabel, TRACK_COLOR_PALETTE, updateTrackMeta,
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
