import type NativeExport from "../modules/native-export";
import { MAX_CAPTION_AUDIO_BYTES } from "../shared/caption-transcription";
import type { TimeRange } from "./audio-analysis";
import { clampAudioEq, detectSpeechIntervals, processClipAudioChannels } from "./audio-pro";
import { encodePcm16Wav, parseWavHeader, pcm16WavByteLength } from "./audio-wav";
import type { VideoProject } from "./editor-context";
import { interchangeTracks, type ClipAudioEffects, type InterchangeClip } from "./interchange-timeline";
import { WhisperCaptionError } from "./whisper-captions";

type ExtractAudioWav = NonNullable<NonNullable<typeof NativeExport>["extractAudioWav"]>;
type NativeCaptionAudioOptions = {
  sampleRate?: number;
  maxBytes?: number;
  extractAudioWav?: ExtractAudioWav;
  readFileBytes?: (uri: string) => Promise<Uint8Array> | Uint8Array;
  deleteFile?: (uri: string) => Promise<void> | void;
  tempUri?: () => string;
};

// Native raw extraction is capped at 32 MiB; stay well under it per call.
export const MAX_EXTRACT_CHUNK_SEC = 600;
const MAX_NATIVE_RAW_BYTES = 16 * 1024 * 1024;

let lastTempId = 0;

// Speech of one foreground clip in timeline seconds, using the export path's 20 ms peak buckets.
function speechOnTimeline(samples: Float32Array, firstFrame: number, sampleRate: number, volume: number): TimeRange[] {
  if (!samples.length) return [];
  const bucketFrames = Math.max(1, Math.round(sampleRate * 0.02));
  const buckets = Math.ceil(samples.length / bucketFrames);
  const peaks = Array<number>(buckets).fill(0);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    const bucket = Math.floor(index * buckets / samples.length);
    if (Number.isFinite(sample)) peaks[bucket] = Math.min(1, Math.max(peaks[bucket], Math.abs(sample) * volume));
  }
  return detectSpeechIntervals({ duration: samples.length / sampleRate, peaks })
    .map(({ start, end }) => ({ start: start + firstFrame / sampleRate, end: end + firstFrame / sampleRate }));
}

