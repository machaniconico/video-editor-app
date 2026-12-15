/**
 * Pure-TypeScript SNS one-tap style template engine.
 *
 * Bundles existing editor capabilities (aspect ratio, preset look + color adjustments,
 * loudness target, clip transitions, caption style + entrance animation + karaoke word
 * highlight, and an optional intro title card) into curated Japanese creator templates.
 *
 * Everything here is pure: applying a template never mutates the project or template and
 * returns a `Partial<VideoProject>` ready for a single `updateProject(...)` undo step.
 */
import {
  DEFAULT_COLOR_ADJUSTMENTS,
  LOUDNESS_PRESETS,
  type ColorAdjustments,
  type LoudnessTarget,
  type TextAnimation,
  type TextOverlay,
  type TimelineClip,
  type TimelineTrack,
  type TransitionType,
  type VideoFilter,
  type VideoProject,
} from "./editor-context";
import {
  CAPTION_STYLE_PRESETS,
  isCaptionOverlay,
  type CaptionStylePresetId,
} from "./auto-captions";
import { TRANSITION_MIN_SEC } from "./render-plan/transition";
import { CAPTION_ENTRANCE_PRESETS, type WordHighlightStyle } from "./text-animation";
import { clipEndTime, computeTimelineDuration, sanitizeClipTiming } from "./timeline-seek";

export type SnsTemplateCategory = "shorts" | "vlog" | "youtube" | "promo";

export type AspectRatio = "9:16" | "16:9" | "1:1" | "4:5";

export interface SnsStyleTemplate {
  /** Unique kebab-case template ID. */
  id: string;
  /** Crisp Japanese display name. */
  name: string;
  category: SnsTemplateCategory;
  /** e.g. "ショート", "Vlog", "YouTube", "商品紹介". */
  categoryLabel: string;
  /** One short Japanese line describing look + captions + ratio. */
  summary: string;
  /** Hex swatch for the UI card. */
  accentColor: string;
  aspectRatio: AspectRatio;
  /** Built-in `presetLooks` ID with intensity 0..100, or null for original. */
  filter: VideoFilter | null;
  colorAdjustments: Partial<ColorAdjustments>;
  loudnessTarget: LoudnessTarget;
  /** Applied between adjacent clips on the primary video track. */
  transition?: { type: TransitionType; duration: number };
  captionStyle: {
    presetId: CaptionStylePresetId;
    entranceId: string;
    wordHighlight?: WordHighlightStyle;
  };
  /** Optional intro title added only when the user enables `includeTitleCard`. */
  titleCard?: {
    text: string;
    durationSec: number;
    y: number;
    fontSize: number;
    color: string;
    bold: boolean;
    animationIn?: TextAnimation;
  };
}

export interface ApplySnsTemplateOptions {
  /** Default `true`. */
  applyAspectRatio?: boolean;
  /** Default `true`. */
  applyLook?: boolean;
  /** Default `true`. */
  applyLoudness?: boolean;
  /** Default `true`. */
  applyCaptions?: boolean;
  /** Default `true`. */
  applyTransitions?: boolean;
  /**
   * Default `false`. When `true`, appends a non-destructive intro title overlay clamped
   * to `project.duration` without deleting existing overlays (none without a positive duration).
   */
  includeTitleCard?: boolean;
}

const TITLE_CARD_FADE_OUT_SEC = 0.3;

