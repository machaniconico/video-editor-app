/**
 * リアルタイム GPU プレビュー(SPEC realtime-gpu-preview-3a §4・§5・§10)。
 * planner・状態機械・driver の純ロジック。react-native / expo を import しない(実依存は realtime-preview-service.ts が注入する)。
 */
import type { VideoProject } from "../editor-context";
import type { ExportSettings } from "../export-service";
import { AUDIO_PAN_FEATURE, AUDIO_DUCK_FEATURE, PlanError, type RenderPlan } from "../render-plan";
import { clampTimeUs, isAtEnd } from "./preview-session-math";

// ---------------------------------------------------------------------------
// §4.1 定数
// ---------------------------------------------------------------------------

export const REALTIME_PREVIEW_VERSION = 1;
export const REALTIME_PREVIEW_SETTINGS = { quality: "medium", fps: 30, codec: "h264" } as const;
export const REALTIME_PREVIEW_OMIT = ["overlay.sticker"] as const;
export const PREVIEW_BASE_FEATURE = "preview.base";
export const PREVIEW_SPEED_FEATURE = "preview.speed";
export const PLAN_DEBOUNCE_MS = 150;
export const MAX_NATIVE_ERRORS = 3;

// ---------------------------------------------------------------------------
// §4.2 Planner
// ---------------------------------------------------------------------------

export type FallbackReason =
  | "no-native" | "no-preview-api" | "disabled"
  | "empty-timeline" | "derived-missing" | "lut-limit" | "layer-limit"
  | "missing-features" | "build-error" | "busy" | "native-error";

export type RealtimePreviewPlan =
  | { ok: true; plan: RenderPlan; planJson: string; durationSec: number; fps: number; requires: string[] }
  | { ok: false; reason: FallbackReason; missing: string[] };

export type BuildPlanFn = (project: VideoProject, settings: ExportSettings, opts: { omit: readonly string[] }) => RenderPlan;

function hasSpeedChange(plan: RenderPlan): boolean {
  for (const layer of plan.videoLayers ?? []) {
    for (const segment of layer.segments ?? []) if (segment.speed !== 1) return true;
  }
  for (const layer of plan.audioLayers ?? []) {
    for (const segment of layer.segments ?? []) if (segment.speed !== 1) return true;
  }
  return false;
}

/** プランの requires ∪ preview.base ∪(速度変更があれば preview.speed)。昇順・重複なし・新しい配列。 */
export function previewRequires(plan: RenderPlan): string[] {
  const names = new Set<string>(plan.requires ?? []);
  names.add(PREVIEW_BASE_FEATURE);
  if (hasSpeedChange(plan)) names.add(PREVIEW_SPEED_FEATURE);
  return [...names].sort();
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : [];
}

const PLAN_ERROR_REASONS: Record<PlanError["code"], FallbackReason> = {
  EMPTY_TIMELINE: "empty-timeline",
  DERIVED_MISSING: "derived-missing",
  LUT_LIMIT: "lut-limit",
  LAYER_LIMIT: "layer-limit",
  MASK_KEYFRAME_LIMIT: "build-error",
  MASK_POINT_LIMIT: "build-error",
  MASK_LIMIT: "build-error",
  DUCK_LIMIT: "build-error",
};

