#!/usr/bin/env node
// fx.mask(クリップマスクのネイティブ MP4 書き出し)の共有テストベクタ生成器。mask-v2.json(§11)と mask-v2-dv.json(§12.2)の両方を書く。
// SPEC .omc/plans/render-plan-v2-mask-spec.md の §3・§4・§5・§6・§9・§11・§12.2 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ とネイティブ実装は import も実行もしない。出力は決定的(乱数は使わない)。
// 例外として、既存の凍結ベクタ(読み取り専用)を参照する:
//   - chroma-v2.json: chained[] のクロマ入力(pixels の id から alpha と despilled を読む。無ければ生成を失敗させる)
//   - look-v2.json  : blobs.WARM40(LUT の実データ)
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vectorsDir = fileURLToPath(new URL("../modules/native-export/test-vectors/", import.meta.url));
let out = path.join(vectorsDir, "mask-v2.json");
let outDv = path.join(vectorsDir, "mask-v2-dv.json");
const chromaVectorsPath = path.join(vectorsDir, "chroma-v2.json");
const lookVectorsPath = path.join(vectorsDir, "look-v2.json");
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--out-dv" && args[i + 1]) outDv = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-mask-vectors.mjs [--out <mask-v2.json>] [--out-dv <mask-v2-dv.json>] [--check]");
    process.exit(2);
  }
}

// §2 D1: 16 名・昇順。fx.mask は index 5(fx.chroma と geom.crop の間)
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "fx.mask", "geom.crop", "geom.flip", "key.opacity", "key.transform",
  "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const vectorCapabilities = [...capabilities.slice(0, 4), "fx.blur", ...capabilities.slice(4, 6), "fx.mask.poly", ...capabilities.slice(6, 8), "key.mask", ...capabilities.slice(8)];
const SHAPES = ["rectangle", "ellipse"];
const MAX_MASKS = 8;
const FEATHER_MAX = 50;
const MAX_LAYERS = 4;

// ---------------------------------------------------------------------------------------------
// §4 の式(独立実装・倍精度)
// ---------------------------------------------------------------------------------------------

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smooth = (t) => t * t * (3 - 2 * t);
const unzero = (v) => (v === 0 ? 0 : v);

/** §4.2 の uniforms: hw, hh, cx, cy, f(= feather / 50)と 2 つの真偽値 */
function uniformsRef(m) {
  const hw = m.width / 200;
  const hh = m.height / 200;
  return { cx: m.x / 100 + hw, cy: m.y / 100 + hh, hw, hh, feather: m.feather / 50, ellipse: m.shape === "ellipse", inverted: m.inverted };
}
/** 形状の距離 d(面積 0 は null) */
function distanceRef(m, u, v) {
  const q = uniformsRef(m);
  if (q.hw <= 0 || q.hh <= 0) return null;
  const qx = Math.abs(u - q.cx) / q.hw;
  const qy = Math.abs(v - q.cy) / q.hh;
  return q.ellipse ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy);
}
/** §4.2 の m(反転込み) */
function coverageRef(m, u, v) {
  const f = m.feather / 50;
  const d = distanceRef(m, u, v);
  let s = 0;
  if (d !== null) s = f === 0 ? (d < 1 ? 1 : 0) : smooth(clamp01((1 - d) / f));
  return unzero(m.inverted ? 1 - s : s);
}
/** §4.3 M = Π m_i(空なら 1) */
const alphaRef = (masks, u, v) => masks.reduce((acc, m) => acc * coverageRef(m, u, v), 1);
/** §4.5: feather 0 のサンプルは |d − 1| ≥ 1e-6 の点だけを載せる */
function safeSample(masks, u, v, margin = 1e-6) {
  return masks.every((m) => {
    if (m.feather !== 0) return true;
    const d = distanceRef(m, u, v);
    return d === null || Math.abs(d - 1) >= margin;
  });
}

// §4.4 の合成。ブレンド関数は fx.blend SPEC §4.2 の転記
const softD = (cb) => (cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb));
const BLEND = {
  multiply: (cb, cs) => cb * cs,
  screen: (cb, cs) => cb + cs - cb * cs,
  overlay: (cb, cs) => (cb <= 0.5 ? 2 * cb * cs : cs + (2 * cb - 1) - cs * (2 * cb - 1)),
  difference: (cb, cs) => Math.abs(cb - cs),
};
const channelRef = (mode, cb, cs) => BLEND[mode](clamp01(cb), clamp01(cs));
/** P は premultiplied [r,g,b,a]、backdrop は不透明 [r,g,b](0〜1)。mode null は source-over */
function overRef(mode, P, backdrop, opacity) {
  const alphaS = P[3] * opacity;
  return [0, 1, 2].map((i) => {
    if (alphaS === 0) return clamp01(backdrop[i]);
    if (mode === null) return unzero(clamp01((1 - alphaS) * backdrop[i] + P[i] * opacity));
    const cs = P[3] > 0 ? clamp01(P[i] / P[3]) : 0;
    return unzero(clamp01((1 - alphaS) * backdrop[i] + alphaS * channelRef(mode, backdrop[i], cs)));
  });
}

// ---------------------------------------------------------------------------------------------
// マスクの定義
// ---------------------------------------------------------------------------------------------

const mk = (shape, x, y, width, height, feather, inverted = false) => ({ shape, x, y, width, height, feather, inverted });
const rect = (x, y, w, h, f, inv = false) => mk("rectangle", x, y, w, h, f, inv);
const ellipse = (x, y, w, h, f, inv = false) => mk("ellipse", x, y, w, h, f, inv);
const inverse = (m) => ({ ...m, inverted: !m.inverted });

const A = rect(25, 25, 50, 50, 10);
const B = ellipse(25, 25, 50, 50, 10);
const B50INV = ellipse(25, 25, 50, 50, 50, true);
const HARD = rect(10, 20, 30, 40, 0);

// ---------------------------------------------------------------------------------------------
// §4.6 の表を assert する
// ---------------------------------------------------------------------------------------------

const near = (got, want, tol, label) => assert(Math.abs(got - want) <= tol, `${label}: ${got} != ${want}`);
for (const [u, v, d, s] of [
  [0.5, 0.5, 0, 1], [0.7, 0.5, 0.8, 1], [0.7125, 0.5, 0.85, 0.84375], [0.725, 0.5, 0.9, 0.5], [0.7375, 0.5, 0.95, 0.15625],
  [0.75, 0.5, 1, 0], [0.8, 0.5, 1.2, 0], [0.725, 0.2875, 0.9, 0.5],
]) {
  near(distanceRef(A, u, v), d, 1e-12, `§4.6 A d(${u}, ${v})`);
  near(coverageRef(A, u, v), s, 1e-9, `§4.6 A s(${u}, ${v})`);
}
for (const [u, v, d, s, sameA] of [
  [0.62, 0.59, 0.6, 1, 1], [0.68, 0.635, 0.9, 0.5, 1], [0.725, 0.5, 0.9, 0.5, 0.5], [0.65, 0.7, 1, 0, 1],
]) {
  near(distanceRef(B, u, v), d, 1e-12, `§4.6 B d(${u}, ${v})`);
  near(coverageRef(B, u, v), s, 1e-9, `§4.6 B s(${u}, ${v})`);
  near(coverageRef(A, u, v), sameA, 1e-9, `§4.6 B の点の A(${u}, ${v})`);
}
{
  const full = ellipse(0, 0, 100, 100, 50);
  [[0.5, 0.5, 1], [0.75, 0.5, 0.5], [0.5, 0.125, 0.15625], [0.8, 0.9, 0]].forEach(([u, v, m]) => near(coverageRef(full, u, v), m, 1e-9, "§4.6 楕円 full"));
  [[0.25, 0.4, 1], [0.39, 0.4, 1], [0.41, 0.4, 0], [0.25, 0.61, 0]].forEach(([u, v, m]) => near(coverageRef(HARD, u, v), m, 0, "§4.6 矩形 f0"));
  [[0.5, 0.5, 0], [0.725, 0.5, 0.5], [0.8, 0.5, 1]].forEach(([u, v, m]) => near(coverageRef(inverse(A), u, v), m, 1e-9, "§4.6 A 反転"));
  near(coverageRef(rect(30, 30, 0, 40, 0), 0.3, 0.5), 0, 0, "§4.6 幅 0");
  near(coverageRef(rect(30, 30, 0, 40, 0, true), 0.3, 0.5), 1, 0, "§4.6 幅 0 反転");
  [[0.5, 0.5, 0], [0.6, 0.5, 0.352], [0.725, 0.5, 0.486]].forEach(([u, v, m]) => near(alphaRef([A, B50INV], u, v), m, 1e-9, "§4.6 積"));
  // 合成の例(背面 0.25、ピクチャは straight 0.75)
  const g = (v, a) => [v, v, v, a];
  const P = g(0.75 * 0.5, 0.5);
  near(overRef(null, P, [0.25, 0.25, 0.25], 1)[0], 0.5, 1e-15, "§4.6 合成 blend なし o=1");
  near(overRef("multiply", P, [0.25, 0.25, 0.25], 1)[0], 0.21875, 1e-15, "§4.6 合成 multiply o=1");
  near(overRef(null, P, [0.25, 0.25, 0.25], 0.5)[0], 0.375, 1e-15, "§4.6 合成 blend なし o=0.5");
  near(overRef("multiply", P, [0.25, 0.25, 0.25], 0.5)[0], 0.234375, 1e-15, "§4.6 合成 multiply o=0.5");
  near(overRef(null, g(0.375 * 0.5, 0.25), [0.25, 0.25, 0.25], 1)[0], 0.375, 1e-15, "§4.6 クロマの例");
}

// ---------------------------------------------------------------------------------------------
// uniforms[] / coverage[]
// ---------------------------------------------------------------------------------------------

const MASKS = [];
function addMask(id, mask) {
  assert(!MASKS.some((e) => e.id === id), `mask id 重複 ${id}`);
  MASKS.push({ id, mask });
}
addMask("a_default", A);
addMask("b_default", B);
addMask("a_inverted", inverse(A));
addMask("b_inverted", inverse(B));
for (const [sn, shape] of [["rect", "rectangle"], ["ellipse", "ellipse"]]) {
  for (const feather of [0, 5, 25, 50]) {
    addMask(`${sn}_10_20_30_40_f${feather}`, mk(shape, 10, 20, 30, 40, feather));
    addMask(`${sn}_60_5_35_90_f${feather}`, mk(shape, 60, 5, 35, 90, feather));
  }
  for (const feather of [0, 50]) addMask(`${sn}_full_f${feather}`, mk(shape, 0, 0, 100, 100, feather));
  addMask(`${sn}_fraction`, mk(shape, 12.5, 0.25, 33.3, 66.6, 7.5));
}
addMask("rect_overflow", rect(70, 70, 100, 100, 10));
addMask("ellipse_overflow", ellipse(70, 70, 100, 100, 0));
const DEGENERATE = [
  ["zero_width", rect(30, 30, 0, 40, 0)], ["zero_height", rect(30, 30, 40, 0, 10)], ["zero_both", ellipse(30, 30, 0, 0, 25)],
];
for (const [id, mask] of DEGENERATE) {
  addMask(id, mask);
  addMask(`${id}_inverted`, inverse(mask));
}

const uniforms = MASKS.map(({ id, mask }) => ({ id: `u_${id}`, mask, uniforms: uniformsRef(mask) }));

const coverage = [];
const coverageIds = new Set();
function addCoverage(id, group, mask, u, v) {
  assert(!coverageIds.has(id), `coverage id 重複 ${id}`);
  coverageIds.add(id);
  assert(safeSample([mask], u, v), `coverage ${id}: feather 0 の境界上`);
  coverage.push({ id, group, mask, u, v, out: coverageRef(mask, u, v) });
}
const isDegenerate = (m) => m.width === 0 || m.height === 0;
const EIGHTHS = Array.from({ length: 9 }, (_, i) => i / 8);
for (const { id, mask } of MASKS) {
  for (const u of EIGHTHS) {
    for (const v of EIGHTHS) {
      if (safeSample([mask], u, v)) addCoverage(`grid_${id}_${u}_${v}`, "grid", mask, u, v);
    }
  }
}
/** 値が厳密に 0 か 1 の点だけを exact に入れる */
function addExact(id, mask, u, v) {
  if (!safeSample([mask], u, v)) return false;
  const value = coverageRef(mask, u, v);
  if (value !== 0 && value !== 1) return false;
  addCoverage(id, "exact", mask, u, v);
  return true;
}
const must = (ok, id) => assert(ok, `exact の点が 0 / 1 にならない ${id}`);
for (const [name, mask, points] of [
  ["a", A, [[0.5, 0.5], [0.7, 0.5], [0.75, 0.5], [0.8, 0.5]]],
  ["a_inv", inverse(A), [[0.5, 0.5], [0.75, 0.5], [0.8, 0.5]]],
  ["b", B, [[0.5, 0.5], [0.62, 0.59]]],
  ["full_ellipse", ellipse(0, 0, 100, 100, 50), [[0.5, 0.5], [0.8, 0.9]]],
  ["hard", HARD, [[0.25, 0.4], [0.39, 0.4], [0.41, 0.4], [0.25, 0.61]]],
  ["overflow", rect(70, 70, 100, 100, 10), [[0.25, 0.25], [1, 1], [1.2, 1.2], [0.5, 0.9]]],
]) {
  for (const [u, v] of points) must(addExact(`exact_spec_${name}_${u}_${v}`, mask, u, v), `${name} (${u}, ${v})`);
}
for (const { id, mask } of MASKS) {
  if (isDegenerate(mask)) {
    for (const u of EIGHTHS) for (const v of EIGHTHS) must(addExact(`exact_area0_${id}_${u}_${v}`, mask, u, v), id);
  }
  for (const [u, v, at] of [[0, 0, "tl"], [1, 0, "tr"], [0, 1, "bl"], [1, 1, "br"], [0.5, 0.5, "centre"]]) addExact(`exact_picture_${id}_${at}`, mask, u, v);
}
// ramp: 長軸・短軸・対角の上の t ∈ {0.1, 0.25, 0.5, 0.75, 0.9}(d = 1 − t·f)
for (const { id, mask } of MASKS) {
  if (mask.feather === 0 || isDegenerate(mask)) continue;
  const q = uniformsRef(mask);
  for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    const d = 1 - t * q.feather;
    const k = mask.shape === "ellipse" ? Math.SQRT1_2 : 1;
    for (const [axis, u, v] of [["u", q.cx + d * q.hw, q.cy], ["v", q.cx, q.cy + d * q.hh], ["diag", q.cx + d * q.hw * k, q.cy + d * q.hh * k]]) {
      addCoverage(`ramp_${id}_${axis}_t${t}`, "ramp", mask, u, v);
      near(coverageRef(mask, u, v), mask.inverted ? 1 - smooth(t) : smooth(t), 1e-9, `ramp ${id} ${axis} ${t}`);
    }
  }
}
for (const [name, mask, u, v] of [
  ["a_0.7125", A, 0.7125, 0.5], ["a_0.725", A, 0.725, 0.5], ["a_0.7375", A, 0.7375, 0.5], ["a_corner", A, 0.725, 0.2875],
  ["b_diag", B, 0.68, 0.635], ["b_axis", B, 0.725, 0.5], ["b_edge", B, 0.65, 0.7],
  ["full_ellipse_u", ellipse(0, 0, 100, 100, 50), 0.75, 0.5], ["full_ellipse_v", ellipse(0, 0, 100, 100, 50), 0.5, 0.125],
  ["a_inv_mid", inverse(A), 0.725, 0.5],
]) addCoverage(`ramp_spec_${name}`, "ramp", mask, u, v);
for (const [id, mask] of DEGENERATE) {
  for (const m of [mask, inverse(mask)]) {
    const q = uniformsRef(m);
    addCoverage(`degenerate_${id}_${m.inverted ? "inv_" : ""}centre`, "degenerate", m, q.cx, q.cy);
    addCoverage(`degenerate_${id}_${m.inverted ? "inv_" : ""}far`, "degenerate", m, 0.95, 0.05);
  }
}

