import { useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { getTrackMixQuickState } from "@/lib/track-quick-toggle";
import type { TimelineTrack } from "@/lib/editor-context";
import { readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import {
  defaultTrackColor, defaultTrackLabel, MAX_TRACK_LABEL_LENGTH, sanitizeTrackLabel, TRACK_COLOR_PALETTE,
  type TrackMoveDirection, type TrackReorderInfo,
} from "@/lib/track-meta";

type Props = {
  colors: ThemeColorPalette;
  track: TimelineTrack;
  index: number;
  onClose: () => void;
  onSave: (patch: Pick<TimelineTrack, "label" | "color">) => void;
  reorderInfo?: TrackReorderInfo | null;
  onMoveTrack?: (direction: TrackMoveDirection) => void;
  onDuplicateTrack?: () => void;
  mixQuickState?: ReturnType<typeof getTrackMixQuickState>;
  onSoloExclusive?: () => void;
  onToggleMuteOthers?: () => void;
};

export function TrackSettingsModal({
  colors, track, index, onClose, onSave, reorderInfo, onMoveTrack, onDuplicateTrack,
  mixQuickState, onSoloExclusive, onToggleMuteOthers,
}: Props) {
  const [label, setLabel] = useState(track.label);
  const [color, setColor] = useState(track.color);
  const initialName = defaultTrackLabel(track.type, index);
  const accent = readableAccentOn(colors.surface, colors.primary);
  const ink = { color: colors.foreground };
  const selectedName = TRACK_COLOR_PALETTE.find(item => item.color === color.toUpperCase())?.label;

  function action(title: string, onPress: () => void, primary = false) {
    return (
      <Pressable accessibilityRole="button" onPress={onPress}
        style={({ pressed }) => [s.button, primary && { backgroundColor: colors.primary }, pressed && s.pressed]}>
        <Text style={{ color: primary ? readableTextOn(colors.primary) : accent, fontWeight: "600" }}>{title}</Text>
      </Pressable>
    );
  }

  function mixAction(testID: string, title: string, disabled: boolean, onPress?: () => void) {
    if (!onPress) return null;
    return (
      <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={title}
        accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
        style={({ pressed }) => [
          s.button, s.outlinedAction, { borderColor: pressed ? accent : colors.border }, disabled && s.disabled,
        ]}>
        <Text style={[s.outlinedLabel, { color: accent }]}>{title}</Text>
      </Pressable>
    );
  }

  function moveAction(direction: TrackMoveDirection, disabled: boolean) {
    const up = direction === "up";
    const title = up ? "上へ移動" : "下へ移動";
    return (
      <Pressable testID={up ? "track-move-up" : "track-move-down"} accessibilityRole="button"
        accessibilityLabel={title} accessibilityState={{ disabled }} disabled={disabled}
        onPress={() => onMoveTrack?.(direction)}
        style={({ pressed }) => [
          s.button, s.outlinedAction, s.moveButton, { borderColor: pressed ? accent : colors.border }, disabled && s.disabled,
        ]}>
        <View aria-hidden>
          <IconSymbol name={up ? "chevron.up" : "chevron.down"} size={18} color={accent} />
        </View>
        <Text style={[s.outlinedLabel, { color: accent }]}>{title}</Text>
      </Pressable>
    );
  }

  return (
    <Modal visible={!!track} transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={s.backdrop}>
        <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[s.dialog, { backgroundColor: colors.surface }]}>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.body}>
            <View style={[s.row, { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border }]}>
              <Text accessibilityRole="header" style={[s.title, ink]}>トラック設定</Text>
              {action("閉じる", onClose)}
            </View>
            <View style={s.row}>
              <Text style={[s.heading, ink]}>トラック名</Text>
              <Text style={ink}>{MAX_TRACK_LABEL_LENGTH}文字以内</Text>
            </View>
            <View style={[s.inputRow, { backgroundColor: colors.background, borderColor: colors.border }]}>
              <TextInput accessibilityLabel="トラック名" value={label} onChangeText={setLabel}
                maxLength={MAX_TRACK_LABEL_LENGTH} placeholder={initialName}
                placeholderTextColor={readableAccentOn(colors.background, colors.muted)} style={[s.input, ink]} />
              {label.length > 0 && action("クリア", () => setLabel(""))}
            </View>
            <View style={s.row}>
              <Text style={[s.heading, ink]}>カラータグ</Text>
              <View style={[s.dot, { backgroundColor: color }]} />
              <Text style={ink}>{selectedName ?? color}</Text>
            </View>
            <View accessibilityRole="radiogroup" accessibilityLabel="カラータグ" style={s.grid}>
              {TRACK_COLOR_PALETTE.map(item => {
                const selected = color.toUpperCase() === item.color;
                return (
                  <Pressable key={item.color} accessibilityRole="radio" accessibilityLabel={item.label}
                    accessibilityState={{ selected, checked: selected }} onPress={() => setColor(item.color)}
                    style={({ pressed }) => [s.ring, { borderColor: selected ? accent : "transparent" }, pressed && s.pressed]}>
                    <View style={[s.swatch, { backgroundColor: item.color }]}>
                      {selected && <IconSymbol name="checkmark" size={20} color={readableTextOn(item.color)} />}
                    </View>
                  </Pressable>
                );
              })}
            </View>
            {reorderInfo && onMoveTrack && (
              <View style={s.reorderSection}>
                <View style={s.row}>
                  <Text accessibilityRole="header" style={[s.heading, ink]}>並び順</Text>
                  <Text
                    accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
                    aria-live={Platform.OS === "web" ? "polite" : undefined}
                    style={[s.position, {
                      backgroundColor: colors.background,
                      color: readableAccentOn(colors.background, colors.foreground),
                    }]}>
                    {reorderInfo.index + 1} / {reorderInfo.total}
                  </Text>
                </View>
                <View style={s.moveActions}>
                  {moveAction("up", !reorderInfo.canMoveUp)}
                  {moveAction("down", !reorderInfo.canMoveDown)}
                </View>
              </View>
            )}
            {mixQuickState && (onSoloExclusive || onToggleMuteOthers) && (
              <View style={s.reorderSection}>
                <Text accessibilityRole="header" style={[s.heading, ink]}>ミキサー操作</Text>
                {mixAction("track-solo-exclusive-btn", mixQuickState.isExclusiveSolo ? "排他ソロを解除" : "このトラックのみソロ",
                  mixQuickState.isTargetLocked, onSoloExclusive)}
                {mixAction("track-mute-others-btn", mixQuickState.allOtherUnlockedMuted ? "他トラックのミュート解除" : "他トラックをミュート",
                  !mixQuickState.hasEligibleOtherTracks, onToggleMuteOthers)}
              </View>
            )}
            {onDuplicateTrack && (
              <Pressable testID="track-duplicate-btn" accessibilityRole="button" onPress={onDuplicateTrack}
                style={({ pressed }) => [s.button, s.outlinedAction, { borderColor: pressed ? accent : colors.border }]}>
                <View aria-hidden>
                  <IconSymbol name="doc.on.doc" size={18} color={accent} />
                </View>
                <Text style={[s.outlinedLabel, { color: accent }]}>このトラックを複製</Text>
              </Pressable>
            )}
            <View style={[s.row, { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border }]}>
              {action("初期値に戻す", () => {
                setLabel(initialName);
                setColor(defaultTrackColor(track.type));
              })}
              <View style={s.actions}>
                {action("キャンセル", onClose)}
                {action("保存", () => onSave({ label: sanitizeTrackLabel(label, initialName), color }), true)}
              </View>
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", alignItems: "center", justifyContent: "center", padding: 12 },
  dialog: { width: "100%", maxWidth: 420, maxHeight: "92%", borderRadius: 14, overflow: "hidden" },
  body: { padding: 16, gap: 12 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  title: { flexGrow: 1, fontSize: 19, fontWeight: "700" },
  heading: { flexGrow: 1, fontSize: 15, fontWeight: "600" },
  inputRow: { flexDirection: "row", alignItems: "center", borderWidth: 1, borderRadius: 8 },
  input: { flex: 1, minHeight: 48, paddingHorizontal: 10, fontSize: 16 },
  dot: { width: 12, height: 12, borderRadius: 6 },
  grid: { alignSelf: "center", flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 12, maxWidth: 228 },
  ring: { width: 48, height: 48, borderRadius: 24, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  swatch: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  actions: { marginLeft: "auto", flexDirection: "row", flexWrap: "wrap", gap: 6 },
  button: { minWidth: 48, minHeight: 48, paddingHorizontal: 10, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  reorderSection: { gap: 8 },
  position: { fontVariant: ["tabular-nums"], fontWeight: "600", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  moveActions: { flexDirection: "row", gap: 8 },
  outlinedAction: { flexDirection: "row", gap: 4, borderWidth: 1 },
  moveButton: { flex: 1 },
  outlinedLabel: { flexShrink: 1, fontWeight: "600" },
  disabled: { opacity: 0.4 },
  pressed: { opacity: 0.7 },
});
