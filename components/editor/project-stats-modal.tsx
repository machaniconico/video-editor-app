import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { ThemeColorPalette } from "@/constants/theme";
import { blendOver, readableAccentOn } from "@/lib/editor-layout";
import type { ProjectStats } from "@/lib/project-stats";
import { formatTimelineTime } from "@/lib/work-area";

type Props = {
  visible: boolean;
  onClose: () => void;
  colors: ThemeColorPalette;
  stats: ProjectStats;
};

export function ProjectStatsModal({ visible, onClose, colors, stats }: Props) {
  const insets = useSafeAreaInsets();
  const { width, fontScale } = useWindowDimensions();
  const singleColumn = width - insets.left - insets.right < 340 || fontScale > 1.3;
  const accent = readableAccentOn(colors.surface, colors.primary);
  const muted = readableAccentOn(colors.surface, colors.muted);
  const { totalDurationSec, aspectRatio, trackCounts, clipCounts, overlayCounts, diagnostics } = stats;
  const elements = overlayCounts.text + overlayCounts.stickers + overlayCounts.markers + overlayCounts.adjustmentLayers;
  const cards = [
    { label: "総尺", value: formatTimelineTime(totalDurationSec), rows: [["アスペクト比", aspectRatio || "指定なし"]] },
    { label: "トラック数", value: trackCounts.total, rows: [
      ["映像", trackCounts.video], ["音声", trackCounts.audio], ["BGM", trackCounts.bgm],
    ] },
    { label: "クリップ数", value: clipCounts.total, rows: [
      ["有効", clipCounts.enabled], ["無効", clipCounts.disabled], ["複合", clipCounts.compound],
    ] },
    { label: "要素数", value: elements, rows: [
      ["テキスト", overlayCounts.text], ["ステッカー", overlayCounts.stickers],
      ["マーカー", overlayCounts.markers], ["調整レイヤー", overlayCounts.adjustmentLayers],
    ] },
  ];
  const severity = {
    error: { label: "エラー", color: colors.error },
    warning: { label: "警告", color: colors.warning },
    info: { label: "情報", color: colors.primary },
  };
  const paneColor = { backgroundColor: colors.surface, borderColor: colors.border };
  const foreground = { color: colors.foreground };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}
      accessibilityLabel="プロジェクト情報・診断"
      supportedOrientations={["portrait", "landscape"]}>
      <View style={[s.backdrop, {
        paddingTop: insets.top + 8, paddingBottom: insets.bottom + 8,
        paddingLeft: insets.left + 12, paddingRight: insets.right + 12,
      }]}>
        <Pressable accessible={false} focusable={false} aria-hidden style={StyleSheet.absoluteFill} onPress={onClose} />
        <View accessibilityViewIsModal onAccessibilityEscape={onClose}
          style={[s.dialog, { backgroundColor: colors.background, borderColor: colors.border }]}>
          <View style={[s.header, { borderBottomColor: colors.border }]}>
            <Text accessibilityRole="header" style={[s.title, foreground]}>プロジェクト情報・診断</Text>
            <Pressable accessibilityRole="button" onPress={onClose}
              style={({ pressed }) => [s.close, pressed && { backgroundColor: colors.surface }]}>
              <Text style={[s.label, { color: accent }]}>閉じる</Text>
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={s.content}>
            <View style={s.grid}>
              {cards.map(card => (
                <View key={card.label} style={[s.card, paneColor, singleColumn && s.fullWidth]}>
                  <Text accessibilityRole="header" style={[s.label, foreground]}>{card.label}</Text>
                  <Text style={[s.value, s.numbers, foreground]}>{card.value}</Text>
                  {card.rows.map(([label, value]) => (
                    <View key={label} style={s.statRow}>
                      <Text style={[s.detail, s.statLabel, { color: muted }]}>{label}</Text>
                      <Text style={[s.detail, s.numbers, foreground]}>{value}</Text>
                    </View>
                  ))}
                </View>
              ))}
            </View>
            <View style={s.diagnostics}>
              <Text accessibilityRole="header" style={[s.sectionTitle, foreground]}>書き出し前診断</Text>
              {diagnostics.length === 0 ? (
                <View style={[s.notice, s.success, paneColor]}>
                  <MaterialIcons aria-hidden name="check-circle" size={22} color={readableAccentOn(colors.surface, colors.success)} />
                  <Text style={[s.detail, s.statLabel, foreground]}>問題は検出されませんでした（書き出し準備OK）</Text>
                </View>
              ) : diagnostics.map(item => {
                const { label, color } = severity[item.severity];
                const badgeBackground = blendOver(colors.surface, color, 0.12);
                return (
                  <View key={item.id} style={[s.notice, paneColor]}>
                    <View style={s.noticeHeader}>
                      <Text style={[s.badge, {
                        backgroundColor: badgeBackground, color: readableAccentOn(badgeBackground, color),
                      }]}>{label}</Text>
                      <Text style={[s.label, s.statLabel, foreground]}>{item.title}</Text>
                    </View>
                    <Text style={[s.detail, s.numbers, { color: muted }]}>{item.detail}</Text>
                  </View>
                );
              })}
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.55)" },
  dialog: { width: "100%", maxWidth: 540, maxHeight: "94%", borderRadius: 16, borderWidth: 1, overflow: "hidden" },
  header: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 16, paddingRight: 8,
    paddingVertical: 4, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { flex: 1, fontSize: 17, fontWeight: "700" },
  close: { minWidth: 60, minHeight: 48, paddingHorizontal: 8, alignItems: "center", justifyContent: "center", borderRadius: 8 },
  content: { padding: 16, gap: 20 },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  card: { flexBasis: "46%", flexGrow: 1, padding: 12, gap: 4, borderRadius: 12, borderWidth: 1 },
  fullWidth: { flexBasis: "100%" },
  label: { fontSize: 14, fontWeight: "700" },
  value: { fontSize: 23, fontWeight: "700", marginBottom: 4 },
  numbers: { fontVariant: ["tabular-nums"] },
  statRow: { flexDirection: "row", alignItems: "baseline", gap: 6 },
  statLabel: { flex: 1 },
  detail: { fontSize: 13, lineHeight: 20 },
  diagnostics: { gap: 8 },
  sectionTitle: { fontSize: 16, fontWeight: "700" },
  notice: { padding: 12, gap: 8, borderRadius: 10, borderWidth: 1 },
  noticeHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  badge: { fontSize: 12, fontWeight: "700", paddingHorizontal: 7, paddingVertical: 3, borderRadius: 5 },
  success: { flexDirection: "row", alignItems: "center" },
});
