import { buildVolumeEnvelopeDuckPoints, sanitizeVolumeKeyframes, type VolumeKeyframe } from "../audio-volume-keyframes";
import { clipEndTime } from "../timeline-seek";
import { isClipDisabled } from "../clip-disable";
import { resolveLinkedAudioClip } from "../clip-mute";
import { flattenCompoundClips } from "../compound-clips";
import type { TextOverlay, TimelineClip, VideoProject } from "../editor-context";
import type { ExportSettings } from "../export-service";
import { computeSpeedRampDuration, mapTimelineToSourceTime, sanitizeSpeedRamp } from "../speed-ramp";
import type { SpeedRamp } from "../speed-ramp";
import { MAX_PLAN_LUTS, compileAdjustmentLooks } from "./adjustment";
import { normalizeTrackPan } from "../audio-mixer";
import { AUDIO_PAN_FEATURE } from "./audio-pan";
import { normalizeAudioEq, normalizeAudioFade } from "./audio-fx";
import {
  AUDIO_DUCK_FEATURE,
  DUCK_STEPS,
  MAX_DUCK_POINTS,
  buildDuckPoints,
  normalizeDuckAmount,
  normalizeDuckSpeech,
  type DuckInput,
  type DuckSource,
} from "./audio-duck";
import { BLUR_FEATURE, normalizeBlur } from "./blur";
import { cutMasksOf } from "../blur-fx";
import { BLEND_FEATURE, normalizeBlend } from "./blend";
import { isPolyMask, MASK_POLY_FEATURE, MAX_MASK_POINTS, MAX_SEGMENT_MASK_POINTS, MASK_FEATURE, MASK_KEY_FEATURE, MAX_MASK_KEYFRAMES, MAX_SEGMENT_MASKS, normalizeMasks } from "./mask";
import { CHROMA_FEATURE, normalizeChroma } from "./chroma";
import { parseColor } from "./color";
import { LAYER_FEATURE, MAX_VIDEO_LAYERS } from "./layers";
import { normalizeOpacityKeys } from "./opacity";
import {
  clampTextPixels, compileAnimatedText, isAnimatedText, isSafeTextScale,
  MAX_ANIMATED_TEXT_SLICES, MAX_TEXT_SLICES_PER_OVERLAY,
} from "./text-animation-export";
import { normalizeTransformKeys } from "./transform";
import { normalizeTransitionIn } from "./transition";
import { isMotionTransitionType, normalizeMotionTransitionIn } from "./transition-motion";
import { resolveOutputSize } from "./size";
import { REVERSE_FEATURE, reverseRequestKey, type ReverseRequest, type ReverseResolver } from "./reverse";
import { speedRampCuts, speedRampRanges, type SpeedRampCut, type SpeedRampRange } from "./speed-ramp";
import { PlanError } from "./types";
import type { AudioLayer, AudioSegment, Feature, LutEntry, RenderPlan, RGBA, StickerLayer, TextLayer, VideoSegment } from "./types";

/**
 * Maximum linear gain accepted for an AudioSegment by both native PlanParsers
 * (PlanParser.swift `(0...2).contains(gain)` and PlanParser.kt `gain in 0f..2f`).
 */
export const MAX_NATIVE_AUDIO_VOLUME = 2;

/** `omit` removes the named features from the plan. "v2" removes all of them. Unknown names are ignored. */
export interface BuildOptions {
  omit?: readonly string[] | "v2";
  derived?: ReverseResolver;
  /** Speech in plan seconds. Without it `autoDuck` is never read. */
  duck?: DuckInput;
  /** Linear loudness gain applied to every audio segment gain, clamped to the native volume range. */
  loudnessGain?: number;
}

type SegmentGeom = NonNullable<VideoSegment["geom"]>;

const TEXT_PREVIEW_REF_WIDTH = 360;
const STICKER_BASE_SIZE = 36;
const MAX_STICKERS = 64;
const MAX_EMOJI_UNITS = 64;
const MAX_ID_UNITS = 128;
const STICKER_SCALE_MIN = 0.1;
const STICKER_SCALE_MAX = 10;
const STICKER_SIZE_MAX = 4096;
// In Unicode mode, a valid surrogate pair is a single code point outside this range.
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const LEGACY_Y = { top: 10, center: 45, bottom: 80 };

type OverlayInput = Pick<TextOverlay, "text"> & Partial<Omit<TextOverlay, "text">>;
type ProjectInput = Omit<VideoProject, "textOverlay"> & { textOverlay: OverlayInput | null };
type ClipInput = Pick<TimelineClip, "id" | "sourceUri" | "duration" | "trimStart" | "trimEnd" | "speed">;
type MediaRange = Pick<VideoSegment, "uri" | "start" | "end" | "sourceIn" | "sourceOut" | "speed">;

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value || 0 : fallback;
}

function positive(value: number | undefined, fallback: number): number {
  const normalized = finite(value, fallback);
  return normalized > 0 ? normalized : fallback;
}

function resolveWindow(start: unknown, end: unknown, duration: number) {
  const clippedStart = Math.max(0, finite(start, 0));
  const clippedEnd = Math.min(duration, finite(end, duration));
  if (clippedEnd <= clippedStart) return null;
  return { start: clippedStart, end: clippedEnd };
}

function buildVideoSegment(clip: ClipInput, offset: number, minimumStart = 0): VideoSegment | null {
  if (!clip.sourceUri?.trim()) return null;
  const speed = positive(clip.speed, 1);
  const trimStart = Math.max(0, finite(clip.trimStart, 0));
  const trimEnd = finite(clip.trimEnd, clip.duration);
  const sourceOut = Number.isFinite(clip.duration) ? Math.min(trimEnd, clip.duration) : trimEnd;
  const end = offset + (sourceOut - trimStart) / speed;
  const start = Math.max(offset, minimumStart);
  // On a single video layer the earlier clip keeps its interval. Keep the
  // remaining part of the later clip at its original timeline position.
  const sourceIn = trimStart + (start - offset) * speed;
  if (!Number.isFinite(end) || !(end > start && sourceOut > sourceIn)) return null;
  return { clipId: clip.id, uri: clip.sourceUri, start, end, sourceIn, sourceOut, speed, fit: "contain" };
}

