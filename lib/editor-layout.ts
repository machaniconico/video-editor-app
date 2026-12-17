/**
 * Portrait editor vertical budget (pure TypeScript, no React Native imports).
 *
 * The portrait editor stacks: header, preview (flexible), timeline (+ selected-clip bar),
 * tool panel and toolbar. Everything except the preview has a fixed or capped height, so
 * opening a tool panel while the clip bar is visible used to push the preview to ~0px and
 * overlap the header with the play button. This budget decides, from the viewport height,
 * how much each block may take so that the preview always keeps `previewMinHeight`.
 *
 * Invariant (whenever the viewport can hold header + toolbar + clip bar):
 *   header + previewMinHeight + clipBar + timelineMaxHeight + panelHeight + toolbar <= available
 */

export type PortraitLayoutBudgetInput = {
  viewportHeight: number;
  /** Safe-area insets that the screen container already consumes (top + bottom). */
  safeAreaVertical?: number;
  hasClipBar: boolean;
  hasActivePanel: boolean;
  headerHeight?: number;
  toolbarHeight?: number;
  /** Natural height the timeline block (step bar + timeline, without the clip bar) would like. */
  timelineHeight?: number;
  clipBarHeight?: number;
  minPreviewHeight?: number;
  maxPanelHeight?: number;
};

export type PortraitLayoutBudget = {
  previewMinHeight: number;
  panelHeight: number;
  timelineMaxHeight: number;
};

export const PORTRAIT_LAYOUT_DEFAULTS = {
  headerHeight: 64,
  toolbarHeight: 76,
  timelineHeight: 380,
  clipBarHeight: 132,
  minPreviewHeight: 160,
  maxPanelHeight: 300,
  /** Smallest panel that is still worth opening when the screen has room for it. */
  minPanelHeight: 140,
  /** Smallest timeline slice kept alongside an open panel (ruler plus about one track). */
  minTimelineHeight: 96,
  /** Viewports at or below this scale the preview minimum down instead of overflowing. */
  shortViewportHeight: 560,
  /** Floor for the scaled preview minimum on very short viewports. */
  shortPreviewFloor: 96,
} as const;

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function floorPx(value: number): number {
  return Math.max(0, Math.floor(value));
}

export function computePortraitLayoutBudget(input: PortraitLayoutBudgetInput): PortraitLayoutBudget {
  const d = PORTRAIT_LAYOUT_DEFAULTS;
  const viewport = finiteOr(input.viewportHeight, 0);
  const available = Math.max(0, viewport - finiteOr(input.safeAreaVertical, 0));

  const header = finiteOr(input.headerHeight, d.headerHeight);
  const toolbar = finiteOr(input.toolbarHeight, d.toolbarHeight);
  const clipBar = input.hasClipBar ? finiteOr(input.clipBarHeight, d.clipBarHeight) : 0;
  const timelineWanted = finiteOr(input.timelineHeight, d.timelineHeight);
  const maxPanel = finiteOr(input.maxPanelHeight, d.maxPanelHeight);

  // Short phones scale the preview minimum down continuously (160 at 560px) rather than overflow.
  const scaledPreview = viewport >= d.shortViewportHeight
    ? d.minPreviewHeight
    : Math.max(d.shortPreviewFloor, Math.round((d.minPreviewHeight * viewport) / d.shortViewportHeight));
  const wantedPreview = input.minPreviewHeight === undefined
    ? scaledPreview
    : finiteOr(input.minPreviewHeight, scaledPreview);

  const remaining = Math.max(0, available - header - toolbar - clipBar);
  const previewMinHeight = floorPx(Math.min(wantedPreview, remaining));
  const rest = remaining - previewMinHeight;

  if (!input.hasActivePanel) {
    return { previewMinHeight, panelHeight: 0, timelineMaxHeight: floorPx(Math.min(timelineWanted, rest)) };
  }

  // The panel takes what is left after keeping a usable timeline slice, but never less than
  // its minimum while the room exists, and never more than the room (or its own cap).
  const timelineFloor = Math.min(d.minTimelineHeight, timelineWanted);
  const panelHeight = floorPx(Math.min(rest, maxPanel, Math.max(d.minPanelHeight, rest - timelineFloor)));
  return {
    previewMinHeight,
    panelHeight,
    timelineMaxHeight: floorPx(Math.min(timelineWanted, rest - panelHeight)),
  };
}

