import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}));

import {
  buildCaptionOverlays, CAPTION_STYLE_PRESETS, cuesFromWhisperSegments, cuesFromWhisperWords, exportableCaptionOverlays,
  formatSrt, formatVtt, isTextOverlayVisibleAt, parseSubtitles, parseSubtitlesDetailed, partitionCuesByDuration, planCaptionImport,
} from "../lib/auto-captions";
import { editorReducer, type TextOverlay, type VideoProject } from "../lib/editor-context";
import { buildSyncPayload, type SyncFields } from "../lib/editor-sync";

describe("parseSubtitles", () => {
  it("reads BOM-prefixed SRT with CRLF, inline tags, Japanese and emoji", () => {
    const srt = "\uFEFF1\r\n01:02:03,456 --> 01:02:04,789\r\n<i>こんにちは</i> 🎬\r\n<b>世界</b>\r\n";
    expect(parseSubtitles(srt)).toEqual([{ start: 3723.456, end: 3724.789, text: "こんにちは 🎬\n世界" }]);
  });

  it.each([
    ["0:00:01,000", "0:00:02,500"],
    ["00:00:01.000", "00:00:02.500"],
  ])("reads SRT timestamps %s and %s", (start, end) => {
    expect(parseSubtitles(`1\n${start} --> ${end}\n字幕`)).toEqual([
      { start: 1, end: 2.5, text: "字幕" },
    ]);
  });

  it("reads WebVTT identifiers and settings and skips NOTE, STYLE and REGION blocks", () => {
    const vtt = [
      "\uFEFFWEBVTT 日本語\rKind: captions",
      "NOTE Metadata\r00:00.010 --> 00:00.020\rignored",
      "STYLE\r::cue { color: lime }",
      "REGION\rid:test\rwidth:40%",
      "opening\r00:01.250 --> 00:03.500 line:90% align:center\r<v Narrator><c.yellow>はじめまして</c> &amp; 🎙️",
      "01:02:03.100 --> 01:02:04.200\r<01:02:03.111><b>次の行</b>",
      "STYLE 1\r00:05.000 --> 00:06.000\r識別子付き",
    ].join("\r\r");
    expect(parseSubtitles(vtt)).toEqual([
      { start: 1.25, end: 3.5, text: "はじめまして & 🎙️" },
      { start: 3723.1, end: 3724.2, text: "次の行" },
      { start: 5, end: 6, text: "識別子付き" },
    ]);
  });

  it("keeps the first cue when a VTT header is not followed by a blank line", () => {
    const vtt = "WEBVTT\n00:00.000 --> 00:01.000\nA\n\n00:01.000 --> 00:02.000\nB";
    expect(parseSubtitles(vtt)).toEqual([{ start: 0, end: 1, text: "A" }, { start: 1, end: 2, text: "B" }]);
    expect(parseSubtitles("WEBVTT\nKind: captions\nid1\n00:00.000 --> 00:01.000\nA")).toEqual([{ start: 0, end: 1, text: "A" }]);
    expect(parseSubtitles("WEBVTT\nKind: captions\n\n00:00.000 --> 00:01.000\nA")).toEqual([{ start: 0, end: 1, text: "A" }]);
    const broken = parseSubtitlesDetailed("WEBVTT\n00:00.000 --> bad\nA\n\n00:01.000 --> 00:02.000\nB");
    expect(broken.cues).toEqual([{ start: 1, end: 2, text: "B" }]);
    expect(broken.invalidBlocks).toEqual(["00:00.000 --> bad\nA"]);
  });

  it("skips malformed, negative, inverted, zero-length and empty cues", () => {
    const srt = [
      "1\n00:00:06,000 --> 00:00:05,000\ninverted",
      "2\n-00:00:01,000 --> 00:00:05,000\nnegative",
      "3\n00:00:03,000 --> 00:00:03,000\nzero",
      "4\n00:00:60,000 --> 00:01:01,000\ninvalid seconds",
      "5\n00:00:03,1000 --> 00:00:05,000\ninvalid milliseconds",
      "6\n00:00:03,000 --> 00:00:05,000\n<i></i>",
      "7\n00:00:03,000 --> 00:00:05,000\nvalid",
    ].join("\n\n");
    expect(parseSubtitles(srt)).toEqual([{ start: 3, end: 5, text: "valid" }]);
    expect(parseSubtitles("plain text")).toEqual([]);
  });

  it("decodes numeric and quote entities in a single pass and leaves invalid code points literal", () => {
    const text = (body: string) => parseSubtitles(`WEBVTT\n\n00:00.000 --> 00:01.000\n${body}`)[0]?.text;
    expect(text("&#x65E5;")).toBe("日");
    expect(text("&#X65e5;")).toBe("日");
    expect(text("&#26085;")).toBe("日");
    expect(text("&#x1F3AC;")).toBe("🎬");
    for (const literal of ["&#xD800;", "&#55296;", "&#0;", "&#x0;", "&#x110000;", "&#99999999999999999999;", "&#xFFFFFFFFFFFFFFFFFFFF;"]) {
      expect(() => text(literal)).not.toThrow();
      expect(text(literal)).toBe(literal);
    }
    expect(text("&amp;#x65E5;")).toBe("&#x65E5;");
    expect(text("&amp;amp;")).toBe("&amp;");
    expect(text("&quot;引用&quot; &apos;x&apos;")).toBe("\"引用\" 'x'");
    expect(parseSubtitles("1\n00:00:00,000 --> 00:00:01,000\n&#x65E5;&#26412;")[0].text).toBe("日本");
  });

  it("round trips literal entity text without double escaping or decoding", () => {
    const cues = [{ start: 0, end: 1, text: "&#x65E5; & &amp; \"q\" 'a'" }];
    const overlays = buildCaptionOverlays(cues);
    expect(parseSubtitles(formatSrt(overlays))).toEqual(cues);
    expect(parseSubtitles(formatVtt(overlays))).toEqual(cues);
  });
});

