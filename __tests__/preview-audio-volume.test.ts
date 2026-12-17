import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { evaluateAudioFadeGain, evaluatePreviewAudioVolume } from "../lib/preview/preview-audio-volume";

function clip(fields: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id: "clip", name: "Clip", sourceUri: "file:///audio.m4a", duration: 6,
    trimStart: 0, trimEnd: 6, timelineOffset: 0, speed: 1, volume: 1,
    ...fields,
  };
}

function track(fields: Partial<TimelineTrack> = {}): TimelineTrack {
  return {
    id: "audio", type: "audio", label: "Audio", color: "#333",
    clips: [clip()], volume: 1, isMuted: false, isSolo: false,
    ...fields,
  };
}

describe("evaluateAudioFadeGain", () => {
  it("uses linear fades at both ends with unity gain between them", () => {
    const times = [0, 1, 2, 3, 5, 5.5, 6];
    expect(times.map((time) => evaluateAudioFadeGain(time, 6, 2, 1)))
      .toEqual([0, 0.5, 1, 1, 1, 0.5, 0]);
  });

  it("shrinks overlapping fades proportionally as in export", () => {
    const times = [0, 1, 2, 2.5, 3];
    expect(times.map((time) => evaluateAudioFadeGain(time, 3, 4, 2)))
      .toEqual([0, 0.5, 1, 0.5, 0]);
  });

  it("supports stored fades longer than the UI limit, up to the clip duration", () => {
    expect(evaluateAudioFadeGain(3, 10, 6)).toBe(0.5);
    expect(evaluateAudioFadeGain(2, 4, 8)).toBe(0.5);
  });

  it("ignores invalid fade lengths and returns zero outside a valid time window", () => {
    expect(evaluateAudioFadeGain(0, 4)).toBe(1);
    expect(evaluateAudioFadeGain(0, 4, -2, Infinity)).toBe(1);
    expect(evaluateAudioFadeGain(4, 4, NaN, 0)).toBe(1);
    for (const time of [NaN, Infinity, -1, 5]) {
      expect(evaluateAudioFadeGain(time, 4, 1, 1)).toBe(0);
    }
    for (const duration of [NaN, Infinity, -1, 0]) {
      expect(evaluateAudioFadeGain(0, duration, 1, 1)).toBe(0);
    }
  });
});

