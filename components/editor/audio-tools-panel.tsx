import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { AccessibilityInfo, Platform, Text, View, Pressable, ScrollView, StyleSheet, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";
import Svg, { Circle, Line, Path, Rect } from "react-native-svg";

import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import type { ThemeColorPalette } from "@/constants/theme";
import { detectBeatMarkers, detectSilenceIntervals, hasUnsupportedSilenceTiming, summarizeSilenceCut, type TimeRange } from "@/lib/audio-analysis";
import { estimateBpmFromBeats } from "@/lib/beat-sync";
import {
  AUDIO_EQ_BAND_HZ,
  AUDIO_EQ_PRESETS,
  AUDIO_FINISHING_PRESETS,
  AUDIO_NOISE_REDUCTION_PROFILES,
  clampAudioEq,
  DEFAULT_DUCK_AMOUNT,
  eqFrequencyToNormX,
  evaluateEqResponseDb,
  matchAudioFinishingPreset,
  matchNoiseReductionProfile,
  sampleEqCurve,
  type AudioEqSettings,
} from "@/lib/audio-pro";
import { getWaveformBars, loadAudioWaveform, type AudioWaveform } from "@/lib/audio-waveform";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import type { TimelineClip, TimelineTrack, BeatMarker } from "@/lib/editor-context";
import { AudioMixerPanel } from "./audio-mixer-panel";
import {
  evaluateVolumeAt, findVolumeKeyframeNear, MAX_VOLUME_KEYFRAMES, nudgeVolumeKeyframe, removeVolumeKeyframe,
  sampleVolumeEnvelope, sanitizeVolumeKeyframes, upsertVolumeKeyframe, VOLUME_KEYFRAME_MAX, VOLUME_KEYFRAME_MIN,
  VOLUME_KEYFRAME_STEP, type VolumeKeyframe,
} from "@/lib/audio-volume-keyframes";
import {
  clipTimelineDuration, findNearestHandle, isVolumeKeyframeDragCurrent, isWithinClipDuration, moveVolumeKeyframeAtIndex, pixelToTimeValue, timeValueToPixel,
  upsertVisibleVolumeKeyframe, type VolumeKeyframeDragTarget,
} from "../../lib/direct-keyframe-edit";
import { usePlotGesture, WEB_PLOT_STYLE } from "./use-plot-gesture";
import { sanitizeClipTiming } from "@/lib/timeline-seek";

const SILENCE_PRESETS = [
  { label: "弱", threshold: 0.03 },
  { label: "標準", threshold: 0.06 },
  { label: "強", threshold: 0.1 },
] as const;
const MIN_SILENCE_OPTIONS = [
  { seconds: 0.2, text: "0.2秒", testID: "silence-min-dur-0.2" },
  { seconds: 0.4, text: "0.4秒", testID: "silence-min-dur-0.4" },
  { seconds: 0.7, text: "0.7秒", testID: "silence-min-dur-0.7" },
  { seconds: 1, text: "1.0秒", testID: "silence-min-dur-1.0" },
] as const;
const SILENCE_PADDING_OPTIONS = [
  { seconds: 0, text: "0.00秒", testID: "silence-pad-0" },
  { seconds: 0.05, text: "0.05秒", testID: "silence-pad-0.05" },
  { seconds: 0.1, text: "0.10秒", testID: "silence-pad-0.1" },
  { seconds: 0.2, text: "0.20秒", testID: "silence-pad-0.2" },
] as const;
const MIN_TOUCH_HEIGHT = Platform.OS === "android" ? 48 : 44;
type AnalysisKind = "beat" | "preview" | "silence";
const UNSUPPORTED_TIMING_MESSAGE = "逆再生・可変速・静止フレームのクリップは解析できません。";

type AnalysisRequests = {
  generation: { current: number };
  inProgress: { current: AnalysisKind | false };
};

/**
 * Drops the pending preview or cut when its target changes, and returns whether there was one.
 * Beat detection has its own target, so it keeps running.
 */
export function invalidateSilenceRequest({ generation, inProgress }: AnalysisRequests): boolean {
  if (inProgress.current === "beat") return false;
  const dropped = inProgress.current !== false;
  generation.current += 1;
  inProgress.current = false;
  return dropped;
}

/** Runs one analysis. A superseded request neither applies its result nor releases the newer one's lock. */
export async function runAnalysisRequest<T>(
  { generation, inProgress }: AnalysisRequests,
  kind: AnalysisKind,
  load: () => T | Promise<T>,
  { apply, fail, settle }: { apply: (value: T) => void; fail: () => void; settle: () => void },
): Promise<void> {
  inProgress.current = kind;
  const request = ++generation.current;
  try {
    const value = await load();
    if (request === generation.current) apply(value);
  } catch {
    if (request === generation.current) fail();
  } finally {
    if (request === generation.current) {
      inProgress.current = false;
      settle();
    }
  }
}

/** A preview waveform stays valid while the target timing and cut eligibility are unchanged. */
function silenceSourceKey(clip: TimelineClip): string {
  const { id, sourceUri, trimStart, trimEnd, speed } = clip;
  return JSON.stringify([id, sourceUri, trimStart, trimEnd, speed, hasUnsupportedSilenceTiming(clip)]);
}

/** Shared by the preview and the cut, so both always see the same silence inside the trim. */
function detectClipSilence(
  waveform: AudioWaveform,
  clip: TimelineClip,
  settings: { threshold: number; minSilenceDuration: number; padding: number },
): TimeRange[] {
  const { trimStart, trimEnd } = sanitizeClipTiming(clip);
  return detectSilenceIntervals(waveform, { ...settings, range: { start: trimStart, end: trimEnd } });
}

type ClipAudioSettings = Pick<TimelineClip, "audioFadeIn" | "audioFadeOut" | "audioEq" | "volumeKeyframes" | "autoDuck" | "autoDuckAmount">;
const EQ_PRESETS = [
  { id: "flat", label: "フラット" },
  { id: "voice", label: "声強調" },
  { id: "podcast", label: "ポッドキャスト" },
  { id: "de-rumble", label: "低周波カット" },
  { id: "de-hiss", label: "ヒス低減" },
  { id: "bass-boost", label: "低音" },
  { id: "bright", label: "クリア" },
] as const;
const EQ_BANDS = [
  { id: "lowDb", label: "低音" },
  { id: "midDb", label: "中音" },
  { id: "highDb", label: "高音" },
] as const;

const EQ_MARKERS = [
  { hz: AUDIO_EQ_BAND_HZ.low, label: "200Hz" },
  { hz: AUDIO_EQ_BAND_HZ.mid, label: "1kHz" },
  { hz: AUDIO_EQ_BAND_HZ.high, label: "6kHz" },
] as const;
const EQ_GRAPH_HEIGHT = 88;
/** Vertical range of the response graph, in dB above and below zero. */
const EQ_GRAPH_DB = 15;
const EQ_AXIS_LABEL_WIDTH = 48;

function lightImpact() {
  if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

function EqResponseGraph({ eq }: { eq: AudioEqSettings }) {
  const colors = useColors();
  const [width, setWidth] = useState(280);
  const stroke = readableAccentOn(colors.surface, colors.primary);
  const zeroY = EQ_GRAPH_HEIGHT / 2;
  const toY = (db: number) => zeroY - (Math.max(-EQ_GRAPH_DB, Math.min(EQ_GRAPH_DB, db)) / EQ_GRAPH_DB) * (zeroY - 6);
  const curve = sampleEqCurve(eq, 64)
    .map(({ normX, db }, index) => `${index ? "L" : "M"}${(normX * width).toFixed(1)} ${toY(db).toFixed(1)}`)
    .join(" ");
  const markers = EQ_MARKERS.map(({ hz, label }) => {
    const db = evaluateEqResponseDb(eq, hz);
    return { label, db, x: eqFrequencyToNormX(hz) * width };
  });
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={`EQレスポンス。${markers.map(({ label, db }) => `${label} ${db.toFixed(1)}dB`).join("、")}`}
    >
      <View
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        style={[clipStyles.graph, { borderColor: colors.border, backgroundColor: colors.surface }]}
      >
        <Svg width={width} height={EQ_GRAPH_HEIGHT}>
          {markers.map(({ label, x }) => (
            <Line key={label} x1={x} x2={x} y1={0} y2={EQ_GRAPH_HEIGHT} stroke={colors.border} strokeWidth={1} />
          ))}
          <Path d={`${curve} L${width} ${zeroY} L0 ${zeroY} Z`} fill={stroke} fillOpacity={0.18} />
          <Line x1={0} x2={width} y1={zeroY} y2={zeroY} stroke={colors.muted} strokeWidth={1} strokeDasharray="4 4" />
          <Path d={curve} fill="none" stroke={stroke} strokeWidth={2} strokeLinejoin="round" />
          {markers.map(({ label, x, db }) => (
            <Circle key={label} cx={x} cy={toY(db)} r={3.5} fill={colors.surface} stroke={stroke} strokeWidth={2} />
          ))}
        </Svg>
      </View>
      <View style={clipStyles.graphAxis}>
        {markers.map(({ label, x }) => (
          <Text key={label} style={[clipStyles.graphLabel, { color: colors.muted, left: x - EQ_AXIS_LABEL_WIDTH / 2 }]}>
            {label}
          </Text>
        ))}
      </View>
    </View>
  );
}

// Fixed dark plot, matching the video scopes, so the coral cut zones read the same in both themes.
const PLOT_WELL = "#0B0E14";
const PLOT_AXIS = "rgba(255,255,255,0.12)";
const PLOT_BAR = "#8B93A7";
const PLOT_CUT = "#FF5C6C";
const PLOT_CUT_BAND = "rgba(239, 68, 68, 0.35)";
const PLOT_HEIGHT = 72;
const PLOT_MAX_BARS = 96;

/** Waveform of the trimmed source with the ranges the cut will remove. */
export const SilencePreviewPlot = memo(function SilencePreviewPlot({ waveform, trimStart, trimEnd, removed }: {
  waveform: AudioWaveform;
  trimStart: number;
  trimEnd: number;
  removed: readonly TimeRange[];
}) {
  const colors = useColors();
  const [width, setWidth] = useState(280);
  const span = trimEnd - trimStart;
  const count = Math.max(1, Math.min(PLOT_MAX_BARS, Math.floor(width / 3)));
  const step = width / count;
  const toX = (time: number) => ((time - trimStart) / span) * width;
  const bars = getWaveformBars(waveform, trimStart, trimEnd, count);
  // Display scale only: quiet recordings stay readable, and the floor keeps noise from filling the plot.
  const ceiling = Math.max(0.25, ...bars);
  return (
    <View
      testID="silence-preview-plot"
      accessible
      accessibilityRole="image"
      accessibilityLabel={`無音カットのプレビュー波形。赤い帯の${removed.length}区間がカットされます`}
      // The measured width includes the 1px border on both sides.
      onLayout={(event) => setWidth(Math.max(0, event.nativeEvent.layout.width - 2))}
      style={[clipStyles.graph, { borderColor: colors.border, backgroundColor: PLOT_WELL }]}
    >
      <Svg width={width} height={PLOT_HEIGHT}>
        <Line x1={0} x2={width} y1={PLOT_HEIGHT / 2} y2={PLOT_HEIGHT / 2} stroke={PLOT_AXIS} strokeWidth={1} />
        {bars.map((peak, index) => {
          const height = Math.max(2, (peak / ceiling) * (PLOT_HEIGHT - 16));
          const center = trimStart + (span * (index + 0.5)) / count;
          const cut = removed.some(({ start, end }) => center >= start && center < end);
          return <Rect key={index} x={index * step} y={(PLOT_HEIGHT - height) / 2}
            width={Math.max(1, step - 1)} height={height} fill={cut ? PLOT_CUT : PLOT_BAR} />;
        })}
        {removed.map(({ start, end }) => {
          const x = toX(start);
          const bandWidth = Math.max(1, toX(end) - x);
          return (
            <Fragment key={start}>
              <Rect x={x} y={0} width={bandWidth} height={PLOT_HEIGHT} fill={PLOT_CUT_BAND} />
              {/* A solid cap marks each zone by shape as well as by tint. */}
              <Rect x={x} y={0} width={bandWidth} height={3} fill={PLOT_CUT} />
            </Fragment>
          );
        })}
      </Svg>
    </View>
  );
});

function AudioSettingButton({ testID, label, text, onPress, selected, disabled = false, style }: {
  testID?: string;
  label: string;
  text: string;
  onPress: () => void;
  selected?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const colors = useColors();
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      aria-pressed={Platform.OS === "web" ? selected : undefined}
      disabled={disabled}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => [clipStyles.button, style, {
        borderColor: focused || selected ? colors.primary : colors.border,
        borderWidth: focused ? 2 : 1,
        backgroundColor: !disabled && (pressed || hovered)
          ? colors.border
          : selected ? blendOver(colors.surface, colors.primary, 0.16) : colors.surface,
        opacity: disabled ? 0.5 : 1,
      }]}
    >
      <Text style={{
        color: colors.foreground,
        fontSize: 13,
        fontWeight: selected ? "700" : "500",
      }}>
        {text}
      </Text>
    </Pressable>
  );
}

