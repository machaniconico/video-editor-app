import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { useMemo, useRef, useState } from "react";
import { FlatList, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import type { ThemeColorPalette } from "@/constants/theme";
import { TRACK_COLOR_PALETTE } from "@/lib/clip-meta";
import { readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { buildTimelineIndex, filterTimelineIndex, type TimelineIndexEntry, type TimelineIndexKind } from "@/lib/timeline-index";

const kinds = { all: "すべて", clip: "クリップ", text: "テキスト", marker: "マーカー" };
const labelColorModes = [{ value: "all", label: "すべて" }, { value: "any", label: "色付き" }];
type Kind = TimelineIndexKind | "all";

function timestamp(time: number) {
  const minutes = Math.floor(time / 60);
  const seconds = ((Math.floor(time * 10) % 600) / 10).toFixed(1);
  return `${String(minutes).padStart(2, "0")}:${seconds.padStart(4, "0")}`;
}

type Props = Parameters<typeof buildTimelineIndex>[0] & {
  colors: ThemeColorPalette;
  onClose: () => void;
  onSelectEntry: (entry: TimelineIndexEntry) => void;
  onOpenProjectStats?: () => void;
};

export function TimelineIndexModal({ colors, tracks, textOverlays, markers, onClose, onSelectEntry, onOpenProjectStats }: Props) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [labelColorFilter, setLabelColorFilter] = useState<string>("all");
  const [effectsOnly, setEffectsOnly] = useState(false);
  const [openingStats, setOpeningStats] = useState(false);
  const list = useRef<FlatList<TimelineIndexEntry>>(null);
  const entries = useMemo(() => buildTimelineIndex({ tracks, textOverlays, markers }), [tracks, textOverlays, markers]);
  const results = useMemo(() => filterTimelineIndex(entries, { query, kind, effectsOnly, labelColor: labelColorFilter }),
    [entries, query, kind, effectsOnly, labelColorFilter]);
  const accent = readableAccentOn(colors.background, colors.primary);
  const statsAccent = readableAccentOn(colors.surface, colors.primary);
  const muted = readableAccentOn(colors.background, colors.muted);
  const scrollToTop = () => list.current?.scrollToOffset({ offset: 0, animated: false });
  const updateQuery = (value: string) => {
    setQuery(value);
    scrollToTop();
  };
  const updateKind = (value: Kind) => {
    setKind(value);
    if (value === "text" || value === "marker") setLabelColorFilter("all");
    scrollToTop();
  };
  const updateLabelColor = (value: string) => {
    setLabelColorFilter(value);
    if (value !== "all" && (kind === "text" || kind === "marker")) setKind("clip");
    scrollToTop();
  };
  return (
    <Modal visible={!openingStats} onRequestClose={onClose}
      onDismiss={openingStats ? onOpenProjectStats : undefined} supportedOrientations={["portrait", "landscape"]}>
      <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: Platform.OS === "ios" ? 48 : 16, paddingBottom: 16 }} accessibilityViewIsModal onAccessibilityEscape={onClose}>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={s.body}>
          <View style={s.line}>
            <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 18, fontWeight: "600", flex: 1 }}>タイムライン索引</Text>
            <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{results.length}件</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="索引を閉じる" onPress={onClose} style={button}>
              <MaterialIcons name="close" size={22} color={colors.foreground} />
            </Pressable>
          </View>
          {onOpenProjectStats && (
            <Pressable testID="open-project-stats-button" accessibilityRole="button"
              accessibilityLabel="プロジェクト情報・診断を開く"
              onPress={() => {
                Keyboard.dismiss();
                // Wait for UIKit to finish dismissing the index before presenting the next modal.
                if (Platform.OS === "ios") setOpeningStats(true);
                else onOpenProjectStats();
              }}
              style={({ pressed }) => [s.statsButton, {
                backgroundColor: pressed ? colors.background : colors.surface,
              }]}>
              <MaterialIcons aria-hidden name="analytics" size={20} color={statsAccent} />
              <Text style={{ color: statsAccent, fontWeight: "600", flexShrink: 1 }}>プロジェクト情報</Text>
            </Pressable>
          )}
          <View style={[s.line, { backgroundColor: colors.surface, borderRadius: 8, paddingLeft: 12 }]}>
            <MaterialIcons name="search" size={20} color={colors.muted} />
            <TextInput accessibilityLabel="タイムラインを検索" placeholder="名前、字幕、メモ、効果で検索"
              placeholderTextColor={colors.muted} value={query} onChangeText={updateQuery}
              autoCorrect={false} autoCapitalize="none" returnKeyType="search"
              style={{ flex: 1, minHeight: 44, color: colors.foreground, fontSize: 15, paddingHorizontal: 6 }} />
            {query.length > 0 && (
              <Pressable accessibilityRole="button" accessibilityLabel="検索をクリア" onPress={() => updateQuery("")} style={button}>
                <MaterialIcons name="cancel" size={20} color={colors.muted} />
              </Pressable>
            )}
          </View>
          <FlatList ref={list} data={results} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
            ListHeaderComponent={
              <View style={{ paddingTop: 8 }}>
                <View style={[s.line, { flexWrap: "wrap", gap: 4 }]}>
                  {(Object.keys(kinds) as Kind[]).map(k => (
                    <Pressable key={k} accessibilityRole="button" accessibilityState={{ selected: kind === k }}
                      onPress={() => updateKind(k)} style={state => [button(state), s.chip, { backgroundColor: kind === k ? accent : colors.surface }]}>
                      <Text style={{ fontSize: 13, color: kind === k ? readableTextOn(accent) : colors.foreground }}>{kinds[k]}</Text>
                    </Pressable>
                  ))}
                </View>
                <Text style={[s.filterLabel, { color: muted }]}>クリップの色ラベル</Text>
                <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={s.colorFilters}>
                  {labelColorModes.map(({ value, label }) => {
                    const selected = labelColorFilter === value;
                    const ink = selected ? readableTextOn(accent) : colors.foreground;
                    return (
                      <Pressable key={value} accessibilityRole="button" accessibilityLabel={`クリップの色ラベル、${label}`}
                        accessibilityState={{ selected }} onPress={() => updateLabelColor(value)}
                        style={state => [button(state), s.colorChip, { backgroundColor: selected ? accent : colors.surface }]}>
                        {selected && <MaterialIcons aria-hidden name="check" size={16} color={ink} />}
                        <Text style={{ color: ink, fontSize: 13, fontWeight: "600" }}>{label}</Text>
                      </Pressable>
                    );
                  })}
                  {TRACK_COLOR_PALETTE.map(({ color, label }) => {
                    const selected = labelColorFilter === color;
                    return (
                      <Pressable key={color} accessibilityRole="button" accessibilityLabel={`クリップの色ラベル、${label}`}
                        accessibilityState={{ selected }} onPress={() => updateLabelColor(color)}
                        style={state => [button(state), s.swatchButton, { borderColor: selected ? accent : "transparent" }]}>
                        <View style={[s.swatch, { backgroundColor: color }]}>
                          {selected && <MaterialIcons aria-hidden name="check" size={18} color={readableTextOn(color)} />}
                        </View>
                      </Pressable>
                    );
                  })}
                </ScrollView>
                <Pressable accessibilityRole="checkbox" accessibilityLabel="エフェクト付きのみ" accessibilityState={{ checked: effectsOnly }}
                  onPress={() => { setEffectsOnly(value => !value); scrollToTop(); }}
                  style={({ pressed }) => [s.line, { minHeight: 44, gap: 6, opacity: pressed ? 0.7 : 1 }]}>
                  <MaterialIcons name={effectsOnly ? "check-box" : "check-box-outline-blank"} size={20} color={accent} />
                  <Text style={{ color: colors.foreground, flex: 1 }}>エフェクト付きのみ</Text>
                </Pressable>
              </View>
            }
            ListEmptyComponent={
              <Text style={{ color: colors.muted, paddingVertical: 28, lineHeight: 22, textAlign: "center" }}>
                {entries.length ? "一致する項目がありません。検索語や絞り込み条件を変えてください。" : "クリップ、テキスト、マーカーを追加すると、ここに時刻順で表示されます。"}
              </Text>
            }
            renderItem={({ item }) => (
              <Pressable accessibilityRole="button" accessibilityHint="この位置に移動して索引を閉じます"
                accessibilityLabel={[timestamp(item.time), item.title, ...(item.kind === "clip" ? ["クリップ"] : []),
                  item.subtitle, ...(item.note ? [`メモ ${item.note}`] : []), ...item.badges].join("、")}
                onPress={() => { onSelectEntry(item); onClose(); }}
                style={({ pressed }) => [s.row, { borderTopColor: colors.border, backgroundColor: pressed ? colors.surface : colors.background }]}>
                <Text style={[s.time, { color: accent }]}>{timestamp(item.time)}</Text>
                <View style={{ flex: 1, gap: 4 }}>
                  <Text numberOfLines={2} style={{ color: item.disabled ? muted : colors.foreground, fontSize: 16, fontWeight: "500" }}>{item.title}</Text>
                  <View style={[s.line, { gap: 6 }]}>
                    {!!item.color && <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: item.color }} />}
                    <Text numberOfLines={1} style={{ color: colors.muted, flex: 1 }}>{item.subtitle}</Text>
                  </View>
                  {!!item.note && (
                    <View style={s.noteLine}>
                      <MaterialIcons aria-hidden name="sticky-note-2" size={16} color={muted} />
                      <Text numberOfLines={1} style={[s.note, { color: muted }]}>{item.note}</Text>
                    </View>
                  )}
                  {item.badges.length > 0 && (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                      {item.badges.map(b => <Text key={b} style={[s.badge, { color: colors.foreground, backgroundColor: colors.surface }]}>{b}</Text>)}
                    </View>
                  )}
                </View>
              </Pressable>
            )}
          />
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const button = ({ pressed }: { pressed: boolean }) => [s.button, { opacity: pressed ? 0.7 : 1 }];
const s = StyleSheet.create({
  body: { flex: 1, width: "100%", maxWidth: 680, alignSelf: "center", paddingHorizontal: 12 },
  line: { flexDirection: "row", alignItems: "center" },
  button: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  statsButton: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", minHeight: 48,
    gap: 8, paddingHorizontal: 12, marginBottom: 8, borderRadius: 8 },
  chip: { flexGrow: 1, borderRadius: 8, paddingHorizontal: 6 },
  filterLabel: { fontSize: 13, lineHeight: 19, fontWeight: "600", marginTop: 8 },
  colorFilters: { alignItems: "center", gap: 4, paddingVertical: 4 },
  colorChip: { flexDirection: "row", gap: 4, paddingHorizontal: 8, borderRadius: 8 },
  swatchButton: { width: 44, height: 44, borderRadius: 22, borderWidth: 2 },
  swatch: { width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row", gap: 12, paddingVertical: 12, minHeight: 44, borderTopWidth: StyleSheet.hairlineWidth },
  noteLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  note: { flex: 1, fontSize: 14, lineHeight: 20 },
  time: { fontVariant: ["tabular-nums"], fontSize: 15, maxWidth: "40%" },
  badge: { paddingHorizontal: 6, paddingVertical: 3, borderRadius: 4, fontSize: 12 },
});
