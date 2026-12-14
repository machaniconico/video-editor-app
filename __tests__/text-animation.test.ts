import { describe, expect, it } from "vitest";

import type { TextAnimationType } from "../lib/editor-context";
import { contrastRatio } from "../lib/editor-layout";
import {
  activeWordIndexAt, CAPTION_ENTRANCE_PRESETS, captionEntranceIdOf, countGraphemes, evaluateTextAnimation, sliceCodePoints,
  sliceSpansToCodePoints, splitGraphemes, tokenizeCaptionWords, WORD_HIGHLIGHT_PRESETS, wordHighlightFromPreset, wordHighlightPresetOf,
  type CaptionWordSpan, type EvaluatedTextAnimation, type TextAnimationInput,
} from "../lib/text-animation";

const ALL_TYPES: readonly TextAnimationType[] = [
  "none", "fade-in", "fade-out", "typewriter", "bounce", "slide-up", "slide-down", "slide-left", "slide-right",
  "scale-up", "scale-down", "rotate-in", "glitch", "wave",
];
const ACTIVE_TYPES = ALL_TYPES.filter((type) => type !== "none");

const REST: EvaluatedTextAnimation = { opacity: 1, translateX: 0, translateY: 0, scale: 1, rotationDeg: 0, visibleCodePoints: null };

const overlay = (patch: Partial<TextAnimationInput> = {}): TextAnimationInput => ({
  text: "Hello", startTime: 10, endTime: 14, ...patch,
});

const hasLoneSurrogate = (text: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);

function expectFinite(state: EvaluatedTextAnimation) {
  for (const key of ["opacity", "translateX", "translateY", "scale", "rotationDeg"] as const) {
    expect(Number.isFinite(state[key]), key).toBe(true);
  }
  expect(state.opacity).toBeGreaterThanOrEqual(0);
  expect(state.opacity).toBeLessThanOrEqual(1);
  expect(state.scale).toBeGreaterThan(0);
}

