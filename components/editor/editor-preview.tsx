import { type Dispatch, type SetStateAction } from "react";
import { Image, Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent, type TextStyle } from "react-native";
import { VideoView, type VideoPlayer } from "expo-video";
import * as Haptics from "expo-haptics";
import Svg, { G, Ellipse, Polygon, Rect } from "react-native-svg";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { isCaptionOverlay, isTextOverlayVisibleAt } from "@/lib/auto-captions";
import { ASPECT_RATIO_PRESETS, FONT_FAMILIES, type ClipMask, type StickerOverlay, type TextOverlay, type VideoProject } from "@/lib/editor-context";
import { readableTextOn } from "@/lib/editor-layout";
import { computeMaskOverlayPolygons, computeMaskOverlayRects, type MaskOverlayRect } from "@/lib/mask-overlay";
import type { FrameImage } from "@/lib/preview/paused-frame";
import { activeWordIndexAt, countGraphemes, evaluateTextAnimation, sliceCodePoints, tokenizeCaptionWords } from "@/lib/text-animation";
import { FILTERS } from "./editor-options";
import { NativePreviewView } from "./native-preview-view";
import { editorStyles as styles, PREVIEW_ON_VIDEO } from "./editor-styles";

type EditorPreviewProps = {
  colors: ThemeColorPalette;
  aspectRatio: VideoProject["aspectRatio"];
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
  pausedImage: Pick<FrameImage, "uri"> | null | false;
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
  /** Position guide for the selected clip's masks, shown while the mask panel is open. */
  maskOverlay?: { timeSec: number; masks: readonly ClipMask[]; visible: boolean };
};

