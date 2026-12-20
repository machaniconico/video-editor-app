import React, { createContext, useContext, useReducer, useCallback, useEffect, useRef } from "react";
import { newProjectId, openKey, projectStore, shouldAutosave } from "./autosave";
import { sanitizeCompoundClips } from "./compound-clips";
import type { Keyframe } from "./keyframes";
import type { AudioEqSettings } from "./audio-pro";
import type { ChromaKeySettings } from "./chroma-key";
import type { SpeedRamp } from "./speed-ramp";
import type { WordHighlightStyle } from "./text-animation";
import type {
  ColorWheelAdjustments,
  ColorWheelPoint,
  ColorWheelZone,
  HslAdjustments,
  HslBandAdjustment,
  HslBandId,
} from "./engine/hsl-color";
import type { ToneCurveAdjustments } from "./engine/tone-curves";

export { DEFAULT_CHROMA_KEY, type ChromaKeySettings } from "./chroma-key";
export type { WordHighlightStyle } from "./text-animation";
export type {
  ColorWheelAdjustments,
  ColorWheelPoint,
  ColorWheelZone,
  HslAdjustments,
  HslBandAdjustment,
  HslBandId,
} from "./engine/hsl-color";
export type { ToneCurveAdjustments, ToneCurveChannel, ToneCurvePoint } from "./engine/tone-curves";

// Types

// ---- Aspect Ratio types ----

export interface AspectRatioPreset {
  id: string;
  label: string;
  subtitle: string;
  width: number;
  height: number;
}

export const ASPECT_RATIO_PRESETS: AspectRatioPreset[] = [
  { id: "9:16", label: "9:16", subtitle: "TikTok / Reels / Shorts", width: 9, height: 16 },
  { id: "16:9", label: "16:9", subtitle: "YouTube", width: 16, height: 9 },
  { id: "1:1", label: "1:1", subtitle: "Instagram 投稿", width: 1, height: 1 },
  { id: "4:5", label: "4:5", subtitle: "Instagram フィード", width: 4, height: 5 },
  { id: "4:3", label: "4:3", subtitle: "スタンダード", width: 4, height: 3 },
  { id: "21:9", label: "21:9", subtitle: "シネマスコープ", width: 21, height: 9 },
];

// ---- Project Templates ----

export interface ProjectTemplate {
  id: string;
  label: string;
  description: string;
  icon: string;
  aspectRatio: string;
  /** Pre-configured settings to apply */
  preset: {
    filter?: string;
    speed?: number;
    textOverlays?: Partial<TextOverlay>[];
    effects?: VideoEffect[];
    colorAdjustments?: Partial<ColorAdjustments>;
  };
}

export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  {
    id: "vlog",
    label: "Vlog",
    description: "日常の記録に最適。16:9、暖かい色味",
    icon: "video",
    aspectRatio: "16:9",
    preset: {
      filter: "warm",
      colorAdjustments: { brightness: 5, saturation: 10, temperature: 15 },
    },
  },
  {
    id: "tiktok",
    label: "TikTok / Reels",
    description: "縦動画、鮮やかな色味、テキスト付き",
    icon: "play.rectangle.fill",
    aspectRatio: "9:16",
    preset: {
      filter: "vivid",
      colorAdjustments: { contrast: 10, saturation: 15 },
      textOverlays: [
        { text: "タイトルを入力", fontSize: 32, bold: true, color: "#FFFFFF", x: 50, y: 15, alignment: "center", outline: { color: "#000000", width: 2 } },
      ],
    },
  },
  {
    id: "cinematic",
    label: "シネマティック",
    description: "映画風の21:9、ドラマチックな色味",
    icon: "film",
    aspectRatio: "21:9",
    preset: {
      filter: "dramatic",
      colorAdjustments: { contrast: 15, shadows: -10, highlights: -5, vignetteAmount: 30 },
    },
  },
  {
    id: "instagram",
    label: "Instagram",
    description: "正方形、クリーンな見た目",
    icon: "camera",
    aspectRatio: "1:1",
    preset: {
      colorAdjustments: { brightness: 5, saturation: 5, sharpness: 10 },
    },
  },
  {
    id: "presentation",
    label: "プレゼン",
    description: "16:9、テキスト中心のレイアウト",
    icon: "rectangle.on.rectangle",
    aspectRatio: "16:9",
    preset: {
      textOverlays: [
        { text: "プレゼンタイトル", fontSize: 42, bold: true, color: "#FFFFFF", x: 50, y: 40, alignment: "center", background: { color: "#000000", opacity: 0.5, paddingH: 20, paddingV: 10, borderRadius: 8 } },
        { text: "サブタイトル", fontSize: 20, bold: false, color: "#CCCCCC", x: 50, y: 55, alignment: "center" },
      ],
    },
  },
  {
    id: "music-video",
    label: "ミュージックビデオ",
    description: "9:16、ネオンエフェクト付き",
    icon: "music.note",
    aspectRatio: "9:16",
    preset: {
      effects: [{ type: "neon-glow", intensity: 30 }],
      colorAdjustments: { contrast: 10, saturation: 20 },
    },
  },
];

// ---- Google Fonts for Expo ----

export const GOOGLE_FONTS = [
  { id: "system", label: "システム", family: undefined },
  { id: "serif", label: "明朝", family: "serif" },
  { id: "monospace", label: "等幅", family: "monospace" },
  { id: "noto-sans-jp", label: "Noto Sans JP", family: "NotoSansJP-Regular" },
  { id: "noto-serif-jp", label: "Noto Serif JP", family: "NotoSerifJP-Regular" },
  { id: "m-plus-rounded", label: "M+ Rounded", family: "MPLUSRounded1c-Regular" },
  { id: "kosugi-maru", label: "小杉丸ゴシック", family: "KosugiMaru-Regular" },
  { id: "sawarabi-gothic", label: "さわらびゴシック", family: "SawarabiGothic-Regular" },
  { id: "zen-kaku-gothic", label: "Zen角ゴシック", family: "ZenKakuGothicNew-Regular" },
  { id: "dela-gothic", label: "デラゴシック", family: "DelaGothicOne-Regular" },
  { id: "hachi-maru-pop", label: "はちまるポップ", family: "HachiMaruPop-Regular" },
];

// ---- Cloud Sync types ----

export interface CloudSyncState {
  isEnabled: boolean;
  lastSyncedAt: string | null;
  isSyncing: boolean;
}

export type TextAlignment = "left" | "center" | "right";

