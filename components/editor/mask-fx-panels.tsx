import { createContext, useContext } from "react";
import { MAX_MASK_KEYFRAMES, MIN_MASK_POINTS, type MaskState } from "@/lib/render-plan/mask";
import { Platform, Text, View, Pressable, ScrollView, StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { CHROMA_KEY_COLOR_PRESETS, DEFAULT_CHROMA_KEY, sanitizeChromaKey, type ChromaKeySettings } from "@/lib/chroma-key";
import { BLUR_MODE_LABELS, BLUR_TARGET_LABELS, blurStatus, hasBlurRegionMasks, patchClipBlur, sanitizeClipBlur, stepBlurIntensity } from "@/lib/blur-fx";
import type { TimelineClip, ClipMask, ClipBlur } from "@/lib/editor-context";
import { TRANSITION_PRESETS, KEYFRAME_PROPERTY_LABELS, BLEND_MODE_LABELS } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import {
  MASK_PRESETS,
  MAX_CLIP_MASKS,
  canAddClipMask, isPolyClipMask, createPolyMaskFromPreset, canAddPolyMask,
  MASK_POLY_PRESETS, canApplyPolyPreset, applyPolyPreset, canAddMaskPoint, addMaskPoint, removeMaskPoint, moveMaskPoint,
  canAddMaskKeyframe,
  findMaskKeyframe,
  maskGeometryAt,
  patchMaskGeometry,
  toggleMaskKeyframe,
  canPatchClipMask,
  countActiveClipMasks,
  createMaskFromPreset,
} from "@/lib/mask-overlay";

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

// The shared tool-panel router forwards clip edits but has no clip-relative clock.
export const MaskClipTime = createContext(0);

type MaskPanelProps = ClipPanelProps & {
  clipTimeSec?: number;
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

const TOUCH_SIZE = Platform.OS === "android" ? 48 : 44;

const MASK_STEPPERS = [
  { field: "feather", label: "ぼかし", step: 5, max: 50, unit: "" },
  { field: "x", label: "X", step: 2, max: 100, unit: "%" },
  { field: "y", label: "Y", step: 2, max: 100, unit: "%" },
  { field: "width", label: "幅", step: 2, max: 100, unit: "%" },
  { field: "height", label: "高さ", step: 2, max: 100, unit: "%" },
  { field: "rotation", label: "回転", step: 5, max: 360, unit: "°" },
] as const;

export function BlurControls({ colors, clip, updateSelectedClip }: Pick<MaskPanelProps, "colors" | "updateSelectedClip"> & { clip: TimelineClip }) {
  const blur = sanitizeClipBlur(clip.blur);
  const status = blurStatus(clip);
  const available = hasBlurRegionMasks(clip.masks);
  const patch = (change: Partial<ClipBlur> | null) => updateSelectedClip({ blur: patchClipBlur(blur, change) });
  const ink = { color: colors.foreground };
  const selectedInk = { color: readableTextOn(colors.primary) };
  const mutedInk = { color: colors.muted };
  const neutral = { borderColor: colors.muted, backgroundColor: colors.surface };
  const selected = { borderColor: colors.primary, backgroundColor: colors.primary };
  const choice = (id: string, label: string, active: boolean, change: Partial<ClipBlur>, disabled = false) => (
    <Pressable testID={id} accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }} disabled={disabled} onPress={() => patch(change)}
      style={({ pressed }) => [maskStyles.control, maskStyles.chip,
        active ? selected : neutral,
        (pressed || disabled) && { opacity: 0.6 }]}>
      <Text style={[maskStyles.label, active ? selectedInk : ink]}>
        {active ? "✓ " : ""}{label}
      </Text>
    </Pressable>
  );
  const step = (direction: -1 | 1) => {
    if (!blur) return null;
    const intensity = stepBlurIntensity(blur.intensity, direction);
    const disabled = direction < 0 ? intensity >= blur.intensity : intensity <= blur.intensity;
    return (
      <Pressable testID={direction < 0 ? "blur-intensity-dec" : "blur-intensity-inc"}
        accessibilityRole="button" accessibilityLabel={direction < 0 ? "強度を下げる" : "強度を上げる"}
        accessibilityState={{ disabled }} disabled={disabled} onPress={() => patch({ intensity })}
        style={({ pressed }) => [maskStyles.control, maskStyles.stepButton, { borderColor: colors.muted },
          (pressed || disabled) && { opacity: 0.5 }]}>
        <Text style={[maskStyles.step, ink]}>{direction < 0 ? "−" : "+"}</Text>
      </Pressable>
    );
  };
  return (
    <View style={[maskStyles.card, { borderColor: colors.border }]}>
      <View style={maskStyles.cardHeader}>
        <Text style={[maskStyles.cardTitle, ink]}>ぼかし・モザイク</Text>
        <Pressable testID="blur-toggle" accessibilityRole="switch" accessibilityLabel="ぼかし・モザイク"
          accessibilityState={{ checked: !!blur }} onPress={() => patch(blur ? null : {})}
          style={({ pressed }) => [maskStyles.control, maskStyles.chip, blur ? selected : neutral, pressed && { opacity: 0.7 }]}>
          <Text style={[maskStyles.label, blur ? selectedInk : ink]}>{blur ? "オン" : "オフ"}</Text>
        </Pressable>
      </View>
      {blur && <>
        <View style={maskStyles.cardHeader}>
          <Text style={[maskStyles.label, ink]}>種類</Text>
          {choice("blur-mode-gaussian", BLUR_MODE_LABELS.gaussian, blur.mode === "gaussian", { mode: "gaussian" })}
          {choice("blur-mode-mosaic", BLUR_MODE_LABELS.mosaic, blur.mode === "mosaic", { mode: "mosaic" })}
        </View>
        <View style={maskStyles.cardHeader}>
          <Text style={[maskStyles.label, ink]}>強度</Text>
          {step(-1)}
          <Text testID="blur-intensity-value" accessibilityLabel={`強度 ${blur.intensity}`}
            accessibilityLiveRegion="polite" style={[maskStyles.countText, ink]}>{blur.intensity}</Text>
          {step(1)}
        </View>
        <View style={maskStyles.cardHeader}>
          <Text style={[maskStyles.label, ink]}>対象</Text>
          {choice("blur-target-clip", BLUR_TARGET_LABELS.clip, blur.target === "clip", { target: "clip" })}
          {choice("blur-target-mask", BLUR_TARGET_LABELS.mask, blur.target === "mask", { target: "mask" }, !available)}
        </View>
        {status === "region-no-mask" ? (
          <Text accessibilityRole="alert" style={[maskStyles.note, { color: readableAccentOn(colors.surface, colors.warning) }]}>マスクが無いため適用されません</Text>
        ) : !available && <Text style={[maskStyles.note, mutedInk]}>マスクを追加すると範囲を指定できます</Text>}
        <Text style={[maskStyles.note, mutedInk]}>プレビューには表示されません。書き出しに反映されます</Text>
      </>}
    </View>
  );
}

