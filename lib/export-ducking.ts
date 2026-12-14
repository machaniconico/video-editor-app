import { detectSpeechIntervals } from "./audio-pro";
import type { AudioWaveform } from "./audio-waveform";
import { normalizeDuckSpeech, type DuckRange, type DuckSource } from "./render-plan/audio-duck";

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Speech of one source in plan seconds: its waveform peaks scaled by the source gain, detected over the
 * source range with the default thresholds, mapped onto the timeline. Never throws.
 */
export function duckSpeechFromWaveform(source: DuckSource, waveform: AudioWaveform | null | undefined): DuckRange[] {
  if (!positiveFinite(source.gain) || !positiveFinite(source.speed)) return [];
  if (!waveform || !Array.isArray(waveform.peaks)) return [];
  // Judge the raw peaks first: scaling would hide a peak above 1 that marks the waveform as malformed.
  if (waveform.peaks.some((peak) => typeof peak !== "number" || !Number.isFinite(peak) || peak < 0 || peak > 1)) return [];
  const scaled: AudioWaveform = {
    duration: waveform.duration,
    peaks: waveform.peaks.map((peak) => Math.min(1, peak * source.gain)),
  };
  const found = detectSpeechIntervals(scaled, { range: { start: source.sourceIn, end: source.sourceOut } });
  const speech: DuckRange[] = [];
  for (const { start: a, end: b } of found) {
    const start = Math.max(source.start, source.start + (a - source.sourceIn) / source.speed);
    const end = Math.min(source.end, source.start + (b - source.sourceIn) / source.speed);
    if (end > start) speech.push({ start, end });
  }
  return speech;
}

/**
 * Speech of every audible source, read one URI at a time in first-seen order, each URI once.
 * A waveform that fails to load counts as silence. Stops early when cancelled. Never rejects.
 */
export async function resolveDuckingSpeechIntervals(
  sources: readonly DuckSource[],
  readWaveform: (uri: string) => Promise<AudioWaveform | null>,
  options?: { isCancelled?: () => boolean },
): Promise<DuckRange[]> {
  const audible = sources.filter((source) => source.gain > 0);
  const uris = [...new Set(audible.map((source) => source.uri))];
  const found: DuckRange[] = [];
  for (const uri of uris) {
    if (options?.isCancelled?.()) break;
    let waveform: AudioWaveform | null;
    try {
      waveform = await readWaveform(uri);
    } catch {
      waveform = null;
    }
    for (const source of audible) {
      if (source.uri === uri) found.push(...duckSpeechFromWaveform(source, waveform));
    }
  }
  return normalizeDuckSpeech(found);
}
