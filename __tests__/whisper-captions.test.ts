import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCaptionOverlays } from "../lib/auto-captions";
import { encodePcm16Wav, parseWavHeader } from "../lib/audio-wav";
import { audioBytesToBase64, transcribeProjectToCaptions, WhisperCaptionError } from "../lib/whisper-captions";
import type { TrpcContext } from "../server/_core/context";
import { appRouter } from "../server/routers";
import { ENV } from "../server/_core/env";
import { transcribeAudioBase64, transcribeAudioBuffer } from "../server/_core/voiceTranscription";
import { MAX_CAPTION_AUDIO_BYTES, type CaptionTranscriptionResponse } from "../shared/caption-transcription";
import { clip, project, track } from "./fixtures/interchange";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("expo-audio", () => ({}));
vi.mock("../modules/native-export", () => ({ default: null }));

const wav = encodePcm16Wav([Float32Array.of(0.4, -0.6)], 16_000);
const twoSecondWav = encodePcm16Wav([new Float32Array(32_000).fill(0.1)], 16_000);
const success = {
  ok: true, language: "ja", duration: 7, text: "こんにちは",
  segments: [{ start: 1.2, end: 3, text: "  こんにちは  " }, { start: 4, end: 5, text: " " }],
} satisfies CaptionTranscriptionResponse;
const originalConfig = { forgeApiUrl: ENV.forgeApiUrl, forgeApiKey: ENV.forgeApiKey };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Object.assign(ENV, originalConfig);
});

