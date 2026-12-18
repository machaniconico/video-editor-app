/// <reference types="vite/client" />
/**
 * audio.pan(トラックのステレオパン)R3 受け入れテスト(凍結対象): 純粋ヘルパ・builder の wire 出力・共有ベクタ。
 * 正本は R3 SPEC「トラックのステレオパン(audio.pan)」§2・§3・§5.1 のファイル render-plan-audio-pan(AP-J-20〜40)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/audio-pan.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ audio-pan-v2.json は scripts/gen-audio-pan-vectors.mjs が生成する(無い間はベクタを読むテストが失敗する)。
 * AP-J-27 の「pan 無し」側、AP-J-33 の一部、AP-J-34 の一部は既存挙動の PIN で、実装前から通る部分を含む。
 *
 * ベクタ内の NaN / ±Infinity は JSON に書けないので、文字列 "NaN" / "Infinity" / "-Infinity" で書かれている(ベクタの nonFiniteEncoding 参照)。
 *
 * 仕様の読み方(実装者は先に読むこと):
 *  - AP-J-36 の requires 順は、spec の「duck + eq + fade + pan + blend」に加えて、blend が上のレイヤー限定なので layer.multi も要求される。
 *    ここでは全体の昇順と、5 名だけを取り出した順序(spec の並び)の両方を確かめる。
 *  - AP-J-34 の「全セグメント gain 0」は、クリップ音量 0 / トラック音量 0 で作る(層は出るが gain が 0)。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, checkPlanSupport } from "../lib/render-plan";
import { AUDIO_FEATURES, audioEqProcess, audioPcm16 } from "../lib/render-plan/audio-fx";
import { audioDuckProcess } from "../lib/render-plan/audio-duck";

// ---------------------------------------------------------------------------
// 公開型(型の witness)
// ---------------------------------------------------------------------------

interface PanModule {
  AUDIO_PAN_FEATURE: string;
  audioPanGains: (pan: number) => [number, number];
  audioPanProcess: (samples: Float32Array, pan: number) => Float32Array;
}

const MODULE_PATH = "../lib/render-plan/audio-pan.ts";
const panModules = import.meta.glob<Partial<PanModule>>("../lib/render-plan/audio-pan.ts", { eager: true });

function loadPan(): PanModule {
  const mod = panModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/audio-pan.ts がありません").toBeDefined();
  expect(typeof mod?.audioPanGains, "audio-pan.ts は関数 audioPanGains を export すること").toBe("function");
  expect(typeof mod?.audioPanProcess, "audio-pan.ts は関数 audioPanProcess を export すること").toBe("function");
  expect(mod?.AUDIO_PAN_FEATURE, "audio-pan.ts は定数 AUDIO_PAN_FEATURE を export すること").toBeDefined();
  return mod as PanModule;
}

type PlanDuckSources = (project: unknown, settings: ExportSettings, options?: unknown) => unknown[];
function loadPlanDuckSources(): PlanDuckSources {
  const fn = (renderPlanIndex as unknown as Record<string, unknown>).planDuckSources;
  expect(typeof fn, "lib/render-plan/index.ts は関数 planDuckSources を再 export すること").toBe("function");
  return fn as PlanDuckSources;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
type Options = { omit?: readonly string[] | "v2"; duck?: unknown; loudnessGain?: number };

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const VOICE_URI = "file:///voice.mp4";
const OTHER_URI = "file:///other.mp4";
const BED_URI = "file:///bed.m4a";
const EQ = { lowDb: -4, midDb: 4, highDb: 2 };
const SPEECH = [{ start: 1, end: 2.5 }, { start: 4, end: 5 }];
const F32_MAX = 3.4028234663852886e38;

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

const voiceClip = (o: Obj = {}): Obj => clip("c1", { sourceUri: VOICE_URI, duration: 6, trimStart: 0, trimEnd: 6, ...o });
const bedClip = (o: Obj = {}): Obj => clip("b1", { sourceUri: BED_URI, duration: 6, trimStart: 0, trimEnd: 6, ...o });
const linkedClip = (o: Obj = {}): Obj => clip("l1", { sourceUri: VOICE_URI, duration: 6, trimStart: 0, trimEnd: 6, ...o });

/** 映像 v1 [VOICE] + bgm b1 [BED]。bgm トラックだけが pan を持てる */
const pBed = (pan?: unknown, bedOver: Obj = {}): Obj =>
  project([vtrack([voiceClip()]), btrack([bedClip(bedOver)], pan === undefined ? {} : { pan })]);

const build = (raw: Obj, options?: Options): any => buildRenderPlan(raw as unknown as RawProject, S, options as never);
const json = (raw: Obj, options?: Options): string => JSON.stringify(build(raw, options));
const layerOf = (plan: any, id: string): any => plan.audioLayers.find((l: any) => l.id === id);
const layerIds = (plan: any): string[] => plan.audioLayers.map((l: any) => l.id);
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** 全トラックの pan キーを除いた複製(pan 無しの同じプロジェクト) */
function plainOf(raw: Obj): Obj {
  const copy = JSON.parse(JSON.stringify(raw));
  for (const t of copy.tracks ?? []) delete t.pan;
  return copy;
}

