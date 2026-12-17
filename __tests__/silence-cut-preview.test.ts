import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
// @ts-expect-error -- @types/react-dom is not a dependency of this repository.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  AudioToolsPanel,
  invalidateSilenceRequest,
  runAnalysisRequest,
  SilencePreviewPlot,
} from "../components/editor/audio-tools-panel";
import {
  applySilenceCutToTracks,
  applySyncedSilenceCut,
  summarizeSilenceCut,
  type SilenceCutOptions,
  type TimeRange,
} from "../lib/audio-analysis";
import { readAudioWaveform } from "../lib/audio-waveform-source";
import { loadAudioWaveform, WAVEFORM_DECODE_TIMEOUT_MS } from "../lib/audio-waveform";
import type { ClipMask, TimelineClip, TimelineTrack } from "../lib/editor-context";
import { clipEndTime, splitTimelineClip } from "../lib/timeline-seek";

// Host stand-ins so the panel can be rendered to static markup under Node.
const element = vi.hoisted(() => ({ create: null as unknown as (...args: any[]) => any }));
const host = vi.hoisted(() => (tag: string) =>
  ({ children, testID, accessibilityRole, accessibilityLabel, accessibilityState, style, fill, disabled }: Record<string, any>) => {
    const resolved = typeof style === "function" ? style({ pressed: false }) : style;
    const flat = Object.assign({}, ...[resolved].flat(3).filter(Boolean));
    return element.create(tag, {
      "data-testid": testID,
      role: accessibilityRole,
      "aria-label": accessibilityLabel,
      "aria-selected": accessibilityState?.selected,
      "data-min-height": flat.minHeight,
      "data-min-width": flat.minWidth,
      "data-fill": fill,
      disabled,
    }, children);
  });
element.create = React.createElement;
// vitest compiles the component's JSX with the classic runtime, which expects a global React.
vi.stubGlobal("React", React);

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  View: host("div"),
  Text: host("span"),
  Pressable: host("button"),
  ScrollView: host("section"),
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock("react-native-svg", () => ({
  default: host("svg"), Circle: host("circle"), Line: host("line"), Path: host("path"), Rect: host("rect"),
}));
vi.mock("expo-haptics", () => ({ impactAsync: vi.fn(), ImpactFeedbackStyle: { Light: "light", Heavy: "heavy" } }));
vi.mock("@/components/ui/icon-symbol", () => ({ IconSymbol: () => null }));
vi.mock("@/hooks/use-colors", () => ({ useColors: () => colors }));
vi.mock("../lib/audio-waveform-source", () => ({ readAudioWaveform: vi.fn() }));
vi.mock("@/lib/audio-analysis", () => vi.importActual("../lib/audio-analysis"));
vi.mock("@/lib/audio-pro", () => vi.importActual("../lib/audio-pro"));
vi.mock("@/lib/audio-volume-keyframes", () => vi.importActual("../lib/audio-volume-keyframes"));
vi.mock("@/lib/audio-waveform", () => vi.importActual("../lib/audio-waveform"));
vi.mock("@/lib/beat-sync", () => vi.importActual("../lib/beat-sync"));
vi.mock("@/lib/editor-layout", () => vi.importActual("../lib/editor-layout"));
vi.mock("@/lib/timeline-seek", () => vi.importActual("../lib/timeline-seek"));

const colors = vi.hoisted(() => ({
  primary: "#2563EB", background: "#FFFFFF", surface: "#F5F5F5", foreground: "#111111",
  muted: "#666666", border: "#DDDDDD", success: "#22C55E", warning: "#F59E0B", error: "#EF4444",
}));

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id,
  name: id,
  sourceUri: "file:///source.mp4",
  duration: 20,
  trimStart: 0,
  trimEnd: 8,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...overrides,
});
const track = (clips: TimelineClip[], id = "video"): TimelineTrack => ({
  clips,
  id,
  label: id,
  type: id === "video" ? "video" : "audio",
  volume: 1,
  color: "#000",
  isMuted: false,
  isSolo: false,
});
const range = (start: number, end: number) => ({ start, end });

