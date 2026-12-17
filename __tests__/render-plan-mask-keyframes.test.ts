/// <reference types="vite/client" />
/**
 * key.mask(マスクの位置・サイズ・回転のキーフレーム)R3 受け入れテスト(凍結対象): KM-J-01〜18。
 * 正本は R3 / S6 の SPEC `key.mask`(§3・§4・§5・§6・§7・§8・§10.1)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 公開 API は名前空間 import で読み、未実装の間は各テストが expect で失敗する(収集は落ちない)。
 * 共有ベクタ mask-keyframe-v1.json は scripts/gen-mask-keyframe-vectors.mjs が生成する(SPEC から独立に転記したもの)。
 * KM-J-08・09 は BASE でも通る PIN。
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
// SPEC §3.1 / §7 の公開型(型の witness)
// ---------------------------------------------------------------------------

type Ease = "linear" | "ease-in" | "ease-out" | "ease-in-out";
interface KeyWire { t: number; x: number; y: number; width: number; height: number; rotation: number; ease: Ease }
interface Wire {
  shape: "rectangle" | "ellipse";
  x: number;
  y: number;
  width: number;
  height: number;
  feather: number;
  inverted: boolean;
  rotation?: number;
  keyframes?: KeyWire[];
}
interface State { x: number; y: number; width: number; height: number; rotation: number }
interface KeyMaskModule {
  MASK_KEY_FEATURE: "key.mask";
  MAX_MASK_KEYFRAMES: number;
  normalizeMasks(raw: unknown, motion?: { offset: number }): Wire[] | undefined;
  maskStateAt(mask: Wire, t: number): State;
  maskCoverage(mask: Wire, u: number, v: number): number;
  maskCoverageAt(mask: Wire, u: number, v: number, t: number, aspect: number): number;
  masksAlphaAt(masks: readonly Wire[], u: number, v: number, t: number, aspect: number): number;
}

function loadMask(): KeyMaskModule {
  const mod = maskModule as unknown as Partial<KeyMaskModule>;
  expect(mod.MASK_KEY_FEATURE, "mask.ts は定数 MASK_KEY_FEATURE を export すること").toBe("key.mask");
  for (const name of ["normalizeMasks", "maskStateAt", "maskCoverage", "maskCoverageAt", "masksAlphaAt"] as const) {
    expect(typeof mod[name], `mask.ts は関数 ${name} を export すること`).toBe("function");
  }
  return mod as KeyMaskModule;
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
  capabilities: string[];
  eases: string[];
  limits: { maxKeyframes: number; rotationMin: number; rotationMax: number };
  states: { id: string; mask: Wire; t: number; out: State; exact: boolean }[];
  uniforms: { id: string }[];
  coverage: { id: string; group: string; mask: Wire; t: number; aspect: number; u: number; v: number; out: number }[];
  combined: { id: string; masks: Wire[]; t: number; aspect: number; u: number; v: number; out: number }[];
  normalize: { id: string; input: unknown; offset: number; expected: Wire[] | null }[];
  plans: {
    valid: { id: string }[];
    invalid: { id: string; group: string; code: string }[];
    v1Invalid: { id: string }[];
    v1Ignored: { id: string }[];
  };
  built: BuiltRow[];
}

const vectorPath = (name: string) => join(process.cwd(), "modules/native-export/test-vectors", name);
function loadVectors(): Vectors {
  const path = vectorPath("mask-keyframe-v1.json");
  expect(existsSync(path), "共有ベクタ mask-keyframe-v1.json がありません").toBe(true);
  return JSON.parse(readFileSync(path, "utf8"));
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const SEVENTEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "fx.mask", "geom.crop", "geom.flip", "key.mask", "key.opacity",
  "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
/** key.mask を持たない旧ネイティブ */
const SIXTEEN = SEVENTEEN.filter((name) => name !== "key.mask");
const BASE_KEYS = ["shape", "x", "y", "width", "height", "feather", "inverted"];
const KF_KEYS = ["t", "x", "y", "width", "height", "rotation", "ease"];
const STATE_KEYS = ["x", "y", "width", "height", "rotation"] as const;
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
const ek = (time: number, o: Obj = {}): Obj => ({
  id: `mk_${time}`, time, x: 0, y: 0, width: 20, height: 20, rotation: 0, easing: "linear", ...o,
});
const wk = (t: number, o: Partial<KeyWire> = {}): KeyWire => ({ t, x: 0, y: 0, width: 20, height: 20, rotation: 0, ease: "linear", ...o });
const DEFAULT_WIRE: Wire = { shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false };
/** 回転とキーフレームの両方を持つ UI のマスク */
const moving = (id = "mask_1"): Obj => mask({ rotation: 15, keyframes: [ek(1), ek(3, { x: 80, rotation: 90, easing: "ease-in" })] }, id);
const manyKeys = (count: number): Obj[] => Array.from({ length: count }, (_, i) => ek(i / 100));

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
const opacityKey = (time: number, value: number): Obj => ({ id: `o${time}`, time, property: "opacity", value, easing: "ease-out" });

