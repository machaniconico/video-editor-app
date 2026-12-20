import { sanitizeClipLabelColor, sanitizeClipNote } from "./clip-meta";
import { rulerTimelineDuration } from "./timeline-ruler";
import { byteLength, isNativeRuntime, pickTextFile } from "./text-file-picker";
import {
  COLOR_ADJUSTMENT_LABELS,
  DEFAULT_COLOR_ADJUSTMENTS,
  type ColorAdjustmentKey,
  type ColorAdjustments,
  type VideoProject,
  type TrackType,
} from "./editor-context";
import { defaultTrackColor, defaultTrackLabel, isValidTrackColor, sanitizeTrackLabel } from "./track-meta";
import { normalizeTrackPan } from "./audio-mixer";
import { sanitizeAdjustmentLayers } from "./adjustment-layers";
import { newProjectId } from "./autosave";
import { downloadExportBlob, exportFilename } from "./export-interchange";

export const PROJECT_BACKUP_SCHEMA = "videoedit-pro.project-backup";
export const PROJECT_BACKUP_VERSION = 1;
export const MAX_BACKUP_BYTES = 5 * 1024 * 1024;

type Rec = Record<string, unknown>;

export type ParseProjectBackupResult =
  | { ok: true; project: VideoProject; warnings: string[] }
  | { ok: false; error: string };

export interface ParseProjectBackupOptions {
  existingIds?: ReadonlySet<string>;
  createId?: () => string;
  nowIso?: string;
  /**
   * Always assign a brand-new id, even when the backup's id is free. Restoring a backup of a deleted
   * project must never reuse its old id (autosave keeps a deleted-id tombstone that drops writes).
   */
  forceNewId?: boolean;
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CLEAN_DEPTH = 64;

const isRecord = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Deep clone of JSON data that drops prototype-pollution keys at every level. */
function cleanClone(value: unknown, depth = 0): unknown {
  if (depth > MAX_CLEAN_DEPTH) throw new Error("depth");
  if (Array.isArray(value)) return value.map((item) => cleanClone(item, depth + 1));
  if (isRecord(value)) {
    const out: Rec = {};
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      out[key] = cleanClone(value[key], depth + 1);
    }
    return out;
  }
  return value;
}

// Backup validation is strict. Never turn a corrupt range into a different selection.
function backupWorkArea(project: VideoProject) {
  const area = project.workArea;
  if (!isRecord(area)) return undefined;
  const { inPoint, outPoint, loop } = area;
  if (!isFiniteNumber(inPoint) || !isFiniteNumber(outPoint) || inPoint < 0 || inPoint >= outPoint ||
      (loop !== undefined && typeof loop !== "boolean")) return undefined;
  const duration = rulerTimelineDuration(project.tracks ?? [], project.duration);
  if (outPoint > duration) return undefined;
  return loop ? { inPoint, outPoint, loop } : { inPoint, outPoint };
}

/** @throws RangeError when the serialized backup would exceed MAX_BACKUP_BYTES (it could not be re-imported). */
export function serializeProjectBackup(project: VideoProject, exportedAt: string = new Date().toISOString()): string {
  const json = JSON.stringify({ schema: PROJECT_BACKUP_SCHEMA, version: PROJECT_BACKUP_VERSION, exportedAt,
    project: { ...project, workArea: backupWorkArea(project) } },
    function (key, value) {
      if ((key === "isLocked" || key === "isDisabled") && value !== true) return undefined;
      if ((key === "labelColor" || key === "note") && isValidClip(this)) {
        return key === "note" ? sanitizeClipNote(value) : sanitizeClipLabelColor(value);
      }
      return value;
    }, 2);
  if (byteLength(json) > MAX_BACKUP_BYTES) {
    throw new RangeError("プロジェクトのデータが大きすぎるため、バックアップを作成できません（上限 5MB）。");
  }
  return json;
}

const hasId = (item: Rec): boolean => typeof item.id === "string" && item.id.trim().length > 0;
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const hasFiniteTime = (item: Rec): boolean => isFiniteNumber(item.time);
/** Every listed field must be a finite number (rendering code calls `.toFixed()` etc. on them). */
const hasFiniteFields = (item: Rec, keys: readonly string[]): boolean => keys.every((key) => isFiniteNumber(item[key]));

