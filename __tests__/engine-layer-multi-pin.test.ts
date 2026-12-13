/**
 * layer.multi(1C-2)R3 受け入れテスト(凍結対象): 基準コンパイラは 1 レイヤーのまま、評価器は layer.multi を対応済みに見せない。
 * 正本は SPEC `.omc/plans/render-plan-v2-layer-multi-spec.md` §2 D14・§8・§10.2(LM-J-60 / 61)。
 *
 * LM-J-60 の「1 レイヤー」と「layer.multi を含まない」は、BASE でも実装後でも成り立つ PIN(番兵)。
 * 実装後に baseline-plan の omit へ layer.multi を足し忘れると、2 レイヤーのプランが出て落ちる。
 * LM-J-61 の評価器側は、builder が 2 レイヤーのプランを出すまで RED。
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

const OUTPUT = {
  width: 1920, height: 1080, videoBitrate: 12_000_000, audioBitrate: 192_000, fps: 30, videoCodec: "h264",
  audioSampleRate: 48000, audioChannels: 2, durationSec: 4, background: [0, 0, 0, 1],
};
const SEGMENT = (uri: string, clipId: string) => ({
  clipId, uri, start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, fit: "contain",
});
const AUDIO_SEGMENT = { uri: "file:///tone.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true };

/** 手で書いた 2 レイヤーのプラン(スタブ)。評価器は layer.multi を対応済みに見せない */
const HAND_LAYERS = {
  version: 2,
  requires: ["layer.multi"],
  output: OUTPUT,
  videoLayers: [
    { id: "v1", segments: [SEGMENT("file:///tone.mp4", "c1")] },
    { id: "v2", segments: [SEGMENT("file:///b.mp4", "c2")] },
  ],
  audioLayers: [{ id: "v1", kind: "clip", segments: [AUDIO_SEGMENT] }],
  texts: [],
} as unknown as RenderPlan;

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});

const vtrack = (id: string, clips: Obj[]): Obj => ({
  id, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});
const clipOf = (id: string, uri: string, o: Obj = {}): Obj => ({
  id, sourceUri: uri, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});

/** 可視 2 本: v1(tone.mp4)の上に v2(b.mp4)。上位に chromaKey を足した版は over で渡す */
const pip = (over: Obj = {}): Obj =>
  base({ tracks: [vtrack("v1", [clipOf("c1", "file:///tone.mp4")]), vtrack("v2", [clipOf("c2", "file:///b.mp4", over)])] });
/** 2 本目を除いた対照 */
const first = (): Obj => base({ tracks: [vtrack("v1", [clipOf("c1", "file:///tone.mp4")])] });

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

describe("evaluateFrame と layer.multi (LM-J-61)", () => {
  it("LM-J-61 評価器は layer.multi を対応済みに見せない(PIN + builder 実出力)", () => {
    // スタブのプラン(PIN)。出力窓の外でも投げる
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_LAYERS, t, ["layer.multi"]);

    // builder の実出力でも同じ
    const plan = buildRenderPlan(pip() as unknown as RawProject, S);
    expect(plan.requires, "前提: builder は layer.multi を要求する").toStrictEqual(["layer.multi"]);
    expect(plan.videoLayers, "前提: 2 レイヤー").toHaveLength(2);
    for (const t of [1.5, -1, 100]) expectUnsupported(plan, t, ["layer.multi"]);
  });

  it("LM-J-61 補足: 1 レイヤーのプランは従来どおり評価できる(layer.multi を理由に拒否しない)", () => {
    const plan = buildRenderPlan(first() as unknown as RawProject, S);
    expect(plan.requires ?? []).not.toContain("layer.multi");
    expect(() => evaluateFrame(plan, 1.5)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// LM-J-60 基準コンパイラ
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });

describe("基準投影と layer.multi (LM-J-60)", () => {
  it("LM-J-60 可視 2 本の doc の基準投影は、両モードとも 1 レイヤーで、layer.multi を含まない", () => {
    const doc = mig(pip());
    for (const geometry of ["include", "omit"] as const) {
      const got = compile(doc, geometry);
      expect(got.videoLayers, `${geometry}: 1 レイヤー`).toHaveLength(1);
      expect(got.videoLayers[0].segments, geometry).toHaveLength(1);
      expect(got.videoLayers[0].segments[0].uri, `${geometry}: レイヤー 0 は 1 本目`).toBe("file:///tone.mp4");
      const requires: string[] = got.requires ?? [];
      expect(requires, `${geometry} の requires`).not.toContain("layer.multi");
      expect(JSON.stringify(got), `${geometry}: 2 本目の素材は現れない`).not.toContain("b.mp4");
    }
  });

  it("LM-J-60 補足: 2 本目を除いた doc の基準投影と一致する(上位トラックの有無で結果が変わらない)", () => {
    const withUpper = mig(pip());
    const without = mig(first());
    for (const geometry of ["include", "omit"] as const) {
      const got = compile(withUpper, geometry);
      const want = compile(without, geometry);
      expect(got, `${geometry}: 上位トラックの有無で結果が変わらない`).toStrictEqual(want);
      expect(JSON.stringify(got), geometry).toBe(JSON.stringify(want));
    }
  });

  it("LM-J-60 補足: 上位に chromaKey があっても、基準投影は 1 レイヤーで chroma も layer.multi も含まない", () => {
    const keyed = mig(pip({ chromaKey: CHROMA_ON }));
    for (const geometry of ["include", "omit"] as const) {
      const got = compile(keyed, geometry);
      expect(got.videoLayers, geometry).toHaveLength(1);
      expect(JSON.stringify(got), geometry).not.toContain("chroma");
      const requires: string[] = got.requires ?? [];
      expect(requires, geometry).not.toContain("layer.multi");
      expect(requires, geometry).not.toContain("fx.chroma");
    }
  });
});
