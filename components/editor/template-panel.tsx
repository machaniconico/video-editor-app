import { useState } from "react";
import { AccessibilityInfo, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import * as Haptics from "expo-haptics";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { CAPTION_STYLE_PRESETS } from "@/lib/auto-captions";
import { LOUDNESS_PRESETS, TRANSITION_PRESETS } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import {
  SNS_STYLE_TEMPLATES,
  type ApplySnsTemplateOptions,
  type AspectRatio,
  type SnsStyleTemplate,
  type SnsTemplateCategory,
} from "@/lib/sns-templates";

const CATEGORIES: readonly { id: "all" | SnsTemplateCategory; label: string }[] = [
  { id: "all", label: "すべて" },
  { id: "shorts", label: "ショート" },
  { id: "vlog", label: "Vlog" },
  { id: "youtube", label: "YouTube" },
  { id: "promo", label: "商品紹介" },
];

/** Height of the frame glyph inside the ratio pill. */
const GLYPH_HEIGHT = 12;

function tapFeedback() {
  if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

function ratioWidth(ratio: AspectRatio): number {
  const [width, height] = ratio.split(":").map(Number);
  return Math.round((GLYPH_HEIGHT * width) / height);
}

/** What one tap configures, in the order a creator notices it on screen. */
function templateFeatures(template: SnsStyleTemplate, includeTitleCard: boolean): string[] {
  const loudness = LOUDNESS_PRESETS.find(({ target }) => target === template.loudnessTarget);
  const caption = CAPTION_STYLE_PRESETS.find(({ id }) => id === template.captionStyle.presetId);
  const transition = TRANSITION_PRESETS.find(({ type }) => type === template.transition?.type);
  return [
    `ルック ${template.filter?.name ?? "オリジナル"}`,
    ...(loudness ? [`音量 ${loudness.lufs} LUFS`] : []),
    ...(caption ? [`字幕 ${caption.label}`] : []),
    ...(template.captionStyle.wordHighlight?.enabled ? ["カラオケ強調"] : []),
    ...(transition ? [`切替 ${transition.label}`] : []),
    ...(includeTitleCard && template.titleCard ? [`タイトル「${template.titleCard.text}」`] : []),
  ];
}

type TemplatePanelProps = {
  colors: ThemeColorPalette;
  /** Applies the template as one undo step; false when the project already matched it. */
  onApplyTemplate: (template: SnsStyleTemplate, options: ApplySnsTemplateOptions) => boolean;
  /** Changes on undo / redo / open, so an outdated "applied" message is dropped. */
  revision: string;
};

export function TemplatePanel({ colors, onApplyTemplate, revision }: TemplatePanelProps) {
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]["id"]>("all");
  const [includeTitleCard, setIncludeTitleCard] = useState(false);
  const [status, setStatus] = useState<{ text: string; revision: string } | null>(null);
  const statusText = status && status.revision === revision ? status.text : "";

  const accent = readableAccentOn(colors.surface, colors.primary);
  const toggleAccent = readableAccentOn(blendOver(colors.surface, colors.primary, 0x22 / 255), colors.primary);
  const templates = SNS_STYLE_TEMPLATES.filter((template) => category === "all" || template.category === category);

  const apply = (template: SnsStyleTemplate) => {
    tapFeedback();
    const changed = onApplyTemplate(template, { includeTitleCard });
    const text = changed
      ? `「${template.name}」を適用しました（元に戻すで解除可）`
      : `「${template.name}」はすでに適用されています`;
    setStatus({ text, revision });
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(text);
  };

  return (
    <View style={local.root}>
      <ScrollView style={local.scroll} contentContainerStyle={local.content} nestedScrollEnabled>
        <Text accessibilityRole="header" style={[local.title, { color: colors.foreground }]}>テンプレート</Text>

        {/* One scrolling row: the portrait panel is short, and a wrapped row pushes the cards out of view. */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={local.chipRow}>
          {CATEGORIES.map(({ id, label }) => {
            const selected = category === id;
            return (
              <Pressable
                key={id}
                testID={`template-category-${id}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                aria-pressed={Platform.OS === "web" ? selected : undefined}
                onPress={() => {
                  setCategory(id);
                  tapFeedback();
                }}
                style={({ pressed }) => [
                  local.chip,
                  {
                    backgroundColor: selected ? colors.primary : "transparent",
                    borderColor: selected ? colors.primary : colors.border,
                  },
                  pressed && local.pressed,
                ]}
              >
                <Text style={[local.chipText, { color: selected ? readableTextOn(colors.primary) : colors.foreground }]}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        <Pressable
          testID="template-title-card-toggle"
          accessibilityRole="switch"
          accessibilityState={{ checked: includeTitleCard }}
          aria-checked={includeTitleCard}
          onPress={() => {
            setIncludeTitleCard((value) => !value);
            tapFeedback();
          }}
          style={({ pressed }) => [
            local.chip,
            local.toggle,
            {
              backgroundColor: includeTitleCard ? `${colors.primary}22` : "transparent",
              borderColor: includeTitleCard ? colors.primary : colors.border,
            },
            pressed && local.pressed,
          ]}
        >
          <IconSymbol
            name={includeTitleCard ? "checkmark" : "plus"}
            size={16}
            color={includeTitleCard ? toggleAccent : colors.foreground}
          />
          <Text style={[local.chipText, { color: includeTitleCard ? toggleAccent : colors.foreground }]}>
            イントロタイトルを追加
          </Text>
        </Pressable>

        {templates.map((template) => (
          <View
            key={template.id}
            testID={`template-card-${template.id}`}
            style={[local.card, { borderColor: colors.border, backgroundColor: blendOver(colors.surface, colors.foreground, 0.04) }]}
          >
            <View style={[local.accentBar, { backgroundColor: template.accentColor }]} />
            <View style={local.cardBody}>
              <View style={local.cardHeader}>
                <Text style={[local.name, { color: colors.foreground }]}>{template.name}</Text>
                <View accessible accessibilityLabel={`縦横比 ${template.aspectRatio}`} style={[local.ratioPill, { borderColor: colors.border }]}>
                  <View style={[local.ratioGlyph, { width: ratioWidth(template.aspectRatio), borderColor: colors.foreground }]} />
                  <Text style={[local.ratioText, { color: colors.foreground }]}>{template.aspectRatio}</Text>
                </View>
              </View>
              <Text style={[local.summary, { color: colors.muted }]}>{template.summary}</Text>
              <View style={local.cardFooter}>
                <View style={local.tags}>
                  {templateFeatures(template, includeTitleCard).map((feature) => (
                    <Text key={feature} style={[local.tag, { color: colors.foreground, backgroundColor: colors.background }]}>
                      {feature}
                    </Text>
                  ))}
                </View>
                <Pressable
                  testID={`template-apply-${template.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`「${template.name}」を適用`}
                  onPress={() => apply(template)}
                  style={({ pressed }) => [local.applyButton, { borderColor: accent }, pressed && local.pressed]}
                >
                  <Text style={[local.applyText, { color: accent }]}>適用</Text>
                </Pressable>
              </View>
            </View>
          </View>
        ))}
        <Text style={[local.note, { color: colors.muted }]}>
          字幕の装飾はいまある字幕に、切替効果はクリップが2つ以上のときに反映します。
        </Text>
      </ScrollView>

      {/* Outside the scroll view so it stays visible, and always mounted so changes are announced. */}
      <View style={statusText ? [local.status, { borderTopColor: colors.border }] : null}>
        <Text
          testID="template-status"
          accessibilityLiveRegion="polite"
          aria-live="polite"
          style={statusText ? [local.statusText, { color: colors.foreground }] : null}
        >
          {statusText}
        </Text>
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  scroll: { flex: 1 },
  content: { padding: 12, gap: 8 },
  title: { fontSize: 18, fontWeight: "700" },
  note: { fontSize: 12, lineHeight: 18 },
  chipRow: { gap: 8 },
  chip: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
    borderRadius: 22,
    borderWidth: 1,
  },
  chipText: { fontSize: 13, fontWeight: "600" },
  toggle: { flexDirection: "row", gap: 6, alignSelf: "flex-start" },
  pressed: { opacity: 0.7 },
  card: { flexDirection: "row", borderWidth: 1, borderRadius: 12, overflow: "hidden" },
  accentBar: { width: 4 },
  cardBody: { flex: 1, minWidth: 0, padding: 10, gap: 6 },
  cardHeader: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 },
  name: { flex: 1, fontSize: 15, fontWeight: "700", lineHeight: 22 },
  ratioPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 11,
    paddingHorizontal: 8,
    height: 22,
  },
  ratioGlyph: { height: GLYPH_HEIGHT, borderWidth: 1.5, borderRadius: 2 },
  ratioText: { fontSize: 12, fontWeight: "700", fontVariant: ["tabular-nums"] },
  summary: { fontSize: 12, lineHeight: 18 },
  cardFooter: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  tags: { flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", gap: 4 },
  tag: { fontSize: 11, lineHeight: 16, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, overflow: "hidden" },
  applyButton: {
    minWidth: 64,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
    borderWidth: 1,
    borderRadius: 10,
  },
  applyText: { fontSize: 14, fontWeight: "700" },
  status: { borderTopWidth: 0.5, paddingHorizontal: 12, paddingVertical: 8 },
  statusText: { fontSize: 12, lineHeight: 18, fontWeight: "600" },
});
