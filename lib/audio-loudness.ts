import type { LoudnessSettings } from "./editor-context";

export interface LoudnessMeasurement {
  integratedLufs: number;
  peakDbfs: number;
  gainDb: number;
  gainLinear: number;
  limitedByPeak: boolean;
}

const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 192_000;
const BLOCK_SEC = 0.4;
const HOP_SEC = 0.1;
const ABSOLUTE_GATE_LUFS = -70;
const RELATIVE_GATE_LU = 10;
const LOUDNESS_OFFSET = -0.691;
const MIN_GAIN_DB = -36;
const MAX_GAIN_DB = 24;
const MIN_TARGET_LUFS = -40;
const MAX_TARGET_LUFS = -5;
const MIN_TRUE_PEAK_LIMIT = -12;
const MAX_TRUE_PEAK_LIMIT = 0;
const DEFAULT_TARGET_LUFS = -14;
const DEFAULT_TRUE_PEAK_LIMIT = -1;

interface BiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

// ITU-R BS.1770-4 K-weighting: a high-shelf pre-filter followed by the RLB high-pass.
// The analog prototypes are bilinear-transformed at the supplied sample rate so 16/44.1/48 kHz agree.
function kWeightingStages(sampleRate: number): [BiquadCoefficients, BiquadCoefficients] {
  const shelfF0 = 1681.974450955533;
  const shelfGain = 3.999843853973347;
  const shelfQ = 0.7071752369554196;
  const shelfK = Math.tan(Math.PI * shelfF0 / sampleRate);
  const vh = Math.pow(10, shelfGain / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const shelfA0 = 1 + shelfK / shelfQ + shelfK * shelfK;
  const shelf: BiquadCoefficients = {
    b0: (vh + vb * shelfK / shelfQ + shelfK * shelfK) / shelfA0,
    b1: 2 * (shelfK * shelfK - vh) / shelfA0,
    b2: (vh - vb * shelfK / shelfQ + shelfK * shelfK) / shelfA0,
    a1: 2 * (shelfK * shelfK - 1) / shelfA0,
    a2: (1 - shelfK / shelfQ + shelfK * shelfK) / shelfA0,
  };

  const highPassF0 = 38.13547087602444;
  const highPassQ = 0.5003270373238773;
  const highPassK = Math.tan(Math.PI * highPassF0 / sampleRate);
  const highPassA0 = 1 + highPassK / highPassQ + highPassK * highPassK;
  const highPass: BiquadCoefficients = {
    b0: 1 / highPassA0,
    b1: -2 / highPassA0,
    b2: 1 / highPassA0,
    a1: 2 * (highPassK * highPassK - 1) / highPassA0,
    a2: (1 - highPassK / highPassQ + highPassK * highPassK) / highPassA0,
  };
  return [shelf, highPass];
}

function validateChannels(channels: readonly Float32Array[], sampleRate: number): void {
  if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) ||
    sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw new RangeError("Sample rate must be finite and between 8000 and 192000 Hz.");
  }
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new RangeError("At least one audio channel is required.");
  }
  const frames = channels[0]?.length ?? -1;
  for (const channel of channels) {
    if (!(channel instanceof Float32Array) || channel.length !== frames) {
      throw new RangeError("All audio channels must be Float32Array instances with equal length.");
    }
  }
}

// Sum of the ring's hop energies, oldest first, plus the partial hop that completes the window.
function windowPower(hopSums: readonly number[], oldest: number, headSum: number, windowFrames: number): number {
  let sum = 0;
  for (let offset = 0; offset < hopSums.length; offset++) sum += hopSums[(oldest + offset) % hopSums.length];
  return (sum + headSum) / windowFrames;
}

