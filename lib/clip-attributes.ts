import { isTrackLocked } from "./track-lock";
import type { TimelineClip, TimelineTrack } from "./editor-context";
import { compoundSpeedRange } from "./compound-clips";
import { clipTimelineDuration } from "./direct-keyframe-edit";
import { normalizeAudioFade } from "./render-plan/audio-fx";

const fields = {
  speed: ["speed", "speedCurve", "speedRamp", "isReversed", "freezeFrameAt"],
  audio: ["volume", "volumeKeyframes", "audioFadeIn", "audioFadeOut", "audioEq", "autoDuck", "autoDuckAmount"],
  transition: ["transition"],
  transform: ["keyframes", "isFlippedH", "isFlippedV", "crop"],
  effects: ["chromaKey", "blendMode", "isStabilized", "blur"],
  mask: ["masks"],
  color: [], // Color grading belongs to the project.
} as const satisfies Record<string, readonly (keyof TimelineClip)[]>;

export type AttributeCategory = keyof typeof fields;
type AttributeField = (typeof fields)[AttributeCategory][number];
const categories = Object.keys(fields) as AttributeCategory[];

export interface CopiedClipAttributes {
  clipId: string;
  clipName: string;
  copiedAt: number;
  categories: Record<AttributeCategory, {
    hasValue: boolean;
    values: Partial<Pick<TimelineClip, AttributeField>>;
  }>;
}

// Clip attributes are plain data. Hermes may lack structuredClone.
function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clone) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) as T;
  }
  return value;
}

export function copyClipAttributes(clip: TimelineClip): CopiedClipAttributes {
  const snapshot = {} as CopiedClipAttributes["categories"];
  for (const category of categories) {
    const values = {};
    for (const key of fields[category]) {
      const value = clip[key];
      if (value != null && (!Array.isArray(value) || value.length)) {
        Object.assign(values, { [key]: clone(value) });
      }
    }
    snapshot[category] = { values, hasValue: Object.keys(values).length > 0 };
  }
  return { clipId: clip.id, clipName: clip.name, copiedAt: Date.now(), categories: snapshot };
}

export function availableAttributeCategories(copied: CopiedClipAttributes): AttributeCategory[] {
  return categories.filter((key) => copied.categories[key].hasValue);
}

export function supportsAttribute(type: TimelineTrack["type"], category: AttributeCategory) {
  return type === "video" || category === "speed" || category === "audio";
}

// Compress long animations as a unit to preserve the spacing between keys.
function fitKeys(keys: { time: number }[] | undefined, duration: number) {
  if (!keys) return;
  const end = keys.reduce((max, key) => Number.isFinite(key.time) ? Math.max(max, key.time) : max, 0);
  const ratio = end > duration ? duration / end : 1;
  for (const key of keys) {
    key.time = Number.isFinite(key.time) ? Math.min(duration, Math.max(0, key.time * ratio)) : 0;
  }
}

export function applyClipAttributes(
  targetClip: TimelineClip, copied: CopiedClipAttributes, selectedCategories: readonly AttributeCategory[],
): TimelineClip {
  const selected = availableAttributeCategories(copied).filter((key) => selectedCategories.includes(key));
  if (!selected.length) return targetClip;
  const next = { ...targetClip };
  for (const category of selected) {
    // Replace the entire selected group, e.g. constant speed clears an old ramp.
    for (const key of fields[category]) {
      const value = copied.categories[category].values[key];
      if (value !== undefined) Object.assign(next, { [key]: clone(value) });
      else delete next[key];
    }
  }
  if (targetClip.compound && selected.includes("speed")) {
    const { min, max } = compoundSpeedRange(targetClip);
    next.speedRamp = undefined;
    next.speedCurve = undefined;
    next.speed = Math.min(max, Math.max(min, next.speed));
  }
  const duration = clipTimelineDuration(next);
  if (selected.includes("audio")) {
    const fade = normalizeAudioFade(next.audioFadeIn, next.audioFadeOut, 0, duration);
    if (next.audioFadeIn !== undefined) next.audioFadeIn = fade?.inSec ?? 0;
    if (next.audioFadeOut !== undefined) next.audioFadeOut = fade?.outSec ?? 0;
    fitKeys(next.volumeKeyframes, duration);
  }
  if (selected.includes("transform")) fitKeys(next.keyframes, duration);
  if (selected.includes("mask")) next.masks?.forEach((mask) => fitKeys(mask.keyframes, duration));
  if (selected.includes("speed") && next.freezeFrameAt !== undefined) {
    next.freezeFrameAt = Math.min(duration, Math.max(0, next.freezeFrameAt));
  }
  return next;
}

export function pasteAttributesToTracks(
  tracks: readonly TimelineTrack[], targetClipIds: ReadonlySet<string>, copied: CopiedClipAttributes,
  selectedCategories: readonly AttributeCategory[],
): { tracks: TimelineTrack[]; updatedCount: number } {
  let updatedCount = 0;
  const unchanged = { tracks: tracks as TimelineTrack[], updatedCount };
  if (!targetClipIds.size || !selectedCategories.length) return unchanged;
  const result = tracks.map((track) => {
    if (isTrackLocked(track)) return track;
    const allowed = selectedCategories.filter((key) => supportsAttribute(track.type, key));
    if (!allowed.length) return track;
    const before = updatedCount;
    const clips = track.clips.map((clip) => {
      if (!targetClipIds.has(clip.id)) return clip;
      const next = applyClipAttributes(clip, copied, allowed);
      if (next !== clip) updatedCount++;
      return next;
    });
    return updatedCount === before ? track : { ...track, clips };
  });
  return updatedCount ? { tracks: result, updatedCount } : unchanged;
}
