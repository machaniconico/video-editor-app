/// <reference types="vite/client" />
/**
 * G004 不透明度キーフレーム R3 受け入れテスト(凍結対象): builder の正規化・補間・wire 出力。
 * 正本は SPEC `.omc/plans/keyframe-opacity-preview-spec.md` §3 と §10.1(KO-NRM / KO-INT / KO-PAR / KO-BLD / KO-VEC)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/opacity.ts が無い間は、各テストが公開 API の expect で失敗する。
 * 「何も出さない」ことを確かめるテストも、先に loadOpacity() を通すので実装前に RED になる。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { interpolateKeyframes, type Keyframe } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// SPEC §3 の公開型(型の witness)
// ---------------------------------------------------------------------------

type KeyEase = "linear" | "ease-in" | "ease-out" | "ease-in-out";

interface OpacityKey {
  prop: "opacity";
  t: number;
  v: number;
  ease: KeyEase;
}

interface OpacityModule {
  normalizeOpacityKeys: (raw: unknown, clipOffset: number) => OpacityKey[];
  opacityAt: (keys: readonly OpacityKey[], t: number) => number;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/opacity.ts";
const opacityModules = import.meta.glob<Partial<OpacityModule>>("../lib/render-plan/opacity.ts", { eager: true });

function loadOpacity(): OpacityModule {
  const mod = opacityModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/opacity.ts がありません").toBeDefined();
  expect(typeof mod?.normalizeOpacityKeys, "opacity.ts は関数 normalizeOpacityKeys を export すること").toBe("function");
  expect(typeof mod?.opacityAt, "opacity.ts は関数 opacityAt を export すること").toBe("function");
  const index = renderPlanIndex as unknown as Record<string, unknown>;
  expect(index.normalizeOpacityKeys, "lib/render-plan/index.ts は normalizeOpacityKeys を再 export すること").toBe(
    mod?.normalizeOpacityKeys,
  );
  expect(index.opacityAt, "lib/render-plan/index.ts は opacityAt を再 export すること").toBe(mod?.opacityAt);
  return mod as OpacityModule;
}

const normalize = (raw: unknown, clipOffset: number): OpacityKey[] => loadOpacity().normalizeOpacityKeys(raw, clipOffset);
const alphaAt = (keys: readonly OpacityKey[], t: number): number => loadOpacity().opacityAt(keys, t);

// ---------------------------------------------------------------------------
// 共通フィクスチャ(SPEC §10)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T = "2026-01-01T00:00:00.000Z";

const base = (o: Obj = {}): Obj => ({
  id: "p1",
  title: "t",
  videoUri: "file:///a.mp4",
  thumbnailUri: null,
  duration: 10,
  createdAt: T,
  updatedAt: T,
  trimStart: 0,
  trimEnd: 10,
  filter: null,
  textOverlay: null,
  textOverlays: [],
  bgmTrack: null,
  speed: 1,
  frameLayout: "single",
  frameSlots: [],
  tracks: [],
  ...o,
});

const clip = (id: string, o: Obj = {}): Obj => ({
  id,
  sourceUri: "file:///a.mp4",
  name: id,
  duration: 10,
  trimStart: 0,
  trimEnd: 10,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...o,
});

const vtrack = (clips: Obj[], o: Obj = {}): Obj => ({
  id: "v1",
  type: "video",
  label: "V1",
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#000",
  isHidden: false,
  ...o,
});

const kf = (time: number, value: number, easing: unknown, property = "opacity"): Obj => ({
  id: "kf_" + time,
  time,
  property,
  value,
  easing,
});

const FADE = (): Obj[] => [kf(0, 0, "ease-out"), kf(1, 100, "ease-out")];

const KA: OpacityKey[] = [
  { prop: "opacity", t: 1, v: 0, ease: "ease-out" },
  { prop: "opacity", t: 2, v: 1, ease: "ease-out" },
];

const CANON_CLIP: Obj = { sourceUri: "file:///white.mp4", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1 };

/** CANON。`clipOverrides` と `rootOverrides` は派生フィクスチャ用 */
const canon = (clipOverrides: Obj = {}, rootOverrides: Obj = {}): Obj =>
  base({ tracks: [vtrack([clip("c1", { ...CANON_CLIP, keyframes: FADE(), ...clipOverrides })])], ...rootOverrides });

