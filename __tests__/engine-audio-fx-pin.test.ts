/**
 * audio.eq / audio.fade(1B)R3 受け入れテスト(凍結対象): 評価器は audio.* を対応済みに見せず、基準コンパイラは音声効果を出さない。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-fx-spec.md` §8.2・§8.3 と §10.2 のファイル C(AF-B-40 / 41)。
 *
 * AF-B-41 のスタブ側は PIN(実装前から通る番兵)で、RED の証拠に数えない。builder 実出力側と AF-B-40 の前提は
 * builder が audio.* を出すまで RED。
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
const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };

const OUTPUT = {
  width: 1920, height: 1080, videoBitrate: 12_000_000, audioBitrate: 192_000, fps: 30, videoCodec: "h264",
  audioSampleRate: 48000, audioChannels: 2, durationSec: 4, background: [0, 0, 0, 1],
};

const VIDEO_SEGMENT = {
  clipId: "c1", uri: "file:///tone.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, fit: "contain",
};
const AUDIO_SEGMENT = { uri: "file:///tone.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true };

const handPlan = (requires: string[], fx: Obj): RenderPlan => ({
  version: 2,
  requires,
  output: OUTPUT,
  videoLayers: [{ id: "v1", segments: [VIDEO_SEGMENT] }],
  audioLayers: [{ id: "v1", kind: "clip", segments: [{ ...AUDIO_SEGMENT, ...fx }] }],
  texts: [],
}) as unknown as RenderPlan;

const HAND_EQ = handPlan(["audio.eq"], { eq: VOICE });
const HAND_BOTH = handPlan(["audio.eq", "audio.fade"], { eq: VOICE, fade: { start: 0, end: 4, inSec: 1, outSec: 1 } });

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

/** EQ + フェード(+ 任意で opacity キー)を持つ 1 クリップ。音声は有効 */
const canon = (clipOverrides: Obj = {}): Obj =>
  base({
    tracks: [vtrack([{
      id: "c1", sourceUri: "file:///tone.mp4", name: "c1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0,
      speed: 1, volume: 1, audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1,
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

describe("evaluateFrame と audio.* (AF-B-41)", () => {
  it("AF-B-41 評価器は audio.* を対応済みに見せない(PIN + builder 実出力)", () => {
    // スタブのプラン(PIN)。出力窓の外でも投げる
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_EQ, t, ["audio.eq"]);
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_BOTH, t, ["audio.eq", "audio.fade"]);

    // builder の実出力でも同じ
    const plan = buildRenderPlan(canon() as unknown as RawProject, S);
    expect(plan.requires, "前提: builder は音声機能を要求する").toStrictEqual(["audio.eq", "audio.fade"]);
    for (const t of [1.5, -1, 100]) expectUnsupported(plan, t, ["audio.eq", "audio.fade"]);
  });
});

// ---------------------------------------------------------------------------
// AF-B-40 基準コンパイラ
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });

describe("基準投影と audio.* (AF-B-40)", () => {
  it("AF-B-40 基準投影は両モードで音声効果を出さず、requires に audio.* を含めない", () => {
    const raw = canon({ keyframes: OPACITY_KEYS() });
    const premise: any = buildRenderPlan(raw as unknown as RawProject, S);
    expect(premise.requires, "前提: 素の builder は両方を要求する").toStrictEqual(["audio.eq", "audio.fade", "key.opacity"]);
    const premiseSegment = premise.audioLayers[0].segments[0];
    expect(premiseSegment.eq, "前提: eq が出る").toStrictEqual(VOICE);
    expect(premiseSegment.fade, "前提: fade が出る").toStrictEqual({ start: 0, end: 4, inSec: 1, outSec: 1 });

    const doc = mig(raw);
    for (const geometry of ["include", "omit"] as const) {
      const plan = compile(doc, geometry);
      const segments = plan.audioLayers.flatMap((layer: any) => layer.segments);
      expect(segments.length, `${geometry}: 音声そのものは残る`).toBeGreaterThan(0);
      for (const segment of segments) {
        expect(segment, geometry).not.toHaveProperty("eq");
        expect(segment, geometry).not.toHaveProperty("fade");
      }
      const requires: string[] = plan.requires ?? [];
      expect(requires.filter((name) => name.startsWith("audio.")), `${geometry} の requires`).toStrictEqual([]);
    }
  });
});
