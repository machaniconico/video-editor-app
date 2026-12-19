import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useColors } from "@/hooks/use-colors";
import {
  formatCustomExportPresetSummary,
  matchesCustomExportPreset,
  MAX_PRESET_NAME_LENGTH,
  type CustomExportPreset,
} from "@/lib/custom-export-presets";
import type { ExportSettings } from "@/lib/export-service";

interface Props {
  presets: readonly CustomExportPreset[];
  /** Null while the custom width draft is invalid. */
  currentSettings: ExportSettings | null;
  disabled: boolean;
  onApplyPreset(preset: CustomExportPreset): void;
  onSavePreset(name: string): Promise<string | undefined>;
  onDeletePreset(id: string): Promise<string | undefined>;
}

export function CustomExportPresetsSection({
  presets, currentSettings, disabled, onApplyPreset, onSavePreset, onDeletePreset,
}: Props) {
  const colors = useColors();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const foreground = { color: colors.foreground };
  const surface = { borderColor: colors.border, backgroundColor: colors.surface };

  function toggle() {
    setEditing(!editing);
    setName("");
    setError(undefined);
  }

  async function save() {
    if (disabled) return;
    const message = await onSavePreset(name);
    if (message) setError(message);
    else toggle();
  }

  function button(label: string, id: string, action: () => void, primary = false) {
    return (
      <Pressable
        testID={`custom-preset-${id}`}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled, ...(id === "toggle" && { expanded: editing }) }}
        disabled={disabled}
        onPress={action}
        style={({ pressed }) => [
          styles.button, surface,
          primary && { backgroundColor: colors.primary, borderColor: colors.primary },
          pressed && styles.pressed,
        ]}
      >
        <Text style={[styles.label, primary ? { color: "#FFFFFF" } : foreground]}>{label}</Text>
      </Pressable>
    );
  }

  return (
    <View style={[styles.section, disabled && { opacity: 0.55 }]}>
      <Text accessibilityRole="header" style={[styles.title, foreground]}>マイプリセット</Text>
      {presets.length === 0 && (
        <Text style={[styles.hint, foreground]}>現在の書き出し設定を保存してワンタップで再利用できます</Text>
      )}
      {presets.map(preset => {
        const active = currentSettings !== null && matchesCustomExportPreset(preset, currentSettings);
        const summary = formatCustomExportPresetSummary(preset);
        return (
          <View
            key={preset.id}
            style={[styles.card, surface, active && { borderColor: colors.primary, backgroundColor: `${colors.primary}12` }]}
          >
            <Pressable
              testID={`custom-preset-apply-${preset.id}`}
              accessibilityRole="button"
              accessibilityLabel={`${preset.name}、${summary}を適用`}
              accessibilityState={{ selected: active, disabled }}
              disabled={disabled}
              onPress={() => { setError(undefined); onApplyPreset(preset); }}
              style={({ pressed }) => [styles.apply, pressed && styles.pressed]}
            >
              <View style={styles.wrap}>
                <Text numberOfLines={2} style={[styles.label, foreground]}>{preset.name}</Text>
                {active && (
                  <Text style={[styles.badge, foreground, { backgroundColor: `${colors.primary}26` }]}>適用中</Text>
                )}
              </View>
              <Text style={[styles.summary, foreground]}>{summary}</Text>
            </Pressable>
            <Pressable
              testID={`custom-preset-delete-${preset.id}`}
              accessibilityRole="button"
              accessibilityLabel={`${preset.name}を削除`}
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={async () => setError(await onDeletePreset(preset.id))}
              style={({ pressed }) => [styles.remove, pressed && styles.pressed]}
            >
              <Text style={[styles.hint, { color: colors.error }]}>削除</Text>
            </Pressable>
          </View>
        );
      })}
      {button("現在の設定をプリセット保存", "toggle", toggle)}
      {editing && (
        <>
          <TextInput
            testID="custom-preset-name"
            accessibilityLabel="プリセット名"
            placeholder="例: YouTube 4K 60fps"
            placeholderTextColor={colors.muted}
            style={[styles.input, surface, foreground]}
            value={name}
            onChangeText={text => { setName(text); setError(undefined); }}
            autoFocus
            editable={!disabled}
            maxLength={MAX_PRESET_NAME_LENGTH}
            returnKeyType="done"
            onSubmitEditing={save}
          />
          <View style={styles.wrap}>
            {button("保存", "save", save, true)}
            {button("キャンセル", "cancel", toggle)}
          </View>
        </>
      )}
      {error && (
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={[styles.hint, { color: colors.error }]}>
          {error}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginTop: 28, gap: 10 },
  title: { fontSize: 16, fontWeight: "700" },
  hint: { fontSize: 13, lineHeight: 19 },
  card: { flexDirection: "row", alignItems: "center", borderRadius: 12, borderWidth: 1.5 },
  apply: { flex: 1, minWidth: 0, minHeight: 56, paddingHorizontal: 12, paddingVertical: 10 },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
  label: { fontSize: 15, fontWeight: "600", flexShrink: 1 },
  badge: { fontSize: 12, fontWeight: "700", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12 },
  summary: { fontSize: 12, marginTop: 2, fontVariant: ["tabular-nums"] },
  remove: { minWidth: 48, minHeight: 48, justifyContent: "center", alignItems: "center" },
  button: {
    flexGrow: 1, minHeight: 48, borderRadius: 12, borderWidth: 1.5, paddingHorizontal: 12,
    alignItems: "center", justifyContent: "center",
  },
  input: { minHeight: 48, fontSize: 16, borderRadius: 12, borderWidth: 1.5, paddingHorizontal: 12 },
  pressed: { opacity: 0.7 },
});
