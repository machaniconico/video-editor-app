import { isClipDisabled } from "./clip-disable";
import { isCompoundClip } from "./compound-clips";
import type { TimelineTrack, VideoProject } from "./editor-context";
import { rulerTimelineDuration } from "./timeline-ruler";
import { isTrackLocked } from "./track-lock";
import { formatTimelineTime, formatWorkAreaDuration, normalizeWorkArea } from "./work-area";

export interface ProjectDiagnostic {
  id: string;
  severity: "error" | "warning" | "info";
  title: string;
  detail: string;
}

export interface ProjectStats {
  totalDurationSec: number;
  aspectRatio: string;
  trackCounts: { total: number; video: number; audio: number; bgm: number; locked: number; muted: number; hidden: number };
  clipCounts: { total: number; enabled: number; disabled: number; compound: number };
  overlayCounts: { text: number; stickers: number; markers: number; adjustmentLayers: number };
  hasWorkArea: boolean;
  missingMediaCount: number;
  diagnostics: ProjectDiagnostic[];
}

export function computeProjectStats(
  project: VideoProject | null | undefined,
  options?: { missingMediaCount?: number; tracks?: TimelineTrack[] },
): ProjectStats {
  const tracks = options?.tracks ?? project?.tracks ?? [];
  const totalDurationSec = rulerTimelineDuration(tracks, project?.duration ?? 0);
  const workArea = normalizeWorkArea(project?.workArea, totalDurationSec);
  const reportedMissing = options?.missingMediaCount ?? 0;
  const missingMediaCount = project && Number.isFinite(reportedMissing) ? Math.max(0, Math.floor(reportedMissing)) : 0;
  const trackCounts = { total: tracks.length, video: 0, audio: 0, bgm: 0, locked: 0, muted: 0, hidden: 0 };
  const clipCounts = { total: 0, enabled: 0, disabled: 0, compound: 0 };
  let hasVideoClips = false;
  let hasEnabledVideo = false;

  for (const track of tracks) {
    if (track.type === "video" || track.type === "audio" || track.type === "bgm") {
      trackCounts[track.type]++;
    }
    if (isTrackLocked(track)) trackCounts.locked++;
    if (track.isMuted === true) trackCounts.muted++;
    const hidden = track.isHidden === true;
    if (hidden) trackCounts.hidden++;
    const isVideo = track.type === "video";
    if (isVideo && track.clips.length > 0) hasVideoClips = true;
    for (const clip of track.clips) {
      const disabled = isClipDisabled(clip);
      clipCounts.total++;
      if (disabled) clipCounts.disabled++;
      else clipCounts.enabled++;
      if (isCompoundClip(clip)) clipCounts.compound++;
      if (isVideo && !hidden && !disabled) hasEnabledVideo = true;
    }
  }

  const diagnostics: ProjectDiagnostic[] = [];
  if (missingMediaCount > 0) diagnostics.push({
    id: "missing-media", severity: "error", title: "欠損メディアがあります",
    detail: `見つからないメディアが ${missingMediaCount} 件あります。エディタの欠損メディア通知から再リンクしてください。`,
  });
  if (hasVideoClips && !hasEnabledVideo) diagnostics.push({
    id: "no-enabled-video", severity: "warning", title: "有効な映像クリップがありません",
    detail: "映像を書き出すには、トラックを表示し、そのトラックの映像クリップを有効にしてください。",
  });
  if (clipCounts.disabled > 0) diagnostics.push({
    id: "disabled-clips", severity: "info", title: "無効なクリップがあります",
    detail: `無効にしたクリップ ${clipCounts.disabled} 件は書き出しから除外されます。`,
  });
  if (trackCounts.locked > 0) diagnostics.push({
    id: "locked-tracks", severity: "info", title: "ロック中のトラックがあります",
    detail: `編集がロックされているトラックが ${trackCounts.locked} 件あります。`,
  });
  if (workArea) diagnostics.push({
    id: "work-area", severity: "info", title: "IN〜OUT 範囲が設定されています",
    detail: `IN ${formatTimelineTime(workArea.inPoint)} 〜 OUT ${formatTimelineTime(workArea.outPoint)}（範囲の長さ ${formatWorkAreaDuration(workArea)}）`,
  });

  return {
    totalDurationSec,
    aspectRatio: project?.aspectRatio ?? "",
    trackCounts,
    clipCounts,
    overlayCounts: {
      text: project?.textOverlays?.length || (project?.textOverlay?.text ? 1 : 0),
      stickers: project?.stickers?.length ?? 0,
      markers: project?.markers?.length ?? 0,
      adjustmentLayers: project?.adjustmentLayers?.length ?? 0,
    },
    hasWorkArea: workArea !== undefined,
    missingMediaCount,
    diagnostics,
  };
}