/** pan キーと requires の audio.pan を除き、requires が空なら requires を消して version を 1 にした JSON */
function stripPan(planJson: string): string {
  const parsed = JSON.parse(planJson);
  for (const layer of parsed.audioLayers) delete layer.pan;
  if (parsed.requires) {
    parsed.requires = parsed.requires.filter((name: string) => name !== "audio.pan");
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

// ---------------------------------------------------------------------------
// 共有ベクタ
// ---------------------------------------------------------------------------

type Num = number | string;
interface Fade { start: number; end: number; inSec: number; outSec: number }
interface Eq { lowDb: number; midDb: number; highDb: number }
interface VectorFile {
  schema: number;
  supportedFeatures: string[];
  capabilities: string[];
  plans: {
    valid: { id: string; plan: string; effects: { pan: number | null }[][] }[];
    v1Ignored: { id: string; plan: string }[];
    invalid: { id: string; group: string; expect: string; plan: string }[];
  };
  gains: { pan: number; left: number; right: number }[];
  gainsInvalid: { pan: Num }[];
  process: {
    id: string; format: "f32" | "s16"; sampleRate: number; channels: number; pan: number; segmentStart: number; firstFrame: number;
    eq: Eq | null; fade: Fade | null; duck: { points: [number, number][] } | null; input: Num[]; output: number[];
  }[];
}

let cachedVectors: VectorFile | undefined;
function loadVectors(): VectorFile {
  if (cachedVectors) return cachedVectors;
  const path = join(process.cwd(), "modules/native-export/test-vectors/audio-pan-v2.json");
  expect(existsSync(path), "audio-pan-v2.json がありません。`node scripts/gen-audio-pan-vectors.mjs` で生成してください").toBe(true);
  cachedVectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
  return cachedVectors;
}
const decode = (value: Num): number => (typeof value === "number" ? value : value === "NaN" ? Number.NaN : value === "Infinity" ? Infinity : -Infinity);

/** 1 行を、EQ → fade × duck(本物の既存関数)→ pan の順で処理した結果(チャンネルごと、interleaved) */
function processRow(P: PanModule, row: VectorFile["process"][number]): Float32Array {
  const frames = row.input.length / row.channels;
  const input = row.input.map(decode);
  const channels = [0, 1].map((c) => {
    let channel = Float32Array.from({ length: frames }, (_, f) => {
      const x = input[f * 2 + c]!;
      return row.format === "s16" ? Math.fround(x / 32768) : x;
    });
    if (row.eq) channel = audioEqProcess(channel, row.sampleRate, row.eq);
    return audioDuckProcess(channel, row.sampleRate, row.segmentStart, row.firstFrame, row.duck ?? undefined, row.fade ?? undefined);
  });
  const interleaved = new Float32Array(frames * 2);
  for (let f = 0; f < frames; f++) {
    interleaved[f * 2] = channels[0]![f]!;
    interleaved[f * 2 + 1] = channels[1]![f]!;
  }
  return P.audioPanProcess(interleaved, row.pan);
}

// ---------------------------------------------------------------------------
// AP-J-20: 公開 API
// ---------------------------------------------------------------------------

describe("公開 API と定数 (AP-J-20)", () => {
  it('AP-J-20 公開 API: AUDIO_PAN_FEATURE は "audio.pan"、index.ts が 3 名を再 export、AUDIO_FEATURES は 2 名のまま', () => {
    const P = loadPan();
    expect(P.AUDIO_PAN_FEATURE).toBe("audio.pan");
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    expect(index.AUDIO_PAN_FEATURE, "index.ts が AUDIO_PAN_FEATURE を再 export").toBe("audio.pan");
    expect(typeof index.audioPanGains, "index.ts が audioPanGains を再 export").toBe("function");
    expect(typeof index.audioPanProcess, "index.ts が audioPanProcess を再 export").toBe("function");
    expect(index.audioPanGains).toBe(P.audioPanGains);
    expect(index.audioPanProcess).toBe(P.audioPanProcess);
    // AUDIO_FEATURES は既存テストが固定している 2 名のまま
    expect([...AUDIO_FEATURES]).toStrictEqual(["audio.eq", "audio.fade"]);
    expect([...(index.AUDIO_FEATURES as readonly string[])]).toStrictEqual(["audio.eq", "audio.fade"]);
  });
});

// ---------------------------------------------------------------------------
// AP-J-21〜25: パンニング数式
// ---------------------------------------------------------------------------

describe("audioPanGains (AP-J-21〜23)", () => {
  it("AP-J-21 audioPanGains 代表値: 0 → [1, 1]、±1 → √2 と 0、0.5 → [√0.5, √1.5] が Object.is で一致", () => {
    const { audioPanGains } = loadPan();
    const same = (got: readonly number[], want: readonly number[], label: string) => {
      expect(got, label).toHaveLength(2);
      want.forEach((w, i) => expect(Object.is(got[i], w), `${label}[${i}]: ${got[i]} vs ${w}`).toBe(true));
    };
    same(audioPanGains(0), [1, 1], "p=0");
    same(audioPanGains(-0), [1, 1], "p=-0");
    same(audioPanGains(1), [0, Math.SQRT2], "p=1");
    same(audioPanGains(-1), [Math.SQRT2, 0], "p=-1");
    same(audioPanGains(0.5), [Math.sqrt(0.5), Math.sqrt(1.5)], "p=0.5");
    same(audioPanGains(-0.5), [Math.sqrt(1.5), Math.sqrt(0.5)], "p=-0.5");
    same(audioPanGains(0.25), [Math.sqrt(0.75), Math.sqrt(1.25)], "p=0.25");
    // 呼ぶたびに新しい配列
    expect(audioPanGains(0.5)).not.toBe(audioPanGains(0.5));
    // dB の関係(L = 10·log10(1−p)、R = 10·log10(1+p))
    const [left, right] = audioPanGains(0.5);
    expect(20 * Math.log10(left)).toBeCloseTo(10 * Math.log10(0.5), 12);
    expect(20 * Math.log10(right)).toBeCloseTo(10 * Math.log10(1.5), 12);
  });

  it("AP-J-22 audioPanGains 不変量: 0.01 刻み 201 点で |L²+R²−2| ≤ 1e−15、L(p) と R(−p) がビット一致、R は単調増加", () => {
    const { audioPanGains } = loadPan();
    let previousRight = -Infinity;
    let previousLeft = Infinity;
    for (let k = -100; k <= 100; k++) {
      const p = k / 100;
      const [left, right] = audioPanGains(p);
      expect(Math.abs(left * left + right * right - 2), `p=${p}`).toBeLessThanOrEqual(1e-15);
      const [mirrorLeft, mirrorRight] = audioPanGains(-p);
      expect(Object.is(left, mirrorRight), `L(${p}) と R(${-p})`).toBe(true);
      expect(Object.is(right, mirrorLeft), `R(${p}) と L(${-p})`).toBe(true);
      expect(right, `R は単調増加 p=${p}`).toBeGreaterThan(previousRight);
      expect(left, `L は単調減少 p=${p}`).toBeLessThan(previousLeft);
      previousRight = right;
      previousLeft = left;
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeGreaterThanOrEqual(0);
    }
    // 中央は連続(pan 省略時と同じ (1, 1))
    expect(audioPanGains(0)).toStrictEqual([1, 1]);
  });

  it("AP-J-23 audioPanGains 例外: NaN / ±Infinity / ±1.01 / 非数値は RangeError", () => {
    const { audioPanGains, audioPanProcess } = loadPan();
    const bad: unknown[] = [Number.NaN, Infinity, -Infinity, 1.01, -1.01, 1.0000001, -1.0000001, 7, -7, Number.MAX_VALUE, "0.5", null, undefined, {}, [], true];
    for (const value of bad) {
      expect(() => audioPanGains(value as number), `audioPanGains(${String(value)})`).toThrow(RangeError);
      expect(() => audioPanProcess(new Float32Array(4), value as number), `audioPanProcess(${String(value)})`).toThrow(RangeError);
    }
    // 端は受け付ける
    expect(() => audioPanGains(1)).not.toThrow();
    expect(() => audioPanGains(-1)).not.toThrow();
    // ベクタの不正引数の表
    for (const row of loadVectors().gainsInvalid) {
      expect(() => audioPanGains(decode(row.pan)), `gainsInvalid ${String(row.pan)}`).toThrow(RangeError);
    }
  });
});

describe("audioPanProcess (AP-J-24〜25)", () => {
  it("AP-J-24 audioPanProcess: gains / process ベクタ全件が許容 0、入力不変、奇数長は RangeError", () => {
    const P = loadPan();
    const vectors = loadVectors();

    // gains: 全件が Object.is で一致
    expect(vectors.gains.length).toBeGreaterThanOrEqual(201);
    for (const row of vectors.gains) {
      const [left, right] = P.audioPanGains(row.pan);
      expect(Object.is(left, row.left), `gains L(${row.pan}): ${left} vs ${row.left}`).toBe(true);
      expect(Object.is(right, row.right), `gains R(${row.pan}): ${right} vs ${row.right}`).toBe(true);
    }

    // process: 全件が許容 0。チャンクを分けても一括とビット一致
    const rows = vectors.process;
    expect(rows.length).toBeGreaterThanOrEqual(30);
    expect(rows.filter((r) => r.format === "s16").length).toBeGreaterThanOrEqual(12);
    expect(rows.filter((r) => r.eq === null && r.fade === null && r.duck === null).length, "pan 単独の行").toBeGreaterThanOrEqual(8);
    expect(rows.filter((r) => r.eq !== null && r.duck !== null).length, "EQ + duck + pan の行").toBeGreaterThanOrEqual(4);
    for (const row of rows) {
      expect(row.channels, row.id).toBe(2);
      const whole = processRow(P, row);
      expect(whole.length, row.id).toBe(row.input.length);
      for (let i = 0; i < whole.length; i++) {
        const got = row.format === "s16" ? audioPcm16(whole[i]!) : whole[i]!;
        expectClose(got, row.output[i]!, 0, `${row.id}[${i}]`);
        if (row.format === "f32") expect(Number.isFinite(whole[i]!), `${row.id}[${i}] は有限`).toBe(true);
      }
    }

    // pan 単独の行は、そのまま audioPanProcess に入力を渡して一致する(入力は変更されない)
    for (const row of rows.filter((r) => r.eq === null && r.fade === null && r.duck === null && r.format === "f32")) {
      const input = Float32Array.from(row.input.map(decode));
      const snapshot = Float32Array.from(input);
      const out = P.audioPanProcess(input, row.pan);
      expect(out, `${row.id} 新しい配列`).not.toBe(input);
      expectBitEqual(input, snapshot, `${row.id} 入力は変わらない`);
      out.forEach((v, i) => expectClose(v, row.output[i]!, 0, `${row.id}[${i}]`));
      // 状態なし・時刻非依存: 偶数長のチャンクに分けても一括とビット一致
      for (const size of [2, 14, 64]) {
        const chunked = new Float32Array(input.length);
        for (let at = 0; at < input.length; at += size) {
          chunked.set(P.audioPanProcess(input.slice(at, at + size), row.pan), at);
        }
        expectBitEqual(chunked, out, `${row.id} chunk ${size}`);
      }
    }

    // 奇数長は RangeError(入力は変更されない)
    const odd = new Float32Array([0.1, 0.2, 0.3]);
    const oddSnapshot = Float32Array.from(odd);
    expect(() => P.audioPanProcess(odd, 0.5)).toThrow(RangeError);
    expect(() => P.audioPanProcess(new Float32Array(1), 0.5)).toThrow(RangeError);
    expectBitEqual(odd, oddSnapshot, "奇数長でも入力は変わらない");
    // 空は空
    expect(P.audioPanProcess(new Float32Array(0), 0.5)).toHaveLength(0);
    // 凍結した入力でも例外なし
    const frozen = Object.freeze(new Float32Array(0));
    expect(() => P.audioPanProcess(frozen, 0.5)).not.toThrow();
  });

  it("AP-J-24 audioPanProcess: 結果は f32(f64(x) * g)(畳み込まない)で、pan 0 は入力とビット一致、クロスフィードなし", () => {
    const P = loadPan();
    const input = Float32Array.from([0.3, -0.7, 0.9, 0.2, -0.5, 0.4, 0.123456, -0.654321]);
    const out = P.audioPanProcess(input, -0.37);
    const [gl, gr] = P.audioPanGains(-0.37);
    for (let f = 0; f < input.length / 2; f++) {
      expect(Object.is(out[f * 2], Math.fround(input[f * 2]! * gl)), `L[${f}]`).toBe(true);
      expect(Object.is(out[f * 2 + 1], Math.fround(input[f * 2 + 1]! * gr)), `R[${f}]`).toBe(true);
    }
    // 中央は入力とビット一致
    expectBitEqual(P.audioPanProcess(input, 0), input, "pan 0");
    // 左端: 右の内容は消える(クロスフィードなし)。左だけ +3.01 dB
    const left = P.audioPanProcess(Float32Array.from([0.5, 0.25, -0.5, -0.25]), -1);
    expect(Array.from(left).map((v) => (v === 0 ? 0 : v))).toStrictEqual([Math.fround(0.5 * Math.SQRT2), 0, Math.fround(-0.5 * Math.SQRT2), 0]);
    const right = P.audioPanProcess(Float32Array.from([0.5, 0.25, -0.5, -0.25]), 1);
    expect(Array.from(right).map((v) => (v === 0 ? 0 : v))).toStrictEqual([0, Math.fround(0.25 * Math.SQRT2), 0, Math.fround(-0.25 * Math.SQRT2)]);
  });

  it("AP-J-25 audioPanProcess 境界: 非有限サンプルは 0、FLOAT_MAX × √2 は FLOAT_MAX に飽和", () => {
    const P = loadPan();
    // 非有限は 0(pan 後も 0。NaN / Infinity を広げない)
    const dirty = Float32Array.from([Number.NaN, Infinity, -Infinity, Number.NaN, 0.5, Number.NaN, Infinity, -0.5]);
    for (const pan of [-1, -0.5, 0, 0.5, 1]) {
      const out = P.audioPanProcess(dirty, pan);
      [0, 1, 2, 3, 5, 6].forEach((i) => expect(Object.is(out[i], 0), `pan ${pan} [${i}] は +0`).toBe(true));
      expect(Number.isFinite(out[4]!) && Number.isFinite(out[7]!)).toBe(true);
    }
    // FLOAT_MAX × √2 は FLOAT_MAX に飽和(Infinity にならない)
    const big = Float32Array.from([F32_MAX, F32_MAX, -F32_MAX, -F32_MAX]);
    const toLeft = P.audioPanProcess(big, -1);
    expect(Array.from(toLeft).map((v) => (v === 0 ? 0 : v))).toStrictEqual([F32_MAX, 0, -F32_MAX, 0]);
    const toRight = P.audioPanProcess(big, 1);
    expect(Array.from(toRight).map((v) => (v === 0 ? 0 : v))).toStrictEqual([0, F32_MAX, 0, -F32_MAX]);
    // 中間の pan でも、増える側は飽和し、減る側は有限
    const half = P.audioPanProcess(big, -0.5);
    expect(half[0]).toBe(F32_MAX);
    expect(half[2]).toBe(-F32_MAX);
    expect(half[1]).toBe(Math.fround(F32_MAX * Math.sqrt(0.5)));
    expect(Array.from(half).every(Number.isFinite)).toBe(true);
    // 16bit 経路: 満振れ s16 は pcm16 で 32767 / −32768 に飽和
    const full = Float32Array.from([32767 / 32768, 32767 / 32768, -1, -1]);
    const sat = P.audioPanProcess(full, -1);
    expect(audioPcm16(sat[0]!)).toBe(32767);
    expect(audioPcm16(sat[2]!)).toBe(-32768);
    expect(audioPcm16(sat[1]!)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// AP-J-26〜35: builder
// ---------------------------------------------------------------------------

describe("builder: 基本と省略規約 (AP-J-26〜29)", () => {
  it("AP-J-26 builder 基本: bgm トラック pan −0.5 → 層に pan: −0.5、version 2、requires [\"audio.pan\"]、キー順 id, kind, segments, pan", () => {
    const raw = pBed(-0.5);
    const plan = build(raw);
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["audio.pan"]);
    const bed = layerOf(plan, "b1");
    expect(bed.pan).toBe(-0.5);
    expect(Object.keys(bed)).toStrictEqual(["id", "kind", "segments", "pan"]);
    expect(bed.kind).toBe("bgm");
    expect(bed.segments).toHaveLength(1);
    // pan を持つのはその層だけ。映像トラックの層(own・pan 無し)には付かない
    const clipLayer = layerOf(plan, "v1");
    expect(hasOwn(clipLayer, "pan")).toBe(false);
    expect(Object.keys(clipLayer)).toStrictEqual(["id", "kind", "segments"]);
    // segment には pan を付けない(層のプロパティ)
    for (const layer of plan.audioLayers) for (const segment of layer.segments) expect(hasOwn(segment, "pan")).toBe(false);
    for (const layer of plan.videoLayers) for (const segment of layer.segments) expect(hasOwn(segment, "pan")).toBe(false);
    // wire では segments の直後に pan
    expect(JSON.stringify(plan)).toMatch(/"id":"b1","kind":"bgm","segments":\[\{[^\]]*\}\],"pan":-0\.5\}/);
    // 右にも振れる。端も許容
    expect(layerOf(build(pBed(1)), "b1").pan).toBe(1);
    expect(layerOf(build(pBed(-1)), "b1").pan).toBe(-1);
    expect(layerOf(build(pBed(0.01)), "b1").pan).toBe(0.01);
    // audio トラックにも付く(kind audio)
    const audio = build(project([vtrack([voiceClip()]), atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3 })], { pan: 0.3 })]));
    expect(layerOf(audio, "a1").pan).toBe(0.3);
    expect(layerOf(audio, "a1").kind).toBe("audio");
    expect(audio.requires).toStrictEqual(["audio.pan"]);
    // 同じプロジェクトを pan 無しにすると v1 の version 1 で、audioLayers は pan の有無だけが違う
    expect(stripPan(JSON.stringify(plan))).toBe(json(plainOf(raw)));
  });

  it("AP-J-27 省略規約: pan が undefined / 0 / −0 / NaN / \"0.5\" / Infinity なら pan 無しビルドとバイト一致(version 1)", () => {
    const want = json(pBed());
    expect(JSON.parse(want).version).toBe(1);
    expect(JSON.parse(want).requires).toBeUndefined();
    for (const value of [undefined, 0, -0, Number.NaN, "0.5", Infinity, -Infinity, null, true, {}, [], 0.004, -0.004]) {
      const raw = pBed(value);
      const got = json(raw);
      expect(got, `pan=${String(value)}`).toBe(want);
      const plan = build(raw);
      expect(plan.version).toBe(1);
      expect(hasOwn(plan, "requires")).toBe(false);
      for (const layer of plan.audioLayers) expect(hasOwn(layer, "pan"), `pan=${String(value)} の層`).toBe(false);
    }
    // トラックに pan キーが無いプロジェクトも同じ
    expect(json(plainOf(pBed(0.5)))).toBe(want);
  });

  it("AP-J-28 正規化: 7 は 1、−7 は −1、0.257 は 0.26", () => {
    expect(layerOf(build(pBed(7)), "b1").pan).toBe(1);
    expect(layerOf(build(pBed(-7)), "b1").pan).toBe(-1);
    expect(layerOf(build(pBed(0.257)), "b1").pan).toBe(0.26);
    expect(layerOf(build(pBed(-0.257)), "b1").pan).toBe(-0.26);
    expect(layerOf(build(pBed(0.254)), "b1").pan).toBe(0.25);
    expect(layerOf(build(pBed(0.1 + 0.2)), "b1").pan).toBe(0.3);
    expect(layerOf(build(pBed(1e300)), "b1").pan).toBe(1);
    // 0.01 刻みの全点は恒等で、−0 や 0 は出さない
    for (let k = -100; k <= 100; k++) {
      if (k === 0) continue;
      const pan = layerOf(build(pBed(k / 100)), "b1").pan;
      expect(Object.is(pan, k / 100), `k=${k}: ${pan}`).toBe(true);
    }
    // 出た pan は常に 0 以外・0.01 の倍数・[−1, 1]
    for (const value of [7, -7, 0.257, 0.5, -0.99]) {
      const pan = layerOf(build(pBed(value)), "b1").pan as number;
      expect(pan).not.toBe(0);
      expect(Math.abs(pan)).toBeLessThanOrEqual(1);
      expect(Math.round(pan * 100) / 100).toBe(pan);
    }
  });

  it("AP-J-29 重なりで増えた層(track.id#1)にも同じ pan が付く", () => {
    const raw = project([
      vtrack([voiceClip()]),
      btrack([
        clip("x", { sourceUri: BED_URI, duration: 4, trimEnd: 4 }),
        clip("y", { sourceUri: "file:///bed2.m4a", duration: 4, trimEnd: 4, timelineOffset: 2 }),
      ], { pan: 0.4 }),
    ]);
    const plan = build(raw);
    expect(layerIds(plan)).toStrictEqual(["v1", "b1", "b1#1"]);
    expect(layerOf(plan, "b1").pan).toBe(0.4);
    expect(layerOf(plan, "b1#1").pan).toBe(0.4);
    expect(Object.keys(layerOf(plan, "b1#1"))).toStrictEqual(["id", "kind", "segments", "pan"]);
    expect(plan.requires).toStrictEqual(["audio.pan"]);
    // 重なりのある 3 本でも、全層が同じ pan
    const three = project([
      vtrack([voiceClip()]),
      btrack([
        clip("x", { sourceUri: BED_URI, duration: 4, trimEnd: 4 }),
        clip("y", { sourceUri: "file:///bed2.m4a", duration: 4, trimEnd: 4, timelineOffset: 1 }),
        clip("z", { sourceUri: "file:///bed3.m4a", duration: 4, trimEnd: 4, timelineOffset: 2 }),
      ], { pan: -0.6 }),
    ]);
    const planThree = build(three);
    const beds = planThree.audioLayers.filter((l: any) => l.kind === "bgm");
    expect(beds.length).toBeGreaterThanOrEqual(3);
    for (const layer of beds) expect(layer.pan, layer.id).toBe(-0.6);
  });
});