const build = (raw: Obj, options?: BuildOpts): any => buildRenderPlan(raw as unknown as RawProject, S, options as never);
const json = (raw: Obj, options?: BuildOpts): string => JSON.stringify(build(raw, options));
const segsOf = (plan: any, layer = 0): any[] => plan.videoLayers[layer].segments;
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));

function mapClips(raw: Obj, edit: (clip: Obj) => void): Obj {
  const copy = plain(raw) as { tracks?: { clips?: Obj[] }[] };
  for (const t of copy.tracks ?? []) for (const c of t.clips ?? []) edit(c);
  return copy as unknown as Obj;
}
const withoutMasks = (raw: Obj): Obj => mapClips(raw, (c) => delete c.masks);
const withoutMotion = (raw: Obj): Obj =>
  mapClips(raw, (c) => {
    for (const m of (c.masks as Obj[] | undefined) ?? []) {
      delete m.rotation;
      delete m.keyframes;
    }
  });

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

describe("capabilities と定数 (KM-J-01・02)", () => {
  it("KM-J-01 ベクタの capabilities が 17 名・昇順で key.mask は index 8。回転つきマスクのプランの requires は fx.mask, key.mask の順で version 2", () => {
    const { capabilities } = loadVectors();
    expect(capabilities).toStrictEqual([...SEVENTEEN, "fx.blur", "fx.mask.poly"].sort());
    expect(capabilities).toHaveLength(19);
    expect([...capabilities].sort()).toStrictEqual(capabilities);
    expect(capabilities.indexOf("key.mask")).toBe(10);

    const plan = build(solo({ masks: [mask({ rotation: 15 })] }));
    expect(plan.requires).toStrictEqual(["fx.mask", "key.mask"]);
    expect(plan.version).toBe(2);
    expect(segsOf(plan)[0].masks).toStrictEqual([{ ...DEFAULT_WIRE, rotation: 15 }]);

    // key.mask の位置は geom.flip の直後・key.opacity の直前
    const ordered = build(solo({ masks: [mask({ rotation: 15 })], isFlippedH: true, keyframes: [opacityKey(0, 0), opacityKey(1, 100)] }));
    expect(ordered.requires).toStrictEqual(["fx.mask", "geom.flip", "key.mask", "key.opacity"]);
    // keyframes だけでも要る
    expect(build(solo({ masks: [mask({ keyframes: [ek(1)] })] })).requires).toStrictEqual(["fx.mask", "key.mask"]);
  });

  it('KM-J-02 MASK_KEY_FEATURE は "key.mask"、MAX_MASK_KEYFRAMES は 256、eases は 4 値。index からも再 export される', () => {
    const m = loadMask();
    expect(m.MASK_KEY_FEATURE).toBe("key.mask");
    expect(m.MAX_MASK_KEYFRAMES).toBe(256);
    const vectors = loadVectors();
    expect(vectors.eases).toStrictEqual(["linear", "ease-in", "ease-out", "ease-in-out"]);
    expect(vectors.limits).toStrictEqual({ maxKeyframes: 256, rotationMin: -360, rotationMax: 360 });
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    expect(index.MASK_KEY_FEATURE).toBe("key.mask");
    expect(index.MAX_MASK_KEYFRAMES).toBe(256);
    for (const name of ["normalizeMasks", "maskStateAt", "maskCoverageAt", "masksAlphaAt"] as const) {
      expect(index[name], name).toBe(m[name]);
    }
  });
});

