import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { StickerOverlay } from "@/lib/editor-context";
import { readableTextOn } from "@/lib/editor-layout";

const EMOJI_STICKERS = ["⭐", "❤️", "🔥", "😂", "👍", "🎉", "💯", "✨", "👏", "🙌", "💪", "🎵", "🎬", "📸", "💡", "🚀", "💎", "🏆", "👑", "🌟", "😎", "🤩", "💥", "⚡", "🎯", "🎨", "🎭", "🎸", "🎮", "📢"];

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
  addSticker: (emoji: string) => void;
};

export function StickerPanel({ colors, styles, onApply, stickers, setStickers, selectedStickerId, addSticker }: StickerPanelProps) {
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
                <View key={stk.id} style={[styles.effectRow, { borderColor: isSelected ? colors.primary : colors.border, marginBottom: 6 }]}>
                  <Text style={{ fontSize: 24, marginRight: 8 }}>{stk.emoji}</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: colors.foreground, fontSize: 12 }}>
                      位置: ({Math.round(stk.x)}%, {Math.round(stk.y)}%) 拡大: {stk.scale.toFixed(1)}x
                    </Text>
                  </View>
                  <Pressable onPress={() => setStickers((prev) => prev.filter((s) => s.id !== stk.id))}>
                    <IconSymbol name="trash" size={16} color={colors.error} />
                  </Pressable>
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
