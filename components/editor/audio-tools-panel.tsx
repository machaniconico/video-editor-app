import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { AccessibilityInfo, Platform, Text, View, Pressable, ScrollView, StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import type { ThemeColorPalette } from "@/constants/theme";
import { detectBeatMarkers, detectSilenceIntervals, type TimeRange } from "@/lib/audio-analysis";
import { estimateBpmFromBeats } from "@/lib/beat-sync";
import { AUDIO_EQ_PRESETS, clampAudioEq, DEFAULT_DUCK_AMOUNT, type AudioEqSettings } from "@/lib/audio-pro";
import { loadAudioWaveform } from "@/lib/audio-waveform";
import { readableTextOn } from "@/lib/editor-layout";
import type { TimelineTrack, TimelineClip, BeatMarker } from "@/lib/editor-context";
import { sanitizeClipTiming } from "@/lib/timeline-seek";

const SILENCE_PRESETS = [
  { label: "弱", threshold: 0.03 },
  { label: "標準", threshold: 0.06 },
  { label: "強", threshold: 0.1 },
] as const;
const MIN_TOUCH_HEIGHT = Platform.OS === "android" ? 48 : 44;
type AnalysisKind = "beat" | "silence";

type ClipAudioSettings = Pick<TimelineClip, "audioFadeIn" | "audioFadeOut" | "audioEq" | "autoDuck" | "autoDuckAmount">;
const EQ_PRESETS = [
  { id: "flat", label: "フラット" },
  { id: "voice", label: "声強調" },
  { id: "bass-boost", label: "低音" },
  { id: "bright", label: "クリア" },
] as const;
const EQ_BANDS = [
  { id: "lowDb", label: "低音" },
  { id: "midDb", label: "中音" },
  { id: "highDb", label: "高音" },
] as const;

function AudioSettingButton({ label, text, onPress, selected, disabled = false }: {
  label: string;
  text: string;
  onPress: () => void;
  selected?: boolean;
  disabled?: boolean;
}) {
  const colors = useColors();
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      aria-pressed={Platform.OS === "web" ? selected : undefined}
      disabled={disabled}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => [clipStyles.button, {
        borderColor: focused || selected ? colors.primary : colors.border,
        borderWidth: focused ? 2 : 1,
        backgroundColor: !disabled && (pressed || hovered || selected) ? colors.border : colors.surface,
        opacity: disabled ? 0.5 : 1,
      }]}
    >
      <Text style={{
        color: colors.foreground,
        fontSize: 13,
        fontWeight: selected ? "700" : "500",
        textDecorationLine: selected ? "underline" : "none",
      }}>
        {text}
      </Text>
    </Pressable>
  );
}

function AudioStepper({ label, value, min, max, step, unit, onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: "s" | "dB";
  onChange: (value: number) => void;
}) {
  const colors = useColors();
  const formatted = unit === "s" ? value.toFixed(1) : `${value > 0 ? "+" : ""}${value}`;
  const displayed = `${formatted} ${unit}`;
  return (
    <View style={clipStyles.row}>
      <Text style={[clipStyles.label, { color: colors.foreground }]}>{label}</Text>
      <View style={clipStyles.controls}>
        <AudioSettingButton
          label={`${label}を${step} ${unit}下げる、現在${displayed}`}
          text="−"
          disabled={value <= min}
          onPress={() => onChange(Math.max(min, value - step))}
        />
        <Text
          accessibilityLiveRegion="polite"
          aria-live="polite"
          style={[clipStyles.value, { color: colors.foreground }]}
        >
          {displayed}
        </Text>
        <AudioSettingButton
          label={`${label}を${step} ${unit}上げる、現在${displayed}`}
          text="+"
          disabled={value >= max}
          onPress={() => onChange(Math.min(max, value + step))}
        />
      </View>
    </View>
  );
}

