/// <reference types="vite/client" />
/**
 * audio.duck(Track 1B-2)R3 受け入れテスト(凍結対象): 発話検出と非同期の前段 lib/export-ducking.ts。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-duck-spec.md` §5.2・§10.1・§11.1 のファイル B(AD-J-29〜34)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/export-ducking.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 共有ベクタ audio-duck-v2.json の speech は scripts/gen-audio-duck-vectors.mjs が独立実装した検出で求めている。
 *
 * 仕様の読み方(AD-J-31): peaks が 1 を超える波形は、gain を掛ける前の生の値が不正なので `[]`(§5.2 の min(1, p × gain) は有効な波形に対する式)。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectSpeechIntervals } from "../lib/audio-pro";
import type { AudioWaveform } from "../lib/audio-waveform";

// ---------------------------------------------------------------------------
// SPEC §10.1 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface Range { start: number; end: number }
interface DuckSource { uri: string; start: number; end: number; sourceIn: number; sourceOut: number; speed: number; gain: number }
type ReadWaveform = (uri: string) => Promise<AudioWaveform | null>;

interface DuckingModule {
  duckSpeechFromWaveform: (source: DuckSource, waveform: AudioWaveform | null | undefined) => Range[];
  resolveDuckingSpeechIntervals: (
    sources: readonly DuckSource[], readWaveform: ReadWaveform, options?: { isCancelled?: () => boolean },
  ) => Promise<Range[]>;
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/export-ducking.ts";
const duckingModules = import.meta.glob<Partial<DuckingModule>>("../lib/export-ducking.ts", { eager: true });

function loadDucking(): DuckingModule {
  const mod = duckingModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/export-ducking.ts がありません").toBeDefined();
  expect(typeof mod?.duckSpeechFromWaveform, "export-ducking.ts は関数 duckSpeechFromWaveform を export すること").toBe("function");
  expect(typeof mod?.resolveDuckingSpeechIntervals, "export-ducking.ts は関数 resolveDuckingSpeechIntervals を export すること").toBe("function");
  return mod as DuckingModule;
}

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

const SRC = (o: Partial<DuckSource> = {}): DuckSource => ({
  uri: "file:///voice.mp4", start: 0, end: 6, sourceIn: 0, sourceOut: 6, speed: 1, gain: 1, ...o,
});

/** duration 秒を count 個のバケットに分け、loud の区間(バケットの中心が入るもの)だけ level、他は floor にした波形 */
function waveform(duration: number, count: number, loud: { start: number; end: number; level: number }[], floor = 0): AudioWaveform {
  const peaks: number[] = [];
  for (let i = 0; i < count; i++) {
    const mid = ((i + 0.5) / count) * duration;
    const hit = loud.find((l) => mid >= l.start && mid < l.end);
    peaks.push(hit ? hit.level : floor);
  }
  return { duration, peaks };
}
const L = (start: number, end: number, level = 0.5) => ({ start, end, level });
const W6 = (loud: ReturnType<typeof L>[], floor = 0): AudioWaveform => waveform(6, 120, loud, floor);

function expectIntervals(got: Range[], want: Range[], label: string): void {
  expect(got.length, `${label} 件数 (${JSON.stringify(got)})`).toBe(want.length);
  got.forEach((range, i) => {
    expect(Math.abs(range.start - want[i]!.start), `${label}[${i}].start ${range.start} vs ${want[i]!.start}`).toBeLessThanOrEqual(1e-9);
    expect(Math.abs(range.end - want[i]!.end), `${label}[${i}].end ${range.end} vs ${want[i]!.end}`).toBeLessThanOrEqual(1e-9);
  });
}

// ---------------------------------------------------------------------------
// 共有ベクタ(SPEC §12)
// ---------------------------------------------------------------------------

interface SpeechVector { id: string; waveform: { duration: number; peaks: number[] }; source: DuckSource; intervals: Range[] }
let cachedSpeech: SpeechVector[] | undefined;
function loadSpeechVectors(): SpeechVector[] {
  if (cachedSpeech) return cachedSpeech;
  const path = join(process.cwd(), "modules/native-export/test-vectors/audio-duck-v2.json");
  expect(existsSync(path), "audio-duck-v2.json がありません。`node scripts/gen-audio-duck-vectors.mjs` で生成してください").toBe(true);
  cachedSpeech = (JSON.parse(readFileSync(path, "utf8")) as { speech: SpeechVector[] }).speech;
  return cachedSpeech;
}

// ---------------------------------------------------------------------------
// AD-J-29〜32: duckSpeechFromWaveform
// ---------------------------------------------------------------------------

