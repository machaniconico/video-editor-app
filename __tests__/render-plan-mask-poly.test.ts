/// <reference types="vite/client" />
/**
 * fx.mask.poly(カスタム多角形マスク)R3 受け入れテスト(凍結対象): MP-J-01〜16。
 * 正本は R3 / S6 の SPEC `fx.mask.poly`(§2・§4・§5・§8・§9.1)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 公開 API は名前空間 import で読み、未実装の間は各テストが expect で失敗する(収集は落ちない)。
 * 共有ベクタ mask-poly-v1.json は scripts/gen-mask-poly-vectors.mjs が生成する(SPEC から独立に転記したもの)。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import { formatExportError } from "../lib/export-error-messages";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import type { ExportSettings } from "../lib/export-service";
import { buildRealtimePreviewPlan } from "../lib/preview/realtime-preview";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";
import * as maskModule from "../lib/render-plan/mask";

// ---------------------------------------------------------------------------
// SPEC §5.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface PolyWire { shape: "custom"; feather: number; inverted: boolean; points: [number, number][] }
interface BoxWire {
  shape: "rectangle" | "ellipse";
  x: number;
  y: number;
  width: number;
  height: number;
  feather: number;
  inverted: boolean;
  rotation?: number;
  keyframes?: unknown[];
}
type Wire = BoxWire | PolyWire;
interface Uniforms { points: [number, number][]; band: number; inverted: boolean }
interface PolyModule {
  MASK_POLY_FEATURE: "fx.mask.poly";
  MIN_MASK_POINTS: number;
  MAX_MASK_POINTS: number;
  MAX_SEGMENT_MASK_POINTS: number;
  MASK_SHAPES: readonly string[];
  isPolyMask(mask: Wire): mask is PolyWire;
  polyMaskUniforms(mask: PolyWire, aspect: number): Uniforms;
  polyMaskCoverage(mask: PolyWire, u: number, v: number, aspect: number): number;
  normalizeMasks(raw: unknown, motion?: { offset: number }): Wire[] | undefined;
  maskCoverageAt(mask: BoxWire, u: number, v: number, t: number, aspect: number): number;
  masksAlphaAt(masks: readonly Wire[], u: number, v: number, t: number, aspect: number): number;
}

function loadMask(): PolyModule {
  const mod = maskModule as unknown as Partial<PolyModule>;
  expect(mod.MASK_POLY_FEATURE, "mask.ts は定数 MASK_POLY_FEATURE を export すること").toBe("fx.mask.poly");
  for (const name of ["isPolyMask", "polyMaskUniforms", "polyMaskCoverage", "normalizeMasks", "maskCoverageAt", "masksAlphaAt"] as const) {
    expect(typeof mod[name], `mask.ts は関数 ${name} を export すること`).toBe("function");
  }
  return mod as PolyModule;
}

// ---------------------------------------------------------------------------
// 共有ベクタ
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type BuildOpts = {
  omit?: readonly string[] | "v2";
  derived?: (request: { uri: string; inUs: number; outUs: number }) => string | undefined;
};
interface BuiltRow { id: string; project: Obj; settings: ExportSettings; options?: BuildOpts; json: string }
interface Vectors {
  feature: string;
  capabilities: string[];
  limits: { minPoints: number; maxPoints: number; maxSegmentPoints: number; maxMasks: number };
  uniforms: { id: string; mask: PolyWire; aspect: number; uniforms: Uniforms }[];
  coverage: { id: string; group: string; mask: PolyWire; aspect: number; u: number; v: number; out: number }[];
  combined: { id: string; masks: Wire[]; t: number; aspect: number; u: number; v: number; out: number }[];
  normalize: { id: string; input: unknown; offset: number; expected: Wire[] | null }[];
  plans: {
    valid: { id: string }[];
    invalid: { id: string; group: string; code: string }[];
    v1Invalid: { id: string }[];
    v1Ignored: { id: string }[];
  };
  built: BuiltRow[];
  builtErrors: { id: string; project: Obj; settings: ExportSettings; options?: BuildOpts; code: string }[];
  raster: { id: string; group: string }[];
}

const vectorPath = (name: string) => join(process.cwd(), "modules/native-export/test-vectors", name);
function loadVectors(): Vectors {
  const path = vectorPath("mask-poly-v1.json");
  expect(existsSync(path), "共有ベクタ mask-poly-v1.json がありません").toBe(true);
  return JSON.parse(readFileSync(path, "utf8"));
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const EIGHTEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask",
  "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
/** fx.mask.poly を持たない旧ネイティブ */
const SEVENTEEN = EIGHTEEN.filter((name) => name !== "fx.mask.poly");
const BOX_KEYS = ["shape", "x", "y", "width", "height", "feather", "inverted"];
const POLY_KEYS = ["shape", "feather", "inverted", "points"];
const TONE = "file:///tone.mp4";
const URI_B = "file:///b.mp4";
const URI_C = "file:///c.mp4";
const LIN = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
const CROP = { top: 10, right: 10, bottom: 10, left: 10 };
const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

