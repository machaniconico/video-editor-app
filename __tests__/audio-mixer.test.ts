import { describe, expect, it } from "vitest";

import {
  isTrackAudible,
  resetAllTrackMixers,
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
