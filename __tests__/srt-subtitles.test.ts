import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCaptionOverlays } from "../lib/auto-captions";
import type { TextOverlay } from "../lib/editor-context";
import {
  exportSubtitleFile, formatSrtTimestamp, formatVttTimestamp, MAX_SUBTITLE_CUES, MAX_SUBTITLE_FILE_BYTES,
  parseSubtitles, pickSubtitleFile, serializeSubtitles, SubtitleExportError,
} from "../lib/srt-subtitles";

const cue = (text: string, startTime = 0, endTime = 1): TextOverlay => ({
  ...buildCaptionOverlays([{ start: 0, end: 1, text: "例" }])[0], text, startTime, endTime,
});
const block = "00:00:00,123 --> 00:00:02,456\n字幕";

describe("subtitle timestamps", () => {
  it.each([
    [0, "00:00:00,000"], [-1, "00:00:00,000"], [1.002, "00:00:01,002"],
    [59.9999, "00:01:00,000"], [3599.9999, "01:00:00,000"], [3723.456, "01:02:03,456"],
  ] as const)("formats %s seconds", (seconds, expected) => {
    expect(formatSrtTimestamp(seconds)).toBe(expected);
    expect(formatVttTimestamp(seconds)).toBe(expected.replace(",", "."));
  });
});

describe("serializeSubtitles", () => {
  it("orders by both times, preserves ties and removes invalid or empty cues", () => {
    const items = [cue("D", 1, 2), cue("C", 0, 2), cue("A"), cue("B"), cue("  "), cue("X", 1, 1),
      cue("X", 2, 1), cue("X", NaN), cue("X", -Infinity), cue("X", 0, Infinity), cue("X", 0, 0.0001)];
    expect(serializeSubtitles(items, "srt")).toBe([
      "1\n00:00:00,000 --> 00:00:01,000\nA", "2\n00:00:00,000 --> 00:00:01,000\nB",
      "3\n00:00:00,000 --> 00:00:02,000\nC", "4\n00:00:01,000 --> 00:00:02,000\nD",
    ].join("\n\n") + "\n");
    expect(items[0].text).toBe("D");
  });

  it("normalizes multiline bodies and supplies legacy timing", () => {
    const legacy = { text: "一\r\n \r\n二\n\n三" } as TextOverlay;
    expect(serializeSubtitles([legacy], "vtt", 5)).toBe("WEBVTT\n\n00:00:00.000 --> 00:00:05.000\n一\n二\n三\n");
    expect(serializeSubtitles([legacy], "srt")).toContain("00:00:03,000");
    expect(serializeSubtitles([legacy], "srt", 0)).toContain("00:00:00,500");
  });
});

describe("parseSubtitles", () => {
  it("reads indexed and unindexed SRT with BOM, CRLF and default styling", () => {
    let id = 0;
    const result = parseSubtitles("\uFEFF1\r\n00:00:00,123 --> 00:00:02,456\r\n<i>字幕</i>\r\n\r\n00:00:03.000 --> 00:00:04.000\r\n次", {
      createId: () => String(++id),
    });
    expect(result).toMatchObject({ ok: true, format: "srt", warnings: [], overlays: [
      { id: "1", startTime: 0.123, endTime: 2.456, text: "字幕", x: 10, y: 82, fontSize: 28, color: "#FFFFFF", rotation: 0, isCaption: true },
      { id: "2", text: "次" },
    ] });
  });

  it("skips WebVTT metadata, strips tags and settings, and reads either time form", () => {
    const result = parseSubtitles([
      "WEBVTT", "NOTE comment\nignored", "STYLE\n::cue { color: red }", "REGION\nid:r",
      "intro\n00:01.000 --> 00:03.100 align:start position:10%\n<c.red><b>A</b></c> <u>B</u>",
      "01:01:02.003 --> 01:01:03.000\n次",
    ].join("\n\n"));
    expect(result).toMatchObject({ ok: true, format: "vtt", warnings: [], overlays: [
      { startTime: 1, endTime: 3.1, text: "A B" }, { startTime: 3662.003, endTime: 3663 },
    ] });
  });

  it("warns about malformed and out-of-range cues while clipping crossing cues", () => {
    const result = parseSubtitles(block + "\n\nbroken\n\n00:00:03,000 --> 00:00:04,000\n次", { maxDurationSec: 1 });
    expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("1 件"), expect.stringContaining("1 件")],
      overlays: [{ endTime: 1 }] });
  });

  it.each(["", " \r\n", "WEBVTT\n\nNOTE empty", "bad", "00:00:02,000 --> 00:00:01,000\n逆"])("rejects invalid input %s", (input) => {
    expect(parseSubtitles(input)).toMatchObject({ ok: false, error: expect.stringContaining("字幕") });
  });

  it("enforces the UTF-8 byte limit", () => {
    expect(parseSubtitles(block + "字".repeat(Math.ceil(MAX_SUBTITLE_FILE_BYTES / 3)))).toMatchObject({ ok: false, error: expect.stringContaining("2MB") });
  });

  it("caps cue count and generates distinct IDs", () => {
    const result = parseSubtitles(Array(MAX_SUBTITLE_CUES + 1).fill(block).join("\n\n"));
    if (!result.ok) throw new Error(result.error);
    expect(result.warnings.join()).toContain(String(MAX_SUBTITLE_CUES));
    expect(result.overlays).toHaveLength(MAX_SUBTITLE_CUES);
    expect(new Set(result.overlays.map(({ id }) => id)).size).toBe(MAX_SUBTITLE_CUES);
  });

  it.each(["srt", "vtt"] as const)("round-trips %s text and milliseconds", (format) => {
    const text = "日本語 <b> & -->\n二行目";
    const items = [cue(text, 0.123, 61.456), cue("次", 62, 65)];
    expect(parseSubtitles(serializeSubtitles(items, format))).toMatchObject({
      ok: true, format, warnings: [], overlays: items.map(({ text, startTime, endTime }) => ({ text, startTime, endTime })),
    });
  });
});

