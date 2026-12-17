/// <reference types="vite/client" />
/**
 * fx.blur(ガウスぼかし・モザイク)R3 受け入れテスト(凍結対象): BL-J-01〜18。
 * 正本は R3 / S6 の SPEC `fx.blur`(§2・§3・§5・§6・§7・§8.1)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 未実装の lib/render-plan/blur は実行時 import で読み、各テストが expect で失敗する(収集は落ちない)。
 * 共有ベクタ blur-v1.json は scripts/gen-blur-vectors.mjs が生成する(SPEC から独立に転記したもの)。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";
import * as maskModule from "../lib/render-plan/mask";

// ---------------------------------------------------------------------------
// SPEC §2.1・§5.2 の公開型(型の witness)
// ---------------------------------------------------------------------------

type RGBA = [number, number, number, number];
interface SegmentBlur { mode: "gaussian" | "mosaic"; intensity: number; target?: "clip" | "mask" }
type Sampler = (x: number, y: number) => RGBA;
interface BlurModule {
  BLUR_FEATURE: "fx.blur";
  BLUR_MODES: readonly string[];
  BLUR_TARGETS: readonly string[];
  GAUSS_TAPS: readonly number[];
  GAUSS_DENOMINATOR: number;
  GAUSS_STEP_DIVISOR: number;
  MOSAIC_BLOCK_DIVISOR: number;
  MOSAIC_MIN_BLOCK: number;
  normalizeBlur(raw: unknown, hasMasks: boolean): SegmentBlur | undefined;
  isBlurRegion(raw: unknown): boolean;
  gaussianStepPx(intensity: number, width: number, height: number): number;
  mosaicBlockPx(intensity: number, width: number, height: number): number;
  mosaicSamplePoint(x: number, y: number, block: number, width: number, height: number): [number, number];
  gaussianAt(sample: Sampler, x: number, y: number, step: number, width: number, height: number): RGBA;
  mosaicAt(sample: Sampler, x: number, y: number, block: number, width: number, height: number): RGBA;
  blurMix(original: RGBA, fx: RGBA, m: number): RGBA;
  blurSegmentPixel(
    sample: Sampler, blur: SegmentBlur, masks: readonly unknown[] | undefined,
    x: number, y: number, t: number, width: number, height: number,
  ): RGBA;
  bilinearSampler(rgba8: ArrayLike<number>, width: number, height: number): Sampler;
}

const CONSTANTS = [
  "BLUR_FEATURE", "BLUR_MODES", "BLUR_TARGETS", "GAUSS_TAPS", "GAUSS_DENOMINATOR", "GAUSS_STEP_DIVISOR",
  "MOSAIC_BLOCK_DIVISOR", "MOSAIC_MIN_BLOCK",
] as const;
const FUNCTIONS = [
  "normalizeBlur", "isBlurRegion", "gaussianStepPx", "mosaicBlockPx", "mosaicSamplePoint", "gaussianAt", "mosaicAt", "blurMix",
  "blurSegmentPixel", "bilinearSampler",
] as const;

const BLUR_MODULE_PATH = "../lib/render-plan/blur";
async function loadBlur(): Promise<BlurModule> {
  let mod: Partial<BlurModule> = {};
  try {
    mod = (await import(/* @vite-ignore */ BLUR_MODULE_PATH)) as Partial<BlurModule>;
  } catch (error) {
    expect.fail(`lib/render-plan/blur.ts を読み込めません: ${String(error)}`);
  }
  expect(mod.BLUR_FEATURE, "blur.ts は定数 BLUR_FEATURE を export すること").toBe("fx.blur");
  for (const name of FUNCTIONS) expect(typeof mod[name], `blur.ts は関数 ${name} を export すること`).toBe("function");
  return mod as BlurModule;
}

// ---------------------------------------------------------------------------
// 共有ベクタ
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type BuildOpts = { omit?: readonly string[] | "v2" };
interface PlanRow { id: string; plan: string }
interface Vectors {
  version: number;
  feature: string;
  capabilities: string[];
  constants: Record<string, unknown>;
  scalars: { id: string; mode: "gaussian" | "mosaic"; intensity: number; width: number; height: number; expected: number }[];
  points: { id: string; x: number; y: number; block: number; width: number; height: number; expected: [number, number] }[];
  kernel: {
    id: string; pattern: string; width: number; height: number; mode: "gaussian" | "mosaic"; intensity: number;
    x: number; y: number; expected: RGBA;
  }[];
  mix: { id: string; original: RGBA; fx: RGBA; m: number; expected: RGBA }[];
  pixel: {
    id: string; pattern: string; width: number; height: number; blur: SegmentBlur; masks: unknown[]; t: number;
    x: number; y: number; expected: RGBA;
  }[];
  normalize: { id: string; raw: unknown; hasMasks: boolean; expected: SegmentBlur | null }[];
  valid: (PlanRow & { layer: number; segment: number })[];
  invalid: (PlanRow & { code: string })[];
  built: { id: string; project: Obj; omit: string[]; planJson: string }[];
  raster: {
    id: string; pattern: string; width: number; height: number; blur: SegmentBlur; masks: unknown[]; t: number;
    tolerance: number; probes: { x: number; y: number; rgba: RGBA }[];
  }[];
}

