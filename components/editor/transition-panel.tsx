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
  setTracks: Dispatch<SetStateAction<TimelineTrack[]>>;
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
  setTracks,
  applyTransitionToSelectedClip,
}: TransitionPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  if (!selectedClipId) {
    return (
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>トランジション</Text>
        <Text style={{ color: colors.muted, fontSize: 13, textAlign: "center", marginTop: 16 }}>
          クリップを選択してからトランジションを設定してください
        </Text>
      </View>
    );
  }

  // Current transition of the selected clip
  const currentType = selectedClip?.transition?.type ?? "none";

  return (
    <ScrollView style={styles.panelInner} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <Text style={[styles.panelTitle, { color: colors.foreground }]}>トランジション</Text>

      {/* Transition type grid */}
      <View style={styles.transitionGrid}>
        {TRANSITION_PRESETS.map((preset) => {
          const isActive = currentType === preset.type;
          return (
            <Pressable
              key={preset.type}
              onPress={() => {
                setSelectedTransition(preset.type);
                applyTransitionToSelectedClip(preset.type, transitionDuration);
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
                  applyTransitionToSelectedClip(currentType, d);
                }}
                style={({ pressed }) => [
                  styles.durationChip,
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

      {/* Apply to all button */}
      {currentType !== "none" && (
        <Pressable
          onPress={() => {
            setTracks((prev) => prev.map((track) => ({
              ...track,
              clips: track.clips.map((clip, idx) =>
                idx === 0 ? clip : { ...clip, transition: { type: currentType, duration: transitionDuration } }
              ),
            })));
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          }}
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.primary },
            pressed && { opacity: 0.8 },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>全クリップに適用</Text>
        </Pressable>
      )}
    </ScrollView>
  );
}
