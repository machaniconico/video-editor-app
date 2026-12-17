import { Pressable, StyleSheet, Text, View } from "react-native";

import type { ThemeColorPalette } from "@/constants/theme";

type StepperRowProps = {
  label: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step?: number;
  /** Extra limits narrower than the track, such as neighbouring curve points. */
  canDecrease?: boolean;
  canIncrease?: boolean;
  colors: ThemeColorPalette;
  accent: string;
  labelBase: string;
  onChange: (next: number) => void;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function StepperRow({
  label, value, display, min, max, step = 5, canDecrease = true, canIncrease = true,
  colors, accent, labelBase, onChange,
}: StepperRowProps) {
  const decreaseDisabled = !canDecrease || value <= min;
  const increaseDisabled = !canIncrease || value >= max;
  return (
    <View style={gradingStyles.stepperRow}>
      <View style={gradingStyles.stepperHeader}>
        <Text style={[gradingStyles.stepperLabel, { color: colors.foreground }]}>{label}</Text>
        <Text style={[gradingStyles.stepperValue, { color: value === 0 ? colors.muted : accent }]}>{display}</Text>
      </View>
      <View style={gradingStyles.stepperControls}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${labelBase}${label}を下げる`}
          accessibilityState={{ disabled: decreaseDisabled }}
          disabled={decreaseDisabled}
          onPress={() => onChange(clamp(value - step, min, max))}
          style={({ pressed }) => [
            gradingStyles.stepBtn,
            { borderColor: colors.border, backgroundColor: colors.surface, opacity: decreaseDisabled ? 0.35 : pressed ? 0.7 : 1 },
          ]}
        >
          <Text style={[gradingStyles.stepGlyph, { color: colors.foreground }]}>−</Text>
        </Pressable>
        <View style={[gradingStyles.stepperTrack, { backgroundColor: colors.border }]}>
          <View
            style={[
              gradingStyles.stepperFill,
              min < 0 && max > 0
                ? value >= 0
                  ? { left: "50%", width: `${(value / max) * 50}%`, backgroundColor: colors.primary }
                  : { right: "50%", width: `${(Math.abs(value) / Math.abs(min)) * 50}%`, backgroundColor: colors.warning, left: undefined }
                : { width: `${((value - min) / (max - min)) * 100}%`, backgroundColor: colors.primary },
            ]}
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${labelBase}${label}を上げる`}
          accessibilityState={{ disabled: increaseDisabled }}
          disabled={increaseDisabled}
          onPress={() => onChange(clamp(value + step, min, max))}
          style={({ pressed }) => [
            gradingStyles.stepBtn,
            { borderColor: colors.border, backgroundColor: colors.surface, opacity: increaseDisabled ? 0.35 : pressed ? 0.7 : 1 },
          ]}
        >
          <Text style={[gradingStyles.stepGlyph, { color: colors.foreground }]}>+</Text>
        </Pressable>
      </View>
    </View>
  );
}

export const gradingStyles = StyleSheet.create({
  stepperRow: { gap: 4 },
  stepperHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  stepperLabel: { fontSize: 13, fontWeight: "600" },
  stepperValue: { fontSize: 13, fontWeight: "700", fontVariant: ["tabular-nums"] },
  stepperControls: { flexDirection: "row", alignItems: "center", gap: 8 },
  stepBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 8,
  },
  stepGlyph: { fontSize: 18, fontWeight: "700" },
  stepperTrack: { flex: 1, height: 6, borderRadius: 3, overflow: "hidden", position: "relative" },
  stepperFill: { position: "absolute", top: 0, bottom: 0, borderRadius: 3 },
  resetRow: { flexDirection: "row", gap: 8 },
  resetButton: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
  },
  resetText: { fontSize: 12, fontWeight: "700" },
});
