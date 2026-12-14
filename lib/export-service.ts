import { File, Paths } from "expo-file-system";
import * as MediaLibrary from "expo-media-library";
import { Platform } from "react-native";
import native from "../modules/native-export";
import { loadAudioWaveform } from "./audio-waveform";
import { createExportRunner } from "./export-runner";
import { buildRenderPlan, planDuckSources } from "./render-plan";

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

const runner = createExportRunner({
  native,
  buildPlan: buildRenderPlan,
  planDuckSources,
  readWaveform: loadAudioWaveform,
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

export const runExport = runner.run;
export const cancelExport = runner.cancel;
