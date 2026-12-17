/// <reference types="vite/client" />
/**
 * layer.multi(複数映像レイヤー PiP のネイティブ MP4 書き出し・1C-2)R3 受け入れテスト(凍結対象): builder の wire 出力と共有ベクタ。
 * 正本は SPEC `.omc/plans/render-plan-v2-layer-multi-spec.md` §3・§5・§9.1・§10.1(LM-01 の JS 分)・§10.2(LM-J-01〜34・LM-J-90)・§11。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/layers.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ layer-multi-v2.json は scripts/gen-layer-multi-vectors.mjs が生成する。
 * LM-J-30 のゴールデン __tests__/fixtures/layer-multi-base-golden.json は d5b4b57(BASE)の builder で採取した固定物で、
 * omit:["layer.multi"] が BASE と一致することを見る(実装前から通る PIN)。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §9.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface LayersModule {
  LAYER_FEATURE: "layer.multi";
  MAX_VIDEO_LAYERS: number;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/layers.ts";
const layerModules = import.meta.glob<Partial<LayersModule>>("../lib/render-plan/layers.ts", { eager: true });

function loadLayers(): LayersModule {
  const mod = layerModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/layers.ts がありません").toBeDefined();
  expect(mod?.LAYER_FEATURE, "layers.ts は定数 LAYER_FEATURE を export すること").toBe("layer.multi");
  expect(mod?.MAX_VIDEO_LAYERS, "layers.ts は定数 MAX_VIDEO_LAYERS を export すること").toBe(4);
  return mod as LayersModule;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
type BuildOpts = { omit?: readonly string[] | "v2"; derived?: (request: { uri: string; inUs: number; outUs: number }) => string | undefined };

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const THIRTEEN = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const CHROMA_ON: Obj = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
const CHROMA_WIRE = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };
const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };
const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const LIN = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
const A = "file:///tone.mp4";
const B = "file:///b.mp4";
const C = "file:///c.mp4";
const DERIVED = "file:///cache/export_1.mp4";

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});
const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: A, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (type: string, id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, ...o,
});
const vtrack = (id: string, clips: Obj[], o: Obj = {}): Obj => track("video", id, clips, o);
const atrack = (id: string, clips: Obj[], o: Obj = {}): Obj => track("audio", id, clips, o);
/** 可視 video トラックを並べたプロジェクト(配列順 = 下 → 上)。各トラックは 4 秒の 1 クリップ */
const stack = (...tracks: Obj[]): Obj => base({ tracks });
/** 2 本: v1(tone.mp4)の上に v2(b.mp4)。over は上位クリップの追加項目 */
const pip = (over: Obj = {}, root: Obj = {}): Obj =>
  base({ tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B, ...over })])], ...root });
const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});
const warm = (id: string, a: number, b: number, intensity = 40): Obj => ({
  id, label: `調整 ${id}`, startTime: a, endTime: b, isVisible: true,
  filter: { id: "warm", name: "warm", intensity }, colorAdjustments: ZERO10,
});

const build = (raw: Obj, options?: BuildOpts): any => buildRenderPlan(raw as unknown as RawProject, S, options as never);
const json = (raw: Obj, options?: BuildOpts): string => JSON.stringify(build(raw, options));
const segsOf = (plan: any, layer = 0): any[] => plan.videoLayers[layer].segments;
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));
const idsOf = (plan: any): string[] => plan.videoLayers.map((layer: { id: string }) => layer.id);
const audioIds = (plan: any): string[] => plan.audioLayers.map((layer: { id: string }) => layer.id);

function thrown(run: () => unknown): any {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw but build returned a plan");
}

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** 全機能を使うレイヤー 0(allFeaturesProject の c1〜c3)と、その上に plain な 2 本目 */
function allFeaturesPip(): Obj {
  return base({
    tracks: [
      vtrack("v1", [
        clip("c1", {
          chromaKey: CHROMA_ON, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true,
          keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
          audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1,
        }),
        clip("c2", { sourceUri: B, timelineOffset: 4, transition: { type: "fade", duration: 0.5 }, freezeFrameAt: 1 }),
        clip("c3", { sourceUri: C, timelineOffset: 8, chromaKey: CHROMA_ON, transition: { type: "slide-left", duration: 0.5 } }),
      ]),
      vtrack("v2", [clip("d1", { sourceUri: "file:///d.mp4" })]),
    ],
    adjustmentLayers: [warm("w", 0.5, 2)],
    stickers: [{ id: "s1", emoji: "😀", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 4 }],
  });
}

// ---------------------------------------------------------------------------
// 共有ベクタ(SPEC §11)
// ---------------------------------------------------------------------------

interface BuiltRow { id: string; project: Obj; settings: ExportSettings; options?: BuildOpts; json: string }
interface VectorFile {
  schema: number;
  capabilities: string[];
  maxLayers: number;
  over: unknown[];
  straight: unknown[];
  coverage: unknown[];
  slices: unknown[];
  inputs: unknown[];
  plans: { valid: { id: string; json: string }[]; invalid: { id: string; group: string; code: string; json: string }[] };
  built: BuiltRow[];
}

let cachedVectors: VectorFile | undefined;
function loadVectors(): VectorFile {
  if (cachedVectors) return cachedVectors;
  const path = join(process.cwd(), "modules/native-export/test-vectors/layer-multi-v2.json");
  expect(existsSync(path), "layer-multi-v2.json がありません。`node scripts/gen-layer-multi-vectors.mjs` で生成してください").toBe(true);
  cachedVectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
  return cachedVectors;
}

interface GoldenFile { capturedAt: string; cases: { id: string; project: Obj; settings: ExportSettings; json: string }[] }
function loadGolden(): GoldenFile {
  const path = join(process.cwd(), "__tests__/fixtures/layer-multi-base-golden.json");
  expect(existsSync(path), "layer-multi-base-golden.json がありません").toBe(true);
  return JSON.parse(readFileSync(path, "utf8")) as GoldenFile;
}

// ---------------------------------------------------------------------------
// LM-01(JS 分)と共有ベクタ
// ---------------------------------------------------------------------------