export const SNS_STYLE_TEMPLATES: readonly SnsStyleTemplate[] = [
  {
    id: "tiktok-karaoke",
    name: "TikTok カラオケ",
    category: "shorts",
    categoryLabel: "ショート",
    summary: "9:16・鮮やか暖色ルックとポップ字幕＋カラオケ強調で魅せる縦型ショート定番。",
    accentColor: "#FF3B5C",
    aspectRatio: "9:16",
    filter: { id: "warm", name: "ウォーム", intensity: 60 },
    colorAdjustments: {
      brightness: 4,
      contrast: 8,
      saturation: 18,
      temperature: 10,
      sharpness: 10,
    },
    loudnessTarget: "streaming",
    transition: { type: "slide-left", duration: 0.2 },
    captionStyle: {
      presetId: "neon-pop",
      entranceId: "pop",
      wordHighlight: {
        enabled: true,
        activeColor: "#FFE600",
        activeBackgroundColor: "#111111",
      },
    },
    titleCard: {
      text: "今日のシェア",
      durationSec: 2.5,
      y: 18,
      fontSize: 44,
      color: "#FFFFFF",
      bold: true,
      animationIn: { type: "scale-up", duration: 0.4 },
    },
  },
  {
    id: "cinematic-vlog",
    name: "シネマティック Vlog",
    category: "vlog",
    categoryLabel: "Vlog",
    summary: "16:9・フィルム調の落ち着いた色味と黒帯字幕で魅せるシネマティックVlog。",
    accentColor: "#C9A66B",
    aspectRatio: "16:9",
    filter: { id: "dramatic", name: "ドラマ", intensity: 45 },
    colorAdjustments: {
      contrast: 10,
      fade: 18,
      highlights: -8,
      shadows: 6,
      temperature: -4,
      vignetteAmount: 20,
      sharpness: 5,
    },
    loudnessTarget: "streaming",
    transition: { type: "fade", duration: 0.6 },
    captionStyle: {
      presetId: "cinema-box",
      entranceId: "fade",
    },
    titleCard: {
      text: "MY VLOG",
      durationSec: 3,
      y: 20,
      fontSize: 40,
      color: "#F5F1E8",
      bold: true,
      animationIn: { type: "fade-in", duration: 0.8 },
    },
  },
  {
    id: "youtube-explainer",
    name: "YouTube テロップ解説",
    category: "youtube",
    categoryLabel: "YouTube",
    summary: "16:9・クリアな発色と読みやすい白縁字幕で伝える解説動画向けテンプレート。",
    accentColor: "#FF3D3D",
    aspectRatio: "16:9",
    filter: { id: "vivid", name: "ビビッド", intensity: 30 },
    colorAdjustments: {
      brightness: 3,
      contrast: 8,
      saturation: 6,
      highlights: 4,
      sharpness: 20,
    },
    loudnessTarget: "podcast",
    transition: { type: "fade", duration: 0.3 },
    captionStyle: {
      presetId: "classic-outline",
      entranceId: "fade",
    },
    titleCard: {
      text: "ポイント解説",
      durationSec: 2.5,
      y: 12,
      fontSize: 42,
      color: "#FFFFFF",
      bold: true,
      animationIn: { type: "slide-up", duration: 0.35 },
    },
  },
  {
    id: "product-short",
    name: "ショート商品紹介",
    category: "promo",
    categoryLabel: "商品紹介",
    summary: "9:16・明るく鮮やかなルックとネオン字幕で商品の魅力を一瞬で伝えるショート。",
    accentColor: "#00C2FF",
    aspectRatio: "9:16",
    filter: { id: "vivid", name: "ビビッド", intensity: 75 },
    colorAdjustments: {
      brightness: 10,
      contrast: 12,
      saturation: 18,
      highlights: 5,
      sharpness: 15,
    },
    loudnessTarget: "streaming",
    transition: { type: "zoom-in", duration: 0.25 },
    captionStyle: {
      presetId: "neon-pop",
      entranceId: "pop",
      wordHighlight: {
        enabled: true,
        activeColor: "#38BDF8",
        activeBackgroundColor: "#111111",
      },
    },
    titleCard: {
      text: "新商品チェック",
      durationSec: 2,
      y: 16,
      fontSize: 44,
      color: "#FFFFFF",
      bold: true,
      animationIn: { type: "bounce", duration: 0.5 },
    },
  },
  {
    id: "reels-minimal",
    name: "Reels ミニマル美学",
    category: "shorts",
    categoryLabel: "ショート",
    summary: "4:5・やわらかな暖色ヴィンテージ調と上品なフェード字幕のミニマルテンプレート。",
    accentColor: "#D8C3A5",
    aspectRatio: "4:5",
    filter: { id: "sepia", name: "セピア", intensity: 25 },
    colorAdjustments: {
      brightness: 5,
      contrast: -5,
      saturation: -8,
      fade: 25,
      temperature: 8,
      shadows: 10,
      vignetteAmount: 10,
    },
    loudnessTarget: "streaming",
    transition: { type: "fade", duration: 0.4 },
    captionStyle: {
      presetId: "classic-outline",
      entranceId: "fade",
    },
    titleCard: {
      text: "日常のひとコマ",
      durationSec: 2.5,
      y: 20,
      fontSize: 32,
      color: "#FFFFFF",
      bold: false,
      animationIn: { type: "fade-in", duration: 0.8 },
    },
  },
  {
    id: "square-sns-ad",
    name: "SNS スクエア告知",
    category: "promo",
    categoryLabel: "商品紹介",
    summary: "1:1・インパクトのあるドラマ調ルックと黄色強調字幕で告知を目立たせる正方形。",
    accentColor: "#FFD60A",
    aspectRatio: "1:1",
    filter: { id: "dramatic", name: "ドラマ", intensity: 55 },
    colorAdjustments: {
      brightness: -2,
      contrast: 18,
      saturation: 15,
      vignetteAmount: 25,
      sharpness: 15,
    },
    loudnessTarget: "streaming",
    transition: { type: "zoom-out", duration: 0.3 },
    captionStyle: {
      presetId: "highlight-yellow",
      entranceId: "slide",
      wordHighlight: {
        enabled: true,
        activeColor: "#FFE600",
        activeBackgroundColor: "#111111",
      },
    },
    titleCard: {
      text: "NEW ARRIVAL",
      durationSec: 2.5,
      y: 18,
      fontSize: 40,
      color: "#FFE600",
      bold: true,
      animationIn: { type: "scale-up", duration: 0.3 },
    },
  },
];