describe("evaluateTextAnimation", () => {
  it("returns the resting state when there is no animation", () => {
    for (const t of [9, 10, 12, 14, 20]) expect(evaluateTextAnimation(overlay(), t)).toEqual(REST);
    expect(evaluateTextAnimation(overlay({ animationIn: { type: "none", duration: 1 } }), 10)).toEqual(REST);
  });

  it.each(ACTIVE_TYPES)("entrance %s starts away from rest, is finite throughout, and settles exactly at rest", (type) => {
    const o = overlay({ animationIn: { type, duration: 1 } });
    const start = evaluateTextAnimation(o, 10);
    expect(start).not.toEqual(REST);
    for (let step = 0; step <= 40; step += 1) expectFinite(evaluateTextAnimation(o, 10 + step * 0.025));
    expect(evaluateTextAnimation(o, 11)).toEqual(REST);
    expect(evaluateTextAnimation(o, 12.5)).toEqual(REST);
  });

  it.each(ACTIVE_TYPES)("exit %s is at rest before the exit window, moves away inside it, ends away from rest", (type) => {
    const o = overlay({ animationOut: { type, duration: 1 } });
    expect(evaluateTextAnimation(o, 10)).toEqual(REST);
    expect(evaluateTextAnimation(o, 12.9)).toEqual(REST);
    for (let step = 0; step <= 40; step += 1) expectFinite(evaluateTextAnimation(o, 13 + step * 0.025));
    expect(evaluateTextAnimation(o, 14)).not.toEqual(REST);
  });

  it("fade-in ramps opacity linearly and fade-out follows the slot direction", () => {
    const fadeIn = overlay({ animationIn: { type: "fade-in", duration: 2 } });
    expect(evaluateTextAnimation(fadeIn, 10).opacity).toBe(0);
    expect(evaluateTextAnimation(fadeIn, 11).opacity).toBeCloseTo(0.5, 10);
    const fadeOut = overlay({ animationOut: { type: "fade-out", duration: 2 } });
    expect(evaluateTextAnimation(fadeOut, 13).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(fadeOut, 14).opacity).toBe(0);
  });

  it("slides come from / go to opposite sides on entrance and exit", () => {
    const enter = (type: TextAnimationType) => evaluateTextAnimation(overlay({ animationIn: { type, duration: 1 } }), 10);
    const leave = (type: TextAnimationType) => evaluateTextAnimation(overlay({ animationOut: { type, duration: 1 } }), 14);
    expect(enter("slide-up").translateY).toBeGreaterThan(0);
    expect(leave("slide-up").translateY).toBeLessThan(0);
    expect(enter("slide-down").translateY).toBeLessThan(0);
    expect(leave("slide-down").translateY).toBeGreaterThan(0);
    expect(enter("slide-left").translateX).toBeGreaterThan(0);
    expect(leave("slide-left").translateX).toBeLessThan(0);
    expect(enter("slide-right").translateX).toBeLessThan(0);
    expect(leave("slide-right").translateX).toBeGreaterThan(0);
  });

  it("scale-up enters small and exits large; scale-down enters large and exits small", () => {
    const enter = (type: TextAnimationType) => evaluateTextAnimation(overlay({ animationIn: { type, duration: 1 } }), 10).scale;
    const leave = (type: TextAnimationType) => evaluateTextAnimation(overlay({ animationOut: { type, duration: 1 } }), 14).scale;
    expect(enter("scale-up")).toBeLessThan(1);
    expect(leave("scale-up")).toBeGreaterThan(1);
    expect(enter("scale-down")).toBeGreaterThan(1);
    expect(leave("scale-down")).toBeLessThan(1);
  });

  it("rotate-in spins in and out in opposite directions", () => {
    const enter = evaluateTextAnimation(overlay({ animationIn: { type: "rotate-in", duration: 1 } }), 10).rotationDeg;
    const leave = evaluateTextAnimation(overlay({ animationOut: { type: "rotate-in", duration: 1 } }), 14).rotationDeg;
    expect(enter).toBeLessThan(0);
    expect(leave).toBeGreaterThan(0);
  });

  it("glitch and wave are deterministic functions of time", () => {
    for (const type of ["glitch", "wave"] as const) {
      const o = overlay({ animationIn: { type, duration: 2 } });
      for (const t of [10.0, 10.3, 10.71, 11.9]) expect(evaluateTextAnimation(o, t)).toEqual(evaluateTextAnimation({ ...o }, t));
    }
    const glitch = overlay({ animationIn: { type: "glitch", duration: 2 } });
    const samples = Array.from({ length: 20 }, (_, i) => evaluateTextAnimation(glitch, 10 + i * 0.05).translateX);
    expect(new Set(samples).size).toBeGreaterThan(3);
  });

  it("typewriter reveals code points progressively and is complete (null) afterwards", () => {
    const o = overlay({ text: "ABCDEFGH", animationIn: { type: "typewriter", duration: 2 } });
    expect(evaluateTextAnimation(o, 10).visibleCodePoints).toBe(0);
    expect(evaluateTextAnimation(o, 11).visibleCodePoints).toBe(4);
    expect(evaluateTextAnimation(o, 11.999).visibleCodePoints).toBe(8);
    expect(evaluateTextAnimation(o, 12).visibleCodePoints).toBeNull();
    expect(evaluateTextAnimation(o, 13).visibleCodePoints).toBeNull();
    expect(evaluateTextAnimation(o, 11).opacity).toBe(1);
  });

  it("typewriter exit erases from the end", () => {
    const o = overlay({ text: "ABCDEFGH", animationOut: { type: "typewriter", duration: 2 } });
    expect(evaluateTextAnimation(o, 12).visibleCodePoints).toBeNull();
    expect(evaluateTextAnimation(o, 13).visibleCodePoints).toBe(4);
    expect(evaluateTextAnimation(o, 14).visibleCodePoints).toBe(0);
  });

  it("typewriter counts code points, so emoji never leave a lone surrogate", () => {
    const text = "A😀B👨‍👩‍👧🇯🇵漢";
    expect(countGraphemes(text)).toBe(6);
    const o = overlay({ text, animationIn: { type: "typewriter", duration: 1 } });
    for (let step = 0; step <= 50; step += 1) {
      const { visibleCodePoints } = evaluateTextAnimation(o, 10 + step * 0.02);
      const shown = sliceCodePoints(text, visibleCodePoints);
      expect(hasLoneSurrogate(shown)).toBe(false);
      expect(text.startsWith(shown)).toBe(true);
      if (visibleCodePoints !== null) expect(countGraphemes(shown)).toBe(visibleCodePoints);
    }
  });

  it("typewriter on empty text stays at null", () => {
    const o = overlay({ text: "", animationIn: { type: "typewriter", duration: 1 } });
    expect(evaluateTextAnimation(o, 10).visibleCodePoints).toBeNull();
  });

  it("scales overlapping entrance + exit proportionally so the windows never collide", () => {
    // clip = 4s, in 3s + out 3s -> scaled to 2s + 2s
    const o = overlay({ animationIn: { type: "fade-in", duration: 3 }, animationOut: { type: "fade-out", duration: 3 } });
    expect(evaluateTextAnimation(o, 10).opacity).toBe(0);
    expect(evaluateTextAnimation(o, 11).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(o, 12).opacity).toBe(1);
    expect(evaluateTextAnimation(o, 13).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(o, 14).opacity).toBe(0);
    // unequal: in 6 + out 2 on 4s -> each capped to the clip first (4 + 2), then scaled to 8/3 + 4/3
    const uneven = overlay({ animationIn: { type: "fade-in", duration: 6 }, animationOut: { type: "fade-out", duration: 2 } });
    expect(evaluateTextAnimation(uneven, 10 + 4 / 3).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(uneven, 14 - 2 / 3).opacity).toBeCloseTo(0.5, 10);
    // a single animation longer than the clip is capped to it
    const single = overlay({ animationIn: { type: "fade-in", duration: 100 } });
    expect(evaluateTextAnimation(single, 12).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(single, 14).opacity).toBe(1);
  });

  it("is continuous at the entrance / exit hand-off when both fill the clip", () => {
    const o = overlay({ animationIn: { type: "slide-up", duration: 2 }, animationOut: { type: "slide-up", duration: 2 } });
    const before = evaluateTextAnimation(o, 11.999999);
    const after = evaluateTextAnimation(o, 12.000001);
    expect(before.translateY).toBeCloseTo(after.translateY, 3);
    expect(evaluateTextAnimation(o, 12)).toEqual(REST);
  });

  it("holds the entrance pose before the clip and the exit pose after it", () => {
    const o = overlay({ animationIn: { type: "fade-in", duration: 1 }, animationOut: { type: "fade-out", duration: 1 } });
    expect(evaluateTextAnimation(o, 0).opacity).toBe(0);
    expect(evaluateTextAnimation(o, 99).opacity).toBe(0);
    // no animation on that side -> rest
    expect(evaluateTextAnimation(overlay({ animationOut: { type: "fade-out", duration: 1 } }), 0)).toEqual(REST);
    expect(evaluateTextAnimation(overlay({ animationIn: { type: "fade-in", duration: 1 } }), 99)).toEqual(REST);
  });

  it("guards NaN / Infinity / negative durations and inverted clip windows", () => {
    for (const duration of [NaN, Infinity, -Infinity, -1, 0]) {
      const o = overlay({ animationIn: { type: "fade-in", duration }, animationOut: { type: "slide-up", duration } });
      for (const t of [10, 12, 14]) expect(evaluateTextAnimation(o, t)).toEqual(REST);
    }
    const animated = { animationIn: { type: "fade-in" as const, duration: 1 }, animationOut: { type: "fade-out" as const, duration: 1 } };
    expect(evaluateTextAnimation(overlay({ ...animated, startTime: 14, endTime: 10 }), 12)).toEqual(REST);
    expect(evaluateTextAnimation(overlay({ ...animated, startTime: 10, endTime: 10 }), 10)).toEqual(REST);
    expect(evaluateTextAnimation(overlay({ ...animated, startTime: NaN }), 12)).toEqual(REST);
    expect(evaluateTextAnimation(overlay({ ...animated, endTime: Infinity }), 12)).toEqual(REST);
    for (const t of [NaN, Infinity, -Infinity]) expect(evaluateTextAnimation(overlay(animated), t)).toEqual(REST);
  });

  it("an infinite duration next to a finite one only drops the invalid side", () => {
    const o = overlay({ animationIn: { type: "fade-in", duration: 1 }, animationOut: { type: "fade-out", duration: Infinity } });
    expect(evaluateTextAnimation(o, 10.5).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(o, 13.9)).toEqual(REST);
  });

  it("always returns a fresh object (callers may mutate)", () => {
    const a = evaluateTextAnimation(overlay(), 11);
    a.opacity = 0.1;
    expect(evaluateTextAnimation(overlay(), 11).opacity).toBe(1);
  });
});

