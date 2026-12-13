/**
 * Track 3A 受け入れテスト(調整レイヤー)AL-01〜AL-10。
 * 正本: .omc/plans/track3a-compound-adjustment-spec.md §3.6 / §5 / §6 / §8.1 / §8.3
 *
 * FROZEN RED SUITE: この suite は実装より先に、SPEC だけを根拠に書かれている。
 * lib/adjustment-layers.ts が存在しない間は import で全体が失敗する(RED が正)。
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

import { COLOR_ADJUSTMENT_LABELS, editorReducer } from "../lib/editor-context";
import type { ColorAdjustmentKey, ColorAdjustments, VideoFilter, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildApplyUpdates, buildSyncPayload, deriveEditorState, pickSyncFields } from "../lib/editor-sync";
import { migrateProject } from "../lib/project/migrate";
import { buildRenderPlan } from "../lib/render-plan";
import {
  ADJUSTMENT_COLOR_RANGES,
  computeAdjustmentBoundaries,
  createAdjustmentLayer,
  DEFAULT_ADJUSTMENT_DURATION,
  DEFAULT_ADJUSTMENT_LABEL,
  defaultAdjustmentRange,
  EMPTY_ADJUSTMENT_LAYERS,
  MAX_ADJUSTMENT_LAYERS,
  MIN_ADJUSTMENT_DURATION,
  removeAdjustmentLayer,
  resolveAdjustmentAtTime,
  sanitizeAdjustmentLayers,
  toggleAdjustmentLayerVisibility,
  updateAdjustmentLayer,
} from "../lib/adjustment-layers";
import type { AdjustmentLayer } from "../lib/adjustment-layers";
import { project, track, clip } from "./fixtures/interchange";

// ---------------------------------------------------------------------------------------------
// フィクスチャ(SPEC §8.3)
// ---------------------------------------------------------------------------------------------

const KEYS: ColorAdjustmentKey[] = [
  "brightness", "contrast", "saturation", "exposure", "temperature",
  "highlights", "shadows", "sharpness", "fade", "vignetteAmount",
];
const ZERO: ColorAdjustments = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const colors = (over: Partial<ColorAdjustments> = {}): ColorAdjustments => ({ ...ZERO, ...over });

const vivid = (intensity = 100): VideoFilter => ({ id: "vivid", name: "ビビッド", intensity });
const mono = (intensity = 100): VideoFilter => ({ id: "mono", name: "モノクロ", intensity });
const sepia = (intensity = 100): VideoFilter => ({ id: "sepia", name: "セピア", intensity });

const layer = (id: string, startTime: number, endTime: number, extra: Partial<AdjustmentLayer> = {}): AdjustmentLayer => ({
  id,
  label: `調整 ${id}`,
  startTime,
  endTime,
  isVisible: true,
  filter: null,
  colorAdjustments: colors(),
  ...extra,
});

const L1 = layer("l1", 0, 5, { filter: vivid(100), colorAdjustments: colors({ brightness: 80 }) });
const L2 = layer("l2", 3, 8, { filter: mono(100), colorAdjustments: colors({ brightness: 80 }) });
const L3 = layer("l3", 4, 6, { filter: null, colorAdjustments: colors({ brightness: -100, fade: 30 }) });
const layers: AdjustmentLayer[] = [L1, L2, L3];

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const lookup = { filterName: (id: string) => id, bgm: () => undefined };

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

/** 壊れた永続データを想定した「生」のレイヤー */
const raw = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "x",
  label: "L",
  startTime: 0,
  endTime: 2,
  isVisible: true,
  filter: null,
  colorAdjustments: { ...ZERO },
  ...over,
});
const sanitize = (v: unknown): AdjustmentLayer[] => sanitizeAdjustmentLayers(v);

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

// ---------------------------------------------------------------------------------------------

