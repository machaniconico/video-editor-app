export type PreviewGuideMode = "off" | "thirds" | "safe" | "sns";
export const PREVIEW_GUIDE_MODES: readonly PreviewGuideMode[] = ["off", "thirds", "safe", "sns"];

export function nextPreviewGuideMode(current: PreviewGuideMode): PreviewGuideMode {
  return PREVIEW_GUIDE_MODES[(PREVIEW_GUIDE_MODES.indexOf(current) + 1) % PREVIEW_GUIDE_MODES.length];
}

export function previewGuideLabel(mode: PreviewGuideMode): string {
  return { off: "ガイド", thirds: "三分割", safe: "セーフ", sns: "SNS枠" }[mode];
}

export function previewGuideAccessibilityLabel(mode: PreviewGuideMode): string {
  const name = (value: PreviewGuideMode) => value === "off" ? "オフ" : previewGuideLabel(value);
  return `プレビューガイド: ${name(mode)}（タップで${name(nextPreviewGuideMode(mode))}へ切替）`;
}

export function computeGuideGeometry(mode: PreviewGuideMode, width: number, height: number) {
  if (mode === "off" || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  if (mode === "thirds") {
    return {
      mode,
      vertical: [width / 3, (width / 3) * 2],
      horizontal: [height / 3, (height / 3) * 2],
      center: { cx: width / 2, cy: height / 2 },
    };
  }
  if (mode === "safe") {
    const inset = (margin: number) => ({
      left: width * margin, top: height * margin,
      width: width * (1 - 2 * margin), height: height * (1 - 2 * margin),
    });
    return { mode, actionRect: inset(0.05), titleRect: inset(0.1) };
  }

  // Reserve the full right column for safe content placement, but tint only the action rail.
  const top = height * 0.12;
  const bottom = height * 0.78;
  const right = width * 0.84;
  return {
    mode,
    safeRect: { left: 0, top, width: right, height: bottom - top },
    topZone: { left: 0, top: 0, width, height: top },
    rightZone: { left: right, top: height / 2, width: width - right, height: bottom - height / 2 },
    bottomZone: { left: 0, top: bottom, width, height: height - bottom },
  };
}