export type TextAnimationType =
  | "none"
  | "fade-in"
  | "fade-out"
  | "typewriter"
  | "bounce"
  | "slide-up"
  | "slide-down"
  | "slide-left"
  | "slide-right"
  | "scale-up"
  | "scale-down"
  | "rotate-in"
  | "glitch"
  | "wave";

export type TextAnimationEasing = "ease-out" | "ease-in-out" | "linear" | "spring";

export interface TextAnimation {
  type: TextAnimationType;
  /** Duration of the animation in seconds */
  duration: number;
  /** Optional motion curve. Omitted keeps the legacy ease-out motion. */
  easing?: TextAnimationEasing;
}

export interface TextOutline {
  color: string;
  width: number;
}

export interface TextShadow {
  color: string;
  offsetX: number;
  offsetY: number;
  blur: number;
}

export interface TextBackground {
  color: string;
  opacity: number;
  paddingH: number;
  paddingV: number;
  borderRadius: number;
}

export const TEXT_ANIMATION_PRESETS: { type: TextAnimationType; label: string }[] = [
  { type: "none", label: "なし" },
  { type: "fade-in", label: "フェードイン" },
  { type: "fade-out", label: "フェードアウト" },
  { type: "typewriter", label: "タイプライター" },
  { type: "bounce", label: "バウンス" },
  { type: "slide-up", label: "スライドアップ" },
  { type: "slide-down", label: "スライドダウン" },
  { type: "slide-left", label: "スライド左" },
  { type: "slide-right", label: "スライド右" },
  { type: "scale-up", label: "拡大" },
  { type: "scale-down", label: "縮小" },
  { type: "rotate-in", label: "回転イン" },
  { type: "glitch", label: "グリッチ" },
  { type: "wave", label: "ウェーブ" },
];

export { GOOGLE_FONTS as FONT_FAMILIES };

export interface TextTemplate {
  id: string;
  label: string;
  style: Partial<TextOverlay>;
}

export const TEXT_TEMPLATES: TextTemplate[] = [
  {
    id: "title",
    label: "タイトル",
    style: {
      fontSize: 48,
      bold: true,
      color: "#FFFFFF",
      alignment: "center",
      outline: { color: "#000000", width: 2 },
      shadow: { color: "rgba(0,0,0,0.5)", offsetX: 2, offsetY: 2, blur: 4 },
      animationIn: { type: "scale-up", duration: 0.5 },
    },
  },
  {
    id: "subtitle",
    label: "字幕",
    style: {
      fontSize: 20,
      bold: false,
      color: "#FFFFFF",
      alignment: "center",
      y: 85,
      background: { color: "#000000", opacity: 0.6, paddingH: 12, paddingV: 4, borderRadius: 4 },
    },
  },
  {
    id: "lower-third",
    label: "ローワーサード",
    style: {
      fontSize: 24,
      bold: true,
      color: "#FFFFFF",
      alignment: "left",
      x: 10,
      y: 75,
      background: { color: "#007AFF", opacity: 0.85, paddingH: 16, paddingV: 8, borderRadius: 6 },
      animationIn: { type: "slide-left", duration: 0.4 },
    },
  },
  {
    id: "callout",
    label: "コールアウト",
    style: {
      fontSize: 28,
      bold: true,
      color: "#FFD60A",
      alignment: "center",
      outline: { color: "#000000", width: 3 },
      animationIn: { type: "bounce", duration: 0.5 },
    },
  },
  {
    id: "minimal",
    label: "ミニマル",
    style: {
      fontSize: 18,
      bold: false,
      color: "#FFFFFF",
      alignment: "left",
      letterSpacing: 2,
      animationIn: { type: "fade-in", duration: 0.8 },
    },
  },
  {
    id: "impact",
    label: "インパクト",
    style: {
      fontSize: 56,
      bold: true,
      color: "#FF3B30",
      alignment: "center",
      outline: { color: "#FFFFFF", width: 3 },
      shadow: { color: "rgba(0,0,0,0.8)", offsetX: 4, offsetY: 4, blur: 8 },
      animationIn: { type: "scale-up", duration: 0.3 },
    },
  },
  {
    id: "neon",
    label: "ネオン",
    style: {
      fontSize: 36,
      bold: true,
      color: "#00FF88",
      alignment: "center",
      shadow: { color: "#00FF88", offsetX: 0, offsetY: 0, blur: 16 },
      animationIn: { type: "glitch", duration: 0.6 },
    },
  },
  {
    id: "cinematic",
    label: "シネマ",
    style: {
      fontSize: 32,
      bold: false,
      italic: true,
      color: "#FFFFFF",
      alignment: "center",
      letterSpacing: 4,
      lineHeight: 1.6,
      animationIn: { type: "fade-in", duration: 1.2 },
      animationOut: { type: "fade-out", duration: 1.0 },
    },
  },
];

export interface TextOverlay {
  id: string;
  text: string;
  fontSize: number;
  color: string;
  position: "top" | "center" | "bottom";
  bold: boolean;
  italic: boolean;
  // Free positioning (percentage-based, 0-100)
  x: number;
  y: number;
  rotation: number;
  /** Start time on timeline (seconds). Defaults to 0 */
  startTime: number;
  /** End time on timeline (seconds). Defaults to video duration */
  endTime: number;
  /** Font family identifier */
  fontFamily?: string;
  /** Text alignment */
  alignment?: TextAlignment;
  /** Letter spacing in pixels */
  letterSpacing?: number;
  /** Line height multiplier (1.0 = normal) */
  lineHeight?: number;
  /** Outline/stroke effect */
  outline?: TextOutline;
  /** Drop shadow effect */
  shadow?: TextShadow;
  /** Background highlight */
  background?: TextBackground;
  /** Entrance animation */
  animationIn?: TextAnimation;
  /** Exit animation */
  animationOut?: TextAnimation;
  /** Timed caption: shown only within [startTime, endTime) in the preview */
  isCaption?: boolean;
  /** Non-caption text also shown only within [startTime, endTime) in the preview (export always honours the window). */
  timed?: boolean;
  /** Karaoke-style active word highlight (preview only; not part of the RenderPlan wire format). */
  wordHighlight?: WordHighlightStyle;
}

export interface FrameSlot {
  id: string;
  videoUri: string;
  thumbnailUri: string | null;
  duration: number;
}

export type FrameLayout = "single" | "split-h" | "split-v" | "grid-4" | "pip";

