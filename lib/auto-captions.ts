import type { TextOverlay } from "./editor-context";
import type { CaptionWord } from "../shared/caption-transcription";

export type CaptionCue = { start: number; end: number; text: string };
export type CaptionStylePresetId = "classic-outline" | "highlight-yellow" | "cinema-box" | "neon-pop";
export const CAPTION_ID_PREFIX = "caption";

export type CaptionStyle = Readonly<
  Pick<TextOverlay, "color" | "fontSize" | "bold" | "y">
  & Partial<Pick<TextOverlay, "italic" | "outline" | "background" | "alignment" | "fontFamily" | "shadow" | "letterSpacing" | "lineHeight">>
  & Partial<Pick<TextOverlay, "animationIn" | "animationOut" | "wordHighlight">>
>;

export type CaptionStylePreset = Readonly<{
  id: CaptionStylePresetId;
  label: string;
  color: string;
  fontSize: number;
  bold: boolean;
  outline: Readonly<NonNullable<TextOverlay["outline"]>> | undefined;
  background: Readonly<NonNullable<TextOverlay["background"]>> | undefined;
  y: number;
  alignment: "center";
}>;

export const CAPTION_STYLE_PRESETS: readonly CaptionStylePreset[] = [
  {
    id: "classic-outline", label: "白縁標準", color: "#FFFFFF", fontSize: 28, bold: true,
    outline: { color: "#111111", width: 2 }, background: undefined, y: 82, alignment: "center",
  },
  {
    id: "highlight-yellow", label: "黄色強調", color: "#FFDF59", fontSize: 30, bold: true,
    outline: { color: "#171205", width: 2 }, background: undefined, y: 82, alignment: "center",
  },
  {
    id: "cinema-box", label: "黒帯字幕", color: "#FFFFFF", fontSize: 24, bold: false,
    outline: undefined, background: { color: "#000000", opacity: 0.88, paddingH: 12, paddingV: 5, borderRadius: 4 },
    y: 84, alignment: "center",
  },
  {
    id: "neon-pop", label: "ネオン", color: "#62FFE4", fontSize: 32, bold: true,
    outline: { color: "#50209C", width: 3 }, background: undefined, y: 80, alignment: "center",
  },
];

const SRT_TIMESTAMP = /^(\d+):([0-5]\d):([0-5]\d)[,.](\d{3})$/u;
const VTT_TIMESTAMP = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/u;
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0", lrm: "\u200e", rlm: "\u200f",
};

// Single pass so "&amp;#x65E5;" yields the literal "&#x65E5;". Out-of-range or surrogate
// code points (and absurdly long digit runs) are left as written.
function decodeEntity(entity: string, name: string | undefined, decimal: string | undefined, hex: string | undefined): string {
  if (name !== undefined) return ENTITIES[name];
  const codePoint = decimal !== undefined ? Number(decimal) : parseInt(hex ?? "", 16);
  return Number.isSafeInteger(codePoint) && codePoint >= 1 && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)
    ? String.fromCodePoint(codePoint)
    : entity;
}

function parseTimestamp(value: string, vtt: boolean): number {
  const match = (vtt ? VTT_TIMESTAMP : SRT_TIMESTAMP).exec(value);
  if (!match) return NaN;
  const [, hours = "0", minutes, seconds, fraction] = match;
  const ms = ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 + Number(fraction);
  return Number.isSafeInteger(ms) ? ms / 1000 : NaN;
}

const normalizeSubtitleInput = (input: string): string => input.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").trim();
export const isVttText = (normalized: string): boolean => /^WEBVTT(?:[ \t]|\n|$)/u.test(normalized);

/**
 * Parses SRT / VTT text. Every non-empty cue block that cannot become a valid cue (malformed or
 * inverted timing, empty text) is returned verbatim in `invalidBlocks` so callers never lose it silently.
 */
