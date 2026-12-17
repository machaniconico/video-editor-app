/// <reference types="vite/client" />
/**
 * fx.blend(ブレンドモードのネイティブ MP4 書き出し・1D)R3 受け入れテスト(凍結対象): 参照実装・builder の wire 出力・共有ベクタ。
 * 正本は SPEC `.omc/plans/render-plan-v2-blend-spec.md` §3・§4・§5・§9.1・§10.1(BL-01〜08 の JS 分)・§10.2(BL-J-01〜19・BL-J-90)・§11。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/blend.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ blend-v2.json は scripts/gen-blend-vectors.mjs が生成する(式は SPEC §4 から独立に転記したもの)。
 * builder 系(BL-J-01 の「blend キーが無い」側と BL-J-05・08・09・17 など)は BASE でも通る PIN を含む。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeChromaAlpha, suppressColorSpill } from "../lib/chroma-key";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §9.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

type Rgb = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];

interface BlendModule {
  BLEND_FEATURE: "fx.blend";
  BLEND_MODES: readonly string[];
  normalizeBlend(raw: unknown): string | undefined;
  blendChannel(mode: string, backdrop: number, source: number): number;
  blendOver(mode: string | undefined, src: Rgba, backdrop: Rgb, opacity: number): [number, number, number];
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/blend.ts";
const blendModules = import.meta.glob<Partial<BlendModule>>("../lib/render-plan/blend.ts", { eager: true });

function loadBlend(): BlendModule {
  const mod = blendModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/blend.ts がありません").toBeDefined();
  expect(mod?.BLEND_FEATURE, "blend.ts は定数 BLEND_FEATURE を export すること").toBe("fx.blend");
  expect(Array.isArray(mod?.BLEND_MODES), "blend.ts は配列 BLEND_MODES を export すること").toBe(true);
  expect(typeof mod?.normalizeBlend, "blend.ts は関数 normalizeBlend を export すること").toBe("function");
  expect(typeof mod?.blendChannel, "blend.ts は関数 blendChannel を export すること").toBe("function");
  expect(typeof mod?.blendOver, "blend.ts は関数 blendOver を export すること").toBe("function");
  return mod as BlendModule;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
type BuildOpts = {
  omit?: readonly string[] | "v2";
  derived?: (request: { uri: string; inUs: number; outUs: number }) => string | undefined;
  duck?: { speech: { start: number; end: number }[] };
};

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const E15 = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi",
  "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const E16 = [...E15, "fx.mask"].sort();
const MODES_11 = [
  "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion",
];
const CHROMA_ON: Obj = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
const CHROMA_WIRE = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };
const LIN = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const A = "file:///tone.mp4";
const B = "file:///b.mp4";
const C = "file:///c.mp4";
const D = "file:///d.mp4";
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
/** プロジェクト内の全クリップから blendMode を取り除いた複製 */
function withoutBlend(raw: Obj): Obj {
  const copy = plain(raw) as { tracks?: { clips?: Obj[] }[] };
  for (const t of copy.tracks ?? []) for (const c of t.clips ?? []) delete c.blendMode;
  return copy as unknown as Obj;
}
/** プランのどこにも blend キーも fx.blend も無い */
function expectNoBlend(plan: any, label = ""): void {
  const text = JSON.stringify(plan);
  expect(text, `${label} "blend" キー`).not.toContain('"blend"');
  expect(text, `${label} fx.blend`).not.toContain("fx.blend");
  for (const layer of plan.videoLayers as { segments: Obj[] }[]) for (const s of layer.segments) expect(hasOwn(s, "blend"), label).toBe(false);
}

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

// ---------------------------------------------------------------------------
// 共有ベクタ(SPEC §11)
// ---------------------------------------------------------------------------

interface ChannelRow { id: string; group: "grid" | "edge" | "branch" | "bytes"; mode: string; cb: number; cs: number; out: number }
interface PixelRow {
  id: string; mode: string | null; backdrop: number[]; source: number[]; opacity: number; out: number[]; bytes: number[]; gpu: boolean;
}
interface ChainedRow { id: string; chromaPixel: string; mode: string; backdrop: number[]; opacity: number; out: number[] }
interface BuiltRow { id: string; project: Obj; settings: ExportSettings; options?: BuildOpts; json: string }
interface VectorFile {
  schema: number;
  capabilities: string[];
  modes: string[];
  channel: ChannelRow[];
  pixels: PixelRow[];
  chained: ChainedRow[];
  normalize: { id: string; input: unknown; expected: string | null }[];
  modeAt: unknown[];
  atlas: unknown[];
  plans: { valid: unknown[]; v1Ignored: unknown[]; invalid: unknown[] };
  built: BuiltRow[];
}

let cachedVectors: VectorFile | undefined;
function loadVectors(): VectorFile {
  if (cachedVectors) return cachedVectors;
  const path = join(process.cwd(), "modules/native-export/test-vectors/blend-v2.json");
  expect(existsSync(path), "blend-v2.json がありません。`node scripts/gen-blend-vectors.mjs` で生成してください").toBe(true);
  cachedVectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
  return cachedVectors;
}

