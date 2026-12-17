import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Circle, Line, Path, Rect } from "react-native-svg";

import { gradingStyles, StepperRow } from "@/components/editor/grading-primitives";
import { usePlotGesture, WEB_PLOT_STYLE } from "@/components/editor/use-plot-gesture";
import type { ThemeColorPalette } from "@/constants/theme";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import {
  compileToneCurve,
  CURVE_POINT_GAP,
  defaultCurvePoints,
  findCurvePointNearX,
  isIdentityCurve,
  MAX_CURVE_POINTS,
  moveCurvePoint,
  removeCurvePoint,
  sanitizeToneCurves,
  suggestCurvePoint,
  TONE_CURVE_CHANNELS,
  TONE_CURVE_PRESETS,
  upsertCurvePoint,
  type ToneCurveAdjustments,
  type ToneCurveChannel,
  type ToneCurvePoint,
} from "@/lib/engine/tone-curves";

const PLOT_PAD = 14;
/** Half of the 44pt touch target around a point or the curve. */
const GRAB_RADIUS = 22;
const CURVE_SAMPLES = 96;

type ToneCurveEditorProps = {
  colors: ThemeColorPalette;
  curves?: ToneCurveAdjustments;
  onChange: (next: ToneCurveAdjustments | undefined) => void;
  /** True while a point is held, so the surrounding ScrollView can stop scrolling. */
  onInteractionChange?: (active: boolean) => void;
};

type Drag = { base: ToneCurvePoint[]; next: ToneCurvePoint[]; index: number; dirty: boolean; previousSelected: number };

const samePoints = (a: readonly ToneCurvePoint[], b: readonly ToneCurvePoint[]) =>
  a.length === b.length && a.every((point, i) => point.x === b[i].x && point.y === b[i].y);

const percent = (value: number) => Math.round(value * 100);

