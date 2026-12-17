/// <reference types="vite/client" />
/**
 * fx.chroma(クロマキーのネイティブ MP4 書き出し・1C)R3 受け入れテスト(凍結対象):
 * 共有ベクタ(capabilities・実画素・バイト)・normalizeChroma・builder の wire 出力。
 * 正本は SPEC `.omc/plans/render-plan-v2-chroma-spec.md` §3〜§5・§9.1・§10.1(CK-01 / 09 / 10 の JS 分)・§10.2(CK-J-01〜14)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/chroma.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ chroma-v2.json は scripts/gen-chroma-vectors.mjs が生成する。
 * CK-09 と CK-10 は凍結済みの参照実装 lib/chroma-key.ts(式の正本)とベクタの一致を見る。実装前から通る部分を含む。
 *
 * normalize[].input の NaN / ±Infinity / -0 は JSON に書けないので {"$number": "..."} で書かれている。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyChromaKeyRgba, computeChromaAlpha, suppressColorSpill } from "../lib/chroma-key";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §9.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface ChromaWire { color: [number, number, number]; similarity: number; smoothness: number; spill: number }
interface ChromaModule {
  CHROMA_FEATURE: "fx.chroma";
  normalizeChroma: (raw: unknown) => ChromaWire | undefined;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/chroma.ts";
const chromaModules = import.meta.glob<Partial<ChromaModule>>("../lib/render-plan/chroma.ts", { eager: true });

function loadChroma(): ChromaModule {
  const mod = chromaModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/chroma.ts がありません").toBeDefined();
  expect(typeof mod?.normalizeChroma, "chroma.ts は関数 normalizeChroma を export すること").toBe("function");
  expect(mod?.CHROMA_FEATURE, "chroma.ts は定数 CHROMA_FEATURE を export すること").toBe("fx.chroma");
  return mod as ChromaModule;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
type BuildOpts = { omit?: readonly string[] | "v2"; derived?: (request: { uri: string; inUs: number; outUs: number }) => string | undefined };

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const TWELVE = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const CHROMA_ON: Obj = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
const CHROMA_WIRE: ChromaWire = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };
const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };
const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const LIN = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});
const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: "file:///tone.mp4", name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (type: string, id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, ...o,
});
const vtrack = (clips: Obj[], o: Obj = {}): Obj => track("video", "v1", clips, o);
const proj = (clips: Obj[], root: Obj = {}): Obj => base({ tracks: [vtrack(clips)], ...root });
/** 4 秒の 1 クリップ(c1)。キーを足すときは over に chromaKey を入れる */
const tone = (over: Obj = {}, root: Obj = {}): Obj => proj([clip("c1", over)], root);
const warmLayer = (id: string, a: number, b: number): Obj => ({
  id, label: `調整 ${id}`, startTime: a, endTime: b, isVisible: true,
  filter: { id: "warm", name: "warm", intensity: 40 }, colorAdjustments: ZERO10,
});
const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});

const build = (raw: Obj, options?: BuildOpts): any => buildRenderPlan(raw as unknown as RawProject, S, options as never);
const json = (raw: Obj, options?: BuildOpts): string => JSON.stringify(build(raw, options));
const segsOf = (plan: any): any[] => plan.videoLayers[0].segments;
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** clip.chromaKey を除いた複製(対照) */
function withoutChroma<V>(project: V): V {
  const copy = structuredClone(project) as Obj;
  for (const entry of (copy.tracks as Obj[] | undefined) ?? []) {
    for (const c of (entry.clips as Obj[] | undefined) ?? []) delete c.chromaKey;
  }
  delete copy.chromaKey;
  return copy as V;
}

/** wire の chroma と requires の fx.chroma を除き、requires が空になれば version 1 に戻す(BASE との差分の確認用) */
function stripChroma(planJson: string): string {
  const plan = JSON.parse(planJson);
  for (const layer of plan.videoLayers) for (const segment of layer.segments) delete segment.chroma;
  if (plan.requires) {
    plan.requires = plan.requires.filter((name: string) => name !== "fx.chroma");
    if (plan.requires.length === 0) {
      const { version: _version, requires: _requires, ...rest } = plan;
      void _version;
      void _requires;
      return JSON.stringify({ version: 1, ...rest });
    }
  }
  return JSON.stringify(plan);
}

function thrown(run: () => unknown): any {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw but build returned a plan");
}

