import { useEffect, useState } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import type { MediaRef } from "@/lib/media-relink";

interface MissingMediaBannerProps {
  missing: MediaRef[];
  /** Picks a replacement for `ref` and relinks it. Rejections must be handled by the caller. */
  onRelink: (ref: MediaRef) => Promise<void> | void;
  /** Hides the banner while a bigger panel (e.g. fullscreen preview) owns the screen. */
  hidden?: boolean;
}

/** Last path segment of a media uri, decoded when possible; falls back to the uri itself. */
export function mediaDisplayName(uri: string): string {
  const clean = uri.split(/[?#]/)[0].replace(/\/+$/, "");
  const segment = clean.slice(clean.lastIndexOf("/") + 1) || uri;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function MissingMediaBanner({ missing, onRelink, hidden }: MissingMediaBannerProps) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const [busyUri, setBusyUri] = useState<string | null>(null);

  // Nothing left to relink: close the sheet so it never shows an empty list.
  useEffect(() => {
    if (missing.length === 0) setOpen(false);
  }, [missing.length]);

  if (hidden || missing.length === 0) return null;

  const relink = async (ref: MediaRef) => {
    if (busyUri) return;
    setBusyUri(ref.uri);
    try {
      await onRelink(ref);
    } finally {
      setBusyUri(null);
    }
  };

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={`欠損メディア ${missing.length} 件。タップして再リンク`}
        style={({ pressed }) => [
          st.bar,
          { backgroundColor: `${colors.warning}26`, borderBottomColor: colors.warning },
          pressed && { opacity: 0.7 },
        ]}
      >
        <IconSymbol name="exclamationmark.triangle.fill" size={20} color={colors.warning} />
        <Text style={[st.barText, { color: colors.foreground }]} numberOfLines={2}>
          欠損メディア {missing.length} 件 — タップして再リンク
        </Text>
        <IconSymbol name="chevron.right" size={18} color={colors.muted} />
      </Pressable>

      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)} supportedOrientations={["portrait", "landscape"]}>
        <View style={st.backdrop}>
          <Pressable style={st.backdropTap} onPress={() => setOpen(false)} accessibilityLabel="閉じる" accessibilityRole="button" />
          <View accessibilityViewIsModal style={[st.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <View style={st.sheetHeader}>
              <View style={st.sheetTitleWrap}>
                <Text accessibilityRole="header" style={[st.sheetTitle, { color: colors.foreground }]}>欠損メディア</Text>
                <Text style={[st.sheetSub, { color: colors.muted }]}>
                  元ファイルが見つかりません。新しいファイルを選ぶと、同じファイルを使う箇所がまとめて置き換わります。
                </Text>
              </View>
              <Pressable
                onPress={() => setOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="閉じる"
                style={({ pressed }) => [st.closeBtn, pressed && { opacity: 0.5 }]}
              >
                <IconSymbol name="xmark" size={20} color={colors.foreground} />
              </Pressable>
            </View>

            <ScrollView style={st.list} contentContainerStyle={st.listContent} showsVerticalScrollIndicator={false}>
              {missing.map((ref) => {
                const busy = busyUri === ref.uri;
                const kindLabel = ref.kind === "video" ? "動画" : "音声";
                return (
                  <View key={ref.uri} style={[st.item, { borderColor: colors.border }]}>
                    <View style={st.itemBody}>
                      <View style={st.itemTitleRow}>
                        <View style={[st.kindBadge, { backgroundColor: `${colors.primary}22` }]}>
                          <Text style={[st.kindText, { color: colors.primary }]}>{kindLabel}</Text>
                        </View>
                        <Text style={[st.itemName, { color: colors.foreground }]} numberOfLines={1}>
                          {mediaDisplayName(ref.uri)}
                        </Text>
                      </View>
                      <Text style={[st.itemUri, { color: colors.muted }]} numberOfLines={2} selectable>
                        {ref.uri}
                      </Text>
                      <Text style={[st.itemUsage, { color: colors.muted }]} numberOfLines={3}>
                        使用箇所: {ref.usages.join("、")}
                      </Text>
                    </View>
                    <Pressable
                      onPress={() => void relink(ref)}
                      disabled={busyUri !== null}
                      accessibilityRole="button"
                      accessibilityLabel={`${mediaDisplayName(ref.uri)} を再リンク`}
                      accessibilityState={{ disabled: busyUri !== null, busy }}
                      style={({ pressed }) => [
                        st.relinkBtn,
                        { backgroundColor: colors.primary },
                        pressed && { opacity: 0.7 },
                        busyUri !== null && !busy && { opacity: 0.4 },
                      ]}
                    >
                      {busy ? <ActivityIndicator size="small" color="#FFFFFF" /> : <IconSymbol name="link" size={16} color="#FFFFFF" />}
                      <Text style={st.relinkText}>再リンク</Text>
                    </Pressable>
                  </View>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const st = StyleSheet.create({
  bar: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  barText: { flex: 1, fontSize: 14, fontWeight: "600" },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.5)" },
  backdropTap: { flex: 1 },
  sheet: {
    maxHeight: "80%",
    width: "100%",
    maxWidth: 640,
    alignSelf: "center",
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    paddingTop: 16,
  },
  sheetHeader: { flexDirection: "row", alignItems: "flex-start", paddingHorizontal: 20, gap: 8 },
  sheetTitleWrap: { flex: 1, gap: 4 },
  sheetTitle: { fontSize: 20, fontWeight: "700" },
  sheetSub: { fontSize: 13, lineHeight: 19 },
  closeBtn: { width: 44, height: 44, alignItems: "center", justifyContent: "center", marginTop: -8, marginRight: -8 },
  list: { flexGrow: 0 },
  listContent: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 28, gap: 10 },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  itemBody: { flex: 1, gap: 4 },
  itemTitleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  kindBadge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6 },
  kindText: { fontSize: 11, fontWeight: "700" },
  itemName: { flex: 1, fontSize: 15, fontWeight: "600" },
  itemUri: { fontSize: 11 },
  itemUsage: { fontSize: 12, lineHeight: 17 },
  relinkBtn: {
    minWidth: 44,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 14,
    borderRadius: 22,
  },
  relinkText: { color: "#FFFFFF", fontSize: 14, fontWeight: "700" },
});
