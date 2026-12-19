import { AudioServiceError } from "./audio-service";
import { normalizeChannelsLoudness } from "./audio-loudness";
import { clampAudioEq, detectSpeechIntervals, processClipAudioChannels } from "./audio-pro";
import type { TimeRange } from "./audio-analysis";
import { encodePcm16Wav, pcm16WavByteLength } from "./audio-wav";
import type { VideoProject } from "./editor-context";
import { downloadExportBlob, exportFilename } from "./export-interchange";
import { interchangeTracks as buildInterchangeTimeline, type ClipAudioEffects, type InterchangeClip } from "./interchange-timeline";

type AudioClip = {
  uri: string;
  offset: number;
  duration: number;
  sourceIn: number;
  sourceOut: number;
  volume: number;
  speed: number;
  reversed: boolean;
  embedded: boolean;
  effects?: ClipAudioEffects;
};

type PlayableClip = {
  clip: AudioClip;
  buffer: AudioBuffer;
  when: number;
  sourceOffset: number;
  duration: number;
};

const NO_AUDIO = "書き出せる音声がありません。ミュートや音量設定を確認してください。";
const WAV_TYPE = "audio/wav";
export class AudioRenderError extends AudioServiceError {
  constructor(readonly reason: "NO_AUDIO" | "FILE_TOO_LARGE", message: string) {
    super("E_INVALID_INPUT", message);
  }
}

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

function playableChannels({ buffer, sourceOffset, duration }: PlayableClip): Float32Array[] {
  const start = Math.round(sourceOffset * buffer.sampleRate);
  const end = start + Math.round(duration * buffer.sampleRate);
  return Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
    buffer.getChannelData(channel).subarray(start, end));
}

function speechOnTimeline(playable: PlayableClip): TimeRange[] {
  const channels = playableChannels(playable);
  const frames = channels[0]?.length ?? 0;
  if (!frames) return [];
  const rate = playable.buffer.sampleRate;
  const buckets = Math.ceil(frames / Math.max(1, Math.round(rate * 0.02)));
  const peaks = Array<number>(buckets).fill(0);
  for (const channel of channels) {
    for (let index = 0; index < frames; index++) {
      const sample = channel[index];
      const bucket = Math.floor(index * buckets / frames);
      if (Number.isFinite(sample)) {
        peaks[bucket] = Math.min(1, Math.max(peaks[bucket], Math.abs(sample) * playable.clip.volume));
      }
    }
  }
  return detectSpeechIntervals({ duration: frames / rate, peaks })
    .map(({ start, end }) => ({ start: start / playable.clip.speed + playable.when, end: end / playable.clip.speed + playable.when }));
}

function scheduleClip(render: OfflineAudioContext, playable: PlayableClip, speech: readonly TimeRange[] = []): boolean {
  const { clip, when, duration } = playable;
  let { buffer, sourceOffset } = playable;
  const { audioEq, audioFadeIn = 0, audioFadeOut = 0, autoDuck, autoDuckAmount } = clip.effects ?? {};
  const eq = clampAudioEq(audioEq);
  if (eq.lowDb || eq.midDb || eq.highDb || audioFadeIn > 0 || audioFadeOut > 0 || autoDuck === true) {
    const channels = processClipAudioChannels(playableChannels(playable), buffer.sampleRate, {
      eq,
      fadeInSec: audioFadeIn * clip.speed,
      fadeOutSec: audioFadeOut * clip.speed,
      ducking: autoDuck === true ? {
        duckAmount: autoDuckAmount,
        speechIntervals: speech.map(({ start, end }) => ({ start: (start - when) * clip.speed, end: (end - when) * clip.speed })),
      } : undefined,
    });
    const frames = channels[0]?.length ?? 0;
    if (!frames) return false;
    buffer = render.createBuffer(channels.length, frames, buffer.sampleRate);
    channels.forEach((samples, channel) => buffer.copyToChannel(samples, channel));
    sourceOffset = 0;
  }
  const source = render.createBufferSource();
  source.buffer = buffer;
  if (clip.speed !== 1) source.playbackRate.value = clip.speed;
  const gain = render.createGain();
  gain.gain.value = clip.volume;
  source.connect(gain);
  gain.connect(render.destination);
  source.start(when, sourceOffset, duration);
  return true;
}

