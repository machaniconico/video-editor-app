import type { Dispatch, SetStateAction } from "react";
import { Platform, StyleSheet, Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { StickerOverlay } from "@/lib/editor-context";
import { readableTextOn } from "@/lib/editor-layout";
import { computeRectMaskMove, sanitizeMaskValue } from "@/lib/mask-overlay";

const EMOJI_STICKERS = ["⭐", "❤️", "🔥", "😂", "👍", "🎉", "💯", "✨", "👏", "🙌", "💪", "🎵", "🎬", "📸", "💡", "🚀", "💎", "🏆", "👑", "🌟", "😎", "🤩", "💥", "⚡", "🎯", "🎨", "🎭", "🎸", "🎮", "📢"];

const TOUCH_SIZE = Platform.OS === "android" ? 48 : 44;
const POSITION_STEP = 5;
/** Single-pointer alternative to dragging the sticker on the preview (WCAG 2.2 2.5.7). */
const POSITION_AXES = [
  { axis: "x", name: "X", minus: "左", plus: "右" },
  { axis: "y", name: "Y", minus: "上", plus: "下" },
] as const;

/** Subset of the editor screen's stylesheet used by the sticker panel. */
type StickerPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  transitionGrid: ViewStyle;
  subLabel: TextStyle;
  effectRow: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type StickerPanelProps = {
  colors: ThemeColorPalette;
  styles: StickerPanelStyles;
  onApply: () => void;
  stickers: StickerOverlay[];
  setStickers: Dispatch<SetStateAction<StickerOverlay[]>>;
  selectedStickerId: string | null;
  setSelectedStickerId: (id: string) => void;
  addSticker: (emoji: string) => void;
};

export function StickerPanel({ colors, styles, onApply, stickers, setStickers, selectedStickerId, setSelectedStickerId, addSticker }: StickerPanelProps) {
  const nudge = (id: string, dx: number, dy: number) => setStickers((prev) => prev.map((s) => (s.id === id
    ? {
      ...s,
      ...computeRectMaskMove({ x: sanitizeMaskValue(s.x, 100), y: sanitizeMaskValue(s.y, 100), width: 0, height: 0 }, { dx, dy }),
    }
    : s)));

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>ステッカー</Text>

        {/* Emoji grid */}
        <View style={styles.transitionGrid}>
          {EMOJI_STICKERS.map((emoji) => (
            <Pressable
              key={emoji}
              onPress={() => addSticker(emoji)}
              style={({ pressed }) => [
                { width: 44, height: 44, borderRadius: 10, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: `${colors.muted}15` },
                pressed && { opacity: 0.7, transform: [{ scale: 1.1 }] },
              ]}
            >
              <Text style={{ fontSize: 24 }}>{emoji}</Text>
            </Pressable>
          ))}
        </View>

        {/* Active stickers list */}
        {stickers.length > 0 && (
          <>
            <Text style={[styles.subLabel, { color: colors.muted, marginTop: 12 }]}>配置済み ({stickers.length})</Text>
            {stickers.map((stk) => {
              const isSelected = selectedStickerId === stk.id;
              return (
                <View key={stk.id}>
                  <View style={[styles.effectRow, { borderColor: isSelected ? colors.primary : colors.border, marginBottom: 6 }]}>
                    {/* Selecting from the list reaches a sticker even when it sits off the visible preview. */}
                    <Pressable
                      onPress={() => setSelectedStickerId(stk.id)}
                      accessibilityRole="button"
                      accessibilityLabel={`ステッカー ${stk.emoji} を選択`}
                      accessibilityState={{ selected: isSelected }}
                      style={({ pressed }) => [positionStyles.select, pressed && { opacity: 0.6 }]}
                    >
                      <Text style={{ fontSize: 24, marginRight: 8 }}>{stk.emoji}</Text>
                      <Text style={{ flex: 1, color: colors.foreground, fontSize: 12 }}>
                        位置: ({Math.round(stk.x)}%, {Math.round(stk.y)}%) 拡大: {stk.scale.toFixed(1)}x
                      </Text>
                    </Pressable>
                    <Pressable onPress={() => setStickers((prev) => prev.filter((s) => s.id !== stk.id))}>
                      <IconSymbol name="trash" size={16} color={colors.error} />
                    </Pressable>
                  </View>
                  {isSelected && (
                    <View style={positionStyles.row}>
                      {POSITION_AXES.map(({ axis, name, minus, plus }) => {
                        const value = sanitizeMaskValue(stk[axis], 100);
                        const button = (sign: -1 | 1) => {
                          const disabled = sign < 0 ? value <= 0 : value >= 100;
                          const step = sign * POSITION_STEP;
                          return (
                            <Pressable
                              onPress={() => nudge(stk.id, axis === "x" ? step : 0, axis === "y" ? step : 0)}
                              disabled={disabled}
                              accessibilityRole="button"
                              accessibilityLabel={`ステッカー ${stk.emoji} を${sign < 0 ? minus : plus}へ${POSITION_STEP}%移動`}
                              accessibilityState={{ disabled }}
                              style={({ pressed }) => [
                                positionStyles.button,
                                { borderColor: colors.border },
                                pressed && { opacity: 0.6 },
                                disabled && { opacity: 0.35 },
                              ]}
                            >
                              <Text style={{ color: colors.foreground, fontSize: 18 }}>{sign < 0 ? "−" : "+"}</Text>
                            </Pressable>
                          );
                        };
                        return (
                          <View key={axis} style={positionStyles.group}>
                            {button(-1)}
                            <Text style={[positionStyles.value, { color: colors.foreground }]}>{name} {Math.round(value)}%</Text>
                            {button(1)}
                          </View>
                        );
                      })}
                    </View>
                  )}
                </View>
              );
            })}
          </>
        )}

        <Pressable
          onPress={onApply}
          style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary, marginTop: 12 }, pressed && { opacity: 0.9 }]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const positionStyles = StyleSheet.create({
  select: { flex: 1, flexDirection: "row", alignItems: "center", minHeight: TOUCH_SIZE },
  row: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 8, marginBottom: 8 },
  group: { flexDirection: "row", alignItems: "center", gap: 4 },
  button: { minWidth: TOUCH_SIZE, minHeight: TOUCH_SIZE, borderWidth: 1, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  value: { minWidth: 52, textAlign: "center", fontSize: 12, fontVariant: ["tabular-nums"] },
});
