import { useRef, useState, useCallback, useEffect, useMemo } from "react";
import {
  Text,
  View,
  Pressable,
  StyleSheet,
  ScrollView,
  Platform,
  Dimensions,
  ActivityIndicator,
  Image,
  AppState,
} from "react-native";
import { useRouter } from "expo-router";
import { VideoView, useVideoPlayer } from "expo-video";
import * as Haptics from "expo-haptics";
import * as ScreenOrientation from "expo-screen-orientation";
import { useFocusEffect, useIsFocused } from "@react-navigation/native";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
} from "react-native-reanimated";

import { ScreenContainer } from "@/components/screen-container";
import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import { createEditorPausedFramePreview } from "@/lib/preview/paused-frame-service";
import type { PausedFrameState } from "@/lib/preview/paused-frame";
import { pickedVideoDuration } from "@/lib/media-duration";
import { listenForEditorShortcuts, type EditorShortcutActions } from "@/lib/editor-shortcuts";
import { useEditor } from "@/lib/editor-context";
import { useOrientation } from "@/hooks/use-orientation";
import { buildApplyUpdates, buildSyncPayload, deriveForKey, editFirstVideoClip, legacyFromTracks, pickSyncFields, transitionPanelState, type EditorLocalState, type SyncFields } from "@/lib/editor-sync";
import { launchImageLibraryAsync } from "expo-image-picker";
import { MultiTrackTimeline } from "@/components/multi-track-timeline";
import { applySlip, planSlipSeek, resolveSlipSeek, type SlipCommand, type SlipSeek } from "@/lib/timeline-slip";
import { activeClipPlaybackRate, clipSpeed, resolvePlaybackTimelinePosition, sanitizeSourceTime, timelineToSourceTime } from "@/lib/timeline-seek";
import { rulerTimelineDuration } from "@/lib/timeline-ruler";
import { seekVideoPlayer } from "@/lib/video-player-seek";
import type { TimelineTrack, TransitionType, ClipTransition, Keyframe, KeyframeProperty, SpeedCurve, TextAnimationType, VideoEffect, ColorAdjustments, ColorAdjustmentKey, BlendMode, ChromaKeySettings, TimelineMarker, LoudnessTarget } from "@/lib/editor-context";
import { getSpeedAtPosition,FONT_FAMILIES, ASPECT_RATIO_PRESETS, DEFAULT_COLOR_ADJUSTMENTS } from "@/lib/editor-context";
import { AudioMixerPanel, LoudnessPanel } from "@/components/editor/audio-panels";
import { EffectsPanel, ColorPanel } from "@/components/editor/look-panels";
import { FilterPanel } from "@/components/editor/filter-panel";
import { StickerPanel } from "@/components/editor/sticker-panel";
import { TrimPanel, SpeedPanel } from "@/components/editor/timing-panels";
import { BgmPanel } from "@/components/editor/bgm-panel";
import { FramePanel } from "@/components/editor/frame-panel";
import { TextPanel } from "@/components/editor/text-panel";
import { MaskPanel, FxControlPanel } from "@/components/editor/mask-fx-panels";
import { TransitionPanel } from "@/components/editor/transition-panel";
import { KeyframePanel } from "@/components/editor/keyframe-panel";
import { ClipToolsPanel } from "@/components/editor/clip-tools-panel";
import { AudioToolsPanel } from "@/components/editor/audio-tools-panel";
import { MarkersPanel } from "@/components/editor/markers-panel";
import { FrameStepBar } from "@/components/editor/frame-step-bar";
import { adjacentFrame, applyPreviewRate, createFrameTransport, displayFrame, formatTimecode, gateTimingByPreviewRate, readPlayerTime, resolveTiming, type PreviewSourceState } from "@/lib/editor-timing";

// Web: try a rate on a detached <video> first. expo-video stores any rate it is given while no
// <video> is mounted and assigns it again on mount, where an unsupported one would throw.
let webRateProbe: HTMLVideoElement | null = null;
function webAcceptsRate(rate: number): boolean {
  if (Platform.OS !== "web" || typeof document === "undefined") return true;
  try {
    if (!webRateProbe) webRateProbe = document.createElement("video");
    webRateProbe.playbackRate = rate;
    return true;
  } catch {
    return false;
  }
}

// Filter definitions
const FILTERS = [
  { id: "original", name: "オリジナル", color: "transparent" },
  { id: "vivid", name: "ビビッド", color: "rgba(255,100,100,0.15)" },
  { id: "mono", name: "モノクロ", color: "rgba(128,128,128,0.5)" },
  { id: "sepia", name: "セピア", color: "rgba(180,140,80,0.3)" },
  { id: "warm", name: "ウォーム", color: "rgba(255,180,50,0.2)" },
  { id: "cool", name: "クール", color: "rgba(50,100,255,0.2)" },
  { id: "dramatic", name: "ドラマ", color: "rgba(0,0,0,0.3)" },
  { id: "fade", name: "フェード", color: "rgba(255,255,255,0.25)" },
];

// BGM tracks (placeholder data)
const BGM_TRACKS = [
  { id: "pop1", title: "Happy Vibes", category: "ポップ", duration: 120 },
  { id: "pop2", title: "Summer Day", category: "ポップ", duration: 90 },
  { id: "chill1", title: "Calm Waters", category: "チル", duration: 150 },
  { id: "chill2", title: "Sunset Dream", category: "チル", duration: 180 },
  { id: "epic1", title: "Rise Up", category: "エピック", duration: 100 },
  { id: "epic2", title: "Victory March", category: "エピック", duration: 130 },
  { id: "acoustic1", title: "Morning Coffee", category: "アコースティック", duration: 140 },
  { id: "acoustic2", title: "Gentle Breeze", category: "アコースティック", duration: 110 },
];

type PanelType = "none" | "trim" | "filter" | "text" | "music" | "speed" | "frame" | "transition" | "keyframe" | "effects" | "color" | "clip-tools" | "sticker" | "audio-tools" | "markers" | "mixer" | "mask" | "loudness" | "fx-control";

