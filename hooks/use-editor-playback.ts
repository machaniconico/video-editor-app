import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Platform } from "react-native";
import * as Haptics from "expo-haptics";
import type { VideoPlayer } from "expo-video";

import type { TimelineTrack, VideoProject } from "@/lib/editor-context";
import { applyPreviewRate, createFrameTransport, gateTimingByPreviewRate, readPlayerTime, resolveTiming, type PreviewSourceState } from "@/lib/editor-timing";
import { activeClipPlaybackRate, clipSpeed, mirrorReversedSourceTime, playingSourceAt, resolvePlaybackTimelinePosition, sanitizeSourceTime, timelineToSourceTime } from "@/lib/timeline-seek";
import { resolveSlipSeek, type SlipSeek } from "@/lib/timeline-slip";
import { seekVideoPlayer } from "@/lib/video-player-seek";
import { evaluatePreviewAudioVolume } from "../lib/preview/preview-audio-volume";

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

// Everything a converted position depends on: a change to any of it makes a cached target stale.
function timingSignature(clips: TimelineTrack["clips"]): string {
  return JSON.stringify(clips.map((c) =>
    [c.id, c.trimStart, c.trimEnd, c.timelineOffset, c.speed, c.speedRamp ?? null, c.isReversed === true]));
}

type EditorPlaybackOptions = {
  player: VideoPlayer;
  isPlaying: boolean;
  transport: ReturnType<typeof createFrameTransport>;
  project: VideoProject | null;
  tracks: TimelineTrack[];
  currentPlaybackTime?: number;
  setCurrentPlaybackTime: Dispatch<SetStateAction<number>>;
  shuttleMultiplier?: 1 | 2 | 4;
  /**
   * True while the realtime native preview is shown (SPEC 3A §10): position polling, trim seeks
   * and rate changes stop and the expo player is muted. False keeps the previous behavior.
   */
  suspended?: boolean;
};