describe("project caption transcription", () => {
  it("encodes more than eight minutes of mono WAV without spreading the byte array", () => {
    const samples = new Float32Array(16_000 * 501);
    samples[100_000] = 0.5;
    const bytes = encodePcm16Wav([samples], 16_000);
    expect(bytes.byteLength).toBeLessThan(MAX_CAPTION_AUDIO_BYTES);
    expect(audioBytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });

  it.each([1, 2, 3, 12_289, 12_290])("round-trips %i bytes including chunk padding", (length) => {
    const bytes = Uint8Array.from({ length }, (_, index) => index % 256);
    expect(Buffer.from(audioBytesToBase64(bytes), "base64")).toEqual(Buffer.from(bytes));
  });

  it("uploads WAV and imports sanitized segments with the original timing", async () => {
    const renderWav = vi.fn().mockResolvedValue(wav);
    const callTranscribe = vi.fn().mockResolvedValue(success);
    const input = project();
    const result = await transcribeProjectToCaptions({ project: input, renderWav, callTranscribe, language: "ja", prompt: "編集用" });
    expect(renderWav).toHaveBeenCalledWith(input);
    expect(callTranscribe).toHaveBeenCalledWith({
      audioBase64: Buffer.from(wav).toString("base64"), mimeType: "audio/wav", language: "ja", prompt: "編集用",
    });
    expect(result).toEqual({ cues: [{ start: 1.2, end: 3, text: "こんにちは" }], language: "ja", text: "こんにちは" });
    expect(buildCaptionOverlays(result.cues)[0]).toMatchObject({ startTime: 1.2, endTime: 3, text: "こんにちは", isCaption: true });
  });

  it("reuses the timeline renderer at 16 kHz mono and keeps speed-adjusted audio on the timeline", async () => {
    const start = vi.fn();
    const playbackRate = { value: 1 };
    const offline = vi.fn(function (_channels: number, length: number, sampleRate: number) {
      return {
        createBufferSource: () => ({ playbackRate, start, connect: vi.fn() }),
        createGain: () => ({ gain: { value: 1 }, connect: vi.fn() }),
        startRendering: async () => ({
          length, sampleRate, getChannelData: () => {
            const samples = new Float32Array(length);
            samples[16_000] = 0.5;
            return samples;
          },
        }),
      };
    });
    vi.stubGlobal("OfflineAudioContext", offline);
    vi.stubGlobal("AudioContext", class {
      decodeAudioData = vi.fn().mockResolvedValue({ duration: 4 });
      close = vi.fn().mockResolvedValue(undefined);
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wav)));
    const callTranscribe = vi.fn().mockResolvedValue(success);
    const input = project({
      tracks: [track("video", [clip("movie.mp4", { trimStart: 1, trimEnd: 3, timelineOffset: 1, speed: 2 })])],
    });
    await transcribeProjectToCaptions({ project: input, callTranscribe });
    expect(offline).toHaveBeenCalledWith(1, 32_000, 16_000);
    expect(start).toHaveBeenCalledWith(1, 1, 2);
    expect(playbackRate.value).toBe(2);
    expect(parseWavHeader(Buffer.from(callTranscribe.mock.calls[0][0].audioBase64, "base64")))
      .toMatchObject({ channels: 1, sampleRate: 16_000, durationSec: 2 });
  });

  it("rejects oversized projects before fetching or allocating Web Audio buffers", async () => {
    const offline = vi.fn();
    const decoder = vi.fn();
    const fetchAudio = vi.fn();
    vi.stubGlobal("OfflineAudioContext", offline);
    vi.stubGlobal("AudioContext", decoder);
    vi.stubGlobal("fetch", fetchAudio);
    const callTranscribe = vi.fn();
    const input = project({ duration: 525, trimStart: 0, trimEnd: 525 });
    await expect(transcribeProjectToCaptions({ project: input, callTranscribe }))
      .rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(offline).not.toHaveBeenCalled();
    expect(decoder).not.toHaveBeenCalled();
    expect(fetchAudio).not.toHaveBeenCalled();
    expect(callTranscribe).not.toHaveBeenCalled();
  });

  it("reports unavailable audio rendering when neither backend exists", async () => {
    vi.stubGlobal("OfflineAudioContext", undefined);
    vi.stubGlobal("AudioContext", undefined);
    const callTranscribe = vi.fn();
    await expect(transcribeProjectToCaptions({ project: project(), callTranscribe }))
      .rejects.toMatchObject({ code: "TRANSCRIPTION_FAILED", message: expect.stringContaining("この環境") });
    expect(callTranscribe).not.toHaveBeenCalled();
  });

  it("uses word timings and the response language when words are available", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ...success, language: "japanese", text: "前半。後半",
      segments: [{ start: 1, end: 1.8, text: "前半。後半" }],
      words: [{ word: "前", start: 1, end: 1.2 }, { word: "半。", start: 1.2, end: 1.4 }, { word: "後半", start: 1.5, end: 1.8 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe, language: "en" });
    expect(result.cues).toEqual([{ start: 1, end: 1.4, text: "前半。" }, { start: 1.5, end: 1.8, text: "後半" }]);
  });

  it("falls back to segments when English words only match the text without spaces", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "en", duration: 2, text: "therapist",
      segments: [{ start: 0, end: 0.5, text: "therapist" }],
      words: [{ word: "the", start: 0, end: 0.2 }, { word: " rapist", start: 0.2, end: 0.5 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 0.5, text: "therapist" }]);
  });

  it("uses English word timings when spaced words match the segment text", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "en", duration: 2, text: "the rapist",
      segments: [{ start: 0, end: 1, text: "the rapist" }],
      words: [{ word: "the", start: 0, end: 0.2 }, { word: " rapist", start: 0.3, end: 0.5 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 0.5, text: "the rapist" }]);
  });

  it("uses Japanese word timings when unspaced words match the text", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "今日は 晴れ",
      segments: [{ start: 0, end: 1, text: "今日は 晴れ" }],
      words: [{ word: "今日", start: 0, end: 0.2 }, { word: "は", start: 0.2, end: 0.3 }, { word: "晴れ", start: 0.3, end: 0.5 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 0.5, text: "今日は晴れ" }]);
  });

  it("keeps complete word cues when a zero-duration segment is dropped from the segment cues", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "前後",
      segments: [{ start: 0, end: 1, text: "前" }, { start: 1, end: 1, text: "後" }],
      words: [{ word: "前", start: 0, end: 0.8 }, { word: "後", start: 1, end: 1.5 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    const text = result.cues.map((cue) => cue.text).join("");
    expect(text).toContain("前");
    expect(text).toContain("後");
  });

  it("keeps merged word cues when fewer in-range word cues than segment cues cover all the text", async () => {
    const wav2s = encodePcm16Wav([new Float32Array(32_000).fill(0.4)], 16_000);
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "前中後",
      segments: [{ start: 0, end: 0.5, text: "前" }, { start: 0.5, end: 1, text: "中" }, { start: 1, end: 1, text: "後" }],
      words: [{ word: "前", start: 0, end: 0.4 }, { word: "中", start: 0.4, end: 1 }, { word: "後", start: 1, end: 1.5 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav2s, callTranscribe });
    expect(result.cues.map((cue) => cue.text).join("")).toBe("前中後");
    expect(result.cues).toEqual([{ start: 0, end: 1.5, text: "前中後" }]);
  });

  it("falls back to segments when a Japanese word split puts a space inside an ASCII word", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "今日はtherapist",
      segments: [{ start: 0, end: 1, text: "今日はtherapist" }],
      words: [{ word: "今日は", start: 0, end: 0.4 }, { word: "the", start: 0.4, end: 0.6 }, { word: "rapist", start: 0.6, end: 1 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 1, text: "今日はtherapist" }]);
  });

  it("ignores spaces around Japanese text but keeps spaces between ASCII words when comparing", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "今日は Thank you",
      segments: [{ start: 0, end: 1, text: "今日は Thank you" }],
      words: [{ word: "今日は", start: 0, end: 0.3 }, { word: " Thank", start: 0.3, end: 0.6 }, { word: " you", start: 0.6, end: 1 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 1, text: "今日はThank you" }]);
  });

  it("falls back to segments when a split ASCII word is spread across separate Japanese word cues", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "今日はtherapist",
      segments: [{ start: 0, end: 2, text: "今日はtherapist" }],
      words: [{ word: "今日は", start: 0, end: 0.2 }, { word: "the", start: 0.2, end: 0.5 }, { word: "rapist", start: 1.2, end: 2 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => twoSecondWav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 2, text: "今日はtherapist" }]);
  });

  it("keeps Japanese word cues when a later segment's leading space separates ASCII words", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "今日はThank you",
      segments: [{ start: 0, end: 1, text: "今日はThank" }, { start: 1, end: 1, text: " you" }],
      words: [{ word: "今日は", start: 0, end: 0.3 }, { word: "Thank", start: 0.3, end: 0.5 }, { word: "you", start: 1.2, end: 1.8 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => twoSecondWav, callTranscribe });
    expect(result.cues.map(({ text }) => text)).toEqual(["今日はThank", "you"]);
  });

  it("falls back to segments when no word has usable timing", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({ ...success, words: [{ word: "broken", start: -1, end: 1 }] });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 1.2, end: 3, text: "こんにちは" }]);
  });

  it("falls back to segments when partial words drop text present in segments", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "前後",
      segments: [{ start: 0, end: 2, text: "前後" }],
      words: [{ word: "前", start: 0, end: 1 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 2, text: "前後" }]);
  });

  it("falls back to segments when a zero-duration word sits at the exact audio end", async () => {
    const wav2s = encodePcm16Wav([new Float32Array(32_000).fill(0.4)], 16_000);
    expect(parseWavHeader(wav2s)?.durationSec).toBe(2);
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "はい",
      segments: [{ start: 1.5, end: 2, text: "はい" }],
      words: [{ word: "はい", start: 2, end: 2 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav2s, callTranscribe });
    expect(result.cues).toEqual([{ start: 1.5, end: 2, text: "はい" }]);
  });

  it("falls back to segments when any word has inverted timing", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "前後",
      segments: [{ start: 0, end: 2, text: "前後" }],
      words: [{ word: "前", start: 0, end: 1 }, { word: "後", start: 2, end: 1 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues.map(({ text }) => text).join("")).toBe("前後");
  });

  it("falls back to segments when word start times go backwards", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 3, text: "前後",
      segments: [{ start: 0, end: 3, text: "前後" }],
      words: [{ word: "後", start: 2, end: 3 }, { word: "前", start: 0, end: 1 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 3, text: "前後" }]);
  });

  it("falls back to segments when word cues overlap", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "前。後",
      segments: [{ start: 0, end: 1, text: "前。後" }],
      words: [{ word: "前。", start: 0, end: 1 }, { word: "後", start: 0.2, end: 0.6 }],
    });
    const wav2s = encodePcm16Wav([new Float32Array(32_000).fill(0.4)], 16_000);
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav2s, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 1, text: "前。後" }]);
  });

  it("keeps English word cues when a segment splits trailing punctuation into its own segment", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "en", duration: 2, text: "Hello!",
      segments: [{ start: 0, end: 1, text: "Hello" }, { start: 1, end: 1, text: "!" }],
      words: [{ word: "Hello", start: 0, end: 0.4 }, { word: "!", start: 0.4, end: 0.5 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([{ start: 0, end: 0.5, text: "Hello!" }]);
  });

  it("never returns overlapping word cues when there are no segment cues", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({
      ok: true, language: "ja", duration: 2, text: "前。後",
      segments: [],
      words: [{ word: "前。", start: 0, end: 1 }, { word: "後", start: 0.2, end: 0.6 }],
    });
    const result = await transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    expect(result.cues).toEqual([]);
  });

  it("rejects oversized rendered bytes before upload", async () => {
    const callTranscribe = vi.fn();
    const renderWav = async () => new Uint8Array(MAX_CAPTION_AUDIO_BYTES + 1);
    await expect(transcribeProjectToCaptions({ project: project(), renderWav, callTranscribe }))
      .rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(callTranscribe).not.toHaveBeenCalled();
  });

  it.each([new Uint8Array(), encodePcm16Wav([Float32Array.of(0, 0)], 16_000)])("rejects empty or silent audio", async (bytes) => {
    const callTranscribe = vi.fn();
    await expect(transcribeProjectToCaptions({ project: project(), renderWav: async () => bytes, callTranscribe }))
      .rejects.toMatchObject({ code: "NO_AUDIO" });
    expect(callTranscribe).not.toHaveBeenCalled();
  });

  it("localizes a missing server configuration", async () => {
    const callTranscribe = vi.fn().mockResolvedValue({ ok: false, code: "SERVICE_UNCONFIGURED", error: "server details" });
    const result = transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe });
    await expect(result).rejects.toBeInstanceOf(WhisperCaptionError);
    await expect(result).rejects.toMatchObject({ code: "SERVICE_UNCONFIGURED", message: expect.stringContaining("サーバーの設定") });
  });

  it("reports a rejected transport call in Japanese", async () => {
    const callTranscribe = vi.fn().mockRejectedValue(new Error("connection lost"));
    await expect(transcribeProjectToCaptions({ project: project(), renderWav: async () => wav, callTranscribe }))
      .rejects.toMatchObject({ code: "NETWORK_ERROR", message: expect.stringContaining("通信できません") });
  });
});

