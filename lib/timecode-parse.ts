import { EDITOR_FPS, formatTimecode } from "./editor-timing";

export type TimecodeParseResult =
  | { ok: false; error: string }
  | { ok: true; targetSec: number; unclampedSec: number; clamped: boolean; isRelative: boolean; timecode: string };

export function formatSecondsAsTimecode(seconds: number, fps = EDITOR_FPS): string {
  if (!Number.isSafeInteger(fps) || fps <= 0) fps = EDITOR_FPS;
  const clamped = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const frame = Math.floor(clamped * fps + 1e-4);
  if (!Number.isSafeInteger(frame)) return formatTimecode(0);
  if (fps === EDITOR_FPS) return formatTimecode(frame);
  const whole = Math.floor(frame / fps);
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60, frame % fps]
    .map(n => String(n).padStart(2, "0")).join(":");
}

export function parseTimecodeInput(
  raw: string,
  { currentSec, maxSec, fps = EDITOR_FPS }: { currentSec: number; maxSec: number; fps?: number },
): TimecodeParseResult {
  const input = raw.trim()
    .replace(/^[−ー]/, "-")
    .replace(/[０-９：．＋－ｆＦｓＳ]/g, c => c.normalize("NFKC"))
    .toLowerCase();
  if (!input) return { ok: false, error: "移動先を入力してください" };
  if (!Number.isSafeInteger(fps) || fps <= 0) return { ok: false, error: "フレームレートが不正です" };

  const isRelative = /^[+-]/.test(input);
  const value = isRelative ? input.slice(1) : input;
  let seconds: number;
  if (/^\d+f$/.test(value)) {
    seconds = Number(value.slice(0, -1)) / fps;
  } else if (/^\d+(?:\.\d+)?s?$/.test(value)) {
    seconds = Number(value.replace(/s$/, ""));
  } else {
    // Three fields always mean hours, minutes and seconds. Only four include frames.
    const parts = value.split(":");
    if (parts.length < 2 || parts.length > 4 || !parts.every((part, index) =>
      index === parts.length - 1 && parts.length < 4 ? /^\d+(?:\.\d+)?$/.test(part) : /^\d+$/.test(part)
    )) return { ok: false, error: "秒数、フレーム数（例 15f）、または時刻を入力してください" };

    const [hours, minutes, secs, frames = 0] = (parts.length === 2 ? [0, ...parts.map(Number)] : parts.map(Number));
    if (parts.length >= 3 && minutes >= 60) return { ok: false, error: "分は0〜59で指定してください" };
    if (secs >= 60) return { ok: false, error: "秒は60未満で指定してください" };
    if (frames >= fps) return { ok: false, error: `フレームは0〜${fps - 1}で指定してください` };
    seconds = hours * 3600 + minutes * 60 + secs + frames / fps;
  }

  const unclampedSec = isRelative ? currentSec + (input[0] === "-" ? -seconds : seconds) : seconds;
  if (!Number.isSafeInteger(Math.round(seconds * fps)) || !Number.isSafeInteger(Math.round(unclampedSec * fps))) {
    return { ok: false, error: "時刻が扱える範囲を超えています" };
  }
  const end = Number.isFinite(maxSec) ? Math.max(0, maxSec) : 0;
  const targetSec = Math.min(end, Math.max(0, unclampedSec));
  return {
    ok: true, targetSec, unclampedSec, clamped: targetSec !== unclampedSec, isRelative,
    timecode: formatSecondsAsTimecode(targetSec, fps),
  };
}
