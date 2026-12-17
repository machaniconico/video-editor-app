/// <reference types="vite/client" />
/**
 * Track 3 / Slice 3A(リアルタイム GPU プレビュー)R3 受け入れテスト(凍結対象)。RP-01〜RP-56。
 * 正本は SPEC `.omc/plans/realtime-gpu-preview-3a-spec.md` §4・§5・§7・§10・§11.1。SPEC の文面だけから書いた独立テスト。
 * 実装者はこのファイルを編集しない。落ちるテストは実装側を直し、SPEC の食い違いは差し戻す。
 *
 * 公開シンボルは SPEC の名前どおり:
 *   lib/preview/realtime-preview.ts      : REALTIME_PREVIEW_VERSION / REALTIME_PREVIEW_SETTINGS / REALTIME_PREVIEW_OMIT / PREVIEW_BASE_FEATURE /
 *                                          PREVIEW_SPEED_FEATURE / PLAN_DEBOUNCE_MS / MAX_NATIVE_ERRORS / previewRequires / buildRealtimePreviewPlan /
 *                                          initialModel / transition / surfaceOf / previewRouting / createRealtimePreview
 *   lib/preview/preview-session-math.ts  : clampTimeUs / isAtEnd / reducePhase / SeekQueue
 * SPEC が型を固定していない JS 参照実装の形は、共有ベクタ(preview-session-v1.json)の形に揃えてここで次のとおり固定する:
 *   clampTimeUs(timeSec, durationUs, fps): number            isAtEnd(positionUs, durationUs, fps): boolean
 *   reducePhase(phase, action): { phase, outputs }            Phase = { current, building, loaded }(building / loaded は number | null)
 *   Action = { type: "load" | "command", generation } | { type: "buildFinished", generation, ok, code? } | { type: "release" }
 *   Output = { type, generation } | { type: "rejectLoad", generation, code } | { type: "pausePlayer" | "runCommand" | "dropCommand" }
 *   new SeekQueue(): { inFlight: number | null, pending: number | null, request(t): number | null, finished(): number | null, reset(): void }
 * ネイティブは fake(deferred promise)で、ここで確かめるのは JS の制御ロジックだけ(描画の証拠には数えない)。
 * builder は本物(実プラン・実解像度・実 PlanError を通すため)。
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import type { RenderPlan } from "../lib/render-plan";
import { BLUR_FEATURE, PlanError, buildRenderPlan } from "../lib/render-plan";
import { PREVIEW_OMIT, PREVIEW_SETTINGS } from "../lib/preview/paused-frame";
import { PLAN_DEBOUNCE_MS, PREVIEW_BASE_FEATURE } from "../lib/preview/realtime-preview";
import { createEditorRealtimePreview } from "../lib/preview/realtime-preview-service";
import { SPEED_RAMP_PRESETS } from "../lib/speed-ramp";

// ---------------------------------------------------------------------------
// SPEC の公開型(型の witness)
// ---------------------------------------------------------------------------

type FallbackReason =
  | "no-native" | "no-preview-api" | "disabled" | "empty-timeline" | "derived-missing" | "lut-limit" | "layer-limit"
  | "missing-features" | "build-error" | "busy" | "native-error";

type RealtimePreviewPlan =
  | { ok: true; plan: RenderPlan; planJson: string; durationSec: number; fps: number; requires: string[] }
  | { ok: false; reason: FallbackReason; missing: string[] };

type BuildPlanFn = (project: VideoProject, settings: ExportSettings, opts: { omit: readonly string[] }) => RenderPlan;

type RealtimePreviewState =
  | { status: "idle" }
  | { status: "loading"; generation: number; hasFrame: boolean }
  | { status: "ready"; generation: number; durationSec: number }
  | { status: "playing"; generation: number; durationSec: number }
  | { status: "paused"; generation: number; durationSec: number }
  | { status: "error"; code: string }
  | { status: "fallback"; reason: FallbackReason; missing: string[] };

interface Model {
  state: RealtimePreviewState;
  generation: number;
  loadedJson: string | null;
  pendingJson: string | null;
  failedJson: string | null;
  errorCount: number;
  wantPlaying: boolean;
  timeSec: number;
  loadStartSec: number;
  fps: number;
  suspended: boolean;
  disposed: boolean;
}

type PreviewEvent =
  | { type: "plan"; result: RealtimePreviewPlan }
  | { type: "loadResolved"; generation: number; durationSec: number }
  | { type: "loadRejected"; generation: number; code: string }
  | { type: "play" } | { type: "pause" } | { type: "seek"; timeSec: number }
  | { type: "nativeTime"; generation: number; timeSec: number }
  | { type: "nativeLoop"; generation: number }
  | { type: "nativeError"; generation: number; code: string }
  | { type: "interrupted"; generation: number; reason: "background" | "audio" | "export" }
  | { type: "suspend" } | { type: "resume" } | { type: "dispose" };

type PreviewEffect =
  | { type: "load"; generation: number; planJson: string; startSec: number }
  | { type: "play"; generation: number } | { type: "pause"; generation: number }
  | { type: "seek"; generation: number; timeSec: number }
  | { type: "release" };

type Transition = { model: Model; effects: PreviewEffect[]; states: RealtimePreviewState[] };

type Availability = "ok" | "no-native" | "no-preview-api" | "disabled";

interface NativePreviewEvent {
  sessionId: string;
  generation: number;
  type: "time" | "loop" | "error" | "interrupted";
  timeSec?: number;
  code?: string;
  reason?: string;
}

interface Routing {
  surface: "native" | "fallback";
  isPlaying: boolean;
  showPausedFrame: boolean;
  showFilterOverlay: boolean;
  pauseExpoPlayer: boolean;
  muteExpoPlayer: boolean;
  pollExpoPlayer: boolean;
}

interface Controller {
  sessionId: string;
  update(project: VideoProject | null): void;
  setActive(active: boolean): void;
  play(): void;
  pause(): void;
  seek(timeSec: number): void;
  getState(): RealtimePreviewState;
  subscribe(l: (s: RealtimePreviewState) => void): () => void;
  getTime(): number;
  subscribeTime(l: (t: number) => void): () => void;
  dispose(): Promise<void>;
}

interface RealtimeModule {
  REALTIME_PREVIEW_VERSION: unknown;
  REALTIME_PREVIEW_SETTINGS: unknown;
  REALTIME_PREVIEW_OMIT: unknown;
  PREVIEW_BASE_FEATURE: unknown;
  PREVIEW_SPEED_FEATURE: unknown;
  PLAN_DEBOUNCE_MS: unknown;
  MAX_NATIVE_ERRORS: unknown;
  previewRequires(plan: RenderPlan): string[];
  buildRealtimePreviewPlan(project: VideoProject, deps: { buildPlan: BuildPlanFn; capabilities: readonly string[] }): RealtimePreviewPlan;
  initialModel(availability: Availability): Model;
  transition(model: Model, event: PreviewEvent): Transition;
  surfaceOf(state: RealtimePreviewState): "native" | "fallback";
  previewRouting(state: RealtimePreviewState, fallbackIsPlaying: boolean): Routing;
  createRealtimePreview(deps: Record<string, unknown>): Controller;
}

type Phase = { current: number; building: number | null; loaded: number | null };
type PhaseAction =
  | { type: "load"; generation: number }
  | { type: "buildFinished"; generation: number; ok: boolean; code?: string }
  | { type: "command"; generation: number }
  | { type: "release" };
type PhaseOutput = { type: string; generation?: number; code?: string };
interface SeekQueueLike {
  inFlight: number | null;
  pending: number | null;
  request(t: number): number | null;
  finished(): number | null;
  reset(): void;
}
interface MathModule {
  clampTimeUs(timeSec: number, durationUs: number, fps: number): number;
  isAtEnd(positionUs: number, durationUs: number, fps: number): boolean;
  reducePhase(phase: Phase, action: PhaseAction): { phase: Phase; outputs: PhaseOutput[] };
  SeekQueue: new () => SeekQueueLike;
}

const REALTIME_PATH = "../lib/preview/realtime-preview.ts";
const MATH_PATH = "../lib/preview/preview-session-math.ts";
const realtimeModules = import.meta.glob<Partial<RealtimeModule>>("../lib/preview/realtime-preview.ts", { eager: true });
const mathModules = import.meta.glob<Partial<MathModule>>("../lib/preview/preview-session-math.ts", { eager: true });

function rp(): RealtimeModule {
  const mod = realtimeModules[REALTIME_PATH];
  expect(mod, "本番モジュール lib/preview/realtime-preview.ts がありません").toBeDefined();
  for (const name of ["previewRequires", "buildRealtimePreviewPlan", "initialModel", "transition", "surfaceOf", "previewRouting", "createRealtimePreview"]) {
    expect(typeof (mod as Record<string, unknown>)[name], `realtime-preview.ts は関数 ${name} を export すること`).toBe("function");
  }
  return mod as RealtimeModule;
}

function pm(): MathModule {
  const mod = mathModules[MATH_PATH];
  expect(mod, "本番モジュール lib/preview/preview-session-math.ts がありません").toBeDefined();
  for (const name of ["clampTimeUs", "isAtEnd", "reducePhase", "SeekQueue"]) {
    expect(typeof (mod as Record<string, unknown>)[name], `preview-session-math.ts は ${name} を export すること`).toBe("function");
  }
  return mod as MathModule;
}

// ---------------------------------------------------------------------------
// 共通ヘルパー
// ---------------------------------------------------------------------------

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(reason: unknown): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await tick();
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** 同じ入力の乱数列(mulberry32) */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
const T0 = "2026-01-01T00:00:00.000Z";
const SETTINGS: ExportSettings = { quality: "medium", fps: 30, codec: "h264" };

const kf = (time: number, value: number, easing: string, property: string): Obj => ({ id: `kf_${property}_${time}`, time, property, value, easing });
const clipOf = (id: string, uri: string, o: Obj = {}): Obj => ({
  id, sourceUri: uri, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const trackOf = (id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips, ...o,
});
function projectOf(tracks: Obj[], o: Obj = {}): VideoProject {
  return {
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], tracks, ...o,
  } as unknown as VideoProject;
}
/** 1 クリップだけの最小プロジェクト。variant でクリップ長を変え、planJson を別物にする */
const simple = (variant = 0, o: Obj = {}): VideoProject =>
  projectOf([trackOf("v1", [clipOf("c1", "file:///a.mp4", { trimEnd: 4 - variant * 0.25 })])], o);

const TEXT = {
  id: "t1", text: "hello", fontSize: 24, color: "#ffffff", position: "center", bold: false, italic: false,
  x: 50, y: 40, rotation: 0, startTime: 0, endTime: 4,
};
const STICKER = { id: "s1", emoji: "🔥", x: 30, y: 60, scale: 1, rotation: 0, startTime: 0, endTime: 4 };

/** 12 機能(sticker 以外)をすべて使う実プロジェクト。テキストとステッカーも持つ */
function fullProject(o: Obj = {}): VideoProject {
  return projectOf(
    [
      trackOf("v1", [
        clipOf("a", "file:///a.mp4", {
          crop: { top: 10, right: 0, bottom: 0, left: 0 },
          isFlippedH: true,
          chromaKey: { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 },
          keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")],
          audioEq: { lowDb: -4, midDb: 4, highDb: 2 },
          audioFadeIn: 1,
          audioFadeOut: 1,
          freezeFrameAt: 2,
        }),
        clipOf("b", "file:///b.mp4", { timelineOffset: 4, transition: { type: "fade", duration: 0.5 } }),
        clipOf("c", "file:///c.mp4", { timelineOffset: 8, transition: { type: "slide-left", duration: 0.5 } }),
      ]),
      trackOf("v2", [clipOf("d", "file:///d.mp4", { timelineOffset: 1 })]),
    ],
    { filter: { id: "warm", name: "warm", intensity: 40 }, aspectRatio: "9:16", textOverlays: [{ ...TEXT }], stickers: [{ ...STICKER }], ...o },
  );
}

const TWELVE = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "time.freeze", "trans.fade", "trans.motion",
];
const ALL_CAPS = [...TWELVE, "overlay.sticker", "preview.base", "preview.speed"].sort();

const realBuild: BuildPlanFn = (project, settings, opts) => buildRenderPlan(project as unknown as RawProject, settings, opts);

function planOf(project: VideoProject, capabilities: readonly string[] = ALL_CAPS, buildPlan: BuildPlanFn = realBuild): RealtimePreviewPlan {
  return rp().buildRealtimePreviewPlan(project, { buildPlan, capabilities });
}
function okPlan(project: VideoProject): Extract<RealtimePreviewPlan, { ok: true }> {
  const result = planOf(project);
  expect(result.ok, `前提: プランが ok(現在 ${JSON.stringify(result)})`).toBe(true);
  return result as Extract<RealtimePreviewPlan, { ok: true }>;
}

// ---------------------------------------------------------------------------
// 未処理 reject の監視(RP-50)
// ---------------------------------------------------------------------------

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};
beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
});
afterAll(() => {
  process.off("unhandledRejection", onUnhandled);
});

// ===========================================================================
// Planner(RP-01〜RP-15)
// ===========================================================================