describe("subtitle formatting", () => {
  const original = buildCaptionOverlays([{ start: 1, end: 2, text: "元の字幕" }])[0];

  it("sorts copies, filters invalid overlays, and carries rounded milliseconds into minutes and hours", () => {
    const overlays: readonly TextOverlay[] = Object.freeze([
      { ...original, startTime: 59.9999, endTime: 3599.9999, text: "  二行目\n🎬  " },
      { ...original, startTime: NaN },
      { ...original, text: " \n " },
      { ...original, startTime: -1 },
      { ...original, endTime: Infinity },
      { ...original, startTime: 1.0001, endTime: 1.0002 },
      { ...original, startTime: 5, endTime: 3 },
      original,
    ]);
    expect(formatSrt(overlays)).toBe(
      "1\n00:00:01,000 --> 00:00:02,000\n元の字幕\n\n2\n00:01:00,000 --> 01:00:00,000\n二行目\n🎬\n",
    );
    expect(formatVtt(overlays)).toBe(
      "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n元の字幕\n\n00:01:00.000 --> 01:00:00.000\n二行目\n🎬\n",
    );
    expect(overlays[0].startTime).toBe(59.9999);
    expect(formatSrt([])).toBe("");
    expect(formatVtt([])).toBe("WEBVTT\n\n");
  });

  it("round trips multiline and literal caption text through both formats", () => {
    const cues = [{ start: 0, end: 2.456, text: "値は A < B & C\n例: <i> 🎉" }];
    const overlays = buildCaptionOverlays(cues);
    expect(parseSubtitles(formatSrt(overlays))).toEqual(cues);
    expect(parseSubtitles(formatVtt(overlays))).toEqual(cues);
  });
});

describe("legacy textInput export", () => {
  const legacy = { text: " 字幕 ", color: "#FFFFFF", fontSize: 24 };

  it("exports the visible legacy text over the whole timeline when there are no overlays", () => {
    expect(formatSrt(exportableCaptionOverlays([], legacy, 5))).toBe("1\n00:00:00,000 --> 00:00:05,000\n字幕\n");
  });

  it("does not synthesize when overlays exist, text is blank or the duration is unusable", () => {
    const overlays = buildCaptionOverlays([{ start: 0, end: 1, text: "A" }]);
    expect(exportableCaptionOverlays(overlays, legacy, 5)).toBe(overlays);
    for (const duration of [undefined, 0, -1, NaN, Infinity]) {
      expect(exportableCaptionOverlays([], legacy, duration)).toEqual([]);
    }
    expect(exportableCaptionOverlays([], { ...legacy, text: "  " }, 5)).toEqual([]);
  });
});