/** Optional project arrays: entry validators (every entry must be a plain object that passes). */
const ARRAY_ENTRY_VALIDATORS: Record<string, { label: string; valid: (item: Rec) => boolean }> = {
  textOverlays: {
    label: "テキスト",
    valid: (item) =>
      hasId(item) && typeof item.text === "string" && hasFiniteFields(item, ["x", "y", "fontSize", "rotation"]) && (item.fontSize as number) > 0,
  },
  stickers: {
    label: "ステッカー",
    valid: (item) =>
      hasId(item) && typeof item.emoji === "string" && hasFiniteFields(item, ["x", "y", "scale", "rotation"]) && (item.scale as number) > 0,
  },
  markers: { label: "マーカー", valid: (item) => hasId(item) && hasFiniteTime(item) },
  beatMarkers: { label: "ビートマーカー", valid: hasFiniteTime },
  voiceOvers: { label: "ナレーション", valid: (item) => typeof item.uri === "string" },
  effects: { label: "エフェクト", valid: (item) => typeof item.type === "string" },
  frameSlots: {
    label: "フレームスロット",
    valid: (item) =>
      hasId(item) &&
      (item.videoUri === null || typeof item.videoUri === "string") &&
      isFiniteNumber(item.duration) &&
      item.duration >= 0,
  },
};

const TRACK_TYPES = new Set(["video", "audio", "bgm"]);
const CLIP_NUMERIC_FIELDS = ["duration", "trimStart", "trimEnd", "timelineOffset", "speed", "volume"] as const;
/**
 * A clip must have a non-empty string id, a string sourceUri, a string (or absent) name, and finite numeric
 * timing/level fields (the editor calls `.toFixed()` on them): duration/trimStart/timelineOffset/volume >= 0,
 * trimEnd >= trimStart, speed > 0.
 */
const isValidClip = (clip: unknown): clip is Rec => {
  if (!isRecord(clip) || !hasId(clip) || typeof clip.sourceUri !== "string") return false;
  if (clip.name !== undefined && typeof clip.name !== "string") return false;
  if (!hasFiniteFields(clip, CLIP_NUMERIC_FIELDS)) return false;
  const { duration, trimStart, trimEnd, timelineOffset, speed, volume } = clip as Record<(typeof CLIP_NUMERIC_FIELDS)[number], number>;
  return duration >= 0 && trimStart >= 0 && trimEnd >= trimStart && timelineOffset >= 0 && speed > 0 && volume >= 0;
};

/**
 * Keeps only plain-object clips with a non-empty string id and a string sourceUri, recursing into
 * `compound.clips` (and defensively `compound.tracks[*].clips`). Returns the number of dropped clips.
 */
function sanitizeClipList(clips: unknown[], depth: number): { clips: Rec[]; dropped: number } {
  let dropped = 0;
  const out: Rec[] = [];
  for (const rawClip of clips) {
    if (!isValidClip(rawClip)) {
      dropped += 1;
      continue;
    }
    const clip: Rec = rawClip.name === undefined ? { ...rawClip, name: "" } : rawClip;
    if (clip.isDisabled !== true) delete clip.isDisabled;
    const note = sanitizeClipNote(clip.note);
    if (note) clip.note = note;
    else delete clip.note;
    if (!sanitizeClipLabelColor(clip.labelColor)) delete clip.labelColor;
    const compound = clip.compound;
    if (compound === undefined) {
      out.push(clip);
      continue;
    }
    if (!isRecord(compound) || depth >= MAX_CLEAN_DEPTH) {
      // An unusable compound payload: keep the clip itself, drop the broken compound data.
      const rest: Rec = { ...clip };
      delete rest.compound;
      out.push(rest);
      dropped += 1;
      continue;
    }
    const nextCompound: Rec = { ...compound };
    if (compound.clips !== undefined) {
      const inner = sanitizeClipList(Array.isArray(compound.clips) ? compound.clips : [], depth + 1);
      if (!Array.isArray(compound.clips)) dropped += 1;
      nextCompound.clips = inner.clips;
      dropped += inner.dropped;
    }
    if (compound.tracks !== undefined) {
      const inner = sanitizeTrackList(Array.isArray(compound.tracks) ? compound.tracks : [], depth + 1);
      if (!Array.isArray(compound.tracks)) dropped += 1;
      nextCompound.tracks = inner.tracks;
      dropped += inner.dropped + inner.droppedTracks;
    }
    out.push({ ...clip, compound: nextCompound });
  }
  return { clips: out, dropped };
}

