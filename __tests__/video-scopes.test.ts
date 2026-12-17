import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
// @ts-expect-error -- @types/react-dom is not a dependency of this repository.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSampleScheduler, VideoScopesPanel } from "../components/editor/video-scopes-panel";
import { DEFAULT_COLOR_ADJUSTMENTS } from "../lib/editor-context";
import type { VideoProject } from "../lib/editor-context";
import { computeVideoScopes } from "../lib/video-scopes";
import { sampleVideoScopesAtTime } from "../lib/video-scopes-service";

const native = vi.hoisted(() => ({
  platform: { OS: "ios" },
  renderFrameVersion: 1,
  capabilities: ["look.lut33"] as string[],
  renderFrame: vi.fn(),
  cancelFrame: vi.fn(),
  read: vi.fn(),
  remove: vi.fn(),
}));

// Host stand-ins so the panel can be rendered to static markup under Node.
const element = vi.hoisted(() => ({ create: null as unknown as (...args: any[]) => any }));
const host = vi.hoisted(() => (tag: string) =>
  ({ children, testID, accessibilityRole, accessibilityLabel, accessibilityState, style }: Record<string, any>) => {
    const resolved = typeof style === "function" ? style({ pressed: false }) : style;
    const flat = Object.assign({}, ...[resolved].flat(3).filter(Boolean));
    return element.create(tag, {
      "data-testid": testID,
      role: accessibilityRole,
      "aria-label": accessibilityLabel,
      "aria-selected": accessibilityState?.selected,
      "aria-expanded": accessibilityState?.expanded,
      "data-min-height": flat.minHeight ?? flat.height,
    }, children);
  });
element.create = React.createElement;
// vitest compiles the component's JSX with the classic runtime, which expects a global React.
vi.stubGlobal("React", React);