function ClipAudioControls({ clip, onChange }: {
  clip?: TimelineClip;
  onChange: (updates: ClipAudioSettings) => void;
}) {
  const colors = useColors();
  const labelStyle = [clipStyles.label, { color: colors.foreground }];
  if (!clip) {
    return <Text style={[clipStyles.empty, { color: colors.muted }]}>音声を調整するクリップを選択してください。</Text>;
  }
  const eq = clampAudioEq(clip.audioEq);
  const fade = (seconds: number | undefined) =>
    Number.isFinite(seconds) ? Math.max(0, Math.min(5, seconds ?? 0)) : 0;
  const duckEnabled = clip.autoDuck === true;
  const amount = clip.autoDuckAmount ?? DEFAULT_DUCK_AMOUNT;
  return (
    <View style={clipStyles.inspector}>
      <Text accessibilityRole="header" style={[clipStyles.heading, { color: colors.foreground }]}>クリップ音声</Text>
      <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 13 }}>{clip.name}</Text>
      <Text style={{ color: colors.muted, fontSize: 13 }}>WAV書き出しに反映されます。</Text>
      <View style={[clipStyles.section, { borderColor: colors.border }]}>
        <Text accessibilityRole="header" style={labelStyle}>フェード</Text>
        <AudioStepper label="フェードイン" value={fade(clip.audioFadeIn)} min={0} max={5} step={0.5} unit="s"
          onChange={(audioFadeIn) => onChange({ audioFadeIn })} />
        <AudioStepper label="フェードアウト" value={fade(clip.audioFadeOut)} min={0} max={5} step={0.5} unit="s"
          onChange={(audioFadeOut) => onChange({ audioFadeOut })} />
      </View>
      <View style={[clipStyles.section, { borderColor: colors.border }]}>
        <Text accessibilityRole="header" style={labelStyle}>3バンドEQ</Text>
        <View style={clipStyles.choices}>
          {EQ_PRESETS.map(({ id, label }) => {
            const preset: AudioEqSettings = AUDIO_EQ_PRESETS[id];
            return <AudioSettingButton key={id} label={`EQプリセット ${label}`} text={label}
              selected={EQ_BANDS.every(({ id }) => eq[id] === preset[id])}
              onPress={() => onChange({ audioEq: { ...preset } })} />;
          })}
        </View>
        {EQ_BANDS.map(({ id, label }) => (
          <AudioStepper key={id} label={label} value={eq[id]} min={-12} max={12} step={2} unit="dB"
            onChange={(db) => onChange({ audioEq: { ...eq, [id]: db } })} />
        ))}
      </View>
      <View style={[clipStyles.section, { borderColor: colors.border }]}>
        <View style={clipStyles.row}>
          <Text accessibilityRole="header" style={labelStyle}>自動ダッキング</Text>
          <AudioSettingButton label="自動ダッキング" text={duckEnabled ? "ON" : "OFF"} selected={duckEnabled}
            onPress={() => onChange({ autoDuck: !duckEnabled })} />
        </View>
        <View style={clipStyles.choices}>
          {[20, 50, 75].map((percent) => (
            <AudioSettingButton key={percent} label={`自動ダッキングの減衰量 ${percent}%`} text={`${percent}%`}
              selected={amount === percent} disabled={!duckEnabled} onPress={() => onChange({ autoDuckAmount: percent })} />
          ))}
        </View>
      </View>
    </View>
  );
}

const clipStyles = StyleSheet.create({
  inspector: { gap: 6, marginBottom: 20 },
  heading: { fontSize: 16, fontWeight: "700" },
  empty: { fontSize: 13, lineHeight: 20, marginBottom: 16 },
  section: { borderTopWidth: 1, paddingTop: 10, marginTop: 6, gap: 6 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 },
  label: { fontSize: 14, fontWeight: "600" },
  controls: { flexDirection: "row", alignItems: "center", gap: 6 },
  value: { minWidth: 54, textAlign: "center", fontSize: 13, fontVariant: ["tabular-nums"] },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  button: {
    minWidth: MIN_TOUCH_HEIGHT, minHeight: MIN_TOUCH_HEIGHT, paddingHorizontal: 10, paddingVertical: 4,
    justifyContent: "center", alignItems: "center", borderRadius: 8,
  },
});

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
  beatMarkers: BeatMarker[];
  setBeatMarkers: Dispatch<SetStateAction<BeatMarker[]>>;
  currentPlaybackTime: number;
  tracks: TimelineTrack[];
  setTracks: Dispatch<SetStateAction<TimelineTrack[]>>;
  voiceStatus: "idle" | "starting" | "recording" | "stopping";
  audioError: string | null;
  onToggleVoiceOver: () => void;
  onExtractAudio: () => void;
  selectedClip?: TimelineClip;
  updateSelectedClip: (updates: ClipAudioSettings) => void;
  beatSource?: TimelineClip;
  silenceSource?: TimelineClip;
  onAddDetectedBeats: (source: TimelineClip, markers: BeatMarker[]) => number | null;
  onCutSilence: (source: TimelineClip, ranges: TimeRange[], syncAllTracks: boolean) => number | null;
  onSplitSelectedClipAtBeats?: () => number | null;
};

