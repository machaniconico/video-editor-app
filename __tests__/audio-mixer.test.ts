import { describe, expect, it } from "vitest";

import {
  isTrackAudible,
  resetAllTrackMixers,
  resetAllTrackPans,
  resetAllTrackVolumes,
  resetTrackMixer,
  stepTrackPan,
  stepTrackVolume,
  TRACK_PAN_FINE_STEP,
  TRACK_PAN_STEP,
  TRACK_VOLUME_FINE_STEP,
  updateTrackMixer,
  volumeToDbLabel,
} from "../lib/audio-mixer";
import type { TimelineTrack } from "../lib/editor-context";

const track = (id: string, patch: Partial<TimelineTrack> = {}): TimelineTrack => ({
  id, type: "audio", label: id, clips: [], isMuted: false, isSolo: false, volume: 1, color: "#fff", ...patch,
});

describe("volumeToDbLabel", () => {
  it("handles silence and unity", () => {
    expect(volumeToDbLabel(0)).toBe("-∞ dB");
    expect(volumeToDbLabel(-1)).toBe("-∞ dB");
    expect(volumeToDbLabel(Number.NaN)).toBe("-∞ dB");
    expect(volumeToDbLabel(undefined)).toBe("-∞ dB");
    expect(volumeToDbLabel(1)).toBe("0.0 dB");
  });

  it("signs boosts and cuts", () => {
    expect(volumeToDbLabel(1.5)).toBe("+3.5 dB");
    expect(volumeToDbLabel(2)).toBe("+6.0 dB");
    expect(volumeToDbLabel(0.5)).toBe("-6.0 dB");
    expect(volumeToDbLabel(0.1)).toBe("-20.0 dB");
  });
});

describe("updateTrackMixer", () => {
  it("patches only the target track and keeps the others by reference", () => {
    const a = track("a");
    const b = track("b");
    const next = updateTrackMixer([a, b], "b", { volume: 0.7, isMuted: true, isSolo: true });
    expect(next[0]).toBe(a);
    expect(next[1]).toMatchObject({ id: "b", volume: 0.7, isMuted: true, isSolo: true });
    expect(b.volume).toBe(1);
  });

  it("returns the same array when nothing changes or the track is unknown", () => {
    const tracks = [track("a", { volume: 0.8 })];
    expect(updateTrackMixer(tracks, "a", { volume: 0.8, isMuted: false })).toBe(tracks);
    expect(updateTrackMixer(tracks, "a", {})).toBe(tracks);
    expect(updateTrackMixer(tracks, "zzz", { volume: 0.1 })).toBe(tracks);
  });

  it("clamps volume to 0..1 (the export range) and snaps float drift", () => {
    const [clamped] = updateTrackMixer([track("a")], "a", { volume: 9 });
    expect(clamped.volume).toBe(1);
    const [floor] = updateTrackMixer([track("a")], "a", { volume: -3 });
    expect(floor.volume).toBe(0);
    let drift = [track("a", { volume: 0 })];
    for (let i = 0; i < 3; i += 1) drift = updateTrackMixer(drift, "a", { volume: drift[0].volume + 0.1 });
    expect(drift[0].volume).toBe(0.3);
  });
});

describe("stepTrackPan", () => {
  it.each([
    ["left", -0.02],
    ["right", 0.02],
  ] as const)("fine steps %s by 2 percentage points from center", (action, pan) => {
    const result = stepTrackPan([track("a")], "a", action, TRACK_PAN_FINE_STEP);
    expect(result).toMatchObject({ changed: true, pan, tracks: [{ pan }] });
  });

  it.each([
    ["left", -0.99, -1],
    ["right", 0.99, 1],
  ] as const)("clamps fine steps %s and reuses the array at the limit", (action, input, pan) => {
    const result = stepTrackPan([track("a", { pan: input })], "a", action, TRACK_PAN_FINE_STEP);
    expect(result).toMatchObject({ changed: true, pan, tracks: [{ pan }] });

    const atLimit = stepTrackPan(result.tracks, "a", action, TRACK_PAN_FINE_STEP);
    expect(atLimit).toMatchObject({ changed: false, pan, reason: "unchanged" });
    expect(atLimit.tracks).toBe(result.tracks);
  });

  it.each([0, -0.05, NaN, Infinity])("uses the default step when the step size is %s", stepSize => {
    const tracks = [track("a")];
    expect(stepTrackPan(tracks, "a", "left", stepSize)).toMatchObject({ changed: true, pan: -TRACK_PAN_STEP });
    expect(stepTrackPan(tracks, "a", "right", stepSize)).toMatchObject({ changed: true, pan: TRACK_PAN_STEP });
  });

  it("resets to center regardless of the fine step", () => {
    const result = stepTrackPan([track("a", { pan: 0.65 })], "a", "reset", TRACK_PAN_FINE_STEP);
    expect(result).toMatchObject({ changed: true, pan: 0 });
    expect(result.tracks[0]).not.toHaveProperty("pan");
  });
});

