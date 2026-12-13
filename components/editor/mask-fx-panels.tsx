import { Platform, Text, View, Pressable, ScrollView, StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { CHROMA_KEY_COLOR_PRESETS, DEFAULT_CHROMA_KEY, sanitizeChromaKey, type ChromaKeySettings } from "@/lib/chroma-key";
import type { TimelineClip, ClipMask } from "@/lib/editor-context";
import { TRANSITION_PRESETS, KEYFRAME_PROPERTY_LABELS, BLEND_MODE_LABELS } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

/** Subset of the editor screen's stylesheet used by the mask and FX control panels. */
type MaskFxPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  subLabel: TextStyle;
  sliderRow: ViewStyle;
  sliderLabel: TextStyle;
  sliderTrack: ViewStyle;
  sliderFill: ViewStyle;
  fineBtn: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type ClipPanelProps = {
  colors: ThemeColorPalette;
  styles: MaskFxPanelStyles;
  selectedClipId: string | null;
  clip: TimelineClip | undefined;
};

type MaskPanelProps = ClipPanelProps & {
  onApply: () => void;
  updateSelectedClip: (updates: Partial<TimelineClip>) => void;
};

const CHROMA_KEY_STEPPERS = [
  { field: "similarity", label: "類似度" },
  { field: "smoothness", label: "境界の滑らかさ" },
  { field: "spillSuppression", label: "スピル抑制" },
] as const;

const LEGACY_KEY_COLOR_PRESETS = [
  { label: "青（原色）", color: "#0000FF" },
  { label: "レッド", color: "#FF0000" },
  { label: "シアン", color: "#00FFFF" },
  { label: "ブラック", color: "#000000" },
] as const;

type ChromaKeyControlsProps = {
  colors: ThemeColorPalette;
  settings: ChromaKeySettings | undefined;
  onChange: (settings: ChromaKeySettings) => void;
  showAdditionalPresets?: boolean;
};

export function ChromaKeyControls({ colors, settings, onChange, showAdditionalPresets }: ChromaKeyControlsProps) {
  const enabled = settings?.enabled === true;
  const values = sanitizeChromaKey({ ...settings, enabled: true }) ?? DEFAULT_CHROMA_KEY;
  const hasStandardPreset = CHROMA_KEY_COLOR_PRESETS.some(({ color }) => color === values.keyColor);
  const extraPresets = showAdditionalPresets ? LEGACY_KEY_COLOR_PRESETS : hasStandardPreset ? [] : [
    LEGACY_KEY_COLOR_PRESETS.find(({ color }) => color === values.keyColor)
      ?? { label: values.keyColor, color: values.keyColor },
  ];
  const onPrimary = readableTextOn(colors.primary);
  const neutral = { backgroundColor: colors.surface, borderColor: colors.muted };
  const selected = { backgroundColor: colors.primary, borderColor: colors.primary };

  return (
    <View style={[chromaStyles.section, { borderTopColor: colors.border }]}>
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel="クロマキー（背景透過）"
        accessibilityState={{ checked: enabled }}
        onPress={() => onChange({ ...values, enabled: !enabled })}
        style={({ pressed }) => [chromaStyles.control, chromaStyles.switchRow, enabled ? selected : neutral,
          pressed && { borderColor: enabled ? onPrimary : colors.foreground }]}
      >
        <Text style={[chromaStyles.switchTitle, { color: enabled ? onPrimary : colors.foreground }]}>クロマキー（背景透過）</Text>
        <Text style={[chromaStyles.label, { color: enabled ? onPrimary : colors.foreground }]}>{enabled ? "ON" : "OFF"}</Text>
      </Pressable>

      {enabled && (
        <>
          <Text style={[chromaStyles.label, { color: colors.foreground }]}>キー色</Text>
          <View style={chromaStyles.presets}>
            {[...CHROMA_KEY_COLOR_PRESETS, ...extraPresets].map(({ color, label }) => {
              const active = values.keyColor === color;
              return (
                <Pressable
                  key={color}
                  accessibilityRole="button"
                  accessibilityLabel={`キー色 ${label}`}
                  accessibilityState={{ selected: active }}
                  onPress={() => onChange({ ...values, enabled, keyColor: color })}
                  style={({ pressed }) => [chromaStyles.control, chromaStyles.chip, active ? selected : neutral,
                    pressed && { borderColor: active ? onPrimary : colors.foreground }]}
                >
                  <View accessible={false} style={[chromaStyles.swatch, { backgroundColor: color, borderColor: active ? onPrimary : colors.muted }]} />
                  <Text style={[chromaStyles.label, { color: active ? onPrimary : colors.foreground }]}>{active ? `✓ ${label}` : label}</Text>
                </Pressable>
              );
            })}
          </View>

          {CHROMA_KEY_STEPPERS.map(({ field, label }) => {
            const value = values[field];
            return (
              <View key={field} style={chromaStyles.stepper}>
                <Text style={[chromaStyles.label, chromaStyles.stepperLabel, { color: colors.foreground }]}>{label}</Text>
                <View style={chromaStyles.stepperControls}>
                  {([-5, 5] as const).map((step) => {
                    const next = Math.min(100, Math.max(0, value + step));
                    const disabled = next === value;
                    return (
                      <Pressable
                        key={step}
                        accessibilityRole="button"
                        accessibilityLabel={`${label}を${step < 0 ? "5%下げる" : "5%上げる"}`}
                        accessibilityState={{ disabled }}
                        disabled={disabled}
                        onPress={() => onChange({ ...values, enabled, [field]: next })}
                        style={({ pressed }) => [chromaStyles.control, neutral,
                          pressed && { borderColor: colors.foreground }, disabled && { opacity: 0.45 }]}
                      >
                        <Text style={[chromaStyles.step, { color: colors.foreground }]}>{step < 0 ? "−" : "+"}</Text>
                      </Pressable>
                    );
                  })}
                  <Text
                    accessibilityLabel={`${label} ${value}%`}
                    accessibilityLiveRegion="polite"
                    style={[chromaStyles.label, chromaStyles.stepperValue, { color: colors.foreground }]}
                  >{Number(value.toFixed(2))}%</Text>
                </View>
              </View>
            );
          })}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="クロマキー設定をリセット"
            onPress={() => onChange({ ...DEFAULT_CHROMA_KEY, enabled })}
            style={({ pressed }) => [chromaStyles.control, chromaStyles.reset, neutral,
              pressed && { borderColor: colors.foreground }]}
          >
            <Text style={[chromaStyles.label, { color: colors.foreground }]}>リセット</Text>
          </Pressable>
          <Text style={[chromaStyles.note, { color: colors.foreground }]}>
            設定はプロジェクトに保存されます。プレビューへの反映とネイティブ書き出しへの適用は未対応です。
          </Text>
        </>
      )}
    </View>
  );
}

const chromaStyles = StyleSheet.create({
  section: { borderTopWidth: 1, marginTop: 4, paddingTop: 12, marginBottom: 12, gap: 8 },
  control: {
    minWidth: Platform.OS === "android" ? 48 : 44,
    minHeight: Platform.OS === "android" ? 48 : 44,
    borderWidth: 1, borderRadius: 8, alignItems: "center", justifyContent: "center",
  },
  switchRow: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 12, paddingVertical: 4, gap: 8 },
  switchTitle: { flex: 1, fontSize: 14, fontWeight: "700" },
  label: { fontSize: 13, fontWeight: "600" },
  presets: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { flexDirection: "row", gap: 8, paddingHorizontal: 10, paddingVertical: 4, maxWidth: "100%" },
  swatch: { width: 14, height: 14, borderRadius: 4, borderWidth: 1 },
  stepper: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 },
  stepperLabel: { flexGrow: 1 },
  stepperControls: { flexDirection: "row", alignItems: "center", gap: 8 },
  step: { fontSize: 18, fontWeight: "700" },
  stepperValue: { minWidth: 48, textAlign: "right", fontVariant: ["tabular-nums"] },
  reset: { alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 4 },
  note: { fontSize: 12, lineHeight: 18 },
});

