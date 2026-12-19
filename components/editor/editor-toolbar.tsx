import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { Pressable, ScrollView, Text, View, useWindowDimensions } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import type { PanelType } from "./editor-options";
import { editorStyles as styles } from "./editor-styles";

const TOOLBAR_GROUPS = [
  {
    id: "edit",
    icon: "scissors" as const,
    label: "編集",
    items: [
      { key: "trim" as PanelType, icon: "scissors" as const, label: "トリミング" },
      { key: "speed" as PanelType, icon: "speedometer" as const, label: "速度" },
      { key: "frame" as PanelType, icon: "rectangle.on.rectangle" as const, label: "フレーム" },
    ],
  },
  {
    id: "look",
    icon: "wand.and.stars" as const,
    label: "見た目",
    items: [
      { key: "template" as PanelType, icon: "rectangle.3.group" as const, label: "テンプレート" },
      { key: "filter" as PanelType, icon: "wand.and.stars" as const, label: "フィルター" },
      { key: "color" as PanelType, icon: "slider.horizontal.3" as const, label: "カラー" },
      { key: "adjustment" as PanelType, icon: "square.on.square.dashed" as const, label: "調整レイヤー" },
      { key: "effects" as PanelType, icon: "sparkles" as const, label: "エフェクト" },
    ],
  },
  {
    id: "text",
    icon: "textformat" as const,
    label: "テキスト",
    items: [
      { key: "text" as PanelType, icon: "textformat" as const, label: "テキスト" },
      { key: "sticker" as PanelType, icon: "face.smiling" as const, label: "ステッカー" },
    ],
  },
  {
    id: "audio",
    icon: "music.note" as const,
    label: "音声",
    items: [
      { key: "music" as PanelType, icon: "music.note" as const, label: "BGM" },
      { key: "audio-tools" as PanelType, icon: "waveform" as const, label: "音声ツール" },
      { key: "mixer" as PanelType, icon: "slider.vertical.3" as const, label: "ミキサー" },
      { key: "loudness" as PanelType, icon: "speaker.wave.3" as const, label: "ラウドネス" },
    ],
  },
  {
    id: "clip",
    icon: "film" as const,
    label: "クリップ",
    items: [
      { key: "clip-tools" as PanelType, icon: "wrench" as const, label: "クリップツール" },
      { key: "transition" as PanelType, icon: "arrow.right.arrow.left" as const, label: "切替効果" },
      { key: "keyframe" as PanelType, icon: "diamond" as const, label: "キーフレーム" },
      { key: "mask" as PanelType, icon: "square.dashed" as const, label: "マスク" },
      { key: "fx-control" as PanelType, icon: "list.bullet" as const, label: "FXコントロール" },
    ],
  },
  {
    id: "markers",
    icon: "flag" as const,
    label: "マーカー",
    items: [
      { key: "markers" as PanelType, icon: "flag" as const, label: "マーカー＋メモ" },
    ],
  },
];

type EditorToolbarProps = {
  colors: ThemeColorPalette;
  isLandscape: boolean;
  expandedGroup: string | null;
  setExpandedGroup: (group: string | null) => void;
  activePanel: PanelType;
  openPanel: (panel: PanelType) => void;
};