/** Visible interval of a ramped clip. The ramp replaces `clip.speed`. */
interface RampWindow {
  ramp: SpeedRamp;
  trimStart: number;
  span: number;
  sourceOut: number;
  start: number;
  end: number;
}

function rampWindow(clip: ClipInput, ramp: SpeedRamp, offset: number, minimumStart = 0): RampWindow | null {
  if (typeof clip.sourceUri !== "string" || !clip.sourceUri.trim()) return null;
  const trimStart = Math.max(0, finite(clip.trimStart, 0));
  // Only real numbers reach the plan: a non-number duration (e.g. "8") counts as missing.
  const duration = finite(clip.duration, Number.NaN);
  const trimEnd = finite(clip.trimEnd, duration);
  const sourceOut = Number.isFinite(duration) ? Math.min(trimEnd, duration) : trimEnd;
  const span = sourceOut - trimStart;
  if (!Number.isFinite(span) || !(span > 0)) return null;
  const end = offset + computeSpeedRampDuration(span, ramp);
  const start = Math.max(offset, minimumStart);
  if (!Number.isFinite(end) || !(end > start)) return null;
  return { ramp, trimStart, span, sourceOut, start, end };
}

/** Constant-speed ranges of a ramped clip, from the trim start. */
function rampRanges(window: RampWindow, offset: number, transitionSec: number) {
  const cuts = speedRampCuts(window.span, window.ramp, offset, window.start, window.end, transitionSec);
  return { cuts, ranges: speedRampRanges(cuts, window.end, window.trimStart, window.sourceOut) };
}

function rangeSegment(clipId: string, uri: string, range: SpeedRampRange): VideoSegment {
  const { start, end, sourceIn, sourceOut, speed } = range;
  return { clipId, uri, start, end, sourceIn, sourceOut, speed, fit: "contain" };
}

// Percent in [0, 45] to a fraction. Anything that is not a finite number, including -0, becomes +0.
function cropSide(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, 0), 45) / 100 : 0;
}

const FEATURES: readonly Feature[] = ["audio.duck", "audio.eq", "audio.fade", "audio.pan", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];

function omitted(options: BuildOptions | undefined): ReadonlySet<Feature> {
  const omit = options?.omit;
  if (omit === "v2") return new Set(FEATURES);
  const names = Array.isArray(omit) ? omit : [];
  return new Set(FEATURES.filter((feature) => names.includes(feature)));
}

// Canonical geometry of one clip: no empty objects, no false flags, all four crop sides or none.
function clipGeom(clip: TimelineClip, skip: ReadonlySet<Feature>): SegmentGeom | undefined {
  const geom: SegmentGeom = {};
  const raw: unknown = clip.crop;
  if (!skip.has("geom.crop") && raw !== null && typeof raw === "object") {
    const sides = raw as Record<string, unknown>;
    const t = cropSide(sides.top);
    const r = cropSide(sides.right);
    const b = cropSide(sides.bottom);
    const l = cropSide(sides.left);
    if (t > 0 || r > 0 || b > 0 || l > 0) geom.crop = { t, r, b, l };
  }
  if (!skip.has("geom.flip")) {
    if (clip.isFlippedH === true) geom.flipH = true;
    if (clip.isFlippedV === true) geom.flipV = true;
  }
  return Object.keys(geom).length > 0 ? geom : undefined;
}

// Plan time at which the clip's picture freezes, or undefined for no freeze: a negative or unusable saved
// value, or a point at or past the clip's end. It is measured from the clip's own offset, so an overlap
// can leave it before the segment's start.
function freezeTime(clip: TimelineClip, end: number): number | undefined {
  const saved: unknown = clip.freezeFrameAt;
  if (typeof saved !== "number" || !Number.isFinite(saved) || saved < 0) return undefined;
  // `|| 0` turns -0 into +0.
  const at = Math.max(0, finite(clip.timelineOffset, 0)) + (saved || 0);
  return at < end ? at : undefined;
}

function audioSegment(range: MediaRange, clipVolume: number, trackVolume: number, duration: number): AudioSegment | null {
  const end = Math.min(range.end, duration);
  if (end <= range.start) return null;
  const sourceOut = end < range.end
    ? Math.min(range.sourceOut, range.sourceIn + (end - range.start) * range.speed)
    : range.sourceOut;
  if (!(sourceOut > range.sourceIn)) return null;

  const gain = Math.min(2, Math.max(0, finite(clipVolume, 1)) * Math.max(0, finite(trackVolume, 1)));
  return {
    uri: range.uri,
    start: range.start,
    end,
    sourceIn: range.sourceIn,
    sourceOut,
    speed: range.speed,
    gain,
    preservePitch: true,
  };
}

type AudioFxSource = Partial<Pick<TimelineClip, "audioEq" | "audioFadeIn" | "audioFadeOut">>;

// One clip's audible segments share its EQ and one fade window from the first start to the last end.
function attachAudioFx(
  group: readonly AudioSegment[], source: AudioFxSource, skip: ReadonlySet<Feature>, fallback?: AudioFxSource,
): void {
  if (group.length === 0 || !(group[0].gain > 0)) return;
  const eq = skip.has("audio.eq") ? undefined : normalizeAudioEq(source.audioEq ?? fallback?.audioEq);
  const fade = skip.has("audio.fade") ? undefined : normalizeAudioFade(
    source.audioFadeIn ?? fallback?.audioFadeIn,
    source.audioFadeOut ?? fallback?.audioFadeOut,
    group[0].start,
    group[group.length - 1].end,
  );
  for (const segment of group) {
    if (eq) segment.eq = { ...eq };
    if (fade) segment.fade = { ...fade };
  }
}

/** One clip's audible segments with its resolved ducking fields. */
interface DuckGroup {
  segments: readonly AudioSegment[];
  autoDuck: unknown;
  amount: unknown;
  envelope?: VolumeKeyframe[];
  anchor: number;
}

