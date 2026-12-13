import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_EQ_PRESETS, DEFAULT_AUDIO_EQ, applyClipFades, applyDuckingEnvelope, applyThreeBandEq,
  clampAudioEq, computeDuckingGainAt, detectSpeechIntervals, measureRmsDb, normalizeLoudness,
  processClipAudioChannels,
} from "../lib/audio-pro";
import { exportAudioOnly } from "../lib/export-audio";
import { clip, project, track } from "./fixtures/interchange";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("expo-audio", () => ({}));

const RATE = 48000;
const WAV_RATE = 8000;

function sine(frequency: number, rate = RATE, amplitude = 0.2) {
  return Float32Array.from({ length: rate }, (_, i) => amplitude * Math.sin(2 * Math.PI * frequency * i / rate));
}

describe("speech intervals", () => {
  it("inverts the silence threshold on the trimmed source clock", () => {
    expect(detectSpeechIntervals({ duration: 4, peaks: [0, 0.6, 0.6, 0, 0, 0.3, 0.3, 0] }, {
      threshold: 0.2, range: { start: 0.8, end: 3.1 },
    })).toEqual([{ start: 0.8, end: 1.5 }, { start: 2.5, end: 3.1 }]);
  });

  it("bridges a short gap and rejects an isolated transient", () => {
    expect(detectSpeechIntervals({
      duration: 2, peaks: [0, 0.8, 0.8, 0, 0.7, 0.7, 0, 0, 0, 0.9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    }, { mergeGap: 0.1, minSpeechDuration: 0.15 })).toEqual([{ start: 0.1, end: 0.6 }]);
  });

  it("handles silence, continuous activity, invalid waveforms, and empty ranges", () => {
    expect(detectSpeechIntervals({ duration: 2, peaks: [0, 0.01] })).toEqual([]);
    expect(detectSpeechIntervals({ duration: 2, peaks: [1, 1] })).toEqual([{ start: 0, end: 2 }]);
    expect(detectSpeechIntervals({ duration: 2, peaks: [1, NaN] })).toEqual([]);
    expect(detectSpeechIntervals({ duration: 0, peaks: [1] })).toEqual([]);
    expect(detectSpeechIntervals({ duration: 2, peaks: [] })).toEqual([]);
    expect(detectSpeechIntervals({ duration: 2, peaks: [1] }, { range: { start: 2, end: 3 } })).toEqual([]);
  });
});

describe("ducking", () => {
  const speech = [{ start: 1, end: 2 }];
  const options = { duckAmount: 100, attackSec: 0.2, releaseSec: 0.4 };
  const floor = 10 ** (-24 / 20);

  it("smoothly attacks and releases with a positive -24 dB floor", () => {
    const gain = (time: number) => computeDuckingGainAt(time, speech, options);
    expect(gain(0.9)).toBe(1);
    expect(gain(1)).toBe(1);
    expect(gain(1.1)).toBeCloseTo((1 + floor) / 2);
    expect(gain(1.2)).toBeCloseTo(floor);
    expect(gain(2)).toBeCloseTo(floor);
    expect(gain(2.2)).toBeCloseTo((1 + floor) / 2);
    expect(gain(2.4)).toBeCloseTo(1);
    expect(gain(1.0001)).toBeGreaterThan(0.999);
  });

  it("handles overlapping and short intervals without resetting the envelope", () => {
    const overlapping = [{ start: 1.9, end: 2.1 }, { start: 1, end: 2 }];
    expect(computeDuckingGainAt(1.95, overlapping, options)).toBeCloseTo(floor);
    const short = [{ start: 1, end: 1.02 }, { start: 1.08, end: 2 }];
    const atEnd = computeDuckingGainAt(1.02, short, options);
    expect(atEnd).toBeGreaterThan(0.9);
    expect(atEnd).toBeCloseTo(computeDuckingGainAt(1.019999, short, options), 5);
    expect(computeDuckingGainAt(1.08, short, options)).toBeCloseTo(computeDuckingGainAt(1.079999, short, options), 5);
  });

  it("scales attenuation in dB and handles zero, negative and invalid settings", () => {
    expect(computeDuckingGainAt(1.5, speech, { ...options, duckAmount: 50 })).toBeCloseTo(10 ** (-12 / 20));
    expect(computeDuckingGainAt(1.5, speech, { ...options, duckAmount: 0 })).toBe(1);
    expect(computeDuckingGainAt(1.5, speech, { ...options, duckAmount: -10 })).toBe(1);
    expect(computeDuckingGainAt(1.5, speech, { ...options, duckAmount: 500 })).toBeCloseTo(floor);
    expect(computeDuckingGainAt(NaN, speech, options)).toBe(1);
    expect(computeDuckingGainAt(1.5, [{ start: NaN, end: 2 }, { start: 2, end: 1 }], options)).toBe(1);
  });

  it("applies the same gain to each sample without mutating PCM", () => {
    const input = new Float32Array(30).fill(-0.5);
    const output = applyDuckingEnvelope(input, 10, speech, options);
    output.forEach((sample, i) => expect(sample).toBeCloseTo(-0.5 * computeDuckingGainAt(i / 10, speech, options)));
    expect(input.every((sample) => sample === -0.5)).toBe(true);
  });

  it.each([0, -10, NaN, Infinity])("sanitizes PCM at invalid sample rate %s", (rate) => {
    const input = Float32Array.of(-0.5, NaN, Infinity);
    expect(applyDuckingEnvelope(input, rate, speech, options)).toEqual(Float32Array.of(-0.5, 0, 0));
    expect(applyDuckingEnvelope(new Float32Array(), rate, speech, options)).toHaveLength(0);
  });
});

describe("clip fades", () => {
  const input = new Float32Array(9).fill(1);
  it("applies both linear ramps and leaves the middle at unity", () => {
    expect(applyClipFades(input, 4, 0.5, 0.5)).toEqual(Float32Array.of(0, 0.5, 1, 1, 1, 1, 1, 0.5, 0));
    expect(input.every((sample) => sample === 1)).toBe(true);
  });

  it("fits overlapping ramps at their original ratio", () => {
    const output = applyClipFades(input, 4, 1, 3);
    expect(output[2]).toBe(1);
    expect(output[1]).toBeCloseTo(0.5);
    expect(output[3]).toBeCloseTo(5 / 6);
    expect(output[8]).toBe(0);
  });

  it("uses a sine ramp for equal-power fades", () => {
    const output = applyClipFades(input, 4, 0.5, 0.5, "equal-power");
    expect(output[1]).toBeCloseTo(Math.SQRT1_2);
    expect(output[7]).toBeCloseTo(Math.SQRT1_2);
    expect(output[8]).toBe(0);
  });

  it("safely handles missing fades, invalid sample rates, and a single sample", () => {
    expect(applyClipFades(input, 4, -1, NaN)).toEqual(input);
    expect(applyClipFades(input, 0, 1, 1)).toEqual(input);
    expect(applyClipFades(Float32Array.of(1), 4, 1, 0)).toEqual(Float32Array.of(0));
    expect(applyClipFades(new Float32Array(), 4, 1, 0)).toHaveLength(0);
  });
});

describe("three-band EQ", () => {
  it("bypasses flat EQ with an exact independent copy", () => {
    const input = Float32Array.of(-0, 0.27, -0.29, NaN);
    const output = applyThreeBandEq(input, RATE, AUDIO_EQ_PRESETS.flat);
    expect(output).not.toBe(input);
    expect(new Uint32Array(output.buffer)).toEqual(new Uint32Array(input.buffer));
  });

  it.each([
    [100, { ...DEFAULT_AUDIO_EQ, lowDb: 6 }, 5.5],
    [1000, { ...DEFAULT_AUDIO_EQ, midDb: 6 }, 6],
    [10000, { ...DEFAULT_AUDIO_EQ, highDb: -6 }, -5.5],
  ] as const)("adjusts the intended band at %d Hz", (frequency, eq, gain) => {
    const input = sine(frequency);
    const output = applyThreeBandEq(input, RATE, eq);
    expect(measureRmsDb(output.subarray(2000)) - measureRmsDb(input.subarray(2000))).toBeCloseTo(gain, 0);
  });

  it("clamps extremes, disables NaN bands and prevents invalid PCM from poisoning filter state", () => {
    const input = Float32Array.of(NaN, Infinity, 0.2, -0.1, 0.3);
    const settings = { lowDb: Infinity, midDb: NaN, highDb: -999 };
    expect(clampAudioEq(settings)).toEqual({ lowDb: 12, midDb: 0, highDb: -12 });
    expect(applyThreeBandEq(input, RATE, settings)).toEqual(
      applyThreeBandEq(Float32Array.of(0, 0, 0.2, -0.1, 0.3), RATE, { lowDb: 12, midDb: 0, highDb: -12 }),
    );
  });

  it("keeps high bands stable below Nyquist at a low sample rate", () => {
    const input = sine(3200, WAV_RATE);
    const output = applyThreeBandEq(input, WAV_RATE, { lowDb: 12, midDb: -12, highDb: -12 });
    expect(output.every(Number.isFinite)).toBe(true);
    expect(measureRmsDb(output)).toBeLessThan(measureRmsDb(input));
  });
});

describe("RMS normalization", () => {
  it("reaches the target RMS when there is headroom", () => {
    const input = sine(1000, RATE, 0.02);
    expect(measureRmsDb(normalizeLoudness(input))).toBeCloseTo(-14, 4);
    expect(measureRmsDb(normalizeLoudness(input, -18))).toBeCloseTo(-18, 4);
  });

  it("honors the peak ceiling when the target would clip", () => {
    const input = new Float32Array(1000);
    input[30] = -0.8;
    const output = normalizeLoudness(input, -14, -3);
    expect(output[30]).toBeCloseTo(-(10 ** (-3 / 20)), 6);
    expect(measureRmsDb(output)).toBeLessThan(-14);
  });

  it("leaves silence and near-silence at input level and handles non-finite samples", () => {
    const input = Float32Array.of(0, -1e-8, NaN, Infinity);
    const output = normalizeLoudness(input, NaN, Infinity);
    expect(output).not.toBe(input);
    expect(output).toEqual(Float32Array.of(0, -1e-8, 0, 0));
    expect(measureRmsDb(Float32Array.of(0))).toBe(-Infinity);
    expect(normalizeLoudness(new Float32Array())).toHaveLength(0);
  });

  it("runs EQ, fades, ducking, then normalization and preserves stereo balance", () => {
    const left = sine(100, WAV_RATE, 0.03);
    const right = left.map((sample) => sample / 2);
    const eq = AUDIO_EQ_PRESETS["bass-boost"];
    const ducking = { speechIntervals: [{ start: 0.2, end: 0.7 }], duckAmount: 50 };
    const [l, r] = processClipAudioChannels([left, right], WAV_RATE, {
      eq, fadeInSec: 0.1, fadeOutSec: 0.1, ducking, normalization: {},
    });
    const expected = applyDuckingEnvelope(
      applyClipFades(applyThreeBandEq(left, WAV_RATE, eq), WAV_RATE, 0.1, 0.1), WAV_RATE, ducking.speechIntervals, ducking,
    );
    const gain = l[401] / expected[401];
    expect(gain).toBeGreaterThan(1);
    expect(l.every((sample, i) => Math.abs(sample - expected[i] * gain) < 1e-6)).toBe(true);
    expect(measureRmsDb(l) - measureRmsDb(r)).toBeCloseTo(20 * Math.log10(2), 5);
    expect(measureRmsDb(Float32Array.from([...l, ...r]))).toBeCloseTo(-14, 4);
  });
});

type MockBuffer = ReturnType<typeof mono>;
function mono(samples: Float32Array) {
  return {
    sampleRate: WAV_RATE, length: samples.length, duration: samples.length / WAV_RATE, numberOfChannels: 1,
    getChannelData: () => samples,
    copyToChannel: (input: Float32Array) => samples.set(input),
  };
}

function mockWavExport(assets: Record<string, Float32Array>) {
  let currentUri = "";
  const started: { buffer: MockBuffer; when: number; offset: number; duration: number; volume: number }[] = [];
  vi.stubGlobal("fetch", async (uri: string) => {
    currentUri = uri;
    return new Response(new Uint8Array(1));
  });
  vi.stubGlobal("AudioContext", class {
    async decodeAudioData() { return mono(assets[currentUri]); }
    async close() {}
  });
  const createBuffer = vi.fn((_channels: number, frames: number) => mono(new Float32Array(frames)));
  vi.stubGlobal("OfflineAudioContext", class {
    destination = {};
    constructor(_channels: number, public length: number, public sampleRate: number) {}
    createBuffer = createBuffer;
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    createBufferSource() {
      let gain = { value: 1 };
      return {
        buffer: null as MockBuffer | null,
        connect(node: { gain: { value: number } }) { gain = node.gain; },
        start(when: number, offset: number, duration: number) {
          if (this.buffer) started.push({ buffer: this.buffer, when, offset, duration, volume: gain.value });
        },
      };
    }
    async startRendering() {
      const mix = new Float32Array(this.length);
      for (const { buffer, when, offset, duration, volume } of started) {
        const first = Math.round(when * WAV_RATE);
        const trim = Math.round(offset * WAV_RATE);
        for (let i = 0; i < Math.round(duration * WAV_RATE) && first + i < mix.length; i++) {
          mix[first + i] += (buffer.getChannelData()[trim + i] ?? 0) * volume;
        }
      }
      return { length: this.length, sampleRate: this.sampleRate, getChannelData: () => mix };
    }
  });
  return { started, createBuffer };
}

function leftPcm(bytes: Uint8Array) {
  const wav = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Float32Array.from({ length: (wav.byteLength - 44) / 4 }, (_, i) => wav.getInt16(44 + i * 4, true) / 32768);
}

describe("pro audio WAV export", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("processes trim-local fades and EQ before mixing without modifying the cached source", async () => {
    const source = sine(100, WAV_RATE, 0.1);
    const original = source.slice();
    const web = mockWavExport({ "file:///music.wav": source });
    const clipInput = clip("music.wav", { trimStart: 0.25, trimEnd: 0.75, timelineOffset: 0.125, volume: 0.5 });
    const base = project({ videoUri: "", tracks: [track("audio", [clipInput])] });
    const dry = leftPcm((await exportAudioOnly(base, { sampleRate: WAV_RATE })).bytes);
    expect(web.createBuffer).not.toHaveBeenCalled();
    expect(web.started[0]).toMatchObject({ when: 0.125, offset: 0.25, duration: 0.5, volume: 0.5 });
    web.started.length = 0;
    const flat = await exportAudioOnly({
      ...base,
      tracks: [track("audio", [{ ...clipInput, audioEq: DEFAULT_AUDIO_EQ, audioFadeIn: 0, audioFadeOut: 0, autoDuck: false }])],
    }, { sampleRate: WAV_RATE });
    expect(leftPcm(flat.bytes)).toEqual(dry);
    expect(web.createBuffer).not.toHaveBeenCalled();

    web.started.length = 0;
    const wet = leftPcm((await exportAudioOnly({
      ...base,
      tracks: [track("audio", [{ ...clipInput, audioFadeIn: 0.1, audioFadeOut: 0.1, audioEq: AUDIO_EQ_PRESETS["bass-boost"] }])],
    }, { sampleRate: WAV_RATE })).bytes);
    expect(web.started[0]).toMatchObject({ when: 0.125, offset: 0, duration: 0.5, volume: 0.5 });
    expect(wet[1000]).toBe(0);
    expect(wet.at(-1)).toBe(0);
    expect(measureRmsDb(wet.subarray(2500, 3500)) - measureRmsDb(dry.subarray(2500, 3500))).toBeGreaterThan(5);
    expect(source).toEqual(original);
  });

  it("uses only audible non-ducked PCM as a sidechain on the timeline clock", async () => {
    const bed = new Float32Array(WAV_RATE * 2).fill(0.5);
    const voice = new Float32Array(WAV_RATE).fill(0.25, WAV_RATE / 2);
    mockWavExport({ "file:///bed.wav": bed, "file:///voice.wav": voice });
    const result = await exportAudioOnly(project({
      videoUri: "",
      tracks: [
        track("bgm", [clip("bed.wav", { autoDuck: true, autoDuckAmount: 100 })]),
        track("audio", [clip("voice.wav", { trimStart: 0.5, trimEnd: 1, timelineOffset: 0.75 })]),
        track("audio", [clip("muted.wav")], { isMuted: true }),
      ],
    }), { sampleRate: WAV_RATE });
    const pcm = leftPcm(result.bytes);
    expect(pcm[WAV_RATE / 2]).toBeCloseTo(0.5, 4);
    expect(pcm[WAV_RATE]).toBeCloseTo(0.25 + 0.5 * 10 ** (-24 / 20), 4);
    expect(pcm[Math.round(WAV_RATE * 1.3)]).toBeLessThan(0.2);
    expect(pcm[Math.round(WAV_RATE * 1.75)]).toBeCloseTo(0.5, 4);
  });

  it("uses settings on the linked audio clip and fades in playback order when reversed", async () => {
    const input = Float32Array.from({ length: WAV_RATE }, (_, i) => i / WAV_RATE);
    const web = mockWavExport({ "file:///video.mp4": input });
    const result = await exportAudioOnly(project({
      tracks: [
        track("video", [clip("video.mp4", { trimStart: 0.25, trimEnd: 0.75, isReversed: true })]),
        track("audio", [clip("video.mp4", { audioFadeIn: 0.125 })]),
      ],
    }), { sampleRate: WAV_RATE });
    const pcm = leftPcm(result.bytes);
    expect(web.started).toHaveLength(1);
    expect(pcm[0]).toBe(0);
    expect(pcm[500]).toBeCloseTo(0.3437, 4);
    expect(Math.abs(pcm[1000] - input[4999])).toBeLessThan(2 / 32768);
    expect(pcm.at(-1)).toBeCloseTo(0.25, 4);
  });
});
