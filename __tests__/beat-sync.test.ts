import { describe, expect, it } from "vitest";

import {
  estimateBpmFromBeats,
  extractBeatSnapAnchors,
  splitClipAtBeatMarkers,
} from "../lib/beat-sync";
import type {
  BeatMarker,
  ClipMask,
  Keyframe,
  TimelineClip,
  TimelineTrack,
} from "../lib/editor-context";
import { clipEndTime } from "../lib/timeline-seek";
import { collectSnapAnchors } from "../lib/timeline-snap";
import { computeSpeedRampDuration, mapTimelineToSourceTime } from "../lib/speed-ramp";

const beats = (...times: number[]): BeatMarker[] => times.map((time) => ({ time }));

const makeClip = (over: Partial<TimelineClip> = {}): TimelineClip => ({
  id: "clip",
  name: "clip",
  sourceUri: "file:///source.mp4",
  duration: 20,
  trimStart: 0,
  trimEnd: 10,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...over,
});

const makeTrack = (
  id: string,
  clips: TimelineClip[],
  over: Partial<TimelineTrack> = {},
): TimelineTrack => ({
  id,
  type: "video",
  label: id,
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#000000",
  ...over,
});

describe("extractBeatSnapAnchors", () => {
  it("sorts, deduplicates within 1e-6s and drops invalid entries", () => {
    const anchors = extractBeatSnapAnchors([
      { time: 2 },
      { time: 1 },
      { time: 1.0000005 },
      { time: 1.000002 },
      { time: Number.NaN },
      { time: Number.POSITIVE_INFINITY },
      { time: Number.NEGATIVE_INFINITY },
      { time: -0.5 },
      { time: 0 },
    ]);
    expect(anchors).toEqual([0, 1, 1.000002, 2]);
  });

  it("returns an empty list for missing or empty markers", () => {
    expect(extractBeatSnapAnchors(undefined)).toEqual([]);
    expect(extractBeatSnapAnchors([])).toEqual([]);
    expect(extractBeatSnapAnchors([{ time: Number.NaN }, { time: -1 }])).toEqual([]);
  });
});

describe("estimateBpmFromBeats", () => {
  it("estimates 120 BPM and 128 BPM", () => {
    expect(estimateBpmFromBeats(beats(0, 0.5, 1, 1.5, 2))).toBe(120);
    expect(estimateBpmFromBeats(beats(0, 60 / 128, 120 / 128, 180 / 128))).toBe(128);
  });

  it("uses the median interval for jittery beats", () => {
    expect(estimateBpmFromBeats(beats(0, 0.48, 1.0, 1.45, 2.0))).toBe(120);
    expect(estimateBpmFromBeats(beats(0, 0.2, 0.48, 1.0, 1.5, 2.0))).toBe(120);
  });

  it("returns null with fewer than two beats or no in-range intervals", () => {
    expect(estimateBpmFromBeats(undefined)).toBeNull();
    expect(estimateBpmFromBeats([])).toBeNull();
    expect(estimateBpmFromBeats(beats(1))).toBeNull();
    expect(estimateBpmFromBeats(beats(0, 0.1, 0.2))).toBeNull();
    expect(estimateBpmFromBeats(beats(0, 3, 6))).toBeNull();
  });

  it("folds octaves into 60-200 BPM", () => {
    expect(estimateBpmFromBeats(beats(0, 1.2, 2.4))).toBe(100); // 50 BPM -> 100
    expect(estimateBpmFromBeats(beats(0, 0.25, 0.5))).toBe(120); // 240 BPM -> 120
    expect(estimateBpmFromBeats(beats(0, 2.0, 4.0))).toBe(60); // 30 BPM -> 60
  });

  it("keeps 200 BPM at the upper boundary despite floating-point error", () => {
    expect(estimateBpmFromBeats([{ time: 0.4 }, { time: 0.7 }])).toBe(200);
  });

  it("keeps the 0.2s minimum interval despite floating-point error", () => {
    expect(estimateBpmFromBeats([{ time: 1 }, { time: 1.2 }])).toBe(150);
  });
});