// A group ducks when it is audible, opted in, and its amount is above zero.
function ducks(group: DuckGroup): boolean {
  return group.segments.length > 0 && group.segments[0].gain > 0 && group.autoDuck === true &&
    normalizeDuckAmount(group.amount) > 0;
}

// The finest knot count at which every segment of the group fits; the points go on the segments not left at 1.
function attachAudioDuck(group: DuckGroup, speech: ReturnType<typeof normalizeDuckSpeech>): void {
  const automatic = speech.length > 0 && ducks(group);
  if (!automatic && !group.envelope) return;
  const amount = normalizeDuckAmount(group.amount);
  for (const steps of DUCK_STEPS) {
    // Keep retries side-effect free until every segment fits the wire limit.
    const results = group.segments.map(({ start, end }) => {
      const points = automatic ? buildDuckPoints(speech, amount, start, end, steps) : undefined;
      return (group.envelope && buildVolumeEnvelopeDuckPoints(group.envelope, group.anchor, start, end, points))
        ?? { peak: 1, points };
    });
    if (results.some(({ points }) => points && points.length > MAX_DUCK_POINTS)) continue;
    group.segments.forEach((segment, index) => {
      const { points, peak } = results[index];
      if (group.envelope) segment.gain = Math.min(MAX_NATIVE_AUDIO_VOLUME, segment.gain * peak);
      if (points) segment.duck = { points };
    });
    return;
  }
  throw new PlanError("DUCK_LIMIT");
}

function buildTexts(project: ProjectInput, width: number, height: number, duration: number, fps: number, previewWidth?: number): TextLayer[] {
  const defaultScale = width / TEXT_PREVIEW_REF_WIDTH;
  const previewScale = width / positive(previewWidth, TEXT_PREVIEW_REF_WIDTH);
  const scale = isSafeTextScale(previewScale) ? previewScale : defaultScale;
  const px = (value: number | undefined, fallback = 0) => clampTextPixels(Math.round(finite(value, fallback) * scale));
  const overlays = project.textOverlays ?? [];
  const legacy = overlays.length === 0;
  const inputs = legacy && project.textOverlay ? [project.textOverlay] : overlays;

  const explicitIds = new Set(inputs.map((overlay) => overlay.id));
  const usedIds = new Set<string>();
  // Reserve overlay IDs before emitting slices. Generated IDs also avoid authored IDs later in the list.
  const ids = inputs.map((overlay, index) => {
    const explicit = typeof overlay.id === "string" && overlay.id ? overlay.id : undefined;
    if (explicit && !usedIds.has(explicit)) {
      usedIds.add(explicit);
      return explicit;
    }
    const stem = explicit ?? (legacy ? "legacy-text" : `text-${index}`);
    let id = stem;
    for (let suffix = 1; usedIds.has(id) || explicitIds.has(id); suffix++) id = `${stem}_${suffix}`;
    usedIds.add(id);
    return id;
  });

  const prepared = inputs.flatMap((overlay, index) => {
    if (!overlay.text.trim()) return [];
    const window = legacy ? { start: 0, end: duration } : resolveWindow(overlay.startTime, overlay.endTime, duration);
    if (!window) return [];
    // Animation and karaoke run on the overlay's own [startTime, endTime], as in the preview.
    const timeline = legacy ? window : { start: finite(overlay.startTime, 0), end: finite(overlay.endTime, duration) };
    return [{ overlay, id: ids[index], window, timeline, animated: isAnimatedText(overlay, timeline) }];
  });
  let remainingOverlays = prepared.filter(({ animated }) => animated).length;
  let remainingSlices = MAX_ANIMATED_TEXT_SLICES;

  const texts: TextLayer[] = [];
  for (const { overlay, id, window, timeline, animated } of prepared) {
    const textColor = (value: string | undefined, fallback: RGBA): RGBA => {
      if (animated && typeof value !== "string") return fallback;
      return parseColor(value ?? "") ?? fallback;
    };
    const x = legacy ? 10 : finite(overlay.x, 50);
    const y = legacy ? LEGACY_Y[overlay.position ?? "center"] ?? 45 : finite(overlay.y, 50);
    const text: TextLayer = {
      id,
      text: overlay.text,
      ...window,
      x: clampTextPixels(Math.round(width * (x / 100))),
      y: clampTextPixels(Math.round(height * (y / 100))),
      rotationDeg: finite(overlay.rotation, 0),
      fontSizePx: Math.max(1, px(overlay.fontSize, 24)),
      fontFamily: overlay.fontFamily ?? null,
      bold: overlay.bold ?? false,
      italic: overlay.italic ?? false,
      align: overlay.alignment ?? (legacy ? "center" : "left"),
      letterSpacingPx: px(overlay.letterSpacing),
      lineHeight: positive(overlay.lineHeight, 1),
      color: textColor(overlay.color, [1, 1, 1, 1]),
    };

    const { outline, shadow, background } = overlay;
    if (outline && finite(outline.width, 0) > 0) {
      text.outline = {
        color: textColor(outline.color, [0, 0, 0, 1]),
        widthPx: px(outline.width),
      };
    }
    if (shadow) {
      text.shadow = {
        color: textColor(shadow.color, [0, 0, 0, 1]),
        dx: px(shadow.offsetX),
        dy: px(shadow.offsetY),
        blurPx: Math.max(0, px(shadow.blur)),
      };
    }
    if (background) {
      const color = textColor(background.color, [0, 0, 0, 1]);
      color[3] *= Math.min(1, Math.max(0, finite(background.opacity, 1)));
      text.background = {
        color,
        padH: Math.max(0, px(background.paddingH)),
        padV: Math.max(0, px(background.paddingV)),
        radiusPx: Math.max(0, px(background.borderRadius)),
      };
    }
    if (!animated || remainingSlices === 0) {
      texts.push(text);
      continue;
    }
    // Share the remaining bitmap budget and let later overlays use any unspent slots.
    const limit = Math.min(MAX_TEXT_SLICES_PER_OVERLAY, Math.ceil(remainingSlices / remainingOverlays));
    const layers = compileAnimatedText(text, overlay, timeline, fps, scale, usedIds, limit);
    remainingOverlays--;
    remainingSlices -= layers.length;
    texts.push(...layers);
  }
  return texts;
}

