import { useState } from "react";
import { AccessibilityInfo, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import {
  CAPTION_STYLE_PRESETS, formatSrt, parseSubtitlesDetailed, planCaptionImport,
  type CaptionCue, type CaptionImportResult, type CaptionStylePresetId,
} from "@/lib/auto-captions";
import type { TextOverlay } from "@/lib/editor-context";

type CaptionPanelProps = {
  colors: ThemeColorPalette;
  overlays: readonly TextOverlay[];
  onImport: (cues: readonly CaptionCue[], presetId: CaptionStylePresetId) => CaptionImportResult;
};

export function CaptionPanel({ colors, overlays, onImport }: CaptionPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [presetId, setPresetId] = useState<CaptionStylePresetId>("classic-outline");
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
    const result = cues.length ? onImport(cues, presetId) : { addedCount: 0, skippedCues: [] };
    // After a partial import the box keeps only what was not imported, so a retry cannot duplicate captions.
    const plan = planCaptionImport(source, invalidBlocks, result);
    setImportError(plan.incomplete);
    setSource(plan.source);
    report(plan.message);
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
        <Text style={[styles.label, { color: colors.foreground }]}>自動字幕（SRT / VTT）</Text>
        <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
          <IconSymbol name="chevron.right" size={16} color={colors.foreground} style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }} />
        </View>
      </Pressable>
      {expanded && (
        <View style={styles.form}>
          <Text style={[styles.label, { color: colors.foreground }]}>字幕スタイル</Text>
          <View style={styles.presets}>
            {CAPTION_STYLE_PRESETS.map((preset) => {
              const selected = preset.id === presetId;
              return (
                <Pressable
                  key={preset.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setPresetId(preset.id)}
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
  chip: { minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, borderWidth: 1, borderRadius: 8 },
  input: { minHeight: 94, padding: 10, borderWidth: 1, borderRadius: 8, fontSize: 14, textAlignVertical: "top" },
  action: { minHeight: 44, alignItems: "center", justifyContent: "center", padding: 8, borderWidth: 1, borderRadius: 8 },
  emptyStatus: { height: 0 },
  output: { padding: 10, borderWidth: 1, borderRadius: 8, fontSize: 14, lineHeight: 21 },
});
