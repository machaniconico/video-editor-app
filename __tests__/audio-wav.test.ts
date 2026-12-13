import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioServiceError, extractAudio } from "../lib/audio-service";
import { encodePcm16Wav, parseWavHeader } from "../lib/audio-wav";
import { exportAudioOnly } from "../lib/export-audio";
import { clip, project, track } from "./fixtures/interchange";

const { getPrimaryAudioTrack, dispose } = vi.hoisted(() => ({
  getPrimaryAudioTrack: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("mediabunny", () => ({
  ALL_FORMATS: [],
  BufferSource: class {},
  Input: class { getPrimaryAudioTrack = getPrimaryAudioTrack; dispose = dispose; },
}));
vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("expo-audio", () => ({}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function pcm(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: (bytes.length - 44) / 2 }, (_, i) => view.getInt16(44 + i * 2, true));
}

describe("PCM16 WAV", () => {
  it("writes the exact 44-byte mono header at 44100 Hz and clamps PCM samples", () => {
    const samples = Float32Array.of(-1, 0, 1, 2, -2, NaN, Infinity, -Infinity, 0.5, -0.5);
    const bytes = encodePcm16Wav([samples], 44100);
    expect(Array.from(bytes.subarray(0, 44))).toEqual([
      0x52, 0x49, 0x46, 0x46, 56, 0, 0, 0, // RIFF, size
      0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20, // WAVE, fmt
      16, 0, 0, 0, 1, 0, 1, 0, // fmt size, PCM, mono
      0x44, 0xac, 0, 0, 0x88, 0x58, 0x01, 0, // sample rate, byte rate
      2, 0, 16, 0, 0x64, 0x61, 0x74, 0x61, 20, 0, 0, 0, // alignment, bits, data, size
    ]);
    expect(pcm(bytes)).toEqual([-32768, 0, 32767, 32767, -32768, 0, 0, 0, 16384, -16384]);
    expect(parseWavHeader(bytes)).toEqual({
      channels: 1, sampleRate: 44100, bitsPerSample: 16, frameCount: 10, durationSec: 10 / 44100,
    });
  });

  it("interleaves stereo, measures duration at 48000 Hz and reads an offset view", () => {
    const left = new Float32Array(12000);
    const right = new Float32Array(12000);
    left.set([1, 0.25]);
    right.set([-1, -0.25]);
    const bytes = encodePcm16Wav([left, right], 48000);
    const storage = new Uint8Array(bytes.length + 4);
    storage.set(bytes, 2);
    const slice = storage.subarray(2, -2);
    const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
    expect(view.getUint32(28, true)).toBe(192000);
    expect(view.getUint16(32, true)).toBe(4);
    expect(view.getUint32(40, true)).toBe(48000);
    expect(pcm(slice).slice(0, 6)).toEqual([32767, -32768, 8192, -8192, 0, 0]);
    expect(parseWavHeader(slice)).toEqual({
      channels: 2, sampleRate: 48000, bitsPerSample: 16, frameCount: 12000, durationSec: 0.25,
    });
  });

  it.each([NaN, Infinity, -Infinity, 7999, 192001, 44100.5])("rejects sample rate %s", (sampleRate) => {
    expect(() => encodePcm16Wav([Float32Array.of(0)], sampleRate)).toThrow(RangeError);
  });

  it.each([8000, 192000])("accepts sample rate at the limit %s", (sampleRate) => {
    expect(parseWavHeader(encodePcm16Wav([Float32Array.of(0)], sampleRate))?.sampleRate).toBe(sampleRate);
  });

  it("rejects empty, mismatched, too many and overflowing channels", () => {
    const mono = Float32Array.of(0);
    expect(() => encodePcm16Wav([], 44100)).toThrow(RangeError);
    expect(() => encodePcm16Wav([mono, mono, mono], 44100)).toThrow(RangeError);
    expect(() => encodePcm16Wav([new Float32Array()], 44100)).toThrow(RangeError);
    expect(() => encodePcm16Wav([mono, Float32Array.of(0, 0)], 44100)).toThrow(RangeError);
    // Model an oversized input without allocating gigabytes in the test process.
    const huge = Object.defineProperty(new Float32Array(1), "length", { value: 0x40000000 });
    expect(() => encodePcm16Wav([huge], 44100)).toThrow(/2 GB/);
  });

  it.each([0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40])("rejects a corrupted header field at %d", (offset) => {
    const bytes = encodePcm16Wav([Float32Array.of(0)], 48000);
    bytes[offset] ^= 0xff;
    expect(parseWavHeader(bytes)).toBeNull();
  });

  it("rejects truncated headers and payloads", () => {
    const bytes = encodePcm16Wav([Float32Array.of(0)], 48000);
    expect(parseWavHeader(bytes.subarray(0, 43))).toBeNull();
    expect(parseWavHeader(bytes.subarray(0, -1))).toBeNull();
  });
});

function mockWebAudio() {
  const sourceDuration = 20;
  const buffer = { duration: sourceDuration, numberOfChannels: 1, sampleRate: 44100, getChannelData: () => Float32Array.of(0.5, -0.5) };
  const decode = vi.fn().mockResolvedValue(buffer);
  const close = vi.fn().mockResolvedValue(undefined);
  const sources: { buffer: AudioBuffer | null; playbackRate: { value: number }; connect: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> }[] = [];
  const gains: { gain: { value: number }; connect: ReturnType<typeof vi.fn> }[] = [];
  const destination = {};
  const offline = vi.fn(function (_channels: number, length: number, sampleRate: number) {
    return {
      destination,
      createBuffer(_channels: number, frameCount: number) {
        const samples = new Float32Array(frameCount);
        return { getChannelData: () => samples };
      },
      createBufferSource() {
        const source = { buffer: null, playbackRate: { value: 1 }, connect: vi.fn(), start: vi.fn() };
        sources.push(source);
        return source;
      },
      createGain() {
        const gain = { gain: { value: 1 }, connect: vi.fn() };
        gains.push(gain);
        return gain;
      },
      async startRendering() {
        return { length, sampleRate, getChannelData: () => new Float32Array(length) };
      },
    };
  });
  const fetchAudio = vi.fn().mockImplementation(async () => new Response(new Uint8Array(2)));
  vi.stubGlobal("AudioContext", class { decodeAudioData = decode; close = close; });
  vi.stubGlobal("OfflineAudioContext", offline);
  vi.stubGlobal("fetch", fetchAudio);
  return { fetchAudio, offline, decode, close, sources, gains, destination };
}

describe("exportAudioOnly", () => {
  it("rejects an audible 2x clip before rendering or decoding", async () => {
    const web = mockWebAudio();
    const result = exportAudioOnly(project({
      videoUri: "",
      tracks: [track("audio", [clip("voice.wav", { trimEnd: 0.01, speed: 2 })])],
    }), { sampleRate: 8000 });
    await expect(result).rejects.toBeInstanceOf(AudioServiceError);
    await expect(result).rejects.toMatchObject({
      code: "E_INVALID_INPUT",
      message: "音声のみ書き出しは現在 1.0 倍速のクリップのみ対応しています。速度を 1.0x に戻してお試しください。",
    });
    expect(web.offline).not.toHaveBeenCalled();
    expect(web.fetchAudio).not.toHaveBeenCalled();
  });

  it("reports the 2 GB size limit before allocating a render buffer", async () => {
    const web = mockWebAudio();
    const input = project({ duration: 12000, trimStart: 0, trimEnd: 12000 });
    await expect(exportAudioOnly(input)).rejects.toMatchObject({
      name: "AudioServiceError",
      code: "E_INVALID_INPUT",
      message: "WAV ファイルのサイズが 2 GB の上限を超えています。",
    });
    expect(web.offline).not.toHaveBeenCalled();
    expect(web.fetchAudio).not.toHaveBeenCalled();
  });

  it("schedules solo clips at sample-accurate positions and mixes overlap with effective track gain", async () => {
    const web = mockWebAudio();
    const rate = 8000;
    const result = await exportAudioOnly(project({
      title: "CON.テスト / mix",
      tracks: [
        track("video", [clip("video.mp4", { trimEnd: 4 })]),
        track("audio", [
          clip("voice.wav", { trimStart: 0.25, trimEnd: 1.25, timelineOffset: 1 / rate, volume: 0.5 }),
          clip("voice.wav", { trimEnd: 0.5, timelineOffset: 0.5, volume: 0.25 }),
          clip("voice.wav", { trimStart: 1, trimEnd: 1.5, timelineOffset: 3, volume: 0.75 }),
          clip("zero.wav", { volume: 0, speed: 2 }),
        ], { isSolo: true, volume: 0.8 }),
        track("bgm", [clip("muted.wav", { speed: 2 })], { isMuted: true, isSolo: true }),
      ],
    }), { sampleRate: rate });
    expect(web.fetchAudio.mock.calls).toEqual([["file:///voice.wav"]]);
    expect(web.offline).toHaveBeenCalledWith(2, 4 * rate, rate);
    expect(web.sources.map(({ start }) => start.mock.calls[0])).toEqual([[1 / rate, 0.25, 1], [3, 1, 0.5], [0.5, 0, 0.5]]);
    expect(web.sources.map(({ playbackRate }) => playbackRate.value)).toEqual([1, 1, 1]);
    expect(web.gains[0].gain.value).toBe(0.4);
    expect(web.gains[1].gain.value).toBeCloseTo(0.6);
    expect(web.gains[2].gain.value).toBe(0.2);
    for (const [i, source] of web.sources.entries()) {
      expect(source.connect).toHaveBeenCalledWith(web.gains[i]);
      expect(web.gains[i].connect).toHaveBeenCalledWith(web.destination);
    }
    expect(web.close).toHaveBeenCalledOnce();
    expect(result.filename).toBe("_CON.テスト _ mix.wav");
    expect(result.durationSec).toBe(4);
    expect(parseWavHeader(result.bytes)).toMatchObject({ channels: 2, frameCount: 4 * rate, sampleRate: rate });
  });

  it("includes legacy video, BGM and voice-over while limiting both audio overlays to the video", async () => {
    const web = mockWebAudio();
    const result = await exportAudioOnly(project({
      bgmTrack: { id: "bgm", uri: "bgm", duration: 10, title: "BGM", category: "test", volume: 0.25 },
      voiceOvers: [{ uri: "voice", startTime: 2, duration: 10, volume: 0.5 }],
    }));
    expect(web.fetchAudio.mock.calls).toEqual([["file:///legacy.mp4"], ["bgm"], ["voice"]]);
    expect(web.sources.map(({ start }) => start.mock.calls[0])).toEqual([[0, 1, 3], [0, 0, 3], [2, 0, 1]]);
    expect(web.gains.map(({ gain }) => gain.value)).toEqual([1, 0.25, 0.5]);
    expect(result.durationSec).toBe(3);
  });

  it("skips video without an audio stream and preserves trim when reversing audio", async () => {
    const web = mockWebAudio();
    getPrimaryAudioTrack.mockResolvedValueOnce(null);
    web.decode.mockRejectedValueOnce(new Error("No audio"));
    const samples = Float32Array.of(0.25, -0.5);
    web.decode.mockResolvedValueOnce({
      numberOfChannels: 1, sampleRate: 8000, duration: 2 / 8000, length: 2, getChannelData: () => samples,
    });
    await exportAudioOnly(project({
      tracks: [
        track("video", [clip("silent.mp4", { trimEnd: 1 })]),
        track("audio", [clip("reverse.wav", { trimEnd: 1 / 8000, timelineOffset: 0.5, isReversed: true })]),
      ],
    }), { sampleRate: 8000 });
    expect(dispose).toHaveBeenCalledOnce();
    expect(web.sources).toHaveLength(1);
    expect(web.sources[0].start).toHaveBeenCalledWith(0.5, 1 / 8000, 1 / 8000);
    expect(web.sources[0].buffer?.getChannelData(0)).toEqual(Float32Array.of(-0.5, 0.25));
    expect(samples).toEqual(Float32Array.of(0.25, -0.5));
  });

  it.each([
    project({ videoUri: "" }),
    project({ tracks: [track("video", [clip("muted.mp4")], { isMuted: true })] }),
  ])("rejects a project with no audible clips before decoding", async (input) => {
    const web = mockWebAudio();
    await expect(exportAudioOnly(input)).rejects.toMatchObject({
      code: "E_INVALID_INPUT",
      message: "書き出せる音声がありません。ミュートや音量設定を確認してください。",
    });
    expect(web.fetchAudio).not.toHaveBeenCalled();
  });

  it("reports an unavailable environment with the localized fallback", async () => {
    vi.stubGlobal("OfflineAudioContext", undefined);
    const result = exportAudioOnly(project());
    await expect(result).rejects.toBeInstanceOf(AudioServiceError);
    await expect(result).rejects.toMatchObject({
      code: "E_UNAVAILABLE",
      message: "この環境の音声のみ書き出しは Web 版でご利用いただけます。",
    });
  });

  it("downloads a WAV with a safe filename and releases the temporary URL", async () => {
    mockWebAudio();
    vi.useFakeTimers();
    const link = { href: "", download: "", click: vi.fn(), remove: vi.fn() };
    const body = { appendChild: vi.fn() };
    vi.stubGlobal("document", { body, createElement: vi.fn(() => link) });
    const createURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:export");
    const revokeURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await exportAudioOnly(project({ title: "../音声" }));
    expect(createURL.mock.calls[0][0]).toMatchObject({ type: "audio/wav" });
    expect(body.appendChild).toHaveBeenCalledWith(link);
    expect(link).toMatchObject({ href: "blob:export", download: "_音声.wav" });
    expect(link.click).toHaveBeenCalledOnce();
    expect(link.remove).toHaveBeenCalledOnce();
    expect(revokeURL).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(revokeURL).toHaveBeenCalledWith("blob:export");
  });
});

describe("extractAudio on Web", () => {
  it.each([undefined, "aac", "mp3"] as const)("reports extraction unavailable for format %s", async (format) => {
    const web = mockWebAudio();
    const createURL = vi.spyOn(URL, "createObjectURL");
    await expect(extractAudio("blob:video", format)).rejects.toMatchObject({
      name: "AudioServiceError",
      code: "E_UNAVAILABLE",
      message: "このバージョンでは動画から音声を抽出できません。",
    });
    expect(web.fetchAudio).not.toHaveBeenCalled();
    expect(createURL).not.toHaveBeenCalled();
  });
});
