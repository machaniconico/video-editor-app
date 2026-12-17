import { evaluateVolumeAt } from "../audio-volume-keyframes";
import { clipTimelineDuration, isWithinClipDuration } from "../direct-keyframe-edit";
import type { TimelineTrack } from "../editor-context";
import { audioFadeGain, normalizeAudioFade } from "../render-plan/audio-fx";
import { sanitizeClipTiming } from "../timeline-seek";

function clamp01(value: number): number {
  return value > 0 ? Math.min(1, value) : 0;
}

export function evaluateAudioFadeGain(
  localTimeSec: number, durationSec: number, fadeInSec?: number, fadeOutSec?: number,
): number {
  if (!Number.isFinite(localTimeSec) || !Number.isFinite(durationSec) ||
      durationSec <= 0 || localTimeSec < 0 || localTimeSec > durationSec) return 0;

  const fade = normalizeAudioFade(fadeInSec, fadeOutSec, 0, durationSec);
  return fade ? audioFadeGain(fade, localTimeSec) : 1;
}

export function evaluatePreviewAudioVolume(
  tracks: readonly TimelineTrack[], timeSec: number,
): { volume: number; muted: boolean } {
  const audioTrack = tracks.find((track) => track.type === "audio");
  if (!audioTrack) return { volume: 1, muted: false };

  const hasSolo = tracks.some((track) => track.isSolo);
  const isAudioActive = hasSolo ? audioTrack.isSolo : !audioTrack.isMuted;
  if (!isAudioActive) return { volume: 0, muted: true };

  if (audioTrack.clips.length === 0) {
    const volume = clamp01(audioTrack.volume);
    return { volume, muted: volume === 0 };
  }

  if (Number.isFinite(timeSec) && timeSec >= 0) {
    for (const clip of audioTrack.clips) {
      const start = sanitizeClipTiming(clip).timelineOffset;
      const duration = clipTimelineDuration(clip);
      const relativeTime = timeSec - start;
      if (!isWithinClipDuration(relativeTime, duration, start)) continue;

      const localTime = Math.max(0, Math.min(duration, relativeTime));
      const envelope = evaluateVolumeAt(clip.volumeKeyframes, localTime);
      const fade = evaluateAudioFadeGain(localTime, duration, clip.audioFadeIn, clip.audioFadeOut);
      return { volume: clamp01(audioTrack.volume * clip.volume * envelope * fade), muted: false };
    }
  }

  return { volume: 0, muted: false };
}
