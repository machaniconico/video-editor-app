import type { TimelineClip, VideoProject } from "./editor-context";
import { createRegionTracker, rgbaToLumaFrame, type LumaFrame, type TrackingRegion, type TrackOptions, type TrackResult } from "./motion-tracking";
import { decodePngToRgba } from "./png-decode";
import { frameIndexAt, PREVIEW_SETTINGS } from "./preview/paused-frame";
import { buildRenderPlan } from "./render-plan";
import { mapSourceToTimelineTime, mapTimelineToSourceTime } from "./speed-ramp";
import { sanitizeClipTiming } from "./timeline-seek";

const MAX_SAMPLES = 120;
const WEB_MEDIA_TIMEOUT_MS = 10_000;
const WEB_FRAME_MAX_SIDE = 854;
const NATIVE_BUSY_RETRY_MS = 250;
let lastOutputId = 0;

export interface FrameProvider {
  /** Read one frame using clip-local source seconds in playback order. */
  getFrame(timeSec: number, signal?: AbortSignal): Promise<LumaFrame | null>;
  dispose?(): void | Promise<void>;
}

export interface ClipMotionTrackingOptions extends TrackOptions {
  project: VideoProject;
  clip: TimelineClip;
  initialRegion: TrackingRegion;
  startTimeSec: number;
  sampleIntervalSec?: number;
  provider?: FrameProvider;
}

function cancelled(): TrackResult {
  return { samples: [], averageConfidence: 0, lostCount: 0, cancelled: true };
}

function trimLength(clip: TimelineClip) {
  const length = clip.trimEnd - clip.trimStart;
  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(clip.trimStart) || clip.trimStart < 0) {
    throw new Error("追跡するクリップの範囲が無効です。");
  }
  return length;
}

function sampleTimes(start: number, end: number, requestedInterval?: number): number[] {
  const interval = requestedInterval !== undefined && Number.isFinite(requestedInterval)
    ? Math.max(0.1, Math.min(1, requestedInterval)) : 0.25;
  const span = end - start;
  if (span <= 0) return [end];
  const fullSteps = Math.max(1, Math.ceil(span / interval - 1e-9));
  const count = Math.min(MAX_SAMPLES - 1, fullSteps);
  const step = fullSteps > count ? span / count : interval;
  return [...Array.from({ length: count }, (_, i) => start + step * i), end];
}

function unavailable() {
  return new Error("この環境では動画のフレームを取得できないため、追跡を開始できません。");
}

function abortError() {
  const error = new Error("追跡はキャンセルされました。");
  error.name = "AbortError";
  return error;
}

function mediaReady(video: HTMLVideoElement, begin: () => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const events = ["loadeddata", "canplay", "seeked", "error"];
    const timeout = setTimeout(() => finish(new Error("動画フレームの読み込みがタイムアウトしました。")), WEB_MEDIA_TIMEOUT_MS);
    function finish(error?: unknown) {
      clearTimeout(timeout);
      events.forEach((event) => video.removeEventListener(event, check));
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    }
    function abort() {
      finish(abortError());
    }
    function check() {
      if (video.error) finish(new Error("動画フレームを読み込めませんでした。"));
      else if (!video.seeking && video.readyState >= 2) finish();
    }
    if (signal?.aborted) {
      abort();
      return;
    }
    events.forEach((event) => video.addEventListener(event, check));
    signal?.addEventListener("abort", abort, { once: true });
    try {
      begin();
      check();
    } catch (error) {
      finish(error);
    }
  });
}