describe("splitClipAtBeatMarkers", () => {
  it("splits a clip at multiple interior beats and ignores outside beats", () => {
    const clip = makeClip();
    const track = makeTrack("v1", [clip]);
    const result = splitClipAtBeatMarkers(
      [track],
      "v1",
      "clip",
      beats(-1, 0, 1, 3, 5, 8, 10, 12, Number.NaN),
    );

    expect(result.splitCount).toBe(4);
    expect(result.createdClipIds).toEqual(["clip_beat_1", "clip_beat_2", "clip_beat_3", "clip_beat_4"]);
    const clips = result.tracks[0].clips;
    expect(clips.map((segment) => segment.id)).toEqual([
      "clip", "clip_beat_1", "clip_beat_2", "clip_beat_3", "clip_beat_4",
    ]);
    expect(clips.map((segment) => segment.timelineOffset)).toEqual([0, 1, 3, 5, 8]);
    expect(clips.map((segment) => segment.trimStart)).toEqual([0, 1, 3, 5, 8]);
    expect(clips.map((segment) => segment.trimEnd)).toEqual([1, 3, 5, 8, 10]);
  });

  it("maps beats on both clocks at 2x and 0.5x speed", () => {
    const fast = makeTrack("v1", [
      makeClip({ trimStart: 0, trimEnd: 10, timelineOffset: 2, speed: 2 }),
    ]);
    const fastResult = splitClipAtBeatMarkers([fast], "v1", "clip", beats(2.5, 4, 5.5));
    expect(fastResult.splitCount).toBe(3);
    const fastClips = fastResult.tracks[0].clips;
    expect(fastClips.map((segment) => segment.timelineOffset)).toEqual([2, 2.5, 4, 5.5]);
    expect(fastClips.map((segment) => segment.trimStart)).toEqual([0, 1, 4, 7]);
    expect(fastClips.map((segment) => segment.trimEnd)).toEqual([1, 4, 7, 10]);

    // At 0.5x, a 0.3s timeline piece is only 0.15s on the source clock (< 0.25 default).
    const slow = makeTrack("v2", [
      makeClip({ trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 0.5 }),
    ]);
    const slowResult = splitClipAtBeatMarkers([slow], "v2", "clip", beats(0.3, 0.5, 2, 7.6));
    expect(slowResult.splitCount).toBe(2);
    expect(slowResult.createdClipIds).toEqual(["clip_beat_1", "clip_beat_2"]);
    const slowClips = slowResult.tracks[0].clips;
    expect(slowClips.map((segment) => segment.timelineOffset)).toEqual([0, 0.5, 2]);
    expect(slowClips.map((segment) => segment.trimStart)).toEqual([0, 0.25, 1]);
    expect(slowClips.map((segment) => segment.trimEnd)).toEqual([0.25, 1, 4]);
  });

  it("filters split points by minClipDuration and clamps it to at least 0.05s", () => {
    const track = makeTrack("v1", [makeClip()]);
    const custom = splitClipAtBeatMarkers([track], "v1", "clip", beats(1, 3, 4.5, 8), {
      minClipDuration: 1.5,
    });
    expect(custom.tracks[0].clips.map((segment) => segment.timelineOffset)).toEqual([0, 3, 4.5, 8]);

    const clamped = splitClipAtBeatMarkers([track], "v1", "clip", beats(0.02, 0.5), {
      minClipDuration: 0.001,
    });
    expect(clamped.splitCount).toBe(1);
    expect(clamped.tracks[0].clips.map((segment) => segment.timelineOffset)).toEqual([0, 0.5]);

    const nonFinite = splitClipAtBeatMarkers([track], "v1", "clip", beats(0.1, 0.5), {
      minClipDuration: Number.NaN,
    });
    expect(nonFinite.tracks[0].clips.map((segment) => segment.timelineOffset)).toEqual([0, 0.5]);
  });

  it("slices keyframes and preserves clip properties on every segment", () => {
    const masks: ClipMask[] = [
      { id: "m1", shape: "ellipse", inverted: false, feather: 4, x: 10, y: 10, width: 80, height: 80 },
    ];
    const keyframes: Keyframe[] = [
      { id: "k0", time: 0, property: "opacity", value: 0, easing: "linear" },
      { id: "k1", time: 10, property: "opacity", value: 100, easing: "linear" },
    ];
    const clip = {
      ...makeClip({
        keyframes,
        masks,
        blendMode: "screen",
        chromaKey: { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 },
        audioEq: { lowDb: 3, midDb: -1, highDb: 2 },
        volume: 0.75,
      }),
      filter: { id: "vivid", name: "Vivid", intensity: 80 },
      colorAdjustments: { brightness: 10, contrast: 5, saturation: 20, exposure: 0, temperature: 0, highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0 },
    } as unknown as TimelineClip;
    const track = makeTrack("v1", [clip]);
    const result = splitClipAtBeatMarkers([track], "v1", "clip", beats(5));
    expect(result.splitCount).toBe(1);
    const [left, right] = result.tracks[0].clips;

    expect(left.keyframes?.length).toBeGreaterThan(0);
    expect(right.keyframes?.length).toBeGreaterThan(0);
    expect(left.keyframes?.every((frame) => frame.time >= 0 && frame.time <= 5)).toBe(true);
    expect(right.keyframes?.every((frame) => frame.time >= 0 && frame.time <= 5)).toBe(true);
    expect(right.keyframes?.[0].time).toBe(0);
    expect(right.keyframes?.[0].value).toBeCloseTo(50, 5);
    expect(left.keyframes?.[left.keyframes.length - 1].time).toBe(5);
    expect(left.keyframes?.[left.keyframes.length - 1].value).toBeCloseTo(50, 5);
    expect(right.keyframes?.every((frame) => frame.id.startsWith("clip_beat_1-keyframe-"))).toBe(true);

    for (const segment of [left, right]) {
      expect(segment.masks).toEqual(masks);
      expect(segment.blendMode).toBe("screen");
      expect(segment.chromaKey).toEqual(clip.chromaKey);
      expect(segment.audioEq).toEqual({ lowDb: 3, midDb: -1, highDb: 2 });
      expect(segment.volume).toBe(0.75);
      expect((segment as unknown as { filter?: unknown }).filter).toEqual({ id: "vivid", name: "Vivid", intensity: 80 });
      expect((segment as unknown as { colorAdjustments?: unknown }).colorAdjustments).toEqual(
        (clip as unknown as { colorAdjustments?: unknown }).colorAdjustments,
      );
    }
  });

  it("supports a custom idFactory and avoids collisions with existing ids", () => {
    const track = makeTrack("v1", [makeClip()]);
    const other = makeTrack("v2", [makeClip({ id: "custom-clip-1" })]);
    const custom = splitClipAtBeatMarkers([track, other], "v1", "clip", beats(2, 4), {
      idFactory: (id, index) => `${id}-part-${index}`,
    });
    expect(custom.tracks[0].clips.map((segment) => segment.id)).toEqual([
      "clip", "clip-part-1", "clip-part-2",
    ]);

    const colliding = splitClipAtBeatMarkers([track, other], "v1", "clip", beats(2, 4), {
      idFactory: (_id, index) => index === 1 ? "custom-clip-1" : "clip-part-2",
    });
    expect(colliding.tracks[0].clips.map((segment) => segment.id)).toEqual([
      "clip", "custom-clip-1-2", "clip-part-2",
    ]);
  });

  it("maps a reversed clip split at a beat to descending source ranges", () => {
    const track = makeTrack("v1", [
      makeClip({ trimStart: 0, trimEnd: 10, speed: 1, isReversed: true }),
    ]);
    const result = splitClipAtBeatMarkers([track], "v1", "clip", beats(2));
    expect(result.splitCount).toBe(1);
    const clips = result.tracks[0].clips;
    expect(clips.map((segment) => segment.timelineOffset)).toEqual([0, 2]);
    expect(clips.map((segment) => segment.trimStart)).toEqual([8, 0]);
    expect(clips.map((segment) => segment.trimEnd)).toEqual([10, 8]);
    expect(clips.every((segment) => segment.isReversed === true)).toBe(true);
  });

  it("maps a reversed clip split at multiple beats to descending source ranges", () => {
    const track = makeTrack("v1", [
      makeClip({ trimStart: 0, trimEnd: 10, speed: 1, isReversed: true }),
    ]);
    const result = splitClipAtBeatMarkers([track], "v1", "clip", beats(2, 5));
    expect(result.splitCount).toBe(2);
    const clips = result.tracks[0].clips;
    expect(clips.map((segment) => segment.timelineOffset)).toEqual([0, 2, 5]);
    expect(clips.map((segment) => segment.trimStart)).toEqual([8, 5, 0]);
    expect(clips.map((segment) => segment.trimEnd)).toEqual([10, 8, 5]);
    expect(clips.every((segment) => segment.isReversed === true)).toBe(true);
  });

  // Reversed playback applies the ramp in playback order, starting at trimEnd (see render-plan/build.ts).
  const reversedSourceAt = (clip: TimelineClip, time: number) =>
    clip.trimEnd - mapTimelineToSourceTime(time - clip.timelineOffset, clip.trimEnd - clip.trimStart, clip.speedRamp);

  it.each([
    { name: "single beat", offset: 0, times: [2] },
    { name: "multiple beats with a timeline offset", offset: 3, times: [1, 2, 3.5, 4.5] },
  ])("keeps a reversed speed ramp continuous: $name", ({ offset, times }) => {
    const ramp = {
      preset: "custom" as const,
      points: [{ position: 0, speed: 1 }, { position: 1, speed: 3 }],
    };
    const clip = makeClip({ trimStart: 0, trimEnd: 10, timelineOffset: offset, isReversed: true, speedRamp: ramp });
    const splitTimes = times.map((time) => offset + time);
    const result = splitClipAtBeatMarkers([makeTrack("v1", [clip])], "v1", "clip", beats(...splitTimes));
    const segments = result.tracks[0].clips;

    expect(result.splitCount).toBe(times.length);
    expect(segments[0].trimEnd).toBe(10);
    expect(segments[segments.length - 1].trimStart).toBe(0);
    expect(clipEndTime(segments[0])).toBeCloseTo(splitTimes[0], 5);
    expect(clipEndTime(segments[segments.length - 1])).toBeCloseTo(clipEndTime(clip), 5);

    segments.forEach((segment, index) => {
      const start = [offset, ...splitTimes][index];
      const end = [...splitTimes, clipEndTime(clip)][index];
      expect(segment.timelineOffset).toBe(start);
      expect(clipEndTime(segment)).toBeCloseTo(end, 5);
      expect(segment.trimEnd - segment.trimStart).toBeGreaterThanOrEqual(0.25);
      expect(end - start).toBeGreaterThanOrEqual(0.25);
      expect(segment.speedRamp).toBeDefined();
      if (index > 0) expect(segment.trimEnd).toBeCloseTo(segments[index - 1].trimStart, 9);
      // The same source frame plays at the same timeline second as before the split.
      for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
        const time = start + (end - start) * fraction;
        expect(reversedSourceAt(segment, time)).toBeCloseTo(reversedSourceAt(clip, time), 5);
      }
    });
  });

  it("keeps audio fades only on the first and last segments", () => {
    const track = makeTrack("v1", [
      makeClip({ trimStart: 0, trimEnd: 10, audioFadeIn: 1, audioFadeOut: 1 }),
    ]);
    const result = splitClipAtBeatMarkers([track], "v1", "clip", beats(5));
    expect(result.splitCount).toBe(1);
    const [left, right] = result.tracks[0].clips;
    expect(left.audioFadeIn).toBe(1);
    expect(left.audioFadeOut).toBe(0);
    expect(right.audioFadeIn).toBe(0);
    expect(right.audioFadeOut).toBe(1);

    const noFades = makeTrack("v2", [makeClip()]);
    const plain = splitClipAtBeatMarkers([noFades], "v2", "clip", beats(5));
    expect(plain.tracks[0].clips.every(
      (segment) => segment.audioFadeIn === undefined && segment.audioFadeOut === undefined,
    )).toBe(true);
  });

  it("splits a clip with a speed ramp and preserves ramp timing on both segments", () => {
    const ramp = {
      preset: "custom" as const,
      points: [{ position: 0, speed: 1 }, { position: 1, speed: 3 }],
    };
    const track = makeTrack("v1", [
      makeClip({ trimStart: 0, trimEnd: 10, speed: 1, speedRamp: ramp }),
    ]);
    const result = splitClipAtBeatMarkers([track], "v1", "clip", beats(2));
    expect(result.splitCount).toBe(1);
    const [left, right] = result.tracks[0].clips;
    expect(left.timelineOffset).toBe(0);
    expect(right.timelineOffset).toBe(2);
    const splitSource = mapTimelineToSourceTime(2, 10, ramp);
    expect(left.trimStart).toBe(0);
    expect(left.trimEnd).toBeCloseTo(splitSource, 9);
    expect(right.trimStart).toBeCloseTo(splitSource, 9);
    expect(right.trimEnd).toBe(10);
    expect(left.speedRamp).toBeDefined();
    expect(right.speedRamp).toBeDefined();
    expect(computeSpeedRampDuration(left.trimEnd - left.trimStart, left.speedRamp)).toBeCloseTo(2, 9);
    const fullDuration = computeSpeedRampDuration(10, ramp);
    expect(computeSpeedRampDuration(right.trimEnd - right.trimStart, right.speedRamp))
      .toBeCloseTo(fullDuration - 2, 9);
  });

  it("does nothing when the clip or track is missing, invalid, or has no usable beats", () => {
    const clip = makeClip();
    const track = makeTrack("v1", [clip]);
    const tracks = [track];

    const missingTrack = splitClipAtBeatMarkers(tracks, "nope", "clip", beats(2));
    expect(missingTrack.splitCount).toBe(0);
    expect(missingTrack.createdClipIds).toEqual([]);
    expect(missingTrack.tracks).not.toBe(tracks);
    expect(missingTrack.tracks[0]).toBe(track);

    const missingClip = splitClipAtBeatMarkers(tracks, "v1", "nope", beats(2));
    expect(missingClip.splitCount).toBe(0);
    expect(missingClip.createdClipIds).toEqual([]);

    const invalidTrack = makeTrack("v2", [makeClip({ trimStart: 5, trimEnd: 5 })]);
    expect(splitClipAtBeatMarkers([invalidTrack], "v2", "clip", beats(1)).splitCount).toBe(0);

    const noInterior = splitClipAtBeatMarkers(tracks, "v1", "clip", beats(0, 10, 15));
    expect(noInterior.splitCount).toBe(0);
    expect(noInterior.createdClipIds).toEqual([]);
    expect(noInterior.tracks[0]).toBe(track);
  });

  it("does not mutate the input tracks, clips or beat markers", () => {
    const clip = Object.freeze(makeClip());
    const otherClip = makeClip({ id: "other", timelineOffset: 12 });
    const track = Object.freeze(makeTrack("v1", [clip, otherClip]));
    const otherTrack = makeTrack("v2", [makeClip({ id: "far" })]);
    const tracks = Object.freeze([track, otherTrack]) as unknown as TimelineTrack[];
    const markers = Object.freeze(beats(4, 2, 6)) as unknown as BeatMarker[];

    const result = splitClipAtBeatMarkers(tracks, "v1", "clip", markers);
    expect(result.splitCount).toBe(3);
    expect(tracks[0]).toBe(track);
    expect(track.clips[0]).toBe(clip);
    expect(track.clips[1]).toBe(otherClip);
    expect(result.tracks[1]).toBe(otherTrack);
    expect(result.tracks[0]).not.toBe(track);
    expect(result.tracks[0].clips[result.tracks[0].clips.length - 1]).toBe(otherClip);
    expect(clip.timelineOffset).toBe(0);
    expect(clip.trimEnd).toBe(10);
    expect(markers.map((marker) => marker.time)).toEqual([4, 2, 6]);
  });
});

describe("collectSnapAnchors with extraAnchors", () => {
  it("appends finite non-negative extra anchors", () => {
    const tracks = [makeTrack("v1", [makeClip({ id: "a" }), makeClip({ id: "b", timelineOffset: 6, trimEnd: 3 })])];
    const anchors = collectSnapAnchors(
      tracks,
      "v1",
      "a",
      2.5,
      [0.5, 2.5, -1, Number.NaN, Number.POSITIVE_INFINITY],
    );
    expect(anchors).toEqual([0, 2.5, 6, 9, 0.5, 2.5]);
  });

  it("keeps default behavior unchanged when omitted or empty", () => {
    const tracks = [makeTrack("v1", [makeClip({ id: "a" }), makeClip({ id: "b", timelineOffset: 6, trimEnd: 3 })])];
    const base = collectSnapAnchors(tracks, "v1", "a", 2.5);
    expect(base).toEqual([0, 2.5, 6, 9]);
    expect(collectSnapAnchors(tracks, "v1", "a", 2.5, [])).toEqual(base);
    expect(collectSnapAnchors(tracks, "v1", "a", 2.5, undefined)).toEqual(base);
  });
});