describe("Planner", () => {
  it("RP-01 定数ピン: §4.1 の 7 定数", () => {
    const m = rp();
    expect(m.REALTIME_PREVIEW_VERSION).toStrictEqual(1);
    expect(m.REALTIME_PREVIEW_SETTINGS).toStrictEqual({ quality: "medium", fps: 30, codec: "h264" });
    expect(m.REALTIME_PREVIEW_OMIT).toStrictEqual(["overlay.sticker"]);
    expect(m.PREVIEW_BASE_FEATURE).toStrictEqual("preview.base");
    expect(m.PREVIEW_SPEED_FEATURE).toStrictEqual("preview.speed");
    expect(m.PLAN_DEBOUNCE_MS).toStrictEqual(150);
    expect(m.MAX_NATIVE_ERRORS).toStrictEqual(3);
  });

  it("RP-02 既存ピン不変: PREVIEW_OMIT は 4 名、PREVIEW_SETTINGS は {low, 30, h264} のまま", () => {
    expect([...PREVIEW_OMIT]).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", "overlay.sticker"]);
    expect(PREVIEW_SETTINGS).toStrictEqual({ quality: "low", fps: 30, codec: "h264" });
  });

  it("RP-03 解像度上限: 実 buildRenderPlan で 6 比率が表どおり。短辺 ≤ 720・長辺 ≤ 1280・両辺偶数", () => {
    const table: Record<string, [number, number]> = {
      "16:9": [1280, 720], "9:16": [720, 1280], "1:1": [720, 720], "4:5": [720, 900], "4:3": [960, 720], "21:9": [1280, 548],
    };
    for (const [ratio, [width, height]] of Object.entries(table)) {
      const result = okPlan(simple(0, { aspectRatio: ratio }));
      expect([result.plan.output.width, result.plan.output.height], ratio).toStrictEqual([width, height]);
      expect(Math.min(width, height), ratio).toBeLessThanOrEqual(720);
      expect(Math.max(width, height), ratio).toBeLessThanOrEqual(1280);
      expect(width % 2 === 0 && height % 2 === 0, ratio).toBe(true);
      expect(JSON.parse(result.planJson).output.width, ratio).toBe(width);
      expect(JSON.parse(result.planJson).output.height, ratio).toBe(height);
    }
  });

  it("RP-04 buildPlan の引数: (project, REALTIME_PREVIEW_SETTINGS, { omit: [overlay.sticker] }) で 1 回。reverse も他 12 機能も omit に無い", () => {
    const calls: unknown[][] = [];
    const project = fullProject();
    const result = planOf(project, ALL_CAPS, (p, s, o) => {
      calls.push([p, s, o]);
      return realBuild(p, s, o);
    });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const [p, s, o] = calls[0]! as [VideoProject, ExportSettings, { omit: string[] }];
    expect(p).toBe(project);
    expect(s).toStrictEqual({ quality: "medium", fps: 30, codec: "h264" });
    expect(o).toStrictEqual({ omit: ["overlay.sticker"] });
    expect(Object.keys(o)).toStrictEqual(["omit"]);
    for (const name of ["time.reverse", ...TWELVE]) expect(o.omit, name).not.toContain(name);
  });

  it("RP-05 texts / stickers の除去: texts は []、stickers キー無し、requires に overlay.sticker 無し。他は builder 出力と deep-equal", () => {
    const project = fullProject();
    const unomitted = buildRenderPlan(project as unknown as RawProject, SETTINGS);
    expect(unomitted.texts.length, "前提: プロジェクトはテキストを持つ").toBeGreaterThan(0);
    expect(unomitted.stickers?.length, "前提: プロジェクトはステッカーを持つ").toBeGreaterThan(0);

    const direct = buildRenderPlan(project as unknown as RawProject, SETTINGS, { omit: ["overlay.sticker"] });
    const result = okPlan(project);
    const sent = JSON.parse(result.planJson);
    expect(sent.texts).toStrictEqual([]);
    expect(Object.keys(sent)).not.toContain("stickers");
    expect(sent.requires).not.toContain("overlay.sticker");
    expect(sent).toStrictEqual({ ...JSON.parse(JSON.stringify(direct)), texts: [] });
    // §4.3.2: planJson = JSON.stringify({ ...plan, texts: [] })
    expect(result.planJson).toBe(JSON.stringify({ ...direct, texts: [] }));
    for (const key of ["videoLayers", "audioLayers", "luts", "output", "requires", "version"]) {
      expect(sent[key], key).toStrictEqual(JSON.parse(JSON.stringify((direct as unknown as Obj)[key])));
    }
  });

  it("RP-06 全機能の保持: 12 機能で requires が 12 個、audioLayers が空でなく、audio.eq / audio.fade が残る", () => {
    const direct = buildRenderPlan(fullProject() as unknown as RawProject, SETTINGS, { omit: ["overlay.sticker"] });
    expect(direct.requires, "前提: builder が 12 機能を出す").toStrictEqual(TWELVE);
    const result = okPlan(fullProject());
    const sent = JSON.parse(result.planJson);
    expect(sent.requires).toStrictEqual(TWELVE);
    expect(sent.requires).toHaveLength(12);
    expect(sent.audioLayers.length).toBeGreaterThan(0);
    expect(sent.requires).toContain("audio.eq");
    expect(sent.requires).toContain("audio.fade");
    expect(sent.videoLayers).toHaveLength(2);
    expect(sent.luts).toBeDefined();
    expect(result.requires).toStrictEqual([...TWELVE, "preview.base"].sort());
  });

  it("RP-07 speed と speedRamp: speed !== 1 のクリップ、または speedRamp クリップで preview.speed が入る。等速では入らない", () => {
    const fast = okPlan(projectOf([trackOf("v1", [clipOf("a", "file:///a.mp4", { speed: 2 })])]));
    expect(fast.requires).toStrictEqual(["preview.base", "preview.speed"]);

    const jumpIn = SPEED_RAMP_PRESETS.find((p) => p.id === "jump-in")!;
    const ramp = okPlan(projectOf([trackOf("v1", [clipOf("a", "file:///a.mp4", { speedRamp: { preset: jumpIn.id, points: jumpIn.points } })])]));
    expect(ramp.requires).toStrictEqual(["preview.base", "preview.speed"]);

    const plain = okPlan(simple());
    expect(plain.requires).toStrictEqual(["preview.base"]);
    expect(plain.requires).not.toContain("preview.speed");
    // 12 機能だけ(等速)のプロジェクトでも入らない
    expect(okPlan(fullProject()).requires).not.toContain("preview.speed");
    // プランそのものには preview.* を入れない(ネイティブへ送る requires は builder 出力のまま)
    expect(JSON.parse(fast.planJson).requires).toBeUndefined();
    expect(JSON.parse(fast.planJson).version).toBe(1);
  });

  it("RP-08 previewRequires: 昇順・重複なし・preview.base を必ず含む。v1 は [preview.base]。frozen 入力で動き、入力を変えない", () => {
    const m = rp();
    const v1 = buildRenderPlan(simple() as unknown as RawProject, SETTINGS);
    expect(v1.requires, "前提: v1 プランは requires を持たない").toBeUndefined();
    expect(m.previewRequires(v1)).toStrictEqual(["preview.base"]);

    const handmade = (requires: string[] | undefined, videoSpeed = 1, audioSpeed = 1) =>
      ({
        version: 2,
        ...(requires ? { requires } : {}),
        videoLayers: [{ id: "v", segments: [{ speed: videoSpeed }] }],
        audioLayers: [{ id: "a", kind: "clip", segments: [{ speed: audioSpeed }] }],
      }) as unknown as RenderPlan;

    const unsorted = deepFreeze(handmade(["trans.fade", "audio.eq", "audio.eq", "preview.base"], 1, 1));
    const snapshot = JSON.stringify(unsorted);
    const out = m.previewRequires(unsorted);
    expect(out).toStrictEqual(["audio.eq", "preview.base", "trans.fade"]);
    expect(JSON.stringify(unsorted), "入力を変えない").toBe(snapshot);
    expect(out).not.toBe(unsorted.requires);

    expect(m.previewRequires(deepFreeze(handmade(["time.freeze", "overlay.sticker"], 2, 1)))).toStrictEqual([
      "overlay.sticker", "preview.base", "preview.speed", "time.freeze",
    ]);
    expect(m.previewRequires(deepFreeze(handmade(undefined, 1, 1.5))), "音声 segment の speed でも preview.speed").toStrictEqual([
      "preview.base", "preview.speed",
    ]);
    expect(m.previewRequires(deepFreeze(handmade([], 1, 1)))).toStrictEqual(["preview.base"]);
    // 呼ぶたびに新しい配列
    const plan = handmade(["audio.eq"]);
    expect(m.previewRequires(plan)).not.toBe(m.previewRequires(plan));
    // 実プランでも昇順・重複なし
    const real = m.previewRequires(buildRenderPlan(fullProject() as unknown as RawProject, SETTINGS, { omit: ["overlay.sticker"] }));
    expect(real).toStrictEqual([...new Set(real)].sort());
    expect(real).toContain("preview.base");
  });

  it("RP-09 missing-features: 不足は昇順の missing で返る。capabilities が配列でない / 文字列以外を含むなら [] 扱い", () => {
    const project = fullProject();
    const caps = ["preview.base", "preview.speed", "geom.crop", "geom.flip", "look.lut33", "fx.chroma", "key.opacity", "key.transform", "time.freeze",
      "trans.fade", "trans.motion", "audio.fade"];
    const result = planOf(project, deepFreeze([...caps]));
    expect(result).toStrictEqual({ ok: false, reason: "missing-features", missing: ["audio.eq", "layer.multi"] });

    const onlyBase = planOf(project, ["preview.base"]);
    expect(onlyBase.ok).toBe(false);
    if (!onlyBase.ok) {
      expect(onlyBase.reason).toBe("missing-features");
      expect(onlyBase.missing).toStrictEqual(TWELVE.slice().sort());
    }

    // preview.speed だけが無い
    const fast = projectOf([trackOf("v1", [clipOf("a", "file:///a.mp4", { speed: 2 })])]);
    expect(planOf(fast, ["preview.base"])).toStrictEqual({ ok: false, reason: "missing-features", missing: ["preview.speed"] });
    expect(planOf(fast, ["preview.base", "preview.speed"]).ok).toBe(true);

    // 配列でない / 文字列以外を含む → [] 扱い(preview.base すら無い)
    const simpleProject = simple();
    for (const bad of ["preview.base", null, undefined, { 0: "preview.base", length: 1 }, 7, ["preview.base", 3], ["preview.base", null], [["preview.base"]]]) {
      // planOf は undefined を既定値に置き換えるので、本体を直接呼ぶ
      const r = rp().buildRealtimePreviewPlan(simpleProject, { buildPlan: realBuild, capabilities: bad as unknown as string[] });
      expect(r, JSON.stringify(bad)).toStrictEqual({ ok: false, reason: "missing-features", missing: ["preview.base"] });
    }
    expect(planOf(simpleProject, []), "空配列").toStrictEqual({ ok: false, reason: "missing-features", missing: ["preview.base"] });
  });

  it("RP-10 EMPTY_TIMELINE: empty-timeline、missing は []", () => {
    const expected = { ok: false, reason: "empty-timeline", missing: [] };
    expect(planOf(simple(), ALL_CAPS, () => { throw new PlanError("EMPTY_TIMELINE"); })).toStrictEqual(expected);
    // 実 builder でも同じ
    const empty = projectOf([], { videoUri: "" });
    expect(planOf(empty)).toStrictEqual(expected);
  });

  it("RP-11 DERIVED_MISSING: 逆再生クリップ(実 builder)で derived-missing。順再生に置き換えたプランを返さない", () => {
    const reversed = projectOf([trackOf("v1", [clipOf("a", "file:///a.mp4", { isReversed: true })])]);
    expect(() => buildRenderPlan(reversed as unknown as RawProject, SETTINGS, { omit: ["overlay.sticker"] }), "前提: derived 無しの builder は DERIVED_MISSING").toThrow();
    let calls = 0;
    const result = planOf(reversed, ALL_CAPS, (p, s, o) => {
      calls++;
      return realBuild(p, s, o);
    });
    expect(result).toStrictEqual({ ok: false, reason: "derived-missing", missing: [] });
    expect(calls, "順再生に直して再ビルドしない").toBe(1);
    expect(Object.keys(result)).not.toContain("plan");
    expect(Object.keys(result)).not.toContain("planJson");
  });

  it("RP-12 LUT_LIMIT / LAYER_LIMIT: それぞれ lut-limit / layer-limit", () => {
    expect(planOf(simple(), ALL_CAPS, () => { throw new PlanError("LUT_LIMIT"); })).toStrictEqual({ ok: false, reason: "lut-limit", missing: [] });
    expect(planOf(simple(), ALL_CAPS, () => { throw new PlanError("LAYER_LIMIT"); })).toStrictEqual({ ok: false, reason: "layer-limit", missing: [] });
    // 実 builder: 可視 video が 5 本
    const five = projectOf(Array.from({ length: 5 }, (_, i) => trackOf(`v${i + 1}`, [clipOf(`c${i + 1}`, `file:///m${i + 1}.mp4`)])));
    expect(planOf(five)).toStrictEqual({ ok: false, reason: "layer-limit", missing: [] });
  });

  it("RP-13 想定外の例外: RangeError 等で build-error。throw しない", () => {
    const thrown: unknown[] = [new RangeError("boom"), new TypeError("x"), new Error("plain"), "string", null, undefined, 42, { code: "EMPTY_TIMELINE" }];
    for (const value of thrown) {
      let result: RealtimePreviewPlan | undefined;
      expect(() => {
        result = planOf(simple(), ALL_CAPS, () => { throw value; });
      }, String(value)).not.toThrow();
      expect(result, String(value)).toStrictEqual({ ok: false, reason: "build-error", missing: [] });
    }
  });

  it("RP-14 決定性と差分: deep-equal な別オブジェクトで planJson が一致。text / sticker だけの変更でも一致。trim の変更では不一致", () => {
    const a = okPlan(fullProject());
    const b = okPlan(structuredClone(fullProject()));
    expect(b.planJson).toBe(a.planJson);
    expect(okPlan(fullProject()).planJson).toBe(a.planJson);

    const withText = (o: Obj) => fullProject({ textOverlays: [{ ...TEXT, ...o }] });
    expect(okPlan(withText({ x: 10, y: 90 })).planJson, "テキストの位置").toBe(a.planJson);
    expect(okPlan(withText({ text: "まったく別の文字" })).planJson, "テキストの文字").toBe(a.planJson);
    expect(okPlan(fullProject({ textOverlays: [] })).planJson, "テキストなし").toBe(a.planJson);
    expect(okPlan(fullProject({ stickers: [{ ...STICKER, x: 80, y: 10, scale: 3 }] })).planJson, "ステッカーの位置").toBe(a.planJson);
    expect(okPlan(fullProject({ stickers: [] })).planJson, "ステッカーなし").toBe(a.planJson);

    const trimmed = fullProject();
    (trimmed.tracks[0]!.clips[0] as unknown as Obj).trimEnd = 3;
    expect(okPlan(trimmed).planJson, "trim の変更").not.toBe(a.planJson);
    expect(okPlan(simple(1)).planJson).not.toBe(okPlan(simple(0)).planJson);
  });

  it("RP-15 ok の項目: durationSec === plan.output.durationSec、fps === 30、requires は previewRequires(plan) と一致", () => {
    const m = rp();
    for (const project of [simple(), fullProject(), projectOf([trackOf("v1", [clipOf("a", "file:///a.mp4", { speed: 2 })])])]) {
      const result = okPlan(project);
      expect(result.durationSec).toBe(result.plan.output.durationSec);
      expect(result.durationSec).toBeGreaterThan(0);
      expect(result.fps).toBe(30);
      expect(result.requires).toStrictEqual(m.previewRequires(result.plan));
      expect(typeof result.planJson).toBe("string");
    }
  });
});