function webProvider(clip: TimelineClip, maxAnalysisWidth?: number): FrameProvider {
  if (typeof document === "undefined") throw unavailable();
  const video = document.createElement("video");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw unavailable();
  video.crossOrigin = "anonymous";
  video.preload = "auto";
  video.muted = true;
  video.playsInline = true;

  let loaded = false;
  return {
    async getFrame(timeSec, signal) {
      if (!loaded) {
        await mediaReady(video, () => { video.src = clip.sourceUri; }, signal);
        loaded = true;
      }
      const end = Number.isFinite(video.duration) ? Math.min(video.duration, clip.trimEnd) : clip.trimEnd;
      // currentTime at the media end may advance the element to an empty/end state.
      const sourceTime = clip.isReversed ? clip.trimEnd - timeSec : clip.trimStart + timeSec;
      const target = Math.max(clip.trimStart, Math.min(sourceTime, end - 0.001));
      await mediaReady(video, () => {
        if (Math.abs(video.currentTime - target) > 1e-6) video.currentTime = target;
      }, signal);
      if (signal?.aborted) return null;
      const { videoWidth, videoHeight } = video;
      if (!videoWidth || !videoHeight || end <= clip.trimStart) throw new Error("追跡範囲に動画フレームがありません。");
      const scale = Math.min(1, WEB_FRAME_MAX_SIDE / Math.max(videoWidth, videoHeight));
      const width = Math.max(1, Math.round(videoWidth * scale));
      const height = Math.max(1, Math.round(videoHeight * scale));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      try {
        context.drawImage(video, 0, 0, width, height);
        const { data } = context.getImageData(0, 0, width, height);
        const rgba = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        return { ...rgbaToLumaFrame(rgba, width, height, timeSec, maxAnalysisWidth), frameAspect: videoWidth / videoHeight };
      } catch (error) {
        throw new Error("動画の画像データを取得できませんでした。", { cause: error });
      }
    },
    dispose() {
      video.pause();
      video.removeAttribute("src");
      video.load();
      canvas.width = canvas.height = 0;
    },
  };
}

function isolatedRenderPlan(project: VideoProject, clip: TimelineClip) {
  const { id, sourceUri, name, duration, trimStart, trimEnd } = clip;
  const isolated: TimelineClip = { id, sourceUri, name, duration, trimStart, trimEnd, speed: 1, volume: 0, timelineOffset: 0 };
  const plan = buildRenderPlan({
    ...project,
    videoUri: sourceUri,
    trimStart,
    trimEnd,
    speed: 1,
    filter: null,
    colorAdjustments: undefined,
    adjustmentLayers: [],
    effects: [],
    textOverlay: null,
    textOverlays: [],
    stickers: [],
    bgmTrack: null,
    voiceOvers: [],
    tracks: [{ id: "tracking-video", type: "video", label: "", clips: [isolated], isMuted: true, isSolo: false, volume: 0, color: "" }],
  }, PREVIEW_SETTINGS, { omit: "v2" });
  return { ...plan, audioLayers: [], texts: [] };
}

async function nativeProvider(options: ClipMotionTrackingOptions): Promise<FrameProvider> {
  const { project, clip, signal, maxAnalysisWidth } = options;
  const { default: native } = await import("../modules/native-export");
  if (native?.renderFrameVersion !== 1 || typeof native.renderFrame !== "function") throw unavailable();
  const renderFrame = native.renderFrame.bind(native);
  const { File, Paths } = await import("expo-file-system");
  const plan = isolatedRenderPlan(project, clip);
  let frameAspect: number | null = null;

  function remove(uri: string) {
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch {
      // A cache cleanup failure should not hide a frame error or cancellation.
    }
  }

  if (!signal?.aborted) {
    try {
      // Match the oriented source aspect so tracking percentages describe the
      // fitted picture, even when its aspect differs from the project's canvas.
      const { getThumbnailAsync } = await import("expo-video-thumbnails");
      if (signal?.aborted) throw abortError();
      const { uri, width, height } = await getThumbnailAsync(clip.sourceUri, { time: Math.floor(clip.trimStart * 1000), quality: 0.1 });
      remove(uri);
      if (width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)) {
        frameAspect = width / height;
        const scale = Math.min(plan.output.width / width, plan.output.height / height);
        plan.output.width = Math.max(2, 2 * Math.round(width * scale / 2));
        plan.output.height = Math.max(2, 2 * Math.round(height * scale / 2));
      }
    } catch {
      // Native frame rendering can still decode media that the optional probe cannot open.
    }
  }
  const json = JSON.stringify(plan);
  return {
    async getFrame(timeSec, frameSignal) {
      const clipTime = clip.isReversed ? plan.output.durationSec - timeSec : timeSec;
      const index = frameIndexAt(clipTime, plan.output.fps, plan.output.durationSec);
      if (index === null) throw new Error("追跡範囲に動画フレームがありません。");
      if (frameSignal?.aborted) return null;
      lastOutputId = Math.max(Date.now(), lastOutputId + 1);
      const id = `motion-track-${lastOutputId}`;
      const output = new File(Paths.cache, `tracking_frame_${lastOutputId}.png`);
      const cancel = () => {
        void Promise.resolve().then(() => native.cancelFrame?.(id)).catch(() => undefined);
      };
      frameSignal?.addEventListener("abort", cancel, { once: true });
      try {
        let image;
        try {
          image = await renderFrame(json, index, output.uri, id);
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code !== "E_BUSY" || frameSignal?.aborted) throw error;
          // Let an in-flight preview frame release the shared native renderer.
          await new Promise<void>((resolve) => setTimeout(resolve, NATIVE_BUSY_RETRY_MS));
          if (frameSignal?.aborted) return null;
          image = await renderFrame(json, index, output.uri, id);
        }
        if (frameSignal?.aborted) return null;
        if (image.uri !== output.uri || image.frameIndex !== index) throw new Error("Unexpected native frame result");
        const { width, height, rgba } = decodePngToRgba(await output.bytes());
        if (frameSignal?.aborted) return null;
        return { ...rgbaToLumaFrame(rgba, width, height, timeSec, maxAnalysisWidth), frameAspect };
      } catch (error) {
        if (frameSignal?.aborted) return null;
        throw new Error("動画フレームを解析できませんでした。", { cause: error });
      } finally {
        frameSignal?.removeEventListener("abort", cancel);
        remove(output.uri);
      }
    },
  };
}