describe("stepTrackVolume", () => {
  it.each([
    ["up", 0.6],
    ["down", 0.4],
  ] as const)("steps %s by 10 percentage points without mutating the input", (direction, volume) => {
    const target = Object.freeze(track("a", { volume: 0.5, pan: 0.3, isMuted: true, isSolo: true }));
    const other = track("b", { volume: 0.8 });
    const tracks = [target, other];
    Object.freeze(tracks);

    const result = stepTrackVolume(tracks, "a", direction);

    expect(result).toEqual({ tracks: [{ ...target, volume }, other], changed: true, volume, trackLabel: "a" });
    expect(result.tracks).not.toBe(tracks);
    expect(result.tracks[1]).toBe(other);
  });

  it.each([
    ["up", 0.96, 1],
    ["down", 0.04, 0],
  ] as const)("clamps %s to the limit and leaves further presses unchanged", (direction, input, limit) => {
    const result = stepTrackVolume([track("a", { volume: input })], "a", direction);
    expect(result).toMatchObject({ changed: true, volume: limit, tracks: [{ volume: limit }] });

    const atLimit = stepTrackVolume(result.tracks, "a", direction);
    expect(atLimit).toEqual({ tracks: result.tracks, changed: false, volume: limit, trackLabel: "a", reason: "unchanged" });
    expect(atLimit.tracks).toBe(result.tracks);
  });

  it("snaps both directions through repeated steps", () => {
    let tracks = [track("a", { volume: 0.03 })];
    for (const volume of [0.13, 0.23, 0.33, 0.43]) {
      const result = stepTrackVolume(tracks, "a", "up");
      expect(result.volume).toBe(volume);
      expect(result.tracks[0].volume).toBe(volume);
      tracks = result.tracks;
    }
    for (const volume of [0.33, 0.23, 0.13, 0.03]) {
      const result = stepTrackVolume(tracks, "a", "down");
      expect(result.volume).toBe(volume);
      expect(result.tracks[0].volume).toBe(volume);
      tracks = result.tracks;
    }
  });

  it.each([NaN, Infinity, -Infinity])("starts at unity when the stored volume is %s", input => {
    const tracks = [track("a", { volume: input })];
    expect(stepTrackVolume(tracks, "a", "up")).toMatchObject({ changed: true, volume: 1, tracks: [{ volume: 1 }] });
    expect(stepTrackVolume(tracks, "a", "down")).toMatchObject({ changed: true, volume: 0.9, tracks: [{ volume: 0.9 }] });
  });

  it.each(["missing", null, undefined])("returns not-found for track ID %s", id => {
    const tracks = [track("a")];
    const result = stepTrackVolume(tracks, id, "up");
    expect(result).toEqual({ tracks, changed: false, volume: 1, reason: "not-found" });
    expect(result.tracks).toBe(tracks);
  });

  it("rejects non-mixer tracks", () => {
    const tracks = [track("a", { type: "adjustment" as TimelineTrack["type"], volume: 0.5 })];
    const result = stepTrackVolume(tracks, "a", "up");
    expect(result).toEqual({ tracks, changed: false, volume: 1, trackLabel: "a", reason: "unsupported" });
    expect(result.tracks).toBe(tracks);
  });

  it.each([
    ["up", 0.52],
    ["down", 0.48],
  ] as const)("fine steps %s by 2 percentage points", (direction, volume) => {
    const target = track("a", { volume: 0.5 });
    const other = track("b");
    const tracks = [target, other];

    const result = stepTrackVolume(tracks, "a", direction, TRACK_VOLUME_FINE_STEP);

    expect(result).toEqual({ tracks: [{ ...target, volume }, other], changed: true, volume, trackLabel: "a" });
    expect(result.tracks).not.toBe(tracks);
    expect(result.tracks[1]).toBe(other);
    expect(target.volume).toBe(0.5);
  });

  it.each([
    ["up", 0.99, 1],
    ["down", 0.01, 0],
  ] as const)("clamps fine steps %s and reuses the array at the limit", (direction, input, limit) => {
    const result = stepTrackVolume([track("a", { volume: input })], "a", direction, TRACK_VOLUME_FINE_STEP);
    expect(result).toMatchObject({ changed: true, volume: limit, tracks: [{ volume: limit }] });

    const atLimit = stepTrackVolume(result.tracks, "a", direction, TRACK_VOLUME_FINE_STEP);
    expect(atLimit).toMatchObject({ changed: false, volume: limit, reason: "unchanged" });
    expect(atLimit.tracks).toBe(result.tracks);
  });

  it.each([0, -0.02, NaN, Infinity, -Infinity])("uses the default step when the step size is %s", stepSize => {
    const tracks = [track("a", { volume: 0.5 })];
    expect(stepTrackVolume(tracks, "a", "up", stepSize)).toMatchObject({ changed: true, volume: 0.6 });
    expect(stepTrackVolume(tracks, "a", "down", stepSize)).toMatchObject({ changed: true, volume: 0.4 });
  });
});

