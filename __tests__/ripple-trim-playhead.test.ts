import { describe, expect, it } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { rippleTrimToPlayhead } from "../lib/ripple-trim-playhead";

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
