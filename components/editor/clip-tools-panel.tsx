import { useState } from "react";
import { Text, TextInput, View, Pressable, ScrollView, type TextStyle, type ViewStyle } from "react-native";
import * as Haptics from "expo-haptics";

import { ChromaKeyControls } from "@/components/editor/mask-fx-panels";
import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { ClipAlignEdge } from "@/lib/clip-align-playhead";
import { frameNudgeStep, NUDGE_COARSE_SEC } from "@/lib/clip-nudge";
import type { ClipSwapAvailability, ClipSwapDirection } from "@/lib/clip-reorder";
import { sanitizeClipTiming } from "@/lib/timeline-seek";
import { isCompoundClip } from "@/lib/compound-clips";
import { MAX_CLIP_NOTE_LENGTH, TRACK_COLOR_PALETTE, sanitizeClipLabelColor, sanitizeClipNote, type ClipMetaPatch } from "@/lib/clip-meta";
import type { ClipTrackMoveAvailability } from "@/lib/clip-track-move";
import type { TrackMoveDirection } from "@/lib/track-meta";
import { isClipMuted } from "@/lib/clip-mute";
import { isClipDisabled } from "@/lib/clip-disable";
import { BLEND_MODE_LABELS, type TimelineTrack } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

/** Subset of the editor screen's stylesheet used by the clip tools panel. */
type ClipToolsPanelStyles = {
  panelInner: ViewStyle;
  panelTitle: TextStyle;
  effectRow: ViewStyle;
  subLabel: TextStyle;
  miniChip: ViewStyle;
  animChip: ViewStyle;
  sliderRow: ViewStyle;
  sliderLabel: TextStyle;
  sliderTrack: ViewStyle;
  sliderFill: ViewStyle;
  fineBtn: ViewStyle;
  applyBtn: ViewStyle;
  applyBtnText: TextStyle;
};

type ClipToolsPanelProps = {
  colors: ThemeColorPalette;
  styles: ClipToolsPanelStyles;
  onApply: () => void;
  attributes: { copy: () => void; paste?: () => void; reset?: () => void };
  isLocked?: boolean;
  onUpdateClipMeta: (patch: ClipMetaPatch) => void;
  onSelectSameLabelColor?: (color: string) => void;
  trackMove?: ClipTrackMoveAvailability | null;
  currentTrackLabel?: string;
  onAlignClipToPlayhead?: (edge: ClipAlignEdge) => void;
  swapAvailability?: ClipSwapAvailability | null;
  onSwapClip?: (direction: ClipSwapDirection) => void;
  onNudgeClip?: (deltaSeconds: number) => void;
  nudgeFrameStepSec?: number;
  onMoveClipTrack?: (direction: TrackMoveDirection) => void;
  clipAudioMuted?: boolean;
  clipMuteLocked?: boolean;
  onToggleClipMute?: () => void;
  onToggleClipDisabled?: () => void;
  selectedClipId: string | null;
  /** Looked up by the editor render; undefined when the selected ID matches no clip. */
  clip: TimelineTrack["clips"][0] | undefined;
  currentPlaybackTime: number;
  updateSelectedClip: (updates: Partial<TimelineTrack["clips"][0]>) => void;
};