describe("sliceCodePoints", () => {
  it("returns the text for null / non-finite and empty for <= 0", () => {
    expect(sliceCodePoints("abc", null)).toBe("abc");
    expect(sliceCodePoints("abc", NaN)).toBe("abc");
    expect(sliceCodePoints("abc", Infinity)).toBe("abc");
    expect(sliceCodePoints("abc", 0)).toBe("");
    expect(sliceCodePoints("abc", -3)).toBe("");
    expect(sliceCodePoints("abc", 1.9)).toBe("a");
    expect(sliceCodePoints("abc", 99)).toBe("abc");
    expect(sliceCodePoints("", 3)).toBe("");
  });

  it("never splits a surrogate pair", () => {
    const text = "😀😀😀";
    expect(sliceCodePoints(text, 1)).toBe("😀");
    expect(sliceCodePoints(text, 2)).toBe("😀😀");
    for (let n = 0; n <= 4; n += 1) expect(hasLoneSurrogate(sliceCodePoints(text, n))).toBe(false);
  });
});

const joined = (spans: readonly CaptionWordSpan[]) => spans.map((span) => span.text).join("");
const words = (spans: readonly CaptionWordSpan[]) => spans.filter((span) => !span.isWhitespace).map((span) => span.text);

function expectWellFormed(spans: readonly CaptionWordSpan[], start: number, end: number) {
  expect(spans.length).toBeGreaterThan(0);
  expect(spans[0].start).toBe(start);
  expect(spans[spans.length - 1].end).toBe(end);
  for (let i = 0; i < spans.length; i += 1) {
    expect(Number.isFinite(spans[i].start)).toBe(true);
    expect(Number.isFinite(spans[i].end)).toBe(true);
    expect(spans[i].end).toBeGreaterThanOrEqual(spans[i].start);
    if (i > 0) expect(spans[i].start).toBe(spans[i - 1].end);
    if (spans[i].isWhitespace && spans.length > 1) expect(spans[i].end - spans[i].start).toBe(0);
  }
}