const vectorPath = (name: string) => join(process.cwd(), "modules/native-export/test-vectors", name);
function loadVectors(): Vectors {
  const path = vectorPath("blur-v1.json");
  expect(existsSync(path), "共有ベクタ blur-v1.json がありません").toBe(true);
  return JSON.parse(readFileSync(path, "utf8"));
}

/** §7 のテストパターン(premultiplied byte) */
function patternBytes(name: string, width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let rgba = [200, 100, 50, 255];
      if (name !== "P_FLAT") {
        const rgb = [(37 * x + 11 * y) % 256, (5 * x + 59 * y) % 256, (x * y + 3 * x + 7 * y) % 256];
        const a = name === "P_ALPHA" ? [255, 128, 0][(Math.floor(x / 8) + Math.floor(y / 8)) % 3]! : 255;
        rgba = [...rgb.map((c) => Math.floor((c * a) / 255 + 0.5)), a];
      }
      data.set(rgba, (y * width + x) * 4);
    }
  }
  return data;
}
const toByte = (v: number) => Math.min(255, Math.max(0, Math.floor(v * 255 + 0.5)));

/** {"$number": "NaN"} などを戻す */
function decodeNumbers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeNumbers);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 1 && entries[0]![0] === "$number") return Number(entries[0]![1]);
    return Object.fromEntries(entries.map(([k, v]) => [k, decodeNumbers(v)]));
  }
  return value;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const NINETEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip",
  "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade",
  "trans.motion",
];
/** fx.blur を持たない旧ネイティブ */
const EIGHTEEN = NINETEEN.filter((name) => name !== "fx.blur");
const TONE = "file:///tone.mp4";
const URI_B = "file:///b.mp4";
const URI_C = "file:///c.mp4";
const LIN = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
const CROP = { top: 10, right: 10, bottom: 10, left: 10 };
const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

const mask = (o: Obj = {}, id = "mask_1"): Obj => ({
  id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o,
});
const custom = (n = 3, id = "poly_1"): Obj => ({
  id, shape: "custom", inverted: false, feather: 10, x: 0, y: 0, width: 100, height: 100,
  points: Array.from({ length: n }, (_, i) => {
    const a = (2 * Math.PI * i) / n;
    return { x: Math.round((50 + 40 * Math.cos(a)) * 100) / 100, y: Math.round((50 + 40 * Math.sin(a)) * 100) / 100 };
  }),
});
const blurOf = (mode = "gaussian", intensity = 50, target = "clip"): Obj => ({ mode, intensity, target });
const region = (mode = "gaussian", intensity = 50): Obj => blurOf(mode, intensity, "mask");

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});
const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: TONE, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const vtrack = (id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type: "video", label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, ...o,
});
const stack = (...tracks: Obj[]): Obj => base({ tracks });
const solo = (o: Obj = {}): Obj => stack(vtrack("v1", [clip("c1", o)]));
const pip = (over: Obj = {}, under: Obj = {}): Obj =>
  stack(vtrack("v1", [clip("c1", under)]), vtrack("v2", [clip("c2", { sourceUri: URI_B, ...over })]));
const warm = (id: string, a: number, b: number): Obj => ({
  id, label: id, startTime: a, endTime: b, isVisible: true,
  filter: { id: "warm", name: "warm", intensity: 40 }, colorAdjustments: ZERO10,
});

const build = (raw: Obj, options?: BuildOpts): any => buildRenderPlan(raw as unknown as RawProject, S, options as never);
const segsOf = (plan: any, layer = 0): any[] => plan.videoLayers[layer].segments;
const allSegs = (plan: any): any[] => plan.videoLayers.flatMap((layer: any) => layer.segments);
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));

