/**
 * trans.motion R3 受け入れテスト(凍結対象): 評価器は trans.motion を対応済みに見せず、基準コンパイラは切替を出さない。
 * 正本は SPEC `.omc/plans/render-plan-v2-trans-motion-spec.md` §7.2・§7.3 と §9.2 のファイル C(TM-B-37 / 38)。
 *
 * TM-B-37 のスタブ側は PIN(実装前から通る番兵)で、RED の証拠に数えない。builder 実出力側と TM-B-38 は builder が
 * trans.motion を出すまで RED。
 */
import { describe, expect, it } from "vitest";
import { compileBaselinePlan } from "../lib/engine/baseline-plan";
import { EvaluateError, evaluateFrame } from "../lib/engine/evaluate";
import type { ExportSettings } from "../lib/export-service";
import { migrateProject } from "../lib/project/migrate";
import type { ProjectDocV2 } from "../lib/project/schema";
import { buildRenderPlan } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan";

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";

const OUTPUT = {
  width: 1920, height: 1080, videoBitrate: 12_000_000, audioBitrate: 192_000, fps: 30, videoCodec: "h264",
  audioSampleRate: 48000, audioChannels: 2, durationSec: 3, background: [0, 0, 0, 1],
};

const HAND_PLAN = {
  version: 2,
  requires: ["trans.motion"],
  output: OUTPUT,
  videoLayers: [{
    id: "v1",
    segments: [{
      clipId: "c1", uri: "file:///white.mp4", start: 1, end: 3, sourceIn: 0, sourceOut: 2, speed: 1, fit: "contain",
      transitionIn: { type: "slide-left", durationSec: 0.5 },
    }],
  }],
  audioLayers: [],
  texts: [],
} as unknown as RenderPlan;

const HAND_MIXED_PLAN = {
  version: 2,
  requires: ["trans.fade", "trans.motion"],
  output: { ...OUTPUT, durationSec: 5 },
  videoLayers: [{
    id: "v1",
    segments: [
      { clipId: "a", uri: "file:///white.mp4", start: 0, end: 2, sourceIn: 0, sourceOut: 2, speed: 1, fit: "contain" },
      {
        clipId: "b", uri: "file:///white.mp4", start: 2, end: 4, sourceIn: 0, sourceOut: 2, speed: 1, fit: "contain",
        transitionIn: { type: "fade", durationSec: 0.5 },
      },
      {
        clipId: "c", uri: "file:///white.mp4", start: 4, end: 5, sourceIn: 0, sourceOut: 1, speed: 1, fit: "contain",
        transitionIn: { type: "zoom-out", durationSec: 0.5 },
      },
    ],
  }],
  audioLayers: [],
  texts: [],
} as unknown as RenderPlan;

const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});
const OPACITY_KEYS = (): Obj[] => [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")];

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});

const vtrack = (clips: Obj[]): Obj => ({
  id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});

/** `type` の切替を持つ 1 クリップ。`keyframes` を与えると opacity キーも持つ */
const canon = (type: string, clipOverrides: Obj = {}): Obj =>
  base({
    tracks: [vtrack([{
      id: "c1", sourceUri: "file:///white.mp4", name: "c1", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1,
      speed: 1, volume: 1, transition: { type, duration: 0.5 },
      ...clipOverrides,
    }])],
  });

/** A → B(fade)→ C(zoom-out)の隣接 3 クリップ */
const mixedRaw = (): Obj => {
  const c = (id: string, offset: number, o: Obj = {}): Obj => ({
    id, sourceUri: "file:///white.mp4", name: id, duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: offset,
    speed: 1, volume: 1, ...o,
  });
  return base({
    tracks: [vtrack([
      c("A", 0),
      c("B", 2, { transition: { type: "fade", duration: 0.5 } }),
      c("C", 4, { transition: { type: "zoom-out", duration: 0.5 } }),
    ])],
  });
};

function expectUnsupported(plan: RenderPlan, t: number, features: string[]): void {
  let error: unknown;
  try {
    evaluateFrame(plan, t);
  } catch (caught) {
    error = caught;
  }
  expect(error, `t=${t}: 評価器は拒否すること`).toBeInstanceOf(EvaluateError);
  expect((error as EvaluateError).code).toBe("UNSUPPORTED_FEATURE");
  expect((error as EvaluateError).features).toStrictEqual(features);
}

describe("evaluateFrame と trans.motion (TM-B-37)", () => {
  it("TM-B-37 評価器は trans.motion を対応済みに見せない(PIN + builder 実出力)", () => {
    // スタブのプラン(PIN)。出力窓の外でも投げる
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_PLAN, t, ["trans.motion"]);
    for (const t of [2.25, -1, 100]) expectUnsupported(HAND_MIXED_PLAN, t, ["trans.fade", "trans.motion"]);

    // builder の実出力でも同じ
    const plan = buildRenderPlan(canon("wipe-left") as unknown as RawProject, S);
    expect(plan.requires, "前提: builder は trans.motion を要求する").toStrictEqual(["trans.motion"]);
    for (const t of [1.5, -1, 100]) expectUnsupported(plan, t, ["trans.motion"]);

    const mixed = buildRenderPlan(mixedRaw() as unknown as RawProject, S);
    expect(mixed.requires, "前提: 混在プランは両方を要求する").toStrictEqual(["trans.fade", "trans.motion"]);
    for (const t of [2.25, -1, 100]) expectUnsupported(mixed, t, ["trans.fade", "trans.motion"]);
  });
});

// ---------------------------------------------------------------------------
// TM-B-38 基準コンパイラ
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });
const segmentsOf = (plan: any): any[] => plan.videoLayers[0].segments;

describe("基準投影と trans.motion (TM-B-38)", () => {
  it("TM-B-38 基準投影は両モードで切替を出さない", () => {
    const raw = canon("zoom-in", { keyframes: OPACITY_KEYS() });
    const premise: any = buildRenderPlan(raw as unknown as RawProject, S);
    expect(premise.requires, "前提: 素の builder は trans.motion を要求する").toContain("trans.motion");
    expect(segmentsOf(premise)[0].transitionIn, "前提: transitionIn が出る").toStrictEqual({ type: "zoom-in", durationSec: 0.5 });

    const doc = mig(raw);
    for (const geometry of ["include", "omit"] as const) {
      const plan = compile(doc, geometry);
      expect(segmentsOf(plan).length, geometry).toBeGreaterThan(0);
      for (const segment of segmentsOf(plan)) expect(segment, geometry).not.toHaveProperty("transitionIn");
      expect(plan.requires ?? [], geometry).not.toContain("trans.motion");
    }
  });
});
