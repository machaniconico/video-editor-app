import { resolveAdjustmentAtTime } from "./adjustment-layers";
import type { ColorAdjustments, VideoProject } from "./editor-context";
import { decodeU8RgbBase64ToCubeLut, sampleCubeLut } from "./engine/cube-lut";
import { decodePngToRgba } from "./png-decode";
import { frameIndexAt, PREVIEW_SETTINGS } from "./preview/paused-frame";
import { AUDIO_PAN_FEATURE, AUDIO_DUCK_FEATURE, AUDIO_FEATURES, buildRenderPlan, checkPlanSupport, omitReverse, PlanError } from "./render-plan";
import { bakeProjectLook } from "./render-plan/look";
import { resolveOutputSize } from "./render-plan/size";
import { computeVideoScopes, type VideoScopesResult } from "./video-scopes";

/** 解析フレームの長辺。PNG を JS で展開するので小さく保つ。 */
const ANALYSIS_MAX_SIDE = 320;
const NATIVE_BUSY_RETRY_MS = 250;
const NATIVE_BUSY_RETRIES = 3;
const WEB_POLL_MS = 50;
const WEB_POLL_LIMIT = 40;
/** 表示中の `<video>` を流用してよい、再生位置の許容誤差(ソース秒)。 */
const WEB_TIME_TOLERANCE_SEC = 0.25;
let lastOutputId = 0;

export type VideoScopesSample = { ok: true; scopes: VideoScopesResult } | { ok: false; reason: string };

export interface SampleVideoScopesOptions {
  project: VideoProject;
  timeSec: number;
  colorAdjustments?: ColorAdjustments;
  signal?: AbortSignal;
}

const failure = (reason: string): VideoScopesSample => ({ ok: false, reason });
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function sampleNative(project: VideoProject, timeSec: number, signal?: AbortSignal): Promise<VideoScopesSample> {
  const { default: native } = await import("../modules/native-export");
  if (native?.renderFrameVersion !== 1 || typeof native.renderFrame !== "function") return failure("unavailable");
  const { File, Paths } = await import("expo-file-system");
  if (signal?.aborted) return failure("aborted");

  const full = resolveOutputSize(project.aspectRatio, PREVIEW_SETTINGS.quality);
  const customWidth = 2 * Math.round((full.width * ANALYSIS_MAX_SIDE) / Math.max(full.width, full.height) / 2);
  const built = buildRenderPlan(project, { ...PREVIEW_SETTINGS, customWidth }, { omit: omitReverse([]) });
  // A still frame carries no audio, so it must not require the audio features.
  const audio: readonly string[] = [AUDIO_PAN_FEATURE, AUDIO_DUCK_FEATURE, ...AUDIO_FEATURES];
  const plan = { ...built, requires: built.requires?.filter((feature) => !audio.includes(feature)), audioLayers: [] };
  if (checkPlanSupport(plan, Array.isArray(native.capabilities) ? native.capabilities : []).length) {
    return failure("unsupported");
  }
  const index = frameIndexAt(timeSec, plan.output.fps, plan.output.durationSec);
  if (index === null) return failure("empty");

  lastOutputId = Math.max(Date.now(), lastOutputId + 1);
  const id = `video-scope-${lastOutputId}`;
  const output = new File(Paths.cache, `scope_frame_${lastOutputId}.png`);
  const cancel = () => {
    void Promise.resolve().then(() => native.cancelFrame?.(id)).catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const json = JSON.stringify(plan);
    let image;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return failure("aborted");
      try {
        image = await native.renderFrame(json, index, output.uri, id);
        break;
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== "E_BUSY") throw error;
        // The paused preview shares the native renderer and has priority.
        if (attempt >= NATIVE_BUSY_RETRIES) return failure("busy");
        await delay(NATIVE_BUSY_RETRY_MS);
      }
    }
    if (signal?.aborted) return failure("aborted");
    if (image.uri !== output.uri || image.frameIndex !== index) return failure("failed");
    const { width, height, rgba } = decodePngToRgba(await output.bytes());
    if (signal?.aborted) return failure("aborted");
    return { ok: true, scopes: computeVideoScopes(rgba, width, height) };
  } finally {
    signal?.removeEventListener("abort", cancel);
    try {
      if (output.exists) output.delete();
    } catch {
      // A cache cleanup failure should not hide the frame result.
    }
  }
}

/** Web のプレビュー映像には色調整が乗らないので、書き出しと同じ LUT を画素へ適用する。 */
function applyProjectLook(rgba: Uint8ClampedArray, project: VideoProject, timeSec: number) {
  const { filter, colorAdjustments } = resolveAdjustmentAtTime(project.adjustmentLayers, timeSec, {
    filter: project.filter,
    colorAdjustments: project.colorAdjustments,
  });
  const baked = bakeProjectLook(filter, colorAdjustments);
  if (!baked) return;
  const lut = decodeU8RgbBase64ToCubeLut(baked.data, baked.size);
  if (!lut) throw new Error("Invalid baked LUT");
  for (let i = 0; i < rgba.length; i += 4) {
    const [r, g, b] = sampleCubeLut(lut, [rgba[i] / 255, rgba[i + 1] / 255, rgba[i + 2] / 255]);
    rgba[i] = r * 255;
    rgba[i + 1] = g * 255;
    rgba[i + 2] = b * 255;
  }
}

