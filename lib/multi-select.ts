import { isTrackLocked } from "./track-lock";
import { BLEND_MODE_LABELS, TRANSITION_PRESETS, type BlendMode, type TimelineClip, type TimelineTrack, type TransitionType } from "./editor-context";
import { DEFAULT_BATCH_TRANSITION_DURATION, DEFAULT_BATCH_TRANSITION_TYPE, sanitizeTransitionDuration } from "./batch-transitions";
import { compoundSpeedRange, isCompoundClip } from "./compound-clips";
import { clipTimelineDuration, collectClipKeyframeTimelineTimes } from "./direct-keyframe-edit";
import { clipEndTime, CUT_EPSILON_SECONDS, sanitizeClipTiming } from "./timeline-seek";
import { isClipDisabled } from "./clip-disable";
import { findLinkedAudioClips, isClipMuted, resolveLinkedAudioClip } from "./clip-mute";
import { sanitizeClipLabelColor, sanitizeClipNote } from "./clip-meta";
import { hasResettableSpeed } from "./clip-speed-actions";
import { normalizeAudioFade } from "./render-plan/audio-fx";
import { ATTRIBUTE_CATEGORY_LABELS, hasResettableAttribute, resetClipAttributes, supportsAttribute, type AttributeCategory } from "./clip-attributes";
import {
  AUDIO_FINISHING_PRESETS, AUDIO_NOISE_REDUCTION_PROFILES, DEFAULT_DUCK_AMOUNT, matchAudioFinishingPreset, matchNoiseReductionProfile,
} from "./audio-pro";
import { isMixerTrack } from "./audio-mixer";
import { CHROMA_KEY_COLOR_PRESETS, DEFAULT_CHROMA_KEY, sanitizeChromaKey } from "./chroma-key";
import { BLUR_MODE_LABELS, BLUR_TARGET_LABELS, DEFAULT_CLIP_BLUR, hasBlurRegionMasks, patchClipBlur, sanitizeClipBlur } from "./blur-fx";

type Tracks = readonly TimelineTrack[];
type Selection = ReadonlySet<string>;

export function toggleClipSelection(selected: Selection, clipId: string): Set<string> {
  const next = new Set(selected);
  if (!next.delete(clipId)) next.add(clipId);
  return next;
}

export function selectTrackClips(tracks: Tracks, trackId: string): Set<string> {
  return new Set(tracks.find(track => track.id === trackId)?.clips.map(clip => clip.id));
}

// Half-open intervals exclude clips that only touch a boundary.
export function selectClipsInTimeRange(tracks: Tracks, startSec: number, endSec: number): Set<string> {
  const ids = new Set<string>();
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec >= endSec) return ids;
  for (const track of tracks) {
    for (const clip of track.clips) {
      const start = sanitizeClipTiming(clip).timelineOffset;
      const duration = clipTimelineDuration(clip);
      if (duration > 0 && start < endSec && start + duration > startSec) ids.add(clip.id);
    }
  }
  return ids;
}

function collectSelection(
  tracks: Tracks, matches: (clip: TimelineClip, trackId: string) => boolean,
  options?: { trackId?: string; includeLocked?: boolean },
): Map<string, Set<string>> {
  const selection = new Map<string, Set<string>>();
  for (const track of tracks) {
    if (options?.trackId !== undefined && track.id !== options.trackId) continue;
    if (!options?.includeLocked && isTrackLocked(track)) continue;
    const ids = new Set<string>();
    for (const clip of track.clips) {
      if (matches(clip, track.id)) ids.add(clip.id);
    }
    if (ids.size) selection.set(track.id, ids);
  }
  return selection;
}

export function selectClipsFromPlayhead(
  tracks: Tracks, playheadSec: number, options?: { trackId?: string; includeLocked?: boolean },
): Map<string, Set<string>> {
  if (!Number.isFinite(playheadSec) || playheadSec < 0) return new Map();
  return collectSelection(tracks, clip => clipEndTime(clip) > playheadSec + CUT_EPSILON_SECONDS, options);
}

export function selectClipsBeforePlayhead(tracks: Tracks, playheadTime: number): TrackSelection {
  if (!Number.isFinite(playheadTime) || playheadTime < 0) return new Map();
  return collectSelection(tracks, clip => sanitizeClipTiming(clip).timelineOffset <= playheadTime + CUT_EPSILON_SECONDS);
}

export function selectTrackClipsInTimeRange(tracks: Tracks, startSec: number, endSec: number): Map<string, Set<string>> {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return new Map();
  return collectSelection(tracks, clip =>
    clipEndTime(clip) > startSec + CUT_EPSILON_SECONDS &&
    sanitizeClipTiming(clip).timelineOffset < endSec - CUT_EPSILON_SECONDS);
}

export function selectAllEditableClips(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks, () => true);
}

export function invertTrackSelection(tracks: Tracks, selection: TrackSelection): Map<string, Set<string>> {
  return collectSelection(tracks, (clip, trackId) => !selection.get(trackId)?.has(clip.id));
}

export function selectEditableClipsOnTracks(tracks: Tracks, trackIds: ReadonlySet<string>): Map<string, Set<string>> {
  return selectAllEditableClips(tracks.filter(track => trackIds.has(track.id)));
}

export function selectClipsByLabelColor(tracks: Tracks, labelColor: string): Map<string, Set<string>> {
  const normalized = sanitizeClipLabelColor(labelColor);
  if (!normalized) return new Map();
  const color = normalized.toLowerCase();
  return collectSelection(tracks, clip => sanitizeClipLabelColor(clip.labelColor)?.toLowerCase() === color);
}

export function hasClipLabelColor(clip: Pick<TimelineClip, "labelColor">): boolean {
  return Boolean(sanitizeClipLabelColor(clip.labelColor));
}

export function selectLabeledClips(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks, hasClipLabelColor);
}

export function clearAllClipLabelColors(
  tracks: Tracks,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number } {
  let clearedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(hasClipLabelColor).length;
      return track;
    }

    const before = clearedCount;
    const clips = track.clips.map(clip => {
      if (!hasClipLabelColor(clip)) return clip;
      const next = { ...clip };
      delete next.labelColor;
      clearedCount++;
      return next;
    });
    return clearedCount === before ? track : { ...track, clips };
  });
  return { tracks: clearedCount ? nextTracks : tracks as TimelineTrack[], clearedCount, skippedLockedCount };
}

export function selectClipsBySourceUri(tracks: Tracks, sourceUri: string): Map<string, Set<string>> {
  const normalized = sourceUri.trim();
  if (!normalized) return new Map();
  return collectSelection(tracks, clip =>
    !isCompoundClip(clip) && typeof clip.sourceUri === "string" && clip.sourceUri.trim() === normalized);
}

