import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { AudioMixerPanel as TrackMixerPanel } from "./audio-mixer-panel";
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
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>オーディオミキサー</Text>
        <VuMeterBar testID="vu-meter-master" label="マスター（推定）" colors={colors} {...meters.master} />

        <TrackMixerPanel colors={colors} tracks={tracks} onTracksChange={setTracks} />

        {tracks.filter((track) => track.type === "audio" || track.type === "bgm").map((track) => (
          <VuMeterBar
            key={track.id}
            testID={`vu-meter-track-${track.id}`}
            label={track.label}
            colors={colors}
            {...(meters.tracks[track.id] ?? createVuBallisticsState())}
          />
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
