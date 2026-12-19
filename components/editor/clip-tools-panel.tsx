import { Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { ChromaKeyControls } from "@/components/editor/mask-fx-panels";
import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { isCompoundClip } from "@/lib/compound-clips";
import { isClipDisabled } from "@/lib/clip-disable";
import { BLEND_MODE_LABELS, type TimelineTrack } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

/** Subset of the editor screen's stylesheet used by the clip tools panel. */
type ClipToolsPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  effectRow: ViewStyle;
  subLabel: TextStyle;
  miniChip: ViewStyle;
  animChip: ViewStyle;
  sliderRow: ViewStyle;
  sliderLabel: TextStyle;
  sliderTrack: ViewStyle;
  sliderFill: ViewStyle;
  fineBtn: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type ClipToolsPanelProps = {
  colors: ThemeColorPalette;
  styles: ClipToolsPanelStyles;
  onApply: () => void;
  attributes: { copy: () => void; paste?: () => void };
  isLocked?: boolean;
  onToggleClipDisabled?: () => void;
  selectedClipId: string | null;
  /** Looked up by the editor render; undefined when the selected ID matches no clip. */
  clip: TimelineTrack["clips"][0] | undefined;
  currentPlaybackTime: number;
  updateSelectedClip: (updates: Partial<TimelineTrack["clips"][0]>) => void;
};

/** Reverse, freeze frame, chroma key, blend mode, stabilization, flip and crop controls. */
export function ClipToolsPanel({
  colors,
  styles,
  onApply,
  attributes,
  isLocked,
  onToggleClipDisabled,
  selectedClipId,
  clip,
  currentPlaybackTime,
  updateSelectedClip,
}: ClipToolsPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  if (!selectedClipId) {
    return (
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>クリップツール</Text>
        <Text style={{ color: colors.muted, fontSize: 13, textAlign: "center", marginTop: 16 }}>
          クリップを選択してください
        </Text>
      </View>
    );
  }

  if (!clip) return null;
  const toggleLabel = isClipDisabled(clip) ? "クリップ有効化" : "クリップ無効化";
  const unavailable = !!isLocked || !onToggleClipDisabled;
  const toggleButton = (
    <Pressable
      testID="clip-toggle-disable"
      accessibilityRole="button"
      accessibilityState={{ disabled: unavailable }}
      disabled={unavailable}
      onPress={onToggleClipDisabled}
      style={({ pressed }) => [styles.effectRow, {
        minHeight: 48, marginBottom: 12, borderColor: colors.border,
        backgroundColor: pressed ? colors.border : colors.surface,
      }]}
    >
      <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>
        {toggleLabel}
      </Text>
      {isLocked && <Text style={{ color: colors.foreground, fontSize: 12 }}>トラックをロック中</Text>}
    </Pressable>
  );
  if (isCompoundClip(clip)) {
    return (
      <View style={styles.panelInner}>
        {toggleButton}
        <Text style={{ color: colors.foreground }}>その他の設定を変更するには、複合クリップを展開してください。</Text>
      </View>
    );
  }

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>クリップツール</Text>

        {toggleButton}

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
          {([
            ["属性をコピー", "doc.on.doc", attributes.copy],
            ["属性をペースト…", "doc.on.clipboard", attributes.paste],
          ] as const).map(([label, icon, action]) => (
            <Pressable key={label} accessibilityRole="button" accessibilityLabel={label}
              accessibilityState={{ disabled: !action }} disabled={!action} onPress={action}
              style={({ pressed }) => [styles.effectRow, {
                minHeight: 44, flexGrow: 1, gap: 6, justifyContent: "center",
                borderColor: colors.border, opacity: !action ? 0.45 : pressed ? 0.7 : 1,
              }]}>
              <IconSymbol name={icon} size={17} color={accent} />
              <Text style={{ color: colors.foreground, fontSize: 13, flexShrink: 1 }}>{label}</Text>
            </Pressable>
          ))}
        </View>
        {/* Reverse */}
        <Pressable
          onPress={() => {
            updateSelectedClip({ isReversed: !clip.isReversed });
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [
            styles.effectRow,
            { borderColor: clip.isReversed ? colors.primary : colors.border, backgroundColor: clip.isReversed ? `${colors.primary}10` : "transparent" },
            pressed && { opacity: 0.7 },
          ]}
        >
          <IconSymbol name="arrow.uturn.backward" size={20} color={clip.isReversed ? accent : colors.muted} />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: clip.isReversed ? accent : colors.foreground, fontSize: 14, fontWeight: "600" }}>逆再生</Text>
            <Text style={{ color: colors.muted, fontSize: 11 }}>クリップを反転再生</Text>
          </View>
          <Text style={{ color: clip.isReversed ? accent : colors.muted, fontSize: 12, fontWeight: "600" }}>
            {clip.isReversed ? "ON" : "OFF"}
          </Text>
        </Pressable>

        {/* Stabilization */}
        <Pressable
          onPress={() => {
            updateSelectedClip({ isStabilized: !clip.isStabilized });
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [
            styles.effectRow,
            { borderColor: clip.isStabilized ? colors.primary : colors.border, backgroundColor: clip.isStabilized ? `${colors.primary}10` : "transparent", marginTop: 8 },
            pressed && { opacity: 0.7 },
          ]}
        >
          <IconSymbol name="hand.raised" size={20} color={clip.isStabilized ? accent : colors.muted} />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: clip.isStabilized ? accent : colors.foreground, fontSize: 14, fontWeight: "600" }}>手ブレ補正</Text>
            <Text style={{ color: colors.muted, fontSize: 11 }}>映像を安定化</Text>
          </View>
          <Text style={{ color: clip.isStabilized ? accent : colors.muted, fontSize: 12, fontWeight: "600" }}>
            {clip.isStabilized ? "ON" : "OFF"}
          </Text>
        </Pressable>

        {/* Flip */}
        <Text style={[styles.subLabel, { color: colors.muted, marginTop: 12 }]}>反転</Text>
        <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
          <Pressable
            onPress={() => {
              updateSelectedClip({ isFlippedH: !clip.isFlippedH });
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.miniChip,
              { backgroundColor: clip.isFlippedH ? colors.primary : colors.border, flex: 1, alignItems: "center" as const, paddingVertical: 10 },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text style={{ color: clip.isFlippedH ? readableTextOn(colors.primary) : colors.muted, fontWeight: "600", fontSize: 13 }}>↔ 左右反転</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              updateSelectedClip({ isFlippedV: !clip.isFlippedV });
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.miniChip,
              { backgroundColor: clip.isFlippedV ? colors.primary : colors.border, flex: 1, alignItems: "center" as const, paddingVertical: 10 },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text style={{ color: clip.isFlippedV ? readableTextOn(colors.primary) : colors.muted, fontWeight: "600", fontSize: 13 }}>↕ 上下反転</Text>
          </Pressable>
        </View>

        {/* Freeze Frame */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>フリーズフレーム</Text>
        <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
          <Pressable
            onPress={() => {
              const relTime = Math.max(0, currentPlaybackTime - clip.timelineOffset);
              updateSelectedClip({ freezeFrameAt: clip.freezeFrameAt !== undefined ? undefined : relTime });
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            }}
            style={({ pressed }) => [
              styles.effectRow,
              { flex: 1, borderColor: clip.freezeFrameAt !== undefined ? colors.warning : colors.border, backgroundColor: clip.freezeFrameAt !== undefined ? `${colors.warning}10` : "transparent" },
              pressed && { opacity: 0.7 },
            ]}
          >
            <IconSymbol name="pause.circle" size={20} color={clip.freezeFrameAt !== undefined ? colors.warning : colors.muted} />
            <View style={{ flex: 1, marginLeft: 10 }}>
              <Text style={{ color: clip.freezeFrameAt !== undefined ? colors.warning : colors.foreground, fontSize: 14, fontWeight: "600" }}>
                {clip.freezeFrameAt !== undefined ? `${clip.freezeFrameAt.toFixed(1)}s で静止` : "現在位置で静止画挿入"}
              </Text>
            </View>
          </Pressable>
        </View>

        {/* Blend Mode */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>ブレンドモード</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
          <View style={{ flexDirection: "row", gap: 6 }}>
            {BLEND_MODE_LABELS.map(({ mode, label }) => {
              const isActive = (clip.blendMode ?? "normal") === mode;
              return (
                <Pressable
                  key={mode}
                  onPress={() => {
                    updateSelectedClip({ blendMode: mode === "normal" ? undefined : mode });
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  }}
                  style={({ pressed }) => [
                    styles.animChip,
                    { borderColor: isActive ? colors.primary : colors.border, backgroundColor: isActive ? `${colors.primary}15` : "transparent" },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={{ color: isActive ? accent : colors.foreground, fontSize: 11, fontWeight: isActive ? "600" : "400" }}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        <ChromaKeyControls
          colors={colors}
          settings={clip.chromaKey}
          onChange={(chromaKey) => updateSelectedClip({ chromaKey })}
          showAdditionalPresets
        />

        {/* Crop */}
        <Text style={[styles.subLabel, { color: colors.muted, marginTop: 4 }]}>クロップ</Text>
        {(["top", "right", "bottom", "left"] as const).map((side) => {
          const labels: Record<string, string> = { top: "上", right: "右", bottom: "下", left: "左" };
          const value = clip.crop?.[side] ?? 0;
          return (
            <View key={side} style={styles.sliderRow}>
              <Text style={[styles.sliderLabel, { color: colors.muted }]}>{labels[side]}</Text>
              <Pressable onPress={() => updateSelectedClip({ crop: { ...(clip.crop ?? { top: 0, right: 0, bottom: 0, left: 0 }), [side]: Math.max(0, value - 1) } })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
              </Pressable>
              <View style={styles.sliderTrack}>
                <View style={[styles.sliderFill, { width: `${value}%`, backgroundColor: colors.primary }]} />
              </View>
              <Pressable onPress={() => updateSelectedClip({ crop: { ...(clip.crop ?? { top: 0, right: 0, bottom: 0, left: 0 }), [side]: Math.min(45, value + 1) } })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
              </Pressable>
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", width: 36, textAlign: "center" }}>{value}%</Text>
            </View>
          );
        })}

        <Pressable
          onPress={onApply}
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.primary, marginTop: 12 },
            pressed && { opacity: 0.9, transform: [{ scale: 0.97 }] },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