export function MaskPanel({ colors, styles, onApply, clip, selectedClipId, updateSelectedClip }: MaskPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  if (!selectedClipId) {
    return (
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>マスク</Text>
        <Text style={{ color: colors.muted, fontSize: 13, textAlign: "center", marginTop: 16 }}>クリップを選択してください</Text>
      </View>
    );
  }
  if (!clip) return null;
  const clipMasks = clip.masks ?? [];

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={[styles.panelInner, { flex: undefined }]}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>マスク</Text>

        <View style={{ flexDirection: "row", gap: 8, marginBottom: 12 }}>
          {(["rectangle", "ellipse"] as const).map((shape) => (
            <Pressable
              key={shape}
              onPress={() => {
                const newMask: ClipMask = {
                  id: `mask_${Date.now()}`,
                  shape,
                  inverted: false,
                  feather: 10,
                  x: 25, y: 25, width: 50, height: 50,
                };
                updateSelectedClip({ masks: [...clipMasks, newMask] });
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary, flex: 1 }, pressed && { opacity: 0.8 }]}
            >
              <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>{shape === "rectangle" ? "□ 矩形" : "○ 楕円"}</Text>
            </Pressable>
          ))}
        </View>

        {clipMasks.map((mask, idx) => (
          <View key={mask.id} style={{ marginBottom: 12, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {mask.shape === "rectangle" ? "矩形マスク" : "楕円マスク"} {idx + 1}
              </Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable onPress={() => {
                  const updated = clipMasks.map((m) => m.id === mask.id ? { ...m, inverted: !m.inverted } : m);
                  updateSelectedClip({ masks: updated });
                }}>
                  <Text style={{ color: mask.inverted ? accent : colors.muted, fontSize: 11, fontWeight: "600" }}>{mask.inverted ? "反転ON" : "反転"}</Text>
                </Pressable>
                <Pressable onPress={() => updateSelectedClip({ masks: clipMasks.filter((m) => m.id !== mask.id) })}>
                  <IconSymbol name="trash" size={14} color={colors.error} />
                </Pressable>
              </View>
            </View>

            {/* Feather */}
            <View style={styles.sliderRow}>
              <Text style={[styles.sliderLabel, { color: colors.muted }]}>ぼかし</Text>
              <View style={styles.sliderTrack}>
                <View style={[styles.sliderFill, { width: `${mask.feather * 2}%`, backgroundColor: colors.primary }]} />
              </View>
              <Pressable onPress={() => {
                const updated = clipMasks.map((m) => m.id === mask.id ? { ...m, feather: Math.min(50, m.feather + 5) } : m);
                updateSelectedClip({ masks: updated });
              }} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
              </Pressable>
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", width: 30, textAlign: "center" }}>{mask.feather}</Text>
            </View>

            {/* Position/Size */}
            {(["x", "y", "width", "height"] as const).map((prop) => {
              const labels: Record<string, string> = { x: "X", y: "Y", width: "幅", height: "高さ" };
              return (
                <View key={prop} style={styles.sliderRow}>
                  <Text style={[styles.sliderLabel, { color: colors.muted }]}>{labels[prop]}</Text>
                  <Pressable onPress={() => {
                    const updated = clipMasks.map((m) => m.id === mask.id ? { ...m, [prop]: Math.max(0, m[prop] - 2) } : m);
                    updateSelectedClip({ masks: updated });
                  }} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                    <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
                  </Pressable>
                  <View style={styles.sliderTrack}>
                    <View style={[styles.sliderFill, { width: `${mask[prop]}%`, backgroundColor: colors.primary }]} />
                  </View>
                  <Pressable onPress={() => {
                    const updated = clipMasks.map((m) => m.id === mask.id ? { ...m, [prop]: Math.min(100, m[prop] + 2) } : m);
                    updateSelectedClip({ masks: updated });
                  }} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                    <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
                  </Pressable>
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", width: 30, textAlign: "center" }}>{Math.round(mask[prop])}%</Text>
                </View>
              );
            })}
          </View>
        ))}

        <ChromaKeyControls colors={colors} settings={clip.chromaKey} onChange={(chromaKey) => updateSelectedClip({ chromaKey })} />

        <Pressable onPress={onApply} style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary, marginTop: 4 }, pressed && { opacity: 0.9 }]}>
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

