/**
 * key.transform R3 受け入れテスト(凍結対象): 評価器は key.transform を対応済みに見せず、基準コンパイラは transform キーを出さない。
 * 正本は SPEC `.omc/plans/keyframe-transform-spec.md` §7.2・§7.3 と §9.1 のファイル C(KT-B-37 / 38)。
 *
 * KT-B-37 のスタブ側は PIN(実装前から通る番兵)で、RED の証拠に数えない。builder 実出力側と KT-B-38 は builder が
 * key.transform を出すまで RED。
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

const KX = [
  { prop: "x", t: 1, v: -1, ease: "ease-out" },
  { prop: "x", t: 1.5, v: 0, ease: "ease-out" },
];

const HAND_PLAN = {
  version: 2,
  requires: ["key.transform"],
  output: {
    width: 1920, height: 1080, videoBitrate: 12_000_000, audioBitrate: 192_000, fps: 30, videoCodec: "h264",
    audioSampleRate: 48000, audioChannels: 2, durationSec: 3, background: [0, 0, 0, 1],
  },
  videoLayers: [{
    id: "v1",
    segments: [{
      clipId: "c1", uri: "file:///white.mp4", start: 1, end: 3, sourceIn: 0, sourceOut: 2, speed: 1, fit: "contain",
      keyframes: KX,
    }],
  }],
  audioLayers: [],
  texts: [],
} as unknown as RenderPlan;

const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});
const FADE = (): Obj[] => [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")];
const SLIDE = (): Obj[] => [kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")];

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});

const canon = (keyframes: Obj[]): Obj =>
  base({
    tracks: [{
      id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
      clips: [{
        id: "c1", sourceUri: "file:///white.mp4", name: "c1", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1,
        speed: 1, volume: 1, keyframes,
      }],
    }],
  });

function expectUnsupportedTransform(plan: RenderPlan, t: number): void {
  let error: unknown;
  try {
    evaluateFrame(plan, t);
  } catch (caught) {
    error = caught;
  }
  expect(error, `t=${t}: 評価器は拒否すること`).toBeInstanceOf(EvaluateError);
  expect((error as EvaluateError).code).toBe("UNSUPPORTED_FEATURE");
  expect((error as EvaluateError).features).toStrictEqual(["key.transform"]);
}

describe("evaluateFrame と key.transform (KT-B-37)", () => {
  it("KT-B-37 評価器は key.transform を対応済みに見せない(PIN + builder 実出力)", () => {
    // スタブのプラン(PIN)。出力窓の外でも投げる
    expectUnsupportedTransform(HAND_PLAN, 1.5);
    expectUnsupportedTransform(HAND_PLAN, -1);
    expectUnsupportedTransform(HAND_PLAN, 100);

    // builder の実出力でも同じ
    const plan = buildRenderPlan(canon(SLIDE()) as unknown as RawProject, S);
    expect(plan.requires, "前提: builder は key.transform を要求する").toStrictEqual(["key.transform"]);
    expectUnsupportedTransform(plan, 1.5);
    expectUnsupportedTransform(plan, -1);
    expectUnsupportedTransform(plan, 100);
  });
});

// ---------------------------------------------------------------------------
// KT-B-38 基準コンパイラ
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });
const segmentsOf = (plan: any): any[] => plan.videoLayers[0].segments;

describe("基準投影と transform キーフレーム (KT-B-38)", () => {
  it("KT-B-38 基準投影は両モードで transform も opacity も出さない", () => {
    const raw = canon([...FADE(), ...SLIDE()]);
    const premise: any = buildRenderPlan(raw as unknown as RawProject, S);
    expect(premise.requires, "前提: 素の builder は key.transform を要求する").toContain("key.transform");
    expect(segmentsOf(premise)[0].keyframes.some((k: { prop: string }) => k.prop === "x"), "前提: x キーが出る").toBe(true);

    const doc = mig(raw);
    for (const geometry of ["omit", "include"] as const) {
      const plan = compile(doc, geometry);
      expect(segmentsOf(plan).length, geometry).toBeGreaterThan(0);
      for (const segment of segmentsOf(plan)) expect(segment, geometry).not.toHaveProperty("keyframes");
      expect(plan.requires ?? [], geometry).not.toContain("key.transform");
      expect(plan.requires ?? [], geometry).not.toContain("key.opacity");
    }
  });
});
