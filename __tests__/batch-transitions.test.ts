import { describe, expect, it } from "vitest";
import {
  applyTransitionToAllCuts, clearAllTransitions, countActiveTransitions, sanitizeTransitionDuration,
} from "../lib/batch-transitions";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";

const fade = { type: "fade", duration: 0.5 } as const;

function clip(id: string, timelineOffset: number, extra: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id, name: id, sourceUri: id, timelineOffset, duration: 1, trimStart: 0, trimEnd: 1,
    speed: 1, volume: 1, ...extra,
  };
}

function video(...clips: TimelineClip[]): TimelineTrack {
  return { id: "v", type: "video", clips, label: "V", isMuted: false, isSolo: false, volume: 1, color: "#fff" };
}

describe("batch transitions", () => {
  it("keeps the earliest enabled clip, resolving ties in array order without reordering", () => {
    const disabled = clip("off", 0, { isDisabled: true });
    const first = clip("first", 1);
    const track = video(clip("last", 3), disabled, first, clip("tie", 1));
    const result = applyTransitionToAllCuts([track], "fade", 0.5);
    expect(result.updatedCount).toBe(2);
    const clips = result.tracks[0].clips;
    expect(clips.map(c => c.id)).toEqual(["last", "off", "first", "tie"]);
    expect(clips.map(c => c.transition)).toEqual([fade, undefined, undefined, fade]);
    expect(clips[1]).toBe(disabled);
    expect(clips[2]).toBe(first);
    expect(countActiveTransitions([track])).toBe(0);
    const again = applyTransitionToAllCuts(result.tracks, "fade", 0.5);
    expect(again.tracks).toBe(result.tracks);
    expect(again.updatedCount).toBe(0);
  });

  it("counts only locked video tracks with eligible cuts and ignores audio and BGM", () => {
    const locked = { ...video(clip("a", 0), clip("b", 1), clip("c", 2)), isLocked: true };
    const single = { ...video(clip("a", 0), clip("off", 1, { isDisabled: true })), isLocked: true };
    const tracks: TimelineTrack[] = [locked, single, ...(["audio", "bgm"] as const).map(type => ({
      ...video(clip("a", 0), clip("b", 1, { transition: fade })), type,
    }))];
    const result = applyTransitionToAllCuts(tracks, "dissolve", 1);
    expect(result.tracks).toBe(tracks);
    expect(result.skippedLockedTracks).toBe(1);
    expect(result.updatedCount).toBe(0);
    expect(countActiveTransitions(tracks)).toBe(0);
    expect(clearAllTransitions(tracks).tracks).toBe(tracks);
  });

  it("updates only changed cuts across unlocked tracks and preserves identical clips", () => {
    const same = clip("b", 1, { transition: fade });
    const track = video(clip("a", 0), same, clip("c", 2, { transition: { ...fade, duration: 1 } }));
    const locked = { ...track, id: "locked", isLocked: true };
    const result = applyTransitionToAllCuts([track, locked, video(clip("x", 0), clip("y", 1))], "fade", NaN);
    expect(result.updatedCount).toBe(2);
    expect(result.skippedLockedTracks).toBe(1);
    expect(result.tracks[0].clips[1]).toBe(same);
    expect(result.tracks[0].clips[2].transition).toEqual(fade);
    expect(result.tracks[1]).toBe(locked);
    expect(result.tracks[2].clips[1].transition).toEqual(fade);
  });

  it("clears stored transitions including first and disabled clips while preserving locks and none", () => {
    const none = clip("none", 2, { transition: { type: "none", duration: 1 } });
    const track = video(clip("a", 0, { transition: fade }), clip("b", 1, { transition: fade, isDisabled: true }), none);
    const locked = { ...track, isLocked: true };
    const tracks = [track, locked];
    expect(countActiveTransitions(tracks)).toBe(4);
    const result = clearAllTransitions(tracks);
    expect(result.updatedCount).toBe(2);
    expect(result.skippedLockedTracks).toBe(1);
    expect(result.tracks[1]).toBe(locked);
    expect(result.tracks[0].clips[2]).toBe(none);
    expect(countActiveTransitions(result.tracks)).toBe(2);
    expect(applyTransitionToAllCuts(tracks, "none", 0)).toEqual(result);
    const again = clearAllTransitions(result.tracks);
    expect(again.tracks).toBe(result.tracks);
    expect(again.updatedCount).toBe(0);
  });

  it.each([[NaN, 0.5], [Infinity, 0.5], [0, 0.5], [-1, 0.5], [0.05, 0.1], [0.2, 0.2], [2, 2], [5, 2]])(
    "sanitizes %s to %s", (input, expected) => {
      expect(sanitizeTransitionDuration(input)).toBe(expected);
    },
  );
});
