import type { AudioEq, AudioFade, AudioSegment, Sec } from "./types";

/** Plan features of the per-clip Pro Audio effects, in `requires` order. */
export const AUDIO_FEATURES = ["audio.eq", "audio.fade"] as const;
export const AUDIO_EQ_FREQUENCIES = { low: 200, mid: 1000, high: 6000 } as const;
export const AUDIO_EQ_MAX_DB = 12;
export type AudioEqBand = "low" | "mid" | "high";
/** Filter memory of one channel: (z1, z2) for low, mid and high, in that order. */
export interface AudioEqState { z: Float64Array }

const BANDS: readonly AudioEqBand[] = ["low", "mid", "high"];
export const FLOAT_MAX = 3.4028234663852886e38;

function bandDb(value: unknown): number {
  const db = typeof value === "number" && !Number.isNaN(value) ? value : 0;
  // `|| 0` turns -0 into +0.
  return Math.min(AUDIO_EQ_MAX_DB, Math.max(-AUDIO_EQ_MAX_DB, db)) || 0;
}

function fadeSeconds(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) || 0 : 0;
}

/** Canonical EQ of a clip, or undefined when nothing would change. Never throws. */
export function normalizeAudioEq(raw: unknown): AudioEq | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const bands = raw as Record<string, unknown>;
  const lowDb = bandDb(bands.lowDb);
  const midDb = bandDb(bands.midDb);
  const highDb = bandDb(bands.highDb);
  if (lowDb === 0 && midDb === 0 && highDb === 0) return undefined;
  return { lowDb, midDb, highDb };
}

/** Fade window over `[start, end)` in plan seconds, shrunk like `applyClipFades` when the fades overlap. */
export function normalizeAudioFade(fadeIn: unknown, fadeOut: unknown, start: Sec, end: Sec): AudioFade | undefined {
  let a = fadeSeconds(fadeIn);
  let b = fadeSeconds(fadeOut);
  const length = end - start;
  if (!(Number.isFinite(length) && length > 0) || (a === 0 && b === 0)) return undefined;
  const longest = Math.max(a, b);
  const total = a / longest + b / longest;
  if (longest > length / total) {
    a = (a / longest / total) * length;
    b = (b / longest / total) * length;
  }
  return { start, end, inSec: a, outSec: b };
}

function isBand(band: unknown): band is AudioEqBand {
  return band === "low" || band === "mid" || band === "high";
}

/** RBJ cookbook coefficients `[b0, b1, b2, a0, a1, a2]`: shelves with S = 1, peaking with Q = 1. */
export function audioEqCoefficients(
  band: AudioEqBand, sampleRate: number, db: number,
): [number, number, number, number, number, number] {
  if (!isBand(band)) throw new RangeError(`unknown EQ band: ${String(band)}`);
  if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || !(sampleRate > 0)) {
    throw new RangeError(`invalid sample rate: ${String(sampleRate)}`);
  }
  if (typeof db !== "number" || !Number.isFinite(db)) throw new RangeError(`invalid gain: ${String(db)}`);
  const angle = 2 * Math.PI * Math.min(AUDIO_EQ_FREQUENCIES[band] / sampleRate, 0.449);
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

export function createAudioEqState(): AudioEqState {
  return { z: new Float64Array(6) };
}

/**
 * One channel through low → mid → high (transposed direct form II). Bands at 0 dB are skipped and keep their state.
 * Each band's output is rounded to binary32 before the next band. The input is not changed.
 */
