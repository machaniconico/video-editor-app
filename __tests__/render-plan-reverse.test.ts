/// <reference types="vite/client" />
/**
 * 逆再生書き出し(renderReverse)R3 受け入れテスト(凍結対象): builder の逆再生解決・要求の発見・omit・wire 出力。
 * 正本は SPEC `.omc/plans/render-plan-v2-reverse-spec.md` §3・§4・§5・§9.1 のファイル A(RV-B-01〜27)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 本番モジュール lib/render-plan/reverse.ts が無い間は、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * RV-B-04 / 14 / 20 / 21 / 24 / 25 の一部は「逆再生を読まない経路」の不変を確かめる PIN で、実装前から通ってよい。
 */
import { describe, expect, it, vi } from "vitest";
import type { ExportSettings } from "../lib/export-service";
import { migrateProject } from "../lib/project/migrate";
import type { ProjectDocV2 } from "../lib/project/schema";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, heldSourceUs, PlanError, transitionPrior } from "../lib/render-plan";
import { compileBaselinePlan } from "../lib/engine/baseline-plan";

// ---------------------------------------------------------------------------
// SPEC §3.2 / §5.6 の公開型(型の witness)
// ---------------------------------------------------------------------------

interface ReverseRequest {
  uri: string;
  inUs: number;
  outUs: number;
}
type ReverseResolver = (request: ReverseRequest) => string | undefined;

