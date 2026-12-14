import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import * as Haptics from "expo-haptics";
import Svg, { Circle, Line, Path } from "react-native-svg";

import type { ThemeColorPalette } from "@/constants/theme";
import { blendOver, easingGraphColors, readableTextOn } from "@/lib/editor-layout";
import {
  EASING_CURVE_PRESETS,
  findEasingCurvePreset,
  sampleEasingCurve,
  sanitizeBezierPoints,
  type EasingCurvePreset,
  type KeyframeEasing,
} from "@/lib/keyframes";

export const EASING_STEP = 0.05;
const MIN_TOUCH = 44;
const PAD = 14;
const MIN_GRAPH_HEIGHT = 150;
const MAX_GRAPH_HEIGHT = 220;

const AXES = [
  { index: 0, label: "X1", min: 0, max: 1 },
  { index: 1, label: "Y1", min: -1, max: 2 },
  { index: 2, label: "X2", min: 0, max: 1 },
  { index: 3, label: "Y2", min: -1, max: 2 },
] as const;

export type EasingCurveValue = {
  easing: KeyframeEasing;
  bezier?: [number, number, number, number];
};

type EasingCurveGraphProps = {
  colors: ThemeColorPalette;
  easing: KeyframeEasing;
  bezier?: readonly number[];
  onChange: (value: EasingCurveValue) => void;
  /** Called after any user-initiated change, e.g. for haptics. Defaults to a light impact. */
  onFeedback?: () => void;
};

/** Value an editor selection turns into: legacy presets keep their exact formula, the rest store control points. */
export function presetToCurveValue(preset: EasingCurvePreset): EasingCurveValue {
  return preset.easing === "cubic-bezier"
    ? { easing: "cubic-bezier", bezier: [...preset.bezier] }
    : { easing: preset.easing };
}

/** Control points to show for the current selection (nominal preset points for legacy easings). */
function effectivePoints(easing: KeyframeEasing, bezier?: readonly number[]): [number, number, number, number] {
  if (easing === "cubic-bezier") return sanitizeBezierPoints(bezier);
  const preset = findEasingCurvePreset(easing);
  return preset ? [...preset.bezier] : [0, 0, 1, 1];
}

export function stepBezierPoint(
  points: readonly number[],
  index: 0 | 1 | 2 | 3,
  direction: 1 | -1,
): [number, number, number, number] {
  const next = [...sanitizeBezierPoints(points)];
  next[index] = Math.round((next[index] + direction * EASING_STEP) * 100) / 100;
  return sanitizeBezierPoints(next);
}

