import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import { readableAccentOn } from "@/lib/editor-layout";
import { EDITOR_FPS } from "@/lib/editor-timing";

interface FrameStepBarProps {
  /** HH:MM:SS:FF, or null when the preview cannot be mapped to the timeline. */
  timecode: string | null;
  /** Why timing is unavailable. */
  reason: string | null;
  shuttleLabel?: string | null;
  canStepBack: boolean;
  canStepForward: boolean;
  onPressTimecode?: () => void;
  onCaptureFrame?: () => void;
  canCaptureFrame?: boolean;
  isCapturingFrame?: boolean;
  onStep: (direction: -1 | 1) => void;
}

export function FrameStepBar({
  timecode, reason, shuttleLabel, canStepBack, canStepForward, onStep,
  onPressTimecode, onCaptureFrame, canCaptureFrame = true, isCapturingFrame = false,
}: FrameStepBarProps) {
  const disabled = !canCaptureFrame || isCapturingFrame;
  const colors = useColors();
  const showShuttle = !reason && !!shuttleLabel;
  const captionColor = showShuttle ? readableAccentOn(colors.surface, colors.primary)
    : reason ? colors.warning : colors.foreground;

  const renderButton = (label: string, icon: "backward.frame.fill" | "forward.frame.fill", enabled: boolean, direction: -1 | 1) => (
    <Pressable
      onPress={() => onStep(direction)}
      disabled={!enabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !enabled }}
      aria-disabled={!enabled}
      style={({ pressed }) => [
        st.button,
        { borderColor: colors.border, backgroundColor: pressed ? colors.border : "transparent" },
        !enabled && st.disabled,
      ]}
    >
      <IconSymbol name={icon} size={22} color={colors.foreground} />
    </Pressable>
  );

  const readout = (
    <>
      {/* Not a live region: it changes with every frame during playback. */}
      <Text
        accessibilityLabel={timecode ? `タイムコード ${timecode}` : "タイムコードは表示できません"}
        adjustsFontSizeToFit
        style={[st.timecode, { color: timecode ? colors.foreground : colors.muted }]}
        numberOfLines={1}
      >
        {timecode ?? "--:--:--:--"}
      </Text>
      {/* The reason replaces the caption instead of adding a line, so the timeline does not jump. */}
      <Text
        accessibilityLiveRegion="polite"
        style={[st.caption, { color: captionColor }, showShuttle && st.shuttleCaption]}
        numberOfLines={reason ? 2 : 1}
      >
        {reason || shuttleLabel || `タイムライン ${EDITOR_FPS} fps`}
      </Text>
    </>
  );

  return (
    <View style={[st.bar, { backgroundColor: colors.surface, borderTopColor: colors.border }]}>
      {renderButton("前のフレーム", "backward.frame.fill", canStepBack, -1)}
      {onPressTimecode ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[
            timecode ? `タイムコード ${timecode}` : "タイムコードは表示できません",
            reason || shuttleLabel,
            "タップして指定位置へ移動",
          ].filter(Boolean).join("、")}
          testID="editor-timecode-button"
          onPress={onPressTimecode}
          style={({ pressed }) => [st.readout, st.target, pressed && { backgroundColor: colors.border }]}
        >
          {readout}
        </Pressable>
      ) : <View style={st.readout}>{readout}</View>}
      {renderButton("次のフレーム", "forward.frame.fill", canStepForward, 1)}
      {onCaptureFrame && (
        <Pressable
          testID="editor-capture-frame-button"
          accessibilityRole="button"
          accessibilityLabel="現在フレームを静止画保存"
          accessibilityState={{ disabled, busy: isCapturingFrame }}
          disabled={disabled}
          onPress={onCaptureFrame}
          style={({ pressed }) => [
            st.button,
            { borderColor: colors.border, backgroundColor: pressed ? colors.border : "transparent" },
            disabled && !isCapturingFrame && st.disabled,
          ]}
        >
          {isCapturingFrame ? <ActivityIndicator color={colors.foreground} />
            : <IconSymbol name="camera" size={22} color={colors.foreground} />}
        </Pressable>
      )}
    </View>
  );
}

const st = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderTopWidth: 0.5,
    paddingHorizontal: 12,
    paddingVertical: 2,
  },
  // 48 x 48 covers both the iOS (44pt) and Android (48dp) minimum touch target.
  button: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 8,
  },
  disabled: {
    opacity: 0.35,
  },
  // Bound the readout: the buttons must not move when the text under the timecode changes.
  readout: {
    flex: 1,
    minWidth: 120,
    maxWidth: 180,
    alignItems: "center",
  },
  target: { minHeight: 48, justifyContent: "center", borderRadius: 8 },
  timecode: {
    fontSize: 17,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
    letterSpacing: 0.5,
  },
  caption: {
    fontSize: 11,
    lineHeight: 15,
    textAlign: "center",
  },
  shuttleCaption: {
    fontWeight: "700",
  },
});
