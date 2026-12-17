import { describe, expect, it, vi } from "vitest";

import { editorReducer, type StickerOverlay, type TextOverlay, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import { deriveEditorState } from "../lib/editor-sync";
import {
  applyTextBasedCut,
  computeCaptionCutRanges,
  filterCaptionsByQuery,
  hiddenSelectedCount,
  isCuttableCaption,
  savedTextPatchForCut,
  summarizeTextBasedCut,
  type TextBasedCutState,
} from "../lib/text-based-edit";
import { clipEndTime } from "../lib/timeline-seek";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));

const overlay = (id: string, startTime: number, endTime: number, extra: Partial<TextOverlay> = {}): TextOverlay => ({
  id, text: id, fontSize: 24, color: "#FFFFFF", position: "bottom", bold: false, italic: false,
  x: 50, y: 80, rotation: 0, startTime, endTime, ...extra,
});
const caption = (n: number, startTime: number, endTime: number, text = `line ${n}`) =>
  overlay(`caption-${n}`, startTime, endTime, { text, isCaption: true });
const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, sourceUri: `${id}.mp4`, name: id, duration: 10, trimStart: 0, trimEnd: 10,
  timelineOffset: 0, speed: 1, volume: 1, ...overrides,
});
const track = (id: string, type: TimelineTrack["type"], clips: TimelineClip[]): TimelineTrack => ({
  id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000000",
});
const sticker = (id: string, startTime: number, endTime: number): StickerOverlay =>
  ({ id, emoji: "*", x: 0, y: 0, scale: 1, rotation: 0, startTime, endTime });
const state = (overrides: Partial<TextBasedCutState> = {}): TextBasedCutState => ({
  tracks: [], textOverlays: [], stickers: [], markers: [], beatMarkers: [], ...overrides,
});
const geometry = (clips: readonly TimelineClip[]) =>
  clips.map(({ id, trimStart, trimEnd, timelineOffset }) => ({ id, trimStart, trimEnd, timelineOffset }));

describe("computeCaptionCutRanges", () => {
  const overlays = [
    caption(1, 6, 7), caption(2, 1, 3), caption(3, 2, 4), caption(4, 4, 5),
    overlay("title", 8, 9),
    caption(5, 5, 5), caption(6, 9, 8), caption(7, -1, 2), caption(8, Number.NaN, 3), caption(9, 1, Infinity),
  ];

  it("merges overlapping and adjacent ranges in ascending order", () => {
    expect(computeCaptionCutRanges(overlays, ["caption-1", "caption-2", "caption-3", "caption-4"]))
      .toEqual([{ start: 1, end: 5 }, { start: 6, end: 7 }]);
  });

  it("ignores non-caption overlays, unknown IDs and invalid or inverted times", () => {
    expect(computeCaptionCutRanges(overlays, ["title", "nope", "caption-5", "caption-6", "caption-7", "caption-8", "caption-9"]))
      .toEqual([]);
    expect(computeCaptionCutRanges(overlays, [])).toEqual([]);
  });

  it("summarizes the selection without counting overlapped time twice", () => {
    expect(summarizeTextBasedCut(overlays, ["caption-2", "caption-3", "caption-1", "title"])).toEqual({
      selectedCount: 3, rangeCount: 2, totalRemovedSec: 4, ranges: [{ start: 1, end: 4 }, { start: 6, end: 7 }],
    });
  });
});

describe("filterCaptionsByQuery", () => {
  const overlays = [
    caption(1, 4, 5, "Hello World"), caption(2, 0, 1, "こんにちは、世界"), caption(3, 2, 3, "ﾃｷｽﾄ ＡＢＣ"),
    overlay("title", 1, 2, { text: "Hello title" }),
  ];
  const ids = (query: string) => filterCaptionsByQuery(overlays, query).map(({ id }) => id);

  it("returns every caption in time order for a blank query", () => {
    expect(ids("")).toEqual(["caption-2", "caption-3", "caption-1"]);
    expect(ids(" 　 ")).toEqual(["caption-2", "caption-3", "caption-1"]);
  });

  it("matches case-insensitively across Japanese and NFKC width variants", () => {
    expect(ids("hELLO")).toEqual(["caption-1"]);
    expect(ids("世界")).toEqual(["caption-2"]);
    expect(ids("テキスト")).toEqual(["caption-3"]);
    expect(ids("abc")).toEqual(["caption-3"]);
    expect(ids("ｗｏｒｌｄ")).toEqual(["caption-1"]);
    expect(ids("missing")).toEqual([]);
  });
});

