import { File, Paths } from "expo-file-system";
import native from "../../modules/native-export";
import { BLUR_FEATURE, buildRenderPlan, omitReverse } from "../render-plan";
import { createPausedFramePreview, type FrameNativeModule } from "./paused-frame";
import { serializeFrameNative } from "./serial-frame-native";

const frameName = /^preview_frame_\d+\.png$/;
let lastTimestamp = 0;
let sweep: Promise<void> | undefined;
// One queue for every preview in this JS runtime: the native renderer rejects overlapping frames (E_BUSY).
const frameNative = serializeFrameNative(native as FrameNativeModule | null);

export function createEditorPausedFramePreview() {
  // Version and method availability are checked by the controller, including older builds.
  return createPausedFramePreview({
    native: frameNative,
    buildPlan: (project, settings, opts) => buildRenderPlan(project, settings, { omit: omitReverse([...opts.omit, BLUR_FEATURE]) }),
    newRequestId: () => `preview-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    newOutputUri() {
      lastTimestamp = Math.max(Date.now(), lastTimestamp + 1);
      return new File(Paths.cache, `preview_frame_${lastTimestamp}.png`).uri;
    },
    async deleteFile(uri) {
      const file = new File(uri);
      if (file.exists) file.delete();
    },
    sweepStale() {
      // Multiple mounts in the same JS runtime share one initial sweep.
      return sweep ??= Promise.resolve().then(() => {
        if (!native) return;
        for (const entry of Paths.cache.list()) {
          if (entry instanceof File && frameName.test(entry.name)) {
            try {
              entry.delete();
            } catch {
              // Continue with any other stale frames.
            }
          }
        }
      });
    },
  });
}
