import { describe, expect, it, vi } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";
import { resolveCustomSize, resolveCustomSizeInput } from "../lib/render-plan/size";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const high: ExportSettings = { quality: "high", fps: 30, codec: "h264" };

function project(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "Custom size fixture",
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

const ratio = (value: string | undefined) => value as VideoProject["aspectRatio"];

describe("カスタム解像度の書き出し", () => {
  it.each([
    ["16:9", 960, 540],
    ["9:16", 540, 960],
    ["4:3", 1024, 768],
    ["1:1", 1000, 1000],
    ["4:5", 1000, 1250],
    ["21:9", 1000, 428],
    ["unknown", 960, 540],
    [undefined, 960, 540],
  ] as const)("アスペクト比 %s の幅 %i は高さ %i になる", (aspectRatio, width, height) => {
    const { output } = buildRenderPlan(project({ aspectRatio: ratio(aspectRatio) }), { ...high, customWidth: width });
    expect(output).toMatchObject({ width, height });
  });

  it.each([
    ["uhd", 32_000_000, 192_000],
    ["high", 8_000_000, 192_000],
    ["medium", 4_000_000, 128_000],
    ["low", 2_000_000, 96_000],
  ] as const)("%s のビットレート、FPS、コーデックを維持して寸法だけを変える", (quality, videoBitrate, audioBitrate) => {
    const settings: ExportSettings = { quality, fps: 60, codec: "h265" };
    const base = buildRenderPlan(project(), settings);
    const custom = buildRenderPlan(project(), { ...settings, customWidth: 960 });
    expect(custom).toEqual({ ...base, output: { ...base.output, width: 960, height: 540 } });
    expect(custom.output).toMatchObject({ videoBitrate, audioBitrate, fps: 60, videoCodec: "hevc" });
  });

  it("customWidth がない場合と undefined の場合は同じプランになる", () => {
    expect(JSON.stringify(buildRenderPlan(project(), { ...high, customWidth: undefined })))
      .toBe(JSON.stringify(buildRenderPlan(project(), high)));
  });

  it("テキストはカスタム幅に合わせて拡大する", () => {
    const input = project({
      textOverlays: [{ id: "t", text: "文字", fontSize: 24, x: 50, y: 50, startTime: 0, endTime: 10 }] as VideoProject["textOverlays"],
    });
    const plan = buildRenderPlan(input, { ...high, customWidth: 960, previewWidth: 320 });
    expect(plan.texts[0]).toMatchObject({ x: 480, y: 270, fontSizePx: 72 });
  });

  it.each([
    ["16:9", 3840, 2160],
    ["9:16", 2160, 3840],
    ["1:1", 2160, 2160],
    ["4:5", 2160, 2700],
    ["4:3", 2880, 2160],
    ["21:9", 3840, 1646],
  ] as const)("%s は 4K UHD の %i×%i まで指定できる", (aspectRatio, width, height) => {
    expect(resolveCustomSize(aspectRatio, width)).toEqual({ issue: null, width, height });
    expect(resolveCustomSize(aspectRatio, width + 2)).toEqual({ issue: "tooLarge" });
  });

  it.each([
    ["", "empty"],
    [" ", "notDigits"],
    [" 960", "notDigits"],
    ["960\n", "notDigits"],
    ["abc", "notDigits"],
    ["-960", "notDigits"],
    ["+960", "notDigits"],
    ["960.0", "notDigits"],
    ["9e2", "notDigits"],
    ["0x3C0", "notDigits"],
    ["９６０", "notDigits"],
    ["0", "tooSmall"],
    ["961", "odd"],
    ["3842", "tooLarge"],
    ["9".repeat(400), "tooLarge"],
  ] as const)("入力 %j は %s として扱う", (text, issue) => {
    expect(resolveCustomSizeInput("16:9", text)).toEqual({ issue });
  });

  it("算出した高さが 2 未満なら指定できない", () => {
    expect(resolveCustomSize("21:9", 2)).toEqual({ issue: "tooSmall" });
    expect(resolveCustomSize("1:1", 2)).toEqual({ issue: null, width: 2, height: 2 });
  });

  it.each([0, -2, 961, 960.5, 3842, NaN, Infinity])(
    "不正な customWidth %s はプリセット寸法に置き換えず失敗する",
    (customWidth) => {
      expect(() => buildRenderPlan(project(), { ...high, customWidth })).toThrow(RangeError);
    },
  );
});
