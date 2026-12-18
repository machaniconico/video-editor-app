import type { ReverseRequest } from "./reverse";

import type { BlendMode } from "../editor-context";

export type Sec = number;
export type RGBA = [number, number, number, number];

/** Capabilities a plan can require from the native exporter. The union grows with each slice. */
/** The 11 separable blend modes a plan can carry. "normal" is the absence of `blend`. */
export type BlendModeWire = Exclude<BlendMode, "normal">;
export type Feature = "audio.duck" | "audio.eq" | "audio.fade" | "audio.pan" | "fx.blend" | "fx.blur" | "fx.chroma" | "fx.mask" | "fx.mask.poly" | "geom.crop" | "geom.flip" | "key.mask" | "key.opacity" | "key.transform" | "layer.multi" | "look.lut33" | "overlay.sticker" | "time.freeze" | "trans.fade" | "trans.motion";
export type KeyEase = "linear" | "ease-in" | "ease-out" | "ease-in-out";
export interface OpacityKey {
  prop: "opacity";
  t: Sec;
  v: number;
  ease: KeyEase;
}

export type TransformProp = "x" | "y" | "scale" | "rotation";
export interface TransformKey {
  prop: TransformProp;
  t: Sec;
  v: number;
  ease: KeyEase;
}
export type SegmentKey = OpacityKey | TransformKey;

/** A 33³ table of output R′G′B′ bytes, R fastest, as unpadded Base64. */
export interface LutEntry {
  size: 33;
  format: "u8rgb";
  data: string;
}

export interface RenderPlan {
  version: 1 | 2;
  /** Present if and only if version === 2. Strictly ascending and equal to the features the plan uses. */
  requires?: Feature[];
  output: {
    width: number;
    height: number;
    fps: 24 | 30 | 60;
    videoCodec: "h264" | "hevc";
    videoBitrate: number;
    audioBitrate: number;
    audioSampleRate: 48000;
    audioChannels: 2;
    durationSec: Sec;
    background: RGBA;
  };
  /** Bottom first. More than one layer needs "layer.multi" in requires. Layers above the first carry no transitionIn. */
  videoLayers: VideoLayer[];
  audioLayers: AudioLayer[];
  texts: TextLayer[];
  /** Present with "overlay.sticker" in requires. Drawn above texts, bottom first. */
  stickers?: StickerLayer[];
  /** Keyed by the SHA-256 of the decoded bytes. Present if and only if a video segment has a `look`. */
  luts?: { [lutId: string]: LutEntry };
}

export interface VideoLayer {
  id: string;
  segments: VideoSegment[];
}

export type MotionTransitionType =
  | "slide-left" | "slide-right" | "slide-up" | "slide-down"
  | "zoom-in" | "zoom-out"
  | "wipe-left" | "wipe-right" | "wipe-up" | "wipe-down";

export interface TransitionIn {
  type: "fade" | MotionTransitionType;
  durationSec: Sec;
}

export interface VideoSegment {
  clipId: string;
  uri: string;
  start: Sec;
  end: Sec;
  sourceIn: Sec;
  sourceOut: Sec;
  speed: number;
  fit: "contain";
  transitionIn?: TransitionIn;
  /** The segment's picture pixels pass through `luts[lutId]`. Padding, background and text do not. */
  look?: { lutId: string };
  geom?: {
    /** Fractions of the oriented frame in [0, 0.45]; never all zero. */
    crop?: { t: number; r: number; b: number; l: number };
    flipH?: true;
    flipV?: true;
  };
  /**
   * From `at` (plan timeline seconds) to `end` the picture holds what it shows at `at`. Audio is unaffected.
   * `at` is below `end`, and can be below `start` when an earlier clip covers the freeze point.
   */
  freeze?: { at: Sec };
  kind?: "video" | "still" | "reversed";
  masks?: SegmentMaskWire[];
  blur?: { mode: "gaussian" | "mosaic"; intensity: number; target?: "clip" | "mask" };
  keyframes?: SegmentKey[];
  blend?: BlendModeWire;
  /** Present with "fx.chroma" in requires. Byte RGB key colour and percent settings, as sanitizeChromaKey returns them. */
  chroma?: { color: [number, number, number]; similarity: number; smoothness: number; spill: number };
}

export interface MaskKeyframeWire {
  t: Sec;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  ease: KeyEase;
}

export interface PolyMaskWire {
  shape: "custom";
  feather: number;
  inverted: boolean;
  points: [number, number][];
}

export type SegmentMaskWire = MaskWire | PolyMaskWire;

/** Percent of the fitted picture, top-left origin. Feather is 0..50 percent of the mask size. */
export interface MaskWire {
  shape: "rectangle" | "ellipse";
  x: number;
  y: number;
  width: number;
  height: number;
  feather: number;
  inverted: boolean;
  /** Clockwise degrees about the mask centre. */
  rotation?: number;
  /** Strictly increasing plan seconds, up to 256 snapshots. */
  keyframes?: MaskKeyframeWire[];
}

export interface AudioLayer {
  id: string;
  kind: "clip" | "audio" | "bgm" | "voiceOver";
  segments: AudioSegment[];
  pan?: number;
}

export interface AudioSegment {
  uri: string;
  start: Sec;
  end: Sec;
  sourceIn: Sec;
  sourceOut: Sec;
  speed: number;
  gain: number;
  preservePitch: true;
  /** Present with "audio.eq" in requires. Never all zero. */
  eq?: AudioEq;
  /** Present with "audio.fade" in requires. The clip's audible window in plan seconds, the same on every piece. */
  fade?: AudioFade;
  /** Present with "audio.duck" in requires. Spans exactly `[start, end]`, never all 1. */
  duck?: AudioDuck;
}

/** Piecewise-linear gain over the segment, [plan seconds, gain]. Never all 1. */
export interface AudioDuck {
  points: [Sec, number][];
}

export interface AudioEq {
  lowDb: number;
  midDb: number;
  highDb: number;
}

export interface AudioFade {
  start: Sec;
  end: Sec;
  inSec: Sec;
  outSec: Sec;
}

export interface TextLayer {
  id: string;
  text: string;
  start: Sec;
  end: Sec;
  x: number;
  y: number;
  rotationDeg: number;
  fontSizePx: number;
  fontFamily: string | null;
  bold: boolean;
  italic: boolean;
  align: "left" | "center" | "right";
  letterSpacingPx: number;
  lineHeight: number;
  color: RGBA;
  outline?: { color: RGBA; widthPx: number };
  shadow?: { color: RGBA; dx: number; dy: number; blurPx: number };
  background?: { color: RGBA; padH: number; padV: number; radiusPx: number };
}

export interface StickerLayer {
  id: string;
  emoji: string;
  start: Sec;
  end: Sec;
  x: number;
  y: number;
  sizePx: number;
  scale: number;
  rotationDeg: number;
}

export class PlanError extends Error {
  readonly missing: readonly ReverseRequest[] | undefined;

  constructor(readonly code: "EMPTY_TIMELINE" | "DERIVED_MISSING" | "LUT_LIMIT" | "LAYER_LIMIT" | "DUCK_LIMIT" | "MASK_LIMIT" | "MASK_KEYFRAME_LIMIT" | "MASK_POINT_LIMIT", missing?: readonly ReverseRequest[]) {
    super(code);
    this.name = "PlanError";
    this.missing = code === "DERIVED_MISSING" ? missing : undefined;
  }
}
