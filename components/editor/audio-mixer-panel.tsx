import { memo } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import * as Haptics from "expo-haptics";

import type { ThemeColorPalette } from "@/constants/theme";
import {
  TRACK_PAN_MAX,
  TRACK_PAN_MIN,
  TRACK_PAN_STEP,
  normalizeTrackPan,
  panToLabel,
  panToSpokenLabel,
  TRACK_VOLUME_MAX,
  TRACK_VOLUME_MIN,
  TRACK_VOLUME_STEP,
  clampTrackVolume,
  isMixerTrack,
  isTrackAudible,
  isTrackMixerModified,
  resetAllTrackMixers,
  updateTrackMixer,
  volumeToDbLabel,
  type TrackMixerPatch,
} from "../../lib/audio-mixer";
import type { TimelineTrack } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";

const TOUCH = Platform.OS === "android" ? 48 : 44;
const BAR_HEIGHT = 8;

function lightImpact() {
  if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}

type AudioMixerPanelProps = {
  colors: ThemeColorPalette;
  tracks: readonly TimelineTrack[];
  onTracksChange: (tracks: TimelineTrack[]) => void;
};

function MixerButton({ colors, text, label, onPress, disabled = false, active = false, activeColor, testID }: {
  colors: ThemeColorPalette;
  text: string;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  active?: boolean;
  activeColor?: string;
  testID?: string;
}) {
  const fill = active ? activeColor ?? colors.primary : colors.surface;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected: active }}
      aria-pressed={Platform.OS === "web" && activeColor ? active : undefined}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.button, {
        borderColor: active ? fill : colors.border,
        backgroundColor: pressed ? colors.border : fill,
        opacity: disabled ? 0.4 : 1,
      }]}
    >
      <Text style={{ color: active ? readableTextOn(fill) : colors.foreground, fontSize: 14, fontWeight: "700" }}>
        {text}
      </Text>
    </Pressable>
  );
}