export function useEditorPlayback({
  player, isPlaying, transport, project, tracks, currentPlaybackTime = 0, setCurrentPlaybackTime,
  shuttleMultiplier = 1, suspended = false,
}: EditorPlaybackOptions) {
  // Read by the trim effect without re-running it when suspension ends.
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const videoState = useMemo(() => {
    // Find the first visible video track (skip hidden ones)
    const videoTracks = tracks.filter((t) => t.type === "video");
    const visibleVideoTrack = videoTracks.find((t) => !t.isHidden) ?? null;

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

    return {
      speed: videoSpeed,
      trimStart: sanitizeSourceTime(videoTrimStart),
      trimEnd: sanitizeSourceTime(videoTrimEnd),
      videoHidden,
      activeVideoUri,
      hasVideoClips: (visibleVideoTrack?.clips.length ?? 0) > 0,
    };
  }, [tracks, project?.duration, project?.videoUri]);
  const audioState = useMemo(
    () => evaluatePreviewAudioVolume(tracks, currentPlaybackTime),
    [tracks, currentPlaybackTime],
  );
  const effectivePlayerState = { ...videoState, ...audioState };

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
  const clipPlaybackRate = useMemo(() => {
    const videoTrack = tracks.find((t) => t.type === "video" && !t.isHidden);
    return activeClipPlaybackRate(videoTrack?.clips ?? [], activeVideoClipId, effectivePlayerState.speed);
  }, [tracks, activeVideoClipId, effectivePlayerState.speed]);
  const playbackRate = shuttleMultiplier === 1 ? clipPlaybackRate
    : Math.min(16, Math.max(0.25, clipPlaybackRate * shuttleMultiplier));

  // A clip rate the preview refused (it then plays at 1x). Only the preview changes: the stored
  // clip speed is never touched.
  const [rateRefusal, setRateRefusal] = useState<{
    player: typeof player; rate: number; multiplier: typeof shuttleMultiplier;
  } | null>(null);

  // Apply speed changes to player (rate of the clip being played)
  useEffect(() => {
    if (suspended || !player || !Number.isFinite(playbackRate) || playbackRate <= 0) return;
    // On iOS, assigning playbackRate sets AVPlayer.rate and starts a paused player, so only
    // assign while playing. isPlaying is always scoped to the current player instance.
    let assignPlayer = Platform.OS === "web";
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
    setRateRefusal(applied ? null : { player, rate: playbackRate, multiplier: shuttleMultiplier });
  }, [player, isPlaying, playbackRate, shuttleMultiplier, getWebVideoElement, suspended]);

  const applyPreviewVolume = useCallback(() => {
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
  useEffect(() => applyPreviewVolume(), [applyPreviewVolume]);

  // Set by a slip commit for the effects below. `seek` is null when the slipped clip is not
  // the one the preview player shows, so the player must not move at all.
  const slipSeekRef = useRef<{ seek: SlipSeek | null } | null>(null);

  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  // The play state whose mapping the player's position is in. A reversed clip shows its true
  // frame while paused but previews forward while playing, so this lags isPlaying until the
  // position has been converted.
  const positionPlayingRef = useRef(isPlaying);
  // Converted position whose seek was rejected. Retried as is: the player keeps moving meanwhile,
  // so reading and mirroring it again would move the playhead. `key` is the clips' timing
  // signature: after an edit the target is computed again from the playhead.
  const pendingTargetSourceRef = useRef<{ key: string; clipId: string | null; sourceTime: number } | null>(null);
  // Jump across a cut whose seek was rejected: the player is still in the outgoing clip while the
  // playhead is already in the incoming one. `key` as above.
  const pendingCutSeekRef = useRef<{ key: string; clipId: string | null; sourceTime: number } | null>(null);
  const commitPosition = useCallback((playing: boolean) => {
    positionPlayingRef.current = playing;
    pendingTargetSourceRef.current = null;
    pendingCutSeekRef.current = null;
  }, []);
  // Last known playhead position, to convert from when the player cannot be read.
  const lastTimelineTimeRef = useRef(0);

  // Set once the user positions the player, so the delayed initial seek leaves it alone.
  const hasExplicitSeekRef = useRef(false);
  const markExplicitSeek = useCallback(() => {
    hasExplicitSeekRef.current = true;
    pendingTargetSourceRef.current = null;
    pendingCutSeekRef.current = null;
  }, []);
  // Seek to timeline 0: a reversed clip starts at trimEnd while paused, trimStart while playing.
  // `delayedInit` is the late mount-time seek: it never overrides the user and skips source 0.
  const seekToStart = useCallback(({ delayedInit = false } = {}) => {
    if (!player || (delayedInit && hasExplicitSeekRef.current)) return;
    const videoTrack = tracksRef.current.find((t) => t.type === "video" && !t.isHidden);
    const { clip, sourceTime } = timelineToSourceTime(videoTrack?.clips ?? [], 0, isPlayingRef.current);
    if (delayedInit && sourceTime <= 0) return;
    if (clip) setActiveVideoClip(clip.id);
    pendingCutSeekRef.current = null;
    lastTimelineTimeRef.current = 0;
    if (seekVideoPlayer(sourceTime, player, getWebVideoElement())) commitPosition(isPlayingRef.current);
  }, [player, getWebVideoElement, setActiveVideoClip, commitPosition]);

  // Back to the start when a player, project or video loads, or the first clips arrive. Editing
  // loaded clips (split, trim, slip) changes their ids and trims but must keep the playhead.
  useEffect(() => {
    hasExplicitSeekRef.current = false;
    pendingTargetSourceRef.current = null;
    pendingCutSeekRef.current = null;
    lastTimelineTimeRef.current = 0;
    if (suspendedRef.current) return;
    seekToStart();
  }, [seekToStart, project?.id, project?.videoUri, effectivePlayerState.activeVideoUri, effectivePlayerState.hasVideoClips]);

  // A slip of the previewed clip seeks within its new source range so the timeline playhead
  // stays put. The plan only belongs to the very next tracks change.
  useEffect(() => {
    const slip = slipSeekRef.current;
    slipSeekRef.current = null;
    if (!slip?.seek || !player) return;
    const sourceTime = resolveSlipSeek(slip.seek, tracks);
    if (sourceTime === null) return;
    if (seekVideoPlayer(sourceTime, player, getWebVideoElement())) commitPosition(isPlayingRef.current);
    lastTimelineTimeRef.current = slip.seek.timelineTime;
    setCurrentPlaybackTime(slip.seek.timelineTime);
  }, [tracks, player, getWebVideoElement, setCurrentPlaybackTime, commitPosition]);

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
  const currentRefusal = rateRefusal?.player === player ? rateRefusal : null;
  const timing = gateTimingByPreviewRate(resolvedTiming, currentRefusal?.multiplier === 1 ? currentRefusal.rate : null);
  const shuttleRateRefused = shuttleMultiplier > 1 && currentRefusal?.multiplier === shuttleMultiplier
    && currentRefusal.rate === playbackRate;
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

  // On each play / pause switch, convert the position so the playhead stays put. The switch is
  // only committed once that succeeds; until then the polling loop retries it.
  const syncPlayPosition = useCallback(() => {
    // Nothing to convert, also when the play state flipped back before a retry succeeded.
    if (positionPlayingRef.current === isPlaying) {
      pendingTargetSourceRef.current = null;
      return;
    }
    if (player && !suspendedRef.current) {
      const videoTrack = tracks.find((t) => t.type === "video" && !t.isHidden);
      const clips = videoTrack?.clips ?? [];
      const activeId = activeVideoClipIdRef.current;
      const activeClip = clips.find((c) => c.id === activeId);
      const videoEl = getWebVideoElement();
      const key = timingSignature(clips);
      let pending = pendingTargetSourceRef.current;
      if (pending?.key !== key) {
        // The player's position no longer belongs to the playhead: the playing clip was replaced
        // (e.g. split), a jump across a cut is still pending, or the clips were edited while a
        // conversion was waiting. Convert from the playhead instead.
        const fromPlayhead = pending !== null || pendingCutSeekRef.current !== null || (activeId !== null && !activeClip);
        const clip = activeClip ?? clips[0];
        const time = lastTimelineTimeRef.current;
        pending = null;
        if (clip && fromPlayhead) {
          const target = isPlaying ? playingSourceAt(clips, time) : timelineToSourceTime(clips, time);
          pending = { key, clipId: target.clip?.id ?? null, sourceTime: target.sourceTime };
        } else if (clip && (isPlaying || clip.isReversed)) {
          const currentTime = readPlayerTime(videoEl ?? player);
          if (isPlaying) {
            // Resume from the paused playhead, not the player: a paused player can drift past a
            // cut. On a cut playback continues with the incoming clip, not the outgoing one's end.
            const target = playingSourceAt(clips, time);
            // Inside a forward clip the player is already in place.
            if (clip.isReversed || target.clip?.id !== clip.id) {
              pending = { key, clipId: target.clip?.id ?? null, sourceTime: target.sourceTime };
            }
          } else {
            const sourceTime = currentTime === null
              ? timelineToSourceTime([clip], time).sourceTime
              : mirrorReversedSourceTime(clip, currentTime);
            pending = { key, clipId: clip.id, sourceTime };
          }
          // Fix the target now: the player may move before it can be read again.
          if (pending && currentTime === null) {
            pendingTargetSourceRef.current = pending;
            return;
          }
        }
        pendingTargetSourceRef.current = pending;
      }
      if (pending) {
        if (!seekVideoPlayer(pending.sourceTime, player, videoEl)) return;
        if (pending.clipId !== null) setActiveVideoClip(pending.clipId);
      }
    }
    commitPosition(isPlaying);
  }, [isPlaying, player, tracks, getWebVideoElement, setActiveVideoClip, commitPosition]);
  useEffect(() => syncPlayPosition(), [syncPlayPosition]);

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
        // An unconverted position would map to the wrong time. Convert it now and report it on
        // the next tick, once the player has moved.
        if (positionPlayingRef.current !== isPlaying) {
          syncPlayPosition();
          return;
        }
        // A held frame step / seek target wins over the player's rounded or not-yet-updated
        // report. It also suspends trim enforcement, since isPlaying can lag a step's pause.
        if (timingMap && transport.hasClaim()) {
          const held = transport.observe(player, timingMap);
          if (held !== null && transport.hasClaim()) {
            lastTimelineTimeRef.current = held;
            setCurrentPlaybackTime(held);
            return;
          }
        }
        const videoTrack = tracks.find((t) => t.type === "video" && !t.isHidden);
        const clips = videoTrack?.clips ?? [];
        // The playing clip was replaced (e.g. split). Reversed pieces preview other source ranges,
        // so the player's position no longer maps to the playhead: keep the playhead, move the player.
        const activeId = activeVideoClipIdRef.current;
        if (isPlaying && activeId !== null && clips.length > 0 && !clips.some((c) => c.id === activeId)) {
          const { clip, sourceTime } = playingSourceAt(clips, lastTimelineTimeRef.current);
          // A rejected seek leaves the old id in place, so the next tick retries.
          if (clip && seekVideoPlayer(sourceTime, player, videoEl)) {
            setActiveVideoClip(clip.id);
            pendingCutSeekRef.current = null;
            setCurrentPlaybackTime(lastTimelineTimeRef.current);
          }
          return;
        }
        // Finish a rejected jump across a cut before mapping the position: the player is still in
        // the outgoing clip.
        let cut = pendingCutSeekRef.current;
        if (cut) {
          const key = timingSignature(clips);
          if (cut.key !== key) {
            // Edited since the jump was rejected: aim again from the playhead.
            const { clip, sourceTime } = playingSourceAt(clips, lastTimelineTimeRef.current);
            cut = clip ? { key, clipId: clip.id, sourceTime } : null;
            pendingCutSeekRef.current = cut;
          }
        }
        if (cut && isPlaying) {
          if (seekVideoPlayer(cut.sourceTime, player, videoEl)) {
            if (cut.clipId !== null) setActiveVideoClip(cut.clipId);
            pendingCutSeekRef.current = null;
          }
          setCurrentPlaybackTime(lastTimelineTimeRef.current);
          return;
        }
        // Bounds are enforced only while playing.
        const pos = resolvePlaybackTimelinePosition(currentTime, clips, activeVideoClipIdRef.current, isPlaying);
        if (pos.seekSourceTime !== undefined && !seekVideoPlayer(pos.seekSourceTime, player, videoEl)) {
          // The active clip only advances once the player has followed.
          pendingCutSeekRef.current = { key: timingSignature(clips), clipId: pos.clip?.id ?? null, sourceTime: pos.seekSourceTime };
        } else if (pos.clip && pos.clip.id !== activeVideoClipIdRef.current) {
          setActiveVideoClip(pos.clip.id);
        }
        lastTimelineTimeRef.current = pos.timelineTime;
        setCurrentPlaybackTime(pos.timelineTime);
      } catch (e) {
        // ignore
      }
    }, 100);
    return () => clearInterval(interval);
  }, [player, isPlaying, getWebVideoElement, tracks, setActiveVideoClip, timingMap, transport, setCurrentPlaybackTime, suspended, syncPlayPosition]);

  // Null also while the player's position is unreadable: no readout or frame stepping.
  const transportMap = timeUnreadable ? null : timingMap;

  // Seek by timeline time: the player runs on source time, so apply the inverse of the
  // playhead conversion above. With a frame mapping the transport holds the exact target;
  // otherwise (several clips, speed curve, ...) the clip under `time` is sought directly.
  const seekToTimelineTime = useCallback((time: number) => {
    const videoTrack = tracks.find((t) => t.type === "video" && !t.isHidden);
    const clips = videoTrack?.clips ?? [];
    const playing = isPlayingRef.current;
    const { clip, sourceTime } = playing ? playingSourceAt(clips, time) : timelineToSourceTime(clips, time);
    // Only an accepted seek changes anything: after a rejected one the player is still where it
    // was, so the active clip, playhead and any pending conversion must stand.
    let sought: number | null;
    if (transportMap) {
      sought = transport.seek(player, transportMap, time);
    } else {
      transport.cancel();
      sought = seekVideoPlayer(sourceTime, player, getWebVideoElement()) ? sanitizeSourceTime(time) : null;
    }
    if (sought === null) return;
    if (clip) setActiveVideoClip(clip.id);
    markExplicitSeek();
    // An accepted seek replaces any position still waiting for conversion.
    commitPosition(playing);
    lastTimelineTimeRef.current = sought;
    setCurrentPlaybackTime(sought);
  }, [player, getWebVideoElement, tracks, setActiveVideoClip, transport, transportMap, setCurrentPlaybackTime, markExplicitSeek, commitPosition]);

  const stepFrame = useCallback((direction: -1 | 1) => {
    if (!transportMap) return;
    const time = transport.step(player, transportMap, direction);
    if (time !== null) {
      markExplicitSeek();
      lastTimelineTimeRef.current = time;
      setCurrentPlaybackTime(time);
    }
  }, [player, transport, transportMap, setCurrentPlaybackTime, markExplicitSeek]);


  const togglePlay = useCallback(() => {
    if (Platform.OS !== "web") {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    }
    const video = getWebVideoElement();
    if (video ? !video.paused : isPlaying) {
      player.pause();
    } else {
      transport.cancel();
      player.play();
    }
  }, [isPlaying, player, transport, getWebVideoElement]);

  return {
    applyPreviewVolume,
    effectivePlayerState, getWebVideoElement, activeVideoClipIdRef, slipSeekRef,
    transportMap, timing, timeUnreadable, shuttleRateRefused, seekToStart, seekToTimelineTime, stepFrame, togglePlay,
  };
}