export function selectDisabledClips(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks, clip => isClipDisabled(clip));
}

export function selectMutedClips(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks.filter(isMixerTrack), clip => isClipMuted(clip));
}

export function selectClipsWithTransitions(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks.filter(track => track.type === "video"), hasActiveTransition);
}

export function selectSpeedModifiedClips(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks, hasSpeedModification);
}

export function selectClipsWithKeyframes(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks, hasActiveKeyframes);
}

export function selectCompoundClips(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks, isCompoundClip);
}

export function selectClipsWithEffects(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks.filter(track => track.type === "video"), hasActiveEffects);
}

export function clearAllClipEffects(
  tracks: Tracks,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number } {
  let clearedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    if (track.type !== "video") return track;
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(hasActiveEffects).length;
      return track;
    }

    const before = clearedCount;
    const clips = track.clips.map(clip => {
      if (!hasActiveEffects(clip)) return clip;
      const next = { ...clip };
      delete next.chromaKey;
      delete next.blendMode;
      delete next.isStabilized;
      delete next.blur;
      clearedCount++;
      return next;
    });
    return clearedCount === before ? track : { ...track, clips };
  });
  return { tracks: clearedCount ? nextTracks : tracks as TimelineTrack[], clearedCount, skippedLockedCount };
}

export function selectClipsWithMasks(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks.filter(track => track.type === "video"), hasActiveMasks);
}

export function clearAllClipMasks(
  tracks: Tracks,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number } {
  let clearedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    if (track.type !== "video") return track;
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(hasActiveMasks).length;
      return track;
    }

    const before = clearedCount;
    const clips = track.clips.map(clip => {
      if (!hasActiveMasks(clip)) return clip;
      const next = { ...clip };
      delete next.masks;
      clearedCount++;
      return next;
    });
    return clearedCount === before ? track : { ...track, clips };
  });
  return { tracks: clearedCount ? nextTracks : tracks as TimelineTrack[], clearedCount, skippedLockedCount };
}

export function selectClipsWithAudioProcessing(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks.filter(isMixerTrack), hasActiveAudioProcessing);
}

export function clearAllClipAudioProcessing(
  tracks: Tracks,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number } {
  let clearedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    if (!isMixerTrack(track)) return track;
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(hasActiveAudioProcessing).length;
      return track;
    }

    const before = clearedCount;
    const clips = track.clips.map(clip => {
      if (!hasActiveAudioProcessing(clip)) return clip;
      clearedCount++;
      return resetClipAttributes(clip, ["audio"]);
    });
    return clearedCount === before ? track : { ...track, clips };
  });
  return { tracks: clearedCount ? nextTracks : tracks as TimelineTrack[], clearedCount, skippedLockedCount };
}

export function clearAllClipAttributes(
  tracks: Tracks,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number } {
  const categories = Object.keys(ATTRIBUTE_CATEGORY_LABELS) as AttributeCategory[];
  let clearedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    const allowed = categories.filter(category => supportsAttribute(track.type, category));
    const canReset = (clip: TimelineClip) => allowed.some(category => hasResettableAttribute(clip, category));
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(canReset).length;
      return track;
    }

    const before = clearedCount;
    const clips = track.clips.map(clip => {
      if (!canReset(clip)) return clip;
      clearedCount++;
      if (track.type === "video") return resetClipAttributes(clip, allowed);

      // Keep unsupported video animations out of the speed reset's retiming pass.
      const { keyframes, masks, ...audioClip } = clip;
      const next = resetClipAttributes(audioClip, allowed);
      if ("keyframes" in clip) next.keyframes = keyframes;
      if ("masks" in clip) next.masks = masks;
      return next;
    });
    return clearedCount === before ? track : { ...track, clips };
  });
  return { tracks: clearedCount ? nextTracks : tracks as TimelineTrack[], clearedCount, skippedLockedCount };
}

export function hasClipNote(clip: Pick<TimelineClip, "note">): boolean {
  return Boolean(sanitizeClipNote(clip.note));
}

export function selectClipsWithNotes(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks, hasClipNote);
}

export function clearAllClipNotes(
  tracks: Tracks,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number } {
  let clearedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(hasClipNote).length;
      return track;
    }

    const before = clearedCount;
    const clips = track.clips.map(clip => {
      if (!hasClipNote(clip)) return clip;
      const next = { ...clip };
      delete next.note;
      clearedCount++;
      return next;
    });
    return clearedCount === before ? track : { ...track, clips };
  });
  return { tracks: clearedCount ? nextTracks : tracks as TimelineTrack[], clearedCount, skippedLockedCount };
}

export function selectClipsWithTransform(tracks: Tracks): Map<string, Set<string>> {
  return collectSelection(tracks.filter(track => track.type === "video"), hasActiveTransform);
}

export function clearAllClipTransforms(
  tracks: Tracks,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number } {
  let clearedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    if (track.type !== "video") return track;
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(hasActiveTransform).length;
      return track;
    }

    const before = clearedCount;
    const clips = track.clips.map(clip => {
      if (!hasActiveTransform(clip)) return clip;
      clearedCount++;
      return resetClipAttributes(clip, ["transform"]);
    });
    return clearedCount === before ? track : { ...track, clips };
  });
  return { tracks: clearedCount ? nextTracks : tracks as TimelineTrack[], clearedCount, skippedLockedCount };
}

export function hasActiveEffects(clip: TimelineClip): boolean {
  const { blur } = clip;
  return Boolean(sanitizeChromaKey(clip.chromaKey)) ||
    (typeof clip.blendMode === "string" && clip.blendMode !== "normal") ||
    clip.isStabilized === true ||
    (blur != null && (blur.mode === "gaussian" || blur.mode === "mosaic") &&
      Number.isFinite(blur.intensity) && blur.intensity > 0);
}

export function hasActiveMasks(clip: TimelineClip): boolean {
  return Array.isArray(clip.masks) && clip.masks.length > 0;
}

export function hasActiveAudioProcessing(clip: TimelineClip): boolean {
  return hasResettableAttribute(clip, "audio");
}

export function hasActiveTransform(clip: TimelineClip): boolean {
  return hasResettableAttribute(clip, "transform");
}

export function hasActiveKeyframes(clip: TimelineClip): boolean {
  return collectClipKeyframeTimelineTimes(clip).length > 0;
}

export function hasSpeedModification(clip: TimelineClip): boolean {
  return hasResettableSpeed(clip) || clip.isReversed === true ||
    (typeof clip.freezeFrameAt === "number" && Number.isFinite(clip.freezeFrameAt));
}

export function hasActiveTransition(clip: Pick<TimelineClip, "transition">): boolean {
  return !!clip.transition && clip.transition.type !== "none";
}

