import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, StyleSheet, Text, View } from "react-native";

import type { ThemeColorPalette } from "@/constants/theme";
import { loadAudioWaveform, type AudioWaveform } from "@/lib/audio-waveform";
import type { TimelineTrack } from "@/lib/editor-context";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import {
  createVuBallisticsState, dbfsToMeterPercent, isVuClipping, sampleProjectVuLevels, stepVuBallistics,
  VU_IDLE_MS, VU_MIN_DBFS, VU_PEAK_HOLD_MS, type VuBallisticsState,
} from "@/lib/vu-meter";

type MeterProps = {
  testID: string;
  label: string;
  levelDb: number;
  peakDb: number;
  colors: ThemeColorPalette;
  /** Hides the visible name where the surrounding card already shows it; the accessibility label keeps it. */
  hideLabel?: boolean;
};

export function VuMeterBar({ testID, label, levelDb, peakDb, colors, hideLabel = false }: MeterProps) {
  const now = dbfsToMeterPercent(levelDb);
  const peak = dbfsToMeterPercent(peakDb);
  const clipped = isVuClipping(peakDb);
  const value = levelDb <= VU_MIN_DBFS ? "-∞" : `${levelDb.toFixed(1)} dBFS`;
  const rail = blendOver(colors.surface, colors.foreground, 0.08);
  const tone = (db: number) => isVuClipping(db) ? colors.error : db >= -6 ? colors.warning : colors.success;
  return (
    <View testID={testID} accessible accessibilityRole="progressbar" accessibilityLabel={`${label} レベルメーター`}
      accessibilityValue={{ min: 0, max: 100, now, text: clipped ? `${value}、クリップ` : value }}
      style={styles.meter}>
      <View style={[styles.row, hideLabel && styles.rowEnd]}>
        {!hideLabel && <Text style={[styles.label, { color: readableAccentOn(colors.surface, colors.muted) }]}>{label}</Text>}
        {clipped && <Text testID={`${testID}-clip`} style={[styles.clip, {
          color: readableTextOn(colors.error), backgroundColor: colors.error,
        }]}>CLIP</Text>}
        <Text testID={`${testID}-value`} style={[styles.value, { color: colors.foreground }]}>{value}</Text>
      </View>
      <View style={[styles.rail, { backgroundColor: rail }]}>
        <View testID={`${testID}-fill`} style={{ height: "100%", width: `${now}%`, backgroundColor: tone(levelDb) }} />
        {(["30%", "75%"] as const).map((left) => (
          <View key={left} style={[styles.tick, { left, backgroundColor: now >= parseFloat(left) ? colors.background : colors.muted }]} />
        ))}
        <View testID={`${testID}-peak`} style={[styles.tick, {
          left: `${peak}%`, width: 2, marginLeft: -1, backgroundColor: tone(peakDb), opacity: peak ? 1 : 0,
        }]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  meter: { gap: 5, marginBottom: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  rowEnd: { justifyContent: "flex-end" },
  label: { flex: 1, fontSize: 12, fontWeight: "600" },
  value: { fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"], lineHeight: 18 },
  clip: { fontSize: 11, fontWeight: "800", lineHeight: 16, paddingHorizontal: 4, borderRadius: 3 },
  rail: { height: 8, borderRadius: 2, overflow: "hidden" },
  tick: { position: "absolute", top: 0, bottom: 0, width: 1 },
});

interface Meters { master: VuBallisticsState; tracks: Record<string, VuBallisticsState> }
const silent = createVuBallisticsState();
const resting: Meters = { master: silent, tracks: {} };

export function useVuMeterLevels(tracks: TimelineTrack[], currentPlaybackTime?: number) {
  const [meters, setMeters] = useState(resting);
  const input = useRef({ tracks, time: currentPlaybackTime, movedAt: -Infinity });
  const waves = useRef(new Map<string, AudioWaveform>());
  const wake = useRef(() => {});

  useEffect(() => {
    let alive = true;
    let interval = 100;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previous = resting;
    let lastTick = Date.now();
    const motion = (reduced: boolean) => { interval = reduced ? 100 : 34; };
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", motion);
    void AccessibilityInfo.isReduceMotionEnabled().then(motion).catch(() => motion(true));

    function schedule() {
      if (!alive || timer !== undefined) return;
      timer = setTimeout(tick, Math.max(1, interval - (Date.now() - lastTick)));
    }

    function tick() {
      timer = undefined;
      const now = Date.now();
      const elapsed = now - lastTick;
      if (elapsed < interval) return schedule();
      const dt = previous === resting ? interval : elapsed;
      lastTick = now;
      const { tracks, time, movedAt } = input.current;
      const age = now - movedAt;
      const levels = age <= VU_IDLE_MS && time !== undefined
        ? sampleProjectVuLevels({ tracks, time, waveforms: (uri) => waves.current.get(uri) })
        : undefined;
      // After the final hold, discard the sub-visible release tail instead of starting another hold.
      const expired = age >= VU_IDLE_MS + VU_PEAK_HOLD_MS;
      const advance = (state = silent, target = VU_MIN_DBFS) =>
        expired ? silent : stepVuBallistics(state, target, dt);
      const next: Meters = { master: advance(previous.master, levels?.master.dbfs), tracks: {} };
      for (const track of tracks) {
        if (track.type !== "audio" && track.type !== "bgm") continue;
        next.tracks[track.id] = advance(previous.tracks[track.id], levels?.tracks[track.id]?.dbfs);
      }
      const active = [next.master, ...Object.values(next.tracks)].some(
        (meter) => meter.levelDb > VU_MIN_DBFS || meter.peakDb > VU_MIN_DBFS,
      );
      previous = active ? next : resting;
      setMeters(previous);
      if (active) schedule();
    }

    wake.current = schedule;
    return () => {
      alive = false;
      subscription?.remove();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const changed = !Object.is(input.current.time, currentPlaybackTime);
    input.current = { tracks, time: currentPlaybackTime, movedAt: changed ? Date.now() : input.current.movedAt };
    if (changed || Date.now() - input.current.movedAt <= VU_IDLE_MS) wake.current();
  }, [tracks, currentPlaybackTime]);

  useEffect(() => {
    let cancelled = false;
    const uris = new Set<string>();
    for (const track of tracks) {
      if (track.type !== "audio" && track.type !== "bgm") continue;
      for (const clip of track.clips) {
        if (!clip.compound && typeof clip.sourceUri === "string") uris.add(clip.sourceUri);
      }
    }
    const cache = waves.current;
    for (const uri of cache.keys()) if (!uris.has(uri)) cache.delete(uri);
    for (const uri of uris) {
      if (cache.has(uri)) continue;
      void loadAudioWaveform(uri).then((wave) => {
        if (cancelled || !wave) return;
        cache.set(uri, wave);
        if (Date.now() - input.current.movedAt <= VU_IDLE_MS) wake.current();
      });
    }
    return () => { cancelled = true; };
  }, [tracks]);

  return currentPlaybackTime === undefined ? resting : meters;
}
