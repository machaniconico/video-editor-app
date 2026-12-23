import React, { useState, useCallback, useRef, useEffect, useMemo } from "react";
import {
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
  Platform,
  Alert,
  AppState,
  Dimensions,
  PixelRatio,
  GestureResponderEvent,
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  NativeTouchEvent,
} from "react-native";
import * as Haptics from "expo-haptics";
import Svg, { Line as SvgLine, Polygon as SvgPolygon } from "react-native-svg";
import { launchImageLibraryAsync } from "expo-image-picker";
import { IconSymbol } from "@/components/ui/icon-symbol";
import { MultiSelectBar, type MultiSelectBarProps } from "@/components/editor/multi-select-bar";
import type { TrackSelection } from "@/lib/multi-select";
import { blendOver, readableAccentOn, readableTextOn } from "@/lib/editor-layout";
import { resolveClipDisplayColor, sanitizeClipLabelColor } from "@/lib/clip-meta";
import { useColors } from "@/hooks/use-colors";
import { compoundSpeedRange, isCompoundClip, nestClips, nestRangeIds, nestRejectionMessage, unnestClip } from "@/lib/compound-clips";
import { pickedVideoDuration } from "@/lib/media-duration";
import {
  TimelineTrack,
  TimelineClip,
  TrackType,
  TextOverlay,
  TimelineMarker,
  TimelineWorkArea,
  BeatMarker,
  getNextTrackColor,
  TRANSITION_PRESETS,
} from "@/lib/editor-context";
import { extractBeatSnapAnchors } from "@/lib/beat-sync";
import {
  MIN_WORK_AREA_SPAN, formatTimelineTime as formatTime, formatWorkAreaDuration, formatWorkAreaLabel, workAreaSnapTimes,
} from "@/lib/work-area";
import { describeFlag, layoutRulerMarkers, markerSnapTimes, summaryTicks, MARKER_FLAG_WIDTH } from "@/lib/timeline-markers";
import { loadAudioWaveform, getWaveformBars, type AudioWaveform } from "@/lib/audio-waveform";
import { collectSnapAnchors, snapClipGesture, type SnapPatch } from "@/lib/timeline-snap";
import {
  KEYFRAME_MARKER_COLORS,
  classifyClipKeyframes,
  computeClipFadeFractions,
  computeDraggedFadeDuration,
  computeFadeHandlePositions,
  fadeDragCommitPatch,
  fadeOwnerTouchX,
  isFadeOwnerLifted,
  type KeyframeMarkerInput,
} from "@/lib/timeline-clip-indicators";
import { ownedTouchStep, trimGestureAction, type GestureTouchEvent, type TrimGesturePhase } from "@/lib/timeline-trim-gesture";
import {
  applyRippleTrim,
  beginRippleTrim,
  computeRippleTrim,
  isRippleTrimCurrent,
  type RippleTrimBlock,
  type RippleTrimMode,
  type RippleTrimPatches,
  type RippleTrimSession,
} from "@/lib/timeline-ripple";
import {
  applyRoll,
  collectRollAnchors,
  isRollPairCurrent,
  projectRoll,
  resolveRollPair,
  type RollHandle,
  type RollPair,
  type RollProjection,
  ROLL_REJECTION_MESSAGES,
} from "@/lib/timeline-roll";
import {
  SLIP_BLOCK_MESSAGES,
  SLIP_STEP_SECONDS,
  applySlip,
  captureSlip,
  getSlipBlockReason,
  isSlipCurrent,
  resolveSelectedClip,
  slipDeltaFromDrag,
  slipRange,
  type SlipCommand,
  type SlipSnapshot,
} from "@/lib/timeline-slip";
import {
  SLIDE_BLOCK_MESSAGES,
  applySlide,
  beginSlide,
  collectSlideAnchors,
  isSlideCurrent,
  projectSlide,
  type SlideBlockReason,
  type SlideCommand,
  type SlidePatches,
  type SlideSession,
} from "@/lib/timeline-slide";
import { getTrackMixQuickState } from "@/lib/track-quick-toggle";
import { TrackSettingsModal } from "@/components/editor/track-settings-modal";
import { clearAllTrackSolo, getTrackAudioResetStatus, unmuteAllTracks } from "@/lib/track-audio-reset";
import { getTrackVisibilityStatus, showAllTracks } from "@/lib/track-visibility";
import { countRemovableEmptyTracks, duplicateTrack, removeEmptyTracks } from "@/lib/track-manage";
import { defaultTrackLabel, getTrackReorderInfo, moveTrack, trackSection, updateTrackMeta } from "@/lib/track-meta";
import { isClipDisabled } from "@/lib/clip-disable";
import { isEditableWorkArea } from "@/lib/work-area-edit";
import { countLockedTracks, isTrackLocked, toggleTrackLock, unlockAllTracks } from "@/lib/track-lock";
import { clipEndTime, clipSpeed, computeDraggedPlayheadTime, safeTimelineDuration, sanitizeClipTiming, splitSourceTime, splitClipAtPlayhead } from "@/lib/timeline-seek";
import {
  TIMELINE_LEADING,
  TIMELINE_ZOOM_BASE_WIDTH,
  TIMELINE_ZOOM_DEFAULT,
  TIMELINE_ZOOM_MAX,
  TIMELINE_ZOOM_MIN,
  clampMoveOffset,
  drawableTrimRoom,
  computeCenterPlayheadScrollX,
  computeZoomToRange,
  fitSecondsPerScreen,
  maxContentWidth,
  rulerMarkTimes,
  snapStaysDrawable,
  timelineExtent,
  timelineSpan,
  type TimelineSpan,
} from "@/lib/timeline-ruler";

interface MultiTrackTimelineProps {
  onTrackMix?: (action: "solo" | "muteOthers", trackId: string) => void;
  onStartMultiSelect?: () => void;
  multiSelect?: MultiSelectBarProps & {
    selection: TrackSelection;
    toggle: (trackId: string, clipId: string) => void;
  };
  tracks: TimelineTrack[];
  totalDuration: number;
  onTracksChange: (tracks: TimelineTrack[], history?: "separate") => void;
  onClipSelect?: (trackId: string, clipId: string) => void;
  selectedClipId?: string | null;
  activeTrackId?: string | null;
  isLandscape?: boolean;
  zoomInTrigger?: number;
  zoomOutTrigger?: number;
  resetZoomTrigger?: number;
  centerPlayheadTrigger?: number;
  fitZoomTrigger?: number;
  zoomToSelectionTrigger?: number;
  zoomToSelectionRange?: { startTime: number; endTime: number } | null;
  zoomToWorkAreaTrigger?: number;
  toggleSnapTrigger?: number;
  onSnapChange?: (enabled: boolean) => void;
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
  workArea?: TimelineWorkArea;
  onMarkIn?: () => void;
  onMarkOut?: () => void;
  onClearWorkArea?: () => void;
  onLiftWorkArea?: () => void;
  onExtractWorkArea?: () => void;
  canSplitAllAtPlayhead?: boolean;
  onSplitAllAtPlayhead?: () => void;
  onRippleTrimStart?: () => void;
  onRippleTrimEnd?: () => void;
  editableGapCount?: number;
  onCloseGaps?: () => void;
  onToggleWorkAreaLoop?: () => void;
  onJumpPrevEditPoint?: () => void;
  onJumpNextEditPoint?: () => void;
  canJumpPrevEditPoint?: boolean;
  canJumpNextEditPoint?: boolean;
  /** Timeline markers for ruler navigation and clip snapping */
  markers?: TimelineMarker[];
  /** Beat markers shown as subtle ticks on the ruler and used for snapping */
  beatMarkers?: BeatMarker[];
  /** Video source used when no video track has clips (decides which audio is linked) */
  projectVideoUri?: string;
  /** Commits a slip against the latest tracks; falls back to onTracksChange */
  onSlipCommit?: (command: SlipCommand) => void;
  /** Commits a slide against the latest tracks; falls back to onTracksChange */
  onSlideCommit?: (command: SlideCommand) => void;
  onNestCommit?: (trackId: string, clipIds: string[], id: string) => void;
  onUnnestCommit?: (trackId: string, clipId: string) => void;
}

// Zoom: continuous seconds-per-screen (not discrete levels)
const ZOOM_PRESETS = [5, 10, 20, TIMELINE_ZOOM_DEFAULT, 60, 120, TIMELINE_ZOOM_MAX];
const FIT_ZOOM_LABEL = "タイムライン全体を表示";
const TRACK_ROW_HEIGHT = 54;
const HANDLE_HIT_SLOP = 20; // extra touch area for handles
const LONG_PRESS_DELAY = 350;
const PLAYHEAD_COLOR = "#FFD60A"; // Yellow playhead
const RIPPLE_NOTICE_MS = 2500;
const RIPPLE_BLOCK_MESSAGES: Record<RippleTrimBlock, string> = {
  overlap: "クリップが重なっているためリップルできません",
  invalid: "クリップ情報が不正なためリップルできません",
  unsupported: "速度ランプが設定されたクリップはリップルトリムできません",
};
const RIPPLE_STALE_MESSAGE = "タイムラインが変わったためリップルを中止しました";
const ROLL_STALE_MESSAGE = "ロールを取り消しました: クリップが変更されました";
const SLIDE_STALE_MESSAGE = "タイムラインが変わったためスライドを中止しました";
const MULTI_TOUCH_CANCEL_MESSAGE = "2本目の指が触れたためトリムを取り消しました";
// In slip and slide modes the trim handles stay visible (dimmed) but take no input
const DISABLED_TRIM_HANDLE_PROPS = {
  pointerEvents: "none",
  accessible: false,
  focusable: false,
  tabIndex: -1,
  onPointerDown: undefined,
  accessibilityElementsHidden: true,
  importantForAccessibility: "no-hide-descendants",
} as const;
// Pointer travel before a press on a clip body counts as a trim drag
const BODY_TRIM_DRAG_THRESHOLD = 8;
// Vertical touch pans still scroll; sideways ones reach the trim drag
const WEB_BODY_TRIM_STYLE = { touchAction: "pan-y", userSelect: "none", cursor: "ew-resize" };
const TRACKS_MAX_HEIGHT = 290;
const MARKER_ROW_HEIGHT = 46;
const MARKER_LANE_PADDING = 2;
const MARKER_TICK_STRIP_HEIGHT = 5; // exact times of summarized markers, below the flags
const BEAT_RULER_COLOR = "#F59E0B";
const BEAT_RULER_MAX_MARKERS = 200; // cap node count for dense beat grids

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

type ScrollListener = (x: number) => void;

/**
 * Ruler marks near the scroll viewport only. Follows the horizontal scroll position through a
 * subscription, so scrolling re-renders the marks and not the whole timeline.
 */