function styledCaptionOverlay(overlay: TextOverlay, template: SnsStyleTemplate): TextOverlay {
  const preset =
    CAPTION_STYLE_PRESETS.find(({ id }) => id === template.captionStyle.presetId) ??
    CAPTION_STYLE_PRESETS[0];
  const entrance = CAPTION_ENTRANCE_PRESETS.find(
    ({ id }) => id === template.captionStyle.entranceId,
  );
  const next: TextOverlay = { ...overlay };
  delete next.outline;
  delete next.background;
  delete next.animationIn;
  delete next.wordHighlight;
  next.color = preset.color;
  next.fontSize = preset.fontSize;
  next.bold = preset.bold;
  next.y = preset.y;
  next.alignment = preset.alignment;
  if (preset.outline) next.outline = { ...preset.outline };
  if (preset.background) next.background = { ...preset.background };
  if (entrance?.animation) next.animationIn = { ...entrance.animation };
  if (template.captionStyle.wordHighlight) {
    next.wordHighlight = { ...template.captionStyle.wordHighlight };
  }
  return next;
}

/** Timeline seconds a clip occupies (trimmed source span / speed), or 0 when unknown. */
function clipTimelineLength(clip: TimelineClip): number {
  // Without a usable trim the whole source plays.
  const timing = Number.isFinite(clip.trimEnd) ? clip : { ...clip, trimStart: 0, trimEnd: clip.duration };
  // Measure at zero to avoid rounding loss from adding and subtracting the timeline offset.
  return clipEndTime({ ...timing, timelineOffset: 0 });
}

function tracksWithTransitions(
  tracks: readonly TimelineTrack[],
  transition: { type: TransitionType; duration: number },
): TimelineTrack[] | null {
  if (
    typeof transition.duration !== "number" ||
    !Number.isFinite(transition.duration) ||
    transition.duration <= 0
  ) {
    return null;
  }
  const trackIndex = tracks.findIndex((track) => track.type === "video");
  if (trackIndex < 0) return null;
  const track = tracks[trackIndex];
  // Neighbours are decided on the timeline, not by array position; the array order is kept.
  const order = track.clips
    .map((clip, index) => ({ index, start: sanitizeClipTiming(clip).timelineOffset }))
    .sort((a, b) => a.start - b.start || a.index - b.index)
    .map(({ index }) => index);
  const clips = track.clips.slice();
  let changed = false;
  for (let rank = 1; rank < order.length; rank++) {
    const clip = clips[order[rank]];
    const limit = Math.min(clipTimelineLength(track.clips[order[rank - 1]]), clipTimelineLength(clip)) / 2;
    // RenderPlan raises short transitions to this floor, which would exceed the clip limit.
    if (limit < TRANSITION_MIN_SEC) continue;
    const duration = Math.min(transition.duration, limit);
    clips[order[rank]] = { ...clip, transition: { type: transition.type, duration } };
    changed = true;
  }
  if (!changed) return null;
  const nextTracks = tracks.slice();
  nextTracks[trackIndex] = { ...track, clips };
  return nextTracks;
}

/**
 * The legacy single `project.textOverlay` as a `textOverlays` entry, laid out exactly as
 * buildRenderPlan draws it while `textOverlays` is empty (full length, x 10, y by position, centered).
 */
