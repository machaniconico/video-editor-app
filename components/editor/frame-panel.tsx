import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, Platform, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { FrameLayout, FrameSlot } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

// Frame layout definitions
const FRAME_LAYOUTS: { id: FrameLayout; label: string; icon: string; slots: number }[] = [
  { id: "single", label: "単一", icon: "■", slots: 1 },
  { id: "split-h", label: "左右分割", icon: "◫", slots: 2 },
  { id: "split-v", label: "上下分割", icon: "▤", slots: 2 },
  { id: "grid-4", label: "4分割", icon: "▦", slots: 4 },
  { id: "pip", label: "PiP", icon: "▣", slots: 2 },
];

/** Subset of the editor screen's stylesheet used by the multi-frame panel. */
type FramePanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  subLabel: TextStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type FramePanelProps = {
  colors: ThemeColorPalette;
  styles: FramePanelStyles;
  onApply: () => void;
  frameLayout: FrameLayout;
  setFrameLayout: Dispatch<SetStateAction<FrameLayout>>;
  frameSlots: FrameSlot[];
  /** Opens the picker; must be called directly from the press handler. */
  addFrameSlot: () => void;
  removeFrameSlot: (slotId: string) => void;
  formatTime: (seconds: number) => string;
};

export function FramePanel({ colors, styles, onApply, frameLayout, setFrameLayout, frameSlots, addFrameSlot, removeFrameSlot, formatTime }: FramePanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const currentLayoutInfo = FRAME_LAYOUTS.find((l) => l.id === frameLayout);
  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>マルチフレーム</Text>

        {/* Layout selection */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>レイアウト</Text>
        <View style={{ flexDirection: "row", gap: 8, marginBottom: 14 }}>
          {FRAME_LAYOUTS.map((layout) => (
            <Pressable
              key={layout.id}
              onPress={() => {
                setFrameLayout(layout.id);
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                {
                  flex: 1,
                  paddingVertical: 10,
                  borderRadius: 10,
                  alignItems: "center" as const,
                  borderWidth: 1.5,
                  borderColor: frameLayout === layout.id ? colors.primary : colors.border,
                  backgroundColor: frameLayout === layout.id ? `${colors.primary}15` : "transparent",
                },
                pressed && { opacity: 0.7 },
              ]}
            >
              <Text style={{ fontSize: 20, marginBottom: 2 }}>{layout.icon}</Text>
              <Text style={{ color: frameLayout === layout.id ? accent : colors.muted, fontSize: 11, fontWeight: "600" }}>
                {layout.label}
              </Text>
            </Pressable>
          ))}
        </View>

        {/* Frame slots */}
        {frameLayout !== "single" && (
          <>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <Text style={[styles.subLabel, { color: colors.muted, marginBottom: 0 }]}>
                動画スロット ({frameSlots.length}/{currentLayoutInfo?.slots ?? 2})
              </Text>
              {frameSlots.length < (currentLayoutInfo?.slots ?? 2) && (
                <Pressable
                  onPress={addFrameSlot}
                  style={({ pressed }) => [
                    { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: colors.primary },
                    pressed && { opacity: 0.8 },
                  ]}
                >
                  <IconSymbol name="plus" size={14} color={readableTextOn(colors.primary)} />
                  <Text style={{ color: readableTextOn(colors.primary), fontWeight: "600", fontSize: 12 }}>動画追加</Text>
                </Pressable>
              )}
            </View>
            {frameSlots.map((slot, idx) => (
              <View
                key={slot.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  padding: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.border,
                  marginBottom: 6,
                  backgroundColor: `${colors.surface}80`,
                }}
              >
                <View style={{ width: 36, height: 36, borderRadius: 8, backgroundColor: colors.border, alignItems: "center", justifyContent: "center", marginRight: 10 }}>
                  <IconSymbol name="film" size={18} color={colors.muted} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                    スロット {idx + 1}
                  </Text>
                  <Text style={{ color: colors.muted, fontSize: 11 }}>
                    {slot.duration > 0 ? formatTime(slot.duration) : "読み込み中..."}
                  </Text>
                </View>
                <Pressable
                  onPress={() => removeFrameSlot(slot.id)}
                  style={({ pressed }) => [{ padding: 6 }, pressed && { opacity: 0.6 }]}
                >
                  <IconSymbol name="xmark" size={18} color={colors.error} />
                </Pressable>
              </View>
            ))}
            {frameSlots.length === 0 && (
              <View style={{ alignItems: "center", paddingVertical: 20 }}>
                <IconSymbol name="video.badge.plus" size={32} color={colors.muted} />
                <Text style={{ color: colors.muted, fontSize: 13, marginTop: 8 }}>動画を追加してマルチフレームを作成</Text>
              </View>
            )}
          </>
        )}

        {/* Layout preview */}
        <Text style={[styles.subLabel, { color: colors.muted, marginTop: 8 }]}>プレビュー</Text>
        <View style={{
          width: "100%",
          aspectRatio: 16 / 9,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: colors.border,
          overflow: "hidden",
          marginBottom: 12,
        }}>
          {frameLayout === "single" && (
            <View style={{ flex: 1, backgroundColor: `${colors.primary}20`, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: accent, fontWeight: "700" }}>メイン</Text>
            </View>
          )}
          {frameLayout === "split-h" && (
            <View style={{ flex: 1, flexDirection: "row" }}>
              <View style={{ flex: 1, backgroundColor: `${colors.primary}20`, alignItems: "center", justifyContent: "center", borderRightWidth: 1, borderColor: colors.border }}>
                <Text style={{ color: accent, fontWeight: "600", fontSize: 12 }}>1</Text>
              </View>
              <View style={{ flex: 1, backgroundColor: `${colors.warning}20`, alignItems: "center", justifyContent: "center" }}>
                <Text style={{ color: colors.warning, fontWeight: "600", fontSize: 12 }}>2</Text>
              </View>
            </View>
          )}
          {frameLayout === "split-v" && (
            <View style={{ flex: 1 }}>
              <View style={{ flex: 1, backgroundColor: `${colors.primary}20`, alignItems: "center", justifyContent: "center", borderBottomWidth: 1, borderColor: colors.border }}>
                <Text style={{ color: accent, fontWeight: "600", fontSize: 12 }}>1</Text>
              </View>
              <View style={{ flex: 1, backgroundColor: `${colors.warning}20`, alignItems: "center", justifyContent: "center" }}>
                <Text style={{ color: colors.warning, fontWeight: "600", fontSize: 12 }}>2</Text>
              </View>
            </View>
          )}
          {frameLayout === "grid-4" && (
            <View style={{ flex: 1 }}>
              <View style={{ flex: 1, flexDirection: "row" }}>
                <View style={{ flex: 1, backgroundColor: `${colors.primary}20`, alignItems: "center", justifyContent: "center", borderRightWidth: 1, borderBottomWidth: 1, borderColor: colors.border }}>
                  <Text style={{ color: accent, fontWeight: "600", fontSize: 12 }}>1</Text>
                </View>
                <View style={{ flex: 1, backgroundColor: `${colors.warning}20`, alignItems: "center", justifyContent: "center", borderBottomWidth: 1, borderColor: colors.border }}>
                  <Text style={{ color: colors.warning, fontWeight: "600", fontSize: 12 }}>2</Text>
                </View>
              </View>
              <View style={{ flex: 1, flexDirection: "row" }}>
                <View style={{ flex: 1, backgroundColor: `${colors.success}20`, alignItems: "center", justifyContent: "center", borderRightWidth: 1, borderColor: colors.border }}>
                  <Text style={{ color: colors.success, fontWeight: "600", fontSize: 12 }}>3</Text>
                </View>
                <View style={{ flex: 1, backgroundColor: `${colors.error}20`, alignItems: "center", justifyContent: "center" }}>
                  <Text style={{ color: colors.error, fontWeight: "600", fontSize: 12 }}>4</Text>
                </View>
              </View>
            </View>
          )}
          {frameLayout === "pip" && (
            <View style={{ flex: 1, backgroundColor: `${colors.primary}20`, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: accent, fontWeight: "600", fontSize: 12 }}>メイン</Text>
              <View style={{ position: "absolute", bottom: 8, right: 8, width: "30%", aspectRatio: 16 / 9, backgroundColor: `${colors.warning}40`, borderRadius: 6, borderWidth: 1, borderColor: colors.warning, alignItems: "center", justifyContent: "center" }}>
                <Text style={{ color: colors.warning, fontWeight: "600", fontSize: 10 }}>PiP</Text>
              </View>
            </View>
          )}
        </View>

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
