import { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { useIsFocused } from "@react-navigation/native";

import type { VideoProject } from "@/lib/editor-context";
import type { PausedFrameState } from "@/lib/preview/paused-frame";
import { createEditorPausedFramePreview } from "@/lib/preview/paused-frame-service";

export function useEditorPausedFrame(
  project: VideoProject | null,
  currentPlaybackTime: number,
  isPlaying: boolean,
  videoHidden: boolean,
  /** True while the realtime native preview is shown (SPEC 3A §10): no paused frame then. */
  nativePreview = false,
  /** includeLook: bake the look (filter, adjustments, wheels, curves, LUT) into the frame (colour compare). */
  options: { includeLook?: boolean } = {},
) {
  const includeLook = options.includeLook === true;
  const isFocused = useIsFocused();
  const previewRef = useRef<ReturnType<typeof createEditorPausedFramePreview> | null>(null);
  const frameProjectRef = useRef<VideoProject | null>(null);
  const frameLookRef = useRef(false);
  const [pausedFrame, setPausedFrame] = useState<PausedFrameState>({ status: "inactive" });
  const canShowPausedFrame = Platform.OS !== "web" && isFocused && !isPlaying && !videoHidden && !nativePreview;
  const hasProject = project !== null;
  useEffect(() => {
    if (Platform.OS === "web" || !hasProject) return;
    const preview = createEditorPausedFramePreview();
    previewRef.current = preview;
    const unsubscribe = preview.subscribe(setPausedFrame);
    return () => {
      previewRef.current = null;
      unsubscribe();
      void preview.dispose();
    };
  }, [hasProject]);
  useEffect(() => {
    const preview = previewRef.current;
    if (!preview) return;
    if (frameProjectRef.current !== project || frameLookRef.current !== includeLook || !canShowPausedFrame) preview.clear();
    if (!canShowPausedFrame || !project) {
      frameProjectRef.current = null;
      return;
    }
    const timer = setTimeout(() => {
      frameProjectRef.current = project;
      frameLookRef.current = includeLook;
      preview.request(project, currentPlaybackTime, { includeLook });
    }, 120);
    return () => clearTimeout(timer);
  }, [canShowPausedFrame, project, currentPlaybackTime, includeLook]);

  return canShowPausedFrame && frameProjectRef.current === project && frameLookRef.current === includeLook && (pausedFrame.status === "ready" ? pausedFrame.image
    : pausedFrame.status === "rendering" ? pausedFrame.shown : null);
}
