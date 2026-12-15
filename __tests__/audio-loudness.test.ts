import { describe, expect, it, vi } from "vitest";
import {
  computeLoudnessNormalization,
  measureIntegratedLufs,
  measurePeakDbfs,
  normalizeChannelsLoudness,
} from "../lib/audio-loudness";
import { encodePcm16Wav } from "../lib/audio-wav";
import type { LoudnessSettings, TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import { createExportRunner, ExportError, type ExportDeps } from "../lib/export-runner";
import { resolveLoudnessGain, type ExportSettings } from "../lib/export-service";
import { renderNativeCaptionWav } from "../lib/native-caption-audio";
import { buildRenderPlan, MAX_NATIVE_AUDIO_VOLUME } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan/types";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-file-system", () => ({
  File: class File {
    uri = "";
  },
  Paths: { cache: { list: () => [] } },
}));
vi.mock("expo-media-library", () => ({}));
vi.mock("../lib/native-caption-audio", () => ({ renderNativeCaptionWav: vi.fn() }));
vi.mock("../modules/native-export", () => ({
  default: null,
  addPreviewEventListener: () => () => {},
}));

const STREAMING: LoudnessSettings = { target: "streaming", targetLUFS: -14, truePeakLimit: -1 };
const BROADCAST: LoudnessSettings = { target: "broadcast", targetLUFS: -24, truePeakLimit: -2 };
const PODCAST: LoudnessSettings = { target: "podcast", targetLUFS: -16, truePeakLimit: -1 };

function sine(sampleRate: number, seconds: number, frequency: number, peakDbfs: number): Float32Array {
  const frames = Math.max(0, Math.round(sampleRate * seconds));
  const amplitude = Math.pow(10, peakDbfs / 20);
  const samples = new Float32Array(frames);
  for (let index = 0; index < frames; index++) {
    samples[index] = amplitude * Math.sin(2 * Math.PI * frequency * index / sampleRate);
  }
  return samples;
}

function stereo(sample: Float32Array): [Float32Array, Float32Array] {
  return [sample, sample.slice()];
}

function maxAbs(channels: readonly Float32Array[]): number {
  let peak = 0;
  for (const channel of channels) {
    for (const sample of channel) peak = Math.max(peak, Math.abs(sample));
  }
  return peak;
}

// Independent band-limited reference: ideal (unwindowed) sinc reconstruction at 64x over the
// zero-padded buffer, so it shares no coefficients with the 4x polyphase meter under test.
function denseTruePeak(samples: Float32Array): number {
  const oversample = 64;
  const margin = 32;
  let peak = 0;
  for (let step = -margin * oversample; step <= (samples.length + margin) * oversample; step++) {
    const time = step / oversample;
    let value = 0;
    for (let index = 0; index < samples.length; index++) {
      const distance = time - index;
      value += samples[index] * (distance === 0 ? 1 : Math.sin(Math.PI * distance) / (Math.PI * distance));
    }
    peak = Math.max(peak, Math.abs(value));
  }
  return peak;
}

const exportSettings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };

function makeClip(id: string, overrides: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id,
    sourceUri: `file:///${id}.mp4`,
    name: id,
    duration: 10,
    trimStart: 0,
    trimEnd: 10,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    ...overrides,
  };
}

function makeTrack(type: TimelineTrack["type"], clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack {
  return { id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "#fff", ...overrides };
}

function makeProject(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "Loudness fixture",
    videoUri: "file:///legacy.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
    trimStart: 0,
    trimEnd: 10,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [],
    ...overrides,
  };
}