export interface VideoFilter {
  id: string;
  name: string;
  intensity: number;
  /** Optional baked 33³ u8rgb Base64 LUT so imported .cube filters stay self-contained. */
  customLutData?: string;
}

// ---- Video Effects ----

export type VideoEffectType =
  | "blur"
  | "vhs"
  | "glitch"
  | "zoom-pulse"
  | "shake"
  | "light-leak"
  | "vignette"
  | "grain"
  | "rgb-split"
  | "neon-glow";

export interface VideoEffect {
  type: VideoEffectType;
  /** Intensity 0-100 */
  intensity: number;
}

export const VIDEO_EFFECT_PRESETS: { type: VideoEffectType; label: string; icon: string; description: string }[] = [
  { type: "blur", label: "ブラー", icon: "aqi.medium", description: "ぼかし効果" },
  { type: "vhs", label: "VHS", icon: "tv", description: "レトロなVHS風ノイズ" },
  { type: "glitch", label: "グリッチ", icon: "waveform.path.ecg", description: "デジタル映像乱れ" },
  { type: "zoom-pulse", label: "ズームパルス", icon: "plus.magnifyingglass", description: "拍動するズーム効果" },
  { type: "shake", label: "シェイク", icon: "iphone.gen3.radiowaves.left.and.right", description: "画面揺れ" },
  { type: "light-leak", label: "ライトリーク", icon: "sun.max", description: "光漏れ効果" },
  { type: "vignette", label: "ビネット", icon: "circle.dashed", description: "周辺減光" },
  { type: "grain", label: "グレイン", icon: "circle.grid.3x3", description: "フィルム粒子" },
  { type: "rgb-split", label: "RGB分離", icon: "paintpalette", description: "色ずれ効果" },
  { type: "neon-glow", label: "ネオングロー", icon: "lightbulb", description: "ネオン発光" },
];

// ---- Color Adjustments ----

export type ColorAdjustmentKey =
  | "brightness"
  | "contrast"
  | "saturation"
  | "exposure"
  | "temperature"
  | "highlights"
  | "shadows"
  | "sharpness"
  | "fade"
  | "vignetteAmount";

export interface ColorAdjustments {
  brightness: number;    // -100 to 100, default 0
  contrast: number;      // -100 to 100, default 0
  saturation: number;    // -100 to 100, default 0
  exposure: number;      // -100 to 100, default 0
  temperature: number;   // -100 to 100, default 0 (cold to warm)
  highlights: number;    // -100 to 100, default 0
  shadows: number;       // -100 to 100, default 0
  sharpness: number;     // 0 to 100, default 0
  fade: number;          // 0 to 100, default 0
  vignetteAmount: number; // 0 to 100, default 0
  /** Selective HSL colour grading for 8 hue bands. */
  hsl?: HslAdjustments;
  /** 3-way colour wheels for shadows / midtones / highlights. */
  colorWheels?: ColorWheelAdjustments;
  /** RGB master and per-channel tone curves. */
  toneCurves?: ToneCurveAdjustments;
}

export const DEFAULT_COLOR_ADJUSTMENTS: ColorAdjustments = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  exposure: 0,
  temperature: 0,
  highlights: 0,
  shadows: 0,
  sharpness: 0,
  fade: 0,
  vignetteAmount: 0,
};

export const COLOR_ADJUSTMENT_LABELS: Record<ColorAdjustmentKey, { label: string; icon: string; min: number; max: number }> = {
  brightness: { label: "明るさ", icon: "sun.max", min: -100, max: 100 },
  contrast: { label: "コントラスト", icon: "circle.lefthalf.filled", min: -100, max: 100 },
  saturation: { label: "彩度", icon: "drop.fill", min: -100, max: 100 },
  exposure: { label: "露出", icon: "camera.aperture", min: -100, max: 100 },
  temperature: { label: "色温度", icon: "thermometer.medium", min: -100, max: 100 },
  highlights: { label: "ハイライト", icon: "sun.min", min: -100, max: 100 },
  shadows: { label: "シャドウ", icon: "moon", min: -100, max: 100 },
  sharpness: { label: "シャープネス", icon: "diamond", min: 0, max: 100 },
  fade: { label: "フェード", icon: "square.stack", min: 0, max: 100 },
  vignetteAmount: { label: "ビネット", icon: "circle.dashed", min: 0, max: 100 },
};

export interface BGMTrack {
  id: string;
  title: string;
  category: string;
  uri: string;
  duration: number;
  volume: number;
}

// ---- Blend Modes ----

export type BlendMode =
  | "normal"
  | "multiply"
  | "screen"
  | "overlay"
  | "darken"
  | "lighten"
  | "color-dodge"
  | "color-burn"
  | "hard-light"
  | "soft-light"
  | "difference"
  | "exclusion";

export const BLEND_MODE_LABELS: { mode: BlendMode; label: string }[] = [
  { mode: "normal", label: "通常" },
  { mode: "multiply", label: "乗算" },
  { mode: "screen", label: "スクリーン" },
  { mode: "overlay", label: "オーバーレイ" },
  { mode: "darken", label: "比較（暗）" },
  { mode: "lighten", label: "比較（明）" },
  { mode: "color-dodge", label: "覆い焼き" },
  { mode: "color-burn", label: "焼き込み" },
  { mode: "hard-light", label: "ハードライト" },
  { mode: "soft-light", label: "ソフトライト" },
  { mode: "difference", label: "差の絶対値" },
  { mode: "exclusion", label: "除外" },
];

// ---- Sticker/Overlay ----

export interface StickerOverlay {
  id: string;
  emoji: string;
  x: number;
  y: number;
  scale: number;
  rotation: number;
  startTime: number;
  endTime: number;
}

// ---- Beat Marker & Timeline Marker ----

export interface BeatMarker {
  /** Time position in seconds */
  time: number;
}

export interface TimelineMarker {
  id: string;
  /** Time position in seconds */
  time: number;
  /** Color for the marker */
  color: string;
  /** Label/memo text */
  label: string;
}

export const MARKER_COLORS = ["#FF3B30", "#FF9500", "#FFD60A", "#34C759", "#007AFF", "#AF52DE", "#FF2D55", "#FFFFFF"];

// ---- Audio Mixer ----

export interface AudioMixerTrackState {
  trackId: string;
  volume: number;
  pan: number; // -1 (left) to 1 (right)
  isMuted: boolean;
  isSolo: boolean;
  /** Auto-ducking: reduce volume when speech is detected */
  autoDuck: boolean;
  autoDuckAmount: number; // 0-100, how much to reduce
}

