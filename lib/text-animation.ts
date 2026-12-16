/**
 * Text / caption motion engine (pure TypeScript, no React Native runtime dependency).
 *
 * - `evaluateTextAnimation` turns an overlay's `animationIn` / `animationOut` into a deterministic
 *   per-frame visual state (opacity, offset, scale, rotation, typewriter length).
 * - `tokenizeCaptionWords` / `activeWordIndexAt` drive karaoke-style word highlighting for both
 *   space-delimited text and Japanese / CJK text without spaces.
 *
 * Everything here is a pure function of its arguments: the same input always gives the same output.
 * The RenderPlan wire format is untouched; this module only feeds the live preview and editor panels.
 */
import type { TextAnimation, TextAnimationEasing, TextAnimationType, TextOverlay } from "./editor-context";

// ---------------------------------------------------------------------------
// Word highlight style + presets
// ---------------------------------------------------------------------------

export interface WordHighlightStyle {
  enabled: boolean;
  /** Text colour of the word currently being spoken. */
  activeColor: string;
  /** Optional chip behind the active word. Presets always set it so the pairing is AA-legible on any video. */
  activeBackgroundColor?: string;
  /**
   * Optional emphasis scale for the active word. Applied by renderers that can transform individual
   * words; the inline React Native preview cannot scale a nested span and ignores it.
   */
  activeScale?: number;
}

export interface WordHighlightPreset {
  id: string;
  label: string;
  /** Active word text colour. */
  activeColor: string;
  /** Opaque chip behind the active word; `activeColor` on it is >= 4.5:1 (WCAG AA). */
  activeBackgroundColor: string;
}

export const WORD_HIGHLIGHT_PRESETS: readonly WordHighlightPreset[] = [
  { id: "yellow-pop", label: "イエロー", activeColor: "#FFE600", activeBackgroundColor: "#111111" },
  { id: "mint-glow", label: "ミント", activeColor: "#22E58B", activeBackgroundColor: "#111111" },
  { id: "coral-pulse", label: "コーラル", activeColor: "#FF5E6C", activeBackgroundColor: "#111111" },
  { id: "cyan-flash", label: "シアン", activeColor: "#38BDF8", activeBackgroundColor: "#111111" },
];

/** Builds an enabled highlight style from a preset id (falls back to the first preset). */
export function wordHighlightFromPreset(presetId?: string): WordHighlightStyle {
  const preset = WORD_HIGHLIGHT_PRESETS.find(({ id }) => id === presetId) ?? WORD_HIGHLIGHT_PRESETS[0];
  return { enabled: true, activeColor: preset.activeColor, activeBackgroundColor: preset.activeBackgroundColor };
}

/** The preset a style was built from (matched by colour), if any. */
export function wordHighlightPresetOf(style: WordHighlightStyle | undefined): WordHighlightPreset | undefined {
  if (typeof style?.activeColor !== "string") return undefined;
  const color = style.activeColor.toLowerCase();
  return WORD_HIGHLIGHT_PRESETS.find((preset) => preset.activeColor.toLowerCase() === color);
}

export interface CaptionEntrancePreset {
  id: "none" | "fade" | "pop" | "slide" | "typewriter";
  label: string;
  /** `undefined` clears the entrance animation. */
  animation: TextAnimation | undefined;
}

/** One-tap entrance choices for caption bulk edits. */
export const CAPTION_ENTRANCE_PRESETS: readonly CaptionEntrancePreset[] = [
  { id: "none", label: "なし", animation: undefined },
  { id: "fade", label: "フェード", animation: { type: "fade-in", duration: 0.3 } },
  { id: "pop", label: "ポップ", animation: { type: "scale-up", duration: 0.25 } },
  { id: "slide", label: "スライド", animation: { type: "slide-up", duration: 0.3 } },
  { id: "typewriter", label: "タイプライター", animation: { type: "typewriter", duration: 0.6 } },
];

/** Which entrance preset an `animationIn` corresponds to (by type); unknown types count as "none". */
export function captionEntranceIdOf(animation: TextAnimation | undefined): CaptionEntrancePreset["id"] {
  if (!animation) return "none";
  return CAPTION_ENTRANCE_PRESETS.find((preset) => preset.animation?.type === animation.type)?.id ?? "none";
}

// ---------------------------------------------------------------------------
// Code point helpers
// ---------------------------------------------------------------------------

