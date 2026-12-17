import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { ColorWheelPad, hueColor, type WheelValue } from "@/components/editor/color-wheel-pad";
import { gradingStyles, StepperRow } from "@/components/editor/grading-primitives";
import { ToneCurveEditor } from "@/components/editor/tone-curve-editor";
import type { ThemeColorPalette } from "@/constants/theme";
import {
  COLOR_WHEEL_TINT_PRESETS,
  COLOR_WHEEL_ZONES,
  HSL_BANDS,
  type ColorWheelAdjustments,
  type ColorWheelPoint,
  type ColorWheelZone,
  type HslAdjustments,
  type HslBandAdjustment,
  type HslBandId,
} from "@/lib/engine/hsl-color";
import type { ToneCurveAdjustments } from "@/lib/engine/tone-curves";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

type ColorGradingControlsProps = {
  colors: ThemeColorPalette;
  hsl?: HslAdjustments;
  colorWheels?: ColorWheelAdjustments;
  toneCurves?: ToneCurveAdjustments;
  onChangeHsl: (next: HslAdjustments | undefined) => void;
  onChangeColorWheels: (next: ColorWheelAdjustments | undefined) => void;
  onChangeToneCurves: (next: ToneCurveAdjustments | undefined) => void;
  /** True while a graph or wheel handle is held, so the parent can stop scrolling. */
  onInteractionChange?: (active: boolean) => void;
};

type Section = "hsl" | "wheels" | "curves";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const finiteOrZero = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const clampFinite = (value: unknown, min: number, max: number) => clamp(finiteOrZero(value), min, max);
const normalizeHue = (value: number) => (((finiteOrZero(value) % 360) + 360) % 360);
const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);

