/**
 * Task 3 受け入れテスト(VU レベルメーター)VU-01〜VU-12 と §4 UI testID の静的確認。R3 / S7、凍結対象。
 * 正本: S6 SPEC(t3-audio-s6-spec.md)§3.6・§4・§5.2。期待値は実装を見ずに SPEC の式から独立に計算している。
 *
 * FROZEN RED SUITE: lib/vu-meter.ts が存在しない間は import で全体が失敗する(RED が正)。
 * 実装者はこのファイルを編集しない。基準そのものが誤っていると判断したら SPEC 修正を依頼する。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { VolumeKeyframe } from "../lib/audio-volume-keyframes";
import type { AudioWaveform } from "../lib/audio-waveform";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import {
  createVuBallisticsState,
  dbfsToMeterPercent,
  isVuClipping,
  linearToDbfs,
  sampleProjectVuLevels,
  stepVuBallistics,
  VU_ATTACK_MS,
  VU_CLIP_DBFS,
  VU_IDLE_MS,
  VU_MAX_DBFS,
  VU_MIN_DBFS,
  VU_PEAK_HOLD_MS,
  VU_RELEASE_MS,
  VU_WINDOW_SEC,
} from "../lib/vu-meter";
import type { VuBallisticsState, VuLevel } from "../lib/vu-meter";
import { clip, track } from "./fixtures/interchange";

// lib/vu-meter は getWaveformBars(lib/audio-waveform)を再利用するため、ネイティブ読み込みを差し替える
vi.mock("../modules/native-export", () => ({ default: {} }));

const SILENT: VuLevel = { linear: 0, dbfs: -60, clipping: false };
const HALF_DBFS = -6.020599913279624;

const constant = (peak: number): AudioWaveform => ({ duration: 10, peaks: Array<number>(100).fill(peak) });
/** 100 バケット(0.1s 刻み)。peaks[i] = i / 100 */
const RAMP_WAVE: AudioWaveform = { duration: 10, peaks: Array.from({ length: 100 }, (_, i) => i / 100) };

const media = (id: string, over: Partial<TimelineClip> = {}) => clip(id, { duration: 10, trimEnd: 4, ...over });
const kf = (time: number, volume: number): VolumeKeyframe => ({ time, volume, easing: "linear" });

function sample(tracks: TimelineTrack[], time: number, wave: AudioWaveform | undefined = constant(0.5), windowSec?: number) {
  return sampleProjectVuLevels({
    tracks, time, waveforms: () => wave, ...(windowSec === undefined ? {} : { windowSec }),
  });
}

/** 1 トラック 1 クリップの linear 値 */
function linearOf(over: Partial<TimelineClip>, time: number, wave?: AudioWaveform, windowSec?: number): number {
  return sample([track("audio", [media("a", over)])], time, wave ?? constant(0.5), windowSec).tracks.audio!.linear;
}

const state = (levelDb: number, peakDb = levelDb, peakHeldMs = 0): VuBallisticsState => ({ levelDb, peakDb, peakHeldMs });

