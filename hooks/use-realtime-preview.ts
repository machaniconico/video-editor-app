import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Platform } from "react-native";
import * as Haptics from "expo-haptics";
import type { VideoPlayer } from "expo-video";
import { useIsFocused } from "@react-navigation/native";

import { isNativePreviewViewAvailable } from "@/components/editor/native-preview-view";
import type { VideoProject } from "@/lib/editor-context";
import type { createFrameTransport } from "@/lib/editor-timing";
import {
  REALTIME_PREVIEW_SETTINGS,
  type PreviewRouting,
  type RealtimePreviewController,
  type RealtimePreviewState,
} from "@/lib/preview/realtime-preview";
import { createEditorRealtimePreview } from "@/lib/preview/realtime-preview-service";

const IDLE: RealtimePreviewState = { status: "idle" };

/** Realtime preview controller for the editor: focus → setActive, project → update, state / time subscriptions. */
export function useRealtimePreview(project: VideoProject | null) {
  const isFocused = useIsFocused();
  const [controller, setController] = useState<RealtimePreviewController | null>(null);
  const [state, setState] = useState<RealtimePreviewState>(IDLE);
  const [timeSec, setTimeSec] = useState(0);
  const hasProject = project !== null;

  useEffect(() => {
    if (Platform.OS === "web" || !hasProject) return;
    const created = createEditorRealtimePreview(isNativePreviewViewAvailable());
    setController(created);
    setState(created.getState());
    setTimeSec(created.getTime());
    const unsubscribe = created.subscribe(setState);
    const unsubscribeTime = created.subscribeTime(setTimeSec);
    return () => {
      unsubscribe();
      unsubscribeTime();
      setController(null);
      setState(IDLE);
      void created.dispose();
    };
  }, [hasProject]);

  useEffect(() => {
    controller?.setActive(isFocused);
  }, [controller, isFocused]);

  useEffect(() => {
    controller?.update(project);
  }, [controller, project]);

  return { controller, state, timeSec };
}

type FallbackTransport = {
  togglePlay: () => void;
  seekToTimelineTime: (time: number) => void;
  stepFrame: (direction: -1 | 1) => void;
};

type RoutedTransportOptions = {
  realtime: ReturnType<typeof useRealtimePreview>;
  routing: PreviewRouting;
  player: VideoPlayer;
  transport: ReturnType<typeof createFrameTransport>;
  fallbackIsPlaying: boolean;
  currentPlaybackTime: number;
  setCurrentPlaybackTime: Dispatch<SetStateAction<number>>;
  fallback: FallbackTransport;
};

/**
 * Routes play / seek / frame step to the surface that is shown (SPEC 3A §10) and hands the
 * position over when the surface switches.
 */
export function useRoutedTransport({
  realtime, routing, player, transport, fallbackIsPlaying, currentPlaybackTime, setCurrentPlaybackTime, fallback,
}: RoutedTransportOptions): FallbackTransport & { isPlaying: boolean } {
  const { controller } = realtime;
  const native = routing.surface === "native" && controller !== null;
  const latest = useRef({ currentPlaybackTime, fallbackIsPlaying, fallback, controller });
  latest.current = { currentPlaybackTime, fallbackIsPlaying, fallback, controller };

  // Hand-over on a surface switch. Declared before the pause guard so it sees the expo state first.
  const shownSurface = useRef<"native" | "fallback">("fallback");
  useEffect(() => {
    const previous = shownSurface.current;
    const next = native ? "native" : "fallback";
    shownSurface.current = next;
    if (previous === next) return;
    const current = latest.current;
    if (next === "native") {
      const wasPlaying = current.fallbackIsPlaying;
      try {
        player.pause();
      } catch {
        // The player may already have been released.
      }
      transport.cancel();
      current.controller?.seek(current.currentPlaybackTime);
      if (wasPlaying) current.controller?.play();
    } else {
      // Paused hand-over at the native playhead.
      current.fallback.seekToTimelineTime(current.controller?.getTime() ?? current.currentPlaybackTime);
    }
  }, [native, player, transport]);

  // Only one audio path: the expo player stays paused while the native surface is shown.
  useEffect(() => {
    if (!native || !routing.pauseExpoPlayer || !fallbackIsPlaying) return;
    try {
      player.pause();
    } catch {
      // The player may already have been released.
    }
  }, [native, routing.pauseExpoPlayer, fallbackIsPlaying, player]);

  // The native playhead drives the timeline while native is shown.
  useEffect(() => {
    if (native) setCurrentPlaybackTime(realtime.timeSec);
  }, [native, realtime.timeSec, setCurrentPlaybackTime]);

  // While the fallback is shown, keep the controller's resume position on the timeline playhead,
  // so a load starts where the user is.
  useEffect(() => {
    if (!native) controller?.seek(currentPlaybackTime);
  }, [native, controller, currentPlaybackTime]);

  const togglePlay = useCallback(() => {
    const current = latest.current;
    if (!native || !current.controller) {
      current.fallback.togglePlay();
      return;
    }
    if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (current.controller.getState().status === "playing") current.controller.pause();
    else current.controller.play();
  }, [native]);

  const seekToTimelineTime = useCallback((time: number) => {
    const current = latest.current;
    if (!native || !current.controller) {
      current.fallback.seekToTimelineTime(time);
      return;
    }
    current.controller.seek(time);
  }, [native]);

  const stepFrame = useCallback((direction: -1 | 1) => {
    const current = latest.current;
    if (!native || !current.controller) {
      current.fallback.stepFrame(direction);
      return;
    }
    current.controller.seek(current.controller.getTime() + direction / REALTIME_PREVIEW_SETTINGS.fps);
  }, [native]);

  return { isPlaying: routing.isPlaying, togglePlay, seekToTimelineTime, stepFrame };
}

