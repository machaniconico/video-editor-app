import type { VideoProject } from "../editor-context";
import type { ExportSettings } from "../export-service";
import { AUDIO_PAN_FEATURE, AUDIO_DUCK_FEATURE, AUDIO_FEATURES, checkPlanSupport, PlanError, type RenderPlan } from "../render-plan";

export const PREVIEW_SETTINGS = { quality: "low", fps: 30, codec: "h264" } as const;
export const PREVIEW_OMIT = ["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"] as const;
/** Same as PREVIEW_OMIT but keeps the baked 33^3 look LUT (filter, adjustments, wheels, curves, custom LUT). */
export const PREVIEW_OMIT_WITH_LOOK = PREVIEW_OMIT.filter((feature) => feature !== "look.lut33");
const LOOK_FEATURE = "look.lut33";

export interface PausedFrameRequestOptions {
  /** Render the frame with the look baked in (colour compare). Default false: look is omitted. */
  includeLook?: boolean;
}

export function frameIndexAt(timeSec: number, fps: number, durationSec: number): number | null {
  const frameCount = durationSec * fps;
  if (!Number.isFinite(timeSec) || !(fps > 0) || !(durationSec > 0) || !Number.isFinite(frameCount)) return null;
  let last = Math.max(0, Math.ceil(frameCount) - 1);
  if ((last + 1) / fps < durationSec) last += 1;
  if (last / fps >= durationSec) last -= 1;
  return Math.min(last, Math.floor(Math.max(0, timeSec) * fps + 1e-6));
}

export interface FrameImage {
  uri: string;
  width: number;
  height: number;
  frameIndex: number;
}

export interface FrameNativeModule {
  capabilities?: unknown;
  renderFrameVersion?: unknown;
  renderFrame(planJson: string, frameIndex: number, outputUri: string, requestId: string): Promise<FrameImage>;
  cancelFrame(requestId: string): Promise<void>;
}

export interface PausedFrameDeps {
  native: FrameNativeModule | null;
  buildPlan(project: VideoProject, settings: ExportSettings, opts: { omit: readonly string[] }): RenderPlan;
  newRequestId(): string;
  newOutputUri(): string;
  deleteFile(uri: string): Promise<void>;
  sweepStale(): Promise<void>;
}

export type PausedFrameState =
  | { status: "inactive" }
  | { status: "unsupported"; reason: "no-native" | "no-frame-api" | "missing-features" | "empty-timeline"; missing: string[] }
  | { status: "rendering"; frameIndex: number; shown: Pick<FrameImage, "uri" | "frameIndex"> | null }
  | { status: "ready"; image: FrameImage }
  | { status: "error"; code: string };

type Target = { project: VideoProject; frameIndex: number; json: string; includeLook: boolean };
type Active = { target: Target; id: string; cancelled: boolean };

function same(a: Target | undefined, b: Target) {
  return a?.project === b.project && a.frameIndex === b.frameIndex && a.includeLook === b.includeLook;
}

async function bestEffort(action: () => Promise<void>) {
  try {
    await action();
  } catch {
    // The native job settles independently, and stale files can be swept on startup.
  }
}

