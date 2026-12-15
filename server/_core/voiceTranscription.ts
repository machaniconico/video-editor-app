import type { LookupAddress, LookupAllOptions } from "node:dns";
import dns from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { URL } from "node:url";
import { z } from "zod";
import { MAX_CAPTION_AUDIO_BYTES, CAPTION_AUDIO_MIME_TYPES, hasUsableWordTimings, type CaptionTranscriptionInput, type CaptionTranscriptionResponse, type CaptionWord } from "../../shared/caption-transcription";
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
  words?: CaptionWord[];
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

const blockedAudioAddresses = new BlockList();
blockedAudioAddresses.addSubnet("0.0.0.0", 8);
blockedAudioAddresses.addSubnet("10.0.0.0", 8);
blockedAudioAddresses.addSubnet("100.64.0.0", 10);
blockedAudioAddresses.addSubnet("127.0.0.0", 8);
blockedAudioAddresses.addSubnet("169.254.0.0", 16);
blockedAudioAddresses.addSubnet("172.16.0.0", 12);
blockedAudioAddresses.addSubnet("192.0.0.0", 24);
blockedAudioAddresses.addSubnet("192.168.0.0", 16);
blockedAudioAddresses.addSubnet("198.18.0.0", 15);
blockedAudioAddresses.addSubnet("224.0.0.0", 4);
blockedAudioAddresses.addSubnet("240.0.0.0", 4);
blockedAudioAddresses.addSubnet("::", 96, "ipv6");
blockedAudioAddresses.addSubnet("64:ff9b::", 96, "ipv6");
blockedAudioAddresses.addSubnet("2002::", 16, "ipv6");
blockedAudioAddresses.addSubnet("fc00::", 7, "ipv6");
blockedAudioAddresses.addSubnet("fe80::", 10, "ipv6");
blockedAudioAddresses.addSubnet("ff00::", 8, "ipv6");

// Keep this separate because BlockList also matches plain IPv4 against mapped subnets.
const mappedAudioAddresses = new BlockList();
mappedAudioAddresses.addSubnet("::ffff:0:0", 96, "ipv6");

function isPublicAudioAddress(address: string, family: number): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) return !blockedAudioAddresses.check(address, "ipv4");
  return family === 6 && !address.includes("%")
    && !mappedAudioAddresses.check(address, "ipv6")
    && !blockedAudioAddresses.check(address, "ipv6");
}

function audioHostname(url: URL): string {
  return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}

export function isSafePublicAudioUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;

  const hostname = audioHostname(url);
  if (/(^|\.)(localhost|local|internal)$/u.test(hostname.replace(/\.+$/u, ""))) return false;
  const family = isIP(hostname);
  return family === 0 || isPublicAudioAddress(hostname, family);
}

