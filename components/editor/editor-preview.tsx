import { Fragment, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { Image, Platform, Pressable, StyleSheet, Text, View, type GestureResponderEvent, type LayoutChangeEvent, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { VideoView, type VideoPlayer } from "expo-video";
import * as Haptics from "expo-haptics";
import Svg, { G, Ellipse, Polygon, Rect } from "react-native-svg";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { isCaptionOverlay, isTextOverlayVisibleAt } from "@/lib/auto-captions";
import {
  DEFAULT_SPLIT_RATIO, alignSplitFrames, buildWebColorCssFilter, clampSplitRatio, computeSplitRatioFromDrag,
  type AlignedSplitFrames, type ColorCompareMode,
} from "@/lib/color-compare";
import { ASPECT_RATIO_PRESETS, FONT_FAMILIES, type ClipMask, type ColorAdjustments, type StickerOverlay, type TextOverlay, type VideoProject } from "@/lib/editor-context";
import { previewOverlayBottomShift, previewOverlayScale, readableTextOn } from "@/lib/editor-layout";
import {
  applyDraggedMaskPoint, canAddMaskKeyframe, canAddMaskPoint, computeMaskOverlayPolygons, computeMaskOverlayRects, computePolygonMidpoints,
  beginMaskVertexDrag, filterUnoccludedMidpoints, stepMaskVertexDrag, isMaskDragStale, sanitizeMaskValue,
  computeRectMaskMove, computeRectMaskResize, maskGeometryAt, patchMaskGeometry,
  type MaskOverlayPolygon, type MaskOverlayRect, type MaskVertexDragState,
} from "@/lib/mask-overlay";
import { previewGuideAccessibilityLabel, previewGuideLabel, type PreviewGuideMode } from "@/lib/preview-guides";
import type { FrameImage } from "@/lib/preview/paused-frame";
import type { MaskState } from "@/lib/render-plan/mask";
import { activeWordIndexAt, countGraphemes, evaluateTextAnimation, sliceCodePoints, tokenizeCaptionWords } from "@/lib/text-animation";
import { FILTERS } from "./editor-options";
import { PreviewGuidesOverlay } from "./preview-guides-overlay";
import { NativePreviewView } from "./native-preview-view";
import { editorStyles as styles, PREVIEW_ON_VIDEO } from "./editor-styles";

type SplitFrameImage = Pick<FrameImage, "uri" | "frameIndex">;

type EditorPreviewProps = {
  colors: ThemeColorPalette;
  aspectRatio: VideoProject["aspectRatio"];
  guideMode?: PreviewGuideMode;
  onCycleGuideMode?: () => void;
  previewSize: { width: number; height: number } | null;
  onLayout: (event: LayoutChangeEvent) => void;
  previewScale: number;
  setPreviewScale: (scale: number) => void;
  isLandscape: boolean;
  isFullscreenPreview: boolean;
  setIsFullscreenPreview: Dispatch<SetStateAction<boolean>>;
  effectivePlayerState: { videoHidden: boolean; speed: number; muted: boolean; volume: number };
  player: VideoPlayer;
  isPlaying: boolean;
  togglePlay: () => void;
  pausedImage: SplitFrameImage | null | false;
  /** Split compare only: the same composited frame without the look (left side). */
  beforePausedImage?: SplitFrameImage | null | false;
  /**
   * Split compare only: identity of the compared source (e.g. the look-free project). When it
   * changes, the last matching before/after pair is dropped instead of being held.
   */
  splitCompareKey?: unknown;
  /** Graded colour sliders; on web they are approximated with a CSS filter on the split's graded side. */
  colorAdjustments?: ColorAdjustments;
  selectedFilter: string;
  filterIntensity: number;
  textOverlays: TextOverlay[];
  currentPlaybackTime: number;
  selectedTextId: string | null;
  selectTextOverlay: (overlay: TextOverlay) => void;
  updateSelectedText: (updates: Partial<TextOverlay>) => void;
  textInput: string;
  textColor: string;
  textSize: number;
  textPosition: TextOverlay["position"];
  stickers: StickerOverlay[];
  selectedStickerId: string | null;
  setSelectedStickerId: (id: string) => void;
  setStickers: Dispatch<SetStateAction<StickerOverlay[]>>;
  /** Portrait only: guaranteed preview height so the transport never collapses into the header. */
  minHeight?: number;
  /**
   * Session shown by the realtime native preview, or null for the expo-video surface (SPEC 3A §10).
   * The native frames already carry the look, so the paused frame and the filter tint are not drawn.
   */
  nativePreviewSessionId?: string | null;
  /** Before / after colour comparison (view-only). "before" is rendered by the screen via look-free props. */
  compareMode?: ColorCompareMode;
  /** Divider position of the split view, 0..1 of the frame width (left = original). */
  compareSplitRatio?: number;
  onChangeCompareMode?: (mode: ColorCompareMode) => void;
  onChangeCompareSplitRatio?: (ratio: number) => void;
  /** False when there is no look to compare: the comparison is not drawn. */
  hasActiveLook?: boolean;
  /** Position guide for the selected clip's masks, shown while the mask panel is open. */
  maskOverlay?: {
    timeSec: number;
    masks: readonly ClipMask[];
    visible: boolean;
    /** Commits one vertex drag (percent of the frame); with it, polygon vertices get drag handles. */
    onMovePolyPoint?: (maskId: string, pointIndex: number, pos: { x: number; y: number }) => void;
    /** With it, polygon edges get a midpoint button that inserts a vertex. */
    onAddPolyPoint?: (maskId: string, afterIndex: number) => void;
    /** Commits one move or resize; with it, rectangle and ellipse masks get drag handles. */
    onPatchRectMask?: (maskId: string, patch: Partial<MaskState>) => void;
  };
};

export function EditorPreview({
  colors, aspectRatio, previewSize, onLayout, previewScale, setPreviewScale,
  isLandscape, isFullscreenPreview, setIsFullscreenPreview, effectivePlayerState,
  player, isPlaying, togglePlay, pausedImage, beforePausedImage, splitCompareKey, colorAdjustments, selectedFilter, filterIntensity,
  textOverlays, currentPlaybackTime, selectedTextId, selectTextOverlay, updateSelectedText, textInput,
  textColor, textSize, textPosition, stickers, selectedStickerId, setSelectedStickerId, setStickers, minHeight,
  nativePreviewSessionId = null, maskOverlay, guideMode = "off", onCycleGuideMode,
  compareMode: requestedCompareMode = "off", compareSplitRatio = DEFAULT_SPLIT_RATIO,
  onChangeCompareMode, onChangeCompareSplitRatio, hasActiveLook = true,
}: EditorPreviewProps) {
  const nativeSurface = nativePreviewSessionId !== null;
  const filterOverlay = nativeSurface ? undefined : FILTERS.find((f) => f.id === selectedFilter);
  const compareMode = hasActiveLook ? requestedCompareMode : "off";
  // Live divider position while the handle is dragged; committed to the screen on release.
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const splitRatio = dragRatio ?? clampSplitRatio(compareSplitRatio);
  // Compute aspect ratio for preview
  const projectAspectRatio = (() => {
    const ar = aspectRatio;
    if (!ar) return undefined;
    const preset = ASPECT_RATIO_PRESETS.find((p) => p.id === ar);
    if (preset) return preset.width / preset.height;
    return undefined;
  })();

  // Largest rect of the project ratio that fits the preview area (contain). Both sides must be
  // explicit: `aspectRatio` with neither width nor height lays out as 0x0.
  const videoFrame = (() => {
    if (!projectAspectRatio || !previewSize || previewSize.width <= 0 || previewSize.height <= 0) return null;
    const width = Math.min(previewSize.width, previewSize.height * projectAspectRatio);
    const height = width / projectAspectRatio;
    return {
      position: "absolute" as const,
      left: (previewSize.width - width) / 2,
      top: (previewSize.height - height) / 2,
      width,
      height,
    };
  })();
  // Follow VideoView in the same commit (without videoFrame it fills the container); onLayout bounds arrive one frame late.
  const pausedFrameStyle = videoFrame ?? StyleSheet.absoluteFill;
  // Without a project ratio the video fills the container, so the mask guide uses the container bounds.
  const overlayBounds = videoFrame ?? (previewSize && previewSize.width > 0 && previewSize.height > 0
    ? { left: 0, top: 0, width: previewSize.width, height: previewSize.height }
    : null);
  const dragFrame = overlayBounds ?? { width: 0, height: 0 };
  // The split needs the expo VideoView (ungraded) below the graded layer, so never on the native surface.
  const splitFrame = compareMode === "split" && !nativeSurface && !effectivePlayerState.videoHidden ? overlayBounds : null;
  const hasStatusBadges = effectivePlayerState.speed !== 1.0 || effectivePlayerState.videoHidden || effectivePlayerState.muted
    || (effectivePlayerState.volume < 1.0 && effectivePlayerState.volume > 0);
  const tintColor = filterOverlay && filterOverlay.color !== "transparent" ? filterOverlay.color : null;
  // The split went away mid-drag (mode change, native surface): never carry the stale position over.
  if (!splitFrame && dragRatio !== null) setDragRatio(null);
  // Split sides are rendered one after the other: only ever show a pair of the same frame index,
  // holding the last matching pair while the other side catches up after a seek.
  const [heldSplit, setHeldSplit] = useState<{ key: unknown; pair: AlignedSplitFrames<SplitFrameImage> } | null>(null);
  const splitActive = compareMode === "split";
  const previousAligned = splitActive && heldSplit && heldSplit.key === splitCompareKey ? heldSplit.pair : null;
  const splitFrames = splitActive ? alignSplitFrames(pausedImage, beforePausedImage, previousAligned) : null;
  if (splitFrames?.aligned && splitFrames.aligned !== previousAligned) setHeldSplit({ key: splitCompareKey, pair: splitFrames.aligned });
  else if (!previousAligned && heldSplit !== null) setHeldSplit(null);
  const afterFrame = splitFrames?.after ?? null;
  const beforeFrame = splitFrames?.before ?? null;
  // Web has no composited paused frame: the graded half filters the live video behind it instead.
  const webCssFilter = Platform.OS === "web" && splitFrame && !afterFrame ? buildWebColorCssFilter(colorAdjustments) : undefined;
  const overlayScale = previewOverlayScale(dragFrame.height);
  // Measured text heights so a bottom-anchored box can be drawn inside the frame without touching saved y.
  const [overlayTextHeights, setOverlayTextHeights] = useState<Record<string, number>>({});

  return (
    <View onLayout={onLayout} style={[
      styles.previewContainer,
      isLandscape && styles.previewContainerLandscape,
      isFullscreenPreview && { flex: 1 },
      !isLandscape && !isFullscreenPreview && minHeight !== undefined && { minHeight, overflow: "hidden" as const },
    ]}>
      {/* Double tap to reset zoom */}
      {previewScale !== 1 && (
        <Pressable
          onPress={() => setPreviewScale(1)}
          accessibilityRole="button"
          accessibilityLabel="プレビューの拡大率をリセット"
          hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
          style={styles.zoomResetPill}
        >
          <Text style={styles.zoomResetText}>{Math.round(previewScale * 100)}% (タップでリセット)</Text>
        </Pressable>
      )}
      {effectivePlayerState.videoHidden ? (
        <View style={[styles.videoView, styles.videoHiddenState, !isPlaying && { justifyContent: "flex-end", paddingBottom: 12 }]}>
          <View style={!isPlaying ? { flexDirection: "row", alignItems: "center", gap: 6 } : { alignItems: "center" }}>
            <IconSymbol name="eye.slash" size={isPlaying ? 48 : 18} color={PREVIEW_ON_VIDEO.hiddenText} />
            <Text style={[styles.videoHiddenText, !isPlaying && { marginTop: 0, fontSize: 13 }]}>ビデオ非表示</Text>
          </View>
        </View>
      ) : nativeSurface ? (
        <NativePreviewView sessionId={nativePreviewSessionId} style={videoFrame ?? styles.videoView} />
      ) : (
        <VideoView
          style={videoFrame ?? styles.videoView}
          player={player}
          contentFit="contain"
          nativeControls={false}
        />
      )}
      {pausedImage && !nativeSurface && !splitFrame && (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={pausedFrameStyle}
        >
          <Image
            testID="paused-frame-image"
            source={{ uri: pausedImage.uri }}
            resizeMode="contain"
            fadeDuration={0}
            style={StyleSheet.absoluteFill}
          />
        </View>
      )}
      {/* Split view, original side: the same composited frame without the look, so multi-layer
          projects match the graded side pixel for pixel except for colour. */}
      {splitFrame && beforeFrame && (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={pausedFrameStyle}
        >
          <Image
            testID="compare-before-frame-image"
            source={{ uri: beforeFrame.uri }}
            resizeMode="contain"
            fadeDuration={0}
            style={StyleSheet.absoluteFill}
          />
        </View>
      )}
      {/* Filter overlay */}
      {tintColor && !splitFrame && (
        <View
          style={[
            styles.filterOverlay,
            { backgroundColor: tintColor, opacity: filterIntensity / 100 },
          ]}
          pointerEvents="none"
        />
      )}
      {/* Split view, graded side: clipped to the right of the divider but laid out at the full frame
          size, so the image stays 1:1 with the video underneath instead of being squeezed. */}
      {splitFrame && (
        <View
          testID="compare-graded-layer"
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            position: "absolute", left: splitFrame.left + splitFrame.width * splitRatio, top: splitFrame.top,
            width: splitFrame.width * (1 - splitRatio), height: splitFrame.height, overflow: "hidden",
            ...(webCssFilter ? ({ backdropFilter: webCssFilter, WebkitBackdropFilter: webCssFilter } as object) : null),
          }}
        >
          <View style={{ position: "absolute", left: -splitFrame.width * splitRatio, top: 0, width: splitFrame.width, height: splitFrame.height }}>
            {afterFrame && (
              <Image
                testID="paused-frame-image"
                source={{ uri: afterFrame.uri }}
                resizeMode="contain"
                fadeDuration={0}
                style={StyleSheet.absoluteFill}
              />
            )}
            {/* The split paused frame already has the look baked in; the tint only stands in for it. */}
            {tintColor && !afterFrame && (
              <View style={[StyleSheet.absoluteFill, { backgroundColor: tintColor, opacity: filterIntensity / 100 }]} />
            )}
          </View>
        </View>
      )}
      {/* Status badges (speed / volume / muted) */}
      <View style={styles.previewBadges} pointerEvents="none">
        {effectivePlayerState.speed !== 1.0 && (
          <View style={[styles.previewBadge, { backgroundColor: PREVIEW_ON_VIDEO.badgeSpeed }]}>
            <Text style={styles.previewBadgeText}>{effectivePlayerState.speed}x</Text>
          </View>
        )}
        {effectivePlayerState.videoHidden && (
          <View style={[styles.previewBadge, { backgroundColor: PREVIEW_ON_VIDEO.badgeHidden }]}>
            <Text style={styles.previewBadgeText}>映像OFF</Text>
          </View>
        )}
        {effectivePlayerState.muted && (
          <View style={[styles.previewBadge, { backgroundColor: PREVIEW_ON_VIDEO.badgeMuted }]}>
            <Text style={styles.previewBadgeText}>ミュート</Text>
          </View>
        )}
        {!effectivePlayerState.muted && effectivePlayerState.volume < 1.0 && effectivePlayerState.volume > 0 && (
          <View style={[styles.previewBadge, { backgroundColor: PREVIEW_ON_VIDEO.badgeVolume }]}>
            <Text style={styles.previewBadgeText}>音量 {Math.round(effectivePlayerState.volume * 100)}%</Text>
          </View>
        )}
      </View>
      {/* Play/Pause overlay */}
      <Pressable
        onPress={togglePlay}
        accessibilityRole="button"
        accessibilityLabel={isPlaying ? "一時停止" : "再生"}
        style={({ pressed }) => [styles.playOverlay, pressed && { opacity: 0.8 }]}
      >
        {!isPlaying && (
          <View style={styles.playButton}>
            <IconSymbol name="play.fill" size={36} color={PREVIEW_ON_VIDEO.foreground} />
          </View>
        )}
      </Pressable>
      {/* Text overlays: above the play overlay so they receive the touch. Percentages are relative
          to the video frame (not the letterboxed container) to match native export. */}
      <View pointerEvents="box-none" style={videoFrame ?? StyleSheet.absoluteFill}>
        {guideMode !== "off" && overlayBounds && (
          <PreviewGuidesOverlay mode={guideMode} width={overlayBounds.width} height={overlayBounds.height} />
        )}
        {textOverlays.filter((overlay) => isTextOverlayVisibleAt(overlay, currentPlaybackTime)).map((overlay) => {
          const motion = evaluateTextAnimation(overlay, currentPlaybackTime);
          // styles.freeTextOverlay has padding: 4 by default; background overrides paddingVertical.
          const padV = overlay.background ? overlay.background.paddingV * overlayScale : 4;
          const boxHeight = (overlayTextHeights[overlay.id] ?? 0) + padV * 2 + (selectedTextId === overlay.id ? 2 : 0);
          return (
          <DraggableOverlay
            key={overlay.id}
            source={overlay}
            x={overlay.x}
            y={overlay.y}
            frame={dragFrame}
            onSelect={() => selectTextOverlay(overlay)}
            onMove={(pos) => updateSelectedText(pos)}
            accessibilityLabel={`テキスト「${overlay.text}」をドラッグして移動`}
            accessibilityHint="テキストパネルの数値ボタンでも調整できます"
            style={(pos) => [
              styles.freeTextOverlay,
              {
                left: `${pos.x}%`,
                top: `${pos.y}%`,
                opacity: motion.opacity,
                transform: [
                  { translateX: motion.translateX },
                  { translateY: motion.translateY + previewOverlayBottomShift(dragFrame.height, pos.y, boxHeight) },
                  { scale: motion.scale },
                  { rotate: `${overlay.rotation + motion.rotationDeg}deg` },
                ],
              },
              isCaptionOverlay(overlay) && { maxWidth: `${100 - pos.x}%` },
              overlay.background && {
                backgroundColor: overlay.background.color + Math.round(overlay.background.opacity * 255).toString(16).padStart(2, "0"),
                paddingHorizontal: overlay.background.paddingH * overlayScale,
                paddingVertical: overlay.background.paddingV * overlayScale,
                borderRadius: overlay.background.borderRadius * overlayScale,
              },
              selectedTextId === overlay.id && {
                borderWidth: 1,
                borderColor: colors.primary,
                borderStyle: "dashed" as any,
              },
            ]}
          >
            <Text
              onLayout={(e: LayoutChangeEvent) => {
                const h = Math.round(e.nativeEvent.layout.height);
                setOverlayTextHeights((prev) => (prev[overlay.id] === h ? prev : { ...prev, [overlay.id]: h }));
              }}
              style={[
                styles.textOverlay,
                {
                  color: overlay.color,
                  fontSize: overlay.fontSize * overlayScale,
                  fontWeight: overlay.bold ? "bold" : "normal",
                  fontStyle: overlay.italic ? "italic" : "normal",
                  textAlign: overlay.alignment ?? "center",
                  letterSpacing: overlay.letterSpacing ?? 0,
                  lineHeight: overlay.lineHeight ? overlay.fontSize * overlayScale * overlay.lineHeight : undefined,
                  fontFamily: FONT_FAMILIES.find((f) => f.id === overlay.fontFamily)?.family,
                },
                overlay.outline && {
                  textShadowColor: overlay.outline.color,
                  textShadowRadius: overlay.outline.width,
                },
                overlay.shadow && {
                  textShadowColor: overlay.shadow.color,
                  textShadowOffset: { width: overlay.shadow.offsetX, height: overlay.shadow.offsetY },
                  textShadowRadius: overlay.shadow.blur,
                },
              ]}
            >
              <OverlayBody overlay={overlay} timeSec={currentPlaybackTime} visibleCodePoints={motion.visibleCodePoints} />
            </Text>
          </DraggableOverlay>
          );
        })}
        {/* Legacy single text overlay for backward compat */}
        {textOverlays.length === 0 && textInput.trim() !== "" && (
          <View
            style={[
              styles.textOverlayContainer,
              textPosition === "top" && { top: 20 },
              textPosition === "center" && { top: "40%" },
              textPosition === "bottom" && { bottom: 20 },
            ]}
            pointerEvents="none"
          >
            <Text
              style={[
                styles.textOverlay,
                {
                  color: textColor,
                  fontSize: textSize,
                },
              ]}
            >
              {textInput}
            </Text>
          </View>
        )}
      </View>
      {/* Sticker overlays: aligned to the video frame, like the export. */}
      <View pointerEvents="box-none" style={videoFrame ?? StyleSheet.absoluteFill}>
        {stickers.map((stk) => (
          <DraggableOverlay
            key={stk.id}
            source={stk}
            x={stk.x}
            y={stk.y}
            frame={dragFrame}
            onSelect={() => setSelectedStickerId(stk.id)}
            onMove={(pos) => setStickers((prev) => prev.map((s) => (s.id === stk.id ? { ...s, ...pos } : s)))}
            accessibilityLabel={`ステッカー ${stk.emoji} をドラッグして移動`}
            style={(pos) => [
              styles.freeTextOverlay,
              {
                left: `${pos.x}%`,
                top: `${pos.y}%`,
                transform: [{ scale: stk.scale }, { rotate: `${stk.rotation}deg` }],
              },
              selectedStickerId === stk.id && { borderWidth: 1, borderColor: colors.primary, borderStyle: "dashed" as any },
            ]}
          >
            <Text style={{ fontSize: 36 }}>{stk.emoji}</Text>
          </DraggableOverlay>
        ))}
      </View>
      {/* Before badge: tap to return to the graded view. Sits below the status badges when present. */}
      {compareMode === "before" && (
        <Pressable
          testID="compare-before-badge"
          onPress={() => onChangeCompareMode?.("off")}
          accessibilityRole="button"
          accessibilityLabel="原画を表示中"
          accessibilityHint="タップで調整後の表示に戻します"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={({ pressed }) => [styles.compareBeforePill, { top: hasStatusBadges ? 40 : 10 }, pressed && { opacity: 0.75 }]}
        >
          <Text maxFontSizeMultiplier={1.2} style={styles.compareBeforePillText}>原画 (Before)</Text>
        </Pressable>
      )}
      {splitFrame && (
        <SplitCompareOverlay
          frame={splitFrame}
          ratio={splitRatio}
          badgeTop={hasStatusBadges ? 34 : 8}
          onDrag={setDragRatio}
          onCommit={(ratio) => {
            setDragRatio(null);
            onChangeCompareSplitRatio?.(ratio);
          }}
          onCancel={() => setDragRatio(null)}
        />
      )}
      {/* Mask guide: above the play overlay so its handles get the touch; open space falls through. */}
      {!isFullscreenPreview && maskOverlay?.visible && overlayBounds && (
        <MaskFrameOverlay
          timeSec={maskOverlay.timeSec}
          masks={maskOverlay.masks}
          frame={overlayBounds}
          onMovePolyPoint={maskOverlay.onMovePolyPoint}
          onAddPolyPoint={maskOverlay.onAddPolyPoint}
          onPatchRectMask={maskOverlay.onPatchRectMask}
        />
      )}
      {onCycleGuideMode && (
        <Pressable
          testID="preview-guide-toggle"
          accessibilityRole="button"
          accessibilityLabel={previewGuideAccessibilityLabel(guideMode)}
          onPress={onCycleGuideMode}
          style={({ pressed }) => [styles.guidePill, pressed && { backgroundColor: "#111827" }]}
        >
          <IconSymbol name="rectangle.split.2x2" size={16} color={PREVIEW_ON_VIDEO.foreground} />
          <Text style={styles.zoomResetText}>{previewGuideLabel(guideMode)}</Text>
        </Pressable>
      )}
      {/* Fullscreen toggle button */}
      <Pressable
        onPress={() => {
          setIsFullscreenPreview((prev) => !prev);
          lightHaptic();
        }}
        accessibilityRole="button"
        accessibilityLabel={isFullscreenPreview ? "全画面表示を終了" : "全画面表示"}
        style={({ pressed }) => [styles.fullscreenBtn, pressed && { opacity: 0.7 }]}
      >
        <IconSymbol
          name={isFullscreenPreview ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"}
          size={20}
          color={PREVIEW_ON_VIDEO.foreground}
        />
      </Pressable>
    </View>
  );
}

/** Touch area around the divider: 44pt wide, tall enough to grab without hiding the picture. */
const SPLIT_HIT = { width: 44, height: 72 } as const;
const SPLIT_KNOB = { idle: 32, active: 38 } as const;
/** Keyboard / screen-reader step of the divider. */
const SPLIT_NUDGE = 0.05;
const SPLIT_INK = { line: "#FFFFFF", halo: "rgba(0,0,0,0.55)", badge: "rgba(0,0,0,0.6)", badgeText: "#FFFFFF" } as const;

/** Page X of the touch that owns the gesture, or null when that finger is gone (a second finger must not move it). */
function ownerPageX(event: GestureResponderEvent, id: string | undefined): number | null {
  const { touches, changedTouches, pageX } = event.nativeEvent;
  const list = touches?.length ? touches : changedTouches;
  if (list?.length) {
    const owner = list.find((touch) => touch.identifier === id);
    return owner ? owner.pageX : null;
  }
  return Number.isFinite(pageX) ? pageX : null;
}

/**
 * Divider, drag handle and side badges of the before / after split. The graded layer itself is drawn
 * by the preview; this only reports the divider position (live while dragging, final on release).
 */
function SplitCompareOverlay({ frame, ratio, badgeTop, onDrag, onCommit, onCancel }: {
  frame: { left: number; top: number; width: number; height: number };
  ratio: number;
  badgeTop: number;
  onDrag: (ratio: number) => void;
  onCommit: (ratio: number) => void;
  onCancel: () => void;
}) {
  const gesture = useRef<{ id: string | undefined; startX: number; startRatio: number; ratio: number } | null>(null);
  const [active, setActive] = useState(false);
  // The outer box is wider than the frame by half a hit target, so a divider near an edge stays touchable.
  const pad = SPLIT_HIT.width / 2;
  const x = frame.width * ratio;
  const knob = SPLIT_KNOB[active ? "active" : "idle"];
  const percent = Math.round(ratio * 100);
  const badge = {
    position: "absolute" as const, top: badgeTop, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10,
    backgroundColor: SPLIT_INK.badge,
  };
  const finish = (commit: boolean) => {
    const current = gesture.current;
    gesture.current = null;
    setActive(false);
    if (commit && current) onCommit(current.ratio);
    else onCancel();
  };
  return (
    <View
      testID="compare-split-overlay"
      pointerEvents="box-none"
      style={{ position: "absolute", left: frame.left - pad, top: frame.top, width: frame.width + pad * 2, height: frame.height }}
    >
      {/* Side badges, each clipped to its own half so a divider near an edge never overlaps them. */}
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ position: "absolute", left: pad, top: 0, width: x, height: frame.height, overflow: "hidden" }}
      >
        <View style={[badge, { left: 8 }]}>
          <Text maxFontSizeMultiplier={1.2} style={{ color: SPLIT_INK.badgeText, fontSize: 11, fontWeight: "700" }}>原画</Text>
        </View>
      </View>
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ position: "absolute", left: pad + x, top: 0, width: frame.width - x, height: frame.height, overflow: "hidden" }}
      >
        <View style={[badge, { right: 8 }]}>
          <Text maxFontSizeMultiplier={1.2} style={{ color: SPLIT_INK.badgeText, fontSize: 11, fontWeight: "700" }}>調整後</Text>
        </View>
      </View>
      {/* Divider: white core with a dark halo, readable on bright and dark footage alike. */}
      <View
        pointerEvents="none"
        style={{
          position: "absolute", left: pad + x - 2, top: 0, width: 4, height: frame.height,
          backgroundColor: SPLIT_INK.line, borderLeftWidth: 1, borderRightWidth: 1, borderColor: SPLIT_INK.halo,
        }}
      />
      <View
        testID="compare-split-handle"
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="原画と調整後の境界線"
        accessibilityHint="ドラッグ、または上下にスワイプして境界線を動かします"
        accessibilityValue={{ min: 0, max: 100, now: percent, text: `原画 ${percent}%、調整後 ${100 - percent}%` }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={({ nativeEvent: { actionName } }) => {
          if (actionName === "increment") onCommit(clampSplitRatio(ratio + SPLIT_NUDGE));
          else if (actionName === "decrement") onCommit(clampSplitRatio(ratio - SPLIT_NUDGE));
        }}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderTerminationRequest={() => false}
        onResponderGrant={(event) => {
          const id = event.nativeEvent.changedTouches?.[0]?.identifier ?? event.nativeEvent.identifier;
          gesture.current = { id, startX: ownerPageX(event, id) ?? event.nativeEvent.pageX, startRatio: ratio, ratio };
          setActive(true);
          lightHaptic();
        }}
        onResponderMove={(event) => {
          const current = gesture.current;
          if (!current) return;
          const pageX = ownerPageX(event, current.id);
          if (pageX === null) return;
          const next = computeSplitRatioFromDrag(current.startRatio, pageX - current.startX, frame.width);
          if (next === current.ratio) return;
          current.ratio = next;
          onDrag(next);
        }}
        onResponderRelease={() => {
          finish(true);
          lightHaptic();
        }}
        // The system took the touch away: restore the committed position, never commit.
        onResponderTerminate={() => finish(false)}
        style={{
          position: "absolute", left: pad + x - SPLIT_HIT.width / 2, top: (frame.height - SPLIT_HIT.height) / 2,
          width: SPLIT_HIT.width, height: SPLIT_HIT.height, alignItems: "center", justifyContent: "center",
        }}
      >
        <View
          pointerEvents="none"
          style={{
            width: knob, height: knob, borderRadius: knob / 2, backgroundColor: SPLIT_INK.line,
            borderWidth: 2, borderColor: SPLIT_INK.halo, alignItems: "center", justifyContent: "center",
          }}
        >
          <Text maxFontSizeMultiplier={1} style={{ color: "#111111", fontSize: 15, fontWeight: "800", marginTop: -1 }}>‹›</Text>
        </View>
      </View>
    </View>
  );
}

