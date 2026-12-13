/**
 * Track 3A 受け入れテスト(複合クリップ)CC-01〜CC-19。
 * 正本: .omc/plans/track3a-compound-adjustment-spec.md §3.5 / §4 / §6 / §8.1 / §8.2
 *       CC-13〜CC-19 は Addendum A(§A.7)。本文と食い違う箇所は Addendum A が優先する。
 *
 * FROZEN RED SUITE: この suite は実装より先に、SPEC だけを根拠に書かれている。
 * lib/compound-clips.ts が存在しない間は import で全体が失敗する(RED が正)。
 * 実装者はこのファイルを編集しない。落ちるテストは実装側を直す。
 * 基準そのものが誤っていると判断したら、編集せずに SPEC 修正を依頼する(R3 の基準修正手順)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (k: string) => store.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      store.set(k, v);
    },
  },
}));

import { editorReducer } from "../lib/editor-context";
import type { TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildApplyUpdates, buildSyncPayload, deriveEditorState, pickSyncFields } from "../lib/editor-sync";
import { interchangeTracks } from "../lib/interchange-timeline";
import { sliceKeyframesForSubclip } from "../lib/keyframe-split";
import { migrateProject } from "../lib/project/migrate";
import { buildRenderPlan, PlanError } from "../lib/render-plan";
import { clipEndTime, MAX_TIMELINE_SECONDS, sanitizeClipTiming, splitTimelineClip } from "../lib/timeline-seek";
import {
  compoundSpeedRange,
  DEFAULT_COMPOUND_LABEL,
  EXPANSION_TOLERANCE_SECONDS,
  flattenCompoundClips,
  isCompoundClip,
  MAX_COMPOUND_DEPTH,
  MAX_COMPOUND_LABEL_LENGTH,
  MIN_EXPANDED_CLIP_SECONDS,
  nestClips,
  nestRangeIds,
  nestRejectionMessage,
  sanitizeCompoundClips,
  unnestClip,
} from "../lib/compound-clips";
import type { NestRejection } from "../lib/compound-clips";
import { project, track } from "./fixtures/interchange";

// ---------------------------------------------------------------------------------------------
// 共通フィクスチャ(SPEC §8.1)
// ---------------------------------------------------------------------------------------------

const clip = (id: string, timelineOffset: number, trimStart: number, trimEnd: number, extra: Partial<TimelineClip> = {}): TimelineClip => ({
  id,
  sourceUri: `file:///${id}.mp4`,
  name: id,
  duration: 10,
  trimStart,
  trimEnd,
  timelineOffset,
  speed: 1,
  volume: 1,
  ...extra,
});

const A = clip("a", 0, 1, 3); // [0, 2)
const B = clip("b", 2, 0, 4, { speed: 2 }); // [2, 4)
const C = clip("c", 4, 2, 4); // [4, 6)
const D = clip("d", 8, 0, 1); // [8, 9)

const V: TimelineTrack = track("video", [A, B, C, D], { id: "v1", label: "V1", color: "#6366F1" });
// 複合化に関係しない別トラック(同一参照の検査用)
const AUD: TimelineTrack = track("audio", [clip("x1", 0, 0, 2), clip("x2", 2, 0, 2)], { id: "aud", label: "A1", color: "#F59E0B" });
const TRACKS: TimelineTrack[] = [V, AUD];

/** N1 = nestClips([V], "v1", ["b", "c"], { id: "n1" }) の外側(SPEC §8.1 の記載どおり) */
const N1: TimelineClip = {
  id: "n1",
  sourceUri: "",
  name: "複合クリップ",
  duration: 4,
  trimStart: 0,
  trimEnd: 4,
  timelineOffset: 2,
  speed: 1,
  volume: 1,
  compound: {
    label: "複合クリップ",
    clips: [{ ...B, timelineOffset: 0 }, { ...C, timelineOffset: 2 }],
  },
};

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };

// ---------------------------------------------------------------------------------------------
// ヘルパー
// ---------------------------------------------------------------------------------------------

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

const own = (o: unknown, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const cp = (s: string): number => Array.from(s).length;

/** 成功を前提に nestClips を呼ぶ。拒否されたらテストを落とす */
function nest(tracks: readonly TimelineTrack[], ids: string[], options: { id: string; label?: string } = { id: "n1" }, trackId = "v1") {
  const r = nestClips(tracks, trackId, ids, options);
  if (!r.ok) throw new Error(`nestClips が拒否した: ${r.reason}`);
  return r;
}

function unnest(tracks: readonly TimelineTrack[], clipId: string, trackId?: string) {
  const r = unnestClip(tracks, clipId, trackId);
  if (!r.ok) throw new Error(`unnestClip が拒否した: ${r.reason}`);
  return r;
}

const NESTED: TimelineTrack[] = nest(TRACKS, ["b", "c"]).tracks;

const trackById = (tracks: readonly TimelineTrack[], id: string): TimelineTrack => {
  const t = tracks.find((x) => x.id === id);
  if (!t) throw new Error(`track ${id} がありません`);
  return t;
};
const clipsOf = (tracks: readonly TimelineTrack[], id = "v1"): TimelineClip[] => trackById(tracks, id).clips;
const byId = (clips: readonly TimelineClip[], id: string): TimelineClip => {
  const c = clips.find((x) => x.id === id);
  if (!c) throw new Error(`clip ${id} がありません`);
  return c;
};

/** v1 トラックの複合クリップ n1 の外側フィールドを上書きする */
const withOuter = (tracks: readonly TimelineTrack[], patch: Partial<TimelineClip>): TimelineTrack[] =>
  tracks.map((t) => (t.id === "v1" ? { ...t, clips: t.clips.map((c) => (c.id === "n1" ? { ...c, ...patch } : c)) } : t));

/** n1 の内側クリップ innerId のフィールドを上書きする */
const withInner = (tracks: readonly TimelineTrack[], innerId: string, patch: Partial<TimelineClip>): TimelineTrack[] =>
  tracks.map((t) =>
    t.id === "v1"
      ? {
          ...t,
          clips: t.clips.map((c) =>
            c.id === "n1" && c.compound
              ? { ...c, compound: { ...c.compound, clips: c.compound.clips.map((i) => (i.id === innerId ? { ...i, ...patch } : i)) } }
              : c,
          ),
        }
      : t,
  );

/** 内側クリップから複合クリップの外側を組み立てる(sanitize が何もしない正準形) */
function outerOf(id: string, timelineOffset: number, inner: TimelineClip[], label = "複合クリップ"): TimelineClip {
  const D_ = Math.max(0, ...inner.map((c) => clipEndTime(c)));
  return {
    id,
    sourceUri: "",
    name: label,
    duration: D_,
    trimStart: 0,
    trimEnd: D_,
    timelineOffset,
    speed: 1,
    volume: 1,
    compound: { label, clips: inner },
  };
}

const vtrack = (clips: unknown[], id = "v1"): TimelineTrack => track("video", clips as TimelineClip[], { id, label: id });
const broken = (v: unknown): TimelineClip => v as TimelineClip;

/** 外側のベース(正準)。compound だけ差し替えて壊れ方を試す */
const OUTER_BASE = {
  id: "o1",
  sourceUri: "",
  name: "o",
  duration: 4,
  trimStart: 0,
  trimEnd: 4,
  timelineOffset: 2,
  speed: 1,
  volume: 1,
};
const GOOD_INNER = [{ ...B, timelineOffset: 0 }, { ...C, timelineOffset: 2 }];
const sanitizeOne = (outer: Record<string, unknown>): TimelineClip[] =>
  clipsOf(sanitizeCompoundClips([vtrack([A, outer, D])]));

/** 「全複合クリップへ順に unnestClip を適用した結果」(D-4 の基準実装) */
function sequentialUnnest(tracks: TimelineTrack[]): TimelineTrack[] {
  let cur: TimelineTrack[] = sanitizeCompoundClips(tracks);
  const targets = cur.flatMap((t) => t.clips.filter((c) => isCompoundClip(c)).map((c) => [t.id, c.id] as const));
  for (const [trackId, clipId] of targets) {
    const r = unnestClip(cur, clipId, trackId);
    if (r.ok) cur = r.tracks;
  }
  return cur;
}

/** プランを文字列(または PlanError コード)にして比較できる形にする */
function planKey(p: VideoProject, omit?: "v2"): string {
  try {
    return JSON.stringify(buildRenderPlan(p, settings, omit ? { omit } : undefined));
  } catch (error) {
    if (error instanceof PlanError) return `PlanError:${error.code}`;
    throw error;
  }
}

const fixtureJson = (file: string): { entries: { name: string; project: VideoProject; settings: ExportSettings; planJson: string }[] } =>
  JSON.parse(readFileSync(join(__dirname, "fixtures", file), "utf8"));

const startState = (p: VideoProject): Parameters<typeof editorReducer>[0] => ({
  projects: [p],
  currentProject: p,
  past: [],
  future: [],
  isLoading: false,
  activePanel: "none",
  historyRevision: 0,
  openRevision: 1,
  projectsRevision: 0,
  lastSyncAt: null,
});

const lookup = { filterName: (id: string) => id, bgm: () => undefined };

// ---------------------------------------------------------------------------------------------
// Addendum A(CC-13〜CC-19)の道具
// ---------------------------------------------------------------------------------------------

const T_MAX = MAX_TIMELINE_SECONDS;
const TIMING_KEYS = ["timelineOffset", "trimStart", "trimEnd", "speed"] as const;

/** A.7 の `outer(inner, extra)`。video トラック v1 に外側 1 個だけを置いた tracks を返す */
const compoundOuter = (inner: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "n1",
  sourceUri: "",
  name: "複合クリップ",
  duration: 10,
  trimStart: 0,
  trimEnd: 10,
  timelineOffset: 2,
  speed: 1,
  volume: 1,
  compound: { label: "複合クリップ", clips: inner },
  ...extra,
});
const compoundTracks = (inner: unknown[], extra: Record<string, unknown> = {}): TimelineTrack[] => [vtrack([compoundOuter(inner, extra)])];