const TRI: [number, number][] = [[50, 10], [90, 85], [10, 85]];
const toObjects = (points: [number, number][]) => points.map(([x, y]) => ({ x, y }));
const ring = (n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => {
    const a = (2 * Math.PI * i) / n;
    return [Math.round((50 + 40 * Math.cos(a)) * 100) / 100, Math.round((50 + 40 * Math.sin(a)) * 100) / 100];
  });

const mask = (o: Obj = {}, id = "mask_1"): Obj => ({
  id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o,
});
const custom = (o: Obj = {}, id = "poly_1", points: [number, number][] = TRI): Obj => ({
  id, shape: "custom", inverted: false, feather: 10, x: 0, y: 0, width: 100, height: 100, points: toObjects(points), ...o,
});
const turned = (id = "mask_1"): Obj => mask({ rotation: 15 }, id);
const nGon = (n: number, id = `n${n}`) => custom({}, id, ring(n));

const POLY_WIRE: PolyWire = { shape: "custom", feather: 10, inverted: false, points: TRI };
const RECT_WIRE: BoxWire = { shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false };
const TURNED_WIRE: BoxWire = { ...RECT_WIRE, rotation: 15 };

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
const json = (raw: Obj, options?: BuildOpts): string => JSON.stringify(build(raw, options));
const segsOf = (plan: any, layer = 0): any[] => plan.videoLayers[layer].segments;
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

describe("capabilities と定数 (MP-J-01・02)", () => {
  it("MP-J-01 ベクタの capabilities が 18 名・昇順で fx.mask.poly は index 6。custom マスクのプランの requires は fx.mask, fx.mask.poly の順で version 2", () => {
    const { capabilities } = loadVectors();
    expect(capabilities).toStrictEqual(EIGHTEEN);
    expect(capabilities).toHaveLength(19);
    expect([...capabilities].sort()).toStrictEqual(capabilities);
    expect(capabilities.indexOf("fx.mask")).toBe(6);
    expect(capabilities.indexOf("fx.mask.poly")).toBe(7);
    expect(capabilities.indexOf("geom.crop")).toBe(8);
    expect(capabilities.indexOf("key.mask")).toBe(10);

    const plan = build(solo({ masks: [custom()] }));
    expect(plan.requires).toStrictEqual(["fx.mask", "fx.mask.poly"]);
    expect(plan.version).toBe(2);
    expect(segsOf(plan)[0].masks).toStrictEqual([POLY_WIRE]);
    expect(Object.keys(segsOf(plan)[0].masks[0])).toStrictEqual(POLY_KEYS);

    // fx.mask.poly の位置は fx.mask の直後・geom の前
    const ordered = build(solo({ masks: [turned(), custom()], isFlippedH: true, crop: CROP }));
    expect(ordered.requires).toStrictEqual(["fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask"]);
  });

  it('MP-J-02 MASK_POLY_FEATURE・MIN/MAX_MASK_POINTS・MAX_SEGMENT_MASK_POINTS が limits と一致し index からも再 export される。MASK_SHAPES は 2 値のまま', () => {
    const m = loadMask();
    expect(m.MASK_POLY_FEATURE).toBe("fx.mask.poly");
    expect(m.MIN_MASK_POINTS).toBe(3);
    expect(m.MAX_MASK_POINTS).toBe(16);
    expect(m.MAX_SEGMENT_MASK_POINTS).toBe(32);
    const vectors = loadVectors();
    expect(vectors.feature).toBe("fx.mask.poly");
    expect(vectors.limits).toStrictEqual({ minPoints: 3, maxPoints: 16, maxSegmentPoints: 32, maxMasks: 8 });
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    expect(index.MASK_POLY_FEATURE).toBe("fx.mask.poly");
    expect(index.MIN_MASK_POINTS).toBe(3);
    expect(index.MAX_MASK_POINTS).toBe(16);
    expect(index.MAX_SEGMENT_MASK_POINTS).toBe(32);
    for (const name of ["isPolyMask", "polyMaskUniforms", "polyMaskCoverage", "normalizeMasks", "masksAlphaAt"] as const) {
      expect(index[name], name).toBe(m[name]);
    }
    expect(m.MASK_SHAPES).toStrictEqual(["rectangle", "ellipse"]);
    expect(m.isPolyMask(POLY_WIRE)).toBe(true);
    expect(m.isPolyMask(RECT_WIRE)).toBe(false);
  });
});