// ---------------------------------------------------------------------------------------------
// combined[]
// ---------------------------------------------------------------------------------------------

const combined = [];
function addCombined(id, masks, u, v) {
  assert(!combined.some((c) => c.id === id), `combined id 重複 ${id}`);
  assert(safeSample(masks, u, v), `combined ${id}: feather 0 の境界上`);
  combined.push({ id, masks, u, v, out: alphaRef(masks, u, v) });
}
const EIGHT = [
  rect(5, 5, 90, 90, 5), ellipse(0, 0, 100, 100, 25), rect(10, 20, 15, 20, 0, true), ellipse(70, 15, 15, 20, 10, true),
  rect(15, 65, 15, 15, 25, true), rect(10, 10, 80, 80, 10), ellipse(40, 40, 20, 20, 50, true), rect(2, 2, 96, 96, 50),
];
const rotate = (list, n) => [...list.slice(n), ...list.slice(0, n)];
const SETS = {
  rect_ellipse: [A, B],
  rect_ellipse_inverted: [A, B50INV],
  inverted_inverted: [inverse(rect(10, 20, 30, 40, 5)), inverse(ellipse(60, 5, 35, 90, 25))],
  three: [rect(5, 5, 90, 90, 10), ellipse(0, 0, 100, 100, 50), rect(30, 30, 20, 20, 25, true)],
  eight: EIGHT,
  duplicate: [A, A],
};
const COMBINED_POINTS = [[0.5, 0.5], [0.6, 0.5], [0.725, 0.5], [0.3, 0.35], [0.55, 0.65], [0.2, 0.2], [0.85, 0.3], [0.45, 0.8]];
for (const [name, masks] of Object.entries(SETS)) {
  COMBINED_POINTS.forEach(([u, v], pi) => {
    if (!safeSample(masks, u, v)) return;
    addCombined(`${name}_p${pi}`, masks, u, v);
    if (name !== "duplicate") {
      addCombined(`${name}_p${pi}_reversed`, [...masks].reverse(), u, v);
      if (masks.length > 2) addCombined(`${name}_p${pi}_rotated`, rotate(masks, 2), u, v);
    }
  });
}
for (const [u, v] of [[0.5, 0.5], [0.1, 0.9], [1.5, -0.25]]) addCombined(`empty_${u}_${v}`, [], u, v);
for (const [u, v] of COMBINED_POINTS) {
  near(alphaRef([A, A], u, v), coverageRef(A, u, v) ** 2, 1e-15, "重複は 2 乗");
}

// ---------------------------------------------------------------------------------------------
// raster[](rect は canvas 内の左上原点の画素矩形 = ピクチャを置いた矩形 R)
// ---------------------------------------------------------------------------------------------

const raster = [];
function addRaster(id, group, canvas, r, masks, source) {
  assert(canvas[0] <= 32 && canvas[1] <= 16, `${id}: canvas`);
  const [x, y, w, h] = r;
  assert(x >= 0 && y >= 0 && x + w <= canvas[0] && y + h <= canvas[1], `${id}: rect`);
  assert(source.slice(0, 3).every((c) => c <= source[3]), `${id}: premultiplied`);
  const alpha = [];
  const gpu = [];
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const u = (i + 0.5) / w;
      const v = (j + 0.5) / h;
      assert(safeSample(masks, u, v), `${id}: (${i}, ${j}) が feather 0 の境界上`);
      alpha.push(alphaRef(masks, u, v));
      gpu.push(safeSample(masks, u, v, 0.01));
    }
  }
  raster.push({ id, group, canvas, rect: r, masks, source, alpha, gpu });
}
const OPAQUE = [200, 120, 40, 255];
addRaster("full_rect", "full", [32, 16], [0, 0, 32, 16], [A], OPAQUE);
addRaster("full_ellipse", "full", [32, 16], [0, 0, 32, 16], [B], OPAQUE);
addRaster("offset_rect", "offset", [32, 16], [6, 2, 12, 12], [rect(10, 20, 50, 40, 10)], OPAQUE);
addRaster("offset_ellipse", "offset", [32, 16], [15, 3, 14, 10], [ellipse(10, 5, 60, 80, 25)], OPAQUE);
addRaster("asymmetric", "asymmetric", [32, 16], [0, 0, 32, 16], [rect(0, 0, 50, 50, 0)], [255, 255, 255, 255]);
addRaster("inverted", "inverted", [32, 16], [0, 0, 32, 16], [inverse(A)], OPAQUE);
addRaster("feather_max", "feather_max", [32, 16], [0, 0, 32, 16], [ellipse(0, 0, 100, 100, 50)], OPAQUE);
addRaster("translucent", "translucent", [32, 16], [0, 0, 32, 16], [A], [100, 60, 20, 128]);
addRaster("eight", "eight", [32, 16], [0, 0, 32, 16], EIGHT, OPAQUE);
addRaster("eight_offset", "eight", [32, 16], [4, 2, 24, 12], EIGHT, OPAQUE);
{
  const asym = raster.find((r) => r.id === "asymmetric");
  asym.alpha.forEach((a, k) => assert.equal(a, k % 32 < 16 && Math.floor(k / 32) < 8 ? 1 : 0, "asymmetric は左上の象限だけ"));
}

// ---------------------------------------------------------------------------------------------
// pixels[](backdrop / source はバイト。source は premultiplied)
// ---------------------------------------------------------------------------------------------

const pixels = [];
function addPixel(id, masks, u, v, mode, backdrop, source, opacity, gpuAllowed = true) {
  assert(!pixels.some((p) => p.id === id), `pixel id 重複 ${id}`);
  assert(source.slice(0, 3).every((c) => c <= source[3]), `${id}: premultiplied`);
  assert(safeSample(masks, u, v), id);
  const m = alphaRef(masks, u, v);
  const P = source.map((c) => (c / 255) * m);
  const outValue = overRef(mode, P, backdrop.map((c) => c / 255), opacity);
  const gpu = gpuAllowed && safeSample(masks, u, v, 0.01) && (source[3] === 0 || source[3] * m >= 32);
  pixels.push({ id, masks, u, v, m, mode, backdrop, source, opacity, out: outValue, bytes: outValue.map((c) => Math.round(255 * c)), gpu });
}
const M_SETS = [["one", [A], 0.5, 0.5, 1], ["zero", [A], 0.8, 0.5, 0], ["half", [A], 0.725, 0.5, 0.5], ["product", [A, B50INV], 0.725, 0.5, 0.486]];
for (const [name, masks, u, v, want] of M_SETS) {
  near(alphaRef(masks, u, v), want, 1e-9, `pixels M ${name}`);
}
assert.equal(alphaRef([A], 0.5, 0.5), 1);
assert.equal(alphaRef([A], 0.8, 0.5), 0);
const BACKDROPS = [[40, 40, 40], [128, 128, 128], [200, 60, 120]];
const SOURCES = [[64, 64, 64], [60, 180, 220], [215, 215, 215]];
const modeLabel = (mode) => mode ?? "null";
for (const [name, masks, u, v] of M_SETS) {
  for (const mode of [null, "multiply", "screen", "overlay", "difference"]) {
    BACKDROPS.forEach((backdrop, bi) => {
      SOURCES.forEach((color, si) => {
        for (const alpha of [255, 128]) {
          const source = [...color.map((c) => Math.round((c * alpha) / 255)), alpha];
          for (const opacity of [1, 0.5, 0]) addPixel(`${name}_${modeLabel(mode)}_b${bi}_s${si}_a${alpha}_o${opacity}`, masks, u, v, mode, backdrop, source, opacity);
        }
      });
    });
  }
}
// §4.6 の合成の例。背面 0.25 などはバイトで表せないので、255 倍した実数をそのまま置く(÷255 で厳密に戻る)
{
  // M = 0.5 ちょうどの点: 全面の楕円 feather 50 の (0.75, 0.5)
  const HALF = [ellipse(0, 0, 100, 100, 50)];
  assert.equal(alphaRef(HALF, 0.75, 0.5), 0.5);
  const q = [63.75, 63.75, 63.75];
  const opaque = [191.25, 191.25, 191.25, 255];
  const keyed = [95.625, 95.625, 95.625, 127.5];
  for (const [id, mode, source, opacity, want] of [
    ["example1_null", null, opaque, 1, 0.5], ["example1_multiply", "multiply", opaque, 1, 0.21875],
    ["example2_null", null, opaque, 0.5, 0.375], ["example2_multiply", "multiply", opaque, 0.5, 0.234375],
    ["example3_chroma_null", null, keyed, 1, 0.375],
  ]) {
    addPixel(id, HALF, 0.75, 0.5, mode, q, source, opacity, false);
    near(pixels.at(-1).out[0], want, 1e-15, `pixels ${id}`);
  }
}

// ---------------------------------------------------------------------------------------------
// chained[](chroma-v2.json の pixels を id で読む)
// ---------------------------------------------------------------------------------------------