const mask: ClipMask = {
  id: "m1", shape: "rectangle", inverted: false, feather: 0, x: 0, y: 0, width: 20, height: 20,
  keyframes: [0, 8].map((time) => ({
    id: `k${time}`, time, x: time * 10, y: 0, width: 20, height: 20, rotation: 0, easing: "linear" as const,
  })),
};
const decorated = (id: string, overrides: Partial<TimelineClip> = {}) => clip(id, {
  masks: [mask],
  volumeKeyframes: [{ time: 0, volume: 0, easing: "linear" }, { time: 8, volume: 2, easing: "linear" }],
  blur: { kind: "gaussian", radius: 10, angle: 0 } as unknown as TimelineClip["blur"],
  audioFadeIn: 1,
  audioFadeOut: 2,
  ...overrides,
});

function expectRebasedEffects(source: TimelineClip, first: TimelineClip, second: TimelineClip) {
  expect(first.volumeKeyframes).toEqual([
    { time: 0, volume: 0, easing: "linear" }, { time: 3, volume: 0.75, easing: "linear" },
  ]);
  expect(second.volumeKeyframes).toEqual([
    { time: 0, volume: 1.25, easing: "linear" }, { time: 3, volume: 2, easing: "linear" },
  ]);
  expect(first.masks![0].keyframes!.map(({ time, x }) => [time, x])).toEqual([[0, 0], [3, 30]]);
  expect(second.masks![0].keyframes!.map(({ time, x }) => [time, x])).toEqual([[0, 50], [3, 80]]);
  const maskKeyIds = [first, second].flatMap((piece) => piece.masks![0].keyframes!.map(({ id }) => id));
  expect(new Set(maskKeyIds).size).toBe(maskKeyIds.length);
  for (const piece of [first, second]) {
    expect(piece.blur).toEqual(source.blur);
    expect(piece.blur).not.toBe(source.blur);
  }
  expect(first.blur).not.toBe(second.blur);
}

describe("silence cut keyframe and effect fidelity", () => {
  it("slices and rebases volume keyframes, masks and blur on the cut clip", () => {
    const source = decorated("target");
    const snapshot = structuredClone(source);
    const result = applySilenceCutToTracks([track([source])], "target", [range(3, 5)]);
    const [first, second] = result.tracks[0].clips;
    expectRebasedEffects(source, first, second);
    expect(source).toEqual(snapshot);
  });

  it("matches splitTimelineClip for the effects at the same cut point", () => {
    const source = decorated("target");
    const [left] = splitTimelineClip(source, 3)!;
    const [first] = applySilenceCutToTracks([track([source])], "target", [range(3, 5)]).tracks[0].clips;
    expect(first.volumeKeyframes).toEqual(left.volumeKeyframes);
    expect(first.masks![0].keyframes!.map(({ time, x }) => ({ time, x })))
      .toEqual(left.masks![0].keyframes!.map(({ time, x }) => ({ time, x })));
  });

  it("applies the same slicing to linked tracks in a synced cut", () => {
    const target = clip("target");
    const linked = decorated("music");
    const result = applySyncedSilenceCut({
      tracks: [track([target]), track([linked], "audio")],
      textOverlays: [], stickers: [], markers: [], beatMarkers: [],
    }, "target", [range(3, 5)]);
    const [first, second] = result.tracks[1].clips;
    expectRebasedEffects(linked, first, second);
  });

  it("keeps clip fades on the outer pieces only, so jump cuts stay hard", () => {
    const cuts = [range(2, 3), range(5, 6)];
    const own = applySilenceCutToTracks([track([decorated("target")])], "target", cuts).tracks[0].clips;
    const linked = applySyncedSilenceCut({
      tracks: [track([clip("target")]), track([decorated("music")], "audio")],
      textOverlays: [], stickers: [], markers: [], beatMarkers: [],
    }, "target", cuts).tracks[1].clips;
    for (const pieces of [own, linked]) {
      expect(pieces.map((piece) => piece.audioFadeIn)).toEqual([1, undefined, undefined]);
      expect(pieces.map((piece) => piece.audioFadeOut)).toEqual([undefined, undefined, 2]);
    }
  });

  it("does not add effect fields that the source clip never had", () => {
    const source = clip("target", { masks: undefined, volumeKeyframes: undefined });
    for (const piece of applySilenceCutToTracks([track([source])], "target", [range(3, 5)]).tracks[0].clips) {
      expect("masks" in piece).toBe(false);
      expect("volumeKeyframes" in piece).toBe(false);
      expect("blur" in piece).toBe(false);
    }
  });
});

