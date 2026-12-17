/// <reference types="vite/client" />
/**
 * audio.eq / audio.fade(Pro Audio クリップ効果のネイティブ MP4 書き出し・1B)R3 受け入れテスト(凍結対象):
 * 純粋 DSP ヘルパ・builder の正規化・wire 出力・共有ベクタ。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-fx-spec.md` §3〜§5・§9.1・§10.1(AF-01〜16 の JS 分)・§10.2 のファイル A(AF-B-17〜35)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/audio-fx.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ audio-fx-v2.json は scripts/gen-audio-fx-vectors.mjs が生成する(無い間はベクタを読むテストが失敗する)。
 * AF-B-30(a)(d) と AF-B-32 の「効果無し」側は既存挙動の PIN で、実装前から通る部分を含む。
 *
 * ベクタ内の NaN / ±Infinity は JSON に書けないので、文字列 "NaN" / "Infinity" / "-Infinity" で書かれている
 * (ベクタ冒頭の nonFiniteEncoding 参照)。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyClipFades, applyThreeBandEq } from "../lib/audio-pro";
import type { ExportSettings } from "../lib/export-service";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan } from "../lib/render-plan";
import { SPEED_RAMP_PRESETS } from "../lib/speed-ramp";

// ---------------------------------------------------------------------------
// SPEC §9.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface Eq { lowDb: number; midDb: number; highDb: number }
interface Fade { start: number; end: number; inSec: number; outSec: number }
interface Ramp { start: number; end: number; startGain: number; endGain: number }
type Band = "low" | "mid" | "high";
interface EqState { z: Float64Array }

interface FxModule {
  AUDIO_FEATURES: readonly string[];
  AUDIO_EQ_FREQUENCIES: { low: number; mid: number; high: number };
  AUDIO_EQ_MAX_DB: number;
  normalizeAudioEq: (raw: unknown) => Eq | undefined;
  normalizeAudioFade: (fadeIn: unknown, fadeOut: unknown, start: number, end: number) => Fade | undefined;
  audioEqCoefficients: (band: Band, sampleRate: number, db: number) => [number, number, number, number, number, number];
  createAudioEqState: () => EqState;
  audioEqProcess: (samples: Float32Array, sampleRate: number, eq: Eq, state?: EqState) => Float32Array;
  audioFadeGain: (fade: Fade, t: number) => number;
  audioFadeRamps: (fade: Fade, from: number, to: number) => Ramp[];
  audioEqContinues: (previous: { end: number; eq?: Eq } | undefined, current: { start: number; eq?: Eq }) => boolean;
  audioPcm16: (value: number) => number;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/audio-fx.ts";
const fxModules = import.meta.glob<Partial<FxModule>>("../lib/render-plan/audio-fx.ts", { eager: true });
const FX_FUNCTIONS = [
  "normalizeAudioEq", "normalizeAudioFade", "audioEqCoefficients", "createAudioEqState", "audioEqProcess",
  "audioFadeGain", "audioFadeRamps", "audioEqContinues", "audioPcm16",
] as const;
const FX_CONSTANTS = ["AUDIO_FEATURES", "AUDIO_EQ_FREQUENCIES", "AUDIO_EQ_MAX_DB"] as const;

function loadFx(): FxModule {
  const mod = fxModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/audio-fx.ts がありません").toBeDefined();
  for (const name of FX_FUNCTIONS) {
    expect(typeof mod?.[name], `audio-fx.ts は関数 ${name} を export すること`).toBe("function");
  }
  for (const name of FX_CONSTANTS) {
    expect(mod?.[name], `audio-fx.ts は定数 ${name} を export すること`).toBeDefined();
  }
  return mod as FxModule;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ(SPEC §10)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const TONE_URI = "file:///tone.mp4";
const VOICE: Eq = { lowDb: -4, midDb: 4, highDb: 2 };
const NINE = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
const ELEVEN = ["audio.eq", "audio.fade", ...NINE];
const FX: Obj = { audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 };
const ZERO_ADJ = {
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
/** SPEC §10 の TONE: file:///tone.mp4、4 秒、offset 0 */
const tone = (o: Obj = {}): Obj => clip("c1", { sourceUri: TONE_URI, duration: 4, trimStart: 0, trimEnd: 4, ...o });
const project = (tracks: Obj[], root: Obj = {}): Obj => base({ tracks, ...root });
const toneProject = (o: Obj = {}, root: Obj = {}): Obj => project([vtrack([tone(o)])], root);
const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});