describe("server caption transcription", () => {
  beforeEach(() => {
    ENV.forgeApiUrl = "";
    ENV.forgeApiKey = "";
  });

  it("accepts anonymous uploads with the default MIME type and rejects URL input", async () => {
    const caller = appRouter.createCaller({ user: null, req: {} as TrpcContext["req"], res: {} as TrpcContext["res"] });
    const input = { audioBase64: audioBytesToBase64(wav) };
    await expect(caller.captions.transcribe(input)).resolves.toMatchObject({ ok: false, code: "SERVICE_UNCONFIGURED" });
    const urlInput = { ...input, audioUrl: "https://example.invalid/audio.wav" };
    await expect(caller.captions.transcribe(urlInput)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it.each(["", "AA=A", "a?", "AA==\n", "AB==", "AAB=", "AAAA---="])("rejects malformed base64 %j", async (audioBase64) => {
    await expect(transcribeAudioBase64({ audioBase64, mimeType: "audio/wav" }))
      .resolves.toMatchObject({ ok: false, code: "INVALID_FORMAT" });
  });

  it("rejects decoded bytes above 16 MB and allows exactly 16 MB through validation", async () => {
    const audioBase64 = Buffer.alloc(MAX_CAPTION_AUDIO_BYTES + 1).toString("base64");
    await expect(transcribeAudioBase64({ audioBase64, mimeType: "audio/wav" }))
      .resolves.toMatchObject({ ok: false, code: "FILE_TOO_LARGE" });
    await expect(transcribeAudioBuffer(Buffer.alloc(MAX_CAPTION_AUDIO_BYTES), { mimeType: "audio/wav" }))
      .resolves.toMatchObject({ ok: false, code: "SERVICE_UNCONFIGURED" });
  });

  it("rejects empty, oversized and unsupported buffers without contacting the service", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(transcribeAudioBuffer(Buffer.alloc(0), { mimeType: "audio/wav" }))
      .resolves.toMatchObject({ ok: false, code: "INVALID_FORMAT" });
    await expect(transcribeAudioBuffer(Buffer.alloc(MAX_CAPTION_AUDIO_BYTES + 1), { mimeType: "audio/wav" }))
      .resolves.toMatchObject({ ok: false, code: "FILE_TOO_LARGE" });
    await expect(transcribeAudioBuffer(wav, { mimeType: "video/mp4" as "audio/mp4" }))
      .resolves.toMatchObject({ ok: false, code: "INVALID_FORMAT" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports unconfigured service if the URL or key is absent", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    ENV.forgeApiUrl = "https://forge.example";
    await expect(transcribeAudioBase64({ audioBase64: audioBytesToBase64(wav), mimeType: "audio/wav" }))
      .resolves.toMatchObject({ ok: false, code: "SERVICE_UNCONFIGURED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends multipart Whisper audio and returns only the timed transcription fields", async () => {
    ENV.forgeApiUrl = "https://forge.example/gateway";
    ENV.forgeApiKey = "test-key";
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      ...success, segments: [{ ...success.segments[0], tokens: [1, 2] }],
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await transcribeAudioBuffer(wav, { mimeType: "audio/wav", language: "ja", prompt: "句読点あり" });
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe("https://forge.example/gateway/v1/audio/transcriptions");
    expect(request).toMatchObject({ method: "POST", headers: { authorization: "Bearer test-key" } });
    const form = request.body as FormData;
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.getAll("timestamp_granularities[]")).toEqual(["segment", "word"]);
    expect(form.get("language")).toBe("ja");
    expect(form.get("prompt")).toBe("句読点あり");
    const file = form.get("file") as File;
    expect(file.name).toBe("audio.wav");
    expect(file.type).toBe("audio/wav");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(wav);
    expect(result).toEqual({ ...success, segments: [success.segments[0]] });
    expect(result).not.toHaveProperty("words");
  });

  it("never falls back to OPENAI_API_KEY when Forge is unset", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-test-key");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(transcribeAudioBuffer(wav, { mimeType: "audio/wav" }))
      .resolves.toMatchObject({ ok: false, code: "SERVICE_UNCONFIGURED" });
    expect(ENV).not.toHaveProperty("openAiApiKey");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns sanitized word timestamps from the Forge service", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      ...success, words: [
        { word: " こんにちは ", start: 1.2, end: 3, discarded: true },
        { word: " ", start: 4, end: 5 },
      ],
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(transcribeAudioBuffer(wav, { mimeType: "audio/wav" })).resolves.toEqual({
      ...success, words: [{ word: "こんにちは", start: 1.2, end: 3 }],
    });
  });

  it("omits all words when start times go backwards so the client falls back to segments", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...success, words: [{ word: "後", start: 2, end: 3 }, { word: "前", start: 0, end: 1 }],
    })));
    const result = await transcribeAudioBuffer(wav, { mimeType: "audio/wav" });
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty("words");
  });

  it("omits all words when any word has invalid timing so the client falls back to segments", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...success, words: [{ word: "前", start: 0, end: 1 }, { word: "後", start: 2, end: 1 }],
    })));
    const result = await transcribeAudioBuffer(wav, { mimeType: "audio/wav" });
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty("words");
  });

  it("preserves zero-duration words (start === end)", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...success, words: [
        { word: "a", start: 0, end: 0 },
        { word: "b", start: 1, end: 1 },
      ],
    })));
    await expect(transcribeAudioBuffer(wav, { mimeType: "audio/wav" })).resolves.toEqual({
      ...success, words: [{ word: "a", start: 0, end: 0 }, { word: "b", start: 1, end: 1 }],
    });
  });

  it("returns a stable failure for upstream errors and bad timestamp data", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("provider details", { status: 500 }))
      .mockResolvedValueOnce(Response.json({ ...success, segments: [{ start: "1", end: 2, text: "字幕" }] }));
    vi.stubGlobal("fetch", fetchMock);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(transcribeAudioBuffer(wav, { mimeType: "audio/wav" }))
        .resolves.toMatchObject({ ok: false, code: "TRANSCRIPTION_FAILED", error: expect.not.stringContaining("provider details") });
    }
  });

  it("keeps valid segments when one word has malformed timestamps", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...success, words: [
        { word: "有効", start: 0, end: 1 },
        { word: "字幕", start: "1", end: 2 },
      ],
    })));
    await expect(transcribeAudioBuffer(wav, { mimeType: "audio/wav" })).resolves.toStrictEqual(success);
  });
});