describe("summarizeSilenceCut", () => {
  const cases: [string, Partial<TimelineClip>, TimeRange[], SilenceCutOptions?][] = [
    ["a plain clip", {}, [range(1, 2), range(4, 5)]],
    ["speed 2 with a head trim", { trimStart: 4, trimEnd: 20, speed: 2, timelineOffset: 2 },
      [range(4, 6), range(10, 14), range(18, 20)]],
    ["sliver merging and discarding", {}, [range(1, 2), range(2.25, 2.5), range(4, 7.75)]],
    ["a custom minimum length", { trimStart: 1, trimEnd: 9 }, [range(2, 3), range(3.8, 6)], { minClipDuration: 1 }],
    ["slow playback", { speed: 0.5 }, [range(0, 1), range(3, 4)]],
  ];

  it.each(cases)("matches the actual cut for %s", (_, overrides, silence, options) => {
    const source = clip("target", overrides);
    const summary = summarizeSilenceCut(source, silence, options);
    const cut = applySilenceCutToTracks([track([source])], "target", silence, options);
    const pieces = cut.tracks[0].clips;
    expect(summary.silenceCount).toBe(cut.removedCount);
    expect(summary.silenceCount).toBeGreaterThan(0);
    expect(summary.keepSourceRanges).toEqual(pieces.map((piece) => range(piece.trimStart, piece.trimEnd)));
    const originalSec = clipEndTime(source) - source.timelineOffset;
    const resultingSec = clipEndTime(pieces[pieces.length - 1]) - source.timelineOffset;
    expect(summary.originalDurationSec).toBeCloseTo(originalSec, 9);
    expect(summary.resultingDurationSec).toBeCloseTo(resultingSec, 9);
    expect(summary.totalRemovedSec).toBeCloseTo(originalSec - resultingSec, 9);
    // Kept and removed ranges tile the trim without gaps or overlaps.
    const tiles = [...summary.keepSourceRanges, ...summary.removedSourceRanges].sort((a, b) => a.start - b.start);
    expect(tiles[0].start).toBe(source.trimStart);
    expect(tiles[tiles.length - 1].end).toBe(source.trimEnd);
    tiles.slice(1).forEach((tile, index) => expect(tile.start).toBe(tiles[index].end));
  });

  it.each<[string, Partial<TimelineClip>, TimeRange[]]>([
    ["reversed", { isReversed: true }, [range(2, 3)]],
    ["speed curve", { speedCurve: { name: "custom", points: [{ position: 0, speed: 2 }] } }, [range(2, 3)]],
    ["freeze frame", { freezeFrameAt: 0 }, [range(2, 3)]],
    ["no silence", {}, []],
    ["all silence", {}, [range(0, 8)]],
    ["shorter than the minimum", { trimEnd: 0.3 }, [range(0.1, 0.2)]],
  ])("reports no change for %s", (_, overrides, silence) => {
    const source = clip("target", overrides);
    const summary = summarizeSilenceCut(source, silence);
    expect(applySilenceCutToTracks([track([source])], "target", silence).removedCount).toBe(0);
    expect(summary).toMatchObject({ silenceCount: 0, totalRemovedSec: 0, removedSourceRanges: [] });
    expect(summary.resultingDurationSec).toBe(summary.originalDurationSec);
    expect(summary.keepSourceRanges).toEqual([range(source.trimStart, source.trimEnd)]);
  });

  it.each<Partial<TimelineClip>>([
    { trimStart: 5, trimEnd: 1 },
    { trimStart: NaN, trimEnd: NaN },
    { trimEnd: Infinity },
  ])("returns a zeroed summary for invalid timing %j", (overrides) => {
    const summary = summarizeSilenceCut(clip("target", overrides), [range(2, 3)]);
    expect(summary).toEqual({
      silenceCount: 0, originalDurationSec: 0, resultingDurationSec: 0, totalRemovedSec: 0,
      removedSourceRanges: [], keepSourceRanges: [],
    });
  });
});

