import { useState, type ComponentProps } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import { MAX_ADJUSTMENT_LAYERS, defaultAdjustmentRange, type AdjustmentLayer, type AdjustmentLayerPatch } from "@/lib/adjustment-layers";
import type { ThemeColorPalette } from "@/constants/theme";
import { FILTERS } from "./editor-options";
import { ColorAdjustmentRows } from "./look-panels";

type AdjustmentLayersPanelProps = {
  colors: ThemeColorPalette;
  styles: ComponentProps<typeof ColorAdjustmentRows>["styles"];
  layers: readonly AdjustmentLayer[];
  currentPlaybackTime: number;
  totalDuration: number;
  onAdd: (range: { startTime: number; endTime: number }) => void;
  onToggle: (id: string) => void;
  onRemove: (id: string) => void;
  onUpdate: (id: string, patch: AdjustmentLayerPatch) => void;
};

export function AdjustmentLayersPanel({
  colors, styles, layers, currentPlaybackTime, totalDuration, onAdd, onToggle, onRemove, onUpdate,
}: AdjustmentLayersPanelProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const range = defaultAdjustmentRange(currentPlaybackTime, totalDuration);
  const atCapacity = layers.length >= MAX_ADJUSTMENT_LAYERS;
  const addDisabled = !range || atCapacity;
  const foreground = { color: colors.foreground };
  const border = { borderColor: colors.border };

  return (
    <View style={[styles.panelInner, st.root]}>
      <ScrollView
        style={st.list}
        contentContainerStyle={st.listContent}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled
      >
        <View style={st.row}>
          <Text accessibilityRole="header" style={[styles.panelTitle, st.heading, foreground]}>調整レイヤー</Text>
          <Pressable
            testID="adjustment-add"
            accessibilityRole="button"
            accessibilityLabel="調整レイヤーを追加"
            accessibilityState={{ disabled: addDisabled }}
            disabled={addDisabled}
            onPress={() => { if (range) onAdd(range); }}
            style={({ pressed }) => [st.button, { borderColor: addDisabled ? colors.border : colors.primary }, pressed && st.pressed]}
          >
            <Text style={{ color: addDisabled ? colors.muted : colors.foreground, fontWeight: "600" }}>追加</Text>
          </Pressable>
        </View>
        <Text testID="adjustment-export-notice" style={[st.notice, foreground]}>
          フィルターと色調整は書き出しに反映されます。色調整はプレビューに表示されません
        </Text>
        {addDisabled && (
          <Text style={[st.notice, foreground]}>{!range ? "タイムラインが短すぎます" : `最大${MAX_ADJUSTMENT_LAYERS}件まで追加できます`}</Text>
        )}
        {layers.length === 0 && (
          <Text style={[st.notice, foreground]}>調整レイヤーはありません。『追加』で再生位置から作成します</Text>
        )}
        {[...layers].reverse().map((layer) => {
          const { id, label, startTime, endTime, isVisible } = layer;
          const selected = selectedId === id;
          const timeRange = `${startTime.toFixed(2)} – ${endTime.toFixed(2)} 秒`;
          return (
            <View key={id} style={[st.item, border]}>
              <View style={st.row}>
                <Pressable
                  testID={`adjustment-visibility-${id}`}
                  accessibilityRole="switch"
                  accessibilityLabel={`${label}の表示`}
                  accessibilityState={{ checked: isVisible }}
                  onPress={() => onToggle(id)}
                  style={({ pressed }) => [st.iconButton, pressed && st.pressed]}
                >
                  <IconSymbol name={isVisible ? "eye" : "eye.slash"} color={colors.foreground} size={18} />
                </Pressable>
                <Pressable
                  testID={`adjustment-edit-${id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${label}を編集、${timeRange}`}
                  accessibilityState={{ expanded: selected }}
                  onPress={() => setSelectedId(selected ? null : id)}
                  style={({ pressed }) => [st.layer, pressed && st.pressed]}
                >
                  <View style={st.layerLabel}>
                    <Text numberOfLines={1} style={[st.label, foreground]}>{label}</Text>
                    <Text style={[st.time, foreground]}>{timeRange}</Text>
                  </View>
                  <IconSymbol name={selected ? "chevron.up" : "chevron.down"} color={colors.foreground} size={14} />
                </Pressable>
                <Pressable
                  testID={`adjustment-delete-${id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${label}を削除`}
                  onPress={() => onRemove(id)}
                  style={({ pressed }) => [st.iconButton, pressed && st.pressed]}
                >
                  <IconSymbol name="trash" color={colors.foreground} size={18} />
                </Pressable>
              </View>

              {selected && (
                <View style={[st.inspector, { backgroundColor: colors.surface }]}>
                  {(["startTime", "endTime"] as const).map((edge) => {
                    const title = edge === "startTime" ? "開始" : "終了";
                    return (
                      <View key={edge} style={st.row}>
                        <Text style={[st.label, st.heading, foreground]}>{title}</Text>
                        {([-0.1, 0.1] as const).map((delta) => {
                          const next = Math.max(0, Math.round((layer[edge] + delta) * 1e8) / 1e8);
                          const disabled = next === layer[edge] || (edge === "startTime"
                            ? next >= endTime : next <= startTime || next > Math.max(totalDuration, endTime));
                          const direction = delta < 0 ? "minus" : "plus";
                          return (
                            <Pressable
                              key={delta}
                              testID={`adjustment-${edge}-${direction}-${id}`}
                              accessibilityRole="button"
                              accessibilityLabel={`${title}を0.1秒${delta < 0 ? "戻す" : "進める"}`}
                              accessibilityState={{ disabled }}
                              disabled={disabled}
                              onPress={() => onUpdate(id, { [edge]: next })}
                              style={({ pressed }) => [st.button, border, pressed && st.pressed]}
                            >
                              <Text style={{ color: disabled ? colors.muted : colors.foreground }}>{delta < 0 ? "−" : "+"}</Text>
                            </Pressable>
                          );
                        })}
                        <Text style={[st.time, st.stepValue, foreground]}>{layer[edge].toFixed(2)} 秒</Text>
                      </View>
                    );
                  })}

                  <Text accessibilityRole="header" style={[st.label, foreground]}>フィルター</Text>
                  <View style={st.filters}>
                    {FILTERS.map((filter) => {
                      const name = filter.id === "original" ? "なし" : filter.name;
                      const active = (layer.filter?.id ?? "original") === filter.id;
                      return (
                        <Pressable
                          key={filter.id}
                          testID={`adjustment-filter-${filter.id}-${id}`}
                          accessibilityRole="button"
                          accessibilityLabel={name}
                          accessibilityState={{ selected: active }}
                          onPress={() => onUpdate(id, { filter: filter.id === "original" ? null : { id: filter.id, name, intensity: 100 } })}
                          style={({ pressed }) => [st.button, { borderColor: active ? colors.primary : colors.border }, pressed && st.pressed]}
                        >
                          {active && <IconSymbol name="checkmark" color={colors.foreground} size={14} />}
                          <Text style={foreground}>{name}</Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  <Text accessibilityRole="header" style={[st.label, foreground]}>カラー調整</Text>
                  <ColorAdjustmentRows
                    colors={colors}
                    styles={styles}
                    colorAdj={layer.colorAdjustments}
                    updateColorAdj={(key, value) => onUpdate(id, { colorAdjustments: { [key]: value } })}
                    testPrefix={`adjustment-color-${id}`}
                  />
                </View>
              )}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const st = StyleSheet.create({
  root: { flex: 1, paddingVertical: 0 },
  row: { flexDirection: "row", alignItems: "center", gap: 4 },
  heading: { flex: 1, marginBottom: 0 },
  notice: { fontSize: 12, lineHeight: 17, marginVertical: 4, flexShrink: 1, alignSelf: "stretch" },
  list: { flex: 1 },
  listContent: { paddingVertical: 12 },
  item: { borderTopWidth: StyleSheet.hairlineWidth },
  button: {
    minWidth: 44, minHeight: 44, borderWidth: 1, borderRadius: 6, paddingHorizontal: 8,
    justifyContent: "center", alignItems: "center", flexDirection: "row", gap: 4,
  },
  iconButton: { width: 44, minHeight: 44, justifyContent: "center", alignItems: "center" },
  layer: { flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 4 },
  layerLabel: { flex: 1 },
  label: { fontSize: 14, fontWeight: "600" },
  time: { fontSize: 12, fontVariant: ["tabular-nums"] },
  stepValue: { minWidth: 62, textAlign: "right" },
  inspector: { padding: 8, gap: 8, borderRadius: 6 },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  pressed: { opacity: 0.7 },
});
