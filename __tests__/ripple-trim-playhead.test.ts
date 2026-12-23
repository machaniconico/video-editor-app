import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { extendEditToPlayhead, rippleTrimToPlayhead, trimToPlayhead } from "../lib/ripple-trim-playhead";
import { clipEndTime } from "../lib/timeline-seek";

function clip(id: string, timelineOffset = 2): TimelineClip {
  return {
    id, name: id, timelineOffset, trimStart: 1, trimEnd: 7, speed: 1,
    sourceUri: "file:///clip.mp4", duration: 20, volume: 1,
  };
}

function track(id: string, clips = [clip("main")], type: TimelineTrack["type"] = "video"): TimelineTrack {
  return { id, clips, type, label: id, volume: 1, isMuted: false, isSolo: false, color: "#fff" };
}

describe("rippleTrimToPlayhead", () => {
  it.each([
    { direction: "start", trimStart: 3, trimEnd: 7, trimmedSec: 2, nextPlayheadSec: 2 },
    { direction: "end", trimStart: 1, trimEnd: 3, trimmedSec: 4, nextPlayheadSec: 4 },
  ] as const)("trims $direction and shifts only followers, preserving gaps and IDs", ({
    direction, trimStart, trimEnd, trimmedSec, nextPlayheadSec,
  }) => {
    const before = { ...clip("before", 0), trimEnd: 3 };
    const video = track("v", [clip("later", 16), before, clip("main"), clip("next", 8)]);
    const audio = track("a", [clip("main")], "audio");
    const result = rippleTrimToPlayhead([audio, video], 4, direction);
    expect(result).toMatchObject({ reason: "trimmed", trackId: "v", clipId: "main", trimmedSec, nextPlayheadSec });
    expect(result.tracks[0]).toBe(audio);
    const clips = result.tracks[1].clips;
    expect(clips[1]).toBe(before);
    expect(clips[2]).toMatchObject({ id: "main", timelineOffset: 2, trimStart, trimEnd });
    expect(clips.map(c => c.timelineOffset)).toEqual([16 - trimmedSec, 0, 2, 8 - trimmedSec]);
    expect(video.clips.map(c => c.timelineOffset)).toEqual([16, 0, 2, 8]);
  });

  it("slices reversed double-speed footage and interpolates local keyframes", () => {
    const source = { ...clip("main"), speed: 2, isReversed: true };
    source.keyframes = [0, 3].map(time => ({
      id: String(time), property: "x", time, value: time * 10, easing: "linear",
    }));
    const tracks = [track("v", [source])];
    const right = rippleTrimToPlayhead(tracks, 3, "start").tracks[0].clips[0];
    expect(right).toMatchObject({ trimStart: 1, trimEnd: 5, timelineOffset: 2, speed: 2, isReversed: true });
    expect(right.keyframes).toMatchObject([{ time: 0, value: 10 }, { time: 2, value: 30 }]);
    const left = rippleTrimToPlayhead(tracks, 3, "end").tracks[0].clips[0];
    expect(left).toMatchObject({ trimStart: 5, trimEnd: 7 });
    expect(left.keyframes).toMatchObject([{ time: 0, value: 0 }, { time: 1, value: 10 }]);
  });

  const audio = track("a", [clip("main")], "audio");
  const target = { trackId: "v", clipId: "main" };
  it("honors a crossing selection and falls back if it misses the playhead", () => {
    const tracks = [track("v"), audio];
    expect(rippleTrimToPlayhead(tracks, 4, "end", { ...target, trackId: "a" }).trackId).toBe("a");
    expect(rippleTrimToPlayhead([track("v", [clip("main", 9)]), audio], 4, "end", target).trackId).toBe("a");
  });

  it.each([
    { video: { ...track("v"), isLocked: true }, reason: "locked_track" },
    { video: track("v", [{ ...clip("main"), compound: { label: "Group", clips: [clip("child")] } }]), reason: "compound_clip" },
  ])("blocks $reason but allows automatic fallback to editable audio", ({ video, reason }) => {
    for (const tracks of [[video], [video, audio]]) {
      const result = rippleTrimToPlayhead(tracks, 4, "start", tracks.length === 1 ? undefined : target);
      expect(result.tracks).toBe(tracks);
      expect(result).toMatchObject({ reason, trimmedSec: 0 });
    }
    expect(rippleTrimToPlayhead([video, audio], 4, "start").trackId).toBe("a");
  });

  it("rejects overlap even between two later clips", () => {
    const tracks = [track("v", [clip("last", 14), clip("main"), clip("next", 9)])];
    const result = rippleTrimToPlayhead(tracks, 4, "end");
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ reason: "overlap_track", trimmedSec: 0 });
  });

  it.each([NaN, Infinity, -1, 0, 2, 8, 10])("ignores invalid or non-interior time %s", time => {
    const tracks = [track("v")];
    const result = rippleTrimToPlayhead(tracks, time, "start", target);
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ reason: "no_target", trimmedSec: 0 });
  });

  it.each([["start", 7.99], ["end", 2.01]] as const)("rejects a tiny remainder after %s", (direction, time) => {
    const tracks = [track("v")];
    const result = rippleTrimToPlayhead(tracks, time, direction);
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ reason: "too_short", trimmedSec: 0 });
  });
});

