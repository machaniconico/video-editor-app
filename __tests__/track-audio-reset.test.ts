import { describe, expect, it } from "vitest";
import type { TimelineTrack } from "../lib/editor-context";
import { clearAllTrackSolo, getTrackAudioResetStatus, unmuteAllTracks } from "../lib/track-audio-reset";

function track(id: string, isMuted: boolean, isSolo: boolean, isLocked = false): TimelineTrack {
  return { id, type: "audio", label: id, clips: [], isMuted, isSolo, isLocked, volume: 1, color: "#6366F1" };
}

describe("track audio reset", () => {
  it("counts each flag independently, including locked tracks with both flags", () => {
    expect(getTrackAudioResetStatus([
      track("both", true, true), track("mute", true, false), track("idle", false, false),
      track("locked", true, true, true), track("solo", false, true, true),
    ])).toEqual({
      mutedCount: 3, soloCount: 3, unlockableMutedCount: 2, unlockableSoloCount: 1,
      lockedMutedCount: 1, lockedSoloCount: 2,
    });
  });

  it.each([
    ["isMuted", unmuteAllTracks],
    ["isSolo", clearAllTrackSolo],
  ] as const)("resets only editable %s flags and preserves references on repeat", (flag, reset) => {
    const mute = flag === "isMuted";
    const tracks = [
      track("both", true, true), track("target", mute, !mute), track("other", !mute, mute),
      track("locked", true, true, true), track("locked-other", !mute, mute, true),
    ];
    const result = reset(tracks);
    expect(result).toMatchObject({ changedCount: 2, skippedLockedCount: 1 });
    expect(result.tracks[0]).toEqual(track("both", !mute, mute));
    expect(result.tracks[1]).toEqual(track("target", false, false));
    expect(tracks[0][flag]).toBe(true);
    for (const index of [2, 3, 4]) expect(result.tracks[index]).toBe(tracks[index]);
    const repeat = reset(result.tracks);
    expect(repeat).toMatchObject({ changedCount: 0, skippedLockedCount: 1 });
    expect(repeat.tracks).toBe(result.tracks);
    const idle = [track("idle", false, false)];
    expect(reset(idle).tracks).toBe(idle);
    expect(reset([])).toEqual({ tracks: [], changedCount: 0, skippedLockedCount: 0 });
  });
});
