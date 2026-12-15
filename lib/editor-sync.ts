import {
  createDefaultTracks,
  DEFAULT_COLOR_ADJUSTMENTS,
  LOUDNESS_PRESETS,
  type AdjustmentLayer,
  type BGMTrack,
  type BeatMarker,
  type ColorAdjustments,
  type FrameLayout,
  type FrameSlot,
  type LoudnessTarget,
  type StickerOverlay,
  type TextOverlay,
  type TimelineMarker,
  type TimelineTrack,
  type TransitionType,
  type VideoEffect,
  type VideoFilter,
  type VideoProject,
} from "./editor-context";
import { sanitizeAdjustmentLayers } from "./adjustment-layers";
import { sanitizeCompoundClips } from "./compound-clips";
import { isCustomLutFilterId } from "./custom-luts";

/**
 * Editor local state <-> project rules (pure, so they are testable without rendering).
 *
 * - Live fields (SyncFields: tracks, overlays, stickers, beat markers, markers) are edited
 *   directly and committed via SYNC_CURRENT_PROJECT (undoable, bursts coalesced), but only fields whose local
 *   value changed since it was last derived from the project. Merely opening a project
 *   (including generated default tracks for legacy projects) therefore writes nothing.
 * - Speed and trim are clip properties of the first video track (the speed/trim panels write
 *   them into `tracks` for preview). Whenever `tracks` is committed (sync or Apply), the
 *   legacy project.speed/trimStart/trimEnd are derived from that clip, so both always agree.
 * - Other panel fields (filter, text, BGM, effects, color, loudness, frame layout) are staged
 *   locally and only persisted by Apply.
 * - After UNDO/REDO (or opening a project) all local state is re-derived from the project.
 */

export type SyncFields = {
  tracks: TimelineTrack[];
  textOverlays: TextOverlay[];
  stickers: StickerOverlay[];
  beatMarkers: BeatMarker[];
  markers: TimelineMarker[];
  adjustmentLayers?: AdjustmentLayer[];
};

export type EditorLocalState = SyncFields & {
  trimStart: number;
  trimEnd: number;
  speed: number;
  selectedFilter: string;
  filterIntensity: number;
  /** Baked LUT and label of an imported .cube filter; only used while `selectedFilter` is its id. */
  selectedCustomLutData?: string;
  customLutName?: string;
  textInput: string;
  textColor: string;
  textPosition: "top" | "center" | "bottom";
  textSize: number;
  selectedBgm: string | null;
  bgmVolume: number;
  frameLayout: FrameLayout;
  frameSlots: FrameSlot[];
  effects: VideoEffect[];
  colorAdj: ColorAdjustments;
  loudnessTarget: LoudnessTarget;
};

/** speed / trim of the first clip of the first video track (the clip the panels edit). */
export function legacyFromTracks(tracks: TimelineTrack[]): Partial<Pick<VideoProject, "speed" | "trimStart" | "trimEnd">> {
  const clip = tracks.find((t) => t.type === "video")?.clips[0];
  return clip ? { speed: clip.speed, trimStart: clip.trimStart, trimEnd: clip.trimEnd } : {};
}

/**
 * Edit speed / trim of the same clip legacyFromTracks reads. Trim is clamped so that
 * 0 <= trimStart <= trimEnd <= limit, where limit is clip.duration when known (finite, > 0) and
 * otherwise the clip's current max(trimStart, trimEnd) (never an end beyond known media).
 * When only trimEnd is edited it cannot go below trimStart. Panels display the stored result.
 */
export function editFirstVideoClip(
  tracks: TimelineTrack[],
  updates: { speed?: number; trimStart?: number; trimEnd?: number },
): TimelineTrack[] {
  const ti = tracks.findIndex((t) => t.type === "video");
  if (ti === -1 || tracks[ti].clips.length === 0) return tracks;
  const vt = tracks[ti];
  const clip = { ...vt.clips[0] };
  if (updates.speed !== undefined) clip.speed = updates.speed;
  if (updates.trimStart !== undefined || updates.trimEnd !== undefined) {
    const dur = clipTrimLimit(clip);
    let start = Math.max(0, updates.trimStart ?? clip.trimStart);
    let end = Math.min(dur, Math.max(0, updates.trimEnd ?? clip.trimEnd));
    if (updates.trimStart === undefined) end = Math.max(end, Math.min(start, dur));
    start = Math.min(start, end);
    clip.trimStart = start;
    clip.trimEnd = end;
  }
  const next = [...tracks];
  next[ti] = { ...vt, clips: [clip, ...vt.clips.slice(1)] };
  return next;
}