const MASK_OUTLINE = { normal: "#00E5FF", inverted: "#FF6B6B" } as const;
/** Dark underlay so the dashed outline stays visible on bright footage. */
const MASK_HALO = "rgba(0,0,0,0.6)";
const MASK_BADGE = { width: 56, height: 18 } as const;
/** Touch box of the vertex, midpoint and rect handles: 48dp on Android, 44pt elsewhere. */
const VERTEX_HIT = Platform.OS === "android" ? 48 : 44;
const VERTEX_DOT = { idle: 14, active: 18 } as const;
const VERTEX_HALO = "rgba(0,0,0,0.75)";
/** Finger jitter below this is a tap, not a drag, and commits nothing. */
const DRAG_SLOP = 3;
const DRAG_HUD = { width: 176, height: 28 } as const;
/** The resize knob appears only outside the move handle's touch box (Chebyshev px between centres). */
const RECT_HANDLE_CLEARANCE = 30;
const MOVE_RING = { idle: 16, active: 20 } as const;
const RESIZE_KNOB = { idle: 14, active: 18 } as const;
/** Widens small text and stickers toward a 44pt target without shifting their layout. */
const OVERLAY_HIT_SLOP = { top: 10, bottom: 10, left: 10, right: 10 } as const;

type VertexDrag = { maskId: string; pointIndex: number; xPct: number; yPct: number; startPoints: ClipMask["points"] };

