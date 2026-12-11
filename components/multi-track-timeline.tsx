import React, { useState, useCallback, useRef, useEffect, useMemo } from "react";
import {
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
  Platform,
  Alert,
  GestureResponderEvent,
  LayoutChangeEvent,
  NativeTouchEvent,
} from "react-native";
import * as Haptics from "expo-haptics";
import { launchImageLibraryAsync } from "expo-image-picker";
import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import { pickedVideoDuration } from "@/lib/media-duration";
import {
  TimelineTrack,
  TimelineClip,
  TrackType,
  TextOverlay,
  TimelineMarker,
  getNextTrackColor,
  TRANSITION_PRESETS,
} from "@/lib/editor-context";
import { describeFlag, layoutRulerMarkers, summaryTicks, MARKER_FLAG_WIDTH, TIMELINE_ORIGIN_X } from "@/lib/timeline-markers";
import { loadAudioWaveform, getWaveformBars, type AudioWaveform } from "@/lib/audio-waveform";
import { collectSnapAnchors, snapClipGesture, type SnapPatch } from "@/lib/timeline-snap";

interface MultiTrackTimelineProps {
  tracks: TimelineTrack[];
  totalDuration: number;
  onTracksChange: (tracks: TimelineTrack[]) => void;
  onClipSelect?: (trackId: string, clipId: string) => void;
  selectedClipId?: string | null;
  isLandscape?: boolean;
  /** Current playback position in seconds (for playhead display) */
  currentTime?: number;
  /** Text overlays to show on timeline (video category) */
  textOverlays?: TextOverlay[];
  /** Callback when text overlays change */
  onTextOverlaysChange?: (overlays: TextOverlay[]) => void;
  /** Callback when a text overlay is selected */
  onTextOverlaySelect?: (id: string | null) => void;
  /** Currently selected text overlay id */
  selectedTextId?: string | null;
  /** Callback when user drags the playhead to seek */
  onSeek?: (time: number) => void;
  /** Timeline markers, shown read-only under the ruler */
  markers?: TimelineMarker[];
}

// Zoom: continuous seconds-per-screen (not discrete levels)
const ZOOM_MIN = 3;
const ZOOM_MAX = 300;
const ZOOM_PRESETS = [5, 10, 20, 30, 60, 120, 300];
const TRACK_ROW_HEIGHT = 54;
const HANDLE_HIT_SLOP = 20; // extra touch area for handles
const LONG_PRESS_DELAY = 350;
const PLAYHEAD_COLOR = "#FFD60A"; // Yellow playhead
const TRACKS_MAX_HEIGHT = 290;
const MARKER_ROW_HEIGHT = 18;
const MARKER_LANE_PADDING = 2;
const MARKER_TICK_STRIP_HEIGHT = 5; // exact times of summarized markers, below the flags

// Native Pressable overrides the caller's responder handlers with its own press
// handlers, so trim handles must be a raw View there. Web keeps Pressable and
// trims through pointer events.
const TrimHandle = (Platform.OS === "web" ? Pressable : View) as typeof View;
const NATIVE_TRIM_HANDLE_PROPS = {
  // Same native view defaults Pressable applied
  accessible: true,
  focusable: true,
  collapsable: false,
  // Don't let the parent ScrollViews take over mid-trim
  onResponderTerminationRequest: () => false,
};

// Waveform rendering limits
const WAVEFORM_MAX_BARS = 200; // cap node count for long clips
const WAVEFORM_MIN_SLOT = 3; // minimum px per bar slot (bar + gap)
const WAVEFORM_HEIGHT = 18;
const WAVEFORM_MIN_BAR_HEIGHT = 2;

/**
 * Decorative waveform drawn from real decoded peaks.
 * Renders nothing while loading, on failure, or when the source has no waveform.
 * trimStart/trimEnd are source-axis seconds; clip speed only changes the painted
 * width (the wrapper's measured width), never the input coordinates.
 */
const ClipWaveform = React.memo(function ClipWaveform({
  uri,
  trimStart,
  trimEnd,
  color,
}: {
  uri: string;
  trimStart: number;
  trimEnd: number;
  color: string;
}) {
  // Result is tagged with the uri it was decoded for so a stale/late response
  // (or a uri change before the new load finishes) can never be drawn.
  const [loaded, setLoaded] = useState<{ uri: string; waveform: AudioWaveform | null } | null>(null);
  const [width, setWidth] = useState(0);

  // Depends only on source identity, so playback/trim/zoom rerenders don't decode again.
  useEffect(() => {
    if (!uri) return;
    let cancelled = false;
    loadAudioWaveform(uri)
      .then((waveform) => {
        if (!cancelled) setLoaded({ uri, waveform });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ uri, waveform: null });
      });
    return () => {
      cancelled = true;
    };
  }, [uri]);

  const waveform = loaded && loaded.uri === uri ? loaded.waveform : null;

  const count = width > 0
    ? Math.min(WAVEFORM_MAX_BARS, Math.max(1, Math.floor(width / WAVEFORM_MIN_SLOT)))
    : 0;

  const bars = useMemo(() => {
    return waveform ? getWaveformBars(waveform, trimStart, trimEnd, count) : [];
  }, [waveform, trimStart, trimEnd, count]);

  const onLayout = useCallback((e: LayoutChangeEvent) => {
    const w = Math.round(e.nativeEvent.layout.width);
    setWidth((prev) => (prev === w ? prev : w));
  }, []);

  // Before the first layout (width 0) we still render the empty wrapper so onLayout can fire.
  if (!waveform || (width > 0 && bars.length === 0)) return null;

  // Wider slots (capped long clips) get slightly thicker bars; spacing is even.
  const slot = width > 0 && bars.length > 0 ? width / bars.length : WAVEFORM_MIN_SLOT;
  const barWidth = Math.min(4, Math.max(2, Math.floor(slot - 1)));

  return (
    <View
      style={st.waveformContainer}
      pointerEvents="none"
      aria-hidden
      onLayout={onLayout}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {bars.map((v, i) => {
        const amp = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
        return (
          <View
            key={i}
            style={[
              st.waveformBar,
              {
                width: barWidth,
                height: WAVEFORM_MIN_BAR_HEIGHT + amp * (WAVEFORM_HEIGHT - WAVEFORM_MIN_BAR_HEIGHT),
                backgroundColor: `${color}60`,
              },
            ]}
          />
        );
      })}
    </View>
  );
});

type DragMode = "none" | "trim-left" | "trim-right" | "move";

interface DragState {
  mode: DragMode;
  trackId: string;
  clipId: string;
  originalClip: TimelineClip;
  originalTrackIndex: number;
  longPressTimer: ReturnType<typeof setTimeout> | null;
  isLongPress: boolean;
  startX: number;
  startY: number;
  /** Snap targets frozen at gesture start; null when snapping is off */
  snapAnchors: number[] | null;
}

// Clip IDs can repeat across tracks, so the drag preview needs both IDs
type ActiveDrag = Pick<DragState, "mode" | "trackId" | "clipId">;

// Clipboard for cut/copy/paste
interface ClipboardData {
  clip: TimelineClip;
  trackType: TrackType;
  operation: "cut" | "copy";
}