describe("純関数 (KM-J-03〜06)", () => {
  it("KM-J-03 states[] の全件で maskStateAt が ±1e-12(exact は ===)。非有限の t は RangeError", () => {
    const { maskStateAt } = loadMask();
    const { states } = loadVectors();
    expect(states.length).toBeGreaterThanOrEqual(16);
    for (const row of states) {
      const got = maskStateAt(row.mask, row.t);
      for (const key of STATE_KEYS) {
        if (row.exact) expect(got[key] === row.out[key], `${row.id} ${key}: ${got[key]} !== ${row.out[key]}`).toBe(true);
        else expect(Math.abs(got[key] - row.out[key]), `${row.id} ${key}: ${got[key]} != ${row.out[key]}`).toBeLessThanOrEqual(1e-12);
      }
    }
    const animated = states.find((row) => row.mask.keyframes)!.mask;
    for (const t of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => maskStateAt(animated, t), `animated t=${t}`).toThrow(RangeError);
      expect(() => maskStateAt(DEFAULT_WIRE, t), `static t=${t}`).toThrow(RangeError);
    }
  });

  it("KM-J-04 coverage[] の全件で maskCoverageAt が ±1e-9(exact は ===)。aspect が 0・負・非有限なら RangeError", () => {
    const { maskCoverageAt } = loadMask();
    const { coverage } = loadVectors();
    expect(coverage.length).toBeGreaterThanOrEqual(60);
    const failures: string[] = [];
    for (const row of coverage) {
      const got = maskCoverageAt(row.mask, row.u, row.v, row.t, row.aspect);
      const ok = row.group === "exact" ? got === row.out : Math.abs(got - row.out) <= 1e-9;
      if (!ok) failures.push(`${row.id}: ${got} != ${row.out}`);
    }
    expect(failures).toStrictEqual([]);
    expect(new Set(coverage.map((row) => row.group))).toStrictEqual(new Set(["anchor", "grid", "ramp", "exact", "static-equal"]));
    for (const aspect of [0, -0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => maskCoverageAt({ ...DEFAULT_WIRE, rotation: 30 }, 0.5, 0.5, 0, aspect), `aspect=${aspect}`).toThrow(RangeError);
      expect(() => maskCoverageAt(DEFAULT_WIRE, 0.5, 0.5, 0, aspect), `static aspect=${aspect}`).toThrow(RangeError);
    }
  });

  it("KM-J-05 static-equal の全件で maskCoverageAt が maskCoverage と === で一致する", () => {
    const { maskCoverageAt, maskCoverage } = loadMask();
    const rows = loadVectors().coverage.filter((row) => row.group === "static-equal");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.mask.rotation, row.id).toBeUndefined();
      expect(row.mask.keyframes, row.id).toBeUndefined();
      const got = maskCoverageAt(row.mask, row.u, row.v, row.t, row.aspect);
      expect(got === maskCoverage(row.mask, row.u, row.v), `${row.id}: ${got}`).toBe(true);
    }
  });

  it("KM-J-06 combined[] の全件で masksAlphaAt が ±1e-9。空リストは 1", () => {
    const { masksAlphaAt } = loadMask();
    const { combined } = loadVectors();
    expect(combined.some((row) => row.masks.length === 0)).toBe(true);
    for (const row of combined) {
      const got = masksAlphaAt(row.masks, row.u, row.v, row.t, row.aspect);
      expect(Math.abs(got - row.out), `${row.id}: ${got} != ${row.out}`).toBeLessThanOrEqual(1e-9);
    }
    expect(masksAlphaAt([], 0.5, 0.5, 0, 1)).toBe(1);
    expect(masksAlphaAt([], -3, 7, 12, 16 / 9)).toBe(1);
  });
});