describe("builder: クリップ音声と層の分割 (AP-J-30〜33)", () => {
  it("AP-J-30 クリップ音声(own): 映像トラックの pan が clip 層に付き、オーバーレイ映像トラックは自トラックの pan", () => {
    const own = build(project([vtrack([voiceClip()], { pan: -0.3 })]));
    expect(layerIds(own)).toStrictEqual(["v1"]);
    expect(layerOf(own, "v1").pan).toBe(-0.3);
    expect(layerOf(own, "v1").kind).toBe("clip");
    expect(own.requires).toStrictEqual(["audio.pan"]);

    const overlay = build(project([
      vtrack([voiceClip()], { pan: -0.3 }),
      track("video", "v2", [clip("o1", { sourceUri: OTHER_URI, duration: 6, trimEnd: 6 })], { pan: 0.6 }),
    ]));
    expect(layerOf(overlay, "v1").pan).toBe(-0.3);
    expect(layerOf(overlay, "v2").pan).toBe(0.6);
    expect(overlay.requires).toStrictEqual(["audio.pan", "layer.multi"]);

    // オーバーレイだけに pan があっても、v1 には付かない
    const onlyOverlay = build(project([
      vtrack([voiceClip()]),
      track("video", "v2", [clip("o1", { sourceUri: OTHER_URI, duration: 6, trimEnd: 6 })], { pan: 0.6 }),
    ]));
    expect(hasOwn(layerOf(onlyOverlay, "v1"), "pan")).toBe(false);
    expect(layerOf(onlyOverlay, "v2").pan).toBe(0.6);

    // 映像トラックの pan は、bgm トラックの pan とは独立
    const both = build(project([vtrack([voiceClip()], { pan: 0.2 }), btrack([bedClip()], { pan: -0.8 })]));
    expect(layerOf(both, "v1").pan).toBe(0.2);
    expect(layerOf(both, "b1").pan).toBe(-0.8);
  });

  it("AP-J-31 リンク音声: linked セグメントは先頭 audio トラックの pan に従い、映像トラックの pan は使わない", () => {
    const linkedProject = (videoPan: unknown, audioPan: unknown, extra: Obj[] = []) => project([
      vtrack([voiceClip()], videoPan === undefined ? {} : { pan: videoPan }),
      atrack([linkedClip()], audioPan === undefined ? {} : { pan: audioPan }),
      ...extra,
    ]);

    // A1 の pan が効く。映像トラック(0.9)は無視
    const effective = build(linkedProject(0.9, -0.4));
    expect(layerIds(effective)).toStrictEqual(["v1"]);
    expect(effective.audioLayers[0].segments[0].uri).toBe(VOICE_URI);
    expect(layerOf(effective, "v1").pan).toBe(-0.4);
    expect(effective.requires).toStrictEqual(["audio.pan"]);

    // A1 に pan が無ければ、映像トラックの pan(0.9)があっても pan 無し・pan 無しビルドとバイト一致
    const ignored = linkedProject(0.9, undefined);
    expect(hasOwn(layerOf(build(ignored), "v1"), "pan")).toBe(false);
    expect(build(ignored).requires).toBeUndefined();
    expect(json(ignored)).toBe(json(plainOf(ignored)));

    // 2 つ目の audio トラックの pan は使わない(先頭の audio トラックだけ)
    const second = linkedProject(undefined, 0.3, [
      track("audio", "a2", [clip("m2", { sourceUri: "file:///m2.mp3", duration: 3, trimEnd: 3 })], { pan: -0.8 }),
    ]);
    const secondPlan = build(second);
    expect(layerOf(secondPlan, "v1").pan).toBe(0.3);
    expect(layerOf(secondPlan, "a2").pan).toBe(-0.8);

    // linked でも pan を後から付けるのは A1 だけで、A1 の層自体は(リンクで吸収されるため)出ない
    expect(layerIds(effective)).not.toContain("a1");

    // 映像トラックの pan が違っても、linked だけの層は A1 の pan で 1 層のまま(分割しない)
    const same = build(linkedProject(-0.9, 0.5));
    expect(layerIds(same)).toStrictEqual(["v1"]);
    expect(layerOf(same, "v1").pan).toBe(0.5);
  });

  it("AP-J-32 分割: own と linked の実効 pan が異なると id 層(own)→ id#linked 層(linked)の順に分かれ、同値なら分割しない", () => {
    // v1: [VOICE(linked) 0-2, OTHER(own) 2-4, VOICE(linked) 4-6, OTHER(own) 6-8]。A1 は VOICE にリンクする
    const mixed = (videoPan: unknown, audioPan: unknown, extra: Obj[] = []) => project([
      vtrack([
        clip("c1", { sourceUri: VOICE_URI, duration: 2, trimEnd: 2, timelineOffset: 0 }),
        clip("c2", { sourceUri: OTHER_URI, duration: 2, trimEnd: 2, timelineOffset: 2 }),
        clip("c3", { sourceUri: VOICE_URI, duration: 2, trimEnd: 2, timelineOffset: 4 }),
        clip("c4", { sourceUri: OTHER_URI, duration: 2, trimEnd: 2, timelineOffset: 6 }),
      ], videoPan === undefined ? {} : { pan: videoPan }),
      atrack([linkedClip()], audioPan === undefined ? {} : { pan: audioPan }),
      ...extra,
    ]);

    // 異なる: own(OTHER)= v1 が先、linked(VOICE)= v1#linked が後
    const split = build(mixed(0.5, -0.5, [btrack([bedClip()])]));
    expect(layerIds(split)).toStrictEqual(["v1", "v1#linked", "b1"]);
    const own = layerOf(split, "v1");
    const linked = layerOf(split, "v1#linked");
    expect(own.kind).toBe("clip");
    expect(linked.kind).toBe("clip");
    expect(own.segments.map((s: any) => [s.uri, s.start])).toStrictEqual([[OTHER_URI, 2], [OTHER_URI, 6]]);
    expect(linked.segments.map((s: any) => [s.uri, s.start])).toStrictEqual([[VOICE_URI, 0], [VOICE_URI, 4]]);
    expect(own.pan).toBe(0.5);
    expect(linked.pan).toBe(-0.5);
    expect(Object.keys(own)).toStrictEqual(["id", "kind", "segments", "pan"]);
    expect(Object.keys(linked)).toStrictEqual(["id", "kind", "segments", "pan"]);
    expect(split.requires).toStrictEqual(["audio.pan"]);
    // 分割しても、音声セグメントの総数は同じ
    const total = (p: any) => p.audioLayers.flatMap((l: any) => l.segments).length;
    expect(total(split)).toBe(total(build(plainOf(mixed(0.5, -0.5, [btrack([bedClip()])])))));

    // own だけ pan(linked は 0): own 層に pan、linked 層は pan キー無し
    const ownOnly = build(mixed(0.5, undefined));
    expect(layerIds(ownOnly)).toStrictEqual(["v1", "v1#linked"]);
    expect(layerOf(ownOnly, "v1").pan).toBe(0.5);
    expect(hasOwn(layerOf(ownOnly, "v1#linked"), "pan")).toBe(false);
    expect(ownOnly.requires).toStrictEqual(["audio.pan"]);

    // linked だけ pan(own は 0): own 層は pan キー無し、linked 層に pan
    const linkedOnly = build(mixed(undefined, -0.5));
    expect(layerIds(linkedOnly)).toStrictEqual(["v1", "v1#linked"]);
    expect(hasOwn(layerOf(linkedOnly, "v1"), "pan")).toBe(false);
    expect(layerOf(linkedOnly, "v1#linked").pan).toBe(-0.5);

    // 同値なら分割しない(現行と同じ 1 層。セグメントは元の順)
    const same = build(mixed(0.5, 0.5));
    expect(layerIds(same)).toStrictEqual(["v1"]);
    expect(layerOf(same, "v1").pan).toBe(0.5);
    expect(layerOf(same, "v1").segments.map((s: any) => [s.uri, s.start])).toStrictEqual([[VOICE_URI, 0], [OTHER_URI, 2], [VOICE_URI, 4], [OTHER_URI, 6]]);
    // どちらも pan 無しなら現行と同じ(分割なし・pan なし)
    const none = mixed(undefined, undefined);
    expect(layerIds(build(none))).toStrictEqual(["v1"]);
    expect(json(none)).toBe(json(plainOf(none)));
    // 実効値で比べる: 映像トラックが 0.5、A1 も 0.5 でなければ分かれる / own が 0 で linked も 0 なら分かれない
    expect(layerIds(build(mixed(0, 0)))).toStrictEqual(["v1"]);
    // linked だけの層・own だけの層は、分割の対象外
    const onlyLinked = project([vtrack([voiceClip()], { pan: 0.9 }), atrack([linkedClip()], { pan: -0.2 })]);
    expect(layerIds(build(onlyLinked))).toStrictEqual(["v1"]);
    const onlyOwn = project([vtrack([voiceClip()], { pan: 0.9 }), atrack([linkedClip({ sourceUri: OTHER_URI })], { pan: -0.2 })]);
    expect(layerIds(build(onlyOwn))).toStrictEqual(["v1", "a1"]);
  });

  it("AP-J-33 対象外: レガシー bgmTrack 層・voiceOver 層・tracks の無いプロジェクトは pan を持たない", () => {
    const legacyRoot = {
      bgmTrack: { id: "bg", title: "t", category: "c", uri: "file:///bgm.m4a", duration: 4, volume: 1 },
      voiceOvers: [{ uri: "file:///vo.m4a", startTime: 0, duration: 2, volume: 1 }],
    };
    // 映像トラックに pan があっても、レガシー層には付かない
    const raw = project([vtrack([voiceClip()], { pan: 0.5 })], legacyRoot);
    const plan = build(raw);
    expect(layerIds(plan)).toStrictEqual(["v1", "bg", "voice-over-0"]);
    expect(layerOf(plan, "v1").pan).toBe(0.5);
    expect(hasOwn(layerOf(plan, "bg"), "pan")).toBe(false);
    expect(hasOwn(layerOf(plan, "voice-over-0"), "pan")).toBe(false);
    expect(layerOf(plan, "bg").kind).toBe("bgm");
    expect(layerOf(plan, "voice-over-0").kind).toBe("voiceOver");
    // pan が一切無ければ、レガシー層だけのプランに pan も requires も無い
    const noPan = project([vtrack([voiceClip()])], legacyRoot);
    const noPanPlan = build(noPan);
    expect(noPanPlan.requires).toBeUndefined();
    for (const layer of noPanPlan.audioLayers) expect(hasOwn(layer, "pan")).toBe(false);
    // pan キーを足さない限り、レガシー層を含むプランは pan 無しビルドとバイト一致
    expect(json(noPan)).toBe(json(plainOf(noPan)));

    // tracks の無い(旧形式)プロジェクト
    for (const legacy of [base({ tracks: undefined }), base({ tracks: [] }), base({ tracks: undefined, ...legacyRoot })]) {
      const legacyPlan = build(legacy);
      expect(legacyPlan.requires).toBeUndefined();
      expect(legacyPlan.version).toBe(1);
      for (const layer of legacyPlan.audioLayers) expect(hasOwn(layer, "pan"), String(layer.id)).toBe(false);
    }
  });
});

