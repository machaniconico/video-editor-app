import { memo } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";

import { computeGuideGeometry, type PreviewGuideMode } from "@/lib/preview-guides";

type Props = { mode: PreviewGuideMode; width: number; height: number };
const cyan = "#67E8F9";

export const PreviewGuidesOverlay = memo(function PreviewGuidesOverlay({ mode, width, height }: Props) {
  const geometry = computeGuideGeometry(mode, width, height);
  if (!geometry) return null;

  let content;
  if (geometry.mode === "thirds") {
    const { vertical, horizontal, center: { cx, cy } } = geometry;
    const grid = [
      ...vertical.map(x => `M${x} 0V${height}`),
      ...horizontal.map(y => `M0 ${y}H${width}`),
      `M${cx - 5} ${cy}h10 M${cx} ${cy - 5}v10`,
    ].join(" ");
    content = (
      <Svg width={width} height={height}>
        <Path d={grid} stroke="rgba(0,0,0,0.38)" strokeWidth={2.5} />
        <Path d={grid} stroke="rgba(255,255,255,0.45)" strokeWidth={1.25} />
      </Svg>
    );
  } else if (geometry.mode === "safe") {
    const { actionRect, titleRect } = geometry;
    content = (
      <>
        <View style={[styles.frame, actionRect]} />
        <View style={[styles.frame, titleRect, styles.title]} />
        <View style={[styles.labelAnchor, { top: Math.max(1, actionRect.top - 7) }]}>
          <Text style={styles.label}>アクション 90%</Text>
        </View>
        <View style={[styles.labelAnchor, { top: Math.max(1, titleRect.top + titleRect.height - 15) }]}>
          <Text style={[styles.label, { color: cyan }]}>タイトル 80%</Text>
        </View>
      </>
    );
  } else {
    const { safeRect, topZone, rightZone, bottomZone } = geometry;
    content = (
      <>
        <Svg width={width} height={height}>
          {[topZone, rightZone, bottomZone].map(zone => (
            <Rect key={zone.top} x={zone.left} y={zone.top} width={zone.width} height={zone.height}
              fill="rgba(239,68,68,0.22)" />
          ))}
        </Svg>
        <View style={[styles.frame, safeRect, styles.sns]}>
          <Text style={styles.label}>SNS安全領域</Text>
        </View>
      </>
    );
  }
  return (
    <View pointerEvents="none" accessible={false} accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants" style={styles.overlay}>
      {content}
    </View>
  );
});

const styles = StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFillObject, overflow: "hidden" },
  frame: {
    position: "absolute", borderWidth: 1, borderStyle: "dashed", borderColor: "#FFFFFF",
    alignItems: "center",
  },
  title: { borderColor: cyan, justifyContent: "flex-end" },
  sns: { borderStyle: "dotted" },
  labelAnchor: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  label: {
    color: "#FFFFFF", backgroundColor: "rgba(0,0,0,0.88)", fontSize: 10, fontWeight: "600",
    paddingHorizontal: 5, paddingVertical: 1, borderRadius: 3,
  },
});