describe("trimToPlayhead", () => {
  it.each([
    { direction: "start", timelineOffset: 4, end: 8, trimStart: 3, trimEnd: 7, trimmedSec: 2 },
    { direction: "end", timelineOffset: 2, end: 4, trimStart: 1, trimEnd: 3, trimmedSec: 4 },
  ] as const)("trims the $direction in place and leaves a gap", ({
    direction, timelineOffset, end, trimStart, trimEnd, trimmedSec,
  }) => {
    const before = { ...clip("before", 0), trimEnd: 3 };
    const main = clip("main");
    const next = clip("next", 8);
    const later = clip("later", 16);
    const video = track("v", [later, before, main, next]);
    const audio = track("a", [clip("audio")], "audio");
    const tracks = [audio, video];
    const original = structuredClone(tracks);

    const result = trimToPlayhead(tracks, 4, direction);

    expect(result).toMatchObject({ reason: "trimmed", trimmedSec, nextPlayheadSec: 4, trackId: "v", clipId: "main" });
    expect(result.tracks[0]).toBe(audio);
    const clips = result.tracks[1].clips;
    expect(clips[0]).toBe(later);
    expect(clips[1]).toBe(before);
    expect(clips[2]).toMatchObject({ id: "main", timelineOffset, trimStart, trimEnd });
    expect(clipEndTime(clips[2])).toBe(end);
    expect(clips[3]).toBe(next);
    expect(tracks).toEqual(original);
  });

  it.each([
    ["start", 1, 5, 3, 5],
    ["end", 5, 7, 2, 3],
  ] as const)("keeps the correct source range when trimming the %s of a reversed clip", (
    direction, trimStart, trimEnd, timelineOffset, end,
  ) => {
    const source = { ...clip("main"), speed: 2, isReversed: true };
    const result = trimToPlayhead([track("v", [source])], 3, direction);
    expect(result.reason).toBe("trimmed");
    const updated = result.tracks[0].clips[0];
    expect(updated).toMatchObject({ trimStart, trimEnd, timelineOffset, speed: 2, isReversed: true });
    expect(clipEndTime(updated)).toBe(end);
  });

  const target = { trackId: "v", clipId: "main" };
  const audio = track("a", [clip("main")], "audio");

  it("prefers a crossing selection and falls back to a clip at the playhead", () => {
    expect(trimToPlayhead([track("v"), audio], 4, "end", { ...target, trackId: "a" }).trackId).toBe("a");
    const away = track("v", [clip("main", 9)]);
    expect(trimToPlayhead([away, audio], 4, "end", target).trackId).toBe("a");
  });

  it.each([
    { video: { ...track("v"), isLocked: true }, reason: "locked_track" },
    { video: track("v", [{ ...clip("main"), compound: { label: "Group", clips: [clip("child")] } }]), reason: "compound_clip" },
  ])("reports $reason and skips blocked candidates during automatic selection", ({ video, reason }) => {
    const blocked = [video];
    const mixed = [video, audio];
    expect(trimToPlayhead(blocked, 4, "start")).toEqual({ tracks: blocked, reason, trimmedSec: 0 });
    const selected = trimToPlayhead(mixed, 4, "start", target);
    expect(selected.tracks).toBe(mixed);
    expect(selected).toMatchObject({ reason, trimmedSec: 0 });
    expect(trimToPlayhead(mixed, 4, "start")).toMatchObject({ reason: "trimmed", trackId: "a" });
  });

  it.each([NaN, Infinity, -1, 0, 2, 8, 10])("ignores invalid or non-interior time %s", time => {
    const tracks = [track("v")];
    const result = trimToPlayhead(tracks, time, "start", target);
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ reason: "no_target", trimmedSec: 0 });
  });

  it.each([["start", 7.99], ["end", 2.01]] as const)("rejects a tiny remainder after %s", (direction, time) => {
    const tracks = [track("v")];
    const result = trimToPlayhead(tracks, time, direction);
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ reason: "too_short", trimmedSec: 0 });
  });

  it("trims a selected clip on an overlapping audio track", () => {
    const other = clip("other", 3);
    const tracks = [track("a", [other, clip("main")], "audio")];
    const result = trimToPlayhead(tracks, 4, "end", { ...target, trackId: "a" });
    expect(result).toMatchObject({ reason: "trimmed", clipId: "main" });
    expect(result.tracks[0].clips[0]).toBe(other);
    expect(clipEndTime(result.tracks[0].clips[1])).toBe(4);
  });
});

