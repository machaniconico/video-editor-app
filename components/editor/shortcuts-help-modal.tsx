import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useColors } from "@/hooks/use-colors";
import { readableAccentOn } from "@/lib/editor-layout";
import { EDITOR_SHORTCUT_GROUPS, isApplePlatform } from "@/lib/editor-shortcuts";

type Props = { visible: boolean; onClose: () => void };

export function ShortcutsHelpModal({ visible, onClose }: Props) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  if (!visible) return null;
  const apple = Platform.OS === "ios" ||
    (Platform.OS === "web" && typeof navigator !== "undefined" && isApplePlatform(navigator.platform));
  const accent = readableAccentOn(colors.background, colors.primary);
  return (
    <Modal visible={visible} accessibilityLabel="キーボードショートカット一覧" transparent onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <View style={[s.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
        accessibilityViewIsModal onAccessibilityEscape={onClose}>
        <Pressable accessible={false} testID="editor-shortcuts-backdrop" style={StyleSheet.absoluteFill} onPress={onClose} />
        <View testID="editor-shortcuts-help-modal" style={[s.sheet, { backgroundColor: colors.background, borderColor: colors.border }]}>
          <View style={[s.header, { borderBottomColor: colors.border }]}>
            <Text accessibilityRole="header" style={[s.title, { color: colors.foreground }]}>キーボードショートカット</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="閉じる" testID="editor-shortcuts-close"
              onPress={onClose} style={({ pressed }) => [s.close, pressed && { backgroundColor: colors.surface }]}>
              <Text style={{ color: accent, fontWeight: "600" }}>閉じる</Text>
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={s.content}>
            {EDITOR_SHORTCUT_GROUPS.map(group => (
              <View key={group.id}>
                <Text accessibilityRole="header" style={[s.section, { color: accent }]}>{group.title}</Text>
                {group.items.map(item => {
                  const keys = apple ? item.keysApple : item.keysOther;
                  return (
                    <View key={item.id} accessible accessibilityLabel={item.label + "、" + keys.join(" または ")} style={s.row}>
                      <Text style={[s.label, { color: colors.foreground }]}>{item.label}</Text>
                      <View style={s.keys}>
                        {keys.map(key => (
                          <View key={key} style={[s.cap, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                            <Text numberOfLines={1} style={[s.capText, { color: colors.foreground }]}>{key}</Text>
                          </View>
                        ))}
                      </View>
                    </View>
                  );
                })}
              </View>
            ))}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.55)", paddingHorizontal: 12 },
  sheet: { width: "100%", maxWidth: 540, maxHeight: "94%", borderRadius: 16, borderWidth: 1, overflow: "hidden" },
  header: { flexDirection: "row", alignItems: "center", paddingLeft: 16, paddingRight: 8, paddingVertical: 4, borderBottomWidth: 1 },
  title: { flex: 1, fontSize: 17, fontWeight: "600" },
  close: { minHeight: 48, minWidth: 60, alignItems: "center", justifyContent: "center", borderRadius: 8 },
  content: { padding: 16, gap: 18 },
  section: { fontWeight: "700", fontSize: 14, marginBottom: 4 },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingVertical: 6 },
  label: { flexGrow: 1, flexShrink: 1, flexBasis: 130, fontSize: 14, lineHeight: 21 },
  keys: { marginLeft: "auto", flexDirection: "row", flexWrap: "wrap", gap: 6, justifyContent: "flex-end", flexShrink: 0 },
  cap: { minWidth: 30, paddingHorizontal: 8, paddingVertical: 4, alignItems: "center", justifyContent: "center",
    borderRadius: 6, borderWidth: 1, borderBottomWidth: 2, flexShrink: 0 },
  capText: { fontSize: 13, lineHeight: 18, textAlign: "center", fontVariant: ["tabular-nums"],
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
});