// ---- Mask ----

export type MaskShape = "rectangle" | "ellipse" | "custom";

export interface MaskKeyframe {
  id: string;
  /** Seconds from the clip start on the timeline. */
  time: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  easing: "linear" | "ease-in" | "ease-out" | "ease-in-out";
}

export interface ClipMask {
  points?: { x: number; y: number }[];
  rotation?: number;
  keyframes?: MaskKeyframe[];
  id: string;
  shape: MaskShape;
  /** Invert the mask (effect outside instead of inside) */
  inverted: boolean;
  /** Feather/blur amount for mask edge (0-50) */
  feather: number;
  /** Rectangle/ellipse bounds as percentages (0-100) */
  x: number;
  y: number;
  width: number;
  height: number;
}

// ---- Loudness Normalization ----

export type LoudnessTarget = "broadcast" | "streaming" | "podcast" | "custom";

export interface LoudnessSettings {
  target: LoudnessTarget;
  /** Target LUFS value */
  targetLUFS: number;
  /** True peak limit in dBTP */
  truePeakLimit: number;
}

export const LOUDNESS_PRESETS: { target: LoudnessTarget; label: string; lufs: number; truePeak: number }[] = [
  { target: "broadcast", label: "放送基準 (-24 LUFS)", lufs: -24, truePeak: -2 },
  { target: "streaming", label: "配信向け (-14 LUFS)", lufs: -14, truePeak: -1 },
  { target: "podcast", label: "ポッドキャスト (-16 LUFS)", lufs: -16, truePeak: -1.5 },
  { target: "custom", label: "カスタム", lufs: -14, truePeak: -1 },
];

// ---- Transition types ----

export type TransitionType =
  | "none"
  | "fade"
  | "dissolve"
  | "slide-left"
  | "slide-right"
  | "slide-up"
  | "slide-down"
  | "zoom-in"
  | "zoom-out"
  | "wipe-left"
  | "wipe-right"
  | "wipe-up"
  | "wipe-down"
  | "blur"
  | "flash"
  | "rotate"
  | "glitch";

export interface ClipTransition {
  type: TransitionType;
  /** Duration of the transition in seconds (0.1 – 2.0) */
  duration: number;
}

export const TRANSITION_PRESETS: { type: TransitionType; label: string; icon: string }[] = [
  { type: "none", label: "なし", icon: "xmark" },
  { type: "fade", label: "フェード", icon: "circle.lefthalf.filled" },
  { type: "dissolve", label: "ディゾルブ", icon: "sparkles" },
  { type: "slide-left", label: "スライド左", icon: "arrow.left.square" },
  { type: "slide-right", label: "スライド右", icon: "arrow.right.square" },
  { type: "slide-up", label: "スライド上", icon: "arrow.up.square" },
  { type: "slide-down", label: "スライド下", icon: "arrow.down.square" },
  { type: "zoom-in", label: "ズームイン", icon: "plus.magnifyingglass" },
  { type: "zoom-out", label: "ズームアウト", icon: "minus.magnifyingglass" },
  { type: "wipe-left", label: "ワイプ左", icon: "rectangle.lefthalf.inset.filled.arrow.left" },
  { type: "wipe-right", label: "ワイプ右", icon: "rectangle.righthalf.inset.filled.arrow.right" },
  { type: "wipe-up", label: "ワイプ上", icon: "rectangle.tophalf.inset.filled" },
  { type: "wipe-down", label: "ワイプ下", icon: "rectangle.bottomhalf.inset.filled" },
  { type: "blur", label: "ブラー", icon: "aqi.medium" },
  { type: "flash", label: "フラッシュ", icon: "bolt.fill" },
  { type: "rotate", label: "回転", icon: "arrow.triangle.2.circlepath" },
  { type: "glitch", label: "グリッチ", icon: "waveform.path.ecg" },
];

// ---- Keyframe types ----

export { KEYFRAME_PROPERTY_LABELS, interpolateKeyframes } from "./keyframes";
export type { Keyframe, KeyframeGroup, KeyframeProperty } from "./keyframes";

// ---- Speed curve types ----

export interface SpeedCurvePoint {
  /** Normalized position in clip (0-1) */
  position: number;
  /** Speed multiplier at this point */
  speed: number;
}

export interface SpeedCurve {
  /** Name of the curve preset or "custom" */
  name: string;
  /** Control points defining the speed over time */
  points: SpeedCurvePoint[];
}

export const SPEED_CURVE_PRESETS: { name: string; label: string; points: SpeedCurvePoint[] }[] = [
  {
    name: "constant",
    label: "一定",
    points: [
      { position: 0, speed: 1 },
      { position: 1, speed: 1 },
    ],
  },
  {
    name: "montage",
    label: "モンタージュ",
    points: [
      { position: 0, speed: 0.5 },
      { position: 0.2, speed: 2.0 },
      { position: 0.4, speed: 0.5 },
      { position: 0.6, speed: 2.0 },
      { position: 0.8, speed: 0.5 },
      { position: 1, speed: 1.0 },
    ],
  },
  {
    name: "hero",
    label: "ヒーロー",
    points: [
      { position: 0, speed: 1.0 },
      { position: 0.3, speed: 0.2 },
      { position: 0.5, speed: 0.2 },
      { position: 0.7, speed: 3.0 },
      { position: 1, speed: 1.0 },
    ],
  },
  {
    name: "bullet-time",
    label: "バレットタイム",
    points: [
      { position: 0, speed: 1.0 },
      { position: 0.2, speed: 1.0 },
      { position: 0.3, speed: 0.1 },
      { position: 0.7, speed: 0.1 },
      { position: 0.8, speed: 1.0 },
      { position: 1, speed: 1.0 },
    ],
  },
  {
    name: "jump-cut",
    label: "ジャンプカット",
    points: [
      { position: 0, speed: 1.0 },
      { position: 0.24, speed: 1.0 },
      { position: 0.25, speed: 4.0 },
      { position: 0.49, speed: 4.0 },
      { position: 0.5, speed: 1.0 },
      { position: 0.74, speed: 1.0 },
      { position: 0.75, speed: 4.0 },
      { position: 1, speed: 4.0 },
    ],
  },
  {
    name: "ease-in",
    label: "イーズイン",
    points: [
      { position: 0, speed: 0.3 },
      { position: 0.5, speed: 0.8 },
      { position: 1, speed: 2.0 },
    ],
  },
  {
    name: "ease-out",
    label: "イーズアウト",
    points: [
      { position: 0, speed: 2.0 },
      { position: 0.5, speed: 0.8 },
      { position: 1, speed: 0.3 },
    ],
  },
  {
    name: "ramp-up",
    label: "加速",
    points: [
      { position: 0, speed: 0.5 },
      { position: 1, speed: 3.0 },
    ],
  },
  {
    name: "ramp-down",
    label: "減速",
    points: [
      { position: 0, speed: 3.0 },
      { position: 1, speed: 0.5 },
    ],
  },
];