describe("tokenizeCaptionWords", () => {
  it("splits English on whitespace, keeps the original text, and weights time by length", () => {
    const spans = tokenizeCaptionWords("Hi there everyone", 2, 6);
    expect(words(spans)).toEqual(["Hi", "there", "everyone"]);
    expect(joined(spans)).toBe("Hi there everyone");
    expectWellFormed(spans, 2, 6);
    // 2 + 5 + 8 = 15 code points over 4s
    const [hi, , there] = spans;
    expect(hi.end - hi.start).toBeCloseTo((4 * 2) / 15, 10);
    expect(there.end - there.start).toBeCloseTo((4 * 5) / 15, 10);
  });

  it("keeps whitespace runs / newlines as zero-width whitespace spans", () => {
    const spans = tokenizeCaptionWords("  one \n  two  ", 0, 2);
    expect(joined(spans)).toBe("  one \n  two  ");
    expect(spans.filter((span) => span.isWhitespace).length).toBe(3);
    expectWellFormed(spans, 0, 2);
    expect(words(spans)).toEqual(["one", "two"]);
  });

  it("keeps contractions, hyphenated words and punctuation tokens whole when there is no CJK", () => {
    expect(words(tokenizeCaptionWords("Don't stop, well-known! ...", 0, 3))).toEqual(["Don't", "stop,", "well-known!", "..."]);
  });

  it("chunks Japanese without spaces into 2–4 code point pieces that sweep across the window", () => {
    const text = "今日はとても良い天気ですね";
    const spans = tokenizeCaptionWords(text, 0, 6);
    expect(joined(spans)).toBe(text);
    expect(spans.length).toBeGreaterThan(2);
    expectWellFormed(spans, 0, 6);
    for (const span of spans) {
      const length = Array.from(span.text).length;
      expect(length).toBeGreaterThanOrEqual(2);
      expect(length).toBeLessThanOrEqual(4);
    }
  });

  it("splits Japanese at punctuation and attaches the punctuation to the preceding chunk", () => {
    const spans = tokenizeCaptionWords("こんにちは。ありがとう！さようなら", 0, 9);
    expect(joined(spans)).toBe("こんにちは。ありがとう！さようなら");
    const chunks = words(spans);
    expect(chunks.some((chunk) => chunk.endsWith("。"))).toBe(true);
    expect(chunks.some((chunk) => chunk.endsWith("！"))).toBe(true);
    expect(chunks.every((chunk) => !/^[。！、]/u.test(chunk))).toBe(true);
    for (const chunk of chunks) expect(Array.from(chunk).length).toBeLessThanOrEqual(5);
    expectWellFormed(spans, 0, 9);
  });

  it("handles Japanese mixed with spaces and Latin words", () => {
    const spans = tokenizeCaptionWords("これは iPhone 15 の新機能です", 1, 5);
    expect(joined(spans)).toBe("これは iPhone 15 の新機能です");
    const chunks = words(spans);
    expect(chunks).toContain("iPhone");
    expect(chunks).toContain("15");
    expectWellFormed(spans, 1, 5);
    const mixed = words(tokenizeCaptionWords("Hello世界", 0, 1));
    expect(mixed).toEqual(["Hello", "世界"]);
  });

  it("is safe with CJK + emoji (surrogate pairs, ZWJ sequences, flags)", () => {
    const text = "最高😀😀😀😀😀👨‍👩‍👧🇯🇵です";
    const spans = tokenizeCaptionWords(text, 0, 4);
    expect(joined(spans)).toBe(text);
    for (const span of spans) expect(hasLoneSurrogate(span.text)).toBe(false);
    expectWellFormed(spans, 0, 4);
    const emojiOnly = tokenizeCaptionWords("😀😀😀", 0, 3);
    expect(joined(emojiOnly)).toBe("😀😀😀");
    expect(emojiOnly.length).toBe(1);
    // the family emoji stays in one chunk
    expect(words(spans).filter((chunk) => chunk.includes("👨")).every((chunk) => chunk.includes("👨‍👩‍👧"))).toBe(true);
  });

  it("is deterministic", () => {
    const text = "今日は晴れ。Let's go! 行こう😀";
    expect(tokenizeCaptionWords(text, 0.3, 7.7)).toEqual(tokenizeCaptionWords(text, 0.3, 7.7));
  });

  it("returns [] for empty text and one whitespace span for whitespace-only text", () => {
    expect(tokenizeCaptionWords("", 0, 1)).toEqual([]);
    const blank = tokenizeCaptionWords(" \n\t ", 1, 3);
    expect(blank).toEqual([{ text: " \n\t ", start: 1, end: 3, isWhitespace: true }]);
    expect(activeWordIndexAt(blank, 2)).toBe(-1);
  });

  it("handles a single word and a single code point", () => {
    expect(tokenizeCaptionWords("Word", 5, 6)).toEqual([{ text: "Word", start: 5, end: 6, isWhitespace: false }]);
    expect(tokenizeCaptionWords("あ", 5, 6)).toEqual([{ text: "あ", start: 5, end: 6, isWhitespace: false }]);
  });

  it("collapses invalid or inverted windows to zero-width spans at the start (never NaN)", () => {
    for (const [start, end] of [[3, 1], [2, 2], [1, NaN], [0, Infinity], [-Infinity, -Infinity]] as const) {
      const spans = tokenizeCaptionWords("one two 三つ四つ", start, end);
      expect(joined(spans)).toBe("one two 三つ四つ");
      for (const span of spans) {
        expect(Number.isFinite(span.start)).toBe(true);
        expect(span.end).toBeGreaterThanOrEqual(span.start);
      }
      expect(activeWordIndexAt(spans, Number.isFinite(start) ? start : 0)).toBe(-1);
    }
    // finite start survives; non-finite start falls back to 0 (a valid end then still gives a real window)
    expect(tokenizeCaptionWords("a b", Infinity, 1).at(-1)!.end).toBe(1);
    expect(tokenizeCaptionWords("a b", NaN, 4)[0].start).toBe(0);
    expect(tokenizeCaptionWords("a b", NaN, 4).at(-1)!.end).toBe(4);
  });

  it("keeps spans contiguous and ending exactly at endTime for awkward floats", () => {
    const spans = tokenizeCaptionWords("a bb ccc dddd eeeee ffffff ggggggg", 0.1, 0.7000000000000001);
    expectWellFormed(spans, 0.1, 0.7000000000000001);
  });
});