export function pruneSelection(tracks: Tracks, selected: Selection): Set<string> {
  const ids = new Set<string>();
  for (const track of tracks) {
    for (const clip of track.clips) if (selected.has(clip.id)) ids.add(clip.id);
  }
  return ids;
}

export function batchDeleteClips(tracks: Tracks, selected: Selection, options?: { ripple?: boolean }) {
  let deletedCount = 0;
  const result = tracks.map(track => {
    if (isTrackLocked(track)) return track;
    const removed = track.clips.filter(clip => selected.has(clip.id));
    if (!removed.length) return track;
    deletedCount += removed.length;
    const clips = track.clips.filter(clip => !selected.has(clip.id));
    if (options?.ripple) {
      // Source arrays need not be chronological. Sweep by start but retain layer order.
      removed.sort((a, b) => a.timelineOffset - b.timelineOffset);
      const indices = clips.map((_, i) => i).sort((a, b) => clips[a].timelineOffset - clips[b].timelineOffset);
      let cursor = 0;
      let shift = 0;
      for (const index of indices) {
        const clip = clips[index];
        while (cursor < removed.length && removed[cursor].timelineOffset < clip.timelineOffset) {
          shift += clipTimelineDuration(removed[cursor++]);
        }
        if (shift) clips[index] = { ...clip, timelineOffset: Math.max(0, clip.timelineOffset - shift) };
      }
    }
    return { ...track, clips };
  });
  return { tracks: deletedCount ? result : tracks as TimelineTrack[], deletedCount };
}

/** Append copies after the last clip on each destination track, preserving relative timing. */
export function batchDuplicateClips(tracks: Tracks, selected: Selection) {
  let duplicatedCount = 0;
  const result = tracks.map(track => {
    if (isTrackLocked(track)) return track;
    const sources = track.clips.filter(clip => selected.has(clip.id));
    if (!sources.length) return track;
    const end = track.clips.reduce((max, clip) => Math.max(max, clip.timelineOffset + clipTimelineDuration(clip)), 0);
    const start = sources.reduce((min, clip) => Math.min(min, clip.timelineOffset), Infinity);
    const ids = new Set(track.clips.map(clip => clip.id));
    const copies = sources.map(clip => {
      let suffix = 1;
      while (ids.has(`${clip.id}_copy_${suffix}`)) suffix++;
      const id = `${clip.id}_copy_${suffix}`;
      ids.add(id);
      return { ...clip, id, timelineOffset: end + (clip.timelineOffset - start) };
    });
    duplicatedCount += copies.length;
    return { ...track, clips: [...track.clips, ...copies] };
  });
  return { tracks: duplicatedCount ? result : tracks as TimelineTrack[], duplicatedCount };
}

function updateSelected(tracks: Tracks, selected: Selection, value: number | boolean | string | null,
  edit: (clip: TimelineClip, track: TimelineTrack) => TimelineClip) {
  let updatedCount = 0;
  const unchanged = { tracks: tracks as TimelineTrack[], updatedCount };
  if (!selected.size || (typeof value === "number" && !Number.isFinite(value))) return unchanged;
  const result = tracks.map(track => {
    if (isTrackLocked(track)) return track;
    const before = updatedCount;
    const clips = track.clips.map(clip => {
      if (!selected.has(clip.id)) return clip;
      const next = edit(clip, track);
      if (next !== clip) updatedCount++;
      return next;
    });
    return updatedCount === before ? track : { ...track, clips };
  });
  return updatedCount ? { tracks: result, updatedCount } : unchanged;
}

export function batchSetClipLabelColor(tracks: Tracks, selected: Selection, labelColor: string | null) {
  const color = labelColor === null ? null : sanitizeClipLabelColor(labelColor);
  if (color === undefined) return { tracks: tracks as TimelineTrack[], updatedCount: 0 };
  return updateSelected(tracks, selected, color, clip => {
    if (color !== null) {
      return sanitizeClipLabelColor(clip.labelColor)?.toLowerCase() === color.toLowerCase()
        ? clip : { ...clip, labelColor: color };
    }
    if (clip.labelColor === undefined) return clip;
    const next = { ...clip };
    delete next.labelColor;
    return next;
  });
}

export function batchShiftClips(tracks: Tracks, selected: Selection, deltaSec: number) {
  if (!deltaSec) return { tracks: tracks as TimelineTrack[], movedCount: 0 };
  const result = updateSelected(tracks, selected, deltaSec, clip => {
    const timelineOffset = Math.max(0, clip.timelineOffset + deltaSec);
    return timelineOffset === clip.timelineOffset ? clip : { ...clip, timelineOffset };
  });
  return { tracks: result.tracks, movedCount: result.updatedCount };
}

export const CLIP_VOLUME_FINE_STEP = 0.05;
export const CLIP_VOLUME_COARSE_STEP = 0.2;
export const CLIP_VOLUME_MICRO_STEP = 0.01;
export const MIN_CLIP_VOLUME = 0;
export const MAX_CLIP_VOLUME = 2;

export function batchSetClipVolume(tracks: Tracks, selected: Selection, volume: number) {
  const clamped = Math.min(MAX_CLIP_VOLUME, Math.max(MIN_CLIP_VOLUME, volume));
  return updateSelected(tracks, selected, volume, clip =>
    clip.volume === clamped ? clip : { ...clip, volume: clamped });
}

export function batchSetClipSpeed(tracks: Tracks, selected: Selection, speed: number) {
  return updateSelected(tracks, selected, speed, (clip, track) => {
    if (track.type !== "video") return clip;
    const { min, max } = clip.compound ? compoundSpeedRange(clip) : { min: 0.25, max: 4 };
    const clamped = Math.min(max, Math.max(min, speed));
    if (clamped === clip.speed && !clip.speedRamp && !clip.speedCurve) return clip;
    const next = { ...clip, speed: clamped };
    delete next.speedRamp;
    delete next.speedCurve;
    return next;
  });
}

export { batchSetClipSpeed as batchSetSpeed, batchSetClipVolume as batchSetVolume };

// IDs are only unique within a track. Keep the UI selection scoped through dispatch.
export type TrackSelection = ReadonlyMap<string, Selection>;

export type ClipFlipAxis = "horizontal" | "vertical";