describe("applyTextBasedCut", () => {
  it("ripple-cuts one caption across video and audio tracks", () => {
    const before = state({
      tracks: [track("v", "video", [clip("v1")]), track("a", "audio", [clip("a1", { trimStart: 5, trimEnd: 15, duration: 20 })])],
      textOverlays: [caption(1, 2, 4), caption(2, 5, 6)],
    });
    const result = applyTextBasedCut(before, ["caption-1"]);

    expect(result.removedCount).toBe(1);
    expect(result.removedTimelineRanges).toEqual([{ start: 2, end: 4 }]);
    expect(geometry(result.tracks[0].clips)).toEqual([
      { id: "v1", trimStart: 0, trimEnd: 2, timelineOffset: 0 },
      { id: "v1-textcut-1", trimStart: 4, trimEnd: 10, timelineOffset: 2 },
    ]);
    expect(geometry(result.tracks[1].clips)).toEqual([
      { id: "a1", trimStart: 5, trimEnd: 7, timelineOffset: 0 },
      { id: "a1-textcut-1", trimStart: 9, trimEnd: 15, timelineOffset: 2 },
    ]);
    expect(result.textOverlays.map(({ id, startTime, endTime }) => [id, startTime, endTime])).toEqual([["caption-2", 3, 4]]);
    expect(before.tracks[0].clips).toHaveLength(1);
  });

  it("removes several ranges, converting timeline time to source time by clip speed", () => {
    const result = applyTextBasedCut(state({
      tracks: [track("v", "video", [clip("v1", { speed: 2, trimEnd: 20, duration: 20 }), clip("v2", { timelineOffset: 10 })])],
      textOverlays: [caption(1, 1, 2), caption(2, 4, 6)],
    }), ["caption-1", "caption-2"], { idFactory: (id, index) => `${id}.${index}` });

    expect(result.removedCount).toBe(2);
    expect(geometry(result.tracks[0].clips)).toEqual([
      { id: "v1", trimStart: 0, trimEnd: 2, timelineOffset: 0 },
      { id: "v1.1", trimStart: 4, trimEnd: 8, timelineOffset: 1 },
      { id: "v1.2", trimStart: 12, trimEnd: 20, timelineOffset: 3 },
      { id: "v2", trimStart: 0, trimEnd: 10, timelineOffset: 7 },
    ]);
    expect(result.textOverlays).toEqual([]);
  });

  it("keeps short speech between two selected lines and drops only sub-frame slivers", () => {
    const result = applyTextBasedCut(state({
      tracks: [track("v", "video", [clip("v1")])],
      textOverlays: [caption(1, 0.01, 3), caption(2, 3.2, 5)],
    }), ["caption-1", "caption-2"]);
    const clips = result.tracks[0].clips;

    expect(clips.map(({ trimStart, trimEnd }) => [trimStart, trimEnd])).toEqual([[3, 3.2], [5, 10]]);
    expect(clips[1].timelineOffset).toBeCloseTo(clipEndTime(clips[0]), 9);
  });

  it("slices keyframes, masks and volume keyframes onto the surviving pieces", () => {
    const source = clip("v1", {
      keyframes: [
        { id: "k0", time: 0, property: "opacity", value: 0, easing: "linear" },
        { id: "k1", time: 10, property: "opacity", value: 1, easing: "linear" },
      ],
      masks: [{
        id: "m", type: "rectangle", x: 0, y: 0, width: 50, height: 50, rotation: 0, feather: 0, inverted: false,
        keyframes: [
          { time: 0, x: 0, y: 0, width: 50, height: 50, rotation: 0 },
          { time: 10, x: 100, y: 0, width: 50, height: 50, rotation: 0 },
        ],
      }] as unknown as TimelineClip["masks"],
      volumeKeyframes: [{ time: 0, volume: 0, easing: "linear" }, { time: 10, volume: 1, easing: "linear" }],
      audioFadeIn: 1, audioFadeOut: 1,
    });
    const result = applyTextBasedCut(state({
      tracks: [track("v", "video", [source])], textOverlays: [caption(1, 4, 6)],
    }), ["caption-1"]);
    const [first, second] = result.tracks[0].clips;

    expect(first.volumeKeyframes?.at(-1)).toMatchObject({ time: 4, volume: 0.4 });
    expect(second.volumeKeyframes?.[0]).toMatchObject({ time: 0, volume: 0.6 });
    expect(Math.max(...first.keyframes!.map(({ time }) => time))).toBeCloseTo(4);
    expect(second.keyframes![0]).toMatchObject({ time: 0 });
    expect(second.keyframes![0].value).toBeCloseTo(0.6);
    expect(first.masks).toHaveLength(1);
    expect(second.masks).toHaveLength(1);
    expect(second.masks).not.toEqual(source.masks);
    expect([first.audioFadeIn, first.audioFadeOut, second.audioFadeIn, second.audioFadeOut]).toEqual([1, undefined, undefined, 1]);
  });

  it.each([
    ["speedRamp", { speedRamp: { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] } }],
    ["isReversed", { isReversed: true }],
    ["freezeFrameAt", { freezeFrameAt: 3 }],
  ] as [string, Partial<TimelineClip>][])("moves a %s clip without splitting or overlapping it", (_name, timing) => {
    const special = clip("s", { timelineOffset: 5, ...timing });
    const result = applyTextBasedCut(state({
      tracks: [track("v", "video", [clip("v1", { trimEnd: 5 }), special])],
      textOverlays: [caption(1, 2, 7)],
    }), ["caption-1"]);
    const [head, moved] = result.tracks[0].clips;

    expect(result.tracks[0].clips).toHaveLength(2);
    expect(moved).toEqual({ ...special, timelineOffset: 2 });
    expect(moved.timelineOffset).toBeGreaterThanOrEqual(clipEndTime(head));
  });

  it("remaps captions, stickers and markers that stay", () => {
    const early = sticker("early", 0, 1);
    const result = applyTextBasedCut(state({
      textOverlays: [caption(1, 2, 4), caption(2, 3, 6), overlay("title", 1, 9)],
      stickers: [early, sticker("inside", 2.5, 3.5), sticker("late", 7, 8)],
      markers: [2, 3, 4, 8].map((time) => ({ id: `m${time}`, time, color: "#FFFFFF", label: "" })),
      beatMarkers: [{ time: 1 }, { time: 2.5 }, { time: 5 }],
    }), ["caption-1"]);

    expect(result.textOverlays.map(({ id, startTime, endTime }) => [id, startTime, endTime]))
      .toEqual([["caption-2", 2, 4], ["title", 1, 7]]);
    expect(result.stickers.map(({ id, startTime, endTime }) => [id, startTime, endTime]))
      .toEqual([["early", 0, 1], ["late", 5, 6]]);
    expect(result.stickers[0]).toBe(early);
    expect(result.markers.map(({ id, time }) => [id, time])).toEqual([["m2", 2], ["m4", 2], ["m8", 6]]);
    expect(result.beatMarkers).toEqual([{ time: 1 }, { time: 3 }]);
  });

  it.each([[[] as string[]], [["nope"]], [["title"]]])("returns the original references for %j", (ids) => {
    const before = state({
      tracks: [track("v", "video", [clip("v1")])], textOverlays: [caption(1, 2, 4), overlay("title", 1, 2)],
    });
    const result = applyTextBasedCut(before, ids);

    expect(result.removedCount).toBe(0);
    for (const key of ["tracks", "textOverlays", "stickers", "markers", "beatMarkers"] as const) {
      expect(result[key]).toBe(before[key]);
    }
  });

  it("keeps the references of everything that precedes the cut", () => {
    const before = state({
      tracks: [track("v", "video", [clip("v1", { trimEnd: 2 })])],
      textOverlays: [caption(1, 20, 21)],
      stickers: [sticker("early", 0, 1)],
    });
    const result = applyTextBasedCut(before, ["caption-1"]);

    expect(result.tracks).toBe(before.tracks);
    expect(result.stickers).toBe(before.stickers);
    expect(result.markers).toBe(before.markers);
    expect(result.textOverlays).toEqual([]);
  });
});