export async function resolveSafePublicAudioAddress(
  rawUrl: string,
  lookupFn: (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]> = dns.lookup,
): Promise<LookupAddress> {
  if (!isSafePublicAudioUrl(rawUrl)) throw new Error("Audio URL must use HTTP(S) and a public host");

  const hostname = audioHostname(new URL(rawUrl));
  const family = isIP(hostname);
  if (family) return { address: hostname, family };

  const addresses = await lookupFn(hostname, { all: true, verbatim: true });
  const [firstAddress] = addresses;
  if (!firstAddress || addresses.some(({ address, family }) => !isPublicAudioAddress(address, family))) {
    throw new Error("Audio hostname must resolve only to public addresses");
  }
  return firstAddress;
}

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
    if (!isSafePublicAudioUrl(options.audioUrl)) {
      return { error: "Audio URL must use HTTP(S) and a public host", code: "INVALID_FORMAT" };
    }

    const provider = whisperProvider();
    if (!provider) {
      const missingUrl = !ENV.forgeApiUrl.trim();
      return {
        error: missingUrl ? "Voice transcription service is not configured" : "Voice transcription service authentication is missing",
        code: "SERVICE_ERROR",
        details: missingUrl ? "BUILT_IN_FORGE_API_URL is not set" : "BUILT_IN_FORGE_API_KEY is not set",
      };
    }

    // Step 2: Download audio from URL
    let audioBuffer: Buffer;
    let mimeType: string;
    try {
      const { address, family } = await resolveSafePublicAudioAddress(options.audioUrl);
      const url = new URL(options.audioUrl);
      const transport = url.protocol === "https:" ? https : http;
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        // Preserve the URL hostname for Host and TLS while connecting to the checked address.
        transport.get(url, {
          agent: false,
          family,
          lookup: (_hostname, _options, callback) => callback(null, address, family),
          headers: { "Accept-Encoding": "identity" },
          signal: AbortSignal.timeout(120_000),
        }, resolve).once("error", reject);
      });
      const status = response.statusCode ?? 0;
      // Node's HTTP clients return redirects as responses without following them.
      if (status < 200 || status >= 300) {
        response.destroy();
        if ([301, 302, 303, 307, 308].includes(status)) {
          throw new Error("Audio URL redirects are not allowed");
        }
        return {
          error: "Failed to download audio file",
          code: "INVALID_FORMAT",
          details: `HTTP ${status}: ${response.statusMessage ?? ""}`,
        };
      }

      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_CAPTION_AUDIO_BYTES) {
          return {
            error: "Audio file exceeds maximum size limit",
            code: "FILE_TOO_LARGE",
            details: "Maximum allowed size is 16MB",
          };
        }
        chunks.push(chunk);
      }
      audioBuffer = Buffer.concat(chunks, size);
      mimeType = response.headers["content-type"] || "audio/mpeg";
    } catch (error) {
      return {
        error: "Failed to fetch audio file",
        code: "SERVICE_ERROR",
        details: error instanceof Error ? error.message : "Unknown error",
      };
    }

    return await uploadWhisperAudio(audioBuffer, mimeType, options, provider);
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
  words: z.array(z.object({ word: z.string(), start: z.number(), end: z.number() })).optional().catch(undefined),
});

function whisperProvider(): { url: string; key: string } | undefined {
  const url = ENV.forgeApiUrl.trim();
  const key = ENV.forgeApiKey.trim();
  // Only the explicit Forge pair is accepted: this backs anonymous publicProcedure requests, which
  // must never fall back to another paid key found in the environment.
  if (url && key) return { url, key };
}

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
  const provider = whisperProvider();
  if (!provider) {
    return { ok: false, code: "SERVICE_UNCONFIGURED", error: "Voice transcription service is not configured" };
  }
  const result = await uploadWhisperAudio(audio, mimeType, options, provider);
  if ("error" in result) return { ok: false, code: "TRANSCRIPTION_FAILED", error: result.error };
  const { language, duration, text, segments, words } = result;
  return {
    ok: true, language, duration, text,
    segments: segments.map(({ start, end, text }) => ({ start, end, text })),
    // Any invalid or out-of-order timing makes the whole word list untrustworthy; the client then falls back to segments.
    ...(words && hasUsableWordTimings(words) && {
      words: words.map(({ word, start, end }) => ({ word: word.trim(), start, end })).filter(({ word }) => word),
    }),
  };
}

async function uploadWhisperAudio(
  audioBuffer: Uint8Array,
  mimeType: string,
  options: Pick<TranscribeOptions, "language" | "prompt">,
  { url, key }: NonNullable<ReturnType<typeof whisperProvider>>,
): Promise<TranscriptionResponse | TranscriptionError> {
  try {
    const formData = new FormData();

    // Create a Blob from the buffer and append to form
    const filename = `audio.${getFileExtension(mimeType)}`;
    const audioBlob = new Blob([new Uint8Array(audioBuffer)], { type: mimeType });
    formData.append("file", audioBlob, filename);

    formData.append("model", "whisper-1");
    formData.append("response_format", "verbose_json");
    formData.append("timestamp_granularities[]", "segment");
    formData.append("timestamp_granularities[]", "word");
    if (options.language) formData.append("language", options.language);

    // Add prompt - use custom prompt if provided, otherwise generate based on language
    const prompt =
      options.prompt ||
      (options.language
        ? `Transcribe the user's voice to text, the user's working language is ${getLanguageName(options.language)}`
        : "Transcribe the user's voice to text");
    formData.append("prompt", prompt);

    const baseUrl = url.endsWith("/") ? url : `${url}/`;

    const fullUrl = new URL("v1/audio/transcriptions", baseUrl).toString();

    const response = await fetch(fullUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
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
    // Drop malformed words while preserving the upstream metadata for the URL-based helper.
    if (parsed.data.words === undefined) delete data.words;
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