describe("duckSpeechFromWaveform (AD-J-29〜32)", () => {
  it("AD-J-29 基本: [1, 2.5) と [4, 5) が検出され、detectSpeechIntervals と一致", () => {
    const { duckSpeechFromWaveform } = loadDucking();
    const wf = W6([L(1, 2.5), L(4, 5)]);
    const got = duckSpeechFromWaveform(SRC(), wf);
    expectIntervals(got, [{ start: 1, end: 2.5 }, { start: 4, end: 5 }], "基本");
    expectIntervals(got, detectSpeechIntervals(wf, { range: { start: 0, end: 6 } }), "detectSpeechIntervals との一致");
  });

  it("AD-J-30 gain としきい値: gain を掛けてから 0.06 と比べ、1 で頭打ち、不正な gain は []", () => {
    const { duckSpeechFromWaveform } = loadDucking();
    const quiet = W6([L(1, 2.5, 0.1)]);
    expect(duckSpeechFromWaveform(SRC({ gain: 0.5 }), quiet), "0.1 × 0.5 = 0.05 は無音").toStrictEqual([]);
    expectIntervals(duckSpeechFromWaveform(SRC({ gain: 1 }), quiet), [{ start: 1, end: 2.5 }], "gain 1 は検出");
    const loud = W6([L(1, 2.5, 0.8)]);
    expectIntervals(duckSpeechFromWaveform(SRC({ gain: 2 }), loud), [{ start: 1, end: 2.5 }], "0.8 × 2 は 1 で頭打ちでも検出");
    for (const gain of [0, -1, Number.NaN]) expect(duckSpeechFromWaveform(SRC({ gain }), loud), `gain=${gain}`).toStrictEqual([]);
    // 小さいピークを gain で持ち上げると検出される
    expectIntervals(duckSpeechFromWaveform(SRC({ gain: 2 }), W6([L(1, 2.5, 0.05)])), [{ start: 1, end: 2.5 }], "0.05 × 2");
  });

  it("AD-J-31 写像と無効入力: speed・sourceIn・start の写像、範囲外は入らない、不正な波形・speed は [] で例外なし", () => {
    const { duckSpeechFromWaveform } = loadDucking();
    // speed 2・sourceIn 1・start 10 でソース上の発話 [2, 4) → [10.5, 11.5)
    const wf = waveform(10, 200, [L(2, 4)]);
    expectIntervals(
      duckSpeechFromWaveform(SRC({ start: 10, end: 14, sourceIn: 1, sourceOut: 9, speed: 2 }), wf),
      [{ start: 10.5, end: 11.5 }], "speed 2",
    );
    // [sourceIn, sourceOut] の外の発話は入らず、結果は [start, end] に収まる
    const outside = waveform(10, 200, [L(0.2, 0.8), L(2, 4), L(8, 9.5)]);
    const source = SRC({ start: 10, end: 14, sourceIn: 1, sourceOut: 9, speed: 2 });
    const clipped = duckSpeechFromWaveform(source, outside);
    expectIntervals(clipped, [{ start: 10.5, end: 11.5 }, { start: 13.5, end: 14 }], "範囲外は無視、端は sourceOut で切る");
    for (const range of clipped) expect(range.start >= source.start && range.end <= source.end && range.end > range.start).toBe(true);
    // 半分のソース速度(speed 0.5): ソース秒がタイムライン秒の 0.5 倍になる
    expectIntervals(
      duckSpeechFromWaveform(SRC({ start: 0, end: 8, sourceIn: 0, sourceOut: 4, speed: 0.5 }), W6([L(1, 2)])),
      [{ start: 2, end: 4 }], "speed 0.5",
    );

    // 無効入力
    const good = W6([L(1, 2.5)]);
    const invalidWaveforms: [string, AudioWaveform | null | undefined][] = [
      ["null", null],
      ["undefined", undefined],
      ["peaks 空", { duration: 6, peaks: [] }],
      ["peaks が配列でない", { duration: 6, peaks: "x" as unknown as number[] }],
      ["peaks に NaN", { duration: 6, peaks: good.peaks.map((p, i) => (i === 30 ? Number.NaN : p)) }],
      ["peaks が 1 超", { duration: 6, peaks: good.peaks.map((p, i) => (i === 30 ? 1.5 : p)) }],
      ["peaks が負", { duration: 6, peaks: good.peaks.map((p, i) => (i === 30 ? -0.1 : p)) }],
      ["duration 0", { duration: 0, peaks: good.peaks }],
      ["duration NaN", { duration: Number.NaN, peaks: good.peaks }],
    ];
    for (const [label, bad] of invalidWaveforms) {
      expect(() => duckSpeechFromWaveform(SRC(), bad), `${label} は例外なし`).not.toThrow();
      expect(duckSpeechFromWaveform(SRC(), bad), label).toStrictEqual([]);
    }
    for (const speed of [0, Number.NaN, -1]) expect(duckSpeechFromWaveform(SRC({ speed }), good), `speed=${speed}`).toStrictEqual([]);
    expect(duckSpeechFromWaveform(SRC({ sourceIn: 3, sourceOut: 3 }), good), "sourceIn == sourceOut").toStrictEqual([]);
  });

  it("AD-J-32 speech ベクタ全件が差 1e-9 以内で一致", () => {
    const { duckSpeechFromWaveform } = loadDucking();
    const rows = loadSpeechVectors();
    expect(rows.length).toBeGreaterThanOrEqual(30);
    expect(rows.some((r) => r.waveform.peaks.length === 8192), "粗いバケット(8192 点)を含む").toBe(true);
    expect(rows.some((r) => r.source.speed === 0.5) && rows.some((r) => r.source.speed === 2), "speed 0.5 と 2 を含む").toBe(true);
    expect(rows.some((r) => r.source.gain === 0.5) && rows.some((r) => r.source.gain === 2), "gain 0.5 と 2 を含む").toBe(true);
    expect(rows.some((r) => r.intervals.length === 0), "無音を含む").toBe(true);
    expect(rows.some((r) => r.intervals.length > 0), "検出ありを含む").toBe(true);
    for (const row of rows) expectIntervals(duckSpeechFromWaveform(row.source, row.waveform), row.intervals, row.id);
  });
});