export function FxControlPanel({ colors, styles, clip, selectedClipId }: ClipPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  if (!selectedClipId) {
    return (
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>エフェクトコントロール</Text>
        <Text style={{ color: colors.muted, fontSize: 13, textAlign: "center", marginTop: 16 }}>クリップを選択してください</Text>
      </View>
    );
  }
  if (!clip) return null;
  const chromaKey = sanitizeChromaKey(clip.chromaKey);

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>エフェクトコントロール</Text>
        <Text style={{ color: colors.muted, fontSize: 12, marginBottom: 12 }}>クリップ「{clip.name}」の全パラメータ</Text>

        {/* Basic */}
        <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700" }]}>基本</Text>
        <View style={{ marginBottom: 8 }}>
          <Text style={{ color: colors.muted, fontSize: 11 }}>速度: {clip.speed}x | 音量: {Math.round(clip.volume * 100)}%</Text>
          <Text style={{ color: colors.muted, fontSize: 11 }}>トリム: {clip.trimStart.toFixed(1)}s - {clip.trimEnd.toFixed(1)}s</Text>
          <Text style={{ color: colors.muted, fontSize: 11 }}>オフセット: {clip.timelineOffset.toFixed(1)}s</Text>
          {clip.isReversed && <Text style={{ color: colors.warning, fontSize: 11 }}>逆再生: ON</Text>}
          {clip.isStabilized && <Text style={{ color: colors.success, fontSize: 11 }}>手ブレ補正: ON</Text>}
          {clip.isFlippedH && <Text style={{ color: accent, fontSize: 11 }}>左右反転: ON</Text>}
          {clip.isFlippedV && <Text style={{ color: accent, fontSize: 11 }}>上下反転: ON</Text>}
        </View>

        {/* Transition */}
        {clip.transition && (
          <>
            <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700" }]}>トランジション</Text>
            <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>
              {TRANSITION_PRESETS.find((p) => p.type === clip.transition?.type)?.label ?? ""} ({clip.transition.duration}s)
            </Text>
          </>
        )}

        {/* Speed Curve */}
        {clip.speedCurve && (
          <>
            <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700" }]}>速度カーブ</Text>
            <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>{clip.speedCurve.name}</Text>
          </>
        )}

        {/* Blend Mode */}
        {clip.blendMode && (
          <>
            <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700" }]}>ブレンドモード</Text>
            <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>
              {BLEND_MODE_LABELS.find((b) => b.mode === clip.blendMode)?.label ?? clip.blendMode}
            </Text>
          </>
        )}

        {/* Chroma Key */}
        {chromaKey && (
          <>
            <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700" }]}>クロマキー</Text>
            <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>
              キー色 {chromaKey.keyColor}・類似度 {chromaKey.similarity}%・境界 {chromaKey.smoothness}%・スピル抑制 {chromaKey.spillSuppression}%
            </Text>
          </>
        )}

        {/* Keyframes */}
        {clip.keyframes && clip.keyframes.length > 0 && (
          <>
            <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700" }]}>キーフレーム ({clip.keyframes.length})</Text>
            {clip.keyframes.slice(0, 10).map((kf) => (
              <Text key={kf.id} style={{ color: colors.muted, fontSize: 11 }}>
                {kf.time.toFixed(1)}s: {KEYFRAME_PROPERTY_LABELS[kf.property].label} = {kf.value} ({kf.easing})
              </Text>
            ))}
            {clip.keyframes.length > 10 && <Text style={{ color: colors.muted, fontSize: 11 }}>...他{clip.keyframes.length - 10}個</Text>}
          </>
        )}

        {/* Masks */}
        {clip.masks && clip.masks.length > 0 && (
          <>
            <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700", marginTop: 4 }]}>マスク ({clip.masks.length})</Text>
            {clip.masks.map((m, i) => (
              <Text key={m.id} style={{ color: colors.muted, fontSize: 11 }}>
                {i + 1}. {m.shape} ({m.width}x{m.height}) {m.inverted ? "[反転]" : ""} ぼかし:{m.feather}
              </Text>
            ))}
          </>
        )}

        {/* Crop */}
        {clip.crop && (clip.crop.top > 0 || clip.crop.right > 0 || clip.crop.bottom > 0 || clip.crop.left > 0) && (
          <>
            <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700", marginTop: 4 }]}>クロップ</Text>
            <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>
              上:{clip.crop.top}% 右:{clip.crop.right}% 下:{clip.crop.bottom}% 左:{clip.crop.left}%
            </Text>
          </>
        )}
      </View>
    </ScrollView>
  );
}