describe("extendEditToPlayhead", () => {
  const target = { trackId: "v", clipId: "main" };

  it.each([
    { direction: "start", playhead: 1.5, speed: 1, reversed: false, offset: 1.5, start: 0.5, end: 7, edge: 8, delta: 0.5 },
    { direction: "end", playhead: 9.5, speed: 1, reversed: false, offset: 2, start: 1, end: 8.5, edge: 9.5, delta: 1.5 },
    { direction: "start", playhead: 1.75, speed: 2, reversed: false, offset: 1.75, start: 0.5, end: 7, edge: 5, delta: 0.25 },
    { direction: "end", playhead: 6, speed: 2, reversed: false, offset: 2, start: 1, end: 9, edge: 6, delta: 1 },
    { direction: "start", playhead: 0, speed: 2, reversed: true, offset: 0, start: 1, end: 11, edge: 5, delta: 2 },
    { direction: "end", playhead: 5.25, speed: 2, reversed: true, offset: 2, start: 0.5, end: 7, edge: 5.25, delta: 0.25 },
  ] as const)("extends $direction at speed $speed, reversed=$reversed", ({
    direction, playhead, speed, reversed, offset, start, end, edge, delta,
  }) => {
    const source = { ...clip("main"), speed, isReversed: reversed };
    const result = extendEditToPlayhead([track("v", [source])], playhead, direction, target);
    expect(result).toMatchObject({ reason: "extended", extendedSec: delta, clamped: false, ...target });
    const updated = result.tracks[0].clips[0];
    expect(updated).toMatchObject({ timelineOffset: offset, trimStart: start, trimEnd: end, speed, isReversed: reversed });
    expect(clipEndTime(updated)).toBe(edge);
  });

  it.each([
    { direction: "start", playhead: 0, reversed: false, duration: 20, start: 0, end: 7 },
    { direction: "end", playhead: 11, reversed: false, duration: 8, start: 1, end: 8 },
    { direction: "start", playhead: 0, reversed: true, duration: 8, start: 1, end: 8 },
    { direction: "end", playhead: 11, reversed: true, duration: 20, start: 0, end: 7 },
  ] as const)("clamps $direction to the available handle, reversed=$reversed", ({
    direction, playhead, reversed, duration, start, end,
  }) => {
    const source = { ...clip("main"), duration, isReversed: reversed };
    const result = extendEditToPlayhead([track("v", [source])], playhead, direction, target);
    expect(result).toMatchObject({ reason: "extended", extendedSec: 1, clamped: true });
    expect(result.tracks[0].clips[0]).toMatchObject({ trimStart: start, trimEnd: end });
    const exhausted = extendEditToPlayhead(result.tracks, playhead, direction, target);
    expect(exhausted).toMatchObject({ reason: "no_handle", extendedSec: 0, clamped: false });
    expect(exhausted.tracks).toBe(result.tracks);
  });

  it.each([
    { direction: "start", playhead: 0, neighborOffset: 0, neighborTrimEnd: 2.5, boundary: 1.5 },
    { direction: "end", playhead: 11, neighborOffset: 8.5, neighborTrimEnd: 7, boundary: 8.5 },
  ] as const)("extends $direction to a video neighbor and blocks further extension there", ({
    direction, playhead, neighborOffset, neighborTrimEnd, boundary,
  }) => {
    const neighbor = { ...clip("neighbor", neighborOffset), trimEnd: neighborTrimEnd };
    const unrelated = clip("unrelated", 19);
    const tracks = [track("v", [unrelated, clip("main"), neighbor])];
    const result = extendEditToPlayhead(tracks, playhead, direction, target);
    expect(result).toMatchObject({ reason: "extended", extendedSec: 0.5, clamped: true });
    const [first, updated, last] = result.tracks[0].clips;
    expect(first).toBe(unrelated);
    expect(last).toBe(neighbor);
    expect(direction === "start" ? updated.timelineOffset : clipEndTime(updated)).toBe(boundary);
    const blocked = extendEditToPlayhead(result.tracks, playhead, direction, target);
    expect(blocked).toMatchObject({ reason: "blocked_by_neighbor", extendedSec: 0, clamped: false });
    expect(blocked.tracks).toBe(result.tracks);
  });

  it.each([
    ["start", 1.5, 1.5],
    ["end", 9, 7.5],
  ] as const)("blocks a $direction extension when a video neighbor spans the edited edge", (direction, playhead, offset) => {
    const tracks = [track("v", [clip("main"), clip("overlapping", offset)])];
    const result = extendEditToPlayhead(tracks, playhead, direction, target);
    expect(result.reason).toBe("blocked_by_neighbor");
    expect(result.tracks).toBe(tracks);
  });

  it("allows video extension past an unrelated overlap on the other side of the clip", () => {
    const tracks = [track("v", [clip("main"), clip("overlapping", 7.5)])];
    expect(extendEditToPlayhead(tracks, 1.5, "start", target)).toMatchObject({
      reason: "extended", extendedSec: 0.5, clamped: false,
    });
  });

  it.each(["audio", "bgm"] as const)("allows extensions to overlap neighbors on %s tracks", type => {
    const tracks = [track("v", [clip("main"), clip("neighbor", 7.5)], type)];
    const result = extendEditToPlayhead(tracks, 10, "end", target);
    expect(result).toMatchObject({ reason: "extended", extendedSec: 2, clamped: false });
    expect(clipEndTime(result.tracks[0].clips[0])).toBe(10);
    expect(result.tracks[0].clips[1]).toBe(tracks[0].clips[1]);
  });

  it.each(["start", "end"] as const)("preserves keyframe positions on the timeline when extending the %s", direction => {
    const geometry = { x: 10, y: 20, width: 50, height: 60, rotation: 5 };
    const source: TimelineClip = {
      ...clip("main"), speed: 2, isReversed: true,
      keyframes: [{ id: "kf", time: 0, property: "x", value: 10, easing: "linear" }],
      volumeKeyframes: [{ time: 1, volume: 0.5, easing: "ease-out" }],
      masks: [
        { ...geometry, id: "mask", shape: "rectangle", inverted: false, feather: 0,
          keyframes: [{ ...geometry, id: "mk", time: 2, easing: "ease-in" }] },
        { ...geometry, id: "static", shape: "ellipse", inverted: true, feather: 0 },
      ],
    };
    const otherTrack = track("audio", [clip("main")], "audio");
    const tracks = [otherTrack, track("v", [source])];
    const original = structuredClone(tracks);
    const result = extendEditToPlayhead(tracks, direction === "start" ? 1.75 : 5.25, direction, target);
    const updated = result.tracks[1].clips[0];
    const shift = direction === "start" ? 0.25 : 0;
    expect(updated).toMatchObject({
      keyframes: [{ ...source.keyframes![0], time: shift }],
      volumeKeyframes: [{ ...source.volumeKeyframes![0], time: 1 + shift }],
      masks: [{ keyframes: [{ ...source.masks![0].keyframes![0], time: 2 + shift }] }, source.masks![1]],
    });
    expect(result).toMatchObject({ reason: "extended", extendedSec: 0.25, ...target });
    expect(result.tracks[0]).toBe(otherTrack);
    expect(updated).not.toBe(source);
    if (direction === "start") {
      expect(updated.keyframes).not.toBe(source.keyframes);
      expect(updated.volumeKeyframes).not.toBe(source.volumeKeyframes);
      expect(updated.masks?.[0].keyframes).not.toBe(source.masks?.[0].keyframes);
    } else {
      expect(updated.keyframes).toBe(source.keyframes);
      expect(updated.volumeKeyframes).toBe(source.volumeKeyframes);
      expect(updated.masks).toBe(source.masks);
    }
    expect(tracks).toEqual(original);
  });

  it.each([
    { video: { ...track("v"), isLocked: true }, reason: "locked_track" },
    { video: track("v", [{ ...clip("main"), compound: { label: "Group", clips: [clip("child")] } }]), reason: "compound_clip" },
    { video: track("v", [{ ...clip("main"), speedRamp: { preset: "custom", points: [{ position: 0, speed: 2 }] } }]), reason: "unsupported" },
    { video: track("v", [{ ...clip("main"), freezeFrameAt: 0 }]), reason: "unsupported" },
  ])("rejects $reason without falling back to another clip", ({ video, reason }) => {
    const tracks = [video, track("a", [clip("main")], "audio")];
    const result = extendEditToPlayhead(tracks, 1.5, "start", target);
    expect(result).toMatchObject({ reason, extendedSec: 0, clamped: false });
    expect(result.tracks).toBe(tracks);
  });

  it.each([
    ["start", 2], ["start", 2 - 0.0000005], ["start", 4], ["start", 9],
    ["end", 8], ["end", 8 + 0.0000005], ["end", 4], ["end", 1],
  ] as const)("rejects %s when the playhead at %s is on the edge or the wrong side", (direction, time) => {
    const tracks = [track("v")];
    const result = extendEditToPlayhead(tracks, time, direction, target);
    expect(result.reason).toBe("not_outside");
    expect(result.tracks).toBe(tracks);
  });

  it.each([NaN, Infinity, -1])("rejects invalid playhead time %s", time => {
    const tracks = [track("v")];
    const result = extendEditToPlayhead(tracks, time, "start", target);
    expect(result.reason).toBe("no_target");
    expect(result.tracks).toBe(tracks);
  });

  it("requires a resolvable selection", () => {
    const tracks = [track("v"), track("a", [clip("main")], "audio")];
    for (const selection of [undefined, { clipId: "missing" }, { clipId: "main" }]) {
      const result = extendEditToPlayhead(tracks, 1.5, "start", selection);
      expect(result.reason).toBe("no_target");
      expect(result.tracks).toBe(tracks);
    }
  });
});
