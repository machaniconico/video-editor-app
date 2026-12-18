import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useColors } from "@/hooks/use-colors";
import { readableAccentOn } from "@/lib/editor-layout";

export interface MultiSelectBarProps {
  count: number;
  onClear: () => void;
  onDone: () => void;
  onDelete: (ripple: boolean) => void;
  onShift: (seconds: number) => void;
  onMute: () => void;
  onPaste?: () => void;
}

export function MultiSelectBar({ count, onClear, onDone, onDelete, onShift, onMute, onPaste }: MultiSelectBarProps) {
  const colors = useColors();
  const accent = readableAccentOn(colors.surface, colors.primary);
  const danger = readableAccentOn(colors.surface, colors.error);
  function button(label: string, action?: () => void, color = colors.foreground, description = label) {
    const disabled = !action;
    return (
      <Pressable accessibilityRole="button" accessibilityLabel={description}
        accessibilityState={{ disabled }} disabled={disabled} onPress={action}
        style={({ pressed }) => [s.button, disabled && s.disabled, pressed && { backgroundColor: colors.border }]}>
        <Text style={{ color, fontSize: 14, fontWeight: "600" }}>{label}</Text>
      </Pressable>
    );
  }
  return (
    <View onAccessibilityEscape={onDone} style={{ borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
      <View style={[s.row, { flexWrap: "wrap" }]}>
        <Text accessibilityLiveRegion="polite" style={[s.count, { color: colors.foreground }]}>{count}件選択中</Text>
        {button("全解除", count ? onClear : undefined)}
        {button("完了", onDone, accent)}
      </View>
      <ScrollView horizontal contentContainerStyle={s.row} style={{ flexGrow: 0 }}>
        {button("-0.5s", count ? () => onShift(-0.5) : undefined, colors.foreground, "0.5秒左へ移動")}
        {button("+0.5s", count ? () => onShift(0.5) : undefined, colors.foreground, "0.5秒右へ移動")}
        {button("ミュート", count ? onMute : undefined)}
        {button("属性ペースト", count ? onPaste : undefined)}
        {button("削除", count ? () => onDelete(false) : undefined, danger)}
        {button("リップル削除", count ? () => onDelete(true) : undefined, danger, "リップル削除、後続クリップを左に詰める")}
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", paddingHorizontal: 4 },
  count: { flexGrow: 1, paddingHorizontal: 8, fontSize: 15, fontWeight: "700" },
  button: { minHeight: 44, minWidth: 44, paddingHorizontal: 10, justifyContent: "center", alignItems: "center" },
  disabled: { opacity: 0.45 },
});