export async function renderNativeCaptionWav(
  project: VideoProject,
  {
    sampleRate = 16_000, maxBytes = MAX_CAPTION_AUDIO_BYTES,
    extractAudioWav, readFileBytes, deleteFile, tempUri,
  }: NativeCaptionAudioOptions = {},
): Promise<Uint8Array> {
  pcm16WavByteLength(1, 1, sampleRate);
  const effects = new WeakMap<InterchangeClip, ClipAudioEffects>();
  const tracks = interchangeTracks(project, sampleRate, effects);
  const primaryEnd = tracks.find(({ type }) => type === "video")?.clips.at(-1);
  const limit = primaryEnd ? primaryEnd.offset + primaryEnd.length : Infinity;
  let frameCount = primaryEnd ? limit : 0;
  const clips = tracks.flatMap(({ type, clips }) => clips.flatMap((clip) => {
    const length = Math.min(clip.length, limit - clip.offset);
    if (!clip.audio || length <= 0) return [];
    frameCount = Math.max(frameCount, clip.offset + length);
    return [{ clip, length, embedded: type === "video" }];
  }));
  if (!clips.length || frameCount <= 0) throw new WhisperCaptionError("NO_AUDIO");
  if (44 + frameCount * 2 > maxBytes) throw new WhisperCaptionError("FILE_TOO_LARGE");
  pcm16WavByteLength(1, frameCount, sampleRate);

  if (!extractAudioWav) {
    const { default: native } = await import("../modules/native-export");
    extractAudioWav = native?.extractAudioWav?.bind(native);
  }
  if (!extractAudioWav) throw new WhisperCaptionError("TRANSCRIPTION_FAILED");

  if (!readFileBytes || !deleteFile || !tempUri) {
    const { File, Paths } = await import("expo-file-system");
    readFileBytes ??= (uri) => new File(uri).bytes();
    deleteFile ??= (uri) => {
      const file = new File(uri);
      if (file.exists) file.delete();
    };
    tempUri ??= () => {
      lastTempId = Math.max(Date.now(), lastTempId + 1);
      return new File(Paths.cache, `caption_audio_${lastTempId}.wav`).uri;
    };
  }

  const mix = new Float32Array(frameCount);
  const speech: TimeRange[] = [];
  const ducked: { clip: InterchangeClip; first: number; faded: Float32Array; duckAmount: number | undefined }[] = [];
  const chunkFrames = Math.min(MAX_EXTRACT_CHUNK_SEC * sampleRate, MAX_NATIVE_RAW_BYTES / 2);
  for (const { clip, length, embedded } of clips) {
    const sourceFrames = Math.min(clip.sourceOut - clip.sourceIn, length * clip.speed);
    const start = clip.reversed ? clip.sourceOut - sourceFrames : clip.sourceIn;
    const end = start + sourceFrames;
    const timeline = new Float32Array(length);
    let low = Infinity;
    let high = -1;
    // Each chunk covers source-order positions [a, b) of the clip's playback; one extra frame keeps interpolation exact.
    for (let a = 0; a < sourceFrames; a += chunkFrames) {
      const b = Math.min(sourceFrames, a + chunkFrames);
      const chunkStart = clip.reversed ? Math.max(start, end - b - 1) : start + a;
      const chunkEnd = clip.reversed ? end - a : Math.min(end, start + b + 1);
      const firstFrame = Math.max(0, Math.ceil(a / clip.speed) - 1);
      const lastFrame = Math.min(length - 1, Math.ceil(b / clip.speed));
      const outputUri = tempUri();
      try {
        let bytes: Uint8Array;
        try {
          await extractAudioWav(clip.uri, chunkStart / sampleRate, chunkEnd / sampleRate, sampleRate, outputUri);
          bytes = await readFileBytes(outputUri);
        } catch (error) {
          // Like the Web renderer, a video without an embedded audio track can still have BGM or voice-over.
          if (embedded && error && typeof error === "object" && "code" in error && error.code === "E_NO_AUDIO") {
            low = Math.min(low, Math.ceil(a / clip.speed));
            high = Math.max(high, Math.min(length - 1, Math.ceil(b / clip.speed) - 1));
            continue;
          }
          throw error;
        }
        const header = parseWavHeader(bytes);
        if (!header || header.channels !== 1 || header.sampleRate !== sampleRate) {
          throw new WhisperCaptionError("TRANSCRIPTION_FAILED");
        }
        const pcm = new DataView(bytes.buffer, bytes.byteOffset + 44, bytes.byteLength - 44);
        // Maps a playback position to a frame of this chunk's WAV, or -1 when the source ran out.
        const fileFrame = (position: number) => {
          const exact = clip.reversed ? end - 1 - position - chunkStart : position + start - chunkStart;
          // start/end can be fractional (speed-limited clips); PCM byte offsets must land on whole frames.
          const index = Math.round(exact);
          return index >= 0 && index < header.frameCount ? index : -1;
        };
        const sampleAt = (index: number) => {
          const value = pcm.getInt16(index * 2, true);
          return value / (value < 0 ? 0x8000 : 0x7fff);
        };
        for (let frame = firstFrame; frame <= lastFrame; frame++) {
          const position = frame * clip.speed;
          const before = Math.floor(position);
          if (before < a || before >= b) continue;
          const index = fileFrame(before);
          if (index < 0) continue;
          const first = sampleAt(index);
          const fraction = position - before;
          const next = fraction > 0 ? fileFrame(before + 1) : -1;
          timeline[frame] = next >= 0 ? first + (sampleAt(next) - first) * fraction : first;
          low = Math.min(low, frame);
          high = Math.max(high, frame);
        }
      } finally {
        try {
          await deleteFile(outputUri);
        } catch {
          // A file may not have been created or may already have been removed.
        }
      }
    }
    if (high < low) continue;
    const { audioEq, audioFadeIn = 0, audioFadeOut = 0, autoDuck, autoDuckAmount } = effects.get(clip) ?? {};
    const samples = timeline.subarray(low, high + 1);
    // Same chain as the Web export path (EQ -> fades); ducking is applied below once all speech is known.
    const eq = clampAudioEq(audioEq);
    const faded = eq.lowDb || eq.midDb || eq.highDb || audioFadeIn > 0 || audioFadeOut > 0
      ? processClipAudioChannels([samples], sampleRate, { eq, fadeInSec: audioFadeIn, fadeOutSec: audioFadeOut })[0]
      : samples;
    const first = clip.offset + low;
    if (autoDuck === true) {
      ducked.push({ clip, first, faded, duckAmount: autoDuckAmount });
      continue;
    }
    // Like the Web path, speech is detected on the unprocessed clip audio.
    speech.push(...speechOnTimeline(samples, first, sampleRate, clip.volume));
    for (let frame = 0; frame < faded.length; frame++) mix[first + frame] += faded[frame] * clip.volume;
  }
  // Same envelope as the export path: foreground (non-ducking) clips make speech that ducks the autoDuck clips.
  for (const { clip, first, faded, duckAmount } of ducked) {
    const shifted = speech.map(({ start, end }) => ({ start: start - first / sampleRate, end: end - first / sampleRate }));
    const [samples] = processClipAudioChannels([faded], sampleRate, {
      ducking: { duckAmount, speechIntervals: shifted },
    });
    for (let frame = 0; frame < samples.length; frame++) mix[first + frame] += samples[frame] * clip.volume;
  }
  const bytes = encodePcm16Wav([mix], sampleRate);
  if (!bytes.subarray(44).some((byte) => byte !== 0)) throw new WhisperCaptionError("NO_AUDIO");
  return bytes;
}
