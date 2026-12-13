/**
 * RenderPlan v2: 調整レイヤー(VideoProject.adjustmentLayers)の書き出し反映。AE-01〜AE-19。
 * 正本: .omc/plans/render-plan-v2-adjustment-export-spec.md §3 / §4 / §5 / §8
 *
 * FROZEN SUITE: この suite は実装を読まずに、SPEC と既存の公開関数だけを根拠に書かれている。
 * 実装者はこのファイルを編集しない。落ちるテストは実装側を直す。
 * 基準そのものが誤っていると判断したら、編集せずに SPEC 修正を依頼する(R3 の基準修正手順)。
 *
 * 基準コミットで通るのは AE-01 と AE-19(回帰ガード)だけ。他の基準は少なくとも 1 件の it が落ちる。
 *
 * 型に無い入力(NaN、文字列、LUT_LIMIT)はキャストで渡す。新しい公開シンボルは import しない。
 * 0.0625(= ADJUSTMENT_MIN_RUN_SEC)と 8(= MAX_PLAN_LUTS)はリテラルで書く。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveAdjustmentAtTime } from "../lib/adjustment-layers";
import type { AdjustmentLayer } from "../lib/adjustment-layers";
import { flattenCompoundClips, nestClips } from "../lib/compound-clips";
import type { TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import { bakeLut } from "../lib/engine/lut";
import type { LutEffect } from "../lib/engine/lut";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import type { ExportSettings } from "../lib/export-service";
import { formatExportError } from "../lib/export-error-messages";
import { PREVIEW_OMIT, PREVIEW_SETTINGS } from "../lib/preview/paused-frame";
import { buildRenderPlan, opacityAt, PlanError, transitionPrior } from "../lib/render-plan";
import { bakeProjectLook } from "../lib/render-plan/look";

// ---------------------------------------------------------------------------------------------
// 共通ヘルパー(SPEC §8.1)
// ---------------------------------------------------------------------------------------------

type BuildOpts = { omit?: readonly string[] | "v2"; derived?: (request: { uri: string; inUs: number; outUs: number }) => string | undefined };
const build = buildRenderPlan as unknown as (project: VideoProject, settings: ExportSettings, opts?: BuildOpts) => any;

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const MIN = 0.0625; // ADJUSTMENT_MIN_RUN_SEC(リテラル)

const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function project(over: Record<string, unknown> = {}): VideoProject {
  return {
    id: "project",
    title: "adjustment export",
    videoUri: "file:///legacy.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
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
    ...over,
  } as unknown as VideoProject;
}

function clip(id: string, over: Record<string, unknown> = {}): TimelineClip {
  return {
    id,
    sourceUri: `file:///${id}.mp4`,
    name: id,
    duration: 8,
    trimStart: 0,
    trimEnd: 8,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    ...over,
  } as TimelineClip;
}

function track(type: TimelineTrack["type"], clips: TimelineClip[], over: Partial<TimelineTrack> = {}): TimelineTrack {
  return { id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "#fff", ...over };
}
const vt = (clips: TimelineClip[], over: Partial<TimelineTrack> = {}) => track("video", clips, { id: "v1", ...over });

/** 1 本の video トラックに clip を並べたプロジェクト。 */
const proj = (clips: TimelineClip[], over: Record<string, unknown> = {}) => project({ tracks: [vt(clips)], ...over });
/** クリップ "c"(既定 [0, 8))1 つのプロジェクト。 */
const one = (clipOver: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => proj([clip("c", clipOver)], over);

const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const adj = (over: Record<string, unknown> = {}) => ({ ...ZERO10, ...over });
const filt = (id: string, intensity = 100) => ({ id, name: id, intensity });

function layer(id: string, startTime: number, endTime: number, over: Record<string, unknown> = {}): AdjustmentLayer {
  return {
    id, label: `調整 ${id}`, startTime, endTime, isVisible: true, filter: null, colorAdjustments: adj(), ...over,
  } as unknown as AdjustmentLayer;
}
const warmLayer = (id: string, a: number, b: number) => layer(id, a, b, { filter: filt("warm") });

/** 期待する lutId は bakeLut に効果の配列を直接渡して求める。色は 8 キーをすべて持つ params で渡す。 */
const colorParams = (over: Record<string, number> = {}) => ({
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0, highlights: 0, shadows: 0, fade: 0, ...over,
});
const presetFx = (presetId: string): LutEffect => ({ type: "preset", presetId, intensity: 100 });
const colorFx = (over: Record<string, number>): LutEffect => ({ type: "color", params: colorParams(over) } as LutEffect);
const lutOf = (...effects: LutEffect[]) => bakeLut(effects).lutId;
const WARM = lutOf(presetFx("warm"));
const MONO = lutOf(presetFx("mono"));
const VIVID = lutOf(presetFx("vivid"));
const B = (n: number) => lutOf(colorFx({ brightness: n }));

const vsegs = (plan: any): any[] => plan.videoLayers[0].segments;
const segsOf = (plan: any, clipId: string): any[] => vsegs(plan).filter((s) => s.clipId === clipId);
const ranges = (segs: any[]) => segs.map((s) => [s.start, s.end]);
const lookIds = (segs: any[]) => segs.map((s) => (hasKey(s, "look") ? s.look.lutId : null));
const sourceIns = (segs: any[]) => segs.map((s) => s.sourceIn);
const jsonOf = (p: VideoProject, opts?: BuildOpts) => JSON.stringify(build(p, S, opts));
const withLayers = (p: VideoProject, layers: unknown) => ({ ...p, adjustmentLayers: layers }) as unknown as VideoProject;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

function thrown(run: () => unknown): any {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected build to throw");
}

// ---------------------------------------------------------------------------------------------
// 共有プロジェクト
// ---------------------------------------------------------------------------------------------

const L1 = layer("l1", 0, 5, { filter: filt("vivid"), colorAdjustments: adj({ brightness: 80 }) });
const L2 = layer("l2", 3, 8, { filter: filt("mono"), colorAdjustments: adj({ brightness: 80 }) });
const L3 = layer("l3", 4, 6, { filter: null, colorAdjustments: adj({ brightness: -100, fade: 30 }) });
/** AE-04 / AE-15 / AE-19 のプロジェクト。クリップ [0, 10)。 */
const ae04 = (layers: AdjustmentLayer[] = [L1, L2, L3]) =>
  proj([clip("c", { duration: 10, trimEnd: 10 })], { adjustmentLayers: layers });

/** AE-07 / AE-19 の A=[0,4)、B=[4,8)(B にフェード 1 秒)。 */
const abProject = (layers: unknown, bOver: Record<string, unknown> = {}, bFade = 1) =>
  proj(
    [
      clip("A", { duration: 4, trimEnd: 4 }),
      clip("B", { duration: 4, trimEnd: 4, timelineOffset: 4, transition: { type: "fade", duration: bFade }, ...bOver }),
    ],
    { adjustmentLayers: layers },
  );
const ae07c = () => abProject([warmLayer("w", 2, 6)]);

// ---------------------------------------------------------------------------------------------
// AE-01
// ---------------------------------------------------------------------------------------------

type Golden = { name: string; project: VideoProject; settings: ExportSettings; planJson: string };
const goldens = (file: string): Golden[] =>
  JSON.parse(readFileSync(join(__dirname, "fixtures", file), "utf8")).entries;

describe("AE-01 調整レイヤーが効かないプロジェクトはバイト一致", () => {
  const all = [...goldens("plan-v1-golden.json"), ...goldens("plan-v2-geom-golden.json")];
  const variants: [string, unknown][] = [
    ["キーなし", "__absent__"],
    ["[]", []],
    ["undefined", undefined],
    ['"x"', "x"],
    ["[null, 5, {}]", [null, 5, {}]],
    ["全レイヤー非表示", [layer("h1", 0, 5, { filter: filt("warm"), isVisible: false }), layer("h2", 1, 4, { colorAdjustments: adj({ brightness: 50 }), isVisible: false })]],
    ["効果のないレイヤー", [layer("n1", 0, 5)]],
    ["sharpness 50 だけのレイヤー", [layer("s1", 0, 5, { colorAdjustments: adj({ sharpness: 50 }) })]],
    ["[1000, 2000) のレイヤー", [warmLayer("far", 1000, 2000)]],
  ];

  it("フィクスチャは 8 entry 以上ある", () => {
    expect(all.length).toBeGreaterThanOrEqual(8);
  });

  it("全 entry × 全変種で JSON.stringify(plan) が planJson と一致する", () => {
    let checked = 0;
    for (const entry of all) {
      for (const [label, value] of variants) {
        const p = value === "__absent__" ? entry.project : withLayers(entry.project, value);
        expect(JSON.stringify(build(p, entry.settings)), `${entry.name}: ${label}`).toBe(entry.planJson);
        checked++;
      }
    }
    expect(checked).toBe(all.length * variants.length);
  });

  it('効くレイヤー(warm [0, 5))を足しても omit: "v2" と omit: ["look.lut33"] ではレイヤーなしと一致する', () => {
    for (const entry of all) {
      const layered = withLayers(entry.project, [warmLayer("w", 0, 5)]);
      for (const omit of ["v2", ["look.lut33"]] as const) {
        expect(JSON.stringify(build(layered, entry.settings, { omit })), `${entry.name} omit ${JSON.stringify(omit)}`).toBe(
          JSON.stringify(build(entry.project, entry.settings, { omit })),
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// AE-02
// ---------------------------------------------------------------------------------------------

describe("AE-02 全区間を覆うレイヤーはプロジェクトのルックと同じプランになる", () => {
  const rows: [string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>][] = [
    ["フィルターなし + warm 100 = filter warm 100", {}, { filter: filt("warm") }, { filter: filt("warm") }],
    ["brightness 20 + 40 = 60", { colorAdjustments: adj({ brightness: 20 }) }, { colorAdjustments: adj({ brightness: 40 }) }, { colorAdjustments: adj({ brightness: 60 }) }],
    ["brightness 80 + 50 = 100(クランプ)", { colorAdjustments: adj({ brightness: 80 }) }, { colorAdjustments: adj({ brightness: 50 }) }, { colorAdjustments: adj({ brightness: 100 }) }],
    ["mono 100 を warm 100 が上書き", { filter: filt("mono") }, { filter: filt("warm") }, { filter: filt("warm") }],
    ["mono 100 を filter null は打ち消さない", { filter: filt("mono") }, { filter: null }, { filter: filt("mono") }],
    ["mono 100 + warm intensity 0 = フィルターなし", { filter: filt("mono") }, { filter: filt("warm", 0) }, {}],
    ["mono 100 + id original = mono 100", { filter: filt("mono") }, { filter: filt("original") }, { filter: filt("mono") }],
    ["mono 100 + id nope = フィルターなし", { filter: filt("mono") }, { filter: filt("nope") }, {}],
    ["sharpness 50 / vignetteAmount 50 だけ = 何もなし", {}, { colorAdjustments: adj({ sharpness: 50, vignetteAmount: 50 }) }, {}],
  ];
  for (const [name, projectOver, layerOver, rightOver] of rows) {
    it(name, () => {
      const left = one({}, { ...projectOver, adjustmentLayers: [layer("all", 0, 100, layerOver)] });
      const right = one({}, rightOver);
      expect(jsonOf(left)).toBe(jsonOf(right));
    });
  }

  it("右辺が実際にルックを持つ行では、左辺もルックを持つ(空でない比較)", () => {
    const plan = build(one({}, { adjustmentLayers: [warmLayer("all", 0, 100)] }), S);
    expect(vsegs(plan)).toHaveLength(1);
    expect(vsegs(plan)[0].look).toStrictEqual({ lutId: WARM });
  });
});

// ---------------------------------------------------------------------------------------------
// AE-03
// ---------------------------------------------------------------------------------------------

describe("AE-03 部分重なりは境界で 3 分割される", () => {
  it("(a) クリップ [0, 8)、warm [2, 6)", () => {
    const plan = build(one({}, { adjustmentLayers: [warmLayer("w", 2, 6)] }), S);
    const segs = vsegs(plan);
    expect(segs).toHaveLength(3);
    expect(ranges(segs)).toStrictEqual([[0, 2], [2, 6], [6, 8]]);
    expect(sourceIns(segs)).toStrictEqual([0, 2, 6]);
    expect(segs.map((s) => s.sourceOut)).toStrictEqual([8, 8, 8]);
    for (const s of segs) {
      expect(s.clipId).toBe("c");
      expect(s.uri).toBe("file:///c.mp4");
      expect(s.speed).toBe(1);
      expect(s.fit).toBe("contain");
    }
    expect(hasKey(segs[0], "look")).toBe(false);
    expect(segs[1].look).toStrictEqual({ lutId: WARM });
    expect(hasKey(segs[2], "look")).toBe(false);
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["look.lut33"]);
    expect(Object.keys(plan.luts)).toStrictEqual([WARM]);
  });

  it("(b) duration 20、trim 1..17、speed 2、offset 4、warm [6, 10)", () => {
    const plan = build(
      one({ duration: 20, trimStart: 1, trimEnd: 17, speed: 2, timelineOffset: 4 }, { adjustmentLayers: [warmLayer("w", 6, 10)] }),
      S,
    );
    const segs = vsegs(plan);
    expect(ranges(segs)).toStrictEqual([[4, 6], [6, 10], [10, 12]]);
    expect(sourceIns(segs)).toStrictEqual([1, 5, 13]);
    expect(segs.map((s) => s.sourceOut)).toStrictEqual([17, 17, 17]);
    expect(segs.map((s) => s.speed)).toStrictEqual([2, 2, 2]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, null]);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-04
// ---------------------------------------------------------------------------------------------

describe("AE-04 複数重なりは積層順と合算クランプに従う", () => {
  const vividB80 = lutOf(presetFx("vivid"), colorFx({ brightness: 80 }));
  const monoB100 = lutOf(presetFx("mono"), colorFx({ brightness: 100 }));
  const monoB60F30 = lutOf(presetFx("mono"), colorFx({ brightness: 60, fade: 30 }));
  const monoBm20F30 = lutOf(presetFx("mono"), colorFx({ brightness: -20, fade: 30 }));
  const monoB80 = lutOf(presetFx("mono"), colorFx({ brightness: 80 }));

  it("[L1, L2, L3] の 6 区間とルック", () => {
    const plan = build(ae04(), S);
    const segs = vsegs(plan);
    expect(ranges(segs)).toStrictEqual([[0, 3], [3, 4], [4, 5], [5, 6], [6, 8], [8, 10]]);
    expect(lookIds(segs)).toStrictEqual([vividB80, monoB100, monoB60F30, monoBm20F30, monoB80, null]);
    expect(sourceIns(segs)).toStrictEqual([0, 3, 4, 5, 6, 8]);
    expect(Object.keys(plan.luts)).toHaveLength(5);
    expect(Object.keys(plan.luts)).toStrictEqual([vividB80, monoB100, monoB60F30, monoBm20F30, monoB80]);
  });

  it("配列を [L2, L1, L3] にすると、フィルターは配列で後ろの非 null が勝つ", () => {
    const plan = build(ae04([L2, L1, L3]), S);
    const segs = vsegs(plan);
    expect(ranges(segs)).toStrictEqual([[0, 3], [3, 4], [4, 5], [5, 6], [6, 8], [8, 10]]);
    const vividB100 = lutOf(presetFx("vivid"), colorFx({ brightness: 100 }));
    const vividB60F30 = lutOf(presetFx("vivid"), colorFx({ brightness: 60, fade: 30 }));
    expect(lookIds(segs)[1]).toBe(vividB100);
    expect(lookIds(segs)[2]).toBe(vividB60F30);
    expect(lookIds(segs)).toStrictEqual([vividB80, vividB100, vividB60F30, monoBm20F30, monoB80, null]);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-05
// ---------------------------------------------------------------------------------------------

describe("AE-05 非表示・不正・無効果のレイヤーは分割を作らない", () => {
  const base = () => one();
  const plainJson = () => jsonOf(base());
  const rawLayer = (over: Record<string, unknown>) => ({
    id: "bad", label: "bad", startTime: 0, endTime: 2, isVisible: true, filter: null, colorAdjustments: adj(), ...over,
  });

  it("(a) 非表示の warm [2, 6) はレイヤーなしと一致", () => {
    const p = withLayers(base(), [layer("h", 2, 6, { filter: filt("warm"), isVisible: false })]);
    expect(jsonOf(p)).toBe(plainJson());
  });

  it("(b) 不正なレイヤーと正しい warm [2, 6) の混在は、正しい 1 件だけのプランと一致し、3 分割になる", () => {
    const good = warmLayer("good", 2, 6);
    const mixed = withLayers(base(), [
      rawLayer({ id: "r1", startTime: 6, endTime: 2, filter: filt("mono") }),
      rawLayer({ id: "r2", startTime: Number.NaN, endTime: 3, filter: filt("mono") }),
      null,
      5,
      "x",
      good,
    ]);
    const only = withLayers(base(), [good]);
    expect(jsonOf(mixed)).toBe(jsonOf(only));
    expect(vsegs(build(mixed, S))).toHaveLength(3);
  });

  it("(c) 非表示 64 件の後ろに可視の warm [2, 6)(65 件目)はレイヤーなしと一致", () => {
    const hidden = Array.from({ length: 64 }, (_, i) => layer(`h${i}`, 1, 7, { filter: filt("mono"), isVisible: false }));
    const p = withLayers(base(), [...hidden, warmLayer("late", 2, 6)]);
    expect(jsonOf(p)).toBe(plainJson());
  });

  it("(d) 可視で効果のないレイヤー [2, 6) はレイヤーなしと一致", () => {
    expect(jsonOf(withLayers(base(), [layer("noop", 2, 6)]))).toBe(plainJson());
  });

  it("(e) warm [2, 4) と warm [4, 6) は結合され [0, 2)、[2, 6)、[6, 8) の 3 つ", () => {
    const plan = build(withLayers(base(), [warmLayer("a", 2, 4), warmLayer("b", 4, 6)]), S);
    const segs = vsegs(plan);
    expect(ranges(segs)).toStrictEqual([[0, 2], [2, 6], [6, 8]]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, null]);
    expect(sourceIns(segs)).toStrictEqual([0, 2, 6]);
  });

  it("(f) warm { startTime: -5, endTime: 2 } は [0, 2) が WARM、[2, 8) は look なし", () => {
    const plan = build(withLayers(base(), [layer("neg", -5, 2, { filter: filt("warm") })]), S);
    const segs = vsegs(plan);
    expect(ranges(segs)).toStrictEqual([[0, 2], [2, 8]]);
    expect(lookIds(segs)).toStrictEqual([WARM, null]);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-06
// ---------------------------------------------------------------------------------------------

describe("AE-06 0.0625 秒未満の区間は作らない", () => {
  const run = (layers: AdjustmentLayer[], clipOver: Record<string, unknown> = {}) =>
    vsegs(build(one(clipOver, { adjustmentLayers: layers }), S));

  it("(a) warm [0.03125, 4): 先頭の境界は先頭に寄る", () => {
    const segs = run([warmLayer("w", 0.03125, 4)]);
    expect(ranges(segs)).toStrictEqual([[0, 4], [4, 8]]);
    expect(lookIds(segs)).toStrictEqual([WARM, null]);
  });

  it("(b) warm [0.0625, 4): ちょうど 0.0625 は分割される", () => {
    const segs = run([warmLayer("w", 0.0625, 4)]);
    expect(ranges(segs)).toStrictEqual([[0, 0.0625], [0.0625, 4], [4, 8]]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, null]);
  });

  it("(c) warm [4, 7.96875): 末尾から 0.0625 未満の境界は無視される", () => {
    const segs = run([warmLayer("w", 4, 7.96875)]);
    expect(ranges(segs)).toStrictEqual([[0, 4], [4, 8]]);
    expect(lookIds(segs)).toStrictEqual([null, WARM]);
  });

  it("(d) warm [4, 7.9375): 末尾からちょうど 0.0625 は分割される", () => {
    const segs = run([warmLayer("w", 4, 7.9375)]);
    expect(ranges(segs)).toStrictEqual([[0, 4], [4, 7.9375], [7.9375, 8]]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, null]);
  });

  it("(e) warm [2, 4) と mono [4.03125, 6): 直前の切替点に寄せる", () => {
    const segs = run([warmLayer("w", 2, 4), layer("m", 4.03125, 6, { filter: filt("mono") })]);
    expect(ranges(segs)).toStrictEqual([[0, 2], [2, 4], [4, 6], [6, 8]]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, MONO, null]);
  });

  it("(f) warm [3, 3.03125) は消えてレイヤーなしと JSON 一致", () => {
    const p = one({}, { adjustmentLayers: [warmLayer("w", 3, 3.03125)] });
    expect(jsonOf(p)).toBe(jsonOf(one()));
  });

  it("(g) クリップ長 0.09375、warm [0.046875, 5) は 1 セグメントで WARM", () => {
    const segs = run([warmLayer("w", 0.046875, 5)], { duration: 0.09375, trimEnd: 0.09375 });
    expect(segs).toHaveLength(1);
    expect(lookIds(segs)).toStrictEqual([WARM]);
    expect(ranges(segs)).toStrictEqual([[0, 0.09375]]);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-07
// ---------------------------------------------------------------------------------------------

describe("AE-07 フェード窓の中では分割しない", () => {
  const fade1 = { type: "fade", durationSec: 1 };

  it("(a) warm [4.5, 7): B は [4, 7) WARM と [7, 8) なし、全体で 3 セグメント", () => {
    const plan = build(abProject([warmLayer("w", 4.5, 7)]), S);
    expect(vsegs(plan)).toHaveLength(3);
    expect(ranges(segsOf(plan, "A"))).toStrictEqual([[0, 4]]);
    expect(lookIds(segsOf(plan, "A"))).toStrictEqual([null]);
    expect(ranges(segsOf(plan, "B"))).toStrictEqual([[4, 7], [7, 8]]);
    expect(lookIds(segsOf(plan, "B"))).toStrictEqual([WARM, null]);
  });

  it("(b) warm [5, 7): B は [4, 5) なし、[5, 7) WARM、[7, 8) なし", () => {
    const plan = build(abProject([warmLayer("w", 5, 7)]), S);
    expect(ranges(segsOf(plan, "B"))).toStrictEqual([[4, 5], [5, 7], [7, 8]]);
    expect(lookIds(segsOf(plan, "B"))).toStrictEqual([null, WARM, null]);
    expect(lookIds(segsOf(plan, "A"))).toStrictEqual([null]);
  });

  it("(c) warm [2, 6): A は [0, 2) なし、[2, 4) WARM。B は [4, 6) WARM、[6, 8) なし。前フレームは A 末尾の WARM", () => {
    const plan = build(ae07c(), S);
    expect(ranges(segsOf(plan, "A"))).toStrictEqual([[0, 2], [2, 4]]);
    expect(lookIds(segsOf(plan, "A"))).toStrictEqual([null, WARM]);
    expect(ranges(segsOf(plan, "B"))).toStrictEqual([[4, 6], [6, 8]]);
    expect(lookIds(segsOf(plan, "B"))).toStrictEqual([WARM, null]);
    const segs = vsegs(plan);
    expect(transitionPrior(segs, 2)).toStrictEqual({ kind: "held", index: 1, at: 4 });
    expect(segs[1].look.lutId).toBe(WARM);
  });

  it("(d) (a)〜(c) のすべてで transitionIn は B の最初のセグメントだけで、trans.fade は 1 回だけ requires に入る", () => {
    for (const layers of [[warmLayer("w", 4.5, 7)], [warmLayer("w", 5, 7)], [warmLayer("w", 2, 6)]]) {
      const plan = build(abProject(layers), S);
      const withTransition = vsegs(plan).filter((s) => hasKey(s, "transitionIn"));
      expect(withTransition).toHaveLength(1);
      expect(withTransition[0]).toBe(segsOf(plan, "B")[0]);
      expect(withTransition[0].transitionIn).toStrictEqual(fade1);
      expect(plan.requires.filter((f: string) => f === "trans.fade")).toHaveLength(1);
      expect(plan.requires).toStrictEqual(["look.lut33", "trans.fade"]);
    }
  });

  it('(e) (a) を omit ["trans.fade"] でビルドすると B は [4, 4.5) なし、[4.5, 7) WARM、[7, 8) なしで transitionIn は無い', () => {
    const plan = build(abProject([warmLayer("w", 4.5, 7)]), S, { omit: ["trans.fade"] });
    expect(ranges(segsOf(plan, "B"))).toStrictEqual([[4, 4.5], [4.5, 7], [7, 8]]);
    expect(lookIds(segsOf(plan, "B"))).toStrictEqual([null, WARM, null]);
    expect(vsegs(plan).some((s) => hasKey(s, "transitionIn"))).toBe(false);
  });

  it("(f) B の長さ 1.5 でフェード 2: 1.5 に切り詰められたフェード窓の中では分割しない", () => {
    const shortB = { duration: 1.5, trimEnd: 1.5 };
    const none = build(abProject([warmLayer("w", 4.5, 5)], shortB, 2), S);
    expect(ranges(segsOf(none, "B"))).toStrictEqual([[4, 5.5]]);
    expect(lookIds(segsOf(none, "B"))).toStrictEqual([null]);

    const warm = build(abProject([warmLayer("w", 4.5, 9)], shortB, 2), S);
    expect(ranges(segsOf(warm, "B"))).toStrictEqual([[4, 5.5]]);
    expect(lookIds(segsOf(warm, "B"))).toStrictEqual([WARM]);
    expect(segsOf(warm, "B")[0].transitionIn).toStrictEqual({ type: "fade", durationSec: 1.5 });
  });
});

// ---------------------------------------------------------------------------------------------
// AE-08
// ---------------------------------------------------------------------------------------------

describe("AE-08 キーフレームは全区間に同じ内容で付く", () => {
  const kf = (time: number, value: number, property: string) => ({ id: `kf_${property}_${time}`, time, property, value, easing: "linear" });
  const keys = () => [kf(1, 100, "opacity"), kf(7, 0, "opacity"), kf(0, 0, "x"), kf(8, 50, "x")];

  it("3 セグメントすべての keyframes が、レイヤーなしのプランの keyframes と toEqual", () => {
    const plain = build(one({ keyframes: keys() }), S);
    expect(vsegs(plain)).toHaveLength(1);
    expect(vsegs(plain)[0].keyframes.length).toBeGreaterThan(0);

    const plan = build(one({ keyframes: keys() }, { adjustmentLayers: [warmLayer("w", 2, 6)] }), S);
    const segs = vsegs(plan);
    expect(segs).toHaveLength(3);
    for (const s of segs) expect(s.keyframes).toEqual(vsegs(plain)[0].keyframes);
    expect(plan.requires).toStrictEqual(["key.opacity", "key.transform", "look.lut33"]);
    const opacityOnly = (s: any) => s.keyframes.filter((k: any) => k.prop === "opacity");
    expect(opacityAt(opacityOnly(segs[0]), 2)).toBe(opacityAt(opacityOnly(segs[1]), 2));
  });
});

// ---------------------------------------------------------------------------------------------
// AE-09
// ---------------------------------------------------------------------------------------------

describe("AE-09 フリーズは区間ごとに同じ 1 フレームを保持する", () => {
  type Row = { name: string; clips: TimelineClip[]; layer: AdjustmentLayer; target: string; expected: { start: number; end: number; sourceIn: number; freeze?: number }[] };
  const rows: Row[] = [
    {
      name: "(a) [0, 8) freeze 3、warm [2, 6)",
      clips: [clip("c", { freezeFrameAt: 3 })],
      layer: warmLayer("w", 2, 6),
      target: "c",
      expected: [{ start: 0, end: 2, sourceIn: 0 }, { start: 2, end: 6, sourceIn: 2, freeze: 3 }, { start: 6, end: 8, sourceIn: 3, freeze: 6 }],
    },
    {
      name: "(b) [0, 8) freeze 3、warm [3, 6)",
      clips: [clip("c", { freezeFrameAt: 3 })],
      layer: warmLayer("w", 3, 6),
      target: "c",
      expected: [{ start: 0, end: 3, sourceIn: 0 }, { start: 3, end: 6, sourceIn: 3, freeze: 3 }, { start: 6, end: 8, sourceIn: 3, freeze: 6 }],
    },
    {
      name: "(c) 速度 2・トリム 1..17・offset 4・freeze 2、warm [8, 10)",
      clips: [clip("c", { duration: 20, trimStart: 1, trimEnd: 17, speed: 2, timelineOffset: 4, freezeFrameAt: 2 })],
      layer: warmLayer("w", 8, 10),
      target: "c",
      expected: [{ start: 4, end: 8, sourceIn: 1, freeze: 6 }, { start: 8, end: 10, sourceIn: 5, freeze: 8 }, { start: 10, end: 12, sourceIn: 5, freeze: 10 }],
    },
    {
      name: "(d) 先行クリップ X=[0, 6) に被られた Y(offset 2、freeze 1)、warm [8, 20)",
      clips: [clip("X", { duration: 6, trimEnd: 6 }), clip("Y", { timelineOffset: 2, freezeFrameAt: 1 })],
      layer: warmLayer("w", 8, 20),
      target: "Y",
      expected: [{ start: 6, end: 8, sourceIn: 4, freeze: 3 }, { start: 8, end: 10, sourceIn: 1, freeze: 8 }],
    },
  ];
  const shape = (s: any) => ({ start: s.start, end: s.end, sourceIn: s.sourceIn, ...(hasKey(s, "freeze") ? { freeze: s.freeze.at } : {}) });

  for (const row of rows) {
    it(row.name, () => {
      const plan = build(proj(row.clips, { adjustmentLayers: [row.layer] }), S);
      const plain = build(proj(row.clips), S);
      const segs = segsOf(plan, row.target);
      expect(segs.map(shape)).toStrictEqual(row.expected);

      const plainSegs = segsOf(plain, row.target);
      expect(plainSegs).toHaveLength(1);
      const frozenSource = (s: any) => Math.round((s.sourceIn + (s.freeze.at - s.start) * s.speed) * 1e6);
      const reference = frozenSource(plainSegs[0]);
      let frozenCount = 0;
      for (const s of segs) {
        expect(s.sourceOut).toBe(plainSegs[0].sourceOut);
        if (!hasKey(s, "freeze")) continue;
        frozenCount++;
        expect(frozenSource(s)).toBe(reference);
        const order = Object.keys(s);
        if (hasKey(s, "look")) expect(order.indexOf("look")).toBeLessThan(order.indexOf("freeze"));
      }
      expect(frozenCount).toBeGreaterThan(0);
      expect(plan.requires).toContain("time.freeze");
    });
  }

  it('(a) を omit ["time.freeze"] でビルドすると freeze はどこにも無く、sourceIn は 0、2、6', () => {
    const plan = build(proj([clip("c", { freezeFrameAt: 3 })], { adjustmentLayers: [warmLayer("w", 2, 6)] }), S, { omit: ["time.freeze"] });
    const segs = vsegs(plan);
    expect(segs.some((s) => hasKey(s, "freeze"))).toBe(false);
    expect(ranges(segs)).toStrictEqual([[0, 2], [2, 6], [6, 8]]);
    expect(sourceIns(segs)).toStrictEqual([0, 2, 6]);
    expect(plan.requires).toStrictEqual(["look.lut33"]);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-10
// ---------------------------------------------------------------------------------------------

describe("AE-10 逆再生は解決後のセグメントを分割する", () => {
  const derived = () => "file:///derived.mp4";

  it("(a) [0, 8) 逆再生、warm [2, 6): 全セグメントの uri が派生 URI", () => {
    const plan = build(one({ isReversed: true }, { adjustmentLayers: [warmLayer("w", 2, 6)] }), S, { derived });
    const segs = vsegs(plan);
    expect(ranges(segs)).toStrictEqual([[0, 2], [2, 6], [6, 8]]);
    expect(segs.map((s) => s.uri)).toStrictEqual(["file:///derived.mp4", "file:///derived.mp4", "file:///derived.mp4"]);
    expect(sourceIns(segs)).toStrictEqual([0, 2, 6]);
    expect(segs.map((s) => s.sourceOut)).toStrictEqual([8, 8, 8]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, null]);
    expect(plan.requires).toStrictEqual(["look.lut33"]);
  });

  it("(a) 逆再生の要求リストはレイヤーの有無で変わらない", () => {
    const asked = (p: VideoProject) => {
      const requests: unknown[] = [];
      build(p, S, { derived: (r) => { requests.push({ ...r }); return "file:///derived.mp4"; } });
      return requests;
    };
    const plainRequests = asked(one({ isReversed: true }));
    expect(plainRequests.length).toBeGreaterThan(0);
    expect(asked(one({ isReversed: true }, { adjustmentLayers: [warmLayer("w", 2, 6)] }))).toEqual(plainRequests);
  });

  it("(b) derived なしは DERIVED_MISSING で、missing はレイヤーなしの場合と toEqual", () => {
    const plainError = thrown(() => build(one({ isReversed: true }), S));
    expect(plainError).toBeInstanceOf(PlanError);
    expect(plainError.code).toBe("DERIVED_MISSING");
    const error = thrown(() => build(one({ isReversed: true }, { adjustmentLayers: [warmLayer("w", 2, 6)] }), S));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("DERIVED_MISSING");
    expect(error.missing).toEqual(plainError.missing);
  });

  it("(c) 速度 2・トリム 1..17・offset 4・逆再生、warm [6, 10): sourceIn は 0、4、12、sourceOut は全部 16", () => {
    const plan = build(
      one({ duration: 20, trimStart: 1, trimEnd: 17, speed: 2, timelineOffset: 4, isReversed: true }, { adjustmentLayers: [warmLayer("w", 6, 10)] }),
      S,
      { derived },
    );
    const segs = vsegs(plan);
    expect(ranges(segs)).toStrictEqual([[4, 6], [6, 10], [10, 12]]);
    expect(sourceIns(segs)).toStrictEqual([0, 4, 12]);
    expect(segs.map((s) => s.sourceOut)).toStrictEqual([16, 16, 16]);
    expect(plan.requires).toStrictEqual(["look.lut33"]);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-11
// ---------------------------------------------------------------------------------------------

describe("AE-11 被り・ギャップ・レガシー経路でも sourceIn が正しい", () => {
  it("(a) A=[0, 6) に B(offset 4)が被る。warm [8, 10): B は 6/8、8/10、10/12 で sourceIn は 2、4、6", () => {
    const plan = build(
      proj([clip("A", { duration: 6, trimEnd: 6 }), clip("B", { timelineOffset: 4 })], { adjustmentLayers: [warmLayer("w", 8, 10)] }),
      S,
    );
    const segs = segsOf(plan, "B");
    expect(ranges(segs)).toStrictEqual([[6, 8], [8, 10], [10, 12]]);
    expect(sourceIns(segs)).toStrictEqual([2, 4, 6]);
    expect(segs.map((s) => s.sourceOut)).toStrictEqual([8, 8, 8]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, null]);
  });

  it("(b) ギャップ: A=[0, 3)、C=[5, 8)、warm [2, 6)", () => {
    const plan = build(
      proj([clip("A", { duration: 3, trimEnd: 3 }), clip("C", { duration: 3, trimEnd: 3, timelineOffset: 5 })], { adjustmentLayers: [warmLayer("w", 2, 6)] }),
      S,
    );
    expect(ranges(segsOf(plan, "A"))).toStrictEqual([[0, 2], [2, 3]]);
    expect(lookIds(segsOf(plan, "A"))).toStrictEqual([null, WARM]);
    expect(ranges(segsOf(plan, "C"))).toStrictEqual([[5, 6], [6, 8]]);
    expect(lookIds(segsOf(plan, "C"))).toStrictEqual([WARM, null]);
  });

  it("(c) レガシー経路(tracks: [])でも 3 セグメントに分かれ、clipId は全部プロジェクトの id", () => {
    const p = project({ tracks: [], duration: 10, trimEnd: 10, adjustmentLayers: [warmLayer("w", 2, 6)] });
    const plan = build(p, S);
    const segs = vsegs(plan);
    expect(segs).toHaveLength(3);
    expect(segs.map((s) => s.clipId)).toStrictEqual(["project", "project", "project"]);
    expect(ranges(segs)).toStrictEqual([[0, 2], [2, 6], [6, 10]]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, null]);
    expect(sourceIns(segs)).toStrictEqual([0, 2, 6]);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-12
// ---------------------------------------------------------------------------------------------

describe("AE-12 音声・テキスト・ステッカーは変わらない", () => {
  const rich = (layers?: unknown) =>
    project({
      tracks: [vt([clip("c")]), track("audio", [clip("a1", { sourceUri: "file:///music.m4a", duration: 6, trimEnd: 6 })], { id: "a1" })],
      bgmTrack: { id: "bgm1", title: "bgm", category: "x", uri: "file:///bgm.m4a", duration: 30, volume: 0.5 },
      voiceOvers: [{ uri: "file:///vo.m4a", startTime: 1, duration: 2, volume: 1 }],
      textOverlays: [{
        id: "t1", text: "hello", fontSize: 10, color: "#fff", position: "center", bold: false, italic: false,
        x: 25, y: 50, rotation: 0, startTime: 0, endTime: 5,
      }],
      stickers: [{ id: "s1", emoji: "⭐", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 5 }],
      ...(layers === undefined ? {} : { adjustmentLayers: layers }),
    });

  it("audioLayers / texts / stickers / output.durationSec / videoLayers[0].id がレイヤーなしと一致し、video は 3 セグメント", () => {
    const plain = build(rich(), S);
    const plan = build(rich([warmLayer("w", 2, 6)]), S);
    expect(plain.audioLayers.length).toBeGreaterThan(1);
    expect(plain.texts).toHaveLength(1);
    expect(plain.stickers).toHaveLength(1);
    expect(JSON.stringify(plan.audioLayers)).toBe(JSON.stringify(plain.audioLayers));
    expect(JSON.stringify(plan.texts)).toBe(JSON.stringify(plain.texts));
    expect(JSON.stringify(plan.stickers)).toBe(JSON.stringify(plain.stickers));
    expect(plan.output.durationSec).toBe(plain.output.durationSec);
    expect(plan.videoLayers[0].id).toBe(plain.videoLayers[0].id);
    const clipAudio = plan.audioLayers.filter((l: any) => l.kind === "clip");
    expect(clipAudio.length).toBeGreaterThan(0);
    for (const l of clipAudio) expect(l.segments).toHaveLength(1);
    expect(vsegs(plan)).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-13
// ---------------------------------------------------------------------------------------------

describe("AE-13 複合クリップは展開後の葉を分割する", () => {
  const a = clip("ca", { duration: 2, trimEnd: 2, timelineOffset: 2 });
  const b = clip("cb", { duration: 2, trimEnd: 2, timelineOffset: 4 });

  it("展開後の葉セグメントをタイムライン時刻で分割し、flatten 済みプロジェクトと JSON 一致", () => {
    const nested = nestClips([vt([a, b])], "v1", ["ca", "cb"], { id: "compound" });
    expect(nested.ok).toBe(true);
    if (!nested.ok) return;

    const plain = build(project({ tracks: nested.tracks }), S);
    const [s0, s1] = vsegs(plain);
    expect(vsegs(plain)).toHaveLength(2);
    const layers = [warmLayer("w", (s0.start + s0.end) / 2, (s1.start + s1.end) / 2)];

    const nestedProject = project({ tracks: nested.tracks, adjustmentLayers: layers });
    const plan = build(nestedProject, S);
    const segs = vsegs(plan);
    expect(segs).toHaveLength(4);
    expect(segs.map((s) => s.clipId)).toStrictEqual([s0.clipId, s0.clipId, s1.clipId, s1.clipId]);
    expect(lookIds(segs)).toStrictEqual([null, WARM, WARM, null]);
    expect(segs[1].end).toBe(segs[2].start);

    const flatProject = project({ tracks: flattenCompoundClips(nested.tracks), adjustmentLayers: layers });
    expect(JSON.stringify(plan)).toBe(JSON.stringify(build(flatProject, S)));
  });
});

// ---------------------------------------------------------------------------------------------
// AE-14
// ---------------------------------------------------------------------------------------------

describe("AE-14 ルックは 8 種類までで、9 種類目は LUT_LIMIT", () => {
  const brightnessLayers = (n: number, over: (i: number) => Record<string, unknown> = () => ({})) =>
    Array.from({ length: n }, (_, i) =>
      layer(`b${i}`, i, i + 1, { colorAdjustments: adj({ brightness: 10 * (i + 1) }), ...over(i) }));
  const ten = (layers: unknown) => proj([clip("c", { duration: 10, trimEnd: 10 })], { adjustmentLayers: layers });

  it("8 件は成功し、luts は 8 個、セグメントは 9 つ", () => {
    const plan = build(ten(brightnessLayers(8)), S);
    expect(Object.keys(plan.luts)).toHaveLength(8);
    expect(vsegs(plan)).toHaveLength(9);
  });

  it("9 件は PlanError LUT_LIMIT で missing は undefined", () => {
    const error = thrown(() => build(ten(brightnessLayers(9)), S));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("LUT_LIMIT");
    expect(error.missing).toBeUndefined();
  });

  it("9 件で 9 件目の brightness を 10 にすると成功(luts は 8 個、セグメントは 10)", () => {
    const layers = brightnessLayers(9, (i) => (i === 8 ? { colorAdjustments: adj({ brightness: 10 }) } : {}));
    const plan = build(ten(layers), S);
    expect(Object.keys(plan.luts)).toHaveLength(8);
    expect(vsegs(plan)).toHaveLength(10);
  });

  it("9 件で 9 件目を非表示にすると成功", () => {
    const layers = brightnessLayers(9, (i) => (i === 8 ? { isVisible: false } : {}));
    const plan = build(ten(layers), S);
    expect(Object.keys(plan.luts)).toHaveLength(8);
    expect(vsegs(plan)).toHaveLength(9);
  });

  it('9 件で omit ["look.lut33"] は投げず、レイヤーなしの同じ omit と JSON 一致', () => {
    const omit = ["look.lut33"];
    expect(() => build(ten(brightnessLayers(9)), S, { omit })).not.toThrow();
    expect(JSON.stringify(build(ten(brightnessLayers(9)), S, { omit }))).toBe(JSON.stringify(build(ten(undefined), S, { omit })));
  });

  it("クリップなし + 9 件は EMPTY_TIMELINE、逆再生(derived なし)+ 9 件は DERIVED_MISSING", () => {
    const emptyPlain = project({ tracks: [], trimStart: 0, trimEnd: 0 });
    expect(thrown(() => build(emptyPlain, S)).code).toBe("EMPTY_TIMELINE");
    const empty = thrown(() => build(withLayers(emptyPlain, brightnessLayers(9)), S));
    expect(empty).toBeInstanceOf(PlanError);
    expect(empty.code).toBe("EMPTY_TIMELINE");

    const reversed = proj([clip("c", { duration: 10, trimEnd: 10, isReversed: true })], { adjustmentLayers: brightnessLayers(9) });
    const missing = thrown(() => build(reversed, S));
    expect(missing).toBeInstanceOf(PlanError);
    expect(missing.code).toBe("DERIVED_MISSING");
  });

  it("formatExportError(LUT_LIMIT) が §4.10 の 4 値と toEqual", () => {
    expect(formatExportError(new PlanError("LUT_LIMIT" as never))).toEqual({
      title: "色の設定が多すぎます",
      message: "1 本の動画で使える色の組み合わせは 8 種類までです。",
      recoveryHint: "調整レイヤーを減らすか、同じ設定にそろえてから、もう一度お試しください。",
      canRetry: false,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// AE-15
// ---------------------------------------------------------------------------------------------

describe("AE-15 正準形とキー順、純粋性", () => {
  const CANONICAL = ["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit", "transitionIn", "geom", "keyframes", "look", "freeze"];
  const nullish = (value: unknown): boolean =>
    value === null || value === undefined || (typeof value === "object" && Object.values(value as object).some(nullish));

  it("セグメントのキー順が §4.4 の順で、luts のキー順が初出順", () => {
    const plan = build(ae04(), S);
    for (const s of vsegs(plan)) {
      const keys = Object.keys(s);
      const positions = keys.map((k) => CANONICAL.indexOf(k));
      expect(positions.every((i) => i >= 0), keys.join(",")).toBe(true);
      expect([...positions].sort((x, y) => x - y)).toStrictEqual(positions);
    }
    const firstSeen: string[] = [];
    for (const id of lookIds(vsegs(plan))) if (id !== null && !firstSeen.includes(id)) firstSeen.push(id);
    expect(Object.keys(plan.luts)).toStrictEqual(firstSeen);
    expect(firstSeen).toHaveLength(5);
  });

  it("output と root のキー順が filter: warm 100 だけのプロジェクトのプランと同じ", () => {
    const plan = build(ae04(), S);
    const reference = build(proj([clip("c", { duration: 10, trimEnd: 10 })], { filter: filt("warm") }), S);
    expect(Object.keys(plan.output)).toStrictEqual(Object.keys(reference.output));
    expect(Object.keys(plan)).toStrictEqual(Object.keys(reference));
  });

  it("各 luts エントリは size 33、format u8rgb、data 143,748 文字で、lutId はデコードしたバイト列の SHA-256", () => {
    const plan = build(ae04(), S);
    const ids = Object.keys(plan.luts);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      const entry = plan.luts[id];
      expect(entry.size).toBe(33);
      expect(entry.format).toBe("u8rgb");
      expect(entry.data).toHaveLength(143_748);
      expect(id).toBe(sha256(Buffer.from(entry.data, "base64")));
    }
  });

  it("予約キー・余計なキー・null / undefined が無い", () => {
    const plan = build(ae04(), S);
    expect(hasKey(plan, "adjustments")).toBe(false);
    for (const s of vsegs(plan)) {
      for (const key of ["kind", "blend", "chroma"]) expect(hasKey(s, key), key).toBe(false);
    }
    expect(nullish(plan)).toBe(false);
  });

  it("JSON の往復で変わらない", () => {
    const plan = build(ae04(), S);
    expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
  });

  it("深く凍結した入力で投げず、入力を変更せず、2 回のビルドが等しい", () => {
    const input = deepFreeze(ae04());
    const before = JSON.stringify(input);
    let first: any;
    expect(() => { first = build(input, S); }).not.toThrow();
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.stringify(build(input, S))).toBe(JSON.stringify(first));
    expect(build(input, S)).toStrictEqual(first);
    expect(vsegs(first)).toHaveLength(6);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-16
// ---------------------------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FEATURE_TRANSFORM_PROPS = new Set(["x", "y", "scale", "rotation"]);

function assertWire(plan: any, label: string): void {
  const segs: any[] = plan.videoLayers.flatMap((l: any) => l.segments);
  let previousEnd = Number.NEGATIVE_INFINITY;
  for (const s of segs) {
    const at = `${label} ${s.clipId}[${s.start},${s.end})`;
    expect(s.start >= previousEnd, `${at} start >= previous end ${previousEnd}`).toBe(true);
    expect(s.end > s.start, `${at} end > start`).toBe(true);
    expect(s.sourceIn >= 0, `${at} sourceIn >= 0 (${s.sourceIn})`).toBe(true);
    expect(s.sourceOut > s.sourceIn, `${at} sourceOut > sourceIn`).toBe(true);
    expect(s.speed > 0, `${at} speed > 0`).toBe(true);
    if (hasKey(s, "freeze")) {
      const held = s.sourceIn + (s.freeze.at - s.start) * s.speed;
      expect(s.freeze.at >= 0, `${at} freeze.at >= 0`).toBe(true);
      expect(s.freeze.at < s.end, `${at} freeze.at < end`).toBe(true);
      expect(held >= 0 && held <= 86400, `${at} held source ${held}`).toBe(true);
    }
    if (hasKey(s, "transitionIn")) {
      expect(s.transitionIn.durationSec > 0, `${at} fade > 0`).toBe(true);
      expect(s.transitionIn.durationSec <= s.end - s.start, `${at} fade <= length`).toBe(true);
    }
    previousEnd = s.end;
  }

  const referenced = new Set<string>(segs.filter((s) => hasKey(s, "look")).map((s) => s.look.lutId));
  if (referenced.size === 0) {
    expect(hasKey(plan, "luts"), `${label} luts without look`).toBe(false);
  } else {
    const ids = Object.keys(plan.luts);
    expect(ids.length >= 1 && ids.length <= 8, `${label} luts count ${ids.length}`).toBe(true);
    expect([...ids].sort(), `${label} luts == referenced`).toStrictEqual([...referenced].sort());
    for (const id of ids) expect(id, `${label} lutId hash`).toBe(sha256(Buffer.from(plan.luts[id].data, "base64")));
  }

  const used = new Set<string>();
  for (const s of segs) {
    if (s.geom?.crop) used.add("geom.crop");
    if (s.geom?.flipH || s.geom?.flipV) used.add("geom.flip");
    for (const k of s.keyframes ?? []) used.add(k.prop === "opacity" ? "key.opacity" : FEATURE_TRANSFORM_PROPS.has(k.prop) ? "key.transform" : "?");
    if (hasKey(s, "look")) used.add("look.lut33");
    if (hasKey(s, "freeze")) used.add("time.freeze");
    if (hasKey(s, "transitionIn")) used.add("trans.fade");
  }
  if (Array.isArray(plan.stickers) && plan.stickers.length > 0) used.add("overlay.sticker");
  const expectedRequires = [...used].sort();
  if (expectedRequires.length === 0) {
    expect(plan.version, `${label} version`).toBe(1);
    expect(hasKey(plan, "requires"), `${label} requires`).toBe(false);
  } else {
    expect(plan.version, `${label} version`).toBe(2);
    expect(plan.requires, `${label} requires`).toStrictEqual(expectedRequires);
  }
  expect(hasKey(plan, "adjustments"), `${label} adjustments`).toBe(false);
}

describe("AE-16 どの入力でもネイティブのパーサー規則を満たす", () => {
  const rnd = mulberry32(0xae16);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)];
  const round3 = (x: number) => Math.round(x * 1000) / 1000;
  const SPEEDS = [0.25, 0.5, 1, 1.7, 2, 3] as const;
  const FILTERS = ["warm", "mono", "cool"] as const;

  type Sample = { index: number; project: VideoProject; layers: AdjustmentLayer[] };
  const samples: Sample[] = [];
  for (let index = 0; index < 200; index++) {
    const count = 1 + Math.floor(rnd() * 4);
    const clips: TimelineClip[] = [];
    let cursor = 0;
    for (let c = 0; c < count; c++) {
      const speed = pick(SPEEDS);
      const trimStart = round3(rnd() * 2);
      const trimEnd = round3(trimStart + 0.7 + Math.floor(rnd() * 11) * 0.3);
      const length = (trimEnd - trimStart) / speed;
      const timelineOffset = round3(Math.max(0, cursor + pick([-1.1, -0.4, 0, 0, 0.7, 1.3])));
      cursor = timelineOffset + length;
      const over: Record<string, unknown> = {
        duration: round3(trimEnd + 1), trimStart, trimEnd, timelineOffset, speed,
      };
      if (c > 0 && rnd() < 0.35) over.transition = { type: "fade", duration: pick([0.2, 0.5, 1, 1.5]) };
      if (rnd() < 0.25) over.freezeFrameAt = round3(rnd() * length);
      if (rnd() < 0.25) {
        over.keyframes = [
          { id: "k1", time: 0, property: "opacity", value: 100, easing: "linear" },
          { id: "k2", time: round3(length * 0.6), property: "opacity", value: 30, easing: "linear" },
        ];
      }
      if (rnd() < 0.2) over.isReversed = true;
      clips.push(clip(`c${c}`, over));
    }
    const total = Math.max(cursor, 1) + 1;
    const layerCount = Math.floor(rnd() * 7);
    const layers: AdjustmentLayer[] = [];
    for (let l = 0; l < layerCount; l++) {
      const startTime = round3(rnd() * total);
      const endTime = round3(startTime + 0.01 + rnd() * (total / 2));
      layers.push(layer(`l${l}`, startTime, endTime, { filter: filt(pick(FILTERS)), isVisible: rnd() < 0.9 }));
    }
    samples.push({ index, project: proj(clips), layers });
  }

  const derived = (r: { inUs: number; outUs: number }) => `file:///derived-${r.inUs}-${r.outUs}.mp4`;
  const buildWith = (p: VideoProject) => build(p, S, { derived });

  it("200 個のサンプルすべてで規則・区間・音声・非表示の不変条件が成り立つ", () => {
    let grew = 0;
    for (const { index, project: base, layers } of samples) {
      const label = `sample ${index}`;
      const plain = buildWith(base);
      const plan = buildWith(withLayers(base, layers));
      assertWire(plan, label);

      const byClip = (p: any) => {
        const map = new Map<string, any[]>();
        for (const s of vsegs(p)) map.set(s.clipId, [...(map.get(s.clipId) ?? []), s]);
        return map;
      };
      const before = byClip(plain);
      const after = byClip(plan);
      expect([...after.keys()], `${label} clips`).toStrictEqual([...before.keys()]);
      for (const [clipId, original] of before) {
        const runs = after.get(clipId)!;
        expect(runs[0].start, `${label} ${clipId} first start`).toBe(original[0].start);
        expect(runs[runs.length - 1].end, `${label} ${clipId} last end`).toBe(original[original.length - 1].end);
        for (let k = 0; k + 1 < runs.length; k++) expect(runs[k].end, `${label} ${clipId} seam ${k}`).toBe(runs[k + 1].start);
        if (runs.length >= 2) {
          for (const r of runs) expect(r.end - r.start >= MIN, `${label} ${clipId} run length ${r.end - r.start}`).toBe(true);
          const fade = original[0].transitionIn?.durationSec ?? 0;
          expect(runs[0].end - runs[0].start >= fade, `${label} ${clipId} first run vs fade ${fade}`).toBe(true);
        }
      }
      if (vsegs(plan).length > vsegs(plain).length) grew++;

      expect(JSON.stringify(plan.audioLayers), `${label} audio`).toBe(JSON.stringify(plain.audioLayers));
      const hidden = layers.map((l) => ({ ...l, isVisible: false }));
      expect(JSON.stringify(buildWith(withLayers(base, hidden))), `${label} hidden`).toBe(JSON.stringify(plain));
    }
    expect(grew, "セグメント数がレイヤーなしより多いサンプル").toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------------------------
// AE-17
// ---------------------------------------------------------------------------------------------

describe("AE-17 寄せの対象外では全フレームのルックが一致する", () => {
  const layers = [
    warmLayer("X", 1, 3),
    layer("Y", 2.5, 6, { colorAdjustments: adj({ brightness: 40 }) }),
    layer("Z", 7, 9, { filter: filt("mono") }),
  ];
  const p = () =>
    proj(
      [
        clip("A", { duration: 4, trimEnd: 4 }),
        clip("B", { duration: 6, trimEnd: 6, timelineOffset: 4, transition: { type: "fade", duration: 0.5 } }),
      ],
      { adjustmentLayers: layers },
    );

  it("セグメントは 8 つ、luts は 4 個", () => {
    const plan = build(p(), S);
    expect(vsegs(plan)).toHaveLength(8);
    expect(Object.keys(plan.luts)).toHaveLength(4);
  });

  it("n = 0..299 の各フレーム t = n / 30 で、含むセグメントのルックが resolveAdjustmentAtTime → bakeProjectLook と一致", () => {
    const project0 = p();
    const plan = build(project0, S);
    const segs = vsegs(plan);
    const cache = new Map<string, string | null>();
    const expectedLook = (t: number): string | null => {
      const r = resolveAdjustmentAtTime(layers, t, { filter: project0.filter, colorAdjustments: project0.colorAdjustments });
      const key = JSON.stringify([r.filter, r.colorAdjustments]);
      if (!cache.has(key)) cache.set(key, bakeProjectLook(r.filter, r.colorAdjustments)?.lutId ?? null);
      return cache.get(key)!;
    };
    for (let n = 0; n < 300; n++) {
      const t = n / 30;
      const containing = segs.filter((s) => s.start <= t && t < s.end);
      expect(containing, `frame ${n} (t=${t})`).toHaveLength(1);
      const actual = hasKey(containing[0], "look") ? containing[0].look.lutId : null;
      expect(actual, `frame ${n} (t=${t})`).toBe(expectedLook(t));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// AE-18
// ---------------------------------------------------------------------------------------------

describe("AE-18 未対応ネイティブとの交渉は look.lut33 で行われる", () => {
  type NativeResult = { uri: string; durationSec: number };
  function harness(capabilities: string[]) {
    const exportCalls: { planJson: string; outputUri: string }[] = [];
    let jobSeq = 0;
    let outSeq = 0;
    const native = {
      capabilities,
      export(planJson: string, outputUri: string): Promise<NativeResult> {
        exportCalls.push({ planJson, outputUri });
        return Promise.resolve({ uri: outputUri, durationSec: 5 });
      },
      cancel: () => Promise.resolve(),
      addListener: () => ({ remove() {} }),
    } as unknown as NativeExportModule;
    const deps = {
      native,
      buildPlan: (...args: unknown[]) => (build as (...a: unknown[]) => unknown)(...args),
      requestSavePermission: () => Promise.resolve(true),
      newJobId: () => `job-${++jobSeq}`,
      newOutputUri: () => `file:///cache/export_${++outSeq}.mp4`,
      sweepStale: () => Promise.resolve(),
      deleteFile: () => Promise.resolve(),
      saveToLibrary: () => Promise.resolve("asset://saved/1"),
    } as unknown as ExportDeps;
    const runner = createExportRunner(deps);
    const run = runner.run as unknown as (p: unknown, s: unknown, onProgress: (e: unknown) => void, opts?: unknown) => Promise<string>;
    return { exportCalls, run: (p: VideoProject, opts?: unknown) => run(p, S, () => undefined, opts) };
  }
  const target = () => one({}, { adjustmentLayers: [warmLayer("w", 2, 6)] });

  it("look.lut33 が無い native は ExportUnsupportedError(missing: [look.lut33])で、native の export は呼ばれない", async () => {
    const h = harness(["geom.crop", "geom.flip"]);
    const error = await h.run(target()).then(
      () => { throw new Error("expected rejection but promise resolved"); },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ExportError);
    expect(error).toBeInstanceOf(ExportUnsupportedError);
    expect((error as ExportUnsupportedError).missing).toStrictEqual(["look.lut33"]);
    expect(h.exportCalls).toHaveLength(0);
  });

  it('omit: ["look.lut33"] で再実行すると export が 1 回呼ばれ、planJson は version 1・luts も look も無い 1 セグメント', async () => {
    const h = harness(["geom.crop", "geom.flip"]);
    await expect(h.run(target(), { omit: ["look.lut33"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    const sent = JSON.parse(h.exportCalls[0].planJson);
    expect(sent.version).toBe(1);
    expect(hasKey(sent, "luts")).toBe(false);
    expect(JSON.stringify(sent)).not.toContain('"look"');
    expect(sent.videoLayers[0].segments).toHaveLength(1);
  });

  it("look.lut33 がある native は export が 1 回呼ばれ、planJson の video セグメントは 3 つ", async () => {
    const h = harness(["geom.crop", "geom.flip", "look.lut33"]);
    await expect(h.run(target())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    const sent = JSON.parse(h.exportCalls[0].planJson);
    expect(sent.videoLayers[0].segments).toHaveLength(3);
    expect(sent.requires).toContain("look.lut33");
  });
});

// ---------------------------------------------------------------------------------------------
// AE-19
// ---------------------------------------------------------------------------------------------

describe("AE-19 停止フレームのプレビュー用プランは変わらない", () => {
  const preview = (p: VideoProject) =>
    JSON.stringify(build(p, PREVIEW_SETTINGS as unknown as ExportSettings, { omit: PREVIEW_OMIT as unknown as readonly string[] }));
  const strip = (p: VideoProject) => withLayers(p, undefined);

  it("AE-04 のプロジェクト", () => {
    expect(preview(ae04())).toBe(preview(strip(ae04())));
  });

  it("AE-07 (c) のプロジェクト", () => {
    expect(preview(ae07c())).toBe(preview(strip(ae07c())));
  });
});