interface ReverseModule {
  REVERSE_FEATURE: string;
  REVERSE_MAX_WINDOW_US: number;
  REVERSE_MAX_SOURCE_US: number;
  reverseLimitExceeded: (request: ReverseRequest) => boolean;
  omitReverse: (omit?: readonly string[] | "v2") => readonly string[] | "v2";
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/render-plan/reverse.ts";
const reverseModules = import.meta.glob<Partial<ReverseModule>>("../lib/render-plan/reverse.ts", { eager: true });
const FUNCTIONS = ["reverseLimitExceeded", "omitReverse"] as const;
const CONSTANTS = ["REVERSE_FEATURE", "REVERSE_MAX_WINDOW_US", "REVERSE_MAX_SOURCE_US"] as const;

function loadReverse(): ReverseModule {
  const mod = reverseModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/render-plan/reverse.ts がありません").toBeDefined();
  const index = renderPlanIndex as unknown as Record<string, unknown>;
  for (const name of FUNCTIONS) {
    expect(typeof mod?.[name], `reverse.ts は関数 ${name} を export すること`).toBe("function");
    expect(index[name], `lib/render-plan/index.ts は ${name} を再 export すること`).toBe(mod?.[name]);
  }
  for (const name of CONSTANTS) {
    expect(typeof mod?.[name], `reverse.ts は定数 ${name} を export すること`).not.toBe("undefined");
    expect(index[name], `lib/render-plan/index.ts は ${name} を再 export すること`).toBe(mod?.[name]);
  }
  return mod as ReverseModule;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ(SPEC §9)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";

const SRC = "file:///clock.mp4";
const SRC2 = "file:///other.mp4";
const V1 = "file:///cache/export_1.mp4";
const V2 = "file:///cache/export_2.mp4";

const base = (o: Obj = {}): Obj => ({
  id: "p1",
  title: "t",
  videoUri: "file:///a.mp4",
  thumbnailUri: null,
  duration: 10,
  createdAt: T0,
  updatedAt: T0,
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
  sourceUri: SRC,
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

const atrack = (id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id,
  type: "audio",
  label: id,
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#111",
  ...o,
});

const btrack = (id: string, clips: Obj[], o: Obj = {}): Obj => ({ ...atrack(id, clips), type: "bgm", ...o });

const kf = (time: number, value: number, easing: unknown, property = "opacity"): Obj => ({
  id: "kf_" + property + "_" + time,
  time,
  property,
  value,
  easing,
});

/** SPEC §9: トリム [2, 6) の逆再生クリップ */
const REV: Obj = clip("c1", { sourceUri: SRC, duration: 10, trimStart: 2, trimEnd: 6, timelineOffset: 0, speed: 1, volume: 1, isReversed: true });
const REQ: ReverseRequest = { uri: SRC, inUs: 2_000_000, outUs: 6_000_000 };
const SEVEN = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "time.freeze", "trans.fade"];
const ZERO_ADJ = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

/** 映像トラック 1 本のプロジェクト */
const proj = (clips: Obj[], extra: Obj = {}): Obj => base({ tracks: [vtrack(clips)], ...extra });

/** 全クリップ(とルート)から isReversed を消した複製。順再生の対照 */
function FWD<V>(project: V): V {
  const copy = structuredClone(project) as Record<string, unknown>;
  delete copy.isReversed;
  for (const track of (copy.tracks as Obj[] | undefined) ?? []) {
    for (const entry of (track.clips as Obj[] | undefined) ?? []) delete entry.isReversed;
  }
  return copy as V;
}

type Options = { omit?: readonly string[] | "v2"; derived?: ReverseResolver };
const build = (raw: Obj, options?: Options): any => buildRenderPlan(raw as unknown as RawProject, S, options as never);
const segmentsOf = (plan: any): any[] => plan.videoLayers[0].segments;
const segmentOf = (plan: any, clipId: string): any => segmentsOf(plan).find((s) => s.clipId === clipId);
const json = (raw: Obj, options?: Options): string => JSON.stringify(build(raw, options));
const always =
  (uri: string): ReverseResolver =>
  () =>
    uri;
const byUri =
  (map: Record<string, string>): ReverseResolver =>
  (request) =>
    map[request.uri];

/** build が投げた例外を返す(投げなければテスト失敗) */
function thrown(run: () => unknown): any {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw but build returned a plan");
}

function expectDerivedMissing(run: () => unknown, missing: ReverseRequest[]): void {
  const error = thrown(run);
  expect(error).toBeInstanceOf(PlanError);
  expect(error.code).toBe("DERIVED_MISSING");
  expect(error.message).toBe("DERIVED_MISSING");
  expect(error.name).toBe("PlanError");
  expect(error.missing).toStrictEqual(missing);
}

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

const spyFor = (uri: string) => vi.fn<ReverseResolver>(() => uri);

// ---------------------------------------------------------------------------
// builder の基本(RV-B-01〜10)
// ---------------------------------------------------------------------------

describe("builder: 逆再生セグメントの解決 (RV-B-01〜10)", () => {
  it("RV-B-01 代表: 通常セグメントの wire・version 1・requires 無し", () => {
    const plan = build(proj([REV]), { derived: always(V1) });
    expect(JSON.stringify(segmentsOf(plan)[0])).toBe(
      '{"clipId":"c1","uri":"file:///cache/export_1.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain"}',
    );
    expect(plan.version).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(plan, "requires")).toBe(false);
    expect(Object.keys(plan)).toStrictEqual(["version", "output", "videoLayers", "audioLayers", "texts"]);
    expect(plan.output.durationSec).toBe(4);
  });

  it("RV-B-02 要求の形: derived は 1 回だけ、REQ と厳密一致、キー順 uri / inUs / outUs", () => {
    const derived = spyFor(V1);
    build(proj([REV]), { derived });
    expect(derived).toHaveBeenCalledTimes(1);
    const arg = derived.mock.calls[0][0];
    expect(arg).toStrictEqual(REQ);
    expect(Object.keys(arg)).toStrictEqual(["uri", "inUs", "outUs"]);
  });

  it("RV-B-03 窓のクランプ: (trimStart, trimEnd, duration) → (inUs, outUs)", () => {
    const rows: [string, number | undefined, number | undefined, number, number, number][] = [
      ["trimStart −1", -1, 6, 10, 0, 6_000_000],
      ["trimStart NaN", Number.NaN, 6, 10, 0, 6_000_000],
      ["trimEnd が duration 超え", 2, 12, 10, 2_000_000, 10_000_000],
      ["trimEnd NaN", 2, Number.NaN, 10, 2_000_000, 10_000_000],
      ["trimEnd undefined", 2, undefined, 10, 2_000_000, 10_000_000],
      ["µs 丸め", 0.5166, 2.4833, 3, 516_600, 2_483_300],
      ["1 µs の窓", 1, 1.0000006, 3, 1_000_000, 1_000_001],
    ];
    for (const [label, trimStart, trimEnd, duration, inUs, outUs] of rows) {
      const project = proj([clip("c1", { duration, trimStart, trimEnd, isReversed: true })]);
      const derived = spyFor(V1);
      const plan = build(project, { derived });
      expect(derived, label).toHaveBeenCalledTimes(1);
      expect(derived.mock.calls[0][0], label).toStrictEqual({ uri: SRC, inUs, outUs });
      const forward = build(FWD(project));
      expect(segmentsOf(plan)[0].start, label).toBe(segmentsOf(forward)[0].start);
      expect(segmentsOf(plan)[0].end, label).toBe(segmentsOf(forward)[0].end);
      expect(segmentsOf(plan)[0].uri, label).toBe(V1);
      expect(segmentsOf(plan)[0].sourceIn, label).toBe(0);
      if (label === "µs 丸め") expect(segmentsOf(plan)[0].sourceOut).toBe(1.9667);
    }
  });

  it("RV-B-04 有効なのは true だけ: false / undefined / null / 1 / 'true' / {} は順再生のまま", () => {
    for (const value of [false, undefined, null, 1, "true", {}]) {
      const project = proj([clip("c1", { trimStart: 2, trimEnd: 6, isReversed: value })]);
      const derived = spyFor(V1);
      expect(json(project, { derived }), String(JSON.stringify(value))).toBe(json(FWD(project)));
      expect(derived).not.toHaveBeenCalled();
      expect(() => build(project), String(JSON.stringify(value))).not.toThrow();
    }
  });

  it("RV-B-05 解決器なし: PlanError(DERIVED_MISSING) と missing", () => {
    expectDerivedMissing(() => buildRenderPlan(proj([REV]) as unknown as RawProject, S), [REQ]);
  });

  it("RV-B-06 採用できない戻り値は未解決として扱う", () => {
    for (const value of [undefined, null, "", "   ", 5, {}]) {
      expectDerivedMissing(() => build(proj([REV]), { derived: (() => value) as unknown as ReverseResolver }), [REQ]);
    }
  });

  it("RV-B-07 重複排除と初出順", () => {
    const c1 = clip("c1", { sourceUri: SRC, trimStart: 2, trimEnd: 6, timelineOffset: 0, isReversed: true });
    const c2 = clip("c2", { sourceUri: SRC2, duration: 1, trimStart: 0, trimEnd: 1, timelineOffset: 4, isReversed: true });
    const c3 = clip("c3", { sourceUri: SRC, trimStart: 2, trimEnd: 6, timelineOffset: 5, isReversed: true });
    const project = proj([c3, c2, c1]);
    const second: ReverseRequest = { uri: SRC2, inUs: 0, outUs: 1_000_000 };

    const derived = vi.fn<ReverseResolver>((request) => (request.uri === SRC ? V1 : V2));
    const plan = build(project, { derived });
    expect(derived).toHaveBeenCalledTimes(2);
    expect(derived.mock.calls[0][0]).toStrictEqual(REQ);
    expect(derived.mock.calls[1][0]).toStrictEqual(second);
    expect(segmentOf(plan, "c1").uri).toBe(V1);
    expect(segmentOf(plan, "c2").uri).toBe(V2);
    expect(segmentOf(plan, "c3").uri).toBe(V1);

    expectDerivedMissing(() => build(project), [REQ, second]);
    expectDerivedMissing(() => build(project, { derived: byUri({ [SRC]: V1 }) }), [second]);
  });

  it("RV-B-08 重なり: start が後ろへ押され sourceIn が進み、覆われたクリップは要求を出さない", () => {
    const a = clip("a", { sourceUri: SRC2, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0 });
    const b = clip("b", { sourceUri: SRC, duration: 10, trimStart: 0, trimEnd: 4, timelineOffset: 2, isReversed: true });
    const derived = spyFor(V1);
    const plan = build(proj([a, b]), { derived });
    const seg = segmentOf(plan, "b");
    expect(seg).toMatchObject({ uri: V1, start: 4, end: 6, sourceIn: 2, sourceOut: 4 });
    expect(derived).toHaveBeenCalledTimes(1);
    expect(derived.mock.calls[0][0]).toStrictEqual({ uri: SRC, inUs: 0, outUs: 4_000_000 });

    const hidden = clip("hidden", { sourceUri: "file:///hidden.mp4", duration: 10, trimStart: 0, trimEnd: 2, timelineOffset: 1, isReversed: true });
    const derived2 = spyFor(V1);
    build(proj([a, hidden, b]), { derived: derived2 });
    expect(derived2).toHaveBeenCalledTimes(1);
    expectDerivedMissing(() => build(proj([a, hidden, b])), [{ uri: SRC, inUs: 0, outUs: 4_000_000 }]);
  });

  it("RV-B-09 速度 2: end 2・sourceOut 4・speed 2、要求は不変", () => {
    const derived = spyFor(V1);
    const plan = build(proj([{ ...REV, speed: 2 }]), { derived });
    expect(segmentsOf(plan)[0]).toMatchObject({ uri: V1, start: 0, end: 2, sourceIn: 0, sourceOut: 4, speed: 2 });
    expect(derived.mock.calls[0][0]).toStrictEqual(REQ);
  });

  it("RV-B-10 timelineOffset の正規化: −3 / NaN / null は start 0・sourceIn 0", () => {
    for (const offset of [-3, Number.NaN, null]) {
      const plan = build(proj([{ ...REV, timelineOffset: offset }]), { derived: always(V1) });
      expect(segmentsOf(plan)[0].start, String(offset)).toBe(0);
      expect(segmentsOf(plan)[0].sourceIn, String(offset)).toBe(0);
      expect(segmentsOf(plan)[0].uri, String(offset)).toBe(V1);
    }
  });
});

// ---------------------------------------------------------------------------
// 周辺レイヤーと音声(RV-B-11〜14)
// ---------------------------------------------------------------------------

describe("builder: 音声と周辺レイヤー (RV-B-11〜14)", () => {
  const TEXT = {
    id: "t1", text: "A", fontSize: 24, color: "#fff", position: "center", bold: false, italic: false,
    x: 25, y: 50, rotation: 0, startTime: 1, endTime: 3,
  };

  it("RV-B-11 タイムラインの独立: output / texts / clip 以外の音声レイヤーは順再生と厳密一致", () => {
    const second = clip("c2", { sourceUri: SRC2, duration: 3, trimStart: 0, trimEnd: 3, timelineOffset: 4 });
    const music = atrack("a1", [clip("m1", { sourceUri: "file:///music.mp3", duration: 5, trimStart: 0, trimEnd: 5, timelineOffset: 0 })]);
    const project = base({
      tracks: [vtrack([REV, second]), music],
      textOverlays: [TEXT],
      voiceOvers: [{ uri: "file:///vo.m4a", startTime: 1, duration: 2, volume: 0.8 }],
      bgmTrack: { id: "song", title: "Music", category: "Test", uri: "file:///song.mp3", duration: 15, volume: 0.4 },
    });
    const plan = build(project, { derived: always(V1) });
    const forward = build(FWD(project));
    expect(plan.output).toStrictEqual(forward.output);
    expect(plan.texts).toStrictEqual(forward.texts);
    expect(plan.texts.length).toBe(1);
    expect(plan.audioLayers.filter((l: any) => l.kind !== "clip")).toStrictEqual(forward.audioLayers.filter((l: any) => l.kind !== "clip"));
    expect(plan.audioLayers.filter((l: any) => l.kind !== "clip").length).toBeGreaterThanOrEqual(3);
    const pick = (p: any) => segmentsOf(p).map((s) => [s.clipId, s.start, s.end, s.speed]);
    expect(pick(plan)).toStrictEqual(pick(forward));
    expect(segmentOf(plan, "c1").uri).toBe(V1);
    expect(segmentOf(plan, "c2").uri).toBe(SRC2);
  });

  it("RV-B-12 clip 音声は V を指す", () => {
    const plan = build(proj([REV]), { derived: always(V1) });
    const layer = plan.audioLayers[0];
    expect(layer.kind).toBe("clip");
    expect(layer.segments).toStrictEqual([
      { uri: V1, start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true },
    ]);
  });

  it("RV-B-13 リンク音声: ゲインは元 uri で解決し、別レイヤーには出ない", () => {
    const linked = (o: Obj = {}) =>
      atrack("a1", [clip("la", { sourceUri: SRC, duration: 10, trimStart: 0, trimEnd: 10, volume: 0.5 })], { volume: 0.8, ...o });
    const project = base({ tracks: [vtrack([REV]), linked()] });
    const plan = build(project, { derived: always(V1) });
    const forward = build(FWD(project));
    expect(plan.audioLayers.map((l: any) => l.kind)).toStrictEqual(["clip"]);
    expect(plan.audioLayers[0].segments).toHaveLength(1);
    expect(plan.audioLayers[0].segments[0].uri).toBe(V1);
    expect(plan.audioLayers[0].segments[0].gain).toBe(forward.audioLayers[0].segments[0].gain);
    expect(plan.audioLayers[0].segments[0].gain).toBeCloseTo(0.4, 12);

    const muted = build(base({ tracks: [vtrack([REV]), linked({ isMuted: true })] }), { derived: always(V1) });
    expect(muted.audioLayers.filter((l: any) => l.kind === "clip")).toHaveLength(0);

    const plain = clip("c2", { sourceUri: SRC, duration: 10, trimStart: 0, trimEnd: 2, timelineOffset: 4 });
    const mixed = build(base({ tracks: [vtrack([REV, plain]), linked()] }), { derived: always(V1) });
    const segments = mixed.audioLayers.find((l: any) => l.kind === "clip").segments;
    expect(segments).toHaveLength(2);
    expect(segments[0].uri).toBe(V1);
    expect(segments[1].uri).toBe(SRC);
    expect(segments[0].gain).toBeCloseTo(0.4, 12);
    expect(segments[1].gain).toBeCloseTo(0.4, 12);
  });

  it("RV-B-14 U3: 映像トラック以外・非表示・2 本目・tracks 無しでは isReversed を読まない", () => {
    const fwdVideo = () => clip("c1", { sourceUri: SRC2, duration: 4, trimStart: 0, trimEnd: 4 });
    const cases: [string, (reversed: boolean) => Obj][] = [
      ["音声トラックのクリップ", (r) =>
        base({ tracks: [vtrack([fwdVideo()]), atrack("a1", [clip("a", { sourceUri: "file:///a1.mp3", duration: 4, trimEnd: 4, ...(r ? { isReversed: true } : {}) })])] })],
      ["BGM トラックのクリップ", (r) =>
        base({ tracks: [vtrack([fwdVideo()]), btrack("b1", [clip("b", { sourceUri: "file:///b1.mp3", duration: 4, trimEnd: 4, ...(r ? { isReversed: true } : {}) })])] })],
      ["非表示の映像トラックのクリップ", (r) =>
        base({ tracks: [vtrack([clip("h", { sourceUri: SRC, trimStart: 2, trimEnd: 6, ...(r ? { isReversed: true } : {}) })], { id: "vh", isHidden: true }), vtrack([fwdVideo()], { id: "v2" })] })],
      ["2 本目の映像トラックのクリップ", (r) =>
        base({ tracks: [vtrack([fwdVideo()]), vtrack([clip("x", { sourceUri: SRC, trimStart: 2, trimEnd: 6, ...(r ? { isReversed: true } : {}) })], { id: "v2" })] })],
      ["tracks 無しの旧ルート", (r) =>
        base({ tracks: [], videoUri: SRC, duration: 10, trimStart: 2, trimEnd: 6, ...(r ? { isReversed: true } : {}) })],
    ];
    for (const [label, make] of cases) {
      const derived = spyFor(V1);
      const omit = label === "2 本目の映像トラックのクリップ" ? ["layer.multi"] : undefined;
      expect(json(make(true), { derived, omit }), label).toBe(json(make(false), { omit }));
      expect(derived, label).not.toHaveBeenCalled();
      expect(() => build(make(true), { omit }), label).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// omit・機能の共存(RV-B-15〜18)
// ---------------------------------------------------------------------------

describe("builder: omit と既存 7 機能 (RV-B-15〜18)", () => {
  it("RV-B-15 omit: time.reverse と v2 は逆再生を落とし、未知の名前は落とさない", () => {
    const project = proj([REV]);
    const forward = json(FWD(project));
    for (const omit of [["time.reverse"], "v2"] as const) {
      const derived = spyFor(V1);
      expect(json(project, { omit, derived }), JSON.stringify(omit)).toBe(forward);
      expect(derived, JSON.stringify(omit)).not.toHaveBeenCalled();
    }
    const frozen = proj([{ ...REV, freezeFrameAt: 0.5 }]);
    const kept = build(frozen, { omit: ["time.reverse"] });
    expect(kept.requires).toStrictEqual(["time.freeze"]);
    expect(segmentsOf(kept)[0].uri).toBe(SRC);
    expectDerivedMissing(() => build(project, { omit: ["time.reversed"] }), [REQ]);
    expectDerivedMissing(() => build(project, { omit: ["time.freeze"] }), [REQ]);
  });

  it("RV-B-16 freeze: wire は順再生と同じ at = offset + freezeFrameAt、V を指す", () => {
    const plan = build(proj([{ ...REV, freezeFrameAt: 1.5, timelineOffset: 2 }]), { derived: always(V1) });
    const seg = segmentsOf(plan)[0];
    expect(seg.freeze).toStrictEqual({ at: 3.5 });
    expect(plan.requires).toStrictEqual(["time.freeze"]);
    expect(plan.version).toBe(2);
    expect(seg.uri).toBe(V1);
    expect(seg.sourceIn).toBe(0);
    expect(seg.sourceOut).toBe(4);
    expect(Object.keys(seg)).toStrictEqual(["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit", "freeze"]);
  });

  it("RV-B-17 7 機能との共存: 逆再生は uri / sourceIn / sourceOut だけを置き換える", () => {
    const stacked = {
      ...REV,
      crop: { top: 10, right: 0, bottom: 0, left: 0 },
      isFlippedH: true,
      keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")],
      freezeFrameAt: 0.5,
      transition: { type: "fade", duration: 0.5 },
    };
    const project = proj([stacked], { colorAdjustments: { ...ZERO_ADJ, saturation: -100 } });
    const plan = build(project, { derived: always(V1) });
    const forward = build(FWD(project));
    expect(plan.requires).toStrictEqual(SEVEN);
    expect(forward.requires).toStrictEqual(SEVEN);
    const seg = segmentsOf(plan)[0];
    expect(seg).toStrictEqual({ ...segmentsOf(forward)[0], uri: V1, sourceIn: 0, sourceOut: 4 });
    const KEYS = [
      "clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit",
      "transitionIn", "geom", "keyframes", "look", "freeze",
    ];
    expect(Object.keys(segmentsOf(forward)[0])).toStrictEqual(KEYS);
    expect(Object.keys(seg)).toStrictEqual(KEYS);
    expect(plan.version).toBe(2);
  });

  it("RV-B-18 出側が逆再生の切替: 保持するのは V の最終フレーム", () => {
    const a = clip("a", { sourceUri: SRC, duration: 10, trimStart: 0, trimEnd: 2, timelineOffset: 0, isReversed: true });
    const b = clip("b", { sourceUri: SRC2, duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 2, transition: { type: "fade", duration: 0.5 } });
    const derived = spyFor(V1);
    const plan = build(proj([a, b]), { derived });
    const segments = segmentsOf(plan);
    expect(derived).toHaveBeenCalledTimes(1);
    expect(segments[0].uri).toBe(V1);
    expect(transitionPrior(segments, 1)).toStrictEqual({ kind: "held", index: 0, at: 2 });
    expect(heldSourceUs(segments[0])).toBe(1_999_999);
  });
});

// ---------------------------------------------------------------------------
// 純粋性・PIN・小さな窓(RV-B-19〜21)
// ---------------------------------------------------------------------------

describe("builder: 純粋性と不活性 (RV-B-19〜21)", () => {
  it("RV-B-19 純粋・決定的で、plan に内部名が漏れない", () => {
    const input = deepFreeze(proj([REV, clip("c2", { sourceUri: SRC2, duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 4 })]));
    const before = JSON.stringify(input);
    const first = build(input, { derived: always(V1) });
    const second = build(input, { derived: always(V1) });
    expect(first).toStrictEqual(second);
    expect(first).not.toBe(second);
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.parse(JSON.stringify(first))).toStrictEqual(first);

    const text = JSON.stringify(first);
    for (const word of ['"null"', "null", "isReversed", "time.reverse", "reversed"]) {
      expect(text.includes(word), `plan JSON に ${word} が含まれない`).toBe(false);
    }
    // 予約キー kind は映像セグメントに出ない(音声レイヤーの kind は別物)
    expect(JSON.stringify(first.videoLayers).includes('"kind"')).toBe(false);

    const solo = JSON.stringify(build(proj([REV]), { derived: always(V1) }));
    expect(solo.includes(SRC)).toBe(false);
    expect(solo.includes(V1)).toBe(true);
  });

  it("RV-B-20 1 µs 未満の可視部分は順再生のまま、要求を出さない", () => {
    const project = proj([clip("c1", { trimStart: 1, trimEnd: 1.0000002, isReversed: true })]);
    const derived = spyFor(V1);
    expect(json(project, { derived })).toBe(json(FWD(project)));
    expect(derived).not.toHaveBeenCalled();
    expect(() => build(project)).not.toThrow();
  });

  it("RV-B-21 PIN: 逆再生の無いプロジェクトでは derived を渡しても何も変わらない", () => {
    const project = proj([clip("c1", { trimStart: 2, trimEnd: 6 }), clip("c2", { sourceUri: SRC2, timelineOffset: 4, trimEnd: 2, freezeFrameAt: 0.5 })]);
    const spy = spyFor(V1);
    expect(json(project, { derived: spy })).toBe(json(project));
    expect(spy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 公開面・連携(RV-B-22〜27)
// ---------------------------------------------------------------------------

describe("公開面と周辺モジュール (RV-B-22〜27)", () => {
  it("RV-B-22 omitReverse", () => {
    const { omitReverse } = loadReverse();
    expect(omitReverse(undefined)).toStrictEqual(["time.reverse"]);
    const input = ["geom.crop"];
    const out = omitReverse(input);
    expect(out).toStrictEqual(["geom.crop", "time.reverse"]);
    expect(out).not.toBe(input);
    expect(input).toStrictEqual(["geom.crop"]);
    expect(omitReverse(["time.reverse", "geom.crop"])).toStrictEqual(["time.reverse", "geom.crop"]);
    expect(omitReverse("v2")).toBe("v2");
  });

  it("RV-B-23 定数と reverseLimitExceeded の境界", () => {
    const mod = loadReverse();
    expect(mod.REVERSE_FEATURE).toBe("time.reverse");
    expect(mod.REVERSE_MAX_WINDOW_US).toBe(60_000_000);
    expect(mod.REVERSE_MAX_SOURCE_US).toBe(86_400_000_000);
    const at = (inUs: number, outUs: number) => mod.reverseLimitExceeded({ uri: SRC, inUs, outUs });
    expect(at(0, 60_000_000)).toBe(false);
    expect(at(86_340_000_000, 86_400_000_000)).toBe(false);
    expect(at(0, 60_000_001)).toBe(true);
    expect(at(86_340_000_001, 86_400_000_001)).toBe(true);
  });

  it("RV-B-24 baseline: isReversed を持つ doc は geometry include / omit のどちらでも投げず、順再生と一致", () => {
    const raw = base({ tracks: [vtrack([clip("c1", { sourceUri: SRC, trimStart: 2, trimEnd: 6, isReversed: true })])] });
    const doc = migrateProject(raw).project as ProjectDocV2;
    const plain = migrateProject(FWD(raw)).project as ProjectDocV2;
    for (const geometry of ["include", "omit"] as const) {
      const options = { settings: S, geometry };
      let plan: any;
      expect(() => {
        plan = compileBaselinePlan(doc, options);
      }, geometry).not.toThrow();
      expect(plan.videoLayers[0].segments[0].uri, geometry).toBe(SRC);
      expect(JSON.stringify(plan), geometry).toBe(JSON.stringify(compileBaselinePlan(plain, options)));
    }
  });

  it("RV-B-25 プレビュー用 omit: omitReverse を足すと逆再生だけ落ち、他は残る", () => {
    const { omitReverse } = loadReverse();
    const project = proj([{ ...REV, keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")] }]);
    let plan: any;
    expect(() => {
      plan = build(project, { omit: omitReverse(["geom.crop", "geom.flip", "look.lut33"]) });
    }).not.toThrow();
    expect(plan.requires).toStrictEqual(["key.opacity"]);
    expect(segmentsOf(plan)[0].uri).toBe(SRC);
  });

  it("RV-B-26 PlanError の形", () => {
    const Ctor = PlanError as unknown as new (code: string, missing?: readonly ReverseRequest[]) => any;
    const empty = new Ctor("EMPTY_TIMELINE");
    expect(empty).toBeInstanceOf(Error);
    expect(empty.code).toBe("EMPTY_TIMELINE");
    expect(empty.missing).toBeUndefined();
    const missing = new Ctor("DERIVED_MISSING", [REQ]);
    expect(missing).toBeInstanceOf(Error);
    expect(missing.code).toBe("DERIVED_MISSING");
    expect(missing.missing).toStrictEqual([REQ]);
  });

  it("RV-B-27 CF-10 の後継: omit 付きは順再生とバイト一致、omit 無しは DERIVED_MISSING", () => {
    const k = (extra: Obj = {}) =>
      proj([clip("K", { sourceUri: "file:///k.mp4", duration: 4, trimStart: 1, trimEnd: 4, timelineOffset: 2, speed: 2, ...extra })]);
    expect(json(k({ isReversed: true }), { omit: ["time.reverse"] })).toBe(json(k()));
    const frozen = build(k({ isReversed: true, freezeFrameAt: 0.5 }), { omit: ["time.reverse"] });
    expect(JSON.stringify(frozen)).toBe(json(k({ freezeFrameAt: 0.5 })));
    expect(segmentsOf(frozen)[0].freeze).toStrictEqual({ at: 2.5 });
    expectDerivedMissing(() => build(k({ isReversed: true })), [{ uri: "file:///k.mp4", inUs: 1_000_000, outUs: 4_000_000 }]);
  });
});
