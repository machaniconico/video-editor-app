/**
 * Task 3 受け入れテスト(音量キーフレームエンベロープ)VK-01〜VK-16。R3 / S7、凍結対象。
 * 正本: S6 SPEC(t3-audio-s6-spec.md)§2・§3・§5.1。期待値は実装を見ずに SPEC の式から独立に計算している。
 *
 * FROZEN RED SUITE: この suite は実装より先に、SPEC だけを根拠に書かれている。
 * VK-11 だけは実装前から GREEN の番兵(基準コミット bac9e4f で採取したゴールデン)。
 * そのため lib/audio-volume-keyframes は静的 import せず、各テストの中で読み込む。
 * 実装者はこのファイルを編集しない。基準そのものが誤っていると判断したら SPEC 修正を依頼する。
 */
import { describe, expect, it } from "vitest";

import type { VolumeEasing, VolumeKeyframe } from "../lib/audio-volume-keyframes";
import { flattenCompoundClips } from "../lib/compound-clips";
import type { TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRealtimePreviewPlan, REALTIME_PREVIEW_OMIT } from "../lib/preview/realtime-preview";
import type { BuildPlanFn } from "../lib/preview/realtime-preview";
import { migrateProject } from "../lib/project/migrate";
import {
  buildDuckPoints,
  buildRenderPlan,
  duckPointGain,
  MAX_DUCK_POINTS,
  planDuckSources,
  PlanError,
} from "../lib/render-plan";
import type { AudioSegment, BuildOptions, RenderPlan } from "../lib/render-plan";
import { MAX_TIMELINE_SECONDS, splitTimelineClip } from "../lib/timeline-seek";
import { clip, project, track } from "./fixtures/interchange";

// 指定子を変数にして、モジュールが無くてもこのファイル自体は読み込めるようにする(VK-11 用)
type VolumeModule = typeof import("../lib/audio-volume-keyframes");
const VOLUME_MODULE = "../lib/audio-volume-keyframes";
const load = async (): Promise<VolumeModule> => (await import(/* @vite-ignore */ VOLUME_MODULE)) as VolumeModule;

const SETTINGS: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const EASINGS = ["linear", "ease-in", "ease-out", "ease-in-out"] as const;
const NON_LINEAR = ["ease-in", "ease-out", "ease-in-out"] as const;

const kf = (time: number, volume: number, easing: VolumeEasing = "linear"): VolumeKeyframe => ({ time, volume, easing });

/** SPEC §3.1 の表(独立オラクル) */
const EASE: Record<VolumeEasing, (p: number) => number> = {
  linear: (p) => p,
  "ease-in": (p) => p * p,
  "ease-out": (p) => p * (2 - p),
  "ease-in-out": (p) => (p < 0.5 ? 2 * p * p : -1 + (4 - 2 * p) * p),
};

/** SPEC §3.1 の独立オラクル。keys は正規形(昇順・重複なし)であること */
function refVolume(keys: readonly VolumeKeyframe[], t: number): number {
  if (t <= keys[0]!.time) return keys[0]!.volume;
  const last = keys[keys.length - 1]!;
  if (t >= last.time) return last.volume;
  let i = 0;
  while (!(keys[i]!.time <= t && t < keys[i + 1]!.time)) i++;
  const a = keys[i]!;
  const b = keys[i + 1]!;
  return a.volume + (b.volume - a.volume) * EASE[b.easing]((t - a.time) / (b.time - a.time));
}

/** SPEC §3.4 手順 2〜3 の節点時刻(独立オラクル) */
function refTimes(
  keys: readonly VolumeKeyframe[], anchor: number, from: number, to: number,
  duck: readonly (readonly [number, number])[] = [],
): number[] {
  const times = new Set<number>([from, to]);
  const take = (u: number) => {
    if (u > from && u < to) times.add(u);
  };
  keys.forEach((key, i) => {
    take(anchor + key.time);
    const a = keys[i - 1];
    if (a && key.easing !== "linear" && a.volume !== key.volume) {
      for (let m = 1; m < 8; m++) take(anchor + a.time + ((key.time - a.time) * m) / 8);
    }
  });
  for (const [t] of duck) take(t);
  return [...times].sort((x, y) => x - y);
}