describe("builder: 省略と requires (AP-J-34〜36)", () => {
  it("AP-J-34 無音層: 全セグメント gain 0 の層は pan を持たず、ミュート / 非ソロ / 非表示トラックの pan は requires に出ない", () => {
    // クリップ音量 0 / トラック音量 0: 層は出るが gain が 0 → pan 無し・requires 無し・pan 無しビルドとバイト一致
    const silentClip = pBed(0.5, { volume: 0 });
    const silentPlan = build(silentClip);
    expect(layerOf(silentPlan, "b1").segments[0].gain).toBe(0);
    expect(hasOwn(layerOf(silentPlan, "b1"), "pan")).toBe(false);
    expect(silentPlan.requires).toBeUndefined();
    expect(json(silentClip)).toBe(json(plainOf(silentClip)));

    const silentTrack = project([vtrack([voiceClip()]), btrack([bedClip()], { pan: 0.5, volume: 0 })]);
    expect(hasOwn(layerOf(build(silentTrack), "b1") ?? {}, "pan")).toBe(false);
    expect(build(silentTrack).requires).toBeUndefined();
    expect(json(silentTrack)).toBe(json(plainOf(silentTrack)));

    // 1 つでも gain > 0 のセグメントがあれば pan を持つ(同じ層に gain 0 と gain 1)
    const mixedGain = project([
      vtrack([voiceClip()]),
      btrack([
        clip("x", { sourceUri: BED_URI, duration: 2, trimEnd: 2, volume: 0 }),
        clip("y", { sourceUri: BED_URI, duration: 2, trimEnd: 2, timelineOffset: 2 }),
      ], { pan: 0.5 }),
    ]);
    const mixedPlan = build(mixedGain);
    expect(layerOf(mixedPlan, "b1").segments.map((s: any) => s.gain)).toStrictEqual([0, 1]);
    expect(layerOf(mixedPlan, "b1").pan).toBe(0.5);
    expect(mixedPlan.requires).toStrictEqual(["audio.pan"]);

    // loudness 適用後に判定する(0 × 倍率は 0 のまま、正の gain は正のまま)
    expect(hasOwn(layerOf(build(silentClip, { loudnessGain: 1.25 }), "b1"), "pan")).toBe(false);
    expect(layerOf(build(pBed(0.5), { loudnessGain: 1.25 }), "b1").pan).toBe(0.5);
    expect(build(pBed(0.5), { loudnessGain: 1.25 }).requires).toStrictEqual(["audio.pan"]);

    // ミュート / 非ソロ / 非表示のトラックは層が出ないので、その pan は requires に寄与しない
    const muted = project([vtrack([voiceClip()]), btrack([bedClip()], { pan: 0.5, isMuted: true })]);
    const notSolo = project([vtrack([voiceClip()], { isSolo: true }), btrack([bedClip()], { pan: 0.5 })]);
    const hidden = project([vtrack([voiceClip()]), btrack([bedClip()], { pan: 0.5, isHidden: true })]);
    const mutedVideo = project([vtrack([voiceClip()], { pan: 0.5, isMuted: true }), btrack([bedClip()])]);
    for (const [label, raw] of [["ミュート", muted], ["非ソロ", notSolo], ["非表示", hidden], ["ミュートした映像", mutedVideo]] as const) {
      const plan = build(raw);
      expect(plan.requires, label).toBeUndefined();
      for (const layer of plan.audioLayers) expect(hasOwn(layer, "pan"), `${label} ${String(layer.id)}`).toBe(false);
      expect(json(raw), `${label}: pan 無しビルドとバイト一致`).toBe(json(plainOf(raw)));
    }
    // 聞こえるトラックの pan だけが requires に出る(ソロの bgm)
    const soloBed = project([vtrack([voiceClip()], { pan: 0.7 }), btrack([bedClip()], { pan: -0.5, isSolo: true })]);
    const soloPlan = build(soloBed);
    expect(layerIds(soloPlan)).toStrictEqual(["b1"]);
    expect(layerOf(soloPlan, "b1").pan).toBe(-0.5);
    expect(soloPlan.requires).toStrictEqual(["audio.pan"]);
  });

  it("AP-J-35 omit: [\"audio.pan\"] と \"v2\" は pan 無しビルドとバイト一致(分割も無し)、audio.eq だけの omit では pan が残り、未知名は無視", () => {
    const splitting = (): Obj => project([
      vtrack([
        clip("c1", { sourceUri: VOICE_URI, duration: 2, trimEnd: 2, timelineOffset: 0 }),
        clip("c2", { sourceUri: OTHER_URI, duration: 2, trimEnd: 2, timelineOffset: 2 }),
      ], { pan: 0.5 }),
      atrack([linkedClip()], { pan: -0.5 }),
      btrack([bedClip({ audioEq: EQ })], { pan: 0.25 }),
    ]);
    const projects: [string, Obj][] = [
      ["bgm", pBed(-0.5)],
      ["own", project([vtrack([voiceClip()], { pan: -0.3 })])],
      ["linked", project([vtrack([voiceClip()]), atrack([linkedClip()], { pan: 0.4 })])],
      ["分割するプロジェクト", splitting()],
    ];
    for (const [label, raw] of projects) {
      const without = json(plainOf(raw));
      expect(json(raw, { omit: ["audio.pan"] }), `${label} omit audio.pan`).toBe(json(plainOf(raw), { omit: ["audio.pan"] }));
      expect(json(raw, { omit: ["audio.pan"] }), `${label} omit audio.pan は pan 無しビルドと一致`).toBe(without);
      expect(json(raw, { omit: "v2" }), `${label} v2`).toBe(json(plainOf(raw), { omit: "v2" }));
      const v2Plan = build(raw, { omit: "v2" });
      for (const layer of v2Plan.audioLayers) expect(hasOwn(layer, "pan"), `${label} v2 ${String(layer.id)}`).toBe(false);
      expect(v2Plan.requires ?? []).not.toContain("audio.pan");
      expect(layerIds(build(raw, { omit: ["audio.pan"] })), `${label}: 分割は起きない`).toStrictEqual(layerIds(build(plainOf(raw))));
      // 未知名は無視される(pan は残る)
      expect(json(raw, { omit: ["zzz.unknown"] }), `${label} 未知名`).toBe(json(raw));
      expect(json(raw, { omit: [] }), `${label} 空の omit`).toBe(json(raw));
    }
    // audio.eq だけの omit では pan が残る(EQ だけが落ちる)
    const withEq = splitting();
    const eqOmitted = build(withEq, { omit: ["audio.eq"] });
    expect(eqOmitted.requires).toStrictEqual(["audio.pan"]);
    expect(layerOf(eqOmitted, "b1").pan).toBe(0.25);
    expect(layerOf(eqOmitted, "b1").segments.every((s: any) => !hasOwn(s, "eq"))).toBe(true);
    expect(json(withEq, { omit: ["audio.eq"] })).not.toBe(json(withEq, { omit: ["audio.pan", "audio.eq"] }));
    // 他の音声 omit も pan を消さない
    expect(layerOf(build(pBed(-0.5), { omit: ["audio.fade"] }), "b1").pan).toBe(-0.5);
    expect(layerOf(build(pBed(-0.5), { omit: ["audio.duck"] }), "b1").pan).toBe(-0.5);
  });

  it("AP-J-36 requires 順: duck + eq + fade + pan + blend で [\"audio.duck\",\"audio.eq\",\"audio.fade\",\"audio.pan\",\"fx.blend\"]", () => {
    const raw = project([
      vtrack([voiceClip()]),
      // blend は上のレイヤーのクリップだけが読むので、オーバーレイ映像トラック(layer.multi も要求する)
      track("video", "v2", [clip("o1", { sourceUri: OTHER_URI, duration: 6, trimEnd: 6, blendMode: "multiply" })]),
      btrack([bedClip({ autoDuck: true, autoDuckAmount: 50, audioEq: EQ, audioFadeIn: 1, audioFadeOut: 1 })], { pan: -0.5 }),
    ]);
    const plan = build(raw, { duck: { speech: SPEECH } });
    const requires = plan.requires as string[];
    expect(requires).toStrictEqual([...requires].sort());
    expect(requires).toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "audio.pan", "fx.blend", "layer.multi"]);
    // spec の 5 名だけを取り出すと、その並び
    expect(requires.filter((name) => ["audio.duck", "audio.eq", "audio.fade", "audio.pan", "fx.blend"].includes(name)))
      .toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "audio.pan", "fx.blend"]);
    expect(requires.indexOf("audio.pan")).toBe(requires.indexOf("audio.fade") + 1);
    expect(requires.indexOf("fx.blend")).toBe(requires.indexOf("audio.pan") + 1);
    expect(new Set(requires).size).toBe(requires.length);
    expect(plan.version).toBe(2);
    // 層には pan、bed の segment には duck / eq / fade が残る
    const bed = layerOf(plan, "b1");
    expect(bed.pan).toBe(-0.5);
    expect(hasOwn(bed.segments[0], "duck")).toBe(true);
    expect(hasOwn(bed.segments[0], "eq")).toBe(true);
    expect(hasOwn(bed.segments[0], "fade")).toBe(true);
    // pan を持たない build の requires は audio.pan を除いただけ
    const without = build(plainOf(raw), { duck: { speech: SPEECH } });
    expect(without.requires).toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "fx.blend", "layer.multi"]);
    // 先頭の audio.duck の前後・pan だけの単独
    expect(build(pBed(0.5)).requires).toStrictEqual(["audio.pan"]);
    expect(build(project([vtrack([voiceClip()], { pan: 0.5 }), btrack([bedClip({ audioEq: EQ })])])).requires).toStrictEqual(["audio.eq", "audio.pan"]);
    // geom.flip など video 側の名前より前
    const flip = project([vtrack([voiceClip({ flipH: true })], { pan: 0.5 })]);
    const flipRequires = build(flip).requires as string[] | undefined;
    if (flipRequires) expect(flipRequires.indexOf("audio.pan")).toBeLessThan(flipRequires.length);
  });
});

