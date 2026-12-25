import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { AccessibilityInfo, Alert, AppState, Platform, Pressable, ScrollView, Text, View, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { TRPCClientError } from "@trpc/client";
import { useVideoPlayer } from "expo-video";
import * as Haptics from "expo-haptics";
import * as ScreenOrientation from "expo-screen-orientation";
import { useFocusEffect } from "@react-navigation/native";
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { launchImageLibraryAsync } from "expo-image-picker";

import { FeedbackToast, useToast } from "@/components/feedback-toast";
import { ShortcutsHelpModal } from "@/components/editor/shortcuts-help-modal";
import { ProjectStatsModal } from "@/components/editor/project-stats-modal";
import { computeProjectStats } from "@/lib/project-stats";
import { findAdjacentKeyframeTime, toggleClipTransformKeyframeAtPlayhead, toggleClipVolumeKeyframeAtPlayhead } from "@/lib/direct-keyframe-edit";
import { addMarkersAtSelectedClips, addMarkersAtWorkArea, appendMarker, clearAllMarkers, cycleMarkerColorAtPlayhead, deleteMarkersInWorkArea, deleteMarkersOutsideWorkArea, findAdjacentMarker, findMarkerAtPlayhead, nudgeMarkerAtPlayhead, projectMarkers, removeMarker } from "@/lib/timeline-markers";
import { TimelineIndexModal } from "@/components/editor/timeline-index-modal";
import { PasteAttributesModal } from "@/components/editor/paste-attributes-modal";
import { ResetAttributesModal } from "@/components/editor/reset-attributes-modal";
import {
  availableAttributeCategories, availableResetCategories, copyClipAttributes, pasteAttributesToTracks,
  resetAttributesOnTracks, resetSelectionAttributes, supportsAttribute,
  type AttributeCategory, type CopiedClipAttributes,
} from "@/lib/clip-attributes";
import { copySelectedClips, cutSelectedClips, pasteClipsAtPlayhead, type ClipClipboardPayload } from "@/lib/clip-clipboard";
import { adjustSelectionSpeed, CLIP_SPEED_FINE_STEP, CLIP_SPEED_STEP, resetAllClipSpeeds, resetSelectionSpeed, toggleSelectionReverse } from "@/lib/clip-speed-actions";
import { ScreenContainer } from "@/components/screen-container";
import { rippleDeleteClips } from "@/lib/ripple-delete";
import {
  applyTrackSelection, batchDeleteClips, batchDuplicateClips, batchSetClipLabelColor, batchSetClipVolume, batchShiftClips,
  batchAdjustTrackSelectionVolume, batchClearTrackSelectionCrop, batchClearTrackSelectionKeyframes, batchClearTrackSelectionNotes,
  batchCycleTrackSelectionBlendMode, batchCycleTrackSelectionBlur,
  batchCycleTrackSelectionBlurIntensity, batchCycleTrackSelectionChromaKeyColor,
  batchCycleTrackSelectionNoiseReduction, batchCycleTrackSelectionAudioFinishingPreset,
  batchCycleTrackSelectionAudioFadeDuration, batchCycleTrackSelectionAutoDuckAmount,
  batchCycleTrackSelectionTransitionType, batchCycleTrackSelectionTransitionDuration,
  batchResetTrackSelectionVolume, batchSetTrackSelectionLabelColor, CLIP_VOLUME_COARSE_STEP, CLIP_VOLUME_FINE_STEP,
  CLIP_VOLUME_MICRO_STEP,
  selectAllEditableClips, selectClipsByLabelColor, selectClipsBySourceUri, selectDisabledClips, selectMutedClips, selectTrackClipsInTimeRange,
  hasActiveTransition, invertTrackSelection, selectClipsWithTransitions, selectEditableClipsOnTracks,
  hasSpeedModification, selectSpeedModifiedClips,
  clearAllClipKeyframes, hasActiveKeyframes, selectClipsWithKeyframes, selectCompoundClips,
  clearAllClipEffects, hasActiveEffects, selectClipsWithEffects,
  clearAllClipMasks, hasActiveMasks, selectClipsWithMasks,
  clearAllClipAudioProcessing, hasActiveAudioProcessing, selectClipsWithAudioProcessing,
  clearAllClipAttributes,
  clearAllClipNotes, hasClipNote, selectClipsWithNotes,
  clearAllClipTransforms, hasActiveTransform, selectClipsWithTransform,
  clearAllClipLabelColors, hasClipLabelColor, selectLabeledClips,
  batchToggleTrackSelectionAudioFade, batchToggleTrackSelectionAutoDuck, batchToggleTrackSelectionDisabled, batchToggleTrackSelectionFlip,
  batchToggleTrackSelectionBlurTarget, batchToggleTrackSelectionChromaKey,
  batchToggleTrackSelectionDefaultTransition, batchToggleTrackSelectionStabilize, pruneSelection,
  selectClipsBeforePlayhead, selectClipsFromPlayhead, toggleClipSelection, type ClipFlipAxis, type TrackSelection,
} from "@/lib/multi-select";
import { MultiTrackTimeline } from "@/components/multi-track-timeline";
import { BGM_TRACKS, FILTERS, type PanelType } from "@/components/editor/editor-options";
import { EditorPreview } from "@/components/editor/editor-preview";
import { editorStyles as styles } from "@/components/editor/editor-styles";
import { MaskClipTime } from "@/components/editor/mask-fx-panels";
import { closeAllGaps, closeGapAtPlayhead, closeGapsInWorkArea, closeTrackGaps, countEditableGaps, findAdjacentGap } from "@/lib/timeline-gaps";
import { clipEndTime, sanitizeClipTiming, splitClipAtPlayhead } from "@/lib/timeline-seek";
import { addMaskPoint, applyDraggedMaskPoint, canAddMaskPoint, patchMaskGeometry } from "@/lib/mask-overlay";
import { renderEditorToolPanel } from "@/components/editor/editor-tool-panels";
import { EditorHeader, EditorToolbar } from "@/components/editor/editor-toolbar";
import { captureStillFrameToLibrary, resolveStillFrameFallbackSource } from "@/lib/still-frame";
import { frameIndexAt } from "@/lib/preview/paused-frame";
import { GoToTimecodeModal } from "@/components/editor/go-to-timecode-modal";
import { formatSecondsAsTimecode } from "@/lib/timecode-parse";
import { FrameStepBar } from "@/components/editor/frame-step-bar";
import { MissingMediaBanner } from "@/components/editor/missing-media-banner";
import { buildRelinkSyncPayload, collectProjectMediaRefs, defaultCheckMediaExists, detectMissingMedia, pickReplacementMedia, type MediaRef } from "@/lib/media-relink";
import { getProxyService, type ProxyTranscodeService } from "@/lib/proxy-transcode-service";
import { findMissingProxySourceUris, nextPreviewProxies, shouldAutoGenerate } from "@/lib/proxy-ui-model";
import { loadProxyState, resolvePlaybackUri, type ProxyState } from "@/lib/proxy-media";
import { useColors } from "@/hooks/use-colors";
import { useOrientation } from "@/hooks/use-orientation";
import { useEditorPausedFrame } from "@/hooks/use-editor-paused-frame";
import { useEditorPlayback } from "@/hooks/use-editor-playback";
import { useRealtimePreview, useRoutedTransport } from "@/hooks/use-realtime-preview";
import { previewRouting, REALTIME_PREVIEW_SETTINGS, type PreviewRouting } from "@/lib/preview/realtime-preview";
import {
  COLOR_COMPARE_MODE_LABELS, DEFAULT_SPLIT_RATIO, buildBypassedLookProject, buildGradedPreviewProject,
  clampSplitRatio, hasActiveLookAdjustments, hasResettableProjectLook, nextCompareMode, nextFilterPreset, planProjectLookReset, shouldExitSplitOnPlay,
  type ColorCompareMode,
} from "@/lib/color-compare";
import {
  computeAdjustmentBoundaries, createAdjustmentLayer, EMPTY_ADJUSTMENT_LAYERS,
  removeAdjustmentLayer, resolveAdjustmentAtTime, resolveAdjustmentLayerRange, toggleAdjustmentLayerVisibility,
  updateAdjustmentLayer, type AdjustmentLayer, type AdjustmentLayerPatch,
} from "@/lib/adjustment-layers";
import { flattenCompoundClips, isCompoundClip, nestClips, nestRejectionMessage, sanitizeCompoundClips, unnestClip } from "@/lib/compound-clips";
import { AudioServiceError, createVoiceRecorder, extractAudio } from "@/lib/audio-service";
import { applySyncedSilenceCut, type TimeRange } from "@/lib/audio-analysis";
import { applyTextBasedCut, savedTextPatchForCut } from "@/lib/text-based-edit";
import { splitClipAtBeatMarkers } from "@/lib/beat-sync";
import { buildCaptionOverlays, CAPTION_ID_PREFIX, partitionCuesByDuration, type CaptionCue, type CaptionImportResult, type CaptionStyle } from "@/lib/auto-captions";
import { isCustomLutFilterId } from "@/lib/custom-luts";
import type { CustomColorPreset } from "@/lib/custom-presets";
import { trpc } from "@/lib/trpc";
import { transcribeProjectToCaptions, WhisperCaptionError, type CaptionLanguage } from "@/lib/whisper-captions";
import { pickedVideoDuration } from "@/lib/media-duration";
import { nextPreviewGuideMode, type PreviewGuideMode } from "@/lib/preview-guides";
import {
  applyTransitionToAllCuts, clearAllTransitions, countActiveTransitions, sanitizeTransitionDuration,
  DEFAULT_BATCH_TRANSITION_TYPE, DEFAULT_BATCH_TRANSITION_DURATION,
} from "@/lib/batch-transitions";
import { listenForEditorShortcuts, type EditorShortcutActions } from "@/lib/editor-shortcuts";
import { collectEditPoints, findAdjacentEditPoint } from "@/lib/edit-points";
import { sanitizeBezierPoints } from "@/lib/keyframes";
import { DEFAULT_COLOR_ADJUSTMENTS, useEditor, type BeatMarker, type ColorAdjustments, type ColorAdjustmentKey, type FrameLayout, type FrameSlot, type Keyframe, type KeyframeProperty, type LoudnessTarget, type StickerOverlay, type TextOverlay, type TimelineClip, type TimelineMarker, type TimelineWorkArea, type TimelineTrack, type TransitionType, type VideoEffect, type VideoFilter } from "@/lib/editor-context";
import { PORTRAIT_LAYOUT_DEFAULTS, computePortraitLayoutBudget } from "@/lib/editor-layout";
import { buildApplyUpdates, buildSyncPayload, deriveForKey, isSameValue, legacyFromTracks, mirrorProjectUpdates, pickSyncFields, stagedEditsOverwrittenBy, transitionPanelState, type EditorLocalState, type SyncFields } from "@/lib/editor-sync";
import { applySnsTemplate, type ApplySnsTemplateOptions, type SnsStyleTemplate } from "@/lib/sns-templates";
import { EDITOR_FPS, PREVIEW_RATE_REFUSED, adjacentFrame, createFrameTransport, displayFrame, formatTimecode } from "@/lib/editor-timing";
import { advanceReverseShuttle, formatShuttleLabel, shouldResetShuttleOnPause, stepShuttleForward, stepShuttleReverse, stopShuttle, type ShuttleRate } from "@/lib/shuttle-playback";
import {
  applySlip,
  captureSlip,
  getSlipBlockReason,
  planSlipSeek,
  resolveSelectedClip,
  SLIP_BLOCK_MESSAGES,
  SLIP_STEP_SECONDS,
  type SlipCommand,
} from "@/lib/timeline-slip";
import { sanitizeClipLabelColor, TRACK_COLOR_PALETTE, updateClipMeta, type ClipMetaPatch } from "@/lib/clip-meta";
import { isClipMuted, rememberClipVolumes, toggleClipMute, unmuteAllClips } from "@/lib/clip-mute";
import { enableAllClips, filterEnabledTrackClips, isClipDisabled, toggleClipDisabled } from "@/lib/clip-disable";
import { extractWorkAreaRange, liftWorkAreaRange } from "@/lib/work-area-edit";
import { canSplitAllAtTime, splitAllTracksAtPlayhead } from "@/lib/split-all-tracks";
import { joinThroughEdit } from "@/lib/through-edit";
import { extendEditToPlayhead, rippleTrimToPlayhead, trimToPlayhead, type RippleTrimDirection } from "@/lib/ripple-trim-playhead";
import { getClipTrackMoveAvailability, moveClipBetweenTracks, moveClipToTrackEdge } from "@/lib/clip-track-move";
import { alignClipToPlayhead, type ClipAlignEdge } from "@/lib/clip-align-playhead";
import { getClipSwapAvailability, swapClipWithNeighbor, type ClipSwapDirection } from "@/lib/clip-reorder";
import { frameNudgeStep, NUDGE_COARSE_SEC, nudgeClipPosition } from "@/lib/clip-nudge";
import { moveTrack, moveTrackToEdge, type TrackMoveDirection, type TrackMoveEdge } from "@/lib/track-meta";
import { createTrack, duplicateTrack, findAdjacentTrack, findEdgeTrack, removeEmptyTracks, removeTrackById } from "@/lib/track-manage";
import { clearAllTrackSolo, unmuteAllTracks, type TrackAudioResetResult } from "@/lib/track-audio-reset";
import { isMixerTrack, panToSpokenLabel, resetAllTrackMixers, resetAllTrackPans, resetAllTrackVolumes, resetTrackMixer, stepTrackPan, stepTrackVolume, TRACK_PAN_FINE_STEP, TRACK_VOLUME_FINE_STEP, volumeToDbLabel, type TrackPanAction } from "@/lib/audio-mixer";
import { resolveActiveTrackId, resolveTargetTrackIds, soloExclusiveTrack, toggleHideOtherTracks, toggleLockOtherTracks, toggleMuteOtherTracks, toggleTracksFlag, type TrackToggleFlag } from "@/lib/track-quick-toggle";
import { showAllTracks } from "@/lib/track-visibility";
import { filterEditableTracks, isTrackLocked, unlockAllTracks } from "@/lib/track-lock";
import { applyRoll, KEYBOARD_ROLL_BLOCK_MESSAGES, planKeyboardRoll, ROLL_STEP_SECONDS } from "@/lib/timeline-roll";
import { applySlide, planKeyboardSlide, SLIDE_BLOCK_MESSAGES, SLIDE_STEP_SECONDS, type SlideCommand } from "@/lib/timeline-slide";
import {
  centerWorkAreaAtPlayhead, computeRangeMidpoint, formatWorkAreaLabel, moveWorkAreaEndToPlayhead, moveWorkAreaToPlayhead,
  normalizeWorkArea, resolvePlayRangeTarget,
  setWorkAreaAll, setWorkAreaBetweenMarkers, setWorkAreaIn, setWorkAreaOut, setWorkAreaRange, shiftWorkArea, shouldLoopWorkArea,
  toggleWorkAreaLoop, workAreaPlaybackStartTime,
  WORK_AREA_SHIFT_STEP_SEC, type ShiftWorkAreaResult,
} from "@/lib/work-area";
import { findAdjacentClip, findClipAtPlayhead, selectBoundaryClip } from "@/lib/playhead-select";
import { computeSelectionTimeRange, rulerTimelineDuration } from "@/lib/timeline-ruler";

/** Stable empty timeline while no project is open. */
const EMPTY_TRACKS: TimelineTrack[] = [];

export default function EditorScreen() {
  const colors = useColors();
  const { client } = trpc.useUtils();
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
  const latestProject = useRef(project);
  latestProject.current = project;

  // Missing-media detection: re-run when the project changes or the set of referenced media changes.
  const mediaUriKey = useMemo(
    () => (project ? collectProjectMediaRefs(project).map((ref) => ref.uri).join("\n") : ""),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the referenced uris matter, not every edit of the project
    [project?.videoUri, project?.tracks, project?.bgmTrack, project?.voiceOvers, project?.frameSlots],
  );
  const [missingMedia, setMissingMedia] = useState<MediaRef[]>([]);
  useEffect(() => {
    const current = latestProject.current;
    if (!current) {
      setMissingMedia([]);
      return;
    }
    let cancelled = false;
    void detectMissingMedia(current, defaultCheckMediaExists).then((missing) => {
      if (!cancelled) setMissingMedia(missing);
    });
    return () => {
      cancelled = true;
    };
  }, [project?.id, mediaUriKey]);

  const captionRevision = `${project?.id ?? ""}:${state.openRevision}:${state.historyRevision}`;
  const latestCaptionRevision = useRef(captionRevision);
  latestCaptionRevision.current = captionRevision;
  // Local state is derived once per open/undo/redo key; the initial useState values, the
  // re-derive effect and the sync baseline all share it, so opening never dispatches a sync
  // (also under Strict Mode effect replay).
  const derivedRef = useRef<{ key: string; state: EditorLocalState } | null>(null);
  if (project) derivedRef.current = deriveForKey(derivedRef.current, project, `${state.openRevision}:${state.historyRevision}`);
  const initial = derivedRef.current?.state;
  const { orientation } = useOrientation();
  const isLandscape = orientation === "landscape";

  const [activePanel, setActivePanel] = useState<PanelType>("none");
  const [selectedFilter, setSelectedFilter] = useState("original");
  const [filterIntensity, setFilterIntensity] = useState(100);
  const [selectedCustomLutData, setSelectedCustomLutData] = useState<string | undefined>(undefined);
  const [customLutName, setCustomLutName] = useState<string | undefined>(undefined);
  const [textInput, setTextInput] = useState("");
  const [textColor, setTextColor] = useState("#FFFFFF");
  const [textPosition, setTextPosition] = useState<"top" | "center" | "bottom">("bottom");
  const [textSize, setTextSize] = useState(24);
  const [selectedBgmCategory, setSelectedBgmCategory] = useState("すべて");
  const [selectedBgm, setSelectedBgm] = useState<string | null>(null);
  const [bgmVolume, setBgmVolume] = useState(0.7);

  // Before / after colour comparison: view-only UI state. It is never persisted, never part of the
  // project, and changing it never dispatches (so no undo / redo entry).
  const [compareMode, setCompareMode] = useState<ColorCompareMode>("off");
  const [compareSplitRatio, setCompareSplitRatio] = useState(DEFAULT_SPLIT_RATIO);
  const changeCompareSplitRatio = useCallback((ratio: number) => setCompareSplitRatio(clampSplitRatio(ratio)), []);

  // Multi-frame state
  const [frameLayout, setFrameLayout] = useState<FrameLayout>(project?.frameLayout ?? "single");
  const [frameSlots, setFrameSlots] = useState<FrameSlot[]>(project?.frameSlots ?? []);

  const relinkMissingMedia = useCallback(async (ref: MediaRef) => {
    const notify = (message: string) => (Platform.OS === "web" ? alert(message) : Alert.alert("再リンクできませんでした", message));
    try {
      const newUri = await pickReplacementMedia(ref.kind);
      if (!newUri) return;
      const latest = latestProject.current;
      if (!latest) return;
      // A legacy project (no `tracks`) is displayed from derived fallback tracks; relink those too.
      const fallbackTracks = latest.tracks ? undefined : derivedRef.current?.state.tracks;
      const { payload, replacedCount } = buildRelinkSyncPayload(latest, fallbackTracks, ref.uri, newUri);
      if (replacedCount === 0) return;
      if (payload.frameSlots) {
        // Keep staged local slot edits; only swap the relinked uri in the local mirror.
        setFrameSlots((prev) => prev.map((slot) => (slot.videoUri === ref.uri ? { ...slot, videoUri: newUri } : slot)));
      }
      dispatch({ type: "SYNC_CURRENT_PROJECT", payload });
    } catch (e) {
      notify(e instanceof Error ? e.message : "ファイルを選択できませんでした。");
    }
  }, [dispatch]);

  // Multi-text overlay state
  const [textOverlays, setTextOverlays] = useState<TextOverlay[]>(initial?.textOverlays ?? []);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);

  // Timeline tracks: the project (editor reducer) is the single source of truth, so UNDO / REDO
  // show the restored tracks on the very same render. A legacy project without `tracks` shows the
  // derived default tracks without writing them; its first edit starts from those (fallbackTracks).
  const projectTracks = project?.tracks;
  const sanitizedProjectTracks = useMemo(() => projectTracks && sanitizeCompoundClips(projectTracks), [projectTracks]);
  const tracks = sanitizedProjectTracks ?? initial?.tracks ?? EMPTY_TRACKS;
  const editableGapCount = useMemo(() => countEditableGaps(tracks), [tracks]);
  const setTracks = useCallback((updater: SetStateAction<TimelineTrack[]>, history?: "separate") => {
    dispatch({ type: "UPDATE_TRACKS", updater, fallbackTracks: derivedRef.current?.state.tracks, at: history === "separate" ? undefined : Date.now() });
  }, [dispatch]);
  const [adjustmentLayers, setAdjustmentLayers] = useState(initial?.adjustmentLayers);
  const playbackTracks = useMemo(() => flattenCompoundClips(tracks), [tracks]);
  // Legacy project timing mirrors the first clip of the first video track.
  const panelClip = legacyFromTracks(tracks);
  const speed = panelClip.speed ?? project?.speed ?? 1;
  const trimStart = panelClip.trimStart ?? project?.trimStart ?? 0;
  const trimEnd = panelClip.trimEnd ?? project?.trimEnd ?? 0;
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [copiedAttributes, setCopiedAttributes] = useState<CopiedClipAttributes | null>(null);
  const [clipClipboard, setClipClipboard] = useState<ClipClipboardPayload | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [selection, setSelection] = useState<TrackSelection | null>(null);
  useEffect(() => {
    setSelection(null);
    setResetOpen(false);
    setPasteOpen(false);
  }, [state.openRevision]);
  useEffect(() => {
    setSelection(previous => {
      if (!previous) return null;
      const next = new Map<string, Set<string>>();
      for (const track of tracks) {
        const ids = previous.get(track.id);
        if (!ids) continue;
        const live = pruneSelection([track], ids);
        if (live.size) next.set(track.id, live);
      }
      return next;
    });
  }, [tracks]);
  const { message, showToast, dismissToast } = useToast();
  useEffect(() => {
    if (message && Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(message.text);
  }, [message]);
  const selectedClipIdRef = useRef(selectedClipId);
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const addTrackSequence = useRef(0);
  const [selectedTransition, setSelectedTransition] = useState<TransitionType>("none");
  const [transitionDuration, setTransitionDuration] = useState(DEFAULT_BATCH_TRANSITION_DURATION);
  const batchType = selectedTransition !== "none" ? selectedTransition : DEFAULT_BATCH_TRANSITION_TYPE;
  const activeTransitionCount = useMemo(() => countActiveTransitions(tracks), [tracks]);
  const [activeKeyframeProperty, setActiveKeyframeProperty] = useState<KeyframeProperty>("x");
  const [keyframeEasing, setKeyframeEasing] = useState<Keyframe["easing"]>("linear");
  const [keyframeBezier, setKeyframeBezier] = useState<[number, number, number, number]>([0, 0, 1, 1]);
  const [effects, setEffects] = useState<VideoEffect[]>(project?.effects ?? []);
  const [colorAdj, setColorAdj] = useState<ColorAdjustments>(project?.colorAdjustments ?? { ...DEFAULT_COLOR_ADJUSTMENTS });
  const [isFullscreenPreview, setIsFullscreenPreview] = useState(false);
  const [guideMode, setGuideMode] = useState<PreviewGuideMode>("off");
  const handleCycleGuideMode = useCallback(() => setGuideMode(nextPreviewGuideMode), []);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number } | null>(null);
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);

  // Sticker state
  const [stickers, setStickers] = useState<StickerOverlay[]>(initial?.stickers ?? []);
  const [selectedStickerId, setSelectedStickerId] = useState<string | null>(null);

  // Beat markers
  const [beatMarkers, setBeatMarkers] = useState<BeatMarker[]>(initial?.beatMarkers ?? []);

  // Timeline markers
  const [showGoToTimecodeModal, setShowGoToTimecodeModal] = useState(false);
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false);
  const [indexOpen, setIndexOpen] = useState(false);
  const [statsOpen, setStatsOpen] = useState(false);
  const [markers, setMarkers] = useState<TimelineMarker[]>(initial?.markers ?? []);
  const [markerColor, setMarkerColor] = useState("#FF3B30");
  const [markerLabel, setMarkerLabel] = useState("");
  const projectStats = useMemo(() => {
    if (!statsOpen) return null;
    return computeProjectStats(
      project ? { ...project, tracks, markers, stickers, textOverlays, adjustmentLayers } : project,
      { missingMediaCount: missingMedia.length },
    );
  }, [statsOpen, project, tracks, markers, stickers, textOverlays, adjustmentLayers, missingMedia.length]);

  // Loudness
  const [loudnessTarget, setLoudnessTarget] = useState<LoudnessTarget>(project?.loudnessSettings?.target ?? "streaming");

  // Current playback position for timeline playhead
  const [currentPlaybackTime, setCurrentPlaybackTime] = useState(0);
  const canSplitAll = useMemo(() => canSplitAllAtTime(tracks, currentPlaybackTime), [tracks, currentPlaybackTime]);

  // Directly-manipulated model state (timeline clips, keyframes, clip tools, "apply to all",
  // overlays, stickers, markers) lives in local state; commit the fields the user changed since
  // they were derived from the project (rules: lib/editor-sync.ts) so autosave persists them.
  // `tracks` is committed by setTracks (UPDATE_TRACKS) itself: the baseline always takes the
  // current project tracks, so this effect never writes tracks (nor stale tracks after UNDO / REDO).
  const syncBaseline = useRef<SyncFields | null>(null);
  const baselineWithTracks = useCallback((current: TimelineTrack[]): SyncFields | null =>
    syncBaseline.current && { ...syncBaseline.current, tracks: current }, []);
  useEffect(() => {
    if (!latestProject.current) return;
    const local = pickSyncFields({ tracks, textOverlays, stickers, beatMarkers, markers, adjustmentLayers });
    const payload = buildSyncPayload(local, baselineWithTracks(tracks));
    if (!payload) return;
    syncBaseline.current = local;
    dispatch({ type: "SYNC_CURRENT_PROJECT", payload, at: Date.now() });
  }, [tracks, textOverlays, stickers, beatMarkers, markers, adjustmentLayers, dispatch, baselineWithTracks]);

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

  // Only the two playback surfaces see these copies. Paused frames, edits and exports use originals.
  const [proxies, setProxies] = useState<ProxyState | null>(null);
  const [latestProxies, setLatestProxies] = useState<ProxyState | null>(null);
  useFocusEffect(useCallback(() => {
    let focused = true;
    let revision = 0;
    let batch: ReturnType<ProxyTranscodeService["generateMissing"]> | undefined;
    let unsubscribe: (() => void) | undefined;
    async function refresh(generate: boolean) {
      const request = ++revision;
      const { config, entries } = await loadProxyState();
      const available: ProxyState["entries"] = Object.create(null);
      if (config.enabled) {
        for (const source of mediaUriKey.split("\n")) {
          const entry = entries[source];
          if (entry && await defaultCheckMediaExists(entry.proxyUri)) available[source] = entry;
        }
      }
      if (!focused || request !== revision) return;
      setLatestProxies(config.enabled && Object.keys(available).length ? { config, entries: available } : null);
      if (!generate || !config.enabled) return;
      const service = await getProxyService();
      const current = latestProject.current;
      if (request !== revision || !current || current.id !== project?.id || !shouldAutoGenerate({
        focused, appActive: AppState.currentState === "active", enabled: config.enabled, supported: service.isSupported(),
      })) return;
      unsubscribe = service.subscribe(() => { void refresh(false).catch(() => undefined); });
      batch = service.generateMissing(findMissingProxySourceUris([current], available, config), config, { retryFailed: false });
    }
    function stop() {
      revision++;
      unsubscribe?.();
      batch?.cancel();
    }
    const sub = AppState.addEventListener("change", status => {
      stop();
      if (status === "active") void refresh(true).catch(() => undefined);
    });
    void refresh(true).catch(() => undefined);
    return () => { focused = false; sub.remove(); stop(); };
  }, [mediaUriKey, project?.id]));
  const playbackUri = useCallback((uri: string) => proxies
    ? resolvePlaybackUri(uri, proxies.config, proxies.entries) : uri, [proxies]);
  const proxyTracks = useMemo(() => !proxies ? playbackTracks : playbackTracks.map(track =>
    track.type !== "video" ? track : {
      ...track, clips: track.clips.map(clip => ({ ...clip, sourceUri: playbackUri(clip.sourceUri) })),
    }), [playbackTracks, playbackUri, proxies]);
  const previewTracks = useMemo(() => {
    const enabled = filterEnabledTrackClips(proxyTracks);
    if (enabled === proxyTracks) return enabled;
    // Empty lanes otherwise fall back to the original video or its full-volume soundtrack.
    return enabled.map((track, index) => {
      if (track.clips.length || !proxyTracks[index].clips.length) return track;
      if (track.type === "video") return { ...track, isHidden: true };
      if (track.type === "audio") return { ...track, volume: 0 };
      return track;
    });
  }, [proxyTracks]);
  const hasDisabledVideo = playbackTracks.some(track => track.type === "video" && track.clips.some(isClipDisabled));
  const previewSource = hasDisabledVideo
    ? previewTracks.find(track => track.type === "video" && !track.isHidden && track.clips.length)?.clips[0].sourceUri ?? null
    : playbackUri(project?.videoUri ?? "");
  const player = useVideoPlayer(previewSource, (p) => {
    p.loop = true;
    // Initial settings will be applied by useEffect after mount
  });
  // Frame stepping / timeline seeking (rules: lib/editor-timing.ts)
  const [transport] = useState(() => createFrameTransport());
  const [shuttleRate, setShuttleRate] = useState<ShuttleRate>(0);
  const shuttleRateRef = useRef<ShuttleRate>(0);
  const reverseShuttleTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const initializePreviewRef = useRef<(() => void) | null>(null);

  // Reapply the latest volume after the Web video element has had time to mount.
  useEffect(() => {
    if (!player) return;
    const timer = setTimeout(() => initializePreviewRef.current?.(), 300);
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

  // Read the committed selection when restoring without triggering a restore on selection changes.
  useEffect(() => {
    selectedClipIdRef.current = selectedClipId;
  }, [selectedClipId]);

  // (Re-)derive all local mirrors from the project when it is opened and after undo/redo, so a
  // later edit never sends stale local values back over the restored snapshot.
  useEffect(() => {
    const d = derivedRef.current?.state;
    if (!latestProject.current || !d) return;
    setSelectedFilter(d.selectedFilter);
    setFilterIntensity(d.filterIntensity);
    setSelectedCustomLutData(d.selectedCustomLutData);
    setCustomLutName(d.customLutName);
    setTextInput(d.textInput);
    setTextColor(d.textColor);
    setTextPosition(d.textPosition);
    setTextSize(d.textSize);
    setSelectedBgm(d.selectedBgm);
    setBgmVolume(d.bgmVolume);
    setFrameLayout(d.frameLayout);
    setFrameSlots(d.frameSlots);
    setTextOverlays(d.textOverlays);
    setAdjustmentLayers(d.adjustmentLayers);
    setEffects(d.effects);
    setColorAdj(d.colorAdj);
    setStickers(d.stickers);
    setBeatMarkers(d.beatMarkers);
    setMarkers(d.markers);
    setLoudnessTarget(d.loudnessTarget);
    const tp = transitionPanelState(d.tracks, selectedClipIdRef.current);
    setSelectedTransition(tp.type);
    setTransitionDuration(tp.duration);
    syncBaseline.current = pickSyncFields(d);
  }, [state.openRevision, state.historyRevision]);

  // Keep player mount, playing subscription and project re-derivation above the
  // playback effects so their registration and cleanup order matches the editor lifecycle.
  // Realtime GPU preview (SPEC 3A §10): once a plan is loaded the native surface replaces VideoView,
  // otherwise (Web, unsupported plan, kill switch) the expo-video + paused-frame path runs unchanged.
  // "Before" renders a look-free copy of the project (native preview, paused frame, scopes), so the
  // true original shows immediately without touching the project or its history.
  // The staged (not yet applied) look in the panels, so Compare is accurate before "Apply".
  const stagedLookFilter = useMemo<VideoFilter | null>(() => {
    if (selectedCustomLutData) {
      return { id: selectedFilter, name: customLutName ?? "Custom LUT", intensity: filterIntensity, customLutData: selectedCustomLutData };
    }
    return selectedFilter === "original" ? null : { id: selectedFilter, name: "", intensity: filterIntensity };
  }, [selectedFilter, filterIntensity, selectedCustomLutData, customLutName]);
  const gradedPreviewProject = useMemo(
    () => (project && compareMode === "split"
      ? buildGradedPreviewProject(project, { filter: stagedLookFilter, colorAdjustments: colorAdj, adjustmentLayers })
      : null),
    [project, compareMode, stagedLookFilter, colorAdj, adjustmentLayers],
  );
  // Look-free copy: same tracks / layers / overlays, zero look. Built from `project` (the three look
  // fields are overwritten anyway) so its identity stays stable while sliders are dragged.
  const bypassedPreviewProject = useMemo(
    () => (project && compareMode !== "off" ? buildBypassedLookProject(project) : null),
    [project, compareMode],
  );
  const previewProject = compareMode === "before" ? bypassedPreviewProject ?? project : project;
  const playbackProject = useMemo(() => !proxies || !previewProject ? previewProject : {
    ...previewProject,
    videoUri: playbackUri(previewProject.videoUri),
    tracks: proxyTracks,
    frameSlots: previewProject.frameSlots?.map(slot => ({ ...slot, videoUri: playbackUri(slot.videoUri) })),
  }, [previewProject, playbackUri, proxyTracks, proxies]);
  const realtime = useRealtimePreview(playbackProject);
  const surfaceRouting = previewRouting(realtime.state, isPlaying);
  // The split view needs the expo VideoView (ungraded) under the graded paused frame, so it never
  // runs on the native surface: fall back to the expo path while comparing.
  const routing: PreviewRouting = compareMode === "split" && surfaceRouting.surface === "native"
    ? {
      surface: "fallback", isPlaying, showPausedFrame: true, showFilterOverlay: true,
      pauseExpoPlayer: false, muteExpoPlayer: false, pollExpoPlayer: true,
    }
    : surfaceRouting;
  const nativePreview = routing.surface === "native" && realtime.controller !== null;
  // Entering the split while the native surface plays: stop it, the expo path resumes paused.
  const { controller: realtimeController } = realtime;
  useEffect(() => {
    if (compareMode === "split") realtimeController?.pause();
  }, [compareMode, realtimeController]);
  const {
    effectivePlayerState, applyPreviewVolume, getWebVideoElement, activeVideoClipIdRef, slipSeekRef,
    transportMap, timing, timeUnreadable, shuttleRateRefused, seekToStart,
    seekToTimelineTime: seekFallback, stepFrame: stepFallback, togglePlay: toggleFallback,
  } = useEditorPlayback({
    player, isPlaying, transport, project: playbackProject, tracks: previewTracks,
    currentPlaybackTime, setCurrentPlaybackTime, suspended: nativePreview,
    shuttleMultiplier: shuttleRate === 2 || shuttleRate === 4 ? shuttleRate : 1,
  });
  initializePreviewRef.current = () => {
    if (nativePreview) return;
    applyPreviewVolume();
    // Keep a frame step or seek already performed on this player.
    if (!transport.hasSought(player)) seekToStart({ delayedInit: true });
  };
  const { isPlaying: previewIsPlaying, seekToTimelineTime: seekTransport, stepFrame: stepTransport, togglePlay: toggleTransport } = useRoutedTransport({
    realtime, routing, player, transport, fallbackIsPlaying: isPlaying, currentPlaybackTime, setCurrentPlaybackTime,
    fallback: { togglePlay: toggleFallback, seekToTimelineTime: seekFallback, stepFrame: stepFallback },
  });

  // Work area points use output time, including any speed changes.
  const timelineTotalDuration = rulerTimelineDuration(tracks, project?.duration ?? 0);
  const normalizedWorkArea = useMemo(() => normalizeWorkArea(project?.workArea, timelineTotalDuration),
    [project?.workArea, timelineTotalDuration]);
  const editPoints = useMemo(() => collectEditPoints({
    tracks, markers: project?.markers, workArea: normalizedWorkArea, duration: timelineTotalDuration,
  }), [tracks, project?.markers, normalizedWorkArea, timelineTotalDuration]);
  const prevEditPoint = findAdjacentEditPoint(editPoints, currentPlaybackTime, -1);
  const nextEditPoint = findAdjacentEditPoint(editPoints, currentPlaybackTime, 1);
  const loopArea = normalizedWorkArea?.loop ? normalizedWorkArea : undefined;
  const reverseShuttleTarget = useRef({ seek: seekTransport, minTime: 0, maxTime: 0, loop: false });
  reverseShuttleTarget.current = {
    seek: seekTransport,
    minTime: loopArea?.inPoint ?? 0,
    maxTime: loopArea?.outPoint ?? timelineTotalDuration,
    loop: !!loopArea,
  };
  const clearReverseShuttle = useCallback(() => {
    if (reverseShuttleTimer.current === null) return;
    clearInterval(reverseShuttleTimer.current);
    reverseShuttleTimer.current = null;
  }, []);
  const resetShuttle = useCallback(() => {
    clearReverseShuttle();
    shuttleRateRef.current = stopShuttle();
    setShuttleRate(shuttleRateRef.current);
  }, [clearReverseShuttle]);
  useEffect(() => {
    resetShuttle();
    return clearReverseShuttle;
  }, [player, project?.id, resetShuttle, clearReverseShuttle]);

  const seekToTimelineTime = useCallback((time: number) => {
    resetShuttle();
    seekTransport(time);
  }, [resetShuttle, seekTransport]);
  const stepFrame = useCallback((direction: -1 | 1) => {
    resetShuttle();
    stepTransport(direction);
  }, [resetShuttle, stepTransport]);

  const lastLoopSeek = useRef(-Infinity);
  const previousPlayingTime = useRef<number | null>(null);
  const isTransportPlaying = useCallback(() => {
    const video = getWebVideoElement();
    return video ? !video.paused : previewIsPlaying;
  }, [getWebVideoElement, previewIsPlaying]);
  const toggleWorkAreaPlayback = useCallback(() => {
    if (!isTransportPlaying()) {
      const start = workAreaPlaybackStartTime(normalizedWorkArea, currentPlaybackTime);
      if (start !== null) {
        lastLoopSeek.current = Date.now();
        seekTransport(start);
      }
    }
    toggleTransport();
  }, [isTransportPlaying, normalizedWorkArea, currentPlaybackTime, seekTransport, toggleTransport]);
  const togglePlay = useCallback(() => {
    resetShuttle();
    toggleWorkAreaPlayback();
  }, [resetShuttle, toggleWorkAreaPlayback]);

  const handleShuttleStop = () => {
    if (previewIsPlaying) toggleTransport();
    else player.pause(); // Cancel a Web play request awaiting its event.
    resetShuttle();
  };
  const applyShuttle = (rate: ShuttleRate) => {
    if (rate === 0) {
      handleShuttleStop();
      return;
    }
    shuttleRateRef.current = rate;
    setShuttleRate(rate);
    if (rate > 0) {
      clearReverseShuttle();
      if (!isTransportPlaying()) toggleWorkAreaPlayback();
      return;
    }
    if (reverseShuttleTimer.current !== null) return;
    player.pause();
    // Keep a continuous timeline position even when the preview rounds a seek to the last frame.
    let time = currentPlaybackTime;
    let lastTick = performance.now();
    reverseShuttleTimer.current = setInterval(() => {
      const now = performance.now();
      const target = reverseShuttleTarget.current;
      const next = advanceReverseShuttle(Math.min(time, target.maxTime), shuttleRateRef.current,
        (now - lastTick) / 1000, target);
      lastTick = now;
      time = next.time;
      target.seek(time);
      if (next.stop) resetShuttle();
    }, 60);
  };
  const handleShuttleForward = () => applyShuttle(stepShuttleForward(shuttleRateRef.current));
  const handleShuttleReverse = () => applyShuttle(stepShuttleReverse(shuttleRateRef.current));

  useEffect(() => {
    if (!previewIsPlaying || shuttleRateRef.current < 0 || !normalizedWorkArea?.loop) {
      previousPlayingTime.current = null;
      lastLoopSeek.current = -Infinity;
      return;
    }
    const { inPoint, outPoint } = normalizedWorkArea;
    // A one-frame range is shorter than the default seek tolerance.
    const epsilon = Math.min(0.05, (outPoint - inPoint) / 2);
    const previous = previousPlayingTime.current;
    previousPlayingTime.current = currentPlaybackTime;
    // The source can wrap between preview samples before we observe its end.
    const wrapped = previous !== null && previous >= inPoint && currentPlaybackTime < inPoint - epsilon;
    const target = wrapped ? inPoint : shouldLoopWorkArea(normalizedWorkArea, currentPlaybackTime, epsilon);
    if (target === null || Date.now() - lastLoopSeek.current < 80) return;
    lastLoopSeek.current = Date.now();
    seekTransport(target);
  }, [previewIsPlaying, normalizedWorkArea, currentPlaybackTime, seekTransport]);

  // Both preview engines can rebuild on a source change. Restore the paused timeline position
  // after the player's initial seek without dispatching an edit.
  const previousProxies = useRef(proxies);
  useEffect(() => {
    if (previousProxies.current !== proxies) {
      previousProxies.current = proxies;
      if (!previewIsPlaying && currentPlaybackTime > 0) seekTransport(currentPlaybackTime);
    }
  }, [proxies, previewIsPlaying, currentPlaybackTime, seekTransport]);
  useEffect(() => {
    setProxies(applied => nextPreviewProxies(applied, latestProxies, previewIsPlaying));
  }, [latestProxies, previewIsPlaying]);

  // Web keyboard shortcuts, active only while this screen is in front.
  const [zoomInTrigger, setZoomInTrigger] = useState(0);
  const [zoomOutTrigger, setZoomOutTrigger] = useState(0);
  const [resetZoomTrigger, setResetZoomTrigger] = useState(0);
  const [centerPlayheadTrigger, setCenterPlayheadTrigger] = useState(0);
  const [zoomToSelectionTrigger, setZoomToSelectionTrigger] = useState(0);
  const [zoomToWorkAreaTrigger, setZoomToWorkAreaTrigger] = useState(0);
  const [fitZoomTrigger, setFitZoomTrigger] = useState(0);
  const [toggleSnapTrigger, setToggleSnapTrigger] = useState(0);
  const shortcutActions = useRef<EditorShortcutActions | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "web") return;
      const unsubscribe = listenForEditorShortcuts(window, () => shortcutActions.current);
      return () => {
        unsubscribe();
        resetShuttle();
      };
    }, [resetShuttle])
  );

  // Portrait vertical budget: the preview keeps a guaranteed height, the panel and the timeline
  // share what is left. `openBudget` assumes the panel is open so a closed panel can animate to it.
  const { height: viewportHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const hasClipBar = useMemo(
    () => !!selection || (!!selectedClipId && tracks.some((track) => track.clips.some((clip) => clip.id === selectedClipId))),
    [tracks, selectedClipId, selection],
  );
  const budgetInput = { viewportHeight, safeAreaVertical: insets.top + insets.bottom, hasClipBar };
  const budget = computePortraitLayoutBudget({ ...budgetInput, hasActivePanel: activePanel !== "none" });
  const portraitPanelTarget = computePortraitLayoutBudget({ ...budgetInput, hasActivePanel: true }).panelHeight;
  const panelTargetHeight = isLandscape ? 240 : portraitPanelTarget;

  // Re-fit an open panel when the clip bar appears/disappears or the viewport changes.
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  useEffect(() => {
    if (activePanelRef.current === "none") return;
    panelHeight.value = withTiming(panelTargetHeight, { duration: 200, reduceMotion: ReduceMotion.System });
  }, [panelTargetHeight, panelHeight]);

  const openPanel = useCallback(
    (panel: PanelType) => {
      if (Platform.OS !== "web") {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
      if (activePanel === panel) {
        setActivePanel("none");
        panelOpacity.value = withTiming(0, { duration: 150 });
        panelHeight.value = withTiming(0, { duration: panel === "adjustment" ? 180 : 250, reduceMotion: ReduceMotion.System });
      } else {
        setActivePanel(panel);
        panelHeight.value = withTiming(panelTargetHeight, { duration: panel === "adjustment" ? 180 : 280, reduceMotion: ReduceMotion.System });
        panelOpacity.value = withTiming(1, { duration: 200 });
      }
    },
    [activePanel, panelHeight, panelOpacity, panelTargetHeight]
  );

  // Latest local values, read by applyChanges at call time (never a stale closure).
  const latestLocal = useRef<EditorLocalState | null>(null);
  latestLocal.current = {
    tracks, textOverlays, stickers, beatMarkers, markers,
    ...(adjustmentLayers !== undefined ? { adjustmentLayers } : {}),
    trimStart, trimEnd, speed,
    selectedFilter, filterIntensity, selectedCustomLutData, customLutName, textInput, textColor, textPosition, textSize,
    selectedBgm, bgmVolume, frameLayout, frameSlots, effects, colorAdj, loudnessTarget,
  };

  const { silenceSource, beatSource } = useMemo(() => {
    const mediaClipFor = (type: TimelineTrack["type"]) => tracks
      .filter((track) => track.type === type).flatMap((track) => track.clips)
      .find((clip) => !isCompoundClip(clip) && clip.sourceUri?.trim());
    const selected = selectedClipId
      ? tracks.flatMap((track) => track.clips).find((clip) => clip.id === selectedClipId)
      : undefined;
    const firstVideoClip = mediaClipFor("video");
    return {
      silenceSource: isCompoundClip(selected) ? undefined : selected ?? firstVideoClip,
      beatSource: mediaClipFor("audio") ?? mediaClipFor("bgm") ?? firstVideoClip,
    };
  }, [tracks, selectedClipId]);
  const latestAnalysisSources = useRef({ silenceSource, beatSource });
  latestAnalysisSources.current = { silenceSource, beatSource };

  const commitLiveEdit = useCallback((current: EditorLocalState, edit: Partial<SyncFields>, projectPatch?: { textOverlay?: null }) => {
    const local = { ...current, ...edit };
    const fields = pickSyncFields(local);
    // Tracks are compared with the ones on screen (the project), never a stale baseline.
    const payload = buildSyncPayload(fields, baselineWithTracks(current.tracks));
    if (!payload) return;
    latestLocal.current = local;
    syncBaseline.current = fields;
    // A discrete edit gets its own history entry, separate from nearby drag edits. Tracks change
    // in the project itself, so the view follows without a local mirror.
    dispatch({ type: "SYNC_CURRENT_PROJECT", payload: { ...payload, ...projectPatch } });
    if (edit.adjustmentLayers) setAdjustmentLayers(edit.adjustmentLayers);
    if (edit.textOverlays) setTextOverlays(edit.textOverlays);
    if (edit.stickers) setStickers(edit.stickers);
    if (edit.markers) setMarkers(edit.markers);
    if (edit.beatMarkers) setBeatMarkers(edit.beatMarkers);
  }, [dispatch, baselineWithTracks]);

  const selectClip = useCallback((clipId: string | null, nextTracks: TimelineTrack[], trackId: string | null) => {
    setSelectedClipId(clipId);
    setSelectedTrackId(trackId);
    const transition = transitionPanelState(nextTracks, clipId);
    setSelectedTransition(transition.type);
    setTransitionDuration(transition.duration);
  }, []);

  const commitNest = useCallback((trackId: string, clipIds: string[], id: string) => {
    const current = latestLocal.current;
    if (!current) return;
    const result = nestClips(current.tracks, trackId, clipIds, { id });
    if (!result.ok) return;
    commitLiveEdit(current, { tracks: result.tracks });
    selectClip(result.clipId, result.tracks, trackId);
  }, [commitLiveEdit, selectClip]);

  const commitUnnest = useCallback((trackId: string, clipId: string) => {
    const current = latestLocal.current;
    if (!current) return;
    const result = unnestClip(current.tracks, clipId, trackId);
    if (!result.ok) return;
    commitLiveEdit(current, { tracks: result.tracks });
    selectClip(result.clipIds[0] ?? null, result.tracks, trackId);
  }, [commitLiveEdit, selectClip]);

  function handleNestSelectedClips() {
    const current = latestLocal.current;
    if (!current) return;

    let trackId: string;
    let clipIds: string[];
    if (selection && selection.size > 0) {
      if (selection.size > 1) return showToast("同一トラック上のクリップを選択してください");
      const [[selectedTrackId, ids]] = selection;
      trackId = selectedTrackId;
      clipIds = [...ids];
      if (isTrackLocked(current.tracks.find(track => track.id === trackId))) {
        return showToast("トラックがロックされています");
      }
    } else if (selected) {
      trackId = selected.track.id;
      clipIds = [selected.clip.id];
    } else {
      return showToast("クリップを選択してください");
    }

    const id = `clip_${Date.now()}_${Math.floor(Math.random() * 10000).toString().padStart(4, "0")}`;
    const result = nestClips(current.tracks, trackId, clipIds, { id });
    if (!result.ok) return showToast(nestRejectionMessage(result.reason));

    commitLiveEdit(current, { tracks: result.tracks });
    setSelection(null);
    selectClip(result.clipId, result.tracks, trackId);
    showToast("コンパウンドクリップを作成しました", "success");
  }

  function handleUnnestSelectedClip() {
    const current = latestLocal.current;
    if (!current) return;
    if (selection) return showToast("コンパウンドクリップを1つ選択してください");
    if (!selected) return showToast("コンパウンドクリップを選択してください");

    const trackId = selected.track.id;
    if (isTrackLocked(current.tracks.find(track => track.id === trackId))) {
      return showToast("トラックがロックされています");
    }
    const result = unnestClip(current.tracks, selected.clip.id, trackId);
    if (!result.ok) {
      return showToast({
        "not-found": "対象のクリップが見つかりません",
        "not-compound": "選択したクリップはコンパウンドクリップではありません",
      }[result.reason]);
    }

    commitLiveEdit(current, { tracks: result.tracks });
    selectClip(result.clipIds[0] ?? null, result.tracks, trackId);
    showToast(`${result.clipIds.length}件のクリップに展開しました`, "success");
  }

  const commitAdjustment = useCallback((change: (layers: readonly AdjustmentLayer[]) => AdjustmentLayer[]) => {
    const current = latestLocal.current;
    if (!current) return false;
    const layers = current.adjustmentLayers ?? EMPTY_ADJUSTMENT_LAYERS;
    const next = change(layers);
    if (next === layers) return false;
    commitLiveEdit(current, { adjustmentLayers: next });
    return latestLocal.current?.adjustmentLayers === next;
  }, [commitLiveEdit]);

  const addAdjustment = (range: { startTime: number; endTime: number }) => {
    return commitAdjustment((layers) => createAdjustmentLayer(layers, {
      ...range,
      id: `adj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: `調整 ${layers.length + 1}`,
    }));
  };

  const handleAddAdjustmentLayer = () => {
    const workArea = project?.workArea;
    // The timeline normalizer can expand empty ranges to one frame. Keep only the saved span.
    const adjustmentWorkArea = normalizedWorkArea && workArea ? {
      inPoint: Math.max(normalizedWorkArea.inPoint, workArea.inPoint),
      outPoint: Math.min(normalizedWorkArea.outPoint, workArea.outPoint),
    } : undefined;
    const range = resolveAdjustmentLayerRange(adjustmentWorkArea, currentPlaybackTime, timelineTotalDuration);
    if (!range || !addAdjustment(range)) {
      showToast("調整レイヤーを追加できません");
      return;
    }

    void Haptics.selectionAsync();
    showToast(`調整レイヤーを追加しました（${range.startTime.toFixed(1)}s - ${range.endTime.toFixed(1)}s）`, "success");
  };

  const editAdjustment = (id: string, patch: AdjustmentLayerPatch) => {
    setAdjustmentLayers((previous) => {
      const layers = previous ?? EMPTY_ADJUSTMENT_LAYERS;
      const next = updateAdjustmentLayer(layers, id, patch);
      return next === layers ? previous : next;
    });
  };

  const adjustmentBoundaries = useMemo(() => computeAdjustmentBoundaries(adjustmentLayers), [adjustmentLayers]);
  // Every point in the same half-open interval has the same filter.
  let adjustmentTime = Number.isFinite(currentPlaybackTime) && currentPlaybackTime >= 0 ? 0 : -1;
  if (adjustmentTime === 0) {
    for (const boundary of adjustmentBoundaries) {
      if (boundary > currentPlaybackTime) break;
      adjustmentTime = boundary;
    }
  }
  const previewFilter = useMemo(() => resolveAdjustmentAtTime(adjustmentLayers, adjustmentTime, {
    filter: { id: selectedFilter, name: "", intensity: filterIntensity },
  }).filter, [adjustmentLayers, adjustmentTime, selectedFilter, filterIntensity]);

  // Anything worth comparing: the staged look in the panels or the one already applied to the project.
  const projectFilter = project?.filter;
  const projectColorAdjustments = project?.colorAdjustments;
  const projectAdjustmentLayers = project?.adjustmentLayers;
  const hasActiveLook = useMemo(
    () => hasActiveLookAdjustments({
      filterId: selectedFilter, filterIntensity, customLutData: selectedCustomLutData,
      colorAdjustments: colorAdj, adjustmentLayers,
    }) || hasActiveLookAdjustments({
      filterId: projectFilter?.id, filterIntensity: projectFilter?.intensity, customLutData: projectFilter?.customLutData,
      colorAdjustments: projectColorAdjustments, adjustmentLayers: projectAdjustmentLayers,
    }),
    [selectedFilter, filterIntensity, selectedCustomLutData, colorAdj, adjustmentLayers,
      projectFilter, projectColorAdjustments, projectAdjustmentLayers],
  );
  // Comparison never outlives its look, its project, or the editor screen.
  useEffect(() => {
    if (!hasActiveLook) setCompareMode("off");
  }, [hasActiveLook]);
  const projectId = project?.id;
  const mutedClipVolumesRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    mutedClipVolumesRef.current.clear();
  }, [projectId, state.openRevision]);
  useEffect(() => {
    setCompareMode("off");
  }, [projectId]);
  useFocusEffect(useCallback(() => () => setCompareMode("off"), []));
  const changeCompareMode = useCallback((mode: ColorCompareMode) => {
    if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // The split compares paused frames: stop playback first (whichever surface is playing).
    if (mode === "split" && previewIsPlaying) togglePlay();
    setCompareMode(mode);
  }, [previewIsPlaying, togglePlay]);
  const handleCycleColorCompare = useCallback(() => {
    if (!hasActiveLook) {
      showToast("比較できるカラー調整・フィルターがありません");
      return;
    }
    const next = nextCompareMode(compareMode);
    changeCompareMode(next);
    showToast(`カラー比較: ${COLOR_COMPARE_MODE_LABELS[next]}`);
  }, [hasActiveLook, compareMode, changeCompareMode, showToast]);
  // Starting playback inside the split leaves it (both sides would show the same ungraded video).
  // Edge-triggered on paused → playing so entering the split while playing does not bounce back.
  const wasPreviewPlayingRef = useRef(previewIsPlaying);
  useEffect(() => {
    const wasPlaying = wasPreviewPlayingRef.current;
    if (shouldExitSplitOnPlay(compareMode, wasPlaying, previewIsPlaying)) setCompareMode("off");
    if (shouldResetShuttleOnPause(wasPlaying, previewIsPlaying, shuttleRateRef.current)) resetShuttle();
    wasPreviewPlayingRef.current = previewIsPlaying;
  }, [compareMode, previewIsPlaying, resetShuttle]);

  const cutSilence = useCallback((source: TimelineClip, ranges: TimeRange[], syncAllTracks: boolean) => {
    const current = latestLocal.current;
    if (!current || latestAnalysisSources.current.silenceSource !== source) return null;
    const result = applySyncedSilenceCut(current, source.id, ranges, { syncAllTracks });
    if (result.removedCount > 0) commitLiveEdit(current, pickSyncFields(result));
    return result.removedCount;
  }, [commitLiveEdit]);

  const cutCaptions = useCallback((captionIds: readonly string[]) => {
    const current = latestLocal.current;
    if (!current) return null;
    const result = applyTextBasedCut(current, captionIds);
    if (result.removedCount === 0) return 0;
    const textPatch = savedTextPatchForCut(project?.textOverlay?.text, current.textOverlays, result.textOverlays);
    commitLiveEdit(current, pickSyncFields(result), textPatch);
    // The text box mirrors the selected overlay (or the cleared legacy textOverlay); left behind,
    // Apply would bring it back as a legacy caption.
    const kept = new Set(result.textOverlays.map(({ id }) => id));
    if (textPatch.textOverlay === null || (!(selectedTextId && kept.has(selectedTextId)) &&
        current.textOverlays.some((o) => !kept.has(o.id) && (o.id === selectedTextId || o.text === current.textInput)))) {
      setSelectedTextId(null);
      setTextInput("");
    }
    return result.removedCount;
  }, [commitLiveEdit, selectedTextId, project?.textOverlay?.text]);

  const addDetectedBeats = useCallback((source: TimelineClip, detected: BeatMarker[]) => {
    const current = latestLocal.current;
    if (!current || latestAnalysisSources.current.beatSource !== source) return null;
    const existingTimes = new Set(current.beatMarkers.map(({ time }) => time));
    const added = detected.filter(({ time }) => !existingTimes.has(time));
    if (added.length > 0) {
      const next = [...current.beatMarkers, ...added].sort((a, b) => a.time - b.time);
      commitLiveEdit(current, { beatMarkers: next });
    }
    return added.length;
  }, [commitLiveEdit]);

  const splitSelectedClipAtBeats = useCallback(() => {
    const current = latestLocal.current;
    if (!current || !selectedClipId) return null;
    const preferred = selectedTrackId
      ? current.tracks.find((track) => track.id === selectedTrackId && track.clips.some((clip) => clip.id === selectedClipId))
      : undefined;
    const track = preferred ?? current.tracks.find((candidate) => candidate.clips.some((clip) => clip.id === selectedClipId));
    if (!track || isTrackLocked(track)) return null;
    const result = splitClipAtBeatMarkers(current.tracks, track.id, selectedClipId, current.beatMarkers);
    if (result.splitCount > 0) commitLiveEdit(current, { tracks: result.tracks });
    return result.splitCount;
  }, [commitLiveEdit, selectedClipId, selectedTrackId]);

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
    // Show the applied result, not a leftover "Before".
    setCompareMode("off");
    setActivePanel("none");
    panelOpacity.value = withTiming(0, { duration: 150 });
    panelHeight.value = withTiming(0, { duration: 250 });
  }, [project, dispatch, panelOpacity, panelHeight]);

  const handleCycleProjectFilter = useCallback(() => {
    const current = latestLocal.current;
    if (!latestProject.current || !current) return;
    const { selectedFilter, filterIntensity } = current;
    const next = nextFilterPreset(FILTERS, selectedFilter);
    if (!next) return;

    const effectiveIntensity = next.id !== "original" && filterIntensity <= 0 ? 100 : filterIntensity;
    latestLocal.current = {
      ...current,
      selectedFilter: next.id,
      filterIntensity: effectiveIntensity,
      selectedCustomLutData: undefined,
      customLutName: undefined,
    };
    setSelectedFilter(next.id);
    setFilterIntensity(effectiveIntensity);
    setSelectedCustomLutData(undefined);
    setCustomLutName(undefined);
    dispatch({
      type: "UPDATE_CURRENT_PROJECT",
      payload: { filter: next.id === "original" ? null : { id: next.id, name: next.name, intensity: effectiveIntensity } },
    });
    void Haptics.selectionAsync();
    showToast(`フィルター: ${next.name}`, "success");
  }, [dispatch, showToast]);

  const handleResetProjectLook = useCallback(() => {
    const current = latestLocal.current;
    const proj = latestProject.current;
    if (!current || !proj) return;

    if (!hasResettableProjectLook({
      filterId: current.selectedFilter,
      filterIntensity: current.filterIntensity,
      customLutData: current.selectedCustomLutData,
      colorAdjustments: current.colorAdj,
    }, {
      filterId: proj.filter?.id,
      filterIntensity: proj.filter?.intensity,
      customLutData: proj.filter?.customLutData,
      colorAdjustments: proj.colorAdjustments,
    })) {
      showToast("リセットするフィルター・カラー調整がありません");
      return;
    }

    const defaultColor = { ...DEFAULT_COLOR_ADJUSTMENTS };
    const payloads = planProjectLookReset(current, proj, (id) => FILTERS.find((f) => f.id === id)?.name ?? "");
    latestLocal.current = {
      ...current,
      selectedFilter: "original",
      filterIntensity: 100,
      selectedCustomLutData: undefined,
      customLutName: undefined,
      colorAdj: defaultColor,
    };
    setSelectedFilter("original");
    setFilterIntensity(100);
    setSelectedCustomLutData(undefined);
    setCustomLutName(undefined);
    setColorAdj(defaultColor);
    setCompareMode("off");
    for (const payload of payloads) {
      dispatch({ type: "UPDATE_CURRENT_PROJECT", payload });
    }
    void Haptics.selectionAsync();
    showToast("フィルター・カラー調整をリセットしました", "success");
  }, [dispatch, showToast]);

  // One-tap SNS template: a single UPDATE (= one undo step), then the local mirrors follow it.
  // Staged look / loudness edits it would replace get their own preceding UPDATE, so undo restores them.
  // The panel stays open so the result can be compared with another template.
  const applyTemplate = useCallback((template: SnsStyleTemplate, options?: ApplySnsTemplateOptions): boolean => {
    const current = latestLocal.current;
    if (!project || !current) return false;
    // Computed against the live timeline / overlays the user is looking at.
    const live = { ...project, ...pickSyncFields(current) };
    const updates = applySnsTemplate(live, template, options);
    // Staged look / loudness edits the template replaces are committed first (their own undo step).
    const stagedCommit = stagedEditsOverwrittenBy(current, project, updates, (id) => FILTERS.find((f) => f.id === id)?.name ?? "");
    const base = { ...live, ...stagedCommit };
    const changesProject = Object.entries(updates).some(([key, value]) => !isSameValue(value, base[key as keyof typeof base]));
    // Without a project change, only staged (unapplied) look / loudness may differ; copying
    // equal-but-new tracks or overlays would push a second, invisible history entry.
    const { tracks: nextTracks, textOverlays: nextOverlays, ...staged } = updates;
    const next = mirrorProjectUpdates(current, changesProject ? updates : staged);
    const changed = changesProject || stagedCommit !== null || !isSameValue(current, next);
    latestLocal.current = next;
    if (stagedCommit) {
      const pending = buildSyncPayload(pickSyncFields(current), baselineWithTracks(current.tracks));
      syncBaseline.current = pickSyncFields(current);
      dispatch({ type: "UPDATE_CURRENT_PROJECT", payload: { ...pending, ...stagedCommit } });
    }
    if (changesProject) {
      const pending = buildSyncPayload(pickSyncFields(next), baselineWithTracks(current.tracks));
      syncBaseline.current = pickSyncFields(next);
      // The template's tracks land in the project in this same UPDATE (one undo step).
      dispatch({ type: "UPDATE_CURRENT_PROJECT", payload: { ...pending, ...updates } });
      if (nextTracks) {
        const transition = transitionPanelState(next.tracks, selectedClipId);
        setSelectedTransition(transition.type);
        setTransitionDuration(transition.duration);
      }
      if (nextOverlays) setTextOverlays(next.textOverlays);
    }
    setSelectedFilter(next.selectedFilter);
    setFilterIntensity(next.filterIntensity);
    setSelectedCustomLutData(next.selectedCustomLutData);
    setCustomLutName(next.customLutName);
    setColorAdj(next.colorAdj);
    setLoudnessTarget(next.loudnessTarget);
    return changed;
  }, [project, dispatch, selectedClipId, baselineWithTracks]);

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
    setTracks((prev) => applySlip(prev, command, videoUri), "separate");
  }, [player, project?.videoUri, getWebVideoElement, setTracks, activeVideoClipIdRef, slipSeekRef]);

  const commitSlide = useCallback((command: SlideCommand) => {
    const current = latestLocal.current;
    if (!project || !current) return false;
    const next = applySlide(current.tracks, command);
    if (next === current.tracks) return false;
    commitLiveEdit(current, { tracks: next });
    return true;
  }, [commitLiveEdit, project]);

  const previewWidthRef = useRef(0);

  const goToExport = useCallback(() => {
    try {
      player.pause();
    } catch {
      // The player may already have been released during a source change.
    }
    if (Platform.OS === "web") getWebVideoElement()?.pause();
    setPlayingState({ player, isPlaying: false });
    realtime.controller?.pause();
    if (Platform.OS !== "web") {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
    applyChanges();
    router.push({
      pathname: "/export",
      params: previewWidthRef.current > 0 ? { previewWidth: String(Math.round(previewWidthRef.current)) } : {},
    } as any);
  }, [applyChanges, getWebVideoElement, player, router, realtime.controller]);

  const transcribeCaptions = async (language: CaptionLanguage | undefined, signal: AbortSignal) => {
    const current = latestLocal.current;
    if (!project || !current) throw new WhisperCaptionError("NO_AUDIO");
    const checkTimeline = () => {
      if (latestCaptionRevision.current !== captionRevision || current.tracks !== latestLocal.current?.tracks) {
        throw new WhisperCaptionError("TRANSCRIPTION_FAILED", "タイムラインが変更されました。もう一度「音声から自動字幕」を実行してください。");
      }
    };
    const updates = buildApplyUpdates(current, {
      filterName: (id) => FILTERS.find((filter) => filter.id === id)?.name ?? "",
      bgm: (id) => BGM_TRACKS.find((track) => track.id === id),
    }, project.bgmTrack);
    const { cues } = await transcribeProjectToCaptions({
      project: { ...project, ...updates },
      language,
      callTranscribe: async (input) => {
        if (signal.aborted) throw new WhisperCaptionError("NETWORK_ERROR");
        checkTimeline();
        try {
          return await client.captions.transcribe.mutate(input, { signal });
        } catch (error) {
          const response = error instanceof TRPCClientError ? error.meta?.response : undefined;
          if (error instanceof TRPCClientError && (error.data?.code === "NOT_FOUND" || (response instanceof Response && response.status === 404))) {
            throw new WhisperCaptionError("SERVICE_UNCONFIGURED");
          }
          throw error;
        }
      },
    });
    checkTimeline();
    return cues;
  };

  const importCaptions = (cues: readonly CaptionCue[], style: CaptionStyle): CaptionImportResult => {
    const current = latestLocal.current;
    if (!current) return { addedCount: 0, skippedCues: cues };
    const timelineDuration = rulerTimelineDuration(current.tracks, project?.duration ?? 0);
    const { inRange, skipped } = partitionCuesByDuration(cues, timelineDuration);
    const existing = [...current.textOverlays];
    const legacy = project?.textOverlay;
    if (!existing.length && current.textInput.trim()) {
      existing.push({
        ...legacy,
        id: "legacy-text",
        text: current.textInput,
        color: current.textColor,
        fontSize: current.textSize,
        position: current.textPosition,
        bold: legacy?.bold ?? false,
        italic: legacy?.italic ?? false,
        x: 10,
        y: { top: 10, center: 45, bottom: 80 }[current.textPosition],
        startTime: 0,
        endTime: timelineDuration,
        rotation: legacy?.rotation ?? 0,
        alignment: legacy?.alignment ?? "center",
      });
    }
    const usedIds = new Set(existing.map(({ id }) => id));
    let sequence = 0;
    const captions = buildCaptionOverlays(inRange, style, { timelineDuration }).map((caption) => {
      let id: string;
      do {
        id = `${CAPTION_ID_PREFIX}-${++sequence}`;
      } while (usedIds.has(id));
      return { ...caption, id };
    });
    if (captions.length) commitLiveEdit(current, { textOverlays: [...existing, ...captions] });
    return { addedCount: captions.length, skippedCues: skipped };
  };

  const [previewScale, setPreviewScale] = useState(1);
  // Split compare: both sides are the same composited frame (all layers), only the look differs.
  const splitCompare = compareMode === "split";
  const pausedImage = useEditorPausedFrame(
    splitCompare ? gradedPreviewProject ?? previewProject : previewProject, currentPlaybackTime, previewIsPlaying,
    effectivePlayerState.videoHidden, nativePreview, { includeLook: splitCompare },
  );
  const [isCapturingFrame, setIsCapturingFrame] = useState(false);
  const captureBusy = useRef(false);
  const activeProjectId = useRef(project?.id);
  activeProjectId.current = project?.id;
  const handleCaptureStillFrame = async () => {
    if (!project || captureBusy.current) return;
    captureBusy.current = true;
    setIsCapturingFrame(true);
    try {
      // While scrubbing the preview can still show the previous request.
      const pausedImageUri = pausedImage && pausedImage.frameIndex === frameIndexAt(currentPlaybackTime, EDITOR_FPS, timelineTotalDuration)
        ? pausedImage.uri : null;
      const result = await captureStillFrameToLibrary({
        projectTitle: project.title, currentTime: currentPlaybackTime, pausedImageUri,
        fallbackSource: pausedImageUri ? null : resolveStillFrameFallbackSource(
          hasDisabledVideo ? filterEnabledTrackClips(playbackTracks) : tracks,
          currentPlaybackTime, hasDisabledVideo ? "" : project.videoUri,
        ),
      });
      if (Platform.OS === "web") {
        window.alert(result.ok ? `静止画のダウンロードを開始しました。\n${result.filename}` : result.message);
        return;
      }
      if (!result.ok) {
        Alert.alert("静止画を保存できませんでした", result.message);
        return;
      }
      const Sharing = await import("expo-sharing").catch(() => null);
      const canShare = Sharing && result.assetUri.startsWith("file:") && await Sharing.isAvailableAsync().catch(() => false);
      const destination = result.albumFailed ? "写真（アルバムへの追加はできませんでした）" : "写真 / VideoEdit Pro";
      Alert.alert("静止画を保存しました", `${result.filename}\n保存先　${destination}`, [
        { text: "OK" },
        ...(Sharing && canShare ? [{ text: "共有", onPress: () => {
          void Sharing.shareAsync(result.assetUri).catch(() => Alert.alert("静止画を共有できませんでした"));
        } }] : []),
        { text: "サムネイルに設定", onPress: () => {
          if (activeProjectId.current === project.id) {
            dispatch({ type: "SYNC_CURRENT_PROJECT", payload: { thumbnailUri: result.assetUri } });
          }
        } },
      ]);
    } finally {
      captureBusy.current = false;
      setIsCapturingFrame(false);
    }
  };

  const beforePausedImage = useEditorPausedFrame(
    splitCompare ? bypassedPreviewProject : null, currentPlaybackTime, previewIsPlaying,
    effectivePlayerState.videoHidden, nativePreview, { includeLook: false },
  );

  const onPreviewLayout = ({ nativeEvent: { layout: { width, height } } }: LayoutChangeEvent) => {
    previewWidthRef.current = width;
    setPreviewSize((prev) => (prev?.width === width && prev.height === height ? prev : { width, height }));
  };

  const selectTextOverlay = (overlay: TextOverlay) => {
    setSelectedTextId(overlay.id);
    setTextInput(overlay.text);
    setTextColor(overlay.color);
    setTextSize(overlay.fontSize);
    setTextPosition(overlay.position);
    if (activePanel !== "text") openPanel("text");
  };

  const addTextOverlay = () => {
    const newOverlay: TextOverlay = {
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

  const updateSelectedText = (updates: Partial<TextOverlay>) => {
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
        const newSlot: FrameSlot = {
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

  const updateSelectedClip = useCallback((updates: Partial<TimelineClip>, history?: "separate") => {
    if (!selectedClipId) return;
    setTracks(prev => {
      const target = resolveSelectedClip(prev, selectedClipId, selectedTrackId);
      if (!target || isTrackLocked(target.track)) return prev;
      return prev.map(track => track !== target.track ? track : {
        ...track,
        clips: track.clips.map(clip => clip === target.clip ? { ...clip, ...updates } : clip),
      });
    }, history);
  }, [selectedClipId, selectedTrackId, setTracks]);

  const applyTransitionToSelectedClip = useCallback((type: TransitionType, duration: number) => {
    updateSelectedClip({ transition: type === "none" ? undefined : { type, duration } });
  }, [updateSelectedClip]);

  const handleApplyTransitionToAll = (type?: TransitionType, duration?: number) => {
    const result = applyTransitionToAllCuts(tracks, type ?? batchType, duration ?? transitionDuration);
    if (result.tracks === tracks) {
      showToast(result.skippedLockedTracks ? "ロック中のトラックには適用できません" : "適用できるカット点がありません");
      return;
    }
    setTracks(result.tracks, "separate");
    const note = result.skippedLockedTracks ? "（ロック中のトラックを除く）" : "";
    showToast(`${result.updatedCount}件のカット点にトランジションを適用しました${note}`, "success");
    if (Platform.OS !== "web") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  const handleClearAllTransitions = () => {
    const result = clearAllTransitions(tracks);
    if (result.tracks === tracks) {
      showToast(result.skippedLockedTracks ? "ロック中のトラックのトランジションは解除できません" : "解除できるトランジションがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllTransitions(prev).tracks, "separate");
    if (selectedClipId) {
      const transition = transitionPanelState(result.tracks, selectedClipId);
      setSelectedTransition(transition.type);
      setTransitionDuration(transition.duration);
    }
    const note = result.skippedLockedTracks ? "（ロック中のトラックを除く）" : "";
    showToast(`${result.updatedCount}件のトランジションを解除しました${note}`, "success");
    if (Platform.OS !== "web") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  // ---- Keyframe helpers ----
  const getSelectedClipKeyframes = useCallback((): Keyframe[] => {
    return resolveSelectedClip(tracks, selectedClipId, selectedTrackId)?.clip.keyframes ?? [];
  }, [selectedClipId, selectedTrackId, tracks]);

  const updateClipKeyframes = useCallback((keyframes: Keyframe[]) => {
    updateSelectedClip({ keyframes });
  }, [updateSelectedClip]);

  const addKeyframe = useCallback((property: KeyframeProperty, time: number, value: number) => {
    const kfs = getSelectedClipKeyframes();
    const newKf: Keyframe = {
      id: `kf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      time,
      property,
      value,
      easing: keyframeEasing,
      ...(keyframeEasing === "cubic-bezier" ? { bezier: sanitizeBezierPoints(keyframeBezier) } : {}),
    };
    updateClipKeyframes([...kfs, newKf]);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [getSelectedClipKeyframes, updateClipKeyframes, keyframeEasing, keyframeBezier]);

  const removeKeyframe = useCallback((kfId: string) => {
    const kfs = getSelectedClipKeyframes();
    updateClipKeyframes(kfs.filter((kf) => kf.id !== kfId));
  }, [getSelectedClipKeyframes, updateClipKeyframes]);

  // ---- Sticker Panel ----
  const addSticker = useCallback((emoji: string) => {
    const newSticker: StickerOverlay = {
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
  const voiceRecorder = useRef<ReturnType<typeof createVoiceRecorder> | null>(null);
  const recordingPending = useRef(false);
  const [voiceStatus, setVoiceStatus] = useState<"idle" | "starting" | "recording" | "stopping">("idle");
  const [audioError, setAudioError] = useState<string | null>(null);

  useEffect(() => () => {
    const recorder = voiceRecorder.current;
    voiceRecorder.current = null;
    if (recorder?.isRecording()) void recorder.stop().catch(() => {});
  }, []);

  const toggleVoiceOver = async () => {
    if (recordingPending.current) return;
    const recorder = (voiceRecorder.current ??= createVoiceRecorder());
    const stopping = recorder.isRecording();
    recordingPending.current = true;
    setVoiceStatus(stopping ? "stopping" : "starting");
    setAudioError(null);
    try {
      if (stopping) {
        const uri = await recorder.stop();
        if (voiceRecorder.current !== recorder) return;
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
        if (Platform.OS !== "web") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } else {
        await recorder.start();
        // The permission request or preparation can finish after unmount.
        if (voiceRecorder.current !== recorder) {
          if (recorder.isRecording()) await recorder.stop();
          return;
        }
        if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
      }
    } catch (error) {
      if (voiceRecorder.current !== recorder) return;
      setAudioError(error instanceof AudioServiceError ? error.message : "録音できませんでした。");
      if (Platform.OS !== "web") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      recordingPending.current = false;
      if (voiceRecorder.current === recorder) setVoiceStatus(recorder.isRecording() ? "recording" : "idle");
    }
  };

  const extractProjectAudio = async () => {
    if (!project) return;
    setAudioError(null);
    try {
      await extractAudio(project.videoUri);
      if (Platform.OS !== "web") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (error) {
      setAudioError(error instanceof AudioServiceError ? error.message : "音声を抽出できませんでした。");
      if (Platform.OS !== "web") void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    }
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

  const addMarker = (live: boolean) => {
    const current = latestLocal.current;
    if (!current || !Number.isFinite(currentPlaybackTime) || currentPlaybackTime < 0) return;
    const marker = {
      id: `mk_${Date.now()}`, time: currentPlaybackTime, color: markerColor,
      label: markerLabel || `マーカー ${projectMarkers(current.markers).length + 1}`,
    };
    if (live) commitLiveEdit(current, { markers: appendMarker(current.markers, marker) });
    else setMarkers(prev => appendMarker(prev, marker));
    setMarkerLabel("");
  };

  const handleDeleteMarkerAtPlayhead = () => {
    const current = latestLocal.current;
    if (!current) return;
    const target = findMarkerAtPlayhead(current.markers, currentPlaybackTime);
    if (!target) return showToast("再生位置にマーカーがありません");
    const nextMarkers = removeMarker(current.markers, target.source, target.index);
    if (nextMarkers === current.markers) return showToast("再生位置にマーカーがありません");
    commitLiveEdit(current, { markers: nextMarkers });
    void Haptics.selectionAsync();
    showToast(`マーカー「${target.label}」を削除しました`, "success");
  };

  const handleDeleteMarkersInWorkArea = () => {
    const current = latestLocal.current;
    if (!current) return;
    if (!normalizedWorkArea) return showToast("イン／アウト範囲が設定されていません");
    const result = deleteMarkersInWorkArea(current.markers, normalizedWorkArea);
    if (result.removedCount === 0) return showToast("イン／アウト範囲内にマーカーがありません");

    commitLiveEdit(current, { markers: result.markers });
    void Haptics.selectionAsync();
    showToast(`範囲内のマーカー${result.removedCount}件を削除しました`, "success");
  };

  const handleDeleteMarkersOutsideWorkArea = () => {
    const current = latestLocal.current;
    if (!current) return;
    if (!normalizedWorkArea) return showToast("イン／アウト範囲が設定されていません");
    const result = deleteMarkersOutsideWorkArea(current.markers, normalizedWorkArea);
    if (result.removedCount === 0) return showToast("イン／アウト範囲外にマーカーがありません");

    commitLiveEdit(current, { markers: result.markers });
    void Haptics.selectionAsync();
    showToast(`範囲外のマーカーを${result.removedCount}件削除しました`, "success");
  };

  const handleClearAllMarkers = () => {
    const current = latestLocal.current;
    if (!current) return;
    const result = clearAllMarkers(current.markers);
    if (result.removedCount === 0) return showToast("削除するマーカーがありません");

    commitLiveEdit(current, { markers: result.markers });
    void Haptics.selectionAsync();
    showToast(`全マーカー${result.removedCount}件を削除しました`, "success");
  };

  const handleCycleMarkerColorAtPlayhead = () => {
    const current = latestLocal.current;
    if (!current) return;
    const result = cycleMarkerColorAtPlayhead(current.markers, currentPlaybackTime);
    if (!result.changed) return showToast("再生位置にマーカーがありません");

    commitLiveEdit(current, { markers: result.markers });
    void Haptics.selectionAsync();
    showToast(`マーカー「${result.label}」の色を変更しました`, "success");
  };

  const handleNudgeMarkerAtPlayhead = (deltaSec: number) => {
    const current = latestLocal.current;
    if (!current) return;
    const result = nudgeMarkerAtPlayhead(current.markers, currentPlaybackTime, deltaSec, timelineTotalDuration);
    if (!result.nudged || result.nextTime === undefined) {
      if (result.reason === "boundary") {
        showToast(deltaSec < 0 ? "これ以上左へ移動できません" : "これ以上右へ移動できません");
      } else {
        showToast("再生位置にマーカーがありません");
      }
      return;
    }
    commitLiveEdit(current, { markers: result.markers });
    seekToTimelineTime(result.nextTime);
    void Haptics.selectionAsync();
    showToast(`マーカー「${result.label}」を ${result.nextTime.toFixed(2)}秒 へ移動`, "success");
  };

  const seekBy = (seconds: number) => {
    const start = Number.isFinite(currentPlaybackTime) ? currentPlaybackTime : 0;
    seekToTimelineTime(Math.max(0, Math.min(timelineTotalDuration, start + seconds)));
  };
  const handleJumpPrevEditPoint = () => {
    if (prevEditPoint !== null) seekToTimelineTime(prevEditPoint);
  };
  const handleJumpNextEditPoint = () => {
    if (nextEditPoint !== null) seekToTimelineTime(nextEditPoint);
  };
  const handleJumpAdjacentGap = (direction: "prev" | "next") => {
    const preferredTrackId = resolveActiveTrackId(tracks, selected?.track.id, selectedTrackId);
    const result = findAdjacentGap(tracks, currentPlaybackTime, direction, preferredTrackId);
    if (!result) {
      showToast(direction === "prev" ? "これより前に空白はありません" : "これより後ろに空白はありません");
      return;
    }
    seekToTimelineTime(result.gap.start);
    void Haptics.selectionAsync();
    showToast(`空白へ移動 (${result.gap.duration.toFixed(2)}秒)`);
  };
  const handleJumpMarker = (direction: "prev" | "next") => {
    const target = findAdjacentMarker(markers, currentPlaybackTime, direction);
    if (!target) {
      showToast(direction === "prev" ? "前のマーカーがありません" : "次のマーカーがありません");
      return;
    }
    seekToTimelineTime(target.time);
    void Haptics.selectionAsync();
    showToast(`マーカー: ${target.label}`);
  };
  const handleJumpKeyframe = (direction: "prev" | "next") => {
    const selectedRef = selected ? { trackId: selected.track.id, clipId: selected.clip.id } : null;
    const target = findAdjacentKeyframeTime(tracks, currentPlaybackTime, direction, { selectedClip: selectedRef });
    if (target === null) {
      showToast(direction === "prev" ? "前のキーフレームがありません" : "次のキーフレームがありません");
      return;
    }
    seekToTimelineTime(Math.max(0, Math.min(timelineTotalDuration, target)));
    void Haptics.selectionAsync();
    showToast(`キーフレーム: ${target.toFixed(2)}s`);
  };
  const handleJumpTimelineStart = () => seekToTimelineTime(0);
  const handleJumpTimelineEnd = () => seekToTimelineTime(timelineTotalDuration);
  const selected = useMemo(() => selection || isFullscreenPreview ? null
    : resolveSelectedClip(tracks, selectedClipId, selectedTrackId),
    [selection, isFullscreenPreview, tracks, selectedClipId, selectedTrackId]);
  const handleToggleKeyframeAtPlayhead = () => {
    if (selection) return showToast("クリップを1つ選択してください");
    if (!selected) return showToast("クリップを選択してください");

    const { track, clip } = selected;
    const result = toggleClipTransformKeyframeAtPlayhead(tracks, track.id, clip.id, currentPlaybackTime);
    if (!result.ok) {
      const messages = {
        locked: "トラックがロックされています",
        unsupported: "映像クリップのみキーフレームを編集できます",
        "out-of-range": "再生位置が選択クリップの範囲外です",
        missing: "クリップが見つかりません",
      };
      return showToast(messages[result.reason]);
    }

    setTracks(prev => {
      if (prev === tracks) return result.tracks;
      const next = toggleClipTransformKeyframeAtPlayhead(prev, track.id, clip.id, currentPlaybackTime);
      return next.ok ? next.tracks : prev;
    }, "separate");
    void Haptics.selectionAsync();
    const seconds = result.localTime.toFixed(2);
    showToast(result.action === "added"
      ? `キーフレームを追加しました（${seconds}s）`
      : `キーフレームを削除しました（${seconds}s）`, "success");
  };
  const handleToggleVolumeKeyframeAtPlayhead = () => {
    if (selection) return showToast("クリップを1つ選択してください");
    if (!selected) return showToast("クリップを選択してください");

    const { track, clip } = selected;
    const result = toggleClipVolumeKeyframeAtPlayhead(tracks, track.id, clip.id, currentPlaybackTime);
    if (!result.ok) {
      const messages = {
        locked: "トラックがロックされています",
        unsupported: "映像・音声クリップのみ音量キーフレームを編集できます",
        "out-of-range": "再生位置が選択クリップの範囲外です",
        missing: "クリップが見つかりません",
        "keyframe-limit": "音量キーフレームが上限に達しています",
      };
      return showToast(messages[result.reason]);
    }

    setTracks(prev => {
      if (prev === tracks) return result.tracks;
      const next = toggleClipVolumeKeyframeAtPlayhead(prev, track.id, clip.id, currentPlaybackTime);
      return next.ok ? next.tracks : prev;
    }, "separate");
    void Haptics.selectionAsync();
    const seconds = result.localTime.toFixed(2);
    showToast(result.action === "added"
      ? `音量キーフレームを追加しました（${seconds}s）`
      : `音量キーフレームを削除しました（${seconds}s）`, "success");
  };
  const trackMove = useMemo(() => activePanel === "clip-tools" && selectedClipId
    ? getClipTrackMoveAvailability(tracks, selectedClipId, selectedTrackId) : null,
  [activePanel, selectedClipId, selectedTrackId, tracks]);
  const swapAvailability = useMemo(
    () => selected ? getClipSwapAvailability(tracks, selected.track.id, selected.clip.id) : null,
    [selected, tracks],
  );
  const nudgeFrameStepSec = frameNudgeStep(EDITOR_FPS);
  const handleSlipClip = (sourceDelta: number) => {
    if (selection) return showToast("クリップを1つ選択してください");
    if (!selected) return showToast("クリップを選択してください");

    const { track, clip } = selected;
    const videoUri = project?.videoUri ?? "";
    const snapshot = captureSlip(tracks, track.id, clip.id, videoUri);
    if (!snapshot) {
      const reason = getSlipBlockReason(tracks, track.id, clip.id, videoUri);
      return showToast(SLIP_BLOCK_MESSAGES[reason ?? "missing"]);
    }
    const command = { snapshot, sourceDelta };
    const nextTracks = applySlip(tracks, command, videoUri);
    if (nextTracks === tracks) return showToast("これ以上スリップできません");

    const { trimStart, trimEnd } = resolveSelectedClip(nextTracks, clip.id, track.id)!.clip;
    commitSlip(command);
    showToast(`スリップしました（${trimStart.toFixed(2)}s - ${trimEnd.toFixed(2)}s）`, "success");
  };
  const handleSlideClip = (deltaSeconds: number) => {
    if (selection) return showToast("クリップを1つ選択してください");
    if (!selected) return showToast("クリップを選択してください");

    const current = latestLocal.current;
    if (!project || !current) return;
    const { track, clip } = selected;
    const plan = planKeyboardSlide(current.tracks, track.id, clip.id, deltaSeconds);
    if (!plan.ok) {
      return showToast(plan.reason === "limit" ? "これ以上スライドできません" : SLIDE_BLOCK_MESSAGES[plan.reason]);
    }
    if (!commitSlide(plan.command)) return showToast("これ以上スライドできません");
    showToast(`${plan.command.timelineOffset.toFixed(2)}s へスライドしました`, "success");
  };
  const handleRollEdit = (deltaSeconds: number) => {
    if (selection) return showToast("クリップを1つ選択してください");
    if (!selected) return showToast("クリップを選択してください");

    const current = latestLocal.current;
    if (!project || !current) return;
    const plan = planKeyboardRoll(current.tracks, selected.track.id, selected.clip.id, deltaSeconds, currentPlaybackTime);
    if (!plan.ok) {
      return showToast(plan.reason === "limit" ? "これ以上ロールできません" : KEYBOARD_ROLL_BLOCK_MESSAGES[plan.reason]);
    }
    const next = applyRoll(current.tracks, plan.pair, plan.projection);
    if (!next) return showToast("これ以上ロールできません");
    commitLiveEdit(current, { tracks: next });
    showToast(`${plan.projection.rightTimelineOffset.toFixed(2)}s へロールしました`, "success");
  };
  const handleNudgeClip = (deltaSeconds: number) => {
    if (!selected || !selectedClipId) return;
    const apply = (current: TimelineTrack[]) => nudgeClipPosition(current, selectedClipId, deltaSeconds, selectedTrackId);
    const result = apply(tracks);
    if (!result.nudged || result.nextOffset === undefined) {
      switch (result.reason) {
        case "locked": return showToast("トラックがロックされています");
        case "at-start": return showToast("タイムライン先頭より前には移動できません");
        case "overlap": return showToast("隣接クリップと重なるため移動できません");
        case "invalid-delta": return showToast("移動量が無効です");
        default: return showToast("クリップが見つかりません");
      }
    }
    setTracks(prev => prev === tracks ? result.tracks : apply(prev).tracks, "separate");
    showToast(`${result.nextOffset.toFixed(2)}s へ移動しました${result.clamped ? "（移動限界）" : ""}`, "success");
  };
  const handleAlignClipToPlayhead = (edge: ClipAlignEdge) => {
    if (!selected || !selectedClipId) return;
    const apply = (current: TimelineTrack[]) =>
      alignClipToPlayhead(current, selectedClipId, currentPlaybackTime, edge, selectedTrackId);
    const result = apply(tracks);
    if (!result.aligned || result.nextOffset === undefined) {
      switch (result.reason) {
        case "locked": return showToast("トラックがロックされています");
        case "before-start": return showToast("再生位置が短すぎて先頭より前には配置できません");
        case "already-aligned": return showToast("すでに再生位置に揃っています");
        case "overlap": return showToast("移動先に別クリップがあるため揃えられません");
        case "invalid-time": return showToast("再生位置が無効です");
        default: return showToast("クリップが見つかりません");
      }
    }
    setTracks(prev => prev === tracks ? result.tracks : apply(prev).tracks, "separate");
    const message = edge === "start"
      ? `クリップ先頭を ${result.nextOffset.toFixed(2)}s へ揃えました`
      : edge === "center" ? "クリップ中央を再生位置へ揃えました" : "クリップ末尾を再生位置へ揃えました";
    showToast(message, "success");
  };
  const handleSwapClip = (direction: ClipSwapDirection) => {
    if (!selected) return;
    const apply = (current: TimelineTrack[]) => swapClipWithNeighbor(current, selected.track.id, selected.clip.id, direction);
    const result = apply(tracks);
    switch (result.status) {
      case "locked": return showToast("トラックがロックされています");
      case "boundary": return showToast(direction === "prev" ? "前のクリップがありません" : "次のクリップがありません");
      case "overlap": return showToast("重なっているクリップとは入れ替えできません");
      case "not-found": return showToast("クリップが見つかりません");
      case "swapped":
        setTracks(prev => prev === tracks ? result.tracks : apply(prev).tracks, "separate");
        showToast(direction === "prev" ? "前のクリップと入れ替えました" : "次のクリップと入れ替えました", "success");
    }
  };
  const handleClipTrackMove = (move: TrackMoveDirection | TrackMoveEdge) => {
    if (!selected || !selectedClipId) return;
    const result = move === "top" || move === "bottom"
      ? moveClipToTrackEdge(tracks, selectedClipId, move, selected.track.id)
      : moveClipBetweenTracks(tracks, selectedClipId, move, selected.track.id);
    if (!result.moved) {
      switch (result.reason) {
        case "source-locked": return showToast("トラックがロックされています");
        case "target-locked": return showToast("移動先トラックがロックされています");
        case "overlap": return showToast("移動先の同じ時間帯に別クリップがあります");
        case "no-target-track": return showToast("移動できる同種トラックがありません");
        default: return showToast("クリップが見つかりません");
      }
    }
    setTracks(result.tracks, "separate");
    selectClip(selectedClipId, result.tracks, result.targetTrackId ?? null);
    showToast(`「${result.targetTrackLabel}」へ移動しました`, "success");
  };
  const handleMoveClipTrack = (direction: TrackMoveDirection) => handleClipTrackMove(direction);
  const handleMoveClipToTrackEdge = (edge: TrackMoveEdge) => handleClipTrackMove(edge);
  const handleToggleClipMute = () => {
    if (!selectedClipId || !selected) return showToast("クリップを選択してください");
    const remembered = mutedClipVolumesRef.current;
    const result = toggleClipMute(tracks, selectedClipId, remembered, selectedTrackId);
    if (!result.changed) {
      if (result.reason === "locked") return showToast("トラックがロックされています");
      if (result.reason === "compound") return showToast("複合クリップは展開してから音声をミュートしてください");
      if (result.reason === "partial-audio-overlap") {
        return showToast("音声クリップの区間が一致しないため、先に音声トラックも分割してください");
      }
      return showToast("クリップを選択してください");
    }
    mutedClipVolumesRef.current = rememberClipVolumes(remembered, result);
    setTracks(prev => prev === tracks ? result.tracks
      : toggleClipMute(prev, selectedClipId, remembered, selectedTrackId).tracks, "separate");
    showToast(result.muted ? "クリップ音声をミュートしました" : "クリップ音声のミュートを解除しました", "success");
  };
  const handleToggleClipDisabled = () => {
    if (!selected) return;
    if (isTrackLocked(selected.track)) {
      showToast("トラックのロックを解除してから切り替えてください");
      return;
    }
    setTracks(prev => toggleClipDisabled(prev, selected.clip.id, selected.track.id), "separate");
  };
  const updateProject = (workArea: TimelineWorkArea | undefined) =>
    dispatch({ type: "SYNC_CURRENT_PROJECT", payload: { workArea } });
  const handleMarkIn = () => {
    const next = setWorkAreaIn(normalizedWorkArea, currentPlaybackTime, timelineTotalDuration);
    if (next) updateProject(next);
  };
  const handleMarkOut = () => {
    const next = setWorkAreaOut(normalizedWorkArea, currentPlaybackTime, timelineTotalDuration);
    if (next) updateProject(next);
  };
  const handleJumpWorkAreaIn = () => {
    if (!normalizedWorkArea) return showToast("イン／アウト範囲が設定されていません");
    seekToTimelineTime(normalizedWorkArea.inPoint);
  };
  const handleJumpWorkAreaOut = () => {
    if (!normalizedWorkArea) return showToast("イン／アウト範囲が設定されていません");
    seekToTimelineTime(normalizedWorkArea.outPoint);
  };
  const handleJumpWorkAreaMidpoint = () => {
    if (!normalizedWorkArea) return showToast("イン／アウト範囲が設定されていません");
    const midpoint = computeRangeMidpoint({
      startTime: normalizedWorkArea.inPoint,
      endTime: normalizedWorkArea.outPoint,
    }, timelineTotalDuration);
    if (midpoint === null) return;
    seekToTimelineTime(midpoint);
  };
  const handlePlayWorkAreaOrSelection = () => {
    const target = resolvePlayRangeTarget(normalizedWorkArea, resolvePlaybackSelectionRange(), timelineTotalDuration);
    if (!target) {
      showToast("イン／アウト範囲またはクリップを選択してください");
      return;
    }
    seekToTimelineTime(target.startTime);
    // Seeking preserves playback. Start the routed transport only if it is paused.
    if (!isTransportPlaying()) toggleTransport();
    void Haptics.selectionAsync();
    showToast(target.source === "work-area" ? "イン／アウト範囲を再生" : "選択クリップを再生");
  };
  const handleClearWorkArea = () => updateProject(undefined);
  const applyWorkAreaShift = (result: ShiftWorkAreaResult) => {
    if (!result.shifted || !result.workArea) {
      showToast(result.reason === "boundary"
        ? "これ以上イン／アウト範囲を移動できません"
        : "イン／アウト範囲が設定されていません");
      return;
    }
    updateProject(result.workArea);
    void Haptics.selectionAsync();
    showToast(`イン／アウト移動: ${formatWorkAreaLabel(result.workArea)}`, "success");
  };
  const handleShiftWorkArea = (deltaSec: number) => {
    applyWorkAreaShift(shiftWorkArea(normalizedWorkArea, deltaSec, timelineTotalDuration));
  };
  const handleMoveWorkAreaToPlayhead = () => {
    applyWorkAreaShift(moveWorkAreaToPlayhead(normalizedWorkArea, currentPlaybackTime, timelineTotalDuration));
  };
  const handleCenterWorkAreaAtPlayhead = () => {
    applyWorkAreaShift(centerWorkAreaAtPlayhead(normalizedWorkArea, currentPlaybackTime, timelineTotalDuration));
  };
  const handleMoveWorkAreaEndToPlayhead = () => {
    applyWorkAreaShift(moveWorkAreaEndToPlayhead(normalizedWorkArea, currentPlaybackTime, timelineTotalDuration));
  };
  const editWorkArea = (edit: typeof liftWorkAreaRange) => {
    if (!normalizedWorkArea) return showToast("イン／アウト範囲が設定されていません");
    const result = edit(tracks, normalizedWorkArea);
    if (result.tracks === tracks) {
      showToast(result.skippedLockedTracks
        ? "ロック中のトラックを除くと、編集できるクリップがありません"
        : "この範囲で編集できるクリップがありません");
      return;
    }
    dispatch({ type: "SYNC_CURRENT_PROJECT", payload: { tracks: result.tracks, workArea: undefined } });
    seekToTimelineTime(normalizedWorkArea.inPoint);
  };
  const handleLiftWorkArea = () => editWorkArea(liftWorkAreaRange);
  const handleExtractWorkArea = () => editWorkArea(extractWorkAreaRange);
  const handleSplitAllAtPlayhead = () => {
    const result = splitAllTracksAtPlayhead(tracks, currentPlaybackTime);
    if (result.tracks === tracks) {
      if (result.skippedLockedTracks && result.skippedCompoundCount) {
        showToast("ロック中のトラックと複合クリップは一括分割できません");
      } else if (result.skippedLockedTracks) {
        showToast("ロック中のトラックは一括分割できません");
      } else if (result.skippedCompoundCount) {
        showToast("複合クリップは一括分割できません");
      } else {
        showToast("再生位置に分割できるクリップがありません");
      }
      return;
    }
    setTracks(() => result.tracks, "separate");
    showToast(`${result.splitCount}件のクリップを分割しました`, "success");
  };
  const handleJoinThroughEdit = () => {
    const join = (rows: TimelineTrack[]) => joinThroughEdit(rows, {
      playheadTime: currentPlaybackTime,
      selectedTrackId: resolveActiveTrackId(rows, selected?.track.id, selectedTrackId),
      selectedClipId: selected?.clip.id ?? null,
      selection,
    });
    const result = join(tracks);
    if (!result.joined) {
      showToast(result.reason === "locked" ? "ロック中のトラックは結合できません" : "結合できるスルーエディットがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : join(prev).tracks, "separate");
    setSelection(null);
    if (result.mergedClipId && result.trackId) selectClip(result.mergedClipId, result.tracks, result.trackId);
    void Haptics.selectionAsync();
    showToast(result.joinedCount > 1
      ? `${result.joinedCount}件のスルーエディットを結合しました`
      : "スルーエディットを結合しました", "success");
  };
  const handleRippleTrimToPlayhead = (direction: RippleTrimDirection) => {
    const result = rippleTrimToPlayhead(tracks, currentPlaybackTime, direction, {
      trackId: selectedTrackId, clipId: selectedClipId,
    });
    if (result.tracks === tracks) {
      switch (result.reason) {
        case "locked_track": return showToast("トラックのロックを解除してからトリムしてください");
        case "compound_clip": return showToast("複合クリップはリップルトリムできません");
        case "overlap_track": return showToast("同じトラック内のクリップの重なりを解消してください");
        case "too_short": return showToast("トリム後のクリップが短すぎます。再生位置を調整してください");
        default: return showToast("再生位置をクリップの内側に移動してください");
      }
    }
    setTracks(result.tracks, "separate");
    if (result.nextPlayheadSec !== undefined) seekToTimelineTime(result.nextPlayheadSec);
    const side = direction === "start" ? "前方" : "後方";
    const duration = result.trimmedSec < 0.05 ? "0.05秒未満" : `${result.trimmedSec.toFixed(1)}秒`;
    showToast(`${side}を${duration}リップルトリムしました`, "success");
  };
  const handleTrimToPlayhead = (direction: RippleTrimDirection) => {
    const target = { trackId: selectedTrackId, clipId: selectedClipId };
    const result = trimToPlayhead(tracks, currentPlaybackTime, direction, target);
    if (result.tracks === tracks) {
      switch (result.reason) {
        case "locked_track": return showToast("トラックのロックを解除してからトリムしてください");
        case "compound_clip": return showToast("複合クリップはこの操作でトリムできません");
        case "too_short": return showToast("トリム後のクリップが短すぎます。再生位置を調整してください");
        default: return showToast("再生位置をクリップの内側に移動してください");
      }
    }
    setTracks(prev => prev === tracks ? result.tracks : trimToPlayhead(prev, currentPlaybackTime, direction, target).tracks, "separate");
    void Haptics.selectionAsync();
    const side = direction === "start" ? "前方" : "後方";
    showToast(`${side}をトリムしました (-${result.trimmedSec.toFixed(2)}秒)`, "success");
  };
  const handleExtendEditToPlayhead = (direction: RippleTrimDirection) => {
    const result = extendEditToPlayhead(tracks, currentPlaybackTime, direction, {
      trackId: selectedTrackId, clipId: selectedClipId,
    });
    if (result.tracks === tracks) {
      switch (result.reason) {
        case "no_target": return showToast("延長するクリップを選択してください");
        case "locked_track": return showToast("トラックのロックを解除してから延長してください");
        case "compound_clip": return showToast("複合クリップはこの操作で延長できません");
        case "unsupported": return showToast("速度ランプ・フリーズフレームは延長できません");
        case "not_outside": return showToast(direction === "start"
          ? "再生位置をクリップの先頭より左へ移動してください"
          : "再生位置をクリップの末尾より右へ移動してください");
        case "blocked_by_neighbor": return showToast("隣接クリップがあるため延長できません");
        case "no_handle": return showToast("これ以上延長できる素材余白がありません");
      }
      return;
    }
    setTracks(result.tracks, "separate");
    void Haptics.selectionAsync();
    const side = direction === "start" ? "先頭" : "末尾";
    showToast(`${side}を延長しました (+${result.extendedSec.toFixed(2)}秒${result.clamped ? "・上限まで" : ""})`, "success");
  };
  const handleCloseGaps = () => {
    const result = closeAllGaps(tracks);
    if (result.tracks === tracks) {
      showToast(result.skippedLockedTracks
        ? "空白のあるトラックはすべてロックされています"
        : "詰める空白がありません");
      return;
    }
    setTracks(result.tracks, "separate");
    showToast(`${result.closedGapCount}件の空白（${result.totalClosedSec.toFixed(1)}秒）を詰めました`, "success");
  };
  const handleCloseGapAtPlayhead = () => {
    const preferredTrackId = resolveActiveTrackId(tracks, selected?.track.id, selectedTrackId);
    const result = closeGapAtPlayhead(tracks, currentPlaybackTime, preferredTrackId);
    if (!result.closed) {
      showToast(result.reason === "locked" ? "ロック中のトラックの空白は詰められません" : "再生位置に空白はありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : closeGapAtPlayhead(prev, currentPlaybackTime, preferredTrackId).tracks, "separate");
    if (result.newPlayheadTime !== undefined) seekToTimelineTime(result.newPlayheadTime);
    void Haptics.selectionAsync();
    showToast(`空白を詰めました (-${result.closedSec.toFixed(2)}秒)`, "success");
  };
  const handleCloseSelectedTrackGaps = () => {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = selection?.size ? selection.keys().next().value : selected?.track.id ?? selectedTrackId;
    if (!trackId) return showToast("単一のトラックを選択してください");

    const result = closeTrackGaps(tracks, trackId);
    if (result.closedGapCount === 0) {
      if (result.reason === "not-found") return showToast("トラックが見つかりません");
      if (result.reason === "locked") return showToast("ロック中のトラックの空白は詰められません");
      return showToast("選択トラックに詰める空白がありません");
    }

    setTracks(prev => prev === tracks ? result.tracks : closeTrackGaps(prev, trackId).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(`${result.closedGapCount}件の空白（${result.totalClosedSec.toFixed(1)}秒）を詰めました`, "success");
  };
  const handleCloseGapsInWorkArea = () => {
    if (!normalizedWorkArea) return showToast("イン／アウト範囲を設定してください");
    const result = closeGapsInWorkArea(tracks, normalizedWorkArea);
    if (result.tracks === tracks) {
      return showToast(result.skippedLockedTracks > 0
        ? "範囲内の空白があるトラックはすべてロックされています"
        : "イン／アウト範囲内に詰める空白がありません");
    }
    setTracks(prev => prev === tracks ? result.tracks : closeGapsInWorkArea(prev, normalizedWorkArea).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedTracks > 0 ? `（ロック中${result.skippedLockedTracks}トラックをスキップ）` : "";
    showToast(`${result.closedGapCount}件の空白（${result.totalClosedSec.toFixed(1)}秒）を詰めました${note}`, "success");
  };
  const handleToggleWorkAreaLoop = () => {
    if (normalizedWorkArea) updateProject(toggleWorkAreaLoop(normalizedWorkArea, timelineTotalDuration));
  };

  function enterMultiSelection(next: TrackSelection, emptyMessage: string,
    successMessage = (total: number) => `${total}件のクリップを選択しました`) {
    const total = Array.from(next.values()).reduce((sum, ids) => sum + ids.size, 0);
    if (!total) {
      showToast(emptyMessage);
      return;
    }
    if (activePanel === "clip-tools") openPanel("clip-tools");
    selectClip(null, tracks, null);
    setPasteOpen(false);
    setSelection(next);
    showToast(successMessage(total), "success");
  }

  function handleSelectForwardFromPlayhead() {
    enterMultiSelection(selectClipsFromPlayhead(tracks, currentPlaybackTime), "再生位置以降に選択できるクリップがありません");
  }

  function handleSelectBackwardFromPlayhead() {
    enterMultiSelection(selectClipsBeforePlayhead(tracks, currentPlaybackTime), "再生位置以前に選択できるクリップがありません");
  }

  function handleSelectClipsInWorkArea() {
    if (!normalizedWorkArea) return showToast("イン／アウト範囲が設定されていません");
    enterMultiSelection(
      selectTrackClipsInTimeRange(tracks, normalizedWorkArea.inPoint, normalizedWorkArea.outPoint),
      "イン／アウト範囲内に選択できるクリップがありません",
    );
  }

  function handleSelectAllClips() {
    enterMultiSelection(selectAllEditableClips(tracks), "選択できるクリップがありません");
  }

  function handleSelectActiveTrackClips() {
    const trackId = selected?.track.id ?? selectedTrackId;
    const targetTrackIds = selection?.size ? new Set(selection.keys()) : new Set(trackId ? [trackId] : []);
    if (!targetTrackIds.size) return showToast("クリップを選択してください");
    const targetTracks = tracks.filter(track => targetTrackIds.has(track.id));
    if (targetTracks.length && targetTracks.every(isTrackLocked)) return showToast("トラックがロックされています");
    enterMultiSelection(selectEditableClipsOnTracks(tracks, targetTrackIds), "選択できるクリップがありません");
  }

  function handleSelectSameLabelColor(color: string) {
    enterMultiSelection(selectClipsByLabelColor(tracks, color), "同じ色ラベルのクリップがありません",
      total => `同じ色ラベルの${total}件を選択しました`);
  }

  function handleSelectDisabledClips() {
    const next = selectDisabledClips(tracks);
    const emptyMessage = "無効化されたクリップはありません";
    if (next.size === 0) {
      const hasLockedDisabledClips = tracks.some(track => isTrackLocked(track) && track.clips.some(isClipDisabled));
      showToast(hasLockedDisabledClips ? "ロック中のトラックのクリップは選択できません" : emptyMessage);
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `無効化されたクリップ${count}件を選択しました`);
  }

  function handleSelectMutedClips() {
    const next = selectMutedClips(tracks);
    const emptyMessage = "ミュートされたクリップはありません";
    if (next.size === 0) {
      const hasLockedMutedClips = tracks.some(track => isMixerTrack(track) && isTrackLocked(track) && track.clips.some(isClipMuted));
      showToast(hasLockedMutedClips ? "ロック中のトラックのクリップは選択できません" : emptyMessage);
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `ミュートされたクリップ${count}件を選択しました`);
  }

  function handleSelectClipsWithTransitions() {
    const next = selectClipsWithTransitions(tracks);
    const emptyMessage = "トランジション付きクリップはありません";
    if (next.size === 0) {
      const hasLockedTransitionClips = tracks.some(track =>
        track.type === "video" && isTrackLocked(track) && track.clips.some(hasActiveTransition));
      showToast(hasLockedTransitionClips ? "ロック中のトラックのクリップは選択できません" : emptyMessage);
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `トランジション付きクリップ${count}件を選択しました`);
  }

  function handleSelectSpeedModifiedClips() {
    const next = selectSpeedModifiedClips(tracks);
    const emptyMessage = "速度変更・逆再生のクリップはありません";
    if (next.size === 0) {
      const hasLockedSpeedModifiedClips = tracks.some(track =>
        isTrackLocked(track) && track.clips.some(hasSpeedModification));
      showToast(hasLockedSpeedModifiedClips ? "ロック中のトラックのクリップは選択できません" : emptyMessage);
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `速度変更・逆再生クリップ${count}件を選択しました`);
  }

  function handleSelectClipsWithKeyframes() {
    const next = selectClipsWithKeyframes(tracks);
    const emptyMessage = "キーフレーム付きクリップはありません";
    if (next.size === 0) {
      const hasLockedKeyframedClips = tracks.some(track =>
        isTrackLocked(track) && track.clips.some(hasActiveKeyframes));
      showToast(hasLockedKeyframedClips ? "ロック中のトラックのクリップは選択できません" : emptyMessage);
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `キーフレーム付きクリップ${count}件を選択しました`);
  }

  function handleSelectCompoundClips() {
    const next = selectCompoundClips(tracks);
    const emptyMessage = "複合クリップはありません";
    if (next.size === 0) {
      const hasLockedCompoundClips = tracks.some(track =>
        isTrackLocked(track) && track.clips.some(isCompoundClip));
      showToast(hasLockedCompoundClips ? "ロック中のトラックのクリップは選択できません" : emptyMessage);
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `複合クリップ${count}件を選択しました`);
  }

  function handleSelectClipsWithEffects() {
    const next = selectClipsWithEffects(tracks);
    const emptyMessage = "エフェクト・合成付きクリップはありません";
    if (next.size === 0) {
      const hasLockedEffectClips = tracks.some(track =>
        track.type === "video" && isTrackLocked(track) && track.clips.some(hasActiveEffects));
      showToast(hasLockedEffectClips ? "エフェクト・合成付きクリップはロック中トラックのみにあります" : emptyMessage, "info");
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `エフェクト・合成付きクリップ${count}件を選択しました`);
  }

  function handleSelectClipsWithMasks() {
    const next = selectClipsWithMasks(tracks);
    const emptyMessage = "マスク付きクリップはありません";
    if (next.size === 0) {
      const hasLockedMaskedClips = tracks.some(track =>
        track.type === "video" && isTrackLocked(track) && track.clips.some(hasActiveMasks));
      showToast(hasLockedMaskedClips ? "マスク付きクリップはロック中トラックのみにあります" : emptyMessage, "info");
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `マスク付きクリップ${count}件を選択しました`);
  }

  function handleSelectClipsWithAudioProcessing() {
    const next = selectClipsWithAudioProcessing(tracks);
    const emptyMessage = "音声処理・音量変更付きクリップはありません";
    if (next.size === 0) {
      const hasLockedAudioProcessingClips = tracks.some(track =>
        isMixerTrack(track) && isTrackLocked(track) && track.clips.some(hasActiveAudioProcessing));
      showToast(hasLockedAudioProcessingClips ? "音声処理・音量変更付きクリップはロック中トラックのみにあります" : emptyMessage, "info");
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `音声処理・音量変更付きクリップ${count}件を選択しました`);
  }

  function handleSelectClipsWithNotes() {
    const next = selectClipsWithNotes(tracks);
    const emptyMessage = "メモ付きクリップはありません";
    if (next.size === 0) {
      const hasLockedClipsWithNotes = tracks.some(track =>
        isTrackLocked(track) && track.clips.some(hasClipNote));
      showToast(hasLockedClipsWithNotes ? "メモ付きクリップはロック中トラックのみにあります" : emptyMessage, "info");
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `メモ付きクリップ${count}件を選択しました`);
  }

  function handleSelectLabeledClips() {
    const next = selectLabeledClips(tracks);
    const emptyMessage = "色ラベル付きクリップはありません";
    if (next.size === 0) {
      const hasLockedLabeledClips = tracks.some(track =>
        isTrackLocked(track) && track.clips.some(hasClipLabelColor));
      showToast(hasLockedLabeledClips ? "色ラベル付きクリップはロック中トラックのみにあります" : emptyMessage, "info");
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `色ラベル付きクリップ${count}件を選択しました`);
  }

  function handleSelectClipsWithTransform() {
    const next = selectClipsWithTransform(tracks);
    const emptyMessage = "変形・反転・クロップ付きクリップはありません";
    if (next.size === 0) {
      const hasLockedTransformClips = tracks.some(track =>
        track.type === "video" && isTrackLocked(track) && track.clips.some(hasActiveTransform));
      showToast(hasLockedTransformClips ? "変形・反転・クロップ付きクリップはロック中トラックのみにあります" : emptyMessage, "info");
      return;
    }
    enterMultiSelection(next, emptyMessage, count => `変形・反転・クロップ付きクリップ${count}件を選択しました`);
  }

  const handleToggleFreezeFrame = () => {
    if (!selected) return showToast("クリップを選択してください");
    const { track, clip } = selected;
    if (isTrackLocked(track)) return showToast("トラックがロックされています");
    if (isCompoundClip(clip)) return showToast("複合クリップにはフリーズフレームを設定できません");
    const relTime = Math.max(0, currentPlaybackTime - clip.timelineOffset);
    const clearing = clip.freezeFrameAt !== undefined;
    updateSelectedClip({ freezeFrameAt: clearing ? undefined : relTime }, "separate");
    showToast(clearing ? "フリーズフレームを解除しました" : `${relTime.toFixed(1)}s にフリーズフレームを設定しました`, "success");
  };

  const activeSelection = useMemo(() => selection?.size ? selection : selected
    ? new Map([[selected.track.id, new Set([selected.clip.id])]]) : null, [selection, selected]);

  const handleAddMarkersAtSelectedClips = () => {
    const current = latestLocal.current;
    if (!current) return;
    if (!activeSelection?.size) return showToast("マーカーを追加するクリップを選択してください");

    const result = addMarkersAtSelectedClips(current.markers, tracks, activeSelection, {
      color: markerColor,
      makeId: i => `mk_${Date.now()}_${i}`,
    });
    if (!result.addedCount) {
      return result.skippedExistingCount
        ? showToast("選択クリップの先頭にはすでにマーカーがあります", "info")
        : showToast("マーカーを追加するクリップを選択してください");
    }

    commitLiveEdit(current, { markers: result.markers });
    void Haptics.selectionAsync();
    showToast(result.skippedExistingCount
      ? `${result.addedCount}件のマーカーを追加しました（既存${result.skippedExistingCount}件をスキップ）`
      : `${result.addedCount}件のマーカーを追加しました`, "success");
  };

  const handleAddMarkersAtWorkArea = () => {
    if (!normalizedWorkArea) return showToast("イン／アウト範囲を設定してください");
    const current = latestLocal.current;
    if (!current) return;

    const result = addMarkersAtWorkArea(current.markers, normalizedWorkArea, {
      color: markerColor,
      makeId: i => `mk_${Date.now()}_${i}`,
    });
    if (!result.addedCount) {
      return result.skippedExistingCount
        ? showToast("イン／アウト点にはすでにマーカーがあります", "info")
        : showToast("イン／アウト範囲を設定してください");
    }

    commitLiveEdit(current, { markers: result.markers });
    void Haptics.selectionAsync();
    showToast(result.skippedExistingCount
      ? `${result.addedCount}件のマーカーを追加しました（既存${result.skippedExistingCount}件をスキップ）`
      : `${result.addedCount}件のマーカーを追加しました`, "success");
  };

  function handleCopySelectedClips() {
    const payload = copySelectedClips(tracks, activeSelection);
    if (!payload) {
      showToast("コピーするクリップを選択してください");
      return;
    }
    setClipClipboard(payload);
    void Haptics.selectionAsync();
    showToast(`${payload.entries.length}件のクリップをコピーしました`, "success");
  }

  function handleCutSelectedClips() {
    const result = cutSelectedClips(tracks, activeSelection);
    if (!result.cutCount) {
      showToast(result.skippedLockedCount > 0
        ? "ロック中のトラックのクリップは切り取れません"
        : "切り取るクリップを選択してください");
      return;
    }
    setClipClipboard(result.clipboard);
    setTracks(prev => prev === tracks ? result.tracks : cutSelectedClips(prev, activeSelection).tracks, "separate");
    setSelection(null);
    selectClip(null, result.tracks, resolveActiveTrackId(result.tracks, selected?.track.id, selectedTrackId));
    void Haptics.selectionAsync();
    showToast(`${result.cutCount}件のクリップを切り取りました`, "success");
  }

  function handlePasteClipsAtPlayhead() {
    if (!clipClipboard?.entries.length) {
      showToast("クリップボードが空です");
      return;
    }
    const preferredTrackId = resolveActiveTrackId(tracks, selected?.track.id, selectedTrackId);
    // Keep the selected IDs stable if the reducer reapplies the paste to sanitized tracks.
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const makeId = (index: number) => `clip_${stamp}_${index}`;
    const paste = (rows: TimelineTrack[]) => pasteClipsAtPlayhead(rows, clipClipboard, currentPlaybackTime, preferredTrackId, makeId);
    const result = paste(tracks);
    if (!result.pastedCount) {
      showToast("ペースト先のアンロック済みトラックがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : paste(prev).tracks, "separate");
    setSelection(result.pastedCount === 1 ? null : result.pastedSelection);
    if (result.firstPasted) selectClip(result.firstPasted.clipId, result.tracks, result.firstPasted.trackId);
    void Haptics.selectionAsync();
    showToast(`${result.pastedCount}件のクリップをペーストしました`, "success");
  }

  function handleSelectSameLabelColorFromSelection() {
    if (!activeSelection?.size) return showToast("クリップを選択してください");

    const colors = new Set<string>();
    for (const track of tracks) {
      const selectedIds = activeSelection.get(track.id);
      if (!selectedIds?.size) continue;
      for (const clip of track.clips) {
        if (!selectedIds.has(clip.id)) continue;
        const color = sanitizeClipLabelColor(clip.labelColor);
        if (color) colors.add(color.toLowerCase());
      }
    }

    const [color] = colors;
    if (!color) return showToast("選択クリップに色ラベルが設定されていません");
    if (colors.size > 1) return showToast("単一の色ラベルを持つクリップを選択してください");
    handleSelectSameLabelColor(color);
  }

  function handleSelectSameSourceClips() {
    if (!activeSelection?.size) return showToast("クリップを選択してください");

    const sources = new Set<string>();
    for (const track of tracks) {
      const selectedIds = activeSelection.get(track.id);
      if (!selectedIds?.size) continue;
      for (const clip of track.clips) {
        if (!selectedIds.has(clip.id) || isCompoundClip(clip) || typeof clip.sourceUri !== "string") continue;
        const sourceUri = clip.sourceUri.trim();
        if (sourceUri) sources.add(sourceUri);
      }
    }

    if (sources.size === 0) return showToast("選択クリップにメディア素材がありません");
    if (sources.size > 1) return showToast("単一の素材を持つクリップを選択してください");

    const [sourceUri] = sources;
    const next = selectClipsBySourceUri(tracks, sourceUri);
    const emptyMessage = "同じ素材のクリップがありません";
    if (next.size === 0) {
      const hasLockedMatch = tracks.some(track => isTrackLocked(track) && track.clips.some(clip =>
        !isCompoundClip(clip) && typeof clip.sourceUri === "string" && clip.sourceUri.trim() === sourceUri));
      return showToast(hasLockedMatch ? "ロック中のトラックのクリップは選択できません" : emptyMessage);
    }
    enterMultiSelection(next, emptyMessage, total => `同じ素材の${total}件を選択しました`);
  }

  function handleAdjustClipVolume(delta: number) {
    if (!activeSelection) return showToast("クリップを選択してください");
    const apply = (rows: TimelineTrack[]) => batchAdjustTrackSelectionVolume(rows, activeSelection, delta);
    const result = apply(tracks);
    const { changedCount, editableCount, skippedLockedCount, lastVolume } = result;
    if (editableCount === 0) {
      return showToast(skippedLockedCount ? "トラックがロックされています" : "クリップを選択してください");
    }
    const skipped = skippedLockedCount ? `（ロック中${skippedLockedCount}件を除外）` : "";
    if (changedCount === 0) {
      const limit = delta > 0 ? "すでに最大音量（200%）です" : "すでに最小音量（0%）です";
      return showToast(limit + skipped);
    }

    setTracks(prev => prev === tracks ? result.tracks : apply(prev).tracks, "separate");
    const message = changedCount === 1 && lastVolume !== undefined
      ? `音量を ${Math.round(lastVolume * 100)}% に調整しました`
      : `${changedCount}件の音量を ${delta > 0 ? "+" : ""}${Math.round(delta * 100)}% 調整しました`;
    showToast(message + skipped, "success");
  }

  function handleResetClipVolume() {
    if (!activeSelection?.size) return showToast("音量をリセットするクリップを選択してください");
    const targets = activeSelection;
    const result = batchResetTrackSelectionVolume(tracks, targets);
    const { changedCount, editableCount, skippedLockedCount } = result;
    const skipped = skippedLockedCount ? `（ロック中${skippedLockedCount}件を除外）` : "";
    if (changedCount === 0) {
      if (skippedLockedCount > 0 && editableCount === 0) return showToast("トラックがロックされています");
      return showToast(`音量はすでに100%です${skipped}`, "info");
    }

    setTracks(prev => prev === tracks ? result.tracks : batchResetTrackSelectionVolume(prev, targets).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(`${changedCount}件の音量を100%にリセットしました${skipped}`, "success");
  }

  function handleQuickSetClipLabelColor(paletteIndex: number | null) {
    if (!activeSelection) return showToast("クリップを選択してください");
    const paletteEntry = paletteIndex === null ? null : TRACK_COLOR_PALETTE[paletteIndex];
    if (paletteEntry === undefined) return;

    const targets = activeSelection;
    const color = paletteEntry?.color ?? null;
    const apply = (rows: TimelineTrack[]) => batchSetTrackSelectionLabelColor(rows, targets, color);
    const result = apply(tracks);
    const { changedCount, skippedLockedCount, alreadyMatchingCount } = result;
    if (!changedCount) {
      if (alreadyMatchingCount) {
        return showToast(color ? "すでに同じ色ラベルが設定されています" : "解除する色ラベルがありません");
      }
      return showToast(skippedLockedCount ? "トラックがロックされています" : "クリップを選択してください");
    }

    setTracks(prev => prev === tracks ? result.tracks : apply(prev).tracks, "separate");
    const subject = changedCount > 1 ? `${changedCount}件の色ラベル` : "色ラベル";
    const action = paletteEntry ? `を「${paletteEntry.label}」に設定しました` : "を解除しました";
    const skipped = skippedLockedCount ? `（ロック中${skippedLockedCount}件は除外）` : "";
    showToast(subject + action + skipped, "success");
  }

  function handleClearSelectedClipNotes() {
    if (!activeSelection?.size) {
      showToast("メモを解除するクリップを選択してください");
      return;
    }

    const result = batchClearTrackSelectionNotes(tracks, activeSelection);
    const { clearedCount, skippedLockedCount, alreadyEmptyCount } = result;
    if (clearedCount === 0) {
      const message = skippedLockedCount > 0 && alreadyEmptyCount === 0
        ? "ロック中のトラックのクリップは変更できません"
        : "選択クリップにメモはありません";
      showToast(message, "info");
      return;
    }

    setTracks(prev => prev === tracks ? result.tracks : batchClearTrackSelectionNotes(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    const skipped = skippedLockedCount > 0 ? `（ロック中${skippedLockedCount}件をスキップ）` : "";
    showToast(`${clearedCount}件のクリップのメモを解除しました${skipped}`, "success");
  }

  function handleClearSelectedClipKeyframes() {
    if (!activeSelection?.size) {
      showToast("キーフレームを解除するクリップを選択してください");
      return;
    }

    const result = batchClearTrackSelectionKeyframes(tracks, activeSelection);
    const { clearedCount, skippedLockedCount, alreadyEmptyCount } = result;
    if (clearedCount === 0) {
      if (skippedLockedCount > 0 && alreadyEmptyCount === 0) {
        showToast("トラックがロックされています");
      } else {
        showToast("選択クリップにキーフレームがありません", "info");
      }
      return;
    }

    setTracks(prev => prev === tracks ? result.tracks : batchClearTrackSelectionKeyframes(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    const skipped = skippedLockedCount > 0 ? `（ロック中${skippedLockedCount}件をスキップ）` : "";
    showToast(`${clearedCount}件のクリップのキーフレームを解除しました${skipped}`, "success");
  }

  function handleResetClipCrop() {
    const targets = activeSelection;
    if (!targets?.size) {
      showToast("クロップを解除するクリップを選択してください");
      return;
    }

    const result = batchClearTrackSelectionCrop(tracks, targets);
    const { clearedCount, skippedLockedCount, skippedUnsupportedCount, alreadyEmptyCount } = result;
    const skipped = skippedLockedCount > 0 ? `（ロック中${skippedLockedCount}件をスキップ）` : "";
    if (clearedCount === 0) {
      if (skippedLockedCount > 0 && alreadyEmptyCount === 0) {
        showToast("トラックがロックされています");
      } else if (skippedUnsupportedCount > 0 && alreadyEmptyCount === 0) {
        showToast("音声クリップにはクロップを設定できません");
      } else {
        showToast(`選択クリップにクロップがありません${skipped}`, "info");
      }
      return;
    }

    setTracks(prev => prev === tracks ? result.tracks
      : batchClearTrackSelectionCrop(prev, targets).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(`${clearedCount}件のクリップのクロップを解除しました${skipped}`, "success");
  }

  function handleInvertSelection() {
    enterMultiSelection(invertTrackSelection(tracks, activeSelection ?? new Map()), "反転後に選択できるクリップがありません");
  }

  const zoomToSelectionRange = useMemo(() => activeSelection
    ? computeSelectionTimeRange(tracks, activeSelection) : null, [tracks, activeSelection]);

  function handleJumpSelectedClipEdge(edge: "start" | "end") {
    if (!zoomToSelectionRange) return showToast("クリップを選択してください");
    seekToTimelineTime(edge === "start" ? zoomToSelectionRange.startTime : zoomToSelectionRange.endTime);
  }

  function resolvePlaybackSelectionRange() {
    if (activeSelection) return zoomToSelectionRange;
    // Fullscreen preview can hide the selected clip details without clearing the selection IDs.
    const selectedMatch = resolveSelectedClip(tracks, selectedClipId, selectedTrackId);
    if (!selectedMatch) return null;
    return computeSelectionTimeRange(tracks, new Map([[selectedMatch.track.id, new Set([selectedMatch.clip.id])]]));
  }

  function handleJumpSelectedClipMidpoint() {
    const midpoint = computeRangeMidpoint(resolvePlaybackSelectionRange(), timelineTotalDuration);
    if (midpoint === null) {
      showToast("クリップを選択してください");
      return;
    }
    seekToTimelineTime(midpoint);
  }

  function handleMarkSelection() {
    if (!zoomToSelectionRange) return showToast("クリップを選択してください");
    const { startTime, endTime } = zoomToSelectionRange;
    const next = setWorkAreaRange(normalizedWorkArea, startTime, endTime, timelineTotalDuration);
    if (!next) return showToast("範囲が短すぎるためイン／アウトを設定できません");
    updateProject(next);
    showToast("選択範囲をイン／アウトに設定しました", "success");
  }

  function handleMarkBetweenMarkers() {
    const result = setWorkAreaBetweenMarkers(normalizedWorkArea, project?.markers, currentPlaybackTime, timelineTotalDuration);
    if (!result.workArea) {
      return showToast(result.reason === "no-markers"
        ? "マーカーがありません"
        : "範囲が短すぎるためイン／アウトを設定できません");
    }
    updateProject(result.workArea);
    void Haptics.selectionAsync();
    showToast("前後のマーカー間をイン／アウトに設定しました", "success");
  }

  function handleMarkEntireTimeline() {
    if (timelineTotalDuration <= 0) return showToast("タイムラインにクリップがありません");
    const next = setWorkAreaAll(normalizedWorkArea, timelineTotalDuration);
    if (!next) return showToast("範囲が短すぎるためイン／アウトを設定できません");
    updateProject(next);
    void Haptics.selectionAsync();
    showToast(`タイムライン全体をイン／アウトに設定しました (${formatWorkAreaLabel(next)})`, "success");
  }

  function handleZoomToSelection() {
    if (!zoomToSelectionRange) return showToast("クリップを選択してください");
    setZoomToSelectionTrigger(value => value + 1);
  }

  function handleZoomToWorkArea() {
    if (!normalizedWorkArea) return showToast("イン／アウト範囲が設定されていません");
    setZoomToWorkAreaTrigger(count => count + 1);
  }

  function handleSelectClipAtPlayhead() {
    const hit = findClipAtPlayhead(tracks, currentPlaybackTime, !selection && selected
      ? { trackId: selected.track.id, clipId: selected.clip.id } : null);
    if (!hit) return showToast("再生位置にクリップがありません");
    if (selection) setSelection(null);
    selectClip(hit.clipId, tracks, hit.trackId);
  }

  function handleSelectAdjacentClip(direction: "prev" | "next") {
    const hit = findAdjacentClip(tracks, !selection && selected
      ? { trackId: selected.track.id, clipId: selected.clip.id } : null, direction, currentPlaybackTime);
    if (!hit) {
      showToast(direction === "prev" ? "前のクリップはありません" : "次のクリップはありません");
      return;
    }
    if (selection) setSelection(null);
    selectClip(hit.clipId, tracks, hit.trackId);
  }

  function handleSelectBoundaryClip(edge: "first" | "last") {
    const preferredTrackId = resolveActiveTrackId(tracks, selected?.track.id, selectedTrackId);
    const target = selectBoundaryClip(tracks, edge, preferredTrackId);
    if (!target) {
      showToast("選択できるクリップがありません");
      return;
    }
    setSelection(null);
    selectClip(target.clipId, tracks, target.trackId);
  }

  function handleNavigateTracks(
    findTarget: (currentTrackId: string | null | undefined) => TimelineTrack | null,
    unavailableMessage: string,
  ) {
    const currentTrackId = selection?.size === 1 ? selection.keys().next().value : selected?.track.id ?? selectedTrackId;
    const target = findTarget(currentTrackId);
    if (!target) {
      showToast(unavailableMessage);
      return;
    }
    setSelection(null);
    selectClip(null, tracks, target.id);
    void Haptics.selectionAsync();
    showToast(`トラック選択: ${target.label}`);
  }

  function handleSelectAdjacentTrack(direction: "prev" | "next") {
    handleNavigateTracks(
      currentTrackId => findAdjacentTrack(tracks, currentTrackId, direction),
      direction === "prev" ? "これ以上上のトラックはありません" : "これ以上下のトラックはありません",
    );
  }

  function handleSelectEdgeTrack(edge: "first" | "last") {
    if (tracks.length === 0) {
      showToast("トラックがありません");
      return;
    }
    handleNavigateTracks(
      currentTrackId => findEdgeTrack(tracks, currentTrackId, edge),
      edge === "first" ? "これ以上上のトラックはありません" : "これ以上下のトラックはありません",
    );
  }

  function handleToggleAudioFade(targetMap?: TrackSelection) {
    const targets = targetMap ?? activeSelection;
    if (!targets) return showToast("変更できるクリップがありません");
    const result = batchToggleTrackSelectionAudioFade(tracks, targets);
    if (!result.count) {
      const { skippedLockedCount, skippedCompoundCount } = result;
      if (skippedLockedCount && skippedCompoundCount) {
        showToast("ロック中のトラックと複合クリップには音声フェードを適用できません");
      } else if (skippedLockedCount) {
        showToast("トラックがロックされています");
      } else if (skippedCompoundCount) {
        showToast("複合クリップには音声フェードを適用できません");
      } else {
        showToast("変更できるクリップがありません");
      }
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : batchToggleTrackSelectionAudioFade(prev, targets).tracks, "separate");
    showToast(result.enabled ? `${result.count}件に音声フェードを適用しました`
      : `${result.count}件の音声フェードを解除しました`, "success");
  }

  function handleCycleSelectedClipAudioFadeDuration() {
    if (!activeSelection?.size) {
      showToast("音声フェードを変更するクリップを選択してください");
      return;
    }
    const result = batchCycleTrackSelectionAudioFadeDuration(tracks, activeSelection);
    const { count, duration, skippedLockedCount, skippedCompoundCount, skippedNonMixerCount } = result;
    if (!count) {
      if (skippedLockedCount) showToast("ロック中のトラックのクリップは変更できません");
      else if (skippedCompoundCount) showToast("複合クリップには音声フェードを適用できません");
      else if (skippedNonMixerCount) showToast("音声をミックスできるトラックのクリップを選択してください");
      else showToast("音声フェード長を変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionAudioFadeDuration(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    const skippedCount = skippedLockedCount + skippedCompoundCount + skippedNonMixerCount;
    const skippedMessage = skippedCount ? `（${skippedCount}件スキップ）` : "";
    showToast(`${count}件の音声フェード長を${duration}秒に切り替えました${skippedMessage}`, "success");
  }

  function handleToggleClipFlip(axis: ClipFlipAxis) {
    if (!activeSelection?.size) return;
    const targets = activeSelection;
    const result = batchToggleTrackSelectionFlip(tracks, targets, axis);
    const { updatedCount, nextFlipped, skippedLockedCount, skippedUnsupportedCount } = result;
    if (!updatedCount) {
      if (skippedLockedCount && !skippedUnsupportedCount) {
        showToast("トラックがロックされています");
      } else if (skippedUnsupportedCount) {
        showToast("映像クリップのみ反転できます");
      }
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : batchToggleTrackSelectionFlip(prev, targets, axis).tracks, "separate");
    const label = axis === "horizontal" ? "左右反転" : "上下反転";
    const prefix = updatedCount > 1 ? `${updatedCount}件の` : "";
    showToast(`${prefix}${label}を${nextFlipped ? "オン" : "オフ"}にしました`, "success");
  }

  function handleToggleClipStabilize() {
    if (!activeSelection?.size) return;
    const targets = activeSelection;
    const result = batchToggleTrackSelectionStabilize(tracks, targets);
    const { updatedCount, skippedLockedCount, skippedUnsupportedCount } = result;
    if (!updatedCount) {
      if (skippedLockedCount && !skippedUnsupportedCount) {
        showToast("トラックがロックされています");
      } else if (skippedUnsupportedCount) {
        showToast("映像クリップのみ手ブレ補正を設定できます");
      }
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : batchToggleTrackSelectionStabilize(prev, targets).tracks, "separate");
    void Haptics.selectionAsync();
    const prefix = updatedCount > 1 ? `${updatedCount}件の` : "";
    showToast(`${prefix}手ブレ補正を${result.nextStabilized ? "オン" : "オフ"}にしました`, "success");
  }

  function handleToggleSelectedClipTransition() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const targets = activeSelection;
    const defaultTransition = { type: batchType, duration: sanitizeTransitionDuration(transitionDuration) };
    const result = batchToggleTrackSelectionDefaultTransition(tracks, targets, defaultTransition);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedNonVideo) showToast("トランジションは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchToggleTrackSelectionDefaultTransition(prev, targets, defaultTransition).tracks, "separate");
    if (selectedClipId) {
      const transition = transitionPanelState(result.tracks, selectedClipId);
      setSelectedTransition(transition.type);
      setTransitionDuration(transition.duration);
    }
    void Haptics.selectionAsync();
    showToast(result.applied ? `${result.count}件のクリップにトランジションを適用しました`
      : `${result.count}件のクリップのトランジションを解除しました`, "success");
  }

  function handleCycleSelectedClipTransitionType() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const defaultTransitionDuration = sanitizeTransitionDuration(transitionDuration);
    const result = batchCycleTrackSelectionTransitionType(tracks, activeSelection, defaultTransitionDuration);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedNonVideo) showToast("トランジションは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionTransitionType(prev, activeSelection, defaultTransitionDuration).tracks, "separate");
    if (selectedClipId) {
      const transition = transitionPanelState(result.tracks, selectedClipId);
      setSelectedTransition(transition.type);
      setTransitionDuration(transition.duration);
    }
    void Haptics.selectionAsync();
    showToast(result.count > 1 ? `トランジション: ${result.transitionLabel} (${result.count}件)`
      : `トランジション: ${result.transitionLabel}`, "success");
  }

  function handleCycleSelectedClipTransitionDuration() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const fallbackType = selectedTransition !== "none" ? selectedTransition : DEFAULT_BATCH_TRANSITION_TYPE;
    const result = batchCycleTrackSelectionTransitionDuration(tracks, activeSelection, fallbackType);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedNonVideo) showToast("トランジションは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionTransitionDuration(prev, activeSelection, fallbackType).tracks, "separate");
    if (selectedClipId) {
      const transition = transitionPanelState(result.tracks, selectedClipId);
      setSelectedTransition(transition.type);
      setTransitionDuration(transition.duration);
    }
    void Haptics.selectionAsync();
    showToast(result.count > 1 ? `トランジション長: ${result.duration}秒 (${result.count}件)`
      : `トランジション長: ${result.duration}秒`, "success");
  }

  function handleCycleSelectedClipBlendMode() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const result = batchCycleTrackSelectionBlendMode(tracks, activeSelection);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedCompound) showToast("複合クリップは合成モードに対応していません");
      else if (result.skippedNonVideo) showToast("合成モードは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionBlendMode(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(result.count > 1 ? `合成モード: ${result.blendModeLabel} (${result.count}件)`
      : `合成モード: ${result.blendModeLabel}`, "success");
  }

  function handleToggleSelectedClipChromaKey() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const result = batchToggleTrackSelectionChromaKey(tracks, activeSelection);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedCompound) showToast("複合クリップはクロマキーに対応していません");
      else if (result.skippedNonVideo) showToast("クロマキーは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchToggleTrackSelectionChromaKey(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(result.enabled ? "クロマキーをオンにしました" : "クロマキーをオフにしました", "success");
  }

  function handleCycleSelectedClipChromaKeyColor() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const result = batchCycleTrackSelectionChromaKeyColor(tracks, activeSelection);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedCompound) showToast("複合クリップはクロマキーに対応していません");
      else if (result.skippedNonVideo) showToast("クロマキーは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionChromaKeyColor(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(result.count > 1 ? `クロマキー色: ${result.colorLabel} (${result.count}件)`
      : `クロマキー色: ${result.colorLabel}`, "success");
  }

  function handleCycleSelectedClipBlur() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const result = batchCycleTrackSelectionBlur(tracks, activeSelection);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedCompound) showToast("複合クリップはぼかし・モザイクに対応していません");
      else if (result.skippedNonVideo) showToast("ぼかし・モザイクは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionBlur(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(result.count > 1 ? `ぼかし・モザイク: ${result.blurLabel} (${result.count}件)`
      : `ぼかし・モザイク: ${result.blurLabel}`, "success");
  }

  function handleCycleSelectedClipBlurIntensity() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const result = batchCycleTrackSelectionBlurIntensity(tracks, activeSelection);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedCompound) showToast("複合クリップはぼかし・モザイクに対応していません");
      else if (result.skippedNonVideo) showToast("ぼかし・モザイクは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionBlurIntensity(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(result.count > 1 ? `ぼかし・モザイク強度: ${result.intensity}% (${result.count}件)`
      : `ぼかし・モザイク強度: ${result.intensity}%`, "success");
  }

  function handleToggleSelectedClipBlurTarget() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const result = batchToggleTrackSelectionBlurTarget(tracks, activeSelection);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedCompound) showToast("複合クリップはぼかし・モザイクに対応していません");
      else if (result.skippedNonVideo) showToast("ぼかし・モザイクは映像クリップのみ対応しています");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchToggleTrackSelectionBlurTarget(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    const countSuffix = result.count > 1 ? ` (${result.count}件)` : "";
    const maskSuffix = result.target === "mask" && result.missingMaskCount > 0 ? "（マスクを追加すると反映）" : "";
    showToast(`ぼかし範囲: ${result.targetLabel}${countSuffix}${maskSuffix}`, "success");
  }

  function handleCycleSelectedClipNoiseReduction() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const result = batchCycleTrackSelectionNoiseReduction(tracks, activeSelection);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedCompound) showToast("複合クリップはノイズ除去に対応していません");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionNoiseReduction(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(`ノイズ除去: ${result.profileLabel}`, "success");
  }

  function handleCycleSelectedClipAudioFinishingPreset() {
    if (!activeSelection?.size) {
      showToast("クリップを選択してください");
      return;
    }
    const result = batchCycleTrackSelectionAudioFinishingPreset(tracks, activeSelection);
    if (!result.count) {
      if (result.skippedLocked) showToast("ロック中のトラックのクリップは変更できません");
      else if (result.skippedCompound) showToast("複合クリップは音声仕上げプリセットに対応していません");
      else showToast("変更できるクリップがありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionAudioFinishingPreset(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(result.count > 1 ? `音声仕上げ: ${result.presetLabel} (${result.count}件)`
      : `音声仕上げ: ${result.presetLabel}`, "success");
  }

  function handleToggleClipAutoDuck() {
    if (!activeSelection?.size) return;
    const targets = activeSelection;
    const result = batchToggleTrackSelectionAutoDuck(tracks, targets);
    const { updatedCount, skippedLockedCount, skippedUnsupportedCount } = result;
    if (!updatedCount) {
      if (skippedLockedCount && !skippedUnsupportedCount) {
        showToast("トラックがロックされています");
      } else if (skippedUnsupportedCount) {
        showToast("複合クリップにはオートダッキングを設定できません");
      }
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : batchToggleTrackSelectionAutoDuck(prev, targets).tracks, "separate");
    void Haptics.selectionAsync();
    const prefix = updatedCount > 1 ? `${updatedCount}件の` : "";
    showToast(`${prefix}オートダッキングを${result.nextAutoDuck ? "オン" : "オフ"}にしました`, "success");
  }

  function handleCycleSelectedClipAutoDuckAmount() {
    if (!activeSelection?.size) {
      showToast("オートダッキングを変更するクリップを選択してください");
      return;
    }
    const result = batchCycleTrackSelectionAutoDuckAmount(tracks, activeSelection);
    const { count, amount, skippedLockedCount, skippedUnsupportedCount } = result;
    if (!count) {
      if (skippedLockedCount && skippedUnsupportedCount) {
        showToast("ロック中のトラックと対象外のクリップは変更できません");
      } else if (skippedLockedCount) {
        showToast("ロック中のトラックのクリップは変更できません");
      } else if (skippedUnsupportedCount) {
        showToast("複合クリップや対象外トラックにはオートダッキングを設定できません");
      } else {
        showToast("オートダッキング量を変更できるクリップがありません");
      }
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks
      : batchCycleTrackSelectionAutoDuckAmount(prev, activeSelection).tracks, "separate");
    void Haptics.selectionAsync();
    const skippedCount = skippedLockedCount + skippedUnsupportedCount;
    const skippedMessage = skippedCount ? `（${skippedCount}件スキップ）` : "";
    showToast(`${count}件のオートダッキング量を${amount}%に切り替えました${skippedMessage}`, "success");
  }

  function handleToggleClipReverse() {
    if (!activeSelection?.size) return;
    const targets = activeSelection;
    const result = toggleSelectionReverse(tracks, targets);
    const { updatedCount, skippedLockedCount, skippedCompoundCount, nextReversed } = result;
    if (!updatedCount) {
      if (skippedLockedCount && skippedCompoundCount) {
        showToast("ロック中のトラックと複合クリップは逆再生できません");
      } else if (skippedLockedCount) {
        showToast("トラックがロックされています");
      } else if (skippedCompoundCount) {
        showToast("複合クリップは逆再生できません");
      }
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : toggleSelectionReverse(prev, targets).tracks, "separate");
    const prefix = updatedCount > 1 ? `${updatedCount}件の` : "";
    showToast(`${prefix}逆再生を${nextReversed ? "オン" : "オフ"}にしました`, "success");
  }

  function hasEditableSelectedTarget(rows: readonly TimelineTrack[], targets: TrackSelection) {
    return rows.some(track => {
      const ids = targets.get(track.id);
      return !isTrackLocked(track) && track.clips.some(clip => ids?.has(clip.id));
    });
  }

  function handleResetClipSpeed() {
    if (!activeSelection?.size) return;
    const targets = activeSelection;
    const result = resetSelectionSpeed(tracks, targets);
    const { updatedCount, skippedLockedCount } = result;
    if (!updatedCount) {
      if (skippedLockedCount && !hasEditableSelectedTarget(tracks, targets)) return showToast("トラックがロックされています");
      return showToast("速度はすでに標準（1.0x）です");
    }
    setTracks(prev => prev === tracks ? result.tracks : resetSelectionSpeed(prev, targets).tracks, "separate");
    showToast(`${updatedCount}件の速度を1.0xにリセットしました`, "success");
  }

  function handleResetClipCategory(category: AttributeCategory, emptyMessage: string, successLabel: string) {
    if (!activeSelection?.size) return;
    const targets = activeSelection;
    const result = resetSelectionAttributes(tracks, targets, [category]);
    if (!result.updatedCount) {
      if (result.skippedLockedCount && !hasEditableSelectedTarget(tracks, targets)) return showToast("トラックがロックされています");
      return showToast(emptyMessage);
    }
    setTracks(prev => prev === tracks ? result.tracks : resetSelectionAttributes(prev, targets, [category]).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(`${result.updatedCount}件の${successLabel}をリセットしました`, "success");
  }

  function handleAdjustClipSpeed(delta: number) {
    if (!activeSelection?.size) return;
    const targets = activeSelection;
    const result = adjustSelectionSpeed(tracks, targets, delta);
    const { updatedCount, skippedLockedCount, lastSpeed } = result;
    if (!updatedCount) {
      if (skippedLockedCount && !tracks.some(track =>
        !isTrackLocked(track) && track.clips.some(clip => targets.get(track.id)?.has(clip.id)),
      )) {
        return showToast("トラックがロックされています");
      }
      return showToast(delta > 0 ? "これ以上速くできません" : "これ以上遅くできません");
    }
    setTracks(prev => prev === tracks ? result.tracks : adjustSelectionSpeed(prev, targets, delta).tracks, "separate");
    if (updatedCount === 1 && lastSpeed !== undefined) {
      showToast(`速度を ${lastSpeed}x に変更しました`, "success");
    } else {
      const sign = delta > 0 ? "+" : "";
      showToast(`${updatedCount}件の速度を ${sign}${delta}x 調整しました`, "success");
    }
  }

  const applyAudioReset = (result: TrackAudioResetResult, label: "ミュート" | "ソロ") => {
    const { changedCount, skippedLockedCount } = result;
    if (!changedCount) {
      return showToast(skippedLockedCount ? "ロック中のトラックは解除できません" : `${label}中のトラックはありません`);
    }
    setTracks(result.tracks, "separate");
    const note = skippedLockedCount ? `（ロック中の${skippedLockedCount}件を除外）` : "";
    showToast(`${changedCount}件の${label}を解除しました${note}`, "success");
  };
  const handleUnmuteAllTracks = () => applyAudioReset(unmuteAllTracks(tracks), "ミュート");
  const handleClearAllTrackSolo = () => applyAudioReset(clearAllTrackSolo(tracks), "ソロ");

  function handleUnlockAllTracks() {
    const result = unlockAllTracks(tracks);
    if (!result.unlockedCount) return showToast("ロック中のトラックはありません");
    setTracks(prev => prev === tracks ? result.tracks : unlockAllTracks(prev).tracks, "separate");
    showToast(`${result.unlockedCount}件のロックを解除しました`, "success");
  }

  function handleShowAllTracks() {
    const result = showAllTracks(tracks);
    const { changedCount, skippedLockedCount } = result;
    if (!changedCount) {
      return showToast(skippedLockedCount ? "ロック中のトラックは表示を戻せません" : "非表示のトラックはありません");
    }
    setTracks(prev => prev === tracks ? result.tracks : showAllTracks(prev).tracks, "separate");
    const note = skippedLockedCount ? `（ロック中の${skippedLockedCount}件を除外）` : "";
    showToast(`${changedCount}件のトラックを表示に戻しました${note}`, "success");
  }

  function handleEnableAllClips() {
    const result = enableAllClips(tracks);
    if (result.count === 0) {
      showToast(result.skippedLocked > 0 ? "ロック中のトラックのクリップは変更できません" : "無効化されたクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : enableAllClips(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLocked ? `（ロック中${result.skippedLocked}件をスキップ）` : "";
    showToast(`${result.count}件のクリップを有効に戻しました${note}`, "success");
  }

  function handleUnmuteAllClips() {
    const remembered = mutedClipVolumesRef.current;
    const result = unmuteAllClips(tracks, remembered);
    if (result.count === 0) {
      showToast(result.skippedLocked > 0 ? "ロック中のトラックのクリップは変更できません" : "ミュートされたクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : unmuteAllClips(prev, remembered).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLocked ? `（ロック中${result.skippedLocked}件をスキップ）` : "";
    showToast(`${result.count}件のクリップのミュートを解除しました${note}`, "success");
  }

  function handleResetAllClipSpeeds() {
    const result = resetAllClipSpeeds(tracks);
    if (result.updatedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "速度が変更されたクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : resetAllClipSpeeds(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.updatedCount}件のクリップの速度を1.0xにリセットしました${note}`, "success");
  }

  function handleClearAllClipLabelColors() {
    const result = clearAllClipLabelColors(tracks);
    if (result.clearedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "色ラベル付きクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllClipLabelColors(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.clearedCount}件のクリップの色ラベルを解除しました${note}`, "success");
  }

  function handleClearAllClipNotes() {
    const result = clearAllClipNotes(tracks);
    if (result.clearedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "メモ付きクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllClipNotes(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.clearedCount}件のクリップのメモを削除しました${note}`, "success");
  }

  function handleClearAllClipKeyframes() {
    const result = clearAllClipKeyframes(tracks);
    if (result.clearedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "キーフレーム付きクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllClipKeyframes(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.clearedCount}件のクリップのキーフレームを解除しました${note}`, "success");
  }

  function handleClearAllClipMasks() {
    const result = clearAllClipMasks(tracks);
    if (result.clearedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "マスク付きクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllClipMasks(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.clearedCount}件のクリップのマスクを解除しました${note}`, "success");
  }

  function handleClearAllClipEffects() {
    const result = clearAllClipEffects(tracks);
    if (result.clearedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "エフェクト・合成付きクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllClipEffects(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.clearedCount}件のクリップのエフェクト・合成をリセットしました${note}`, "success");
  }

  function handleClearAllClipTransforms() {
    const result = clearAllClipTransforms(tracks);
    if (result.clearedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "変形・クロップ付きクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllClipTransforms(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.clearedCount}件のクリップの変形・クロップをリセットしました${note}`, "success");
  }

  function handleClearAllClipAudioProcessing() {
    const result = clearAllClipAudioProcessing(tracks);
    if (result.clearedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "音量・音声処理付きクリップはありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllClipAudioProcessing(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.clearedCount}件のクリップの音量・音声処理をリセットしました${note}`, "success");
  }

  function handleClearAllClipAttributes() {
    const result = clearAllClipAttributes(tracks);
    if (result.clearedCount === 0) {
      showToast(result.skippedLockedCount > 0 ? "ロック中のトラックのクリップは変更できません" : "リセットできるクリップ属性はありません");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : clearAllClipAttributes(prev).tracks, "separate");
    void Haptics.selectionAsync();
    const note = result.skippedLockedCount ? `（ロック中${result.skippedLockedCount}件をスキップ）` : "";
    showToast(`${result.clearedCount}件のクリップの属性をリセットしました${note}`, "success");
  }

  function handleAddTrack(type: "video" | "audio") {
    const id = `track_keyboard_${Date.now()}_${++addTrackSequence.current}`;
    const { tracks: nextTracks, newTrack } = createTrack(tracks, type, () => id);
    setTracks(prev => prev === tracks ? nextTracks : createTrack(prev, type, () => newTrack.id).tracks, "separate");
    setSelection(null);
    selectClip(null, nextTracks, newTrack.id);
    void Haptics.selectionAsync();
    showToast(`${newTrack.label} を追加しました`, "success");
  }

  function handleDuplicateSelectedTrack() {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = selection?.size ? selection.keys().next().value : selected?.track.id ?? selectedTrackId;
    if (!trackId) return showToast("単一のトラックを選択してください");

    const result = duplicateTrack(tracks, trackId);
    if (!result.duplicated || !result.newTrackId) return showToast("トラックを複製できません");

    setTracks(prev => prev === tracks ? result.tracks : duplicateTrack(prev, trackId).tracks, "separate");
    setSelection(null);
    selectClip(null, result.tracks, result.newTrackId);
    void Haptics.selectionAsync();
    showToast(`${result.newTrackLabel ?? "トラック"} を複製しました`, "success");
  }

  function handleDeleteSelectedTrack() {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = selection?.size === 1
      ? selection.keys().next().value
      : resolveActiveTrackId(tracks, selected?.track.id, selectedTrackId);
    if (!trackId) return showToast("単一のトラックを選択してください");

    const result = removeTrackById(tracks, trackId);
    if (!result.removed) {
      if (result.reason === "locked") return showToast("ロック中のトラックは削除できません");
      if (result.reason === "last-in-section") return showToast("最後のトラックは削除できません");
      return showToast("削除できるトラックがありません");
    }

    setTracks(prev => prev === tracks ? result.tracks : removeTrackById(prev, trackId).tracks, "separate");
    setSelection(null);
    selectClip(null, result.tracks, result.nextSelectedTrackId);
    void Haptics.selectionAsync();
    showToast(`${result.removedLabel ?? "トラック"} を削除しました`, "success");
  }

  function handleMoveSelectedTrack(direction: TrackMoveDirection) {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = selection?.size ? selection.keys().next().value : selected?.track.id ?? selectedTrackId;
    if (!trackId) return showToast("単一のトラックを選択してください");

    const next = moveTrack(tracks, trackId, direction);
    if (next === tracks) {
      return showToast(direction === "up" ? "これ以上上へ移動できません" : "これ以上下へ移動できません");
    }

    setTracks(prev => prev === tracks ? next : moveTrack(prev, trackId, direction), "separate");
    void Haptics.selectionAsync();
    showToast(direction === "up" ? "トラックを上へ移動しました" : "トラックを下へ移動しました", "success");
  }

  function handleMoveSelectedTrackToEdge(edge: TrackMoveEdge) {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = selection?.size ? selection.keys().next().value : selected?.track.id ?? selectedTrackId;
    if (!trackId) return showToast("単一のトラックを選択してください");

    const next = moveTrackToEdge(tracks, trackId, edge);
    if (next === tracks) {
      return showToast(edge === "top" ? "すでに最上段です" : "すでに最下段です");
    }

    setTracks(prev => prev === tracks ? next : moveTrackToEdge(prev, trackId, edge), "separate");
    void Haptics.selectionAsync();
    showToast(edge === "top" ? "トラックを最上段へ移動しました" : "トラックを最下段へ移動しました", "success");
  }

  function handleCleanEmptyTracks() {
    const result = removeEmptyTracks(tracks);
    if (!result.removedCount) return showToast("削除できる空トラックはありません");

    setTracks(prev => prev === tracks ? result.tracks : removeEmptyTracks(prev).tracks, "separate");
    if (selectedTrackId && !result.tracks.some(track => track.id === selectedTrackId)) {
      setSelectedTrackId(result.tracks[0]?.id ?? null);
    }
    void Haptics.selectionAsync();
    showToast(`${result.removedCount}件の空トラックを削除しました`, "success");
  }

  function handleTrackMix(action: "solo" | "muteOthers", explicitId?: string) {
    if (!explicitId && selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = explicitId ?? (selection?.size ? selection.keys().next().value : selected?.track.id ?? selectedTrackId);
    if (!trackId) return showToast("単一のトラックを選択してください");

    const apply = action === "solo" ? soloExclusiveTrack : toggleMuteOtherTracks;
    const result = apply(tracks, trackId);
    const note = result.skippedLockedCount ? `（ロック中の${result.skippedLockedCount}件を除外）` : "";
    if (result.missing) return showToast("トラックが見つかりません");
    if ("targetLocked" in result && result.targetLocked) return showToast(`排他ソロに切り替えられません${note}`);
    if ("noOtherTracks" in result && result.noOtherTracks) return showToast("他のトラックがありません");
    if (!result.changedCount) return showToast(`切り替え可能なトラックがありません${note}`);

    setTracks(prev => prev === tracks ? result.tracks : apply(prev, trackId).tracks, "separate");
    const message = "soloActive" in result
      ? result.soloActive ? "排他ソロをオンにしました" : "排他ソロを解除しました"
      : result.mutedOthers ? "他のトラックをミュートしました" : "他のトラックのミュートを解除しました";
    showToast(message + note, "success");
  }

  function handleToggleHideOtherTracks(explicitId?: string) {
    if (!explicitId && selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = explicitId ?? (selection?.size ? selection.keys().next().value : selected?.track.id ?? selectedTrackId);
    if (!trackId) return showToast("単一のトラックを選択してください");

    const result = toggleHideOtherTracks(tracks, trackId);
    const note = result.skippedLockedCount ? `（ロック中の${result.skippedLockedCount}件を除外）` : "";
    if (result.missing) return showToast("トラックが見つかりません");
    if (result.unsupportedTarget) return showToast("ビデオトラックを選択してください");
    if (result.noOtherVideoTracks) return showToast("他のビデオトラックがありません");
    if (!result.changedCount) return showToast(`切り替え可能なビデオトラックがありません${note}`);

    setTracks(prev => prev === tracks ? result.tracks : toggleHideOtherTracks(prev, trackId).tracks, "separate");
    void Haptics.selectionAsync();
    const message = result.hiddenOthers ? "他のビデオトラックを非表示にしました" : "他のビデオトラックを表示しました";
    showToast(message + note, "success");
  }

  function handleToggleLockOtherTracks() {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = selection?.size ? selection.keys().next().value : selected?.track.id ?? selectedTrackId;
    if (!trackId) return showToast("単一のトラックを選択してください");

    const result = toggleLockOtherTracks(tracks, trackId);
    if (result.missing) return showToast("トラックが見つかりません");
    if (result.noOtherTracks) return showToast("他のトラックがありません");
    if (!result.changedCount) return;

    setTracks(prev => prev === tracks ? result.tracks : toggleLockOtherTracks(prev, trackId).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(result.lockedOthers ? "他のトラックをロックしました" : "他のトラックのロックを解除しました", "success");
  }

  function handleStepSelectedTrackPan(action: TrackPanAction, stepSize?: number) {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = resolveActiveTrackId(
      tracks,
      selection?.size === 1 ? selection.keys().next().value : selected?.track.id,
      selectedTrackId,
    );
    const result = stepTrackPan(tracks, trackId, action, stepSize);
    if (!result.changed) {
      if (result.reason === "not-found") return showToast("トラックを選択してください");
      if (result.reason === "unsupported") return showToast("このトラックはパン調整に対応していません");
      if (result.reason === "unchanged") {
        const message = {
          reset: "パンはすでに中央です",
          left: "パンはすでに左端 (L100) です",
          right: "パンはすでに右端 (R100) です",
        }[action];
        showToast(message);
      }
      return;
    }

    setTracks(prev => prev === tracks ? result.tracks : stepTrackPan(prev, trackId, action, stepSize).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(`${result.trackLabel} パン: ${panToSpokenLabel(result.pan)}`, "success");
  }

  function handleStepSelectedTrackVolume(direction: "up" | "down", stepSize?: number) {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = resolveActiveTrackId(
      tracks,
      selection?.size === 1 ? selection.keys().next().value : selected?.track.id,
      selectedTrackId,
    );
    const result = stepTrackVolume(tracks, trackId, direction, stepSize);
    if (!result.changed) {
      if (result.reason === "not-found") return showToast("トラックを選択してください");
      if (result.reason === "unsupported") return showToast("このトラックは音量調整に対応していません");
      if (result.reason === "unchanged") {
        showToast(direction === "up" ? "トラック音量はすでに最大 (100%) です" : "トラック音量はすでに最小 (0%) です");
      }
      return;
    }

    setTracks(prev => prev === tracks ? result.tracks : stepTrackVolume(prev, trackId, direction, stepSize).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(`${result.trackLabel} 音量: ${Math.round(result.volume * 100)}% (${volumeToDbLabel(result.volume)})`, "success");
  }

  function handleResetSelectedTrackMixer() {
    if (selection && selection.size > 1) return showToast("単一のトラックを選択してください");
    const trackId = resolveActiveTrackId(
      tracks,
      selection?.size === 1 ? selection.keys().next().value : selected?.track.id,
      selectedTrackId,
    );
    const result = resetTrackMixer(tracks, trackId);
    if (!result.changed) {
      if (result.reason === "not-found") return showToast("トラックを選択してください");
      if (result.reason === "unsupported") return showToast("このトラックはミキサーリセットに対応していません");
      if (result.reason === "unchanged") showToast("トラックのミキサーはすでに初期状態です");
      return;
    }

    setTracks(prev => prev === tracks ? result.tracks : resetTrackMixer(prev, trackId).tracks, "separate");
    void Haptics.selectionAsync();
    showToast(`${result.trackLabel} のミキサーをリセットしました`, "success");
  }

  function handleResetAllTrackMixers() {
    const next = resetAllTrackMixers(tracks);
    if (next === tracks) return showToast("全トラックのミキサーはすでに初期状態です");

    setTracks(prev => prev === tracks ? next : resetAllTrackMixers(prev), "separate");
    void Haptics.selectionAsync();
    showToast("全トラックのミキサーをリセットしました", "success");
  }

  function handleResetAllTrackPans() {
    const next = resetAllTrackPans(tracks);
    if (next === tracks) return showToast("リセットするトラックパンがありません");

    setTracks(prev => prev === tracks ? next : resetAllTrackPans(prev), "separate");
    void Haptics.selectionAsync();
    showToast("全トラックのパンを中央にリセットしました", "success");
  }

  function handleResetAllTrackVolumes() {
    const next = resetAllTrackVolumes(tracks);
    if (next === tracks) return showToast("全トラックの音量はすでに100%です");

    setTracks(prev => prev === tracks ? next : resetAllTrackVolumes(prev), "separate");
    void Haptics.selectionAsync();
    showToast("全トラックの音量を100%にリセットしました", "success");
  }

  function handleToggleSelectedTrackFlag(flag: TrackToggleFlag) {
    const targetTrackIds = resolveTargetTrackIds(tracks, selection, selected?.track.id, selectedTrackId);
    if (!targetTrackIds) return showToast("トラックまたはクリップを選択してください");

    const result = toggleTracksFlag(tracks, targetTrackIds, flag);
    const { changedCount, skippedLockedCount, skippedUnsupportedCount, nextValue } = result;
    if (!changedCount) {
      if (skippedLockedCount && skippedUnsupportedCount) {
        showToast("ロック中のトラックと音声トラックは切り替えできません");
      } else if (skippedLockedCount) {
        showToast("ロック中のトラックは切り替えできません");
      } else if (skippedUnsupportedCount) {
        showToast("表示切替は動画トラックのみ対応しています");
      }
      return;
    }

    setTracks(prev => prev === tracks ? result.tracks : toggleTracksFlag(prev, targetTrackIds, flag).tracks, "separate");
    const prefix = changedCount > 1 ? `${changedCount}件の` : "";
    const messages = {
      isMuted: nextValue ? "トラックのミュートをオンにしました" : "トラックのミュートを解除しました",
      isSolo: nextValue ? "トラックのソロをオンにしました" : "トラックのソロを解除しました",
      isLocked: nextValue ? "トラックをロックしました" : "トラックのロックを解除しました",
      isHidden: nextValue ? "トラックを非表示にしました" : "トラックを表示しました",
    };
    showToast(`${prefix}${messages[flag]}`, "success");
  }

  function handleRippleDelete(targetMap?: TrackSelection) {
    const targets = targetMap ?? selection ?? (selected
      ? new Map([[selected.track.id, new Set([selected.clip.id])]]) : null);
    if (!targets?.size) return;
    const result = rippleDeleteClips(tracks, targets);
    if (!result.deletedCount) {
      if (result.skippedLockedCount) showToast("トラックがロックされています");
      return;
    }
    setTracks(prev => prev === tracks ? result.tracks : rippleDeleteClips(prev, targets).tracks, "separate");
    // The tracks effect prunes deleted IDs from multi-selection, retaining locked clips.
    if (selected && targets.get(selected.track.id)?.has(selected.clip.id) && !isTrackLocked(selected.track)) {
      selectClip(null, result.tracks, null);
    }
    showToast(`${result.deletedCount}件をリップル削除しました`, "success");
  }

  const resetSelection = useMemo<TrackSelection>(() => {
    if (selection) return selection;
    if (!selected || isTrackLocked(selected.track)) return new Map();
    return new Map([[selected.track.id, new Set([selected.clip.id])]]);
  }, [selection, selected]);
  const resettableCategories = useMemo(() => availableResetCategories(tracks, resetSelection), [tracks, resetSelection]);

  function handleOpenResetAttributes() {
    if (selection ? count > 0 && !editableSelectedTracks.length : isTrackLocked(selected?.track)) {
      return showToast("トラックがロックされています");
    }
    if (!resettableCategories.length) return showToast("リセットできる属性がありません");
    setResetOpen(true);
  }

  function handleDismissOrDeselect() {
    if (isFullscreenPreview) {
      setIsFullscreenPreview(false);
      return;
    }
    if (selection) {
      setSelection(null);
      return;
    }
    if (activePanel !== "none") {
      openPanel(activePanel);
      return;
    }
    if (selectedClipId !== null || selectedTrackId !== null) {
      selectClip(null, tracks, null);
    }
  }

  shortcutActions.current = project ? {
    copySelectedClips: isFullscreenPreview ? undefined : handleCopySelectedClips,
    cutSelectedClips: isFullscreenPreview ? undefined : handleCutSelectedClips,
    pasteClipsAtPlayhead: isFullscreenPreview ? undefined : handlePasteClipsAtPlayhead,
    copyClipAttributes: isFullscreenPreview ? undefined : handleCopyAttributes,
    pasteClipAttributes: isFullscreenPreview ? undefined : handleOpenPasteAttributes,
    resetClipAttributes: !isFullscreenPreview && (selection?.size || selected) ? handleOpenResetAttributes : undefined,
    resetClipTransform: !isFullscreenPreview && activeSelection?.size
      ? () => handleResetClipCategory("transform", "リセットする変形・反転・クロップはありません", "変形・クロップ") : undefined,
    resetClipCrop: isFullscreenPreview ? undefined : handleResetClipCrop,
    resetClipAudio: !isFullscreenPreview && activeSelection?.size
      ? () => handleResetClipCategory("audio", "リセットする音声属性はありません", "音声属性") : undefined,
    resetClipEffects: !isFullscreenPreview && activeSelection?.size
      ? () => handleResetClipCategory("effects", "リセットするエフェクト・合成はありません", "エフェクト・合成") : undefined,
    resetClipTransition: !isFullscreenPreview && activeSelection?.size
      ? () => handleResetClipCategory("transition", "リセットするトランジションはありません", "トランジション") : undefined,
    resetClipMasks: !isFullscreenPreview && activeSelection?.size
      ? () => handleResetClipCategory("mask", "リセットするマスクはありません", "マスク") : undefined,
    toggleFreezeFrame: handleToggleFreezeFrame,
    toggleClipFlipH: !isFullscreenPreview && activeSelection?.size ? () => handleToggleClipFlip("horizontal") : undefined,
    toggleClipFlipV: !isFullscreenPreview && activeSelection?.size ? () => handleToggleClipFlip("vertical") : undefined,
    toggleClipStabilize: !isFullscreenPreview && activeSelection?.size ? handleToggleClipStabilize : undefined,
    toggleClipReverse: !isFullscreenPreview && activeSelection?.size ? handleToggleClipReverse : undefined,
    resetClipSpeed: !isFullscreenPreview && activeSelection?.size ? handleResetClipSpeed : undefined,
    decreaseClipSpeed: !isFullscreenPreview && activeSelection?.size ? () => handleAdjustClipSpeed(-CLIP_SPEED_STEP) : undefined,
    increaseClipSpeed: !isFullscreenPreview && activeSelection?.size ? () => handleAdjustClipSpeed(CLIP_SPEED_STEP) : undefined,
    decreaseClipSpeedFine: !isFullscreenPreview && activeSelection?.size ? () => handleAdjustClipSpeed(-CLIP_SPEED_FINE_STEP) : undefined,
    increaseClipSpeedFine: !isFullscreenPreview && activeSelection?.size ? () => handleAdjustClipSpeed(CLIP_SPEED_FINE_STEP) : undefined,
    clearClipLabelColor: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(null),
    clearSelectedClipNotes: isFullscreenPreview ? undefined : handleClearSelectedClipNotes,
    setClipLabelColor1: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(0),
    setClipLabelColor2: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(1),
    setClipLabelColor3: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(2),
    setClipLabelColor4: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(3),
    setClipLabelColor5: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(4),
    setClipLabelColor6: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(5),
    setClipLabelColor7: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(6),
    setClipLabelColor8: isFullscreenPreview ? undefined : () => handleQuickSetClipLabelColor(7),
    unmuteAllTracks: handleUnmuteAllTracks,
    clearAllTrackSolo: handleClearAllTrackSolo,
    unlockAllTracks: handleUnlockAllTracks,
    showAllTracks: handleShowAllTracks,
    enableAllClips: isFullscreenPreview ? undefined : handleEnableAllClips,
    unmuteAllClips: isFullscreenPreview ? undefined : handleUnmuteAllClips,
    resetAllClipSpeeds: isFullscreenPreview ? undefined : handleResetAllClipSpeeds,
    clearAllClipLabelColors: isFullscreenPreview ? undefined : handleClearAllClipLabelColors,
    clearAllClipNotes: isFullscreenPreview ? undefined : handleClearAllClipNotes,
    clearAllClipKeyframes: isFullscreenPreview ? undefined : handleClearAllClipKeyframes,
    clearAllClipMasks: isFullscreenPreview ? undefined : handleClearAllClipMasks,
    clearAllClipEffects: isFullscreenPreview ? undefined : handleClearAllClipEffects,
    clearAllClipTransforms: isFullscreenPreview ? undefined : handleClearAllClipTransforms,
    clearAllClipAudioProcessing: isFullscreenPreview ? undefined : handleClearAllClipAudioProcessing,
    clearAllClipAttributes: isFullscreenPreview ? undefined : handleClearAllClipAttributes,
    addVideoTrack: isFullscreenPreview ? undefined : () => handleAddTrack("video"),
    addAudioTrack: isFullscreenPreview ? undefined : () => handleAddTrack("audio"),
    duplicateSelectedTrack: isFullscreenPreview ? undefined : handleDuplicateSelectedTrack,
    deleteSelectedTrack: isFullscreenPreview ? undefined : handleDeleteSelectedTrack,
    moveSelectedTrackUp: isFullscreenPreview ? undefined : () => handleMoveSelectedTrack("up"),
    moveSelectedTrackDown: isFullscreenPreview ? undefined : () => handleMoveSelectedTrack("down"),
    moveSelectedTrackToTop: isFullscreenPreview ? undefined : () => handleMoveSelectedTrackToEdge("top"),
    moveSelectedTrackToBottom: isFullscreenPreview ? undefined : () => handleMoveSelectedTrackToEdge("bottom"),
    cleanEmptyTracks: isFullscreenPreview ? undefined : handleCleanEmptyTracks,
    toggleSelectedTrackMute: isFullscreenPreview ? undefined : () => handleToggleSelectedTrackFlag("isMuted"),
    toggleSelectedTrackSolo: isFullscreenPreview ? undefined : () => handleToggleSelectedTrackFlag("isSolo"),
    panSelectedTrackLeft: isFullscreenPreview ? undefined : () => handleStepSelectedTrackPan("left"),
    panSelectedTrackRight: isFullscreenPreview ? undefined : () => handleStepSelectedTrackPan("right"),
    panSelectedTrackFineLeft: isFullscreenPreview ? undefined : () => handleStepSelectedTrackPan("left", TRACK_PAN_FINE_STEP),
    panSelectedTrackFineRight: isFullscreenPreview ? undefined : () => handleStepSelectedTrackPan("right", TRACK_PAN_FINE_STEP),
    resetSelectedTrackPan: isFullscreenPreview ? undefined : () => handleStepSelectedTrackPan("reset"),
    resetAllTrackPans: isFullscreenPreview ? undefined : handleResetAllTrackPans,
    resetAllTrackVolumes: isFullscreenPreview ? undefined : handleResetAllTrackVolumes,
    trackVolumeUp: isFullscreenPreview ? undefined : () => handleStepSelectedTrackVolume("up"),
    trackVolumeDown: isFullscreenPreview ? undefined : () => handleStepSelectedTrackVolume("down"),
    trackVolumeFineUp: isFullscreenPreview ? undefined : () => handleStepSelectedTrackVolume("up", TRACK_VOLUME_FINE_STEP),
    trackVolumeFineDown: isFullscreenPreview ? undefined : () => handleStepSelectedTrackVolume("down", TRACK_VOLUME_FINE_STEP),
    resetSelectedTrackMixer: isFullscreenPreview ? undefined : handleResetSelectedTrackMixer,
    resetAllTrackMixers: isFullscreenPreview ? undefined : handleResetAllTrackMixers,
    soloExclusiveSelectedTrack: isFullscreenPreview ? undefined : () => handleTrackMix("solo"),
    toggleMuteOtherTracks: isFullscreenPreview ? undefined : () => handleTrackMix("muteOthers"),
    toggleHideOtherTracks: isFullscreenPreview ? undefined : () => handleToggleHideOtherTracks(),
    toggleLockOtherTracks: isFullscreenPreview ? undefined : handleToggleLockOtherTracks,
    toggleSelectedTrackLock: isFullscreenPreview ? undefined : () => handleToggleSelectedTrackFlag("isLocked"),
    toggleSelectedTrackVisibility: isFullscreenPreview ? undefined : () => handleToggleSelectedTrackFlag("isHidden"),
    selectClipAtPlayhead: isFullscreenPreview ? undefined : handleSelectClipAtPlayhead,
    selectPrevClip: isFullscreenPreview ? undefined : () => handleSelectAdjacentClip("prev"),
    selectNextClip: isFullscreenPreview ? undefined : () => handleSelectAdjacentClip("next"),
    selectFirstClip: isFullscreenPreview ? undefined : () => handleSelectBoundaryClip("first"),
    selectLastClip: isFullscreenPreview ? undefined : () => handleSelectBoundaryClip("last"),
    selectPrevTrack: isFullscreenPreview ? undefined : () => handleSelectAdjacentTrack("prev"),
    selectNextTrack: isFullscreenPreview ? undefined : () => handleSelectAdjacentTrack("next"),
    selectFirstTrack: isFullscreenPreview ? undefined : () => handleSelectEdgeTrack("first"),
    selectLastTrack: isFullscreenPreview ? undefined : () => handleSelectEdgeTrack("last"),
    selectAllClips: handleSelectAllClips,
    selectActiveTrackClips: isFullscreenPreview ? undefined : handleSelectActiveTrackClips,
    invertClipSelection: isFullscreenPreview ? undefined : handleInvertSelection,
    selectSameLabelColorClips: isFullscreenPreview ? undefined : handleSelectSameLabelColorFromSelection,
    selectSameSourceClips: isFullscreenPreview ? undefined : handleSelectSameSourceClips,
    selectDisabledClips: isFullscreenPreview ? undefined : handleSelectDisabledClips,
    selectMutedClips: isFullscreenPreview ? undefined : handleSelectMutedClips,
    selectClipsWithTransitions: isFullscreenPreview ? undefined : handleSelectClipsWithTransitions,
    selectSpeedModifiedClips: isFullscreenPreview ? undefined : handleSelectSpeedModifiedClips,
    selectClipsWithKeyframes: isFullscreenPreview ? undefined : handleSelectClipsWithKeyframes,
    selectCompoundClips: isFullscreenPreview ? undefined : handleSelectCompoundClips,
    selectClipsWithEffects: isFullscreenPreview ? undefined : handleSelectClipsWithEffects,
    selectClipsWithMasks: isFullscreenPreview ? undefined : handleSelectClipsWithMasks,
    selectClipsWithAudioProcessing: isFullscreenPreview ? undefined : handleSelectClipsWithAudioProcessing,
    selectClipsWithNotes: isFullscreenPreview ? undefined : handleSelectClipsWithNotes,
    selectClipsWithTransform: isFullscreenPreview ? undefined : handleSelectClipsWithTransform,
    selectLabeledClips: isFullscreenPreview ? undefined : handleSelectLabeledClips,
    selectForwardFromPlayhead: handleSelectForwardFromPlayhead,
    selectBackwardFromPlayhead: isFullscreenPreview ? undefined : handleSelectBackwardFromPlayhead,
    selectClipsInWorkArea: isFullscreenPreview ? undefined : handleSelectClipsInWorkArea,
    applyDefaultTransitionAll: () => handleApplyTransitionToAll(),
    clearAllTransitions: isFullscreenPreview ? undefined : handleClearAllTransitions,
    toggleSelectedClipTransition: isFullscreenPreview ? undefined : handleToggleSelectedClipTransition,
    cycleSelectedClipTransitionType: isFullscreenPreview ? undefined : handleCycleSelectedClipTransitionType,
    cycleSelectedClipTransitionDuration: isFullscreenPreview ? undefined : handleCycleSelectedClipTransitionDuration,
    cycleSelectedClipBlendMode: isFullscreenPreview ? undefined : handleCycleSelectedClipBlendMode,
    toggleSelectedClipChromaKey: isFullscreenPreview ? undefined : handleToggleSelectedClipChromaKey,
    cycleSelectedClipChromaKeyColor: isFullscreenPreview ? undefined : handleCycleSelectedClipChromaKeyColor,
    cycleSelectedClipBlur: isFullscreenPreview ? undefined : handleCycleSelectedClipBlur,
    cycleSelectedClipBlurIntensity: isFullscreenPreview ? undefined : handleCycleSelectedClipBlurIntensity,
    toggleSelectedClipBlurTarget: isFullscreenPreview ? undefined : handleToggleSelectedClipBlurTarget,
    cycleSelectedClipNoiseReduction: isFullscreenPreview ? undefined : handleCycleSelectedClipNoiseReduction,
    cycleSelectedClipAudioFinishingPreset: isFullscreenPreview ? undefined : handleCycleSelectedClipAudioFinishingPreset,
    captureStillFrame: handleCaptureStillFrame,
    markIn: handleMarkIn, markOut: handleMarkOut,
    jumpWorkAreaIn: handleJumpWorkAreaIn, jumpWorkAreaOut: handleJumpWorkAreaOut,
    jumpWorkAreaMidpoint: handleJumpWorkAreaMidpoint,
    jumpSelectedClipStart: () => handleJumpSelectedClipEdge("start"),
    jumpSelectedClipEnd: () => handleJumpSelectedClipEdge("end"),
    jumpSelectedClipMidpoint: handleJumpSelectedClipMidpoint,
    clearWorkArea: handleClearWorkArea, toggleWorkAreaLoop: handleToggleWorkAreaLoop,
    playWorkAreaOrSelection: handlePlayWorkAreaOrSelection,
    markSelection: isFullscreenPreview ? undefined : handleMarkSelection,
    markBetweenMarkers: isFullscreenPreview ? undefined : handleMarkBetweenMarkers,
    markEntireTimeline: isFullscreenPreview ? undefined : handleMarkEntireTimeline,
    shiftWorkAreaBackward: isFullscreenPreview ? undefined : () => handleShiftWorkArea(-WORK_AREA_SHIFT_STEP_SEC),
    shiftWorkAreaForward: isFullscreenPreview ? undefined : () => handleShiftWorkArea(WORK_AREA_SHIFT_STEP_SEC),
    nudgeWorkAreaFrameBackward: isFullscreenPreview ? undefined : () => handleShiftWorkArea(-nudgeFrameStepSec),
    nudgeWorkAreaFrameForward: isFullscreenPreview ? undefined : () => handleShiftWorkArea(nudgeFrameStepSec),
    nudgeWorkAreaFiveFramesBackward: isFullscreenPreview ? undefined : () => handleShiftWorkArea(-5 * nudgeFrameStepSec),
    nudgeWorkAreaFiveFramesForward: isFullscreenPreview ? undefined : () => handleShiftWorkArea(5 * nudgeFrameStepSec),
    moveWorkAreaToPlayhead: isFullscreenPreview ? undefined : handleMoveWorkAreaToPlayhead,
    centerWorkAreaAtPlayhead: isFullscreenPreview ? undefined : handleCenterWorkAreaAtPlayhead,
    moveWorkAreaEndToPlayhead: isFullscreenPreview ? undefined : handleMoveWorkAreaEndToPlayhead,
    shuttleReverse: handleShuttleReverse, shuttleStop: handleShuttleStop, shuttleForward: handleShuttleForward,
    togglePlay, undo, redo, canUndo, canRedo,
    stepBackward: () => seekBy(-1),
    stepForward: () => seekBy(1),
    stepFrameBackward: () => seekBy(-1 / EDITOR_FPS),
    stepFrameForward: () => seekBy(1 / EDITOR_FPS),
    stepCoarseBackward: () => seekBy(-5),
    stepCoarseForward: () => seekBy(5),
    stepFiveFramesBackward: () => seekBy(-5 / EDITOR_FPS),
    stepFiveFramesForward: () => seekBy(5 / EDITOR_FPS),
    jumpPrevEditPoint: handleJumpPrevEditPoint,
    jumpNextEditPoint: handleJumpNextEditPoint,
    jumpPrevGap: () => handleJumpAdjacentGap("prev"),
    jumpNextGap: () => handleJumpAdjacentGap("next"),
    jumpPrevMarker: () => handleJumpMarker("prev"),
    jumpNextMarker: () => handleJumpMarker("next"),
    jumpPrevKeyframe: () => handleJumpKeyframe("prev"),
    jumpNextKeyframe: () => handleJumpKeyframe("next"),
    goToTimecode: () => setShowGoToTimecodeModal(true),
    jumpTimelineStart: handleJumpTimelineStart,
    jumpTimelineEnd: handleJumpTimelineEnd,
    moveClipTrackUp: selected ? () => handleMoveClipTrack("up") : undefined,
    moveClipTrackDown: selected ? () => handleMoveClipTrack("down") : undefined,
    moveClipToTopTrack: selected ? () => handleMoveClipToTrackEdge("top") : undefined,
    moveClipToBottomTrack: selected ? () => handleMoveClipToTrackEdge("bottom") : undefined,
    swapClipPrev: !isFullscreenPreview && selected ? () => handleSwapClip("prev") : undefined,
    swapClipNext: !isFullscreenPreview && selected ? () => handleSwapClip("next") : undefined,
    alignClipStartToPlayhead: selected ? () => handleAlignClipToPlayhead("start") : undefined,
    alignClipEndToPlayhead: selected ? () => handleAlignClipToPlayhead("end") : undefined,
    alignClipMidpointToPlayhead: selected ? () => handleAlignClipToPlayhead("center") : undefined,
    slipClipFrameBackward: isFullscreenPreview ? undefined : () => handleSlipClip(-nudgeFrameStepSec),
    slipClipFrameForward: isFullscreenPreview ? undefined : () => handleSlipClip(nudgeFrameStepSec),
    slipClipCoarseBackward: isFullscreenPreview ? undefined : () => handleSlipClip(-SLIP_STEP_SECONDS),
    slipClipCoarseForward: isFullscreenPreview ? undefined : () => handleSlipClip(SLIP_STEP_SECONDS),
    slideClipFrameBackward: isFullscreenPreview ? undefined : () => handleSlideClip(-nudgeFrameStepSec),
    slideClipFrameForward: isFullscreenPreview ? undefined : () => handleSlideClip(nudgeFrameStepSec),
    slideClipCoarseBackward: isFullscreenPreview ? undefined : () => handleSlideClip(-SLIDE_STEP_SECONDS),
    slideClipCoarseForward: isFullscreenPreview ? undefined : () => handleSlideClip(SLIDE_STEP_SECONDS),
    rollEditFrameBackward: isFullscreenPreview ? undefined : () => handleRollEdit(-nudgeFrameStepSec),
    rollEditFrameForward: isFullscreenPreview ? undefined : () => handleRollEdit(nudgeFrameStepSec),
    rollEditCoarseBackward: isFullscreenPreview ? undefined : () => handleRollEdit(-ROLL_STEP_SECONDS),
    rollEditCoarseForward: isFullscreenPreview ? undefined : () => handleRollEdit(ROLL_STEP_SECONDS),
    nudgeClipFrameBackward: selected ? () => handleNudgeClip(-nudgeFrameStepSec) : undefined,
    nudgeClipFrameForward: selected ? () => handleNudgeClip(nudgeFrameStepSec) : undefined,
    nudgeClipCoarseBackward: selected ? () => handleNudgeClip(-NUDGE_COARSE_SEC) : undefined,
    nudgeClipCoarseForward: selected ? () => handleNudgeClip(NUDGE_COARSE_SEC) : undefined,
    toggleClipMute: handleToggleClipMute,
    toggleClipDisabled: !isFullscreenPreview && selection?.size
      ? handleToggleSelectionDisabled : selected ? handleToggleClipDisabled : undefined,
    toggleClipAudioFade: !isFullscreenPreview && (selection?.size || selected) ? () => handleToggleAudioFade() : undefined,
    cycleSelectedClipAudioFadeDuration: isFullscreenPreview ? undefined : handleCycleSelectedClipAudioFadeDuration,
    toggleClipAutoDuck: !isFullscreenPreview && activeSelection?.size ? handleToggleClipAutoDuck : undefined,
    cycleSelectedClipAutoDuckAmount: isFullscreenPreview ? undefined : handleCycleSelectedClipAutoDuckAmount,
    nudgeClipVolumeUp: isFullscreenPreview ? undefined : () => handleAdjustClipVolume(CLIP_VOLUME_FINE_STEP),
    nudgeClipVolumeDown: isFullscreenPreview ? undefined : () => handleAdjustClipVolume(-CLIP_VOLUME_FINE_STEP),
    nudgeClipVolumeCoarseUp: isFullscreenPreview ? undefined : () => handleAdjustClipVolume(CLIP_VOLUME_COARSE_STEP),
    nudgeClipVolumeCoarseDown: isFullscreenPreview ? undefined : () => handleAdjustClipVolume(-CLIP_VOLUME_COARSE_STEP),
    nudgeClipVolumeMicroDown: isFullscreenPreview ? undefined : () => handleAdjustClipVolume(-CLIP_VOLUME_MICRO_STEP),
    nudgeClipVolumeMicroUp: isFullscreenPreview ? undefined : () => handleAdjustClipVolume(CLIP_VOLUME_MICRO_STEP),
    resetClipVolume: isFullscreenPreview ? undefined : handleResetClipVolume,
    duplicateSelected: !isFullscreenPreview && (selection?.size || selected) ? () => {
      if (selection?.size) {
        commitBatch(batchDuplicateClips, "複製");
      } else if (selected) {
        if (isTrackLocked(selected.track)) return showToast("トラックがロックされています");
        commitBatch(batchDuplicateClips, "複製", new Map([[selected.track.id, new Set([selected.clip.id])]]));
      }
    } : undefined,
    nestSelectedClips: isFullscreenPreview ? undefined : handleNestSelectedClips,
    unnestSelectedClip: isFullscreenPreview ? undefined : handleUnnestSelectedClip,
    splitAllAtPlayhead: handleSplitAllAtPlayhead,
    joinThroughEdit: isFullscreenPreview ? undefined : handleJoinThroughEdit,
    rippleTrimStart: () => handleRippleTrimToPlayhead("start"),
    rippleTrimEnd: () => handleRippleTrimToPlayhead("end"),
    trimStartToPlayhead: isFullscreenPreview ? undefined : () => handleTrimToPlayhead("start"),
    trimEndToPlayhead: isFullscreenPreview ? undefined : () => handleTrimToPlayhead("end"),
    extendClipStartToPlayhead: isFullscreenPreview ? undefined : () => handleExtendEditToPlayhead("start"),
    extendClipEndToPlayhead: isFullscreenPreview ? undefined : () => handleExtendEditToPlayhead("end"),
    splitAtPlayhead: selected && !isTrackLocked(selected.track) ? () => {
      const next = splitClipAtPlayhead(tracks, selected.track.id, selected.clip.id, currentPlaybackTime);
      if (next === tracks) return;
      setTracks(next, "separate");
      selectClip(null, next, null);
    } : undefined,
    addMarker: () => addMarker(true),
    deleteMarkerAtPlayhead: isFullscreenPreview ? undefined : handleDeleteMarkerAtPlayhead,
    deleteMarkersInWorkArea: isFullscreenPreview ? undefined : handleDeleteMarkersInWorkArea,
    deleteMarkersOutsideWorkArea: isFullscreenPreview ? undefined : handleDeleteMarkersOutsideWorkArea,
    addMarkersAtSelectedClips: isFullscreenPreview ? undefined : handleAddMarkersAtSelectedClips,
    addMarkersAtWorkArea: isFullscreenPreview ? undefined : handleAddMarkersAtWorkArea,
    clearAllMarkers: isFullscreenPreview ? undefined : handleClearAllMarkers,
    cycleMarkerColorAtPlayhead: isFullscreenPreview ? undefined : handleCycleMarkerColorAtPlayhead,
    nudgeMarkerFrameBackward: isFullscreenPreview ? undefined : () => handleNudgeMarkerAtPlayhead(-nudgeFrameStepSec),
    nudgeMarkerFrameForward: isFullscreenPreview ? undefined : () => handleNudgeMarkerAtPlayhead(nudgeFrameStepSec),
    nudgeMarkerCoarseBackward: isFullscreenPreview ? undefined : () => handleNudgeMarkerAtPlayhead(-NUDGE_COARSE_SEC),
    nudgeMarkerCoarseForward: isFullscreenPreview ? undefined : () => handleNudgeMarkerAtPlayhead(NUDGE_COARSE_SEC),
    addAdjustmentLayer: isFullscreenPreview ? undefined : handleAddAdjustmentLayer,
    toggleTransformKeyframeAtPlayhead: isFullscreenPreview ? undefined : handleToggleKeyframeAtPlayhead,
    toggleVolumeKeyframeAtPlayhead: isFullscreenPreview ? undefined : handleToggleVolumeKeyframeAtPlayhead,
    clearSelectedClipKeyframes: isFullscreenPreview ? undefined : handleClearSelectedClipKeyframes,
    deleteSelected: selected && !isTrackLocked(selected.track) ? () => {
      const target = new Map([[selected.track.id, new Set([selected.clip.id])]]);
      commitBatch(batchDeleteClips, "削除", target);
      selectClip(null, tracks, null);
    } : undefined,
    rippleDeleteSelected: !isFullscreenPreview && (selection?.size || selected) ? () => handleRippleDelete() : undefined,
    closeAllGaps: isFullscreenPreview ? undefined : handleCloseGaps,
    closeGapAtPlayhead: isFullscreenPreview ? undefined : handleCloseGapAtPlayhead,
    closeSelectedTrackGaps: isFullscreenPreview ? undefined : handleCloseSelectedTrackGaps,
    closeGapsInWorkArea: isFullscreenPreview ? undefined : handleCloseGapsInWorkArea,
    liftWorkArea: isFullscreenPreview ? undefined : handleLiftWorkArea,
    extractWorkArea: isFullscreenPreview ? undefined : handleExtractWorkArea,
    openTimelineIndex: () => setIndexOpen(true),
    openExport: goToExport,
    toggleTextPanel: isFullscreenPreview ? undefined : () => openPanel("text"),
    toggleFilterPanel: isFullscreenPreview ? undefined : () => openPanel("filter"),
    toggleSpeedPanel: isFullscreenPreview ? undefined : () => openPanel("speed"),
    toggleAudioToolsPanel: isFullscreenPreview ? undefined : () => openPanel("audio-tools"),
    toggleMarkersPanel: isFullscreenPreview ? undefined : () => openPanel("markers"),
    toggleAdjustmentPanel: isFullscreenPreview ? undefined : () => openPanel("adjustment"),
    toggleMusicPanel: isFullscreenPreview ? undefined : () => openPanel("music"),
    toggleTrimPanel: isFullscreenPreview ? undefined : () => openPanel("trim"),
    toggleFramePanel: isFullscreenPreview ? undefined : () => openPanel("frame"),
    toggleTemplatePanel: isFullscreenPreview ? undefined : () => openPanel("template"),
    cyclePreviewGuide: handleCycleGuideMode,
    cycleColorCompare: handleCycleColorCompare,
    cycleProjectFilter: handleCycleProjectFilter,
    resetProjectLook: handleResetProjectLook,
    toggleFullscreenPreview: () => setIsFullscreenPreview((prev) => !prev),
    zoomTimelineIn: isFullscreenPreview ? undefined : () => setZoomInTrigger(count => count + 1),
    zoomTimelineOut: isFullscreenPreview ? undefined : () => setZoomOutTrigger(count => count + 1),
    resetTimelineZoom: isFullscreenPreview ? undefined : () => setResetZoomTrigger(count => count + 1),
    zoomToSelection: isFullscreenPreview ? undefined : handleZoomToSelection,
    centerPlayhead: isFullscreenPreview ? undefined : () => setCenterPlayheadTrigger(count => count + 1),
    fitTimelineZoom: isFullscreenPreview ? undefined : () => setFitZoomTrigger(count => count + 1),
    zoomToWorkArea: isFullscreenPreview ? undefined : handleZoomToWorkArea,
    toggleSnap: isFullscreenPreview ? undefined : () => setToggleSnapTrigger(count => count + 1),
    dismissOrDeselect: isFullscreenPreview || selection || activePanel !== "none" || selectedClipId !== null || selectedTrackId !== null
      ? handleDismissOrDeselect : undefined,
    toggleShortcutsHelp: () => setShortcutsHelpOpen(open => !open),
  } : null;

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


  const resolvedClip = resolveSelectedClip(tracks, selectedClipId, selectedTrackId);
  const handleUpdateClipMeta = (patch: ClipMetaPatch) => {
    if (!resolvedClip) return;
    setTracks(prev => updateClipMeta(prev, resolvedClip.clip.id, patch, resolvedClip.track.id), "separate");
  };
  const clipTrack = resolvedClip?.track;
  const maskClip = resolvedClip?.clip;
  const selectedTracks = selection ? tracks.filter(track => selection.get(track.id)?.size) : [];
  const count = selectedTracks.reduce((sum, track) => sum + (selection?.get(track.id)?.size ?? 0), 0);
  // Video supports every category. The paste helper filters unsupported fields per destination.
  const editableSelectedTracks = filterEditableTracks(selectedTracks);
  const editableSelectionCount = selection
    ? editableSelectedTracks.reduce((sum, track) => sum + (selection.get(track.id)?.size ?? 0), 0)
    : undefined;
  const pasteTrack = selection
    ? editableSelectedTracks.find(track => track.type === "video") ?? editableSelectedTracks[0]
    : isTrackLocked(clipTrack) ? undefined : clipTrack;

  function handleCopyAttributes() {
    let sourceClip = selected?.clip;
    if (selection?.size) {
      if (count > 1) return showToast("属性コピーは1件のクリップを選択してください");
      const track = selectedTracks[0];
      const ids = track && selection.get(track.id);
      sourceClip = track?.clips.find(clip => ids?.has(clip.id));
    }
    if (!sourceClip) return showToast("クリップを選択してください");

    const copied = copyClipAttributes(sourceClip);
    if (!availableAttributeCategories(copied).length) return showToast("コピーできる属性がありません");
    setCopiedAttributes(copied);
    showToast("クリップの属性をコピーしました");
  }

  function handleOpenPasteAttributes() {
    if (!copiedAttributes) return showToast("先に属性をコピーしてください");
    if (!selection?.size && !selected) return showToast("クリップを選択してください");
    if (!pasteTrack) return showToast("トラックがロックされています");
    if (!availableAttributeCategories(copiedAttributes).some(category => supportsAttribute(pasteTrack.type, category))) {
      return showToast("このトラックにペーストできる属性がありません");
    }
    setPasteOpen(true);
  }

  function commitBatch(edit: Parameters<typeof applyTrackSelection>[2], action: string, selectionOverride = selection) {
    if (!selectionOverride) return;
    commitSelection(rows => ({ ...applyTrackSelection(rows, selectionOverride, edit), action }));
  }
  function handleToggleSelectionDisabled() {
    if (!selection) return;
    commitSelection(rows => {
      const result = batchToggleTrackSelectionDisabled(rows, selection);
      return { ...result, action: result.disabled ? "無効化" : "有効化" };
    });
  }
  function commitSelection(apply: (rows: TimelineTrack[]) => { tracks: TimelineTrack[]; count: number; action: string }) {
    const result = apply(tracks);
    if (!result.count) {
      showToast("変更できるクリップがありません");
      return;
    }
    // A discrete command must not coalesce with adjacent edits or rapid repeat taps.
    setTracks(prev => prev === tracks ? result.tracks : apply(prev).tracks, "separate");
    showToast(`${result.count}件のクリップを${result.action}しました`, "success");
  }
  const attributeFeedback = (
    <>
      <View accessibilityLiveRegion="polite" pointerEvents="box-none" style={{ position: "absolute", top: 0, left: 0, right: 0, zIndex: 9999 }}>
        <FeedbackToast message={message} onDismiss={dismissToast} />
      </View>
      {resetOpen && (
        <ResetAttributesModal
          colors={colors}
          availableCategories={resettableCategories}
          selectionCount={editableSelectionCount}
          targetLabel={selected?.clip.name}
          onCancel={() => setResetOpen(false)}
          onApply={categories => {
            setResetOpen(false);
            commitBatch((rows, ids) => resetAttributesOnTracks(rows, ids, categories), "属性リセット", resetSelection);
          }}
        />
      )}
      {pasteOpen && copiedAttributes && pasteTrack && (
        <PasteAttributesModal
          colors={colors}
          copied={copiedAttributes}
          track={pasteTrack}
          selectionCount={editableSelectionCount}
          onCancel={() => setPasteOpen(false)}
          onApply={(categories, others) => {
            setPasteOpen(false);
            if (selection) {
              commitBatch((rows, ids) => pasteAttributesToTracks(rows, ids, copiedAttributes, categories), "属性変更");
              return;
            }
            if (!clipTrack || !maskClip || isTrackLocked(clipTrack)) return;
            const ids = others ? clipTrack.clips.filter((clip) => clip.id !== maskClip.id).map((clip) => clip.id) : [maskClip.id];
            commitBatch((rows, selectedIds) => pasteAttributesToTracks(rows, selectedIds, copiedAttributes, categories),
              "属性変更", new Map([[clipTrack.id, new Set(ids)]]));
          }}
        />
      )}
    </>
  );
  const clipTimeSec = maskClip && Number.isFinite(currentPlaybackTime)
    ? Math.max(0, Math.min(currentPlaybackTime, clipEndTime(maskClip)) - sanitizeClipTiming(maskClip).timelineOffset)
    : 0;
  const preview = (
    <EditorPreview
      colors={colors}
      aspectRatio={project.aspectRatio}
      guideMode={guideMode}
      onCycleGuideMode={handleCycleGuideMode}
      previewSize={previewSize}
      onLayout={onPreviewLayout}
      previewScale={previewScale}
      setPreviewScale={setPreviewScale}
      isLandscape={isLandscape}
      isFullscreenPreview={isFullscreenPreview}
      setIsFullscreenPreview={setIsFullscreenPreview}
      effectivePlayerState={effectivePlayerState}
      player={player}
      isPlaying={previewIsPlaying}
      togglePlay={togglePlay}
      nativePreviewSessionId={nativePreview ? realtime.controller?.sessionId ?? null : null}
      pausedImage={pausedImage}
      beforePausedImage={beforePausedImage}
      splitCompareKey={bypassedPreviewProject}
      colorAdjustments={compareMode === "before" ? undefined : colorAdj}
      selectedFilter={compareMode === "before" ? "original" : previewFilter?.id ?? "original"}
      filterIntensity={compareMode === "before" ? 0 : previewFilter?.intensity ?? 100}
      compareMode={compareMode}
      compareSplitRatio={compareSplitRatio}
      onChangeCompareMode={changeCompareMode}
      onChangeCompareSplitRatio={changeCompareSplitRatio}
      hasActiveLook={hasActiveLook}
      textOverlays={textOverlays}
      currentPlaybackTime={currentPlaybackTime}
      selectedTextId={selectedTextId}
      selectTextOverlay={selectTextOverlay}
      updateSelectedText={updateSelectedText}
      textInput={textInput}
      textColor={textColor}
      textSize={textSize}
      textPosition={textPosition}
      stickers={stickers}
      selectedStickerId={selectedStickerId}
      setSelectedStickerId={setSelectedStickerId}
      setStickers={setStickers}
      minHeight={isLandscape ? undefined : budget.previewMinHeight}
      maskOverlay={{
        masks: maskClip?.masks ?? [],
        timeSec: clipTimeSec,
        visible: activePanel === "mask",
        onMovePolyPoint: (maskId, pointIndex, pos) => {
          if (!maskClip?.masks) return;
          updateSelectedClip({ masks: applyDraggedMaskPoint(maskClip.masks, maskId, pointIndex, pos) });
        },
        onAddPolyPoint: (maskId, afterIndex) => {
          if (!maskClip?.masks || !canAddMaskPoint(maskClip.masks, maskId)) return;
          updateSelectedClip({ masks: maskClip.masks.map((mask) => (mask.id === maskId ? addMaskPoint(mask, afterIndex) : mask)) });
        },
        onPatchRectMask: (maskId, patch) => {
          if (!maskClip?.masks) return;
          const keyId = `mkf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          updateSelectedClip({
            masks: maskClip.masks.map((mask) => (mask.id === maskId ? patchMaskGeometry(mask, clipTimeSec, patch, keyId) : mask)),
          });
        },
      }}
    />
  );

  const header = (
    <>
      <GoToTimecodeModal
        visible={showGoToTimecodeModal}
        colors={colors}
        currentTime={currentPlaybackTime}
        maxDuration={timelineTotalDuration}
        onClose={() => setShowGoToTimecodeModal(false)}
        onJump={(sec) => {
          seekToTimelineTime(sec);
          setShowGoToTimecodeModal(false);
          showToast(`${formatSecondsAsTimecode(sec)} へ移動しました`, "success");
        }}
      />
      <ShortcutsHelpModal visible={shortcutsHelpOpen} onClose={() => setShortcutsHelpOpen(false)} />
      {!isFullscreenPreview && <EditorHeader
        onOpenShortcuts={() => setShortcutsHelpOpen(true)}
        onOpenIndex={() => setIndexOpen(true)}
        colors={colors}
        isLandscape={isLandscape}
        title={project.title}
        onBack={() => router.back()}
        undo={undo}
        redo={redo}
        canUndo={canUndo}
        canRedo={canRedo}
        goToExport={goToExport}
      />}
      {indexOpen && !statsOpen && (
        <TimelineIndexModal
          colors={colors}
          tracks={tracks}
          textOverlays={textOverlays}
          markers={markers}
          onClose={() => setIndexOpen(false)}
          onOpenProjectStats={() => {
            setIndexOpen(false);
            setStatsOpen(true);
          }}
          onSelectEntry={entry => {
            seekToTimelineTime(entry.time);
            if (entry.kind === "clip" && entry.trackId && entry.clipId) {
              setSelection(null);
              selectClip(entry.clipId, tracks, entry.trackId);
            }
          }}
        />
      )}
      {projectStats && (
        <ProjectStatsModal visible={statsOpen} onClose={() => setStatsOpen(false)} colors={colors} stats={projectStats} />
      )}
    </>
  );

  // The native preview steps ±1/30 s on the whole timeline itself, so the expo single-clip map
  // (null on multi-clip timelines) does not gate its buttons.
  const nativeDurationSec = "durationSec" in realtime.state ? realtime.state.durationSec : null;
  const frameStepBar = !isFullscreenPreview && (
    <FrameStepBar
      onPressTimecode={() => setShowGoToTimecodeModal(true)}
      timecode={transportMap ? formatTimecode(displayFrame(transportMap, currentPlaybackTime)) : null}
      reason={nativePreview ? null : timing.reason ?? (timeUnreadable ? "再生位置を取得できません" : shuttleRateRefused ? PREVIEW_RATE_REFUSED : null)}
      shuttleLabel={formatShuttleLabel(shuttleRate)}
      canStepBack={nativePreview ? currentPlaybackTime > 0 : !!transportMap && adjacentFrame(transportMap, currentPlaybackTime, -1) !== null}
      canStepForward={
        nativePreview
          ? nativeDurationSec === null || currentPlaybackTime < nativeDurationSec - 1 / REALTIME_PREVIEW_SETTINGS.fps
          : !!transportMap && adjacentFrame(transportMap, currentPlaybackTime, 1) !== null
      }
      onCaptureFrame={handleCaptureStillFrame}
      canCaptureFrame={!!pausedImage || !!previewSource || previewTracks.some(t => t.type === "video" && !t.isHidden && t.clips.length > 0)}
      isCapturingFrame={isCapturingFrame}
      onStep={stepFrame}
    />
  );

  const timeline = !isFullscreenPreview && (
    <MultiTrackTimeline
      onTrackMix={handleTrackMix}
      tracks={tracks}
      totalDuration={timelineTotalDuration}
      zoomInTrigger={zoomInTrigger}
      zoomOutTrigger={zoomOutTrigger}
      resetZoomTrigger={resetZoomTrigger}
      centerPlayheadTrigger={centerPlayheadTrigger}
      zoomToSelectionTrigger={zoomToSelectionTrigger}
      zoomToSelectionRange={zoomToSelectionRange}
      zoomToWorkAreaTrigger={zoomToWorkAreaTrigger}
      fitZoomTrigger={fitZoomTrigger}
      toggleSnapTrigger={toggleSnapTrigger}
      onSnapChange={enabled => showToast(enabled ? "スナップをオンにしました" : "スナップをオフにしました")}
      currentTime={currentPlaybackTime}
      workArea={normalizedWorkArea}
      onMarkIn={handleMarkIn}
      onMarkOut={handleMarkOut}
      onClearWorkArea={handleClearWorkArea}
      onLiftWorkArea={handleLiftWorkArea}
      onExtractWorkArea={handleExtractWorkArea}
      canSplitAllAtPlayhead={canSplitAll}
      onSplitAllAtPlayhead={handleSplitAllAtPlayhead}
      onRippleTrimStart={() => handleRippleTrimToPlayhead("start")}
      onRippleTrimEnd={() => handleRippleTrimToPlayhead("end")}
      editableGapCount={editableGapCount}
      onCloseGaps={handleCloseGaps}
      onToggleWorkAreaLoop={handleToggleWorkAreaLoop}
      onJumpPrevEditPoint={handleJumpPrevEditPoint}
      onJumpNextEditPoint={handleJumpNextEditPoint}
      canJumpPrevEditPoint={prevEditPoint !== null}
      canJumpNextEditPoint={nextEditPoint !== null}
      markers={markers}
      beatMarkers={beatMarkers}
      projectVideoUri={project.videoUri}
      onSlipCommit={commitSlip}
      onSlideCommit={commitSlide}
      onStartMultiSelect={() => {
        selectClip(null, tracks, null);
        setPasteOpen(false);
        setSelection(new Map());
      }}
      multiSelect={selection ? {
        count, selection,
        toggle: (trackId, clipId) => setSelection(previous => {
          if (!previous) return null;
          const next = new Map(previous);
          const ids = toggleClipSelection(next.get(trackId) ?? new Set(), clipId);
          if (ids.size) next.set(trackId, ids);
          else next.delete(trackId);
          return next;
        }),
        onDone: () => setSelection(null),
        onClear: () => setSelection(new Map()),
        onSelectForward: handleSelectForwardFromPlayhead,
        onInvertSelection: handleInvertSelection,
        onSetLabelColor: color => commitBatch((rows, ids) => batchSetClipLabelColor(rows, ids, color),
          color ? "色ラベル変更" : "色ラベル解除"),
        onDuplicate: () => commitBatch(batchDuplicateClips, "複製"),
        onToggleDisabled: handleToggleSelectionDisabled,
        onDelete: ripple => ripple ? handleRippleDelete(selection) : commitBatch(batchDeleteClips, "削除"),
        onRippleDelete: () => handleRippleDelete(selection),
        onShift: delta => commitBatch((rows, ids) => batchShiftClips(rows, ids, delta), "移動"),
        onMute: () => commitBatch((rows, ids) => batchSetClipVolume(rows, ids, 0), "ミュート"),
        onToggleAudioFade: () => handleToggleAudioFade(),
        onResetAttributes: handleOpenResetAttributes,
        onPaste: copiedAttributes && pasteTrack ? handleOpenPasteAttributes : undefined,
      } : undefined}
      onNestCommit={commitNest}
      onUnnestCommit={commitUnnest}
      onTracksChange={setTracks}
      onClipSelect={(trackId, clipId) => selectClip(clipId || null, tracks, trackId || null)}
      selectedClipId={selectedClipId}
      activeTrackId={resolveActiveTrackId(tracks, selected?.track.id, selectedTrackId)}
      isLandscape={isLandscape}
      textOverlays={textOverlays}
      onTextOverlaysChange={setTextOverlays}
      onTextOverlaySelect={setSelectedTextId}
      selectedTextId={selectedTextId}
      onSeek={seekToTimelineTime}
    />
  );

  const applyColorPreset = (preset: CustomColorPreset) => {
    const { colorAdjustments, filterId, filterIntensity: intensity = 100 } = preset;
    const isCustomLut = isCustomLutFilterId(filterId);
    const customLut = isCustomLut && filterId && preset.customLutData
      ? { id: filterId, name: preset.customLutName ?? "Custom LUT", customLutData: preset.customLutData }
      : undefined;
    // A custom LUT id without its data cannot be rendered, so it falls back to "original".
    const filter = customLut ?? FILTERS.find(({ id }) => id === (isCustomLut ? "original" : filterId));
    setColorAdj(colorAdjustments);
    if (filter) {
      setSelectedFilter(filter.id);
      setFilterIntensity(intensity);
      setSelectedCustomLutData(customLut?.customLutData);
      setCustomLutName(customLut?.name);
    }
    dispatch({
      type: "SYNC_CURRENT_PROJECT",
      payload: {
        colorAdjustments,
        ...(filter && {
          filter: filter.id === "original" ? null : {
            id: filter.id, name: filter.name, intensity,
            ...(customLut && { customLutData: customLut.customLutData }),
          },
        }),
      },
    });
  };

  const toolPanel = !isFullscreenPreview && renderEditorToolPanel({
    activePanel, isLandscape, colors, applyChanges, tracks, setTracks, selectedClipId, selectedTrackId,
    project, trackingRevision: captionRevision, onSeek: seekToTimelineTime,
    currentPlaybackTime, trimStart, trimEnd, formatTime, updateSelectedClip,
    onUpdateClipMeta: handleUpdateClipMeta,
    onSelectSameLabelColor: handleSelectSameLabelColor,
    trackMove, currentTrackLabel: selected?.track.label, onMoveClipTrack: selected ? handleMoveClipTrack : undefined,
    onAlignClipToPlayhead: selected ? handleAlignClipToPlayhead : undefined,
    swapAvailability, onSwapClip: selected ? handleSwapClip : undefined,
    nudgeFrameStepSec, onNudgeClip: selected ? handleNudgeClip : undefined,
    onToggleClipMute: selected ? handleToggleClipMute : undefined,
    onToggleClipDisabled: selected ? handleToggleClipDisabled : undefined,
    attributes: {
      copy: handleCopyAttributes,
      reset: handleOpenResetAttributes,
      paste: copiedAttributes && pasteTrack ? handleOpenPasteAttributes : undefined,
    },
    filter: {
      selectedFilter, setSelectedFilter, filterIntensity, setFilterIntensity,
      selectedCustomLutData, setSelectedCustomLutData, customLutName, setCustomLutName,
    },
    text: {
      textOverlays, setTextOverlays, selectedTextId, setSelectedTextId, selectedOverlay,
      textInput, setTextInput, textColor, setTextColor, textSize, setTextSize, setTextPosition,
      projectTitle: project.title, projectDuration: timelineTotalDuration, addTextOverlay, updateSelectedText, deleteSelectedText,
      onImportCaptions: importCaptions, onTranscribeCaptions: transcribeCaptions,
      onCutCaptions: cutCaptions, onSeekToTime: seekToTimelineTime,
    },
    bgm: { selectedBgmCategory, setSelectedBgmCategory, selectedBgm, setSelectedBgm },
    frame: { frameLayout, setFrameLayout, frameSlots, addFrameSlot, removeFrameSlot },
    transition: {
      transitionDuration, setSelectedTransition, setTransitionDuration, applyTransitionToSelectedClip,
      batchType, activeTransitionCount, onApplyToAll: handleApplyTransitionToAll, onClearAll: handleClearAllTransitions,
    },
    keyframe: { activeKeyframeProperty, setActiveKeyframeProperty, keyframeEasing, setKeyframeEasing, keyframeBezier, setKeyframeBezier, addKeyframe, removeKeyframe, updateClipKeyframes },
    effects: { effects, setEffects, toggleEffect, updateEffectIntensity },
    color: {
      colorAdj, setColorAdj, updateColorAdj, filterId: selectedFilter, filterIntensity, customLutData: selectedCustomLutData, customLutName, onApplyPreset: applyColorPreset,
      compareMode, compareSplitRatio, onChangeCompareMode: changeCompareMode,
      onChangeCompareSplitRatio: changeCompareSplitRatio, hasActiveLook,
    },
    adjustment: {
      layers: adjustmentLayers ?? EMPTY_ADJUSTMENT_LAYERS,
      totalDuration: timelineTotalDuration,
      onAdd: addAdjustment,
      onToggle: (id) => commitAdjustment((layers) => toggleAdjustmentLayerVisibility(layers, id)),
      onRemove: (id) => commitAdjustment((layers) => removeAdjustmentLayer(layers, id)),
      onUpdate: editAdjustment,
    },
    sticker: { stickers, setStickers, selectedStickerId, setSelectedStickerId, addSticker },
    audio: {
      revision: `${state.openRevision}:${state.historyRevision}`,
      beatMarkers, setBeatMarkers, voiceStatus, audioError, onToggleVoiceOver: toggleVoiceOver,
      onExtractAudio: extractProjectAudio, beatSource, silenceSource, onCutSilence: cutSilence,
      onAddDetectedBeats: addDetectedBeats, onSplitSelectedClipAtBeats: splitSelectedClipAtBeats,
    },
    markers: {
      markers, setMarkers, onAddMarker: () => addMarker(false), markerColor, setMarkerColor, markerLabel, setMarkerLabel,
      workArea: normalizedWorkArea,
    },
    loudness: { loudnessTarget, setLoudnessTarget },
    template: { onApplyTemplate: applyTemplate, revision: `${state.openRevision}:${state.historyRevision}` },
  });

  const panel = <MaskClipTime.Provider value={clipTimeSec}>{toolPanel}</MaskClipTime.Provider>;

  const toolbar = !isFullscreenPreview && (
    <EditorToolbar
      colors={colors}
      isLandscape={isLandscape}
      expandedGroup={expandedGroup}
      setExpandedGroup={setExpandedGroup}
      activePanel={activePanel}
      openPanel={openPanel}
    />
  );

  if (isLandscape) {
    return (
      <ScreenContainer containerClassName="bg-background" edges={["left", "right"]}>
        <View style={styles.editorContainer}>
          {header}
          {attributeFeedback}
          <MissingMediaBanner missing={missingMedia} onRelink={relinkMissingMedia} hidden={isFullscreenPreview} />
          <View style={[styles.landscapeBody, isFullscreenPreview && { flex: 1 }]}>
            <View style={styles.landscapeVideoArea}>
              {preview}
              {frameStepBar}
              {timeline}
            </View>
            {!isFullscreenPreview && (
              activePanel !== "none" ? (
                <ScrollView
                  style={[
                    styles.landscapePanelArea,
                    { backgroundColor: colors.surface, borderLeftColor: colors.border },
                  ]}
                  showsVerticalScrollIndicator={false}
                >
                  <View style={[
                    styles.panelContent,
                    (activePanel === "adjustment" || activePanel === "audio-tools" || activePanel === "template") && { height: 248 },
                  ]}>
                    {panel}
                  </View>
                  {toolbar}
                </ScrollView>
              ) : (
                toolbar
              )
            )}
          </View>
        </View>
      </ScreenContainer>
    );
  }

  return (
    <ScreenContainer containerClassName="bg-background" edges={["top", "bottom", "left", "right"]}>
      <View style={styles.editorContainer}>
        {header}
        {attributeFeedback}
        <MissingMediaBanner missing={missingMedia} onRelink={relinkMissingMedia} hidden={isFullscreenPreview} />
        {preview}
        {!isFullscreenPreview && (
          <>
            {/* Capped so the preview keeps its minimum height; scrolls when the clip bar and panel are both open. */}
            <ScrollView
              style={{ flexGrow: 0, flexShrink: 1, maxHeight: budget.timelineMaxHeight + (hasClipBar ? PORTRAIT_LAYOUT_DEFAULTS.clipBarHeight : 0) }}
              showsVerticalScrollIndicator={false}
              nestedScrollEnabled
            >
              {frameStepBar}
              {timeline}
            </ScrollView>
            <Animated.View style={panelAnimStyle}>
              <View style={[styles.panelContent, { backgroundColor: colors.surface }]}>{panel}</View>
            </Animated.View>
            {toolbar}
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
