import type { TimelineTrack, TrackType } from "./editor-context";

export const MAX_TRACK_LABEL_LENGTH = 24;

const defaults = {
  video: { label: "ビデオ", color: "#6366F1" },
  audio: { label: "音声", color: "#F59E0B" },
  bgm: { label: "BGM", color: "#10B981" },
};

export const TRACK_COLOR_PALETTE = [
  { label: "バイオレット", color: defaults.video.color },
  { label: "ブルー", color: "#2563EB" },
  { label: "シアン", color: "#06B6D4" },
  { label: "エメラルド", color: defaults.bgm.color },
  { label: "アンバー", color: defaults.audio.color },
  { label: "オレンジ", color: "#F97316" },
  { label: "ローズ", color: "#F43F5E" },
  { label: "スレート", color: "#64748B" },
] as const;

export function defaultTrackColor(type: TrackType): string {
  return defaults[type].color;
}

/** Index is zero-based within the track type. */
export function defaultTrackLabel(type: TrackType, index: number): string {
  return `${defaults[type].label} ${index + 1}`;
}

export type TrackMoveDirection = "up" | "down";
export type TrackMoveEdge = "top" | "bottom";

export type TrackReorderInfo = {
  index: number;
  total: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
};

export function trackSection(type: TrackType): "video" | "audio" {
  return type === "video" ? "video" : "audio";
}

export function getTrackReorderInfo(tracks: TimelineTrack[], trackId: string): TrackReorderInfo | null {
  const target = tracks.find(track => track.id === trackId);
  if (!target) return null;
  const section = trackSection(target.type);
  const sectionTracks = tracks.filter(track => trackSection(track.type) === section);
  const index = sectionTracks.indexOf(target);
  const total = sectionTracks.length;
  return { index, total, canMoveUp: index > 0, canMoveDown: index < total - 1 };
}

export function moveTrack(tracks: TimelineTrack[], trackId: string, direction: TrackMoveDirection): TimelineTrack[] {
  const index = tracks.findIndex(track => track.id === trackId);
  if (index < 0) return tracks;
  const section = trackSection(tracks[index].type);
  const step = direction === "up" ? -1 : 1;
  for (let neighbor = index + step; neighbor >= 0 && neighbor < tracks.length; neighbor += step) {
    if (trackSection(tracks[neighbor].type) !== section) continue;
    const next = [...tracks];
    next[index] = tracks[neighbor];
    next[neighbor] = tracks[index];
    return next;
  }
  return tracks;
}

export function moveTrackToEdge(tracks: TimelineTrack[], trackId: string, edge: TrackMoveEdge): TimelineTrack[] {
  const index = tracks.findIndex(track => track.id === trackId);
  if (index < 0) return tracks;

  const section = trackSection(tracks[index].type);
  const slots: number[] = [];
  tracks.forEach((track, slot) => {
    if (trackSection(track.type) === section) slots.push(slot);
  });
  const from = slots.indexOf(index);
  const to = edge === "top" ? 0 : slots.length - 1;
  if (from === to) return tracks;

  const sectionTracks = slots.map(slot => tracks[slot]);
  sectionTracks.splice(from, 1);
  sectionTracks.splice(to, 0, tracks[index]);
  const next = [...tracks];
  slots.forEach((slot, position) => { next[slot] = sectionTracks[position]; });
  return next;
}

export function sanitizeTrackLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  return Array.from(cleaned).slice(0, MAX_TRACK_LABEL_LENGTH).join("").trim() || fallback;
}

export function isValidTrackColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

export function updateTrackMeta(
  tracks: TimelineTrack[], trackId: string, patch: { label?: string; color?: string },
): TimelineTrack[] {
  const target = tracks.find(track => track.id === trackId);
  if (!target) return tracks;
  const label = sanitizeTrackLabel(patch.label, target.label);
  const color = isValidTrackColor(patch.color) ? patch.color : target.color;
  if (target.label === label && target.color === color) return tracks;
  return tracks.map(track => track === target ? { ...track, label, color } : track);
}