// ---------------------------------------------------------------------------
// AD-J-33〜34: resolveDuckingSpeechIntervals
// ---------------------------------------------------------------------------

const A = "file:///a.mp4";
const B = "file:///b.mp4";
const C = "file:///c.mp4";

/** 呼び出し順・同時実行数を記録する偽の readWaveform。results に無い uri は null、値が Error なら reject */
function fakeReader(results: Record<string, AudioWaveform | null | Error>, onCall?: (uri: string, index: number) => void) {
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;
  const read: ReadWaveform = async (uri) => {
    const index = calls.length;
    calls.push(uri);
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
      onCall?.(uri, index);
      const result = results[uri];
      if (result instanceof Error) throw result;
      return result ?? null;
    } finally {
      active--;
    }
  };
  return { read, calls, maxActive: () => maxActive };
}

describe("resolveDuckingSpeechIntervals (AD-J-33〜34)", () => {
  it("AD-J-33 (1)(2) 同じ uri は 1 回だけ初出順に読み、同時に進行する読み出しは 1 本以下", async () => {
    const { resolveDuckingSpeechIntervals } = loadDucking();
    const reader = fakeReader({ [A]: W6([L(1, 2)]), [B]: W6([L(3, 4)]), [C]: W6([L(5, 5.5)]) });
    const sources = [
      SRC({ uri: A }), SRC({ uri: B }), SRC({ uri: A, start: 6, end: 8, sourceIn: 0, sourceOut: 2 }), SRC({ uri: C }), SRC({ uri: B, start: 8, end: 10, sourceIn: 0, sourceOut: 2 }),
    ];
    await resolveDuckingSpeechIntervals(sources, reader.read);
    expect(reader.calls).toStrictEqual([A, B, C]);
    expect(reader.maxActive()).toBe(1);
  });

  it("AD-J-33 (3) ある uri が null / reject でも他は処理され、例外にならない", async () => {
    const { resolveDuckingSpeechIntervals } = loadDucking();
    const reader = fakeReader({ [A]: null, [B]: new Error("boom"), [C]: W6([L(1, 2.5)]) });
    const result = await resolveDuckingSpeechIntervals([SRC({ uri: A }), SRC({ uri: B }), SRC({ uri: C })], reader.read);
    expect(reader.calls).toStrictEqual([A, B, C]);
    expectIntervals(result, [{ start: 1, end: 2.5 }], "C だけが寄与する");
    // 同期的に throw する readWaveform も同じ扱い
    const syncThrow: ReadWaveform = (uri) => {
      if (uri === A) throw new Error("sync");
      return Promise.resolve(W6([L(1, 2.5)]));
    };
    expectIntervals(await resolveDuckingSpeechIntervals([SRC({ uri: A }), SRC({ uri: B })], syncThrow), [{ start: 1, end: 2.5 }], "同期 throw");
  });

  it("AD-J-33 (4) 結果は昇順で、接触・重なりが併合済み", async () => {
    const { resolveDuckingSpeechIntervals } = loadDucking();
    const reader = fakeReader({
      [A]: W6([L(4, 5), L(1, 2.5)]),
      [B]: W6([L(2, 3.5)]),
    });
    const result = await resolveDuckingSpeechIntervals([SRC({ uri: B }), SRC({ uri: A })], reader.read);
    expectIntervals(result, [{ start: 1, end: 3.5 }, { start: 4, end: 5 }], "A と B の重なりは併合");
    for (let i = 0; i + 1 < result.length; i++) expect(result[i]!.end < result[i + 1]!.start, `昇順・非接触 ${i}`).toBe(true);
    // 同じ uri の複数 source はそれぞれの区間・速度で写像される
    const mapped = fakeReader({ [A]: waveform(10, 200, [L(2, 4)]) });
    const both = await resolveDuckingSpeechIntervals(
      [SRC({ uri: A, start: 0, end: 4, sourceIn: 1, sourceOut: 9, speed: 2 }), SRC({ uri: A, start: 20, end: 28, sourceIn: 0, sourceOut: 8, speed: 1 })],
      mapped.read,
    );
    expect(mapped.calls).toStrictEqual([A]);
    expectIntervals(both, [{ start: 0.5, end: 1.5 }, { start: 22, end: 24 }], "同じ uri・別の写像");
  });

  it("AD-J-33 (5) sources が空、または gain がすべて 0 → 読み出し 0 回で []", async () => {
    const { resolveDuckingSpeechIntervals } = loadDucking();
    const empty = fakeReader({});
    expect(await resolveDuckingSpeechIntervals([], empty.read)).toStrictEqual([]);
    expect(empty.calls).toHaveLength(0);
    const silent = fakeReader({ [A]: W6([L(1, 2.5)]) });
    expect(await resolveDuckingSpeechIntervals([SRC({ uri: A, gain: 0 }), SRC({ uri: B, gain: 0 })], silent.read)).toStrictEqual([]);
    expect(silent.calls).toHaveLength(0);
    // gain 0 の source の uri は読まない(他の source の uri だけを読む)
    const mixed = fakeReader({ [A]: W6([L(1, 2.5)]), [B]: W6([L(4, 5)]) });
    const result = await resolveDuckingSpeechIntervals([SRC({ uri: A, gain: 0 }), SRC({ uri: B })], mixed.read);
    expect(mixed.calls).toStrictEqual([B]);
    expectIntervals(result, [{ start: 4, end: 5 }], "gain 0 は除外");
  });

  it("AD-J-34 中断: 1 回目の読み出しの後に isCancelled が true なら以降を読まず、例外なく解決する", async () => {
    const { resolveDuckingSpeechIntervals } = loadDucking();
    let cancelled = false;
    const reader = fakeReader({ [A]: W6([L(1, 2.5)]), [B]: W6([L(4, 5)]), [C]: W6([L(5, 5.5)]) }, () => {
      cancelled = true;
    });
    const result = await resolveDuckingSpeechIntervals([SRC({ uri: A }), SRC({ uri: B }), SRC({ uri: C })], reader.read, { isCancelled: () => cancelled });
    expect(reader.calls, "1 回目の後は読まない").toStrictEqual([A]);
    expect(Array.isArray(result)).toBe(true);

    // 最初から中断されていれば 1 回も読まない
    const none = fakeReader({ [A]: W6([L(1, 2.5)]) });
    await expect(resolveDuckingSpeechIntervals([SRC({ uri: A })], none.read, { isCancelled: () => true })).resolves.toBeDefined();
    expect(none.calls).toHaveLength(0);
  });

  it("AD-J-34 決定性: 同じ入力で 2 回呼んだ結果は等値で別参照", async () => {
    const { resolveDuckingSpeechIntervals } = loadDucking();
    const sources = [SRC({ uri: A }), SRC({ uri: B })];
    const results = { [A]: W6([L(1, 2.5)]), [B]: W6([L(2, 3.5), L(4, 5)]) };
    const one = await resolveDuckingSpeechIntervals(sources, fakeReader(results).read);
    const two = await resolveDuckingSpeechIntervals(sources, fakeReader(results).read);
    expect(one.length).toBeGreaterThan(0);
    expect(one).toStrictEqual(two);
    expect(one).not.toBe(two);
    expect(one[0]).not.toBe(two[0]);
  });
});
