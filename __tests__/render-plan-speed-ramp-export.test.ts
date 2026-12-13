/**
 * RenderPlan: クリップ `speedRamp` の書き出し反映(1A)。SR-01〜SR-23。
 * 正本: .omc/plans/render-plan-speed-ramp-export-spec.md §3 / §4 / §5 / §8
 *
 * FROZEN SUITE: この suite は実装を読まずに、SPEC と既存の公開関数だけを根拠に書かれている。
 * 実装者はこのファイルを編集しない。落ちるテストは実装側を直す。
 * 基準そのものが誤っていると判断したら、編集せずに SPEC 修正を依頼する(R3 の基準修正手順)。
 *
 * 基準コミットで通るのは SR-01 と SR-23(回帰ガード)だけ。他の基準は少なくとも 1 件の it が落ちる。
 *
 * 新しい公開シンボルは import しない。0.125(最小ピース長)、64(ピース上限)、15(誤差係数)はリテラルで書く。
 * 「参照実装」(refPlan / refKept)は §4.3〜4.4 の式をテスト内に独立に書き起こしたもので、
 * SPEC §8.2 の手計算ピース数が式と一致することをロック前に確認するために置く(§8.1)。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { flattenCompoundClips, nestClips } from "../lib/compound-clips";
import type { TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import { createExportRunner } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import type { ExportSettings } from "../lib/export-service";
import { PREVIEW_OMIT, PREVIEW_SETTINGS } from "../lib/preview/paused-frame";
import { buildRenderPlan, heldSourceUs, opacityAt, PlanError, transitionPrior } from "../lib/render-plan";
import {
  computeSpeedRampDuration,
  effectiveAverageSpeed,
  evaluateSpeedAt,
  mapSourceToTimelineTime,
  mapTimelineToSourceTime,
  sanitizeSpeedRamp,
  SPEED_RAMP_PRESETS,
} from "../lib/speed-ramp";
import type { SpeedRamp } from "../lib/speed-ramp";
import { clipEndTime } from "../lib/timeline-seek";

// ---------------------------------------------------------------------------------------------
// 共通ヘルパー(SPEC §8.1)
// ---------------------------------------------------------------------------------------------

type BuildOpts = {
  omit?: readonly string[] | "v2";
  derived?: (request: { uri: string; inUs: number; outUs: number }) => string | undefined;
};
const build = buildRenderPlan as unknown as (project: VideoProject, settings: ExportSettings, opts?: BuildOpts) => any;

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };

const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** 差が 1e-9 以下(SPEC の near)。 */
function near(actual: number, expected: number, label = ""): void {
  expect(Math.abs(actual - expected), `${label} actual ${actual} vs expected ${expected}`).toBeLessThanOrEqual(1e-9);
}