describe("evaluatePreviewAudioVolume", () => {
  it("keeps unity gain when there is no primary audio track", () => {
    expect(evaluatePreviewAudioVolume([], 0)).toEqual({ volume: 1, muted: false });
    expect(evaluatePreviewAudioVolume([track({ type: "bgm", isSolo: true, volume: 0 })], 0))
      .toEqual({ volume: 1, muted: false });
  });

  it("preserves track mute and solo precedence", () => {
    const muted = track({ isMuted: true });
    const otherSolo = track({ type: "video", isSolo: true });
    expect(evaluatePreviewAudioVolume([muted], 1)).toEqual({ volume: 0, muted: true });
    expect(evaluatePreviewAudioVolume([track(), otherSolo], 1)).toEqual({ volume: 0, muted: true });
    expect(evaluatePreviewAudioVolume([{ ...muted, isSolo: true, volume: 0.6 }, otherSolo], 1))
      .toEqual({ volume: 0.6, muted: false });
  });

  it.each([[0.4, 0.4, false], [2, 1, false], [0, 0, true], [-1, 0, true], [NaN, 0, true]])(
    "uses track volume %s when the primary track has no clips",
    (trackVolume, volume, muted) => {
      expect(evaluatePreviewAudioVolume([track({ volume: trackVolume, clips: [] })], 1))
        .toEqual({ volume, muted });
    },
  );

  it("multiplies track and clip volume by the eased 0% → 100% → 50% envelope", () => {
    const tracks = [track({ volume: 0.5, clips: [clip({
      timelineOffset: 3, volume: 0.8,
      volumeKeyframes: [
        { time: 0, volume: 0, easing: "linear" },
        { time: 2, volume: 1, easing: "ease-in" },
        { time: 4, volume: 0.5, easing: "ease-out" },
      ],
    })] })];
    expect(evaluatePreviewAudioVolume(tracks, 3)).toEqual({ volume: 0, muted: false });
    expect(evaluatePreviewAudioVolume(tracks, 4).volume).toBeCloseTo(0.1);
    expect(evaluatePreviewAudioVolume(tracks, 5).volume).toBeCloseTo(0.4);
    expect(evaluatePreviewAudioVolume(tracks, 6).volume).toBeCloseTo(0.25);
    expect(evaluatePreviewAudioVolume(tracks, 7).volume).toBeCloseTo(0.2);
  });

  it("multiplies envelope and fade gains and keeps zero-gain clip edges unmuted", () => {
    const tracks = [track({ clips: [clip({
      audioFadeIn: 2, audioFadeOut: 2,
      volumeKeyframes: [{ time: 0, volume: 0.5, easing: "linear" }],
    })] })];
    const times = [0, 1, 3, 5, 6];
    expect(times.map((time) => evaluatePreviewAudioVolume(tracks, time)))
      .toEqual([0, 0.25, 0.5, 0.25, 0].map((volume) => ({ volume, muted: false })));
  });

  it("selects the clip at the playhead and uses silent gain in gaps", () => {
    const tracks = [track({ clips: [
      clip({ id: "first", trimEnd: 2, volume: 0.25 }),
      clip({ id: "second", timelineOffset: 4, volume: 0.75 }),
    ] }), track()];
    expect(evaluatePreviewAudioVolume(tracks, 1).volume).toBe(0.25);
    expect(evaluatePreviewAudioVolume(tracks, 3)).toEqual({ volume: 0, muted: false });
    expect(evaluatePreviewAudioVolume(tracks, 4).volume).toBe(0.75);
    expect(evaluatePreviewAudioVolume(tracks, 11)).toEqual({ volume: 0, muted: false });
  });

  it("evaluates trimmed speed ramps in clip-local timeline seconds", () => {
    const tracks = [track({ clips: [clip({
      trimStart: 2, trimEnd: 6, timelineOffset: 5, audioFadeOut: 1,
      speedRamp: { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] },
      volumeKeyframes: [
        { time: 0, volume: 0, easing: "linear" },
        { time: 2, volume: 1, easing: "linear" },
      ],
    })] })];
    // A linear 1× → 2× ramp over four source seconds lasts 4 ln(2) timeline seconds.
    expect(evaluatePreviewAudioVolume(tracks, 6).volume).toBeCloseTo(0.5);
    expect(evaluatePreviewAudioVolume(tracks, 7).volume).toBeCloseTo(4 * Math.log(2) - 2);
    expect(evaluatePreviewAudioVolume(tracks, 8)).toEqual({ volume: 0, muted: false });
  });

  it("returns silent gain for invalid time and degenerate clip timing", () => {
    const tracks = [track()];
    for (const time of [NaN, -1, -Number.EPSILON, Infinity]) {
      expect(evaluatePreviewAudioVolume(tracks, time)).toEqual({ volume: 0, muted: false });
    }
    expect(evaluatePreviewAudioVolume([track({ clips: [clip({ trimEnd: NaN })] })], 0))
      .toEqual({ volume: 0, muted: false });
  });

  it("clamps the final output gain after multiplying all factors", () => {
    expect(evaluatePreviewAudioVolume([track({ volume: 2, clips: [clip({ volume: 0.4 })] })], 0).volume)
      .toBe(0.8);
    for (const [clipVolume, expected] of [[4, 1], [-1, 0], [NaN, 0]]) {
      expect(evaluatePreviewAudioVolume([track({ clips: [clip({ volume: clipVolume })] })], 0))
        .toEqual({ volume: expected, muted: false });
    }
  });
});
