import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { CustomPresetBar } from "@/components/editor/custom-preset-bar";
import { WordHighlightControls } from "@/components/editor/word-highlight-controls";
import { deleteCaptionPreset, saveCaptionPreset } from "@/lib/custom-presets";
import type { CaptionLanguage } from "@/lib/whisper-captions";
import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import {
  CAPTION_STYLE_PRESETS, formatCueBlock, formatSrt, isCaptionOverlay, parseSubtitlesDetailed, planCaptionImport,
  type CaptionCue, type CaptionImportResult, type CaptionStyle,
} from "@/lib/auto-captions";
import type { TextOverlay } from "@/lib/editor-context";
import { CAPTION_ENTRANCE_PRESETS, captionEntranceIdOf, type CaptionEntrancePreset, type WordHighlightStyle } from "@/lib/text-animation";

/** Motion fields the panel edits in bulk across every caption. An explicit `undefined` clears a field. */
export type CaptionMotionPatch = Partial<Pick<TextOverlay, "animationIn" | "wordHighlight">>;

type CaptionPanelProps = {
  colors: ThemeColorPalette;
  overlays: readonly TextOverlay[];
  onImport: (cues: readonly CaptionCue[], style: CaptionStyle) => CaptionImportResult;
  onTranscribe: (language: CaptionLanguage | undefined, signal: AbortSignal) => Promise<readonly CaptionCue[]>;
  selectedCaption?: TextOverlay;
  onApplyStyle: (style: CaptionStyle) => void;
  /** Applies entrance animation / word highlight to every existing caption. */
  onApplyMotion: (patch: CaptionMotionPatch) => void;
};

const languages: readonly { value?: CaptionLanguage; label: string }[] = [
  { label: "自動" }, { value: "ja", label: "日本語" }, { value: "en", label: "英語" },
];