/** Trim upper bound: the clip's duration if known (finite, > 0), else its current max(trimStart, trimEnd). */
function clipTrimLimit(clip: { duration: number; trimStart: number; trimEnd: number }): number {
  const known = (n: number) => (Number.isFinite(n) ? n : 0);
  return Number.isFinite(clip.duration) && clip.duration > 0
    ? clip.duration
    : Math.max(0, known(clip.trimStart), known(clip.trimEnd));
}

/** Trim step buttons' sizes from the first video clip's own limit (never project.duration). */
export function trimSteps(tracks: TimelineTrack[]): { small: number; large: number } {
  const clip = tracks.find((t) => t.type === "video")?.clips[0];
  const limit = clip ? clipTrimLimit(clip) : 0;
  return limit > 60 ? { small: 1.0, large: 5.0 } : { small: 0.5, large: 2.0 };
}

/** Transition panel values mirrored from the selected clip (defaults when none / no transition). */
export function transitionPanelState(tracks: TimelineTrack[], clipId: string | null): { type: TransitionType; duration: number } {
  const clip = clipId ? tracks.flatMap((t) => t.clips).find((c) => c.id === clipId) : undefined;
  return clip?.transition ? { type: clip.transition.type, duration: clip.transition.duration } : { type: "none", duration: 0.5 };
}

/** Trim panel quick presets, computed from the first video clip's own limit (never project.duration). */
export function presetFirstClipTrim(tracks: TimelineTrack[], preset: "reset" | "middle" | "first30"): TimelineTrack[] {
  const clip = tracks.find((t) => t.type === "video")?.clips[0];
  if (!clip) return tracks;
  const limit = clipTrimLimit(clip);
  const range =
    preset === "reset" ? { trimStart: 0, trimEnd: limit }
    : preset === "middle" ? { trimStart: limit / 4, trimEnd: (limit * 3) / 4 }
    : { trimStart: 0, trimEnd: Math.min(limit, 30) };
  return editFirstVideoClip(tracks, range);
}

/**
 * Trim panel step buttons: move one edge of the first video clip by `delta`, read from the
 * clip itself (never from project.duration). Increases never shorten the clip, decreases never
 * lengthen it, and a start/end move keeps a 0.5s gap where possible. Result is clamped by
 * editFirstVideoClip.
 */
export function nudgeFirstClipTrim(tracks: TimelineTrack[], edge: "start" | "end", delta: number): TimelineTrack[] {
  const { trimStart: s, trimEnd: e } = legacyFromTracks(tracks);
  if (s === undefined || e === undefined) return tracks;
  const gap = 0.5;
  if (edge === "start") {
    const start = delta < 0 ? Math.max(0, s + delta) : Math.max(s, Math.min(e - gap, s + delta));
    return editFirstVideoClip(tracks, { trimStart: start });
  }
  const end = delta > 0 ? e + delta : Math.min(e, Math.max(s + gap, e + delta));
  const next = editFirstVideoClip(tracks, { trimEnd: end });
  return delta > 0 && (legacyFromTracks(next).trimEnd ?? e) < e ? tracks : next;
}

/** Local state derived once per open/history key, so every read for that key (initial state, effect, replays) shares the same values. */
export function deriveForKey(
  prev: { key: string; state: EditorLocalState } | null,
  project: VideoProject,
  key: string,
): { key: string; state: EditorLocalState } {
  return prev && prev.key === key ? prev : { key, state: deriveEditorState(project) };
}