function AudioStepper({ label, value, min, max, step, unit, onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: "s" | "dB";
  onChange: (value: number) => void;
}) {
  const colors = useColors();
  const formatted = unit === "s" ? value.toFixed(1) : `${value > 0 ? "+" : ""}${value}`;
  const displayed = `${formatted} ${unit}`;
  return (
    <View style={clipStyles.row}>
      <Text style={[clipStyles.label, { color: colors.foreground }]}>{label}</Text>
      <View style={clipStyles.controls}>
        <AudioSettingButton
          label={`${label}を${step} ${unit}下げる、現在${displayed}`}
          text="−"
          disabled={value <= min}
          onPress={() => onChange(Math.max(min, value - step))}
        />
        <Text
          accessibilityLiveRegion="polite"
          aria-live="polite"
          style={[clipStyles.value, { color: colors.foreground }]}
        >
          {displayed}
        </Text>
        <AudioSettingButton
          label={`${label}を${step} ${unit}上げる、現在${displayed}`}
          text="+"
          disabled={value >= max}
          onPress={() => onChange(Math.min(max, value + step))}
        />
      </View>
    </View>
  );
}

const VOLUME_EASINGS = [
  ["linear", "リニア"], ["ease-in", "イーズイン"],
  ["ease-out", "イーズアウト"], ["ease-in-out", "イーズインアウト"],
] as const;