describe("resetTrackMixer", () => {
  it("restores all mixer controls for just the target and removes its pan property", () => {
    const target = Object.freeze(track("a", { volume: 0.4, pan: -0.7, isMuted: true, isSolo: true, isLocked: true }));
    const other = track("b", { volume: 0.6, pan: 0.3, isSolo: true });
    const tracks = [target, other];
    Object.freeze(tracks);

    const result = resetTrackMixer(tracks, "a");

    expect(result).toEqual({ tracks: [track("a", { isLocked: true }), other], changed: true, trackLabel: "a" });
    expect(result.tracks[0]).not.toHaveProperty("pan");
    expect(result.tracks[1]).toBe(other);
  });

  it("reuses the input when the mixer is already neutral", () => {
    const tracks = [track("a")];
    const result = resetTrackMixer(tracks, "a");
    expect(result).toEqual({ tracks, changed: false, trackLabel: "a", reason: "unchanged" });
    expect(result.tracks).toBe(tracks);
  });

  it.each(["missing", null, undefined])("returns not-found for track ID %s", id => {
    const tracks = [track("a")];
    const result = resetTrackMixer(tracks, id);
    expect(result).toEqual({ tracks, changed: false, reason: "not-found" });
    expect(result.tracks).toBe(tracks);
  });

  it("rejects non-mixer tracks", () => {
    const tracks = [track("a", { type: "adjustment" as TimelineTrack["type"], volume: 0.5, isMuted: true })];
    const result = resetTrackMixer(tracks, "a");
    expect(result).toEqual({ tracks, changed: false, trackLabel: "a", reason: "unsupported" });
    expect(result.tracks).toBe(tracks);
  });
});

describe("resetAllTrackMixers", () => {
  it("returns the same array when every track is already neutral", () => {
    const tracks = [track("a"), track("b", { type: "bgm" })];
    expect(resetAllTrackMixers(tracks)).toBe(tracks);
  });

  it("restores volume, pan, mute and solo and keeps untouched tracks by reference", () => {
    const neutral = track("n");
    const tracks = [
      neutral,
      track("m", { volume: 0.4, isMuted: true, isSolo: true, type: "bgm" }),
      track("v", { type: "video", volume: 0.5 }),
    ];
    const next = resetAllTrackMixers(tracks);
    expect(next).not.toBe(tracks);
    expect(next[0]).toBe(neutral);
    expect(next[1]).toMatchObject({ id: "m", volume: 1, isMuted: false, isSolo: false });
    expect(next[2].volume).toBe(1);
    expect(tracks[1].volume).toBe(0.4);
  });
});