describe("selected captions with invalid timing", () => {
  it.each([[-1, 1], [5, 5], [9, 8], [Number.NaN, 3], [1, Infinity]])(
    "neither counts, removes nor retimes a [%s, %s] caption selected with a valid one", (start, end) => {
      const invalid = caption(2, start, end);
      const before = state({ textOverlays: [caption(1, 2, 4), invalid] });
      const ids = ["caption-1", "caption-2"];

      expect(summarizeTextBasedCut(before.textOverlays, ids)).toMatchObject({ selectedCount: 1, rangeCount: 1 });
      const result = applyTextBasedCut(before, ids);
      expect(result.textOverlays).toHaveLength(1);
      expect(result.textOverlays[0]).toBe(invalid);
    });

  it("isCuttableCaption accepts only captions with valid timing", () => {
    expect(isCuttableCaption(caption(1, 2, 4))).toBe(true);
    for (const [start, end] of [[-1, 1], [5, 5], [9, 8], [Number.NaN, 3], [1, Infinity]]) {
      expect(isCuttableCaption(caption(2, start, end))).toBe(false);
    }
    expect(isCuttableCaption(overlay("plain", 2, 4))).toBe(false);
  });

  it("counts a selected valid caption as hidden when only a selected invalid one is visible", () => {
    const valid = caption(1, 2, 4, "keep me");
    const invalid = caption(2, 5, 5, "broken");
    const overlays = [valid, invalid];
    const ids = ["caption-1", "caption-2"];
    const visible = filterCaptionsByQuery(overlays, "broken");

    expect(visible).toEqual([invalid]);
    expect(hiddenSelectedCount(overlays, visible, ids)).toBe(1);
    expect(hiddenSelectedCount(overlays, filterCaptionsByQuery(overlays, ""), ids)).toBe(0);
    expect(hiddenSelectedCount(overlays, [], ids)).toBe(1);
  });
});