const VOLUME_GRAPH_HEIGHT = 96;
const VOLUME_GRAPH_PAD = 10;
const VOLUME_PILL_WIDTH = 96;
const formatPercent = (volume: number) => `${Math.round(volume * 100)}%`;

/** `source` is the stored list the drag started from; any other list on screen means an outside edit. */
type VolumeDrag = VolumeKeyframeDragTarget & {
  index: number;
  origin: { x: number; y: number };
  time: number;
  volume: number;
  moved: boolean;
  draft: VolumeKeyframe[] | undefined;
};

/** Envelope graph edited in place: tap to add a point, drag a point to move it. One commit per gesture. */
function VolumeEnvelopeEditor({ clipId, source, duration, playhead, nearby, summary, onCommit }: {
  clipId: string;
  source: TimelineClip["volumeKeyframes"];
  duration: number;
  /** Clip-local playhead seconds, or null while it is outside the clip. */
  playhead: number | null;
  nearby: VolumeKeyframe | undefined;
  summary: string;
  onCommit: (volumeKeyframes: TimelineClip["volumeKeyframes"]) => void;
}) {
  const colors = useColors();
  const [width, setWidth] = useState(280);
  const [drag, setDrag] = useState<VolumeDrag | null>(null);
  const session = useRef<VolumeDrag | null>(null);
  const accent = readableAccentOn(colors.surface, colors.primary);
  const secondary = readableAccentOn(colors.surface, colors.muted);
  const keys = sanitizeVolumeKeyframes(source);
  const isCurrent = (target: VolumeKeyframeDragTarget) => isVolumeKeyframeDragCurrent(target, clipId, source, duration);
  const active = drag && isCurrent(drag) ? drag : null;
  const cancelDrag = () => {
    session.current = null;
    setDrag(null);
  };
  // Forget the drag for good, so returning to the old clip, length or list cannot revive it.
  useLayoutEffect(() => {
    session.current = null;
    setDrag(null);
  }, [clipId, duration, source]);
  const shown = active ? active.draft : keys;
  const bounds = { width, height: VOLUME_GRAPH_HEIGHT, padX: VOLUME_GRAPH_PAD, padY: VOLUME_GRAPH_PAD };
  const toPixel = (time: number, volume: number) =>
    timeValueToPixel(time, volume, duration, VOLUME_KEYFRAME_MIN, VOLUME_KEYFRAME_MAX, bounds);
  const fromPixel = (px: number, py: number) => {
    const { time, value } = pixelToTimeValue(px, py, duration, VOLUME_KEYFRAME_MIN, VOLUME_KEYFRAME_MAX, bounds);
    return { time: Math.min(duration, Math.round(time * 100) / 100), volume: Math.round(value * 100) / 100 };
  };
  const visible = shown?.filter((key) => isWithinClipDuration(key.time, duration)) ?? [];
  // Knots are merged into the even samples so the line passes through every handle.
  const curve = [
    ...sampleVolumeEnvelope(shown, duration).map(({ x, y }) => ({ time: x * duration, volume: y * VOLUME_KEYFRAME_MAX })),
    ...visible,
  ].sort((a, b) => a.time - b.time)
    .map(({ time, volume }, i) => {
      const point = toPixel(time, volume);
      // A zero-length clip has no time axis, so the constant level is drawn across the plot.
      const x = duration > 0 ? point.x : i ? width - VOLUME_GRAPH_PAD : VOLUME_GRAPH_PAD;
      return `${i ? "L" : "M"}${x} ${point.y}`;
    }).join(" ");
  const midline = toPixel(0, 1).y;
  const held = active ? toPixel(active.time, active.volume) : null;
  const playheadX = playhead === null ? null : toPixel(playhead, 0).x;

  const responder = usePlotGesture({
    sessionKey: JSON.stringify([clipId, duration, width]),
    onGrab: (px, py) => {
      // The list is in time order, so indexes of the visible prefix match the full list.
      const handles = (duration > 0 ? keys ?? [] : []).filter((key) => key.time <= duration)
        .map((key) => ({ ...toPixel(key.time, key.volume), item: key }));
      const hit = findNearestHandle(px, py, handles);
      if (!hit) return false;
      const { x, y } = handles[hit.index];
      session.current = {
        clipId, source, duration, index: hit.index, origin: { x, y },
        time: hit.item.time, volume: hit.item.volume, moved: false, draft: keys,
      };
      setDrag(session.current);
      lightImpact();
      return true;
    },
    onDrag: (dx, dy) => {
      const current = session.current;
      if (!current || !isCurrent(current)) return;
      const { time, volume } = fromPixel(current.origin.x + dx, current.origin.y + dy);
      session.current = {
        ...current, time, volume, moved: true,
        draft: moveVolumeKeyframeAtIndex(keys, current.index, time, volume, duration),
      };
      setDrag(session.current);
    },
    onDrop: () => {
      const current = session.current;
      cancelDrag();
      if (current?.moved && isCurrent(current)) onCommit(current.draft);
    },
    onCancel: cancelDrag,
    onTap: (px, py) => {
      if (!(duration > 0)) return;
      const { time, volume } = fromPixel(px, py);
      const visible = keys?.filter((k) => isWithinClipDuration(k.time, duration));
      if ((keys?.length ?? 0) >= MAX_VOLUME_KEYFRAMES && findVolumeKeyframeNear(visible, time) < 0) return;
      onCommit(upsertVisibleVolumeKeyframe(keys, time, volume, duration));
    },
  });

  return (
    <>
      <View style={[clipStyles.graph, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <View testID="vol-envelope-preview" accessible accessibilityRole="image" accessibilityLabel={summary}
          {...responder.panHandlers}
          onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
          style={[{ height: VOLUME_GRAPH_HEIGHT }, WEB_PLOT_STYLE]}>
          <View pointerEvents="none">
            <Svg width={width} height={VOLUME_GRAPH_HEIGHT}>
              <Line x1={0} x2={width} y1={midline} y2={midline} stroke={secondary} strokeDasharray="4 4" />
              <Path d={curve} fill="none" stroke={accent} strokeWidth={2} strokeLinejoin="round" />
              {playheadX !== null && (
                <Line x1={playheadX} x2={playheadX} y1={0} y2={VOLUME_GRAPH_HEIGHT} stroke={colors.foreground} />
              )}
              {held && <Circle cx={held.x} cy={held.y} r={15} fill={accent} fillOpacity={0.22} />}
              {visible.map((key) => {
                const { x, y } = toPixel(key.time, key.volume);
                const grabbed = key.time === active?.time;
                return (
                  <Circle key={key.time} cx={x} cy={y} r={grabbed ? 8 : 5}
                    fill={grabbed || key.time === nearby?.time ? accent : colors.surface} stroke={accent} strokeWidth={2} />
                );
              })}
            </Svg>
            {active && held && (
              <View style={[clipStyles.pill, {
                backgroundColor: colors.foreground,
                left: Math.max(4, Math.min(width - VOLUME_PILL_WIDTH - 4, held.x - VOLUME_PILL_WIDTH / 2)),
                // Opposite side of the finger, so it never covers the readout.
                top: held.y < VOLUME_GRAPH_HEIGHT / 2 ? VOLUME_GRAPH_HEIGHT - 24 : 4,
              }]}>
                <Text style={[clipStyles.pillText, { color: colors.background }]}>
                  {active.time.toFixed(1)}s · {formatPercent(active.volume)}
                </Text>
              </View>
            )}
          </View>
        </View>
      </View>
      <Text style={{ color: secondary, fontSize: 12, lineHeight: 18 }}>グラフをタップで追加・点をドラッグで移動</Text>
    </>
  );
}

function VolumeEnvelopeControls({ clip, currentPlaybackTime, onChange }: {
  clip: TimelineClip;
  currentPlaybackTime: number;
  onChange: (updates: ClipAudioSettings) => void;
}) {
  const colors = useColors();
  const secondary = readableAccentOn(colors.surface, colors.muted);
  const keys = sanitizeVolumeKeyframes(clip.volumeKeyframes);
  const count = keys?.length ?? 0;
  const start = sanitizeClipTiming(clip).timelineOffset;
  const duration = clipTimelineDuration(clip);
  const local = currentPlaybackTime - start;
  const inside = isWithinClipDuration(local, duration, start);
  const time = Number.isFinite(local) ? Math.max(0, Math.min(duration, local)) : 0;
  const nearby = inside ? keys?.[findVolumeKeyframeNear(keys, time)] : undefined;
  const blocked = !inside || (!nearby && count >= MAX_VOLUME_KEYFRAMES);
  const value = evaluateVolumeAt(keys, time);
  const target = nearby?.volume ?? value;
  const percent = formatPercent;
  const db = value > 0 ? (20 * Math.log10(value)).toFixed(1) : "-∞";
  const current = `現在 ${percent(target)}`;
  const commit = (volumeKeyframes: TimelineClip["volumeKeyframes"]) => {
    onChange({ volumeKeyframes });
    lightImpact();
  };

  const visible = keys?.filter((key) => isWithinClipDuration(key.time, duration)) ?? [];
  const values = [evaluateVolumeAt(keys, 0), ...visible.map((key) => key.volume), evaluateVolumeAt(keys, duration)];
  const summary = `音量キーフレーム${count}件、最小${percent(Math.min(...values))}、最大${percent(Math.max(...values))}`;
  return (
    <View testID="vol-envelope" style={[clipStyles.section, { borderColor: colors.border }]}>
      <View style={clipStyles.row}>
        <Text accessibilityRole="header" style={[clipStyles.label, { color: colors.foreground }]}>音量キーフレーム</Text>
        <Text testID="vol-kf-count" style={[clipStyles.value, { color: secondary }]}>{count} / {MAX_VOLUME_KEYFRAMES}</Text>
      </View>
      <VolumeEnvelopeEditor clipId={clip.id} source={clip.volumeKeyframes} duration={duration}
        playhead={inside ? time : null} nearby={nearby} summary={summary} onCommit={commit} />
      <Text testID="vol-kf-value" accessibilityLiveRegion="polite" style={[clipStyles.value, { color: colors.foreground }]}>
        {percent(value)} （{db} dB）
      </Text>
      {!inside && <Text style={{ color: secondary }}>再生ヘッドをクリップ上に移動してください</Text>}
      <View style={clipStyles.choices}>
        <AudioSettingButton testID="vol-kf-dec" text="−5%" label={`音量キーフレームを5%下げる、${current}`}
          style={clipStyles.fill} disabled={blocked || target <= VOLUME_KEYFRAME_MIN}
          onPress={() => commit(nudgeVolumeKeyframe(keys, time, -VOLUME_KEYFRAME_STEP))} />
        <AudioSettingButton testID="vol-kf-add" text="追加" label={`音量キーフレームを追加、${current}`}
          style={clipStyles.fill} disabled={blocked} onPress={() => commit(upsertVolumeKeyframe(keys, time))} />
        <AudioSettingButton testID="vol-kf-inc" text="+5%" label={`音量キーフレームを5%上げる、${current}`}
          style={clipStyles.fill} disabled={blocked || target >= VOLUME_KEYFRAME_MAX}
          onPress={() => commit(nudgeVolumeKeyframe(keys, time, VOLUME_KEYFRAME_STEP))} />
      </View>
      <Text style={{ color: secondary, fontSize: 13 }}>この点までの変化</Text>
      <View style={clipStyles.choices}>
        {VOLUME_EASINGS.map(([easing, text]) => (
          <AudioSettingButton key={easing} testID={`vol-kf-ease-${easing}`} text={text}
            label={`音量の変化を${text}に設定、${current}`} selected={nearby?.easing === easing}
            style={clipStyles.half} disabled={!nearby} onPress={() => commit(upsertVolumeKeyframe(keys, time, { easing }))} />
        ))}
      </View>
      <View style={clipStyles.choices}>
        <AudioSettingButton testID="vol-kf-remove" text="この点を削除" label={`音量キーフレームを削除、${current}`}
          style={clipStyles.half} disabled={!nearby} onPress={() => commit(removeVolumeKeyframe(keys, time))} />
        <AudioSettingButton testID="vol-kf-clear" text="全削除" label={`音量キーフレームを全削除、現在${count}件`}
          style={clipStyles.half} disabled={!count} onPress={() => commit(undefined)} />
      </View>
      <Text style={{ color: secondary, fontSize: 13, lineHeight: 20 }}>
        Web・Expo Video のプレビュー音声と動画書き出しに反映されます（WAV 書き出しは未対応）
      </Text>
    </View>
  );
}

function ClipAudioControls({ clip, currentPlaybackTime, onChange }: {
  currentPlaybackTime: number;
  clip?: TimelineClip;
  onChange: (updates: ClipAudioSettings) => void;
}) {
  const colors = useColors();
  const labelStyle = [clipStyles.label, { color: colors.foreground }];
  if (!clip) {
    return <Text style={[clipStyles.empty, { color: colors.muted }]}>音声を調整するクリップを選択してください。</Text>;
  }
  const eq = clampAudioEq(clip.audioEq);
  const fade = (seconds: number | undefined) =>
    Number.isFinite(seconds) ? Math.max(0, Math.min(5, seconds ?? 0)) : 0;
  const duckEnabled = clip.autoDuck === true;
  const amount = clip.autoDuckAmount ?? DEFAULT_DUCK_AMOUNT;
  const finishing = matchAudioFinishingPreset(clip);
  return (
    <View style={clipStyles.inspector}>
      <Text accessibilityRole="header" style={[clipStyles.heading, { color: colors.foreground }]}>クリップ音声</Text>
      <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 13 }}>{clip.name}</Text>
      <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 20 }}>動画・WAV書き出しに反映されます。</Text>
      <View style={[clipStyles.section, { borderColor: colors.border }]}>
        <Text accessibilityRole="header" style={labelStyle}>ワンタップ仕上げ</Text>
        <View style={clipStyles.choices}>
          {AUDIO_FINISHING_PRESETS.map(({ id, label, createPatch }) => (
            <AudioSettingButton key={id} label={`ワンタップ仕上げ ${label}`} text={label}
              selected={finishing === id} style={clipStyles.half}
              onPress={() => { onChange(createPatch()); lightImpact(); }} />
          ))}
        </View>
      </View>
      <View style={[clipStyles.section, { borderColor: colors.border }]}>
        <Text accessibilityRole="header" style={labelStyle}>フェード</Text>
        <AudioStepper label="フェードイン" value={fade(clip.audioFadeIn)} min={0} max={5} step={0.5} unit="s"
          onChange={(audioFadeIn) => onChange({ audioFadeIn })} />
        <AudioStepper label="フェードアウト" value={fade(clip.audioFadeOut)} min={0} max={5} step={0.5} unit="s"
          onChange={(audioFadeOut) => onChange({ audioFadeOut })} />
      </View>
      <VolumeEnvelopeControls clip={clip} currentPlaybackTime={currentPlaybackTime} onChange={onChange} />
      <View style={[clipStyles.section, { borderColor: colors.border }]}>
        <Text accessibilityRole="header" style={labelStyle}>3バンドEQ</Text>
        <EqResponseGraph eq={eq} />
        <View style={clipStyles.choices}>
          {EQ_PRESETS.map(({ id, label }) => {
            const preset: AudioEqSettings = AUDIO_EQ_PRESETS[id];
            return <AudioSettingButton key={id} label={`EQプリセット ${label}`} text={label}
              selected={EQ_BANDS.every(({ id }) => eq[id] === preset[id])}
              onPress={() => onChange({ audioEq: { ...preset } })} />;
          })}
        </View>
        {EQ_BANDS.map(({ id, label }) => (
          <AudioStepper key={id} label={label} value={eq[id]} min={-12} max={12} step={2} unit="dB"
            onChange={(db) => onChange({ audioEq: { ...eq, [id]: db } })} />
        ))}
      </View>
      <View style={[clipStyles.section, { borderColor: colors.border }]}>
        <View style={clipStyles.row}>
          <Text accessibilityRole="header" style={labelStyle}>自動ダッキング</Text>
          <AudioSettingButton label="自動ダッキング" text={duckEnabled ? "ON" : "OFF"} selected={duckEnabled}
            onPress={() => onChange({ autoDuck: !duckEnabled })} />
        </View>
        <View style={clipStyles.choices}>
          {[20, 50, 75].map((percent) => (
            <AudioSettingButton key={percent} label={`自動ダッキングの減衰量 ${percent}%`} text={`${percent}%`}
              selected={amount === percent} disabled={!duckEnabled} onPress={() => onChange({ autoDuckAmount: percent })} />
          ))}
        </View>
      </View>
    </View>
  );
}