// K-weights one channel sample by sample and adds its mean square for each gating window into
// blockPowers. Window i starts at i * hopFrames and spans whole hops plus `tailFrames` samples of
// the next one (tailFrames is 0 when the window divides evenly, e.g. 4 x 100 ms at 16/48 kHz).
// Only the filter state and a ring of hop energies are kept; the signal is never copied.
function addChannelBlockPowers(
  channel: Float32Array,
  stages: readonly [BiquadCoefficients, BiquadCoefficients],
  windowFrames: number,
  hopFrames: number,
  blockPowers: number[],
): void {
  const [shelf, highPass] = stages;
  const wholeHops = Math.floor(windowFrames / hopFrames);
  const tailFrames = windowFrames - wholeHops * hopFrames;
  const hopSums = new Array<number>(wholeHops).fill(0);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  let p1 = 0;
  let p2 = 0;
  let q1 = 0;
  let q2 = 0;
  let hopSum = 0;
  let position = 0;
  let hop = 0;
  let block = 0;
  for (let index = 0; index < channel.length; index++) {
    const raw = channel[index];
    const input = Number.isFinite(raw) ? raw : 0;
    const shelfOut = shelf.b0 * input + shelf.b1 * x1 + shelf.b2 * x2 - shelf.a1 * y1 - shelf.a2 * y2;
    x2 = x1;
    x1 = input;
    y2 = y1;
    y1 = shelfOut;
    const filtered = highPass.b0 * shelfOut + highPass.b1 * p1 + highPass.b2 * p2 - highPass.a1 * q1 - highPass.a2 * q2;
    p2 = p1;
    p1 = shelfOut;
    q2 = q1;
    q1 = filtered;

    hopSum += filtered * filtered;
    position++;
    if (position === tailFrames && hop >= wholeHops) {
      blockPowers[block] += windowPower(hopSums, block, hopSum, windowFrames);
      block++;
    }
    if (position === hopFrames) {
      if (wholeHops > 0) hopSums[hop % wholeHops] = hopSum;
      hop++;
      hopSum = 0;
      position = 0;
      if (tailFrames === 0 && hop >= wholeHops) {
        blockPowers[block] += windowPower(hopSums, block, 0, windowFrames);
        block++;
      }
    }
  }
}

function loudnessFromPower(power: number): number {
  if (!(power > 0) || !Number.isFinite(power)) return Number.NEGATIVE_INFINITY;
  return LOUDNESS_OFFSET + 10 * Math.log10(power);
}

export function measureIntegratedLufs(channels: readonly Float32Array[], sampleRate: number): number {
  return measureIntegratedLufsWithGate(channels, sampleRate, ABSOLUTE_GATE_LUFS);
}

function measureIntegratedLufsWithGate(
  channels: readonly Float32Array[],
  sampleRate: number,
  absoluteGateLufs: number,
): number {
  validateChannels(channels, sampleRate);
  const frames = channels[0].length;
  if (frames === 0) return Number.NEGATIVE_INFINITY;
  const stages = kWeightingStages(sampleRate);
  const blockFrames = Math.max(1, Math.round(sampleRate * BLOCK_SEC));
  const hopFrames = Math.max(1, Math.round(sampleRate * HOP_SEC));
  // Short clips have no complete 400 ms gating block; measure the whole buffer instead.
  const isShort = frames < blockFrames;
  const windowFrames = isShort ? frames : blockFrames;
  const blockCount = Math.floor((frames - windowFrames) / hopFrames) + 1;
  const blockPowers = new Array<number>(blockCount).fill(0);
  for (const channel of channels) addChannelBlockPowers(channel, stages, windowFrames, hopFrames, blockPowers);

  if (isShort) {
    const loudness = loudnessFromPower(blockPowers[0]);
    return loudness > absoluteGateLufs ? loudness : Number.NEGATIVE_INFINITY;
  }

  const gatedBlocks = blockPowers.filter((power) => loudnessFromPower(power) > absoluteGateLufs);
  if (gatedBlocks.length === 0) return Number.NEGATIVE_INFINITY;

  const absoluteMeanPower = gatedBlocks.reduce((total, power) => total + power, 0) / gatedBlocks.length;
  const relativeThreshold = loudnessFromPower(absoluteMeanPower) - RELATIVE_GATE_LU;
  let relativeSum = 0;
  let relativeCount = 0;
  for (const power of gatedBlocks) {
    if (loudnessFromPower(power) > relativeThreshold) {
      relativeSum += power;
      relativeCount++;
    }
  }
  if (relativeCount === 0) return Number.NEGATIVE_INFINITY;
  return loudnessFromPower(relativeSum / relativeCount);
}

// ITU-R BS.1770-4 Annex 2 style true-peak: 4x oversampling with a 4-phase polyphase FIR
// (Kaiser-windowed sinc, 12 taps per phase). Tap k of phase p weights x[n + k - TAP_CENTER]
// to estimate the signal at n + p/4; phase 0 is the original sample itself.
const OVERSAMPLE = 4;
const TAPS_PER_PHASE = 12;
const TAP_CENTER = TAPS_PER_PHASE / 2 - 1;
const KAISER_BETA = 6;

function besselI0(value: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 32; k++) {
    term *= (value / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

const TRUE_PEAK_PHASES: readonly Float64Array[] = Array.from({ length: OVERSAMPLE - 1 }, (_, index) => {
  const fraction = (index + 1) / OVERSAMPLE;
  const halfSpan = TAPS_PER_PHASE / 2;
  const taps = new Float64Array(TAPS_PER_PHASE);
  let sum = 0;
  for (let k = 0; k < TAPS_PER_PHASE; k++) {
    const distance = k - TAP_CENTER - fraction;
    const sinc = Math.sin(Math.PI * distance) / (Math.PI * distance);
    const ratio = distance / halfSpan;
    const window = besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - ratio * ratio))) / besselI0(KAISER_BETA);
    taps[k] = sinc * window;
    sum += taps[k];
  }
  // Unity DC gain per phase so a constant signal reads the same at every phase.
  for (let k = 0; k < TAPS_PER_PHASE; k++) taps[k] /= sum;
  return taps;
});