vi.mock("react-native", () => ({
  Platform: native.platform,
  View: host("div"),
  Text: host("span"),
  Pressable: host("button"),
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock("react-native-svg", () => ({
  default: host("svg"), G: host("g"), Line: host("line"), Path: host("path"), Rect: host("rect"), Text: host("text"),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("@/components/ui/icon-symbol", () => ({ IconSymbol: () => null }));
vi.mock("@/lib/editor-layout", () => vi.importActual("../lib/editor-layout"));
vi.mock("@/lib/video-scopes-service", () => vi.importActual("../lib/video-scopes-service"));
vi.mock("../modules/native-export", () => ({ default: native }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache/" },
  File: class {
    uri: string;
    exists = true;
    constructor(parent: string, name = "") {
      this.uri = parent + name;
    }
    bytes() {
      return native.read(this.uri);
    }
    delete() {
      native.remove(this.uri);
    }
  },
}));

type Rgb = readonly [number, number, number];

function image(width: number, height: number, pixel: (x: number, y: number) => Rgb): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set([...pixel(x, y), 255], (y * width + x) * 4);
  }
  return rgba;
}

const solid = (rgb: Rgb, width = 16, height = 16) => computeVideoScopes(image(width, height, () => rgb), width, height);

describe("computeVideoScopes", () => {
  it("reads pure black as 0 IRE and fully crushed", () => {
    const { stats, histogram, waveform } = solid([0, 0, 0]);
    expect(stats).toEqual({ avgLumaIre: 0, peakLumaIre: 0, minLumaIre: 0, highlightClipPct: 0, shadowCrushPct: 100, sampleCount: 256 });
    expect(histogram.luma[0]).toBe(1);
    expect(histogram.luma.slice(1).every((value) => value === 0)).toBe(true);
    expect(waveform.data[0].bins[0]).toBe(1);
  });

  it("reads pure white as exactly 100 IRE and fully clipped", () => {
    const { stats, histogram, waveform } = solid([255, 255, 255]);
    expect(stats).toMatchObject({ avgLumaIre: 100, peakLumaIre: 100, minLumaIre: 100, highlightClipPct: 100, shadowCrushPct: 0 });
    expect(histogram.luma.at(-1)).toBe(1);
    expect(waveform.data[0].bins.at(-1)).toBe(1);
  });

  it("places 50% gray at mid scale in every scope", () => {
    const { stats, histogram, parade } = solid([128, 128, 128]);
    expect(stats.avgLumaIre).toBeCloseTo((128 / 255) * 100, 6);
    expect(stats.highlightClipPct).toBe(0);
    expect(stats.shadowCrushPct).toBe(0);
    expect(histogram.r[32]).toBe(1);
    expect(parade.r[0].meanIre).toBeCloseTo(parade.b[0].meanIre, 6);
  });

  it.each([
    ["red", [255, 0, 0], "r", 21.26],
    ["green", [0, 255, 0], "g", 71.52],
    ["blue", [0, 0, 255], "b", 7.22],
  ] as const)("separates pure %s by channel and weights luma with BT.709", (_, rgb, channel, ire) => {
    const { stats, histogram, parade } = solid(rgb);
    expect(stats.avgLumaIre).toBeCloseTo(ire, 4);
    expect(stats.highlightClipPct).toBe(100);
    for (const key of ["r", "g", "b"] as const) {
      expect(parade[key][0].meanIre).toBeCloseTo(key === channel ? 100 : 0, 6);
      expect(histogram[key].at(key === channel ? -1 : 0)).toBe(1);
    }
  });

  it("maps a horizontal gradient to rising waveform columns", () => {
    const { waveform, parade } = computeVideoScopes(image(256, 4, (x) => [x, x, x]), 256, 4);
    const means = waveform.data.map((column) => column.meanIre);
    expect(waveform.columns).toBe(128);
    expect(parade.columns).toBe(64);
    expect(means.every((mean, i) => i === 0 || mean > means[i - 1])).toBe(true);
    expect(means[0]).toBeLessThan(1);
    expect(means.at(-1)).toBeGreaterThan(99);
  });

  it("spreads a vertical gradient over the full range of every column", () => {
    const { waveform, histogram } = computeVideoScopes(image(8, 256, (_, y) => [y, y, y]), 8, 256, { histogramBins: 16 });
    expect(waveform.columns).toBe(8);
    for (const column of waveform.data) {
      expect(column.minIre).toBe(0);
      expect(column.maxIre).toBe(100);
      expect(column.meanIre).toBeCloseTo(50, 6);
    }
    expect(histogram.bins).toBe(16);
    expect(histogram.luma).toEqual(Array(16).fill(1));
  });

  it("applies the clip and crush thresholds inclusively", () => {
    const pixels: Rgb[] = [[253, 0, 0], [252, 252, 252], [2, 2, 2], [3, 0, 0]];
    const { stats } = computeVideoScopes(image(4, 1, (x) => pixels[x]), 4, 1);
    expect(stats.highlightClipPct).toBe(25);
    expect(stats.shadowCrushPct).toBe(25);
  });

  it("subsamples large frames deterministically within the pixel budget", () => {
    const rgba = image(640, 360, (x, y) => [x % 256, y % 256, (x * y) % 256]);
    const first = computeVideoScopes(rgba, 640, 360, { maxSamplePixels: 1000 });
    expect(first.stats.sampleCount).toBeLessThanOrEqual(1000);
    expect(first.stats.sampleCount).toBeGreaterThan(900);
    expect(computeVideoScopes(new Uint8ClampedArray(rgba), 640, 360, { maxSamplePixels: 1000 })).toEqual(first);
    expect(first.waveform.data).toHaveLength(first.waveform.columns);
  });

  it.each([
    [0, 4], [4, 0], [-4, 4], [Number.NaN, 4], [4, Number.POSITIVE_INFINITY], [0.5, 4], [1e12, 1e12],
  ])("returns a zeroed result for %s x %s", (width, height) => {
    const result = computeVideoScopes(new Uint8Array(64), width, height);
    expect(result.stats).toEqual({ avgLumaIre: 0, peakLumaIre: 0, minLumaIre: 0, highlightClipPct: 0, shadowCrushPct: 0, sampleCount: 0 });
    expect(result.histogram.luma).toEqual(Array(64).fill(0));
    expect(result.waveform.data).toHaveLength(128);
    expect(result.parade.g[0].bins.every((value) => value === 0)).toBe(true);
  });

  it("uses only the complete rows of a truncated buffer", () => {
    const rgba = image(4, 4, (_, y) => (y < 2 ? [255, 255, 255] : [0, 0, 0])).subarray(0, 4 * 4 * 2 + 7);
    expect(computeVideoScopes(rgba, 4, 4).stats).toMatchObject({ sampleCount: 8, avgLumaIre: 100 });
    expect(computeVideoScopes(new Uint8Array(3), 4, 4).stats.sampleCount).toBe(0);
  });

  it("falls back to defaults for non-finite options", () => {
    const result = computeVideoScopes(image(300, 300, () => [9, 9, 9]), 300, 300, {
      histogramBins: Number.NaN, waveformRows: -1, waveformColumns: 0, maxSamplePixels: Number.POSITIVE_INFINITY,
    });
    expect(result.histogram.bins).toBe(64);
    expect(result.waveform).toMatchObject({ columns: 128, rows: 50 });
    expect(result.stats.sampleCount).toBeLessThanOrEqual(65_536);
  });
});

const project: VideoProject = {
  id: "p", title: "Test", videoUri: "file:///video.mp4", thumbnailUri: null,
  duration: 4, createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 4,
  filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
};
/** 1x1 RGB PNG. */
const tinyPng = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC", "base64"));
const brighter = { ...DEFAULT_COLOR_ADJUSTMENTS, brightness: 50 };

const domVideo = (overrides: Record<string, unknown> = {}) => ({
  currentSrc: project.videoUri, src: "", currentTime: 0, seeking: false, readyState: 4,
  videoWidth: 32, videoHeight: 18, ...overrides,
});

/** A DOM whose canvas reads flat gray, plus the detached `<video>` the service may create. */
function stubDom(videos: unknown[], detached: Record<string, unknown> | null = null) {
  const context = {
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(image(32, 18, () => [100, 100, 100])) })),
  };
  const querySelectorAll = vi.fn(() => videos);
  vi.stubGlobal("document", {
    querySelectorAll,
    createElement: (tag: string) => {
      if (tag !== "video") return { getContext: () => context };
      if (!detached) throw new Error("no detached video");
      return detached;
    },
  });
  return { context, querySelectorAll };
}