describe("activeWordIndexAt", () => {
  const spans = tokenizeCaptionWords("one two three", 0, 10);

  it("returns the word under the playhead using [start, end)", () => {
    expect(activeWordIndexAt(spans, 0)).toBe(0);
    expect(activeWordIndexAt(spans, 1.9)).toBe(0);
    const [one, , two] = spans;
    expect(activeWordIndexAt(spans, one.end)).toBe(2);
    expect(activeWordIndexAt(spans, two.start)).toBe(2);
    expect(activeWordIndexAt(spans, two.end - 1e-9)).toBe(2);
    expect(activeWordIndexAt(spans, two.end)).toBe(4);
    expect(activeWordIndexAt(spans, 9.999)).toBe(4);
  });

  it("never selects whitespace and returns -1 outside the window", () => {
    for (let t = 0; t < 10; t += 0.1) expect(spans[activeWordIndexAt(spans, t)]?.isWhitespace).toBe(false);
    expect(activeWordIndexAt(spans, -0.001)).toBe(-1);
    expect(activeWordIndexAt(spans, 10)).toBe(-1);
    expect(activeWordIndexAt(spans, 99)).toBe(-1);
  });

  it("returns -1 for NaN / Infinity and for an empty list", () => {
    expect(activeWordIndexAt(spans, NaN)).toBe(-1);
    expect(activeWordIndexAt(spans, Infinity)).toBe(-1);
    expect(activeWordIndexAt(spans, -Infinity)).toBe(-1);
    expect(activeWordIndexAt([], 1)).toBe(-1);
  });

  it("sweeps monotonically across Japanese chunks", () => {
    const jp = tokenizeCaptionWords("今日はとても良い天気ですね。散歩に行きましょう", 0, 8);
    let last = -1;
    for (let t = 0; t < 8; t += 0.05) {
      const index = activeWordIndexAt(jp, t);
      expect(index).toBeGreaterThanOrEqual(last);
      last = index;
    }
    expect(last).toBe(jp.length - 1);
  });
});