/**
 * Get the speed at a given normalized position (0-1) in a speed curve.
 * Linearly interpolates between control points.
 */
export function getSpeedAtPosition(curve: SpeedCurve, position: number): number {
  const pts = curve.points;
  if (pts.length === 0) return 1;
  if (position <= pts[0].position) return pts[0].speed;
  if (position >= pts[pts.length - 1].position) return pts[pts.length - 1].speed;

  for (let i = 0; i < pts.length - 1; i++) {
    if (position >= pts[i].position && position <= pts[i + 1].position) {
      const t = (position - pts[i].position) / (pts[i + 1].position - pts[i].position);
      return pts[i].speed + (pts[i + 1].speed - pts[i].speed) * t;
    }
  }
  return 1;
}

// ---- Multi-track types ----

export type TrackType = "video" | "audio" | "bgm";

export interface CompoundClipData {
  /** Display label, up to 80 code points. */
  label: string;
  /** Leaf clips in compound-local time. */
  clips: TimelineClip[];
}

export type BlurMode = "gaussian" | "mosaic";
export type BlurTarget = "clip" | "mask";
export interface ClipBlur { mode: BlurMode; intensity: number; target: BlurTarget }

export interface TimelineClip {
  labelColor?: string;
  note?: string;
  /** Omitted when enabled. */
  isDisabled?: boolean;
  id: string;
  /** Source URI (video file or audio file) */
  sourceUri: string;
  /** Display name */
  name: string;
  /** Duration in seconds */
  duration: number;
  /** Trim start within the clip (seconds) */
  trimStart: number;
  /** Trim end within the clip (seconds) */
  trimEnd: number;
  /** Offset on the timeline (seconds from 0) */
  timelineOffset: number;
  /** Playback speed */
  speed: number;
  /** Volume (0-1) */
  volume: number;
  volumeKeyframes?: import("./audio-volume-keyframes").VolumeKeyframe[];
  /** Clip-local audio fades, in seconds. */
  audioFadeIn?: number;
  audioFadeOut?: number;
  audioEq?: AudioEqSettings;
  autoDuck?: boolean;
  autoDuckAmount?: number;
  /** Transition applied at the start of this clip */
  transition?: ClipTransition;
  /** Keyframe animations for this clip */
  keyframes?: Keyframe[];
  /** Speed curve for variable speed playback */
  speedCurve?: SpeedCurve;
  /** Speed over normalized source progress within the current trim. */
  speedRamp?: SpeedRamp;
  /** Reverse playback */
  isReversed?: boolean;
  /** Freeze frame at this time (seconds from clip start, undefined = no freeze) */
  freezeFrameAt?: number;
  /** Chroma key settings */
  chromaKey?: ChromaKeySettings;
  /** Blend mode for overlay compositing */
  blendMode?: BlendMode;
  /** Stabilization enabled */
  isStabilized?: boolean;
  /** Horizontal flip */
  isFlippedH?: boolean;
  /** Vertical flip */
  isFlippedV?: boolean;
  /** Crop rectangle (percentage 0-100) */
  crop?: { top: number; right: number; bottom: number; left: number };
  /** Masks applied to this clip */
  masks?: ClipMask[];
  blur?: ClipBlur;
  compound?: CompoundClipData;
}

export interface TimelineTrack {
  id: string;
  type: TrackType;
  label: string;
  /** Clips on this track */
  clips: TimelineClip[];
  /** Is the track muted? (audio/bgm tracks only) */
  isMuted: boolean;
  /** Is the track in solo mode? */
  isSolo: boolean;
  /** Track volume (0-1) */
  volume: number;
  /** Stereo balance, omitted at center. */
  pan?: number;
  /** Track color for UI */
  color: string;
  /** Protect clip edits. Omitted when unlocked. */
  isLocked?: boolean;
  /** Is the video track hidden? (video tracks only) */
  isHidden?: boolean;
}

export interface AdjustmentLayer {
  id: string;
  label: string;
  /** Inclusive timeline time in seconds. */
  startTime: number;
  /** Exclusive timeline time in seconds. */
  endTime: number;
  isVisible: boolean;
  /** null leaves the filter from the layers below intact. */
  filter: VideoFilter | null;
  colorAdjustments: ColorAdjustments;
}

export interface TimelineWorkArea {
  inPoint: number;
  outPoint: number;
  loop?: boolean;
}

export interface VideoProject {
  workArea?: TimelineWorkArea;
  id: string;
  title: string;
  videoUri: string;
  thumbnailUri: string | null;
  duration: number;
  createdAt: string;
  updatedAt: string;
  trimStart: number;
  trimEnd: number;
  filter: VideoFilter | null;
  textOverlay: TextOverlay | null;
  textOverlays: TextOverlay[];
  bgmTrack: BGMTrack | null;
  speed: number;
  frameLayout: FrameLayout;
  frameSlots: FrameSlot[];
  /** Multi-track timeline */
  tracks: TimelineTrack[];
  /** Aspect ratio (e.g. "16:9", "9:16") */
  aspectRatio?: string;
  /** Video effects applied to the project */
  effects?: VideoEffect[];
  /** Color adjustments */
  colorAdjustments?: ColorAdjustments;
  /** Sticker overlays */
  stickers?: StickerOverlay[];
  /** Beat markers for beat-synced editing */
  beatMarkers?: BeatMarker[];
  /** Voice over recordings */
  voiceOvers?: { uri: string; startTime: number; duration: number; volume: number }[];
  /** Timeline markers with memos */
  markers?: TimelineMarker[];
  /** Loudness normalization settings */
  loudnessSettings?: LoudnessSettings;
  /** Audio mixer state per track */
  audioMixerState?: AudioMixerTrackState[];
  /** Ordered from the bottom layer to the top. */
  adjustmentLayers?: AdjustmentLayer[];
}

const MAX_HISTORY = 50;

