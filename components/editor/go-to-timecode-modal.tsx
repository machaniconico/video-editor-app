import { useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import type { ThemeColorPalette } from "@/constants/theme";
import { readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { formatSecondsAsTimecode, parseTimecodeInput } from "@/lib/timecode-parse";

type Props = {
  visible: boolean;
  colors: ThemeColorPalette;
  currentTime: number;
  maxDuration: number;
  onClose: () => void;
  onJump: (targetSec: number) => void;
};

const title = "タイムコードへ移動";

export function GoToTimecodeModal({ visible, ...props }: Props) {
  // Mount a fresh input on each open. Playback updates must never replace a draft.
  return visible ? <TimecodeDialog {...props} /> : null;
}

function TimecodeDialog({ colors, currentTime, maxDuration, onClose, onJump }: Omit<Props, "visible">) {
  const [input, setInput] = useState(() => formatSecondsAsTimecode(currentTime));
  const options = { currentSec: currentTime, maxSec: maxDuration };
  const result = parseTimecodeInput(input, options);
  const ink = { color: colors.foreground };
  const accent = readableAccentOn(colors.surface, colors.primary);
  const submit = () => {
    if (result.ok) onJump(result.targetSec);
  };
  const quickJump = (label: string) => {
    if (label === "先頭") return onJump(0);
    if (label === "末尾") return onJump(Number.isFinite(maxDuration) ? Math.max(0, maxDuration) : 0);
    const jump = parseTimecodeInput(label, options);
    if (jump.ok) onJump(jump.targetSec);
  };

  // React Native Web supplies role="dialog", aria-modal, focus trapping and Escape on Modal.
  return (
    <Modal transparent visible accessibilityLabel={title} onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={s.backdrop}>
        <Pressable accessible={false} focusable={false} style={StyleSheet.absoluteFill} onPress={onClose} />
        <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[s.dialog, { backgroundColor: colors.surface }]}>
          <ScrollView keyboardShouldPersistTaps="handled" style={{ flexShrink: 1 }} contentContainerStyle={s.content}>
            <Text accessibilityRole="header" style={[ink, s.title]}>{title}</Text>
            <TextInput
              accessibilityLabel="移動先のタイムコード、秒数、またはフレーム数"
              autoFocus selectTextOnFocus autoCorrect={false} autoCapitalize="none"
              value={input} onChangeText={setInput} returnKeyType="go" onSubmitEditing={submit}
              submitBehavior="submit" blurOnSubmit={false}
              style={[ink, s.mono, s.input, { borderColor: result.ok ? accent : colors.error }]}
            />
            <View accessibilityLiveRegion="polite" style={s.preview}>
              {result.ok ? (
                <>
                  <Text style={[s.mono, { color: accent }]}>{result.timecode}  {result.targetSec.toFixed(2)}s</Text>
                  {result.clamped && <Text style={ink}>タイムライン範囲内に補正されます</Text>}
                </>
              ) : <Text style={{ color: colors.error }}>{result.error}</Text>}
            </View>
            <Text style={[ink, s.hint]}>
              分:秒 / 時:分:秒 / 時:分:秒:フレーム{"\n"}
              ＋と－は現在位置からの移動です。{"\n"}
              例: 00:01:23:15 / 1:30 / +5 / -15f
            </Text>
            <View style={s.row}>
              {["-5s", "-1s", "+1s", "+5s", "先頭", "末尾"].map(label => (
                <Pressable key={label} accessibilityRole="button" accessibilityLabel={`${label}へ移動`}
                  onPress={() => quickJump(label)}
                  style={({ pressed }) => [s.button, s.chip, { borderColor: colors.border }, pressed && { backgroundColor: colors.border }]}>
                  <Text style={[ink, label.endsWith("s") && s.mono]}>{label}</Text>
                </Pressable>
              ))}
            </View>
          </ScrollView>
          <View style={[s.row, s.actions, { borderColor: colors.border }]}>
            <Pressable accessibilityRole="button" onPress={onClose}
              style={({ pressed }) => [s.button, pressed && s.dim]}>
              <Text style={ink}>キャンセル</Text>
            </Pressable>
            <Pressable accessibilityRole="button" disabled={!result.ok} accessibilityState={{ disabled: !result.ok }}
              onPress={submit} style={({ pressed }) => [s.button, { backgroundColor: colors.primary }, (pressed || !result.ok) && s.dim]}>
              <Text style={{ color: readableTextOn(colors.primary), fontWeight: "600" }}>移動</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", alignItems: "center", justifyContent: "center", padding: 12 },
  dialog: { width: "100%", maxWidth: 420, maxHeight: "92%", borderRadius: 14, overflow: "hidden" },
  content: { padding: 16, gap: 12 },
  title: { fontSize: 19, fontWeight: "700" },
  mono: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontVariant: ["tabular-nums"], fontSize: 15 },
  input: { fontSize: 22, minHeight: 52, paddingHorizontal: 12, borderWidth: 1.5, borderRadius: 8 },
  preview: { minHeight: 22, gap: 4 },
  hint: { fontSize: 13, lineHeight: 21 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { borderWidth: 1, flexBasis: 48 },
  button: { flexGrow: 1, flexBasis: 0, minHeight: 48, minWidth: 48, alignItems: "center", justifyContent: "center", borderRadius: 8 },
  actions: { padding: 12, borderTopWidth: StyleSheet.hairlineWidth },
  dim: { opacity: 0.45 },
});
