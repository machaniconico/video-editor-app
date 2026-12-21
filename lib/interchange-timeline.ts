import { isClipDisabled } from "./clip-disable";
import { resolveLinkedAudioClip } from "./clip-mute";
import { flattenCompoundClips } from "./compound-clips";
import type { TimelineClip, TrackType, VideoProject } from "./editor-context";
import { normalizeTransitionIn, TRANSITION_MIN_SEC } from "./render-plan/transition";
import { clipEndTime, safeTimelineDuration, sanitizeClipTiming } from "./timeline-seek";

type ClipInput = Pick<TimelineClip, "sourceUri" | "name" | "duration" | "trimStart" | "trimEnd"
  | "timelineOffset" | "speed" | "transition" | "isReversed">;
type AttachClip<T> = (normalized: InterchangeClip, clip: T) => void;
export type ClipAudioEffects = Pick<TimelineClip, "audioFadeIn" | "audioFadeOut" | "audioEq" | "autoDuck" | "autoDuckAmount">;

export interface InterchangeClip {
  uri: string;
  name: string;
  offset: number;
  length: number;
  sourceIn: number;
  sourceOut: number;
  sourceLength: number;
  speed: number;
  reversed: boolean;
  transition: number;
  /** Whether the clip contributes sound: always true on audio tracks, the embedded audio on video tracks. */
  audio: boolean;
  /** Effective linear gain of the clip's sound (render-plan normalization); 1 = unchanged. */
  volume: number;
}

export interface InterchangeTrack {
  type: TrackType;
  clips: InterchangeClip[];
}

export function interchangeFps(fps?: number): number {
  return fps !== undefined && Number.isInteger(fps) && fps >= 1 && fps <= 99 ? fps : 30;
}

export function toFrames(seconds: number, fps: number): number {
  return Math.round(safeTimelineDuration(seconds) * fps);
}