export function EasingCurveGraph({ colors, easing, bezier, onChange, onFeedback }: EasingCurveGraphProps) {
  const [width, setWidth] = useState(280);
  const isBezier = easing === "cubic-bezier";
  const points = effectivePoints(easing, bezier);
  const activePreset = findEasingCurvePreset(easing, bezier);

  const curve = useMemo(() => sampleEasingCurve(easing, bezier, 48), [easing, bezier]);

  const { background: graphBg, curve: accent, handle: handleColor, guide } = easingGraphColors(colors);

  // Vertical range grows to keep overshoot / anticipation visible.
  const ys = [...curve.map((p) => p.y), points[1], points[3], 0, 1];
  const yMin = Math.min(-0.1, Math.min(...ys) - 0.1);
  const yMax = Math.max(1.1, Math.max(...ys) + 0.1);
  const height = Math.round(Math.min(MAX_GRAPH_HEIGHT, Math.max(MIN_GRAPH_HEIGHT, width * 0.62)));
  const sx = (x: number) => PAD + x * (width - PAD * 2);
  const sy = (y: number) => PAD + (1 - (y - yMin) / (yMax - yMin)) * (height - PAD * 2);

  const path = curve.map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.x).toFixed(2)} ${sy(p.y).toFixed(2)}`).join(" ");

  const emit = (value: EasingCurveValue) => {
    onChange(value);
    (onFeedback ?? (() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)))();
  };

  const chipBg = blendOver(colors.surface, colors.muted, 0.15);
  const stepBg = blendOver(colors.surface, colors.muted, 0.18);
  const label = activePreset ? activePreset.label : "カスタム";
  const summary = `イージングカーブ ${label}。制御点 ${points.map((v) => v.toFixed(2)).join("、")}`;

  return (
    <View>
      <View
        onLayout={(e: LayoutChangeEvent) => setWidth(Math.max(200, Math.round(e.nativeEvent.layout.width)))}
        style={[styles.graph, { backgroundColor: graphBg, borderColor: colors.border }]}
        accessible
        accessibilityRole="image"
        accessibilityLabel={summary}
      >
        <Svg width={width} height={height}>
          <Line x1={sx(0)} x2={sx(1)} y1={sy(0)} y2={sy(0)} stroke={guide} strokeWidth={1} strokeDasharray="4 4" />
          <Line x1={sx(0)} x2={sx(1)} y1={sy(1)} y2={sy(1)} stroke={guide} strokeWidth={1} strokeDasharray="4 4" />
          {isBezier && (
            <>
              <Line x1={sx(0)} y1={sy(0)} x2={sx(points[0])} y2={sy(points[1])} stroke={handleColor} strokeWidth={1.5} />
              <Line x1={sx(1)} y1={sy(1)} x2={sx(points[2])} y2={sy(points[3])} stroke={handleColor} strokeWidth={1.5} />
            </>
          )}
          <Path d={path} stroke={accent} strokeWidth={3} fill="none" strokeLinecap="round" strokeLinejoin="round" />
          <Circle cx={sx(0)} cy={sy(0)} r={4} fill={accent} />
          <Circle cx={sx(1)} cy={sy(1)} r={4} fill={accent} />
          {isBezier && (
            <>
              <Circle cx={sx(points[0])} cy={sy(points[1])} r={7} fill={handleColor} stroke={graphBg} strokeWidth={2} />
              <Circle cx={sx(points[2])} cy={sy(points[3])} r={7} fill={handleColor} stroke={graphBg} strokeWidth={2} />
            </>
          )}
        </Svg>
      </View>
      <Text style={[styles.caption, { color: colors.muted }]}>
        {isBezier
          ? `${label}（cubic-bezier ${points.map((v) => v.toFixed(2)).join(", ")}）`
          : `${label}（制御点を動かすとカスタムカーブに切り替わります）`}
      </Text>

      {/* Preset chips */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        nestedScrollEnabled
        contentContainerStyle={styles.chipRow}
        accessibilityRole="radiogroup"
      >
        {EASING_CURVE_PRESETS.map((preset) => {
          const selected = activePreset?.id === preset.id;
          const bg = selected ? colors.primary : chipBg;
          return (
            <Pressable
              key={preset.id}
              onPress={() => emit(presetToCurveValue(preset))}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={`${preset.label}、${preset.description}`}
              style={({ pressed }) => [styles.chip, { backgroundColor: bg }, pressed && { opacity: 0.7 }]}
            >
              <Text style={[styles.chipText, { color: readableTextOn(bg), fontWeight: selected ? "700" : "500" }]}>
                {preset.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {/* Numeric steppers */}
      <View style={styles.stepperGrid}>
        {AXES.map((axis) => {
          const value = points[axis.index];
          const atMin = value <= axis.min + 1e-9;
          const atMax = value >= axis.max - 1e-9;
          const change = (direction: 1 | -1) => {
            const next = stepBezierPoint(points, axis.index, direction);
            emit({ easing: "cubic-bezier", bezier: next });
          };
          return (
            <View key={axis.label} style={styles.stepper}>
              <Text style={[styles.stepperLabel, { color: colors.foreground }]}>{axis.label}</Text>
              <View style={styles.stepperControls}>
                <StepButton
                  symbol="−"
                  label={`${axis.label}を${EASING_STEP}減らす`}
                  disabled={atMin}
                  background={stepBg}
                  onPress={() => change(-1)}
                />
                <Text
                  style={[styles.stepperValue, { color: colors.foreground }]}
                  accessibilityLabel={`${axis.label} ${value.toFixed(2)}`}
                >
                  {value.toFixed(2)}
                </Text>
                <StepButton
                  symbol="+"
                  label={`${axis.label}を${EASING_STEP}増やす`}
                  disabled={atMax}
                  background={stepBg}
                  onPress={() => change(1)}
                />
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

function StepButton({
  symbol,
  label,
  disabled,
  background,
  onPress,
}: {
  symbol: string;
  label: string;
  disabled: boolean;
  background: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      style={({ pressed }) => [
        styles.stepButton,
        { backgroundColor: background },
        disabled && { opacity: 0.4 },
        pressed && { opacity: 0.7 },
      ]}
    >
      <Text style={[styles.stepSymbol, { color: readableTextOn(background) }]}>{symbol}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  graph: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    alignItems: "center",
  },
  caption: { fontSize: 11, marginTop: 6, marginBottom: 8 },
  chipRow: { gap: 8, paddingRight: 8 },
  chip: {
    minHeight: MIN_TOUCH,
    minWidth: MIN_TOUCH,
    paddingHorizontal: 14,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: { fontSize: 13 },
  stepperGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 12 },
  stepper: { flexBasis: "47%", flexGrow: 1 },
  stepperLabel: { fontSize: 12, fontWeight: "600", marginBottom: 4 },
  stepperControls: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  stepButton: {
    width: MIN_TOUCH,
    height: MIN_TOUCH,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  stepSymbol: { fontSize: 22, fontWeight: "600", lineHeight: 26 },
  stepperValue: { fontSize: 15, fontWeight: "600", minWidth: 44, textAlign: "center", fontVariant: ["tabular-nums"] },
});