const chromaVectors = JSON.parse(readFileSync(chromaVectorsPath, "utf8"));
const chromaById = new Map(chromaVectors.pixels.map((p) => [p.id, p]));
const chromaPixel = (id) => {
  const pixel = chromaById.get(id);
  assert(pixel, `chroma-v2.json に pixels の id ${id} がありません`);
  return pixel;
};
assert.equal(chromaPixel("green_default_0_255_0").alpha, 0);
assert.equal(chromaPixel("green_default_255_255_255").alpha, 1);
for (const id of ["green_default_120_200_120", "green_soft_0_128_255", "green_soft_0_128_128"]) {
  assert(chromaPixel(id).alpha > 0 && chromaPixel(id).alpha < 1, `${id} は中間の α`);
}
const chained = [];
const CHAINED_BACKDROP = [200, 60, 120];
const CHAINED_MASKS = [["m1", [A], 0.5, 0.5], ["m05", [A], 0.725, 0.5], ["m0", [A], 0.8, 0.5]];
for (const chromaId of [
  "green_default_0_255_0", "green_default_255_255_255", "green_default_120_200_120", "green_soft_0_128_255", "green_soft_0_128_128",
]) {
  const pixel = chromaPixel(chromaId);
  for (const [name, masks, u, v] of CHAINED_MASKS) {
    const m = alphaRef(masks, u, v);
    const P = [...pixel.despilled.map((c) => (c / 255) * pixel.alpha), pixel.alpha].map((c) => c * m);
    for (const mode of [null, "multiply"]) {
      for (const opacity of [1, 0.5]) {
        chained.push({
          id: `${chromaId}_${name}_${modeLabel(mode)}_o${opacity}`, chromaPixel: chromaId, masks, u, v, mode, backdrop: CHAINED_BACKDROP, opacity,
          out: overRef(mode, P, CHAINED_BACKDROP.map((c) => c / 255), opacity),
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// normalize[](§5.1)
// ---------------------------------------------------------------------------------------------

const clampTo = (value, max) => Math.min(max, Math.max(0, value)) + 0;
function normalizeRef(raw) {
  if (!Array.isArray(raw)) return null;
  const kept = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (!SHAPES.includes(entry.shape)) continue;
    if (!["x", "y", "width", "height", "feather"].every((k) => typeof entry[k] === "number" && Number.isFinite(entry[k]))) continue;
    kept.push({
      shape: entry.shape, x: clampTo(entry.x, 100), y: clampTo(entry.y, 100), width: clampTo(entry.width, 100), height: clampTo(entry.height, 100),
      feather: clampTo(entry.feather, FEATHER_MAX), inverted: entry.inverted === true,
    });
  }
  return kept.length > 0 ? kept : null;
}

/** UI の既定マスク(編集モデル。id 付き) */
const editorMask = (o = {}, id = "mask_1") => ({ id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o });
const DEFAULT_WIRE = A;

const normalize = [];
function addNormalize(id, input, expected) {
  assert(!normalize.some((n) => n.id === id), `normalize id 重複 ${id}`);
  const plain = JSON.parse(JSON.stringify(input));
  assert.deepEqual(plain, input, `${id}: input は JSON で表せる`);
  const got = normalizeRef(plain);
  if (expected !== undefined) assert.deepEqual(got, expected, `${id}: expected`);
  normalize.push({ id, input, expected: got });
}
addNormalize("default_drops_id", [editorMask()], [DEFAULT_WIRE]);
addNormalize("ellipse", [editorMask({ shape: "ellipse" })], [B]);
addNormalize("inverted", [editorMask({ inverted: true })], [inverse(A)]);
addNormalize("extra_fields", [editorMask({ opacity: 0.5, expansion: 3, name: "x" })], [DEFAULT_WIRE]);
addNormalize("two_in_order", [editorMask({ x: 1 }, "m1"), editorMask({ shape: "ellipse", y: 2 }, "m2")], [rect(1, 25, 50, 50, 10), ellipse(25, 2, 50, 50, 10)]);
addNormalize("custom_only", [editorMask({ shape: "custom" })], null);
addNormalize("custom_and_valid", [editorMask({ shape: "custom" }, "c"), editorMask({}, "r"), editorMask({ shape: "custom" }, "c2")], [DEFAULT_WIRE]);
for (const [name, shape] of [
  ["capital", "Rectangle"], ["upper_ellipse", "ELLIPSE"], ["leading_space", " rectangle"], ["trailing_space", "rectangle "], ["rect", "rect"],
  ["circle", "circle"], ["empty", ""], ["null", null], ["number", 0], ["array", ["rectangle"]], ["true", true],
]) addNormalize(`shape_${name}`, [editorMask({ shape }, "bad"), editorMask({ shape: "ellipse" }, "good")], [B]);
addNormalize("shape_missing", [{ id: "n", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false }], null);
for (const field of ["x", "y", "width", "height", "feather"]) {
  const good = editorMask({ shape: "ellipse" }, "good");
  for (const [name, value] of [["string", "10"], ["null", null], ["true", true], ["array", [10]]]) {
    addNormalize(`${field}_${name}`, [editorMask({ [field]: value }, "bad"), good], [B]);
  }
  const missing = editorMask({}, "bad");
  delete missing[field];
  addNormalize(`${field}_missing`, [missing, good], [B]);
}
addNormalize("clamp_x_high", [editorMask({ x: 120 })], [rect(100, 25, 50, 50, 10)]);
addNormalize("clamp_y_low", [editorMask({ y: -5 })], [rect(25, 0, 50, 50, 10)]);
addNormalize("clamp_width", [editorMask({ width: 100.5 })], [rect(25, 25, 100, 50, 10)]);
addNormalize("clamp_height", [editorMask({ height: -0.5 })], [rect(25, 25, 50, 0, 10)]);
addNormalize("clamp_feather_high", [editorMask({ feather: 60 })], [rect(25, 25, 50, 50, 50)]);
addNormalize("clamp_feather_low", [editorMask({ feather: -1 })], [rect(25, 25, 50, 50, 0)]);
addNormalize("fraction_kept", [editorMask({ x: 12.5, feather: 7.5 })], [rect(12.5, 25, 50, 50, 7.5)]);
addNormalize("bounds", [editorMask({ x: 0, y: 100, width: 100, height: 0, feather: 0 })], [rect(0, 100, 100, 0, 0)]);
for (const [name, inverted] of [["one", 1], ["string", "true"], ["null", null], ["string_false", "false"], ["zero", 0], ["object", {}]]) {
  addNormalize(`inverted_${name}`, [editorMask({ inverted })], [DEFAULT_WIRE]);
}
{
  const missing = editorMask();
  delete missing.inverted;
  addNormalize("inverted_missing", [missing], [DEFAULT_WIRE]);
}
for (const [name, element] of [["null", null], ["number", 3], ["string", "rectangle"], ["array", [1, 2]], ["empty_object", {}]]) {
  addNormalize(`element_${name}`, [element, editorMask()], [DEFAULT_WIRE]);
  addNormalize(`element_${name}_only`, [element], null);
}
const eightEditor = Array.from({ length: 8 }, (_, i) => editorMask({ x: i }, `m${i}`));
addNormalize("eight_valid", eightEditor);
addNormalize("nine_valid_not_truncated", [...eightEditor, editorMask({ x: 8 }, "m8")]);
addNormalize("ten_with_two_valid", [null, 1, "x", [], {}, editorMask({ shape: "custom" }), editorMask({ x: "1" }), editorMask({ y: null }), editorMask({ x: 3 }), editorMask({ x: 4 })]);
assert.equal(normalize.at(-3).expected.length, 8);
assert.equal(normalize.at(-2).expected.length, 9);
assert.equal(normalize.at(-1).expected.length, 2);
for (const [name, input] of [
  ["empty_array", []], ["number", 3], ["string", "x"], ["empty_object", {}], ["null", null], ["true", true], ["array_like", { 0: editorMask(), length: 1 }],
]) addNormalize(`not_array_${name}`, input, null);

// ---------------------------------------------------------------------------------------------
// ワイヤ(plans)
// ---------------------------------------------------------------------------------------------

const WARM40 = (() => {
  const vectors = JSON.parse(readFileSync(lookVectorsPath, "utf8"));
  const blob = vectors.blobs?.WARM40;
  assert(blob && typeof blob.id === "string" && typeof blob.data === "string", "look-v2.json に blobs.WARM40 がある");
  return blob;
})();
const LUTS = { [WARM40.id]: { size: 33, format: "u8rgb", data: WARM40.data } };
const LOOK = { lutId: WARM40.id };

const CH = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };
const GEOM = { crop: { t: 0.1, r: 0.1, b: 0.1, l: 0.1 }, flipH: true };
const OPACITY_KEYS = [
  { prop: "opacity", t: 0, v: 0, ease: "ease-out" },
  { prop: "opacity", t: 1, v: 1, ease: "ease-out" },
];
const TRANSFORM_KEYS = [
  { prop: "x", t: 0, v: 0, ease: "linear" },
  { prop: "x", t: 2, v: 0.2, ease: "linear" },
];

let clipSeq = 0;
/** 1 つの映像セグメント。正規のキー順は chroma, blend, transitionIn, geom, masks, keyframes, look, freeze */
const seg = (start, end, uri = "file:///a.mp4", extra = {}) => ({
  clipId: `c${++clipSeq}`, uri, start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const masked = (start, end, masks, uri = "file:///a.mp4", extra = {}) => seg(start, end, uri, { ...extra, masks });

function derive(layers) {
  const set = new Set();
  for (const s of layers.flat()) {
    if (typeof s.blend === "string") set.add("fx.blend");
    if (s.chroma !== undefined) set.add("fx.chroma");
    if (s.masks !== undefined) set.add("fx.mask");
    if (s.geom?.crop) set.add("geom.crop");
    if (s.geom?.flipH || s.geom?.flipV) set.add("geom.flip");
    if (s.keyframes?.some((k) => k.prop === "opacity")) set.add("key.opacity");
    if (s.keyframes?.some((k) => k.prop !== "opacity")) set.add("key.transform");
    if (s.look) set.add("look.lut33");
    if (s.freeze) set.add("time.freeze");
    if (s.transitionIn?.type === "fade") set.add("trans.fade");
    if (s.transitionIn && s.transitionIn.type !== "fade") set.add("trans.motion");
  }
  if (layers.length >= 2) set.add("layer.multi");
  return [...set].sort();
}

function wire({ layers, durationSec, requires, version = 2, luts, audioLayers = [] } = {}) {
  const duration = durationSec ?? Math.max(...layers[0].map((s) => s.end));
  const body = {
    version,
    ...(version === 2 ? { requires: requires ?? derive(layers) } : requires ? { requires } : {}),
    output: {
      width: 1280, height: 720, videoBitrate: 4000000, audioBitrate: 128000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec: duration, background: [0, 0, 0, 1],
    },
    videoLayers: layers.map((segments, index) => ({ id: `v${index + 1}`, segments })),
    audioLayers,
    texts: [],
  };
  if (luts) body.luts = luts;
  return body;
}

const applyReplacements = (id, text, replacements) => {
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    assert.equal(text.split(from).length, 2, `${id}: replacement target ${from} は 1 回だけ現れる`);
    text = text.replace(from, () => to);
  }
  return text;
};

/** JSON.parse 後の -0 は +0 として読む */
const plusZero = (list) => list.map((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === "number" ? v + 0 : v])));
const valid = [];
function accept(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  const parsed = JSON.parse(json); // 重複メンバは最後が有効(JSON.parse と同じ)
  valid.push({ id, json, expected: parsed.videoLayers.map((layer) => layer.segments.map((s) => (Object.hasOwn(s, "masks") ? plusZero(s.masks) : null))) });
}

const W1 = rect(10, 20, 30, 40, 0);
const one = (masks) => wire({ layers: [[masked(0, 4, masks)]] });

accept("mask_min", one([W1]));
accept("mask_ellipse", one([ellipse(20, 10, 60, 80, 25)]));
accept("mask_inverted", one([inverse(A)]));
accept("mask_bounds_zero", one([rect(0, 0, 0, 0, 0)]));
accept("mask_bounds_max", one([rect(100, 100, 100, 100, 50)]));
accept("mask_overflow", one([rect(100, 0, 100, 50, 10)]));
accept("mask_fractional", one([ellipse(12.5, 0.25, 33.3, 66.6, 7.5)]));
accept("mask_negative_zero", one([W1]), [['"x":10,"y":20,"width":30,"height":40,"feather":0', '"x":-0,"y":-0.0,"width":-0,"height":-0e0,"feather":-0']]);
accept("mask_exponent_forms", one([rect(25, 10, 50, 50, 5)]), [['"x":25,"y":10,"width":50,"height":50,"feather":5', '"x":2.5e1,"y":1E1,"width":5e+1,"height":500e-1,"feather":0.5e1']]);
accept("mask_eight", one(EIGHT));
accept("mask_two_segments_one_masked", wire({ layers: [[masked(0, 2, [A]), seg(2, 4, "file:///b.mp4")]] }));
accept("mask_overlay_layer", wire({ layers: [[seg(0, 4)], [masked(0, 4, [B], "file:///b.mp4")]] }));
accept("mask_all_layers", wire({
  layers: [[masked(0, 4, [A])], [masked(0, 4, [B], "file:///b.mp4")], [masked(0, 4, [inverse(A)], "file:///c.mp4")], [masked(0, 4, [W1, B], "file:///d.mp4")]],
}));
accept("mask_with_chroma_blend_geom_keys_freeze", wire({
  layers: [
    [seg(0, 4)],
    [seg(0, 4, "file:///b.mp4", { chroma: CH, blend: "hard-light", geom: GEOM, masks: [A], keyframes: [...OPACITY_KEYS, ...TRANSFORM_KEYS], freeze: { at: 1 } })],
  ],
}));
accept("mask_with_look", wire({ layers: [[seg(0, 4, "file:///a.mp4", { masks: [A], look: LOOK })]], luts: LUTS }));
accept("mask_base_has_transition", wire({
  layers: [[masked(0, 2, [A]), seg(2, 4, "file:///b.mp4", { transitionIn: { type: "fade", durationSec: 0.5 }, masks: [B] })]],
}));
accept("mask_dup_last_wins", one([W1]), [['"masks":[', '"masks":[],"masks":[']]);
accept("mask_inner_dup_last_wins", one([ellipse(10, 20, 30, 40, 5, true)]), [
  ['"shape":"ellipse"', '"shape":"custom","shape":"ellipse"'],
  ['"x":10', '"x":999,"x":10'],
  ['"inverted":true', '"inverted":1,"inverted":true'],
]);
accept("mask_unicode_escape", one([W1]), [['"shape":"rectangle"', '"shape":"rect\\u0061ngle"']]);
accept("mask_key_order_any", wire({
  layers: [[seg(0, 4, "file:///a.mp4", {
    keyframes: OPACITY_KEYS, masks: [{ inverted: false, feather: 10, height: 50, width: 50, y: 25, x: 25, shape: "rectangle" }], geom: GEOM, chroma: CH,
  })]],
}));

const v1Ignored = [];
function ignore(id, body, replacements = []) {
  v1Ignored.push({ id, json: applyReplacements(id, JSON.stringify(body), replacements) });
}
const v1Base = () => wire({ version: 1, layers: [[masked(0, 4, [W1])]] });
const W1_TEXT = JSON.stringify([W1]);
ignore("v1_masks_ignored", v1Base());
ignore("v1_masks_garbage_ignored", v1Base(), [[W1_TEXT, '"not masks"']]);
ignore("v1_masks_null_ignored", v1Base(), [[W1_TEXT, "null"]]);
ignore("v1_masks_empty_ignored", v1Base(), [[W1_TEXT, "[]"]]);
ignore("v1_masks_nine_ignored", wire({ version: 1, layers: [[masked(0, 4, Array(9).fill(W1))]] }));
ignore("v1_masks_custom_ignored", v1Base(), [['"shape":"rectangle"', '"shape":"custom"']]);

const invalid = [];
function reject(group, id, body, code, replacements = []) {
  const json = applyReplacements(id, typeof body === "string" ? body : JSON.stringify(body), replacements);
  invalid.push({ id, group, code: code ?? "E_PLAN_INVALID", json });
}
/** masks の JSON 文字列を差し替えた 1 レイヤーのプラン(他は正しい) */
const withMasks = (group, id, text) => reject(group, id, one([W1]), undefined, [[`"masks":${W1_TEXT}`, `"masks":${text}`]]);
const ELEMENT = JSON.stringify(W1);

for (const [name, text] of [
  ["null", "null"], ["string", '"x"'], ["number", "1"], ["true", "true"], ["empty_object", "{}"], ["array_like", `{"0":${ELEMENT}}`],
]) withMasks("type", `type_${name}`, text);
withMasks("count", "count_empty", "[]");
reject("count", "count_nine", one(Array(9).fill(W1)));
withMasks("count", "count_twelve", JSON.stringify(Array(12).fill(W1)));
reject("count", "count_nine_on_overlay", wire({ layers: [[seg(0, 4)], [masked(0, 4, Array(9).fill(W1), "file:///b.mp4")]] }));

for (const [name, text] of [["null", "null"], ["number", "1"], ["string", '"rectangle"'], ["array", "[]"], ["empty_object", "{}"]]) {
  withMasks("element", `element_${name}`, `[${text}]`);
}
withMasks("element", "element_second_null", `[${ELEMENT},null]`);
for (const key of ["shape", "x", "y", "width", "height", "feather", "inverted"]) {
  const copy = { ...W1 };
  delete copy[key];
  withMasks("element", `element_missing_${key}`, JSON.stringify([copy]));
}
withMasks("element", "element_extra_id", JSON.stringify([{ id: "m1", ...W1 }]));
withMasks("element", "element_extra_opacity", JSON.stringify([{ ...W1, opacity: 1 }]));
withMasks("element", "element_renamed_key", JSON.stringify([{ shape: "rectangle", x: 10, y: 20, w: 30, height: 40, feather: 0, inverted: false }]));

/** 1 つの項目の値を JSON の文字列そのままで差し替える */
const withField = (group, id, key, text) => {
  const marker = "__VALUE__";
  const element = JSON.stringify({ ...W1, [key]: marker }).replace(`"${marker}"`, () => text);
  withMasks(group, id, `[${element}]`);
};
for (const [name, text] of [
  ["custom", '"custom"'], ["capital", '"Rectangle"'], ["leading_space", '" rectangle"'], ["trailing_space", '"rectangle "'], ["rect", '"rect"'],
  ["circle", '"circle"'], ["empty", '""'], ["null", "null"], ["number", "0"], ["true", "true"], ["array", '["rectangle"]'],
]) withField("shape", `shape_${name}`, "shape", text);
for (const key of ["x", "y", "width", "height"]) {
  for (const [name, text] of [["below", "-0.001"], ["above", "100.001"], ["string", '"10"'], ["null", "null"], ["true", "true"], ["huge", "1e999"], ["array", "[10]"]]) {
    withField("range", `range_${key}_${name}`, key, text);
  }
}
for (const [name, text] of [["below", "-0.001"], ["above", "50.001"], ["string", '"10"'], ["null", "null"], ["true", "true"], ["huge", "1e999"]]) {
  withField("range", `range_feather_${name}`, "feather", text);
}
for (const [name, text] of [["zero", "0"], ["one", "1"], ["string_true", '"true"'], ["string_false", '"false"'], ["null", "null"], ["array", "[]"], ["object", "{}"]]) {
  withField("inverted", `inverted_${name}`, "inverted", text);
}
{
  const audioSeg = { uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true, masks: [W1] };
  const plainAudio = { ...audioSeg };
  delete plainAudio.masks;
  reject("placement", "audio_segment", wire({ layers: [[masked(0, 4, [A])]], audioLayers: [{ id: "v1", kind: "clip", segments: [audioSeg] }] }));
  reject("placement", "audio_segment_only", wire({ layers: [[seg(0, 4)]], requires: [], audioLayers: [{ id: "v1", kind: "clip", segments: [audioSeg] }] }));
  reject("placement", "audio_bgm_second_layer", wire({
    layers: [[masked(0, 4, [A])]],
    audioLayers: [{ id: "v1", kind: "clip", segments: [plainAudio] }, { id: "b1", kind: "bgm", segments: [audioSeg] }],
  }));
}
reject("requires", "masks_without_requires", wire({ layers: [[masked(0, 4, [A])]], requires: [] }));
reject("requires", "masks_without_requires_multi", wire({ layers: [[seg(0, 4)], [masked(0, 4, [A], "file:///b.mp4")]], requires: ["layer.multi"] }));
reject("requires", "requires_without_masks", wire({ layers: [[seg(0, 4)]], requires: ["fx.mask"] }));
reject("requires", "requires_not_ascending", wire({ layers: [[seg(0, 4, "file:///a.mp4", { chroma: CH, masks: [A] })]], requires: ["fx.mask", "fx.chroma"] }));
reject("requires", "requires_duplicate", wire({ layers: [[masked(0, 4, [A])]], requires: ["fx.mask", "fx.mask"] }));
reject("requires", "requires_missing_chroma", wire({ layers: [[seg(0, 4, "file:///a.mp4", { chroma: CH, masks: [A] })]], requires: ["fx.mask"] }));

reject("dup", "dup_outer_last_empty", one([W1]), undefined, [[`"masks":${W1_TEXT}`, `"masks":${W1_TEXT},"masks":[]`]]);
reject("dup", "dup_outer_last_null", one([W1]), undefined, [[`"masks":${W1_TEXT}`, `"masks":${W1_TEXT},"masks":null`]]);
reject("dup", "dup_inner_shape_last_custom", one([W1]), undefined, [['"shape":"rectangle"', '"shape":"rectangle","shape":"custom"']]);
reject("dup", "dup_inner_inverted_last_one", one([W1]), undefined, [['"inverted":false', '"inverted":false,"inverted":1']]);
reject("dup", "dup_inner_x_last_out_of_range", one([W1]), undefined, [['"x":10', '"x":10,"x":101']]);

reject("version", "v1_with_mask_requires", wire({ version: 1, requires: ["fx.mask"], layers: [[seg(0, 4)]] }), "E_PLAN_INVALID");
reject("version", "v2_unknown_feature_beside_mask", wire({ layers: [[masked(0, 4, [A])]], requires: ["fx.mask", "fx.unknown"] }), "E_PLAN_VERSION");

// ---------------------------------------------------------------------------------------------
// built(buildRenderPlan の期待出力。手で組んだ §3・§5 の期待プラン)
// BASE の出力から転記した部分(ramp の piece 列、audio.duck の duck.points)以外は、このファイルの式で作る。lib は実行しない。
// ---------------------------------------------------------------------------------------------

const SETTINGS = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const ZERO10 = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0, highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const baseProject = (o = {}) => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [], ...o,
});
const clip = (id, o = {}) => ({
  id, sourceUri: "file:///tone.mp4", name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (type, id, clips, o = {}) => ({
  id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, ...o,
});
const vtrack = (id, clips, o = {}) => track("video", id, clips, o);
const CHROMA_ON = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
const RAMP = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };
const warmLayer = (id, a, b) => ({
  id, label: `調整 ${id}`, startTime: a, endTime: b, isVisible: true, filter: { id: "warm", name: "warm", intensity: 40 }, colorAdjustments: ZERO10,
});
const kf = (time, value, easing, property) => ({ id: `kf_${property}_${time}`, time, property, value, easing });

const vseg = (clipId, uri, start, end, sourceIn, sourceOut, speed = 1, extra = {}) => ({
  clipId, uri, start, end, sourceIn, sourceOut, speed, fit: "contain", ...extra,
});
const aseg = (uri, start, end, sourceIn, sourceOut, gain = 1, extra = {}) => ({
  uri, start, end, sourceIn, sourceOut, speed: 1, gain, preservePitch: true, ...extra,
});
const vlayer = (id, segments) => ({ id, segments });
const alayer = (id, segments, kind = "clip") => ({ id, kind, segments });

function plan({ requires, durationSec, videoLayers, audioLayers, luts, stickers }) {
  const output = luts
    ? {
        width: 1920, height: 1080, fps: 30, videoCodec: "h264", videoBitrate: 8000000, audioBitrate: 192000,
        audioSampleRate: 48000, audioChannels: 2, durationSec, background: [0, 0, 0, 1],
      }
    : {
        width: 1920, height: 1080, videoBitrate: 8000000, audioBitrate: 192000, fps: 30, videoCodec: "h264",
        audioSampleRate: 48000, audioChannels: 2, durationSec, background: [0, 0, 0, 1],
      };
  return {
    version: requires.length > 0 ? 2 : 1,
    ...(requires.length > 0 ? { requires } : {}),
    output,
    videoLayers,
    audioLayers,
    texts: [],
    ...(stickers ? { stickers } : {}),
    ...(luts ? { luts } : {}),
  };
}

// BASE が出した ramp(clip の速度ランプ 1→2、4 秒の素材)の piece 列
const RAMP_PIECES = [
  [0, 0.46209812037329684, 0, 0.4898481932374919, 1.0600523387582224],
  [0.46209812037329684, 0.9241962407465937, 0.4898481932374919, 1.0396841995794925, 1.1898685194776957],
  [0.9241962407465937, 1.3862943611198906, 1.0396841995794925, 1.6568542494923801, 1.3355822555917753],
  [1.3862943611198906, 1.8483924814931874, 1.6568542494923801, 2.3496042078727974, 1.4991403942971961],
  [1.8483924814931874, 2.3104906018664844, 2.3496042078727974, 3.127189745122714, 1.6827281976861523],
  [2.3104906018664844, 2.772588722239781, 3.127189745122714, 4, 1.888798539522739],
];
const RAMP_END = 2.772588722239781;

const TONE = "file:///tone.mp4";
const FB = "file:///b.mp4";
const FC = "file:///c.mp4";
const FD = "file:///d.mp4";

const built = [];
function addBuilt(id, project, expectedPlan, options) {
  built.push({ id, project, settings: SETTINGS, ...(options ? { options } : {}), json: JSON.stringify(expectedPlan) });
}

/** 単一トラック 1 クリップ。o はクリップの追加項目 */
const soloProject = (o = {}) => baseProject({ tracks: [vtrack("v1", [clip("c1", o)])] });
const soloPlan = (requires, extra = {}) => plan({
  requires, durationSec: 4, videoLayers: [vlayer("v1", [vseg("c1", TONE, 0, 4, 0, 4, 1, extra)])], audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)])],
});
const pipProject = (overClip = {}, baseClip = {}) =>
  baseProject({ tracks: [vtrack("v1", [clip("c1", baseClip)]), vtrack("v2", [clip("c2", { sourceUri: FB, ...overClip })])] });