describe("純関数 (MP-J-03〜06)", () => {
  it("MP-J-03 uniforms[] の全件で polyMaskUniforms が ±1e-12。aspect が 0・負・非有限なら RangeError", () => {
    const { polyMaskUniforms, polyMaskCoverage } = loadMask();
    const { uniforms } = loadVectors();
    expect(uniforms.length).toBeGreaterThanOrEqual(24);
    for (const row of uniforms) {
      const got = polyMaskUniforms(plain(row.mask), row.aspect);
      expect(got.points.length, row.id).toBe(row.uniforms.points.length);
      row.uniforms.points.forEach(([x, y], i) => {
        expect(Math.abs(got.points[i]![0] - x), `${row.id} points[${i}].x`).toBeLessThanOrEqual(1e-12);
        expect(Math.abs(got.points[i]![1] - y), `${row.id} points[${i}].y`).toBeLessThanOrEqual(1e-12);
      });
      expect(Math.abs(got.band - row.uniforms.band), `${row.id} band`).toBeLessThanOrEqual(1e-12);
      expect(got.inverted, `${row.id} inverted`).toBe(row.uniforms.inverted);
    }
    for (const aspect of [0, -0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => polyMaskUniforms(POLY_WIRE, aspect), `uniforms aspect=${aspect}`).toThrow(RangeError);
      expect(() => polyMaskCoverage(POLY_WIRE, 0.5, 0.5, aspect), `coverage aspect=${aspect}`).toThrow(RangeError);
    }
  });

  it("MP-J-04 coverage[] の全件で polyMaskCoverage が ±1e-9(exact と degenerate は ===)", () => {
    const { polyMaskCoverage } = loadMask();
    const { coverage } = loadVectors();
    expect(coverage.length).toBeGreaterThanOrEqual(80);
    expect(new Set(coverage.map((row) => row.group))).toStrictEqual(
      new Set(["anchor", "grid", "ramp", "exact", "square-equal", "order", "evenodd", "degenerate"]),
    );
    const failures: string[] = [];
    for (const row of coverage) {
      const got = polyMaskCoverage(row.mask, row.u, row.v, row.aspect);
      const exact = row.group === "exact" || row.group === "degenerate";
      if (!(exact ? got === row.out : Math.abs(got - row.out) <= 1e-9)) failures.push(`${row.id}: ${got} != ${row.out}`);
    }
    expect(failures).toStrictEqual([]);
  });

  it("MP-J-05 square-equal の全件で矩形マスクの maskCoverageAt と ±1e-9、order の全件で逆順・巡回と ±1e-9", () => {
    const { polyMaskCoverage, maskCoverageAt } = loadMask();
    const { coverage } = loadVectors();
    const squares = coverage.filter((row) => row.group === "square-equal");
    expect(squares.length).toBeGreaterThan(0);
    expect(new Set(squares.map((row) => row.aspect)).size).toBe(3);
    for (const row of squares) {
      const xs = row.mask.points.map((p) => p[0]);
      const ys = row.mask.points.map((p) => p[1]);
      const equal: BoxWire = {
        shape: "rectangle", x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys), feather: row.mask.feather, inverted: row.mask.inverted,
      };
      const got = polyMaskCoverage(row.mask, row.u, row.v, row.aspect);
      const rect = maskCoverageAt(equal, row.u, row.v, 0, row.aspect);
      expect(Math.abs(got - rect), `${row.id}: poly ${got} != rect ${rect}`).toBeLessThanOrEqual(1e-9);
    }
    const ordered = coverage.filter((row) => row.group === "order");
    expect(ordered.length).toBeGreaterThan(0);
    for (const row of ordered) {
      for (const list of [row.mask.points, [...row.mask.points].reverse()]) {
        for (let shift = 0; shift < list.length; shift++) {
          const points = [...list.slice(shift), ...list.slice(0, shift)];
          const got = polyMaskCoverage({ ...row.mask, points }, row.u, row.v, row.aspect);
          expect(Math.abs(got - row.out), `${row.id} shift ${shift}: ${got} != ${row.out}`).toBeLessThanOrEqual(1e-9);
        }
      }
    }
  });

  it("MP-J-06 combined[] の全件で masksAlphaAt が ±1e-9。custom だけのリストは t を変えても === で、空リストは 1", () => {
    const { masksAlphaAt, isPolyMask } = loadMask();
    const { combined } = loadVectors();
    for (const row of combined) {
      const got = masksAlphaAt(row.masks, row.u, row.v, row.t, row.aspect);
      expect(Math.abs(got - row.out), `${row.id}: ${got} != ${row.out}`).toBeLessThanOrEqual(1e-9);
    }
    // P3: 面積 0 の多角形を含むリストが検証されている
    const flat = (m: Wire) => isPolyMask(m) && (new Set(m.points.map((p) => p[1])).size === 1 || m.points.every(([x, y]) => x === y));
    expect(combined.some((row) => row.masks.some(flat))).toBe(true);
    const polyOnly = combined.filter((row) => row.masks.length > 0 && row.masks.every((m) => isPolyMask(m)));
    expect(polyOnly.length).toBeGreaterThan(0);
    for (const row of polyOnly) {
      const first = masksAlphaAt(row.masks, row.u, row.v, 0, row.aspect);
      for (const t of [-5, 1.5, 86_400]) {
        expect(masksAlphaAt(row.masks, row.u, row.v, t, row.aspect) === first, `${row.id} t=${t}`).toBe(true);
      }
    }
    expect(combined.some((row) => row.masks.length === 0)).toBe(true);
    expect(masksAlphaAt([], 0.5, 0.5, 0, 1)).toBe(1);
    expect(masksAlphaAt([], -3, 7, 12, 16 / 9)).toBe(1);
  });
});