/** One mixer strip: colour dot, name, live level and the controls of a single track. */
const TrackStrip = memo(function TrackStrip({ colors, track, audible, onPatch }: {
  colors: ThemeColorPalette;
  track: TimelineTrack;
  audible: boolean;
  onPatch: (trackId: string, patch: TrackMixerPatch) => void;
}) {
  const volume = clampTrackVolume(track.volume);
  const pan = normalizeTrackPan(track.pan);
  const spoken = panToSpokenLabel(pan);
  const dbLabel = audible ? volumeToDbLabel(volume) : "-∞ dB";
  const accent = readableAccentOn(colors.surface, colors.primary);
  const volumeFill = (volume / TRACK_VOLUME_MAX) * 100;
  const set = (patch: TrackMixerPatch) => { onPatch(track.id, patch); lightImpact(); };

  const movePan = (step: number) => {
    const next = normalizeTrackPan(pan + step);
    if (next !== pan) set({ pan: next });
  };

  return (
    <View
      testID={`mixer-track-${track.id}`}
      style={[styles.strip, { borderColor: colors.border, backgroundColor: colors.surface, opacity: audible ? 1 : 0.72 }]}
    >
      <View style={styles.header}>
        <View style={[styles.dot, { backgroundColor: track.color || colors.primary }]} />
        <Text numberOfLines={1} style={[styles.name, { color: colors.foreground }]}>{track.label}</Text>
        <Text
          testID={`mixer-db-${track.id}`}
          accessibilityLiveRegion="polite"
          aria-live="polite"
          style={[styles.db, { color: audible ? colors.foreground : colors.muted }]}
        >
          {dbLabel}
        </Text>
        <MixerButton colors={colors} text="M" label={`${track.label}をミュート${track.isMuted ? "解除" : ""}`}
          testID={`mixer-mute-${track.id}`} active={track.isMuted} activeColor={colors.error}
          onPress={() => set({ isMuted: !track.isMuted })} />
        <MixerButton colors={colors} text="S" label={`${track.label}をソロ${track.isSolo ? "解除" : ""}`}
          testID={`mixer-solo-${track.id}`} active={track.isSolo} activeColor={colors.warning}
          onPress={() => set({ isSolo: !track.isSolo })} />
      </View>

      <View style={styles.row}>
        <Text style={[styles.rowLabel, { color: colors.foreground }]}>音量</Text>
        <MixerButton colors={colors} text="−" label={`${track.label}の音量を10%下げる、現在${Math.round(volume * 100)}%`}
          disabled={volume <= TRACK_VOLUME_MIN} onPress={() => set({ volume: volume - TRACK_VOLUME_STEP })} />
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={`${track.label}の音量`}
          accessibilityValue={{ min: 0, max: 100, now: Math.round(volume * 100), text: `${Math.round(volume * 100)}%` }}
          style={[styles.bar, { backgroundColor: colors.border }]}
        >
          <View style={{ width: `${volumeFill}%`, height: BAR_HEIGHT, backgroundColor: accent }} />
        </View>
        <MixerButton colors={colors} text="+" label={`${track.label}の音量を10%上げる、現在${Math.round(volume * 100)}%`}
          disabled={volume >= TRACK_VOLUME_MAX} onPress={() => set({ volume: volume + TRACK_VOLUME_STEP })} />
        <Text testID={`mixer-volume-${track.id}`} style={[styles.value, { color: colors.foreground }]}>
          {Math.round(volume * 100)}%
        </Text>
      </View>

      <View style={styles.row}>
        <Text style={[styles.rowLabel, { color: colors.foreground }]}>パン</Text>
        <MixerButton colors={colors} text="L" label={`${track.label}のパンを左へ10%、現在${spoken}`}
          testID={`mixer-pan-left-${track.id}`} disabled={pan <= TRACK_PAN_MIN}
          onPress={() => movePan(-TRACK_PAN_STEP)} />
        <View
          testID={`mixer-pan-bar-${track.id}`}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={`${track.label}のパン`}
          accessibilityValue={{ min: -100, max: 100, now: Math.round(pan * 100), text: spoken }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={({ nativeEvent }) => {
            if (nativeEvent.actionName === "increment") movePan(TRACK_PAN_STEP);
            if (nativeEvent.actionName === "decrement") movePan(-TRACK_PAN_STEP);
          }}
          style={styles.panControl}
        >
          <View style={[styles.panRail, { backgroundColor: colors.border }]}>
            <View style={{
              left: `${50 + Math.min(0, pan) * 50}%`, width: `${Math.abs(pan) * 50}%`,
              height: BAR_HEIGHT, backgroundColor: accent,
            }} />
          </View>
          <View style={[styles.centerTick, { backgroundColor: colors.foreground }]} />
        </View>
        <MixerButton colors={colors} text="R" label={`${track.label}のパンを右へ10%、現在${spoken}`}
          testID={`mixer-pan-right-${track.id}`} disabled={pan >= TRACK_PAN_MAX}
          onPress={() => movePan(TRACK_PAN_STEP)} />
        <Pressable
          testID={`mixer-pan-${track.id}`}
          accessibilityRole="button"
          accessibilityLabel={`${track.label}のパンを中央に戻す、現在${spoken}`}
          accessibilityState={{ disabled: pan === 0 }}
          disabled={pan === 0}
          onPress={() => set({ pan: 0 })}
          style={({ pressed }) => [styles.panReset, pressed && { backgroundColor: colors.border }]}
        >
          <Text style={[styles.value, { color: colors.foreground }]}>{panToLabel(pan)}</Text>
        </Pressable>
      </View>
    </View>
  );
});

/** Multi-track mixer: level, mute and solo of every audio-capable track in one card. */
export function AudioMixerPanel({ colors, tracks, onTracksChange }: AudioMixerPanelProps) {
  const mixerTracks = tracks.filter(isMixerTrack);
  const anySolo = mixerTracks.some((track) => track.isSolo && !track.isMuted && !track.isHidden);
  const modified = mixerTracks.some(isTrackMixerModified);
  const accent = readableAccentOn(blendOver(colors.surface, colors.primary, 0.16), colors.primary);

  const patchTrack = (trackId: string, patch: TrackMixerPatch) => {
    const next = updateTrackMixer(tracks as TimelineTrack[], trackId, patch);
    if (next !== tracks) onTracksChange(next);
  };
  const reset = () => {
    const next = resetAllTrackMixers(tracks as TimelineTrack[]);
    if (next !== tracks) onTracksChange(next);
    lightImpact();
  };

  return (
    <View testID="audio-mixer-card" style={styles.card}>
      <View style={styles.cardHeader}>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.foreground }]}>トラックミキサー</Text>
        {anySolo && (
          <Text style={[styles.badge, { color: accent, borderColor: accent }]}>ソロ中</Text>
        )}
      </View>
      {mixerTracks.length === 0 ? (
        <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 20 }}>音声を持つトラックがありません。</Text>
      ) : (
        mixerTracks.map((track) => (
          <TrackStrip key={track.id} colors={colors} track={track} audible={isTrackAudible(track, mixerTracks)} onPatch={patchTrack} />
        ))
      )}
      {modified && (
        <Pressable
          testID="mixer-reset"
          accessibilityRole="button"
          accessibilityLabel="ミキサーをリセット"
          onPress={reset}
          style={({ pressed }) => [styles.reset, {
            borderColor: colors.border,
            backgroundColor: pressed ? colors.border : colors.surface,
          }]}
        >
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>ミキサーをリセット</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: 10, marginBottom: 20 },
  cardHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  title: { fontSize: 16, fontWeight: "700" },
  badge: { fontSize: 12, fontWeight: "700", borderWidth: 1, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
  strip: { borderWidth: 1, borderRadius: 12, padding: 10, gap: 6 },
  header: { flexDirection: "row", alignItems: "center", gap: 6 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  name: { flex: 1, fontSize: 14, fontWeight: "600" },
  db: { minWidth: 64, textAlign: "right", fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  row: { flexDirection: "row", alignItems: "center", gap: 6 },
  rowLabel: { width: 32, fontSize: 13, fontWeight: "600" },
  button: {
    minWidth: TOUCH, minHeight: TOUCH, borderRadius: 8, borderWidth: 1,
    alignItems: "center", justifyContent: "center",
  },
  bar: { flex: 1, minWidth: 40, height: BAR_HEIGHT, borderRadius: BAR_HEIGHT / 2, overflow: "hidden" },
  panControl: { flex: 1, minWidth: TOUCH, height: TOUCH, justifyContent: "center" },
  panRail: { height: BAR_HEIGHT, borderRadius: BAR_HEIGHT / 2, overflow: "hidden" },
  centerTick: { position: "absolute", left: "50%", marginLeft: -1, width: 2, height: BAR_HEIGHT + 6 },
  panReset: { minHeight: TOUCH, justifyContent: "center", borderRadius: 8 },
  value: { width: 48, textAlign: "center", fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  reset: {
    minHeight: TOUCH, borderRadius: 10, borderWidth: 1, alignItems: "center", justifyContent: "center",
    paddingHorizontal: 12,
  },
});