describe("silence cut speed ramp timing", () => {
  const silence = [range(3, 5)];
  const slowRamp: NonNullable<TimelineClip["speedRamp"]> = {
    preset: "custom",
    points: [{ position: 0, speed: 0.5 }, { position: 1, speed: 0.5 }],
  };

  const stateWithTracks = (tracks: TimelineTrack[]) => ({
    tracks, textOverlays: [], stickers: [], markers: [], beatMarkers: [{ time: 4 }],
  });

  it("refuses a ramped target and reports its full ramped duration", () => {
    const target = clip("target", {
      trimStart: 1, trimEnd: 9, speed: 2, timelineOffset: 2,
      speedRamp: { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] },
    });
    const tracks = [track([target]), track([clip("linked")], "audio")];
    const state = stateWithTracks(tracks);
    const summary = summarizeSilenceCut(target, silence);
    expect(summary).toMatchObject({
      silenceCount: 0, totalRemovedSec: 0, removedSourceRanges: [], keepSourceRanges: [range(1, 9)],
    });
    expect(summary.originalDurationSec).toBeCloseTo(8 * Math.log(2), 10);
    expect(summary.resultingDurationSec).toBe(summary.originalDurationSec);
    const isolated = applySilenceCutToTracks(tracks, target.id, silence);
    expect(isolated.removedCount).toBe(0);
    expect(isolated.tracks).toBe(tracks);
    const synced = applySyncedSilenceCut(state, target.id, silence);
    expect(synced).toMatchObject({ removedCount: 0, createdClipCount: 0, removedTimelineRanges: [] });
    expect(synced.tracks).toBe(tracks);
    expect(synced.beatMarkers).toBe(state.beatMarkers);
  });

  it("treats a malformed ramp as constant speed for preview and both cuts", () => {
    const target = clip("target", { speed: 2, speedRamp: { preset: "custom", points: [] } });
    const tracks = [track([target])];
    expect(summarizeSilenceCut(target, silence)).toEqual({
      silenceCount: 1, originalDurationSec: 4, resultingDurationSec: 3, totalRemovedSec: 1,
      removedSourceRanges: silence, keepSourceRanges: [range(0, 3), range(5, 8)],
    });
    const isolated = applySilenceCutToTracks(tracks, target.id, silence);
    expect(isolated.removedCount).toBe(1);
    expect(isolated.tracks[0].clips).toMatchObject([
      { trimStart: 0, trimEnd: 3, timelineOffset: 0 },
      { trimStart: 5, trimEnd: 8, timelineOffset: 1.5 },
    ]);
    const synced = applySyncedSilenceCut(stateWithTracks(tracks), target.id, silence);
    expect(synced.tracks).toEqual(isolated.tracks);
    expect(synced.removedTimelineRanges).toEqual([range(1.5, 2.5)]);
  });

  it.each([
    { rampSpeed: 0.5, nextOffset: 15 },
    { rampSpeed: 2, nextOffset: 10.5 },
  ])("preserves follower gaps with a $rampSpeed× ramp", ({ rampSpeed, nextOffset }) => {
    const speedRamp: TimelineClip["speedRamp"] = {
      preset: "custom", points: [{ position: 0, speed: rampSpeed }, { position: 1, speed: rampSpeed }],
    };
    const target = clip("target");
    const follower = clip("ramped", { timelineOffset: 9, trimEnd: 2, speedRamp });
    const next = clip("next", { timelineOffset: nextOffset });
    const result = applySilenceCutToTracks([track([target, follower, next])], target.id, silence);
    expect(result.removedCount).toBe(1);
    const [, , shifted, shiftedNext] = result.tracks[0].clips;
    expect(shifted).toEqual({ ...follower, timelineOffset: 7 });
    expect(shiftedNext.timelineOffset).toBe(nextOffset - 2);
    expect(shiftedNext.timelineOffset - clipEndTime(shifted)).toBe(nextOffset - clipEndTime(follower));
  });

  it("rejects a follower overlap visible only with the ramped duration", () => {
    const target = clip("target");
    const follower = clip("ramped", { timelineOffset: 8, trimEnd: 2, speedRamp: slowRamp });
    const clips = [target, follower, clip("overlapping", { timelineOffset: 11 })];
    const tracks = [track(clips)];
    expect(summarizeSilenceCut(target, silence, { trackClips: clips }).silenceCount).toBe(0);
    expect(applySilenceCutToTracks(tracks, target.id, silence).tracks).toBe(tracks);
  });

  it("keeps a linked ramp intact and reserves its shifted end for the following clip", () => {
    const ramped = clip("ramped", { timelineOffset: 5, trimEnd: 2, speedRamp: slowRamp });
    const following = clip("following", { timelineOffset: 9 });
    const state = stateWithTracks([track([clip("target")]), track([following, ramped], "audio")]);
    const result = applySyncedSilenceCut(state, "target", [range(3, 7)]);
    expect(result.removedTimelineRanges).toEqual([range(3, 7)]);
    expect(result.createdClipCount).toBe(1);
    expect(result.tracks[1].clips).toEqual([
      { ...following, timelineOffset: 7 },
      { ...ramped, timelineOffset: 3 },
    ]);
  });
});