describe("vu meter: scale(§3.6)", () => {
  it("定数は SPEC §3.6 の表と一致する", () => {
    expect([
      VU_MIN_DBFS, VU_MAX_DBFS, VU_CLIP_DBFS, VU_PEAK_HOLD_MS, VU_ATTACK_MS, VU_RELEASE_MS, VU_WINDOW_SEC, VU_IDLE_MS,
    ]).toStrictEqual([-60, 0, -0.5, 1200, 15, 300, 0.05, 250]);
  });

  it("VU-01 linearToDbfs: 代表値とクランプ", () => {
    expect(linearToDbfs(1)).toBe(0);
    expect(linearToDbfs(0.5)).toBeCloseTo(HALF_DBFS, 10);
    expect(linearToDbfs(0.1)).toBeCloseTo(-20, 10);
    expect(linearToDbfs(0.001)).toBeCloseTo(-60, 10);
    expect(linearToDbfs(2)).toBe(0);
    expect(linearToDbfs(1e-9)).toBe(-60);
    for (const bad of [0, -0, -1, Number.NaN, Infinity, -Infinity]) expect(linearToDbfs(bad), String(bad)).toBe(-60);
  });

  it("VU-02 dbfsToMeterPercent: 3 区間の代表点・クランプ・単調性", () => {
    for (const [db, percent] of [[-60, 0], [-42, 15], [-24, 30], [-15, 52.5], [-6, 75], [-3, 87.5], [0, 100]] as const) {
      expect(dbfsToMeterPercent(db), String(db)).toBeCloseTo(percent, 10);
    }
    expect(dbfsToMeterPercent(-70)).toBe(0);
    expect(dbfsToMeterPercent(-Infinity)).toBe(0);
    expect(dbfsToMeterPercent(5)).toBe(100);
    expect(dbfsToMeterPercent(Infinity)).toBe(100);
    expect(dbfsToMeterPercent(Number.NaN)).toBe(0);
    let previous = dbfsToMeterPercent(-70);
    for (let i = -139; i <= 10; i++) {
      const next = dbfsToMeterPercent(i / 2);
      expect(next, String(i / 2)).toBeGreaterThanOrEqual(previous);
      previous = next;
    }
  });

  it("VU-03 isVuClipping: しきい値 −0.5 dBFS", () => {
    expect(isVuClipping(-0.5)).toBe(true);
    expect(isVuClipping(-0.51)).toBe(false);
    expect(isVuClipping(0)).toBe(true);
    expect(isVuClipping(-60)).toBe(false);
    expect(isVuClipping(linearToDbfs(0.9441))).toBe(true);
    expect(isVuClipping(linearToDbfs(0.94))).toBe(false);
  });
});

describe("vu meter: ballistics(§3.6)", () => {
  it("VU-04 ballistics: アタック", () => {
    const initial = createVuBallisticsState();
    expect(initial).toStrictEqual(state(-60));
    Object.freeze(initial);
    const next = stepVuBallistics(initial, 0, 15);
    expect(next.levelDb).toBeCloseTo(-60 * Math.exp(-1), 10);
    expect(next.levelDb).toBeCloseTo(-22.073, 3);
    expect(next.peakDb).toBe(0);
    expect(next.peakHeldMs).toBe(0);
    expect(next).not.toBe(initial);
    expect(initial).toStrictEqual(state(-60));
    expect(stepVuBallistics(initial, 0, 0).levelDb).toBe(-60);
    expect(createVuBallisticsState()).not.toBe(createVuBallisticsState());
  });

  it("VU-05 ballistics: リリースはアタックより遅く、収束で吸着", () => {
    const released = stepVuBallistics(Object.freeze(state(0)), -60, 300);
    expect(released.levelDb).toBeCloseTo(-60 * (1 - Math.exp(-1)), 10);
    expect(released.levelDb).toBeCloseTo(-37.927, 3);

    const up = stepVuBallistics(state(-60), 0, 15).levelDb - -60;
    const down = 0 - stepVuBallistics(state(0), -60, 15).levelDb;
    expect(down).toBeCloseTo(60 * (1 - Math.exp(-15 / 300)), 10);
    expect(up).toBeGreaterThan(down);

    expect(stepVuBallistics(state(0), -60, 1e7).levelDb).toBe(-60);
    expect(stepVuBallistics(state(-60), 0, 1e7).levelDb).toBe(0);
    // 残差 < 0.01 で吸着(60·e^-9 ≈ 0.0074)、それより大きければ吸着しない
    expect(stepVuBallistics(state(0), -60, 2700).levelDb).toBe(-60);
    expect(stepVuBallistics(state(0), -60, 2500).levelDb).toBeCloseTo(-60 + 60 * Math.exp(-2500 / 300), 10);
    expect(stepVuBallistics(state(-60), 0, 135).levelDb).toBe(0);
    expect(stepVuBallistics(state(-60), 0, 125).levelDb).toBeCloseTo(-60 * Math.exp(-125 / 15), 10);
  });

  it("VU-06 ballistics: ピークホールド 1200ms", () => {
    const rose = stepVuBallistics(createVuBallisticsState(), -6, 15);
    expect(rose.peakDb).toBe(-6);
    expect(rose.peakHeldMs).toBe(0);

    const held = stepVuBallistics(rose, -60, 1199);
    expect(held.peakDb).toBe(-6);
    expect(held.peakHeldMs).toBe(1199);
    const dropped = stepVuBallistics(held, -60, 1);
    expect(dropped.peakDb).toBe(dropped.levelDb);
    expect(dropped.peakDb).toBeLessThan(-6);
    expect(dropped.peakHeldMs).toBe(0);

    let current = rose;
    for (let i = 0; i < 11; i++) current = stepVuBallistics(current, -60, 100);
    expect(current.peakDb).toBe(-6);
    expect(current.peakHeldMs).toBe(1100);
    expect(stepVuBallistics(current, -60, 100).peakHeldMs).toBe(0);

    // target がピーク以上なら更新してホールドをリセット
    expect(stepVuBallistics(held, -6, 100)).toMatchObject({ peakDb: -6, peakHeldMs: 0 });
    expect(stepVuBallistics(held, -3, 100)).toMatchObject({ peakDb: -3, peakHeldMs: 0 });

    // クリップ表示はホールド中 true
    const clipped = stepVuBallistics(createVuBallisticsState(), -0.2, 15);
    const later = stepVuBallistics(clipped, -60, 600);
    expect(later.levelDb).toBeLessThan(-0.5);
    expect(isVuClipping(later.peakDb)).toBe(true);
    expect(isVuClipping(stepVuBallistics(later, -60, 600).peakDb)).toBe(false);
  });

  it("VU-07 ballistics: 不正入力の正規化", () => {
    const from = state(-20);
    const toFloor = stepVuBallistics(from, -60, 300);
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      expect(stepVuBallistics(from, bad, 300), String(bad)).toStrictEqual(toFloor);
    }
    expect(stepVuBallistics(from, -100, 300)).toStrictEqual(toFloor);
    expect(stepVuBallistics(from, 5, 300)).toStrictEqual(stepVuBallistics(from, 0, 300));

    const held = state(-20, -10, 500);
    for (const dt of [-100, Number.NaN, Infinity, -Infinity]) {
      expect(stepVuBallistics(held, -40, dt), String(dt)).toStrictEqual(held);
    }
    for (const target of [-1000, -60, -30, 0, 1000, Number.NaN]) {
      for (const dt of [-1, 0, 15, 300, 1e9, Number.NaN]) {
        const next = stepVuBallistics(state(-30, -10, 1100), target, dt);
        for (const value of [next.levelDb, next.peakDb]) {
          expect(value >= -60 && value <= 0, `${target}, ${dt}: ${value}`).toBe(true);
        }
      }
    }
  });
});

