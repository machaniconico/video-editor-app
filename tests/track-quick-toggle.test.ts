import { describe, expect, it } from "vitest";
import type { TimelineTrack } from "../lib/editor-context";
import { getTrackMixQuickState, resolveActiveTrackId, resolveTargetTrackIds, soloExclusiveTrack, toggleHideOtherTracks, toggleLockOtherTracks, toggleMuteOtherTracks, toggleTracksFlag, type TrackToggleFlag } from "../lib/track-quick-toggle";

function track(id: string, type: TimelineTrack["type"] = "video", flags: Partial<Pick<TimelineTrack, TrackToggleFlag>> = {}): TimelineTrack {
  return { id, type, label: id, clips: [], isMuted: false, isSolo: false, volume: 1, color: "#6366F1", ...flags };
}

describe("resolveActiveTrackId", () => {
  const tracks = [track("v1"), track("v2")];

  it("highlights the selected clip's track after undoing a clip move", () => {
    expect(resolveActiveTrackId(tracks, "v1", "v2")).toBe("v1");
  });

  it.each([null, "deleted"])("uses track-only focus with clip track %s", selectedClipTrackId => {
    expect(resolveActiveTrackId(tracks, selectedClipTrackId, "v2")).toBe("v2");
  });

  it("returns null for stale track-only focus", () => {
    expect(resolveActiveTrackId(tracks, null, "deleted")).toBeNull();
  });
});

describe("resolveTargetTrackIds", () => {
  const tracks = [track("focused"), track("clip"), track("audio", "audio"), track("bgm", "bgm")];

  it("prefers the existing multi-selection tracks over clip and track focus", () => {
    const selection = new Map([
      ["audio", new Set(["audio-clip"])],
      ["deleted", new Set(["deleted-clip"])],
      ["bgm", new Set(["bgm-clip"])],
    ]);
    expect(resolveTargetTrackIds(tracks, selection, "clip", "focused")).toEqual(new Set(["audio", "bgm"]));
  });

  it("falls back to the selected clip's track when the multi-selection is stale", () => {
    const selection = new Map([["deleted", new Set(["deleted-clip"])]]);
    expect(resolveTargetTrackIds(tracks, selection, "clip", "focused")).toEqual(new Set(["clip"]));
  });

  it.each([undefined, "deleted"])("uses track-only focus with clip track %s", selectedClipTrackId => {
    expect(resolveTargetTrackIds(tracks, new Map(), selectedClipTrackId, "focused")).toEqual(new Set(["focused"]));
  });

  it("returns null for a deleted focused track", () => {
    expect(resolveTargetTrackIds(tracks, null, null, "deleted")).toBeNull();
  });

  it.each(["isMuted", "isSolo", "isLocked", "isHidden"] as const)("toggles %s on the focused track without a clip", flag => {
    const targetIds = resolveTargetTrackIds(tracks, null, null, "focused");
    expect(targetIds).not.toBeNull();
    const result = toggleTracksFlag(tracks, targetIds ?? new Set(), flag);
    expect(result.changedCount).toBe(1);
    expect(result.tracks[0][flag]).toBe(true);
    expect(result.tracks.slice(1)).toEqual(tracks.slice(1));
  });
});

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

