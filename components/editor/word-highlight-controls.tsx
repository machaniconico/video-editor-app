import { Pressable, StyleSheet, Text, View } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { readableTextOn } from "@/lib/editor-layout";
import {
  WORD_HIGHLIGHT_PRESETS, wordHighlightFromPreset, wordHighlightPresetOf, type WordHighlightStyle,
} from "@/lib/text-animation";

type WordHighlightControlsProps = {
  colors: ThemeColorPalette;
  value: WordHighlightStyle | undefined;
  onChange: (next: WordHighlightStyle | undefined) => void;
  /** Disambiguates accessibility labels when several instances exist on screen. */
  scopeLabel?: string;
};

/**
 * Karaoke word-highlight toggle + colour presets. Every control is >= 44x44 and wraps instead of scrolling,
 * so nothing is clipped at 320px. State is never conveyed by colour alone (switch text + check mark).
 */
export function WordHighlightControls({ colors, value, onChange, scopeLabel = "" }: WordHighlightControlsProps) {
  const enabled = value?.enabled === true;
  const selectedPreset = wordHighlightPresetOf(value);
  const onColors = readableTextOn(colors.primary);

  return (
    <View style={styles.wrap}>
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel={`${scopeLabel}単語ハイライト（カラオケ）`}
        accessibilityState={{ checked: enabled }}
        onPress={() => onChange(enabled ? { ...(value as WordHighlightStyle), enabled: false } : { ...wordHighlightFromPreset(selectedPreset?.id), ...value, enabled: true })}
        style={({ pressed }) => [styles.switchRow, { borderColor: enabled ? colors.primary : colors.border, backgroundColor: colors.surface }, pressed && { opacity: 0.8 }]}
      >
        <Text style={[styles.switchLabel, { color: colors.foreground }]}>単語ハイライト（カラオケ）</Text>
        <View style={[styles.pill, { backgroundColor: enabled ? colors.primary : colors.background, borderColor: enabled ? colors.primary : colors.border }]}>
          <Text style={{ color: enabled ? onColors : colors.foreground, fontSize: 12, fontWeight: "700" }}>{enabled ? "オン" : "オフ"}</Text>
        </View>
      </Pressable>
      <View style={styles.presets} accessibilityRole="radiogroup" accessibilityLabel={`${scopeLabel}ハイライトの色`}>
        {WORD_HIGHLIGHT_PRESETS.map((preset) => {
          const checked = enabled && selectedPreset?.id === preset.id;
          return (
            <Pressable
              key={preset.id}
              accessibilityRole="radio"
              accessibilityLabel={`${preset.label}`}
              accessibilityState={{ checked }}
              onPress={() => onChange({ ...wordHighlightFromPreset(preset.id), activeScale: value?.activeScale })}
              style={({ pressed }) => [
                styles.chip,
                { borderColor: checked || pressed ? colors.primary : colors.border, borderWidth: checked ? 2 : 1, backgroundColor: colors.surface },
              ]}
            >
              <View style={[styles.swatch, { backgroundColor: preset.activeBackgroundColor }]}>
                <Text style={{ color: preset.activeColor, fontSize: 15, fontWeight: "800" }}>Aa</Text>
              </View>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: checked ? "700" : "500" }}>{preset.label}</Text>
              {checked && (
                <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
                  <IconSymbol name="checkmark" size={14} color={colors.foreground} />
                </View>
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

type AnimationDurationStepperProps = {
  colors: ThemeColorPalette;
  label: string;
  value: number;
  onChange: (next: number) => void;
  min?: number;
  max?: number;
  step?: number;
};

/** − / value / + stepper for an animation length in seconds (44x44 targets, wraps at narrow widths). */
export function AnimationDurationStepper({ colors, label, value, onChange, min = 0.1, max = 3, step = 0.1 }: AnimationDurationStepperProps) {
  const set = (next: number) => onChange(Math.min(max, Math.max(min, Math.round(next * 100) / 100)));
  const current = Number.isFinite(value) ? value : 0.5;
  const display = `${current.toFixed(1)}秒`;
  return (
    <View style={styles.stepperRow}>
      <Text style={[styles.stepperLabel, { color: colors.foreground }]}>{label}</Text>
      <View style={styles.stepperControls}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${label}を短くする`}
          disabled={current <= min}
          onPress={() => set(current - step)}
          style={({ pressed }) => [styles.stepBtn, { borderColor: colors.border, backgroundColor: colors.surface, opacity: current <= min ? 0.4 : pressed ? 0.7 : 1 }]}
        >
          <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>−</Text>
        </Pressable>
        <Text accessibilityLabel={`${label} ${display}`} accessibilityLiveRegion="polite" style={[styles.stepValue, { color: colors.foreground }]}>{display}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${label}を長くする`}
          disabled={current >= max}
          onPress={() => set(current + step)}
          style={({ pressed }) => [styles.stepBtn, { borderColor: colors.border, backgroundColor: colors.surface, opacity: current >= max ? 0.4 : pressed ? 0.7 : 1 }]}
        >
          <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>+</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  switchRow: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderRadius: 8 },
  switchLabel: { flexShrink: 1, fontSize: 14, fontWeight: "600" },
  pill: { minHeight: 28, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 10, borderWidth: 1, borderRadius: 14 },
  presets: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, borderRadius: 8 },
  swatch: { minWidth: 32, height: 28, alignItems: "center", justifyContent: "center", paddingHorizontal: 4, borderRadius: 6 },
  stepperRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10 },
  stepperLabel: { flexShrink: 1, fontSize: 13, fontWeight: "600" },
  stepperControls: { flexDirection: "row", alignItems: "center", gap: 6 },
  stepBtn: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderWidth: 1, borderRadius: 8 },
  stepValue: { minWidth: 52, textAlign: "center", fontSize: 14, fontWeight: "600" },
});
