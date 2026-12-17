import { evaluateVolumeAt } from "./audio-volume-keyframes";
import { getWaveformBars, type AudioWaveform } from "./audio-waveform";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { audioFadeGain, normalizeAudioFade } from "./render-plan/audio-fx";
import { clipEndTime, sanitizeClipTiming, timelineToSourceTime } from "./timeline-seek";

export const VU_MIN_DBFS = -60;
export const VU_MAX_DBFS = 0;
export const VU_CLIP_DBFS = -0.5;
export const VU_PEAK_HOLD_MS = 1200;
export const VU_ATTACK_MS = 15;
export const VU_RELEASE_MS = 300;
export const VU_WINDOW_SEC = 0.05;
export const VU_IDLE_MS = 250;

function clampDb(db: number) {
  return Number.isFinite(db) ? Math.max(VU_MIN_DBFS, Math.min(VU_MAX_DBFS, db)) : VU_MIN_DBFS;
}

export function linearToDbfs(x: number) {
  return x > 0 ? clampDb(20 * Math.log10(x)) : VU_MIN_DBFS;
}

export function dbfsToMeterPercent(db: number) {
  if (Number.isNaN(db) || db <= VU_MIN_DBFS) return 0;
  if (db < -24) return ((db + 60) / 36) * 30;
  if (db < -6) return 30 + ((db + 24) / 18) * 45;
  if (db < 0) return 75 + ((db + 6) / 6) * 25;
  return 100;
}

export function isVuClipping(db: number) {
  return db >= VU_CLIP_DBFS;
}

export interface VuBallisticsState { levelDb: number; peakDb: number; peakHeldMs: number }

export function createVuBallisticsState(): VuBallisticsState {
  return { levelDb: VU_MIN_DBFS, peakDb: VU_MIN_DBFS, peakHeldMs: 0 };
}

export function stepVuBallistics(state: VuBallisticsState, targetDbfs: number, dtMs: number): VuBallisticsState {
  const target = clampDb(targetDbfs);
  const dt = Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0;
  const tau = target > state.levelDb ? VU_ATTACK_MS : VU_RELEASE_MS;
  let levelDb = state.levelDb + (target - state.levelDb) * (1 - Math.exp(-dt / tau));
  if (Math.abs(target - levelDb) < 0.01) levelDb = target;
  if (target >= state.peakDb) return { levelDb, peakDb: target, peakHeldMs: 0 };
  const peakHeldMs = state.peakHeldMs + dt;
  if (peakHeldMs >= VU_PEAK_HOLD_MS) return { levelDb, peakDb: levelDb, peakHeldMs: 0 };
  return { levelDb, peakDb: state.peakDb, peakHeldMs };
}

export interface VuLevel { linear: number; dbfs: number; clipping: boolean }
export interface VuLevels { master: VuLevel; tracks: Record<string, VuLevel> }

function level(linear: number): VuLevel {
  const dbfs = linearToDbfs(linear);
  return { linear, dbfs, clipping: isVuClipping(dbfs) };
}

interface VuInput {
  tracks: readonly TimelineTrack[];
  time: number;
  waveforms: (uri: string) => AudioWaveform | undefined;
  windowSec?: number;
}

function gain(volume: number) {
  return Number.isFinite(volume) ? Math.max(0, volume) : 1;
}

function clipPeak(clip: TimelineClip, { time, waveforms, windowSec = VU_WINDOW_SEC }: VuInput) {
  if (clip.compound) return 0;
  const timing = sanitizeClipTiming(clip);
  const start = timing.timelineOffset, end = clipEndTime(clip);
  if (time < start || time >= end) return 0;
  const waveform = waveforms(clip.sourceUri);
  if (!waveform) return 0;
  const { sourceTime } = timelineToSourceTime([clip], time);
  const span = windowSec * timing.speed;
  const a = timing.isReversed ? Math.max(timing.trimStart, sourceTime - span) : sourceTime;
  const b = timing.isReversed ? sourceTime : Math.min(timing.trimEnd, sourceTime + span);
  const peak = getWaveformBars(waveform, a, b, 1)[0] ?? 0;
  const fade = normalizeAudioFade(clip.audioFadeIn, clip.audioFadeOut, start, end);
  return peak * gain(clip.volume) * evaluateVolumeAt(clip.volumeKeyframes, time - start)
    * (fade ? audioFadeGain(fade, time) : 1);
}

/** Sum waveform peaks conservatively. This estimates headroom, not decoded output PCM. */
export function sampleProjectVuLevels(input: VuInput): VuLevels {
  const available = (track: TimelineTrack) => !track.isHidden && !track.isMuted;
  const solo = input.tracks.some((track) => available(track) && track.isSolo);
  const tracks: Record<string, VuLevel> = {};
  let master = 0;
  for (const track of input.tracks) {
    if (track.type !== "audio" && track.type !== "bgm") continue;
    const active = Number.isFinite(input.time) && available(track) && (!solo || track.isSolo);
    const linear = active ? track.clips.reduce((sum, clip) => sum + clipPeak(clip, input), 0) * gain(track.volume) : 0;
    tracks[track.id] = level(linear);
    master += linear;
  }
  return { master: level(master), tracks };
}