/** `keyframes` キーそのものを持たない CANON */
const canonPlain = (): Obj => base({ tracks: [vtrack([clip("c1", { ...CANON_CLIP })])] });

const ZERO_ADJ = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

type Options = { omit?: readonly string[] | "v2" };
const build = (raw: Obj, options?: Options): any => buildRenderPlan(raw as unknown as RawProject, S, options);
const segmentsOf = (plan: any): any[] => plan.videoLayers[0].segments;
const segmentOf = (plan: any, clipId: string): any => segmentsOf(plan).find((s) => s.clipId === clipId);
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** KO-NRM-02 の入力。KO-BLD-11 でも使う */
const MIXED_INVALID = (): unknown[] => [
  null,
  [],
  "x",
  kf(0, 50, "linear", "scale"),
  { property: "opacity", time: "0", value: 0, easing: "linear" },
  kf(Number.NaN, 10, "linear"),
  kf(1, Number.POSITIVE_INFINITY, "linear"),
  kf(0.5, 40, "linear"),
];

const key = (t: number, v: number, ease: KeyEase = "linear"): OpacityKey => ({ prop: "opacity", t, v, ease });

const EASES: KeyEase[] = ["linear", "ease-in", "ease-out", "ease-in-out"];

/** シード固定の PRNG(mulberry32) */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// KO-NRM
// ---------------------------------------------------------------------------

describe("normalizeOpacityKeys (KO-NRM)", () => {
  it("KO-NRM-01 配列でない入力は空", () => {
    for (const raw of [null, undefined, {}, "x", 5]) {
      expect(normalize(raw, 0), String(raw)).toStrictEqual([]);
    }
  });

  it("KO-NRM-02 opacity の有限な数値だけを拾う", () => {
    expect(normalize(MIXED_INVALID(), 0)).toStrictEqual([{ prop: "opacity", t: 0.5, v: 0.4, ease: "linear" }]);
  });

  it("KO-NRM-03 値は 0..100 に収めて比率にする", () => {
    const keys = normalize([kf(0, -20, "linear"), kf(1, 37, "linear"), kf(2, 250, "linear")], 0);
    expect(keys.map((k) => k.v)).toStrictEqual([0, 0.37, 1]);
  });

  it("KO-NRM-04 未知の easing は linear", () => {
    const missing = { id: "kf_3", time: 3, property: "opacity", value: 50 };
    const unknown = normalize([kf(0, 50, "bounce"), kf(1, 50, null), kf(2, 50, 5), missing], 0);
    expect(unknown.map((k) => k.ease)).toStrictEqual(["linear", "linear", "linear", "linear"]);

    const known = normalize(EASES.map((ease, i) => kf(i, 50, ease)), 0);
    expect(known.map((k) => k.ease)).toStrictEqual(EASES);
  });

  it("KO-NRM-05 時刻は offset を足した絶対秒、表現できないものだけ落とす", () => {
    expect(normalize([kf(0.5, 0, "linear")], 1).map((k) => k.t), "(a)").toStrictEqual([1.5]);
    expect(normalize([kf(-0.5, 0, "linear"), kf(1, 50, "linear")], 1).map((k) => k.t), "(b)").toStrictEqual([0.5, 2]);
    expect(normalize([kf(-0.5, 0, "linear"), kf(1, 50, "linear")], 0).map((k) => k.t), "(c)").toStrictEqual([1]);
    expect(normalize([kf(1, 0, "linear")], 86400), "(d)").toStrictEqual([]);
    expect(normalize([kf(100, 0, "linear")], 1).map((k) => k.t), "(e)").toStrictEqual([101]);
  });

  it("KO-NRM-06 安定ソートし、同時刻は後ろを残す", () => {
    expect(normalize([kf(1, 10, "linear"), kf(0, 20, "ease-in"), kf(1, 30, "ease-out")], 0)).toStrictEqual([
      { prop: "opacity", t: 0, v: 0.2, ease: "ease-in" },
      { prop: "opacity", t: 1, v: 0.3, ease: "ease-out" },
    ]);
  });

  it("KO-NRM-07 全キーが 100% なら出さない", () => {
    expect(normalize([kf(0, 100, "linear")], 0)).toStrictEqual([]);
    expect(normalize([kf(0, 100, "linear"), kf(1, 150, "linear")], 0)).toStrictEqual([]);
    expect(normalize([kf(0.5, 40, "linear")], 0)).toHaveLength(1);
  });

  it("KO-NRM-08 純粋で、余分なキーも -0 も出さない", () => {
    const { normalizeOpacityKeys } = loadOpacity();
    const input = deepFreeze([kf(-0, -0, "linear")]);
    const before = JSON.stringify(input);
    const now = vi.spyOn(Date, "now");
    const random = vi.spyOn(Math, "random");
    try {
      const keys = normalizeOpacityKeys(input, 0);
      expect(now).toHaveBeenCalledTimes(0);
      expect(random).toHaveBeenCalledTimes(0);
      expect(keys).toHaveLength(1);
      for (const k of keys) expect(Object.keys(k)).toStrictEqual(["prop", "t", "v", "ease"]);
      expect(Object.is(keys[0]!.t, 0), "t は +0").toBe(true);
      expect(Object.is(keys[0]!.v, 0), "v は +0").toBe(true);
      expect(keys[0]).not.toBe(input[0]);
    } finally {
      now.mockRestore();
      random.mockRestore();
    }
    expect(JSON.stringify(input)).toBe(before);
    expect(Object.is(input[0]!.time, -0), "入力の -0 は変えない").toBe(true);
  });
});