describe("AudioToolsPanel silence cut controls", () => {
  const renderPanel = (silenceSource: TimelineClip): string => renderToStaticMarkup(React.createElement(AudioToolsPanel, {
    colors: colors as any,
    styles: { panelInner: {}, panelTitle: {}, subLabel: {}, miniChip: {}, effectRow: {}, applyBtn: {}, applyBtnText: {} },
    onApply: vi.fn(), beatMarkers: [], setBeatMarkers: vi.fn(), currentPlaybackTime: 0, voiceStatus: "idle",
    audioError: null, onToggleVoiceOver: vi.fn(), onExtractAudio: vi.fn(), updateSelectedClip: vi.fn(),
    silenceSource, onAddDetectedBeats: vi.fn(), onCutSilence: vi.fn(),
  }));
  const markup = renderPanel(clip("target"));
  const button = (testID: string, panel = markup) => panel.match(new RegExp(`<button data-testid="${testID}"[^>]*>`))?.[0] ?? "";

  it.each([
    ["silence-min-dur-0.2", "最小無音長 0.2秒", false],
    ["silence-min-dur-0.4", "最小無音長 0.4秒", true],
    ["silence-min-dur-0.7", "最小無音長 0.7秒", false],
    ["silence-min-dur-1.0", "最小無音長 1.0秒", false],
    ["silence-pad-0", "前後余白 0.00秒", false],
    ["silence-pad-0.05", "前後余白 0.05秒", true],
    ["silence-pad-0.1", "前後余白 0.10秒", false],
    ["silence-pad-0.2", "前後余白 0.20秒", false],
  ])("renders %s as a labelled 44pt toggle button", (testID, label, selected) => {
    const tag = button(testID);
    expect(tag).toContain('role="button"');
    expect(tag).toContain(`aria-label="${label}"`);
    expect(tag).toContain(`aria-selected="${selected}"`);
    expect(tag).toContain('data-min-height="44"');
    expect(tag).toContain('data-min-width="44"');
  });

  it("offers a preview before cutting and shows no plot until a waveform is loaded", () => {
    expect(button("silence-preview-btn")).toContain('role="button"');
    expect(button("silence-preview-btn")).toContain('data-min-height="44"');
    expect(markup).toContain("無音区間をプレビュー");
    expect(markup).toContain("無音区間を自動カット");
    expect(markup).not.toContain("silence-preview-plot");
    expect(markup).not.toContain("silence-preview-summary");
  });

  it("disables silence preview and cut only for an active speed ramp", () => {
    const valid = renderPanel(clip("target", {
      speedRamp: { preset: "custom", points: [{ position: 0, speed: 0.5 }] },
    }));
    const invalid = renderPanel(clip("target", { speedRamp: { preset: "custom", points: [] } }));
    const cutButton = /<button[^>]* disabled=""[^>]*><span[^>]*>無音区間を自動カット<\/span><\/button>/;
    expect(button("silence-preview-btn", valid)).toContain('disabled=""');
    expect(valid).toMatch(cutButton);
    expect(valid).toContain("逆再生・可変速・静止フレームのクリップは解析できません。");
    expect(button("silence-preview-btn", invalid)).not.toContain("disabled");
    expect(invalid).not.toMatch(cutButton);
  });

  it("draws at most 96 bars with a coral band over each removed range", () => {
    const peaks = Array.from({ length: 4000 }, (_, index) => (index % 2 ? 0.8 : 0.2));
    const plot: string = renderToStaticMarkup(React.createElement(SilencePreviewPlot, {
      waveform: { duration: 8, peaks }, trimStart: 0, trimEnd: 8, removed: [range(2, 3), range(5, 6)],
    }));
    const count = (fill: string) => plot.split(`data-fill="${fill}"`).length - 1;
    // Coral is used by the bars inside a cut and by one solid cap per cut.
    const cutBars = count("#FF5C6C") - 2;
    expect(cutBars).toBeGreaterThan(0);
    expect(count("#8B93A7")).toBeGreaterThan(cutBars);
    expect(count("#8B93A7") + cutBars).toBeLessThanOrEqual(96);
    expect(count("rgba(239, 68, 68, 0.35)")).toBe(2);
    expect(plot).toContain('data-testid="silence-preview-plot"');
    expect(plot).toContain('role="image"');
  });

  it("wires the preview summary and recompute settings in the source", () => {
    const source = readFileSync(join(process.cwd(), "components/editor/audio-tools-panel.tsx"), "utf8");
    expect(source).toContain('testID="silence-preview-summary"');
    expect(source).toContain('"silence-preview-btn"');
    expect(source).toContain("カット対象の無音区間はありません");
    expect(source).toContain("箇所を一括カット");
  });
});