/** Keeps tracks that are plain objects with a valid `type` and a `clips` array; sanitizes their clips. */
function sanitizeTrackList(tracks: unknown[], depth: number): { tracks: Rec[]; droppedTracks: number; dropped: number } {
  const counts = { video: 0, audio: 0, bgm: 0 };
  let droppedTracks = 0;
  let dropped = 0;
  const out: Rec[] = [];
  for (const track of tracks) {
    if (!isRecord(track) || !Array.isArray(track.clips) || typeof track.type !== "string" || !TRACK_TYPES.has(track.type)) {
      droppedTracks += 1;
      continue;
    }
    const inner = sanitizeClipList(track.clips, depth);
    dropped += inner.dropped;
    // Track volume is rendered/mixed numerically; fall back to unity gain when missing or invalid.
    const volume = isFiniteNumber(track.volume) && track.volume >= 0 ? track.volume : 1;
    const type = track.type as TrackType;
    const label = sanitizeTrackLabel(track.label, defaultTrackLabel(type, counts[type]++));
    const color = isValidTrackColor(track.color) ? track.color : defaultTrackColor(type);
    const clean: Rec = { ...track, label, color, volume, clips: inner.clips };
    if (clean.isLocked !== true) delete clean.isLocked;
    const pan = normalizeTrackPan(track.pan);
    if (pan) clean.pan = pan;
    else delete clean.pan;
    out.push(clean);
  }
  return { tracks: out, droppedTracks, dropped };
}

/** Id that is neither taken nor empty: draws from `createId` a few times, then appends a numeric suffix. */
function uniqueId(createId: () => string, isTaken: (id: string) => boolean): string {
  let candidate = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    candidate = createId();
    if (typeof candidate === "string" && candidate.trim() && !isTaken(candidate)) return candidate;
  }
  const base = typeof candidate === "string" && candidate.trim() ? candidate : "proj";
  let suffix = 1;
  while (isTaken(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function sanitizeColorAdjustments(value: unknown): ColorAdjustments {
  const source = isRecord(value) ? value : {};
  const out: ColorAdjustments = { ...DEFAULT_COLOR_ADJUSTMENTS };
  for (const key of Object.keys(DEFAULT_COLOR_ADJUSTMENTS) as ColorAdjustmentKey[]) {
    const raw = source[key];
    const range = COLOR_ADJUSTMENT_LABELS[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      out[key] = range ? Math.min(range.max, Math.max(range.min, raw)) : raw;
    }
  }
  // Optional structured grading data is kept as plain cleaned objects.
  if (isRecord(source.colorWheels)) out.colorWheels = source.colorWheels as unknown as ColorAdjustments["colorWheels"];
  if (isRecord(source.toneCurves)) out.toneCurves = source.toneCurves as unknown as ColorAdjustments["toneCurves"];
  return out;
}

export function parseProjectBackup(rawJson: string, options: ParseProjectBackupOptions = {}): ParseProjectBackupResult {
  if (typeof rawJson !== "string" || !rawJson.trim()) return fail("バックアップファイルが空です。");
  if (byteLength(rawJson) > MAX_BACKUP_BYTES) return fail("バックアップファイルが大きすぎます（上限 5MB）。");

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return fail("JSON として読み込めませんでした。ファイルが壊れている可能性があります。");
  }
  if (!isRecord(parsed) || parsed.schema !== PROJECT_BACKUP_SCHEMA) return fail("VideoEdit Pro のバックアップファイルではありません。");
  if (parsed.version !== PROJECT_BACKUP_VERSION) return fail("未対応のバックアップ形式バージョンです。");
  if (!isRecord(parsed.project)) return fail("バックアップにプロジェクトが含まれていません。");

  let source: Rec;
  try {
    source = cleanClone(parsed.project) as Rec;
  } catch {
    return fail("バックアップの構造が深すぎるため読み込めません。");
  }

  const title = typeof source.title === "string" ? source.title.trim() : "";
  if (!title) return fail("プロジェクト名が見つかりません。");
  if (typeof source.videoUri !== "string") return fail("メイン動画の参照が見つかりません。");
  if (typeof source.duration !== "number" || !Number.isFinite(source.duration) || source.duration < 0) {
    return fail("動画の長さが不正です。");
  }
  const duration = source.duration;

  const warnings: string[] = [];
  const nowIso = options.nowIso ?? new Date().toISOString();
  const existingIds = options.existingIds;
  const createId = options.createId ?? newProjectId;

  const originalId = typeof source.id === "string" && source.id.trim() ? source.id : "";
  let id = originalId;
  if (!originalId) {
    id = uniqueId(createId, (candidate) => existingIds?.has(candidate) === true);
    warnings.push("プロジェクト ID がなかったため新しい ID を割り当てました。");
  } else if (options.forceNewId) {
    id = uniqueId(createId, (candidate) => candidate === originalId || existingIds?.has(candidate) === true);
  } else if (existingIds?.has(originalId)) {
    id = uniqueId(createId, (candidate) => candidate === originalId || existingIds.has(candidate));
    warnings.push("同じ ID のプロジェクトが既にあるため、新しい ID で復元しました。");
  }

  // `tracks` stays undefined for legacy projects so the editor keeps their trimStart / trimEnd / speed.
  let tracks: VideoProject["tracks"] | undefined;
  if (Array.isArray(source.tracks)) {
    const { tracks: kept, droppedTracks, dropped } = sanitizeTrackList(source.tracks, 0);
    if (droppedTracks > 0) warnings.push("不正なトラックを除外しました。");
    if (dropped > 0) warnings.push(`不正なクリップを ${dropped} 件除外しました。`);
    tracks = kept as unknown as VideoProject["tracks"];
  } else if (source.tracks !== undefined) {
    warnings.push("トラック情報が不正なため読み込めませんでした。");
  }

  const project: VideoProject = {
    thumbnailUri: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    trimStart: 0,
    trimEnd: duration,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    ...(source as Partial<VideoProject>),
    id,
    title,
    videoUri: source.videoUri,
    duration,
    tracks: tracks as VideoProject["tracks"],
  };
  if (tracks === undefined) delete (project as Partial<VideoProject>).tracks;

  const projectRec = project as unknown as Rec;
  for (const [key, { label, valid }] of Object.entries(ARRAY_ENTRY_VALIDATORS)) {
    const value = projectRec[key];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      if (key === "textOverlays" || key === "frameSlots") projectRec[key] = [];
      else delete projectRec[key];
      warnings.push(`${label}の情報が不正なため読み込めませんでした。`);
      continue;
    }
    const kept = value.filter((item) => isRecord(item) && valid(item));
    if (kept.length !== value.length) warnings.push(`不正な${label}を ${value.length - kept.length} 件除外しました。`);
    projectRec[key] = kept;
  }

  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  const workArea = backupWorkArea(project);
  if (workArea) project.workArea = workArea;
  else delete project.workArea;

  const clampTime = (value: number) => Math.min(duration, Math.max(0, value));
  project.trimStart = finite(project.trimStart) ? clampTime(project.trimStart) : 0;
  project.trimEnd = finite(project.trimEnd) ? clampTime(project.trimEnd) : duration;
  if (project.trimEnd < project.trimStart) {
    project.trimStart = 0;
    project.trimEnd = duration;
  }
  if (!finite(project.speed) || project.speed <= 0) project.speed = 1;
  if (typeof project.thumbnailUri !== "string") project.thumbnailUri = null;
  if (typeof project.createdAt !== "string") project.createdAt = nowIso;
  if (typeof project.updatedAt !== "string") project.updatedAt = nowIso;

  if (source.adjustmentLayers !== undefined) {
    project.adjustmentLayers = sanitizeAdjustmentLayers(source.adjustmentLayers);
  }
  if (source.colorAdjustments !== undefined) {
    project.colorAdjustments = sanitizeColorAdjustments(source.colorAdjustments);
  }
  return { ok: true, project, warnings };
}