/** プロジェクトからネイティブ preview 用のプランを作る。throw しない。 */
export function buildRealtimePreviewPlan(
  project: VideoProject,
  deps: { buildPlan: BuildPlanFn; capabilities: readonly string[] },
): RealtimePreviewPlan {
  function buildFailure(error: unknown): RealtimePreviewPlan {
    const reason = error instanceof PlanError ? PLAN_ERROR_REASONS[error.code] : undefined;
    return { ok: false, reason: reason ?? "build-error", missing: [] };
  }

  let plan: RenderPlan;
  try {
    plan = deps.buildPlan(project, REALTIME_PREVIEW_SETTINGS, { omit: REALTIME_PREVIEW_OMIT });
  } catch (error) {
    return buildFailure(error);
  }
  try {
    let requires = previewRequires(plan);
    const capabilities = new Set(stringList(deps.capabilities));
    let missing = requires.filter((name) => !capabilities.has(name));
    if (missing.length && missing.every((name) => name === AUDIO_DUCK_FEATURE || name === AUDIO_PAN_FEATURE)) {
      try {
        plan = deps.buildPlan(project, REALTIME_PREVIEW_SETTINGS, {
          omit: [...REALTIME_PREVIEW_OMIT, ...missing],
        });
      } catch (error) {
        return buildFailure(error);
      }
      requires = previewRequires(plan);
      missing = requires.filter((name) => !capabilities.has(name));
    }
    if (missing.length > 0) return { ok: false, reason: "missing-features", missing };
    const planJson = JSON.stringify({ ...plan, texts: [] });
    return { ok: true, plan, planJson, durationSec: plan.output.durationSec, fps: plan.output.fps, requires };
  } catch {
    return { ok: false, reason: "build-error", missing: [] };
  }
}

// ---------------------------------------------------------------------------
// §5 状態機械
// ---------------------------------------------------------------------------

export type RealtimePreviewState =
  | { status: "idle" }
  | { status: "loading"; generation: number; hasFrame: boolean }
  | { status: "ready"; generation: number; durationSec: number }
  | { status: "playing"; generation: number; durationSec: number }
  | { status: "paused"; generation: number; durationSec: number }
  | { status: "error"; code: string }
  | { status: "fallback"; reason: FallbackReason; missing: string[] };

export interface Model {
  state: RealtimePreviewState;
  /** 最後に発行した load の世代。減らない */
  generation: number;
  /** ネイティブが保持中のプラン */
  loadedJson: string | null;
  pendingJson: string | null;
  /** error を起こしたプラン(同じ JSON では再試行しない) */
  failedJson: string | null;
  /** 連続ネイティブエラー数 */
  errorCount: number;
  wantPlaying: boolean;
  /** 再開位置にも使う再生ヘッド */
  timeSec: number;
  /** 現在の load に渡した開始位置 */
  loadStartSec: number;
  fps: number;
  suspended: boolean;
  disposed: boolean;
}

export type PreviewEvent =
  | { type: "plan"; result: RealtimePreviewPlan }
  | { type: "loadResolved"; generation: number; durationSec: number }
  | { type: "loadRejected"; generation: number; code: string }
  | { type: "play" } | { type: "pause" } | { type: "seek"; timeSec: number }
  | { type: "nativeTime"; generation: number; timeSec: number }
  | { type: "nativeLoop"; generation: number }
  | { type: "nativeError"; generation: number; code: string }
  | { type: "interrupted"; generation: number; reason: "background" | "audio" | "export" }
  | { type: "suspend" } | { type: "resume" } | { type: "dispose" };

export type PreviewEffect =
  | { type: "load"; generation: number; planJson: string; startSec: number }
  | { type: "play"; generation: number } | { type: "pause"; generation: number }
  | { type: "seek"; generation: number; timeSec: number }
  | { type: "release" };

export type Availability = "ok" | "no-native" | "no-preview-api" | "disabled";

export interface Transition {
  model: Model;
  effects: PreviewEffect[];
  states: RealtimePreviewState[];
}

const BUSY_CODES = new Set(["E_BUSY", "E_CANCELLED", "E_INTERRUPTED"]);
const FIXED_FALLBACKS = new Set<FallbackReason>(["no-native", "no-preview-api", "disabled", "native-error"]);

export function initialModel(availability: Availability): Model {
  return {
    state: availability === "ok" ? { status: "idle" } : { status: "fallback", reason: availability, missing: [] },
    generation: 0,
    loadedJson: null,
    pendingJson: null,
    failedJson: null,
    errorCount: 0,
    wantPlaying: false,
    timeSec: 0,
    loadStartSec: 0,
    fps: REALTIME_PREVIEW_SETTINGS.fps,
    suspended: false,
    disposed: false,
  };
}

const unchanged = (model: Model): Transition => ({ model, effects: [], states: [] });

function isFixedFallback(state: RealtimePreviewState): boolean {
  return state.status === "fallback" && FIXED_FALLBACKS.has(state.reason);
}