describe("cuesFromWhisperSegments", () => {
  it.each([
    ["flag emoji", "🇯🇵"],
    ["ZWJ family emoji", "👨‍👩‍👧"],
    ["NFD combining dakuten", "か\u3099"],
    ["emoji variation selector", "✈\uFE0F"],
  ])("keeps %s intact at the cue boundary", (_name, grapheme) => {
    const text = `あいう${grapheme}`;
    const segments = [{ start: 0, end: 10, text }];
    expect(cuesFromWhisperSegments(segments, { maxCharsPerCue: 4, minCueDuration: 0 })).toEqual(segments);
    expect(cuesFromWhisperSegments(segments, { maxCharsPerCue: 3, minCueDuration: 0 })).toEqual([
      { start: 0, end: 7.5, text: "あいう" },
      { start: 7.5, end: 10, text: grapheme },
    ]);
  });

  it("uses Japanese punctuation and assigns proportional timing without splitting surrogate pairs", () => {
    expect(cuesFromWhisperSegments(
      [{ start: 1, end: 9, text: "はい。こんにちは🎬！" }],
      { maxCharsPerCue: 7, minCueDuration: 0 },
    )).toEqual([
      { start: 1, end: 3.4, text: "はい。" },
      { start: 3.4, end: 9, text: "こんにちは🎬！" },
    ]);
  });

  it("splits English at spaces, including when words use the full character budget", () => {
    expect(cuesFromWhisperSegments(
      [{ start: 0, end: 6, text: "  hello\nworld again  " }],
      { maxCharsPerCue: 5 },
    )).toEqual([
      { start: 0, end: 2, text: "hello" },
      { start: 2, end: 4, text: "world" },
      { start: 4, end: 6, text: "again" },
    ]);
  });

  it("merges cues to meet minimum duration when possible and skips unusable segments", () => {
    expect(cuesFromWhisperSegments([
      { start: -1, end: 1, text: "a b c d" },
      { start: 1, end: 1.2, text: "短い文。" },
      { start: NaN, end: 2, text: "bad" },
      { start: 4, end: 2, text: "inverted" },
      { start: 1, end: 3, text: "  " },
    ], { maxCharsPerCue: 2, minCueDuration: 0.5 })).toEqual([
      { start: 0, end: 0.5, text: "a b" },
      { start: 0.5, end: 1, text: "c d" },
      { start: 1, end: 1.2, text: "短い文。" },
    ]);
  });
});

