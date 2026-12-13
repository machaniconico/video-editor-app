import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";
import { resolveOutputSize } from "../lib/render-plan/size";

const high: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const uhd: ExportSettings = { ...high, quality: "uhd" };

function project(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "UHD fixture",
    videoUri: "file:///source.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
    trimStart: 0,
    trimEnd: 10,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [],
    ...overrides,
  };
}

describe("4K UHD 書き出し設定", () => {
  it.each([
    ["16:9", 3840, 2160],
    ["9:16", 2160, 3840],
    ["1:1", 2160, 2160],
    ["4:5", 2160, 2700],
    ["4:3", 2880, 2160],
    ["21:9", 3840, 1646],
    ["unknown", 3840, 2160],
    [undefined, 3840, 2160],
  ] as const)("アスペクト比 %s は %i×%i で出力する", (aspectRatio, width, height) => {
    const { output } = buildRenderPlan(project({ aspectRatio: aspectRatio as VideoProject["aspectRatio"] }), uhd);
    expect(output).toMatchObject({ width, height, videoBitrate: 32_000_000, audioBitrate: 192_000 });
  });

  it.each([
    ["h264", 24, "h264"],
    ["h264", 30, "h264"],
    ["h264", 60, "h264"],
    ["h265", 24, "hevc"],
    ["h265", 30, "hevc"],
    ["h265", 60, "hevc"],
  ] as const)("%s / %ifps の指定を維持する", (codec, fps, videoCodec) => {
    const plan = buildRenderPlan(project(), { quality: "uhd", codec, fps });
    expect(plan.output).toMatchObject({ width: 3840, height: 2160, fps, videoCodec });
  });

  it("高品質との差は出力寸法と映像ビットレートだけで、version と requires を増やさない", () => {
    const input = project();
    const base = buildRenderPlan(input, high);
    expect(buildRenderPlan(input, uhd)).toEqual({
      ...base,
      output: { ...base.output, width: 3840, height: 2160, videoBitrate: 32_000_000 },
    });
  });

  it.each([
    ["high", "16:9", 1920, 1080, 8_000_000, 192_000],
    ["high", "9:16", 1080, 1920, 8_000_000, 192_000],
    ["high", "21:9", 1920, 822, 8_000_000, 192_000],
    ["medium", "16:9", 1280, 720, 4_000_000, 128_000],
    ["medium", "9:16", 720, 1280, 4_000_000, 128_000],
    ["medium", "21:9", 1280, 548, 4_000_000, 128_000],
    ["low", "16:9", 854, 480, 2_000_000, 96_000],
    ["low", "9:16", 480, 854, 2_000_000, 96_000],
    ["low", "21:9", 854, 366, 2_000_000, 96_000],
  ] as const)("既存の %s / %s は変わらない", (quality, aspectRatio, width, height, videoBitrate, audioBitrate) => {
    expect(resolveOutputSize(aspectRatio, quality)).toEqual({ width, height, videoBitrate, audioBitrate });
  });
});