export function MultiTrackTimeline({
  tracks,
  totalDuration,
  onTracksChange,
  onClipSelect,
  selectedClipId,
  isLandscape = false,
  currentTime = 0,
  textOverlays = [],
  onTextOverlaysChange,
  onTextOverlaySelect,
  selectedTextId,
  onSeek,
  markers,
}: MultiTrackTimelineProps) {
  const colors = useColors();
  const [secondsPerScreen, setSecondsPerScreen] = useState(30);
  const pixelsPerSecond = 300 / secondsPerScreen;

  // Clipboard state
  const [clipboard, setClipboard] = useState<ClipboardData | null>(null);

  // Pinch zoom state
  const pinchRef = useRef({
    active: false,
    initialDistance: 0,
    initialZoom: 30,
  });

  // Drag state ref
  const dragRef = useRef<DragState>({
    mode: "none",
    trackId: "",
    clipId: "",
    originalClip: {} as TimelineClip,
    originalTrackIndex: 0,
    longPressTimer: null,
    isLongPress: false,
    startX: 0,
    startY: 0,
    snapAnchors: null,
  });
  const [activeDrag,setActiveDrag] = useState<ActiveDrag | null>(null);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [trimLeftDelta, setTrimLeftDelta] = useState(0);
  const [trimRightDelta, setTrimRightDelta] = useState(0);

  // Clip-edge snapping: opt-in, not persisted. snapPatch overrides the dragged
  // geometry in both the preview and the commit while an edge is snapped.
  const [snapEnabled, setSnapEnabled] = useState(false);
  const [snapPatch, setSnapPatch] = useState<SnapPatch | null>(null);

  // Store latest pixelsPerSecond in ref for use in trim callbacks
  const ppsRef = useRef(pixelsPerSecond);
  ppsRef.current = pixelsPerSecond;

  const captureSnapAnchors = (trackId: string, clipId: string) =>
    snapEnabled ? collectSnapAnchors(tracks, trackId, clipId, currentTime) : null;

  const updateSnap = useCallback((dx: number) => {
    const { mode, originalClip, snapAnchors } = dragRef.current;
    const patch = mode !== "none" && snapAnchors
      ? snapClipGesture({ mode, clip: originalClip, dx, pixelsPerSecond: ppsRef.current, anchors: snapAnchors })
      : null;
    setSnapPatch(patch);
    return patch;
  }, []);

  const haptic = useCallback((style: Haptics.ImpactFeedbackStyle = Haptics.ImpactFeedbackStyle.Light) => {
    if (Platform.OS !== "web") Haptics.impactAsync(style);
  }, []);

  const toggleSnap = () => {
    setSnapEnabled((prev) => !prev);
    haptic();
  };

  // ---- Zoom controls ----
  const zoomIn = () => {
    setSecondsPerScreen((prev) => {
      const idx = ZOOM_PRESETS.findIndex((v) => v >= prev);
      const newIdx = Math.max(0, (idx <= 0 ? 0 : idx - 1));
      return ZOOM_PRESETS[newIdx];
    });
    haptic();
  };

  const zoomOut = () => {
    setSecondsPerScreen((prev) => {
      const idx = ZOOM_PRESETS.findIndex((v) => v > prev);
      const newIdx = idx === -1 ? ZOOM_PRESETS.length - 1 : Math.min(ZOOM_PRESETS.length - 1, idx);
      return ZOOM_PRESETS[newIdx];
    });
    haptic();
  };

  // ---- Pinch zoom on ruler ----
  const getDistance = (touches: NativeTouchEvent[]) => {
    if (touches.length < 2) return 0;
    const dx = touches[0].pageX - touches[1].pageX;
    const dy = touches[0].pageY - touches[1].pageY;
    return Math.sqrt(dx * dx + dy * dy);
  };

  const onRulerTouchStart = (evt: GestureResponderEvent) => {
    const touches = (evt.nativeEvent as any).touches || [];
    if (touches.length === 2) {
      pinchRef.current = {
        active: true,
        initialDistance: getDistance(touches),
        initialZoom: secondsPerScreen,
      };
    }
  };

  const onRulerTouchMove = (evt: GestureResponderEvent) => {
    const touches = (evt.nativeEvent as any).touches || [];
    if (!pinchRef.current.active || touches.length < 2) return;

    const currentDistance = getDistance(touches);
    if (pinchRef.current.initialDistance === 0) return;

    const scale = currentDistance / pinchRef.current.initialDistance;
    const newZoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, pinchRef.current.initialZoom / scale));
    setSecondsPerScreen(newZoom);
  };

  const onRulerTouchEnd = () => {
    pinchRef.current.active = false;
  };

  // ---- Track operations ----
  const toggleMute = (trackId: string) => {
    haptic();
    onTracksChange(tracks.map((t) => t.id === trackId ? { ...t, isMuted: !t.isMuted } : t));
  };

  const toggleVisibility = (trackId: string) => {
    haptic();
    onTracksChange(tracks.map((t) => t.id === trackId ? { ...t, isHidden: !t.isHidden } : t));
  };

  const toggleSolo = (trackId: string) => {
    haptic();
    onTracksChange(tracks.map((t) => t.id === trackId ? { ...t, isSolo: !t.isSolo } : t));
  };

  const adjustTrackVolume = (trackId: string, delta: number) => {
    haptic();
    onTracksChange(tracks.map((t) => {
      if (t.id !== trackId) return t;
      return { ...t, volume: Math.max(0, Math.min(1, t.volume + delta)) };
    }));
  };

  const addTrack = (type: TrackType) => {
    if (type === "video" || type === "audio") {
      launchImageLibraryAsync({
        mediaTypes: type === "video" ? ["videos"] : ["videos"],
        quality: 0.8,
      }).then((result) => {
        if (!result.canceled && result.assets[0]) {
          const asset = result.assets[0];
          const dur = pickedVideoDuration(asset.duration, Platform.OS);
          const existingCount = tracks.filter((t) => t.type === type).length;
          const label = type === "video" ? `ビデオ ${existingCount + 1}` : `音声 ${existingCount + 1}`;
          const newTrack: TimelineTrack = {
            id: `track_${type[0]}${existingCount + 1}_${Date.now()}`,
            type,
            label,
            clips: [{
              id: `clip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              sourceUri: asset.uri,
              name: label,
              duration: dur,
              trimStart: 0,
              trimEnd: dur,
              timelineOffset: 0,
              speed: 1.0,
              volume: 1.0,
            }],
            isMuted: false,
            isSolo: false,
            volume: 1.0,
            color: getNextTrackColor(type, existingCount),
          };
          onTracksChange([...tracks, newTrack]);
          haptic(Haptics.ImpactFeedbackStyle.Medium);
        }
      });
    } else {
      const existingCount = tracks.filter((t) => t.type === "bgm").length;
      const newTrack: TimelineTrack = {
        id: `track_bgm${existingCount + 1}_${Date.now()}`,
        type: "bgm",
        label: `BGM ${existingCount + 1}`,
        clips: [],
        isMuted: false,
        isSolo: false,
        volume: 0.7,
        color: getNextTrackColor("bgm", existingCount),
      };
      onTracksChange([...tracks, newTrack]);
      haptic(Haptics.ImpactFeedbackStyle.Medium);
    }
  };

  const removeTrack = (trackId: string) => {
    const track = tracks.find((t) => t.id === trackId);
    if (!track) return;
    const doRemove = () => {
      onTracksChange(tracks.filter((t) => t.id !== trackId));
      if (Platform.OS !== "web") Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    };
    if (Platform.OS === "web") {
      if (confirm(`「${track.label}」トラックを削除しますか？`)) doRemove();
    } else {
      Alert.alert("トラック削除", `「${track.label}」トラックを削除しますか？`, [
        { text: "キャンセル", style: "cancel" },
        { text: "削除", style: "destructive", onPress: doRemove },
      ]);
    }
  };

  const adjustClipSpeed = (trackId: string, clipId: string, newSpeed: number) => {
    haptic();
    onTracksChange(tracks.map((t) => {
      if (t.id !== trackId) return t;
      return { ...t, clips: t.clips.map((c) => c.id === clipId ? { ...c, speed: Math.max(0.25, Math.min(10, newSpeed)) } : c) };
    }));
  };

  const adjustClipVolume = (trackId: string, clipId: string, delta: number) => {
    haptic();
    onTracksChange(tracks.map((t) => {
      if (t.id !== trackId) return t;
      return { ...t, clips: t.clips.map((c) => c.id === clipId ? { ...c, volume: Math.max(0, Math.min(1, c.volume + delta)) } : c) };
    }));
  };

  // ---- Split clip at playhead ----
  const splitClipAtPlayhead = (trackId: string, clipId: string) => {
    haptic(Haptics.ImpactFeedbackStyle.Medium);
    onTracksChange(tracks.map((t) => {
      if (t.id !== trackId) return t;
      const clipIndex = t.clips.findIndex((c) => c.id === clipId);
      if (clipIndex === -1) return t;
      const clip = t.clips[clipIndex];

      // Calculate the source time at the playhead position
      const clipTimelineStart = clip.timelineOffset;
      const clipTimelineEnd = clip.timelineOffset + ((clip.trimEnd - clip.trimStart) / clip.speed);

      if (currentTime <= clipTimelineStart || currentTime >= clipTimelineEnd) {
        // Playhead is not within this clip
        return t;
      }

      // Source time at playhead
      const sourceTimeAtPlayhead = clip.trimStart + (currentTime - clip.timelineOffset) * clip.speed;

      // Create two clips from the split
      const clip1: TimelineClip = {
        ...clip,
        id: `${clip.id}_L`,
        trimEnd: sourceTimeAtPlayhead,
      };

      const clip2: TimelineClip = {
        ...clip,
        id: `${clip.id}_R`,
        trimStart: sourceTimeAtPlayhead,
        timelineOffset: currentTime,
      };

      const newClips = [...t.clips];
      newClips.splice(clipIndex, 1, clip1, clip2);
      return { ...t, clips: newClips };
    }));
  };

  // ---- Cut / Copy / Paste ----
  const cutClip = (trackId: string, clipId: string) => {
    const track = tracks.find((t) => t.id === trackId);
    const clip = track?.clips.find((c) => c.id === clipId);
    if (!track || !clip) return;

    setClipboard({ clip: { ...clip }, trackType: track.type, operation: "cut" });
    // Remove the clip from the track
    onTracksChange(tracks.map((t) => {
      if (t.id !== trackId) return t;
      return { ...t, clips: t.clips.filter((c) => c.id !== clipId) };
    }));
    onClipSelect?.("", "");
    haptic(Haptics.ImpactFeedbackStyle.Medium);
  };

  const copyClip = (trackId: string, clipId: string) => {
    const track = tracks.find((t) => t.id === trackId);
    const clip = track?.clips.find((c) => c.id === clipId);
    if (!track || !clip) return;

    setClipboard({ clip: { ...clip }, trackType: track.type, operation: "copy" });
    haptic();
  };

  const pasteClip = (trackId: string) => {
    if (!clipboard) return;
    const track = tracks.find((t) => t.id === trackId);
    if (!track) return;
    // Only paste to same type of track
    if (track.type !== clipboard.trackType) return;

    const newClip: TimelineClip = {
      ...clipboard.clip,
      id: `clip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timelineOffset: currentTime, // Paste at playhead position
    };

    onTracksChange(tracks.map((t) => {
      if (t.id !== trackId) return t;
      return { ...t, clips: [...t.clips, newClip] };
    }));
    haptic(Haptics.ImpactFeedbackStyle.Medium);
  };

  // ---- Trim handle drag (immediate, no long press needed) ----
  const startTrimDrag = (
    mode: "trim-left" | "trim-right",
    trackId: string,
    clip: TimelineClip,
    evt: GestureResponderEvent
  ) => {
    const trackIndex = tracks.findIndex((t) => t.id === trackId);
    dragRef.current = {
      mode,
      trackId,
      clipId: clip.id,
      originalClip: { ...clip },
      originalTrackIndex: trackIndex,
      longPressTimer: null,
      isLongPress: false,
      startX: evt.nativeEvent.pageX,
      startY: evt.nativeEvent.pageY,
      snapAnchors: captureSnapAnchors(trackId, clip.id),
    };
    setActiveDrag({ mode, trackId, clipId: clip.id });
    setTrimLeftDelta(0);
    setTrimRightDelta(0);
    setSnapPatch(null);
    haptic();
  };

  const onTrimMove = (evt: GestureResponderEvent) => {
    const drag = dragRef.current;
    if (drag.mode !== "trim-left" && drag.mode !== "trim-right") return;

    const dx = evt.nativeEvent.pageX - drag.startX;
    const deltaSec = dx / ppsRef.current;

    if (drag.mode === "trim-left") {
      const maxDelta = drag.originalClip.trimEnd - drag.originalClip.trimStart - 0.5;
      const minDelta = -drag.originalClip.trimStart;
      setTrimLeftDelta(Math.max(minDelta, Math.min(maxDelta, deltaSec)));
    } else {
      const maxDelta = drag.originalClip.duration - drag.originalClip.trimEnd;
      const minDelta = -(drag.originalClip.trimEnd - drag.originalClip.trimStart - 0.5);
      setTrimRightDelta(Math.max(minDelta, Math.min(maxDelta, deltaSec)));
    }
    updateSnap(dx);
  };

  const onTrimEnd = useCallback(() => {
    const drag = dragRef.current;
    if (drag.mode !== "trim-left" && drag.mode !== "trim-right") return;

    onTracksChange(tracks.map((t) => {
      if (t.id !== drag.trackId) return t;
      return {
        ...t,
        clips: t.clips.map((c) => {
          if (c.id !== drag.clipId) return c;
          if (snapPatch) return { ...c, ...snapPatch };
          if (drag.mode === "trim-left") {
            const newTrimStart = Math.max(0, Math.min(c.trimEnd - 0.5, drag.originalClip.trimStart + trimLeftDelta));
            // When left-trimming, shift timelineOffset by the amount trimmed
            const trimDelta = newTrimStart - drag.originalClip.trimStart;
            const newOffset = Math.max(0, drag.originalClip.timelineOffset + (trimDelta / c.speed));
            return { ...c, trimStart: newTrimStart, timelineOffset: newOffset };
          } else {
            const newTrimEnd = Math.max(c.trimStart + 0.5, Math.min(drag.originalClip.duration, drag.originalClip.trimEnd + trimRightDelta));
            return { ...c, trimEnd: newTrimEnd };
          }
        }),
      };
    }));

    dragRef.current.mode = "none";
    setActiveDrag(null);
    setTrimLeftDelta(0);
    setTrimRightDelta(0);
    setSnapPatch(null);
  }, [tracks, trimLeftDelta, trimRightDelta, snapPatch, onTracksChange]);

  // ---- Web pointer events for trim dragging ----
  useEffect(() => {
    if (Platform.OS !== "web") return;
    if (!activeDrag || (activeDrag.mode !== "trim-left" && activeDrag.mode !== "trim-right")) return;

    const onPointerMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (drag.mode !== "trim-left" && drag.mode !== "trim-right") return;
      const dx = e.pageX - drag.startX;
      const deltaSec = dx / ppsRef.current;
      if (drag.mode === "trim-left") {
        const maxDelta = drag.originalClip.trimEnd - drag.originalClip.trimStart - 0.5;
        const minDelta = -drag.originalClip.trimStart;
        setTrimLeftDelta(Math.max(minDelta, Math.min(maxDelta, deltaSec)));
      } else {
        const maxDelta = drag.originalClip.duration - drag.originalClip.trimEnd;
        const minDelta = -(drag.originalClip.trimEnd - drag.originalClip.trimStart - 0.5);
        setTrimRightDelta(Math.max(minDelta, Math.min(maxDelta, deltaSec)));
      }
      updateSnap(dx);
    };

    const onPointerUp = () => {
      onTrimEnd();
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [activeDrag, onTrimEnd, updateSnap]);

  // ---- Long press + drag move (horizontal only, same track) ----
  const startMoveDrag = (
    trackId: string,
    clip: TimelineClip,
    evt: GestureResponderEvent
  ) => {
    const trackIndex = tracks.findIndex((t) => t.id === trackId);
    const timer = setTimeout(() => {
      dragRef.current.isLongPress = true;
      dragRef.current.mode = "move";
      setActiveDrag({ mode: "move", trackId, clipId: clip.id });
      haptic(Haptics.ImpactFeedbackStyle.Medium);
    }, LONG_PRESS_DELAY);

    dragRef.current = {
      mode: "none",
      trackId,
      clipId: clip.id,
      originalClip: { ...clip },
      originalTrackIndex: trackIndex,
      longPressTimer: timer,
      isLongPress: false,
      startX: evt.nativeEvent.pageX,
      startY: evt.nativeEvent.pageY,
      snapAnchors: captureSnapAnchors(trackId, clip.id),
    };
    setDragOffsetX(0);
    setSnapPatch(null);
  };

  const onMoveMove = (evt: GestureResponderEvent) => {
    const drag = dragRef.current;
    const dx = evt.nativeEvent.pageX - drag.startX;
    const dy = evt.nativeEvent.pageY - drag.startY;

    // Cancel long press if moved too much before it triggers
    if (!drag.isLongPress && drag.longPressTimer) {
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
        clearTimeout(drag.longPressTimer);
        drag.longPressTimer = null;
        return;
      }
    }

    if (drag.mode !== "move") return;
    const snappedOffset = updateSnap(dx)?.timelineOffset;
    setDragOffsetX(
      snappedOffset === undefined ? dx : (snappedOffset - drag.originalClip.timelineOffset) * ppsRef.current
    );
  };

  const onMoveEnd = () => {
    const drag = dragRef.current;

    if (drag.longPressTimer) {
      clearTimeout(drag.longPressTimer);
      drag.longPressTimer = null;
    }

    if (drag.mode !== "move") {
      dragRef.current.mode = "none";
      setActiveDrag(null);
      return;
    }

    // Apply horizontal move (same track only)
    const deltaSec = dragOffsetX / ppsRef.current;
    const newOffset = snapPatch?.timelineOffset ?? Math.max(0, drag.originalClip.timelineOffset + deltaSec);

    onTracksChange(tracks.map((t) => {
      if (t.id !== drag.trackId) return t;
      return {
        ...t,
        clips: t.clips.map((c) =>
          c.id === drag.clipId ? { ...c, timelineOffset: newOffset } : c
        ),
      };
    }));

    dragRef.current.mode = "none";
    setActiveDrag(null);
    setDragOffsetX(0);
    setSnapPatch(null);
  };

  // ---- Rendering ----
  const timelineWidth = Math.max(totalDuration * pixelsPerSecond, 300);

  const rulerInterval = secondsPerScreen <= 10 ? 1 : secondsPerScreen <= 30 ? 5 : secondsPerScreen <= 60 ? 10 : 30;
  const rulerMarks: number[] = [];
  for (let t = 0; t <= totalDuration; t += rulerInterval) {
    rulerMarks.push(t);
  }

  const markerFlags = layoutRulerMarkers(markers, totalDuration, pixelsPerSecond, timelineWidth + TIMELINE_ORIGIN_X);
  const markerRows = markerFlags.reduce((rows, f) => Math.max(rows, f.row + 1), 0);
  const markerTicks = markerFlags.flatMap(summaryTicks);
  const markerTickTop = MARKER_LANE_PADDING + markerRows * MARKER_ROW_HEIGHT;
  const markerLaneHeight = markerRows > 0
    ? markerTickTop + (markerTicks.length > 0 ? MARKER_TICK_STRIP_HEIGHT : 0) + MARKER_LANE_PADDING
    : 0;

  const formatTime = (seconds: number): string => {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  };

  const getTrackIcon = (type: TrackType): any => {
    switch (type) {
      case "video": return "film";
      case "audio": return "waveform";
      case "bgm": return "music.note";
    }
  };

  const renderClip = (track: TimelineTrack, clip: TimelineClip) => {
    const isSelected = selectedClipId === clip.id;
    const isDragging = activeDrag?.trackId === track.id && activeDrag.clipId === clip.id;
    const isDragMove = isDragging && activeDrag?.mode === "move";
    const isTrimLeft = isDragging && activeDrag?.mode === "trim-left";
    const isTrimRight = isDragging && activeDrag?.mode === "trim-right";

    let visualTrimStart = clip.trimStart;
    let visualTrimEnd = clip.trimEnd;
    let visualOffset = clip.timelineOffset;

    if (isTrimLeft) {
      const newTrimStart = Math.max(0, Math.min(clip.trimEnd - 0.5, clip.trimStart + trimLeftDelta));
      const trimDelta = newTrimStart - clip.trimStart;
      visualTrimStart = newTrimStart;
      // Visually shift the clip position to match the left trim
      visualOffset = Math.max(0, clip.timelineOffset + (trimDelta / clip.speed));
    }
    if (isTrimRight) {
      visualTrimEnd = Math.max(clip.trimStart + 0.5, Math.min(clip.duration, clip.trimEnd + trimRightDelta));
    }
    if ((isTrimLeft || isTrimRight) && snapPatch) {
      visualTrimStart = snapPatch.trimStart ?? visualTrimStart;
      visualTrimEnd = snapPatch.trimEnd ?? visualTrimEnd;
      visualOffset = snapPatch.timelineOffset ?? visualOffset;
    }

    const clipWidth = ((visualTrimEnd - visualTrimStart) / clip.speed) * pixelsPerSecond;
    const clipLeft = visualOffset * pixelsPerSecond;

    return (
      <View
        key={clip.id}
        style={[
          st.clipOuter,
          {
            left: clipLeft,
            width: Math.max(clipWidth, 30 + HANDLE_HIT_SLOP * 2),
          },
          isDragMove && {
            transform: [{ translateX: dragOffsetX }],
            zIndex: 100,
            opacity: 0.85,
          },
        ]}
      >
        {/* Left trim handle - large hit area */}
        <TrimHandle
          style={[
            st.trimHandleHitArea,
            { left: 0 },
          ]}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onStartShouldSetResponderCapture={() => true}
          onMoveShouldSetResponderCapture={() => true}
          onResponderGrant={(evt) => {
            evt.stopPropagation?.();
            startTrimDrag("trim-left", track.id, clip, evt);
            return true; // Android: block native ScrollView interception
          }}
          onResponderMove={onTrimMove}
          onResponderRelease={onTrimEnd}
          onResponderTerminate={onTrimEnd}
          {...(Platform.OS === "web" ? {
            onPointerDown: (e: any) => {
              e.stopPropagation();
              const trackIndex = tracks.findIndex((t) => t.id === track.id);
              dragRef.current = {
                mode: "trim-left",
                trackId: track.id,
                clipId: clip.id,
                originalClip: { ...clip },
                originalTrackIndex: trackIndex,
                longPressTimer: null,
                isLongPress: false,
                startX: e.pageX,
                startY: e.pageY,
                snapAnchors: captureSnapAnchors(track.id, clip.id),
              };
              setActiveDrag({ mode: "trim-left", trackId: track.id, clipId: clip.id });
              setTrimLeftDelta(0);
              setTrimRightDelta(0);
              setSnapPatch(null);
              haptic();
            },
          } : NATIVE_TRIM_HANDLE_PROPS)}
        >
          <View
            style={[
              st.trimHandleVisible,
              st.trimHandleLeftShape,
              {
                backgroundColor: isTrimLeft ? track.color : `${track.color}90`,
                borderColor: isTrimLeft ? track.color : `${track.color}50`,
              },
            ]}
          >
            <View style={st.trimHandleBar} />
          </View>
        </TrimHandle>

        {/* Clip body (long press to move horizontally) */}
        <View
          style={[
            st.clipBody,
            {
              marginLeft: HANDLE_HIT_SLOP,
              marginRight: HANDLE_HIT_SLOP,
              backgroundColor: `${track.color}${isSelected ? "50" : "25"}`,
              borderColor: isSelected ? track.color : `${track.color}60`,
            },
            isDragMove && { borderColor: track.color, borderWidth: 2 },
          ]}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderGrant={(evt) => startMoveDrag(track.id, clip, evt)}
          onResponderMove={onMoveMove}
          onResponderRelease={() => {
            const drag = dragRef.current;
            if (!drag.isLongPress && drag.mode !== "move") {
              if (drag.longPressTimer) {
                clearTimeout(drag.longPressTimer);
                drag.longPressTimer = null;
              }
              onClipSelect?.(track.id, clip.id);
            }
            onMoveEnd();
          }}
          onResponderTerminate={onMoveEnd}
        >
          {/* Transition indicator */}
          {clip.transition && clip.transition.type !== "none" && (
            <View style={[st.transitionBadge, { backgroundColor: `${track.color}80` }]}>
              <Text style={st.transitionBadgeText}>
                {TRANSITION_PRESETS.find((p) => p.type === clip.transition?.type)?.label ?? ""}
              </Text>
            </View>
          )}
          <Text style={[st.clipName, { color: track.color }]} numberOfLines={1}>
            {clip.name}
          </Text>
          <View style={st.clipInfo}>
            <Text style={[st.clipDuration, { color: `${track.color}AA` }]}>
              {formatTime((visualTrimEnd - visualTrimStart) / clip.speed)}
            </Text>
            {clip.speed !== 1.0 && (
              <Text style={[st.clipSpeed, { color: `${track.color}AA` }]}>
                {clip.speed}x
              </Text>
            )}
            {clip.speedCurve && (
              <Text style={[st.clipSpeed, { color: `${track.color}AA` }]}>
                ⚡{clip.speedCurve.name}
              </Text>
            )}
          </View>
          {(track.type === "audio" || track.type === "bgm") && (
            <ClipWaveform
              uri={clip.sourceUri}
              trimStart={visualTrimStart}
              trimEnd={visualTrimEnd}
              color={track.color}
            />
          )}
          {isDragMove && (
            <View style={[st.movingIndicator, { backgroundColor: `${track.color}30` }]}>
              <IconSymbol name="chevron.left.forwardslash.chevron.right" size={14} color={track.color} />
            </View>
          )}
          {/* Keyframe diamond indicators */}
          {clip.keyframes && clip.keyframes.length > 0 && (
            <View style={st.keyframeDots}>
              {clip.keyframes
                .filter((kf, i, arr) => {
                  // Deduplicate by time (show one diamond per time position)
                  return arr.findIndex((k) => Math.abs(k.time - kf.time) < 0.05) === i;
                })
                .map((kf) => {
                  const clipDur = (visualTrimEnd - visualTrimStart) / clip.speed;
                  const leftPct = clipDur > 0 ? (kf.time / clipDur) * 100 : 0;
                  return (
                    <View
                      key={kf.id}
                      style={[
                        st.keyframeDiamond,
                        { left: `${Math.min(Math.max(leftPct, 2), 98)}%`, backgroundColor: "#FFD60A" },
                      ]}
                    />
                  );
                })}
            </View>
          )}
        </View>

        {/* Right trim handle - large hit area */}
        <TrimHandle
          style={[
            st.trimHandleHitArea,
            { right: 0 },
          ]}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onStartShouldSetResponderCapture={() => true}
          onMoveShouldSetResponderCapture={() => true}
          onResponderGrant={(evt) => {
            evt.stopPropagation?.();
            startTrimDrag("trim-right", track.id, clip, evt);
            return true; // Android: block native ScrollView interception
          }}
          onResponderMove={onTrimMove}
          onResponderRelease={onTrimEnd}
          onResponderTerminate={onTrimEnd}
          {...(Platform.OS === "web" ? {
            onPointerDown: (e: any) => {
              e.stopPropagation();
              const trackIndex = tracks.findIndex((t) => t.id === track.id);
              dragRef.current = {
                mode: "trim-right",
                trackId: track.id,
                clipId: clip.id,
                originalClip: { ...clip },
                originalTrackIndex: trackIndex,
                longPressTimer: null,
                isLongPress: false,
                startX: e.pageX,
                startY: e.pageY,
                snapAnchors: captureSnapAnchors(track.id, clip.id),
              };
              setActiveDrag({ mode: "trim-right", trackId: track.id, clipId: clip.id });
              setTrimLeftDelta(0);
              setTrimRightDelta(0);
              setSnapPatch(null);
              haptic();
            },
          } : NATIVE_TRIM_HANDLE_PROPS)}
        >
          <View
            style={[
              st.trimHandleVisible,
              st.trimHandleRightShape,
              {
                backgroundColor: isTrimRight ? track.color : `${track.color}90`,
                borderColor: isTrimRight ? track.color : `${track.color}50`,
              },
            ]}
          >
            <View style={st.trimHandleBar} />
          </View>
        </TrimHandle>
      </View>
    );
  };

  // ---- Render text overlay clips on timeline ----
  const renderTextClip = (overlay: TextOverlay) => {
    const isSelected = selectedTextId === overlay.id;
    const startTime = overlay.startTime ?? 0;
    const endTime = overlay.endTime ?? totalDuration;
    const clipWidth = (endTime - startTime) * pixelsPerSecond;
    const clipLeft = startTime * pixelsPerSecond;
    const textColor = "#E879F9"; // Purple for text overlays

    return (
      <View
        key={overlay.id}
        style={[
          st.textClipOuter,
          {
            left: clipLeft,
            width: Math.max(clipWidth, 40),
          },
        ]}
      >
        <Pressable
          onPress={() => onTextOverlaySelect?.(isSelected ? null : overlay.id)}
          style={({ pressed }) => [
            st.textClipBody,
            {
              backgroundColor: isSelected ? `${textColor}50` : `${textColor}20`,
              borderColor: isSelected ? textColor : `${textColor}60`,
            },
            pressed && { opacity: 0.7 },
          ]}
        >
          <View style={st.textClipContent}>
            <IconSymbol name="textformat" size={10} color={textColor} />
            <Text style={[st.textClipLabel, { color: textColor }]} numberOfLines={1}>
              {overlay.text}
            </Text>
          </View>
          <Text style={[st.textClipTime, { color: `${textColor}AA` }]}>
            {formatTime(endTime - startTime)}
          </Text>
        </Pressable>
      </View>
    );
  };

  const zoomLabel = secondsPerScreen < 10
    ? `${secondsPerScreen.toFixed(1)}s`
    : `${Math.round(secondsPerScreen)}s`;

  // Separate video and audio tracks
  const videoTracks = tracks.filter((t) => t.type === "video");
  const audioTracks = tracks.filter((t) => t.type === "audio" || t.type === "bgm");

  return (
    <View style={[st.container, { backgroundColor: colors.surface, borderTopColor: colors.border }]}>
      {/* Header */}
      <View style={[st.header, { borderBottomColor: colors.border }]}>
        <Text style={[st.headerTitle, { color: colors.foreground }]}>タイムライン</Text>
        <View style={st.headerActions}>
          <Pressable
            onPress={toggleSnap}
            accessibilityRole="switch"
            accessibilityLabel="スナップ"
            accessibilityState={{ checked: snapEnabled }}
            aria-checked={snapEnabled}
            style={({ pressed }) => [
              st.snapSwitch,
              {
                backgroundColor: snapEnabled ? `${colors.primary}15` : "transparent",
                borderColor: snapEnabled ? colors.primary : colors.border,
              },
              pressed && { opacity: 0.7 },
            ]}
            // react-native-web only maps Space to onPress for buttons, not switches.
            {...(Platform.OS === "web" ? ({
              onKeyDown: (e: any) => {
                if (e.key !== " ") return;
                e.preventDefault();
                if (!e.repeat) toggleSnap();
              },
            } as object) : {})}
          >
            <View
              style={[
                st.snapDot,
                {
                  backgroundColor: snapEnabled ? colors.primary : "transparent",
                  borderColor: snapEnabled ? colors.primary : colors.muted,
                },
              ]}
            />
            <Text style={[st.snapLabel, { color: colors.foreground }]}>スナップ</Text>
          </Pressable>
          <Pressable onPress={zoomIn} style={({ pressed }) => [st.zoomBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}>
            <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 16 }}>+</Text>
          </Pressable>
          <Text style={[st.zoomLabel, { color: colors.muted }]}>{zoomLabel}</Text>
          <Pressable onPress={zoomOut} style={({ pressed }) => [st.zoomBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}>
            <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 16 }}>−</Text>
          </Pressable>
        </View>
      </View>

      {/* Timeline content */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={st.scrollH}
        scrollEnabled={!activeDrag && !pinchRef.current.active}
      >
        <View style={{ width: timelineWidth + 120 }}>
          {/* Time ruler with pinch zoom */}
          <View
            style={[st.ruler, { borderBottomColor: colors.border }]}
            onTouchStart={onRulerTouchStart}
            onTouchMove={onRulerTouchMove}
            onTouchEnd={onRulerTouchEnd}
            onTouchCancel={onRulerTouchEnd}
          >
            {rulerMarks.map((t) => (
              <View key={t} style={[st.rulerMark, { left: 120 + t * pixelsPerSecond }]}>
                <View style={[st.rulerLine, { backgroundColor: colors.border }]} />
                <Text style={[st.rulerText, { color: colors.muted }]}>{formatTime(t)}</Text>
              </View>
            ))}
            {/* Pinch hint */}
            <View style={st.pinchHint}>
              <Text style={[st.pinchHintText, { color: `${colors.muted}80` }]}>⇔ ピンチでズーム</Text>
            </View>
          </View>

          {/* Markers: display only, so scroll / seek / trim gestures pass through */}
          {markerFlags.length > 0 && (
            <View
              testID="timeline-marker-lane"
              style={[st.markerLane, { height: markerLaneHeight, borderBottomColor: colors.border }]}
              pointerEvents="none"
            >
              {markerFlags.map((flag) => {
                const grouped = flag.markers.length > 1;
                // A summary stands for several colors, so it is drawn in neutral ones
                const accent = grouped ? colors.foreground : flag.markers[0].color;
                const text = describeFlag(flag);
                return (
                  <View
                    key={flag.markers[0].index}
                    testID={grouped ? "timeline-marker-group" : "timeline-marker"}
                    style={[st.markerAnchor, { left: flag.x, top: MARKER_LANE_PADDING + flag.row * MARKER_ROW_HEIGHT }]}
                  >
                    <View
                      accessible
                      accessibilityRole="image"
                      accessibilityLabel={text.accessibilityLabel}
                      style={[
                        st.markerFlag,
                        flag.flipped ? st.markerFlagLeftward : st.markerFlagRightward,
                        { backgroundColor: colors.background, borderColor: accent },
                      ]}
                    >
                      <View style={[st.markerSwatch, { backgroundColor: accent, borderColor: colors.foreground }]} />
                      <Text style={[st.markerLabel, { color: colors.foreground }]} numberOfLines={1}>
                        {text.title}
                      </Text>
                      <Text style={[st.markerTime, { color: colors.muted }]}>{text.time}</Text>
                    </View>
                    <View style={[st.markerPole, { backgroundColor: accent }]} />
                  </View>
                );
              })}
              {markerTicks.map((m) => (
                <View
                  key={m.index}
                  testID="timeline-marker-tick"
                  style={[st.markerTick, { left: m.x - 1, top: markerTickTop, backgroundColor: colors.foreground }]}
                />
              ))}
            </View>
          )}

          {/* Playhead line (spans ruler + all tracks) - draggable */}
          {currentTime >= 0 && currentTime <= totalDuration && (
            <View
              style={[
                st.playhead,
                { left: 120 + currentTime * pixelsPerSecond - 1 },
              ]}
              pointerEvents="box-none"
            >
              <View
                style={st.playheadHead}
                onStartShouldSetResponder={() => !!onSeek}
                onMoveShouldSetResponder={() => !!onSeek}
                onResponderGrant={() => {}}
                onResponderMove={(evt) => {
                  if (!onSeek) return;
                  // Use pageX relative to the timeline offset
                  const dx = evt.nativeEvent.locationX;
                  const newTime = Math.max(0, Math.min(totalDuration, currentTime + (dx / pixelsPerSecond)));
                  onSeek(newTime);
                }}
                // Web: also handle via pointer events
                {...(Platform.OS === "web" ? {
                  onPointerDown: (e: any) => {
                    if (!onSeek) return;
                    const startX = e.pageX;
                    const startTime = currentTime;
                    const onMove = (me: PointerEvent) => {
                      const dx = me.pageX - startX;
                      const newTime = Math.max(0, Math.min(totalDuration, startTime + dx / pixelsPerSecond));
                      onSeek(newTime);
                    };
                    const onUp = () => {
                      window.removeEventListener("pointermove", onMove);
                      window.removeEventListener("pointerup", onUp);
                    };
                    window.addEventListener("pointermove", onMove);
                    window.addEventListener("pointerup", onUp);
                  },
                } : {})}
              />
              <View style={st.playheadLine} pointerEvents="none" />
            </View>
          )}

          {/* Tracks */}
          <ScrollView
            // Give up the marker lane's height so the bottom track is not clipped
            style={[st.tracksScroll, { maxHeight: TRACKS_MAX_HEIGHT - markerLaneHeight }]}
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
            scrollEnabled={!activeDrag}
          >
            {/* Video section label */}
            {videoTracks.length > 0 && (
              <View style={[st.sectionLabel, { borderBottomColor: colors.border }]}>
                <Text style={[st.sectionLabelText, { color: colors.muted }]}>映像</Text>
              </View>
            )}

            {/* Video tracks */}
            {videoTracks.map((track) => (
              <View key={track.id} style={[st.trackRow, { borderBottomColor: colors.border }]}>
                {/* Track header */}
                <View style={[st.trackHeader, { backgroundColor: `${track.color}15`, borderRightColor: colors.border }]}>
                  <View style={st.trackLabelRow}>
                    <IconSymbol name={getTrackIcon(track.type)} size={14} color={track.color} />
                    <Text style={[st.trackLabel, { color: colors.foreground }]} numberOfLines={1}>
                      {track.label}
                    </Text>
                  </View>
                  <View style={st.trackControls}>
                    <Pressable
                      onPress={() => toggleVisibility(track.id)}
                      style={({ pressed }) => [
                        st.trackCtrlBtn,
                        track.isHidden && { backgroundColor: `${colors.error}30` },
                        pressed && { opacity: 0.6 },
                      ]}
                    >
                      <IconSymbol
                        name={track.isHidden ? "eye.slash" : "eye"}
                        size={12}
                        color={track.isHidden ? colors.error : colors.muted}
                      />
                    </Pressable>
                    <Pressable
                      onPress={() => toggleSolo(track.id)}
                      style={({ pressed }) => [
                        st.trackCtrlBtn,
                        track.isSolo && { backgroundColor: `${colors.warning}30` },
                        pressed && { opacity: 0.6 },
                      ]}
                    >
                      <Text style={{ fontSize: 10, fontWeight: "800", color: track.isSolo ? colors.warning : colors.muted }}>S</Text>
                    </Pressable>
                    <View style={st.volumeRow}>
                      <Pressable onPress={() => adjustTrackVolume(track.id, -0.1)} style={({ pressed }) => [pressed && { opacity: 0.6 }]}>
                        <Text style={{ color: colors.muted, fontSize: 12, fontWeight: "700" }}>−</Text>
                      </Pressable>
                      <Text style={{ color: colors.foreground, fontSize: 10, fontWeight: "600", minWidth: 28, textAlign: "center" }}>
                        {Math.round(track.volume * 100)}%
                      </Text>
                      <Pressable onPress={() => adjustTrackVolume(track.id, 0.1)} style={({ pressed }) => [pressed && { opacity: 0.6 }]}>
                        <Text style={{ color: colors.muted, fontSize: 12, fontWeight: "700" }}>+</Text>
                      </Pressable>
                    </View>
                  </View>
                </View>

                {/* Track clips area */}
                <View style={st.trackClipsArea}>
                  {track.clips.map((clip) => renderClip(track, clip))}
                  {track.clips.length === 0 && (
                    <View style={st.emptyTrack}>
                      <Text style={{ color: colors.muted, fontSize: 11 }}>空のトラック</Text>
                    </View>
                  )}
                </View>
              </View>
            ))}

            {/* Text overlays row (under video section) */}
            {textOverlays.length > 0 && (
              <View style={[st.trackRow, { borderBottomColor: colors.border }]}>
                <View style={[st.trackHeader, { backgroundColor: "rgba(232,121,249,0.08)", borderRightColor: colors.border }]}>
                  <View style={st.trackLabelRow}>
                    <IconSymbol name="textformat" size={14} color="#E879F9" />
                    <Text style={[st.trackLabel, { color: colors.foreground }]} numberOfLines={1}>
                      テキスト
                    </Text>
                  </View>
                </View>
                <View style={st.trackClipsArea}>
                  {textOverlays.map((overlay) => renderTextClip(overlay))}
                </View>
              </View>
            )}

            {/* Audio section label */}
            {audioTracks.length > 0 && (
              <View style={[st.sectionLabel, { borderBottomColor: colors.border }]}>
                <Text style={[st.sectionLabelText, { color: colors.muted }]}>音声</Text>
              </View>
            )}

            {/* Audio tracks */}
            {audioTracks.map((track) => (
              <View key={track.id} style={[st.trackRow, { borderBottomColor: colors.border }]}>
                {/* Track header */}
                <View style={[st.trackHeader, { backgroundColor: `${track.color}15`, borderRightColor: colors.border }]}>
                  <View style={st.trackLabelRow}>
                    <IconSymbol name={getTrackIcon(track.type)} size={14} color={track.color} />
                    <Text style={[st.trackLabel, { color: colors.foreground }]} numberOfLines={1}>
                      {track.label}
                    </Text>
                  </View>
                  <View style={st.trackControls}>
                    <Pressable
                      onPress={() => toggleMute(track.id)}
                      style={({ pressed }) => [
                        st.trackCtrlBtn,
                        track.isMuted && { backgroundColor: `${colors.error}30` },
                        pressed && { opacity: 0.6 },
                      ]}
                    >
                      <IconSymbol
                        name={track.isMuted ? "speaker.slash" : "speaker.wave.2"}
                        size={12}
                        color={track.isMuted ? colors.error : colors.muted}
                      />
                    </Pressable>
                    <Pressable
                      onPress={() => toggleSolo(track.id)}
                      style={({ pressed }) => [
                        st.trackCtrlBtn,
                        track.isSolo && { backgroundColor: `${colors.warning}30` },
                        pressed && { opacity: 0.6 },
                      ]}
                    >
                      <Text style={{ fontSize: 10, fontWeight: "800", color: track.isSolo ? colors.warning : colors.muted }}>S</Text>
                    </Pressable>
                    <View style={st.volumeRow}>
                      <Pressable onPress={() => adjustTrackVolume(track.id, -0.1)} style={({ pressed }) => [pressed && { opacity: 0.6 }]}>
                        <Text style={{ color: colors.muted, fontSize: 12, fontWeight: "700" }}>−</Text>
                      </Pressable>
                      <Text style={{ color: colors.foreground, fontSize: 10, fontWeight: "600", minWidth: 28, textAlign: "center" }}>
                        {Math.round(track.volume * 100)}%
                      </Text>
                      <Pressable onPress={() => adjustTrackVolume(track.id, 0.1)} style={({ pressed }) => [pressed && { opacity: 0.6 }]}>
                        <Text style={{ color: colors.muted, fontSize: 12, fontWeight: "700" }}>+</Text>
                      </Pressable>
                    </View>
                  </View>
                </View>

                {/* Track clips area */}
                <View style={st.trackClipsArea}>
                  {track.clips.map((clip) => renderClip(track, clip))}
                  {track.clips.length === 0 && (
                    <View style={st.emptyTrack}>
                      <Text style={{ color: colors.muted, fontSize: 11 }}>空のトラック</Text>
                    </View>
                  )}
                </View>
              </View>
            ))}
          </ScrollView>
        </View>
      </ScrollView>

      {/* Selected clip controls */}
      {selectedClipId && (() => {
        let selectedTrack: TimelineTrack | undefined;
        let selectedClip: TimelineClip | undefined;
        for (const t of tracks) {
          const c = t.clips.find((cl) => cl.id === selectedClipId);
          if (c) { selectedTrack = t; selectedClip = c; break; }
        }
        if (!selectedTrack || !selectedClip) return null;

        // Check if playhead is within this clip for split
        const clipStart = selectedClip.timelineOffset;
        const clipEnd = selectedClip.timelineOffset + ((selectedClip.trimEnd - selectedClip.trimStart) / selectedClip.speed);
        const canSplit = currentTime > clipStart && currentTime < clipEnd;

        return (
          <View style={[st.clipControls, { backgroundColor: colors.background, borderTopColor: colors.border }]}>
            <View style={st.clipControlsHeader}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View style={[st.clipColorDot, { backgroundColor: selectedTrack.color }]} />
                <Text style={[st.clipControlsTitle, { color: colors.foreground }]} numberOfLines={1}>
                  {selectedClip.name}
                </Text>
              </View>
              <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                {/* Split button */}
                {canSplit && (
                  <Pressable
                    onPress={() => splitClipAtPlayhead(selectedTrack!.id, selectedClip!.id)}
                    style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.primary}15`, borderColor: colors.primary }, pressed && { opacity: 0.7 }]}
                  >
                    <IconSymbol name="divide" size={11} color={colors.primary} />
                    <Text style={{ color: colors.primary, fontSize: 9, fontWeight: "600" }}>分割</Text>
                  </Pressable>
                )}
                {/* Cut button */}
                <Pressable
                  onPress={() => cutClip(selectedTrack!.id, selectedClip!.id)}
                  style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.warning}15`, borderColor: colors.warning }, pressed && { opacity: 0.7 }]}
                >
                  <IconSymbol name="scissors" size={11} color={colors.warning} />
                  <Text style={{ color: colors.warning, fontSize: 9, fontWeight: "600" }}>カット</Text>
                </Pressable>
                {/* Copy button */}
                <Pressable
                  onPress={() => copyClip(selectedTrack!.id, selectedClip!.id)}
                  style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.muted}15`, borderColor: colors.muted }, pressed && { opacity: 0.7 }]}
                >
                  <IconSymbol name="doc.on.doc" size={11} color={colors.muted} />
                  <Text style={{ color: colors.muted, fontSize: 9, fontWeight: "600" }}>コピー</Text>
                </Pressable>
                {/* Paste button */}
                {clipboard && (
                  <Pressable
                    onPress={() => pasteClip(selectedTrack!.id)}
                    style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.success}15`, borderColor: colors.success }, pressed && { opacity: 0.7 }]}
                  >
                    <IconSymbol name="doc.on.clipboard" size={11} color={colors.success} />
                    <Text style={{ color: colors.success, fontSize: 9, fontWeight: "600" }}>ペースト</Text>
                  </Pressable>
                )}
                {/* Delete button */}
                <Pressable
                  onPress={() => removeTrack(selectedTrack!.id)}
                  style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.error}15`, borderColor: colors.error }, pressed && { opacity: 0.7 }]}
                >
                  <IconSymbol name="trash" size={11} color={colors.error} />
                  <Text style={{ color: colors.error, fontSize: 9, fontWeight: "600" }}>削除</Text>
                </Pressable>
                <Pressable onPress={() => onClipSelect?.("", "")} style={({ pressed }) => [pressed && { opacity: 0.6 }]}>
                  <IconSymbol name="xmark" size={16} color={colors.muted} />
                </Pressable>
              </View>
            </View>
            <View style={st.clipControlsRow}>
              <View style={st.clipControlItem}>
                <Text style={[st.clipControlLabel, { color: colors.muted }]}>速度</Text>
                <View style={st.clipControlBtns}>
                  <Pressable
                    onPress={() => adjustClipSpeed(selectedTrack!.id, selectedClip!.id, selectedClip!.speed - 0.25)}
                    style={({ pressed }) => [st.miniBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}
                  >
                    <Text style={{ color: colors.foreground, fontWeight: "700" }}>−</Text>
                  </Pressable>
                  <Text style={[st.clipControlValue, { color: colors.primary }]}>{selectedClip.speed}x</Text>
                  <Pressable
                    onPress={() => adjustClipSpeed(selectedTrack!.id, selectedClip!.id, selectedClip!.speed + 0.25)}
                    style={({ pressed }) => [st.miniBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}
                  >
                    <Text style={{ color: colors.foreground, fontWeight: "700" }}>+</Text>
                  </Pressable>
                </View>
              </View>
              <View style={st.clipControlItem}>
                <Text style={[st.clipControlLabel, { color: colors.muted }]}>音量</Text>
                <View style={st.clipControlBtns}>
                  <Pressable
                    onPress={() => adjustClipVolume(selectedTrack!.id, selectedClip!.id, -0.1)}
                    style={({ pressed }) => [st.miniBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}
                  >
                    <Text style={{ color: colors.foreground, fontWeight: "700" }}>−</Text>
                  </Pressable>
                  <Text style={[st.clipControlValue, { color: colors.primary }]}>{Math.round(selectedClip.volume * 100)}%</Text>
                  <Pressable
                    onPress={() => adjustClipVolume(selectedTrack!.id, selectedClip!.id, 0.1)}
                    style={({ pressed }) => [st.miniBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}
                  >
                    <Text style={{ color: colors.foreground, fontWeight: "700" }}>+</Text>
                  </Pressable>
                </View>
              </View>
              <View style={st.clipControlItem}>
                <Text style={[st.clipControlLabel, { color: colors.muted }]}>トリム</Text>
                <Text style={[st.clipControlValue, { color: colors.foreground, fontSize: 10 }]}>
                  {formatTime(selectedClip.trimStart)} - {formatTime(selectedClip.trimEnd)}
                </Text>
              </View>
              <View style={st.clipControlItem}>
                <Text style={[st.clipControlLabel, { color: colors.muted }]}>長さ</Text>
                <Text style={[st.clipControlValue, { color: colors.foreground }]}>
                  {formatTime((selectedClip.trimEnd - selectedClip.trimStart) / selectedClip.speed)}
                </Text>
              </View>
            </View>
          </View>
        );
      })()}

      {/* Add track buttons */}
      <View style={[st.addTrackRow, { borderTopColor: colors.border }]}>
        <Pressable
          onPress={() => addTrack("video")}
          style={({ pressed }) => [st.addTrackBtn, { backgroundColor: `${colors.primary}15`, borderColor: colors.primary }, pressed && { opacity: 0.7 }]}
        >
          <IconSymbol name="film" size={14} color={colors.primary} />
          <Text style={{ color: colors.primary, fontSize: 11, fontWeight: "600" }}>動画追加</Text>
        </Pressable>
        <Pressable
          onPress={() => addTrack("audio")}
          style={({ pressed }) => [st.addTrackBtn, { backgroundColor: `${colors.warning}15`, borderColor: colors.warning }, pressed && { opacity: 0.7 }]}
        >
          <IconSymbol name="waveform" size={14} color={colors.warning} />
          <Text style={{ color: colors.warning, fontSize: 11, fontWeight: "600" }}>音声追加</Text>
        </Pressable>
        <Pressable
          onPress={() => addTrack("bgm")}
          style={({ pressed }) => [st.addTrackBtn, { backgroundColor: `${colors.success}15`, borderColor: colors.success }, pressed && { opacity: 0.7 }]}
        >
          <IconSymbol name="music.note" size={14} color={colors.success} />
          <Text style={{ color: colors.success, fontSize: 11, fontWeight: "600" }}>BGM追加</Text>
        </Pressable>
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  container: {
    borderTopWidth: 0.5,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 0.5,
  },
  headerTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  snapSwitch: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 14,
    borderWidth: 1,
    marginRight: 4,
  },
  snapDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1,
  },
  snapLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  zoomBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  zoomLabel: {
    fontSize: 11,
    fontWeight: "600",
    minWidth: 32,
    textAlign: "center",
  },
  scrollH: {
    maxHeight: 320,
  },
  ruler: {
    height: 28,
    position: "relative",
    borderBottomWidth: 0.5,
  },
  rulerMark: {
    position: "absolute",
    top: 0,
    alignItems: "center",
  },
  rulerLine: {
    width: 1,
    height: 8,
  },
  rulerText: {
    fontSize: 9,
    fontWeight: "500",
    marginTop: 1,
  },
  pinchHint: {
    position: "absolute",
    right: 8,
    top: 6,
  },
  pinchHintText: {
    fontSize: 8,
    fontWeight: "500",
  },
  sectionLabel: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderBottomWidth: 0.5,
  },
  sectionLabelText: {
    fontSize: 10,
    fontWeight: "800",
    textTransform: "uppercase",
    letterSpacing: 1.5,
  },
  tracksScroll: {
    maxHeight: TRACKS_MAX_HEIGHT,
  },
  markerLane: {
    position: "relative",
    borderBottomWidth: 0.5,
  },
  // Zero-width anchor at the marker's exact time; the flag hangs to one side of it
  markerAnchor: {
    position: "absolute",
    width: 0,
    height: MARKER_ROW_HEIGHT - 2,
  },
  markerPole: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: -1,
    width: 2,
  },
  markerFlag: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: MARKER_FLAG_WIDTH,
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 4,
    borderWidth: 1,
  },
  markerFlagRightward: {
    left: 0,
    borderTopRightRadius: 8,
    borderBottomRightRadius: 8,
  },
  markerFlagLeftward: {
    right: 0,
    borderTopLeftRadius: 8,
    borderBottomLeftRadius: 8,
  },
  markerTick: {
    position: "absolute",
    width: 2,
    height: MARKER_TICK_STRIP_HEIGHT - 1,
  },
  markerSwatch: {
    width: 7,
    height: 7,
    borderWidth: 0.5,
    transform: [{ rotate: "45deg" }],
  },
  markerLabel: {
    flex: 1,
    fontSize: 9,
    fontWeight: "600",
  },
  markerTime: {
    fontSize: 8,
    fontWeight: "500",
  },
  trackRow: {
    flexDirection: "row",
    minHeight: TRACK_ROW_HEIGHT,
    borderBottomWidth: 0.5,
  },
  trackHeader: {
    width: 120,
    padding: 6,
    borderRightWidth: 0.5,
    justifyContent: "center",
  },
  trackLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginBottom: 4,
  },
  trackLabel: {
    fontSize: 11,
    fontWeight: "600",
    flex: 1,
  },
  trackControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  trackCtrlBtn: {
    width: 20,
    height: 20,
    borderRadius: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  volumeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  trackClipsArea: {
    flex: 1,
    position: "relative",
    paddingVertical: 4,
  },
  clipOuter: {
    position: "absolute",
    top: 2,
    bottom: 2,
    flexDirection: "row",
    alignItems: "stretch",
  },
  // Invisible large hit area for trim handles
  trimHandleHitArea: {
    position: "absolute",
    top: -4,
    bottom: -4,
    width: HANDLE_HIT_SLOP + 14,
    zIndex: 50,
    alignItems: "center",
    justifyContent: "center",
    // Ensure touch target is large enough on web
    ...(Platform.OS === "web" ? { cursor: "col-resize" as any } : {}),
  },
  // Visible trim handle bar
  trimHandleVisible: {
    width: 10,
    height: "100%",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
  },
  trimHandleLeftShape: {
    borderTopLeftRadius: 6,
    borderBottomLeftRadius: 6,
    borderTopRightRadius: 0,
    borderBottomRightRadius: 0,
  },
  trimHandleRightShape: {
    borderTopRightRadius: 6,
    borderBottomRightRadius: 6,
    borderTopLeftRadius: 0,
    borderBottomLeftRadius: 0,
  },
  trimHandleBar: {
    width: 2,
    height: 14,
    borderRadius: 1,
    backgroundColor: "rgba(255,255,255,0.7)",
  },
  clipBody: {
    flex: 1,
    borderWidth: 1.5,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 4,
    justifyContent: "center",
    overflow: "hidden",
  },
  clipName: {
    fontSize: 11,
    fontWeight: "700",
  },
  clipInfo: {
    flexDirection: "row",
    gap: 4,
    marginTop: 1,
  },
  clipDuration: {
    fontSize: 9,
    fontWeight: "500",
  },
  clipSpeed: {
    fontSize: 9,
    fontWeight: "700",
  },
  keyframeDots: {
    position: "absolute",
    bottom: 1,
    left: 0,
    right: 0,
    height: 8,
  },
  keyframeDiamond: {
    position: "absolute",
    width: 6,
    height: 6,
    transform: [{ rotate: "45deg" }],
    bottom: 1,
    marginLeft: -3,
  },
  transitionBadge: {
    position: "absolute",
    top: 2,
    left: 2,
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 4,
    zIndex: 10,
  },
  transitionBadgeText: {
    fontSize: 7,
    fontWeight: "700",
    color: "#FFFFFF",
  },
  waveformContainer: {
    position: "absolute",
    bottom: 2,
    left: 4,
    right: 4,
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "space-between",
    height: WAVEFORM_HEIGHT,
    overflow: "hidden",
  },
  waveformBar: {
    width: 2,
    borderRadius: 1,
  },
  movingIndicator: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
  },
  emptyTrack: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  // Text overlay clips
  textClipOuter: {
    position: "absolute",
    top: 4,
    bottom: 4,
  },
  textClipBody: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    justifyContent: "center",
    borderStyle: "dashed",
  },
  textClipContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  textClipLabel: {
    fontSize: 9,
    fontWeight: "600",
    flex: 1,
  },
  textClipTime: {
    fontSize: 8,
    fontWeight: "500",
    marginTop: 1,
  },
  // Clip controls
  clipControls: {
    padding: 10,
    borderTopWidth: 0.5,
  },
  clipControlsHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 8,
  },
  clipColorDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  clipControlsTitle: {
    fontSize: 13,
    fontWeight: "600",
    maxWidth: 120,
  },
  actionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 5,
    borderWidth: 1,
  },
  clipControlsRow: {
    flexDirection: "row",
    gap: 16,
  },
  clipControlItem: {
    alignItems: "center",
    gap: 4,
  },
  clipControlLabel: {
    fontSize: 10,
    fontWeight: "500",
  },
  clipControlBtns: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  clipControlValue: {
    fontSize: 13,
    fontWeight: "700",
    minWidth: 36,
    textAlign: "center",
  },
  miniBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  addTrackRow: {
    flexDirection: "row",
    gap: 8,
    padding: 8,
    borderTopWidth: 0.5,
  },
  addTrackBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  // Playhead styles - YELLOW
  playhead: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 2,
    zIndex: 50,
    alignItems: "center",
  },
  playheadHead: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: PLAYHEAD_COLOR,
    marginTop: 0,
    marginLeft: -7,
    ...(Platform.OS === "web" ? { cursor: "grab" as any } : {}),
  },
  playheadLine: {
    width: 2,
    flex: 1,
    backgroundColor: PLAYHEAD_COLOR,
  },
});