// ---- File I/O ----

export class ProjectBackupFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectBackupFileError";
  }
}

const TOO_LARGE_MESSAGE = "バックアップファイルが大きすぎます（上限 5MB）。";

export async function exportProjectBackupFile(project: VideoProject): Promise<{ filename: string }> {
  const filename = exportFilename(project.title, "videoedit.json");
  const content = serializeProjectBackup(project);
  if (isNativeRuntime()) {
    const [{ Directory, File, Paths }, Sharing] = await Promise.all([import("expo-file-system"), import("expo-sharing")]);
    if (!(await Sharing.isAvailableAsync())) {
      throw new ProjectBackupFileError("この端末ではファイルの共有機能を利用できません。");
    }
    const directory = new Directory(Paths.cache, `project-backup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    directory.create();
    const file = new File(directory, filename);
    file.create();
    file.write(content);
    await Sharing.shareAsync(file.uri, { mimeType: "application/json", UTI: "public.json", dialogTitle: filename });
    return { filename };
  }
  downloadExportBlob(filename, content, "application/json;charset=utf-8");
  return { filename };
}

/** Resolves to the picked file's text, or `null` when the user cancels. */
export async function pickProjectBackupJson(): Promise<string | null> {
  return pickTextFile(".json,application/json", MAX_BACKUP_BYTES, new ProjectBackupFileError(TOO_LARGE_MESSAGE));
}
