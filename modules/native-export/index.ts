import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import type { NativeExportModule } from "../../lib/export-runner";

import type { FrameNativeModule } from "../../lib/preview/paused-frame";
import type { NativePreviewEvent, RealtimePreviewNative } from "../../lib/preview/realtime-preview";

/** Realtime preview surface of the module (SPEC realtime-gpu-preview-3a §6). Older builds lack all of it. */
export interface PreviewNativeModule extends Partial<RealtimePreviewNative> {
  previewDebugStats?(): Promise<{ sessions: number; players: number; builds: number; scratch: number }>;
  addListener(name: "onPreviewEvent", listener: (event: NativePreviewEvent) => void): { remove(): void };
}

export interface ProxyNative extends Pick<
  NativeExportModule,
  "cancel" | "addListener"
> {
  proxyVersion?: number;
  transcodeProxy?(
    sourceUri: string,
    outputUri: string,
    maxResolution: number,
    quality: string,
    jobId: string,
  ): Promise<{
    uri: string;
    width: number;
    height: number;
    sizeBytes: number;
    durationSec: number;
  }>;
}

type NativeModule = ProxyNative & NativeExportModule & Partial<FrameNativeModule> & PreviewNativeModule & {
  extractAudioWav?(
    uri: string, startSec: number, endSec: number, sampleRate: number, outputUri: string,
  ): Promise<{ sampleRate: number; channels: number; durationSec: number; bytes: number }>;
};

const native: NativeModule | null =
  Platform.OS === "android" || Platform.OS === "ios" ? requireOptionalNativeModule<NativeModule>("NativeExport") : null;

export default native;

/** Subscribes to `onPreviewEvent`. Without the native module it is a no-op. */
export function addPreviewEventListener(listener: (event: NativePreviewEvent) => void): () => void {
  if (!native || typeof native.addListener !== "function") return () => {};
  const subscription = native.addListener("onPreviewEvent", listener);
  return () => subscription.remove();
}