export function MaskPanel({ clipTimeSec: explicitTime, colors, styles, onApply, clip, selectedClipId, updateSelectedClip }: MaskPanelProps) {
  const contextTime = useContext(MaskClipTime);
  const clipTimeSec = explicitTime ?? contextTime;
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
  const maskCount = countActiveClipMasks(clipMasks);
  const polyAddable = canAddPolyMask(clipMasks, "triangle");
  const addable = canAddClipMask(clipMasks);
  const onPrimary = readableTextOn(colors.primary);
  const neutral = { backgroundColor: colors.surface, borderColor: colors.muted };
  const selected = { backgroundColor: colors.primary, borderColor: colors.primary };
  const updateMask = (id: string, patch: Partial<ClipMask>) => {
    if (!canPatchClipMask(clipMasks, id, patch)) return;
    updateSelectedClip({ masks: clipMasks.map((m) => (m.id === id ? { ...m, ...patch } : m)) });
  };

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={[styles.panelInner, { flex: undefined }]}>
        <View style={maskStyles.header}>
          <Text style={[styles.panelTitle, maskStyles.title, { color: colors.foreground }]}>マスク</Text>
          <View style={[maskStyles.countBadge, { borderColor: colors.muted }]}>
            <Text
              accessibilityLabel={`マスク ${maskCount}個、上限${MAX_CLIP_MASKS}個`}
              accessibilityLiveRegion="polite"
              style={[maskStyles.countText, { color: colors.foreground }]}
            >{maskCount} / {MAX_CLIP_MASKS}</Text>
          </View>
        </View>

        <View style={maskStyles.addRow}>
          {(["rectangle", "ellipse"] as const).map((shape) => (
            <Pressable
              key={shape}
              accessibilityRole="button"
              accessibilityLabel={shape === "rectangle" ? "矩形マスクを追加" : "楕円マスクを追加"}
              accessibilityState={{ disabled: !addable }}
              disabled={!addable}
              onPress={() => {
                updateSelectedClip({ masks: [...clipMasks, createMaskFromPreset(shape, "center", `mask_${Date.now()}`)] });
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [styles.applyBtn, maskStyles.addButton, { backgroundColor: colors.primary },
                pressed && { opacity: 0.8 }, !addable && { opacity: 0.45 }]}
            >
              <Text style={[styles.applyBtnText, { color: onPrimary }]}>{shape === "rectangle" ? "□ 矩形" : "○ 楕円"}</Text>
            </Pressable>
          ))}
          <Pressable accessibilityRole="button" accessibilityLabel="カスタムマスクを追加"
            accessibilityHint="三角形から始めて、ひし形、六角形、星型にも変更できます"
            disabled={!polyAddable} accessibilityState={{ disabled: !polyAddable }}
            onPress={() => {
              updateSelectedClip({ masks: [...clipMasks, createPolyMaskFromPreset("triangle", `mask_${Date.now()}`)] });
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [styles.applyBtn, maskStyles.addButton, { backgroundColor: colors.primary },
              pressed && { opacity: 0.8 }, !polyAddable && { opacity: 0.45 }]}>
            <Text style={[styles.applyBtnText, { color: onPrimary }]}>◇ カスタム</Text>
          </Pressable>
        </View>

        {!addable && (
          <Text style={[maskStyles.note, { color: colors.foreground }]}>
            上限の{MAX_CLIP_MASKS}個に達しました。追加するには、どれかを削除してください。
          </Text>
        )}
        {clipMasks.length === 0 && (
          <Text style={[maskStyles.note, { color: colors.foreground }]}>
            マスクはまだありません。矩形か楕円を追加してください。
          </Text>
        )}
        <Text style={[maskStyles.note, { color: colors.foreground }]}>
          位置とサイズは、クロップ後のクリップ映像を0〜100%とした値で、書き出し時に適用されます。プレビューの点線枠は目安です（映像の縦横比・クロップ・拡大の設定によってずれます）。
        </Text>

        {clipMasks.map((mask, idx) => {
          const name = `マスク${idx + 1}`;
          const poly = isPolyClipMask(mask);
          const pointAddable = poly && canAddMaskPoint(clipMasks, mask.id);
          const geometry = maskGeometryAt(mask, clipTimeSec) ?? mask;
          const keyed = !!findMaskKeyframe(mask, clipTimeSec);
          const canKey = canAddMaskKeyframe(mask, clipTimeSec);
          const locked = !!mask.keyframes?.length && !canKey;
          const editGeometry = (patch: Partial<MaskState>) =>
            updateMask(mask.id, patchMaskGeometry(mask, clipTimeSec, patch, `mk_${Date.now()}`));
          return (
            <View key={mask.id} style={[maskStyles.card, { borderColor: colors.border }]}>
              <View style={maskStyles.cardHeader}>
                <Text style={[maskStyles.cardTitle, { color: colors.foreground }]}>
                  {mask.shape === "rectangle" ? "矩形マスク" : mask.shape === "ellipse" ? "楕円マスク" : poly ? "カスタムマスク" : "カスタムマスク（書き出し対象外）"} {idx + 1}
                </Text>
                {!poly && <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${name} のキーフレームを${keyed ? "削除" : "追加"}`}
                  accessibilityState={{ selected: keyed, disabled: !canKey }}
                  accessibilityValue={{ text: `${mask.keyframes?.length ?? 0} / ${MAX_MASK_KEYFRAMES}` }}
                  disabled={!canKey}
                  onPress={() => updateMask(mask.id, toggleMaskKeyframe(mask, clipTimeSec, `mk_${Date.now()}`))}
                  style={({ pressed }) => [maskStyles.control, maskStyles.chip, keyed ? selected : neutral,
                    pressed && { opacity: 0.7 }, !canKey && { opacity: 0.45 }]}
                >
                  <Text style={[maskStyles.countText, { color: keyed ? onPrimary : colors.foreground }]}>
                    {keyed ? "◆" : "◇"} {mask.keyframes?.length ?? 0} / {MAX_MASK_KEYFRAMES}
                  </Text>
                </Pressable>}
                <Pressable
                  accessibilityRole="switch"
                  accessibilityLabel={`${name}を反転`}
                  accessibilityState={{ checked: mask.inverted }}
                  onPress={() => updateMask(mask.id, { inverted: !mask.inverted })}
                  style={({ pressed }) => [maskStyles.control, maskStyles.chip, mask.inverted ? selected : neutral,
                    pressed && { opacity: 0.7 }]}
                >
                  <Text style={[maskStyles.label, { color: mask.inverted ? onPrimary : colors.foreground }]}>
                    {mask.inverted ? "反転ON" : "反転"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${name}を削除`}
                  onPress={() => updateSelectedClip({ masks: clipMasks.filter((m) => m.id !== mask.id) })}
                  style={({ pressed }) => [maskStyles.control, neutral, pressed && { opacity: 0.7 }]}
                >
                  <IconSymbol name="trash" size={18} color={colors.error} />
                </Pressable>
              </View>

              <View style={maskStyles.presets}>
                {poly ? MASK_POLY_PRESETS.map((preset) => {
                  const active = mask.points.length === preset.points.length && preset.points.every((p, i) =>
                    p.x === mask.points[i]?.x && p.y === mask.points[i]?.y);
                  const disabled = !canApplyPolyPreset(clipMasks, mask.id, preset.id);
                  return (
                    <Pressable key={preset.id} accessibilityRole="button" accessibilityLabel={`${name}を${preset.label}にする`}
                      accessibilityState={{ selected: active, disabled }} disabled={disabled}
                      onPress={() => updateMask(mask.id, applyPolyPreset(mask, preset.id))}
                      style={({ pressed }) => [maskStyles.control, maskStyles.chip, active ? selected : neutral,
                        pressed && { opacity: 0.7 }, disabled && { opacity: 0.45 }]}>
                      <Text style={[maskStyles.label, { color: active ? onPrimary : colors.foreground }]}>{preset.label}</Text>
                    </Pressable>
                  );
                }) : MASK_PRESETS.map((preset) => {
                  const active = geometry.x === preset.x && geometry.y === preset.y
                    && geometry.width === preset.width && geometry.height === preset.height;
                  // Framing only: the user's feather and invert choices stay as they are.
                  const patch = { x: preset.x, y: preset.y, width: preset.width, height: preset.height };
                  const disabled = locked || !canPatchClipMask(clipMasks, mask.id, patch);
                  return (
                    <Pressable
                      key={preset.id}
                      accessibilityRole="button"
                      accessibilityLabel={`${name}を${preset.label}に配置`}
                      accessibilityState={{ selected: active, disabled }}
                      disabled={disabled}
                      onPress={() => editGeometry(patch)}
                      style={({ pressed }) => [maskStyles.control, maskStyles.chip, active ? selected : neutral,
                        pressed && { opacity: 0.7 }, disabled && { opacity: 0.45 }]}
                    >
                      <Text style={[maskStyles.label, { color: active ? onPrimary : colors.foreground }]}>{preset.label}</Text>
                    </Pressable>
                  );
                })}
              </View>

              {MASK_STEPPERS.map(({ field, label, step, max, unit }) => {
                if (poly && field !== "feather") return null;
                const min = field === "rotation" ? -360 : 0;
                const raw = field === "feather" ? mask.feather : geometry[field] ?? 0;
                const value = Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : 0;
                const stepButton = (delta: number) => {
                  const patch = { [field]: Math.max(min, Math.min(max, value + delta)) };
                  const disabled = (delta < 0 ? value <= min : value >= max) || (field !== "feather" && locked)
                    || !canPatchClipMask(clipMasks, mask.id, patch);
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${name}の${label}を${step}${unit}${delta < 0 ? "下げる" : "上げる"}`}
                      accessibilityState={{ disabled }}
                      disabled={disabled}
                      onPress={() => field === "feather" ? updateMask(mask.id, patch) : editGeometry(patch)}
                      style={({ pressed }) => [styles.fineBtn, maskStyles.stepButton, { backgroundColor: colors.border },
                        pressed && { opacity: 0.6 }, disabled && { opacity: 0.45 }]}
                    >
                      <Text style={[maskStyles.step, { color: colors.foreground }]}>{delta < 0 ? "−" : "+"}</Text>
                    </Pressable>
                  );
                };
                return (
                  <View key={field} style={[styles.sliderRow, maskStyles.stepperRow]}>
                    <Text style={[styles.sliderLabel, maskStyles.stepperLabel, { color: colors.foreground }]}>{label}</Text>
                    {stepButton(-step)}
                    <View accessible={false} style={styles.sliderTrack}>
                      <View style={[styles.sliderFill, { width: `${((value - min) / (max - min)) * 100}%`, backgroundColor: colors.primary }]} />
                    </View>
                    {stepButton(step)}
                    <Text
                      accessibilityLabel={`${name}の${label} ${Math.round(value)}${unit}`}
                      style={[maskStyles.stepperValue, { color: colors.foreground }]}
                    >{Math.round(value)}{unit}</Text>
                  </View>
                );
              })}
              {poly && mask.points.map((point, i) => {
                const title = `頂点${i + 1}`;
                const action = (label: string, text: string, disabled: boolean, change: () => ClipMask) => (
                  <Pressable accessibilityRole="button" accessibilityLabel={`${name}の${title}${label}`}
                    accessibilityState={{ disabled }} disabled={disabled} onPress={() => updateMask(mask.id, change())}
                    style={({ pressed }) => [maskStyles.control, maskStyles.chip, neutral,
                      pressed && { opacity: 0.7 }, disabled && { opacity: 0.45 }]}>
                    <Text style={[maskStyles.label, { color: colors.foreground }]}>{text}</Text>
                  </Pressable>
                );
                return (
                  <View key={i}>
                    <View style={maskStyles.cardHeader}>
                      <Text style={[maskStyles.cardTitle, { color: colors.foreground }]}>{title}</Text>
                      {action("の次に追加", "次に追加", !pointAddable, () => addMaskPoint(mask, i))}
                      {action("を削除", "削除", mask.points.length <= MIN_MASK_POINTS, () => removeMaskPoint(mask, i))}
                    </View>
                    {(["x", "y"] as const).map((axis) => {
                      const value = point?.[axis];
                      if (!Number.isFinite(value)) return null;
                      const label = axis.toUpperCase();
                      return (
                        <View key={axis} style={maskStyles.cardHeader}>
                          <Text style={[maskStyles.stepperLabel, { color: colors.foreground }]}>{label}</Text>
                          {action(`の${label}を2%下げる`, "−", value <= 0, () => moveMaskPoint(mask, i, { [axis]: value - 2 }))}
                          <Text style={[maskStyles.countText, { color: colors.foreground }]}>{Number(value.toFixed(2))}%</Text>
                          {action(`の${label}を2%上げる`, "+", value >= 100, () => moveMaskPoint(mask, i, { [axis]: value + 2 }))}
                        </View>
                      );
                    })}
                  </View>
                );
              })}
            </View>
          );
        })}

        <BlurControls colors={colors} clip={clip} updateSelectedClip={updateSelectedClip} />
        <ChromaKeyControls colors={colors} settings={clip.chromaKey} onChange={(chromaKey) => updateSelectedClip({ chromaKey })} />

        <Pressable onPress={onApply} style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary, marginTop: 4 }, pressed && { opacity: 0.9 }]}>
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const maskStyles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 12, gap: 8 },
  title: { marginBottom: 0 },
  countBadge: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 3 },
  countText: { fontSize: 12, fontWeight: "700", fontVariant: ["tabular-nums"] },
  addRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 8 },
  addButton: { flex: 1, minWidth: 92, minHeight: TOUCH_SIZE },
  note: { fontSize: 12, lineHeight: 18, marginBottom: 8 },
  card: { marginBottom: 12, padding: 10, borderRadius: 10, borderWidth: 1 },
  cardHeader: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 8 },
  cardTitle: { flex: 1, minWidth: 90, fontSize: 13, fontWeight: "700" },
  control: {
    minWidth: TOUCH_SIZE, minHeight: TOUCH_SIZE,
    borderWidth: 1, borderRadius: 8, alignItems: "center", justifyContent: "center",
  },
  chip: { paddingHorizontal: 10 },
  label: { fontSize: 12, fontWeight: "600" },
  presets: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 10 },
  stepperRow: { marginBottom: 8 },
  stepperLabel: { width: 38 },
  stepButton: { width: TOUCH_SIZE, height: TOUCH_SIZE, borderRadius: TOUCH_SIZE / 2 },
  step: { fontSize: 18, fontWeight: "700" },
  stepperValue: { width: 38, fontSize: 12, fontWeight: "600", textAlign: "right", fontVariant: ["tabular-nums"] },
});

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
  const blur = sanitizeClipBlur(clip.blur);
  const chromaKey = sanitizeChromaKey(clip.chromaKey);

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>エフェクトコントロール</Text>
        <Text style={{ color: colors.muted, fontSize: 12, marginBottom: 12 }}>クリップ「{clip.name}」の全パラメータ</Text>

        {blur && (
          <Text style={[maskStyles.countText, { color: colors.foreground }]} numberOfLines={1}>
            {BLUR_MODE_LABELS[blur.mode]} {blur.intensity} / {BLUR_TARGET_LABELS[blur.target]}{blurStatus(clip) === "region-no-mask" ? "（未適用）" : ""}
          </Text>
        )}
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
