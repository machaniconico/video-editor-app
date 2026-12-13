import { detectSilenceIntervals, type TimeRange } from "./audio-analysis";
import type { AudioWaveform } from "./audio-waveform";

export interface AudioEqSettings {
  lowDb: number;
  midDb: number;
  highDb: number;
}

export const DEFAULT_AUDIO_EQ: Readonly<AudioEqSettings> = { lowDb: 0, midDb: 0, highDb: 0 };
export const AUDIO_EQ_PRESETS = {
  flat: DEFAULT_AUDIO_EQ,
  voice: { lowDb: -4, midDb: 4, highDb: 2 },
  "bass-boost": { lowDb: 6, midDb: 0, highDb: 0 },
  bright: { lowDb: -2, midDb: 0, highDb: 6 },
} as const satisfies Record<string, AudioEqSettings>;

export const DEFAULT_DUCK_AMOUNT = 50;

export interface SpeechDetectOptions {
  threshold?: number;
  minSpeechDuration?: number;
  mergeGap?: number;
  range?: TimeRange;
}

export interface DuckingOptions {
  duckAmount?: number;
  attackSec?: number;
  releaseSec?: number;
}

export interface ClipAudioProcessingOptions {
  eq?: AudioEqSettings;
  fadeInSec?: number;
  fadeOutSec?: number;
  fadeCurve?: "linear" | "equal-power";
  ducking?: DuckingOptions & { speechIntervals: readonly TimeRange[] };
  normalization?: { targetDb?: number; peakLimitDb?: number };
}

function finite(value: number | undefined, fallback = 0): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function validRate(rate: number): boolean {
  return Number.isFinite(rate) && rate > 0;
}

function validRange({ start, end }: TimeRange): boolean {
  return Number.isFinite(start) && Number.isFinite(end) && end > start;
}

