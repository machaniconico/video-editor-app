import { afterEach, expect, it, vi } from "vitest";
import { readAudioWaveform } from "../lib/audio-waveform-source.web";

const { dispose, buffers } = vi.hoisted(() => ({
  dispose: vi.fn(),
  buffers: vi.fn(),
}));

vi.mock("mediabunny", () => ({
  ALL_FORMATS: [],
  UrlSource: class {},
  Input: class {
    async getPrimaryAudioTrack() { return { canDecode: async () => true }; }
    async getDurationFromMetadata() { return 4; }
    dispose = dispose;
  },
  AudioBufferSink: class { buffers = buffers; },
}));

afterEach(() => vi.unstubAllGlobals());

it("positions late browser audio by its container timestamp and leaves the rest silent", async () => {
  vi.stubGlobal("AudioDecoder", class {});
  buffers.mockImplementation(async function* () {
    yield {
      timestamp: 2,
      buffer: {
        sampleRate: 20,
        length: 20,
        numberOfChannels: 1,
        getChannelData: () => Float32Array.from({ length: 20 }, () => 0.5),
      },
    };
  });
  const result = await readAudioWaveform("blob:delayed-audio");
  expect(result?.duration).toBe(4);
  expect(result?.peaks.slice(0, 40)).toEqual(Array(40).fill(0));
  expect(result?.peaks[40]).toBe(0.5);
  expect(result?.peaks.slice(60)).toEqual(Array(20).fill(0));
  expect(dispose).toHaveBeenCalledOnce();
});