describe("sliceSpansToCodePoints", () => {
  it("keeps the concatenation equal to sliceCodePoints of the whole text", () => {
    const text = "A😀 世界 end";
    const spans = tokenizeCaptionWords(text, 0, 5);
    for (let n = 0; n <= countGraphemes(text) + 1; n += 1) {
      expect(joined(sliceSpansToCodePoints(spans, n))).toBe(sliceCodePoints(text, n));
    }
    expect(sliceSpansToCodePoints(spans, null)).toEqual(spans);
  });
});

describe("word highlight presets", () => {
  it("offers four presets with AA contrast between the word colour and its chip", () => {
    expect(WORD_HIGHLIGHT_PRESETS).toHaveLength(4);
    expect(new Set(WORD_HIGHLIGHT_PRESETS.map((preset) => preset.id)).size).toBe(4);
    expect(WORD_HIGHLIGHT_PRESETS.map((preset) => preset.activeColor)).toEqual(["#FFE600", "#22E58B", "#FF5E6C", "#38BDF8"]);
    for (const preset of WORD_HIGHLIGHT_PRESETS) {
      expect(contrastRatio(preset.activeColor, preset.activeBackgroundColor), preset.id).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("builds an enabled style from a preset and recognises it again", () => {
    const style = wordHighlightFromPreset("mint-glow");
    expect(style).toEqual({ enabled: true, activeColor: "#22E58B", activeBackgroundColor: "#111111" });
    expect(wordHighlightPresetOf(style)?.id).toBe("mint-glow");
    expect(wordHighlightPresetOf({ ...style, activeColor: "#22e58b" })?.id).toBe("mint-glow");
    expect(wordHighlightPresetOf({ enabled: true, activeColor: "#123456" })).toBeUndefined();
    expect(wordHighlightPresetOf(undefined)).toBeUndefined();
    expect(wordHighlightFromPreset("nope").activeColor).toBe("#FFE600");
    expect(wordHighlightFromPreset().activeColor).toBe("#FFE600");
  });
});

describe("caption entrance presets", () => {
  it("covers none / fade / pop / slide / typewriter with valid animations", () => {
    expect(CAPTION_ENTRANCE_PRESETS.map((preset) => preset.id)).toEqual(["none", "fade", "pop", "slide", "typewriter"]);
    expect(CAPTION_ENTRANCE_PRESETS[0].animation).toBeUndefined();
    for (const preset of CAPTION_ENTRANCE_PRESETS.slice(1)) {
      expect(ALL_TYPES).toContain(preset.animation!.type);
      expect(preset.animation!.duration).toBeGreaterThan(0);
      expect(captionEntranceIdOf(preset.animation)).toBe(preset.id);
    }
    expect(captionEntranceIdOf(undefined)).toBe("none");
    expect(captionEntranceIdOf({ type: "glitch", duration: 1 })).toBe("none");
  });
});

describe("astra review regressions (2A)", () => {
  const typewriterClip = (text: string, start: number, end: number, duration = 0.6) =>
    ({ text, startTime: start, endTime: end, animationIn: { type: "typewriter" as const, duration } });

  it("1-char text on a 0.5s clip with typewriter 0.6s is fully visible inside the clip", () => {
    const o = typewriterClip("字", 0, 0.5);
    expect(evaluateTextAnimation(o, 0).visibleCodePoints).toBe(0);
    expect(evaluateTextAnimation(o, 0.25).visibleCodePoints).toBe(1);
    expect(evaluateTextAnimation(o, 0.4999).visibleCodePoints).toBe(1);
    expect(sliceCodePoints("字", evaluateTextAnimation(o, 0.4).visibleCodePoints)).toBe("字");
    expect(evaluateTextAnimation(o, 0.5).visibleCodePoints).toBeNull();
  });

  it("missing / non-string activeColor does not throw in wordHighlightPresetOf", () => {
    expect(wordHighlightPresetOf({ enabled: true } as never)).toBeUndefined();
    expect(wordHighlightPresetOf({ enabled: true, activeColor: undefined } as never)).toBeUndefined();
    expect(wordHighlightPresetOf({ enabled: true, activeColor: 42 } as never)).toBeUndefined();
    expect(wordHighlightPresetOf(undefined)).toBeUndefined();
    expect(wordHighlightPresetOf(wordHighlightFromPreset("mint-glow"))?.id).toBe("mint-glow");
  });

  it('"A B" on a 0.5s clip: typewriter 0.6s + highlight shows and highlights B at 0.4s', () => {
    const text = "A B";
    const o = typewriterClip(text, 0, 0.5);
    expect(evaluateTextAnimation(o, 0).visibleCodePoints).toBe(0);
    const visible = evaluateTextAnimation(o, 0.4).visibleCodePoints;
    expect(sliceCodePoints(text, visible)).toBe("A B");
    const spans = tokenizeCaptionWords(text, 0, 0.5);
    const active = activeWordIndexAt(spans, 0.4);
    expect(spans[active].text).toBe("B");
    const shownSpans = sliceSpansToCodePoints(spans, visible);
    expect(joined(shownSpans)).toBe("A B");
    expect(shownSpans.some((span) => span.text === "B")).toBe(true);
    // everything is visible once the entrance window has ended
    expect(evaluateTextAnimation(o, 0.5).visibleCodePoints).toBeNull();
  });

  it("ZWJ emoji is one grapheme: never split by slice, typewriter or span slicing", () => {
    const tech = "👩‍💻";
    expect(countGraphemes(tech)).toBe(1);
    expect(sliceCodePoints(tech, 1)).toBe(tech);
    expect(sliceCodePoints(tech, 0)).toBe("");
    const text = `A${tech}B`;
    expect(countGraphemes(text)).toBe(3);
    expect(sliceCodePoints(text, 2)).toBe(`A${tech}`);
    const o = typewriterClip(text, 0, 3, 3);
    for (let step = 0; step <= 30; step += 1) {
      const { visibleCodePoints } = evaluateTextAnimation(o, step * 0.1);
      const shown = sliceCodePoints(text, visibleCodePoints);
      expect(["", "A", `A${tech}`, text]).toContain(shown);
      const fromSpans = joined(sliceSpansToCodePoints(tokenizeCaptionWords(text, 0, 3), visibleCodePoints));
      expect(fromSpans).toBe(shown);
    }
  });

  it('half-width dakuten stays with its base: "あｶﾞいう" typewriter 0.6s + highlight shows "あｶﾞ" at 0.2s', () => {
    const text = "あｶﾞいう";
    expect(splitGraphemes(text)).toEqual(["あ", "ｶﾞ", "い", "う"]);
    const o = typewriterClip(text, 0, 0.5);
    const visible = evaluateTextAnimation(o, 0.2).visibleCodePoints;
    expect(sliceCodePoints(text, visible)).toBe("あｶﾞ");
    const spans = tokenizeCaptionWords(text, 0, 0.5);
    for (const span of spans) expect(span.text.startsWith("\uFF9E")).toBe(false);
    expect(joined(sliceSpansToCodePoints(spans, visible))).toBe("あｶﾞ");
    for (const t of [0, 0.05, 0.1, 0.2, 0.3, 0.4, 0.49]) {
      const shown = joined(sliceSpansToCodePoints(spans, evaluateTextAnimation(o, t).visibleCodePoints));
      expect(shown).toBe(sliceCodePoints(text, evaluateTextAnimation(o, t).visibleCodePoints));
      expect(shown.endsWith("ｶ")).toBe(false);
    }
  });

  it('timing weights count graphemes: "A B 👩‍💻👩‍💻👩‍💻" shows and highlights B during its active window', () => {
    const text = "A B 👩‍💻👩‍💻👩‍💻";
    const o = typewriterClip(text, 0, 0.5);
    const spans = tokenizeCaptionWords(text, 0, 0.5);
    const bIndex = spans.findIndex((span) => span.text === "B");
    const b = spans[bIndex];
    // A, B and the 3 emoji weigh 1 + 1 + 3 graphemes → B owns [0.1, 0.2).
    expect(b.start).toBeCloseTo(0.1, 10);
    expect(b.end).toBeCloseTo(0.2, 10);
    // Code point weights (emoji = 3 each) shrank B to [0.045, 0.091), where typewriter had not revealed it yet.
    for (const t of [(b.start + b.end) / 2, 0.18, b.end - 1e-6]) {
      expect(activeWordIndexAt(spans, t)).toBe(bIndex);
      const shown = sliceSpansToCodePoints(spans, evaluateTextAnimation(o, t).visibleCodePoints);
      expect(shown.some((span) => span.text === "B")).toBe(true);
    }
  });

  describe("without Intl.Segmenter", () => {
    const withoutSegmenter = (run: () => void) => {
      const descriptor = Object.getOwnPropertyDescriptor(Intl, "Segmenter");
      Object.defineProperty(Intl, "Segmenter", { value: undefined, configurable: true, writable: true });
      try {
        run();
      } finally {
        if (descriptor) Object.defineProperty(Intl, "Segmenter", descriptor);
        else delete (Intl as { Segmenter?: unknown }).Segmenter;
      }
    };

    it("keeps ZWJ, combining marks, dakuten, variation selectors, skin tones and flags as single clusters", () => {
      splitGraphemes("warm the cache 👩‍💻");
      withoutSegmenter(() => {
        expect(splitGraphemes("👩‍💻")).toEqual(["👩‍💻"]);
        expect(sliceCodePoints("👩‍💻", 1)).toBe("👩‍💻");
        expect(splitGraphemes("e\u0301x")).toEqual(["e\u0301", "x"]);
        expect(splitGraphemes("あｶﾞﾊﾟ")).toEqual(["あ", "ｶﾞ", "ﾊﾟ"]);
        expect(splitGraphemes("❤️☺︎")).toEqual(["❤️", "☺︎"]);
        expect(splitGraphemes("👍🏽a")).toEqual(["👍🏽", "a"]);
        expect(splitGraphemes("🇯🇵🇺🇸🇫")).toEqual(["🇯🇵", "🇺🇸", "🇫"]);
        expect(splitGraphemes("👨‍👩‍👧‍👦!")).toEqual(["👨‍👩‍👧‍👦", "!"]);
        expect(countGraphemes("A B 👩‍💻👩‍💻👩‍💻")).toBe(7);
        expect(joined(tokenizeCaptionWords("あｶﾞいう", 0, 1))).toBe("あｶﾞいう");
        for (const span of tokenizeCaptionWords("あｶﾞいう", 0, 1)) expect(span.text.startsWith("\uFF9E")).toBe(false);
      });
      expect(splitGraphemes("👩‍💻")).toEqual(["👩‍💻"]);
    });
  });

  it("an animationIn with a missing / invalid type never compresses a valid animationOut", () => {
    const clip = { text: "Hello", startTime: 0, endTime: 4 };
    for (const badIn of [{ duration: 10 }, { type: "bogus", duration: 10 }, { type: "none", duration: 10 }]) {
      const o = { ...clip, animationIn: badIn as never, animationOut: { type: "fade-out" as const, duration: 2 } };
      expect(evaluateTextAnimation(o, 1.9)).toEqual(REST);
      expect(evaluateTextAnimation(o, 3).opacity).toBeCloseTo(0.5, 10);
      expect(evaluateTextAnimation(o, 4).opacity).toBe(0);
    }
    const noOut = { ...clip, animationIn: { type: "fade-in" as const, duration: 2 }, animationOut: { duration: 10 } as never };
    expect(evaluateTextAnimation(noOut, 1).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(noOut, 3.9)).toEqual(REST);
  });

  it("1e308 durations do not overflow: they clamp to the clip and split it evenly", () => {
    const o = {
      text: "Hello", startTime: 0, endTime: 1,
      animationIn: { type: "fade-in" as const, duration: 1e308 }, animationOut: { type: "fade-out" as const, duration: 1e308 },
    };
    expect(evaluateTextAnimation(o, 0).opacity).toBe(0);
    expect(evaluateTextAnimation(o, 0.25).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(o, 0.5)).toEqual(REST);
    expect(evaluateTextAnimation(o, 0.75).opacity).toBeCloseTo(0.5, 10);
    for (const t of [0, 0.1, 0.5, 0.9, 1]) expectFinite(evaluateTextAnimation(o, t));
    const mixed = { ...o, animationIn: { type: "fade-in" as const, duration: Number.MAX_VALUE }, animationOut: { type: "fade-out" as const, duration: 1 } };
    for (const t of [0, 0.3, 0.7, 1]) expectFinite(evaluateTextAnimation(mixed, t));
  });
});