export function createPausedFramePreview(deps: PausedFrameDeps) {
  const { native } = deps;
  const inactive = { status: "inactive" } as const;
  const listeners = new Set<(state: PausedFrameState) => void>();
  const sweep = bestEffort(deps.sweepStale);
  const deleting = new Set<Promise<void>>();
  let state: PausedFrameState = inactive;
  let shown: { target: Target; image: FrameImage } | undefined;
  let cached: { project: VideoProject; includeLook: boolean; plan: RenderPlan; json: string } | undefined;
  let next: Target | undefined;
  let active: Active | undefined;
  let work: Promise<void> | undefined;
  let disposed = false;

  function publish(value: PausedFrameState) {
    if (state === value) return;
    state = value;
    listeners.forEach((listener) => listener(value));
  }

  function remove(uri: string) {
    const deletion = bestEffort(() => deps.deleteFile(uri));
    deleting.add(deletion);
    void deletion.then(() => deleting.delete(deletion));
  }

  function hide(value: PausedFrameState) {
    if (shown) remove(shown.image.uri);
    shown = undefined;
    publish(value);
  }

  function cancelActive() {
    if (!active || active.cancelled) return;
    const { id } = active;
    active.cancelled = true;
    void bestEffort(() => native!.cancelFrame(id));
  }

  function reset(value: PausedFrameState) {
    next = undefined;
    cancelActive();
    hide(value);
  }

  async function render(target: Target) {
    let uri: string | undefined;
    let job: Active | undefined;
    try {
      job = { target, id: deps.newRequestId(), cancelled: false };
      uri = deps.newOutputUri();
      active = job;
      const result = native!.renderFrame(target.json, target.frameIndex, uri, job.id);
      publish({
        status: "rendering", frameIndex: target.frameIndex,
        shown: shown ? { uri: shown.image.uri, frameIndex: shown.image.frameIndex } : null,
      });
      const image = await result;
      if (job.cancelled) return;
      if (!image || image.uri !== uri || image.frameIndex !== target.frameIndex ||
          !Number.isFinite(image.width) || image.width <= 0 ||
          !Number.isFinite(image.height) || image.height <= 0) {
        hide({ status: "error", code: "E_ENCODER" });
        return;
      }
      if (shown) remove(shown.image.uri);
      shown = { target, image };
      uri = undefined;
      active = undefined;
      publish({ status: "ready", image });
    } catch (error) {
      if (!job?.cancelled) {
        const code = (error as { code?: unknown } | null)?.code;
        hide({ status: "error", code: typeof code === "string" ? code : "E_UNKNOWN" });
      }
    } finally {
      if (uri !== undefined) remove(uri);
      active = undefined;
    }
  }

  function start() {
    if (work) return;
    work = sweep.then(async () => {
      while (next) {
        const target = next;
        next = undefined;
        await render(target);
      }
      work = undefined;
    });
  }

  function request(project: VideoProject, timeSec: number, options: PausedFrameRequestOptions = {}) {
    const includeLook = options.includeLook === true;
    if (disposed) return;
    if (!native) {
      reset({ status: "unsupported", reason: "no-native", missing: [] });
      return;
    }
    if (native.renderFrameVersion !== 1 || typeof native.renderFrame !== "function") {
      reset({ status: "unsupported", reason: "no-frame-api", missing: [] });
      return;
    }
    try {
      if (cached?.project !== project || cached.includeLook !== includeLook) {
        cached = undefined;
        const built = deps.buildPlan(project, PREVIEW_SETTINGS, { omit: includeLook ? PREVIEW_OMIT_WITH_LOOK : PREVIEW_OMIT });
        // The frame is sent without audio, so it must not require the audio features.
        const audio: readonly string[] = [AUDIO_PAN_FEATURE, AUDIO_DUCK_FEATURE, ...AUDIO_FEATURES];
        const plan = built.requires?.some((feature) => audio.includes(feature))
          ? { ...built, requires: built.requires.filter((feature) => !audio.includes(feature)) }
          : built;
        cached = { project, includeLook, plan, json: JSON.stringify({ ...plan, texts: [], audioLayers: [] }) };
      }
    } catch (error) {
      reset(error instanceof PlanError && error.code === "EMPTY_TIMELINE"
        ? { status: "unsupported", reason: "empty-timeline", missing: [] }
        : { status: "error", code: "E_UNKNOWN" });
      return;
    }
    const { plan, json } = cached;
    if (!plan.requires?.some((feature) => feature === "fx.chroma" || feature === "fx.mask" || feature === "key.opacity" || feature === "key.transform" || feature === "layer.multi" || feature === "trans.fade" || feature === "trans.motion" || (includeLook && feature === LOOK_FEATURE))) {
      reset(inactive);
      return;
    }
    let capabilities: string[] = [];
    try {
      const value = native.capabilities;
      if (Array.isArray(value)) capabilities = value.filter((entry): entry is string => typeof entry === "string");
    } catch {
      // Older native builds may not expose the constant.
    }
    const missing = checkPlanSupport(plan, capabilities);
    if (missing.length) {
      reset({ status: "unsupported", reason: "missing-features", missing });
      return;
    }
    const frameIndex = frameIndexAt(timeSec, plan.output.fps, plan.output.durationSec);
    if (frameIndex === null) {
      reset({ status: "error", code: "E_FRAME_RANGE" });
      return;
    }
    const target = { project, frameIndex, json, includeLook };
    if (state.status === "ready" && same(shown?.target, target)) {
      next = undefined;
      return;
    }
    if (active && !active.cancelled && same(active.target, target)) return;
    next = target;
    cancelActive();
    start();
  }

  const clear = () => reset(inactive);
  return {
    request,
    clear,
    async dispose() {
      disposed = true;
      clear();
      listeners.clear();
      cached = undefined;
      await sweep;
      await work;
      await Promise.all(deleting);
    },
    getState: () => state,
    subscribe(listener: (state: PausedFrameState) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