function batchToggleTrackSelectionFlag(
  tracks: Tracks, selection: TrackSelection,
  field: "isFlippedH" | "isFlippedV" | "isStabilized" | "autoDuck", category: "transform" | "effects" | "audio",
) {
  let hasEditable = false;
  let nextValue = false;
  let skippedLockedCount = 0;
  let skippedUnsupportedCount = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    const supported = supportsAttribute(track.type, category);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) {
        skippedLockedCount++;
      } else if (!supported || isCompoundClip(clip)) {
        skippedUnsupportedCount++;
      } else {
        hasEditable = true;
        if (clip[field] !== true) nextValue = true;
      }
    }
  }

  if (!hasEditable) {
    return { tracks: tracks as TimelineTrack[], updatedCount: 0, nextValue, skippedLockedCount, skippedUnsupportedCount };
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, nextValue, (clip, track) => {
      if (!supportsAttribute(track.type, category) || isCompoundClip(clip) || clip[field] === nextValue) return clip;
      return { ...clip, [field]: nextValue };
    }));
  return { tracks: result.tracks, updatedCount: result.count, nextValue, skippedLockedCount, skippedUnsupportedCount };
}

export function batchToggleTrackSelectionFlip(
  tracks: readonly TimelineTrack[], selection: TrackSelection, axis: ClipFlipAxis,
): {
  tracks: TimelineTrack[];
  updatedCount: number;
  nextFlipped: boolean;
  skippedLockedCount: number;
  skippedUnsupportedCount: number;
} {
  const field = axis === "horizontal" ? "isFlippedH" : "isFlippedV";
  const { nextValue: nextFlipped, ...result } = batchToggleTrackSelectionFlag(tracks, selection, field, "transform");
  return { ...result, nextFlipped };
}

export function batchToggleTrackSelectionStabilize(
  tracks: readonly TimelineTrack[], selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  updatedCount: number;
  nextStabilized: boolean;
  skippedLockedCount: number;
  skippedUnsupportedCount: number;
} {
  const { nextValue: nextStabilized, ...result } = batchToggleTrackSelectionFlag(tracks, selection, "isStabilized", "effects");
  return { ...result, nextStabilized };
}

export function batchToggleTrackSelectionAutoDuck(
  tracks: readonly TimelineTrack[], selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  updatedCount: number;
  nextAutoDuck: boolean;
  skippedLockedCount: number;
  skippedUnsupportedCount: number;
} {
  const { nextValue: nextAutoDuck, ...result } = batchToggleTrackSelectionFlag(tracks, selection, "autoDuck", "audio");
  return { ...result, nextAutoDuck };
}

export const AUTO_DUCK_AMOUNT_STEPS = [20, 50, 75] as const;

export function batchCycleTrackSelectionAutoDuckAmount(
  tracks: Tracks, selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  count: number;
  amount?: number;
  skippedLockedCount: number;
  skippedUnsupportedCount: number;
} {
  let referenceClip: TimelineClip | undefined;
  let skippedLockedCount = 0;
  let skippedUnsupportedCount = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    const supported = supportsAttribute(track.type, "audio");
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLockedCount++;
      else if (!supported || isCompoundClip(clip)) skippedUnsupportedCount++;
      else referenceClip ??= clip;
    }
  }

  const skipped = { skippedLockedCount, skippedUnsupportedCount };
  if (!referenceClip) return { tracks: tracks as TimelineTrack[], count: 0, ...skipped };

  const [firstStep] = AUTO_DUCK_AMOUNT_STEPS;
  let amount: number = firstStep;
  if (referenceClip.autoDuck === true) {
    const current = referenceClip.autoDuckAmount;
    const normalized = typeof current === "number" && Number.isFinite(current)
      ? Math.min(100, Math.max(0, current)) : DEFAULT_DUCK_AMOUNT;
    amount = AUTO_DUCK_AMOUNT_STEPS.find(step => step > normalized) ?? firstStep;
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, amount, (clip, track) => {
      if (!supportsAttribute(track.type, "audio") || isCompoundClip(clip)) return clip;
      if (clip.autoDuck === true && clip.autoDuckAmount === amount) return clip;
      return { ...clip, autoDuck: true, autoDuckAmount: amount };
    }));
  return { ...result, amount, ...skipped };
}

export function batchToggleTrackSelectionDefaultTransition(
  tracks: TimelineTrack[], selection: TrackSelection, defaultTransition: { type: TransitionType; duration: number },
): { tracks: TimelineTrack[]; count: number; applied: boolean; skippedLocked: number; skippedNonVideo: number } {
  let applied = false;
  let skippedLocked = 0;
  let skippedNonVideo = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else if (!hasActiveTransition(clip)) applied = true;
    }
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, applied, (clip, track) => {
      if (track.type !== "video" || hasActiveTransition(clip) === applied) return clip;
      return { ...clip, transition: applied ? { ...defaultTransition } : undefined };
    }));
  return { ...result, applied, skippedLocked, skippedNonVideo };
}

export function batchCycleTrackSelectionTransitionType(
  tracks: TimelineTrack[], selection: TrackSelection, defaultDuration = DEFAULT_BATCH_TRANSITION_DURATION,
): {
  tracks: TimelineTrack[];
  count: number;
  transitionType?: TransitionType;
  transitionLabel?: string;
  skippedLocked: number;
  skippedNonVideo: number;
} {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedNonVideo = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, skippedLocked, skippedNonVideo };

  const currentType: TransitionType = firstClip.transition?.type ?? "none";
  const currentIndex = TRANSITION_PRESETS.findIndex(item => item.type === currentType);
  const next = TRANSITION_PRESETS[(currentIndex >= 0 ? currentIndex + 1 : 1) % TRANSITION_PRESETS.length];
  const fallbackDuration = sanitizeTransitionDuration(defaultDuration);
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, next.type, (clip, track) => {
      if (track.type !== "video") return clip;
      const transition = clip.transition;
      if (next.type === "none") return transition ? { ...clip, transition: undefined } : clip;

      const duration = transition && Number.isFinite(transition.duration) && transition.duration > 0
        ? sanitizeTransitionDuration(transition.duration) : fallbackDuration;
      if (transition?.type === next.type && transition.duration === duration) return clip;
      return { ...clip, transition: { type: next.type, duration } };
    }));
  return { ...result, transitionType: next.type, transitionLabel: next.label, skippedLocked, skippedNonVideo };
}

export const TRANSITION_DURATION_STEPS = [0.25, 0.5, 1, 1.5, 2] as const;

export function batchCycleTrackSelectionTransitionDuration(
  tracks: TimelineTrack[], selection: TrackSelection, defaultType: TransitionType = DEFAULT_BATCH_TRANSITION_TYPE,
): { tracks: TimelineTrack[]; count: number; duration?: number; skippedLocked: number; skippedNonVideo: number } {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedNonVideo = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, skippedLocked, skippedNonVideo };

  const firstStep = TRANSITION_DURATION_STEPS[0];
  const firstTransition = firstClip.transition;
  let duration: number = firstStep;
  if (firstTransition && firstTransition.type !== "none") {
    const currentDuration = sanitizeTransitionDuration(firstTransition.duration);
    duration = TRANSITION_DURATION_STEPS.find(step => step > currentDuration + 1e-9) ?? firstStep;
  }

  const fallbackType = defaultType !== "none" ? defaultType : DEFAULT_BATCH_TRANSITION_TYPE;
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, duration, (clip, track) => {
      if (track.type !== "video") return clip;
      const transition = clip.transition;
      const nextType = transition && transition.type !== "none" ? transition.type : fallbackType;
      if (transition?.type === nextType && transition.duration === duration) return clip;
      return { ...clip, transition: { type: nextType, duration } };
    }));
  return { ...result, duration, skippedLocked, skippedNonVideo };
}