/** Waveform analysis, manual beat markers, noise reduction, voice over and audio extraction. */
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
  selectedClip,
  updateSelectedClip,
  beatSource,
  silenceSource,
  onAddDetectedBeats,
  onCutSilence,
  onSplitSelectedClipAtBeats,
}: AudioToolsPanelProps) {
  const [preset, setPreset] = useState<(typeof SILENCE_PRESETS)[number]>(SILENCE_PRESETS[1]);
  const [syncAllTracks, setSyncAllTracks] = useState(true);
  const [analyzing, setAnalyzing] = useState<AnalysisKind | null>(null);
  const [analysisStatus, setAnalysisStatus] = useState({ beat: "", silence: "" });
  const [beatSplitStatus, setBeatSplitStatus] = useState("");
  const estimatedBpm = estimateBpmFromBeats(beatMarkers);
  const splitSelectedClipAtBeats = () => {
    if (!onSplitSelectedClipAtBeats) return;
    const splitCount = onSplitSelectedClipAtBeats();
    const message = splitCount === null
      ? "分割するクリップを選択してください"
      : splitCount > 0
        ? `${splitCount}箇所のビートで分割しました`
        : "選択クリップの範囲内に分割できるビートがありません";
    setBeatSplitStatus(message);
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(message);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  };
  const analysisInProgress = useRef(false);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const toggleSyncAllTracks = () => {
    if (!analysisInProgress.current) setSyncAllTracks((checked) => !checked);
  };

  async function analyze(kind: AnalysisKind) {
    if (analysisInProgress.current || !mountedRef.current) return;
    const report = (message: string) => {
      if (!mountedRef.current) return;
      setAnalysisStatus((previous) => ({ ...previous, [kind]: message }));
      if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(message);
    };
    const source = kind === "beat" ? beatSource : silenceSource;
    if (!source) {
      report(kind === "beat" ? "解析できる音声や動画がありません。" : "カットするクリップがありません。");
      return;
    }
    if (source.isReversed || source.speedCurve || source.freezeFrameAt != null) {
      report("逆再生・可変速・静止フレームのクリップは解析できません。");
      return;
    }

    analysisInProgress.current = true;
    setAnalyzing(kind);
    report("波形を解析中…");
    try {
      const waveform = await loadAudioWaveform(source.sourceUri);
      if (!mountedRef.current) return;
      if (!waveform) {
        report("波形を読み込めませんでした。音声を含むクリップを使用してください。");
        return;
      }
      const { trimStart, trimEnd, timelineOffset, speed } = sanitizeClipTiming(source);
      const range = { start: trimStart, end: trimEnd };
      const changedMessage = "解析中に対象クリップが変わりました。もう一度お試しください。";
      if (kind === "beat") {
        const detected = detectBeatMarkers(waveform, { range, timelineOffset, speed });
        const added = onAddDetectedBeats(source, detected);
        if (added === null) report(changedMessage);
        else if (added > 0) report(`ビートマーカーを${added}個追加しました。`);
        else if (detected.length > 0) report("検出した位置にはすでにマーカーがあります。");
        else report("ビートは検出されませんでした。");
      } else {
        const silence = detectSilenceIntervals(waveform, { threshold: preset.threshold, range });
        const removed = onCutSilence(source, silence, syncAllTracks);
        if (removed === null) report(changedMessage);
        else if (removed > 0) report(`${removed}か所の無音区間をカットしました。`);
        else report("カットできる無音区間はありませんでした。");
      }
    } catch {
      report("波形の解析に失敗しました。もう一度お試しください。");
    } finally {
      analysisInProgress.current = false;
      if (mountedRef.current) setAnalyzing(null);
    }
  }

  const renderAnalysisAction = (kind: AnalysisKind, label: string) => (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: analyzing !== null, busy: analyzing === kind }}
        aria-busy={analyzing === kind}
        disabled={analyzing !== null}
        onPress={() => void analyze(kind)}
        style={({ pressed }) => [
          styles.effectRow,
          {
            minHeight: MIN_TOUCH_HEIGHT,
            justifyContent: "center",
            borderColor: analyzing ? colors.border : colors.primary,
            backgroundColor: pressed ? colors.border : colors.surface,
          },
        ]}
      >
        <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", textAlign: "center" }}>
          {label}
        </Text>
      </Pressable>
      <View
        collapsable={false}
        accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
        aria-live={Platform.OS === "web" ? "polite" : undefined}
      >
        {!!analysisStatus[kind] && (
          <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20, marginTop: 8 }}>
            {analysisStatus[kind]}
          </Text>
        )}
      </View>
    </>
  );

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
    <ScrollView style={{ flex: 1 }} nestedScrollEnabled showsVerticalScrollIndicator={false}>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>音声ツール</Text>
        <ClipAudioControls clip={selectedClip} onChange={updateSelectedClip} />

        {/* Beat Markers */}
        <Text accessibilityRole="header" style={[styles.subLabel, { color: colors.foreground }]}>ビートマーカー</Text>
        {renderAnalysisAction("beat", "波形でビート自動検出")}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setBeatMarkers((prev) => [...prev, { time: currentPlaybackTime }]);
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
          }}
          style={({ pressed }) => [
            styles.applyBtn,
            { minHeight: MIN_TOUCH_HEIGHT, backgroundColor: pressed ? colors.border : colors.surface },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: colors.foreground }]}>ビートをタップ ({beatMarkers.length})</Text>
        </Pressable>

        {beatMarkers.length > 0 && (
          <View style={{ marginTop: 8, marginBottom: 12 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  マーカー: {beatMarkers.length}個
                </Text>
                {estimatedBpm !== null && (
                  <View
                    testID="beat-bpm-badge"
                    style={[styles.miniChip, { backgroundColor: colors.warning, paddingHorizontal: 8, paddingVertical: 2 }]}
                  >
                    <Text style={{ color: colors.background, fontSize: 12, fontWeight: "700" }}>
                      約 {estimatedBpm} BPM
                    </Text>
                  </View>
                )}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="ビートマーカーをすべて削除"
                onPress={() => setBeatMarkers([])}
                style={({ pressed }) => ({
                  minHeight: MIN_TOUCH_HEIGHT,
                  minWidth: MIN_TOUCH_HEIGHT,
                  justifyContent: "center",
                  backgroundColor: pressed ? colors.border : undefined,
                })}
              >
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>全削除</Text>
              </Pressable>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <View style={{ flexDirection: "row", gap: 4 }}>
                {[...beatMarkers].sort((a, b) => a.time - b.time).map((bm, i) => (
                  <View key={i} style={[styles.miniChip, { backgroundColor: colors.warning }]}>
                    <Text style={{ color: colors.background, fontSize: 12, fontWeight: "600" }}>{bm.time.toFixed(1)}s</Text>
                  </View>
                ))}
              </View>
            </ScrollView>
            {onSplitSelectedClipAtBeats && (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="選択クリップをビートで自動分割"
                  onPress={splitSelectedClipAtBeats}
                  style={({ pressed }) => [
                    styles.effectRow,
                    {
                      minHeight: MIN_TOUCH_HEIGHT,
                      justifyContent: "center",
                      marginTop: 8,
                      borderColor: colors.primary,
                      backgroundColor: pressed ? colors.border : colors.surface,
                    },
                  ]}
                >
                  <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", textAlign: "center" }}>
                    選択クリップをビートで自動分割
                  </Text>
                </Pressable>
                <View
                  collapsable={false}
                  accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
                  aria-live={Platform.OS === "web" ? "polite" : undefined}
                >
                  {!!beatSplitStatus && (
                    <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20, marginTop: 6 }}>
                      {beatSplitStatus}
                    </Text>
                  )}
                </View>
              </>
            )}
          </View>
        )}

        <View style={{ marginTop: 16, marginBottom: 16, gap: 8 }}>
          <Text accessibilityRole="header" style={[styles.subLabel, { color: colors.foreground, marginBottom: 0 }]}>無音カット</Text>
          <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}>
            {silenceSource ? `対象：${silenceSource.name}` : "対象クリップがありません"}
          </Text>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>無音の検出感度</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {SILENCE_PRESETS.map((option) => (
              <Pressable
                key={option.label}
                accessibilityRole="button"
                accessibilityLabel={`無音の検出感度 ${option.label}`}
                accessibilityState={{ selected: preset === option, disabled: analyzing !== null }}
                aria-pressed={Platform.OS === "web" ? preset === option : undefined}
                disabled={analyzing !== null}
                onPress={() => setPreset(option)}
                style={({ pressed }) => [
                  styles.effectRow,
                  {
                    flex: 1,
                    minHeight: MIN_TOUCH_HEIGHT,
                    padding: 6,
                    justifyContent: "center",
                    borderColor: preset === option ? colors.primary : colors.border,
                    backgroundColor: pressed || preset === option ? colors.border : colors.surface,
                  },
                ]}
              >
                <Text style={{
                  color: colors.foreground,
                  fontSize: 14,
                  fontWeight: preset === option ? "700" : "500",
                  textDecorationLine: preset === option ? "underline" : "none",
                }}>
                  {option.label}
                </Text>
              </Pressable>
            ))}
          </View>
          <Pressable
            accessibilityRole="switch"
            accessibilityLabel="他トラック・字幕・マーカーも連動"
            accessibilityState={{ checked: syncAllTracks, disabled: analyzing !== null }}
            aria-checked={syncAllTracks}
            disabled={analyzing !== null}
            onPress={toggleSyncAllTracks}
            // On web, Pressable handles Space for buttons but not for switches.
            {...(Platform.OS === "web" ? ({
              onKeyDown: (event: { key: string; repeat: boolean; preventDefault: () => void }) => {
                if (event.key !== " ") return;
                event.preventDefault();
                if (!event.repeat) toggleSyncAllTracks();
              },
            } as object) : {})}
            style={({ pressed }) => [
              styles.effectRow,
              {
                minHeight: MIN_TOUCH_HEIGHT,
                gap: 12,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.border : colors.surface,
                opacity: analyzing !== null ? 0.5 : 1,
              },
            ]}
          >
            <Text style={{ flex: 1, color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
              他トラック・字幕・マーカーも連動
            </Text>
            <View
              style={{
                width: 38,
                height: 22,
                borderRadius: 11,
                borderWidth: 1,
                borderColor: syncAllTracks ? colors.primary : colors.foreground,
                backgroundColor: syncAllTracks ? colors.primary : colors.surface,
                justifyContent: "center",
                alignItems: syncAllTracks ? "flex-end" : "flex-start",
                paddingHorizontal: 3,
              }}
            >
              <View style={{
                width: 14, height: 14, borderRadius: 7,
                backgroundColor: syncAllTracks ? colors.background : colors.foreground,
              }} />
            </View>
          </Pressable>
          {renderAnalysisAction("silence", "無音区間を自動カット")}
        </View>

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
                    <Text style={{ color: isActive ? readableTextOn(colors.primary) : colors.foreground, fontSize: 12, fontWeight: "600" }}>{level}</Text>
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
          accessibilityRole="button"
          accessibilityLabel="音声設定を適用"
          onPress={onApply}
          style={({ pressed }) => [
            styles.applyBtn,
            { minHeight: MIN_TOUCH_HEIGHT, backgroundColor: colors.primary },
            pressed && { opacity: 0.9 },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
