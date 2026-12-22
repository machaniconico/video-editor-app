import { describe, expect, it } from "vitest";
import type { TimelineTrack } from "../lib/editor-context";
import { MAX_CLIP_NOTE_LENGTH, resolveClipDisplayColor, sanitizeClipLabelColor, sanitizeClipNote, updateClipMeta } from "../lib/clip-meta";
import { batchSetTrackSelectionLabelColor } from "../lib/multi-select";
import { TRACK_COLOR_PALETTE } from "../lib/track-meta";

function row(id: string): TimelineTrack {
  return { id, type: "video", label: id, color: "#ffffff", volume: 1, isMuted: false, isSolo: false,
    clips: [{ id: "a", name: "A", sourceUri: "v.mp4", duration: 5, trimStart: 0, trimEnd: 5,
      timelineOffset: 0, speed: 1, volume: 1 }] };
}

describe("clip metadata", () => {
  it("limits notes by code point and trims after truncating", () => {
    expect(MAX_CLIP_NOTE_LENGTH).toBe(80);
    expect(sanitizeClipNote("あ".repeat(79) + "🎬後")).toBe("あ".repeat(79) + "🎬");
    expect(sanitizeClipNote("🎬".repeat(79) + " 次")).toBe("🎬".repeat(79));
  });

  it("collapses control runs and rejects blank or non-string notes", () => {
    expect(sanitizeClipNote("  要\n\r\t\u0000\u0085確認\u2028\u2029次  ")).toBe("要 確認 次");
    for (const raw of ["", " \n\t", null, {}, 42]) expect(sanitizeClipNote(raw)).toBeUndefined();
  });

  it("accepts only full RGB hex and falls back to the track", () => {
    expect(sanitizeClipLabelColor("#Ab123F")).toBe("#Ab123F");
    expect(resolveClipDisplayColor({ labelColor: "#Ab123F" }, "#123456")).toBe("#Ab123F");
    for (const raw of [null, 1, "#fff", "red", "#ff00gg", "#ff000080"]) expect(sanitizeClipLabelColor(raw)).toBeUndefined();
    for (const labelColor of [undefined, "red"]) expect(resolveClipDisplayColor({ labelColor }, "#123456")).toBe("#123456");
  });

  it("updates only the target, preserves omitted fields and removes cleared keys", () => {
    const tracks = [row("v")];
    const next = updateClipMeta(tracks, "a", { labelColor: "#123456", note: " 重要\nカット " });
    expect(next[0].clips[0]).toMatchObject({ labelColor: "#123456", note: "重要 カット" });
    expect(tracks).toStrictEqual([row("v")]);
    expect(updateClipMeta(next, "a", { note: " 重要 カット ", labelColor: "#123456" })).toBe(next);
    const reset = updateClipMeta(next, "a", { labelColor: null });
    expect(reset[0].clips[0]).not.toHaveProperty("labelColor");
    expect(reset[0].clips[0].note).toBe("重要 カット");
    for (const note of [null, "", "  "]) expect(updateClipMeta(reset, "a", { note })).toStrictEqual(tracks);
  });

  it("protects locked, missing and ambiguous targets by reference", () => {
    const tracks = [{ ...row("v"), isLocked: true }, row("b")];
    const patch = { note: "NG" };
    expect(updateClipMeta(tracks, "a", patch, "v")).toBe(tracks);
    expect(updateClipMeta(tracks, "a", patch)).toBe(tracks);
    expect(updateClipMeta(tracks, "missing", patch)).toBe(tracks);
    const single = [tracks[1]];
    expect(updateClipMeta(single, "a", patch, "missing")).toBe(single);
    expect(updateClipMeta(single, "a", { labelColor: "invalid" })).toBe(single);
    const next = updateClipMeta(tracks, "a", patch, "b");
    expect(next[0]).toBe(tracks[0]);
    expect(next[1].clips[0].note).toBe("NG");
  });
});

describe("batchSetTrackSelectionLabelColor", () => {
  const { color } = TRACK_COLOR_PALETTE[0];

  it("assigns and clears one clip while preserving its other metadata", () => {
    const track = row("v");
    track.clips[0].note = "重要";
    const tracks = [track];
    const selection = new Map([["v", new Set(["a"])]]);

    const assigned = batchSetTrackSelectionLabelColor(tracks, selection, color);
    expect(assigned).toMatchObject({ changedCount: 1, skippedLockedCount: 0, alreadyMatchingCount: 0 });
    expect(assigned.tracks[0].clips[0]).toMatchObject({ labelColor: color, note: "重要" });
    expect(tracks[0].clips[0]).not.toHaveProperty("labelColor");

    const cleared = batchSetTrackSelectionLabelColor(assigned.tracks, selection, null);
    expect(cleared).toMatchObject({ changedCount: 1, skippedLockedCount: 0, alreadyMatchingCount: 0 });
    expect(cleared.tracks).toStrictEqual(tracks);
    expect(assigned.tracks[0].clips[0].labelColor).toBe(color);
  });

  it("counts changes, matching clips and locked clips across tracks with duplicate clip IDs", () => {
    const first = row("v");
    const matching = { ...first.clips[0], id: "b", labelColor: color.toLowerCase() };
    first.clips.push(matching);
    const tracks = [first, row("second"), { ...row("locked"), isLocked: true }, row("unselected")];
    const selection = new Map([
      ["v", new Set(["a", "b"])], ["second", new Set(["a"])], ["locked", new Set(["a", "stale"])],
    ]);

    const result = batchSetTrackSelectionLabelColor(tracks, selection, color);
    expect(result).toMatchObject({ changedCount: 2, skippedLockedCount: 1, alreadyMatchingCount: 1 });
    expect(result.tracks[0].clips[0].labelColor).toBe(color);
    expect(result.tracks[0].clips[1]).toBe(matching);
    expect(result.tracks[1].clips[0].labelColor).toBe(color);
    expect(result.tracks[2]).toBe(tracks[2]);
    expect(result.tracks[3]).toBe(tracks[3]);
  });

  it.each([null, color])("preserves the original references when the requested value is already %s", labelColor => {
    const track = row("v");
    if (labelColor) track.clips[0].labelColor = labelColor.toLowerCase();
    const tracks = [track];
    const result = batchSetTrackSelectionLabelColor(tracks, new Map([["v", new Set(["a"])]]), labelColor);
    expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 0, alreadyMatchingCount: 1 });
    expect(result.tracks).toBe(tracks);
  });

  it("rejects invalid colors without clearing or counting the existing color as a match", () => {
    const tracks = [row("v")];
    tracks[0].clips[0].labelColor = color;
    const result = batchSetTrackSelectionLabelColor(tracks, new Map([["v", new Set(["a"])]]), "invalid");
    expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 0, alreadyMatchingCount: 0 });
    expect(result.tracks).toBe(tracks);
    expect(tracks[0].clips[0].labelColor).toBe(color);
  });

  it("distinguishes a locked selection from empty or stale selections", () => {
    const tracks = [{ ...row("locked"), isLocked: true }];
    const locked = batchSetTrackSelectionLabelColor(tracks, new Map([["locked", new Set(["a"])]]), color);
    expect(locked).toMatchObject({ changedCount: 0, skippedLockedCount: 1, alreadyMatchingCount: 0 });
    expect(locked.tracks).toBe(tracks);

    for (const selection of [new Map(), new Map([["locked", new Set(["stale"])], ["missing", new Set(["a"])]])]) {
      const result = batchSetTrackSelectionLabelColor(tracks, selection, color);
      expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 0, alreadyMatchingCount: 0 });
      expect(result.tracks).toBe(tracks);
    }
  });
});