// ===========================================================================
// 状態機械(RP-16〜RP-37)
// ===========================================================================

const planEv = (json: string, durationSec = 10): PreviewEvent => ({
  type: "plan",
  result: { ok: true, plan: { output: { durationSec } } as unknown as RenderPlan, planJson: json, durationSec, fps: 30, requires: ["preview.base"] },
});
const badPlanEv = (reason: FallbackReason = "missing-features", missing: string[] = ["layer.multi"]): PreviewEvent => ({
  type: "plan",
  result: { ok: false, reason, missing },
});
const E = {
  play: { type: "play" } as PreviewEvent,
  pause: { type: "pause" } as PreviewEvent,
  suspend: { type: "suspend" } as PreviewEvent,
  resume: { type: "resume" } as PreviewEvent,
  dispose: { type: "dispose" } as PreviewEvent,
  seek: (timeSec: number): PreviewEvent => ({ type: "seek", timeSec }),
  resolved: (generation: number, durationSec = 10): PreviewEvent => ({ type: "loadResolved", generation, durationSec }),
  rejected: (generation: number, code: string): PreviewEvent => ({ type: "loadRejected", generation, code }),
  time: (generation: number, timeSec: number): PreviewEvent => ({ type: "nativeTime", generation, timeSec }),
  loop: (generation: number): PreviewEvent => ({ type: "nativeLoop", generation }),
  error: (generation: number, code: string): PreviewEvent => ({ type: "nativeError", generation, code }),
  interrupted: (generation: number, reason: "background" | "audio" | "export"): PreviewEvent => ({ type: "interrupted", generation, reason }),
};

/** イベントを順に流し、最後の遷移と、全遷移の effects / states の連結を返す */
function drive(start: Model, ...events: PreviewEvent[]) {
  let model = start;
  const effects: PreviewEffect[] = [];
  const states: RealtimePreviewState[] = [];
  let last: Transition | undefined;
  for (const event of events) {
    last = rp().transition(model, event);
    model = last.model;
    effects.push(...last.effects);
    states.push(...last.states);
  }
  return { model, effects, states, last: last! };
}
const fresh = () => rp().initialModel("ok");
/** loading(generation 1, plan "A")。wantPlaying は呼び出し側が play で決める */
const loadingModel = (json = "A") => drive(fresh(), planEv(json)).model;
const pausedModel = (json = "A", durationSec = 10) => drive(fresh(), planEv(json, durationSec), E.resolved(1, durationSec)).model;
const playingModel = (json = "A", durationSec = 10) => drive(pausedModel(json, durationSec), E.play).model;
const readyModel = (json = "A", durationSec = 10): Model => ({
  ...pausedModel(json, durationSec),
  state: { status: "ready", generation: 1, durationSec },
});
const errorModel = () => drive(loadingModel("A"), E.rejected(1, "E_ENCODER")).model;
const fallbackModel = () => drive(fresh(), badPlanEv()).model;

/** 古い / 無関係なイベントの無視: effects なし・states なし・model は同一参照 */
function expectIgnored(model: Model, event: PreviewEvent, note: string) {
  const r = rp().transition(model, event);
  expect(r.effects, `${note}: effects`).toStrictEqual([]);
  expect(r.states, `${note}: states`).toStrictEqual([]);
  expect(r.model, `${note}: model は同一参照`).toBe(model);
}

