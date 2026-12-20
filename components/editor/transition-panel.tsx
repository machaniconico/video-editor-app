import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { TRANSITION_PRESETS, type TimelineTrack, type TransitionType } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

/** Subset of the editor screen's stylesheet used by the transition panel. */
type TransitionPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  transitionGrid: ViewStyle;
  transitionItem: ViewStyle;
  transitionDurations: ViewStyle;
  durationChip: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type TransitionPanelProps = {
  colors: ThemeColorPalette;
  styles: TransitionPanelStyles;
  selectedClipId: string | null;
  /** Looked up by the editor render; undefined when the selected ID matches no clip. */
  selectedClip: TimelineTrack["clips"][0] | undefined;
  transitionDuration: number;
  setSelectedTransition: Dispatch<SetStateAction<TransitionType>>;
  setTransitionDuration: Dispatch<SetStateAction<number>>;
  batchType: TransitionType;
  activeTransitionCount: number;
  onApplyToAll: (type: TransitionType, duration: number) => void;
  onClearAll: () => void;
  applyTransitionToSelectedClip: (type: TransitionType, duration: number) => void;
};

export function TransitionPanel({
  colors,
  styles,
  selectedClipId,
  selectedClip,
  transitionDuration,
  setSelectedTransition,
  setTransitionDuration,
  batchType, activeTransitionCount, onApplyToAll, onClearAll,
  applyTransitionToSelectedClip,
}: TransitionPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const currentType = selectedClipId ? selectedClip?.transition?.type ?? "none" : batchType;

  return (
    <ScrollView style={styles.panelInner} contentContainerStyle={{ paddingBottom: 24 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <Text style={[styles.panelTitle, { color: colors.foreground }]}>トランジション</Text>

      {!selectedClipId && (
        <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}>
          全カット点に適用する種類と長さを選んでください。
        </Text>
      )}
      <View style={styles.transitionGrid}>
        {TRANSITION_PRESETS.map((preset) => {
          if (!selectedClipId && preset.type === "none") return null;
          const isActive = currentType === preset.type;
          return (
            <Pressable
              key={preset.type}
              accessibilityRole="button"
              accessibilityState={{ selected: isActive }}
              onPress={() => {
                setSelectedTransition(preset.type);
                if (selectedClipId) applyTransitionToSelectedClip(preset.type, transitionDuration);
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.transitionItem,
                {
                  backgroundColor: isActive ? `${colors.primary}25` : `${colors.muted}15`,
                  borderColor: isActive ? colors.primary : "transparent",
                },
                pressed && { opacity: 0.7 },
              ]}
            >
              <IconSymbol
                name={preset.icon as any}
                size={22}
                color={isActive ? accent : colors.muted}
              />
              <Text
                style={{
                  fontSize: 10,
                  marginTop: 4,
                  color: isActive ? accent : colors.foreground,
                  fontWeight: isActive ? "600" : "400",
                }}
                numberOfLines={1}
              >
                {preset.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Duration control */}
      {currentType !== "none" && (
        <View style={{ marginTop: 16 }}>
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", marginBottom: 8 }}>
            長さ: {transitionDuration.toFixed(1)}秒
          </Text>
          <View style={styles.transitionDurations}>
            {[0.2, 0.3, 0.5, 0.8, 1.0, 1.5, 2.0].map((d) => (
              <Pressable
                key={d}
                onPress={() => {
                  setTransitionDuration(d);
                  if (selectedClipId) applyTransitionToSelectedClip(currentType, d);
                }}
                style={({ pressed }) => [
                  styles.durationChip, { minWidth: 44, alignItems: "center" },
                  {
                    backgroundColor: transitionDuration === d ? colors.primary : `${colors.muted}20`,
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    color: transitionDuration === d ? readableTextOn(colors.primary) : colors.foreground,
                    fontWeight: transitionDuration === d ? "600" : "400",
                  }}
                >
                  {d}s
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      )}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
        {currentType !== "none" && (
          <Pressable
            accessibilityRole="button"
            onPress={() => onApplyToAll(currentType, transitionDuration)}
            style={({ pressed }) => [
              styles.applyBtn,
              { flexGrow: 1, paddingHorizontal: 12, backgroundColor: colors.primary },
              pressed && { opacity: 0.8 },
            ]}
          >
            <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>全カット点に適用</Text>
          </Pressable>
        )}
        {activeTransitionCount > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`トランジションをすべて解除（全${activeTransitionCount}件、ロック中を除く）`}
            onPress={onClearAll}
            style={({ pressed }) => [
              styles.applyBtn,
              { paddingHorizontal: 12, borderWidth: 1, borderColor: colors.muted },
              pressed && { backgroundColor: `${colors.muted}25` },
            ]}
          >
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>すべて解除</Text>
          </Pressable>
        )}
      </View>
    </ScrollView>
  );
}
