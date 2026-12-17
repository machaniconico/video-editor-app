/// <reference types="vite/client" />
/**
 * audio.duck(自動ダッキングのネイティブ MP4 書き出し・Track 1B-2)R3 受け入れテスト(凍結対象): 純粋ヘルパ・builder の wire 出力・共有ベクタ。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-duck-spec.md` §3〜§6・§10.1・§11.1 のファイル A(AD-J-01〜28)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/audio-duck.ts と build.ts の planDuckSources が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ audio-duck-v2.json は scripts/gen-audio-duck-vectors.mjs が生成する(無い間はベクタを読むテストが失敗する)。
 * AD-J-16 の (a)、AD-J-23 の「素のビルドに duck 語彙が無い」側は既存挙動の PIN で、実装前から通る部分を含む。
 *
 * ベクタ内の NaN / ±Infinity は JSON に書けないので、文字列 "NaN" / "Infinity" / "-Infinity" で書かれている(ベクタの nonFiniteEncoding 参照)。
 *
 * 仕様との食い違いメモ(実装者は先に読むこと):
 *  - AD-J-13 の近似上界(K=1 で 0.097 など)は、遷移が窓や次の発話で途中切断される場合(例: 長さ 0.06 秒の発話を amount 100・K=1 で近似)には
 *    成り立たない(実測 0.117)。そのためこのテストの AD-J-13 は「全遷移を含む窓・発話長 0.08 秒以上・発話の間隔 0.25 秒以上」の乱数ケースに限って上界を見る。
 *    途中切断を含む縮退ケースは AD-J-12 で順序・値域だけを見る。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeDuckingGainAt } from "../lib/audio-pro";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";
import { AUDIO_FEATURES, audioEqProcess, audioPcm16 } from "../lib/render-plan/audio-fx";
import { SPEED_RAMP_PRESETS } from "../lib/speed-ramp";

// ---------------------------------------------------------------------------
// SPEC §10.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface Range { start: number; end: number }
type Points = [number, number][];
interface DuckWire { points: Points }
interface Fade { start: number; end: number; inSec: number; outSec: number }
interface Eq { lowDb: number; midDb: number; highDb: number }

interface DuckModule {
  AUDIO_DUCK_FEATURE: string;
  MAX_DUCK_POINTS: number;
  DUCK_ATTACK_SEC: number;
  DUCK_RELEASE_SEC: number;
  DUCK_DEFAULT_AMOUNT: number;
  DUCK_STEPS: readonly number[];
  normalizeDuckAmount: (raw: unknown) => number;
  duckDepth: (amount: number) => number;
  normalizeDuckSpeech: (raw: unknown) => Range[];
  duckGainAt: (speech: readonly Range[], amount: number, t: number) => number;
  buildDuckPoints: (speech: readonly Range[], amount: number, from: number, to: number, steps: number) => Points | undefined;
  duckPointGain: (points: readonly (readonly [number, number])[], t: number) => number;
  audioDuckProcess: (
    samples: Float32Array, sampleRate: number, segmentStart: number, firstFrame: number, duck: DuckWire | undefined, fade?: Fade,
  ) => Float32Array;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/audio-duck.ts";
const duckModules = import.meta.glob<Partial<DuckModule>>("../lib/render-plan/audio-duck.ts", { eager: true });
const DUCK_FUNCTIONS = [
  "normalizeDuckAmount", "duckDepth", "normalizeDuckSpeech", "duckGainAt", "buildDuckPoints", "duckPointGain", "audioDuckProcess",
] as const;
const DUCK_CONSTANTS = [
  "AUDIO_DUCK_FEATURE", "MAX_DUCK_POINTS", "DUCK_ATTACK_SEC", "DUCK_RELEASE_SEC", "DUCK_DEFAULT_AMOUNT", "DUCK_STEPS",
] as const;

function loadDuck(): DuckModule {
  const mod = duckModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/audio-duck.ts がありません").toBeDefined();
  for (const name of DUCK_FUNCTIONS) {
    expect(typeof mod?.[name], `audio-duck.ts は関数 ${name} を export すること`).toBe("function");
  }
  for (const name of DUCK_CONSTANTS) {
    expect(mod?.[name], `audio-duck.ts は定数 ${name} を export すること`).toBeDefined();
  }
  return mod as DuckModule;
}

type Sources = { uri: string; start: number; end: number; sourceIn: number; sourceOut: number; speed: number; gain: number }[];
type PlanDuckSources = (project: unknown, settings: ExportSettings, options?: unknown) => Sources;
function loadPlanDuckSources(): PlanDuckSources {
  const fn = (renderPlanIndex as unknown as Record<string, unknown>).planDuckSources;
  expect(typeof fn, "lib/render-plan/index.ts は関数 planDuckSources を再 export すること").toBe("function");
  return fn as PlanDuckSources;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ(SPEC §11)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
type Options = { omit?: readonly string[] | "v2"; derived?: (request: { uri: string; inUs: number; outUs: number }) => string | undefined; duck?: unknown };

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const VOICE_URI = "file:///voice.mp4";
const BED_URI = "file:///bed.m4a";
const TONE_URI = "file:///tone.mp4";
const SPEECH: Range[] = [{ start: 1, end: 2.5 }, { start: 4, end: 5 }];
const DUCK = { speech: SPEECH };
const EQ: Eq = { lowDb: -4, midDb: 4, highDb: 2 };
const THIRTEEN = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const FOURTEEN = ["audio.duck", ...THIRTEEN];
const BED_KEYS = ["uri", "start", "end", "sourceIn", "sourceOut", "speed", "gain", "preservePitch"];
const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});
const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: "file:///a.mp4", name: id, duration: 10, trimStart: 0, trimEnd: 10, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (type: string, id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, ...o,
});
const vtrack = (clips: Obj[], o: Obj = {}): Obj => track("video", "v1", clips, o);
const atrack = (clips: Obj[], o: Obj = {}): Obj => track("audio", "a1", clips, o);
const btrack = (clips: Obj[], o: Obj = {}): Obj => track("bgm", "b1", clips, o);
const project = (tracks: Obj[], root: Obj = {}): Obj => base({ tracks, ...root });
const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});

const voiceClip = (o: Obj = {}): Obj => clip("v1", { sourceUri: VOICE_URI, duration: 6, trimStart: 0, trimEnd: 6, ...o });
const bedClip = (o: Obj = {}): Obj => clip("b1", {
  sourceUri: BED_URI, duration: 6, trimStart: 0, trimEnd: 6, autoDuck: true, autoDuckAmount: 50, ...o,
});
/** P_duck: 映像トラック [VOICE] + bgm トラック [BED] */
const pDuck = (bedOver: Obj = {}, voiceOver: Obj = {}, root: Obj = {}): Obj =>
  project([vtrack([voiceClip(voiceOver)]), btrack([bedClip(bedOver)])], root);
/** autoDuck / autoDuckAmount を除いた同じプロジェクト(P_plain) */
function plainOf(raw: Obj): Obj {
  const copy = JSON.parse(JSON.stringify(raw));
  for (const t of copy.tracks ?? []) {
    for (const c of t.clips ?? []) {
      delete c.autoDuck;
      delete c.autoDuckAmount;
    }
  }
  return copy;
}

const build = (raw: Obj, options?: Options): any => buildRenderPlan(raw as unknown as RawProject, S, options as never);
const json = (raw: Obj, options?: Options): string => JSON.stringify(build(raw, options));
const clipSegs = (plan: any): any[] => plan.audioLayers.find((l: any) => l.kind === "clip")?.segments ?? [];
const layerOf = (plan: any, id: string): any => plan.audioLayers.find((l: any) => l.id === id);
const bedSeg = (plan: any): any => layerOf(plan, "b1").segments[0];
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));
const holdOf = (segment: any): number => Math.min(...(segment.duck.points as Points).map((p) => p[1]));

function thrown(run: () => unknown): any {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw but the call returned");
}

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** SPEC §11 の stripDuck: duck と requires の audio.duck を除き、空なら requires を消して version を 1 にした JSON */
function stripDuck(planJson: string): string {
  const parsed = JSON.parse(planJson);
  for (const layer of parsed.audioLayers) for (const segment of layer.segments) delete segment.duck;
  if (parsed.requires) {
    parsed.requires = parsed.requires.filter((name: string) => name !== "audio.duck");
    if (parsed.requires.length === 0) {
      delete parsed.requires;
      parsed.version = 1;
    }
  }
  return JSON.stringify(parsed);
}