describe("共有ベクタ: capabilities と規模 (LM-01 / LM-C-11)", () => {
  it("LM-01 capabilities: 13 名・昇順・layer.multi は index 7・ベクタと一致", () => {
    const v = loadVectors();
    expect(v.capabilities).toStrictEqual(["audio.duck", ...THIRTEEN, "fx.blend", "fx.blur", "fx.mask", "fx.mask.poly", "key.mask"].sort());
    expect(v.capabilities).toHaveLength(19);
    expect([...v.capabilities].sort()).toStrictEqual(v.capabilities);
    expect(v.capabilities[13]).toBe("layer.multi");
    expect(v.capabilities[12]).toBe("key.transform");
    expect(v.capabilities[14]).toBe("look.lut33");
    expect(v.maxLayers).toBe(4);
  });

  it("LM-01 ベクタの規模(LM-C-11)と必須 id が揃っている", () => {
    const v = loadVectors();
    expect(v.schema).toBe(1);
    expect(v.over.length).toBeGreaterThanOrEqual(40);
    expect(v.straight.length).toBeGreaterThanOrEqual(20);
    expect(v.coverage.length).toBeGreaterThanOrEqual(8);
    expect(v.slices.length).toBeGreaterThanOrEqual(8);
    expect(v.inputs).toHaveLength(8);
    expect(v.plans.valid.length).toBeGreaterThanOrEqual(12);
    expect(v.plans.invalid.length).toBeGreaterThanOrEqual(30);
    expect(v.built.length).toBeGreaterThanOrEqual(10);
    const valid = v.plans.valid.map((p) => p.id);
    for (const id of [
      "two_layers_min", "four_layers_max", "overlay_before_base_end", "overlay_all_features", "overlay_only_look", "overlay_only_chroma",
      "base_transition_with_overlay", "overlay_beyond_duration", "overlay_gap_between_segments", "overlay_look_dup_last_wins",
      "overlay_freeze_dup_last_wins", "overlay_chroma_dup_last_wins",
    ]) expect(valid, `valid ${id}`).toContain(id);
    const built = v.built.map((b) => b.id);
    for (const id of [
      "pip_plain", "pip_transform_keys", "chroma_over_video", "three_tracks_hidden_middle", "overlay_longer_than_base", "overlay_ramp_freeze",
      "overlay_audio_own", "overlay_audio_linked", "overlay_transition_dropped", "adjustment_two_layers", "omit_layer_multi",
    ]) expect(built, `built ${id}`).toContain(id);
    for (const group of ["count", "requires", "transition", "order", "empty", "reserved", "luts", "dup", "version"]) {
      expect(v.plans.invalid.some((p) => p.group === group), `invalid group ${group}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// builder(LM-J-01〜16)
// ---------------------------------------------------------------------------

describe("builder: レイヤーの選択と並び (LM-J-01〜06)", () => {
  it("LM-J-01 可視 video が 1 本・2 本目が hidden・2 本目の clips が空の 3 形で 1 レイヤー、layer.multi 無し、2 本目を除いたプランと一致", () => {
    const single = stack(vtrack("v1", [clip("c1")]));
    const forms: [string, Obj][] = [
      ["可視 1 本", single],
      ["2 本目が hidden", stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B })], { isHidden: true }))],
      ["2 本目の clips が空", stack(vtrack("v1", [clip("c1")]), vtrack("v2", []))],
    ];
    for (const [label, project] of forms) {
      const plan = build(project);
      expect(plan.videoLayers, label).toHaveLength(1);
      expect(plan.requires ?? [], label).not.toContain("layer.multi");
      expect(JSON.stringify(plan), `${label}: 2 本目を除いたプランとバイト一致`).toBe(json(single));
    }
    expect(build(single).version).toBe(1);
  });

  it("LM-J-02 可視 2 本で videoLayers が 2 要素、id が tracks の配列順、requires に layer.multi、version 2", () => {
    const plan = build(pip());
    expect(plan.videoLayers).toHaveLength(2);
    expect(idsOf(plan)).toStrictEqual(["v1", "v2"]);
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["layer.multi"]);
    expect(segsOf(plan, 0)).toHaveLength(1);
    expect(segsOf(plan, 0)[0].uri).toBe(A);
    expect(segsOf(plan, 1)).toHaveLength(1);
    expect(segsOf(plan, 1)[0].uri).toBe(B);
    // 配列順を入れ替えれば、レイヤー順も入れ替わる
    const swapped = build(stack(vtrack("v2", [clip("c2", { sourceUri: B })]), vtrack("v1", [clip("c1")])));
    expect(idsOf(swapped)).toStrictEqual(["v2", "v1"]);
  });

  it("LM-J-03 built[] の全件で JSON.stringify(plan) がベクタの文字列と一致", () => {
    const v = loadVectors();
    expect(v.built.length).toBeGreaterThanOrEqual(10);
    for (const row of v.built) {
      expect(JSON.stringify(buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never)), row.id).toBe(row.json);
    }
  });

  it("LM-J-04 hidden・audio・bgm が間に挟まっても、可視 video トラックの配列順がレイヤー順。最初の可視トラックがレイヤー 0", () => {
    const project = stack(
      vtrack("h0", [clip("x0", { sourceUri: "file:///x0.mp4" })], { isHidden: true }),
      vtrack("v1", [clip("c1")]),
      atrack("a1", [clip("a1c", { sourceUri: "file:///music.m4a" })]),
      vtrack("v2", [clip("c2", { sourceUri: B })]),
      track("bgm", "b1", [clip("b1c", { sourceUri: "file:///bgm.m4a" })]),
      vtrack("h2", [clip("x2", { sourceUri: "file:///x2.mp4" })], { isHidden: true }),
      vtrack("v3", [clip("c3", { sourceUri: C })]),
    );
    const plan = build(project);
    expect(idsOf(plan)).toStrictEqual(["v1", "v2", "v3"]);
    expect(segsOf(plan, 0)[0].clipId).toBe("c1");
    expect(segsOf(plan, 1)[0].clipId).toBe("c2");
    expect(segsOf(plan, 2)[0].clipId).toBe("c3");
    expect(JSON.stringify(plan)).not.toContain("x0");
    expect(JSON.stringify(plan)).not.toContain("x2");
    expect(plan.requires).toStrictEqual(["layer.multi"]);
  });

  it("LM-J-05 output.durationSec はレイヤー 0 の終端。上位が長くても短くても変わらない", () => {
    const soloEnd = build(stack(vtrack("v1", [clip("c1")]))).output.durationSec;
    expect(soloEnd).toBe(4);
    const longer = build(pip({ duration: 9, trimEnd: 9 }));
    expect(longer.output.durationSec).toBe(4);
    expect(segsOf(longer, 1)[0].end, "上位の映像セグメントは切らない").toBe(9);
    const shorter = build(pip({ duration: 2, trimEnd: 2 }));
    expect(shorter.output.durationSec).toBe(4);
    expect(segsOf(shorter, 1)[0].end).toBe(2);
    // レイヤー 0 が短ければ出力も短い
    const shortBase = build(stack(vtrack("v1", [clip("c1", { duration: 2, trimEnd: 2 })]), vtrack("v2", [clip("c2", { sourceUri: B })])));
    expect(shortBase.output.durationSec).toBe(2);
    // texts と stickers も、レイヤー 0 の長さで切る
    const withOverlays = build(
      stack(vtrack("v1", [clip("c1", { duration: 2, trimEnd: 2 })]), vtrack("v2", [clip("c2", { sourceUri: B })])),
    );
    expect(withOverlays.texts).toStrictEqual([]);
  });

  it("LM-J-06 上位クリップの可視開始が durationSec 以上なら出ない。それだけのトラックはレイヤーにならず layer.multi も付かない", () => {
    const solo = json(stack(vtrack("v1", [clip("c1")])));
    for (const offset of [4, 4.5, 10]) {
      const plan = build(pip({ timelineOffset: offset }));
      expect(plan.videoLayers, `offset ${offset}`).toHaveLength(1);
      expect(plan.requires ?? [], `offset ${offset}`).not.toContain("layer.multi");
      expect(JSON.stringify(plan), `offset ${offset}: 上位を除いたプランと一致`).toBe(solo);
    }
    // 速度ランプの上位クリップも、可視開始(window.start)が durationSec 以上なら出ない
    const ramp = build(pip({ speedRamp: LIN, timelineOffset: 4 }));
    expect(ramp.videoLayers).toHaveLength(1);
    expect(JSON.stringify(ramp)).toBe(solo);
    // durationSec より前に始まるクリップは残り、後ろのクリップだけが落ちる(カーソルは進まない)
    const mixed = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("d1", { sourceUri: B, duration: 2, trimEnd: 2 }), clip("d2", { sourceUri: C, timelineOffset: 6 })]),
    ));
    expect(mixed.videoLayers).toHaveLength(2);
    expect(segsOf(mixed, 1).map((s) => s.clipId)).toStrictEqual(["d1"]);
    // durationSec をわずかに下回って始まるクリップは残る
    const edge = build(pip({ timelineOffset: 3.999 }));
    expect(edge.videoLayers).toHaveLength(2);
    expect(segsOf(edge, 1)[0].start).toBe(3.999);
    expect(edge.requires).toStrictEqual(["layer.multi"]);
  });
});

describe("builder: 上位クリップの映像 (LM-J-07〜16)", () => {
  it("LM-J-07 上位クリップが durationSec をまたぐと、映像セグメントの end はそのまま、音声セグメントの end は durationSec", () => {
    const plan = build(pip({ timelineOffset: 2 }));
    expect(plan.output.durationSec).toBe(4);
    const video = segsOf(plan, 1)[0];
    expect(video.start).toBe(2);
    expect(video.end, "映像セグメントは durationSec を越えて出す").toBe(6);
    expect(video.sourceOut).toBe(4);
    const audio = plan.audioLayers.find((layer: { id: string }) => layer.id === "v2");
    expect(audio, "上位の音声レイヤー").toBeDefined();
    expect(audio.segments).toHaveLength(1);
    expect(audio.segments[0].start).toBe(2);
    expect(audio.segments[0].end, "音声セグメントは durationSec で切る").toBe(4);
    expect(audio.segments[0].sourceIn).toBe(0);
    expect(audio.segments[0].sourceOut).toBe(2);
  });

  it("LM-J-08 上位クリップの transition(fade と motion)は出力に現れない。レイヤー 0 の transitionIn と trans.* はレイヤー 0 だけで決まる", () => {
    const upperOnly = build(stack(
      vtrack("v1", [clip("c1", { duration: 2, trimEnd: 2 }), clip("c2", { sourceUri: B, duration: 2, trimEnd: 2, timelineOffset: 2 })]),
      vtrack("v2", [
        clip("d1", { sourceUri: C, duration: 2, trimEnd: 2 }),
        clip("d2", { sourceUri: C, duration: 2, trimEnd: 2, timelineOffset: 2, transition: { type: "fade", duration: 0.5 } }),
      ]),
    ));
    for (const s of segsOf(upperOnly, 1)) expect(hasOwn(s, "transitionIn"), s.clipId).toBe(false);
    expect(upperOnly.requires, "上位の fade は trans.fade を要求しない").toStrictEqual(["layer.multi"]);

    const motionUpper = build(stack(
      vtrack("v1", [clip("c1", { duration: 2, trimEnd: 2 }), clip("c2", { sourceUri: B, duration: 2, trimEnd: 2, timelineOffset: 2 })]),
      vtrack("v2", [
        clip("d1", { sourceUri: C, duration: 2, trimEnd: 2 }),
        clip("d2", { sourceUri: C, duration: 2, trimEnd: 2, timelineOffset: 2, transition: { type: "slide-left", duration: 0.5 } }),
      ]),
    ));
    expect(JSON.stringify(motionUpper)).not.toContain("slide-left");
    expect(motionUpper.requires, "上位の motion は trans.motion を要求しない").toStrictEqual(["layer.multi"]);

    // レイヤー 0 の fade は残り、上位の motion は要求されない
    const baseFade = build(stack(
      vtrack("v1", [
        clip("c1", { duration: 2, trimEnd: 2 }),
        clip("c2", { sourceUri: B, duration: 2, trimEnd: 2, timelineOffset: 2, transition: { type: "fade", duration: 0.5 } }),
      ]),
      vtrack("v2", [
        clip("d1", { sourceUri: C, duration: 2, trimEnd: 2 }),
        clip("d2", { sourceUri: C, duration: 2, trimEnd: 2, timelineOffset: 2, transition: { type: "slide-left", duration: 0.5 } }),
      ]),
    ));
    expect(segsOf(baseFade, 0)[1].transitionIn).toStrictEqual({ type: "fade", durationSec: 0.5 });
    expect(segsOf(baseFade, 1).every((s) => !hasOwn(s, "transitionIn"))).toBe(true);
    expect(baseFade.requires).toStrictEqual(["layer.multi", "trans.fade"]);

    // レイヤー 0 の motion は trans.motion を要求し、上位の fade は trans.fade を要求しない
    const baseMotion = build(stack(
      vtrack("v1", [
        clip("c1", { duration: 2, trimEnd: 2 }),
        clip("c2", { sourceUri: B, duration: 2, trimEnd: 2, timelineOffset: 2, transition: { type: "slide-left", duration: 0.5 } }),
      ]),
      vtrack("v2", [
        clip("d1", { sourceUri: C, duration: 2, trimEnd: 2 }),
        clip("d2", { sourceUri: C, duration: 2, trimEnd: 2, timelineOffset: 2, transition: { type: "fade", duration: 0.5 } }),
      ]),
    ));
    expect(segsOf(baseMotion, 0)[1].transitionIn).toStrictEqual({ type: "slide-left", durationSec: 0.5 });
    expect(baseMotion.requires).toStrictEqual(["layer.multi", "trans.motion"]);
  });

  it("LM-J-09 上位クリップの chroma / crop / flip / keyframes / freeze がレイヤー 0 と同じ形・同じキー順で付き、上位だけが使う feature も requires に入る", () => {
    const over: Obj = {
      chromaKey: CHROMA_ON, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true, freezeFrameAt: 1,
      keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
    };
    const plan = build(pip(over));
    expect(plan.requires).toStrictEqual(["fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "time.freeze"]);
    // 同じクリップを最初のトラックにしたプランの、レイヤー 0 のセグメントと一致する(形・キー順とも)
    const asFirst = build(stack(vtrack("v2", [clip("c2", { sourceUri: B, ...over })])));
    expect(JSON.stringify(segsOf(plan, 1))).toBe(JSON.stringify(segsOf(asFirst, 0)));
    const upper = segsOf(plan, 1)[0];
    expect(upper.chroma).toStrictEqual(CHROMA_WIRE);
    expect(upper.geom).toStrictEqual({ crop: { t: 0.1, r: 0.1, b: 0.1, l: 0.1 }, flipH: true });
    expect(upper.keyframes).toHaveLength(4);
    expect(upper.freeze).toStrictEqual({ at: 1 });
    const names = Object.keys(upper);
    expect(names.indexOf("chroma")).toBe(names.indexOf("fit") + 1);
    expect(names.indexOf("geom")).toBeLessThan(names.indexOf("keyframes"));
    expect(names.indexOf("keyframes")).toBeLessThan(names.indexOf("freeze"));
    // レイヤー 0 には何も付かない
    const first = segsOf(plan, 0)[0];
    for (const key of ["chroma", "geom", "keyframes", "freeze"]) expect(hasOwn(first, key), `layer 0 ${key}`).toBe(false);
  });

  it("LM-J-10 上位クリップの speedRamp は piece に分かれ、全 piece が同値・非共有の chroma を持つ。ramp + freeze の still も出る", () => {
    const plan = build(pip({ chromaKey: CHROMA_ON, speedRamp: LIN }));
    const pieces = segsOf(plan, 1);
    expect(pieces.length, "前提: ランプは複数の定速 piece に分かれる").toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.chroma).toStrictEqual(CHROMA_WIRE);
      const names = Object.keys(piece);
      expect(names.indexOf("chroma")).toBe(names.indexOf("fit") + 1);
    }
    for (let i = 0; i < pieces.length; i++) {
      for (let j = i + 1; j < pieces.length; j++) {
        expect(pieces[i].chroma, `piece ${i} と ${j} の chroma`).not.toBe(pieces[j].chroma);
        expect(pieces[i].chroma.color, `piece ${i} と ${j} の color`).not.toBe(pieces[j].chroma.color);
      }
    }
    pieces[0].chroma.color[0] = 99;
    expect(pieces[1].chroma.color[0], "piece の変更が他へ波及しない").toBe(0);
    // レイヤー 0 と別オブジェクト
    expect(segsOf(plan, 0)[0]).not.toHaveProperty("chroma");

    const frozen = build(pip({ chromaKey: CHROMA_ON, speedRamp: LIN, freezeFrameAt: 1.5 }));
    const upper = segsOf(frozen, 1);
    const holding = upper.filter((s) => hasOwn(s, "freeze"));
    expect(holding.length, "ランプ + freeze: 保持する piece と still").toBeGreaterThanOrEqual(2);
    const still = upper.at(-1);
    expect(still.speed, "最後は静止形").toBe(1);
    expect(hasOwn(still, "freeze")).toBe(true);
    for (const s of upper) expect(s.chroma, `[${s.start}, ${s.end})`).toStrictEqual(CHROMA_WIRE);
    expect(still.chroma).not.toBe(upper[0].chroma);
    expect(frozen.requires).toStrictEqual(["fx.chroma", "layer.multi", "time.freeze"]);
    // 同じクリップを最初のトラックにしたプランの piece 列と一致する
    const asFirst = build(stack(vtrack("v2", [clip("c2", { sourceUri: B, chromaKey: CHROMA_ON, speedRamp: LIN, freezeFrameAt: 1.5 })])));
    expect(JSON.stringify(upper)).toBe(JSON.stringify(segsOf(asFirst, 0)));
    // ramp の piece は durationSec(4)を越えない範囲でも、上位の終端は 4 秒未満のまま出る
    expect(frozen.output.durationSec).toBe(4);
  });

  it("LM-J-11 上位クリップの reverse: 解決済みなら派生 URI、同じ要求は derived を 1 回だけ呼ぶ。未解決は DERIVED_MISSING", () => {
    const calls: unknown[] = [];
    const resolver = (request: { uri: string; inUs: number; outUs: number }) => {
      calls.push(request);
      return DERIVED;
    };
    // 上位だけが reverse
    const upperOnly = build(pip({ isReversed: true }), { derived: resolver });
    expect(segsOf(upperOnly, 1)[0].uri).toBe(DERIVED);
    expect(segsOf(upperOnly, 0)[0].uri).toBe(A);
    expect(calls).toStrictEqual([{ uri: B, inUs: 0, outUs: 4_000_000 }]);

    // 同じ素材・同じ範囲の要求がレイヤー 0 と上位にあるとき、derived は 1 回
    calls.length = 0;
    const same = build(
      stack(vtrack("v1", [clip("c1", { isReversed: true })]), vtrack("v2", [clip("c2", { isReversed: true })])),
      { derived: resolver },
    );
    expect(calls, "同じ要求は 1 回だけ解決する").toHaveLength(1);
    expect(calls[0]).toStrictEqual({ uri: A, inUs: 0, outUs: 4_000_000 });
    expect(segsOf(same, 0)[0].uri).toBe(DERIVED);
    expect(segsOf(same, 1)[0].uri).toBe(DERIVED);

    // 違う要求は別々に解決する
    calls.length = 0;
    build(stack(vtrack("v1", [clip("c1", { isReversed: true })]), vtrack("v2", [clip("c2", { sourceUri: B, isReversed: true })])), { derived: resolver });
    expect(calls).toHaveLength(2);

    // 未解決は DERIVED_MISSING(上位の要求を含む)
    const missing = thrown(() => build(pip({ isReversed: true })));
    expect(missing).toBeInstanceOf(PlanError);
    expect(missing.code).toBe("DERIVED_MISSING");
    expect(missing.missing).toStrictEqual([{ uri: B, inUs: 0, outUs: 4_000_000 }]);
    const unresolved = thrown(() => build(pip({ isReversed: true }), { derived: () => undefined }));
    expect(unresolved.code).toBe("DERIVED_MISSING");
    expect(unresolved.missing).toStrictEqual([{ uri: B, inUs: 0, outUs: 4_000_000 }]);
  });

  it("LM-J-12 調整レイヤーの look が全レイヤーのセグメントに付き、同じ表は luts に 1 つ。luts のキー順はレイヤー 0 の出現順が先", () => {
    const same = build(pip({}, { adjustmentLayers: [warm("w", 1, 3)] }));
    expect(same.requires).toStrictEqual(["layer.multi", "look.lut33"]);
    for (const layer of [0, 1]) {
      const runs = segsOf(same, layer);
      expect(runs.map((s) => hasOwn(s, "look")), `layer ${layer}`).toStrictEqual([false, true, false]);
    }
    expect(Object.keys(same.luts), "同じ表は 1 つ").toHaveLength(1);
    expect(segsOf(same, 0)[1].look.lutId).toBe(Object.keys(same.luts)[0]);
    expect(segsOf(same, 1)[1].look.lutId).toBe(Object.keys(same.luts)[0]);

    // 別の表: レイヤー 0 は [2, 6) に B(intensity 70)、上位は [0, 2) に A(intensity 40)。時間順では A が先だが、luts はレイヤー 0 の B が先
    const project = stack(
      vtrack("v1", [clip("c1", { timelineOffset: 2 })]),
      vtrack("v2", [clip("c2", { sourceUri: B, duration: 2, trimEnd: 2 })]),
    );
    const adjustments = [warm("a", 0, 2, 40), warm("b", 2, 6, 70)];
    const both = build({ ...project, adjustmentLayers: adjustments });
    const idB = Object.keys(build({ ...stack(vtrack("v1", [clip("c1", { timelineOffset: 2 })])), adjustmentLayers: adjustments }).luts);
    const idA = Object.keys(build({ ...stack(vtrack("v2", [clip("c2", { sourceUri: B, duration: 2, trimEnd: 2 })])), adjustmentLayers: adjustments }).luts);
    expect(idA, "前提: 上位だけのプランは A の表を 1 つ持つ").toHaveLength(1);
    expect(idB, "前提: レイヤー 0 だけのプランは B の表を 1 つ持つ").toHaveLength(1);
    expect(idA[0]).not.toBe(idB[0]);
    expect(Object.keys(both.luts), "luts のキー順はレイヤー 0 の出現順が先").toStrictEqual([idB[0], idA[0]]);
    expect(segsOf(both, 0)[0].look.lutId).toBe(idB[0]);
    expect(segsOf(both, 1)[0].look.lutId).toBe(idA[0]);
    expect(both.requires).toStrictEqual(["layer.multi", "look.lut33"]);
  });

  it("LM-J-13 併合後の LUT が 9 種類になるプロジェクトは PlanError(LUT_LIMIT)。8 種類は通る", () => {
    // レイヤー 0 は [0, 4) で表 5 種、上位は [2, 8) で表 4 種。各レイヤーは 8 以下だが、併合すると 9
    const project = (count: number) => {
      const adjustments: Obj[] = [];
      for (let i = 0; i < 5; i++) adjustments.push(warm(`a${i}`, i * 0.4, (i + 1) * 0.4, 10 + i * 10));
      for (let i = 0; i < count - 5; i++) adjustments.push(warm(`b${i}`, 4 + i, 5 + i, 60 + i * 10));
      return {
        ...stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B, duration: 6, trimEnd: 6, timelineOffset: 2 })])),
        adjustmentLayers: adjustments,
      };
    };
    // 前提: 各レイヤー単独の表の数
    const lone = (layer: Obj, count: number) => Object.keys(build({ ...stack(layer), adjustmentLayers: (project(count).adjustmentLayers as Obj[]) }).luts);
    const firstOnly = lone(vtrack("v1", [clip("c1")]), 9);
    const secondOnly = lone(vtrack("v2", [clip("c2", { sourceUri: B, duration: 6, trimEnd: 6, timelineOffset: 2 })]), 9);
    expect(firstOnly, "前提: レイヤー 0 は 5 種").toHaveLength(5);
    expect(secondOnly, "前提: 上位は 4 種").toHaveLength(4);
    expect(new Set([...firstOnly, ...secondOnly]).size, "前提: 併合は 9 種").toBe(9);

    const error = thrown(() => build(project(9)));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("LUT_LIMIT");
    const eight = build(project(8));
    expect(Object.keys(eight.luts)).toHaveLength(8);
    expect(eight.requires).toStrictEqual(["layer.multi", "look.lut33"]);
  });

  it("LM-J-14 可視 5 本は PlanError(LAYER_LIMIT) で derived は呼ばれない。5 本目が durationSec 以降だけなら 4 レイヤーで成功", () => {
    const calls: unknown[] = [];
    const resolver = (request: unknown) => {
      calls.push(request);
      return DERIVED;
    };
    const five = (fifth: Obj = clip("c5", { sourceUri: "file:///m5.mp4" })) => stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, isReversed: true })]),
      vtrack("v3", [clip("c3", { sourceUri: C })]),
      vtrack("v4", [clip("c4", { sourceUri: "file:///m4.mp4" })]),
      vtrack("v5", [fifth]),
    );
    const error = thrown(() => build(five(), { derived: resolver as never }));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("LAYER_LIMIT");
    expect(calls, "LAYER_LIMIT は derived を呼ぶ前に出る").toHaveLength(0);
    // 5 本目が durationSec 以降だけなら、レイヤーにならず 4 レイヤーで成功
    const ok = build(five(clip("c5", { sourceUri: "file:///m5.mp4", timelineOffset: 4 })), { derived: resolver as never });
    expect(ok.videoLayers).toHaveLength(4);
    expect(idsOf(ok)).toStrictEqual(["v1", "v2", "v3", "v4"]);
    expect(ok.requires).toStrictEqual(["layer.multi"]);
    // ちょうど 4 本は成功
    const four = build(stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B })]), vtrack("v3", [clip("c3", { sourceUri: C })]), vtrack("v4", [clip("c4", { sourceUri: "file:///m4.mp4" })])));
    expect(four.videoLayers).toHaveLength(4);
  });

  it("LM-J-15 レイヤー 0 のセグメントが 0 個なら、上位にセグメントがあっても EMPTY_TIMELINE", () => {
    const empty = stack(vtrack("v1", [clip("c1", { sourceUri: "  " })]), vtrack("v2", [clip("c2", { sourceUri: B })]));
    const error = thrown(() => build(empty));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("EMPTY_TIMELINE");
    // 上位だけが空でもレイヤー 0 は残る
    const upperEmpty = build(stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: "  " })])));
    expect(upperEmpty.videoLayers).toHaveLength(1);
    expect(upperEmpty.requires ?? []).not.toContain("layer.multi");
  });

  it("LM-J-16 上位トラック内の重なりは先行クリップが優先。レイヤー 0 のクリップ配置は上位の切り方に影響しない", () => {
    const upper = [
      clip("d1", { sourceUri: B }),
      clip("d2", { sourceUri: C, timelineOffset: 2 }),
    ];
    const withBase = (clips: Obj[]) => build(stack(vtrack("v1", clips), vtrack("v2", upper)));
    const one = withBase([clip("c1", { duration: 6, trimEnd: 6 })]);
    const split = withBase([clip("c1", { duration: 3, trimEnd: 3 }), clip("c3", { duration: 3, trimEnd: 3, timelineOffset: 3 })]);
    for (const plan of [one, split]) {
      const segs = segsOf(plan, 1);
      expect(segs).toHaveLength(2);
      expect(segs[0]).toMatchObject({ clipId: "d1", start: 0, end: 4, sourceIn: 0, sourceOut: 4 });
      // 後続の d2 は d1 の終端(4)から、元の位置のまま残りを出す
      expect(segs[1]).toMatchObject({ clipId: "d2", start: 4, end: 6, sourceIn: 2, sourceOut: 4 });
    }
    expect(JSON.stringify(segsOf(one, 1))).toBe(JSON.stringify(segsOf(split, 1)));
    // レイヤー 0 のカーソルは上位に持ち込まれない: レイヤー 0 の後ろにあるクリップが上位の start を押し上げない
    const late = build(stack(
      vtrack("v1", [clip("c1", { duration: 8, trimEnd: 8 })]),
      vtrack("v2", [clip("d1", { sourceUri: B, timelineOffset: 1 })]),
    ));
    expect(segsOf(late, 1)[0].start).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 音声(LM-J-20〜24)
// ---------------------------------------------------------------------------

describe("builder: 上位トラックの音声 (LM-J-20〜24)", () => {
  it("LM-J-20 上位の自前音声が { id: 上位 track.id, kind: clip } として audioLayers の 2 番目に出る。gain は clip.volume × track.volume", () => {
    const project = stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, volume: 0.5 })], { volume: 0.6 }),
      atrack("a1", [clip("a1c", { sourceUri: "file:///music.m4a" })]),
    );
    const plan = build(project);
    expect(audioIds(plan)).toStrictEqual(["v1", "v2", "a1"]);
    const upper = plan.audioLayers[1];
    expect(upper.id).toBe("v2");
    expect(upper.kind).toBe("clip");
    expect(upper.segments).toHaveLength(1);
    expect(upper.segments[0]).toMatchObject({ uri: B, start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, preservePitch: true });
    expect(upper.segments[0].gain).toBe(0.5 * 0.6);
    // 上位の音声は layer 0 の音声と別レイヤーで、先頭にレイヤー順で並ぶ
    expect(plan.audioLayers[0].id).toBe("v1");
    expect(plan.audioLayers[2].kind).toBe("audio");
  });

  it("LM-J-21 上位トラックが isMuted なら映像レイヤーは残り、その音声レイヤーは出ない", () => {
    const plan = build(stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B })], { isMuted: true })));
    expect(plan.videoLayers).toHaveLength(2);
    expect(plan.requires).toStrictEqual(["layer.multi"]);
    expect(audioIds(plan)).toStrictEqual(["v1"]);
    // レイヤー 0 が mute でも、上位の音声は出る
    const baseMuted = build(stack(vtrack("v1", [clip("c1")], { isMuted: true }), vtrack("v2", [clip("c2", { sourceUri: B })])));
    expect(baseMuted.videoLayers).toHaveLength(2);
    expect(audioIds(baseMuted)).toStrictEqual(["v2"]);
  });

  it("LM-J-22 solo: 別トラックだけが solo なら上位の自前音声は出ない。上位トラックが solo ならその音声だけが出る", () => {
    const otherSolo = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B })]),
      atrack("a1", [clip("a1c", { sourceUri: "file:///music.m4a" })], { isSolo: true }),
    ));
    expect(otherSolo.videoLayers).toHaveLength(2);
    expect(audioIds(otherSolo)).toStrictEqual(["a1"]);
    const upperSolo = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B })], { isSolo: true }),
      atrack("a1", [clip("a1c", { sourceUri: "file:///music.m4a" })]),
    ));
    expect(upperSolo.videoLayers).toHaveLength(2);
    expect(audioIds(upperSolo)).toStrictEqual(["v2"]);
    // レイヤー 0 が solo なら、上位の自前音声は出ない
    const baseSolo = build(stack(vtrack("v1", [clip("c1")], { isSolo: true }), vtrack("v2", [clip("c2", { sourceUri: B })])));
    expect(audioIds(baseSolo)).toStrictEqual(["v1"]);
  });

  it("LM-J-23 上位クリップの audioEq / audioFadeIn / audioFadeOut が eq / fade として付き、ramp の piece 群で 1 つの fade 窓を共有する", () => {
    const fx: Obj = { audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 };
    const plain = build(pip(fx));
    expect(plain.requires).toStrictEqual(["audio.eq", "audio.fade", "layer.multi"]);
    const segment = plain.audioLayers[1].segments[0];
    expect(segment.eq).toStrictEqual(VOICE);
    expect(segment.fade).toStrictEqual({ start: 0, end: 4, inSec: 1, outSec: 1 });
    // レイヤー 0 の音声には何も付かない
    expect(plain.audioLayers[0].segments[0]).not.toHaveProperty("eq");
    expect(plain.audioLayers[0].segments[0]).not.toHaveProperty("fade");

    const ramped = build(pip({ ...fx, speedRamp: LIN }));
    const pieces = ramped.audioLayers[1].segments as any[];
    expect(pieces.length, "前提: ランプは複数 piece").toBeGreaterThan(1);
    const window = { start: pieces[0].start, end: pieces.at(-1).end, inSec: 1, outSec: 1 };
    for (const piece of pieces) {
      expect(piece.fade).toStrictEqual(window);
      expect(piece.eq).toStrictEqual(VOICE);
    }
    expect(pieces[0].fade, "piece ごとに別オブジェクト").not.toBe(pieces[1].fade);
    // 同じクリップを最初のトラックにしたプランの音声と一致する
    const asFirst = build(stack(vtrack("v2", [clip("c2", { sourceUri: B, ...fx, speedRamp: LIN })])));
    expect(JSON.stringify(pieces)).toBe(JSON.stringify(asFirst.audioLayers[0].segments));
  });

  it("LM-J-24 先頭 audio トラックに上位クリップと同じ URI のクリップがあると、上位はリンク音声になり、その audio クリップは audio レイヤー側に出ない", () => {
    const linked = (clipVolume: number, trackVolume: number) => build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, volume: 0.3 })]),
      atrack("a1", [clip("a1c", { sourceUri: B, volume: clipVolume })], { volume: trackVolume }),
    ));
    const plan = linked(0.5, 0.5);
    expect(audioIds(plan), "audio クリップは audio レイヤー側に出ない").toStrictEqual(["v1", "v2"]);
    expect(plan.audioLayers[1].segments[0].gain, "linked の volume × audio トラックの volume(上位自身の volume は使わない)").toBe(0.25);
    expect(JSON.stringify(plan.audioLayers)).not.toContain("a1c");
    // 上限 1
    const capped = linked(2, 1);
    expect(capped.audioLayers[1].segments[0].gain).toBe(1);
    // audio トラックが mute なら、リンク音声は出ない(映像レイヤーは残る)
    const mutedAudio = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B })]),
      atrack("a1", [clip("a1c", { sourceUri: B })], { isMuted: true }),
    ));
    expect(mutedAudio.videoLayers).toHaveLength(2);
    expect(audioIds(mutedAudio)).toStrictEqual(["v1"]);
  });
});

// ---------------------------------------------------------------------------
// omit(LM-J-30〜32)と全 feature(LM-J-33)・レガシー(LM-J-34)
// ---------------------------------------------------------------------------

describe("builder: omit と後方互換 (LM-J-30〜34)", () => {
  it("LM-J-30 omit:[layer.multi]: layer-multi-base-golden.json の全件で JSON.stringify がゴールデン(d5b4b57 の出力)と一致", () => {
    const golden = loadGolden();
    expect(golden.capturedAt).toBe("d5b4b57");
    expect(golden.cases.length).toBeGreaterThanOrEqual(8);
    const ids = golden.cases.map((c) => c.id);
    for (const id of ["visible_two", "visible_three", "upper_solo", "upper_mute", "upper_uri_in_first_audio_track", "upper_reverse", "upper_chroma_key", "visible_five"]) {
      expect(ids, `golden ${id}`).toContain(id);
    }
    for (const row of golden.cases) {
      const project = plain(row.project) as unknown as RawProject;
      expect(JSON.stringify(buildRenderPlan(project, row.settings, { omit: ["layer.multi"] } as never)), row.id).toBe(row.json);
    }
  });

  it("LM-J-31 omit:v2 で videoLayers は 1 要素・requires 無し。omit:[geom.crop] ではレイヤーが残る。未知名は無視される", () => {
    const project = pip({ crop: { top: 10, right: 10, bottom: 10, left: 10 } });
    const v2 = build(project, { omit: "v2" });
    expect(v2.videoLayers).toHaveLength(1);
    expect(v2.version).toBe(1);
    expect(v2).not.toHaveProperty("requires");
    expect(JSON.stringify(v2)).toBe(json(stack(vtrack("v1", [clip("c1")]))));

    const crop = build(project, { omit: ["geom.crop"] });
    expect(crop.videoLayers).toHaveLength(2);
    expect(crop.requires).toStrictEqual(["layer.multi"]);
    expect(JSON.stringify(crop)).not.toContain("crop");
    expect(segsOf(crop, 1)[0]).not.toHaveProperty("geom");

    expect(json(project, { omit: ["not.a.feature"] })).toBe(json(project));
    expect(json(project, { omit: [] })).toBe(json(project));
    const kept = build(project);
    expect(kept.requires).toStrictEqual(["geom.crop", "layer.multi"]);
    expect(segsOf(kept, 1)[0].geom).toStrictEqual({ crop: { t: 0.1, r: 0.1, b: 0.1, l: 0.1 } });
  });

  it("LM-J-32 omit:[layer.multi] では、上位トラックの reverse クリップに対して derived が呼ばれず、LAYER_LIMIT も出ない", () => {
    const calls: unknown[] = [];
    const resolver = (request: unknown) => {
      calls.push(request);
      return DERIVED;
    };
    const plan = build(pip({ isReversed: true }), { omit: ["layer.multi"], derived: resolver as never });
    expect(calls).toHaveLength(0);
    expect(plan.videoLayers).toHaveLength(1);
    expect(JSON.stringify(plan)).not.toContain(B);
    expect(JSON.stringify(plan)).not.toContain(DERIVED);
    // omit 無しなら呼ばれる(対照)
    build(pip({ isReversed: true }), { derived: resolver as never });
    expect(calls.length).toBeGreaterThan(0);
    // 可視 5 本でも omit:[layer.multi] / "v2" なら LAYER_LIMIT は出ない
    const five = stack(
      vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B })]), vtrack("v3", [clip("c3", { sourceUri: C })]),
      vtrack("v4", [clip("c4", { sourceUri: "file:///m4.mp4" })]), vtrack("v5", [clip("c5", { sourceUri: "file:///m5.mp4" })]),
    );
    expect(build(five, { omit: ["layer.multi"] }).videoLayers).toHaveLength(1);
    expect(build(five, { omit: "v2" }).videoLayers).toHaveLength(1);
    expect(thrown(() => build(five)).code).toBe("LAYER_LIMIT");
  });

  it("LM-J-33 全 feature を使う 2 レイヤーのプロジェクトで requires が 13 名の昇順", () => {
    const plan = build(allFeaturesPip());
    expect(plan.version).toBe(2);
    expect(plan.videoLayers).toHaveLength(2);
    expect(plan.requires).toStrictEqual(THIRTEEN);
    expect([...plan.requires].sort()).toStrictEqual(plan.requires);
    // layer.multi だけを除くと 12 名に戻る
    const without = build(allFeaturesPip(), { omit: ["layer.multi"] });
    expect(without.requires).toStrictEqual(THIRTEEN.filter((name) => name !== "layer.multi"));
    expect(without.videoLayers).toHaveLength(1);
  });

  it("LM-J-34 tracks の無いレガシープロジェクトは 1 レイヤーのまま", () => {
    const legacy = (root: Obj = {}) => base({ tracks: [], ...root });
    const plan = build(legacy());
    expect(plan.videoLayers).toHaveLength(1);
    expect(plan.version).toBe(1);
    expect(plan).not.toHaveProperty("requires");
    const noTracks = { ...legacy() } as Obj;
    delete noTracks.tracks;
    const bare = build(noTracks);
    expect(bare.videoLayers).toHaveLength(1);
    expect(bare.requires ?? []).not.toContain("layer.multi");
    expect(JSON.stringify(bare)).toBe(JSON.stringify(plan));
  });
});

// ---------------------------------------------------------------------------
// 公開 API と不変性
// ---------------------------------------------------------------------------

describe("公開 API (LM-J-90)", () => {
  it("LM-J-90 layers.ts が LAYER_FEATURE と MAX_VIDEO_LAYERS を export し、render-plan の index が再 export する", () => {
    const layers = loadLayers();
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    expect(index.LAYER_FEATURE).toBe(layers.LAYER_FEATURE);
    expect(index.MAX_VIDEO_LAYERS).toBe(layers.MAX_VIDEO_LAYERS);
    expect(layers.LAYER_FEATURE).toBe("layer.multi");
    expect(layers.MAX_VIDEO_LAYERS).toBe(4);
  });

  it("LM-J-91 builder は入力を変更せず、同じ入力から同じ JSON を作る", () => {
    const frozen = deepFreeze(allFeaturesPip());
    const first = JSON.stringify(build(frozen));
    const second = JSON.stringify(build(frozen));
    expect(second).toBe(first);
    expect(plain(first)).toStrictEqual(first);
    const copy = deepFreeze(plain(pip({ chromaKey: CHROMA_ON, speedRamp: LIN, freezeFrameAt: 1.5 })));
    expect(() => build(copy)).not.toThrow();
    // 上位のセグメントはレイヤー間で共有されない
    const plan = build(pip({ chromaKey: CHROMA_ON }, {}));
    plan.videoLayers[1].segments[0].chroma.color[0] = 77;
    expect(build(pip({ chromaKey: CHROMA_ON })).videoLayers[1].segments[0].chroma.color[0]).toBe(0);
  });
});