/** Local editor state for a project. Legacy projects without tracks get default tracks honoring speed/trim. */
export function deriveEditorState(p: VideoProject): EditorLocalState {
  let tracks = p.tracks && sanitizeCompoundClips(p.tracks);
  if (!tracks) {
    tracks = createDefaultTracks(p.videoUri, p.duration);
    const vi = tracks.findIndex((t) => t.type === "video");
    const vt = tracks[vi];
    tracks[vi] = {
      ...vt,
      clips: [{ ...vt.clips[0], speed: p.speed ?? 1, trimStart: p.trimStart ?? 0, trimEnd: p.trimEnd ?? p.duration }, ...vt.clips.slice(1)],
    };
  }
  const legacy = legacyFromTracks(tracks);
  return {
    tracks,
    textOverlays: p.textOverlays ?? [],
    stickers: p.stickers ?? [],
    beatMarkers: p.beatMarkers ?? [],
    markers: p.markers ?? [],
    trimStart: legacy.trimStart ?? p.trimStart,
    trimEnd: legacy.trimEnd ?? p.trimEnd,
    speed: legacy.speed ?? p.speed,
    selectedFilter: p.filter?.id ?? "original",
    filterIntensity: p.filter?.intensity ?? 100,
    ...(p.filter?.customLutData !== undefined
      ? { selectedCustomLutData: p.filter.customLutData, customLutName: p.filter.name }
      : {}),
    textInput: p.textOverlay?.text ?? "",
    textColor: p.textOverlay?.color ?? "#FFFFFF",
    textPosition: p.textOverlay?.position ?? "bottom",
    textSize: p.textOverlay?.fontSize ?? 24,
    selectedBgm: p.bgmTrack?.id ?? null,
    bgmVolume: p.bgmTrack?.volume ?? 0.7,
    frameLayout: p.frameLayout ?? "single",
    frameSlots: p.frameSlots ?? [],
    effects: p.effects ?? [],
    colorAdj: p.colorAdjustments ?? { ...DEFAULT_COLOR_ADJUSTMENTS },
    loudnessTarget: p.loudnessSettings?.target ?? "streaming",
    ...(Array.isArray(p.adjustmentLayers) ? { adjustmentLayers: sanitizeAdjustmentLayers(p.adjustmentLayers) } : {}),
  };
}

export function pickSyncFields(s: SyncFields): SyncFields {
  return { tracks: s.tracks, textOverlays: s.textOverlays, stickers: s.stickers, beatMarkers: s.beatMarkers, markers: s.markers,
    ...(s.adjustmentLayers !== undefined ? { adjustmentLayers: s.adjustmentLayers } : {}) };
}

/**
 * SYNC payload for live fields changed (by reference) since `baseline`, or null if none.
 * A null baseline means local state has not been derived from the project yet: nothing to sync.
 */
export function buildSyncPayload(local: SyncFields, baseline: SyncFields | null): Partial<VideoProject> | null {
  if (!baseline) return null;
  const payload: Partial<VideoProject> = {};
  let any = false;
  for (const k of Object.keys(local) as (keyof SyncFields)[]) {
    if (local[k] !== baseline[k]) {
      (payload as Record<string, unknown>)[k] = local[k];
      any = true;
    }
  }
  if (!any) return null;
  // Every commit re-derives the legacy fields from the clip, even if only markers changed.
  return Object.assign(payload, legacyFromTracks(local.tracks));
}

/** The staged filter as stored on the project. LUT data never travels with a built-in preset. */
function stagedFilter(s: EditorLocalState, filterName: (id: string) => string): VideoFilter | null {
  const id = s.selectedFilter;
  if (id === "original") return null;
  if (isCustomLutFilterId(id) && s.selectedCustomLutData !== undefined) {
    return { id, name: s.customLutName ?? "", intensity: s.filterIntensity, customLutData: s.selectedCustomLutData };
  }
  return { id, name: filterName(id), intensity: s.filterIntensity };
}

/**
 * Local state after `updates` were written straight to the project (one-tap templates), so the
 * panels and preview follow at once; only undo / redo / open re-derive the mirrors by themselves.
 * Fields absent from `updates` keep their local (possibly staged, not yet applied) value.
 */