export function audioEqProcess(
  samples: Float32Array, sampleRate: number, eq: AudioEq, state: AudioEqState = createAudioEqState(),
): Float32Array<ArrayBuffer> {
  const output = samples.slice();
  if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || !(sampleRate > 0)) return output;
  const dbs = [bandDb(eq.lowDb), bandDb(eq.midDb), bandDb(eq.highDb)];
  const z = state.z;
  for (let band = 0; band < BANDS.length; band++) {
    const db = dbs[band];
    if (db === 0) continue;
    const [b0, b1, b2, a0, a1, a2] = audioEqCoefficients(BANDS[band], sampleRate, db);
    const feed0 = b0 / a0;
    const feed1 = b1 / a0;
    const feed2 = b2 / a0;
    const feedback1 = a1 / a0;
    const feedback2 = a2 / a0;
    let z1 = z[band * 2];
    let z2 = z[band * 2 + 1];
    for (let index = 0; index < output.length; index++) {
      const value = output[index];
      const x = Number.isFinite(value) ? value : 0;
      const y = feed0 * x + z1;
      z1 = feed1 * x - feedback1 * y + z2;
      z2 = feed2 * x - feedback2 * y;
      output[index] = Math.min(FLOAT_MAX, Math.max(-FLOAT_MAX, y));
    }
    z[band * 2] = z1;
    z[band * 2 + 1] = z2;
  }
  return output;
}

function requireTime(t: number): void {
  if (typeof t !== "number" || !Number.isFinite(t)) throw new RangeError(`invalid time: ${String(t)}`);
}

/** Linear fade gain at plan time `t`: 0 outside the window, 1 between the knees. */
export function audioFadeGain(fade: AudioFade, t: Sec): number {
  requireTime(t);
  const gIn = fade.inSec > 0 ? (t - fade.start) / fade.inSec : 1;
  const gOut = fade.outSec > 0 ? (fade.end - t) / fade.outSec : 1;
  const g = Math.min(1, gIn, gOut);
  return g > 0 ? g : 0;
}

/** `[from, to)` split at the knees strictly inside it, each piece a linear ramp between its end gains. */
export function audioFadeRamps(
  fade: AudioFade, from: Sec, to: Sec,
): { start: Sec; end: Sec; startGain: number; endGain: number }[] {
  requireTime(from);
  requireTime(to);
  if (from >= to) return [];
  const points = [from];
  const knees: number[] = [];
  const inKnee = fade.start + fade.inSec;
  const outKnee = fade.end - fade.outSec;
  if (fade.inSec > 0) knees.push(inKnee);
  if (fade.outSec > 0) knees.push(outKnee);
  knees.sort((a, b) => a - b);
  for (const knee of knees) {
    if (knee > from && knee < to && knee !== points[points.length - 1]) points.push(knee);
  }
  points.push(to);
  // Gain at a ramp endpoint, judged against the knees themselves: once `t` reaches a knee the
  // ramp it closes is done, even if `knee - start` (or `end - knee`) rounds a ULP off `inSec`.
  const clamp01 = (g: number): number => (g > 0 ? (g < 1 ? g : 1) : 0);
  const gainAt = (t: number): number => {
    const gIn = fade.inSec > 0 && t < inKnee ? clamp01((t - fade.start) / fade.inSec) : 1;
    const gOut = fade.outSec > 0 && t > outKnee ? clamp01((fade.end - t) / fade.outSec) : 1;
    return Math.min(gIn, gOut);
  };
  const ramps: { start: Sec; end: Sec; startGain: number; endGain: number }[] = [];
  for (let index = 0; index + 1 < points.length; index++) {
    const start = points[index];
    const end = points[index + 1];
    ramps.push({ start, end, startGain: gainAt(start), endGain: gainAt(end) });
  }
  return ramps;
}

/** Whether `current` keeps the EQ state of `previous` on the same layer: same EQ, no gap. */
export function audioEqContinues(
  previous: Pick<AudioSegment, "end" | "eq"> | undefined, current: Pick<AudioSegment, "start" | "eq">,
): boolean {
  const before = previous?.eq;
  const after = current.eq;
  if (!previous || !before || !after) return false;
  return before.lowDb === after.lowDb && before.midDb === after.midDb && before.highDb === after.highDb &&
    previous.end === current.start;
}

/** Full-scale sample to 16-bit PCM: round half up, saturate, non-finite to 0. */
export function audioPcm16(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const rounded = Math.floor(value * 32768 + 0.5);
  return Math.min(32767, Math.max(-32768, rounded)) || 0;
}
