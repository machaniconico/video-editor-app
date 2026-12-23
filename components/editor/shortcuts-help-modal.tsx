import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useColors } from "@/hooks/use-colors";
import { readableAccentOn } from "@/lib/editor-layout";
import { EDITOR_SHORTCUT_GROUPS, filterShortcutGroups, isApplePlatform, suppressComposingEscapeKeyup } from "@/lib/editor-shortcuts";

type Props = { visible: boolean; onClose: () => void };

const totalCount = EDITOR_SHORTCUT_GROUPS.reduce((count, group) => count + group.items.length, 0);

export function ShortcutsHelpModal({ visible, onClose }: Props) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const searchInput = useRef<TextInput>(null);
  const results = useRef<ScrollView>(null);

  useEffect(() => {
    setQuery("");
    setSearchFocused(false);
  }, [visible]);

  useEffect(() => {
    if (!visible || Platform.OS !== "web" || typeof window === "undefined") return;
    return suppressComposingEscapeKeyup(window);
  }, [visible]);

  if (!visible) return null;
  const apple = Platform.OS === "ios" ||
    (Platform.OS === "web" && typeof navigator !== "undefined" && isApplePlatform(navigator.platform));
  const filteredGroups = filterShortcutGroups(EDITOR_SHORTCUT_GROUPS, query, apple);
  const matchedCount = filteredGroups.reduce((count, group) => count + group.items.length, 0);
  const countLabel = filteredGroups === EDITOR_SHORTCUT_GROUPS ? `${totalCount}件` : `${matchedCount} / ${totalCount}件`;
  const accent = readableAccentOn(colors.background, colors.primary);
  const searchAccent = readableAccentOn(colors.surface, colors.primary);
  const searchMuted = readableAccentOn(colors.surface, colors.muted);

  const updateQuery = (value: string) => {
    setQuery(value);
    results.current?.scrollTo({ y: 0, animated: false });
  };
  const clearSearch = () => {
    updateQuery("");
    searchInput.current?.focus();
  };

  return (
    <Modal visible={visible} accessibilityLabel="キーボードショートカット一覧" transparent onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={s.keyboardArea}>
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
            <View style={[s.searchToolbar, { borderBottomColor: colors.border }]}>
              <View style={[s.searchField, { backgroundColor: colors.surface, borderColor: searchFocused ? searchAccent : colors.border }]}>
                <MaterialIcons aria-hidden name="search" size={20} color={searchMuted} />
                <TextInput
                  ref={searchInput}
                  value={query}
                  onChangeText={updateQuery}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                  placeholder="ショートカットを検索（例: 分割, ズーム, ⌘, Alt）"
                  placeholderTextColor={searchMuted}
                  accessibilityLabel="ショートカットを検索"
                  testID="editor-shortcuts-search-input"
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="search"
                  style={[s.searchInput, { color: colors.foreground }]}
                />
                {query.length > 0 && (
                  <Pressable accessibilityRole="button" accessibilityLabel="検索をクリア" testID="editor-shortcuts-search-clear"
                    hitSlop={2} onPress={clearSearch}
                    style={({ pressed }) => [s.clear, pressed && { backgroundColor: colors.background }]}>
                    <MaterialIcons aria-hidden name="close" size={20} color={searchAccent} />
                  </Pressable>
                )}
              </View>
              <Text accessibilityLiveRegion="polite" style={[s.count, { color: searchAccent, backgroundColor: colors.surface }]}>
                {countLabel}
              </Text>
            </View>
            <ScrollView ref={results} contentContainerStyle={s.content} keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled">
              {filteredGroups.length === 0 && (
                <View style={s.empty}>
                  <Text style={[s.emptyTitle, { color: colors.foreground }]}>該当するショートカットが見つかりません</Text>
                  <Pressable accessibilityRole="button" onPress={clearSearch}
                    style={({ pressed }) => [s.close, s.emptyClear, pressed && { backgroundColor: colors.surface }]}>
                    <Text style={{ color: accent, fontWeight: "600" }}>すべてのショートカットを表示</Text>
                  </Pressable>
                </View>
              )}
              {filteredGroups.map(group => (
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
      </KeyboardAvoidingView>
    </Modal>
  );
}

const s = StyleSheet.create({
  keyboardArea: { flex: 1 },
  container: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.55)", paddingHorizontal: 12 },
  sheet: { width: "100%", maxWidth: 540, height: "94%", borderRadius: 16, borderWidth: 1, overflow: "hidden" },
  header: { flexDirection: "row", alignItems: "center", paddingLeft: 16, paddingRight: 8, paddingVertical: 4, borderBottomWidth: 1 },
  title: { flex: 1, fontSize: 17, fontWeight: "600" },
  close: { minHeight: 48, minWidth: 60, alignItems: "center", justifyContent: "center", borderRadius: 8 },
  searchToolbar: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1 },
  searchField: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 10, borderWidth: 1, borderRadius: 8 },
  searchInput: { flex: 1, minWidth: 0, minHeight: 44, fontSize: 16, lineHeight: 22, paddingVertical: 8, paddingRight: 8 },
  clear: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: 7 },
  count: { paddingHorizontal: 8, paddingVertical: 5, borderRadius: 12, fontSize: 12, lineHeight: 18,
    fontWeight: "600", fontVariant: ["tabular-nums"], overflow: "hidden" },
  content: { padding: 16, gap: 18 },
  empty: { alignItems: "center", gap: 8, paddingVertical: 24 },
  emptyTitle: { fontSize: 16, lineHeight: 24, fontWeight: "600", textAlign: "center" },
  emptyClear: { paddingHorizontal: 12 },
  section: { fontWeight: "700", fontSize: 14, marginBottom: 4 },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingVertical: 6 },
  label: { flexGrow: 1, flexShrink: 1, flexBasis: 130, fontSize: 14, lineHeight: 21 },
  keys: { marginLeft: "auto", flexDirection: "row", flexWrap: "wrap", gap: 6, justifyContent: "flex-end", flexShrink: 0 },
  cap: { minWidth: 30, paddingHorizontal: 8, paddingVertical: 4, alignItems: "center", justifyContent: "center",
    borderRadius: 6, borderWidth: 1, borderBottomWidth: 2, flexShrink: 0 },
  capText: { fontSize: 13, lineHeight: 18, textAlign: "center", fontVariant: ["tabular-nums"],
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
});