function ClipMetaControls({ colors, clip, isLocked = false, onUpdateClipMeta, onSelectSameLabelColor }:
  Pick<ClipToolsPanelProps, "colors" | "isLocked" | "onUpdateClipMeta" | "onSelectSameLabelColor"> & { clip: TimelineTrack["clips"][0] }) {
  const [draft, setDraft] = useState(clip.note ?? "");
  const current = sanitizeClipLabelColor(clip.labelColor);
  const ink = colors.foreground;
  const accent = readableAccentOn(colors.surface, colors.primary);
  const button: ViewStyle = {
    minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center",
    paddingHorizontal: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border,
  };
  const save = () => {
    if (isLocked) return;
    const note = sanitizeClipNote(draft);
    setDraft(note ?? "");
    onUpdateClipMeta({ note: note ?? null });
  };
  return (
    <View style={{ gap: 8, marginBottom: 16 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text accessibilityRole="header" style={{ fontWeight: "700", color: ink }}>ラベル色＆メモ</Text>
        <Pressable testID="clip-label-color-reset" accessibilityRole="radio" disabled={isLocked}
          accessibilityState={{ selected: !current, checked: !current, disabled: isLocked }}
          onPress={() => onUpdateClipMeta({ labelColor: null })}
          style={({ pressed }) => [button, { flexDirection: "row", gap: 4, borderColor: current ? colors.border : ink,
            backgroundColor: pressed ? colors.border : colors.surface }]}>
          {!current && <IconSymbol name="checkmark" size={16} color={ink} />}
          <Text style={{ color: ink, fontSize: 12 }}>標準（トラック色）</Text>
        </Pressable>
      </View>
      {current && onSelectSameLabelColor && (
        <Pressable testID="clip-select-same-color" accessibilityRole="button"
          accessibilityLabel="同じ色ラベルのクリップをすべて選択" onPress={() => onSelectSameLabelColor(current)}
          style={({ pressed }) => [button, { flexDirection: "row", gap: 8, backgroundColor: pressed ? colors.border : colors.surface }]}>
          <View style={{ width: 16, height: 16, borderRadius: 8, backgroundColor: current }} />
          <Text style={{ color: accent, fontWeight: "600" }}>同色を全選択</Text>
        </Pressable>
      )}
      {isLocked && <Text style={{ color: ink }}>ロック中のトラックは編集できません</Text>}
      <View accessibilityRole="radiogroup" accessibilityLabel="ラベル色"
        style={{ flexDirection: "row", flexWrap: "wrap", rowGap: 6 }}>
        {TRACK_COLOR_PALETTE.map(({ color, label }) => {
          const selected = current?.toUpperCase() === color;
          return (
            <View key={color} style={{ width: "25%", alignItems: "center" }}>
              <Pressable testID={`clip-label-color-${color}`} accessibilityRole="radio"
                accessibilityLabel={label} accessibilityState={{ selected, checked: selected, disabled: isLocked }}
                disabled={isLocked} onPress={() => onUpdateClipMeta({ labelColor: color })}
                style={({ pressed }) => ({
                  width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 22,
                  borderWidth: 2, borderColor: selected ? ink : "transparent", opacity: pressed || isLocked ? 0.65 : 1,
                })}>
                <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: color,
                  alignItems: "center", justifyContent: "center" }}>
                  {selected && <IconSymbol name="checkmark" size={20} color={readableTextOn(color)} />}
                </View>
              </Pressable>
            </View>
          );
        })}
      </View>
      <TextInput testID="clip-note-input" accessibilityLabel="クリップのメモ（80文字以内）"
        placeholder="クリップのメモ（80文字以内）" placeholderTextColor={readableAccentOn(colors.surface, colors.muted)}
        maxLength={MAX_CLIP_NOTE_LENGTH} editable={!isLocked} value={draft} onChangeText={setDraft}
        returnKeyType="done" onSubmitEditing={save}
        style={{ minHeight: 44, paddingHorizontal: 10, borderRadius: 8, borderColor: colors.border,
          borderWidth: 1, backgroundColor: colors.surface, color: ink, fontSize: 14 }} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Pressable accessibilityRole="button" disabled={isLocked} onPress={() => {
          setDraft("");
          onUpdateClipMeta({ note: null });
        }} style={({ pressed }) => [button, { flexGrow: 1, backgroundColor: pressed ? colors.border : colors.surface }]}>
          <Text style={{ color: ink }}>クリア</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={isLocked} onPress={save}
          style={({ pressed }) => [button, { flexGrow: 1, backgroundColor: isLocked ? colors.surface : accent },
            pressed && { borderColor: ink }]}>
          <Text style={{ color: isLocked ? ink : readableTextOn(accent), fontWeight: "700" }}>保存</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Reverse, freeze frame, chroma key, blend mode, stabilization, flip and crop controls. */
export function ClipToolsPanel({
  colors,
  styles,
  onApply,
  attributes,
  isLocked,
  trackMove, currentTrackLabel, onMoveClipTrack, onAlignClipToPlayhead, onNudgeClip, nudgeFrameStepSec = frameNudgeStep(),
  swapAvailability, onSwapClip,
  onToggleClipDisabled,
  clipAudioMuted, clipMuteLocked, onToggleClipMute,
  onUpdateClipMeta,
  onSelectSameLabelColor,
  selectedClipId,
  clip,
  currentPlaybackTime,
  updateSelectedClip,
}: ClipToolsPanelProps) {
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.2), colors.primary);
  if (!selectedClipId) {
    return (
      <View style={styles.panelInner}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>クリップツール</Text>
        <Text style={{ color: colors.muted, fontSize: 13, textAlign: "center", marginTop: 16 }}>
          クリップを選択してください
        </Text>
      </View>
    );
  }

  if (!clip) return null;
  const toggleLabel = isClipDisabled(clip) ? "クリップ有効化" : "クリップ無効化";
  const unavailable = !!isLocked || !onToggleClipDisabled;
  const toggleButton = (
    <Pressable
      testID="clip-toggle-disable"
      accessibilityRole="button"
      accessibilityState={{ disabled: unavailable }}
      disabled={unavailable}
      onPress={onToggleClipDisabled}
      style={({ pressed }) => [styles.effectRow, {
        minHeight: 48, marginBottom: 12, borderColor: colors.border,
        backgroundColor: pressed ? colors.border : colors.surface,
      }]}
    >
      <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>
        {toggleLabel}
      </Text>
      {isLocked && <Text style={{ color: colors.foreground, fontSize: 12 }}>トラックをロック中</Text>}
    </Pressable>
  );
  const activeInk = readableAccentOn(colors.surface, colors.primary);
  const controlInk = (disabled: boolean) => disabled ? colors.muted : activeInk;
  const controlStyle = (disabled: boolean, pressed: boolean): ViewStyle => ({
    flex: 1, minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", justifyContent: "center",
    gap: 4, borderWidth: 1, borderRadius: 10,
    borderStyle: disabled ? "dashed" : "solid",
    borderColor: disabled ? colors.border : activeInk,
    backgroundColor: disabled ? colors.background : pressed ? colors.border : colors.surface,
  });
  const moveRow = trackMove && onMoveClipTrack && (
    <View style={{ gap: 8, marginBottom: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>トラック移動</Text>
        {!!currentTrackLabel && (
          <Text numberOfLines={1} style={{
            color: colors.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1,
            backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border,
            borderRadius: 6, paddingHorizontal: 8, paddingVertical: 2, overflow: "hidden",
          }}>{currentTrackLabel}</Text>
        )}
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        {([
          ["up", "上トラックへ", "chevron.up", trackMove.canMoveUp, trackMove.upTrackLabel],
          ["down", "下トラックへ", "chevron.down", trackMove.canMoveDown, trackMove.downTrackLabel],
        ] as const).map(([direction, label, icon, allowed, target]) => {
          const disabled = !!isLocked || !allowed;
          const ink = controlInk(disabled);
          return (
            <Pressable key={direction} testID={`clip-move-track-${direction}`} accessibilityRole="button"
              accessibilityLabel={target ? `${label}（${target}）` : label}
              accessibilityState={{ disabled }} disabled={disabled} onPress={() => onMoveClipTrack(direction)}
              style={({ pressed }) => controlStyle(disabled, pressed)}>
              <IconSymbol name={icon} size={16} color={ink} />
              <Text style={{ color: ink, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
  const clipStart = sanitizeClipTiming(clip).timelineOffset;
  const nudgeRow = onNudgeClip && (
    <View style={{ gap: 8, marginBottom: 12 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>位置微調整</Text>
        <Text style={{ color: colors.foreground, fontSize: 13, fontVariant: ["tabular-nums"] }}>
          {clipStart.toFixed(2)}s
        </Text>
      </View>
      <View style={{ flexDirection: "row", gap: 6 }}>
        {([
          ["coarse-back", "-0.5s", "0.5秒左へ移動", -NUDGE_COARSE_SEC],
          ["frame-back", "-1F", "1フレーム左へ移動", -nudgeFrameStepSec],
          ["frame-forward", "+1F", "1フレーム右へ移動", nudgeFrameStepSec],
          ["coarse-forward", "+0.5s", "0.5秒右へ移動", NUDGE_COARSE_SEC],
        ] as const).map(([id, label, description, delta]) => {
          const disabled = !!isLocked || (delta < 0 && clipStart < 1e-4);
          return (
            <Pressable key={id} testID={`clip-nudge-${id}`} accessibilityRole="button"
              accessibilityLabel={description} accessibilityState={{ disabled }}
              disabled={disabled} onPress={() => onNudgeClip(delta)}
              style={({ pressed }) => controlStyle(disabled, pressed)}>
              <Text style={{ color: controlInk(disabled), fontSize: 13, fontWeight: "600" }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
  const alignRow = onAlignClipToPlayhead && (
    <View style={{ flexDirection: "row", gap: 8, marginBottom: 12 }}>
      {([["start", "先頭を再生位置へ"], ["end", "末尾を再生位置へ"]] as const).map(([edge, label]) => (
        <Pressable key={edge} testID={`clip-align-${edge}-playhead`} accessibilityRole="button"
          accessibilityLabel={label} accessibilityState={{ disabled: !!isLocked }}
          disabled={isLocked} onPress={() => onAlignClipToPlayhead(edge)}
          style={({ pressed }) => controlStyle(!!isLocked, pressed)}>
          <Text style={{ color: controlInk(!!isLocked), fontSize: 13, fontWeight: "600", flexShrink: 1, textAlign: "center" }}>
            {label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
  const swapRow = onSwapClip && (
    <View style={{ flexDirection: "row", gap: 8, marginBottom: 12 }}>
      {([
        ["prev", "前と入替", swapAvailability?.canPrev],
        ["next", "次と入替", swapAvailability?.canNext],
      ] as const).map(([direction, label, allowed]) => {
        const disabled = !!isLocked || !allowed;
        return (
          <Pressable key={direction} testID={`clip-swap-${direction}`} accessibilityRole="button"
            accessibilityLabel={label} accessibilityState={{ disabled }}
            disabled={disabled} onPress={() => onSwapClip(direction)}
            style={({ pressed }) => controlStyle(disabled, pressed)}>
            <Text style={{ color: controlInk(disabled), fontSize: 13, fontWeight: "600", flexShrink: 1, textAlign: "center" }}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
  const meta = (
    <ClipMetaControls key={clip.note} clip={clip} colors={colors} isLocked={isLocked}
      onUpdateClipMeta={onUpdateClipMeta} onSelectSameLabelColor={onSelectSameLabelColor} />
  );
  if (isCompoundClip(clip)) {
    return (
      <ScrollView contentContainerStyle={[styles.panelInner, { flex: 0 }]} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        {toggleButton}
        {moveRow}
        {nudgeRow}
        {alignRow}
        {swapRow}
        {meta}
        <Text style={{ color: colors.foreground }}>その他の設定を変更するには、複合クリップを展開してください。</Text>
      </ScrollView>
    );
  }

  const muted = clipAudioMuted ?? isClipMuted(clip);
  const muteLocked = isLocked || clipMuteLocked;
  const muteUnavailable = !!muteLocked || !onToggleClipMute;
  const muteLabel = muted ? "音声ミュート解除" : "音声ミュート";
  const muteBackground = muteUnavailable ? colors.background
    : muted ? blendOver(colors.surface, colors.error, 0.12) : colors.surface;
  const muteInk = muteUnavailable ? readableAccentOn(muteBackground, colors.muted)
    : muted ? readableAccentOn(muteBackground, colors.error) : readableTextOn(muteBackground);

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }} showsVerticalScrollIndicator nestedScrollEnabled keyboardShouldPersistTaps="handled">
      <View style={[styles.panelInner, { flex: 0 }]}>
        <Text style={[styles.panelTitle, { color: colors.foreground }]}>クリップツール</Text>

        {toggleButton}
        <Pressable
          testID="clip-toggle-mute"
          accessibilityRole="button"
          accessibilityLabel={muteLabel}
          accessibilityState={{ disabled: muteUnavailable }}
          disabled={muteUnavailable}
          onPress={onToggleClipMute}
          style={({ pressed }) => [styles.effectRow, {
            minHeight: 48, marginBottom: 12, gap: 8,
            borderStyle: muteUnavailable ? "dashed" : "solid",
            borderColor: !muteUnavailable && (muted || pressed) ? muteInk : colors.border,
            backgroundColor: pressed && !muteUnavailable ? blendOver(muteBackground, muteInk, 0.08) : muteBackground,
          }]}
        >
          <IconSymbol name={muted ? "speaker.slash" : "speaker.wave.2"} size={20} color={muteInk} />
          <Text style={{ color: muteInk, fontSize: 14, fontWeight: "600", flex: 1 }}>{muteLabel}</Text>
          {muteLocked && <IconSymbol name="lock.fill" size={16} color={muteInk} />}
        </Pressable>
        {moveRow}
        {nudgeRow}
        {alignRow}
        {swapRow}
        {meta}

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
          {([
            ["属性をコピー", "doc.on.doc", attributes.copy],
            ["属性をペースト…", "doc.on.clipboard", attributes.paste],
            ["属性をリセット…", "arrow.counterclockwise", attributes.reset, "clip-reset-attributes"],
          ] as const).map(([label, icon, action, testID]) => (
            <Pressable key={label} testID={testID} accessibilityRole="button" accessibilityLabel={label}
              accessibilityState={{ disabled: !action }} disabled={!action} onPress={action}
              style={({ pressed }) => [styles.effectRow, {
                minHeight: 44, minWidth: 44, flexGrow: 1, gap: 6, justifyContent: "center",
                borderColor: colors.border, opacity: !action ? 0.45 : pressed ? 0.7 : 1,
              }]}>
              <IconSymbol name={icon} size={17} color={accent} />
              <Text style={{ color: colors.foreground, fontSize: 13, flexShrink: 1 }}>{label}</Text>
            </Pressable>
          ))}
        </View>
        {/* Reverse */}
        <Pressable
          onPress={() => {
            updateSelectedClip({ isReversed: !clip.isReversed });
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [
            styles.effectRow,
            { borderColor: clip.isReversed ? colors.primary : colors.border, backgroundColor: clip.isReversed ? `${colors.primary}10` : "transparent" },
            pressed && { opacity: 0.7 },
          ]}
        >
          <IconSymbol name="arrow.uturn.backward" size={20} color={clip.isReversed ? accent : colors.muted} />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: clip.isReversed ? accent : colors.foreground, fontSize: 14, fontWeight: "600" }}>逆再生</Text>
            <Text style={{ color: colors.muted, fontSize: 11 }}>クリップを反転再生</Text>
          </View>
          <Text style={{ color: clip.isReversed ? accent : colors.muted, fontSize: 12, fontWeight: "600" }}>
            {clip.isReversed ? "ON" : "OFF"}
          </Text>
        </Pressable>

        {/* Stabilization */}
        <Pressable
          onPress={() => {
            updateSelectedClip({ isStabilized: !clip.isStabilized });
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={({ pressed }) => [
            styles.effectRow,
            { borderColor: clip.isStabilized ? colors.primary : colors.border, backgroundColor: clip.isStabilized ? `${colors.primary}10` : "transparent", marginTop: 8 },
            pressed && { opacity: 0.7 },
          ]}
        >
          <IconSymbol name="hand.raised" size={20} color={clip.isStabilized ? accent : colors.muted} />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={{ color: clip.isStabilized ? accent : colors.foreground, fontSize: 14, fontWeight: "600" }}>手ブレ補正</Text>
            <Text style={{ color: colors.muted, fontSize: 11 }}>映像を安定化</Text>
          </View>
          <Text style={{ color: clip.isStabilized ? accent : colors.muted, fontSize: 12, fontWeight: "600" }}>
            {clip.isStabilized ? "ON" : "OFF"}
          </Text>
        </Pressable>

        {/* Flip */}
        <Text style={[styles.subLabel, { color: colors.muted, marginTop: 12 }]}>反転</Text>
        <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
          <Pressable
            onPress={() => {
              updateSelectedClip({ isFlippedH: !clip.isFlippedH });
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.miniChip,
              { backgroundColor: clip.isFlippedH ? colors.primary : colors.border, flex: 1, alignItems: "center" as const, paddingVertical: 10 },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text style={{ color: clip.isFlippedH ? readableTextOn(colors.primary) : colors.muted, fontWeight: "600", fontSize: 13 }}>↔ 左右反転</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              updateSelectedClip({ isFlippedV: !clip.isFlippedV });
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }}
            style={({ pressed }) => [
              styles.miniChip,
              { backgroundColor: clip.isFlippedV ? colors.primary : colors.border, flex: 1, alignItems: "center" as const, paddingVertical: 10 },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text style={{ color: clip.isFlippedV ? readableTextOn(colors.primary) : colors.muted, fontWeight: "600", fontSize: 13 }}>↕ 上下反転</Text>
          </Pressable>
        </View>

        {/* Freeze Frame */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>フリーズフレーム</Text>
        <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
          <Pressable
            onPress={() => {
              const relTime = Math.max(0, currentPlaybackTime - clip.timelineOffset);
              updateSelectedClip({ freezeFrameAt: clip.freezeFrameAt !== undefined ? undefined : relTime });
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            }}
            style={({ pressed }) => [
              styles.effectRow,
              { flex: 1, borderColor: clip.freezeFrameAt !== undefined ? colors.warning : colors.border, backgroundColor: clip.freezeFrameAt !== undefined ? `${colors.warning}10` : "transparent" },
              pressed && { opacity: 0.7 },
            ]}
          >
            <IconSymbol name="pause.circle" size={20} color={clip.freezeFrameAt !== undefined ? colors.warning : colors.muted} />
            <View style={{ flex: 1, marginLeft: 10 }}>
              <Text style={{ color: clip.freezeFrameAt !== undefined ? colors.warning : colors.foreground, fontSize: 14, fontWeight: "600" }}>
                {clip.freezeFrameAt !== undefined ? `${clip.freezeFrameAt.toFixed(1)}s で静止` : "現在位置で静止画挿入"}
              </Text>
            </View>
          </Pressable>
        </View>

        {/* Blend Mode */}
        <Text style={[styles.subLabel, { color: colors.muted }]}>ブレンドモード</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
          <View style={{ flexDirection: "row", gap: 6 }}>
            {BLEND_MODE_LABELS.map(({ mode, label }) => {
              const isActive = (clip.blendMode ?? "normal") === mode;
              return (
                <Pressable
                  key={mode}
                  onPress={() => {
                    updateSelectedClip({ blendMode: mode === "normal" ? undefined : mode });
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  }}
                  style={({ pressed }) => [
                    styles.animChip,
                    { borderColor: isActive ? colors.primary : colors.border, backgroundColor: isActive ? `${colors.primary}15` : "transparent" },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={{ color: isActive ? accent : colors.foreground, fontSize: 11, fontWeight: isActive ? "600" : "400" }}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        <ChromaKeyControls
          colors={colors}
          settings={clip.chromaKey}
          onChange={(chromaKey) => updateSelectedClip({ chromaKey })}
          showAdditionalPresets
        />

        {/* Crop */}
        <Text style={[styles.subLabel, { color: colors.muted, marginTop: 4 }]}>クロップ</Text>
        {(["top", "right", "bottom", "left"] as const).map((side) => {
          const labels: Record<string, string> = { top: "上", right: "右", bottom: "下", left: "左" };
          const value = clip.crop?.[side] ?? 0;
          return (
            <View key={side} style={styles.sliderRow}>
              <Text style={[styles.sliderLabel, { color: colors.muted }]}>{labels[side]}</Text>
              <Pressable onPress={() => updateSelectedClip({ crop: { ...(clip.crop ?? { top: 0, right: 0, bottom: 0, left: 0 }), [side]: Math.max(0, value - 1) } })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>−</Text>
              </Pressable>
              <View style={styles.sliderTrack}>
                <View style={[styles.sliderFill, { width: `${value}%`, backgroundColor: colors.primary }]} />
              </View>
              <Pressable onPress={() => updateSelectedClip({ crop: { ...(clip.crop ?? { top: 0, right: 0, bottom: 0, left: 0 }), [side]: Math.min(45, value + 1) } })} style={({ pressed }) => [styles.fineBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.6 }]}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>+</Text>
              </Pressable>
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", width: 36, textAlign: "center" }}>{value}%</Text>
            </View>
          );
        })}

        <Pressable
          onPress={onApply}
          style={({ pressed }) => [
            styles.applyBtn,
            { backgroundColor: colors.primary, marginTop: 12 },
            pressed && { opacity: 0.9, transform: [{ scale: 0.97 }] },
          ]}
        >
          <Text style={[styles.applyBtnText, { color: readableTextOn(colors.primary) }]}>適用</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
