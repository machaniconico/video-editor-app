import { useLayoutEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import * as Haptics from "expo-haptics";
import Svg, { Circle, Line, Path, Polygon } from "react-native-svg";

import type { ThemeColorPalette } from "@/constants/theme";
import { usePlotGesture, WEB_PLOT_STYLE } from "@/components/editor/use-plot-gesture";
import {
  findCollidingClipKeyframe, findNearestHandle, isClipKeyframeDragCurrent, isWithinClipDuration, moveClipKeyframe, pixelToTimeValue, sampleKeyframeCurve,
  timeValueToPixel, type ClipKeyframeDragTarget,
} from "@/lib/direct-keyframe-edit";
import { readableAccentOn } from "@/lib/editor-layout";
import { KEYFRAME_PROPERTY_LABELS, type Keyframe, type KeyframeProperty } from "@/lib/keyframes";

// Fixed dark well, matching the video scopes, so the curve reads the same in both themes.
const WELL = "#0B0E14";
const GRID = "rgba(255,255,255,0.12)";
const AXIS_TEXT = "#8B93A7";
const PLAYHEAD = "#F2F4F8";
const LANE_HEIGHT = 108;
const PAD_X = 14;
const PAD_Y = 14;
const GUTTER = 38;
const PILL_WIDTH = 108;

type LaneDrag = ClipKeyframeDragTarget & {
  origin: { x: number; y: number };
  moved: boolean;
  draft: Keyframe[];
};

function diamond(x: number, y: number, r: number): string {
  return `${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}`;
}

type KeyframeTimelineLaneProps = {
  colors: ThemeColorPalette;
  /** Clip being edited; a press that outlives a clip switch is dropped. */
  clipId?: string;
  property: KeyframeProperty;
  /** Every keyframe of the clip; only `property` is drawn, the rest pass through a commit untouched. */
  keyframes: Keyframe[];
  /** Clip length in timeline seconds. */
  duration: number;
  /** Clip-local playhead seconds. */
  playhead: number;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onAdd: (time: number, value: number) => void;
  onCommit: (keyframes: Keyframe[]) => void;
};

/** Value-over-time lane: tap to add a keyframe, drag a diamond to retime / revalue it. One commit per gesture. */
export function KeyframeTimelineLane({
  colors, clipId, property, keyframes, duration, playhead, selectedId, onSelect, onAdd, onCommit,
}: KeyframeTimelineLaneProps) {
  const config = KEYFRAME_PROPERTY_LABELS[property];
  const [width, setWidth] = useState(260);
  const [drag, setDrag] = useState<LaneDrag | null>(null);
  const session = useRef<LaneDrag | null>(null);
  const isCurrent = (target: ClipKeyframeDragTarget) =>
    isClipKeyframeDragCurrent(target, keyframes, property, duration);
  const active = drag && isCurrent(drag) ? drag : null;
  const cancelDrag = () => {
    session.current = null;
    setDrag(null);
  };
  // Forget the drag for good, so switching the property back cannot revive it.
  useLayoutEffect(() => {
    session.current = null;
    setDrag(null);
  }, [property, duration, keyframes]);
  const accent = readableAccentOn(WELL, colors.primary);
  const bounds = { width, height: LANE_HEIGHT, padX: PAD_X, padY: PAD_Y };
  const toPixel = (time: number, value: number) =>
    timeValueToPixel(time, value, duration, config.min, config.max, bounds);
  const fromPixel = (px: number, py: number) =>
    pixelToTimeValue(px, py, duration, config.min, config.max, bounds);
  const ofProperty = (list: readonly Keyframe[]) => list.filter((kf) => kf.property === property);
  // Keyframes past the end (left over after a trim) still shape the curve but have no handle.
  const inLane = (kf: Keyframe) => isWithinClipDuration(kf.time, duration);

  const shown = ofProperty(active ? active.draft : keyframes);
  const visible = shown.filter(inLane);
  const curve = sampleKeyframeCurve(shown, duration, config.defaultValue)
    .map(({ time, value }, i) => {
      const point = toPixel(time, value);
      return `${i ? "L" : "M"}${point.x} ${point.y}`;
    }).join(" ");
  const grabbed = active ? shown.find((kf) => kf.id === active.id) : undefined;
  const held = grabbed ? toPixel(grabbed.time, grabbed.value) : null;
  const playheadX = duration > 0 && playhead >= 0 && playhead <= duration ? toPixel(playhead, config.min).x : null;
  const gridValues = [config.max, (config.min + config.max) / 2, config.min];

  const responder = usePlotGesture({
    sessionKey: JSON.stringify([clipId ?? null, property, duration, width]),
    onGrab: (px, py) => {
      const handles = ofProperty(keyframes).filter(inLane)
        .map((kf) => ({ ...toPixel(kf.time, kf.value), item: kf }));
      const hit = findNearestHandle(px, py, handles);
      if (!hit) return false;
      const { x, y } = handles[hit.index];
      session.current = {
        source: keyframes, id: hit.item.id, property, duration, origin: { x, y }, moved: false, draft: keyframes,
      };
      setDrag(session.current);
      onSelect(hit.item.id);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      return true;
    },
    onDrag: (dx, dy) => {
      const current = session.current;
      if (!current || !isCurrent(current)) return;
      const { time, value } = fromPixel(current.origin.x + dx, current.origin.y + dy);
      session.current = {
        ...current, moved: true,
        draft: moveClipKeyframe(keyframes, current.id, time, value, duration, config.min, config.max),
      };
      setDrag(session.current);
    },
    onDrop: () => {
      const current = session.current;
      cancelDrag();
      if (!current?.moved || !isCurrent(current)) return;
      onCommit(current.draft);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    },
    onCancel: cancelDrag,
    onTap: (px, py) => {
      if (!(duration > 0)) return;
      const picked = fromPixel(px, py);
      const time = Math.min(duration, Math.round(picked.time * 100) / 100);
      const value = Math.round(picked.value) + 0;
      // A point already at this time is edited in place: two at one time would hide the tapped value.
      const colliding = findCollidingClipKeyframe(keyframes, property, time, duration);
      if (!colliding) {
        onAdd(time, value);
        return;
      }
      onSelect(colliding.id);
      onCommit(moveClipKeyframe(keyframes, colliding.id, time, value, duration, config.min, config.max));
    },
  });

  return (
    <View style={styles.section}>
      <Text style={[styles.title, { color: colors.foreground }]}>{config.label}のタイムライン</Text>
      <View style={[styles.well, { borderColor: colors.border }]}>
        <View style={styles.gutter} pointerEvents="none">
          {gridValues.map((value) => (
            <Text key={value} numberOfLines={1} style={[styles.axisText, styles.gutterLabel, { top: toPixel(0, value).y - 7 }]}>
              {value}{config.unit}
            </Text>
          ))}
        </View>
        <View
          testID="keyframe-timeline-lane"
          accessible
          accessibilityRole="image"
          accessibilityLabel={`${config.label}のキーフレームタイムライン。キーフレーム${shown.length}件`}
          {...responder.panHandlers}
          onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
          style={[styles.plot, WEB_PLOT_STYLE]}
        >
          <View pointerEvents="none">
            <Svg width={width} height={LANE_HEIGHT}>
              {gridValues.map((value) => {
                const y = toPixel(0, value).y;
                return <Line key={value} x1={0} x2={width} y1={y} y2={y} stroke={GRID} strokeWidth={1} />;
              })}
              <Path d={curve} fill="none" stroke={accent} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              {playheadX !== null && (
                <Line x1={playheadX} x2={playheadX} y1={0} y2={LANE_HEIGHT} stroke={PLAYHEAD} strokeWidth={1} />
              )}
              {held && <Circle cx={held.x} cy={held.y} r={16} fill={accent} fillOpacity={0.25} />}
              {visible.map((kf) => {
                const { x, y } = toPixel(kf.time, kf.value);
                const selected = kf.id === (active?.id ?? selectedId);
                return (
                  <Polygon key={kf.id} points={diamond(x, y, selected ? 9 : 7)}
                    fill={selected ? accent : WELL} stroke={selected ? PLAYHEAD : accent} strokeWidth={2} />
                );
              })}
            </Svg>
            {grabbed && held && (
              <View style={[styles.pill, {
                left: Math.max(4, Math.min(width - PILL_WIDTH - 4, held.x - PILL_WIDTH / 2)),
                // Opposite side of the finger, so it never covers the readout.
                top: held.y < LANE_HEIGHT / 2 ? LANE_HEIGHT - 24 : 4,
              }]}>
                <Text style={styles.pillText}>{grabbed.time.toFixed(2)}s · {grabbed.value}{config.unit}</Text>
              </View>
            )}
          </View>
        </View>
      </View>
      <View style={styles.axisRow}>
        <Text style={[styles.hint, { color: colors.muted }]}>タップで追加・◆をドラッグで移動</Text>
        <Text style={[styles.hint, styles.tabular, { color: colors.muted }]}>0–{duration.toFixed(1)}s</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginTop: 14 },
  title: { fontSize: 13, fontWeight: "600", marginBottom: 6 },
  well: { flexDirection: "row", backgroundColor: WELL, borderWidth: 1, borderRadius: 12, overflow: "hidden" },
  gutter: { width: GUTTER, height: LANE_HEIGHT },
  gutterLabel: { position: "absolute", left: 0, right: 0, textAlign: "right", lineHeight: 14 },
  axisText: { color: AXIS_TEXT, fontSize: 10, fontVariant: ["tabular-nums"] },
  plot: { flex: 1, height: LANE_HEIGHT },
  pill: {
    position: "absolute", width: PILL_WIDTH, height: 20, borderRadius: 10,
    justifyContent: "center", backgroundColor: PLAYHEAD,
  },
  pillText: { color: WELL, fontSize: 11, fontWeight: "700", textAlign: "center", fontVariant: ["tabular-nums"] },
  axisRow: { flexDirection: "row", justifyContent: "space-between", gap: 8, marginTop: 4 },
  hint: { fontSize: 11, flexShrink: 1 },
  tabular: { fontVariant: ["tabular-nums"] },
});