describe("状態機械 transition", () => {
  it("RP-16 初期状態: ok → idle。他の 3 つは対応する fallback", () => {
    const m = rp();
    const idle = m.initialModel("ok");
    expect(idle.state).toStrictEqual({ status: "idle" });
    expect(idle.generation).toBe(0);
    expect([idle.loadedJson, idle.pendingJson, idle.failedJson]).toStrictEqual([null, null, null]);
    expect([idle.errorCount, idle.wantPlaying, idle.timeSec, idle.suspended, idle.disposed]).toStrictEqual([0, false, 0, false, false]);
    for (const reason of ["no-native", "no-preview-api", "disabled"] as const) {
      const model = m.initialModel(reason);
      expect(model.state, reason).toStrictEqual({ status: "fallback", reason, missing: [] });
      // T1: 固定 fallback では plan を無視する
      expectIgnored(model, planEv("A"), `${reason} + plan ok`);
      expectIgnored(model, E.play, `${reason} + play`);
    }
  });

  it("RP-17 idle からの load(T3): loading{1, hasFrame:false}、effects は [load(1, json, 0)]", () => {
    const r = rp().transition(fresh(), planEv("A"));
    expect(r.model.generation).toBe(1);
    expect(r.model.pendingJson).toBe("A");
    expect(r.model.loadedJson).toBeNull();
    expect(r.model.loadStartSec).toBe(0);
    expect(r.model.wantPlaying).toBe(false);
    expect(r.model.state).toStrictEqual({ status: "loading", generation: 1, hasFrame: false });
    expect(r.states).toStrictEqual([{ status: "loading", generation: 1, hasFrame: false }]);
    expect(r.effects).toStrictEqual([{ type: "load", generation: 1, planJson: "A", startSec: 0 }]);
    // 元の model は変えない
    expect(fresh().generation).toBe(0);
  });

  it("RP-18 loadResolved の publish 順(T5): wantPlaying 偽 → [ready, paused]・effects []。真 → [ready, playing]・[play(1)]", () => {
    const m = rp();
    const idle = drive(fresh(), planEv("A"));
    const resolved = m.transition(idle.model, E.resolved(1, 8));
    expect(resolved.states).toStrictEqual([
      { status: "ready", generation: 1, durationSec: 8 },
      { status: "paused", generation: 1, durationSec: 8 },
    ]);
    expect(resolved.effects).toStrictEqual([]);
    expect(resolved.model.state).toStrictEqual({ status: "paused", generation: 1, durationSec: 8 });
    expect(resolved.model.loadedJson).toBe("A");
    expect(resolved.model.pendingJson).toBeNull();
    expect(resolved.model.failedJson).toBeNull();
    expect(resolved.model.errorCount).toBe(0);

    const wanting = drive(fresh(), planEv("A"), E.play);
    expect(wanting.model.wantPlaying).toBe(true);
    const playing = m.transition(wanting.model, E.resolved(1, 8));
    expect(playing.states).toStrictEqual([
      { status: "ready", generation: 1, durationSec: 8 },
      { status: "playing", generation: 1, durationSec: 8 },
    ]);
    expect(playing.effects).toStrictEqual([{ type: "play", generation: 1 }]);
    expect(playing.model.state).toStrictEqual({ status: "playing", generation: 1, durationSec: 8 });
  });

  it("RP-19 同一プランは再ビルドしない(T2): ready / playing / paused / loading の各状態で effects []・model 同一参照", () => {
    const cases: [string, Model][] = [
      ["loading", loadingModel("A")],
      ["ready", readyModel("A")],
      ["paused", pausedModel("A")],
      ["playing", playingModel("A")],
    ];
    for (const [name, model] of cases) expectIgnored(model, planEv("A"), name);
    // loading 中は pendingJson と照合する(loadedJson が別でも、pending と同じなら無視)
    const replacing = drive(playingModel("A"), planEv("B")).model;
    expect(replacing.state.status).toBe("loading");
    expectIgnored(replacing, planEv("B"), "loading(pending B)");
    // 違う JSON は無視されない
    expect(rp().transition(pausedModel("A"), planEv("B")).effects).toHaveLength(1);
  });

  it("RP-20 再生中のプラン変更: loading{g+1, hasFrame:true}・effects は [load] のみ(release / pause を含まない)。resolve 後に [play(g+1)]", () => {
    const m = rp();
    const playing = drive(playingModel("A"), E.time(1, 2.5)).model;
    expect(playing.timeSec).toBe(2.5);
    const r = m.transition(playing, planEv("B"));
    expect(r.model.generation).toBe(2);
    expect(r.model.state).toStrictEqual({ status: "loading", generation: 2, hasFrame: true });
    expect(r.states).toStrictEqual([{ status: "loading", generation: 2, hasFrame: true }]);
    expect(r.effects).toStrictEqual([{ type: "load", generation: 2, planJson: "B", startSec: 2.5 }]);
    expect(r.model.wantPlaying).toBe(true);
    expect(r.model.loadedJson).toBe("A");
    expect(r.model.pendingJson).toBe("B");
    expect(r.model.loadStartSec).toBe(2.5);

    const resolved = m.transition(r.model, E.resolved(2, 10));
    expect(resolved.effects).toStrictEqual([{ type: "play", generation: 2 }]);
    expect(resolved.states.map((s) => s.status)).toStrictEqual(["ready", "playing"]);
    expect(resolved.model.loadedJson).toBe("B");
    expect(resolved.model.pendingJson).toBeNull();
  });

  it("RP-21 古い世代の結果: 古い loadResolved / loadRejected は無視(model 同一参照)", () => {
    const loading = drive(fresh(), planEv("A"), planEv("B")).model; // generation 2
    expect(loading.generation).toBe(2);
    for (const generation of [1, 0, 3]) {
      expectIgnored(loading, E.resolved(generation), `loadResolved(${generation})`);
      expectIgnored(loading, E.rejected(generation, "E_ENCODER"), `loadRejected(${generation})`);
      expectIgnored(loading, E.rejected(generation, "E_BUSY"), `loadRejected busy(${generation})`);
    }
    const paused = pausedModel("A");
    expectIgnored(paused, E.resolved(0), "paused に古い loadResolved");
    expectIgnored(paused, E.rejected(0, "E_ENCODER"), "paused に古い loadRejected");
  });

  it("RP-22 連続 5 回の編集: 世代 1..5 が単調増加、load が 5 個。loadResolved(1..4) はどの順で届いても無視され、5 だけが遷移する", () => {
    const m = rp();
    const plans = ["P1", "P2", "P3", "P4", "P5"];
    const run = drive(fresh(), ...plans.map((p) => planEv(p)));
    expect(run.effects.map((e) => (e as { generation: number }).generation)).toStrictEqual([1, 2, 3, 4, 5]);
    expect(run.effects.every((e) => e.type === "load")).toBe(true);
    expect(run.effects.map((e) => (e as { planJson: string }).planJson)).toStrictEqual(plans);
    expect(run.model.generation).toBe(5);

    for (const order of [[1, 2, 3, 4], [4, 3, 2, 1], [2, 4, 1, 3]]) {
      let model = run.model;
      for (const generation of order) {
        const r = m.transition(model, E.resolved(generation));
        expect(r.model, `before 5: resolved(${generation})`).toBe(model);
        expect(r.effects).toStrictEqual([]);
        expect(r.states).toStrictEqual([]);
      }
      const done = m.transition(model, E.resolved(5));
      expect(done.states.map((s) => s.status)).toStrictEqual(["ready", "paused"]);
      expect(done.model.loadedJson).toBe("P5");
      // 5 の後に届く古い結果も無視
      model = done.model;
      for (const generation of order) expectIgnored(model, E.resolved(generation), `after 5: resolved(${generation})`);
      for (const generation of order) expectIgnored(model, E.rejected(generation, "E_ENCODER"), `after 5: rejected(${generation})`);
    }
  });

  it("RP-23 busy 系の reject(T6): E_BUSY / E_CANCELLED / E_INTERRUPTED → fallback{busy}・errorCount 不変。次の plan で再試行する", () => {
    const m = rp();
    for (const code of ["E_BUSY", "E_CANCELLED", "E_INTERRUPTED"]) {
      const before = drive(fresh(), planEv("A"), E.rejected(1, "E_ENCODER"), planEv("B")); // errorCount 1 のまま loading(2)
      expect(before.model.errorCount).toBe(1);
      const r = m.transition(before.model, E.rejected(2, code));
      expect(r.model.state, code).toStrictEqual({ status: "fallback", reason: "busy", missing: [] });
      expect(r.states, code).toStrictEqual([{ status: "fallback", reason: "busy", missing: [] }]);
      expect(r.model.errorCount, code).toBe(1);
      expect(r.model.pendingJson).toBeNull();
      expect(r.model.loadedJson).toBeNull();
      expect(r.effects.some((e) => e.type === "load" || e.type === "play"), code).toBe(false);
      // 固定ではない: 同じ JSON の plan でも再試行する(failedJson ではない)
      const retry = m.transition(r.model, planEv("B"));
      expect(retry.effects, code).toStrictEqual([{ type: "load", generation: 3, planJson: "B", startSec: 0 }]);
      expect(retry.model.state, code).toStrictEqual({ status: "loading", generation: 3, hasFrame: false });
    }
    // 再生中に差し替えた load が busy で戻った場合も loadedJson は捨てる
    const replacing = drive(playingModel("A"), planEv("B")).model;
    const r = m.transition(replacing, E.rejected(2, "E_BUSY"));
    expect(r.model.state).toStrictEqual({ status: "fallback", reason: "busy", missing: [] });
    expect([r.model.loadedJson, r.model.pendingJson]).toStrictEqual([null, null]);
  });

  it("RP-24 エラーの固定(T7): error{code}・[release]。同じ JSON の plan は無視、違う JSON は新しい load", () => {
    const m = rp();
    const loading = loadingModel("A");
    const r = m.transition(loading, E.rejected(1, "E_ENCODER"));
    expect(r.model.state).toStrictEqual({ status: "error", code: "E_ENCODER" });
    expect(r.states).toStrictEqual([{ status: "error", code: "E_ENCODER" }]);
    expect(r.effects).toStrictEqual([{ type: "release" }]);
    expect(r.model.errorCount).toBe(1);
    expect(r.model.failedJson).toBe("A");
    expect(r.model.pendingJson).toBeNull();
    expect(r.model.loadedJson).toBeNull();
    expect(r.model.wantPlaying).toBe(false);

    expectIgnored(r.model, planEv("A"), "同じ JSON(failedJson)");
    const next = m.transition(r.model, planEv("B"));
    expect(next.effects).toStrictEqual([{ type: "load", generation: 2, planJson: "B", startSec: 0 }]);
    expect(next.model.state).toStrictEqual({ status: "loading", generation: 2, hasFrame: false });

    // 再生中の差し替えが失敗: failedJson は pending(B)、両 JSON は null
    const replacing = drive(playingModel("A"), planEv("B")).model;
    const failed = m.transition(replacing, E.rejected(2, "E_INPUT_UNREADABLE"));
    expect(failed.model.failedJson).toBe("B");
    expect([failed.model.pendingJson, failed.model.loadedJson]).toStrictEqual([null, null]);
    expect(failed.model.wantPlaying).toBe(false);
    expect(failed.effects).toStrictEqual([{ type: "release" }]);
  });

  it("RP-25 遮断: 連続 3 回で fallback{native-error}、以後の plan は無視。途中の成功でカウントが 0 に戻る", () => {
    const m = rp();
    let model = fresh();
    for (let i = 1; i <= 2; i++) {
      model = drive(model, planEv(`E${i}`), E.rejected(model.generation + 1, "E_ENCODER")).model;
      expect(model.state, `${i} 回目`).toStrictEqual({ status: "error", code: "E_ENCODER" });
      expect(model.errorCount).toBe(i);
    }
    const third = drive(model, planEv("E3"));
    const blocked = m.transition(third.model, E.rejected(third.model.generation, "E_ENCODER"));
    expect(blocked.model.errorCount).toBe(3);
    expect(blocked.model.state).toStrictEqual({ status: "fallback", reason: "native-error", missing: [] });
    expect(blocked.states).toStrictEqual([{ status: "fallback", reason: "native-error", missing: [] }]);
    expect(blocked.effects).toStrictEqual([{ type: "release" }]);
    for (const json of ["E1", "E3", "NEW"]) expectIgnored(blocked.model, planEv(json), `遮断後の plan ${json}`);

    // 途中の成功で戻る: err, ok, err, err → error(2 回)、もう 1 回で遮断
    let m2 = drive(fresh(), planEv("X1"), E.rejected(1, "E_ENCODER"), planEv("X2"), E.resolved(2)).model;
    expect(m2.errorCount).toBe(0);
    m2 = drive(m2, planEv("X3"), E.rejected(3, "E_ENCODER"), planEv("X4"), E.rejected(4, "E_ENCODER")).model;
    expect(m2.errorCount).toBe(2);
    expect(m2.state).toStrictEqual({ status: "error", code: "E_ENCODER" });
    m2 = drive(m2, planEv("X5"), E.rejected(5, "E_ENCODER")).model;
    expect(m2.state).toStrictEqual({ status: "fallback", reason: "native-error", missing: [] });
  });

  it("RP-26 再生中に非対応へ(T4): [release]・wantPlaying 偽・世代が進み、遅れて届く loadResolved は無視", () => {
    const m = rp();
    const playing = playingModel("A");
    const r = m.transition(playing, badPlanEv("missing-features", ["layer.multi"]));
    expect(r.effects).toStrictEqual([{ type: "release" }]);
    expect(r.model.wantPlaying).toBe(false);
    expect(r.model.generation).toBe(playing.generation + 1);
    expect(r.model.state).toStrictEqual({ status: "fallback", reason: "missing-features", missing: ["layer.multi"] });
    expect(r.states).toStrictEqual([{ status: "fallback", reason: "missing-features", missing: ["layer.multi"] }]);
    expect([r.model.loadedJson, r.model.pendingJson]).toStrictEqual([null, null]);

    // 遅れて届く loadResolved(古い世代)
    expectIgnored(r.model, E.resolved(playing.generation), "古い loadResolved");

    // loading 中(pending のみ)でも release
    const loading = loadingModel("A");
    const r2 = m.transition(loading, badPlanEv("empty-timeline", []));
    expect(r2.effects).toStrictEqual([{ type: "release" }]);
    expectIgnored(r2.model, E.resolved(1), "pending の loadResolved");
    // 非対応のあとに対応プランが来たら新しい load
    const back = m.transition(r.model, planEv("A"));
    expect(back.effects).toStrictEqual([{ type: "load", generation: r.model.generation + 1, planJson: "A", startSec: 0 }]);
  });

  it("RP-27 何も保持していない非対応(T4): effects []", () => {
    const m = rp();
    const r = m.transition(fresh(), badPlanEv("build-error", []));
    expect(r.effects).toStrictEqual([]);
    expect(r.model.state).toStrictEqual({ status: "fallback", reason: "build-error", missing: [] });
    expect(r.states).toStrictEqual([{ status: "fallback", reason: "build-error", missing: [] }]);
    expect(r.model.generation).toBe(1);
    // fallback 同士の再通知でも保持していなければ effects []
    expect(m.transition(r.model, badPlanEv("derived-missing", [])).effects).toStrictEqual([]);
  });

  it("RP-28 play / pause の表: 7 状態 × 2 intent が T8〜T12 どおり", () => {
    const m = rp();

    // idle
    expectIgnored(fresh(), E.play, "idle + play");
    expectIgnored(fresh(), E.pause, "idle + pause");

    // loading: wantPlaying だけ(T9 / T11)
    const loading = loadingModel("A");
    const loadingPlay = m.transition(loading, E.play);
    expect(loadingPlay.model.wantPlaying).toBe(true);
    expect(loadingPlay.effects).toStrictEqual([]);
    expect(loadingPlay.states).toStrictEqual([]);
    expect(loadingPlay.model.state).toBe(loading.state);
    const loadingPause = m.transition(loadingPlay.model, E.pause);
    expect(loadingPause.model.wantPlaying).toBe(false);
    expect(loadingPause.effects).toStrictEqual([]);
    expect(loadingPause.states).toStrictEqual([]);
    expect(loadingPause.model.state).toBe(loading.state);

    // ready / paused + play(T8)
    for (const [name, model] of [["ready", readyModel("A")], ["paused", pausedModel("A")]] as const) {
      const r = m.transition(model, E.play);
      expect(r.model.wantPlaying, name).toBe(true);
      expect(r.model.state, name).toStrictEqual({ status: "playing", generation: 1, durationSec: 10 });
      expect(r.states, name).toStrictEqual([{ status: "playing", generation: 1, durationSec: 10 }]);
      expect(r.effects, name).toStrictEqual([{ type: "play", generation: 1 }]);
      // ready / paused + pause は無視(T12)
      expectIgnored(model, E.pause, `${name} + pause`);
    }
    // 末尾にいる paused + play: [seek(0), play]、timeSec は 0
    const atEnd = { ...pausedModel("A"), timeSec: 9.99 };
    const restart = m.transition(atEnd, E.play);
    expect(restart.effects).toStrictEqual([{ type: "seek", generation: 1, timeSec: 0 }, { type: "play", generation: 1 }]);
    expect(restart.model.timeSec).toBe(0);
    expect(restart.model.state.status).toBe("playing");
    // 末尾の手前なら seek しない
    const near = m.transition({ ...pausedModel("A"), timeSec: 9.9 }, E.play);
    expect(near.effects).toStrictEqual([{ type: "play", generation: 1 }]);
    expect(near.model.timeSec).toBe(9.9);

    // playing: play は無視、pause は T10
    const playing = playingModel("A");
    expectIgnored(playing, E.play, "playing + play");
    const paused = m.transition(playing, E.pause);
    expect(paused.model.wantPlaying).toBe(false);
    expect(paused.model.state).toStrictEqual({ status: "paused", generation: 1, durationSec: 10 });
    expect(paused.states).toStrictEqual([{ status: "paused", generation: 1, durationSec: 10 }]);
    expect(paused.effects).toStrictEqual([{ type: "pause", generation: 1 }]);

    // error / fallback は両方無視
    expectIgnored(errorModel(), E.play, "error + play");
    expectIgnored(errorModel(), E.pause, "error + pause");
    expectIgnored(fallbackModel(), E.play, "fallback + play");
    expectIgnored(fallbackModel(), E.pause, "fallback + pause");
  });

  it("RP-29 seek: clamp される。NaN は 0。loading 中は保存のみで resolve 時に [seek, play]。再生中は [seek] で state 不変", () => {
    const m = rp();
    const paused = pausedModel("A", 10);
    const cases: [number, number][] = [[2.5, 2.5], [NaN, 0], [-1, 0], [-Infinity, 0], [Infinity, 9.966667], [100, 9.966667], [0, 0]];
    for (const [input, expected] of cases) {
      const r = m.transition(paused, E.seek(input));
      expect(r.model.timeSec, `seek(${input})`).toBeCloseTo(expected, 6);
      expect(r.effects, `seek(${input})`).toHaveLength(1);
      expect(r.effects[0]).toMatchObject({ type: "seek", generation: 1 });
      expect((r.effects[0] as { timeSec: number }).timeSec).toBeCloseTo(expected, 6);
      expect(r.states, `seek(${input})`).toStrictEqual([]);
      expect(r.model.state, `seek(${input}): state 不変(同一参照)`).toBe(paused.state);
    }
    // 再生中も [seek] だけで state 不変
    const playing = playingModel("A", 10);
    const ps = m.transition(playing, E.seek(4));
    expect(ps.effects).toStrictEqual([{ type: "seek", generation: 1, timeSec: 4 }]);
    expect(ps.states).toStrictEqual([]);
    expect(ps.model.state).toBe(playing.state);
    expect(ps.model.wantPlaying).toBe(true);

    // loading 中: 保存のみ(duration 未確定なので下限 0 だけ)。resolve 時に clamp して [seek, play] の順
    const loading = drive(fresh(), planEv("A", 10), E.play);
    const stored = m.transition(loading.model, E.seek(100));
    expect(stored.effects).toStrictEqual([]);
    expect(stored.states).toStrictEqual([]);
    expect(stored.model.state).toBe(loading.model.state);
    expect(stored.model.timeSec).toBeGreaterThanOrEqual(100);
    expect(m.transition(loading.model, E.seek(NaN)).model.timeSec).toBe(0);
    expect(m.transition(loading.model, E.seek(-5)).model.timeSec).toBe(0);
    const resolved = m.transition(stored.model, E.resolved(1, 10));
    expect(resolved.effects).toHaveLength(2);
    expect(resolved.effects[0]).toMatchObject({ type: "seek", generation: 1 });
    expect((resolved.effects[0] as { timeSec: number }).timeSec).toBeCloseTo(9.966667, 6);
    expect(resolved.effects[1]).toStrictEqual({ type: "play", generation: 1 });
    expect(resolved.model.timeSec).toBeCloseTo(9.966667, 6);

    // wantPlaying 偽なら [seek] だけ
    const quiet = drive(fresh(), planEv("A"), E.seek(3));
    const quietResolved = m.transition(quiet.model, E.resolved(1, 10));
    expect(quietResolved.effects).toStrictEqual([{ type: "seek", generation: 1, timeSec: 3 }]);
    // loadStartSec と同じなら seek しない
    const same = drive(fresh(), planEv("A"), E.seek(0));
    expect(m.transition(same.model, E.resolved(1, 10)).effects).toStrictEqual([]);
    // idle(T14)でも保存だけ
    const idleSeek = m.transition(fresh(), E.seek(7));
    expect(idleSeek.effects).toStrictEqual([]);
    expect(idleSeek.model.timeSec).toBe(7);
  });

  it("RP-30 nativeTime: 現世代かつ playing のみ反映。paused・古い世代は無視。state は同一参照", () => {
    const m = rp();
    const playing = playingModel("A", 10);
    const r = m.transition(playing, E.time(1, 3.25));
    expect(r.model.timeSec).toBe(3.25);
    expect(r.model.state, "state は同一参照").toBe(playing.state);
    expect(r.states).toStrictEqual([]);
    expect(r.effects).toStrictEqual([]);
    // clamp
    expect(m.transition(playing, E.time(1, 100)).model.timeSec).toBeCloseTo(9.966667, 6);
    expect(m.transition(playing, E.time(1, -3)).model.timeSec).toBe(0);
    // 無視される場合
    expectIgnored(pausedModel("A"), E.time(1, 3), "paused");
    expectIgnored(readyModel("A"), E.time(1, 3), "ready");
    expectIgnored(loadingModel("A"), E.time(1, 3), "loading");
    expectIgnored(playing, E.time(0, 3), "古い世代 0");
    expectIgnored(playing, E.time(2, 3), "未来の世代 2");
    expectIgnored(errorModel(), E.time(1, 3), "error");
    // 再生中のプラン変更後に古い世代の時刻が遅れて届く
    const replacing = drive(playing, planEv("B")).model;
    expectIgnored(replacing, E.time(1, 5), "世代交代後の古い時刻");
  });

  it("RP-31 nativeLoop: timeSec = 0、playing のまま", () => {
    const m = rp();
    const playing = drive(playingModel("A"), E.time(1, 8.5)).model;
    expect(playing.timeSec).toBe(8.5);
    const r = m.transition(playing, E.loop(1));
    expect(r.model.timeSec).toBe(0);
    expect(r.model.state).toBe(playing.state);
    expect(r.model.state.status).toBe("playing");
    expect(r.effects).toStrictEqual([]);
    expect(r.states).toStrictEqual([]);
    expect(r.model.wantPlaying).toBe(true);
    expectIgnored(playing, E.loop(2), "古い世代");
    expectIgnored(pausedModel("A"), E.loop(1), "paused");
    expectIgnored(loadingModel("A"), E.loop(1), "loading");
  });

  it("RP-32 nativeError: 現世代は RP-24 と同じ。古い世代は無視", () => {
    const m = rp();
    for (const [name, model] of [["playing", playingModel("A")], ["paused", pausedModel("A")]] as const) {
      const r = m.transition(model, E.error(1, "E_ENCODER"));
      expect(r.model.state, name).toStrictEqual({ status: "error", code: "E_ENCODER" });
      expect(r.states, name).toStrictEqual([{ status: "error", code: "E_ENCODER" }]);
      expect(r.effects, name).toStrictEqual([{ type: "release" }]);
      expect(r.model.errorCount, name).toBe(1);
      expect(r.model.failedJson, name).toBe("A");
      expect([r.model.loadedJson, r.model.pendingJson], name).toStrictEqual([null, null]);
      expect(r.model.wantPlaying, name).toBe(false);
      expectIgnored(r.model, planEv("A"), `${name}: 同じ JSON`);
      expect(m.transition(r.model, planEv("B")).effects[0], name).toMatchObject({ type: "load", planJson: "B" });
    }
    const playing = playingModel("A");
    expectIgnored(playing, E.error(0, "E_ENCODER"), "古い世代");
    expectIgnored(playing, E.error(2, "E_ENCODER"), "未来の世代");
    // 3 回で遮断(RP-25 と同じ数え方)
    let model = fresh();
    for (let i = 1; i <= 3; i++) {
      model = drive(model, planEv(`N${i}`), E.resolved(model.generation + 1), E.error(model.generation + 1, "E_ENCODER")).model;
      expect(model.errorCount, `${i} 回目`).toBe(1); // resolve で毎回 0 に戻る
    }
    let blocked = fresh();
    for (let i = 1; i <= 3; i++) blocked = drive(blocked, planEv(`M${i}`), E.rejected(blocked.generation + 1, "E_X")).model;
    expect(blocked.state).toStrictEqual({ status: "fallback", reason: "native-error", missing: [] });
  });

  it("RP-33 interrupted: background / audio → paused・effects []。export → fallback{busy}・世代が進む・effects []", () => {
    const m = rp();
    for (const reason of ["background", "audio"] as const) {
      const playing = playingModel("A");
      const r = m.transition(playing, E.interrupted(1, reason));
      expect(r.model.state, reason).toStrictEqual({ status: "paused", generation: 1, durationSec: 10 });
      expect(r.states, reason).toStrictEqual([{ status: "paused", generation: 1, durationSec: 10 }]);
      expect(r.effects, reason).toStrictEqual([]);
      expect(r.model.wantPlaying, reason).toBe(false);
      expect(r.model.loadedJson, "プランは保持").toBe("A");
      expectIgnored(pausedModel("A"), E.interrupted(1, reason), `${reason}: paused は無視`);
      expectIgnored(playing, E.interrupted(2, reason), `${reason}: 古い世代`);
    }
    for (const [name, model] of [["playing", playingModel("A")], ["paused", pausedModel("A")], ["loading", loadingModel("A")]] as const) {
      const r = m.transition(model, E.interrupted(model.generation, "export"));
      expect(r.model.state, name).toStrictEqual({ status: "fallback", reason: "busy", missing: [] });
      expect(r.states, name).toStrictEqual([{ status: "fallback", reason: "busy", missing: [] }]);
      expect(r.model.generation, name).toBe(model.generation + 1);
      expect([r.model.loadedJson, r.model.pendingJson], name).toStrictEqual([null, null]);
      expect(r.model.wantPlaying, name).toBe(false);
      expect(r.effects, name).toStrictEqual([]);
      // 世代が進んだので遅れて届く結果は無視
      expectIgnored(r.model, E.resolved(model.generation), `${name}: 遅れた loadResolved`);
      // 古い世代の export 通知は無視
      expectIgnored(model, E.interrupted(model.generation + 5, "export"), `${name}: 古い export`);
    }
  });

  it("RP-34 suspend / resume: [release] は保持中のときだけ。timeSec は保持。resume で再ビルドできる", () => {
    const m = rp();
    const playing = drive(playingModel("A"), E.time(1, 4.2)).model;
    const s = m.transition(playing, E.suspend);
    expect(s.model.suspended).toBe(true);
    expect(s.model.generation).toBe(playing.generation + 1);
    expect(s.model.wantPlaying).toBe(false);
    expect(s.model.state).toStrictEqual({ status: "idle" });
    expect(s.states).toStrictEqual([{ status: "idle" }]);
    expect(s.effects).toStrictEqual([{ type: "release" }]);
    expect(s.model.timeSec).toBe(4.2);
    // suspend 中の plan は無視(T1)
    expectIgnored(s.model, planEv("A"), "suspended + plan");
    // 古い世代の結果は無視
    expectIgnored(s.model, E.resolved(playing.generation), "suspend 後の古い loadResolved");

    const r = m.transition(s.model, E.resume);
    expect(r.model.suspended).toBe(false);
    expect(r.effects).toStrictEqual([]);
    // 再ビルドで同じプランも load される(state が idle なので T2 に当たらない)。開始位置は保持した timeSec
    const rebuilt = m.transition(r.model, planEv("A"));
    expect(rebuilt.effects).toStrictEqual([{ type: "load", generation: s.model.generation + 1, planJson: "A", startSec: 4.2 }]);

    // 保持していない(idle)なら release しない
    const idle = m.transition(fresh(), E.suspend);
    expect(idle.effects).toStrictEqual([]);
    expect(idle.model.suspended).toBe(true);
    // loading 中(pending のみ)でも保持中とみなす
    const loading = m.transition(loadingModel("A"), E.suspend);
    expect(loading.effects).toStrictEqual([{ type: "release" }]);
    // paused でも release
    expect(m.transition(pausedModel("A"), E.suspend).effects).toStrictEqual([{ type: "release" }]);
  });

  it("RP-35 dispose: [release] が 1 回。以後どのイベントも effects []", () => {
    const m = rp();
    const playing = playingModel("A");
    const d = m.transition(playing, E.dispose);
    expect(d.effects).toStrictEqual([{ type: "release" }]);
    expect(d.model.disposed).toBe(true);
    expect(d.model.state).toStrictEqual({ status: "idle" });
    expect(d.states).toStrictEqual([{ status: "idle" }]);

    const events: PreviewEvent[] = [
      planEv("A"), planEv("Z"), badPlanEv(), E.play, E.pause, E.seek(3), E.time(1, 3), E.loop(1), E.error(1, "E_ENCODER"),
      E.interrupted(1, "export"), E.interrupted(1, "background"), E.resolved(1), E.resolved(2), E.rejected(1, "E_ENCODER"), E.rejected(2, "E_BUSY"),
      E.suspend, E.resume, E.dispose,
    ];
    for (const event of events) {
      const r = m.transition(d.model, event);
      expect(r.effects, event.type).toStrictEqual([]);
      expect(r.states, event.type).toStrictEqual([]);
    }
    // 保持していない idle でも dispose は release を出す(T21)
    expect(m.transition(fresh(), E.dispose).effects).toStrictEqual([{ type: "release" }]);
    // 二重 dispose は release しない
    expect(drive(playing, E.dispose, E.dispose).last.effects).toStrictEqual([]);
  });

  it("RP-36 surfaceOf: 7 状態と hasFrame の表どおり", () => {
    const m = rp();
    const table: [RealtimePreviewState, "native" | "fallback"][] = [
      [{ status: "idle" }, "fallback"],
      [{ status: "loading", generation: 1, hasFrame: false }, "fallback"],
      [{ status: "loading", generation: 1, hasFrame: true }, "native"],
      [{ status: "ready", generation: 1, durationSec: 5 }, "native"],
      [{ status: "playing", generation: 1, durationSec: 5 }, "native"],
      [{ status: "paused", generation: 1, durationSec: 5 }, "native"],
      [{ status: "error", code: "E_ENCODER" }, "fallback"],
      [{ status: "fallback", reason: "busy", missing: [] }, "fallback"],
    ];
    for (const [state, expected] of table) expect(m.surfaceOf(state), JSON.stringify(state)).toBe(expected);
  });

  it("RP-37 不変条件(乱数列): 世代は減らない / コマンドの世代は受理済みの最新 loadResolved と一致 / 未受理の世代の play は出ない / dispose 後は effect なし / load の世代は重複しない", () => {
    const m = rp();
    const rand = rng(0x3a37);
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
    const JSONS = ["A", "B", "C", "D"];
    const REASONS: FallbackReason[] = ["missing-features", "empty-timeline", "derived-missing", "build-error", "lut-limit"];
    const REJECT_CODES = ["E_BUSY", "E_CANCELLED", "E_INTERRUPTED", "E_ENCODER", "E_INPUT_UNREADABLE", "E_UNSUPPORTED_VERSION"];
    const SEEKS = [-1, 0, 0.5, 2, 5.5, 9.99, 100, NaN, Infinity, -Infinity];

    let steps = 0;
    let model = m.initialModel("ok");
    let loadGens = new Set<number>();
    let accepted = new Set<number>();
    let lastAccepted: number | null = null;
    let disposedAfter = -1;

    const reset = () => {
      model = m.initialModel("ok");
      loadGens = new Set();
      accepted = new Set();
      lastAccepted = null;
      disposedAfter = -1;
    };
    const stale = () => model.generation + pick([-3, -2, -1, 1, 2]);

    while (steps < 2600) {
      steps++;
      const status = model.state.status;
      const r = rand();
      let event: PreviewEvent;
      if (r < 0.2) event = planEv(pick(JSONS), 8 + Math.floor(rand() * 5));
      else if (r < 0.23) event = badPlanEv(pick(REASONS), rand() < 0.5 ? [] : ["layer.multi"]);
      else if (r < 0.37) event = status === "loading" && rand() < 0.85 ? E.resolved(model.generation, 8 + Math.floor(rand() * 5)) : E.resolved(stale());
      else if (r < 0.41) event = status === "loading" && rand() < 0.5 ? E.rejected(model.generation, pick(REJECT_CODES)) : E.rejected(stale(), pick(REJECT_CODES));
      else if (r < 0.5) event = E.play;
      else if (r < 0.58) event = E.pause;
      else if (r < 0.66) event = E.seek(pick(SEEKS));
      else if (r < 0.78) event = rand() < 0.7 ? E.time(model.generation, rand() * 12) : E.time(stale(), rand() * 12);
      else if (r < 0.8) event = rand() < 0.7 ? E.loop(model.generation) : E.loop(stale());
      else if (r < 0.82) {
        const live = status === "playing" || status === "paused" || status === "ready" || status === "loading";
        event = live && rand() < 0.4 ? E.error(model.generation, pick(REJECT_CODES)) : E.error(stale(), "E_ENCODER");
      } else if (r < 0.88) {
        const live = status === "playing" || status === "paused" || status === "loading";
        const reason = pick(["background", "audio", "export"] as const);
        event = live && rand() < 0.5 ? E.interrupted(model.generation, reason) : E.interrupted(stale(), reason);
      } else if (r < 0.92) event = E.suspend;
      else if (r < 0.96) event = E.resume;
      else if (r < 0.9625) event = E.dispose;
      else event = planEv(pick(JSONS));

      const before = model;
      const out = m.transition(before, event);
      const label = `step ${steps} ${JSON.stringify(event)} from ${JSON.stringify(before.state)}`;

      // (a) 世代は減らない
      expect(out.model.generation, `(a) ${label}`).toBeGreaterThanOrEqual(before.generation);
      expect(out.states.length, `states は 0〜2 個: ${label}`).toBeLessThanOrEqual(2);

      // (d) dispose 後は effect を出さない
      if (before.disposed) {
        expect(out.effects, `(d) ${label}`).toStrictEqual([]);
        expect(out.states, `(d) ${label}`).toStrictEqual([]);
        expect(out.model, `(d) ${label}`).toBe(before);
      }

      // 受理済みの loadResolved(ready の publish で判定)
      if (event.type === "loadResolved" && out.states.some((s) => s.status === "ready")) {
        lastAccepted = event.generation;
        accepted.add(event.generation);
        expect(event.generation, `受理は現世代のみ: ${label}`).toBe(before.generation);
      }
      for (const effect of out.effects) {
        if (effect.type === "play" || effect.type === "pause" || effect.type === "seek") {
          // (b) / (c)
          expect(effect.generation, `(b) ${label}`).toBe(lastAccepted);
          expect(accepted.has(effect.generation), `(c) ${label}`).toBe(true);
          if (effect.type === "seek") {
            expect(Number.isFinite(effect.timeSec), `seek は有限: ${label}`).toBe(true);
            expect(effect.timeSec, `seek は 0 以上: ${label}`).toBeGreaterThanOrEqual(0);
          }
        }
        if (effect.type === "load") {
          // (e)
          expect(loadGens.has(effect.generation), `(e) load の世代が重複: ${label}`).toBe(false);
          loadGens.add(effect.generation);
          expect(effect.generation, `load の世代は発行済みの最新: ${label}`).toBe(out.model.generation);
        }
      }
      // 状態の整合
      const next = out.model.state;
      if (next.status === "ready" || next.status === "playing" || next.status === "paused") {
        expect(next.generation, `ready/playing/paused の世代は受理済み: ${label}`).toBe(lastAccepted);
      }
      if (next.status === "loading") expect(next.generation, `loading の世代: ${label}`).toBe(out.model.generation);
      expect(["native", "fallback"], label).toContain(m.surfaceOf(next));

      if (event.type === "dispose" && !before.disposed) {
        expect(out.effects, `dispose: ${label}`).toStrictEqual([{ type: "release" }]);
        disposedAfter = steps;
      }
      model = out.model;

      // dispose / 遮断のあとは数手だけ観察して作り直す(以降の乱数列を実のある状態に保つ)
      if ((disposedAfter > 0 && steps - disposedAfter >= 12) || (model.state.status === "fallback" && model.state.reason === "native-error" && rand() < 0.2)) reset();
    }
    expect(steps).toBeGreaterThanOrEqual(2000);
  });
});