/** P′: sanitizeCompoundClips 後の外側 n1 */
const normalizedOuter = (tracks: TimelineTrack[]): TimelineClip => byId(clipsOf(sanitizeCompoundClips(tracks)), "n1");

/** 展開結果の葉(n1 が出した clipIds に属するクリップ) */
function expandLeaves(tracks: TimelineTrack[]): TimelineClip[] {
  const r = unnest(tracks, "n1");
  const leaves = clipsOf(r.tracks).filter((c) => r.clipIds.includes(c.id));
  expect(leaves.map((c) => c.id)).toEqual(r.clipIds);
  return leaves;
}

/** A.7 の INV 5 点。展開した葉を返す */
function expectInv(tracks: TimelineTrack[], label = ""): TimelineClip[] {
  const outerP = normalizedOuter(tracks);
  const leaves = expandLeaves(tracks);
  const outerEnd = clipEndTime(outerP);
  for (const L of leaves) {
    const where = `${label} leaf ${L.id}`;
    // (i) 4 値が有限で sanitizeClipTiming(L) と一致し、すべて T 以下
    const t = sanitizeClipTiming(L);
    for (const key of TIMING_KEYS) {
      expect(Number.isFinite(L[key]), `${where}: ${key} finite`).toBe(true);
      expect(L[key], `${where}: ${key} sanitize-stable`).toBe(t[key]);
    }
    for (const key of ["timelineOffset", "trimStart", "trimEnd"] as const) expect(L[key], `${where}: ${key} <= T`).toBeLessThanOrEqual(T_MAX);
    // (ii) 外側区間に収まる
    expect(L.timelineOffset, `${where}: start >= O`).toBeGreaterThanOrEqual(outerP.timelineOffset);
    expect(clipEndTime(L), `${where}: end <= OE`).toBeLessThanOrEqual(outerEnd);
    // (iii) 長さが正
    expect(L.trimEnd, `${where}: trimEnd > trimStart`).toBeGreaterThan(L.trimStart);
    // (iv) 素材範囲
    const src = outerP.compound?.clips.find((c) => c.id === L.id);
    expect(src, `${where}: source inner`).toBeDefined();
    expect(src!.trimStart, `${where}: a <= trimStart`).toBeLessThanOrEqual(L.trimStart);
    expect(L.trimEnd, `${where}: trimEnd <= b`).toBeLessThanOrEqual(src!.trimEnd);
    // (v) compound キーなし・JSON 往復で不変
    expect(own(L, "compound"), `${where}: no compound`).toBe(false);
    expect(json(L), `${where}: json round trip`).toEqual(L);
  }
  return leaves;
}

/** A.5 の式を正規化済みの値に当てた、内側 c の可視判定(CC-19 の個数・P-2 用) */
function expansionWindow(P: TimelineClip, c: TimelineClip) {
  const { timelineOffset: O, trimStart: ws, trimEnd: we, speed: S } = sanitizeClipTiming(P);
  const OE = clipEndTime(P);
  const { timelineOffset: o, trimStart: a, trimEnd: b, speed: s } = sanitizeClipTiming(c);
  const e = o + (b - a) / s;
  const vs = Math.max(o, ws);
  const ve = Math.min(e, we);
  const t0 = O + (vs - ws) / S;
  const t1 = Math.min(OE, O + (ve - ws) / S);
  const live = we > ws && OE > O;
  const width = t1 - t0;
  return { live, width, cut: live && ve > vs, visible: live && ve > vs && width >= MIN_EXPANDED_CLIP_SECONDS };
}

/** 呼び出しが 1000 ms 未満で終わることを確認して結果を返す */
function timed<R>(f: () => R): R {
  const start = performance.now();
  const value = f();
  expect(performance.now() - start).toBeLessThan(1000);
  return value;
}

// ---------------------------------------------------------------------------------------------