describe("normalizeMasks (KM-J-07・08)", () => {
  it("KM-J-07 normalize[] の全件が expected と一致し、JSON で表せない入力と順序・重複・クランプの規則を満たす", () => {
    const { normalizeMasks } = loadMask();
    for (const row of loadVectors().normalize) {
      const got = normalizeMasks(row.input, { offset: row.offset });
      if (row.expected === null) expect(got, row.id).toBeUndefined();
      else expect(got, row.id).toStrictEqual(row.expected);
    }
    const motion = { offset: 0 };
    const keysOf = (keyframes: unknown[], offset = 0) => normalizeMasks([mask({ keyframes })], { offset })![0]!.keyframes;

    // NaN / ±Infinity: rotation は出さない。キーは 1 件ずつ読み飛ばす
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(normalizeMasks([mask({ rotation: value })], motion), `rotation=${value}`).toStrictEqual([DEFAULT_WIRE]);
      for (const field of ["time", "x", "y", "width", "height", "rotation"]) {
        expect(keysOf([ek(3, { [field]: value }), ek(1)]), `${field}=${value}`).toStrictEqual([wk(1)]);
      }
    }
    // -0 は +0
    expect(normalizeMasks([mask({ rotation: -0 })], motion)).toStrictEqual([DEFAULT_WIRE]);
    const zero = keysOf([ek(1, { x: -0, y: -0, width: -0, height: -0, rotation: -0 })])![0]!;
    for (const field of STATE_KEYS) expect(Object.is(zero[field], 0), `${field} は +0`).toBe(true);
    // 疎配列の穴は読み飛ばす
    const sparse = new Array(3) as unknown[];
    sparse[1] = ek(1);
    expect(keysOf(sparse)).toStrictEqual([wk(1)]);
    // 同時刻は後勝ち(offset を足した後の t で判定)、昇順ソート
    expect(keysOf([ek(2, { x: 1 }), ek(1), ek(2, { x: 9 })], 4)).toStrictEqual([wk(5), wk(6, { x: 9 })]);
    // クランプ
    expect(keysOf([ek(1, { x: -1, y: 101, width: 1000, height: -1000, rotation: 721 })])).toStrictEqual([
      wk(1, { x: 0, y: 100, width: 100, height: 0, rotation: 360 }),
    ]);
    expect(normalizeMasks([mask({ rotation: -9999 })], motion)![0]!.rotation).toBe(-360);
    // cubic-bezier は linear(分割して増やさない)
    expect(keysOf([ek(0), ek(1, { easing: "cubic-bezier", bezier: [0.4, 0, 0.2, 1] })])).toStrictEqual([wk(0), wk(1)]);
    // t が範囲外の要素だけ脱落
    expect(keysOf([ek(-1), ek(1), ek(86_401)])).toStrictEqual([wk(1)]);
    expect(keysOf([ek(-1), ek(0)], 1)).toStrictEqual([wk(0), wk(1)]);

    // 毎回新しい配列とオブジェクトを返し、入力を書き換えない
    const input = deepFreeze([mask({ rotation: 500, keyframes: [ek(2), ek(1, { x: 200 })] })]);
    const before = plain(input);
    const first = normalizeMasks(input, motion)!;
    const second = normalizeMasks(input, motion)!;
    expect(input).toStrictEqual(before);
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    expect(first[0]!.keyframes).not.toBe(second[0]!.keyframes);
    expect(first[0]!.keyframes![0]).not.toBe(second[0]!.keyframes![0]);
  });

  it("KM-J-08 引数 1 つの normalizeMasks(raw) は rotation と keyframes を持つ入力でも 7 メンバだけを返し、入力を書き換えない", () => {
    const input = deepFreeze([moving(), mask({ rotation: 90 }, "m2")]);
    const before = plain(input);
    const got = maskModule.normalizeMasks(input)!;
    expect(got).toStrictEqual([DEFAULT_WIRE, DEFAULT_WIRE]);
    for (const element of got) expect(Object.keys(element)).toStrictEqual(BASE_KEYS);
    expect(input).toStrictEqual(before);
  });
});