export async function renderProjectWav(
  project: VideoProject,
  {
    sampleRate = 48000, channels = 2, maxBytes, allowSpeedChanges = false, applyLoudness = true,
  }: {
    sampleRate?: number;
    channels?: 1 | 2;
    maxBytes?: number;
    allowSpeedChanges?: boolean;
    /** Applies `project.loudnessSettings` when present. Pass false for analysis copies such as STT. */
    applyLoudness?: boolean;
  } = {},
): Promise<{ bytes: Uint8Array<ArrayBuffer>; durationSec: number }> {
  pcm16WavByteLength(channels, 1, sampleRate);
  // The interchange timeline takes a timebase. Use samples rather than video frames for WAV.
  const audioEffects = new WeakMap<InterchangeClip, ClipAudioEffects>();
  // Interchange resolves linked sound and filters disabled clips. An entire lane can become empty.
  const tracks = buildInterchangeTimeline(project, sampleRate, audioEffects);
  const primaryEnd = tracks.find((track) => track.type === "video" && track.clips.length > 0)?.clips.at(-1);
  const limit = primaryEnd ? primaryEnd.offset + primaryEnd.length : Infinity;
  let frameCount = primaryEnd ? limit : 0;
  const clips = tracks.flatMap((track) => track.clips.flatMap((clip): AudioClip[] => {
    const length = Math.min(clip.length, limit - clip.offset);
    if (!clip.audio || length <= 0) return [];
    if (!allowSpeedChanges && Math.abs(clip.speed - 1) > 1e-6) {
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
      speed: clip.speed,
      reversed: clip.reversed,
      embedded: track.type === "video",
      effects: audioEffects.get(clip),
    }];
  }));
  if (clips.length === 0) throw new AudioRenderError("NO_AUDIO", NO_AUDIO);
  if (maxBytes !== undefined && 44 + frameCount * channels * 2 > maxBytes) {
    throw new AudioRenderError("FILE_TOO_LARGE", "音声サイズが上限を超えています。");
  }
  try {
    pcm16WavByteLength(channels, frameCount, sampleRate);
  } catch (error) {
    if (error instanceof RangeError) throw new AudioServiceError("E_INVALID_INPUT", error.message);
    throw error;
  }

  if (typeof OfflineAudioContext !== "function" || typeof AudioContext !== "function" || typeof fetch !== "function") {
    throw new AudioServiceError("E_UNAVAILABLE", "この環境の音声のみ書き出しは Web 版でご利用いただけます。");
  }

  const render = new OfflineAudioContext(channels, frameCount, sampleRate);
  const decoder = new AudioContext({ sampleRate });
  // If a URI is also used as standalone audio, a missing audio track is an asset error.
  const standaloneUris = new Set(clips.filter((clip) => !clip.embedded).map((clip) => clip.uri));
  const decoded = new Map<string, AudioBuffer | null>();
  const reversed = new Map<string, AudioBuffer>();
  const needsSpeech = clips.some(({ effects }) => effects?.autoDuck === true);
  const playable: PlayableClip[] = [];
  let scheduled = false;
  try {
    for (const clip of clips) {
      if (!decoded.has(clip.uri)) {
        decoded.set(clip.uri, await loadAudio(decoder, clip.uri, !standaloneUris.has(clip.uri)));
      }
      let buffer = decoded.get(clip.uri);
      if (!buffer) continue;
      const sourceDuration = Math.min(clip.duration * clip.speed, clip.sourceOut - clip.sourceIn);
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
      const next = { clip, buffer, when: clip.offset + missingStart / clip.speed, sourceOffset, duration: playableDuration };
      if (needsSpeech) playable.push(next);
      else scheduled = scheduleClip(render, next) || scheduled;
    }
  } finally {
    await decoder.close().catch(() => {});
  }

  if (needsSpeech) {
    const speech = playable.filter(({ clip }) => clip.effects?.autoDuck !== true).flatMap(speechOnTimeline);
    for (const clip of playable) scheduled = scheduleClip(render, clip, speech) || scheduled;
  }
  if (!scheduled) throw new AudioRenderError("NO_AUDIO", NO_AUDIO);
  const mix = await render.startRendering();
  const renderedChannels = Array.from({ length: channels }, (_, channel) => mix.getChannelData(channel));
  const outputChannels = applyLoudness !== false && project.loudnessSettings
    ? normalizeChannelsLoudness(renderedChannels, mix.sampleRate, project.loudnessSettings).channels
    : renderedChannels;
  const bytes = encodePcm16Wav(outputChannels, mix.sampleRate);
  return { bytes, durationSec: mix.length / mix.sampleRate };
}

export async function exportAudioOnly(
  project: VideoProject,
  options?: { sampleRate?: number; applyLoudness?: boolean },
): Promise<{ filename: string; bytes: Uint8Array; durationSec: number }> {
  const result = await renderProjectWav(project, options);
  const filename = exportFilename(project.title, "wav");
  downloadExportBlob(filename, result.bytes, WAV_TYPE);
  return { filename, ...result };
}
