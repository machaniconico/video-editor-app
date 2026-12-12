/**
 * trans.fade R3 受け入れテスト(凍結対象): 評価器は trans.fade を対応済みに見せず、基準コンパイラは切替を出さない。
 * 正本は SPEC `.omc/plans/render-plan-v2-trans-fade-spec.md` §7.2・§7.3 と §9.1 のファイル C(TF-B-33 / 34)。
 *
 * TF-B-33 のスタブ側は PIN(実装前から通る番兵)で、RED の証拠に数えない。builder 実出力側と TF-B-34 は builder が
 * trans.fade を出すまで RED。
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

const HAND_PLAN = {
  version: 2,
  requires: ["trans.fade"],
  output: {
    width: 1920, height: 1080, videoBitrate: 12_000_000, audioBitrate: 192_000, fps: 30, videoCodec: "h264",
    audioSampleRate: 48000, audioChannels: 2, durationSec: 3, background: [0, 0, 0, 1],
  },
  videoLayers: [{
    id: "v1",
    segments: [{
      clipId: "c1", uri: "file:///white.mp4", start: 1, end: 3, sourceIn: 0, sourceOut: 2, speed: 1, fit: "contain",
      transitionIn: { type: "fade", durationSec: 0.5 },
    }],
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

/** FADE 付きの 1 クリップ。`keyframes` を与えると opacity キーも持つ */
const canon = (clipOverrides: Obj = {}): Obj =>
  base({
    tracks: [{
      id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
      clips: [{
        id: "c1", sourceUri: "file:///white.mp4", name: "c1", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1,
        speed: 1, volume: 1, transition: { type: "fade", duration: 0.5 },
        ...clipOverrides,
      }],
    }],
  });

function expectUnsupportedFade(plan: RenderPlan, t: number): void {
  let error: unknown;
  try {
    evaluateFrame(plan, t);
  } catch (caught) {
    error = caught;
  }
  expect(error, `t=${t}: 評価器は拒否すること`).toBeInstanceOf(EvaluateError);
  expect((error as EvaluateError).code).toBe("UNSUPPORTED_FEATURE");
  expect((error as EvaluateError).features).toStrictEqual(["trans.fade"]);
}

describe("evaluateFrame と trans.fade (TF-B-33)", () => {
  it("TF-B-33 評価器は trans.fade を対応済みに見せない(PIN + builder 実出力)", () => {
    // スタブのプラン(PIN)。出力窓の外でも投げる
    expectUnsupportedFade(HAND_PLAN, 1.5);
    expectUnsupportedFade(HAND_PLAN, -1);
    expectUnsupportedFade(HAND_PLAN, 100);

    // builder の実出力でも同じ
    const plan = buildRenderPlan(canon() as unknown as RawProject, S);
    expect(plan.requires, "前提: builder は trans.fade を要求する").toStrictEqual(["trans.fade"]);
    expectUnsupportedFade(plan, 1.5);
    expectUnsupportedFade(plan, -1);
    expectUnsupportedFade(plan, 100);
  });
});

// ---------------------------------------------------------------------------
// TF-B-34 基準コンパイラ
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });
const segmentsOf = (plan: any): any[] => plan.videoLayers[0].segments;

describe("基準投影と trans.fade (TF-B-34)", () => {
  it("TF-B-34 基準投影は両モードで切替を出さない", () => {
    const raw = canon({ keyframes: OPACITY_KEYS() });
    const premise: any = buildRenderPlan(raw as unknown as RawProject, S);
    expect(premise.requires, "前提: 素の builder は trans.fade を要求する").toContain("trans.fade");
    expect(segmentsOf(premise)[0].transitionIn, "前提: transitionIn が出る").toStrictEqual({ type: "fade", durationSec: 0.5 });

    const doc = mig(raw);
    for (const geometry of ["include", "omit"] as const) {
      const plan = compile(doc, geometry);
      expect(segmentsOf(plan).length, geometry).toBeGreaterThan(0);
      for (const segment of segmentsOf(plan)) expect(segment, geometry).not.toHaveProperty("transitionIn");
      expect(plan.requires ?? [], geometry).not.toContain("trans.fade");
    }
  });
});