type GraphemeSegmenter = { segment(input: string): Iterable<{ segment: string }> };
type GraphemeSegmenterCtor = new (locale?: string | string[], options?: { granularity: "grapheme" }) => GraphemeSegmenter;

// The instance is cached together with the constructor it came from, and `Intl.Segmenter` is re-read on every call,
// so replacing / removing it at runtime (polyfills, tests, older Hermes / JSC) is always honoured.
let cachedSegmenter: { ctor: GraphemeSegmenterCtor; instance: GraphemeSegmenter } | null = null;

function getGraphemeSegmenter(): GraphemeSegmenter | null {
  try {
    const ctor = (typeof Intl === "object" && Intl !== null
      ? (Intl as unknown as { Segmenter?: unknown }).Segmenter
      : undefined) as GraphemeSegmenterCtor | undefined;
    if (typeof ctor !== "function") return null;
    if (cachedSegmenter?.ctor !== ctor) cachedSegmenter = { ctor, instance: new ctor(undefined, { granularity: "grapheme" }) };
    return cachedSegmenter.instance;
  } catch {
    return null;
  }
}

/** Code points that always extend the preceding cluster in the fallback clusterer. */
const FALLBACK_EXTEND = /^[\p{M}\u200C\u200D\uFE0E\uFE0F\uFF9E\uFF9F\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]$/u;
const FALLBACK_REGIONAL_INDICATOR = /^[\u{1F1E6}-\u{1F1FF}]$/u;

/**
 * Lightweight grapheme clusterer for engines without `Intl.Segmenter`: keeps combining marks, half-width
 * dakuten / handakuten, variation selectors, skin-tone modifiers, tag sequences, ZWJ sequences and regional
 * indicator pairs (flags) attached to their base. Not full UAX #29, but never splits those common clusters.
 */
function fallbackGraphemes(text: string): string[] {
  const clusters: string[] = [];
  let lastIsLoneRegionalIndicator = false;
  for (const cp of text) {
    const last = clusters.length - 1;
    if (last >= 0) {
      const prev = clusters[last];
      if (FALLBACK_EXTEND.test(cp) || prev.endsWith("\u200D")) {
        clusters[last] = prev + cp;
        lastIsLoneRegionalIndicator = false;
        continue;
      }
      if (lastIsLoneRegionalIndicator && FALLBACK_REGIONAL_INDICATOR.test(cp)) {
        clusters[last] = prev + cp;
        lastIsLoneRegionalIndicator = false;
        continue;
      }
    }
    clusters.push(cp);
    lastIsLoneRegionalIndicator = FALLBACK_REGIONAL_INDICATOR.test(cp);
  }
  return clusters;
}

/**
 * Splits `text` into user-perceived characters (grapheme clusters), so ZWJ emoji, flags and combining marks stay whole.
 * Uses `Intl.Segmenter` when present, otherwise a lightweight fallback clusterer (older Hermes / JSC).
 */
export function splitGraphemes(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const segmenter = getGraphemeSegmenter();
  if (!segmenter) return fallbackGraphemes(text);
  try {
    return Array.from(segmenter.segment(text), (part) => part.segment);
  } catch {
    return fallbackGraphemes(text);
  }
}

/** Number of grapheme clusters in `text`. */
export function countGraphemes(text: string): number {
  return splitGraphemes(text).length;
}

/**
 * First `count` grapheme clusters of `text` (the name is historical: it never splits a code point, surrogate pair
 * or ZWJ sequence). `null` returns the whole text.
 */
export function sliceCodePoints(text: string, count: number | null): string {
  if (count === null || !Number.isFinite(count)) return text;
  if (count <= 0) return "";
  return splitGraphemes(text).slice(0, Math.floor(count)).join("");
}

// ---------------------------------------------------------------------------
// Animation evaluation
// ---------------------------------------------------------------------------

export interface EvaluatedTextAnimation {
  opacity: number;
  translateX: number;
  translateY: number;
  scale: number;
  rotationDeg: number;
  /** Number of leading grapheme clusters to show (typewriter), or `null` for the whole text. */
  visibleCodePoints: number | null;
}

export type TextAnimationInput = Pick<TextOverlay, "text" | "startTime" | "endTime" | "animationIn" | "animationOut">;

