/**
 * key.mask のエディタ用純関数の R3 受け入れテスト(凍結対象): KM-U-01〜08。
 * 正本は R3 / S6 の SPEC `key.mask` §4.5・§10.2・§11(`lib/mask-overlay.ts`)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 */
import { describe, expect, it } from "vitest";

import * as overlayModule from "../lib/mask-overlay";

// ---------------------------------------------------------------------------
// SPEC §11 の型(型の witness)
// ---------------------------------------------------------------------------

type Easing = "linear" | "ease-in" | "ease-out" | "ease-in-out";
interface MaskKeyframe {
  id: string;
  time: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  easing: Easing;
}
interface Mask {
  id: string;
  shape: "rectangle" | "ellipse" | "custom";
  inverted: boolean;
  feather: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  keyframes?: MaskKeyframe[];
}
interface Geometry { x: number; y: number; width: number; height: number; rotation: number }
type Patch = Partial<Geometry>;
interface Rect { id: string; index: number; left: number; top: number; width: number; height: number; rotation?: number }
interface EditorModule {
  MASK_KEYFRAME_SNAP_SEC: number;
  maskGeometryAt(mask: Mask, timeSec: number): Geometry | null;
  findMaskKeyframe(mask: Mask, timeSec: number): MaskKeyframe | undefined;
  canAddMaskKeyframe(mask: Mask, timeSec: number): boolean;
  toggleMaskKeyframe(mask: Mask, timeSec: number, newId: string): Mask;
  patchMaskGeometry(mask: Mask, timeSec: number, patch: Patch, newId: string): Mask;
  computeMaskOverlayRects(masks: readonly Mask[] | undefined, frameWidth: number, frameHeight: number, timeSec?: number): Rect[];
}

function load(): EditorModule {
  const mod = overlayModule as unknown as Partial<EditorModule>;
  expect(mod.MASK_KEYFRAME_SNAP_SEC, "MASK_KEYFRAME_SNAP_SEC = 1 / 60").toBe(1 / 60);
  for (const name of [
    "maskGeometryAt", "findMaskKeyframe", "canAddMaskKeyframe", "toggleMaskKeyframe", "patchMaskGeometry", "computeMaskOverlayRects",
  ] as const) {
    expect(typeof mod[name], `mask-overlay.ts は関数 ${name} を export すること`).toBe("function");
  }
  return mod as EditorModule;
}

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

const GEOMETRY = ["x", "y", "width", "height", "rotation"] as const;
const EASINGS = ["linear", "ease-in", "ease-out", "ease-in-out"];

const mask = (o: Partial<Mask> = {}): Mask => ({
  id: "m1", shape: "rectangle", inverted: false, feather: 10, x: 25, y: 25, width: 50, height: 50, ...o,
});
const kf = (time: number, o: Partial<MaskKeyframe> = {}): MaskKeyframe => ({
  id: `k${time}`, time, x: 0, y: 0, width: 20, height: 20, rotation: 0, easing: "linear", ...o,
});
/** §4.5 の K(時刻はクリップ相対) */
const specMask = (easing: Easing = "linear"): Mask =>
  mask({ keyframes: [kf(2), kf(4, { x: 80, y: 40, width: 40, height: 60, rotation: 90, easing })] });
const many = (count: number): MaskKeyframe[] => Array.from({ length: count }, (_, i) => kf(i / 10, { id: `n${i}` }));

