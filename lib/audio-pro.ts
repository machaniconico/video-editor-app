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
  podcast: { lowDb: -6, midDb: 4, highDb: 3 },
  "de-rumble": { lowDb: -10, midDb: 2, highDb: 0 },
  "de-hiss": { lowDb: 0, midDb: 2, highDb: -8 },
} as const satisfies Record<string, AudioEqSettings>;

export const DEFAULT_DUCK_AMOUNT = 50;

/** Noise reduction is EQ shaping, so it reaches every export path that reads `audioEq`. */
export const AUDIO_NOISE_REDUCTION_PROFILES = [
  { id: "none", label: "なし", eq: DEFAULT_AUDIO_EQ },
  { id: "light", label: "軽い", eq: { lowDb: -4, midDb: 1, highDb: -2 } },
  { id: "medium", label: "中", eq: { lowDb: -8, midDb: 2, highDb: -4 } },
  { id: "strong", label: "強い", eq: { lowDb: -12, midDb: 3, highDb: -6 } },
] as const;

export interface AudioFinishingPatch {
  audioEq?: AudioEqSettings;
  audioFadeIn?: number;
  audioFadeOut?: number;
  autoDuck?: boolean;
  autoDuckAmount?: number;
}

/** One-tap recipes. Each call returns a fresh patch so clips never share preset objects. */
export const AUDIO_FINISHING_PRESETS = [
  {
    id: "narration",
    label: "ナレーション",
    createPatch: (): AudioFinishingPatch => ({
      audioEq: { ...AUDIO_EQ_PRESETS.podcast }, audioFadeIn: 0.5, audioFadeOut: 0.5, autoDuck: false,
    }),
  },
  {
    id: "bgm-duck",
    label: "BGMダッキング",
    createPatch: (): AudioFinishingPatch => ({
      audioEq: { lowDb: -2, midDb: -2, highDb: 0 }, audioFadeIn: 1, audioFadeOut: 1.5,
      autoDuck: true, autoDuckAmount: 50,
    }),
  },
  {
    id: "outdoor-clean",
    label: "環境音カット",
    createPatch: (): AudioFinishingPatch => ({
      audioEq: { ...AUDIO_EQ_PRESETS["de-rumble"] }, audioFadeIn: 0.5, audioFadeOut: 0.5, autoDuck: false,
    }),
  },
  {
    id: "reset",
    label: "リセット",
    createPatch: (): AudioFinishingPatch => ({
      audioEq: { ...DEFAULT_AUDIO_EQ }, audioFadeIn: 0, audioFadeOut: 0,
      autoDuck: false, autoDuckAmount: DEFAULT_DUCK_AMOUNT,
    }),
  },
] as const;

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
  // Same shape rule as normalizeAudioEq: null, primitives and arrays are a flat EQ.
  if (!eq || typeof eq !== "object" || Array.isArray(eq)) return { ...DEFAULT_AUDIO_EQ };
  const band = (db: number) => clamp(typeof db === "number" && !Number.isNaN(db) ? db : 0, -12, 12);
  return { lowDb: band(eq.lowDb), midDb: band(eq.midDb), highDb: band(eq.highDb) };
}

/** The EQ that the curve and every export path apply, so a match never contradicts what is heard. */
function effectiveAudioEq(eq: AudioEqSettings | undefined): AudioEqSettings {
  return clampAudioEq(eq);
}

function sameEq(a: AudioEqSettings, b: AudioEqSettings): boolean {
  return a.lowDb === b.lowDb && a.midDb === b.midDb && a.highDb === b.highDb;
}

export function matchNoiseReductionProfile(
  eq: AudioEqSettings | undefined,
): (typeof AUDIO_NOISE_REDUCTION_PROFILES)[number]["id"] | null {
  const current = effectiveAudioEq(eq);
  return AUDIO_NOISE_REDUCTION_PROFILES.find((profile) => sameEq(current, profile.eq))?.id ?? null;
}

