import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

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
import { exportSubtitleFile, parseSubtitles, pickSubtitleFile, type SubtitleFormat } from "@/lib/srt-subtitles";
import { InterchangeExportError } from "@/lib/export-interchange";
import type { TextOverlay } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { CAPTION_ENTRANCE_PRESETS, captionEntranceIdOf, type CaptionEntrancePreset, type WordHighlightStyle } from "@/lib/text-animation";
import { filterCaptionsByQuery, hiddenSelectedCount, isCuttableCaption, summarizeTextBasedCut } from "@/lib/text-based-edit";

/** Motion fields the panel edits in bulk across every caption. An explicit `undefined` clears a field. */
export type CaptionMotionPatch = Partial<Pick<TextOverlay, "animationIn" | "wordHighlight">>;

type CaptionPanelProps = {
  projectTitle: string;
  projectDuration?: number;
  colors: ThemeColorPalette;
  overlays: readonly TextOverlay[];
  onImport: (cues: readonly CaptionCue[], style: CaptionStyle) => CaptionImportResult;
  onTranscribe: (language: CaptionLanguage | undefined, signal: AbortSignal) => Promise<readonly CaptionCue[]>;
  selectedCaption?: TextOverlay;
  onApplyStyle: (style: CaptionStyle) => void;
  /** Applies entrance animation / word highlight to every existing caption. */
  onApplyMotion: (patch: CaptionMotionPatch) => void;
  /** Ripple-cuts the captions' time out of the timeline; returns the number of ranges removed. */
  onCutCaptions?: (captionIds: readonly string[]) => number | null;
  onSeekToTime?: (timeSec: number) => void;
};

const languages: readonly { value?: CaptionLanguage; label: string }[] = [
  { label: "自動" }, { value: "ja", label: "日本語" }, { value: "en", label: "英語" },
];

const timecode = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

type TextBasedEditSectionProps = Pick<CaptionPanelProps, "colors" | "overlays" | "onSeekToTime">
  & Required<Pick<CaptionPanelProps, "onCutCaptions">>;