describe("silence cut preview regressions", () => {
  const deferred = () => {
    let resolve!: (value: string) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<string>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
    return { promise, resolve, reject };
  };
  const requests = (): Parameters<typeof invalidateSilenceRequest>[0] => ({
    generation: { current: 0 }, inProgress: { current: false },
  });
  const handlers = () => ({ apply: vi.fn(), fail: vi.fn(), settle: vi.fn() });

  it("refuses the same overlapping neighbor in the summary as in the cut", () => {
    const target = clip("target");
    const clips = [target, clip("next", { timelineOffset: 7, trimEnd: 3 })];
    const silence = [range(2, 3)];
    expect(summarizeSilenceCut(target, silence).silenceCount).toBe(1);
    expect(applySilenceCutToTracks([track(clips)], "target", silence).removedCount).toBe(0);
    expect(summarizeSilenceCut(target, silence, { trackClips: clips })).toMatchObject({
      silenceCount: 0, totalRemovedSec: 0, resultingDurationSec: 8, removedSourceRanges: [],
    });
  });

  it("never applies a request made before switching away from its clip and back", async () => {
    const state = requests();
    const stale = deferred();
    const staleHandlers = handlers();
    const running = runAnalysisRequest(state, "silence", () => stale.promise, staleHandlers);
    expect(invalidateSilenceRequest(state)).toBe(true); // A -> B
    expect(invalidateSilenceRequest(state)).toBe(false); // B -> A, the same clip object again
    stale.resolve("A");
    await running;
    expect(staleHandlers.apply).not.toHaveBeenCalled();
    expect(staleHandlers.settle).not.toHaveBeenCalled();
    expect(state.inProgress.current).toBe(false);
  });

  it.each(["resolve", "reject"] as const)("unlocks the next clip at once and survives a late %s", async (outcome) => {
    const state = requests();
    const [first, second] = [deferred(), deferred()];
    const [firstHandlers, secondHandlers] = [handlers(), handlers()];
    const firstRun = runAnalysisRequest(state, "preview", () => first.promise, firstHandlers);
    invalidateSilenceRequest(state);
    expect(state.inProgress.current).toBe(false);
    const secondRun = runAnalysisRequest(state, "silence", () => second.promise, secondHandlers);

    if (outcome === "resolve") first.resolve("A");
    else first.reject(new Error("A"));
    await firstRun;
    expect(state.inProgress.current).toBe("silence");
    for (const spy of Object.values(firstHandlers)) expect(spy).not.toHaveBeenCalled();

    second.resolve("B");
    await secondRun;
    expect(secondHandlers.apply).toHaveBeenCalledWith("B");
    expect(secondHandlers.settle).toHaveBeenCalledOnce();
    expect(state.inProgress.current).toBe(false);
  });

  it("keeps beat detection running when the silence target changes", async () => {
    const state = requests();
    const beat = deferred();
    const beatHandlers = handlers();
    const running = runAnalysisRequest(state, "beat", () => beat.promise, beatHandlers);
    expect(invalidateSilenceRequest(state)).toBe(false);
    expect(state.inProgress.current).toBe("beat");
    beat.resolve("beat");
    await running;
    expect(beatHandlers.apply).toHaveBeenCalledWith("beat");
  });

  it("times out a hung waveform decode so the shared queue reaches the next source", async () => {
    vi.useFakeTimers();
    try {
      const waveform = { duration: 2, peaks: [0.1, 0.9] };
      const read = vi.mocked(readAudioWaveform);
      read.mockReset();
      read.mockImplementation((uri: string) =>
        uri === "file:///hung-A.mp4" ? new Promise(() => {}) : Promise.resolve(waveform));

      const hung = loadAudioWaveform("file:///hung-A.mp4");
      const next = loadAudioWaveform("file:///next-B.mp4");
      let nextSettled = false;
      void next.then(() => { nextSettled = true; });

      await vi.advanceTimersByTimeAsync(WAVEFORM_DECODE_TIMEOUT_MS - 1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenLastCalledWith("file:///hung-A.mp4");
      expect(nextSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(hung).resolves.toBeNull();
      await expect(next).resolves.toEqual(waveform);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenLastCalledWith("file:///next-B.mp4");
      expect(vi.getTimerCount()).toBe(0);

      // The timed-out source is retryable rather than stuck behind its stale pending promise.
      read.mockImplementation(() => Promise.resolve(waveform));
      await expect(loadAudioWaveform("file:///hung-A.mp4")).resolves.toEqual(waveform);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