type Options = { omit?: readonly string[] | "v2" };
const build = (raw: Obj, options?: Options): any => buildRenderPlan(raw as unknown as RawProject, S, options);
const json = (raw: Obj, options?: Options): string => JSON.stringify(build(raw, options));
const clipLayer = (plan: any): any => plan.audioLayers.find((l: any) => l.kind === "clip");
const clipSegs = (plan: any): any[] => clipLayer(plan)?.segments ?? [];
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** SPEC §10 の strip: eq / fade と requires の audio.* を除き、空なら requires を消して version を 1 にする */
function strip(planJson: string): string {
  const plan = JSON.parse(planJson);
  for (const layer of plan.audioLayers) {
    for (const segment of layer.segments) {
      delete segment.eq;
      delete segment.fade;
    }
  }
  if (plan.requires) {
    plan.requires = plan.requires.filter((name: string) => !name.startsWith("audio."));
    if (plan.requires.length === 0) {
      delete plan.requires;
      plan.version = 1;
    }
  }
  return JSON.stringify(plan);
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
// 共有ベクタ(SPEC §11)
// ---------------------------------------------------------------------------

type Num = number | string;
interface Effects { eq: Eq | null; fade: Fade | null }
interface VectorFile {
  schema: number;
  supportedFeatures: string[];
  capabilities: string[];
  frequencies: { low: number; mid: number; high: number };
  maxDb: number;
  plans: {
    valid: { id: string; plan: string; effects: Effects[][] }[];
    v1Ignored: { id: string; plan: string }[];
    invalid: { id: string; group: string; expect: string; plan: string }[];
  };
  coefficients: { id: string; band: Band; sampleRate: number; db: number; raw: number[] }[];
  responses: { id: string; sampleRate: number; eq: Eq; input: Num[]; output: number[] }[];
  fades: { id: string; fade: Fade; times: number[]; gains: number[] }[];
  normalize: { id: string; fadeIn: number; fadeOut: number; start: number; end: number; fade: Fade }[];
  ramps: { id: string; fade: Fade; from: number; to: number; ramps: Ramp[] }[];
  runs: { id: string; segments: { start: number; end: number; eq: Eq | null }[]; continues: boolean[] }[];
  pcm16: { value: Num; out: number }[];
}

let cachedVectors: VectorFile | undefined;
function loadVectors(): VectorFile {
  if (cachedVectors) return cachedVectors;
  const path = join(process.cwd(), "modules/native-export/test-vectors/audio-fx-v2.json");
  expect(existsSync(path), "audio-fx-v2.json がありません。`node scripts/gen-audio-fx-vectors.mjs` で生成してください").toBe(true);
  cachedVectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
  return cachedVectors;
}
const decode = (value: Num): number => (typeof value === "number" ? value : value === "NaN" ? Number.NaN : value === "Infinity" ? Infinity : -Infinity);
const f32 = (values: Num[]) => Float32Array.from(values.map(decode));

// ---------------------------------------------------------------------------
// AF-01〜AF-16(JS 分): 共有ベクタ
// ---------------------------------------------------------------------------

describe("共有ベクタ: プラン・capabilities・数値 (AF-01〜16)", () => {
  const CANONICAL_SEGMENT =
    '{"uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true,"eq":{"lowDb":-4,"midDb":4,"highDb":2},"fade":{"start":0,"end":4,"inSec":1,"outSec":1}}';

  it("AF-01 代表プラン canonical_both", () => {
    const plan = build(toneProject(FX));
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["audio.eq", "audio.fade"]);
    expect(JSON.stringify(plan.audioLayers[0].segments[0])).toBe(CANONICAL_SEGMENT);

    const entry = loadVectors().plans.valid.find((p) => p.id === "canonical_both");
    expect(entry, "ベクタに canonical_both がある").toBeDefined();
    const wire = JSON.parse(entry!.plan);
    expect(wire.audioLayers[0].segments[0]).toStrictEqual(plan.audioLayers[0].segments[0]);
    expect(JSON.stringify(wire.audioLayers[0].segments[0])).toBe(CANONICAL_SEGMENT);
    expect(wire.requires).toStrictEqual(["audio.eq", "audio.fade"]);
  });

  it("AF-02 plans.valid 全件: effects が各プランと一致し、requires が §3.4 の導出と一致", () => {
    const vectors = loadVectors();
    const ids = vectors.plans.valid.map((p) => p.id);
    for (const required of [
      "canonical_both", "canonical_eq", "canonical_fade", "eq_low_only", "eq_mid_only", "eq_high_only", "eq_extremes",
      "eq_negative_zero_member", "fade_in_only", "fade_out_only", "fade_sum_equals_length", "ramp_pieces", "boosted_gain",
      "kind_audio", "kind_bgm", "mixed_segments", "with_video_features", "no_fx_v2_geom",
    ]) {
      expect(ids, `必須 plan id ${required}`).toContain(required);
    }
    expect(new Set(ids).size, "plan id の重複なし").toBe(ids.length);

    for (const entry of vectors.plans.valid) {
      const wire = JSON.parse(entry.plan);
      const layers = wire.audioLayers as { segments: Obj[] }[];
      expect(entry.effects.length, `${entry.id} layers`).toBe(layers.length);
      layers.forEach((layer, li) => {
        expect(entry.effects[li]!.length, `${entry.id} layer ${li} segments`).toBe(layer.segments.length);
        layer.segments.forEach((segment, si) => {
          expect(plain({ eq: segment.eq ?? null, fade: segment.fade ?? null }), `${entry.id} layer ${li} segment ${si}`)
            .toStrictEqual(plain(entry.effects[li]![si]));
        });
      });
      const all = layers.flatMap((layer) => layer.segments);
      const requires: string[] = wire.requires ?? [];
      expect(requires.includes("audio.eq"), `${entry.id} audio.eq ⇔ eq`).toBe(all.some((s) => hasOwn(s, "eq")));
      expect(requires.includes("audio.fade"), `${entry.id} audio.fade ⇔ fade`).toBe(all.some((s) => hasOwn(s, "fade")));
      expect([...requires].sort(), `${entry.id} requires は昇順`).toStrictEqual(requires);
      expect(wire.version, entry.id).toBe(2);
    }
    const boosted = JSON.parse(vectors.plans.valid.find((p) => p.id === "boosted_gain")!.plan);
    expect(boosted.audioLayers[0].segments[0].gain).toBe(1.5);
    const mixed = vectors.plans.valid.find((p) => p.id === "mixed_segments")!;
    expect(mixed.effects[0]!.map((e) => [e.eq !== null, e.fade !== null])).toStrictEqual([[false, false], [true, false], [false, true]]);
    const withVideo = JSON.parse(vectors.plans.valid.find((p) => p.id === "with_video_features")!.plan);
    expect(withVideo.requires).toStrictEqual(["audio.eq", "audio.fade", "geom.flip", "trans.fade"]);
    const noFx = JSON.parse(vectors.plans.valid.find((p) => p.id === "no_fx_v2_geom")!.plan);
    expect(noFx.requires).toStrictEqual(["geom.flip"]);
  });

  it("AF-09 capabilities: 12 名・昇順・ベクタと一致", () => {
    const vectors = loadVectors();
    const THIRTEEN = ["audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
    expect(vectors.capabilities).toStrictEqual(["audio.duck", ...THIRTEEN, "fx.blend", "fx.blur", "fx.mask", "fx.mask.poly", "key.mask"].sort());
    expect(vectors.capabilities).toHaveLength(19);
    expect([...vectors.capabilities].sort()).toStrictEqual(vectors.capabilities);
    expect(vectors.supportedFeatures).toStrictEqual(["geom.crop", "geom.flip"]);
    expect(vectors.supportedFeatures).toHaveLength(2);
    expect(vectors.frequencies).toStrictEqual({ low: 200, mid: 1000, high: 6000 });
    expect(vectors.maxDb).toBe(12);
  });

  it("AF-10 coefficients 全件: 6 値が許容 0 で一致(0.449 のクランプを含む)", () => {
    const fx = loadFx();
    const rows = loadVectors().coefficients;
    expect(rows.length).toBeGreaterThanOrEqual(120);
    expect(rows.some((r) => r.band === "high" && r.sampleRate === 8000)).toBe(true);
    expect(rows.some((r) => r.band === "high" && r.sampleRate === 11025)).toBe(true);
    for (const row of rows) {
      const got = fx.audioEqCoefficients(row.band, row.sampleRate, row.db);
      expect(got, row.id).toHaveLength(6);
      row.raw.forEach((want, i) => expectClose(got[i]!, want, 0, `${row.id}[${i}]`));
    }
  });

  it("AF-11 responses 全件: ゼロ状態からの出力が許容 0 で一致", () => {
    const fx = loadFx();
    const rows = loadVectors().responses;
    expect(rows.length).toBeGreaterThanOrEqual(60);
    for (const row of rows) {
      const got = fx.audioEqProcess(f32(row.input), row.sampleRate, row.eq);
      expect(got.length, row.id).toBe(row.output.length);
      for (let i = 0; i < got.length; i++) expectClose(got[i]!, row.output[i]!, 0, `${row.id}[${i}]`);
    }
  });

  it("AF-12 チャンク不変: 1 / 7 / 64 / 全長の各チャンクで状態を持ち越した結果が一括処理とビット一致", () => {
    const fx = loadFx();
    for (const row of loadVectors().responses) {
      const input = f32(row.input);
      const whole = fx.audioEqProcess(input, row.sampleRate, row.eq);
      for (const size of [1, 7, 64, input.length]) {
        const state = fx.createAudioEqState();
        const assembled = new Float32Array(input.length);
        for (let at = 0; at < input.length; at += size) {
          const part = fx.audioEqProcess(input.subarray(at, at + size), row.sampleRate, row.eq, state);
          assembled.set(part, at);
        }
        expectBitEqual(assembled, whole, `${row.id} chunk ${size}`);
      }
    }
  });

  it("AF-13 バイパス: 0 のバンドは飛ばす(バンドごとの連鎖と一致)。フェードで g == 1 の区間は入力とビット一致", () => {
    const fx = loadFx();
    const rows = loadVectors().responses;
    expect(rows.filter((r) => r.id.includes("bypass_")).length).toBeGreaterThanOrEqual(8);
    for (const row of rows) {
      const input = f32(row.input);
      const whole = fx.audioEqProcess(input, row.sampleRate, row.eq);
      const stages: Eq[] = [
        { lowDb: row.eq.lowDb, midDb: 0, highDb: 0 },
        { lowDb: 0, midDb: row.eq.midDb, highDb: 0 },
        { lowDb: 0, midDb: 0, highDb: row.eq.highDb },
      ].filter((eq) => eq.lowDb !== 0 || eq.midDb !== 0 || eq.highDb !== 0);
      let chained: Float32Array = input;
      for (const stage of stages) chained = fx.audioEqProcess(chained, row.sampleRate, stage);
      expectBitEqual(whole, chained, `${row.id} cascade`);
    }
    for (const row of loadVectors().fades) {
      const { fade } = row;
      row.times.forEach((t, i) => {
        if (row.gains[i] !== 1) return;
        expect(fx.audioFadeGain(fade, t), `${row.id} t=${t}`).toBe(1);
        const sample = Math.fround(0.3);
        expect(Math.fround(sample * fx.audioFadeGain(fade, t)), `${row.id} t=${t} passthrough`).toBe(sample);
      });
    }
  });

  it("AF-14 fades 全件: audioFadeGain が gains と許容 0 で一致。§4.7 の 12 例", () => {
    const fx = loadFx();
    const rows = loadVectors().fades;
    expect(rows.length).toBeGreaterThanOrEqual(40);
    for (const row of rows) {
      expect(row.times.length, row.id).toBeGreaterThanOrEqual(8);
      row.times.forEach((t, i) => expectClose(fx.audioFadeGain(row.fade, t), row.gains[i]!, 0, `${row.id} t=${t}`));
    }
    const window = { start: 1, end: 5, inSec: 1, outSec: 2 };
    const times = [0.5, 1, 1.25, 1.5, 2, 3, 4, 4.5, 5, 6];
    const want = [0, 0, 0.25, 0.5, 1, 1, 0.5, 0.25, 0, 0];
    times.forEach((t, i) => expectClose(fx.audioFadeGain(window, t), want[i]!, 0, `{1,5,1,2} t=${t}`));
    expect(fx.audioFadeGain({ start: 0, end: 4, inSec: 0, outSec: 1 }, 0)).toBe(1);
    expect(fx.audioFadeGain({ start: 0, end: 4, inSec: 1, outSec: 0 }, 4)).toBe(1);
    // ベクタにも §4.7 の例が入っている
    const spec = rows.find((r) => r.id === "spec_in_out")!;
    expect(spec.fade).toStrictEqual(window);
    expect(spec.times).toStrictEqual(times);
    expect(spec.gains).toStrictEqual(want);
  });

  it("AF-15 runs 全件: 隣接ごとの audioEqContinues が continues と一致", () => {
    const fx = loadFx();
    const rows = loadVectors().runs;
    expect(rows.length).toBeGreaterThanOrEqual(20);
    for (const row of rows) {
      expect(row.continues.length, row.id).toBe(row.segments.length);
      const toSegment = (s: { start: number; end: number; eq: Eq | null }) => ({ start: s.start, end: s.end, ...(s.eq ? { eq: s.eq } : {}) });
      row.segments.forEach((current, i) => {
        const previous = i === 0 ? undefined : toSegment(row.segments[i - 1]!);
        expect(fx.audioEqContinues(previous, toSegment(current)), `${row.id}[${i}]`).toBe(row.continues[i]);
      });
    }
  });

  it("AF-16 pcm16 全件と §4.5 の固定値 11 例", () => {
    const fx = loadFx();
    const rows = loadVectors().pcm16;
    expect(rows.length).toBeGreaterThanOrEqual(30);
    for (const row of rows) expect(fx.audioPcm16(decode(row.value)) + 0, `pcm16(${row.value})`).toBe(row.out);
    const fixed: [number, number][] = [
      [0, 0], [1, 32767], [-1, -32768], [2, 32767], [-2, -32768], [0.5 / 32768, 1], [-0.5 / 32768, 0], [1.5 / 32768, 2],
      [Number.NaN, 0], [Infinity, 0], [-Infinity, 0],
    ];
    expect(fixed).toHaveLength(11);
    for (const [value, out] of fixed) expect(fx.audioPcm16(value) + 0, `pcm16(${value})`).toBe(out);
  });
});

// ---------------------------------------------------------------------------
// AF-B-17〜25: 純粋ヘルパ
// ---------------------------------------------------------------------------

describe("normalizeAudioEq / normalizeAudioFade (AF-B-17〜20)", () => {
  it("AF-B-17 normalizeAudioEq: 非オブジェクトと全 0 は undefined(投げない)", () => {
    const fx = loadFx();
    for (const raw of [null, undefined, 5, "x", true, [], [VOICE], {}, { lowDb: 0, midDb: 0, highDb: 0 }, { lowDb: -0, midDb: 0, highDb: 0 }]) {
      expect(fx.normalizeAudioEq(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });

  it("AF-B-18 normalizeAudioEq: クランプ・非数値は 0・-0 は +0・キー順・別オブジェクト・入力不変", () => {
    const fx = loadFx();
    expect(fx.normalizeAudioEq({ lowDb: 20, midDb: -20, highDb: 3 })).toStrictEqual({ lowDb: 12, midDb: -12, highDb: 3 });
    expect(fx.normalizeAudioEq({ lowDb: Infinity, midDb: -Infinity, highDb: Number.NaN })).toStrictEqual({ lowDb: 12, midDb: -12, highDb: 0 });
    expect(fx.normalizeAudioEq({ lowDb: "4", midDb: null, highDb: 6 })).toStrictEqual({ lowDb: 0, midDb: 0, highDb: 6 });
    const negZero = fx.normalizeAudioEq({ lowDb: -0, midDb: 1, highDb: 0 })!;
    expect(Object.is(negZero.lowDb, 0), "lowDb は +0").toBe(true);
    expect(Object.is(negZero.highDb, 0), "highDb は +0").toBe(true);
    expect(Object.keys(negZero)).toStrictEqual(["lowDb", "midDb", "highDb"]);

    const input = deepFreeze({ highDb: 1, lowDb: 2, midDb: 3, extra: 9, curve: "x" });
    const out = fx.normalizeAudioEq(input)!;
    expect(out).toStrictEqual({ lowDb: 2, midDb: 3, highDb: 1 });
    expect(Object.keys(out)).toStrictEqual(["lowDb", "midDb", "highDb"]);
    expect(out).not.toBe(input);
    expect(input).toStrictEqual({ highDb: 1, lowDb: 2, midDb: 3, extra: 9, curve: "x" });
    expect(fx.normalizeAudioEq(VOICE)).not.toBe(VOICE);
  });

  it("AF-B-19 normalizeAudioFade: 無効値は undefined、負は 0、長さが有限の正数でなければ undefined", () => {
    const fx = loadFx();
    for (const [a, b] of [[Number.NaN, Infinity], ["1", null], [undefined, undefined], [0, -0], [-1, -2]] as [unknown, unknown][]) {
      expect(fx.normalizeAudioFade(a, b, 0, 4), `(${String(a)}, ${String(b)})`).toBeUndefined();
    }
    expect(fx.normalizeAudioFade(-1, 1, 0, 4)).toStrictEqual({ start: 0, end: 4, inSec: 0, outSec: 1 });
    expect(Object.is(fx.normalizeAudioFade(-1, 1, 0, 4)!.inSec, 0)).toBe(true);
    expect(fx.normalizeAudioFade(1, 1, 3, 3), "長さ 0").toBeUndefined();
    expect(fx.normalizeAudioFade(1, 1, 3, 2), "長さ負").toBeUndefined();
    expect(fx.normalizeAudioFade(1, 1, Number.NaN, 2), "start NaN").toBeUndefined();
    expect(fx.normalizeAudioFade(1, 1, 0, Infinity), "end Infinity").toBeUndefined();
    expect(fx.normalizeAudioFade(1, 1, 0, Number.NaN), "end NaN").toBeUndefined();
  });

  it("AF-B-20 normalizeAudioFade の比例縮小: §4.7 の 5 例・normalize ベクタ全件が厳密一致・窓の条件", () => {
    const fx = loadFx();
    expect(fx.normalizeAudioFade(5, 5, 0, 2)).toStrictEqual({ start: 0, end: 2, inSec: 1, outSec: 1 });
    expect(fx.normalizeAudioFade(2, 2, 3, 4)).toStrictEqual({ start: 3, end: 4, inSec: 0.5, outSec: 0.5 });
    expect(fx.normalizeAudioFade(1, 0, 0, 0.5)).toStrictEqual({ start: 0, end: 0.5, inSec: 0.5, outSec: 0 });
    expect(fx.normalizeAudioFade(4, 4, 0, 8)).toStrictEqual({ start: 0, end: 8, inSec: 4, outSec: 4 });
    expect(fx.normalizeAudioFade(0.5, 0.5, 0, 4)).toStrictEqual({ start: 0, end: 4, inSec: 0.5, outSec: 0.5 });

    const rows = loadVectors().normalize;
    expect(rows.length).toBeGreaterThanOrEqual(60);
    for (const row of rows) {
      const got = fx.normalizeAudioFade(row.fadeIn, row.fadeOut, row.start, row.end);
      expect(got, row.id).toBeDefined();
      for (const key of ["start", "end", "inSec", "outSec"] as const) expectClose(got![key], row.fade[key], 0, `${row.id}.${key}`);
      expect(got!.inSec + got!.outSec, `${row.id} 合計`).toBeLessThanOrEqual(row.end - row.start + 1e-9);
      expect(got!.inSec, `${row.id} inSec`).toBeLessThanOrEqual(row.end - row.start);
      expect(got!.outSec, `${row.id} outSec`).toBeLessThanOrEqual(row.end - row.start);
    }
    for (const id of ["spec_shrink_5_5", "spec_shrink_2_2_offset", "spec_out_zero", "spec_sum_equals_length", "spec_no_shrink"]) {
      expect(rows.map((r) => r.id), `ベクタに ${id}`).toContain(id);
    }
  });
});

describe("例外・DSP・フェード・ramp (AF-B-21〜25)", () => {
  it("AF-B-21 例外: 不正な引数は RangeError", () => {
    const fx = loadFx();
    for (const band of ["bass", 5]) expect(() => fx.audioEqCoefficients(band as unknown as Band, 48000, 3), `band ${band}`).toThrow(RangeError);
    for (const rate of [0, -1, Number.NaN, Infinity]) expect(() => fx.audioEqCoefficients("low", rate, 3), `rate ${rate}`).toThrow(RangeError);
    for (const db of [Number.NaN, Infinity, -Infinity]) expect(() => fx.audioEqCoefficients("mid", 48000, db), `db ${db}`).toThrow(RangeError);
    const fade = { start: 0, end: 4, inSec: 1, outSec: 1 };
    for (const t of [Number.NaN, Infinity, -Infinity]) {
      expect(() => fx.audioFadeGain(fade, t), `gain t=${t}`).toThrow(RangeError);
      expect(() => fx.audioFadeRamps(fade, t, 2), `ramps from=${t}`).toThrow(RangeError);
      expect(() => fx.audioFadeRamps(fade, 0, t), `ramps to=${t}`).toThrow(RangeError);
    }
  });

  it("AF-B-22 audio-pro との一致(EQ): applyThreeBandEq とビット一致", () => {
    const fx = loadFx();
    const rng = (() => {
      let s = 0x2468ace;
      return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    })();
    const eqs: Eq[] = [
      { lowDb: 6, midDb: 0, highDb: 0 }, { lowDb: 0, midDb: -6, highDb: 0 }, { lowDb: 0, midDb: 0, highDb: 12 }, VOICE,
      { lowDb: 12, midDb: -12, highDb: 12 }, { lowDb: 0.5, midDb: 0, highDb: 0 }, { lowDb: -12, midDb: 0, highDb: 12 },
      { lowDb: 0, midDb: 0.5, highDb: -0.5 },
    ];
    for (const length of [1, 2, 257, 4096]) {
      const input = Float32Array.from({ length }, () => (rng() * 2 - 1) * 0.8);
      const specials = [Number.NaN, Infinity, -Infinity];
      specials.forEach((value, k) => {
        input[Math.min(length - 1, Math.floor((length * (k + 1)) / 4))] = value;
      });
      for (const sampleRate of [8000, 11025, 44100, 48000, 96000]) {
        for (const eq of eqs) {
          const label = `len ${length} sr ${sampleRate} eq ${JSON.stringify(eq)}`;
          expectBitEqual(fx.audioEqProcess(input, sampleRate, eq), applyThreeBandEq(input, sampleRate, eq), label);
        }
      }
    }
  });

  it("AF-B-23 audioEqProcess: 入力不変・state 省略とゼロ状態が同じ・飛ばしたバンドの state は 0 のまま", () => {
    const fx = loadFx();
    const input = Float32Array.from({ length: 300 }, (_, n) => Math.fround(0.5 * Math.sin((2 * Math.PI * 1000 * n) / 48000)));
    const copy = input.slice();
    const eq = { lowDb: 0, midDb: 6, highDb: 0 };
    const implicit = fx.audioEqProcess(input, 48000, eq);
    expectBitEqual(input, copy, "入力は変更されない");
    expect(implicit).not.toBe(input);
    const state = fx.createAudioEqState();
    expect(state.z).toBeInstanceOf(Float64Array);
    expect(state.z).toHaveLength(6);
    expect([...state.z].every((v) => v === 0)).toBe(true);
    expectBitEqual(fx.audioEqProcess(input, 48000, eq, state), implicit, "明示ゼロ状態");
    const z = [...state.z];
    expect([z[0], z[1], z[4], z[5]], "low と high の z は 0 のまま").toStrictEqual([0, 0, 0, 0]);
    expect(z[2] !== 0 || z[3] !== 0, "mid の z は更新される").toBe(true);
  });

  it("AF-B-24 audio-pro との一致(フェード): applyClipFades と 1e-6、倍精度のゲイン同士は 1e-12", () => {
    const fx = loadFx();
    const R = 48000;
    for (const N of [2, 3, 480, 48000]) {
      for (const [fadeIn, fadeOut] of [[0.01, 0], [0, 0.01], [0.005, 0.005], [1, 1], [5, 0.001]] as [number, number][]) {
        const f = fx.normalizeAudioFade(fadeIn, fadeOut, 0, (N - 1) / R);
        expect(f, `N=${N} (${fadeIn},${fadeOut})`).toBeDefined();
        const ones = new Float32Array(N).fill(1);
        const reference = applyClipFades(ones, R, fadeIn, fadeOut);

        // applyClipFades の式をテスト内で再計算(倍精度)
        const last = N - 1;
        const duration = last / R;
        let a = fadeIn;
        let b = fadeOut;
        const longest = Math.max(a, b);
        const total = a / longest + b / longest;
        if (longest > duration / total) {
          a = (a / longest / total) * duration;
          b = (b / longest / total) * duration;
        }
        let worst = 0;
        let worstDouble = 0;
        for (let i = 0; i < N; i++) {
          const gain = fx.audioFadeGain(f!, i / R);
          worst = Math.max(worst, Math.abs(Math.fround(1 * gain) - reference[i]!));
          const double = Math.min(1, a ? i / R / a : 1, b ? (last - i) / R / b : 1);
          worstDouble = Math.max(worstDouble, Math.abs(gain - double));
        }
        expect(worst, `N=${N} (${fadeIn},${fadeOut}) f32 差`).toBeLessThanOrEqual(1e-6);
        expect(worstDouble, `N=${N} (${fadeIn},${fadeOut}) 倍精度差`).toBeLessThanOrEqual(1e-12);
      }
    }
  });

  it("AF-B-25 audioFadeRamps: §4.7 の 3 例・ramps ベクタ全件が厳密一致・from >= to は空・連続性", () => {
    const fx = loadFx();
    const r = (start: number, end: number, startGain: number, endGain: number): Ramp => ({ start, end, startGain, endGain });
    expect(fx.audioFadeRamps({ start: 0, end: 4, inSec: 1, outSec: 1 }, 0, 4)).toStrictEqual([r(0, 1, 0, 1), r(1, 3, 1, 1), r(3, 4, 1, 0)]);
    expect(fx.audioFadeRamps({ start: 0, end: 4, inSec: 1, outSec: 1 }, 0.5, 2)).toStrictEqual([r(0.5, 1, 0.5, 1), r(1, 2, 1, 1)]);
    expect(fx.audioFadeRamps({ start: 0, end: 2, inSec: 1, outSec: 1 }, 0, 2)).toStrictEqual([r(0, 1, 0, 1), r(1, 2, 1, 0)]);

    const rows = loadVectors().ramps;
    expect(rows.length).toBeGreaterThanOrEqual(40);
    for (const row of rows) {
      const got = fx.audioFadeRamps(row.fade, row.from, row.to);
      expect(got.length, `${row.id} 個数`).toBe(row.ramps.length);
      got.forEach((ramp, i) => {
        for (const key of ["start", "end", "startGain", "endGain"] as const) expectClose(ramp[key], row.ramps[i]![key], 0, `${row.id}[${i}].${key}`);
        expectClose(ramp.startGain, fx.audioFadeGain(row.fade, ramp.start), 0, `${row.id}[${i}] startGain`);
        expectClose(ramp.endGain, fx.audioFadeGain(row.fade, ramp.end), 0, `${row.id}[${i}] endGain`);
        if (i > 0) expect(got[i - 1]!.end, `${row.id} 隣接`).toBe(ramp.start);
      });
    }
    const fade = { start: 0, end: 4, inSec: 1, outSec: 1 };
    expect(fx.audioFadeRamps(fade, 2, 2)).toStrictEqual([]);
    expect(fx.audioFadeRamps(fade, 3, 2)).toStrictEqual([]);
    expect(rows.some((row) => row.ramps.length === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AF-B-26〜31: builder
// ---------------------------------------------------------------------------

describe("builder: 主映像クリップ・効果の解決 (AF-B-26〜27)", () => {
  it("AF-B-26 主映像クリップ: EQ だけ / フェードだけ / クランプ / timelineOffset", () => {
    const eqOnly = build(toneProject({ audioEq: VOICE }));
    expect(eqOnly.version).toBe(2);
    expect(eqOnly.requires).toStrictEqual(["audio.eq"]);
    expect(clipSegs(eqOnly)[0].eq).toStrictEqual(VOICE);
    expect(hasOwn(clipSegs(eqOnly)[0], "fade")).toBe(false);

    const fadeOnly = build(toneProject({ audioFadeIn: 1, audioFadeOut: 1 }));
    expect(fadeOnly.requires).toStrictEqual(["audio.fade"]);
    expect(clipSegs(fadeOnly)[0].fade).toStrictEqual({ start: 0, end: 4, inSec: 1, outSec: 1 });
    expect(hasOwn(clipSegs(fadeOnly)[0], "eq")).toBe(false);

    const clamped = build(toneProject({ audioFadeIn: 5, audioFadeOut: 5 }));
    expect(clipSegs(clamped)[0].fade).toStrictEqual({ start: 0, end: 4, inSec: 2, outSec: 2 });

    const shifted = build(toneProject({ audioFadeIn: 1, audioFadeOut: 1, timelineOffset: 1 }));
    expect(clipSegs(shifted)[0].fade).toStrictEqual({ start: 1, end: 5, inSec: 1, outSec: 1 });
    expect(clipSegs(shifted)[0].start).toBe(1);
  });

  const linkedProject = (videoOver: Obj, linkedOver: Obj, linkedBase: Obj = {}): Obj =>
    project([
      vtrack([tone(videoOver)]),
      atrack([clip("lk", { sourceUri: TONE_URI, duration: 4, trimEnd: 4, ...linkedBase, ...linkedOver })]),
    ]);

  it("AF-B-27 効果の解決(§5.1): フィールドごとに clip ?? linked", () => {
    // (a) 映像クリップに値、linked に別の値 → 映像クリップ側
    const other: Eq = { lowDb: 9, midDb: 0, highDb: 0 };
    const a = build(linkedProject({ audioEq: VOICE, audioFadeIn: 1 }, { audioEq: other, audioFadeIn: 3, audioFadeOut: 2 }));
    expect(clipSegs(a)).toHaveLength(1);
    expect(clipSegs(a)[0].eq).toStrictEqual(VOICE);
    // フェードもフィールドごと: audioFadeIn は映像クリップの 1、audioFadeOut は未設定なので linked の 2
    expect(clipSegs(a)[0].fade).toStrictEqual({ start: 0, end: 4, inSec: 1, outSec: 2 });

    // (b) 映像クリップは未設定、linked に値 → linked 側
    const b = build(linkedProject({}, { audioEq: other, audioFadeIn: 1 }));
    expect(clipSegs(b)[0].eq).toStrictEqual(other);
    expect(clipSegs(b)[0].fade).toStrictEqual({ start: 0, end: 4, inSec: 1, outSec: 0 });
    expect(b.requires).toStrictEqual(["audio.eq", "audio.fade"]);

    // (c) 映像クリップが audioFadeIn: 0、linked が 2 → fade 無し(0 は nullish でない)
    const c = build(linkedProject({ audioFadeIn: 0 }, { audioFadeIn: 2 }));
    expect(clipSegs(c)).toHaveLength(1);
    expect(hasOwn(clipSegs(c)[0], "fade")).toBe(false);
    expect(c.requires ?? []).not.toContain("audio.fade");

    // (d) legacy(映像トラック無し): project.videoUri と同じ uri の main audio クリップ → linked 側
    const legacy = build(project([atrack([clip("lk", { sourceUri: "file:///a.mp4", audioEq: VOICE, audioFadeIn: 2, audioFadeOut: 3 })])]));
    const seg = clipSegs(legacy)[0];
    expect(seg, "legacy でも clip 音声が出る").toBeDefined();
    expect(seg.eq).toStrictEqual(VOICE);
    expect(seg.fade).toStrictEqual({ start: seg.start, end: seg.end, inSec: 2, outSec: 3 });

    // (e) linked で gain が 1 を超える設定 → gain は 1、効果は付く
    const e = build(linkedProject({}, { volume: 1.5, audioEq: VOICE, audioFadeOut: 1 }));
    expect(clipSegs(e)[0].gain).toBe(1);
    expect(clipSegs(e)[0].eq).toStrictEqual(VOICE);
    expect(clipSegs(e)[0].fade).toStrictEqual({ start: 0, end: 4, inSec: 0, outSec: 1 });

    // (f) linked の volume 0 → segment も requires の audio.* も無い
    const f = build(linkedProject({}, { volume: 0, audioEq: VOICE, audioFadeIn: 1 }));
    expect(clipSegs(f)).toHaveLength(0);
    expect((f.requires ?? []).filter((name: string) => name.startsWith("audio."))).toStrictEqual([]);
    expect(JSON.stringify(f)).not.toMatch(/"(eq|fade)":/);
  });
});

describe("builder: 他トラック・speedRamp・境界 (AF-B-28〜31)", () => {
  it("AF-B-28 audio / bgm トラック・重なり・legacy: 付く所と付かない所", () => {
    const m = clip("m", { sourceUri: "file:///m.mp3", duration: 2, trimEnd: 2, timelineOffset: 0.5, ...FX });
    const b = clip("b", { sourceUri: "file:///b.mp3", duration: 3, trimEnd: 3, timelineOffset: 0.25, ...FX });
    const plan = build(project([vtrack([tone()]), atrack([m]), btrack([b])]));
    expect(plan.requires).toStrictEqual(["audio.eq", "audio.fade"]);
    const audio = plan.audioLayers.find((l: any) => l.id === "a1");
    const bgm = plan.audioLayers.find((l: any) => l.id === "b1");
    expect(audio.kind).toBe("audio");
    expect(bgm.kind).toBe("bgm");
    expect(audio.segments[0].eq).toStrictEqual(VOICE);
    expect(audio.segments[0].fade).toStrictEqual({ start: 0.5, end: 2.5, inSec: 1, outSec: 1 });
    expect(bgm.segments[0].eq).toStrictEqual(VOICE);
    expect(bgm.segments[0].fade).toStrictEqual({ start: 0.25, end: 3.25, inSec: 1, outSec: 1 });
    expect(hasOwn(clipLayer(plan)?.segments[0] ?? {}, "eq"), "主映像クリップ自体は効果無し").toBe(false);

    // 重なりで #1 レイヤーに回ったクリップにも付く
    const x = clip("x", { sourceUri: "file:///x.mp3", duration: 3, trimEnd: 3, timelineOffset: 0, ...FX });
    const y = clip("y", { sourceUri: "file:///y.mp3", duration: 3, trimEnd: 3, timelineOffset: 1, audioEq: VOICE, audioFadeOut: 0.5 });
    const overlap = build(project([vtrack([tone()]), atrack([x, y])]));
    const first = overlap.audioLayers.find((l: any) => l.id === "a1");
    const second = overlap.audioLayers.find((l: any) => l.id === "a1#1");
    expect(second, "重なったクリップは a1#1").toBeDefined();
    expect(first.segments[0].fade).toStrictEqual({ start: 0, end: 3, inSec: 1, outSec: 1 });
    expect(second.segments[0].eq).toStrictEqual(VOICE);
    expect(second.segments[0].fade).toStrictEqual({ start: 1, end: 4, inSec: 0, outSec: 0.5 });

    // legacy bgmTrack と voiceOvers には付かない(フィールドが無い)。余計なフィールドが付いていても読まない
    const legacy = build(project([vtrack([tone()])], {
      bgmTrack: { id: "bgm1", title: "t", category: "c", uri: "file:///bgm.mp3", duration: 3, volume: 1, audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 },
      voiceOvers: [{ uri: "file:///vo.m4a", startTime: 0, duration: 2, volume: 1, audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 }],
    }));
    expect(legacy.audioLayers.map((l: any) => l.kind).sort()).toStrictEqual(["bgm", "clip", "voiceOver"]);
    expect(JSON.stringify(legacy)).not.toMatch(/"(eq|fade)":/);
    expect(legacy.requires).toBeUndefined();
    expect(legacy.version).toBe(1);
  });

  it("AF-B-29 speedRamp: 全ピースに同じ効果・窓はクリップの可聴区間・ピース分割は 1A のまま", () => {
    const fx = loadFx();
    const found = SPEED_RAMP_PRESETS.find((p) => p.id === "jump-in");
    expect(found, "jump-in preset").toBeDefined();
    const JUMP_IN = { preset: found!.id, points: found!.points.map((p) => ({ ...p })) };
    const rampFx: Obj = { audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 };
    const rampClip = (over: Obj) => clip("c", { sourceUri: "file:///c.mp4", duration: 8, trimEnd: 8, speedRamp: JUMP_IN, ...over });

    const check = (withFx: Obj, without: Obj, pick: (plan: any) => any[], label: string) => {
      const planFx = build(withFx);
      const planPlain = build(without);
      const pieces = pick(planFx);
      const plainPieces = pick(planPlain);
      expect(pieces.length, `${label} ピース数`).toBeGreaterThanOrEqual(3);
      expect(pieces.length, `${label} ピース数は効果無しと同じ`).toBe(plainPieces.length);
      pieces.forEach((piece, i) => {
        const { eq, fade, ...rest } = piece;
        expect(eq, `${label}[${i}] eq`).toStrictEqual(VOICE);
        expect(fade, `${label}[${i}] fade`).toStrictEqual(pieces[0].fade);
        expect(rest, `${label}[${i}] 他のメンバー`).toStrictEqual(plainPieces[i]);
        if (i > 0) expect(pieces[i].eq, `${label}[${i}] eq は別参照`).not.toBe(pieces[i - 1].eq);
        if (i > 0) expect(fx.audioEqContinues(pieces[i - 1], piece), `${label}[${i}] 継続`).toBe(true);
      });
      expect(new Set(pieces.map((p) => p.eq)).size, `${label} eq 参照の種類`).toBe(pieces.length);
      const first = pieces[0];
      const last = pieces[pieces.length - 1];
      expect(first.fade.start, `${label} fade.start`).toBe(first.start);
      expect(first.fade.end, `${label} fade.end`).toBe(last.end);
      expect(first.fade, `${label} 窓の正規化`).toStrictEqual(fx.normalizeAudioFade(1, 1, first.start, last.end));
      expect(planFx.requires, label).toStrictEqual(["audio.eq", "audio.fade"]);
    };

    check(
      project([vtrack([rampClip(rampFx)])]),
      project([vtrack([rampClip({})])]),
      (plan) => clipSegs(plan),
      "主映像",
    );
    const video = () => vtrack([clip("v", { duration: 10, trimEnd: 10 })]);
    check(
      project([video(), atrack([rampClip({ sourceUri: "file:///m.mp4", ...rampFx })])]),
      project([video(), atrack([rampClip({ sourceUri: "file:///m.mp4" })])]),
      (plan) => plan.audioLayers.find((l: any) => l.id === "a1").segments,
      "audio トラック",
    );
  });

  it("AF-B-30 対象外と境界: autoDuck・gain 0・出力尺クリップ・不正値・boosted", () => {
    // (a) autoDuck だけ → 効果無しプランと JSON 一致(version 1)
    const plainJson = json(toneProject());
    expect(json(toneProject({ autoDuck: true, autoDuckAmount: 80 }))).toBe(plainJson);
    expect(build(toneProject({ autoDuck: true, autoDuckAmount: 80 })).version).toBe(1);

    // (b) 映像トラックの volume 0(非 linked、gain 0 の segment が出る) → eq / fade 無し
    const silent = build(project([vtrack([tone(FX)], { volume: 0 })]));
    expect(clipSegs(silent), "前提: gain 0 の segment が出る").toHaveLength(1);
    expect(clipSegs(silent)[0].gain).toBe(0);
    expect(hasOwn(clipSegs(silent)[0], "eq")).toBe(false);
    expect(hasOwn(clipSegs(silent)[0], "fade")).toBe(false);
    expect((silent.requires ?? []).filter((name: string) => name.startsWith("audio."))).toStrictEqual([]);

    // (c) 出力尺で切られる audio クリップ(映像 4 秒、音声 6 秒、audioFadeOut: 1) → fade.end は 4
    const cut = build(project([vtrack([tone()]), atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 6, trimEnd: 6, audioFadeOut: 1 })])]));
    const audioSeg = cut.audioLayers.find((l: any) => l.id === "a1").segments[0];
    expect(audioSeg.end, "前提: 出力尺 4 で切られる").toBe(4);
    expect(audioSeg.fade).toStrictEqual({ start: 0, end: 4, inSec: 0, outSec: 1 });

    // (d) 不正な値は効果無しプランと JSON 一致
    for (const bad of [{ audioEq: null }, { audioEq: "x" }, { audioEq: {} }, { audioFadeIn: Number.NaN }, { audioFadeIn: "1" }, { audioFadeIn: -1 }]) {
      expect(json(toneProject(bad)), JSON.stringify(bad)).toBe(plainJson);
    }

    // (e) boosted(volume 1.5、トラック volume 1) → gain 1.5 と効果が並ぶ
    const boosted = build(toneProject({ volume: 1.5, ...FX }));
    expect(clipSegs(boosted)[0].gain).toBe(1.5);
    expect(clipSegs(boosted)[0].eq).toStrictEqual(VOICE);
    expect(clipSegs(boosted)[0].fade).toStrictEqual({ start: 0, end: 4, inSec: 1, outSec: 1 });
  });

  it("AF-B-31 omit: 個別・全部・v2・未知名", () => {
    const withFx = toneProject(FX);
    const full = build(withFx);
    const noEq = build(withFx, { omit: ["audio.eq"] });
    expect(noEq.requires).toStrictEqual(["audio.fade"]);
    expect(hasOwn(clipSegs(noEq)[0], "eq")).toBe(false);
    expect(clipSegs(noEq)[0].fade).toStrictEqual(clipSegs(full)[0].fade);

    const noFade = build(withFx, { omit: ["audio.fade"] });
    expect(noFade.requires).toStrictEqual(["audio.eq"]);
    expect(hasOwn(clipSegs(noFade)[0], "fade")).toBe(false);
    expect(clipSegs(noFade)[0].eq).toStrictEqual(VOICE);

    const plainProject = toneProject();
    expect(json(withFx, { omit: ["audio.eq", "audio.fade"] })).toBe(json(plainProject, { omit: ["audio.eq", "audio.fade"] }));
    expect(json(withFx, { omit: "v2" })).toBe(json(plainProject, { omit: "v2" }));
    expect(json(withFx, { omit: ["audio.fx"] })).toBe(JSON.stringify(full));
  });
});

// ---------------------------------------------------------------------------
// AF-B-32〜35: 差分不変・11 機能・純粋性・定数
// ---------------------------------------------------------------------------

const STK = { id: "stk_1", emoji: "🔥", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 3 };
const TEXT = {
  id: "t1", text: "Hi", fontSize: 24, color: "#ffffff", position: "bottom", bold: false, italic: false,
  x: 50, y: 50, rotation: 0, startTime: 0, endTime: 3,
};
const ALL_CLIP: Obj = {
  crop: { top: 10, right: 20, bottom: 30, left: 35 },
  isFlippedH: true,
  keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")],
  freezeFrameAt: 0.5,
  transition: { type: "fade", duration: 0.5 },
};
const fxIf = (on: boolean): Obj => (on ? FX : {});
const JUMP: Obj = (() => {
  const found = SPEED_RAMP_PRESETS.find((p) => p.id === "jump-in");
  return { preset: found?.id, points: found?.points.map((p) => ({ ...p })) };
})();

/** (a)〜(h): on=true で効果付き、false で効果無しの同じプロジェクト */
const DIFF_PROJECTS: [string, (on: boolean) => Obj][] = [
  ["(a) TONE 単体", (on) => toneProject(fxIf(on))],
  ["(b) linked audio 付きの既定プロジェクト", (on) => project([
    vtrack([tone()]),
    atrack([clip("lk", { sourceUri: TONE_URI, duration: 4, trimEnd: 4, ...fxIf(on) })]),
  ])],
  ["(c) audio + bgm トラック + text + sticker", (on) => project([
    vtrack([tone()]),
    atrack([clip("m", { sourceUri: "file:///m.mp3", duration: 3, trimEnd: 3, ...fxIf(on) })]),
    btrack([clip("b", { sourceUri: "file:///b.mp3", duration: 2, trimEnd: 2, timelineOffset: 1, ...fxIf(on) })]),
  ], { textOverlays: [TEXT], stickers: [STK] })],
  ["(d) ramp クリップ", (on) => project([vtrack([clip("c", { sourceUri: "file:///c.mp4", duration: 8, trimEnd: 8, speedRamp: JUMP, ...fxIf(on) })])])],
  ["(e) crop + flip + opacity キー + fade 切替 + freeze", (on) => toneProject({ ...ALL_CLIP, ...fxIf(on) })],
  ["(f) boosted", (on) => toneProject({ volume: 1.5, ...fxIf(on) })],
  ["(g) 重なる 2 映像クリップ", (on) => project([vtrack([
    tone(fxIf(on)),
    clip("c2", { sourceUri: "file:///c2.mp4", duration: 4, trimEnd: 4, timelineOffset: 2, ...fxIf(on) }),
  ])])],
  ["(h) legacy bgmTrack + voiceOvers", (on) => project([vtrack([tone()])], {
    bgmTrack: { id: "bgm1", title: "t", category: "c", uri: "file:///bgm.mp3", duration: 3, volume: 1, ...fxIf(on) },
    voiceOvers: [{ uri: "file:///vo.m4a", startTime: 0, duration: 2, volume: 1, ...fxIf(on) }],
  })],
];

describe("差分不変・11 機能・純粋性・定数 (AF-B-32〜35)", () => {
  it("AF-B-32 差分不変(§3.5 の 1・2): strip(効果付き) === 効果無し、効果無しに audio 語彙は出ない", () => {
    for (const [label, make] of DIFF_PROJECTS) {
      const plainJson = json(make(false));
      expect(plainJson, `${label} 効果無しに eq キー`).not.toContain('"eq":');
      expect(plainJson, `${label} 効果無しに fade キー`).not.toContain('"fade":');
      expect(plainJson, `${label} 効果無しに audio.`).not.toContain('"audio.');
      expect(strip(json(make(true))), label).toBe(plainJson);
    }
    // (b)(d) は効果が実際に出ていること(strip が空振りしていない)
    for (const index of [0, 1, 3, 4]) {
      const [label, make] = DIFF_PROJECTS[index]!;
      const fxJson = json(make(true));
      expect(fxJson, `${label} 効果付きに eq キー`).toContain('"eq":');
      expect(fxJson, `${label} 効果付きに audio.eq`).toContain('"audio.eq"');
    }
  });

  it("AF-B-33 11 機能の並びと形", () => {
    const raw = project([
      vtrack([
        tone({ ...ALL_CLIP, ...FX }),
        clip("c2", { sourceUri: "file:///c2.mp4", duration: 2, trimEnd: 2, timelineOffset: 4, transition: { type: "wipe-up", duration: 0.5 } }),
      ]),
    ], { stickers: [STK], colorAdjustments: { ...ZERO_ADJ, saturation: -100 } });
    const plan = build(raw);
    expect(plan.requires).toStrictEqual(ELEVEN);
    expect(plan.version).toBe(2);
    const first = clipSegs(plan).find((s: any) => hasOwn(s, "eq"));
    expect(first, "効果付きの audio segment").toBeDefined();
    expect(Object.keys(first)).toStrictEqual(["uri", "start", "end", "sourceIn", "sourceOut", "speed", "gain", "preservePitch", "eq", "fade"]);
  });

  it("AF-B-34 純粋・決定的・JSON 往復", () => {
    const raw = deepFreeze(toneProject({ ...ALL_CLIP, ...FX }));
    const snapshot = JSON.stringify(raw);
    const one = build(raw);
    const two = build(raw);
    expect(one).toStrictEqual(two);
    expect(one).not.toBe(two);
    expect(clipSegs(one)[0].eq).not.toBe(clipSegs(two)[0].eq);
    expect(clipSegs(one)[0].fade).not.toBe(clipSegs(two)[0].fade);
    expect(clipSegs(one)[0].eq, "入力の audioEq とも別参照").not.toBe(VOICE);
    expect(JSON.stringify(raw), "入力不変").toBe(snapshot);
    const text = JSON.stringify(one);
    expect(JSON.parse(text)).toStrictEqual(one);
    expect(text).not.toContain("null");
  });

  it("AF-B-35 定数と再 export", () => {
    const fx = loadFx();
    expect(fx.AUDIO_FEATURES).toStrictEqual(["audio.eq", "audio.fade"]);
    expect(fx.AUDIO_EQ_FREQUENCIES).toStrictEqual({ low: 200, mid: 1000, high: 6000 });
    expect(fx.AUDIO_EQ_MAX_DB).toBe(12);
    const index = renderPlanIndex as unknown as Record<string, unknown>;
    for (const name of FX_FUNCTIONS) {
      expect(typeof index[name], `index.ts は関数 ${name} を再 export`).toBe("function");
      expect(index[name], `${name} は同一参照`).toBe((fx as unknown as Record<string, unknown>)[name]);
    }
    for (const name of FX_CONSTANTS) {
      expect(index[name], `index.ts は定数 ${name} を再 export`).toStrictEqual((fx as unknown as Record<string, unknown>)[name]);
    }
  });
});