const pipAudio = [alayer("v1", [aseg(TONE, 0, 4, 0, 4)]), alayer("v2", [aseg(FB, 0, 4, 0, 4)])];
const pipPlan = (requires, upperExtra = {}, baseExtra = {}) => plan({
  requires, durationSec: 4, videoLayers: [vlayer("v1", [vseg("c1", TONE, 0, 4, 0, 4, 1, baseExtra)]), vlayer("v2", [vseg("c2", FB, 0, 4, 0, 4, 1, upperExtra)])],
  audioLayers: pipAudio,
});

addBuilt("base_rect_default", soloProject({ masks: [editorMask()] }), soloPlan(["fx.mask"], { masks: [DEFAULT_WIRE] }));
addBuilt(
  "ellipse_inverted",
  soloProject({ masks: [editorMask({ shape: "ellipse", inverted: true, x: 20, y: 10, width: 60, height: 80, feather: 25 })] }),
  soloPlan(["fx.mask"], { masks: [ellipse(20, 10, 60, 80, 25, true)] }),
);
addBuilt("custom_skipped", soloProject({ masks: [editorMask({ shape: "custom" }, "c"), editorMask()] }), soloPlan(["fx.mask"], { masks: [DEFAULT_WIRE] }));
addBuilt(
  "clamped_values",
  soloProject({ masks: [editorMask({ x: 120, y: -5, width: 100.5, height: 12.5, feather: 60 })] }),
  soloPlan(["fx.mask"], { masks: [rect(100, 0, 100, 12.5, 50)] }),
);
addBuilt(
  "two_masks",
  soloProject({ masks: [editorMask({}, "m1"), editorMask({ shape: "ellipse", feather: 50, inverted: true }, "m2")] }),
  soloPlan(["fx.mask"], { masks: [A, B50INV] }),
);
addBuilt("eight_masks", soloProject({ masks: eightEditor }), soloPlan(["fx.mask"], { masks: eightEditor.map((e) => normalizeRef([e])[0]) }));
addBuilt("overlay_masked", pipProject({ masks: [editorMask()] }), pipPlan(["fx.mask", "layer.multi"], { masks: [DEFAULT_WIRE] }));
addBuilt(
  "chroma_blend_geom_mask_key_order",
  pipProject({ chromaKey: CHROMA_ON, blendMode: "screen", crop: { top: 10, right: 10, bottom: 10, left: 10 }, masks: [editorMask()] }),
  pipPlan(["fx.blend", "fx.chroma", "fx.mask", "geom.crop", "layer.multi"], {
    chroma: CH, blend: "screen", geom: { crop: { t: 0.1, r: 0.1, b: 0.1, l: 0.1 } }, masks: [DEFAULT_WIRE],
  }),
);
{
  const pieces = RAMP_PIECES.map(([start, end, sourceIn, sourceOut, speed]) => ({ start, end, sourceIn, sourceOut, speed }));
  const audioOf = () => pieces.map((p) => ({
    uri: TONE, start: p.start, end: p.end, sourceIn: p.sourceIn, sourceOut: p.sourceOut, speed: p.speed, gain: 1, preservePitch: true,
  }));
  const rampPlan = (requires, segments) => plan({
    requires, durationSec: RAMP_END, videoLayers: [vlayer("v1", segments)], audioLayers: [alayer("v1", audioOf())],
  });
  const piece = (p, extra) => vseg("c1", TONE, p.start, p.end, p.sourceIn, p.sourceOut, p.speed, extra);
  addBuilt(
    "ramp_pieces",
    soloProject({ speedRamp: RAMP, masks: [editorMask()] }),
    rampPlan(["fx.mask"], pieces.map((p) => piece(p, { masks: [DEFAULT_WIRE] }))),
  );
  addBuilt(
    "ramp_freeze_still",
    soloProject({ speedRamp: RAMP, freezeFrameAt: 1.5, masks: [editorMask()] }),
    rampPlan(["fx.mask", "time.freeze"], [
      ...pieces.slice(0, 3).map((p) => piece(p, { masks: [DEFAULT_WIRE] })),
      piece(pieces[3], { masks: [DEFAULT_WIRE], freeze: { at: 1.5 } }),
      vseg("c1", TONE, 1.8483924814931874, RAMP_END, 1.8273149657969219, 4, 1, { masks: [DEFAULT_WIRE], freeze: { at: 1.8483924814931874 } }),
    ]),
  );
}
addBuilt("freeze_plain", soloProject({ freezeFrameAt: 1, masks: [editorMask()] }), soloPlan(["fx.mask", "time.freeze"], { masks: [DEFAULT_WIRE], freeze: { at: 1 } }));
{
  const runs = (id, uri, extra) => [
    vseg(id, uri, 0, 1, 0, 4, 1, extra),
    vseg(id, uri, 1, 3, 1, 4, 1, { ...extra, look: LOOK }),
    vseg(id, uri, 3, 4, 3, 4, 1, extra),
  ];
  addBuilt(
    "look_split_runs",
    baseProject({
      tracks: [vtrack("v1", [clip("c1", { masks: [editorMask()] })]), vtrack("v2", [clip("c2", { sourceUri: FB, masks: [editorMask({ shape: "ellipse" })] })])],
      adjustmentLayers: [warmLayer("w", 1, 3)],
    }),
    plan({
      requires: ["fx.mask", "layer.multi", "look.lut33"], durationSec: 4,
      videoLayers: [vlayer("v1", runs("c1", TONE, { masks: [A] })), vlayer("v2", runs("c2", FB, { masks: [B] }))],
      audioLayers: pipAudio, luts: LUTS,
    }),
  );
}
// BASE の audio.duck の出力(speech [1, 2.5] と [4, 5]、BED 12 秒)から転記した duck.points
const DUCK_POINTS = [
  [0, 1], [1, 1], [1.01, 0.9678245120103927], [1.02, 0.882998225492337], [1.03, 0.7630714066219825], [1.04, 0.6255943215754785],
  [1.05, 0.48811723652897465], [1.06, 0.36819041765862026], [1.07, 0.2833641311405649], [1.08, 0.251188643150958], [2.5, 0.251188643150958],
  [2.53125, 0.28336413114056525], [2.5625, 0.3681904176586208], [2.59375, 0.4881172365289752], [2.625, 0.625594321575479],
  [2.65625, 0.7630714066219828], [2.6875, 0.8829982254923372], [2.71875, 0.9678245120103928], [2.75, 1], [4, 1], [4.01, 0.967824512010394],
  [4.02, 0.8829982254923416], [4.03, 0.7630714066219795], [4.04, 0.6255943215754785], [4.05, 0.48811723652897754], [4.06, 0.36819041765862504],
  [4.07, 0.2833641311405636], [4.08, 0.251188643150958], [5, 0.251188643150958], [5.03125, 0.28336413114056525], [5.0625, 0.3681904176586208],
  [5.09375, 0.4881172365289752], [5.125, 0.625594321575479], [5.15625, 0.7630714066219828], [5.1875, 0.8829982254923372],
  [5.21875, 0.9678245120103928], [5.25, 1], [12, 1],
];
{
  const KEYS = [...OPACITY_KEYS, ...TRANSFORM_KEYS];
  const V1 = { chroma: CH, geom: GEOM, masks: [A], keyframes: KEYS };
  const v1Runs = [
    vseg("c1", TONE, 0, 0.5, 0, 4, 1, V1),
    vseg("c1", TONE, 0.5, 2, 0.5, 4, 1, { ...V1, look: LOOK }),
    vseg("c1", TONE, 2, 4, 2, 4, 1, V1),
    vseg("c2", FB, 4, 8, 0, 4, 1, { transitionIn: { type: "fade", durationSec: 0.5 }, masks: [B], freeze: { at: 5 } }),
    vseg("c3", FC, 8, 12, 0, 4, 1, { chroma: CH, transitionIn: { type: "slide-left", durationSec: 0.5 }, masks: [inverse(A)] }),
  ];
  const v2Runs = [
    vseg("d1", FD, 0, 0.5, 0, 4, 1, { blend: "overlay", masks: [W1] }),
    vseg("d1", FD, 0.5, 2, 0.5, 4, 1, { blend: "overlay", masks: [W1], look: LOOK }),
    vseg("d1", FD, 2, 4, 2, 4, 1, { blend: "overlay", masks: [W1] }),
  ];
  const project = baseProject({
    tracks: [
      vtrack("v1", [
        clip("c1", {
          chromaKey: CHROMA_ON, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true,
          keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
          audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1, masks: [editorMask()],
        }),
        clip("c2", { sourceUri: FB, timelineOffset: 4, transition: { type: "fade", duration: 0.5 }, freezeFrameAt: 1, masks: [editorMask({ shape: "ellipse" })] }),
        clip("c3", { sourceUri: FC, timelineOffset: 8, chromaKey: CHROMA_ON, transition: { type: "slide-left", duration: 0.5 }, masks: [editorMask({ inverted: true })] }),
      ]),
      vtrack("v2", [clip("d1", { sourceUri: FD, blendMode: "overlay", masks: [editorMask({ x: 10, y: 20, width: 30, height: 40, feather: 0 })] })]),
      track("bgm", "b1", [clip("b1", { sourceUri: "file:///bed.m4a", duration: 12, trimEnd: 12, autoDuck: true, autoDuckAmount: 50 })]),
    ],
    adjustmentLayers: [warmLayer("w", 0.5, 2)],
    stickers: [{ id: "s1", emoji: "😀", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 4 }],
  });
  addBuilt(
    "with_all_features",
    project,
    plan({
      requires: capabilities.slice(), durationSec: 12,
      videoLayers: [vlayer("v1", v1Runs), vlayer("v2", v2Runs)],
      audioLayers: [
        alayer("v1", [
          aseg(TONE, 0, 4, 0, 4, 1, { eq: VOICE, fade: { start: 0, end: 4, inSec: 1, outSec: 1 } }), aseg(FB, 4, 8, 0, 4), aseg(FC, 8, 12, 0, 4),
        ]),
        alayer("v2", [aseg(FD, 0, 4, 0, 4)]),
        alayer("b1", [aseg("file:///bed.m4a", 0, 12, 0, 12, 1, { duck: { points: DUCK_POINTS } })], "bgm"),
      ],
      stickers: [{ id: "s1", emoji: "😀", start: 0, end: 4, x: 960, y: 540, sizePx: 192, scale: 1, rotationDeg: 0 }],
      luts: LUTS,
    }),
    { duck: { speech: [{ start: 1, end: 2.5 }, { start: 4, end: 5 }] } },
  );
}
addBuilt("omit_fx_mask", soloProject({ masks: [editorMask()] }), soloPlan([]), { omit: ["fx.mask"] });
addBuilt(
  "omit_layer_multi",
  pipProject({ masks: [editorMask({ shape: "ellipse" })] }, { masks: [editorMask()] }),
  plan({ requires: ["fx.mask"], durationSec: 4, videoLayers: [vlayer("v1", [vseg("c1", TONE, 0, 4, 0, 4, 1, { masks: [DEFAULT_WIRE] })])], audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)])] }),
  { omit: ["layer.multi"] },
);