function legacyTextAsOverlay(legacy: TextOverlay, duration: number): TextOverlay {
  const position = legacy.position ?? "center";
  return {
    ...legacy,
    id: "legacy-text",
    position,
    bold: legacy.bold ?? false,
    italic: legacy.italic ?? false,
    x: 10,
    y: { top: 10, center: 45, bottom: 80 }[position] ?? 45,
    rotation: Number.isFinite(legacy.rotation) ? legacy.rotation : 0,
    startTime: 0,
    endTime: duration,
    alignment: legacy.alignment ?? "center",
  };
}

export function applySnsTemplate(
  project: VideoProject,
  template: SnsStyleTemplate,
  options: ApplySnsTemplateOptions = {},
): Partial<VideoProject> {
  const {
    applyAspectRatio = true,
    applyLook = true,
    applyLoudness = true,
    applyCaptions = true,
    applyTransitions = true,
    includeTitleCard = false,
  } = options;

  const updates: Partial<VideoProject> = {};

  if (applyAspectRatio) {
    updates.aspectRatio = template.aspectRatio;
  }

  if (applyLook) {
    updates.filter = template.filter
      ? {
          id: template.filter.id,
          name: template.filter.name,
          intensity: template.filter.intensity,
        }
      : null;
    updates.colorAdjustments = { ...DEFAULT_COLOR_ADJUSTMENTS, ...template.colorAdjustments };
  }

  if (applyLoudness) {
    const preset = LOUDNESS_PRESETS.find(({ target }) => target === template.loudnessTarget);
    if (preset) {
      updates.loudnessSettings = {
        target: template.loudnessTarget,
        targetLUFS: preset.lufs,
        truePeakLimit: preset.truePeak,
      };
    }
  }

  if (applyTransitions && template.transition) {
    const tracks = tracksWithTransitions(project.tracks ?? [], template.transition);
    if (tracks) updates.tracks = tracks;
  }

  let overlays = project.textOverlays ?? [];
  let overlaysChanged = false;

  if (applyCaptions) {
    const next = overlays.map((overlay) =>
      isCaptionOverlay(overlay) ? styledCaptionOverlay(overlay, template) : overlay,
    );
    if (next.some((overlay, index) => overlay !== overlays[index])) {
      overlays = next;
      overlaysChanged = true;
    }
  }

  const projectDuration = project.duration;
  if (includeTitleCard && template.titleCard && Number.isFinite(projectDuration) && projectDuration > 0) {
    const card = template.titleCard;
    // Appending to an empty list would switch buildRenderPlan off the legacy single text: carry it over.
    const legacy = project.textOverlay;
    if (overlays.length === 0 && legacy?.text?.trim()) {
      const timelineDuration = computeTimelineDuration(project.tracks ?? [], projectDuration);
      overlays = [legacyTextAsOverlay(legacy, Math.max(projectDuration, timelineDuration))];
      overlaysChanged = true;
    }
    const baseId = `sns-title-${template.id}`;
    const alreadyPresent = overlays.some(
      (overlay) =>
        !isCaptionOverlay(overlay) &&
        overlay.startTime === 0 &&
        overlay.text === card.text &&
        (overlay.id === baseId || overlay.id.startsWith(`${baseId}-`)),
    );
    if (!alreadyPresent) {
      const usedIds = new Set(overlays.map(({ id }) => id));
      let id = baseId;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      const endTime = Math.min(card.durationSec, projectDuration);
      const titleOverlay: TextOverlay = {
        id,
        text: card.text,
        fontSize: card.fontSize,
        color: card.color,
        position: "center",
        bold: card.bold,
        italic: false,
        x: 50,
        y: card.y,
        rotation: 0,
        startTime: 0,
        endTime,
        alignment: "center",
        // Gated to its window in the preview, and faded out so it never rests visible past endTime.
        timed: true,
        ...(card.animationIn ? { animationIn: { ...card.animationIn } } : {}),
        animationOut: { type: "fade-out", duration: TITLE_CARD_FADE_OUT_SEC },
      };
      overlays = [...overlays, titleOverlay];
      overlaysChanged = true;
    }
  }

  if (overlaysChanged) {
    updates.textOverlays = overlays;
  }

  return updates;
}

export function getSnsTemplateById(id: string): SnsStyleTemplate | undefined {
  return SNS_STYLE_TEMPLATES.find((template) => template.id === id);
}
