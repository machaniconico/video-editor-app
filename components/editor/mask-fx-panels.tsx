import { Text, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { TimelineTrack, ClipMask } from "@/lib/editor-context";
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
  tracks: TimelineTrack[];
  selectedClipId: string | null;
};

type MaskPanelProps = ClipPanelProps & {
  onApply: () => void;
  updateSelectedClip: (updates: Partial<TimelineTrack["clips"][0]>) => void;
};

type FxControlPanelProps = Omit<ClipPanelProps, "tracks"> & {
  /** Selected clip, with keyframes already sorted by time by the editor render. */
  clip: TimelineTrack["clips"][0] | undefined;
};

export function MaskPanel({ colors, styles, onApply, tracks, selectedClipId, updateSelectedClip }: MaskPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  if (!selectedClipId) {
    return (
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>マスク</Text>
        <Text style={{ color: colors.muted, fontSize: 13, textAlign: "center", marginTop: 16 }}>クリップを選択してください</Text>
      </View>
    );
  }
  const clip = tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClipId);
  if (!clip) return null;
  const clipMasks = clip.masks ?? [];

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled>
      <View style={styles.panelInner}>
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

        <Pressable onPress={onApply} style={({ pressed }) => [styles.applyBtn, { backgroundColor: colors.primary, marginTop: 4 }, pressed && { opacity: 0.9 }]}>
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

export function FxControlPanel({ colors, styles, clip, selectedClipId }: FxControlPanelProps) {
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
        {clip.chromaKey?.enabled && (
          <>
            <Text style={[styles.subLabel, { color: colors.foreground, fontWeight: "700" }]}>クロマキー</Text>
            <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 8 }}>
              カラー: {clip.chromaKey.color} | 許容: {clip.chromaKey.similarity}% | 滑らか: {clip.chromaKey.smoothness}%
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
