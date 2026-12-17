import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { MAX_MASK_KEYFRAMES, MIN_MASK_POINTS, type MaskState } from "@/lib/render-plan/mask";
import { Platform, Text, View, Pressable, ScrollView, StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { CHROMA_KEY_COLOR_PRESETS, DEFAULT_CHROMA_KEY, sanitizeChromaKey, type ChromaKeySettings } from "@/lib/chroma-key";
import { BLUR_MODE_LABELS, BLUR_TARGET_LABELS, blurStatus, hasBlurRegionMasks, patchClipBlur, sanitizeClipBlur, stepBlurIntensity } from "@/lib/blur-fx";
import type { TimelineClip, ClipMask, ClipBlur, VideoProject } from "@/lib/editor-context";
import { ASPECT_RATIO_PRESETS, TRANSITION_PRESETS, KEYFRAME_PROPERTY_LABELS, BLEND_MODE_LABELS } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { isSameValue } from "@/lib/editor-sync";
import { interpolateKeyframes } from "@/lib/keyframes";
import { trackingContainScales, trackSamplesToMaskKeyframes, trackSamplesToTransformKeyframes, type TrackingRegion, type TrackTargetMode } from "@/lib/motion-tracking";
import { runTimelineMotionTracking } from "@/lib/motion-tracking-service";
import { normalizeTransformKeys, transformAt } from "@/lib/render-plan/transform";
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
  project?: VideoProject | null;
  trackingRevision?: string;
  commitClipUpdate?: (expected: TimelineClip, updates: Partial<TimelineClip>) => boolean;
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

const TRACKING_INTERVALS = [
  { seconds: 0.25, label: "0.25s 精細" },
  { seconds: 0.5, label: "0.5s 標準" },
  { seconds: 1, label: "1.0s 高速" },
] as const;
const CENTER_TRACKING_REGION = { x: 35, y: 35, width: 30, height: 30 };
const TRACKING_KEY_PREFIX = "motion-track-key-";
const TRACKING_CONFLICT = { text: "クリップが変更されたため、追跡の変更は反映されませんでした。" };
const isTrackingKey = ({ id }: { id: string }) => /^motion-track-key-\d+-[a-z0-9]+-(?:[xy]-)?\d+$/.test(id);

// Mask coordinates are relative to the flipped, cropped picture. Tracking reads the source.
function trackingCoordinates(clip: TimelineClip) {
  const inset = (value: number | undefined) => typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(45, value)) : 0;
  const left = inset(clip.crop?.left);
  const top = inset(clip.crop?.top);
  const scaleX = 1 - (left + inset(clip.crop?.right)) / 100;
  const scaleY = 1 - (top + inset(clip.crop?.bottom)) / 100;
  return {
    toSource: ({ x, y, width, height }: TrackingRegion): TrackingRegion => {
      const fittedX = Math.min(x, 100 - width);
      const fittedY = Math.min(y, 100 - height);
      return {
        x: left + (clip.isFlippedH ? 100 - width - fittedX : fittedX) * scaleX,
        y: top + (clip.isFlippedV ? 100 - height - fittedY : fittedY) * scaleY,
        width: width * scaleX, height: height * scaleY,
      };
    },
    fromSource: ({ x, y, width, height }: TrackingRegion): TrackingRegion => {
      const fittedX = (x - left) / scaleX;
      const fittedY = (y - top) / scaleY;
      return {
        x: clip.isFlippedH ? 100 - width / scaleX - fittedX : fittedX,
        y: clip.isFlippedV ? 100 - height / scaleY - fittedY : fittedY,
        width: width / scaleX, height: height / scaleY,
      };
    },
  };
}

type MotionTrackingControlsProps = Pick<MaskPanelProps, "colors" | "project" | "clipTimeSec"> & {
  clip: TimelineClip;
  commitClipUpdate: NonNullable<MaskPanelProps["commitClipUpdate"]>;
};