// ---------------------------------------------------------------------------
// KO-INT / KO-PAR
// ---------------------------------------------------------------------------

describe("opacityAt (KO-INT / KO-PAR)", () => {
  it("KO-INT-01 代表フィクスチャの値", () => {
    const table: [number, number][] = [
      [0.5, 0], [1, 0], [1.25, 0.4375], [1.5, 0.75], [1.75, 0.9375], [2, 1], [2.5, 1],
    ];
    for (const [t, want] of table) expect(alphaAt(KA, t), `T=${t}`).toBe(want);
  });

  it("KO-INT-02 4 種の easing", () => {
    const table: [KeyEase, number[]][] = [
      ["linear", [0.25, 0.5, 0.75]],
      ["ease-in", [0.0625, 0.25, 0.5625]],
      ["ease-out", [0.4375, 0.75, 0.9375]],
      ["ease-in-out", [0.125, 0.5, 0.875]],
    ];
    for (const [ease, wants] of table) {
      const keys = [key(0, 0), key(1, 1, ease)];
      [0.25, 0.5, 0.75].forEach((t, i) => expect(alphaAt(keys, t), `${ease} T=${t}`).toBe(wants[i]));
    }
  });

  it("KO-INT-03 easing は後ろ側のキーのものを使う", () => {
    expect(alphaAt([key(0, 0, "ease-in"), key(2, 1, "linear")], 1)).toBe(0.5);
    expect(alphaAt([key(0, 0, "linear"), key(2, 1, "ease-in")], 1)).toBe(0.25);
  });

  it("KO-INT-04 3 キーと半開区間", () => {
    const keys = [key(0, 1), key(1, 0), key(2, 1, "ease-in")];
    expect(alphaAt(keys, 0.5)).toBe(0.5);
    expect(Object.is(alphaAt(keys, 1), 0), "T=1 はキーの値そのもの").toBe(true);
    expect(alphaAt(keys, 1.5)).toBe(0.25);
  });

  it("KO-INT-05 端の外は端の値、空は 1、1 キーは定数", () => {
    expect(alphaAt(KA, -5)).toBe(0);
    expect(alphaAt(KA, 1e6)).toBe(1);
    expect(alphaAt([], 0)).toBe(1);
    for (const t of [0, 3, 9]) expect(alphaAt([key(3, 0.4)], t), `T=${t}`).toBe(0.4);
  });

  it("KO-INT-06 非有限・非数の T は RangeError", () => {
    const { opacityAt } = loadOpacity();
    const bad: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1", null, undefined];
    for (const t of bad) {
      expect(() => opacityAt(KA, t as number), String(t)).toThrow(RangeError);
      // T の検査は空配列の判定より先(§3.3 の順)
      expect(() => opacityAt([], t as number), `empty ${String(t)}`).toThrow(RangeError);
    }
  });

  it("KO-INT-07 結果は常に 0..1", () => {
    const { opacityAt } = loadOpacity();
    const random = prng(0x0707);
    for (let group = 0; group < 200; group++) {
      const keys: OpacityKey[] = [];
      let t = random() * 2;
      const count = 1 + Math.floor(random() * 6);
      for (let i = 0; i < count; i++) {
        const pick = random();
        const v = pick < 0.15 ? 0 : pick < 0.3 ? 1 : random();
        keys.push(key(t, v, EASES[Math.floor(random() * 4)]));
        t += 0.001 + random() * 1.5;
      }
      for (let i = 0; i < 20; i++) {
        const at = i < keys.length ? keys[i]!.t : -1 + random() * (t + 2);
        const alpha = opacityAt(keys, at);
        expect(Number.isFinite(alpha), `group ${group} T=${at}`).toBe(true);
        expect(alpha, `group ${group} T=${at}`).toBeGreaterThanOrEqual(-1e-12);
        expect(alpha, `group ${group} T=${at}`).toBeLessThanOrEqual(1 + 1e-12);
      }
    }
  });

  it("KO-PAR-01 既存 interpolateKeyframes と一致", () => {
    const { normalizeOpacityKeys, opacityAt } = loadOpacity();
    const random = prng(0x1001);
    let compared = 0;
    for (let group = 0; group < 200; group++) {
      const kfs: Keyframe[] = [];
      let time = random() * 2;
      const count = 1 + Math.floor(random() * 6);
      for (let i = 0; i < count; i++) {
        const value = random() < 0.3 ? Math.floor(random() * 101) : random() * 100;
        kfs.push({ id: `g${group}k${i}`, time, property: "opacity", value, easing: EASES[Math.floor(random() * 4)]! });
        time += 0.01 + random() * 1.5;
      }
      const keys = normalizeOpacityKeys(kfs, 0);
      for (let i = 0; i < 20; i++) {
        const at = i < kfs.length ? kfs[i]!.time : -0.5 + random() * (time + 1);
        const got = opacityAt(keys, at) * 100;
        const want = interpolateKeyframes(kfs, "opacity", at);
        expect(Math.abs(got - want), `group ${group} t=${at}: ${got} vs ${want}`).toBeLessThanOrEqual(1e-9);
        compared++;
      }
    }
    expect(compared).toBe(4000);

    const fade = FADE() as unknown as Keyframe[];
    expect(interpolateKeyframes(fade, "opacity", 0.5)).toBe(75);
    expect(opacityAt(normalizeOpacityKeys(fade, 0), 0.5) * 100).toBe(75);
  });
});

