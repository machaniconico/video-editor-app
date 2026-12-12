import { useEffect, type Dispatch, type SetStateAction } from "react";
import { AccessibilityInfo, Platform, Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { TimelineTrack, BeatMarker } from "@/lib/editor-context";

/** Subset of the editor screen's stylesheet used by the audio tools panel. */
type AudioToolsPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  subLabel: TextStyle;
  miniChip: ViewStyle;
  effectRow: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type AudioToolsPanelProps = {
  colors: ThemeColorPalette;
  styles: AudioToolsPanelStyles;
  onApply: () => void;
  /** Beat markers, already sorted in place by time by the editor render. */
  beatMarkers: BeatMarker[];
  setBeatMarkers: Dispatch<SetStateAction<BeatMarker[]>>;
  currentPlaybackTime: number;
  tracks: TimelineTrack[];
  setTracks: Dispatch<SetStateAction<TimelineTrack[]>>;
  voiceStatus: "idle" | "starting" | "recording" | "stopping";
  audioError: string | null;
  onToggleVoiceOver: () => void;
  onExtractAudio: () => void;
};

/** Beat markers, noise reduction, voice over and audio extraction. */
export function AudioToolsPanel({
  colors,
  styles,
  onApply,
  beatMarkers,
  setBeatMarkers,
  currentPlaybackTime,
  tracks,
  setTracks,
  voiceStatus,
  audioError,
  onToggleVoiceOver,
  onExtractAudio,
}: AudioToolsPanelProps) {
  const recordingPending = voiceStatus === "starting" || voiceStatus === "stopping";
  const voiceLabel = {
    idle: "録音を開始",
    starting: "録音の準備中…",
    recording: "録音を停止",
    stopping: "録音を保存中…",
  }[voiceStatus];

  useEffect(() => {
    if (Platform.OS === "ios" && audioError) AccessibilityInfo.announceForAccessibility(audioError);
  }, [audioError]);

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>音声ツール</Text>

        {/* Beat Markers */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>ビートマーカー</Text>
        <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>
          音楽のビートに合わせてタップしてマーカーを打つ
        </Text>
        <Pressable
          onPress={() => {
            setBeatMarkers((prev) => [...prev, { time: currentPlaybackTime }]);
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
          }}
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.warning },
            pressed && { opacity: 0.8, transform: [{ scale: 0.97 }] },
          ]}
        >
          <Text style={styles.applyBtnText}>🥁 ビートをタップ ({beatMarkers.length})</Text>
        </Pressable>

        {beatMarkers.length > 0 && (
          <View style={{ marginTop: 8, marginBottom: 12 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                マーカー: {beatMarkers.length}個
              </Text>
              <Pressable onPress={() => setBeatMarkers([])}>
                <Text style={{ color: colors.error, fontSize: 12, fontWeight: "600" }}>全削除</Text>
              </Pressable>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <View style={{ flexDirection: "row", gap: 4 }}>
                {beatMarkers.map((bm, i) => (
                  <View key={i} style={[styles.miniChip, { backgroundColor: colors.warning }]}>
                    <Text style={{ color: "#FFF", fontSize: 10, fontWeight: "600" }}>{bm.time.toFixed(1)}s</Text>
                  </View>
                ))}
              </View>
            </ScrollView>
          </View>
        )}

        {/* Noise Reduction */}
        <Text style={[styles.subLabel, { color: colors.muted, marginTop: 8 }]}>ノイズリダクション</Text>
        <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>
          音声トラックのノイズを軽減
        </Text>
        {(() => {
          const audioTrack = tracks.find((t) => t.type === "audio");
          if (!audioTrack) return <Text style={{ color: colors.muted, fontSize: 12 }}>音声トラックがありません</Text>;
          return (
            <View style={{ flexDirection: "row", gap: 8, marginBottom: 12 }}>
              {["なし", "軽い", "中", "強い"].map((level, i) => {
                const volumes = [1.0, 0.9, 0.8, 0.7]; // Simulated via volume for now
                const isActive = Math.abs(audioTrack.volume - volumes[i]) < 0.05;
                return (
                  <Pressable
                    key={level}
                    onPress={() => {
                      setTracks((prev) => prev.map((t) =>
                        t.id === audioTrack.id ? { ...t, volume: volumes[i] } : t
                      ));
                      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    }}
                    style={({ pressed }) => [
                      styles.miniChip,
                      { flex: 1, alignItems: "center" as const, paddingVertical: 10, backgroundColor: isActive ? colors.primary : colors.border },
                      pressed && { opacity: 0.7 },
                    ]}
                  >
                    <Text style={{ color: isActive ? "#FFF" : colors.muted, fontSize: 12, fontWeight: "600" }}>{level}</Text>
                  </Pressable>
                );
              })}
            </View>
          );
        })()}

        {/* Voice Over */}
        <Text style={[styles.subLabel, { color: colors.muted, marginTop: 8 }]}>ボイスオーバー</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: recordingPending, busy: recordingPending }}
          disabled={recordingPending}
          onPress={onToggleVoiceOver}
          style={({ pressed }) => [
            styles.effectRow,
            { borderColor: colors.border, marginBottom: 6, minHeight: 44 },
            pressed && { opacity: 0.7 },
          ]}
        >
          <IconSymbol name="mic" size={20} color={voiceStatus === "recording" ? colors.error : colors.foreground} />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>{voiceLabel}</Text>
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              {voiceStatus === "recording" ? "録音中" : "録音した音声をトラックに追加"}
            </Text>
          </View>
        </Pressable>

        {/* Audio extraction */}
        <Pressable
          accessibilityRole="button"
          onPress={onExtractAudio}
          style={({ pressed }) => [
            styles.effectRow,
            { borderColor: colors.border, marginBottom: 12, minHeight: 44 },
            pressed && { opacity: 0.7 },
          ]}
        >
          <IconSymbol name="waveform.and.magnifyingglass" size={20} color={colors.muted} />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>音声を抽出</Text>
            <Text style={{ color: colors.muted, fontSize: 11 }}>動画から音声だけを分離</Text>
          </View>
        </Pressable>
        {audioError && (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion={Platform.OS === "android" ? "assertive" : undefined}
            style={{ color: colors.foreground, fontSize: 14, lineHeight: 21, marginBottom: 12 }}
          >
            {audioError}
          </Text>
        )}

        <Pressable
          onPress={onApply}
          style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary }, pressed && { opacity: 0.9 }]}
        >
          <Text style={styles.applyBtnText}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