// ===========================================================================
// Driver(RP-38〜RP-50)。fake native(deferred promise)と fake クロック
// ===========================================================================

type LoadCall = { sessionId: string; generation: number; planJson: string; startSec: number; d: Deferred<{ generation: number; durationSec: number; width: number; height: number }> };
type NativeCall = { name: string; args: unknown[] };

const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

interface HarnessOptions {
  native?: "none" | "default";
  version?: unknown;
  capabilities?: unknown;
  throwCapabilities?: boolean;
  enabled?: boolean;
  omitFunction?: string;
  nonFunction?: string;
}

let sessionSeq = 0;

function createHarness(options: HarnessOptions = {}) {
  const { createRealtimePreview } = rp();
  const calls: NativeCall[] = [];
  const loads: LoadCall[] = [];
  const buildCalls: unknown[][] = [];
  const behavior: Record<string, ((...args: unknown[]) => unknown) | undefined> = {};
  const listeners = new Set<(event: NativePreviewEvent) => void>();
  let listenerRemoved = 0;

  // fake クロック
  let now = 0;
  const timers: { at: number; run: () => void; cancelled: boolean; fired: boolean }[] = [];
  const scheduled: number[] = [];
  const schedule = (run: () => void, ms: number) => {
    const timer = { at: now + ms, run, cancelled: false, fired: false };
    timers.push(timer);
    scheduled.push(ms);
    return () => {
      timer.cancelled = true;
    };
  };
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((t) => !t.cancelled && !t.fired && t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = due.at;
      due.fired = true;
      due.run();
    }
    now = target;
  };

  const record = (name: string, fallback: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
      const custom = behavior[name];
      return custom ? custom(...args) : fallback(...args);
    };

  let native: Record<string, unknown> | null = null;
  if (options.native !== "none") {
    native = {
      previewLoad: record("previewLoad", (sessionId, generation, planJson, startSec) => {
        const d = deferred<{ generation: number; durationSec: number; width: number; height: number }>();
        loads.push({ sessionId: sessionId as string, generation: generation as number, planJson: planJson as string, startSec: startSec as number, d });
        return d.promise;
      }),
      previewPlay: record("previewPlay", () => Promise.resolve()),
      previewPause: record("previewPause", () => Promise.resolve()),
      previewSeek: record("previewSeek", (_s, _g, timeSec) => Promise.resolve({ timeSec, applied: true })),
      previewSetVolume: record("previewSetVolume", () => Promise.resolve()),
      previewRelease: record("previewRelease", () => Promise.resolve()),
    };
    if (options.omitFunction) delete native[options.omitFunction];
    if (options.nonFunction) native[options.nonFunction] = "not a function";
    if (options.version !== "absent") native.previewVersion = options.version === undefined ? 1 : options.version;
    if (options.throwCapabilities) {
      Object.defineProperty(native, "previewCapabilities", {
        get() {
          throw new Error("capabilities getter exploded");
        },
        enumerable: true,
      });
    } else if (options.capabilities !== "absent") {
      native.previewCapabilities = options.capabilities === undefined ? ALL_CAPS : options.capabilities;
    }
  }

  const buildPlan: BuildPlanFn = (project, settings, opts) => {
    buildCalls.push([project, settings, opts]);
    return realBuild(project, settings, opts);
  };

  const preview = createRealtimePreview({
    native,
    enabled: options.enabled ?? true,
    buildPlan,
    newSessionId: () => `session-${++sessionSeq}`,
    schedule,
    addNativeListener: (listener: (event: NativePreviewEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        listenerRemoved++;
      };
    },
  });

  const emit = (event: Partial<NativePreviewEvent> & { type: NativePreviewEvent["type"] }, sessionId = preview.sessionId) => {
    const full = { sessionId, generation: 1, ...event } as NativePreviewEvent;
    for (const listener of [...listeners]) listener(full);
  };
  const count = (name: string) => calls.filter((c) => c.name === name).length;
  const argsOf = (name: string) => calls.filter((c) => c.name === name).map((c) => c.args);

  /** project を update → debounce 経過 → previewLoad の呼び出しを待つ */
  async function loadProject(project: VideoProject): Promise<LoadCall> {
    const before = loads.length;
    preview.update(project);
    advance(150);
    await settle();
    expect(loads.length, "previewLoad が呼ばれる").toBe(before + 1);
    return loads[loads.length - 1]!;
  }
  async function resolveLoad(call: LoadCall, durationSec = 10) {
    call.d.resolve({ generation: call.generation, durationSec, width: 1280, height: 720 });
    await settle();
  }
  async function toPaused(project: VideoProject = simple(0), durationSec = 10) {
    const call = await loadProject(project);
    await resolveLoad(call, durationSec);
    expect(preview.getState().status).toBe("paused");
    return call;
  }
  async function toPlaying(project: VideoProject = simple(0), durationSec = 10) {
    const call = await toPaused(project, durationSec);
    preview.play();
    await settle();
    expect(preview.getState().status).toBe("playing");
    return call;
  }

  return { preview, native, calls, loads, buildCalls, behavior, listeners, scheduled, advance, emit, count, argsOf, loadProject, resolveLoad, toPaused, toPlaying, listenerRemoved: () => listenerRemoved };
}