const bytes = (array: Float32Array) => Buffer.from(array.buffer, array.byteOffset, array.byteLength);
function expectBitEqual(got: Float32Array, want: Float32Array, label: string): void {
  expect(got.length, `${label} length`).toBe(want.length);
  expect(bytes(got).equals(bytes(want)), `${label} bit-exact`).toBe(true);
}
/** 差が tol 以下(ゼロの符号は不問)。tol 0 なら厳密一致 */
function expectClose(got: number, want: number, tol: number, label: string): void {
  expect(typeof got, label).toBe("number");
  expect(Math.abs(got - want), `${label}: ${got} vs ${want}`).toBeLessThanOrEqual(tol);
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 共有ベクタ(SPEC §12)
// ---------------------------------------------------------------------------

type Num = number | string;
interface VectorFile {
  schema: number;
  supportedFeatures: string[];
  capabilities: string[];
  maxPoints: number;
  attackSec: number;
  releaseSec: number;
  steps: number[];
  plans: {
    valid: { id: string; plan: string; effects: { duck: DuckWire | null }[][] }[];
    v1Ignored: { id: string; plan: string }[];
    invalid: { id: string; group: string; expect: string; plan: string }[];
  };
  gains: { id: string; points: Points; times: number[]; gains: number[] }[];
  process: {
    id: string; format: "f32" | "s16"; sampleRate: number; channels: number; segmentStart: number; firstFrame: number;
    eq: Eq | null; fade: Fade | null; duck: DuckWire | null; input: Num[]; output: number[];
  }[];
  depth: { amount: number; depth: number }[];
  points: { id: string; speech: Range[]; amount: number; from: number; to: number; steps: number; points: Points | null }[];
  speech: unknown[];
}

let cachedVectors: VectorFile | undefined;
function loadVectors(): VectorFile {
  if (cachedVectors) return cachedVectors;
  const path = join(process.cwd(), "modules/native-export/test-vectors/audio-duck-v2.json");
  expect(existsSync(path), "audio-duck-v2.json がありません。`node scripts/gen-audio-duck-vectors.mjs` で生成してください").toBe(true);
  cachedVectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
  return cachedVectors;
}
const decode = (value: Num): number => (typeof value === "number" ? value : value === "NaN" ? Number.NaN : value === "Infinity" ? Infinity : -Infinity);

// ---------------------------------------------------------------------------
// AD-J-01: 定数と再 export
// ---------------------------------------------------------------------------

describe("公開 API と定数 (AD-J-01)", () => {
  it("AD-J-01 定数 6 個が記載値と一致し、index.ts が関数 8・定数 6 を再 export する", () => {
    const D = loadDuck();
    expect(D.AUDIO_DUCK_FEATURE).toBe("audio.duck");
    expect(D.MAX_DUCK_POINTS).toBe(8192);
    expect(D.DUCK_ATTACK_SEC).toBe(0.08);
    expect(D.DUCK_RELEASE_SEC).toBe(0.25);
    expect(D.DUCK_DEFAULT_AMOUNT).toBe(50);
    expect([...D.DUCK_STEPS]).toStrictEqual([8, 4, 2, 1]);

    const index = renderPlanIndex as unknown as Record<string, unknown>;
    const source = D as unknown as Record<string, unknown>;
    for (const name of DUCK_FUNCTIONS) {
      expect(typeof index[name], `index.ts は関数 ${name} を再 export`).toBe("function");
      expect(index[name], `${name} は同一参照`).toBe(source[name]);
    }
    expect(typeof index.planDuckSources, "index.ts は関数 planDuckSources を再 export").toBe("function");
    for (const name of DUCK_CONSTANTS) {
      expect(index[name], `index.ts は定数 ${name} を再 export`).toStrictEqual(source[name]);
    }
    // 1B の定数は変わらない
    expect([...AUDIO_FEATURES]).toStrictEqual(["audio.eq", "audio.fade"]);
    expect(index.AUDIO_FEATURES).toStrictEqual(AUDIO_FEATURES);
  });
});

// ---------------------------------------------------------------------------
// AD-J-02〜08: 純粋ヘルパ
// ---------------------------------------------------------------------------

describe("量・発話区間・ゲイン (AD-J-02〜08)", () => {
  it("AD-J-02 normalizeDuckAmount", () => {
    const D = loadDuck();
    const cases: [unknown, number][] = [
      [undefined, 50], [Number.NaN, 50], ["80", 50], [null, 50], [-5, 0], [250, 100], [30, 30],
      [Infinity, 50], [-Infinity, 50], [true, 50], [{}, 50], [100, 100], [0.5, 0.5], [0, 0],
    ];
    for (const [raw, want] of cases) expect(D.normalizeDuckAmount(raw), `normalizeDuckAmount(${String(raw)})`).toBe(want);
    expect(Object.is(D.normalizeDuckAmount(-0), 0), "-0 は +0").toBe(true);
  });

  it("AD-J-03 duckDepth: depth ベクタ全件が許容 0、単調増加、[0, 1)", () => {
    const D = loadDuck();
    const rows = loadVectors().depth;
    expect(rows.length).toBeGreaterThanOrEqual(12);
    for (const row of rows) expectClose(D.duckDepth(row.amount), row.depth, 0, `depth(${row.amount})`);
    expect(D.duckDepth(0)).toBe(0);
    const ordered = [0, 30, 50, 100].map((a) => D.duckDepth(a));
    for (let i = 0; i + 1 < ordered.length; i++) expect(ordered[i]!, `depth 単調 ${i}`).toBeLessThan(ordered[i + 1]!);
    for (const row of rows) {
      const depth = D.duckDepth(row.amount);
      expect(depth >= 0 && depth < 1, `depth(${row.amount}) = ${depth} は [0, 1)`).toBe(true);
    }
    expectClose(D.duckDepth(50), 0.748811356849042, 1e-12, "duckDepth(50) の概算");
    expectClose(D.duckDepth(100), 0.9369042655519807, 1e-12, "duckDepth(100) の概算");
  });

  it("AD-J-04 normalizeDuckSpeech", () => {
    const D = loadDuck();
    for (const bad of [null, undefined, 5, "x", {}]) expect(D.normalizeDuckSpeech(bad), String(bad)).toStrictEqual([]);

    const mixed = [
      null, { start: 2, end: 1 }, { start: 1, end: 1 }, { start: Number.NaN, end: 1 }, { start: "0", end: 1 }, { start: 0, end: Infinity },
      { start: 5, end: 6 },
    ];
    expect(D.normalizeDuckSpeech(mixed)).toStrictEqual([{ start: 5, end: 6 }]);

    expect(D.normalizeDuckSpeech([{ start: 4, end: 5 }, { start: 1, end: 2 }, { start: 2.5, end: 3 }]))
      .toStrictEqual([{ start: 1, end: 2 }, { start: 2.5, end: 3 }, { start: 4, end: 5 }]);
    // 接触・重なり・1e-9 の隙間は併合(隙間は倍精度で正確に 2^-30 ≈ 9.3e-10)、2e-9 の隙間(2^-29 ≈ 1.9e-9)は併合しない
    expect(D.normalizeDuckSpeech([{ start: 1, end: 2 }, { start: 2, end: 3 }])).toStrictEqual([{ start: 1, end: 3 }]);
    expect(D.normalizeDuckSpeech([{ start: 1, end: 3 }, { start: 2, end: 2.5 }])).toStrictEqual([{ start: 1, end: 3 }]);
    expect(D.normalizeDuckSpeech([{ start: 1, end: 2 }, { start: 2 + 2 ** -30, end: 3 }])).toStrictEqual([{ start: 1, end: 3 }]);
    expect(D.normalizeDuckSpeech([{ start: 1, end: 2 }, { start: 2 + 2 ** -29, end: 3 }]))
      .toStrictEqual([{ start: 1, end: 2 }, { start: 2 + 2 ** -29, end: 3 }]);

    const input = deepFreeze([{ start: 4, end: 5 }, { start: 1, end: 2 }, { start: 2, end: 3 }]);
    const out = D.normalizeDuckSpeech(input);
    expect(out).toStrictEqual([{ start: 1, end: 3 }, { start: 4, end: 5 }]);
    expect(input).toStrictEqual([{ start: 4, end: 5 }, { start: 1, end: 2 }, { start: 2, end: 3 }]);
    for (const range of out) expect(input.includes(range as never), "戻り値は新しいオブジェクト").toBe(false);
    expect(D.normalizeDuckSpeech(input)).not.toBe(out);
  });

  it("AD-J-05 duckGainAt の代表値(§4.7 の 11 例)", () => {
    const D = loadDuck();
    for (const amount of [50, 100, 30]) {
      const depth = D.duckDepth(amount);
      const one = [{ start: 1, end: 2 }];
      const exact: [number, number][] = [[0.5, 1], [1, 1], [1.08, 1 - depth], [1.5, 1 - depth], [2, 1 - depth], [2.25, 1], [3, 1]];
      for (const [t, want] of exact) expect(Object.is(D.duckGainAt(one, amount, t), want), `amount ${amount} t=${t}`).toBe(true);
      expectClose(D.duckGainAt(one, amount, 1.04), 1 - 0.5 * depth, 1e-9, `amount ${amount} t=1.04`);
      expectClose(D.duckGainAt(one, amount, 2.125), 1 - 0.5 * depth, 1e-9, `amount ${amount} t=2.125`);
      expectClose(D.duckGainAt([{ start: 1, end: 2 }, { start: 2.125, end: 3 }], amount, 2.125), 1 - 0.5 * depth, 1e-9, `amount ${amount} 再トリガ`);
      expectClose(D.duckGainAt([{ start: 1, end: 1.04 }], amount, 1.04), 1 - 0.5 * depth, 1e-9, `amount ${amount} attack 途中で終了`);
    }
    // 発話なし・amount 0 は常に 1
    expect(D.duckGainAt([], 50, 1)).toBe(1);
    expect(D.duckGainAt([{ start: 1, end: 2 }], 0, 1.5)).toBe(1);
  });

  it("AD-J-06 audio-pro との一致: computeDuckingGainAt と Object.is で一致", () => {
    const D = loadDuck();
    const random = rng(20261214);
    const amounts: (number | undefined)[] = [0, 1, 30, 50, 80, 100, Number.NaN, undefined];
    const invalid: unknown[] = [{ start: 2, end: 1 }, { start: Number.NaN, end: 1 }, { start: "0", end: 1 }, { start: 3, end: Infinity }, { start: 1, end: 1 }];
    const mismatches: string[] = [];
    let checked = 0;
    for (let setIndex = 0; setIndex < 26; setIndex++) {
      const count = setIndex % 13;
      const speech: unknown[] = [];
      for (let i = 0; i < count; i++) {
        const start = random() * 10;
        speech.push({ start, end: start + random() * 1.5 });
      }
      if (setIndex % 3 === 0) speech.push(invalid[setIndex % invalid.length]);
      for (let i = speech.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [speech[i], speech[j]] = [speech[j], speech[i]];
      }
      const times: number[] = [];
      for (let i = 0; i < 2000; i++) times.push(-1 + random() * 13);
      for (const r of speech as Range[]) {
        if (!(Number.isFinite(r.start) && Number.isFinite(r.end))) continue;
        for (const edge of [r.start, r.end]) {
          for (const delta of [0, 0.08, -0.08, 0.25, -0.25, 0.125, 1e-9, -1e-9]) times.push(edge + delta);
        }
      }
      for (const amount of amounts) {
        for (const t of times) {
          const got = D.duckGainAt(speech as Range[], amount as number, t);
          const want = computeDuckingGainAt(t, speech as Range[], { duckAmount: amount });
          checked++;
          if (!Object.is(got, want) && mismatches.length < 10) mismatches.push(`set ${setIndex} amount ${String(amount)} t=${t}: ${got} vs ${want}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(300_000);
    expect(mismatches).toStrictEqual([]);
  }, 120_000);

  it("AD-J-07 例外: 不正な t・点数・from/to・steps・sampleRate は RangeError、正規化系は投げない", () => {
    const D = loadDuck();
    const speech = [{ start: 1, end: 2 }];
    const points: Points = [[0, 1], [1, 0.5]];
    for (const t of [Number.NaN, Infinity, -Infinity]) {
      expect(() => D.duckGainAt(speech, 50, t), `duckGainAt t=${t}`).toThrow(RangeError);
      expect(() => D.duckPointGain(points, t), `duckPointGain t=${t}`).toThrow(RangeError);
    }
    expect(() => D.duckPointGain([], 0.5)).toThrow(RangeError);
    expect(() => D.duckPointGain([[0, 1]], 0.5)).toThrow(RangeError);
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      expect(() => D.buildDuckPoints(speech, 50, bad, 4, 8), `from=${bad}`).toThrow(RangeError);
      expect(() => D.buildDuckPoints(speech, 50, 0, bad, 8), `to=${bad}`).toThrow(RangeError);
    }
    for (const steps of [0, -1, 1.5, Number.NaN]) expect(() => D.buildDuckPoints(speech, 50, 0, 4, steps), `steps=${steps}`).toThrow(RangeError);
    const samples = new Float32Array(8);
    for (const rate of [0, -1, Number.NaN, Infinity]) {
      expect(() => D.audioDuckProcess(samples, rate, 0, 0, { points }), `sampleRate=${rate}`).toThrow(RangeError);
    }
    // 正規化・深さは投げない
    for (const raw of [undefined, null, Number.NaN, "x", {}, [], Symbol.iterator as unknown]) {
      expect(() => D.normalizeDuckAmount(raw)).not.toThrow();
      expect(() => D.normalizeDuckSpeech(raw)).not.toThrow();
    }
    for (const amount of [Number.NaN, Infinity, -Infinity, -1, 1e9]) expect(() => D.duckDepth(amount), `duckDepth(${amount})`).not.toThrow();
  });

  it("AD-J-08 duckPointGain: §4.7 の 8 例・gains ベクタ・値域・平坦な区間", () => {
    const D = loadDuck();
    const canon: Points = [[0, 1], [1, 1], [1.5, 0.25], [3, 0.25], [3.5, 1], [4, 1]];
    const cases: [number, number][] = [[-1, 1], [0, 1], [1.25, 0.625], [1.5, 0.25], [2, 0.25], [3.25, 0.625], [3.5, 1], [9, 1]];
    for (const [t, want] of cases) expect(Object.is(D.duckPointGain(canon, t), want), `t=${t}`).toBe(true);

    const rows = loadVectors().gains;
    expect(rows.length).toBeGreaterThanOrEqual(40);
    expect(rows.some((r) => r.points.length === 8192)).toBe(true);
    for (const row of rows) {
      expect(row.times.length, `${row.id} 時刻数`).toBeGreaterThanOrEqual(8);
      row.times.forEach((t, i) => {
        const got = D.duckPointGain(row.points, t);
        expectClose(got, row.gains[i]!, 0, `${row.id} t=${t}`);
        expect(got >= 0 && got <= 1, `${row.id} t=${t} は [0, 1]`).toBe(true);
      });
      for (let k = 0; k + 1 < row.points.length; k++) {
        const [a, ga] = row.points[k]!;
        const [b, gb] = row.points[k + 1]!;
        if (ga !== gb) continue;
        const mid = (a + b) / 2;
        if (!(a < mid && mid < b)) continue;
        expect(Object.is(D.duckPointGain(row.points, mid), ga), `${row.id} 平坦な区間 ${k}`).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// AD-J-09〜13: buildDuckPoints
// ---------------------------------------------------------------------------

/** 点列が §3.3 / §4.4 の形(両端・厳密昇順・値域)を満たすこと */
function expectWellFormedPoints(points: Points, from: number, to: number, floor: number, label: string): void {
  expect(points.length, `${label} 点数`).toBeGreaterThanOrEqual(2);
  expect(points[0]![0], `${label} 先頭 t`).toBe(from);
  expect(points[points.length - 1]![0], `${label} 末尾 t`).toBe(to);
  for (let i = 0; i + 1 < points.length; i++) expect(points[i]![0] < points[i + 1]![0], `${label} 昇順 ${i}`).toBe(true);
  for (const [, g] of points) expect(g >= floor - 1e-12 && g <= 1, `${label} g=${g}`).toBe(true);
}

describe("buildDuckPoints (AD-J-09〜13)", () => {
  const ONE = [{ start: 1, end: 2 }];

  it("AD-J-09 K = 1: [[1,2]] を 0〜4 で 6 点", () => {
    const D = loadDuck();
    const depth = D.duckDepth(50);
    const got = D.buildDuckPoints(ONE, 50, 0, 4, 1);
    expect(got).toBeDefined();
    expect(got!.map((p) => p[0])).toStrictEqual([0, 1, 1.08, 2, 2.25, 4]);
    const want = [1, 1, 1 - depth, 1 - depth, 1, 1];
    got!.forEach((p, i) => expect(Object.is(p[1], want[i]), `g[${i}] = ${p[1]} vs ${want[i]}`).toBe(true));
  });

  it("AD-J-10 節点の規則: K = 8 で 20 点、g は duckGainAt と Object.is で一致、points ベクタ全件が許容 0", () => {
    const D = loadDuck();
    const got = D.buildDuckPoints(ONE, 50, 0, 4, 8);
    expect(got).toBeDefined();
    const times: number[] = [0];
    for (let k = 0; k <= 8; k++) times.push(1 + (0.08 * k) / 8);
    times.push(2);
    for (let k = 1; k <= 8; k++) times.push(2 + (0.25 * k) / 8);
    times.push(4);
    expect(got).toHaveLength(20);
    expect(got!.map((p) => p[0])).toStrictEqual(times);
    got!.forEach((p, i) => expect(Object.is(p[1], D.duckGainAt(ONE, 50, times[i]!)), `g[${i}]`).toBe(true));

    const rows = loadVectors().points;
    expect(rows.length).toBeGreaterThanOrEqual(60);
    for (const row of rows) {
      const result = D.buildDuckPoints(row.speech, row.amount, row.from, row.to, row.steps);
      if (row.points === null) {
        expect(result, `${row.id} は undefined`).toBeUndefined();
        continue;
      }
      expect(result, `${row.id} は点列`).toBeDefined();
      expect(result!.length, `${row.id} 点数`).toBe(row.points.length);
      row.points.forEach(([t, g], i) => {
        expectClose(result![i]![0], t, 0, `${row.id}[${i}].t`);
        expectClose(result![i]![1], g, 0, `${row.id}[${i}].g`);
      });
    }
  });

  it("AD-J-11 窓: 遷移の途中で切る・窓の外・恒等", () => {
    const D = loadDuck();
    const depth = D.duckDepth(50);
    const cut = D.buildDuckPoints(ONE, 50, 1.045, 2.1, 8);
    expect(cut).toBeDefined();
    expect(cut![0]![0]).toBe(1.045);
    expect(cut![cut!.length - 1]![0]).toBe(2.1);
    expect(cut).toHaveLength(10);
    for (const p of cut!.slice(1, -1)) expect(p[0] > 1.045 && p[0] < 2.1, `内側の節点 ${p[0]}`).toBe(true);
    expect(Object.is(cut![0]![1], D.duckGainAt(ONE, 50, 1.045))).toBe(true);
    expect(Object.is(cut![cut!.length - 1]![1], D.duckGainAt(ONE, 50, 2.1))).toBe(true);

    const hold = D.buildDuckPoints(ONE, 50, 1.2, 1.8, 8);
    expect(hold).toBeDefined();
    expect(hold!.map((p) => p[0])).toStrictEqual([1.2, 1.8]);
    for (const p of hold!) expect(Object.is(p[1], 1 - depth)).toBe(true);

    expect(D.buildDuckPoints(ONE, 50, 2.25, 4, 8)).toBeUndefined();
    expect(D.buildDuckPoints(ONE, 50, 0, 1, 8)).toBeUndefined();
    expect(D.buildDuckPoints(ONE, 50, 10, 12, 8)).toBeUndefined();
  });

  /** 縮退を含む乱数ケース(重なり・未ソート・不正要素・途中切断を含む) */
  function rawRandomCase(random: () => number): { speech: unknown[]; amount: number; from: number; to: number } {
    const count = Math.floor(random() * 7);
    const speech: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const start = random() * 9;
      speech.push({ start, end: start + 0.005 + random() * 1.6 });
    }
    if (random() < 0.2) speech.push({ start: 2, end: 1 });
    for (let i = speech.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [speech[i], speech[j]] = [speech[j], speech[i]];
    }
    const from = random() * 3;
    return { speech, amount: [10, 30, 50, 80, 100][Math.floor(random() * 5)]!, from, to: from + 0.5 + random() * 8 };
  }

  it("AD-J-12 縮退と乱数: 発話なし・amount 0・to <= from は undefined、t は厳密昇順で重複なし", () => {
    const D = loadDuck();
    expect(D.buildDuckPoints([], 50, 0, 4, 8)).toBeUndefined();
    expect(D.buildDuckPoints(ONE, 0, 0, 4, 8)).toBeUndefined();
    expect(D.buildDuckPoints(ONE, 50, 4, 4, 8)).toBeUndefined();
    expect(D.buildDuckPoints(ONE, 50, 4, 3, 8)).toBeUndefined();

    const depth = D.duckDepth(50);
    const shortAttack = D.buildDuckPoints([{ start: 1, end: 1.04 }], 50, 0, 3, 8);
    expect(shortAttack).toBeDefined();
    expectWellFormedPoints(shortAttack!, 0, 3, 1 - depth, "attack 途中で終了");
    const cutRelease = D.buildDuckPoints([{ start: 1, end: 1.5 }, { start: 1.6, end: 2.4 }], 50, 0, 4, 8);
    expect(cutRelease).toBeDefined();
    expectWellFormedPoints(cutRelease!, 0, 4, 1 - depth, "release が次の発話で切れる");
    const exact = D.buildDuckPoints([{ start: 1, end: 1.08 }], 50, 0, 3, 8);
    expect(exact).toBeDefined();
    expectWellFormedPoints(exact!, 0, 3, 1 - depth, "長さがちょうど 0.08 秒");
    const near = D.buildDuckPoints([{ start: 1, end: 2 }, { start: 2.0000001, end: 3 }], 50, 0, 5, 8);
    expect(near).toBeDefined();
    expectWellFormedPoints(near!, 0, 5, 1 - depth, "隙間が極小の 2 発話");

    const random = rng(20261215);
    let produced = 0;
    for (let c = 0; c < 200; c++) {
      const { speech, amount, from, to } = rawRandomCase(random);
      const floor = 1 - D.duckDepth(amount);
      for (const steps of D.DUCK_STEPS) {
        const result = D.buildDuckPoints(speech as Range[], amount, from, to, steps);
        if (result === undefined) continue;
        produced++;
        expectWellFormedPoints(result, from, to, floor, `case ${c} K=${steps}`);
        expect(result.every(([, g]) => g === 1), `case ${c} K=${steps} は恒等でない`).toBe(false);
      }
    }
    expect(produced, "乱数ケースの大半は点列を返す").toBeGreaterThan(400);
  }, 60_000);

  /** 近似上界が成り立つ乱数ケース: 発話は 0.08 秒以上、発話の間隔は 0.25 秒以上、窓は全遷移を含む */
  function sanitizedCase(random: () => number): { speech: Range[]; amount: number; from: number; to: number } {
    const count = 1 + Math.floor(random() * 6);
    const speech: Range[] = [];
    let t = random();
    for (let i = 0; i < count; i++) {
      const start = t;
      const end = start + 0.08 + 0.001 + random() * 1.2;
      speech.push({ start, end });
      t = end + 0.25 + random() * 0.8;
    }
    return {
      speech,
      amount: [10, 30, 50, 80, 100][Math.floor(random() * 5)]!,
      from: speech[0]!.start - random(),
      to: speech[count - 1]!.end + 0.25 + random() * 0.5,
    };
  }

  it("AD-J-13 近似の上界: 窓内 5000 時刻の最大誤差が K = 8 で 0.012、K = 4 で 0.047、K = 2 と 1 で 0.097 以下", () => {
    const D = loadDuck();
    const bounds: Record<number, number> = { 8: 0.012, 4: 0.047, 2: 0.097, 1: 0.097 };
    const random = rng(20261216);
    const worst: Record<number, number> = { 8: 0, 4: 0, 2: 0, 1: 0 };
    for (let c = 0; c < 200; c++) {
      const { speech, amount, from, to } = sanitizedCase(random);
      for (const steps of D.DUCK_STEPS) {
        const result = D.buildDuckPoints(speech, amount, from, to, steps);
        expect(result, `case ${c} K=${steps}`).toBeDefined();
        let max = 0;
        for (let s = 0; s <= 5000; s++) {
          const t = from + ((to - from) * s) / 5000;
          max = Math.max(max, Math.abs(D.duckPointGain(result!, t) - D.duckGainAt(speech, amount, t)));
        }
        worst[steps] = Math.max(worst[steps]!, max);
      }
    }
    for (const steps of D.DUCK_STEPS) expect(worst[steps]!, `K=${steps} の最大誤差`).toBeLessThanOrEqual(bounds[steps]!);
    // 上界が緩すぎないこと(K が小さいほど誤差は大きい)
    expect(worst[1]!).toBeGreaterThan(worst[8]!);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// AD-J-14: audioDuckProcess
// ---------------------------------------------------------------------------

describe("audioDuckProcess (AD-J-14)", () => {
  type Row = VectorFile["process"][number];

  function channelOf(row: Row, c: number): Float32Array {
    const frames = row.input.length / row.channels;
    let channel: Float32Array = Float32Array.from({ length: frames }, (_, f) => {
      const value = decode(row.input[f * row.channels + c]!);
      return row.format === "s16" ? value / 32768 : value;
    });
    if (row.eq) channel = audioEqProcess(channel, row.sampleRate, row.eq);
    return channel;
  }

  function processRow(D: DuckModule, row: Row, chunk?: number): Float32Array[] {
    const frames = row.input.length / row.channels;
    const size = chunk ?? frames;
    const out: Float32Array[] = [];
    for (let c = 0; c < row.channels; c++) {
      const channel = channelOf(row, c);
      const assembled = new Float32Array(frames);
      for (let at = 0; at < frames; at += size) {
        const part = D.audioDuckProcess(
          channel.subarray(at, at + size), row.sampleRate, row.segmentStart, row.firstFrame + at, row.duck ?? undefined, row.fade ?? undefined,
        );
        assembled.set(part, at);
      }
      out.push(assembled);
    }
    return out;
  }

  it("AD-J-14 process ベクタ全件が許容 0 で一致し、チャンクを分けても一括処理とビット一致", () => {
    const D = loadDuck();
    const rows = loadVectors().process;
    expect(rows.length).toBeGreaterThanOrEqual(48);
    expect(rows.filter((r) => r.fade === null).length).toBeGreaterThanOrEqual(24);
    expect(rows.filter((r) => r.format === "s16").length).toBeGreaterThanOrEqual(12);
    expect(rows.some((r) => r.segmentStart !== 0)).toBe(true);
    expect(rows.some((r) => r.firstFrame !== 0)).toBe(true);
    for (const row of rows) {
      const frames = row.input.length / row.channels;
      const whole = processRow(D, row);
      for (let c = 0; c < row.channels; c++) {
        for (let f = 0; f < frames; f++) {
          const y = whole[c]![f]!;
          const got = row.format === "s16" ? audioPcm16(y) : y;
          expectClose(got, row.output[f * row.channels + c]!, 0, `${row.id} ch${c}[${f}]`);
        }
      }
      for (const size of [1, 7, 64, frames]) {
        const chunked = processRow(D, row, size);
        for (let c = 0; c < row.channels; c++) expectBitEqual(chunked[c]!, whole[c]!, `${row.id} ch${c} chunk ${size}`);
      }
    }
  });

  it("AD-J-14 duck も fade も無ければ入力とビット一致、g == 1 の区間も入力とビット一致、入力は変わらない", () => {
    const D = loadDuck();
    const random = rng(7);
    const input = Float32Array.from({ length: 100 }, () => Math.fround((random() * 2 - 1) * 0.8));
    const snapshot = Float32Array.from(input);

    const none = D.audioDuckProcess(input, 48000, 0, 0, undefined, undefined);
    expectBitEqual(none, snapshot, "duck も fade も無い");
    expect(none, "新しい配列").not.toBe(input);
    expectBitEqual(input, snapshot, "入力は変わらない");

    // 100 フレームは t < 0.0021 秒。点列は 1 秒まで g == 1
    const flat = D.audioDuckProcess(input, 48000, 0, 0, { points: [[0, 1], [1, 1], [2, 0.5]] });
    expectBitEqual(flat, snapshot, "g == 1 の区間");
    expectBitEqual(input, snapshot, "入力は変わらない(duck あり)");

    // 同じ点列でも後ろの区間(g < 1)では変化する
    const late = D.audioDuckProcess(input, 48000, 0, 96000, { points: [[0, 1], [1, 1], [2, 0.5]] });
    expect(bytes(late).equals(bytes(snapshot)), "g < 1 の区間は入力と異なる").toBe(false);
    // 結果は f32(f64(v) * g)
    const g = D.duckPointGain([[0, 1], [1, 1], [2, 0.5]], 0 + (96000 + 5) / 48000);
    expect(late[5]!).toBe(Math.fround(input[5]! * g));

    // fade だけ・duck と fade の合成は 倍精度で fade × duck(§4.6)
    const fade: Fade = { start: 0, end: 4, inSec: 1, outSec: 1 };
    const both = D.audioDuckProcess(input, 48000, 0, 24000, { points: [[0, 1], [4, 0.5]] }, fade);
    const t = (24000 + 9) / 48000;
    const fadeGain = Math.min(1, (t - 0) / 1, (4 - t) / 1);
    expect(both[9]!).toBe(Math.fround(input[9]! * (fadeGain * D.duckPointGain([[0, 1], [4, 0.5]], t))));
    const fadeOnly = D.audioDuckProcess(input, 48000, 0, 24000, undefined, fade);
    expect(fadeOnly[9]!).toBe(Math.fround(input[9]! * fadeGain));
  });
});

// ---------------------------------------------------------------------------
// AD-J-15〜26: builder
// ---------------------------------------------------------------------------

describe("builder・基本と無効条件 (AD-J-15〜17)", () => {
  it("AD-J-15 基本: version 2、requires [audio.duck]、bgm の segment に duck、VOICE には無い", () => {
    const D = loadDuck();
    const plan = build(pDuck(), { duck: DUCK });
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["audio.duck"]);
    const seg = bedSeg(plan);
    expect(Object.keys(seg)).toStrictEqual([...BED_KEYS, "duck"]);
    expect(Object.keys(seg.duck)).toStrictEqual(["points"]);
    expect(seg.duck.points).toStrictEqual(D.buildDuckPoints(SPEECH, 50, 0, 6, 8));
    for (const s of clipSegs(plan)) expect(hasOwn(s, "duck"), "VOICE 側に duck キー無し").toBe(false);
  });

  it("AD-J-16 無効条件: すべて P_plain とバイト一致で version 1", () => {
    const cases: [string, Obj, Options | undefined][] = [
      ["(a) オプション無し", pDuck(), undefined],
      ["(b) duck: undefined", pDuck(), { duck: undefined }],
      ["(c) 発話 0 件", pDuck(), { duck: { speech: [] } }],
      ...([false, "true", 1, undefined] as unknown[]).map((v): [string, Obj, Options] => [`(d) autoDuck=${String(v)}`, pDuck({ autoDuck: v }), { duck: DUCK }]),
      ...[0, -5].map((v): [string, Obj, Options] => [`(e) autoDuckAmount=${v}`, pDuck({ autoDuckAmount: v }), { duck: DUCK }]),
      ["(f) 発話が BED の区間の外だけ", pDuck({ duration: 3, trimEnd: 3 }, { duration: 12, trimEnd: 12 }), { duck: { speech: [{ start: 8, end: 9 }] } }],
      ...([null, "x", 5, {}, { speech: "x" }, { speech: [{ start: 2, end: 1 }] }] as unknown[]).map((v): [string, Obj, Options] => [
        `(g) duck=${JSON.stringify(v)}`, pDuck(), { duck: v },
      ]),
      ["(h) bgm トラックの volume 0", pDuck({ volume: 0 }), { duck: DUCK }],
    ];
    for (const [label, raw, options] of cases) {
      const got = json(raw, options);
      expect(got, label).toBe(json(plainOf(raw), undefined));
      const parsed = JSON.parse(got);
      expect(parsed.version, `${label} version`).toBe(1);
      expect(parsed, `${label} requires`).not.toHaveProperty("requires");
      expect(got, `${label} に duck 語彙無し`).not.toContain("duck");
    }
  });

  it("AD-J-17 amount: NaN / \"80\" / undefined は 50 と同じ、100 と 30 はホールド中の g が 1 − duckDepth", () => {
    const D = loadDuck();
    const at50 = json(pDuck({ autoDuckAmount: 50 }), { duck: DUCK });
    for (const raw of [Number.NaN, "80", undefined]) {
      expect(json(pDuck({ autoDuckAmount: raw }), { duck: DUCK }), `autoDuckAmount=${String(raw)}`).toBe(at50);
    }
    for (const amount of [100, 30]) {
      const seg = bedSeg(build(pDuck({ autoDuckAmount: amount }), { duck: DUCK }));
      expect(Object.is(holdOf(seg), 1 - D.duckDepth(amount)), `amount ${amount} のホールド ${holdOf(seg)}`).toBe(true);
    }
  });
});

describe("builder・効果の解決と合成 (AD-J-18〜19)", () => {
  const NARR = (): Obj => clip("n1", { sourceUri: "file:///narr.m4a", duration: 6, trimEnd: 6 });
  const linkedProject = (videoOver: Obj, linkedOver: Obj): Obj => project([
    vtrack([voiceClip(videoOver)]),
    atrack([clip("lk", { sourceUri: VOICE_URI, duration: 6, trimEnd: 6, ...linkedOver }), NARR()]),
  ]);

  it("AD-J-18 効果の解決: フィールドごとに clip ?? linked、legacy、audio / bgm、legacy bgm / voiceOvers は対象外", () => {
    const D = loadDuck();
    // (a) 映像クリップ autoDuck: false、linked true → duck 無し
    const a = build(linkedProject({ autoDuck: false }, { autoDuck: true }), { duck: DUCK });
    expect(clipSegs(a)).toHaveLength(1);
    expect(hasOwn(clipSegs(a)[0], "duck")).toBe(false);
    expect(a.requires).toBeUndefined();
    // (b) 映像クリップ未設定、linked true + amount 80 → linked 側で duck、深さは 80
    const b = build(linkedProject({}, { autoDuck: true, autoDuckAmount: 80 }), { duck: DUCK });
    expect(clipSegs(b)).toHaveLength(1);
    expect(clipSegs(b)[0].duck).toBeDefined();
    expect(Object.is(holdOf(clipSegs(b)[0]), 1 - D.duckDepth(80))).toBe(true);
    expect(b.requires).toStrictEqual(["audio.duck"]);
    // (c) 映像クリップ autoDuck: true + amount 未設定、linked amount 80 → 深さは 80。映像クリップに amount があればそちら
    const c = build(linkedProject({ autoDuck: true }, { autoDuckAmount: 80 }), { duck: DUCK });
    expect(Object.is(holdOf(clipSegs(c)[0]), 1 - D.duckDepth(80))).toBe(true);
    const c2 = build(linkedProject({ autoDuck: true, autoDuckAmount: 30 }, { autoDuck: true, autoDuckAmount: 80 }), { duck: DUCK });
    expect(Object.is(holdOf(clipSegs(c2)[0]), 1 - D.duckDepth(30))).toBe(true);
    // (d) legacy(映像トラック無し): project.videoUri と同じ uri の main audio クリップに autoDuck: true
    const d = build(project([atrack([clip("lk", { sourceUri: "file:///a.mp4", autoDuck: true })])]), { duck: DUCK });
    const legacySeg = clipSegs(d)[0];
    expect(legacySeg, "legacy でも clip 音声が出る").toBeDefined();
    expect(legacySeg.duck, "legacy でも duck が付く").toBeDefined();
    expect(legacySeg.duck.points[0][0]).toBe(legacySeg.start);
    expect(legacySeg.duck.points[legacySeg.duck.points.length - 1][0]).toBe(legacySeg.end);
    // (e) audio / bgm トラックのクリップは自身のフィールド。重なりで #1 レイヤーに回ったクリップにも付く
    const e = build(project([
      vtrack([voiceClip()]),
      atrack([clip("da", { sourceUri: "file:///da.m4a", duration: 6, trimEnd: 6, autoDuck: true }), clip("na", { sourceUri: "file:///na.m4a", duration: 6, trimEnd: 6, timelineOffset: 0.5 })]),
      btrack([bedClip(), bedClip({ sourceUri: "file:///bed2.m4a", timelineOffset: 1 })]),
    ]), { duck: DUCK });
    expect(layerOf(e, "a1").segments[0].duck, "audio トラックの autoDuck クリップ").toBeDefined();
    expect(layerOf(e, "b1").segments[0].duck, "bgm レイヤー 0").toBeDefined();
    const second = layerOf(e, "b1#1");
    expect(second, "重なったクリップは b1#1").toBeDefined();
    expect(second.segments[0].duck, "b1#1 にも duck").toBeDefined();
    expect(second.segments[0].duck.points[0][0]).toBe(second.segments[0].start);
    for (const s of clipSegs(e)) expect(hasOwn(s, "duck"), "autoDuck の無い映像クリップ").toBe(false);
    expect(layerOf(e, "a1").segments.length, "非ダッキングの audio クリップは重なって別レイヤー").toBeGreaterThanOrEqual(1);
    // (f) legacy bgmTrack / voiceOvers には、autoDuck: true を持たせても付かない
    const f = build(project([vtrack([voiceClip()])], {
      bgmTrack: { id: "bgm1", title: "t", category: "c", uri: "file:///legacy-bgm.m4a", duration: 6, volume: 1, autoDuck: true, autoDuckAmount: 80 },
      voiceOvers: [{ uri: "file:///vo.m4a", startTime: 1, duration: 3, volume: 1, autoDuck: true, autoDuckAmount: 80 }],
    }), { duck: DUCK });
    expect(f.audioLayers.map((l: any) => l.kind).sort()).toStrictEqual(["bgm", "clip", "voiceOver"]);
    expect(JSON.stringify(f)).not.toContain("duck");
    expect(f.requires).toBeUndefined();
    expect(f.version).toBe(1);
  });

  it("AD-J-19 EQ + フェード + boosted: キー順 eq → fade → duck、requires 3 名、eq / fade は duck 無しと一致", () => {
    const raw = pDuck({ audioEq: EQ, audioFadeIn: 1, audioFadeOut: 1, volume: 1.5 });
    const withDuck = build(raw, { duck: DUCK });
    const without = build(raw);
    expect(Object.keys(bedSeg(withDuck))).toStrictEqual([...BED_KEYS, "eq", "fade", "duck"]);
    expect(withDuck.requires).toStrictEqual(["audio.duck", "audio.eq", "audio.fade"]);
    expect(bedSeg(withDuck).gain).toBe(1.5);
    expect(bedSeg(withDuck).eq).toStrictEqual(bedSeg(without).eq);
    expect(bedSeg(withDuck).fade).toStrictEqual(bedSeg(without).fade);
    expect(bedSeg(withDuck).eq).toStrictEqual(EQ);
    expect(stripDuck(JSON.stringify(withDuck))).toBe(JSON.stringify(without));
  });
});

describe("builder・speedRamp と区間 (AD-J-20〜21)", () => {
  const found = SPEED_RAMP_PRESETS.find((p) => p.id === "jump-in");
  const JUMP_IN = { preset: found?.id, points: found?.points.map((p) => ({ ...p })) };

  function checkRamp(raw: Obj, pick: (plan: any) => any[], label: string): void {
    const D = loadDuck();
    expect(found, "jump-in preset").toBeDefined();
    const pieces0 = pick(build(raw));
    expect(pieces0.length, `${label} ピース数`).toBeGreaterThanOrEqual(6);
    const len = (i: number) => pieces0[i]!.end - pieces0[i]!.start;
    // 発話は 3 番目のピースの途中から 6 番目のピースの途中まで(複数の境界をまたぐ)
    const speech = [{ start: pieces0[2]!.start + 0.3 * len(2), end: pieces0[5]!.start + 0.5 * len(5) }];
    const plan = build(raw, { duck: { speech } });
    const pieces = pick(plan);
    expect(pieces.length, `${label} ピース数は duck の有無で同じ`).toBe(pieces0.length);

    let ducked = 0;
    pieces.forEach((piece, i) => {
      const { duck, ...rest } = piece;
      // (5) 他のメンバーは duck 無しのビルドと厳密一致
      expect(rest, `${label}[${i}] 他のメンバー`).toStrictEqual(pieces0[i]);
      // (4) 各ピースの点列は自分の区間の buildDuckPoints
      const want = D.buildDuckPoints(speech, 50, piece.start, piece.end, 8);
      if (want === undefined) {
        // (3) 影響が及ばないピースは duck キー無し
        expect(hasOwn(piece, "duck"), `${label}[${i}] は duck キー無し`).toBe(false);
        return;
      }
      ducked++;
      expect(duck.points, `${label}[${i}] 点列`).toStrictEqual(want);
      // (1) 先頭 / 末尾の t がピースの start / end と ===
      expect(duck.points[0][0] === piece.start, `${label}[${i}] 先頭 t`).toBe(true);
      expect(duck.points[duck.points.length - 1][0] === piece.end, `${label}[${i}] 末尾 t`).toBe(true);
      // (2) 隣接する両ピースが duck を持てば、境界の g が Object.is で一致
      const previous = pieces[i - 1];
      if (i > 0 && previous && hasOwn(previous, "duck")) {
        expect(previous.end, `${label}[${i}] 連続`).toBe(piece.start);
        expect(Object.is(previous.duck.points[previous.duck.points.length - 1][1], duck.points[0][1]), `${label}[${i}] 境界の g`).toBe(true);
        // (6) 点列はピースごとに別参照
        expect(previous.duck, `${label}[${i}] duck は別参照`).not.toBe(duck);
        expect(previous.duck.points, `${label}[${i}] points は別参照`).not.toBe(duck.points);
      }
    });
    expect(ducked, `${label} duck を持つピース数`).toBeGreaterThanOrEqual(3);
    expect(hasOwn(pieces[0], "duck"), `${label} 先頭ピースは発話の前`).toBe(false);
    expect(plan.requires, label).toStrictEqual(["audio.duck"]);
  }

  it("AD-J-20 ramp の BED(bgm トラック): ピースごとの点列・境界の連続・別参照", () => {
    const raw = project([
      vtrack([voiceClip({ duration: 30, trimEnd: 30 })]),
      btrack([bedClip({ duration: 8, trimEnd: 8, speedRamp: JUMP_IN })]),
    ]);
    checkRamp(raw, (plan) => layerOf(plan, "b1").segments, "bgm ramp");
  });

  it("AD-J-20 映像トラック上の ramp クリップ(クリップ音声)でも同じ", () => {
    const raw = project([vtrack([clip("r", { sourceUri: "file:///r.mp4", duration: 8, trimEnd: 8, speedRamp: JUMP_IN, autoDuck: true })])]);
    checkRamp(raw, (plan) => clipSegs(plan), "video ramp");
  });

  it("AD-J-21 区間: 映像 4 秒・BED 6 秒なら末尾の t は 4、timelineOffset 1 なら先頭の t は 1", () => {
    const cut = bedSeg(build(pDuck({}, { duration: 4, trimEnd: 4 }), { duck: DUCK }));
    expect(cut.end).toBe(4);
    expect(cut.duck, "出力尺で切られた BED にも duck").toBeDefined();
    expect(cut.duck.points[cut.duck.points.length - 1][0]).toBe(4);
    const shifted = bedSeg(build(pDuck({ timelineOffset: 1 }), { duck: DUCK }));
    expect(shifted.start).toBe(1);
    expect(shifted.duck.points[0][0]).toBe(1);
    expect(shifted.duck.points[shifted.duck.points.length - 1][0]).toBe(shifted.end);
  });
});

describe("builder・omit と差分不変 (AD-J-22〜24)", () => {
  it("AD-J-22 omit: audio.duck / v2 は duck を無効にし、audio.eq だけでは duck は残り、未知名は無視", () => {
    expect(json(pDuck(), { omit: ["audio.duck"], duck: DUCK })).toBe(json(pDuck()));
    expect(json(pDuck(), { omit: "v2", duck: DUCK })).toBe(json(plainOf(pDuck()), { omit: "v2" }));
    const all = pDuck({ audioEq: EQ, audioFadeIn: 1, audioFadeOut: 1 });
    const noEq = build(all, { omit: ["audio.eq"], duck: DUCK });
    expect(noEq.requires).toStrictEqual(["audio.duck", "audio.fade"]);
    expect(hasOwn(bedSeg(noEq), "eq")).toBe(false);
    expect(bedSeg(noEq).duck).toStrictEqual(bedSeg(build(all, { duck: DUCK })).duck);
    expect(json(all, { omit: ["audio.fx"], duck: DUCK })).toBe(json(all, { duck: DUCK }));
    expect(json(all, { omit: ["audio.duck"], duck: DUCK })).toBe(json(all));
  });

  // (a)〜(h): ducking する bed(autoDuck: true)を含むプロジェクトと、ducking グループに属するレイヤー id
  const STK = { id: "stk_1", emoji: "🔥", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 3 };
  const TEXT = {
    id: "t1", text: "Hi", fontSize: 24, color: "#ffffff", position: "bottom", bold: false, italic: false,
    x: 50, y: 50, rotation: 0, startTime: 0, endTime: 3,
  };
  const JUMP = (() => {
    const preset = SPEED_RAMP_PRESETS.find((p) => p.id === "jump-in");
    return { preset: preset?.id, points: preset?.points.map((p) => ({ ...p })) };
  })();
  const tone = (o: Obj = {}): Obj => clip("c1", { sourceUri: TONE_URI, duration: 4, trimEnd: 4, ...o });
  const bed4 = (o: Obj = {}): Obj => bedClip({ duration: 4, trimEnd: 4, ...o });
  const ALL_CLIP: Obj = {
    crop: { top: 10, right: 20, bottom: 30, left: 35 },
    isFlippedH: true,
    keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")],
    freezeFrameAt: 0.5,
    transition: { type: "fade", duration: 0.5 },
  };
  const DIFF: { label: string; project: () => Obj; duckLayers: string[] }[] = [
    { label: "(a) TONE + bed", project: () => project([vtrack([tone()]), btrack([bed4()])]), duckLayers: ["b1"] },
    {
      label: "(b) linked audio 付きの既定プロジェクト + bgm",
      project: () => project([vtrack([tone()]), atrack([clip("lk", { sourceUri: TONE_URI, duration: 4, trimEnd: 4 })]), btrack([bed4()])]),
      duckLayers: ["b1"],
    },
    {
      label: "(c) audio + bgm トラック + text + sticker",
      project: () => project([
        vtrack([tone()]),
        atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3 })]),
        btrack([bed4()]),
      ], { textOverlays: [TEXT], stickers: [STK] }),
      duckLayers: ["b1"],
    },
    {
      label: "(d) ramp クリップ",
      project: () => project([vtrack([clip("c", { sourceUri: "file:///c.mp4", duration: 8, trimEnd: 8, speedRamp: JUMP })]), btrack([bed4()])]),
      duckLayers: ["b1"],
    },
    { label: "(e) crop + flip + opacity キー + fade 切替 + freeze", project: () => project([vtrack([tone(ALL_CLIP)]), btrack([bed4()])]), duckLayers: ["b1"] },
    { label: "(f) boosted", project: () => project([vtrack([tone({ volume: 1.5 })]), btrack([bed4()])]), duckLayers: ["b1"] },
    {
      label: "(g) 重なる 2 映像クリップ",
      project: () => project([vtrack([tone(), clip("c2", { sourceUri: "file:///c2.mp4", duration: 4, trimEnd: 4, timelineOffset: 2 })]), btrack([bed4()])]),
      duckLayers: ["b1"],
    },
    {
      label: "(h) legacy bgmTrack + voiceOvers + ダッキングする audio クリップ",
      project: () => project([
        vtrack([tone()]),
        atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3, autoDuck: true })]),
      ], {
        bgmTrack: { id: "bgm1", title: "t", category: "c", uri: "file:///bgm.mp3", duration: 3, volume: 1 },
        voiceOvers: [{ uri: "file:///vo.m4a", startTime: 0, duration: 2, volume: 1 }],
      }),
      duckLayers: ["a1"],
    },
  ];
  const SPEECH4 = { speech: [{ start: 0.5, end: 2.5 }] };

  it("AD-J-23 差分不変: stripDuck(duck 付き) === duck 無し、素のビルドに duck 語彙は出ない", () => {
    for (const { label, project: make } of DIFF) {
      const raw = make();
      const plainJson = json(raw);
      expect(plainJson, `${label} 素のビルドに duck`).not.toContain('"duck"');
      expect(plainJson, `${label} 素のビルドに audio.duck`).not.toContain("audio.duck");
      const ducked = json(raw, { duck: SPEECH4 });
      expect(ducked, `${label} は duck が実際に出ている`).toContain('"audio.duck"');
      expect(stripDuck(ducked), label).toBe(plainJson);
    }
  });

  it("AD-J-24 14 機能: 13 機能すべてを使うプロジェクトにダッキングする BED を足すと requires が 14 名の昇順", () => {
    const CHROMA_ON: Obj = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
    const warm = (id: string, a: number, b: number, intensity = 40): Obj => ({
      id, label: `調整 ${id}`, startTime: a, endTime: b, isVisible: true,
      filter: { id: "warm", name: "warm", intensity }, colorAdjustments: ZERO10,
    });
    const allFeatures = (): Obj => {
      const raw = base({
        tracks: [
          vtrack([
            clip("c1", {
              sourceUri: TONE_URI, duration: 4, trimEnd: 4,
              chromaKey: CHROMA_ON, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true,
              keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
              audioEq: EQ, audioFadeIn: 1, audioFadeOut: 1,
            }),
            clip("c2", { sourceUri: "file:///b.mp4", duration: 4, trimEnd: 4, timelineOffset: 4, transition: { type: "fade", duration: 0.5 }, freezeFrameAt: 1 }),
            clip("c3", { sourceUri: "file:///c.mp4", duration: 4, trimEnd: 4, timelineOffset: 8, chromaKey: CHROMA_ON, transition: { type: "slide-left", duration: 0.5 } }),
          ]),
          track("video", "v2", [clip("d1", { sourceUri: "file:///d.mp4", duration: 4, trimEnd: 4 })]),
        ],
        adjustmentLayers: [warm("w", 0.5, 2)],
        stickers: [{ id: "s1", emoji: "😀", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 4 }],
      });
      (raw.tracks as Obj[]).push(btrack([bedClip({ duration: 12, trimEnd: 12 })]));
      return raw;
    };
    expect(build(allFeatures()).requires, "前提: duck 無しは 13 名").toStrictEqual(THIRTEEN);
    const plan = build(allFeatures(), { duck: DUCK });
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(FOURTEEN);
    expect([...plan.requires].sort()).toStrictEqual(plan.requires);
    expect(plan.requires).toHaveLength(14);
  });
});

describe("builder・段階と上限・純粋性 (AD-J-25〜26)", () => {
  const longProject = (len: number): Obj => project([
    vtrack([voiceClip({ duration: len, trimEnd: len })]),
    btrack([bedClip({ duration: len, trimEnd: len })]),
  ]);
  const manySpeech = (count: number): Range[] =>
    Array.from({ length: count }, (_, i) => ({ start: 0.5 + 0.8 * i, end: 0.5 + 0.8 * i + 0.3 }));

  it("AD-J-25 段階と上限: 400 秒は K = 4 に落ちて収まり、2400 秒は DUCK_LIMIT、omit なら投げない", () => {
    const D = loadDuck();
    const speech = manySpeech(500);
    const k8 = D.buildDuckPoints(speech, 50, 0, 400, 8);
    expect(k8, "前提: K = 8 は上限を超える").toBeDefined();
    expect(k8!.length).toBeGreaterThan(8192);

    const plan = build(longProject(400), { duck: { speech } });
    const seg = bedSeg(plan);
    expect(seg.duck.points.length).toBeLessThanOrEqual(8192);
    expect(seg.duck.points).toStrictEqual(D.buildDuckPoints(speech, 50, seg.start, seg.end, 4));
    expect(plan.requires).toStrictEqual(["audio.duck"]);

    const huge = longProject(2400);
    const hugeOptions = { duck: { speech: manySpeech(3000) } };
    const error = thrown(() => build(huge, hugeOptions));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("DUCK_LIMIT");
    expect(error.missing).toBeUndefined();
    expect(() => build(huge, { ...hugeOptions, omit: ["audio.duck"] })).not.toThrow();
  }, 180_000);

  it("AD-J-26 純粋・決定的・JSON 往復", () => {
    const raw = deepFreeze(pDuck({ audioEq: EQ, audioFadeIn: 1, audioFadeOut: 1 }));
    const options = deepFreeze({ duck: { speech: SPEECH.map((r) => ({ ...r })) } });
    const snapshot = JSON.stringify(raw);
    const optionsSnapshot = JSON.stringify(options);
    const one = build(raw, options);
    const two = build(raw, options);
    expect(one).toStrictEqual(two);
    expect(one).not.toBe(two);
    expect(bedSeg(one).duck).not.toBe(bedSeg(two).duck);
    expect(bedSeg(one).duck.points).not.toBe(bedSeg(two).duck.points);
    expect(JSON.stringify(raw), "入力不変").toBe(snapshot);
    expect(JSON.stringify(options), "options 不変").toBe(optionsSnapshot);
    const text = JSON.stringify(one);
    expect(JSON.parse(text)).toStrictEqual(one);
    expect(text).not.toContain("null");
    expect(text).not.toMatch(/-0(?![.\d])/);
    expect(plain(one)).toStrictEqual(one);
  });
});

// ---------------------------------------------------------------------------
// AD-J-27: planDuckSources
// ---------------------------------------------------------------------------

describe("planDuckSources (AD-J-27)", () => {
  const TEXT = {
    id: "t1", text: "Hi", fontSize: 24, color: "#ffffff", position: "bottom", bold: false, italic: false,
    x: 50, y: 50, rotation: 0, startTime: 0, endTime: 3,
  };
  const STK = { id: "stk_1", emoji: "🔥", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 3 };
  const copy7 = (s: any) => ({ uri: s.uri, start: s.start, end: s.end, sourceIn: s.sourceIn, sourceOut: s.sourceOut, speed: s.speed, gain: s.gain });
  const found = SPEED_RAMP_PRESETS.find((p) => p.id === "jump-in");
  const JUMP_IN = { preset: found?.id, points: found?.points.map((p) => ({ ...p })) };

  it("AD-J-27 (a)〜(d): 基本・ダッキングするクリップ無し・amount 0 だけ・omit", () => {
    const planDuckSources = loadPlanDuckSources();
    expect(planDuckSources(pDuck(), S)).toStrictEqual([
      { uri: VOICE_URI, start: 0, end: 6, sourceIn: 0, sourceOut: 6, speed: 1, gain: 1 },
    ]);
    expect(planDuckSources(plainOf(pDuck()), S), "(b) ダッキングするクリップ無し").toStrictEqual([]);
    expect(planDuckSources(pDuck({ autoDuckAmount: 0 }), S), "(c) amount 0 だけ").toStrictEqual([]);
    expect(planDuckSources(pDuck({ volume: 0 }), S), "グループの gain が 0").toStrictEqual([]);
    expect(planDuckSources(pDuck({ autoDuck: "true" }), S), "autoDuck が true 以外").toStrictEqual([]);
    expect(planDuckSources(pDuck(), S, { omit: ["audio.duck"] }), "(d) omit").toStrictEqual([]);
    expect(planDuckSources(pDuck(), S, { omit: "v2" }), "(d) v2").toStrictEqual([]);
    expect(planDuckSources(pDuck(), S, { omit: ["audio.eq"] }), "他の omit は無関係").toHaveLength(1);
  });

  it("AD-J-27 (e): build(P) の audio segment から ducking グループと gain 0 を除いた列の 7 メンバー写しとプラン順で一致", () => {
    const planDuckSources = loadPlanDuckSources();
    const diffProjects: [string, Obj, string[]][] = [
      ["(a)", project([vtrack([clip("c1", { sourceUri: TONE_URI, duration: 4, trimEnd: 4 })]), btrack([bedClip({ duration: 4, trimEnd: 4 })])]), ["b1"]],
      ["(b) linked 付き", project([
        vtrack([clip("c1", { sourceUri: TONE_URI, duration: 4, trimEnd: 4 })]),
        atrack([clip("lk", { sourceUri: TONE_URI, duration: 4, trimEnd: 4 })]),
        btrack([bedClip({ duration: 4, trimEnd: 4 })]),
      ]), ["b1"]],
      ["(c) audio + bgm + text + sticker", project([
        vtrack([clip("c1", { sourceUri: TONE_URI, duration: 4, trimEnd: 4 })]),
        atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3 })]),
        btrack([bedClip({ duration: 4, trimEnd: 4 })]),
      ], { textOverlays: [TEXT], stickers: [STK] }), ["b1"]],
      ["(f) boosted", project([vtrack([clip("c1", { sourceUri: TONE_URI, duration: 4, trimEnd: 4, volume: 1.5 })]), btrack([bedClip({ duration: 4, trimEnd: 4 })])]), ["b1"]],
      ["(h) legacy bgmTrack + voiceOvers + ダッキングする audio クリップ", project([
        vtrack([clip("c1", { sourceUri: TONE_URI, duration: 4, trimEnd: 4 })]),
        atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3, autoDuck: true })]),
      ], {
        bgmTrack: { id: "bgm1", title: "t", category: "c", uri: "file:///bgm.mp3", duration: 3, volume: 1 },
        voiceOvers: [{ uri: "file:///vo.m4a", startTime: 0, duration: 2, volume: 1 }],
      }), ["a1"]],
      ["gain 0 のクリップを含む", project([
        vtrack([clip("c1", { sourceUri: TONE_URI, duration: 4, trimEnd: 4 })]),
        atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3, volume: 0 })]),
        btrack([bedClip({ duration: 4, trimEnd: 4 })]),
      ]), ["b1"]],
    ];
    for (const [label, raw, duckLayers] of diffProjects) {
      const expected = build(raw).audioLayers
        .filter((layer: any) => !duckLayers.includes(layer.id))
        .flatMap((layer: any) => layer.segments)
        .filter((segment: any) => segment.gain > 0)
        .map(copy7);
      expect(expected.length, `${label} 前提: 発話元がある`).toBeGreaterThan(0);
      expect(planDuckSources(raw, S), label).toStrictEqual(expected);
    }
  });

  it("AD-J-27 (f)(g)(h): 逆再生は派生 uri、ramp はピースごとに 1 件、凍結入力で例外なし・毎回新しいオブジェクト", () => {
    const planDuckSources = loadPlanDuckSources();
    const DERIVED = "file:///cache/export_1.mp4";
    const reversed = pDuck({}, { isReversed: true });
    const derived = (): string => DERIVED;
    const sources = planDuckSources(reversed, S, { derived });
    expect(sources).toHaveLength(1);
    expect(sources[0]!.uri).toBe(DERIVED);
    expect(sources).toStrictEqual(build(reversed, { derived }).audioLayers[0].segments.map(copy7));

    const ramp = project([
      vtrack([clip("r", { sourceUri: "file:///r.mp4", duration: 8, trimEnd: 8, speedRamp: JUMP_IN })]),
      btrack([bedClip({ duration: 6, trimEnd: 6 })]),
    ]);
    const pieces = build(ramp).audioLayers.find((l: any) => l.kind === "clip").segments;
    expect(pieces.length).toBeGreaterThanOrEqual(3);
    const rampSources = planDuckSources(ramp, S);
    expect(rampSources).toHaveLength(pieces.length);
    expect(rampSources).toStrictEqual(pieces.map(copy7));

    const frozen = deepFreeze(pDuck());
    const options = deepFreeze({ omit: [] as string[] });
    const first = planDuckSources(frozen, S, options);
    const second = planDuckSources(frozen, S, options);
    expect(first).toStrictEqual(second);
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    expect(Object.isFrozen(first[0]), "戻り値は凍結されない").toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AD-J-28: ベクタの整合
// ---------------------------------------------------------------------------

describe("共有ベクタの整合 (AD-J-28)", () => {
  const CANONICAL_BED =
    '{"uri":"file:///bed.m4a","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true,"duck":{"points":[[0,1],[1,1],[1.5,0.25],[3,0.25],[3.5,1],[4,1]]}}';

  it("AD-J-28 capabilities が 14 名、plans.valid の duck / requires / effects が整合、canonical_duck が §3.3 の文字列", () => {
    const vectors = loadVectors();
    expect(vectors.capabilities).toStrictEqual([...FOURTEEN, "fx.blend", "fx.blur", "fx.mask", "fx.mask.poly", "key.mask"].sort());
    expect(vectors.capabilities).toHaveLength(19);
    expect([...vectors.capabilities].sort()).toStrictEqual(vectors.capabilities);
    expect(vectors.supportedFeatures).toStrictEqual(["geom.crop", "geom.flip"]);
    expect(vectors.maxPoints).toBe(8192);
    expect(vectors.attackSec).toBe(0.08);
    expect(vectors.releaseSec).toBe(0.25);
    expect(vectors.steps).toStrictEqual([8, 4, 2, 1]);

    const ids = vectors.plans.valid.map((p) => p.id);
    for (const required of [
      "canonical_duck", "duck_two_points", "duck_constant_below_one", "duck_zero_gain", "duck_negative_zero", "duck_offset_segment",
      "duck_dense_times", "duck_with_eq_fade", "duck_boosted_gain", "duck_ramp_pieces", "duck_kind_audio", "duck_kind_clip", "duck_max_points",
      "duck_with_video_features", "no_duck_v2_eq",
    ]) expect(ids, `必須 plan id ${required}`).toContain(required);
    expect(new Set(ids).size, "plan id の重複なし").toBe(ids.length);
    expect(vectors.plans.v1Ignored.map((p) => p.id)).toEqual(expect.arrayContaining([
      "v1_duck_well_formed", "v1_duck_not_an_object", "v1_duck_null", "v1_duck_points_broken",
    ]));
    const invalidIds = vectors.plans.invalid.map((p) => p.id);
    for (const required of [
      "future_audio_zzz", "future_and_duck_with_broken_duck", "v1_with_requires", "v2_without_requires", "duck_without_requires", "requires_without_duck",
      "duck_with_eq_requires", "eq_with_duck_requires", "duck_and_eq_used_only_eq_required", "duck_and_eq_required_only_eq_used", "requires_descending",
      "requires_duck_after_geom", "requires_duplicate_duck", "duck_null", "duck_bare_array", "duck_string", "duck_number", "duck_empty_object",
      "duck_extra_member", "duck_legacy_names", "points_null", "points_object", "points_string", "points_empty", "points_single", "points_above_limit",
      "point_object_form", "point_one_number", "point_three_numbers", "point_nested_array", "point_null", "duck_all_one", "g_above_one", "g_negative",
      "g_string", "g_null", "g_boolean", "g_overflow", "g_nan_token", "g_infinity_token", "t_string", "t_null", "t_overflow", "t_nan_token",
      "t_equal_neighbors", "t_descending", "first_t_after_segment_start", "first_t_before_segment_start", "last_t_before_segment_end",
      "last_t_after_segment_end", "duck_on_video_segment", "reserved_kind_on_duck_audio_segment",
    ]) expect(invalidIds, `必須 invalid id ${required}`).toContain(required);
    expect(vectors.plans.invalid.find((p) => p.id === "future_audio_zzz")!.expect).toBe("E_PLAN_VERSION");
    expect(vectors.plans.invalid.find((p) => p.id === "v2_without_requires")!.expect).toBe("E_PLAN_VERSION");
    expect(vectors.plans.invalid.find((p) => p.id === "v1_with_requires")!.expect).toBe("E_PLAN_INVALID");
    expect(vectors.plans.invalid.length).toBeGreaterThanOrEqual(50);
    for (const group of ["duck-shape", "duck-value", "requires-mismatch"]) {
      expect(vectors.plans.invalid.filter((p) => p.group === group).length, `group ${group} は非空`).toBeGreaterThan(0);
    }

    for (const entry of vectors.plans.valid) {
      const wire = JSON.parse(entry.plan);
      const layers = wire.audioLayers as { segments: Obj[] }[];
      expect(entry.effects.length, `${entry.id} layers`).toBe(layers.length);
      layers.forEach((layer, li) => {
        expect(entry.effects[li]!.length, `${entry.id} layer ${li} segments`).toBe(layer.segments.length);
        layer.segments.forEach((segment, si) => {
          expect(plain({ duck: segment.duck ?? null }), `${entry.id} layer ${li} segment ${si}`).toStrictEqual(plain(entry.effects[li]![si]));
        });
      });
      const all = layers.flatMap((layer) => layer.segments);
      const requires: string[] = wire.requires ?? [];
      expect(requires.includes("audio.duck"), `${entry.id} audio.duck ⇔ duck`).toBe(all.some((s) => hasOwn(s, "duck")));
      expect([...requires].sort(), `${entry.id} requires は昇順`).toStrictEqual(requires);
      expect(wire.version, entry.id).toBe(2);
    }

    const canonical = vectors.plans.valid.find((p) => p.id === "canonical_duck")!;
    const wire = JSON.parse(canonical.plan);
    expect(wire.requires).toStrictEqual(["audio.duck"]);
    const bgm = wire.audioLayers.find((l: any) => l.kind === "bgm");
    expect(JSON.stringify(bgm.segments[0])).toBe(CANONICAL_BED);
    const clipLayer = wire.audioLayers.find((l: any) => l.kind === "clip");
    expect(hasOwn(clipLayer.segments[0], "duck")).toBe(false);
    expect(JSON.stringify(bgm.segments[0])).toBe(JSON.stringify({ uri: BED_URI, start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true, duck: { points: [[0, 1], [1, 1], [1.5, 0.25], [3, 0.25], [3.5, 1], [4, 1]] } }));

    // duck_max_points は 8192 点、duck_ramp_pieces は seg0 / seg2 に duck で seg1 はキー無し
    const maxPlan = JSON.parse(vectors.plans.valid.find((p) => p.id === "duck_max_points")!.plan);
    expect(maxPlan.audioLayers.find((l: any) => l.kind === "bgm").segments[0].duck.points).toHaveLength(8192);
    const ramp = JSON.parse(vectors.plans.valid.find((p) => p.id === "duck_ramp_pieces")!.plan).audioLayers.find((l: any) => l.kind === "bgm").segments;
    expect(ramp.map((s: any) => s.speed)).toStrictEqual([0.5, 1, 2]);
    expect(ramp.map((s: any) => hasOwn(s, "duck"))).toStrictEqual([true, false, true]);
    expect(JSON.parse(vectors.plans.valid.find((p) => p.id === "duck_with_video_features")!.plan).requires)
      .toStrictEqual(["audio.duck", "geom.flip", "trans.fade"]);
    expect(JSON.parse(vectors.plans.valid.find((p) => p.id === "duck_with_eq_fade")!.plan).requires)
      .toStrictEqual(["audio.duck", "audio.eq", "audio.fade"]);
    expect(JSON.parse(vectors.plans.valid.find((p) => p.id === "no_duck_v2_eq")!.plan).requires).toStrictEqual(["audio.eq"]);

    // 数値ベクタの下限(AD-C-12)
    expect(vectors.gains.length).toBeGreaterThanOrEqual(40);
    expect(vectors.process.length).toBeGreaterThanOrEqual(48);
    expect(vectors.depth.length).toBeGreaterThanOrEqual(12);
    expect(vectors.points.length).toBeGreaterThanOrEqual(60);
    expect(vectors.speech.length).toBeGreaterThanOrEqual(30);
  });
});