export function EditorPreview({
  colors, aspectRatio, previewSize, onLayout, previewScale, setPreviewScale,
  isLandscape, isFullscreenPreview, setIsFullscreenPreview, effectivePlayerState,
  player, isPlaying, togglePlay, pausedImage, selectedFilter, filterIntensity,
  textOverlays, currentPlaybackTime, selectedTextId, selectTextOverlay, updateSelectedText, textInput,
  textColor, textSize, textPosition, stickers, selectedStickerId, setSelectedStickerId, setStickers, minHeight,
  nativePreviewSessionId = null, maskOverlay,
}: EditorPreviewProps) {
  const nativeSurface = nativePreviewSessionId !== null;
  const filterOverlay = nativeSurface ? undefined : FILTERS.find((f) => f.id === selectedFilter);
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
        <View style={[styles.videoView, styles.videoHiddenState]}>
          <IconSymbol name="eye.slash" size={48} color={PREVIEW_ON_VIDEO.hiddenIcon} />
          <Text style={styles.videoHiddenText}>ビデオ非表示</Text>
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
      {pausedImage && !nativeSurface && (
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
      {/* Filter overlay */}
      {filterOverlay && filterOverlay.color !== "transparent" && (
        <View
          style={[
            styles.filterOverlay,
            { backgroundColor: filterOverlay.color, opacity: filterIntensity / 100 },
          ]}
          pointerEvents="none"
        />
      )}
      {/* Text overlays - free positioned, draggable. Percentages are relative to the video frame
          (not the letterboxed container) to match native export. */}
      <View pointerEvents="box-none" style={videoFrame ?? StyleSheet.absoluteFill}>
        {textOverlays.filter((overlay) => isTextOverlayVisibleAt(overlay, currentPlaybackTime)).map((overlay) => {
          const motion = evaluateTextAnimation(overlay, currentPlaybackTime);
          return (
          <View
            key={overlay.id}
            onStartShouldSetResponder={() => true}
            onMoveShouldSetResponder={() => true}
            onResponderGrant={() => selectTextOverlay(overlay)}
            onResponderMove={(evt) => {
              const { locationX, locationY } = evt.nativeEvent;
              // Move relative to touch delta
              const dx = (locationX - 20) * 0.3;
              const dy = (locationY - 20) * 0.3;
              const newX = Math.max(0, Math.min(100, overlay.x + dx));
              const newY = Math.max(0, Math.min(100, overlay.y + dy));
              updateSelectedText({ x: Math.round(newX * 10) / 10, y: Math.round(newY * 10) / 10 });
            }}
            onResponderRelease={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={[
              styles.freeTextOverlay,
              {
                left: `${overlay.x}%`,
                top: `${overlay.y}%`,
                opacity: motion.opacity,
                transform: [
                  { translateX: motion.translateX },
                  { translateY: motion.translateY },
                  { scale: motion.scale },
                  { rotate: `${overlay.rotation + motion.rotationDeg}deg` },
                ],
              },
              isCaptionOverlay(overlay) && { maxWidth: `${100 - overlay.x}%` },
              overlay.background && {
                backgroundColor: overlay.background.color + Math.round(overlay.background.opacity * 255).toString(16).padStart(2, "0"),
                paddingHorizontal: overlay.background.paddingH,
                paddingVertical: overlay.background.paddingV,
                borderRadius: overlay.background.borderRadius,
              },
              selectedTextId === overlay.id && {
                borderWidth: 1,
                borderColor: colors.primary,
                borderStyle: "dashed" as any,
              },
            ]}
          >
            <Text
              style={[
                styles.textOverlay,
                {
                  color: overlay.color,
                  fontSize: overlay.fontSize,
                  fontWeight: overlay.bold ? "bold" : "normal",
                  fontStyle: overlay.italic ? "italic" : "normal",
                  textAlign: overlay.alignment ?? "center",
                  letterSpacing: overlay.letterSpacing ?? 0,
                  lineHeight: overlay.lineHeight ? overlay.fontSize * overlay.lineHeight : undefined,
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
          </View>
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
      {/* Sticker overlays */}
      {stickers.map((stk) => (
        <View
          key={stk.id}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderGrant={() => setSelectedStickerId(stk.id)}
          onResponderMove={(evt) => {
            const { locationX, locationY } = evt.nativeEvent;
            const dx = (locationX - 20) * 0.3;
            const dy = (locationY - 20) * 0.3;
            setStickers((prev) => prev.map((s) =>
              s.id === stk.id ? { ...s, x: Math.max(0, Math.min(100, s.x + dx)), y: Math.max(0, Math.min(100, s.y + dy)) } : s
            ));
          }}
          style={[
            styles.freeTextOverlay,
            {
              left: `${stk.x}%`,
              top: `${stk.y}%`,
              transform: [{ scale: stk.scale }, { rotate: `${stk.rotation}deg` }],
            },
            selectedStickerId === stk.id && { borderWidth: 1, borderColor: colors.primary, borderStyle: "dashed" as any },
          ]}
        >
          <Text style={{ fontSize: 36 }}>{stk.emoji}</Text>
        </View>
      ))}
      {!isFullscreenPreview && maskOverlay?.visible && overlayBounds && (
        <MaskFrameOverlay timeSec={maskOverlay.timeSec} masks={maskOverlay.masks} frame={overlayBounds} />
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
      {/* Fullscreen toggle button */}
      <Pressable
        onPress={() => {
          setIsFullscreenPreview((prev) => !prev);
          if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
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
    </View>
  );
}

const MASK_OUTLINE = { normal: "#00E5FF", inverted: "#FF6B6B" } as const;
/** Dark underlay so the dashed outline stays visible on bright footage. */
const MASK_HALO = "rgba(0,0,0,0.6)";
const MASK_BADGE = { width: 56, height: 18 } as const;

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

function MaskFrameOverlay({ masks, frame, timeSec }: {
  timeSec: number;
  masks: readonly ClipMask[];
  frame: { left: number; top: number; width: number; height: number };
}) {
  const rects = computeMaskOverlayRects(masks, frame.width, frame.height, timeSec);
  const polygons = computeMaskOverlayPolygons(masks, frame.width, frame.height);
  const badges = [...rects, ...polygons.map((poly) => ({
    ...poly, left: Math.min(...poly.points.map((p) => p.x)), top: Math.min(...poly.points.map((p) => p.y)),
  }))].sort((a, b) => a.index - b.index);
  const svgPoints = (points: { x: number; y: number }[]) => points.map(({ x, y }) => `${x},${y}`).join(" ");
  // Inset by half the stroke so a full-frame mask keeps its whole outline.
  const edge = { x: 1, y: 1 };
  return (
    <View
      testID="mask-overlay"
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", left: frame.left, top: frame.top, width: frame.width, height: frame.height, overflow: "hidden" }}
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
