import { useState } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import {
  ATTRIBUTE_CATEGORY_LABELS, availableAttributeCategories, supportsAttribute, type AttributeCategory, type CopiedClipAttributes,
} from "@/lib/clip-attributes";
import type { TimelineTrack } from "@/lib/editor-context";
import { readableAccentOn, readableTextOn } from "@/lib/editor-layout";

type Props = {
  colors: ThemeColorPalette;
  copied: CopiedClipAttributes;
  track: TimelineTrack;
  selectionCount?: number;
  onCancel: () => void;
  onApply: (categories: AttributeCategory[], others: boolean) => void;
};

export function PasteAttributesModal({ colors, copied, track, selectionCount, onCancel, onApply }: Props) {
  const available = availableAttributeCategories(copied).filter((key) => supportsAttribute(track.type, key));
  return <AttributeSelectionModal colors={colors} available={available} title="属性をペースト"
    subtitle={`コピー元　${copied.clipName}`} actionLabel="適用" actionColor={colors.primary}
    otherCount={track.clips.length - 1} selectionCount={selectionCount} onCancel={onCancel} onApply={onApply} />;
}

type SelectionProps = Pick<Props, "colors" | "onCancel" | "onApply" | "selectionCount"> & {
  available: AttributeCategory[];
  title: string;
  subtitle: string;
  actionLabel: string;
  actionColor: string;
  otherCount?: number;
};

export function AttributeSelectionModal({
  colors, available, title, subtitle, actionLabel, actionColor, otherCount, selectionCount, onCancel, onApply,
}: SelectionProps) {
  const [selected, setSelected] = useState(available);
  const [others, setOthers] = useState(false);
  const count = otherCount ?? 0;
  const disabled = !selected.length || (others && !count);
  const accent = readableAccentOn(colors.surface, colors.primary);
  const ink = { color: colors.foreground };

  function option(label: string, checked: boolean, onPress: () => void, radio = false, unavailable = false) {
    return (
      <Pressable key={label} accessibilityRole={radio ? "radio" : "checkbox"} accessibilityLabel={label}
        aria-checked={checked}
        {...(Platform.OS === "web" ? {
          onKeyDown: (event: { key: string; repeat: boolean; preventDefault: () => void }) => {
            if (event.key !== " " || unavailable) return;
            event.preventDefault();
            if (!event.repeat) onPress();
          },
        } : {})}
        accessibilityState={{ checked, disabled: unavailable }} disabled={unavailable} onPress={onPress}
        style={({ pressed }) => [s.row, (pressed || unavailable) && s.dim]}>
        <View style={[s.mark, { borderRadius: radio ? 10 : 4, borderColor: checked ? accent : colors.foreground,
          backgroundColor: checked ? accent : "transparent" }]}>
          {checked && (radio ? <View style={[s.dot, { backgroundColor: readableTextOn(accent) }]} />
            : <IconSymbol name="checkmark" size={16} color={readableTextOn(accent)} />)}
        </View>
        <Text style={[ink, s.label]}>{label}</Text>
      </Pressable>
    );
  }

  return (
    <Modal transparent visible onRequestClose={onCancel}>
      <View style={s.backdrop}>
        <View style={[s.dialog, { backgroundColor: colors.surface }]} accessibilityViewIsModal onAccessibilityEscape={onCancel}>
          <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ padding: 16 }}>
            <Text accessibilityRole="header" style={[ink, s.title]}>{title}</Text>
            <Text style={[ink, { marginTop: 8 }]} numberOfLines={2}>{subtitle}</Text>
            <View style={[s.bar, { marginTop: 12 }]}>
              <Text accessibilityRole="header" style={[ink, s.heading]}>属性</Text>
              <Pressable accessibilityRole="button" style={s.button} onPress={() => setSelected(available)}>
                <Text style={{ color: accent }}>全選択</Text>
              </Pressable>
              <Pressable accessibilityRole="button" style={s.button} onPress={() => setSelected([])}>
                <Text style={{ color: accent }}>全解除</Text>
              </Pressable>
            </View>
            {available.map((key) => option(ATTRIBUTE_CATEGORY_LABELS[key], selected.includes(key), () =>
              setSelected((prev) => prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key])
            ))}
            {otherCount !== undefined && <>
              <Text accessibilityRole="header" style={[ink, s.heading, { marginTop: 16, marginBottom: 4 }]}>適用対象</Text>
              {selectionCount !== undefined ? (
                <Text style={ink}>選択中の{selectionCount}件（対応する属性のみ）</Text>
              ) : <View accessibilityRole="radiogroup" accessibilityLabel="適用対象">
                {option("選択中のクリップ", !others, () => setOthers(false), true)}
                {option(`同トラックの他クリップすべて（${count}件）`, others, () => setOthers(true), true, !count)}
              </View>}
            </>}
          </ScrollView>
          <View style={[s.bar, { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border, padding: 12 }]}>
            <Pressable accessibilityRole="button" onPress={onCancel} style={[s.button, s.action]}>
              <Text style={ink}>キャンセル</Text>
            </Pressable>
            <Pressable accessibilityRole="button" disabled={disabled} accessibilityState={{ disabled }}
              onPress={() => onApply(selected, others)}
              style={({ pressed }) => [s.button, s.action, { backgroundColor: actionColor }, (pressed || disabled) && s.dim]}>
              <Text style={{ color: readableTextOn(actionColor), fontWeight: "600" }}>{actionLabel}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", alignItems: "center", justifyContent: "center", padding: 12 },
  dialog: { width: "100%", maxWidth: 420, maxHeight: "92%", borderRadius: 14, overflow: "hidden" },
  title: { fontSize: 19, fontWeight: "700" },
  heading: { flexGrow: 1, fontSize: 15, fontWeight: "600" },
  bar: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  row: { flexDirection: "row", alignItems: "center", minHeight: 46, minWidth: 44, gap: 12, paddingVertical: 6 },
  label: { flex: 1, fontSize: 14 },
  mark: { width: 20, height: 20, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  dot: { width: 8, height: 8, borderRadius: 4 },
  button: { minHeight: 44, minWidth: 44, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  action: { flex: 1, borderRadius: 8 },
  dim: { opacity: 0.45 },
});
