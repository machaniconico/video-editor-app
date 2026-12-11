import type { AudioWaveform } from "./audio-waveform";

const MAX_WAVEFORM_PEAKS = 8_192;

export async function readAudioWaveform(uri: string): Promise<AudioWaveform | null> {
  if (typeof AudioDecoder === "undefined") return null;
  const { ALL_FORMATS, AudioBufferSink, Input, UrlSource } = await import("mediabunny");
  const input = new Input({ source: new UrlSource(uri), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !(await track.canDecode())) return null;

    const duration = await input.getDurationFromMetadata() ?? await input.computeDuration();
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const count = Math.min(MAX_WAVEFORM_PEAKS, Math.max(1, Math.ceil(duration * 20)));
    const peaks = Array<number>(count).fill(0);
    const bucketScale = count / duration;
    const sink = new AudioBufferSink(track);

    // A decoded buffer's timestamp includes container edits and gaps between audio packets.
    // Keep its source-clock position so a late audio entry never appears at the start of a clip.
    for await (const { buffer, timestamp } of sink.buffers(0, duration)) {
      const firstFrame = Math.max(0, Math.ceil(-timestamp * buffer.sampleRate));
      const endFrame = Math.min(buffer.length, Math.ceil((duration - timestamp) * buffer.sampleRate));
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const samples = buffer.getChannelData(channel);
        for (let frame = firstFrame; frame < endFrame; frame++) {
          const time = timestamp + frame / buffer.sampleRate;
          const bucket = Math.min(count - 1, Math.max(0, Math.floor(time * bucketScale)));
          peaks[bucket] = Math.max(peaks[bucket], Math.min(1, Math.abs(samples[frame])));
        }
      }
    }
    return { duration, peaks };
  } finally {
    input.dispose();
  }
}