describe("cuesFromWhisperWords", () => {
  it.each(["ja", "ja-JP", "japanese"])("groups Japanese words and splits on punctuation for %s", (language) => {
    expect(cuesFromWhisperWords([
      { word: " 今日は", start: 0, end: 0.35 },
      { word: "晴れ。", start: 0.4, end: 0.8 },
      { word: "やった！", start: 0.9, end: 1.2 },
      { word: "本当？", start: 1.3, end: 1.7 },
    ], { language })).toEqual([
      { start: 0, end: 0.8, text: "今日は晴れ。" },
      { start: 0.9, end: 1.2, text: "やった！" },
      { start: 1.3, end: 1.7, text: "本当？" },
    ]);
  });

  it("keeps spaces between English words in Japanese captions", () => {
    expect(cuesFromWhisperWords([
      { word: "今日は", start: 0, end: 0.4 },
      { word: "Thank", start: 0.4, end: 0.7 },
      { word: " you", start: 0.7, end: 1 },
    ], { language: "japanese" })).toEqual([{ start: 0, end: 1, text: "今日はThank you" }]);
  });

  it.each([
    ["zh-CN", "今天", "结束"],
    ["thai", "วันนี้", "จบ"],
  ])("joins native text and spaces adjacent ASCII tokens for %s", (language, first, last) => {
    expect(cuesFromWhisperWords([
      { word: first, start: 0, end: 0.4 },
      { word: "Go", start: 0.4, end: 0.55 },
      { word: "B2", start: 0.55, end: 0.7 },
      { word: "3", start: 0.7, end: 1 },
      { word: last, start: 1, end: 1.2 },
    ], { language })).toEqual([{ start: 0, end: 1.2, text: `${first}Go B23${last}` }]);
  });

  it("does not put spaces between digit words in Japanese captions", () => {
    expect(cuesFromWhisperWords([
      { word: "20", start: 0, end: 0.2 },
      { word: "26", start: 0.2, end: 0.4 },
      { word: "年", start: 0.4, end: 0.6 },
    ], { language: "ja" })).toEqual([{ start: 0, end: 0.6, text: "2026年" }]);
  });

  it("adds English spaces, attaches punctuation, and splits at a pause of exactly 0.6 s", () => {
    expect(cuesFromWhisperWords([
      { word: "Hello", start: 0, end: 0.2 },
      { word: "  world ", start: 0.2, end: 0.5 },
      { word: ".", start: 0.5, end: 0.6 },
      { word: "See", start: 0.7, end: 0.85 },
      { word: "you", start: 1, end: 1.2 },
      { word: "Really?", start: 1.8, end: 2.1 },
      { word: "Yes!", start: 2.2, end: 2.5 },
    ], { language: "en" })).toEqual([
      { start: 0, end: 0.6, text: "Hello world." },
      { start: 0.7, end: 1.2, text: "See you" },
      { start: 1.8, end: 2.1, text: "Really?" },
      { start: 2.2, end: 2.5, text: "Yes!" },
    ]);
  });

  it.each([
    { language: "ja", word: "字".repeat(9), count: 2, separator: "" },
    { language: "en", word: "x".repeat(10), count: 3, separator: " " },
  ])("uses the $language character limit", ({ language, word, count, separator }) => {
    const words = Array.from({ length: count + 1 }, (_, index) => ({ word, start: index / 4, end: (index + 1) / 4 }));
    expect(cuesFromWhisperWords(words, { language })).toEqual([
      { start: 0, end: count / 4, text: Array<string>(count).fill(word).join(separator) },
      { start: count / 4, end: (count + 1) / 4, text: word },
    ]);
  });

  it("honors a custom grapheme limit and a 3.5 s default duration limit", () => {
    const words = [
      { word: "🎬", start: 0, end: 1 },
      { word: "あ", start: 1.1, end: 2.1 },
      { word: "い", start: 2.2, end: 3.7 },
    ];
    const expected = [{ start: 0, end: 2.1, text: "🎬あ" }, { start: 2.2, end: 3.7, text: "い" }];
    expect(cuesFromWhisperWords(words, { language: "ja" })).toEqual(expected);
    expect(cuesFromWhisperWords(words, { language: "ja", maxChars: 2, maxDurationSec: 10 })).toEqual(expected);
    expect(cuesFromWhisperWords(words, { language: "ja", maxDurationSec: 2 }))
      .toEqual(words.map(({ word: text, start, end }) => ({ text, start, end })));
  });

  it("filters empty words and unusable timestamps", () => {
    expect(cuesFromWhisperWords([
      { word: "negative", start: -0.1, end: 0.1 },
      { word: "nan", start: NaN, end: 0.5 },
      { word: "infinite", start: 1, end: Infinity },
      { word: "inverted", start: 2, end: 1 },
      { word: " ", start: 1, end: 1.1 },
      { word: " Hello ", start: 1.2, end: 1.6 },
    ])).toEqual([{ start: 1.2, end: 1.6, text: "Hello" }]);
  });

  it("keeps zero-duration words (start === end) instead of dropping them", () => {
    expect(cuesFromWhisperWords([
      { word: "Hello", start: 0, end: 0.4 },
      { word: "world", start: 0.4, end: 0.4 },
      { word: "again.", start: 0.4, end: 0.9 },
    ], { language: "english" })).toEqual([{ start: 0, end: 0.9, text: "Hello world again." }]);
  });

  it("gives a standalone zero-duration cue a minimum duration and still drops inverted words", () => {
    const cues = cuesFromWhisperWords([
      { word: "Oh.", start: 1, end: 1 },
      { word: "inverted", start: 3, end: 2 },
      { word: "Hm", start: 5, end: 5 },
    ], { language: "en" });
    expect(cues).toEqual([{ start: 1, end: 1.1, text: "Oh." }, { start: 5, end: 5.1, text: "Hm" }]);
    for (const { start, end } of cues) expect(end).toBeGreaterThan(start);
  });

  it("does not let a bumped zero-duration cue overlap the next cue", () => {
    const cues = cuesFromWhisperWords([
      { word: "Oh.", start: 1, end: 1 },
      { word: "Yes", start: 1, end: 2 },
    ], { language: "en" });
    expect(cues.map(({ text }) => text).join(" ")).toBe("Oh. Yes");
    cues.forEach((cue, i) => {
      expect(cue.end).toBeGreaterThan(cue.start);
      if (i + 1 < cues.length) expect(cue.end).toBeLessThanOrEqual(cues[i + 1].start);
    });
  });

  it("merges chains of zero-duration cues at one timestamp into the next cue", () => {
    expect(cuesFromWhisperWords([
      { word: "A.", start: 1, end: 1 },
      { word: "B.", start: 1, end: 1 },
      { word: "C", start: 1, end: 2 },
    ], { language: "en" })).toEqual([{ start: 1, end: 2, text: "A. B. C" }]);
    expect(cuesFromWhisperWords([
      { word: "あ。", start: 1, end: 1 },
      { word: "い", start: 1, end: 2 },
    ], { language: "ja" })).toEqual([{ start: 1, end: 2, text: "あ。い" }]);
  });

  it("clamps a zero-duration bump to the next cue start", () => {
    expect(cuesFromWhisperWords([
      { word: "Oh.", start: 1, end: 1 },
      { word: "Yes", start: 1.04, end: 2 },
    ], { language: "en" })).toEqual([{ start: 1, end: 1.04, text: "Oh." }, { start: 1.04, end: 2, text: "Yes" }]);
  });
});

