import type { BlendMode, KeyframeProperty, TransitionType } from "../editor-context";

export type Sec = number;
export type RGBA = [number, number, number, number];

export interface RenderPlan {
  version: 1;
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
  videoLayers: VideoLayer[];
  audioLayers: AudioLayer[];
  texts: TextLayer[];
}

export interface VideoLayer {
  id: string;
  segments: VideoSegment[];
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
  transitionIn?: { type: TransitionType; durationSec: Sec };
  look?: { lut33?: string; vignette?: number; sharpness?: number };
  geom?: {
    crop?: { t: number; r: number; b: number; l: number };
    flipH?: boolean;
    flipV?: boolean;
  };
  kind?: "video" | "still" | "reversed";
  keyframes?: { prop: KeyframeProperty; t: Sec; v: number; ease: string }[];
  blend?: BlendMode;
  chroma?: { color: RGBA; similarity: number; smoothness: number };
}

export interface AudioLayer {
  id: string;
  kind: "clip" | "audio" | "bgm" | "voiceOver";
  segments: AudioSegment[];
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

export class PlanError extends Error {
  constructor(readonly code: "EMPTY_TIMELINE") {
    super(code);
    this.name = "PlanError";
  }
}