const clipStyles = StyleSheet.create({
  inspector: { gap: 6, marginBottom: 20 },
  heading: { fontSize: 16, fontWeight: "700" },
  empty: { fontSize: 13, lineHeight: 20, marginBottom: 16 },
  section: { borderTopWidth: 1, paddingTop: 10, marginTop: 6, gap: 6 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 },
  label: { fontSize: 14, fontWeight: "600" },
  controls: { flexDirection: "row", alignItems: "center", gap: 6 },
  value: { minWidth: 54, textAlign: "center", fontSize: 13, fontVariant: ["tabular-nums"] },
  summary: { fontSize: 13, lineHeight: 20, fontWeight: "600", fontVariant: ["tabular-nums"] },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  half: { flexGrow: 1, flexBasis: "46%" },
  fill: { flexGrow: 1, flexBasis: 0 },
  graph: { borderWidth: 1, borderRadius: 8, overflow: "hidden" },
  pill: { position: "absolute", width: VOLUME_PILL_WIDTH, height: 20, borderRadius: 10, justifyContent: "center" },
  pillText: { fontSize: 11, fontWeight: "700", textAlign: "center", fontVariant: ["tabular-nums"] },
  graphAxis: { height: 18, marginTop: 2 },
  graphLabel: {
    position: "absolute", width: EQ_AXIS_LABEL_WIDTH, textAlign: "center",
    fontSize: 12, lineHeight: 18, fontVariant: ["tabular-nums"],
  },
  button: {
    minWidth: MIN_TOUCH_HEIGHT, minHeight: MIN_TOUCH_HEIGHT, paddingHorizontal: 10, paddingVertical: 4,
    justifyContent: "center", alignItems: "center", borderRadius: 8,
  },
});