/** Transcript list where the lines marked for deletion are cut out of the video in one step. */
function TextBasedEditSection({ colors, overlays, onCutCaptions, onSeekToTime }: TextBasedEditSectionProps) {
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);
  const [status, setStatus] = useState("");

  // Drop selections whose caption is gone, so a later caption reusing the ID is not preselected.
  useEffect(() => {
    const present = new Set(overlays.filter(isCaptionOverlay).map(({ id }) => id));
    setSelectedIds((previous) => {
      const next = previous.filter((id) => present.has(id));
      return next.length === previous.length ? previous : next;
    });
  }, [overlays]);

  const hasCaptions = overlays.some(isCaptionOverlay);
  const visible = filterCaptionsByQuery(overlays, query);
  const selected = new Set(selectedIds);
  const summary = summarizeTextBasedCut(overlays, selectedIds);
  const hiddenCount = hiddenSelectedCount(overlays, visible, selectedIds);
  const markedBackground = blendOver(colors.surface, colors.error, 0.14);
  const markedText = readableAccentOn(markedBackground, colors.muted);

  const toggle = (id: string) => {
    setStatus("");
    setSelectedIds((previous) => previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]);
  };
  const cut = () => {
    const removed = onCutCaptions(selectedIds);
    const message = removed
      ? `${removed}区間（-${summary.totalRemovedSec.toFixed(1)}s）をカットしました`
      : "カットできる区間がありませんでした。字幕の時刻を確認してください。";
    if (removed) setSelectedIds([]);
    setStatus(message);
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(message);
  };

  return (
    <>
      {hasCaptions && (
        <View testID="text-based-edit-section" style={[styles.motionBox, { borderColor: colors.border }]}>
          <Text accessibilityRole="header" style={[styles.label, { color: colors.foreground }]}>テキストベース編集</Text>
          <Text style={[styles.hint, { color: colors.foreground }]}>
            選んだ字幕の時間を全トラックからカットします。速度ランプ・速度カーブ・逆再生・静止フレームのクリップは分割せず、位置だけを詰めます。
          </Text>
          <TextInput
            testID="text-edit-search"
            accessibilityLabel="字幕の文章を検索"
            autoCapitalize="none"
            autoCorrect={false}
            value={query}
            onChangeText={setQuery}
            placeholder="字幕の文章を検索"
            placeholderTextColor={colors.muted}
            style={[styles.search, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.muted }]}
          />
          {visible.length === 0 ? (
            <Text style={[styles.hint, { color: colors.foreground }]}>一致する字幕がありません。</Text>
          ) : (
            <ScrollView style={styles.transcript} nestedScrollEnabled keyboardShouldPersistTaps="handled">
              <View style={styles.transcriptRows}>
                {visible.map((caption) => {
                  const cuttable = isCuttableCaption(caption);
                  const checked = cuttable && selected.has(caption.id);
                  const textColor = checked ? markedText : colors.foreground;
                  return (
                    <View key={caption.id} style={styles.transcriptRow}>
                      <Pressable
                        testID={`text-edit-item-${caption.id}`}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked, disabled: !cuttable }}
                        aria-checked={checked}
                        accessibilityLabel={`${timecode(caption.startTime)} ${caption.text}`}
                        accessibilityHint={cuttable ? "選ぶと動画からカットする対象になります" : "時刻が不正なためカットできません"}
                        disabled={!cuttable}
                        onPress={() => toggle(caption.id)}
                        style={({ pressed }) => [styles.line, {
                          borderColor: checked ? colors.error : pressed ? colors.primary : colors.border,
                          backgroundColor: checked ? markedBackground : colors.surface,
                        }, !cuttable && styles.disabledLine]}
                      >
                        <View style={[styles.checkbox, { borderColor: checked ? colors.error : colors.muted, backgroundColor: checked ? colors.error : "transparent" }]}>
                          {checked && <IconSymbol name="checkmark" size={14} color={readableTextOn(colors.error)} />}
                        </View>
                        <Text style={[styles.timecode, { color: textColor }]}>{timecode(caption.startTime)}</Text>
                        <Text style={[styles.lineText, { color: textColor }, checked && styles.struck]}>{caption.text}</Text>
                      </Pressable>
                      {onSeekToTime && (
                        <Pressable
                          testID={`text-edit-seek-${caption.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={`${timecode(caption.startTime)} の字幕へ移動`}
                          onPress={() => onSeekToTime(caption.startTime)}
                          style={({ pressed }) => [styles.jump, { borderColor: pressed ? colors.primary : colors.border, backgroundColor: colors.surface }]}
                        >
                          <IconSymbol name="play.fill" size={16} color={colors.foreground} />
                        </Pressable>
                      )}
                    </View>
                  );
                })}
              </View>
            </ScrollView>
          )}
          {summary.selectedCount > 0 && (
            <>
              {hiddenCount > 0 && (
                <Text style={[styles.hint, { color: colors.foreground }]}>検索で非表示の {hiddenCount} 件もカット対象です。</Text>
              )}
              <Pressable
                testID="text-edit-cut"
                accessibilityRole="button"
                accessibilityHint="元に戻す操作で復元できます"
                accessibilityState={{ disabled: summary.rangeCount === 0 }}
                disabled={summary.rangeCount === 0}
                onPress={cut}
                style={({ pressed }) => [styles.action, { backgroundColor: colors.error, borderColor: colors.error, opacity: pressed || summary.rangeCount === 0 ? 0.7 : 1 }]}
              >
                <Text style={[styles.label, styles.centered, { color: readableTextOn(colors.error) }]}>
                  選択した {summary.selectedCount} 件を動画からカット (-{summary.totalRemovedSec.toFixed(1)}s)
                </Text>
              </Pressable>
              <Pressable
                testID="text-edit-clear"
                accessibilityRole="button"
                onPress={() => setSelectedIds([])}
                style={({ pressed }) => [styles.action, { borderColor: colors.muted, backgroundColor: pressed ? colors.surface : colors.background }]}
              >
                <Text style={[styles.label, { color: colors.foreground }]}>選択を解除</Text>
              </Pressable>
            </>
          )}
        </View>
      )}
      {/* Outside the section: cutting every caption removes the section but must still be announced. */}
      <Text
        accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
        aria-live={Platform.OS === "web" ? "polite" : undefined}
        style={status ? [styles.hint, { color: colors.foreground }] : styles.emptyStatus}
      >
        {status}
      </Text>
    </>
  );
}

export function CaptionPanel({ projectTitle, projectDuration, colors, overlays, onImport, onTranscribe, selectedCaption, onApplyStyle, onApplyMotion, onCutCaptions, onSeekToTime }: CaptionPanelProps) {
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

  const [fileBusy, setFileBusy] = useState(false);
  const [fileStatus, setFileStatus] = useState({ text: "", error: false });
  const fileRequest = useRef<AbortController | null>(null);
  useEffect(() => () => fileRequest.current?.abort(), []);
  const hasText = overlays.some(({ text }) => text.trim());
  const runFileAction = async (action: "import" | SubtitleFormat) => {
    if (fileRequest.current) return;
    const controller = new AbortController();
    fileRequest.current = controller;
    setFileBusy(true);
    let text = "";
    let error = false;
    try {
      if (action === "import") {
        const input = await pickSubtitleFile();
        if (input === null || controller.signal.aborted) return;
        const result = parseSubtitles(input, { maxDurationSec: projectDuration });
        if (!result.ok) {
          error = true;
          text = result.error;
        } else {
          // Use the same single undo step, legacy text preservation and ID allocation as pasted cues.
          const cues = result.overlays.map(({ startTime, endTime, text }) => ({ start: startTime, end: endTime, text }));
          const { addedCount, skippedCues } = latestImport.current(cues, CAPTION_STYLE_PRESETS[0]);
          error = addedCount === 0;
          text = [`字幕を ${addedCount} 件追加しました。`, ...result.warnings,
            skippedCues.length ? `動画の範囲外の ${skippedCues.length} 件を除外しました。` : ""].filter(Boolean).join("\n");
        }
      } else {
        const { filename, cueCount } = await exportSubtitleFile({
          title: projectTitle, duration: projectDuration ?? 3, textOverlays: overlays,
        }, action);
        text = `${filename} に字幕を ${cueCount} 件書き出しました。`;
      }
    } catch (cause) {
      error = true;
      text = cause instanceof InterchangeExportError || cause instanceof RangeError
        ? cause.message : action === "import" ? "字幕ファイルを読み込めませんでした。" : "字幕を書き出せませんでした。";
    } finally {
      fileRequest.current = null;
      if (!controller.signal.aborted) {
        setFileBusy(false);
        setFileStatus({ text, error });
        if (text && Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(text);
      }
    }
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
          <Text style={[styles.label, { color: colors.foreground }]}>字幕ファイル (SRT / VTT)</Text>
          <View style={styles.presets}>
            {(["import", "srt", "vtt"] as const).map((action) => {
              const disabled = fileBusy || (action !== "import" && !hasText);
              return (
                <Pressable
                  key={action}
                  accessibilityRole="button"
                  accessibilityState={{ disabled }}
                  disabled={disabled}
                  onPress={() => void runFileAction(action)}
                  style={({ pressed }) => [styles.action, {
                    borderColor: pressed ? colors.primary : colors.border, backgroundColor: colors.surface,
                  }, disabled && styles.disabledLine]}
                >
                  <Text style={[styles.label, { color: colors.foreground }]}>
                    {action === "import" ? "SRT/VTT 読込" : `${action.toUpperCase()} 書き出し`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {!hasText && <Text style={[styles.hint, { color: colors.muted }]}>テキストや字幕を追加すると書き出せます。</Text>}
          <Text accessibilityLiveRegion="polite" role="status" style={[styles.hint, { color: fileStatus.error ? colors.error : colors.foreground }]}>
            {fileBusy ? "字幕ファイルを処理中…" : fileStatus.text || "読込上限 2MB・2,000 件"}
          </Text>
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
          {onCutCaptions && (
            <TextBasedEditSection colors={colors} overlays={overlays} onCutCaptions={onCutCaptions} onSeekToTime={onSeekToTime} />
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
  disabledLine: { opacity: 0.5 },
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
  hint: { fontSize: 13, lineHeight: 19 },
  search: { minHeight: 44, paddingHorizontal: 10, borderWidth: 1, borderRadius: 8, fontSize: 14 },
  transcript: { maxHeight: 264 },
  transcriptRows: { gap: 8 },
  transcriptRow: { flexDirection: "row", alignItems: "stretch", gap: 8 },
  line: { flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderWidth: 1, borderRadius: 8 },
  checkbox: { width: 18, height: 18, alignItems: "center", justifyContent: "center", borderWidth: 2, borderRadius: 4 },
  timecode: { fontSize: 12, fontVariant: ["tabular-nums"] },
  lineText: { flex: 1, fontSize: 14, lineHeight: 20 },
  struck: { textDecorationLine: "line-through" },
  jump: { width: 44, minHeight: 44, alignItems: "center", justifyContent: "center", borderWidth: 1, borderRadius: 8 },
  centered: { textAlign: "center" },
});