export function ToneCurveEditor({ colors, curves, onChange, onInteractionChange }: ToneCurveEditorProps) {
  const [channel, setChannel] = useState<ToneCurveChannel>("rgb");
  const [selected, setSelected] = useState(0);
  const [size, setSize] = useState(0);
  const [dragPoints, setDragPoints] = useState<ToneCurvePoint[] | null>(null);
  // Points sitting on the diagonal change no pixel and are not persisted, but stay editable here.
  const [identityDrafts, setIdentityDrafts] = useState<ToneCurveAdjustments>({});
  const drag = useRef<Drag | null>(null);
  const safe = useMemo(() => sanitizeToneCurves(curves), [curves]);

  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const activeSurface = blendOver(colors.surface, colors.primary, 0.14);
  const meta = TONE_CURVE_CHANNELS.find((entry) => entry.id === channel) ?? TONE_CURVE_CHANNELS[0];
  const channelColor = (swatchHex: string | null) =>
    swatchHex ? readableAccentOn(colors.background, swatchHex, 3) : colors.foreground;
  const curveColor = channelColor(meta.swatchHex);

  const draft = identityDrafts[channel];
  const committed = safe?.[channel] ?? (draft && isIdentityCurve(draft) ? draft : defaultCurvePoints());
  const points = dragPoints ?? committed;
  const index = Math.min(Math.max(0, selected), points.length - 1);
  const point = points[index];
  const isEndpoint = index === 0 || index === points.length - 1;
  const suggestion = suggestCurvePoint(points);

  const plot = Math.max(1, size - PLOT_PAD * 2);
  const toPx = (x: number) => PLOT_PAD + x * plot;
  const toPy = (y: number) => PLOT_PAD + (1 - y) * plot;
  const fromPx = (px: number) => Math.max(0, Math.min(1, (px - PLOT_PAD) / plot));
  const fromPy = (py: number) => Math.max(0, Math.min(1, 1 - (py - PLOT_PAD) / plot));

  const path = useMemo(() => {
    const evaluate = compileToneCurve(points);
    return Array.from({ length: CURVE_SAMPLES + 1 }, (_, i) => {
      const x = i / CURVE_SAMPLES;
      return `${i === 0 ? "M" : "L"} ${(PLOT_PAD + x * plot).toFixed(2)} ${(PLOT_PAD + (1 - evaluate(x)) * plot).toFixed(2)}`;
    }).join(" ");
  }, [points, plot]);

  const commit = (next: ToneCurvePoint[]) => {
    setIdentityDrafts((prev) => ({ ...prev, [channel]: next }));
    onChange(sanitizeToneCurves({ ...safe, [channel]: next }));
  };

  const endDrag = () => {
    drag.current = null;
    setDragPoints(null);
    onInteractionChange?.(false);
  };
  useEffect(() => () => onInteractionChange?.(false), [onInteractionChange]);

  const startDrag = (base: ToneCurvePoint[], at: number, added: boolean) => {
    drag.current = { base, next: base, index: at, dirty: added, previousSelected: index };
    setSelected(at);
    setDragPoints(base);
    onInteractionChange?.(true);
    return true;
  };

  const responder = usePlotGesture({
    sessionKey: `${channel}:${size}`,
    onGrab: (px, py) => {
      let nearest = -1;
      let nearestDistance = GRAB_RADIUS;
      committed.forEach((entry, i) => {
        const distance = Math.hypot(px - toPx(entry.x), py - toPy(entry.y));
        if (distance <= nearestDistance) {
          nearest = i;
          nearestDistance = distance;
        }
      });
      if (nearest >= 0) return startDrag(committed, nearest, false);
      // Pressing the line itself adds a point there and drags it straight away.
      const x = fromPx(px);
      const y = compileToneCurve(committed)(x);
      if (Math.abs(py - toPy(y)) > GRAB_RADIUS) return false;
      const next = upsertCurvePoint(committed, { x, y });
      if (next === committed || next.length === committed.length) return false;
      return startDrag(next, findCurvePointNearX(next, x), true);
    },
    onDrag: (dx, dy) => {
      const current = drag.current;
      if (!current) return;
      const origin = current.base[current.index];
      current.next = moveCurvePoint(current.base, current.index, origin.x + dx / plot, origin.y - dy / plot);
      current.dirty = true;
      setDragPoints(current.next);
    },
    onDrop: () => {
      const current = drag.current;
      endDrag();
      if (current?.dirty) commit(current.next);
    },
    onCancel: () => {
      if (drag.current) setSelected(drag.current.previousSelected);
      endDrag();
    },
    onTap: (px, py) => {
      const x = fromPx(px);
      const next = upsertCurvePoint(committed, { x, y: fromPy(py) });
      if (next === committed) return;
      setSelected(findCurvePointNearX(next, x));
      commit(next);
    },
  });

  const movePoint = (x: number, y: number) => commit(moveCurvePoint(points, index, x, y));

  const addPoint = () => {
    if (!suggestion) return;
    const next = upsertCurvePoint(points, suggestion);
    setSelected(findCurvePointNearX(next, suggestion.x));
    commit(next);
  };

  const deletePoint = () => {
    const next = removeCurvePoint(points, index);
    if (next === points) return;
    setSelected(index - 1);
    commit(next);
  };

  const resetChannel = () => {
    setSelected(0);
    setIdentityDrafts((prev) => ({ ...prev, [channel]: undefined }));
    onChange(sanitizeToneCurves({ ...safe, [channel]: undefined }));
  };

  const resetAll = () => {
    setSelected(0);
    setIdentityDrafts({});
    onChange(undefined);
  };

  const channelDirty = safe?.[channel] !== undefined || points.length > 2;
  const anyDirty = safe !== undefined || channelDirty;

  const actionButton = (label: string, accessibilityLabel: string, disabled: boolean, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        gradingStyles.resetButton,
        { borderColor: colors.border, backgroundColor: colors.background, opacity: disabled ? 0.4 : pressed ? 0.7 : 1 },
      ]}
    >
      <Text style={[gradingStyles.resetText, { color: colors.foreground }]}>{label}</Text>
    </Pressable>
  );

  return (
    <>
      <View style={styles.channels} accessibilityRole="tablist">
        {TONE_CURVE_CHANNELS.map((entry) => {
          const active = entry.id === channel;
          const modified = safe?.[entry.id] !== undefined;
          return (
            <Pressable
              key={entry.id}
              accessibilityRole="tab"
              accessibilityLabel={`${entry.label}カーブ${modified ? "（調整中）" : ""}`}
              accessibilityState={{ selected: active }}
              onPress={() => {
                setChannel(entry.id);
                setSelected(0);
              }}
              style={({ pressed }) => [
                styles.channel,
                {
                  borderColor: active ? colors.primary : colors.border,
                  borderWidth: active ? 2 : 1,
                  backgroundColor: active ? activeSurface : colors.surface,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
            >
              <View style={[styles.swatch, { backgroundColor: channelColor(entry.swatchHex) }]} />
              <Text style={{ color: active ? accent : colors.foreground, fontSize: 12, fontWeight: active ? "700" : "500" }}>
                {entry.shortLabel}
              </Text>
              {modified && <View style={[styles.activeDot, { backgroundColor: accent }]} />}
            </Pressable>
          );
        })}
      </View>

      <View
        {...responder.panHandlers}
        accessible
        accessibilityRole="image"
        accessibilityLabel={`${meta.label}のトーンカーブ、ポイント${points.length}個`}
        accessibilityHint="下の入力と出力のボタンでも調整できます"
        onLayout={(event) => setSize(Math.floor(event.nativeEvent.layout.width))}
        style={[styles.graph, WEB_PLOT_STYLE]}
      >
        {size > 0 && (
          <View pointerEvents="none">
            <Svg width={size} height={size}>
              <Rect x={PLOT_PAD} y={PLOT_PAD} width={plot} height={plot} fill={colors.background} stroke={colors.border} />
              {[0.25, 0.5, 0.75].map((t) => (
                <Line key={`v${t}`} x1={toPx(t)} y1={toPy(0)} x2={toPx(t)} y2={toPy(1)} stroke={colors.border} />
              ))}
              {[0.25, 0.5, 0.75].map((t) => (
                <Line key={`h${t}`} x1={toPx(0)} y1={toPy(t)} x2={toPx(1)} y2={toPy(t)} stroke={colors.border} />
              ))}
              <Line x1={toPx(0)} y1={toPy(0)} x2={toPx(1)} y2={toPy(1)} stroke={colors.muted} strokeOpacity={0.7} strokeDasharray="4 4" />
              <Path d={path} fill="none" stroke={curveColor} strokeWidth={2.5} />
              {points.map((entry, i) => (
                <Circle
                  key={i}
                  cx={toPx(entry.x)}
                  cy={toPy(entry.y)}
                  r={i === index ? 8 : 6}
                  fill={i === index ? curveColor : colors.background}
                  stroke={i === index ? colors.foreground : curveColor}
                  strokeWidth={2.5}
                />
              ))}
            </Svg>
          </View>
        )}
      </View>
      <Text style={[styles.hint, { color: colors.muted }]}>
        横が入力、縦が出力です。点や線はドラッグで調整、余白はタップで点を追加します。
      </Text>

      <View style={styles.readoutRow}>
        <Text style={[gradingStyles.stepperLabel, styles.tabular, { color: colors.foreground }]}>
          ポイント {index + 1} / {points.length}
        </Text>
        <Text style={[gradingStyles.stepperValue, { color: accent }]}>
          入力 {percent(point.x)}　出力 {percent(point.y)}
        </Text>
      </View>
      <View style={gradingStyles.resetRow}>
        {actionButton("前の点", "前のポイントを選択", index === 0, () => setSelected(index - 1))}
        {actionButton("次の点", "次のポイントを選択", index === points.length - 1, () => setSelected(index + 1))}
        {actionButton("点を追加", "ポイントを追加", !suggestion, addPoint)}
        {actionButton("点を削除", "選択中のポイントを削除", isEndpoint, deletePoint)}
      </View>
      {points.length >= MAX_CURVE_POINTS && (
        <Text accessibilityLiveRegion="polite" style={[styles.hint, { color: colors.muted }]}>
          ポイントは最大{MAX_CURVE_POINTS}個です。
        </Text>
      )}

      <StepperRow
        label="入力"
        value={percent(point.x)}
        display={isEndpoint ? `${percent(point.x)}（端点は固定）` : `${percent(point.x)}`}
        min={0}
        max={100}
        step={1}
        canDecrease={!isEndpoint && point.x - (points[index - 1].x + CURVE_POINT_GAP) > 1e-6}
        canIncrease={!isEndpoint && points[index + 1].x - CURVE_POINT_GAP - point.x > 1e-6}
        colors={colors}
        accent={accent}
        labelBase="選択点の"
        onChange={(next) => movePoint(next / 100, point.y)}
      />
      <StepperRow
        label="出力"
        value={percent(point.y)}
        display={`${percent(point.y)}`}
        min={0}
        max={100}
        step={1}
        colors={colors}
        accent={accent}
        labelBase="選択点の"
        onChange={(next) => movePoint(point.x, next / 100)}
      />

      <View style={styles.presets} accessibilityRole="radiogroup" accessibilityLabel="カーブプリセット">
        {TONE_CURVE_PRESETS.map((preset) => {
          const checked = samePoints(points, preset.points);
          return (
            <Pressable
              key={preset.id}
              accessibilityRole="radio"
              accessibilityLabel={preset.label}
              accessibilityState={{ checked }}
              onPress={() => {
                setSelected(0);
                commit(preset.points.map((entry) => ({ ...entry })));
              }}
              style={({ pressed }) => [
                styles.preset,
                {
                  borderColor: checked ? colors.primary : colors.border,
                  borderWidth: checked ? 2 : 1,
                  backgroundColor: checked ? activeSurface : colors.surface,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
            >
              <Text style={{ color: checked ? accent : colors.foreground, fontSize: 12, fontWeight: checked ? "700" : "500" }}>
                {preset.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={gradingStyles.resetRow}>
        {actionButton("チャンネルをリセット", "選択中のチャンネルをリセット", !channelDirty, resetChannel)}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="すべてのトーンカーブをリセット"
          accessibilityState={{ disabled: !anyDirty }}
          disabled={!anyDirty}
          onPress={resetAll}
          style={({ pressed }) => [
            gradingStyles.resetButton,
            { borderColor: colors.error, backgroundColor: anyDirty ? colors.error : colors.background, opacity: anyDirty ? (pressed ? 0.8 : 1) : 0.4 },
          ]}
        >
          <Text style={[gradingStyles.resetText, { color: anyDirty ? readableTextOn(colors.error) : colors.foreground }]}>
            すべてリセット
          </Text>
        </Pressable>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  channels: { flexDirection: "row", gap: 6 },
  channel: {
    flex: 1,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    borderRadius: 8,
  },
  swatch: { width: 10, height: 10, borderRadius: 5 },
  activeDot: { width: 6, height: 6, borderRadius: 3 },
  graph: { width: "100%", maxWidth: 320, aspectRatio: 1, alignSelf: "center" },
  hint: { fontSize: 12, lineHeight: 18 },
  readoutRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 4 },
  tabular: { fontVariant: ["tabular-nums"] },
  presets: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  preset: { minHeight: 44, minWidth: 44, justifyContent: "center", paddingHorizontal: 10, borderRadius: 8 },
});