export async function runClipMotionTracking(options: ClipMotionTrackingOptions): Promise<TrackResult> {
  const { clip, initialRegion, startTimeSec, sampleIntervalSec, signal } = options;
  let { provider } = options;
  try {
    if (signal?.aborted) return cancelled();
    const duration = trimLength(clip);
    if (!Number.isFinite(startTimeSec)) throw new Error("追跡の開始位置が無効です。");
    const start = Math.min(duration, Math.max(0, startTimeSec));
    const times = sampleTimes(start, duration, sampleIntervalSec);
    if (!provider) {
      if (!clip.sourceUri || clip.compound) throw new Error("このクリップから追跡用の動画を取得できません。");
      const { Platform } = await import("react-native");
      if (Platform.OS === "web") provider = webProvider(clip, options.maxAnalysisWidth);
      else if (Platform.OS === "ios" || Platform.OS === "android") provider = await nativeProvider(options);
      else throw unavailable();
    }

    const tracker = createRegionTracker(initialRegion, times.length, options);
    let frameAspect: number | undefined;
    for (const time of times) {
      if (signal?.aborted) return cancelled();
      const frame = await provider.getFrame(time, signal);
      if (signal?.aborted) return cancelled();
      if (!frame) throw new Error("追跡範囲に動画フレームがありません。");
      if (time === start) {
        const aspect = frame.frameAspect === undefined ? frame.width / frame.height : frame.frameAspect;
        if (aspect !== null && Number.isFinite(aspect) && aspect > 0) frameAspect = aspect;
      }
      tracker.addFrame({ ...frame, timeSec: time });
    }
    if (signal?.aborted) return cancelled();
    return { ...tracker.result(), frameAspect };
  } catch (error) {
    if (signal?.aborted) return cancelled();
    throw error;
  } finally {
    try {
      await provider?.dispose?.();
    } catch {
      // Keep the tracking result or the original frame error if cleanup fails.
    }
  }
}

/** Convert between editor keyframe time and the sampled source time along playback order. */
export async function runTimelineMotionTracking(options: ClipMotionTrackingOptions): Promise<TrackResult> {
  const { clip, startTimeSec } = options;
  const span = clip.trimEnd - clip.trimStart;
  const { speed, speedRamp } = sanitizeClipTiming(clip);
  const sourceStart = Number.isFinite(startTimeSec) && speedRamp
    ? mapTimelineToSourceTime(startTimeSec, span, speedRamp)
    : startTimeSec * speed;
  const result = await runClipMotionTracking({ ...options, startTimeSec: sourceStart });
  return {
    ...result,
    samples: result.samples.map((sample) => ({
      ...sample,
      timeSec: speedRamp ? mapSourceToTimelineTime(sample.timeSec, span, speedRamp) : sample.timeSec / speed,
    })),
  };
}