describe("saved legacy text", () => {
  const project = (text: string) => ({
    id: "p", title: "t", videoUri: "v.mp4", thumbnailUri: null, duration: 10, createdAt: "c", updatedAt: "u",
    trimStart: 0, trimEnd: 10, speed: 1, filter: null, bgmTrack: null, frameLayout: "single", frameSlots: [],
    tracks: [track("v", "video", [clip("v1")])], textOverlays: [caption(1, 2, 4, "last line")],
    textOverlay: overlay("legacy", 0, 0, { text }),
  }) as VideoProject;

  it("is cleared when it copies a removed line or when no overlays remain", () => {
    const before = [caption(1, 2, 4, "last line")];
    const two = [...before, caption(2, 6, 8, "other")];
    expect(savedTextPatchForCut("last line", before, [])).toEqual({ textOverlay: null });
    expect(savedTextPatchForCut("another", before, [])).toEqual({ textOverlay: null });
    expect(savedTextPatchForCut("last line", two, [two[1]])).toEqual({ textOverlay: null });
    expect(savedTextPatchForCut("another", two, [two[1]])).toEqual({});
    expect(savedTextPatchForCut(undefined, before, [])).toEqual({});
    expect(savedTextPatchForCut("", before, [])).toEqual({});
    expect(savedTextPatchForCut("last line", before, before)).toEqual({});
  });

  it("does not resurrect legacy text on redo after cutting a caption edited away from it", () => {
    const saved = { ...project("A"), textOverlays: [caption(1, 2, 4, "B")] } as VideoProject;
    const base = {
      projects: [saved], currentProject: null, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    } as Parameters<typeof editorReducer>[0];
    const opened = editorReducer(base, { type: "SET_CURRENT_PROJECT", payload: saved });
    const result = applyTextBasedCut(deriveEditorState(saved), ["caption-1"]);
    expect(result.textOverlays).toEqual([]);
    const cut = editorReducer(opened, {
      type: "SYNC_CURRENT_PROJECT",
      payload: {
        tracks: result.tracks, textOverlays: result.textOverlays,
        ...savedTextPatchForCut(saved.textOverlay?.text, saved.textOverlays!, result.textOverlays),
      },
    });
    const undone = editorReducer(cut, { type: "UNDO" });
    const redone = editorReducer(undone, { type: "REDO" });

    expect(cut.currentProject!.textOverlay).toBeNull();
    expect(undone.currentProject!.textOverlay?.text).toBe("A");
    expect(redone.currentProject!.textOverlay).toBeNull();
    expect(deriveEditorState(redone.currentProject!).textInput).toBe("");
  });

  it("is cleared and restored by the same history entry as the cut", () => {
    const saved = project("last line");
    const base = {
      projects: [saved], currentProject: null, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    } as Parameters<typeof editorReducer>[0];
    const opened = editorReducer(base, { type: "SET_CURRENT_PROJECT", payload: saved });
    const result = applyTextBasedCut(deriveEditorState(saved), ["caption-1"]);
    const cut = editorReducer(opened, {
      type: "SYNC_CURRENT_PROJECT",
      payload: {
        tracks: result.tracks, textOverlays: result.textOverlays,
        ...savedTextPatchForCut(saved.textOverlay?.text, saved.textOverlays!, result.textOverlays),
      },
    });
    const undone = editorReducer(cut, { type: "UNDO" });
    const redone = editorReducer(undone, { type: "REDO" });

    expect(cut.past).toHaveLength(1);
    expect(deriveEditorState(undone.currentProject!).textInput).toBe("last line");
    expect(deriveEditorState(redone.currentProject!).textInput).toBe("");
    expect(redone.currentProject!.textOverlay).toBeNull();
  });
});
