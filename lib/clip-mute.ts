import { isCompoundClip } from "./compound-clips";
import { clipTimelineDuration } from "./direct-keyframe-edit";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { resolveSelectedClip } from "./timeline-slip";
import { clipEndTime } from "./timeline-seek";
import { isTrackLocked } from "./track-lock";

export const DEFAULT_RESTORED_CLIP_VOLUME = 1;

export function isClipMuted(clip: Pick<TimelineClip, "volume">): boolean {
  return !(Number.isFinite(clip.volume) && clip.volume > 0);
}

export type ClipMuteBlockReason = "not-found" | "locked" | "compound" | "partial-audio-overlap";
export type ToggleClipMuteResult = {
  tracks: TimelineTrack[];
  changed: boolean;
  muted?: boolean;
  nextVolume?: number;
  rememberedVolume?: number;
  rememberedEntries?: [string, number][];
  reason?: ClipMuteBlockReason;
};

export function clipMuteKey(trackId: string, clipId: string): string {
  return `${trackId}:${clipId}`;
}

// Undo can bring back a muted clip after unmute. Keep its last audible level.
export function rememberClipVolumes(previous: Map<string, number>, result: ToggleClipMuteResult) {
  if (!result.rememberedEntries?.length) return previous;
  const next = new Map(previous);
  for (const [key, volume] of result.rememberedEntries) next.set(key, volume);
  return next;
}

type Target = { track: TimelineTrack; clip: TimelineClip };

export const CLIP_MUTE_EPS = 1e-9;

/**
 * Linked audio of one video window, from same-source candidates in track order: exact interval first,
 * else largest positive overlap, else the first candidate. `null` means a muted video clip with no
 * overlapping audio (stay silent); `undefined` means there are no candidates.
 */
export function resolveLinkedAudioClip(
  candidates: readonly TimelineClip[] | undefined, start: number, end: number,
  videoClip?: Pick<TimelineClip, "volume">,
): TimelineClip | null | undefined {
  if (!candidates?.length) return undefined;
  let best: TimelineClip | undefined;
  let largest = CLIP_MUTE_EPS;
  for (const audio of candidates) {
    const audioEnd = clipEndTime(audio);
    const overlap = Math.min(end, audioEnd) - Math.max(start, audio.timelineOffset);
    if (overlap > CLIP_MUTE_EPS && Math.abs(audio.timelineOffset - start) <= CLIP_MUTE_EPS
      && Math.abs(audioEnd - end) <= CLIP_MUTE_EPS) return audio;
    if (overlap > largest) {
      best = audio;
      largest = overlap;
    }
  }
  if (best) return best;
  return videoClip && isClipMuted(videoClip) ? null : candidates[0];
}

function inspectLinkedAudio(
  tracks: TimelineTrack[], videoTrack: TimelineTrack, videoClip: TimelineClip,
  options?: { includePartial?: boolean },
) {
  const linked: Target[] = [];
  let partial = false;
  if (videoTrack.type !== "video" || !videoClip.sourceUri?.trim()) return { linked, partial };
  const start = videoClip.timelineOffset;
  const end = start + clipTimelineDuration(videoClip);
  for (const track of tracks) {
    if (track.type !== "audio") continue;
    for (const clip of track.clips) {
      if (clip.sourceUri !== videoClip.sourceUri) continue;
      const otherStart = clip.timelineOffset;
      const otherEnd = otherStart + clipTimelineDuration(clip);
      if (!(otherStart < end - CLIP_MUTE_EPS && start < otherEnd - CLIP_MUTE_EPS)) continue;
      if (otherStart < start - CLIP_MUTE_EPS || otherEnd > end + CLIP_MUTE_EPS) {
        partial = true;
        if (!options?.includePartial) continue;
      }
      linked.push({ track, clip });
    }
  }
  return { linked, partial };
}

export function findLinkedAudioClips(
  tracks: TimelineTrack[], videoTrack: TimelineTrack, videoClip: TimelineClip,
  options?: { includePartial?: boolean },
): Target[] {
  return inspectLinkedAudio(tracks, videoTrack, videoClip, options).linked;
}

export function resolveClipMuteTargets(
  tracks: TimelineTrack[], clipId: string | null, trackId?: string | null,
): { targets: Target[]; muted: boolean; reason?: ClipMuteBlockReason } {
  const selected = resolveSelectedClip(tracks, clipId, trackId);
  if (!selected) return { targets: [], muted: false, reason: "not-found" };
  const { linked, partial } = inspectLinkedAudio(tracks, selected.track, selected.clip);
  const targets = [selected, ...linked];
  const muted = (linked.length ? linked : targets).every(({ clip }) => isClipMuted(clip));
  if (partial) return { targets, muted, reason: "partial-audio-overlap" };
  if (targets.some(({ track }) => isTrackLocked(track))) return { targets, muted, reason: "locked" };
  if (targets.some(({ clip }) => isCompoundClip(clip))) return { targets, muted, reason: "compound" };
  return { targets, muted };
}

export function isClipAudioMuted(tracks: TimelineTrack[], clipId: string | null, trackId?: string | null) {
  return resolveClipMuteTargets(tracks, clipId, trackId).muted;
}

export function toggleClipMute(
  tracks: TimelineTrack[], clipId: string, rememberedVolumes?: ReadonlyMap<string, number> | number,
  trackId?: string | null,
): ToggleClipMuteResult {
  const state = resolveClipMuteTargets(tracks, clipId, trackId);
  if (state.reason) return { tracks, changed: false, reason: state.reason };

  const muted = !state.muted;
  const rememberedEntries: [string, number][] = [];
  const updates = new Map<TimelineTrack, Map<TimelineClip, number>>();
  for (const { track, clip } of state.targets) {
    const key = clipMuteKey(track.id, clip.id);
    if (muted && !isClipMuted(clip)) rememberedEntries.push([key, clip.volume]);
    const saved = typeof rememberedVolumes === "number" ? rememberedVolumes : rememberedVolumes?.get(key);
    const restored = saved !== undefined && Number.isFinite(saved) && saved > 0 && saved <= 2
      ? saved : DEFAULT_RESTORED_CLIP_VOLUME;
    const volumes = updates.get(track) ?? new Map<TimelineClip, number>();
    volumes.set(clip, muted ? 0 : restored);
    updates.set(track, volumes);
  }
  const nextTracks = tracks.map(track => {
    const volumes = updates.get(track);
    if (!volumes) return track;
    return { ...track, clips: track.clips.map(clip => {
      const volume = volumes.get(clip);
      return volume === undefined ? clip : { ...clip, volume };
    }) };
  });
  const { track, clip } = state.targets[0];
  return {
    tracks: nextTracks, changed: true, muted, nextVolume: updates.get(track)?.get(clip),
    ...(muted ? { rememberedEntries } : {}),
    ...(muted && !isClipMuted(clip) ? { rememberedVolume: clip.volume } : {}),
  };
}