const RulerMarks = React.memo(function RulerMarks({
  subscribeScroll,
  viewportWidth,
  contentWidth,
  pixelsPerSecond,
  interval,
  maxTime,
  lineColor,
  textColor,
}: {
  subscribeScroll: (listener: ScrollListener) => () => void;
  viewportWidth: number;
  contentWidth: number;
  pixelsPerSecond: number;
  interval: number;
  maxTime: number;
  lineColor: string;
  textColor: string;
}) {
  const [scrollX, setScrollX] = useState(0);
  useEffect(() => subscribeScroll(setScrollX), [subscribeScroll]);

  const times = rulerMarkTimes({ scrollX, viewportWidth, contentWidth, pixelsPerSecond, interval, maxTime });
  return (
    <>
      {times.map((t) => (
        // Hidden from screen readers: a list of tick labels is noise, the position is read from
        // the timecode above the timeline.
        <View
          key={t}
          style={[st.rulerMark, { left: TIMELINE_LEADING + t * pixelsPerSecond }]}
          aria-hidden
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <View style={[st.rulerLine, { backgroundColor: lineColor }]} />
          <Text style={[st.rulerText, { color: textColor }]}>{formatTime(t)}</Text>
        </View>
      ))}
    </>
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

// Ripple trim keeps its own gesture state so the ordinary drag paths never see it
interface RippleGesture {
  session: RippleTrimSession;
  /** Web pointerId / native touch identifier that started the gesture, as a string */
  pointerId: string;
  startX: number;
  /** Pointer position of the latest move; a release without a position commits here */
  lastX: number;
  /** Latest previewed updates; the release commits exactly these */
  patches: RippleTrimPatches | null;
  /** Removes the window listeners (web) */
  detach: () => void;
}

/** A roll in progress. Everything here is frozen at gesture start except `projection`. */
interface RollSession {
  pair: RollPair;
  pointerId: string;
  startX: number;
  /** Pointer position of the latest move; a release without a position commits here */
  lastX: number;
  pixelsPerSecond: number;
  /** null when snapping is off */
  anchors: number[] | null;
  projection: RollProjection | null;
  detach: () => void;
}

type SlideBodyTrim =
  | { mode: "slide"; session: SlideSession; anchors: number[] | null }
  | { mode: "slide-blocked"; reason: SlideBlockReason };

type BodyTrim = SlideBodyTrim | { mode: "slip"; snapshot: SlipSnapshot | null };

interface BodyTrimGesture {
  /** Pointer id (web) or touch identifier (native) that owns the gesture */
  ownerId: string;
  trackId: string;
  clipId: string;
  edit: BodyTrim;
  startX: number;
  startY: number;
  /** Zoom frozen at gesture start */
  pixelsPerSecond: number;
  dragging: boolean;
  removeListeners?: () => void;
}

const slipCommandAt = (gesture: BodyTrimGesture, snapshot: SlipSnapshot, x: number): SlipCommand => ({
  snapshot,
  sourceDelta: slipDeltaFromDrag(x - gesture.startX, gesture.pixelsPerSecond, snapshot.speed),
});

/** What a trim handle / clip body drag does. Exactly one mode is active; snapping is independent. */
type TrimMode = "normal" | "ripple" | "roll" | "slip" | "slide";

const TRIM_MODE_OPTIONS: { mode: TrimMode; label: string; a11yLabel: string; hint: string }[] = [
  { mode: "normal", label: "通常", a11yLabel: "通常トリム", hint: "クリップの端だけを動かします。後ろのクリップは動きません" },
  { mode: "ripple", label: "リップル", a11yLabel: "リップルトリム", hint: "端を動かし、同じトラックの後ろのクリップを詰めたり押し出したりします" },
  { mode: "roll", label: "ロール", a11yLabel: "ロールトリム", hint: "隣り合う2つのクリップの境界を動かします。全体の長さは変わりません" },
  { mode: "slip", label: "スリップ", a11yLabel: "スリップ編集", hint: "クリップを横にドラッグして、位置と長さはそのままで使う素材範囲をずらします" },
  { mode: "slide", label: "スライド", a11yLabel: "スライド編集", hint: "クリップを横に動かし、隣接クリップの端を調整します" },
];

/** Native: a second finger on the timeline cancels an in-progress ripple / roll / slip. */
const hasExtraTouch = (evt: GestureResponderEvent) => (evt.nativeEvent.touches?.length ?? 0) > 1;

// Clipboard for cut/copy/paste
interface ClipboardData {
  clip: TimelineClip;
  trackType: TrackType;
  operation: "cut" | "copy";
}

// Remounting with a previously handled counter must not replay the action.
function useTimelineTrigger(trigger: number, action: () => void) {
  const previousTrigger = useRef(trigger);
  useEffect(() => {
    const previous = previousTrigger.current;
    previousTrigger.current = trigger;
    if (trigger > previous) action();
  }, [action, trigger]);
}

export function MultiTrackTimeline({
  onTrackMix,
  tracks,
  totalDuration,
  onTracksChange,
  onClipSelect,
  selectedClipId,
  activeTrackId,
  isLandscape = false,
  zoomInTrigger = 0,
  zoomOutTrigger = 0,
  resetZoomTrigger = 0,
  centerPlayheadTrigger = 0,
  fitZoomTrigger = 0,
  zoomToSelectionTrigger = 0,
  zoomToSelectionRange,
  zoomToWorkAreaTrigger = 0,
  toggleSnapTrigger = 0,
  onSnapChange,
  currentTime = 0,
  textOverlays = [],
  onTextOverlaysChange,
  onTextOverlaySelect,
  selectedTextId,
  onSeek,
  workArea, onMarkIn, onMarkOut, onClearWorkArea, onToggleWorkAreaLoop, onLiftWorkArea, onExtractWorkArea,
  canSplitAllAtPlayhead, onSplitAllAtPlayhead,
  onRippleTrimStart, onRippleTrimEnd,
  editableGapCount = 0, onCloseGaps,
  onJumpPrevEditPoint, onJumpNextEditPoint, canJumpPrevEditPoint, canJumpNextEditPoint,
  markers,
  beatMarkers,
  projectVideoUri = "",
  onSlipCommit,
  onSlideCommit,
  onStartMultiSelect,
  multiSelect,
  onNestCommit,
  onUnnestCommit,
}: MultiTrackTimelineProps) {
  const colors = useColors();
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingTrack = tracks.find(track => track.id === editingId);
  const audioResetStatus = useMemo(() => getTrackAudioResetStatus(tracks), [tracks]);
  const visibilityStatus = useMemo(() => getTrackVisibilityStatus(tracks), [tracks]);
  const lockedTrackCount = useMemo(() => countLockedTracks(tracks), [tracks]);
  const removableEmptyCount = useMemo(() => countRemovableEmptyTracks(tracks), [tracks]);
  const [nestDraft, setNestDraft] = useState<{ trackId: string; anchorId: string; ids: string[] } | null>(null);
  const nestId = useRef("");
  useEffect(() => {
    setNestDraft(null);
  }, [tracks, selectedClipId]);
  const nestCandidate = useMemo(() => nestDraft
    ? nestClips(tracks, nestDraft.trackId, nestDraft.ids, { id: nestId.current })
    : null, [tracks, nestDraft]);
  const [secondsPerScreen, setSecondsPerScreen] = useState(TIMELINE_ZOOM_DEFAULT);
  const pixelsPerSecond = TIMELINE_ZOOM_BASE_WIDTH / secondsPerScreen;
  const [slidePreview, setSlidePreview] = useState<{
    session: SlideSession;
    patches: SlidePatches | null;
  } | null>(null);
  const slideTarget = slidePreview?.session.target;
  const slideOffset = slideTarget && slidePreview?.patches?.get(slideTarget.id)?.timelineOffset;
  const slideEnd = slideTarget && slideOffset !== undefined
    ? clipEndTime({ ...slideTarget, timelineOffset: slideOffset })
    : 0;
  // Extend the ruler for a terminal slide while keeping layout within the safe range.
  const safeTotalDuration = Math.max(safeTimelineDuration(totalDuration), slideEnd);
  // Layout stops at a platform-safe width; later times are not drawn (nor dragged to).
  const contentLimit = maxContentWidth(PixelRatio.get());
  const extent = timelineExtent(safeTotalDuration, pixelsPerSecond, contentLimit);
  // Latest time with a drawable x, independent of the project length (clips may run past it).
  const maxDrawnTimeRef = useRef(extent.maxWidth / pixelsPerSecond);
  maxDrawnTimeRef.current = extent.maxWidth / pixelsPerSecond;

  // Horizontal viewport, which bounds the mounted ruler marks.
  const [viewportWidth, setViewportWidth] = useState(() => Dimensions.get("window").width);
  const scrollRef = useRef<ScrollView>(null);
  const scrollXRef = useRef(0);
  const scrollListenerRef = useRef<ScrollListener | null>(null);
  const subscribeScroll = useCallback((listener: ScrollListener) => {
    scrollListenerRef.current = listener;
    listener(scrollXRef.current);
    return () => {
      if (scrollListenerRef.current === listener) scrollListenerRef.current = null;
    };
  }, []);
  const onTimelineScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const x = e.nativeEvent.contentOffset.x;
    scrollXRef.current = x;
    scrollListenerRef.current?.(x);
  }, []);
  const onTimelineLayout = useCallback((e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (Number.isFinite(w) && w > 0) setViewportWidth((prev) => (prev === w ? prev : w));
  }, []);

  // Playhead drag origin (page coordinates), set when the gesture starts.
  const playheadDragRef = useRef<{ startPageX: number; startTime: number } | null>(null);
  // Web listeners outlive the render that created them, so they read the latest values here.
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;
  const maxSeekTimeRef = useRef(extent.maxTime);
  maxSeekTimeRef.current = extent.maxTime;
  const endWebSeekRef = useRef<(() => void) | null>(null);
  useEffect(() => () => endWebSeekRef.current?.(), []);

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
  const snapEnabledRef = useRef(snapEnabled);
  const [snapPatch, setSnapPatch] = useState<SnapPatch | null>(null);

  // Store latest pixelsPerSecond in ref for use in trim callbacks
  const ppsRef = useRef(pixelsPerSecond);
  ppsRef.current = pixelsPerSecond;

  const beatAnchors = useMemo(() => extractBeatSnapAnchors(beatMarkers), [beatMarkers]);
  const extraAnchors = useMemo(
    () => [...beatAnchors, ...markerSnapTimes(markers, extent.maxTime), ...workAreaSnapTimes(workArea, extent.maxTime)],
    [beatAnchors, markers, workArea, extent.maxTime],
  );
  const captureSnapAnchors = (trackId: string, clipId: string) =>
    snapEnabled ? collectSnapAnchors(tracks, trackId, clipId, currentTime, extraAnchors) : null;

  const updateSnap = useCallback((dx: number) => {
    const { mode, originalClip, snapAnchors } = dragRef.current;
    const snapped = mode !== "none" && snapAnchors
      ? snapClipGesture({ mode, clip: originalClip, dx, pixelsPerSecond: ppsRef.current, anchors: snapAnchors })
      : null;
    // A snap that would put the edited edge past the drawable edge is not offered.
    const patch = snapped && snapStaysDrawable(mode, originalClip, snapped, maxDrawnTimeRef.current) ? snapped : null;
    setSnapPatch(patch);
    return patch;
  }, []);

  const haptic = useCallback((style: Haptics.ImpactFeedbackStyle = Haptics.ImpactFeedbackStyle.Light) => {
    if (Platform.OS !== "web") Haptics.impactAsync(style);
  }, []);

  const toggleSnap = () => {
    const next = !snapEnabledRef.current;
    snapEnabledRef.current = next;
    setSnapEnabled(next);
    haptic();
    onSnapChange?.(next);
  };

  // Trim mode: opt-in, not persisted. Ripple / roll / slip are mutually exclusive.
  const [trimMode, setTrimMode] = useState<TrimMode>("normal");
  // Why the last ripple / roll did not write. Overlaid so the tracks don't shift.
  const [trimNotice, setTrimNotice] = useState<string | null>(null);
  // Web: the pointerdown that cancelled a gesture as a second pointer, so it cannot start another
  const cancelPointerRef = useRef<PointerEvent | null>(null);

  // Gestures commit against the newest props, even from listeners added at their start
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;
  const onTracksChangeRef = useRef(onTracksChange);
  onTracksChangeRef.current = onTracksChange;

  useEffect(() => {
    if (!trimNotice) return;
    const timer = setTimeout(() => setTrimNotice(null), RIPPLE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [trimNotice]);

  // ---- Ripple trim (same track: followers move with the dragged edge) ----
  // `ripple` is the one preview that both the dragged clip and its followers render from.
  const [ripple, setRipple] = useState<Pick<RippleGesture, "session" | "patches"> | null>(null);
  const rippleRef = useRef<RippleGesture | null>(null);

  const moveRipple = useCallback((pageX: number) => {
    const gesture = rippleRef.current;
    if (!gesture) return;
    gesture.lastX = pageX;
    const patches = computeRippleTrim(gesture.session, pageX - gesture.startX);
    gesture.patches = patches;
    setRipple({ session: gesture.session, patches });
  }, []);

  const finishRipple = useCallback((commit: boolean) => {
    const gesture = rippleRef.current;
    if (!gesture) return;
    rippleRef.current = null;
    gesture.detach();
    setRipple(null);
    if (!commit || !gesture.patches) return;
    if (isTrackLocked(tracksRef.current.find(t => t.id === gesture.session.trackId))) return;
    const next = applyRippleTrim(tracksRef.current, gesture.session, gesture.patches);
    if (next) onTracksChangeRef.current(next);
    else setTrimNotice(RIPPLE_STALE_MESSAGE);
  }, []);

  // Cancel as soon as the track being rippled changes under the gesture
  useEffect(() => {
    const gesture = rippleRef.current;
    if (!gesture || isRippleTrimCurrent(tracks, gesture.session)) return;
    finishRipple(false);
    setTrimNotice(RIPPLE_STALE_MESSAGE);
  }, [tracks, finishRipple]);

  useEffect(() => () => finishRipple(false), [finishRipple]);

  // ---- Roll trim (move the cut shared by two adjacent clips) ----
  const [rollPreview, setRollPreview] = useState<Pick<RollSession, "pair" | "projection"> | null>(null);
  const rollRef = useRef<RollSession | null>(null);

  /** Ends the current roll without writing anything. */
  const cancelRoll = useCallback(() => {
    const session = rollRef.current;
    if (!session) return;
    rollRef.current = null;
    session.detach();
    setRollPreview(null);
  }, []);

  const moveRoll = (pageX: number) => {
    const session = rollRef.current;
    if (!session) return;
    session.lastX = pageX;
    const { pair, startX, anchors } = session;
    session.projection = projectRoll({
      pair,
      dx: pageX - startX,
      pixelsPerSecond: session.pixelsPerSecond,
      anchors,
    });
    setRollPreview({ pair, projection: session.projection });
  };

  const endRoll = () => {
    const session = rollRef.current;
    if (!session) return;
    cancelRoll();
    if (!session.projection) return; // no net movement
    if (isTrackLocked(tracksRef.current.find(t => t.id === session.pair.trackId))) return;
    const next = applyRoll(tracksRef.current, session.pair, session.projection);
    if (next) onTracksChangeRef.current(next);
    else setTrimNotice(ROLL_STALE_MESSAGE);
  };

  // Cancel as soon as the grabbed cut changes underneath the gesture
  useEffect(() => {
    const session = rollRef.current;
    if (session && !isRollPairCurrent(tracks, session.pair)) {
      cancelRoll();
      setTrimNotice(ROLL_STALE_MESSAGE);
    }
  }, [tracks, cancelRoll]);

  useEffect(() => () => cancelRoll(), [cancelRoll]);

  // ---- Zoom controls ----
  const fitTimelineToWindow = useCallback(() => {
    setSecondsPerScreen(fitSecondsPerScreen({
      duration: totalDuration,
      viewportWidth,
      leadingWidth: TIMELINE_LEADING,
    }));
    scrollRef.current?.scrollTo({ x: 0, animated: false });
    haptic();
  }, [haptic, totalDuration, viewportWidth]);

  const zoomIn = () => {
    setSecondsPerScreen((prev) => {
      if (prev <= ZOOM_PRESETS[0]) return prev;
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

  const pendingZoom = useRef<ReturnType<typeof computeZoomToRange> | null>(null);
  const resetZoom = () => {
    pendingZoom.current = null;
    setSecondsPerScreen(TIMELINE_ZOOM_DEFAULT);
    haptic();
  };

  useEffect(() => {
    const target = pendingZoom.current;
    pendingZoom.current = null;
    if (target?.secondsPerScreen === secondsPerScreen) {
      scrollRef.current?.scrollTo({ x: target.scrollX, animated: true });
    }
  }, [secondsPerScreen]);

  const zoomToRange = (range: { startTime: number; endTime: number } | null | undefined) => {
    if (!range) return;
    const target = computeZoomToRange({
      ...range, viewportWidth, totalDuration: safeTotalDuration, contentLimit,
    });
    if (target.secondsPerScreen === secondsPerScreen) {
      scrollRef.current?.scrollTo({ x: target.scrollX, animated: true });
    } else {
      pendingZoom.current = target;
      setSecondsPerScreen(target.secondsPerScreen);
    }
  };
  useTimelineTrigger(zoomToSelectionTrigger, () => zoomToRange(zoomToSelectionRange));
  useTimelineTrigger(zoomToWorkAreaTrigger, () =>
    zoomToRange(workArea ? { startTime: workArea.inPoint, endTime: workArea.outPoint } : null));
  useTimelineTrigger(fitZoomTrigger, fitTimelineToWindow);
  useTimelineTrigger(zoomInTrigger, zoomIn);
  useTimelineTrigger(zoomOutTrigger, zoomOut);
  useTimelineTrigger(resetZoomTrigger, resetZoom);
  useTimelineTrigger(toggleSnapTrigger, toggleSnap);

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
    const newZoom = Math.max(TIMELINE_ZOOM_MIN, Math.min(TIMELINE_ZOOM_MAX, pinchRef.current.initialZoom / scale));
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
          const label = defaultTrackLabel(type, existingCount);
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
        label: defaultTrackLabel("bgm", existingCount),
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
    if (!track || isTrackLocked(track)) return;
    const doRemove = () => {
      const latest = tracksRef.current;
      if (isTrackLocked(latest.find(t => t.id === trackId))) return;
      onTracksChangeRef.current(latest.filter((t) => t.id !== trackId));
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
      return { ...t, clips: t.clips.map((c) => {
        if (c.id !== clipId) return c;
        const { min, max } = compoundSpeedRange(c);
        return { ...c, speed: Math.max(min, Math.min(max, newSpeed)) };
      }) };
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
  const splitSelected = (trackId: string, clipId: string) => {
    haptic(Haptics.ImpactFeedbackStyle.Medium);
    onTracksChange(splitClipAtPlayhead(tracks, trackId, clipId, currentTime));
  };

  // ---- Cut / Copy / Paste ----
  const cutClip = (trackId: string, clipId: string) => {
    const track = tracks.find((t) => t.id === trackId);
    const clip = track?.clips.find((c) => c.id === clipId);
    if (!track || !clip || isTrackLocked(track)) return;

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
    if (isTrackLocked(track) || track.type !== clipboard.trackType) return;

    const newClip: TimelineClip = {
      ...clipboard.clip,
      ...(clipboard.clip.blur ? { blur: { ...clipboard.clip.blur } } : {}),
      id: `clip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timelineOffset: currentTime, // Paste at playhead position
    };

    onTracksChange(tracks.map((t) => {
      if (t.id !== trackId) return t;
      return { ...t, clips: [...t.clips, newClip] };
    }));
    haptic(Haptics.ImpactFeedbackStyle.Medium);
  };

  // ---- Ripple / roll press on a trim handle ----
  /** Drops any ripple or roll in progress without writing (the clips snap back). */
  const cancelModeTrim = () => {
    finishRipple(false);
    cancelRoll();
  };

  const startRippleTrim = (mode: RippleTrimMode, trackId: string, clipId: string, pageX: number, pointerId: string) => {
    const started = beginRippleTrim({
      tracks,
      trackId,
      clipId,
      mode,
      pixelsPerSecond: ppsRef.current,
      snapPlayhead: snapEnabled ? currentTime : null,
    });
    if (!started.ok) {
      setTrimNotice(RIPPLE_BLOCK_MESSAGES[started.reason]);
      if (Platform.OS !== "web") Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      return;
    }

    let detach = () => {};
    if (Platform.OS === "web") {
      const isOwn = (e: PointerEvent) => String(e.pointerId) === pointerId;
      const onMove = (e: PointerEvent) => {
        if (isOwn(e)) moveRipple(e.pageX);
      };
      // Commits where the pointer was released, not where it last moved
      const onUp = (e: PointerEvent) => {
        if (isOwn(e)) modeTrimStep("end", { identifier: pointerId, pageX: e.pageX });
      };
      const onCancel = (e: PointerEvent) => {
        if (isOwn(e)) finishRipple(false);
      };
      // A second pointer anywhere cancels the trim and restores the clips
      const onDown = (e: PointerEvent) => {
        if (isOwn(e)) return;
        cancelPointerRef.current = e;
        finishRipple(false);
        setTrimNotice(MULTI_TOUCH_CANCEL_MESSAGE);
      };
      const onBlur = () => finishRipple(false);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("pointerdown", onDown, true);
      window.addEventListener("blur", onBlur);
      detach = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("pointerdown", onDown, true);
        window.removeEventListener("blur", onBlur);
      };
    }

    rippleRef.current = { session: started.session, pointerId, startX: pageX, lastX: pageX, patches: null, detach };
    setRipple({ session: started.session, patches: null });
    haptic();
  };

  const listenToRollPointer = (pointerId: string) => {
    const isOwn = (e: PointerEvent) => String(e.pointerId) === pointerId;
    const onMove = (e: PointerEvent) => {
      if (isOwn(e)) moveRoll(e.pageX);
    };
    const onUp = (e: PointerEvent) => {
      if (isOwn(e)) modeTrimStep("end", { identifier: pointerId, pageX: e.pageX });
    };
    const onCancel = (e: PointerEvent) => {
      if (isOwn(e)) cancelRoll();
    };
    // A second pointer anywhere cancels the roll and restores both clips
    const onDown = (e: PointerEvent) => {
      if (isOwn(e)) return;
      cancelPointerRef.current = e;
      cancelRoll();
      setTrimNotice(MULTI_TOUCH_CANCEL_MESSAGE);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", cancelRoll);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", cancelRoll);
    };
  };

  const startRoll = (handle: RollHandle, trackId: string, clipId: string, pageX: number, pointerId: string) => {
    if (dragRef.current.longPressTimer) {
      clearTimeout(dragRef.current.longPressTimer);
      dragRef.current.longPressTimer = null;
    }
    haptic();
    const resolution = resolveRollPair(tracks, trackId, clipId, handle);
    if (!resolution.pair) {
      setTrimNotice(ROLL_REJECTION_MESSAGES[resolution.rejection]);
      return;
    }
    const { pair } = resolution;
    rollRef.current = {
      pair,
      pointerId,
      startX: pageX,
      lastX: pageX,
      pixelsPerSecond: ppsRef.current,
      anchors: snapEnabled ? collectRollAnchors(tracks, pair, currentTime) : null,
      projection: null,
      detach: Platform.OS === "web" ? listenToRollPointer(pointerId) : () => {},
    };
    setRollPreview({ pair, projection: null });
  };

  /**
   * A press on a trim handle in ripple / roll mode. Returns true when that mode owns
   * the press, so the ordinary trim must not start. Only one pointer owns a gesture:
   * a second pointer cancels it (restoring the clips) instead of taking over.
   */
  const startModeTrim = (
    handle: RippleTrimMode,
    trackId: string,
    clipId: string,
    pageX: number,
    pointerId: string,
    button = 0
  ): boolean => {
    const owner = rippleRef.current?.pointerId ?? rollRef.current?.pointerId;
    if (owner !== undefined) {
      cancelModeTrim();
      if (owner !== pointerId) {
        setTrimNotice(MULTI_TOUCH_CANCEL_MESSAGE);
        return true;
      }
      // The same pointer pressing again means its release was lost: start over.
    }
    if (trimMode === "normal") return false;
    if (trimMode === "slip" || trimMode === "slide" || button !== 0) return true;

    dragRef.current.mode = "none";
    setActiveDrag(null);
    setSnapPatch(null);
    setTrimNotice(null);
    if (trimMode === "ripple") startRippleTrim(handle, trackId, clipId, pageX, pointerId);
    else startRoll(handle, trackId, clipId, pageX, pointerId);
    return true;
  };

  /**
   * One event for the ripple / roll in progress (see trimGestureAction): another finger
   * at any phase cancels and restores the clips; the owner's end commits at its release
   * position. Does nothing when neither gesture is active.
   */
  const modeTrimStep = (phase: TrimGesturePhase, event: GestureTouchEvent) => {
    const owner = rippleRef.current ?? rollRef.current;
    if (!owner) return;
    const action = trimGestureAction({ id: owner.pointerId, lastX: owner.lastX }, phase, event);
    if (action.kind === "cancel") {
      cancelModeTrim();
      setTrimNotice(MULTI_TOUCH_CANCEL_MESSAGE);
    } else if (action.kind === "preview" || action.kind === "commit") {
      if (rippleRef.current) moveRipple(action.x);
      else moveRoll(action.x);
      if (action.kind === "commit") {
        if (rippleRef.current) finishRipple(true);
        else endRoll();
      }
    }
  };

  /** Native release / terminate. Only the handle that started a ripple can end it. */
  const endTrimResponder = (
    mode: RippleTrimMode,
    trackId: string,
    clipId: string,
    commit: boolean,
    evt?: GestureResponderEvent
  ) => {
    if (rollRef.current) {
      // A terminated responder cancels a roll; a release commits only for its own finger.
      // Either way the responder is gone, so nothing may stay in progress.
      if (commit && evt) modeTrimStep("end", evt.nativeEvent);
      cancelRoll();
      return;
    }
    const session = rippleRef.current?.session;
    if (!session) {
      onTrimEnd();
      return;
    }
    if (session.mode !== mode || session.trackId !== trackId || session.clipId !== clipId) return;
    if (commit && evt) modeTrimStep("end", evt.nativeEvent);
    finishRipple(false);
  };

  // The responder is released only after the last finger leaves the handle, so a
  // roll also follows its finger's own touch events. Both do nothing otherwise.
  // A second finger cancels as soon as it lands, even if no finger moves before release.
  const nativeTrimHandleProps = {
    ...NATIVE_TRIM_HANDLE_PROPS,
    onResponderStart: (evt: GestureResponderEvent) => modeTrimStep("start", evt.nativeEvent),
    onTouchEnd: (evt: GestureResponderEvent) => {
      if (rollRef.current) modeTrimStep("end", evt.nativeEvent);
    },
    onTouchCancel: (evt: GestureResponderEvent) => {
      const session = rollRef.current;
      if (session && ownedTouchStep(session.pointerId, evt.nativeEvent).kind !== "ignore") cancelRoll();
    },
  };

  // ---- Trim handle drag (immediate, no long press needed) ----
  const startTrimDrag = (
    mode: "trim-left" | "trim-right",
    trackId: string,
    clip: TimelineClip,
    evt: GestureResponderEvent
  ) => {
    const { pageX, identifier } = evt.nativeEvent;
    if (startModeTrim(mode, trackId, clip.id, pageX, String(identifier))) return;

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

  // A trimmed edge may not move past the last drawn time, where it would no longer sit at its real time.
  const applyTrimDelta = useCallback((drag: DragState, deltaSec: number) => {
    const c = drag.originalClip;
    const speed = clipSpeed(c);
    if (drag.mode === "trim-left") {
      const maxDelta = c.trimEnd - c.trimStart - 0.5;
      const minDelta = -c.trimStart;
      const room = drawableTrimRoom(c.timelineOffset, speed, maxDrawnTimeRef.current);
      setTrimLeftDelta(Math.max(minDelta, Math.min(maxDelta, room, deltaSec)));
    } else {
      const maxDelta = c.duration - c.trimEnd;
      const minDelta = -(c.trimEnd - c.trimStart - 0.5);
      const end = c.timelineOffset + (c.trimEnd - c.trimStart) / speed;
      const room = drawableTrimRoom(end, speed, maxDrawnTimeRef.current);
      setTrimRightDelta(Math.max(minDelta, Math.min(maxDelta, room, deltaSec)));
    }
  }, []);

  const onTrimMove = (evt: GestureResponderEvent) => {
    if (rippleRef.current || rollRef.current) {
      modeTrimStep("move", evt.nativeEvent);
      return;
    }

    const drag = dragRef.current;
    if (drag.mode !== "trim-left" && drag.mode !== "trim-right") return;

    const dx = evt.nativeEvent.pageX - drag.startX;
    applyTrimDelta(drag, dx / ppsRef.current);
    updateSnap(dx);
  };

  const onTrimEnd = useCallback(() => {
    const drag = dragRef.current;
    if (drag.mode !== "trim-left" && drag.mode !== "trim-right") return;

    onTracksChangeRef.current(tracksRef.current.map((t) => {
      if (t.id !== drag.trackId || isTrackLocked(t)) return t;
      return {
        ...t,
        clips: t.clips.map((c) => {
          if (c.id !== drag.clipId) return c;
          if (snapPatch) return { ...c, ...snapPatch };
          if (drag.mode === "trim-left") {
            const newTrimStart = Math.max(0, Math.min(c.trimEnd - 0.5, drag.originalClip.trimStart + trimLeftDelta));
            // When left-trimming, shift timelineOffset by the amount trimmed
            const trimDelta = newTrimStart - drag.originalClip.trimStart;
            const newOffset = Math.max(0, drag.originalClip.timelineOffset + (trimDelta / clipSpeed(c)));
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
  }, [trimLeftDelta, trimRightDelta, snapPatch]);

  // ---- Web pointer events for trim dragging ----
  useEffect(() => {
    if (Platform.OS !== "web") return;
    if (!activeDrag || (activeDrag.mode !== "trim-left" && activeDrag.mode !== "trim-right")) return;

    const onPointerMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (drag.mode !== "trim-left" && drag.mode !== "trim-right") return;
      const dx = e.pageX - drag.startX;
      applyTrimDelta(drag, dx / ppsRef.current);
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
  }, [activeDrag, onTrimEnd, updateSnap, applyTrimDelta]);

  // ---- Long press + drag move (horizontal only, same track) ----
  const startMoveDrag = (
    trackId: string,
    clip: TimelineClip,
    evt: GestureResponderEvent
  ) => {
    if (rippleRef.current || rollRef.current) return;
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
    const offsetX = snappedOffset === undefined ? dx : (snappedOffset - drag.originalClip.timelineOffset) * ppsRef.current;
    // Only near the platform layout limit: the preview stops where the commit will.
    const limitX = (maxDrawnTimeRef.current - drag.originalClip.timelineOffset) * ppsRef.current;
    setDragOffsetX(offsetX > limitX ? limitX : offsetX);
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
    const newOffset = clampMoveOffset(
      snapPatch?.timelineOffset ?? Math.max(0, drag.originalClip.timelineOffset + deltaSec),
      maxDrawnTimeRef.current,
    );

    onTracksChangeRef.current(tracksRef.current.map((t) => {
      if (t.id !== drag.trackId || isTrackLocked(t)) return t;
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

  // ---- Slip and slide share ownership of clip-body drags ----
  const slipMode = trimMode === "slip";
  const slideMode = trimMode === "slide";
  const bodyTrimMode = slipMode || slideMode;
  const [slipPreview, setSlipPreview] = useState<SlipCommand | null>(null);
  // Native only: which ScrollViews must hold still for the current touch
  const [bodyTrimTouch, setBodyTrimTouch] = useState<"idle" | "pressed" | "dragging">("idle");
  // Clip IDs can repeat across tracks, so remember which track was tapped
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const bodyTrimRef = useRef<BodyTrimGesture | null>(null);
  // Gesture listeners outlive the render that created them
  const bodyTrimLatest = useRef({ tracks, projectVideoUri, onTracksChange, onSlipCommit, onSlideCommit, onClipSelect });
  bodyTrimLatest.current = { tracks, projectVideoUri, onTracksChange, onSlipCommit, onSlideCommit, onClipSelect };

  // ---- Direct audio fade handles ----
  const [fadePreview, setFadePreview] = useState<FadePreview | null>(null);
  const fadeSession = useRef<FadeSession | null>(null);

  const startFadeDrag = (
    session: Omit<FadeSession, "startX" | "touchId" | "fadeIn" | "fadeOut">,
    evt: GestureResponderEvent,
  ) => {
    const { startFadeIn: fadeIn, startFadeOut: fadeOut } = session;
    const { identifier } = evt.nativeEvent;
    const touchId = identifier === undefined || identifier === null ? null : String(identifier);
    fadeSession.current = { ...session, touchId, startX: evt.nativeEvent.pageX, fadeIn, fadeOut };
    setFadePreview({ trackId: session.trackId, clipId: session.clipId, side: session.side, fadeIn, fadeOut });
    haptic();
  };

  /** Applies the owner finger's position to the live fade value and preview. */
  const applyFadeX = (session: FadeSession, x: number) => {
    const dragged = computeDraggedFadeDuration({
      side: session.side,
      startFadeSec: session.side === "in" ? session.startFadeIn : session.startFadeOut,
      deltaX: x - session.startX,
      pixelsPerSecond: session.pixelsPerSecond,
      visualDuration: session.visualDuration,
      otherFadeSec: session.side === "in" ? session.startFadeOut : session.startFadeIn,
    });
    const fadeIn = session.side === "in" ? dragged : session.startFadeIn;
    const fadeOut = session.side === "out" ? dragged : session.startFadeOut;
    if (fadeIn === session.fadeIn && fadeOut === session.fadeOut) return;
    session.fadeIn = fadeIn;
    session.fadeOut = fadeOut;
    setFadePreview({ trackId: session.trackId, clipId: session.clipId, side: session.side, fadeIn, fadeOut });
  };

  const moveFadeDrag = (evt: GestureResponderEvent) => {
    const session = fadeSession.current;
    if (!session) return;
    // Once the owner lifted, the remaining finger must not take over the value.
    if (isFadeOwnerLifted(session.touchId, evt.nativeEvent)) return;
    // A second finger on the handle must not overwrite the value mid-drag.
    const x = fadeOwnerTouchX(session.touchId, evt.nativeEvent);
    if (x === null) return;
    applyFadeX(session, x);
  };

  /** Release commits once (one undo step); a terminated responder drops the preview untouched. */
  const endFadeDrag = (commit: boolean, evt?: GestureResponderEvent) => {
    const session = fadeSession.current;
    // Release is the responder's terminal event (no finger left), so it always ends the drag. When the
    // owner lifted earlier, the last owner-driven value is committed as is.
    if (session && commit && evt) {
      const x = fadeOwnerTouchX(session.touchId, evt.nativeEvent);
      if (x !== null) applyFadeX(session, x);
    }
    fadeSession.current = null;
    setFadePreview(null);
    if (!session || !commit) return;
    const patch = session.side === "in"
      ? fadeDragCommitPatch("in", session.startFadeIn, session.fadeIn)
      : fadeDragCommitPatch("out", session.startFadeOut, session.fadeOut);
    if (!patch) return;
    const latest = bodyTrimLatest.current;
    const exists = latest.tracks.some((track) =>
      track.id === session.trackId && !isTrackLocked(track) && track.clips.some((clip) => clip.id === session.clipId));
    if (!exists) return;
    latest.onTracksChange(latest.tracks.map((track) => track.id !== session.trackId ? track : {
      ...track,
      clips: track.clips.map((clip) => clip.id !== session.clipId
        ? clip
        : { ...clip, ...patch }),
    }));
    haptic();
  };

  /** Drops the current gesture and its preview without writing anything. */
  const endBodyTrim = useCallback(() => {
    bodyTrimRef.current?.removeListeners?.();
    bodyTrimRef.current = null;
    setSlipPreview(null);
    setSlidePreview(null);
    setBodyTrimTouch("idle");
  }, []);

  useEffect(() => endBodyTrim, [endBodyTrim]);

  // The target was replaced or edited elsewhere while being dragged
  useEffect(() => {
    const edit = bodyTrimRef.current?.edit;
    if (edit?.mode === "slip" && edit.snapshot && !isSlipCurrent(tracks, edit.snapshot, projectVideoUri)) endBodyTrim();
    if (edit?.mode === "slide" && !isSlideCurrent(tracks, edit.session)) {
      endBodyTrim();
      setTrimNotice(SLIDE_STALE_MESSAGE);
    }
  }, [tracks, projectVideoUri, endBodyTrim]);

  useEffect(() => {
    if (!slideMode || Platform.OS === "web") return;
    const state = AppState.addEventListener("change", (next) => {
      if (next !== "active") endBodyTrim();
    });
    const blur = Platform.OS === "android" ? AppState.addEventListener("blur", endBodyTrim) : null;
    return () => {
      state.remove();
      blur?.remove();
    };
  }, [slideMode, endBodyTrim]);

  /** A second pointer drops the preview and cannot take over the drag. */
  const cancelBodyTrimForExtraPointer = () => {
    const dragging = bodyTrimRef.current?.dragging;
    endBodyTrim();
    if (dragging) setTrimNotice(MULTI_TOUCH_CANCEL_MESSAGE);
  };

  // ---- Trim mode switch ----
  /** Selects a mode; choosing the active one returns to normal. Any gesture in progress is dropped. */
  const changeTrimMode = (requested: TrimMode) => {
    const next = requested === trimMode ? "normal" : requested;
    if (next === trimMode) return;
    cancelModeTrim();
    endBodyTrim();
    if (dragRef.current.longPressTimer) {
      clearTimeout(dragRef.current.longPressTimer);
      dragRef.current.longPressTimer = null;
    }
    dragRef.current.mode = "none";
    setActiveDrag(null);
    setDragOffsetX(0);
    setTrimLeftDelta(0);
    setTrimRightDelta(0);
    setSnapPatch(null);
    setTrimNotice(null);
    setTrimMode(next);
    haptic();
  };

  const selectClip = (trackId: string, clipId: string) => {
    setSelectedTrackId(trackId);
    bodyTrimLatest.current.onClipSelect?.(trackId, clipId);
  };

  const commitSlip = (command: SlipCommand) => {
    const latest = bodyTrimLatest.current;
    const next = applySlip(latest.tracks, command, latest.projectVideoUri);
    if (next === latest.tracks) return;
    if (latest.onSlipCommit) latest.onSlipCommit(command);
    else latest.onTracksChange(next);
    haptic();
  };

  const commitSlide = (session: SlideSession, patches: SlidePatches | null) => {
    const timelineOffset = patches?.get(session.target.id)?.timelineOffset;
    if (timelineOffset === undefined) return;
    const latest = bodyTrimLatest.current;
    const command = { session, timelineOffset };
    const next = applySlide(latest.tracks, command);
    if (next === latest.tracks) {
      setTrimNotice(SLIDE_STALE_MESSAGE);
      return;
    }
    if (latest.onSlideCommit) latest.onSlideCommit(command);
    else latest.onTracksChange(next);
    haptic();
  };

  const captureSlide = (trackId: string, clipId: string): SlideBodyTrim => {
    setTrimNotice(null);
    const latest = bodyTrimLatest.current;
    const started = beginSlide(latest.tracks, trackId, clipId);
    if (!started.ok) return { mode: "slide-blocked", reason: started.reason };
    const { session } = started;
    return {
      mode: "slide",
      session,
      anchors: snapEnabled ? collectSlideAnchors(latest.tracks, session, currentTime) : null,
    };
  };

  const beginBodyTrim = (trackId: string, clipId: string, ownerId: string, x: number, y: number) => {
    const latest = bodyTrimLatest.current;
    const edit: BodyTrim = slideMode ? captureSlide(trackId, clipId)
      : { mode: "slip", snapshot: captureSlip(latest.tracks, trackId, clipId, latest.projectVideoUri) };
    const gesture: BodyTrimGesture = {
      ownerId,
      trackId,
      clipId,
      edit,
      startX: x,
      startY: y,
      pixelsPerSecond: ppsRef.current,
      dragging: false,
    };
    bodyTrimRef.current = gesture;
    if ((edit.mode === "slide" || (edit.mode === "slip" && edit.snapshot)) && Platform.OS !== "web") {
      setBodyTrimTouch("pressed");
    }
    return gesture;
  };

  const moveBodyTrim = (x: number, y: number): SlidePatches | null => {
    const gesture = bodyTrimRef.current;
    if (!gesture) return null;
    const { edit, startX, startY, pixelsPerSecond: pps } = gesture;
    const dx = x - startX;
    const dy = y - startY;
    if (edit.mode !== "slip" && (!Number.isFinite(dx) || !Number.isFinite(dy))) {
      endBodyTrim();
      return null;
    }
    if (!gesture.dragging) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) <= BODY_TRIM_DRAG_THRESHOLD) return null;
      if (Math.abs(dy) >= Math.abs(dx) || edit.mode === "slide-blocked" || (edit.mode === "slip" && !edit.snapshot)) {
        if (edit.mode === "slide-blocked" && Math.abs(dx) > Math.abs(dy)) setTrimNotice(SLIDE_BLOCK_MESSAGES[edit.reason]);
        endBodyTrim();
        return null;
      }
      gesture.dragging = true;
      if (Platform.OS !== "web") setBodyTrimTouch("dragging");
      haptic();
    }
    if (edit.mode === "slip" && edit.snapshot) setSlipPreview(slipCommandAt(gesture, edit.snapshot, x));
    if (edit.mode !== "slide") return null;
    const patches = projectSlide(edit.session, dx / pps, edit.anchors ? { anchors: edit.anchors, pixelsPerSecond: pps } : undefined);
    setSlidePreview({ session: edit.session, patches });
    return patches;
  };

  /** The owning pointer lifted: a tap selects, a drag commits the release projection once. */
  const finishBodyTrim = (x: number, y: number) => {
    const patches = moveBodyTrim(x, y);
    const gesture = bodyTrimRef.current;
    if (!gesture) return;
    endBodyTrim();
    const { edit } = gesture;
    if (!gesture.dragging) selectClip(gesture.trackId, gesture.clipId);
    else if (edit.mode === "slide") commitSlide(edit.session, patches);
    else if (edit.mode === "slip" && edit.snapshot) commitSlip(slipCommandAt(gesture, edit.snapshot, x));
  };

  const bodyTrimProps = (trackId: string, clip: TimelineClip): object => {
    const stepSlide = (delta: number) => {
      const edit = captureSlide(trackId, clip.id);
      if (edit.mode === "slide") {
        const patches = projectSlide(edit.session, delta);
        if (patches) commitSlide(edit.session, patches);
        else setTrimNotice("これ以上スライドできません");
      } else setTrimNotice(SLIDE_BLOCK_MESSAGES[edit.reason]);
    };
    const a11y = {
      accessible: true,
      accessibilityHint: slideMode
        ? Platform.OS === "web" ? "横ドラッグまたは左右の矢印キーでスライドします" : "左右へドラッグしてスライドします"
        : undefined,
      accessibilityRole: "button" as const,
      accessibilityLabel: `${clip.name}を選択${clip.note ? "、メモあり" : ""}`,
    };

    if (Platform.OS === "web") {
      return {
        ...a11y,
        tabIndex: 0,
        onPointerDown: (e: any) => {
          // The press that cancelled a gesture (see onDown) never starts one
          if (e.button > 0 || e.isPrimary === false || e.nativeEvent === cancelPointerRef.current) return;
          e.stopPropagation();
          // The same pointer pressing again means its release was lost
          endBodyTrim();
          const pointerId: number = e.pointerId;
          const gesture = beginBodyTrim(trackId, clip.id, String(pointerId), e.pageX, e.pageY);
          const onMove = (me: PointerEvent) => {
            if (me.pointerId === pointerId) moveBodyTrim(me.pageX, me.pageY);
          };
          const onUp = (ue: PointerEvent) => {
            if (ue.pointerId === pointerId) finishBodyTrim(ue.pageX, ue.pageY);
          };
          const onCancel = (ce: PointerEvent) => {
            if (ce.pointerId === pointerId) endBodyTrim();
          };
          const onDown = (de: PointerEvent) => {
            if (de.pointerId === pointerId) return;
            cancelPointerRef.current = de;
            cancelBodyTrimForExtraPointer();
          };
          const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") endBodyTrim();
          };
          if (slideMode) window.addEventListener("keydown", onKey);
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", onUp);
          window.addEventListener("pointercancel", onCancel);
          window.addEventListener("pointerdown", onDown, true);
          window.addEventListener("blur", endBodyTrim);
          gesture.removeListeners = () => {
            if (slideMode) window.removeEventListener("keydown", onKey);
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onCancel);
            window.removeEventListener("pointerdown", onDown, true);
            window.removeEventListener("blur", endBodyTrim);
          };
        },
        // A View has no onPress, so this is the only keyboard activation
        onKeyDown: (e: any) => {
          if (slideMode && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
            e.preventDefault();
            if (!e.repeat && !bodyTrimRef.current) stepSlide(e.key === "ArrowLeft" ? -0.5 : 0.5);
          } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            if (!e.repeat) selectClip(trackId, clip.id);
          }
        },
      };
    }

    const ownGesture = () => {
      const gesture = bodyTrimRef.current;
      return gesture?.trackId === trackId && gesture.clipId === clip.id ? gesture : null;
    };
    const findOwnTouch = (touches: NativeTouchEvent[]) => {
      const ownerId = ownGesture()?.ownerId;
      return touches.find((t) => String(t.identifier) === ownerId);
    };
    /** Another finger anywhere (landing, lifting or still down) cancels; true when it did. */
    const cancelForOtherFinger = (evt: GestureResponderEvent) => {
      const gesture = ownGesture();
      if (!gesture || ownedTouchStep(gesture.ownerId, evt.nativeEvent).kind !== "cancel") return false;
      cancelBodyTrimForExtraPointer();
      return true;
    };
    // Only the owning finger's lift ends the gesture, at that finger's position
    const onOwnEnd = (evt: GestureResponderEvent) => {
      if (cancelForOtherFinger(evt)) return;
      const touch = findOwnTouch(evt.nativeEvent.changedTouches);
      if (touch) finishBodyTrim(touch.pageX, touch.pageY);
    };
    const cancelOwn = () => {
      if (ownGesture()) endBodyTrim();
    };

    return {
      ...a11y,
      accessibilityActions: [
        { name: "activate" },
        ...(slideMode ? [{ name: "slideLeft", label: "0.5秒前へスライド" }, { name: "slideRight", label: "0.5秒後へスライド" }] : []),
      ],
      onAccessibilityAction: (e: { nativeEvent: { actionName: string } }) => {
        const action = e.nativeEvent.actionName;
        if (action === "activate") selectClip(trackId, clip.id);
        if (slideMode && action === "slideLeft") stepSlide(-0.5);
        if (slideMode && action === "slideRight") stepSlide(0.5);
      },
      onStartShouldSetResponder: () => true,
      onResponderGrant: (evt: GestureResponderEvent) => {
        const { identifier, pageX, pageY, touches } = evt.nativeEvent;
        const current = bodyTrimRef.current;
        // A second finger cancels a gesture whose finger is still down; it never takes over
        if ((slideMode && hasExtraTouch(evt)) ||
          (current && touches.some((t) => String(t.identifier) === current.ownerId && t.identifier !== identifier))) {
          cancelBodyTrimForExtraPointer();
          return;
        }
        endBodyTrim();
        beginBodyTrim(trackId, clip.id, String(identifier), pageX, pageY);
      },
      // A second finger cancels as soon as it lands, even if no finger moves before release.
      onResponderStart: cancelForOtherFinger,
      onResponderMove: (evt: GestureResponderEvent) => {
        if (slideMode && cancelForOtherFinger(evt)) return;
        if (ownGesture() && hasExtraTouch(evt)) {
          cancelBodyTrimForExtraPointer();
          return;
        }
        const touch = findOwnTouch(evt.nativeEvent.touches);
        if (touch) moveBodyTrim(touch.pageX, touch.pageY);
      },
      // Not onResponderEnd: React Native also sends it for a cancelled touch, before terminate.
      onTouchEnd: onOwnEnd,
      // Release fires before onTouchEnd when no finger is left; whichever comes first commits.
      // A release for another finger leaves the owning gesture alone; its own end still commits.
      onResponderRelease: onOwnEnd,
      onTouchCancel: (evt: GestureResponderEvent) => {
        if ((slideMode && ownGesture()) || findOwnTouch(evt.nativeEvent.changedTouches)) endBodyTrim();
      },
      onResponderTerminate: cancelOwn,
      // ScrollViews may take over until the press becomes a horizontal trim drag
      onResponderTerminationRequest: () => !bodyTrimRef.current?.dragging,
    };
  };

  // ---- Rendering ----
  const timelineWidth = extent.width;
  const contentWidth = timelineWidth + TIMELINE_LEADING;
  const centerPlayheadOnScreen = () => {
    const x = computeCenterPlayheadScrollX({ currentTime, pixelsPerSecond, viewportWidth, contentWidth });
    scrollRef.current?.scrollTo({ x, animated: true });
  };
  useTimelineTrigger(centerPlayheadTrigger, centerPlayheadOnScreen);


  const rulerInterval = secondsPerScreen <= 10 ? 1 : secondsPerScreen <= 30 ? 5 : secondsPerScreen <= 60 ? 10 : 30;

  const playheadX = currentTime * pixelsPerSecond;
  // +1: a seek clamped to extent.maxTime must not lose the playhead (and its gesture) to rounding.
  const showPlayhead = currentTime >= 0 && currentTime <= safeTotalDuration && playheadX <= extent.maxWidth + 1;

  /** Playhead time while dragging: start time plus the pointer's page-x travel since the start. */
  const seekFromDrag = (pageX: number) => {
    const drag = playheadDragRef.current;
    if (!drag) return;
    onSeekRef.current?.(computeDraggedPlayheadTime(drag.startTime, drag.startPageX, pageX, ppsRef.current, maxSeekTimeRef.current));
  };

  // One path per platform: on Web, responder and pointer events both fire for one gesture.
  const playheadSeekHandlers = Platform.OS === "web"
    ? {
        onPointerDown: (e: any) => {
          // The pointer that started the gesture owns it until it lifts or the window loses focus.
          if (!onSeek || e.button > 0 || endWebSeekRef.current) return;
          e.preventDefault?.();
          const pointerId: number = e.pointerId ?? e.nativeEvent.pointerId;
          playheadDragRef.current = { startPageX: e.pageX ?? e.nativeEvent.pageX, startTime: currentTime };
          const onMove = (me: PointerEvent) => {
            if (me.pointerId === pointerId) seekFromDrag(me.pageX);
          };
          const endSeek = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onEnd);
            window.removeEventListener("pointercancel", onEnd);
            window.removeEventListener("blur", endSeek);
            playheadDragRef.current = null;
            endWebSeekRef.current = null;
          };
          const onEnd = (pe: PointerEvent) => {
            if (pe.pointerId === pointerId) endSeek();
          };
          endWebSeekRef.current = endSeek;
          window.addEventListener("pointermove", onMove);
          window.addEventListener("pointerup", onEnd);
          window.addEventListener("pointercancel", onEnd);
          window.addEventListener("blur", endSeek);
        },
      }
    : {
        onStartShouldSetResponder: () => !!onSeek,
        onMoveShouldSetResponder: () => !!onSeek,
        onResponderTerminationRequest: () => false,
        onResponderGrant: (evt: GestureResponderEvent) => {
          playheadDragRef.current = { startPageX: evt.nativeEvent.pageX, startTime: currentTime };
          return true; // Android: keep the surrounding ScrollView from taking over the drag
        },
        onResponderMove: (evt: GestureResponderEvent) => seekFromDrag(evt.nativeEvent.pageX),
        onResponderRelease: () => { playheadDragRef.current = null; },
        onResponderTerminate: () => { playheadDragRef.current = null; },
      };

  const beatRulerTimes = useMemo(() => {
    const inRange = beatAnchors.filter((time) => time >= 0 && time <= extent.maxTime);
    return inRange.length > BEAT_RULER_MAX_MARKERS ? inRange.slice(0, BEAT_RULER_MAX_MARKERS) : inRange;
  }, [beatAnchors, extent.maxTime]);
  const areaSpan = workArea && timelineSpan(workArea.inPoint, workArea.outPoint - workArea.inPoint, pixelsPerSecond, extent.width);
  const areaLeft = TIMELINE_LEADING + (areaSpan?.left ?? 0);
  // Keep adjacent 44dp targets separate even at minimum zoom and at the right edge.
  const outLeft = Math.min(contentWidth - 44, areaLeft + (areaSpan?.width ?? 0) - 22);
  const inLeft = Math.min(areaLeft - 22, outLeft - 44);
  const rulerHeight = onMarkIn || onMarkOut || workArea ? 44 : 28;
  const areaControls = [
    { text: "|< 前へ", label: "前の編集点へ移動", press: onJumpPrevEditPoint, disabled: !canJumpPrevEditPoint, testID: "timeline-prev-edit" },
    { text: "次へ >|", label: "次の編集点へ移動", press: onJumpNextEditPoint, disabled: !canJumpNextEditPoint, testID: "timeline-next-edit" },
    { text: "IN", label: "イン点を設定", press: onMarkIn, disabled: currentTime > totalDuration - MIN_WORK_AREA_SPAN },
    { text: "OUT", label: "アウト点を設定", press: onMarkOut, disabled: currentTime < MIN_WORK_AREA_SPAN || totalDuration < MIN_WORK_AREA_SPAN },
    {
      text: "全分割", label: "全トラックを再生位置で一括分割", press: onSplitAllAtPlayhead,
      disabled: !canSplitAllAtPlayhead, testID: "timeline-split-all", mutedWhenDisabled: true,
    },
    { text: "前トリム", label: "再生位置まで前方をリップルトリム", press: onRippleTrimStart, testID: "timeline-ripple-trim-start" },
    { text: "後トリム", label: "再生位置まで後方をリップルトリム", press: onRippleTrimEnd, testID: "timeline-ripple-trim-end" },
    {
      text: "空白詰め", label: "タイムラインの空白を詰める", press: onCloseGaps,
      disabled: editableGapCount === 0, testID: "timeline-close-gaps", mutedWhenDisabled: true,
    },
    ...(workArea ? [
      { text: "ループ", label: "範囲ループ再生", press: onToggleWorkAreaLoop, disabled: false, checked: !!workArea.loop },
      { text: "解除", label: "イン／アウト範囲を解除", press: onClearWorkArea, disabled: false },
    ] : []),
    ...(isEditableWorkArea(workArea) ? [
      { text: "リフト", label: "IN〜OUT範囲をリフト削除（空白を残す）", press: onLiftWorkArea, disabled: false, testID: "work-area-lift" },
      { text: "抽出削除", label: "IN〜OUT範囲を抽出削除（空白を詰める）", press: onExtractWorkArea, disabled: false, testID: "work-area-extract" },
    ] : []),
  ];
  const markerFlags = layoutRulerMarkers(markers, extent.maxTime, pixelsPerSecond, contentWidth);
  const markerRows = markerFlags.reduce((rows, f) => Math.max(rows, f.row + 1), 0);
  const markerTicks = markerFlags.flatMap(summaryTicks);
  const markerTickTop = MARKER_LANE_PADDING + markerRows * MARKER_ROW_HEIGHT;
  const markerLaneHeight = markerRows > 0
    ? markerTickTop + (markerTicks.length > 0 ? MARKER_TICK_STRIP_HEIGHT : 0) + MARKER_LANE_PADDING
    : 0;

  const getTrackIcon = (type: TrackType): any => {
    switch (type) {
      case "video": return "film";
      case "audio": return "waveform";
      case "bgm": return "music.note";
    }
  };

  const renderTrackHeader = (track: TimelineTrack, controls: React.ReactNode) => {
    const isFocusedTrack = activeTrackId != null && track.id === activeTrackId;
    return (
      <View style={[
        st.trackHeader,
        { backgroundColor: `${track.color}15`, borderRightColor: colors.border },
        isFocusedTrack && [st.focusedTrackHeader, { borderLeftColor: colors.primary }],
      ]}>
        <View style={st.trackLabelRow}>
          <Pressable testID={`track-settings-${track.id}`} accessibilityRole="button"
            accessibilityLabel={`${track.label}の設定を変更${isFocusedTrack ? "（フォーカス中）" : ""}`}
            onPress={() => setEditingId(track.id)}
            style={({ pressed }) => [st.trackSettings, pressed && { backgroundColor: colors.surface }]}>
            <IconSymbol name={getTrackIcon(track.type)} size={14} color={track.color} />
            <Text style={[st.trackLabel, { color: colors.foreground }]} numberOfLines={1}>
              {track.label}
            </Text>
          </Pressable>
          {renderLockButton(track)}
        </View>
        {controls}
      </View>
    );
  };

  const renderLockButton = (track: TimelineTrack) => {
    const locked = isTrackLocked(track);
    return (
      <Pressable
        testID={`track-lock-${track.id}`}
        accessibilityRole="button"
        accessibilityLabel={locked ? "トラックのロックを解除" : "トラックをロック"}
        accessibilityState={{ selected: locked }}
        hitSlop={{ top: 4, bottom: 1, left: 4, right: 4 }}
        onPress={() => {
          haptic();
          onTracksChange(toggleTrackLock(tracks, track.id));
        }}
        style={({ pressed }) => [
          st.trackCtrlBtn,
          locked && { backgroundColor: `${colors.warning}30` },
          pressed && { opacity: 0.6 },
        ]}
      >
        <IconSymbol name={locked ? "lock.fill" : "lock.open"} size={14} color={locked ? colors.warning : colors.muted} />
      </Pressable>
    );
  };

  const renderClip = (track: TimelineTrack, clip: TimelineClip) => {
    const locked = isTrackLocked(track);
    // Clip IDs can repeat across tracks.
    const isSelected = multiSelect ? !!multiSelect.selection.get(track.id)?.has(clip.id) : bodyTrimMode
      ? resolveSelectedClip(tracks, selectedClipId, selectedTrackId)?.clip === clip
      : selectedClipId === clip.id;
    const displayColor = resolveClipDisplayColor(clip, track.color);
    const labelInk = sanitizeClipLabelColor(clip.labelColor)
      ? readableAccentOn(blendOver(colors.surface, displayColor, (isSelected ? 0x50 : 0x25) / 255), displayColor)
      : undefined;
    const compound = isCompoundClip(clip) ? clip.compound : undefined;
    const inNestTrack = nestDraft?.trackId === track.id;
    const inNestRange = inNestTrack && nestDraft.ids.includes(clip.id);
    const disabled = isClipDisabled(clip);
    const noteLabel = clip.note ? "、メモあり" : "";
    const selectionLabel = (compound ? `${clip.name}(複合クリップ、${compound.clips.length}個)を選択` : `${clip.name}を選択`) + noteLabel;
    const picking = !!(multiSelect || nestDraft || locked);
    const ClipBody = picking ? Pressable : View;
    const isDragging = activeDrag?.trackId === track.id && activeDrag.clipId === clip.id;
    const isDragMove = isDragging && activeDrag?.mode === "move";
    const rippleMode = ripple?.session.trackId === track.id && ripple.session.clipId === clip.id
      ? ripple.session.mode
      : null;
    const isTrimLeft = (isDragging && activeDrag?.mode === "trim-left") || rippleMode === "trim-left";
    const isTrimRight = (isDragging && activeDrag?.mode === "trim-right") || rippleMode === "trim-right";

    let visualTiming = sanitizeClipTiming(clip);
    const { trimStart, trimEnd, timelineOffset, speed } = visualTiming;

    if (isTrimLeft) {
      const newTrimStart = Math.max(0, Math.min(trimEnd - 0.5, trimStart + trimLeftDelta));
      visualTiming.trimStart = newTrimStart;
      visualTiming.timelineOffset = Math.max(0, timelineOffset + (newTrimStart - trimStart) / speed);
    }
    if (isTrimRight) {
      visualTiming.trimEnd = Math.max(trimStart + 0.5, Math.min(clip.duration, trimEnd + trimRightDelta));
    }
    if ((isTrimLeft || isTrimRight) && snapPatch) {
      visualTiming = { ...visualTiming, ...snapPatch };
    }
    if (ripple) {
      // All ripple geometry, target and followers alike, comes from the shared preview
      const patch = ripple.session.trackId === track.id ? ripple.patches?.get(clip.id) : undefined;
      visualTiming = { ...visualTiming, ...patch };
    }
    // Roll moves the shared cut: the left clip's Out and the right clip's In and start
    const rollPair = rollPreview?.pair.trackId === track.id ? rollPreview.pair : null;
    const isRollLeftClip = rollPair?.left.id === clip.id;
    const isRollRightClip = rollPair?.right.id === clip.id;
    const rolled = rollPreview?.projection;
    if (rolled && isRollLeftClip) visualTiming.trimEnd = rolled.leftTrimEnd;
    if (rolled && isRollRightClip) {
      visualTiming.trimStart = rolled.rightTrimStart;
      visualTiming.timelineOffset = rolled.rightTimelineOffset;
    }
    // Slip previews only the source range; position and width stay put
    if (slipPreview?.snapshot.trackId === track.id && slipPreview.snapshot.clipId === clip.id) {
      const range = slipRange(slipPreview.snapshot, slipPreview.sourceDelta);
      if (range) visualTiming = { ...visualTiming, ...range };
    }
    const isSlideTarget = slidePreview?.session.trackId === track.id && slidePreview.session.target.id === clip.id;
    if (slidePreview?.session.trackId === track.id) {
      visualTiming = { ...visualTiming, ...slidePreview.patches?.get(clip.id) };
    }
    const slipBlocked = slipMode && getSlipBlockReason(tracks, track.id, clip.id, projectVideoUri) !== null;
    // Both handles facing the rolled cut light up
    const isLeftHandleActive = isTrimLeft || isRollRightClip;
    const isRightHandleActive = isTrimRight || isRollLeftClip;

    const { trimStart: visualTrimStart, trimEnd: visualTrimEnd, timelineOffset: visualOffset } =
      sanitizeClipTiming(visualTiming);
    const visualDuration = Math.max(0, clipEndTime(visualTiming) - visualOffset);
    // Own geometry check: clips past the drawable width are skipped, ones running past it are cut.
    let span: TimelineSpan | null = timelineSpan(visualOffset, visualDuration, pixelsPerSecond, extent.maxWidth);
    if (!span) {
      // Unmounting a native responder mid-gesture would strand it; park the clip at the edge.
      if (!isDragging && !isLeftHandleActive && !isRightHandleActive && !isSlideTarget) return null;
      span = { left: extent.maxWidth, width: 0, endClipped: true };
    }
    const clipWidth = span.width;
    const clipLeft = span.left;
    // A cut end is not at its real time, so it gets no trim handle (unless being trimmed right now).
    const showRightHandle = !span.endClipped || isRightHandleActive;
    const fadeDraft = fadePreview?.trackId === track.id && fadePreview.clipId === clip.id ? fadePreview : null;
    const { fadeInPct, fadeOutPct } = computeClipFadeFractions(
      fadeDraft ? { audioFadeIn: fadeDraft.fadeIn, audioFadeOut: fadeDraft.fadeOut } : clip,
      visualDuration,
    );
    // Handles sit on the clip body's top edge, clear of the trim handles, and only on a selected, whole clip.
    const showFadeHandles = isSelected && !compound && !picking && trimMode === "normal" && !isDragging
      && !span.endClipped && clipWidth >= FADE_HANDLE_MIN_CLIP_WIDTH && visualDuration > 0;
    const fadeBodyWidth = Math.max(0, clipWidth - HANDLE_HIT_SLOP * 2);
    const fadeHandleHit = Math.min(FADE_HANDLE_HIT, Math.max(12, fadeBodyWidth / 2));
    // Both hit areas stay on their own half of the clip, so they never overlap (even at 50% / 50%).
    const fadeHandles = computeFadeHandlePositions(fadeBodyWidth, fadeInPct, fadeOutPct, fadeHandleHit, FADE_HANDLE_INSET);
    const fadeInHandleX = HANDLE_HIT_SLOP + fadeHandles.inCenter;
    const fadeOutHandleX = HANDLE_HIT_SLOP + fadeHandles.outCenter;
    const renderFadeHandle = (side: FadeSide, centerX: number) => {
      const active = fadeDraft?.side === side;
      return (
        <View
          key={`fade-handle-${side}`}
          testID={`clip-fade-handle-${side}-${clip.id}`}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={`${clip.name}のフェード${side === "in" ? "イン" : "アウト"}をドラッグで調整`}
          collapsable={false}
          style={[
            st.fadeHandleHit,
            { left: centerX - fadeHandles.handleSize / 2, width: fadeHandles.handleSize },
            Platform.OS === "web" && (WEB_FADE_HANDLE_STYLE as any),
          ]}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onStartShouldSetResponderCapture={() => true}
          onMoveShouldSetResponderCapture={() => true}
          // Don't let the surrounding ScrollViews take over mid-drag
          onResponderTerminationRequest={() => false}
          onResponderGrant={(evt) => {
            evt.stopPropagation?.();
            const start = computeClipFadeFractions(clip, visualDuration);
            startFadeDrag({
              trackId: track.id,
              clipId: clip.id,
              side,
              startFadeIn: (start.fadeInPct / 100) * visualDuration,
              startFadeOut: (start.fadeOutPct / 100) * visualDuration,
              pixelsPerSecond: fadeBodyWidth / visualDuration,
              visualDuration,
            }, evt);
            return true; // Android: block native ScrollView interception
          }}
          onResponderMove={moveFadeDrag}
          onResponderRelease={(evt) => endFadeDrag(true, evt)}
          onResponderTerminate={() => endFadeDrag(false)}
        >
          <View
            pointerEvents="none"
            style={[
              st.fadeHandleDot,
              active && st.fadeHandleDotActive,
              { borderColor: displayColor, backgroundColor: active ? displayColor : "#FFFFFF" },
            ]}
          />
        </View>
      );
    };
    const keyframeMarkers = classifyClipKeyframes(
      [
        ...(clip.keyframes ?? []).map((kf): KeyframeMarkerInput => ({ id: kf.id, time: kf.time, source: "visual" })),
        ...(clip.volumeKeyframes ?? []).map((kf, i): KeyframeMarkerInput => ({ id: `vol-${i}`, time: kf.time, source: "volume" })),
      ],
      visualDuration,
    );

    return (
      <View
        key={clip.id}
        style={[
          st.clipOuter,
          locked && { opacity: 0.6 },
          {
            left: clipLeft,
            width: multiSelect ? Math.max(44, clipWidth) : Math.max(clipWidth, (compound ? 44 : 30) + HANDLE_HIT_SLOP * 2),
          },
          isSlideTarget && { zIndex: 100 },
          isDragMove && {
            transform: [{ translateX: dragOffsetX }],
            zIndex: 100,
            opacity: 0.85,
          },
        ]}
      >
        {/* Left trim handle - large hit area */}
        {!picking && <TrimHandle
          style={[
            st.trimHandleHitArea,
            { left: 0 },
            (trimMode === "ripple" || trimMode === "roll") && st.trimHandleNoTouchScroll,
            bodyTrimMode && st.trimHandleDisabled,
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
          onResponderRelease={(evt) => endTrimResponder("trim-left", track.id, clip.id, true, evt)}
          onResponderTerminate={() => endTrimResponder("trim-left", track.id, clip.id, false)}
          {...(Platform.OS === "web" ? {
            onPointerDown: (e: any) => {
              e.stopPropagation();
              // The press that cancelled a ripple / roll / slip as a second pointer starts nothing
              if (e.nativeEvent === cancelPointerRef.current) return;
              if (trimMode !== "normal") e.preventDefault(); // a text selection drag would cancel the pointer
              if (startModeTrim("trim-left", track.id, clip.id, e.pageX, String(e.pointerId), e.button)) return;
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
          } : nativeTrimHandleProps)}
          {...(bodyTrimMode ? (DISABLED_TRIM_HANDLE_PROPS as object) : {})}
        >
          <View
            style={[
              st.trimHandleVisible,
              st.trimHandleLeftShape,
              {
                backgroundColor: isLeftHandleActive ? displayColor : `${displayColor}90`,
                borderColor: isLeftHandleActive ? displayColor : `${displayColor}50`,
              },
            ]}
          >
            <View style={st.trimHandleBar} />
          </View>
        </TrimHandle>}

        {/* Clip body (long press to move horizontally) */}
        <ClipBody
          style={[
            st.clipBody,
            {
              marginLeft: HANDLE_HIT_SLOP,
              marginRight: HANDLE_HIT_SLOP,
              backgroundColor: `${displayColor}${isSelected ? "50" : "25"}`,
              borderColor: isSelected ? displayColor : `${displayColor}60`,
            },
            (isDragMove || isSlideTarget) && { borderColor: displayColor, borderWidth: 2 },
            picking && { marginLeft: 0, marginRight: 0 },
            multiSelect && isSelected && clipWidth >= 65 && { paddingLeft: 26 },
            (inNestRange || (multiSelect && isSelected)) && { borderColor: colors.foreground, borderWidth: 2 },
            bodyTrimMode && !locked && !slipBlocked && Platform.OS === "web" && (WEB_BODY_TRIM_STYLE as any),
            slipBlocked && st.slipBlockedClip,
            disabled && { opacity: 0.45, borderStyle: "dashed", borderWidth: 2 },
          ]}
          {...(clip.note ? { accessible: true, accessibilityLabel: selectionLabel } : {})}
          {...(multiSelect ? {
            testID: `clip-select-${track.id}-${clip.id}`,
            onPress: () => multiSelect.toggle(track.id, clip.id),
            accessible: true,
            accessibilityRole: "button" as const,
            accessibilityLabel: track.label + "、" + clip.name + noteLabel,
            accessibilityState: { selected: isSelected },
          } : nestDraft ? {
            onPress: () => setNestDraft({ ...nestDraft, ids: nestRangeIds(track, nestDraft.anchorId, clip.id) }),
            disabled: !inNestTrack,
            focusable: inNestTrack,
          } : locked ? {
            onPress: () => selectClip(track.id, clip.id),
            accessibilityRole: "button" as const,
            accessibilityLabel: `${selectionLabel}、ロック中`,
            accessibilityState: { selected: isSelected },
          } : bodyTrimMode ? bodyTrimProps(track.id, clip) : {
            ...(compound || clip.note ? {
              accessible: true,
              accessibilityRole: "button" as const,
              accessibilityActions: [{ name: "activate" }],
              onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => {
                if (event.nativeEvent.actionName === "activate") selectClip(track.id, clip.id);
              },
            } : {}),
            onStartShouldSetResponder: () => true,
            onMoveShouldSetResponder: () => true,
            onResponderGrant: (evt: GestureResponderEvent) => startMoveDrag(track.id, clip, evt),
            onResponderMove: onMoveMove,
            onResponderRelease: () => {
              if (rollRef.current || rippleRef.current) return;
              const drag = dragRef.current;
              if (!drag.isLongPress && drag.mode !== "move") {
                if (drag.longPressTimer) {
                  clearTimeout(drag.longPressTimer);
                  drag.longPressTimer = null;
                }
                selectClip(track.id, clip.id);
              }
              onMoveEnd();
            },
            onResponderTerminate: onMoveEnd,
          })}
          {...(!multiSelect && (nestDraft || compound) ? {
            testID: `clip-select-${track.id}-${clip.id}`,
            accessibilityLabel: selectionLabel,
            accessibilityRole: "button" as const,
            accessibilityState: nestDraft ? { disabled: !inNestTrack, selected: inNestRange } : { selected: isSelected },
          } : {})}
          {...(disabled ? {
            accessible: true,
            accessibilityLabel: `${track.label}、${selectionLabel}、無効${locked ? "、ロック中" : ""}`,
          } : {})}
          {...(Platform.OS === "web" && compound && !picking ? {
            tabIndex: 0 as const,
            onKeyDown: (event: { nativeEvent: { key: string }; preventDefault: () => void }) => {
              if (event.nativeEvent.key !== "Enter" && event.nativeEvent.key !== " ") return;
              event.preventDefault();
              selectClip(track.id, clip.id);
            },
          } : {})}
        >
          {/* Transition indicator */}
          {clip.transition && clip.transition.type !== "none" && (
            <View style={[st.transitionBadge, { backgroundColor: `${displayColor}80` }]}>
              <Text style={st.transitionBadgeText}>
                {TRANSITION_PRESETS.find((p) => p.type === clip.transition?.type)?.label ?? ""}
              </Text>
            </View>
          )}
          {compound || inNestRange || (clip.note && fadeBodyWidth >= 100) ? (
            <View style={st.clipInfo}>
              {clip.note && fadeBodyWidth >= 100 && (
                <Text numberOfLines={1} style={[st.clipDuration, {
                  backgroundColor: colors.foreground, color: readableTextOn(colors.foreground),
                  borderRadius: 3, paddingHorizontal: 3,
                }]}>メモ</Text>
              )}
              {compound && (
                <Text
                  testID={`clip-compound-badge-${clip.id}`}
                  numberOfLines={1}
                  style={[st.clipDuration, { color: colors.foreground, backgroundColor: colors.surface }]}
                >
                  複合
                </Text>
              )}
              {inNestRange && <IconSymbol name="checkmark" size={12} color={colors.foreground} />}
              <Text style={[st.clipName, { color: labelInk ?? (compound || inNestRange ? colors.foreground : displayColor), flexShrink: 1 }]} numberOfLines={1}>
                {clip.name}
              </Text>
            </View>
          ) : (
            <Text style={[st.clipName, { color: labelInk ?? displayColor }]} numberOfLines={1}>{clip.name}</Text>
          )}
          <View style={st.clipInfo}>
            {(compound ? clipWidth >= 90 : fadeBodyWidth >= 38) && (
              <Text numberOfLines={1} ellipsizeMode="clip" style={[st.clipDuration, { color: labelInk ?? `${displayColor}AA` }]}>
                {formatTime(visualDuration)}
              </Text>
            )}
            {speed !== 1 && (
              <Text style={[st.clipSpeed, { color: labelInk ?? `${displayColor}AA` }]}>
                {speed}x
              </Text>
            )}
            {clip.speedCurve && (
              <Text style={[st.clipSpeed, { color: labelInk ?? `${displayColor}AA` }]}>
                ⚡{clip.speedCurve.name}
              </Text>
            )}
          </View>
          {!compound && (track.type === "audio" || track.type === "bgm") && (
            <ClipWaveform
              uri={clip.sourceUri}
              trimStart={visualTrimStart}
              trimEnd={visualTrimEnd}
              color={displayColor}
            />
          )}
          {isDragMove && (
            <View style={[st.movingIndicator, { backgroundColor: `${displayColor}30` }]}>
              <IconSymbol name="chevron.left.forwardslash.chevron.right" size={14} color={displayColor} />
            </View>
          )}
          {/* Audio fade ramps */}
          {(fadeInPct > 0 || fadeOutPct > 0) && (
            <View pointerEvents="none" style={st.fadeLayer} testID={`clip-fade-${clip.id}`}>
              {fadeInPct > 0 && (
                <View style={[st.fadeRamp, { left: 0, width: `${fadeInPct}%` }]}>
                  <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
                    <SvgPolygon points="0,0 100,0 0,100" fill="rgba(0,0,0,0.42)" />
                    <SvgLine x1="0" y1="100" x2="100" y2="0" stroke={FADE_RAMP_STROKE} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
                  </Svg>
                  {(fadeInPct / 100) * clipWidth >= FADE_BADGE_MIN_WIDTH && (
                    <Text style={[st.fadeBadge, { left: 2 }]} numberOfLines={1}>
                      {`↗${formatFadeSeconds((fadeInPct / 100) * visualDuration)}`}
                    </Text>
                  )}
                </View>
              )}
              {fadeOutPct > 0 && (
                <View style={[st.fadeRamp, { right: 0, width: `${fadeOutPct}%` }]}>
                  <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
                    <SvgPolygon points="0,0 100,0 100,100" fill="rgba(0,0,0,0.42)" />
                    <SvgLine x1="0" y1="0" x2="100" y2="100" stroke={FADE_RAMP_STROKE} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
                  </Svg>
                  {(fadeOutPct / 100) * clipWidth >= FADE_BADGE_MIN_WIDTH && (
                    <Text style={[st.fadeBadge, { right: 2 }]} numberOfLines={1}>
                      {`↘${formatFadeSeconds((fadeOutPct / 100) * visualDuration)}`}
                    </Text>
                  )}
                </View>
              )}
            </View>
          )}
          {/* Keyframe diamond indicators: gold = visual, teal = volume, amber = both */}
          {keyframeMarkers.length > 0 && (
            <View style={st.keyframeDots}>
              {keyframeMarkers.map((marker) => (
                <View
                  key={marker.key}
                  testID={`clip-keyframe-${marker.kind}-${marker.key}`}
                  style={[
                    st.keyframeDiamond,
                    { left: `${marker.leftPct}%`, backgroundColor: KEYFRAME_MARKER_COLORS[marker.kind] },
                  ]}
                />
              ))}
            </View>
          )}
          {multiSelect && isSelected && (
            <View pointerEvents="none" style={{ position: "absolute", left: 2, top: 2, backgroundColor: colors.foreground, borderRadius: 10 }}>
              <IconSymbol name="checkmark" size={20} color={readableTextOn(colors.foreground)} />
            </View>
          )}
        </ClipBody>
        {disabled && (
          <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
            style={{ position: "absolute", right: picking ? 2 : HANDLE_HIT_SLOP + 2, bottom: 3,
              backgroundColor: colors.foreground, borderRadius: 4, paddingHorizontal: 3 }}>
            <Text style={{ color: readableTextOn(colors.foreground), fontSize: 10, fontWeight: "700" }}>無効</Text>
          </View>
        )}

        {/* Audio fade handles: drag along the top edge; one commit on release */}
        {showFadeHandles && renderFadeHandle("in", fadeInHandleX)}
        {showFadeHandles && renderFadeHandle("out", fadeOutHandleX)}

        {/* Right trim handle - large hit area */}
        {!picking && showRightHandle && <TrimHandle
          style={[
            st.trimHandleHitArea,
            { right: 0 },
            (trimMode === "ripple" || trimMode === "roll") && st.trimHandleNoTouchScroll,
            bodyTrimMode && st.trimHandleDisabled,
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
          onResponderRelease={(evt) => endTrimResponder("trim-right", track.id, clip.id, true, evt)}
          onResponderTerminate={() => endTrimResponder("trim-right", track.id, clip.id, false)}
          {...(Platform.OS === "web" ? {
            onPointerDown: (e: any) => {
              e.stopPropagation();
              // The press that cancelled a ripple / roll / slip as a second pointer starts nothing
              if (e.nativeEvent === cancelPointerRef.current) return;
              if (trimMode !== "normal") e.preventDefault(); // a text selection drag would cancel the pointer
              if (startModeTrim("trim-right", track.id, clip.id, e.pageX, String(e.pointerId), e.button)) return;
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
          } : nativeTrimHandleProps)}
          {...(bodyTrimMode ? (DISABLED_TRIM_HANDLE_PROPS as object) : {})}
        >
          <View
            style={[
              st.trimHandleVisible,
              st.trimHandleRightShape,
              {
                backgroundColor: isRightHandleActive ? displayColor : `${displayColor}90`,
                borderColor: isRightHandleActive ? displayColor : `${displayColor}50`,
              },
            ]}
          >
            <View style={st.trimHandleBar} />
          </View>
        </TrimHandle>}
      </View>
    );
  };

  // ---- Render text overlay clips on timeline ----
  const renderTextClip = (overlay: TextOverlay) => {
    const isSelected = selectedTextId === overlay.id;
    const startTime = overlay.startTime ?? 0;
    const endTime = overlay.endTime ?? totalDuration;
    // Overlays are only selected here (not dragged), so a cut end just stops at the drawable edge.
    const span = timelineSpan(startTime, endTime - startTime, pixelsPerSecond, extent.maxWidth);
    if (!span) return null;
    const clipWidth = span.width;
    const clipLeft = span.left;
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

  const renderTrimModeSwitch = () => (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel="トリムモード"
      style={[st.trimModeGroup, { borderColor: colors.border, backgroundColor: colors.background }]}
    >
      {TRIM_MODE_OPTIONS.map((option) => {
        const active = trimMode === option.mode;
        return (
          <Pressable
            key={option.mode}
            onPress={() => changeTrimMode(option.mode)}
            accessibilityRole="radio"
            accessibilityLabel={option.a11yLabel}
            accessibilityHint={
              active && option.mode !== "normal" ? `${option.hint}。もう一度タップすると通常トリムに戻ります` : option.hint
            }
            accessibilityState={{ checked: active, selected: active }}
            aria-checked={active}
            hitSlop={{ top: 8, bottom: 8 }}
            style={({ pressed }) => [
              st.trimModeOption,
              active
                ? { backgroundColor: `${colors.primary}26`, borderColor: colors.primary }
                : { backgroundColor: "transparent", borderColor: "transparent" },
              pressed && { opacity: 0.7 },
            ]}
          >
            <Text
              style={[
                st.trimModeLabel,
                active ? { color: colors.primary, fontWeight: "800" } : { color: colors.muted, fontWeight: "500" },
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  const renderSlipControls = () => {
    const selected = resolveSelectedClip(tracks, selectedClipId, selectedTrackId);
    const track = selected?.track;
    const clip = selected?.clip;
    const reason = track && clip ? getSlipBlockReason(tracks, track.id, clip.id, projectVideoUri) : "missing";
    const snapshot = track && clip ? captureSlip(tracks, track.id, clip.id, projectVideoUri) : null;
    const previewRange = slipPreview ? slipRange(slipPreview.snapshot, slipPreview.sourceDelta) : null;
    const range = previewRange ?? snapshot;
    const status = range
      ? `素材 ${range.trimStart.toFixed(1)}〜${range.trimEnd.toFixed(1)}秒`
      : SLIP_BLOCK_MESSAGES[reason ?? "missing"];

    return (
      <>
        <Text style={[st.slipStatus, { color: colors.muted }]} accessibilityLiveRegion="polite">
          {status}
        </Text>
        {([
          { delta: -SLIP_STEP_SECONDS, label: `‹ ${SLIP_STEP_SECONDS}秒前`, a11yLabel: `素材範囲を${SLIP_STEP_SECONDS}秒前へ` },
          { delta: SLIP_STEP_SECONDS, label: `${SLIP_STEP_SECONDS}秒後 ›`, a11yLabel: `素材範囲を${SLIP_STEP_SECONDS}秒後へ` },
        ]).map((step) => {
          const enabled = !!snapshot && !!slipRange(snapshot, step.delta);
          return (
            <Pressable
              key={step.a11yLabel}
              onPress={() => {
                if (snapshot) commitSlip({ snapshot, sourceDelta: step.delta });
              }}
              disabled={!enabled}
              accessibilityRole="button"
              accessibilityLabel={step.a11yLabel}
              accessibilityState={{ disabled: !enabled }}
              hitSlop={{ top: 8, bottom: 8 }}
              style={({ pressed }) => [
                st.slipStepButton,
                { borderColor: colors.border, backgroundColor: colors.background },
                !enabled && st.trimHandleDisabled,
                pressed && { opacity: 0.7 },
              ]}
            >
              <Text style={[st.snapLabel, { color: colors.foreground }]}>{step.label}</Text>
            </Pressable>
          );
        })}
      </>
    );
  };

  // Separate video and audio tracks
  const videoTracks = tracks.filter((t) => trackSection(t.type) === "video");
  const audioTracks = tracks.filter((t) => trackSection(t.type) === "audio");
  const trackAction = (
    testID: string,
    label: string,
    count: number,
    apply: (input: TimelineTrack[]) => { tracks: TimelineTrack[] },
    accent: string,
  ) => {
    const trackActionAccent = readableAccentOn(colors.background, accent);
    return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      onPress={() => {
        const result = apply(tracks);
        if (result.tracks === tracks) return;
        onTracksChange(result.tracks, "separate");
        haptic();
      }}
      style={({ pressed }) => [st.cleanTracksButton, {
        borderColor: trackActionAccent, backgroundColor: pressed ? trackActionAccent : colors.background,
      }]}
    >
      {({ pressed }) => (
        <Text numberOfLines={2} adjustsFontSizeToFit minimumFontScale={0.85} style={[st.cleanTracksLabel, { color: pressed ? readableTextOn(trackActionAccent) : trackActionAccent }]}>
          {label} ({count})
        </Text>
      )}
    </Pressable>
    );
  };

  return (
    <View
      style={[st.container,{ backgroundColor: colors.surface, borderTopColor: colors.border }]}
      onStartShouldSetResponderCapture={slideMode && Platform.OS !== "web" ? (evt) => {
        if (bodyTrimRef.current && hasExtraTouch(evt)) cancelBodyTrimForExtraPointer();
        return false;
      } : undefined}
    >
      {editingTrack && (
        <TrackSettingsModal key={editingTrack.id} colors={colors} track={editingTrack}
          index={tracks.filter(track => track.type === editingTrack.type).indexOf(editingTrack)}
          mixQuickState={getTrackMixQuickState(tracks, editingTrack.id)}
          onSoloExclusive={onTrackMix && (() => onTrackMix("solo", editingTrack.id))}
          onToggleMuteOthers={onTrackMix && (() => onTrackMix("muteOthers", editingTrack.id))}
          reorderInfo={getTrackReorderInfo(tracks, editingTrack.id)}
          onMoveTrack={direction => {
            const next = moveTrack(tracks, editingTrack.id, direction);
            if (next !== tracks) {
              haptic();
              onTracksChange(next);
            }
          }}
          onDuplicateTrack={() => {
            const result = duplicateTrack(tracks, editingTrack.id);
            if (!result.duplicated) return;
            onTracksChange(result.tracks, "separate");
            setEditingId(null);
            haptic();
          }}
          onClose={() => setEditingId(null)}
          onSave={patch => {
            const next = updateTrackMeta(tracks, editingTrack.id, patch);
            if (next !== tracks) onTracksChange(next);
            setEditingId(null);
          }}
        />
      )}
      {/* Header */}
      <View style={[st.header, { borderBottomColor: colors.border }]}>
        <View style={st.headerTitleRow}>
          <Text style={[st.headerTitle, { color: colors.foreground }]}>タイムライン</Text>
          {onStartMultiSelect && (
            <Pressable accessibilityRole="button" accessibilityLabel="複数選択"
              disabled={!!nestDraft} accessibilityState={{ disabled: !!nestDraft, selected: !!multiSelect }}
              onPress={() => {
                if (multiSelect) return multiSelect.onDone();
                changeTrimMode("normal");
                onStartMultiSelect();
              }}
              style={({ pressed }) => [st.multiButton, { borderColor: multiSelect ? colors.foreground : colors.border, opacity: nestDraft || pressed ? 0.5 : 1 }]}>
              <Text style={{ color: colors.foreground, fontWeight: "600" }}>複数選択</Text>
            </Pressable>
          )}
          {/* Only when the project runs past the platform layout limit */}
          {extent.truncated && (
            <Text
              style={[st.truncatedNote, { color: colors.warning }]}
              numberOfLines={1}
              accessibilityLabel="タイムラインが長すぎるため、表示できる位置までを表示しています"
            >
              途中まで表示
            </Text>
          )}
        </View>
        <View style={st.headerActions}>
          {/* Landscape has the width but not the height for a separate row */}
          {isLandscape && !multiSelect && renderTrimModeSwitch()}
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
          <Pressable onPress={fitTimelineToWindow} accessibilityRole="button" accessibilityLabel={FIT_ZOOM_LABEL}
            style={({ hovered, pressed }) => [st.zoomLabelButton, (hovered || pressed) && { backgroundColor: colors.background }]}>
            <Text style={[st.zoomLabel, { color: colors.foreground }]}>{zoomLabel}</Text>
          </Pressable>
          <Pressable onPress={zoomOut} style={({ pressed }) => [st.zoomBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}>
            <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 16 }}>−</Text>
          </Pressable>
          <Pressable onPress={centerPlayheadOnScreen} testID="timeline-center-playhead"
            accessibilityRole="button" accessibilityLabel="再生位置を中央に表示"
            style={({ hovered, pressed }) => [st.centerPlayheadButton, { backgroundColor: colors.border },
              (hovered || pressed) && { opacity: 0.7 }]}>
            <Text style={[st.zoomLabel, { color: colors.foreground }]}>中央</Text>
          </Pressable>
        </View>
      </View>

      {multiSelect ? <MultiSelectBar {...multiSelect} /> : (!isLandscape || slipMode) && (
        <View style={[st.modeRow, { borderBottomColor: colors.border }]}>
          {!isLandscape && renderTrimModeSwitch()}
          {slipMode && renderSlipControls()}
        </View>
      )}

      {!multiSelect && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={st.areaRow}
          contentContainerStyle={st.areaControls}>
          {areaControls.map(item => {
            const { text, label, press, disabled } = item;
            if (!press) return null;
            const testID = "testID" in item ? item.testID : undefined;
            const dimWhenDisabled = testID && !("mutedWhenDisabled" in item);
            const toggle = "checked" in item;
            const active = toggle && item.checked;
            return (
              <Pressable key={text} testID={testID} disabled={disabled} onPress={press} accessibilityLabel={label}
                accessibilityRole={toggle ? "switch" : "button"}
                accessibilityState={{ disabled, checked: toggle ? active : undefined }}
                style={({ hovered, pressed }) => [st.areaButton, {
                  borderColor: active || pressed || (testID && hovered) ? colors.primary : colors.border,
                  backgroundColor: active ? colors.primary + "40" : colors.background,
                }, dimWhenDisabled && disabled && { opacity: 0.4 }]}>
                <Text numberOfLines={1} style={[st.areaText, { color: disabled && !dimWhenDisabled ? colors.muted : colors.foreground }]}>{text}</Text>
              </Pressable>
            );
          })}
          {workArea && (
            <Text numberOfLines={1} accessibilityLabel={formatWorkAreaLabel(workArea)}
              style={[st.areaText, st.areaDuration, { color: colors.foreground, backgroundColor: colors.border }]}>
              {formatWorkAreaDuration(workArea)}
            </Text>
          )}
          <Pressable testID="timeline-fit-zoom" onPress={fitTimelineToWindow}
            accessibilityRole="button" accessibilityLabel={FIT_ZOOM_LABEL}
            style={({ hovered, pressed }) => [st.areaButton, {
              borderColor: hovered || pressed ? colors.primary : colors.border,
              backgroundColor: colors.background,
            }]}>
            <Text numberOfLines={1} style={[st.areaText, { color: colors.foreground }]}>全体表示</Text>
          </Pressable>
        </ScrollView>
      )}

      {/* Why a ripple / roll did not write. Overlaid so the tracks don't shift. */}
      {trimNotice && (
        <View style={st.noticeAnchor} pointerEvents="none">
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            style={[st.notice, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.error }]}
          >
            {trimNotice}
          </Text>
        </View>
      )}

      {/* Timeline content */}
      <ScrollView
        ref={scrollRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        style={st.scrollH}
        scrollEnabled={!activeDrag && !ripple && !rollPreview && !pinchRef.current.active && bodyTrimTouch === "idle"}
        onLayout={onTimelineLayout}
        onScroll={onTimelineScroll}
        scrollEventThrottle={16}
      >
        <View style={{ width: contentWidth }}>
          {/* Time ruler with pinch zoom */}
          <View
            style={[st.ruler, { borderBottomColor: colors.border, height: rulerHeight }]}
            onTouchStart={onRulerTouchStart}
            onTouchMove={onRulerTouchMove}
            onTouchEnd={onRulerTouchEnd}
            onTouchCancel={onRulerTouchEnd}
          >
            {areaSpan && (
              <View pointerEvents="none" style={[st.areaHighlight, {
                left: areaLeft, width: areaSpan.width, backgroundColor: colors.primary + "30",
                borderColor: colors.primary, borderRightWidth: areaSpan.endClipped ? 0 : 2,
              }]} />
            )}
            <RulerMarks
              subscribeScroll={subscribeScroll}
              viewportWidth={viewportWidth}
              contentWidth={contentWidth}
              pixelsPerSecond={pixelsPerSecond}
              interval={rulerInterval}
              maxTime={extent.maxTime}
              lineColor={colors.muted}
              textColor={colors.foreground}
            />
            {/* Beat markers: subtle amber ticks, display only */}
            {beatRulerTimes.length > 0 && (
              <View
                testID="timeline-beat-ruler"
                pointerEvents="none"
                accessible={false}
                style={StyleSheet.absoluteFill}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                {beatRulerTimes.map((time, index) => (
                  <View
                    key={`${index}-${time}`}
                    testID="timeline-beat-marker"
                    style={[st.beatRulerMark, { left: TIMELINE_LEADING + time * pixelsPerSecond }]}
                  >
                    <View style={st.beatRulerDiamond} />
                    <View style={st.beatRulerTick} />
                  </View>
                ))}
              </View>
            )}
            {areaSpan && workArea && [
              { text: "IN", label: "イン点へ移動", time: workArea.inPoint, left: inLeft },
              { text: "OUT", label: "アウト点へ移動", time: workArea.outPoint, left: outLeft },
            ].map(({ text, label, time, left }) => time <= extent.maxTime && (
              <Pressable key={text} disabled={!onSeek} onPress={() => onSeek?.(time)}
                accessibilityRole={onSeek ? "button" : "image"} accessibilityLabel={label}
                style={[st.areaMarker, { left }]}>
                <Text numberOfLines={1} style={[st.areaFlag, { color: colors.foreground, backgroundColor: colors.background }]}>
                  {text}
                </Text>
              </Pressable>
            ))}
            {/* Pinch hint */}
            <View style={st.pinchHint}>
              <Text style={[st.pinchHintText, { color: `${colors.muted}80` }]}>⇔ ピンチでズーム</Text>
            </View>
          </View>

          {markerFlags.length > 0 && (
            <View
              testID="timeline-marker-lane"
              style={[st.markerLane, { height: markerLaneHeight, borderBottomColor: colors.border }]}
              pointerEvents={onSeek ? "box-none" : "none"}
            >
              {markerFlags.map((flag) => {
                const grouped = flag.markers.length > 1;
                const accent = grouped ? colors.foreground : flag.markers[0].color;
                const text = describeFlag(flag);
                return (
                  <Pressable
                    key={flag.markers[0].index}
                    testID={grouped ? "timeline-marker-group" : "timeline-marker"}
                    disabled={!onSeek}
                    onPress={() => onSeek?.(flag.markers[0].time)}
                    accessibilityRole={onSeek ? "button" : "image"}
                    accessibilityLabel={text.accessibilityLabel}
                    accessibilityHint={onSeek ? "この旗の先頭のマーカーに移動" : undefined}
                    style={({ pressed }) => [
                      st.markerFlag,
                      flag.flipped ? st.markerFlagLeftward : st.markerFlagRightward,
                      {
                        left: flag.flipped ? flag.x - MARKER_FLAG_WIDTH : flag.x,
                        top: MARKER_LANE_PADDING + flag.row * MARKER_ROW_HEIGHT,
                        backgroundColor: colors.background, borderColor: accent, opacity: pressed ? 0.7 : 1,
                      },
                    ]}
                  >
                    <View style={[st.markerSwatch, { backgroundColor: accent, borderColor: colors.foreground }]} />
                    <View style={{ flex: 1 }}>
                      <Text style={[st.markerLabel, { color: colors.foreground }]} numberOfLines={1}>
                        {text.title}
                      </Text>
                      <Text style={[st.markerTime, { color: colors.muted }]} numberOfLines={1}>{text.time}</Text>
                    </View>
                    <View style={[st.markerPole, flag.flipped ? { right: -1 } : { left: -1 }, { backgroundColor: accent }]} />
                  </Pressable>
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
          {showPlayhead && (
            <View
              style={[
                st.playhead,
                { left: TIMELINE_LEADING + playheadX - 1 },
              ]}
              pointerEvents="box-none"
            >
              <View style={st.playheadHead} {...playheadSeekHandlers} />
              <View style={st.playheadLine} pointerEvents="none" />
            </View>
          )}

          {/* Tracks */}
          <ScrollView
            // Give up the marker lane's height so the bottom track is not clipped
            style={[st.tracksScroll, { maxHeight: TRACKS_MAX_HEIGHT - markerLaneHeight - (rulerHeight - 28) }]}
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
            scrollEnabled={!activeDrag && !ripple && !rollPreview && bodyTrimTouch !== "dragging"}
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
                {renderTrackHeader(track, (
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
                ))}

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
                {renderTrackHeader(track, (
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
                ))}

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

      {nestDraft && (
        <View style={[st.clipControls, { backgroundColor: colors.background, borderTopColor: colors.border }]}>
          <Text style={{ color: colors.foreground }}>複合化する範囲の終端クリップをタップ</Text>
          {nestCandidate && !nestCandidate.ok && (
            <Text testID="clip-nest-error" accessibilityLiveRegion="polite" style={{ color: colors.foreground }}>
              {nestRejectionMessage(nestCandidate.reason)}
            </Text>
          )}
          <View style={st.compoundActions}>
            <Pressable
              testID="clip-action-nest-confirm"
              accessibilityRole="button"
              accessibilityLabel={`${nestDraft.ids.length}個を複合化`}
              accessibilityState={{ disabled: !nestCandidate?.ok }}
              disabled={!nestCandidate?.ok}
              onPress={() => {
                if (!nestCandidate?.ok) return;
                if (onNestCommit) onNestCommit(nestDraft.trackId, nestDraft.ids, nestCandidate.clipId);
                else {
                  onTracksChange(nestCandidate.tracks);
                  selectClip(nestDraft.trackId, nestCandidate.clipId);
                }
                setNestDraft(null);
              }}
              style={[st.compoundAction, { borderColor: nestCandidate?.ok ? colors.primary : colors.border }]}
            >
              <Text style={{ color: nestCandidate?.ok ? colors.foreground : colors.muted }}>{nestDraft.ids.length}個を複合化</Text>
            </Pressable>
            <Pressable
              testID="clip-action-nest-cancel"
              accessibilityRole="button"
              accessibilityLabel="キャンセル"
              onPress={() => setNestDraft(null)}
              style={[st.compoundAction, { borderColor: colors.border }]}
            >
              <Text style={{ color: colors.foreground }}>キャンセル</Text>
            </Pressable>
          </View>
        </View>
      )}

      {/* Selected clip controls */}
      {!multiSelect && !nestDraft && selectedClipId && (() => {
        const resolved = resolveSelectedClip(tracks, selectedClipId, selectedTrackId);
        if (!resolved) return null;
        const { track: selectedTrack, clip: selectedClip } = resolved;
        if (isTrackLocked(selectedTrack)) {
          return (
            <View style={[st.clipControls, { backgroundColor: colors.background, borderTopColor: colors.border }]}>
              <View style={st.clipControlsHeader}>
                <IconSymbol name="lock.fill" size={14} color={colors.warning} />
                <Text numberOfLines={1} style={[st.clipControlsTitle, { flex: 1, color: colors.muted }]}>
                  {selectedTrack.label} はロック中です
                </Text>
                <Pressable accessibilityRole="button" accessibilityLabel="選択を解除" onPress={() => onClipSelect?.("", "")}>
                  <IconSymbol name="xmark" size={16} color={colors.muted} />
                </Pressable>
              </View>
            </View>
          );
        }

        const compound = isCompoundClip(selectedClip);
        const trackId = selectedTrack.id;
        const clipId = selectedClip.id;
        const canSplit = splitSourceTime(selectedClip, currentTime) !== undefined;

        return (
          <View style={[st.clipControls, { backgroundColor: colors.background, borderTopColor: colors.border }]}>
            <View style={st.clipControlsHeader}>
              <View style={{ flexDirection: "row", flexShrink: 1, minWidth: 0, alignItems: "center", gap: 6 }}>
                <View style={[st.clipColorDot, { backgroundColor: selectedTrack.color }]} />
                <Text style={[st.clipControlsTitle, { color: colors.foreground, flexShrink: 1 }]} numberOfLines={1}>
                  {selectedClip.name}
                </Text>
              </View>
              <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                {/* Split button */}
                {canSplit && (
                  <Pressable
                    onPress={() => splitSelected(trackId, clipId)}
                    style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.primary}15`, borderColor: colors.primary }, pressed && { opacity: 0.7 }]}
                  >
                    <IconSymbol name="divide" size={11} color={colors.primary} />
                    <Text style={{ color: colors.primary, fontSize: 9, fontWeight: "600" }}>分割</Text>
                  </Pressable>
                )}
                {/* Cut button */}
                <Pressable
                  onPress={() => cutClip(trackId, clipId)}
                  style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.warning}15`, borderColor: colors.warning }, pressed && { opacity: 0.7 }]}
                >
                  <IconSymbol name="scissors" size={11} color={colors.warning} />
                  <Text style={{ color: colors.warning, fontSize: 9, fontWeight: "600" }}>カット</Text>
                </Pressable>
                {/* Copy button */}
                <Pressable
                  onPress={() => copyClip(trackId, clipId)}
                  style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.muted}15`, borderColor: colors.muted }, pressed && { opacity: 0.7 }]}
                >
                  <IconSymbol name="doc.on.doc" size={11} color={colors.muted} />
                  <Text style={{ color: colors.muted, fontSize: 9, fontWeight: "600" }}>コピー</Text>
                </Pressable>
                {/* Paste button */}
                {clipboard && (
                  <Pressable
                    onPress={() => pasteClip(trackId)}
                    style={({ pressed }) => [st.actionBtn, { backgroundColor: `${colors.success}15`, borderColor: colors.success }, pressed && { opacity: 0.7 }]}
                  >
                    <IconSymbol name="doc.on.clipboard" size={11} color={colors.success} />
                    <Text style={{ color: colors.success, fontSize: 9, fontWeight: "600" }}>ペースト</Text>
                  </Pressable>
                )}
                {/* Delete button */}
                <Pressable
                  onPress={() => removeTrack(trackId)}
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
            {(compound || selectedTrack.clips.length >= 2) && (
              <View style={st.compoundActions}>
                <Pressable
                  testID={compound ? "clip-action-unnest" : "clip-action-nest"}
                  accessibilityRole="button"
                  accessibilityLabel={compound ? "展開" : "複合化"}
                  onPress={() => {
                    if (compound) {
                      if (onUnnestCommit) onUnnestCommit(trackId, clipId);
                      else {
                        const result = unnestClip(tracks, clipId, trackId);
                        if (!result.ok) return;
                        onTracksChange(result.tracks);
                        selectClip(trackId, result.clipIds[0] ?? "");
                      }
                    } else {
                      nestId.current = `clip_${Date.now()}_${Math.floor(Math.random() * 10000).toString().padStart(4, "0")}`;
                      setNestDraft({ trackId, anchorId: clipId, ids: [clipId] });
                    }
                  }}
                  style={({ pressed }) => [st.compoundAction, { borderColor: colors.border }, pressed && { opacity: 0.7 }]}
                >
                  <Text style={{ color: colors.foreground }}>{compound ? "展開" : "複合化"}</Text>
                </Pressable>
              </View>
            )}
            <View style={st.clipControlsRow}>
              <View style={st.clipControlItem}>
                <Text style={[st.clipControlLabel, { color: colors.muted }]}>速度</Text>
                <View style={st.clipControlBtns}>
                  <Pressable
                    onPress={() => adjustClipSpeed(trackId, clipId, clipSpeed(selectedClip) - 0.25)}
                    style={({ pressed }) => [st.miniBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}
                  >
                    <Text style={{ color: colors.foreground, fontWeight: "700" }}>−</Text>
                  </Pressable>
                  <Text style={[st.clipControlValue, { color: colors.primary }]}>{clipSpeed(selectedClip)}x</Text>
                  <Pressable
                    onPress={() => adjustClipSpeed(trackId, clipId, clipSpeed(selectedClip) + 0.25)}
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
                    onPress={() => adjustClipVolume(trackId, clipId, -0.1)}
                    style={({ pressed }) => [st.miniBtn, { backgroundColor: colors.border }, pressed && { opacity: 0.7 }]}
                  >
                    <Text style={{ color: colors.foreground, fontWeight: "700" }}>−</Text>
                  </Pressable>
                  <Text style={[st.clipControlValue, { color: colors.primary }]}>{Math.round(selectedClip.volume * 100)}%</Text>
                  <Pressable
                    onPress={() => adjustClipVolume(trackId, clipId, 0.1)}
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
                  {formatTime((selectedClip.trimEnd - selectedClip.trimStart) / clipSpeed(selectedClip))}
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
      {(lockedTrackCount > 0 || removableEmptyCount > 0 || audioResetStatus.unlockableSoloCount > 0 ||
        audioResetStatus.unlockableMutedCount > 0 || visibilityStatus.unlockableHiddenCount > 0) && (
        <View style={st.trackActions}>
          {audioResetStatus.unlockableSoloCount > 0 &&
            trackAction("timeline-clear-all-solo", "全ソロ解除", audioResetStatus.unlockableSoloCount, clearAllTrackSolo, colors.warning)}
          {audioResetStatus.unlockableMutedCount > 0 &&
            trackAction("timeline-unmute-all", "全ミュート解除", audioResetStatus.unlockableMutedCount, unmuteAllTracks, colors.error)}
          {lockedTrackCount > 0 &&
            trackAction("timeline-unlock-all-tracks", "全ロック解除", lockedTrackCount, unlockAllTracks, colors.warning)}
          {visibilityStatus.unlockableHiddenCount > 0 &&
            trackAction("timeline-show-all-tracks", "全表示に戻す", visibilityStatus.unlockableHiddenCount, showAllTracks, colors.primary)}
          {removableEmptyCount > 0 &&
            trackAction("timeline-remove-empty-tracks", "空トラック整理", removableEmptyCount, removeEmptyTracks, colors.primary)}
        </View>
      )}
    </View>
  );
}

