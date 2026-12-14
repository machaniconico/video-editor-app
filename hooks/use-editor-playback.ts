import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Platform } from "react-native";
import * as Haptics from "expo-haptics";
import type { VideoPlayer } from "expo-video";

import type { TimelineTrack, VideoProject } from "@/lib/editor-context";
import { applyPreviewRate, createFrameTransport, gateTimingByPreviewRate, readPlayerTime, resolveTiming, type PreviewSourceState } from "@/lib/editor-timing";
import { activeClipPlaybackRate, clipSpeed, resolvePlaybackTimelinePosition, sanitizeSourceTime, timelineToSourceTime } from "@/lib/timeline-seek";
import { resolveSlipSeek, type SlipSeek } from "@/lib/timeline-slip";
import { seekVideoPlayer } from "@/lib/video-player-seek";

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


type EditorPlaybackOptions = {
  player: VideoPlayer;
  isPlaying: boolean;
  transport: ReturnType<typeof createFrameTransport>;
  project: VideoProject | null;
  tracks: TimelineTrack[];
  setCurrentPlaybackTime: Dispatch<SetStateAction<number>>;
  /**
   * True while the realtime native preview is shown (SPEC 3A §10): position polling, trim seeks
   * and rate changes stop and the expo player is muted. False keeps the previous behavior.
   */
  suspended?: boolean;
};

export function useEditorPlayback({
  player, isPlaying, transport, project, tracks, setCurrentPlaybackTime, suspended = false,
}: EditorPlaybackOptions) {
  // Read by the trim effect without re-running it when suspension ends.
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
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
    if (suspended || !player || !Number.isFinite(playbackRate) || playbackRate <= 0) return;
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
  }, [player, isPlaying, playbackRate, getWebVideoElement, suspended]);

  // Apply volume changes to player
  useEffect(() => {
    if (!player) return;
    try {
      player.volume = effectivePlayerState.volume;
      player.muted = effectivePlayerState.muted || suspended;
    } catch (e) { /* ignore */ }
    // Also apply directly to DOM video element on Web
    const videoEl = getWebVideoElement();
    if (videoEl) {
      videoEl.volume = effectivePlayerState.volume;
      videoEl.muted = effectivePlayerState.muted || suspended;
    }
  }, [player, effectivePlayerState.volume, effectivePlayerState.muted, getWebVideoElement, suspended]);

  // Set by a slip commit for the effects below. `seek` is null when the slipped clip is not
  // the one the preview player shows, so the player must not move at all.
  const slipSeekRef = useRef<{ seek: SlipSeek | null } | null>(null);

  // Apply trim changes: seek to trimStart when trim changes. A slip is handled below instead.
  useEffect(() => {
    if (!player || slipSeekRef.current || suspendedRef.current) return;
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
  }, [tracks, player, getWebVideoElement, setCurrentPlaybackTime]);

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
    if (!player || suspended) return;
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
  }, [player, isPlaying, getWebVideoElement, tracks, setActiveVideoClip, timingMap, transport, setCurrentPlaybackTime, suspended]);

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
  }, [player, getWebVideoElement, tracks, setActiveVideoClip, transport, transportMap, setCurrentPlaybackTime]);

  const stepFrame = useCallback((direction: -1 | 1) => {
    if (!transportMap) return;
    const time = transport.step(player, transportMap, direction);
    if (time !== null) setCurrentPlaybackTime(time);
  }, [player, transport, transportMap, setCurrentPlaybackTime]);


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

  return {
    effectivePlayerState, getWebVideoElement, activeVideoClipIdRef, slipSeekRef,
    transportMap, timing, timeUnreadable, seekToTimelineTime, stepFrame, togglePlay,
  };
}