describe("vu meter: sampling(§3.6)", () => {
  it("VU-08 sample: 単一トラックの基本", () => {
    const tracks = [track("audio", [media("a", { timelineOffset: 1 })])];
    const levels = sample(tracks, 2);
    for (const level of [levels.tracks.audio!, levels.master]) {
      expect(level.linear).toBe(0.5);
      expect(level.dbfs).toBeCloseTo(HALF_DBFS, 10);
      expect(level.clipping).toBe(false);
    }
    expect(sample(tracks, 1).master.linear, "start は含む").toBe(0.5);
    for (const time of [0, 0.999, 5, 100, -1, Number.NaN, Infinity, -Infinity]) {
      expect(sample(tracks, time), String(time)).toStrictEqual({ master: SILENT, tracks: { audio: SILENT } });
    }
    const unloaded = sampleProjectVuLevels({ tracks, time: 2, waveforms: () => undefined });
    expect(unloaded).toStrictEqual({ master: SILENT, tracks: { audio: SILENT } });
    expect(sample([], 0)).toStrictEqual({ master: SILENT, tracks: {} });

    // 波形はクリップの URI で引く
    const asked: string[] = [];
    sampleProjectVuLevels({ tracks, time: 2, waveforms: (uri) => { asked.push(uri); return constant(0.5); } });
    expect(asked).toContain("file:///a");
  });

  it("VU-09 sample: ミュート・ソロ・トラック音量", () => {
    const a = (over: Partial<TimelineTrack> = {}) => track("audio", [media("a")], over);
    const b = (over: Partial<TimelineTrack> = {}) => track("bgm", [media("b")], over);

    for (const off of [{ isMuted: true }, { isHidden: true }]) {
      const levels = sample([a(off), b()], 1);
      expect(levels.tracks.audio).toStrictEqual(SILENT);
      expect(levels.master.linear).toBe(0.5);
    }
    const solo = sample([a(), b({ isSolo: true })], 1);
    expect(solo.tracks.audio).toStrictEqual(SILENT);
    expect(solo.tracks.bgm!.linear).toBe(0.5);
    expect(solo.master.linear).toBe(0.5);

    const videoSolo = sample([track("video", [media("v")], { isSolo: true }), a(), b()], 1);
    expect(videoSolo).toStrictEqual({ master: SILENT, tracks: { audio: SILENT, bgm: SILENT } });

    // ミュートされた solo トラックは solo 判定に数えない
    expect(sample([a(), b({ isSolo: true, isMuted: true })], 1).master.linear).toBe(0.5);

    expect(sample([a({ volume: 0.5 })], 1).tracks.audio!.linear).toBe(0.25);
    expect(sample([a({ volume: 0.5 })], 1).master.linear).toBe(0.25);
    expect(sample([a({ volume: -1 })], 1).master.linear).toBe(0);
    expect(sample([a({ volume: Number.NaN })], 1).master.linear).toBe(0.5);
    expect(linearOf({ volume: 0.5 }, 1)).toBe(0.25);
    expect(linearOf({ volume: -1 }, 1)).toBe(0);
    expect(linearOf({ volume: Number.NaN }, 1)).toBe(0.5);
  });

  it("VU-10 sample: 音量キーフレームとフェードの反映", () => {
    const volumeKeyframes = [kf(0, 1), kf(2, 0)];
    expect(linearOf({ volumeKeyframes }, 1)).toBeCloseTo(0.25, 12);
    expect(linearOf({ audioFadeIn: 2 }, 1)).toBeCloseTo(0.25, 12);
    expect(linearOf({ volumeKeyframes, audioFadeIn: 2 }, 1)).toBeCloseTo(0.125, 12);
    expect(linearOf({ audioFadeOut: 2 }, 3)).toBeCloseTo(0.25, 12);
    expect(linearOf({ volumeKeyframes, timelineOffset: 3 }, 4)).toBeCloseTo(0.25, 12);
    expect(linearOf({ volumeKeyframes: [kf(0, 2)] }, 1)).toBeCloseTo(1, 12);
    expect(linearOf({ volumeKeyframes: "junk" as never }, 1)).toBe(0.5);
  });

  it("VU-11 sample: マスター合算とクリッピング検出", () => {
    const two = (peak: number) => sample(
      [track("video", [media("v")]), track("audio", [media("a")]), track("bgm", [media("b")])], 1, constant(peak),
    );
    const half = two(0.5);
    expect(half.master).toStrictEqual({ linear: 1, dbfs: 0, clipping: true });
    expect(half.tracks.audio!.clipping).toBe(false);
    expect(half.tracks.bgm!.clipping).toBe(false);
    expect(Object.keys(half.tracks).sort()).toStrictEqual(["audio", "bgm"]);

    const under = two(0.47);
    expect(under.master.linear).toBeCloseTo(0.94, 12);
    expect(under.master.clipping).toBe(false);

    const over = two(0.8);
    expect(over.master.linear).toBeCloseTo(1.6, 12);
    expect(over.master.dbfs).toBe(0);
    expect(over.master.clipping).toBe(true);

    // 同一トラックの重なりも線形和
    const stacked = sample([track("audio", [media("a"), media("b")])], 1, constant(0.25));
    expect(stacked.tracks.audio!.linear).toBe(0.5);
    expect(stacked.master.linear).toBe(0.5);
  });

  it("VU-12 sample: ソース時刻対応と耐性", () => {
    // 窓はバケット境界を避けて選ぶ(期待値は getWaveformBars の定義: floor(a·10) 〜 ceil(b·10) の最大)
    // 等速 speed 2: src = 1.02 + 1·2 = 3.02、窓 [3.02, 3.12] → peaks[31]
    expect(linearOf({ trimStart: 1.02, trimEnd: 9, speed: 2 }, 1, RAMP_WAVE)).toBe(0.31);
    // trimEnd でクランプ: [3.02, 3.05] → peaks[30]
    expect(linearOf({ trimStart: 1.02, trimEnd: 3.05, speed: 2 }, 1, RAMP_WAVE)).toBe(0.3);
    // 逆再生: src = 8.98 − 1·2 = 6.98、窓 [6.88, 6.98] → peaks[69]
    expect(linearOf({ trimStart: 1, trimEnd: 8.98, speed: 2, isReversed: true }, 1, RAMP_WAVE)).toBe(0.69);
    // 逆再生の trimStart クランプ: src = 3.04、窓 [3.02, 3.04] → peaks[30]
    expect(linearOf({ trimStart: 3.02, trimEnd: 5.04, speed: 2, isReversed: true }, 1, RAMP_WAVE)).toBe(0.3);
    // windowSec: 既定 0.05 は [1.02, 1.07]、0.5 は [1.02, 1.52]
    expect(linearOf({ trimStart: 0.02, trimEnd: 9 }, 1, RAMP_WAVE)).toBe(0.1);
    expect(linearOf({ trimStart: 0.02, trimEnd: 9 }, 1, RAMP_WAVE, 0.5)).toBe(0.15);

    const speedRamp = { preset: "custom" as const, points: [{ position: 0, speed: 0.5 }, { position: 1, speed: 2 }] };
    expect(linearOf({ speedRamp }, 1)).toBe(0.5);

    // 壊れたタイミング値
    expect(linearOf({ trimStart: Number.NaN, trimEnd: Number.NaN }, 0)).toBe(0);
    expect(linearOf({ trimStart: 5, trimEnd: 1 }, 0)).toBe(0);
    expect(linearOf({ timelineOffset: Number.NaN }, 1)).toBe(0.5);
    expect(linearOf({ timelineOffset: -5 }, 1)).toBe(0.5);
    expect(linearOf({ speed: Number.NaN }, 1)).toBe(0.5);
    expect(linearOf({ speed: 0 }, 1)).toBe(0.5);
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      for (const over of [{ trimStart: bad }, { trimEnd: bad }, { timelineOffset: bad }, { speed: bad }]) {
        expect(Number.isFinite(linearOf(over, 1)), JSON.stringify(over)).toBe(true);
      }
    }

    // 複合クリップは寄与 0
    const compound = media("c", { sourceUri: "", compound: { label: "複合", clips: [media("inner")] } });
    expect(sample([track("audio", [compound])], 1)).toStrictEqual({ master: SILENT, tracks: { audio: SILENT } });
  });
});

