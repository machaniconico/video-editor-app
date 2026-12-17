import { useEffect, useId, useRef } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Circle, Defs, Line, Path, RadialGradient, Stop } from "react-native-svg";

import { usePlotGesture, WEB_PLOT_STYLE } from "@/components/editor/use-plot-gesture";
import type { ThemeColorPalette } from "@/constants/theme";
import { hslToRgb } from "@/lib/engine/hsl-color";

const PAD_SIZE = 216;
const CENTER = PAD_SIZE / 2;
const RADIUS = CENTER - 14;
/** Half of the 44pt touch target around the handle. */
const GRAB_RADIUS = 22;
const WEDGE_DEGREES = 5;

export type WheelValue = { hue: number; strength: number };

export function hueColor(hue: number): string {
  const [r, g, b] = hslToRgb(hue, 1, 0.5);
  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

/** Hue runs counter-clockwise from 3 o'clock; strength is the distance from the centre. */
function pointAt(hue: number, radius: number): { x: number; y: number } {
  const angle = (hue * Math.PI) / 180;
  return { x: CENTER + radius * Math.cos(angle), y: CENTER - radius * Math.sin(angle) };
}

function valueAt(x: number, y: number, fallbackHue: number): WheelValue {
  const dx = x - CENTER;
  const dy = CENTER - y;
  const strength = Math.round(Math.min(1, Math.hypot(dx, dy) / RADIUS) * 100);
  // The centre has no direction, so it keeps the hue the user last chose.
  if (strength === 0) return { hue: fallbackHue, strength };
  return { hue: Math.round((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360, strength };
}

const WEDGES = Array.from({ length: 360 / WEDGE_DEGREES }, (_, index) => {
  const hue = index * WEDGE_DEGREES;
  const from = pointAt(hue, RADIUS);
  const to = pointAt(hue + WEDGE_DEGREES, RADIUS);
  return {
    hue,
    color: hueColor(hue + WEDGE_DEGREES / 2),
    d: `M ${CENTER} ${CENTER} L ${from.x} ${from.y} A ${RADIUS} ${RADIUS} 0 0 0 ${to.x} ${to.y} Z`,
  };
});

type ColorWheelPadProps = {
  colors: ThemeColorPalette;
  hue: number;
  strength: number;
  label: string;
  /** Changes when the pad starts editing something else, which cancels a drag in flight. */
  sessionKey: string;
  /** Live value while dragging; null discards it. */
  onPreview: (value: WheelValue | null) => void;
  onCommit: (value: WheelValue) => void;
  onInteractionChange?: (active: boolean) => void;
};

/** Hue / strength disk. Drag the handle, or tap anywhere on the disk to jump there. */
export function ColorWheelPad({
  colors, hue, strength, label, sessionKey, onPreview, onCommit, onInteractionChange,
}: ColorWheelPadProps) {
  const gradientId = `wheel-fade-${useId().replace(/[^\w-]/g, "")}`;
  const drag = useRef<{ x: number; y: number; hue: number; value: WheelValue | null }>({ x: 0, y: 0, hue: 0, value: null });
  const handle = pointAt(hue, (strength / 100) * RADIUS);

  const end = () => {
    drag.current.value = null;
    onPreview(null);
    onInteractionChange?.(false);
  };
  useEffect(() => () => onInteractionChange?.(false), [onInteractionChange]);

  const responder = usePlotGesture({
    sessionKey,
    onGrab: (x, y) => {
      if (Math.hypot(x - handle.x, y - handle.y) > GRAB_RADIUS) return false;
      drag.current = { x: handle.x, y: handle.y, hue, value: null };
      onInteractionChange?.(true);
      return true;
    },
    onDrag: (dx, dy) => {
      const value = valueAt(drag.current.x + dx, drag.current.y + dy, drag.current.hue);
      drag.current.value = value;
      onPreview(value);
    },
    onDrop: () => {
      const { value } = drag.current;
      end();
      if (value) onCommit(value);
    },
    onCancel: end,
    onTap: (x, y) => {
      if (Math.hypot(x - CENTER, y - CENTER) <= RADIUS + 14) onCommit(valueAt(x, y, hue));
    },
  });

  return (
    <View
      {...responder.panHandlers}
      accessible
      accessibilityRole="image"
      accessibilityLabel={`${label}のカラーホイール、色相${Math.round(hue)}度、強さ${Math.round(strength)}`}
      accessibilityHint="下の色相角と色の強さのボタンでも調整できます"
      style={[styles.pad, WEB_PLOT_STYLE]}
    >
      <View pointerEvents="none">
        <Svg width={PAD_SIZE} height={PAD_SIZE}>
          <Defs>
            <RadialGradient id={gradientId} cx={CENTER} cy={CENTER} r={RADIUS} gradientUnits="userSpaceOnUse">
              <Stop offset="0" stopColor={colors.surface} stopOpacity={1} />
              <Stop offset="0.5" stopColor={colors.surface} stopOpacity={0.7} />
              <Stop offset="1" stopColor={colors.surface} stopOpacity={0} />
            </RadialGradient>
          </Defs>
          {WEDGES.map((wedge) => (
            <Path key={wedge.hue} d={wedge.d} fill={wedge.color} stroke={wedge.color} strokeWidth={0.5} />
          ))}
          <Circle cx={CENTER} cy={CENTER} r={RADIUS} fill={`url(#${gradientId})`} stroke={colors.border} strokeWidth={1} />
          <Circle cx={CENTER} cy={CENTER} r={RADIUS / 2} fill="none" stroke={colors.muted} strokeOpacity={0.4} />
          <Line x1={CENTER - RADIUS} y1={CENTER} x2={CENTER + RADIUS} y2={CENTER} stroke={colors.muted} strokeOpacity={0.4} />
          <Line x1={CENTER} y1={CENTER - RADIUS} x2={CENTER} y2={CENTER + RADIUS} stroke={colors.muted} strokeOpacity={0.4} />
          {/* Dark casing under a light ring keeps the handle visible on every hue. */}
          <Circle cx={handle.x} cy={handle.y} r={10} fill="none" stroke={colors.background} strokeWidth={5} />
          <Circle cx={handle.x} cy={handle.y} r={10} fill="none" stroke={colors.foreground} strokeWidth={2} />
          <Line x1={handle.x - 4} y1={handle.y} x2={handle.x + 4} y2={handle.y} stroke={colors.foreground} strokeWidth={1.5} />
          <Line x1={handle.x} y1={handle.y - 4} x2={handle.x} y2={handle.y + 4} stroke={colors.foreground} strokeWidth={1.5} />
        </Svg>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pad: { width: PAD_SIZE, height: PAD_SIZE, alignSelf: "center" },
});