describe("builder: 不変・純粋・ベクタ整合 (AP-J-37〜40)", () => {
  it("AP-J-37 差分不変: 分割の無いケースで pan キーと audio.pan を除くと pan 無しビルドと一致し、segment の gain / eq / fade / duck は不変", () => {
    const rich = (pan?: unknown): Obj => project([
      vtrack([voiceClip({ volume: 0.8 })], pan === undefined ? {} : { pan }),
      atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3, audioEq: EQ })], pan === undefined ? {} : { pan }),
      btrack([bedClip({ autoDuck: true, autoDuckAmount: 50, audioEq: EQ, audioFadeIn: 1, audioFadeOut: 1, volume: 1.5 })], pan === undefined ? {} : { pan }),
    ]);
    const cases: [string, Obj, Options | undefined][] = [
      ["bgm", pBed(-0.5), undefined],
      ["bgm + eq", pBed(0.25, { audioEq: EQ }), undefined],
      ["bgm + fade", pBed(0.25, { audioFadeIn: 1, audioFadeOut: 1 }), undefined],
      ["bgm + duck", pBed(0.25, { autoDuck: true, autoDuckAmount: 50 }), { duck: { speech: SPEECH } }],
      ["bgm + 音量 1.5", pBed(0.25, { volume: 1.5 }), undefined],
      ["全トラック同じ pan", rich(0.4), { duck: { speech: SPEECH } }],
      ["own 映像", project([vtrack([voiceClip({ audioEq: EQ })], { pan: 0.5 })]), undefined],
      ["linked", project([vtrack([voiceClip()]), atrack([linkedClip({ audioEq: EQ })], { pan: -0.7 })]), undefined],
      ["loudness", pBed(0.6), { loudnessGain: 1.25 }],
    ];
    for (const [label, raw, options] of cases) {
      const withPan = json(raw, options);
      expect(JSON.parse(withPan).requires ?? [], `${label} 前提: audio.pan を要求する`).toContain("audio.pan");
      expect(stripPan(withPan), label).toBe(json(plainOf(raw), options));
      // 層の数・id・segment の数は同じ(分割しない)
      expect(layerIds(build(raw, options)), `${label} 層`).toStrictEqual(layerIds(build(plainOf(raw), options)));
      // segment の中身は pan 有無で不変
      const a = build(raw, options).audioLayers.flatMap((l: any) => l.segments);
      const b = build(plainOf(raw), options).audioLayers.flatMap((l: any) => l.segments);
      expect(a, `${label} segments`).toStrictEqual(b);
    }
    // 映像側は不変
    expect(build(pBed(-0.5)).videoLayers).toStrictEqual(build(pBed()).videoLayers);
    expect(build(pBed(-0.5)).output).toStrictEqual(build(pBed()).output);
    expect(build(pBed(-0.5)).texts).toStrictEqual(build(pBed()).texts);
  });

  it("AP-J-38 純粋・決定的・JSON 往復、凍結入力で例外なし", () => {
    const raws: Obj[] = [
      pBed(-0.5),
      project([vtrack([voiceClip()], { pan: 0.2 }), atrack([linkedClip()], { pan: -0.2 }), btrack([bedClip()], { pan: 0.9 })]),
      project([
        vtrack([
          clip("c1", { sourceUri: VOICE_URI, duration: 2, trimEnd: 2 }),
          clip("c2", { sourceUri: OTHER_URI, duration: 2, trimEnd: 2, timelineOffset: 2 }),
        ], { pan: 0.5 }),
        atrack([linkedClip()], { pan: -0.5 }),
      ]),
    ];
    for (const raw of raws) {
      const snapshot = JSON.stringify(raw);
      const frozen = deepFreeze(JSON.parse(snapshot) as Obj);
      expect(() => build(frozen), "凍結入力で例外なし").not.toThrow();
      expect(() => build(frozen, { omit: ["audio.pan"] })).not.toThrow();
      expect(() => build(frozen, { omit: "v2" })).not.toThrow();
      // 決定的
      expect(json(raw)).toBe(json(raw));
      expect(json(raw)).toBe(JSON.stringify(build(frozen)));
      // 入力は変更されない
      build(raw);
      expect(JSON.stringify(raw)).toBe(snapshot);
      // JSON 往復で同じ
      const plan = build(raw);
      expect(JSON.stringify(plain(plan))).toBe(JSON.stringify(plan));
      expect(plain(plan)).toStrictEqual(plan);
      // 毎回新しいオブジェクト(共有状態なし)
      expect(build(raw)).not.toBe(build(raw));
      expect(build(raw).audioLayers).not.toBe(build(raw).audioLayers);
    }
    // 他のプロジェクトのビルドが pan の有無に影響されない(順序入れ替え)
    const first = json(pBed(-0.5));
    json(pBed());
    expect(json(pBed(-0.5))).toBe(first);
  });

  it("AP-J-39 planDuckSources: 分割の無いケースで pan の有無によらず同じ 7 メンバー列", () => {
    const planDuckSources = loadPlanDuckSources();
    const ducked = (pan?: unknown, extraTracks: Obj[] = []): Obj => project([
      vtrack([clip("c1", { sourceUri: "file:///tone.mp4", duration: 4, trimEnd: 4 })], pan === undefined ? {} : { pan }),
      ...extraTracks,
      btrack([bedClip({ duration: 4, trimEnd: 4, autoDuck: true, autoDuckAmount: 50 })], pan === undefined ? {} : { pan }),
    ]);
    const projects: [string, (pan?: unknown) => Obj][] = [
      ["bgm と own 映像", ducked],
      ["linked 付き", (pan) => ducked(pan, [atrack([clip("lk", { sourceUri: "file:///tone.mp4", duration: 4, trimEnd: 4 })], pan === undefined ? {} : { pan })])],
      ["audio トラック付き", (pan) => ducked(pan, [atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3 })], pan === undefined ? {} : { pan })])],
    ];
    for (const [label, make] of projects) {
      const without = planDuckSources(make(), S);
      expect(without.length, `${label} 前提: 発話元がある`).toBeGreaterThan(0);
      for (const pan of [-1, -0.5, 0.25, 1, 0, Number.NaN]) {
        const got = planDuckSources(make(pan), S);
        expect(got, `${label} pan=${pan}`).toStrictEqual(without);
        for (const member of got as Record<string, unknown>[]) {
          expect(Object.keys(member), `${label} 7 メンバー`).toStrictEqual(["uri", "start", "end", "sourceIn", "sourceOut", "speed", "gain"]);
        }
      }
      // omit audio.pan でも同じ
      expect(planDuckSources(make(0.5), S, { omit: ["audio.pan"] })).toStrictEqual(without);
    }
  });

  it("AP-J-40 共有ベクタ整合: capabilities が 20 名昇順、plans.valid の pan と requires が整合", () => {
    const vectors = loadVectors();
    expect(vectors.schema).toBe(1);
    expect(vectors.capabilities).toHaveLength(20);
    expect(vectors.capabilities).toStrictEqual([...vectors.capabilities].sort());
    expect(new Set(vectors.capabilities).size).toBe(20);
    expect(vectors.capabilities.indexOf("audio.pan")).toBe(vectors.capabilities.indexOf("audio.fade") + 1);
    expect(vectors.capabilities.indexOf("fx.blend")).toBe(vectors.capabilities.indexOf("audio.pan") + 1);
    expect(vectors.supportedFeatures).toStrictEqual(["geom.crop", "geom.flip"]);
    expect(vectors.plans.valid.length).toBeGreaterThanOrEqual(15);
    expect(vectors.plans.invalid.length).toBeGreaterThanOrEqual(40);
    expect(vectors.plans.v1Ignored.length).toBeGreaterThanOrEqual(4);

    for (const entry of vectors.plans.valid) {
      const body = JSON.parse(entry.plan);
      expect(body.version, entry.id).toBe(2);
      const layers = body.audioLayers as { id: string; segments: unknown[]; pan?: number }[];
      const panned = layers.filter((layer) => hasOwn(layer, "pan"));
      const requires = body.requires as string[];
      expect(requires.includes("audio.pan"), `${entry.id}: audio.pan ⇔ pan を持つ層`).toBe(panned.length > 0);
      expect(requires, `${entry.id}: 昇順`).toStrictEqual([...requires].sort());
      for (const layer of panned) {
        const pan = layer.pan as number;
        expect(Number.isFinite(pan) && Math.abs(pan) <= 1 && pan !== 0 && !Object.is(pan, -0), `${entry.id} pan ${pan}`).toBe(true);
        // ネイティブは 0.01 の倍数を要求しない(builder は常に倍数を出す)。非格子の値は専用の 1 件だけ
        if (entry.id !== "pan_non_grid_value") expect(Math.round(pan * 100) / 100, `${entry.id}: 0.01 の倍数`).toBe(pan);
        expect(layer.segments.length, `${entry.id}: pan を持つ層は空でない`).toBeGreaterThan(0);
        expect(Object.keys(layer), `${entry.id}: キー順`).toStrictEqual(["id", "kind", "segments", "pan"]);
      }
      // effects は層ごと・セグメントごとの pan(無ければ null)
      expect(entry.effects.length, entry.id).toBe(layers.length);
      layers.forEach((layer, li) => {
        expect(entry.effects[li]!.length, `${entry.id} L${li}`).toBe(layer.segments.length);
        for (const effect of entry.effects[li]!) expect(effect.pan, `${entry.id} L${li}`).toBe(layer.pan ?? null);
      });
      // 20 名の capabilities で全て対応できる(audio.pan を含む)
      expect(checkPlanSupport(body, vectors.capabilities), entry.id).toStrictEqual([]);
      // 映像側に pan は無い
      for (const layer of body.videoLayers) {
        expect(hasOwn(layer, "pan"), entry.id).toBe(false);
        for (const segment of layer.segments) expect(hasOwn(segment, "pan"), entry.id).toBe(false);
      }
    }
    // 旧ネイティブ(19 名)では audio.pan だけが不足する
    const old = vectors.capabilities.filter((name) => name !== "audio.pan");
    const canonical = JSON.parse(vectors.plans.valid.find((v) => v.id === "canonical_pan_left_half")!.plan);
    expect(checkPlanSupport(canonical, old)).toStrictEqual(["audio.pan"]);
    // builder の出力はベクタの正準プランと同じ形(pan 付き bgm 層)
    expect(canonical.audioLayers[1].pan).toBe(-0.5);
    expect(Object.keys(canonical.audioLayers[1])).toStrictEqual(["id", "kind", "segments", "pan"]);
    for (const entry of vectors.plans.v1Ignored) expect(JSON.parse(entry.plan).version, entry.id).toBe(1);
    for (const entry of vectors.plans.invalid) expect(["E_PLAN_INVALID", "E_PLAN_VERSION"], entry.id).toContain(entry.expect);
    // 数値ベクタの下限
    expect(vectors.gains.length).toBeGreaterThanOrEqual(201);
    expect(vectors.process.length).toBeGreaterThanOrEqual(30);
    expect(vectors.gainsInvalid.length).toBeGreaterThanOrEqual(10);
  });
});
