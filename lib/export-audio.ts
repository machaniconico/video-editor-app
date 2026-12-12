import { AudioServiceError } from "./audio-service";
import { encodePcm16Wav, pcm16WavByteLength } from "./audio-wav";
import type { VideoProject } from "./editor-context";
import { downloadExportBlob, exportFilename } from "./export-interchange";
import { interchangeTracks as buildInterchangeTimeline } from "./interchange-timeline";

type AudioClip = {
  uri: string;
  offset: number;
  duration: number;
  sourceIn: number;
  sourceOut: number;
  volume: number;
  reversed: boolean;
  embedded: boolean;
};

const NO_AUDIO = "書き出せる音声がありません。ミュートや音量設定を確認してください。";
const WAV_TYPE = "audio/wav";
const CHANNELS = 2;

async function loadAudio(context: AudioContext, uri: string, embedded: boolean): Promise<AudioBuffer | null> {
  const response = await fetch(uri);
  if (!response.ok) throw new Error("Unable to fetch the audio source");
  const bytes = await response.arrayBuffer();
  try {
    // The decoder takes ownership of its input. Keep the video bytes for a track check on failure.
    return await context.decodeAudioData(embedded ? bytes.slice(0) : bytes);
  } catch (error) {
    if (!embedded) throw error;
    const { ALL_FORMATS, BufferSource, Input } = await import("mediabunny");
    const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(bytes) });
    try {
      if ((await input.getPrimaryAudioTrack()) === null) return null;
    } finally {
      input.dispose();
    }
    throw error;
  }
}

export async function exportAudioOnly(
  project: VideoProject,
  options?: { sampleRate?: number },
): Promise<{ filename: string; bytes: Uint8Array; durationSec: number }> {
  const sampleRate = options?.sampleRate ?? 48000;
  pcm16WavByteLength(CHANNELS, 1, sampleRate);
  // The interchange timeline takes a timebase. Use samples rather than video frames for WAV.
  const tracks = buildInterchangeTimeline(project, sampleRate);
  const primaryEnd = tracks.find((track) => track.type === "video")?.clips.at(-1);
  const limit = primaryEnd ? primaryEnd.offset + primaryEnd.length : Infinity;
  let frameCount = primaryEnd ? limit : 0;
  const clips = tracks.flatMap((track) => track.clips.flatMap((clip): AudioClip[] => {
    const length = Math.min(clip.length, limit - clip.offset);
    if (!clip.audio || length <= 0) return [];
    if (Math.abs(clip.speed - 1) > 1e-6) {
      throw new AudioServiceError(
        "E_INVALID_INPUT",
        "音声のみ書き出しは現在 1.0 倍速のクリップのみ対応しています。速度を 1.0x に戻してお試しください。",
      );
    }
    frameCount = Math.max(frameCount, clip.offset + length);
    return [{
      uri: clip.uri,
      offset: clip.offset / sampleRate,
      duration: length / sampleRate,
      sourceIn: clip.sourceIn / sampleRate,
      sourceOut: clip.sourceOut / sampleRate,
      volume: clip.volume,
      reversed: clip.reversed,
      embedded: track.type === "video",
    }];
  }));
  if (clips.length === 0) throw new AudioServiceError("E_INVALID_INPUT", NO_AUDIO);
  try {
    pcm16WavByteLength(CHANNELS, frameCount, sampleRate);
  } catch (error) {
    if (error instanceof RangeError) throw new AudioServiceError("E_INVALID_INPUT", error.message);
    throw error;
  }
  const filename = exportFilename(project.title, "wav");

  if (typeof OfflineAudioContext !== "function" || typeof AudioContext !== "function" || typeof fetch !== "function") {
    throw new AudioServiceError("E_UNAVAILABLE", "この環境の音声のみ書き出しは Web 版でご利用いただけます。");
  }

  const render = new OfflineAudioContext(CHANNELS, frameCount, sampleRate);
  const decoder = new AudioContext({ sampleRate });
  // If a URI is also used as standalone audio, a missing audio track is an asset error.
  const standaloneUris = new Set(clips.filter((clip) => !clip.embedded).map((clip) => clip.uri));
  const decoded = new Map<string, AudioBuffer | null>();
  const reversed = new Map<string, AudioBuffer>();
  let scheduled = false;
  try {
    for (const clip of clips) {
      if (!decoded.has(clip.uri)) {
        decoded.set(clip.uri, await loadAudio(decoder, clip.uri, !standaloneUris.has(clip.uri)));
      }
      let buffer = decoded.get(clip.uri);
      if (!buffer) continue;
      const sourceDuration = Math.min(clip.duration, clip.sourceOut - clip.sourceIn);
      const missingStart = clip.reversed ? Math.max(0, clip.sourceOut - buffer.duration) : 0;
      const sourceOffset = clip.reversed ? Math.max(0, buffer.duration - clip.sourceOut) : clip.sourceIn;
      const playableDuration = Math.min(sourceDuration - missingStart, buffer.duration - sourceOffset);
      if (playableDuration <= 0) continue;

      if (clip.reversed) {
        let reverseBuffer = reversed.get(clip.uri);
        if (!reverseBuffer) {
          reverseBuffer = render.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
          for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
            reverseBuffer.getChannelData(channel).set(buffer.getChannelData(channel));
            reverseBuffer.getChannelData(channel).reverse();
          }
          reversed.set(clip.uri, reverseBuffer);
        }
        buffer = reverseBuffer;
      }
      const source = render.createBufferSource();
      source.buffer = buffer;
      const gain = render.createGain();
      gain.gain.value = clip.volume;
      source.connect(gain);
      gain.connect(render.destination);
      source.start(clip.offset + missingStart, sourceOffset, playableDuration);
      scheduled = true;
    }
  } finally {
    await decoder.close().catch(() => {});
  }

  if (!scheduled) throw new AudioServiceError("E_INVALID_INPUT", NO_AUDIO);
  const mix = await render.startRendering();
  const bytes = encodePcm16Wav([mix.getChannelData(0), mix.getChannelData(1)], mix.sampleRate);
  downloadExportBlob(filename, bytes, WAV_TYPE);
  return { filename, bytes, durationSec: mix.length / mix.sampleRate };
}