const lightHaptic = () => {
  if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
};
const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

type Point = { x: number; y: number };
type FrameSize = { width: number; height: number };
type RectDragKind = "move" | "resize";
type RectDrag = { source: ClipMask; kind: RectDragKind; patch: Partial<MaskState>; timeSec: number };

/**
 * One-finger drag reported as unclamped travel in percent of the frame since the grant (1:1, frame-resize safe).
 * A tap never commits; a terminated touch, a replaced `source` (undo, panel edit) or a moved playhead
 * (`timeSec`, for edits that are written at a time) discards the gesture.
 */
function useFrameDrag(frame: FrameSize, source: unknown, handlers: {
  onGrant: () => void;
  onDrag: (travel: Point) => void;
  onCommit: (travel: Point) => void;
  onCancel: () => void;
}, timeSec?: number) {
  const gesture = useRef<{
    pageX: number; pageY: number; drag: MaskVertexDragState; source: unknown; startTimeSec: number | undefined;
    travel: Point | null;
  } | null>(null);
  // Forget a gesture whose source was replaced or whose playhead moved, so neither redo nor a seek back revives it.
  useEffect(() => {
    const start = gesture.current;
    if (start && (start.source !== source || start.startTimeSec !== timeSec)) gesture.current = null;
  }, [source, timeSec]);
  const abort = () => {
    gesture.current = null;
    handlers.onCancel();
  };
  return {
    onStartShouldSetResponder: () => true,
    onMoveShouldSetResponder: () => true,
    onResponderTerminationRequest: () => false,
    onResponderGrant: ({ nativeEvent: { pageX, pageY } }: GestureResponderEvent) => {
      gesture.current = {
        pageX, pageY, drag: beginMaskVertexDrag({ x: 0, y: 0 }, pageX, pageY, frame.width, frame.height),
        source, startTimeSec: timeSec, travel: null,
      };
      handlers.onGrant();
    },
    onResponderMove: ({ nativeEvent: { pageX, pageY } }: GestureResponderEvent) => {
      const start = gesture.current;
      if (!start) return;
      if (start.source !== source || start.startTimeSec !== timeSec) return abort();
      if (!start.travel && Math.hypot(pageX - start.pageX, pageY - start.pageY) < DRAG_SLOP) return;
      const step = stepMaskVertexDrag(start.drag, pageX, pageY, frame.width, frame.height);
      if (!step) return;
      start.drag = step.state;
      start.travel = step.state.rawPct;
      handlers.onDrag(start.travel);
    },
    onResponderRelease: () => {
      const start = gesture.current;
      if (start?.travel && start.source === source && start.startTimeSec === timeSec) {
        handlers.onCommit(start.travel);
        lightHaptic();
      }
      abort();
    },
    // The system took the touch away: discard, never commit.
    onResponderTerminate: abort,
  };
}

