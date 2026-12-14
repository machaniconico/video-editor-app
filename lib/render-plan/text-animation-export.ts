import type { TextOverlay } from "../editor-context";
import {
  activeWordIndexAt,
  evaluateTextAnimation,
  resolveDurations,
  sliceCodePoints,
  splitGraphemes,
  tokenizeCaptionWords,
  WORD_HIGHLIGHT_PRESETS,
  type CaptionWordSpan,
  type TextAnimationInput,
} from "../text-animation";
import { parseColor } from "./color";
import type { RGBA, Sec, TextLayer } from "./types";

/**
 * Animated text and karaoke, compiled into plain TextLayer slices (no wire change).
 *
 * - The overlay's window is cut at output-frame steps while an entrance / exit runs, and at word boundaries
 *   when karaoke is on. Each slice holds the state evaluated at its midpoint; equal neighbours merge, so the
 *   resting middle is one hold slice. Invisible slices (opacity <= 0.001, no visible text) are left out.
 * - Opacity scales every colour alpha; translate is in preview pixels and is scaled like the other text sizes;
 *   scale multiplies fontSizePx (the box grows from its top-left corner, where TextLayer is anchored);
 *   rotation adds to rotationDeg.
 * - Karaoke: the active word is drawn by two extra layers over the slice: the text up to and including the
 *   active word in `activeColor`, then the text before it in the base colour on top. TextLayer is anchored
 *   at the box's top-left, so a prefix lands on the same glyph positions when the text is left-aligned or a
 *   single line, unrotated, fully opaque (text and active colour), and safe for prefix stacking. Other slices
 *   keep the plain text. Both cuts end on grapheme boundaries. `activeBackgroundColor`
 *   and `activeScale` have no TextLayer equivalent and are not exported.
 */
