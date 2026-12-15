import { afterEach, describe, expect, it, vi } from "vitest";
import { computeDuckingGainAt } from "../lib/audio-pro";
import { encodePcm16Wav, parseWavHeader } from "../lib/audio-wav";
import { MAX_EXTRACT_CHUNK_SEC, renderNativeCaptionWav } from "../lib/native-caption-audio";
import { transcribeProjectToCaptions } from "../lib/whisper-captions";
import { clip, project, track } from "./fixtures/interchange";

const { native, cache } = vi.hoisted(() => ({
  native: { extractAudioWav: vi.fn() },
  cache: new Map<string, Uint8Array>(),
}));
vi.mock("../modules/native-export", () => ({ default: native }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  File: class {
    constructor(readonly path: string, readonly name?: string) {}
    get uri() { return this.name ? this.path + "/" + this.name : this.path; }
    get exists() { return cache.has(this.uri); }
    async bytes() { return cache.get(this.uri); }
    delete() { cache.delete(this.uri); }
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  native.extractAudioWav.mockReset();
  cache.clear();
});

const rate = 16_000;
const noVideo = { videoUri: "" };

function sources(samplesFor: (uri: string, frames: number) => Float32Array) {
  let next = 0;
  const files = new Map<string, Uint8Array>();
  return {
    files,
    tempUri: () => "file:///temp-" + ++next + ".wav",
    extractAudioWav: vi.fn(async (uri: string, start: number, end: number, sampleRate: number, output: string) => {
      const frames = Math.round((end - start) * sampleRate);
      const samples = samplesFor(uri, frames);
      const bytes = encodePcm16Wav([samples], sampleRate);
      files.set(output, bytes);
      return { sampleRate, channels: 1, durationSec: samples.length / sampleRate, bytes: bytes.length };
    }),
    readFileBytes: vi.fn((uri: string) => files.get(uri)!),
    deleteFile: vi.fn((uri: string) => { files.delete(uri); }),
  };
}

function sample(wav: Uint8Array, frame: number) {
  const value = new DataView(wav.buffer, wav.byteOffset, wav.byteLength).getInt16(44 + frame * 2, true);
  return value / (value < 0 ? 0x8000 : 0x7fff);
}

describe("native caption audio", () => {
  it("mixes overlapping clips and BGM with trims, offsets and gains, clamps peaks, and deletes every temporary WAV", async () => {
    const ops = sources((_, frames) => new Float32Array(frames).fill(0.8));
    const input = project({
      tracks: [
        track("video", [clip("video.mp4", { trimEnd: 3, volume: 0 })]),
        track("audio", [
          clip("voice.wav", { trimStart: 2, trimEnd: 3, timelineOffset: 1, volume: 0.5 }),
          clip("other.wav", { trimEnd: 1, timelineOffset: 1, volume: 1.5 }),
        ]),
        track("bgm", [clip("music.wav", { trimEnd: 6 })], { volume: 0.25 }),
      ],
    });
    const wav = await renderNativeCaptionWav(input, ops);
    expect(parseWavHeader(wav)).toMatchObject({ sampleRate: rate, channels: 1, bitsPerSample: 16, durationSec: 3 });
    expect([0, rate, 2 * rate].map((frame) => sample(wav, frame))).toEqual([
      expect.closeTo(0.2, 4), 1, expect.closeTo(0.2, 4),
    ]);
    expect(ops.extractAudioWav.mock.calls).toEqual([
      ["file:///voice.wav", 2, 3, rate, "file:///temp-1.wav"],
      ["file:///other.wav", 0, 1, rate, "file:///temp-2.wav"],
      ["file:///music.wav", 0, 3, rate, "file:///temp-3.wav"],
    ]);
    expect(ops.deleteFile.mock.calls).toEqual(ops.extractAudioWav.mock.calls.map((call) => [call[4]]));
    expect(ops.files.size).toBe(0);
  });

  it("uses solo, mute and hide rules and applies the linked audio gain to video only once", async () => {
    const ops = sources((_, frames) => new Float32Array(frames).fill(0.8));
    const movie = clip("video.mp4", { trimStart: 1, trimEnd: 2, timelineOffset: 1 });
    const wav = await renderNativeCaptionWav(project({
      tracks: [
        track("video", [movie]),
        track("audio", [{ ...movie, volume: 0.5 }], { isSolo: true, volume: 0.5 }),
        track("audio", [clip("muted.wav")], { isMuted: true, isSolo: true }),
        track("audio", [clip("hidden.wav")], { isHidden: true, isSolo: true }),
        track("bgm", [clip("not-solo.wav")]),
      ],
    }), ops);
    expect(ops.extractAudioWav.mock.calls).toEqual([["file:///video.mp4", 1, 2, rate, "file:///temp-1.wav"]]);
    expect(sample(wav, rate - 1)).toBe(0);
    expect(sample(wav, rate)).toBeCloseTo(0.2, 4);
  });

  it.each([
    { speed: 2, expected: [0.25, 0.75] },
    { speed: 0.5, expected: [0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1, 1] },
  ])("resamples $speed x audio on the timeline", async ({ speed, expected }) => {
    const ops = sources(() => Float32Array.of(0.25, 0.5, 0.75, 1));
    const wav = await renderNativeCaptionWav(project({
      ...noVideo, tracks: [track("audio", [clip("sample.wav", { trimEnd: 4 / rate, speed })])],
    }), ops);
    expect(parseWavHeader(wav)?.frameCount).toBe(expected.length);
    expected.forEach((value, frame) => expect(sample(wav, frame)).toBeCloseTo(value, 4));
    expect(ops.extractAudioWav).toHaveBeenCalledWith("file:///sample.wav", 0, 4 / rate, rate, expect.any(String));
  });

  it("splits a long high-speed clip into extractions under the 32 MiB native cap and mixes each at its timeline offset", async () => {
    const ops = sources((_, frames) => new Float32Array(frames).fill(0.5));
    const wav = await renderNativeCaptionWav(project({
      ...noVideo, tracks: [track("audio", [clip("long.wav", { duration: 1200, trimEnd: 1200, speed: 4 })])],
    }), ops);
    expect(parseWavHeader(wav)?.durationSec).toBe(300);
    expect(ops.extractAudioWav.mock.calls.length).toBeGreaterThan(1);
    for (const [, start, end, sampleRate] of ops.extractAudioWav.mock.calls) {
      expect((end - start) * sampleRate * 2).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(end - start).toBeLessThanOrEqual(MAX_EXTRACT_CHUNK_SEC + 1 / rate);
    }
    expect(sample(wav, 0)).toBeCloseTo(0.5, 4);
    expect(sample(wav, 150 * rate)).toBeCloseTo(0.5, 4);
    expect(sample(wav, 300 * rate - 1)).toBeCloseTo(0.5, 4);
    expect(ops.deleteFile.mock.calls).toEqual(ops.extractAudioWav.mock.calls.map((call) => [call[4]]));
    expect(ops.files.size).toBe(0);
  });

  it("treats a chunk without audio as silence and still mixes later chunks at the right offset", async () => {
    const ops = sources((_, frames) => new Float32Array(frames).fill(0.5));
    ops.extractAudioWav.mockRejectedValueOnce(Object.assign(new Error("no audio"), { code: "E_NO_AUDIO" }));
    const wav = await renderNativeCaptionWav(project({
      tracks: [track("video", [clip("long.mp4", { duration: 1200, trimEnd: 1200, speed: 4 })])],
    }), ops);
    const split = Math.min(MAX_EXTRACT_CHUNK_SEC, 8 * 1024 * 1024 / rate) / 4;
    expect(ops.extractAudioWav.mock.calls.length).toBeGreaterThan(1);
    expect(sample(wav, 0)).toBe(0);
    expect(sample(wav, Math.floor((split - 1) * rate))).toBe(0);
    expect(sample(wav, Math.ceil((split + 1) * rate))).toBeCloseTo(0.5, 4);
    expect(ops.files.size).toBe(0);
    expect(ops.deleteFile).toHaveBeenCalledTimes(ops.extractAudioWav.mock.calls.length);
  });

  it("applies timeline fades at changed playback speed", async () => {
    const ops = sources((_, frames) => new Float32Array(frames).fill(0.8));
    const wav = await renderNativeCaptionWav(project({
      ...noVideo,
      tracks: [track("audio", [clip("fade.wav", { speed: 2, audioFadeIn: 0.25, audioFadeOut: 0.25 })])],
    }), ops);
    expect([0, 2_000, 8_000, 13_999, 15_999].map((frame) => sample(wav, frame))).toEqual([
      0, expect.closeTo(0.4, 4), expect.closeTo(0.8, 4), expect.closeTo(0.4, 4), 0,
    ]);
  });

  it("applies the clip's audioEq to the caption mix like the Web path", async () => {
    const tone = (frames: number) => Float32Array.from({ length: frames }, (_, i) => 0.1 * Math.sin(2 * Math.PI * 1000 * i / rate));
    const render = async (audioEq?: { lowDb: number; midDb: number; highDb: number }) => {
      const ops = sources((_, frames) => tone(frames));
      return renderNativeCaptionWav(project({
        ...noVideo, tracks: [track("audio", [clip("tone.wav", { trimEnd: 1, audioEq })])],
      }), ops);
    };
    const peak = (wav: Uint8Array) => Math.max(...Array.from({ length: rate / 2 }, (_, i) => Math.abs(sample(wav, rate / 4 + i))));
    const flat = await render({ lowDb: 0, midDb: 0, highDb: 0 });
    const boosted = await render({ lowDb: 0, midDb: 12, highDb: 0 });
    expect(peak(flat)).toBeCloseTo(0.1, 2);
    expect(peak(boosted)).toBeGreaterThan(peak(flat) * 3);
    expect(peak(await render(undefined))).toBeCloseTo(peak(flat), 4);
  });

  it("ducks autoDuck BGM under voice with the export envelope instead of cancelling to silence", async () => {
    const ops = sources((uri, frames) => new Float32Array(frames).fill(uri.endsWith("voice.wav") ? 1 : -1));
    const wav = await renderNativeCaptionWav(project({
      ...noVideo,
      tracks: [
        track("audio", [clip("voice.wav", { trimEnd: 2 })]),
        track("bgm", [clip("music.wav", { trimEnd: 2, autoDuck: true, autoDuckAmount: 100 })]),
      ],
    }), ops);
    const gain = computeDuckingGainAt(1, [{ start: 0, end: 2 }], { duckAmount: 100 });
    expect(gain).toBeGreaterThan(0.05);
    expect(gain).toBeLessThan(0.07);
    expect(sample(wav, rate)).toBeCloseTo(1 - gain, 3);
    expect(sample(wav, rate)).toBeGreaterThan(0.9);
  });

  it("reads PCM at integer frame offsets for reversed fractional-speed clips", async () => {
    const ops = sources((_, frames) => new Float32Array(Math.max(frames, 16_001)).fill(0.5));
    const wav = await renderNativeCaptionWav(project({
      ...noVideo,
      tracks: [track("audio", [clip("odd.wav", { isReversed: true, speed: 1.5, trimEnd: 16_001 / rate })])],
    }), ops);
    const frames = parseWavHeader(wav)!.frameCount;
    expect(frames).toBeGreaterThan(1);
    const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const values = Array.from({ length: frames }, (_, frame) => dv.getInt16(44 + frame * 2, true));
    expect(values.filter((value) => value !== 0)).not.toHaveLength(0);
    expect(values.filter((value) => value !== 0 && value !== 0x4000)).toEqual([]);
  });

  it("continues with legacy BGM when the video has no embedded audio", async () => {
    const ops = sources((_, frames) => new Float32Array(frames).fill(0.8));
    ops.extractAudioWav.mockRejectedValueOnce(Object.assign(new Error("no audio track"), { code: "E_NO_AUDIO" }));
    const wav = await renderNativeCaptionWav(project({
      bgmTrack: { id: "music", title: "music", category: "", uri: "file:///legacy.wav", duration: 5, volume: 0.5 },
    }), ops);
    expect(ops.extractAudioWav.mock.calls).toEqual([
      ["file:///legacy.mp4", 1, 4, rate, "file:///temp-1.wav"],
      ["file:///legacy.wav", 0, 3, rate, "file:///temp-2.wav"],
    ]);
    expect(sample(wav, 0)).toBeCloseTo(0.4, 4);
    expect(ops.deleteFile).toHaveBeenCalledTimes(2);
  });

  it.each([
    project(noVideo),
    project({ trimStart: 1, trimEnd: 1 }),
    project({ tracks: [track("video", [clip("muted.mp4")], { isMuted: true })] }),
  ])("rejects projects with no playable audio before extraction", async (input) => {
    const ops = sources(() => Float32Array.of(0.5));
    await expect(renderNativeCaptionWav(input, ops)).rejects.toMatchObject({ code: "NO_AUDIO" });
    expect(ops.extractAudioWav).not.toHaveBeenCalled();
  });

  it("rejects silent PCM after deleting the temporary WAV", async () => {
    const ops = sources((_, frames) => new Float32Array(frames));
    await expect(renderNativeCaptionWav(project(), ops)).rejects.toMatchObject({ code: "NO_AUDIO" });
    expect(ops.files.size).toBe(0);
    expect(ops.deleteFile).toHaveBeenCalledOnce();
  });

  it("checks the size cap before creating any temporary WAV", async () => {
    const ops = sources(() => Float32Array.of(0.5));
    await expect(renderNativeCaptionWav(project({ duration: 525, trimEnd: 525, trimStart: 0 }), ops))
      .rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    await expect(renderNativeCaptionWav(project(), { ...ops, maxBytes: 44 + 3 * rate * 2 - 1 }))
      .rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(ops.extractAudioWav).not.toHaveBeenCalled();
    expect(ops.deleteFile).not.toHaveBeenCalled();
  });

  it("deletes the output of an invalid read and preserves the render error when deletion fails", async () => {
    const ops = sources(() => Float32Array.of(1));
    ops.readFileBytes.mockReturnValueOnce(new Uint8Array());
    ops.deleteFile.mockImplementationOnce(() => { throw new Error("delete failed"); });
    await expect(renderNativeCaptionWav(project(), ops)).rejects.toMatchObject({ code: "TRANSCRIPTION_FAILED" });
    expect(ops.deleteFile).toHaveBeenCalledWith("file:///temp-1.wav");
  });

  it("cleans up all attempted outputs when a later extraction fails after writing a partial file", async () => {
    const ops = sources(() => Float32Array.of(1));
    const extract = ops.extractAudioWav.getMockImplementation()!;
    const failure = new Error("decoder failed");
    ops.extractAudioWav.mockImplementationOnce(extract).mockImplementationOnce(async (...args) => {
      await extract(...args);
      throw failure;
    });
    await expect(renderNativeCaptionWav(project({
      ...noVideo, tracks: [track("audio", [clip("first.wav"), clip("second.wav")])],
    }), ops)).rejects.toBe(failure);
    expect(ops.files.size).toBe(0);
    expect(ops.deleteFile.mock.calls).toEqual([["file:///temp-1.wav"], ["file:///temp-2.wav"]]);
  });

  it("uploads the native cache WAV through the normal transcription entry point without Web Audio", async () => {
    vi.stubGlobal("OfflineAudioContext", undefined);
    vi.stubGlobal("AudioContext", undefined);
    native.extractAudioWav.mockImplementation(async (_uri, _start, _end, sampleRate, output) => {
      const bytes = encodePcm16Wav([Float32Array.of(0.5, -0.5)], sampleRate);
      cache.set(output, bytes);
      return { sampleRate, channels: 1, durationSec: 2 / sampleRate, bytes: bytes.length };
    });
    const callTranscribe = vi.fn().mockResolvedValue({ ok: true, language: "en", duration: 3, text: "", segments: [] });
    await transcribeProjectToCaptions({ project: project(), callTranscribe });
    expect(native.extractAudioWav).toHaveBeenCalledWith("file:///legacy.mp4", 1, 4, rate, expect.stringMatching(/^file:\/\/\/cache\/.+\.wav$/u));
    const wav = Buffer.from(callTranscribe.mock.calls[0][0].audioBase64, "base64");
    expect(sample(wav, 1)).toBeCloseTo(-0.5, 4);
    expect(cache.size).toBe(0);
  });
});
