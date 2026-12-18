/**
 * audio.pan(トラックのステレオパン)R3 受け入れテスト(凍結対象): 評価器は audio.pan を対応済みに見せず、基準コンパイラは pan を出さない。
 * 正本は R3 SPEC「トラックのステレオパン(audio.pan)」§2.5 と §5.1 のファイル engine-audio-pan-pin(AP-J-50〜51)。
 *
 * AP-J-51 は手書きプランで評価器だけを見るので PIN(実装前から通る番兵、RED の証拠に数えない)。
 * AP-J-50 は builder が pan 付きトラックから audio.pan を出すまで、前提の段階で RED。
 * 補足の 2 件(baseline-plan.ts の omit 一覧、app/dv-preview.tsx の capability 一覧)はソースの PIN で、実装前は RED。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
  audioSampleRate: 48000, audioChannels: 2, durationSec: 4, background: [0, 0, 0, 1],
};

const VIDEO_SEGMENT = {
  clipId: "c1", uri: "file:///voice.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, fit: "contain",
};
const AUDIO_SEGMENT = { uri: "file:///bed.m4a", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true };
const DUCK = { points: [[0, 1], [0.92, 1], [1, 0.3], [2.5, 0.3], [2.75, 1], [4, 1]] };

/** 手書きの音声プラン(層に pan を持つ)。評価器は音声を扱わない */
const handPlan = (requires: string[], layerExtra: Obj, segmentExtra: Obj = {}): RenderPlan => ({
  version: 2,
  requires,
  output: OUTPUT,
  videoLayers: [{ id: "v1", segments: [VIDEO_SEGMENT] }],
  audioLayers: [{ id: "b1", kind: "bgm", segments: [{ ...AUDIO_SEGMENT, ...segmentExtra }], ...layerExtra }],
  texts: [],
}) as unknown as RenderPlan;

const HAND_PAN = handPlan(["audio.pan"], { pan: -0.5 });
const HAND_ALL = handPlan(["audio.duck", "audio.eq", "audio.fade", "audio.pan"], { pan: 0.25 }, {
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

const track = (type: "video" | "bgm" | "audio", id: string, clips: Obj[], pan?: number): Obj => ({
  id, type, label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
  ...(pan === undefined ? {} : { pan }),
});

/** 声のビデオ(opacity キー付き可)+ BGM 1 本。映像トラックと BGM トラックの両方に pan を付ける */
const panned = (videoOverrides: Obj = {}): Obj =>
  base({
    tracks: [
      track("video", "v1", [{
        id: "c1", sourceUri: "file:///voice.mp4", name: "c1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0,
        speed: 1, volume: 1, ...videoOverrides,
      }], -0.3),
      track("bgm", "b1", [{
        id: "b1", sourceUri: "file:///bed.m4a", name: "b1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0,
        speed: 1, volume: 1,
      }], 0.6),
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

describe("evaluateFrame と audio.pan (AP-J-51)", () => {
  it("AP-J-51 評価器は audio.pan を対応済みに見せない(PIN)。出力窓の外でも投げる", () => {
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_PAN, t, ["audio.pan"]);
    for (const t of [1.5, -1, 100]) expectUnsupported(HAND_ALL, t, ["audio.duck", "audio.eq", "audio.fade", "audio.pan"]);
    // 評価器が扱える機能(geom.flip)と一緒でも、報告されるのは audio.pan だけ
    for (const t of [1.5, -1, 100]) expectUnsupported(handPlan(["audio.pan", "geom.flip"], { pan: 0.5 }), t, ["audio.pan"]);
  });
});

// ---------------------------------------------------------------------------
// AP-J-50 基準コンパイラ
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });

describe("基準投影と audio.pan (AP-J-50)", () => {
  it("AP-J-50 基準投影は両モードで pan を出さず、requires に audio.pan を含めない", () => {
    const raw = panned({ keyframes: OPACITY_KEYS() });

    // 前提: pan 付きトラックから builder は audio.pan を出し、層に pan を持つ
    const premise: any = buildRenderPlan(raw as unknown as RawProject, S);
    expect(premise.requires, "前提: 素の builder は audio.pan と key.opacity を要求する").toStrictEqual(["audio.pan", "key.opacity"]);
    const premiseLayers = premise.audioLayers.filter((layer: any) => Object.prototype.hasOwnProperty.call(layer, "pan"));
    expect(premiseLayers.length, "前提: pan を持つ層がある").toBeGreaterThan(0);

    const doc = mig(raw);
    for (const geometry of ["include", "omit"] as const) {
      const plan = compile(doc, geometry);
      const layers = plan.audioLayers as { segments: unknown[] }[];
      expect(layers.flatMap((layer) => layer.segments).length, `${geometry}: 音声そのものは残る`).toBeGreaterThan(0);
      for (const layer of layers) expect(layer, geometry).not.toHaveProperty("pan");
      expect(JSON.stringify(plan), `${geometry}: pan 語彙を含まない`).not.toMatch(/"pan"|audio\.pan/);
      const requires: string[] = plan.requires ?? [];
      expect(requires, `${geometry} の requires に audio.pan を含めない`).not.toContain("audio.pan");
      expect(requires.filter((name) => name.startsWith("audio.")), `${geometry} の requires`).toStrictEqual([]);
    }
  });

  it('AP-J-50 補足: baseline-plan.ts の include 側 omit 配列に "audio.pan" があり、audio.fade の次に並ぶ', () => {
    const source = readFileSync(join(process.cwd(), "lib/engine/baseline-plan.ts"), "utf8");
    const match = /options\.geometry === "omit"\s*\?\s*"v2"\s*:\s*\[([^\]]*)\]/.exec(source);
    expect(match, "include 側の omit 配列が見つかりません").not.toBeNull();
    const omit = [...match![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect(omit).toContain("audio.pan");
    expect(omit.indexOf("audio.pan"), "audio.fade の次").toBe(omit.indexOf("audio.fade") + 1);
    expect(new Set(omit).size, "重複なし").toBe(omit.length);
    for (const name of ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "key.opacity", "layer.multi", "look.lut33", "time.freeze", "trans.fade", "trans.motion", "time.reverse"]) {
      expect(omit, `既存の ${name}`).toContain(name);
    }
    expect(source).toMatch(/options\.geometry === "omit"\s*\?\s*"v2"\s*:/);
  });

  it('AP-J-50 補足: app/dv-preview.tsx の capability 一覧に "audio.pan" があり、audio.fade の次に並ぶ', () => {
    const source = readFileSync(join(process.cwd(), "app/dv-preview.tsx"), "utf8");
    const match = /const PROBE_CAPABILITIES = \[([^\]]*)\]/.exec(source);
    expect(match, "PROBE_CAPABILITIES が見つかりません").not.toBeNull();
    const list = [...match![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect(list).toContain("audio.pan");
    expect(list.indexOf("audio.pan"), "audio.fade の次").toBe(list.indexOf("audio.fade") + 1);
    expect(new Set(list).size, "重複なし").toBe(list.length);
    for (const name of ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "layer.multi", "trans.motion", "preview.base", "preview.speed"]) {
      expect(list, `既存の ${name}`).toContain(name);
    }
  });
});