// Keep XML 1.0 scalar values and remove C1 control characters as well.
export function cleanInterchangeText(value: string): string {
  return value.replace(/[^\u0020-\u007E\u00A0-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
}

function normalizeClips<T extends ClipInput>(
  clips: readonly T[],
  fps: number,
  gainOf: (clip: T) => number = () => 1,
  attachClip?: AttachClip<T>,
): InterchangeClip[] {
  const sorted = clips.map((clip) => ({ clip, timing: sanitizeClipTiming(clip) }))
    .sort((a, b) => a.timing.timelineOffset - b.timing.timelineOffset);
  const normalized: InterchangeClip[] = [];
  const minTransitionFrames = Math.ceil(TRANSITION_MIN_SEC * fps);
  let trackEnd = 0;
  let previousSourceLimit = 0;
  for (const { clip, timing } of sorted) {
    const uri = cleanInterchangeText(clip.sourceUri ?? "").trim();
    if (!uri) continue;
    const trimEnd = clip.duration > 0 && Number.isFinite(clip.duration)
      ? Math.min(timing.trimEnd, clip.duration)
      : timing.trimEnd;
    let sourceIn = toFrames(timing.trimStart, fps);
    let sourceOut = toFrames(trimEnd, fps);
    const start = toFrames(timing.timelineOffset, fps);
    const end = toFrames(timing.timelineOffset + (trimEnd - timing.trimStart) / timing.speed, fps);
    // Match the editor's primary-layer precedence for overlapping clips.
    const offset = Math.max(start, trackEnd);
    const croppedFrames = Math.round((offset - start) * timing.speed);
    if (clip.isReversed) sourceOut -= croppedFrames;
    else sourceIn += croppedFrames;
    const available = sourceOut - sourceIn;
    const length = timing.speed === 1 ? Math.min(end - offset, available) : end - offset;
    if (length <= 0 || sourceOut <= sourceIn) continue;
    // Independent rounding of timeline and source endpoints may differ by a frame.
    // At normal speed keep the exported range on both axes the same length.
    if (timing.speed === 1) {
      if (clip.isReversed) sourceIn = sourceOut - length;
      else sourceOut = sourceIn + length;
    }
    const previous = normalized.at(-1);
    const fade = normalizeTransitionIn(clip.transition, 0, length / fps);
    let transition = 0;
    if (fade && previous && offset === start && offset === trackEnd) {
      // A reversed outgoing clip keeps playing backwards from its first source frame toward 0;
      // a forward clip keeps playing past its exclusive end toward the end of the asset.
      const playbackHandle = previous.reversed ? previous.sourceIn : previousSourceLimit - previous.sourceOut;
      // Account for both the EDL motion rate and FCPXML's frame-quantized time map.
      // Slow motion consumes fewer source frames per record frame, so it must not be clamped to 1.
      const measuredRate = Math.max(previous.speed, (previous.sourceOut - previous.sourceIn) / previous.length);
      const outgoingRate = Number.isFinite(measuredRate) && measuredRate > 0 ? measuredRate : 1;
      const frames = Math.min(
        Math.max(minTransitionFrames, toFrames(fade.durationSec, fps)),
        previous.length,
        length,
        Math.floor(playbackHandle / outgoingRate),
        Math.floor((sourceOut - sourceIn) / timing.speed),
      );
      if (frames >= minTransitionFrames) transition = frames;
    }
    const volume = gainOf(clip);
    const output: InterchangeClip = {
      uri,
      name: clip.name || uri.split("/").pop() || "Clip",
      offset,
      length,
      sourceIn,
      sourceOut,
      sourceLength: Math.max(sourceOut, toFrames(clip.duration, fps)),
      speed: timing.speed,
      reversed: clip.isReversed === true,
      transition,
      audio: volume > 0,
      volume: volume > 0 ? volume : 1,
    };
    attachClip?.(output, clip);
    normalized.push(output);
    trackEnd = offset + length;
    // Round down so a partial frame at the end of the asset cannot extend a dissolve.
    previousSourceLimit = Math.floor(safeTimelineDuration(clip.duration) * fps);
  }
  return normalized;
}

// Audio clips may overlap on one track and all of them are audible, so instead of the video
// layer's trim/drop precedence each track is split into non-overlapping sub-lanes.
// Greedy partitioning in start order uses the fewest lanes; touching ranges [a,b) and [b,c) share a lane.
function audioSubLanes<T extends ClipInput>(
  clips: readonly T[],
  fps: number,
  gainOf: (clip: T) => number,
  attachClip?: AttachClip<T>,
): InterchangeClip[][] {
  const lanes: InterchangeClip[][] = [];
  const placed = clips.flatMap((clip) => normalizeClips([clip], fps, gainOf, attachClip)).sort((a, b) => a.offset - b.offset);
  for (const clip of placed) {
    const lane = lanes.find((candidate) => {
      const last = candidate[candidate.length - 1];
      return last.offset + last.length <= clip.offset;
    });
    if (lane) lane.push(clip);
    else lanes.push([clip]);
  }
  return lanes;
}

// Same volume normalization as lib/render-plan/build.ts.
function finite(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value || 0 : fallback;
}

function gain(clipVolume: number | undefined, trackVolume: number | undefined): number {
  return Math.min(2, Math.max(0, finite(clipVolume, 1)) * Math.max(0, finite(trackVolume, 1)));
}

// Like the render plan, audio does not extend the program past the end of the video.
function truncateAt(clips: InterchangeClip[], limit: number): InterchangeClip[] {
  return clips.flatMap((clip) => {
    const length = Math.min(clip.length, limit - clip.offset);
    if (length <= 0) return [];
    return length === clip.length ? [clip] : [{ ...clip, length, sourceOut: clip.sourceIn + length }];
  });
}

// Track, solo, mute and volume selection follows lib/render-plan/build.ts so the exported
// timeline sounds like the rendered video.
export function interchangeTracks(
  project: VideoProject, fps: number, audioEffects?: WeakMap<InterchangeClip, ClipAudioEffects>,
): InterchangeTrack[] {
  const tracks = flattenCompoundClips(project.tracks ?? []);
  const available = tracks.filter((track) => !track.isMuted && !track.isHidden);
  const hasSolo = available.some((track) => track.isSolo);
  const active = hasSolo ? available.filter((track) => track.isSolo) : available;
  const videoTracks = tracks.filter((track) => track.type === "video" && track.clips.length > 0);
  const videoTrack = videoTracks.find((track) => !track.isHidden && track.clips.some(clip => !isClipDisabled(clip)));
  // The first audio track mirrors the video sources in a default project; those clips are the
  // sound of the video clips and follow the video clip timing.
  const mainAudioTrack = tracks.find((track) => track.type === "audio");
  const videoSourceUris = new Set(videoTracks.flatMap((track) => track.clips.map((clip) => clip.sourceUri)));
  if (videoTracks.length === 0) videoSourceUris.add(project.videoUri);
  const linkedAudio = new Map<string, TimelineClip[]>();
  for (const clip of mainAudioTrack?.clips ?? []) {
    if (!videoSourceUris.has(clip.sourceUri)) continue;
    const matches = linkedAudio.get(clip.sourceUri);
    if (matches) matches.push(clip);
    else linkedAudio.set(clip.sourceUri, [clip]);
  }
  // Same interval-aware link as the render plan; null keeps a muted, unmatched video clip silent.
  // Cached so gain and effects share one resolution per clip.
  const links = new Map<TimelineClip, ReturnType<typeof resolveLinkedAudioClip>>();
  const linkOf = (clip: TimelineClip) => {
    if (!links.has(clip)) {
      links.set(clip, resolveLinkedAudioClip(linkedAudio.get(clip.sourceUri), clip.timelineOffset, clipEndTime(clip), clip));
    }
    return links.get(clip);
  };
  const mainAudioActive = mainAudioTrack !== undefined && active.includes(mainAudioTrack);
  const clipAudioActive = videoTrack ? active.includes(videoTrack) : !hasSolo;
  // WAV uses the resolved clip settings out of band so interchange formats keep their existing shape.
  const attachEffects = audioEffects && ((normalized: InterchangeClip, clip?: ClipAudioEffects, linked?: ClipAudioEffects) => {
    audioEffects.set(normalized, {
      audioFadeIn: clip?.audioFadeIn ?? linked?.audioFadeIn,
      audioFadeOut: clip?.audioFadeOut ?? linked?.audioFadeOut,
      audioEq: clip?.audioEq ?? linked?.audioEq,
      autoDuck: clip?.autoDuck ?? linked?.autoDuck,
      autoDuckAmount: clip?.autoDuckAmount ?? linked?.autoDuckAmount,
    });
  });

  // Sound of a primary-layer video clip: the linked main-audio clip if any (capped at unity like
  // the render plan), otherwise the clip's own audio on the video track.
  const videoGain = (linked: TimelineClip | null | undefined, clipVolume: number | undefined, trackVolume: number | undefined) => {
    if (linked === null || isClipDisabled(linked)) return 0;
    if (linked && mainAudioTrack) return mainAudioActive ? Math.min(1, gain(linked.volume, mainAudioTrack.volume)) : 0;
    return clipAudioActive ? gain(clipVolume, trackVolume) : 0;
  };

  const result: InterchangeTrack[] = [];
  // Without any populated video track the render plan plays the legacy project video.
  if (videoTracks.length === 0) {
    // The legacy project video has no clip: match the window of its render-plan segment.
    const trimEnd = finite(project.trimEnd, project.duration);
    const sourceOut = Number.isFinite(project.duration) ? Math.min(trimEnd, project.duration) : trimEnd;
    const requestedSpeed = finite(project.speed, 1);
    const speed = requestedSpeed > 0 ? requestedSpeed : 1;
    const legacyLink = resolveLinkedAudioClip(linkedAudio.get(project.videoUri), 0,
      (sourceOut - Math.max(0, finite(project.trimStart, 0))) / speed);
    result.push({ type: "video", clips: normalizeClips([{
      sourceUri: project.videoUri,
      name: project.title,
      duration: project.duration,
      trimStart: project.trimStart,
      trimEnd: project.trimEnd,
      timelineOffset: 0,
      speed: project.speed,
    }], fps, () => videoGain(legacyLink, 1, 1),
    attachEffects && ((normalized) => attachEffects(normalized, undefined, legacyLink ?? undefined))) });
  }
  for (const track of tracks) {
    if (track.type === "video") {
      if (track.isHidden) continue;
      result.push({ type: track.type, clips: normalizeClips(track.clips.filter(clip => !isClipDisabled(clip)), fps, (clip) => {
        if (track !== videoTrack) return 0;
        return videoGain(linkOf(clip), clip.volume, track.volume);
      }, attachEffects && ((normalized, clip) => attachEffects(normalized, clip, linkOf(clip) ?? undefined))) });
      continue;
    }
    if (!active.includes(track)) continue;
    const clips = track.clips.filter((clip) => !isClipDisabled(clip) && !(track === mainAudioTrack && linkedAudio.has(clip.sourceUri))
      && gain(clip.volume, track.volume) > 0);
    for (const lane of audioSubLanes(clips, fps, (clip) => gain(clip.volume, track.volume), attachEffects)) {
      result.push({ type: track.type, clips: lane });
    }
  }

  // Legacy project-level BGM and voice-overs.
  const primary = result.find((track) => track.type === "video" && track.clips.length > 0);
  const last = primary?.clips.at(-1);
  const limit = last ? last.offset + last.length : Infinity;
  const bgm = project.bgmTrack;
  if (!hasSolo && bgm?.uri?.trim() && Number.isFinite(bgm.duration) && gain(bgm.volume, 1) > 0
    && !tracks.some((track) => track.type === "bgm" && track.clips.length > 0)) {
    const clips = normalizeClips([{
      sourceUri: bgm.uri, name: bgm.title, duration: bgm.duration, trimStart: 0, trimEnd: bgm.duration, timelineOffset: 0, speed: 1,
    }], fps, () => gain(bgm.volume, 1));
    result.push({ type: "bgm", clips: truncateAt(clips, limit) });
  }
  if (!hasSolo) {
    const voices = (project.voiceOvers ?? []).flatMap((voice) => {
      const start = Math.max(0, finite(voice.startTime, 0));
      if (!voice.uri?.trim() || !Number.isFinite(start + voice.duration) || !(gain(voice.volume, 1) > 0)) return [];
      return [{
        sourceUri: voice.uri, name: "", duration: voice.duration, trimStart: 0, trimEnd: voice.duration,
        timelineOffset: start, speed: 1, volume: gain(voice.volume, 1),
      }];
    });
    for (const lane of audioSubLanes(voices, fps, (voice) => voice.volume)) result.push({ type: "audio", clips: truncateAt(lane, limit) });
  }
  return result.filter((track) => track.clips.length > 0);
}

export function interchangeMarkers(project: VideoProject, fps: number) {
  return (project.markers ?? [])
    .filter((marker) => Number.isFinite(marker.time) && marker.time >= 0)
    .map((marker) => ({ ...marker, frame: toFrames(marker.time, fps) }))
    .sort((a, b) => a.frame - b.frame);
}