/** The finishing preset whose every patched field equals the clip's effective setting. */
export function matchAudioFinishingPreset(
  settings: AudioFinishingPatch,
): (typeof AUDIO_FINISHING_PRESETS)[number]["id"] | null {
  const eq = effectiveAudioEq(settings.audioEq);
  const fadeIn = Math.max(0, finite(settings.audioFadeIn));
  const fadeOut = Math.max(0, finite(settings.audioFadeOut));
  const duckAmount = clamp(finite(settings.autoDuckAmount, DEFAULT_DUCK_AMOUNT), 0, 100);
  return AUDIO_FINISHING_PRESETS.find(({ createPatch }) => {
    const patch = createPatch();
    return sameEq(eq, effectiveAudioEq(patch.audioEq)) &&
      fadeIn === patch.audioFadeIn &&
      fadeOut === patch.audioFadeOut &&
      (settings.autoDuck === true) === patch.autoDuck &&
      (patch.autoDuckAmount === undefined || duckAmount === patch.autoDuckAmount);
  })?.id ?? null;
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

export const AUDIO_EQ_BAND_HZ = { low: 200, mid: 1000, high: 6000 } as const;

/** Filters for the non-flat bands, shared by PCM processing and the response curve. */
function eqBiquads(eq: AudioEqSettings | undefined, sampleRate: number): Biquad[] {
  const { lowDb, midDb, highDb } = clampAudioEq(eq);
  return ([["low", lowDb], ["mid", midDb], ["high", highDb]] as const)
    .filter(([, db]) => db !== 0)
    .map(([band, db]) => coefficients(band, sampleRate, AUDIO_EQ_BAND_HZ[band], db));
}

export function applyThreeBandEq(samples: Float32Array, sampleRate: number, eq: AudioEqSettings): Float32Array<ArrayBuffer> {
  const output = samples.slice();
  if (!validRate(sampleRate)) return output;
  for (const biquad of eqBiquads(eq, sampleRate)) filterBiquad(output, biquad);
  return output;
}

function magnitude([b0, b1, b2, a0, a1, a2]: Biquad, omega: number): number {
  const at = (c0: number, c1: number, c2: number) => Math.hypot(
    c0 + c1 * Math.cos(omega) + c2 * Math.cos(2 * omega),
    c1 * Math.sin(omega) + c2 * Math.sin(2 * omega),
  );
  return at(b0, b1, b2) / at(a0, a1, a2);
}

/** Combined response of the three filters in dB, limited to ±24 so it is always plottable. */
export function evaluateEqResponseDb(
  eq: AudioEqSettings | undefined, frequencyHz: number, sampleRate = 48000,
): number {
  if (!validRate(frequencyHz) || !validRate(sampleRate)) return 0;
  const omega = 2 * Math.PI * Math.min(frequencyHz / sampleRate, 0.5);
  const db = eqBiquads(eq, sampleRate).reduce((sum, biquad) => sum + 20 * Math.log10(magnitude(biquad, omega)), 0);
  return Number.isNaN(db) ? 0 : clamp(db, -24, 24);
}

const EQ_CURVE_MIN_HZ = 50;
const EQ_CURVE_MAX_HZ = 16000;

/** Position on the curve's log axis, from 0 (50 Hz and below, or invalid) to 1 (16 kHz and above). */
export function eqFrequencyToNormX(frequencyHz: number): number {
  if (!validRate(frequencyHz)) return 0;
  return clamp(Math.log(frequencyHz / EQ_CURVE_MIN_HZ) / Math.log(EQ_CURVE_MAX_HZ / EQ_CURVE_MIN_HZ), 0, 1);
}

export function sampleEqCurve(
  eq: AudioEqSettings | undefined, count = 25,
): { freqHz: number; normX: number; db: number }[] {
  const size = Math.floor(clamp(finite(count, 25), 2, 128));
  return Array.from({ length: size }, (_, index) => {
    const normX = index / (size - 1);
    const freqHz = EQ_CURVE_MIN_HZ * (EQ_CURVE_MAX_HZ / EQ_CURVE_MIN_HZ) ** normX;
    return { freqHz, normX, db: evaluateEqResponseDb(eq, freqHz) };
  });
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
