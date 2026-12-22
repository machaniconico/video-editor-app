import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import {
  Share, StyleSheet, Text, View, Pressable, ScrollView, TextInput,
  type PressableStateCallbackType, type TextStyle, type ViewStyle,
} from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { TimelineMarker, TimelineWorkArea } from "@/lib/editor-context";
import { MARKER_COLORS } from "@/lib/editor-context";
import {
  filterMarkersByColor, filterMarkersInRange, findAdjacentMarker, formatYouTubeChapters,
  projectMarkers, removeMarker, removeMarkersByTargets, sameMarkerTargets, updateMarker, type MarkerView,
} from "@/lib/timeline-markers";
import { readableAccentOn, readableTextOn } from "@/lib/editor-layout";

/** Subset of the editor screen's stylesheet used by the markers panel. */
type MarkersPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  subLabel: TextStyle;
  textInputField: TextStyle;
  colorRow: ViewStyle;
  colorDotSmall: ViewStyle;
  effectRow: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type MarkersPanelProps = {
  colors: ThemeColorPalette;
  styles: MarkersPanelStyles;
  onApply: () => void;
  onAddMarker: () => void;
  /** Timeline markers as stored (may be unsorted or malformed in old projects). */
  markers: TimelineMarker[];
  setMarkers: Dispatch<SetStateAction<TimelineMarker[]>>;
  markerColor: string;
  setMarkerColor: Dispatch<SetStateAction<string>>;
  markerLabel: string;
  setMarkerLabel: Dispatch<SetStateAction<string>>;
  currentPlaybackTime: number;
  onSeek?: (time: number) => void;
  workArea?: TimelineWorkArea;
};

type ClearConfirmation = {
  scope: "visible" | "workArea";
  color: string | null;
  targets: TimelineMarker[];
};