describe("sampleVideoScopesAtTime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    native.platform.OS = "ios";
    native.capabilities = ["look.lut33"];
    native.read.mockResolvedValue(tinyPng);
    native.renderFrame.mockImplementation(async (_json: string, frameIndex: number, uri: string) => ({ uri, frameIndex, width: 1, height: 1 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal("React", React);
  });

  it("renders one small graded frame and deletes the temporary PNG", async () => {
    const result = await sampleVideoScopesAtTime({ project, timeSec: 1, colorAdjustments: brighter });
    expect(result).toMatchObject({ ok: true, scopes: { stats: { sampleCount: 1 } } });
    const [json, frameIndex, uri] = native.renderFrame.mock.calls[0];
    const plan = JSON.parse(json);
    expect(plan.output).toMatchObject({ width: 320, height: 180 });
    expect(plan.requires).toContain("look.lut33");
    expect(frameIndex).toBe(30);
    expect(native.remove).toHaveBeenCalledWith(uri);
    expect(project.colorAdjustments).toBeUndefined();
  });

  it("deletes the temporary PNG when decoding fails", async () => {
    native.read.mockResolvedValue(new Uint8Array([1, 2, 3]));
    expect(await sampleVideoScopesAtTime({ project, timeSec: 0 })).toEqual({ ok: false, reason: "failed" });
    expect(native.remove).toHaveBeenCalledTimes(1);
  });

  it("retries while the shared native renderer is busy", async () => {
    native.renderFrame.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "E_BUSY" }));
    expect(await sampleVideoScopesAtTime({ project, timeSec: 0 })).toMatchObject({ ok: true });
    expect(native.renderFrame).toHaveBeenCalledTimes(2);
  });

  it("cancels the native request on abort and cleans up", async () => {
    const controller = new AbortController();
    native.renderFrame.mockImplementation(async (_json: string, frameIndex: number, uri: string) => {
      controller.abort();
      await Promise.resolve();
      return { uri, frameIndex, width: 1, height: 1 };
    });
    expect(await sampleVideoScopesAtTime({ project, timeSec: 0, signal: controller.signal })).toEqual({ ok: false, reason: "aborted" });
    expect(native.cancelFrame).toHaveBeenCalledTimes(1);
    expect(native.remove).toHaveBeenCalledTimes(1);
  });

  it("reports unsupported plans, missing media and missing runtimes without throwing", async () => {
    native.capabilities = [];
    expect(await sampleVideoScopesAtTime({ project, timeSec: 0, colorAdjustments: brighter })).toEqual({ ok: false, reason: "unsupported" });
    expect(await sampleVideoScopesAtTime({ project: { ...project, videoUri: "", duration: 0, trimEnd: 0 }, timeSec: 0 }))
      .toEqual({ ok: false, reason: "empty" });
    expect(await sampleVideoScopesAtTime({ project, timeSec: Number.NaN })).toEqual({ ok: false, reason: "empty" });
    native.platform.OS = "web";
    expect(await sampleVideoScopesAtTime({ project, timeSec: 0 })).toEqual({ ok: false, reason: "unavailable" });
    expect(native.renderFrame).not.toHaveBeenCalled();
  });

  it("applies the colour adjustments to the captured web video frame", async () => {
    native.platform.OS = "web";
    const context = {
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(image(32, 18, () => [100, 100, 100])) })),
    };
    vi.stubGlobal("document", {
      querySelectorAll: () => [domVideo()],
      createElement: () => ({ getContext: () => context }),
    });
    const plain = await sampleVideoScopesAtTime({ project, timeSec: 0 });
    const graded = await sampleVideoScopesAtTime({ project, timeSec: 0, colorAdjustments: brighter });
    if (!plain.ok || !graded.ok) throw new Error("web sampling failed");
    expect(plain.scopes.stats.avgLumaIre).toBeCloseTo((100 / 255) * 100, 4);
    expect(graded.scopes.stats.avgLumaIre).toBeGreaterThan(plain.scopes.stats.avgLumaIre + 5);
  });

  it.each([
    ["no source", { videoUri: "" }, 0],
    ["zero duration", { duration: 0, trimEnd: 0 }, 0],
    ["non-finite time", {}, Number.POSITIVE_INFINITY],
  ])("reports an empty web project (%s) without reading a leftover DOM video", async (_, patch, timeSec) => {
    native.platform.OS = "web";
    const { context, querySelectorAll } = stubDom([domVideo()]);
    expect(await sampleVideoScopesAtTime({ project: { ...project, ...patch }, timeSec })).toEqual({ ok: false, reason: "empty" });
    expect(querySelectorAll).not.toHaveBeenCalled();
    expect(context.drawImage).not.toHaveBeenCalled();
  });

  it("picks the DOM video that shows the requested source and time", async () => {
    native.platform.OS = "web";
    const match = domVideo({ currentTime: 2.1 });
    const { context } = stubDom([domVideo({ currentSrc: "file:///other.mp4", currentTime: 2 }), domVideo(), match]);
    expect(await sampleVideoScopesAtTime({ project, timeSec: 2 })).toMatchObject({ ok: true });
    expect(context.drawImage.mock.calls[0][0]).toBe(match);
  });

  it("picks the matching DOM video closest to the requested time, not the first one", async () => {
    native.platform.OS = "web";
    const closest = domVideo({ currentTime: 2 });
    const { context } = stubDom([domVideo({ currentTime: 1.8 }), closest]);
    expect(await sampleVideoScopesAtTime({ project, timeSec: 2 })).toMatchObject({ ok: true });
    expect(context.drawImage.mock.calls[0][0]).toBe(closest);
  });

  it("reads a reversed clip at the same forward source time as native", async () => {
    native.platform.OS = "web";
    const removeAttribute = vi.fn();
    const detached = domVideo({ load: vi.fn(), removeAttribute });
    stubDom([], detached);
    const reversed: VideoProject = {
      ...project,
      tracks: [{
        id: "v", type: "video", label: "V", isMuted: false, isSolo: false, volume: 1, color: "#000",
        clips: [{
          id: "c", sourceUri: project.videoUri, name: "c", duration: 4, trimStart: 0, trimEnd: 4,
          timelineOffset: 0, speed: 1, volume: 1, isReversed: true,
        }],
      }],
    };
    expect(await sampleVideoScopesAtTime({ project: reversed, timeSec: 1 })).toMatchObject({ ok: true });
    expect(detached.currentTime).toBeCloseTo(1, 6);

    native.platform.OS = "ios";
    expect(await sampleVideoScopesAtTime({ project: reversed, timeSec: 1 })).toMatchObject({ ok: true });
    const plan = JSON.parse(native.renderFrame.mock.calls[0][0]);
    const segment = plan.videoLayers[0].segments[0];
    // Native omits reverse, so the plan plays the clip forward: timeline 1s reads source 1s.
    expect(segment.kind).not.toBe("reversed");
    expect(segment.sourceIn + (1 - segment.start) * segment.speed).toBeCloseTo(1, 6);
  });

  it("seeks a detached video when every DOM video has the wrong source or time", async () => {
    native.platform.OS = "web";
    const removeAttribute = vi.fn();
    const detached = domVideo({ load: vi.fn(), removeAttribute });
    const mismatched = [domVideo({ currentSrc: "file:///other.mp4", currentTime: 2 }), domVideo()];
    const { context } = stubDom(mismatched, detached);
    expect(await sampleVideoScopesAtTime({ project, timeSec: 2 })).toMatchObject({ ok: true });
    expect(detached).toMatchObject({ src: project.videoUri, currentTime: 2 });
    expect(context.drawImage.mock.calls[0][0]).toBe(detached);
    expect(removeAttribute).toHaveBeenCalledWith("src");

    const without = stubDom(mismatched);
    expect(await sampleVideoScopesAtTime({ project, timeSec: 2 })).toEqual({ ok: false, reason: "unavailable" });
    expect(without.context.drawImage).not.toHaveBeenCalled();
  });

  it("applies a [0, duration) adjustment layer at timeSec === duration on web", async () => {
    native.platform.OS = "web";
    stubDom([domVideo({ currentTime: 4 })]);
    const layered: VideoProject = {
      ...project,
      adjustmentLayers: [{
        id: "a", label: "A", startTime: 0, endTime: 4, isVisible: true, filter: null, colorAdjustments: brighter,
      }],
    };
    const plain = await sampleVideoScopesAtTime({ project, timeSec: 4 });
    const graded = await sampleVideoScopesAtTime({ project: layered, timeSec: 4 });
    if (!plain.ok || !graded.ok) throw new Error("web sampling failed");
    expect(graded.scopes.stats.avgLumaIre).toBeGreaterThan(plain.scopes.stats.avgLumaIre + 5);
  });
});

