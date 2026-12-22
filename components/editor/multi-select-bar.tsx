import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { TRACK_COLOR_PALETTE } from "@/lib/clip-meta";
import { useColors } from "@/hooks/use-colors";
import { readableAccentOn } from "@/lib/editor-layout";

export interface MultiSelectBarProps {
  count: number;
  onClear: () => void;
  onDone: () => void;
  onDelete: (ripple: boolean) => void;
  onRippleDelete?: () => void;
  onShift: (seconds: number) => void;
  onMute: () => void;
  onToggleAudioFade?: () => void;
  onPaste?: () => void;
  onResetAttributes?: () => void;
  onSelectForward?: () => void;
  onInvertSelection?: () => void;
  onDuplicate?: () => void;
  onToggleDisabled?: () => void;
  onSetLabelColor?: (color: string | null) => void;
}

export function MultiSelectBar({
  count, onClear, onDone, onDelete, onRippleDelete, onShift, onMute, onToggleAudioFade, onPaste, onResetAttributes,
  onSelectForward, onInvertSelection, onDuplicate, onToggleDisabled, onSetLabelColor,
}: MultiSelectBarProps) {
  const colors = useColors();
  const accent = readableAccentOn(colors.surface, colors.primary);
  const danger = readableAccentOn(colors.surface, colors.error);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  useEffect(() => {
    if (!count || !onSetLabelColor) setColorPickerOpen(false);
  }, [count, onSetLabelColor]);
  function chooseColor(color: string | null) {
    onSetLabelColor?.(color);
    setColorPickerOpen(false);
  }
  function button(label: string, action?: () => void, color = colors.foreground, description = label,
    testID?: string, pill = false, expanded?: boolean) {
    const disabled = !action;
    return (
      <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={description}
        accessibilityState={{ disabled, expanded }} disabled={disabled} onPress={action}
        style={({ pressed }) => [
          s.button,
          pill && [s.pill, { borderColor: colors.border, backgroundColor: colors.background }],
          expanded && { borderColor: accent },
          disabled && s.disabled,
          pressed && { backgroundColor: colors.border },
        ]}>
        <Text style={{ color: disabled ? colors.muted : color, fontSize: 13, fontWeight: "600" }}>{label}</Text>
      </Pressable>
    );
  }
  return (
    <View onAccessibilityEscape={colorPickerOpen ? () => setColorPickerOpen(false) : onDone}
      style={{ borderBottomWidth: 1, borderColor: colors.border }}>
      <View style={s.row}>
        <Text accessibilityLiveRegion="polite" style={[s.count, { color: colors.foreground }]}>{count}件選択中</Text>
        {onSelectForward && button("以降を選択", onSelectForward, accent,
          "再生位置以降のクリップをすべて選択", "multi-select-forward")}
        {onInvertSelection && button("選択反転", onInvertSelection, accent,
          "選択中のクリップを反転", "multi-select-invert")}
        {button("全解除", count ? onClear : undefined)}
        {button("完了", onDone, accent)}
      </View>
      <View style={[s.actionRow, { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border }]}>
        {button("-0.5s", count ? () => onShift(-0.5) : undefined, colors.foreground, "0.5秒左へ移動", undefined, true)}
        {button("+0.5s", count ? () => onShift(0.5) : undefined, colors.foreground, "0.5秒右へ移動", undefined, true)}
        {button("ミュート", count ? onMute : undefined, colors.foreground, "ミュート", undefined, true)}
        {onToggleAudioFade && button("音声フェード", count ? onToggleAudioFade : undefined, colors.foreground,
          "選択クリップの音声フェードを一括切替", "multi-select-audio-fade", true)}
        {onToggleDisabled && button("有効/無効", count ? onToggleDisabled : undefined, colors.foreground,
          "選択クリップの有効・無効を一括切替", "multi-select-toggle-disabled", true)}
        {onDuplicate && button("複製", count ? onDuplicate : undefined, colors.foreground,
          "選択クリップを一括複製", "multi-select-duplicate", true)}
        {onSetLabelColor && button("色ラベル", count ? () => setColorPickerOpen(open => !open) : undefined,
          accent, "選択クリップの色ラベルを一括変更", "multi-select-color-label", true, colorPickerOpen)}
        {button("属性ペースト", count ? onPaste : undefined, colors.foreground, "属性ペースト", undefined, true)}
        {onResetAttributes && button("属性リセット", count ? onResetAttributes : undefined, colors.foreground,
          "選択クリップの属性をリセット", "multi-select-reset-attributes", true)}
        {button("削除", count ? () => onDelete(false) : undefined, danger, "削除", undefined, true)}
        {button("詰めて削除", count ? onRippleDelete ?? (() => onDelete(true)) : undefined, danger,
          "詰めて削除、後続クリップを左に詰める", "multi-select-ripple-delete", true)}
      </View>
      {colorPickerOpen && count > 0 && onSetLabelColor && (
        <View style={{ backgroundColor: colors.surface, paddingHorizontal: 8, paddingBottom: 6 }}>
          <View style={s.row}>
            <Text accessibilityRole="header" style={[s.count, { color: colors.foreground }]}>色ラベルを一括設定</Text>
            {button("標準に戻す", () => chooseColor(null), accent)}
          </View>
          <View style={s.row}>
            {TRACK_COLOR_PALETTE.map(({ color, label }) => (
              <Pressable key={color} accessibilityRole="button" accessibilityLabel={label}
                onPress={() => chooseColor(color)}
                style={({ pressed }) => [s.button, { width: "25%", borderRadius: 8 }, pressed && { backgroundColor: colors.border }]}>
                <View style={{ width: "100%", height: 28, borderRadius: 8, backgroundColor: color,
                  borderWidth: 1, borderColor: colors.foreground }} />
              </Pressable>
            ))}
          </View>
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", paddingHorizontal: 4 },
  actionRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 6 },
  count: { flexGrow: 1, paddingHorizontal: 8, fontSize: 15, fontWeight: "700" },
  button: { minHeight: 44, minWidth: 44, paddingHorizontal: 8, justifyContent: "center", alignItems: "center" },
  pill: { borderRadius: 22, borderWidth: 1, paddingHorizontal: 10 },
  disabled: { opacity: 0.55 },
});
