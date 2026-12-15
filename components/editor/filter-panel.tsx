import { useCallback, useEffect, useRef, useState, type ChangeEvent, type Dispatch, type SetStateAction } from "react";
import {
  ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
  type TextStyle, type ViewStyle,
} from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";

import type { ThemeColorPalette } from "@/constants/theme";
import { cubeLutErrorMessage, deleteCustomLut, importCustomCubeLut, loadCustomLuts, type CustomLutEntry } from "@/lib/custom-luts";
import { readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { CubeLutError } from "@/lib/engine/cube-lut";

/** Same ceiling as the parser, checked before a file is read into memory. */
const MAX_CUBE_BYTES = 16 * 1024 * 1024;

/** Subset of the editor screen's stylesheet used by the filter panel. */
type FilterPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  filterScroll: ViewStyle;
  filterItem: ViewStyle;
  filterPreview: ViewStyle;
  filterName: TextStyle;
  sliderRow: ViewStyle;
  sliderLabel: TextStyle;
  sliderTrack: ViewStyle;
  sliderFill: ViewStyle;
  fineBtn: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type FilterPanelProps = {
  colors: ThemeColorPalette;
  styles: FilterPanelStyles;
  onApply: () => void;
  /** Owned by the editor screen, which also uses it for the preview overlay. */
  filters: readonly { id: string; name: string; color: string }[];
  selectedFilter: string;
  setSelectedFilter: Dispatch<SetStateAction<string>>;
  filterIntensity: number;
  setFilterIntensity: Dispatch<SetStateAction<number>>;
  selectedCustomLutData: string | undefined;
  setSelectedCustomLutData: Dispatch<SetStateAction<string | undefined>>;
  customLutName: string | undefined;
  setCustomLutName: Dispatch<SetStateAction<string | undefined>>;
};

function tapFeedback() {
  if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

/** File name without directory or extension, used when the .cube has no TITLE. */
function baseName(path: string): string {
  const last = path.split("/").pop() ?? "";
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    // Keep the raw name when it is not valid percent-encoding.
  }
  return decoded.replace(/\.(cube|txt)$/i, "");
}

export function FilterPanel({
  colors, styles, onApply, filters, selectedFilter, setSelectedFilter, filterIntensity, setFilterIntensity,
  selectedCustomLutData, setSelectedCustomLutData, customLutName, setCustomLutName,
}: FilterPanelProps) {
  const accent = readableAccentOn(colors.surface, colors.primary);

  const selectionEpochRef = useRef(0);
  const lastProps = useRef({ selectedFilter, selectedCustomLutData });
  if (lastProps.current.selectedFilter !== selectedFilter || lastProps.current.selectedCustomLutData !== selectedCustomLutData) {
    lastProps.current = { selectedFilter, selectedCustomLutData };
    selectionEpochRef.current++;
  }

  const selectBuiltIn = (id: string) => {
    selectionEpochRef.current++;
    setSelectedFilter(id);
    setSelectedCustomLutData(undefined);
    setCustomLutName(undefined);
    tapFeedback();
  };

  const selectCustom = useCallback((entry: CustomLutEntry) => {
    selectionEpochRef.current++;
    setSelectedFilter(entry.id);
    setSelectedCustomLutData(entry.data);
    setCustomLutName(entry.name);
  }, [setSelectedFilter, setSelectedCustomLutData, setCustomLutName]);

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled keyboardShouldPersistTaps="handled">
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>フィルター</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
          {filters.map((f) => (
            <Pressable
              key={f.id}
              onPress={() => selectBuiltIn(f.id)}
              accessibilityRole="button"
              accessibilityLabel={`フィルター ${f.name}`}
              accessibilityState={{ selected: selectedFilter === f.id }}
              style={({ pressed }) => [
                styles.filterItem,
                selectedFilter === f.id && { borderColor: colors.primary, borderWidth: 2 },
                pressed && { opacity: 0.7 },
              ]}
            >
              <View
                style={[
                  styles.filterPreview,
                  { backgroundColor: f.color === "transparent" ? colors.border : f.color },
                ]}
              />
              <Text
                style={[
                  styles.filterName,
                  {
                    color: selectedFilter === f.id ? accent : colors.muted,
                    fontWeight: selectedFilter === f.id ? "700" : "600",
                  },
                ]}
              >
                {f.name}
              </Text>
            </Pressable>
          ))}
        </ScrollView>

        <CustomLutSection
          colors={colors}
          selectedFilter={selectedFilter}
          appliedName={selectedCustomLutData !== undefined ? customLutName : undefined}
          onSelect={selectCustom}
          selectionEpochRef={selectionEpochRef}
        />

        {selectedFilter !== "original" && (
          <View style={styles.sliderRow}>
            <Text style={[styles.sliderLabel, { color: colors.muted }]}>強度</Text>
            <Pressable
              onPress={() => setFilterIntensity((value) => Math.max(0, value - 5))}
              disabled={filterIntensity <= 0}
              accessibilityRole="button"
              accessibilityLabel="フィルターの強度を下げる"
              accessibilityState={{ disabled: filterIntensity <= 0 }}
              style={({ pressed }) => [
                styles.fineBtn,
                { backgroundColor: colors.border },
                filterIntensity <= 0 && local.disabled,
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "700" }}>−</Text>
            </Pressable>
            <View style={styles.sliderTrack}>
              <View style={[styles.sliderFill, { width: `${filterIntensity}%`, backgroundColor: colors.primary }]} />
            </View>
            <Pressable
              onPress={() => setFilterIntensity((value) => Math.min(100, value + 5))}
              disabled={filterIntensity >= 100}
              accessibilityRole="button"
              accessibilityLabel="フィルターの強度を上げる"
              accessibilityState={{ disabled: filterIntensity >= 100 }}
              style={({ pressed }) => [
                styles.fineBtn,
                { backgroundColor: colors.border },
                filterIntensity >= 100 && local.disabled,
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "700" }}>+</Text>
            </Pressable>
            <Text style={[local.percent, { color: colors.foreground }]}>{Math.round(filterIntensity)}%</Text>
          </View>
        )}

        <Pressable
          onPress={onApply}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.primary },
            pressed && { opacity: 0.9, transform: [{ scale: 0.97 }] },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

type FeedbackSlot = "file" | "source" | "list";

type CustomLutSectionProps = {
  colors: ThemeColorPalette;
  selectedFilter: string;
  /** Name of the LUT the editor currently holds, even if it is no longer in the saved list. */
  appliedName: string | undefined;
  onSelect: (entry: CustomLutEntry) => void;
  /** Bumped on every selection change, so a slow import cannot overwrite a newer choice. */
  selectionEpochRef: { current: number };
};

function CustomLutSection({ colors, selectedFilter, appliedName, onSelect, selectionEpochRef }: CustomLutSectionProps) {
  const accent = readableAccentOn(colors.surface, colors.primary);
  const danger = readableAccentOn(colors.surface, colors.error);
  const [luts, setLuts] = useState<CustomLutEntry[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  /** Which control the running import or the last error belongs to, so feedback shows next to it. */
  const [busy, setBusy] = useState<FeedbackSlot | null>(null);
  const [error, setError] = useState<{ at: FeedbackSlot; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const loadSequence = useRef(0);
  const importing = useRef(false);
  const draftEpochRef = useRef(0);

  const refresh = useCallback(async () => {
    const sequence = ++loadSequence.current;
    try {
      const list = await loadCustomLuts(AsyncStorage);
      if (!mounted.current || sequence !== loadSequence.current) return;
      setLuts(list);
      setLoadFailed(false);
    } catch {
      if (!mounted.current || sequence !== loadSequence.current) return;
      setLuts((current) => current ?? []);
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  const commitImport = async (text: string, fallbackName: string, startEpoch: number) => {
    const entry = await importCustomCubeLut(AsyncStorage, text, fallbackName);
    if (!mounted.current) return;
    const selected = selectionEpochRef.current === startEpoch;
    if (selected) onSelect(entry);
    setNotice(selected ? `「${entry.name}」を読み込んで選択しました。` : `「${entry.name}」を保存しました。`);
  };

  const runImport = async (at: FeedbackSlot, read: () => Promise<{ text: string; fallbackName: string }>) => {
    if (importing.current) return;
    const startEpoch = selectionEpochRef.current;
    const startDraftEpoch = draftEpochRef.current;
    importing.current = true;
    setBusy(at);
    setError(null);
    setNotice(null);
    setConfirmingId(null);
    try {
      let input: { text: string; fallbackName: string };
      try {
        // Let the busy state paint before the synchronous parse and bake.
        await new Promise((resolve) => setTimeout(resolve, 16));
        input = await read();
      } catch (failure) {
        if (mounted.current) {
          setError({
            at,
            message: failure instanceof CubeLutError
              ? cubeLutErrorMessage(failure)
              : "ファイルを読み込めませんでした。場所とアクセス権を確認してください。",
          });
        }
        return;
      }
      await commitImport(input.text, input.fallbackName, startEpoch);
      if (!mounted.current) return;
      if (draftEpochRef.current === startDraftEpoch) {
        setOpen(false);
        setName("");
        setSource("");
      }
      tapFeedback();
      await refresh();
    } catch (failure) {
      if (mounted.current) setError({ at, message: cubeLutErrorMessage(failure) });
    } finally {
      importing.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  const importSource = () => runImport("source", async () => {
    const trimmed = source.trim();
    // Native only: a single "file://" line is a location, anything else is .cube content.
    if (Platform.OS === "web" || !/^file:\/\/[^\r\n]+$/i.test(trimmed)) {
      return { text: source, fallbackName: name };
    }
    const file = new File(trimmed);
    if ((file.size ?? 0) > MAX_CUBE_BYTES) throw new CubeLutError("TOO_LARGE", "CUBE LUT file exceeds 16 MB.");
    return { text: await file.text(), fallbackName: name.trim() || baseName(trimmed) };
  });

  const importPickedFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // Allow picking the same file again after a fix.
    if (!file) return;
    void runImport("file", async () => {
      if (file.size > MAX_CUBE_BYTES) throw new CubeLutError("TOO_LARGE", "CUBE LUT file exceeds 16 MB.");
      return { text: await file.text(), fallbackName: name.trim() || baseName(file.name) };
    });
  };

  const remove = async (entry: CustomLutEntry) => {
    if (confirmingId !== entry.id) {
      setConfirmingId(entry.id);
      tapFeedback();
      return;
    }
    setConfirmingId(null);
    setError(null);
    setNotice(null);
    try {
      await deleteCustomLut(AsyncStorage, entry.id);
      if (mounted.current) setNotice(`「${entry.name}」を保存リストから削除しました。`);
      await refresh();
    } catch {
      if (mounted.current) setError({ at: "list", message: "削除できませんでした。もう一度お試しください。" });
    }
  };

  const appliedOutsideList = appliedName !== undefined && luts !== null && !luts.some((entry) => entry.id === selectedFilter);
  const canImport = busy === null && source.trim().length > 0;
  const inputColors = { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background };

  // Rendered above the control that was used: the panel is short, and anything below it is off screen.
  const feedback = (at: FeedbackSlot) => (
    <>
      {busy === at && (
        <View style={local.status} accessibilityLiveRegion="polite">
          <ActivityIndicator color={colors.primary} />
          <Text style={[local.helper, { color: colors.foreground }]}>LUT を読み込み中</Text>
        </View>
      )}
      {error?.at === at && (
        <Text accessibilityRole="alert" accessibilityLiveRegion="assertive" style={[local.helper, { color: danger }]}>
          {error.message}
        </Text>
      )}
    </>
  );

  return (
    <View style={[local.section, { borderTopColor: colors.border }]}>
      <View style={local.header}>
        <Text accessibilityRole="header" style={[local.heading, { color: colors.foreground }]}>
          カスタム LUT (.cube)
        </Text>
        <Pressable
          onPress={() => {
            setOpen((value) => !value);
            setError(null);
            setConfirmingId(null);
          }}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          aria-expanded={open}
          style={({ pressed }) => [local.button, { borderColor: colors.border }, pressed && { opacity: 0.7 }]}
        >
          <Text style={[local.buttonText, { color: accent }]}>{open ? "閉じる" : "+ .cube インポート"}</Text>
        </Pressable>
      </View>

      {luts === null ? (
        <ActivityIndicator accessibilityLabel="保存した LUT を読み込み中" color={colors.primary} style={local.loading} />
      ) : luts.length === 0 ? (
        <Text style={[local.helper, { color: colors.muted }]}>
          {loadFailed ? "保存した LUT を読み込めませんでした。" : "保存した LUT はまだありません。"}
        </Text>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          {luts.map((entry) => {
            const selected = entry.id === selectedFilter;
            const confirming = entry.id === confirmingId;
            return (
              <View
                key={entry.id}
                style={[local.chip, { borderColor: selected ? colors.primary : colors.border }]}
              >
                <Pressable
                  onPress={() => {
                    setConfirmingId(null);
                    onSelect(entry);
                    tapFeedback();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`カスタム LUT ${entry.name}`}
                  accessibilityState={{ selected }}
                  aria-selected={selected}
                  style={({ pressed }) => [local.chipBody, pressed && { opacity: 0.7 }]}
                >
                  {selected && <MaterialIcons name="check" size={16} color={accent} />}
                  <Text
                    numberOfLines={1}
                    style={[local.chipName, { color: selected ? accent : colors.foreground, fontWeight: selected ? "700" : "600" }]}
                  >
                    {entry.name}
                  </Text>
                  <Text style={[local.badge, { color: colors.foreground, backgroundColor: colors.border }]}>33³</Text>
                </Pressable>
                <Pressable
                  onPress={() => void remove(entry)}
                  accessibilityRole="button"
                  accessibilityLabel={confirming ? `${entry.name} の削除を確定` : `${entry.name} を削除`}
                  style={({ pressed }) => [local.chipDelete, { borderLeftColor: colors.border }, pressed && { opacity: 0.6 }]}
                >
                  {confirming
                    ? <Text style={[local.buttonText, { color: danger }]}>削除する</Text>
                    : <MaterialIcons name="delete-outline" size={20} color={colors.muted} />}
                </Pressable>
              </View>
            );
          })}
        </ScrollView>
      )}

      {feedback("list")}

      {appliedOutsideList && (
        <Text style={[local.helper, { color: colors.foreground }]}>
          使用中: {appliedName}（保存リストにはありません）
        </Text>
      )}

      {open && (
        <View style={local.drawer}>
          {Platform.OS === "web" && (
            <>
              {feedback("file")}
              <input
                ref={fileInput}
                type="file"
                accept=".cube,.txt"
                onChange={importPickedFile}
                style={{ display: "none" }}
              />
              <Pressable
                onPress={() => fileInput.current?.click()}
                disabled={busy !== null}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy !== null }}
                style={({ pressed }) => [local.button, { borderColor: colors.border }, busy !== null && local.disabled, pressed && { opacity: 0.7 }]}
              >
                <Text style={[local.buttonText, { color: accent }]}>.cube ファイルを選択</Text>
              </Pressable>
            </>
          )}
          <Text style={[local.label, { color: colors.foreground }]}>名前（任意。TITLE があればそちらを使います）</Text>
          <TextInput
            value={name}
            onChangeText={(value) => {
              draftEpochRef.current++;
              setName(value);
            }}
            accessibilityLabel="LUT の名前"
            autoCorrect={false}
            style={[local.input, inputColors]}
          />
          <Text style={[local.label, { color: colors.foreground }]}>
            {Platform.OS === "web" ? ".cube のテキストを貼り付け" : ".cube のテキスト、または file:// で始まるパス"}
          </Text>
          <TextInput
            value={source}
            onChangeText={(value) => {
              draftEpochRef.current++;
              setSource(value);
              setError(null);
            }}
            accessibilityLabel={Platform.OS === "web" ? ".cube のテキスト" : ".cube のテキストまたはファイルパス"}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            placeholder="LUT_3D_SIZE 33"
            placeholderTextColor={colors.muted}
            style={[local.input, local.sourceInput, inputColors]}
          />
          {feedback("source")}
          <Pressable
            onPress={() => void importSource()}
            disabled={!canImport}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canImport, busy: busy === "source" }}
            style={({ pressed }) => [
              local.button,
              { borderColor: colors.primary, backgroundColor: colors.primary },
              !canImport && local.disabled,
              pressed && { opacity: 0.9 },
            ]}
          >
            <Text style={[local.buttonText, { color: readableTextOn(colors.primary) }]}>インポート</Text>
          </Pressable>
        </View>
      )}

      {notice && (
        <Text accessibilityLiveRegion="polite" style={[local.helper, { color: colors.foreground }]}>
          {notice}
        </Text>
      )}
      {(appliedName !== undefined || notice !== null) && (
        <Text style={[local.helper, { color: colors.muted }]}>
          {Platform.OS === "web"
            ? "この画面のプレビューには LUT の色が表示されません。「適用」でプロジェクトに保存します。"
            : "「適用」を押すとプロジェクトに保存され、書き出しに反映されます。"}
        </Text>
      )}
    </View>
  );
}

const local = StyleSheet.create({
  section: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8, marginBottom: 12, gap: 8 },
  header: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 },
  heading: { fontSize: 14, fontWeight: "700" },
  button: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: { fontSize: 13, fontWeight: "700" },
  disabled: { opacity: 0.4 },
  loading: { minHeight: 44 },
  helper: { fontSize: 13, lineHeight: 19 },
  chip: { flexDirection: "row", alignItems: "stretch", borderWidth: 2, borderRadius: 12, marginRight: 8 },
  chipBody: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12 },
  chipName: { fontSize: 13, maxWidth: 160 },
  badge: { fontSize: 11, fontWeight: "700", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, overflow: "hidden" },
  chipDelete: { minWidth: 44, minHeight: 44, paddingHorizontal: 8, borderLeftWidth: 1, alignItems: "center", justifyContent: "center" },
  drawer: { gap: 8 },
  label: { fontSize: 12, fontWeight: "600" },
  input: { minHeight: 44, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, fontSize: 14 },
  sourceInput: { height: 96, textAlignVertical: "top" },
  status: { flexDirection: "row", alignItems: "center", gap: 8 },
  percent: { width: 40, textAlign: "center", fontSize: 12, fontWeight: "600" },
});