export function parseSubtitlesDetailed(input: string): { cues: CaptionCue[]; invalidBlocks: string[] } {
  const normalized = normalizeSubtitleInput(input);
  const blocks = normalized.split(/\n(?:[^\S\n]*\n)+/u);
  const vtt = isVttText(normalized);
  const cues: CaptionCue[] = [];
  const invalidBlocks: string[] = [];
  // A VTT header block normally ends at a blank line, but a missing one lets the first cue run into it.
  // Recover that cue (with its optional identifier line) instead of dropping the whole header block.
  const headerLines = vtt ? blocks[0].split("\n") : [];
  const runOn = headerLines.findIndex((line, index) => index > 0 && line.includes("-->"));
  const cueBlocks = vtt
    ? [...(runOn > 0 ? [headerLines.slice(Math.max(1, runOn - 1)).join("\n")] : []), ...blocks.slice(1)]
    : blocks;
  for (const block of cueBlocks) {
    if (!block.trim()) continue;
    const [first, ...rest] = block.split("\n");
    if (vtt && (/^NOTE(?:[ \t]|$)/u.test(first) || ["STYLE", "REGION"].includes(first.trimEnd()))) continue;
    const [timing, ...lines] = first.includes("-->") ? [first, ...rest] : rest;
    const match = /^(\S+)[ \t]+-->[ \t]+(\S+)([ \t]+.*)?$/u.exec(timing?.trim() ?? "");
    const start = match && (vtt || !match[3]) ? parseTimestamp(match[1], vtt) : NaN;
    const end = match && (vtt || !match[3]) ? parseTimestamp(match[2], vtt) : NaN;
    const text = lines.join("\n")
      .replace(/<\/?[a-z][^<>]*>|<\d[\d:.]*>/giu, "")
      .replace(/&(?:(amp|lt|gt|quot|apos|nbsp|lrm|rlm)|#(\d+)|#[xX]([0-9a-fA-F]+));/gu, decodeEntity)
      .trim();
    if (text && Number.isFinite(start) && Number.isFinite(end) && end > start) cues.push({ start, end, text });
    else invalidBlocks.push(block);
  }
  return { cues, invalidBlocks };
}

export function parseSubtitles(input: string): CaptionCue[] {
  return parseSubtitlesDetailed(input).cues;
}

export function formatTimestamp(ms: number, separator: "," | "."): string {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  const fraction = String(ms % 1000).padStart(3, "0");
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":") + separator + fraction;
}

function subtitleEntries(overlays: readonly TextOverlay[], separator: "," | "."): string[] {
  return overlays
    .filter(({ startTime, endTime }) => startTime >= 0 && endTime > startTime)
    .sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime)
    .flatMap(({ startTime, endTime, text }) => {
      const start = Math.round(startTime * 1000);
      const end = Math.round(endTime * 1000);
      const body = text.trim().replace(/\r\n?/gu, "\n").replace(/\n(?:[^\S\n]*\n)+/gu, "\n")
        .replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || !body) return [];
      return [`${formatTimestamp(start, separator)} --> ${formatTimestamp(end, separator)}\n${body}`];
    });
}

/**
 * Overlays to export. A legacy project shows its single caption from `textInput` with no overlays,
 * so that text is exported as one overlay spanning the timeline (same identity when nothing is synthesized).
 */
export function exportableCaptionOverlays(
  overlays: readonly TextOverlay[],
  legacy: { text: string; color: string; fontSize: number },
  timelineDuration: number | undefined,
): readonly TextOverlay[] {
  const text = legacy.text.trim();
  if (overlays.length > 0 || !text || timelineDuration === undefined || !(timelineDuration > 0) || !Number.isFinite(timelineDuration)) return overlays;
  return [{
    id: "legacy-text", text, fontSize: legacy.fontSize, color: legacy.color, position: "bottom",
    bold: false, italic: false, x: 10, y: 80, rotation: 0, startTime: 0, endTime: timelineDuration,
  }];
}

export function formatSrt(overlays: readonly TextOverlay[]): string {
  const entries = subtitleEntries(overlays, ",");
  return entries.length ? entries.map((entry, index) => `${index + 1}\n${entry}`).join("\n\n") + "\n" : "";
}

export function formatVtt(overlays: readonly TextOverlay[]): string {
  const entries = subtitleEntries(overlays, ".");
  return "WEBVTT\n\n" + (entries.length ? entries.join("\n\n") + "\n" : "");
}

const graphemeSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : undefined;

