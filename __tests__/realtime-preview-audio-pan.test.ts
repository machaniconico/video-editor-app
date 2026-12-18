/**
 * audio.pan(トラックのステレオパン)R3 受け入れテスト(凍結対象): リアルタイムプレビューのプラン構築と機能不足時のフォールバック。
 * 正本は R3 SPEC「トラックのステレオパン(audio.pan)」§2.5 と §5.1 のファイル realtime-preview-audio-pan(AP-J-47〜49)。
 *
 * 実際の builder を使い、buildPlan の呼び出し回数と引数を数える。ここで確かめるのは構築・交渉のロジックで、再生の証拠には数えない。
 * AP-J-47 の「対応ネイティブ」と、AP-J-49 の「他の機能も不足なら missing-features」は、実装前から通る部分を含む。
 * AP-J-48 は、不足が audio.pan だけ / audio.duck + audio.pan のとき omit を足して 1 回だけ再ビルドするまで RED。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import {
  REALTIME_PREVIEW_OMIT,
  buildRealtimePreviewPlan,
  type BuildPlanFn,
  type RealtimePreviewPlan,
} from "../lib/preview/realtime-preview";
import { buildRenderPlan } from "../lib/render-plan";

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const VOICE_URI = "file:///voice.mp4";
const BED_URI = "file:///bed.m4a";
const OTHER_URI = "file:///other.mp4";

const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: VOICE_URI, name: id, duration: 6, trimStart: 0, trimEnd: 6, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (type: string, id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, ...o,
});
const projectOf = (tracks: Obj[]): VideoProject =>
  ({
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], tracks,
  }) as unknown as VideoProject;

const KEYS = [
  { time: 0, volume: 1, easing: "linear" },
  { time: 2, volume: 0.5, easing: "linear" },
];
/** 映像 v1 [VOICE] + bgm b1 [BED](pan 付き)。duck: true なら音量キーフレームで audio.duck も要求する */
const panProject = (o: { pan?: number; duck?: boolean; overlay?: boolean } = {}): VideoProject =>
  projectOf([
    track("video", "v1", [clip("c1")]),
    ...(o.overlay ? [track("video", "v2", [clip("o1", { sourceUri: OTHER_URI })])] : []),
    track("bgm", "b1", [clip("b1", { sourceUri: BED_URI, ...(o.duck ? { volumeKeyframes: KEYS } : {}) })], { pan: o.pan ?? -0.5 }),
  ]);

const PREVIEW_BASE = ["preview.base", "preview.speed"];
const SUPPORTED = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "time.freeze", "trans.fade", "trans.motion", "overlay.sticker", ...PREVIEW_BASE,
];
const caps = (...extra: string[]): string[] => [...SUPPORTED, ...extra].sort();

/** 本物の builder を数える。呼び出しごとの project / settings / opts を記録する */
function counted() {
  const calls: { opts: { omit: readonly string[] } }[] = [];
  const buildPlan: BuildPlanFn = (project, settings, opts) => {
    calls.push({ opts });
    return buildRenderPlan(project as unknown as RawProject, settings, opts);
  };
  return { calls, buildPlan };
}
const planOf = (project: VideoProject, capabilities: readonly string[], buildPlan: BuildPlanFn): RealtimePreviewPlan =>
  buildRealtimePreviewPlan(project, { buildPlan, capabilities });
const okOf = (result: RealtimePreviewPlan): Extract<RealtimePreviewPlan, { ok: true }> => {
  expect(result.ok, `前提: ok(現在 ${JSON.stringify(result)})`).toBe(true);
  return result as Extract<RealtimePreviewPlan, { ok: true }>;
};
const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