it.each(["srt", "vtt"] as const)("exports a safe %s filename and counts only valid cues", async (format) => {
  const project = { title: "a/b", duration: 2, textOverlays: [cue("A --> B"), cue(" ")] };
  await expect(exportSubtitleFile(project, format)).resolves.toEqual({ filename: `a_b.${format}`, cueCount: 1 });
  await expect(exportSubtitleFile({ ...project, textOverlays: [] }, format)).rejects.toThrow(SubtitleExportError);
});

const native = vi.hoisted(() => ({ pick: vi.fn(), read: vi.fn(), write: vi.fn(), share: vi.fn() }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: native.pick }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  Directory: class { create = vi.fn(); },
  File: class {
    uri = "file:///cache/test.srt";
    size = 100;
    create = vi.fn();
    text = native.read;
    write = native.write;
  },
}));
vi.mock("expo-sharing", () => ({ isAvailableAsync: async () => true, shareAsync: native.share }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("subtitle file actions", () => {
  it("uses the Web accept list, cleans up on cancellation and rejects oversized files before reading", async () => {
    const input = Object.assign(new EventTarget(), {
      style: {}, accept: "", remove: vi.fn(), click: vi.fn(),
      files: [{ size: MAX_SUBTITLE_FILE_BYTES + 1, text: vi.fn() }],
    });
    vi.stubGlobal("document", { body: { appendChild: vi.fn() }, createElement: () => input });
    const canceled = pickSubtitleFile();
    expect(input.accept).toBe(".srt,.vtt,text/plain,text/vtt");
    input.dispatchEvent(new Event("cancel"));
    await expect(canceled).resolves.toBeNull();
    expect(input.remove).toHaveBeenCalledOnce();
    const oversized = pickSubtitleFile();
    input.dispatchEvent(new Event("change"));
    await expect(oversized).rejects.toThrow("2MB");
    expect(input.files[0].text).not.toHaveBeenCalled();
  });

  it("reads native cache files and shares serialized subtitles", async () => {
    vi.stubEnv("EXPO_OS", "ios");
    native.pick.mockResolvedValue({ canceled: false, assets: [{ uri: "file:///cache/test.srt" }] });
    native.read.mockResolvedValue(block);
    await expect(pickSubtitleFile()).resolves.toBe(block);
    expect(native.pick).toHaveBeenCalledWith({ type: "*/*", copyToCacheDirectory: true, multiple: false });
    await exportSubtitleFile({ title: "test", duration: 3, textOverlays: [cue("字幕", 0.123, 2.456)] }, "srt");
    expect(native.write).toHaveBeenCalledWith(`1\n${block}\n`);
    expect(native.share).toHaveBeenCalledWith("file:///cache/test.srt", { dialogTitle: "test.srt", mimeType: "application/x-subrip" });
  });
});