// Samples outside the buffer and non-finite samples read as 0.
function sampleAt(channel: Float32Array, index: number): number {
  if (index < 0 || index >= channel.length) return 0;
  const sample = channel[index];
  return Number.isFinite(sample) ? sample : 0;
}

export function measurePeakDbfs(channels: readonly Float32Array[]): number {
  if (!Array.isArray(channels) || channels.length === 0) return Number.NEGATIVE_INFINITY;
  let peak = 0;
  for (const channel of channels) {
    if (!(channel instanceof Float32Array)) continue;
    if (channel.length === 0) continue;
    // Run past both edges so the reconstruction also covers the ringing just outside the buffer.
    for (let n = TAP_CENTER - TAPS_PER_PHASE; n <= channel.length + TAP_CENTER; n++) {
      const original = Math.abs(sampleAt(channel, n));
      if (original > peak) peak = original;
      const first = n - TAP_CENTER;
      for (const taps of TRUE_PEAK_PHASES) {
        let value = 0;
        for (let k = 0; k < TAPS_PER_PHASE; k++) value += taps[k] * sampleAt(channel, first + k);
        const magnitude = Math.abs(value);
        if (magnitude > peak) peak = magnitude;
      }
    }
  }
  if (!(peak > 0)) return Number.NEGATIVE_INFINITY;
  return 20 * Math.log10(peak);
}

function clampSetting(value: number, minimum: number, maximum: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, value));
}

export function computeLoudnessNormalization(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: LoudnessSettings,
  options: {
    maxGainLinear?: number;
    /** Offset already subtracted from targetLUFS for playback with more channels. */
    loudnessOffsetLu?: number;
  } = {},
): LoudnessMeasurement {
  const requestedOffsetLu = options?.loudnessOffsetLu ?? 0;
  const loudnessOffsetLu = Number.isFinite(requestedOffsetLu) ? requestedOffsetLu : 0;
  const targetLUFS = clampSetting(
    settings?.targetLUFS,
    MIN_TARGET_LUFS - loudnessOffsetLu,
    MAX_TARGET_LUFS - loudnessOffsetLu,
    DEFAULT_TARGET_LUFS - loudnessOffsetLu,
  );
  const truePeakLimit = clampSetting(
    settings?.truePeakLimit, MIN_TRUE_PEAK_LIMIT, MAX_TRUE_PEAK_LIMIT, DEFAULT_TRUE_PEAK_LIMIT,
  );
  const integratedLufs = measureIntegratedLufsWithGate(channels, sampleRate, ABSOLUTE_GATE_LUFS - loudnessOffsetLu);
  const peakDbfs = measurePeakDbfs(channels);
  let gainDb = 0;
  if (Number.isFinite(integratedLufs) && Number.isFinite(peakDbfs)) {
    gainDb = Math.min(MAX_GAIN_DB, Math.max(MIN_GAIN_DB, targetLUFS - integratedLufs));
  }

  // Gated-out audio can still carry an over-limit transient.
  const peakLimitedGainDb = truePeakLimit - peakDbfs;
  const limitedByPeak = Number.isFinite(peakDbfs) && gainDb > peakLimitedGainDb;
  if (limitedByPeak) gainDb = peakLimitedGainDb;

  let gainLinear = Math.pow(10, gainDb / 20);
  const maxGainLinear = options?.maxGainLinear;
  if (typeof maxGainLinear === "number" && Number.isFinite(maxGainLinear)) {
    const clampedMax = Math.max(0, maxGainLinear);
    if (gainLinear > clampedMax) {
      gainLinear = clampedMax;
      gainDb = clampedMax > 0 ? 20 * Math.log10(clampedMax) : Number.NEGATIVE_INFINITY;
    }
  }

  return {
    integratedLufs,
    peakDbfs,
    gainDb,
    gainLinear,
    limitedByPeak,
  };
}

export function normalizeChannelsLoudness(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: LoudnessSettings,
): { channels: Float32Array[]; measurement: LoudnessMeasurement } {
  const measurement = computeLoudnessNormalization(channels, sampleRate, settings);
  const { gainLinear } = measurement;
  const normalized = channels.map((channel) => {
    const output = new Float32Array(channel.length);
    for (let index = 0; index < channel.length; index++) {
      const sample = channel[index];
      const finite = Number.isFinite(sample) ? sample : 0;
      const scaled = finite * gainLinear;
      output[index] = scaled > 1 ? 1 : scaled < -1 ? -1 : scaled;
    }
    return output;
  });
  return { channels: normalized, measurement };
}