describe("buildCaptionOverlays", () => {
  it("applies all four presets with independent style objects", () => {
    const cues = [{ start: 0, end: 2, text: "字幕" }];
    expect(CAPTION_STYLE_PRESETS.map(({ label }) => label)).toEqual(["白縁標準", "黄色強調", "黒帯字幕", "ネオン"]);
    const overlays = CAPTION_STYLE_PRESETS.map(({ id }) => buildCaptionOverlays(cues, id)[0]);
    expect(new Set(overlays.map(({ color, fontSize }) => `${color}/${fontSize}`)).size).toBe(4);
    for (const [index, { id, label, ...style }] of CAPTION_STYLE_PRESETS.entries()) {
      const overlay = overlays[index];
      expect(overlay).toMatchObject({ ...style, x: 10, position: "bottom", alignment: "center" });
      expect(overlay.y).toBeGreaterThanOrEqual(80);
      if (style.outline) expect(overlay.outline).not.toBe(style.outline);
      if (style.background) expect(overlay.background).not.toBe(style.background);
    }
  });

  it("shows only in-range captions in the preview and preserves visibility for ordinary text", () => {
    const captions = buildCaptionOverlays([{ start: 0, end: 1, text: "A" }, { start: 1, end: 2, text: "B" }]);
    const visibleAt = (time: number) => captions.filter((overlay) => isTextOverlayVisibleAt(overlay, time)).map(({ text }) => text);
    expect(visibleAt(0.5)).toEqual(["A"]);
    expect(visibleAt(1)).toEqual(["B"]);
    expect(visibleAt(2)).toEqual([]);
    expect(isTextOverlayVisibleAt({ ...captions[0], id: "txt_existing", isCaption: undefined }, 5)).toBe(true);
  });

  it("time-gates captions built with a custom idPrefix and legacy caption IDs, not ordinary text", () => {
    const [batch] = buildCaptionOverlays([{ start: 1, end: 2, text: "B" }], undefined, { idPrefix: "batch" });
    expect(batch).toMatchObject({ id: "batch-1", isCaption: true });
    expect(isTextOverlayVisibleAt(batch, 0)).toBe(false);
    expect(isTextOverlayVisibleAt(batch, 1.5)).toBe(true);
    expect(isTextOverlayVisibleAt(batch, 2)).toBe(false);
    const legacy: TextOverlay = { ...batch, id: "caption-3", isCaption: undefined };
    expect(isTextOverlayVisibleAt(legacy, 0)).toBe(false);
    expect(isTextOverlayVisibleAt(legacy, 1.5)).toBe(true);
    const ordinary: TextOverlay = { ...batch, id: "txt_1", isCaption: undefined };
    expect(isTextOverlayVisibleAt(ordinary, 0)).toBe(true);
    expect(isTextOverlayVisibleAt(ordinary, 10)).toBe(true);
    expect(isTextOverlayVisibleAt({ ...ordinary, isCaption: false }, 10)).toBe(true);
  });

  it("clamps to the timeline, drops collapsed cues and builds deterministic distinct IDs", () => {
    const cues = Object.freeze([
      Object.freeze({ start: -2, end: 0.5, text: " 前 " }),
      Object.freeze({ start: 1, end: 4, text: "後" }),
      Object.freeze({ start: 1, end: 4, text: "後" }),
      Object.freeze({ start: 2, end: 3, text: "outside" }),
      Object.freeze({ start: NaN, end: 1, text: "invalid" }),
    ]);
    const options = { timelineDuration: 2, idPrefix: "batch" };
    const overlays = buildCaptionOverlays(cues, undefined, options);
    expect(overlays.map(({ id, startTime, endTime, text }) => ({ id, startTime, endTime, text }))).toEqual([
      { id: "batch-1", startTime: 0, endTime: 0.5, text: "前" },
      { id: "batch-2", startTime: 1, endTime: 2, text: "後" },
      { id: "batch-3", startTime: 1, endTime: 2, text: "後" },
    ]);
    expect(buildCaptionOverlays(cues, undefined, options)).toEqual(overlays);
    expect(buildCaptionOverlays(cues, undefined, { timelineDuration: 0 })).toEqual([]);
  });

  it("uses a single discrete sync entry for the batch and restores existing text on undo and redo", () => {
    const [title] = buildCaptionOverlays([{ start: 0, end: 5, text: "既存のタイトル" }], undefined, { idPrefix: "title" });
    const fields: SyncFields = { tracks: [], stickers: [], beatMarkers: [], markers: [], textOverlays: [title] };
    const timestamp = new Date(0).toISOString();
    const project: VideoProject = {
      ...fields, id: "p", title: "字幕のテスト", videoUri: "file:///video.mp4", thumbnailUri: null,
      duration: 5, trimStart: 0, trimEnd: 5, speed: 1, createdAt: timestamp, updatedAt: timestamp,
      filter: null, textOverlay: null, bgmTrack: null, frameLayout: "single", frameSlots: [],
    };
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, past: [], future: [], lastSyncAt: Date.now(),
      isLoading: false, activePanel: "text", historyRevision: 0, openRevision: 0, projectsRevision: 0,
    };
    const captions = buildCaptionOverlays([
      { start: 0, end: 1, text: "字幕その一" }, { start: 1, end: 2, text: "字幕その二" },
    ]);
    const next = [...project.textOverlays, ...captions];
    const payload = buildSyncPayload({ ...fields, textOverlays: next }, fields);
    expect(payload).toEqual({ textOverlays: next });
    if (!payload) throw new Error("Expected a caption sync payload");
    const imported = editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload });
    expect(imported.past).toEqual([project]);
    expect(imported.currentProject?.textOverlays).toEqual(next);
    const undone = editorReducer(imported, { type: "UNDO" });
    expect(undone.currentProject?.textOverlays).toEqual([title]);
    expect(editorReducer(undone, { type: "REDO" }).currentProject?.textOverlays).toEqual(next);
  });
});

