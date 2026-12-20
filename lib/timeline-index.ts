import { BLUR_MODE_LABELS, sanitizeClipBlur } from "./blur-fx";
import { isClipDisabled } from "./clip-disable";
import { resolveClipDisplayColor, sanitizeClipLabelColor, sanitizeClipNote } from "./clip-meta";
import { clipTimelineDuration } from "./direct-keyframe-edit";
import type { TextOverlay, TimelineClip, TimelineMarker, TimelineTrack } from "./editor-context";
import { normalizeAudioEq } from "./render-plan/audio-fx";
import { sanitizeSpeedRamp } from "./speed-ramp";
import { projectMarkers } from "./timeline-markers";

export type TimelineIndexKind = "clip" | "text" | "marker";
export type TimelineIndexEntry = {
  key: string;
  kind: TimelineIndexKind;
  title: string;
  subtitle: string;
  time: number;
  endTime?: number;
  trackId?: string;
  clipId?: string;
  color?: string;
  note?: string;
  labelColor?: string;
  disabled?: boolean;
  badges: string[];
};

const disabledBadge = "無効";

function clipBadges(clip: TimelineClip): string[] {
  const badges: string[] = [];
  if (isClipDisabled(clip)) badges.push(disabledBadge);
  if (clip.compound) badges.push("複合");
  if (clip.isReversed) badges.push("逆再生");
  const ramp = sanitizeSpeedRamp(clip.speedRamp);
  const curve = clip.speedCurve?.points;
  if ((Number.isFinite(clip.speed) && clip.speed > 0 && clip.speed !== 1)
    || ramp?.points.some(p => p.speed !== 1)
    || (Array.isArray(curve) && curve.some(p => Number.isFinite(p?.speed) && p.speed !== 1))) badges.push("速度");
  const blur = sanitizeClipBlur(clip.blur);
  if (blur) badges.push(BLUR_MODE_LABELS[blur.mode]);
  if (clip.chromaKey?.enabled) badges.push("クロマキー");
  if (Array.isArray(clip.masks) && clip.masks.length) badges.push("マスク");
  if (normalizeAudioEq(clip.audioEq)) badges.push("EQ");
  if (clip.transition?.type && clip.transition.type !== "none") badges.push("切替効果");
  if (clip.isStabilized) badges.push("手ぶれ補正");
  if (clip.isFlippedH || clip.isFlippedV) badges.push("反転");
  if (Number.isFinite(clip.freezeFrameAt)) badges.push("フリーズ");
  if (clip.keyframes?.length) badges.push("キーフレーム");
  if ((clip.audioFadeIn ?? 0) > 0 || (clip.audioFadeOut ?? 0) > 0) badges.push("音声フェード");
  if (clip.autoDuck) badges.push("ダッキング");
  return badges;
}

const label = (value: unknown, fallback: string) =>
  typeof value === "string" && value.trim() ? value : fallback;

export function buildTimelineIndex({ tracks, textOverlays, markers }: {
  tracks?: readonly TimelineTrack[];
  textOverlays?: readonly TextOverlay[];
  markers?: readonly TimelineMarker[];
}): TimelineIndexEntry[] {
  // Insert in tie-break order. Source positions also disambiguate duplicate saved IDs.
  const entries: TimelineIndexEntry[] = projectMarkers(markers).map(m => ({
    key: `marker:${m.index}`, kind: "marker", title: m.label, subtitle: "マーカー",
    time: m.time, color: m.color, badges: [],
  }));
  if (Array.isArray(textOverlays)) textOverlays.forEach((overlay, index) => {
    const time = overlay?.startTime;
    if (!Number.isFinite(time) || time < 0) return;
    entries.push({
      key: `text:${index}`, kind: "text", title: label(overlay.text, "無題"),
      subtitle: overlay.isCaption ? "字幕" : "テキスト", time,
      endTime: Number.isFinite(overlay.endTime) ? Math.max(time, overlay.endTime) : undefined,
      badges: [],
    });
  });
  if (Array.isArray(tracks)) tracks.forEach((track: TimelineTrack, i) => {
    if (!Array.isArray(track?.clips)) return;
    track.clips.forEach((clip, j) => {
      const time = clip?.timelineOffset;
      if (!Number.isFinite(time) || time < 0) return;
      entries.push({
        key: `clip:${i}:${j}`, kind: "clip", title: label(clip.name, "無題のクリップ"),
        subtitle: label(track.label, "クリップ"), time, endTime: time + clipTimelineDuration(clip),
        trackId: track.id, clipId: clip.id, color: resolveClipDisplayColor(clip, track.color),
        note: sanitizeClipNote(clip.note), labelColor: sanitizeClipLabelColor(clip.labelColor),
        disabled: isClipDisabled(clip) || undefined, badges: clipBadges(clip),
      });
    });
  });
  return entries.sort((a, b) => a.time - b.time);
}

export function filterTimelineIndex(entries: readonly TimelineIndexEntry[], options: {
  query?: string;
  kind?: TimelineIndexKind | "all";
  effectsOnly?: boolean;
  labelColor?: string;
}): TimelineIndexEntry[] {
  const query = options.query?.trim().toLowerCase();
  const labelColor = options.labelColor?.toLowerCase();
  return entries.filter(entry =>
    (!options.kind || options.kind === "all" || entry.kind === options.kind)
    && (!options.effectsOnly || entry.badges.some(badge => badge !== disabledBadge))
    && (!labelColor || labelColor === "all"
      || (labelColor === "any" ? Boolean(entry.labelColor) : entry.labelColor?.toLowerCase() === labelColor))
    && (!query || [entry.title, entry.subtitle, entry.note, ...entry.badges].some(s => s?.toLowerCase().includes(query))));
}

export function summarizeTimelineIndex(entries: readonly TimelineIndexEntry[]) {
  const counts = { total: entries.length, clips: 0, texts: 0, markers: 0 };
  for (const entry of entries) counts[`${entry.kind}s`]++;
  return counts;
}