interface ChromaPixel { id: string; key: string; rgb: [number, number, number]; alpha: number; despilled: [number, number, number] }
interface ChromaVectors { keys: { id: string; chroma: { color: number[]; similarity: number; smoothness: number; spill: number } }[]; pixels: ChromaPixel[] }
let cachedChroma: ChromaVectors | undefined;
function loadChromaVectors(): ChromaVectors {
  if (cachedChroma) return cachedChroma;
  const path = join(process.cwd(), "modules/native-export/test-vectors/chroma-v2.json");
  expect(existsSync(path), "chroma-v2.json がありません").toBe(true);
  cachedChroma = JSON.parse(readFileSync(path, "utf8")) as ChromaVectors;
  return cachedChroma;
}
const hexOf = (color: readonly number[]) => `#${color.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;

// ---------------------------------------------------------------------------
// BL-01・BL-02(JS 分)と共有ベクタの規模
// ---------------------------------------------------------------------------

describe("共有ベクタ: capabilities・modes と規模 (BL-01 / BL-02 / BL-C-11)", () => {
  it("BL-01 capabilities: 15 名・昇順・fx.blend は index 3・ベクタと一致", () => {
    const v = loadVectors();
    expect(v.capabilities).toStrictEqual([...E16, "fx.blur", "fx.mask.poly", "key.mask"].sort());
    expect(v.capabilities).toHaveLength(19);
    expect([...v.capabilities].sort()).toStrictEqual(v.capabilities);
    expect(v.capabilities[3]).toBe("fx.blend");
    expect(v.capabilities[2]).toBe("audio.fade");
    expect(v.capabilities[5]).toBe("fx.chroma");
    expect(v.capabilities[12]).toBe("key.transform");
    expect(v.capabilities[13]).toBe("layer.multi");
    expect(v.capabilities[14]).toBe("look.lut33");
  });

  it("BL-02 modes: 11 個で、順序と文字列が §3.2 と一致し、BLEND_MODES と一致する", () => {
    const v = loadVectors();
    expect(v.modes).toStrictEqual(MODES_11);
    expect(v.modes).toHaveLength(11);
    expect(new Set(v.modes).size).toBe(11);
    expect(v.modes).not.toContain("normal");
    const blend = loadBlend();
    expect([...blend.BLEND_MODES]).toStrictEqual(v.modes);
    expect(blend.BLEND_FEATURE).toBe("fx.blend");
  });

  it("BL-02 補足: ベクタの規模(BL-C-11)と必須 id が揃っている", () => {
    const v = loadVectors();
    expect(v.schema).toBe(1);
    expect(v.channel.length).toBeGreaterThanOrEqual(1100);
    expect(v.pixels.length).toBeGreaterThanOrEqual(600);
    expect(v.chained.length).toBeGreaterThanOrEqual(40);
    expect(v.normalize.length).toBeGreaterThanOrEqual(30);
    expect(v.modeAt.length).toBeGreaterThanOrEqual(12);
    expect(v.atlas.length).toBeGreaterThanOrEqual(6);
    expect(v.plans.valid.length).toBeGreaterThanOrEqual(12);
    expect(v.plans.v1Ignored.length).toBeGreaterThanOrEqual(2);
    expect(v.plans.invalid.length).toBeGreaterThanOrEqual(40);
    expect(v.built.length).toBeGreaterThanOrEqual(12);
    const builtIds = v.built.map((b) => b.id);
    for (const id of [
      "overlay_multiply", "overlay_normal_explicit", "base_blend_ignored", "base_and_overlay_blend", "chroma_and_blend_key_order", "ramp_pieces",
      "ramp_freeze_still", "freeze_plain", "look_split_runs", "three_overlays_mixed", "with_all_features", "omit_fx_blend", "omit_layer_multi",
    ]) expect(builtIds, `built ${id}`).toContain(id);
    for (const group of ["grid", "edge", "branch", "bytes"]) expect(v.channel.some((c) => c.group === group), `channel group ${group}`).toBe(true);
    expect(v.channel.filter((c) => c.group === "bytes")).toHaveLength(891);
    expect(v.channel.filter((c) => c.id.startsWith("grid_"))).toHaveLength(275);
    for (const mode of [...MODES_11, null]) expect(v.pixels.some((p) => p.mode === mode), `pixels mode ${mode}`).toBe(true);
    for (const alpha of [0, 1, 128, 255]) expect(v.pixels.some((p) => p.source[3] === alpha), `pixels A=${alpha}`).toBe(true);
    for (const opacity of [0, 0.5, 1]) expect(v.pixels.some((p) => p.opacity === opacity), `pixels opacity=${opacity}`).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// BL-03〜BL-08: 参照実装(lib/render-plan/blend.ts)とベクタの一致
// ---------------------------------------------------------------------------

describe("参照実装 blendChannel / blendOver (BL-03〜BL-08)", () => {
  it("BL-03 channel[] の全件で blendChannel(mode, cb, cs) が out と ±1e-9 で一致", () => {
    const v = loadVectors();
    const { blendChannel } = loadBlend();
    for (const row of v.channel) {
      expect(Math.abs(blendChannel(row.mode, row.cb, row.cs) - row.out), `${row.id}: ${row.mode}(${row.cb}, ${row.cs}) = ${row.out}`).toBeLessThanOrEqual(1e-9);
    }
  });

  it("BL-04 channel[] の group:edge の全件が厳密一致(==)。color-dodge / color-burn の特例分岐を含む", () => {
    const v = loadVectors();
    const { blendChannel } = loadBlend();
    const edges = v.channel.filter((row) => row.group === "edge");
    expect(edges.length).toBeGreaterThanOrEqual(44 + 9);
    // 0 と 1 の全組み合わせ × 11 モード
    for (const mode of MODES_11) {
      for (const cb of [0, 1]) for (const cs of [0, 1]) expect(edges.some((r) => r.mode === mode && r.cb === cb && r.cs === cs), `edge ${mode} ${cb} ${cs}`).toBe(true);
    }
    for (const row of edges) expect(blendChannel(row.mode, row.cb, row.cs), `${row.id}`).toBe(row.out);
    // §4.5 の端の値(ベクタに依らず直接も確かめる)
    expect(blendChannel("color-dodge", 0, 1)).toBe(0);
    expect(blendChannel("color-dodge", 0, 0.5)).toBe(0);
    expect(blendChannel("color-dodge", 0.5, 1)).toBe(1);
    expect(blendChannel("color-dodge", 1, 0)).toBe(1);
    expect(blendChannel("color-burn", 1, 0)).toBe(1);
    expect(blendChannel("color-burn", 1, 0.5)).toBe(1);
    expect(blendChannel("color-burn", 0.5, 0)).toBe(0);
    expect(blendChannel("color-burn", 0, 1)).toBe(0);
    expect(blendChannel("soft-light", 0.25, 1)).toBe(0.5);
  });

  it("BL-05 channel[] の group:branch の全件(Cs = 0.5 / Cb = 0.5 / Cb = 0.25 の境界と ±1/255)が ±1e-9 で一致", () => {
    const v = loadVectors();
    const { blendChannel } = loadBlend();
    const branches = v.channel.filter((row) => row.group === "branch");
    expect(branches.length).toBeGreaterThanOrEqual(48);
    for (const mode of ["overlay", "hard-light", "soft-light"]) expect(branches.some((r) => r.mode === mode), `branch ${mode}`).toBe(true);
    for (const row of branches) {
      expect(Math.abs(blendChannel(row.mode, row.cb, row.cs) - row.out), `${row.id}`).toBeLessThanOrEqual(1e-9);
    }
    // 境界は ≤ 側(連続なので、境界の値は両側の式で一致する)
    expect(blendChannel("overlay", 0.5, 0.3)).toBeCloseTo(0.3, 12);
    expect(blendChannel("hard-light", 0.7, 0.5)).toBeCloseTo(0.7, 12);
    expect(blendChannel("soft-light", 0.25, 1)).toBeCloseTo(0.5, 12);
  });

  it("BL-03 補足: 入力は 0〜1 に clamp される。§4.5 の代表値表と一致", () => {
    const { blendChannel } = loadBlend();
    expect(blendChannel("multiply", 2, 0.5)).toBe(0.5);
    expect(blendChannel("multiply", -1, 0.5)).toBe(0);
    expect(blendChannel("screen", 0.5, 3)).toBe(1);
    expect(blendChannel("difference", -5, 0.25)).toBe(0.25);
    const table: [number, number, number[]][] = [
      [0.25, 0.75, [0.1875, 0.8125, 0.375, 0.25, 0.75, 1, 0, 0.625, 0.375, 0.5, 0.625]],
      [0.75, 0.25, [0.1875, 0.8125, 0.625, 0.25, 0.75, 1, 0, 0.375, 0.65625, 0.5, 0.625]],
      [0.5, 0.5, [0.25, 0.75, 0.5, 0.5, 0.5, 1, 0, 0.5, 0.5, 0, 0.5]],
      [0.2, 0.4, [0.08, 0.52, 0.16, 0.2, 0.4, 1 / 3, 0, 0.16, 0.168, 0.2, 0.44]],
      [0.8, 0.6, [0.48, 0.92, 0.84, 0.6, 0.8, 1, 2 / 3, 0.84, 0.8188854381999832, 0.2, 0.44]],
    ];
    for (const [cb, cs, values] of table) {
      MODES_11.forEach((mode, i) => expect(Math.abs(blendChannel(mode, cb, cs) - values[i]!), `${mode}(${cb}, ${cs})`).toBeLessThanOrEqual(1e-12));
    }
  });

  it("BL-06 pixels[] の全件で blendOver(mode, src, backdrop, opacity) が out と ±1e-9 で一致(src と backdrop は ÷255)", () => {
    const v = loadVectors();
    const { blendOver } = loadBlend();
    for (const row of v.pixels) {
      const src = row.source.map((x) => x / 255) as unknown as Rgba;
      const backdrop = row.backdrop.map((x) => x / 255) as unknown as Rgb;
      const got = blendOver(row.mode ?? undefined, src, backdrop, row.opacity);
      expect(got, row.id).toHaveLength(3);
      got.forEach((value, i) => expect(Math.abs(value - row.out[i]!), `${row.id}[${i}] ${value} vs ${row.out[i]}`).toBeLessThanOrEqual(1e-9));
      got.forEach((value, i) => expect(Math.round(255 * value), `${row.id} bytes[${i}]`).toBe(row.bytes[i]));
    }
  });

  it("BL-06 補足: α = 0 / 1/255 / 128/255 / 1 と opacity = 0 / 0.5 / 1 を含み、αs = 0 の画素は背面のまま", () => {
    const v = loadVectors();
    const { blendOver } = loadBlend();
    const alphas = new Set(v.pixels.map((p) => p.source[3]));
    for (const a of [0, 1, 128, 255]) expect(alphas.has(a), `A=${a}`).toBe(true);
    for (const row of v.pixels.filter((p) => p.source[3] === 0 || p.opacity === 0)) {
      row.out.forEach((value, i) => expect(Math.abs(value - row.backdrop[i]! / 255), `${row.id}: αs = 0 は背面`).toBeLessThanOrEqual(1e-12));
    }
    // §4.5 の合成の例(multiply、Cb = 0.25、P = (0.375, 0.5))
    const one = blendOver("multiply", [0.375, 0.375, 0.375, 0.5], [0.25, 0.25, 0.25], 1);
    const half = blendOver("multiply", [0.375, 0.375, 0.375, 0.5], [0.25, 0.25, 0.25], 0.5);
    expect(Math.abs(one[0] - 0.21875)).toBeLessThanOrEqual(1e-12);
    expect(Math.abs(half[0] - 0.234375)).toBeLessThanOrEqual(1e-12);
    // 出力は clamp01 されて不透明な背面の中に収まる
    for (const mode of MODES_11) {
      for (const value of blendOver(mode, [1, 1, 1, 1], [1, 1, 1], 1)) expect(value).toBeGreaterThanOrEqual(0);
      for (const value of blendOver(mode, [1, 1, 1, 1], [1, 1, 1], 1)) expect(value).toBeLessThanOrEqual(1);
    }
  });

  it("BL-07 pixels[] の mode:null の全件で、mode undefined の blendOver が既存の source-over(ベクタの out)と ±1e-12 で一致", () => {
    const v = loadVectors();
    const { blendOver } = loadBlend();
    const rows = v.pixels.filter((p) => p.mode === null);
    expect(rows.length).toBeGreaterThanOrEqual(192);
    for (const row of rows) {
      const src = row.source.map((x) => x / 255) as unknown as Rgba;
      const backdrop = row.backdrop.map((x) => x / 255) as unknown as Rgb;
      const got = blendOver(undefined, src, backdrop, row.opacity);
      // layer.multi §4: out = P.rgb·o + C·(1 − P.a·o)
      const expected = [0, 1, 2].map((i) => src[i]! * row.opacity + backdrop[i]! * (1 - src[3] * row.opacity));
      got.forEach((value, i) => {
        expect(Math.abs(value - row.out[i]!), `${row.id}[${i}] ベクタ`).toBeLessThanOrEqual(1e-12);
        expect(Math.abs(value - expected[i]!), `${row.id}[${i}] layer.multi §4`).toBeLessThanOrEqual(1e-12);
      });
    }
  });

  it("BL-08 chained[] の全件で「クロマの shade → premultiply → blendOver」が out と ±1e-9 で一致(lib の computeChromaAlpha と suppressColorSpill)", () => {
    const v = loadVectors();
    const chroma = loadChromaVectors();
    const { blendOver } = loadBlend();
    const keyOf = new Map(chroma.keys.map((k) => [k.id, k.chroma]));
    const pixelOf = new Map(chroma.pixels.map((p) => [p.id, p]));
    expect(v.chained.length).toBeGreaterThanOrEqual(40);
    const alphas = new Set<string>();
    for (const row of v.chained) {
      const pixel = pixelOf.get(row.chromaPixel);
      expect(pixel, `${row.id} の chroma-v2.json pixels id`).toBeDefined();
      const key = keyOf.get(pixel!.key)!;
      const settings = { enabled: true, keyColor: hexOf(key.color), similarity: key.similarity, smoothness: key.smoothness, spillSuppression: key.spill };
      const [r, g, b] = pixel!.rgb;
      const alpha = computeChromaAlpha(r, g, b, settings);
      const despilled = suppressColorSpill(r, g, b, settings);
      alphas.add(alpha === 0 ? "zero" : alpha === 1 ? "one" : "mid");
      const src = [despilled[0] / 255 * alpha, despilled[1] / 255 * alpha, despilled[2] / 255 * alpha, alpha] as unknown as Rgba;
      const backdrop = row.backdrop.map((x) => x / 255) as unknown as Rgb;
      const got = blendOver(row.mode, src, backdrop, row.opacity);
      got.forEach((value, i) => expect(Math.abs(value - row.out[i]!), `${row.id}[${i}] ${value} vs ${row.out[i]}`).toBeLessThanOrEqual(1e-9));
    }
    expect([...alphas].sort(), "α = 0 / 中間 / 1 のすべてを含む").toStrictEqual(["mid", "one", "zero"]);
    for (const mode of ["multiply", "screen", "overlay", "difference"]) expect(v.chained.some((r) => r.mode === mode), mode).toBe(true);
    expect(new Set(v.chained.map((r) => r.opacity))).toStrictEqual(new Set([1, 0.5]));
  });
});

// ---------------------------------------------------------------------------
// builder(BL-J-01〜19)
// ---------------------------------------------------------------------------

describe("builder: blendMode の入力と wire の形 (BL-J-01〜09)", () => {
  it("BL-J-01 上位クリップの blendMode が undefined / normal / Multiply / ' multiply' / hue / 数値 / null のとき、blendMode を消したプロジェクトと JSON.stringify が一致し blend キーが無い", () => {
    const reference = json(pip());
    expect(build(pip()).version).toBe(2);
    for (const raw of [undefined, "normal", "Multiply", " multiply", "hue", 3, null, "", "multiply ", "colorDodge", true, {}, ["multiply"]]) {
      const project = pip(raw === undefined ? {} : { blendMode: raw });
      const plan = build(project);
      expect(JSON.stringify(plan), `blendMode=${JSON.stringify(raw)}`).toBe(reference);
      expectNoBlend(plan, `blendMode=${JSON.stringify(raw)}`);
      expect(plan.requires).toStrictEqual(["layer.multi"]);
    }
  });

  it("BL-J-02 上位クリップを multiply にすると、そのセグメントの blend が multiply、requires が [fx.blend, layer.multi]、version が 2", () => {
    const plan = build(pip({ blendMode: "multiply" }));
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["fx.blend", "layer.multi"]);
    expect(segsOf(plan, 1)).toHaveLength(1);
    expect(segsOf(plan, 1)[0].blend).toBe("multiply");
    expect(segsOf(plan, 1)[0]).toMatchObject({ clipId: "c2", uri: B, start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, fit: "contain", blend: "multiply" });
    expect(hasOwn(segsOf(plan, 0)[0], "blend"), "レイヤー 0 に blend は付かない").toBe(false);
    // blendMode を足しても、blend 以外の部分は変わらない
    const without = build(pip());
    expect(plan.output).toStrictEqual(without.output);
    expect(plan.audioLayers).toStrictEqual(without.audioLayers);
    expect(plan.texts).toStrictEqual(without.texts);
    expect(plan.videoLayers.map((l: { id: string }) => l.id)).toStrictEqual(["v1", "v2"]);
  });

  it("BL-J-03 normalize[] の全件で normalizeBlend(input) が expected と一致(11 個は自身、他は undefined)", () => {
    const v = loadVectors();
    const { normalizeBlend } = loadBlend();
    expect(v.normalize.length).toBeGreaterThanOrEqual(30);
    for (const row of v.normalize) {
      expect(normalizeBlend(row.input), `${row.id}: ${JSON.stringify(row.input)}`).toBe(row.expected ?? undefined);
    }
    for (const mode of MODES_11) expect(v.normalize.some((r) => r.input === mode && r.expected === mode), `normalize ${mode}`).toBe(true);
    // JSON に載らない入力
    expect(normalizeBlend(undefined)).toBeUndefined();
    expect(normalizeBlend(new String("multiply"))).toBeUndefined();
    expect(normalizeBlend(Symbol("multiply"))).toBeUndefined();
    expect(normalizeBlend(() => "multiply")).toBeUndefined();
    expect(normalizeBlend(Number.NaN)).toBeUndefined();
    expect(normalizeBlend(10n)).toBeUndefined();
    expect(normalizeBlend("multiply")).toBe("multiply");
  });

  it("BL-J-04 11 モードそれぞれで、builder が出す blend が入力と同じ文字列", () => {
    for (const mode of MODES_11) {
      const plan = build(pip({ blendMode: mode }));
      expect(segsOf(plan, 1)[0].blend, mode).toBe(mode);
      expect(plan.requires, mode).toStrictEqual(["fx.blend", "layer.multi"]);
      expect(typeof segsOf(plan, 1)[0].blend).toBe("string");
    }
  });

  it("BL-J-05 レイヤー 0 のクリップだけが blendMode を持つとき、プランは blendMode を消した場合とバイト同一(単一トラックでも、上位トラックがあっても)", () => {
    for (const mode of ["multiply", "screen", "difference", "normal", "hue"]) {
      const single = stack(vtrack("v1", [clip("c1", { blendMode: mode })]));
      expect(json(single), `単一トラック ${mode}`).toBe(json(withoutBlend(single)));
      expectNoBlend(build(single), `単一 ${mode}`);
      expect(build(single).version).toBe(1);

      const withUpper = base({ tracks: [vtrack("v1", [clip("c1", { blendMode: mode })]), vtrack("v2", [clip("c2", { sourceUri: B })])] });
      expect(json(withUpper), `上位トラックあり ${mode}`).toBe(json(withoutBlend(withUpper)));
      expectNoBlend(build(withUpper), `上位あり ${mode}`);
      expect(build(withUpper).requires).toStrictEqual(["layer.multi"]);
    }
    // レイヤー 0 の途中のクリップ(複数クリップ)も読まない
    const many = stack(vtrack("v1", [clip("c1"), clip("c1b", { sourceUri: B, timelineOffset: 4, blendMode: "multiply" })]));
    expect(json(many)).toBe(json(withoutBlend(many)));
    // レイヤー 0 に blendMode、上位にも blendMode: blend は上位だけ
    const both = base({ tracks: [vtrack("v1", [clip("c1", { blendMode: "screen" })]), vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "multiply" })])] });
    expect(segsOf(build(both), 0).some((s) => hasOwn(s, "blend"))).toBe(false);
    expect(segsOf(build(both), 1)[0].blend).toBe("multiply");
  });

  it("BL-J-06 セグメントのキー順: chroma があれば fit, chroma, blend、無ければ fit, blend。built[] の全件で JSON.stringify(plan) がベクタの文字列と一致", () => {
    const keyed = segsOf(build(pip({ blendMode: "screen", chromaKey: CHROMA_ON })), 1)[0];
    const keys = Object.keys(keyed);
    expect(keyed.chroma).toStrictEqual(CHROMA_WIRE);
    expect(keys.indexOf("chroma")).toBe(keys.indexOf("fit") + 1);
    expect(keys.indexOf("blend")).toBe(keys.indexOf("chroma") + 1);

    const plainSeg = segsOf(build(pip({ blendMode: "screen" })), 1)[0];
    const plainKeys = Object.keys(plainSeg);
    expect(plainKeys.indexOf("blend")).toBe(plainKeys.indexOf("fit") + 1);
    expect(plainKeys).toStrictEqual(["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit", "blend"]);

    // geom・keyframes・look・freeze より前
    const heavy = segsOf(build(pip({
      blendMode: "overlay", chromaKey: CHROMA_ON, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true, freezeFrameAt: 1,
      keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
    })), 1)[0];
    const names = Object.keys(heavy);
    expect(names.indexOf("blend")).toBeLessThan(names.indexOf("geom"));
    expect(names.indexOf("geom")).toBeLessThan(names.indexOf("keyframes"));
    expect(names.indexOf("keyframes")).toBeLessThan(names.indexOf("freeze"));
    expect(names.indexOf("blend")).toBe(names.indexOf("chroma") + 1);

    const v = loadVectors();
    expect(v.built.length).toBeGreaterThanOrEqual(12);
    for (const row of v.built) {
      expect(JSON.stringify(buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never)), row.id).toBe(row.json);
    }
  });

  it("BL-J-07 全 feature を使うプロジェクト(ダッキングする BED と上位ブレンド付き)で requires が 15 名の昇順", () => {
    const v = loadVectors();
    const row = v.built.find((b) => b.id === "with_all_features");
    expect(row, "ベクタに with_all_features がある").toBeDefined();
    const plan = buildRenderPlan(plain(row!.project) as unknown as RawProject, row!.settings, row!.options as never) as any;
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(E15);
    expect([...plan.requires].sort()).toStrictEqual(plan.requires);
    expect(plan.requires).toHaveLength(15);
    expect(plan.requires.indexOf("fx.blend")).toBe(3);
    // fx.blend だけを omit すると 14 名に戻る
    const omitted = buildRenderPlan(plain(row!.project) as unknown as RawProject, row!.settings, { ...row!.options, omit: ["fx.blend"] } as never) as any;
    expect(omitted.requires).toStrictEqual(E15.filter((name) => name !== "fx.blend"));
  });

  it("BL-J-08 omit:[fx.blend] で blend と fx.blend が消え、上位レイヤーと layer.multi は残る。結果は blendMode を消したプロジェクトのプランとバイト同一", () => {
    const project = pip({ blendMode: "multiply" });
    const omitted = build(project, { omit: ["fx.blend"] });
    expect(omitted.videoLayers).toHaveLength(2);
    expect(omitted.requires).toStrictEqual(["layer.multi"]);
    expectNoBlend(omitted, "omit fx.blend");
    expect(JSON.stringify(omitted)).toBe(json(withoutBlend(project)));
    expect(JSON.stringify(omitted)).toBe(json(pip()));
    // 前提: omit 無しでは blend が出る
    expect(segsOf(build(project), 1)[0].blend).toBe("multiply");
    // 他の機能との併用でも、残るのは他の機能だけ
    const withChroma = pip({ blendMode: "screen", chromaKey: CHROMA_ON });
    const omittedChroma = build(withChroma, { omit: ["fx.blend"] });
    expect(omittedChroma.requires).toStrictEqual(["fx.chroma", "layer.multi"]);
    expect(JSON.stringify(omittedChroma)).toBe(json(pip({ chromaKey: CHROMA_ON })));
  });

  it("BL-J-09 omit:[layer.multi] と omit:v2 で blend と fx.blend が消える。omit:[fx.chroma] では残る。未知名は無視", () => {
    const project = pip({ blendMode: "multiply" });
    const noLayers = build(project, { omit: ["layer.multi"] });
    expect(noLayers.videoLayers).toHaveLength(1);
    expectNoBlend(noLayers, "omit layer.multi");
    expect(noLayers.requires ?? []).toStrictEqual([]);
    expect(JSON.stringify(noLayers)).toBe(json(stack(vtrack("v1", [clip("c1")]))));

    const v2 = build(project, { omit: "v2" });
    expect(v2.videoLayers).toHaveLength(1);
    expect(v2.version).toBe(1);
    expect(v2).not.toHaveProperty("requires");
    expectNoBlend(v2, "omit v2");

    const keyed = pip({ blendMode: "screen", chromaKey: CHROMA_ON });
    const noChroma = build(keyed, { omit: ["fx.chroma"] });
    expect(noChroma.requires).toStrictEqual(["fx.blend", "layer.multi"]);
    expect(segsOf(noChroma, 1)[0].blend).toBe("screen");
    expect(segsOf(noChroma, 1)[0]).not.toHaveProperty("chroma");

    for (const feature of ["geom.crop", "key.opacity", "look.lut33", "time.freeze", "trans.fade"]) {
      expect(segsOf(build(project, { omit: [feature] }), 1)[0].blend, `omit ${feature} では blend が残る`).toBe("multiply");
    }
    expect(json(project, { omit: ["not.a.feature"] })).toBe(json(project));
    expect(json(project, { omit: [] })).toBe(json(project));
  });
});

describe("builder: 時間・速度・調整レイヤーとの相互作用 (BL-J-10〜15)", () => {
  it("BL-J-10 speedRamp の上位クリップで全 piece が同じ blend を持つ", () => {
    const plan = build(pip({ speedRamp: LIN, blendMode: "overlay" }));
    const pieces = segsOf(plan, 1);
    expect(pieces.length, "前提: ランプは複数の定速 piece に分かれる").toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.blend, `[${piece.start}, ${piece.end})`).toBe("overlay");
      const names = Object.keys(piece);
      expect(names.indexOf("blend")).toBe(names.indexOf("fit") + 1);
    }
    expect(plan.requires).toStrictEqual(["fx.blend", "layer.multi"]);
    // chroma と併用: fit, chroma, blend の順が全 piece で保たれる
    const keyed = segsOf(build(pip({ speedRamp: LIN, blendMode: "overlay", chromaKey: CHROMA_ON })), 1);
    for (const piece of keyed) {
      const names = Object.keys(piece);
      expect(names.indexOf("chroma")).toBe(names.indexOf("fit") + 1);
      expect(names.indexOf("blend")).toBe(names.indexOf("chroma") + 1);
    }
    // 同じクリップを最初のトラックにしたプランの piece 列(blend を除く)と一致する
    const asFirst = build(stack(vtrack("v2", [clip("c2", { sourceUri: B, speedRamp: LIN })])));
    const stripped = pieces.map((p) => {
      const copy = { ...p };
      delete copy.blend;
      return copy;
    });
    expect(JSON.stringify(stripped)).toBe(JSON.stringify(segsOf(asFirst, 0)));
  });

  it("BL-J-11 freeze: 通常クリップの freeze 付きセグメントと、ramp の still() セグメントが blend を持つ", () => {
    const frozen = build(pip({ freezeFrameAt: 1, blendMode: "soft-light" }));
    const one = segsOf(frozen, 1);
    expect(one).toHaveLength(1);
    expect(one[0].freeze).toStrictEqual({ at: 1 });
    expect(one[0].blend).toBe("soft-light");
    expect(frozen.requires).toStrictEqual(["fx.blend", "layer.multi", "time.freeze"]);
    const names = Object.keys(one[0]);
    expect(names.indexOf("blend")).toBeLessThan(names.indexOf("freeze"));

    const ramped = build(pip({ speedRamp: LIN, freezeFrameAt: 1.5, blendMode: "hard-light" }));
    const upper = segsOf(ramped, 1);
    const holding = upper.filter((s) => hasOwn(s, "freeze"));
    expect(holding.length, "ランプ + freeze: 保持する piece と still").toBeGreaterThanOrEqual(2);
    const still = upper.at(-1);
    expect(still.speed, "最後は静止形(still)").toBe(1);
    expect(hasOwn(still, "freeze")).toBe(true);
    expect(still.blend, "still() も blend を持つ").toBe("hard-light");
    for (const s of upper) expect(s.blend, `[${s.start}, ${s.end})`).toBe("hard-light");
    expect(ramped.requires).toStrictEqual(["fx.blend", "layer.multi", "time.freeze"]);
  });

  it("BL-J-12 reverse が解決されたセグメント(派生 URI)が blend を持つ。未解決時の DERIVED_MISSING は BASE と同じ", () => {
    const calls: unknown[] = [];
    const resolver = (request: { uri: string; inUs: number; outUs: number }) => {
      calls.push(request);
      return DERIVED;
    };
    const plan = build(pip({ isReversed: true, blendMode: "multiply" }), { derived: resolver });
    const upper = segsOf(plan, 1)[0];
    expect(upper.uri).toBe(DERIVED);
    expect(upper.blend).toBe("multiply");
    expect(plan.requires).toStrictEqual(["fx.blend", "layer.multi"]);
    expect(calls).toStrictEqual([{ uri: B, inUs: 0, outUs: 4_000_000 }]);

    // 未解決: blendMode の有無で PlanError の中身が変わらない
    const withBlend = thrown(() => build(pip({ isReversed: true, blendMode: "multiply" })));
    const without = thrown(() => build(pip({ isReversed: true })));
    expect(withBlend).toBeInstanceOf(PlanError);
    expect(withBlend.code).toBe("DERIVED_MISSING");
    expect(without.code).toBe("DERIVED_MISSING");
    expect(withBlend.missing).toStrictEqual(without.missing);
    expect(withBlend.missing).toStrictEqual([{ uri: B, inUs: 0, outUs: 4_000_000 }]);
    const unresolved = thrown(() => build(pip({ isReversed: true, blendMode: "multiply" }), { derived: () => undefined }));
    expect(unresolved.code).toBe("DERIVED_MISSING");
  });

  it("BL-J-13 調整レイヤーの境界がクリップ内にあるとき、全 run が blend を持ち、キー順が保たれる", () => {
    const plan = build(pip({ blendMode: "multiply" }, { adjustmentLayers: [warm("w", 1, 3)] }));
    expect(plan.requires).toStrictEqual(["fx.blend", "layer.multi", "look.lut33"]);
    const runs = segsOf(plan, 1);
    expect(runs).toHaveLength(3);
    expect(runs.map((s) => hasOwn(s, "look"))).toStrictEqual([false, true, false]);
    for (const run of runs) {
      expect(run.blend).toBe("multiply");
      const names = Object.keys(run);
      expect(names.indexOf("blend")).toBe(names.indexOf("fit") + 1);
      if (hasOwn(run, "look")) expect(names.indexOf("blend")).toBeLessThan(names.indexOf("look"));
    }
    // レイヤー 0 の run には blend が無い
    for (const run of segsOf(plan, 0)) expect(hasOwn(run, "blend")).toBe(false);
    // chroma と併用でも fit, chroma, blend, look
    const keyed = segsOf(build(pip({ blendMode: "multiply", chromaKey: CHROMA_ON }, { adjustmentLayers: [warm("w", 1, 3)] })), 1);
    for (const run of keyed) {
      const names = Object.keys(run);
      expect(names.indexOf("blend")).toBe(names.indexOf("chroma") + 1);
    }
  });

  it("BL-J-14 同じ上位トラックの 2 クリップが別々の mode を持つと、セグメントごとに別の blend が出る。片方が normal なら、そのセグメントだけキーが無い", () => {
    const two = (first: unknown, second: unknown) => build(stack(
      vtrack("v1", [clip("c1", { duration: 4, trimEnd: 4 })]),
      vtrack("v2", [
        clip("d1", { sourceUri: B, duration: 2, trimEnd: 2, ...(first === undefined ? {} : { blendMode: first }) }),
        clip("d2", { sourceUri: C, duration: 2, trimEnd: 2, timelineOffset: 2, ...(second === undefined ? {} : { blendMode: second }) }),
      ]),
    ));
    const mixed = two("multiply", "screen");
    expect(segsOf(mixed, 1).map((s) => s.blend)).toStrictEqual(["multiply", "screen"]);
    expect(mixed.requires).toStrictEqual(["fx.blend", "layer.multi"]);

    const firstNormal = two("normal", "screen");
    expect(hasOwn(segsOf(firstNormal, 1)[0], "blend")).toBe(false);
    expect(segsOf(firstNormal, 1)[1].blend).toBe("screen");
    const secondNormal = two("multiply", undefined);
    expect(segsOf(secondNormal, 1)[0].blend).toBe("multiply");
    expect(hasOwn(segsOf(secondNormal, 1)[1], "blend")).toBe(false);
    expect(secondNormal.requires).toStrictEqual(["fx.blend", "layer.multi"]);
    // 両方 normal / 未設定: fx.blend も出ない
    const none = two("normal", undefined);
    expectNoBlend(none, "両方 normal");
    expect(none.requires).toStrictEqual(["layer.multi"]);
  });

  it("BL-J-15 3 本の上位トラックで、レイヤー 1〜3 がそれぞれ自分のクリップの mode を持つ", () => {
    const plan = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "multiply" })]),
      vtrack("v3", [clip("c3", { sourceUri: C, blendMode: "color-dodge" })]),
      vtrack("v4", [clip("c4", { sourceUri: D, blendMode: "exclusion" })]),
    ));
    expect(plan.videoLayers).toHaveLength(4);
    expect(plan.requires).toStrictEqual(["fx.blend", "layer.multi"]);
    expect(hasOwn(segsOf(plan, 0)[0], "blend")).toBe(false);
    expect(segsOf(plan, 1)[0].blend).toBe("multiply");
    expect(segsOf(plan, 2)[0].blend).toBe("color-dodge");
    expect(segsOf(plan, 3)[0].blend).toBe("exclusion");
    // 途中のレイヤーだけ normal
    const gap = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "normal" })]),
      vtrack("v3", [clip("c3", { sourceUri: C, blendMode: "darken" })]),
    ));
    expect(hasOwn(segsOf(gap, 1)[0], "blend")).toBe(false);
    expect(segsOf(gap, 2)[0].blend).toBe("darken");
  });
});

describe("builder: 出ないクリップ・hidden・音声・上限 (BL-J-16〜19)", () => {
  it("BL-J-16 隠れて出ないクリップ(先行クリップに完全に覆われる、またはレイヤー 0 の終端以降に始まる)だけが blendMode を持つとき、requires に fx.blend が無い", () => {
    // (a) 先行クリップ d1(0〜4)に完全に覆われる d2(1〜3)
    const covered = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("d1", { sourceUri: B }), clip("d2", { sourceUri: C, duration: 2, trimEnd: 2, timelineOffset: 1, blendMode: "multiply" })]),
    ));
    expect(segsOf(covered, 1).map((s) => s.clipId)).toStrictEqual(["d1"]);
    expectNoBlend(covered, "覆われるクリップ");
    expect(covered.requires).toStrictEqual(["layer.multi"]);
    // (b) レイヤー 0 の終端(4)以降に始まるクリップ
    for (const offset of [4, 4.5, 10]) {
      const late = build(pip({ blendMode: "multiply", timelineOffset: offset }));
      expect(late.videoLayers, `offset ${offset}`).toHaveLength(1);
      expectNoBlend(late, `offset ${offset}`);
      expect(JSON.stringify(late)).toBe(json(stack(vtrack("v1", [clip("c1")]))));
    }
    // (c) 同じトラックに出るクリップ(blend なし)と出ないクリップ(blend あり)
    const mixed = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("d1", { sourceUri: B, duration: 2, trimEnd: 2 }), clip("d2", { sourceUri: C, timelineOffset: 6, blendMode: "screen" })]),
    ));
    expect(segsOf(mixed, 1).map((s) => s.clipId)).toStrictEqual(["d1"]);
    expectNoBlend(mixed, "終端以降のクリップ");
    expect(mixed.requires).toStrictEqual(["layer.multi"]);
    // 対照: 出るクリップが blendMode を持てば fx.blend が要る
    expect(build(pip({ blendMode: "screen", timelineOffset: 3.999 })).requires).toStrictEqual(["fx.blend", "layer.multi"]);
  });

  it("BL-J-17 hidden トラックの blendMode は出力に現れない。tracks の無いレガシープロジェクトは blend を出さない", () => {
    const hiddenTop = stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "multiply" })], { isHidden: true }));
    expect(json(hiddenTop)).toBe(json(stack(vtrack("v1", [clip("c1")]))));
    expectNoBlend(build(hiddenTop), "hidden 上位");
    const hiddenMiddle = stack(
      vtrack("v1", [clip("c1")]),
      vtrack("vh", [clip("c2", { sourceUri: B, blendMode: "multiply" })], { isHidden: true }),
      vtrack("v3", [clip("c3", { sourceUri: C })]),
    );
    const plan = build(hiddenMiddle);
    expect(plan.videoLayers.map((l: { id: string }) => l.id)).toStrictEqual(["v1", "v3"]);
    expectNoBlend(plan, "hidden 中間");
    expect(plan.requires).toStrictEqual(["layer.multi"]);
    // レガシー(tracks が空、または無い)
    const legacy = base({ tracks: [] });
    expectNoBlend(build(legacy), "レガシー");
    expect(build(legacy).version).toBe(1);
    const noTracks = { ...base() } as Obj;
    delete noTracks.tracks;
    expectNoBlend(build(noTracks), "tracks 無し");
    expect(JSON.stringify(build(noTracks))).toBe(JSON.stringify(build(legacy)));
  });

  it("BL-J-18 どの audio セグメントにも blend が無い(上位トラックのクリップ音声の AudioLayer を含む)", () => {
    const project = base({
      tracks: [
        vtrack("v1", [clip("c1", { blendMode: "multiply" })]),
        vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "screen", audioEq: { lowDb: -4, midDb: 4, highDb: 2 }, audioFadeIn: 1, audioFadeOut: 1 })], { volume: 0.5 }),
        vtrack("v3", [clip("c3", { sourceUri: C, blendMode: "overlay", speedRamp: LIN })]),
      ],
    });
    const plan = build(project);
    expect(plan.requires).toContain("fx.blend");
    expect(plan.audioLayers.length).toBeGreaterThanOrEqual(3);
    const kinds = new Set(plan.audioLayers.map((l: { kind: string }) => l.kind));
    expect(kinds.has("clip")).toBe(true);
    for (const layer of plan.audioLayers as { id: string; segments: Obj[] }[]) {
      expect(layer.segments.length, layer.id).toBeGreaterThan(0);
      for (const s of layer.segments) expect(hasOwn(s, "blend"), `${layer.id}`).toBe(false);
    }
    expect(JSON.stringify(plan.audioLayers)).not.toContain("blend");
    // 音声は blendMode の有無で変わらない
    expect(JSON.stringify(plan.audioLayers)).toBe(JSON.stringify(build(withoutBlend(project)).audioLayers));
  });

  it("BL-J-19 LAYER_LIMIT は BASE と同じ条件で投げられる(blendMode の有無で変わらない)", () => {
    const calls: unknown[] = [];
    const resolver = (request: unknown) => {
      calls.push(request);
      return DERIVED;
    };
    const five = (modeOf: (i: number) => Obj, fifth: Obj = clip("c5", { sourceUri: "file:///m5.mp4", ...modeOf(5) })) => stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, isReversed: true, ...modeOf(2) })]),
      vtrack("v3", [clip("c3", { sourceUri: C, ...modeOf(3) })]),
      vtrack("v4", [clip("c4", { sourceUri: "file:///m4.mp4", ...modeOf(4) })]),
      vtrack("v5", [fifth]),
    );
    const blended = (i: number): Obj => ({ blendMode: MODES_11[i]! });
    const plainOf = (): Obj => ({});
    for (const modeOf of [plainOf, blended]) {
      const error = thrown(() => build(five(modeOf), { derived: resolver as never }));
      expect(error).toBeInstanceOf(PlanError);
      expect(error.code).toBe("LAYER_LIMIT");
    }
    expect(calls, "LAYER_LIMIT は derived を呼ぶ前に出る").toHaveLength(0);
    // 5 本目が durationSec 以降だけなら、レイヤーにならず 4 レイヤーで成功(blendMode の有無によらない)
    for (const modeOf of [plainOf, blended]) {
      const ok = build(five(modeOf, clip("c5", { sourceUri: "file:///m5.mp4", timelineOffset: 4, ...modeOf(5) })), { derived: resolver as never });
      expect(ok.videoLayers).toHaveLength(4);
    }
    // ちょうど 4 本は成功し、blend は 3 レイヤーに付く
    const four = build(stack(
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "multiply" })]),
      vtrack("v3", [clip("c3", { sourceUri: C, blendMode: "screen" })]),
      vtrack("v4", [clip("c4", { sourceUri: D, blendMode: "overlay" })]),
    ));
    expect(four.videoLayers).toHaveLength(4);
    expect([1, 2, 3].map((i) => segsOf(four, i)[0].blend)).toStrictEqual(["multiply", "screen", "overlay"]);
  });
});

// ---------------------------------------------------------------------------
// 公開 API と不変性
// ---------------------------------------------------------------------------

describe("公開 API (BL-J-90)", () => {
  it("BL-J-90 blend.ts の公開物を render-plan の index が再 export する", () => {
    const blend = loadBlend();
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    expect(index.BLEND_FEATURE).toBe(blend.BLEND_FEATURE);
    expect(index.BLEND_MODES).toBe(blend.BLEND_MODES);
    expect(index.normalizeBlend).toBe(blend.normalizeBlend);
    expect(index.blendChannel).toBe(blend.blendChannel);
    expect(index.blendOver).toBe(blend.blendOver);
    expect(blend.BLEND_FEATURE).toBe("fx.blend");
  });

  it("BL-J-91 builder は入力を変更せず、同じ入力から同じ JSON を作る", () => {
    const frozen = deepFreeze(pip({ blendMode: "overlay", chromaKey: CHROMA_ON, speedRamp: LIN, freezeFrameAt: 1.5 }, { adjustmentLayers: [warm("w", 1, 3)] }));
    const first = JSON.stringify(build(frozen));
    const second = JSON.stringify(build(frozen));
    expect(second).toBe(first);
    expect(first).toContain('"blend":"overlay"');
    const copy = deepFreeze(plain(pip({ blendMode: "screen" })));
    expect(() => build(copy)).not.toThrow();
    // 非リテラルの blendMode の値でも、プロジェクトは変更されない
    const odd = deepFreeze(plain(pip({ blendMode: "Multiply" })));
    expect(() => build(odd)).not.toThrow();
  });
});