/** A text or sticker overlay: tap selects, drag previews locally and writes the position once on release. */
function DraggableOverlay({ source, x, y, frame, onSelect, onMove, accessibilityLabel, accessibilityHint, style, children }: {
  /** The project's own object; a new reference mid-drag cancels the drag. */
  source: object;
  x: number;
  y: number;
  frame: FrameSize;
  onSelect: () => void;
  onMove: (pos: Point) => void;
  accessibilityLabel: string;
  accessibilityHint?: string;
  style: (pos: Point) => StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const [preview, setPreview] = useState<{ source: object; pos: Point } | null>(null);
  if (preview && preview.source !== source) setPreview(null);
  const moved = (travel: Point) => computeRectMaskMove(
    { x: sanitizeMaskValue(x, 100), y: sanitizeMaskValue(y, 100), width: 0, height: 0 }, { dx: travel.x, dy: travel.y },
  );
  const responder = useFrameDrag(frame, source, {
    onGrant: onSelect,
    onDrag: (travel) => {
      const pos = moved(travel);
      if (pos) setPreview({ source, pos });
    },
    onCommit: (travel) => {
      const pos = moved(travel);
      if (pos && (pos.x !== x || pos.y !== y)) onMove(pos);
    },
    onCancel: () => setPreview(null),
  });
  return (
    <View
      {...responder}
      accessible
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      onAccessibilityTap={onSelect}
      hitSlop={OVERLAY_HIT_SLOP}
      style={style(preview?.source === source ? preview.pos : { x, y })}
    >
      {children}
    </View>
  );
}

/** High-contrast readout over the video, above the finger (below it near the top edge). */
function DragHud({ at, text, frame, pad }: { at: Point; text: string; frame: FrameSize; pad: number }) {
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: pad + clamp(at.x - DRAG_HUD.width / 2, frame.width - DRAG_HUD.width),
        // Above the finger; below it near the top edge, where "above" would cover the handle.
        top: pad + clamp(at.y >= DRAG_HUD.height + 36 ? at.y - DRAG_HUD.height - 36 : at.y + 36,
          frame.height - DRAG_HUD.height),
        width: DRAG_HUD.width, height: DRAG_HUD.height, borderRadius: DRAG_HUD.height / 2,
        backgroundColor: "rgba(0,0,0,0.85)", borderWidth: 1, borderColor: "rgba(255,255,255,0.5)",
        alignItems: "center", justifyContent: "center", zIndex: 2,
      }}
    >
      <Text
        numberOfLines={1}
        maxFontSizeMultiplier={1.2}
        style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "700", fontVariant: ["tabular-nums"] }}
      >
        {text}
      </Text>
    </View>
  );
}