describe("builder: 後方互換と built (KM-J-09・10)", () => {
  it("KM-J-09 mask-v2.json の built[] 全件で builder の出力が json とバイト同一", () => {
    const rows: BuiltRow[] = JSON.parse(readFileSync(vectorPath("mask-v2.json"), "utf8")).built;
    expect(rows.length).toBeGreaterThanOrEqual(14);
    for (const row of rows) {
      expect(JSON.stringify(buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never)), row.id).toBe(row.json);
    }
  });

  it("KM-J-10 built[] 全件がバイト同一。メンバ順は §3.2、rotation: 0 は出ない", () => {
    const rows = loadVectors().built;
    expect(rows.length).toBeGreaterThanOrEqual(6);
    for (const row of rows) {
      const plan = buildRenderPlan(plain(row.project) as unknown as RawProject, row.settings, row.options as never) as any;
      expect(JSON.stringify(plan), row.id).toBe(row.json);
      for (const layer of plan.videoLayers) {
        for (const segment of layer.segments) {
          for (const m of (segment.masks ?? []) as Wire[]) {
            const order = [...BASE_KEYS, ...(hasOwn(m, "rotation") ? ["rotation"] : []), ...(hasOwn(m, "keyframes") ? ["keyframes"] : [])];
            expect(Object.keys(m), row.id).toStrictEqual(order);
            if (hasOwn(m, "rotation")) expect(m.rotation, `${row.id}: rotation 0 は出さない`).not.toBe(0);
            for (const k of m.keyframes ?? []) expect(Object.keys(k), row.id).toStrictEqual(KF_KEYS);
          }
        }
      }
    }
    expect(json(solo({ masks: [mask({ rotation: 0 })] }))).toBe(json(solo({ masks: [mask()] })));
  });
});