function mergeRanges(ranges: readonly TimeRange[], gap: number): TimeRange[] {
  const merged: TimeRange[] = [];
  for (const { start, end } of ranges.filter(validRange).sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && start - previous.end <= gap + 1e-9) previous.end = Math.max(previous.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

/** Detects speech candidates from above-threshold waveform buckets. */
export function detectSpeechIntervals(waveform: AudioWaveform, options: SpeechDetectOptions = {}): TimeRange[] {
  if (!waveform || !Number.isFinite(waveform.duration) || waveform.duration <= 0 ||
    !Array.isArray(waveform.peaks) || !waveform.peaks.length ||
    waveform.peaks.some((peak) => !Number.isFinite(peak) || peak < 0 || peak > 1)) return [];
  if (options.range && !validRange(options.range)) return [];
  const start = Math.max(0, options.range?.start ?? 0);
  const end = Math.min(waveform.duration, options.range?.end ?? waveform.duration);
  if (end <= start) return [];

  const speech: TimeRange[] = [];
  let cursor = start;
  for (const quiet of detectSilenceIntervals(waveform, {
    threshold: options.threshold, range: { start, end }, minSilenceDuration: 0, padding: 0,
  })) {
    if (quiet.start > cursor) speech.push({ start: cursor, end: quiet.start });
    cursor = quiet.end;
  }
  if (cursor < end) speech.push({ start: cursor, end });
  const minimum = Math.max(0, finite(options.minSpeechDuration, 0.12));
  return mergeRanges(speech, Math.max(0, finite(options.mergeGap, 0.15)))
    .filter(({ start, end }) => end - start + 1e-9 >= minimum);
}

function smoothstep(progress: number): number {
  const x = clamp(progress, 0, 1);
  return x * x * (3 - 2 * x);
}

function buildDuckingEnvelope(speechIntervals: readonly TimeRange[], options: DuckingOptions) {
  const depth = 1 - 10 ** (-24 * clamp(finite(options.duckAmount, DEFAULT_DUCK_AMOUNT), 0, 100) / 2000);
  const attack = Math.max(0.001, finite(options.attackSec, 0.08));
  const release = Math.max(0.001, finite(options.releaseSec, 0.25));
  const spans: (TimeRange & { initial: number; final: number })[] = [];
  if (depth > 0) {
    for (const { start, end } of mergeRanges(speechIntervals, 0)) {
      const previous = spans.at(-1);
      const initial = previous ? previous.final * (1 - smoothstep((start - previous.end) / release)) : 0;
      const final = initial + (depth - initial) * smoothstep((end - start) / attack);
      spans.push({ start, end, initial, final });
    }
  }

  // Queries are made at ascending times during PCM processing.
  let index = -1;
  return (time: number) => {
    while (index + 1 < spans.length && spans[index + 1].start <= time) index++;
    const span = spans[index];
    if (!span) return 1;
    const attenuation = time < span.end
      ? span.initial + (depth - span.initial) * smoothstep((time - span.start) / attack)
      : span.final * (1 - smoothstep((time - span.end) / release));
    return 1 - attenuation;
  };
}

export function computeDuckingGainAt(
  timeSec: number, speechIntervals: readonly TimeRange[], options: DuckingOptions = {},
): number {
  if (!Number.isFinite(timeSec)) return 1;
  return buildDuckingEnvelope(speechIntervals, options)(timeSec);
}

export function applyDuckingEnvelope(
  samples: Float32Array, sampleRate: number, speechIntervals: readonly TimeRange[], options: DuckingOptions = {},
): Float32Array<ArrayBuffer> {
  if (!validRate(sampleRate) || !samples.length) return samples.map((sample) => finite(sample));
  const gainAt = buildDuckingEnvelope(speechIntervals, options);
  return samples.map((sample, index) => finite(sample) * gainAt(index / sampleRate));
}

export function applyClipFades(
  samples: Float32Array, sampleRate: number, fadeInSec: number, fadeOutSec: number,
  curve: "linear" | "equal-power" = "linear",
): Float32Array<ArrayBuffer> {
  let fadeIn = Math.max(0, finite(fadeInSec));
  let fadeOut = Math.max(0, finite(fadeOutSec));
  if (!validRate(sampleRate) || !samples.length || (!fadeIn && !fadeOut)) return samples.map((sample) => finite(sample));

  const last = samples.length - 1;
  if (!last) return new Float32Array(1);
  // Use the first and last sample as endpoints so both audible edges reach zero.
  const duration = last / sampleRate;
  const longest = Math.max(fadeIn, fadeOut);
  const total = fadeIn / longest + fadeOut / longest;
  if (longest > duration / total) {
    fadeIn = (fadeIn / longest / total) * duration;
    fadeOut = (fadeOut / longest / total) * duration;
  }
  return samples.map((sample, index) => {
    const progress = Math.min(1, fadeIn ? index / sampleRate / fadeIn : 1,
      fadeOut ? (last - index) / sampleRate / fadeOut : 1);
    const gain = curve === "equal-power" ? Math.sin(progress * Math.PI / 2) : progress;
    return finite(sample) * gain;
  });
}

export function clampAudioEq(eq: AudioEqSettings = DEFAULT_AUDIO_EQ): AudioEqSettings {
  const band = (db: number) => clamp(typeof db === "number" && !Number.isNaN(db) ? db : 0, -12, 12);
  return { lowDb: band(eq.lowDb), midDb: band(eq.midDb), highDb: band(eq.highDb) };
}

type Biquad = readonly [b0: number, b1: number, b2: number, a0: number, a1: number, a2: number];

function coefficients(band: "low" | "mid" | "high", sampleRate: number, frequency: number, db: number): Biquad {
  // RBJ Audio EQ Cookbook, Q = 1 for peaking and S = 1 for shelves.
  const angle = 2 * Math.PI * Math.min(frequency / sampleRate, 0.449);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const a = 10 ** (db / 40);
  if (band === "mid") {
    const alpha = sin / 2;
    return [1 + alpha * a, -2 * cos, 1 - alpha * a, 1 + alpha / a, -2 * cos, 1 - alpha / a];
  }

  const plus = a + 1;
  const minus = a - 1;
  const beta = Math.sqrt(2 * a) * sin;
  if (band === "low") {
    return [
      a * (plus - minus * cos + beta), 2 * a * (minus - plus * cos), a * (plus - minus * cos - beta),
      plus + minus * cos + beta, -2 * (minus + plus * cos), plus + minus * cos - beta,
    ];
  }
  return [
    a * (plus + minus * cos + beta), -2 * a * (minus + plus * cos), a * (plus + minus * cos - beta),
    plus - minus * cos + beta, 2 * (minus - plus * cos), plus - minus * cos - beta,
  ];
}

function filterBiquad(samples: Float32Array, [b0, b1, b2, a0, a1, a2]: Biquad): void {
  const feed0 = b0 / a0;
  const feed1 = b1 / a0;
  const feed2 = b2 / a0;
  const feedback1 = a1 / a0;
  const feedback2 = a2 / a0;
  let z1 = 0;
  let z2 = 0;
  for (let index = 0; index < samples.length; index++) {
    const x = finite(samples[index]);
    const y = feed0 * x + z1;
    z1 = feed1 * x - feedback1 * y + z2;
    z2 = feed2 * x - feedback2 * y;
    // Keep headroom for mixing while preventing overflow on malformed PCM.
    samples[index] = clamp(y, -3.4028234663852886e38, 3.4028234663852886e38);
  }
}

export function applyThreeBandEq(samples: Float32Array, sampleRate: number, eq: AudioEqSettings): Float32Array<ArrayBuffer> {
  const { lowDb, midDb, highDb } = clampAudioEq(eq);
  const output = samples.slice();
  if (!validRate(sampleRate)) return output;
  if (lowDb) filterBiquad(output, coefficients("low", sampleRate, 200, lowDb));
  if (midDb) filterBiquad(output, coefficients("mid", sampleRate, 1000, midDb));
  if (highDb) filterBiquad(output, coefficients("high", sampleRate, 6000, highDb));
  return output;
}

function measure(channels: readonly Float32Array[]) {
  let sumSquares = 0;
  let peak = 0;
  let length = 0;
  for (const samples of channels) {
    length += samples.length;
    for (let index = 0; index < samples.length; index++) {
      const sample = finite(samples[index]);
      sumSquares += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
  }
  return { rms: length ? Math.sqrt(sumSquares / length) : 0, peak };
}

export function measureRmsDb(samples: Float32Array): number {
  return 20 * Math.log10(measure([samples]).rms);
}

function normalizeChannels(channels: readonly Float32Array[], targetDb: number, peakLimitDb: number) {
  const { rms, peak } = measure(channels);
  const target = 10 ** (clamp(finite(targetDb, -14), -120, 0) / 20);
  const ceiling = 10 ** (clamp(finite(peakLimitDb, -1), -120, 0) / 20);
  // Leave silence and noise below -90 dBFS alone, except for the peak ceiling.
  const gain = rms < 10 ** (-90 / 20)
    ? Math.min(1, ceiling / peak)
    : Math.min(target / rms, ceiling / peak);
  return channels.map((samples) => samples.map((sample) => finite(sample) * gain));
}

export function normalizeLoudness(samples: Float32Array, targetDb = -14, peakLimitDb = -1): Float32Array<ArrayBuffer> {
  return normalizeChannels([samples], targetDb, peakLimitDb)[0];
}

export function processClipAudioChannels(
  channels: Float32Array[], sampleRate: number, options: ClipAudioProcessingOptions = {},
): Float32Array<ArrayBuffer>[] {
  const { eq, fadeInSec = 0, fadeOutSec = 0, fadeCurve, ducking, normalization } = options;
  const gainAt = ducking && validRate(sampleRate) ? buildDuckingEnvelope(ducking.speechIntervals, ducking) : null;
  const gains = gainAt && new Float32Array(Math.max(0, ...channels.map((channel) => channel.length)));
  if (gains && gainAt) {
    for (let index = 0; index < gains.length; index++) gains[index] = gainAt(index / sampleRate);
  }
  const processed = channels.map((channel) => {
    const equalized = eq ? applyThreeBandEq(channel, sampleRate, eq) : channel;
    const faded = applyClipFades(equalized, sampleRate, fadeInSec, fadeOutSec, fadeCurve);
    if (gains) {
      for (let index = 0; index < faded.length; index++) faded[index] *= gains[index];
    }
    return faded;
  });
  return normalization
    ? normalizeChannels(processed, normalization.targetDb ?? -14, normalization.peakLimitDb ?? -1)
    : processed;
}