describe("リアルタイムプレビューと audio.pan (AP-J-47〜49)", () => {
  it("AP-J-47 対応ネイティブ: pan を含むプランを 1 回のビルドで送る", () => {
    const { calls, buildPlan } = counted();
    const result = okOf(planOf(panProject({ pan: -0.5 }), caps("audio.pan"), buildPlan));
    expect(calls, "buildPlan は 1 回").toHaveLength(1);
    expect(calls[0]!.opts, "オプションは従来どおり omit だけ").toStrictEqual({ omit: [...REALTIME_PREVIEW_OMIT] });
    expect(result.requires).toContain("audio.pan");
    const sent = JSON.parse(result.planJson);
    expect(sent.requires).toContain("audio.pan");
    const bed = sent.audioLayers.find((l: any) => l.id === "b1");
    expect(bed.pan, "pan はそのまま送る").toBe(-0.5);
    expect(Object.keys(bed)).toStrictEqual(["id", "kind", "segments", "pan"]);
    expect(sent.texts).toStrictEqual([]);
    expect(result.plan.requires).toContain("audio.pan");

    // audio.duck も audio.pan も対応していれば、どちらも残して 1 回
    const both = counted();
    const bothResult = okOf(planOf(panProject({ pan: 0.25, duck: true }), caps("audio.duck", "audio.pan"), both.buildPlan));
    expect(both.calls).toHaveLength(1);
    expect(bothResult.requires).toEqual(expect.arrayContaining(["audio.duck", "audio.pan"]));
    expect(JSON.parse(bothResult.planJson).audioLayers.find((l: any) => l.id === "b1").pan).toBe(0.25);

    // pan が無いプロジェクトは従来どおり(requires に audio.pan を含めず、1 回)
    const plain = counted();
    const plainResult = okOf(planOf(panProject({ pan: 0 }), caps(), plain.buildPlan));
    expect(plain.calls).toHaveLength(1);
    expect(plainResult.requires).not.toContain("audio.pan");
    expect(JSON.stringify(JSON.parse(plainResult.planJson).audioLayers)).not.toContain('"pan"');
  });

  it("AP-J-48 旧ネイティブ: 不足が audio.pan のみ、または audio.duck + audio.pan なら omit を足して 1 回だけ再ビルドし ok", () => {
    const base = [...REALTIME_PREVIEW_OMIT];

    // 不足が audio.pan だけ
    const onlyPan = counted();
    const a = okOf(planOf(panProject({ pan: -0.5 }), caps(), onlyPan.buildPlan));
    expect(onlyPan.calls, "再ビルドは 1 回だけ(合計 2 回)").toHaveLength(2);
    expect(onlyPan.calls[0]!.opts).toStrictEqual({ omit: base });
    expect([...onlyPan.calls[1]!.opts.omit].sort()).toStrictEqual([...base, "audio.pan"].sort());
    expect(onlyPan.calls[1]!.opts.omit.slice(0, base.length), "既存の omit を先頭に保つ").toStrictEqual(base);
    expect(a.requires).not.toContain("audio.pan");
    expect(hasKey(JSON.parse(a.planJson).audioLayers.find((l: any) => l.id === "b1"), "pan"), "再ビルド後は pan を送らない").toBe(false);
    expect(JSON.parse(a.planJson).requires ?? []).not.toContain("audio.pan");

    // 不足が audio.duck + audio.pan(どちらも要求するプロジェクト)
    const duckAndPan = counted();
    const b = okOf(planOf(panProject({ pan: -0.5, duck: true }), caps(), duckAndPan.buildPlan));
    expect(duckAndPan.calls, "再ビルドは 1 回だけ").toHaveLength(2);
    const firstPlan = buildRenderPlan(panProject({ pan: -0.5, duck: true }) as unknown as RawProject, { quality: "medium", fps: 30, codec: "h264" }, { omit: base });
    expect(firstPlan.requires, "前提: 最初のビルドは両方を要求する").toEqual(expect.arrayContaining(["audio.duck", "audio.pan"]));
    const omit = duckAndPan.calls[1]!.opts.omit;
    expect(new Set(omit), "両方を足す").toStrictEqual(new Set([...base, "audio.duck", "audio.pan"]));
    expect(omit.length, "重複しない").toBe(base.length + 2);
    expect(b.requires).not.toEqual(expect.arrayContaining(["audio.pan"]));
    expect(b.requires).not.toContain("audio.duck");
    expect(JSON.stringify(JSON.parse(b.planJson).audioLayers)).not.toMatch(/"pan"|"duck"/);

    // audio.duck は対応していて audio.pan だけ不足: pan だけを omit(duck は残る)
    const duckSupported = counted();
    const c = okOf(planOf(panProject({ pan: -0.5, duck: true }), caps("audio.duck"), duckSupported.buildPlan));
    expect(duckSupported.calls).toHaveLength(2);
    expect(new Set(duckSupported.calls[1]!.opts.omit)).toStrictEqual(new Set([...base, "audio.pan"]));
    expect(c.requires).toContain("audio.duck");
    expect(c.requires).not.toContain("audio.pan");

    // audio.pan は対応していて audio.duck だけ不足: 従来の duck 単独フォールバック(pan は残る)
    const panSupported = counted();
    const d = okOf(planOf(panProject({ pan: -0.5, duck: true }), caps("audio.pan"), panSupported.buildPlan));
    expect(panSupported.calls).toHaveLength(2);
    expect(new Set(panSupported.calls[1]!.opts.omit)).toStrictEqual(new Set([...base, "audio.duck"]));
    expect(d.requires).toContain("audio.pan");
    expect(d.requires).not.toContain("audio.duck");
    expect(JSON.parse(d.planJson).audioLayers.find((l: any) => l.id === "b1").pan).toBe(-0.5);

    // 再ビルドの結果は、最初から omit 付きで作ったプランと同じ
    const direct = buildRenderPlan(panProject({ pan: -0.5 }) as unknown as RawProject, { quality: "medium", fps: 30, codec: "h264" }, { omit: [...base, "audio.pan"] });
    expect(JSON.parse(a.planJson)).toStrictEqual({ ...JSON.parse(JSON.stringify(direct)), texts: [] });
  });

  it("AP-J-49 他の機能も不足していれば missing-features のまま", () => {
    // audio.pan と layer.multi が不足: 再ビルドせず、不足を全部報告
    const caps12 = SUPPORTED.filter((name) => name !== "layer.multi").sort();
    const withOverlay = counted();
    const a = planOf(panProject({ pan: -0.5, overlay: true }), caps12, withOverlay.buildPlan);
    expect(a).toStrictEqual({ ok: false, reason: "missing-features", missing: ["audio.pan", "layer.multi"] });
    expect(withOverlay.calls, "他の機能も不足なら再ビルドしない").toHaveLength(1);

    // audio.duck + audio.pan + layer.multi が不足: 同じく再ビルドしない
    const three = counted();
    const b = planOf(panProject({ pan: -0.5, duck: true, overlay: true }), caps12, three.buildPlan);
    expect(b).toStrictEqual({ ok: false, reason: "missing-features", missing: ["audio.duck", "audio.pan", "layer.multi"] });
    expect(three.calls).toHaveLength(1);

    // audio.pan は対応していて他だけ不足: 従来どおり
    const other = counted();
    const c = planOf(panProject({ pan: -0.5, overlay: true }), [...caps12, "audio.pan"].sort(), other.buildPlan);
    expect(c).toStrictEqual({ ok: false, reason: "missing-features", missing: ["layer.multi"] });
    expect(other.calls).toHaveLength(1);

    // 再ビルド後にまだ不足が残る(偽の buildPlan が omit を無視する)なら missing-features
    const calls: unknown[] = [];
    const stubborn: BuildPlanFn = (project, settings, opts) => {
      calls.push(opts);
      const real = buildRenderPlan(project as unknown as RawProject, settings, opts) as unknown as Obj;
      return { ...real, version: 2, requires: [...((real.requires as string[] | undefined) ?? []), "zzz.future"].sort() } as never;
    };
    const d = planOf(panProject({ pan: -0.5 }), caps(), stubborn);
    expect(d.ok).toBe(false);
    expect(d).toMatchObject({ reason: "missing-features" });
    expect((d as { missing: string[] }).missing).toContain("zzz.future");
    expect(calls.length, "再ビルドは多くても 1 回").toBeLessThanOrEqual(2);
  });
});
