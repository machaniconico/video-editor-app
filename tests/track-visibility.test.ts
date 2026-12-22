import { describe, expect, it } from "vitest";
import type { TimelineTrack } from "../lib/editor-context";
import { getTrackVisibilityStatus, showAllTracks } from "../lib/track-visibility";

function track(id: string, type: TimelineTrack["type"], flags: Pick<TimelineTrack, "isHidden" | "isLocked"> = {}): TimelineTrack {
  return { id, type, label: id, clips: [], isMuted: false, isSolo: false, volume: 1, color: "#6366F1", ...flags };
}

describe("track visibility", () => {
  it("preserves the input when every track is already visible", () => {
    const tracks = [track("video", "video"), track("audio", "audio", { isHidden: false, isLocked: true })];
    expect(getTrackVisibilityStatus(tracks)).toEqual({ hiddenCount: 0, unlockableHiddenCount: 0, lockedHiddenCount: 0 });
    const result = showAllTracks(tracks);
    expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 0 });
    expect(result.tracks).toBe(tracks);
  });

  it("shows hidden tracks across video, audio and BGM while preserving visible tracks", () => {
    const tracks = [
      track("video", "video", { isHidden: true }),
      track("audio", "audio", { isHidden: true }),
      track("bgm", "bgm", { isHidden: true }),
      track("visible", "video", { isHidden: false }),
    ];
    expect(getTrackVisibilityStatus(tracks)).toEqual({ hiddenCount: 3, unlockableHiddenCount: 3, lockedHiddenCount: 0 });
    const result = showAllTracks(tracks);
    expect(result).toMatchObject({ changedCount: 3, skippedLockedCount: 0 });
    expect(result.tracks.map(({ isHidden }) => isHidden)).toEqual([false, false, false, false]);
    expect(result.tracks[3]).toBe(tracks[3]);
    expect(tracks.map(({ isHidden }) => isHidden)).toEqual([true, true, true, false]);
  });

  it("skips every locked hidden track and preserves the input when none can be shown", () => {
    const lockedVideo = Object.freeze(track("video", "video", { isHidden: true, isLocked: true }));
    const tracks = [lockedVideo, track("audio", "audio", { isHidden: true, isLocked: true }), track("bgm", "bgm")];
    expect(getTrackVisibilityStatus(tracks)).toEqual({ hiddenCount: 2, unlockableHiddenCount: 0, lockedHiddenCount: 2 });
    const result = showAllTracks(tracks);
    expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 2 });
    expect(result.tracks).toBe(tracks);
    expect(result.tracks[0]).toBe(lockedVideo);
    expect(result.tracks[0]).toMatchObject({ isHidden: true, isLocked: true });
  });

  it("clones only unlocked hidden tracks and preserves references when repeated", () => {
    const hiddenAudio = track("audio", "audio", { isHidden: true });
    const lockedVideo = track("video", "video", { isHidden: true, isLocked: true });
    const visibleBgm = track("bgm", "bgm");
    const tracks = [hiddenAudio, lockedVideo, visibleBgm];
    expect(getTrackVisibilityStatus(tracks)).toEqual({ hiddenCount: 2, unlockableHiddenCount: 1, lockedHiddenCount: 1 });

    const result = showAllTracks(tracks);
    expect(result).toMatchObject({ changedCount: 1, skippedLockedCount: 1 });
    expect(result.tracks).not.toBe(tracks);
    expect(result.tracks[0]).not.toBe(hiddenAudio);
    expect(result.tracks[0]).toEqual({ ...hiddenAudio, isHidden: false });
    expect(result.tracks[0].clips).toBe(hiddenAudio.clips);
    expect(hiddenAudio.isHidden).toBe(true);
    expect(result.tracks[1]).toBe(lockedVideo);
    expect(lockedVideo).toMatchObject({ isHidden: true, isLocked: true });
    expect(result.tracks[2]).toBe(visibleBgm);

    const repeat = showAllTracks(result.tracks);
    expect(repeat).toMatchObject({ changedCount: 0, skippedLockedCount: 1 });
    expect(repeat.tracks).toBe(result.tracks);
  });
});