interface EditorState {
  projects: VideoProject[];
  currentProject: VideoProject | null;
  isLoading: boolean;
  activePanel: "none" | "trim" | "filter" | "text" | "music" | "speed" | "template";
  /** Undo stack – past snapshots of currentProject */
  past: VideoProject[];
  /** Redo stack – future snapshots of currentProject */
  future: VideoProject[];
  /** Incremented by UNDO/REDO so views holding local mirrors re-derive them from currentProject. */
  historyRevision: number;
  /** Open token: incremented by every SET_CURRENT_PROJECT (even of the same project) so views re-derive local state and opening is never mistaken for an edit. */
  openRevision: number;
  /** Incremented whenever `projects` is mutated locally (anything but SET_PROJECTS). */
  projectsRevision: number;
  /** `at` of the last SYNC that changed the project; null after any other history action. */
  lastSyncAt: number | null;
}

type EditorAction =
  /** `basedOn`: projectsRevision when the load producing `payload` started. */
  | { type: "SET_PROJECTS"; payload: VideoProject[]; basedOn?: number }
  | { type: "SET_CURRENT_PROJECT"; payload: VideoProject | null }
  | { type: "UPDATE_CURRENT_PROJECT"; payload: Partial<VideoProject> }
  /** `at`: caller's timestamp (ms) used to coalesce bursts into one undo entry. */
  | { type: "SYNC_CURRENT_PROJECT"; payload: Partial<VideoProject>; at?: number }
  /**
   * Timeline edit applied to the latest `currentProject.tracks` (the single source of truth), so a
   * functional `updater` always sees the result of every earlier action (including UNDO / REDO).
   * `fallbackTracks`: tracks shown for a legacy project whose `tracks` is still undefined.
   * `at`: same burst coalescing as SYNC_CURRENT_PROJECT; omit for a discrete undo entry.
   */
  | { type: "UPDATE_TRACKS"; updater: TimelineTrack[] | ((prev: TimelineTrack[]) => TimelineTrack[]); fallbackTracks?: TimelineTrack[]; at?: number }
  | { type: "ADD_PROJECT"; payload: VideoProject }
  | { type: "DELETE_PROJECT"; payload: string }
  | { type: "SET_LOADING"; payload: boolean }
  | { type: "SET_ACTIVE_PANEL"; payload: EditorState["activePanel"] }
  | { type: "UNDO" }
  | { type: "REDO" };

const initialState: EditorState = {
  projects: [],
  currentProject: null,
  isLoading: false,
  activePanel: "none",
  past: [],
  future: [],
  historyRevision: 0,
  projectsRevision: 0,
  lastSyncAt: null,
  openRevision: 0,
};

// undefined / null / [] are the same "empty" value for change detection.
const norm = (v: unknown) => (v == null || (Array.isArray(v) && v.length === 0) ? "" : JSON.stringify(v));

export const SYNC_COALESCE_MS = 1000;

/** speed / trim of the first clip of the first video track (the clip the panels edit). */
export function legacyFromTracks(tracks: TimelineTrack[]): Partial<Pick<VideoProject, "speed" | "trimStart" | "trimEnd">> {
  if (!Array.isArray(tracks)) return {};
  const video = tracks.find((t) => t?.type === "video");
  const clip = Array.isArray(video?.clips) ? video.clips[0] : undefined;
  if (!clip) return {};
  // Non-finite values never reach the legacy fields (JSON would turn them into null).
  const out: Partial<Pick<VideoProject, "speed" | "trimStart" | "trimEnd">> = {};
  if (Number.isFinite(clip.speed)) out.speed = clip.speed;
  if (Number.isFinite(clip.trimStart)) out.trimStart = clip.trimStart;
  if (Number.isFinite(clip.trimEnd)) out.trimEnd = clip.trimEnd;
  return out;
}

const CLIP_TIMING_DEFAULTS = { speed: 1, trimStart: 0, trimEnd: 0, duration: 0, timelineOffset: 0, volume: 1 } as const;
const CLIP_TIMING_KEYS = Object.keys(CLIP_TIMING_DEFAULTS) as (keyof typeof CLIP_TIMING_DEFAULTS)[];

/**
 * Replace non-finite clip timing fields (undefined / null / NaN / ±Infinity / non-numbers) with the same
 * clip's previous finite value (matched by track id + clip id), else a safe default. A key absent from
 * both the previous and the next clip is left as stored. Non-object tracks are dropped, and a non-array
 * `clips` falls back to the previous track's clips (else []). Returns `next` itself when clean.
 */
export function sanitizeClipTiming(next: TimelineTrack[], prev: TimelineTrack[]): TimelineTrack[] {
  let changed = false;
  const tracks = next.filter((t) => typeof t === "object" && t !== null && !Array.isArray(t));
  if (tracks.length !== next.length) changed = true;
  const out = tracks.map((track) => {
    const prevTrack = prev.find((t) => t?.id === track.id);
    const prevClips = Array.isArray(prevTrack?.clips) ? prevTrack.clips : [];
    let trackChanged = !Array.isArray(track.clips);
    const clips = (Array.isArray(track.clips) ? track.clips : prevClips).map((clip) => {
      if (!clip) return clip;
      let fixed: TimelineClip | null = null;
      for (const key of CLIP_TIMING_KEYS) {
        if (Number.isFinite(clip[key])) continue;
        const prevClip = prevClips.find((c) => c?.id === clip.id);
        if (prevClip && !(key in clip) && !(key in prevClip)) continue;
        const old = prevClip?.[key];
        fixed ??= { ...clip };
        fixed[key] = typeof old === "number" && Number.isFinite(old) ? old : CLIP_TIMING_DEFAULTS[key];
      }
      if (!fixed) return clip;
      trackChanged = true;
      return fixed;
    });
    if (!trackChanged) return track;
    changed = true;
    return { ...track, clips };
  });
  return changed ? out : next;
}

const LEGACY_TIMING_KEYS = ["speed", "trimStart", "trimEnd"] as const;

/**
 * The UPDATE_TRACKS timing guard for partial-project payloads. A non-array `tracks` is dropped.
 * When `tracks` is given, the legacy fields derived from it win over conflicting explicit values.
 * The result also carries the derived legacy fields the payload omits.
 */
