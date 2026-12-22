import { describe, expect, it } from "vitest";
import type { TimelineTrack } from "../lib/editor-context";
import { toggleTracksFlag, type TrackToggleFlag } from "../lib/track-quick-toggle";

function track(id: string, type: TimelineTrack["type"] = "video", flags: Partial<Pick<TimelineTrack, TrackToggleFlag>> = {}): TimelineTrack {
  return { id, type, label: id, clips: [], isMuted: false, isSolo: false, volume: 1, color: "#6366F1", ...flags };
}

describe("toggleTracksFlag", () => {
  it.each(["isMuted", "isSolo", "isLocked", "isHidden"] as const)("toggles %s on and off in a mixed selection", flag => {
    const enabled = track("enabled", "video", { [flag]: true });
    const disabled = Object.freeze(track("disabled"));
    const unselected = track("unselected");
    const tracks = Object.freeze([enabled, disabled, unselected]);
    const ids = new Set([enabled.id, disabled.id]);

    const on = toggleTracksFlag(tracks, ids, flag);
    expect(on).toMatchObject({ changedCount: 1, skippedLockedCount: 0, skippedUnsupportedCount: 0, nextValue: true });
    expect(on.tracks.map(item => Boolean(item[flag]))).toEqual([true, true, false]);
    expect(on.tracks[0]).toBe(enabled);
    expect(on.tracks[1]).toEqual({ ...disabled, [flag]: true });
    expect(on.tracks[1].clips).toBe(disabled.clips);
    expect(on.tracks[2]).toBe(unselected);

    const off = toggleTracksFlag(on.tracks, ids, flag);
    expect(off).toMatchObject({ changedCount: 2, skippedLockedCount: 0, skippedUnsupportedCount: 0, nextValue: false });
    expect(off.tracks.slice(0, 2).map(item => item[flag])).toEqual([false, false]);
    expect(off.tracks[2]).toBe(unselected);
  });

  it.each(["isMuted", "isSolo", "isHidden"] as const)("skips locked tracks when toggling %s", flag => {
    const locked = track("locked", "video", { isLocked: true });
    const enabled = track("enabled", "video", { [flag]: true });
    const tracks = [locked, enabled];
    const result = toggleTracksFlag(tracks, new Set([locked.id, enabled.id]), flag);
    expect(result).toMatchObject({ changedCount: 1, skippedLockedCount: 1, skippedUnsupportedCount: 0, nextValue: false });
    expect(result.tracks[0]).toBe(locked);
    expect(result.tracks[1][flag]).toBe(false);
  });

  it("skips audio and BGM for visibility, including locked audio", () => {
    const audio = track("audio", "audio", { isLocked: true });
    const bgm = track("bgm", "bgm");
    const lockedVideo = track("video", "video", { isLocked: true });
    const tracks = [audio, bgm, lockedVideo];
    const result = toggleTracksFlag(tracks, new Set(tracks.map(item => item.id)), "isHidden");
    expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 1, skippedUnsupportedCount: 2, nextValue: false });
    expect(result.tracks).toBe(tracks);
  });

  it.each(["isMuted", "isSolo"] as const)("toggles %s on audio and BGM", flag => {
    const tracks = [track("audio", "audio"), track("bgm", "bgm")];
    const result = toggleTracksFlag(tracks, new Set(["audio", "bgm"]), flag);
    expect(result).toMatchObject({ changedCount: 2, skippedLockedCount: 0, skippedUnsupportedCount: 0, nextValue: true });
    expect(result.tracks.map(item => item[flag])).toEqual([true, true]);
  });

  it("preserves the input when no track IDs match", () => {
    const tracks = [track("video")];
    for (const ids of [new Set<string>(), new Set(["missing"])]) {
      const result = toggleTracksFlag(tracks, ids, "isMuted");
      expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 0, skippedUnsupportedCount: 0, nextValue: false });
      expect(result.tracks).toBe(tracks);
    }
  });
});