function expectWire(points: readonly (readonly [number, number])[], from: number, to: number): void {
  expect(points.length).toBeGreaterThanOrEqual(2);
  expect(points[0]![0]).toBe(from);
  expect(points[points.length - 1]![0]).toBe(to);
  expect(points.every(([t], i) => i === 0 || t > points[i - 1]![0]), "時刻は厳密昇順").toBe(true);
  expect(points.every(([, g]) => g >= 0 && g <= 1), "g は [0,1]").toBe(true);
  expect(Math.max(...points.map(([, g]) => g)), "最大点は厳密に 1").toBe(1);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const VIDEO_URI = "file:///video.mp4";
const BGM_URI = "file:///bgm.m4a";

/** 無音の映像 + bgm 1 クリップ(volume 0.8、track 0.5)。セグメントは [0, length] */
function bgmProject(over: Partial<TimelineClip> = {}, length = 4, trackVolume = 0.5): VideoProject {
  return project({
    tracks: [
      track("video", [clip("v", { sourceUri: VIDEO_URI, duration: length, trimEnd: length, volume: 0 })]),
      track("bgm", [clip("b", { sourceUri: BGM_URI, duration: length, trimEnd: length, volume: 0.8, ...over })], {
        volume: trackVolume,
      }),
    ],
  });
}

const layerSegments = (plan: RenderPlan, kind: "clip" | "bgm" | "audio"): AudioSegment[] =>
  plan.audioLayers.filter((layer) => layer.kind === kind).flatMap((layer) => layer.segments);
const bgmSegment = (plan: RenderPlan): AudioSegment => {
  const segments = layerSegments(plan, "bgm");
  expect(segments).toHaveLength(1);
  return segments[0]!;
};

// ---------------------------------------------------------------------------------------------
// §2 サニタイズ
// ---------------------------------------------------------------------------------------------

describe("audio volume keyframes: sanitize(§2)", () => {
  it("定数は SPEC §2.2 の表と一致する", async () => {
    const lib = await load();
    expect([
      lib.MAX_VOLUME_KEYFRAMES, lib.VOLUME_KEYFRAME_SNAP_SEC, lib.VOLUME_KEYFRAME_MIN, lib.VOLUME_KEYFRAME_MAX,
      lib.VOLUME_KEYFRAME_STEP, lib.VOLUME_EASE_STEPS, lib.VOLUME_SLICE_TOLERANCE,
    ]).toStrictEqual([128, 0.05, 0, 2, 0.05, 8, 0.02]);
  });

  it("VK-01 sanitize: 非配列・空・全要素無効は undefined で throw しない", async () => {
    const { sanitizeVolumeKeyframes } = await load();
    const arrayElement = Object.assign([], { time: 0, volume: 1 });
    for (const raw of [undefined, null, "x", 3, {}, [], [null, 1, "a", [], {}], true, [arrayElement], { time: 0, volume: 1 }]) {
      expect(sanitizeVolumeKeyframes(raw), String(JSON.stringify(raw))).toBeUndefined();
    }
  });

  it("VK-02 sanitize: 無効値の除去・クランプ・整列・重複・上限・冪等", async () => {
    const { sanitizeVolumeKeyframes } = await load();

    // 除去
    const invalid = [
      { time: Number.NaN, volume: 1 }, { time: Infinity, volume: 1 }, { time: -Infinity, volume: 1 },
      { time: "1", volume: 1 }, { time: 1, volume: "0.5" }, { time: 1, volume: Number.NaN },
      { time: 1, volume: Infinity }, { time: 1, volume: -Infinity }, { time: -0.001, volume: 1 },
      { time: MAX_TIMELINE_SECONDS + 1, volume: 1 }, { volume: 1 }, { time: 1 },
    ];
    expect(sanitizeVolumeKeyframes(invalid)).toBeUndefined();
    expect(sanitizeVolumeKeyframes([...invalid, kf(2, 0.5)])).toStrictEqual([kf(2, 0.5)]);
    expect(sanitizeVolumeKeyframes([kf(MAX_TIMELINE_SECONDS, 1)]), "上限ちょうどは残す").toStrictEqual([
      kf(MAX_TIMELINE_SECONDS, 1),
    ]);

    // -0 は +0
    const zero = sanitizeVolumeKeyframes([{ time: -0, volume: -0, easing: "linear" }])!;
    expect(Object.is(zero[0]!.time, 0)).toBe(true);
    expect(Object.is(zero[0]!.volume, 0)).toBe(true);

    // クランプ
    expect(sanitizeVolumeKeyframes([kf(0, -1), kf(1, 9), kf(2, 0), kf(3, 2)])!.map((k) => k.volume))
      .toStrictEqual([0, 2, 0, 2]);

    // easing の正規化と余分なキーの除去
    const easings = sanitizeVolumeKeyframes([
      { time: 0, volume: 1 },
      { time: 1, volume: 1, easing: "cubic-bezier", bezier: [0, 0, 1, 1] },
      { time: 2, volume: 1, easing: 5 },
      { time: 3, volume: 1, easing: "ease-in", id: "x" },
      { time: 4, volume: 1, easing: "ease-out" },
      { time: 5, volume: 1, easing: "ease-in-out" },
    ])!;
    expect(easings.map((k) => k.easing)).toStrictEqual(["linear", "linear", "linear", "ease-in", "ease-out", "ease-in-out"]);
    for (const k of easings) expect(Object.keys(k).sort()).toStrictEqual(["easing", "time", "volume"]);

    // 常に新オブジェクト
    const source = [kf(0, 1)];
    const copied = sanitizeVolumeKeyframes(source)!;
    expect(copied).not.toBe(source);
    expect(copied[0]).not.toBe(source[0]);

    // 昇順・同時刻は元配列で後ろが勝つ(無効な後続要素は先に捨てられる)
    expect(sanitizeVolumeKeyframes([kf(3, 0.1), kf(1, 0.2), kf(3, 0.3), kf(2, 0.4), kf(1, 0.5, "ease-in")]))
      .toStrictEqual([kf(1, 0.5, "ease-in"), kf(2, 0.4), kf(3, 0.3)]);
    expect(sanitizeVolumeKeyframes([kf(0, 0.25), kf(-0, 0.75)])).toStrictEqual([kf(0, 0.75)]);
    expect(sanitizeVolumeKeyframes([kf(1, 0.25), { time: 1, volume: Number.NaN }])).toStrictEqual([kf(1, 0.25)]);

    // 上限: 時刻の早い順に先頭 128 件
    const many = Array.from({ length: 200 }, (_, i) => kf(199 - i, ((199 - i) % 3) * 0.5));
    const capped = sanitizeVolumeKeyframes(many)!;
    expect(capped).toStrictEqual(Array.from({ length: 128 }, (_, i) => kf(i, (i % 3) * 0.5)));
    expect(sanitizeVolumeKeyframes(many.slice(-128))).toHaveLength(128);
    expect(sanitizeVolumeKeyframes(many.slice(-129))).toHaveLength(128);
    // 重複排除は上限より先
    const withDuplicate = [...Array.from({ length: 128 }, (_, i) => kf(i, 1)), kf(0, 0.5)];
    const deduped = sanitizeVolumeKeyframes(withDuplicate)!;
    expect(deduped).toHaveLength(128);
    expect(deduped[0]).toStrictEqual(kf(0, 0.5));
    expect(deduped[127]).toStrictEqual(kf(127, 1));

    // 冪等と凍結入力
    const messy = deepFreeze([
      { time: 4, volume: 9, easing: "nope", extra: 1 }, { time: 0, volume: -2 }, null, kf(2, 1, "ease-out"),
    ]);
    const snapshot = JSON.stringify(messy);
    const once = sanitizeVolumeKeyframes(messy)!;
    expect(once).toStrictEqual([kf(0, 0), kf(2, 1, "ease-out"), kf(4, 2)]);
    expect(sanitizeVolumeKeyframes(once)).toStrictEqual(once);
    expect(JSON.stringify(messy), "入力を変更しない").toBe(snapshot);
  });
});

// ---------------------------------------------------------------------------------------------
// §3.1 評価
// ---------------------------------------------------------------------------------------------

describe("audio volume keyframes: evaluate(§3.1)", () => {
  it("VK-03 evaluateVolumeAt: 未定義は 1、単一点は定数、前後ホールド、NaN 時刻は 0 扱い", async () => {
    const { evaluateVolumeAt } = await load();
    expect(evaluateVolumeAt(undefined, 3)).toBe(1);
    expect(evaluateVolumeAt([], 3)).toBe(1);
    expect(evaluateVolumeAt([{ time: Number.NaN, volume: 0 }] as never, 3)).toBe(1);
    expect(evaluateVolumeAt("junk" as never, 3)).toBe(1);
    for (const t of [-5, 0, 2, 100]) expect(evaluateVolumeAt([kf(2, 0.3, "ease-in")], t)).toBe(0.3);

    const keys = [kf(2, 0.25), kf(4, 1.5)];
    for (const t of [-1, 0, 1.999, 2]) expect(evaluateVolumeAt(keys, t), `前ホールド ${t}`).toBe(0.25);
    for (const t of [4, 4.001, 1000]) expect(evaluateVolumeAt(keys, t), `後ホールド ${t}`).toBe(1.5);
    expect(evaluateVolumeAt(keys, 3)).toBe(0.875);

    // 非有限の時刻は 0(Infinity も末尾ホールドにはならない)
    const fromZero = [kf(0, 0.25), kf(4, 1.5)];
    for (const t of [Number.NaN, Infinity, -Infinity]) expect(evaluateVolumeAt(fromZero, t), String(t)).toBe(0.25);

    // 内部で sanitize を通す
    expect(evaluateVolumeAt(deepFreeze([kf(4, 9), kf(0, -3)]), 2)).toBe(1);
  });

  it("VK-04 evaluateVolumeAt: 4 種イージングの厳密値", async () => {
    const { evaluateVolumeAt } = await load();
    const table: Record<VolumeEasing, [number, number, number]> = {
      linear: [0.25, 0.5, 0.75],
      "ease-in": [0.0625, 0.25, 0.5625],
      "ease-out": [0.4375, 0.75, 0.9375],
      "ease-in-out": [0.125, 0.5, 0.875],
    };
    for (const easing of EASINGS) {
      // 始点側の easing は使われない
      const startEasing: VolumeEasing = easing === "ease-in" ? "ease-out" : "ease-in";
      const keys = [kf(0, 0, startEasing), kf(4, 1, easing)];
      [1, 2, 3].forEach((t, i) => expect(evaluateVolumeAt(keys, t), `${easing} t=${t}`).toBeCloseTo(table[easing][i]!, 12));
      expect(evaluateVolumeAt(keys, 0)).toBe(0);
      expect(evaluateVolumeAt(keys, 4)).toBe(1);
    }
    expect(evaluateVolumeAt([kf(0, 0.5), kf(2, 1.5, "ease-in")], 1)).toBeCloseTo(0.75, 12);
    expect(evaluateVolumeAt([kf(0, 2), kf(4, 0, "ease-out")], 1)).toBeCloseTo(1.125, 12);
    // 3 点: 区間ごとに終点側の easing
    const three = [kf(0, 0), kf(2, 1, "ease-in"), kf(6, 0, "ease-out")];
    expect(evaluateVolumeAt(three, 1)).toBeCloseTo(0.25, 12);
    expect(evaluateVolumeAt(three, 2)).toBe(1);
    expect(evaluateVolumeAt(three, 3)).toBeCloseTo(1 - 0.4375, 12);
  });
});

// ---------------------------------------------------------------------------------------------
// §3.2 / §3.3 分割
// ---------------------------------------------------------------------------------------------

describe("audio volume keyframes: slice / split(§3.2・§3.3)", () => {
  it("VK-05 slice: 線形区間の分割で境界が連続し時刻がリベースされる", async () => {
    const { sliceVolumeKeyframesForSubclip: slice, evaluateVolumeAt } = await load();
    const keys = deepFreeze([kf(0, 1), kf(4, 0)]);
    const left = slice(keys, 0, 1.5)!;
    const right = slice(keys, 1.5, 2.5)!;
    expect(left).toStrictEqual([kf(0, 1), kf(1.5, 0.625)]);
    expect(right).toStrictEqual([kf(0, 0.625), kf(2.5, 0)]);
    expect(evaluateVolumeAt(left, 1.5)).toBe(0.625);
    expect(evaluateVolumeAt(right, 0)).toBe(0.625);

    // ちょうどキーフレーム上: 完全一致区間は easing を保持
    const three = [kf(0, 1), kf(2, 0.5, "ease-in"), kf(4, 1.5, "ease-out")];
    expect(slice(three, 0, 2)).toStrictEqual([kf(0, 1), kf(2, 0.5, "ease-in")]);
    expect(slice(three, 2, 2)).toStrictEqual([kf(0, 0.5), kf(2, 1.5, "ease-out")]);

    // ホールド領域の境界点は作らない
    expect(slice([kf(2, 0.5), kf(5, 1.5)], 1, 5)).toStrictEqual([kf(1, 0.5), kf(4, 1.5)]);
  });

  it("VK-06 slice: 非線形区間・ホールド域・上限フォールバック・不正引数", async () => {
    const { sliceVolumeKeyframesForSubclip: slice, evaluateVolumeAt, sanitizeVolumeKeyframes } = await load();

    for (const easing of NON_LINEAR) {
      const keys = deepFreeze([kf(0, 0), kf(4, 2, easing)]);
      for (const [start, duration] of [[0, 1.3], [1.3, 1.4], [0.7, 2.4], [2.6, 1.4], [1, 5]] as const) {
        const sliced = slice(keys, start, duration)!;
        expect(sanitizeVolumeKeyframes(sliced), "正規形").toStrictEqual(sliced);
        for (let i = 0; i <= 100; i++) {
          const t = (duration * i) / 100;
          expect(Math.abs(evaluateVolumeAt(sliced, t) - refVolume(keys, start + t)), `${easing} ${start}+${t}`)
            .toBeLessThanOrEqual(0.02);
        }
      }
      // 完全一致なら easing を保持
      expect(slice(keys, 0, 4)).toStrictEqual([kf(0, 0), kf(4, 2, easing)]);
      // 部分区間は N = 8 の線形近似
      const partial = slice(keys, 1, 2)!;
      expect(partial).toHaveLength(9);
      partial.forEach((k, m) => {
        expect(k.easing).toBe("linear");
        expect(k.time).toBeCloseTo(0.25 * m, 12);
        expect(k.volume).toBeCloseTo(refVolume(keys, 1 + 0.25 * m), 12);
      });
    }
    // 非線形でも両端が同音量なら中間点なし
    expect(slice([kf(0, 1), kf(4, 1, "ease-in")], 1, 2)).toStrictEqual([kf(0, 1), kf(2, 1)]);

    // 全域ホールドは単一点
    const held = [kf(2, 0.5, "ease-in"), kf(5, 1.5, "ease-out")];
    expect(slice(held, 0, 1)).toStrictEqual([kf(0, 0.5)]);
    expect(slice(held, 0, 2), "e == K[0].time").toStrictEqual([kf(0, 0.5)]);
    expect(slice(held, 5, 3), "s == K[n-1].time").toStrictEqual([kf(0, 1.5)]);
    expect(slice(held, 7, 1)).toStrictEqual([kf(0, 1.5)]);
    expect(slice([kf(0, 0), kf(4, 1)], 1, 0), "d = 0").toStrictEqual([kf(0, 0.25)]);

    // 128 件 + 区間内カット: N = 1 へ落ちて 128 件以内、境界連続
    const full = Array.from({ length: 128 }, (_, i) => kf(i, i % 2 === 0 ? 0.25 : 1.75, "ease-in"));
    const cut = slice(full, 0.5, 126)!;
    expect(cut).toHaveLength(128);
    expect(cut[0]!.time).toBe(0);
    expect(cut[cut.length - 1]!.time).toBe(126);
    expect(evaluateVolumeAt(cut, 0)).toBe(evaluateVolumeAt(full, 0.5));
    expect(evaluateVolumeAt(cut, 126)).toBe(evaluateVolumeAt(full, 126.5));
    const left = slice(full, 0, 0.5)!;
    expect(evaluateVolumeAt(left, 0.5)).toBe(evaluateVolumeAt(full, 0.5));
    expect(evaluateVolumeAt(cut, 0)).toBe(evaluateVolumeAt(left, 0.5));

    // 不正引数
    const keys = [kf(0, 0), kf(4, 1)];
    for (const [start, duration] of [
      [Number.NaN, 1], [Infinity, 1], [-Infinity, 1], [-1, 1], [0, Number.NaN], [0, Infinity], [0, -1],
    ] as const) {
      expect(slice(keys, start, duration), `${start}, ${duration}`).toBeUndefined();
    }
    expect(slice(undefined, 0, 1)).toBeUndefined();
    expect(slice([], 0, 1)).toBeUndefined();
    expect(slice([{ time: Number.NaN, volume: 1 }] as never, 0, 1)).toBeUndefined();
  });

  it("VK-07 splitTimelineClip: 両側に分割エンベロープ、欠如クリップにキーを生やさない", async () => {
    await load();
    const keys = deepFreeze([kf(0, 1), kf(8, 0)]);
    // speed 2・source 16s → タイムライン 8s。time 6 で切ると leftDuration = 3(タイムライン秒)
    const base = clip("a", {
      duration: 16, trimEnd: 16, speed: 2, timelineOffset: 3, audioFadeIn: 1, audioFadeOut: 1, volumeKeyframes: keys,
    });
    for (const isReversed of [false, true]) {
      const [left, right] = splitTimelineClip({ ...base, isReversed }, 6)!;
      expect(left.volumeKeyframes).toStrictEqual([kf(0, 1), kf(3, 0.625)]);
      expect(right.volumeKeyframes).toStrictEqual([kf(0, 0.625), kf(5, 0)]);
      expect(left.audioFadeIn).toBe(1);
      expect(right.audioFadeOut).toBe(1);
      expect("audioFadeOut" in left).toBe(false);
      expect("audioFadeIn" in right).toBe(false);
    }
    expect(base.volumeKeyframes).toBe(keys);

    const bare = clip("a", { duration: 16, trimEnd: 16, speed: 2, timelineOffset: 3 });
    for (const half of splitTimelineClip(bare, 6)!) expect("volumeKeyframes" in half).toBe(false);
    for (const raw of [undefined, null, [], "junk", 5, {}, [null], [{ time: "0", volume: 1 }]]) {
      for (const half of splitTimelineClip({ ...bare, volumeKeyframes: raw as never }, 6)!) {
        expect("volumeKeyframes" in half, String(JSON.stringify(raw))).toBe(false);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// §3.5 編集ヘルパー
// ---------------------------------------------------------------------------------------------

describe("audio volume keyframes: edit helpers(§3.5)", () => {
  it("VK-08 編集ヘルパー: スナップ 0.05、量子化、上限、削除", async () => {
    const {
      findVolumeKeyframeNear: find, upsertVolumeKeyframe: upsert, nudgeVolumeKeyframe: nudge,
      removeVolumeKeyframe: remove,
    } = await load();
    const keys = deepFreeze([kf(0, 0), kf(4, 1, "ease-in")]);

    // find: 両端含む・最近傍・同距離は早い方
    expect(find(keys, 0.05)).toBe(0);
    expect(find(keys, 0.051)).toBe(-1);
    expect(find(keys, 3.96)).toBe(1);
    expect(find(keys, 2)).toBe(-1);
    expect(find([kf(0, 1), kf(0.0625, 1)], 0.03125)).toBe(0);
    expect(find([kf(0, 1), kf(0.0625, 1)], 0.04)).toBe(1);
    expect(find(undefined, 0)).toBe(-1);

    // upsert: 近傍は更新で件数不変
    expect(upsert(keys, 0.05, { volume: 1.5 })).toStrictEqual([kf(0, 1.5), kf(4, 1, "ease-in")]);
    expect(upsert(keys, 4, { easing: "ease-out" })).toStrictEqual([kf(0, 0), kf(4, 1, "ease-out")]);
    // upsert: 0.051 離れると挿入。volume は現在のエンベロープ値、easing は linear
    const inserted = upsert(keys, 0.051)!;
    expect(inserted).toHaveLength(3);
    expect(inserted[1]!.time).toBe(0.051);
    expect(inserted[1]!.easing).toBe("linear");
    expect(inserted[1]!.volume).toBeCloseTo((0.051 / 4) ** 2, 12);
    expect(upsert(keys, 2, { volume: 0.7, easing: "ease-in-out" }))
      .toStrictEqual([kf(0, 0), kf(2, 0.7, "ease-in-out"), kf(4, 1, "ease-in")]);
    expect(upsert(undefined, 1)).toStrictEqual([kf(1, 1)]);

    // nudge: 0.01 単位に丸めて [0, 2]
    expect(nudge([kf(1, 0.333)], 1, 0.05)).toStrictEqual([kf(1, 0.38)]);
    expect(nudge([kf(1, 1)], 1.04, -0.05)).toStrictEqual([kf(1, 0.95)]);
    expect(nudge([kf(1, 1.98)], 1, 0.05)).toStrictEqual([kf(1, 2)]);
    expect(nudge([kf(1, 0.02)], 1, -0.05)).toStrictEqual([kf(1, 0)]);
    expect(nudge([kf(0, 0), kf(4, 1)], 1, 0.05)).toStrictEqual([kf(0, 0), kf(1, 0.3), kf(4, 1)]);
    expect(nudge(undefined, 2, -0.05)).toStrictEqual([kf(2, 0.95)]);

    // 上限 128
    const full = deepFreeze(Array.from({ length: 128 }, (_, i) => kf(i, 1)));
    expect(upsert(full, 0.5)).toBe(full);
    expect(upsert(full, 500, { volume: 0 })).toBe(full);
    expect(upsert(full, 5, { volume: 0.5 })![5]).toStrictEqual(kf(5, 0.5));
    expect(upsert(full, 5, { volume: 0.5 })).toHaveLength(128);
    expect(nudge(full, 0.5, 0.05)).toStrictEqual(full);
    expect(upsert(full.slice(0, 127), 500)).toHaveLength(128);

    // remove
    expect(remove(keys, 4.02)).toStrictEqual([kf(0, 0)]);
    expect(remove(keys, 2)).toStrictEqual(keys);
    expect(remove([kf(1, 0.5)], 1)).toBeUndefined();
  });

  it("sampleVolumeEnvelope(§3.5): x は [0,1]、y は v/2、件数は [2,256]", async () => {
    const { sampleVolumeEnvelope: sample } = await load();
    expect(sample([kf(0, 0), kf(4, 2)], 4, 5)).toStrictEqual(
      [0, 0.25, 0.5, 0.75, 1].map((v) => ({ x: v, y: v })),
    );
    expect(sample(undefined, 4, 3)).toStrictEqual([{ x: 0, y: 0.5 }, { x: 0.5, y: 0.5 }, { x: 1, y: 0.5 }]);
    expect(sample(undefined, 4)).toHaveLength(64);
    expect(sample(undefined, 4, 1)).toHaveLength(2);
    expect(sample(undefined, 4, 1000)).toHaveLength(256);
  });
});

// ---------------------------------------------------------------------------------------------
// §3.4 buildVolumeEnvelopeDuckPoints
// ---------------------------------------------------------------------------------------------

describe("audio volume keyframes: envelope duck points(§3.4)", () => {
  const curve = [kf(0, 0.5), kf(2, 1.5, "ease-in"), kf(4, 1.5, "ease-out"), kf(6, 0.25, "ease-out")];

  it("VK-09 buildVolumeEnvelopeDuckPoints: ワイヤ不変条件", async () => {
    const { buildVolumeEnvelopeDuckPoints: build } = await load();

    for (const [from, to] of [[10, 18], [10.5, 15.1]] as const) {
      const result = build(deepFreeze([...curve]), 10, from, to)!;
      expect(result.peak).toBeCloseTo(1.5, 12);
      const points = result.points!;
      expectWire(points, from, to);
      expect(points.map(([t]) => t)).toStrictEqual(refTimes(curve, 10, from, to));
      for (const [t, g] of points) expect(Math.abs(result.peak * g - refVolume(curve, t - 10))).toBeLessThan(1e-12);
    }
    // 非線形かつ両端が異なる区間にだけ中間点 7 個
    const times = build(curve, 10, 10, 18)!.points!.map(([t]) => t);
    expect(times.filter((t) => t > 10 && t < 12)).toHaveLength(7);
    expect(times.filter((t) => t > 12 && t < 14)).toHaveLength(0);
    expect(times.filter((t) => t > 14 && t < 16)).toHaveLength(7);
    expect(times.filter((t) => t > 16 && t < 18)).toHaveLength(0);

    // 最大点数 2 + 128 + 127 × 7
    const full = Array.from({ length: 128 }, (_, i) => kf(i, i % 2 === 0 ? 0.5 : 1, "ease-in-out"));
    const largest = build(full, 0, -1, 128)!;
    expect(largest.points).toHaveLength(1019);
    expectWire(largest.points!, -1, 128);

    // duckPoints との合成(時刻の和集合と乗算)
    const duck: [number, number][] = [[0, 1], [1, 1], [1.5, 0.25], [2, 0.25], [3, 0.25], [5, 1]];
    const keys = [kf(0, 1), kf(2, 0.75), kf(4, 0.5)];
    const composed = build(keys, 0, 0, 4, deepFreeze(duck))!;
    expect(composed.points!.map(([t]) => t)).toStrictEqual([0, 1, 1.5, 2, 3, 4]);
    expectWire(composed.points!, 0, 4);
    for (const [t, g] of composed.points!) {
      expect(Math.abs(composed.peak * g - refVolume(keys, t) * duckPointGain(duck, t))).toBeLessThan(1e-12);
    }
  });

  it("VK-10 buildVolumeEnvelopeDuckPoints: 縮退ケース", async () => {
    const { buildVolumeEnvelopeDuckPoints: build } = await load();
    expect(build([kf(0, 0.5), kf(2, 0.5, "ease-in"), kf(4, 0.5)], 0, 0, 4)).toStrictEqual({ peak: 0.5 });
    expect(build([kf(1, 1)], 0, 0, 4)).toStrictEqual({ peak: 1 });
    expect(build([kf(0, 0), kf(4, 0, "ease-out")], 0, 0, 4)).toStrictEqual({ peak: 0 });
    expect(build([kf(0, 0.5)], 0, 0, 4, [[0, 1], [4, 1]])).toStrictEqual({ peak: 0.5 });

    const keys = [kf(0, 0), kf(4, 1)];
    expect(build(keys, 0, 2, 2)).toBeUndefined();
    expect(build(keys, 0, 3, 2)).toBeUndefined();
    expect(build(undefined, 0, 0, 4)).toBeUndefined();
    expect(build([], 0, 0, 4)).toBeUndefined();
    expect(build([{ time: Number.NaN, volume: 1 }] as never, 0, 0, 4)).toBeUndefined();

    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      expect(() => build(keys, bad, 0, 4)).toThrow(RangeError);
      expect(() => build(keys, 0, bad, 4)).toThrow(RangeError);
      expect(() => build(keys, 0, 0, bad)).toThrow(RangeError);
      expect(() => build(undefined, bad, 0, 4)).toThrow(RangeError);
    }

    // 区間が全てホールド域
    const later = [kf(5, 0.5), kf(6, 1.5, "ease-in")];
    expect(build(later, 0, 0, 4)).toStrictEqual({ peak: 0.5 });
    expect(build(later, 0, 7, 9)).toStrictEqual({ peak: 1.5 });
  });
});

// ---------------------------------------------------------------------------------------------
// BC-1 ゴールデン(基準コミット bac9e4f で採取)
// ---------------------------------------------------------------------------------------------

const GOLDEN_FORMS: [string, Record<string, unknown>][] = [
  ["キー欠如", {}],
  ["undefined", { volumeKeyframes: undefined }],
  ["null", { volumeKeyframes: null }],
  ["空配列", { volumeKeyframes: [] }],
  ["全要素無効", {
    volumeKeyframes: [
      null, 1, "a", [], {}, { time: "0", volume: 1 }, { time: 0, volume: "1" }, { time: -1, volume: 1 },
      { time: Number.NaN, volume: 1 }, { time: 0, volume: Infinity },
    ],
  }],
];

function goldenProject(extra: Record<string, unknown>): VideoProject {
  const c = (id: string, over: Partial<TimelineClip>) => clip(id, { ...over, ...extra });
  return project({
    tracks: [
      track("video", [c("voice", { sourceUri: "file:///voice.mp4", duration: 6, trimEnd: 6, audioFadeIn: 0.5 })], { id: "v1" }),
      track("video", [c("pip", { sourceUri: "file:///pip.mp4", trimStart: 1, trimEnd: 3, timelineOffset: 2, volume: 0.6 })], { id: "v2" }),
      track("audio", [
        c("linked", { sourceUri: "file:///voice.mp4", trimEnd: 6, volume: 0.7, audioEq: { lowDb: 2, midDb: 0, highDb: 0 } }),
        c("sfx", { sourceUri: "file:///sfx.m4a", trimEnd: 1, timelineOffset: 4 }),
      ], { id: "a1", volume: 0.9 }),
      track("bgm", [
        c("bed", { sourceUri: "file:///bed.m4a", trimEnd: 4, volume: 0.8, autoDuck: true, autoDuckAmount: 50, audioFadeOut: 1 }),
        c("ramp", {
          sourceUri: "file:///ramp.m4a", trimEnd: 2, timelineOffset: 4,
          speedRamp: { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] },
        }),
      ], { id: "b1", volume: 0.5 }),
    ],
  });
}

const SPEECH = [{ start: 1, end: 2.5 }];
const GOLDEN_OPTIONS: Record<string, BuildOptions | undefined> = {
  none: undefined,
  duck: { duck: { speech: SPEECH } },
  omit: { omit: ["audio.duck"] },
  loudness: { loudnessGain: 1.25 },
  duckLoudness: { duck: { speech: SPEECH }, loudnessGain: 1.25 },
};

const GOLDEN_PLANS: Record<string, string> = {
  none: '{"version":2,"requires":["audio.eq","audio.fade","layer.multi"],"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":6,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"voice","uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"fit":"contain"}]},{"id":"v2","segments":[{"clipId":"pip","uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.63,"preservePitch":true,"eq":{"lowDb":2,"midDb":0,"highDb":0},"fade":{"start":0,"end":6,"inSec":0.5,"outSec":0}}]},{"id":"v2","kind":"clip","segments":[{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.6,"preservePitch":true}]},{"id":"a1","kind":"audio","segments":[{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":0.9,"preservePitch":true}]},{"id":"b1","kind":"bgm","segments":[{"uri":"file:///bed.m4a","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":0.4,"preservePitch":true,"fade":{"start":0,"end":4,"inSec":0,"outSec":1}},{"uri":"file:///ramp.m4a","start":4,"end":4.346573590279973,"sourceIn":0,"sourceOut":0.3784142300054421,"speed":1.0918726660613336,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.346573590279973,"end":4.693147180559945,"sourceIn":0.3784142300054421,"sourceOut":0.8284271247461901,"speed":1.298462743157128,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.693147180559945,"end":5.039720770839918,"sourceIn":0.8284271247461901,"sourceOut":1.363585661014858,"speed":1.5441411327284071,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":5.039720770839918,"end":5.386294361119891,"sourceIn":1.363585661014858,"sourceOut":2,"speed":1.8363036216089839,"gain":0.5,"preservePitch":true}]}],"texts":[]}',
  duck: '{"version":2,"requires":["audio.duck","audio.eq","audio.fade","layer.multi"],"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":6,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"voice","uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"fit":"contain"}]},{"id":"v2","segments":[{"clipId":"pip","uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.63,"preservePitch":true,"eq":{"lowDb":2,"midDb":0,"highDb":0},"fade":{"start":0,"end":6,"inSec":0.5,"outSec":0}}]},{"id":"v2","kind":"clip","segments":[{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.6,"preservePitch":true}]},{"id":"a1","kind":"audio","segments":[{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":0.9,"preservePitch":true}]},{"id":"b1","kind":"bgm","segments":[{"uri":"file:///bed.m4a","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":0.4,"preservePitch":true,"fade":{"start":0,"end":4,"inSec":0,"outSec":1},"duck":{"points":[[0,1],[1,1],[1.01,0.9678245120103927],[1.02,0.882998225492337],[1.03,0.7630714066219825],[1.04,0.6255943215754785],[1.05,0.48811723652897465],[1.06,0.36819041765862026],[1.07,0.2833641311405649],[1.08,0.251188643150958],[2.5,0.251188643150958],[2.53125,0.28336413114056525],[2.5625,0.3681904176586208],[2.59375,0.4881172365289752],[2.625,0.625594321575479],[2.65625,0.7630714066219828],[2.6875,0.8829982254923372],[2.71875,0.9678245120103928],[2.75,1],[4,1]]}},{"uri":"file:///ramp.m4a","start":4,"end":4.346573590279973,"sourceIn":0,"sourceOut":0.3784142300054421,"speed":1.0918726660613336,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.346573590279973,"end":4.693147180559945,"sourceIn":0.3784142300054421,"sourceOut":0.8284271247461901,"speed":1.298462743157128,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.693147180559945,"end":5.039720770839918,"sourceIn":0.8284271247461901,"sourceOut":1.363585661014858,"speed":1.5441411327284071,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":5.039720770839918,"end":5.386294361119891,"sourceIn":1.363585661014858,"sourceOut":2,"speed":1.8363036216089839,"gain":0.5,"preservePitch":true}]}],"texts":[]}',
  omit: '{"version":2,"requires":["audio.eq","audio.fade","layer.multi"],"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":6,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"voice","uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"fit":"contain"}]},{"id":"v2","segments":[{"clipId":"pip","uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.63,"preservePitch":true,"eq":{"lowDb":2,"midDb":0,"highDb":0},"fade":{"start":0,"end":6,"inSec":0.5,"outSec":0}}]},{"id":"v2","kind":"clip","segments":[{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.6,"preservePitch":true}]},{"id":"a1","kind":"audio","segments":[{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":0.9,"preservePitch":true}]},{"id":"b1","kind":"bgm","segments":[{"uri":"file:///bed.m4a","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":0.4,"preservePitch":true,"fade":{"start":0,"end":4,"inSec":0,"outSec":1}},{"uri":"file:///ramp.m4a","start":4,"end":4.346573590279973,"sourceIn":0,"sourceOut":0.3784142300054421,"speed":1.0918726660613336,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.346573590279973,"end":4.693147180559945,"sourceIn":0.3784142300054421,"sourceOut":0.8284271247461901,"speed":1.298462743157128,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.693147180559945,"end":5.039720770839918,"sourceIn":0.8284271247461901,"sourceOut":1.363585661014858,"speed":1.5441411327284071,"gain":0.5,"preservePitch":true},{"uri":"file:///ramp.m4a","start":5.039720770839918,"end":5.386294361119891,"sourceIn":1.363585661014858,"sourceOut":2,"speed":1.8363036216089839,"gain":0.5,"preservePitch":true}]}],"texts":[]}',
  loudness: '{"version":2,"requires":["audio.eq","audio.fade","layer.multi"],"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":6,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"voice","uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"fit":"contain"}]},{"id":"v2","segments":[{"clipId":"pip","uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.7875,"preservePitch":true,"eq":{"lowDb":2,"midDb":0,"highDb":0},"fade":{"start":0,"end":6,"inSec":0.5,"outSec":0}}]},{"id":"v2","kind":"clip","segments":[{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.75,"preservePitch":true}]},{"id":"a1","kind":"audio","segments":[{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":1.125,"preservePitch":true}]},{"id":"b1","kind":"bgm","segments":[{"uri":"file:///bed.m4a","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":0.5,"preservePitch":true,"fade":{"start":0,"end":4,"inSec":0,"outSec":1}},{"uri":"file:///ramp.m4a","start":4,"end":4.346573590279973,"sourceIn":0,"sourceOut":0.3784142300054421,"speed":1.0918726660613336,"gain":0.625,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.346573590279973,"end":4.693147180559945,"sourceIn":0.3784142300054421,"sourceOut":0.8284271247461901,"speed":1.298462743157128,"gain":0.625,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.693147180559945,"end":5.039720770839918,"sourceIn":0.8284271247461901,"sourceOut":1.363585661014858,"speed":1.5441411327284071,"gain":0.625,"preservePitch":true},{"uri":"file:///ramp.m4a","start":5.039720770839918,"end":5.386294361119891,"sourceIn":1.363585661014858,"sourceOut":2,"speed":1.8363036216089839,"gain":0.625,"preservePitch":true}]}],"texts":[]}',
  duckLoudness: '{"version":2,"requires":["audio.duck","audio.eq","audio.fade","layer.multi"],"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":6,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"voice","uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"fit":"contain"}]},{"id":"v2","segments":[{"clipId":"pip","uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.7875,"preservePitch":true,"eq":{"lowDb":2,"midDb":0,"highDb":0},"fade":{"start":0,"end":6,"inSec":0.5,"outSec":0}}]},{"id":"v2","kind":"clip","segments":[{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.75,"preservePitch":true}]},{"id":"a1","kind":"audio","segments":[{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":1.125,"preservePitch":true}]},{"id":"b1","kind":"bgm","segments":[{"uri":"file:///bed.m4a","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":0.5,"preservePitch":true,"fade":{"start":0,"end":4,"inSec":0,"outSec":1},"duck":{"points":[[0,1],[1,1],[1.01,0.9678245120103927],[1.02,0.882998225492337],[1.03,0.7630714066219825],[1.04,0.6255943215754785],[1.05,0.48811723652897465],[1.06,0.36819041765862026],[1.07,0.2833641311405649],[1.08,0.251188643150958],[2.5,0.251188643150958],[2.53125,0.28336413114056525],[2.5625,0.3681904176586208],[2.59375,0.4881172365289752],[2.625,0.625594321575479],[2.65625,0.7630714066219828],[2.6875,0.8829982254923372],[2.71875,0.9678245120103928],[2.75,1],[4,1]]}},{"uri":"file:///ramp.m4a","start":4,"end":4.346573590279973,"sourceIn":0,"sourceOut":0.3784142300054421,"speed":1.0918726660613336,"gain":0.625,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.346573590279973,"end":4.693147180559945,"sourceIn":0.3784142300054421,"sourceOut":0.8284271247461901,"speed":1.298462743157128,"gain":0.625,"preservePitch":true},{"uri":"file:///ramp.m4a","start":4.693147180559945,"end":5.039720770839918,"sourceIn":0.8284271247461901,"sourceOut":1.363585661014858,"speed":1.5441411327284071,"gain":0.625,"preservePitch":true},{"uri":"file:///ramp.m4a","start":5.039720770839918,"end":5.386294361119891,"sourceIn":1.363585661014858,"sourceOut":2,"speed":1.8363036216089839,"gain":0.625,"preservePitch":true}]}],"texts":[]}',
};

const GOLDEN_SOURCES: Record<string, string> = {
  none: '[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.63},{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.6},{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":0.9}]',
  duck: '[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.63},{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.6},{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":0.9}]',
  omit: '[]',
  loudness: '[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.7875},{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.75},{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":1.125}]',
  duckLoudness: '[{"uri":"file:///voice.mp4","start":0,"end":6,"sourceIn":0,"sourceOut":6,"speed":1,"gain":0.7875},{"uri":"file:///pip.mp4","start":2,"end":4,"sourceIn":1,"sourceOut":3,"speed":1,"gain":0.75},{"uri":"file:///sfx.m4a","start":4,"end":5,"sourceIn":0,"sourceOut":1,"speed":1,"gain":1.125}]',
};

describe("audio volume keyframes: BC-1", () => {
  it.each(GOLDEN_FORMS)("VK-11 BC-1: キーフレーム %s でプランがバイト同一", (_label, extra) => {
    for (const [name, options] of Object.entries(GOLDEN_OPTIONS)) {
      expect(JSON.stringify(buildRenderPlan(goldenProject(extra), SETTINGS, options)), `plan ${name}`)
        .toBe(GOLDEN_PLANS[name]);
      expect(JSON.stringify(planDuckSources(goldenProject(extra), SETTINGS, options)), `sources ${name}`)
        .toBe(GOLDEN_SOURCES[name]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// §3.4 compilePlan への合成
// ---------------------------------------------------------------------------------------------

describe("audio volume keyframes: render plan(§3.4)", () => {
  it("VK-12 plan: gain とピーク正規化 duck.points の厳密値", async () => {
    await load();
    const plain = buildRenderPlan(bgmProject(), SETTINGS);
    expect(plain.requires, "前提: キーフレーム無しは duck を出さない").toBeUndefined();

    const down = buildRenderPlan(bgmProject({ volumeKeyframes: [kf(0, 1), kf(2, 0.5)] }), SETTINGS);
    expect(bgmSegment(down).start).toBe(0);
    expect(bgmSegment(down).end).toBe(4);
    expect(bgmSegment(down).gain).toBe(0.4);
    expect(bgmSegment(down).duck).toStrictEqual({ points: [[0, 1], [2, 0.5], [4, 0.5]] });
    expect(down.requires).toStrictEqual(["audio.duck"]);
    expect(down.version).toBe(2);
    expect(layerSegments(down, "clip").every((segment) => segment.duck === undefined)).toBe(true);

    const up = buildRenderPlan(bgmProject({ volumeKeyframes: [kf(0, 1), kf(2, 2)] }), SETTINGS);
    expect(bgmSegment(up).gain).toBe(0.8);
    expect(bgmSegment(up).duck).toStrictEqual({ points: [[0, 0.5], [2, 1], [4, 1]] });

    // 定数エンベロープは gain だけに反映し、audio.duck を要求しない
    const flat = buildRenderPlan(bgmProject({ volumeKeyframes: [kf(0, 0.5)] }), SETTINGS);
    expect(bgmSegment(flat).gain).toBe(0.2);
    expect("duck" in bgmSegment(flat)).toBe(false);
    expect(flat.requires).toBeUndefined();

    const silent = buildRenderPlan(bgmProject({ volumeKeyframes: [kf(0, 0)] }), SETTINGS);
    expect(bgmSegment(silent).gain).toBe(0);
    expect("duck" in bgmSegment(silent)).toBe(false);

    // 現行 gain が 0 のグループは何もしない
    for (const muted of [
      bgmProject({ volume: 0, volumeKeyframes: [kf(0, 1), kf(2, 2)] }),
      bgmProject({ volumeKeyframes: [kf(0, 1), kf(2, 2)] }, 4, 0),
    ]) {
      const plan = buildRenderPlan(muted, SETTINGS);
      expect(bgmSegment(plan).gain).toBe(0);
      expect("duck" in bgmSegment(plan)).toBe(false);
    }

    // fade は従来どおり付き、points には混ぜない
    const faded = buildRenderPlan(bgmProject({ audioFadeIn: 1, volumeKeyframes: [kf(0, 1), kf(2, 0.5)] }), SETTINGS);
    expect(bgmSegment(faded).fade).toStrictEqual({ start: 0, end: 4, inSec: 1, outSec: 0 });
    expect(bgmSegment(faded).duck).toStrictEqual({ points: [[0, 1], [2, 0.5], [4, 0.5]] });
  });

  it("VK-13 plan: autoDuck 併用は時刻ユニオン上の乗算合成", async () => {
    await load();
    const keys = [kf(0, 1.6), kf(2, 1), kf(4, 0.5, "ease-in")];
    const source = bgmProject({ autoDuck: true, autoDuckAmount: 50, volumeKeyframes: keys }, 6);
    const speech = [{ start: 1, end: 2.5 }];
    const duck = buildDuckPoints(speech, 50, 0, 6, 8)!;
    const plan = buildRenderPlan(source, SETTINGS, { duck: { speech } });
    const segment = bgmSegment(plan);
    const points = segment.duck!.points;

    expectWire(points, 0, 6);
    expect(points.map(([t]) => t)).toStrictEqual(refTimes(keys, 0, 0, 6, duck));
    const expected = points.map(([t]) => 0.4 * refVolume(keys, t) * duckPointGain(duck, t));
    points.forEach(([, g], i) => expect(Math.abs(segment.gain * g - expected[i]!)).toBeLessThan(1e-9));
    expect(segment.gain).toBeCloseTo(Math.max(...expected), 9);
    expect(plan.requires).toStrictEqual(["audio.duck"]);

    // 発話なし・duck オプションなしはエンベロープのみ
    for (const options of [undefined, { duck: { speech: [] } }]) {
      const only = bgmSegment(buildRenderPlan(source, SETTINGS, options));
      expect(only.duck!.points.map(([t]) => t)).toStrictEqual(refTimes(keys, 0, 0, 6));
    }
  });

  it("VK-13 plan: 合成後の点数が MAX_DUCK_POINTS を超えたら粗い steps、全滅は DUCK_LIMIT", async () => {
    await load();
    const speechOf = (count: number) => Array.from({ length: count }, (_, i) => ({ start: i + 0.1, end: i + 0.6 }));
    const keys = Array.from({ length: 128 }, (_, i) => kf(i * 3.9, i % 2 === 0 ? 0.5 : 1, "ease-in"));
    const over = { autoDuck: true, autoDuckAmount: 50 };

    const speech = speechOf(440);
    const fine = buildDuckPoints(speech, 50, 0, 500, 8)!;
    const coarse = buildDuckPoints(speech, 50, 0, 500, 4)!;
    expect(fine.length, "前提: ダック単体は steps 8 で収まる").toBeLessThanOrEqual(MAX_DUCK_POINTS);
    expect(refTimes(keys, 0, 0, 500, fine).length, "前提: 合成すると超える").toBeGreaterThan(MAX_DUCK_POINTS);
    const segment = bgmSegment(buildRenderPlan(
      bgmProject({ ...over, volumeKeyframes: keys }, 500), SETTINGS, { duck: { speech } },
    ));
    expect(segment.duck!.points.length).toBeLessThanOrEqual(MAX_DUCK_POINTS);
    expect(segment.duck!.points.map(([t]) => t)).toStrictEqual(refTimes(keys, 0, 0, 500, coarse));

    const dense = speechOf(1990);
    const coarsest = buildDuckPoints(dense, 50, 0, 2000, 1)!;
    expect(coarsest.length, "前提: ダック単体は steps 1 で収まる").toBeLessThanOrEqual(MAX_DUCK_POINTS);
    expect(refTimes(keys, 0, 0, 2000, coarsest).length, "前提: 合成すると超える").toBeGreaterThan(MAX_DUCK_POINTS);
    expect(() => buildRenderPlan(bgmProject(over, 2000), SETTINGS, { duck: { speech: dense } })).not.toThrow();
    let caught: unknown;
    try {
      buildRenderPlan(bgmProject({ ...over, volumeKeyframes: keys }, 2000), SETTINGS, { duck: { speech: dense } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PlanError);
    expect((caught as PlanError).code).toBe("DUCK_LIMIT");
  });

  it("VK-13 planDuckSources: gain にピーク正規化後の値が入り、duck は含まない(N-3)", async () => {
    await load();
    const source = project({
      tracks: [
        track("video", [clip("v", {
          sourceUri: VIDEO_URI, duration: 4, trimEnd: 4, volume: 0.5, volumeKeyframes: [kf(0, 1), kf(2, 2)],
        })]),
        track("bgm", [clip("b", { sourceUri: BGM_URI, duration: 4, trimEnd: 4, autoDuck: true })]),
      ],
    });
    expect(planDuckSources(source, SETTINGS)).toStrictEqual([
      { uri: VIDEO_URI, start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1 },
    ]);
  });

  it("VK-14 plan: omit・飽和・ラウドネス順序", async () => {
    await load();
    const keys = [kf(0, 1), kf(2, 2)];
    const withKeys = bgmProject({ autoDuck: true, volumeKeyframes: keys, audioFadeIn: 1 });
    const without = bgmProject({ autoDuck: true, audioFadeIn: 1 });
    const speech = [{ start: 1, end: 2.5 }];
    expect(JSON.stringify(buildRenderPlan(withKeys, SETTINGS)), "前提: 省略しなければ変わる")
      .not.toBe(JSON.stringify(buildRenderPlan(without, SETTINGS)));
    for (const omit of [["audio.duck"], "v2"] as const) {
      for (const extra of [{}, { duck: { speech } }, { loudnessGain: 1.5 }]) {
        const options: BuildOptions = { ...extra, omit };
        expect(JSON.stringify(buildRenderPlan(withKeys, SETTINGS, options)), JSON.stringify(options))
          .toBe(JSON.stringify(buildRenderPlan(without, SETTINGS, options)));
        expect(planDuckSources(withKeys, SETTINGS, options)).toStrictEqual([]);
      }
    }

    // base 1.5 × peak 2 = 3 → 2 に飽和、形状は保持
    const loud = bgmProject({ volume: 1.5, volumeKeyframes: keys }, 4, 1);
    const saturated = bgmSegment(buildRenderPlan(loud, SETTINGS));
    expect(saturated.gain).toBe(2);
    expect(saturated.duck).toStrictEqual({ points: [[0, 0.5], [2, 1], [4, 1]] });

    // ラウドネスは合成後の gain に掛かる(先に掛けると 0.75 × 2 = 1.5 になる)
    expect(bgmSegment(buildRenderPlan(loud, SETTINGS, { loudnessGain: 0.5 })).gain).toBe(1);
    const base = bgmProject({ volumeKeyframes: keys });
    const boosted = bgmSegment(buildRenderPlan(base, SETTINGS, { loudnessGain: 1.5 }));
    expect(boosted.gain).toBeCloseTo(1.2, 12);
    expect(boosted.duck).toStrictEqual({ points: [[0, 0.5], [2, 1], [4, 1]] });
    expect(bgmSegment(buildRenderPlan(base, SETTINGS, { loudnessGain: 5 })).gain).toBe(2);
  });

  it("VK-15 plan: アンカー・複数セグメント・リンク優先", async () => {
    await load();
    // アンカーは timelineOffset
    const offset = project({
      tracks: [
        track("video", [clip("v", { sourceUri: VIDEO_URI, duration: 10, trimEnd: 10, volume: 0 })]),
        track("bgm", [clip("b", {
          sourceUri: BGM_URI, trimEnd: 4, timelineOffset: 3, volumeKeyframes: [kf(0, 1), kf(1, 0.5), kf(2, 1)],
        })]),
      ],
    });
    expect(bgmSegment(buildRenderPlan(offset, SETTINGS)).duck)
      .toStrictEqual({ points: [[3, 1], [4, 0.5], [5, 1], [7, 1]] });

    // 重なりで後ろにずれたセグメントでも、アンカーはクリップの timelineOffset
    const overlapKeys = [kf(0, 0.5), kf(3, 1.5)];
    const overlapped = buildRenderPlan(project({
      tracks: [track("video", [
        clip("a", { sourceUri: VIDEO_URI, duration: 4, trimEnd: 4 }),
        clip("b", { sourceUri: "file:///b.mp4", duration: 4, trimEnd: 4, timelineOffset: 2, volumeKeyframes: overlapKeys }),
      ])],
    }), SETTINGS);
    const late = layerSegments(overlapped, "clip").find((segment) => segment.uri === "file:///b.mp4")!;
    expect(late.start).toBe(4);
    expectWire(late.duck!.points, 4, late.end);
    for (const [t, g] of late.duck!.points) expect(late.gain * g).toBeCloseTo(refVolume(overlapKeys, t - 2), 9);

    // speedRamp: 各セグメントが自区間を厳密に覆い、セグメントごとに正規化
    const rampKeys = [kf(0, 0.5), kf(10, 1.5)];
    const speedRamp = { preset: "custom" as const, points: [{ position: 0, speed: 0.5 }, { position: 1, speed: 2 }] };
    const ramped = (kind: "video" | "bgm") => project({
      tracks: kind === "video"
        ? [track("video", [clip("v", {
          sourceUri: VIDEO_URI, duration: 4, trimEnd: 4, timelineOffset: 1, speedRamp, volumeKeyframes: rampKeys,
        })])]
        : [
          track("video", [clip("v", { sourceUri: VIDEO_URI, duration: 10, trimEnd: 10, volume: 0 })]),
          track("bgm", [clip("b", {
            sourceUri: BGM_URI, duration: 4, trimEnd: 4, timelineOffset: 1, speedRamp, volumeKeyframes: rampKeys,
          })]),
        ],
    });
    for (const [source, kind] of [[ramped("video"), "clip"], [ramped("bgm"), "bgm"]] as const) {
      const segments = layerSegments(buildRenderPlan(source, SETTINGS), kind);
      expect(segments.length, `前提: ${kind} は複数セグメント`).toBeGreaterThan(1);
      for (const segment of segments) {
        expectWire(segment.duck!.points, segment.start, segment.end);
        expect(segment.duck!.points.length).toBeLessThanOrEqual(MAX_DUCK_POINTS);
        for (const [t, g] of segment.duck!.points) {
          expect(segment.gain * g).toBeCloseTo(refVolume(rampKeys, t - 1), 9);
        }
      }
    }

    // リンククリップ: クリップ → リンクの順で、サニタイズ結果が定義される方
    const linked = (videoKeys: unknown, linkedKeys: unknown) => project({
      tracks: [
        track("video", [clip("v", {
          sourceUri: VIDEO_URI, duration: 4, trimEnd: 4, timelineOffset: 2,
          ...(videoKeys === undefined ? {} : { volumeKeyframes: videoKeys as never }),
        })]),
        track("audio", [clip("l", {
          sourceUri: VIDEO_URI, duration: 4, trimEnd: 4, timelineOffset: 0,
          ...(linkedKeys === undefined ? {} : { volumeKeyframes: linkedKeys as never }),
        })]),
      ],
    });
    const linkedSegment = (videoKeys: unknown, linkedKeys: unknown): AudioSegment => {
      const plan = buildRenderPlan(linked(videoKeys, linkedKeys), SETTINGS);
      expect(layerSegments(plan, "audio"), "リンククリップは単独で鳴らさない").toHaveLength(0);
      return layerSegments(plan, "clip")[0]!;
    };
    const fromVideo = [kf(0, 1), kf(1, 0.5)];
    const fromLinked = [kf(0, 0.25), kf(1, 1)];
    expect(linkedSegment(fromVideo, fromLinked).duck).toStrictEqual({ points: [[2, 1], [3, 0.5], [6, 0.5]] });
    expect(linkedSegment(fromVideo, undefined).duck).toStrictEqual({ points: [[2, 1], [3, 0.5], [6, 0.5]] });
    // 所有者がリンク側でも、アンカーは音を配置する映像クリップ
    for (const unusable of [undefined, [], [null]]) {
      expect(linkedSegment(unusable, fromLinked).duck).toStrictEqual({ points: [[2, 0.25], [3, 1], [6, 1]] });
    }

    // 配置するクリップが無い旧形式: アンカーは segments[0].start
    const legacy = buildRenderPlan(project({
      videoUri: VIDEO_URI, duration: 8, trimStart: 0, trimEnd: 8,
      tracks: [track("audio", [clip("l", {
        sourceUri: VIDEO_URI, duration: 8, trimEnd: 8, timelineOffset: 5, volumeKeyframes: [kf(0, 1), kf(2, 0.5)],
      })])],
    }), SETTINGS);
    expect(layerSegments(legacy, "clip")[0]!.duck).toStrictEqual({ points: [[0, 1], [2, 0.5], [8, 0.5]] });
  });
});

// ---------------------------------------------------------------------------------------------
// 永続化・flatten
// ---------------------------------------------------------------------------------------------

function compoundOf(inner: TimelineClip, over: Partial<TimelineClip> = {}): TimelineClip {
  return clip("outer", {
    sourceUri: "", duration: 10, trimStart: 0, trimEnd: 10, compound: { label: "複合", clips: [inner] }, ...over,
  });
}

describe("audio volume keyframes: persistence and flatten(BC-2・§3.3)", () => {
  const inner = (extra: Partial<TimelineClip> = {}) =>
    clip("inner", { sourceUri: BGM_URI, duration: 10, trimEnd: 10, ...extra });
  const ramp = [kf(0, 0), kf(10, 1)];
  const flattened = (outer: TimelineClip): TimelineClip => {
    const tracks = flattenCompoundClips(deepFreeze<TimelineTrack[]>([track("bgm", [outer])]));
    expect(tracks[0]!.clips).toHaveLength(1);
    return tracks[0]!.clips[0]!;
  };

  it("VK-16 永続化: migrateProject 往復で保持し、欠如クリップにキーを増やさず、壊れ値も書き換えない", async () => {
    await load();
    const keys = [kf(0, 1), kf(2, 0.5, "ease-in")];
    const brokenValues: unknown[] = ["junk", 5, { a: 1 }, [null, { time: "0", volume: 1 }], null];
    const source = project({
      tracks: [track("bgm", [
        clip("kept", { volumeKeyframes: keys }),
        clip("bare"),
        ...brokenValues.map((raw, i) => clip(`broken-${i}`, { volumeKeyframes: raw as never })),
      ])],
    });
    let doc: unknown = JSON.parse(JSON.stringify(source));
    for (let round = 0; round < 2; round++) {
      const migrated = migrateProject(doc).project;
      doc = JSON.parse(JSON.stringify(migrated));
      const clips = (doc as VideoProject).tracks.flatMap((t) => t.clips);
      const byId = (id: string) => clips.find((c) => c.id === id)!;
      expect(byId("kept").volumeKeyframes).toStrictEqual(keys);
      expect("volumeKeyframes" in byId("bare")).toBe(false);
      brokenValues.forEach((raw, i) => expect(byId(`broken-${i}`).volumeKeyframes).toStrictEqual(raw));
    }
  });

  it("VK-16 壊れ値耐性: buildRenderPlan と splitTimelineClip が throw せず、プランは欠如と同一", async () => {
    await load();
    const broken: unknown[] = [
      "junk", 5, {}, true, [null], [[]], [{ time: "0", volume: 1 }], [{ time: Number.NaN, volume: Infinity }],
    ];
    const expected = JSON.stringify(buildRenderPlan(bgmProject(), SETTINGS));
    for (const raw of broken) {
      const source = deepFreeze(bgmProject({ volumeKeyframes: raw as never }));
      expect(JSON.stringify(buildRenderPlan(source, SETTINGS)), String(JSON.stringify(raw))).toBe(expected);
      expect(() => splitTimelineClip(source.tracks[1]!.clips[0]!, 2)).not.toThrow();
      expect(() => flattenCompoundClips([track("bgm", [
        compoundOf(inner({ volumeKeyframes: raw as never }), { trimStart: 2 }),
      ])])).not.toThrow();
    }
    // 一部だけ壊れていれば有効な点だけを使う
    const partial = bgmProject({ volumeKeyframes: [null, kf(0, 1), "x", kf(2, 0.5)] as never });
    expect(bgmSegment(buildRenderPlan(partial, SETTINGS)).duck).toStrictEqual({ points: [[0, 1], [2, 0.5], [4, 0.5]] });
  });

  it("VK-16 flatten: head / tail カットで内側エンベロープをリベースし、window.speed で時刻を割る", async () => {
    await load();
    const near = (actual: VolumeKeyframe[] | undefined, expected: [number, number][]) => {
      expect(actual).toHaveLength(expected.length);
      expected.forEach(([time, volume], i) => {
        expect(actual![i]!.time).toBeCloseTo(time, 12);
        expect(actual![i]!.volume).toBeCloseTo(volume, 12);
      });
    };
    const source = inner({ volumeKeyframes: ramp });
    near(flattened(compoundOf(source, { trimStart: 2 })).volumeKeyframes, [[0, 0.2], [8, 1]]);
    near(flattened(compoundOf(source, { trimEnd: 8 })).volumeKeyframes, [[0, 0], [8, 0.8]]);
    near(flattened(compoundOf(source, { trimStart: 2, trimEnd: 8 })).volumeKeyframes, [[0, 0.2], [6, 0.8]]);
    near(flattened(compoundOf(source, { trimStart: 2, speed: 2 })).volumeKeyframes, [[0, 0.2], [4, 1]]);
    near(flattened(compoundOf(source, { speed: 2 })).volumeKeyframes, [[0, 0], [5, 1]]);
    expect(flattened(compoundOf(source)).volumeKeyframes, "カットも速度変更も無ければ元のまま").toStrictEqual(ramp);
    expect(source.volumeKeyframes).toStrictEqual([kf(0, 0), kf(10, 1)]);

    for (const over of [{}, { trimStart: 2 }, { speed: 2 }, { trimStart: 2, trimEnd: 8, speed: 2 }]) {
      expect("volumeKeyframes" in flattened(compoundOf(inner(), over)), JSON.stringify(over)).toBe(false);
    }

    // 書き出しプランにもリベース後の値が出る
    const plan = buildRenderPlan(project({
      tracks: [
        track("video", [clip("v", { sourceUri: VIDEO_URI, duration: 8, trimEnd: 8, volume: 0 })]),
        track("bgm", [compoundOf(source, { trimStart: 2 })]),
      ],
    }), SETTINGS);
    const points = bgmSegment(plan).duck!.points;
    expectWire(points, 0, 8);
    expect(points).toHaveLength(2);
    expect(points[0]![1]).toBeCloseTo(0.2, 12);
    expect(bgmSegment(plan).gain).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// §3.9 実時間プレビューの audio.duck 自動 omit(S6 追補 A-1)
// ---------------------------------------------------------------------------------------------

/** Android の PREVIEW_CAPABILITIES(PreviewSessionMath.kt)の直書き。audio.duck は含まない */
const ANDROID_CAPS = [
  "audio.eq", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip",
  "key.mask", "key.opacity", "key.transform", "look.lut33", "preview.base", "trans.motion",
];
const IOS_CAPS = [...ANDROID_CAPS, "audio.duck"];

/** 実 buildRenderPlan を包んで呼び出しを記録する(RP-04 と同じ。service は経由しない) */
function previewOf(source: VideoProject, capabilities: readonly string[]) {
  const calls: Parameters<BuildPlanFn>[] = [];
  const buildPlan: BuildPlanFn = (p, settings, opts) => {
    calls.push([p, settings, opts]);
    return buildRenderPlan(p, settings, opts);
  };
  return { result: buildRealtimePreviewPlan(source, { buildPlan, capabilities }), calls };
}

const audioSegmentsOf = (planJson: string): AudioSegment[] =>
  (JSON.parse(planJson) as RenderPlan).audioLayers.flatMap((layer) => layer.segments);

describe("audio volume keyframes: realtime preview(§3.9)", () => {
  it("VK-17 realtime preview: audio.duck だけ不足なら自動 omit で再ビルドし、他の不足があれば再ビルドしない", () => {
    const keys = [kf(0, 1), kf(2, 0.5)];
    const source = deepFreeze(bgmProject({ volumeKeyframes: keys }));

    // (a) Android: audio.duck を omit して 1 回だけ再ビルドする
    const android = previewOf(source, ANDROID_CAPS);
    if (!android.result.ok) expect.fail(`(a) ok でない: ${JSON.stringify(android.result)}`);
    expect(android.calls).toHaveLength(2);
    expect(android.calls[0]![2]).toStrictEqual({ omit: ["overlay.sticker"] });
    expect(android.calls[1]![2]).toStrictEqual({ omit: ["overlay.sticker", "audio.duck"] });
    for (const [p, settings] of android.calls) {
      expect(p).toBe(source);
      expect(settings).toStrictEqual({ quality: "medium", fps: 30, codec: "h264" });
    }
    expect(android.result.requires).not.toContain("audio.duck");
    const androidSegments = audioSegmentsOf(android.result.planJson);
    expect(androidSegments.length, "前提: audio セグメントがある").toBeGreaterThan(0);
    for (const segment of androidSegments) expect("duck" in segment).toBe(false);
    const bare = previewOf(bgmProject(), ANDROID_CAPS).result;
    if (!bare.ok) expect.fail(`(a) 前提: キーフレーム無しは ok: ${JSON.stringify(bare)}`);
    expect(android.result.planJson).toBe(bare.planJson);

    // (d) 定数不変: (a) の後も変異していない
    expect(REALTIME_PREVIEW_OMIT).toStrictEqual(["overlay.sticker"]);

    // (b) iOS 相当: 1 回で通り、エンベロープが残る
    const ios = previewOf(source, IOS_CAPS);
    if (!ios.result.ok) expect.fail(`(b) ok でない: ${JSON.stringify(ios.result)}`);
    expect(ios.calls).toHaveLength(1);
    expect(ios.calls[0]![2]).toStrictEqual({ omit: ["overlay.sticker"] });
    expect(ios.result.requires).toContain("audio.duck");
    expect(audioSegmentsOf(ios.result.planJson).some((segment) => (segment.duck?.points.length ?? 0) >= 2)).toBe(true);

    // (c) 他の不足あり: 再ビルドせず、audio.duck も一覧に残す
    const other = previewOf(bgmProject({ audioFadeIn: 1, volumeKeyframes: keys }), ANDROID_CAPS);
    expect(other.result).toStrictEqual({ ok: false, reason: "missing-features", missing: ["audio.duck", "audio.fade"] });
    expect(other.calls).toHaveLength(1);
  });
});
