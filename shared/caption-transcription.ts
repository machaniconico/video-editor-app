export const MAX_CAPTION_AUDIO_BYTES = 16 * 1024 * 1024;
export const CAPTION_AUDIO_MIME_TYPES = ["audio/wav", "audio/mpeg", "audio/mp4", "audio/webm", "audio/ogg"] as const;

export type CaptionTranscriptionInput = {
  audioBase64: string;
  mimeType: (typeof CAPTION_AUDIO_MIME_TYPES)[number];
  language?: string;
  prompt?: string;
};

export type CaptionWord = { word: string; start: number; end: number };

/**
 * True when every non-blank word has finite, non-negative, non-inverted timing and start times never
 * go backwards. One bad word makes the whole list untrustworthy, so callers fall back to segments.
 */
export function hasUsableWordTimings(words: readonly CaptionWord[]): boolean {
  let previousStart = 0;
  for (const { word, start, end } of words) {
    if (!word.trim()) continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < previousStart || end < start) return false;
    previousStart = start;
  }
  return true;
}

export type CaptionTranscriptionResponse =
  | { ok: true; language: string; duration: number; text: string; segments: { start: number; end: number; text: string }[]; words?: CaptionWord[] }
  | { ok: false; code: "SERVICE_UNCONFIGURED" | "FILE_TOO_LARGE" | "INVALID_FORMAT" | "TRANSCRIPTION_FAILED"; error: string }
  | { ok: false; code: "RATE_LIMITED"; error: string; retryAfterSec?: number };