describe("normalizeMasks と後方互換 (MP-J-07・08)", () => {
  it("MP-J-07 normalize[] の全件が expected と一致する。引数 1 つでも同じ結果で、メンバ順は shape, feather, inverted, points、入力を書き換えない", () => {
    const { normalizeMasks } = loadMask();
    for (const row of loadVectors().normalize) {
      const input = deepFreeze(plain(row.input));
      for (const [label, got] of [["1 引数", normalizeMasks(input)], ["2 引数", normalizeMasks(input, { offset: row.offset })]] as const) {
        if (row.expected === null) expect(got, `${row.id} ${label}`).toBeUndefined();
        else {
          expect(got, `${row.id} ${label}`).toStrictEqual(row.expected);
          got!.forEach((m, i) => {
            expect(Object.keys(m), `${row.id} ${label} [${i}]`).toStrictEqual(m.shape === "custom" ? POLY_KEYS : BOX_KEYS);
          });
        }
      }
      expect(input, `${row.id}: 入力は不変`).toStrictEqual(row.input);
    }

    // JSON で表せない値: 頂点や feather が非有限ならマスクごと読み飛ばす
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(normalizeMasks([custom({ feather: value })]), `feather=${value}`).toBeUndefined();
      for (const field of ["x", "y"]) {
        const points = [...toObjects(TRI), { x: 1, y: 1, [field]: value }];
        expect(normalizeMasks([custom({ points }), mask()]), `${field}=${value}`).toStrictEqual([RECT_WIRE]);
      }
    }
    // -0 は +0
    const zero = normalizeMasks([custom({ feather: -0 }, "z", [[-0, -0], [100, -0], [-0, 100]])])![0] as PolyWire;
    expect(Object.is(zero.feather, 0), "feather は +0").toBe(true);
    for (const value of zero.points.flat()) expect(Object.is(value, -0), "頂点は +0").toBe(false);
    // 疎配列の穴は「オブジェクトでない要素」
    const sparse = toObjects(TRI);
    sparse.length = 4;
    expect(normalizeMasks([custom({ points: sparse }), mask()])).toStrictEqual([RECT_WIRE]);
    // 毎回新しい配列・点を返す
    const input = deepFreeze([custom()]);
    const first = normalizeMasks(input)![0] as PolyWire;
    const second = normalizeMasks(input)![0] as PolyWire;
    expect(first).not.toBe(second);
    expect(first.points).not.toBe(second.points);
    expect(first.points[0]).not.toBe(second.points[0]);
  });

  it("MP-J-08 mask-v2.json と mask-keyframe-v1.json の built[] 全件がバイト同一で、normalize[] 全件が一致する", () => {
    // 後方互換の PIN。新 API を要求しないので BASE でも通る
    const normalizeMasks = maskModule.normalizeMasks as unknown as PolyModule["normalizeMasks"];
    for (const name of ["mask-v2.json", "mask-keyframe-v1.json"]) {
      const vectors: { built: BuiltRow[]; normalize: { id: string; input: unknown; offset?: number; expected: unknown }[] } =
        JSON.parse(readFileSync(vectorPath(name), "utf8"));
      expect(vectors.built.length, name).toBeGreaterThanOrEqual(11);
      for (const row of vectors.built) {
        const got = JSON.stringify(buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never));
        expect(got, `${name} ${row.id}`).toBe(row.json);
      }
      expect(vectors.normalize.length, name).toBeGreaterThan(0);
      for (const row of vectors.normalize) {
        const got = row.offset === undefined ? normalizeMasks(row.input) : normalizeMasks(row.input, { offset: row.offset });
        if (row.expected === null) expect(got, `${name} ${row.id}`).toBeUndefined();
        else expect(got, `${name} ${row.id}`).toStrictEqual(row.expected);
      }
    }
  });
});