export const MAX_TEXT_SLICES_PER_OVERLAY = 120;
export const MAX_ANIMATED_TEXT_SLICES = 240;
const MAX_TEXT_PIXELS = 1e6;
export const clampTextPixels = (value: number) => Math.min(MAX_TEXT_PIXELS, Math.max(-MAX_TEXT_PIXELS, value));
export const isSafeTextScale = (scale: number) => scale > 0 && scale <= MAX_TEXT_PIXELS;
const MIN_OPACITY = 0.001;
const OPAQUE = 0.999;
// Right-to-left scripts (Hebrew, Arabic, Syriac, Thaana, N'Ko, presentation forms, RTL SMP blocks) and RTL
// bidi controls. Their first words do not sit at the left edge, so a prefix layer cannot overlay them.
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u200F\u202B\u202E\u2067\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const EMOJI = /\p{Extended_Pictographic}|\p{Emoji_Presentation}|[#*0-9]\uFE0F?\u20E3/u;
const NON_ASCII_ALPHANUMERIC = /(?!\p{ASCII})[\p{L}\p{N}]/u;

function canStackKaraokePrefixes(text: string): boolean {
  // Emoji or mixed scripts can give the full line and its prefix different fallback font ascents.
  return !RTL.test(text) && !EMOJI.test(text) && !text.split(/[\r\n]/).some(
    (line) => /[A-Za-z0-9]/.test(line) && NON_ASCII_ALPHANUMERIC.test(line),
  );
}

export type AnimatedOverlay = Pick<TextOverlay, "text"> &
  Partial<Pick<TextOverlay, "animationIn" | "animationOut" | "wordHighlight">>;

interface Timeline {
  start: Sec;
  end: Sec;
}

function animationInput(overlay: AnimatedOverlay, timeline: Timeline): TextAnimationInput {
  return {
    text: overlay.text,
    startTime: timeline.start,
    endTime: timeline.end,
    animationIn: overlay.animationIn,
    animationOut: overlay.animationOut,
  };
}

/** True when the overlay changes over time: an entrance / exit with a known type and positive length, or karaoke. */
export function isAnimatedText(overlay: AnimatedOverlay, timeline: Timeline): boolean {
  const length = timeline.end - timeline.start;
  if (!(length > 0) || !Number.isFinite(length)) return false;
  if (overlay.wordHighlight?.enabled === true) return true;
  const { inDur, outDur } = resolveDurations(animationInput(overlay, timeline), length);
  return inDur > 0 || outDur > 0;
}

const clamp01 = (value: number) => (value <= 0 ? 0 : value >= 1 ? 1 : value);
const fade = (color: RGBA, opacity: number): RGBA => [color[0], color[1], color[2], clamp01(color[3] * opacity)];

interface Slice {
  layer: TextLayer;
  /** Active colour text through the active word, then base colour text before it. */
  highlight: { through: string; before: string } | null;
  signature: string;
}

interface Config {
  /** Output frames between cuts while an entrance / exit runs; Infinity cuts only at the phase ends. */
  stride: number;
  fps: number;
  karaoke: boolean;
}

/**
 * Start of output frame `n`, on the microsecond grid natives sample text at (TextWindow.contains takes whole
 * microseconds, start <= t < end). Rounding the exact n / fps down to a whole microsecond keeps frame n's
 * timestamp (n / fps rounded or truncated to microseconds) inside [tick(n), tick(n + 1)), so consecutive
 * frames land in consecutive slices; computed from n directly, without accumulated drift.
 */
const frameTick = (n: number, fps: number) => Math.floor((n * 1_000_000) / fps) / 1_000_000;

function cutPoints(window: Timeline, phases: readonly Timeline[], spans: readonly CaptionWordSpan[], config: Config): Sec[] {
  const points = [window.start, window.end];
  const inside = (t: number) => t > window.start && t < window.end;
  for (const phase of phases) {
    const lo = Math.max(phase.start, window.start);
    const hi = Math.min(phase.end, window.end);
    if (!(hi > lo)) continue;
    points.push(lo, hi);
    if (!Number.isFinite(config.stride)) continue;
    let k = Math.max(0, Math.floor((lo * config.fps) / config.stride) - 1);
    while (frameTick(k * config.stride, config.fps) <= lo) k++;
    for (; frameTick(k * config.stride, config.fps) < hi; k++) points.push(frameTick(k * config.stride, config.fps));
  }
  if (config.karaoke) {
    for (const span of spans) if (!span.isWhitespace) points.push(span.start, span.end);
  }
  const sorted = points.filter((t) => t === window.start || t === window.end || inside(t)).sort((a, b) => a - b);
  return sorted.filter((t, i) => i === 0 || t > sorted[i - 1]);
}

function sliceAt(
  base: TextLayer, input: TextAnimationInput, spans: readonly CaptionWordSpan[],
  karaoke: boolean, pxScale: number, start: Sec, end: Sec,
): Slice | null {
  const mid = (start + end) / 2;
  const state = evaluateTextAnimation(input, mid);
  const opacity = clamp01(Number.isFinite(state.opacity) ? state.opacity : 1);
  if (!(opacity > MIN_OPACITY)) return null;
  const text = sliceCodePoints(base.text, state.visibleCodePoints);
  if (text.length === 0) return null;

  const x = base.x + state.translateX * pxScale;
  const y = base.y + state.translateY * pxScale;
  const rotation = base.rotationDeg + state.rotationDeg;
  const fontSize = Math.max(1, base.fontSizePx * state.scale);
  const layer: TextLayer = {
    ...base,
    text,
    start,
    end,
    x: clampTextPixels(x),
    y: clampTextPixels(y),
    rotationDeg: Number.isFinite(rotation) ? rotation : base.rotationDeg,
    fontSizePx: clampTextPixels(fontSize),
    color: fade(base.color, opacity),
  };
  if (base.outline) layer.outline = { ...base.outline, color: fade(base.outline.color, opacity) };
  if (base.shadow) layer.shadow = { ...base.shadow, color: fade(base.shadow.color, opacity) };
  if (base.background) layer.background = { ...base.background, color: fade(base.background.color, opacity) };

  let highlight: Slice["highlight"] = null;
  const aligned = base.align === "left" || !/[\r\n]/.test(text);
  if (karaoke && opacity >= OPAQUE && base.color[3] >= OPAQUE && layer.rotationDeg === 0 && aligned) {
    const active = activeWordIndexAt(spans, mid);
    if (active >= 0) {
      const before = spans.slice(0, active).reduce((length, span) => length + span.text.length, 0);
      const through = before + spans[active].text.length;
      // Snap both cuts down to grapheme boundaries (a combining mark after a space starts a span mid-cluster).
      let edge = 0;
      let throughLength = 0;
      let beforeLength = 0;
      for (const grapheme of splitGraphemes(text)) {
        edge += grapheme.length;
        if (edge <= through) throughLength = edge;
        if (edge <= before) beforeLength = edge;
      }
      if (throughLength > beforeLength) {
        highlight = { through: text.slice(0, throughLength), before: text.slice(0, beforeLength) };
      }
    }
  }
  return { layer, highlight, signature: JSON.stringify([{ ...layer, id: "", start: 0, end: 0 }, highlight]) };
}

function highlightLayers(slice: Slice, id: string, activeColor: RGBA): TextLayer[] {
  if (!slice.highlight) return [];
  const { layer } = slice;
  // Same padding as the base box keeps the glyphs in place; the fill itself is transparent.
  const background = layer.background && { ...layer.background, color: fade(layer.background.color, 0) };
  const active: TextLayer = { ...layer, id: `${id}__hl`, text: slice.highlight.through, color: activeColor };
  delete active.shadow;
  delete active.background;
  if (background) active.background = background;
  const layers = [active];
  if (slice.highlight.before.length > 0) {
    const cover: TextLayer = { ...layer, id: `${id}__hb`, text: slice.highlight.before };
    delete cover.outline;
    delete cover.shadow;
    delete cover.background;
    if (background) cover.background = background;
    layers.push(cover);
  }
  return layers;
}

function compile(
  base: TextLayer, input: TextAnimationInput, spans: readonly CaptionWordSpan[],
  phases: readonly Timeline[], pxScale: number, activeColor: RGBA, config: Config, usedIds: ReadonlySet<string>,
): TextLayer[] {
  const window = { start: base.start, end: base.end };
  const points = cutPoints(window, phases, spans, config);
  const slices: Slice[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const slice = sliceAt(base, input, spans, config.karaoke, pxScale, points[i], points[i + 1]);
    if (!slice) continue;
    const previous = slices[slices.length - 1];
    if (previous && previous.layer.end === slice.layer.start && previous.signature === slice.signature) {
      previous.layer.end = slice.layer.end;
    } else {
      slices.push(slice);
    }
  }
  const taken = new Set(usedIds);
  return slices.flatMap((slice, index) => {
    // The slice id and its highlight ids must all be free (another overlay may already be named `<id>__f0`).
    let id = `${base.id}__f${index}`;
    for (let n = 1; [id, `${id}__hl`, `${id}__hb`].some((candidate) => taken.has(candidate)); n++) {
      id = `${base.id}__f${index}_${n}`;
    }
    const layer = { ...slice.layer, id };
    const layers = [layer, ...highlightLayers({ ...slice, layer }, id, activeColor)];
    for (const { id: used } of layers) taken.add(used);
    return layers;
  });
}

/**
 * `base` is the static layer the overlay would export as (window already clipped to the output);
 * `timeline` is the overlay's own [start, end] the animation and karaoke timing run on.
 */
export function compileAnimatedText(
  base: TextLayer, overlay: AnimatedOverlay, timeline: Timeline, fps: number, pxScale: number,
  usedIds: Set<string>, sliceLimit: number,
): TextLayer[] {
  const input = animationInput(overlay, timeline);
  const length = timeline.end - timeline.start;
  const { inDur, outDur } = resolveDurations(input, length);
  const phases = [
    ...(inDur > 0 ? [{ start: timeline.start, end: timeline.start + inDur }] : []),
    ...(outDur > 0 ? [{ start: timeline.end - outDur, end: timeline.end }] : []),
  ];
  const highlight = overlay.wordHighlight?.enabled === true ? overlay.wordHighlight : undefined;
  const activeColor = parseColor(typeof highlight?.activeColor === "string" ? highlight.activeColor : "") ?? parseColor(WORD_HIGHLIGHT_PRESETS[0].activeColor) ?? [1, 1, 0, 1];
  const karaokeOk = highlight !== undefined && activeColor[3] >= OPAQUE && canStackKaraokePrefixes(base.text);
  const spans = karaokeOk ? tokenizeCaptionWords(overlay.text, timeline.start, timeline.end) : [];
  const scale = isSafeTextScale(pxScale) ? pxScale : 1;

  const rate = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const frame = 1 / rate;
  const phaseFrames = phases.reduce((sum, phase) => sum + (phase.end - phase.start) / frame, 0);
  // Start at a stride that can fit, then coarsen by doubling; past the longest phase only its ends are cut.
  const longest = Math.max(0, ...phases.map((phase) => phase.end - phase.start));
  for (const karaoke of karaokeOk ? [true, false] : [false]) {
    let stride = Math.max(1, Math.ceil(phaseFrames / sliceLimit));
    for (;;) {
      const cut = stride * frame < longest ? stride : Number.POSITIVE_INFINITY;
      const layers = compile(base, input, spans, phases, scale, activeColor, { stride: cut, fps: rate, karaoke }, usedIds);
      if (layers.length <= sliceLimit) return reserve(layers, usedIds);
      if (!Number.isFinite(cut)) break;
      stride *= 2;
    }
  }
  // If even the phase boundaries exceed this overlay's share, keep its text as a single layer.
  return [base];
}

function reserve(layers: TextLayer[], usedIds: Set<string>): TextLayer[] {
  for (const { id } of layers) usedIds.add(id);
  return layers;
}