/** Subset of the editor screen's stylesheet used by the audio tools panel. */
type AudioToolsPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  subLabel: TextStyle;
  miniChip: ViewStyle;
  effectRow: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type AudioToolsPanelProps = {
  colors: ThemeColorPalette;
  styles: AudioToolsPanelStyles;
  onApply: () => void;
  beatMarkers: BeatMarker[];
  setBeatMarkers: Dispatch<SetStateAction<BeatMarker[]>>;
  currentPlaybackTime: number;
  voiceStatus: "idle" | "starting" | "recording" | "stopping";
  audioError: string | null;
  onToggleVoiceOver: () => void;
  onExtractAudio: () => void;
  selectedClip?: TimelineClip;
  updateSelectedClip: (updates: ClipAudioSettings) => void;
  beatSource?: TimelineClip;
  silenceSource?: TimelineClip;
  /** Clips of the track holding silenceSource, for the same overlap check as the cut. */
  silenceTrackClips?: readonly TimelineClip[];
  onAddDetectedBeats: (source: TimelineClip, markers: BeatMarker[]) => number | null;
  onCutSilence: (source: TimelineClip, ranges: TimeRange[], syncAllTracks: boolean) => number | null;
  onSplitSelectedClipAtBeats?: () => number | null;
  /** Timeline tracks for the multi-track mixer card; the card is hidden unless both are given. */
  tracks?: TimelineTrack[];
  onTracksChange?: (tracks: TimelineTrack[]) => void;
};