// ---------------------------------------------------------------------------------------------
// 自己検査(mask-v2.json)
// ---------------------------------------------------------------------------------------------

assert.deepEqual([...vectorCapabilities].sort(), vectorCapabilities, "capabilities は昇順");
assert.equal(vectorCapabilities.length, 19);
assert.equal(vectorCapabilities[5], "fx.chroma");
assert.equal(vectorCapabilities[6], "fx.mask");
assert.equal(vectorCapabilities[8], "geom.crop");
for (const [name, list] of Object.entries({ uniforms, coverage, combined, raster, pixels, chained, normalize, built })) {
  const ids = list.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length, `${name}: id の重複なし`);
}
{
  const planIds = [...valid, ...v1Ignored, ...invalid].map(({ id }) => id);
  assert.equal(new Set(planIds).size, planIds.length, "plan id の重複なし");
}
const REQUIRED_VALID = [
  "mask_min", "mask_ellipse", "mask_inverted", "mask_bounds_zero", "mask_bounds_max", "mask_overflow", "mask_fractional", "mask_negative_zero",
  "mask_exponent_forms", "mask_eight", "mask_two_segments_one_masked", "mask_overlay_layer", "mask_all_layers",
  "mask_with_chroma_blend_geom_keys_freeze", "mask_with_look", "mask_base_has_transition", "mask_dup_last_wins", "mask_inner_dup_last_wins",
  "mask_unicode_escape", "mask_key_order_any",
];
for (const id of REQUIRED_VALID) assert(valid.some((e) => e.id === id), `必須 valid ${id}`);
for (const entry of valid) {
  const body = JSON.parse(entry.json);
  assert.equal(body.version, 2, entry.id);
  assert.deepEqual(body.requires, derive(body.videoLayers.map((l) => l.segments)), `${entry.id} requires`);
  assert(body.requires.includes("fx.mask"), `${entry.id}: valid は fx.mask を使う`);
  assert(body.videoLayers.length <= MAX_LAYERS, entry.id);
  for (const layer of entry.expected) {
    for (const masks of layer) {
      if (masks === null) continue;
      assert(masks.length >= 1 && masks.length <= MAX_MASKS, entry.id);
      for (const m of masks) assert(SHAPES.includes(m.shape) && typeof m.inverted === "boolean", `${entry.id}: expected`);
    }
  }
}
assert.deepEqual(valid.find((e) => e.id === "mask_negative_zero").expected, [[[rect(0, 0, 0, 0, 0)]]]);
assert.deepEqual(valid.find((e) => e.id === "mask_exponent_forms").expected, [[[rect(25, 10, 50, 50, 5)]]]);
assert.deepEqual(valid.find((e) => e.id === "mask_inner_dup_last_wins").expected, [[[ellipse(10, 20, 30, 40, 5, true)]]]);
assert.deepEqual(valid.find((e) => e.id === "mask_dup_last_wins").expected, [[[W1]]]);
assert.deepEqual(valid.find((e) => e.id === "mask_unicode_escape").expected, [[[W1]]]);
assert.deepEqual(valid.find((e) => e.id === "mask_key_order_any").expected, [[[A]]]);
for (const id of ["v1_masks_ignored", "v1_masks_garbage_ignored"]) assert(v1Ignored.some((e) => e.id === id), `必須 v1Ignored ${id}`);
for (const e of v1Ignored) assert.equal(JSON.parse(e.json).version, 1, e.id);
for (const group of ["type", "count", "element", "shape", "range", "inverted", "placement", "requires", "dup", "version"]) {
  assert(invalid.some((e) => e.group === group), `invalid group ${group}`);
}
for (const e of invalid) JSON.parse(e.json);
for (const e of invalid.filter((x) => x.code === "E_PLAN_VERSION")) assert.equal(e.id, "v2_unknown_feature_beside_mask");
const REQUIRED_BUILT = [
  "base_rect_default", "ellipse_inverted", "custom_skipped", "clamped_values", "two_masks", "eight_masks", "overlay_masked",
  "chroma_blend_geom_mask_key_order", "ramp_pieces", "ramp_freeze_still", "freeze_plain", "look_split_runs", "with_all_features",
  "omit_fx_mask", "omit_layer_multi",
];
for (const id of REQUIRED_BUILT) assert(built.some((e) => e.id === id), `必須 built ${id}`);
for (const b of built) {
  const body = JSON.parse(b.json);
  let anyMasks = false;
  for (const layer of body.videoLayers) {
    for (const s of layer.segments) {
      const keys = Object.keys(s);
      if (!("masks" in s)) continue;
      anyMasks = true;
      const before = ["geom", "transitionIn", "blend", "chroma", "fit"].find((k) => keys.includes(k));
      assert.equal(keys.indexOf("masks"), keys.indexOf(before) + 1, `${b.id}: masks は ${before} の直後`);
    }
  }
  assert.equal(Boolean(body.requires?.includes("fx.mask")), anyMasks, `${b.id}: fx.mask ⇔ masks あり`);
  if (body.requires) assert.deepEqual([...body.requires].sort(), body.requires, `${b.id} requires は昇順`);
  for (const layer of body.audioLayers) for (const s of layer.segments) assert(!("masks" in s), `${b.id}: audio に masks なし`);
}

const minimums = { uniforms: 12, coverage: 900, combined: 60, raster: 8, pixels: 300, chained: 24, normalize: 40, built: 14 };
const maskFile = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-mask-spec.md sections 3 to 6 and 11, hand transcribed by scripts/gen-mask-vectors.mjs (node built-ins only, never lib/)",
  capabilities: vectorCapabilities,
  shapes: SHAPES,
  limits: { maxMasks: MAX_MASKS, featherMax: FEATHER_MAX },
  notes: {
    uniforms: "SPEC 4.2: cx, cy, hw, hh of the mask in picture units, feather = feather / 50, ellipse and inverted flags",
    coverage: "m(u, v) of SPEC 4.2 for one mask, inversion included; groups: grid ({0, 0.125, ..., 1}^2 per mask), exact (values exactly 0 or 1), ramp (inside the feather band), degenerate (zero area)",
    combined: "M(u, v) = product of the coverages (SPEC 4.3); an empty list gives 1",
    raster: "rect is [x, y, w, h] in canvas pixels, top-left origin (the rectangle the picture is placed in); alpha[j * w + i] = M((i + 0.5) / w, (j + 0.5) / h), row 0 on top; source is premultiplied bytes; gpu marks pixels away from hard edges",
    pixels: "backdrop and source are bytes (the three spec examples use exact non-integer codes); source is premultiplied. out = SPEC 4.4 over(mode, source/255 * M, backdrop/255, opacity); mode null is plain source-over; bytes = round(255*out)",
    chained: "chromaPixel is an id of chroma-v2.json pixels: src = (despilled/255*alpha, alpha) premultiplied, times M, then over(mode, src, backdrop/255, opacity)",
    normalize: "input is the raw clip.masks; expected is the wire array or null (undefined)",
    plans: "valid[].expected[layer][segment] is the segment's masks or null; v1Ignored plans parse with every masks null; invalid[].code is the expected error code",
    built: "project, settings and options are the inputs of buildRenderPlan; json is JSON.stringify of the expected plan",
  },
  uniforms,
  coverage,
  combined,
  raster,
  pixels,
  chained,
  normalize,
  plans: { valid, v1Ignored, invalid },
  built,
};
for (const [name, count] of Object.entries(minimums)) assert(maskFile[name].length >= count, `${name} has ${maskFile[name].length} < ${count}`);
assert(valid.length >= 18 && v1Ignored.length >= 2 && invalid.length >= 70, "plan counts");

// ---------------------------------------------------------------------------------------------
// DV ベクタ(§12.2)
// ---------------------------------------------------------------------------------------------

const FRAME_W = 1280;
const FRAME_H = 720;
/** mask-quad.mp4 の 4 象限(左上・右上・左下・右下) */
const QUAD = { TL: [200, 60, 120], TR: [60, 180, 220], BL: [215, 215, 215], BR: [40, 40, 40] };
const BASE_COLOR = [64, 96, 160];
const TOL = { bg: 4, parity: 6, ramp: 10, png: 3, hold: 12, stackExtra: 6, abs: 28 };
const tolerances = {
  plain: { picture: TOL.parity, backdrop: TOL.bg, ramp: TOL.ramp },
  hold: { picture: TOL.hold, backdrop: TOL.hold, ramp: TOL.hold },
  stack: { picture: TOL.parity + TOL.stackExtra, backdrop: TOL.bg + TOL.stackExtra, ramp: TOL.ramp + TOL.stackExtra },
};

/** geom の規範: crop → flip → contain。戻り値は出力画素空間の R = [X, Y, W, H](左上原点) */
function containRect(cropL, cropT, cropR, cropB, outW, outH) {
  const snap = (v) => Math.round(v * 1e9) / 1e9;
  const cw = snap(FRAME_W * (1 - cropR)) - snap(cropL * FRAME_W);
  const ch = snap(FRAME_H * (1 - cropB)) - snap(cropT * FRAME_H);
  let w;
  let h;
  if (outW / cw <= outH / ch) {
    w = outW;
    h = (ch * outW) / cw;
  } else {
    h = outH;
    w = (cw * outH) / ch;
  }
  return [(outW - w) / 2, (outH - h) / 2, w, h];
}
assert.deepEqual(containRect(0, 0, 0, 0, 1280, 720), [0, 0, 1280, 720]);
assert.deepEqual(containRect(0.25, 0, 0, 0, 1280, 720), [160, 0, 960, 720]);
assert.deepEqual(containRect(0, 0, 0, 0, 1080, 1080), [0, 236.25, 1080, 607.5]);

/** key.transform の写像(transform-v2 と同じ)。出力画素 → 変換前の R 上の点。scale ≤ 0 は null */
function inverseTransform(t, outW, outH, x, y) {
  if (!t) return [x, y];
  if (!(t.scale > 0)) return null;
  const quadrants = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] };
  const [cos, sin] = quadrants[((t.rotation % 360) + 360) % 360] ?? [Math.cos((t.rotation * Math.PI) / 180), Math.sin((t.rotation * Math.PI) / 180)];
  const cx = outW / 2;
  const cy = outH / 2;
  const ux = x - cx - t.x * outW;
  const uy = y - cy - t.y * outH;
  return [cx + (cos * ux + sin * uy) / t.scale, cy + (cos * uy - sin * ux) / t.scale];
}
{
  const [x, y] = inverseTransform({ x: 0.25, y: -0.5, scale: 0.5, rotation: 90 }, 1280, 720, 970, 20);
  near(x, 680, 1e-9, "transform-v2 の点 x");
  near(y, 340, 1e-9, "transform-v2 の点 y");
}
/** 層の出力画素 (x, y) における (u, v)。ピクチャの外なら null */
function layerUv(layer, outW, outH, x, y) {
  const q = inverseTransform(layer.transform, outW, outH, x, y);
  if (!q) return null;
  const [rx, ry, rw, rh] = layer.rect;
  if (!(q[0] >= rx && q[0] < rx + rw && q[1] >= ry && q[1] < ry + rh)) return null;
  return [(q[0] - rx) / rw, (q[1] - ry) / rh];
}
/** 層の公称 M(ピクチャの外は 0。マスク無しの層は 1) */
function layerM(layer, outW, outH, x, y) {
  const uv = layerUv(layer, outW, outH, x, y);
  if (!uv) return 0;
  return layer.masks ? alphaRef(layer.masks, uv[0], uv[1]) : 1;
}
/** 層の (u, v) が写るフィクスチャ上の画素位置 */
function sourceAt(layer, uv) {
  const crop = layer.crop ?? { l: 0, t: 0, r: 0, b: 0 };
  const u = layer.flipH ? 1 - uv[0] : uv[0];
  return [(crop.l + u * (1 - crop.l - crop.r)) * FRAME_W, (crop.t + uv[1] * (1 - crop.t - crop.b)) * FRAME_H];
}