export function MarkersPanel({
  colors,
  styles,
  onApply,
  onAddMarker,
  markers,
  setMarkers,
  markerColor,
  setMarkerColor,
  markerLabel,
  setMarkerLabel,
  currentPlaybackTime,
  onSeek,
  workArea,
}: MarkersPanelProps) {
  const [filter, setFilter] = useState<string | null>(null);
  const [draft, setDraft] = useState<MarkerView | null>(null);
  const [confirmation, setConfirmation] = useState<ClearConfirmation | null>(null);
  const [shareError, setShareError] = useState(false);
  const rows = useMemo(() => projectMarkers(markers), [markers]);
  const usedColors = useMemo(() => [...new Set(rows.map((row) => row.color))], [rows]);
  const activeColor = filter && usedColors.includes(filter) ? filter : null;
  const visible = useMemo(() => filterMarkersByColor(rows, activeColor), [rows, activeColor]);
  const inWorkArea = useMemo(
    () => workArea ? filterMarkersInRange(visible, workArea.inPoint, workArea.outPoint) : [],
    [visible, workArea],
  );
  const pendingTargets = confirmation?.scope === "workArea" ? inWorkArea : visible;
  const targets = useMemo(() => visible.map((row) => row.source), [visible]);
  const chapters = useMemo(() => formatYouTubeChapters(markers, { includeStartChapter: true }), [markers]);

  const showConfirmation = confirmation !== null && confirmation.color === activeColor &&
    pendingTargets.length > 0 && sameMarkerTargets(confirmation.targets, pendingTargets.map((view) => view.source));
  useEffect(() => {
    if (confirmation && !showConfirmation) setConfirmation(null);
  }, [confirmation, showConfirmation]);

  function confirmClear() {
    if (!showConfirmation || !confirmation) return;
    const sources = confirmation.targets;
    setMarkers((prev) => removeMarkersByTargets(prev, sources).markers);
    setDraft((current) => {
      if (!current || sources.includes(current.source)) return null;
      const removedBefore = pendingTargets.filter((view) => view.index < current.index).length;
      return removedBefore ? { ...current, index: current.index - removedBefore } : current;
    });
    setConfirmation(null);
  }

  function seek(time: number) {
    if (!onSeek) return;
    onSeek(time);
    void Haptics.selectionAsync();
  }

  async function shareChapters() {
    setShareError(false);
    try {
      await Share.share({ message: chapters.text });
    } catch {
      setShareError(true);
    }
  }

  function action(title: string, press: () => void, disabled = false, primary = false) {
    const backgroundColor = primary ? colors.primary : colors.background;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={press}
        style={({ pressed }) => [
          styles.applyBtn, local.action,
          { backgroundColor, borderColor: primary ? colors.primary : colors.border, opacity: disabled ? 0.45 : pressed ? 0.7 : 1 },
        ]}
      >
        <Text style={[styles.applyBtnText, local.buttonText, { color: primary ? readableTextOn(backgroundColor) : colors.foreground }]}>
          {title}
        </Text>
      </Pressable>
    );
  }

  function palette(options: (string | null)[], selected: string | null, select: (color: string | null) => void, purpose: string) {
    return (
      <View style={[styles.colorRow, local.palette, { flexWrap: "wrap" }]}>
        {options.map((color) => {
          const checked = selected === color;
          const name = color ? colorName(color) : "すべて";
          return (
            <Pressable
              key={color ?? "all"}
              accessibilityRole="button"
              accessibilityLabel={`${purpose}、${name}`}
              accessibilityState={{ selected: checked }}
              onPress={() => select(color)}
              style={({ pressed }) => [
                local.touch, local.chip,
                { borderColor: checked ? colors.primary : colors.border, opacity: pressed ? 0.65 : 1 },
              ]}
            >
              {color ? (
                <View style={[styles.colorDotSmall, local.center, { backgroundColor: color, borderColor: colors.border }]}>
                  {checked && <IconSymbol name="checkmark" size={16} color={readableTextOn(color)} />}
                </View>
              ) : (
                <Text style={{ color: colors.foreground, fontWeight: checked ? "700" : "400" }}>すべて</Text>
              )}
            </Pressable>
          );
        })}
      </View>
    );
  }

  const inputStyle = [styles.textInputField, {
    color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background, minHeight: 44, marginBottom: 8,
  }];
  const heading = [local.heading, { color: colors.foreground }];
  const clearText = [local.buttonText, { color: readableAccentOn(colors.surface, colors.error) }];

  return (
    <ScrollView style={{ flex: 1 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
      <View style={[styles.panelInner, { flex: 0 }]}>
        <Text accessibilityRole="header" style={[styles.panelTitle, { color: colors.foreground }]}>マーカー＋メモ</Text>
        <View style={local.row}>
          {(["prev", "next"] as const).map((direction) => {
            const target = findAdjacentMarker(targets, currentPlaybackTime, direction);
            return (
              <View key={direction} style={local.flex}>
                {action(direction === "prev" ? "前のマーカー" : "次のマーカー",
                  () => target && seek(target.time), !onSeek || !target)}
              </View>
            );
          })}
        </View>
        <TextInput
          accessibilityLabel="新しいマーカーのメモ"
          value={markerLabel}
          onChangeText={setMarkerLabel}
          placeholder="メモを入力..."
          placeholderTextColor={colors.muted}
          style={inputStyle}
        />
        <Text style={[styles.subLabel, { color: colors.muted }]}>マーカーカラー</Text>
        {palette(MARKER_COLORS, markerColor, (color) => color && setMarkerColor(color), "追加する色")}
        {action("現在位置にマーカー追加", () => {
          onAddMarker();
          setFilter(null);
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        }, !Number.isFinite(currentPlaybackTime) || currentPlaybackTime < 0, true)}

        <View style={local.header}>
          <Text accessibilityRole="header" style={heading}>マーカー一覧 ({visible.length}/{rows.length})</Text>
          {!showConfirmation && visible.length > 0 && (
            <View style={local.clearActions}>
              <Pressable accessibilityRole="button" testID="markers-clear-visible" style={clearButtonStyle}
                onPress={() => setConfirmation({ scope: "visible", color: activeColor, targets })}>
                <Text style={clearText}>{activeColor ? "この色を削除" : "全削除"}</Text>
              </Pressable>
              {workArea && inWorkArea.length > 0 && (
                <Pressable accessibilityRole="button" testID="markers-clear-work-area" style={clearButtonStyle}
                  onPress={() => setConfirmation({
                    scope: "workArea", color: activeColor, targets: inWorkArea.map((view) => view.source),
                  })}>
                  <Text style={clearText}>範囲内を削除 ({inWorkArea.length})</Text>
                </Pressable>
              )}
            </View>
          )}
        </View>
        {showConfirmation && (
          <View style={[local.confirmation, { backgroundColor: colors.background, borderColor: colors.border }]}>
            <Text accessibilityRole="alert" style={heading}>{pendingTargets.length}件のマーカーを削除しますか？</Text>
            <View style={local.clearActions}>
              <Pressable accessibilityRole="button" style={clearButtonStyle} onPress={() => setConfirmation(null)}>
                <Text style={[local.buttonText, { color: colors.foreground }]}>キャンセル</Text>
              </Pressable>
              <Pressable accessibilityRole="button" testID="markers-confirm-clear" onPress={confirmClear}
                style={(state) => [...clearButtonStyle(state), { backgroundColor: colors.error }]}>
                <Text style={[local.buttonText, { color: readableTextOn(colors.error) }]}>削除する ({pendingTargets.length})</Text>
              </Pressable>
            </View>
          </View>
        )}
        {!rows.length ? <Text style={{ color: colors.muted }}>マーカーはまだありません。</Text> :
          palette([null, ...usedColors], activeColor, setFilter, "一覧と移動先を絞り込み")}
        {visible.map((mk) => {
          const description = `マーカー「${mk.label}」（${mk.time.toFixed(1)}秒）`;
          if (draft && draft.source === mk.source && draft.index === mk.index) {
            return (
              <View key={mk.index} style={[styles.effectRow, local.editor, { borderColor: draft.color }]}>
                <Text style={heading}>{mk.time.toFixed(1)}秒のマーカーを編集</Text>
                <TextInput autoFocus accessibilityLabel="マーカーのメモ" value={draft.label}
                  onChangeText={(label) => setDraft({ ...draft, label })} style={inputStyle} />
                {palette(MARKER_COLORS, draft.color, (color) => color && setDraft({ ...draft, color }), "変更する色")}
                <View style={local.row}>
                  <View style={local.flex}>{action("キャンセル", () => setDraft(null))}</View>
                  <View style={local.flex}>{action("保存", () => {
                    setMarkers((prev) => updateMarker(prev, mk.source, mk.index, { label: draft.label, color: draft.color }));
                    if (activeColor && activeColor !== draft.color) setFilter(null);
                    setDraft(null);
                  }, false, true)}</View>
                </View>
              </View>
            );
          }
          return (
            <View key={mk.index} style={[styles.effectRow, local.item, { borderColor: colors.border }]}>
              <Pressable accessibilityRole="button" accessibilityLabel={`${description}、${colorName(mk.color)}に移動`}
                disabled={!onSeek} accessibilityState={{ disabled: !onSeek }} onPress={() => seek(mk.time)}
                style={({ pressed }) => [local.flex, local.seek, pressed && { opacity: 0.65 }]}>
                <View style={[local.dot, { backgroundColor: mk.color, borderColor: colors.border }]} />
                <View style={local.flex}>
                  <Text style={heading} numberOfLines={2}>{mk.label}</Text>
                  <Text style={{ color: colors.muted, fontVariant: ["tabular-nums"] }}>{mk.time.toFixed(1)}秒</Text>
                </View>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel={`${description}を編集`}
                style={local.touch} onPress={() => setDraft({ ...mk, label: typeof mk.source.label === "string" ? mk.source.label : "" })}>
                <Text style={{ color: colors.foreground }}>編集</Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel={`${description}を削除`} style={local.touch}
                onPress={() => {
                  setMarkers((prev) => removeMarker(prev, mk.source, mk.index));
                  if (draft && draft.index > mk.index) setDraft({ ...draft, index: draft.index - 1 });
                }}>
                <Text style={{ color: colors.error }}>削除</Text>
              </Pressable>
            </View>
          );
        })}

        {chapters.count > 0 && (
          <View style={local.section}>
            <Text accessibilityRole="header" style={heading}>YouTube チャプター書き出し</Text>
            <Text style={{ color: colors.muted }}>全色・{chapters.count}件</Text>
            <Text selectable style={[local.preview, { color: colors.foreground, backgroundColor: colors.background }]}>{chapters.text}</Text>
            {chapters.warnings.length > 0 && <Text style={{ color: colors.foreground }}>{chapters.warnings.join("\n")}</Text>}
            {action("チャプターを共有", shareChapters)}
            {shareError && <Text accessibilityRole="alert" style={{ color: colors.error }}>共有できませんでした。プレビューを選択してコピーできます。</Text>}
          </View>
        )}
        {action("適用", onApply, false, true)}
      </View>
    </ScrollView>
  );
}

function colorName(color: string) {
  return ["赤", "オレンジ", "黄", "緑", "青", "紫", "ピンク", "白"][MARKER_COLORS.indexOf(color)] ?? color;
}

function clearButtonStyle({ pressed }: PressableStateCallbackType) {
  return [local.clearButton, pressed && { opacity: 0.7 }];
}

const local = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  center: { justifyContent: "center", alignItems: "center" },
  touch: { minWidth: 44, minHeight: 44, justifyContent: "center", alignItems: "center" },
  action: { borderWidth: 1, paddingHorizontal: 6, marginBottom: 10 },
  buttonText: { fontSize: 14, textAlign: "center" },
  row: { flexDirection: "row", gap: 8 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 48, flexWrap: "wrap" },
  clearActions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  clearButton: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", borderRadius: 10, paddingHorizontal: 8 },
  confirmation: { borderWidth: 1, borderRadius: 10, padding: 8, gap: 8, marginBottom: 8 },
  heading: { fontSize: 14, fontWeight: "600" },
  palette: { gap: 6, paddingBottom: 6, marginBottom: 0 },
  chip: { borderWidth: 2, borderRadius: 10, paddingHorizontal: 6 },
  editor: { flexDirection: "column", alignItems: "stretch", marginBottom: 6, gap: 8 },
  item: { padding: 4, paddingLeft: 10, marginBottom: 6 },
  dot: { width: 12, height: 12, borderRadius: 6, borderWidth: 1 },
  seek: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 },
  section: { marginTop: 14, gap: 8 },
  preview: { padding: 12, borderRadius: 10, lineHeight: 22, fontVariant: ["tabular-nums"] },
});