export function batchCycleTrackSelectionBlendMode(
  tracks: TimelineTrack[], selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  count: number;
  blendMode?: BlendMode;
  blendModeLabel?: string;
  skippedLocked: number;
  skippedNonVideo: number;
  skippedCompound: number;
} {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedNonVideo = 0;
  let skippedCompound = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else if (isCompoundClip(clip)) skippedCompound++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, skippedLocked, skippedNonVideo, skippedCompound };

  const currentMode = firstClip.blendMode ?? "normal";
  const currentIndex = BLEND_MODE_LABELS.findIndex(item => item.mode === currentMode);
  const { mode, label } = BLEND_MODE_LABELS[(currentIndex + 1) % BLEND_MODE_LABELS.length];
  const blendMode = mode === "normal" ? undefined : mode;
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, mode, (clip, track) => {
      if (track.type !== "video" || isCompoundClip(clip) || clip.blendMode === blendMode) return clip;
      return { ...clip, blendMode };
    }));
  return { ...result, blendMode: mode, blendModeLabel: label, skippedLocked, skippedNonVideo, skippedCompound };
}

export function batchToggleTrackSelectionChromaKey(
  tracks: TimelineTrack[], selection: TrackSelection,
): { tracks: TimelineTrack[]; count: number; enabled: boolean; skippedLocked: number; skippedCompound: number; skippedNonVideo: number } {
  let enabled = false;
  let skippedLocked = 0;
  let skippedCompound = 0;
  let skippedNonVideo = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else if (isCompoundClip(clip)) skippedCompound++;
      else if (clip.chromaKey?.enabled !== true) enabled = true;
    }
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, enabled, (clip, track) => {
      if (track.type !== "video" || isCompoundClip(clip)) return clip;
      const legacyColor = (clip.chromaKey as { color?: unknown } | undefined)?.color;
      const fallbackColor = typeof legacyColor === "string" && legacyColor ? legacyColor : DEFAULT_CHROMA_KEY.keyColor;
      const keyColor = clip.chromaKey?.keyColor ?? fallbackColor;
      return { ...clip, chromaKey: { ...DEFAULT_CHROMA_KEY, ...clip.chromaKey, keyColor, enabled } };
    }));
  return { ...result, enabled, skippedLocked, skippedCompound, skippedNonVideo };
}

export function batchCycleTrackSelectionChromaKeyColor(
  tracks: TimelineTrack[], selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  count: number;
  keyColor?: string;
  colorLabel?: string;
  skippedLocked: number;
  skippedCompound: number;
  skippedNonVideo: number;
} {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedCompound = 0;
  let skippedNonVideo = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else if (isCompoundClip(clip)) skippedCompound++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, skippedLocked, skippedCompound, skippedNonVideo };

  const currentColor = sanitizeChromaKey(firstClip.chromaKey)?.keyColor;
  const currentIndex = currentColor
    ? CHROMA_KEY_COLOR_PRESETS.findIndex(preset => preset.color === currentColor)
    : -1;
  const { color: keyColor, label: colorLabel } =
    CHROMA_KEY_COLOR_PRESETS[(currentIndex + 1) % CHROMA_KEY_COLOR_PRESETS.length];
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, keyColor, (clip, track) => {
      if (track.type !== "video" || isCompoundClip(clip)) return clip;
      const { chromaKey } = clip;
      const { similarity, smoothness, spillSuppression } = chromaKey ?? DEFAULT_CHROMA_KEY;
      const hasSimilarity = Number.isFinite(similarity);
      const hasSmoothness = Number.isFinite(smoothness);
      const hasSpillSuppression = Number.isFinite(spillSuppression);
      if (chromaKey?.enabled === true && typeof chromaKey.keyColor === "string" &&
          chromaKey.keyColor.toUpperCase() === keyColor && hasSimilarity && hasSmoothness && hasSpillSuppression) return clip;
      return {
        ...clip,
        chromaKey: {
          ...chromaKey,
          enabled: true,
          keyColor,
          similarity: hasSimilarity ? similarity : DEFAULT_CHROMA_KEY.similarity,
          smoothness: hasSmoothness ? smoothness : DEFAULT_CHROMA_KEY.smoothness,
          spillSuppression: hasSpillSuppression ? spillSuppression : DEFAULT_CHROMA_KEY.spillSuppression,
        },
      };
    }));
  return { ...result, keyColor, colorLabel, skippedLocked, skippedCompound, skippedNonVideo };
}

export function batchCycleTrackSelectionBlur(
  tracks: TimelineTrack[], selection: TrackSelection,
): { tracks: TimelineTrack[]; count: number; blurLabel?: string; skippedLocked: number; skippedCompound: number; skippedNonVideo: number } {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedCompound = 0;
  let skippedNonVideo = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else if (isCompoundClip(clip)) skippedCompound++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, skippedLocked, skippedCompound, skippedNonVideo };

  const currentMode = sanitizeClipBlur(firstClip.blur)?.mode;
  const nextMode = currentMode === "mosaic" ? undefined : currentMode === "gaussian" ? "mosaic" : "gaussian";
  const blurLabel = nextMode ? BLUR_MODE_LABELS[nextMode] : "オフ";
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, nextMode ?? null, (clip, track) => {
      if (track.type !== "video" || isCompoundClip(clip)) return clip;
      const { blur } = clip;
      if (!nextMode) return blur === undefined ? clip : { ...clip, blur: undefined };

      const existing = sanitizeClipBlur(blur);
      if (blur && existing?.mode === nextMode && blur.mode === existing.mode &&
          blur.intensity === existing.intensity && blur.target === existing.target) return clip;
      return { ...clip, blur: { ...(existing ?? DEFAULT_CLIP_BLUR), mode: nextMode } };
    }));
  return { ...result, blurLabel, skippedLocked, skippedCompound, skippedNonVideo };
}

const BLUR_INTENSITY_STEPS = [25, 50, 75, 100] as const;

