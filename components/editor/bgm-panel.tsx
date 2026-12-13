import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, Platform, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

const BGM_CATEGORIES = ["すべて", "ポップ", "チル", "エピック", "アコースティック"];

/** Subset of the editor screen's stylesheet used by the BGM panel. */
type BgmPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  categoryChip: ViewStyle;
  bgmItem: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type BgmPanelProps = {
  colors: ThemeColorPalette;
  styles: BgmPanelStyles;
  onApply: () => void;
  /** Owned by the editor screen, which also resolves the selected id on Apply. */
  bgmTracks: { id: string; title: string; category: string; duration: number }[];
  selectedBgmCategory: string;
  setSelectedBgmCategory: Dispatch<SetStateAction<string>>;
  selectedBgm: string | null;
  setSelectedBgm: Dispatch<SetStateAction<string | null>>;
};

export function BgmPanel({ colors, styles, onApply, bgmTracks, selectedBgmCategory, setSelectedBgmCategory, selectedBgm, setSelectedBgm }: BgmPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const filteredBgm =
    selectedBgmCategory === "すべて"
      ? bgmTracks
      : bgmTracks.filter((t) => t.category === selectedBgmCategory);

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
    <View style={styles.panelInner}>
      <Text style={[styles.panelTitle, { color: colors.foreground }]}>BGM</Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ marginBottom: 8 }}
      >
        {BGM_CATEGORIES.map((cat) => (
          <Pressable
            key={cat}
            onPress={() => setSelectedBgmCategory(cat)}
            style={({ pressed }) => [
              styles.categoryChip,
              {
                backgroundColor:
                  selectedBgmCategory === cat ? colors.primary : colors.border,
              },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text
              style={{
                color: selectedBgmCategory === cat ? readableTextOn(colors.primary) : colors.muted,
                fontSize: 13,
                fontWeight: "600",
              }}
            >
              {cat}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
      <ScrollView style={{ maxHeight: 140 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
        {filteredBgm.map((track) => (
          <Pressable
            key={track.id}
            onPress={() => {
              setSelectedBgm(selectedBgm === track.id ? null : track.id);
              if (Platform.OS !== "web")
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.bgmItem,
              {
                borderColor:
                  selectedBgm === track.id ? colors.primary : colors.border,
                backgroundColor:
                  selectedBgm === track.id ? `${colors.primary}15` : "transparent",
              },
              pressed && { opacity: 0.7 },
            ]}
          >
            <IconSymbol
              name="music.note"
              size={18}
              color={selectedBgm === track.id ? accent : colors.muted}
            />
            <View style={{ flex: 1, marginLeft: 10 }}>
              <Text
                style={{
                  color:
                    selectedBgm === track.id ? accent : colors.foreground,
                  fontWeight: "600",
                  fontSize: 14,
                }}
              >
                {track.title}
              </Text>
              <Text style={{ color: colors.muted, fontSize: 12 }}>
                {track.category} ·{" "}
                {Math.floor(track.duration / 60)}:
                {String(track.duration % 60).padStart(2, "0")}
              </Text>
            </View>
            {selectedBgm === track.id && (
              <IconSymbol name="checkmark" size={18} color={accent} />
            )}
          </Pressable>
        ))}
      </ScrollView>
      <Pressable
        onPress={onApply}
        style={({ pressed }) => [
          styles.applyBtn,
          { backgroundColor: colors.primary },
          pressed && { opacity: 0.9, transform: [{ scale: 0.97 }] },
        ]}
      >
        <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
      </Pressable>
    </View>
    </ScrollView>
  );
}
