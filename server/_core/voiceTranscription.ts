import { z } from "zod";
import { MAX_CAPTION_AUDIO_BYTES, CAPTION_AUDIO_MIME_TYPES, type CaptionTranscriptionInput, type CaptionTranscriptionResponse } from "../../shared/caption-transcription";
import { ENV } from "./env";

export type TranscribeOptions = {
  audioUrl: string; // URL to the audio file (e.g., S3 URL)
  language?: string; // Optional: specify language code (e.g., "en", "es", "zh")
  prompt?: string; // Optional: custom prompt for the transcription
};

// Native Whisper API segment format
export type WhisperSegment = {
  id: number;
  seek: number;
  start: number;
  end: number;
  text: string;
  tokens: number[];
  temperature: number;
  avg_logprob: number;
  compression_ratio: number;
  no_speech_prob: number;
};

// Native Whisper API response format
export type WhisperResponse = {
  task: "transcribe";
  language: string;
  duration: number;
  text: string;
  segments: WhisperSegment[];
};

export type TranscriptionResponse = WhisperResponse; // Return native Whisper API response directly

export type TranscriptionError = {
  error: string;
  code:
    | "FILE_TOO_LARGE"
    | "INVALID_FORMAT"
    | "TRANSCRIPTION_FAILED"
    | "UPLOAD_FAILED"
    | "SERVICE_ERROR";
  details?: string;
};

/**
 * Transcribe audio to text using the internal Speech-to-Text service
 *
 * @param options - Audio data and metadata
 * @returns Transcription result or error
 */
export async function transcribeAudio(
  options: TranscribeOptions,
): Promise<TranscriptionResponse | TranscriptionError> {
  try {
    // Step 1: Validate environment configuration
    if (!ENV.forgeApiUrl) {
      return {
        error: "Voice transcription service is not configured",
        code: "SERVICE_ERROR",
        details: "BUILT_IN_FORGE_API_URL is not set",
      };
    }
    if (!ENV.forgeApiKey) {
      return {
        error: "Voice transcription service authentication is missing",
        code: "SERVICE_ERROR",
        details: "BUILT_IN_FORGE_API_KEY is not set",
      };
    }

    // Step 2: Download audio from URL
    let audioBuffer: Buffer;
    let mimeType: string;
    try {
      const response = await fetch(options.audioUrl);
      if (!response.ok) {
        return {
          error: "Failed to download audio file",
          code: "INVALID_FORMAT",
          details: `HTTP ${response.status}: ${response.statusText}`,
        };
      }

      audioBuffer = Buffer.from(await response.arrayBuffer());
      mimeType = response.headers.get("content-type") || "audio/mpeg";

      // Check file size (16MB limit)
      const sizeMB = audioBuffer.length / (1024 * 1024);
      if (sizeMB > 16) {
        return {
          error: "Audio file exceeds maximum size limit",
          code: "FILE_TOO_LARGE",
          details: `File size is ${sizeMB.toFixed(2)}MB, maximum allowed is 16MB`,
        };
      }
    } catch (error) {
      return {
        error: "Failed to fetch audio file",
        code: "SERVICE_ERROR",
        details: error instanceof Error ? error.message : "Unknown error",
      };
    }

    return await uploadWhisperAudio(audioBuffer, mimeType, options);
  } catch (error) {
    return {
      error: "Voice transcription failed",
      code: "SERVICE_ERROR",
      details: error instanceof Error ? error.message : "An unexpected error occurred",
    };
  }
}

const whisperResponseSchema = z.object({
  language: z.string(),
  duration: z.number().nonnegative(),
  text: z.string(),
  segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })),
});

export async function transcribeAudioBase64({
  audioBase64, ...options
}: CaptionTranscriptionInput): Promise<CaptionTranscriptionResponse> {
  const invalid = { ok: false, code: "INVALID_FORMAT", error: "Invalid base64 audio" } as const;
  const padding = audioBase64.endsWith("==") ? 2 : audioBase64.endsWith("=") ? 1 : 0;
  if (!audioBase64.length || audioBase64.length % 4 !== 0) return invalid;
  const body = audioBase64.slice(0, audioBase64.length - padding);
  if (/[^A-Za-z0-9+/]/u.test(body)) return invalid;
  const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(body.at(-1) ?? "");
  if ((padding === 2 && last % 16 !== 0) || (padding === 1 && last % 4 !== 0)) return invalid;
  if (audioBase64.length / 4 * 3 - padding > MAX_CAPTION_AUDIO_BYTES) {
    return { ok: false, code: "FILE_TOO_LARGE", error: "Audio exceeds the 16 MB limit" };
  }
  return transcribeAudioBuffer(Buffer.from(audioBase64, "base64"), options);
}