describe("§4 UI コントラクト: testID の静的確認", () => {
  const read = (path: string): string => {
    const full = join(process.cwd(), path);
    return existsSync(full) ? readFileSync(full, "utf8") : "";
  };
  const literal = (source: string, id: string) => new RegExp(`["'\`]${id}["'\`]`).test(source);

  it("AudioMixerPanel に vu-meter-master と vu-meter-track-<id> がある", () => {
    const mixer = read("components/editor/audio-panels.tsx");
    expect(literal(mixer, "vu-meter-master")).toBe(true);
    expect(mixer).toContain("vu-meter-track-");
  });

  it("VuMeterBar が fill / peak / clip / value の子 testID を持つ", () => {
    const meter = read("components/editor/vu-meter.tsx");
    for (const suffix of ["fill", "peak", "clip", "value"]) expect(meter, suffix).toContain(`}-${suffix}`);
  });

  it.each([
    "vol-envelope", "vol-envelope-preview", "vol-kf-value", "vol-kf-count", "vol-kf-add", "vol-kf-dec", "vol-kf-inc",
    "vol-kf-remove", "vol-kf-clear",
  ])("VolumeEnvelopeControls に %s がある", (id) => {
    expect(literal(read("components/editor/audio-tools-panel.tsx"), id)).toBe(true);
  });

  it.each(["linear", "ease-in", "ease-out", "ease-in-out"])("vol-kf-ease-%s がある", (easing) => {
    const source = read("components/editor/audio-tools-panel.tsx");
    const templated = source.includes("vol-kf-ease-${") && literal(source, easing);
    expect(literal(source, `vol-kf-ease-${easing}`) || templated).toBe(true);
  });
});
