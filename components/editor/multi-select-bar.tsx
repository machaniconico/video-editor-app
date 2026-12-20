import { Pressable, StyleSheet, Text, View } from "react-native";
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
  onSelectForward?: () => void;
  onDuplicate?: () => void;
  onToggleDisabled?: () => void;
}

export function MultiSelectBar({
  count, onClear, onDone, onDelete, onShift, onMute, onPaste, onSelectForward, onDuplicate, onToggleDisabled,
}: MultiSelectBarProps) {
  const colors = useColors();
  const accent = readableAccentOn(colors.surface, colors.primary);
  const danger = readableAccentOn(colors.surface, colors.error);
  function button(label: string, action?: () => void, color = colors.foreground, description = label, testID?: string, pill = false) {
    const disabled = !action;
    return (
      <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={description}
        accessibilityState={{ disabled }} disabled={disabled} onPress={action}
        style={({ pressed }) => [
          s.button,
          pill && [s.pill, { borderColor: colors.border, backgroundColor: colors.background }],
          disabled && s.disabled,
          pressed && { backgroundColor: colors.border },
        ]}>
        <Text style={{ color: disabled ? colors.muted : color, fontSize: 13, fontWeight: "600" }}>{label}</Text>
      </Pressable>
    );
  }
  return (
    <View onAccessibilityEscape={onDone} style={{ borderBottomWidth: 1, borderColor: colors.border }}>
      <View style={s.row}>
        <Text accessibilityLiveRegion="polite" style={[s.count, { color: colors.foreground }]}>{count}件選択中</Text>
        {onSelectForward && button("以降を選択", onSelectForward, accent,
          "再生位置以降のクリップをすべて選択", "multi-select-forward")}
        {button("全解除", count ? onClear : undefined)}
        {button("完了", onDone, accent)}
      </View>
      <View style={[s.actionRow, { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border }]}>
        {button("-0.5s", count ? () => onShift(-0.5) : undefined, colors.foreground, "0.5秒左へ移動", undefined, true)}
        {button("+0.5s", count ? () => onShift(0.5) : undefined, colors.foreground, "0.5秒右へ移動", undefined, true)}
        {button("ミュート", count ? onMute : undefined, colors.foreground, "ミュート", undefined, true)}
        {onToggleDisabled && button("有効/無効", count ? onToggleDisabled : undefined, colors.foreground,
          "選択クリップの有効・無効を一括切替", "multi-select-toggle-disabled", true)}
        {onDuplicate && button("複製", count ? onDuplicate : undefined, colors.foreground,
          "選択クリップを一括複製", "multi-select-duplicate", true)}
        {button("属性ペースト", count ? onPaste : undefined, colors.foreground, "属性ペースト", undefined, true)}
        {button("削除", count ? () => onDelete(false) : undefined, danger, "削除", undefined, true)}
        {button("リップル削除", count ? () => onDelete(true) : undefined, danger, "リップル削除、後続クリップを左に詰める", undefined, true)}
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", paddingHorizontal: 4 },
  actionRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 6 },
  count: { flexGrow: 1, paddingHorizontal: 8, fontSize: 15, fontWeight: "700" },
  button: { minHeight: 44, minWidth: 44, paddingHorizontal: 8, justifyContent: "center", alignItems: "center" },
  pill: { minHeight: 40, borderRadius: 8, borderWidth: 1, paddingHorizontal: 10 },
  disabled: { opacity: 0.55 },
});