describe("builder: 時刻・分割・omit・上限 (KM-J-11〜15)", () => {
  it("KM-J-11 t は offset + time。範囲外の要素は落ち、セグメント外の t は残る", () => {
    const project = stack(vtrack("v1", [
      clip("c1"),
      clip("c2", { sourceUri: URI_B, timelineOffset: 4, masks: [mask({ keyframes: [ek(-5), ek(-4), ek(-1), ek(1), ek(20), ek(86_396), ek(86_397)] })] }),
    ]));
    const segments = segsOf(build(project));
    expect(segments[1].masks[0].keyframes.map((k: KeyWire) => k.t)).toStrictEqual([0, 3, 5, 24, 86_400]);
  });

  it("KM-J-12 ramp の全 piece・freeze の still・look 分割の全 run が等しい masks を持ち、互いに独立。freeze があっても t は同じ", () => {
    const projects: [string, Obj][] = [
      ["ramp", solo({ speedRamp: LIN, masks: [moving()] })],
      ["ramp + freeze still", solo({ speedRamp: LIN, freezeFrameAt: 1.5, masks: [moving()] })],
      ["look split", { ...solo({ crop: CROP, masks: [moving()] }), adjustmentLayers: [warm("w", 1, 3)] }],
      ["look split + freeze", { ...solo({ freezeFrameAt: 2, masks: [moving()] }), adjustmentLayers: [warm("w", 1, 3)] }],
    ];
    const expected: Wire[] = [{ ...DEFAULT_WIRE, rotation: 15, keyframes: [wk(1), wk(3, { x: 80, rotation: 90, ease: "ease-in" })] }];
    for (const [label, project] of projects) {
      const segments = segsOf(build(project));
      expect(segments.length, label).toBeGreaterThanOrEqual(2);
      for (const s of segments) expect(s.masks, `${label} [${s.start}, ${s.end})`).toStrictEqual(expected);
      expect(new Set(segments.map((s) => s.masks)).size, `${label}: 配列が共有されている`).toBe(segments.length);
      const elements = segments.flatMap((s) => s.masks);
      expect(new Set(elements).size, `${label}: 要素が共有されている`).toBe(elements.length);
      expect(new Set(elements.map((m: Wire) => m.keyframes)).size, `${label}: keyframes 配列が共有されている`).toBe(elements.length);
      const keys = elements.flatMap((m: Wire) => m.keyframes!);
      expect(new Set(keys).size, `${label}: キー要素が共有されている`).toBe(keys.length);
      segments[0].masks[0].keyframes[0].x = 77;
      for (const s of segments.slice(1)) expect(s.masks, `${label}: 書き換えが伝わる`).toStrictEqual(expected);
    }
    const frozen = segsOf(build(solo({ freezeFrameAt: 1, masks: [moving()] })));
    expect(frozen[0].freeze).toStrictEqual({ at: 1 });
    expect(frozen[0].masks).toStrictEqual(expected);
  });

  it("KM-J-13 omit は §5.3 の表どおり", () => {
    const project = pip({ masks: [moving()], crop: CROP }, { masks: [mask({ rotation: -30 })] });
    const full = build(project);
    expect(full.requires).toContain("key.mask");

    const noKey = build(project, { omit: ["key.mask"] });
    expect(JSON.stringify(noKey)).toBe(json(withoutMotion(project)));
    expect(noKey.requires).toContain("fx.mask");
    expect(noKey.requires).not.toContain("key.mask");
    expect(segsOf(noKey, 1)[0].masks).toStrictEqual([DEFAULT_WIRE]);

    const noMask = build(project, { omit: ["fx.mask"] });
    const text = JSON.stringify(noMask);
    expect(text).not.toContain('"masks"');
    expect(text).not.toContain("fx.mask");
    expect(text).not.toContain("key.mask");
    expect(text).toBe(json(withoutMasks(project)));

    const v1 = JSON.stringify(build(project, { omit: "v2" }));
    expect(v1).not.toContain('"masks"');
    expect(v1).not.toContain("key.mask");

    const noCrop = build(project, { omit: ["geom.crop"] });
    expect(noCrop.requires).toContain("key.mask");
    expect(segsOf(noCrop, 1)[0].masks[0].keyframes).toHaveLength(2);
    expect(segsOf(noCrop, 0)[0].masks[0].rotation).toBe(-30);
  });

  it("KM-J-14 256 件は成功、異なる時刻の 257 件は MASK_KEYFRAME_LIMIT。omit と重複の畳み込みでは投げない", () => {
    const ok = segsOf(build(solo({ masks: [mask({ keyframes: manyKeys(256) })] })));
    expect(ok[0].masks[0].keyframes).toHaveLength(256);

    const over = solo({ masks: [mask({ keyframes: manyKeys(257) })] });
    const error = thrown(() => build(over));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("MASK_KEYFRAME_LIMIT");
    // 2 つ目のマスクだけが超えても投げる
    expect(thrown(() => build(solo({ masks: [mask(), mask({ keyframes: manyKeys(257) }, "m2")] }))).code).toBe("MASK_KEYFRAME_LIMIT");
    for (const omit of [["key.mask"], ["fx.mask"], "v2"] as const) {
      expect(() => build(over, { omit }), `omit ${String(omit)}`).not.toThrow();
    }
    const folded = Array.from({ length: 400 }, (_, i) => ek((i % 200) / 100, { x: i % 100 }));
    expect(segsOf(build(solo({ masks: [mask({ keyframes: folded })] })))[0].masks[0].keyframes).toHaveLength(200);
  });

  it("KM-J-15 hidden トラックと完全に隠れたクリップの回転マスクは key.mask を要求しない", () => {
    loadMask();
    const masks = [moving(), mask({ rotation: 45 }, "m2")];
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
      expect(plan.requires ?? [], label).not.toContain("key.mask");
    }
    expect(build(pip({ masks })).requires, "対照: 見えるクリップは要求する").toContain("key.mask");
  });
});