describe("Driver", () => {
  it("RP-38 debounce: 150ms 内の update(p1,p2,p3) で buildPlan は p3 の 1 回。同じ参照は再ビルドなし。seek / play / 時刻イベントでは呼ばれない", async () => {
    const h = createHarness();
    const [p1, p2, p3] = [simple(0), simple(1), simple(2)];
    h.preview.update(p1);
    h.advance(50);
    h.preview.update(p2);
    h.advance(50);
    h.preview.update(p3);
    h.advance(149);
    expect(h.buildCalls, "150ms 経つまで呼ばれない").toHaveLength(0);
    h.advance(1);
    await settle();
    expect(h.buildCalls).toHaveLength(1);
    expect(h.buildCalls[0]![0]).toBe(p3);
    expect(h.buildCalls[0]![1]).toStrictEqual({ quality: "medium", fps: 30, codec: "h264" });
    expect(h.buildCalls[0]![2]).toStrictEqual({ omit: ["overlay.sticker"] });
    expect(h.scheduled.every((ms) => ms === 150), `schedule の遅延は PLAN_DEBOUNCE_MS: ${h.scheduled}`).toBe(true);

    // 同じ参照は再ビルドしない
    h.preview.update(p3);
    h.advance(1000);
    await settle();
    expect(h.buildCalls).toHaveLength(1);

    // play / pause / seek / 時刻イベントでは呼ばれない
    await h.resolveLoad(h.loads[0]!);
    h.preview.seek(2);
    h.preview.play();
    await settle();
    h.emit({ type: "time", generation: 1, timeSec: 3 });
    h.emit({ type: "loop", generation: 1 });
    h.preview.pause();
    h.advance(1000);
    await settle();
    expect(h.buildCalls, "play / pause / seek / 時刻では再ビルドしない").toHaveLength(1);

    // 別の参照は再ビルド
    h.preview.update(simple(3));
    h.advance(150);
    await settle();
    expect(h.buildCalls).toHaveLength(2);
  });

  it("RP-39 load の引数: previewLoad(sessionId, 1, planJson, 0)。sessionId は controller ごとに固定で互いに異なる", async () => {
    const a = createHarness();
    const b = createHarness();
    expect(typeof a.preview.sessionId).toBe("string");
    expect(a.preview.sessionId.length).toBeGreaterThan(0);
    expect(a.preview.sessionId).not.toBe(b.preview.sessionId);
    const idBefore = a.preview.sessionId;

    const project = simple(0);
    const call = await a.loadProject(project);
    const expected = okPlan(project);
    expect(a.argsOf("previewLoad")).toStrictEqual([[idBefore, 1, expected.planJson, 0]]);
    expect(call.sessionId).toBe(idBefore);
    expect(call.generation).toBe(1);
    expect(call.startSec).toBe(0);

    await a.resolveLoad(call);
    const second = await a.loadProject(simple(1));
    expect(second.sessionId).toBe(idBefore);
    expect(second.generation).toBe(2);
    expect(a.preview.sessionId).toBe(idBefore);
    const other = await b.loadProject(simple(0));
    expect(other.sessionId).toBe(b.preview.sessionId);
    expect(other.generation).toBe(1);
  });

  it("RP-40 非同期の stale: load(1) 保留中に load(2)。2 を resolve してから 1 を resolve / reject しても状態は 2 のまま。世代 1 の previewPlay は一度も呼ばれない", async () => {
    for (const lateOutcome of ["resolve", "reject"] as const) {
      const h = createHarness();
      const first = await h.loadProject(simple(0));
      h.preview.play(); // wantPlaying を立てたまま load(1) が保留
      const second = await h.loadProject(simple(1));
      expect([first.generation, second.generation]).toStrictEqual([1, 2]);
      expect(h.preview.getState()).toStrictEqual({ status: "loading", generation: 2, hasFrame: false });

      await h.resolveLoad(second, 8);
      expect(h.preview.getState()).toStrictEqual({ status: "playing", generation: 2, durationSec: 8 });
      expect(h.argsOf("previewPlay").map((a) => a[1])).toStrictEqual([2]);

      if (lateOutcome === "resolve") await h.resolveLoad(first, 5);
      else {
        first.d.reject(coded("E_ENCODER"));
        await settle();
      }
      expect(h.preview.getState(), `遅れた 1 の ${lateOutcome}`).toStrictEqual({ status: "playing", generation: 2, durationSec: 8 });
      expect(h.argsOf("previewPlay").every((a) => a[1] === 2), "世代 1 の previewPlay は無い").toBe(true);
      expect(h.count("previewRelease"), "stale の reject で release しない").toBe(0);
    }
  });

  it("RP-41 sessionId で絞る: 他 session のイベントは無視", async () => {
    const h = createHarness();
    await h.toPlaying();
    const times: number[] = [];
    h.preview.subscribeTime((t) => times.push(t));
    const states: RealtimePreviewState[] = [];
    h.preview.subscribe((s) => states.push(s));
    times.length = 0;
    states.length = 0;

    h.emit({ type: "time", generation: 1, timeSec: 5 }, "other-session");
    h.emit({ type: "loop", generation: 1 }, "other-session");
    h.emit({ type: "error", generation: 1, code: "E_ENCODER" }, "other-session");
    h.emit({ type: "interrupted", generation: 1, reason: "export" }, "other-session");
    await settle();
    expect(h.preview.getTime()).toBe(0);
    expect(times).toStrictEqual([]);
    expect(states).toStrictEqual([]);
    expect(h.preview.getState().status).toBe("playing");
    expect(h.count("previewRelease")).toBe(0);

    h.emit({ type: "time", generation: 1, timeSec: 5 });
    expect(h.preview.getTime()).toBe(5);
    expect(times).toStrictEqual([5]);
  });

  it("RP-42 コマンドの reject: E_ENCODER → エラー経路、E_CANCELLED → 無視", async () => {
    for (const command of ["play", "pause", "seek"] as const) {
      const native = { play: "previewPlay", pause: "previewPause", seek: "previewSeek" }[command];
      const run = (h: ReturnType<typeof createHarness>) => {
        if (command === "play") h.preview.play();
        else if (command === "pause") h.preview.pause();
        else h.preview.seek(3);
      };
      // E_ENCODER
      {
        const h = createHarness();
        if (command === "play") await h.toPaused();
        else await h.toPlaying();
        h.behavior[native] = () => Promise.reject(coded("E_ENCODER"));
        run(h);
        await settle();
        expect(h.preview.getState(), `${command} + E_ENCODER`).toStrictEqual({ status: "error", code: "E_ENCODER" });
        expect(h.count("previewRelease"), `${command} + E_ENCODER: release`).toBe(1);
      }
      // E_CANCELLED
      {
        const h = createHarness();
        if (command === "play") await h.toPaused();
        else await h.toPlaying();
        const before = h.preview.getState();
        h.behavior[native] = () => Promise.reject(coded("E_CANCELLED"));
        run(h);
        await settle();
        const after = h.preview.getState();
        expect(after.status, `${command} + E_CANCELLED`).not.toBe("error");
        expect(after.status, `${command} + E_CANCELLED`).not.toBe("fallback");
        if (command !== "pause") expect(after, `${command} + E_CANCELLED`).toStrictEqual(command === "play" ? { ...before, status: "playing" } : before);
        expect(h.count("previewRelease"), `${command} + E_CANCELLED: release`).toBe(0);
      }
    }
  });

  it("RP-43 同期 throw: previewLoad が同期で throw しても reject と同じに扱い、例外が漏れない", async () => {
    const h = createHarness();
    h.behavior.previewLoad = () => {
      throw coded("E_UNSUPPORTED_VERSION");
    };
    h.preview.update(simple(0));
    expect(() => h.advance(150)).not.toThrow();
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "error", code: "E_UNSUPPORTED_VERSION" });
    expect(h.count("previewRelease")).toBe(1);

    // 同期 throw(previewPlay)も同じ。E_CANCELLED なら無視
    const g = createHarness();
    await g.toPaused();
    g.behavior.previewPlay = () => {
      throw coded("E_ENCODER");
    };
    expect(() => g.preview.play()).not.toThrow();
    await settle();
    expect(g.preview.getState()).toStrictEqual({ status: "error", code: "E_ENCODER" });

    const c = createHarness();
    await c.toPaused();
    c.behavior.previewPlay = () => {
      throw coded("E_CANCELLED");
    };
    expect(() => c.preview.play()).not.toThrow();
    await settle();
    expect(c.preview.getState().status).not.toBe("error");
    expect(c.count("previewRelease")).toBe(0);
  });

  it("RP-44 dispose: previewRelease 1 回・リスナー解除・保留中の debounce で buildPlan が呼ばれない・release が reject しても resolve・以後は何もしない", async () => {
    const h = createHarness();
    await h.toPlaying();
    const before = h.calls.length;
    h.preview.update(simple(2)); // debounce 保留中
    await h.preview.dispose();
    expect(h.count("previewRelease")).toBe(1);
    expect(h.argsOf("previewRelease")[0]).toStrictEqual([h.preview.sessionId]);
    expect(h.listeners.size, "リスナー解除").toBe(0);
    expect(h.listenerRemoved()).toBeGreaterThanOrEqual(1);
    h.advance(1000);
    await settle();
    expect(h.buildCalls, "保留中の debounce で buildPlan が呼ばれない").toHaveLength(1);

    // 以後の呼び出しは何もしない
    const callsAfterDispose = h.calls.length;
    expect(callsAfterDispose).toBeGreaterThan(before);
    h.preview.update(simple(3));
    h.preview.setActive(true);
    h.preview.setActive(false);
    h.preview.setActive(true);
    h.preview.play();
    h.preview.pause();
    h.preview.seek(2);
    h.emit({ type: "time", generation: 1, timeSec: 7 });
    h.advance(1000);
    await settle();
    expect(h.calls.length, "dispose 後に native を呼ばない").toBe(callsAfterDispose);
    expect(h.buildCalls).toHaveLength(1);
    await expect(h.preview.dispose()).resolves.toBeUndefined();
    expect(h.count("previewRelease"), "二重 dispose で release を重ねない").toBe(1);

    // previewRelease が reject しても dispose は resolve する(同期 throw も)
    for (const failure of [() => Promise.reject(coded("E_ENCODER")), () => { throw coded("E_ENCODER"); }]) {
      const r = createHarness();
      await r.toPaused();
      r.behavior.previewRelease = failure;
      await expect(r.preview.dispose()).resolves.toBeUndefined();
      expect(r.count("previewRelease")).toBe(1);
    }
    // 何もロードしていなくても release を 1 回呼ぶ(T21)
    const idle = createHarness();
    await idle.preview.dispose();
    expect(idle.count("previewRelease")).toBe(1);
  });

  it("RP-45 setActive: false で release と idle。true で最後の project を再ビルドし、世代はそれまでの最大より大きい。update(null) は suspend と同じ", async () => {
    const h = createHarness();
    const project = simple(0);
    const first = await h.toPlaying(project);
    h.emit({ type: "time", generation: first.generation, timeSec: 2.5 });
    h.preview.setActive(false);
    await settle();
    expect(h.count("previewRelease")).toBe(1);
    expect(h.preview.getState()).toStrictEqual({ status: "idle" });
    expect(h.preview.getTime(), "時刻は保持").toBe(2.5);

    h.preview.setActive(true);
    h.advance(150);
    await settle();
    expect(h.buildCalls.length, "最後の project を再ビルド").toBe(2);
    expect(h.buildCalls[1]![0]).toBe(project);
    expect(h.loads).toHaveLength(2);
    expect(h.loads[1]!.generation, "世代はそれまでの最大より大きい").toBeGreaterThan(first.generation);
    expect(h.loads[1]!.startSec).toBe(2.5);
    expect(h.loads[1]!.sessionId).toBe(h.preview.sessionId);

    // update(null) は suspend と同じ扱い(release して idle)
    await h.resolveLoad(h.loads[1]!);
    h.preview.update(null);
    h.advance(150);
    await settle();
    expect(h.preview.getState()).toStrictEqual({ status: "idle" });
    expect(h.count("previewRelease")).toBe(2);
    // 再度 setActive(true) 相当の project が無くても落ちない
    const empty = createHarness();
    empty.preview.setActive(true);
    empty.advance(1000);
    await settle();
    expect(empty.buildCalls).toHaveLength(0);
    expect(empty.count("previewLoad")).toBe(0);
  });

  it("RP-46 固定 fallback: no-native / no-preview-api / disabled では buildPlan もネイティブ関数も呼ばれない", async () => {
    const variants: [FallbackReason, HarnessOptions][] = [
      ["no-native", { native: "none" }],
      ["no-preview-api", { version: 2 }],
      ["disabled", { enabled: false }],
    ];
    for (const [reason, options] of variants) {
      const h = createHarness(options);
      expect(h.preview.getState(), reason).toStrictEqual({ status: "fallback", reason, missing: [] });
      const states: RealtimePreviewState[] = [];
      h.preview.subscribe((s) => states.push(s));
      h.preview.update(simple(0));
      h.advance(1000);
      h.preview.play();
      h.preview.pause();
      h.preview.seek(3);
      h.preview.setActive(false);
      h.preview.setActive(true);
      h.preview.update(simple(1));
      h.advance(1000);
      h.preview.update(null);
      await settle();
      await h.preview.dispose();
      await settle();
      expect(h.buildCalls, `${reason}: buildPlan`).toHaveLength(0);
      expect(h.calls, `${reason}: native 関数`).toStrictEqual([]);
      expect(h.preview.getState(), reason).toStrictEqual({ status: "fallback", reason, missing: [] });
      expect(states.filter((s) => s.status !== "fallback" || s.reason !== reason), `${reason}: 他の状態を publish しない`).toStrictEqual([]);
    }
  });

  it("RP-47 可用性判定: previewVersion が 2 / \"1\" / 無し、6 関数のどれか 1 つが欠ける → no-preview-api。previewCapabilities の getter が throw → []", async () => {
    const noApi = { status: "fallback", reason: "no-preview-api", missing: [] };
    for (const version of [2, "1", 0, null, "absent"]) {
      const h = createHarness({ version });
      expect(h.preview.getState(), `previewVersion=${String(version)}`).toStrictEqual(noApi);
    }
    for (const name of ["previewLoad", "previewPlay", "previewPause", "previewSeek", "previewSetVolume", "previewRelease"]) {
      const missing = createHarness({ omitFunction: name });
      expect(missing.preview.getState(), `${name} が無い`).toStrictEqual(noApi);
      // 関数でない値も「関数が欠ける」と同じ
      const notFunction = createHarness({ nonFunction: name });
      expect(notFunction.preview.getState(), `${name} が関数でない`).toStrictEqual(noApi);
    }

    // 正常なら idle
    expect(createHarness().preview.getState()).toStrictEqual({ status: "idle" });

    // previewCapabilities の getter が throw → [] 扱い(preview.base が無いので missing-features)
    for (const options of [{ throwCapabilities: true }, { capabilities: "preview.base" }, { capabilities: "absent" }, { capabilities: { 0: "preview.base" } }]) {
      const h = createHarness(options as HarnessOptions);
      expect(h.preview.getState().status, "idle で起動").toBe("idle");
      h.preview.update(simple(0));
      expect(() => h.advance(150)).not.toThrow();
      await settle();
      expect(h.preview.getState(), JSON.stringify(options)).toStrictEqual({ status: "fallback", reason: "missing-features", missing: ["preview.base"] });
      expect(h.count("previewLoad")).toBe(0);
    }
    // 配列の capabilities はそのまま使われる
    const partial = createHarness({ capabilities: ["preview.base"] });
    partial.preview.update(fullProject());
    partial.advance(150);
    await settle();
    expect(partial.preview.getState()).toStrictEqual({ status: "fallback", reason: "missing-features", missing: TWELVE.slice().sort() });
  });

  it("RP-48 subscribe: 状態は publish 順に届く。同じ参照は再通知しない。解除できる", async () => {
    const h = createHarness();
    const received: RealtimePreviewState[] = [];
    const off = h.preview.subscribe((s) => received.push(s));
    received.length = 0; // 登録直後の現在値通知があっても数えない

    const call = await h.loadProject(simple(0));
    await h.resolveLoad(call, 6);
    h.preview.play();
    await settle();
    h.preview.pause();
    await settle();
    expect(received).toStrictEqual([
      { status: "loading", generation: 1, hasFrame: false },
      { status: "ready", generation: 1, durationSec: 6 },
      { status: "paused", generation: 1, durationSec: 6 },
      { status: "playing", generation: 1, durationSec: 6 },
      { status: "paused", generation: 1, durationSec: 6 },
    ]);
    // 同じ参照は再通知しない: 無視される pause / seek / 時刻
    const count = received.length;
    h.preview.pause();
    h.preview.seek(2);
    h.emit({ type: "time", generation: 1, timeSec: 2 });
    await settle();
    expect(received.length).toBe(count);
    for (let i = 1; i < received.length; i++) expect(received[i], `連続して同じ参照を通知しない(${i})`).not.toBe(received[i - 1]);

    // 解除
    off();
    h.preview.play();
    await settle();
    expect(received.length).toBe(count);
    expect(h.preview.getState().status).toBe("playing");
    // 解除は何度呼んでも安全
    expect(() => off()).not.toThrow();
  });

  it("RP-49 時刻の分離: 時刻イベントは getTime() と time リスナーだけを更新し、state リスナーは呼ばれない", async () => {
    const h = createHarness();
    const call = await h.toPlaying();
    const states: RealtimePreviewState[] = [];
    const times: number[] = [];
    h.preview.subscribe((s) => states.push(s));
    const offTime = h.preview.subscribeTime((t) => times.push(t));
    states.length = 0;
    times.length = 0;

    for (const t of [0.1, 0.2, 0.3, 4.5]) h.emit({ type: "time", generation: call.generation, timeSec: t });
    expect(h.preview.getTime()).toBe(4.5);
    expect(times).toStrictEqual([0.1, 0.2, 0.3, 4.5]);
    expect(states).toStrictEqual([]);

    h.emit({ type: "loop", generation: call.generation });
    expect(h.preview.getTime()).toBe(0);
    expect(states, "loop でも state は publish しない").toStrictEqual([]);

    offTime();
    const notified = times.length;
    h.emit({ type: "time", generation: call.generation, timeSec: 7 });
    expect(times.length, "解除後は time リスナーを呼ばない").toBe(notified);
    expect(h.preview.getTime()).toBe(7);
    expect(states).toStrictEqual([]);
  });

  it("RP-50 未処理 reject 無し: ファイル全体で unhandled rejection が 0", async () => {
    // 失敗を重ねた駆動(reject の握りつぶし漏れを誘発する)
    const h = createHarness();
    await h.toPlaying();
    h.behavior.previewPause = () => Promise.reject(coded("E_ENCODER"));
    h.behavior.previewRelease = () => Promise.reject(coded("E_ENCODER"));
    h.preview.pause();
    await settle();
    await h.preview.dispose();

    const g = createHarness();
    g.behavior.previewLoad = () => Promise.reject(coded("E_INPUT_UNREADABLE"));
    g.preview.update(simple(0));
    g.advance(150);
    await settle();
    const k = createHarness();
    const load = await k.loadProject(simple(0));
    load.d.reject(coded("E_BUSY"));
    await settle();
    await k.preview.dispose();
    await settle();
    await tick();
    expect(unhandled, `未処理 reject: ${unhandled.map(String).join(", ")}`).toStrictEqual([]);
  });
});