/** Selective HSL (8 hue bands), 3-way colour wheels and tone curves. Every target is at least 44x44. */
export function ColorGradingControls({
  colors, hsl, colorWheels, toneCurves, onChangeHsl, onChangeColorWheels, onChangeToneCurves, onInteractionChange,
}: ColorGradingControlsProps) {
  const [section, setSection] = useState<Section>("hsl");
  const [bandId, setBandId] = useState<HslBandId>("red");
  const [zoneId, setZoneId] = useState<ColorWheelZone>("shadows");
  const [wheelDraft, setWheelDraft] = useState<(WheelValue & { zone: ColorWheelZone }) | null>(null);
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const activeSurface = blendOver(colors.surface, colors.primary, 0.14);

  const bandValue = hsl?.[bandId] ?? {};
  const bandHue = clampFinite(bandValue.hue, -100, 100);
  const bandSat = clampFinite(bandValue.saturation, -100, 100);
  const bandLum = clampFinite(bandValue.luminance, -100, 100);

  const updateBand = (patch: Partial<HslBandAdjustment>) => {
    const nextBand: HslBandAdjustment = {
      hue: clampFinite(patch.hue ?? bandHue, -100, 100),
      saturation: clampFinite(patch.saturation ?? bandSat, -100, 100),
      luminance: clampFinite(patch.luminance ?? bandLum, -100, 100),
    };
    const next: HslAdjustments = { ...(hsl ?? {}) };
    if (nextBand.hue === 0 && nextBand.saturation === 0 && nextBand.luminance === 0) {
      delete next[bandId];
    } else {
      next[bandId] = nextBand;
    }
    onChangeHsl(Object.keys(next).length > 0 ? next : undefined);
  };

  const resetBand = () => {
    if (!hsl?.[bandId]) return;
    const next: HslAdjustments = { ...(hsl ?? {}) };
    delete next[bandId];
    onChangeHsl(Object.keys(next).length > 0 ? next : undefined);
  };

  const point: ColorWheelPoint = colorWheels?.[zoneId] ?? { hue: 0, strength: 0, luminance: 0 };
  const wheelHue = normalizeHue(point.hue ?? 0);
  const wheelStrength = clampFinite(point.strength, 0, 100);
  const wheelLum = clampFinite(point.luminance, -100, 100);

  const updateZone = (patch: Partial<ColorWheelPoint>) => {
    const nextPoint: ColorWheelPoint = {
      hue: normalizeHue(patch.hue ?? wheelHue),
      strength: clampFinite(patch.strength ?? wheelStrength, 0, 100),
      luminance: clampFinite(patch.luminance ?? wheelLum, -100, 100),
    };
    onChangeColorWheels({ ...(colorWheels ?? {}), [zoneId]: nextPoint });
  };

  // While the pad is dragged, every readout follows it; the look is committed on release.
  const draft = wheelDraft?.zone === zoneId ? wheelDraft : null;
  const shownHue = draft?.hue ?? wheelHue;
  const shownStrength = draft?.strength ?? wheelStrength;

  const stepWheelHue = (direction: -1 | 1) => {
    // Starting to rotate the hue on an inactive zone gives it a visible default tint.
    const strength = wheelStrength === 0 && wheelLum === 0 ? 25 : wheelStrength;
    updateZone({ hue: normalizeHue(wheelHue + direction * 15), strength });
  };

  const resetZone = () => {
    if (!colorWheels?.[zoneId]) return;
    const next: ColorWheelAdjustments = { ...(colorWheels ?? {}) };
    delete next[zoneId];
    onChangeColorWheels(Object.keys(next).length > 0 ? next : undefined);
  };

  const sectionTab = (id: Section, label: string, accessibilityLabel: string) => {
    const active = section === id;
    return (
      <Pressable
        key={id}
        accessibilityRole="tab"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected: active }}
        onPress={() => setSection(id)}
        style={({ pressed }) => [
          styles.sectionTab,
          {
            borderColor: active ? colors.primary : colors.border,
            backgroundColor: active ? activeSurface : colors.surface,
            opacity: pressed ? 0.8 : 1,
          },
        ]}
      >
        <Text style={{ color: active ? accent : colors.muted, fontSize: 13, fontWeight: active ? "700" : "600" }}>
          {label}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={styles.root}>
      <View style={styles.sectionTabs} accessibilityRole="tablist">
        {sectionTab("hsl", "HSL", "HSL 選択カラー")}
        {sectionTab("wheels", "ホイール", "カラーホイール")}
        {sectionTab("curves", "トーンカーブ", "トーンカーブ")}
      </View>

      {section === "hsl" ? (
        <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <View style={styles.bandGrid} accessibilityRole="radiogroup" accessibilityLabel="HSL カラーバンド">
            {HSL_BANDS.map((band) => {
              const selected = band.id === bandId;
              const active = hsl?.[band.id] !== undefined;
              return (
                <Pressable
                  key={band.id}
                  accessibilityRole="radio"
                  accessibilityLabel={`${band.label}${active ? "（調整中）" : ""}`}
                  accessibilityState={{ checked: selected }}
                  onPress={() => setBandId(band.id)}
                  style={({ pressed }) => [
                    styles.bandChip,
                    {
                      borderColor: selected ? colors.primary : colors.border,
                      borderWidth: selected ? 2 : 1,
                      backgroundColor: selected ? activeSurface : colors.surface,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <View style={[styles.bandSwatch, { backgroundColor: band.swatchHex, borderColor: colors.border }]} />
                  <Text style={{ color: selected ? accent : colors.foreground, fontSize: 11, fontWeight: selected ? "700" : "500" }}>
                    {band.label}
                  </Text>
                  {active && <View style={[styles.activeDot, { backgroundColor: accent }]} />}
                </Pressable>
              );
            })}
          </View>

          <StepperRow
            label="色相"
            value={bandHue}
            display={signed(Math.round(bandHue))}
            min={-100}
            max={100}
            colors={colors}
            accent={accent}
            labelBase={`${HSL_BANDS.find((band) => band.id === bandId)?.label ?? ""}の`}
            onChange={(next) => updateBand({ hue: next })}
          />
          <StepperRow
            label="彩度"
            value={bandSat}
            display={signed(Math.round(bandSat))}
            min={-100}
            max={100}
            colors={colors}
            accent={accent}
            labelBase={`${HSL_BANDS.find((band) => band.id === bandId)?.label ?? ""}の`}
            onChange={(next) => updateBand({ saturation: next })}
          />
          <StepperRow
            label="輝度"
            value={bandLum}
            display={signed(Math.round(bandLum))}
            min={-100}
            max={100}
            colors={colors}
            accent={accent}
            labelBase={`${HSL_BANDS.find((band) => band.id === bandId)?.label ?? ""}の`}
            onChange={(next) => updateBand({ luminance: next })}
          />

          <View style={gradingStyles.resetRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="選択中のバンドをリセット"
              accessibilityState={{ disabled: !hsl?.[bandId] }}
              disabled={!hsl?.[bandId]}
              onPress={resetBand}
              style={({ pressed }) => [
                gradingStyles.resetButton,
                { borderColor: colors.border, backgroundColor: colors.background, opacity: !hsl?.[bandId] ? 0.4 : pressed ? 0.7 : 1 },
              ]}
            >
              <Text style={[gradingStyles.resetText, { color: colors.foreground }]}>バンドをリセット</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="すべての HSL 調整をリセット"
              accessibilityState={{ disabled: !hsl }}
              disabled={!hsl}
              onPress={() => onChangeHsl(undefined)}
              style={({ pressed }) => [
                gradingStyles.resetButton,
                { borderColor: colors.error, backgroundColor: hsl ? colors.error : colors.background, opacity: hsl ? (pressed ? 0.8 : 1) : 0.4 },
              ]}
            >
              <Text style={[gradingStyles.resetText, { color: hsl ? readableTextOn(colors.error) : colors.foreground }]}>すべてリセット</Text>
            </Pressable>
          </View>
        </View>
      ) : section === "wheels" ? (
        <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <View style={styles.zoneTabs} accessibilityRole="tablist">
            {COLOR_WHEEL_ZONES.map((zone) => {
              const selected = zone.id === zoneId;
              const activePoint = colorWheels?.[zone.id];
              const active = Boolean(activePoint && (clampFinite(activePoint.strength, 0, 100) > 0 || clampFinite(activePoint.luminance, -100, 100) !== 0));
              return (
                <Pressable
                  key={zone.id}
                  accessibilityRole="tab"
                  accessibilityLabel={`${zone.label}${active ? "（調整中）" : ""}`}
                  accessibilityState={{ selected }}
                  onPress={() => setZoneId(zone.id)}
                  style={({ pressed }) => [
                    styles.zoneTab,
                    {
                      borderColor: selected ? colors.primary : colors.border,
                      borderWidth: selected ? 2 : 1,
                      backgroundColor: selected ? activeSurface : colors.surface,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Text style={{ color: selected ? accent : colors.foreground, fontSize: 12, fontWeight: selected ? "700" : "500" }}>
                      {zone.label}
                    </Text>
                    {active && <View style={[styles.activeDot, { backgroundColor: accent }]} />}
                  </View>
                </Pressable>
              );
            })}
          </View>

          <ColorWheelPad
            colors={colors}
            hue={shownHue}
            strength={shownStrength}
            label={COLOR_WHEEL_ZONES.find((zone) => zone.id === zoneId)?.label ?? ""}
            sessionKey={zoneId}
            onPreview={(value) => setWheelDraft(value && { ...value, zone: zoneId })}
            onCommit={updateZone}
            onInteractionChange={onInteractionChange}
          />

          <View style={styles.presetWrap} accessibilityRole="radiogroup" accessibilityLabel="クイックティント">
            {COLOR_WHEEL_TINT_PRESETS.map((preset) => {
              const selected = preset.strength === 0
                ? wheelStrength === 0
                : wheelStrength === preset.strength && Math.round(wheelHue) === preset.hue;
              return (
                <Pressable
                  key={preset.id}
                  accessibilityRole="radio"
                  accessibilityLabel={preset.label}
                  accessibilityState={{ checked: selected }}
                  onPress={() => updateZone({ hue: preset.hue, strength: preset.strength })}
                  style={({ pressed }) => [
                    styles.presetChip,
                    {
                      borderColor: selected ? colors.primary : colors.border,
                      borderWidth: selected ? 2 : 1,
                      backgroundColor: selected ? activeSurface : colors.surface,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.presetDot,
                      preset.strength === 0
                        ? { backgroundColor: "transparent", borderColor: colors.muted, borderWidth: 1 }
                        : { backgroundColor: hueColor(preset.hue) },
                    ]}
                  />
                  <Text style={{ color: selected ? accent : colors.foreground, fontSize: 11, fontWeight: selected ? "700" : "500" }}>
                    {preset.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <StepperRowIconlessHue
            colors={colors}
            accent={accent}
            hue={shownHue}
            onStep={stepWheelHue}
          />

          <StepperRow
            label="色の強さ"
            value={shownStrength}
            display={`${Math.round(shownStrength)}`}
            min={0}
            max={100}
            colors={colors}
            accent={accent}
            labelBase="カラーホイールの"
            onChange={(next) => updateZone({ strength: next })}
          />
          <StepperRow
            label="明るさ"
            value={wheelLum}
            display={signed(Math.round(wheelLum))}
            min={-100}
            max={100}
            colors={colors}
            accent={accent}
            labelBase="カラーホイールの"
            onChange={(next) => updateZone({ luminance: next })}
          />

          <View style={gradingStyles.resetRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="選択中のゾーンをリセット"
              accessibilityState={{ disabled: !colorWheels?.[zoneId] }}
              disabled={!colorWheels?.[zoneId]}
              onPress={resetZone}
              style={({ pressed }) => [
                gradingStyles.resetButton,
                { borderColor: colors.border, backgroundColor: colors.background, opacity: !colorWheels?.[zoneId] ? 0.4 : pressed ? 0.7 : 1 },
              ]}
            >
              <Text style={[gradingStyles.resetText, { color: colors.foreground }]}>ゾーンをリセット</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="すべてのカラーホイール調整をリセット"
              accessibilityState={{ disabled: !colorWheels }}
              disabled={!colorWheels}
              onPress={() => onChangeColorWheels(undefined)}
              style={({ pressed }) => [
                gradingStyles.resetButton,
                { borderColor: colors.error, backgroundColor: colorWheels ? colors.error : colors.background, opacity: colorWheels ? (pressed ? 0.8 : 1) : 0.4 },
              ]}
            >
              <Text style={[gradingStyles.resetText, { color: colorWheels ? readableTextOn(colors.error) : colors.foreground }]}>すべてリセット</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <ToneCurveEditor
            colors={colors}
            curves={toneCurves}
            onChange={onChangeToneCurves}
            onInteractionChange={onInteractionChange}
          />
        </View>
      )}
    </View>
  );
}

type WheelHueRowProps = {
  colors: ThemeColorPalette;
  accent: string;
  hue: number;
  onStep: (direction: -1 | 1) => void;
};

function StepperRowIconlessHue({ colors, accent, hue, onStep }: WheelHueRowProps) {
  const rounded = Math.round(hue);
  return (
    <View style={gradingStyles.stepperRow}>
      <View style={gradingStyles.stepperHeader}>
        <Text style={[gradingStyles.stepperLabel, { color: colors.foreground }]}>色相角</Text>
        <Text style={[gradingStyles.stepperValue, { color: accent }]}>{rounded}°</Text>
      </View>
      <View style={gradingStyles.stepperControls}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="色相角を下げる"
          onPress={() => onStep(-1)}
          style={({ pressed }) => [gradingStyles.stepBtn, { borderColor: colors.border, backgroundColor: colors.surface, opacity: pressed ? 0.7 : 1 }]}
        >
          <Text style={[gradingStyles.stepGlyph, { color: colors.foreground }]}>−</Text>
        </Pressable>
        <HueSpectrumTrack hue={hue} borderColor={colors.border} ringColor={colors.foreground} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="色相角を上げる"
          onPress={() => onStep(1)}
          style={({ pressed }) => [gradingStyles.stepBtn, { borderColor: colors.border, backgroundColor: colors.surface, opacity: pressed ? 0.7 : 1 }]}
        >
          <Text style={[gradingStyles.stepGlyph, { color: colors.foreground }]}>+</Text>
        </Pressable>
      </View>
    </View>
  );
}

const HUE_STOPS = [0, 60, 120, 180, 240, 300, 360] as const;

/** 0°–360° spectrum bar with a ring thumb at the current hue. Decorative; the value is read from the label. */
function HueSpectrumTrack({ hue, borderColor, ringColor }: { hue: number; borderColor: string; ringColor: string }) {
  const pct = (((hue % 360) + 360) % 360) / 360 * 100;
  return (
    <View style={styles.hueTrackWrap} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <View style={[styles.hueTrack, { borderColor }]}>
        <Svg width="100%" height="100%" preserveAspectRatio="none">
          <Defs>
            <LinearGradient id="hueSpectrum" x1="0" y1="0" x2="1" y2="0">
              {HUE_STOPS.map((deg) => (
                <Stop key={deg} offset={`${(deg / 360) * 100}%`} stopColor={hueColor(deg)} />
              ))}
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="100%" height="100%" fill="url(#hueSpectrum)" />
        </Svg>
      </View>
      <View
        pointerEvents="none"
        style={[styles.hueThumb, { left: `${pct}%`, backgroundColor: hueColor(hue), borderColor: ringColor }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 8, marginBottom: 16 },
  sectionTabs: { flexDirection: "row", gap: 8 },
  sectionTab: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 8,
  },
  card: { borderWidth: 1, borderRadius: 12, padding: 10, gap: 10 },
  bandGrid: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  bandChip: {
    minHeight: 44,
    minWidth: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingHorizontal: 7,
    borderRadius: 8,
  },
  bandSwatch: { width: 16, height: 16, borderRadius: 8, borderWidth: 1 },
  activeDot: { width: 6, height: 6, borderRadius: 3 },
  zoneTabs: { flexDirection: "row", gap: 6 },
  zoneTab: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    paddingHorizontal: 4,
  },
  presetWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  presetChip: {
    minHeight: 44,
    minWidth: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  presetDot: { width: 12, height: 12, borderRadius: 6 },
  hueTrackWrap: { flex: 1, height: 24, justifyContent: "center", marginHorizontal: 6 },
  hueTrack: { height: 10, borderRadius: 5, borderWidth: 1, overflow: "hidden" },
  hueThumb: {
    position: "absolute",
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 3,
    marginLeft: -10,
  },
});
