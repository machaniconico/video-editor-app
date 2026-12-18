import type { TimelineClip, TimelineTrack, VideoProject } from "./editor-context";
import { MAX_COMPOUND_DEPTH } from "./compound-clips";

export interface MediaRef {
  uri: string;
  /** Human readable places that use this media (Japanese UI labels). */
  usages: string[];
  kind: "video" | "audio";
}

type Kind = MediaRef["kind"];
type Rec = Record<string, unknown>;

const isRecord = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);
const trackKind = (track: { type?: unknown }): Kind => (track.type === "audio" || track.type === "bgm" ? "audio" : "video");
const isUri = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** BGM lives in `bgmTrack`; a bare `bgm` key is tolerated for hand-written / legacy data. */
const BGM_KEYS = ["bgmTrack", "bgm"] as const;

/** Child clip lists of a compound clip: `compound.clips` (current shape) and defensively `compound.tracks[*].clips`. */
function compoundClipLists(clip: Rec): { list: unknown[]; path: "clips" | number }[] {
  const compound = clip.compound;
  if (!isRecord(compound)) return [];
  const lists: { list: unknown[]; path: "clips" | number }[] = [];
  if (Array.isArray(compound.clips)) lists.push({ list: compound.clips, path: "clips" });
  if (Array.isArray(compound.tracks)) {
    compound.tracks.forEach((track, index) => {
      if (isRecord(track) && Array.isArray(track.clips)) lists.push({ list: track.clips, path: index });
    });
  }
  return lists;
}

export function collectProjectMediaRefs(project: VideoProject): MediaRef[] {
  const refs = new Map<string, MediaRef>();
  const add = (uri: unknown, kind: Kind, usage: string) => {
    if (!isUri(uri)) return;
    const found = refs.get(uri);
    if (!found) {
      refs.set(uri, { uri, usages: [usage], kind });
      return;
    }
    if (!found.usages.includes(usage)) found.usages.push(usage);
    if (kind === "video") found.kind = "video";
  };

  const visitClips = (clips: unknown, kind: Kind, label: string, depth: number) => {
    if (!Array.isArray(clips)) return;
    for (const clip of clips) {
      if (!isRecord(clip)) continue;
      const name = typeof clip.name === "string" && clip.name.trim() ? clip.name.trim() : "クリップ";
      add(clip.sourceUri, kind, `${label}: ${name}`);
      if (depth < MAX_COMPOUND_DEPTH) {
        for (const { list } of compoundClipLists(clip)) visitClips(list, kind, `${label}: ${name}`, depth + 1);
      }
    }
  };

  const source = project as unknown as Rec;
  add(source.videoUri, "video", "メイン動画");
  if (Array.isArray(source.tracks)) {
    for (const track of source.tracks) {
      if (!isRecord(track)) continue;
      const label = typeof track.label === "string" && track.label.trim() ? track.label.trim() : "トラック";
      visitClips(track.clips, trackKind(track), label, 0);
    }
  }
  for (const key of BGM_KEYS) {
    const bgm = source[key];
    if (isRecord(bgm)) add(bgm.uri, "audio", "BGM");
  }
  if (Array.isArray(source.voiceOvers)) {
    for (const voice of source.voiceOvers) if (isRecord(voice)) add(voice.uri, "audio", "ナレーション");
  }
  if (Array.isArray(source.frameSlots)) {
    for (const slot of source.frameSlots) if (isRecord(slot)) add(slot.videoUri, "video", "フレームスロット");
  }
  return [...refs.values()];
}

export async function detectMissingMedia(
  project: VideoProject,
  checkExists: (uri: string) => boolean | Promise<boolean>,
): Promise<MediaRef[]> {
  const refs = collectProjectMediaRefs(project);
  const results = await Promise.all(
    refs.map(async (ref) => {
      try {
        return (await checkExists(ref.uri)) === true;
      } catch {
        return false;
      }
    }),
  );
  return refs.filter((_, index) => !results[index]);
}

