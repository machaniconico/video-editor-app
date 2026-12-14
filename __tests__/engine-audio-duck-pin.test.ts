/**
 * audio.duck(Track 1B-2)R3 受け入れテスト(凍結対象): 評価器は audio.duck を対応済みに見せず、基準コンパイラは duck を出さない。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-duck-spec.md` §9.5・§9.6 と §11.1 のファイル E(AD-J-45〜46)。
 *
 * AD-J-46 は手書きプランで評価器だけを見るので PIN(実装前から通る番兵、RED の証拠に数えない)。
 * AD-J-45 は builder が `duck` オプションで audio.duck を出すまで、前提の段階で RED。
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
const SPEECH = [{ start: 1, end: 2.5 }];

const OUTPUT = {
  width: 1920, height: 1080, videoBitrate: 12_000_000, audioBitrate: 192_000, fps: 30, videoCodec: "h264",
  audioSampleRate: 48000, audioChannels: 2, durationSec: 4, background: [0, 0, 0, 1],
};

const VIDEO_SEGMENT = {
  clipId: "c1", uri: "file:///voice.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, fit: "contain",
};
const AUDIO_SEGMENT = { uri: "file:///bed.m4a", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true };
const DUCK = { points: [[0, 1], [0.92, 1], [1, 0.3], [2.5, 0.3], [2.75, 1], [4, 1]] };

const handPlan = (requires: string[], fx: Obj): RenderPlan => ({
  version: 2,
  requires,
  output: OUTPUT,
  videoLayers: [{ id: "v1", segments: [VIDEO_SEGMENT] }],
  audioLayers: [{ id: "b1", kind: "bgm", segments: [{ ...AUDIO_SEGMENT, ...fx }] }],
  texts: [],
}) as unknown as RenderPlan;

const HAND_DUCK = handPlan(["audio.duck"], { duck: DUCK });
const HAND_ALL = handPlan(["audio.duck", "audio.eq", "audio.fade"], {
  duck: DUCK,
  eq: { lowDb: -4, midDb: 4, highDb: 2 },
  fade: { start: 0, end: 4, inSec: 1, outSec: 1 },
});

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

const track = (type: "video" | "bgm", id: string, clips: Obj[]): Obj => ({
  id, type, label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});

/** 声のビデオ(opacity キー付き可)+ ダッキングする BGM 1 本。BED は autoDuck: true */
const ducking = (videoOverrides: Obj = {}): Obj =>
  base({
    tracks: [
      track("video", "v1", [{
        id: "c1", sourceUri: "file:///voice.mp4", name: "c1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0,
        speed: 1, volume: 1, ...videoOverrides,
      }]),
      track("bgm", "b1", [{
        id: "b1", sourceUri: "file:///bed.m4a", name: "b1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0,
        speed: 1, volume: 1, autoDuck: true, autoDuckAmount: 50,
      }]),
    ],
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

describe("evaluateFrame と audio.duck (AD-J-46)", () => {
  it("AD-J-46 評価器は audio.duck を対応済みに見せない(PIN)。出力窓の外でも投げる", () => {
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_DUCK, t, ["audio.duck"]);
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_ALL, t, ["audio.duck", "audio.eq", "audio.fade"]);
  });
});

// ---------------------------------------------------------------------------
// AD-J-45 基準コンパイラ
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });

describe("基準投影と audio.duck (AD-J-45)", () => {
  it("AD-J-45 基準投影は両モードで duck を出さず、requires に audio.duck を含めない", () => {
    const raw = ducking({ keyframes: OPACITY_KEYS() });

    // 前提: 発話区間つきで builder を呼ぶと duck が出て、audio.duck が要求される
    const premise: any = buildRenderPlan(raw as unknown as RawProject, S, { duck: { speech: SPEECH } } as never);
    expect(premise.requires, "前提: 素の builder は audio.duck と key.opacity を要求する").toStrictEqual(["audio.duck", "key.opacity"]);
    const premiseBed = premise.audioLayers.flatMap((layer: any) => layer.segments).filter((segment: any) => segment.duck);
    expect(premiseBed.length, "前提: BED の segment に duck が出る").toBeGreaterThan(0);

    const doc = mig(raw);
    for (const geometry of ["include", "omit"] as const) {
      const plan = compile(doc, geometry);
      const segments = plan.audioLayers.flatMap((layer: any) => layer.segments);
      expect(segments.length, `${geometry}: 音声そのものは残る`).toBeGreaterThan(0);
      for (const segment of segments) expect(segment, geometry).not.toHaveProperty("duck");
      const requires: string[] = plan.requires ?? [];
      expect(requires, `${geometry} の requires に audio.duck を含めない`).not.toContain("audio.duck");
      expect(requires.filter((name) => name.startsWith("audio.")), `${geometry} の requires`).toStrictEqual([]);
    }
  });
});