/** 全機能を使うプロジェクト(CK-J-05 / 06 用)。c1 と c3 だけが chromaKey を持つ */
function allFeaturesProject(): Obj {
  return proj([
    clip("c1", {
      chromaKey: CHROMA_ON, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true,
      keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
      audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1,
    }),
    clip("c2", { sourceUri: "file:///b.mp4", timelineOffset: 4, transition: { type: "fade", duration: 0.5 }, freezeFrameAt: 1 }),
    clip("c3", { sourceUri: "file:///c.mp4", timelineOffset: 8, chromaKey: CHROMA_ON, transition: { type: "slide-left", duration: 0.5 } }),
  ], {
    adjustmentLayers: [warmLayer("w", 0.5, 2)],
    stickers: [{ id: "s1", emoji: "😀", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 4 }],
  });
}

// ---------------------------------------------------------------------------
// 共有ベクタ(SPEC §11)
// ---------------------------------------------------------------------------

interface KeyRow { id: string; chroma: ChromaWire; uniforms: Record<string, number> }
interface PixelRow { id: string; key: string; rgb: [number, number, number]; alpha: number; despilled: [number, number, number]; gpu: boolean }
interface ByteRow { id: string; key: string; rgbaIn: number[]; rgbaOut: number[] }
interface NormalizeRow { id: string; input: unknown; expected: ChromaWire | null }
interface BuiltRow { id: string; project: Obj; settings: ExportSettings; options?: BuildOpts; json: string }
interface VectorFile {
  schema: number;
  capabilities: string[];
  keys: KeyRow[];
  pixels: PixelRow[];
  bytes: ByteRow[];
  normalize: NormalizeRow[];
  plans: {
    valid: { id: string; json: string; expected: (ChromaWire | null)[] }[];
    v1Ignored: { id: string; json: string }[];
    invalid: { id: string; group: string; code: string; json: string }[];
  };
  built: BuiltRow[];
}

let cachedVectors: VectorFile | undefined;
function loadVectors(): VectorFile {
  if (cachedVectors) return cachedVectors;
  const path = join(process.cwd(), "modules/native-export/test-vectors/chroma-v2.json");
  expect(existsSync(path), "chroma-v2.json がありません。`node scripts/gen-chroma-vectors.mjs` で生成してください").toBe(true);
  cachedVectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
  return cachedVectors;
}