export function MotionTrackingControls({ colors, project, clip, clipTimeSec: explicitTime, commitClipUpdate }: MotionTrackingControlsProps) {
  const contextTime = useContext(MaskClipTime);
  const clipTimeSec = explicitTime ?? contextTime;
  const masks = (clip.masks ?? []).flatMap((mask, index) => {
    const geometry = maskGeometryAt(mask, clipTimeSec);
    return geometry && geometry.width > 0 && geometry.height > 0 ? [{ mask, index, geometry }] : [];
  });
  const [selectedMaskId, setSelectedMaskId] = useState<string>();
  const [target, setTarget] = useState<TrackTargetMode>(masks.length ? "mask" : "transform");
  const [sampleInterval, setSampleInterval] = useState<number>(0.25);
  const [progress, setProgress] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; warning?: boolean }>();
  const [summary, setSummary] = useState<{ idPrefix: string; confidence: number; lost: number }>();
  const activeRun = useRef<{ controller: AbortController; clip: TimelineClip; conflicted: boolean } | null>(null);
  const latestCommit = useRef(commitClipUpdate);
  const pendingCommit = useRef<{ expected: TimelineClip; updates: Partial<TimelineClip>; onApplied: () => void } | null>(null);
  const mode = masks.length ? target : "transform";
  const activeMask = masks.find(({ mask }) => mask.id === selectedMaskId) ?? masks[0];
  const busy = progress !== null;
  const currentKeys = mode === "mask" ? activeMask?.mask.keyframes : clip.keyframes;
  const generated = currentKeys?.filter(isTrackingKey) ?? [];
  const lastRunCount = summary ? generated.filter(({ id }) => id.startsWith(`${summary.idPrefix}-`)).length : 0;

  useLayoutEffect(() => () => {
    const run = activeRun.current;
    activeRun.current = null;
    run?.controller.abort();
  }, [clip.id, project?.id]);

  useLayoutEffect(() => {
    const run = activeRun.current;
    if (run && !run.controller.signal.aborted && !isSameValue(run.clip, clip)) {
      run.conflicted = true;
      run.controller.abort();
    }
  }, [clip]);

  useLayoutEffect(() => {
    latestCommit.current = commitClipUpdate;
  }, [commitClipUpdate]);

  useLayoutEffect(() => {
    const pending = pendingCommit.current;
    if (!pending || isSameValue(pending.expected, clip)) return;
    pendingCommit.current = null;
    const properties = Object.keys(pending.updates) as (keyof TimelineClip)[];
    if (properties.every((key) => isSameValue(clip[key], pending.updates[key]))) pending.onApplied();
    else setFeedback(TRACKING_CONFLICT);
  }, [clip]);

  function commit(expected: TimelineClip, updates: Partial<TimelineClip>, onApplied: () => void) {
    pendingCommit.current = { expected, updates, onApplied };
    if (!latestCommit.current(expected, updates)) {
      pendingCommit.current = null;
      setFeedback(TRACKING_CONFLICT);
    }
  }

  async function start() {
    if (!project || !clip.sourceUri || activeRun.current) return;
    const controller = new AbortController();
    const run = { controller, clip, conflicted: false };
    activeRun.current = run;
    setFeedback(undefined);
    setStopping(false);
    setProgress(0);
    const coordinates = trackingCoordinates(clip);
    const region = activeMask?.geometry ?? CENTER_TRACKING_REGION;

    try {
      const result = await runTimelineMotionTracking({
        project, clip, startTimeSec: clipTimeSec, sampleIntervalSec: sampleInterval,
        initialRegion: coordinates.toSource(region), signal: controller.signal,
        onProgress: (done, total) => {
          if (activeRun.current === run && !controller.signal.aborted && total > 0) {
            setProgress(Math.round(100 * done / total));
          }
        },
      });
      if (activeRun.current !== run) return;
      if (controller.signal.aborted || result.cancelled) {
        setFeedback(run.conflicted ? TRACKING_CONFLICT : { text: "追跡を中止しました。" });
        return;
      }
      const samples = result.samples.map((sample) => ({ ...sample, ...coordinates.fromSource(sample) }));
      const first = samples[0];
      const last = samples[samples.length - 1];
      if (!first || last.timeSec <= first.timeSec) {
        setFeedback({ text: "追跡する時間が足りません。再生位置を手前に移して再試行してください。", warning: true });
        return;
      }
      if (!samples.slice(1).some(({ lost }) => !lost)) {
        setFeedback({ text: "追跡対象を見失いました。再生位置やマスクの範囲を変えて再試行してください。", warning: true });
        return;
      }
      const idPrefix = `${TRACKING_KEY_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 10) || "0"}`;
      const outsideRange = ({ time }: { time: number }) => time < first.timeSec - 1e-7 || time > last.timeSec + 1e-7;
      const byTime = (a: { time: number }, b: { time: number }) => a.time - b.time;
      let updates: Partial<TimelineClip>;
      if (mode === "mask" && activeMask) {
        const kept = (activeMask.mask.keyframes ?? []).filter(outsideRange);
        const left = MAX_MASK_KEYFRAMES - kept.length;
        if (left < 2) {
          setFeedback({ text: "マスクのキーフレームが上限に近づいています。開始位置を手前に移すか、不要なキーを削除してください。", warning: true });
          return;
        }
        const keys = trackSamplesToMaskKeyframes(samples, activeMask.geometry, { idPrefix, maxCount: left });
        if (!keys.length) return;
        updates = { masks: clip.masks?.map((mask) => mask.id === activeMask.mask.id
          ? { ...mask, keyframes: [...kept, ...keys].sort(byTime) } : mask) };
      } else {
        const existing = clip.keyframes ?? [];
        const baseX = interpolateKeyframes(existing, "x", first.timeSec);
        const baseY = interpolateKeyframes(existing, "y", first.timeSec);
        const preset = ASPECT_RATIO_PRESETS.find(({ id }) => id === project.aspectRatio);
        const outputAspect = preset ? preset.width / preset.height : undefined;
        const scales = trackingContainScales(result.frameAspect, outputAspect, clip.crop);
        // Scale and rotation exactly as export evaluates them, at each tracked time.
        const transformKeys = normalizeTransformKeys(existing, 0);
        const kept = existing.filter((key) => key.property !== "x" && key.property !== "y" || outsideRange(key));
        const keys = trackSamplesToTransformKeyframes(samples, {
          idPrefix, baseX, baseY, ...scales, outputAspect,
          scalePct: (timeSec) => transformAt(transformKeys, timeSec).scale * 100,
          rotationDeg: (timeSec) => transformAt(transformKeys, timeSec).rotation,
        });
        if (!keys.length) return;
        updates = { keyframes: [...kept, ...keys].sort(byTime) };
      }
      commit(clip, updates, () => {
        setSummary({ idPrefix, confidence: Math.round(result.averageConfidence * 100), lost: result.lostCount });
      });
    } catch (error) {
      if (activeRun.current !== run) return;
      const unavailable = "この環境では動画のフレームを取得できないため、追跡を開始できません。";
      setFeedback(run.conflicted ? TRACKING_CONFLICT : controller.signal.aborted ? { text: "追跡を中止しました。" } : {
        text: error instanceof Error && error.message === unavailable
          ? unavailable : "追跡できませんでした。動画を読み込めるか確認してから再試行してください。",
        warning: true,
      });
    } finally {
      if (activeRun.current === run) {
        activeRun.current = null;
        setProgress(null);
        setStopping(false);
      }
    }
  }

  function cancel() {
    activeRun.current?.controller.abort();
    setStopping(true);
  }

  function clear() {
    if (activeRun.current || !generated.length) return;
    const updates = mode === "mask" && activeMask
      ? { masks: clip.masks?.map((mask) => mask.id === activeMask.mask.id
        ? { ...mask, keyframes: mask.keyframes?.filter((key) => !isTrackingKey(key)) } : mask) }
      : { keyframes: clip.keyframes?.filter((key) => !isTrackingKey(key)) };
    setFeedback(undefined);
    commit(clip, updates, () => setFeedback({ text: "追跡で生成したキーをクリアしました。" }));
  }

  const ink = { color: colors.foreground };
  const muted = { color: readableAccentOn(colors.surface, colors.muted) };
  const warning = { color: readableAccentOn(colors.surface, colors.warning) };
  const accent = readableAccentOn(colors.surface, colors.primary, 3);
  const neutral = { backgroundColor: colors.surface, borderColor: readableAccentOn(colors.surface, colors.muted, 3) };
  const selected = { backgroundColor: colors.primary, borderColor: accent };
  const selectedInk = { color: readableTextOn(colors.primary) };
  const button = (label: string, onPress: () => void, options: {
    id?: string; selected?: boolean; primary?: boolean; disabled?: boolean; key?: string | number;
  } = {}) => {
    const filled = !options.disabled && (options.selected || options.primary);
    return (
      <Pressable key={options.key} testID={options.id} accessibilityRole="button" accessibilityLabel={label}
        accessibilityState={{ selected: options.selected, disabled: options.disabled }}
        disabled={options.disabled} onPress={onPress}
        style={({ pressed }) => [maskStyles.control, maskStyles.chip, trackingStyles.button,
          filled ? selected : neutral, pressed && { borderColor: filled ? selectedInk.color : colors.foreground }]}>
        <Text style={[maskStyles.label, trackingStyles.numeric, filled ? selectedInk : options.disabled ? muted : ink]}>
          {options.selected ? "✓ " : ""}{label}
        </Text>
      </Pressable>
    );
  };

  if (!project) return null;
  return (
    <View style={[maskStyles.card, trackingStyles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text accessibilityRole="header" style={[maskStyles.cardTitle, ink]}>モーショントラッキング</Text>
      <View style={trackingStyles.row}>
        {button("マスク追従", () => setTarget("mask"), {
          id: "motion-track-target-mask", selected: mode === "mask", disabled: busy || !masks.length,
        })}
        {button("クリップ追従", () => setTarget("transform"), {
          id: "motion-track-target-transform", selected: mode === "transform", disabled: busy,
        })}
      </View>
      {!masks.length && <Text style={[trackingStyles.note, muted]}>マスク追従には有効な矩形・楕円マスクが必要です。クリップ追従では映像中央の範囲を追跡します。</Text>}
      {activeMask && (
        <>
          <Text style={[maskStyles.label, ink]}>追跡する範囲</Text>
          <View style={trackingStyles.row}>
            {masks.map(({ mask, index }) => button(
              `マスク ${index + 1}（${mask.shape === "rectangle" ? "矩形" : "楕円"}）`,
              () => setSelectedMaskId(mask.id),
              { key: mask.id, selected: activeMask.mask.id === mask.id, disabled: busy },
            ))}
          </View>
        </>
      )}
      <Text style={[maskStyles.label, ink]}>サンプリング間隔</Text>
      <View style={trackingStyles.row}>
        {TRACKING_INTERVALS.map(({ seconds, label }) => button(label, () => setSampleInterval(seconds), {
          key: seconds, selected: sampleInterval === seconds, disabled: busy,
        }))}
      </View>
      <Text style={[trackingStyles.note, muted]}>
        再生位置からクリップの終わりまで追跡し、その区間の{mode === "mask" ? "選択マスクの既存キー" : "既存のX・Y位置キー"}を置き換えます。
      </Text>
      {busy && (
        <View style={trackingStyles.row}>
          <View accessibilityRole="progressbar" accessibilityLabel="追跡の進捗"
            accessibilityValue={{ min: 0, max: 100, now: progress }}
            style={[trackingStyles.progress, { backgroundColor: colors.border }]}>
            <View style={[trackingStyles.fill, { width: `${progress}%`, backgroundColor: accent }]} />
          </View>
          <Text style={[maskStyles.countText, ink]}>{progress}%</Text>
        </View>
      )}
      <Text accessibilityLiveRegion="polite" aria-live="polite"
        style={[feedback || busy ? trackingStyles.note : trackingStyles.hiddenStatus, feedback?.warning ? warning : muted]}>
        {stopping ? "追跡を中止しています…" : busy ? "追跡中…" : feedback?.text ?? ""}
      </Text>
      {!!generated.length && !busy && (
        <View>
          <Text accessibilityLiveRegion="polite" aria-live="polite" style={[maskStyles.countText, ink]}>
            生成キー {generated.length}件{lastRunCount > 0 && summary ? ` · 平均信頼度 ${summary.confidence}%` : ""}
          </Text>
          {lastRunCount > 0 && !!summary?.lost && (
            <Text accessibilityLiveRegion="polite" aria-live="polite" style={[trackingStyles.note, trackingStyles.numeric, warning]}>
              {summary.lost}フレームで対象を見失いました。適用された動きを確認してください。
            </Text>
          )}
        </View>
      )}
      <View style={trackingStyles.row}>
        {busy ? button("キャンセル", cancel, { id: "motion-track-cancel", disabled: stopping })
          : button("追跡を開始", () => { void start(); }, { id: "motion-track-start", primary: true, disabled: !clip.sourceUri })}
        {!busy && !!generated.length && button("追跡をクリア", clear, { id: "motion-track-clear" })}
      </View>
    </View>
  );
}

const trackingStyles = StyleSheet.create({
  card: { gap: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
  button: { maxWidth: "100%", paddingVertical: 4 },
  numeric: { fontVariant: ["tabular-nums"] },
  note: { fontSize: 12, lineHeight: 18 },
  progress: { height: 6, minWidth: TOUCH_SIZE, borderRadius: 3, flex: 1, overflow: "hidden" },
  fill: { height: "100%", borderRadius: 3 },
  hiddenStatus: { position: "absolute", width: 1, height: 1, overflow: "hidden" },
});

export function MaskPanel({ clipTimeSec: explicitTime, colors, styles, onApply, clip, selectedClipId, updateSelectedClip, project, trackingRevision, commitClipUpdate }: MaskPanelProps) {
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

        {commitClipUpdate && <MotionTrackingControls key={trackingRevision ?? clip.id} colors={colors} project={project} clip={clip} clipTimeSec={clipTimeSec}
          commitClipUpdate={commitClipUpdate} />}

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