describe("ITU-R BS.1770-4 loudness measurement", () => {
  it("measures a 1 kHz -20 dBFS sine accurately at 48 kHz and 16 kHz with stereo/mono consistency", () => {
    for (const sampleRate of [48_000, 16_000]) {
      const mono = sine(sampleRate, 4, 1_000, -20);
      const monoLufs = measureIntegratedLufs([mono], sampleRate);
      const stereoSamples = stereo(mono);
      const stereoLufs = measureIntegratedLufs(stereoSamples, sampleRate);

      // Stereo -20 dBFS 1 kHz tone sits near -20.7 LKFS per the test target window.
      expect(stereoLufs).toBeGreaterThan(-21.7);
      expect(stereoLufs).toBeLessThan(-19.7);
      // Adding an identical channel doubles weighted power (+3.01 LU).
      expect(stereoLufs - monoLufs).toBeCloseTo(3.0103, 2);
      expect(measurePeakDbfs(stereoSamples)).toBeCloseTo(-20, 3);
    }
    expect(
      Math.abs(
        measureIntegratedLufs(stereo(sine(48_000, 4, 1_000, -20)), 48_000) -
        measureIntegratedLufs(stereo(sine(16_000, 4, 1_000, -20)), 16_000),
      ),
    ).toBeLessThan(0.1);
  });

  it("normalizes to streaming, broadcast and podcast targets within 0.2 LU when headroom permits", () => {
    const channels = stereo(sine(48_000, 2, 1_000, -20));
    for (const settings of [STREAMING, BROADCAST, PODCAST]) {
      const result = normalizeChannelsLoudness(channels, 48_000, settings);
      expect(result.measurement.limitedByPeak).toBe(false);
      expect(result.measurement.gainLinear).toBeCloseTo(Math.pow(10, result.measurement.gainDb / 20), 5);

      const measured = measureIntegratedLufs(result.channels, 48_000);
      expect(Math.abs(measured - settings.targetLUFS)).toBeLessThanOrEqual(0.2);
      expect(measurePeakDbfs(result.channels)).toBeLessThanOrEqual(settings.truePeakLimit + 1e-4);
      expect(result.channels[0]).not.toBe(channels[0]);
      expect(result.channels[1]).not.toBe(channels[1]);
    }
  });

  it("caps high-crest signals at the true-peak ceiling and reports limitedByPeak", () => {
    const quiet = sine(48_000, 1.5, 1_000, 20 * Math.log10(0.035));
    const left = quiet.slice();
    left[Math.floor(0.75 * 48_000)] = Math.pow(10, -2 / 20);
    const channels = [left, quiet];

    const measurement = computeLoudnessNormalization(channels, 48_000, STREAMING);
    expect(measurement.integratedLufs).toBeLessThan(-25);
    expect(measurement.integratedLufs).toBeGreaterThan(-35);
    expect(measurement.peakDbfs).toBeCloseTo(-2, 4);
    expect(measurement.limitedByPeak).toBe(true);
    expect(measurement.gainDb).toBeCloseTo(1, 4);
    expect(measurement.gainLinear).toBeCloseTo(Math.pow(10, 1 / 20), 4);

    const normalized = normalizeChannelsLoudness(channels, 48_000, STREAMING);
    expect(maxAbs(normalized.channels)).toBeLessThanOrEqual(Math.pow(10, STREAMING.truePeakLimit / 20) + 1e-6);
  });

  it("measures the 4x oversampled true peak of an inter-sample 12 kHz burst and limits on it", () => {
    const sampleRate = 48_000;
    // 5 ms 12 kHz (fs/4) burst, amplitude 0.8, phase pi/4: every sample lands at +/-0.8*sin(pi/4).
    const burst = new Float32Array(Math.round(sampleRate * 0.005));
    for (let index = 0; index < burst.length; index++) {
      burst[index] = 0.8 * Math.sin(2 * Math.PI * 12_000 * index / sampleRate + Math.PI / 4);
    }
    expect(20 * Math.log10(maxAbs([burst]))).toBeCloseTo(20 * Math.log10(0.8 * Math.SQRT1_2), 4);
    const reference = 20 * Math.log10(denseTruePeak(burst));
    const truePeak = measurePeakDbfs([burst]);
    // The reconstructed waveform reaches at least the analytic amplitude (0.8 = -1.94 dBFS).
    expect(reference).toBeGreaterThan(20 * Math.log10(0.8));
    expect(truePeak).toBeGreaterThan(20 * Math.log10(0.8));
    expect(Math.abs(truePeak - reference)).toBeLessThan(0.1);

    // Quiet 1 kHz bed so the loudness target asks for a large boost and the peak ceiling binds.
    const bed = sine(sampleRate, 2, 1_000, -34);
    bed.set(burst, sampleRate);
    const channels = stereo(bed);
    const measurement = computeLoudnessNormalization(channels, sampleRate, STREAMING);
    expect(measurement.limitedByPeak).toBe(true);
    // The -34 dBFS bed slightly shifts the burst edges, so the mixed true peak is only near the burst's.
    expect(measurement.peakDbfs).toBeCloseTo(truePeak, 2);
    expect(measurement.gainDb).toBeCloseTo(STREAMING.truePeakLimit - measurement.peakDbfs, 6);

    const scaled = burst.map((sample) => sample * measurement.gainLinear);
    expect(measurePeakDbfs([scaled])).toBeLessThanOrEqual(STREAMING.truePeakLimit + 1e-4);
    expect(20 * Math.log10(denseTruePeak(burst) * measurement.gainLinear)).toBeLessThanOrEqual(STREAMING.truePeakLimit);
  });

  it("attenuates an over-limit transient even when integrated loudness is gated to -Infinity", () => {
    const impulse = new Float32Array(19_201);
    impulse[19_200] = 1;
    const channels = [impulse, impulse.slice()];
    const measurement = computeLoudnessNormalization(channels, 48_000, STREAMING);
    expect(measurement.integratedLufs).toBe(-Infinity);
    expect(measurement.peakDbfs).toBeCloseTo(0, 6);
    expect(measurement.limitedByPeak).toBe(true);
    expect(measurement.gainDb).toBeCloseTo(STREAMING.truePeakLimit, 6);
    expect(measurement.gainLinear).toBeCloseTo(Math.pow(10, STREAMING.truePeakLimit / 20), 6);

    const normalized = normalizeChannelsLoudness(channels, 48_000, STREAMING);
    expect(measurePeakDbfs(normalized.channels)).toBeLessThanOrEqual(STREAMING.truePeakLimit + 1e-4);
  });

  it("applies a zero linear gain cap to a gated-out transient", () => {
    const impulse = new Float32Array(19_201);
    impulse[19_200] = 1;
    const measurement = computeLoudnessNormalization([impulse], 48_000, STREAMING, { maxGainLinear: 0 });

    expect(measurement.integratedLufs).toBe(-Infinity);
    expect(measurement.peakDbfs).toBe(0);
    expect(measurement.limitedByPeak).toBe(true);
    expect(measurement.gainDb).toBe(-Infinity);
    expect(measurement.gainLinear).toBe(0);
  });

  it.each([19_200, 0])("honors the true-peak ceiling below the loudness gain floor with a spike at frame %i", (frame) => {
    const impulse = new Float32Array(19_201);
    impulse[frame] = 100;
    const { channels, measurement } = normalizeChannelsLoudness([impulse], 48_000, STREAMING);

    if (frame === 19_200) {
      expect(measurement.integratedLufs).toBe(-Infinity);
    } else {
      expect(Number.isFinite(measurement.integratedLufs)).toBe(true);
    }
    expect(measurement.peakDbfs).toBe(40);
    expect(measurement.limitedByPeak).toBe(true);
    expect(measurement.gainDb).toBe(-41);
    expect(measurement.gainLinear).toBe(Math.pow(10, -41 / 20));
    expect(measurePeakDbfs(channels)).toBeLessThanOrEqual(STREAMING.truePeakLimit);
  });

  it("returns silence measurements without NaN or Infinity gain", () => {
    const zeros = [new Float32Array(48_000), new Float32Array(48_000)];
    expect(measureIntegratedLufs(zeros, 48_000)).toBe(-Infinity);
    expect(measurePeakDbfs(zeros)).toBe(-Infinity);

    const measurement = computeLoudnessNormalization(zeros, 48_000, STREAMING);
    expect(measurement).toEqual({
      integratedLufs: -Infinity,
      peakDbfs: -Infinity,
      gainDb: 0,
      gainLinear: 1,
      limitedByPeak: false,
    });
    expect(Number.isFinite(measurement.gainDb)).toBe(true);
    expect(Number.isFinite(measurement.gainLinear)).toBe(true);

    const normalized = normalizeChannelsLoudness(zeros, 48_000, STREAMING);
    expect(normalized.measurement.gainLinear).toBe(1);
    expect(normalized.channels[0]).not.toBe(zeros[0]);
    expect(normalized.channels.every((channel) => Array.from(channel).every((value) => value === 0 && Number.isFinite(value)))).toBe(true);
  });

  it("measures short clips (<400 ms) via the full-buffer fallback", () => {
    const short = measureIntegratedLufs(stereo(sine(48_000, 0.2, 1_000, -20)), 48_000);
    const reference = measureIntegratedLufs(stereo(sine(48_000, 4, 1_000, -20)), 48_000);
    expect(Number.isFinite(short)).toBe(true);
    expect(Math.abs(short - reference)).toBeLessThan(1);
    expect(Number.isFinite(measureIntegratedLufs(stereo(sine(16_000, 0.15, 1_000, -20)), 16_000))).toBe(true);
    expect(measureIntegratedLufs([new Float32Array(0)], 48_000)).toBe(-Infinity);
  });

  it("rejects invalid sample rates and channel shapes", () => {
    const channel = new Float32Array(8);
    expect(() => measureIntegratedLufs([channel], 7_999)).toThrow(RangeError);
    expect(() => measureIntegratedLufs([channel], 192_001)).toThrow(RangeError);
    expect(() => measureIntegratedLufs([channel], Number.NaN)).toThrow(RangeError);
    expect(() => measureIntegratedLufs([channel], Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => measureIntegratedLufs([], 48_000)).toThrow(RangeError);
    expect(() => measureIntegratedLufs([channel, new Float32Array(7)], 48_000)).toThrow(RangeError);
  });

  it("sanitizes NaN and out-of-range settings and clamps maxGainLinear", () => {
    const channels = stereo(sine(48_000, 1, 1_000, -20));

    const nan = computeLoudnessNormalization(channels, 48_000, {
      target: "custom", targetLUFS: Number.NaN, truePeakLimit: Number.NaN,
    });
    expect(Number.isFinite(nan.gainDb)).toBe(true);
    expect(Number.isFinite(nan.gainLinear)).toBe(true);
    expect(nan.gainLinear).toBeGreaterThan(0);

    const lowTarget = normalizeChannelsLoudness(channels, 48_000, {
      target: "custom", targetLUFS: -100, truePeakLimit: -1,
    });
    expect(Math.abs(measureIntegratedLufs(lowTarget.channels, 48_000) - -40)).toBeLessThanOrEqual(0.2);

    const highTarget = normalizeChannelsLoudness(channels, 48_000, {
      target: "custom", targetLUFS: 100, truePeakLimit: 100,
    });
    expect(Math.abs(measureIntegratedLufs(highTarget.channels, 48_000) - -5)).toBeLessThanOrEqual(0.2);
    // truePeakLimit=100 is clamped to 0 dBTP.
    expect(measurePeakDbfs(highTarget.channels)).toBeLessThanOrEqual(0.0001);

    const clampedPeak = normalizeChannelsLoudness(channels, 48_000, {
      target: "custom", targetLUFS: -5, truePeakLimit: -100,
    });
    expect(clampedPeak.measurement.limitedByPeak).toBe(true);
    expect(measurePeakDbfs(clampedPeak.channels)).toBeLessThanOrEqual(Math.pow(10, -12 / 20) + 1e-6);

    const clampedGain = computeLoudnessNormalization(
      channels, 48_000, { target: "custom", targetLUFS: -5, truePeakLimit: 0 }, { maxGainLinear: 2 },
    );
    expect(clampedGain.limitedByPeak).toBe(false);
    expect(clampedGain.gainLinear).toBe(2);
    expect(clampedGain.gainDb).toBeCloseTo(20 * Math.log10(2), 5);
  });
});

describe("native loudness gain resolution", () => {
  it("measures a sampled WAV, clamps to the native max gain, and falls back to 1 on errors", async () => {
    const sampleRate = 16_000;
    const quiet = sine(sampleRate, 1, 1_000, -20);
    const quietWav = encodePcm16Wav([quiet], sampleRate);
    const project = makeProject({
      loudnessSettings: STREAMING,
      tracks: [makeTrack("audio", [makeClip("a", { sourceUri: "file:///a.wav" })])],
    });

    const renderWav = vi.fn(async () => quietWav);
    await expect(resolveLoudnessGain(project, { renderWav })).resolves.toBe(MAX_NATIVE_AUDIO_VOLUME);
    expect(renderWav).toHaveBeenCalledTimes(1);

    const loud = sine(sampleRate, 1, 1_000, -6);
    const loudWav = encodePcm16Wav([loud], sampleRate);
    const loudGain = await resolveLoudnessGain(project, { renderWav: async () => loudWav });
    expect(loudGain).toBeGreaterThan(0);
    expect(loudGain).toBeLessThan(1);

    const noSettings = makeProject({ tracks: project.tracks });
    const unused = vi.fn(async () => quietWav);
    await expect(resolveLoudnessGain(noSettings, { renderWav: unused })).resolves.toBe(1);
    expect(unused).not.toHaveBeenCalled();

    await expect(resolveLoudnessGain(project, { renderWav: async () => { throw new Error("no audio"); } })).resolves.toBe(1);
    await expect(resolveLoudnessGain(project, { renderWav: async () => new Uint8Array(12) })).resolves.toBe(1);
  });

  it("compensates the mono loudness target for native stereo playback", async () => {
    const sampleRate = 16_000;
    const mono = sine(sampleRate, 2, 1_000, 20 * Math.log10(0.25));
    const project = makeProject({ loudnessSettings: STREAMING });
    const gain = await resolveLoudnessGain(project, { renderWav: async () => encodePcm16Wav([mono], sampleRate) });
    const exported = mono.map((sample) => sample * gain);
    expect(Math.abs(measureIntegratedLufs([exported, exported.slice()], sampleRate) - STREAMING.targetLUFS)).toBeLessThanOrEqual(0.2);
  });

  it("matches stereo gain when a mono mixdown only passes the absolute gate in stereo", async () => {
    const sampleRate = 48_000;
    const mono = sine(sampleRate, 1, 1_000, -68);
    const project = makeProject({ loudnessSettings: STREAMING });
    expect(measureIntegratedLufs([mono], sampleRate)).toBe(-Infinity);
    expect(measureIntegratedLufs(stereo(mono), sampleRate)).toBeCloseTo(-68, 1);

    const monoGain = await resolveLoudnessGain(project, { renderWav: async () => encodePcm16Wav([mono], sampleRate) });
    const stereoGain = await resolveLoudnessGain(project, { renderWav: async () => encodePcm16Wav(stereo(mono), sampleRate) });
    expect(stereoGain).toBe(MAX_NATIVE_AUDIO_VOLUME);
    expect(monoGain).toBe(stereoGain);
  });

  it("matches stereo gain when a mono mixdown uses the minimum target of -40 LUFS", async () => {
    const sampleRate = 48_000;
    const mono = sine(sampleRate, 1, 1_000, -20);
    const project = makeProject({ loudnessSettings: { ...STREAMING, target: "custom", targetLUFS: -40 } });

    const monoGain = await resolveLoudnessGain(project, { renderWav: async () => encodePcm16Wav([mono], sampleRate) });
    const stereoGain = await resolveLoudnessGain(project, { renderWav: async () => encodePcm16Wav(stereo(mono), sampleRate) });
    expect(stereoGain).toBeCloseTo(0.1, 2);
    expect(monoGain).toBeCloseTo(stereoGain, 10);
  });

  it("renders the analysis WAV with a byte cap above the 16 MiB STT limit", async () => {
    const render = vi.mocked(renderNativeCaptionWav);
    render.mockResolvedValueOnce(encodePcm16Wav([sine(16_000, 1, 1_000, -20)], 16_000));
    const project = makeProject({ loudnessSettings: STREAMING });
    const gain = await resolveLoudnessGain(project);
    expect(render).toHaveBeenCalledTimes(1);
    expect(render.mock.calls[0][1]?.maxBytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(gain).not.toBe(1);
  });
});

describe("export runner loudness cancellation", () => {
  it("settles E_CANCELLED immediately when cancelled while loudness analysis is pending", async () => {
    let gainCalls = 0;
    const deps = {
      native: {
        export: vi.fn(async (_plan: string, uri: string) => ({ uri, durationSec: 1 })),
        cancel: vi.fn(async () => {}),
        addListener: vi.fn(() => ({ remove: vi.fn() })),
      },
      buildPlan: vi.fn(() => ({ version: 1 }) as RenderPlan),
      resolveLoudnessGain: vi.fn(() => {
        gainCalls++;
        return gainCalls === 1 ? new Promise<number>(() => {}) : 1;
      }),
      requestSavePermission: vi.fn(async () => true),
      newJobId: vi.fn(() => "job-1"),
      newOutputUri: vi.fn(() => "file:///var/cache/out.mp4"),
      sweepStale: vi.fn(async () => {}),
      deleteFile: vi.fn(async (_uri: string) => {}),
      saveToLibrary: vi.fn(async (_uri: string) => "asset://saved/1"),
    } satisfies ExportDeps;
    const runner = createExportRunner(deps);
    const project = makeProject();

    const pending = runner.run(project, exportSettings, () => {});
    const outcome = pending.then(() => "resolved", (error: unknown) => error);
    await vi.waitFor(() => expect(deps.resolveLoudnessGain).toHaveBeenCalledTimes(1));
    expect(runner.isRunning()).toBe(true);
    expect(runner.cancel()).toBe(true);

    const error = await outcome;
    expect(error).toBeInstanceOf(ExportError);
    expect((error as ExportError).code).toBe("E_CANCELLED");
    expect(runner.isRunning()).toBe(false);
    expect(deps.native.export).not.toHaveBeenCalled();

    await expect(runner.run(project, exportSettings, () => {})).resolves.toBe("asset://saved/1");
    expect(deps.resolveLoudnessGain).toHaveBeenCalledTimes(2);
  });
});

describe("buildRenderPlan loudnessGain", () => {
  const project = makeProject({
    tracks: [
      makeTrack("video", [makeClip("video", { volume: 1 })], { volume: 1 }),
      makeTrack("audio", [makeClip("voice", { volume: 0.8 })], { volume: 1 }),
    ],
  });

  const gains = (gainOption?: number) => buildRenderPlan(
    project,
    exportSettings,
    gainOption === undefined ? undefined : { loudnessGain: gainOption },
  ).audioLayers.flatMap((layer) => layer.segments.map((segment) => segment.gain));

  it("scales audio segment gains and clamps to the PlanParser maximum", () => {
    expect(MAX_NATIVE_AUDIO_VOLUME).toBe(2);
    expect(gains()).toEqual([1, 0.8]);
    expect(gains(0.5)).toEqual([0.5, 0.4]);
    expect(gains(4)).toEqual([2, 2]);
    const halfMore = gains(1.5);
    expect(halfMore).toHaveLength(2);
    expect(halfMore[0]).toBeCloseTo(1.5, 10);
    expect(halfMore[1]).toBeCloseTo(1.2, 10);
    expect(gains(4).every((gain) => gain >= 0 && gain <= MAX_NATIVE_AUDIO_VOLUME)).toBe(true);
  });

  it("leaves the plan byte-identical when loudnessGain is omitted or 1", () => {
    const baseline = JSON.stringify(buildRenderPlan(project, exportSettings));
    expect(JSON.stringify(buildRenderPlan(project, exportSettings, { loudnessGain: 1 }))).toBe(baseline);
    expect(JSON.stringify(buildRenderPlan(project, exportSettings, {}))).toBe(baseline);
    expect(JSON.stringify(buildRenderPlan(project, exportSettings, { loudnessGain: 0 }))).toBe(baseline);
    expect(JSON.stringify(buildRenderPlan(project, exportSettings, { loudnessGain: -2 }))).toBe(baseline);
    expect(JSON.stringify(buildRenderPlan(project, exportSettings, { loudnessGain: Number.NaN }))).toBe(baseline);
    expect(JSON.stringify(buildRenderPlan(project, exportSettings, { loudnessGain: Number.POSITIVE_INFINITY }))).toBe(baseline);
  });
});