function sanitizeProjectPayload(current: VideoProject, payload: Partial<VideoProject>) {
  const explicit = { ...payload };
  if ("tracks" in explicit && !Array.isArray(explicit.tracks)) delete explicit.tracks;
  const tracks = Array.isArray(explicit.tracks)
    ? sanitizeClipTiming(explicit.tracks, Array.isArray(current.tracks) ? current.tracks : [])
    : null;
  if (tracks) explicit.tracks = tracks;
  const derived = tracks ? legacyFromTracks(tracks) : {};
  for (const key of LEGACY_TIMING_KEYS) {
    const v = explicit[key];
    if (v === undefined) delete explicit[key];
    else if (derived[key] !== undefined) explicit[key] = derived[key];
    else if (!Number.isFinite(v)) {
      const old = current[key];
      explicit[key] = Number.isFinite(old) ? old : CLIP_TIMING_DEFAULTS[key];
    }
  }
  return { ...explicit, ...derived };
}

/** History entry for a changing live commit; bursts within SYNC_COALESCE_MS of the previous one share an entry. */
function commitLive(state: EditorState, current: VideoProject, updates: Partial<VideoProject>, at: number | null): EditorState {
  const updated = { ...current, ...updates, updatedAt: new Date().toISOString() };
  // Only a forward step shorter than the window coalesces (a clock rollback starts a new entry).
  const delta = at !== null && state.lastSyncAt != null ? at - state.lastSyncAt : -1;
  const coalesce = delta >= 0 && delta < SYNC_COALESCE_MS;
  return {
    ...state,
    currentProject: updated,
    projects: state.projects.map((p) => (p.id === updated.id ? updated : p)),
    past: coalesce ? state.past : [...state.past, current].slice(-MAX_HISTORY),
    future: [],
    lastSyncAt: at,
  };
}
const HISTORY_ACTIONS = new Set(["SET_CURRENT_PROJECT", "UPDATE_CURRENT_PROJECT", "UNDO", "REDO"]);

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  let next = reduce(state, action);
  if (HISTORY_ACTIONS.has(action.type) && next !== state && next.lastSyncAt != null) next = { ...next, lastSyncAt: null };
  return next.projects !== state.projects && action.type !== "SET_PROJECTS"
    ? { ...next, projectsRevision: (state.projectsRevision ?? 0) + 1 }
    : next;
}

/**
 * Loaded list vs local mutations: if the local list was not mutated since the load started
 * (basedOn matches), the loaded list replaces it. Otherwise local wins: loaded projects are
 * replaced by their local version, projects only present locally (e.g. created meanwhile) are
 * kept at the front, and projects only in the loaded list are added. (Deletions made during the
 * load are already filtered out by projectStore.load.)
 */
export function mergeLoadedProjects(local: VideoProject[], loaded: VideoProject[], stale: boolean): VideoProject[] {
  if (!stale) return loaded;
  const localById = new Map(local.map((p) => [p.id, p]));
  const loadedIds = new Set(loaded.map((p) => p.id));
  return [...local.filter((p) => !loadedIds.has(p.id)), ...loaded.map((p) => localById.get(p.id) ?? p)];
}

function reduce(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case "SET_PROJECTS": {
      const stale = action.basedOn !== undefined && action.basedOn !== (state.projectsRevision ?? 0);
      return { ...state, projects: mergeLoadedProjects(state.projects, action.payload, stale) };
    }
    case "SET_CURRENT_PROJECT":
      return { ...state, currentProject: action.payload, past: [], future: [], openRevision: (state.openRevision ?? 0) + 1 };
    case "UPDATE_CURRENT_PROJECT": {
      if (!state.currentProject) return state;
      const updates = sanitizeProjectPayload(state.currentProject, action.payload);
      const updated = { ...state.currentProject, ...updates, updatedAt: new Date().toISOString() };
      const newPast = [...state.past, state.currentProject].slice(-MAX_HISTORY);
      return {
        ...state,
        currentProject: updated,
        projects: state.projects.map((p) => (p.id === updated.id ? updated : p)),
        past: newPast,
        future: [],
      };
    }
    case "SYNC_CURRENT_PROJECT": {
      // Commit of directly-manipulated editor state, no-op if nothing changed. A real change is a
      // new history entry: the pre-edit snapshot is pushed onto `past` and `future` is cleared.
      // Bursts (e.g. drags) are coalesced: a SYNC with 0 <= at - lastSyncAt < SYNC_COALESCE_MS after
      // the previous changing SYNC, with no other history action in between, pushes no entry.
      if (!state.currentProject) return state;
      const cur = state.currentProject as unknown as Record<string, unknown>;
      const updates = sanitizeProjectPayload(state.currentProject, action.payload);
      // Derived legacy fields count too: a stored speed / trim that disagrees with `tracks` is resynced.
      const changed = Object.entries(updates).some(
        ([k, v]) => v !== cur[k] && norm(v) !== norm(cur[k])
      );
      if (!changed) return state;
      return commitLive(state, state.currentProject, updates, action.at ?? null);
    }
    case "UPDATE_TRACKS": {
      // Same history rules as SYNC_CURRENT_PROJECT; legacy speed / trim follow the edited clip atomically.
      const current = state.currentProject;
      if (!current) return state;
      const prevTracks = current.tracks ? sanitizeCompoundClips(current.tracks) : action.fallbackTracks ?? [];
      const rawTracks = typeof action.updater === "function" ? action.updater(prevTracks) : action.updater;
      if (!Array.isArray(rawTracks)) return state;
      const nextTracks = sanitizeClipTiming(rawTracks, prevTracks);
      if (nextTracks === prevTracks || norm(nextTracks) === norm(prevTracks)) return state;
      if (current.tracks !== undefined && norm(nextTracks) === norm(current.tracks)) return state;
      return commitLive(state, current, { tracks: nextTracks, ...legacyFromTracks(nextTracks) }, action.at ?? null);
    }
    case "ADD_PROJECT":
      return { ...state, projects: [action.payload, ...state.projects] };
    case "DELETE_PROJECT":
      return {
        ...state,
        projects: state.projects.filter((p) => p.id !== action.payload),
        currentProject: state.currentProject?.id === action.payload ? null : state.currentProject,
      };
    case "SET_LOADING":
      return { ...state, isLoading: action.payload };
    case "SET_ACTIVE_PANEL":
      return { ...state, activePanel: action.payload };
    case "UNDO": {
      if (state.past.length === 0 || !state.currentProject) return state;
      const previous = state.past[state.past.length - 1];
      const newPast = state.past.slice(0, -1);
      return {
        ...state,
        currentProject: previous,
        projects: state.projects.map((p) => (p.id === previous.id ? previous : p)),
        past: newPast,
        future: [state.currentProject, ...state.future].slice(0, MAX_HISTORY),
        historyRevision: (state.historyRevision ?? 0) + 1,
      };
    }
    case "REDO": {
      if (state.future.length === 0 || !state.currentProject) return state;
      const next = state.future[0];
      const newFuture = state.future.slice(1);
      return {
        ...state,
        currentProject: next,
        projects: state.projects.map((p) => (p.id === next.id ? next : p)),
        past: [...state.past, state.currentProject].slice(-MAX_HISTORY),
        future: newFuture,
        historyRevision: (state.historyRevision ?? 0) + 1,
      };
    }
    default:
      return state;
  }
}