// Cover flag pairs, emoji ZWJ sequences, modifiers, subdivision tag flags (U+E0020-E007F),
// NFD Hangul Jamo and precomposed Hangul syllables (+ trailing Jamo T), combining marks and Indic virama conjuncts (क्ष) on Hermes.
const CAPTION_GRAPHEME = /\p{Regional_Indicator}{2}[\p{M}︎️‌‍]*|\p{Extended_Pictographic}[\p{M}\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}[\p{M}\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*)*\u200D?|(?:[\u1100-\u115F\uA960-\uA97C]*(?:[\uAC00-\uD7A3][\u1160-\u11A7\uD7B0-\uD7C6]*|[\u1160-\u11A7\uD7B0-\uD7C6]+)[\u11A8-\u11FF\uD7CB-\uD7FB]*|[\u1100-\u115F\uA960-\uA97C]+|[\u11A8-\u11FF\uD7CB-\uD7FB]+)[\p{M}\u200C\u200D]*|.(?:[\p{M}\u200C\u200D]*[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D4D][\u200C\u200D]?\p{L})*[\p{M}\u200C\u200D]*/gsu;

function captionGraphemes(text: string): string[] {
  return graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(text), ({ segment }) => segment)
    : text.match(CAPTION_GRAPHEME) ?? [];
}

function splitCaption(text: string, limit: number): string[] {
  const characters = captionGraphemes(text);
  const chunks: string[] = [];
  let from = 0;
  while (from < characters.length) {
    let end = Math.min(from + limit, characters.length);
    if (end < characters.length && !/\s/u.test(characters[end])) {
      for (let boundary = end; boundary > from + 1; boundary--) {
        if (/[。！？、\s]/u.test(characters[boundary - 1])) {
          end = boundary;
          break;
        }
      }
    }
    while (end < characters.length && /\s/u.test(characters[end])) end++;
    chunks.push(characters.slice(from, end).join(""));
    from = end;
  }
  return chunks;
}

const MIN_WORD_CUE_SEC = 0.1;

export function cuesFromWhisperWords(
  words: readonly CaptionWord[],
  { language, maxChars, maxDurationSec = 3.5 }: { language?: string; maxChars?: number; maxDurationSec?: number } = {},
): CaptionCue[] {
  // Whisper can return the language name instead of its ISO code.
  const languageName = language?.trim() ?? "";
  const japanese = /^(?:ja(?:[-_].+)?|japanese)$/iu.test(languageName);
  const noSpaceLanguage = japanese || /^(?:(?:zh|th)(?:[-_].+)?|chinese|thai)$/iu.test(languageName);
  const defaultChars = japanese ? 18 : 32;
  const charLimit = maxChars !== undefined && Number.isFinite(maxChars) && maxChars >= 1 ? Math.floor(maxChars) : defaultChars;
  const durationLimit = Number.isFinite(maxDurationSec) && maxDurationSec > 0 ? maxDurationSec : 3.5;
  const cues: CaptionCue[] = [];
  const needsSpaceBefore = (previous: string, text: string) => noSpaceLanguage
    ? /[A-Za-z]$/u.test(previous) && /^[A-Za-z]/u.test(text)
    : !/^[,.;:!?。、！？)\]}”’]/u.test(text);
  const emit = (done: CaptionCue) => cues.push(done);
  let cue: CaptionCue | undefined;
  for (const { word, start, end } of words) {
    const text = word.trim().replace(/\s+/gu, " ");
    if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
    if (cue) {
      const joined = cue.text + (needsSpaceBefore(cue.text, text) ? " " : "") + text;
      const cueEnd = Math.max(cue.end, end);
      if (start - cue.end >= 0.6 - 1e-9 || cueEnd - cue.start > durationLimit + 1e-9
        || captionGraphemes(joined).length > charLimit) {
        emit(cue);
        cue = undefined;
      } else {
        cue = { start: cue.start, end: cueEnd, text: joined };
      }
    }
    cue ??= { start, end, text };
    if (/[。！？.!?]["'”’」』)\]}]*$/u.test(cue.text)) {
      emit(cue);
      cue = undefined;
    }
  }
  if (cue) emit(cue);
  // Resolve zero-duration cues (end > start is required for overlays and subtitle export) from the
  // back so a bump never overlaps the next cue and chains at one timestamp collapse into it.
  const resolved: CaptionCue[] = [];
  for (let index = cues.length - 1; index >= 0; index--) {
    const current = cues[index];
    const next = resolved[0];
    if (current.end > current.start) resolved.unshift(current);
    else if (!next) resolved.unshift({ ...current, end: Number((current.start + MIN_WORD_CUE_SEC).toFixed(3)) });
    else if (next.start > current.start) {
      resolved.unshift({ ...current, end: Math.min(Number((current.start + MIN_WORD_CUE_SEC).toFixed(3)), next.start) });
    } else {
      resolved[0] = {
        start: Math.min(current.start, next.start), end: next.end,
        text: current.text + (needsSpaceBefore(current.text, next.text) ? " " : "") + next.text,
      };
    }
  }
  return resolved;
}