describe("builder (MP-J-09〜13)", () => {
  it("MP-J-09 built[] の全件がバイト同一", () => {
    const rows = loadVectors().built;
    expect(rows.length).toBeGreaterThanOrEqual(12);
    for (const row of rows) {
      const got = JSON.stringify(buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never));
      expect(got, row.id).toBe(row.json);
    }
  });

  it("MP-J-10 omit は §5.3 の表どおり", () => {
    const only = solo({ masks: [custom()] });
    const both = solo({ masks: [turned(), custom()] });
    const check = (project: Obj, options: BuildOpts | undefined, requires: string[] | null, masks: Wire[] | null, label: string) => {
      const plan = build(project, options);
      if (requires === null) {
        expect(plan.requires, `${label}: requires`).toBeUndefined();
        expect(plan.version, `${label}: version`).toBe(1);
      } else {
        expect(plan.requires, `${label}: requires`).toStrictEqual(requires);
        expect(plan.version, `${label}: version`).toBe(2);
      }
      if (masks === null) expect(Object.keys(segsOf(plan)[0]), `${label}: masks メンバを出さない`).not.toContain("masks");
      else expect(segsOf(plan)[0].masks, `${label}: masks`).toStrictEqual(masks);
    };
    // omit なし
    check(only, undefined, ["fx.mask", "fx.mask.poly"], [POLY_WIRE], "custom のみ");
    check(both, undefined, ["fx.mask", "fx.mask.poly", "key.mask"], [TURNED_WIRE, POLY_WIRE], "矩形 + custom");
    // ["fx.mask.poly"]
    check(only, { omit: ["fx.mask.poly"] }, null, null, "custom のみ omit poly");
    check(both, { omit: ["fx.mask.poly"] }, ["fx.mask", "key.mask"], [TURNED_WIRE], "矩形 + custom omit poly");
    // ["key.mask"]
    check(only, { omit: ["key.mask"] }, ["fx.mask", "fx.mask.poly"], [POLY_WIRE], "custom のみ omit key");
    check(both, { omit: ["key.mask"] }, ["fx.mask", "fx.mask.poly"], [RECT_WIRE, POLY_WIRE], "矩形 + custom omit key");
    // ["fx.mask"] / "v2"
    for (const omit of [["fx.mask"], "v2"] as const) {
      check(only, { omit }, null, null, `custom のみ omit ${String(omit)}`);
      check(both, { omit }, null, null, `矩形 + custom omit ${String(omit)}`);
    }
  });

  it("MP-J-11 builtErrors[] の全件が code を投げる。16 点と合計 32 点は成功し、omit に fx.mask.poly か fx.mask があれば投げない", () => {
    const rows = loadVectors().builtErrors;
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      const error = thrown(() => buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never));
      expect(error, row.id).toBeInstanceOf(PlanError);
      expect(error.code, row.id).toBe(row.code);
    }
    expect(segsOf(build(solo({ masks: [nGon(16)] })))[0].masks[0].points).toHaveLength(16);
    const full = segsOf(build(solo({ masks: [nGon(16, "a"), nGon(13, "b"), nGon(3, "c")] })))[0].masks;
    expect(full.reduce((n: number, m: PolyWire) => n + m.points.length, 0)).toBe(32);
    // 上限はセグメントごと
    const perClip = stack(vtrack("v1", [
      clip("c1", { masks: [nGon(16, "a"), nGon(16, "b")] }),
      clip("c2", { sourceUri: URI_B, timelineOffset: 4, masks: [nGon(16, "c"), nGon(16, "d")] }),
    ]));
    expect(() => build(perClip)).not.toThrow();

    for (const project of [solo({ masks: [nGon(17)] }), solo({ masks: [nGon(16, "a"), nGon(14, "b"), nGon(3, "c")] })]) {
      expect(thrown(() => build(project)).code).toBe("MASK_POINT_LIMIT");
      for (const omit of [["fx.mask.poly"], ["fx.mask"], "v2"] as const) {
        expect(() => build(project, { omit }), `omit ${String(omit)}`).not.toThrow();
      }
      expect(thrown(() => build(project, { omit: ["key.mask"] })).code).toBe("MASK_POINT_LIMIT");
    }
  });

  it("MP-J-12 ramp の全 piece・look 分割の全 run・freeze が等しい masks を持ち、points は外側も内側も独立", () => {
    const projects: [string, Obj][] = [
      ["ramp", solo({ speedRamp: LIN, masks: [custom()] })],
      ["ramp + freeze still", solo({ speedRamp: LIN, freezeFrameAt: 1.5, masks: [custom()] })],
      ["look split", { ...solo({ crop: CROP, masks: [custom()] }), adjustmentLayers: [warm("w", 1, 3)] }],
      ["look split + freeze", { ...solo({ freezeFrameAt: 2, masks: [custom()] }), adjustmentLayers: [warm("w", 1, 3)] }],
    ];
    const expected: Wire[] = [POLY_WIRE];
    for (const [label, project] of projects) {
      const segments = segsOf(build(project));
      expect(segments.length, label).toBeGreaterThanOrEqual(2);
      for (const s of segments) expect(s.masks, `${label} [${s.start}, ${s.end})`).toStrictEqual(expected);
      expect(new Set(segments.map((s) => s.masks)).size, `${label}: 配列が共有されている`).toBe(segments.length);
      const elements = segments.flatMap((s) => s.masks) as PolyWire[];
      expect(new Set(elements).size, `${label}: 要素が共有されている`).toBe(elements.length);
      expect(new Set(elements.map((m) => m.points)).size, `${label}: points 配列が共有されている`).toBe(elements.length);
      const pairs = elements.flatMap((m) => m.points);
      expect(new Set(pairs).size, `${label}: 点の組が共有されている`).toBe(pairs.length);
      segments[0].masks[0].points[0][0] = 77;
      segments[0].masks[0].points.push([1, 1]);
      for (const s of segments.slice(1)) expect(s.masks, `${label}: 書き換えが伝わる`).toStrictEqual(expected);
    }
  });

  it("MP-J-13 hidden トラックと完全に隠れたクリップの custom マスクは fx.mask.poly を要求しない", () => {
    loadMask();
    const masks = [custom()];
    const cases: [string, Obj][] = [
      ["hidden トラック", stack(vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: URI_B, masks })], { isHidden: true }))],
      ["先行クリップに覆われる", stack(
        vtrack("v1", [clip("c1")]),
        vtrack("v2", [clip("d1", { sourceUri: URI_B }), clip("d2", { sourceUri: URI_C, duration: 2, trimEnd: 2, timelineOffset: 1, masks })]),
      )],
      ["レイヤー 0 の終端以降", pip({ masks, timelineOffset: 4 })],
    ];
    for (const [label, project] of cases) {
      const plan = build(project);
      expect(JSON.stringify(plan), label).not.toContain('"masks"');
      expect(plan.requires ?? [], label).not.toContain("fx.mask.poly");
    }
    expect(build(pip({ masks })).requires, "対照: 見えるクリップは要求する").toContain("fx.mask.poly");
  });
});