describe("toggleHideOtherTracks", () => {
  it("hides mixed other video tracks and shows them again, skipping locked tracks and audio", () => {
    const target = track("target", "video", { isLocked: true });
    const visible = track("visible");
    const hidden = track("hidden", "video", { isHidden: true });
    const locked = track("locked", "video", { isLocked: true, isHidden: false });
    const audio = track("audio", "audio", { isLocked: true });
    const bgm = track("bgm", "bgm");
    const tracks = Object.freeze([target, visible, hidden, locked, audio, bgm]);

    const on = toggleHideOtherTracks(tracks, target.id);
    expect(on).toMatchObject({
      changedCount: 1, skippedLockedCount: 1, missing: false, unsupportedTarget: false,
      noOtherVideoTracks: false, hiddenOthers: true,
    });
    expect(on.tracks[1]).toEqual({ ...visible, isHidden: true });
    expect(on.tracks[2]).toBe(hidden);

    const off = toggleHideOtherTracks(on.tracks, target.id);
    expect(off).toMatchObject({ changedCount: 2, skippedLockedCount: 1, hiddenOthers: false });
    expect(off.tracks.slice(1, 3).map(item => item.isHidden)).toEqual([false, false]);
    for (const result of [on, off]) {
      for (const index of [0, 3, 4, 5]) expect(result.tracks[index]).toBe(tracks[index]);
    }
  });

  it("keeps the original tracks when all other video tracks are locked", () => {
    const tracks = [track("target"), track("locked", "video", { isLocked: true })];
    const result = toggleHideOtherTracks(tracks, "target");
    expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 1, noOtherVideoTracks: false, hiddenOthers: false });
    expect(result.tracks).toBe(tracks);
  });

  it.each(["audio", "bgm"] as const)("rejects a %s target without changing any tracks", type => {
    const tracks = [track("target", type), track("video")];
    const result = toggleHideOtherTracks(tracks, "target");
    expect(result).toMatchObject({
      changedCount: 0, skippedLockedCount: 0, missing: false, unsupportedTarget: true,
      noOtherVideoTracks: false, hiddenOthers: false,
    });
    expect(result.tracks).toBe(tracks);
  });

  it("reports no other video tracks when only audio and BGM accompany the target", () => {
    const tracks = [track("target"), track("audio", "audio"), track("bgm", "bgm")];
    const result = toggleHideOtherTracks(tracks, "target");
    expect(result).toMatchObject({
      changedCount: 0, skippedLockedCount: 0, missing: false, unsupportedTarget: false,
      noOtherVideoTracks: true, hiddenOthers: false,
    });
    expect(result.tracks).toBe(tracks);
  });

  it("preserves the original tracks for a missing target", () => {
    const tracks = [track("video")];
    const result = toggleHideOtherTracks(tracks, "missing");
    expect(result).toMatchObject({
      changedCount: 0, skippedLockedCount: 0, missing: true, unsupportedTarget: false,
      noOtherVideoTracks: false, hiddenOthers: false,
    });
    expect(result.tracks).toBe(tracks);
  });
});

describe("toggleLockOtherTracks", () => {
  it.each([false, true])("locks all other track types, then unlocks them with the selected lock set to %s", isLocked => {
    const target = Object.freeze(track("target", "audio", { isLocked }));
    const video = Object.freeze(track("video", "video", { isHidden: true }));
    const audio = Object.freeze(track("audio", "audio", { isLocked: true, isMuted: true }));
    const bgm = Object.freeze(track("bgm", "bgm", { isLocked: false, isSolo: true }));
    const tracks = Object.freeze([video, target, audio, bgm]);

    const on = toggleLockOtherTracks(tracks, target.id);
    expect(on).toMatchObject({ changedCount: 2, missing: false, noOtherTracks: false, lockedOthers: true });
    expect(on.tracks).toEqual([{ ...video, isLocked: true }, target, audio, { ...bgm, isLocked: true }]);
    expect(on.tracks[1]).toBe(target);
    expect(on.tracks[2]).toBe(audio);

    const off = toggleLockOtherTracks(on.tracks, target.id);
    expect(off).toMatchObject({ changedCount: 3, missing: false, noOtherTracks: false, lockedOthers: false });
    expect(off.tracks).toEqual([{ ...video, isLocked: false }, target, { ...audio, isLocked: false }, bgm]);
    expect(off.tracks[1]).toBe(target);
    for (const result of [on, off]) {
      result.tracks.forEach((item, index) => expect(item.clips).toBe(tracks[index].clips));
    }
  });

  it("preserves the input array when only the selected track exists", () => {
    const tracks = [track("target")];
    const result = toggleLockOtherTracks(tracks, "target");
    expect(result).toMatchObject({ changedCount: 0, missing: false, noOtherTracks: true, lockedOthers: false });
    expect(result.tracks).toBe(tracks);
  });

  it("preserves the input array when the selected track is missing", () => {
    const tracks = [track("video"), track("audio", "audio", { isLocked: true })];
    const result = toggleLockOtherTracks(tracks, "missing");
    expect(result).toMatchObject({ changedCount: 0, missing: true, noOtherTracks: false, lockedOthers: false });
    expect(result.tracks).toBe(tracks);
  });
});