/** Where the two handles of a rect/ellipse mask sit: its centre and its rotated bottom-right corner. */
function rectHandlePoints(rect: MaskOverlayRect): { center: Point; corner: Point } {
  const radians = ((rect.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const halfWidth = rect.width / 2, halfHeight = rect.height / 2;
  const center = { x: rect.left + halfWidth, y: rect.top + halfHeight };
  return {
    center,
    corner: { x: center.x + halfWidth * cos - halfHeight * sin, y: center.y + halfWidth * sin + halfHeight * cos },
  };
}

function MaskOutline({ rect, inset, stroke, strokeWidth, dash }: {
  rect: MaskOverlayRect;
  inset: { x: number; y: number };
  stroke: string;
  strokeWidth: number;
  dash?: string;
}) {
  const width = rect.width - inset.x * 2;
  const height = rect.height - inset.y * 2;
  if (width <= 0 || height <= 0) return null;
  const x = rect.left + inset.x;
  const y = rect.top + inset.y;
  const line = { fill: "none", stroke, strokeWidth, strokeDasharray: dash };
  // A real ellipse, as the export draws it: a rounded View would be a capsule when width !== height.
  return rect.shape === "ellipse"
    ? <Ellipse cx={x + width / 2} cy={y + height / 2} rx={width / 2} ry={height / 2} {...line} />
    : <Rect x={x} y={y} width={width} height={height} {...line} />;
}

function MaskFrameOverlay({ masks, frame, timeSec, onMovePolyPoint, onAddPolyPoint, onPatchRectMask }: {
  timeSec: number;
  masks: readonly ClipMask[];
  frame: { left: number; top: number; width: number; height: number };
} & Pick<NonNullable<EditorPreviewProps["maskOverlay"]>, "onMovePolyPoint" | "onAddPolyPoint" | "onPatchRectMask">) {
  // Local preview of the dragged vertex; the project changes once, when the finger lifts.
  const [drag, setDrag] = useState<VertexDrag | null>(null);
  // Undo, redo or a panel edit replaced the points mid-drag: drop the preview before it is drawn.
  if (drag && isMaskDragStale(masks, drag.maskId, drag.startPoints)) setDrag(null);
  const [rectDrag, setRectDrag] = useState<RectDrag | null>(null);
  if (rectDrag && !masks.includes(rectDrag.source)) setRectDrag(null);
  // The playhead moved mid-drag: the patch was measured at another time, so it must not be previewed here.
  if (rectDrag && rectDrag.timeSec !== timeSec) setRectDrag(null);
  // The rect preview goes through the commit's own patch, so keyframed masks show what release will save.
  const shownMasks = rectDrag
    ? masks.map((mask) => (mask === rectDrag.source ? patchMaskGeometry(mask, timeSec, rectDrag.patch, "drag-preview") : mask))
    : drag
      ? applyDraggedMaskPoint(masks, drag.maskId, drag.pointIndex, { x: drag.xPct, y: drag.yPct })
      : masks;
  const rects = computeMaskOverlayRects(shownMasks, frame.width, frame.height, timeSec);
  const polygons = computeMaskOverlayPolygons(shownMasks, frame.width, frame.height);
  const interactive = !!(onMovePolyPoint || onAddPolyPoint || onPatchRectMask);
  const badges = [...rects, ...polygons.map((poly) => ({
    ...poly, left: Math.min(...poly.points.map((p) => p.x)), top: Math.min(...poly.points.map((p) => p.y)),
  }))].sort((a, b) => a.index - b.index);
  const svgPoints = (points: { x: number; y: number }[]) => points.map(({ x, y }) => `${x},${y}`).join(" ");
  // Inset by half the stroke so a full-frame mask keeps its whole outline.
  const edge = { x: 1, y: 1 };
  // The outer box is larger than the frame by half a hit target, so vertices on the frame edge stay
  // fully touchable; drawing is still clipped to the frame.
  const pad = interactive ? VERTEX_HIT / 2 : 0;
  const around = (x: number, y: number, size: number) => ({
    position: "absolute" as const, left: pad + x - size / 2, top: pad + y - size / 2, width: size, height: size,
    alignItems: "center" as const, justifyContent: "center" as const,
  });
  const dragged = drag ? polygons.find((poly) => poly.id === drag.maskId)?.points[drag.pointIndex] : undefined;
  const draggedRect = rectDrag ? rects.find((rect) => rect.id === rectDrag.source.id) : undefined;
  return (
    <View
      testID="mask-overlay"
      pointerEvents={interactive ? "box-none" : "none"}
      style={{
        position: "absolute", left: frame.left - pad, top: frame.top - pad,
        width: frame.width + pad * 2, height: frame.height + pad * 2,
      }}
    >
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ position: "absolute", left: pad, top: pad, width: frame.width, height: frame.height, overflow: "hidden" }}
      >
        <Svg width={frame.width} height={frame.height}>
          {rects.map((rect) => {
            const color = rect.inverted ? MASK_OUTLINE.inverted : MASK_OUTLINE.normal;
            return (
              <G key={rect.id} transform={rect.rotation
                ? `rotate(${rect.rotation} ${rect.left + rect.width / 2} ${rect.top + rect.height / 2})`
                : undefined}>
                <MaskOutline rect={rect} inset={edge} stroke={MASK_HALO} strokeWidth={4} />
                <MaskOutline rect={rect} inset={edge} stroke={color} strokeWidth={2} dash="6 4" />
                {(rect.featherInsetX > 0 || rect.featherInsetY > 0) && (
                  <MaskOutline rect={rect} inset={{ x: rect.featherInsetX, y: rect.featherInsetY }} stroke={color} strokeWidth={1} dash="2 4" />
                )}
              </G>
            );
          })}
          {polygons.map((poly) => {
            const color = poly.inverted ? MASK_OUTLINE.inverted : MASK_OUTLINE.normal;
            const points = svgPoints(poly.points);
            return (
              <G key={poly.id}>
                <Polygon points={points} fill="none" stroke={MASK_HALO} strokeWidth={4} />
                <Polygon points={points} fill="none" stroke={color} strokeWidth={2} strokeDasharray="6 4" />
                {poly.featherPoints && <Polygon points={svgPoints(poly.featherPoints)} fill="none"
                  stroke={color} strokeWidth={1} strokeDasharray="2 4" />}
              </G>
            );
          })}
        </Svg>
        {badges.map((rect, order) => {
          const color = rect.inverted ? MASK_OUTLINE.inverted : MASK_OUTLINE.normal;
          // Masks sharing a corner (every new mask starts centred) stack their badges instead of hiding them.
          const stacked = badges.slice(0, order).filter((other) => other.left === rect.left && other.top === rect.top).length;
          return (
            <View
              key={rect.id}
              style={{
                position: "absolute",
                left: Math.max(0, Math.min(rect.left + 4, frame.width - MASK_BADGE.width)),
                top: Math.max(0, Math.min(rect.top + 4 + stacked * (MASK_BADGE.height + 2), frame.height - MASK_BADGE.height)),
                height: MASK_BADGE.height,
                paddingHorizontal: 6,
                borderRadius: MASK_BADGE.height / 2,
                backgroundColor: color,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: readableTextOn(color), fontSize: 10, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                #{rect.index + 1}{rect.inverted ? " 反転" : ""}
              </Text>
            </View>
          );
        })}
      </View>
      {/* Below the polygon handles, so those keep winning an overlapping touch. */}
      {onPatchRectMask && rects.map((rect) => {
        const source = masks.find((mask) => mask.id === rect.id);
        if (!source) return null;
        // No handles when release could not save (keyframe list full, playhead off every keyframe).
        if (source.keyframes?.length && !canAddMaskKeyframe(source, timeSec)) return null;
        const { center, corner } = rectHandlePoints(rect);
        const activeKind = rectDrag?.source === source ? rectDrag.kind : null;
        // Kept mounted while resizing, even if the box shrinks under the clearance.
        const showResize = activeKind === "resize"
          || Math.max(Math.abs(corner.x - center.x), Math.abs(corner.y - center.y)) > RECT_HANDLE_CLEARANCE;
        const handle = (kind: RectDragKind, at: Point) => (
          <RectMaskHandle
            kind={kind}
            rect={rect}
            source={source}
            timeSec={timeSec}
            frame={frame}
            active={activeKind === kind}
            hitStyle={around(at.x, at.y, VERTEX_HIT)}
            onDrag={setRectDrag}
            onCommit={onPatchRectMask}
          />
        );
        return (
          <Fragment key={rect.id}>
            {handle("move", center)}
            {showResize && handle("resize", corner)}
          </Fragment>
        );
      })}
      {/* Before the vertices, so a vertex handle always wins an overlapping touch. */}
      {onAddPolyPoint && !drag && polygons.map((poly) => canAddMaskPoint(masks, poly.id)
        && filterUnoccludedMidpoints(computePolygonMidpoints(poly.points), poly.points).map((mid) => {
          const color = poly.inverted ? MASK_OUTLINE.inverted : MASK_OUTLINE.normal;
          return (
            <Pressable
              key={`${poly.id}-mid-${mid.afterIndex}`}
              onPress={() => {
                lightHaptic();
                onAddPolyPoint(poly.id, mid.afterIndex);
              }}
              accessibilityRole="button"
              accessibilityLabel={`マスク#${poly.index + 1} 頂点${mid.afterIndex + 1}の次に頂点を追加`}
              style={({ pressed }) => [around(mid.x, mid.y, VERTEX_HIT), pressed && { opacity: 0.6 }]}
            >
              <View style={{
                width: 16, height: 16, borderRadius: 8, borderWidth: 1, borderColor: color,
                backgroundColor: VERTEX_HALO, alignItems: "center", justifyContent: "center",
              }}>
                <View style={{ position: "absolute", width: 8, height: 2, backgroundColor: color }} />
                <View style={{ position: "absolute", width: 2, height: 8, backgroundColor: color }} />
              </View>
            </Pressable>
          );
        }))}
      {onMovePolyPoint && polygons.map((poly) => poly.points.map((point, pointIndex) => (
        <MaskVertexHandle
          key={`${poly.id}-${pointIndex}`}
          poly={poly}
          pointIndex={pointIndex}
          point={point}
          sourcePoints={masks.find((mask) => mask.id === poly.id)?.points}
          frame={frame}
          active={drag?.maskId === poly.id && drag.pointIndex === pointIndex}
          hitStyle={around(point.x, point.y, VERTEX_HIT)}
          onDrag={setDrag}
          onCommit={onMovePolyPoint}
        />
      )))}
      {drag && dragged && (
        <DragHud
          at={dragged}
          frame={frame}
          pad={pad}
          text={`V${drag.pointIndex + 1} · ${drag.xPct.toFixed(1)}%, ${drag.yPct.toFixed(1)}%`}
        />
      )}
      {rectDrag && draggedRect && (
        <DragHud
          at={rectHandlePoints(draggedRect)[rectDrag.kind === "move" ? "center" : "corner"]}
          frame={frame}
          pad={pad}
          text={rectDrag.kind === "move"
            ? `#${draggedRect.index + 1} · X ${rectDrag.patch.x?.toFixed(1)}%, Y ${rectDrag.patch.y?.toFixed(1)}%`
            : `#${draggedRect.index + 1} · ${rectDrag.patch.width?.toFixed(1)}% × ${rectDrag.patch.height?.toFixed(1)}%`}
        />
      )}
    </View>
  );
}

function RectMaskHandle({ kind, rect, source, timeSec, frame, active, hitStyle, onDrag, onCommit }: {
  kind: RectDragKind;
  rect: MaskOverlayRect;
  /** The project's own mask; a new reference mid-drag cancels the drag. */
  source: ClipMask;
  timeSec: number;
  frame: FrameSize;
  active: boolean;
  hitStyle: ViewStyle;
  onDrag: (drag: RectDrag | null) => void;
  onCommit: (maskId: string, patch: Partial<MaskState>) => void;
}) {
  // Geometry at the grant: travel is always applied to this, never to the previewed values.
  const origin = useRef<MaskState | null>(null);
  const patchFor = (travel: Point): Partial<MaskState> | null => {
    const start = origin.current;
    if (!start) return null;
    return kind === "move"
      ? computeRectMaskMove(start, { dx: travel.x, dy: travel.y })
      : computeRectMaskResize(start, { dx: (travel.x * frame.width) / 100, dy: (travel.y * frame.height) / 100 },
        frame.width, frame.height);
  };
  const responder = useFrameDrag(frame, source, {
    onGrant: () => {
      origin.current = maskGeometryAt(source, timeSec);
      lightHaptic();
    },
    onDrag: (travel) => {
      const patch = patchFor(travel);
      if (patch) onDrag({ source, kind, patch, timeSec });
    },
    onCommit: (travel) => {
      const patch = patchFor(travel);
      const start = origin.current;
      if (!patch || !start) return;
      // An unchanged box must not add an undo step or a keyframe; neither must a full keyframe list.
      if (Object.entries(patch).every(([key, value]) => start[key as keyof MaskState] === value)) return;
      if (patchMaskGeometry(source, timeSec, patch, "drag-preview") === source) return;
      onCommit(source.id, patch);
    },
    onCancel: () => onDrag(null),
  }, timeSec);
  const color = rect.inverted ? MASK_OUTLINE.inverted : MASK_OUTLINE.normal;
  const size = (kind === "move" ? MOVE_RING : RESIZE_KNOB)[active ? "active" : "idle"];
  const round = kind === "move";
  return (
    <View
      {...responder}
      accessible
      accessibilityLabel={kind === "move"
        ? `マスク#${rect.index + 1} をドラッグして移動`
        : `マスク#${rect.index + 1} の右下をドラッグしてサイズ変更`}
      accessibilityHint="マスクパネルの数値ボタンでも調整できます"
      style={[hitStyle, active && { zIndex: 1 }]}
    >
      <View
        pointerEvents="none"
        style={{
          width: size + 4, height: size + 4, borderRadius: round ? (size + 4) / 2 : 3,
          backgroundColor: VERTEX_HALO, alignItems: "center", justifyContent: "center",
          transform: [{ rotate: `${rect.rotation ?? 0}deg` }],
        }}
      >
        <View style={{
          width: size, height: size, borderRadius: round ? size / 2 : 2, borderWidth: 3,
          borderColor: color, backgroundColor: round ? "transparent" : "#FFFFFF",
        }} />
      </View>
    </View>
  );
}

function MaskVertexHandle({ poly, pointIndex, point, sourcePoints, frame, active, hitStyle, onDrag, onCommit }: {
  poly: MaskOverlayPolygon;
  pointIndex: number;
  point: { x: number; y: number };
  /** The project's own points array; a new reference mid-drag cancels the drag. */
  sourcePoints: ClipMask["points"];
  frame: { width: number; height: number };
  active: boolean;
  hitStyle: object;
  onDrag: (drag: VertexDrag | null) => void;
  onCommit: (maskId: string, pointIndex: number, pos: { x: number; y: number }) => void;
}) {
  // Drag anchor (see `stepMaskVertexDrag`): 1:1 finger tracking without drift, re-anchored on a mid-drag frame resize.
  const gesture = useRef<{
    pageX: number; pageY: number; drag: MaskVertexDragState; startPoints: ClipMask["points"];
    pos: { x: number; y: number } | null;
  } | null>(null);
  // Forget a gesture whose points were replaced, so a redo cannot revive it.
  useEffect(() => {
    if (gesture.current && gesture.current.startPoints !== sourcePoints) gesture.current = null;
  }, [sourcePoints]);
  const preview = (pos: { x: number; y: number }, startPoints: ClipMask["points"]) =>
    onDrag({ maskId: poly.id, pointIndex, xPct: pos.x, yPct: pos.y, startPoints });
  const cancel = () => {
    gesture.current = null;
    onDrag(null);
  };
  const move = ({ nativeEvent: { pageX, pageY } }: GestureResponderEvent) => {
    const start = gesture.current;
    if (!start) return;
    if (start.startPoints !== sourcePoints) return cancel();
    const dx = pageX - start.pageX, dy = pageY - start.pageY;
    if (!start.pos && Math.hypot(dx, dy) < DRAG_SLOP) return;
    const step = stepMaskVertexDrag(start.drag, pageX, pageY, frame.width, frame.height);
    if (!step) return;
    const { pos } = step;
    start.drag = step.state;
    start.pos = pos;
    preview(pos, start.startPoints);
  };
  const commit = () => {
    const start = gesture.current;
    if (start?.pos && start.startPoints === sourcePoints) onCommit(poly.id, pointIndex, start.pos);
    cancel();
  };
  const size = active ? VERTEX_DOT.active : VERTEX_DOT.idle;
  return (
    <View
      accessible
      accessibilityLabel={`マスク#${poly.index + 1} 頂点${pointIndex + 1}をドラッグして移動`}
      accessibilityHint="マスクパネルの数値ボタンでも調整できます"
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={({ nativeEvent: { pageX, pageY } }) => {
        const actual = sourcePoints?.[pointIndex];
        if (!actual) return;
        // Clamped like the drawn vertex, so an out-of-range saved point moves from where it is shown.
        const startPct = { x: sanitizeMaskValue(actual.x, 100), y: sanitizeMaskValue(actual.y, 100) };
        gesture.current = {
          pageX, pageY, drag: beginMaskVertexDrag(startPct, pageX, pageY, frame.width, frame.height),
          startPoints: sourcePoints, pos: null,
        };
        preview(startPct, sourcePoints);
        lightHaptic();
      }}
      onResponderMove={move}
      onResponderRelease={() => {
        commit();
        lightHaptic();
      }}
      // The system took the touch away: discard, never commit.
      onResponderTerminate={cancel}
      style={[hitStyle, active && { zIndex: 1 }]}
    >
      <View
        pointerEvents="none"
        style={{
          width: size + 4, height: size + 4, borderRadius: (size + 4) / 2,
          backgroundColor: VERTEX_HALO, alignItems: "center", justifyContent: "center",
        }}
      >
        <View style={{
          width: size, height: size, borderRadius: size / 2, borderWidth: 3,
          borderColor: poly.inverted ? MASK_OUTLINE.inverted : MASK_OUTLINE.normal,
          backgroundColor: "#FFFFFF",
        }} />
      </View>
    </View>
  );
}

/** Unrevealed typewriter text keeps its layout space (no jumping) but draws nothing, shadow included. */
const HIDDEN_TEXT: TextStyle = { color: "transparent", textShadowColor: "transparent", textShadowRadius: 0 };

function OverlayBody({ overlay, timeSec, visibleCodePoints }: {
  overlay: TextOverlay;
  timeSec: number;
  visibleCodePoints: number | null;
}) {
  const highlight = overlay.wordHighlight?.enabled ? overlay.wordHighlight : undefined;
  if (!highlight) {
    if (visibleCodePoints === null) return <>{overlay.text}</>;
    const shown = sliceCodePoints(overlay.text, visibleCodePoints);
    return <>{shown}<Text style={HIDDEN_TEXT}>{overlay.text.slice(shown.length)}</Text></>;
  }

  const spans = tokenizeCaptionWords(overlay.text, overlay.startTime, overlay.endTime);
  const active = activeWordIndexAt(spans, timeSec);
  let remaining = visibleCodePoints;
  return (
    <>
      {spans.map((span, index) => {
        const shown = sliceCodePoints(span.text, remaining);
        const hidden = span.text.slice(shown.length);
        if (remaining !== null) remaining = Math.max(0, remaining - countGraphemes(span.text));
        const isActive = index === active && shown !== "";
        return (
          <Text
            key={index}
            style={isActive ? { color: highlight.activeColor, backgroundColor: highlight.activeBackgroundColor } : undefined}
          >
            {shown}
            {hidden !== "" && <Text style={HIDDEN_TEXT}>{hidden}</Text>}
          </Text>
        );
      })}
    </>
  );
}