function project(over: Record<string, unknown> = {}): VideoProject {
  return {
    id: "project",
    title: "speed ramp export",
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
const at = (clips: TimelineClip[], over: Partial<TimelineTrack> = {}) => track("audio", clips, { id: "a1", ...over });

/** 1 本の video トラックに clip を並べたプロジェクト。 */
const proj = (clips: TimelineClip[], over: Record<string, unknown> = {}) => project({ tracks: [vt(clips)], ...over });
/** クリップ "c"(既定 [0, 8))1 つのプロジェクト。 */
const one = (clipOver: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
  proj([clip("c", clipOver)], over);

const preset = (id: string): SpeedRamp => {
  const found = SPEED_RAMP_PRESETS.find((p) => p.id === id);
  if (!found) throw new Error(`unknown preset ${id}`);
  return { preset: found.id, points: found.points.map((p) => ({ ...p })) };
};
const LIN: SpeedRamp = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
const custom = (pts: [number, number][]): SpeedRamp => ({
  preset: "custom",
  points: pts.map(([position, speed]) => ({ position, speed })),
});
const JUMP_IN = preset("jump-in");

const vsegs = (plan: any): any[] => plan.videoLayers[0].segments;
const segsOf = (plan: any, clipId: string): any[] => vsegs(plan).filter((s) => s.clipId === clipId);
const clipAudio = (plan: any): any[] =>
  plan.audioLayers.filter((l: any) => l.kind === "clip").flatMap((l: any) => l.segments);
const iv = (s: any) => ({ start: s.start, end: s.end, sourceIn: s.sourceIn, sourceOut: s.sourceOut, speed: s.speed });
const jsonOf = (p: VideoProject, opts?: BuildOpts) => JSON.stringify(build(p, S, opts));

/** ランプなし(= clip.speed のみ)で同じクリップを出したプランの video セグメント。 */
const plainJumpIn = (over: Record<string, unknown> = {}, ramp: SpeedRamp = JUMP_IN) =>
  vsegs(build(one({ speedRamp: ramp, ...over }), S));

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

const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const adj = (over: Record<string, unknown> = {}) => ({ ...ZERO10, ...over });
const filt = (id: string, intensity = 100) => ({ id, name: id, intensity });
function layer(id: string, startTime: number, endTime: number, over: Record<string, unknown> = {}) {
  return { id, label: `調整 ${id}`, startTime, endTime, isVisible: true, filter: null, colorAdjustments: adj(), ...over };
}
const warmLayer = (id: string, a: number, b: number) => layer(id, a, b, { filter: filt("warm") });
const withLayers = (p: VideoProject, layers: unknown) => ({ ...p, adjustmentLayers: layers }) as unknown as VideoProject;

/** 隣接セグメントの連続性(end/start と sourceOut/sourceIn が同一値)と、速度関係(尺 = 素材長 / speed)。 */
function assertChain(segs: any[], label: string): void {
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k];
    const relation = Math.abs(s.end - s.start - (s.sourceOut - s.sourceIn) / s.speed);
    expect(relation, `${label} seg ${k} speed relation`).toBeLessThanOrEqual(1e-9);
    if (k > 0) {
      expect(s.start, `${label} seg ${k} start == prev end`).toBe(segs[k - 1].end);
      expect(s.sourceIn, `${label} seg ${k} sourceIn == prev sourceOut`).toBe(segs[k - 1].sourceOut);
    }
  }
}

/**
 * 調整レイヤーで分割されたセグメントは、親セグメントの sourceOut をそのまま持つ(AE-03 が [8, 8, 8] で固定済み。
 * ネイティブは sourceOut を min(sourceOut, sourceIn + (end − start) × speed) に正規化する: F-6)。
 * そのため分割を含む列では、正規化後の「有効な sourceOut」で連続性と速度関係を検査する。
 */
const effectiveOut = (s: any) => Math.min(s.sourceOut, s.sourceIn + (s.end - s.start) * s.speed);
function assertEffectiveChain(segs: any[], label: string): void {
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k];
    expect(s.sourceOut >= s.sourceIn + (s.end - s.start) * s.speed - 1e-9, `${label} seg ${k} sourceOut reaches the end`).toBe(true);
    if (k > 0) {
      expect(s.start, `${label} seg ${k} start == prev end`).toBe(segs[k - 1].end);
      near(s.sourceIn, effectiveOut(segs[k - 1]), `${label} seg ${k} sourceIn == prev effective sourceOut`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 参照実装(SPEC §4.3〜4.4 を独立に書き起こしたもの)。実装は読まない。
// ---------------------------------------------------------------------------------------------

type RefGroup = { from: number; to: number; flat: boolean; want: number; n: number };

function refPlan(span: number, ramp: SpeedRamp) {
  const P = sanitizeSpeedRamp(ramp)!.points;
  const m = P.length - 1;
  const D = computeSpeedRampDuration(span, ramp);
  const E = (i: number) => (i === 0 ? 0 : i === m ? D : mapSourceToTimelineTime(P[i].position * span, span, ramp));

  const groups: RefGroup[] = [];
  for (let i = 1; i <= m; i++) {
    const flat = Math.abs(P[i].speed - P[i - 1].speed) <= 1e-9;
    const last = groups[groups.length - 1];
    if (flat && last?.flat) last.to = i;
    else groups.push({ from: i - 1, to: i, flat, want: 0, n: 0 });
  }
  for (const g of groups) {
    if (g.flat) {
      g.want = 1;
    } else {
      const T = E(g.to) - E(g.from);
      const rho = Math.abs(Math.log(P[g.to].speed / P[g.from].speed));
      const vSlow = Math.min(P[g.from].speed, P[g.to].speed);
      g.want = Math.max(1, Math.min(
        Math.ceil(Math.sqrt(15 * T * rho) - 1e-9),
        Math.floor(T * Math.min(8, 16 * vSlow) + 1e-9),
      ));
    }
  }
  const G = groups.length;
  const total = groups.reduce((sum, g) => sum + g.want, 0);
  const cuts: number[] = [];
  if (G > 64) {
    for (let k = 1; k <= 63; k++) cuts.push(D * (k / 64));
  } else {
    groups.forEach((g, gi) => {
      g.n = total <= 64 ? g.want : 1 + Math.floor(((g.want - 1) * (64 - G)) / (total - G));
      const T = E(g.to) - E(g.from);
      for (let j = 1; j < g.n; j++) cuts.push(E(g.from) + T * (j / g.n));
      if (gi < G - 1) cuts.push(E(g.to));
    });
  }
  return { P, D, E, groups, cuts };
}

function refKept(span: number, ramp: SpeedRamp, offset: number, sStart: number, d: number) {
  const { D, cuts } = refPlan(span, ramp);
  const sEnd = offset + D;
  const kept = [{ t: sStart, tau: sStart - offset }];
  for (const tau of cuts) {
    const t = offset + tau;
    if (!(t > sStart)) continue;
    const guard = kept.length === 1 ? Math.max(0.125, d) : 0.125;
    if (t - kept[kept.length - 1].t < guard) continue;
    if (sEnd - t < 0.125 || span - mapTimelineToSourceTime(tau, span, ramp) < 0.125) break;
    kept.push({ t, tau });
  }
  return { D, sEnd, kept };
}

/** §4.5 のピース(順再生、base = trimStart)。 */
function refSegments(span: number, ramp: SpeedRamp, o: { offset?: number; trimStart?: number; sStart?: number; d?: number } = {}) {
  const offset = o.offset ?? 0;
  const trimStart = o.trimStart ?? 0;
  const { sEnd, kept } = refKept(span, ramp, offset, o.sStart ?? offset, o.d ?? 0);
  return kept.map((k, i) => {
    const end = i + 1 < kept.length ? kept[i + 1].t : sEnd;
    const sourceIn = trimStart + mapTimelineToSourceTime(k.tau, span, ramp);
    const sourceOut = i + 1 < kept.length
      ? trimStart + mapTimelineToSourceTime(kept[i + 1].tau, span, ramp)
      : trimStart + span;
    return { start: k.t, end, sourceIn, sourceOut, speed: (sourceOut - sourceIn) / (end - k.t) };
  });
}
const refCount = (span: number, ramp: SpeedRamp, o: Parameters<typeof refSegments>[2] = {}) =>
  refSegments(span, ramp, o).length;

/** SR-05 の式。`segs` は offset 0 のプラン用で、trimStart / offset を引いて曲線上の位置を求める。 */
function assertAccuracy(segs: any[], span: number, ramp: SpeedRamp, label: string, trimStart = 0, offset = 0): void {
  for (const [k, s] of segs.entries()) {
    for (let step = 1; step <= 9; step++) {
      const t = s.start + (step / 10) * (s.end - s.start);
      const pw = s.sourceIn + (t - s.start) * s.speed;
      const sigma = trimStart + mapTimelineToSourceTime(t - offset, span, ramp);
      const v = evaluateSpeedAt(ramp, (sigma - trimStart) / span);
      expect(Math.abs(pw - sigma), `${label} seg ${k} u=${step / 10}`).toBeLessThanOrEqual((1 / 120) * 1.05 * v + 1e-9);
    }
  }
}

const D8 = (ramp: SpeedRamp) => computeSpeedRampDuration(8, ramp);
const T1 = 4 * Math.LN2;
const T2 = 1.2 * Math.log(3);

// ---------------------------------------------------------------------------------------------
// SR-01
// ---------------------------------------------------------------------------------------------

type Golden = { name: string; project: VideoProject; settings: ExportSettings; planJson: string };
const goldens = (file: string): Golden[] =>
  JSON.parse(readFileSync(join(__dirname, "fixtures", file), "utf8")).entries;

describe("SR-01 ランプなし・無効ランプはバイト一致", () => {
  const all = [...goldens("plan-v1-golden.json"), ...goldens("plan-v2-geom-golden.json")];
  const montage = preset("montage");
  const variants: [string, unknown][] = [
    ["キーなし", "__absent__"],
    ["undefined", undefined],
    ["null", null],
    ['"x"', "x"],
    ["preset none", { preset: "none", points: montage.points }],
    ["preset bogus", { preset: "bogus", points: montage.points }],
    ["custom 点なし", { preset: "custom", points: [] }],
    ["custom NaN 点だけ", { preset: "custom", points: [{ position: Number.NaN, speed: 1 }] }],
  ];
  const withRamp = (p: VideoProject, value: unknown): VideoProject =>
    ({
      ...p,
      tracks: (p.tracks ?? []).map((t) => ({
        ...t,
        clips: (t.clips ?? []).map((c) => (value === "__absent__" ? c : { ...c, speedRamp: value })),
      })),
    }) as unknown as VideoProject;

  it("フィクスチャは 8 entry 以上ある", () => {
    expect(all.length).toBeGreaterThanOrEqual(8);
  });

  it("全 entry × 全変種で JSON.stringify(plan) が planJson と一致する", () => {
    let checked = 0;
    for (const entry of all) {
      for (const [label, value] of variants) {
        expect(JSON.stringify(build(withRamp(entry.project, value), entry.settings)), `${entry.name}: ${label}`).toBe(
          entry.planJson,
        );
        checked++;
      }
    }
    expect(checked).toBe(all.length * variants.length);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-02
// ---------------------------------------------------------------------------------------------

describe("SR-02 プリセットごとのピース数と総尺", () => {
  const TABLE: [string, number, number[] | null][] = [
    ["montage", 21, [4, 6, 6, 5]],
    ["hero", 18, [6, 1, 7, 4]],
    ["bullet", 13, [1, 5, 1, 5, 1]],
    ["jump-in", 12, [6, 5, 1]],
    ["jump-out", 12, [1, 5, 6]],
    ["flash-in", 4, null],
  ];

  it("§8.2 の手計算ピース数は §4.3〜4.4 の式(参照実装)と一致する", () => {
    for (const [id, count, breakdown] of TABLE) {
      const ramp = preset(id);
      expect(refCount(8, ramp), `${id} 参照実装のピース数`).toBe(count);
      const { groups } = refPlan(8, ramp);
      if (breakdown) expect(groups.map((g) => g.n), `${id} 内訳`).toStrictEqual(breakdown);
      else expect(groups.map((g) => g.n), `${id} 名目`).toStrictEqual([1, 3, 1]);
    }
  });

  for (const [id, count, breakdown] of TABLE) {
    it(`${id}: video セグメント ${count} 本、総尺は computeSpeedRampDuration と一致`, () => {
      const ramp = preset(id);
      const c = clip("c", { speedRamp: ramp });
      const plan = build(proj([c]), S);
      const segs = vsegs(plan);
      expect(segs).toHaveLength(count);
      expect(segs[0].start).toBe(0);
      expect(segs[0].sourceIn).toBe(0);
      expect(segs[segs.length - 1].sourceOut).toBe(8);
      const D = computeSpeedRampDuration(8, ramp);
      expect(segs[segs.length - 1].end).toBe(D);
      expect(segs[segs.length - 1].end).toBe(clipEndTime(c));
      expect(plan.output.durationSec).toBe(D);
      expect(plan.version).toBe(1);
      expect(hasKey(plan, "requires")).toBe(false);

      if (breakdown) {
        const { groups, E } = refPlan(8, ramp);
        const counts = groups.map((g) => segs.filter((s) => s.start >= E(g.from) - 1e-9 && s.start < E(g.to) - 1e-9).length);
        expect(counts).toStrictEqual(breakdown);
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------
// SR-03
// ---------------------------------------------------------------------------------------------

describe("SR-03 境界は閉形式どおり", () => {
  it("参照実装のピース数: jump-in 12、LIN 8", () => {
    expect(refCount(8, JUMP_IN)).toBe(12);
    expect(refCount(8, LIN)).toBe(8);
  });

  it("(a) jump-in: k = 0..5 と j = 0..4 と末尾の閉形式", () => {
    const segs = vsegs(build(one({ speedRamp: JUMP_IN }), S));
    expect(segs).toHaveLength(12);
    for (let k = 0; k <= 5; k++) {
      near(segs[k].start, (T1 * k) / 6, `start[${k}]`);
      near(segs[k].sourceIn, 2 * (2 ** (k / 6) - 1), `sourceIn[${k}]`);
    }
    for (let j = 0; j <= 4; j++) {
      near(segs[6 + j].start, T1 + (T2 * j) / 5, `start[${6 + j}]`);
      near(segs[6 + j].sourceIn, 2 + 1.2 * (3 ** (j / 5) - 1), `sourceIn[${6 + j}]`);
    }
    near(segs[11].start, T1 + T2, "start[11]");
    near(segs[11].sourceIn, 4.4, "sourceIn[11]");
    near(segs[11].sourceOut, 8, "sourceOut[11]");
    near(segs[11].speed, 3, "speed[11]");
  });

  it("(b) LIN: 8 セグメントで start = j·ln2、sourceIn = 8·(2^(j/8) − 1)", () => {
    const segs = vsegs(build(one({ speedRamp: LIN }), S));
    expect(segs).toHaveLength(8);
    for (let j = 0; j < 8; j++) {
      near(segs[j].start, j * Math.LN2, `start[${j}]`);
      near(segs[j].sourceIn, 8 * (2 ** (j / 8) - 1), `sourceIn[${j}]`);
    }
    near(segs[7].end, 8 * Math.LN2, "end");
  });
});

// ---------------------------------------------------------------------------------------------
// SR-04
// ---------------------------------------------------------------------------------------------

describe("SR-04 連続性・速度関係・曲線上の境界", () => {
  const ramps: [string, SpeedRamp][] = [
    ...SPEED_RAMP_PRESETS.map((p): [string, SpeedRamp] => [p.id, preset(p.id)]),
    ["LIN", LIN],
  ];
  const shapes = [
    { name: "既定", over: {}, trimStart: 0, span: 8, offset: 0 },
    { name: "duration 20 / trim 1..17 / offset 4", over: { duration: 20, trimStart: 1, trimEnd: 17, timelineOffset: 4 }, trimStart: 1, span: 16, offset: 4 },
  ];

  for (const shape of shapes) {
    for (const [name, ramp] of ramps) {
      it(`${name} × ${shape.name}`, () => {
        const plan = build(one({ ...shape.over, speedRamp: ramp }), S);
        const segs = vsegs(plan);
        const label = `${name}/${shape.name}`;
        assertChain(segs, label);
        for (const [k, s] of segs.entries()) {
          expect(s.speed >= 0.25 - 1e-9 && s.speed <= 8 + 1e-9, `${label} seg ${k} speed ${s.speed}`).toBe(true);
          if (segs.length >= 2) {
            expect(s.end - s.start >= 0.125 - 1e-12, `${label} seg ${k} length ${s.end - s.start}`).toBe(true);
          }
          near(s.sourceIn, shape.trimStart + mapTimelineToSourceTime(s.start - shape.offset, shape.span, ramp), `${label} seg ${k} sourceIn`);
        }
        expect(segs[segs.length - 1].end).toBe(shape.offset + computeSpeedRampDuration(shape.span, ramp));
        expect(segs[0].start).toBe(shape.offset);
      });
    }
  }

  it("参照実装の分割自体が連続性・曲線上の境界を満たす(SPEC 式の自己検証)", () => {
    for (const shape of shapes) {
      for (const [name, ramp] of ramps) {
        const segs = refSegments(shape.span, ramp, { offset: shape.offset, trimStart: shape.trimStart });
        for (const [k, s] of segs.entries()) {
          if (segs.length >= 2) expect(s.end - s.start >= 0.125 - 1e-12, `${name} ref seg ${k}`).toBe(true);
          expect(s.speed >= 0.25 - 1e-9 && s.speed <= 8 + 1e-9, `${name} ref speed ${s.speed}`).toBe(true);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// SR-05
// ---------------------------------------------------------------------------------------------

describe("SR-05 ピース内の時刻ずれは 1/120 秒以内", () => {
  const cases: [string, SpeedRamp, number][] = [
    ["montage", preset("montage"), 8],
    ["hero", preset("hero"), 8],
    ["jump-in", preset("jump-in"), 8],
    ["jump-out", preset("jump-out"), 8],
    ["LIN", LIN, 8],
    ["bullet(32 秒)", preset("bullet"), 32],
    ["flash-in(32 秒)", preset("flash-in"), 32],
  ];

  for (const [name, ramp, len] of cases) {
    it(name, () => {
      const segs = vsegs(build(one({ duration: len, trimEnd: len, speedRamp: ramp }), S));
      expect(segs.length).toBeGreaterThanOrEqual(2);
      assertAccuracy(segs, len, ramp, name);
    });
  }

  it("参照実装の分割自体が誤差式を満たす(SPEC 式の自己検証)", () => {
    for (const [name, ramp, len] of cases) {
      assertAccuracy(refSegments(len, ramp), len, ramp, `ref ${name}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// SR-06
// ---------------------------------------------------------------------------------------------

describe("SR-06 平坦なランプは 1 本で、clip.speed は読まれない", () => {
  it("参照実装のピース数: 平坦 1、(c) 7", () => {
    expect(refCount(8, custom([[0, 2], [0.5, 2], [1, 2]]))).toBe(1);
    expect(refCount(8, custom([[0, 1], [0.25, 1], [0.5, 1], [1, 2]]))).toBe(7);
  });

  it("(a) 3 点すべて速度 2: 1 セグメント、end は 4", () => {
    const ramp = custom([[0, 2], [0.5, 2], [1, 2]]);
    const segs = vsegs(build(one({ speedRamp: ramp }), S));
    expect(segs).toHaveLength(1);
    expect(segs[0].end).toBe(computeSpeedRampDuration(8, ramp));
    near(segs[0].end, 4);
    near(segs[0].speed, 2);
  });

  it("(b) jump-in のクリップで clip.speed を 1 / 3 / NaN に変えても JSON が一致", () => {
    const a = jsonOf(one({ speedRamp: JUMP_IN, speed: 1 }));
    const b = jsonOf(one({ speedRamp: JUMP_IN, speed: 3 }));
    const c = jsonOf(one({ speedRamp: JUMP_IN, speed: Number.NaN }));
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(vsegs(JSON.parse(a))).toHaveLength(12);
  });

  it("(c) 点 (0,1),(0.25,1),(0.5,1),(1,2): 7 セグメントで先頭は speed 1・end 4", () => {
    const ramp = custom([[0, 1], [0.25, 1], [0.5, 1], [1, 2]]);
    const segs = vsegs(build(one({ speedRamp: ramp }), S));
    expect(segs).toHaveLength(7);
    near(segs[0].end, 4);
    near(segs[0].sourceOut, 4);
    near(segs[0].speed, 1);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-07
// ---------------------------------------------------------------------------------------------

describe("SR-07 短いスパンと短いクリップは結合される", () => {
  const flash = preset("flash-in");
  const E1 = 0.08;
  const T2f = (1.36 * Math.log(8)) / 7;

  it("参照実装のピース数: flash-in 4、0.1 秒の montage 1", () => {
    expect(refCount(8, flash)).toBe(4);
    expect(refCount(0.1, preset("montage"))).toBe(1);
  });

  it("(a) flash-in: 4 セグメントで start が E1 + T2·k/3", () => {
    const segs = vsegs(build(one({ speedRamp: flash }), S));
    expect(segs).toHaveLength(4);
    near(segs[0].start, 0);
    near(segs[1].start, E1 + T2f / 3);
    near(segs[2].start, E1 + (2 * T2f) / 3);
    near(segs[3].start, E1 + T2f);
    expect(segs[0].sourceIn).toBe(0);
    near(segs[0].sourceOut, mapTimelineToSourceTime(E1 + T2f / 3, 8, flash));
  });

  it("(b) duration / trimEnd 0.1 の montage: 1 セグメント", () => {
    const ramp = preset("montage");
    const segs = vsegs(build(one({ duration: 0.1, trimEnd: 0.1, speedRamp: ramp }), S));
    expect(segs).toHaveLength(1);
    expect(segs[0].end).toBe(computeSpeedRampDuration(0.1, ramp));
  });

  it("(c) (a) の全セグメント長が 0.125 以上", () => {
    const segs = vsegs(build(one({ speedRamp: flash }), S));
    expect(segs.length).toBeGreaterThan(1);
    for (const s of segs) expect(s.end - s.start >= 0.125 - 1e-12).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-08
// ---------------------------------------------------------------------------------------------

describe("SR-08 64 本上限と一様モード", () => {
  const ramp66 = custom(Array.from({ length: 66 }, (_, k): [number, number] => [k / 65, k % 2 === 0 ? 1 : 2]));
  const mid = custom([[0, 1], [0.5, 2], [1, 1]]);

  it("参照実装のピース数: 3 つとも 64", () => {
    expect(refCount(3600, LIN)).toBe(64);
    expect(refCount(3600, mid)).toBe(64);
    expect(refCount(65, ramp66)).toBe(64);
  });

  it("(a) LIN 3600 秒: 64 セグメントで start_k = D·k/64", () => {
    const segs = vsegs(build(one({ duration: 3600, trimEnd: 3600, speedRamp: LIN }), S));
    expect(segs).toHaveLength(64);
    const D = computeSpeedRampDuration(3600, LIN);
    for (let k = 0; k < 64; k++) near(segs[k].start, (D * k) / 64, `start[${k}]`);
    assertChain(segs, "SR-08a");
  });

  it("(b) 点 (0,1),(0.5,2),(1,1) 3600 秒: 64 セグメントで V[32] が中点", () => {
    const segs = vsegs(build(one({ duration: 3600, trimEnd: 3600, speedRamp: mid }), S));
    expect(segs).toHaveLength(64);
    near(segs[32].start, mapSourceToTimelineTime(1800, 3600, mid));
    assertChain(segs, "SR-08b");
  });

  it("(c) 66 点 65 秒: 64 セグメントで start_k = D·k/64", () => {
    const segs = vsegs(build(one({ duration: 65, trimEnd: 65, speedRamp: ramp66 }), S));
    expect(segs).toHaveLength(64);
    const D = computeSpeedRampDuration(65, ramp66);
    for (let k = 0; k < 64; k++) near(segs[k].start, (D * k) / 64, `start[${k}]`);
    assertChain(segs, "SR-08c");
  });
});

// ---------------------------------------------------------------------------------------------
// SR-09
// ---------------------------------------------------------------------------------------------

describe("SR-09 先行クリップに覆われても境界は動かない", () => {
  const bClip = () => clip("B", { timelineOffset: 4, speedRamp: JUMP_IN });
  const withA = (aEnd: number) => proj([clip("A", { duration: aEnd, trimEnd: aEnd }), bClip()]);
  const b = () => vsegs(build(proj([bClip()]), S));

  it("参照実装のピース数: (a) 8、(b) 7", () => {
    expect(refCount(8, JUMP_IN, { offset: 4, sStart: 6 })).toBe(8);
    expect(refCount(8, JUMP_IN, { offset: 4, sStart: 6.25 })).toBe(7);
  });

  it("B 単独は 12 セグメント", () => {
    expect(b()).toHaveLength(12);
  });

  it("(a) A = [0, 6): B は 8 セグメントで残りは b[5..11] と一致", () => {
    const base = b();
    const segs = segsOf(build(withA(6), S), "B");
    expect(segs).toHaveLength(8);
    expect(segs[0].start).toBe(6);
    near(segs[0].sourceIn, 2 * (Math.exp(0.5) - 1));
    expect(segs[0].end).toBe(base[4].end);
    expect(segs.slice(1).map(iv)).toEqual(base.slice(5).map(iv));
  });

  it("(b) A = [0, 6.25): B は 7 セグメント", () => {
    const base = b();
    const segs = segsOf(build(withA(6.25), S), "B");
    expect(segs).toHaveLength(7);
    expect(segs[0].start).toBe(6.25);
    expect(segs[0].end).toBe(base[5].end);
  });

  it("(c) A = [0, 20): video も clip 音声も A の 1 本だけ", () => {
    const plan = build(withA(20), S);
    expect(vsegs(plan)).toHaveLength(1);
    expect(vsegs(plan)[0].clipId).toBe("A");
    expect(clipAudio(plan)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-10
// ---------------------------------------------------------------------------------------------

describe("SR-10 クリップ音声はピースと同じ区間になる", () => {
  const same = (audio: any[], video: any[]) => {
    expect(audio).toHaveLength(video.length);
    for (const [k, v] of video.entries()) {
      for (const key of ["uri", "start", "end", "sourceIn", "sourceOut", "speed"]) {
        expect(audio[k][key], `seg ${k} ${key}`).toBe(v[key]);
      }
    }
  };

  it("(a) 12 セグメント、gain 0.25、preservePitch true", () => {
    const p = project({ tracks: [vt([clip("c", { speedRamp: JUMP_IN, volume: 0.5 })], { volume: 0.5 })] });
    const plan = build(p, S);
    expect(vsegs(plan)).toHaveLength(12);
    const audio = clipAudio(plan);
    same(audio, vsegs(plan));
    for (const a of audio) {
      expect(a.gain).toBeCloseTo(0.25, 12);
      expect(a.preservePitch).toBe(true);
    }
  });

  it("(b) リンク音声(同じ sourceUri の audio トラックのクリップ)は 12 セグメントで gain 0.4", () => {
    const linked = (videoOver: Record<string, unknown>) =>
      project({
        tracks: [
          vt([clip("c", videoOver)]),
          at([clip("link", { sourceUri: "file:///c.mp4", volume: 0.8 })], { volume: 0.5 }),
        ],
      });
    // フィクスチャの健全性(ランプなし): リンク音声が 1 本の clip 音声になり、audio トラック由来のレイヤーは出ない
    const guard = build(linked({}), S);
    expect(clipAudio(guard)).toHaveLength(1);
    expect(clipAudio(guard)[0].gain).toBeCloseTo(0.4, 12);
    expect(guard.audioLayers.filter((l: any) => l.kind === "audio")).toHaveLength(0);

    const p = linked({ speedRamp: JUMP_IN });
    const plan = build(p, S);
    const audio = clipAudio(plan);
    same(audio, vsegs(plan));
    expect(vsegs(plan)).toHaveLength(12);
    for (const a of audio) expect(a.gain).toBeCloseTo(0.4, 12);
    expect(plan.audioLayers.filter((l: any) => l.kind === "audio")).toHaveLength(0);
  });

  it("(c) video トラックが isMuted: video は 12 セグメント、clip 音声のレイヤーは無い", () => {
    // フィクスチャの健全性(ランプなし): ミュートなら clip 音声は出ず、ミュートなしなら出る
    expect(build(project({ tracks: [vt([clip("c")], { isMuted: true })] }), S).audioLayers.filter((l: any) => l.kind === "clip")).toHaveLength(0);
    expect(clipAudio(build(project({ tracks: [vt([clip("c")])] }), S))).toHaveLength(1);

    const p = project({ tracks: [vt([clip("c", { speedRamp: JUMP_IN })], { isMuted: true })] });
    const plan = build(p, S);
    expect(vsegs(plan)).toHaveLength(12);
    expect(plan.audioLayers.filter((l: any) => l.kind === "clip")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-11
// ---------------------------------------------------------------------------------------------

describe("SR-11 オーディオトラックのランプ、尺でのクランプ、レイヤー配置", () => {
  it("参照実装のピース数: (a) の素の 12 本、4 秒より前に始まるのは 11 本", () => {
    const pieces = refSegments(8, JUMP_IN);
    expect(pieces).toHaveLength(12);
    expect(pieces.filter((p) => p.start < 4)).toHaveLength(11);
  });

  it("(a) video [0, 4) と audio トラックの jump-in: a1 は 11 セグメントで 11 本目が 4 で切られる", () => {
    const mk = (mOver: Record<string, unknown>) =>
      project({ tracks: [vt([clip("v", { duration: 4, trimEnd: 4 })]), at([clip("m", mOver)])] });
    // フィクスチャの健全性(ランプなし): audio トラックのクリップは video の尺 4 で切られて 1 本
    const guard = build(mk({}), S).audioLayers.find((l: any) => l.id === "a1");
    expect(guard?.segments).toHaveLength(1);
    expect(guard.segments[0].end).toBe(4);

    const plan = build(mk({ speedRamp: JUMP_IN }), S);
    const layer1 = plan.audioLayers.find((l: any) => l.id === "a1");
    expect(layer1).toBeDefined();
    const segs = layer1.segments;
    expect(segs).toHaveLength(11);
    const base = plainJumpIn({ sourceUri: "file:///m.mp4" });
    expect(segs.slice(0, 10).map(iv)).toEqual(base.slice(0, 10).map(iv));
    expect(segs[10].start).toBe(base[10].start);
    expect(segs[10].end).toBe(4);
    near(segs[10].sourceOut, base[10].sourceIn + (4 - base[10].start) * base[10].speed);
  });

  it("(b) X が先にいると Y の 12 本は a1#1 に置かれる", () => {
    const p = project({
      tracks: [
        vt([clip("v", { duration: 10, trimEnd: 10 })]),
        at([clip("X", { duration: 1, trimEnd: 1 }), clip("Y", { speedRamp: JUMP_IN, timelineOffset: 0.5 })]),
      ],
    });
    const plan = build(p, S);
    expect(refCount(8, JUMP_IN, { offset: 0.5 })).toBe(12);
    const first = plan.audioLayers.find((l: any) => l.id === "a1");
    const second = plan.audioLayers.find((l: any) => l.id === "a1#1");
    expect(first?.segments).toHaveLength(1);
    expect(second?.segments).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-12
// ---------------------------------------------------------------------------------------------

describe("SR-12 トランジションは先頭ピースだけで、窓より短くならない", () => {
  const ab = (bOver: Record<string, unknown>) =>
    proj([clip("A", { duration: 4, trimEnd: 4 }), clip("B", { timelineOffset: 4, speedRamp: JUMP_IN, ...bOver })]);
  const fadeOf = (duration: number) => ({ transition: { type: "fade", duration } });

  it("参照実装のピース数: (a) 10、(b) 12、(e) 1", () => {
    expect(refCount(8, JUMP_IN, { offset: 4, d: 1 })).toBe(10);
    expect(refCount(8, JUMP_IN, { offset: 4, d: 0.3 })).toBe(12);
    expect(refCount(2, JUMP_IN, { offset: 4, d: computeSpeedRampDuration(2, JUMP_IN) })).toBe(1);
  });

  it("参照実装: フェード 1 秒の先頭ピースは 3/6 番目の名目カットまで伸びる", () => {
    near(refSegments(8, JUMP_IN, { offset: 4, d: 1 })[0].end, 4 + (T1 * 3) / 6);
  });

  it("(a) フェード 1 秒: B は 10 セグメント、transitionIn は V[1] だけ", () => {
    // フィクスチャの健全性(ランプなし): 一定速の B は 1 本でフェード 1 秒を持つ
    const guard = vsegs(build(ab({ speedRamp: undefined, ...fadeOf(1) }), S));
    expect(guard).toHaveLength(2);
    expect(guard[1].transitionIn).toStrictEqual({ type: "fade", durationSec: 1 });

    const plan = build(ab(fadeOf(1)), S);
    const V = vsegs(plan);
    expect(V).toHaveLength(11);
    near(V[1].end, 4 + (T1 * 3) / 6);
    const withFade = V.map((s, i) => (hasKey(s, "transitionIn") ? i : -1)).filter((i) => i >= 0);
    expect(withFade).toStrictEqual([1]);
    expect(V[1].transitionIn).toStrictEqual({ type: "fade", durationSec: 1 });
    expect(plan.requires).toStrictEqual(["trans.fade"]);
  });

  it("(b) フェード 0.3 秒: B は 12 セグメント", () => {
    const plan = build(ab(fadeOf(0.3)), S);
    const V = vsegs(plan);
    expect(V).toHaveLength(13);
    expect(V[1].transitionIn).toStrictEqual({ type: "fade", durationSec: 0.3 });
    expect(V.filter((s) => hasKey(s, "transitionIn"))).toHaveLength(1);
  });

  it("(c) slide-left 1 秒: (a) と同じ区間、requires は trans.motion", () => {
    const fade = vsegs(build(ab(fadeOf(1)), S));
    const plan = build(ab({ transition: { type: "slide-left", duration: 1 } }), S);
    const V = vsegs(plan);
    expect(V.map(iv)).toEqual(fade.map(iv));
    expect(plan.requires).toStrictEqual(["trans.motion"]);
  });

  it('(d) omit ["trans.fade"]: B は 12 セグメント、transitionIn なし、version 1', () => {
    const plan = build(ab(fadeOf(1)), S, { omit: ["trans.fade"] });
    const V = vsegs(plan);
    expect(V).toHaveLength(13);
    expect(V.some((s) => hasKey(s, "transitionIn"))).toBe(false);
    expect(plan.version).toBe(1);
  });

  it("(e) B が 2 秒でフェード 2 秒: 1 セグメントで durationSec は end − start", () => {
    const ramp = JUMP_IN;
    const plan = build(ab({ duration: 2, trimEnd: 2, ...fadeOf(2) }), S);
    const B = segsOf(plan, "B");
    expect(B).toHaveLength(1);
    expect(B[0].end).toBe(4 + computeSpeedRampDuration(2, ramp));
    expect(B[0].transitionIn.durationSec).toBe(B[0].end - B[0].start);
  });

  it("(f) A がランプ、B がフェード付き一定速: V[12] の直前は held の V[11]", () => {
    const D = D8(JUMP_IN);
    const mk = (aOver: Record<string, unknown>, bOffset: number) =>
      proj([
        clip("A", aOver),
        clip("B", { duration: 4, trimEnd: 4, timelineOffset: bOffset, ...fadeOf(1) }),
      ]);
    // フィクスチャの健全性(ランプなし): A の直後の B は A の末尾を held で受ける
    const guard = vsegs(build(mk({}, 8), S));
    expect(guard).toHaveLength(2);
    expect(transitionPrior(guard, 1)).toStrictEqual({ kind: "held", index: 0, at: 8 });

    const V = vsegs(build(mk({ speedRamp: JUMP_IN }, D), S));
    expect(V).toHaveLength(13);
    expect(transitionPrior(V, 12)).toStrictEqual({ kind: "held", index: 11, at: V[11].end });
    expect(heldSourceUs(V[11])).toBe(7_999_999);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-13
// ---------------------------------------------------------------------------------------------

describe("SR-13 キーフレームとジオメトリは全ピースに同じ内容で付く", () => {
  const kf = (id: string, property: string, time: number, value: number) => ({ id, time, property, value, easing: "linear" });
  const deco = {
    keyframes: [kf("k1", "opacity", 1, 100), kf("k2", "opacity", 4, 0), kf("k3", "x", 0, 0), kf("k4", "x", 5, 50)],
    crop: { top: 10, right: 0, bottom: 0, left: 0 },
    isFlippedH: true,
  };

  it("12 セグメントすべてが、ランプなしと同じ keyframes と geom を持つ", () => {
    // フィクスチャの健全性(ランプなし): 一定速の同じクリップが keyframes・geom・requires を出す
    const referencePlan = build(one({ ...deco }), S);
    const reference = vsegs(referencePlan)[0];
    expect(reference.keyframes).toBeDefined();
    expect(reference.keyframes.length).toBeGreaterThan(1);
    expect(reference.geom).toEqual({ crop: { t: 0.1, r: 0, b: 0, l: 0 }, flipH: true });
    expect(referencePlan.requires).toStrictEqual(["geom.crop", "geom.flip", "key.opacity", "key.transform"]);

    const plan = build(one({ speedRamp: JUMP_IN, ...deco }), S);
    const V = vsegs(plan);
    expect(V).toHaveLength(12);
    for (const [k, s] of V.entries()) {
      expect(s.keyframes, `seg ${k} keyframes`).toEqual(reference.keyframes);
      expect(s.geom, `seg ${k} geom`).toEqual({ crop: { t: 0.1, r: 0, b: 0, l: 0 }, flipH: true });
    }
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "key.opacity", "key.transform"]);
    const opacityKeys = (s: any) => s.keyframes.filter((key: any) => key.prop === "opacity");
    expect(opacityAt(opacityKeys(V[5]), V[5].end)).toBe(opacityAt(opacityKeys(V[6]), V[6].start));
  });
});

// ---------------------------------------------------------------------------------------------
// SR-14
// ---------------------------------------------------------------------------------------------

describe("SR-14 フリーズ後は 1 本の静止形になる", () => {
  const frozenPlan = (over: Record<string, unknown>, opts?: BuildOpts) =>
    build(one({ speedRamp: JUMP_IN, ...over }), S, opts);
  const bPlan = () => build(one({ speedRamp: JUMP_IN }), S);
  const b = () => vsegs(bPlan());
  const stillChecks = (s: any) => {
    expect(s.speed).toBe(1);
    expect(s.sourceOut).toBe(8);
    expect(s.freeze.at).toBe(s.start);
  };

  it("フリーズなしは 12 本", () => {
    expect(b()).toHaveLength(12);
    expect(refCount(8, JUMP_IN)).toBe(12);
  });

  it("参照実装: フリーズ点 3 は 7 番目、5 は 12 番目のピースの内側にあり、(d) は 4 で分割される", () => {
    const pieces = refSegments(8, JUMP_IN);
    expect(pieces[6].start < 3 && 3 < pieces[6].end).toBe(true);
    expect(pieces[11].start < 5 && 5 < pieces[11].end).toBe(true);
    near(refSegments(8, custom([[0, 1], [0.5, 1], [1, 2]]))[1].start, 4);
  });

  it("(a) freezeFrameAt 3: 8 本で V[6] に freeze、V[7] が静止形", () => {
    // フィクスチャの健全性(ランプなし): 一定速なら freeze を持つ 1 本で、requires に time.freeze が入る
    const guard = build(one({ freezeFrameAt: 3 }), S);
    expect(vsegs(guard)).toHaveLength(1);
    expect(vsegs(guard)[0].freeze).toStrictEqual({ at: 3 });
    expect(guard.requires).toContain("time.freeze");

    const base = b();
    const plan = frozenPlan({ freezeFrameAt: 3 });
    const V = vsegs(plan);
    expect(V).toHaveLength(8);
    expect(V.slice(0, 6)).toEqual(base.slice(0, 6));
    expect(V[6]).toEqual({ ...base[6], freeze: { at: 3 } });
    expect(V[7].start).toBe(base[6].end);
    expect(V[7].end).toBe(base[11].end);
    stillChecks(V[7]);
    expect(Math.round((V[6].sourceIn + (3 - V[6].start) * V[6].speed) * 1e6)).toBe(Math.round(V[7].sourceIn * 1e6));
    expect(JSON.stringify(plan.audioLayers)).toBe(JSON.stringify(bPlan().audioLayers));
    expect(clipAudio(plan)).toHaveLength(12);
    expect(plan.requires).toContain("time.freeze");
    expect(JSON.stringify(frozenPlan({ freezeFrameAt: 3 }, { omit: ["time.freeze"] }))).toBe(JSON.stringify(bPlan()));
  });

  it("(b) freezeFrameAt 5: 12 本で V[11] だけ freeze、静止形なし", () => {
    const base = b();
    const plan = frozenPlan({ freezeFrameAt: 5 });
    const V = vsegs(plan);
    expect(V).toHaveLength(12);
    expect(V.slice(0, 11)).toEqual(base.slice(0, 11));
    expect(V[11]).toEqual({ ...base[11], freeze: { at: 5 } });
    expect(JSON.stringify(plan.audioLayers)).toBe(JSON.stringify(bPlan().audioLayers));
    expect(plan.requires).toContain("time.freeze");
  });

  it("(c) freezeFrameAt 0: [0, D) の 1 本、sourceIn 0、freeze at 0", () => {
    const base = b();
    const plan = frozenPlan({ freezeFrameAt: 0 });
    const V = vsegs(plan);
    expect(V).toHaveLength(1);
    expect(V[0].start).toBe(0);
    expect(V[0].end).toBe(base[11].end);
    expect(V[0].sourceIn).toBe(0);
    expect(V[0].freeze).toStrictEqual({ at: 0 });
    stillChecks(V[0]);
    expect(JSON.stringify(plan.audioLayers)).toBe(JSON.stringify(bPlan().audioLayers));
    expect(plan.requires).toContain("time.freeze");
  });

  it("(d) 点 (0,1),(0.5,1),(1,2) で freezeFrameAt 4: 2 本", () => {
    const ramp = custom([[0, 1], [0.5, 1], [1, 2]]);
    const plain = build(one({ speedRamp: ramp }), S);
    const plan = build(one({ speedRamp: ramp, freezeFrameAt: 4 }), S);
    const V = vsegs(plan);
    expect(V).toHaveLength(2);
    expect(V[0].start).toBe(0);
    expect(V[0].end).toBe(4);
    expect(hasKey(V[0], "freeze")).toBe(false);
    expect(V[1].start).toBe(4);
    expect(V[1].end).toBe(vsegs(plain)[vsegs(plain).length - 1].end);
    near(V[1].sourceIn, 4);
    expect(V[1].freeze).toStrictEqual({ at: 4 });
    stillChecks(V[1]);
    expect(JSON.stringify(plan.audioLayers)).toBe(JSON.stringify(plain.audioLayers));
    expect(plan.requires).toContain("time.freeze");
  });

  it("(e) A = [0, 6) に覆われた B(freezeFrameAt 1): 1 本の静止形", () => {
    const mk = (extra: Record<string, unknown>) =>
      proj([clip("A", { duration: 6, trimEnd: 6 }), clip("B", { timelineOffset: 4, speedRamp: JUMP_IN, ...extra })]);
    const plain = build(mk({}), S);
    const plan = build(mk({ freezeFrameAt: 1 }), S);
    const B = segsOf(plan, "B");
    expect(B).toHaveLength(1);
    expect(B[0].start).toBe(6);
    expect(B[0].end).toBe(4 + D8(JUMP_IN));
    near(B[0].sourceIn, 2 * (Math.exp(0.25) - 1));
    expect(B[0].freeze).toStrictEqual({ at: 6 });
    stillChecks(B[0]);
    expect(JSON.stringify(plan.audioLayers)).toBe(JSON.stringify(plain.audioLayers));
    expect(plan.requires).toContain("time.freeze");
  });

  it("(f) freezeFrameAt 100: フリーズなしと JSON 一致", () => {
    expect(JSON.stringify(frozenPlan({ freezeFrameAt: 100 }))).toBe(JSON.stringify(bPlan()));
    expect(vsegs(frozenPlan({ freezeFrameAt: 100 }))).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-15
// ---------------------------------------------------------------------------------------------

describe("SR-15 逆再生は派生ファイルを再生順にランプで再生する", () => {
  const DERIVED = "file:///derived.mp4";
  const derived = () => DERIVED;

  it("(a) jump-in [0, 8): 12 セグメントすべて派生 URI、区間は順再生と一致", () => {
    const forward = vsegs(build(one({ speedRamp: JUMP_IN }), S));
    const plan = build(one({ speedRamp: JUMP_IN, isReversed: true }), S, { derived });
    const V = vsegs(plan);
    expect(V).toHaveLength(12);
    for (const [k, s] of V.entries()) {
      expect(s.uri).toBe(DERIVED);
      for (const key of ["start", "end", "sourceIn", "sourceOut", "speed"]) near(s[key], forward[k][key], `seg ${k} ${key}`);
    }
    expect(V[0].sourceIn).toBe(0);
    expect(V[11].sourceOut).toBe(8);
    near(V[0].speed, (2 * (2 ** (1 / 6) - 1)) / ((4 * Math.LN2) / 6));
    const audio = clipAudio(plan);
    expect(audio).toHaveLength(12);
    for (const a of audio) expect(a.uri).toBe(DERIVED);
  });

  it("(b) duration 20 / trim 1..17 / offset 4: sourceIn は順再生 − 1、末尾 sourceOut 16、derived は 1 回", () => {
    const over = { duration: 20, trimStart: 1, trimEnd: 17, timelineOffset: 4, speedRamp: JUMP_IN };
    // フィクスチャの健全性(ランプなし): 一定速の逆再生は derived を 1 回、同じ窓で呼ぶ
    const guardCalls: { uri: string; inUs: number; outUs: number }[] = [];
    const guard = vsegs(build(one({ ...over, speedRamp: undefined, isReversed: true }), S, {
      derived: (r) => {
        guardCalls.push({ ...r });
        return DERIVED;
      },
    }));
    expect(guard).toHaveLength(1);
    expect(guard[0].uri).toBe(DERIVED);
    expect(guardCalls).toStrictEqual([{ uri: "file:///c.mp4", inUs: 1_000_000, outUs: 17_000_000 }]);

    const forward = vsegs(build(one(over), S));
    const calls: { uri: string; inUs: number; outUs: number }[] = [];
    const plan = build(one({ ...over, isReversed: true }), S, {
      derived: (r) => {
        calls.push({ ...r });
        return DERIVED;
      },
    });
    const V = vsegs(plan);
    expect(V).toHaveLength(forward.length);
    expect(V.length).toBeGreaterThan(1);
    for (const [k, s] of V.entries()) near(s.sourceIn, forward[k].sourceIn - 1, `seg ${k} sourceIn`);
    expect(V[V.length - 1].sourceOut).toBe(16);
    expect(calls).toHaveLength(1);
    expect(calls[0].inUs).toBe(1_000_000);
    expect(calls[0].outUs).toBe(17_000_000);
    expect(calls[0].uri).toBe("file:///c.mp4");
  });

  it("(c) derived なし: DERIVED_MISSING で、missing はランプなしの同じクリップと一致", () => {
    const withRamp = thrown(() => build(one({ speedRamp: JUMP_IN, isReversed: true }), S));
    const without = thrown(() => build(one({ isReversed: true }), S));
    expect(withRamp).toBeInstanceOf(PlanError);
    expect(withRamp.code).toBe("DERIVED_MISSING");
    expect(withRamp.missing).toEqual(without.missing);
    expect(withRamp.missing).toHaveLength(1);
  });

  it('(d) omit ["time.reverse"]: isReversed を外した同じクリップのプランと JSON 一致', () => {
    const left = jsonOf(one({ speedRamp: JUMP_IN, isReversed: true }), { omit: ["time.reverse"], derived });
    const right = jsonOf(one({ speedRamp: JUMP_IN }), { omit: ["time.reverse"], derived });
    expect(left).toBe(right);
    expect(vsegs(JSON.parse(left))).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-16
// ---------------------------------------------------------------------------------------------

describe("SR-16 調整レイヤーの分割はランプ分割の後に掛かる", () => {
  const base = () => plainJumpIn();
  const withWarm = () => build(one({ speedRamp: JUMP_IN }, { adjustmentLayers: [warmLayer("w", 2, 4)] }), S);

  it("参照実装: 分割点 2 と 4 は、ピース境界から 0.0625 以上離れたピースの内側にある", () => {
    const pieces = refSegments(8, JUMP_IN);
    for (const [at, index] of [[2, 4], [4, 10]] as const) {
      expect(at - pieces[index].start >= 0.0625, `${at} 手前`).toBe(true);
      expect(pieces[index].end - at >= 0.0625, `${at} 奥`).toBe(true);
    }
    expect(pieces.filter((p) => p.start >= 2 && p.start < 4)).toHaveLength(6);
  });

  it("(a) warm [2, 4): 14 セグメント、look は 7 本、luts は 1 個", () => {
    // フィクスチャの健全性(ランプなし): 一定速なら 3 分割で中央だけ look を持ち、luts は 1 個
    const guard = build(one({}, { adjustmentLayers: [warmLayer("w", 2, 4)] }), S);
    expect(vsegs(guard)).toHaveLength(3);
    expect(vsegs(guard).map((s) => hasKey(s, "look"))).toStrictEqual([false, true, false]);
    expect(Object.keys(guard.luts)).toHaveLength(1);

    const b = base();
    expect(b).toHaveLength(12);
    const plan = withWarm();
    const V = vsegs(plan);
    expect(V).toHaveLength(14);
    expect(V.map((s) => s.start)).toEqual([...b.map((s) => s.start), 2, 4].sort((x, y) => x - y));
    const looked = V.filter((s) => hasKey(s, "look"));
    expect(looked).toHaveLength(7);
    for (const s of looked) expect(s.start >= 2 && s.start < 4).toBe(true);
    expect(Object.keys(plan.luts)).toHaveLength(1);
    expect(plan.requires).toStrictEqual(["look.lut33"]);
  });

  it("(b) start 2 のセグメントは b[4] の続き", () => {
    const b = base();
    const s = vsegs(withWarm()).find((x) => x.start === 2);
    expect(s).toBeDefined();
    near(s.sourceIn, b[4].sourceIn + (2 - b[4].start) * b[4].speed);
    expect(s.speed).toBe(b[4].speed);
  });

  it('(c) omit ["look.lut33"]: レイヤーなしと JSON 一致', () => {
    const left = JSON.stringify(build(one({ speedRamp: JUMP_IN }, { adjustmentLayers: [warmLayer("w", 2, 4)] }), S, { omit: ["look.lut33"] }));
    const right = JSON.stringify(build(one({ speedRamp: JUMP_IN }), S, { omit: ["look.lut33"] }));
    expect(left).toBe(right);
    expect(vsegs(JSON.parse(left))).toHaveLength(12);
  });

  it("(d) 0.5 秒ごとに別ルックのレイヤー 9 件: LUT_LIMIT", () => {
    const layers = Array.from({ length: 9 }, (_, i) =>
      layer(`l${i}`, i / 2, (i + 1) / 2, { colorAdjustments: adj({ brightness: 10 * (i + 1) }) }),
    );
    const error = thrown(() => build(one({ speedRamp: JUMP_IN }, { adjustmentLayers: layers }), S));
    expect(error).toBeInstanceOf(PlanError);
    expect(error.code).toBe("LUT_LIMIT");
  });

  it("(e) (a) で連続性と速度関係が成り立つ(分割点は有効な sourceOut で検査)", () => {
    const V = vsegs(withWarm());
    expect(V).toHaveLength(14);
    assertEffectiveChain(V, "SR-16e");
    // 分割されなかった元のピースは、厳密な連続性と速度関係(SR-04)も満たす
    const b = base();
    for (const k of [0, 1, 2, 3, 11]) {
      const s = V.find((x) => x.start === b[k].start);
      expect(s, `piece ${k}`).toBeDefined();
      expect(Math.abs(s.end - s.start - (s.sourceOut - s.sourceIn) / s.speed), `piece ${k}`).toBeLessThanOrEqual(1e-9);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// SR-17
// ---------------------------------------------------------------------------------------------

describe("SR-17 複合クリップは展開後の葉をピース化する", () => {
  const D = D8(JUMP_IN);
  const tracks = [
    vt([clip("c", { speedRamp: JUMP_IN }), clip("d", { duration: 2, trimEnd: 2, timelineOffset: D })]),
  ];

  it("nestClips が成功し、複合化したプランは flatten したプロジェクトのプランと一致する", () => {
    const nested = nestClips(tracks, "v1", ["c", "d"], { id: "comp" });
    expect(nested.ok).toBe(true);
    if (!nested.ok) return;
    const left = project({ tracks: nested.tracks });
    const right = project({ tracks: flattenCompoundClips(nested.tracks) });
    expect(jsonOf(left)).toBe(jsonOf(right));
    const V = vsegs(build(left, S));
    expect(V).toHaveLength(13);
    assertChain(V.slice(0, 12), "SR-17");
    // SPEC F-15 / KA-9 / Q-2: lib/compound-clips.ts は本スライスで不変。flatten は入れ子の jump-in 子の
    // trimEnd を 8 → D + 2 に切り詰めるので、ランプ区間の終端は「flatten 後の子」の尺で決まり、
    // 後続クリップの start(= D)とは一致しない(V[12].start >= V[11].end)。
    const flat = flattenCompoundClips(nested.tracks);
    const flatFirst = flat[0].clips.find((c) => c.id === "c");
    expect(flatFirst, "flatten 後の子 c").toBeDefined();
    const flatSpan = flatFirst!.trimEnd - flatFirst!.trimStart;
    expect(V[11].end).toBe(computeSpeedRampDuration(flatSpan, JUMP_IN));
    expect(V[12].start).toBe(D);
    expect(V[12].start).toBeGreaterThanOrEqual(V[11].end);
    expect(Math.abs(V[12].end - V[12].start - 2)).toBeLessThanOrEqual(1e-9);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-18
// ---------------------------------------------------------------------------------------------

describe("SR-18 omit してもランプは残る", () => {
  const kf = (id: string, property: string, time: number, value: number) => ({ id, time, property, value, easing: "linear" });
  const decorated = () =>
    one(
      {
        speedRamp: JUMP_IN,
        transition: { type: "fade", duration: 1 },
        crop: { top: 10, right: 0, bottom: 0, left: 0 },
        keyframes: [kf("k1", "opacity", 0, 100), kf("k2", "opacity", 3, 20)],
        freezeFrameAt: 3,
      },
      { adjustmentLayers: [warmLayer("w", 2, 4)] },
    );

  it('omit: "v2": version 1、requires なし、12 セグメントで区間は素のランプと一致、キーは 8 個だけ', () => {
    // フィクスチャの健全性(ランプなし): 装飾はすべて既定で効き、omit: "v2" ではすべて落ちる
    const withoutRamp = () => ({ ...decorated(), tracks: [vt([clip("c", {
      transition: { type: "fade", duration: 1 },
      crop: { top: 10, right: 0, bottom: 0, left: 0 },
      keyframes: [kf("k1", "opacity", 0, 100), kf("k2", "opacity", 3, 20)],
      freezeFrameAt: 3,
    })])] }) as VideoProject;
    const guard = build(withoutRamp(), S);
    expect(guard.version).toBe(2);
    expect(guard.requires).toStrictEqual(["geom.crop", "key.opacity", "look.lut33", "time.freeze", "trans.fade"]);
    const guardV1 = build(withoutRamp(), S, { omit: "v2" });
    expect(guardV1.version).toBe(1);
    expect(Object.keys(vsegs(guardV1)[0])).toStrictEqual(["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit"]);

    const plan = build(decorated(), S, { omit: "v2" });
    const V = vsegs(plan);
    expect(plan.version).toBe(1);
    expect(hasKey(plan, "requires")).toBe(false);
    expect(V).toHaveLength(12);
    expect(V.map(iv)).toEqual(plainJumpIn().map(iv));
    for (const s of V) {
      expect(Object.keys(s)).toStrictEqual(["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit"]);
    }
  });

  it("プレビュー設定(PREVIEW_OMIT)でも装飾なしの jump-in は 12 セグメント", () => {
    const plan = build(
      one({ speedRamp: JUMP_IN }),
      PREVIEW_SETTINGS as unknown as ExportSettings,
      { omit: PREVIEW_OMIT as unknown as readonly string[] },
    );
    expect(vsegs(plan)).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-19
// ---------------------------------------------------------------------------------------------

describe("SR-19 未対応ネイティブでも交渉なしで書き出せる", () => {
  it("capabilities [] でも export が 1 回呼ばれ、planJson は version 1・requires なし・video 12 本", async () => {
    const exportCalls: { planJson: string; outputUri: string }[] = [];
    let jobSeq = 0;
    let outSeq = 0;
    const native = {
      capabilities: [] as string[],
      export(planJson: string, outputUri: string) {
        exportCalls.push({ planJson, outputUri });
        return Promise.resolve({ uri: outputUri, durationSec: 5 });
      },
      cancel: () => Promise.resolve(),
      addListener: () => ({ remove() {} }),
    } as unknown as NativeExportModule;
    const deps = {
      native,
      buildPlan: (...args: unknown[]) => (buildRenderPlan as unknown as (...a: unknown[]) => unknown)(...args),
      requestSavePermission: () => Promise.resolve(true),
      newJobId: () => `job-${++jobSeq}`,
      newOutputUri: () => `file:///cache/export_${++outSeq}.mp4`,
      sweepStale: () => Promise.resolve(),
      deleteFile: () => Promise.resolve(),
      saveToLibrary: () => Promise.resolve("asset://saved/1"),
    } as unknown as ExportDeps;
    const run = createExportRunner(deps).run as unknown as (
      p: unknown, s: unknown, onProgress: (e: unknown) => void, opts?: unknown,
    ) => Promise<string>;

    await expect(run(one({ speedRamp: JUMP_IN }), S, () => undefined)).resolves.toBe("asset://saved/1");
    expect(exportCalls).toHaveLength(1);
    const sent = JSON.parse(exportCalls[0].planJson);
    expect(sent.version).toBe(1);
    expect(hasKey(sent, "requires")).toBe(false);
    expect(sent.videoLayers[0].segments).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-20
// ---------------------------------------------------------------------------------------------

describe("SR-20 尺に連動する要素は新しい総尺に従う", () => {
  it("テキスト・ステッカー・BGM・ボイスオーバーの end がすべて D", () => {
    const D = D8(JUMP_IN);
    const p = project({
      tracks: [vt([clip("c", { speedRamp: JUMP_IN })]), track("bgm", [], { id: "bgm" })],
      textOverlays: [{
        id: "t1", text: "hello", fontSize: 24, color: "#ffffff", position: "center", bold: false, italic: false,
        x: 50, y: 50, rotation: 0, startTime: 0, endTime: 100,
      }],
      stickers: [{ id: "s1", emoji: "😀", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 100 }],
      bgmTrack: { id: "bgm1", uri: "file:///bgm.mp3", title: "BGM", category: "music", duration: 60, volume: 0.5 },
      voiceOvers: [{ uri: "file:///vo.m4a", startTime: 1, duration: 60, volume: 1 }],
    });
    // フィクスチャの健全性(ランプなし): 一定速なら 4 つの要素の end がすべて output.durationSec(8)になる
    const guardPlan = build({ ...p, tracks: [vt([clip("c")]), track("bgm", [], { id: "bgm" })] } as VideoProject, S);
    expect(guardPlan.output.durationSec).toBe(8);
    expect(guardPlan.texts[0].end).toBe(8);
    expect(guardPlan.stickers[0].end).toBe(8);
    const guardBgm = guardPlan.audioLayers.find((l: any) => l.kind === "bgm");
    const guardVoice = guardPlan.audioLayers.find((l: any) => l.kind === "voiceOver");
    expect(guardBgm.segments[guardBgm.segments.length - 1].end).toBe(8);
    expect(guardVoice.segments[guardVoice.segments.length - 1].end).toBe(8);

    const plan = build(p, S);
    expect(plan.output.durationSec).toBe(D);
    expect(plan.texts).toHaveLength(1);
    expect(plan.texts[0].end).toBe(D);
    expect(plan.stickers).toHaveLength(1);
    expect(plan.stickers[0].end).toBe(D);
    const bgm = plan.audioLayers.find((l: any) => l.kind === "bgm");
    expect(bgm).toBeDefined();
    const bgmLast = bgm.segments[bgm.segments.length - 1];
    expect(bgmLast.end).toBe(D);
    near(bgmLast.sourceOut, D);
    const voice = plan.audioLayers.find((l: any) => l.kind === "voiceOver");
    expect(voice).toBeDefined();
    expect(voice.segments[voice.segments.length - 1].end).toBe(D);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-21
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
  const layers: any[] = [...plan.videoLayers, ...plan.audioLayers];
  for (const l of layers) {
    let previousEnd = Number.NEGATIVE_INFINITY;
    for (const s of l.segments) {
      const where = `${label} ${l.id} ${s.clipId ?? s.uri}[${s.start},${s.end})`;
      expect(s.start >= previousEnd, `${where} start >= previous end ${previousEnd}`).toBe(true);
      expect(s.end > s.start, `${where} end > start`).toBe(true);
      expect(s.sourceIn >= 0, `${where} sourceIn >= 0 (${s.sourceIn})`).toBe(true);
      expect(s.sourceOut > s.sourceIn, `${where} sourceOut > sourceIn`).toBe(true);
      const f = Math.fround(s.speed);
      expect(Number.isFinite(f) && f > 0, `${where} speed ${s.speed}`).toBe(true);
      for (const key of ["start", "end", "sourceIn", "sourceOut"]) {
        expect(Number.isFinite(s[key]) && s[key] >= 0 && s[key] <= 86400, `${where} ${key} ${s[key]}`).toBe(true);
      }
      if (hasKey(s, "gain")) expect(s.gain >= 0 && s.gain <= 2, `${where} gain ${s.gain}`).toBe(true);
      if (hasKey(s, "freeze")) {
        const held = s.sourceIn + (s.freeze.at - s.start) * s.speed;
        expect(s.freeze.at >= 0, `${where} freeze.at >= 0`).toBe(true);
        expect(s.freeze.at < s.end, `${where} freeze.at < end`).toBe(true);
        expect(held >= 0 && held <= 86400, `${where} held source ${held}`).toBe(true);
      }
      if (hasKey(s, "transitionIn")) {
        expect(s.transitionIn.durationSec > 0, `${where} transition > 0`).toBe(true);
        expect(s.transitionIn.durationSec <= s.end - s.start, `${where} transition <= length`).toBe(true);
      }
      previousEnd = s.end;
    }
  }

  const segs: any[] = plan.videoLayers.flatMap((l: any) => l.segments);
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
    for (const k of s.keyframes ?? []) {
      used.add(k.prop === "opacity" ? "key.opacity" : FEATURE_TRANSFORM_PROPS.has(k.prop) ? "key.transform" : "?");
    }
    if (hasKey(s, "look")) used.add("look.lut33");
    if (hasKey(s, "freeze")) used.add("time.freeze");
    if (hasKey(s, "transitionIn")) used.add(s.transitionIn.type === "fade" ? "trans.fade" : "trans.motion");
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
  expect(JSON.parse(JSON.stringify(plan)), `${label} JSON round trip`).toEqual(plan);
}

describe("SR-21 どの入力でもネイティブのパーサー規則を満たす", () => {
  const rnd = mulberry32(0x5a21);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)];
  const round3 = (x: number) => Math.round(x * 1000) / 1000;
  const SPEEDS = [0.25, 0.5, 1, 1.7, 3] as const;
  const FILTERS = ["warm", "mono", "cool"] as const;
  const PRESET_IDS = SPEED_RAMP_PRESETS.map((p) => p.id);

  const randomCustom = (): SpeedRamp => {
    const n = 2 + Math.floor(rnd() * 5);
    const positions = Array.from({ length: n }, () => round3(rnd())).sort((x, y) => x - y);
    return custom(positions.map((position): [number, number] => [position, round3(0.25 + rnd() * 7.75)]));
  };
  const invalidRamps: unknown[] = [
    { preset: "custom", points: [] },
    "x",
    null,
    { preset: "bogus", points: [{ position: 0, speed: 1 }] },
    { preset: "none", points: preset("montage").points },
  ];
  /** なし / 6 プリセット / 乱数 custom / 無効値。 */
  const randomRamp = (): unknown => {
    const kind = Math.floor(rnd() * 4);
    if (kind === 0) return undefined;
    if (kind === 1) return preset(pick(PRESET_IDS));
    if (kind === 2) return randomCustom();
    return pick(invalidRamps);
  };

  type VideoSpec = { id: string; offset: number; span: number; ramp: unknown; reversed: boolean };
  type Sample = { index: number; project: VideoProject; videos: VideoSpec[]; layerCount: number; equalDuration: VideoProject };
  const samples: Sample[] = [];

  for (let index = 0; index < 300; index++) {
    const count = 1 + Math.floor(rnd() * 4);
    const clips: TimelineClip[] = [];
    const videos: VideoSpec[] = [];
    let cursor = 0;
    for (let c = 0; c < count; c++) {
      const speed = pick(SPEEDS);
      const trimStart = round3(rnd() * 2);
      const trimEnd = round3(trimStart + 0.7 + Math.floor(rnd() * 11) * 0.3);
      const length = (trimEnd - trimStart) / speed;
      const timelineOffset = round3(Math.max(0, cursor + pick([-1.1, -0.4, 0, 0, 0.7, 1.3])));
      cursor = timelineOffset + length;
      const ramp = randomRamp();
      const over: Record<string, unknown> = { duration: round3(trimEnd + 1), trimStart, trimEnd, timelineOffset, speed };
      if (ramp !== undefined) over.speedRamp = ramp;
      if (c > 0 && rnd() < 0.35) {
        over.transition = { type: pick(["fade", "fade", "slide-left", "zoom-in", "wipe-up"]), duration: pick([0.2, 0.5, 1, 1.5]) };
      }
      if (rnd() < 0.25) over.freezeFrameAt = round3(rnd() * length);
      if (rnd() < 0.3) {
        over.keyframes = [
          { id: "k1", time: 0, property: "opacity", value: 100, easing: "linear" },
          { id: "k2", time: round3(length * 0.6), property: "opacity", value: 30, easing: "linear" },
          ...(rnd() < 0.5
            ? [{ id: "k3", time: 0, property: "x", value: 0, easing: "linear" }, { id: "k4", time: round3(length * 0.5), property: "x", value: 40, easing: "linear" }]
            : []),
        ];
      }
      if (rnd() < 0.2) over.isReversed = true;
      clips.push(clip(`c${c}`, over));
      videos.push({ id: `c${c}`, offset: timelineOffset, span: Math.min(trimEnd, round3(trimEnd + 1)) - trimStart, ramp, reversed: over.isReversed === true });
    }

    const tracks: TimelineTrack[] = [vt(clips)];
    const audioClips: TimelineClip[] = [];
    if (rnd() < 0.5) {
      const audioCount = Math.floor(rnd() * 3);
      for (let a = 0; a < audioCount; a++) {
        const trimStart = round3(rnd() * 2);
        const trimEnd = round3(trimStart + 0.7 + Math.floor(rnd() * 11) * 0.3);
        const ramp = randomRamp();
        const over: Record<string, unknown> = {
          sourceUri: `file:///audio${a}.m4a`, duration: round3(trimEnd + 1), trimStart, trimEnd,
          timelineOffset: round3(rnd() * (Math.max(cursor, 1) + 1)), speed: pick(SPEEDS), volume: 0.8,
        };
        if (ramp !== undefined) over.speedRamp = ramp;
        audioClips.push(clip(`a${a}`, over));
      }
      tracks.push(at(audioClips));
    }

    const layerCount = Math.floor(rnd() * 4);
    const layers = [];
    const total = Math.max(cursor, 1) + 1;
    for (let l = 0; l < layerCount; l++) {
      const startTime = round3(rnd() * total);
      layers.push(layer(`l${l}`, startTime, round3(startTime + 0.01 + rnd() * (total / 2)), { filter: filt(pick(FILTERS)) }));
    }

    // 総尺を変えずにランプだけを外した比較用プロジェクト(クリップごとに同じ尺の一定速へ置き換える)。
    const equalDuration = (all: TimelineClip[]) =>
      all.map((c) => {
        const valid = sanitizeSpeedRamp((c as any).speedRamp);
        if (!valid) return c;
        const { speedRamp: _removed, ...rest } = c as any;
        return { ...rest, speed: effectiveAverageSpeed(c.trimEnd - c.trimStart, valid) } as TimelineClip;
      });
    const flat: TimelineTrack[] = tracks.map((t) => ({ ...t, clips: equalDuration(t.clips) }));

    samples.push({
      index,
      project: project({ tracks, adjustmentLayers: layers }),
      videos,
      layerCount,
      equalDuration: project({ tracks: flat, adjustmentLayers: layers }),
    });
  }

  const derived = (r: { inUs: number; outUs: number }) => `file:///derived-${r.inUs}-${r.outUs}.mp4`;
  const buildWith = (p: VideoProject) => build(p, S, { derived });

  /**
   * freeze を持たないセグメントの速度関係(逆再生クリップは 1e-5、それ以外は 1e-9)。
   * 調整レイヤーが無いサンプルでは等式、あるサンプルでは「素材が区間の終わりまで足りる」不等式で検査する
   * (分割されたセグメントは親の sourceOut を持つため。assertEffectiveChain の注記を参照)。
   */
  function assertSpeedRelation(plan: any, sample: Sample, label: string): void {
    const reversedIds = new Set(sample.videos.filter((v) => v.reversed).map((v) => v.id));
    for (const s of vsegs(plan)) {
      if (hasKey(s, "freeze")) continue;
      const tolerance = reversedIds.has(s.clipId) ? 1e-5 : 1e-9;
      const gap = s.end - s.start - (s.sourceOut - s.sourceIn) / s.speed;
      if (sample.layerCount === 0) {
        expect(Math.abs(gap), `${label} ${s.clipId} speed relation`).toBeLessThanOrEqual(tolerance);
      } else {
        expect(gap, `${label} ${s.clipId} source covers the interval`).toBeLessThanOrEqual(tolerance);
      }
    }
  }

  it("300 個のサンプルすべてで規則・区間・速度関係の不変条件が成り立つ", () => {
    let maxPerClip = 0;
    for (const sample of samples) {
      const label = `sample ${sample.index}`;
      const plan = buildWith(sample.project);
      assertWire(plan, label);

      for (const spec of sample.videos) {
        const segs = segsOf(plan, spec.id);
        if (segs.length === 0) continue;
        for (let k = 0; k + 1 < segs.length; k++) {
          expect(segs[k].end, `${label} ${spec.id} seam ${k}`).toBe(segs[k + 1].start);
        }
        const valid = sanitizeSpeedRamp(spec.ramp);
        if (!valid) continue;
        expect(segs[segs.length - 1].end, `${label} ${spec.id} last end`).toBe(
          Math.max(0, spec.offset) + computeSpeedRampDuration(spec.span, spec.ramp as SpeedRamp),
        );
        maxPerClip = Math.max(maxPerClip, segs.length);
      }

      assertSpeedRelation(plan, sample, label);
    }
    expect(maxPerClip, "1 つの clipId が持つ最大セグメント数").toBeGreaterThanOrEqual(3);
  }, 120_000);

  it("(ハーネスの健全性)ランプを同じ尺の一定速に置き換えたプロジェクトでも assertWire と区間・速度関係が成り立つ", () => {
    for (const sample of samples) {
      const label = `constant sample ${sample.index}`;
      const plan = buildWith(sample.equalDuration);
      assertWire(plan, label);
      assertSpeedRelation(plan, sample, label);
      for (const spec of sample.videos) {
        const segs = segsOf(plan, spec.id);
        for (let k = 0; k + 1 < segs.length; k++) expect(segs[k].end, `${label} ${spec.id} seam ${k}`).toBe(segs[k + 1].start);
      }
    }
  }, 120_000);

  it("ランプを同じ尺の一定速に置き換えたプロジェクトより、video セグメント数が同じか多い(調整レイヤーなしのサンプル)", () => {
    let compared = 0;
    for (const sample of samples) {
      if (sample.layerCount > 0) continue;
      const withRamp = vsegs(buildWith(sample.project)).length;
      const constant = vsegs(buildWith(sample.equalDuration)).length;
      expect(withRamp, `sample ${sample.index}`).toBeGreaterThanOrEqual(constant);
      compared++;
    }
    expect(compared).toBeGreaterThan(30);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------
// SR-22
// ---------------------------------------------------------------------------------------------

describe("SR-22 正準形と純粋性", () => {
  const CANONICAL = ["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit", "transitionIn", "geom", "keyframes", "look", "freeze"];
  const FEATURES = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
  const nullish = (value: unknown): boolean =>
    value === null || value === undefined || (typeof value === "object" && Object.values(value as object).some(nullish));
  const kf = (id: string, property: string, time: number, value: number) => ({ id, time, property, value, easing: "linear" });
  const decorated = () =>
    one({
      speedRamp: JUMP_IN,
      keyframes: [kf("k1", "opacity", 1, 100), kf("k2", "opacity", 4, 0), kf("k3", "x", 0, 0), kf("k4", "x", 5, 50)],
      crop: { top: 10, right: 0, bottom: 0, left: 0 },
      isFlippedH: true,
      transition: { type: "fade", duration: 0.5 },
      freezeFrameAt: 3,
    });

  it("セグメントのキー順・予約キー・null / undefined・requires", () => {
    const plan = build(decorated(), S);
    const V = vsegs(plan);
    expect(V.length).toBeGreaterThan(0);
    for (const s of V) {
      const keys = Object.keys(s);
      const positions = keys.map((k) => CANONICAL.indexOf(k));
      expect(positions.every((i) => i >= 0), keys.join(",")).toBe(true);
      expect([...positions].sort((x, y) => x - y)).toStrictEqual(positions);
      for (const key of ["kind", "blend", "chroma"]) expect(hasKey(s, key), key).toBe(false);
    }
    expect(hasKey(plan, "adjustments")).toBe(false);
    expect(nullish(plan)).toBe(false);
    expect(plan.requires).toBeDefined();
    expect(plan.requires).not.toContain("time.ramp");
    for (const name of plan.requires) expect(FEATURES, name).toContain(name);
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "key.opacity", "key.transform", "time.freeze", "trans.fade"]);
    expect(V.length, "ランプ由来のピースで 3 本を超える").toBeGreaterThan(3);
  });

  it("深く凍結した入力で投げず、入力を変更せず、2 回のビルドが等しい", () => {
    const input = deepFreeze(decorated());
    const before = JSON.stringify(input);
    let first: any;
    expect(() => { first = build(input, S); }).not.toThrow();
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.stringify(build(input, S))).toBe(JSON.stringify(first));
    expect(build(input, S)).toStrictEqual(first);
    expect(vsegs(first).length, "ランプ由来のピースで 3 本を超える").toBeGreaterThan(3);
  });
});

// ---------------------------------------------------------------------------------------------
// SR-23
// ---------------------------------------------------------------------------------------------

describe("SR-23 レガシー経路と speedCurve は対象外", () => {
  it("tracks: [] のプロジェクト直下の speedRamp は読まれない", () => {
    const legacy = project({ tracks: [], videoUri: "file:///legacy.mp4" });
    const withRamp = { ...legacy, speedRamp: preset("jump-in") } as unknown as VideoProject;
    expect(JSON.stringify(build(withRamp, S))).toBe(JSON.stringify(build(legacy, S)));
  });

  it("クリップの speedCurve だけでは何も変わらない", () => {
    const curve = { name: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
    expect(jsonOf(one({ speedCurve: curve }))).toBe(jsonOf(one({})));
  });
});
