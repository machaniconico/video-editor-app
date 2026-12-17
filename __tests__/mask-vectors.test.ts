/// <reference types="vite/client" />
/**
 * fx.mask(クリップマスクのネイティブ MP4 書き出し)R3 受け入れテスト(凍結対象): 参照実装と共有ベクタの一致。
 * 正本は SPEC `.omc/plans/render-plan-v2-mask-spec.md` §4・§9.1・§10.1(MK-01・02・04〜10 の JS 分)・§11。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/mask.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ mask-v2.json は scripts/gen-mask-vectors.mjs が生成する(式は SPEC §4 から独立に転記したもの)。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeChromaAlpha, suppressColorSpill } from "../lib/chroma-key";
import { blendOver } from "../lib/render-plan/blend";

interface Wire {
  shape: string;
  x: number;
  y: number;
  width: number;
  height: number;
  feather: number;
  inverted: boolean;
}
type Rgb = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];
type Mode = Parameters<typeof blendOver>[0];

interface MaskModule {
  MAX_SEGMENT_MASKS: number;
  MASK_SHAPES: readonly string[];
  maskCoverage(mask: Wire, u: number, v: number): number;
  masksAlpha(masks: readonly Wire[], u: number, v: number): number;
}

const MODULE_PATH = "../lib/render-plan/mask.ts";
const maskModules = import.meta.glob<Partial<MaskModule>>("../lib/render-plan/mask.ts", { eager: true });

function loadMask(): MaskModule {
  const mod = maskModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/mask.ts がありません").toBeDefined();
  expect(typeof mod?.maskCoverage, "mask.ts は関数 maskCoverage を export すること").toBe("function");
  expect(typeof mod?.masksAlpha, "mask.ts は関数 masksAlpha を export すること").toBe("function");
  return mod as MaskModule;
}

interface CoverageRow { id: string; group: string; mask: Wire; u: number; v: number; out: number }
interface CombinedRow { id: string; masks: Wire[]; u: number; v: number; out: number }
interface RasterRow { id: string; group: string; canvas: number[]; rect: number[]; masks: Wire[]; alpha: number[] }
interface PixelRow {
  id: string; masks: Wire[]; u: number; v: number; m: number; mode: string | null; backdrop: number[]; source: number[]; opacity: number; out: number[];
}
interface ChainedRow { id: string; chromaPixel: string; masks: Wire[]; u: number; v: number; mode: string | null; backdrop: number[]; opacity: number; out: number[] }
interface Vectors {
  schema: number;
  capabilities: string[];
  shapes: string[];
  limits: { maxMasks: number; featherMax: number };
  coverage: CoverageRow[];
  combined: CombinedRow[];
  raster: RasterRow[];
  pixels: PixelRow[];
  chained: ChainedRow[];
}
interface ChromaVectors {
  keys: { id: string; chroma: { color: number[]; similarity: number; smoothness: number; spill: number } }[];
  pixels: { id: string; key: string; rgb: number[] }[];
}

const E16 = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "fx.mask", "geom.crop", "geom.flip", "key.opacity", "key.transform",
  "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];

function readJson<T>(name: string): T {
  const path = join(process.cwd(), "modules/native-export/test-vectors", name);
  expect(existsSync(path), `共有ベクタ ${name} がありません`).toBe(true);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
const loadVectors = () => readJson<Vectors>("mask-v2.json");

const near = (got: number, want: number, tol: number, label: string) =>
  expect(Math.abs(got - want), `${label}: ${got} vs ${want}`).toBeLessThanOrEqual(tol);
const modeOf = (mode: string | null) => (mode === null ? undefined : mode) as Mode;
const scaled = (source: readonly number[], m: number) => source.map((c) => (c / 255) * m) as unknown as Rgba;
const unit = (rgb: readonly number[]) => rgb.map((c) => c / 255) as unknown as Rgb;

describe("fx.mask 共有ベクタ (MK-01・02・04〜10)", () => {
  it("MK-01 capabilities は 16 名・昇順で、fx.mask は index 5・fx.chroma は 4・geom.crop は 6", () => {
    const v = loadVectors();
    expect(v.schema).toBe(1);
    expect(v.capabilities).toStrictEqual([...E16, "fx.blur", "fx.mask.poly", "key.mask"].sort());
    expect(v.capabilities).toHaveLength(19);
    expect([...v.capabilities].sort()).toStrictEqual(v.capabilities);
    expect(v.capabilities[5]).toBe("fx.chroma");
    expect(v.capabilities[6]).toBe("fx.mask");
    expect(v.capabilities[8]).toBe("geom.crop");
  });

  it("MK-02 shapes[] と limits.maxMasks が MASK_SHAPES と MAX_SEGMENT_MASKS に一致する", () => {
    const v = loadVectors();
    const mod = loadMask();
    expect(v.shapes).toStrictEqual(["rectangle", "ellipse"]);
    expect([...mod.MASK_SHAPES]).toStrictEqual(v.shapes);
    expect(v.limits.maxMasks).toBe(8);
    expect(mod.MAX_SEGMENT_MASKS).toBe(v.limits.maxMasks);
  });

  it("MK-04 coverage[] の全件で m(u, v) が out と ±1e-9 で一致", () => {
    const v = loadVectors();
    const { maskCoverage } = loadMask();
    expect(v.coverage.length).toBeGreaterThanOrEqual(900);
    expect(new Set(v.coverage.map((r) => r.group))).toStrictEqual(new Set(["grid", "exact", "ramp", "degenerate"]));
    for (const row of v.coverage) near(maskCoverage(row.mask, row.u, row.v), row.out, 1e-9, row.id);
  });

  it("MK-05 group exact の全件が厳密一致", () => {
    const v = loadVectors();
    const { maskCoverage } = loadMask();
    const exact = v.coverage.filter((r) => r.group === "exact");
    expect(exact.length).toBeGreaterThanOrEqual(100);
    expect(new Set(exact.map((r) => r.out))).toStrictEqual(new Set([0, 1]));
    for (const row of exact) expect(maskCoverage(row.mask, row.u, row.v) === row.out, row.id).toBe(true);
  });

  it("MK-06 combined[] が ±1e-9 で一致し、空リストは 1、並べ替えは ±1e-12 で一致", () => {
    const v = loadVectors();
    const { masksAlpha } = loadMask();
    expect(v.combined.length).toBeGreaterThanOrEqual(60);
    const groups = new Map<string, number[]>();
    let empties = 0;
    for (const row of v.combined) {
      const got = masksAlpha(row.masks, row.u, row.v);
      near(got, row.out, 1e-9, row.id);
      if (row.masks.length === 0) {
        empties += 1;
        expect(got, row.id).toBe(1);
        continue;
      }
      const key = `${row.masks.map((m) => JSON.stringify(m)).sort().join("|")}@${row.u},${row.v}`;
      groups.set(key, [...(groups.get(key) ?? []), got]);
    }
    expect(empties).toBeGreaterThanOrEqual(1);
    const permuted = [...groups.values()].filter((values) => values.length >= 2);
    expect(permuted.length, "並べ替えの組がある").toBeGreaterThanOrEqual(10);
    for (const values of permuted) for (const value of values) near(value, values[0]!, 1e-12, "並べ替え");
  });

  it("MK-07 raster[] の全画素で M((i + 0.5) / w, (j + 0.5) / h) が alpha[j·w + i] と ±1e-9 で一致(行 0 が上端)", () => {
    const v = loadVectors();
    const { masksAlpha } = loadMask();
    expect(v.raster.length).toBeGreaterThanOrEqual(8);
    for (const row of v.raster) {
      const [, , w, h] = row.rect as [number, number, number, number];
      expect(row.alpha, row.id).toHaveLength(w * h);
      for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++) near(masksAlpha(row.masks, (i + 0.5) / w, (j + 0.5) / h), row.alpha[j * w + i]!, 1e-9, `${row.id} (${i}, ${j})`);
      }
    }
  });

  it("MK-08 pixels[] の全件で over(mode, source·M, backdrop, opacity) が out と ±1e-9 で一致", () => {
    const v = loadVectors();
    const { masksAlpha } = loadMask();
    expect(v.pixels.length).toBeGreaterThanOrEqual(300);
    for (const row of v.pixels) {
      const m = masksAlpha(row.masks, row.u, row.v);
      near(m, row.m, 1e-9, `${row.id} M`);
      const got = blendOver(modeOf(row.mode), scaled(row.source, m), unit(row.backdrop), row.opacity);
      got.forEach((value, i) => near(value, row.out[i]!, 1e-9, `${row.id}[${i}]`));
    }
    expect(v.pixels.some((r) => r.mode === null)).toBe(true);
    for (const mode of ["multiply", "screen", "overlay", "difference"]) expect(v.pixels.some((r) => r.mode === mode), mode).toBe(true);
  });

  it("MK-09 M = 1 はマスク無しと、M = 0 は背面と ±1e-12 で一致", () => {
    const v = loadVectors();
    const { masksAlpha } = loadMask();
    const ones = v.pixels.filter((r) => r.m === 1);
    const zeros = v.pixels.filter((r) => r.m === 0);
    expect(ones.length).toBeGreaterThanOrEqual(50);
    expect(zeros.length).toBeGreaterThanOrEqual(50);
    for (const row of ones) {
      const m = masksAlpha(row.masks, row.u, row.v);
      const masked = blendOver(modeOf(row.mode), scaled(row.source, m), unit(row.backdrop), row.opacity);
      const unmasked = blendOver(modeOf(row.mode), scaled(row.source, 1), unit(row.backdrop), row.opacity);
      masked.forEach((value, i) => near(value, unmasked[i]!, 1e-12, `${row.id}[${i}]`));
    }
    for (const row of zeros) {
      const m = masksAlpha(row.masks, row.u, row.v);
      const masked = blendOver(modeOf(row.mode), scaled(row.source, m), unit(row.backdrop), row.opacity);
      masked.forEach((value, i) => near(value, row.backdrop[i]! / 255, 1e-12, `${row.id}[${i}]`));
    }
  });

  it("MK-10 chained[] の「クロマ → premultiply → M → over」が out と ±1e-9 で一致", () => {
    const v = loadVectors();
    const chroma = readJson<ChromaVectors>("chroma-v2.json");
    const { masksAlpha } = loadMask();
    expect(v.chained.length).toBeGreaterThanOrEqual(24);
    const keyOf = new Map(chroma.keys.map((k) => [k.id, k.chroma]));
    const pixelOf = new Map(chroma.pixels.map((p) => [p.id, p]));
    const hex = (color: number[]) => `#${color.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    for (const row of v.chained) {
      const pixel = pixelOf.get(row.chromaPixel);
      expect(pixel, `${row.id} の chroma-v2.json pixels id`).toBeDefined();
      const key = keyOf.get(pixel!.key)!;
      const settings = { enabled: true, keyColor: hex(key.color), similarity: key.similarity, smoothness: key.smoothness, spillSuppression: key.spill };
      const [r, g, b] = pixel!.rgb as [number, number, number];
      const alpha = computeChromaAlpha(r, g, b, settings);
      const despilled = suppressColorSpill(r, g, b, settings);
      const m = masksAlpha(row.masks, row.u, row.v);
      const src = [...despilled.map((c) => (c / 255) * alpha), alpha].map((c) => c * m) as unknown as Rgba;
      const got = blendOver(modeOf(row.mode), src, unit(row.backdrop), row.opacity);
      got.forEach((value, i) => near(value, row.out[i]!, 1e-9, `${row.id}[${i}]`));
    }
  });
});