/** Replaces `oldUri` in `items[*][key]`; returns the same array when nothing changed. */
function relinkField<T>(items: T[], key: string, oldUri: string, newUri: string, count: { n: number }): T[] {
  let next: T[] | null = null;
  items.forEach((item, index) => {
    if (!isRecord(item) || item[key] !== oldUri) return;
    next ??= [...items];
    next[index] = { ...item, [key]: newUri };
    count.n += 1;
  });
  return next ?? items;
}

function relinkClips(clips: TimelineClip[], oldUri: string, newUri: string, count: { n: number }, depth: number): TimelineClip[] {
  let next: TimelineClip[] | null = null;
  clips.forEach((clip, index) => {
    if (!isRecord(clip)) return;
    let updated: Rec = clip;
    if (clip.sourceUri === oldUri) {
      updated = { ...updated, sourceUri: newUri };
      count.n += 1;
    }
    const compound = clip.compound;
    if (isRecord(compound) && depth < MAX_COMPOUND_DEPTH) {
      let nextCompound: Rec = compound;
      if (Array.isArray(compound.clips)) {
        const children = relinkClips(compound.clips as TimelineClip[], oldUri, newUri, count, depth + 1);
        if (children !== compound.clips) nextCompound = { ...nextCompound, clips: children };
      }
      if (Array.isArray(compound.tracks)) {
        const tracks = relinkTrackList(compound.tracks as TimelineTrack[], oldUri, newUri, count, depth + 1);
        if (tracks !== compound.tracks) nextCompound = { ...nextCompound, tracks };
      }
      if (nextCompound !== compound) updated = { ...updated, compound: nextCompound };
    }
    if (updated !== clip) {
      next ??= [...clips];
      next[index] = updated as unknown as TimelineClip;
    }
  });
  return next ?? clips;
}

function relinkTrackList(tracks: TimelineTrack[], oldUri: string, newUri: string, count: { n: number }, depth: number): TimelineTrack[] {
  let next: TimelineTrack[] | null = null;
  tracks.forEach((track, index) => {
    if (!isRecord(track) || !Array.isArray(track.clips)) return;
    const clips = relinkClips(track.clips, oldUri, newUri, count, depth);
    if (clips === track.clips) return;
    next ??= [...tracks];
    next[index] = { ...track, clips };
  });
  return next ?? tracks;
}

/**
 * Replaces `oldUri` in every clip (including compound children) of `tracks`.
 * Returns the same array when nothing matched, so callers can detect a change by identity.
 */
export function relinkTracks(tracks: TimelineTrack[], oldUri: string, newUri: string): TimelineTrack[] {
  if (!Array.isArray(tracks) || oldUri === newUri || typeof newUri !== "string" || !newUri.trim() || typeof oldUri !== "string") {
    return tracks;
  }
  return relinkTrackList(tracks, oldUri, newUri, { n: 0 }, 0);
}

export function relinkProjectMedia(
  project: VideoProject,
  oldUri: string,
  newUri: string,
): { project: VideoProject; replacedCount: number } {
  if (oldUri === newUri || typeof newUri !== "string" || !newUri.trim() || typeof oldUri !== "string") {
    return { project, replacedCount: 0 };
  }
  const count = { n: 0 };
  const source = project as unknown as Rec;
  const patch: Rec = {};

  if (source.videoUri === oldUri) {
    patch.videoUri = newUri;
    count.n += 1;
  }
  if (Array.isArray(source.tracks)) {
    const tracks = relinkTrackList(source.tracks as TimelineTrack[], oldUri, newUri, count, 0);
    if (tracks !== source.tracks) patch.tracks = tracks;
  }
  for (const key of BGM_KEYS) {
    const bgm = source[key];
    if (isRecord(bgm) && bgm.uri === oldUri) {
      patch[key] = { ...bgm, uri: newUri };
      count.n += 1;
    }
  }
  if (Array.isArray(source.voiceOvers)) {
    const voiceOvers = relinkField(source.voiceOvers, "uri", oldUri, newUri, count);
    if (voiceOvers !== source.voiceOvers) patch.voiceOvers = voiceOvers;
  }
  if (Array.isArray(source.frameSlots)) {
    const frameSlots = relinkField(source.frameSlots, "videoUri", oldUri, newUri, count);
    if (frameSlots !== source.frameSlots) patch.frameSlots = frameSlots;
  }

  if (count.n === 0) return { project, replacedCount: 0 };
  return { project: { ...project, ...patch } as VideoProject, replacedCount: count.n };
}