export function cuesFromWhisperSegments(
  segments: readonly CaptionCue[],
  { maxCharsPerCue = 24, minCueDuration = 0.8 }: { maxCharsPerCue?: number; minCueDuration?: number } = {},
): CaptionCue[] {
  const limit = Number.isFinite(maxCharsPerCue) ? Math.max(1, Math.floor(maxCharsPerCue)) : 24;
  const minimum = Number.isFinite(minCueDuration) ? Math.max(0, minCueDuration) : 0.8;
  return segments.flatMap(({ start, end, text }) => {
    const first = Math.max(0, start);
    const duration = end - first;
    const body = text.trim().replace(/\s+/gu, " ");
    if (!body || !Number.isFinite(start) || !Number.isFinite(end) || duration <= 0) return [];

    const parts = splitCaption(body, limit);
    const count = minimum > 0 ? Math.min(parts.length, Math.max(1, Math.floor(duration / minimum))) : parts.length;
    const chunks = Array.from({ length: count }, (_, index) => {
      const from = Math.floor(index * parts.length / count);
      const to = Math.floor((index + 1) * parts.length / count);
      return parts.slice(from, to).join("").trim();
    }).filter(Boolean);
    const lengths = chunks.map((chunk) => captionGraphemes(chunk).length);
    const totalLength = lengths.reduce((sum, length) => sum + length, 0);
    let cursor = first;
    let consumed = 0;
    return chunks.flatMap((chunk, index) => {
      consumed += lengths[index];
      const remaining = chunks.length - index - 1;
      const target = first + duration * (consumed / totalLength);
      const next = remaining ? Math.min(end - remaining * minimum, Math.max(cursor + minimum, target)) : end;
      const cue = { start: cursor, end: next, text: chunk };
      cursor = next;
      return cue.end > cue.start ? [cue] : [];
    });
  });
}

function timelineUpperBound(timelineDuration: number | undefined): number {
  return timelineDuration !== undefined && Number.isFinite(timelineDuration) ? Math.max(0, timelineDuration) : Infinity;
}

function clampCue({ start, end, text }: CaptionCue, upper: number): { startTime: number; endTime: number; body: string } | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  const startTime = Math.min(upper, Math.max(0, start));
  const endTime = Math.min(upper, Math.max(0, end));
  const body = text.trim();
  return endTime > startTime && body ? { startTime, endTime, body } : undefined;
}

export type CaptionImportResult = { addedCount: number; skippedCues: readonly CaptionCue[] };

/** Splits cues into those that survive clamping to the timeline and those that fall outside it. */
export function partitionCuesByDuration(
  cues: readonly CaptionCue[],
  timelineDuration: number | undefined,
): { inRange: CaptionCue[]; skipped: CaptionCue[] } {
  const upper = timelineUpperBound(timelineDuration);
  const inRange: CaptionCue[] = [];
  const skipped: CaptionCue[] = [];
  for (const cue of cues) (clampCue(cue, upper) ? inRange : skipped).push(cue);
  return { inRange, skipped };
}

/** Formats a cue as one re-importable subtitle block (SRT, or VTT when `vtt`), escaping markup like the exporters. */
export function formatCueBlock({ start, end, text }: CaptionCue, vtt = false): string {
  const separator = vtt ? "." : ",";
  const body = text.trim().replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  return `${formatTimestamp(Math.round(Math.max(0, start) * 1000), separator)} --> ${formatTimestamp(Math.round(Math.max(0, end) * 1000), separator)}\n${body}`;
}

export type CaptionImportPlan = {
  /** Text the input box should hold afterwards. */
  source: string;
  /** True when anything was left unimported, so the input should show its error state. */
  incomplete: boolean;
  message: string;
};