export function batchCycleTrackSelectionBlurIntensity(
  tracks: TimelineTrack[], selection: TrackSelection,
): { tracks: TimelineTrack[]; count: number; intensity?: number; skippedLocked: number; skippedCompound: number; skippedNonVideo: number } {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedCompound = 0;
  let skippedNonVideo = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else if (isCompoundClip(clip)) skippedCompound++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, skippedLocked, skippedCompound, skippedNonVideo };

  const existing = sanitizeClipBlur(firstClip.blur);
  const nextIntensity = existing
    ? BLUR_INTENSITY_STEPS.find(step => step > existing.intensity) ?? BLUR_INTENSITY_STEPS[0]
    : BLUR_INTENSITY_STEPS[0];
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, nextIntensity, (clip, track) => {
      if (track.type !== "video" || isCompoundClip(clip)) return clip;
      const current = sanitizeClipBlur(clip.blur);
      const nextBlur = patchClipBlur(clip.blur, { intensity: nextIntensity });
      if (!nextBlur) return clip;
      const { blur } = clip;
      if (blur && current?.intensity === nextIntensity && blur.mode === nextBlur.mode &&
          blur.intensity === nextBlur.intensity && blur.target === nextBlur.target) return clip;
      return { ...clip, blur: nextBlur };
    }));
  return { ...result, intensity: nextIntensity, skippedLocked, skippedCompound, skippedNonVideo };
}

export function batchToggleTrackSelectionBlurTarget(
  tracks: TimelineTrack[], selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  count: number;
  target?: "clip" | "mask";
  targetLabel?: string;
  missingMaskCount: number;
  skippedLocked: number;
  skippedNonVideo: number;
  skippedCompound: number;
} {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedNonVideo = 0;
  let skippedCompound = 0;
  let missingMaskCount = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (track.type !== "video") skippedNonVideo++;
      else if (isCompoundClip(clip)) skippedCompound++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, missingMaskCount, skippedLocked, skippedNonVideo, skippedCompound };

  const nextTarget = sanitizeClipBlur(firstClip.blur)?.target === "mask" ? "clip" : "mask";
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, nextTarget, (clip, track) => {
      if (track.type !== "video" || isCompoundClip(clip)) return clip;
      if (nextTarget === "mask" && !hasBlurRegionMasks(clip.masks)) missingMaskCount++;
      const { blur } = clip;
      const nextBlur = patchClipBlur(blur, { target: nextTarget })!;
      if (blur && blur.mode === nextBlur.mode && blur.intensity === nextBlur.intensity && blur.target === nextBlur.target) return clip;
      return { ...clip, blur: nextBlur };
    }));
  return { ...result, target: nextTarget, targetLabel: BLUR_TARGET_LABELS[nextTarget], missingMaskCount, skippedLocked, skippedNonVideo, skippedCompound };
}

export function batchCycleTrackSelectionNoiseReduction(
  tracks: TimelineTrack[], selection: TrackSelection,
): { tracks: TimelineTrack[]; count: number; profileId?: string; profileLabel?: string; skippedLocked: number; skippedCompound: number } {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedCompound = 0;

  for (const track of tracks) {
    if (!isMixerTrack(track)) continue;
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (isCompoundClip(clip)) skippedCompound++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, skippedLocked, skippedCompound };

  const currentProfile = matchNoiseReductionProfile(firstClip.audioEq);
  const profiles = AUDIO_NOISE_REDUCTION_PROFILES;
  const matchedIndex = profiles.findIndex(profile => profile.id === currentProfile);
  const { id, label, eq } = profiles[(matchedIndex >= 0 ? matchedIndex + 1 : 1) % profiles.length];
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, id, (clip, track) => {
      if (!isMixerTrack(track) || isCompoundClip(clip)) return clip;
      return { ...clip, audioEq: { ...eq } };
    }));
  return { ...result, profileId: id, profileLabel: label, skippedLocked, skippedCompound };
}

export function batchCycleTrackSelectionAudioFinishingPreset(
  tracks: TimelineTrack[], selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  count: number;
  presetId?: (typeof AUDIO_FINISHING_PRESETS)[number]["id"];
  presetLabel?: string;
  skippedLocked: number;
  skippedCompound: number;
} {
  let firstClip: TimelineClip | undefined;
  let skippedLocked = 0;
  let skippedCompound = 0;

  for (const track of tracks) {
    if (!isMixerTrack(track)) continue;
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLocked++;
      else if (isCompoundClip(clip)) skippedCompound++;
      else firstClip ??= clip;
    }
  }

  if (!firstClip) return { tracks, count: 0, skippedLocked, skippedCompound };

  const currentPreset = matchAudioFinishingPreset(firstClip);
  const matchedIndex = AUDIO_FINISHING_PRESETS.findIndex(preset => preset.id === currentPreset);
  const preset = AUDIO_FINISHING_PRESETS[(matchedIndex + 1) % AUDIO_FINISHING_PRESETS.length];
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, preset.id, (clip, track) => {
      if (!isMixerTrack(track) || isCompoundClip(clip)) return clip;
      const patch = preset.createPatch();
      return { ...clip, ...patch };
    }));
  return { ...result, presetId: preset.id, presetLabel: preset.label, skippedLocked, skippedCompound };
}

export function batchAdjustTrackSelectionVolume(tracks: Tracks, selection: TrackSelection, delta: number) {
  if (!Number.isFinite(delta) || delta === 0) {
    return { tracks: tracks as TimelineTrack[], changedCount: 0, editableCount: 0, skippedLockedCount: 0, lastVolume: undefined };
  }
  return updateTrackSelectionVolume(tracks, selection, base =>
    Math.min(MAX_CLIP_VOLUME, Math.max(MIN_CLIP_VOLUME, Math.round((base + delta) * 100) / 100)));
}

export function batchResetTrackSelectionVolume(tracks: Tracks, selection: TrackSelection): {
  tracks: TimelineTrack[];
  changedCount: number;
  editableCount: number;
  skippedLockedCount: number;
} {
  const result = updateTrackSelectionVolume(tracks, selection, base => base === 1 ? undefined : 1);
  return {
    tracks: result.tracks,
    changedCount: result.changedCount,
    editableCount: result.editableCount,
    skippedLockedCount: result.skippedLockedCount,
  };
}

