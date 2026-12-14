import { audioFadeGain } from "./audio-fx";
import type { AudioDuck, AudioFade, Sec } from "./types";

/** Plan feature of automatic ducking. Kept apart from AUDIO_FEATURES, which stays the two Pro Audio effects. */
export const AUDIO_DUCK_FEATURE = "audio.duck";
/** Most points one audio segment's `duck` may carry. */
export const MAX_DUCK_POINTS = 8192;
export const DUCK_ATTACK_SEC = 0.08;
export const DUCK_RELEASE_SEC = 0.25;
export const DUCK_DEFAULT_AMOUNT = 50;
/** Knots per transition, tried in order until every segment of a clip fits MAX_DUCK_POINTS. */
export const DUCK_STEPS = [8, 4, 2, 1] as const;

export interface DuckRange { start: Sec; end: Sec }
export interface DuckInput { speech: readonly DuckRange[] }
export interface DuckSource { uri: string; start: Sec; end: Sec; sourceIn: Sec; sourceOut: Sec; speed: number; gain: number }

interface DuckSpan extends DuckRange { initial: number; final: number }

function smoothstep(x: number): number {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
}

function requireTime(t: number): void {
  if (typeof t !== "number" || !Number.isFinite(t)) throw new RangeError(`invalid time: ${String(t)}`);
}

/** Duck amount in [0, 100]; anything that is not a finite number becomes the default. -0 becomes +0. */
export function normalizeDuckAmount(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) || 0 : DUCK_DEFAULT_AMOUNT;
}

/** Attenuation depth of a normalized amount. */
export function duckDepth(amount: number): number {
  return 1 - 10 ** (-24 * amount / 2000);
}

/** Valid ranges, sorted by start (stable) and merged when they touch, overlap or sit within 1e-9. Never throws. */
export function normalizeDuckSpeech(raw: unknown): DuckRange[] {
  if (!Array.isArray(raw)) return [];
  const kept: DuckRange[] = [];
  for (const item of raw as unknown[]) {
    if (item === null || typeof item !== "object") continue;
    const { start, end } = item as Record<string, unknown>;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end > start) kept.push({ start, end });
  }
  kept.sort((a, b) => a.start - b.start);
  const merged: DuckRange[] = [];
  for (const { start, end } of kept) {
    const previous = merged[merged.length - 1];
    if (previous && start - previous.end <= 1e-9) previous.end = Math.max(previous.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

function duckSpans(speech: readonly DuckRange[], depth: number): DuckSpan[] {
  const spans: DuckSpan[] = [];
  if (!(depth > 0)) return spans;
  for (const { start, end } of normalizeDuckSpeech(speech)) {
    const previous = spans[spans.length - 1];
    const initial = previous ? previous.final * (1 - smoothstep((start - previous.end) / DUCK_RELEASE_SEC)) : 0;
    const final = initial + (depth - initial) * smoothstep((end - start) / DUCK_ATTACK_SEC);
    spans.push({ start, end, initial, final });
  }
  return spans;
}

// Gain at `t` over precomputed spans: the last span starting at or before `t` decides.
function spansGainAt(spans: readonly DuckSpan[], depth: number, t: number): number {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (spans[middle].start <= t) low = middle + 1;
    else high = middle;
  }
  const span = spans[low - 1];
  if (!span) return 1;
  const attenuation = t < span.end
    ? span.initial + (depth - span.initial) * smoothstep((t - span.start) / DUCK_ATTACK_SEC)
    : span.final * (1 - smoothstep((t - span.end) / DUCK_RELEASE_SEC));
  return 1 - attenuation;
}

/** Ducked gain at plan time `t`, bit-equal to audio-pro's computeDuckingGainAt for finite `t`. */
export function duckGainAt(speech: readonly DuckRange[], amount: number, t: Sec): number {
  requireTime(t);
  const depth = duckDepth(normalizeDuckAmount(amount));
  return spansGainAt(duckSpans(speech, depth), depth, t);
}

/**
 * The envelope over `[from, to]` sampled at `steps` knots per attack and release, as `[t, g]` points.
 * Undefined when it would be all 1.
 */
export function buildDuckPoints(
  speech: readonly DuckRange[], amount: number, from: Sec, to: Sec, steps: number,
): [Sec, number][] | undefined {
  requireTime(from);
  requireTime(to);
  if (typeof steps !== "number" || !Number.isInteger(steps) || steps <= 0) {
    throw new RangeError(`invalid steps: ${String(steps)}`);
  }
  const depth = duckDepth(normalizeDuckAmount(amount));
  const spans = duckSpans(speech, depth);
  if (!(to > from) || !(depth > 0) || spans.length === 0) return undefined;
  const times = [from];
  const take = (u: number) => {
    if (u > from && u < to && u !== times[times.length - 1]) times.push(u);
  };
  spans.forEach((span, index) => {
    for (let k = 0; k <= steps; k++) {
      const u = span.start + (DUCK_ATTACK_SEC * k) / steps;
      if (u < span.end) take(u);
    }
    take(span.end);
    const limit = index + 1 < spans.length ? spans[index + 1].start : Number.POSITIVE_INFINITY;
    for (let k = 1; k <= steps; k++) {
      const u = span.end + (DUCK_RELEASE_SEC * k) / steps;
      if (u < limit) take(u);
    }
  });
  times.push(to);
  const points = times.map((u): [Sec, number] => [u, spansGainAt(spans, depth, u)]);
  return points.every(([, g]) => g === 1) ? undefined : points;
}

/** Piecewise-linear gain of `points` at `t`, held flat outside them and clamped to [0, 1]. */
export function duckPointGain(points: readonly (readonly [number, number])[], t: Sec): number {
  requireTime(t);
  const n = points.length;
  if (n < 2) throw new RangeError(`a duck needs at least 2 points, got ${n}`);
  let g: number;
  if (t <= points[0][0]) {
    g = points[0][1];
  } else if (t >= points[n - 1][0]) {
    g = points[n - 1][1];
  } else {
    // Largest k with t_k <= t; t_0 < t < t_{n-1} keeps it in [0, n - 2].
    let low = 0;
    let high = n - 1;
    while (high - low > 1) {
      const middle = (low + high) >>> 1;
      if (points[middle][0] <= t) low = middle;
      else high = middle;
    }
    const [t0, g0] = points[low];
    const [t1, g1] = points[low + 1];
    const u = (t - t0) / (t1 - t0);
    g = g0 + (g1 - g0) * u;
  }
  return Math.min(1, Math.max(0, g));
}

/**
 * One channel after EQ: frame n at `segmentStart + (firstFrame + n) / sampleRate` is scaled by
 * fade × duck (in that order, in double precision) and rounded to binary32. The input is not changed.
 */
export function audioDuckProcess(
  samples: Float32Array, sampleRate: number, segmentStart: Sec, firstFrame: number,
  duck: AudioDuck | undefined, fade?: AudioFade,
): Float32Array {
  if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || !(sampleRate > 0)) {
    throw new RangeError(`invalid sample rate: ${String(sampleRate)}`);
  }
  const output = samples.slice();
  if (!duck && !fade) return output;
  for (let n = 0; n < output.length; n++) {
    const t = segmentStart + (firstFrame + n) / sampleRate;
    let g: number;
    if (fade && duck) g = audioFadeGain(fade, t) * duckPointGain(duck.points, t);
    else if (fade) g = audioFadeGain(fade, t);
    else g = duck ? duckPointGain(duck.points, t) : 1;
    output[n] = samples[n] * g;
  }
  return output;
}