// Track color palette
const TRACK_COLORS = {
  video: ["#6366F1", "#8B5CF6", "#A78BFA", "#C4B5FD"],
  audio: ["#F59E0B", "#FBBF24", "#FCD34D", "#FDE68A"],
  bgm: ["#10B981", "#34D399", "#6EE7B7", "#A7F3D0"],
};

/** Create a default video track from the main video */
export function createDefaultTracks(videoUri: string, duration: number): TimelineTrack[] {
  return [
    {
      id: `track_v1_${Date.now()}`,
      type: "video",
      label: "ビデオ 1",
      clips: [
        {
          id: `clip_v1_${Date.now()}`,
          sourceUri: videoUri,
          name: "メイン動画",
          duration,
          trimStart: 0,
          trimEnd: duration,
          timelineOffset: 0,
          speed: 1.0,
          volume: 1.0,
        },
      ],
      isMuted: false,
      isSolo: false,
      volume: 1.0,
      color: TRACK_COLORS.video[0],
      isHidden: false,
    },
    {
      id: `track_a1_${Date.now()}`,
      type: "audio",
      label: "音声 1",
      clips: [
        {
          id: `clip_a1_${Date.now()}`,
          sourceUri: videoUri,
          name: "メイン音声",
          duration,
          trimStart: 0,
          trimEnd: duration,
          timelineOffset: 0,
          speed: 1.0,
          volume: 1.0,
        },
      ],
      isMuted: false,
      isSolo: false,
      volume: 1.0,
      color: TRACK_COLORS.audio[0],
    },
  ];
}

/** Get next track color */
export function getNextTrackColor(type: TrackType, existingCount: number): string {
  const palette = TRACK_COLORS[type];
  return palette[existingCount % palette.length];
}

interface EditorContextType {
  state: EditorState;
  dispatch: React.Dispatch<EditorAction>;
  loadProjects: () => Promise<void>;
  /** Insert or update one stored project (serialized with autosave). */
  upsertProject: (project: VideoProject) => Promise<void>;
  /** Delete one stored project; pending/later saves of it are dropped. */
  removeProject: (id: string) => Promise<void>;
  /** Immediately write any pending debounced edit to storage. */
  flushAutosave: () => Promise<void>;
  createProject: (videoUri: string, duration: number, thumbnailUri: string | null, aspectRatio?: string) => VideoProject;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
}

const EditorContext = createContext<EditorContextType | null>(null);


export function EditorProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = useReducer(editorReducer, initialState);

  const projectsRevision = useRef(0);
  projectsRevision.current = state.projectsRevision;

  const loadProjects = useCallback(async () => {
    const basedOn = projectsRevision.current;
    try {
      dispatch({ type: "SET_LOADING", payload: true });
      await projectStore.flush();
      // Read on the write queue; ids deleted (or being deleted) meanwhile are filtered out.
      const projects: VideoProject[] | null = await projectStore.load();
      if (projects) dispatch({ type: "SET_PROJECTS", payload: projects, basedOn });
    } catch (e) {
      console.warn("Failed to load projects:", e);
    } finally {
      dispatch({ type: "SET_LOADING", payload: false });
    }
  }, []);

  const upsertProject = useCallback((project: VideoProject) => projectStore.upsert(project), []);
  const removeProject = useCallback((id: string) => projectStore.remove(id), []);

  const autosaver = projectStore;
  const lastOpenKey = useRef<string | null>(null);

  // Debounced autosave of edits (UPDATE / SYNC / undo / redo). Opening a project (each open,
  // even of the same project again) is not an edit and never writes.
  useEffect(() => {
    const cur = state.currentProject;
    if (!cur) {
      lastOpenKey.current = null;
      return;
    }
    const key = openKey(cur.id, state.openRevision);
    const prevKey = lastOpenKey.current;
    lastOpenKey.current = key;
    if (shouldAutosave(prevKey, key, state.past.length)) autosaver.schedule(cur);
  }, [state.currentProject, state.past.length, state.openRevision, autosaver]);

  // Flush on provider unmount (editor.tsx also flushes on leave / background).
  useEffect(() => () => { void autosaver.flush(); }, [autosaver]);

  const flushAutosave = autosaver.flush;

  const undo = useCallback(() => dispatch({ type: "UNDO" }), []);
  const redo = useCallback(() => dispatch({ type: "REDO" }), []);
  const canUndo = state.past.length > 0;
  const canRedo = state.future.length > 0;

  const createProject = useCallback(
    (videoUri: string, duration: number, thumbnailUri: string | null, aspectRatio?: string): VideoProject => {
      const now = new Date().toISOString();
      const project: VideoProject = {
        id: newProjectId(),
        title: `プロジェクト ${state.projects.length + 1}`,
        videoUri,
        thumbnailUri,
        duration,
        createdAt: now,
        updatedAt: now,
        trimStart: 0,
        trimEnd: duration,
        filter: null,
        textOverlay: null,
        textOverlays: [],
        bgmTrack: null,
        speed: 1.0,
        frameLayout: "single",
        frameSlots: [],
        tracks: createDefaultTracks(videoUri, duration),
        aspectRatio: aspectRatio ?? "16:9",
      };
      dispatch({ type: "ADD_PROJECT", payload: project });
      dispatch({ type: "SET_CURRENT_PROJECT", payload: project });
      return project;
    },
    [state.projects.length]
  );

  return (
    <EditorContext.Provider value={{ state, dispatch, loadProjects, upsertProject, removeProject, flushAutosave, createProject, undo, redo, canUndo, canRedo }}>
      {children}
    </EditorContext.Provider>
  );
}

export function useEditor() {
  const ctx = useContext(EditorContext);
  if (!ctx) throw new Error("useEditor must be used within EditorProvider");
  return ctx;
}