describe("交渉・エラー表示・生成器 (KM-J-16〜18)", () => {
  const project = () => solo({ masks: [moving()] }) as unknown as VideoProject;

  it('KM-J-16 16 名のネイティブは E_UNSUPPORTED_FEATURE で missing は ["key.mask"]。17 名なら実行され planJson がプランと一致', async () => {
    const plan = buildRenderPlan(project(), S);
    expect(plan.requires, "前提: builder は key.mask を要求する").toStrictEqual(["fx.mask", "key.mask"]);

    const old = createHarness(SIXTEEN);
    const error = await old.run(project()).then(
      () => {
        throw new Error("expected rejection but promise resolved");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ExportError);
    expect(error).toBeInstanceOf(ExportUnsupportedError);
    expect((error as ExportUnsupportedError).missing).toStrictEqual(["key.mask"]);
    old.expectUntouched();
    expect(old.runner.isRunning()).toBe(false);

    const current = createHarness(SEVENTEEN);
    await expect(current.run(project())).resolves.toBe("asset://saved/1");
    expect(current.exportCalls).toHaveLength(1);
    expect(JSON.parse(current.exportCalls[0]!.planJson)).toStrictEqual(plain(plan));

    // 省いて続行: 静的マスクとして書き出せる
    await expect(old.run(project(), { omit: ["key.mask"] })).resolves.toBe("asset://saved/1");
    expect(old.exportCalls).toHaveLength(1);
    expect(old.exportCalls[0]!.planJson).not.toContain('"keyframes"');
    expect(old.exportCalls[0]!.planJson).not.toContain("key.mask");
    expect(old.exportCalls[0]!.planJson).toContain("fx.mask");
  });

  it("KM-J-17 MASK_KEYFRAME_LIMIT の文言と canRetry: false。realtime preview は build-error を返す", () => {
    const error = new PlanError("MASK_KEYFRAME_LIMIT" as never);
    expect(error.missing).toBeUndefined();
    expect(formatExportError(error)).toStrictEqual({
      title: "マスクのキーフレームが多すぎます",
      message: "1 つのマスクに打てるキーフレームは 256 個までです。",
      recoveryHint: "使わないキーフレームを削除してから、もう一度お試しください。",
      canRetry: false,
    });
    const source = readFileSync(join(process.cwd(), "lib/preview/realtime-preview.ts"), "utf8");
    expect(source).toMatch(/MASK_KEYFRAME_LIMIT:\s*"build-error"/);
    const over = solo({ masks: [mask({ keyframes: manyKeys(257) })] }) as unknown as VideoProject;
    const result = buildRealtimePreviewPlan(over, {
      buildPlan: (p, s, o) => buildRenderPlan(p as unknown as RawProject, s, o),
      capabilities: [...SEVENTEEN, "preview.base", "preview.speed"],
    });
    expect(result).toStrictEqual({ ok: false, reason: "build-error", missing: [] });
    const exportScreen = readFileSync(join(process.cwd(), "app/export.tsx"), "utf8");
    expect(exportScreen).toMatch(/"key\.mask":\s*"マスクのアニメーション・回転"/);
  });

  it("KM-J-18 生成器の --check が終了コード 0 で、§8 の必須 id がすべて存在する", () => {
    expect(() =>
      execFileSync(process.execPath, [join(process.cwd(), "scripts/gen-mask-keyframe-vectors.mjs"), "--check"], { stdio: "pipe" }),
    ).not.toThrow();
    const vectors = loadVectors();
    expect(vectors.states.length).toBeGreaterThanOrEqual(16);
    expect(vectors.uniforms.length).toBeGreaterThan(0);
    expect(vectors.coverage.length).toBeGreaterThanOrEqual(60);
    expect(vectors.built.length).toBeGreaterThanOrEqual(6);
    const has = (rows: { id: string }[], ids: string[], label: string) => {
      const present = new Set(rows.map((row) => row.id));
      expect(ids.filter((id) => !present.has(id)), `${label} の不足 id`).toStrictEqual([]);
    };
    has(vectors.states, [
      "spec_t1_linear", "spec_t2_linear", "spec_t3_linear", "spec_t3_ease-in", "spec_t3_ease-out", "spec_t2.5_ease-in-out",
      "spec_t3.5_ease-in-out", "spec_t4_linear", "spec_t5_linear", "single_t2", "three_at_middle", "static_rotated", "static_unrotated",
      "width_zero_at_key",
    ], "states");
    has(vectors.coverage, [
      "A1a", "A1b", "A2a", "A2b", "A2c", "A2d", "A2a_aspect1", "A2d_aspect1", "A3a", "A3b", "A3c", "A4", "A5", "A5_inverted", "A6",
      "A6_inverted",
    ], "coverage anchor");
    has(vectors.plans.valid, [
      "rot_only", "rot_zero", "rot_neg_zero", "rot_bounds", "kf_single", "kf_four_eases", "kf_256", "kf_with_base_rotation",
      "kf_exponent", "kf_neg_zero", "kf_key_order_any", "dup_keyframes_last_wins", "dup_inner_last_wins", "mixed_static_and_animated",
      "kf_outside_segment", "kf_with_freeze", "overlay_layer_kf",
    ], "plans.valid");
    has(vectors.plans.invalid, [
      "rot_null", "rot_string", "rot_bool", "rot_array", "rot_above", "rot_below", "rot_nonfinite", "kf_null", "kf_object", "kf_empty",
      "kf_257", "kf_entry_null", "kf_entry_array", "kf_entry_number", "kf_missing_t", "kf_missing_x", "kf_missing_rotation",
      "kf_missing_ease", "kf_extra_id", "kf_segment_key_shape", "kf_t_negative", "kf_t_above", "kf_t_string", "kf_t_bool",
      "kf_t_nonfinite", "kf_x_below", "kf_x_above", "kf_y_string", "kf_width_above", "kf_height_bool", "kf_rot_above", "kf_rot_below",
      "kf_ease_bezier", "kf_ease_case", "kf_ease_number", "kf_ease_empty", "kf_t_equal", "kf_t_descending", "mask_extra_angle",
      "req_missing_for_rotation", "req_missing_for_keyframes", "req_extra_key_mask", "req_key_mask_without_fx_mask",
      "req_key_mask_no_masks", "dup_keyframes_last_invalid", "dup_rotation_last_invalid", "req_unknown_feature",
    ], "plans.invalid");
    for (const row of vectors.plans.invalid) expect(row.code === "E_PLAN_VERSION", row.id).toBe(row.group === "version");
    has(vectors.plans.v1Invalid, ["v1_mask_rotation", "v1_mask_keyframes", "v1_mask_keyframes_null", "v1_second_element_rotation"], "v1Invalid");
    has(vectors.plans.v1Ignored, ["v1_masks_static", "v1_masks_not_array", "v1_mask_extra_angle", "v1_audio_mask_rotation"], "v1Ignored");
    has(vectors.built, ["static_only", "rotation_only", "keyframes", "timeline_offset", "omit_key_mask", "look_split_freeze"], "built");
  });
});