function thrown(run: () => unknown): any {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw but build returned a plan");
}
function deepFreeze<V>(value: V): V {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------
// 書き出しの交渉ハーネス(export-negotiation-mask.test.ts と同じ作り。凍結済みなので import せず写した)
// ---------------------------------------------------------------------------

function createHarness(capabilities: string[]) {
  const exportCalls: { planJson: string; outputUri: string }[] = [];
  const permissionCalls: number[] = [];
  const saveCalls: string[] = [];
  let jobSeq = 0;
  let outSeq = 0;
  const native = {
    capabilities,
    export(planJson: string, outputUri: string) {
      exportCalls.push({ planJson, outputUri });
      return Promise.resolve({ uri: outputUri, durationSec: 4 });
    },
    cancel: () => Promise.resolve(),
    addListener: () => ({ remove() {} }),
  } as unknown as NativeExportModule & { capabilities?: unknown };
  const deps: ExportDeps = {
    native,
    buildPlan: (project, s, opts) => buildRenderPlan(project, s, opts),
    requestSavePermission() {
      permissionCalls.push(1);
      return Promise.resolve(true);
    },
    newJobId: () => `job-${++jobSeq}`,
    newOutputUri: () => `file:///cache/export_${++outSeq}.mp4`,
    sweepStale: () => Promise.resolve(),
    deleteFile: () => Promise.resolve(),
    saveToLibrary(uri) {
      saveCalls.push(uri);
      return Promise.resolve("asset://saved/1");
    },
  };
  const runner = createExportRunner(deps);
  const run = (project: VideoProject, opts?: { omit?: readonly string[] }) => runner.run(project, S, () => undefined, opts);
  function expectUntouched() {
    expect(permissionCalls).toHaveLength(0);
    expect(exportCalls).toHaveLength(0);
    expect(saveCalls).toHaveLength(0);
  }
  return { run, runner, exportCalls, expectUntouched };
}

// ---------------------------------------------------------------------------

describe("capabilities と定数 (BL-J-01・02)", () => {
  it('BL-J-01 ベクタの capabilities が 19 名・昇順で fx.blur は index 4。blur だけのプランは version 2・requires ["fx.blur"]。blend + blur + chroma の requires は fx.blend, fx.blur, fx.chroma の順', () => {
    const { capabilities } = loadVectors();
    expect(capabilities).toStrictEqual(NINETEEN);
    expect(capabilities).toHaveLength(19);
    expect([...capabilities].sort()).toStrictEqual(capabilities);
    expect(capabilities.indexOf("fx.blend")).toBe(3);
    expect(capabilities.indexOf("fx.blur")).toBe(4);
    expect(capabilities.indexOf("fx.chroma")).toBe(5);

    const only = build(solo({ blur: blurOf() }));
    expect(only.requires).toStrictEqual(["fx.blur"]);
    expect(only.version).toBe(2);
    expect(segsOf(only)[0].blur).toStrictEqual({ mode: "gaussian", intensity: 50 });

    const mixed = build(pip({
      blur: blurOf("mosaic", 20), blendMode: "multiply",
      chromaKey: { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 },
    }));
    expect(mixed.requires).toStrictEqual(["fx.blend", "fx.blur", "fx.chroma", "layer.multi"]);
  });

  it("BL-J-02 §5.2 の定数がベクタの constants と一致し、lib/render-plan/index.ts からも再 export される", async () => {
    const blur = await loadBlur();
    const vectors = loadVectors();
    expect(vectors.version).toBe(1);
    expect(vectors.feature).toBe("fx.blur");
    expect(vectors.constants).toStrictEqual({
      gaussTaps: [1, 6, 15, 20, 15, 6, 1], gaussDenominator: 4096, gaussStepDivisor: 10000, mosaicBlockDivisor: 1000,
      mosaicMinBlock: 2,
    });
    expect(blur.BLUR_FEATURE).toBe("fx.blur");
    expect(blur.BLUR_MODES).toStrictEqual(["gaussian", "mosaic"]);
    expect(blur.BLUR_TARGETS).toStrictEqual(["clip", "mask"]);
    expect([...blur.GAUSS_TAPS]).toStrictEqual(vectors.constants.gaussTaps);
    expect(blur.GAUSS_DENOMINATOR).toBe(4096);
    expect(blur.GAUSS_STEP_DIVISOR).toBe(10000);
    expect(blur.MOSAIC_BLOCK_DIVISOR).toBe(1000);
    expect(blur.MOSAIC_MIN_BLOCK).toBe(2);
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    for (const name of [...CONSTANTS, ...FUNCTIONS]) {
      expect(index[name], `index.ts は ${name} を再 export すること`).toBe((blur as unknown as Record<string, unknown>)[name]);
    }
  });
});

describe("純関数 (BL-J-03〜09)", () => {
  it("BL-J-03 scalars[] の全件で gaussianStepPx / mosaicBlockPx が ===。幅・高さが 0・負・非有限、強度が (0,100] の外なら RangeError", async () => {
    const { gaussianStepPx, mosaicBlockPx } = await loadBlur();
    const { scalars } = loadVectors();
    expect(scalars.length).toBeGreaterThanOrEqual(10);
    for (const row of scalars) {
      const run = row.mode === "gaussian" ? gaussianStepPx : mosaicBlockPx;
      expect(run(row.intensity, row.width, row.height), row.id).toBe(row.expected);
    }
    const bad = [0, -0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const run of [gaussianStepPx, mosaicBlockPx]) {
      for (const size of bad) {
        expect(() => run(50, size, 100), `width=${size}`).toThrow(RangeError);
        expect(() => run(50, 100, size), `height=${size}`).toThrow(RangeError);
      }
      for (const intensity of [...bad, 100.001, 1000]) {
        expect(() => run(intensity, 160, 100), `intensity=${intensity}`).toThrow(RangeError);
      }
      expect(() => run(100, 160, 100)).not.toThrow();
      expect(() => run(0.001, 160, 100)).not.toThrow();
    }
  });

  it("BL-J-04 points[] の全件で mosaicSamplePoint が ===", async () => {
    const { mosaicSamplePoint } = await loadBlur();
    const { points } = loadVectors();
    expect(points.length).toBeGreaterThanOrEqual(8);
    for (const row of points) {
      expect(mosaicSamplePoint(row.x, row.y, row.block, row.width, row.height), row.id).toStrictEqual(row.expected);
    }
  });

  it("BL-J-05 kernel[] の gaussian 全件で gaussianAt が ±1e-12。k_gauss_flat_identity は ===。重み表の総和は 4096", async () => {
    const { gaussianAt, gaussianStepPx, bilinearSampler, GAUSS_TAPS } = await loadBlur();
    const { kernel } = loadVectors();
    const rows = kernel.filter((row) => row.mode === "gaussian");
    expect(rows.length).toBeGreaterThanOrEqual(6);
    for (const row of rows) {
      const sample = bilinearSampler(patternBytes(row.pattern, row.width, row.height), row.width, row.height);
      const step = gaussianStepPx(row.intensity, row.width, row.height);
      const got = gaussianAt(sample, row.x, row.y, step, row.width, row.height);
      expect(got, row.id).toHaveLength(4);
      if (row.id === "k_gauss_flat_identity") expect([...got], row.id).toStrictEqual(row.expected);
      else row.expected.forEach((want, c) => expect(Math.abs(got[c]! - want), `${row.id}[${c}]`).toBeLessThanOrEqual(1e-12));
    }
    let total = 0;
    for (const a of GAUSS_TAPS) for (const b of GAUSS_TAPS) total += a * b;
    expect(total).toBe(4096);
  });

  it("BL-J-06 kernel[] の mosaic 全件で mosaicAt が ===。k_mosaic_block_uniform の 2 画素は同値", async () => {
    const { mosaicAt, mosaicBlockPx, bilinearSampler } = await loadBlur();
    const { kernel } = loadVectors();
    const results = new Map<string, number[]>();
    for (const row of kernel.filter((r) => r.mode === "mosaic")) {
      const sample = bilinearSampler(patternBytes(row.pattern, row.width, row.height), row.width, row.height);
      const block = mosaicBlockPx(row.intensity, row.width, row.height);
      const got = [...mosaicAt(sample, row.x, row.y, block, row.width, row.height)];
      expect(got, row.id).toStrictEqual(row.expected);
      results.set(row.id, got);
    }
    expect(results.get("k_mosaic_block_uniform")).toBeDefined();
    expect(results.get("k_mosaic_block_uniform_peer")).toStrictEqual(results.get("k_mosaic_block_uniform"));
  });

  it("BL-J-07 mix[] の全件で blurMix が ±1e-12。m_zero_identity は === で元画素。出力 alpha は original[3] に ===", async () => {
    const { blurMix } = await loadBlur();
    const { mix } = loadVectors();
    expect(mix.length).toBeGreaterThanOrEqual(6);
    for (const row of mix) {
      const original = deepFreeze(plain(row.original));
      const fx = deepFreeze(plain(row.fx));
      const got = blurMix(original, fx, row.m);
      row.expected.forEach((want, c) => expect(Math.abs(got[c]! - want), `${row.id}[${c}]`).toBeLessThanOrEqual(1e-12));
      expect(got[3], `${row.id}: alpha`).toBe(row.original[3]);
      if (row.id === "m_zero_identity") expect([...got]).toStrictEqual(row.original);
    }
  });

  it("BL-J-08 pixel[] の全件で blurSegmentPixel が ±1e-9。x_mask_rect_outside は元画素に ===。x_clip_*_cut の alpha は fx.a × 被覆", async () => {
    const { blurSegmentPixel, bilinearSampler, gaussianAt, gaussianStepPx } = await loadBlur();
    const masksAlphaAt = maskModule.masksAlphaAt as unknown as
      (masks: readonly unknown[], u: number, v: number, t: number, aspect: number) => number;
    const { pixel } = loadVectors();
    expect(pixel.length).toBeGreaterThanOrEqual(15);
    for (const row of pixel) {
      const sample = bilinearSampler(patternBytes(row.pattern, row.width, row.height), row.width, row.height);
      const x = row.x + 0.5;
      const y = row.y + 0.5;
      const got = blurSegmentPixel(sample, row.blur, row.masks, x, y, row.t, row.width, row.height);
      row.expected.forEach((want, c) => expect(Math.abs(got[c]! - want), `${row.id}[${c}]`).toBeLessThanOrEqual(1e-9));
      if (row.id === "x_mask_rect_outside") expect([...got], row.id).toStrictEqual([...sample(x, y)]);
      if (row.id === "x_clip_nomask") {
        const noMasks = blurSegmentPixel(sample, row.blur, undefined, x, y, row.t, row.width, row.height);
        expect([...noMasks], "masks undefined は被覆 1").toStrictEqual([...got]);
      }
      if (/^x_clip_.*_cut$/.test(row.id) && row.blur.mode === "gaussian") {
        const fx = gaussianAt(sample, x, y, gaussianStepPx(row.blur.intensity, row.width, row.height), row.width, row.height);
        const m = masksAlphaAt(row.masks, x / row.width, y / row.height, row.t, row.width / row.height);
        expect(m, `${row.id}: 中間の被覆`).toBeGreaterThan(0);
        expect(m).toBeLessThan(1);
        expect(Math.abs(got[3] - fx[3] * m), `${row.id}: alpha = fx.a × 被覆`).toBeLessThanOrEqual(1e-9);
      }
    }
  });

  it("BL-J-09 normalize[] の全件が expected と深い一致。メンバ順は mode, intensity[, target]、入力は不変で毎回新しいオブジェクト。isBlurRegion は target が mask の有効 blur だけ真", async () => {
    const { normalizeBlur, isBlurRegion } = await loadBlur();
    const { normalize } = loadVectors();
    for (const row of normalize) {
      const raw = deepFreeze(decodeNumbers(row.raw));
      const got = normalizeBlur(raw, row.hasMasks);
      if (row.expected === null) expect(got, row.id).toBeUndefined();
      else {
        expect(got, row.id).toStrictEqual(row.expected);
        expect(Object.keys(got!), `${row.id}: メンバ順`).toStrictEqual(Object.keys(row.expected));
        expect(got, `${row.id}: 新しいオブジェクト`).not.toBe(raw);
        expect(normalizeBlur(raw, row.hasMasks), `${row.id}: 毎回新しい`).not.toBe(got);
      }
      const asRegion = normalizeBlur(raw, true)?.target === "mask";
      expect(isBlurRegion(raw), `${row.id}: isBlurRegion`).toBe(asRegion);
    }
    expect(isBlurRegion(region())).toBe(true);
    expect(isBlurRegion(blurOf())).toBe(false);
    expect(isBlurRegion(region("gaussian", 0))).toBe(false);
    expect(isBlurRegion(undefined)).toBe(false);
  });
});

describe("builder (BL-J-10〜14)", () => {
  it("BL-J-10 built[] の全件で planJson がバイト同一。blur は masks の直後(無ければ geom の直後)で keyframes より前。clip では target を出力しない", () => {
    const { built } = loadVectors();
    expect(built.length).toBeGreaterThanOrEqual(14);
    for (const row of built) {
      const got = JSON.stringify(buildRenderPlan(plain(row.project) as unknown as RawProject, S, { omit: row.omit }));
      expect(got, row.id).toBe(row.planJson);
    }

    const keysOf = (project: Obj) => Object.keys(segsOf(build(project))[0]);
    const masked = keysOf(solo({ masks: [mask()], blur: blurOf(), isFlippedH: true }));
    expect(masked.slice(masked.indexOf("geom"))).toStrictEqual(["geom", "masks", "blur"]);
    const bare = keysOf(solo({
      blur: blurOf(), isFlippedH: true, freezeFrameAt: 1,
      keyframes: [{ id: "o0", time: 0, property: "opacity", value: 50, easing: "linear" }],
    }));
    expect(bare.slice(bare.indexOf("geom"))).toStrictEqual(["geom", "blur", "keyframes", "freeze"]);
    expect(Object.keys(segsOf(build(solo({ blur: blurOf() })))[0].blur)).toStrictEqual(["mode", "intensity"]);
    expect(Object.keys(segsOf(build(solo({ masks: [mask()], blur: region() })))[0].blur))
      .toStrictEqual(["mode", "intensity", "target"]);
  });

  it("BL-J-11 発行表 B1〜B6 を満たす。b_omit_region は blur も masks も持たず requires に fx.mask* / key.mask が無い。マスク 9 個の領域クリップ + omit fx.blur は MASK_LIMIT を投げない", () => {
    const check = (label: string, project: Obj, options: BuildOpts | undefined, blur: Obj | null, hasMasks: boolean) => {
      const segment = segsOf(build(project, options))[0];
      if (blur === null) expect(Object.keys(segment), `${label}: blur メンバを出さない`).not.toContain("blur");
      else expect(segment.blur, label).toStrictEqual(blur);
      expect(Object.keys(segment).includes("masks"), `${label}: masks`).toBe(hasMasks);
    };
    const omit = { omit: ["fx.blur"] };
    check("B1 blur 無し", solo({ masks: [mask()] }), undefined, null, true);
    check("B1 無効な blur", solo({ masks: [mask()], blur: region("gaussian", 0) }), undefined, null, true);
    check("B2", solo({ masks: [mask()], blur: blurOf() }), undefined, { mode: "gaussian", intensity: 50 }, true);
    check("B2 masks 無し", solo({ blur: blurOf("mosaic", 7) }), undefined, { mode: "mosaic", intensity: 7 }, false);
    check("B3", solo({ masks: [mask()], blur: blurOf() }), omit, null, true);
    check("B4", solo({ masks: [mask()], blur: region() }), undefined, { mode: "gaussian", intensity: 50, target: "mask" }, true);
    check("B5 未設定", solo({ blur: region() }), undefined, null, false);
    check("B5 全て無効", solo({ masks: [mask({ x: "10" })], blur: region() }), undefined, null, false);
    check("B5 fx.mask を skip", solo({ masks: [mask()], blur: region() }), { omit: ["fx.mask"] }, null, false);
    check("B5 fx.mask.poly を skip", solo({ masks: [custom()], blur: region() }), { omit: ["fx.mask.poly"] }, null, false);
    check("B6", solo({ masks: [mask({ rotation: 15 }), custom()], blur: region() }), omit, null, false);

    const row = loadVectors().built.find((b) => b.id === "b_omit_region")!;
    const got = build(plain(row.project), { omit: row.omit });
    expect(JSON.stringify(got)).not.toContain('"blur"');
    expect(JSON.stringify(got)).not.toContain('"masks"');
    for (const name of ["fx.blur", "fx.mask", "fx.mask.poly", "key.mask"]) expect(got.requires ?? []).not.toContain(name);

    const nine = solo({ masks: Array.from({ length: 9 }, (_, i) => mask({}, `m${i}`)), blur: region() });
    expect(thrown(() => build(nine)).code, "対照: omit しなければ MASK_LIMIT").toBe("MASK_LIMIT");
    expect(() => build(nine, omit)).not.toThrow();
    const points = solo({ masks: [custom(17)], blur: region() });
    const error = thrown(() => build(points));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("MASK_POINT_LIMIT");
    expect(() => build(points, omit)).not.toThrow();
  });

  it("BL-J-12 ramp の全 piece・look 分割の全 run・freeze セグメントが等しい blur を持ち、オブジェクトは互いに独立", () => {
    const projects: [string, Obj, Obj][] = [];
    for (const masks of [[mask()], undefined]) {
      const target = masks ? region("mosaic", 30) : blurOf("mosaic", 30);
      const expected = masks ? { mode: "mosaic", intensity: 30, target: "mask" } : { mode: "mosaic", intensity: 30 };
      const extra = { blur: target, ...(masks ? { masks } : {}) };
      const tag = masks ? "masks あり" : "masks なし";
      projects.push(
        [`ramp ${tag}`, solo({ speedRamp: LIN, ...extra }), expected],
        [`ramp + freeze still ${tag}`, solo({ speedRamp: LIN, freezeFrameAt: 1.5, ...extra }), expected],
        [`look split ${tag}`, { ...solo({ crop: CROP, ...extra }), adjustmentLayers: [warm("w", 1, 3)] }, expected],
        [`look split + freeze ${tag}`, { ...solo({ freezeFrameAt: 2, ...extra }), adjustmentLayers: [warm("w", 1, 3)] }, expected],
      );
    }
    for (const [label, project, expected] of projects) {
      const segments = segsOf(build(project));
      expect(segments.length, label).toBeGreaterThanOrEqual(2);
      for (const s of segments) expect(s.blur, `${label} [${s.start}, ${s.end})`).toStrictEqual(expected);
      expect(new Set(segments.map((s) => s.blur)).size, `${label}: blur が共有されている`).toBe(segments.length);
      segments[0].blur.intensity = 99;
      for (const s of segments.slice(1)) expect(s.blur, `${label}: 書き換えが伝わる`).toStrictEqual(expected);
    }
  });

  it("BL-J-13 hidden トラックと完全に隠れたクリップの blur は fx.blur を要求しない", () => {
    const blur = blurOf();
    const cases: [string, Obj][] = [
      ["hidden トラック", stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: URI_B, blur })], { isHidden: true }))],
      ["先行クリップに覆われる", stack(
        vtrack("v1", [clip("c1")]),
        vtrack("v2", [clip("d1", { sourceUri: URI_B }), clip("d2", { sourceUri: URI_C, duration: 2, trimEnd: 2, timelineOffset: 1, blur })]),
      )],
      ["レイヤー 0 の終端以降", pip({ blur, timelineOffset: 4 })],
    ];
    for (const [label, project] of cases) {
      const plan = build(project);
      expect(JSON.stringify(plan), label).not.toContain('"blur"');
      expect(plan.requires ?? [], label).not.toContain("fx.blur");
    }
    expect(build(pip({ blur })).requires, "対照: 見えるクリップは要求する").toContain("fx.blur");
  });

  it("BL-J-14 BC-2: mask-v2 / mask-keyframe-v1 / mask-poly-v1 / chroma-v2 / blend-v2 の built[] 全件がバイト同一のまま", () => {
    // 後方互換の PIN。新 API を要求しないので BASE でも通る
    for (const name of ["mask-v2.json", "mask-keyframe-v1.json", "mask-poly-v1.json", "chroma-v2.json", "blend-v2.json"]) {
      const vectors: { built: { id: string; project: Obj; settings: ExportSettings; options?: BuildOpts; json: string }[] } =
        JSON.parse(readFileSync(vectorPath(name), "utf8"));
      expect(vectors.built.length, name).toBeGreaterThanOrEqual(11);
      for (const row of vectors.built) {
        const got = JSON.stringify(buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never));
        expect(got, `${name} ${row.id}`).toBe(row.json);
      }
    }
  });
});