function updateTrackSelectionVolume(
  tracks: Tracks, selection: TrackSelection, getVolume: (base: number) => number | undefined,
) {
  const originalTracks = tracks as TimelineTrack[];
  let changedCount = 0;
  let editableCount = 0;
  let skippedLockedCount = 0;
  let lastVolume: number | undefined;
  if (!selection.size) {
    return { tracks: originalTracks, changedCount, editableCount, skippedLockedCount, lastVolume };
  }

  const selected = tracks.flatMap(track => {
    const ids = selection.get(track.id);
    return ids?.size ? track.clips.filter(clip => ids.has(clip.id)).map(clip => ({ track, clip })) : [];
  });
  // Process videos first so explicitly selected linked audio counts only once.
  const ordered = [...selected.filter(({ track }) => track.type === "video"),
    ...selected.filter(({ track }) => track.type !== "video")];
  const handled = new Map<TimelineTrack, Map<TimelineClip, TimelineClip>>();
  for (const selectedClip of ordered) {
    const { track, clip } = selectedClip;
    if (handled.get(track)?.has(clip)) continue;
    const locked = isTrackLocked(track);
    const linked = locked ? [] : findLinkedAudioClips(originalTracks, track, clip, { includePartial: true });
    if (!locked) editableCount++;

    // Render resolves same-source matches within the first audio track.
    const changedAudio: TimelineClip[] = [];
    let audioTrack: TimelineTrack | undefined;
    let selectedVolume: number | undefined;
    for (const { track: targetTrack, clip: targetClip } of [selectedClip, ...linked]) {
      const clips = handled.get(targetTrack) ?? new Map<TimelineClip, TimelineClip>();
      if (clips.has(targetClip)) continue;
      let next = targetClip;
      if (isTrackLocked(targetTrack)) skippedLockedCount++;
      else {
        const base = Number.isFinite(targetClip.volume) ? targetClip.volume : 1;
        const volume = getVolume(base);
        if (volume !== undefined && volume !== targetClip.volume) {
          next = { ...targetClip, volume };
          if (targetTrack === track) selectedVolume = volume;
          else {
            audioTrack ??= targetTrack;
            if (targetTrack === audioTrack) changedAudio.push(next);
          }
        }
      }
      clips.set(targetClip, next);
      handled.set(targetTrack, clips);
    }
    if (selectedVolume !== undefined || changedAudio.length) {
      changedCount++;
      lastVolume = changedAudio.length
        ? resolveLinkedAudioClip(changedAudio, clip.timelineOffset, clipEndTime(clip))?.volume
        : selectedVolume;
    }
  }

  const nextTracks = changedCount ? tracks.map(track => {
    const updates = handled.get(track);
    if (!updates) return track;
    const clips = track.clips.map(clip => updates.get(clip) ?? clip);
    return clips.some((clip, index) => clip !== track.clips[index]) ? { ...track, clips } : track;
  }) : originalTracks;

  return { tracks: nextTracks, changedCount, editableCount, skippedLockedCount, lastVolume };
}

export function batchSetTrackSelectionLabelColor(tracks: Tracks, selection: TrackSelection, labelColor: string | null) {
  let editableCount = 0;
  let skippedLockedCount = 0;
  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLockedCount++;
      else editableCount++;
    }
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) => batchSetClipLabelColor(rows, ids, labelColor));
  const validColor = labelColor === null || sanitizeClipLabelColor(labelColor) !== undefined;
  return {
    tracks: result.tracks,
    changedCount: result.count,
    skippedLockedCount,
    alreadyMatchingCount: validColor ? editableCount - result.count : 0,
  };
}

export function batchClearTrackSelectionNotes(
  tracks: Tracks, selection: TrackSelection,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number; alreadyEmptyCount: number } {
  let skippedLockedCount = 0;
  let alreadyEmptyCount = 0;
  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLockedCount++;
      else if (!hasClipNote(clip) && clip.note === undefined) alreadyEmptyCount++;
    }
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, null, clip => {
      if (clip.note === undefined) return clip;
      const next = { ...clip };
      delete next.note;
      return next;
    }));
  return { tracks: result.tracks, clearedCount: result.count, skippedLockedCount, alreadyEmptyCount };
}

export function batchClearTrackSelectionCrop(
  tracks: Tracks, selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  clearedCount: number;
  skippedLockedCount: number;
  skippedUnsupportedCount: number;
  alreadyEmptyCount: number;
} {
  let skippedLockedCount = 0;
  let skippedUnsupportedCount = 0;
  let alreadyEmptyCount = 0;
  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size || !isTrackLocked(track)) continue;
    for (const clip of track.clips) {
      if (ids.has(clip.id)) skippedLockedCount++;
    }
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, null, (clip, track) => {
      if (track.type !== "video") {
        skippedUnsupportedCount++;
        return clip;
      }
      if (clip.crop == null || !Object.values(clip.crop).some(value =>
        typeof value === "number" && Number.isFinite(value) && value !== 0)) {
        alreadyEmptyCount++;
        return clip;
      }

      const next = { ...clip };
      delete next.crop;
      return next;
    }));
  return { tracks: result.tracks, clearedCount: result.count, skippedLockedCount, skippedUnsupportedCount, alreadyEmptyCount };
}

function hasKeyframeEntries(keyframes: unknown): boolean {
  return Array.isArray(keyframes) && keyframes.length > 0;
}

function getAnimatedMasks(masks: TimelineClip["masks"]): TimelineClip["masks"] {
  return Array.isArray(masks) && masks.some(mask => hasKeyframeEntries(mask?.keyframes)) ? masks : undefined;
}

function hasStoredClipKeyframes(clip: TimelineClip): boolean {
  // Clear stored entries even if their times are invalid or outside the clip's trim.
  return hasKeyframeEntries(clip.keyframes) || hasKeyframeEntries(clip.volumeKeyframes) || Boolean(getAnimatedMasks(clip.masks));
}

function clearClipKeyframes(clip: TimelineClip): TimelineClip {
  if (!hasStoredClipKeyframes(clip)) return clip;

  const next = { ...clip };
  delete next.keyframes;
  delete next.volumeKeyframes;
  const animatedMasks = getAnimatedMasks(clip.masks);
  if (animatedMasks) {
    next.masks = animatedMasks.map(mask => {
      if (!hasKeyframeEntries(mask?.keyframes)) return mask;
      const nextMask = { ...mask };
      delete nextMask.keyframes;
      return nextMask;
    });
  }
  return next;
}

export function clearAllClipKeyframes(
  tracks: Tracks,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number } {
  let clearedCount = 0;
  let skippedLockedCount = 0;
  const nextTracks = tracks.map(track => {
    if (isTrackLocked(track)) {
      skippedLockedCount += track.clips.filter(hasStoredClipKeyframes).length;
      return track;
    }

    const before = clearedCount;
    const clips = track.clips.map(clip => {
      const next = clearClipKeyframes(clip);
      if (next !== clip) clearedCount++;
      return next;
    });
    return clearedCount === before ? track : { ...track, clips };
  });
  return { tracks: clearedCount ? nextTracks : tracks as TimelineTrack[], clearedCount, skippedLockedCount };
}