describe("partial caption import", () => {
  const a = { start: 0, end: 1, text: "A" };
  const b = { start: 6, end: 7, text: "B" };

  it("reports cues outside the video duration in Japanese and keeps them for retry", () => {
    const { inRange, skipped } = partitionCuesByDuration([a, b], 5);
    expect(inRange).toEqual([a]);
    expect(skipped).toEqual([b]);
    const addedCount = buildCaptionOverlays(inRange, undefined, { timelineDuration: 5 }).length;
    const plan = planCaptionImport("src", [], { addedCount, skippedCues: skipped });
    expect(plan.message).toBe("1 件の字幕を追加しました。未追加の 1 件（動画の長さ外 1 件）は入力欄に残しました。修正してもう一度追加してください。");
    expect(plan.incomplete).toBe(true);
  });

  it("clears the input on a complete import and keeps it untouched when nothing was added", () => {
    const cues = [a, { start: 4, end: 6, text: "clamped" }];
    expect(partitionCuesByDuration(cues, 5)).toEqual({ inRange: cues, skipped: [] });
    expect(partitionCuesByDuration(cues, undefined).skipped).toEqual([]);
    expect(partitionCuesByDuration([b], 5).inRange).toEqual([]);
    expect(planCaptionImport("src", [], { addedCount: 2, skippedCues: [] }))
      .toEqual({ source: "", incomplete: false, message: "2 件の字幕を追加しました。" });
    const none = planCaptionImport("src", [], { addedCount: 0, skippedCues: [b] });
    expect(none).toMatchObject({ source: "src", incomplete: true });
    expect(none.message).toContain("動画の長さ外");
    expect(planCaptionImport("src", ["2-->1"], { addedCount: 0, skippedCues: [] }).message).toContain("形式不正 1 件");
    expect(planCaptionImport("", [], { addedCount: 0, skippedCues: [] }).message).toContain("有効な字幕がありません");
  });

  it("parseSubtitlesDetailed returns blocks that failed to parse instead of dropping them", () => {
    const input = "1\n00:00:00,000 --> 00:00:01,000\nA\n\n2\n00:00:02,000 --> 00:00:01,000\nBad";
    const { cues, invalidBlocks } = parseSubtitlesDetailed(input);
    expect(cues).toEqual([a]);
    expect(invalidBlocks).toEqual(["2\n00:00:02,000 --> 00:00:01,000\nBad"]);
    expect(parseSubtitles(input)).toEqual(cues);
    const mixed = parseSubtitlesDetailed("WEBVTT\n\nNOTE c\n\nSTYLE\n\n00:01.000 --> 00:02.000\n\n00:03.000 --> 00:04.000\nok\n\nbroken\nline");
    expect(mixed.cues).toHaveLength(1);
    expect(mixed.invalidBlocks).toEqual(["00:01.000 --> 00:02.000", "broken\nline"]);
    expect(parseSubtitlesDetailed("").invalidBlocks).toEqual([]);
  });

  it("keeps only unimported blocks so fixing and re-importing never duplicates added captions", () => {
    const source = "00:00:00,000 --> 00:00:01,000\nA\n\n00:00:06,000 --> 00:00:07,000\nB\n\n00:00:02,000 --> 00:00:01,000\nC";
    const { cues, invalidBlocks } = parseSubtitlesDetailed(source);
    const { inRange, skipped } = partitionCuesByDuration(cues, 5);
    const plan = planCaptionImport(source, invalidBlocks, { addedCount: inRange.length, skippedCues: skipped });
    expect(plan.source).toBe("00:00:02,000 --> 00:00:01,000\nC\n\n00:00:06,000 --> 00:00:07,000\nB");
    expect(plan.source).not.toContain("\nA");
    expect(plan.message).toContain("未追加の 2 件（形式不正 1 件、動画の長さ外 1 件）");
    // The user fixes the failing blocks; only they remain to import, so "A" is not added twice.
    const fixed = plan.source.replace("00:00:02,000 --> 00:00:01,000", "00:00:01,000 --> 00:00:02,000").replace("00:00:06,000 --> 00:00:07,000", "00:00:03,000 --> 00:00:04,000");
    const retry = parseSubtitlesDetailed(fixed);
    expect(retry.invalidBlocks).toEqual([]);
    expect(retry.cues.map(({ text }) => text)).toEqual(["C", "B"]);
    expect(planCaptionImport(fixed, [], { addedCount: 2, skippedCues: [] }).source).toBe("");
  });

  it("keeps a WEBVTT header and VTT timestamps in the remaining text so it stays re-importable", () => {
    const source = "WEBVTT\n\n00:00.000 --> 00:01.000\nA\n\n00:06.000 --> 00:07.000\nB &amp; &lt;C&gt;";
    const { cues, invalidBlocks } = parseSubtitlesDetailed(source);
    const { skipped } = partitionCuesByDuration(cues, 5);
    const plan = planCaptionImport(source, invalidBlocks, { addedCount: 1, skippedCues: skipped });
    expect(plan.source).toBe("WEBVTT\n\n00:00:06.000 --> 00:00:07.000\nB &amp; &lt;C&gt;");
    expect(parseSubtitlesDetailed(plan.source).cues).toEqual([{ start: 6, end: 7, text: "B & <C>" }]);
  });
});