export function mirrorProjectUpdates(local: EditorLocalState, updates: Partial<VideoProject>): EditorLocalState {
  const next: EditorLocalState = { ...local };
  if (updates.filter !== undefined) {
    next.selectedFilter = updates.filter?.id ?? "original";
    next.filterIntensity = updates.filter?.intensity ?? 100;
    delete next.selectedCustomLutData;
    delete next.customLutName;
  }
  if (updates.colorAdjustments) next.colorAdj = updates.colorAdjustments;
  if (updates.loudnessSettings) next.loudnessTarget = updates.loudnessSettings.target;
  if (updates.tracks) next.tracks = updates.tracks;
  if (updates.textOverlays) next.textOverlays = updates.textOverlays;
  return next;
}

/**
 * Staged (not yet applied) look / loudness panel edits that `updates` would overwrite, as the
 * project fields Apply would write; null when the panels match the project for those fields.
 * Committing them first keeps them one undo away instead of silently replacing them.
 */
export function stagedEditsOverwrittenBy(
  local: EditorLocalState,
  project: VideoProject,
  updates: Partial<VideoProject>,
  filterName: (id: string) => string,
): Partial<VideoProject> | null {
  const saved = deriveEditorState(project);
  const commit: Partial<VideoProject> = {};
  const lookKeys = ["selectedFilter", "filterIntensity", "selectedCustomLutData", "customLutName"] as const;
  if (updates.filter !== undefined && lookKeys.some((key) => !isSameValue(local[key], saved[key]))) {
    commit.filter = stagedFilter(local, filterName);
  }
  if (updates.colorAdjustments && !isSameValue(local.colorAdj, saved.colorAdj)) {
    commit.colorAdjustments = local.colorAdj;
  }
  const loudness = LOUDNESS_PRESETS.find((p) => p.target === local.loudnessTarget);
  if (updates.loudnessSettings && local.loudnessTarget !== saved.loudnessTarget && loudness) {
    commit.loudnessSettings = { target: local.loudnessTarget, targetLUFS: loudness.lufs, truePeakLimit: loudness.truePeak };
  }
  return Object.keys(commit).length > 0 ? commit : null;
}

/** Deep equality for plain project data; a key holding `undefined` counts as absent. */
export function isSameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false;
  return Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).every((key) => isSameValue(left[key], right[key]));
}

/** Project updates committed by Apply, built from the latest local state. */
export function buildApplyUpdates(
  s: EditorLocalState,
  lookup: {
    filterName: (id: string) => string;
    bgm: (id: string) => Omit<BGMTrack, "uri" | "volume"> | undefined;
  },
  savedBgm?: BGMTrack | null,
): Partial<VideoProject> {
  const updates: Partial<VideoProject> = {
    trimStart: s.trimStart,
    trimEnd: s.trimEnd,
    speed: s.speed,
    ...legacyFromTracks(s.tracks),
    filter: stagedFilter(s, lookup.filterName),
    textOverlay: s.textInput.trim()
      ? ({ text: s.textInput, fontSize: s.textSize, color: s.textColor, position: s.textPosition, bold: false, italic: false } as TextOverlay)
      : null,
    frameLayout: s.frameLayout,
    frameSlots: s.frameSlots,
    textOverlays: s.textOverlays,
    tracks: s.tracks,
    effects: s.effects,
    colorAdjustments: s.colorAdj,
    stickers: s.stickers,
    beatMarkers: s.beatMarkers,
    markers: s.markers,
  };
  if (s.adjustmentLayers !== undefined) updates.adjustmentLayers = s.adjustmentLayers;
  if (!s.selectedBgm) {
    updates.bgmTrack = null; // deselection is applied
  } else if (savedBgm && savedBgm.id === s.selectedBgm) {
    // same selection: keep the saved track (uri, duration, ...), only the volume may change
    updates.bgmTrack = savedBgm.volume === s.bgmVolume ? savedBgm : { ...savedBgm, volume: s.bgmVolume };
  } else {
    const track = lookup.bgm(s.selectedBgm);
    if (track) {
      updates.bgmTrack = { id: track.id, title: track.title, category: track.category, uri: "", duration: track.duration, volume: s.bgmVolume };
    }
  }
  const lPreset = LOUDNESS_PRESETS.find((p) => p.target === s.loudnessTarget);
  if (lPreset) updates.loudnessSettings = { target: s.loudnessTarget, targetLUFS: lPreset.lufs, truePeakLimit: lPreset.truePeak };
  return updates;
}
