import { useMemo, type Dispatch, type SetStateAction } from "react";
import { Text, View, Pressable, ScrollView, TextInput, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { CaptionPanel } from "@/components/editor/caption-panel";
import { AnimationDurationStepper, WordHighlightControls } from "@/components/editor/word-highlight-controls";
import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { exportableCaptionOverlays, isCaptionOverlay, type CaptionCue, type CaptionImportResult, type CaptionStyle } from "@/lib/auto-captions";
import type { CaptionLanguage } from "@/lib/whisper-captions";
import { TEXT_ANIMATION_PRESETS, FONT_FAMILIES, TEXT_TEMPLATES } from "@/lib/editor-context";
import type { TextAlignment, TextAnimationEasing, TextAnimationType, TextOverlay as TextOverlayType } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { defaultEasingForAnimation, TEXT_ANIMATION_EASINGS } from "@/lib/text-animation";

// Text colors
const TEXT_COLORS = [
  "#FFFFFF",
  "#000000",
  "#FF3B30",
  "#FF9500",
  "#FFCC00",
  "#34C759",
  "#007AFF",
  "#AF52DE",
  "#FF2D55",
  "#8E8E93",
  "#00C7BE",
  "#FFD60A",
  "#BF5AF2",
  "#FF375F",
  "#30D158",
  "#64D2FF",
];

// Font sizes extended
const FONT_SIZES = [14, 18, 20, 24, 28, 32, 36, 42, 48, 56, 64, 72];

/** Subset of the editor screen's stylesheet used by the text panel. */
type TextPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  subLabel: TextStyle;
  templateCard: ViewStyle;
  textInputField: TextStyle;
  styleToggleBtn: ViewStyle;
  colorRow: ViewStyle;
  colorDot: ViewStyle;
  colorDotSmall: ViewStyle;
  miniChip: ViewStyle;
  animChip: ViewStyle;
  sliderRow: ViewStyle;
  sliderLabel: TextStyle;
  fineBtn: ViewStyle;
  sliderTrack: ViewStyle;
  sliderFill: ViewStyle;
  sliderThumb: ViewStyle;
  numberInput: TextStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type EasingChipRowProps = {
  colors: ThemeColorPalette;
  label: string;
  animationType: TextAnimationType;
  selected: TextAnimationEasing | undefined;
  onSelect: (easing: TextAnimationEasing) => void;
};

/** Compact horizontal row of motion-curve chips for one animation phase. */
function EasingChipRow({ colors, label, animationType, selected, onSelect }: EasingChipRowProps) {
  const effectiveSelected = selected ?? defaultEasingForAnimation(animationType);
  const activeId = effectiveSelected;
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={{ color: colors.muted, fontSize: 11, marginBottom: 4 }}>{label}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {TEXT_ANIMATION_EASINGS.map((easing) => {
            const isActive = activeId === easing.id;
            return (
              <Pressable
                key={easing.id}
                accessibilityRole="button"
                accessibilityLabel={`${label} ${easing.label}`}
                accessibilityState={{ selected: isActive }}
                onPress={() => {
                  onSelect(easing.id);
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                }}
                style={({ pressed }) => [
                  {
                    minHeight: 44,
                    justifyContent: "center",
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: 1.5,
                    borderColor: isActive ? colors.primary : colors.border,
                    backgroundColor: isActive ? colors.primary : "transparent",
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={{ color: isActive ? readableTextOn(colors.primary) : colors.foreground, fontSize: 12, fontWeight: isActive ? "600" : "400" }}>
                  {easing.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}

type TextPanelProps = {
  colors: ThemeColorPalette;
  styles: TextPanelStyles;
  onApply: () => void;
  textOverlays: TextOverlayType[];
  setTextOverlays: Dispatch<SetStateAction<TextOverlayType[]>>;
  selectedTextId: string | null;
  setSelectedTextId: Dispatch<SetStateAction<string | null>>;
  selectedOverlay: TextOverlayType | undefined;
  textInput: string;
  setTextInput: Dispatch<SetStateAction<string>>;
  textColor: string;
  setTextColor: Dispatch<SetStateAction<string>>;
  textSize: number;
  setTextSize: Dispatch<SetStateAction<number>>;
  setTextPosition: Dispatch<SetStateAction<TextOverlayType["position"]>>;
  projectTitle: string;
  projectDuration: number | undefined;
  addTextOverlay: () => void;
  updateSelectedText: (updates: Partial<TextOverlayType>) => void;
  deleteSelectedText: () => void;
  onImportCaptions: (cues: readonly CaptionCue[], style: CaptionStyle) => CaptionImportResult;
  onTranscribeCaptions: (language: CaptionLanguage | undefined, signal: AbortSignal) => Promise<readonly CaptionCue[]>;
  onCutCaptions?: (captionIds: readonly string[]) => number | null;
  onSeekToTime?: (timeSec: number) => void;
};

export function TextPanel({
  colors,
  styles,
  onApply,
  textOverlays,
  setTextOverlays,
  selectedTextId,
  setSelectedTextId,
  selectedOverlay,
  textInput,
  setTextInput,
  textColor,
  setTextColor,
  textSize,
  setTextSize,
  setTextPosition,
  projectTitle,
  projectDuration,
  addTextOverlay,
  updateSelectedText,
  deleteSelectedText,
  onImportCaptions,
  onTranscribeCaptions,
  onCutCaptions,
  onSeekToTime,
}: TextPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  // Legacy projects keep their one visible caption in `textInput` with no overlays; export it like the importer does.
  const exportableOverlays = useMemo(
    () => exportableCaptionOverlays(textOverlays, { text: textInput, color: textColor, fontSize: textSize }, projectDuration),
    [textOverlays, textInput, textColor, textSize, projectDuration],
  );

  return (
    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} nestedScrollEnabled keyboardShouldPersistTaps="handled">
      <View style={styles.panelInner}>
        {/* Header: Title + Add button */}
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
          <Text style={[styles.panelTitle, { color: colors.foreground, marginBottom: 0 }]}>テキスト</Text>
          <Pressable
            onPress={addTextOverlay}
            style={({ pressed }) => [
              { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: colors.primary },
              pressed && { opacity: 0.8 },
            ]}
          >
            <IconSymbol name="plus" size={16} color={readableTextOn(colors.primary)} />
            <Text style={{ color: readableTextOn(colors.primary), fontWeight: "600", fontSize: 13 }}>追加</Text>
          </Pressable>
        </View>

        {/* Templates */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>テンプレート</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {TEXT_TEMPLATES.map((tpl) => (
              <Pressable
                key={tpl.id}
                onPress={() => {
                  if (selectedOverlay) {
                    updateSelectedText(tpl.style);
                  } else {
                    // Create new overlay from template
                    const now = Date.now();
                    const overlay: TextOverlayType = {
                      id: `txt_${now}_${Math.random().toString(36).slice(2, 6)}`,
                      text: tpl.label,
                      fontSize: 24,
                      color: "#FFFFFF",
                      position: "center",
                      bold: false,
                      italic: false,
                      x: 50,
                      y: 50,
                      rotation: 0,
                      startTime: 0,
                      endTime: projectDuration ?? 10,
                      ...tpl.style,
                    };
                    setTextOverlays([...textOverlays, overlay]);
                    setSelectedTextId(overlay.id);
                    setTextInput(overlay.text);
                    setTextColor(overlay.color);
                    setTextSize(overlay.fontSize);
                  }
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                }}
                style={({ pressed }) => [
                  styles.templateCard,
                  { borderColor: colors.border, backgroundColor: `${colors.muted}10` },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={{ color: tpl.style.color ?? "#FFF", fontSize: 11, fontWeight: tpl.style.bold ? "700" : "400", fontStyle: tpl.style.italic ? "italic" : "normal" }} numberOfLines={1}>
                  {tpl.label}
                </Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>

        <CaptionPanel
          colors={colors}
          projectTitle={projectTitle}
          projectDuration={projectDuration}
          overlays={exportableOverlays}
          selectedCaption={selectedOverlay && isCaptionOverlay(selectedOverlay) ? selectedOverlay : undefined}
          onImport={onImportCaptions}
          onTranscribe={onTranscribeCaptions}
          onCutCaptions={onCutCaptions}
          onSeekToTime={onSeekToTime}
          onApplyMotion={(patch) => setTextOverlays((prev) => prev.map((overlay) => (isCaptionOverlay(overlay) ? { ...overlay, ...patch } : overlay)))}
          onApplyStyle={(style) => updateSelectedText({
            // Clear optional attributes that are absent from the preset.
            outline: undefined, background: undefined, fontFamily: undefined, shadow: undefined,
            letterSpacing: undefined, lineHeight: undefined, italic: false, alignment: "center",
            ...style,
          })}
        />

        {/* Text list */}
        {textOverlays.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {textOverlays.map((o) => (
                <Pressable
                  key={o.id}
                  onPress={() => {
                    setSelectedTextId(o.id);
                    setTextInput(o.text);
                    setTextColor(o.color);
                    setTextSize(o.fontSize);
                    setTextPosition(o.position);
                  }}
                  style={({ pressed }) => [
                    {
                      paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, borderWidth: 1.5,
                      borderColor: selectedTextId === o.id ? colors.primary : colors.border,
                      backgroundColor: selectedTextId === o.id ? `${colors.primary}15` : "transparent",
                    },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={{ color: selectedTextId === o.id ? accent : colors.foreground, fontSize: 13, fontWeight: "600" }} numberOfLines={1}>
                    {o.text.slice(0, 10)}{o.text.length > 10 ? "..." : ""}
                  </Text>
                </Pressable>
              ))}
            </View>
          </ScrollView>
        )}

        {/* Edit selected or new text */}
        <TextInput
          value={selectedOverlay ? selectedOverlay.text : textInput}
          onChangeText={(val) => {
            if (selectedOverlay) {
              updateSelectedText({ text: val });
            } else {
              setTextInput(val);
            }
          }}
          placeholder="テキストを入力..."
          placeholderTextColor={colors.muted}
          multiline
          style={[
            styles.textInputField,
            {
              color: colors.foreground,
              borderColor: colors.border,
              backgroundColor: colors.background,
              minHeight: 60,
              textAlignVertical: "top",
            },
          ]}
        />

        {/* Font family */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>フォント</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {FONT_FAMILIES.map((font) => {
              const isActive = (selectedOverlay?.fontFamily ?? "system") === font.id;
              return (
                <Pressable
                  key={font.id}
                  onPress={() => {
                    if (selectedOverlay) updateSelectedText({ fontFamily: font.id });
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  }}
                  style={({ pressed }) => [
                    {
                      paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, borderWidth: 1.5,
                      borderColor: isActive ? colors.primary : colors.border,
                      backgroundColor: isActive ? `${colors.primary}15` : "transparent",
                    },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={{ color: isActive ? accent : colors.foreground, fontSize: 13, fontWeight: "600", fontFamily: font.family }}>
                    {font.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        {/* Font size */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>サイズ</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
          <View style={{ flexDirection: "row", gap: 6 }}>
            {FONT_SIZES.map((size) => (
              <Pressable
                key={size}
                onPress={() => {
                  setTextSize(size);
                  if (selectedOverlay) updateSelectedText({ fontSize: size });
                }}
                style={({ pressed }) => [
                  {
                    width: 38, height: 38, borderRadius: 8,
                    alignItems: "center" as const, justifyContent: "center" as const,
                    backgroundColor: (selectedOverlay?.fontSize ?? textSize) === size ? colors.primary : colors.border,
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={{ color: (selectedOverlay?.fontSize ?? textSize) === size ? readableTextOn(colors.primary) : colors.muted, fontWeight: "700", fontSize: 12 }}>
                  {size}
                </Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>

        {/* Style: Bold, Italic, Alignment */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>スタイル</Text>
        <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
          <Pressable
            onPress={() => { if (selectedOverlay) updateSelectedText({ bold: !selectedOverlay.bold }); }}
            style={({ pressed }) => [
              styles.styleToggleBtn,
              { backgroundColor: selectedOverlay?.bold ? colors.primary : colors.border },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text style={{ color: selectedOverlay?.bold ? readableTextOn(colors.primary) : colors.muted, fontWeight: "900", fontSize: 16 }}>B</Text>
          </Pressable>
          <Pressable
            onPress={() => { if (selectedOverlay) updateSelectedText({ italic: !selectedOverlay.italic }); }}
            style={({ pressed }) => [
              styles.styleToggleBtn,
              { backgroundColor: selectedOverlay?.italic ? colors.primary : colors.border },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text style={{ color: selectedOverlay?.italic ? readableTextOn(colors.primary) : colors.muted, fontWeight: "700", fontSize: 16, fontStyle: "italic" }}>I</Text>
          </Pressable>
          <View style={{ width: 1, backgroundColor: colors.border, marginHorizontal: 4 }} />
          {(["left", "center", "right"] as TextAlignment[]).map((align) => {
            const icons: Record<string, string> = { left: "text.alignleft", center: "text.aligncenter", right: "text.alignright" };
            const isActive = (selectedOverlay?.alignment ?? "center") === align;
            return (
              <Pressable
                key={align}
                onPress={() => { if (selectedOverlay) updateSelectedText({ alignment: align }); }}
                style={({ pressed }) => [
                  styles.styleToggleBtn,
                  { backgroundColor: isActive ? colors.primary : colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <IconSymbol name={icons[align] as any} size={16} color={isActive ? readableTextOn(colors.primary) : colors.muted} />
              </Pressable>
            );
          })}
        </View>

        {/* Color */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>カラー</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
          <View style={styles.colorRow}>
            {TEXT_COLORS.map((c) => (
              <Pressable
                key={c}
                onPress={() => {
                  setTextColor(c);
                  if (selectedOverlay) updateSelectedText({ color: c });
                }}
                style={[
                  styles.colorDot,
                  { backgroundColor: c },
                  (selectedOverlay?.color ?? textColor) === c && { borderColor: colors.primary, borderWidth: 2 },
                ]}
              />
            ))}
          </View>
        </ScrollView>

        {/* Advanced options for selected overlay */}
        {selectedOverlay && (
          <>
            {/* Letter spacing */}
            <Text style={[styles.subLabel, { color: colors.muted }]}>文字間隔: {selectedOverlay.letterSpacing ?? 0}px</Text>
            <View style={{ flexDirection: "row", gap: 6, marginBottom: 10 }}>
              {[0, 1, 2, 4, 6, 8, 12].map((ls) => (
                <Pressable
                  key={ls}
                  onPress={() => updateSelectedText({ letterSpacing: ls })}
                  style={({ pressed }) => [
                    styles.miniChip,
                    { backgroundColor: (selectedOverlay.letterSpacing ?? 0) === ls ? colors.primary : colors.border },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={{ color: (selectedOverlay.letterSpacing ?? 0) === ls ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>{ls}</Text>
                </Pressable>
              ))}
            </View>

            {/* Line height */}
            <Text style={[styles.subLabel, { color: colors.muted }]}>行間隔: {(selectedOverlay.lineHeight ?? 1.2).toFixed(1)}</Text>
            <View style={{ flexDirection: "row", gap: 6, marginBottom: 10 }}>
              {[1.0, 1.2, 1.4, 1.6, 1.8, 2.0].map((lh) => (
                <Pressable
                  key={lh}
                  onPress={() => updateSelectedText({ lineHeight: lh })}
                  style={({ pressed }) => [
                    styles.miniChip,
                    { backgroundColor: (selectedOverlay.lineHeight ?? 1.2) === lh ? colors.primary : colors.border },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={{ color: (selectedOverlay.lineHeight ?? 1.2) === lh ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>{lh}</Text>
                </Pressable>
              ))}
            </View>

            {/* Outline */}
            <Text style={[styles.subLabel, { color: colors.muted }]}>縁取り（アウトライン）</Text>
            <View style={{ flexDirection: "row", gap: 6, marginBottom: 4 }}>
              {[0, 1, 2, 3, 4].map((w) => {
                const isActive = (selectedOverlay.outline?.width ?? 0) === w;
                return (
                  <Pressable
                    key={w}
                    onPress={() => updateSelectedText({ outline: w === 0 ? undefined : { color: selectedOverlay.outline?.color ?? "#000000", width: w } })}
                    style={({ pressed }) => [
                      styles.miniChip,
                      { backgroundColor: isActive ? colors.primary : colors.border },
                      pressed && { opacity: 0.7 },
                    ]}
                  >
                    <Text style={{ color: isActive ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>{w === 0 ? "なし" : `${w}px`}</Text>
                  </Pressable>
                );
              })}
            </View>
            {selectedOverlay.outline && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
                <View style={styles.colorRow}>
                  {["#000000", "#FFFFFF", "#FF3B30", "#007AFF", "#FFD60A", "#34C759"].map((c) => (
                    <Pressable
                      key={`outline-${c}`}
                      onPress={() => updateSelectedText({ outline: { ...selectedOverlay.outline!, color: c } })}
                      style={[
                        styles.colorDotSmall,
                        { backgroundColor: c },
                        selectedOverlay.outline?.color === c && { borderColor: colors.primary, borderWidth: 2 },
                      ]}
                    />
                  ))}
                </View>
              </ScrollView>
            )}

            {/* Shadow */}
            <Text style={[styles.subLabel, { color: colors.muted }]}>影（シャドウ）</Text>
            <View style={{ flexDirection: "row", gap: 6, marginBottom: 4 }}>
              <Pressable
                onPress={() => updateSelectedText({ shadow: undefined })}
                style={({ pressed }) => [
                  styles.miniChip,
                  { backgroundColor: !selectedOverlay.shadow ? colors.primary : colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={{ color: !selectedOverlay.shadow ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>なし</Text>
              </Pressable>
              <Pressable
                onPress={() => updateSelectedText({ shadow: { color: "rgba(0,0,0,0.5)", offsetX: 2, offsetY: 2, blur: 4 } })}
                style={({ pressed }) => [
                  styles.miniChip,
                  { backgroundColor: selectedOverlay.shadow && selectedOverlay.shadow.blur <= 4 ? colors.primary : colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={{ color: selectedOverlay.shadow && selectedOverlay.shadow.blur <= 4 ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>軽い</Text>
              </Pressable>
              <Pressable
                onPress={() => updateSelectedText({ shadow: { color: "rgba(0,0,0,0.7)", offsetX: 4, offsetY: 4, blur: 8 } })}
                style={({ pressed }) => [
                  styles.miniChip,
                  { backgroundColor: selectedOverlay.shadow && selectedOverlay.shadow.blur > 4 && selectedOverlay.shadow.blur <= 8 ? colors.primary : colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={{ color: selectedOverlay.shadow && selectedOverlay.shadow.blur > 4 && selectedOverlay.shadow.blur <= 8 ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>中</Text>
              </Pressable>
              <Pressable
                onPress={() => updateSelectedText({ shadow: { color: "rgba(0,0,0,0.9)", offsetX: 6, offsetY: 6, blur: 16 } })}
                style={({ pressed }) => [
                  styles.miniChip,
                  { backgroundColor: selectedOverlay.shadow && selectedOverlay.shadow.blur > 8 ? colors.primary : colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={{ color: selectedOverlay.shadow && selectedOverlay.shadow.blur > 8 ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>強い</Text>
              </Pressable>
            </View>
            {selectedOverlay.shadow && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
                <View style={styles.colorRow}>
                  {["rgba(0,0,0,0.7)", "rgba(255,255,255,0.5)", "#FF3B30", "#007AFF", "#00FF88"].map((c, i) => (
                    <Pressable
                      key={`shadow-${i}`}
                      onPress={() => updateSelectedText({ shadow: { ...selectedOverlay.shadow!, color: c } })}
                      style={[
                        styles.colorDotSmall,
                        { backgroundColor: c },
                        selectedOverlay.shadow?.color === c && { borderColor: colors.primary, borderWidth: 2 },
                      ]}
                    />
                  ))}
                </View>
              </ScrollView>
            )}

            {/* Background highlight */}
            <Text style={[styles.subLabel, { color: colors.muted }]}>背景ハイライト</Text>
            <View style={{ flexDirection: "row", gap: 6, marginBottom: 10 }}>
              <Pressable
                onPress={() => updateSelectedText({ background: undefined })}
                style={({ pressed }) => [
                  styles.miniChip,
                  { backgroundColor: !selectedOverlay.background ? colors.primary : colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={{ color: !selectedOverlay.background ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>なし</Text>
              </Pressable>
              {[
                { label: "黒", bg: { color: "#000000", opacity: 0.6, paddingH: 10, paddingV: 4, borderRadius: 4 } },
                { label: "白", bg: { color: "#FFFFFF", opacity: 0.7, paddingH: 10, paddingV: 4, borderRadius: 4 } },
                { label: "青", bg: { color: "#007AFF", opacity: 0.8, paddingH: 12, paddingV: 6, borderRadius: 6 } },
                { label: "赤", bg: { color: "#FF3B30", opacity: 0.8, paddingH: 12, paddingV: 6, borderRadius: 6 } },
                { label: "丸", bg: { color: "#000000", opacity: 0.5, paddingH: 16, paddingV: 8, borderRadius: 20 } },
              ].map((opt) => {
                const isActive = selectedOverlay.background?.color === opt.bg.color && selectedOverlay.background?.borderRadius === opt.bg.borderRadius;
                return (
                  <Pressable
                    key={opt.label}
                    onPress={() => updateSelectedText({ background: opt.bg })}
                    style={({ pressed }) => [
                      styles.miniChip,
                      { backgroundColor: isActive ? colors.primary : colors.border },
                      pressed && { opacity: 0.7 },
                    ]}
                  >
                    <Text style={{ color: isActive ? readableTextOn(colors.primary) : colors.muted, fontSize: 11, fontWeight: "600" }}>{opt.label}</Text>
                  </Pressable>
                );
              })}
            </View>

            {/* Animation In */}
            <Text style={[styles.subLabel, { color: colors.muted }]}>入場アニメーション</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
              <View style={{ flexDirection: "row", gap: 6 }}>
                {TEXT_ANIMATION_PRESETS.map((anim) => {
                  const isActive = (selectedOverlay.animationIn?.type ?? "none") === anim.type;
                  return (
                    <Pressable
                      key={`in-${anim.type}`}
                      onPress={() => {
                        const previous = selectedOverlay.animationIn;
                        updateSelectedText({
                          animationIn: anim.type === "none" ? undefined : {
                            type: anim.type,
                            duration: previous?.duration ?? 0.5,
                            ...(previous?.easing ? { easing: previous.easing } : {}),
                          },
                        });
                        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                      }}
                      style={({ pressed }) => [
                        styles.animChip,
                        { borderColor: isActive ? colors.primary : colors.border, backgroundColor: isActive ? `${colors.primary}15` : "transparent" },
                        pressed && { opacity: 0.7 },
                      ]}
                    >
                      <Text style={{ color: isActive ? accent : colors.foreground, fontSize: 11, fontWeight: isActive ? "600" : "400" }}>
                        {anim.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
            {selectedOverlay.animationIn && (
              <>
                <AnimationDurationStepper
                  colors={colors}
                  label="入場の長さ"
                  value={selectedOverlay.animationIn.duration}
                  onChange={(duration) => updateSelectedText({ animationIn: { ...selectedOverlay.animationIn!, duration } })}
                />
                {selectedOverlay.animationIn.type !== "none" && (
                  <EasingChipRow
                    colors={colors}
                    label="入場のイージング"
                    animationType={selectedOverlay.animationIn.type}
                    selected={selectedOverlay.animationIn.easing}
                    onSelect={(easing) => updateSelectedText({ animationIn: { ...selectedOverlay.animationIn!, easing } })}
                  />
                )}
              </>
            )}

            {/* Animation Out */}
            <Text style={[styles.subLabel, { color: colors.muted }]}>退場アニメーション</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
              <View style={{ flexDirection: "row", gap: 6 }}>
                {TEXT_ANIMATION_PRESETS.map((anim) => {
                  const isActive = (selectedOverlay.animationOut?.type ?? "none") === anim.type;
                  return (
                    <Pressable
                      key={`out-${anim.type}`}
                      onPress={() => {
                        const previous = selectedOverlay.animationOut;
                        updateSelectedText({
                          animationOut: anim.type === "none" ? undefined : {
                            type: anim.type,
                            duration: previous?.duration ?? 0.5,
                            ...(previous?.easing ? { easing: previous.easing } : {}),
                          },
                        });
                        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                      }}
                      style={({ pressed }) => [
                        styles.animChip,
                        { borderColor: isActive ? colors.primary : colors.border, backgroundColor: isActive ? `${colors.primary}15` : "transparent" },
                        pressed && { opacity: 0.7 },
                      ]}
                    >
                      <Text style={{ color: isActive ? accent : colors.foreground, fontSize: 11, fontWeight: isActive ? "600" : "400" }}>
                        {anim.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
            {selectedOverlay.animationOut && (
              <>
                <AnimationDurationStepper
                  colors={colors}
                  label="退場の長さ"
                  value={selectedOverlay.animationOut.duration}
                  onChange={(duration) => updateSelectedText({ animationOut: { ...selectedOverlay.animationOut!, duration } })}
                />
                {selectedOverlay.animationOut.type !== "none" && (
                  <EasingChipRow
                    colors={colors}
                    label="退場のイージング"
                    animationType={selectedOverlay.animationOut.type}
                    selected={selectedOverlay.animationOut.easing}
                    onSelect={(easing) => updateSelectedText({ animationOut: { ...selectedOverlay.animationOut!, easing } })}
                  />
                )}
              </>
            )}

            {/* Word highlight (karaoke) */}
            <Text style={[styles.subLabel, { color: colors.foreground }]}>単語ハイライト</Text>
            <View style={{ marginBottom: 10 }}>
              <WordHighlightControls
                colors={colors}
                value={selectedOverlay.wordHighlight}
                onChange={(wordHighlight) => updateSelectedText({ wordHighlight })}
              />
            </View>

            {/* Position controls with slider + fine buttons + number input */}
            <Text style={[styles.subLabel, { color: colors.muted }]}>位置調整（プレビュー上でドラッグも可能）</Text>

            {/* X Position */}
            <View style={styles.sliderRow}>
              <Text style={[styles.sliderLabel, { color: colors.muted }]}>X</Text>
              <Pressable onPress={() => updateSelectedText({ x: Math.max(0, selectedOverlay.x - 1) })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
              </Pressable>
              <View style={styles.sliderTrack}>
                <View
                  style={[styles.sliderFill, { width: `${selectedOverlay.x}%`, backgroundColor: colors.primary }]}
                />
                <View
                  style={[styles.sliderThumb, { left: `${selectedOverlay.x}%`, backgroundColor: colors.primary }]}
                  onStartShouldSetResponder={() => true}
                  onMoveShouldSetResponder={() => true}
                  onResponderMove={(evt) => {
                    const touch = evt.nativeEvent;
                    // Use pageX relative approach
                    const newX = Math.max(0, Math.min(100, selectedOverlay.x + (touch.locationX - 10) * 0.5));
                    updateSelectedText({ x: Math.round(newX * 10) / 10 });
                  }}
                />
              </View>
              <Pressable onPress={() => updateSelectedText({ x: Math.min(100, selectedOverlay.x + 1) })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
              </Pressable>
              <TextInput
                value={String(Math.round(selectedOverlay.x * 10) / 10)}
                onChangeText={(val) => {
                  const n = parseFloat(val);
                  if (!isNaN(n)) updateSelectedText({ x: Math.max(0, Math.min(100, n)) });
                }}
                keyboardType="numeric"
                style={[styles.numberInput, { color: colors.foreground, borderColor: colors.border }]}
              />
              <Text style={{ color: colors.muted, fontSize: 11 }}>%</Text>
            </View>

            {/* Y Position */}
            <View style={styles.sliderRow}>
              <Text style={[styles.sliderLabel, { color: colors.muted }]}>Y</Text>
              <Pressable onPress={() => updateSelectedText({ y: Math.max(0, selectedOverlay.y - 1) })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
              </Pressable>
              <View style={styles.sliderTrack}>
                <View
                  style={[styles.sliderFill, { width: `${selectedOverlay.y}%`, backgroundColor: colors.primary }]}
                />
                <View
                  style={[styles.sliderThumb, { left: `${selectedOverlay.y}%`, backgroundColor: colors.primary }]}
                  onStartShouldSetResponder={() => true}
                  onMoveShouldSetResponder={() => true}
                  onResponderMove={(evt) => {
                    const touch = evt.nativeEvent;
                    const newY = Math.max(0, Math.min(100, selectedOverlay.y + (touch.locationX - 10) * 0.5));
                    updateSelectedText({ y: Math.round(newY * 10) / 10 });
                  }}
                />
              </View>
              <Pressable onPress={() => updateSelectedText({ y: Math.min(100, selectedOverlay.y + 1) })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
              </Pressable>
              <TextInput
                value={String(Math.round(selectedOverlay.y * 10) / 10)}
                onChangeText={(val) => {
                  const n = parseFloat(val);
                  if (!isNaN(n)) updateSelectedText({ y: Math.max(0, Math.min(100, n)) });
                }}
                keyboardType="numeric"
                style={[styles.numberInput, { color: colors.foreground, borderColor: colors.border }]}
              />
              <Text style={{ color: colors.muted, fontSize: 11 }}>%</Text>
            </View>

            {/* Rotation */}
            <View style={styles.sliderRow}>
              <Text style={[styles.sliderLabel, { color: colors.muted }]}>角度</Text>
              <Pressable onPress={() => updateSelectedText({ rotation: selectedOverlay.rotation - 1 })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
              </Pressable>
              <View style={styles.sliderTrack}>
                <View
                  style={[styles.sliderFill, { width: `${((selectedOverlay.rotation + 360) % 720) / 7.2}%`, backgroundColor: colors.warning }]}
                />
                <View
                  style={[styles.sliderThumb, { left: `${((selectedOverlay.rotation + 360) % 720) / 7.2}%`, backgroundColor: colors.warning }]}
                  onStartShouldSetResponder={() => true}
                  onMoveShouldSetResponder={() => true}
                  onResponderMove={(evt) => {
                    const touch = evt.nativeEvent;
                    const newRot = Math.max(-360, Math.min(360, selectedOverlay.rotation + (touch.locationX - 10) * 1));
                    updateSelectedText({ rotation: Math.round(newRot) });
                  }}
                />
              </View>
              <Pressable onPress={() => updateSelectedText({ rotation: selectedOverlay.rotation + 1 })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
              </Pressable>
              <TextInput
                value={String(selectedOverlay.rotation)}
                onChangeText={(val) => {
                  const n = parseFloat(val);
                  if (!isNaN(n)) updateSelectedText({ rotation: Math.max(-360, Math.min(360, n)) });
                }}
                keyboardType="numbers-and-punctuation"
                style={[styles.numberInput, { color: colors.foreground, borderColor: colors.border }]}
              />
              <Text style={{ color: colors.muted, fontSize: 11 }}>°</Text>
            </View>

            {/* Quick rotation presets */}
            <View style={{ flexDirection: "row", gap: 6, marginBottom: 10 }}>
              {[-180, -90, -45, 0, 45, 90, 180].map((deg) => (
                <Pressable
                  key={deg}
                  onPress={() => updateSelectedText({ rotation: deg })}
                  style={({ pressed }) => [
                    styles.miniChip,
                    { backgroundColor: selectedOverlay.rotation === deg ? colors.primary : colors.border },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={{ color: selectedOverlay.rotation === deg ? readableTextOn(colors.primary) : colors.muted, fontSize: 10, fontWeight: "700" }}>
                    {deg}°
                  </Text>
                </Pressable>
              ))}
            </View>

            {/* Scale (new) */}
            <View style={styles.sliderRow}>
              <Text style={[styles.sliderLabel, { color: colors.muted }]}>拡縮</Text>
              <Pressable onPress={() => {
                const cur = selectedOverlay.fontSize;
                if (cur > 8) updateSelectedText({ fontSize: cur - 1 });
              }} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
              </Pressable>
              <View style={styles.sliderTrack}>
                <View
                  style={[styles.sliderFill, { width: `${Math.min((selectedOverlay.fontSize / 72) * 100, 100)}%`, backgroundColor: colors.success }]}
                />
              </View>
              <Pressable onPress={() => {
                const cur = selectedOverlay.fontSize;
                if (cur < 120) updateSelectedText({ fontSize: cur + 1 });
              }} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
              </Pressable>
              <TextInput
                value={String(selectedOverlay.fontSize)}
                onChangeText={(val) => {
                  const n = parseInt(val);
                  if (!isNaN(n) && n >= 8 && n <= 120) updateSelectedText({ fontSize: n });
                }}
                keyboardType="numeric"
                style={[styles.numberInput, { color: colors.foreground, borderColor: colors.border }]}
              />
              <Text style={{ color: colors.muted, fontSize: 11 }}>px</Text>
            </View>

            {/* Delete button */}
            <Pressable
              onPress={deleteSelectedText}
              style={({ pressed }) => [
                { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 10, borderRadius: 10, backgroundColor: `${colors.error}15`, borderWidth: 1, borderColor: colors.error, marginBottom: 8 },
                pressed && { opacity: 0.7 },
              ]}
            >
              <IconSymbol name="trash" size={16} color={colors.error} />
              <Text style={{ color: colors.error, fontWeight: "600", fontSize: 14 }}>このテキストを削除</Text>
            </Pressable>
          </>
        )}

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
      </View>
    </ScrollView>
  );
}