function buildStickers(input: unknown, width: number, height: number, duration: number, previewWidth?: number): StickerLayer[] {
  if (!Array.isArray(input)) return [];
  const previewScale = finite(width / positive(previewWidth, TEXT_PREVIEW_REF_WIDTH), width / TEXT_PREVIEW_REF_WIDTH);
  const sizePx = Math.min(STICKER_SIZE_MAX, Math.max(1, Math.round(STICKER_BASE_SIZE * previewScale)));
  const coordinate = (value: unknown, dimension: number) =>
    Math.round(dimension * (Math.min(200, Math.max(-100, finite(value, 50))) / 100)) || 0;
  const stickers: StickerLayer[] = [];
  for (const [index, item] of input.entries()) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const { id, emoji, startTime, endTime, x, y, scale, rotation } = item as Record<string, unknown>;
    if (typeof emoji !== "string" || !emoji.trim() || emoji.length > MAX_EMOJI_UNITS || LONE_SURROGATE.test(emoji)) continue;
    const window = resolveWindow(startTime, endTime, duration);
    if (!window) continue;
    const normalizedScale = finite(scale, 1);
    if (normalizedScale <= 0) continue;
    stickers.push({
      id: typeof id === "string" && id.length > 0 && id.length <= MAX_ID_UNITS && !LONE_SURROGATE.test(id)
        ? id : `sticker-${index}`,
      emoji,
      ...window,
      x: coordinate(x, width),
      y: coordinate(y, height),
      sizePx,
      scale: Math.min(STICKER_SCALE_MAX, Math.max(STICKER_SCALE_MIN, normalizedScale)),
      rotationDeg: (finite(rotation, 0) % 360) || 0,
    });
    if (stickers.length === MAX_STICKERS) break;
  }
  return stickers;
}

function clipTransition(clip: TimelineClip, start: number, end: number, skip: ReadonlySet<Feature>) {
  let transition = skip.has("trans.fade") ? undefined : normalizeTransitionIn(clip.transition, start, end);
  if (!transition && !skip.has("trans.motion")) {
    transition = normalizeMotionTransitionIn(clip.transition, start, end);
  }
  return transition;
}

// §5.2 Chroma sits right after `fit`, before `transitionIn`. Each segment gets its own object.
// `blend` follows `chroma` and is read only for upper-layer clips.
function keyChroma(segment: VideoSegment, clip: TimelineClip, skip: ReadonlySet<Feature>, overlay = false): VideoSegment {
  if (!skip.has(CHROMA_FEATURE)) {
    const chroma = normalizeChroma(clip.chromaKey);
    if (chroma) segment.chroma = chroma;
  }
  if (overlay && !skip.has(BLEND_FEATURE)) {
    const blend = normalizeBlend(clip.blendMode);
    if (blend) segment.blend = blend;
  }
  return segment;
}

// Geometry and keyframes, in the canonical key order after `transitionIn`.
function decorate(segment: VideoSegment, clip: TimelineClip, offset: number, skip: ReadonlySet<Feature>): void {
  const geom = clipGeom(clip, skip);
  if (geom) segment.geom = geom;
  if (!skip.has(MASK_FEATURE)) {
    // A skipped regional effect must never turn its coverage into an alpha cut.
    const source = skip.has(BLUR_FEATURE) ? cutMasksOf(clip) : clip.masks;
    const normalized = skip.has(MASK_KEY_FEATURE) ? normalizeMasks(source) : normalizeMasks(source, { offset });
    const masks = skip.has(MASK_POLY_FEATURE) ? normalized?.filter((m) => !isPolyMask(m)) : normalized;
    if (masks && masks.length > MAX_SEGMENT_MASKS) throw new PlanError("MASK_LIMIT");
    if (masks?.some((mask) => !isPolyMask(mask) && (mask.keyframes?.length ?? 0) > MAX_MASK_KEYFRAMES)) {
      throw new PlanError("MASK_KEYFRAME_LIMIT");
    }
    let total = 0;
    for (const mask of masks ?? []) {
      if (!isPolyMask(mask)) continue;
      total += mask.points.length;
      if (mask.points.length > MAX_MASK_POINTS || total > MAX_SEGMENT_MASK_POINTS) {
        throw new PlanError("MASK_POINT_LIMIT");
      }
    }
    if (masks?.length) segment.masks = masks;
  }
  if (!skip.has(BLUR_FEATURE)) {
    const blur = normalizeBlur(clip.blur, !!segment.masks);
    if (blur) segment.blur = blur;
  }
  const opacity = skip.has("key.opacity") ? [] : normalizeOpacityKeys(clip.keyframes, offset);
  const transform = skip.has("key.transform") ? [] : normalizeTransformKeys(clip.keyframes, offset);
  const keys = [...opacity, ...transform];
  if (keys.length > 0) segment.keyframes = keys;
}

/** The pieces of one ramped video clip. `base` becomes 0 once a reverse request resolves. */
interface RampUnit {
  clip: TimelineClip;
  window: RampWindow;
  offset: number;
  pieces: VideoSegment[];
  base: number;
  overlay: boolean;
}

// §4.6 freeze on a ramped clip: the pieces before the freeze point, the piece holding it, then one still.
function freezeRamp(unit: RampUnit, skip: ReadonlySet<Feature>): VideoSegment[] {
  const { clip, window, offset, pieces } = unit;
  const at = freezeTime(clip, window.end);
  if (at === undefined) return pieces;
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  const still = (start: number, sourceIn: number): VideoSegment => {
    const segment: VideoSegment = {
      clipId: first.clipId,
      uri: first.uri,
      start,
      end: window.end,
      sourceIn,
      sourceOut: last.sourceOut,
      speed: 1,
      fit: "contain",
    };
    keyChroma(segment, clip, skip, unit.overlay);
    if (start === first.start && first.transitionIn) segment.transitionIn = first.transitionIn;
    decorate(segment, clip, offset, skip);
    segment.freeze = { at: start };
    return segment;
  };
  if (at <= first.start) {
    return [still(first.start, unit.base + mapTimelineToSourceTime(at - offset, window.span, window.ramp))];
  }
  const j = pieces.findIndex((piece) => at < piece.end);
  const held = pieces[j];
  if (at === held.start) return [...pieces.slice(0, j), still(held.start, held.sourceIn)];
  held.freeze = { at };
  if (j === pieces.length - 1) return pieces.slice(0, j + 1);
  return [...pieces.slice(0, j + 1), still(held.end, held.sourceIn + (at - held.start) * held.speed)];
}

