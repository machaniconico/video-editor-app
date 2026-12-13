import { afterEach, describe, expect, it, vi } from "vitest";
import { generateEdl } from "../lib/export-edl";
import { exportInterchangeFile, InterchangeExportError } from "../lib/export-interchange";
import { clip, project, track } from "./fixtures/interchange";

const native = vi.hoisted(() => ({
  createDirectory: vi.fn(),
  createFile: vi.fn(),
  write: vi.fn(),
  canShare: vi.fn(),
  share: vi.fn(),
}));

vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  Directory: class {
    uri: string;
    constructor(cache: string, name: string) { this.uri = `${cache}/${name}`; }
    create = native.createDirectory;
  },
  File: class {
    uri: string;
    constructor(directory: { uri: string }, filename: string) { this.uri = `${directory.uri}/${filename}`; }
    create = native.createFile;
    write = native.write;
  },
}));
vi.mock("expo-sharing", () => ({ isAvailableAsync: native.canShare, shareAsync: native.share }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const rows = (edl: string) => edl.split("\r\n").filter((line) => /^\d{3} /.test(line))
  .map((line) => line.trim().split(/ +/).join(" "));

describe("generateEdl", () => {
  it("sorts record offsets, retains gaps, and exports one video layer and audible audio layers", () => {
    const result = generateEdl(project({
      tracks: [
        track("video", [clip("Scene 001 — 東京.mov", { timelineOffset: 4 }), clip("Scene 001.mov")]),
        track("audio", [clip("Voice.wav", { timelineOffset: 1 })]),
        track("bgm", [clip("Music.wav", { timelineOffset: 5 })]),
        track("video", [clip("Overlay.mp4")]),
        track("video", [clip("Hidden.mp4")], { isHidden: true }),
        track("audio", [clip("Muted.wav")], { isMuted: true }),
      ],
    }));
    expect(result).toMatch(/^TITLE: 編集テスト\r\nFCM: NON-DROP FRAME/);
    expect(rows(result)).toEqual([
      "001 SCENE001 B C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00",
      "002 VOICE A2 C 00:00:00:00 00:00:02:00 00:00:01:00 00:00:03:00",
      "003 SCENE003 B C 00:00:00:00 00:00:02:00 00:00:04:00 00:00:06:00",
      "004 MUSIC A3 C 00:00:00:00 00:00:02:00 00:00:05:00 00:00:07:00",
    ]);
    expect(result).toContain("* FROM CLIP NAME: Scene 001 — 東京.mov");
    expect(result.split("\r\n").filter((line) => line.startsWith("* SOURCE FILE:"))).toEqual([
      "* SOURCE FILE: file:///Scene 001.mov",
      "* SOURCE FILE: file:///Voice.wav",
      "* SOURCE FILE: file:///Scene 001 — 東京.mov",
      "* SOURCE FILE: file:///Music.wav",
    ]);
    expect(result).not.toMatch(/Overlay|Hidden|Muted|legacy/);
  });

  it("uses paired dissolve rows, signed M2 rates and frame-based locators", () => {
    const result = generateEdl(project({
      tracks: [track("video", [
        clip("A.mov"),
        clip("B.mov", { sourceUri: "file:///media/Original%20B.mov", timelineOffset: 2, trimStart: 1, trimEnd: 5, speed: 2, transition: { type: "fade", duration: 0.25 } }),
        clip("C.mov", { timelineOffset: 5, isReversed: true }),
      ])],
      markers: [{ id: "ending", time: 2.5, color: "#FF3B30", label: "切替\n位置" }],
    }), { fps: 24 });
    expect(rows(result).slice(1, 3)).toEqual([
      "002 A B C 00:00:02:00 00:00:02:00 00:00:02:00 00:00:02:00",
      "002 B B D 006 00:00:01:00 00:00:03:00 00:00:02:00 00:00:04:00",
    ]);
    expect(result).toContain("* TO CLIP NAME: B.mov");
    expect(result).toContain("* TO CLIP NAME: B.mov\r\n* SOURCE FILE: file:///media/Original%20B.mov\r\n");
    expect(result).toMatch(/M2 +B +48\.000 00:00:01:00/);
    expect(result).toMatch(/M2 +C +-24\.000 00:00:01:23/);
    expect(result).toContain("* LOC: 00:00:02:12 RED 切替 位置");
  });

  it("emits an outgoing M2 and steps one frame earlier for a reversed outgoing clip in a dissolve", () => {
    const result = generateEdl(project({ tracks: [track("video", [
      clip("A.mov", { trimStart: 5, trimEnd: 7, isReversed: true }),
      clip("B.mov", { timelineOffset: 2, transition: { type: "fade", duration: 1 } }),
    ])] }), { fps: 30 });
    const lines = result.split("\r\n");
    const cIndex = lines.findIndex((line) => /^002 +A +B +C /.test(line));
    expect(cIndex).toBeGreaterThan(-1);
    expect(lines[cIndex].trim().split(/ +/).join(" "))
      .toBe("002 A B C 00:00:04:29 00:00:04:29 00:00:02:00 00:00:02:00");
    expect(lines[cIndex + 1].trim().split(/ +/).join(" ")).toBe("M2 A -30.000 00:00:04:29");
    expect(lines[cIndex + 2].trim().split(/ +/).join(" ")).toMatch(/^002 B B D 030 /);
  });

  it("emits an outgoing M2 for a sped-up outgoing clip in a dissolve", () => {
    const result = generateEdl(project({ tracks: [track("video", [
      clip("A.mov", { speed: 2 }),
      clip("B.mov", { timelineOffset: 1, transition: { type: "fade", duration: 1 } }),
    ])] }), { fps: 30 });
    const lines = result.split("\r\n");
    const cIndex = lines.findIndex((line) => /^002 +A +B +C /.test(line));
    expect(cIndex).toBeGreaterThan(-1);
    expect(lines[cIndex].trim().split(/ +/).join(" "))
      .toBe("002 A B C 00:00:02:00 00:00:02:00 00:00:01:00 00:00:01:00");
    expect(lines[cIndex + 1].trim().split(/ +/).join(" ")).toBe("M2 A 60.000 00:00:02:00");
    expect(lines[cIndex + 2].trim().split(/ +/).join(" ")).toMatch(/^002 B B D 030 /);
  });

  it("dissolves on V only and cuts the audible incoming clip's audio on A when audibility differs", () => {
    const result = generateEdl(project({ tracks: [track("video", [
      clip("A.mov", { volume: 0 }),
      clip("B.mov", { timelineOffset: 2, transition: { type: "fade", duration: 1 } }),
    ])] }), { fps: 30 });
    expect(rows(result)).toEqual([
      "001 A V C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00",
      "002 A V C 00:00:02:00 00:00:02:00 00:00:02:00 00:00:02:00",
      "002 B V D 030 00:00:00:00 00:00:02:00 00:00:02:00 00:00:04:00",
      "003 B A C 00:00:00:00 00:00:02:00 00:00:02:00 00:00:04:00",
    ]);
    expect(rows(result).some((line) => /^002 A B /.test(line))).toBe(false);
  });

  it("dissolves out of a reversed clip that ends at the asset end using the handle before its source in", () => {
    const result = generateEdl(project({ tracks: [track("video", [
      clip("A.mov", { duration: 7, trimStart: 5, trimEnd: 7, isReversed: true }),
      clip("B.mov", { timelineOffset: 2, transition: { type: "fade", duration: 1 } }),
    ])] }), { fps: 30 });
    const lines = result.split("\r\n").map((line) => line.trim().split(/ +/).join(" "));
    const cIndex = lines.indexOf("002 A B C 00:00:04:29 00:00:04:29 00:00:02:00 00:00:02:00");
    expect(cIndex).toBeGreaterThan(-1);
    expect(lines[cIndex + 1]).toBe("M2 A -30.000 00:00:04:29");
    expect(lines[cIndex + 2]).toBe("002 B B D 030 00:00:00:00 00:00:02:00 00:00:02:00 00:00:04:00");
  });

  it("uses the full slow-motion handle of the outgoing clip", () => {
    const result = generateEdl(project({ tracks: [track("video", [
      clip("A.mov", { duration: 2.5, speed: 0.5 }),
      clip("B.mov", { timelineOffset: 4, transition: { type: "fade", duration: 1 } }),
    ])] }), { fps: 30 });
    expect(rows(result).slice(1)).toEqual([
      "002 A B C 00:00:02:00 00:00:02:00 00:00:04:00 00:00:04:00",
      "002 B B D 030 00:00:00:00 00:00:02:00 00:00:04:00 00:00:06:00",
    ]);
    expect(result).toMatch(/M2 +A +15\.000 00:00:02:00/);
  });

  it("keeps every overlapping clip of an audio track on separate audio channels", () => {
    const result = generateEdl(project({ tracks: [
      track("video", [clip("V.mov", { trimEnd: 6 })]),
      track("audio", [
        clip("One.wav", { trimEnd: 3 }),
        clip("Two.wav", { timelineOffset: 1 }),
        clip("Three.wav", { timelineOffset: 3 }),
        clip("Four.wav", { timelineOffset: 2, trimEnd: 1 }),
      ]),
    ] }), { fps: 30 });
    expect(rows(result)).toEqual([
      "001 V B C 00:00:00:00 00:00:06:00 00:00:00:00 00:00:06:00",
      "002 ONE A2 C 00:00:00:00 00:00:03:00 00:00:00:00 00:00:03:00",
      "003 TWO A3 C 00:00:00:00 00:00:02:00 00:00:01:00 00:00:03:00",
      "004 FOUR A4 C 00:00:00:00 00:00:01:00 00:00:02:00 00:00:03:00",
      "005 THREE A2 C 00:00:00:00 00:00:02:00 00:00:03:00 00:00:05:00",
    ]);
  });

  it("drops audio sub-lanes beyond the four EDL audio channels in track order", () => {
    const stacked = Array.from({ length: 5 }, (_, index) => clip(`L${index + 1}.wav`));
    const result = generateEdl(project({ videoUri: "", tracks: [track("audio", stacked)] }), { fps: 30 });
    expect(rows(result).map((row) => row.split(" ").slice(1, 3).join(" "))).toEqual([
      "L1 A", "L2 A2", "L3 A3", "L4 A4",
    ]);
  });

  it("exports only soloed audible audio tracks when any audio track is soloed", () => {
    // No legacy project video: only the audio track selection is under test here.
    const result = generateEdl(project({ videoUri: "", tracks: [
      track("audio", [clip("Plain.wav")]),
      track("bgm", [clip("Solo.wav", { timelineOffset: 1 })], { isSolo: true }),
      track("audio", [clip("MutedSolo.wav")], { isSolo: true, isMuted: true }),
    ] }));
    expect(rows(result)).toEqual(["001 SOLO A C 00:00:00:00 00:00:02:00 00:00:01:00 00:00:03:00"]);
    const mutedOnly = generateEdl(project({ videoUri: "", tracks: [
      track("audio", [clip("Plain.wav")]),
      track("audio", [clip("MutedSolo.wav")], { isSolo: true, isMuted: true }),
    ] }));
    expect(rows(mutedOnly)).toEqual(["001 PLAIN A C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00"]);
  });

  it("exports unsupported slide transitions as hard cuts", () => {
    const result = generateEdl(project({ tracks: [track("video", [
      clip("A.mov"),
      clip("B.mov", { timelineOffset: 2, transition: { type: "slide-left", duration: 5 } }),
    ])] }));
    expect(rows(result)).toEqual([
      "001 A B C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00",
      "002 B B C 00:00:00:00 00:00:02:00 00:00:02:00 00:00:04:00",
    ]);
  });

  it.each([
    { limit: "minimum duration", requested: 0.01, sourceLength: 10, frames: "003" },
    { limit: "maximum duration", requested: 5, sourceLength: 10, frames: "060" },
    { limit: "tail handle rounded down", requested: 5, sourceLength: 2.35, frames: "010" },
    { limit: "tail handle below the minimum", requested: 5, sourceLength: 2.09, frames: null },
    { limit: "no tail handle", requested: 5, sourceLength: 2, frames: null },
  ])("respects the $limit when dissolving at the cut", ({ requested, sourceLength, frames }) => {
    const result = generateEdl(project({ tracks: [track("video", [
      clip("A.mov", { duration: sourceLength }),
      clip("B.mov", { timelineOffset: 2, trimEnd: 4, transition: { type: "fade", duration: requested } }),
    ])] }));
    const incoming = "00:00:00:00 00:00:04:00 00:00:02:00 00:00:06:00";
    expect(rows(result).slice(1)).toEqual(frames ? [
      "002 A B C 00:00:02:00 00:00:02:00 00:00:02:00 00:00:02:00",
      `002 B B D ${frames} ${incoming}`,
    ] : [`002 B B C ${incoming}`]);
  });

  it.each([[24, "06"], [30, "08"], [60, "15"]])("writes a legacy trim on the %i fps grid", (fps, quarter) => {
    const result = generateEdl(project({ trimStart: 1.25, trimEnd: 3.25 }), { fps });
    expect(rows(result)).toEqual([`001 REEL1 B C 00:00:01:${quarter} 00:00:03:${quarter} 00:00:00:00 00:00:02:00`]);
  });

  it("keeps names on one line, preserves Unicode, and skips unusable clip ranges", () => {
    const result = generateEdl(project({
      tracks: [track("video", [
        clip("invalid", { trimEnd: NaN }),
        clip("negative", { trimEnd: -3 }),
        clip("empty", { trimStart: 1, trimEnd: 1 }),
        clip("no media", { sourceUri: "\u0000 " }),
        clip("素材🚀\r\n001\u0007\u2028NEW", { timelineOffset: NaN, trimStart: -4, speed: -2 }),
      ])],
    }), { fps: NaN, title: "短編\r\nFCM: 注入\u0000" });
    expect(result).toContain("TITLE: 短編 FCM: 注入\r\n");
    expect(result).toContain("* FROM CLIP NAME: 素材🚀 001 NEW");
    expect(rows(result)).toEqual(["001 001NEW B C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00"]);
    expect(result).not.toMatch(/\u0000|\u0007|\u2028|M2 /);
    expect(rows(generateEdl(project({ videoUri: "", duration: NaN })))).toEqual([]);
  });

  it("plays the default mirrored audio with the trimmed video clip on a combined V+A event", () => {
    const main = clip("main.mp4", { duration: 10, trimStart: 2, trimEnd: 4 });
    const mirror = clip("メイン音声", { sourceUri: main.sourceUri, duration: 10, trimEnd: 10 });
    const result = generateEdl(project({ tracks: [track("video", [main]), track("audio", [mirror])] }));
    expect(rows(result)).toEqual(["001 MAIN B C 00:00:02:00 00:00:04:00 00:00:00:00 00:00:02:00"]);
  });

  it("keeps dialogue on audio channel 1 and moves a separate BGM track to A2", () => {
    const result = generateEdl(project({ tracks: [track("video", [clip("dialogue.mp4")]), track("bgm", [clip("music.wav")])] }));
    expect(rows(result)).toEqual([
      "001 DIALOGUE B C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00",
      "002 MUSIC A2 C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00",
    ]);
  });

  it("drops non-soloed audio tracks when only a video track is soloed", () => {
    const result = generateEdl(project({ tracks: [
      track("video", [clip("V.mp4")], { isSolo: true }),
      track("bgm", [clip("BGM.wav")]),
    ] }));
    expect(rows(result)).toEqual(["001 V B C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00"]);
  });

  it("writes silent video clips as video only and omits silent audio clips", () => {
    const result = generateEdl(project({ tracks: [
      track("video", [clip("Quiet.mp4", { volume: 0 })]),
      track("audio", [clip("Zero.wav", { volume: 0 }), clip("Kept.wav", { timelineOffset: 1 })]),
    ] }));
    expect(rows(result)).toEqual([
      "001 QUIET V C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00",
      "002 KEPT A C 00:00:00:00 00:00:02:00 00:00:01:00 00:00:03:00",
    ]);
  });

  it("includes the legacy project BGM and valid voice-overs within the video duration", () => {
    const result = generateEdl(project({
      bgmTrack: { id: "bgm", title: "Song", category: "", uri: "file:///song.m4a", duration: 60, volume: 0.5 },
      voiceOvers: [
        { uri: "file:///vo.m4a", startTime: 1, duration: 1, volume: 1 },
        { uri: "  ", startTime: 0, duration: 1, volume: 1 },
      ],
    }));
    expect(rows(result)).toEqual([
      "001 REEL1 B C 00:00:01:00 00:00:04:00 00:00:00:00 00:00:03:00",
      "002 SONG A2 C 00:00:00:00 00:00:03:00 00:00:00:00 00:00:03:00",
      "003 VO A3 C 00:00:00:00 00:00:01:00 00:00:01:00 00:00:02:00",
    ]);
  });

  it("rejects timecodes at or beyond 24 hours instead of wrapping them", () => {
    const at = (timelineOffset: number) => project({ tracks: [track("video", [clip("Late.mp4", { timelineOffset })])] });
    expect(rows(generateEdl(at(86397)))).toEqual(["001 LATE B C 00:00:00:00 00:00:02:00 23:59:57:00 23:59:59:00"]);
    expect(() => generateEdl(at(86398))).toThrow(new RangeError("EDL は 24 時間以上のタイムラインに対応していません。"));
    const longSource = project({ tracks: [track("video", [clip("Long.mp4", { duration: 90000, trimStart: 86400, trimEnd: 86401 })])] });
    expect(() => generateEdl(longSource)).toThrow(RangeError);
  });

  it("rejects a sped-up clip whose source range crosses 24 hours even when the record span does not", () => {
    // 4x: sourceStart + length = 86399 s stays below 24 h, but the source out point is 86402 s.
    const fast = project({ tracks: [track("video", [clip("Fast.mp4", { duration: 90000, trimStart: 86398, trimEnd: 86402, speed: 4 })])] });
    expect(() => generateEdl(fast, { fps: 30 })).toThrow(new RangeError("EDL は 24 時間以上のタイムラインに対応していません。"));
  });

  it("rejects a dissolve whose sped-up outgoing clip crosses 24 hours during the transition", () => {
    // 4x: A ends at 86399 s (below 24 h), but over the 1 s dissolve it advances 120 frames to 86403 s.
    const dissolve = project({
      tracks: [track("video", [
        clip("A.mov", { duration: 90000, trimStart: 86395, trimEnd: 86399, speed: 4 }),
        clip("B.mov", { timelineOffset: 1, transition: { type: "fade", duration: 1 } }),
      ])],
    });
    expect(() => generateEdl(dissolve, { fps: 30 })).toThrow(/24 時間/);
  });

  it("keeps the legacy primary video when tracks[] has only audio tracks", () => {
    const result = generateEdl(project({ tracks: [track("audio", [clip("Music.wav")])] }));
    expect(rows(result)).toEqual([
      "001 REEL1 B C 00:00:01:00 00:00:04:00 00:00:00:00 00:00:03:00",
      "002 MUSIC A2 C 00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00",
    ]);
    expect(result).toContain("* SOURCE FILE: file:///legacy.mp4");
  });

  it("rejects EDLs that would exceed the three-digit event limit", () => {
    const clips = Array.from({ length: 1000 }, (_, index) => clip("shot.mov", { timelineOffset: index * 2 }));
    expect(rows(generateEdl(project({ tracks: [track("video", clips.slice(0, 999))] }))).at(-1)?.startsWith("999 ")).toBe(true);
    expect(() => generateEdl(project({ tracks: [track("video", clips)] }))).toThrow(/999/);
  });
});

it("returns the generated file with a safe Unicode filename in a non-DOM environment", async () => {
  const input = project({ title: "../日\u0000本\\編集?" });
  const result = await exportInterchangeFile(input, "edl", { fps: 24 });
  expect(result).toEqual({ filename: "_日本_編集_.edl", content: generateEdl(input, { fps: 24 }) });
});

it("downloads a generated FCPXML Blob and releases its object URL", async () => {
  vi.useFakeTimers();
  const link = { href: "", download: "", click: vi.fn(), remove: vi.fn() };
  const appendChild = vi.fn();
  vi.stubGlobal("document", { body: { appendChild }, createElement: vi.fn(() => link) });
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:interchange");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const result = await exportInterchangeFile(project({ title: "CON" }), "fcpxml", { fps: 60 });
  expect(result.filename).toBe("_CON.fcpxml");
  expect(link).toMatchObject({ download: result.filename, href: "blob:interchange" });
  expect(appendChild).toHaveBeenCalledWith(link);
  expect(link.click).toHaveBeenCalledTimes(1);
  expect(link.remove).toHaveBeenCalledTimes(1);
  const blob = createUrl.mock.calls[0][0];
  if (!(blob instanceof Blob)) throw new Error("Expected a Blob download");
  expect(blob.type).toBe("application/xml;charset=utf-8");
  expect(await blob.text()).toBe(result.content);
  expect(revoke).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(revoke).toHaveBeenCalledWith("blob:interchange");
});

it("writes a native cache file and opens the share sheet", async () => {
  vi.stubEnv("EXPO_OS", "android");
  native.canShare.mockResolvedValue(true);
  const result = await exportInterchangeFile(project(), "edl");
  expect(result.uri).toMatch(/^file:\/\/\/cache\/interchange-.*\/編集テスト\.edl$/);
  expect(native.createDirectory).toHaveBeenCalledTimes(1);
  expect(native.createFile).toHaveBeenCalledTimes(1);
  expect(native.write).toHaveBeenCalledWith(result.content);
  expect(native.share).toHaveBeenCalledWith(result.uri, { mimeType: "text/plain", dialogTitle: result.filename });
});

it("rejects with a user-facing Japanese error when native sharing is unavailable", async () => {
  vi.stubEnv("EXPO_OS", "ios");
  native.canShare.mockResolvedValue(false);
  const pending = exportInterchangeFile(project(), "fcpxml");
  await expect(pending).rejects.toBeInstanceOf(InterchangeExportError);
  await expect(pending).rejects.toThrow("この端末ではファイルの共有機能を利用できません。");
  expect(native.createDirectory).not.toHaveBeenCalled();
  expect(native.write).not.toHaveBeenCalled();
  expect(native.share).not.toHaveBeenCalled();
});