// ===========================================================================
// 振り分けと数理(RP-51〜RP-56)
// ===========================================================================

const ROUTING_STATES: RealtimePreviewState[] = [
  { status: "idle" },
  { status: "loading", generation: 1, hasFrame: false },
  { status: "loading", generation: 1, hasFrame: true },
  { status: "ready", generation: 1, durationSec: 5 },
  { status: "playing", generation: 1, durationSec: 5 },
  { status: "paused", generation: 1, durationSec: 5 },
  { status: "error", code: "E_ENCODER" },
  { status: "fallback", reason: "busy", missing: [] },
];

describe("振り分けと数理", () => {
  it("RP-51 previewRouting の表: 7 状態 × fallbackIsPlaying 2 値が §10 どおり", () => {
    const m = rp();
    for (const state of ROUTING_STATES) {
      const native = m.surfaceOf(state) === "native";
      for (const fallbackIsPlaying of [false, true]) {
        const expected: Routing = native
          ? {
              surface: "native",
              isPlaying: state.status === "playing",
              showPausedFrame: false,
              showFilterOverlay: false,
              pauseExpoPlayer: true,
              muteExpoPlayer: true,
              pollExpoPlayer: false,
            }
          : {
              surface: "fallback",
              isPlaying: fallbackIsPlaying,
              showPausedFrame: true,
              showFilterOverlay: true,
              pauseExpoPlayer: false,
              muteExpoPlayer: false,
              pollExpoPlayer: true,
            };
        expect(m.previewRouting(state, fallbackIsPlaying), `${JSON.stringify(state)} fallbackIsPlaying=${fallbackIsPlaying}`).toStrictEqual(expected);
      }
    }
    // native でも fallbackIsPlaying は isPlaying に影響しない
    expect(m.previewRouting({ status: "paused", generation: 1, durationSec: 5 }, true).isPlaying).toBe(false);
    expect(m.previewRouting({ status: "playing", generation: 1, durationSec: 5 }, false).isPlaying).toBe(true);
  });

  it("RP-52 音は常に 1 系統: 全状態で surface === native ならば pauseExpoPlayer && muteExpoPlayer", () => {
    const m = rp();
    let nativeCount = 0;
    for (const state of ROUTING_STATES) {
      for (const fallbackIsPlaying of [false, true]) {
        const r = m.previewRouting(state, fallbackIsPlaying);
        if (r.surface === "native") {
          nativeCount++;
          expect(r.pauseExpoPlayer && r.muteExpoPlayer, JSON.stringify(state)).toBe(true);
        } else {
          expect(r.pauseExpoPlayer || r.muteExpoPlayer, "fallback は expo プレイヤーを止めない").toBe(false);
        }
        // surfaceOf と previewRouting.surface は一致する
        expect(r.surface).toBe(m.surfaceOf(state));
      }
    }
    expect(nativeCount).toBeGreaterThan(0);
  });

  it("RP-53 clampTimeUs の手書き期待値", () => {
    const { clampTimeUs } = pm();
    expect(clampTimeUs(NaN, 10e6, 30)).toBe(0);
    expect(clampTimeUs(-1, 10e6, 30)).toBe(0);
    expect(clampTimeUs(-Infinity, 10e6, 30)).toBe(0);
    expect(clampTimeUs(0, 10e6, 30)).toBe(0);
    expect(clampTimeUs(10, 10_000_000, 30)).toBe(9_966_667);
    expect(clampTimeUs(Infinity, 10_000_000, 30)).toBe(9_966_667);
    expect(clampTimeUs(1, 10_000, 30)).toBe(0);
    expect(clampTimeUs(2.5, 10e6, 60)).toBe(2_500_000);
    expect(clampTimeUs(1.2345674, 10e6, 30)).toBe(1_234_567);
    expect(clampTimeUs(1.2345676, 10e6, 30)).toBe(1_234_568);
    expect(clampTimeUs(0.5, 0, 30), "duration 0").toBe(0);
  });

  it("RP-53 isAtEnd の手書き期待値(maxUs = duration − 1 フレーム)", () => {
    const { isAtEnd } = pm();
    expect(isAtEnd(9_966_667, 10_000_000, 30)).toBe(true);
    expect(isAtEnd(9_966_666, 10_000_000, 30)).toBe(false);
    expect(isAtEnd(10_000_000, 10_000_000, 30)).toBe(true);
    expect(isAtEnd(0, 10_000_000, 30)).toBe(false);
    expect(isAtEnd(0, 10_000, 30), "duration が 1 フレーム未満なら常に末尾").toBe(true);
    expect(isAtEnd(0, 0, 30)).toBe(true);
  });

  const vectors = () => JSON.parse(readFileSync(join(__dirname, "..", "modules", "native-export", "test-vectors", "preview-session-v1.json"), "utf8")) as {
    clamp: { id: string; timeSec: number | string; durationUs: number; fps: number; out: number }[];
    isAtEnd: { id: string; positionUs: number; durationUs: number; fps: number; out: boolean }[];
    phase: { id: string; start: Phase; steps: { action: PhaseAction; outputs: PhaseOutput[]; phase: Phase }[]; final: Phase }[];
    seek: { id: string; ops: { op: string; t?: number; out?: number | null; inFlight: number | null; pending: number | null }[]; final: { inFlight: number | null; pending: number | null } }[];
  };
  const decodeNumber = (v: number | string): number => (v === "NaN" ? NaN : v === "Infinity" ? Infinity : v === "-Infinity" ? -Infinity : (v as number));

  it("RP-53 ベクタ: JS 参照実装が clamp / isAtEnd の全ケースに一致", () => {
    const { clampTimeUs, isAtEnd } = pm();
    const v = vectors();
    expect(v.clamp.length).toBeGreaterThan(300);
    expect(v.isAtEnd.length).toBeGreaterThan(100);
    for (const c of v.clamp) expect(clampTimeUs(decodeNumber(c.timeSec), c.durationUs, c.fps), c.id).toBe(c.out);
    for (const c of v.isAtEnd) expect(isAtEnd(c.positionUs, c.durationUs, c.fps), c.id).toBe(c.out);
  });

  it("RP-54 ベクタ: reducePhase が各スクリプトの Output 列と最終 Phase に一致", () => {
    const { reducePhase } = pm();
    const v = vectors();
    expect(v.phase.length).toBeGreaterThan(40);
    for (const script of v.phase) {
      let phase = structuredClone(script.start);
      script.steps.forEach((step, index) => {
        const r = reducePhase(deepFreeze(structuredClone(phase)), deepFreeze(structuredClone(step.action)));
        expect(r.outputs, `${script.id} #${index} ${JSON.stringify(step.action)}`).toStrictEqual(step.outputs);
        expect(r.phase, `${script.id} #${index} phase`).toStrictEqual(step.phase);
        phase = r.phase;
      });
      expect(phase, `${script.id} final`).toStrictEqual(script.final);
    }
  });

  it("RP-54 reducePhase の対応: 乱数列の最後に全ビルド完了と release を置くと commit = disposeLoaded、各 startBuild は 1 回だけ決着し、building は常に高々 1 つ", () => {
    const { reducePhase } = pm();
    const rand = rng(0x54);
    for (let sequence = 0; sequence < 60; sequence++) {
      let phase: Phase = { current: 0, building: null, loaded: null };
      const outputs: PhaseOutput[] = [];
      const started: number[] = [];
      const okOf = new Map<number, boolean>();
      const finished = new Set<number>();
      const live = new Set<number>();
      let nextGen = 0;

      const apply = (action: PhaseAction) => {
        const buildingBefore = phase.building;
        const r = reducePhase(phase, action);
        for (const out of r.outputs) {
          outputs.push(out);
          if (out.type === "startBuild") {
            expect(live.size, `startBuild の前に live build は無い(sequence ${sequence})`).toBe(0);
            live.add(out.generation!);
            started.push(out.generation!);
          } else if (out.type === "cancelBuild") {
            expect(live.delete(out.generation!), "cancelBuild は実行中のビルドだけ").toBe(true);
          }
        }
        if (action.type === "buildFinished" && action.generation === buildingBefore) live.delete(action.generation);
        if (action.type === "release") live.clear();
        expect(live.size, "building は常に高々 1 つ").toBeLessThanOrEqual(1);
        expect(live.has(r.phase.building ?? -1) || r.phase.building === null && live.size === 0, `live と phase.building が一致(sequence ${sequence})`).toBe(true);
        phase = r.phase;
      };
      const finish = (generation: number, ok: boolean) => {
        finished.add(generation);
        okOf.set(generation, ok);
        apply({ type: "buildFinished", generation, ok, ...(ok ? {} : { code: "E_ENCODER" }) });
      };

      for (let i = 0; i < 50; i++) {
        const r = rand();
        const pending = started.filter((g) => !finished.has(g));
        if (r < 0.35) apply({ type: "load", generation: ++nextGen });
        else if (r < 0.45) apply({ type: "load", generation: -Math.floor(rand() * 3) }); // 開始済みの世代と重ならない古い load(0 以下は常に current 以下)
        else if (r < 0.75 && pending.length > 0) finish(pending[Math.floor(rand() * pending.length)]!, rand() < 0.75);
        else if (r < 0.9) apply({ type: "command", generation: Math.max(0, nextGen - Math.floor(rand() * 3)) });
        else apply({ type: "release" });
      }
      for (const g of started.filter((x) => !finished.has(x))) finish(g, rand() < 0.7);
      apply({ type: "release" });

      const count = (type: string, g?: number) => outputs.filter((o) => o.type === type && (g === undefined || o.generation === g)).length;
      expect(count("commit"), `commit の数 = disposeLoaded の数(sequence ${sequence})`).toBe(count("disposeLoaded"));
      expect(live.size).toBe(0);
      expect(phase.building).toBeNull();
      expect(phase.loaded).toBeNull();
      for (const g of started) {
        const resolution = count("commit", g) + count("rejectLoad", g);
        expect(resolution, `startBuild(${g}) は commit か rejectLoad のどちらか 1 回で決着(sequence ${sequence})`).toBe(1);
        if (okOf.get(g)) expect(count("commit", g) + count("discardBuilt", g), `成功したビルド ${g} は commit か discardBuilt の 1 つ`).toBe(1);
        else {
          expect(count("commit", g), `失敗したビルド ${g}`).toBe(0);
          expect(count("discardBuilt", g), `失敗したビルド ${g}`).toBe(0);
        }
        expect(count("disposeLoaded", g), `disposeLoaded(${g}) は高々 1 回`).toBeLessThanOrEqual(1);
        if (count("disposeLoaded", g) === 1) expect(count("commit", g), `commit していない世代 ${g} を dispose しない`).toBe(1);
      }
    }
  });

  it("RP-55 SeekQueue: request(a), request(b), request(c), finished() で開始されるのは a と c だけ。a→b→a は最後に a で終わる", () => {
    const { SeekQueue } = pm();
    const q = new SeekQueue();
    expect([q.inFlight, q.pending]).toStrictEqual([null, null]);
    expect(q.request(100)).toBe(100);
    expect(q.request(200)).toBeNull();
    expect(q.request(300)).toBeNull();
    expect([q.inFlight, q.pending]).toStrictEqual([100, 300]);
    expect(q.finished()).toBe(300);
    expect([q.inFlight, q.pending]).toStrictEqual([300, null]);
    expect(q.finished()).toBeNull();
    expect([q.inFlight, q.pending]).toStrictEqual([null, null]);

    const r = new SeekQueue();
    expect(r.request(1_000)).toBe(1_000);
    expect(r.request(2_000)).toBeNull();
    expect(r.request(1_000)).toBeNull();
    expect(r.finished()).toBe(1_000);
    expect([r.inFlight, r.pending]).toStrictEqual([1_000, null]);

    // 重複(同じ値・pending なし)
    const d = new SeekQueue();
    expect(d.request(5)).toBe(5);
    expect(d.request(5)).toBeNull();
    expect(d.pending).toBeNull();
    // reset
    d.request(9);
    d.reset();
    expect([d.inFlight, d.pending]).toStrictEqual([null, null]);
    expect(d.request(9)).toBe(9);
  });

  it("RP-55 ベクタ: SeekQueue が全スクリプトに一致", () => {
    const { SeekQueue } = pm();
    const v = vectors();
    expect(v.seek.length).toBeGreaterThan(20);
    for (const script of v.seek) {
      const q = new SeekQueue();
      script.ops.forEach((op, index) => {
        const label = `${script.id} #${index} ${op.op}`;
        if (op.op === "request") expect(q.request(op.t!), label).toBe(op.out);
        else if (op.op === "finished") expect(q.finished(), label).toBe(op.out);
        else q.reset();
        expect([q.inFlight, q.pending], label).toStrictEqual([op.inFlight, op.pending]);
      });
      expect({ inFlight: q.inFlight, pending: q.pending }, `${script.id} final`).toStrictEqual(script.final);
    }
  });

  it("RP-56 ベクタの鮮度: node scripts/gen-preview-session-vectors.mjs --check が exit 0", () => {
    const script = join(__dirname, "..", "scripts", "gen-preview-session-vectors.mjs");
    const r = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8" });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  });
});

const editorPreview = vi.hoisted(() => ({
  platform: { OS: "ios" },
  readCapabilities: vi.fn<() => unknown>(),
  load: vi.fn(async (_sessionId: string, generation: number, _planJson: string) => ({
    generation, durationSec: 4, width: 1280, height: 720,
  })),
}));
vi.mock("react-native", () => ({ Platform: editorPreview.platform }));
vi.mock("../modules/native-export", () => ({
  default: {
    previewVersion: 1,
    get previewCapabilities() { return editorPreview.readCapabilities(); },
    previewLoad: editorPreview.load,
    previewPlay: async () => {},
    previewPause: async () => {},
    previewSeek: async () => ({ timeSec: 0, applied: true }),
    previewSetVolume: async () => {},
    previewRelease: async () => {},
  },
  addPreviewEventListener: () => () => {},
}));

describe("editor realtime preview blur", () => {
  const base = [PREVIEW_BASE_FEATURE];
  const withBlur = [...base, BLUR_FEATURE];
  const unreadable = () => { throw new Error("Unreadable previewCapabilities"); };

  it.each([
    { name: "iOS omits advertised blur", os: "ios", read: () => withBlur, expected: false },
    { name: "Web omits advertised blur", os: "web", read: () => withBlur, expected: false },
    { name: "Android keeps advertised blur", os: "android", read: () => withBlur, expected: true },
    { name: "Android omits unadvertised blur", os: "android", read: () => base, expected: false },
    { name: "Android omits blur with a non-array capability value", os: "android", read: () => BLUR_FEATURE, expected: "fallback" },
    { name: "Android omits blur with an unreadable capability list", os: "android", read: unreadable, expected: "fallback" },
    { name: "An iOS probe keeps advertised blur", os: "ios", read: () => base, probeCapabilities: withBlur, expected: true },
  ])("$name", async ({ os, read, probeCapabilities, expected }) => {
    editorPreview.platform.OS = os;
    editorPreview.readCapabilities.mockImplementation(read);
    editorPreview.load.mockClear();
    vi.useFakeTimers();
    const preview = createEditorRealtimePreview(true, { probeCapabilities });
    try {
      preview.update(projectOf([trackOf("v1", [
        clipOf("c1", "file:///a.mp4", { blur: { mode: "gaussian", intensity: 50 } }),
      ])]));
      await vi.advanceTimersByTimeAsync(PLAN_DEBOUNCE_MS);

      if (expected === "fallback") {
        expect(preview.getState()).toEqual({ status: "fallback", reason: "missing-features", missing: base });
        expect(editorPreview.load).not.toHaveBeenCalled();
      } else {
        expect(editorPreview.load).toHaveBeenCalledTimes(1);
        const plan: RenderPlan = JSON.parse(editorPreview.load.mock.calls[0][2]);
        expect(plan.requires ?? []).toEqual(expected ? [BLUR_FEATURE] : []);
        expect(plan.videoLayers[0].segments[0].blur).toEqual(expected ? { mode: "gaussian", intensity: 50 } : undefined);
      }
    } finally {
      await preview.dispose();
      vi.useRealTimers();
    }
  });
});
