import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, Platform, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import type { ThemeColorPalette } from "@/constants/theme";
import { SPEED_CURVE_PRESETS, type TimelineTrack } from "@/lib/editor-context";
import { nudgeFirstClipTrim, presetFirstClipTrim, trimSteps } from "@/lib/editor-sync";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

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
type SpeedPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  speedDisplay: ViewStyle;
  speedValue: TextStyle;
  speedOutputInfo: TextStyle;
  speedWarning: TextStyle;
  speedSectionLabel: TextStyle;
  speedPresets: ViewStyle;
  speedBtn: ViewStyle;
  speedCurveCard: ViewStyle;
  speedCurveViz: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type SpeedPanelProps = {
  colors: ThemeColorPalette;
  styles: SpeedPanelStyles;
  onApply: () => void;
  tracks: TimelineTrack[];
  setTracks: Dispatch<SetStateAction<TimelineTrack[]>>;
  /** Speed curves apply to the selected clip; fixed speed goes through syncToVideoTrack. */
  selectedClipId: string | null;
  syncToVideoTrack: (updates: { speed?: number }) => void;
  /** Values of the clip the panel edits, derived by the editor screen. */
  speed: number;
  trimStart: number;
  trimEnd: number;
  formatTime: (seconds: number) => string;
};

export function SpeedPanel({ colors, styles, onApply, tracks, setTracks, selectedClipId, syncToVideoTrack, speed, trimStart, trimEnd, formatTime }: SpeedPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const trimDuration = trimEnd - trimStart;
  const outputDuration = trimDuration / speed;
  const isHighSpeed = speed >= 4;

  return (
    <ScrollView
      style={PANEL_SCROLL_STYLE}
      contentContainerStyle={PANEL_SCROLL_CONTENT}
      showsVerticalScrollIndicator={false}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      <Text style={[styles.panelTitle, { color: colors.foreground }]}>再生速度</Text>
      <View style={styles.speedDisplay}>
        <Text style={[styles.speedValue, { color: accent }]}>
          {speed >= 1 ? `${speed}` : speed.toFixed(2)}x
        </Text>
        <Text style={[styles.speedOutputInfo, { color: colors.muted }]}>
          出力: {formatTime(outputDuration)}
        </Text>
        {isHighSpeed && (
          <Text style={[styles.speedWarning, { color: colors.warning }]}>
            高速再生モード
          </Text>
        )}
      </View>
      {/* Slow motion section */}
      <Text style={[styles.speedSectionLabel, { color: colors.muted }]}>スローモーション</Text>
      <View style={styles.speedPresets}>
        {SPEED_PRESETS.filter((p) => p.value < 1).map((preset) => (
          <Pressable
            key={preset.value}
            onPress={() => {
              syncToVideoTrack({ speed: preset.value });
              if (Platform.OS !== "web")
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.speedBtn,
              {
                backgroundColor:
                  speed === preset.value ? colors.primary : colors.border,
              },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text
              style={{
                color: speed === preset.value ? readableTextOn(colors.primary) : colors.muted,
                fontWeight: "700",
                fontSize: 14,
              }}
            >
              {preset.label}
            </Text>
          </Pressable>
        ))}
      </View>
      {/* Normal speed section */}
      <Text style={[styles.speedSectionLabel, { color: colors.muted }]}>通常速度</Text>
      <View style={styles.speedPresets}>
        {SPEED_PRESETS.filter((p) => p.value >= 1 && p.value <= 3).map((preset) => (
          <Pressable
            key={preset.value}
            onPress={() => {
              syncToVideoTrack({ speed: preset.value });
              if (Platform.OS !== "web")
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.speedBtn,
              {
                backgroundColor:
                  speed === preset.value ? colors.primary : colors.border,
              },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text
              style={{
                color: speed === preset.value ? readableTextOn(colors.primary) : colors.muted,
                fontWeight: "700",
                fontSize: 14,
              }}
            >
              {preset.label}
            </Text>
          </Pressable>
        ))}
      </View>
      {/* High speed section */}
      <Text style={[styles.speedSectionLabel, { color: colors.warning }]}>高速再生</Text>
      <View style={styles.speedPresets}>
        {SPEED_PRESETS.filter((p) => p.value > 3).map((preset) => (
          <Pressable
            key={preset.value}
            onPress={() => {
              syncToVideoTrack({ speed: preset.value });
              if (Platform.OS !== "web")
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            }}
            style={({ pressed }) => [
              styles.speedBtn,
              {
                backgroundColor:
                  speed === preset.value ? colors.warning : colors.border,
                borderWidth: speed === preset.value ? 0 : 1,
                borderColor: `${colors.warning}40`,
              },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text
              style={{
                color: speed === preset.value ? readableTextOn(colors.warning) : colors.warning,
                fontWeight: "700",
                fontSize: 14,
              }}
            >
              {preset.label}
            </Text>
          </Pressable>
        ))}
      </View>
      {/* Speed Curves Section */}
      {selectedClipId && (
        <>
          <Text style={[styles.speedSectionLabel, { color: colors.foreground, marginTop: 16, fontSize: 15, fontWeight: "700" }]}>
            速度カーブ
          </Text>
          <Text style={{ color: colors.muted, fontSize: 12, marginBottom: 8 }}>
            クリップ内で速度を時間変化させます
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {SPEED_CURVE_PRESETS.map((preset) => {
                const clip = tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClipId);
                const isActive = clip?.speedCurve?.name === preset.name;
                return (
                  <Pressable
                    key={preset.name}
                    onPress={() => {
                      setTracks((prev) => prev.map((track) => ({
                        ...track,
                        clips: track.clips.map((c) =>
                          c.id === selectedClipId
                            ? { ...c, speedCurve: preset.name === "constant" ? undefined : { name: preset.name, points: preset.points } }
                            : c
                        ),
                      })));
                      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    }}
                    style={({ pressed }) => [
                      styles.speedCurveCard,
                      {
                        borderColor: isActive ? colors.primary : colors.border,
                        backgroundColor: isActive ? `${colors.primary}15` : "transparent",
                      },
                      pressed && { opacity: 0.7 },
                    ]}
                  >
                    {/* Mini speed curve visualization */}
                    <View style={styles.speedCurveViz}>
                      {preset.points.map((pt, i) => {
                        if (i === 0) return null;
                        const prevPt = preset.points[i - 1];
                        const x1 = prevPt.position * 68;
                        const x2 = pt.position * 68;
                        const y1 = 30 - (Math.min(prevPt.speed, 4) / 4) * 28;
                        const y2 = 30 - (Math.min(pt.speed, 4) / 4) * 28;
                        return (
                          <View
                            key={i}
                            style={{
                              position: "absolute",
                              left: x1,
                              top: Math.min(y1, y2),
                              width: Math.max(x2 - x1, 1),
                              height: Math.max(Math.abs(y2 - y1), 2),
                              backgroundColor: isActive ? colors.primary : colors.muted,
                              borderRadius: 1,
                            }}
                          />
                        );
                      })}
                      {/* Dots at control points */}
                      {preset.points.map((pt, i) => (
                        <View
                          key={`dot-${i}`}
                          style={{
                            position: "absolute",
                            left: pt.position * 68 - 2,
                            top: 30 - (Math.min(pt.speed, 4) / 4) * 28 - 2,
                            width: 4,
                            height: 4,
                            borderRadius: 2,
                            backgroundColor: isActive ? colors.primary : colors.muted,
                          }}
                        />
                      ))}
                    </View>
                    <Text
                      style={{
                        fontSize: 10,
                        color: isActive ? accent : colors.foreground,
                        fontWeight: isActive ? "700" : "500",
                        textAlign: "center",
                      }}
                      numberOfLines={1}
                    >
                      {preset.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        </>
      )}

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