const FADE_RAMP_STROKE = "rgba(255,255,255,0.85)";
/** Narrowest ramp (px) that still has room for its seconds badge. */
const FADE_BADGE_MIN_WIDTH = 34;
const WEB_FADE_HANDLE_STYLE = { touchAction: "none", userSelect: "none", cursor: "ew-resize" };
/** Narrowest clip (px) that gets draggable fade handles. */
const FADE_HANDLE_MIN_CLIP_WIDTH = 72;
const FADE_HANDLE_SIZE = 12;
/** Touch area around a fade handle (it overlaps the clip's top edge only). */
const FADE_HANDLE_HIT = 24;
/** Closest a handle centre gets to the clip body's edge, so it clears the trim handles. */
const FADE_HANDLE_INSET = 14;

type FadeSide = "in" | "out";
/** Live fade values of the clip whose handle is being dragged. */
type FadePreview = { trackId: string; clipId: string; side: FadeSide; fadeIn: number; fadeOut: number };
type FadeSession = FadePreview & {
  startX: number;
  /** Identifier of the finger that grabbed the handle; null when the platform reports none (mouse). */
  touchId: string | null;
  startFadeIn: number;
  startFadeOut: number;
  /** Pixels per second under the handle: the clip body width over the clip's visual duration. */
  pixelsPerSecond: number;
  visualDuration: number;
};