const blockPixels = ([x, y]) => {
  const list = [];
  for (let dy = -2; dy < 2; dy++) for (let dx = -2; dx < 2; dx++) list.push([x + dx + 0.5, y + dy + 0.5]);
  return list;
};
const CONTROL_EDGES = { control_quad: [[640], [360]], control_quad_look: [[640], [360]], control_chroma: [[320, 640, 960], [360]], control_base: [[], []] };

/**
 * プローブの選定条件(§12.2)を確かめ、公称 M(層ごと。マスクの無い層は null)を返す。
 * 条件: 出力の 4×4 ブロックの全画素が kind に合う / 硬い境界・象限の境界・ピクチャの矩形の辺から 8 画素以上離れる。
 */
function probe(scene, size, id, kind, at, extra = {}) {
  const [outW, outH] = size;
  assert(Number.isInteger(at[0]) && Number.isInteger(at[1]) && at[0] >= 2 && at[1] >= 2 && at[0] <= outW - 2 && at[1] <= outH - 2, `${id}: at`);
  const label = `${scene.label} ${id} (${at})`;
  const layers = scene.layers;
  const masked = layers.filter((l) => l.masks);
  const values = masked.map((l) => blockPixels(at).map(([x, y]) => layerM(l, outW, outH, x, y)));
  const flat = values.flat();
  if (kind === "backdrop") {
    if (!extra.keyAlpha && extra.keyAlpha !== 0) assert(flat.every((m) => m === 0), `${label}: backdrop は M = 0`);
  } else if (kind === "picture") {
    const floor = scene.softPicture ? 1 - 1 / 255 : 1; // softPicture: 中心だけが M = 1 のマスク(MK-DV-04)
    for (const list of values) assert(list.every((m) => m === 0) || list.every((m) => m >= floor), `${label}: picture の M は 0 か 1(${list})`);
    if (masked.length) assert(values.some((list) => list.every((m) => m >= floor)), `${label}: picture は M = 1 の層を持つ`);
  } else {
    assert.equal(kind, "ramp", label);
    for (const list of values) assert(Math.max(...list) - Math.min(...list) <= 0.08, `${label}: ramp の M の幅(${list})`);
    assert(flat.some((m) => m > 0 && m < 1), `${label}: ramp は中間の M を持つ`);
  }
  // 8 画素以上の余白
  for (const [dx, dy] of [[-8, 0], [8, 0], [0, -8], [0, 8], [-8, -8], [8, 8], [-8, 8], [8, -8]]) {
    const x = at[0] + dx;
    const y = at[1] + dy;
    for (const l of layers) {
      const here = layerUv(l, outW, outH, at[0], at[1]);
      const there = layerUv(l, outW, outH, x, y);
      const onCanvas = x >= 0 && x <= outW && y >= 0 && y <= outH;
      if (onCanvas) assert.equal(there === null, here === null, `${label}: ピクチャの矩形の辺から 8 画素未満`);
      if (!here || !there) continue;
      for (const m of l.masks ?? []) {
        if (m.feather === 0) assert.equal(coverageRef(m, there[0], there[1]), coverageRef(m, here[0], here[1]), `${label}: 硬い境界から 8 画素未満`);
      }
      // 象限の境界(色が見える層だけ)
      if (layerM(l, outW, outH, at[0], at[1]) === 0) continue;
      const [ex, ey] = CONTROL_EDGES[l.control];
      const from = sourceAt(l, here);
      const to = sourceAt(l, there);
      for (const edge of ex) assert((from[0] - edge) * (to[0] - edge) > 0, `${label}: 象限の縦の境界 x=${edge} から 8 画素未満`);
      for (const edge of ey) assert((from[1] - edge) * (to[1] - edge) > 0, `${label}: 象限の横の境界 y=${edge} から 8 画素未満`);
    }
  }
  return { id, kind, at, m: layers.map((l) => (l.masks ? layerM(l, outW, outH, at[0], at[1]) : null)), ...extra };
}

const layerOf = (control, o = {}) => ({ control, rect: [0, 0, FRAME_W, FRAME_H], masks: null, opacity: 1, blend: null, ...o });
const sceneOf = (layers, o = {}) => ({ layers, background: [0, 0, 0], ...o });
/** points: [kind, x, y, extra?][] */
function probesCheck({ label, frames, size = [FRAME_W, FRAME_H], scene, points, tol = "plain" }) {
  const named = { ...scene, label };
  const counts = {};
  const probes = points.map(([kind, x, y, extra]) => {
    counts[kind] = (counts[kind] ?? 0) + 1;
    return probe(named, size, `${kind}${counts[kind]}`, kind, [x, y], extra);
  });
  const { softPicture, ...stored } = scene;
  return { type: "probes", label, frames, scene: stored, ...(softPicture ? { softPicture: true } : {}), tol: tolerances[tol], probes };
}
/** fade / wipe の 2 枚のシーンを t で混ぜる */
function mixCheck({ label, frames, t, a, b, points, tol = "hold" }) {
  const size = [FRAME_W, FRAME_H];
  const probes = points.map(([kind, x, y], i) => {
    const pa = probe({ ...a, label }, size, `${kind}${i + 1}`, kind, [x, y]);
    const pb = probe({ ...b, label }, size, `${kind}${i + 1}`, "picture", [x, y]);
    return { id: pa.id, kind, at: pa.at, m: pa.m, mb: pb.m };
  });
  return { type: "mixProbes", label, frames, t, scene: a, sceneB: b, tol: tolerances[tol], probes };
}

