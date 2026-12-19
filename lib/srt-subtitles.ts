import {
  buildCaptionOverlays, formatSrt, formatTimestamp, formatVtt, isVttText,
  parseSubtitlesDetailed, partitionCuesByDuration,
} from "./auto-captions";
import type { TextOverlay, VideoProject } from "./editor-context";
import { exportFilename, InterchangeExportError, saveTextExport } from "./export-interchange";
import { byteLength, pickTextFile } from "./text-file-picker";

export const MAX_SUBTITLE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SUBTITLE_CUES = 2000;
export type SubtitleFormat = "srt" | "vtt";
const tooLarge = "字幕ファイルが大きすぎます（上限 2MB）。";

function milliseconds(seconds: number): number {
  return Number.isFinite(seconds) ? Math.round(Math.max(0, seconds) * 1000) : 0;
}

export const formatSrtTimestamp = (seconds: number) => formatTimestamp(milliseconds(seconds), ",");
export const formatVttTimestamp = (seconds: number) => formatTimestamp(milliseconds(seconds), ".");

export function serializeSubtitles(overlays: readonly TextOverlay[], format: SubtitleFormat, projectDuration?: number): string {
  const timed = overlays.map((overlay) => ({
    ...overlay,
    startTime: overlay.startTime ?? 0,
    endTime: overlay.endTime ?? Math.max(projectDuration ?? 3, 0.5),
  }));
  return format === "srt" ? formatSrt(timed) : formatVtt(timed);
}

type SubtitleResult =
  | { ok: true; overlays: TextOverlay[]; format: SubtitleFormat; warnings: string[] }
  | { ok: false; error: string };

export function parseSubtitles(input: string, options: { maxDurationSec?: number; createId?: () => string } = {}): SubtitleResult {
  if (byteLength(input) > MAX_SUBTITLE_FILE_BYTES) return { ok: false, error: tooLarge };
  const { cues, invalidBlocks } = parseSubtitlesDetailed(input);
  if (!cues.length) return { ok: false, error: "有効な字幕がありません。SRT / VTT の形式と時刻を確認してください。" };
  const { inRange, skipped } = partitionCuesByDuration(cues, options.maxDurationSec);
  if (!inRange.length) return { ok: false, error: "すべての字幕が動画の長さを超えています。" };
  const warnings: string[] = [];
  if (invalidBlocks.length) warnings.push(`形式が不正な字幕 ${invalidBlocks.length} 件を除外しました。`);
  if (skipped.length) warnings.push(`動画の範囲外の字幕 ${skipped.length} 件を除外しました。`);
  if (inRange.length > MAX_SUBTITLE_CUES) warnings.push(`上限の ${MAX_SUBTITLE_CUES} 件まで読み込みました。`);
  const overlays = buildCaptionOverlays(inRange.slice(0, MAX_SUBTITLE_CUES), "classic-outline", {
    timelineDuration: options.maxDurationSec,
    idPrefix: `caption-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
  if (options.createId) {
    const used = new Set<string>();
    for (const overlay of overlays) {
      const id = options.createId();
      if (id && !used.has(id)) overlay.id = id;
      used.add(overlay.id);
    }
  }
  return { ok: true, format: isVttText(input.trimStart()) ? "vtt" : "srt", overlays, warnings };
}

export function pickSubtitleFile(): Promise<string | null> {
  return pickTextFile(".srt,.vtt,text/plain,text/vtt", MAX_SUBTITLE_FILE_BYTES, new RangeError(tooLarge));
}

export class SubtitleExportError extends InterchangeExportError {
  constructor() {
    super("書き出せるテキスト・字幕がありません");
    this.name = "SubtitleExportError";
  }
}

export async function exportSubtitleFile(
  project: Pick<VideoProject, "title" | "duration"> & { textOverlays: readonly TextOverlay[] },
  format: SubtitleFormat,
): Promise<{ filename: string; cueCount: number }> {
  const content = serializeSubtitles(project.textOverlays, format, project.duration);
  // Cue bodies escape '>', so only timing lines contain an arrow.
  const cueCount = content.match(/ --> /gu)?.length ?? 0;
  if (!cueCount) throw new SubtitleExportError();
  const filename = exportFilename(project.title, format);
  await saveTextExport(filename, content, format === "srt" ? "application/x-subrip" : "text/vtt");
  return { filename, cueCount };
}
