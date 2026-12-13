import { useState, type Dispatch, type SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, Platform, StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";
import Svg, { Circle, Line, Polyline } from "react-native-svg";

import type { ThemeColorPalette } from "@/constants/theme";
import type { TimelineClip, TimelineTrack } from "@/lib/editor-context";
import { nudgeFirstClipTrim, presetFirstClipTrim, trimSteps } from "@/lib/editor-sync";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { clipSpeed, sanitizeSourceTime } from "@/lib/timeline-seek";
import {
  computeSpeedRampDuration, MAX_RAMP_SPEED, MIN_RAMP_SPEED, sanitizeSpeedRamp, SPEED_RAMP_PRESETS,
  type SpeedRamp,
} from "@/lib/speed-ramp";

// Panels live in a fixed-height container (as low as 140px on 375x667); scroll so every control stays reachable.
const PANEL_SCROLL_STYLE = { flex: 1 } as const;
const PANEL_SCROLL_CONTENT = { padding: 16 } as const;

// Speed presets
const SPEED_PRESETS = [
  { label: "0.25x", value: 0.25 },
  { label: "0.5x", value: 0.5 },
  { label: "1x", value: 1.0 },
  { label: "1.5x", value: 1.5 },
  { label: "2x", value: 2.0 },
  { label: "3x", value: 3.0 },
  { label: "4x", value: 4.0 },
  { label: "6x", value: 6.0 },
  { label: "8x", value: 8.0 },
  { label: "10x", value: 10.0 },
];

/** Subset of the editor screen's stylesheet used by the trim panel. */
type TrimPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  trimControls: ViewStyle;
  trimField: ViewStyle;
  trimLabel: TextStyle;
  trimInput: ViewStyle;
  trimValue: TextStyle;
  trimBtns: ViewStyle;
  trimBtn: ViewStyle;
  trimQuickActions: ViewStyle;
  trimQuickBtn: ViewStyle;
  trimQuickBtnText: TextStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type TrimPanelProps = {
  colors: ThemeColorPalette;
  styles: TrimPanelStyles;
  onApply: () => void;
  tracks: TimelineTrack[];
  setTracks: Dispatch<SetStateAction<TimelineTrack[]>>;
  /** Values of the clip the panel edits, derived by the editor screen. */
  trimStart: number;
  trimEnd: number;
  formatTime: (seconds: number) => string;
};

export function TrimPanel({ colors, styles, onApply, tracks, setTracks, trimStart, trimEnd, formatTime }: TrimPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const { small: stepSmall, large: stepLarge } = trimSteps(tracks);

  return (
    <ScrollView
      style={PANEL_SCROLL_STYLE}
      contentContainerStyle={PANEL_SCROLL_CONTENT}
      showsVerticalScrollIndicator={false}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      <Text style={[styles.panelTitle, { color: colors.foreground }]}>トリミング</Text>
      <View style={styles.trimControls}>
        {/* Start time control */}
        <View style={styles.trimField}>
          <Text style={[styles.trimLabel, { color: colors.muted }]}>開始位置</Text>
          <View style={[styles.trimInput, { borderColor: colors.border, backgroundColor: colors.background }]}>
            <Text style={[styles.trimValue, { color: accent }]}>
              {formatTime(trimStart)}
            </Text>
          </View>
          <View style={styles.trimBtns}>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "start", -stepLarge));
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>-{stepLarge}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "start", -stepSmall));
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>-{stepSmall}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "start", stepSmall));
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>+{stepSmall}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "start", stepLarge));
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>+{stepLarge}s</Text>
            </Pressable>
          </View>
        </View>
        {/* End time control */}
        <View style={styles.trimField}>
          <Text style={[styles.trimLabel, { color: colors.muted }]}>終了位置</Text>
          <View style={[styles.trimInput, { borderColor: colors.border, backgroundColor: colors.background }]}>
            <Text style={[styles.trimValue, { color: accent }]}>
              {formatTime(trimEnd)}
            </Text>
          </View>
          <View style={styles.trimBtns}>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "end", -stepLarge));
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>-{stepLarge}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "end", -stepSmall));
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>-{stepSmall}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "end", stepSmall));
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>+{stepSmall}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "end", stepLarge));
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>+{stepLarge}s</Text>
            </Pressable>
          </View>
        </View>
      </View>
      {/* Quick actions */}
      <View style={styles.trimQuickActions}>
        <Pressable
          onPress={() => {
            setTracks((prev) => presetFirstClipTrim(prev, "reset"));
          }}
          style={({ pressed }) => [
            styles.trimQuickBtn,
            { borderColor: colors.border },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={[styles.trimQuickBtnText, { color: colors.muted }]}>全体を選択</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setTracks((prev) => presetFirstClipTrim(prev, "middle"));
          }}
          style={({ pressed }) => [
            styles.trimQuickBtn,
            { borderColor: colors.border },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={[styles.trimQuickBtnText, { color: colors.muted }]}>中央50%</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setTracks((prev) => presetFirstClipTrim(prev, "first30"));
          }}
          style={({ pressed }) => [
            styles.trimQuickBtn,
            { borderColor: colors.border },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={[styles.trimQuickBtnText, { color: colors.muted }]}>先頭30秒</Text>
        </Pressable>
      </View>
      <Pressable
        onPress={onApply}
        style={({ pressed }) => [
          styles.applyBtn,
          { backgroundColor: colors.primary },
          pressed && { opacity: 0.9, transform: [{ scale: 0.97 }] },
        ]}
      >
        <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
      </Pressable>
    </ScrollView>
  );
}