describe("交渉・エラー表示・生成器 (MP-J-14〜16)", () => {
  const project = () => solo({ masks: [turned(), custom()] }) as unknown as VideoProject;

  it('MP-J-14 17 名のネイティブは E_UNSUPPORTED_FEATURE で missing は ["fx.mask.poly"]。18 名なら実行され planJson が一致。17 名 + omit なら custom の無いプランで実行される', async () => {
    const plan = buildRenderPlan(project(), S);
    expect(plan.requires, "前提: builder は fx.mask.poly を要求する").toStrictEqual(["fx.mask", "fx.mask.poly", "key.mask"]);

    const old = createHarness(SEVENTEEN);
    const error = await old.run(project()).then(
      () => {
        throw new Error("expected rejection but promise resolved");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ExportError);
    expect(error).toBeInstanceOf(ExportUnsupportedError);
    expect((error as ExportUnsupportedError).missing).toStrictEqual(["fx.mask.poly"]);
    old.expectUntouched();
    expect(old.runner.isRunning()).toBe(false);

    const current = createHarness(EIGHTEEN);
    await expect(current.run(project())).resolves.toBe("asset://saved/1");
    expect(current.exportCalls).toHaveLength(1);
    expect(JSON.parse(current.exportCalls[0]!.planJson)).toStrictEqual(plain(plan));

    await expect(old.run(project(), { omit: ["fx.mask.poly"] })).resolves.toBe("asset://saved/1");
    expect(old.exportCalls).toHaveLength(1);
    const sent = old.exportCalls[0]!.planJson;
    expect(sent).not.toContain('"points"');
    expect(sent).not.toContain('"custom"');
    expect(sent).not.toContain("fx.mask.poly");
    expect(sent).toContain('"rectangle"');
    expect(JSON.parse(sent).requires).toStrictEqual(["fx.mask", "key.mask"]);
  });

  it('MP-J-15 MASK_POINT_LIMIT の文言と canRetry: false。realtime preview は build-error。FEATURE_LABELS に "fx.mask.poly" がある', () => {
    const error = new PlanError("MASK_POINT_LIMIT" as never);
    expect(error.missing).toBeUndefined();
    expect(formatExportError(error)).toStrictEqual({
      title: "マスクの頂点が多すぎます",
      message: "カスタムマスクの頂点は 1 つにつき 16 個、1 つのクリップの合計で 32 個までです。",
      recoveryHint: "頂点を減らすか、使わないカスタムマスクを削除してから、もう一度お試しください。",
      canRetry: false,
    });
    const source = readFileSync(join(process.cwd(), "lib/preview/realtime-preview.ts"), "utf8");
    expect(source).toMatch(/MASK_POINT_LIMIT:\s*"build-error"/);
    const over = solo({ masks: [nGon(17)] }) as unknown as VideoProject;
    const result = buildRealtimePreviewPlan(over, {
      buildPlan: (p, s, o) => buildRenderPlan(p as unknown as RawProject, s, o),
      capabilities: [...EIGHTEEN, "preview.base", "preview.speed"],
    });
    expect(result).toStrictEqual({ ok: false, reason: "build-error", missing: [] });
    const exportScreen = readFileSync(join(process.cwd(), "app/export.tsx"), "utf8");
    expect(exportScreen).toMatch(/"fx\.mask\.poly":\s*"カスタムマスク（多角形）"/);
  });

  it("MP-J-16 生成器の --check が終了コード 0 で、§8.2 の必須 id がすべて存在する", () => {
    expect(() =>
      execFileSync(process.execPath, [join(process.cwd(), "scripts/gen-mask-poly-vectors.mjs"), "--check"], { stdio: "pipe" }),
    ).not.toThrow();
    const vectors = loadVectors();
    expect(vectors.uniforms.length).toBeGreaterThan(0);
    expect(vectors.coverage.length).toBeGreaterThanOrEqual(80);
    expect(vectors.combined.length).toBeGreaterThan(0);
    expect(vectors.built.length).toBeGreaterThanOrEqual(12);
    const has = (rows: { id: string }[], ids: string[], label: string) => {
      const present = new Set(rows.map((row) => row.id));
      expect(ids.filter((id) => !present.has(id)), `${label} の不足 id`).toStrictEqual([]);
      expect(present.size, `${label} の id が重複`).toBe(rows.length);
    };
    const groups = (rows: { group: string }[], minimum: Record<string, number>, label: string) => {
      for (const [group, count] of Object.entries(minimum)) {
        expect(rows.filter((row) => row.group === group).length, `${label} ${group}`).toBeGreaterThanOrEqual(count);
      }
    };
    has(vectors.coverage, Array.from({ length: 15 }, (_, i) => `PA${i + 1}`), "coverage anchor");
    groups(vectors.coverage, {
      anchor: 15, grid: 30, ramp: 18, exact: 12, "square-equal": 24, order: 8, evenodd: 6, degenerate: 12,
    }, "coverage");
    for (const [name, count] of [["combined に custom 8 枚", 8]] as const) {
      expect(vectors.combined.some((row) => row.masks.length === count && row.masks.every((m) => m.shape === "custom")), name).toBe(true);
    }
    has(vectors.normalize, [
      "poly_basic", "poly_clamped", "poly_neg_zero", "poly_feather_clamped", "poly_ignores_box_fields", "poly_ignores_rotation_keyframes",
      "poly_17_points_kept", "points_not_array_skipped", "points_two_skipped", "point_nan_skips_mask", "point_string_skips_mask",
      "point_tuple_skips_mask", "point_null_skips_mask", "feather_nan_skipped", "legacy_custom_skipped", "mixed_order_kept",
    ], "normalize");
    has(vectors.plans.valid, [
      "poly_min3", "poly_max16", "poly_total32", "poly_bounds_0_100", "poly_neg_zero", "poly_exponent", "poly_key_order_any",
      "poly_duplicate_points", "poly_collinear", "poly_self_intersecting", "dup_points_last_wins", "mixed_box_and_poly",
      "poly_with_key_mask", "overlay_layer_poly", "poly_with_look_freeze", "poly_eight_masks",
    ], "plans.valid");
    const invalid: Record<string, string[]> = {
      keys: [
        "poly_extra_x", "poly_extra_width", "poly_extra_rotation", "poly_extra_keyframes", "poly_extra_id", "poly_missing_points",
        "poly_missing_feather", "rect_with_points",
      ],
      "points-shape": ["points_null", "points_object", "points_string", "points_empty", "points_two", "points_17"],
      point: [
        "point_null", "point_object", "point_len1", "point_len3", "point_string", "point_bool", "point_nested", "point_below",
        "point_above", "point_nonfinite",
      ],
      total: ["total_33"],
      requires: ["req_missing_poly", "req_extra_poly", "req_poly_without_fx_mask", "req_poly_no_masks"],
      dup: ["dup_points_last_invalid", "dup_shape_last_custom_with_box_keys"],
      placement: ["audio_segment_poly"],
      version: ["req_unknown_fx_mask_poly2", "req_unknown_fx_mask_custom"],
    };
    for (const [group, ids] of Object.entries(invalid)) {
      has(vectors.plans.invalid.filter((row) => row.group === group), ids, `plans.invalid ${group}`);
    }
    for (const row of vectors.plans.invalid) expect(row.code, row.id).toBe(row.group === "version" ? "E_PLAN_VERSION" : "E_PLAN_INVALID");
    has(vectors.plans.v1Invalid, ["v1_poly_mask", "v1_points_null", "v1_rect_with_points", "v1_second_element_points"], "v1Invalid");
    has(vectors.plans.v1Ignored, ["v1_custom_without_points", "v1_masks_not_array", "v1_audio_points"], "v1Ignored");
    has(vectors.built, [
      "poly_only", "rect_and_poly", "poly_flip_keymask", "legacy_custom_skipped", "omit_poly_only_v1", "omit_poly_keeps_rect",
      "omit_key_mask_keeps_poly", "omit_fx_mask", "overlay_poly", "look_split_freeze_poly", "ramp_pieces_poly", "timeline_offset_poly",
    ], "built");
    has(vectors.builtErrors, [
      "points_17", "total_33", "nine_masks_with_poly", "mask_limit_before_point_limit", "keyframe_limit_before_point_limit",
    ], "builtErrors");
    groups(vectors.raster, { sharp: 1, feather: 1, inverted: 1, offset_rect: 1, concave: 1, sixteen: 1, multi: 1 }, "raster");
  });
});