/**
 * `SYNC_CURRENT_PROJECT` payload for relinking `oldUri` → `newUri` in the editor: every project field the
 * relink changed (videoUri, tracks, bgm, voiceOvers, frameSlots, …). A legacy project without `tracks` is
 * shown with derived `fallbackTracks` that embed the old uri; those are relinked too and written as
 * `tracks`, so no later edit can resurrect the stale uri from the derived fallback.
 */
export function buildRelinkSyncPayload(
  project: VideoProject,
  fallbackTracks: TimelineTrack[] | undefined,
  oldUri: string,
  newUri: string,
): { payload: Partial<VideoProject>; replacedCount: number } {
  const { project: next, replacedCount } = relinkProjectMedia(project, oldUri, newUri);
  const before = project as unknown as Rec;
  const after = next as unknown as Rec;
  const payload: Rec = {};
  for (const key of Object.keys(after)) {
    if (after[key] !== before[key]) payload[key] = after[key];
  }
  let count = replacedCount;
  if (!Array.isArray(before.tracks) && Array.isArray(fallbackTracks)) {
    const counter = { n: 0 };
    const relinked =
      oldUri === newUri || typeof newUri !== "string" || !newUri.trim() || typeof oldUri !== "string"
        ? fallbackTracks
        : relinkTrackList(fallbackTracks, oldUri, newUri, counter, 0);
    if (relinked !== fallbackTracks) {
      payload.tracks = relinked;
      count += counter.n;
    }
  }
  return { payload: payload as Partial<VideoProject>, replacedCount: count };
}

const isNativeRuntime = () =>
  process.env.EXPO_OS === "ios" || process.env.EXPO_OS === "android" || globalThis.navigator?.product === "ReactNative";

/** A `blob:` URL dies with its page; fetch it to find out whether it is still alive. */
async function probeBlobUrl(uri: string): Promise<boolean> {
  if (typeof fetch !== "function") return false;
  try {
    const response = await fetch(uri);
    // Only the status matters: do not download the whole media body.
    try {
      await response.body?.cancel();
    } catch {
      /* ignore */
    }
    return response.ok === true;
  } catch {
    return false;
  }
}

/**
 * Best-effort existence check used by the editor's missing-media banner.
 * Remote / content / Photo Library references are assumed present (they cannot be probed cheaply);
 * only local `file://` media can be proven missing on native.
 */
export async function defaultCheckMediaExists(uri: string): Promise<boolean> {
  if (typeof uri !== "string" || !uri.trim()) return false;
  const value = uri.trim();
  if (!isNativeRuntime()) {
    if (/^blob:/i.test(value)) return probeBlobUrl(value);
    return /^(?:https?:\/\/|data:)/i.test(value) && value.length > value.indexOf(":") + 1;
  }
  if (/^(?:https?|content|ph|assets-library):/i.test(value)) return true;
  if (/^file:/i.test(value) || value.startsWith("/")) {
    try {
      const { File } = await import("expo-file-system");
      return new File(value.startsWith("/") ? `file://${value}` : value).exists;
    } catch {
      return false;
    }
  }
  return true;
}

/** Opens the system picker for a replacement file; resolves to its uri, or `null` when cancelled. */
export async function pickReplacementMedia(kind: MediaRef["kind"]): Promise<string | null> {
  if (kind === "video") {
    const { launchImageLibraryAsync } = await import("expo-image-picker");
    const result = await launchImageLibraryAsync({ mediaTypes: ["videos"], quality: 1 });
    return result.canceled ? null : result.assets[0]?.uri ?? null;
  }
  const DocumentPicker = await import("expo-document-picker");
  const result = await DocumentPicker.getDocumentAsync({ type: "audio/*", copyToCacheDirectory: true, multiple: false });
  return result.canceled ? null : result.assets?.[0]?.uri ?? null;
}