describe("cuesFromWhisperSegments Hermes grapheme fallback (no Intl.Segmenter)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function loadWithoutSegmenter() {
    vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
    vi.resetModules();
    expect(typeof Intl.Segmenter).toBe("undefined");
    return import("../lib/auto-captions");
  }

  it.each([
    ["flag emoji", "🇯🇵", ["🇯🇵"]],
    ["flag emoji + combining mark", "🇯🇵́", ["🇯🇵́"]],
    ["ZWJ family emoji", "👨\u200D👩\u200D👧", ["👨\u200D👩\u200D👧"]],
    ["variation selector heart", "❤\uFE0F", ["❤\uFE0F"]],
    ["keycap sequence", "1\uFE0F\u20E3", ["1\uFE0F\u20E3"]],
    ["NFD combining dakuten", "か\u3099", ["か\u3099"]],
    ["subdivision tag flag", "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", ["🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"]],
    ["NFD Hangul jamo", "\u1112\u1161\u11AB\u1100\u1173\u11AF", ["\u1112\u1161\u11AB", "\u1100\u1173\u11AF"]],
    ["precomposed LV + trailing jamo T", "\uD558\u11AB", ["\uD558\u11AB"]],
    ["precomposed syllables around LV + T", "\uD55C\uD558\u11AB\uAE00", ["\uD55C", "\uD558\u11AB", "\uAE00"]],
    ["Devanagari virama conjunct", "\u0915\u094D\u0937", ["\u0915\u094D\u0937"]],
    ["multi-conjunct Devanagari word", "क्षत्रिय", ["क्ष", "त्रि", "य"]],
    ["Bengali virama conjunct", "\u0995\u09CD\u09B7", ["\u0995\u09CD\u09B7"]],
    ["virama + ZWJ conjunct", "\u0915\u094D\u200D\u0937", ["\u0915\u094D\u200D\u0937"]],
    ["unjoined CJK", "日本語", ["日", "本", "語"]],
  ])("keeps %s intact when splitting at maxCharsPerCue: 1", async (_name, text, expected) => {
    const mod = await loadWithoutSegmenter();
    const cues = mod.cuesFromWhisperSegments([{ start: 0, end: 10, text }], { maxCharsPerCue: 1, minCueDuration: 0 });
    expect(cues.map((cue) => cue.text)).toEqual(expected);
  });

  it("splits clusters between adjacent graphemes of mixed text", async () => {
    const mod = await loadWithoutSegmenter();
    const text = "🇯🇵🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}\u1112\u1161\u11ABか\u3099";
    const cues = mod.cuesFromWhisperSegments([{ start: 0, end: 10, text }], { maxCharsPerCue: 1, minCueDuration: 0 });
    expect(cues.map((cue) => cue.text)).toEqual([
      "🇯🇵", "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "\u1112\u1161\u11AB", "か\u3099",
    ]);
  });
});