function formatFadeSeconds(seconds: number): string {
  return `${(Math.round(seconds * 10) / 10).toFixed(1)}s`;
}

const st = StyleSheet.create({
  container: {
    borderTopWidth: 0.5,
  },
  header: {
    flexDirection: "row",
    // Narrow panes wrap the controls below the title instead of clipping them
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 0.5,
  },
  multiButton: {
    minHeight: 44, minWidth: 44, paddingHorizontal: 8, justifyContent: "center", borderRadius: 6, borderWidth: 1,
  },
  headerTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  headerTitleRow: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  truncatedNote: {
    fontSize: 10,
    fontWeight: "600",
  },
  headerActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    flexShrink: 1,
    alignItems: "center",
    justifyContent: "flex-end",
    marginLeft: "auto",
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
  // Trim mode segmented control: 28pt visual height, hitSlop brings it to 44pt
  trimModeGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    flexShrink: 1,
    alignItems: "center",
    gap: 2,
    padding: 2,
    borderRadius: 16,
    borderWidth: 1,
  },
  trimModeOption: {
    height: 28,
    minWidth: 44,
    paddingHorizontal: 10,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  trimModeLabel: {
    fontSize: 11,
  },
  modeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 0.5,
  },
  slipStatus: {
    flex: 1,
    minWidth: 120,
    fontSize: 11,
    fontWeight: "600",
  },
  slipStepButton: {
    height: 28,
    minWidth: 44,
    paddingHorizontal: 8,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  slipBlockedClip: {
    opacity: 0.5,
  },
  noticeAnchor: {
    height: 0,
    zIndex: 200,
  },
  notice: {
    position: "absolute",
    top: 4,
    right: 12,
    maxWidth: "94%",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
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
  centerPlayheadButton: {
    minWidth: 44,
    height: 44,
    paddingHorizontal: 10,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  zoomLabelButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
  },
  zoomLabel: {
    fontSize: 11,
    fontWeight: "600",
    textAlign: "center",
  },
  scrollH: {
    maxHeight: 320,
  },
  areaRow: { flexGrow: 0, flexShrink: 0, height: 48 },
  areaControls: { alignItems: "center", gap: 6, paddingHorizontal: 8 },
  areaButton: {
    minHeight: 44, minWidth: 44, paddingHorizontal: 10, alignItems: "center", justifyContent: "center",
    borderRadius: 8, borderWidth: 1,
  },
  areaText: { fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  areaDuration: { paddingHorizontal: 8, paddingVertical: 5, borderRadius: 6 },
  areaHighlight: { position: "absolute", top: 0, bottom: 0, borderLeftWidth: 2, borderBottomWidth: 2 },
  areaMarker: { position: "absolute", bottom: 0, height: 44, width: 44, alignItems: "center", justifyContent: "flex-end" },
  areaFlag: { fontSize: 10, fontWeight: "700", paddingHorizontal: 4, marginBottom: 2, borderRadius: 3 },
  ruler: {
    position: "relative",
    borderBottomWidth: 0.5,
  },
  // Left-aligned, so the tick sits exactly at its time (where the playhead and markers use x).
  rulerMark: {
    position: "absolute",
    top: 0,
    alignItems: "flex-start",
  },
  rulerLine: {
    width: 1,
    height: 8,
  },
  rulerText: {
    fontSize: 10,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
    marginTop: 1,
    marginLeft: 2,
    opacity: 0.75,
  },
  beatRulerMark: {
    position: "absolute",
    top: 0,
    width: 0,
    alignItems: "center",
  },
  beatRulerDiamond: {
    width: 5,
    height: 5,
    marginTop: 1,
    backgroundColor: BEAT_RULER_COLOR,
    transform: [{ rotate: "45deg" }],
    opacity: 0.9,
  },
  beatRulerTick: {
    width: 1,
    height: 9,
    marginTop: -1,
    backgroundColor: BEAT_RULER_COLOR,
    opacity: 0.65,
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
  markerPole: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 2,
  },
  markerFlag: {
    position: "absolute",
    height: MARKER_ROW_HEIGHT - 2,
    width: MARKER_FLAG_WIDTH,
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 4,
    borderWidth: 1,
  },
  markerFlagRightward: {
    borderTopRightRadius: 8,
    borderBottomRightRadius: 8,
  },
  markerFlagLeftward: {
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
    fontSize: 12,
    fontWeight: "600",
  },
  markerTime: {
    fontSize: 11,
    fontWeight: "500",
  },
  trackRow: {
    flexDirection: "row",
    minHeight: TRACK_ROW_HEIGHT,
    borderBottomWidth: 0.5,
  },
  trackHeader: {
    width: 120,
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderRightWidth: 0.5,
    justifyContent: "center",
  },
  focusedTrackHeader: {
    borderLeftWidth: 3,
    paddingLeft: 3,
  },
  trackSettings: {
    flex: 1,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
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
  // Ripple / roll: stop a web touch drag turning into a scroll (which fires pointercancel)
  trimHandleNoTouchScroll: (Platform.OS === "web" ? { touchAction: "none" } : {}) as any,
  // Slip mode: handles stay visible but dimmed and take no input
  trimHandleDisabled: {
    opacity: 0.35,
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
  compoundActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  compoundAction: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 6,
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
    width: 8,
    height: 8,
    transform: [{ rotate: "45deg" }],
    bottom: 1,
    marginLeft: -4,
    borderWidth: 1,
    borderColor: "rgba(0,0,0,0.55)",
  },
  fadeLayer: {
    ...StyleSheet.absoluteFillObject,
    overflow: "hidden",
  },
  fadeRamp: {
    position: "absolute",
    top: 0,
    bottom: 0,
  },
  // Overlaps the clip's top edge; above the clip body, below nothing the user can reach faster
  fadeHandleHit: {
    position: "absolute",
    top: -8,
    height: FADE_HANDLE_HIT,
    zIndex: 60,
    alignItems: "center",
    justifyContent: "center",
  },
  fadeHandleDot: {
    width: FADE_HANDLE_SIZE,
    height: FADE_HANDLE_SIZE,
    borderRadius: FADE_HANDLE_SIZE / 2,
    borderWidth: 2,
    shadowColor: "#000",
    shadowOpacity: 0.35,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
  fadeHandleDotActive: {
    transform: [{ scale: 1.35 }],
  },
  fadeBadge: {
    position: "absolute",
    top: 1,
    paddingHorizontal: 2,
    borderRadius: 3,
    overflow: "hidden",
    fontSize: 8,
    fontWeight: "700",
    color: "#FFFFFF",
    backgroundColor: "rgba(0,0,0,0.6)",
    fontVariant: ["tabular-nums"],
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
  trackActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 8,
    paddingBottom: 8,
  },
  cleanTracksButton: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    minWidth: 72,
    minHeight: 44,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
  },
  cleanTracksLabel: { fontSize: 11, fontWeight: "600", textAlign: "center" },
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
    ...(Platform.OS === "web" ? { cursor: "grab" as any, touchAction: "none" as any } : {}),
  },
  playheadLine: {
    width: 2,
    flex: 1,
    backgroundColor: PLAYHEAD_COLOR,
  },
});
