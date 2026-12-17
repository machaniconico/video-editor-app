import { Platform } from "react-native";
import native, { addPreviewEventListener } from "../../modules/native-export";
import { BLUR_FEATURE, buildRenderPlan } from "../render-plan";
import { createRealtimePreview, type RealtimePreviewController, type RealtimePreviewNative } from "./realtime-preview";

/**
 * Kill switch for the realtime GPU preview (SPEC 3A §10). With false the editor keeps the
 * expo-video + paused-frame path exactly as before.
 */
export const REALTIME_PREVIEW_ENABLED = true;

let sessionSeq = 0;

/**
 * DV probe only (app/dv-preview.tsx, SPEC 3A §13.2): the real module with its advertised capabilities
 * replaced, so a plan can be loaded on a platform that does not advertise the feature yet.
 */
function probeNative(capabilities: readonly string[]): RealtimePreviewNative | null {
  const module = native as (Partial<RealtimePreviewNative> & { previewVersion?: unknown }) | null;
  if (!module) return null;
  const { previewLoad, previewPlay, previewPause, previewSeek, previewSetVolume, previewRelease } = module;
  if (!previewLoad || !previewPlay || !previewPause || !previewSeek || !previewSetVolume || !previewRelease) return null;
  return {
    previewVersion: module.previewVersion,
    previewCapabilities: [...capabilities],
    previewLoad: (...args) => previewLoad.apply(module, args),
    previewPlay: (...args) => previewPlay.apply(module, args),
    previewPause: (...args) => previewPause.apply(module, args),
    previewSeek: (...args) => previewSeek.apply(module, args),
    previewSetVolume: (...args) => previewSetVolume.apply(module, args),
    previewRelease: (...args) => previewRelease.apply(module, args),
  };
}

function supportsBlur(module: RealtimePreviewNative | null): boolean {
  try {
    const capabilities = module?.previewCapabilities;
    return Array.isArray(capabilities) && capabilities.includes(BLUR_FEATURE);
  } catch {
    // An unreadable capability list does not advertise blur.
    return false;
  }
}

/**
 * The editor's realtime preview controller wired to the real native module, plan builder and timers.
 * `surfaceAvailable` is false when the native view cannot be shown (Web, older builds): the
 * controller then stays in its fixed fallback and never calls native.
 */
export function createEditorRealtimePreview(
  surfaceAvailable: boolean,
  options: { probeCapabilities?: readonly string[] } = {},
): RealtimePreviewController {
  const resolvedNative = options.probeCapabilities
    ? probeNative(options.probeCapabilities)
    : ((native as RealtimePreviewNative | null) ?? null);

  return createRealtimePreview({
    native: resolvedNative,
    enabled: REALTIME_PREVIEW_ENABLED && surfaceAvailable,
    // No omitReverse and no derived resolver: a reversed clip must fall back (SPEC §4.3 rule 1).
    buildPlan: (project, settings, opts) => {
      const keepBlur = (Platform.OS === "android" || Boolean(options.probeCapabilities)) && supportsBlur(resolvedNative);
      return buildRenderPlan(project, settings, {
        omit: keepBlur ? opts.omit : [...opts.omit, BLUR_FEATURE],
      });
    },
    newSessionId: () => `rtp-${Date.now().toString(36)}-${++sessionSeq}-${Math.random().toString(36).slice(2, 8)}`,
    schedule(run, ms) {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    addNativeListener: addPreviewEventListener,
  });
}
