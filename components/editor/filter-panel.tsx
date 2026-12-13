import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, Platform, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import type { ThemeColorPalette } from "@/constants/theme";
import { readableAccentOn, readableTextOn } from "@/lib/editor-layout";

/** Subset of the editor screen's stylesheet used by the filter panel. */
type FilterPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  filterScroll: ViewStyle;
  filterItem: ViewStyle;
  filterPreview: ViewStyle;
  filterName: TextStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type FilterPanelProps = {
  colors: ThemeColorPalette;
  styles: FilterPanelStyles;
  onApply: () => void;
  /** Owned by the editor screen, which also uses it for the preview overlay. */
  filters: readonly { id: string; name: string; color: string }[];
  selectedFilter: string;
  setSelectedFilter: Dispatch<SetStateAction<string>>;
};

export function FilterPanel({ colors, styles, onApply, filters, selectedFilter, setSelectedFilter }: FilterPanelProps) {
  const accent = readableAccentOn(colors.surface, colors.primary);
  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
    <View style={styles.panelInner}>
      <Text style={[styles.panelTitle, { color: colors.foreground }]}>フィルター</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
        {filters.map((f) => (
          <Pressable
            key={f.id}
            onPress={() => {
              setSelectedFilter(f.id);
              if (Platform.OS !== "web")
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.filterItem,
              selectedFilter === f.id && { borderColor: colors.primary, borderWidth: 2 },
              pressed && { opacity: 0.7 },
            ]}
          >
            <View
              style={[
                styles.filterPreview,
                {
                  backgroundColor:
                    f.color === "transparent" ? colors.border : f.color,
                },
              ]}
            />
            <Text
              style={[
                styles.filterName,
                {
                  color: selectedFilter === f.id ? accent : colors.muted,
                  fontWeight: selectedFilter === f.id ? "700" : "600",
                },
              ]}
            >
              {f.name}
            </Text>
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
