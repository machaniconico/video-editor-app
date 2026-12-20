import { describe, expect, it } from "vitest";
import { DEFAULT_CHROMA_KEY } from "../lib/chroma-key";
import type { TextOverlay, TimelineClip, TimelineMarker, TimelineTrack } from "../lib/editor-context";
import { buildTimelineIndex, filterTimelineIndex, summarizeTimelineIndex } from "../lib/timeline-index";

const clip: TimelineClip = {
  id: "c", name: "City Lights", sourceUri: "city.mov", duration: 12,
  trimStart: 2, trimEnd: 10, timelineOffset: 3, speed: 1, volume: 1,
};
const track: TimelineTrack = {
  id: "v", type: "video", label: "Main Video", clips: [clip],
  volume: 1, isMuted: false, isSolo: false, color: "#123456",
};
const text: TextOverlay = {
  id: "t", text: "夜景", startTime: 3, endTime: 5, color: "#fff", position: "bottom",
  fontSize: 20, bold: false, italic: false, x: 50, y: 80, rotation: 0,
};
const marker: TimelineMarker = { id: "m", label: "Intro", time: 3, color: "#abc" };
const input = {
  tracks: [track, { ...track, id: "a", type: "audio" as const, label: "BGM", isMuted: true,
    clips: [{ ...clip, name: "Piano", audioEq: { lowDb: -3, midDb: 0, highDb: 0 } }] }],
  textOverlays: [text, { ...text, text: "こんにちは", isCaption: true }],
  markers: [marker, { ...marker, label: "確認" }, { ...marker, time: 0, label: "開始" }],
};
const entries = buildTimelineIndex(input);
const indexClip = (patch: Partial<TimelineClip>) =>
  buildTimelineIndex({ tracks: [{ ...track, clips: [{ ...clip, ...patch }] }] })[0];

describe("buildTimelineIndex", () => {
  it("orders across tracks, captions and markers, preserving ties and duplicate IDs", () => {
    expect(entries.map(e => e.title)).toEqual(["開始", "Intro", "確認", "夜景", "こんにちは", "City Lights", "Piano"]);
    expect(entries.map(e => e.kind)).toEqual(["marker", "marker", "marker", "text", "text", "clip", "clip"]);
    expect(new Set(entries.map(e => e.key)).size).toBe(entries.length);
    expect(entries[1]).toMatchObject({ color: "#abc", time: 3 });
    expect(entries[4]).toMatchObject({ subtitle: "字幕", time: 3, endTime: 5 });
    expect(entries[6]).toMatchObject({ trackId: "a", clipId: "c", subtitle: "BGM", time: 3, endTime: 11 });
    expect(input.markers.map(m => m.time)).toEqual([3, 3, 0]);
  });

  it("uses trim and ramp timing and lists enabled effects", () => {
    expect(indexClip({ speed: 2 })).toMatchObject({ endTime: 7, badges: ["速度"] });
    const entry = indexClip({
      compound: { label: "Group", clips: [clip] }, isReversed: true,
      speedRamp: { preset: "custom", points: [{ position: 0, speed: 0.5 }, { position: 1, speed: 0.5 }] },
      blur: { mode: "gaussian", intensity: 50, target: "clip" },
      chromaKey: { ...DEFAULT_CHROMA_KEY, enabled: true },
      masks: [{ id: "mask", shape: "ellipse", inverted: false, feather: 1, x: 0, y: 0, width: 50, height: 50 }],
      audioEq: { lowDb: 0, midDb: 1, highDb: 0 },
    });
    expect(entry.endTime).toBeCloseTo(19);
    expect(entry.badges).toEqual(["複合", "逆再生", "速度", "ぼかし", "クロマキー", "マスク", "EQ"]);
  });

  it("ignores neutral settings and recognizes a freeze at zero", () => {
    expect(indexClip({ masks: [], chromaKey: DEFAULT_CHROMA_KEY, transition: { type: "none", duration: 1 },
      audioEq: { lowDb: 0, midDb: 0, highDb: 0 } }).badges).toEqual([]);
    expect(indexClip({ freezeFrameAt: 0 }).badges).toContain("フリーズ");
  });

  it("uses valid clip labels for the entry color and falls back to the track color for invalid labels", () => {
    expect(indexClip({ labelColor: "#10B981" })).toMatchObject({ color: "#10B981", labelColor: "#10B981" });
    const invalid = indexClip({ labelColor: "red" });
    expect(invalid.color).toBe(track.color);
    expect(invalid.labelColor).toBeUndefined();
  });

  it("sanitizes clip notes and finds them by case-insensitive partial match", () => {
    const entry = indexClip({ note: "  Review\r\nFinal Take  " });
    expect(entry.note).toBe("Review Final Take");
    expect(indexClip({ note: "\n \t" }).note).toBeUndefined();
    expect(filterTimelineIndex([entry], { query: "  VIEW fIN  " })).toEqual([entry]);
  });

  it("marks disabled clips and keeps their status searchable", () => {
    const disabled = indexClip({ isDisabled: true });
    const disabledWithEffect = indexClip({ isDisabled: true, isReversed: true });
    expect(disabled.disabled).toBe(true);
    expect(disabled.badges).toContain("無効");
    expect(indexClip({}).disabled).toBeUndefined();
    expect(filterTimelineIndex([disabled], { query: "無効" })).toEqual([disabled]);
    expect(filterTimelineIndex([disabled, disabledWithEffect], { effectsOnly: true })).toEqual([disabledWithEffect]);
  });

  it("drops invalid starts and sanitizes ends and damaged saved rows", () => {
    const bad = [-1, NaN, Infinity, -Infinity];
    const result = buildTimelineIndex({
      tracks: [null, {}, { ...track, clips: [null, ...bad.map(timelineOffset => ({ ...clip, timelineOffset }))] }],
      textOverlays: [null, ...bad.map(startTime => ({ ...text, startTime })), { ...text, endTime: -1 }, { ...text, endTime: NaN }],
      markers: [null, ...bad.map(time => ({ ...marker, time })), { time: 0, color: "invalid" }],
    } as unknown as Parameters<typeof buildTimelineIndex>[0]);
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ title: "メモなし", color: "#FF3B30" });
    expect(result[1].endTime).toBe(3);
    expect(result[2].endTime).toBeUndefined();
  });
});

