import { TRPCClientError } from "@trpc/client";
import { MAX_CAPTION_AUDIO_BYTES, type CaptionTranscriptionInput, type CaptionTranscriptionResponse } from "../shared/caption-transcription";
import { cuesFromWhisperSegments, type CaptionCue } from "./auto-captions";
import { parseWavHeader } from "./audio-wav";
import type { VideoProject } from "./editor-context";

const messages = {
  SERVICE_UNCONFIGURED: "自動字幕サービスに接続できません。サーバーの設定を確認するか、下の SRT / VTT 取り込みをご利用ください。",
  NO_AUDIO: "文字起こしできる音声がありません。素材とミュート設定を確認してください。",
  FILE_TOO_LARGE: "音声が 16 MB を超えています。タイムラインを短くしてお試しください。",
  RATE_LIMITED: "リクエストが多すぎます。しばらくしてから再試行してください。",
  TRANSCRIPTION_FAILED: "文字起こしできませんでした。音声を確認して、もう一度お試しください。",
  NETWORK_ERROR: "自動字幕サービスと通信できませんでした。接続を確認して、もう一度お試しください。",
};

export class WhisperCaptionError extends Error {
  constructor(readonly code: keyof typeof messages, message: string = messages[code]) {
    super(message);
    this.name = "WhisperCaptionError";
  }
}

function rateLimitedError(retryAfterSec?: number): WhisperCaptionError {
  if (typeof retryAfterSec !== "number" || !Number.isFinite(retryAfterSec) || retryAfterSec <= 0) {
    return new WhisperCaptionError("RATE_LIMITED");
  }
  return new WhisperCaptionError(
    "RATE_LIMITED",
    `リクエストが多すぎます。しばらくしてから再試行してください（約 ${Math.ceil(retryAfterSec)} 秒後）。`,
  );
}

function retryAfterSeconds(header: string | null): number | undefined {
  if (!header) return;
  if (/^\d+$/u.test(header)) return Number(header);
  return (Date.parse(header) - Date.now()) / 1000;
}

export type CaptionLanguage = "ja" | "en";
type RenderWav = (project: VideoProject) => Promise<Uint8Array>;

type TranscribeProjectOptions = {
  project: VideoProject;
  language?: CaptionLanguage;
  prompt?: string;
  renderWav?: RenderWav;
  callTranscribe: (input: CaptionTranscriptionInput) => Promise<CaptionTranscriptionResponse>;
};

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function audioBytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  // Keep chunks aligned to three bytes so padding appears only at the end.
  for (let start = 0; start < bytes.length; start += 12_288) {
    let encoded = "";
    const end = Math.min(bytes.length, start + 12_288);
    for (let index = start; index < end; index += 3) {
      const a = bytes[index];
      const b = bytes[index + 1] ?? 0;
      const c = bytes[index + 2] ?? 0;
      encoded += alphabet[a >> 2] + alphabet[((a & 3) << 4) | (b >> 4)]
        + (index + 1 < end ? alphabet[((b & 15) << 2) | (c >> 6)] : "=")
        + (index + 2 < end ? alphabet[c & 63] : "=");
    }
    chunks.push(encoded);
  }
  return chunks.join("");
}

async function renderCaptionWav(project: VideoProject): Promise<Uint8Array> {
  const { AudioRenderError, renderProjectWav } = await import("./export-audio");
  try {
    const { bytes } = await renderProjectWav(project, {
      sampleRate: 16_000, channels: 1, maxBytes: MAX_CAPTION_AUDIO_BYTES, allowSpeedChanges: true,
    });
    return bytes;
  } catch (error) {
    if (error instanceof AudioRenderError) throw new WhisperCaptionError(error.reason);
    if (typeof OfflineAudioContext !== "function" || typeof AudioContext !== "function") {
      throw new WhisperCaptionError("TRANSCRIPTION_FAILED", "音声から自動字幕を生成するには Web 版をご利用ください。");
    }
    throw error;
  }
}

export async function transcribeProjectToCaptions({
  project, language, prompt, renderWav = renderCaptionWav, callTranscribe,
}: TranscribeProjectOptions): Promise<{ cues: CaptionCue[]; language: string; text: string }> {
  let wav: Uint8Array;
  try {
    wav = await renderWav(project);
  } catch (error) {
    if (error instanceof WhisperCaptionError) throw error;
    throw new WhisperCaptionError("TRANSCRIPTION_FAILED", "音声を読み込めませんでした。素材を確認して、もう一度お試しください。");
  }
  if (wav.byteLength > MAX_CAPTION_AUDIO_BYTES) throw new WhisperCaptionError("FILE_TOO_LARGE");
  if (wav.byteLength <= 44) throw new WhisperCaptionError("NO_AUDIO");
  if (!parseWavHeader(wav)) throw new WhisperCaptionError("TRANSCRIPTION_FAILED");
  if (!wav.subarray(44).some((byte) => byte !== 0)) throw new WhisperCaptionError("NO_AUDIO");

  let result: CaptionTranscriptionResponse;
  try {
    result = await callTranscribe({ audioBase64: audioBytesToBase64(wav), mimeType: "audio/wav", language, prompt });
  } catch (error) {
    if (error instanceof WhisperCaptionError) throw error;
    if (error instanceof TRPCClientError) {
      const response = error.meta?.response;
      const httpResponse = response instanceof Response ? response : undefined;
      if (error.data?.httpStatus === 429 || httpResponse?.status === 429) {
        throw rateLimitedError(retryAfterSeconds(httpResponse?.headers.get("Retry-After") ?? null));
      }
    }
    throw new WhisperCaptionError("NETWORK_ERROR");
  }
  if (!result.ok) {
    if (result.code === "RATE_LIMITED") throw rateLimitedError(result.retryAfterSec);
    throw new WhisperCaptionError(result.code === "INVALID_FORMAT" ? "TRANSCRIPTION_FAILED" : result.code);
  }
  return { cues: cuesFromWhisperSegments(result.segments), language: result.language, text: result.text };
}