/** Longer than the debounce window. */
const SETTLE_MS = 500;

describe("createSampleScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const result = { ok: false, reason: "empty" } as const;
  const harness = (durationMs = 0) => {
    const sample = vi.fn((_options: { timeSec: number; signal?: AbortSignal }) =>
      new Promise<typeof result>((resolve) => setTimeout(() => resolve(result), durationMs)));
    const onResult = vi.fn();
    const scheduler = createSampleScheduler(() => undefined, onResult, sample);
    const times = () => sample.mock.calls.map(([options]) => options.timeSec);
    const play = async (ticks: number) => {
      for (let i = 0; i < ticks; i++) {
        scheduler.request({ project, timeSec: i });
        await vi.advanceTimersByTimeAsync(100);
      }
    };
    return { sample, onResult, scheduler, times, play };
  };

  it("keeps sampling during 100ms playback ticks and samples the last one after they stop", async () => {
    const { onResult, times, play } = harness();
    await play(20);
    expect(onResult.mock.calls.length).toBeGreaterThanOrEqual(3);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(times().at(-1)).toBe(19);
  });

  it("debounces a single change by 250ms", async () => {
    const { sample, scheduler } = harness();
    scheduler.request({ project, timeSec: 0 });
    await vi.advanceTimersByTimeAsync(249);
    expect(sample).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sample).toHaveBeenCalledTimes(1);
  });

  it("never overlaps or aborts a slow sample while new requests arrive", async () => {
    const { sample, onResult, times, play } = harness(1000);
    await play(12);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(sample.mock.calls[0][0].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(onResult).toHaveBeenCalledTimes(2);
    expect(times().at(-1)).toBe(11);
  });

  it("recovers from a rejected sample and keeps sampling", async () => {
    const sample = vi.fn(async (_options: { timeSec: number; signal?: AbortSignal }) => result);
    sample.mockRejectedValueOnce(new Error("boom"));
    const onResult = vi.fn();
    const scheduler = createSampleScheduler(() => undefined, onResult, sample);
    scheduler.request({ project, timeSec: 0 });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(onResult).toHaveBeenLastCalledWith({ ok: false, reason: "failed" });
    scheduler.request({ project, timeSec: 1 });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(sample.mock.calls.map(([options]) => options.timeSec)).toEqual([0, 1]);
    expect(onResult).toHaveBeenLastCalledWith(result);
    scheduler.dispose();
  });

  it("aborts the in-flight sample and clears the timers on dispose", async () => {
    const { sample, onResult, scheduler, play } = harness(1000);
    await play(6);
    scheduler.dispose();
    expect(sample.mock.calls[0][0].signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(onResult).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("VideoScopesPanel", () => {
  const colors = { primary: "#6C5CE7" } as never;
  const markup = renderToStaticMarkup(React.createElement(VideoScopesPanel, { colors, project }));
  const tag = (testID: string) => markup.match(new RegExp(`<[^>]*data-testid="${testID}"[^>]*>`))?.[0] ?? "";

  it("starts expanded with the histogram selected and every test ID present", () => {
    for (const id of ["video-scopes-toggle", "scope-refresh-btn", "scope-stats-bar", "scope-plot"]) expect(tag(id)).not.toBe("");
    expect(tag("video-scopes-toggle")).toContain('aria-expanded="true"');
    expect(tag("scope-mode-histogram")).toContain('aria-selected="true"');
    expect(tag("scope-mode-waveform")).toContain('aria-selected="false"');
    expect(tag("scope-mode-parade")).toContain('aria-selected="false"');
    for (const label of ["ビデオスコープ", "ヒストグラム", "波形", "パレード", "平均", "白飛び", "黒潰れ"]) expect(markup).toContain(label);
  });

  it("gives every control a role, a label and a 44pt height", () => {
    for (const id of ["video-scopes-toggle", "scope-refresh-btn", "scope-mode-histogram", "scope-mode-waveform", "scope-mode-parade"]) {
      expect(tag(id)).toMatch(/role="(button|tab)"/);
      expect(tag(id)).toContain("aria-label=");
      expect(Number(tag(id).match(/data-min-height="(\d+)"/)?.[1])).toBeGreaterThanOrEqual(44);
    }
  });

  it("is fed the project and playhead from the colour panel wiring", () => {
    const source = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
    expect(source("components/editor/editor-tool-panels.tsx")).toContain("project={project} currentTime={currentPlaybackTime}");
    expect(source("components/editor/look-panels.tsx"))
      .toContain("<VideoScopesPanel colors={colors} project={project} currentTime={currentTime} colorAdjustments={colorAdj} />");
  });
});
