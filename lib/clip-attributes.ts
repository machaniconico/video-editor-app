import { DEFAULT_DUCK_AMOUNT } from "./audio-pro";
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

export const ATTRIBUTE_CATEGORY_LABELS: Record<AttributeCategory, string> = {
  speed: "速度・逆再生・静止",
  audio: "音量・フェード・音声処理",
  transition: "トランジション",
  transform: "変形・クロップ・キーフレーム",
  effects: "エフェクト・合成",
  mask: "マスク",
  color: "色補正",
};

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

function fitAudio(next: TimelineClip, duration: number) {
  const fade = normalizeAudioFade(next.audioFadeIn, next.audioFadeOut, 0, duration);
  if (next.audioFadeIn !== undefined) next.audioFadeIn = fade?.inSec ?? 0;
  if (next.audioFadeOut !== undefined) next.audioFadeOut = fade?.outSec ?? 0;
  fitKeys(next.volumeKeyframes, duration);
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
    fitAudio(next, duration);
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
  return editAttributesOnTracks(tracks, targetClipIds, selectedCategories,
    (clip, allowed) => applyClipAttributes(clip, copied, allowed));
}

export function resetSpeed(clip: TimelineClip) {
  if (!clip.compound) return 1;
  const { min, max } = compoundSpeedRange(clip);
  return Math.min(max, Math.max(min, 1));
}

export function hasResettableAttribute(clip: TimelineClip, category: AttributeCategory): boolean {
  return fields[category].some(key => {
    const value = clip[key];
    if (value == null || value === false) return false;
    if (Array.isArray(value)) return value.length > 0;
    switch (key) {
      case "speed": return value !== resetSpeed(clip);
      case "volume": return value !== 1;
      case "blendMode": return value !== "normal";
      case "audioFadeIn":
      case "audioFadeOut": return value !== 0;
      case "autoDuckAmount": return value !== DEFAULT_DUCK_AMOUNT;
      case "audioEq":
      case "crop": return Object.values(value).some(n => n !== 0);
      case "transition": return clip.transition?.type !== "none";
      default: return true; // Includes a freeze at the first frame.
    }
  });
}

export function availableResetCategories(
  tracks: readonly TimelineTrack[], selection: ReadonlyMap<string, ReadonlySet<string>>,
): AttributeCategory[] {
  const found = new Set<AttributeCategory>();
  for (const track of tracks) {
    const ids = selection.get(track.id);
    if (!ids?.size || isTrackLocked(track)) continue;
    const allowed = categories.filter(key => supportsAttribute(track.type, key) && !found.has(key));
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      for (const key of allowed) if (hasResettableAttribute(clip, key)) found.add(key);
    }
  }
  return categories.filter(key => found.has(key));
}

export function resetClipAttributes(clip: TimelineClip, selectedCategories: readonly AttributeCategory[]): TimelineClip {
  const selected = selectedCategories.filter(key => hasResettableAttribute(clip, key));
  if (!selected.length) return clip;
  const next = { ...clip };
  for (const category of selected) {
    for (const key of fields[category]) {
      if (key === "speed") next.speed = resetSpeed(clip);
      else if (key === "volume") next.volume = 1;
      else delete next[key];
    }
  }
  if (selected.includes("speed")) fitDurationDependentAttributes(next, clipTimelineDuration(next));
  return next;
}

export function fitDurationDependentAttributes(next: TimelineClip, duration: number) {
  // fitKeys mutates its input. Keep the prior history entry intact.
  if (next.volumeKeyframes) next.volumeKeyframes = clone(next.volumeKeyframes);
  if (next.keyframes) next.keyframes = clone(next.keyframes);
  if (next.masks) next.masks = clone(next.masks);
  fitAudio(next, duration);
  fitKeys(next.keyframes, duration);
  next.masks?.forEach(mask => fitKeys(mask.keyframes, duration));
}

export function resetAttributesOnTracks(
  tracks: readonly TimelineTrack[], targetClipIds: ReadonlySet<string>, selectedCategories: readonly AttributeCategory[],
) {
  return editAttributesOnTracks(tracks, targetClipIds, selectedCategories, resetClipAttributes);
}

export function resetSelectionAttributes(
  tracks: readonly TimelineTrack[], selection: ReadonlyMap<string, ReadonlySet<string>>,
  selectedCategories: readonly AttributeCategory[],
): { tracks: TimelineTrack[]; updatedCount: number; skippedLockedCount: number } {
  if (!selection.size || !selectedCategories.length) {
    return { tracks: tracks as TimelineTrack[], updatedCount: 0, skippedLockedCount: 0 };
  }
  let updatedCount = 0;
  let skippedLockedCount = 0;
  const result = tracks.map(track => {
    const ids = selection.get(track.id);
    if (!ids?.size) return track;
    if (isTrackLocked(track)) {
      for (const clip of track.clips) if (ids.has(clip.id)) skippedLockedCount++;
      return track;
    }
    const reset = resetAttributesOnTracks([track], ids, selectedCategories);
    updatedCount += reset.updatedCount;
    return reset.tracks[0];
  });
  return { tracks: updatedCount ? result : tracks as TimelineTrack[], updatedCount, skippedLockedCount };
}

function editAttributesOnTracks(
  tracks: readonly TimelineTrack[], targetClipIds: ReadonlySet<string>, selectedCategories: readonly AttributeCategory[],
  edit: (clip: TimelineClip, allowed: readonly AttributeCategory[]) => TimelineClip,
) {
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
      const next = edit(clip, allowed);
      if (next !== clip) updatedCount++;
      return next;
    });
    return updatedCount === before ? track : { ...track, clips };
  });
  return updatedCount ? { tracks: result, updatedCount } : unchanged;
}