type LoadedState = Extract<RealtimePreviewState, { status: "ready" | "playing" | "paused" }>;

function isLoaded(state: RealtimePreviewState): state is LoadedState {
  return state.status === "ready" || state.status === "playing" || state.status === "paused";
}

function isActiveSession(state: RealtimePreviewState): boolean {
  return state.status === "loading" || isLoaded(state);
}

/** `clampTimeUs(timeSec, durationUs, fps) / 1e6`。duration が未確定なら下限 0 だけ適用する。 */
function clampSec(timeSec: number, durationSec: number | null, fps: number): number {
  if (durationSec === null) return timeSec > 0 ? timeSec : 0;
  return clampTimeUs(timeSec, Math.round(durationSec * 1e6), fps) / 1e6;
}

function holdsNative(model: Model): boolean {
  return model.loadedJson !== null || model.pendingJson !== null;
}

function nativeFailure(model: Model, code: string): Transition {
  const errorCount = model.errorCount + 1;
  const state: RealtimePreviewState =
    errorCount >= MAX_NATIVE_ERRORS ? { status: "fallback", reason: "native-error", missing: [] } : { status: "error", code };
  return {
    model: {
      ...model,
      state,
      errorCount,
      failedJson: model.pendingJson ?? model.loadedJson,
      pendingJson: null,
      loadedJson: null,
      wantPlaying: false,
    },
    effects: [{ type: "release" }],
    states: [state],
  };
}