const geometryOf = (value: Geometry) => Object.fromEntries(GEOMETRY.map((key) => [key, value[key]]));
function deepFreeze<V>(value: V): V {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
const plain = <V>(value: V): V => JSON.parse(JSON.stringify(value));
function expectGeometry(got: Geometry | null, want: number[], label: string): void {
  expect(got, label).not.toBeNull();
  GEOMETRY.forEach((key, i) => expect(Math.abs(got![key] - want[i]!), `${label} ${key}: ${got![key]} != ${want[i]}`).toBeLessThanOrEqual(1e-12));
}

// ---------------------------------------------------------------------------

describe("エディタのマスクキーフレーム (KM-U-01〜08)", () => {
  it("KM-U-01 maskGeometryAt が §4.5 の状態表と一致する。custom と NaN のマスクは null", () => {
    const { maskGeometryAt } = load();
    const rows: [number, Easing, number[]][] = [
      [1, "linear", [0, 0, 20, 20, 0]], [2, "linear", [0, 0, 20, 20, 0]],
      [3, "linear", [40, 20, 30, 40, 45]], [3, "ease-in", [20, 10, 25, 30, 22.5]], [3, "ease-out", [60, 30, 35, 50, 67.5]],
      [2.5, "ease-in-out", [10, 5, 22.5, 25, 11.25]], [3.5, "ease-in-out", [70, 35, 37.5, 55, 78.75]],
      [4, "linear", [80, 40, 40, 60, 90]], [5, "linear", [80, 40, 40, 60, 90]],
    ];
    for (const [time, easing, want] of rows) expectGeometry(maskGeometryAt(specMask(easing), time), want, `t=${time} ${easing}`);
    expectGeometry(maskGeometryAt(mask(), 7), [25, 25, 50, 50, 0], "keyframes なし");
    expectGeometry(maskGeometryAt(mask({ rotation: 30 }), 7), [25, 25, 50, 50, 30], "静的回転");
    expect(maskGeometryAt(mask({ shape: "custom" }), 0)).toBeNull();
    expect(maskGeometryAt(mask({ shape: "custom", keyframes: [kf(0)] }), 0)).toBeNull();
    for (const field of ["x", "y", "width", "height", "feather"] as const) {
      expect(maskGeometryAt(mask({ [field]: Number.NaN }), 0), field).toBeNull();
    }
  });

  it("KM-U-02 findMaskKeyframe は SNAP 以内の最近傍(同距離なら早い方)。範囲外は undefined", () => {
    const { findMaskKeyframe, MASK_KEYFRAME_SNAP_SEC: snap } = load();
    const single = mask({ keyframes: [kf(0, { id: "zero" })] });
    expect(findMaskKeyframe(single, 0)?.id).toBe("zero");
    expect(findMaskKeyframe(single, snap)?.id, "境界ちょうどは含む").toBe("zero");
    expect(findMaskKeyframe(single, snap + 1e-6)).toBeUndefined();
    // 1 と 1 + 1/64 の中点は両方からちょうど 1/128
    const pair = mask({ keyframes: [kf(1, { id: "early" }), kf(1.015625, { id: "late" })] });
    expect(findMaskKeyframe(pair, 1.0078125)?.id, "同距離は早い方").toBe("early");
    expect(findMaskKeyframe(pair, 1.012)?.id, "近い方").toBe("late");
    expect(findMaskKeyframe(pair, 0.99)?.id).toBe("early");
    expect(findMaskKeyframe(pair, 0.9)).toBeUndefined();
    expect(findMaskKeyframe(pair, 2)).toBeUndefined();
    expect(findMaskKeyframe(mask(), 0)).toBeUndefined();
  });

  it("KM-U-03 toggleMaskKeyframe は無ければ現在の状態を linear で追加(ms に丸め昇順)し、あれば削除する", () => {
    const { toggleMaskKeyframe } = load();
    const first = toggleMaskKeyframe(mask({ rotation: 30 }), 1.23456, "new1");
    expect(first.keyframes).toStrictEqual([
      { id: "new1", time: 1.235, x: 25, y: 25, width: 50, height: 50, rotation: 30, easing: "linear" },
    ]);
    const middle = toggleMaskKeyframe(specMask("linear"), 3, "mid");
    expect(middle.keyframes!.map((k) => k.id)).toStrictEqual(["k2", "mid", "k4"]);
    expect(middle.keyframes![1]).toStrictEqual({ id: "mid", time: 3, x: 40, y: 20, width: 30, height: 40, rotation: 45, easing: "linear" });
    const front = toggleMaskKeyframe(specMask(), 0.5, "front");
    expect(front.keyframes!.map((k) => k.time)).toStrictEqual([0.5, 2, 4]);
    const removed = toggleMaskKeyframe(middle, 3, "unused");
    expect(removed.keyframes!.map((k) => k.id)).toStrictEqual(["k2", "k4"]);
    const snapped = toggleMaskKeyframe(specMask(), 2 + 1 / 120, "unused");
    expect(snapped.keyframes!.map((k) => k.id), "SNAP 内は削除").toStrictEqual(["k4"]);
  });

  it("KM-U-04 最後の 1 件を削除すると値がベースに移り、keyframes は未定義になる", () => {
    const { toggleMaskKeyframe } = load();
    const source = mask({ rotation: 5, keyframes: [kf(1, { x: 11, y: 12, width: 13, height: 14, rotation: 30 })] });
    const got = toggleMaskKeyframe(source, 1, "unused");
    expect(got.keyframes).toBeUndefined();
    expect(geometryOf(got as Geometry)).toStrictEqual({ x: 11, y: 12, width: 13, height: 14, rotation: 30 });
    expect(got).toMatchObject({ id: "m1", shape: "rectangle", inverted: false, feather: 10 });
  });

  it("KM-U-05 patchMaskGeometry は keyframes が無ければベース、あれば再生ヘッドのキー(無ければ新規)を更新する", () => {
    const { patchMaskGeometry } = load();
    const based = patchMaskGeometry(mask(), 1, { x: 10, rotation: 20 }, "unused");
    expect(based.keyframes).toBeUndefined();
    expect(based).toMatchObject({ x: 10, y: 25, width: 50, height: 50, rotation: 20 });

    const updated = patchMaskGeometry(specMask("ease-in"), 4, { width: 70 }, "unused");
    expect(updated.keyframes).toStrictEqual([
      kf(2), kf(4, { x: 80, y: 40, width: 70, height: 60, rotation: 90, easing: "ease-in" }),
    ]);
    expect(updated, "ベースは変えない").toMatchObject({ x: 25, y: 25, width: 50, height: 50 });

    const created = patchMaskGeometry(specMask("linear"), 3, { y: 55 }, "new1");
    expect(created.keyframes!.map((k) => k.id)).toStrictEqual(["k2", "new1", "k4"]);
    const added = created.keyframes![1]!;
    expect(added).toMatchObject({ id: "new1", time: 3, x: 40, y: 55, width: 30, height: 40, rotation: 45 });
    expect(EASINGS).toContain(added.easing);
    expect(created).toMatchObject({ x: 25, y: 25, width: 50, height: 50 });
  });

  it("KM-U-06 256 件で再生ヘッドにキーが無ければ toggle / patch は元の参照を返し、canAddMaskKeyframe は false", () => {
    const { toggleMaskKeyframe, patchMaskGeometry, canAddMaskKeyframe } = load();
    const full = mask({ keyframes: many(256) });
    const time = 100;
    expect(toggleMaskKeyframe(full, time, "new")).toBe(full);
    expect(patchMaskGeometry(full, time, { x: 5 }, "new")).toBe(full);
    expect(canAddMaskKeyframe(full, time)).toBe(false);
    // 上限でも再生ヘッドのキーは更新・削除できる
    expect(patchMaskGeometry(full, 1, { x: 5 }, "new").keyframes).toHaveLength(256);
    expect(toggleMaskKeyframe(full, 1, "new").keyframes).toHaveLength(255);
    const room = mask({ keyframes: many(255) });
    expect(canAddMaskKeyframe(room, time)).toBe(true);
    expect(toggleMaskKeyframe(room, time, "new").keyframes).toHaveLength(256);
    expect(canAddMaskKeyframe(mask(), 0)).toBe(true);
  });

  it("KM-U-07 computeMaskOverlayRects は時刻の状態で矩形を作り、rotation は 0 でないときだけ持つ", () => {
    const { computeMaskOverlayRects } = load();
    const [mid] = computeMaskOverlayRects([specMask()], 400, 200, 3);
    expect(mid).toMatchObject({ id: "m1", index: 0, left: 160, top: 40, width: 120, height: 80, rotation: 45 });
    const [start] = computeMaskOverlayRects([specMask()], 400, 200, 2);
    expect(start).toMatchObject({ left: 0, top: 0, width: 80, height: 40 });
    expect(Object.keys(start!)).not.toContain("rotation");
    const [byDefault] = computeMaskOverlayRects([specMask()], 400, 200);
    expect(byDefault, "timeSec の既定値は 0").toStrictEqual(start);
    const [still] = computeMaskOverlayRects([mask()], 400, 200);
    expect(Object.keys(still!)).not.toContain("rotation");
    const [turned] = computeMaskOverlayRects([mask({ rotation: -15 })], 400, 200, 9);
    expect(turned).toMatchObject({ left: 100, top: 50, width: 200, height: 100, rotation: -15 });
  });

  it("KM-U-08 全関数が入力を書き換えず、値は 0..100 / -360..360 にクランプされる", () => {
    const m = load();
    const source = deepFreeze(specMask("ease-out"));
    const still = deepFreeze(mask());
    const before = [plain(source), plain(still)];
    m.maskGeometryAt(source, 3);
    m.findMaskKeyframe(source, 2);
    m.canAddMaskKeyframe(source, 3);
    m.toggleMaskKeyframe(source, 2, "a");
    m.toggleMaskKeyframe(source, 3, "b");
    m.toggleMaskKeyframe(still, 1, "c");
    m.patchMaskGeometry(source, 2, { x: 1 }, "d");
    m.patchMaskGeometry(source, 3, { x: 1 }, "e");
    m.patchMaskGeometry(still, 1, { x: 1 }, "f");
    m.computeMaskOverlayRects(deepFreeze([source, still]), 100, 100, 3);
    expect([plain(source), plain(still)]).toStrictEqual(before);

    const based = m.patchMaskGeometry(mask(), 0, { x: 150, y: -5, width: 101, height: -1, rotation: 500 }, "g");
    expect(geometryOf(based as Geometry)).toStrictEqual({ x: 100, y: 0, width: 100, height: 0, rotation: 360 });
    const keyed = m.patchMaskGeometry(specMask(), 2, { x: -50, width: 500, rotation: -500 }, "h");
    expect(keyed.keyframes![0]).toMatchObject({ x: 0, width: 100, rotation: -360 });
    const wild = mask({ x: 150, y: -5, width: 101, height: -1, rotation: 999 });
    expectGeometry(m.maskGeometryAt(wild, 0), [100, 0, 100, 0, 360], "評価値のクランプ");
    expect(geometryOf(m.toggleMaskKeyframe(wild, 1, "i").keyframes![0]!)).toStrictEqual({ x: 100, y: 0, width: 100, height: 0, rotation: 360 });
  });
});
