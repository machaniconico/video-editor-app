import { FLOAT_MAX } from "./audio-fx";

export const AUDIO_PAN_FEATURE = "audio.pan";

export function audioPanGains(pan: number): [number, number] {
  if (!Number.isFinite(pan) || Math.abs(pan) > 1) throw new RangeError("Invalid stereo pan");
  return [Math.sqrt(1 - pan), Math.sqrt(1 + pan)];
}

export function audioPanProcess(samples: Float32Array, pan: number): Float32Array {
  if (samples.length % 2) throw new RangeError("Expected complete stereo frames");
  const gains = audioPanGains(pan);
  return samples.map((sample, index) => {
    const value = Number.isFinite(sample) ? sample * gains[index % 2] : 0;
    return Math.fround(Math.min(FLOAT_MAX, Math.max(-FLOAT_MAX, value))) || 0;
  });
}
