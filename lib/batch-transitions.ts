import { isClipDisabled } from "./clip-disable";
import type { ClipTransition, TimelineClip, TimelineTrack, TransitionType } from "./editor-context";
import { TRANSITION_MAX_SEC, TRANSITION_MIN_SEC } from "./render-plan/transition";
import { isTrackLocked } from "./track-lock";

export const DEFAULT_BATCH_TRANSITION_TYPE: TransitionType = "fade";
export const DEFAULT_BATCH_TRANSITION_DURATION = 0.5;

export type BatchTransitionResult = {
  tracks: TimelineTrack[];
  updatedCount: number;
  skippedLockedTracks: number;
};

export function sanitizeTransitionDuration(duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return DEFAULT_BATCH_TRANSITION_DURATION;
  return Math.min(TRANSITION_MAX_SEC, Math.max(TRANSITION_MIN_SEC, duration));
}

function hasTransition(clip: TimelineClip): boolean {
  return !!clip.transition && clip.transition.type !== "none";
}

// Include locked tracks and disabled clips so the count reflects all stored effects.
export function countActiveTransitions(tracks: TimelineTrack[]): number {
  let count = 0;
  for (const track of tracks) {
    if (track.type !== "video") continue;
    for (const clip of track.clips) if (hasTransition(clip)) count++;
  }
  return count;
}

function updateTransitions(tracks: TimelineTrack[], transition?: ClipTransition): BatchTransitionResult {
  let updatedCount = 0;
  let skippedLockedTracks = 0;
  const next = tracks.map(track => {
    if (track.type !== "video") return track;
    // Strict comparison keeps the first equal offset without sorting the timeline.
    let first = -1;
    if (transition) {
      track.clips.forEach((clip, index) => {
        if (!isClipDisabled(clip) && (first < 0 || clip.timelineOffset < track.clips[first].timelineOffset)) {
          first = index;
        }
      });
    }
    const locked = isTrackLocked(track);
    let clips: TimelineClip[] | undefined;
    for (const [index, clip] of track.clips.entries()) {
      if (transition ? index === first || isClipDisabled(clip) : !hasTransition(clip)) continue;
      if (locked) {
        skippedLockedTracks++;
        break;
      }
      if (transition && clip.transition?.type === transition.type && clip.transition.duration === transition.duration) continue;
      clips ??= track.clips.slice();
      clips[index] = { ...clip, transition: transition && { ...transition } };
      updatedCount++;
    }
    return clips ? { ...track, clips } : track;
  });
  return { tracks: updatedCount ? next : tracks, updatedCount, skippedLockedTracks };
}

export function applyTransitionToAllCuts(tracks: TimelineTrack[], type: TransitionType, duration: number): BatchTransitionResult {
  if (type === "none") return clearAllTransitions(tracks);
  return updateTransitions(tracks, { type, duration: sanitizeTransitionDuration(duration) });
}

export function clearAllTransitions(tracks: TimelineTrack[]): BatchTransitionResult {
  return updateTransitions(tracks);
}