/** Waveform analysis, manual beat markers, noise reduction, voice over and audio extraction. */
export function AudioToolsPanel({
  colors,
  styles,
  onApply,
  beatMarkers,
  setBeatMarkers,
  currentPlaybackTime,
  voiceStatus,
  audioError,
  onToggleVoiceOver,
  onExtractAudio,
  selectedClip,
  updateSelectedClip,
  beatSource,
  silenceSource,
  silenceTrackClips,
  onAddDetectedBeats,
  onCutSilence,
  onSplitSelectedClipAtBeats,
  tracks,
  onTracksChange,
}: AudioToolsPanelProps) {
  const [preset, setPreset] = useState<(typeof SILENCE_PRESETS)[number]>(SILENCE_PRESETS[1]);
  const [minSilenceDuration, setMinSilenceDuration] = useState<number>(0.4);
  const [padding, setPadding] = useState<number>(0.05);
  const [preview, setPreview] = useState<{ key: string; waveform: AudioWaveform } | null>(null);
  const [syncAllTracks, setSyncAllTracks] = useState(true);
  const [analyzing, setAnalyzing] = useState<AnalysisKind | null>(null);
  const [analysisStatus, setAnalysisStatus] = useState({ beat: "", preview: "", silence: "" });
  const [beatSplitStatus, setBeatSplitStatus] = useState("");
  const estimatedBpm = estimateBpmFromBeats(beatMarkers);
  const noiseProfile = selectedClip && matchNoiseReductionProfile(selectedClip.audioEq);
  const splitSelectedClipAtBeats = () => {
    if (!onSplitSelectedClipAtBeats) return;
    const splitCount = onSplitSelectedClipAtBeats();
    const message = splitCount === null
      ? "分割するクリップを選択してください"
      : splitCount > 0
        ? `${splitCount}箇所のビートで分割しました`
        : "選択クリップの範囲内に分割できるビートがありません";
    setBeatSplitStatus(message);
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(message);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  };
  const analysisInProgress = useRef<AnalysisKind | false>(false);
  const analysisGenRef = useRef(0);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const silenceKey = silenceSource ? silenceSourceKey(silenceSource) : null;
  const unsupportedSilenceTiming = silenceSource ? hasUnsupportedSilenceTiming(silenceSource) : false;
  // A layout effect, so no pending load can settle between the target change and the invalidation.
  useLayoutEffect(() => {
    setPreview(null);
    if (!invalidateSilenceRequest({ generation: analysisGenRef, inProgress: analysisInProgress })) return;
    setAnalyzing(null);
    setAnalysisStatus((previous) => ({ ...previous, preview: "", silence: "" }));
  }, [silenceKey]);

  const previewWaveform = preview && preview.key === silenceKey && !unsupportedSilenceTiming
    ? preview.waveform
    : null;
  // Recomputed from the cached waveform, so changing a setting never decodes the audio again.
  const silencePreview = useMemo(() => {
    if (!previewWaveform || !silenceSource) return null;
    const { trimStart, trimEnd } = sanitizeClipTiming(silenceSource);
    const ranges = detectClipSilence(previewWaveform, silenceSource, {
      threshold: preset.threshold, minSilenceDuration, padding,
    });
    const summary = summarizeSilenceCut(silenceSource, ranges, { trackClips: silenceTrackClips });
    return { waveform: previewWaveform, trimStart, trimEnd, summary };
  }, [previewWaveform, silenceSource, silenceTrackClips, preset, minSilenceDuration, padding]);
  const summary = silencePreview?.summary;
  const summaryText = !summary
    ? ""
    : summary.silenceCount > 0
      ? `検出: ${summary.silenceCount}箇所 · 短縮: -${summary.totalRemovedSec.toFixed(1)}s（${summary.originalDurationSec.toFixed(1)}s → ${summary.resultingDurationSec.toFixed(1)}s）`
      : "カット対象の無音区間はありません";
  useEffect(() => {
    if (Platform.OS === "ios" && summaryText) AccessibilityInfo.announceForAccessibility(summaryText);
  }, [summaryText]);

  const toggleSyncAllTracks = () => {
    if (!analysisInProgress.current) setSyncAllTracks((checked) => !checked);
  };

  async function analyze(kind: AnalysisKind) {
    if (analysisInProgress.current || !mountedRef.current) return;
    const report = (message: string) => {
      if (!mountedRef.current) return;
      setAnalysisStatus((previous) => ({ ...previous, [kind]: message }));
      if (Platform.OS === "ios" && message) AccessibilityInfo.announceForAccessibility(message);
    };
    const source = kind === "beat" ? beatSource : silenceSource;
    if (!source) {
      report(kind === "beat" ? "解析できる音声や動画がありません。" : "カットするクリップがありません。");
      return;
    }
    if (hasUnsupportedSilenceTiming(source)) {
      report(UNSUPPORTED_TIMING_MESSAGE);
      return;
    }

    const key = silenceSourceKey(source);
    const cached = kind === "silence" && preview?.key === key ? preview.waveform : null;
    setAnalyzing(kind);
    // Only the latest silence action keeps its message.
    if (kind !== "beat") setAnalysisStatus((previous) => ({ ...previous, preview: "", silence: "" }));
    if (!cached) report("波形を解析中…");
    await runAnalysisRequest(
      { generation: analysisGenRef, inProgress: analysisInProgress },
      kind,
      () => cached ?? loadAudioWaveform(source.sourceUri),
      {
        apply: (waveform) => {
          if (!mountedRef.current) return;
          if (!waveform) {
            report("波形を読み込めませんでした。音声を含むクリップを使用してください。");
            return;
          }
          const { trimStart, trimEnd, timelineOffset, speed } = sanitizeClipTiming(source);
          const range = { start: trimStart, end: trimEnd };
          const changedMessage = "解析中に対象クリップが変わりました。もう一度お試しください。";
          if (kind === "beat") {
            const detected = detectBeatMarkers(waveform, { range, timelineOffset, speed });
            const added = onAddDetectedBeats(source, detected);
            if (added === null) report(changedMessage);
            else if (added > 0) report(`ビートマーカーを${added}個追加しました。`);
            else if (detected.length > 0) report("検出した位置にはすでにマーカーがあります。");
            else report("ビートは検出されませんでした。");
          } else if (kind === "preview") {
            setPreview({ key, waveform });
            report("");
          } else {
            const silence = detectClipSilence(waveform, source, {
              threshold: preset.threshold, minSilenceDuration, padding,
            });
            const removed = onCutSilence(source, silence, syncAllTracks);
            if (removed === null) report(changedMessage);
            else if (removed > 0) {
              setPreview(null);
              report(`${removed}か所の無音区間をカットしました。`);
            } else report("カットできる無音区間はありませんでした。");
          }
        },
        fail: () => report("波形の解析に失敗しました。もう一度お試しください。"),
        settle: () => {
          if (mountedRef.current) setAnalyzing(null);
        },
      },
    );
  }

  const renderAnalysisAction = (kind: AnalysisKind, label: string, testID?: string) => {
    // The cut is the section's primary action: filled when it can run, outlined like the rest when not.
    const primary = kind === "silence";
    const disabled = analyzing !== null || (kind !== "beat" && unsupportedSilenceTiming);
    const filled = primary && !disabled;
    return (
      <>
        <Pressable
          testID={testID}
          accessibilityRole="button"
          accessibilityState={{ disabled, busy: analyzing === kind }}
          aria-busy={analyzing === kind}
          disabled={disabled}
          onPress={() => void analyze(kind)}
          style={({ pressed }) => [
            styles.effectRow,
            {
              minHeight: MIN_TOUCH_HEIGHT,
              justifyContent: "center",
              borderColor: disabled || kind === "preview" ? colors.border : colors.primary,
              backgroundColor: filled ? colors.primary : pressed ? colors.border : colors.surface,
              opacity: filled && pressed ? 0.85 : 1,
            },
          ]}
        >
          <Text style={{
            color: filled ? readableTextOn(colors.primary) : primary ? colors.muted : colors.foreground,
            fontSize: 14,
            fontWeight: "700",
            textAlign: "center",
          }}>
            {label}
          </Text>
        </Pressable>
        <View
          collapsable={false}
          accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
          aria-live={Platform.OS === "web" ? "polite" : undefined}
        >
          {!!analysisStatus[kind] && (
            <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20, marginTop: 8 }}>
              {analysisStatus[kind]}
            </Text>
          )}
        </View>
      </>
    );
  };

  const renderSecondsChoice = (
    title: string,
    options: typeof MIN_SILENCE_OPTIONS | typeof SILENCE_PADDING_OPTIONS,
    value: number,
    onSelect: (seconds: number) => void,
  ) => (
    <>
      <Text style={{ color: colors.foreground, fontSize: 13 }}>{title}</Text>
      <View style={clipStyles.choices}>
        {options.map(({ seconds, text, testID }) => (
          <AudioSettingButton key={testID} testID={testID} text={text} label={`${title} ${text}`}
            selected={value === seconds} disabled={analyzing !== null} style={clipStyles.fill}
            onPress={() => onSelect(seconds)} />
        ))}
      </View>
    </>
  );

  const recordingPending = voiceStatus === "starting" || voiceStatus === "stopping";
  const voiceLabel = {
    idle: "録音を開始",
    starting: "録音の準備中…",
    recording: "録音を停止",
    stopping: "録音を保存中…",
  }[voiceStatus];

  useEffect(() => {
    if (Platform.OS === "ios" && audioError) AccessibilityInfo.announceForAccessibility(audioError);
  }, [audioError]);

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }} nestedScrollEnabled showsVerticalScrollIndicator={false}>
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>音声ツール</Text>
        {tracks && onTracksChange && <AudioMixerPanel colors={colors} tracks={tracks} onTracksChange={onTracksChange} />}
        <ClipAudioControls clip={selectedClip} currentPlaybackTime={currentPlaybackTime} onChange={updateSelectedClip} />

        {/* Beat Markers */}
        <Text accessibilityRole="header" style={[styles.subLabel, { color: colors.foreground }]}>ビートマーカー</Text>
        {renderAnalysisAction("beat", "波形でビート自動検出")}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setBeatMarkers((prev) => [...prev, { time: currentPlaybackTime }]);
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
          }}
          style={({ pressed }) => [
            styles.applyBtn,
            { minHeight: MIN_TOUCH_HEIGHT, backgroundColor: pressed ? colors.border : colors.surface },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: colors.foreground }]}>ビートをタップ ({beatMarkers.length})</Text>
        </Pressable>

        {beatMarkers.length > 0 && (
          <View style={{ marginTop: 8, marginBottom: 12 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  マーカー: {beatMarkers.length}個
                </Text>
                {estimatedBpm !== null && (
                  <View
                    testID="beat-bpm-badge"
                    style={[styles.miniChip, { backgroundColor: colors.warning, paddingHorizontal: 8, paddingVertical: 2 }]}
                  >
                    <Text style={{ color: colors.background, fontSize: 12, fontWeight: "700" }}>
                      約 {estimatedBpm} BPM
                    </Text>
                  </View>
                )}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="ビートマーカーをすべて削除"
                onPress={() => setBeatMarkers([])}
                style={({ pressed }) => ({
                  minHeight: MIN_TOUCH_HEIGHT,
                  minWidth: MIN_TOUCH_HEIGHT,
                  justifyContent: "center",
                  backgroundColor: pressed ? colors.border : undefined,
                })}
              >
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>全削除</Text>
              </Pressable>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <View style={{ flexDirection: "row", gap: 4 }}>
                {[...beatMarkers].sort((a, b) => a.time - b.time).map((bm, i) => (
                  <View key={i} style={[styles.miniChip, { backgroundColor: colors.warning }]}>
                    <Text style={{ color: colors.background, fontSize: 12, fontWeight: "600" }}>{bm.time.toFixed(1)}s</Text>
                  </View>
                ))}
              </View>
            </ScrollView>
            {onSplitSelectedClipAtBeats && (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="選択クリップをビートで自動分割"
                  onPress={splitSelectedClipAtBeats}
                  style={({ pressed }) => [
                    styles.effectRow,
                    {
                      minHeight: MIN_TOUCH_HEIGHT,
                      justifyContent: "center",
                      marginTop: 8,
                      borderColor: colors.primary,
                      backgroundColor: pressed ? colors.border : colors.surface,
                    },
                  ]}
                >
                  <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", textAlign: "center" }}>
                    選択クリップをビートで自動分割
                  </Text>
                </Pressable>
                <View
                  collapsable={false}
                  accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
                  aria-live={Platform.OS === "web" ? "polite" : undefined}
                >
                  {!!beatSplitStatus && (
                    <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20, marginTop: 6 }}>
                      {beatSplitStatus}
                    </Text>
                  )}
                </View>
              </>
            )}
          </View>
        )}

        <View style={{ marginTop: 16, marginBottom: 16, gap: 8 }}>
          <Text accessibilityRole="header" style={[styles.subLabel, { color: colors.foreground, marginBottom: 0 }]}>無音カット</Text>
          <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}>
            {silenceSource ? `対象：${silenceSource.name}` : "対象クリップがありません"}
          </Text>
          {unsupportedSilenceTiming && (
            <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}>{UNSUPPORTED_TIMING_MESSAGE}</Text>
          )}
          <Text style={{ color: colors.foreground, fontSize: 13 }}>無音の検出感度</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {SILENCE_PRESETS.map((option) => (
              <Pressable
                key={option.label}
                accessibilityRole="button"
                accessibilityLabel={`無音の検出感度 ${option.label}`}
                accessibilityState={{ selected: preset === option, disabled: analyzing !== null }}
                aria-pressed={Platform.OS === "web" ? preset === option : undefined}
                disabled={analyzing !== null}
                onPress={() => setPreset(option)}
                style={({ pressed }) => [
                  styles.effectRow,
                  {
                    flex: 1,
                    minHeight: MIN_TOUCH_HEIGHT,
                    padding: 6,
                    justifyContent: "center",
                    borderColor: preset === option ? colors.primary : colors.border,
                    backgroundColor: pressed
                      ? colors.border
                      : preset === option ? blendOver(colors.surface, colors.primary, 0.16) : colors.surface,
                  },
                ]}
              >
                <Text style={{
                  color: colors.foreground,
                  fontSize: 14,
                  fontWeight: preset === option ? "700" : "500",
                }}>
                  {option.label}
                </Text>
              </Pressable>
            ))}
          </View>
          {renderSecondsChoice("最小無音長", MIN_SILENCE_OPTIONS, minSilenceDuration, setMinSilenceDuration)}
          {renderSecondsChoice("前後余白", SILENCE_PADDING_OPTIONS, padding, setPadding)}
          {renderAnalysisAction("preview", "無音区間をプレビュー", "silence-preview-btn")}
          {silencePreview && (
            <SilencePreviewPlot
              waveform={silencePreview.waveform}
              trimStart={silencePreview.trimStart}
              trimEnd={silencePreview.trimEnd}
              removed={silencePreview.summary.removedSourceRanges}
            />
          )}
          <View
            collapsable={false}
            accessibilityLiveRegion={Platform.OS === "android" ? "polite" : undefined}
            aria-live={Platform.OS === "web" ? "polite" : undefined}
          >
            {!!summaryText && (
              <Text testID="silence-preview-summary" style={[clipStyles.summary, { color: colors.foreground }]}>
                {summaryText}
              </Text>
            )}
          </View>
          <Pressable
            accessibilityRole="switch"
            accessibilityLabel="他トラック・字幕・マーカーも連動"
            accessibilityState={{ checked: syncAllTracks, disabled: analyzing !== null }}
            aria-checked={syncAllTracks}
            disabled={analyzing !== null}
            onPress={toggleSyncAllTracks}
            // On web, Pressable handles Space for buttons but not for switches.
            {...(Platform.OS === "web" ? ({
              onKeyDown: (event: { key: string; repeat: boolean; preventDefault: () => void }) => {
                if (event.key !== " ") return;
                event.preventDefault();
                if (!event.repeat) toggleSyncAllTracks();
              },
            } as object) : {})}
            style={({ pressed }) => [
              styles.effectRow,
              {
                minHeight: MIN_TOUCH_HEIGHT,
                gap: 12,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.border : colors.surface,
                opacity: analyzing !== null ? 0.5 : 1,
              },
            ]}
          >
            <Text style={{ flex: 1, color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
              他トラック・字幕・マーカーも連動
            </Text>
            <View
              style={{
                width: 38,
                height: 22,
                borderRadius: 11,
                borderWidth: 1,
                borderColor: syncAllTracks ? colors.primary : colors.foreground,
                backgroundColor: syncAllTracks ? colors.primary : colors.surface,
                justifyContent: "center",
                alignItems: syncAllTracks ? "flex-end" : "flex-start",
                paddingHorizontal: 3,
              }}
            >
              <View style={{
                width: 14, height: 14, borderRadius: 7,
                backgroundColor: syncAllTracks ? colors.background : colors.foreground,
              }} />
            </View>
          </Pressable>
          {renderAnalysisAction("silence", summary && summary.silenceCount > 0
            ? `検出した${summary.silenceCount}箇所を一括カット`
            : "無音区間を自動カット")}
        </View>

        {/* Noise Reduction */}
        <View style={{ marginTop: 8, marginBottom: 16, gap: 8 }}>
          <Text accessibilityRole="header" style={[styles.subLabel, { color: colors.foreground, marginBottom: 0 }]}>
            ノイズリダクション
          </Text>
          <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 20 }}>
            環境音・風切り音・ヒスノイズをEQで軽減（動画・WAV書き出し反映）
          </Text>
          {selectedClip ? (
            <View style={clipStyles.choices}>
              {AUDIO_NOISE_REDUCTION_PROFILES.map((profile) => (
                <AudioSettingButton key={profile.id} label={`ノイズリダクション ${profile.label}`} text={profile.label}
                  selected={noiseProfile === profile.id} style={clipStyles.fill}
                  onPress={() => { updateSelectedClip({ audioEq: { ...profile.eq } }); lightImpact(); }} />
              ))}
            </View>
          ) : (
            <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}>
              ノイズを軽減するクリップを選択してください。
            </Text>
          )}
        </View>

        {/* Voice Over */}
        <Text style={[styles.subLabel, { color: colors.muted, marginTop: 8 }]}>ボイスオーバー</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: recordingPending, busy: recordingPending }}
          disabled={recordingPending}
          onPress={onToggleVoiceOver}
          style={({ pressed }) => [
            styles.effectRow,
            { borderColor: colors.border, marginBottom: 6, minHeight: 44 },
            pressed && { opacity: 0.7 },
          ]}
        >
          <IconSymbol name="mic" size={20} color={voiceStatus === "recording" ? colors.error : colors.foreground} />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>{voiceLabel}</Text>
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              {voiceStatus === "recording" ? "録音中" : "録音した音声をトラックに追加"}
            </Text>
          </View>
        </Pressable>

        {/* Audio extraction */}
        <Pressable
          accessibilityRole="button"
          onPress={onExtractAudio}
          style={({ pressed }) => [
            styles.effectRow,
            { borderColor: colors.border, marginBottom: 12, minHeight: 44 },
            pressed && { opacity: 0.7 },
          ]}
        >
          <IconSymbol name="waveform.and.magnifyingglass" size={20} color={colors.muted} />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>音声を抽出</Text>
            <Text style={{ color: colors.muted, fontSize: 11 }}>動画から音声だけを分離</Text>
          </View>
        </Pressable>
        {audioError && (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion={Platform.OS === "android" ? "assertive" : undefined}
            style={{ color: colors.foreground, fontSize: 14, lineHeight: 21, marginBottom: 12 }}
          >
            {audioError}
          </Text>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="音声設定を適用"
          onPress={onApply}
          style={({ pressed }) => [
            styles.applyBtn,
            { minHeight: MIN_TOUCH_HEIGHT, backgroundColor: colors.primary },
            pressed && { opacity: 0.9 },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