describe("resetAllTrackPans", () => {
  it("removes off-center pan from mixer tracks and preserves all other fields", () => {
    const mixerTracks = [
      track("video", { type: "video", pan: -0.5, volume: 0.4, isHidden: true }),
      track("audio", { pan: 0.25, volume: 0, isMuted: true }),
      track("bgm", { type: "bgm", pan: 0.75, volume: 0.8, isSolo: true }),
    ];
    const adjustment = track("adjustment", { type: "adjustment" as TimelineTrack["type"], pan: -0.25 });
    const centered = track("centered", { pan: 0 });
    const tracks = [...mixerTracks, adjustment, centered];

    const next = resetAllTrackPans(tracks);

    expect(next).not.toBe(tracks);
    expect(next.slice(0, 3)).toStrictEqual(mixerTracks.map(({ pan, ...rest }) => rest));
    expect(mixerTracks.map(({ pan }) => pan)).toEqual([-0.5, 0.25, 0.75]);
    expect(next[3]).toBe(adjustment);
    expect(next[4]).toBe(centered);
  });

  it("returns the same array when all mixer tracks have neutral pan", () => {
    const tracks = [
      track("audio", { volume: 0.3, isMuted: true }),
      track("bgm", { type: "bgm", pan: 0, isSolo: true }),
    ];
    expect(resetAllTrackPans(tracks)).toBe(tracks);
  });
});

describe("resetAllTrackVolumes", () => {
  it("resets only mixer track volumes and preserves all other fields", () => {
    const mixerTracks = [
      track("video", { type: "video", volume: 0, pan: -0.5, isHidden: true }),
      track("audio", { volume: 0.5, pan: 0.25, isMuted: true }),
      track("bgm", { type: "bgm", volume: 1.5, pan: 0.75, isSolo: true }),
      track("invalid", { volume: Number.NaN }),
      track("out-of-range", { volume: -1 }),
    ];
    const adjustment = track("adjustment", { type: "adjustment" as TimelineTrack["type"], volume: 0.5 });
    const neutral = track("neutral", { pan: 0.5, isMuted: true, isSolo: true });
    const tracks = [...mixerTracks, adjustment, neutral];

    const next = resetAllTrackVolumes(tracks);

    expect(next).not.toBe(tracks);
    expect(next.slice(0, mixerTracks.length)).toStrictEqual(mixerTracks.map(item => ({ ...item, volume: 1 })));
    expect(mixerTracks.map(item => item.volume)).toEqual([0, 0.5, 1.5, Number.NaN, -1]);
    expect(next[mixerTracks.length]).toBe(adjustment);
    expect(next[mixerTracks.length + 1]).toBe(neutral);
  });

  it("returns the same array when all mixer tracks already have unity volume", () => {
    const tracks = [
      track("audio", { pan: -0.5, isMuted: true }),
      track("bgm", { type: "bgm", isSolo: true }),
      track("adjustment", { type: "adjustment" as TimelineTrack["type"], volume: 0.5 }),
    ];
    expect(resetAllTrackVolumes(tracks)).toBe(tracks);
  });
});

describe("isTrackAudible (mirrors render-plan build.ts)", () => {
  it("is audible by default and silent when muted or hidden", () => {
    const a = track("a");
    expect(isTrackAudible(a, [a])).toBe(true);
    const muted = track("m", { isMuted: true });
    expect(isTrackAudible(muted, [muted])).toBe(false);
    const hidden = track("h", { isHidden: true });
    expect(isTrackAudible(hidden, [hidden])).toBe(false);
  });

  it("solo silences every non-solo track", () => {
    const a = track("a", { isSolo: true });
    const b = track("b");
    expect(isTrackAudible(a, [a, b])).toBe(true);
    expect(isTrackAudible(b, [a, b])).toBe(false);
  });

  it("a muted solo track is silent and does not silence the others", () => {
    const a = track("a", { isMuted: true, isSolo: true });
    const b = track("b", { isMuted: false, isSolo: false });
    expect(isTrackAudible(a, [a, b])).toBe(false);
    expect(isTrackAudible(b, [a, b])).toBe(true);
  });

  it("a hidden solo track is ignored for solo as well", () => {
    const a = track("a", { isHidden: true, isSolo: true });
    const b = track("b");
    expect(isTrackAudible(a, [a, b])).toBe(false);
    expect(isTrackAudible(b, [a, b])).toBe(true);
  });
});