const uri = (name) => `file://{DIR}/${name}`;
const QUAD_URI = uri("mask-quad.mp4");
const BASE_URI = uri("mask-base.mp4");
const CHROMA_URI = uri("chroma.mp4");
function dvPlan({ layers, durationSec = 3, luts, width = FRAME_W, height = FRAME_H, background = [0, 0, 0, 1] }) {
  const derived = derive(layers);
  const body = {
    version: derived.length > 0 ? 2 : 1,
    ...(derived.length > 0 ? { requires: derived } : {}),
    output: {
      width, height, fps: 30, videoCodec: "h264", videoBitrate: width >= 3840 ? 20000000 : width >= 1920 ? 8000000 : 4000000, audioBitrate: 128000,
      audioSampleRate: 48000, audioChannels: 2, durationSec, background,
    },
    videoLayers: layers.map((segments, index) => ({ id: index === 0 ? "video" : `overlay${index}`, segments })),
    audioLayers: [],
    texts: [],
  };
  if (luts) body.luts = luts;
  return body;
}
let dvSeq = 0;
const dseg = (source, extra = {}, start = 0, end = 3) => ({
  clipId: `s${++dvSeq}`, uri: source, start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const quadSeg = (extra = {}, start = 0, end = 3) => dseg(QUAD_URI, extra, start, end);
const baseSeg = (extra = {}, start = 0, end = 3) => dseg(BASE_URI, extra, start, end);
const key = (prop, v) => ({ prop, t: 0, v, ease: "linear" });

const dvCases = [];
function addCase(entry) {
  assert(!dvCases.some((c) => c.id === entry.id || c.name === entry.name), `DV case 重複 ${entry.id}`);
  dvCases.push(entry);
}
const F15 = [15, 60];
const quadCells = () => [[320, 180, QUAD.TL], [960, 180, QUAD.TR], [320, 540, QUAD.BL], [960, 540, QUAD.BR]].map(([x, y, rgb]) => ({ at: [x, y], rgb }));
const cellsCheck = (cells) => ({ type: "cells", frames: F15, cells, tol: "abs" });

addCase({
  id: "MK-DV-00a", name: "control_quad", fixtures: ["mask-quad.mp4"],
  note: "v1 single layer: mask-quad.mp4, no mask. Its four quadrants are the measured colours behind every `control_quad` layer.",
  checks: [cellsCheck(quadCells())], plan: dvPlan({ layers: [[quadSeg()]] }),
});
addCase({
  id: "MK-DV-00b", name: "control_base", fixtures: ["mask-base.mp4"],
  note: "v1 single layer: mask-base.mp4, no mask.",
  checks: [cellsCheck([[320, 180], [960, 540]].map((at) => ({ at, rgb: BASE_COLOR })))], plan: dvPlan({ layers: [[baseSeg()]] }),
});
addCase({
  id: "MK-DV-00c", name: "control_quad_look", fixtures: ["mask-quad.mp4"],
  note: "v2 single layer: mask-quad.mp4 with the look WARM40 (look-v2.json blob), no mask.",
  checks: [cellsCheck(quadCells())], plan: dvPlan({ layers: [[quadSeg({ look: LOOK })]], luts: LUTS }),
});
const CHROMA_CELLS = { G: [0, 255, 0], W: [255, 255, 255], D: [40, 40, 40], S: [224, 172, 140] };
addCase({
  id: "MK-DV-00d", name: "control_chroma", fixtures: ["chroma.mp4"],
  note: "v1 single layer: the dv-chroma fixture chroma.mp4 without key and without mask.",
  checks: [cellsCheck(Object.values(CHROMA_CELLS).map((rgb, i) => ({ at: [160 + 320 * i, 180], rgb })))], plan: dvPlan({ layers: [[dseg(CHROMA_URI)]] }),
});

// 矩形 10 / 20 / 50 / 40(x 128..768, y 144..432)
const RECT_HARD = rect(10, 20, 50, 40, 0);
const HARD_IN = [["picture", 320, 250], ["picture", 700, 250], ["picture", 320, 400], ["picture", 700, 400]];
const HARD_OUT = [["backdrop", 64, 250], ["backdrop", 900, 250], ["backdrop", 320, 72], ["backdrop", 320, 500], ["backdrop", 1100, 600]];
const HARD_POINTS = [...HARD_IN, ...HARD_OUT];
/** 単一層 mask-quad のケース */
function quadCase(id, name, masks, points, { note, frames = F15, segment = {}, plan: planOptions = {}, layer = {}, scene = {}, tol, size } = {}) {
  addCase({
    id, name, fixtures: ["mask-quad.mp4"], note, ...(size ? { size } : {}),
    checks: [probesCheck({ label: name, frames, size: size ?? [FRAME_W, FRAME_H], scene: sceneOf([layerOf("control_quad", { masks, ...layer })], scene), points, tol })],
    plan: dvPlan({ layers: [[quadSeg({ ...segment, masks })]], ...planOptions }),
  });
}

quadCase("MK-DV-01", "rect_hard", [RECT_HARD], HARD_POINTS, { note: "Rectangle 10/20/50/40, feather 0. Asymmetric on both axes." });
quadCase("MK-DV-02", "ellipse_hard", [ellipse(20, 10, 60, 80, 0)], [
  ["picture", 540, 260], ["picture", 740, 260], ["picture", 540, 460], ["picture", 740, 460],
  ["backdrop", 272, 88], ["backdrop", 1008, 88], ["backdrop", 272, 632], ["backdrop", 1008, 632],
], { note: "Ellipse 20/10/60/80, feather 0. The corners of its bounding box are outside the ellipse." });

// 矩形 25 / 25 / 50 / 50 feather 25(f = 0.5。帯は d ∈ (0.5, 1))
const RECT_FEATHER = rect(25, 25, 50, 50, 25);
const FEATHER_POINTS = [
  ["picture", 560, 300], ["picture", 720, 300], ["picture", 560, 420], ["picture", 720, 420],
  ["backdrop", 972, 300], ["backdrop", 308, 300], ["backdrop", 480, 168], ["backdrop", 480, 552],
  ["ramp", 920, 300], ["ramp", 880, 300], ["ramp", 840, 300], ["ramp", 400, 300],
];
quadCase("MK-DV-03", "rect_feather", [RECT_FEATHER], FEATHER_POINTS, { note: "Rectangle 25/25/50/50, feather 25. The band lies inside the boundary only." });
quadCase("MK-DV-04", "ellipse_feather_max", [ellipse(0, 0, 100, 100, 50)], [
  ["picture", 631, 351], ["picture", 649, 369],
  ["backdrop", 20, 20], ["backdrop", 1260, 700], ["backdrop", 20, 700], ["backdrop", 1260, 20],
  ["ramp", 832, 300], ["ramp", 960, 300], ["ramp", 1072, 300], ["ramp", 320, 300],
], {
  note: "Ellipse 0/0/100/100, feather 50: M is 1 only at the exact centre, and the quadrant edges of the fixture cross there, so the two probes 9 px off the centre (M >= 1 - 1/255 on every pixel) are judged as picture.",
  scene: { softPicture: true },
});
quadCase("MK-DV-05", "rect_inverted", [inverse(A)], [
  ["backdrop", 560, 300], ["backdrop", 720, 420],
  ["picture", 972, 300], ["picture", 308, 300], ["picture", 480, 168],
  ["ramp", 944, 300], ["ramp", 928, 300], ["ramp", 912, 300],
], { note: "Inverted default mask: the centre shows the background, the outside shows the picture." });
quadCase("MK-DV-06", "two_masks", [A, B50INV], [
  ["picture", 880, 225], ["picture", 400, 225], ["picture", 880, 495], ["picture", 400, 495],
  ["backdrop", 972, 300], ["backdrop", 308, 300], ["backdrop", 480, 168],
  ["ramp", 944, 348], ["ramp", 928, 348], ["ramp", 848, 348], ["ramp", 766, 348],
], { note: "A x (B with feather 50, inverted). (766, 348) is M ~ 0.352 and (928, 348) is M ~ 0.486." });
const DV_EIGHT = [
  rect(5, 5, 90, 90, 0), ellipse(0, 0, 100, 100, 0), rect(10, 20, 15, 20, 0, true), ellipse(70, 15, 15, 20, 0, true),
  rect(15, 65, 15, 15, 0, true), rect(10, 10, 80, 80, 0), rect(70, 65, 10, 10, 0, true), inverse(A),
];
quadCase("MK-DV-07", "eight_masks", DV_EIGHT, [
  ["picture", 200, 320], ["picture", 1080, 320], ["picture", 600, 108], ["picture", 700, 612],
  ["backdrop", 224, 216], ["backdrop", 992, 180], ["backdrop", 288, 522], ["backdrop", 960, 504], ["backdrop", 560, 300], ["backdrop", 20, 20],
  ["ramp", 944, 300], ["ramp", 928, 300], ["ramp", 912, 300],
], { note: "Eight masks (seven holes and clips with hard edges plus the inverted default mask)." });
quadCase("MK-DV-08", "zero_area", [rect(30, 30, 0, 40, 0)], [
  ["backdrop", 384, 250], ["backdrop", 200, 200], ["backdrop", 960, 180], ["backdrop", 960, 540], ["backdrop", 320, 540],
], { note: "A zero-width rectangle covers nothing." });
quadCase("MK-DV-09", "bg_color", [RECT_HARD], HARD_POINTS, {
  note: "rect_hard over background (0.2, 0.4, 0.6): the outside is (51, 102, 153).",
  plan: { background: [0.2, 0.4, 0.6, 1] }, scene: { background: [51, 102, 153] },
});
quadCase("MK-DV-10", "flip", [HARD], [
  ["picture", 320, 200], ["picture", 320, 400],
  ["backdrop", 960, 200], ["backdrop", 320, 600], ["backdrop", 960, 400],
], {
  note: "flipH + rectangle 10/20/30/40: the mask stays on the left of the screen, the picture inside it is mirrored.",
  segment: { geom: { flipH: true } }, layer: { flipH: true },
});
quadCase("MK-DV-11", "crop", [rect(0, 0, 50, 100, 0)], [
  ["picture", 300, 180], ["picture", 560, 180], ["picture", 300, 540],
  ["backdrop", 900, 180], ["backdrop", 80, 360], ["backdrop", 900, 540],
], {
  note: "crop l = 0.25 + rectangle 0/0/50/100: the left half of the picture that remains after the crop.",
  segment: { geom: { crop: { t: 0, r: 0, b: 0, l: 0.25 } } }, layer: { rect: containRect(0.25, 0, 0, 0, FRAME_W, FRAME_H), crop: { l: 0.25, t: 0, r: 0, b: 0 } },
});
quadCase("MK-DV-12", "letterbox", [rect(0, 0, 50, 50, 0)], [
  ["picture", 270, 388], ["picture", 405, 460],
  ["backdrop", 810, 388], ["backdrop", 270, 700], ["backdrop", 270, 100], ["backdrop", 810, 700],
], {
  note: "1080x1080 output: the mask is placed on the 1080x607.5 picture, the padding is background.",
  size: [1080, 1080], plan: { width: 1080, height: 1080 }, layer: { rect: containRect(0, 0, 0, 0, 1080, 1080) },
});
const MOVE = { x: 0.2, y: 0, scale: 0.5, rotation: 0 };
quadCase("MK-DV-13", "transform_move_scale", [rect(0, 0, 50, 100, 0)], [
  ["picture", 700, 270], ["picture", 700, 450],
  ["backdrop", 1050, 270], ["backdrop", 1050, 450], ["backdrop", 300, 360], ["backdrop", 700, 100],
], {
  note: "fixed x = +0.2 and scale 0.5 + rectangle 0/0/50/100: the left half of the shrunk, moved picture.",
  segment: { keyframes: [key("x", 0.2), key("scale", 0.5)] }, layer: { transform: MOVE },
});
quadCase("MK-DV-14", "transform_rotate", [rect(0, 0, 50, 100, 0)], [
  ["picture", 820, 180], ["picture", 460, 180],
  ["backdrop", 820, 540], ["backdrop", 460, 540], ["backdrop", 100, 180], ["backdrop", 1180, 180],
], {
  note: "fixed rotation 90 + rectangle 0/0/50/100: the mask turns with the picture, so the kept half is on top.",
  segment: { keyframes: [key("rotation", 90)] }, layer: { transform: { x: 0, y: 0, scale: 1, rotation: 90 } },
});
quadCase("MK-DV-15", "opacity", [RECT_HARD], HARD_POINTS, {
  note: "rect_hard with fixed opacity 0.5: inside is 0.5*control + 0.5*background.",
  segment: { keyframes: [key("opacity", 0.5)] }, layer: { opacity: 0.5 },
});

// クロマ(MK-DV-16 の事前 assert。chroma SPEC §4.1〜§4.3 の α だけ。chroma-v2.json の green_default で検算する)
function chromaAlpha(rgb255, setting) {
  const ycbcr = (r, g, b) => {
    const y = g + 0.299 * (r - g) + 0.114 * (b - g);
    return [y, (b - y) / 1.772, (r - y) / 1.402];
  };
  const [kr, kg, kb] = setting.color.map((v) => v / 255);
  const [keyY, keyCb, keyCr] = ycbcr(kr, kg, kb);
  const chroma = Math.sqrt(keyCb * keyCb + keyCr * keyCr);
  const achromaticWeight = clamp01((0.08 - chroma) / (0.08 - 1 / 255));
  const lumaWeight = clamp01((0.35 - chroma) / (0.35 - 0.15));
  const neutralGain = 1 + (Math.max(0.5 / Math.max(chroma, 1e-6), 1) - 1) * (1 - lumaWeight);
  const chromaScale = (1 + 1.5 * achromaticWeight) * neutralGain;
  const similarity = setting.similarity / 100;
  const smoothness = setting.smoothness / 100;
  const [r, g, b] = rgb255.map((v) => v / 255);
  const [y, cb, cr] = ycbcr(r, g, b);
  const delta = y - keyY;
  const side = Math.max(delta < 0 ? keyY : 1 - keyY, 0.05);
  const gain = Math.min(2.5, achromaticWeight + (1 - achromaticWeight) / side);
  const L = delta * gain * lumaWeight;
  const d = clamp01(Math.sqrt(((cb - keyCb) * chromaScale) ** 2 + ((cr - keyCr) * chromaScale) ** 2 + L ** 2));
  if (d <= similarity) return 0;
  if (smoothness === 0) return 1;
  return smooth(clamp01((d - similarity) / smoothness));
}
{
  const setting = chromaVectors.keys.find((k) => k.id === "green_default").chroma;
  for (const pixel of chromaVectors.pixels.filter((p) => p.key === "green_default")) {
    near(chromaAlpha(pixel.rgb, setting), pixel.alpha, 1e-9, `chroma α の検算 ${pixel.id}`);
  }
}
const DV_CHROMA = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 0 };
assert.equal(chromaAlpha(CHROMA_CELLS.W, DV_CHROMA), 1, "MK-DV-16: W の α は 1");
assert.equal(chromaAlpha(CHROMA_CELLS.G, DV_CHROMA), 0, "MK-DV-16: G の α は 0");
{
  const masks = [rect(0, 0, 50, 100, 0)];
  addCase({
    id: "MK-DV-16", name: "chroma_mask", fixtures: ["chroma.mp4"], key: DV_CHROMA,
    note: "chroma.mp4 keyed #00FF00 35/15/0 + rectangle 0/0/50/100: the G cell inside the mask is background (alpha 0), W inside is control_chroma, every cell outside the mask is background. probes[].keyAlpha is the key alpha asserted by the generator.",
    checks: [probesCheck({
      label: "chroma_mask", frames: F15, scene: sceneOf([layerOf("control_chroma", { masks })]),
      points: [
        ["backdrop", 160, 180, { keyAlpha: 0 }], ["backdrop", 160, 90, { keyAlpha: 0 }],
        ["picture", 480, 180, { keyAlpha: 1 }], ["picture", 480, 90, { keyAlpha: 1 }],
        ["backdrop", 800, 180], ["backdrop", 1120, 180], ["backdrop", 800, 540], ["backdrop", 1120, 540],
      ],
    })],
    plan: dvPlan({ layers: [[dseg(CHROMA_URI, { chroma: DV_CHROMA, masks })]] }),
  });
}
addCase({
  id: "MK-DV-17", name: "look_mask", fixtures: ["mask-quad.mp4"],
  note: "look WARM40 + rect_hard: inside is control_quad_look, outside is background (the look does not change the mask shape).",
  checks: [probesCheck({ label: "look_mask", frames: F15, scene: sceneOf([layerOf("control_quad_look", { masks: [RECT_HARD] })]), points: HARD_POINTS })],
  plan: dvPlan({ layers: [[quadSeg({ masks: [RECT_HARD], look: LOOK })]], luts: LUTS }),
});
const overBase = (o = {}) => sceneOf([layerOf("control_base"), layerOf("control_quad", { masks: [RECT_FEATHER], ...o })]);
addCase({
  id: "MK-DV-18", name: "overlay_mask", fixtures: ["mask-base.mp4", "mask-quad.mp4"],
  note: "Layer 0 = base, layer 1 = quad with rect_feather: outside is control_base, the ramp mixes.",
  checks: [probesCheck({ label: "overlay_mask", frames: F15, scene: overBase(), points: FEATHER_POINTS })],
  plan: dvPlan({ layers: [[baseSeg()], [quadSeg({ masks: [RECT_FEATHER] })]] }),
});
addCase({
  id: "MK-DV-19", name: "overlay_blend_mask", fixtures: ["mask-base.mp4", "mask-quad.mp4"],
  note: "Same with multiply on layer 1: inside multiply(base, quad), outside control_base, ramp (1 - M) base + M multiply(base, quad).",
  checks: [probesCheck({ label: "overlay_blend_mask", frames: F15, scene: overBase({ blend: "multiply" }), points: FEATHER_POINTS })],
  plan: dvPlan({ layers: [[baseSeg()], [quadSeg({ blend: "multiply", masks: [RECT_FEATHER] })]] }),
});
addCase({
  id: "MK-DV-20", name: "base_mask_under_overlay", fixtures: ["mask-base.mp4", "mask-quad.mp4"],
  note: "Layer 0 = quad with rect_hard, layer 1 = base at opacity 0.5: inside 0.5 quad + 0.5 base, outside 0.5 background + 0.5 base.",
  checks: [probesCheck({
    label: "base_mask_under_overlay", frames: F15, tol: "stack",
    scene: sceneOf([layerOf("control_quad", { masks: [RECT_HARD] }), layerOf("control_base", { opacity: 0.5 })]), points: HARD_POINTS,
  })],
  plan: dvPlan({ layers: [[quadSeg({ masks: [RECT_HARD] })], [baseSeg({ keyframes: [key("opacity", 0.5)] })]] }),
});
{
  const left = rect(0, 0, 50, 100, 0);
  const dot = ellipse(25, 25, 50, 50, 0);
  addCase({
    id: "MK-DV-21", name: "both_layers_masked", fixtures: ["mask-base.mp4", "mask-quad.mp4"],
    note: "Layer 0 = quad with rectangle 0/0/50/100, layer 1 = base with ellipse 25/25/50/50: inside the ellipse / left half / elsewhere.",
    checks: [probesCheck({
      label: "both_layers_masked", frames: F15,
      scene: sceneOf([layerOf("control_quad", { masks: [left] }), layerOf("control_base", { masks: [dot] })]),
      points: [
        ["picture", 560, 300], ["picture", 720, 300],
        ["picture", 100, 180], ["picture", 100, 540], ["picture", 200, 320],
        ["backdrop", 1100, 180], ["backdrop", 1100, 540], ["backdrop", 800, 100],
      ],
    })],
    plan: dvPlan({ layers: [[quadSeg({ masks: [left] })], [baseSeg({ masks: [dot] })]] }),
  });
}
{
  const size = [1920, 1080];
  const full = [0, 0, 1920, 1080];
  const q = [rect(5, 5, 40, 40, 0), rect(55, 5, 40, 40, 0), rect(5, 55, 40, 40, 0), rect(55, 55, 40, 40, 0)];
  addCase({
    id: "MK-DV-22", name: "four_layers", fixtures: ["mask-base.mp4", "mask-quad.mp4"], size,
    note: "1080p, four layers, each masked to its own quadrant: quad, base, quad (screen), base. Background (51, 102, 153) makes screen visible. Android uses a 2x2 atlas. Evaluate layer by layer.",
    checks: [probesCheck({
      label: "four_layers", frames: F15, size, tol: "stack",
      scene: sceneOf([
        layerOf("control_quad", { rect: full, masks: [q[0]] }), layerOf("control_base", { rect: full, masks: [q[1]] }),
        layerOf("control_quad", { rect: full, masks: [q[2]], blend: "screen" }), layerOf("control_base", { rect: full, masks: [q[3]] }),
      ], { background: [51, 102, 153] }),
      points: [
        ["picture", 480, 270], ["picture", 1440, 270], ["picture", 480, 810], ["picture", 1440, 810],
        ["backdrop", 40, 40], ["backdrop", 1880, 1040], ["backdrop", 940, 520],
      ],
    })],
    plan: dvPlan({
      layers: [[quadSeg({ masks: [q[0]] })], [baseSeg({ masks: [q[1]] })], [quadSeg({ blend: "screen", masks: [q[2]] })], [baseSeg({ masks: [q[3]] })]],
      width: 1920, height: 1080, background: [0.2, 0.4, 0.6, 1],
    }),
  });
}
const priorA = sceneOf([layerOf("control_quad", { masks: [RECT_HARD] })]);
const priorB = sceneOf([layerOf("control_base")]);
const PRIOR_POINTS = [["picture", 320, 250], ["picture", 700, 400], ["backdrop", 64, 250], ["backdrop", 900, 250], ["backdrop", 320, 500]];
addCase({
  id: "MK-DV-23", name: "fade_prior", fixtures: ["mask-quad.mp4", "mask-base.mp4"],
  note: "A (quad, rect_hard) [0, 1.5) then B (base) [1.5, 3) with a 1.0 s fade. p = 0.5 is f60: inside 0.5 quad + 0.5 base, outside 0.5 background + 0.5 base.",
  checks: [mixCheck({ label: "fade_prior", frames: [60], t: 0.5, a: priorA, b: priorB, points: PRIOR_POINTS })],
  plan: dvPlan({ layers: [[quadSeg({ masks: [RECT_HARD] }, 0, 1.5), baseSeg({ transitionIn: { type: "fade", durationSec: 1 } }, 1.5, 3)]] }),
});
addCase({
  id: "MK-DV-24", name: "motion_prior", fixtures: ["mask-quad.mp4", "mask-base.mp4"],
  note: "Same layout with a 1.0 s wipe-left. At p = 0 (f45) the frame is the masked prior picture: inside quad, outside background.",
  checks: [probesCheck({ label: "motion_prior", frames: [45], tol: "hold", scene: priorA, points: PRIOR_POINTS })],
  plan: dvPlan({ layers: [[quadSeg({ masks: [RECT_HARD] }, 0, 1.5), baseSeg({ transitionIn: { type: "wipe-left", durationSec: 1 } }, 1.5, 3)]] }),
});
quadCase("MK-DV-25", "freeze", [RECT_HARD], HARD_POINTS, {
  note: "rect_hard frozen at source second 1.0: f15 (playing), f60 and f85 (held) share the expectation.",
  segment: { freeze: { at: 1 } }, frames: [15, 60, 85], tol: "hold",
});
addCase({
  id: "MK-DV-26", name: "eof_hold", fixtures: ["mask-quad.mp4"],
  note: "Segment [0, 4) over a 3 s source with rect_hard: f105 is the held last frame and has the same expectation.",
  checks: [probesCheck({ label: "eof_hold", frames: [105], tol: "hold", scene: sceneOf([layerOf("control_quad", { masks: [RECT_HARD] })]), points: HARD_POINTS })],
  plan: dvPlan({ layers: [[quadSeg({ masks: [RECT_HARD] }, 0, 4)]], durationSec: 4 }),
});
addCase({
  id: "MK-DV-27", name: "mixed_segments", fixtures: ["mask-quad.mp4"],
  note: "Segment 1 has rect_hard, segment 2 has no mask: f15 as rect_hard, f60 every probe equals control_quad (nothing carried over).",
  checks: [
    probesCheck({ label: "mixed_segments masked", frames: [15], scene: sceneOf([layerOf("control_quad", { masks: [RECT_HARD] })]), points: HARD_POINTS }),
    probesCheck({
      label: "mixed_segments plain", frames: [60], scene: sceneOf([layerOf("control_quad")]),
      points: [["picture", 64, 250], ["picture", 900, 250], ["picture", 320, 72], ["picture", 320, 500], ["picture", 1100, 600], ["picture", 320, 250]],
    }),
  ],
  plan: dvPlan({ layers: [[quadSeg({ masks: [RECT_HARD] }, 0, 1.5), quadSeg({}, 1.5, 3)]] }),
});

// ---- build cases ----
const dvClip = (id, source, o = {}) => clip(id, { sourceUri: source, duration: 3, trimEnd: 3, ...o });
const dvProject = (tracks) => baseProject({ videoUri: tracks[0].clips[0].sourceUri, tracks });
const A_POINTS = [
  ["picture", 560, 300], ["picture", 720, 300], ["picture", 560, 420], ["picture", 720, 420],
  ["backdrop", 972, 300], ["backdrop", 308, 300], ["backdrop", 480, 168],
  ["ramp", 944, 300], ["ramp", 928, 300], ["ramp", 912, 300],
];
addCase({
  id: "MK-DV-28", name: "built_project", fixtures: ["mask-quad.mp4"],
  note: "buildRenderPlan on a clip with masks [default mask, custom] and a speed ramp: plan_built_project.json has one mask on every piece; f15, f45 and f75 show the default mask.",
  built: { layers: 1, requires: ["fx.mask"], maskedLayer: 0, masks: [A], ramp: true },
  checks: [probesCheck({ label: "built_project", frames: [15, 45, 75], scene: sceneOf([layerOf("control_quad", { masks: [A] })]), points: A_POINTS })],
  build: {
    project: dvProject([vtrack("v1", [dvClip("c1", QUAD_URI, {
      masks: [editorMask(), editorMask({ shape: "custom" }, "mask_2")],
      speedRamp: { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 1.2 }] },
    })])]),
    settings: { quality: "medium", fps: 30, codec: "h264" },
  },
});
addCase({
  id: "MK-DV-29", name: "built_two_tracks", fixtures: ["mask-base.mp4", "mask-quad.mp4"],
  note: "buildRenderPlan on two video tracks, the upper clip with rect_feather and blendMode multiply: the same expectations as MK-DV-19.",
  built: { layers: 2, requires: ["fx.blend", "fx.mask", "layer.multi"], maskedLayer: 1, masks: [RECT_FEATHER], blend: "multiply" },
  checks: [probesCheck({ label: "built_two_tracks", frames: F15, scene: overBase({ blend: "multiply" }), points: FEATHER_POINTS })],
  build: {
    project: dvProject([
      vtrack("v1", [dvClip("c1", BASE_URI)]),
      vtrack("v2", [dvClip("c2", QUAD_URI, { blendMode: "multiply", masks: [editorMask({ feather: 25 })] })]),
    ]),
    settings: { quality: "medium", fps: 30, codec: "h264" },
  },
});
{
  const size = [3840, 2160];
  addCase({
    id: "MK-DV-30", name: "uhd", fixtures: ["mask-quad.mp4"], size,
    note: "3840x2160 output with rect_feather: the export succeeds and f15 matches. Probe positions are scaled by 3.",
    checks: [probesCheck({
      label: "uhd", frames: [15], size, scene: sceneOf([layerOf("control_quad", { rect: [0, 0, 3840, 2160], masks: [RECT_FEATHER] })]),
      points: FEATHER_POINTS.map(([kind, x, y]) => [kind, x * 3, y * 3]),
    })],
    plan: dvPlan({ layers: [[quadSeg({ masks: [RECT_FEATHER] })]], width: 3840, height: 2160 }),
  });
}