function byOffset(a: TimelineClip, b: TimelineClip): number {
  return finite(a.timelineOffset, 0) - finite(b.timelineOffset, 0);
}

export function buildRenderPlan(project: ProjectInput, settings: ExportSettings, options?: BuildOptions): RenderPlan {
  return compilePlan(project, settings, options).plan;
}

/**
 * The speech sources ducking listens to: the audible segments of `buildRenderPlan` without `duck`, outside
 * every `autoDuck` group, in plan order. Empty when ducking is omitted or no clip would duck.
 */
export function planDuckSources(project: ProjectInput, settings: ExportSettings, options?: BuildOptions): DuckSource[] {
  if (omitted(options).has(AUDIO_DUCK_FEATURE)) return [];
  const { plan, duckGroups } = compilePlan(project, settings, { ...options, duck: undefined }, true);
  if (!duckGroups.some(ducks)) return [];
  const ducked = new Set(duckGroups.filter((group) => group.autoDuck === true).flatMap((group) => group.segments));
  return plan.audioLayers.flatMap((layer) => layer.segments)
    .filter((segment) => !ducked.has(segment) && segment.gain > 0)
    .map(({ uri, start, end, sourceIn, sourceOut, speed, gain }) => ({ uri, start, end, sourceIn, sourceOut, speed, gain }));
}