/** Subset of the editor screen's stylesheet used by the speed panel. */
type SpeedPanelProps = {
  colors: ThemeColorPalette;
  styles: {
    panelTitle: TextStyle;
    speedDisplay: ViewStyle;
    speedValue: TextStyle;
    speedOutputInfo: TextStyle;
    speedSectionLabel: TextStyle;
    speedPresets: ViewStyle;
    applyBtn: ViewStyle;
    applyBtnText: TextStyle;
  };
  onApply: () => void;
  clip: TimelineClip | undefined;
  speedRange?: { min: number; max: number };
  editClip: (update: (clip: TimelineClip) => TimelineClip) => void;
  formatTime: (seconds: number) => string;
};

const RAMP_CHOICES = [{ id: "none", label: "なし", points: [] }, ...SPEED_RAMP_PRESETS] as const;

const CONSTANT_SPEED_GROUPS = [
  { label: "スローモーション", presets: SPEED_PRESETS.filter(({ value }) => value < 1) },
  { label: "標準・倍速", presets: SPEED_PRESETS.filter(({ value }) => value >= 1 && value <= 3) },
  { label: "高速再生", presets: SPEED_PRESETS.filter(({ value }) => value > 3) },
];

function SpeedButton({
  colors, label, accessibilityLabel, selected, disabled, onPress,
}: {
  colors: ThemeColorPalette;
  label: string;
  accessibilityLabel?: string;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={({ pressed }) => [
        speedStyles.button,
        {
          backgroundColor: selected ? colors.primary : colors.surface,
          borderColor: focused ? colors.foreground : selected ? colors.primary : colors.border,
          borderWidth: focused ? 2 : 1,
        },
        pressed && !selected && { backgroundColor: colors.border },
        disabled && { opacity: 0.65 },
      ]}
    >
      <Text style={{ color: selected ? readableTextOn(colors.primary) : colors.foreground, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

function displayedRamp(clip: TimelineClip | undefined): SpeedRamp | undefined {
  if (!clip) return undefined;
  if (clip.speedRamp) return sanitizeSpeedRamp(clip.speedRamp);
  if (!clip.speedCurve || clip.speedCurve.name === "constant") return undefined;
  return sanitizeSpeedRamp({ preset: "custom", points: clip.speedCurve.points });
}

function sourcePercent(position: number): string {
  return `${Number((position * 100).toFixed(2))}%`;
}

function formatSpeed(speed: number): string {
  return `${Number(speed.toFixed(2))}x`;
}

function RampGraph({ ramp, activeIndex, colors }: {
  ramp: SpeedRamp;
  activeIndex: number;
  colors: ThemeColorPalette;
}) {
  const ceiling = ramp.points.reduce((max, { speed }) => Math.max(max, Math.ceil(speed)), 2);
  const graphY = (speed: number) => 72 - (speed - MIN_RAMP_SPEED) * 64 / (ceiling - MIN_RAMP_SPEED);
  const positions = ramp.points.map(({ position, speed }) => [8 + 304 * position, graphY(speed)]);
  const accent = readableAccentOn(colors.surface, colors.primary);

  return (
    <View aria-hidden importantForAccessibility="no-hide-descendants" style={[speedStyles.graph, { backgroundColor: colors.surface }]}>
      <View style={speedStyles.axis}>
        <Text style={{ color: colors.muted }}>{ceiling}x</Text>
        <Text style={{ color: colors.muted }}>{MIN_RAMP_SPEED}x</Text>
      </View>
      <Svg width="100%" height={80} viewBox="0 0 320 80" preserveAspectRatio="none">
        <Line x1={8} x2={312} y1={graphY(1)} y2={graphY(1)} stroke={colors.muted} strokeDasharray="4 4" />
        <Polyline points={positions.map(([x, y]) => `${x},${y}`).join(" ")} fill="none" stroke={accent} strokeWidth={2} />
        {positions.map(([x, y], index) => (
          <Circle key={index} cx={x} cy={y} r={index === activeIndex ? 5 : 3}
            fill={index === activeIndex ? colors.foreground : colors.surface} stroke={accent} strokeWidth={2} />
        ))}
      </Svg>
      <View style={speedStyles.axis}>
        <Text style={{ color: colors.muted }}>0%</Text>
        <Text style={{ color: colors.muted }}>素材の進行</Text>
        <Text style={{ color: colors.muted }}>100%</Text>
      </View>
    </View>
  );
}

export function SpeedPanel({ colors, styles, onApply, clip, speedRange, editClip, formatTime }: SpeedPanelProps) {
  const [pointIndex, setPointIndex] = useState(0);
  const ramp = speedRange ? undefined : displayedRamp(clip);
  const speed = clipSpeed(clip ?? { speed: 1 });
  const trimDuration = clip ? sanitizeSourceTime(clip.trimEnd) - sanitizeSourceTime(clip.trimStart) : 0;
  const outputDuration = ramp ? computeSpeedRampDuration(trimDuration, ramp) : Math.max(0, trimDuration) / speed;
  const activeIndex = ramp ? Math.min(pointIndex, ramp.points.length - 1) : 0;
  const activePoint = ramp?.points[activeIndex];
  const hasLegacyRamp = !!clip?.speedCurve && !clip.speedRamp && !!ramp;

  const setRamp = (preset: (typeof RAMP_CHOICES)[number]) => {
    setPointIndex(0);
    editClip((current) => {
      const next = { ...current };
      delete next.speedCurve;
      delete next.speedRamp;
      if (preset.id !== "none") next.speedRamp = { preset: preset.id, points: preset.points.map((point) => ({ ...point })) };
      return next;
    });
    if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  };

  const adjustPoint = (delta: number | "reset") => {
    editClip((current) => {
      const currentRamp = displayedRamp(current);
      const point = currentRamp?.points[activeIndex];
      if (!currentRamp || !point) return current;
      const speed = delta === "reset" ? 1 : Math.min(MAX_RAMP_SPEED, Math.max(MIN_RAMP_SPEED, point.speed + delta));
      if (speed === point.speed && current.speedRamp) return current;
      const points = currentRamp.points.map((item, index) => index === activeIndex ? { ...item, speed } : item);
      const next: TimelineClip = { ...current, speedRamp: { preset: "custom", points } };
      delete next.speedCurve;
      return next;
    });
  };

  return (
    <ScrollView
      style={PANEL_SCROLL_STYLE}
      contentContainerStyle={PANEL_SCROLL_CONTENT}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      <Text accessibilityRole="header" style={[styles.panelTitle, { color: colors.foreground }]}>再生速度</Text>
      {!clip ? (
        <Text style={{ color: colors.muted }}>速度を設定できる映像クリップがありません</Text>
      ) : (
        <>
          <Text style={[styles.speedSectionLabel, { color: colors.foreground }]}>{clip.name}</Text>
          <View style={styles.speedDisplay}>
            <Text style={[styles.speedValue, { color: readableAccentOn(colors.surface, colors.primary) }]}>
              {ramp ? "可変" : formatSpeed(speed)}
            </Text>
            {speedRange && (
              <Text style={[styles.speedOutputInfo, { color: colors.muted }]}>
                出力時間 {formatTime(outputDuration)}
              </Text>
            )}
          </View>
          {CONSTANT_SPEED_GROUPS.map((group) => (
            <View key={group.label}>
              <Text style={[styles.speedSectionLabel, { color: colors.muted }]}>{group.label}</Text>
              <View style={styles.speedPresets}>
                {group.presets.map((preset) => (
                  <SpeedButton
                    key={preset.value}
                    colors={colors}
                    label={preset.label}
                    accessibilityLabel={`一定速度 ${preset.label}`}
                    selected={!ramp && speed === preset.value}
                    onPress={() => {
                      editClip((current) => {
                        const next = { ...current, speed: preset.value };
                        if (speedRange) next.speed = Math.min(speedRange.max, Math.max(speedRange.min, next.speed));
                        delete next.speedRamp;
                        delete next.speedCurve;
                        return next;
                      });
                      setPointIndex(0);
                      if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    }}
                  />
                ))}
              </View>
            </View>
          ))}
          {!speedRange && (
            <View style={[speedStyles.rampSection, { borderTopColor: colors.border }]}>
              <Text accessibilityRole="header" style={[speedStyles.heading, { color: colors.foreground }]}>
                スピードランプ（可変速度）
              </Text>
              <Text accessibilityLiveRegion="polite" aria-live="polite" style={[speedStyles.duration, { color: colors.foreground }]}>
                出力時間 {formatTime(outputDuration)}
                {ramp?.preset === "custom" ? (hasLegacyRamp ? " · 旧カーブ" : " · カスタム") : ""}
              </Text>
              <View style={speedStyles.buttons}>
                {RAMP_CHOICES.map((preset) => (
                  <SpeedButton key={preset.id} colors={colors} label={preset.label}
                    selected={(ramp?.preset ?? "none") === preset.id} onPress={() => setRamp(preset)} />
                ))}
              </View>
              {ramp && activePoint && (
                <>
                  <RampGraph ramp={ramp} activeIndex={activeIndex} colors={colors} />
                  <Text style={[speedStyles.heading, { color: colors.foreground }]}>制御点</Text>
                  <View style={speedStyles.buttons}>
                    {ramp.points.map((point, index) => (
                      <SpeedButton key={point.position} colors={colors} label={sourcePercent(point.position)}
                        accessibilityLabel={`制御点 ${index + 1}、素材の ${sourcePercent(point.position)}、${formatSpeed(point.speed)}`}
                        selected={index === activeIndex} onPress={() => setPointIndex(index)} />
                    ))}
                  </View>
                  <Text accessibilityLiveRegion="polite" aria-live="polite" style={[speedStyles.duration, { color: colors.foreground }]}>
                    {sourcePercent(activePoint.position)} の速度　{formatSpeed(activePoint.speed)}
                  </Text>
                  <View style={speedStyles.buttons}>
                    <SpeedButton colors={colors} label="−0.25x" accessibilityLabel="制御点の速度を 0.25 倍下げる"
                      disabled={activePoint.speed <= MIN_RAMP_SPEED} onPress={() => adjustPoint(-0.25)} />
                    <SpeedButton colors={colors} label="+0.25x" accessibilityLabel="制御点の速度を 0.25 倍上げる"
                      disabled={activePoint.speed >= MAX_RAMP_SPEED} onPress={() => adjustPoint(0.25)} />
                    <SpeedButton colors={colors} label="1x に戻す" accessibilityLabel="制御点の速度を 1 倍に戻す"
                      disabled={activePoint.speed === 1} onPress={() => adjustPoint("reset")} />
                  </View>
                </>
              )}
            </View>
          )}
          <Pressable
            accessibilityRole="button"
            onPress={onApply}
            style={({ pressed }) => [
              styles.applyBtn,
              { backgroundColor: colors.primary },
              pressed && { opacity: 0.9 },
            ]}
          >
            <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
          </Pressable>
        </>
      )}
    </ScrollView>
  );
}

const speedStyles = StyleSheet.create({
  rampSection: { borderTopWidth: 1, paddingVertical: 12, gap: 8 },
  heading: { fontSize: 15, fontWeight: "700" },
  duration: { fontSize: 14, fontVariant: ["tabular-nums"] },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  button: {
    minWidth: 44, minHeight: 44, borderRadius: 10, alignItems: "center",
    justifyContent: "center", paddingHorizontal: 10, paddingVertical: 6,
  },
  graph: { borderRadius: 10, padding: 8 },
  axis: { flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", columnGap: 8 },
});
