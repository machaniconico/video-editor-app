import AsyncStorage from "@react-native-async-storage/async-storage";
import { useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, TextInput, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { CustomPresetBar } from "@/components/editor/custom-preset-bar";
import { ColorGradingControls } from "@/components/editor/color-grading-controls";
import { VideoScopesPanel } from "@/components/editor/video-scopes-panel";
import { deleteColorPreset, saveColorPreset, type CustomColorPreset } from "@/lib/custom-presets";
import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { VideoEffect, VideoProject, ColorAdjustments, ColorAdjustmentKey } from "@/lib/editor-context";
import { VIDEO_EFFECT_PRESETS, COLOR_ADJUSTMENT_LABELS, DEFAULT_COLOR_ADJUSTMENTS } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { DEFAULT_SPLIT_RATIO, buildBypassedLookProject, type ColorCompareMode } from "@/lib/color-compare";

/** Subset of the editor screen's stylesheet used by the look panels. */
type LookPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  sliderRow: ViewStyle;
  sliderLabel: TextStyle;
  sliderTrack: ViewStyle;
  sliderFill: ViewStyle;
  fineBtn: ViewStyle;
  numberInput: TextStyle;
  effectRow: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type LookPanelProps = {
  colors: ThemeColorPalette;
  styles: LookPanelStyles;
  onApply: () => void;
};

type EffectsPanelProps = LookPanelProps & {
  effects: VideoEffect[];
  setEffects: Dispatch<SetStateAction<VideoEffect[]>>;
  toggleEffect: (type: VideoEffect["type"]) => void;
  updateEffectIntensity: (type: VideoEffect["type"], intensity: number) => void;
};

export function EffectsPanel({ colors, styles, onApply, effects, setEffects, toggleEffect, updateEffectIntensity }: EffectsPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>エフェクト</Text>
        <Text style={{ color: colors.muted, fontSize: 12, marginBottom: 12 }}>
          タップで有効/無効。スライダーで強度調整。
        </Text>

        {VIDEO_EFFECT_PRESETS.map((preset) => {
          const active = effects.find((e) => e.type === preset.type);
          return (
            <View key={preset.type} style={{ marginBottom: 12 }}>
              <Pressable
                onPress={() => {
                  toggleEffect(preset.type);
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                }}
                style={({ pressed }) => [
                  styles.effectRow,
                  {
                    borderColor: active ? colors.primary : colors.border,
                    backgroundColor: active ? `${colors.primary}10` : "transparent",
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <IconSymbol name={preset.icon as any} size={20} color={active ? accent : colors.muted} />
                <View style={{ flex: 1, marginLeft: 10 }}>
                  <Text style={{ color: active ? accent : colors.foreground, fontSize: 14, fontWeight: "600" }}>
                    {preset.label}
                  </Text>
                  <Text style={{ color: colors.muted, fontSize: 11 }}>{preset.description}</Text>
                </View>
                {active && (
                  <Text style={{ color: accent, fontSize: 12, fontWeight: "700" }}>{active.intensity}%</Text>
                )}
              </Pressable>

              {/* Intensity slider when active */}
              {active && (
                <View style={styles.sliderRow}>
                  <Text style={[styles.sliderLabel, { color: colors.muted }]}>強度</Text>
                  <Pressable onPress={() => updateEffectIntensity(preset.type, Math.max(0, active.intensity - 5))} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                    <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
                  </Pressable>
                  <View style={styles.sliderTrack}>
                    <View style={[styles.sliderFill, { width: `${active.intensity}%`, backgroundColor: colors.primary }]} />
                  </View>
                  <Pressable onPress={() => updateEffectIntensity(preset.type, Math.min(100, active.intensity + 5))} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                    <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
                  </Pressable>
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", width: 36, textAlign: "center" }}>{active.intensity}%</Text>
                </View>
              )}
            </View>
          );
        })}

        {effects.length > 0 && (
          <Pressable
            onPress={() => {
              setEffects([]);
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            }}
            style={({ pressed }) => [
              styles.applyBtn,
              { backgroundColor: colors.error },
              pressed && { opacity: 0.8 },
            ]}
          >
            <Text style={[styles.applyBtnText, { color: readableTextOn(colors.error) }]}>すべてクリア</Text>
          </Pressable>
        )}

        <Pressable
          onPress={onApply}
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.primary, marginTop: 8 },
            pressed && { opacity: 0.9, transform: [{ scale: 0.97 }] },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

type ColorPanelProps = LookPanelProps & {
  colorAdj: ColorAdjustments;
  filterId: string;
  filterIntensity: number;
  customLutData: string | undefined;
  customLutName: string | undefined;
  onApplyPreset: (preset: CustomColorPreset) => void;
  setColorAdj: Dispatch<SetStateAction<ColorAdjustments>>;
  updateColorAdj: (key: ColorAdjustmentKey, value: number) => void;
  project?: VideoProject | null;
  currentTime?: number;
  /** Before / after comparison (view-only, owned by the editor screen). */
  compareMode?: ColorCompareMode;
  compareSplitRatio?: number;
  onChangeCompareMode?: (mode: ColorCompareMode) => void;
  onChangeCompareSplitRatio?: (ratio: number) => void;
  /** False when there is no look to compare against the original. */
  hasActiveLook?: boolean;
};

function ComparedScopes({ colors, project, currentTime, colorAdj }: {
  colors: ThemeColorPalette;
  project: VideoProject | null | undefined;
  currentTime: number | undefined;
  colorAdj: ColorAdjustments;
}) {
  return <VideoScopesPanel colors={colors} project={project} currentTime={currentTime} colorAdjustments={colorAdj} />;
}

const COMPARE_OPTIONS: readonly { mode: ColorCompareMode; label: string; hint: string }[] = [
  { mode: "off", label: "調整後", hint: "調整を反映した映像を表示" },
  { mode: "before", label: "原画", hint: "調整を外した元の映像を表示" },
  { mode: "split", label: "分割比較", hint: "停止中のプレビューを境界線で原画と調整後に分けて表示（再生すると通常表示に戻ります）" },
];

/** 3-way before / after switch. Changes the view only: never the project, never the undo history. */
function CompareModeControl({ colors, mode, splitRatio, enabled, onChangeMode, onChangeSplitRatio }: {
  colors: ThemeColorPalette;
  mode: ColorCompareMode;
  splitRatio: number;
  enabled: boolean;
  onChangeMode: (mode: ColorCompareMode) => void;
  onChangeSplitRatio?: (ratio: number) => void;
}) {
  const selectedBackground = colors.primary;
  const selectedText = readableTextOn(selectedBackground);
  return (
    <View style={{ marginBottom: 12 }}>
      <View
        accessibilityRole="tablist"
        accessibilityLabel="調整前後の比較"
        style={{ flexDirection: "row", borderRadius: 12, borderWidth: 1, borderColor: colors.border, padding: 3, gap: 3 }}
      >
        {COMPARE_OPTIONS.map(({ mode: optionMode, label, hint }) => {
          const selected = mode === optionMode;
          // Going back to the graded view must always work, even after the look disappeared.
          const disabled = !enabled && optionMode !== "off";
          return (
            <Pressable
              key={optionMode}
              testID={`color-compare-${optionMode}`}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityHint={disabled ? "調整が加わっていないため比較できません" : hint}
              accessibilityState={{ selected, disabled }}
              disabled={disabled}
              onPress={() => onChangeMode(optionMode)}
              style={({ pressed }) => [
                {
                  flex: 1, minHeight: 44, borderRadius: 9, alignItems: "center", justifyContent: "center", paddingHorizontal: 6,
                  backgroundColor: selected ? selectedBackground : disabled ? `${colors.surface}80` : "transparent",
                  opacity: disabled ? 0.35 : pressed ? 0.7 : 1,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={1.3}
                style={{ color: selected ? selectedText : disabled ? colors.muted : colors.foreground, fontSize: 13, fontWeight: selected ? "700" : "600" }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {!enabled ? (
        <Text style={{ color: colors.muted, fontSize: 11, marginTop: 6 }}>
          フィルターや色調整を加えると、原画との比較ができます。
        </Text>
      ) : mode === "split" ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 6 }}>
          <Text style={{ color: colors.muted, fontSize: 11, flex: 1 }}>
            プレビューの境界線をドラッグ（左：原画 / 右：調整後）。停止中のフレームで比較し、再生を始めると比較を終了して通常表示に戻ります。
          </Text>
          {onChangeSplitRatio && (
            <Pressable
              testID="color-compare-split-center"
              accessibilityRole="button"
              accessibilityLabel={`境界線を中央に戻す（現在 ${Math.round(splitRatio * 100)}%）`}
              onPress={() => onChangeSplitRatio(DEFAULT_SPLIT_RATIO)}
              style={({ pressed }) => [{ minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 }, pressed && { opacity: 0.6 }]}
            >
              <Text style={{ color: colors.muted, fontSize: 12, fontWeight: "600" }}>中央 ({Math.round(splitRatio * 100)}%)</Text>
            </Pressable>
          )}
        </View>
      ) : mode === "before" ? (
        <Text style={{ color: colors.muted, fontSize: 11, marginTop: 6 }}>
          原画を表示中。スコープも調整前の値です。
        </Text>
      ) : null}
    </View>
  );
}

const adjustmentTarget = { minWidth: 44, minHeight: 44, justifyContent: "center" as const };

export function ColorAdjustmentRows({
  colors, styles, colorAdj, updateColorAdj, testPrefix,
}: Pick<ColorPanelProps, "colors" | "styles" | "colorAdj" | "updateColorAdj"> & { testPrefix?: string }) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const actionProps = (key: ColorAdjustmentKey, action: string, label: string, disabled = false) => testPrefix ? {
    testID: `${testPrefix}-${key}-${action}`,
    accessibilityRole: "button" as const,
    accessibilityLabel: label,
    accessibilityState: { disabled },
    disabled,
  } : {};
  return (<>
    {(Object.keys(COLOR_ADJUSTMENT_LABELS) as ColorAdjustmentKey[]).map((key) => {
      const config = COLOR_ADJUSTMENT_LABELS[key];
      const value = colorAdj[key];
      const isDefault = value === DEFAULT_COLOR_ADJUSTMENTS[key];
      const range = config.max - config.min;
      const pct = ((value - config.min) / range) * 100;

      return (
        <View key={key} style={{ marginBottom: 12 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <IconSymbol name={config.icon as any} size={14} color={isDefault ? colors.muted : accent} />
              <Text style={{ color: isDefault ? colors.muted : colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {config.label}
              </Text>
            </View>
            <Pressable
              {...actionProps(key, "reset", `${config.label}をリセット`)}
              style={testPrefix ? adjustmentTarget : undefined}
              onPress={() => updateColorAdj(key, DEFAULT_COLOR_ADJUSTMENTS[key])}
            >
              <Text style={{ color: isDefault ? colors.muted : accent, fontSize: 12, fontWeight: "600" }}>
                {value}{isDefault ? "" : " ↺"}
              </Text>
            </Pressable>
          </View>
          <View style={styles.sliderRow}>
            <Pressable {...actionProps(key, "minus", `${config.label}を下げる`, value <= config.min)} onPress={() => updateColorAdj(key, Math.max(config.min, value - 1))} style={({ pressed }) => [styles.fineBtn, testPrefix && adjustmentTarget, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
            </Pressable>
            <View style={styles.sliderTrack}>
              {/* Center line for bipolar sliders */}
              {config.min < 0 && (
                <View style={{ position: "absolute", left: "50%", top: 4, bottom: 4, width: 1, backgroundColor: `${colors.muted}40` }} />
              )}
              <View
                style={[
                  styles.sliderFill,
                  config.min < 0
                    ? value >= 0
                      ? { left: "50%", width: `${(value / config.max) * 50}%`, backgroundColor: colors.primary }
                      : { right: "50%", width: `${(Math.abs(value) / Math.abs(config.min)) * 50}%`, backgroundColor: colors.warning, left: undefined }
                    : { width: `${pct}%`, backgroundColor: colors.primary },
                ]}
              />
            </View>
            <Pressable {...actionProps(key, "plus", `${config.label}を上げる`, value >= config.max)} onPress={() => updateColorAdj(key, Math.min(config.max, value + 1))} style={({ pressed }) => [styles.fineBtn, testPrefix && adjustmentTarget, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
            </Pressable>
            <TextInput
              {...(testPrefix ? { testID: `${testPrefix}-${key}-value`, accessibilityRole: "spinbutton" as const, accessibilityLabel: config.label } : {})}
              value={String(value)}
              onChangeText={(val) => {
                const n = parseInt(val);
                if (!isNaN(n)) updateColorAdj(key, Math.max(config.min, Math.min(config.max, n)));
              }}
              keyboardType="numbers-and-punctuation"
              style={[styles.numberInput, testPrefix && adjustmentTarget, { color: colors.foreground, borderColor: colors.border }]}
            />
          </View>
        </View>
      );
    })}
  </>);
}

export function ColorPanel({
  colors, styles, onApply, colorAdj, setColorAdj, updateColorAdj, filterId, filterIntensity, customLutData, customLutName, onApplyPreset, project, currentTime,
  compareMode = "off", compareSplitRatio = DEFAULT_SPLIT_RATIO, onChangeCompareMode, onChangeCompareSplitRatio, hasActiveLook = true,
}: ColorPanelProps) {
  const setHsl = (next: ColorAdjustments["hsl"]) => setColorAdj((prev) => {
    const updated = { ...prev };
    if (next) updated.hsl = next;
    else delete updated.hsl;
    return updated;
  });
  const setColorWheels = (next: ColorAdjustments["colorWheels"]) => setColorAdj((prev) => {
    const updated = { ...prev };
    if (next) updated.colorWheels = next;
    else delete updated.colorWheels;
    return updated;
  });
  const setToneCurves = (next: ColorAdjustments["toneCurves"]) => setColorAdj((prev) => {
    const updated = { ...prev };
    if (next) updated.toneCurves = next;
    else delete updated.toneCurves;
    return updated;
  });
  // The scopes follow the comparison without touching the project: "Before" measures a look-free copy.
  const scopesProject = useMemo(
    () => (project && compareMode === "before" ? buildBypassedLookProject(project) : project),
    [project, compareMode],
  );
  // A held curve point or wheel handle must not scroll the panel.
  const [gradingHeld, setGradingHeld] = useState(false);
  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled keyboardShouldPersistTaps="handled" scrollEnabled={!gradingHeld}>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>カラー調整</Text>

        {onChangeCompareMode && (
          <CompareModeControl
            colors={colors}
            mode={compareMode}
            splitRatio={compareSplitRatio}
            enabled={hasActiveLook}
            onChangeMode={onChangeCompareMode}
            onChangeSplitRatio={onChangeCompareSplitRatio}
          />
        )}

        {/* "Before" measures the original: look-free project, default adjustments. */}
        <ComparedScopes
          colors={colors}
          project={scopesProject}
          currentTime={currentTime}
          colorAdj={compareMode === "before" ? DEFAULT_COLOR_ADJUSTMENTS : colorAdj}
        />

        <View style={{ marginBottom: 12 }}>
          <CustomPresetBar
            label="カラープリセット"
            read={(store) => store.colorPresets}
            save={(name) => saveColorPreset(AsyncStorage, { name, colorAdjustments: colorAdj, filterId, filterIntensity, customLutData, customLutName })}
            remove={(id) => deleteColorPreset(AsyncStorage, id)}
            apply={onApplyPreset}
          />
        </View>
        <ColorAdjustmentRows colors={colors} styles={styles} colorAdj={colorAdj} updateColorAdj={updateColorAdj} />
        <ColorGradingControls
          colors={colors}
          hsl={colorAdj.hsl}
          colorWheels={colorAdj.colorWheels}
          toneCurves={colorAdj.toneCurves}
          onChangeHsl={setHsl}
          onChangeColorWheels={setColorWheels}
          onChangeToneCurves={setToneCurves}
          onInteractionChange={setGradingHeld}
        />

        {/* Reset all */}
        <Pressable
          onPress={() => {
            setColorAdj({ ...DEFAULT_COLOR_ADJUSTMENTS });
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          }}
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.error },
            pressed && { opacity: 0.8 },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.error) }]}>リセット</Text>
        </Pressable>

        <Pressable
          onPress={onApply}
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.primary, marginTop: 8 },
            pressed && { opacity: 0.9, transform: [{ scale: 0.97 }] },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