// ---- 生成時の assert(§12.2 の選定条件) ----
const NO_PICTURE = new Set(["zero_area"]);
for (const c of dvCases) {
  if (c.plan) {
    assert.deepEqual(c.plan.requires ?? [], derive(c.plan.videoLayers.map((l) => l.segments)), c.id);
    assert(c.plan.videoLayers.length <= MAX_LAYERS, c.id);
  }
  if (c.id.startsWith("MK-DV-00")) continue;
  const probes = c.checks.flatMap((check) => check.probes ?? []);
  const kinds = (k) => probes.filter((p) => p.kind === k);
  assert(kinds("backdrop").length >= 2, `${c.id}: backdrop が 2 個以上`);
  if (!NO_PICTURE.has(c.name)) assert(kinds("picture").length >= 2, `${c.id}: picture が 2 個以上`);
  const feathered = c.checks.some((check) => (check.scene?.layers ?? []).some((l) => (l.masks ?? []).some((m) => m.feather > 0)));
  if (feathered) {
    const values = kinds("ramp").map((p) => p.m.find((m) => m !== null && m > 0 && m < 1)).filter((m) => m >= 0.15 && m <= 0.85).sort((a, b) => a - b);
    const spread = values.reduce((picked, m) => (picked.length === 0 || m - picked.at(-1) >= 0.2 ? [...picked, m] : picked), []);
    assert(spread.length >= 3, `${c.id}: ramp の公称 M が [0.15, 0.85] で 0.2 以上離れて 3 個以上(${values})`);
  }
  for (const check of c.checks) {
    // build ケースの尺: 線形の速度ランプ 1 → 1.2 は 3 · ln(1.2) / 0.2、ランプ無しは素材の 3 秒
    const durationSec = c.plan?.output.durationSec ?? (c.built.ramp ? (3 * Math.log(1.2)) / 0.2 : 3);
    for (const f of check.frames) assert(Number.isInteger(f) && f >= 0 && f < durationSec * 30, `${c.id}: frame ${f}`);
  }
}
{
  const two = dvCases.find((c) => c.name === "two_masks").checks[0].probes.map((p) => p.m[0]);
  assert(two.some((m) => Math.abs(m - 0.352) <= 0.002), "two_masks: M ~ 0.352 の点");
  assert(two.some((m) => Math.abs(m - 0.486) <= 0.002), "two_masks: M ~ 0.486 の点");
}
assert.equal(dvCases.length, 4 + 30, "DV ケース数(control 4 + MK-DV-01..30)");

const dvFrameCases = [
  ["MK-DF-1", "rect_feather", 15, "Video"],
  ["MK-DF-2", "freeze", 60, "Image"],
  ["MK-DF-3", "fade_prior", 60, "Blend"],
  ["MK-DF-4", "overlay_blend_mask", 15, "Stack"],
  ["MK-DF-5", "transform_rotate", 15, "Video"],
].map(([id, planCase, frameIndex, route]) => {
  const target = dvCases.find((c) => c.name === planCase);
  assert(target, `frameCase の planCase ${planCase}`);
  assert(target.checks.some((ch) => ch.frames.includes(frameIndex)), `${planCase}: frame ${frameIndex} は判定フレーム`);
  return { id, name: `mframe_${planCase}`, planCase, size: [FRAME_W, FRAME_H], frameIndex, output: `frame_mframe_${planCase}.png`, path: route };
});

const dvFile = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-mask-spec.md sections 4 and 12.2, hand transcribed by scripts/gen-mask-vectors.mjs (node built-ins only, never lib/)",
  description: "Device vectors for the clip-mask export (fx.mask, spec 12.2). Plans are stored templates over file://{DIR}/<fixture>.mp4; MK-DV-28 and MK-DV-29 are the only `build` cases. The gates MK-DV-F0 / SELF / REG / LOG / PV are the `gates` member. Expected colours are computed by the check script from the measured control colours and the section 4 formulas; probes[].m is the nominal M of each scene layer (null for a layer without mask).",
  capabilities: vectorCapabilities,
  renderFrameVersion: 1,
  frame: { width: FRAME_W, height: FRAME_H },
  fps: 30,
  fixtures: {
    "mask-quad.mp4": "1280x720, 30 fps constant, 3 s (90 frames), H.264 yuv420p tagged BT.709 limited, no audio. Four 640x360 quadrants: TL (200,60,120), TR (60,180,220), BL (215,215,215), BR (40,40,40). Recipe: the header of scripts/dv-mask-check.sh.",
    "mask-base.mp4": "Same format, flat (64,96,160).",
    "chroma.mp4": "The dv-chroma fixture (header of scripts/dv-chroma-check.sh). Only MK-DV-00d and MK-DV-16 use it.",
  },
  nominal: { quad: QUAD, base: BASE_COLOR },
  tolerance: TOL,
  checkTypes: {
    cells: "4x4 mean at `at` equals rgb +-abs at the frames",
    probes: "4x4 block at `at` (pixels at-2..at+1): picture / backdrop / ramp. Expected = mean over the 16 pixel centres of the scene evaluated layer by layer (spec 4.4), with the layer colour measured from `control` at the mapped source position",
    mixProbes: "(1 - t) * expected(scene) + t * expected(sceneB)",
  },
  scene: {
    layer: "{control, rect: [X, Y, W, H] of the picture in output pixels before key.transform, masks, opacity, blend, crop?, flipH?, transform?}; probes[].keyAlpha multiplies the layer alpha (chroma case)",
    background: "bytes",
  },
  launch: "manus20260214001357://dv-export?set=mask&run=<name> (Documents/dv-mask)",
  logContract: {
    everyLog: "capabilities: NativeExport.capabilities (16 names); renderFrameVersion: NativeExport.renderFrameVersion (1); tempAfter: names of entries in the native temporary directory after settlement",
    exportCase: "result?: {uri, durationSec}; error?: {code, message}; filesAfter; elapsedMs; plan_<name>.json beside it for build cases",
    frameCase: "attempts: [{label, frameIndex, output, result?, error?, fileExists, elapsedMs}]; the PNG is compared with the same frame of out_<planCase>.mp4",
  },
  forbiddenTempPatterns: ["^NativeExport-", "^native-export-frame-", "\\.partial"],
  gates: {
    f0: { id: "MK-DV-F0", t: 0.5, note: "mask-quad.mp4 and mask-base.mp4 are their nominal colours +-abs; a missing fixture is SKIP unless DV_REQUIRE_F0=1.", frames: { "mask-quad.mp4": 90, "mask-base.mp4": 90 } },
    self: { id: "MK-DV-SELF", note: "the formulas inside scripts/dv-mask-check.sh reproduce coverage, combined and pixels of mask-v2.json within 1e-9 and the spec 4.6 table; every probe's nominal M and selection condition is recomputed.", vectors: "mask-v2.json", members: ["coverage", "combined", "pixels"], tolerance: 1e-9 },
    log: { id: "MK-DV-LOG", note: "every log: capabilities has 16 names, renderFrameVersion is 1, no temporary file remains; the elapsed time of each case is recorded." },
    regression: {
      id: "MK-DV-REG",
      sets: ["adjust", "audio-duck", "audio-fx", "blend", "chroma", "freeze", "freeze-boundary", "geom", "key", "layer-multi", "look", "reverse", "sticker", "transform", "transition", "transition-motion"],
      note: "the existing 16 sets pass with their own check scripts.",
    },
    preview: { id: "MK-DV-PV", platform: "ios", note: "previewCapabilities has fx.mask and a project equivalent to rect_feather loads in the realtime preview without an error event; a person checks one screenshot (manual)." },
  },
  cases: dvCases,
  frameCases: dvFrameCases,
};

// 負のゼロが無いこと(plans.*.json と built[].json は文字列なので対象外)
function noNegativeZero(value, where) {
  if (typeof value === "number") assert(!Object.is(value, -0), `negative zero at ${where}`);
  else if (Array.isArray(value)) value.forEach((v, i) => noNegativeZero(v, `${where}[${i}]`));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) noNegativeZero(v, `${where}.${k}`);
}
noNegativeZero({ ...maskFile, plans: undefined, built: undefined }, "$mask");
noNegativeZero(dvFile, "$dv");

// ---------------------------------------------------------------------------------------------
// 出力(決定的)。要素が多い配列は 1 要素 1 行にして差分とファイルサイズを抑える
// ---------------------------------------------------------------------------------------------

function render(value, depth, indent) {
  const pad = "  ".repeat(indent + 1);
  const end = "  ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((v) => v === null || typeof v !== "object")) return JSON.stringify(value);
    return `[\n${value.map((v) => `${pad}${depth > 0 ? render(v, depth - 1, indent + 1) : JSON.stringify(v)}`).join(",\n")}\n${end}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    if (depth < 0) return JSON.stringify(value);
    return `{\n${entries.map(([k, v]) => `${pad}${JSON.stringify(k)}: ${render(v, depth - 1, indent + 1)}`).join(",\n")}\n${end}}`;
  }
  return JSON.stringify(value);
}
const maskContent = `${render(maskFile, 2, 0)}\n`;
const dvContent = `${render(dvFile, 1, 0)}\n`;
// 往復: 出力は元の値と等しい
assert.deepEqual(JSON.parse(maskContent), JSON.parse(JSON.stringify(maskFile)), "mask-v2.json の往復");
assert.deepEqual(JSON.parse(dvContent), JSON.parse(JSON.stringify(dvFile)), "mask-v2-dv.json の往復");

if (check) {
  for (const [file, content] of [[out, maskContent], [outDv, dvContent]]) {
    if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
      console.error(`${file} differs from the regenerated vectors`);
      process.exitCode = 1;
    } else console.log(`ok: ${file} matches`);
  }
} else {
  for (const [file, content] of [[out, maskContent], [outDv, dvContent]]) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    console.log(`wrote ${file}`);
  }
  console.log(JSON.stringify({
    uniforms: uniforms.length, coverage: coverage.length, combined: combined.length, raster: raster.length, pixels: pixels.length,
    chained: chained.length, normalize: normalize.length, valid: valid.length, v1Ignored: v1Ignored.length, invalid: invalid.length,
    built: built.length, dvCases: dvCases.length, dvFrameCases: dvFrameCases.length,
  }));
}
