export const MAX_CAPTION_AUDIO_BYTES = 16 * 1024 * 1024;
export const CAPTION_AUDIO_MIME_TYPES = ["audio/wav", "audio/mpeg", "audio/mp4", "audio/webm", "audio/ogg"] as const;

export type CaptionTranscriptionInput = {
  audioBase64: string;
  mimeType: (typeof CAPTION_AUDIO_MIME_TYPES)[number];
  language?: string;
  prompt?: string;
};

export type CaptionTranscriptionResponse =
  | { ok: true; language: string; duration: number; text: string; segments: { start: number; end: number; text: string }[] }
  | { ok: false; code: "SERVICE_UNCONFIGURED" | "FILE_TOO_LARGE" | "INVALID_FORMAT" | "TRANSCRIPTION_FAILED"; error: string }
  | { ok: false; code: "RATE_LIMITED"; error: string; retryAfterSec?: number };