describe("compound clips (Track 3A)", () => {
  it("CC-01: isCompoundClip は compound.clips が配列のオブジェクトだけを複合と判定する", () => {
    expect(isCompoundClip(N1)).toBe(true);
    expect(isCompoundClip({ compound: { clips: [] } })).toBe(true);
    for (const v of [A, null, undefined, 42, [], { compound: null }, { compound: [] }, { compound: { clips: "x" } }, { compound: { label: "x" } }]) {
      expect(isCompoundClip(v)).toBe(false);
    }
  });

  it("CC-02: nestClips は選択クリップを 1 個の複合クリップに置き換える", () => {
    const res = nestClips(TRACKS, "v1", ["b", "c"], { id: "n1" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.clipId).toBe("n1");
    expect(clipsOf(res.tracks)).toStrictEqual([A, N1, D]);
    // 外側は 10 キーだけ
    expect(Object.keys(clipsOf(res.tracks)[1]).sort()).toEqual(
      ["compound", "duration", "id", "name", "sourceUri", "speed", "timelineOffset", "trimEnd", "trimStart", "volume"],
    );
    expect(clipsOf(res.tracks)[0]).toBe(A);
    expect(clipsOf(res.tracks)[2]).toBe(D);
    expect(trackById(res.tracks, "aud")).toBe(AUD);

    // label
    const trimmed = nest(TRACKS, ["b", "c"], { id: "n1", label: "  旅行  " });
    const outer = clipsOf(trimmed.tracks)[1];
    expect(outer.compound?.label).toBe("旅行");
    expect(outer.name).toBe("旅行");

    // 80 コードポイントで切り詰め(サロゲートを割らない)
    const long = clipsOf(nest(TRACKS, ["b", "c"], { id: "n1", label: "x".repeat(81) }).tracks)[1];
    expect(long.compound?.label).toBe("x".repeat(MAX_COMPOUND_LABEL_LENGTH));
    expect(long.name).toBe("x".repeat(MAX_COMPOUND_LABEL_LENGTH));
    const emoji = clipsOf(nest(TRACKS, ["b", "c"], { id: "n1", label: "😀".repeat(100) }).tracks)[1];
    expect(emoji.compound?.label).toBe("😀".repeat(80));
    expect(cp(emoji.compound!.label)).toBe(80);
    expect(emoji.name).toBe("😀".repeat(80));

    // 深く凍結した入力でも例外なし
    const frozen = deepFreeze(structuredClone(TRACKS));
    expect(() => nestClips(frozen, "v1", ["b", "c"], { id: "n1" })).not.toThrow();

    // JSON 往復で不変
    expect(json(res.tracks)).toEqual(res.tracks);

    // 隙間 [6, 8) を挟む選択も成功
    const gap = nest(TRACKS, ["c", "d"]);
    const gapOuter = byId(clipsOf(gap.tracks), "n1");
    expect(gapOuter).toMatchObject({ timelineOffset: 4, duration: 5 });
    expect(gapOuter.compound?.clips.map((c) => c.timelineOffset)).toEqual([0, 4]);
  });

  it("CC-03: nestClips は不正な選択を理由付きで拒否する(その1)", () => {
    const reason = (tracks: readonly TimelineTrack[], ids: string[], options: { id: string } = { id: "n1" }, trackId = "v1") => {
      const r = nestClips(tracks, trackId, ids, options);
      return r.ok ? "ok" : r.reason;
    };
    expect(reason(TRACKS, ["b", "c"], { id: "" })).toBe("invalid-id");
    expect(reason(TRACKS, ["b", "c"], { id: "a" })).toBe("invalid-id");
    expect(reason(TRACKS, [])).toBe("too-few");
    expect(reason(TRACKS, ["b"])).toBe("too-few");
    expect(reason(TRACKS, ["b", "b"])).toBe("too-few");
    expect(reason(TRACKS, ["b", "zz"])).toBe("not-found");
    expect(reason(TRACKS, ["b", "c"], { id: "n1" }, "nope")).toBe("not-found");
    // 別トラックのクリップは直下に無い扱い
    expect(reason(TRACKS, ["b", "x1"])).toBe("not-found");
    // 複合は入れ子にできない
    expect(reason(NESTED, ["n1", "d"], { id: "n2" })).toBe("nested");

    // 正準でないタイミング
    const badTimings: [string, Partial<TimelineClip>][] = [
      ["trimEnd === trimStart", { trimStart: 1, trimEnd: 1 }],
      ["speed 0", { speed: 0 }],
      ["timelineOffset NaN", { timelineOffset: NaN }],
      ["timelineOffset -1", { timelineOffset: -1 }],
    ];
    for (const [label, patch] of badTimings) {
      const tracks = [vtrack([{ ...clip("x", 0, 0, 2), ...patch }, C])];
      expect(reason(tracks, ["x", "c"]), label).toBe("invalid-timing");
    }

    // 優先順位
    expect(reason(TRACKS, ["b"], { id: "a" })).toBe("invalid-id");
    expect(reason(NESTED, ["n1", "zz"], { id: "n2" })).toBe("not-found");

    // 拒否時は tracks を作らず、入力は不変
    const snapshot = structuredClone(TRACKS);
    const frozen = deepFreeze(structuredClone(TRACKS));
    const rejected = nestClips(frozen, "v1", ["b", "zz"], { id: "n1" });
    expect(rejected.ok).toBe(false);
    expect(own(rejected, "tracks")).toBe(false);
    expect(frozen).toEqual(snapshot);
    expect(TRACKS).toEqual(snapshot);
  });

  it("CC-04: nestClips は非連続と重なりを拒否し、接触と隙間は許可する", () => {
    const reason = (tracks: readonly TimelineTrack[], ids: string[]) => {
      const r = nestClips(tracks, "v1", ids, { id: "n1" });
      return r.ok ? "ok" : r.reason;
    };
    // b が選択の隙間にある
    expect(reason(TRACKS, ["a", "c"])).toBe("non-contiguous");

    // e [3,5) は b と c の両方に重なる
    const E = clip("e", 3, 0, 2);
    const withE = [track("video", [A, B, C, D, E], { id: "v1", label: "V1" })];
    expect(reason(withE, ["b", "c"])).toBe("overlap");
    // 両方に該当する場合は non-contiguous が先
    expect(reason(withE, ["a", "c"])).toBe("non-contiguous");

    // 端が接するだけ(A の終端 2 = b の開始)は交わりに数えない
    expect(reason(TRACKS, ["b", "c"])).toBe("ok");

    // 長さ 0 の非選択クリップが範囲内にあっても成功
    const Z = clip("z", 3, 1, 1);
    expect(reason([track("video", [A, B, Z, C, D], { id: "v1", label: "V1" })], ["b", "c"])).toBe("ok");

    // UI 用の純粋関数
    expect(nestRangeIds(V, "d", "b")).toEqual(["b", "c", "d"]);
    expect(nestRangeIds(V, "b", "b")).toEqual(["b"]);
    expect(nestRangeIds(V, "b", "zz")).toEqual([]);
    expect(nestRangeIds(V, "zz", "b")).toEqual([]);

    const reasons: NestRejection[] = ["invalid-id", "too-few", "not-found", "nested", "invalid-timing", "non-contiguous", "overlap"];
    const messages = reasons.map((r) => nestRejectionMessage(r));
    for (const m of messages) {
      expect(typeof m).toBe("string");
      expect(m.length).toBeGreaterThan(0);
    }
    expect(new Set(messages).size).toBe(7);
  });

  it("CC-05: unnestClip は未編集の複合クリップを元のクリップ列に戻す", () => {
    const res = unnestClip(NESTED, "n1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.clipIds).toEqual(["b", "c"]);
    expect(clipsOf(res.tracks)).toStrictEqual([A, B, C, D]);
    for (const c of clipsOf(res.tracks)) expect(own(c, "compound")).toBe(false);
    expect(trackById(res.tracks, "aud")).toBe(AUD);

    const missing = unnestClip(NESTED, "zz");
    expect(missing).toEqual({ ok: false, reason: "not-found" });
    expect(unnestClip(NESTED, "a")).toEqual({ ok: false, reason: "not-compound" });
    expect(unnestClip(NESTED, "n1", "aud")).toEqual({ ok: false, reason: "not-found" });

    // 内側 0 個の複合は、成功して外側が消える
    const empty = outerOf("e0", 4, []);
    const emptyTracks = [vtrack([A, empty, D])];
    const emptied = unnestClip(emptyTracks, "e0");
    expect(emptied.ok).toBe(true);
    if (!emptied.ok) return;
    expect(emptied.clipIds).toEqual([]);
    expect(clipsOf(emptied.tracks).map((c) => c.id)).toEqual(["a", "d"]);
  });

  it("CC-06: 外側を移動した複合クリップは同じ相対位置で展開される", () => {
    const moved = withOuter(NESTED, { timelineOffset: 10 });
    const out = clipsOf(unnest(moved, "n1").tracks);
    const b = byId(out, "b");
    const c = byId(out, "c");
    expect(b.timelineOffset).toBe(10);
    expect(c.timelineOffset).toBe(12);
    expect(b).toStrictEqual({ ...B, timelineOffset: 10 });
    expect(c).toStrictEqual({ ...C, timelineOffset: 12 });
    // 出力区間は外側の区間 [10, 14) に収まる
    for (const x of [b, c]) {
      expect(x.timelineOffset).toBeGreaterThanOrEqual(10);
      expect(clipEndTime(x)).toBeLessThanOrEqual(14);
    }
  });

  it("CC-07: 外側をトリムした複合クリップは窓の内側だけが展開される", () => {
    const expand = (tracks: TimelineTrack[]) => clipsOf(unnest(tracks, "n1").tracks).filter((c) => !["a", "d"].includes(c.id));

    // 窓 [1, 3)
    const mid = expand(withOuter(NESTED, { trimStart: 1, trimEnd: 3 }));
    expect(mid.map((c) => c.id)).toEqual(["b", "c"]);
    expect(byId(mid, "b")).toMatchObject({ timelineOffset: 2, trimStart: 2, trimEnd: 4, speed: 2 });
    expect(byId(mid, "c")).toMatchObject({ timelineOffset: 3, trimStart: 2, trimEnd: 3 });

    // 窓 [2, 4) → c だけ
    const tail = expand(withOuter(NESTED, { trimStart: 2, trimEnd: 4 }));
    expect(tail.map((c) => c.id)).toEqual(["c"]);
    expect(byId(tail, "c")).toMatchObject({ timelineOffset: 2, trimStart: 2, trimEnd: 4 });

    // 窓が空(trimEnd <= trimStart)→ 0 個。外側は取り除かれる
    for (const window of [{ trimStart: 2, trimEnd: 2 }, { trimStart: 3, trimEnd: 1 }]) {
      const r = unnest(withOuter(NESTED, window), "n1");
      expect(r.clipIds).toEqual([]);
      expect(clipsOf(r.tracks).map((c) => c.id)).toEqual(["a", "d"]);
    }

    // 逆再生: 素材の末尾から消費する
    const reversed = expand(withOuter(withInner(NESTED, "b", { isReversed: true }), { trimStart: 1, trimEnd: 3 }));
    expect(byId(reversed, "b")).toMatchObject({ trimStart: 0, trimEnd: 2, isReversed: true });

    // keyframes: 頭を切ると sliceKeyframesForSubclip と同じ結果
    const keyframes = [
      { id: "k1", time: 0, property: "x" as const, value: 0, easing: "linear" as const },
      { id: "k2", time: 2, property: "x" as const, value: 100, easing: "linear" as const },
    ];
    const kfOut = expand(withOuter(withInner(NESTED, "c", { keyframes }), { trimStart: 3, trimEnd: 4 }));
    expect(kfOut.map((c) => c.id)).toEqual(["c"]);
    const expectedKeyframes = sliceKeyframesForSubclip(keyframes, 1, 1, "c");
    expect(expectedKeyframes).toBeDefined();
    expect(byId(kfOut, "c").keyframes).toEqual(expectedKeyframes);

    // 頭を切ると transition は外れる
    const trOut = expand(withOuter(withInner(NESTED, "b", { transition: { type: "fade", duration: 1 } }), { trimStart: 1, trimEnd: 3 }));
    expect(own(byId(trOut, "b"), "transition")).toBe(false);

    // freezeFrameAt: 頭を 1 秒切ると 1.5 → 0.5
    const frOut = expand(withOuter(withInner(NESTED, "c", { freezeFrameAt: 1.5 }), { trimStart: 3, trimEnd: 4 }));
    expect(byId(frOut, "c").freezeFrameAt).toBe(0.5);
  });

  it("CC-08: 外側の speed と volume は内側へ乗算される", () => {
    const expand = (tracks: TimelineTrack[]) => clipsOf(unnest(tracks, "n1").tracks).filter((c) => !["a", "d"].includes(c.id));

    const fast = expand(withOuter(NESTED, { speed: 2 }));
    expect(byId(fast, "b")).toMatchObject({ timelineOffset: 2, speed: 4, trimStart: 0, trimEnd: 4 });
    expect(byId(fast, "c")).toMatchObject({ timelineOffset: 3, speed: 2, trimStart: 2, trimEnd: 4 });

    const fastWindow = expand(withOuter(NESTED, { speed: 2, trimStart: 1, trimEnd: 3 }));
    expect(byId(fastWindow, "b")).toMatchObject({ timelineOffset: 2, trimStart: 2, trimEnd: 4, speed: 4 });
    expect(byId(fastWindow, "c")).toMatchObject({ timelineOffset: 2.5, trimStart: 2, trimEnd: 3, speed: 2 });

    // volume
    const quiet = expand(withOuter(withInner(NESTED, "b", { volume: 0.5 }), { volume: 0.5 }));
    expect(byId(quiet, "b").volume).toBe(0.25);

    // keyframes の time は speed で割る
    const keyframes = [
      { id: "k1", time: 0, property: "x" as const, value: 0, easing: "linear" as const },
      { id: "k2", time: 2, property: "x" as const, value: 100, easing: "linear" as const },
    ];
    const kf = expand(withOuter(withInner(NESTED, "c", { keyframes }), { speed: 2 }));
    expect(byId(kf, "c").keyframes?.map((k) => k.time)).toEqual([0, 1]);

    // 内側 transition.duration は speed で割る
    const tr = expand(withOuter(withInner(NESTED, "b", { transition: { type: "fade", duration: 1 } }), { speed: 2 }));
    expect(byId(tr, "b").transition).toEqual({ type: "fade", duration: 0.5 });

    // 外側 transition は先頭の出力へ。c は変化なし
    const outerTr = expand(withOuter(NESTED, { transition: { type: "fade", duration: 0.5 } }));
    expect(byId(outerTr, "b").transition).toEqual({ type: "fade", duration: 0.5 });
    expect(own(byId(outerTr, "c"), "transition")).toBe(false);

    // 外側 transition が "none" なら内側の値のまま
    const noneTr = expand(withOuter(withInner(NESTED, "b", { transition: { type: "fade", duration: 1 } }), { transition: { type: "none", duration: 0.5 } }));
    expect(byId(noneTr, "b").transition).toEqual({ type: "fade", duration: 1 });

    // 速度範囲
    expect(compoundSpeedRange(N1)).toEqual({ min: 0.25, max: 8 });
    expect(compoundSpeedRange(A)).toEqual({ min: 0.25, max: 10 });
  });

  it("CC-09: flattenCompoundClips は複合の無い入力を同一参照で返し、全複合を展開する", () => {
    expect(flattenCompoundClips(TRACKS)).toBe(TRACKS);

    // 既存 golden の全 entry は複合を持たないので同一参照
    for (const file of ["plan-v1-golden.json", "plan-v2-geom-golden.json"]) {
      for (const entry of fixtureJson(file).entries) {
        const tracks = entry.project.tracks;
        if (tracks) expect(flattenCompoundClips(tracks), `${file}:${entry.name}`).toBe(tracks);
      }
    }

    // nest 結果の flatten
    const flat = flattenCompoundClips(NESTED);
    expect(clipsOf(flat)).toStrictEqual([A, B, C, D]);
    expect(trackById(flat, "aud")).toBe(AUD);

    // 2 トラックに複合がある入力
    const both = nest(NESTED, ["x1", "x2"], { id: "n9" }, "aud").tracks;
    const bothFlat = flattenCompoundClips(both);
    for (const t of bothFlat) for (const c of t.clips) expect(own(c, "compound"), c.id).toBe(false);
    expect(clipsOf(bothFlat, "aud").map((c) => c.id)).toEqual(["x1", "x2"]);

    // 同じ内側 id を持つ複合 n1・n2
    const n2 = { ...N1, id: "n2", timelineOffset: 0 };
    const n1 = { ...N1, timelineOffset: 0 };
    const dup = [track("video", [n1], { id: "v1", label: "V1" }), track("video", [n2], { id: "v2", label: "V2" })];
    const dupFlat = flattenCompoundClips(dup);
    expect(clipsOf(dupFlat, "v1").map((c) => c.id)).toEqual(["b", "c"]);
    expect(clipsOf(dupFlat, "v2").map((c) => c.id)).toEqual(["n2:b", "n2:c"]);

    // 直下に "n2:b" が既にある
    const clash = [...dup, track("audio", [clip("n2:b", 0, 0, 1)], { id: "a9", label: "A9" })];
    const clashFlat = flattenCompoundClips(clash);
    expect(clipsOf(clashFlat, "v1").map((c) => c.id)).toEqual(["b", "c"]);
    expect(clipsOf(clashFlat, "v2").map((c) => c.id)).toEqual(["n2:b~2", "n2:c"]);
    expect(clipsOf(clashFlat, "a9").map((c) => c.id)).toEqual(["n2:b"]);

    // 任意の入力で「複合クリップ id へ順に unnestClip を適用した結果」と一致
    for (const input of [NESTED, both, dup, clash, withOuter(NESTED, { speed: 2, trimStart: 1, trimEnd: 3, timelineOffset: 5 })]) {
      expect(flattenCompoundClips(input)).toEqual(sequentialUnnest(input));
    }

    // splitTimelineClip で内容が複製されても id が一意で、切れ目なく並ぶ
    for (const at of [4, 3]) {
      const halves = splitTimelineClip(N1, at);
      expect(halves, `split at ${at}`).toBeDefined();
      const tracks = [track("video", [A, halves![0], halves![1], D], { id: "v1", label: "V1" })];
      const out = clipsOf(flattenCompoundClips(tracks));
      const ids = out.map((c) => c.id);
      expect(new Set(ids).size, `ids ${ids.join(",")}`).toBe(ids.length);
      const inner = out.filter((c) => !["a", "d"].includes(c.id)).sort((x, y) => x.timelineOffset - y.timelineOffset);
      expect(inner.length).toBeGreaterThanOrEqual(2);
      expect(inner[0].timelineOffset).toBe(2);
      for (let i = 1; i < inner.length; i++) expect(inner[i].timelineOffset, `gapless at ${at}`).toBe(clipEndTime(inner[i - 1]));
      expect(clipEndTime(inner[inner.length - 1])).toBe(6);
    }
  });

  it("CC-10: sanitizeCompoundClips は壊れた複合データを例外なく正規化する", () => {
    // 複合なし・正準は同一参照(冪等)
    expect(sanitizeCompoundClips(TRACKS)).toBe(TRACKS);
    expect(sanitizeCompoundClips(NESTED)).toBe(NESTED);
    // compound: undefined は不在と同じ
    const undef = [vtrack([A, { ...A, id: "u", compound: undefined } as unknown as TimelineClip])];
    expect(sanitizeCompoundClips(undef)).toBe(undef);

    // compound が壊れていれば compound キーが消え、他は同値・クリップ数は不変
    for (const bad of [null, 5, "x", [], {}, { clips: {} }]) {
      const out = sanitizeOne({ ...OUTER_BASE, compound: bad });
      expect(out, JSON.stringify(bad)).toHaveLength(3);
      expect(own(out[1], "compound"), JSON.stringify(bad)).toBe(false);
      expect(out[1]).toStrictEqual(OUTER_BASE);
    }

    // label
    for (const label of [3, "", "  "]) {
      const out = sanitizeOne({ ...OUTER_BASE, compound: { label, clips: GOOD_INNER } });
      expect(out[1].compound?.label, String(label)).toBe(DEFAULT_COMPOUND_LABEL);
    }
    const longLabel = sanitizeOne({ ...OUTER_BASE, compound: { label: "😀".repeat(100), clips: GOOD_INNER } });
    expect(cp(longLabel[1].compound!.label)).toBe(MAX_COMPOUND_LABEL_LENGTH);

    // 内側の壊れた要素を捨てる(有効な 2 個は残り、外側は正準のまま)
    const junk = sanitizeOne({
      ...OUTER_BASE,
      compound: { label: "L", clips: [null, 7, [], {}, { id: 5 }, { id: "" }, ...GOOD_INNER] },
    });
    expect(junk[1]).toStrictEqual({ ...OUTER_BASE, compound: { label: "L", clips: GOOD_INNER } });

    // 内側の数値
    const nanOffset = sanitizeOne({
      ...OUTER_BASE, duration: 2, trimEnd: 2,
      compound: { label: "L", clips: [{ ...clip("p", 0, 0, 2), timelineOffset: null }] },
    });
    expect(nanOffset[1].compound?.clips[0].timelineOffset).toBe(0);
    const zeroSpeed = sanitizeOne({
      ...OUTER_BASE, duration: 2, trimEnd: 2,
      compound: { label: "L", clips: [{ ...clip("p", 0, 0, 2), speed: 0 }] },
    });
    expect(zeroSpeed[1].compound?.clips[0].speed).toBe(1);

    // 長さが 0 以下の内側は捨てる
    const empty = sanitizeOne({
      ...OUTER_BASE, duration: 2, trimEnd: 2,
      compound: { label: "L", clips: [clip("p", 0, 0, 2), clip("q", 2, 1, 1), clip("r", 2, 3, 1)] },
    });
    expect(empty[1].compound?.clips.map((c) => c.id)).toEqual(["p"]);

    // 内側 id 重複
    const dupIds = sanitizeOne({
      ...OUTER_BASE,
      compound: { label: "L", clips: [GOOD_INNER[0], { ...GOOD_INNER[1], id: "b" }] },
    });
    expect(dupIds[1].compound?.clips.map((c) => c.id)).toEqual(["b", "b~2"]);

    // 深さ 2 / 3 は展開済みの内側にする
    const X = outerOf("x", 1, [{ ...B, timelineOffset: 0 }, { ...C, timelineOffset: 2 }], "X");
    const Z0 = clip("z", 0, 0, 1);
    const Y = { ...outerOf("y", 0, [Z0, X], "Y"), duration: 99, trimEnd: 99 };
    const depth2 = clipsOf(sanitizeCompoundClips([vtrack([Y])]))[0];
    expect(depth2.compound?.clips).toStrictEqual([Z0, { ...B, timelineOffset: 1 }, { ...C, timelineOffset: 3 }]);
    for (const c of depth2.compound!.clips) expect(own(c, "compound")).toBe(false);
    expect(depth2.duration).toBe(5);
    expect(depth2.trimEnd).toBe(5);

    const W = outerOf("w", 3, [outerOf("y", 0, [Z0, X], "Y")], "W");
    const depth3 = clipsOf(sanitizeCompoundClips([vtrack([W])]))[0];
    expect(depth3.compound?.clips).toStrictEqual([Z0, { ...B, timelineOffset: 1 }, { ...C, timelineOffset: 3 }]);
    for (const c of depth3.compound!.clips) expect(own(c, "compound")).toBe(false);
    expect(depth3.duration).toBe(5);

    // 深さ 5000 でも例外を出さず、内側に compound キーが残らない
    expect(MAX_COMPOUND_DEPTH).toBe(8);
    let deep: Record<string, unknown> = { ...clip("leaf", 0, 0, 2) };
    for (let i = 0; i < 5000; i++) {
      deep = { id: `n${i}`, sourceUri: "", name: "n", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 0, speed: 1, volume: 1, compound: { label: "c", clips: [deep] } };
    }
    const deepTracks = [vtrack([deep])];
    expect(() => sanitizeCompoundClips(deepTracks)).not.toThrow();
    expect(() => flattenCompoundClips(deepTracks)).not.toThrow();
    const deepSanitized = sanitizeCompoundClips(deepTracks);
    expect(clipsOf(deepSanitized)).toHaveLength(1);
    for (const inner of clipsOf(deepSanitized)[0].compound?.clips ?? []) expect(own(inner, "compound")).toBe(false);
    for (const c of clipsOf(flattenCompoundClips(deepTracks))) expect(own(c, "compound")).toBe(false);

    // 外側
    const outerFix = sanitizeOne({ ...OUTER_BASE, sourceUri: "x", duration: 99, trimEnd: 99, compound: { label: "L", clips: GOOD_INNER } });
    expect(outerFix[1]).toStrictEqual({ ...OUTER_BASE, compound: { label: "L", clips: GOOD_INNER } });

    // 未知キーは外側・内側・compound 直下とも保持
    const future = sanitizeOne({
      ...OUTER_BASE, futureClip: 1,
      compound: { label: "L", futureCompound: 2, clips: [{ ...GOOD_INNER[0], futureClip: 3 }, GOOD_INNER[1]] },
    });
    expect((future[1] as unknown as Record<string, unknown>).futureClip).toBe(1);
    expect((future[1].compound as unknown as Record<string, unknown>).futureCompound).toBe(2);
    expect((future[1].compound!.clips[0] as unknown as Record<string, unknown>).futureClip).toBe(3);

    // 深く凍結した壊れ入力でも例外なし。出力は JSON 往復で不変
    const brokenInput = deepFreeze(
      structuredClone([
        vtrack([A, { ...OUTER_BASE, compound: { label: 3, clips: [null, { ...clip("p", 0, 0, 2), timelineOffset: NaN, speed: 0 }, ...GOOD_INNER] } }, D]),
      ]),
    );
    expect(() => sanitizeCompoundClips(brokenInput)).not.toThrow();
    const brokenOut = sanitizeCompoundClips(brokenInput);
    expect(json(brokenOut)).toEqual(brokenOut);
    // 2 回目は同一参照
    expect(sanitizeCompoundClips(brokenOut)).toBe(brokenOut);

    // 全域性: tracks / clips が配列でないときは変えずに返す
    const notArray = "x" as unknown as TimelineTrack[];
    expect(sanitizeCompoundClips(notArray)).toBe(notArray);
    const noClips = [{ ...V, clips: undefined as unknown as TimelineClip[] }];
    expect(() => sanitizeCompoundClips(noClips)).not.toThrow();
    expect(sanitizeCompoundClips(noClips)).toBe(noClips);
    // クリップ自体が壊れていても例外なし
    expect(() => sanitizeCompoundClips([vtrack([null, 3, broken({ compound: { clips: [] } })])])).not.toThrow();
  });

  it("CC-11: 複合クリップは buildRenderPlan と interchange で展開後と同じ結果になり、migrate を素通りする", () => {
    const P = project({ tracks: [V] });
    const Pn = project({ tracks: [nest([V], ["b", "c"]).tracks[0]] });
    const before = structuredClone(Pn);
    expect(planKey(Pn)).toBe(planKey(P));
    expect(planKey(Pn, "v2")).toBe(planKey(P, "v2"));
    // buildRenderPlan は入力を変更しない
    expect(Pn).toEqual(before);

    // 外側を移動・トリム・speed 2 にした場合は unnestClip 後と一致
    const edited = withOuter([nest([V], ["b", "c"]).tracks[0]], { timelineOffset: 4, trimStart: 1, trimEnd: 3, speed: 2 });
    const Pe = project({ tracks: edited });
    const Pu = project({ tracks: unnest(edited, "n1").tracks });
    expect(planKey(Pe)).toBe(planKey(Pu));
    expect(planKey(Pe, "v2")).toBe(planKey(Pu, "v2"));

    // 中身が空の複合だけの video トラック = クリップ 0 個の video トラック
    const Pempty = project({ tracks: [vtrack([outerOf("e0", 0, [])])] });
    const Pnone = project({ tracks: [vtrack([])] });
    expect(planKey(Pempty)).toBe(planKey(Pnone));
    expect(planKey(Pempty, "v2")).toBe(planKey(Pnone, "v2"));

    // interchange
    expect(interchangeTracks(Pn, 30)).toEqual(interchangeTracks(P, 30));
    expect(interchangeTracks(Pe, 30)).toEqual(interchangeTracks(Pu, 30));

    // migrateProject は複合を素通しする(現行実装のままで成立する前提を固定)
    const T = "2026-01-01T00:00:00.000Z";
    const v2clip = { ...clip("c1", 0, 0, 10), compound: { label: "複合", clips: [clip("i1", 0, 0, 2)] } };
    const v2 = {
      schemaVersion: 2, id: "p1", title: "t", thumbnailUri: null, createdAt: T, updatedAt: T,
      aspectRatio: "16:9", textRefWidth: 360,
      tracks: [{ id: "v1", type: "video", label: "V1", clips: [v2clip], isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false }],
      textOverlays: [],
    };
    const m2 = migrateProject(structuredClone(v2));
    expect(m2.project).toStrictEqual(v2);
    expect(m2.report).toEqual({ migrated: false, dropped: [], repaired: [] });

    const v1clip = { ...clip("c1", 0, 0, 10), compound: { label: "複合", clips: [clip("i1", 0, 0, 2)] } };
    const v1 = {
      id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T, updatedAt: T,
      trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
      frameLayout: "single", frameSlots: [],
      tracks: [{ id: "v1", type: "video", label: "V1", clips: [v1clip], isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false }],
    };
    const m1 = migrateProject(structuredClone(v1));
    const outClip = (m1.project.tracks[0] as unknown as { clips: Record<string, unknown>[] }).clips[0];
    expect(outClip.compound).toStrictEqual(v1clip.compound);
  });

  it("CC-12: 複合化と展開はそれぞれ 1 回の Undo で戻り、エディタ状態を往復しても保たれる", () => {
    const p0 = project({ tracks: [V, AUD] });
    const d0 = deriveEditorState(p0);

    // (1) at: 1000 の tracks 変更 SYNC(複合化とまとまってはいけない先行編集)
    const tracks1 = d0.tracks.map((t) => (t.id === "v1" ? { ...t, clips: [{ ...A, volume: 0.5 }, ...t.clips.slice(1)] } : t));
    const payload1 = buildSyncPayload({ ...pickSyncFields(d0), tracks: tracks1 }, pickSyncFields(d0))!;
    expect(payload1).not.toBeNull();
    const st1 = editorReducer(startState(p0), { type: "SYNC_CURRENT_PROJECT", payload: payload1, at: 1000 });
    expect(st1.past).toHaveLength(1);

    // (2) at なしで nest 後 tracks の SYNC
    const d1 = deriveEditorState(st1.currentProject!);
    const nestedTracks = nest(d1.tracks, ["b", "c"]).tracks;
    const payload2 = buildSyncPayload({ ...pickSyncFields(d1), tracks: nestedTracks }, pickSyncFields(d1))!;
    expect(payload2).not.toBeNull();
    const st2 = editorReducer(st1, { type: "SYNC_CURRENT_PROJECT", payload: payload2 });
    expect(st2.past).toHaveLength(st1.past.length + 1);
    expect(st2.currentProject!.tracks).toEqual(nestedTracks);

    const undone = editorReducer(st2, { type: "UNDO" });
    expect(undone.currentProject!.tracks).toEqual(st1.currentProject!.tracks);
    const redone = editorReducer(undone, { type: "REDO" });
    expect(redone.currentProject!.tracks).toEqual(nestedTracks);

    // 展開も同様
    const d2 = deriveEditorState(redone.currentProject!);
    const unnestedTracks = unnest(d2.tracks, "n1").tracks;
    const payload3 = buildSyncPayload({ ...pickSyncFields(d2), tracks: unnestedTracks }, pickSyncFields(d2))!;
    expect(payload3).not.toBeNull();
    const st3 = editorReducer(redone, { type: "SYNC_CURRENT_PROJECT", payload: payload3 });
    expect(st3.past).toHaveLength(redone.past.length + 1);
    expect(st3.currentProject!.tracks).toEqual(unnestedTracks);
    const undone3 = editorReducer(st3, { type: "UNDO" });
    expect(undone3.currentProject!.tracks).toEqual(nestedTracks);
    const redone3 = editorReducer(undone3, { type: "REDO" });
    expect(redone3.currentProject!.tracks).toEqual(unnestedTracks);

    // 複合を含む正準プロジェクト: derive は同一参照、再 derive 後に差分なし
    const pc = project({ tracks: NESTED });
    const dc = deriveEditorState(pc);
    expect(dc.tracks).toBe(pc.tracks);
    expect(buildSyncPayload(pickSyncFields(dc), pickSyncFields(dc))).toBeNull();

    // 壊れた複合を含むプロジェクトは正規化される
    const brokenTracks = [vtrack([A, { ...OUTER_BASE, compound: { label: 3, clips: [null, ...GOOD_INNER] } }, D])];
    const pb = project({ tracks: brokenTracks });
    expect(deriveEditorState(pb).tracks).toEqual(sanitizeCompoundClips(brokenTracks));

    // Apply: 複合を含む tracks は同一参照のまま
    expect(buildApplyUpdates(dc, lookup).tracks).toBe(dc.tracks);
  });

  it("CC-13: 非 2 進値の複合化と展開の往復は外側区間に収まり、トリムを変えない", () => {
    const A13 = clip("a", 0.1, 0, 0.1);
    const B13 = clip("b", 0.2, 0.1, 0.7);
    const base = [vtrack([A13, B13])];

    // 前提(L-10): 外側の終端は元の b の終端 0.8 より 1 ulp 小さい
    const nested = nest(base, ["a", "b"]).tracks;
    const nestedOuter = byId(clipsOf(nested), "n1");
    expect(clipEndTime(nestedOuter)).toBe(0.7999999999999999);
    expect(clipEndTime(nestedOuter)).toBeLessThan(0.8);

    // 展開: a は元と同一、b は timelineOffset 以外が同値で、timelineOffset は元以下かつ差 1e-12 以下
    const leaves = expectInv(nested, "nest→unnest");
    expect(leaves.map((c) => c.id)).toEqual(["a", "b"]);
    expect(byId(leaves, "a")).toStrictEqual(A13);
    const { timelineOffset: bOffset, ...bRest } = byId(leaves, "b");
    const { timelineOffset: _origOffset, ...bOrigRest } = B13;
    expect(bRest).toStrictEqual(bOrigRest);
    expect(bOffset).toBeLessThanOrEqual(0.2);
    expect(0.2 - bOffset).toBeLessThanOrEqual(1e-12);

    // 10 回往復しても trimStart / trimEnd / speed は === で不変、timelineOffset のずれは 1e-12 以下
    const roundTrip = (tracks: TimelineTrack[], originals: TimelineClip[]) => {
      let cur = tracks;
      for (let i = 0; i < 10; i++) {
        const n = nest(cur, originals.map((c) => c.id));
        expectInv(n.tracks, `round ${i}`);
        cur = unnest(n.tracks, "n1").tracks;
      }
      expect(clipsOf(cur).map((c) => c.id)).toEqual(originals.map((c) => c.id));
      for (const orig of originals) {
        const got = byId(clipsOf(cur), orig.id);
        expect(got.trimStart, `${orig.id}.trimStart`).toBe(orig.trimStart);
        expect(got.trimEnd, `${orig.id}.trimEnd`).toBe(orig.trimEnd);
        expect(got.speed, `${orig.id}.speed`).toBe(orig.speed);
        expect(Math.abs(got.timelineOffset - orig.timelineOffset), `${orig.id}.timelineOffset`).toBeLessThanOrEqual(1e-12);
      }
    };
    roundTrip(base, [A13, B13]);

    // 外側 speed 3 と 0.7: INV が成り立ち、両葉の trimStart / trimEnd は元値と ===
    for (const speed of [3, 0.7]) {
      const out = expectInv(withOuter(nested, { speed }), `outer speed ${speed}`);
      expect(out.map((c) => c.id)).toEqual(["a", "b"]);
      for (const orig of [A13, B13]) {
        const got = byId(out, orig.id);
        expect(got.trimStart, `speed ${speed}: ${orig.id}.trimStart`).toBe(orig.trimStart);
        expect(got.trimEnd, `speed ${speed}: ${orig.id}.trimEnd`).toBe(orig.trimEnd);
      }
    }

    // Fable B-1 の入力(外側の終端が元の終端を越えて葉の終端が外側区間をはみ出していた)
    const A_B1 = clip("a", 0.74, 4.25, 6.38);
    const B_B1 = clip("b", 2.87, 3.8, 11.88);
    const b1 = [vtrack([A_B1, B_B1])];
    const b1Nested = nest(b1, ["a", "b"]).tracks;
    const b1Leaves = expectInv(b1Nested, "B-1");
    expect(b1Leaves.map((c) => c.id)).toEqual(["a", "b"]);
    for (const orig of [A_B1, B_B1]) {
      const got = byId(b1Leaves, orig.id);
      expect(got.trimStart, `B-1 ${orig.id}.trimStart`).toBe(orig.trimStart);
      expect(got.trimEnd, `B-1 ${orig.id}.trimEnd`).toBe(orig.trimEnd);
      expect(got.speed, `B-1 ${orig.id}.speed`).toBe(orig.speed);
      expect(got.timelineOffset, `B-1 ${orig.id}.timelineOffset`).toBeLessThanOrEqual(orig.timelineOffset);
      expect(orig.timelineOffset - got.timelineOffset, `B-1 ${orig.id}.timelineOffset drift`).toBeLessThanOrEqual(1e-12);
    }
    expect(clipEndTime(byId(b1Leaves, "b"))).toBeLessThanOrEqual(clipEndTime(byId(clipsOf(b1Nested), "n1")));
    roundTrip(b1, [A_B1, B_B1]);
    for (const speed of [3, 0.7]) {
      const out = expectInv(withOuter(b1Nested, { speed }), `B-1 outer speed ${speed}`);
      for (const orig of [A_B1, B_B1]) {
        expect(byId(out, orig.id).trimStart).toBe(orig.trimStart);
        expect(byId(out, orig.id).trimEnd).toBe(orig.trimEnd);
      }
    }
  });

  it("CC-14: 1e300 の破損値でも有限時間で終わり、有限で正準な結果を返す", () => {
    const inner = [
      clip("b", 1e300, 1e300, 1e300),
      clip("c", 0, 0, 1e300, { volume: 1e300, freezeFrameAt: 1e300 }),
      clip("d", 5, 0, 1e300, { isReversed: true, speed: 1e300 }),
    ];
    const extra = { trimEnd: 1e300, speed: 1e300, volume: 1e300, duration: 1e300 };
    const tracks = compoundTracks(inner, extra);

    // 正規化: b は長さ 0 になって捨てられる
    const sanitized = timed(() => sanitizeCompoundClips(tracks));
    const P = byId(clipsOf(sanitized), "n1");
    expect(P.compound?.clips.map((c) => c.id)).toEqual(["c", "d"]);
    expect(byId(P.compound!.clips, "c").trimEnd).toBe(1e7);
    expect(byId(P.compound!.clips, "d").trimEnd).toBe(1e7);
    expect(byId(P.compound!.clips, "d").speed).toBe(16);
    expect(P).toMatchObject({ duration: 1e7, trimEnd: 1e7, speed: 1 });
    // 2 回目は同一参照
    expect(sanitizeCompoundClips(sanitized)).toBe(sanitized);

    // 展開
    const r = timed(() => unnestClip(tracks, "n1"));
    expect(r.ok).toBe(true);
    const leaves = expectInv(tracks, "1e300");
    expect(leaves.map((c) => c.id)).toEqual(["c", "d"]);
    expect(byId(leaves, "c")).toMatchObject({
      timelineOffset: 2,
      trimStart: 0,
      trimEnd: 1e7,
      speed: 1,
      volume: Number.MAX_VALUE,
      freezeFrameAt: 1e300,
    });
    expect(byId(leaves, "d")).toMatchObject({ timelineOffset: 7, trimStart: 0, trimEnd: 1e7, speed: 16, volume: 1e300 });
    const flat = timed(() => flattenCompoundClips(tracks));
    expect(flat).toEqual(unnest(tracks, "n1").tracks);

    // 外側 timelineOffset: 1e300 → 正規化後 1e7、展開は成功して 0 個
    const farTracks = compoundTracks(inner, { ...extra, timelineOffset: 1e300 });
    const farSanitized = timed(() => sanitizeCompoundClips(farTracks));
    expect(byId(clipsOf(farSanitized), "n1").timelineOffset).toBe(1e7);
    expect(sanitizeCompoundClips(farSanitized)).toBe(farSanitized);
    const far = timed(() => unnestClip(farTracks, "n1"));
    expect(far.ok).toBe(true);
    if (!far.ok) return;
    expect(far.clipIds).toEqual([]);
    expect(clipsOf(far.tracks)).toEqual([]);
    timed(() => flattenCompoundClips(farTracks));
  }, 60_000);

  it("CC-15: 巨大な trimEnd を持つ逆再生クリップは上限に丸められ、窓の中だけが展開される", () => {
    const inner = [clip("b", 0, 0, 1e20, { isReversed: true })];
    const tracks = compoundTracks(inner);

    const sanitized = sanitizeCompoundClips(tracks);
    const P = byId(clipsOf(sanitized), "n1");
    expect(P.compound?.clips[0].trimEnd).toBe(1e7);
    expect(P.duration).toBe(1e7);
    expect(P.trimEnd).toBe(10);
    expect(sanitizeCompoundClips(sanitized)).toBe(sanitized);

    const leaves = expectInv(tracks, "default window");
    expect(leaves).toHaveLength(1);
    expect(leaves[0]).toMatchObject({ timelineOffset: 2, trimStart: 9999990, trimEnd: 10000000, speed: 1 });
    expect(clipEndTime(leaves[0])).toBe(12);

    const windowed = expectInv(compoundTracks(inner, { trimStart: 3, trimEnd: 7 }), "window [3, 7)");
    expect(windowed).toHaveLength(1);
    expect(windowed[0]).toMatchObject({ timelineOffset: 2, trimStart: 9999993, trimEnd: 9999997 });

    // T を超える値・T に張り付く値を持つ直下クリップは複合化できない
    const w = clip("w", 0, 0, 2);
    const hugeTrim = nestClips([vtrack([clip("x", 0, 0, 1e20), w])], "v1", ["x", "w"], { id: "n1" });
    expect(hugeTrim).toEqual({ ok: false, reason: "invalid-timing" });
    const atLimit = nestClips([vtrack([w, clip("z", 1e7, 0, 1)])], "v1", ["w", "z"], { id: "n1" });
    expect(atLimit).toEqual({ ok: false, reason: "invalid-timing" });
  });

  it("CC-16: 順再生の末尾切断は桁落ちしない式で計算される", () => {
    // (a)
    const a = expectInv(compoundTracks([clip("b", 0, 0, 1e16)]), "(a)");
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ timelineOffset: 2, trimStart: 0, trimEnd: 10 });

    // (b) 旧式 b − (e − ve)·s は 3.7e-10 ずれる
    const inner = [clip("b", 0.3, 0.1, 1e16, { speed: 3 })];
    const b = expectInv(compoundTracks(inner, { trimEnd: 10.3 }), "(b)");
    expect(b).toHaveLength(1);
    expect(b[0].timelineOffset).toBe(2.3);
    expect(b[0].trimStart).toBe(0.1);
    expect(Math.abs(b[0].trimEnd - 30.1)).toBeLessThanOrEqual(1e-12);
    expect(b[0].speed).toBe(3);

    // (c) 逆再生
    const rev = [clip("b", 0.3, 0.1, 1e16, { speed: 3, isReversed: true })];
    const c = expectInv(compoundTracks(rev, { trimEnd: 10.3 }), "(c)");
    expect(c).toHaveLength(1);
    expect(c[0].trimEnd).toBe(1e7);
    expect(Math.abs(c[0].trimStart - 9999970)).toBeLessThanOrEqual(1e-8);
  });

  it("CC-17: 出力が 1 マイクロ秒未満になる葉は捨てられ、外側区間を越えない", () => {
    expect(MIN_EXPANDED_CLIP_SECONDS).toBe(1e-6);
    const X = [clip("b", 0, 9999990, 1e7, { speed: 0.0625 })];
    const Y = [clip("b", 0, 0, 4)];
    const ids = (tracks: TimelineTrack[]) => unnest(tracks, "n1").clipIds;

    // (a) X、窓幅 2^-40 → 0 個でトラックが空
    const a = compoundTracks(X, { trimStart: 1, trimEnd: 1 + 2 ** -40 });
    const ra = unnest(a, "n1");
    expect(ra.clipIds).toEqual([]);
    expect(clipsOf(ra.tracks)).toEqual([]);
    expectInv(a, "(a)");

    // (b) Y で同じ窓
    const b = compoundTracks(Y, { trimStart: 1, trimEnd: 1 + 2 ** -40 });
    expect(ids(b)).toEqual([]);
    expectInv(b, "(b)");

    // (c) X: 2^-20 秒の窓は捨て、2^-19 秒の窓は 1 個残す
    const c1 = compoundTracks(X, { trimStart: 1, trimEnd: 1 + 2 ** -20 });
    expect(ids(c1)).toEqual([]);
    expectInv(c1, "(c1)");
    const c2 = compoundTracks(X, { trimStart: 1, trimEnd: 1 + 2 ** -19 });
    const c2Leaves = expectInv(c2, "(c2)");
    expect(c2Leaves).toHaveLength(1);
    expect(c2Leaves[0]).toMatchObject({
      timelineOffset: 2,
      trimStart: 9999990.0625,
      trimEnd: 9999990.0625 + 2 ** -23,
      speed: 0.0625,
    });
    expect(clipEndTime(c2Leaves[0])).toBe(2 + 2 ** -19);

    // (d) Y: 外側 speed で出力幅が決まる
    const d1 = compoundTracks(Y, { trimStart: 1, trimEnd: 1 + 2 ** -17, speed: 16 });
    expect(ids(d1)).toEqual([]);
    expectInv(d1, "(d1)");
    const d2 = compoundTracks(Y, { trimStart: 1, trimEnd: 1 + 2 ** -23, speed: 0.0625 });
    const d2Leaves = expectInv(d2, "(d2)");
    expect(d2Leaves).toHaveLength(1);
    expect(d2Leaves[0]).toMatchObject({ timelineOffset: 2, trimStart: 1, trimEnd: 1 + 2 ** -23, speed: 0.0625 });

    // (e) 超極小の頭は捨てられ、外側 transition の付け替え先も残った出力だけから選ぶ(付け替え先が無ければ捨てる)
    const e = compoundTracks([clip("b", 0, 0, 2), clip("c", 2, 0, 2)], {
      duration: 4,
      trimStart: 2 - 2 ** -40,
      trimEnd: 4,
      transition: { type: "fade", duration: 0.5 },
    });
    const eLeaves = expectInv(e, "(e)");
    expect(eLeaves.map((x) => x.id)).toEqual(["c"]);
    expect(unnest(e, "n1").clipIds).toEqual(["c"]);
    expect(own(byId(eLeaves, "c"), "transition")).toBe(false);
  });

  it("CC-18: 外側の speed は内側の速度範囲にクランプされる", () => {
    // 内側 speed 2 → 外側 speed の上限は 16 / 2 = 8
    const inner = [clip("b", 0, 0, 4, { speed: 2 })];
    const over = compoundTracks(inner, { duration: 2, trimEnd: 2, speed: 16 });
    const overSanitized = sanitizeCompoundClips(over);
    const P = byId(clipsOf(overSanitized), "n1");
    expect(P.speed).toBe(8);
    expect(clipEndTime(P)).toBe(2.25);
    expect(sanitizeCompoundClips(overSanitized)).toBe(overSanitized);
    const leaves = expectInv(over, "speed 16");
    expect(leaves).toHaveLength(1);
    expect(leaves[0]).toMatchObject({ timelineOffset: 2, trimStart: 0, trimEnd: 4, speed: 16 });

    // 範囲内の外側 speed は何も変えない(入力と同一参照)
    const inRange = compoundTracks(inner, { duration: 2, trimEnd: 2, speed: 2 });
    expect(sanitizeCompoundClips(inRange)).toBe(inRange);

    // 内側 speed が 0.0625 と 16 の 2 個なら、範囲は 1 点 [1, 1]
    const wide = [clip("b", 0, 0, 1, { speed: 0.0625 }), clip("c", 0, 0, 1, { speed: 16 })];
    for (const speed of [4, 0.25]) {
      const wideTracks = compoundTracks(wide, { speed });
      expect(normalizedOuter(wideTracks).speed, `outer speed ${speed}`).toBe(1);
      expectInv(wideTracks, `wide ${speed}`);
    }

    // 内側 speed 3 → 外側 speed の上限は 16 / 3、葉は 16 に収まる
    const three = compoundTracks([clip("b", 0, 0, 12, { speed: 3 })], { duration: 4, trimEnd: 4, speed: 16 });
    expect(normalizedOuter(three).speed).toBe(16 / 3);
    const threeLeaves = expectInv(three, "speed 3");
    expect(threeLeaves).toHaveLength(1);
    expect(threeLeaves[0].speed).toBe(16);
    expect(clipEndTime(threeLeaves[0])).toBe(2.75);

    // 内側 0 個なら外側自身の clipSpeed(上限 16)
    expect(normalizedOuter(compoundTracks([], { speed: 100 })).speed).toBe(16);
  });

  it("CC-19: 乱択した破損入力で、展開結果が常に不変条件を満たし 1 マイクロ秒以上の葉を落とさない", () => {
    expect(EXPANSION_TOLERANCE_SECONDS).toBe(1e-7);

    let x = 12345;
    const pick = <V,>(values: readonly V[]): V => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return values[x % values.length];
    };

    const OFFSETS = [0, 0.1, 3.3, 1234.5, 9999990.1, 1e7, 1e300];
    const TRIM_STARTS = [0, 0.1, 7.7, 9999000.3];
    const LENGTHS = [1e-9, 0.3, 10.1, 5000.7, 1e7, 1e300];
    const SPEEDS = [0.0625, 0.3, 1, 3, 16, 100];
    const OUTER_OFFSETS = [0, 0.1, 77.7, 9999999.9];
    const WINDOWS = [1e-12, 1e-7, 3e-6, 0.1, 10.3, "D"] as const;
    const OUTER_SPEEDS = [0.0625, 0.7, 1, 3, 16];
    const PARITY = [0, 1];

    let withLeaves = 0;
    let countChecked = 0;
    let toleranceChecked = 0;

    for (let k = 0; k < 5000; k++) {
      const innerCount = 1 + pick([0, 1, 2]);
      const inner: TimelineClip[] = [];
      for (let i = 0; i < innerCount; i++) {
        const timelineOffset = pick(OFFSETS);
        const trimStart = pick(TRIM_STARTS);
        const length = pick(LENGTHS);
        const speed = pick(SPEEDS);
        const reversed = pick(PARITY) === 1;
        inner.push(clip(`i${i}`, timelineOffset, trimStart, trimStart + length, reversed ? { speed, isReversed: true } : { speed }));
      }
      // D は正規化後の内容長
      const D = normalizedOuter(compoundTracks(inner)).duration;
      const O = pick(OUTER_OFFSETS);
      const trimStart = pick([0, 0.1, D / 3]);
      const windowPick = pick(WINDOWS);
      const width = windowPick === "D" ? D : windowPick;
      const speed = pick(OUTER_SPEEDS);
      const tracks = compoundTracks(inner, { duration: D, timelineOffset: O, trimStart, trimEnd: trimStart + width, speed });

      try {
        const sanitized = sanitizeCompoundClips(tracks);
        expect(sanitizeCompoundClips(sanitized), "2nd sanitize").toBe(sanitized);

        const P = byId(clipsOf(sanitized), "n1");
        const leaves = expectInv(tracks, `case ${k}`);
        expect(flattenCompoundClips(tracks), "flatten === unnest").toEqual(unnest(tracks, "n1").tracks);

        // 個数: A.5 の式を正規化後の値に当てた可視な内側の個数と一致する
        const windows = P.compound!.clips.map((c) => ({ c, w: expansionWindow(P, c) }));
        const borderline = windows.some(({ w }) => w.cut && Math.abs(w.width - MIN_EXPANDED_CLIP_SECONDS) < 1e-9);
        if (!borderline) {
          countChecked++;
          expect(leaves.length, "leaf count").toBe(windows.filter(({ w }) => w.visible).length);
        }

        // P-2: 外側が T に張り付かないとき、葉の長さは (t1 − t0) に許容誤差内で一致する
        if (clipEndTime(P) < T_MAX) {
          for (const L of leaves) {
            const w = windows.find(({ c }) => c.id === L.id)!.w;
            toleranceChecked++;
            expect(Math.abs((L.trimEnd - L.trimStart) / L.speed - w.width), `P-2 ${L.id}`).toBeLessThanOrEqual(EXPANSION_TOLERANCE_SECONDS);
          }
        }
        if (leaves.length > 0) withLeaves++;
      } catch (error) {
        throw new Error(`CC-19 case ${k} failed: ${error instanceof Error ? error.message : String(error)}\ninput=${JSON.stringify(tracks)}`);
      }
    }

    // 乱択が空振りしていないこと(葉が出るケース・個数検査・P-2 検査がそれぞれ 1 件以上ある)
    expect(withLeaves).toBeGreaterThan(0);
    expect(countChecked).toBeGreaterThan(0);
    expect(toleranceChecked).toBeGreaterThan(0);
  }, 120_000);
});