/** Resting state: fully visible, untransformed. */
const REST: Readonly<EvaluatedTextAnimation> = Object.freeze({
  opacity: 1, translateX: 0, translateY: 0, scale: 1, rotationDeg: 0, visibleCodePoints: null,
});

/** Slide travel in preview pixels (before the overlay's own scale). */
export const SLIDE_DISTANCE_PX = 48;
const BOUNCE_DROP_PX = 36;
const WAVE_AMPLITUDE_PX = 10;
const GLITCH_JITTER_PX = 12;
const GLITCH_FPS = 24;
const ROTATE_IN_DEG = 90;
const SCALE_SWING = 0.6;

const clamp01 = (value: number): number => (value <= 0 ? 0 : value >= 1 ? 1 : value);
const easeOutCubic = (t: number): number => 1 - (1 - t) ** 3;
const easeInCubic = (t: number): number => t ** 3;
const SPRING_C1 = 1.70158;
const SPRING_C3 = SPRING_C1 + 1;
const easeOutBack = (t: number): number => 1 + SPRING_C3 * (t - 1) ** 3 + SPRING_C1 * (t - 1) ** 2;

/** Selectable text motion curves shown in the editor. */
export const TEXT_ANIMATION_EASINGS: readonly { id: TextAnimationEasing; label: string }[] = [
  { id: "ease-out", label: "イーズアウト" },
  { id: "ease-in-out", label: "滑らか" },
  { id: "linear", label: "リニア" },
  { id: "spring", label: "スプリング" },
];

/** Easing an animation uses when `easing` is omitted; matches what `evaluateTextAnimation` renders. */
export function defaultEasingForAnimation(type: TextAnimationType): TextAnimationEasing {
  return type === "fade-in" || type === "fade-out" || type === "typewriter" || type === "bounce" ? "linear" : "ease-out";
}

/**
 * Maps linear phase presence (0 → 1) through a text motion curve.
 * `out` flips the spring so exits mirror entrances; spring intentionally overshoots slightly.
 * Omitted / unknown curves keep the legacy ease-out motion.
 */
export function applyTextEasing(easing: TextAnimationEasing | undefined, presence: number, out: boolean): number {
  const p = Number.isNaN(presence) ? 0 : clamp01(presence);
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  switch (easing) {
    case "linear":
      return p;
    case "ease-in-out":
      return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
    case "spring":
      return out ? 1 - easeOutBack(1 - p) : easeOutBack(p);
    case "ease-out":
    default:
      return out ? 1 - easeInCubic(1 - p) : easeOutCubic(p);
  }
}

function easeOutBounce(t: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (t < 1 / d1) return n1 * t * t;
  if (t < 2 / d1) { const u = t - 1.5 / d1; return n1 * u * u + 0.75; }
  if (t < 2.5 / d1) { const u = t - 2.25 / d1; return n1 * u * u + 0.9375; }
  const u = t - 2.625 / d1;
  return n1 * u * u + 0.984375;
}