describe("filterTimelineIndex", () => {
  it.each([["  LiGH  ", "City Lights"], [" vidEO", "City Lights"], ["eQ", "Piano"], ["字幕", "こんにちは"], ["tro", "Intro"]])(
    "matches %s against title, subtitle or badge", (query, title) => {
      expect(filterTimelineIndex(entries, { query }).map(e => e.title)).toEqual([title]);
    });
  it("combines filters without changing the source", () => {
    expect(filterTimelineIndex(entries, { kind: "all", query: "   " })).toEqual(entries);
    expect(filterTimelineIndex(entries, { kind: "marker" })).toEqual(entries.slice(0, 3));
    expect(filterTimelineIndex(entries, { kind: "text" })).toEqual(entries.slice(3, 5));
    expect(filterTimelineIndex(entries, { kind: "clip", effectsOnly: true, query: "bgm" })).toEqual([entries[6]]);
    expect(filterTimelineIndex(entries, { effectsOnly: true })).toEqual([entries[6]]);
    expect(filterTimelineIndex(entries, { kind: "text", effectsOnly: true })).toEqual([]);
    expect(entries).toEqual(buildTimelineIndex(input));
  });

  it("filters by assigned clip colors independently of track and marker colors", () => {
    const green = indexClip({ labelColor: "#10b981", note: "Review" });
    const blue = indexClip({ labelColor: "#2563EB" });
    const source = [green, blue, ...entries];

    expect(filterTimelineIndex(source, { labelColor: "any" })).toEqual([green, blue]);
    expect(filterTimelineIndex(source, { labelColor: "#10B981" })).toEqual([green]);
    expect(filterTimelineIndex(source, { labelColor: "#2563EB" })).toEqual([blue]);
    expect(filterTimelineIndex(source, { labelColor: track.color })).toEqual([]);
    expect(filterTimelineIndex(source, { labelColor: "any", kind: "clip", query: "review" })).toEqual([green]);
    expect(filterTimelineIndex(source, { labelColor: "all" })).toEqual(source);
    expect(filterTimelineIndex(source, { labelColor: "" })).toEqual(source);
    expect(filterTimelineIndex(source, {})).toEqual(source);
  });
});

it("summarizes empty and populated timelines", () => {
  expect(summarizeTimelineIndex(buildTimelineIndex({}))).toEqual({ total: 0, clips: 0, texts: 0, markers: 0 });
  expect(summarizeTimelineIndex(entries)).toEqual({ total: 7, clips: 2, texts: 2, markers: 3 });
});
