import { File, Paths } from "expo-file-system";
import * as MediaLibrary from "expo-media-library";
import { Platform } from "react-native";
import native from "../modules/native-export";
import type NativeExport from "../modules/native-export";
import { computeLoudnessNormalization } from "./audio-loudness";
import { loadAudioWaveform } from "./audio-waveform";
import { parseWavHeader } from "./audio-wav";
import type { VideoProject } from "./editor-context";
import { guardExportWithProxyPause, proxyExportControl } from "./proxy-transcode-service";
import { createExportRunner, ExportError } from "./export-runner";
import { renderNativeCaptionWav } from "./native-caption-audio";
import { buildRenderPlan, MAX_NATIVE_AUDIO_VOLUME, planDuckSources } from "./render-plan";

export interface ExportSettings {
  quality: "uhd" | "high" | "medium" | "low";
  fps: 24 | 30 | 60;
  codec: "h264" | "h265";
  previewWidth?: number;
  /** Output width in pixels. The height follows the project ratio; absent means the `quality` preset size. */
  customWidth?: number;
}

export type ExportProgress = {
  phase: "preparing" | "encoding" | "saving";
  progress: number;
  message: string;
};

const staleExportName = /^export_\d+(\.partial)?\.mp4$/;
let lastTimestamp = 0;

// Mobile loudness analysis renders 16 kHz mono PCM16 via renderNativeCaptionWav (the existing
// extractAudioWav contract). 32 MiB is ~17.5 min, which bounds memory use on mobile Hermes.
const LOUDNESS_ANALYSIS_MAX_BYTES = 32 * 1024 * 1024;

type ExtractAudioWav = NonNullable<NonNullable<typeof NativeExport>["extractAudioWav"]>;

export interface ResolveLoudnessGainOptions {
  /** Injectable sampler (WAV bytes) for tests or alternate native audio extraction. */
  renderWav?: (project: VideoProject) => Promise<Uint8Array>;
  extractAudioWav?: ExtractAudioWav;
  readFileBytes?: (uri: string) => Promise<Uint8Array> | Uint8Array;
  deleteFile?: (uri: string) => Promise<void> | void;
  tempUri?: () => string;
}

function decodePcm16WavChannels(bytes: Uint8Array): { channels: Float32Array[]; sampleRate: number } | null {
  const header = parseWavHeader(bytes);
  if (!header) return null;
  const { channels: channelCount, frameCount, sampleRate } = header;
  const view = new DataView(bytes.buffer, bytes.byteOffset + 44, frameCount * channelCount * 2);
  const channels = Array.from({ length: channelCount }, () => new Float32Array(frameCount));
  for (let frame = 0; frame < frameCount; frame++) {
    for (let channel = 0; channel < channelCount; channel++) {
      const value = view.getInt16((frame * channelCount + channel) * 2, true);
      channels[channel][frame] = value / (value < 0 ? 0x8000 : 0x7fff);
    }
  }
  return { channels, sampleRate };
}

/**
 * Computes the linear loudness gain for the native MP4 export. Native audio extraction is used
 * when available; any failure (no audio, unsupported environment, bad WAV) falls back to 1 so
 * loudness analysis can never fail an export.
 */
export async function resolveLoudnessGain(
  project: VideoProject,
  options: ResolveLoudnessGainOptions = {},
): Promise<number> {
  const settings = project.loudnessSettings;
  if (!settings) return 1;
  try {
    const wav = options.renderWav
      ? await options.renderWav(project)
      : await renderNativeCaptionWav(project, {
          extractAudioWav: options.extractAudioWav,
          readFileBytes: options.readFileBytes,
          deleteFile: options.deleteFile,
          tempUri: options.tempUri,
          // Loudness analysis needs the whole timeline, not the STT upload cap (16 MiB ≈ 524 s at 16 kHz).
          maxBytes: LOUDNESS_ANALYSIS_MAX_BYTES,
        });
    const decoded = decodePcm16WavChannels(wav);
    if (!decoded) return 1;
    // Native stereo playback doubles the power of a mono mixdown.
    const loudnessOffsetLu = decoded.channels.length === 1 ? 10 * Math.LOG10E * Math.LN2 : 0;
    const measurementSettings = loudnessOffsetLu === 0 || !Number.isFinite(settings.targetLUFS)
      ? settings
      : { ...settings, targetLUFS: settings.targetLUFS - loudnessOffsetLu };
    const measurement = computeLoudnessNormalization(decoded.channels, decoded.sampleRate, measurementSettings, {
      maxGainLinear: MAX_NATIVE_AUDIO_VOLUME,
      loudnessOffsetLu,
    });
    return Number.isFinite(measurement.gainLinear) && measurement.gainLinear > 0 ? measurement.gainLinear : 1;
  } catch {
    return 1;
  }
}

const runner = createExportRunner({
  native,
  buildPlan: buildRenderPlan,
  planDuckSources,
  readWaveform: loadAudioWaveform,
  resolveLoudnessGain,
  async requestSavePermission() {
    return (await MediaLibrary.requestPermissionsAsync(Platform.OS !== "ios")).granted;
  },
  newJobId: () => `export-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  newOutputUri() {
    lastTimestamp = Math.max(Date.now(), lastTimestamp + 1);
    return new File(Paths.cache, `export_${lastTimestamp}.mp4`).uri;
  },
  async sweepStale() {
    for (const entry of Paths.cache.list()) {
      if (entry instanceof File && staleExportName.test(entry.name)) {
        try {
          entry.delete();
        } catch {
          // Continue sweeping the other temporary exports.
        }
      }
    }
  },
  async deleteFile(uri) {
    const file = new File(uri);
    if (file.exists) file.delete();
  },
  async saveToLibrary(uri) {
    const asset = await MediaLibrary.createAssetAsync(uri);
    try {
      const album = await MediaLibrary.getAlbumAsync("VideoEdit Pro");
      if (album) {
        await MediaLibrary.addAssetsToAlbumAsync([asset], album, false);
      } else {
        await MediaLibrary.createAlbumAsync("VideoEdit Pro", asset, false);
      }
    } catch {
      // The asset is already saved to the library.
      return asset.uri;
    }
    // On Android, moving the asset to an album can change its file URI.
    try {
      return (await MediaLibrary.getAssetInfoAsync(asset)).uri || asset.uri;
    } catch {
      return asset.uri;
    }
  },
});

export const { run: runExport, cancel: cancelExport } = guardExportWithProxyPause(
  proxyExportControl, runner.run, runner.cancel, () => new ExportError("E_CANCELLED"),
);
