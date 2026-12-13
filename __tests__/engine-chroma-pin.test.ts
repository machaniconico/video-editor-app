/**
 * fx.chroma(1C)R3 受け入れテスト(凍結対象): 基準コンパイラは chroma を出さず、評価器は fx.chroma を対応済みに見せない。
 * 正本は SPEC `.omc/plans/render-plan-v2-chroma-spec.md` §8・§10.2(CK-J-40)。
 *
 * CK-J-41 のスタブ側は PIN(実装前から通る番兵)で、RED の証拠に数えない。builder 実出力側と CK-J-40 の前提は
 * builder が chroma を出すまで RED。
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
const CHROMA_ON = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
const CHROMA_WIRE = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };

const OUTPUT = {
  width: 1920, height: 1080, videoBitrate: 12_000_000, audioBitrate: 192_000, fps: 30, videoCodec: "h264",
  audioSampleRate: 48000, audioChannels: 2, durationSec: 4, background: [0, 0, 0, 1],
};
const VIDEO_SEGMENT = {
  clipId: "c1", uri: "file:///tone.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, fit: "contain", chroma: CHROMA_WIRE,
};
const AUDIO_SEGMENT = { uri: "file:///tone.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true };

const HAND_CHROMA = {
  version: 2,
  requires: ["fx.chroma"],
  output: OUTPUT,
  videoLayers: [{ id: "v1", segments: [VIDEO_SEGMENT] }],
  audioLayers: [{ id: "v1", kind: "clip", segments: [AUDIO_SEGMENT] }],
  texts: [],
} as unknown as RenderPlan;

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});

const vtrack = (clips: Obj[]): Obj => ({
  id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});

/** chromaKey 付き(または無し)の 1 クリップ。音声は有効 */
const canon = (clipOverrides: Obj = {}): Obj =>
  base({
    tracks: [vtrack([{
      id: "c1", sourceUri: "file:///tone.mp4", name: "c1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0,
      speed: 1, volume: 1,
      ...clipOverrides,
    }])],
  });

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

describe("evaluateFrame と fx.chroma (CK-J-41)", () => {
  it("CK-J-41 評価器は fx.chroma を対応済みに見せない(PIN + builder 実出力)", () => {
    // スタブのプラン(PIN)。出力窓の外でも投げる
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_CHROMA, t, ["fx.chroma"]);

    // builder の実出力でも同じ
    const plan = buildRenderPlan(canon({ chromaKey: CHROMA_ON }) as unknown as RawProject, S);
    expect(plan.requires, "前提: builder は fx.chroma を要求する").toStrictEqual(["fx.chroma"]);
    for (const t of [1.5, -1, 100]) expectUnsupported(plan, t, ["fx.chroma"]);
  });
});

// ---------------------------------------------------------------------------
// CK-J-40 基準コンパイラ
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });

describe("基準投影と fx.chroma (CK-J-40)", () => {
  it("CK-J-40 chromaKey 付きクリップの基準投影は、chromaKey を除いた doc の結果と一致し、chroma も fx.chroma も含まない", () => {
    const keyed = canon({ chromaKey: CHROMA_ON });
    const premise: any = buildRenderPlan(keyed as unknown as RawProject, S);
    expect(premise.requires, "前提: 素の builder は fx.chroma を要求する").toStrictEqual(["fx.chroma"]);
    expect(premise.videoLayers[0].segments[0].chroma, "前提: chroma が出る").toStrictEqual(CHROMA_WIRE);

    const plain = canon();
    const keyedDoc = mig(keyed);
    const plainDoc = mig(plain);
    for (const geometry of ["include", "omit"] as const) {
      const got = compile(keyedDoc, geometry);
      const want = compile(plainDoc, geometry);
      expect(got, `${geometry}: chromaKey の有無で結果が変わらない`).toStrictEqual(want);
      expect(JSON.stringify(got), geometry).toBe(JSON.stringify(want));
      expect(JSON.stringify(got), `${geometry}: chroma を含まない`).not.toContain("chroma");
      const requires: string[] = got.requires ?? [];
      expect(requires, `${geometry} の requires`).not.toContain("fx.chroma");
      for (const layer of got.videoLayers as { segments: Obj[] }[]) {
        for (const segment of layer.segments) expect(segment, geometry).not.toHaveProperty("chroma");
      }
    }
  });
});