// ---------------------------------------------------------------------------
// KO-BLD
// ---------------------------------------------------------------------------

describe("buildRenderPlan と不透明度キーフレーム (KO-BLD)", () => {
  it("KO-BLD-01 代表フィクスチャのプラン", () => {
    loadOpacity();
    const plan = build(canon());
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["key.opacity"]);
    expect(plan.output.durationSec).toBe(3);
    expect(JSON.stringify(segmentsOf(plan)[0])).toBe(
      '{"clipId":"c1","uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"fit":"contain","keyframes":[{"prop":"opacity","t":1,"v":0,"ease":"ease-out"},{"prop":"opacity","t":2,"v":1,"ease":"ease-out"}]}',
    );
    expect(Object.keys(plan)).toStrictEqual(["version", "requires", "output", "videoLayers", "audioLayers", "texts"]);
  });

  it("KO-BLD-02 キーフレームは version・requires・keyframes 以外を変えない", () => {
    loadOpacity();
    const keyed = build(canon());
    expect(keyed.version).toBe(2);
    expect(keyed.requires).toStrictEqual(["key.opacity"]);
    expect(segmentsOf(keyed)[0].keyframes).toStrictEqual(KA);
    delete keyed.requires;
    delete segmentsOf(keyed)[0].keyframes;
    keyed.version = 1;
    expect(JSON.stringify(keyed)).toBe(JSON.stringify(build(canonPlain())));
  });

  it("KO-BLD-03 omit", () => {
    loadOpacity();
    expect(segmentsOf(build(canon()))[0].keyframes, "前提: omit なしでは出る").toStrictEqual(KA);
    const plain = JSON.stringify(build(canonPlain()));
    expect(JSON.stringify(build(canon(), { omit: ["key.opacity"] }))).toBe(plain);
    expect(JSON.stringify(build(canon(), { omit: "v2" }))).toBe(plain);
  });

  it("KO-BLD-04 4 機能の並びと segment のキー順", () => {
    loadOpacity();
    const plan = build(
      canon(
        { crop: { top: 10, right: 0, bottom: 0, left: 0 }, isFlippedH: true },
        { colorAdjustments: { ...ZERO_ADJ, saturation: -100 } },
      ),
    );
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "key.opacity", "look.lut33"]);
    expect(Object.keys(segmentsOf(plan)[0]).slice(-4)).toStrictEqual(["fit", "geom", "keyframes", "look"]);
  });

  it("KO-BLD-05 他のプロパティだけなら何も出さない", () => {
    loadOpacity();
    const plan = build(canon({ keyframes: [kf(0, 50, "linear", "scale"), kf(0, 10, "linear", "x")] }), { omit: ["key.transform"] });
    expect(plan.version).toBe(1);
    expect(JSON.stringify(plan)).toBe(JSON.stringify(build(canonPlain())));
  });

  it("KO-BLD-06 混在では opacity だけ出る", () => {
    loadOpacity();
    const plan = build(canon({ keyframes: [...FADE(), kf(0, 50, "linear", "scale")] }), { omit: ["key.transform"] });
    expect(segmentsOf(plan)[0].keyframes).toStrictEqual(KA);
  });

  it("KO-BLD-07 キーフレームは持ち主の segment にだけ付く", () => {
    loadOpacity();
    const plan = build(
      base({ tracks: [vtrack([clip("A", { trimEnd: 1 }), clip("B", { timelineOffset: 1, trimEnd: 2, keyframes: FADE() })])] }),
    );
    expect(hasOwn(segmentOf(plan, "A"), "keyframes")).toBe(false);
    expect(segmentOf(plan, "B").keyframes).toStrictEqual(KA);
  });

  it("KO-BLD-08 頭を削られたクリップでも時刻は付け替えない", () => {
    loadOpacity();
    const plan = build(
      base({ tracks: [vtrack([clip("A", { trimEnd: 2 }), clip("B", { timelineOffset: 1, trimEnd: 3, keyframes: FADE() })])] }),
    );
    expect(segmentOf(plan, "B").start, "前提: B は頭を削られる").toBe(2);
    expect(segmentOf(plan, "B").keyframes).toStrictEqual(KA);
  });

  it("KO-BLD-09 segment にならないクリップは機能を要求しない", () => {
    loadOpacity();
    const cases: [string, Obj][] = [
      [
        "(a) 完全に覆われたクリップ",
        base({ tracks: [vtrack([clip("A", { trimEnd: 5 }), clip("B", { timelineOffset: 1, trimEnd: 2, keyframes: FADE() })])] }),
      ],
      [
        "(b) 非表示の video トラック",
        base({
          tracks: [
            vtrack([clip("hidden", { keyframes: FADE() })], { id: "v0", isHidden: true }),
            vtrack([clip("c1")]),
          ],
        }),
      ],
      ["(c) ルートからの旧フォールバック", base({ tracks: [], keyframes: FADE() })],
    ];
    for (const [label, raw] of cases) {
      const plan = build(raw);
      expect(plan.version, label).toBe(1);
      expect(hasOwn(plan, "requires"), label).toBe(false);
      expect(segmentsOf(plan).length, label).toBeGreaterThan(0);
      for (const segment of segmentsOf(plan)) expect(hasOwn(segment, "keyframes"), label).toBe(false);
    }
  });

  it("KO-BLD-10 offset の正規化に従う", () => {
    loadOpacity();
    for (const timelineOffset of [-3, Number.NaN, null]) {
      const plan = build(base({ tracks: [vtrack([clip("c1", { timelineOffset, keyframes: FADE() })])] }));
      const segment = segmentsOf(plan)[0];
      expect(segment.start, String(timelineOffset)).toBe(0);
      expect(segment.keyframes?.map((k: OpacityKey) => k.t), String(timelineOffset)).toStrictEqual([0, 1]);
    }
  });

  it("KO-BLD-11 JSON 往復で同値、null と NaN を含まない", () => {
    loadOpacity();
    const plan = build(base({ tracks: [vtrack([clip("c1", { keyframes: MIXED_INVALID() })])] }), { omit: ["key.transform"] });
    const keyframes = segmentsOf(plan)[0].keyframes;
    expect(keyframes).toStrictEqual([{ prop: "opacity", t: 0.5, v: 0.4, ease: "linear" }]);
    expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
    expect(JSON.stringify(keyframes)).not.toContain("null");
    for (const k of keyframes) {
      expect(Number.isFinite(k.t)).toBe(true);
      expect(Number.isFinite(k.v)).toBe(true);
    }
  });

  it("KO-BLD-12 純粋・決定的", () => {
    loadOpacity();
    const input = deepFreeze(canon());
    const before = JSON.stringify(input);
    const first = build(input);
    const second = build(input);
    expect(segmentsOf(first)[0].keyframes).toStrictEqual(KA);
    expect(second).toStrictEqual(first);
    expect(second).not.toBe(first);
    expect(segmentsOf(second)[0].keyframes).not.toBe(segmentsOf(first)[0].keyframes);
    expect(JSON.stringify(input)).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// KO-VEC
// ---------------------------------------------------------------------------

interface Sample {
  id: string;
  keys: OpacityKey[];
  t: number;
  alpha: number;
}

interface VectorFile {
  capabilities: string[];
  plans: { valid: { id: string; plan: string; keys: (OpacityKey[] | null)[] }[] };
  samples: { exact: Sample[]; approx: Sample[] };
}

describe("共有ベクトル (KO-VEC)", () => {
  it("KO-VEC-01 共有ベクトルと参照実装が一致", () => {
    const path = join(process.cwd(), "modules/native-export/test-vectors/opacity-v2.json");
    expect(existsSync(path), "opacity-v2.json がありません。`node scripts/gen-opacity-vectors.mjs` で生成してください").toBe(true);
    const vectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
    const { opacityAt } = loadOpacity();

    expect(vectors.capabilities).toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"]);
    expect(vectors.samples.exact.length).toBeGreaterThan(0);
    expect(vectors.samples.approx.length).toBeGreaterThan(0);
    for (const sample of vectors.samples.exact) {
      expect(opacityAt(sample.keys, sample.t), sample.id).toBe(sample.alpha);
    }
    for (const sample of vectors.samples.approx) {
      expect(Math.abs(opacityAt(sample.keys, sample.t) - sample.alpha), sample.id).toBeLessThanOrEqual(1e-12);
    }

    expect(vectors.plans.valid.map((p) => p.id)).toContain("canonical");
    for (const entry of vectors.plans.valid) {
      const plan = JSON.parse(entry.plan);
      expect(segmentsOf(plan).map((s) => s.keyframes ?? null), entry.id).toStrictEqual(entry.keys);
    }
    const canonical = vectors.plans.valid.find((p) => p.id === "canonical")!;
    expect(canonical.keys).toStrictEqual([KA]);
    // 代表プランの keyframes は builder の実出力とも一致する
    expect(segmentsOf(build(canon()))[0].keyframes).toStrictEqual(canonical.keys[0]);
  });
});