const hexOf = (color: readonly number[]) => `#${color.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
/** ベクタの key を lib/chroma-key.ts の設定へ(spill は spillSuppression) */
const settingsOf = (key: ChromaWire) => ({
  enabled: true, keyColor: hexOf(key.color), similarity: key.similarity, smoothness: key.smoothness, spillSuppression: key.spill,
});
const decodeInput = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(decodeInput);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length === 1 && typeof record.$number === "string") return Number(record.$number);
    return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, decodeInput(v)]));
  }
  return value;
};

// ---------------------------------------------------------------------------
// CK-01 / CK-09 / CK-10(共有ベクタ)
// ---------------------------------------------------------------------------

describe("共有ベクタ: capabilities・画素・バイト (CK-01 / CK-09 / CK-10)", () => {
  it("CK-01 capabilities: 12 名・昇順・fx.chroma は index 2・ベクタと一致", () => {
    const vectors = loadVectors();
    expect(vectors.capabilities).toStrictEqual(["audio.duck", ...TWELVE, "layer.multi", "fx.blend", "fx.blur", "fx.mask", "fx.mask.poly", "key.mask"].sort());
    expect(vectors.capabilities).toHaveLength(19);
    expect([...vectors.capabilities].sort()).toStrictEqual(vectors.capabilities);
    expect(vectors.capabilities[5]).toBe("fx.chroma");
  });

  it("CK-01 ベクタの規模と必須 key / id が揃っている", () => {
    const v = loadVectors();
    expect(v.schema).toBe(1);
    expect(v.keys.length).toBeGreaterThanOrEqual(14);
    expect(v.pixels.length).toBeGreaterThanOrEqual(300);
    expect(v.bytes.length).toBeGreaterThanOrEqual(40);
    expect(v.normalize.length).toBeGreaterThanOrEqual(30);
    expect(v.plans.valid.length).toBeGreaterThanOrEqual(10);
    expect(v.plans.v1Ignored.length).toBeGreaterThanOrEqual(2);
    expect(v.plans.invalid.length).toBeGreaterThanOrEqual(45);
    expect(v.built.length).toBeGreaterThanOrEqual(8);
    const ids = {
      keys: v.keys.map((k) => k.id),
      valid: v.plans.valid.map((p) => p.id),
      v1: v.plans.v1Ignored.map((p) => p.id),
      built: v.built.map((b) => b.id),
    };
    for (const id of [
      "green_default", "blue_default", "magenta_default", "white_default", "black_default", "gray_default", "lowchroma_graygreen",
      "lowchroma_edge", "luma_fade_mid", "green_hard", "green_zero", "green_max", "green_soft", "green_spill100", "green_fractional",
    ]) expect(ids.keys, `key ${id}`).toContain(id);
    for (const id of [
      "chroma_min", "chroma_bounds_zero", "chroma_bounds_max", "chroma_fractional", "chroma_negative_zero", "chroma_exponent_forms",
      "chroma_two_segments_one_keyed", "chroma_with_geom_keys_freeze_transition", "chroma_dup_last_wins", "chroma_inner_dup_last_wins",
    ]) expect(ids.valid, `valid ${id}`).toContain(id);
    for (const id of ["v1_chroma_ignored", "v1_chroma_garbage_ignored"]) expect(ids.v1, `v1Ignored ${id}`).toContain(id);
    for (const id of [
      "plain_default", "legacy_color_field", "ramp_pieces", "ramp_freeze_still", "freeze_plain", "look_split_runs", "with_all_features", "omit_fx_chroma",
    ]) expect(ids.built, `built ${id}`).toContain(id);
    for (const group of ["shape", "color", "range", "placement", "requires", "dup", "version"]) {
      expect(v.plans.invalid.some((p) => p.group === group), `invalid group ${group}`).toBe(true);
    }
    for (const row of [...v.keys.map((k) => k.id), ...v.pixels.map((p) => p.id), ...v.bytes.map((b) => b.id), ...v.normalize.map((n) => n.id)]) {
      expect(typeof row).toBe("string");
    }
    expect(new Set(v.pixels.map((p) => p.id)).size, "pixel id の重複なし").toBe(v.pixels.length);
    expect(v.pixels.some((p) => p.gpu), "gpu 印の画素がある").toBe(true);
    expect(Object.keys(v.keys[0]!.uniforms), "uniforms は 13 フィールド").toHaveLength(13);
  });

  it("CK-09 pixels 全件: lib の computeChromaAlpha が ±1e-9、suppressColorSpill が ±1e-9(正規化値)で一致", () => {
    const v = loadVectors();
    const keyOf = new Map(v.keys.map((k) => [k.id, k.chroma]));
    expect(v.pixels.length).toBeGreaterThanOrEqual(300);
    for (const pixel of v.pixels) {
      const key = keyOf.get(pixel.key);
      expect(key, `${pixel.id} の key`).toBeDefined();
      const settings = settingsOf(key!);
      const [r, g, b] = pixel.rgb;
      const alpha = computeChromaAlpha(r, g, b, settings);
      expect(Math.abs(alpha - pixel.alpha), `${pixel.id} alpha ${alpha} vs ${pixel.alpha}`).toBeLessThanOrEqual(1e-9);
      const despilled = suppressColorSpill(r, g, b, settings);
      despilled.forEach((value, i) => {
        expect(Math.abs(value / 255 - pixel.despilled[i]! / 255), `${pixel.id} rgb[${i}] ${value} vs ${pixel.despilled[i]}`).toBeLessThanOrEqual(1e-9);
      });
    }
  });

  it("CK-09 補足: 代表値(キー色そのものは α = 0、白・黒は無彩色キー以外で不透明)", () => {
    const v = loadVectors();
    const keyOf = new Map(v.keys.map((k) => [k.id, k.chroma]));
    for (const pixel of v.pixels) {
      const key = keyOf.get(pixel.key)!;
      if (pixel.rgb.join() === key.color.join() && pixel.key !== "green_max") {
        expect(pixel.alpha, `${pixel.id} はキー色そのもの`).toBe(0);
      }
    }
    const find = (id: string) => v.pixels.find((p) => p.id === id);
    expect(find("green_default_255_255_255")?.alpha).toBe(1);
    expect(find("green_default_0_255_0")?.alpha).toBe(0);
    expect(find("green_max_255_255_255")?.alpha, "similarity 100 は何も残さない").toBe(0);
  });

  it("CK-10 bytes 全件: applyChromaKeyRgba の出力がバイト一致(空入力・4 の倍数でない長さ・α = 0 / 128 / 255 を含む)", () => {
    const v = loadVectors();
    const keyOf = new Map(v.keys.map((k) => [k.id, k.chroma]));
    expect(v.bytes.length).toBeGreaterThanOrEqual(40);
    expect(v.bytes.some((row) => row.rgbaIn.length === 0), "空入力").toBe(true);
    expect(v.bytes.some((row) => row.rgbaIn.length % 4 !== 0), "4 の倍数でない長さ").toBe(true);
    for (const row of v.bytes) {
      const settings = settingsOf(keyOf.get(row.key)!);
      const output = applyChromaKeyRgba(Uint8ClampedArray.from(row.rgbaIn), settings);
      expect(Array.from(output), row.id).toStrictEqual(row.rgbaOut);
    }
  });

  it("CK-10 補足: 入力配列は変更されず、出力は別の配列", () => {
    const input = Uint8ClampedArray.from([120, 200, 120, 255, 0, 255, 0, 255]);
    const before = Array.from(input);
    const output = applyChromaKeyRgba(input, settingsOf(CHROMA_WIRE));
    expect(Array.from(input)).toStrictEqual(before);
    expect(output).not.toBe(input);
  });
});

// ---------------------------------------------------------------------------
// CK-J-03 normalizeChroma
// ---------------------------------------------------------------------------

describe("normalizeChroma (CK-J-03)", () => {
  it("CK-J-03 normalize 全件: expected と toStrictEqual(旧 color・小文字 hex・NaN → 既定・クランプ・-0 → 0・enabled 欠落)", () => {
    const fx = loadChroma();
    const rows = loadVectors().normalize;
    expect(rows.length).toBeGreaterThanOrEqual(30);
    for (const id of [
      "legacy_color_field", "lowercase_hex", "nan_to_default", "clamp_high", "clamp_low", "negative_zero", "enabled_missing",
    ]) expect(rows.map((r) => r.id), `必須 normalize id ${id}`).toContain(id);
    for (const row of rows) {
      const got = fx.normalizeChroma(decodeInput(row.input));
      expect(got, row.id).toStrictEqual(row.expected === null ? undefined : row.expected);
    }
  });

  it("CK-J-03 補足: -0 は +0 になる(Object.is)・NaN / Infinity は既定値", () => {
    const fx = loadChroma();
    const negative = fx.normalizeChroma({ enabled: true, similarity: -0, smoothness: -0, spillSuppression: -0 });
    expect(negative).toBeDefined();
    expect(Object.is(negative!.similarity, 0)).toBe(true);
    expect(Object.is(negative!.smoothness, 0)).toBe(true);
    expect(Object.is(negative!.spill, 0)).toBe(true);
    expect(fx.normalizeChroma({ enabled: true, similarity: Number.NaN, smoothness: Infinity, spillSuppression: -Infinity })).toStrictEqual(CHROMA_WIRE);
    expect(fx.normalizeChroma({ enabled: true })).toStrictEqual(CHROMA_WIRE);
  });

  it("CK-J-03 補足: 呼ぶたびに新しいオブジェクトと配列・入力は変更しない", () => {
    const fx = loadChroma();
    const input = deepFreeze({ enabled: true, keyColor: "#0047FF", similarity: 20, smoothness: 10, spillSuppression: 30 });
    const first = fx.normalizeChroma(input);
    const second = fx.normalizeChroma(input);
    expect(first).toStrictEqual({ color: [0, 71, 255], similarity: 20, smoothness: 10, spill: 30 });
    expect(first).not.toBe(second);
    expect(first!.color).not.toBe(second!.color);
    first!.color[0] = 9;
    expect(second!.color[0]).toBe(0);
  });

  it("CK-J-03 補足: 非オブジェクトは undefined", () => {
    const fx = loadChroma();
    for (const raw of [undefined, null, "x", 5, true, Symbol.iterator, () => 0]) {
      expect(fx.normalizeChroma(raw), String(raw)).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// builder
// ---------------------------------------------------------------------------

describe("builder: chroma の出力 (CK-J-01〜14)", () => {
  const CANONICAL_SEGMENT =
    '{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain","chroma":{"color":[0,255,0],"similarity":35,"smoothness":15,"spill":50}}';

  it("CK-J-01 chromaKey が無い・無効・不正・非オブジェクトのとき、chromaKey を消したプランと JSON が一致し chroma はどこにも無い", () => {
    const variants: [string, unknown][] = [
      ["undefined", undefined],
      ["enabled:false", { ...CHROMA_ON, enabled: false }],
      ["enabled 欠落", { keyColor: "#00FF00" }],
      ["不正色 green", { enabled: true, keyColor: "green" }],
      ["不正色 短縮 hex", { enabled: true, keyColor: "#0f0" }],
      ["空オブジェクト", {}],
      ["null", null],
      ["文字列", "on"],
      ["数値", 5],
      ["true", true],
      ["配列", [CHROMA_ON]],
    ];
    const plainJson = json(withoutChroma(tone()));
    expect(plainJson, "前提: 対照は version 1").toContain('"version":1');
    for (const [label, value] of variants) {
      const text = json(tone({ chromaKey: value }));
      expect(text, label).toBe(plainJson);
      expect(text, `${label}: chroma キーが無い`).not.toContain('"chroma"');
      expect(text, `${label}: fx.chroma が無い`).not.toContain("fx.chroma");
    }
    // version 2 のプロジェクト(フリーズあり)でも、無効な chromaKey は何も足さない
    const frozen = (over: Obj) => tone({ freezeFrameAt: 1, ...over });
    expect(json(frozen({ chromaKey: { enabled: false } }))).toBe(json(frozen({})));
    expect(json(frozen({ chromaKey: { enabled: true, keyColor: "green" } }))).toBe(json(frozen({})));
  });

  it("CK-J-02 既定値で有効にすると chroma・requires・version が出て、セグメントの JSON が正準形になる", () => {
    for (const chromaKey of [CHROMA_ON, { enabled: true }]) {
      const plan = build(tone({ chromaKey }));
      expect(plan.version, JSON.stringify(chromaKey)).toBe(2);
      expect(plan.requires).toStrictEqual(["fx.chroma"]);
      expect(segsOf(plan)).toHaveLength(1);
      expect(segsOf(plan)[0].chroma).toStrictEqual(CHROMA_WIRE);
      expect(JSON.stringify(segsOf(plan)[0])).toBe(CANONICAL_SEGMENT);
    }
    // 音声側は BASE と同じ
    const keyed = build(tone({ chromaKey: CHROMA_ON }));
    const plainPlan = build(tone());
    expect(JSON.stringify(keyed.audioLayers)).toBe(JSON.stringify(plainPlan.audioLayers));
    expect(JSON.stringify(keyed.output)).toBe(JSON.stringify(plainPlan.output));
  });

  it("CK-J-02 補足: 値の写像(小文字 hex・旧 color・percent のクランプ・小数)", () => {
    const seg = (chromaKey: Obj) => segsOf(build(tone({ chromaKey })))[0].chroma;
    expect(seg({ enabled: true, keyColor: "#0047ff", similarity: 20, smoothness: 10, spillSuppression: 30 })).toStrictEqual({
      color: [0, 71, 255], similarity: 20, smoothness: 10, spill: 30,
    });
    expect(seg({ enabled: true, color: "#FF00FF" })).toStrictEqual({ color: [255, 0, 255], similarity: 35, smoothness: 15, spill: 50 });
    expect(seg({ enabled: true, similarity: 250, smoothness: -3, spillSuppression: 12.5 })).toStrictEqual({
      color: [0, 255, 0], similarity: 100, smoothness: 0, spill: 12.5,
    });
  });

  it("CK-J-04 built 全件: JSON.stringify(plan) がベクタの文字列と一致し、chroma は fit の直後", () => {
    const rows = loadVectors().built;
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const row of rows) {
      const plan = buildRenderPlan(row.project as unknown as RawProject, row.settings, row.options as never);
      expect(JSON.stringify(plan), row.id).toBe(row.json);
      const parsed = JSON.parse(row.json);
      for (const segment of parsed.videoLayers[0].segments as Obj[]) {
        if (!hasOwn(segment, "chroma")) continue;
        const names = Object.keys(segment);
        expect(names.indexOf("chroma"), `${row.id} のキー順`).toBe(names.indexOf("fit") + 1);
      }
    }
    const plainDefault = rows.find((r) => r.id === "plain_default")!;
    expect(JSON.stringify(JSON.parse(plainDefault.json).videoLayers[0].segments[0])).toBe(CANONICAL_SEGMENT);
    const omitted = rows.find((r) => r.id === "omit_fx_chroma")!;
    expect(omitted.json).not.toContain("chroma");
  });

  it("CK-J-05 全機能を使うプロジェクトで requires が 12 名の昇順", () => {
    const plan = build(allFeaturesProject());
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(TWELVE);
    expect([...plan.requires].sort()).toStrictEqual(plan.requires);
    const segments = segsOf(plan);
    // chromaKey を持つ c1(look で 3 本に分割)と c3 だけが chroma を持ち、c2 は持たない
    expect(segments.filter((s) => s.clipId === "c1")).toHaveLength(3);
    for (const s of segments) expect(hasOwn(s, "chroma"), `${s.clipId} [${s.start}, ${s.end})`).toBe(s.clipId !== "c2");
  });

  it("CK-J-06 omit: fx.chroma と v2 で消え、他の feature の omit では残り、未知名は無視される", () => {
    const keyed = tone({ chromaKey: CHROMA_ON });
    const off = json(withoutChroma(keyed));
    expect(json(keyed, { omit: ["fx.chroma"] })).toBe(off);
    expect(json(keyed, { omit: "v2" })).toBe(off);
    const omitted = build(keyed, { omit: ["fx.chroma"] });
    expect(omitted.version).toBe(1);
    expect(omitted).not.toHaveProperty("requires");

    const kept = build(keyed, { omit: ["geom.crop"] });
    expect(kept.requires).toStrictEqual(["fx.chroma"]);
    expect(segsOf(kept)[0].chroma).toStrictEqual(CHROMA_WIRE);
    expect(json(keyed, { omit: ["not.a.feature", "geom.flip"] })).toBe(json(keyed));
    expect(json(keyed, { omit: [] })).toBe(json(keyed));

    // 全機能: fx.chroma だけを除くと、他の 11 名は残る
    const all = allFeaturesProject();
    const without = build(all, { omit: ["fx.chroma"] });
    expect(without.requires).toStrictEqual(TWELVE.filter((name) => name !== "fx.chroma"));
    expect(JSON.stringify(without)).not.toContain("chroma");
    // 他の feature を除いても chroma は残る
    const partial = build(all, { omit: ["audio.eq", "key.opacity", "trans.fade"] });
    expect(partial.requires).toStrictEqual(TWELVE.filter((name) => !["audio.eq", "key.opacity", "trans.fade"].includes(name)));
    expect(segsOf(partial).filter((s) => hasOwn(s, "chroma")).length).toBeGreaterThan(0);
  });

  it("CK-J-07 speedRamp のクリップで全 piece が同値の chroma を持ち、オブジェクトは piece 間で共有されない", () => {
    const plan = build(tone({ chromaKey: CHROMA_ON, speedRamp: LIN }));
    const pieces = segsOf(plan);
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
    expect(plan.requires).toStrictEqual(["fx.chroma"]);
    // chromaKey 無しの対照と、chroma / fx.chroma の有無だけが違う
    expect(stripChroma(JSON.stringify(plan))).toBe(json(tone({ speedRamp: LIN })));
    pieces[0].chroma.color[0] = 99;
    expect(pieces[1].chroma.color[0], "piece の変更が他へ波及しない").toBe(0);
  });

  it("CK-J-08 freeze: 通常クリップの freeze 付きセグメントと、ramp の still() セグメントが chroma を持つ", () => {
    const frozen = build(tone({ chromaKey: CHROMA_ON, freezeFrameAt: 1 }));
    expect(segsOf(frozen)).toHaveLength(1);
    const only = segsOf(frozen)[0];
    expect(only.freeze).toStrictEqual({ at: 1 });
    expect(only.chroma).toStrictEqual(CHROMA_WIRE);
    expect(Object.keys(only).slice(-3)).toStrictEqual(["fit", "chroma", "freeze"]);
    expect(frozen.requires).toStrictEqual(["fx.chroma", "time.freeze"]);

    const ramp = build(tone({ chromaKey: CHROMA_ON, speedRamp: LIN, freezeFrameAt: 1.5 }));
    const pieces = segsOf(ramp);
    const frozenPieces = pieces.filter((s) => hasOwn(s, "freeze"));
    expect(frozenPieces.length, "ランプ + freeze: 保持する piece と still").toBeGreaterThanOrEqual(2);
    const still = pieces.at(-1);
    expect(still.speed, "最後は静止形").toBe(1);
    expect(hasOwn(still, "freeze")).toBe(true);
    for (const s of pieces) {
      expect(s.chroma, `[${s.start}, ${s.end})`).toStrictEqual(CHROMA_WIRE);
      const names = Object.keys(s);
      expect(names.indexOf("chroma")).toBe(names.indexOf("fit") + 1);
    }
    expect(still.chroma).not.toBe(pieces[0].chroma);
    expect(ramp.requires).toStrictEqual(["fx.chroma", "time.freeze"]);
    // 同じプロジェクトを chromaKey 無しで作ったものとの差は chroma / fx.chroma だけ
    expect(stripChroma(JSON.stringify(ramp))).toBe(json(tone({ speedRamp: LIN, freezeFrameAt: 1.5 })));
  });

  it("CK-J-09 reverse が解決されたセグメント(派生 URI)が chroma を持つ。未解決時の DERIVED_MISSING は BASE と同じ", () => {
    const DERIVED = "file:///cache/export_1.mp4";
    const reversed = (over: Obj = {}) => tone({ isReversed: true, ...over });
    const plan = build(reversed({ chromaKey: CHROMA_ON }), { derived: () => DERIVED });
    const segment = segsOf(plan)[0];
    expect(segment.uri).toBe(DERIVED);
    expect(segment.chroma).toStrictEqual(CHROMA_WIRE);
    const names = Object.keys(segment);
    expect(names.indexOf("chroma")).toBe(names.indexOf("fit") + 1);
    expect(plan.requires).toStrictEqual(["fx.chroma"]);
    expect(stripChroma(JSON.stringify(plan))).toBe(json(reversed(), { derived: () => DERIVED }));

    // ramp + reverse でも全 piece が chroma を持つ
    const rampPlan = build(reversed({ chromaKey: CHROMA_ON, speedRamp: LIN }), { derived: () => DERIVED });
    for (const s of segsOf(rampPlan)) {
      expect(s.uri).toBe(DERIVED);
      expect(s.chroma).toStrictEqual(CHROMA_WIRE);
    }

    // 未解決: BASE と同じ PlanError(chromaKey の有無で変わらない)
    const baseError = thrown(() => build(reversed()));
    const keyedError = thrown(() => build(reversed({ chromaKey: CHROMA_ON })));
    expect(baseError).toBeInstanceOf(PlanError);
    expect(keyedError).toBeInstanceOf(PlanError);
    expect(keyedError.code).toBe("DERIVED_MISSING");
    expect(keyedError.code).toBe(baseError.code);
    expect(keyedError.missing).toStrictEqual(baseError.missing);
    const unresolved = thrown(() => build(reversed({ chromaKey: CHROMA_ON }), { derived: () => undefined }));
    expect(unresolved.code).toBe("DERIVED_MISSING");
    expect(unresolved.missing).toStrictEqual(baseError.missing);
  });

  it("CK-J-10 調整レイヤーの境界がクリップ内にあるとき、全 run が chroma を持ち、どの run でもキー順が fit, chroma", () => {
    const plan = build(tone({ chromaKey: CHROMA_ON }, { adjustmentLayers: [warmLayer("w", 1, 3)] }));
    const runs = segsOf(plan);
    expect(runs, "前提: [0,1) [1,3) [3,4) の 3 run").toHaveLength(3);
    expect(runs.map((s) => hasOwn(s, "look"))).toStrictEqual([false, true, false]);
    for (const run of runs) {
      expect(run.chroma, `[${run.start}, ${run.end})`).toStrictEqual(CHROMA_WIRE);
      const names = Object.keys(run);
      expect(names.indexOf("chroma"), `[${run.start}, ${run.end}) のキー順`).toBe(names.indexOf("fit") + 1);
    }
    expect(Object.keys(runs[1]).slice(-3)).toStrictEqual(["fit", "chroma", "look"]);
    expect(plan.requires).toStrictEqual(["fx.chroma", "look.lut33"]);
    // fade 付きで、先頭 run が transitionIn を持つ場合も fit, chroma, transitionIn の順
    const faded = build(proj([
      clip("a", { sourceUri: "file:///a.mp4", duration: 2, trimEnd: 2 }),
      clip("b", { sourceUri: "file:///b.mp4", timelineOffset: 2, chromaKey: CHROMA_ON, transition: { type: "fade", duration: 0.5 } }),
    ], { adjustmentLayers: [warmLayer("w", 3, 5)] }));
    const bRuns = segsOf(faded).filter((s) => s.clipId === "b");
    expect(bRuns.length).toBeGreaterThan(1);
    for (const run of bRuns) {
      const names = Object.keys(run);
      expect(names.indexOf("chroma")).toBe(names.indexOf("fit") + 1);
    }
    const first = Object.keys(bRuns[0]);
    expect(first.slice(first.indexOf("fit"), first.indexOf("fit") + 3)).toStrictEqual(["fit", "chroma", "transitionIn"]);
    expect(segsOf(faded).filter((s) => s.clipId === "a").every((s) => !hasOwn(s, "chroma"))).toBe(true);
  });

  it("CK-J-11 先行クリップに完全に隠れたクリップだけが chromaKey を持つとき、requires に fx.chroma が無い", () => {
    const hidden = (over: Obj = {}) => proj([clip("A", { duration: 6, trimEnd: 6 }), clip("B", { timelineOffset: 2, duration: 3, trimEnd: 3, ...over })]);
    const keyed = build(hidden({ chromaKey: CHROMA_ON }));
    expect(segsOf(keyed).map((s) => s.clipId), "前提: B のセグメントは出ない").toStrictEqual(["A"]);
    expect(keyed.version).toBe(1);
    expect(keyed).not.toHaveProperty("requires");
    expect(JSON.stringify(keyed)).not.toContain("chroma");
    expect(JSON.stringify(keyed)).toBe(json(hidden()));
    // 見えるクリップが chromaKey を持てば requires に入り、隠れた方は数えない
    const visible = build(proj([clip("A", { duration: 6, trimEnd: 6, chromaKey: CHROMA_ON }), clip("B", { timelineOffset: 2, duration: 3, trimEnd: 3 })]));
    expect(visible.requires).toStrictEqual(["fx.chroma"]);
    expect(segsOf(visible).map((s) => hasOwn(s, "chroma"))).toStrictEqual([true]);
  });

  it("CK-J-12 2 本目の video トラックと hidden トラックの chromaKey は出力に現れない(videoLayers は 1 つ)", () => {
    const second = base({
      tracks: [vtrack([clip("c1")]), track("video", "v2", [clip("c2", { sourceUri: "file:///b.mp4", chromaKey: CHROMA_ON })])],
    });
    const hiddenFirst = base({
      tracks: [track("video", "h1", [clip("c2", { sourceUri: "file:///b.mp4", chromaKey: CHROMA_ON })], { isHidden: true }), vtrack([clip("c1")])],
    });
    for (const [label, project] of [["2 本目", second], ["hidden", hiddenFirst]] as const) {
      const single = label === "2 本目" ? { omit: ["layer.multi"] } : undefined;
      const plan = build(project, single);
      expect(plan.videoLayers, label).toHaveLength(1);
      expect(segsOf(plan).map((s) => s.clipId), label).toStrictEqual(["c1"]);
      expect(JSON.stringify(plan), label).not.toContain("chroma");
      expect(JSON.stringify(plan), `${label}: chromaKey を消した対照と一致`).toBe(json(withoutChroma(project), single));
      expect(plan.version, label).toBe(1);
    }
    // 最初の video トラックの chromaKey は出て、上位トラックのそれは出ない
    const both = base({
      tracks: [
        vtrack([clip("c1", { chromaKey: CHROMA_ON })]),
        track("video", "v2", [clip("c2", { sourceUri: "file:///b.mp4", chromaKey: { enabled: true, keyColor: "#0047FF" } })]),
      ],
    });
    const plan = build(both, { omit: ["layer.multi"] });
    expect(plan.videoLayers).toHaveLength(1);
    expect(segsOf(plan).map((s) => s.chroma)).toStrictEqual([CHROMA_WIRE]);
    expect(JSON.stringify(plan)).not.toContain("0,71,255");
  });

  it("CK-J-13 tracks の無いレガシープロジェクトは chroma を出さない", () => {
    const legacy = (root: Obj = {}) => base({ tracks: [], ...root });
    const keyed = build(legacy({ chromaKey: CHROMA_ON }));
    expect(segsOf(keyed)).toHaveLength(1);
    expect(JSON.stringify(keyed)).not.toContain("chroma");
    expect(keyed.version).toBe(1);
    expect(JSON.stringify(keyed)).toBe(json(legacy()));
    const noTracks = { ...legacy({ chromaKey: CHROMA_ON }) } as Obj;
    delete noTracks.tracks;
    expect(JSON.stringify(build(noTracks))).not.toContain("chroma");
  });

  it("CK-J-14 どの audio セグメントにも chroma が無い(audio トラックのクリップに chromaKey があっても)", () => {
    const withAudio = base({
      tracks: [
        vtrack([clip("c1", { chromaKey: CHROMA_ON })]),
        track("audio", "a1", [clip("a1c", { chromaKey: CHROMA_ON })]),
        track("bgm", "b1", [clip("b1c", { sourceUri: "file:///bgm.m4a", chromaKey: CHROMA_ON })]),
      ],
    });
    const plan = build(withAudio);
    expect(plan.requires).toStrictEqual(["fx.chroma"]);
    expect(plan.audioLayers.length, "前提: 音声レイヤーがある").toBeGreaterThan(0);
    for (const layer of plan.audioLayers as { segments: Obj[] }[]) {
      for (const segment of layer.segments) expect(segment).not.toHaveProperty("chroma");
    }
    expect(JSON.stringify(plan.audioLayers)).not.toContain("chroma");
    expect(JSON.stringify(plan.audioLayers)).toBe(JSON.stringify(build(withoutChroma(withAudio)).audioLayers));
    expect(segsOf(plan)[0].chroma).toStrictEqual(CHROMA_WIRE);
  });

  it("CK-J-90 公開 API: render-plan の index が normalizeChroma と CHROMA_FEATURE を再 export する", () => {
    const fx = loadChroma();
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    expect(index.normalizeChroma).toBe(fx.normalizeChroma);
    expect(index.CHROMA_FEATURE).toBe("fx.chroma");
  });

  it("CK-J-91 builder は入力を変更せず、同じ入力から同じ JSON を作る", () => {
    const frozen = deepFreeze(allFeaturesProject());
    const first = JSON.stringify(build(frozen));
    const second = JSON.stringify(build(frozen));
    expect(second).toBe(first);
    expect(plain(first)).toStrictEqual(first);
    const copy = deepFreeze(plain(tone({ chromaKey: CHROMA_ON, speedRamp: LIN, freezeFrameAt: 1.5 })));
    expect(() => build(copy)).not.toThrow();
  });
});