export function EditorToolbar({
  colors, isLandscape, expandedGroup, setExpandedGroup, activePanel, openPanel,
}: EditorToolbarProps) {
  // The toolbar surface is dark in both schemes, so the light-scheme primary (#6C5CE7) is only 3.66:1 on it.
  // Active labels use the primary lightened just enough for 4.5:1 (unchanged for the dark-scheme primary).
  const accentOnSurface = readableAccentOn(colors.surface, colors.primary);
  const accentOnActiveChip = readableAccentOn(blendOver(colors.surface, colors.primary, 0x15 / 255), colors.primary);
  return (
    <View style={{ backgroundColor: colors.surface, borderTopWidth: 0.5, borderTopColor: colors.border, borderLeftWidth: isLandscape ? 0.5 : 0, borderLeftColor: colors.border }}>
      {/* Sub-items row (shown when a group is expanded) */}
      {expandedGroup && (() => {
        const subItems = TOOLBAR_GROUPS.find((g) => g.id === expandedGroup)?.items.map((tool) => (
          <Pressable
            key={tool.key}
            {...(tool.key === "adjustment" || tool.key === "template" ? {
              testID: `editor-tool-${tool.key}`,
              accessibilityRole: "button" as const,
              accessibilityLabel: tool.label,
              accessibilityState: { selected: activePanel === tool.key },
            } : {})}
            onPress={() => {
              openPanel(tool.key);
              setExpandedGroup(null);
            }}
            style={({ pressed }) => [
              styles.subToolBtn,
              (tool.key === "adjustment" || tool.key === "template") && { minWidth: 44, minHeight: 44 },
              activePanel === tool.key && { backgroundColor: `${colors.primary}15` },
              pressed && { opacity: 0.6 },
            ]}
          >
            <IconSymbol
              name={tool.icon}
              size={18}
              color={activePanel === tool.key ? accentOnActiveChip : colors.foreground}
            />
            <Text style={[styles.subToolLabel, { color: activePanel === tool.key ? accentOnActiveChip : colors.foreground }]}>
              {tool.label}
            </Text>
          </Pressable>
        ));
        // "look" keeps the wrapping layout (landscape side panel); other groups scroll horizontally so 5 items fit 320px.
        return expandedGroup === "look" ? (
          <View style={[
            styles.subToolbar,
            { borderBottomColor: colors.border },
            { flexWrap: "wrap", maxWidth: isLandscape ? 280 : undefined },
          ]}>
            {subItems}
          </View>
        ) : (
          <View style={{ borderBottomWidth: 0.5, borderBottomColor: colors.border }}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.subToolbarContent}
            >
              {subItems}
            </ScrollView>
          </View>
        );
      })()}

      {/* Main group bar */}
      <View style={[isLandscape ? styles.toolbarLandscape : styles.toolbar]}>
        {TOOLBAR_GROUPS.map((group) => {
          const isExpanded = expandedGroup === group.id;
          const hasActiveChild = group.items.some((i) => i.key === activePanel);
          return (
            <Pressable
              key={group.id}
              onPress={() => {
                if (group.items.length === 1) {
                  openPanel(group.items[0].key);
                  setExpandedGroup(null);
                } else {
                  setExpandedGroup(isExpanded ? null : group.id);
                }
              }}
              style={({ pressed }) => [
                isLandscape ? styles.toolBtnLandscape : styles.toolBtn,
                pressed && { opacity: 0.6 },
              ]}
            >
              <IconSymbol
                name={group.icon}
                size={isLandscape ? 22 : 24}
                color={isExpanded || hasActiveChild ? accentOnSurface : colors.muted}
              />
              <Text
                style={[
                  styles.toolLabel,
                  { color: isExpanded || hasActiveChild ? accentOnSurface : colors.muted },
                  isLandscape && { fontSize: 9 },
                ]}
              >
                {group.label}
              </Text>
              {isExpanded && (
                <View style={[styles.groupIndicator, { backgroundColor: colors.primary }]} />
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

type EditorHeaderProps = {
  colors: ThemeColorPalette;
  isLandscape: boolean;
  title: string;
  onBack: () => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  goToExport: () => void;
  onOpenIndex: () => void;
  onOpenShortcuts: () => void;
};

export function EditorHeader({
  colors, isLandscape, title, onBack, undo, redo, canUndo, canRedo, goToExport, onOpenIndex, onOpenShortcuts,
}: EditorHeaderProps) {
  const { width, fontScale } = useWindowDimensions();
  const compact = width < 344 + 100 * fontScale;
  return (
    <View style={[isLandscape ? styles.topBarLandscape : styles.topBar, { borderBottomColor: colors.border }]}>
      <Pressable
        onPress={onBack}
        style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
      >
        <IconSymbol name="arrow.left" size={isLandscape ? 20 : 22} color={colors.foreground} />
      </Pressable>
      <Text
        style={[isLandscape ? styles.topBarTitleLandscape : styles.topBarTitle, { color: colors.foreground }]}
        numberOfLines={1}
      >
        {title}
      </Text>
      {isLandscape && !compact && <OrientationBadge colors={colors} />}
      <Pressable accessibilityRole="button" accessibilityLabel="索引" onPress={onOpenIndex}
        style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}>
        <MaterialIcons name="search" size={21} color={colors.foreground} />
        {!compact && <Text style={{ color: colors.foreground, fontSize: 11 }}>索引</Text>}
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="キーボードショートカット一覧"
        testID="editor-shortcuts-help-button" onPress={onOpenShortcuts}
        style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}>
        <Text style={{ color: colors.foreground, fontSize: 20, fontWeight: "600" }}>?</Text>
      </Pressable>
      <View style={styles.undoRedoGroup}>
        <Pressable
          onPress={undo}
          disabled={!canUndo}
          style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
        >
          <IconSymbol name="arrow.uturn.backward" size={isLandscape ? 18 : 20} color={canUndo ? colors.foreground : colors.muted} />
        </Pressable>
        <Pressable
          onPress={redo}
          disabled={!canRedo}
          style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
        >
          <IconSymbol name="arrow.uturn.forward" size={isLandscape ? 18 : 20} color={canRedo ? colors.foreground : colors.muted} />
        </Pressable>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="エクスポート"
        onPress={goToExport}
        style={({ pressed }) => [
          styles.exportBtn,
          compact && { width: 44, paddingHorizontal: 0 },
          { backgroundColor: colors.primary },
          pressed && { transform: [{ scale: 0.97 }], opacity: 0.9 },
        ]}
      >
        {compact ? <IconSymbol name="square.and.arrow.up" size={20} color={readableTextOn(colors.primary)} /> :
          <Text style={[styles.exportBtnText, { color: readableTextOn(colors.primary) }]}>エクスポート</Text>}
      </Pressable>
    </View>
  );
}

function OrientationBadge({ colors }: { colors: ThemeColorPalette }) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0x30 / 255), colors.primary);
  return (
    <View
      style={[
        styles.orientationBadge,
        { backgroundColor: `${colors.primary}30`, borderColor: colors.primary },
      ]}
    >
      <IconSymbol
        name="rectangle.landscape.rotate"
        size={14}
        color={accent}
      />
      <Text style={[styles.orientationText, { color: accent }]}>
        横向き
      </Text>
    </View>
  );
}
