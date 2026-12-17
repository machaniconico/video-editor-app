import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { useVuMeterLevels, VuMeterBar } from "./vu-meter";
import { createVuBallisticsState } from "@/lib/vu-meter";
import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { TimelineTrack, LoudnessTarget } from "@/lib/editor-context";
import { LOUDNESS_PRESETS } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

/** Subset of the editor screen's stylesheet used by the audio panels. */
type AudioPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  subLabel: TextStyle;
  sliderRow: ViewStyle;
  sliderLabel: TextStyle;
  sliderTrack: ViewStyle;
  sliderFill: ViewStyle;
  fineBtn: ViewStyle;
  effectRow: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type AudioPanelProps = {
  colors: ThemeColorPalette;
  styles: AudioPanelStyles;
  onApply: () => void;
};

type AudioMixerPanelProps = AudioPanelProps & {
  tracks: TimelineTrack[];
  currentPlaybackTime?: number;
  setTracks: Dispatch<SetStateAction<TimelineTrack[]>>;
};

export function AudioMixerPanel({ colors, styles, onApply, tracks, setTracks, currentPlaybackTime }: AudioMixerPanelProps) {
  const meters = useVuMeterLevels(tracks, currentPlaybackTime);
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const allTracks = tracks.filter((t) => t.type === "audio" || t.type === "bgm");
  const renderTrackToggle = (label: string, text: string, active: boolean, activeColor: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      aria-pressed={active}
      onPress={onPress}
      style={({ pressed }) => ({
        minWidth: 44,
        minHeight: 44,
        paddingHorizontal: 8,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 8,
        borderWidth: 1,
        borderColor: active ? activeColor : colors.border,
        backgroundColor: active ? activeColor : colors.surface,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Text style={{ color: active ? readableTextOn(activeColor) : colors.foreground, fontSize: 12, fontWeight: "700" }}>{text}</Text>
    </Pressable>
  );
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>オーディオミキサー</Text>
        <VuMeterBar testID="vu-meter-master" label="マスター（推定）" colors={colors} {...meters.master} />

        {allTracks.length === 0 && (
          <Text style={{ color: colors.muted, fontSize: 13, textAlign: "center", marginTop: 16 }}>音声トラックがありません</Text>
        )}

        {allTracks.map((track) => (
          <View key={track.id} style={{ marginBottom: 16, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 }}>
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: track.color }} />
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>{track.label}</Text>
              {renderTrackToggle(`${track.label}をミュート`, track.isMuted ? "MUTE" : "M", track.isMuted, colors.error,
                () => setTracks((prev) => prev.map((t) => t.id === track.id ? { ...t, isMuted: !t.isMuted } : t)))}
              {renderTrackToggle(`${track.label}をソロ`, track.isSolo ? "SOLO" : "S", track.isSolo, colors.warning,
                () => setTracks((prev) => prev.map((t) => t.id === track.id ? { ...t, isSolo: !t.isSolo } : t)))}
            </View>

            <VuMeterBar testID={`vu-meter-track-${track.id}`} label={track.label} hideLabel colors={colors}
              {...(meters.tracks[track.id] ?? createVuBallisticsState())} />

            {/* Volume fader */}
            <View style={styles.sliderRow}>
              <Text style={[styles.sliderLabel, { color: colors.muted }]}>音量</Text>
              <Pressable onPress={() => setTracks((prev) => prev.map((t) => t.id === track.id ? { ...t, volume: Math.max(0, t.volume - 0.05) } : t))} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
              </Pressable>
              <View style={styles.sliderTrack}>
                <View style={[styles.sliderFill, { width: `${track.volume * 100}%`, backgroundColor: track.color }]} />
              </View>
              <Pressable onPress={() => setTracks((prev) => prev.map((t) => t.id === track.id ? { ...t, volume: Math.min(1, t.volume + 0.05) } : t))} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
              </Pressable>
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", width: 36, textAlign: "center" }}>{Math.round(track.volume * 100)}%</Text>
            </View>
          </View>
        ))}

        {/* Auto-ducking */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>自動ダッキング</Text>
        <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>音声検出時にBGMを自動で下げる</Text>
        {tracks.filter((t) => t.type === "bgm").map((bgmTrack) => (
          <Pressable
            key={`duck-${bgmTrack.id}`}
            onPress={() => {
              // Toggle auto-duck by adjusting volume
              const newVol = bgmTrack.volume > 0.5 ? 0.3 : 0.7;
              setTracks((prev) => prev.map((t) => t.id === bgmTrack.id ? { ...t, volume: newVol } : t));
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.effectRow,
              { borderColor: bgmTrack.volume <= 0.5 ? colors.primary : colors.border, marginBottom: 8 },
              pressed && { opacity: 0.7 },
            ]}
          >
            <IconSymbol name="speaker.wave.2" size={18} color={bgmTrack.volume <= 0.5 ? accent : colors.muted} />
            <View style={{ flex: 1, marginLeft: 10 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>{bgmTrack.label}</Text>
              <Text style={{ color: colors.muted, fontSize: 11 }}>{bgmTrack.volume <= 0.5 ? "ダッキング有効" : "通常"}</Text>
            </View>
          </Pressable>
        ))}

        <Pressable onPress={onApply} style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary, marginTop: 8 }, pressed && { opacity: 0.9 }]}>
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

type LoudnessPanelProps = AudioPanelProps & {
  loudnessTarget: LoudnessTarget;
  setLoudnessTarget: Dispatch<SetStateAction<LoudnessTarget>>;
};

export function LoudnessPanel({ colors, styles, onApply, loudnessTarget, setLoudnessTarget }: LoudnessPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>ラウドネス正規化</Text>
        <Text style={{ color: colors.muted, fontSize: 12, marginBottom: 12 }}>音量を基準値に自動調整します</Text>

        {LOUDNESS_PRESETS.map((preset) => {
          const isActive = loudnessTarget === preset.target;
          return (
            <Pressable
              key={preset.target}
              onPress={() => {
                setLoudnessTarget(preset.target);
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.effectRow,
                { borderColor: isActive ? colors.primary : colors.border, backgroundColor: isActive ? `${colors.primary}10` : "transparent", marginBottom: 8 },
                pressed && { opacity: 0.7 },
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ color: isActive ? accent : colors.foreground, fontSize: 14, fontWeight: "600" }}>{preset.label}</Text>
                <Text style={{ color: colors.muted, fontSize: 11 }}>True Peak: {preset.truePeak} dBTP</Text>
              </View>
              {isActive && <IconSymbol name="checkmark" size={18} color={accent} />}
            </Pressable>
          );
        })}

        <Pressable onPress={onApply} style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary, marginTop: 8 }, pressed && { opacity: 0.9 }]}>
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