/** Black or white, whichever reads better on `background` (#RGB / #RRGGBB). Falls back to white. */
export function readableTextOn(background: string): "#FFFFFF" | "#0A0A0F" {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(background.trim());
  if (!match) return "#FFFFFF";
  const hex = match[1].length === 3 ? match[1].replace(/./g, (c) => c + c) : match[1];
  const [r, g, b] = [0, 2, 4].map((i) => {
    const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const contrastWithWhite = 1.05 / (luminance + 0.05);
  const contrastWithDark = (luminance + 0.05) / 0.0537;
  return contrastWithWhite >= contrastWithDark ? "#FFFFFF" : "#0A0A0F";
}

type Rgb = readonly [number, number, number];

function parseHex(color: string): Rgb | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return null;
  const hex = match[1].length === 3 ? match[1].replace(/./g, (c) => c + c) : match[1];
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as unknown as Rgb;
}

function toHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

function relativeLuminance([r, g, b]: Rgb): number {
  const [lr, lg, lb] = [r, g, b].map((v) => {
    const channel = v / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

/** WCAG 2.x contrast ratio of two #rgb / #rrggbb colours; 1 (worst case) when either is unparsable. */
export function contrastRatio(a: string, b: string): number {
  const ca = parseHex(a);
  const cb = parseHex(b);
  if (!ca || !cb) return 1;
  const [hi, lo] = [relativeLuminance(ca), relativeLuminance(cb)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `foreground` painted at `alpha` over an opaque `background` (the solid colour a translucent tint renders as). */
export function blendOver(background: string, foreground: string, alpha: number): string {
  const bg = parseHex(background);
  const fg = parseHex(foreground);
  if (!bg || !fg) return background;
  const a = Math.min(1, Math.max(0, alpha));
  return toHex([0, 1, 2].map((i) => bg[i] * (1 - a) + fg[i] * a) as unknown as Rgb);
}

/**
 * Accent colour usable as TEXT on `background`: `accent` itself when it already reaches `minRatio`,
 * otherwise `accent` lightened (dark background) or darkened (light background) in the same hue until it does.
 * Keeps the brand colour where it is legible (e.g. #A29BFE on #16162A) and fixes it where it is not (#6C5CE7 on #16162A).
 */
export function readableAccentOn(background: string, accent: string, minRatio = 4.5): string {
  const bg = parseHex(background);
  const fg = parseHex(accent);
  if (!bg || !fg) return accent;
  if (contrastRatio(background, accent) >= minRatio) return accent;
  const target: Rgb = relativeLuminance(bg) < 0.5 ? [255, 255, 255] : [0, 0, 0];
  for (let step = 1; step <= 20; step += 1) {
    const candidate = toHex([0, 1, 2].map((i) => fg[i] + (target[i] - fg[i]) * (step / 20)) as unknown as Rgb);
    if (contrastRatio(background, candidate) >= minRatio) return candidate;
  }
  return toHex(target);
}

/** Minimum contrast of the easing graph's curve, end dots and handles against its canvas (WCAG AA). */
export const EASING_GRAPH_MIN_CONTRAST = 4.5;

/** Canvas, curve and handle colours of the easing graph; the strokes always reach AA against the canvas. */
export function easingGraphColors(palette: {
  surface: string;
  foreground: string;
  muted: string;
  primary: string;
  warning: string;
}): { background: string; curve: string; handle: string; guide: string } {
  const background = blendOver(palette.surface, palette.foreground, 0.04);
  return {
    background,
    curve: readableAccentOn(background, palette.primary, EASING_GRAPH_MIN_CONTRAST),
    handle: readableAccentOn(background, palette.warning, EASING_GRAPH_MIN_CONTRAST),
    guide: blendOver(background, palette.muted, 0.7),
  };
}

/** Preview frames shorter than this (bottom sheet open) shrink text overlays proportionally. */
export const PREVIEW_OVERLAY_COMPACT_HEIGHT = 280;
export const PREVIEW_OVERLAY_MIN_SCALE = 0.55;

/** Scale factor for overlay font/line/padding in a compact preview. 1 when unknown or roomy. */
export function previewOverlayScale(frameHeight: number): number {
  if (!Number.isFinite(frameHeight) || frameHeight <= 0 || frameHeight >= PREVIEW_OVERLAY_COMPACT_HEIGHT) return 1;
  const raw = frameHeight / PREVIEW_OVERLAY_COMPACT_HEIGHT;
  return Math.min(1, Math.max(PREVIEW_OVERLAY_MIN_SCALE, raw));
}

/**
 * Render-only vertical offset (<= 0) that keeps an overlay box inside the preview frame.
 * `yPct` is the saved top anchor in percent; it is never modified, only the drawn position shifts.
 */
export function previewOverlayBottomShift(frameHeight: number, yPct: number, boxHeight: number): number {
  if (!Number.isFinite(frameHeight) || frameHeight <= 0 || !Number.isFinite(boxHeight) || boxHeight <= 0) return 0;
  const top = (yPct / 100) * frameHeight;
  const overflow = top + boxHeight - frameHeight;
  if (overflow <= 0) return 0;
  // Never push the box above the frame's top edge.
  return -Math.min(overflow, Math.max(0, top));
}