export async function transcribeAudioBuffer(
  audio: Uint8Array,
  { mimeType, ...options }: Omit<CaptionTranscriptionInput, "audioBase64">,
): Promise<CaptionTranscriptionResponse> {
  if (audio.byteLength > MAX_CAPTION_AUDIO_BYTES) {
    return { ok: false, code: "FILE_TOO_LARGE", error: "Audio exceeds the 16 MB limit" };
  }
  if (!audio.byteLength || !CAPTION_AUDIO_MIME_TYPES.includes(mimeType)) {
    return { ok: false, code: "INVALID_FORMAT", error: "Invalid audio file" };
  }
  if (!ENV.forgeApiUrl.trim() || !ENV.forgeApiKey.trim()) {
    return { ok: false, code: "SERVICE_UNCONFIGURED", error: "Voice transcription service is not configured" };
  }
  const result = await uploadWhisperAudio(audio, mimeType, options);
  if ("error" in result) return { ok: false, code: "TRANSCRIPTION_FAILED", error: result.error };
  const { language, duration, text, segments } = result;
  return { ok: true, language, duration, text, segments: segments.map(({ start, end, text }) => ({ start, end, text })) };
}

async function uploadWhisperAudio(
  audioBuffer: Uint8Array,
  mimeType: string,
  options: Pick<TranscribeOptions, "language" | "prompt">,
): Promise<TranscriptionResponse | TranscriptionError> {
  try {
    const formData = new FormData();

    // Create a Blob from the buffer and append to form
    const filename = `audio.${getFileExtension(mimeType)}`;
    const audioBlob = new Blob([new Uint8Array(audioBuffer)], { type: mimeType });
    formData.append("file", audioBlob, filename);

    formData.append("model", "whisper-1");
    formData.append("response_format", "verbose_json");
    if (options.language) formData.append("language", options.language);

    // Add prompt - use custom prompt if provided, otherwise generate based on language
    const prompt =
      options.prompt ||
      (options.language
        ? `Transcribe the user's voice to text, the user's working language is ${getLanguageName(options.language)}`
        : "Transcribe the user's voice to text");
    formData.append("prompt", prompt);

    const baseUrl = ENV.forgeApiUrl.endsWith("/") ? ENV.forgeApiUrl : `${ENV.forgeApiUrl}/`;

    const fullUrl = new URL("v1/audio/transcriptions", baseUrl).toString();

    const response = await fetch(fullUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ENV.forgeApiKey}`,
        "Accept-Encoding": "identity",
      },
      body: formData,
      signal: AbortSignal.timeout(120_000),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      return {
        error: "Transcription service request failed",
        code: "TRANSCRIPTION_FAILED",
        details: `${response.status} ${response.statusText}${errorText ? `: ${errorText}` : ""}`,
      };
    }

    const data = await response.json();
    const parsed = whisperResponseSchema.safeParse(data);
    if (!parsed.success) return { error: "Invalid transcription response", code: "TRANSCRIPTION_FAILED" };
    // Preserve the upstream metadata for the existing URL-based helper.
    return data as WhisperResponse;
  } catch {
    return { error: "Voice transcription failed", code: "TRANSCRIPTION_FAILED" };
  }
}

/**
 * Helper function to get file extension from MIME type
 */
function getFileExtension(mimeType: string): string {
  const mimeToExt: Record<string, string> = {
    "audio/webm": "webm",
    "audio/mp3": "mp3",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/wave": "wav",
    "audio/ogg": "ogg",
    "audio/m4a": "m4a",
    "audio/mp4": "m4a",
  };

  return mimeToExt[mimeType] || "audio";
}

/**
 * Helper function to get full language name from ISO code
 */
function getLanguageName(langCode: string): string {
  const langMap: Record<string, string> = {
    en: "English",
    es: "Spanish",
    fr: "French",
    de: "German",
    it: "Italian",
    pt: "Portuguese",
    ru: "Russian",
    ja: "Japanese",
    ko: "Korean",
    zh: "Chinese",
    ar: "Arabic",
    hi: "Hindi",
    nl: "Dutch",
    pl: "Polish",
    tr: "Turkish",
    sv: "Swedish",
    da: "Danish",
    no: "Norwegian",
    fi: "Finnish",
  };

  return langMap[langCode] || langCode;
}