function captionImportMessage(addedCount: number, invalidCount: number, outOfRangeCount: number): string {
  const skippedTotal = invalidCount + outOfRangeCount;
  const reasons = [
    invalidCount > 0 ? `形式不正 ${invalidCount} 件` : "",
    outOfRangeCount > 0 ? `動画の長さ外 ${outOfRangeCount} 件` : "",
  ].filter(Boolean).join("、");
  if (addedCount > 0) {
    return skippedTotal > 0
      ? `${addedCount} 件の字幕を追加しました。未追加の ${skippedTotal} 件（${reasons}）は入力欄に残しました。修正してもう一度追加してください。`
      : `${addedCount} 件の字幕を追加しました。`;
  }
  if (invalidCount === 0 && outOfRangeCount > 0) {
    return `${outOfRangeCount} 件の字幕はすべて動画の長さ外のため追加できませんでした。時刻を確認してください。`;
  }
  return skippedTotal > 0
    ? `追加できる字幕がありません（${reasons}）。時刻と字幕の形式を確認してください。`
    : "有効な字幕がありません。時刻と字幕の形式を確認してください。";
}

/**
 * Decides what the input box keeps after an import. After a partial import it holds only the blocks that were
 * not imported (invalid first, then out-of-range), so fixing them and importing again cannot duplicate captions
 * that were already added. When nothing was added the input is left untouched.
 */
export function planCaptionImport(source: string, invalidBlocks: readonly string[], result: CaptionImportResult): CaptionImportPlan {
  const outOfRangeCount = result.skippedCues.length;
  const message = captionImportMessage(result.addedCount, invalidBlocks.length, outOfRangeCount);
  if (result.addedCount === 0) return { source, incomplete: true, message };
  if (invalidBlocks.length + outOfRangeCount === 0) return { source: "", incomplete: false, message };
  const vtt = isVttText(normalizeSubtitleInput(source));
  const remaining = [...invalidBlocks, ...result.skippedCues.map((cue) => formatCueBlock(cue, vtt))].join("\n\n");
  return { source: vtt ? `WEBVTT\n\n${remaining}` : remaining, incomplete: true, message };
}

export function buildCaptionOverlays(
  cues: readonly CaptionCue[],
  preset: CaptionStylePresetId | CaptionStyle = "classic-outline",
  { timelineDuration, idPrefix = CAPTION_ID_PREFIX }: { timelineDuration?: number; idPrefix?: string } = {},
): TextOverlay[] {
  const style: CaptionStyle = typeof preset === "string"
    ? CAPTION_STYLE_PRESETS.find(({ id }) => id === preset) ?? CAPTION_STYLE_PRESETS[0]
    : preset;
  const { color, fontSize, bold, italic = false, outline, background, y, alignment = "center", fontFamily, shadow, letterSpacing, lineHeight, animationIn, animationOut, wordHighlight } = style;
  const upper = timelineUpperBound(timelineDuration);
  return cues.flatMap((cue, index) => {
    const clamped = clampCue(cue, upper);
    if (!clamped) return [];
    const { startTime, endTime, body } = clamped;
    return [{
      id: `${idPrefix}-${index + 1}`,
      text: body,
      startTime, endTime,
      position: "bottom",
      x: 10, y, rotation: 0, italic,
      color, fontSize, bold, alignment,
      outline: outline && { ...outline },
      background: background && { ...background },
      ...(fontFamily !== undefined && { fontFamily }),
      ...(shadow && { shadow: { ...shadow } }),
      ...(letterSpacing !== undefined && { letterSpacing }),
      ...(lineHeight !== undefined && { lineHeight }),
      ...(animationIn && { animationIn: { ...animationIn } }),
      ...(animationOut && { animationOut: { ...animationOut } }),
      ...(wordHighlight && { wordHighlight: { ...wordHighlight } }),
      isCaption: true,
    }];
  });
}

export function isCaptionOverlay(overlay: Pick<TextOverlay, "id" | "isCaption">): boolean {
  return overlay.isCaption === true || /^caption-\d+$/u.test(overlay.id);
}

export function isTextOverlayVisibleAt(overlay: TextOverlay, time: number): boolean {
  const gated = overlay.timed === true || isCaptionOverlay(overlay);
  return !gated || (overlay.startTime <= time && time < overlay.endTime);
}