describe("track mixer quick actions", () => {
  const target = Object.freeze(track("target", "video", { isMuted: true }));
  const solo = Object.freeze(track("solo", "audio", { isSolo: true }));
  const lockedSolo = Object.freeze(track("locked", "bgm", { isSolo: true, isLocked: true }));
  const locked = Object.freeze(track("otherLocked", "audio", { isLocked: true }));

  it("isolates the target, counting only locked solos on enable and none on release", () => {
    const idle = track("idle");
    const tracks = Object.freeze([target, solo, lockedSolo, locked, idle]);
    const on = soloExclusiveTrack(tracks, target.id);
    expect(on).toMatchObject({ changedCount: 2, skippedLockedCount: 1, targetLocked: false, missing: false, soloActive: true });
    expect(on.tracks[0]).toEqual({ ...target, isSolo: true });
    expect(on.tracks[1]).toEqual({ ...solo, isSolo: false });
    for (const index of [2, 3, 4]) expect(on.tracks[index]).toBe(tracks[index]);
    expect(getTrackMixQuickState(on.tracks, target.id)).toEqual({
      isExclusiveSolo: true, allOtherUnlockedMuted: false, hasEligibleOtherTracks: true, isTargetLocked: false,
    });

    const off = soloExclusiveTrack(on.tracks, target.id);
    expect(off).toMatchObject({ changedCount: 1, skippedLockedCount: 0, soloActive: false });
    expect(off.tracks[0]).toEqual(target);
    expect(off.tracks[1]).toBe(on.tracks[1]);
    expect(off.tracks[2]).toBe(lockedSolo);
  });

  it("retains an already soloed target when another unlocked solo exists", () => {
    const tracks = [solo, track("second", "video", { isSolo: true })];
    expect(getTrackMixQuickState(tracks, solo.id).isExclusiveSolo).toBe(false);
    const result = soloExclusiveTrack(tracks, solo.id);
    expect(result).toMatchObject({ changedCount: 1, soloActive: true });
    expect(result.tracks[0]).toBe(solo);
    expect(result.tracks[1].isSolo).toBe(false);
  });

  it("blocks exclusive solo on a locked target but still allows muting others", () => {
    const tracks = [lockedSolo, solo];
    const result = soloExclusiveTrack(tracks, lockedSolo.id);
    expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 1, targetLocked: true, missing: false, soloActive: true });
    expect(result.tracks).toBe(tracks);
    expect(getTrackMixQuickState(tracks, lockedSolo.id)).toMatchObject({ isTargetLocked: true, hasEligibleOtherTracks: true });
    const muted = toggleMuteOtherTracks(tracks, lockedSolo.id);
    expect(muted.tracks[0]).toBe(lockedSolo);
    expect(muted.tracks[1].isMuted).toBe(true);
  });

  it("keeps a missing target distinct from a single track", () => {
    const tracks = [target];
    for (const apply of [soloExclusiveTrack, toggleMuteOtherTracks]) {
      const result = apply(tracks, "missing");
      expect(result).toMatchObject({ missing: true, changedCount: 0, skippedLockedCount: 0 });
      expect(result.tracks).toBe(tracks);
    }
    expect(toggleMuteOtherTracks(tracks, "missing")).toMatchObject({ noOtherTracks: false, mutedOthers: false });
    const result = toggleMuteOtherTracks(tracks, target.id);
    expect(result).toMatchObject({ missing: false, noOtherTracks: true, changedCount: 0, skippedLockedCount: 0, mutedOthers: false });
    expect(result.tracks).toBe(tracks);
    expect(soloExclusiveTrack(tracks, target.id).soloActive).toBe(true);
  });

  it("does not offer an unmute action when all others are locked", () => {
    const tracks = [target, lockedSolo, locked];
    const result = toggleMuteOtherTracks(tracks, target.id);
    expect(result).toMatchObject({ changedCount: 0, skippedLockedCount: 2, missing: false, noOtherTracks: false, mutedOthers: false });
    expect(result.tracks).toBe(tracks);
    expect(getTrackMixQuickState(tracks, target.id)).toEqual({
      isExclusiveSolo: false, allOtherUnlockedMuted: false, hasEligibleOtherTracks: false, isTargetLocked: false,
    });
  });

  it("mutes mixed unlocked others, then unmutes them without changing the target", () => {
    const muted = Object.freeze(track("muted", "bgm", { isMuted: true }));
    const tracks = Object.freeze([target, solo, muted, locked]);
    const on = toggleMuteOtherTracks(tracks, target.id);
    expect(on).toMatchObject({ changedCount: 1, skippedLockedCount: 1, mutedOthers: true });
    expect(on.tracks[1]).toEqual({ ...solo, isMuted: true });
    expect(on.tracks[2]).toBe(muted);
    expect(getTrackMixQuickState(on.tracks, target.id).allOtherUnlockedMuted).toBe(true);
    const off = toggleMuteOtherTracks(on.tracks, target.id);
    expect(off).toMatchObject({ changedCount: 2, skippedLockedCount: 1, mutedOthers: false });
    expect(off.tracks.map(item => item.isMuted)).toEqual([true, false, false, false]);
    for (const result of [on, off]) {
      expect(result.tracks[0]).toBe(target);
      expect(result.tracks[3]).toBe(locked);
    }
  });
});