export function batchClearTrackSelectionKeyframes(
  tracks: Tracks, selection: TrackSelection,
): { tracks: TimelineTrack[]; clearedCount: number; skippedLockedCount: number; alreadyEmptyCount: number } {
  let skippedLockedCount = 0;
  let alreadyEmptyCount = 0;
  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size || !isTrackLocked(track)) continue;
    for (const clip of track.clips) {
      if (ids.has(clip.id)) skippedLockedCount++;
    }
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, null, clip => {
      const next = clearClipKeyframes(clip);
      if (next === clip) alreadyEmptyCount++;
      return next;
    }));
  return { tracks: result.tracks, clearedCount: result.count, skippedLockedCount, alreadyEmptyCount };
}

export const DEFAULT_BATCH_AUDIO_FADE_SEC = 0.3;
export const AUDIO_FADE_DURATION_STEPS = [0.25, 0.5, 1, 1.5, 2] as const;

export function batchToggleTrackSelectionAudioFade(
  tracks: Tracks, selection: TrackSelection, fadeSec = DEFAULT_BATCH_AUDIO_FADE_SEC,
): { tracks: TimelineTrack[]; count: number; enabled: boolean; skippedLockedCount: number; skippedCompoundCount: number } {
  const targetFade = Number.isFinite(fadeSec) && fadeSec > 0 ? fadeSec : DEFAULT_BATCH_AUDIO_FADE_SEC;
  const defaults = new Map<TimelineClip, { inSec: number; outSec: number }>();
  let enabled = false;
  let skippedLockedCount = 0;
  let skippedCompoundCount = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) {
        skippedLockedCount++;
        continue;
      }
      if (isCompoundClip(clip)) {
        skippedCompoundCount++;
        continue;
      }
      const duration = clipTimelineDuration(clip);
      const fade = normalizeAudioFade(targetFade, targetFade, 0, duration);
      if (!fade) continue;
      defaults.set(clip, fade);
      if (!normalizeAudioFade(clip.audioFadeIn, clip.audioFadeOut, 0, duration)) enabled = true;
    }
  }

  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, enabled, clip => {
      const fade = defaults.get(clip);
      if (!fade) return clip;
      const audioFadeIn = enabled ? fade.inSec : 0;
      const audioFadeOut = enabled ? fade.outSec : 0;
      if (clip.audioFadeIn === audioFadeIn && clip.audioFadeOut === audioFadeOut) return clip;
      return { ...clip, audioFadeIn, audioFadeOut };
    }));

  return { ...result, enabled, skippedLockedCount, skippedCompoundCount };
}

export function batchCycleTrackSelectionAudioFadeDuration(
  tracks: Tracks, selection: TrackSelection,
): {
  tracks: TimelineTrack[];
  count: number;
  duration?: number;
  skippedLockedCount: number;
  skippedCompoundCount: number;
  skippedNonMixerCount: number;
} {
  const [firstStep] = AUDIO_FADE_DURATION_STEPS;
  let referenceClip: { clip: TimelineClip; duration: number } | undefined;
  let skippedLockedCount = 0;
  let skippedCompoundCount = 0;
  let skippedNonMixerCount = 0;

  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size) continue;
    const locked = isTrackLocked(track);
    const mixer = isMixerTrack(track);
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      if (locked) skippedLockedCount++;
      else if (!mixer) skippedNonMixerCount++;
      else if (isCompoundClip(clip)) skippedCompoundCount++;
      else {
        const duration = clipTimelineDuration(clip);
        if (duration > (referenceClip?.duration ?? 0)) referenceClip = { clip, duration };
      }
    }
  }

  const skipped = { skippedLockedCount, skippedCompoundCount, skippedNonMixerCount };
  if (!referenceClip) return { tracks: tracks as TimelineTrack[], count: 0, ...skipped };

  const { clip, duration } = referenceClip;
  const currentFade = normalizeAudioFade(clip.audioFadeIn, clip.audioFadeOut, 0, duration);
  let nextStep: number = firstStep;
  if (currentFade) {
    const currentSec = Math.max(currentFade.inSec, currentFade.outSec);
    nextStep = AUDIO_FADE_DURATION_STEPS.find(step => {
      const clamped = normalizeAudioFade(step, step, 0, duration);
      return clamped != null && Math.max(clamped.inSec, clamped.outSec) > currentSec + 1e-9;
    }) ?? firstStep;
  }
  const effective = normalizeAudioFade(nextStep, nextStep, 0, duration);
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, nextStep, (clip, track) => {
      if (!isMixerTrack(track) || isCompoundClip(clip)) return clip;
      const fade = normalizeAudioFade(nextStep, nextStep, 0, clipTimelineDuration(clip));
      if (!fade || (clip.audioFadeIn === fade.inSec && clip.audioFadeOut === fade.outSec)) return clip;
      return { ...clip, audioFadeIn: fade.inSec, audioFadeOut: fade.outSec };
    }));
  return { ...result, duration: effective ? Math.max(effective.inSec, effective.outSec) : nextStep, ...skipped };
}

export function batchToggleTrackSelectionDisabled(tracks: Tracks, selection: TrackSelection) {
  // Decide once across editable tracks before dispatching the per-track edits.
  const disabled = tracks.some(track => {
    const ids = selection.get(track.id);
    return !isTrackLocked(track) && ids?.size &&
      track.clips.some(clip => ids.has(clip.id) && !isClipDisabled(clip));
  });
  const result = applyTrackSelection(tracks, selection, (rows, ids) =>
    updateSelected(rows, ids, disabled, clip => {
      if (isClipDisabled(clip) === disabled) return clip;
      const next = { ...clip };
      if (disabled) next.isDisabled = true;
      else delete next.isDisabled;
      return next;
    }));
  return { ...result, disabled };
}

export function batchToggleClipsDisabled(tracks: Tracks, selected: Selection) {
  const selection = new Map(tracks.map(track => [track.id, selected] as const));
  const result = batchToggleTrackSelectionDisabled(tracks, selection);
  return { tracks: result.tracks, updatedCount: result.count, disabled: result.disabled };
}

export function applyTrackSelection(tracks: Tracks, selection: TrackSelection,
  edit: (tracks: Tracks, ids: Selection) => { tracks: TimelineTrack[] } &
    ({ updatedCount: number } | { deletedCount: number } | { movedCount: number } | { duplicatedCount: number })) {
  let count = 0;
  const result = tracks.map(track => {
    if (isTrackLocked(track)) return track;
    const ids = selection.get(track.id);
    if (!ids?.size) return track;
    const result = edit([track], ids);
    count += "deletedCount" in result ? result.deletedCount :
      "movedCount" in result ? result.movedCount :
      "duplicatedCount" in result ? result.duplicatedCount : result.updatedCount;
    return result.tracks[0];
  });
  return { tracks: count ? result : tracks as TimelineTrack[], count };
}