describe("adjustment layers (Track 3A)", () => {
  it("AL-01: createAdjustmentLayer は正規化したレイヤーを末尾に追加する", () => {
    const created = createAdjustmentLayer([], { id: "x", startTime: 1, endTime: 3 });
    expect(created).toHaveLength(1);
    expect(created[0]).toStrictEqual({
      id: "x",
      label: DEFAULT_ADJUSTMENT_LABEL,
      startTime: 1,
      endTime: 3,
      isVisible: true,
      filter: null,
      colorAdjustments: ZERO,
    });
    expect(DEFAULT_ADJUSTMENT_LABEL).toBe("調整レイヤー");
    expect(Object.keys(created[0].colorAdjustments).sort()).toEqual([...KEYS].sort());

    // 既存 2 個への追加: 末尾、既存は同一参照、入力は不変
    const base = [L1, L2];
    const baseCopy = [...base];
    const added = createAdjustmentLayer(base, { id: "x", startTime: 1, endTime: 3 });
    expect(added).toHaveLength(3);
    expect(added[0]).toBe(L1);
    expect(added[1]).toBe(L2);
    expect(added[2].id).toBe("x");
    expect(base).toEqual(baseCopy);
    expect(base).toHaveLength(2);

    // 正規化
    expect(createAdjustmentLayer([], { id: "x", startTime: 1, endTime: 3, colorAdjustments: { brightness: 150 } })[0].colorAdjustments.brightness).toBe(100);
    expect(createAdjustmentLayer([], { id: "x", startTime: -2, endTime: 3 })[0].startTime).toBe(0);
    expect(createAdjustmentLayer([], { id: "x", startTime: 1, endTime: 3, filter: { id: "original", name: "オリジナル", intensity: 100 } })[0].filter).toBeNull();
    expect(createAdjustmentLayer([], { id: "x", startTime: 1, endTime: 3, filter: vivid(150) })[0].filter).toEqual(vivid(100));

    // no-op は同一参照
    const noop = (init: Parameters<typeof createAdjustmentLayer>[1], on: readonly AdjustmentLayer[] = base) => {
      expect(createAdjustmentLayer(on, init)).toBe(on);
    };
    noop({ id: "", startTime: 1, endTime: 3 });
    noop({ id: "l1", startTime: 1, endTime: 3 });
    noop({ id: "y", startTime: 3, endTime: 3 });
    noop({ id: "y", startTime: 3, endTime: 2 });
    noop({ id: "y", startTime: NaN, endTime: 3 });
    noop({ id: "y", startTime: 1, endTime: Infinity });
    expect(MAX_ADJUSTMENT_LAYERS).toBe(64);
    const full = Array.from({ length: 64 }, (_, i) => layer(`f${i}`, 0, 1));
    noop({ id: "y", startTime: 0, endTime: 1 }, full);

    // 既定範囲
    expect(defaultAdjustmentRange(2, 10)).toEqual({ startTime: 2, endTime: 2 + DEFAULT_ADJUSTMENT_DURATION });
    expect(defaultAdjustmentRange(2, 10)).toEqual({ startTime: 2, endTime: 7 });
    expect(defaultAdjustmentRange(8, 10)).toEqual({ startTime: 8, endTime: 10 });
    expect(defaultAdjustmentRange(10, 10)).toEqual({ startTime: 10 - MIN_ADJUSTMENT_DURATION, endTime: 10 });
    expect(defaultAdjustmentRange(-1, 10)).toEqual({ startTime: 0, endTime: 5 });
    expect(defaultAdjustmentRange(0, 0.05)).toBeNull();
    expect(defaultAdjustmentRange(NaN, 10)).toBeNull();
    expect(defaultAdjustmentRange(0, Infinity)).toBeNull();
  });

  it("AL-02: updateAdjustmentLayer は差分を正規化して適用し、無効な変更は無視する", () => {
    // label / startTime / filter の変更は対象だけ新オブジェクト
    for (const patch of [{ label: "新しい名前" }, { startTime: 2 }, { filter: sepia(60) }]) {
      const out = updateAdjustmentLayer(layers, "l2", patch);
      expect(out, JSON.stringify(patch)).not.toBe(layers);
      expect(out[0]).toBe(L1);
      expect(out[1]).not.toBe(L2);
      expect(out[2]).toBe(L3);
      expect(out[1].id).toBe("l2");
      expect(out[1]).toMatchObject(patch);
    }
    expect(layers).toEqual([L1, L2, L3]);

    // colorAdjustments はキー単位でマージ
    const merged = updateAdjustmentLayer(layers, "l1", { colorAdjustments: { contrast: 10 } });
    expect(merged[0].colorAdjustments).toEqual(colors({ brightness: 80, contrast: 10 }));

    // 範囲外はクランプ
    expect(updateAdjustmentLayer(layers, "l1", { colorAdjustments: { contrast: -500 } })[0].colorAdjustments.contrast).toBe(-100);
    expect(updateAdjustmentLayer(layers, "l3", { colorAdjustments: { fade: -5 } })[2].colorAdjustments.fade).toBe(0);

    // no-op は同一参照
    expect(updateAdjustmentLayer(layers, "zz", { label: "x" })).toBe(layers);
    expect(updateAdjustmentLayer(layers, "l1", { endTime: 0 })).toBe(layers); // endTime <= startTime
    expect(updateAdjustmentLayer(layers, "l1", { endTime: -1 })).toBe(layers);
    expect(updateAdjustmentLayer(layers, "l2", { startTime: 8 })).toBe(layers); // endTime と同じ
    expect(updateAdjustmentLayer(layers, "l1", { startTime: NaN })).toBe(layers);
    expect(updateAdjustmentLayer(layers, "l1", { startTime: 0, colorAdjustments: { brightness: 80 } })).toBe(layers); // 現在値と同じ
    expect(updateAdjustmentLayer(layers, "l1", { label: L1.label, isVisible: true })).toBe(layers);
    expect(updateAdjustmentLayer(layers, "l1", {})).toBe(layers);

    // patch に id を混ぜても id は変わらない
    const idPatch = updateAdjustmentLayer(layers, "l1", { id: "other", label: "改名" } as never);
    expect(idPatch[0].id).toBe("l1");
    expect(idPatch[0].label).toBe("改名");
    expect(idPatch.some((l) => l.id === "other")).toBe(false);
  });

  it("AL-03: removeAdjustmentLayer と toggleAdjustmentLayerVisibility は対象だけを変える", () => {
    const removed = removeAdjustmentLayer(layers, "l2");
    expect(removed).toHaveLength(2);
    expect(removed[0]).toBe(L1);
    expect(removed[1]).toBe(L3);
    expect(removeAdjustmentLayer(layers, "zz")).toBe(layers);

    const toggled = toggleAdjustmentLayerVisibility(layers, "l2");
    expect(toggled[1].isVisible).toBe(false);
    expect(toggled[0]).toBe(L1);
    expect(toggled[2]).toBe(L3);
    expect(toggleAdjustmentLayerVisibility(toggled, "l2")).toEqual(layers);
    expect(toggleAdjustmentLayerVisibility(layers, "zz")).toBe(layers);

    // 入力は不変(凍結入力でも例外なし)
    const frozen = deepFreeze(structuredClone(layers));
    expect(() => removeAdjustmentLayer(frozen, "l2")).not.toThrow();
    expect(() => toggleAdjustmentLayerVisibility(frozen, "l2")).not.toThrow();
    expect(frozen).toEqual(layers);
    expect(layers).toHaveLength(3);
  });

  it("AL-04: resolveAdjustmentAtTime は半開区間 [startTime, endTime) で有効レイヤーを決める", () => {
    const ids = (t: number) => resolveAdjustmentAtTime([L1], t).layerIds;
    expect(ids(0)).toEqual(["l1"]);
    expect(ids(4.999)).toEqual(["l1"]);
    expect(ids(5)).toEqual([]);
    expect(ids(-0.001)).toEqual([]);
    expect(ids(NaN)).toEqual([]);
    expect(ids(Infinity)).toEqual([]);

    const empty = { filter: null, colorAdjustments: ZERO, layerIds: [] as string[] };
    expect(resolveAdjustmentAtTime(null, 1)).toStrictEqual(empty);
    expect(resolveAdjustmentAtTime(undefined, 1)).toStrictEqual(empty);
    expect(resolveAdjustmentAtTime([], 1)).toStrictEqual(empty);

    // 戻り値を書き換えても次の呼び出しや入力に影響しない
    const r = resolveAdjustmentAtTime([L1], 1);
    expect(r.filter).not.toBe(L1.filter);
    expect(r.colorAdjustments).not.toBe(L1.colorAdjustments);
    r.colorAdjustments.brightness = -77;
    r.layerIds.push("evil");
    r.filter!.intensity = 1;
    const again = resolveAdjustmentAtTime([L1], 1);
    expect(again.colorAdjustments.brightness).toBe(80);
    expect(again.layerIds).toEqual(["l1"]);
    expect(again.filter).toEqual(vivid(100));
    expect(L1.colorAdjustments.brightness).toBe(80);
    expect(L1.filter).toEqual(vivid(100));
    // 空入力の戻り値も共有されない
    const e1 = resolveAdjustmentAtTime(null, 1);
    e1.colorAdjustments.brightness = 5;
    expect(resolveAdjustmentAtTime(null, 1).colorAdjustments.brightness).toBe(0);
  });

  it("AL-05: filter は配列で後ろの有効レイヤーが勝ち、null は下を打ち消さない", () => {
    expect(resolveAdjustmentAtTime(layers, 1).filter).toEqual(vivid(100));
    expect(resolveAdjustmentAtTime(layers, 3.5).filter).toEqual(mono(100));
    const at45 = resolveAdjustmentAtTime(layers, 4.5);
    expect(at45.filter).toEqual(mono(100)); // L3 の null は打ち消さない
    expect(at45.layerIds).toEqual(["l1", "l2", "l3"]);
    expect(resolveAdjustmentAtTime(layers, 7).filter).toEqual(mono(100));

    // 配列順が優先順位
    expect(resolveAdjustmentAtTime([L2, L1], 3.5).filter).toEqual(vivid(100));

    // base.filter
    expect(resolveAdjustmentAtTime(layers, 9, { filter: sepia() }).filter).toEqual(sepia());
    expect(resolveAdjustmentAtTime(layers, 1, { filter: sepia() }).filter).toEqual(vivid(100));
    expect(resolveAdjustmentAtTime(layers, 9, { filter: { id: "original", name: "オリジナル", intensity: 100 } }).filter).toBeNull();

    // 未知のフィルター id はそのまま返す
    const future = { id: "future", name: "未来", intensity: 40 };
    const withFuture = [...layers, layer("l4", 0, 10, { filter: future })];
    expect(resolveAdjustmentAtTime(withFuture, 4.5).filter).toEqual(future);
  });

  it("AL-06: colorAdjustments はキーごとに加算し、合計を 1 回だけクランプする", () => {
    expect(resolveAdjustmentAtTime(layers, 3.5).colorAdjustments.brightness).toBe(100); // 160 をクランプ
    const at45 = resolveAdjustmentAtTime(layers, 4.5).colorAdjustments;
    expect(at45.brightness).toBe(60); // 80 + 80 - 100。途中でクランプすると 0 になる
    expect(at45.fade).toBe(30);
    expect(resolveAdjustmentAtTime(layers, 5.5).colorAdjustments.brightness).toBe(-20); // L2 + L3

    const base = { colorAdjustments: colors({ brightness: 50 }) };
    expect(resolveAdjustmentAtTime(layers, 1, base).colorAdjustments.brightness).toBe(100);
    expect(resolveAdjustmentAtTime(layers, 9, base).colorAdjustments.brightness).toBe(50);

    const fades = [layer("f1", 0, 5, { colorAdjustments: colors({ fade: 60 }) }), layer("f2", 0, 5, { colorAdjustments: colors({ fade: 60 }) })];
    expect(resolveAdjustmentAtTime(fades, 1).colorAdjustments.fade).toBe(100);

    // 常に 10 キー
    for (const t of [-1, 1, 4.5, 9]) {
      expect(Object.keys(resolveAdjustmentAtTime(layers, t).colorAdjustments).sort()).toEqual([...KEYS].sort());
    }

    // 範囲表は COLOR_ADJUSTMENT_LABELS と一致
    for (const key of KEYS) {
      expect(ADJUSTMENT_COLOR_RANGES[key], key).toEqual({ min: COLOR_ADJUSTMENT_LABELS[key].min, max: COLOR_ADJUSTMENT_LABELS[key].max });
    }
    expect(Object.keys(ADJUSTMENT_COLOR_RANGES).sort()).toEqual([...KEYS].sort());
  });

  it("AL-07: 非表示のレイヤーは解決と境界の両方から除かれる", () => {
    const hidden = toggleAdjustmentLayerVisibility(layers, "l2");
    expect(hidden[1].isVisible).toBe(false);
    const r = resolveAdjustmentAtTime(hidden, 3.5);
    expect(r.filter).toEqual(vivid(100));
    expect(r.colorAdjustments.brightness).toBe(80);
    expect(r.layerIds).toEqual(["l1"]);

    const boundaries = computeAdjustmentBoundaries(hidden, 10);
    expect(boundaries).not.toContain(3);
    expect(boundaries).not.toContain(8);
    expect(boundaries).toEqual([4, 5, 6]);

    // 全レイヤー非表示なら base だけの結果
    const allHidden = layers.map((l) => ({ ...l, isVisible: false }));
    const base = { filter: sepia(), colorAdjustments: colors({ contrast: 20 }) };
    const rAll = resolveAdjustmentAtTime(allHidden, 4.5, base);
    expect(rAll.filter).toEqual(sepia());
    expect(rAll.colorAdjustments).toEqual(colors({ contrast: 20 }));
    expect(rAll.layerIds).toEqual([]);
    expect(computeAdjustmentBoundaries(allHidden, 10)).toEqual([]);

    // toggle で戻すと元の結果と一致
    const back = toggleAdjustmentLayerVisibility(hidden, "l2");
    for (const t of [1, 3.5, 4.5, 7]) {
      expect(resolveAdjustmentAtTime(back, t)).toEqual(resolveAdjustmentAtTime(layers, t));
    }
    expect(computeAdjustmentBoundaries(back, 10)).toEqual(computeAdjustmentBoundaries(layers, 10));
  });

  it("AL-08: computeAdjustmentBoundaries は可視レイヤーの端を昇順・重複なしで返す", () => {
    expect(computeAdjustmentBoundaries(layers, 10)).toEqual([3, 4, 5, 6, 8]);
    expect(computeAdjustmentBoundaries(layers, 6)).toEqual([3, 4, 5]);
    expect(computeAdjustmentBoundaries(layers)).toEqual([3, 4, 5, 6, 8]);

    // 端を共有するレイヤー: 5 は 1 回
    const touching = [layer("t1", 0, 5), layer("t2", 5, 9)];
    const tb = computeAdjustmentBoundaries(touching, 10);
    expect(tb).toEqual([5, 9]);
    expect(tb.filter((t) => t === 5)).toHaveLength(1);
    // startTime: 0 は出ない
    expect(computeAdjustmentBoundaries(touching, 10)).not.toContain(0);

    for (const bad of [0, -1, NaN, Infinity]) expect(computeAdjustmentBoundaries(layers, bad), String(bad)).toEqual([]);
    expect(computeAdjustmentBoundaries(null)).toEqual([]);
    expect(computeAdjustmentBoundaries(undefined)).toEqual([]);
    expect(computeAdjustmentBoundaries(null, 10)).toEqual([]);

    // 性質 P-4: 隣接する境界の間で解決結果が一定
    const variants = [layers, toggleAdjustmentLayerVisibility(layers, "l2"), touching];
    for (const ls of variants) {
      const points = [0, ...computeAdjustmentBoundaries(ls, 10), 10];
      for (let i = 0; i + 1 < points.length; i++) {
        const p = points[i];
        const q = points[i + 1];
        const left = resolveAdjustmentAtTime(ls, p);
        expect(resolveAdjustmentAtTime(ls, (p + q) / 2), `mid ${p}-${q}`).toEqual(left);
        expect(resolveAdjustmentAtTime(ls, q - 1e-6), `end ${p}-${q}`).toEqual(left);
      }
    }
  });

  it("AL-09: sanitizeAdjustmentLayers は壊れた永続データを例外なく正規化する", () => {
    // 配列でない入力
    for (const v of [undefined, null, "x", {}, 5]) expect(sanitize(v), String(v)).toEqual([]);

    // 要素が壊れている
    expect(sanitize([null, 3, [], raw()])).toHaveLength(1);
    expect(sanitize([raw({ startTime: null })])).toEqual([]); // NaN の JSON 往復
    expect(sanitize([raw({ endTime: "5" })])).toEqual([]);
    expect(sanitize([raw({ startTime: 2, endTime: 2 })])).toEqual([]);
    expect(sanitize([raw({ startTime: 3, endTime: 2 })])).toEqual([]);

    // 範囲
    const clamped = sanitize([raw({ startTime: -3, endTime: 2 })]);
    expect([clamped[0].startTime, clamped[0].endTime]).toEqual([0, 2]);
    expect(sanitize([raw({ endTime: 1e12 })])[0].endTime).toBe(10_000_000);
    expect(sanitize([raw({ startTime: 1e12, endTime: 1e13 })])).toEqual([]); // 両端が上限に潰れて長さ 0

    // id
    const noId = raw();
    delete noId.id;
    expect(sanitize([raw({ id: "a" }), noId]).map((l) => l.id)).toEqual(["a", "adj-1"]);
    expect(sanitize([raw({ id: "" }), raw({ id: 5 })]).map((l) => l.id)).toEqual(["adj-0", "adj-1"]);
    expect(sanitize([raw(), raw()]).map((l) => l.id)).toEqual(["x", "x~2"]);
    expect(sanitize([raw(), raw(), raw()]).map((l) => l.id)).toEqual(["x", "x~2", "x~3"]);

    // label / isVisible
    expect(sanitize([raw({ label: 5 })])[0].label).toBe(DEFAULT_ADJUSTMENT_LABEL);
    expect(sanitize([raw({ label: "  " })])[0].label).toBe("調整レイヤー");
    expect(cp(sanitize([raw({ label: "あ".repeat(100) })])[0].label)).toBe(80);
    expect(sanitize([raw({ isVisible: "yes" })])[0].isVisible).toBe(true);
    expect(sanitize([raw({ isVisible: false })])[0].isVisible).toBe(false);

    // filter
    for (const f of ["vivid", {}, { id: 3 }, { id: "original", name: "x", intensity: 50 }]) {
      expect(sanitize([raw({ filter: f })])[0].filter, JSON.stringify(f)).toBeNull();
    }
    expect(sanitize([raw({ filter: { id: "vivid", name: 9, intensity: "x", extra: 1 } })])[0].filter).toStrictEqual({ id: "vivid", name: "", intensity: 100 });
    expect(sanitize([raw({ filter: { id: "vivid", name: "V", intensity: 150 } })])[0].filter).toStrictEqual({ id: "vivid", name: "V", intensity: 100 });
    expect(sanitize([raw({ filter: { id: "vivid", name: "V", intensity: -5 } })])[0].filter).toStrictEqual({ id: "vivid", name: "V", intensity: 0 });

    // colorAdjustments
    expect(sanitize([raw({ colorAdjustments: null })])[0].colorAdjustments).toStrictEqual(ZERO);
    const adj = sanitize([raw({ colorAdjustments: { brightness: "9", contrast: 999, junk: 1 } })])[0].colorAdjustments;
    expect(adj.brightness).toBe(0);
    expect(adj.contrast).toBe(100);
    expect(own(adj, "junk")).toBe(false);
    expect(Object.keys(adj).sort()).toEqual([...KEYS].sort());
    expect(sanitize([raw({ colorAdjustments: { sharpness: -20, shadows: -500 } })])[0].colorAdjustments).toStrictEqual(colors({ sharpness: 0, shadows: -100 }));

    // 上限 64
    const seventy = Array.from({ length: 70 }, (_, i) => raw({ id: `l${i}` }));
    const capped = sanitize(seventy);
    expect(capped).toHaveLength(64);
    expect(capped.map((l) => l.id)).toEqual(seventy.slice(0, 64).map((l) => l.id));

    // 未知キーは保持
    expect((sanitize([raw({ future: 1 })])[0] as unknown as Record<string, unknown>).future).toBe(1);

    // 正準な配列は同一参照。2 回適用しても同一参照
    expect(sanitize(layers)).toBe(layers);
    const once = sanitize([raw({ label: 5 }), null, raw({ id: "y" })]);
    expect(sanitize(once)).toBe(once);

    // 凍結入力でも例外なし。出力は JSON 往復で不変
    const frozen = deepFreeze(structuredClone([raw({ startTime: NaN }), raw({ filter: { id: "vivid", intensity: NaN } }), raw({ id: "z", colorAdjustments: { brightness: NaN } })]));
    expect(() => sanitize(frozen)).not.toThrow();
    const out = sanitize(frozen);
    expect(json(out)).toEqual(out);
  });

  it("AL-10: 調整レイヤーは同期・適用・Undo で保たれ、未使用のプロジェクトと書き出しを変えない", () => {
    const base = project({ tracks: [track("video", [clip("v", { trimEnd: 10 })], { id: "v1" })] });

    // (1) キーの無いプロジェクト
    const d = deriveEditorState(base);
    expect(own(d, "adjustmentLayers")).toBe(false);
    expect(own(pickSyncFields(d), "adjustmentLayers")).toBe(false);
    expect(buildSyncPayload(pickSyncFields(d), pickSyncFields(d))).toBeNull();
    expect(own(buildApplyUpdates(d, lookup), "adjustmentLayers")).toBe(false);

    // (2) レイヤーを足した local → payload の adjustmentLayers は同一参照で、tracks キーなし
    const added = createAdjustmentLayer(EMPTY_ADJUSTMENT_LAYERS, { id: "l1", startTime: 0, endTime: 5, colorAdjustments: { brightness: 40 } });
    expect(added).toHaveLength(1);
    const local = { ...pickSyncFields(d), adjustmentLayers: added };
    const payload = buildSyncPayload(local, pickSyncFields(d))!;
    expect(payload).not.toBeNull();
    expect(payload.adjustmentLayers).toBe(added);
    expect(own(payload, "tracks")).toBe(false);

    // (3) Undo / Redo と履歴エントリ
    const tracks1 = d.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => ({ ...c, volume: 0.5 })) }));
    const payload1 = buildSyncPayload({ ...pickSyncFields(d), tracks: tracks1 }, pickSyncFields(d))!;
    const st1 = editorReducer(startState(base), { type: "SYNC_CURRENT_PROJECT", payload: payload1, at: 1000 });
    expect(st1.past).toHaveLength(1);

    const d1 = deriveEditorState(st1.currentProject!);
    const payload2 = buildSyncPayload({ ...pickSyncFields(d1), adjustmentLayers: added }, pickSyncFields(d1))!;
    const st2 = editorReducer(st1, { type: "SYNC_CURRENT_PROJECT", payload: payload2 });
    expect(st2.past).toHaveLength(st1.past.length + 1);
    expect(st2.currentProject!.adjustmentLayers).toBe(added);

    const undone = editorReducer(st2, { type: "UNDO" });
    expect(undone.currentProject!.adjustmentLayers).toBeUndefined();
    const redone = editorReducer(undone, { type: "REDO" });
    expect(redone.currentProject!.adjustmentLayers).toEqual(added);

    // 表示切替: 1 エントリ
    const d2 = deriveEditorState(st2.currentProject!);
    expect(d2.adjustmentLayers).toBe(added);
    const toggled = toggleAdjustmentLayerVisibility(d2.adjustmentLayers!, "l1");
    const payloadToggle = buildSyncPayload({ ...pickSyncFields(d2), adjustmentLayers: toggled }, pickSyncFields(d2))!;
    const st3 = editorReducer(st2, { type: "SYNC_CURRENT_PROJECT", payload: payloadToggle });
    expect(st3.past).toHaveLength(st2.past.length + 1);
    expect(st3.currentProject!.adjustmentLayers![0].isVisible).toBe(false);

    // 削除: 1 エントリ。(4) 全削除 → payload は [] で、SYNC 後の project が [] を持つ
    const d3 = deriveEditorState(st3.currentProject!);
    const removed = removeAdjustmentLayer(d3.adjustmentLayers!, "l1");
    expect(removed).toEqual([]);
    const payloadRemove = buildSyncPayload({ ...pickSyncFields(d3), adjustmentLayers: removed }, pickSyncFields(d3))!;
    expect(payloadRemove.adjustmentLayers).toStrictEqual([]);
    const st4 = editorReducer(st3, { type: "SYNC_CURRENT_PROJECT", payload: payloadRemove });
    expect(st4.past).toHaveLength(st3.past.length + 1);
    expect(st4.currentProject!.adjustmentLayers).toStrictEqual([]);
    expect(own(st4.currentProject, "adjustmentLayers")).toBe(true);

    // (5) derive
    const canonical = project({ tracks: base.tracks, adjustmentLayers: layers });
    expect(deriveEditorState(canonical).adjustmentLayers).toBe(canonical.adjustmentLayers);
    const brokenLayers = [raw({ label: 5, startTime: -3 }), null, raw({ id: "x" })] as unknown as AdjustmentLayer[];
    const brokenProject = project({ tracks: base.tracks, adjustmentLayers: brokenLayers });
    expect(deriveEditorState(brokenProject).adjustmentLayers).toEqual(sanitizeAdjustmentLayers(brokenLayers));
    const stringProject = project({ tracks: base.tracks, adjustmentLayers: "x" as unknown as AdjustmentLayer[] });
    expect(own(deriveEditorState(stringProject), "adjustmentLayers")).toBe(false);

    // (6) buildApplyUpdates は local と同一参照
    const applied = buildApplyUpdates({ ...d, adjustmentLayers: added }, lookup);
    expect(applied.adjustmentLayers).toBe(added);

    // (7) JSON 往復後の derive
    const roundTripped = JSON.parse(JSON.stringify(canonical)) as VideoProject;
    expect(deriveEditorState(roundTripped).adjustmentLayers).toEqual(layers);

    // (8) golden: 効かないレイヤーは書き出しを変えない(本 SPEC §4.2、D-7 は廃止)。
    // 既定ビルドは planJson と一致する(HEAD で 21 entry 確認済み)。omit: "v2" は geometry を落として
    // planJson とは別物になるので、同じ omit で layers 無しのプランと一致することを見る。
    let checked = 0;
    for (const file of ["plan-v1-golden.json", "plan-v2-geom-golden.json"]) {
      for (const entry of fixtureJson(file).entries) {
        const withLayers = { ...entry.project, adjustmentLayers: layers.map((l) => ({ ...l, isVisible: false })) } as VideoProject;
        expect(JSON.stringify(buildRenderPlan(withLayers, entry.settings)), `${file}:${entry.name}`).toBe(entry.planJson);
        const visibleLayers = { ...entry.project, adjustmentLayers: layers } as VideoProject;
        expect(JSON.stringify(buildRenderPlan(visibleLayers, entry.settings, { omit: "v2" })), `${file}:${entry.name} omit`).toBe(
          JSON.stringify(buildRenderPlan(entry.project, entry.settings, { omit: "v2" })),
        );
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(buildRenderPlan({ ...base, adjustmentLayers: layers.map((l) => ({ ...l, isVisible: false })) }, settings))).toBe(JSON.stringify(buildRenderPlan(base, settings)));

    // (9) migrateProject は adjustmentLayers を素通しする
    const T = "2026-01-01T00:00:00.000Z";
    const v2 = {
      schemaVersion: 2, id: "p1", title: "t", thumbnailUri: null, createdAt: T, updatedAt: T,
      aspectRatio: "16:9", textRefWidth: 360,
      tracks: [{
        id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
        clips: [{ id: "c1", sourceUri: "file:///a.mp4", name: "c1", duration: 10, trimStart: 0, trimEnd: 10, timelineOffset: 0, speed: 1, volume: 1 }],
      }],
      textOverlays: [],
      adjustmentLayers: json(layers),
    };
    const m2 = migrateProject(structuredClone(v2));
    expect(m2.project).toStrictEqual(v2);
    expect(m2.report).toEqual({ migrated: false, dropped: [], repaired: [] });

    const v1 = {
      id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T, updatedAt: T,
      trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
      frameLayout: "single", frameSlots: [], tracks: [],
      adjustmentLayers: json(layers),
    };
    const m1 = migrateProject(structuredClone(v1));
    expect((m1.project as unknown as Record<string, unknown>).adjustmentLayers).toStrictEqual(v1.adjustmentLayers);
  });
});