/** Deterministic hash of an integer to [0, 1). */
function hash01(seed: number): number {
  let h = Math.imul(seed | 0, 0x9e3779b1) ^ 0x85ebca6b;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

const ANIMATION_TYPES: ReadonlySet<string> = new Set<TextAnimationType>([
  "fade-in", "fade-out", "typewriter", "bounce", "slide-up", "slide-down", "slide-left", "slide-right",
  "scale-up", "scale-down", "rotate-in", "glitch", "wave",
]);

/** A duration only counts when the animation has a known, non-"none" type; otherwise it contributes 0. */
function sanitizeDuration(animation: TextAnimation | undefined): number {
  if (!animation || typeof animation.type !== "string" || !ANIMATION_TYPES.has(animation.type)) return 0;
  const { duration } = animation;
  return typeof duration === "number" && Number.isFinite(duration) && duration > 0 ? duration : 0;
}

/** Entrance / exit lengths, each capped at the clip and scaled down together (overflow-safe) if they still collide. */
export function resolveDurations(overlay: TextAnimationInput, clipDuration: number): { inDur: number; outDur: number } {
  let inDur = Math.min(sanitizeDuration(overlay.animationIn), clipDuration);
  let outDur = Math.min(sanitizeDuration(overlay.animationOut), clipDuration);
  const maxD = Math.max(inDur, outDur);
  if (maxD > 0) {
    const total = inDur / maxD + outDur / maxD;
    const target = clipDuration / total; // the longest phase may not exceed this
    if (maxD > target) {
      inDur = (inDur / maxD) * target;
      outDur = (outDur / maxD) * target;
    }
  }
  return { inDur, outDur };
}

/**
 * State of one animation phase. `raw` is the linear presence 0 → 1 (0 = hidden/start pose,
 * 1 = at rest); `out` flips the travel direction of directional types.
 */
function phaseState(
  type: TextAnimationType, raw: number, out: boolean, timeSec: number, codePoints: number, easing?: TextAnimationEasing,
): EvaluatedTextAnimation {
  const presence = clamp01(raw);
  if (type === "none" || presence >= 1) return { ...REST };
  const eased = applyTextEasing(easing, presence, out);
  const away = 1 - eased; // 0 at rest, 1 at the start pose
  const softOpacity = clamp01(presence * 3);
  const state: EvaluatedTextAnimation = { ...REST };
  const sign = out ? -1 : 1;

  switch (type) {
    case "fade-in":
    case "fade-out":
      state.opacity = easing === undefined ? presence : clamp01(eased);
      break;
    case "typewriter":
      // ceil: once the phase has started the leading grapheme shows, and the last one is revealed before the phase ends.
      const revealProgress = easing !== undefined ? clamp01(eased) : presence;
      state.visibleCodePoints = codePoints > 0 ? Math.ceil(codePoints * revealProgress) : null;
      break;
    case "bounce": {
      // Omitted easing keeps the legacy linear-time bounce (easeOutBounce already shapes the motion).
      const bounceProgress = easing !== undefined ? clamp01(eased) : presence;
      state.translateY = -BOUNCE_DROP_PX * (1 - easeOutBounce(bounceProgress));
      state.opacity = softOpacity;
      break;
    }
    case "slide-up":
      state.translateY = sign * SLIDE_DISTANCE_PX * away;
      state.opacity = softOpacity;
      break;
    case "slide-down":
      state.translateY = -sign * SLIDE_DISTANCE_PX * away;
      state.opacity = softOpacity;
      break;
    case "slide-left":
      state.translateX = sign * SLIDE_DISTANCE_PX * away;
      state.opacity = softOpacity;
      break;
    case "slide-right":
      state.translateX = -sign * SLIDE_DISTANCE_PX * away;
      state.opacity = softOpacity;
      break;
    case "scale-up":
      // Enters growing from small; exits growing away. Spring overshoot must never reach zero / negative.
      state.scale = Math.max(0.05, out ? 1 + SCALE_SWING * away : 1 - SCALE_SWING * away);
      state.opacity = softOpacity;
      break;
    case "scale-down":
      // Enters shrinking from large; exits shrinking away.
      state.scale = Math.max(0.05, out ? 1 - SCALE_SWING * away : 1 + SCALE_SWING * away);
      state.opacity = softOpacity;
      break;
    case "rotate-in":
      state.rotationDeg = -sign * ROTATE_IN_DEG * away;
      state.scale = Math.max(0.05, 1 - 0.3 * away);
      state.opacity = softOpacity;
      break;
    case "glitch": {
      const frame = Math.floor(timeSec * GLITCH_FPS);
      const jitter = (hash01(frame * 3 + 1) * 2 - 1) * GLITCH_JITTER_PX * away;
      const flicker = hash01(frame * 3 + 2) > 0.7 ? 0.65 * away : 0;
      state.translateX = jitter;
      state.translateY = (hash01(frame * 3 + 3) * 2 - 1) * (GLITCH_JITTER_PX / 3) * away;
      state.opacity = clamp01(1 - flicker);
      break;
    }
    case "wave":
      state.translateY = -Math.sin(away * Math.PI * 4) * WAVE_AMPLITUDE_PX * away;
      state.opacity = softOpacity;
      break;
  }
  return state;
}

/**
 * Evaluates the entrance / exit animation of `overlay` at timeline time `timeSec`.
 *
 * - The entrance runs at the start of `[startTime, endTime]`, the exit at its end. If both together are longer
 *   than the clip they are scaled down proportionally, so the windows never overlap or go negative.
 * - Before the clip starts the entrance pose is returned, after it ends the final exit pose, so a fading overlay
 *   is never visible outside its window.
 * - Non-finite times / durations, `endTime <= startTime` and empty text return the resting state.
 */
export function evaluateTextAnimation(overlay: TextAnimationInput, timeSec: number): EvaluatedTextAnimation {
  const { startTime, endTime } = overlay;
  if (!Number.isFinite(timeSec) || !Number.isFinite(startTime) || !Number.isFinite(endTime)) return { ...REST };
  const clipDuration = endTime - startTime;
  if (!(clipDuration > 0) || !Number.isFinite(clipDuration)) return { ...REST };

  const { inDur, outDur } = resolveDurations(overlay, clipDuration);

  const inType = overlay.animationIn?.type ?? "none";
  const outType = overlay.animationOut?.type ?? "none";
  const elapsed = timeSec - startTime;
  const codePoints = countGraphemes(overlay.text);

  if (inDur > 0 && elapsed < inDur) {
    return phaseState(inType, elapsed / inDur, false, timeSec, codePoints, overlay.animationIn?.easing);
  }
  if (outDur > 0 && elapsed > clipDuration - outDur) {
    return phaseState(outType, (clipDuration - elapsed) / outDur, true, timeSec, codePoints, overlay.animationOut?.easing);
  }
  return { ...REST };
}

// ---------------------------------------------------------------------------
// Karaoke word spans
// ---------------------------------------------------------------------------

export interface CaptionWordSpan {
  text: string;
  start: number;
  end: number;
  isWhitespace: boolean;
}

/** Longest run of CJK code points kept in one karaoke chunk. */
const CJK_CHUNK_MAX = 4;

const WHITESPACE = /^\s+$/u;
const isWhitespaceCp = (cp: string): boolean => WHITESPACE.test(cp);

// Explicit ranges (not \p{Script=...}) so behaviour is identical on every JS engine.
const CJK_CP = /[ᄀ-ᇿ⺀-⿟々-〇〡-〩〱-〵〸-〼぀-ヿ㄰-㆏ㆠ-ㇿ㈀-㋿㐀-䶿一-鿿ꥠ-꥿가-퟿豈-﫿ｦ-ﾟ\u{20000}-\u{323AF}]/u;
const LETTER_OR_NUMBER = /^[\p{L}\p{N}]$/u;
const CLAUSE_PUNCT = /^[、。，．！？!?…‥；：・]$/u;
const ASCII_SOFT_PUNCT = /^[.,;:]$/u;

function isCjkCp(cp: string): boolean {
  return CJK_CP.test(cp);
}

function isLatinCp(cp: string): boolean {
  return !isCjkCp(cp) && LETTER_OR_NUMBER.test(cp);
}

/** Splits one non-whitespace token into karaoke chunks. Tokens without CJK stay whole. */
function chunkToken(token: string): string[] {
  if (!Array.from(token).some(isCjkCp)) return [token];

  // 1. Atoms are grapheme clusters (so combining marks, dakuten, ZWJ emoji and flags never split across chunks);
  //    a Latin/number run is unbreakable.
  const graphemes = splitGraphemes(token);
  const firstCp = (grapheme: string): string => String.fromCodePoint(grapheme.codePointAt(0) ?? 0);
  type Atom = { text: string; latin: boolean; punct: boolean };
  const atoms: Atom[] = [];
  for (let i = 0; i < graphemes.length; i += 1) {
    const grapheme = graphemes[i];
    const base = firstCp(grapheme);
    const prev = atoms[atoms.length - 1];
    if (isLatinCp(base)) {
      if (prev?.latin) prev.text += grapheme;
      else atoms.push({ text: grapheme, latin: true, punct: false });
      continue;
    }
    // Apostrophe / hyphen / underscore inside a Latin run keeps the word together (don't, well-known).
    const next = graphemes[i + 1];
    const nextIsLatin = next !== undefined && isLatinCp(firstCp(next));
    if (prev?.latin && /^['’\-_]$/u.test(grapheme) && nextIsLatin) {
      prev.text += grapheme;
      continue;
    }
    atoms.push({
      text: grapheme,
      latin: false,
      punct: CLAUSE_PUNCT.test(grapheme) || (ASCII_SOFT_PUNCT.test(grapheme) && !nextIsLatin),
    });
  }

  // 2. Clauses end after a run of clause punctuation.
  const clauses: Atom[][] = [];
  let clause: Atom[] = [];
  for (let i = 0; i < atoms.length; i += 1) {
    clause.push(atoms[i]);
    if (atoms[i].punct && !(atoms[i + 1]?.punct)) {
      clauses.push(clause);
      clause = [];
    }
  }
  if (clause.length) clauses.push(clause);

  // 3. Within a clause: Latin runs are their own chunk, CJK runs are split evenly into <= CJK_CHUNK_MAX graphemes.
  const chunks: string[] = [];
  for (const group of clauses) {
    let run: Atom[] = [];
    const flushRun = () => {
      if (!run.length) return;
      const count = Math.ceil(run.length / CJK_CHUNK_MAX);
      for (let part = 0; part < count; part += 1) {
        const from = Math.floor((part * run.length) / count);
        const to = Math.floor(((part + 1) * run.length) / count);
        chunks.push(run.slice(from, to).map((atom) => atom.text).join(""));
      }
      run = [];
    };
    for (const atom of group) {
      if (atom.latin) {
        flushRun();
        chunks.push(atom.text);
      } else {
        run.push(atom);
      }
    }
    flushRun();
  }

  // 4. A chunk made only of punctuation joins the previous chunk instead of flashing as its own word.
  const merged: string[] = [];
  for (const chunk of chunks) {
    const onlyPunct = Array.from(chunk).every((cp) => CLAUSE_PUNCT.test(cp) || ASCII_SOFT_PUNCT.test(cp));
    if (onlyPunct && merged.length) merged[merged.length - 1] += chunk;
    else merged.push(chunk);
  }
  return merged;
}

/**
 * Splits caption `text` into contiguous timed spans covering `[startTime, endTime]`.
 *
 * - Whitespace runs become zero-width `isWhitespace` spans; concatenating every span's `text` reproduces `text`.
 * - Space-delimited words stay whole; CJK runs are cut at punctuation and into 2–4 grapheme chunks.
 * - Time is distributed proportionally to each word's non-whitespace grapheme count, so the first span starts at
 *   `startTime`, the last ends at `endTime`, and spans are contiguous and monotonic.
 * - Invalid windows (non-finite or `end <= start`) collapse to zero-width spans at `startTime` (or 0).
 */
export function tokenizeCaptionWords(text: string, startTime: number, endTime: number): CaptionWordSpan[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const start = Number.isFinite(startTime) ? startTime : 0;
  const end = Number.isFinite(endTime) && endTime > start ? endTime : start;

  const pieces: { text: string; isWhitespace: boolean; weight: number }[] = [];
  for (const part of text.split(/(\s+)/u)) {
    if (part === "") continue;
    if (WHITESPACE.test(part)) {
      pieces.push({ text: part, isWhitespace: true, weight: 0 });
      continue;
    }
    for (const chunk of chunkToken(part)) {
      pieces.push({ text: chunk, isWhitespace: false, weight: countGraphemes(chunk) });
    }
  }

  const total = pieces.reduce((sum, piece) => sum + piece.weight, 0);
  // Whitespace-only text has no word to weigh: one whitespace span covers the whole window.
  if (total <= 0) return [{ text, start, end, isWhitespace: true }];
  const timeAt = (weight: number): number => (weight >= total ? end : start + (end - start) * (weight / total));
  let consumed = 0;
  return pieces.map((piece) => {
    const spanStart = consumed === 0 ? start : timeAt(consumed);
    consumed += piece.weight;
    const spanEnd = timeAt(consumed);
    return { text: piece.text, start: spanStart, end: Math.max(spanStart, spanEnd), isWhitespace: piece.isWhitespace };
  });
}

/** Index of the non-whitespace span active at `timeSec` (`start <= t < end`), or -1 when none is. */
export function activeWordIndexAt(spans: readonly CaptionWordSpan[], timeSec: number): number {
  if (!Number.isFinite(timeSec)) return -1;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span.isWhitespace && timeSec >= span.start && timeSec < span.end) return i;
  }
  return -1;
}

/** Truncates spans to their first `count` grapheme clusters in total (typewriter + karaoke). `null` keeps everything. */
export function sliceSpansToCodePoints(spans: readonly CaptionWordSpan[], count: number | null): CaptionWordSpan[] {
  if (count === null || !Number.isFinite(count)) return spans.slice();
  let remaining = Math.max(0, Math.floor(count));
  const result: CaptionWordSpan[] = [];
  for (const span of spans) {
    if (remaining <= 0) break;
    const length = countGraphemes(span.text);
    result.push(length <= remaining ? span : { ...span, text: sliceCodePoints(span.text, remaining) });
    remaining -= length;
  }
  return result;
}