export default function EditorScreen() {
  const colors = useColors();
  const router = useRouter();
  const { state, dispatch, undo, redo, canUndo, canRedo, flushAutosave } = useEditor();
  // Flush pending autosave when leaving the editor or when the app goes to background.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s !== "active") void flushAutosave();
    });
    return () => {
      sub.remove();
      void flushAutosave();
    };
  }, [flushAutosave]);
  const project = state.currentProject;
  // Local state is derived once per open/undo/redo key; the initial useState values, the
  // re-derive effect and the sync baseline all share it, so opening never dispatches a sync
  // (also under Strict Mode effect replay).
  const derivedRef = useRef<{ key: string; state: EditorLocalState } | null>(null);
  if (project) derivedRef.current = deriveForKey(derivedRef.current, project, `${state.openRevision}:${state.historyRevision}`);
  const initial = derivedRef.current?.state;
  const { orientation, dimensions } = useOrientation();
  const isLandscape = orientation === "landscape";

  const [activePanel, setActivePanel] = useState<PanelType>("none");
  const [selectedFilter, setSelectedFilter] = useState("original");
  const [filterIntensity, setFilterIntensity] = useState(100);
  const [textInput, setTextInput] = useState("");
  const [textColor, setTextColor] = useState("#FFFFFF");
  const [textPosition, setTextPosition] = useState<"top" | "center" | "bottom">("bottom");
  const [textSize, setTextSize] = useState(24);
  const [selectedBgmCategory, setSelectedBgmCategory] = useState("すべて");
  const [selectedBgm, setSelectedBgm] = useState<string | null>(null);
  const [bgmVolume, setBgmVolume] = useState(0.7);

  // Multi-frame state
  const [frameLayout, setFrameLayout] = useState<import("@/lib/editor-context").FrameLayout>(project?.frameLayout ?? "single");
  const [frameSlots, setFrameSlots] = useState<import("@/lib/editor-context").FrameSlot[]>(project?.frameSlots ?? []);

  // Multi-text overlay state
  const [textOverlays, setTextOverlays] = useState<import("@/lib/editor-context").TextOverlay[]>(initial?.textOverlays ?? []);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);

  // Multi-track timeline state
  const [tracks, setTracks] = useState<TimelineTrack[]>(initial?.tracks ?? []);
  // Speed/trim panels show the values stored on the clip they edit (first clip of the first
  // video track, same definition as syncToVideoTrack and the saved project.speed/trim).
  const panelClip = legacyFromTracks(tracks);
  const speed = panelClip.speed ?? project?.speed ?? 1;
  const trimStart = panelClip.trimStart ?? project?.trimStart ?? 0;
  const trimEnd = panelClip.trimEnd ?? project?.trimEnd ?? 0;
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [selectedTransition, setSelectedTransition] = useState<TransitionType>("none");
  const [transitionDuration, setTransitionDuration] = useState(0.5);
  const [activeKeyframeProperty, setActiveKeyframeProperty] = useState<KeyframeProperty>("x");
  const [keyframeEasing, setKeyframeEasing] = useState<Keyframe["easing"]>("linear");
  const [effects, setEffects] = useState<VideoEffect[]>(project?.effects ?? []);
  const [colorAdj, setColorAdj] = useState<ColorAdjustments>(project?.colorAdjustments ?? { ...DEFAULT_COLOR_ADJUSTMENTS });
  const [isFullscreenPreview, setIsFullscreenPreview] = useState(false);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number } | null>(null);
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);

  // Sticker state
  const [stickers, setStickers] = useState<import("@/lib/editor-context").StickerOverlay[]>(initial?.stickers ?? []);
  const [selectedStickerId, setSelectedStickerId] = useState<string | null>(null);

  // Beat markers
  const [beatMarkers, setBeatMarkers] = useState<import("@/lib/editor-context").BeatMarker[]>(initial?.beatMarkers ?? []);

  // Timeline markers
  const [markers, setMarkers] = useState<TimelineMarker[]>(initial?.markers ?? []);
  const [markerColor, setMarkerColor] = useState("#FF3B30");
  const [markerLabel, setMarkerLabel] = useState("");

  // Loudness
  const [loudnessTarget, setLoudnessTarget] = useState<LoudnessTarget>(project?.loudnessSettings?.target ?? "streaming");

  // Current playback position for timeline playhead
  const [currentPlaybackTime, setCurrentPlaybackTime] = useState(0);

  // Helper: speed/trim panels edit the first clip of the first video track (clamped; see lib/editor-sync.ts)
  const syncToVideoTrack = useCallback((updates: { speed?: number; trimStart?: number; trimEnd?: number }) => {
    setTracks((prev) => editFirstVideoClip(prev, updates));
  }, []);

  // Directly-manipulated model state (timeline clips, keyframes, clip tools, "apply to all",
  // overlays, stickers, markers) lives in local state; commit the fields the user changed since
  // they were derived from the project (rules: lib/editor-sync.ts) so autosave persists them.
  const syncBaseline = useRef<SyncFields | null>(null);
  useEffect(() => {
    if (!project) return;
    const local = { tracks, textOverlays, stickers, beatMarkers, markers };
    const payload = buildSyncPayload(local, syncBaseline.current);
    if (!payload) return;
    syncBaseline.current = local;
    dispatch({ type: "SYNC_CURRENT_PROJECT", payload, at: Date.now() });
  }, [tracks, textOverlays, stickers, beatMarkers, markers, dispatch]);

  const panelHeight = useSharedValue(0);
  const panelOpacity = useSharedValue(0);
  const panelAnimStyle = useAnimatedStyle(() => ({
    height: panelHeight.value,
    opacity: panelOpacity.value,
    overflow: "hidden" as const,
  }));

  // Unlock orientation when entering editor, lock back to portrait when leaving
  useFocusEffect(
    useCallback(() => {
      const unlock = async () => {
        if (Platform.OS !== "web") {
          await ScreenOrientation.lockAsync(
            ScreenOrientation.OrientationLock.DEFAULT
          );
        }
      };
      unlock();

      return () => {
        if (Platform.OS !== "web") {
          ScreenOrientation.lockAsync(
            ScreenOrientation.OrientationLock.PORTRAIT_UP
          );
        }
      };
    }, [])
  );

  // Video player
  const player = useVideoPlayer(project?.videoUri ?? "", (p) => {
    p.loop = true;
    // Initial settings will be applied by useEffect after mount
  });
  // Frame stepping / timeline seeking (rules: lib/editor-timing.ts)
  const [transport] = useState(() => createFrameTransport());

  // Apply all effective player state on mount and whenever player changes
  useEffect(() => {
    if (!player) return;
    const applyState = () => {
      try {
        // playbackRate is not set here: on iOS assigning it starts playback. The speed effect
        // below owns it, so this delayed callback cannot restore a stale value.
        player.volume = effectivePlayerState.volume;
        player.muted = effectivePlayerState.muted;
        // This delayed rewind must not undo a frame step / seek the user already made.
        if (effectivePlayerState.trimStart > 0 && !transport.hasSought(player)) {
          player.currentTime = effectivePlayerState.trimStart;
        }
      } catch (e) { /* ignore */ }
      // Also apply to Web DOM video element
      if (Platform.OS === "web") {
        try {
          const videos = document.querySelectorAll("video");
          if (videos.length > 0) {
            const videoEl = videos[0];
            videoEl.volume = effectivePlayerState.volume;
            videoEl.muted = effectivePlayerState.muted;
            if (effectivePlayerState.trimStart > 0 && !transport.hasSought(player)) {
              videoEl.currentTime = effectivePlayerState.trimStart;
            }
          }
        } catch (e) { /* ignore */ }
      }
    };
    // Delay slightly to ensure video element is mounted on Web
    const timer = setTimeout(applyState, 300);
    return () => clearTimeout(timer);
  }, [player]);

  // Playing state is tagged with the player instance it came from, so a source switch that
  // recreates the player never inherits the previous player's isPlaying=true (even for the
  // single render before the subscription effect below re-syncs).
  const [playingState, setPlayingState] = useState<{ player: typeof player | null; isPlaying: boolean }>({
    player: null,
    isPlaying: false,
  });
  const isPlaying = playingState.player === player ? playingState.isPlaying : false;
  useEffect(() => {
    if (!player) {
      setPlayingState({ player: null, isPlaying: false });
      return;
    }
    try {
      setPlayingState({ player, isPlaying: Boolean(player.playing) });
    } catch {
      setPlayingState({ player, isPlaying: false });
    }
    const sub = player.addListener("playingChange", ({ isPlaying: next }) => {
      setPlayingState({ player, isPlaying: Boolean(next) });
    });
    return () => {
      try { sub.remove(); } catch { /* ignore */ }
    };
  }, [player]);

  // (Re-)derive all local mirrors from the project when it is opened and after undo/redo, so a
  // later edit never sends stale local values back over the restored snapshot.
  useEffect(() => {
    const d = derivedRef.current?.state;
    if (!project || !d) return;
    setSelectedFilter(d.selectedFilter);
    setFilterIntensity(d.filterIntensity);
    setTextInput(d.textInput);
    setTextColor(d.textColor);
    setTextPosition(d.textPosition);
    setTextSize(d.textSize);
    setSelectedBgm(d.selectedBgm);
    setBgmVolume(d.bgmVolume);
    setFrameLayout(d.frameLayout);
    setFrameSlots(d.frameSlots);
    setTextOverlays(d.textOverlays);
    setTracks(d.tracks);
    setEffects(d.effects);
    setColorAdj(d.colorAdj);
    setStickers(d.stickers);
    setBeatMarkers(d.beatMarkers);
    setMarkers(d.markers);
    setLoudnessTarget(d.loudnessTarget);
    const tp = transitionPanelState(d.tracks, selectedClipId);
    setSelectedTransition(tp.type);
    setTransitionDuration(tp.duration);
    syncBaseline.current = pickSyncFields(d);
  }, [state.openRevision, state.historyRevision]);

  // ---- Sync timeline track state to video player ----

  // Compute effective volume and speed from tracks
  const effectivePlayerState = useMemo(() => {
    // Find the first visible video track (skip hidden ones)
    const videoTracks = tracks.filter((t) => t.type === "video");
    const visibleVideoTrack = videoTracks.find((t) => !t.isHidden) ?? null;
    const audioTrack = tracks.find((t) => t.type === "audio");

    // Determine if any track is in solo mode
    const hasSolo = tracks.some((t) => t.isSolo);

    // Video track speed (from first visible video track's first clip)
    let videoSpeed = 1.0;
    let videoTrimStart = 0;
    let videoTrimEnd = project?.duration ?? 0;
    let activeVideoUri = project?.videoUri ?? "";
    let videoHidden = !visibleVideoTrack; // true if all video tracks are hidden

    if (visibleVideoTrack && visibleVideoTrack.clips.length > 0) {
      const clip = visibleVideoTrack.clips[0];
      videoSpeed = clipSpeed(clip);
      videoTrimStart = clip.trimStart;
      videoTrimEnd = clip.trimEnd;
      activeVideoUri = clip.sourceUri;
    }

    // Audio mute is controlled only by audio track's isMuted
    let audioVolume = 1.0;
    if (audioTrack) {
      const isAudioActive = hasSolo ? audioTrack.isSolo : !audioTrack.isMuted;
      if (!isAudioActive) {
        audioVolume = 0;
      } else {
        const clipVol = audioTrack.clips.length > 0 ? audioTrack.clips[0].volume : 1.0;
        audioVolume = audioTrack.volume * clipVol;
      }
    }

    // Final volume is based on audio track only (video track visibility doesn't affect audio)
    let finalVolume = audioVolume;

    // All audio muted only if audio track is muted
    const allMuted = audioVolume === 0;

    return {
      speed: videoSpeed,
      volume: Math.max(0, Math.min(1, finalVolume)),
      muted: allMuted,
      trimStart: sanitizeSourceTime(videoTrimStart),
      trimEnd: sanitizeSourceTime(videoTrimEnd),
      videoHidden,
      activeVideoUri,
    };
  }, [tracks, project?.duration, project?.videoUri]);

  // Helper: find the underlying HTML5 <video> element on Web for direct DOM access
  const getWebVideoElement = useCallback((): HTMLVideoElement | null => {
    if (Platform.OS !== "web") return null;
    try {
      const videos = document.querySelectorAll("video");
      return videos.length > 0 ? videos[0] : null;
    } catch {
      return null;
    }
  }, []);

  // Video clip the player is in. Split clips share one source, so a source time can belong to
  // several clips; seeking and playback set this so the playhead stays on the right one.
  // The ref is read by the polling loop; the state drives the active clip's playback rate.
  const activeVideoClipIdRef = useRef<string | null>(null);
  const [activeVideoClipId, setActiveVideoClipId] = useState<string | null>(null);
  const setActiveVideoClip = useCallback((id: string) => {
    activeVideoClipIdRef.current = id;
    setActiveVideoClipId(id);
  }, []);
  const playbackRate = useMemo(() => {
    const videoTrack = tracks.find((t) => t.type === "video" && !t.isHidden);
    return activeClipPlaybackRate(videoTrack?.clips ?? [], activeVideoClipId, effectivePlayerState.speed);
  }, [tracks, activeVideoClipId, effectivePlayerState.speed]);

  // A clip rate the preview refused (it then plays at 1x). Only the preview changes: the stored
  // clip speed is never touched.
  const [rateRefusal, setRateRefusal] = useState<{ player: typeof player; rate: number } | null>(null);

  // Apply speed changes to player (rate of the clip being played)
  useEffect(() => {
    if (!player || !Number.isFinite(playbackRate) || playbackRate <= 0) return;
    // On iOS, assigning playbackRate sets AVPlayer.rate and starts a paused player, so only
    // assign while playing. isPlaying is always scoped to the current player instance.
    let assignPlayer = false;
    if (isPlaying) {
      try {
        assignPlayer = Platform.OS !== "ios" || player.playing;
      } catch (e) { /* player released */ }
    }
    // Native with nothing to assign learns nothing new, so the last verdict stands.
    if (!assignPlayer && Platform.OS !== "web") return;
    // Also apply directly to DOM video element on Web
    const applied = applyPreviewRate(
      [assignPlayer ? player : null, getWebVideoElement()],
      playbackRate,
      { platform: Platform.OS, accepts: webAcceptsRate },
    );
    setRateRefusal(applied ? null : { player, rate: playbackRate });
  }, [player, isPlaying, playbackRate, getWebVideoElement]);

  // Apply volume changes to player
  useEffect(() => {
    if (!player) return;
    try {
      player.volume = effectivePlayerState.volume;
      player.muted = effectivePlayerState.muted;
    } catch (e) { /* ignore */ }
    // Also apply directly to DOM video element on Web
    const videoEl = getWebVideoElement();
    if (videoEl) {
      videoEl.volume = effectivePlayerState.volume;
      videoEl.muted = effectivePlayerState.muted;
    }
  }, [player, effectivePlayerState.volume, effectivePlayerState.muted, getWebVideoElement]);

  // Set by a slip commit for the effects below. `seek` is null when the slipped clip is not
  // the one the preview player shows, so the player must not move at all.
  const slipSeekRef = useRef<{ seek: SlipSeek | null } | null>(null);

  // Apply trim changes: seek to trimStart when trim changes. A slip is handled below instead.
  useEffect(() => {
    if (!player || slipSeekRef.current) return;
    seekVideoPlayer(effectivePlayerState.trimStart, player, getWebVideoElement());
  }, [player, effectivePlayerState.trimStart, getWebVideoElement]);

  // A slip of the previewed clip seeks within its new source range so the timeline playhead
  // stays put. The plan only belongs to the very next tracks change (declared after the effect above).
  useEffect(() => {
    const slip = slipSeekRef.current;
    slipSeekRef.current = null;
    if (!slip?.seek || !player) return;
    const sourceTime = resolveSlipSeek(slip.seek, tracks);
    if (sourceTime === null) return;
    seekVideoPlayer(sourceTime, player, getWebVideoElement());
    setCurrentPlaybackTime(slip.seek.timelineTime);
  }, [tracks, player, getWebVideoElement]);

  // ---- Timeline timecode / frame stepping ----
  const [previewSource, setPreviewSource] = useState<(PreviewSourceState & { player: typeof player }) | null>(null);
  useEffect(() => {
    let loaded = false;
    const read = () => {
      try {
        const status = player.status;
        // Seeking re-buffers briefly ("loading"); that does not unload an already loaded source.
        if (status === "readyToPlay") loaded = true;
        else if (status !== "loading") loaded = false;
        const next = { player, ready: loaded, failed: status === "error", duration: player.duration };
        setPreviewSource((prev) =>
          prev && prev.player === player && prev.ready === next.ready && prev.failed === next.failed && Object.is(prev.duration, next.duration)
            ? prev
            : next
        );
      } catch (e) { /* player released */ }
    };
    read();
    const interval = setInterval(read, 100);
    return () => clearInterval(interval);
  }, [player]);

  const loadedSource = previewSource?.player === player ? previewSource : null;
  const resolvedTiming = useMemo(
    () => resolveTiming(tracks, project?.videoUri ?? "", loadedSource ?? { ready: false, failed: false, duration: 0 }),
    [tracks, project?.videoUri, loadedSource],
  );
  const timing = gateTimingByPreviewRate(resolvedTiming, rateRefusal?.player === player ? rateRefusal.rate : null);
  const timingMap = timing.map;

  // A held seek target is only valid for this project, player and mapping, and only while paused.
  useEffect(() => () => transport.cancel(), [transport, player, project?.id, timingMap?.key]);
  useEffect(() => {
    const sub = player.addListener("playingChange", (event) => {
      if (event.isPlaying) transport.cancel();
    });
    return () => {
      try { sub.remove(); } catch { /* ignore */ }
    };
  }, [player, transport]);

  // While the position is unreadable, currentPlaybackTime keeps its last safe value.
  const [timeUnreadable, setTimeUnreadable] = useState(false);

  // Enforce the active clip's trim boundaries during playback & update playhead position
  useEffect(() => {
    if (!player) return;
    const interval = setInterval(() => {
      try {
        const videoEl = getWebVideoElement();
        // With a trusted mapping the position comes from the bound player: the first <video> in
        // the document is not necessarily this preview.
        const currentTime = readPlayerTime((timingMap ? null : videoEl) ?? player);
        setTimeUnreadable(currentTime === null);
        if (currentTime === null) return;
        // A held frame step / seek target wins over the player's rounded or not-yet-updated
        // report. It also suspends trim enforcement, since isPlaying can lag a step's pause.
        if (timingMap && transport.hasClaim()) {
          const held = transport.observe(player, timingMap);
          if (held !== null && transport.hasClaim()) {
            setCurrentPlaybackTime(held);
            return;
          }
        }
        const videoTrack = tracks.find((t) => t.type === "video" && !t.isHidden);
        // Bounds are enforced only while playing.
        const pos = resolvePlaybackTimelinePosition(currentTime, videoTrack?.clips ?? [], activeVideoClipIdRef.current, isPlaying);
        if (pos.clip && pos.clip.id !== activeVideoClipIdRef.current) setActiveVideoClip(pos.clip.id);
        if (pos.seekSourceTime !== undefined) {
          seekVideoPlayer(pos.seekSourceTime, player, videoEl);
        }
        setCurrentPlaybackTime(pos.timelineTime);
      } catch (e) {
        // ignore
      }
    }, 100);
    return () => clearInterval(interval);
  }, [player, isPlaying, getWebVideoElement, tracks, setActiveVideoClip, timingMap, transport]);

  // Null also while the player's position is unreadable: no readout or frame stepping.
  const transportMap = timeUnreadable ? null : timingMap;

  // Seek by timeline time: the player runs on source time, so apply the inverse of the
  // playhead conversion above. With a frame mapping the transport holds the exact target;
  // otherwise (several clips, speed curve, ...) the clip under `time` is sought directly.
  const seekToTimelineTime = useCallback((time: number) => {
    const videoTrack = tracks.find((t) => t.type === "video" && !t.isHidden);
    const { clip, sourceTime } = timelineToSourceTime(videoTrack?.clips ?? [], time);
    if (clip) setActiveVideoClip(clip.id);
    if (transportMap) {
      const sought = transport.seek(player, transportMap, time);
      if (sought !== null) setCurrentPlaybackTime(sought);
      return;
    }
    transport.cancel();
    seekVideoPlayer(sourceTime, player, getWebVideoElement());
    setCurrentPlaybackTime(sanitizeSourceTime(time));
  }, [player, getWebVideoElement, tracks, setActiveVideoClip, transport, transportMap]);

  const stepFrame = useCallback((direction: -1 | 1) => {
    if (!transportMap) return;
    const time = transport.step(player, transportMap, direction);
    if (time !== null) setCurrentPlaybackTime(time);
  }, [player, transport, transportMap]);


  const togglePlay = useCallback(() => {
    if (Platform.OS !== "web") {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    }
    if (isPlaying) {
      player.pause();
    } else {
      transport.cancel();
      player.play();
    }
  }, [isPlaying, player, transport]);

  // Web keyboard shortcuts, active only while this screen is in front.
  const shortcutActions = useRef<EditorShortcutActions | null>(null);
  shortcutActions.current = project ? { togglePlay, undo, redo, canUndo, canRedo } : null;
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "web") return;
      return listenForEditorShortcuts(window, () => shortcutActions.current);
    }, [])
  );

  const openPanel = useCallback(
    (panel: PanelType) => {
      if (Platform.OS !== "web") {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
      if (activePanel === panel) {
        setActivePanel("none");
        panelOpacity.value = withTiming(0, { duration: 150 });
        panelHeight.value = withTiming(0, { duration: 250 });
      } else {
        setActivePanel(panel);
        panelHeight.value = withTiming(isLandscape ? 240 : 300, { duration: 280 });
        panelOpacity.value = withTiming(1, { duration: 200 });
      }
    },
    [activePanel, panelHeight, panelOpacity, isLandscape]
  );

  // Latest local values, read by applyChanges at call time (never a stale closure).
  const latestLocal = useRef<EditorLocalState | null>(null);
  latestLocal.current = {
    tracks, textOverlays, stickers, beatMarkers, markers,
    trimStart, trimEnd, speed,
    selectedFilter, filterIntensity, textInput, textColor, textPosition, textSize,
    selectedBgm, bgmVolume, frameLayout, frameSlots, effects, colorAdj, loudnessTarget,
  };

  const applyChanges = useCallback(() => {
    if (!project || !latestLocal.current) return;
    if (Platform.OS !== "web") {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }

    const local = latestLocal.current;
    const updates = buildApplyUpdates(local, {
      filterName: (id) => FILTERS.find((f) => f.id === id)?.name ?? "",
      bgm: (id) => BGM_TRACKS.find((t) => t.id === id),
    }, project.bgmTrack);
    // Apply also commits the live fields; they are now the sync baseline.
    syncBaseline.current = pickSyncFields(local);

    dispatch({ type: "UPDATE_CURRENT_PROJECT", payload: updates });
    setActivePanel("none");
    panelOpacity.value = withTiming(0, { duration: 150 });
    panelHeight.value = withTiming(0, { duration: 250 });
  }, [project, dispatch, panelOpacity, panelHeight]);

  const commitSlip = useCallback((command: SlipCommand) => {
    const current = latestLocal.current?.tracks;
    const videoUri = project?.videoUri ?? "";
    if (!current || applySlip(current, command, videoUri) === current) return;
    let playerTime = Number.NaN;
    try {
      playerTime = getWebVideoElement()?.currentTime ?? player.currentTime;
    } catch { /* player not ready: no live seek */ }
    // Only the clip the preview shows (active clip, player's source) may move the player.
    slipSeekRef.current = {
      seek: planSlipSeek(current, command, playerTime, videoUri, {
        activeClipId: activeVideoClipIdRef.current,
        playerSourceUri: videoUri,
      }),
    };
    setTracks((prev) => applySlip(prev, command, videoUri));
  }, [player, project?.videoUri, getWebVideoElement]);

  const previewWidthRef = useRef(0);

  const goToExport = useCallback(() => {
    if (Platform.OS !== "web") {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
    applyChanges();
    router.push({
      pathname: "/export",
      params: previewWidthRef.current > 0 ? { previewWidth: String(Math.round(previewWidthRef.current)) } : {},
    } as any);
  }, [applyChanges, router]);

  // Timeline length in output time: speed changes stretch/shrink clips beyond the source duration.
  const timelineTotalDuration = rulerTimelineDuration(tracks, project?.duration ?? 0);

  if (!project) {
    return (
      <ScreenContainer containerClassName="bg-background" edges={["top", "bottom", "left", "right"]}>
        <View style={styles.errorContainer}>
          <Text style={[styles.errorText, { color: colors.muted }]}>
            プロジェクトが選択されていません
          </Text>
          <Pressable
            onPress={() => router.back()}
            style={({ pressed }) => [
              styles.backButton,
              { backgroundColor: colors.surface },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text style={{ color: colors.primary, fontWeight: "600" }}>戻る</Text>
          </Pressable>
        </View>
      </ScreenContainer>
    );
  }

  const filterOverlay = FILTERS.find((f) => f.id === selectedFilter);

  // ---- Shared sub-components ----

  // Preview zoom state
  const [previewScale, setPreviewScale] = useState(1);
  const pinchStartScale = useRef(1);

  const isFocused = useIsFocused();
  const previewRef = useRef<ReturnType<typeof createEditorPausedFramePreview> | null>(null);
  const frameProjectRef = useRef<typeof project>(null);
  const [pausedFrame, setPausedFrame] = useState<PausedFrameState>({ status: "inactive" });
  const canShowPausedFrame = Platform.OS !== "web" && isFocused && !isPlaying && !effectivePlayerState.videoHidden;
  useEffect(() => {
    if (Platform.OS === "web") return;
    const preview = createEditorPausedFramePreview();
    previewRef.current = preview;
    const unsubscribe = preview.subscribe(setPausedFrame);
    return () => {
      previewRef.current = null;
      unsubscribe();
      void preview.dispose();
    };
  }, []);
  useEffect(() => {
    const preview = previewRef.current;
    if (!preview) return;
    if (frameProjectRef.current !== project || !canShowPausedFrame) preview.clear();
    if (!canShowPausedFrame || !project) {
      frameProjectRef.current = null;
      return;
    }
    const timer = setTimeout(() => {
      frameProjectRef.current = project;
      preview.request(project, currentPlaybackTime);
    }, 120);
    return () => clearTimeout(timer);
  }, [canShowPausedFrame, project, currentPlaybackTime]);

  const pausedImage = canShowPausedFrame && frameProjectRef.current === project && (pausedFrame.status === "ready" ? pausedFrame.image
    : pausedFrame.status === "rendering" ? pausedFrame.shown : null);

  // Compute aspect ratio for preview
  const projectAspectRatio = (() => {
    const ar = project?.aspectRatio;
    if (!ar) return undefined;
    const preset = ASPECT_RATIO_PRESETS.find((p) => p.id === ar);
    if (preset) return preset.width / preset.height;
    return undefined;
  })();

  // Largest rect of the project ratio that fits the preview area (contain). Both sides must be
  // explicit: `aspectRatio` with neither width nor height lays out as 0x0.
  const videoFrame = (() => {
    if (!projectAspectRatio || !previewSize || previewSize.width <= 0 || previewSize.height <= 0) return null;
    const width = Math.min(previewSize.width, previewSize.height * projectAspectRatio);
    const height = width / projectAspectRatio;
    return {
      position: "absolute" as const,
      left: (previewSize.width - width) / 2,
      top: (previewSize.height - height) / 2,
      width,
      height,
    };
  })();
  // Follow VideoView in the same commit (without videoFrame it fills the container); onLayout bounds arrive one frame late.
  const pausedFrameStyle = videoFrame ?? StyleSheet.absoluteFill;

  const renderVideoPreview = () => (
    <View onLayout={({ nativeEvent: { layout: { width, height } } }) => {
      previewWidthRef.current = width;
      setPreviewSize((prev) => (prev?.width === width && prev.height === height ? prev : { width, height }));
    }} style={[
      styles.previewContainer,
      isLandscape && styles.previewContainerLandscape,
      isFullscreenPreview && { flex: 1 },
    ]}>
      {/* Double tap to reset zoom */}
      {previewScale !== 1 && (
        <Pressable
          onPress={() => setPreviewScale(1)}
          style={{ position: "absolute", top: 8, right: 8, zIndex: 20, backgroundColor: "rgba(0,0,0,0.5)", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 }}
        >
          <Text style={{ color: "#fff", fontSize: 11, fontWeight: "600" }}>{Math.round(previewScale * 100)}% (タップでリセット)</Text>
        </Pressable>
      )}
      {effectivePlayerState.videoHidden ? (
        <View style={[styles.videoView, { backgroundColor: '#000', alignItems: 'center', justifyContent: 'center' }]}>
          <IconSymbol name="eye.slash" size={48} color="#555" />
          <Text style={{ color: '#777', fontSize: 14, marginTop: 8 }}>ビデオ非表示</Text>
        </View>
      ) : (
        <VideoView
          style={videoFrame ?? styles.videoView}
          player={player}
          contentFit="contain"
          nativeControls={false}
        />
      )}
      {pausedImage && (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={pausedFrameStyle}
        >
          <Image
            testID="paused-frame-image"
            source={{ uri: pausedImage.uri }}
            resizeMode="contain"
            fadeDuration={0}
            style={StyleSheet.absoluteFill}
          />
        </View>
      )}
      {/* Filter overlay */}
      {filterOverlay && filterOverlay.color !== "transparent" && (
        <View
          style={[
            styles.filterOverlay,
            { backgroundColor: filterOverlay.color, opacity: filterIntensity / 100 },
          ]}
          pointerEvents="none"
        />
      )}
      {/* Text overlays - free positioned, draggable */}
      {textOverlays.map((overlay) => (
        <View
          key={overlay.id}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderGrant={() => {
            setSelectedTextId(overlay.id);
            setTextInput(overlay.text);
            setTextColor(overlay.color);
            setTextSize(overlay.fontSize);
            setTextPosition(overlay.position);
            if (activePanel !== "text") openPanel("text");
          }}
          onResponderMove={(evt) => {
            const { locationX, locationY } = evt.nativeEvent;
            // Move relative to touch delta
            const dx = (locationX - 20) * 0.3;
            const dy = (locationY - 20) * 0.3;
            const newX = Math.max(0, Math.min(100, overlay.x + dx));
            const newY = Math.max(0, Math.min(100, overlay.y + dy));
            updateSelectedText({ x: Math.round(newX * 10) / 10, y: Math.round(newY * 10) / 10 });
          }}
          onResponderRelease={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }}
          style={[
            styles.freeTextOverlay,
            {
              left: `${overlay.x}%`,
              top: `${overlay.y}%`,
              transform: [{ rotate: `${overlay.rotation}deg` }],
            },
            overlay.background && {
              backgroundColor: overlay.background.color + Math.round(overlay.background.opacity * 255).toString(16).padStart(2, "0"),
              paddingHorizontal: overlay.background.paddingH,
              paddingVertical: overlay.background.paddingV,
              borderRadius: overlay.background.borderRadius,
            },
            selectedTextId === overlay.id && {
              borderWidth: 1,
              borderColor: colors.primary,
              borderStyle: "dashed" as any,
            },
          ]}
        >
          <Text
            style={[
              styles.textOverlay,
              {
                color: overlay.color,
                fontSize: overlay.fontSize,
                fontWeight: overlay.bold ? "bold" : "normal",
                fontStyle: overlay.italic ? "italic" : "normal",
                textAlign: overlay.alignment ?? "center",
                letterSpacing: overlay.letterSpacing ?? 0,
                lineHeight: overlay.lineHeight ? overlay.fontSize * overlay.lineHeight : undefined,
                fontFamily: FONT_FAMILIES.find((f) => f.id === overlay.fontFamily)?.family,
              },
              overlay.outline && {
                textShadowColor: overlay.outline.color,
                textShadowRadius: overlay.outline.width,
              },
              overlay.shadow && {
                textShadowColor: overlay.shadow.color,
                textShadowOffset: { width: overlay.shadow.offsetX, height: overlay.shadow.offsetY },
                textShadowRadius: overlay.shadow.blur,
              },
            ]}
          >
            {overlay.text}
          </Text>
        </View>
      ))}
      {/* Sticker overlays */}
      {stickers.map((stk) => (
        <View
          key={stk.id}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderGrant={() => setSelectedStickerId(stk.id)}
          onResponderMove={(evt) => {
            const { locationX, locationY } = evt.nativeEvent;
            const dx = (locationX - 20) * 0.3;
            const dy = (locationY - 20) * 0.3;
            setStickers((prev) => prev.map((s) =>
              s.id === stk.id ? { ...s, x: Math.max(0, Math.min(100, s.x + dx)), y: Math.max(0, Math.min(100, s.y + dy)) } : s
            ));
          }}
          style={[
            styles.freeTextOverlay,
            {
              left: `${stk.x}%`,
              top: `${stk.y}%`,
              transform: [{ scale: stk.scale }, { rotate: `${stk.rotation}deg` }],
            },
            selectedStickerId === stk.id && { borderWidth: 1, borderColor: colors.primary, borderStyle: "dashed" as any },
          ]}
        >
          <Text style={{ fontSize: 36 }}>{stk.emoji}</Text>
        </View>
      ))}
      {/* Legacy single text overlay for backward compat */}
      {textOverlays.length === 0 && textInput.trim() !== "" && (
        <View
          style={[
            styles.textOverlayContainer,
            textPosition === "top" && { top: 20 },
            textPosition === "center" && { top: "40%" },
            textPosition === "bottom" && { bottom: 20 },
          ]}
          pointerEvents="none"
        >
          <Text
            style={[
              styles.textOverlay,
              {
                color: textColor,
                fontSize: textSize,
              },
            ]}
          >
            {textInput}
          </Text>
        </View>
      )}
      {/* Status badges (speed / volume / muted) */}
      <View style={styles.previewBadges} pointerEvents="none">
        {effectivePlayerState.speed !== 1.0 && (
          <View style={[styles.previewBadge, { backgroundColor: "rgba(99,102,241,0.85)" }]}>
            <Text style={styles.previewBadgeText}>{effectivePlayerState.speed}x</Text>
          </View>
        )}
        {effectivePlayerState.videoHidden && (
          <View style={[styles.previewBadge, { backgroundColor: "rgba(107,114,128,0.85)" }]}>
            <Text style={styles.previewBadgeText}>映像OFF</Text>
          </View>
        )}
        {effectivePlayerState.muted && (
          <View style={[styles.previewBadge, { backgroundColor: "rgba(239,68,68,0.85)" }]}>
            <Text style={styles.previewBadgeText}>ミュート</Text>
          </View>
        )}
        {!effectivePlayerState.muted && effectivePlayerState.volume < 1.0 && effectivePlayerState.volume > 0 && (
          <View style={[styles.previewBadge, { backgroundColor: "rgba(245,158,11,0.85)" }]}>
            <Text style={styles.previewBadgeText}>音量 {Math.round(effectivePlayerState.volume * 100)}%</Text>
          </View>
        )}
      </View>
      {/* Fullscreen toggle button */}
      <Pressable
        onPress={() => {
          setIsFullscreenPreview((prev) => !prev);
          if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        }}
        style={({ pressed }) => [
          styles.fullscreenBtn,
          { backgroundColor: "rgba(0,0,0,0.5)" },
          pressed && { opacity: 0.7 },
        ]}
      >
        <IconSymbol
          name={isFullscreenPreview ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right"}
          size={20}
          color="#FFFFFF"
        />
      </Pressable>
      {/* Play/Pause overlay */}
      <Pressable
        onPress={togglePlay}
        style={({ pressed }) => [styles.playOverlay, pressed && { opacity: 0.8 }]}
      >
        {!isPlaying && (
          <View style={styles.playButton}>
            <IconSymbol name="play.fill" size={36} color="#FFFFFF" />
          </View>
        )}
      </Pressable>
    </View>
  );

  const renderTimeline = () => {
    const duration = project.duration || 1;
    const trimStartPct = (trimStart / duration) * 100;
    const trimEndPct = (trimEnd / duration) * 100;
    const trimDuration = trimEnd - trimStart;
    const effectiveSpeed = speed;
    const outputDuration = trimDuration / effectiveSpeed;

    // Generate tick marks for the timeline
    const tickInterval = duration > 60 ? 10 : duration > 10 ? 5 : 1;
    const ticks: number[] = [];
    for (let t = 0; t <= duration; t += tickInterval) {
      ticks.push(t);
    }

    return (
      <View style={[styles.timeline, { backgroundColor: colors.surface }]}>
        {/* Duration info bar */}
        <View style={styles.timelineInfoBar}>
          <Text style={[styles.timelineInfoText, { color: colors.muted }]}>
            選択範囲: {formatTime(trimStart)} - {formatTime(trimEnd)}
          </Text>
          <Text style={[styles.timelineInfoText, { color: colors.primary }]}>
            {formatTime(trimDuration)} ({effectiveSpeed}x → {formatTime(outputDuration)})
          </Text>
        </View>

        {/* Tick marks */}
        <View style={styles.tickContainer}>
          {ticks.map((t) => (
            <View
              key={t}
              style={[
                styles.tickMark,
                {
                  left: `${(t / duration) * 100}%`,
                  backgroundColor: colors.border,
                },
              ]}
            />
          ))}
        </View>

        {/* Timeline bar */}
        <View style={[styles.timelineBar, { backgroundColor: `${colors.border}60` }]}>
          {/* Inactive region left */}
          <View
            style={[
              styles.timelineInactive,
              {
                left: 0,
                width: `${trimStartPct}%`,
                backgroundColor: "rgba(0,0,0,0.4)",
              },
            ]}
          />
          {/* Active trim region */}
          <View
            style={[
              styles.timelineFill,
              {
                backgroundColor: `${colors.primary}40`,
                left: `${trimStartPct}%`,
                right: `${100 - trimEndPct}%`,
                borderTopWidth: 2,
                borderBottomWidth: 2,
                borderColor: colors.primary,
              },
            ]}
          />
          {/* Inactive region right */}
          <View
            style={[
              styles.timelineInactive,
              {
                right: 0,
                width: `${100 - trimEndPct}%`,
                backgroundColor: "rgba(0,0,0,0.4)",
              },
            ]}
          />
          {/* Start handle */}
          <View
            style={[
              styles.timelineHandle,
              {
                left: `${trimStartPct}%`,
                backgroundColor: colors.primary,
              },
            ]}
          >
            <View style={styles.handleGrip}>
              <View style={[styles.handleGripLine, { backgroundColor: "#FFFFFF" }]} />
              <View style={[styles.handleGripLine, { backgroundColor: "#FFFFFF" }]} />
            </View>
          </View>
          {/* End handle */}
          <View
            style={[
              styles.timelineHandle,
              {
                left: `${trimEndPct}%`,
                backgroundColor: colors.primary,
              },
            ]}
          >
            <View style={styles.handleGrip}>
              <View style={[styles.handleGripLine, { backgroundColor: "#FFFFFF" }]} />
              <View style={[styles.handleGripLine, { backgroundColor: "#FFFFFF" }]} />
            </View>
          </View>
        </View>

        {/* Time labels */}
        <View style={styles.timeLabels}>
          <Text style={[styles.timeLabel, { color: colors.primary }]}>
            {formatTime(trimStart)}
          </Text>
          <Text style={[styles.timeLabel, { color: colors.muted }]}>
            {formatTime(duration)}
          </Text>
          <Text style={[styles.timeLabel, { color: colors.primary }]}>
            {formatTime(trimEnd)}
          </Text>
        </View>
      </View>
    );
  };

  const renderToolPanel = () => (
    <Animated.View style={panelAnimStyle}>
      <View style={[styles.panelContent, { backgroundColor: colors.surface }]}>
        {activePanel === "trim" && (
          <TrimPanel colors={colors} styles={styles} onApply={applyChanges} tracks={tracks} setTracks={setTracks} trimStart={trimStart} trimEnd={trimEnd} formatTime={formatTime} />
        )}
        {activePanel === "filter" && (
          <FilterPanel colors={colors} styles={styles} onApply={applyChanges} filters={FILTERS} selectedFilter={selectedFilter} setSelectedFilter={setSelectedFilter} />
        )}
        {activePanel === "text" && (
          <TextPanel
            colors={colors}
            styles={styles}
            onApply={applyChanges}
            textOverlays={textOverlays}
            setTextOverlays={setTextOverlays}
            selectedTextId={selectedTextId}
            setSelectedTextId={setSelectedTextId}
            selectedOverlay={selectedOverlay}
            textInput={textInput}
            setTextInput={setTextInput}
            textColor={textColor}
            setTextColor={setTextColor}
            textSize={textSize}
            setTextSize={setTextSize}
            setTextPosition={setTextPosition}
            projectDuration={project?.duration}
            addTextOverlay={addTextOverlay}
            updateSelectedText={updateSelectedText}
            deleteSelectedText={deleteSelectedText}
          />
        )}
        {activePanel === "music" && (
          <BgmPanel colors={colors} styles={styles} onApply={applyChanges} bgmTracks={BGM_TRACKS} selectedBgmCategory={selectedBgmCategory} setSelectedBgmCategory={setSelectedBgmCategory} selectedBgm={selectedBgm} setSelectedBgm={setSelectedBgm} />
        )}
        {activePanel === "speed" && (
          <SpeedPanel colors={colors} styles={styles} onApply={applyChanges} tracks={tracks} setTracks={setTracks} selectedClipId={selectedClipId} syncToVideoTrack={syncToVideoTrack} speed={speed} trimStart={trimStart} trimEnd={trimEnd} formatTime={formatTime} />
        )}
        {activePanel === "frame" && (
          <FramePanel colors={colors} styles={styles} onApply={applyChanges} frameLayout={frameLayout} setFrameLayout={setFrameLayout} frameSlots={frameSlots} addFrameSlot={addFrameSlot} removeFrameSlot={removeFrameSlot} formatTime={formatTime} />
        )}
        {activePanel === "transition" && renderTransitionPanel()}
        {activePanel === "keyframe" && renderKeyframePanel()}
        {activePanel === "effects" && (
          <EffectsPanel colors={colors} styles={styles} onApply={applyChanges} effects={effects} setEffects={setEffects} toggleEffect={toggleEffect} updateEffectIntensity={updateEffectIntensity} />
        )}
        {activePanel === "color" && (
          <ColorPanel colors={colors} styles={styles} onApply={applyChanges} colorAdj={colorAdj} setColorAdj={setColorAdj} updateColorAdj={updateColorAdj} />
        )}
        {activePanel === "clip-tools" && renderClipToolsPanel()}
        {activePanel === "sticker" && (
          <StickerPanel colors={colors} styles={styles} onApply={applyChanges} stickers={stickers} setStickers={setStickers} selectedStickerId={selectedStickerId} addSticker={addSticker} />
        )}
        {activePanel === "audio-tools" && renderAudioToolsPanel()}
        {activePanel === "markers" && renderMarkersPanel()}
        {activePanel === "mixer" && (
          <AudioMixerPanel colors={colors} styles={styles} onApply={applyChanges} tracks={tracks} setTracks={setTracks} />
        )}
        {activePanel === "mask" && (
          <MaskPanel
            colors={colors}
            styles={styles}
            onApply={applyChanges}
            tracks={tracks}
            selectedClipId={selectedClipId}
            updateSelectedClip={updateSelectedClip}
          />
        )}
        {activePanel === "loudness" && (
          <LoudnessPanel colors={colors} styles={styles} onApply={applyChanges} loudnessTarget={loudnessTarget} setLoudnessTarget={setLoudnessTarget} />
        )}
        {activePanel === "fx-control" && renderFxControlPanel()}
      </View>
    </Animated.View>
  );

  const addTextOverlay = () => {
    const newOverlay: import("@/lib/editor-context").TextOverlay = {
      id: `txt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      text: textInput.trim() || "テキスト",
      fontSize: textSize,
      color: textColor,
      position: textPosition,
      bold: false,
      italic: false,
      x: 50,
      y: 50,
      rotation: 0,
      startTime: 0,
      endTime: project?.duration ?? 0,
    };
    setTextOverlays([...textOverlays, newOverlay]);
    setSelectedTextId(newOverlay.id);
    setTextInput("");
    if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  };

  const updateSelectedText = (updates: Partial<import("@/lib/editor-context").TextOverlay>) => {
    if (!selectedTextId) return;
    setTextOverlays(textOverlays.map((o) =>
      o.id === selectedTextId ? { ...o, ...updates } : o
    ));
  };

  const deleteSelectedText = () => {
    if (!selectedTextId) return;
    setTextOverlays(textOverlays.filter((o) => o.id !== selectedTextId));
    setSelectedTextId(null);
    setTextInput("");
    if (Platform.OS !== "web") Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
  };

  const selectedOverlay = textOverlays.find((o) => o.id === selectedTextId);

  const addFrameSlot = () => {
    launchImageLibraryAsync({
      mediaTypes: ["videos"],
      quality: 0.8,
    }).then((result) => {
      if (!result.canceled && result.assets[0]) {
        const asset = result.assets[0];
        const newSlot: import("@/lib/editor-context").FrameSlot = {
          id: `frame_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          videoUri: asset.uri,
          thumbnailUri: null,
          duration: pickedVideoDuration(asset.duration, Platform.OS),
        };
        setFrameSlots([...frameSlots, newSlot]);
        if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
    });
  };

  const removeFrameSlot = (slotId: string) => {
    setFrameSlots(frameSlots.filter((s) => s.id !== slotId));
    if (Platform.OS !== "web") Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
  };

  const applyTransitionToSelectedClip = useCallback((type: TransitionType, duration: number) => {
    if (!selectedClipId) return;
    setTracks((prev) => prev.map((track) => ({
      ...track,
      clips: track.clips.map((clip) =>
        clip.id === selectedClipId
          ? { ...clip, transition: type === "none" ? undefined : { type, duration } }
          : clip
      ),
    })));
  }, [selectedClipId]);

  const renderTransitionPanel = () => {
    const selectedClip = selectedClipId ? tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClipId) : undefined;

    return (
      <TransitionPanel
        colors={colors}
        styles={styles}
        selectedClipId={selectedClipId}
        selectedClip={selectedClip}
        transitionDuration={transitionDuration}
        setSelectedTransition={setSelectedTransition}
        setTransitionDuration={setTransitionDuration}
        setTracks={setTracks}
        applyTransitionToSelectedClip={applyTransitionToSelectedClip}
      />
    );
  };

  // ---- Keyframe helpers ----
  const getSelectedClipKeyframes = useCallback((): Keyframe[] => {
    if (!selectedClipId) return [];
    const clip = tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClipId);
    return clip?.keyframes ?? [];
  }, [selectedClipId, tracks]);

  const updateClipKeyframes = useCallback((newKeyframes: Keyframe[]) => {
    if (!selectedClipId) return;
    setTracks((prev) => prev.map((track) => ({
      ...track,
      clips: track.clips.map((clip) =>
        clip.id === selectedClipId ? { ...clip, keyframes: newKeyframes } : clip
      ),
    })));
  }, [selectedClipId]);

  const addKeyframe = useCallback((property: KeyframeProperty, time: number, value: number) => {
    const kfs = getSelectedClipKeyframes();
    const newKf: Keyframe = {
      id: `kf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      time,
      property,
      value,
      easing: keyframeEasing,
    };
    updateClipKeyframes([...kfs, newKf]);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [getSelectedClipKeyframes, updateClipKeyframes, keyframeEasing]);

  const removeKeyframe = useCallback((kfId: string) => {
    const kfs = getSelectedClipKeyframes();
    updateClipKeyframes(kfs.filter((kf) => kf.id !== kfId));
  }, [getSelectedClipKeyframes, updateClipKeyframes]);

  const renderKeyframePanel = () => {
    const clip = selectedClipId ? tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClipId) : undefined;

    return (
      <KeyframePanel
        colors={colors}
        styles={styles}
        selectedClipId={selectedClipId}
        clip={clip}
        currentPlaybackTime={currentPlaybackTime}
        activeKeyframeProperty={activeKeyframeProperty}
        setActiveKeyframeProperty={setActiveKeyframeProperty}
        keyframeEasing={keyframeEasing}
        setKeyframeEasing={setKeyframeEasing}
        addKeyframe={addKeyframe}
        removeKeyframe={removeKeyframe}
        updateClipKeyframes={updateClipKeyframes}
      />
    );
  };

  // ---- Clip Tools Panel (Reverse, Freeze, Chroma Key, Blend, Stabilize, Flip, Crop) ----
  const updateSelectedClip = useCallback((updates: Partial<TimelineTrack["clips"][0]>) => {
    if (!selectedClipId) return;
    setTracks((prev) => prev.map((track) => ({
      ...track,
      clips: track.clips.map((clip) =>
        clip.id === selectedClipId ? { ...clip, ...updates } : clip
      ),
    })));
  }, [selectedClipId]);

  const renderClipToolsPanel = () => {
    const clip = selectedClipId ? tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClipId) : undefined;

    return (
      <ClipToolsPanel
        colors={colors}
        styles={styles}
        onApply={applyChanges}
        selectedClipId={selectedClipId}
        clip={clip}
        currentPlaybackTime={currentPlaybackTime}
        updateSelectedClip={updateSelectedClip}
      />
    );
  };

  // ---- Sticker Panel ----
  const addSticker = useCallback((emoji: string) => {
    const newSticker: import("@/lib/editor-context").StickerOverlay = {
      id: `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      emoji,
      x: 50,
      y: 50,
      scale: 1,
      rotation: 0,
      startTime: 0,
      endTime: project?.duration ?? 10,
    };
    setStickers((prev) => [...prev, newSticker]);
    setSelectedStickerId(newSticker.id);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [project]);

  // ---- Audio Tools Panel (Beat Markers, Noise Reduction, Voice Over) ----
  const toggleVoiceOver = async () => {
    try {
      const { createVoiceRecorder } = require("@/lib/audio-service");
      const recorder = createVoiceRecorder();
      if (recorder.isRecording()) {
        const uri = await recorder.stop();
        // Add as a new audio track
        const newTrack = {
          id: `track_vo_${Date.now()}`,
          type: "audio" as const,
          label: `VO ${(project?.voiceOvers?.length ?? 0) + 1}`,
          clips: [{
            id: `clip_vo_${Date.now()}`,
            sourceUri: uri,
            name: "ボイスオーバー",
            duration: 10,
            trimStart: 0,
            trimEnd: 10,
            timelineOffset: currentPlaybackTime,
            speed: 1.0,
            volume: 1.0,
          }],
          isMuted: false,
          isSolo: false,
          volume: 1.0,
          color: "#F59E0B",
        };
        setTracks((prev) => [...prev, newTrack]);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } else {
        await recorder.start();
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
      }
    } catch (e: any) {
      console.warn("Voice recording error:", e);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    }
  };

  const extractProjectAudio = async () => {
    if (!project) return;
    try {
      const { extractAudio } = require("@/lib/audio-service");
      await extractAudio(project.videoUri);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e: any) {
      console.warn("Audio extraction error:", e);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    }
  };

  const renderAudioToolsPanel = () => {
    // Sort in place during the editor render, not in the panel: the array is shared
    // with the project sync state and must keep its identity.
    if (beatMarkers.length > 0) {
      beatMarkers.sort((a, b) => a.time - b.time);
    }

    return (
      <AudioToolsPanel
        colors={colors}
        styles={styles}
        onApply={applyChanges}
        beatMarkers={beatMarkers}
        setBeatMarkers={setBeatMarkers}
        currentPlaybackTime={currentPlaybackTime}
        tracks={tracks}
        setTracks={setTracks}
        onToggleVoiceOver={toggleVoiceOver}
        onExtractAudio={extractProjectAudio}
      />
    );
  };

  // ---- Effects Panel ----
  const toggleEffect = useCallback((type: VideoEffect["type"]) => {
    setEffects((prev) => {
      const existing = prev.find((e) => e.type === type);
      if (existing) {
        return prev.filter((e) => e.type !== type);
      }
      return [...prev, { type, intensity: 50 }];
    });
  }, []);

  const updateEffectIntensity = useCallback((type: VideoEffect["type"], intensity: number) => {
    setEffects((prev) => prev.map((e) => e.type === type ? { ...e, intensity } : e));
  }, []);

  // ---- Color Adjustment Panel ----
  const updateColorAdj = useCallback((key: ColorAdjustmentKey, value: number) => {
    setColorAdj((prev) => ({ ...prev, [key]: value }));
  }, []);

  // ---- Markers Panel ----
  const renderMarkersPanel = () => (
    <MarkersPanel
      colors={colors}
      styles={styles}
      onApply={applyChanges}
      markers={markers}
      setMarkers={setMarkers}
      markerColor={markerColor}
      setMarkerColor={setMarkerColor}
      markerLabel={markerLabel}
      setMarkerLabel={setMarkerLabel}
      currentPlaybackTime={currentPlaybackTime}
    />
  );

  // ---- Effect Control Panel ----
  const renderFxControlPanel = () => {
    const clip = selectedClipId ? tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClipId) : undefined;
    // Sort in place during the editor render, not in the panel: MultiTrackTimeline
    // shares this array and must see the sorted order when it dedupes keyframe diamonds.
    if (clip?.keyframes && clip.keyframes.length > 0) {
      clip.keyframes.sort((a, b) => a.time - b.time);
    }

    return (
      <FxControlPanel
        colors={colors}
        styles={styles}
        clip={clip}
        selectedClipId={selectedClipId}
      />
    );
  };

  // Toolbar groups
  const TOOLBAR_GROUPS = [
    {
      id: "edit",
      icon: "scissors" as const,
      label: "編集",
      items: [
        { key: "trim" as PanelType, icon: "scissors" as const, label: "トリミング" },
        { key: "speed" as PanelType, icon: "speedometer" as const, label: "速度" },
        { key: "frame" as PanelType, icon: "rectangle.on.rectangle" as const, label: "フレーム" },
      ],
    },
    {
      id: "look",
      icon: "wand.and.stars" as const,
      label: "見た目",
      items: [
        { key: "filter" as PanelType, icon: "wand.and.stars" as const, label: "フィルター" },
        { key: "color" as PanelType, icon: "slider.horizontal.3" as const, label: "カラー" },
        { key: "effects" as PanelType, icon: "sparkles" as const, label: "エフェクト" },
      ],
    },
    {
      id: "text",
      icon: "textformat" as const,
      label: "テキスト",
      items: [
        { key: "text" as PanelType, icon: "textformat" as const, label: "テキスト" },
        { key: "sticker" as PanelType, icon: "face.smiling" as const, label: "ステッカー" },
      ],
    },
    {
      id: "audio",
      icon: "music.note" as const,
      label: "音声",
      items: [
        { key: "music" as PanelType, icon: "music.note" as const, label: "BGM" },
        { key: "audio-tools" as PanelType, icon: "waveform" as const, label: "音声ツール" },
        { key: "mixer" as PanelType, icon: "slider.vertical.3" as const, label: "ミキサー" },
        { key: "loudness" as PanelType, icon: "speaker.wave.3" as const, label: "ラウドネス" },
      ],
    },
    {
      id: "clip",
      icon: "film" as const,
      label: "クリップ",
      items: [
        { key: "clip-tools" as PanelType, icon: "wrench" as const, label: "クリップツール" },
        { key: "transition" as PanelType, icon: "arrow.right.arrow.left" as const, label: "切替効果" },
        { key: "keyframe" as PanelType, icon: "diamond" as const, label: "キーフレーム" },
        { key: "mask" as PanelType, icon: "square.dashed" as const, label: "マスク" },
        { key: "fx-control" as PanelType, icon: "list.bullet" as const, label: "FXコントロール" },
      ],
    },
    {
      id: "markers",
      icon: "flag" as const,
      label: "マーカー",
      items: [
        { key: "markers" as PanelType, icon: "flag" as const, label: "マーカー＋メモ" },
      ],
    },
  ];

  const renderToolbar = () => (
    <View style={{ backgroundColor: colors.surface, borderTopWidth: 0.5, borderTopColor: colors.border, borderLeftWidth: isLandscape ? 0.5 : 0, borderLeftColor: colors.border }}>
      {/* Sub-items row (shown when a group is expanded) */}
      {expandedGroup && (
        <View style={[styles.subToolbar, { borderBottomColor: colors.border }]}>
          {TOOLBAR_GROUPS.find((g) => g.id === expandedGroup)?.items.map((tool) => (
            <Pressable
              key={tool.key}
              onPress={() => {
                openPanel(tool.key);
                setExpandedGroup(null);
              }}
              style={({ pressed }) => [
                styles.subToolBtn,
                activePanel === tool.key && { backgroundColor: `${colors.primary}15` },
                pressed && { opacity: 0.6 },
              ]}
            >
              <IconSymbol
                name={tool.icon}
                size={18}
                color={activePanel === tool.key ? colors.primary : colors.foreground}
              />
              <Text style={[styles.subToolLabel, { color: activePanel === tool.key ? colors.primary : colors.foreground }]}>
                {tool.label}
              </Text>
            </Pressable>
          ))}
        </View>
      )}

      {/* Main group bar */}
      <View style={[isLandscape ? styles.toolbarLandscape : styles.toolbar]}>
        {TOOLBAR_GROUPS.map((group) => {
          const isExpanded = expandedGroup === group.id;
          const hasActiveChild = group.items.some((i) => i.key === activePanel);
          return (
            <Pressable
              key={group.id}
              onPress={() => {
                if (group.items.length === 1) {
                  openPanel(group.items[0].key);
                  setExpandedGroup(null);
                } else {
                  setExpandedGroup(isExpanded ? null : group.id);
                }
              }}
              style={({ pressed }) => [
                isLandscape ? styles.toolBtnLandscape : styles.toolBtn,
                pressed && { opacity: 0.6 },
              ]}
            >
              <IconSymbol
                name={group.icon}
                size={isLandscape ? 22 : 24}
                color={isExpanded || hasActiveChild ? colors.primary : colors.muted}
              />
              <Text
                style={[
                  styles.toolLabel,
                  { color: isExpanded || hasActiveChild ? colors.primary : colors.muted },
                  isLandscape && { fontSize: 9 },
                ]}
              >
                {group.label}
              </Text>
              {isExpanded && (
                <View style={[styles.groupIndicator, { backgroundColor: colors.primary }]} />
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );

  // ---- Orientation indicator ----
  const renderOrientationBadge = () => (
    <View
      style={[
        styles.orientationBadge,
        { backgroundColor: `${colors.primary}30`, borderColor: colors.primary },
      ]}
    >
      <IconSymbol
        name={isLandscape ? "rectangle.landscape.rotate" : "rectangle.portrait.rotate"}
        size={14}
        color={colors.primary}
      />
      <Text style={[styles.orientationText, { color: colors.primary }]}>
        {isLandscape ? "横向き" : "縦向き"}
      </Text>
    </View>
  );

  // ---- Timecode + frame step (both orientations) ----
  const renderFrameStepBar = () => (
    <FrameStepBar
      timecode={transportMap ? formatTimecode(displayFrame(transportMap, currentPlaybackTime)) : null}
      reason={timing.reason ?? (timeUnreadable ? "再生位置を取得できません" : null)}
      canStepBack={!!transportMap && adjacentFrame(transportMap, currentPlaybackTime, -1) !== null}
      canStepForward={!!transportMap && adjacentFrame(transportMap, currentPlaybackTime, 1) !== null}
      onStep={stepFrame}
    />
  );

  // ---- LANDSCAPE LAYOUT ----
  if (isLandscape) {
    return (
      <ScreenContainer
        containerClassName="bg-background"
        edges={["left", "right"]}
      >
        <View style={styles.editorContainer}>
          {/* Compact Top Bar for landscape (hidden in fullscreen) */}
          {!isFullscreenPreview && (
          <View style={[styles.topBarLandscape, { borderBottomColor: colors.border }]}>
            <Pressable
              onPress={() => router.back()}
              style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
            >
              <IconSymbol name="arrow.left" size={20} color={colors.foreground} />
            </Pressable>
            <Text
              style={[styles.topBarTitleLandscape, { color: colors.foreground }]}
              numberOfLines={1}
            >
              {project.title}
            </Text>
            {renderOrientationBadge()}
            <View style={styles.undoRedoGroup}>
              <Pressable
                onPress={undo}
                disabled={!canUndo}
                style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
              >
                <IconSymbol name="arrow.uturn.backward" size={18} color={canUndo ? colors.foreground : colors.muted} />
              </Pressable>
              <Pressable
                onPress={redo}
                disabled={!canRedo}
                style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
              >
                <IconSymbol name="arrow.uturn.forward" size={18} color={canRedo ? colors.foreground : colors.muted} />
              </Pressable>
            </View>
            <Pressable
              onPress={goToExport}
              style={({ pressed }) => [
                styles.exportBtn,
                { backgroundColor: colors.primary },
                pressed && { transform: [{ scale: 0.97 }], opacity: 0.9 },
              ]}
            >
              <Text style={styles.exportBtnText}>エクスポート</Text>
            </Pressable>
          </View>
          )}

          {/* Landscape main area: Video + Toolbar side by side */}
          <View style={[styles.landscapeBody, isFullscreenPreview && { flex: 1 }]}>
            {/* Left: Video preview (takes most space) */}
            <View style={styles.landscapeVideoArea}>
              {renderVideoPreview()}
              {!isFullscreenPreview && renderFrameStepBar()}
              {!isFullscreenPreview && (
                <MultiTrackTimeline
                  tracks={tracks}
                  totalDuration={timelineTotalDuration}
                  currentTime={currentPlaybackTime}
                  markers={markers}
                  projectVideoUri={project.videoUri}
                  onSlipCommit={commitSlip}
                  onTracksChange={(newTracks) => {
                    setTracks(newTracks);
                  }}
                  onClipSelect={(trackId, clipId) => {
                    setSelectedClipId(clipId || null);
                    if (clipId) {
                      const tp = transitionPanelState(tracks, clipId);
                      setSelectedTransition(tp.type);
                      setTransitionDuration(tp.duration);
                    }
                  }}
                  selectedClipId={selectedClipId}
                  isLandscape
                  textOverlays={textOverlays}
                  onTextOverlaysChange={setTextOverlays}
                  onTextOverlaySelect={setSelectedTextId}
                  selectedTextId={selectedTextId}
                  onSeek={seekToTimelineTime}
                />
              )}
            </View>

            {/* Right: Tool panel or toolbar (hidden in fullscreen) */}
            {!isFullscreenPreview && (
              activePanel !== "none" ? (
                <ScrollView
                  style={[
                    styles.landscapePanelArea,
                    { backgroundColor: colors.surface, borderLeftColor: colors.border },
                  ]}
                  showsVerticalScrollIndicator={false}
                >
                  <View style={styles.panelContent}>
                    {activePanel === "trim" && (
                      <TrimPanel colors={colors} styles={styles} onApply={applyChanges} tracks={tracks} setTracks={setTracks} trimStart={trimStart} trimEnd={trimEnd} formatTime={formatTime} />
                    )}
                    {activePanel === "filter" && (
                      <FilterPanel colors={colors} styles={styles} onApply={applyChanges} filters={FILTERS} selectedFilter={selectedFilter} setSelectedFilter={setSelectedFilter} />
                    )}
                    {activePanel === "text" && (
                      <TextPanel
                        colors={colors}
                        styles={styles}
                        onApply={applyChanges}
                        textOverlays={textOverlays}
                        setTextOverlays={setTextOverlays}
                        selectedTextId={selectedTextId}
                        setSelectedTextId={setSelectedTextId}
                        selectedOverlay={selectedOverlay}
                        textInput={textInput}
                        setTextInput={setTextInput}
                        textColor={textColor}
                        setTextColor={setTextColor}
                        textSize={textSize}
                        setTextSize={setTextSize}
                        setTextPosition={setTextPosition}
                        projectDuration={project?.duration}
                        addTextOverlay={addTextOverlay}
                        updateSelectedText={updateSelectedText}
                        deleteSelectedText={deleteSelectedText}
                      />
                    )}
                    {activePanel === "music" && (
                      <BgmPanel colors={colors} styles={styles} onApply={applyChanges} bgmTracks={BGM_TRACKS} selectedBgmCategory={selectedBgmCategory} setSelectedBgmCategory={setSelectedBgmCategory} selectedBgm={selectedBgm} setSelectedBgm={setSelectedBgm} />
                    )}
                    {activePanel === "speed" && (
                      <SpeedPanel colors={colors} styles={styles} onApply={applyChanges} tracks={tracks} setTracks={setTracks} selectedClipId={selectedClipId} syncToVideoTrack={syncToVideoTrack} speed={speed} trimStart={trimStart} trimEnd={trimEnd} formatTime={formatTime} />
                    )}
                    {activePanel === "frame" && (
                      <FramePanel colors={colors} styles={styles} onApply={applyChanges} frameLayout={frameLayout} setFrameLayout={setFrameLayout} frameSlots={frameSlots} addFrameSlot={addFrameSlot} removeFrameSlot={removeFrameSlot} formatTime={formatTime} />
                    )}
                    {activePanel === "markers" && renderMarkersPanel()}
                  </View>
                  {/* Inline toolbar at bottom of panel */}
                  {renderToolbar()}
                </ScrollView>
              ) : (
                renderToolbar()
              )
            )}
          </View>
        </View>
      </ScreenContainer>
    );
  }

  // ---- PORTRAIT LAYOUT (default) ----
  return (
    <ScreenContainer
      containerClassName="bg-background"
      edges={["top", "bottom", "left", "right"]}
    >
      <View style={styles.editorContainer}>
        {/* Top Bar (hidden in fullscreen) */}
        {!isFullscreenPreview && (
        <View style={[styles.topBar, { borderBottomColor: colors.border }]}>
          <Pressable
            onPress={() => router.back()}
            style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
          >
            <IconSymbol name="arrow.left" size={22} color={colors.foreground} />
          </Pressable>
          <Text
            style={[styles.topBarTitle, { color: colors.foreground }]}
            numberOfLines={1}
          >
            {project.title}
          </Text>
          <View style={styles.undoRedoGroup}>
            <Pressable
              onPress={undo}
              disabled={!canUndo}
              style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
            >
              <IconSymbol name="arrow.uturn.backward" size={20} color={canUndo ? colors.foreground : colors.muted} />
            </Pressable>
            <Pressable
              onPress={redo}
              disabled={!canRedo}
              style={({ pressed }) => [styles.topBarBtn, pressed && { opacity: 0.6 }]}
            >
              <IconSymbol name="arrow.uturn.forward" size={20} color={canRedo ? colors.foreground : colors.muted} />
            </Pressable>
          </View>
          <Pressable
            onPress={goToExport}
            style={({ pressed }) => [
              styles.exportBtn,
              { backgroundColor: colors.primary },
              pressed && { transform: [{ scale: 0.97 }], opacity: 0.9 },
            ]}
          >
            <Text style={styles.exportBtnText}>エクスポート</Text>
          </Pressable>
        </View>
        )}

        {/* Video Preview */}
        {renderVideoPreview()}

        {/* Timeline + Tools (hidden in fullscreen) */}
        {!isFullscreenPreview && (
          <>
            {renderFrameStepBar()}
            <MultiTrackTimeline
              tracks={tracks}
              totalDuration={timelineTotalDuration}
              currentTime={currentPlaybackTime}
              markers={markers}
              projectVideoUri={project.videoUri}
              onSlipCommit={commitSlip}
              onTracksChange={(newTracks) => {
                setTracks(newTracks);
              }}
              onClipSelect={(trackId, clipId) => {
                    setSelectedClipId(clipId || null);
                    if (clipId) {
                      const tp = transitionPanelState(tracks, clipId);
                      setSelectedTransition(tp.type);
                      setTransitionDuration(tp.duration);
                    }
                  }}
              selectedClipId={selectedClipId}
              textOverlays={textOverlays}
              onTextOverlaysChange={setTextOverlays}
              onTextOverlaySelect={setSelectedTextId}
              selectedTextId={selectedTextId}
              onSeek={seekToTimelineTime}
            />

            {/* Tool Panel (animated) */}
            {renderToolPanel()}

            {/* Bottom Toolbar */}
            {renderToolbar()}
          </>
        )}
      </View>
    </ScreenContainer>
  );
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 10);
  return `${m}:${String(s).padStart(2, "0")}.${ms}`;
}

const styles = StyleSheet.create({
  editorContainer: {
    flex: 1,
  },
  // ---- Top Bar (Portrait) ----
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 0.5,
  },
  topBarBtn: {
    padding: 4,
  },
  undoRedoGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  topBarTitle: {
    flex: 1,
    fontSize: 17,
    fontWeight: "600",
    textAlign: "center",
    marginHorizontal: 12,
  },
  // ---- Top Bar (Landscape) ----
  topBarLandscape: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 0.5,
  },
  topBarTitleLandscape: {
    flex: 1,
    fontSize: 15,
    fontWeight: "600",
    marginHorizontal: 10,
  },
  exportBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
  },
  exportBtnText: {
    color: "#FFFFFF",
    fontWeight: "700",
    fontSize: 14,
  },
  // ---- Orientation Badge ----
  orientationBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 1,
    marginRight: 10,
  },
  orientationText: {
    fontSize: 11,
    fontWeight: "600",
  },
  // ---- Video Preview ----
  previewContainer: {
    flex: 1,
    backgroundColor: "#000000",
    position: "relative",
  },
  previewContainerLandscape: {
    flex: 1,
  },
  videoView: {
    flex: 1,
  },
  filterOverlay: {
    ...StyleSheet.absoluteFillObject,
  },
  textOverlayContainer: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
  },
  freeTextOverlay: {
    position: "absolute",
    padding: 4,
    borderRadius: 4,
  },
  textOverlay: {
    fontWeight: "700",
    textShadowColor: "rgba(0,0,0,0.8)",
    textShadowOffset: { width: 1, height: 1 },
    textShadowRadius: 4,
  },
  playOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
  },
  playButton: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: "rgba(0,0,0,0.5)",
    alignItems: "center",
    justifyContent: "center",
  },
  // ---- Timeline ----
  timeline: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  timelineInfoBar: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 8,
  },
  timelineInfoText: {
    fontSize: 11,
    fontWeight: "600",
  },
  tickContainer: {
    height: 6,
    position: "relative",
    marginBottom: 2,
  },
  tickMark: {
    position: "absolute",
    top: 0,
    width: 1,
    height: 6,
  },
  timelineBar: {
    height: 36,
    borderRadius: 6,
    position: "relative",
    overflow: "hidden",
  },
  timelineInactive: {
    position: "absolute",
    top: 0,
    bottom: 0,
  },
  timelineFill: {
    position: "absolute",
    top: 0,
    bottom: 0,
  },
  timelineHandle: {
    position: "absolute",
    top: 0,
    width: 14,
    height: 36,
    borderRadius: 3,
    marginLeft: -7,
    justifyContent: "center",
    alignItems: "center",
  },
  handleGrip: {
    gap: 2,
  },
  handleGripLine: {
    width: 4,
    height: 1.5,
    borderRadius: 1,
  },
  timeLabels: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 6,
  },
  timeLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  // ---- Tool Panel ----
  panelContent: {
    flex: 1,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  panelInner: {
    padding: 16,
    flex: 1,
  },
  panelTitle: {
    fontSize: 18,
    fontWeight: "700",
    marginBottom: 12,
  },
  // ---- Trim Panel ----
  trimControls: {
    flexDirection: "row",
    gap: 16,
    marginBottom: 16,
  },
  trimField: {
    flex: 1,
  },
  trimLabel: {
    fontSize: 13,
    marginBottom: 6,
  },
  trimInput: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    alignItems: "center",
    marginBottom: 8,
  },
  trimValue: {
    fontSize: 16,
    fontWeight: "600",
  },
  trimBtns: {
    flexDirection: "row",
    gap: 6,
  },
  trimBtn: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 8,
    alignItems: "center",
  },
  trimQuickActions: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 12,
  },
  trimQuickBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
  },
  trimQuickBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  // ---- Filter Panel ----
  filterScroll: {
    marginBottom: 12,
  },
  filterItem: {
    alignItems: "center",
    marginRight: 12,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: "transparent",
    padding: 4,
  },
  filterPreview: {
    width: 56,
    height: 56,
    borderRadius: 8,
  },
  filterName: {
    fontSize: 11,
    marginTop: 4,
    fontWeight: "600",
  },
  // ---- Text Panel ----
  textInputField: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    fontSize: 16,
    marginBottom: 12,
  },
  subLabel: {
    fontSize: 13,
    marginBottom: 6,
    fontWeight: "500",
  },
  colorRow: {
    flexDirection: "row",
    gap: 10,
    marginBottom: 12,
  },
  colorDot: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: "transparent",
  },
  colorDotSmall: {
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 2,
    borderColor: "transparent",
  },
  styleToggleBtn: {
    width: 38,
    height: 38,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  miniChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  animChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1.5,
  },
  templateCard: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    minWidth: 70,
    alignItems: "center",
  },
  // ---- Slider controls ----
  sliderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 10,
  },
  sliderLabel: {
    fontSize: 12,
    fontWeight: "600",
    width: 28,
  },
  sliderTrack: {
    flex: 1,
    height: 28,
    borderRadius: 14,
    backgroundColor: "rgba(128,128,128,0.2)",
    justifyContent: "center",
    position: "relative",
    overflow: "hidden",
  },
  sliderFill: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: 14,
    opacity: 0.3,
  },
  sliderThumb: {
    position: "absolute",
    width: 20,
    height: 20,
    borderRadius: 10,
    marginLeft: -10,
    top: 4,
  },
  fineBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  numberInput: {
    width: 48,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    textAlign: "center",
    fontSize: 12,
    fontWeight: "600",
    paddingVertical: 0,
  },
  // ---- Effects ----
  effectRow: {
    flexDirection: "row",
    alignItems: "center",
    padding: 12,
    borderRadius: 10,
    borderWidth: 1.5,
  },
  positionRow: {
    flexDirection: "row",
    gap: 10,
    marginBottom: 12,
  },
  positionBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1.5,
    alignItems: "center",
  },
  // ---- Music Panel ----
  categoryChip: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
    marginRight: 8,
  },
  bgmItem: {
    flexDirection: "row",
    alignItems: "center",
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 6,
  },
  // ---- Speed Panel ----
  speedDisplay: {
    alignItems: "center",
    marginBottom: 12,
  },
  speedValue: {
    fontSize: 36,
    fontWeight: "800",
    textAlign: "center",
  },
  speedOutputInfo: {
    fontSize: 13,
    marginTop: 2,
  },
  speedWarning: {
    fontSize: 12,
    fontWeight: "600",
    marginTop: 4,
  },
  speedSectionLabel: {
    fontSize: 12,
    fontWeight: "600",
    marginBottom: 6,
  },
  speedPresets: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: 12,
  },
  speedBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 10,
  },
  // ---- Apply Button ----
  applyBtn: {
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 4,
  },
  applyBtnText: {
    color: "#FFFFFF",
    fontWeight: "700",
    fontSize: 16,
  },
  // ---- Transition Panel ----
  transitionGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 12,
  },
  transitionItem: {
    width: 72,
    height: 64,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1.5,
  },
  transitionDurations: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  durationChip: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
  },
  // ---- Keyframe Panel ----
  keyframeBadge: {
    position: "absolute",
    top: 2,
    right: 2,
    width: 14,
    height: 14,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  keyframeRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderRadius: 8,
    marginBottom: 6,
  },
  // ---- Speed Curve ----
  speedCurveCard: {
    width: 80,
    borderRadius: 10,
    borderWidth: 1.5,
    padding: 6,
    alignItems: "center",
  },
  speedCurveViz: {
    width: 68,
    height: 32,
    marginBottom: 4,
    position: "relative",
  },
  // ---- Toolbar (Portrait) ----
  toolbar: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingVertical: 10,
    paddingBottom: 16,
    borderTopWidth: 0.5,
  },
  toolBtn: {
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
  },
  toolLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  groupIndicator: {
    position: "absolute",
    bottom: 0,
    width: 16,
    height: 3,
    borderRadius: 1.5,
  },
  subToolbar: {
    flexDirection: "row",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderBottomWidth: 0.5,
  },
  subToolBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  subToolLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  // ---- Toolbar (Landscape) ----
  toolbarLandscape: {
    flexDirection: "column",
    justifyContent: "center",
    alignItems: "center",
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderLeftWidth: 0.5,
    gap: 4,
  },
  toolBtnLandscape: {
    alignItems: "center",
    gap: 2,
    paddingVertical: 8,
    paddingHorizontal: 6,
  },
  // ---- Landscape Layout ----
  landscapeBody: {
    flex: 1,
    flexDirection: "row",
  },
  landscapeVideoArea: {
    flex: 1,
  },
  landscapePanelArea: {
    width: 280,
    borderLeftWidth: 0.5,
  },
  // ---- Error / Empty State ----
  errorContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
  },
  errorText: {
    fontSize: 16,
  },
  backButton: {
    paddingHorizontal: 24,
    paddingVertical: 10,
    borderRadius: 12,
  },
  // ---- Preview Badges ----
  previewBadges: {
    position: "absolute",
    top: 10,
    left: 10,
    flexDirection: "row",
    gap: 6,
    zIndex: 10,
  },
  previewBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
  },
  previewBadgeText: {
    color: "#FFFFFF",
    fontSize: 11,
    fontWeight: "700",
  },
  // ---- Fullscreen Button ----
  fullscreenBtn: {
    position: "absolute",
    bottom: 10,
    right: 10,
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 10,
  },
});