export function transition(model: Model, event: PreviewEvent): Transition {
  if (model.disposed) return unchanged(model);
  const { state } = model;

  switch (event.type) {
    case "plan": {
      if (model.suspended || isFixedFallback(state)) return unchanged(model);
      const result = event.result;
      if (!result.ok) {
        // T4
        const next: RealtimePreviewState = { status: "fallback", reason: result.reason, missing: [...result.missing] };
        return {
          model: {
            ...model,
            state: next,
            generation: model.generation + 1,
            wantPlaying: false,
            loadedJson: null,
            pendingJson: null,
          },
          effects: holdsNative(model) ? [{ type: "release" }] : [],
          states: [next],
        };
      }
      // T2
      if (isLoaded(state) && result.planJson === model.loadedJson) return unchanged(model);
      if (state.status === "loading" && result.planJson === model.pendingJson) return unchanged(model);
      if (state.status === "error" && result.planJson === model.failedJson) return unchanged(model);
      // T3
      const generation = model.generation + 1;
      const next: RealtimePreviewState = { status: "loading", generation, hasFrame: model.loadedJson !== null };
      return {
        model: { ...model, state: next, generation, pendingJson: result.planJson, loadStartSec: model.timeSec, fps: result.fps },
        effects: [{ type: "load", generation, planJson: result.planJson, startSec: model.timeSec }],
        states: [next],
      };
    }

    case "loadResolved": {
      if (event.generation !== model.generation || state.status !== "loading") return unchanged(model);
      // T5
      const { generation, durationSec } = event;
      const timeSec = clampSec(model.timeSec, durationSec, model.fps);
      const ready: RealtimePreviewState = { status: "ready", generation, durationSec };
      const after: RealtimePreviewState = { status: model.wantPlaying ? "playing" : "paused", generation, durationSec };
      const effects: PreviewEffect[] = [];
      if (timeSec !== model.loadStartSec) effects.push({ type: "seek", generation, timeSec });
      if (model.wantPlaying) effects.push({ type: "play", generation });
      return {
        model: {
          ...model,
          state: after,
          loadedJson: model.pendingJson,
          pendingJson: null,
          failedJson: null,
          errorCount: 0,
          timeSec,
        },
        effects,
        states: [ready, after],
      };
    }

    case "loadRejected": {
      if (event.generation !== model.generation || state.status !== "loading") return unchanged(model);
      if (BUSY_CODES.has(event.code)) {
        // T6
        const next: RealtimePreviewState = { status: "fallback", reason: "busy", missing: [] };
        return { model: { ...model, state: next, pendingJson: null, loadedJson: null, wantPlaying: false }, effects: [], states: [next] };
      }
      return nativeFailure(model, event.code); // T7
    }

    case "nativeError": {
      if (event.generation !== model.generation || !isActiveSession(state)) return unchanged(model);
      return nativeFailure(model, event.code); // T7
    }

    case "play": {
      if (state.status === "ready" || state.status === "paused") {
        // T8
        const next: RealtimePreviewState = { status: "playing", generation: state.generation, durationSec: state.durationSec };
        const positionUs = Math.round(model.timeSec * 1e6);
        if (isAtEnd(positionUs, Math.round(state.durationSec * 1e6), model.fps)) {
          return {
            model: { ...model, state: next, wantPlaying: true, timeSec: 0 },
            effects: [{ type: "seek", generation: state.generation, timeSec: 0 }, { type: "play", generation: state.generation }],
            states: [next],
          };
        }
        return { model: { ...model, state: next, wantPlaying: true }, effects: [{ type: "play", generation: state.generation }], states: [next] };
      }
      if (state.status === "loading") {
        // T9
        return model.wantPlaying ? unchanged(model) : { model: { ...model, wantPlaying: true }, effects: [], states: [] };
      }
      return unchanged(model); // T12
    }

    case "pause": {
      if (state.status === "playing") {
        // T10
        const next: RealtimePreviewState = { status: "paused", generation: state.generation, durationSec: state.durationSec };
        return { model: { ...model, state: next, wantPlaying: false }, effects: [{ type: "pause", generation: state.generation }], states: [next] };
      }
      if (state.status === "loading") {
        // T11
        return model.wantPlaying ? { model: { ...model, wantPlaying: false }, effects: [], states: [] } : unchanged(model);
      }
      return unchanged(model); // T12
    }

    case "seek": {
      if (isLoaded(state)) {
        // T13
        const timeSec = clampSec(event.timeSec, state.durationSec, model.fps);
        return { model: { ...model, timeSec }, effects: [{ type: "seek", generation: state.generation, timeSec }], states: [] };
      }
      // T14
      const timeSec = clampSec(event.timeSec, null, model.fps);
      return timeSec === model.timeSec ? unchanged(model) : { model: { ...model, timeSec }, effects: [], states: [] };
    }

    case "nativeTime": {
      if (event.generation !== model.generation || state.status !== "playing") return unchanged(model);
      // T15
      const timeSec = clampSec(event.timeSec, state.durationSec, model.fps);
      return timeSec === model.timeSec ? unchanged(model) : { model: { ...model, timeSec }, effects: [], states: [] };
    }

    case "nativeLoop": {
      if (event.generation !== model.generation || state.status !== "playing") return unchanged(model);
      // T16
      return model.timeSec === 0 ? unchanged(model) : { model: { ...model, timeSec: 0 }, effects: [], states: [] };
    }

    case "interrupted": {
      if (event.generation !== model.generation) return unchanged(model);
      if (event.reason === "export") {
        // T18
        const next: RealtimePreviewState = { status: "fallback", reason: "busy", missing: [] };
        return {
          model: { ...model, state: next, generation: model.generation + 1, loadedJson: null, pendingJson: null, wantPlaying: false },
          effects: [],
          states: [next],
        };
      }
      if (state.status === "loading") {
        // background / audio during a load: drop the play intent so the resolved load stays paused
        return model.wantPlaying ? { model: { ...model, wantPlaying: false }, effects: [], states: [] } : unchanged(model);
      }
      if (state.status !== "playing") return unchanged(model);
      // T17
      const next: RealtimePreviewState = { status: "paused", generation: state.generation, durationSec: state.durationSec };
      return { model: { ...model, state: next, wantPlaying: false }, effects: [], states: [next] };
    }

    case "suspend": {
      // T19。固定 fallback は dispose まで表示を変えない
      const next: RealtimePreviewState = isFixedFallback(state) ? state : { status: "idle" };
      return {
        model: {
          ...model,
          state: next,
          suspended: true,
          generation: model.generation + 1,
          wantPlaying: false,
          loadedJson: null,
          pendingJson: null,
        },
        effects: holdsNative(model) ? [{ type: "release" }] : [],
        states: next === state || state.status === "idle" ? [] : [next],
      };
    }

    case "resume": {
      // T20
      return model.suspended ? { model: { ...model, suspended: false }, effects: [], states: [] } : unchanged(model);
    }

    case "dispose": {
      // T21
      const next: RealtimePreviewState = state.status === "idle" ? state : { status: "idle" };
      return {
        model: { ...model, state: next, disposed: true, wantPlaying: false, loadedJson: null, pendingJson: null },
        effects: [{ type: "release" }],
        states: next === state ? [] : [next],
      };
    }
  }
  return unchanged(model);
}

