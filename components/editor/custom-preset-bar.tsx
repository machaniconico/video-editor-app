import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import { loadCustomPresets, sanitizePresetName, type CustomPresetStore } from "@/lib/custom-presets";

type PresetBarProps<P> = {
  label: string;
  selectedId?: string;
  read: (store: CustomPresetStore) => readonly P[];
  save: (name: string) => Promise<CustomPresetStore>;
  remove: (id: string) => Promise<CustomPresetStore>;
  apply: (preset: P) => void;
};

export function CustomPresetBar<P extends { id: string; name: string }>({
  label, selectedId, read, save, remove, apply,
}: PresetBarProps<P>) {
  const colors = useColors();
  const [expanded, setExpanded] = useState(false);
  const [store, setStore] = useState<CustomPresetStore>();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState({ text: "", error: false });
  const pending = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const run = async (action: () => Promise<CustomPresetStore>, success = "", failure = "", clearName = false) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFeedback({ text: "", error: false });
    try {
      const next = await action();
      if (!mounted.current) return;
      setStore(next);
      if (clearName) setName("");
      setFeedback({ text: success, error: false });
    } catch {
      if (mounted.current) setFeedback({ text: failure, error: true });
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const reload = () => run(() => loadCustomPresets(AsyncStorage), "", "プリセットを読み込めませんでした。");
  const cleanedName = sanitizePresetName(name);
  const saveDisabled = busy || !cleanedName;
  const savePreset = () => {
    if (!saveDisabled) void run(() => save(cleanedName), "プリセットを保存しました。", "保存できませんでした。もう一度お試しください。", true);
  };
  const presets = store ? read(store) : [];

  return (
    <View style={[styles.section, { borderColor: colors.border }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => {
          setExpanded(!expanded);
          if (!expanded) void reload();
        }}
        style={({ pressed }) => [styles.button, styles.disclosure, { backgroundColor: pressed ? colors.surface : colors.background }]}
      >
        <Text style={[styles.heading, { color: colors.foreground }]}>{label}</Text>
        <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
          <IconSymbol name="chevron.right" size={16} color={colors.foreground} style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }} />
        </View>
      </Pressable>
      {expanded && (
        <View style={styles.body} accessibilityState={{ busy }}>
          {store && (
            <>
              <View style={styles.row}>
                <TextInput
                  accessibilityLabel="プリセット名"
                  placeholder="プリセット名"
                  placeholderTextColor={colors.muted}
                  value={name}
                  maxLength={80}
                  editable={!busy}
                  onChangeText={setName}
                  returnKeyType="done"
                  onSubmitEditing={savePreset}
                  style={[styles.input, { color: colors.foreground, borderColor: colors.border }]}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: saveDisabled }}
                  disabled={saveDisabled}
                  onPress={savePreset}
                  style={({ pressed }) => [styles.button, {
                    backgroundColor: colors.surface, opacity: saveDisabled || pressed ? 0.55 : 1,
                  }]}
                >
                  <Text style={{ color: colors.foreground, fontWeight: "600" }}>保存</Text>
                </Pressable>
              </View>
              {presets.map((preset) => (
                <View key={preset.id} style={[styles.row, { borderTopWidth: 1, borderColor: colors.border }]}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${preset.name}を適用`}
                    accessibilityState={{ selected: selectedId === preset.id, disabled: busy }}
                    disabled={busy}
                    onPress={() => {
                      apply(preset);
                      setFeedback({ text: `「${preset.name}」を適用しました。`, error: false });
                    }}
                    style={({ pressed }) => [styles.button, styles.apply, { backgroundColor: pressed || selectedId === preset.id ? colors.surface : colors.background }]}
                  >
                    <Text style={{ color: colors.foreground, fontWeight: selectedId === preset.id ? "700" : "500" }} numberOfLines={1}>{preset.name}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${preset.name}を削除`}
                    disabled={busy}
                    onPress={() => void run(() => remove(preset.id), "プリセットを削除しました。", "削除できませんでした。もう一度お試しください。")}
                    style={({ pressed }) => [styles.button, { backgroundColor: pressed ? colors.surface : colors.background }]}
                  >
                    <Text style={{ color: colors.error }}>削除</Text>
                  </Pressable>
                </View>
              ))}
            </>
          )}
          {busy && <ActivityIndicator accessibilityLabel="処理中" color={colors.primary} />}
          {!!feedback.text && (
            <Text accessibilityLiveRegion="polite" aria-live="polite" style={{ color: feedback.error ? colors.error : colors.foreground }}>
              {feedback.text}
            </Text>
          )}
          {!store && !busy && feedback.error && (
            <Pressable accessibilityRole="button" onPress={() => void reload()} style={styles.button}>
              <Text style={{ color: colors.foreground }}>再読み込み</Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { borderRadius: 8, borderWidth: 1, overflow: "hidden" },
  heading: { fontWeight: "600", fontSize: 14 },
  disclosure: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  body: { gap: 6, padding: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  button: { minHeight: 44, minWidth: 44, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8 },
  apply: { flex: 1, minWidth: 44 },
  input: { flex: 1, minWidth: 44, minHeight: 44, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10 },
});
