import { useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import {
  Text, View, Pressable, ScrollView, Platform, StyleSheet, PanResponder,
  type GestureResponderEvent, type TextStyle, type ViewStyle,
} from "react-native";
import * as Haptics from "expo-haptics";
import Svg, { Circle, Line, Path, Polyline } from "react-native-svg";

import type { ThemeColorPalette } from "@/constants/theme";
import type { TimelineClip, TimelineTrack } from "@/lib/editor-context";
import { nudgeFirstClipTrim, presetFirstClipTrim, trimSteps } from "@/lib/editor-sync";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { clipSpeed, sanitizeSourceTime } from "@/lib/timeline-seek";
import {
  addSpeedRampPoint, applyDragRampMove, computeSpeedRampDuration, effectiveAverageSpeed, graphYToSpeed, isDragTargetIntact, MAX_RAMP_POINTS,
  MAX_RAMP_SPEED, MIN_RAMP_SPEED, moveSpeedRampPoint, removeSpeedRampPoint, sanitizeSpeedRamp,
  SPEED_RAMP_CUSTOM_TEMPLATES, SPEED_RAMP_PRESETS, speedToGraphY,
  type RampDragToken, type SpeedRamp, type SpeedRampPoint, type SpeedRampPresetId,
} from "@/lib/speed-ramp";

// Panels live in a fixed-height container (as low as 140px on 375x667); scroll so every control stays reachable.
const PANEL_SCROLL_STYLE = { flex: 1 } as const;
const PANEL_SCROLL_CONTENT = { padding: 16 } as const;

// Speed presets
const SPEED_PRESETS = [
  { label: "0.25x", value: 0.25 },
  { label: "0.5x", value: 0.5 },
  { label: "1x", value: 1.0 },
  { label: "1.5x", value: 1.5 },
  { label: "2x", value: 2.0 },
  { label: "3x", value: 3.0 },
  { label: "4x", value: 4.0 },
  { label: "6x", value: 6.0 },
  { label: "8x", value: 8.0 },
  { label: "10x", value: 10.0 },
];

/** Subset of the editor screen's stylesheet used by the trim panel. */
type TrimPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  trimControls: ViewStyle;
  trimField: ViewStyle;
  trimLabel: TextStyle;
  trimInput: ViewStyle;
  trimValue: TextStyle;
  trimBtns: ViewStyle;
  trimBtn: ViewStyle;
  trimQuickActions: ViewStyle;
  trimQuickBtn: ViewStyle;
  trimQuickBtnText: TextStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type TrimPanelProps = {
  colors: ThemeColorPalette;
  styles: TrimPanelStyles;
  onApply: () => void;
  tracks: TimelineTrack[];
  setTracks: Dispatch<SetStateAction<TimelineTrack[]>>;
  /** Values of the clip the panel edits, derived by the editor screen. */
  trimStart: number;
  trimEnd: number;
  formatTime: (seconds: number) => string;
};

export function TrimPanel({ colors, styles, onApply, tracks, setTracks, trimStart, trimEnd, formatTime }: TrimPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  const { small: stepSmall, large: stepLarge } = trimSteps(tracks);

  return (
    <ScrollView
      style={PANEL_SCROLL_STYLE}
      contentContainerStyle={PANEL_SCROLL_CONTENT}
      showsVerticalScrollIndicator={false}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
    >
      <Text style={[styles.panelTitle, { color: colors.foreground }]}>トリミング</Text>
      <View style={styles.trimControls}>
        {/* Start time control */}
        <View style={styles.trimField}>
          <Text style={[styles.trimLabel, { color: colors.muted }]}>開始位置</Text>
          <View style={[styles.trimInput, { borderColor: colors.border, backgroundColor: colors.background }]}>
            <Text style={[styles.trimValue, { color: accent }]}>
              {formatTime(trimStart)}
            </Text>
          </View>
          <View style={styles.trimBtns}>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "start", -stepLarge));
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>-{stepLarge}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "start", -stepSmall));
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>-{stepSmall}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "start", stepSmall));
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>+{stepSmall}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "start", stepLarge));
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>+{stepLarge}s</Text>
            </Pressable>
          </View>
        </View>
        {/* End time control */}
        <View style={styles.trimField}>
          <Text style={[styles.trimLabel, { color: colors.muted }]}>終了位置</Text>
          <View style={[styles.trimInput, { borderColor: colors.border, backgroundColor: colors.background }]}>
            <Text style={[styles.trimValue, { color: accent }]}>
              {formatTime(trimEnd)}
            </Text>
          </View>
          <View style={styles.trimBtns}>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "end", -stepLarge));
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>-{stepLarge}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "end", -stepSmall));
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>-{stepSmall}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "end", stepSmall));
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>+{stepSmall}s</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setTracks((prev) => nudgeFirstClipTrim(prev, "end", stepLarge));
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              }}
              style={({ pressed }) => [
                styles.trimBtn,
                { backgroundColor: colors.border },
                pressed && { opacity: 0.6 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 12 }}>+{stepLarge}s</Text>
            </Pressable>
          </View>
        </View>
      </View>
      {/* Quick actions */}
      <View style={styles.trimQuickActions}>
        <Pressable
          onPress={() => {
            setTracks((prev) => presetFirstClipTrim(prev, "reset"));
          }}
          style={({ pressed }) => [
            styles.trimQuickBtn,
            { borderColor: colors.border },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={[styles.trimQuickBtnText, { color: colors.muted }]}>全体を選択</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setTracks((prev) => presetFirstClipTrim(prev, "middle"));
          }}
          style={({ pressed }) => [
            styles.trimQuickBtn,
            { borderColor: colors.border },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={[styles.trimQuickBtnText, { color: colors.muted }]}>中央50%</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setTracks((prev) => presetFirstClipTrim(prev, "first30"));
          }}
          style={({ pressed }) => [
            styles.trimQuickBtn,
            { borderColor: colors.border },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={[styles.trimQuickBtnText, { color: colors.muted }]}>先頭30秒</Text>
        </Pressable>
      </View>
      <Pressable
        onPress={onApply}
        style={({ pressed }) => [
          styles.applyBtn,
          { backgroundColor: colors.primary },
          pressed && { opacity: 0.9, transform: [{ scale: 0.97 }] },
        ]}
      >
        <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
      </Pressable>
    </ScrollView>
  );
}

/** Subset of the editor screen's stylesheet used by the speed panel. */
type SpeedPanelProps = {
  colors: ThemeColorPalette;
  styles: {
    panelTitle: TextStyle;
    speedDisplay: ViewStyle;
    speedValue: TextStyle;
    speedOutputInfo: TextStyle;
    speedSectionLabel: TextStyle;
    speedPresets: ViewStyle;
    applyBtn: ViewStyle;
    applyBtnText: TextStyle;
  };
  onApply: () => void;
  clip: TimelineClip | undefined;
  speedRange?: { min: number; max: number };
  editClip: (update: (clip: TimelineClip) => TimelineClip) => void;
  formatTime: (seconds: number) => string;
};

type RampChoice = { key: string; label: string; preset: SpeedRampPresetId; points: SpeedRampPoint[] };

const RAMP_CHOICES: RampChoice[] = [
  { key: "none", label: "なし", preset: "none", points: [] },
  ...SPEED_RAMP_PRESETS.map(({ id, label, points }) => ({ key: id, label, preset: id, points })),
  ...SPEED_RAMP_CUSTOM_TEMPLATES.map(({ id, label, points }) => ({ key: id, label, preset: "custom" as const, points })),
];

const GRAPH_HEIGHT = 140;
const GRAPH_PAD_LEFT = 34;
const GRAPH_PAD_RIGHT = 22;
const GRAPH_PAD_Y = 22;
const HIT_SIZE = 44;
const BADGE_WIDTH = 56;
/** Movement needed before a press becomes a speed drag, and before it also moves the position. */
const SPEED_DRAG_SLOP = 3;
const POSITION_DRAG_SLOP = 6;
const POSITION_STEP = 0.05;
const SPEED_STEP = 0.25;

const CONSTANT_SPEED_GROUPS = [
  { label: "スローモーション", presets: SPEED_PRESETS.filter(({ value }) => value < 1) },
  { label: "標準・倍速", presets: SPEED_PRESETS.filter(({ value }) => value >= 1 && value <= 3) },
  { label: "高速再生", presets: SPEED_PRESETS.filter(({ value }) => value > 3) },
];

function SpeedButton({
  colors, label, accessibilityLabel, selected, disabled, onPress,
}: {
  colors: ThemeColorPalette;
  label: string;
  accessibilityLabel?: string;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={({ pressed }) => [
        speedStyles.button,
        {
          backgroundColor: selected ? colors.primary : colors.surface,
          borderColor: focused ? colors.foreground : selected ? colors.primary : colors.border,
          borderWidth: focused ? 2 : 1,
        },
        pressed && !selected && { backgroundColor: colors.border },
        pressed && speedStyles.pressed,
        disabled && { opacity: 0.45 },
      ]}
    >
      <Text style={{ color: selected ? readableTextOn(colors.primary) : colors.foreground, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

function displayedRamp(clip: TimelineClip | undefined): SpeedRamp | undefined {
  if (!clip) return undefined;
  if (clip.speedRamp) return sanitizeSpeedRamp(clip.speedRamp);
  if (!clip.speedCurve || clip.speedCurve.name === "constant") return undefined;
  return sanitizeSpeedRamp({ preset: "custom", points: clip.speedCurve.points });
}

function sourcePercent(position: number): string {
  return `${Number((position * 100).toFixed(2))}%`;
}

function formatSpeed(speed: number): string {
  return `${Number(speed.toFixed(2))}x`;
}

/** Room above the fastest point; steps at 4x so the scale does not change on every edit. */
function graphCeiling(points: SpeedRampPoint[]): number {
  return points.some(({ speed }) => speed >= 4) ? MAX_RAMP_SPEED : 4;
}

function samePoints(a: SpeedRampPoint[], b: SpeedRampPoint[]): boolean {
  return a.length === b.length &&
    a.every((point, i) => point.position === b[i].position && point.speed === b[i].speed);
}

function PresetCard({ colors, choice, selected, onPress }: {
  colors: ThemeColorPalette;
  choice: RampChoice;
  selected: boolean;
  onPress: () => void;
}) {
  const [focused, setFocused] = useState(false);
  const foreground = selected ? readableTextOn(colors.primary) : colors.foreground;
  const stroke = selected ? foreground : readableAccentOn(colors.surface, colors.primary);
  const points = choice.points.length ? choice.points : [{ position: 0, speed: 1 }, { position: 1, speed: 1 }];
  const ceiling = graphCeiling(points);
  const baseline = speedToGraphY(1, ceiling, 24, 3);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={choice.label}
      accessibilityState={{ selected }}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={({ pressed }) => [
        speedStyles.card,
        {
          backgroundColor: selected ? colors.primary : colors.surface,
          borderColor: focused ? colors.foreground : selected ? colors.primary : colors.border,
          borderWidth: focused ? 2 : 1,
        },
        pressed && !selected && { backgroundColor: colors.border },
        pressed && speedStyles.pressed,
      ]}
    >
      <Svg width={64} height={24} aria-hidden>
        <Line x1={2} x2={62} y1={baseline} y2={baseline} stroke={foreground} strokeOpacity={0.3} strokeDasharray="3 3" />
        <Polyline
          points={points.map(({ position, speed }) =>
            `${2 + 60 * position},${speedToGraphY(speed, ceiling, 24, 3)}`).join(" ")}
          fill="none" stroke={stroke} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"
        />
      </Svg>
      <Text style={[speedStyles.cardLabel, { color: foreground }]}>{choice.label}</Text>
    </Pressable>
  );
}

type GraphDrag = {
  start: (index: number, locationX: number, locationY: number) => void;
  move: (dx: number, dy: number) => void;
  end: () => void;
};

/** Transparent 44px touch target. Only these block scrolling, so the rest of the graph still scrolls. */
function PointHandle({ index, left, top, drag }: {
  index: number;
  left: number;
  top: number;
  drag: RefObject<GraphDrag | null>;
}) {
  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: (event: GestureResponderEvent) =>
      drag.current?.start(index, event.nativeEvent.locationX, event.nativeEvent.locationY),
    onPanResponderMove: (_, gesture) => drag.current?.move(gesture.dx, gesture.dy),
    onPanResponderRelease: () => drag.current?.end(),
    onPanResponderTerminate: () => drag.current?.end(),
  }), [index, drag]);

  return (
    <View
      {...responder.panHandlers}
      testID={`ramp-point-handle-${index}`}
      style={[speedStyles.handle, { left, top }, Platform.OS === "web" && WEB_HANDLE_STYLE]}
    />
  );
}

function RampGraph({ ramp, sessionKey, activeIndex, colors, onSelect, onMove, onDragChange }: {
  ramp: SpeedRamp;
  /** Changes when the curve is replaced by anything other than a drag. */
  sessionKey: string;
  activeIndex: number;
  colors: ThemeColorPalette;
  onSelect: (index: number) => void;
  onMove: (index: number, position: number, speed: number, expectedPoints: SpeedRampPoint[], token: RampDragToken) => void;
  onDragChange: (dragging: boolean) => void;
}) {
  const [width, setWidth] = useState(0);
  // Frozen while dragging so the curve does not rescale under the finger.
  const [dragCeiling, setDragCeiling] = useState<number | null>(null);
  const ceiling = dragCeiling ?? graphCeiling(ramp.points);
  const plotWidth = Math.max(0, width - GRAPH_PAD_LEFT - GRAPH_PAD_RIGHT);
  const toX = (position: number) => GRAPH_PAD_LEFT + position * plotWidth;
  const toY = (speed: number) => speedToGraphY(speed, ceiling, GRAPH_HEIGHT, GRAPH_PAD_Y);

  const drag = useRef<GraphDrag | null>(null);
  const session = useRef<{
    index: number; origin: SpeedRampPoint; sessionKey: string;
    /** The curve as of the drag's last commit; any other curve on screen means an outside edit. */
    expectedPoints: SpeedRampPoint[];
    /** Cancelled by the first frame the state updater rejects; every later frame is dropped too. */
    token: RampDragToken;
    /** A commit has been sent but not rendered yet, so `ramp` still shows the previous curve. */
    pending: boolean;
    ceiling: number; movedPosition: boolean; movedSpeed: boolean;
  } | null>(null);

  // Layout effect: a stale drag must be dropped before the next pointer event can arrive.
  useLayoutEffect(() => {
    const finish = () => {
      session.current = null;
      setDragCeiling(null);
      onDragChange(false);
    };
    const current = session.current;
    if (current) {
      if (current.token.cancelled || current.sessionKey !== sessionKey
        || !isDragTargetIntact(current.expectedPoints, ramp.points)) {
        finish();
      } else {
        current.pending = false;
      }
    }

    drag.current = {
      start(handleIndex, locationX, locationY) {
        if (plotWidth <= 0) return;
        // Handles of close points overlap, so pick whichever point is nearest to the finger.
        let index = handleIndex;
        const handlePoint = ramp.points[handleIndex];
        if (!handlePoint) return;
        const touchX = toX(handlePoint.position) - HIT_SIZE / 2 + locationX;
        const touchY = toY(handlePoint.speed) - HIT_SIZE / 2 + locationY;
        if (Number.isFinite(touchX) && Number.isFinite(touchY)) {
          const distance = (i: number) =>
            Math.hypot(toX(ramp.points[i].position) - touchX, toY(ramp.points[i].speed) - touchY);
          ramp.points.forEach((_, i) => {
            if (distance(i) < distance(index)) index = i;
          });
        }
        session.current = {
          index, origin: ramp.points[index], expectedPoints: ramp.points, token: { cancelled: false }, pending: false, sessionKey,
          ceiling, movedPosition: false, movedSpeed: false,
        };
        setDragCeiling(ceiling);
        onDragChange(true);
        onSelect(index);
      },
      move(dx, dy) {
        const active = session.current;
        if (!active) return;
        if (active.token.cancelled) {
          finish();
          return;
        }
        if (plotWidth <= 0 || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
        active.movedPosition ||= Math.abs(dx) > POSITION_DRAG_SLOP;
        active.movedSpeed ||= Math.abs(dy) > SPEED_DRAG_SLOP;
        if (!active.movedPosition && !active.movedSpeed) return;

        const { origin } = active;
        const position = active.movedPosition
          ? Math.round((origin.position + dx / plotWidth) * 100) / 100
          : origin.position;
        const startY = speedToGraphY(origin.speed, active.ceiling, GRAPH_HEIGHT, GRAPH_PAD_Y);
        const speed = active.movedSpeed
          ? Math.round(graphYToSpeed(startY + dy, active.ceiling, GRAPH_HEIGHT, GRAPH_PAD_Y) * 20) / 20
          : origin.speed;
        // Until our last commit renders, `ramp` is legitimately behind; the layout effect checks it then.
        if (!active.pending && !isDragTargetIntact(active.expectedPoints, ramp.points)) {
          finish();
          return;
        }
        const nextRamp = moveSpeedRampPoint({ preset: "custom", points: active.expectedPoints }, active.index, position, speed);
        if (!nextRamp || samePoints(active.expectedPoints, nextRamp.points)) return;
        const committedPoints = active.expectedPoints;
        active.expectedPoints = nextRamp.points;
        active.pending = true;
        onMove(active.index, position, speed, committedPoints, active.token);
      },
      end: finish,
    };
  });

  // The graph can disappear mid-drag (undo, preset change); never leave the panel scroll-locked.
  useLayoutEffect(() => () => {
    drag.current = null;
    session.current = null;
    onDragChange(false);
  }, [onDragChange]);

  const accent = readableAccentOn(colors.background, colors.primary);
  const coordinates = ramp.points.map(({ position, speed }) => ({ x: toX(position), y: toY(speed) }));
  const line = coordinates.map(({ x, y }, i) => `${i === 0 ? "M" : "L"}${x} ${y}`).join(" ");
  const floor = GRAPH_HEIGHT - GRAPH_PAD_Y;
  const gridSpeeds = [1, 2, 4, 8].filter((value) => value <= ceiling);
  const active = coordinates[activeIndex];
  const activeSpeed = ramp.points[activeIndex]?.speed;

  return (
    <View>
      <View
        accessible
        accessibilityRole="image"
        accessibilityLabel={`速度カーブ。制御点 ${ramp.points.length} 個、${ramp.points
          .map(({ position, speed }) => `${sourcePercent(position)} で ${formatSpeed(speed)}`).join("、")}`}
        onLayout={(event) => {
          const next = event.nativeEvent.layout.width;
          if (Number.isFinite(next)) setWidth(next);
        }}
        style={[speedStyles.graph, { backgroundColor: colors.background }]}
      >
        {plotWidth > 0 && (
          <>
            <View style={speedStyles.graphLayer}>
              <Svg width={width} height={GRAPH_HEIGHT}>
                {gridSpeeds.map((value) => (
                  <Line key={value} x1={GRAPH_PAD_LEFT} x2={width - GRAPH_PAD_RIGHT} y1={toY(value)} y2={toY(value)}
                    stroke={value === 1 ? colors.muted : colors.border} strokeWidth={1}
                    strokeDasharray={value === 1 ? "4 4" : undefined} />
                ))}
                <Path d={`${line} L${toX(1)} ${floor} L${toX(0)} ${floor} Z`} fill={accent} fillOpacity={0.16} />
                <Path d={line} fill="none" stroke={accent} strokeWidth={2.5} strokeLinejoin="round" />
                {active && (
                  <Circle cx={active.x} cy={active.y} r={11} fill={accent} fillOpacity={0.2} stroke={accent} strokeWidth={1.5} />
                )}
                {coordinates.map(({ x, y }, index) => (
                  <Circle key={index} cx={x} cy={y} r={index === activeIndex ? 6 : 4.5}
                    fill={index === activeIndex ? colors.foreground : colors.background} stroke={accent} strokeWidth={2} />
                ))}
              </Svg>
              {gridSpeeds.map((value) => (
                <Text key={value} style={[speedStyles.gridLabel, { color: colors.muted, top: toY(value) - 7 }]}>
                  {value}x
                </Text>
              ))}
              {active && activeSpeed !== undefined && (
                <View
                  style={[speedStyles.badge, {
                    backgroundColor: colors.primary,
                    left: Math.min(width - BADGE_WIDTH, Math.max(GRAPH_PAD_LEFT, active.x - BADGE_WIDTH / 2)),
                    top: active.y >= 34 ? active.y - 32 : active.y + 14,
                  }]}
                >
                  <Text style={[speedStyles.badgeText, { color: readableTextOn(colors.primary) }]}>
                    {formatSpeed(activeSpeed)}
                  </Text>
                </View>
              )}
            </View>
            {coordinates.map(({ x, y }, index) => (
              <PointHandle key={index} index={index} left={x - HIT_SIZE / 2} top={y - HIT_SIZE / 2} drag={drag} />
            ))}
          </>
        )}
      </View>
      <View style={[speedStyles.axis, { paddingLeft: GRAPH_PAD_LEFT, paddingRight: 8 }]}>
        <Text style={[speedStyles.axisText, { color: colors.muted }]}>0%</Text>
        <Text style={[speedStyles.axisText, { color: colors.muted }]}>素材の進行</Text>
        <Text style={[speedStyles.axisText, { color: colors.muted }]}>100%</Text>
      </View>
    </View>
  );
}

export function SpeedPanel({ colors, styles, onApply, clip, speedRange, editClip, formatTime }: SpeedPanelProps) {
  const [pointIndex, setPointIndex] = useState(0);
  const [isDraggingPoint, setIsDraggingPoint] = useState(false);
  const [curveVersion, setCurveVersion] = useState(0);
  const cancelPointDrag = () => setCurveVersion((version) => version + 1);
  const ramp = speedRange ? undefined : displayedRamp(clip);
  const speed = clipSpeed(clip ?? { speed: 1 });
  const trimDuration = clip ? sanitizeSourceTime(clip.trimEnd) - sanitizeSourceTime(clip.trimStart) : 0;
  const outputDuration = ramp ? computeSpeedRampDuration(trimDuration, ramp) : Math.max(0, trimDuration) / speed;
  const activeIndex = ramp ? Math.min(pointIndex, ramp.points.length - 1) : 0;
  const activePoint = ramp?.points[activeIndex];
  const hasLegacyRamp = !!clip?.speedCurve && !clip.speedRamp && !!ramp;

  const impact = () => {
    if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  };

  const setRamp = (choice: RampChoice) => {
    cancelPointDrag();
    setPointIndex(0);
    editClip((current) => {
      const next = { ...current };
      delete next.speedCurve;
      delete next.speedRamp;
      if (choice.preset !== "none") {
        next.speedRamp = { preset: choice.preset, points: choice.points.map((point) => ({ ...point })) };
      }
      return next;
    });
    impact();
  };

  /** Apply a curve edit to the latest clip; `undefined` means the edit is not possible. */
  const editRamp = (update: (currentRamp: SpeedRamp) => SpeedRamp | undefined, onMissingRamp?: () => void) => {
    editClip((current) => {
      const currentRamp = displayedRamp(current);
      if (!currentRamp) {
        onMissingRamp?.();
        return current;
      }
      const nextRamp = update(currentRamp);
      if (!nextRamp) return current;
      if (current.speedRamp && samePoints(currentRamp.points, nextRamp.points)) return current;
      const next: TimelineClip = { ...current, speedRamp: nextRamp };
      delete next.speedCurve;
      return next;
    });
  };

  /**
   * `expectedPoints` (drag frames only) is the curve the drag last committed. The guard runs inside the
   * updater so an Undo queued in the same batch is not overwritten by a stale frame. `token` is shared by
   * the drag's frames: the first rejected frame cancels it, so later frames cannot match a restored curve.
   */
  const movePoint = (
    index: number, position: number, nextSpeed: number, expectedPoints?: SpeedRampPoint[], token?: RampDragToken,
  ) => {
    // The graph already drops no-op drag frames against the curve it last committed.
    if (!ramp) return;
    editRamp((currentRamp) => expectedPoints && token
      ? applyDragRampMove(currentRamp, expectedPoints, token, index, position, nextSpeed)
      : moveSpeedRampPoint(currentRamp, index, position, nextSpeed),
    // A curve removed under the finger (e.g. Undo in the same batch) is a stale frame too.
    token && (() => { token.cancelled = true; }));
  };

  const adjustSpeed = (delta: number | "reset") => {
    if (!activePoint) return;
    const nextSpeed = delta === "reset" ? 1 : activePoint.speed + delta;
    movePoint(activeIndex, activePoint.position, nextSpeed);
    impact();
  };

  const shiftedPosition = (delta: number) =>
    activePoint ? Math.round((activePoint.position + delta) * 10000) / 10000 : 0;
  const canShift = (delta: number) => {
    const moved = ramp && activePoint &&
      moveSpeedRampPoint(ramp, activeIndex, shiftedPosition(delta), activePoint.speed);
    return !!moved && moved.points[activeIndex].position !== activePoint?.position;
  };
  const shiftPosition = (delta: number) => {
    if (!activePoint) return;
    movePoint(activeIndex, shiftedPosition(delta), activePoint.speed);
    impact();
  };

  // Middle of the segment after the active point (before it for the last point).
  const segmentStart = ramp ? Math.min(activeIndex, ramp.points.length - 2) : 0;
  const insertPosition = ramp
    ? (ramp.points[segmentStart].position + ramp.points[segmentStart + 1].position) / 2
    : 0;
  const addition = ramp && addSpeedRampPoint(ramp, insertPosition);
  const removal = ramp && removeSpeedRampPoint(ramp, activeIndex);
  const activeTemplate = ramp?.preset === "custom"
    ? SPEED_RAMP_CUSTOM_TEMPLATES.find(({ points }) => samePoints(points, ramp.points))?.id
    : undefined;
  const isChoiceSelected = ({ key, preset }: RampChoice) => {
    if (!ramp) return preset === "none";
    return preset === "custom" ? key === activeTemplate : ramp.preset === preset;
  };

  return (
    <ScrollView
      style={PANEL_SCROLL_STYLE}
      contentContainerStyle={PANEL_SCROLL_CONTENT}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      scrollEnabled={!isDraggingPoint}
    >
      <Text accessibilityRole="header" style={[styles.panelTitle, { color: colors.foreground }]}>再生速度</Text>
      {!clip ? (
        <Text style={{ color: colors.muted }}>速度を設定できる映像クリップがありません</Text>
      ) : (
        <>
          <Text style={[styles.speedSectionLabel, { color: colors.foreground }]}>{clip.name}</Text>
          <View style={styles.speedDisplay}>
            <Text style={[styles.speedValue, { color: readableAccentOn(colors.surface, colors.primary) }]}>
              {ramp ? "可変" : formatSpeed(speed)}
            </Text>
            {speedRange && (
              <Text style={[styles.speedOutputInfo, { color: colors.muted }]}>
                出力時間 {formatTime(outputDuration)}
              </Text>
            )}
          </View>
          {CONSTANT_SPEED_GROUPS.map((group) => (
            <View key={group.label}>
              <Text style={[styles.speedSectionLabel, { color: colors.muted }]}>{group.label}</Text>
              <View style={styles.speedPresets}>
                {group.presets.map((preset) => (
                  <SpeedButton
                    key={preset.value}
                    colors={colors}
                    label={preset.label}
                    accessibilityLabel={`一定速度 ${preset.label}`}
                    selected={!ramp && speed === preset.value}
                    onPress={() => {
                      cancelPointDrag();
                      editClip((current) => {
                        const next = { ...current, speed: preset.value };
                        if (speedRange) next.speed = Math.min(speedRange.max, Math.max(speedRange.min, next.speed));
                        delete next.speedRamp;
                        delete next.speedCurve;
                        return next;
                      });
                      setPointIndex(0);
                      if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    }}
                  />
                ))}
              </View>
            </View>
          ))}
          {!speedRange && (
            <View style={[speedStyles.rampSection, { borderTopColor: colors.border }]}>
              <Text accessibilityRole="header" style={[speedStyles.heading, { color: colors.foreground }]}>
                スピードランプ（可変速度）
              </Text>
              <View accessibilityLiveRegion="polite" aria-live="polite" style={speedStyles.stats}>
                <Text style={[speedStyles.stat, { color: colors.foreground }]}>出力時間 {formatTime(outputDuration)}</Text>
                <Text style={[speedStyles.stat, { color: colors.foreground }]}>
                  平均速度 {formatSpeed(ramp ? effectiveAverageSpeed(trimDuration, ramp) : speed)}
                </Text>
                {ramp?.preset === "custom" && (
                  <Text style={[speedStyles.stat, { color: colors.muted }]}>{hasLegacyRamp ? "旧カーブ" : "カスタム"}</Text>
                )}
              </View>
              <View style={speedStyles.cards}>
                {RAMP_CHOICES.map((choice) => (
                  <PresetCard key={choice.key} colors={colors} choice={choice}
                    selected={isChoiceSelected(choice)} onPress={() => setRamp(choice)} />
                ))}
              </View>
              {ramp && activePoint && (
                <>
                  <RampGraph ramp={ramp} sessionKey={`${clip.id}:${curveVersion}`}
                    activeIndex={activeIndex} colors={colors}
                    onSelect={(index) => {
                      setPointIndex(index);
                      if (Platform.OS !== "web") void Haptics.selectionAsync();
                    }}
                    onMove={movePoint} onDragChange={setIsDraggingPoint} />
                  <View style={speedStyles.buttons}>
                    <SpeedButton colors={colors} label="＋ 点を追加" accessibilityLabel="制御点を追加"
                      disabled={!addition} onPress={() => {
                        if (!addition) return;
                        cancelPointDrag();
                        editRamp((currentRamp) => addSpeedRampPoint(currentRamp, insertPosition)?.ramp);
                        setPointIndex(addition.activeIndex);
                        impact();
                      }} />
                    <SpeedButton colors={colors} label="点を削除" accessibilityLabel="選択中の制御点を削除"
                      disabled={!removal} onPress={() => {
                        if (!removal) return;
                        cancelPointDrag();
                        editRamp((currentRamp) => removeSpeedRampPoint(currentRamp, activeIndex)?.ramp);
                        setPointIndex(removal.activeIndex);
                        impact();
                      }} />
                  </View>
                  <Text style={[speedStyles.heading, { color: colors.foreground }]}>
                    制御点 {ramp.points.length}/{MAX_RAMP_POINTS}
                  </Text>
                  <View style={speedStyles.buttons}>
                    {ramp.points.map((point, index) => (
                      <SpeedButton key={index} colors={colors} label={sourcePercent(point.position)}
                        accessibilityLabel={`制御点 ${index + 1}、素材の ${sourcePercent(point.position)}、${formatSpeed(point.speed)}`}
                        selected={index === activeIndex} onPress={() => setPointIndex(index)} />
                    ))}
                  </View>
                  <Text accessibilityLiveRegion="polite" aria-live="polite" style={[speedStyles.duration, { color: colors.foreground }]}>
                    {sourcePercent(activePoint.position)} の速度　{formatSpeed(activePoint.speed)}
                  </Text>
                  <View style={speedStyles.buttons}>
                    <SpeedButton colors={colors} label="位置 −5%" accessibilityLabel="制御点の位置を 5% 前へ動かす"
                      disabled={!canShift(-POSITION_STEP)} onPress={() => shiftPosition(-POSITION_STEP)} />
                    <SpeedButton colors={colors} label="位置 +5%" accessibilityLabel="制御点の位置を 5% 後ろへ動かす"
                      disabled={!canShift(POSITION_STEP)} onPress={() => shiftPosition(POSITION_STEP)} />
                  </View>
                  <View style={speedStyles.buttons}>
                    <SpeedButton colors={colors} label="−0.25x" accessibilityLabel="制御点の速度を 0.25 倍下げる"
                      disabled={activePoint.speed <= MIN_RAMP_SPEED} onPress={() => adjustSpeed(-SPEED_STEP)} />
                    <SpeedButton colors={colors} label="+0.25x" accessibilityLabel="制御点の速度を 0.25 倍上げる"
                      disabled={activePoint.speed >= MAX_RAMP_SPEED} onPress={() => adjustSpeed(SPEED_STEP)} />
                    <SpeedButton colors={colors} label="1x に戻す" accessibilityLabel="制御点の速度を 1 倍に戻す"
                      disabled={activePoint.speed === 1} onPress={() => adjustSpeed("reset")} />
                  </View>
                </>
              )}
            </View>
          )}
          <Pressable
            accessibilityRole="button"
            onPress={onApply}
            style={({ pressed }) => [
              styles.applyBtn,
              { backgroundColor: colors.primary },
              pressed && { opacity: 0.9 },
            ]}
          >
            <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
          </Pressable>
        </>
      )}
    </ScrollView>
  );
}

// Web-only properties that React Native's ViewStyle does not type.
const WEB_HANDLE_STYLE = { touchAction: "none", cursor: "grab" } as object;

const speedStyles = StyleSheet.create({
  rampSection: { borderTopWidth: 1, paddingVertical: 12, gap: 8 },
  heading: { fontSize: 15, fontWeight: "700", fontVariant: ["tabular-nums"] },
  duration: { fontSize: 14, fontVariant: ["tabular-nums"] },
  stats: { flexDirection: "row", flexWrap: "wrap", columnGap: 16, rowGap: 4 },
  stat: { fontSize: 14, fontVariant: ["tabular-nums"] },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  button: {
    minWidth: 44, minHeight: 44, borderRadius: 10, alignItems: "center",
    justifyContent: "center", paddingHorizontal: 10, paddingVertical: 6,
  },
  pressed: { transform: [{ scale: 0.97 }] },
  cards: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  card: {
    flexGrow: 1, flexBasis: 88, maxWidth: 128, minHeight: 60, borderRadius: 10,
    alignItems: "center", justifyContent: "center", paddingHorizontal: 4, paddingVertical: 6, gap: 4,
  },
  cardLabel: { fontSize: 12, fontWeight: "600", textAlign: "center" },
  graph: { height: GRAPH_HEIGHT, borderRadius: 10, userSelect: "none" },
  graphLayer: { ...StyleSheet.absoluteFillObject, pointerEvents: "none" },
  gridLabel: { position: "absolute", left: 6, fontSize: 11, lineHeight: 14, fontVariant: ["tabular-nums"] },
  badge: { position: "absolute", width: BADGE_WIDTH, height: 20, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  badgeText: { fontSize: 12, fontWeight: "700", fontVariant: ["tabular-nums"] },
  handle: { position: "absolute", width: HIT_SIZE, height: HIT_SIZE },
  axis: { flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", columnGap: 8, paddingTop: 4 },
  axisText: { fontSize: 12, fontVariant: ["tabular-nums"] },
});