export function surfaceOf(state: RealtimePreviewState): "native" | "fallback" {
  if (isLoaded(state)) return "native";
  if (state.status === "loading" && state.hasFrame) return "native";
  return "fallback";
}

// ---------------------------------------------------------------------------
// §10 振り分け
// ---------------------------------------------------------------------------

export interface PreviewRouting {
  surface: "native" | "fallback";
  isPlaying: boolean;
  showPausedFrame: boolean;
  showFilterOverlay: boolean;
  pauseExpoPlayer: boolean;
  muteExpoPlayer: boolean;
  pollExpoPlayer: boolean;
}

export function previewRouting(state: RealtimePreviewState, fallbackIsPlaying: boolean): PreviewRouting {
  if (surfaceOf(state) === "native") {
    return {
      surface: "native",
      isPlaying: state.status === "playing",
      showPausedFrame: false,
      showFilterOverlay: false,
      pauseExpoPlayer: true,
      muteExpoPlayer: true,
      pollExpoPlayer: false,
    };
  }
  return {
    surface: "fallback",
    isPlaying: fallbackIsPlaying,
    showPausedFrame: true,
    showFilterOverlay: true,
    pauseExpoPlayer: false,
    muteExpoPlayer: false,
    pollExpoPlayer: true,
  };
}

// ---------------------------------------------------------------------------
// §5.3 Driver
// ---------------------------------------------------------------------------

export interface NativePreviewEvent {
  sessionId: string;
  generation: number;
  type: "time" | "loop" | "error" | "interrupted";
  timeSec?: number;
  code?: string;
  reason?: string;
}

export interface RealtimePreviewNative {
  previewVersion?: unknown;
  previewCapabilities?: unknown;
  previewLoad(sessionId: string, generation: number, planJson: string, startSec: number):
    Promise<{ generation: number; durationSec: number; width: number; height: number }>;
  previewPlay(sessionId: string, generation: number): Promise<void>;
  previewPause(sessionId: string, generation: number): Promise<void>;
  previewSeek(sessionId: string, generation: number, timeSec: number): Promise<{ timeSec: number; applied: boolean }>;
  previewSetVolume(sessionId: string, volume: number): Promise<void>;
  previewRelease(sessionId: string): Promise<void>;
}

export interface RealtimePreviewDeps {
  native: RealtimePreviewNative | null;
  enabled: boolean;
  buildPlan: BuildPlanFn;
  newSessionId(): string;
  /** 戻り値は cancel */
  schedule(run: () => void, ms: number): () => void;
  addNativeListener(listener: (event: NativePreviewEvent) => void): () => void;
}

export interface RealtimePreviewController {
  sessionId: string;
  update(project: VideoProject | null): void;
  setActive(active: boolean): void;
  play(): void;
  pause(): void;
  seek(timeSec: number): void;
  getState(): RealtimePreviewState;
  subscribe(listener: (state: RealtimePreviewState) => void): () => void;
  getTime(): number;
  subscribeTime(listener: (timeSec: number) => void): () => void;
  dispose(): Promise<void>;
}

const NATIVE_FUNCTIONS = ["previewLoad", "previewPlay", "previewPause", "previewSeek", "previewSetVolume", "previewRelease"] as const;
const INTERRUPT_REASONS = new Set(["background", "audio", "export"]);

