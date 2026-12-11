import { readAudioWaveform } from "./audio-waveform-source";

export interface AudioWaveform {
  duration: number;
  peaks: readonly number[];
}

const MAX_CACHED_SOURCES = 32;
const cache = new Map<string, AudioWaveform>();
const pending = new Map<string, Promise<AudioWaveform | null>>();
let queue: Promise<void> = Promise.resolve();

export function getWaveformBars(
  waveform: AudioWaveform,
  trimStart: number,
  trimEnd: number,
  count: number,
): number[] {
  if (
    !Number.isFinite(trimStart) || !Number.isFinite(trimEnd) ||
    trimEnd <= trimStart || !Number.isSafeInteger(count) || count <= 0 ||
    waveform.duration <= 0 || waveform.peaks.length === 0
  ) return [];

  const bucketScale = waveform.peaks.length / waveform.duration;
  const span = (trimEnd - trimStart) / count;
  return Array.from({ length: count }, (_, index) => {
    const first = Math.max(0, Math.floor((trimStart + span * index) * bucketScale));
    const last = Math.min(waveform.peaks.length, Math.ceil((trimStart + span * (index + 1)) * bucketScale));
    let peak = 0;
    for (let bucket = first; bucket < last; bucket++) {
      peak = Math.max(peak, waveform.peaks[bucket]);
    }
    return peak;
  });
}

export function loadAudioWaveform(uri: string): Promise<AudioWaveform | null> {
  if (!uri.trim()) return Promise.resolve(null);
  const cached = cache.get(uri);
  if (cached) {
    cache.delete(uri);
    cache.set(uri, cached);
    return Promise.resolve(cached);
  }

  const existing = pending.get(uri);
  if (existing) return existing;

  // Decode one source at a time. Multiple trims or copies of a URI share the same work.
  const job = queue.then(async () => {
    try {
      const waveform = await readAudioWaveform(uri);
      if (!waveform || !Number.isFinite(waveform.duration) || waveform.duration <= 0 ||
        waveform.peaks.length === 0 ||
        !waveform.peaks.every((peak) => Number.isFinite(peak) && peak >= 0 && peak <= 1)
      ) return null;

      cache.set(uri, waveform);
      while (cache.size > MAX_CACHED_SOURCES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return waveform;
    } catch {
      return null;
    } finally {
      pending.delete(uri);
    }
  });
  pending.set(uri, job);
  queue = job.then(() => {});
  return job;
}
