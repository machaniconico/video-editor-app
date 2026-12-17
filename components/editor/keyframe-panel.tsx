import { useState, type Dispatch, type SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { KEYFRAME_PROPERTY_LABELS, type Keyframe, type KeyframeProperty, type TimelineTrack } from "@/lib/editor-context";
import { EasingCurveGraph, type EasingCurveValue } from "@/components/editor/easing-curve-graph";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { findEasingCurvePreset } from "@/lib/keyframes";
import { KeyframeTimelineLane } from "@/components/editor/keyframe-timeline-lane";
import { clipTimelineDuration } from "@/lib/direct-keyframe-edit";
import { sanitizeClipTiming } from "@/lib/timeline-seek";

/** Subset of the editor screen's stylesheet used by the keyframe panel. */
type KeyframePanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  transitionGrid: ViewStyle;
  transitionItem: ViewStyle;
  transitionDurations: ViewStyle;
  durationChip: ViewStyle;
  keyframeBadge: ViewStyle;
  keyframeRow: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type KeyframePanelProps = {
  colors: ThemeColorPalette;
  styles: KeyframePanelStyles;
  selectedClipId: string | null;
  /** Looked up by the editor render; undefined when the selected ID matches no clip. */
  clip: TimelineTrack["clips"][0] | undefined;
  currentPlaybackTime: number;
  activeKeyframeProperty: KeyframeProperty;
  setActiveKeyframeProperty: Dispatch<SetStateAction<KeyframeProperty>>;
  keyframeEasing: Keyframe["easing"];
  setKeyframeEasing: Dispatch<SetStateAction<Keyframe["easing"]>>;
  keyframeBezier: [number, number, number, number];
  setKeyframeBezier: Dispatch<SetStateAction<[number, number, number, number]>>;
  addKeyframe: (property: KeyframeProperty, time: number, value: number) => void;
  removeKeyframe: (kfId: string) => void;
  updateClipKeyframes: (newKeyframes: Keyframe[]) => void;
};

export function KeyframePanel({
  colors,
  styles,
  selectedClipId,
  clip,
  currentPlaybackTime,
  activeKeyframeProperty,
  setActiveKeyframeProperty,
  keyframeEasing,
  setKeyframeEasing,
  keyframeBezier,
  setKeyframeBezier,
  addKeyframe,
  removeKeyframe,
  updateClipKeyframes,
}: KeyframePanelProps) {
  const [editingKeyframeId, setEditingKeyframeId] = useState<string | null>(null);
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  if (!selectedClipId) {
    return (
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>キーフレーム</Text>
        <Text style={{ color: colors.muted, fontSize: 13, textAlign: "center", marginTop: 16 }}>
          クリップを選択してからキーフレームを設定してください
        </Text>
      </View>
    );
  }

  if (!clip) return null;

  const keyframes = clip.keyframes ?? [];
  const propertyKeyframes = keyframes.filter((kf) => kf.property === activeKeyframeProperty);
  const propConfig = KEYFRAME_PROPERTY_LABELS[activeKeyframeProperty];
  const timing = sanitizeClipTiming(clip);
  const clipDuration = clipTimelineDuration(clip);
  // Edit the picked keyframe's curve, or (nothing picked) the curve new keyframes will get.
  const editingKeyframe = propertyKeyframes.find((kf) => kf.id === editingKeyframeId);
  const curveEasing = editingKeyframe ? editingKeyframe.easing : keyframeEasing;
  const curveBezier = editingKeyframe ? editingKeyframe.bezier : keyframeBezier;

  const applyCurve = ({ easing, bezier }: EasingCurveValue) => {
    if (editingKeyframe) {
      updateClipKeyframes(
        keyframes.map((kf) => {
          if (kf.id !== editingKeyframe.id) return kf;
          const { bezier: _previous, ...rest } = kf;
          return bezier ? { ...rest, easing, bezier } : { ...rest, easing };
        }),
      );
      return;
    }
    setKeyframeEasing(easing);
    if (bezier) setKeyframeBezier(bezier);
  };

  return (
    <ScrollView style={styles.panelInner} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <Text style={[styles.panelTitle, { color: colors.foreground }]}>キーフレーム</Text>

      {/* Property selector */}
      <View style={styles.transitionGrid}>
        {(Object.keys(KEYFRAME_PROPERTY_LABELS) as KeyframeProperty[]).map((prop) => {
          const config = KEYFRAME_PROPERTY_LABELS[prop];
          const isActive = activeKeyframeProperty === prop;
          const count = keyframes.filter((kf) => kf.property === prop).length;
          return (
            <Pressable
              key={prop}
              onPress={() => setActiveKeyframeProperty(prop)}
              style={({ pressed }) => [
                styles.transitionItem,
                {
                  backgroundColor: isActive ? `${colors.primary}25` : `${colors.muted}15`,
                  borderColor: isActive ? colors.primary : "transparent",
                },
                pressed && { opacity: 0.7 },
              ]}
            >
              <IconSymbol name={config.icon as any} size={20} color={isActive ? accent : colors.muted} />
              <Text style={{ fontSize: 9, marginTop: 2, color: isActive ? accent : colors.foreground, fontWeight: isActive ? "600" : "400" }} numberOfLines={1}>
                {config.label}
              </Text>
              {count > 0 && (
                <View style={[styles.keyframeBadge, { backgroundColor: colors.primary }]}>
                  <Text style={{ fontSize: 8, color: readableTextOn(colors.primary), fontWeight: "700" }}>{count}</Text>
                </View>
              )}
            </Pressable>
          );
        })}
      </View>

      <KeyframeTimelineLane
        colors={colors}
        clipId={clip.id}
        property={activeKeyframeProperty}
        keyframes={keyframes}
        duration={clipDuration}
        playhead={currentPlaybackTime - timing.timelineOffset}
        selectedId={editingKeyframe?.id ?? null}
        onSelect={setEditingKeyframeId}
        onAdd={(time, value) => {
          setEditingKeyframeId(null);
          addKeyframe(activeKeyframeProperty, time, value);
        }}
        onCommit={updateClipKeyframes}
      />

      {/* Easing curve editor */}
      <View style={{ flexDirection: "row", alignItems: "center", marginTop: 14, marginBottom: 6, minHeight: 44 }}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {editingKeyframe ? `キーフレーム ${editingKeyframe.time.toFixed(1)}s のカーブ` : "イージング（新規キーフレーム）"}
          </Text>
          {editingKeyframe && (
            <Text style={{ color: colors.muted, fontSize: 11 }}>直前のキーフレームからの動きに適用されます</Text>
          )}
        </View>
        {editingKeyframe && (
          <Pressable
            onPress={() => setEditingKeyframeId(null)}
            accessibilityRole="button"
            accessibilityLabel="キーフレームの選択を解除"
            style={({ pressed }) => [{ minHeight: 44, minWidth: 44, justifyContent: "center", paddingHorizontal: 8 }, pressed && { opacity: 0.6 }]}
          >
            <Text style={{ color: accent, fontSize: 12, fontWeight: "600" }}>選択解除</Text>
          </Pressable>
        )}
      </View>
      <EasingCurveGraph colors={colors} easing={curveEasing} bezier={curveBezier} onChange={applyCurve} />

      {/* Add keyframe at current time */}
      <Pressable
        onPress={() => {
          const relativeTime = Math.max(0, Math.min(currentPlaybackTime - clip.timelineOffset, clipDuration));
          addKeyframe(activeKeyframeProperty, relativeTime, propConfig.defaultValue);
        }}
        style={({ pressed }) => [
          styles.applyBtn,
          { backgroundColor: colors.primary, marginTop: 14 },
          pressed && { opacity: 0.8 },
        ]}
      >
        <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>
          現在位置にキーフレーム追加 ({propConfig.label})
        </Text>
      </Pressable>

      {/* Existing keyframes list */}
      {propertyKeyframes.length > 0 && (
        <View style={{ marginTop: 14 }}>
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", marginBottom: 8 }}>
            {propConfig.label}のキーフレーム ({propertyKeyframes.length})
          </Text>
          {propertyKeyframes
            .sort((a, b) => a.time - b.time)
            .map((kf) => {
              const isEditing = kf.id === editingKeyframe?.id;
              const curveName = findEasingCurvePreset(kf.easing, kf.bezier)?.label ?? "カスタム";
              return (
                <View
                  key={kf.id}
                  style={[
                    styles.keyframeRow,
                    { borderColor: isEditing ? colors.primary : colors.border, minHeight: 44 },
                  ]}
                >
                  <Pressable
                    onPress={() => setEditingKeyframeId(isEditing ? null : kf.id)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isEditing }}
                    accessibilityLabel={`${kf.time.toFixed(1)}秒 ${kf.value}${propConfig.unit} カーブ ${curveName}を編集`}
                    style={({ pressed }) => [{ flex: 1, minHeight: 44, justifyContent: "center" }, pressed && { opacity: 0.7 }]}
                  >
                    <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                      {kf.time.toFixed(1)}s → {kf.value}{propConfig.unit}
                    </Text>
                    <Text style={{ color: isEditing ? accent : colors.muted, fontSize: 11 }}>
                      {curveName}{isEditing ? "（編集中）" : ""}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      if (isEditing) setEditingKeyframeId(null);
                      removeKeyframe(kf.id);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`${kf.time.toFixed(1)}秒のキーフレームを削除`}
                    style={({ pressed }) => [{ minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" }, pressed && { opacity: 0.6 }]}
                  >
                    <IconSymbol name="trash" size={16} color={colors.error} />
                  </Pressable>
                </View>
              );
            })}
        </View>
      )}

      {/* Quick presets */}
      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", marginTop: 14, marginBottom: 8 }}>
        プリセット
      </Text>
      <View style={styles.transitionDurations}>
        <Pressable
          onPress={() => {
            // Fade in: opacity 0 -> 100
            updateClipKeyframes([
              ...keyframes.filter((kf) => kf.property !== "opacity"),
              { id: `kf_${Date.now()}_1`, time: 0, property: "opacity", value: 0, easing: "ease-out" },
              { id: `kf_${Date.now()}_2`, time: Math.min(1, clipDuration), property: "opacity", value: 100, easing: "ease-out" },
            ]);
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [styles.durationChip, { backgroundColor: `${colors.muted}20` }, pressed && { opacity: 0.7 }]}
        >
          <Text style={{ fontSize: 11, color: colors.foreground }}>フェードイン</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            // Fade out: opacity 100 -> 0
            updateClipKeyframes([
              ...keyframes.filter((kf) => kf.property !== "opacity"),
              { id: `kf_${Date.now()}_1`, time: Math.max(0, clipDuration - 1), property: "opacity", value: 100, easing: "ease-in" },
              { id: `kf_${Date.now()}_2`, time: clipDuration, property: "opacity", value: 0, easing: "ease-in" },
            ]);
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [styles.durationChip, { backgroundColor: `${colors.muted}20` }, pressed && { opacity: 0.7 }]}
        >
          <Text style={{ fontSize: 11, color: colors.foreground }}>フェードアウト</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            // Zoom in: scale 50 -> 100
            updateClipKeyframes([
              ...keyframes.filter((kf) => kf.property !== "scale"),
              { id: `kf_${Date.now()}_1`, time: 0, property: "scale", value: 50, easing: "ease-out" },
              { id: `kf_${Date.now()}_2`, time: clipDuration, property: "scale", value: 100, easing: "ease-out" },
            ]);
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [styles.durationChip, { backgroundColor: `${colors.muted}20` }, pressed && { opacity: 0.7 }]}
        >
          <Text style={{ fontSize: 11, color: colors.foreground }}>ズームイン</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            // Slide in from left: x -100 -> 0
            updateClipKeyframes([
              ...keyframes.filter((kf) => kf.property !== "x"),
              { id: `kf_${Date.now()}_1`, time: 0, property: "x", value: -100, easing: "ease-out" },
              { id: `kf_${Date.now()}_2`, time: Math.min(0.5, clipDuration), property: "x", value: 0, easing: "ease-out" },
            ]);
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [styles.durationChip, { backgroundColor: `${colors.muted}20` }, pressed && { opacity: 0.7 }]}
        >
          <Text style={{ fontSize: 11, color: colors.foreground }}>スライドイン</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            // Spin: rotation 0 -> 360
            updateClipKeyframes([
              ...keyframes.filter((kf) => kf.property !== "rotation"),
              { id: `kf_${Date.now()}_1`, time: 0, property: "rotation", value: 0, easing: "linear" },
              { id: `kf_${Date.now()}_2`, time: clipDuration, property: "rotation", value: 360, easing: "linear" },
            ]);
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [styles.durationChip, { backgroundColor: `${colors.muted}20` }, pressed && { opacity: 0.7 }]}
        >
          <Text style={{ fontSize: 11, color: colors.foreground }}>回転</Text>
        </Pressable>
      </View>

      {/* Clear all keyframes */}
      {keyframes.length > 0 && (
        <Pressable
          onPress={() => {
            updateClipKeyframes([]);
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          }}
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.error, marginTop: 14 },
            pressed && { opacity: 0.8 },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.error) }]}>全キーフレームをクリア</Text>
        </Pressable>
      )}
    </ScrollView>
  );
}