/**
 * Web で読むべき映像ソースと秒。ネイティブと同じ render plan と最終フレームへのクランプを使う。
 * 解析できる映像がなければ null(空のタイムラインは `PlanError` を投げる)。
 */
function resolveWebTarget(project: VideoProject, timeSec: number) {
  const plan = buildRenderPlan(project, PREVIEW_SETTINGS, { omit: omitReverse([]) });
  const { fps, durationSec } = plan.output;
  const index = frameIndexAt(timeSec, fps, durationSec);
  if (index === null) return null;
  const time = index / fps;
  const segment = plan.videoLayers[0]?.segments.find((item) => time >= item.start - 1e-6 && time < item.end - 1e-6);
  if (!segment) return null;
  const at = segment.freeze ? Math.min(time, segment.freeze.at) : time;
  // Reverse is omitted from the plan exactly as on native, so both read the same forward source time.
  const sourceTime = Math.max(0, Math.min(segment.sourceIn + (at - segment.start) * segment.speed, segment.sourceOut));
  return { uri: segment.uri, sourceTime, time };
}

function absoluteUrl(uri: string): string {
  try {
    return new URL(uri, document.baseURI).href;
  } catch {
    return uri;
  }
}

const hasFrame = (video: HTMLVideoElement) =>
  !video.seeking && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;

async function waitFor(ready: () => boolean, signal?: AbortSignal): Promise<boolean> {
  for (let attempt = 0; !ready(); attempt++) {
    if (attempt >= WEB_POLL_LIMIT || signal?.aborted) return false;
    await delay(WEB_POLL_MS);
  }
  return !signal?.aborted;
}

function releaseVideo(video: HTMLVideoElement) {
  try {
    video.removeAttribute("src");
    video.load();
  } catch {
    // Releasing the decoder is best effort.
  }
}

/** 画面外の `<video>` を `sourceTime` へシークして返す。失敗・中断・時間切れは null。 */
async function seekDetachedVideo(uri: string, sourceTime: number, signal?: AbortSignal) {
  let video: HTMLVideoElement | undefined;
  try {
    const element = document.createElement("video");
    video = element;
    element.muted = true;
    element.preload = "auto";
    // Without CORS a remote source would taint the canvas and make its pixels unreadable.
    element.crossOrigin = "anonymous";
    element.src = uri;
    element.load();
    if (await waitFor(() => element.readyState >= 1 || Boolean(element.error), signal) && !element.error) {
      element.currentTime = sourceTime;
      if (await waitFor(() => hasFrame(element) || Boolean(element.error), signal) && !element.error) return element;
    }
  } catch {
    // Reported as unavailable by the caller.
  }
  if (video) releaseVideo(video);
  return null;
}

/** タイムライン上の該当フレームを、表示中または画面外の `<video>` から読む。 */
async function sampleWeb(project: VideoProject, timeSec: number, signal?: AbortSignal): Promise<VideoScopesSample> {
  // Resolved first, so an empty project never reads a leftover DOM video.
  const target = resolveWebTarget(project, timeSec);
  if (!target) return failure("empty");
  if (typeof document === "undefined") return failure("unavailable");
  const url = absoluteUrl(target.uri);
  // Among matching DOM videos, the one closest to the requested source time wins.
  let shown: HTMLVideoElement | undefined;
  let shownError = Number.POSITIVE_INFINITY;
  for (const item of Array.from(document.querySelectorAll("video"))) {
    const error = Math.abs(item.currentTime - target.sourceTime);
    if (error > WEB_TIME_TOLERANCE_SEC || error >= shownError) continue;
    if (!hasFrame(item) || absoluteUrl(item.currentSrc || item.src) !== url) continue;
    shown = item;
    shownError = error;
  }
  const video = shown ?? await seekDetachedVideo(target.uri, target.sourceTime, signal);
  if (signal?.aborted) {
    if (video && !shown) releaseVideo(video);
    return failure("aborted");
  }
  if (!video) return failure("unavailable");
  try {
    const scale = Math.min(1, ANALYSIS_MAX_SIDE / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return failure("unavailable");
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    applyProjectLook(data, project, target.time);
    return { ok: true, scopes: computeVideoScopes(data, canvas.width, canvas.height) };
  } finally {
    if (!shown) releaseVideo(video);
  }
}

/** `timeSec`(タイムライン秒)の 1 フレームを解析する。例外は投げず、失敗は `reason` で返す。 */
export async function sampleVideoScopesAtTime(options: SampleVideoScopesOptions): Promise<VideoScopesSample> {
  const { colorAdjustments, signal, timeSec } = options;
  if (signal?.aborted) return failure("aborted");
  if (!Number.isFinite(timeSec)) return failure("empty");
  const project = colorAdjustments ? { ...options.project, colorAdjustments } : options.project;
  try {
    const { Platform } = await import("react-native");
    if (signal?.aborted) return failure("aborted");
    const result = Platform.OS === "web" ? await sampleWeb(project, timeSec, signal)
      : Platform.OS === "ios" || Platform.OS === "android" ? await sampleNative(project, timeSec, signal)
        : failure("unavailable");
    return signal?.aborted ? failure("aborted") : result;
  } catch (error) {
    if (signal?.aborted) return failure("aborted");
    return failure(error instanceof PlanError && error.code === "EMPTY_TIMELINE" ? "empty" : "failed");
  }
}