function compilePlan(
  project: ProjectInput, settings: ExportSettings, options?: BuildOptions, collectDuckGroups = false,
): { plan: RenderPlan; duckGroups: DuckGroup[] } {
  const skip = omitted(options);
  // `autoDuck` / `autoDuckAmount` are read only when ducking is requested (or planDuckSources asks for the groups).
  const duckActive = options?.duck !== undefined && !skip.has(AUDIO_DUCK_FEATURE);
  const readDuck = duckActive || (collectDuckGroups && !skip.has(AUDIO_DUCK_FEATURE));
  const tracks = flattenCompoundClips(project.tracks ?? []);
  const availableTracks = tracks.filter((track) => !track.isMuted && !track.isHidden);
  const hasSolo = availableTracks.some((track) => track.isSolo);
  const activeTracks = hasSolo ? availableTracks.filter((track) => track.isSolo) : availableTracks;
  const videoTracks = tracks.filter((track) => track.type === "video" && track.clips.length > 0);
  const visibleTracks = videoTracks.filter((track) => !track.isHidden && track.clips.some(clip => !isClipDisabled(clip)));
  const videoTrack = visibleTracks[0];
  // Later visible video tracks stack above the first, in array order. Omitted, they are never read.
  const overlayTracks = skip.has(LAYER_FEATURE) ? [] : visibleTracks.slice(1);
  type Track = (typeof tracks)[number];

  const reverseOmitted = options?.omit === "v2" || options?.omit?.includes(REVERSE_FEATURE);
  type ReverseRange = { segment: VideoSegment; sourceIn: number; sourceOut?: number; unit?: RampUnit };
  const reverseRequests = new Map<string, { request: ReverseRequest; ranges: ReverseRange[] }>();
  const videoClips = new Map<VideoSegment, TimelineClip>();
  const rampUnits = new Map<VideoSegment, RampUnit>();

  // Same single request per clip as without a ramp. Resolved, every piece plays the derived file from its start
  // with the ramp in playback order, so piece k reads from the curve offset of its own start.
  function registerRampReverse(unit: RampUnit, cuts: readonly SpeedRampCut[]): void {
    const { clip, window, pieces } = unit;
    const inUs = Math.round(window.trimStart * 1_000_000);
    const outUs = Math.round(window.sourceOut * 1_000_000);
    const length = (outUs - inUs) / 1_000_000;
    if (!(length > cuts[0].source)) return;
    const request = { uri: clip.sourceUri, inUs, outUs };
    const key = reverseRequestKey(request);
    const entry = reverseRequests.get(key) ?? { request, ranges: [] };
    pieces.forEach((segment, index) => {
      const next = index + 1 < pieces.length ? cuts[index + 1] : undefined;
      entry.ranges.push({ segment, sourceIn: cuts[index].source, sourceOut: next?.source, unit });
    });
    reverseRequests.set(key, entry);
  }

  // One track to its segments. Overlay tracks ignore transitions and drop clips that start at or after `limit`.
  function trackSegments(track: Track, overlay: boolean, limit: number): { segments: VideoSegment[]; end: number } {
    const segments: VideoSegment[] = [];
    let cursor = 0;
    for (const clip of [...track.clips].sort(byOffset)) {
      if (isClipDisabled(clip)) continue;
      const offset = Math.max(0, finite(clip.timelineOffset, 0));
      const ramp = sanitizeSpeedRamp(clip.speedRamp);
      if (ramp) {
        const window = rampWindow(clip, ramp, offset, cursor);
        if (!window) continue;
        if (overlay && window.start >= limit) continue;
        const transition = overlay ? undefined : clipTransition(clip, window.start, window.end, skip);
        const { cuts, ranges } = rampRanges(window, offset, transition?.durationSec ?? 0);
        if (ranges.length === 0) continue;
        const pieces = ranges.map((range) => keyChroma(rangeSegment(clip.id, clip.sourceUri, range), clip, skip, overlay));
        if (transition) pieces[0].transitionIn = transition;
        for (const piece of pieces) decorate(piece, clip, offset, skip);
        const unit: RampUnit = { clip, window, offset, pieces, base: window.trimStart, overlay };
        if (!reverseOmitted && clip.isReversed === true) {
          registerRampReverse(unit, cuts);
        }
        rampUnits.set(pieces[0], unit);
        for (const piece of pieces) {
          segments.push(piece);
          videoClips.set(piece, clip);
        }
        cursor = window.end;
        continue;
      }
      const segment = buildVideoSegment(clip, offset, cursor);
      if (!segment) continue;
      if (overlay && segment.start >= limit) continue;
      keyChroma(segment, clip, skip, overlay);
      const transition = overlay ? undefined : clipTransition(clip, segment.start, segment.end, skip);
      if (transition) segment.transitionIn = transition;
      decorate(segment, clip, offset, skip);
      if (!reverseOmitted && clip.isReversed === true) {
        const inUs = Math.round(Math.max(0, finite(clip.trimStart, 0)) * 1_000_000);
        const outUs = Math.round(segment.sourceOut * 1_000_000);
        const sourceIn = (segment.start - offset) * segment.speed;
        if ((outUs - inUs) / 1_000_000 > sourceIn) {
          const request = { uri: clip.sourceUri, inUs, outUs };
          const key = reverseRequestKey(request);
          const entry = reverseRequests.get(key) ?? { request, ranges: [] };
          entry.ranges.push({ segment, sourceIn });
          reverseRequests.set(key, entry);
        }
      }
      segments.push(segment);
      videoClips.set(segment, clip);
      cursor = segment.end;
    }
    return { segments, end: cursor };
  }

  let baseSegments: VideoSegment[] = [];
  let duration = 0;
  if (videoTrack) {
    ({ segments: baseSegments, end: duration } = trackSegments(videoTrack, false, Number.POSITIVE_INFINITY));
  } else if (videoTracks.length === 0) {
    const segment = buildVideoSegment({ ...project, sourceUri: project.videoUri }, 0);
    if (segment) {
      baseSegments.push(segment);
      duration = segment.end;
    }
  }
  if (baseSegments.length === 0) throw new PlanError("EMPTY_TIMELINE");

  // Bottom first. A track whose clips all start at or after the end of layer 0 is not a layer.
  const videoId = videoTrack?.id ?? project.id;
  const layers: { id: string; track: Track | undefined; segments: VideoSegment[] }[] = [
    { id: videoId, track: videoTrack, segments: baseSegments },
  ];
  for (const track of overlayTracks) {
    const { segments } = trackSegments(track, true, duration);
    if (segments.length > 0) layers.push({ id: track.id, track, segments });
  }
  if (layers.length > MAX_VIDEO_LAYERS) throw new PlanError("LAYER_LIMIT");

  const missing: ReverseRequest[] = [];
  for (const { request, ranges } of reverseRequests.values()) {
    const uri = options?.derived?.({ ...request });
    if (typeof uri !== "string" || uri.trim() === "") {
      missing.push(request);
      continue;
    }
    for (const { segment, sourceIn, sourceOut, unit } of ranges) {
      segment.uri = uri;
      segment.sourceIn = sourceIn;
      segment.sourceOut = sourceOut ?? (request.outUs - request.inUs) / 1_000_000;
      if (unit) unit.base = 0;
    }
  }
  if (missing.length) throw new PlanError("DERIVED_MISSING", missing);

  // The preview uses the first audio track to control the video player's sound.
  const mainAudioTrack = tracks.find((track) => track.type === "audio");
  // Include sources whose clips are fully covered and emit no video segment.
  const videoSourceUris = new Set(videoTracks.flatMap((track) => track.clips.map((clip) => clip.sourceUri)));
  if (videoTracks.length === 0) videoSourceUris.add(project.videoUri);
  const linkedAudioByUri = new Map<string, TimelineClip[]>();
  for (const clip of mainAudioTrack?.clips ?? []) {
    if (!videoSourceUris.has(clip.sourceUri)) continue;
    const matches = linkedAudioByUri.get(clip.sourceUri);
    if (matches) matches.push(clip);
    else linkedAudioByUri.set(clip.sourceUri, [clip]);
  }

  const mainAudioActive = mainAudioTrack && activeTracks.includes(mainAudioTrack);
  const audioLayers: AudioLayer[] = [];
  const trackPan = (track?: Track) => skip.has(AUDIO_PAN_FEATURE) ? 0 : normalizeTrackPan(track?.pan);
  function addAudioLayer(id: string, kind: AudioLayer["kind"], segments: AudioSegment[], pan: number) {
    if (!segments.length) return;
    const layer: AudioLayer = { id, kind, segments };
    if (pan) layer.pan = pan;
    audioLayers.push(layer);
  }
  const duckGroups: DuckGroup[] = [];
  function collectAudioGroup(segments: AudioSegment[], clip?: TimelineClip, linked?: TimelineClip) {
    attachAudioFx(segments, clip ?? {}, skip, linked);
    if (skip.has(AUDIO_DUCK_FEATURE) || !segments.length || !(segments[0].gain > 0)) return;
    const envelope = sanitizeVolumeKeyframes(clip?.volumeKeyframes) ?? sanitizeVolumeKeyframes(linked?.volumeKeyframes);
    if (!readDuck && !envelope) return;
    duckGroups.push({
      segments, envelope,
      anchor: clip ? Math.max(0, finite(clip.timelineOffset, 0)) : segments[0].start,
      autoDuck: readDuck ? clip?.autoDuck ?? linked?.autoDuck : undefined,
      amount: readDuck ? clip?.autoDuckAmount ?? linked?.autoDuckAmount : undefined,
    });
  }

  // The sound of one video layer's own clips, or of their linked clips on the first audio track.
  function addClipAudio(id: string, segments: readonly VideoSegment[], track: Track | undefined) {
    const ownPan = trackPan(track);
    const linkedPan = trackPan(mainAudioTrack);
    const linkedAudio: AudioSegment[] = [];
    const clipAudioActive = track ? activeTracks.includes(track) : !hasSolo;
    const clipAudio: AudioSegment[] = [];
    // Consecutive segments of one clip (the pieces of a ramp) form one effect group.
    let group: { clip: TimelineClip | undefined; linked: TimelineClip | undefined; segments: AudioSegment[] } | undefined;
    const closeGroup = () => {
      if (group) {
        collectAudioGroup(group.segments, group.clip, group.linked);
      }
      group = undefined;
    };
    for (const segment of segments) {
      const clip = videoClips.get(segment);
      const matches = linkedAudioByUri.get(clip?.sourceUri ?? segment.uri);
      const linkedClip = resolveLinkedAudioClip(
        matches, clip?.timelineOffset ?? segment.start, clip ? clipEndTime(clip) : segment.end, clip,
      );
      if (linkedClip === null) continue;
      let audio: AudioSegment[];
      if (linkedClip && mainAudioTrack) {
        if (!mainAudioActive || isClipDisabled(linkedClip)) continue;
        const linked = audioSegment(segment, linkedClip.volume, mainAudioTrack.volume, duration);
        // Keep split boundaries explicit while omitting silent single-source links as before.
        audio = linked && (linked.gain > 0 || (matches?.length ?? 0) > 1) ? [{ ...linked, gain: Math.min(1, linked.gain) }] : [];
      } else {
        const own = clipAudioActive ? audioSegment(segment, clip?.volume ?? 1, track?.volume ?? 1, duration) : null;
        audio = own ? [own] : [];
      }
      if (audio.length === 0) continue;
      if (!group || !clip || group.clip !== clip) {
        closeGroup();
        group = { clip, linked: linkedClip && mainAudioTrack ? linkedClip : undefined, segments: [] };
      }
      group.segments.push(...audio);
      if (linkedClip && linkedPan !== ownPan) linkedAudio.push(...audio);
      else clipAudio.push(...audio);
    }
    closeGroup();
    addAudioLayer(id, "clip", clipAudio, ownPan);
    addAudioLayer(clipAudio.length ? `${id}#linked` : id, "clip", linkedAudio, linkedPan);
  }
  for (const layer of layers) {
    addClipAudio(layer.id, layer.segments, layer.track);
  }

  for (const track of activeTracks) {
    if (track.type === "video") continue;
    const layers: AudioSegment[][] = [];
    for (const clip of [...track.clips].sort(byOffset)) {
      if (isClipDisabled(clip)) continue;
      if (track === mainAudioTrack && linkedAudioByUri.has(clip.sourceUri)) continue;
      const offset = Math.max(0, finite(clip.timelineOffset, 0));
      const ramp = sanitizeSpeedRamp(clip.speedRamp);
      let pieces: AudioSegment[];
      if (ramp) {
        const window = rampWindow(clip, ramp, offset);
        const ranges = window ? rampRanges(window, offset, 0).ranges : [];
        pieces = ranges.flatMap((range) =>
          audioSegment({ ...range, uri: clip.sourceUri }, clip.volume, track.volume, duration) ?? []);
      } else {
        const range = buildVideoSegment(clip, offset);
        const segment = range && audioSegment(range, clip.volume, track.volume, duration);
        pieces = segment ? [segment] : [];
      }
      if (pieces.length === 0) continue;
      collectAudioGroup(pieces, clip);

      // A ramped clip's pieces stay together on the layer chosen for the first one.
      const layer = layers.find((segments) => segments[segments.length - 1].end <= pieces[0].start);
      if (layer) {
        layer.push(...pieces);
      } else {
        layers.push(pieces);
      }
    }
    for (const [index, segments] of layers.entries()) {
      const id = index === 0 ? track.id : `${track.id}#${index}`;
      addAudioLayer(id, track.type, segments, trackPan(track));
    }
  }

  const bgm = project.bgmTrack;
  if (!hasSolo && bgm?.uri?.trim() && !tracks.some((track) => track.type === "bgm" && track.clips.length > 0)) {
    const range = { uri: bgm.uri, start: 0, end: bgm.duration, sourceIn: 0, sourceOut: bgm.duration, speed: 1 };
    if (Number.isFinite(bgm.duration)) {
      const segment = audioSegment(range, bgm.volume, 1, duration);
      if (segment) audioLayers.push({ id: bgm.id, kind: "bgm", segments: [segment] });
    }
  }

  if (!hasSolo) {
    for (const [index, voice] of (project.voiceOvers ?? []).entries()) {
      const start = Math.max(0, finite(voice.startTime, 0));
      const end = start + voice.duration;
      if (!voice.uri?.trim() || !Number.isFinite(end)) continue;
      const range = { uri: voice.uri, start, end, sourceIn: 0, sourceOut: voice.duration, speed: 1 };
      const segment = audioSegment(range, voice.volume, 1, duration);
      if (segment) audioLayers.push({ id: `voice-over-${index}`, kind: "voiceOver", segments: [segment] });
    }
  }

  // Legacy `bgmTrack` and `voiceOvers` have no ducking fields, so they never form a group.
  if (duckGroups.length) {
    const speech = duckActive ? normalizeDuckSpeech((options.duck as { speech?: unknown } | null)?.speech) : [];
    for (const group of duckGroups) attachAudioDuck(group, speech);
  }

  // Loudness normalization scales the wire `gain`, clamped to the range both native parsers accept.
  const loudnessGain = options?.loudnessGain;
  if (typeof loudnessGain === "number" && Number.isFinite(loudnessGain) && loudnessGain > 0 && loudnessGain !== 1) {
    for (const layer of audioLayers) {
      for (const segment of layer.segments) {
        segment.gain = Math.min(MAX_NATIVE_AUDIO_VOLUME, Math.max(0, segment.gain * loudnessGain));
      }
    }
  }

  // Duck and loudness may have silenced the entire layer.
  for (const layer of audioLayers) {
    if (layer.pan && !layer.segments.some((segment) => segment.gain > 0)) delete layer.pan;
  }

  // Legacy projects have no clips to read.
  function freezeSegments(input: VideoSegment[]): VideoSegment[] {
    const frozen: VideoSegment[] = [];
    for (let index = 0; index < input.length; index++) {
      const segment = input[index];
      const unit = rampUnits.get(segment);
      if (unit) {
        frozen.push(...freezeRamp(unit, skip));
        index += unit.pieces.length - 1;
        continue;
      }
      const clip = videoClips.get(segment);
      const at = clip && freezeTime(clip, segment.end);
      if (at !== undefined) segment.freeze = { at };
      frozen.push(segment);
    }
    return frozen;
  }
  if (!skip.has("time.freeze")) {
    for (const layer of layers) layer.segments = freezeSegments(layer.segments);
  }

  // Each layer gets its own looks; the tables merge bottom layer first, one entry per id.
  let luts: { [lutId: string]: LutEntry } | undefined;
  const layerSegments = layers.map((layer) => {
    if (skip.has("look.lut33")) return layer.segments;
    const compiled = compileAdjustmentLooks(layer.segments, project);
    if (compiled.luts) {
      luts = { ...luts };
      for (const [id, entry] of Object.entries(compiled.luts)) {
        if (id in luts) continue;
        if (Object.keys(luts).length >= MAX_PLAN_LUTS) throw new PlanError("LUT_LIMIT");
        luts[id] = entry;
      }
    }
    return compiled.segments;
  });
  // Look splits share nested values and can move masks ahead of transitionIn and geom.
  // Rebuild the masked suffix in wire order and give each run independent values.
  for (const segments of layerSegments) {
    segments.forEach((segment, index) => {
      const { chroma } = segment;
      if (chroma) segment.chroma = { ...chroma, color: [...chroma.color] as typeof chroma.color };
      if (!segment.masks && !segment.blur) return;
      const { masks, blur, keyframes, look, freeze, ...base } = segment;
      const copiedMasks = masks?.map((mask) => {
        if (isPolyMask(mask)) {
          return { ...mask, points: mask.points.map(([x, y]): [number, number] => [x, y]) };
        }
        return mask.keyframes
          ? { ...mask, keyframes: mask.keyframes.map((key) => ({ ...key })) }
          : { ...mask };
      });
      segments[index] = {
        ...base,
        ...(copiedMasks ? { masks: copiedMasks } : {}),
        ...(blur ? { blur: { ...blur } } : {}),
        ...(keyframes ? { keyframes } : {}),
        ...(look ? { look } : {}),
        ...(freeze ? { freeze } : {}),
      };
    });
  }

  const { width, height, videoBitrate, audioBitrate } = resolveOutputSize(
    project.aspectRatio,
    settings.quality,
    settings.customWidth,
  );
  const stickers = skip.has("overlay.sticker") ? []
    : buildStickers(project.stickers, width, height, duration, settings.previewWidth);

  // Only segments that survived the per-layer overlap rules count, so a fully covered clip needs nothing.
  const requires: Feature[] = [];
  const videoSegments = layers.flatMap((layer) => layer.segments);
  const audioSegments = audioLayers.flatMap((layer) => layer.segments);
  if (audioSegments.some((segment) => segment.duck)) requires.push(AUDIO_DUCK_FEATURE);
  if (audioSegments.some((segment) => segment.eq)) requires.push("audio.eq");
  if (audioSegments.some((segment) => segment.fade)) requires.push("audio.fade");
  if (audioLayers.some((layer) => layer.pan !== undefined)) requires.push(AUDIO_PAN_FEATURE);
  if (videoSegments.some((segment) => segment.blend)) requires.push(BLEND_FEATURE);
  if (videoSegments.some((segment) => segment.blur)) requires.push(BLUR_FEATURE);
  if (videoSegments.some((segment) => segment.chroma)) requires.push(CHROMA_FEATURE);
  if (videoSegments.some((segment) => segment.masks)) requires.push(MASK_FEATURE);
  if (videoSegments.some((segment) => segment.masks?.some(isPolyMask))) requires.push(MASK_POLY_FEATURE);
  if (videoSegments.some((segment) => segment.geom?.crop)) requires.push("geom.crop");
  if (videoSegments.some((segment) => segment.geom?.flipH || segment.geom?.flipV)) requires.push("geom.flip");
  if (videoSegments.some((segment) => segment.masks?.some((mask) => !isPolyMask(mask) && (mask.rotation !== undefined || mask.keyframes)))) {
    requires.push(MASK_KEY_FEATURE);
  }
  if (videoSegments.some((segment) => segment.keyframes?.some((key) => key.prop === "opacity"))) {
    requires.push("key.opacity");
  }
  if (videoSegments.some((segment) => segment.keyframes?.some((key) => key.prop !== "opacity"))) {
    requires.push("key.transform");
  }
  if (layers.length > 1) requires.push(LAYER_FEATURE);
  if (luts) requires.push("look.lut33");
  if (stickers.length > 0) requires.push("overlay.sticker");
  if (videoSegments.some((segment) => segment.freeze)) requires.push("time.freeze");
  if (videoSegments.some((segment) => segment.transitionIn?.type === "fade")) requires.push("trans.fade");
  if (videoSegments.some((segment) => isMotionTransitionType(segment.transitionIn?.type))) requires.push("trans.motion");

  const bitrates = { videoBitrate, audioBitrate };
  const encoding: Pick<RenderPlan["output"], "fps" | "videoCodec"> = {
    fps: settings.fps === 24 || settings.fps === 60 ? settings.fps : 30,
    videoCodec: settings.codec === "h265" ? "hevc" : "h264",
  };
  const plan: RenderPlan = {
    version: requires.length > 0 ? 2 : 1,
    ...(requires.length > 0 ? { requires } : {}),
    output: {
      width,
      height,
      // Key order only: plans with a look match the shared native vectors as text, others keep their bytes.
      ...(luts ? { ...encoding, ...bitrates } : { ...bitrates, ...encoding }),
      audioSampleRate: 48000,
      audioChannels: 2,
      durationSec: duration,
      background: [0, 0, 0, 1],
    },
    videoLayers: layers.map((layer, index) => ({ id: layer.id, segments: layerSegments[index] })),
    audioLayers,
    texts: buildTexts(project, width, height, duration, encoding.fps, settings.previewWidth),
    ...(stickers.length > 0 ? { stickers } : {}),
    ...(luts ? { luts } : {}),
  };
  return { plan, duckGroups };
}
