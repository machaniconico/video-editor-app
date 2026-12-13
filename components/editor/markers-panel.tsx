import type { Dispatch, SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, TextInput, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { TimelineMarker } from "@/lib/editor-context";
import { MARKER_COLORS } from "@/lib/editor-context";
import { appendMarker, projectMarkers, removeMarker } from "@/lib/timeline-markers";
import { readableTextOn } from "@/lib/editor-layout";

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
  /** Timeline markers as stored (may be unsorted or malformed in old projects). */
  markers: TimelineMarker[];
  setMarkers: Dispatch<SetStateAction<TimelineMarker[]>>;
  markerColor: string;
  setMarkerColor: Dispatch<SetStateAction<string>>;
  markerLabel: string;
  setMarkerLabel: Dispatch<SetStateAction<string>>;
  currentPlaybackTime: number;
};

export function MarkersPanel({
  colors,
  styles,
  onApply,
  markers,
  setMarkers,
  markerColor,
  setMarkerColor,
  markerLabel,
  setMarkerLabel,
  currentPlaybackTime,
}: MarkersPanelProps) {
  const rows = projectMarkers(markers);

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>マーカー＋メモ</Text>

        <TextInput
          value={markerLabel}
          onChangeText={setMarkerLabel}
          placeholder="メモを入力..."
          placeholderTextColor={colors.muted}
          style={[styles.textInputField, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background, marginBottom: 8 }]}
        />

        <Text style={[styles.subLabel, { color: colors.muted }]}>マーカーカラー</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
          <View style={styles.colorRow}>
            {MARKER_COLORS.map((c) => (
              <Pressable key={c} onPress={() => setMarkerColor(c)} style={[styles.colorDotSmall, { backgroundColor: c }, markerColor === c && { borderColor: colors.primary, borderWidth: 2 }]} />
            ))}
          </View>
        </ScrollView>

        <Pressable
          onPress={() => {
            const newMarker: TimelineMarker = {
              id: `mk_${Date.now()}`,
              time: currentPlaybackTime,
              color: markerColor,
              label: markerLabel || `マーカー ${rows.length + 1}`,
            };
            setMarkers((prev) => appendMarker(prev, newMarker));
            setMarkerLabel("");
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          }}
          style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary }, pressed && { opacity: 0.8 }]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>現在位置にマーカー追加</Text>
        </Pressable>

        {rows.length > 0 && (
          <View style={{ marginTop: 12 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 6 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>マーカー一覧 ({rows.length})</Text>
              <Pressable onPress={() => setMarkers([])}><Text style={{ color: colors.error, fontSize: 12 }}>全削除</Text></Pressable>
            </View>
            {rows.map((mk) => (
              // Keyed by stored position: old projects can contain duplicate ids.
              <View key={mk.index} style={[styles.effectRow, { borderColor: mk.color, marginBottom: 6 }]}>
                <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: mk.color, marginRight: 8 }} />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>{mk.label}</Text>
                  <Text style={{ color: colors.muted, fontSize: 11 }}>{mk.time.toFixed(1)}s</Text>
                </View>
                <Pressable
                  onPress={() => setMarkers((prev) => removeMarker(prev, mk.source, mk.index))}
                  accessibilityRole="button"
                  accessibilityLabel={`マーカー「${mk.label}」を削除（${mk.time.toFixed(1)}秒）`}
                >
                  <IconSymbol name="trash" size={14} color={colors.error} />
                </Pressable>
              </View>
            ))}
          </View>
        )}

        <Pressable onPress={onApply} style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary, marginTop: 8 }, pressed && { opacity: 0.9 }]}>
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