export function CaptionPanel({ colors, overlays, onImport, onTranscribe, selectedCaption, onApplyStyle, onApplyMotion }: CaptionPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<{ id: string; style: CaptionStyle }>({ id: CAPTION_STYLE_PRESETS[0].id, style: CAPTION_STYLE_PRESETS[0] });
  const captionCount = overlays.filter(isCaptionOverlay).length;
  // Motion chosen here also styles captions imported later, so a fresh import matches the existing ones.
  const [motion, setMotion] = useState<{ entrance: CaptionEntrancePreset["id"]; highlight: WordHighlightStyle | undefined }>(() => {
    const first = overlays.find(isCaptionOverlay);
    return { entrance: captionEntranceIdOf(first?.animationIn), highlight: first?.wordHighlight };
  });
  const [motionStatus, setMotionStatus] = useState("");
  const entranceAnimation = CAPTION_ENTRANCE_PRESETS.find(({ id }) => id === motion.entrance)?.animation;
  const importStyle: CaptionStyle = {
    ...selection.style,
    ...(entranceAnimation && { animationIn: { ...entranceAnimation } }),
    ...(motion.highlight?.enabled && { wordHighlight: { ...motion.highlight } }),
  };
  // Async transcription resolves after the user may have changed motion, so it reads the latest style from a ref.
  const importStyleRef = useRef(importStyle);
  importStyleRef.current = importStyle;
  const announceMotion = (message: string) => {
    setMotionStatus(message);
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(message);
  };
  const chooseEntrance = (preset: CaptionEntrancePreset) => {
    setMotion((prev) => ({ ...prev, entrance: preset.id }));
    onApplyMotion({ animationIn: preset.animation && { ...preset.animation } });
    announceMotion(captionCount > 0 ? `字幕 ${captionCount} 件の入場を「${preset.label}」にしました。` : `入場は「${preset.label}」。次に追加する字幕に適用されます。`);
  };
  const chooseHighlight = (next: WordHighlightStyle | undefined) => {
    setMotion((prev) => ({ ...prev, highlight: next }));
    onApplyMotion({ wordHighlight: next && { ...next } });
    announceMotion(next?.enabled
      ? (captionCount > 0 ? `字幕 ${captionCount} 件に単語ハイライトを適用しました。` : "単語ハイライトをオンにしました。次に追加する字幕に適用されます。")
      : "単語ハイライトをオフにしました。");
  };
  const [language, setLanguage] = useState<CaptionLanguage>();
  const [transcription, setTranscription] = useState<{ busy: boolean; error: boolean; text: string; remaining?: string }>({ busy: false, error: false, text: "" });
  const request = useRef<AbortController | null>(null);
  const latestImport = useRef(onImport);
  latestImport.current = onImport;
  useEffect(() => () => request.current?.abort(), []);

  const [source, setSource] = useState("");
  const [importError, setImportError] = useState(false);
  const [status, setStatus] = useState("");
  const [output, setOutput] = useState<{ overlays: readonly TextOverlay[]; srt: string }>();

  const report = (message: string) => {
    setStatus(message);
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(message);
  };

  const generateCaptions = () => {
    const { cues, invalidBlocks } = parseSubtitlesDetailed(source);
    const result = cues.length ? onImport(cues, importStyle) : { addedCount: 0, skippedCues: [] };
    // After a partial import the box keeps only what was not imported, so a retry cannot duplicate captions.
    const plan = planCaptionImport(source, invalidBlocks, result);
    setImportError(plan.incomplete);
    setSource(plan.source);
    report(plan.message);
  };

  const transcribe = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setTranscription({ busy: true, error: false, text: "" });
    let text: string;
    let error = false;
    let remaining: string | undefined;
    try {
      const cues = await onTranscribe(language, controller.signal);
      if (controller.signal.aborted) return;
      if (cues.length === 0) {
        error = true;
        text = "話し声を検出できませんでした。音声と言語設定を確認してください。";
      } else {
        const result = latestImport.current(cues, importStyleRef.current);
        text = planCaptionImport("", [], result).message;
        error = result.skippedCues.length > 0;
        if (error) {
          remaining = result.skippedCues.map((cue) => formatCueBlock(cue)).join("\n\n");
          text = `${result.addedCount} 件を追加しました。動画の長さを超えた ${result.skippedCues.length} 件は、下の字幕をコピーし、時刻を修正して SRT 欄から取り込めます。`;
        }
      }
    } catch (cause) {
      error = true;
      text = cause instanceof Error ? cause.message : "文字起こしできませんでした。もう一度お試しください。";
    } finally {
      request.current = null;
    }
    if (!controller.signal.aborted) {
      setTranscription({ busy: false, error, text, remaining });
      if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(text);
    }
  };

  const exportCaptions = () => {
    const srt = formatSrt(overlays);
    setOutput(srt ? { overlays, srt } : undefined);
    report(srt ? "SRTを表示しました。下のテキストを選択してコピーできます。" : "書き出せるテキストがありません。");
  };

  return (
    <View style={[styles.section, { borderColor: colors.border }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={({ pressed }) => [styles.heading, { backgroundColor: pressed ? colors.surface : colors.background }]}
      >
        <Text style={[styles.label, { color: colors.foreground }]}>字幕</Text>
        <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
          <IconSymbol name="chevron.right" size={16} color={colors.foreground} style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }} />
        </View>
      </Pressable>
      {expanded && (
        <View style={styles.form}>
          <Text style={[styles.label, { color: colors.foreground }]}>文字起こしの言語</Text>
          <View style={styles.presets} accessibilityRole="radiogroup" accessibilityLabel="文字起こしの言語">
            {languages.map(({ value, label }) => (
              <Pressable
                key={label}
                accessibilityRole="radio"
                accessibilityState={{ checked: language === value, disabled: transcription.busy }}
                disabled={transcription.busy}
                onPress={() => setLanguage(value)}
                style={({ pressed }) => [styles.chip, {
                  borderColor: language === value || pressed ? colors.primary : colors.border,
                  backgroundColor: colors.surface,
                }]}
              >
                <Text style={{ color: colors.foreground, fontWeight: language === value ? "700" : "500" }}>{label}</Text>
              </Pressable>
            ))}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ busy: transcription.busy, disabled: transcription.busy }}
            disabled={transcription.busy}
            onPress={() => void transcribe()}
            style={({ pressed }) => [styles.action, styles.transcribe, {
              backgroundColor: pressed || transcription.busy ? colors.surface : colors.foreground,
              borderColor: colors.foreground,
            }]}
          >
            {({ pressed }) => (
              <>
                {transcription.busy && <ActivityIndicator color={colors.primary} />}
                <Text style={[styles.label, { color: pressed || transcription.busy ? colors.foreground : colors.background }]}>
                  {transcription.busy ? "文字起こし中…" : "音声から自動字幕"}
                </Text>
              </>
            )}
          </Pressable>
          {!!transcription.text && (
            <Text accessibilityLiveRegion="polite" aria-live="polite" style={{ color: transcription.error ? colors.error : colors.foreground }}>
              {transcription.text}
            </Text>
          )}
          {transcription.remaining && (
            <Text selectable style={[styles.output, { color: colors.foreground, borderColor: colors.border }]}>
              {transcription.remaining}
            </Text>
          )}
          <Text style={[styles.label, { color: colors.foreground }]}>字幕スタイル</Text>
          <View style={styles.presets}>
            {CAPTION_STYLE_PRESETS.map((preset) => {
              const selected = preset.id === selection.id;
              return (
                <Pressable
                  key={preset.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setSelection({ id: preset.id, style: preset })}
                  style={({ pressed }) => [
                    styles.chip,
                    { backgroundColor: colors.surface, borderColor: selected || pressed ? colors.primary : colors.muted },
                  ]}
                >
                  <Text style={{ color: colors.foreground, fontWeight: selected ? "700" : "500" }}>{preset.label}</Text>
                  {selected && (
                    <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
                      <IconSymbol name="checkmark" size={14} color={colors.foreground} />
                    </View>
                  )}
                </Pressable>
              );
            })}
          </View>
          <CustomPresetBar
            label="字幕プリセット"
            selectedId={selection.id}
            read={(store) => store.captionPresets}
            save={(name) => saveCaptionPreset(AsyncStorage, { name, style: selectedCaption ?? selection.style })}
            remove={(id) => deleteCaptionPreset(AsyncStorage, id)}
            apply={(preset) => {
              setSelection({ id: preset.id, style: preset.style });
              if (selectedCaption) onApplyStyle(preset.style);
            }}
          />
          <Text style={[styles.label, { color: colors.foreground }]}>演出・ハイライト</Text>
          <View style={[styles.motionBox, { borderColor: colors.border }]}>
            <Text style={{ color: colors.foreground, fontSize: 13 }}>
              {captionCount > 0 ? `字幕 ${captionCount} 件すべてに適用。追加する字幕にも自動で適用します。` : "追加する字幕に自動で適用します。"}
            </Text>
            <Text style={[styles.label, { color: colors.foreground }]}>入場アニメーション</Text>
            <View style={styles.presets} accessibilityRole="radiogroup" accessibilityLabel="字幕の入場アニメーション">
              {CAPTION_ENTRANCE_PRESETS.map((preset) => {
                const checked = motion.entrance === preset.id;
                return (
                  <Pressable
                    key={preset.id}
                    accessibilityRole="radio"
                    accessibilityState={{ checked }}
                    onPress={() => chooseEntrance(preset)}
                    style={({ pressed }) => [
                      styles.chip,
                      { backgroundColor: colors.surface, borderColor: checked || pressed ? colors.primary : colors.border, borderWidth: checked ? 2 : 1 },
                    ]}
                  >
                    <Text style={{ color: colors.foreground, fontWeight: checked ? "700" : "500" }}>{preset.label}</Text>
                    {checked && (
                      <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
                        <IconSymbol name="checkmark" size={14} color={colors.foreground} />
                      </View>
                    )}
                  </Pressable>
                );
              })}
            </View>
            <WordHighlightControls colors={colors} value={motion.highlight} onChange={chooseHighlight} scopeLabel="字幕の" />
            <Text
              accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
              aria-live={Platform.OS === "web" ? "polite" : undefined}
              style={motionStatus ? { color: colors.foreground, fontSize: 13, lineHeight: 19 } : styles.emptyStatus}
            >
              {motionStatus}
            </Text>
          </View>
          <Text style={[styles.label, { color: colors.foreground }]}>SRT / VTT を貼り付け</Text>
          <TextInput
            accessibilityLabel="SRT / VTT を貼り付け"
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            value={source}
            onChangeText={(value) => {
              setSource(value);
              if (importError) {
                setImportError(false);
                setStatus("");
              }
            }}
            placeholder={"1\n00:00:01,000 --> 00:00:03,000\nこんにちは"}
            placeholderTextColor={colors.muted}
            style={[styles.input, { color: colors.foreground, backgroundColor: colors.background, borderColor: importError ? colors.error : colors.muted }]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityHint="現在のテキストに字幕をまとめて追加します"
            onPress={generateCaptions}
            style={({ pressed }) => [styles.action, { backgroundColor: pressed ? colors.background : colors.foreground, borderColor: colors.foreground }]}
          >
            {({ pressed }) => (
              <Text style={[styles.label, { color: pressed ? colors.foreground : colors.background }]}>字幕を一括生成</Text>
            )}
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityHint="タイムラインのテキストをコピーできるSRT形式で表示します"
            onPress={exportCaptions}
            style={({ pressed }) => [
              styles.action,
              { borderColor: colors.muted, backgroundColor: pressed ? colors.surface : colors.background },
            ]}
          >
            <Text style={[styles.label, { color: colors.foreground }]}>SRT形式で書き出し</Text>
          </Pressable>
          <Text
            accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
            aria-live={Platform.OS === "web" ? "polite" : undefined}
            style={status ? { color: colors.foreground, lineHeight: 21 } : styles.emptyStatus}
          >
            {status}
          </Text>
          {output?.overlays === overlays && (
            <Text selectable style={[styles.output, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.muted }]}>
              {output.srt}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { borderWidth: 1, borderRadius: 10, marginBottom: 10 },
  heading: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", minHeight: 44, padding: 10, borderRadius: 9 },
  form: { gap: 8, paddingHorizontal: 10, paddingBottom: 10 },
  label: { fontSize: 14, fontWeight: "600" },
  presets: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  motionBox: { gap: 8, padding: 10, borderWidth: 1, borderRadius: 8 },
  chip: { minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, borderWidth: 1, borderRadius: 8 },
  input: { minHeight: 94, padding: 10, borderWidth: 1, borderRadius: 8, fontSize: 14, textAlignVertical: "top" },
  action: { minHeight: 44, alignItems: "center", justifyContent: "center", padding: 8, borderWidth: 1, borderRadius: 8 },
  transcribe: { flexDirection: "row", gap: 8, minWidth: 44 },
  emptyStatus: { height: 0 },
  output: { padding: 10, borderWidth: 1, borderRadius: 8, fontSize: 14, lineHeight: 21 },
});