function availabilityOf(native: RealtimePreviewNative | null, enabled: boolean): Availability {
  if (native === null || native === undefined) return "no-native";
  try {
    if (native.previewVersion !== REALTIME_PREVIEW_VERSION) return "no-preview-api";
    for (const name of NATIVE_FUNCTIONS) {
      if (typeof (native as unknown as Record<string, unknown>)[name] !== "function") return "no-preview-api";
    }
  } catch {
    return "no-preview-api";
  }
  return enabled ? "ok" : "disabled";
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : "E_NATIVE";
}

/** 同期 throw も reject として扱う */
function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function createRealtimePreview(deps: RealtimePreviewDeps): RealtimePreviewController {
  const sessionId = deps.newSessionId();
  const availability = availabilityOf(deps.native, deps.enabled);
  const native = availability === "ok" ? deps.native : null;

  let model = initialModel(availability);
  let published: RealtimePreviewState = model.state;
  let publishedTime = model.timeSec;
  const stateListeners = new Set<(state: RealtimePreviewState) => void>();
  const timeListeners = new Set<(timeSec: number) => void>();

  let project: VideoProject | null = null;
  let builtProject: VideoProject | null = null;
  let active = true;
  let disposed = false;
  let cancelTimer: (() => void) | null = null;
  let removeListener: (() => void) | null = null;

  function readCapabilities(): readonly string[] {
    try {
      return stringList(native?.previewCapabilities);
    } catch {
      return [];
    }
  }

  function publish(states: RealtimePreviewState[]) {
    for (const state of states) {
      if (state === published) continue;
      published = state;
      for (const listener of [...stateListeners]) listener(state);
    }
    if (model.timeSec !== publishedTime) {
      publishedTime = model.timeSec;
      for (const listener of [...timeListeners]) listener(publishedTime);
    }
  }

  /**
   * 遷移は FIFO で 1 つずつ処理する。各遷移は「model 更新 → effect 実行 → 購読者通知」の順。
   * 購読者や同期のネイティブ呼び出しから再入した dispatch はキューに積み、外側の effect と通知が
   * 終わってから処理する(古い effect が新しい effect の後に走るのを防ぐ)。
   */
  /** 関数はキューで実行される時点の model を見てイベントを決める(null なら何もしない) */
  type QueuedEvent = PreviewEvent | (() => PreviewEvent | null);
  const queue: { event: QueuedEvent; settle: (released: Promise<void> | undefined) => void }[] = [];
  let draining = false;

  function step(queued: QueuedEvent): Promise<void> | undefined {
    const event = typeof queued === "function" ? queued() : queued;
    if (event === null) return undefined;
    const result = transition(model, event);
    if (result.model === model) return undefined;
    model = result.model;
    let released: Promise<void> | undefined;
    for (const effect of result.effects) {
      const pending = run(effect);
      if (effect.type === "release") released = pending;
    }
    publish(result.states);
    return released;
  }

  function dispatch(event: QueuedEvent): Promise<void> | undefined {
    if (draining) {
      return new Promise<void>((resolve) => {
        queue.push({ event, settle: (released) => (released ? released.then(resolve) : resolve()) });
      });
    }
    draining = true;
    try {
      const released = step(event);
      for (let next = queue.shift(); next; next = queue.shift()) {
        next.settle(step(next.event));
      }
      return released;
    } finally {
      draining = false;
    }
  }

  function command(generation: number, invoke: () => Promise<unknown>) {
    call(invoke).then(
      () => undefined,
      (error: unknown) => {
        const code = errorCode(error);
        if (code !== "E_CANCELLED") dispatch({ type: "nativeError", generation, code });
      },
    );
  }

  function run(effect: PreviewEffect): Promise<void> | undefined {
    if (!native || (model.disposed && effect.type !== "release")) return undefined;
    switch (effect.type) {
      case "load": {
        const { generation, planJson, startSec } = effect;
        call(() => native.previewLoad(sessionId, generation, planJson, startSec)).then(
          (loaded) => {
            const durationSec = typeof loaded?.durationSec === "number" ? loaded.durationSec : NaN;
            if (Number.isFinite(durationSec) && durationSec >= 0) dispatch({ type: "loadResolved", generation, durationSec });
            else dispatch({ type: "loadRejected", generation, code: "E_NATIVE" });
          },
          (error: unknown) => {
            dispatch({ type: "loadRejected", generation, code: errorCode(error) });
          },
        );
        return undefined;
      }
      case "play":
        command(effect.generation, () => native.previewPlay(sessionId, effect.generation));
        return undefined;
      case "pause":
        command(effect.generation, () => native.previewPause(sessionId, effect.generation));
        return undefined;
      case "seek":
        command(effect.generation, () => native.previewSeek(sessionId, effect.generation, effect.timeSec));
        return undefined;
      case "release":
        return call(() => native.previewRelease(sessionId)).then(
          () => undefined,
          () => undefined,
        );
    }
    return undefined;
  }

  function onNativeEvent(event: NativePreviewEvent) {
    if (disposed || !event || event.sessionId !== sessionId) return;
    const generation = event.generation;
    switch (event.type) {
      case "time":
        if (typeof event.timeSec === "number") dispatch({ type: "nativeTime", generation, timeSec: event.timeSec });
        break;
      case "loop":
        dispatch({ type: "nativeLoop", generation });
        break;
      case "error":
        dispatch({ type: "nativeError", generation, code: typeof event.code === "string" && event.code ? event.code : "E_NATIVE" });
        break;
      case "interrupted":
        if (typeof event.reason === "string" && INTERRUPT_REASONS.has(event.reason)) {
          dispatch({ type: "interrupted", generation, reason: event.reason as "background" | "audio" | "export" });
        }
        break;
    }
  }

  if (native) removeListener = deps.addNativeListener(onNativeEvent);

  function clearTimer() {
    cancelTimer?.();
    cancelTimer = null;
  }

  function scheduleBuild() {
    clearTimer();
    cancelTimer = deps.schedule(() => {
      cancelTimer = null;
      build();
    }, PLAN_DEBOUNCE_MS);
  }

  function build() {
    if (disposed || !native || !active || project === null) return;
    const target = project;
    builtProject = target;
    const result = buildRealtimePreviewPlan(target, { buildPlan: deps.buildPlan, capabilities: readCapabilities() });
    dispatch({ type: "plan", result });
  }

  /**
   * 現在の active / project から suspend・resume を決める。購読者から再入した場合でも
   * 呼び出し順どおりに処理されるよう、model.suspended の判定はキューで実行される時点で行う
   * (先に積まれた suspend が未処理のまま resume を取りこぼさない)。
   */
  function syncSuspended() {
    const shouldSuspend = !active || project === null;
    if (shouldSuspend) {
      // タイマーは呼び出し時点で止める(後続の scheduleBuild を実行時に消さないため)
      clearTimer();
      builtProject = null;
    }
    dispatch(() => {
      if (shouldSuspend) return model.suspended ? null : { type: "suspend" };
      return model.suspended ? { type: "resume" } : null;
    });
  }

  return {
    sessionId,
    update(next) {
      if (disposed || !native) {
        if (!disposed) project = next;
        return;
      }
      if (next === project && (next === null || builtProject === next || cancelTimer !== null)) return;
      project = next;
      syncSuspended();
      if (next !== null && active) scheduleBuild();
    },
    setActive(value) {
      if (disposed || active === value) return;
      active = value;
      if (!native) return;
      syncSuspended();
      if (active && project !== null) scheduleBuild();
    },
    play() {
      if (!disposed) dispatch({ type: "play" });
    },
    pause() {
      if (!disposed) dispatch({ type: "pause" });
    },
    seek(timeSec) {
      if (!disposed) dispatch({ type: "seek", timeSec });
    },
    getState: () => model.state,
    subscribe(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    getTime: () => model.timeSec,
    subscribeTime(listener) {
      timeListeners.add(listener);
      return () => {
        timeListeners.delete(listener);
      };
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      clearTimer();
      removeListener?.();
      removeListener = null;
      // 固定 fallback(native 不可)では表示を変えず、ネイティブも呼ばない
      const released = native ? dispatch({ type: "dispose" }) : undefined;
      stateListeners.clear();
      timeListeners.clear();
      if (released) await released;
    },
  };
}