describe("交渉・表記・生成器・ラスタ参照 (BL-J-15〜18)", () => {
  // c1 は clip blur + マスク(omit で B3)、c2 は領域 blur(omit で B6)
  const project = () => stack(vtrack("v1", [
    clip("c1", { masks: [mask()], blur: blurOf() }),
    clip("c2", { sourceUri: URI_B, timelineOffset: 4, masks: [mask()], blur: region("mosaic", 40) }),
  ])) as unknown as VideoProject;

  it('BL-J-15 18 名のネイティブは E_UNSUPPORTED_FEATURE で missing は ["fx.blur"]。19 名なら実行され planJson が一致。18 名 + omit なら B3 / B6 のプランで実行される', async () => {
    const plan = buildRenderPlan(project(), S);
    expect(plan.requires, "前提: builder は fx.blur を要求する").toStrictEqual(["fx.blur", "fx.mask"]);

    const old = createHarness(EIGHTEEN);
    const error = await old.run(project()).then(
      () => {
        throw new Error("expected rejection but promise resolved");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ExportError);
    expect(error).toBeInstanceOf(ExportUnsupportedError);
    expect((error as ExportUnsupportedError).missing).toStrictEqual(["fx.blur"]);
    old.expectUntouched();
    expect(old.runner.isRunning()).toBe(false);

    const current = createHarness(NINETEEN);
    await expect(current.run(project())).resolves.toBe("asset://saved/1");
    expect(current.exportCalls).toHaveLength(1);
    expect(JSON.parse(current.exportCalls[0]!.planJson)).toStrictEqual(plain(plan));

    await expect(old.run(project(), { omit: ["fx.blur"] })).resolves.toBe("asset://saved/1");
    expect(old.exportCalls).toHaveLength(1);
    const sent = old.exportCalls[0]!.planJson;
    expect(sent).not.toContain("blur");
    const segments = allSegs(JSON.parse(sent));
    expect(segments).toHaveLength(2);
    expect(segments[0].masks, "B3: masks は既存どおり").toHaveLength(1);
    expect(Object.keys(segments[1]), "B6: masks も発行しない").not.toContain("masks");
    expect(JSON.parse(sent).requires).toStrictEqual(["fx.mask"]);
  });

  it('BL-J-16 FEATURE_LABELS["fx.blur"] が "ぼかし・モザイク"', () => {
    const exportScreen = readFileSync(join(process.cwd(), "app/export.tsx"), "utf8");
    expect(exportScreen).toMatch(/"fx\.blur":\s*"ぼかし・モザイク"/);
  });

  it("BL-J-17 生成器の --check が終了コード 0 で、§7.2 の必須 id がすべて存在し、id は節内で一意", () => {
    expect(() =>
      execFileSync(process.execPath, [join(process.cwd(), "scripts/gen-blur-vectors.mjs"), "--check"], { stdio: "pipe" }),
    ).not.toThrow();
    const vectors = loadVectors();
    const has = (rows: { id: string }[], ids: string[], label: string) => {
      const present = new Set(rows.map((row) => row.id));
      expect(ids.filter((id) => !present.has(id)), `${label} の不足 id`).toStrictEqual([]);
      expect(present.size, `${label} の id が重複`).toBe(rows.length);
    };
    has(vectors.scalars, [
      "s_gauss_100_160x100", "s_gauss_50_200x320", "s_gauss_37p5_100x100", "s_gauss_100_1920x1080", "s_gauss_portrait_1080x1920",
      "s_mosaic_100_160x100", "s_mosaic_25_100x100", "s_mosaic_24p9_100x100", "s_mosaic_1_100x100", "s_mosaic_100_1920x1080",
    ], "scalars");
    has(vectors.points, [
      "p_first", "p_block_edge_left", "p_block_edge_right", "p_odd_block", "p_even_block", "p_partial_last_x", "p_partial_last_y",
      "p_last_pixel",
    ], "points");
    has(vectors.kernel, [
      "k_gauss_flat_identity", "k_gauss_center", "k_gauss_corner_clamp", "k_gauss_edge_clamp", "k_gauss_fractional_step",
      "k_gauss_alpha_pattern", "k_mosaic_center", "k_mosaic_block_uniform", "k_mosaic_partial_last",
    ], "kernel");
    has(vectors.mix, [
      "m_zero_identity", "m_one_opaque", "m_half_opaque", "m_alpha_preserved", "m_fx_alpha_zero", "m_orig_alpha_zero",
    ], "mix");
    has(vectors.pixel, [
      "x_clip_nomask", "x_clip_rect_cut", "x_clip_inverted_cut", "x_mask_rect_inside", "x_mask_rect_outside", "x_mask_rect_feather",
      "x_mask_ellipse", "x_mask_poly", "x_mask_inverted", "x_mask_two_masks", "x_mask_keyframed_t0", "x_mask_keyframed_t1",
      "x_mask_rotated", "x_mask_alpha_pattern", "x_mosaic_mask_rect",
    ], "pixel");
    has(vectors.normalize, [
      "n_gauss_clip", "n_target_omitted", "n_target_unknown_is_clip", "n_over_100_clamped", "n_fractional", "n_mask_with_masks",
      "n_extra_members_dropped", "n_mask_without_masks", "n_zero", "n_negative", "n_nan", "n_infinity", "n_string_intensity",
      "n_bad_mode", "n_null", "n_array",
    ], "normalize");
    has(vectors.valid, [
      "v_gauss_clip", "v_explicit_clip", "v_mosaic", "v_mask_rect", "v_mask_ellipse", "v_mask_poly", "v_mask_keyframed",
      "v_intensity_100", "v_intensity_tiny", "v_exponent", "v_overlay_layer", "v_with_chroma_look_blend", "v_duplicate_last_wins",
      "v_member_order",
    ], "valid");
    has(vectors.invalid, [
      "i_v1_video", "i_v1_audio", "i_v2_audio", "i_requires_missing", "i_requires_extra", "i_null", "i_array", "i_string", "i_number",
      "i_mode_missing", "i_mode_unknown", "i_mode_number", "i_intensity_missing", "i_intensity_zero", "i_intensity_negative_zero",
      "i_intensity_negative", "i_intensity_over", "i_intensity_overflow", "i_intensity_string", "i_target_unknown", "i_target_null",
      "i_target_number", "i_target_mask_no_masks", "i_extra_member",
    ], "invalid");
    for (const row of vectors.invalid) expect(row.code, row.id).toBe("E_PLAN_INVALID");
    has(vectors.built, [
      "b_clip", "b_clip_with_masks", "b_region", "b_region_no_masks", "b_region_only_poly_omit_poly", "b_omit_clip", "b_omit_region",
      "b_invalid_blur_masks_cut", "b_overlay_layer", "b_ramp_pieces", "b_look_split", "b_freeze", "b_hidden_track",
      "b_with_chroma_blend_keys",
    ], "built");
    has(vectors.raster, [
      "r_gauss_int_step_clip", "r_gauss_clip_rect_cut", "r_gauss_mask_rect", "r_gauss_mask_ellipse_feather",
      "r_gauss_mask_poly_inverted", "r_mosaic_clip", "r_mosaic_mask_rect", "r_mosaic_partial_blocks", "r_flat_identity",
      "r_gauss_frac_step", "r_gauss_alpha_pattern_mask",
    ], "raster");
    for (const row of vectors.raster) {
      expect(row.probes.length, `${row.id}: probes`).toBeGreaterThanOrEqual(16);
      expect(row.tolerance, row.id).toBe(row.id === "r_gauss_frac_step" || row.id === "r_gauss_alpha_pattern_mask" ? 2 : 1);
    }
  });

  it("BL-J-18 raster[] 全件で blurSegmentPixel を 8bit 化した値が probes と ===", async () => {
    const { blurSegmentPixel, bilinearSampler } = await loadBlur();
    const { raster } = loadVectors();
    expect(raster.length).toBeGreaterThanOrEqual(11);
    for (const row of raster) {
      const sample = bilinearSampler(patternBytes(row.pattern, row.width, row.height), row.width, row.height);
      for (const probe of row.probes) {
        const got = blurSegmentPixel(sample, row.blur, row.masks, probe.x + 0.5, probe.y + 0.5, row.t, row.width, row.height);
        expect(got.map(toByte), `${row.id} (${probe.x}, ${probe.y})`).toStrictEqual(probe.rgba);
      }
    }
  });
});
