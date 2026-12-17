#!/usr/bin/env node
// fx.mask.poly(カスタム多角形マスク)の共有テストベクタ生成器。mask-poly-v1.json を書く。
// R3 / S6 の SPEC `fx.mask.poly` §2〜§5・§8 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ とネイティブ実装は import も実行もしない。出力は決定的(乱数は使わない)。
// 例外として、既存の凍結ベクタ(読み取り専用)を参照する:
//   - mask-v2.json: built[](静的な矩形マスクの JSON が同じであることの検算と ramp_pieces の piece 列)
//   - look-v2.json: blobs.WARM40(LUT の実データ)
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vectorsDir = fileURLToPath(new URL("../modules/native-export/test-vectors/", import.meta.url));
let out = path.join(vectorsDir, "mask-poly-v1.json");
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-mask-poly-vectors.mjs [--out <mask-poly-v1.json>] [--check]");
    process.exit(2);
  }
}

// §2.1: 18 名・昇順。fx.mask.poly は index 6(fx.mask と geom.crop の間)
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip",
  "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade",
  "trans.motion",
];
const FEATURE = "fx.mask.poly";
const MIN_POINTS = 3;
const MAX_POINTS = 16;
const MAX_SEGMENT_POINTS = 32;
const MAX_MASKS = 8;
const MAX_KEYFRAMES = 256;
const BOX_SHAPES = ["rectangle", "ellipse"];
const EASES = ["linear", "ease-in", "ease-out", "ease-in-out"];
const BOX_KEYS = ["shape", "x", "y", "width", "height", "feather", "inverted"];
const KF_KEYS = ["t", "x", "y", "width", "height", "rotation", "ease"];
const POLY_KEYS = ["shape", "feather", "inverted", "points"];
const STATE_KEYS = ["x", "y", "width", "height", "rotation"];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);
const smooth = (t) => t * t * (3 - 2 * t);
const unzero = (v) => (v === 0 ? 0 : v);
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const near = (got, want, tol, label) => assert(Math.abs(got - want) <= tol, `${label}: ${got} != ${want}`);
const isPoly = (m) => isObject(m) && m.shape === "custom";

// ---------------------------------------------------------------------------------------------
// §4.1 の式(独立実装・倍精度・表記どおりの順)
// ---------------------------------------------------------------------------------------------

function uniformsRef(mask, A) {
  assert(finite(A) && A > 0, "uniformsRef: A");
  const a = mask.points.map(([x, y]) => [(x / 100) * A, y / 100]);
  const xs = mask.points.map(([x]) => x);
  const ys = mask.points.map(([, y]) => y);
  const R = Math.min(((Math.max(...xs) - Math.min(...xs)) / 100) * A, (Math.max(...ys) - Math.min(...ys)) / 100) / 2;
  const W = (mask.feather / 50) * R;
  return { points: a.map(([x, y]) => [unzero(x), unzero(y)]), band: unzero(W), inverted: mask.inverted };
}

/** §4.1 の inside と D */
function probeRef(mask, u, v, A) {
  const { points: a, band: W } = uniformsRef(mask, A);
  const px = u * A;
  const py = v;
  const n = a.length;
  let inside = false;
  let D = Infinity;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = a[i];
    const [bx, by] = a[(i + 1) % n];
    if (ay > py !== by > py) {
      const xi = ax + ((py - ay) / (by - ay)) * (bx - ax);
      if (px < xi) inside = !inside;
    }
    const ex = bx - ax;
    const ey = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const L = ex * ex + ey * ey;
    const h = L > 0 ? clamp01((wx * ex + wy * ey) / L) : 0;
    const dx = wx - ex * h;
    const dy = wy - ey * h;
    D = Math.min(D, Math.sqrt(dx * dx + dy * dy));
  }
  return { inside, D, W };
}

function polyCoverageRef(mask, u, v, A) {
  const { inside, D, W } = probeRef(mask, u, v, A);
  const s = inside ? (W > 0 ? smooth(clamp01(D / W)) : 1) : 0;
  return unzero(mask.inverted ? 1 - s : s);
}

// ---------------------------------------------------------------------------------------------
// 矩形・楕円(現行 fx.mask / key.mask の式)。combined と square-equal の検算に使う
// ---------------------------------------------------------------------------------------------

function stateRef(mask, T) {
  const pick = (s) => ({ x: s.x, y: s.y, width: s.width, height: s.height, rotation: s.rotation ?? 0 });
  const k = mask.keyframes;
  if (!k) return pick(mask);
  if (T <= k[0].t) return pick(k[0]);
  const i = k.findIndex((key) => T < key.t);
  if (i === -1) return pick(k[k.length - 1]);
  const a = k[i - 1];
  const b = k[i];
  if (T === a.t) return pick(a);
  const u = (T - a.t) / (b.t - a.t);
  let e;
  if (b.ease === "linear") e = u;
  else if (b.ease === "ease-in") e = u * u;
  else if (b.ease === "ease-out") e = u * (2 - u);
  else {
    assert.equal(b.ease, "ease-in-out");
    e = u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u;
  }
  return Object.fromEntries(STATE_KEYS.map((p) => [p, a[p] + (b[p] - a[p]) * e]));
}

/** 正規化済みの距離 d(面積 0 は null) */
function boxDistanceRef(mask, u, v, T, A) {
  const S = stateRef(mask, T);
  const hw = S.width / 200;
  const hh = S.height / 200;
  if (hw <= 0 || hh <= 0) return null;
  const du = u - (S.x / 100 + hw);
  const dv = v - (S.y / 100 + hh);
  const theta = (S.rotation * Math.PI) / 180;
  const rc = Math.cos(theta);
  const rx = Math.sin(theta) / A;
  const ry = Math.sin(theta) * A;
  const qx = Math.abs(du * rc + dv * rx) / hw;
  const qy = Math.abs(dv * rc - du * ry) / hh;
  return mask.shape === "ellipse" ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy);
}

function boxCoverageRef(mask, u, v, T, A) {
  const f = mask.feather / 50;
  const d = boxDistanceRef(mask, u, v, T, A);
  let s = 0;
  if (d !== null) s = f === 0 ? (d < 1 ? 1 : 0) : smooth(clamp01((1 - d) / f));
  return unzero(mask.inverted ? 1 - s : s);
}

const coverageRef = (mask, u, v, T, A) => (isPoly(mask) ? polyCoverageRef(mask, u, v, A) : boxCoverageRef(mask, u, v, T, A));
const alphaRef = (masks, u, v, T, A) => masks.reduce((acc, m) => acc * coverageRef(m, u, v, T, A), 1);

/** §4.4: 全サンプルは多角形の辺から D >= 1e-6。矩形・楕円は feather 0 の境界から 1e-6 以上離す */
function safeSample(masks, u, v, T, A) {
  return masks.every((m) => {
    if (isPoly(m)) return probeRef(m, u, v, A).D >= 1e-6;
    if (m.feather !== 0) return true;
    const d = boxDistanceRef(m, u, v, T, A);
    return d === null || Math.abs(d - 1) >= 1e-6;
  });
}

// ---------------------------------------------------------------------------------------------
// 図形の定義
// ---------------------------------------------------------------------------------------------

const poly = (points, feather = 0, inverted = false) => ({ shape: "custom", feather, inverted, points: points.map((p) => [...p]) });
const inverse = (m) => ({ ...m, inverted: !m.inverted });
const box = (shape, x, y, width, height, feather = 0, inverted = false, extra = {}) =>
  ({ shape, x, y, width, height, feather, inverted, ...extra });
const rect = (x, y, w, h, f = 0, inv = false, extra = {}) => box("rectangle", x, y, w, h, f, inv, extra);
const ellipse = (x, y, w, h, f = 0, inv = false, extra = {}) => box("ellipse", x, y, w, h, f, inv, extra);
const key = (t, x, y, width, height, rotation = 0, ease = "linear") => ({ t, x, y, width, height, rotation, ease });
const rectPoints = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];

const Q = [[25, 25], [75, 25], [75, 75], [25, 75]];
const T = [[50, 10], [90, 90], [10, 90]];
const B = [[20, 20], [80, 80], [80, 20], [20, 80]];
const S = [[38.75, 30], [61.25, 30], [61.25, 70], [38.75, 70]];
const L = [[10, 10], [50, 50], [90, 90]];
const H = [[10, 50], [50, 50], [90, 50]];
/** 凹(矢じり形) */
const CONCAVE = [[10, 15], [90, 15], [90, 85], [50, 40], [10, 85]];
const STAR = [
  [50, 10], [59.4, 37.06], [88.04, 37.64], [65.22, 54.94], [73.51, 82.36],
  [50, 66], [26.49, 82.36], [34.78, 54.94], [11.96, 37.64], [40.6, 37.06],
];
/** 五芒星(1 つ飛ばしで結ぶ自己交差) */
const PENTAGRAM = [[50, 10], [73.5, 82.4], [12, 37.6], [88, 37.6], [26.5, 82.4]];
const TRIANGLE = [[50, 10], [90, 85], [10, 85]];
const DIAMOND = [[50, 10], [90, 50], [50, 90], [10, 50]];
/** n 角の輪。radii を順に使う */
const ring = (n, radii, offsetDeg = 7) => Array.from({ length: n }, (_, i) => {
  const r = radii[i % radii.length];
  const a = ((offsetDeg + (360 / n) * i) * Math.PI) / 180;
  return [Math.round((50 + r * Math.cos(a)) * 100) / 100, Math.round((50 + r * Math.sin(a)) * 100) / 100];
});
const SIXTEEN = ring(16, [45, 24]);

const ASPECTS = [["a1", 1], ["a169", 16 / 9], ["a916", 9 / 16]];

// ---------------------------------------------------------------------------------------------
// uniforms[]
// ---------------------------------------------------------------------------------------------

const uniforms = [];
function addUniforms(id, mask, aspect) {
  uniforms.push({ id: `u_${id}`, mask, aspect, uniforms: uniformsRef(mask, aspect) });
}
for (const [an, A] of ASPECTS) {
  addUniforms(`quad_sharp_${an}`, poly(Q), A);
  addUniforms(`quad_f25_${an}`, poly(Q, 25), A);
  addUniforms(`triangle_f50_inverted_${an}`, poly(T, 50, true), A);
  addUniforms(`concave_f10_${an}`, poly(CONCAVE, 10), A);
  addUniforms(`star_f20_inverted_${an}`, poly(STAR, 20, true), A);
  addUniforms(`sixteen_f7_5_${an}`, poly(SIXTEEN, 7.5), A);
  addUniforms(`horizontal_line_f10_${an}`, poly(H, 10), A);
  addUniforms(`bounds_f33_${an}`, poly([[0, 0], [100, 0], [100, 100], [0, 100]], 33.3), A);
}

// ---------------------------------------------------------------------------------------------
// coverage[]
// ---------------------------------------------------------------------------------------------

const coverage = [];
const coverageIds = new Set();
function addCoverage(id, group, mask, aspect, u, v) {
  assert(!coverageIds.has(id), `coverage id 重複 ${id}`);
  coverageIds.add(id);
  assert(safeSample([mask], u, v, 0, aspect), `coverage ${id}: 辺のごく近傍`);
  coverage.push({ id, group, mask, aspect, u, v, out: polyCoverageRef(mask, u, v, aspect) });
  return coverage.at(-1).out;
}

// --- anchor: §4.3 の全行 ---
const PA8 = (5 / 16) * (3 - Math.sqrt(5) / 2);
for (const [id, points, feather, inverted, A, u, v, want, tol] of [
  ["PA1", Q, 0, false, 1, 0.5, 0.5, 1, 0],
  ["PA2", Q, 0, false, 1, 0.2, 0.5, 0, 0],
  ["PA3", Q, 25, false, 1, 0.3, 0.5, 0.352, 1e-9],
  ["PA4", Q, 25, false, 1, 0.7, 0.72, 0.145152, 1e-9],
  ["PA5", Q, 25, true, 1, 0.3, 0.5, 0.648, 1e-9],
  ["PA6", T, 0, false, 1, 0.5, 0.6, 1, 0],
  ["PA7", T, 0, false, 1, 0.2, 0.2, 0, 0],
  ["PA8", T, 50, false, 1, 0.5, 0.6, PA8, 1e-6],
  ["PA9", T, 25, false, 1, 0.5, 0.6, 1, 0],
  ["PA10", B, 0, false, 1, 0.7, 0.5, 1, 0],
  ["PA11", B, 0, false, 1, 0.5, 0.3, 0, 0],
  ["PA12", S, 25, false, 16 / 9, 0.5, 0.35, 0.5, 1e-9],
  ["PA13", S, 25, false, 1, 0.5, 0.35, 704 / 729, 1e-6],
  ["PA14", L, 10, false, 1, 0.5, 0.4, 0, 0],
  ["PA15", H, 10, true, 1, 0.5, 0.6, 1, 0],
]) near(addCoverage(id, "anchor", poly(points, feather, inverted), A, u, v), want, tol, `§4.3 ${id}`);
near(PA8, 0.5881144, 1e-6, "PA8 の近似値");

// --- grid: 三角・凹・星 × A ---
const GRID_U = [0.13, 0.31, 0.52, 0.73, 0.91];
const GRID_V = [0.17, 0.43, 0.58, 0.79];
for (const [name, points] of [["triangle", TRIANGLE], ["concave", CONCAVE], ["star", STAR]]) {
  for (const [an, A] of ASPECTS) {
    for (const [mn, mask] of [["sharp", poly(points)], ["f20", poly(points, 20)], ["f50inv", poly(points, 50, true)]]) {
      for (const u of GRID_U) {
        for (const v of GRID_V) {
          if (safeSample([mask], u, v, 0, A)) addCoverage(`grid_${name}_${mn}_${an}_${u}_${v}`, "grid", mask, A, u, v);
        }
      }
    }
  }
}
// 同じ点が連続する(長さ 0 の辺を持つ)多角形も通常の値になる
const DUPLICATED = [[25, 25], [25, 25], [75, 25], [75, 75], [75, 75], [25, 75]];
for (const [an, A] of ASPECTS) {
  for (const [u, v] of [[0.3, 0.5], [0.7, 0.72], [0.5, 0.27], [0.2, 0.5]]) {
    const got = addCoverage(`grid_duplicated_${an}_${u}_${v}`, "grid", poly(DUPLICATED, 25), A, u, v);
    near(got, polyCoverageRef(poly(Q, 25), u, v, A), 1e-12, "P3: 長さ 0 の辺は結果に影響しない");
  }
}

// --- ramp: 帯の内側 D = t·W で smooth(t) ---
const RAMP_SQUARE = [[20, 20], [80, 20], [80, 80], [20, 80]];
for (const [an, A] of ASPECTS) {
  for (const feather of [5, 25, 50]) {
    const mask = poly(RAMP_SQUARE, feather);
    const { band: W } = uniformsRef(mask, A);
    for (const t of [0.25, 0.5, 0.75]) {
      // 上辺の中央と左辺の中央から内側へ t·W
      for (const [side, u, v] of [["top", 0.5, 0.2 + t * W], ["left", 0.2 + (t * W) / A, 0.5]]) {
        const id = `ramp_${an}_f${feather}_${side}_t${t}`;
        near(probeRef(mask, u, v, A).D, t * W, 1e-12, `${id}: D`);
        near(addCoverage(id, "ramp", mask, A, u, v), smooth(t), 1e-9, id);
        near(addCoverage(`${id}_inv`, "ramp", inverse(mask), A, u, v), 1 - smooth(t), 1e-9, `${id}_inv`);
      }
    }
  }
}
// 斜辺(左の辺)の中点から内向き法線へ t·W
for (const [an, A] of ASPECTS) {
  const mask = poly(T, 25);
  const { band: W, points } = uniformsRef(mask, A);
  const [apex, , left] = points;
  const ex = apex[0] - left[0];
  const ey = apex[1] - left[1];
  const len = Math.sqrt(ex * ex + ey * ey);
  const mid = [(apex[0] + left[0]) / 2, (apex[1] + left[1]) / 2];
  for (const t of [0.3, 0.6]) {
    const px = mid[0] - (ey / len) * t * W;
    const py = mid[1] + (ex / len) * t * W;
    const id = `ramp_${an}_slope_t${t}`;
    near(probeRef(mask, px / A, py, A).D, t * W, 1e-12, `${id}: D`);
    near(addCoverage(id, "ramp", mask, A, px / A, py), smooth(t), 1e-9, id);
  }
}

// --- exact: 値が厳密に 0 か 1 の点 ---
function addExact(id, group, mask, aspect, u, v, want) {
  const got = addCoverage(id, group, mask, aspect, u, v);
  assert(got === want, `${group} ${id}: ${got} != ${want}`);
}
for (const [name, points, u, v] of [["quad", Q, 0.5, 0.5], ["triangle", T, 0.5, 0.7], ["star", STAR, 0.5, 0.5]]) {
  for (const feather of [0, 10]) {
    for (const [an, A] of ASPECTS) {
      const mask = poly(points, feather);
      const tag = `${name}_f${feather}_${an}`;
      addExact(`exact_centre_${tag}`, "exact", mask, A, u, v, 1);
      addExact(`exact_centre_inv_${tag}`, "exact", inverse(mask), A, u, v, 0);
      addExact(`exact_far_${tag}`, "exact", mask, A, 3, -2, 0);
      addExact(`exact_far_inv_${tag}`, "exact", inverse(mask), A, 3, -2, 1);
    }
  }
}

// --- square-equal(P1): w·A = h の 4 点は同寸の矩形マスクと一致する ---
for (const [an, A, x, y, w, h] of [["a1", 1, 20, 25, 40, 40], ["a169", 16 / 9, 30, 25, 18, 32], ["a916", 9 / 16, 15, 30, 48, 27]]) {
  near(w * A, h, 1e-12, `square-equal ${an}: w·A = h`);
  for (const feather of [0, 10, 25, 50]) {
    for (const inverted of [false, true]) {
      const mask = poly(rectPoints(x, y, w, h), feather, inverted);
      const equal = rect(x, y, w, h, feather, inverted);
      let n = 0;
      for (const [fu, fv] of [[0.5, 0.5], [0.13, 0.5], [0.5, 0.87], [0.31, 0.29], [0.82, 0.64], [1.2, 0.5], [-0.1, -0.1], [0.06, 0.94]]) {
        const u = (x + fu * w) / 100;
        const v = (y + fv * h) / 100;
        if (!safeSample([mask], u, v, 0, A)) continue;
        const id = `square_${an}_f${feather}_${inverted ? "inv" : "std"}_${n++}`;
        near(addCoverage(id, "square-equal", mask, A, u, v), boxCoverageRef(equal, u, v, 0, A), 1e-9, `P1 ${id}`);
      }
      assert(n === 8, `square-equal ${an}: 8 点`);
    }
  }
}

// --- order(P2): 逆順と巡回シフトで不変 ---
const variants = (points) => {
  const list = [];
  for (const base of [points, [...points].reverse()]) {
    for (let k = 0; k < base.length; k++) list.push([...base.slice(k), ...base.slice(0, k)]);
  }
  return list;
};
for (const [name, points, feather, inverted] of [
  ["triangle", TRIANGLE, 20, false], ["concave", CONCAVE, 15, true], ["star", STAR, 10, false], ["pentagram", PENTAGRAM, 0, false],
  ["sixteen", SIXTEEN, 8, false],
]) {
  for (const [an, A] of [ASPECTS[0], ASPECTS[1]]) {
    [[0.5, 0.5], [0.41, 0.33], [0.62, 0.57], [0.3, 0.71]].forEach(([u, v], i) => {
      const mask = poly(points, feather, inverted);
      if (!safeSample([mask], u, v, 0, A)) return;
      const got = addCoverage(`order_${name}_${an}_${i}`, "order", mask, A, u, v);
      for (const other of variants(points)) near(polyCoverageRef(poly(other, feather, inverted), u, v, A), got, 1e-9, `P2 ${name}`);
    });
  }
}

// --- evenodd(P4) ---
for (const [an, A] of ASPECTS) {
  addExact(`evenodd_pentagram_centre_${an}`, "evenodd", poly(PENTAGRAM), A, 0.5, 0.5, 0);
  addExact(`evenodd_pentagram_centre_inv_${an}`, "evenodd", poly(PENTAGRAM, 0, true), A, 0.5, 0.5, 1);
  addExact(`evenodd_pentagram_centre_feather_${an}`, "evenodd", poly(PENTAGRAM, 25), A, 0.5, 0.5, 0);
  addExact(`evenodd_pentagram_top_tip_${an}`, "evenodd", poly(PENTAGRAM), A, 0.5, 0.22, 1);
  addExact(`evenodd_pentagram_right_tip_${an}`, "evenodd", poly(PENTAGRAM), A, 0.78, 0.4, 1);
  addExact(`evenodd_bowtie_left_${an}`, "evenodd", poly(B), A, 0.3, 0.5, 1);
  addExact(`evenodd_bowtie_bottom_${an}`, "evenodd", poly(B), A, 0.5, 0.7, 0);
}

// --- degenerate(P3): 面積 0 は s = 0 ---
const DEGENERATE = [
  ["diagonal", L], ["horizontal", H], ["vertical", [[60, 10], [60, 90], [60, 40]]], ["point", [[40, 40], [40, 40], [40, 40]]],
  ["two_places", [[20, 20], [20, 20], [80, 70]]], ["collinear_four", [[0, 0], [25, 25], [100, 100], [50, 50]]],
];
for (const [name, points] of DEGENERATE) {
  for (const [an, A] of ASPECTS) {
    for (const feather of [0, 25]) {
      for (const [pn, u, v] of [["a", 0.5, 0.4], ["b", 0.45, 0.62], ["c", 0.1, 0.9]]) {
        const tag = `${name}_${an}_f${feather}_${pn}`;
        addExact(`degenerate_${tag}`, "degenerate", poly(points, feather), A, u, v, 0);
        addExact(`degenerate_inv_${tag}`, "degenerate", poly(points, feather, true), A, u, v, 1);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// combined[]
// ---------------------------------------------------------------------------------------------

const combined = [];
function addCombined(id, masks, t, aspect, u, v) {
  assert(!combined.some((c) => c.id === id), `combined id 重複 ${id}`);
  assert(safeSample(masks, u, v, t, aspect), `combined ${id}: 境界上`);
  combined.push({ id, masks, t, aspect, u, v, out: alphaRef(masks, u, v, t, aspect) });
}
const MOVING_BOX = {
  ...rect(25, 25, 50, 50, 10),
  keyframes: [key(1, 0, 0, 60, 60, 0), key(3, 30, 30, 70, 70, 90, "ease-in"), key(5, 10, 20, 80, 60, 45, "ease-in-out")],
};
const SETS = {
  box_and_poly: [rect(10, 10, 80, 80, 20), poly(STAR, 15)],
  rotated_box_and_poly: [ellipse(10, 15, 70, 60, 25, false, { rotation: 30 }), poly(CONCAVE, 20)],
  keyed_box_and_poly: [MOVING_BOX, poly(TRIANGLE, 20)],
  poly_only: [poly(DIAMOND, 30), poly(CONCAVE, 10, true)],
  eight_poly: Array.from({ length: 8 }, (_, i) =>
    poly([[2 + i, 3], [97 - i, 6 + i], [93, 96 - i], [4, 90 + i]], 4 + i, false)),
  degenerate_and_box: [rect(20, 20, 60, 60, 10), poly(L, 25)],
  degenerate_inverted_and_box: [rect(20, 20, 60, 60, 10), poly(H, 25, true)],
  multiply: [poly(Q, 25), poly(Q, 25)],
};
assert(SETS.eight_poly.reduce((n, m) => n + m.points.length, 0) === 32, "eight_poly は合計 32 点");
for (const [name, masks] of Object.entries(SETS)) {
  for (const t of [0, 1.5, 2.75, 6]) {
    for (const [an, A] of [ASPECTS[0], ASPECTS[1]]) {
      [[0.5, 0.5], [0.6, 0.45], [0.33, 0.62], [0.3, 0.3]].forEach(([u, v], pi) => {
        if (safeSample(masks, u, v, t, A)) addCombined(`${name}_t${t}_${an}_p${pi}`, masks, t, A, u, v);
      });
    }
  }
}
for (const [u, v] of [[0.5, 0.5], [0.1, 0.9], [1.5, -0.25]]) addCombined(`empty_${u}_${v}`, [], 1, 16 / 9, u, v);
assert(combined.some((c) => c.out > 0 && c.out < 1), "combined に中間値がある");

// ---------------------------------------------------------------------------------------------
// normalize[](§5.2)
// ---------------------------------------------------------------------------------------------

const pct = (v, hi = 100) => unzero(clamp(v, 0, hi));
function normalizeRef(raw, motion) {
  if (!Array.isArray(raw)) return null;
  const kept = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    if (entry.shape === "custom") {
      const { points, feather } = entry;
      if (!Array.isArray(points)) continue;
      if (!finite(feather)) continue;
      if (!points.every((p) => isObject(p) && finite(p.x) && finite(p.y))) continue;
      if (points.length < MIN_POINTS) continue;
      kept.push({ shape: "custom", feather: pct(feather, 50), inverted: entry.inverted === true, points: points.map((p) => [pct(p.x), pct(p.y)]) });
      continue;
    }
    if (!BOX_SHAPES.includes(entry.shape)) continue;
    if (!["x", "y", "width", "height", "feather"].every((k) => finite(entry[k]))) continue;
    // このベクタの矩形・楕円は rotation / keyframes を持たない(引数 1 つでも同じ結果にするため)
    assert(motion && !own(entry, "rotation") && !own(entry, "keyframes"), "normalize の矩形・楕円は静的にする");
    kept.push({
      shape: entry.shape, x: pct(entry.x), y: pct(entry.y), width: pct(entry.width), height: pct(entry.height),
      feather: pct(entry.feather, 50), inverted: entry.inverted === true,
    });
  }
  return kept.length > 0 ? kept : null;
}

const toObjects = (points) => points.map(([x, y]) => ({ x, y }));
/** 編集モデルの custom マスク(id と未使用の矩形フィールドを持つ) */
const editorPoly = (points, o = {}, id = "poly_1") =>
  ({ id, shape: "custom", inverted: false, feather: 10, x: 0, y: 0, width: 100, height: 100, points: toObjects(points), ...o });
const editorMask = (o = {}, id = "mask_1") => ({ id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o });
const editorKey = (time, o = {}) => ({ id: `mk_${time}`, time, x: 0, y: 0, width: 20, height: 20, rotation: 0, easing: "linear", ...o });
const WIRE_RECT = rect(25, 25, 50, 50, 10);
const WIRE_TRI = poly(TRIANGLE, 10);

const normalize = [];
function addNormalize(id, input, offset, expected) {
  assert(!normalize.some((n) => n.id === id), `normalize id 重複 ${id}`);
  const plain = JSON.parse(JSON.stringify(input));
  assert.deepEqual(plain, input, `${id}: input は JSON で表せる`);
  const got = normalizeRef(plain, { offset });
  assert.deepEqual(got, expected, `${id}: expected`);
  normalize.push({ id, input, offset, expected: got });
}
addNormalize("poly_basic", [editorPoly(TRIANGLE)], 0, [WIRE_TRI]);
addNormalize("poly_clamped", [editorPoly([[-5, -0.001], [130, 50], [50, 100.5]])], 0, [poly([[0, 0], [100, 50], [50, 100]], 10)]);
// JSON は -0 を表せない。-0 の入力そのものは各テストで直接確かめる
addNormalize("poly_neg_zero", [editorPoly([[0, 0], [100, 0], [0, 100]])], 0, [poly([[0, 0], [100, 0], [0, 100]], 10)]);
addNormalize("poly_feather_clamped",
  [editorPoly(TRIANGLE, { feather: 80 }, "a"), editorPoly(TRIANGLE, { feather: -3 }, "b")], 0, [poly(TRIANGLE, 50), poly(TRIANGLE, 0)]);
addNormalize("poly_ignores_box_fields", [
  editorPoly(TRIANGLE, { x: "garbage", y: null, width: -1, height: {} }, "a"),
  (() => {
    const bare = editorPoly(TRIANGLE, {}, "b");
    delete bare.x;
    delete bare.y;
    delete bare.width;
    delete bare.height;
    return bare;
  })(),
], 7, [WIRE_TRI, WIRE_TRI]);
addNormalize("poly_ignores_rotation_keyframes", [editorPoly(TRIANGLE, { rotation: 30, keyframes: [editorKey(1)] })], 3, [WIRE_TRI]);
addNormalize("poly_17_points_kept", [editorPoly(ring(17, [40]))], 0, [poly(ring(17, [40]), 10)]);
addNormalize("points_not_array_skipped", [
  editorPoly(TRIANGLE, { points: null }, "a"), editorPoly(TRIANGLE, { points: { 0: { x: 1, y: 1 }, length: 3 } }, "b"),
  editorPoly(TRIANGLE, { points: "1,2,3" }, "c"), editorMask(),
], 0, [WIRE_RECT]);
addNormalize("points_two_skipped", [editorPoly([[1, 1], [9, 9]]), editorMask()], 0, [WIRE_RECT]);
addNormalize("points_empty_skipped", [editorPoly([])], 0, null);
/** 3 点目を差し替えた custom と、残る矩形 */
const withBadPoint = (bad) => [editorPoly(TRIANGLE, { points: [...toObjects(TRIANGLE), bad] }), editorMask()];
// NaN は JSON では null になる(保存済みプロジェクトと同じ形)。NaN そのものは各テストで直接確かめる
addNormalize("point_nan_skips_mask", withBadPoint({ x: null, y: 10 }), 0, [WIRE_RECT]);
addNormalize("point_string_skips_mask", withBadPoint({ x: "10", y: 10 }), 0, [WIRE_RECT]);
addNormalize("point_tuple_skips_mask", withBadPoint([10, 10]), 0, [WIRE_RECT]);
addNormalize("point_null_skips_mask", withBadPoint(null), 0, [WIRE_RECT]);
addNormalize("point_missing_y_skips_mask", withBadPoint({ x: 10 }), 0, [WIRE_RECT]);
addNormalize("point_extra_members_ignored",
  [editorPoly(TRIANGLE, { points: toObjects(TRIANGLE).map((p) => ({ ...p, z: 1, id: "p" })) })], 0, [WIRE_TRI]);
addNormalize("feather_nan_skipped", [editorPoly(TRIANGLE, { feather: null }), editorMask()], 0, [WIRE_RECT]);
addNormalize("feather_string_skipped", [editorPoly(TRIANGLE, { feather: "10" })], 0, null);
addNormalize("inverted_non_bool_false",
  [editorPoly(TRIANGLE, { inverted: "true" }, "a"), editorPoly(TRIANGLE, { inverted: true }, "b")], 0, [WIRE_TRI, inverse(WIRE_TRI)]);
addNormalize("duplicate_points_kept", [editorPoly([[1, 1], [1, 1], [1, 1]])], 0, [poly([[1, 1], [1, 1], [1, 1]], 10)]);
{
  const legacy = editorPoly(TRIANGLE, { x: 25, y: 25, width: 50, height: 50 });
  delete legacy.points;
  addNormalize("legacy_custom_skipped", [legacy, editorMask()], 0, [WIRE_RECT]);
}
addNormalize("mixed_order_kept",
  [editorPoly(DIAMOND, {}, "a"), editorMask({}, "b"), editorPoly(TRIANGLE, {}, "c"), editorMask({ shape: "ellipse" }, "d")], 2,
  [poly(DIAMOND, 10), WIRE_RECT, WIRE_TRI, ellipse(25, 25, 50, 50, 10)]);
for (const row of normalize) {
  for (const m of row.expected ?? []) assert.deepEqual(Object.keys(m), m.shape === "custom" ? POLY_KEYS : BOX_KEYS, `${row.id}: メンバ順`);
}

// ---------------------------------------------------------------------------------------------
// plans(§2・§3)
// ---------------------------------------------------------------------------------------------

const maskV2 = JSON.parse(readFileSync(path.join(vectorsDir, "mask-v2.json"), "utf8"));
const WARM40 = (() => {
  const blob = JSON.parse(readFileSync(path.join(vectorsDir, "look-v2.json"), "utf8")).blobs?.WARM40;
  assert(blob && typeof blob.id === "string" && typeof blob.data === "string", "look-v2.json に blobs.WARM40 がある");
  return blob;
})();
const LUTS = { [WARM40.id]: { size: 33, format: "u8rgb", data: WARM40.data } };
const LOOK = { lutId: WARM40.id };
const OPACITY_KEYS = [{ prop: "opacity", t: 0, v: 0, ease: "ease-out" }, { prop: "opacity", t: 1, v: 1, ease: "ease-out" }];

let clipSeq = 0;
const seg = (start, end, uri = "file:///a.mp4", extra = {}) => ({
  clipId: `c${++clipSeq}`, uri, start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const masked = (start, end, masks, uri = "file:///a.mp4", extra = {}) => seg(start, end, uri, { ...extra, masks });

const usesKey = (m) => own(m, "rotation") || own(m, "keyframes");

function derive(layers) {
  const set = new Set();
  for (const s of layers.flat()) {
    if (typeof s.blend === "string") set.add("fx.blend");
    if (s.chroma !== undefined) set.add("fx.chroma");
    if (s.masks !== undefined) set.add("fx.mask");
    if (Array.isArray(s.masks) && s.masks.some(isPoly)) set.add(FEATURE);
    if (Array.isArray(s.masks) && s.masks.some((m) => isObject(m) && !isPoly(m) && usesKey(m))) set.add("key.mask");
    if (s.geom?.crop) set.add("geom.crop");
    if (s.geom?.flipH || s.geom?.flipV) set.add("geom.flip");
    if (s.keyframes?.some((k) => k.prop === "opacity")) set.add("key.opacity");
    if (s.keyframes?.some((k) => k.prop !== "opacity")) set.add("key.transform");
    if (s.look) set.add("look.lut33");
    if (s.freeze) set.add("time.freeze");
  }
  if (layers.length >= 2) set.add("layer.multi");
  return [...set].sort();
}

function wire({ layers, requires, version = 2, luts, audioLayers = [] }) {
  const duration = Math.max(...layers[0].map((s) => s.end));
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
    assert.equal(text.split(from).length, 2, `${id}: replacement target ${from} は 1 回だけ現れる`);
    text = text.replace(from, () => to);
  }
  return text;
};

/** §3 の参照実装(masks と requires だけを検査する)。戻り値は null か エラーコード */
function judgeRef(json) {
  const plan = JSON.parse(json); // 重複メンバは最後が有効
  const invalid = "E_PLAN_INVALID";
  if (plan.version === 1) {
    for (const layer of plan.videoLayers) {
      for (const s of layer.segments) {
        if (Array.isArray(s.masks) && s.masks.some((m) => isObject(m) && (own(m, "points") || usesKey(m)))) return invalid;
      }
    }
    return null;
  }
  if (plan.requires.some((name) => !capabilities.includes(name))) return "E_PLAN_VERSION";
  if (plan.audioLayers.some((l) => l.segments.some((s) => own(s, "masks")))) return invalid;
  const inRange = (v, lo, hi) => finite(v) && v >= lo && v <= hi;
  for (const layer of plan.videoLayers) {
    for (const s of layer.segments) {
      if (!own(s, "masks")) continue;
      if (!Array.isArray(s.masks) || s.masks.length < 1 || s.masks.length > MAX_MASKS) return invalid;
      let total = 0;
      for (const m of s.masks) {
        if (!isObject(m)) return invalid;
        if (![...BOX_SHAPES, "custom"].includes(m.shape)) return invalid;
        if (typeof m.inverted !== "boolean" || !inRange(m.feather, 0, 50)) return invalid;
        if (m.shape === "custom") {
          if (Object.keys(m).sort().join() !== [...POLY_KEYS].sort().join()) return invalid;
          if (!Array.isArray(m.points) || m.points.length < MIN_POINTS || m.points.length > MAX_POINTS) return invalid;
          if (!m.points.every((p) => Array.isArray(p) && p.length === 2 && p.every((c) => inRange(c, 0, 100)))) return invalid;
          total += m.points.length;
          continue;
        }
        const want = [...BOX_KEYS, ...(own(m, "rotation") ? ["rotation"] : []), ...(own(m, "keyframes") ? ["keyframes"] : [])];
        if (Object.keys(m).sort().join() !== want.sort().join()) return invalid;
        if (!["x", "y", "width", "height"].every((p) => inRange(m[p], 0, 100))) return invalid;
        if (own(m, "rotation") && !inRange(m.rotation, -360, 360)) return invalid;
        if (!own(m, "keyframes")) continue;
        if (!Array.isArray(m.keyframes) || m.keyframes.length < 1 || m.keyframes.length > MAX_KEYFRAMES) return invalid;
        let previous = -Infinity;
        for (const k of m.keyframes) {
          if (!isObject(k) || Object.keys(k).sort().join() !== [...KF_KEYS].sort().join()) return invalid;
          if (!inRange(k.t, 0, 86_400) || k.t <= previous) return invalid;
          previous = k.t;
          if (!["x", "y", "width", "height"].every((p) => inRange(k[p], 0, 100)) || !inRange(k.rotation, -360, 360)) return invalid;
          if (!EASES.includes(k.ease)) return invalid;
        }
      }
      if (total > MAX_SEGMENT_POINTS) return invalid;
    }
  }
  const used = derive(plan.videoLayers.map((l) => l.segments));
  return JSON.stringify(used) === JSON.stringify([...plan.requires].sort()) ? null : invalid;
}

/** JSON.parse 後の -0 は +0 として読む */
const plusZero = (value) => {
  if (typeof value === "number") return unzero(value);
  if (Array.isArray(value)) return value.map(plusZero);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plusZero(v)]));
  return value;
};

/** §3.3: 矩形・楕円は masks に、custom は polyMasks に、それぞれワイヤ順で入る。無ければ null */
function split(segment) {
  const all = segment.masks ?? [];
  const boxes = all.filter((m) => !isPoly(m)).map(plusZero);
  const polys = all.filter(isPoly).map((m) => plusZero({ shape: m.shape, feather: m.feather, inverted: m.inverted, points: m.points }));
  return { masks: boxes.length ? boxes : null, polyMasks: polys.length ? polys : null };
}

const valid = [];
function accept(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  assert.equal(judgeRef(json), null, `${id}: valid`);
  const parsed = JSON.parse(json);
  assert(parsed.requires.includes("fx.mask") && parsed.requires.includes(FEATURE), `${id}: fx.mask.poly を使う`);
  valid.push({ id, json, expected: parsed.videoLayers.map((layer) => layer.segments.map(split)) });
}

const TRI = [[50, 10], [90, 85], [10, 85]];
const BASE_POLY = poly(TRI, 0);
const BASE_BOX = rect(10, 20, 30, 40, 0);
const one = (masks) => wire({ layers: [[masked(0, 4, masks)]] });
const withPoints = (points, extra = {}) => ({ shape: "custom", feather: 0, inverted: false, points, ...extra });

accept("poly_min3", one([BASE_POLY]));
accept("poly_max16", one([poly(SIXTEEN, 12.5, true)]));
accept("poly_total32", one([poly(SIXTEEN, 5), poly(ring(13, [30]), 5), BASE_POLY]));
accept("poly_bounds_0_100", one([poly([[0, 0], [100, 0], [100, 100], [0, 100]], 50)]));
accept("poly_neg_zero", one([poly([[7, 7], [90, 7], [50, 90]])]), [
  ['"feather":0', '"feather":-0'], ['[7,7]', '[-0,-0.0]'], ['[90,7]', '[90,-0e0]'],
]);
accept("poly_exponent", one([poly([[25, 10], [90, 10], [50, 90]], 5)]), [
  ['[25,10]', '[2.5e1,1E1]'], ['[90,10]', '[9e+1,100e-1]'], ['"feather":5', '"feather":0.5e1'],
]);
accept("poly_key_order_any", one([{ points: TRI, inverted: false, feather: 0, shape: "custom" }]));
accept("poly_duplicate_points", one([poly([[10, 10], [10, 10], [90, 10], [50, 90], [50, 90]])]));
accept("poly_collinear", one([poly(L, 25)]));
accept("poly_self_intersecting", one([poly(PENTAGRAM, 10)]));
accept("dup_points_last_wins", one([BASE_POLY]), [['"points":', '"points":[[1,1]],"points":']]);
accept("mixed_box_and_poly", one([BASE_BOX, BASE_POLY, ellipse(10, 20, 30, 40, 25, true), poly(DIAMOND, 20, true)]));
const KMASK = { ...BASE_BOX, rotation: 15, keyframes: [key(1, 0, 0, 20, 20), key(3, 80, 40, 40, 60, 90, "ease-in")] };
accept("poly_with_key_mask", one([KMASK, BASE_POLY]));
accept("overlay_layer_poly", wire({ layers: [[seg(0, 4)], [masked(0, 4, [BASE_POLY], "file:///b.mp4")]] }));
accept("poly_with_look_freeze", wire({
  layers: [[seg(0, 4, "file:///a.mp4", { masks: [BASE_POLY], look: LOOK, freeze: { at: 1 } })]], luts: LUTS,
}));
accept("poly_eight_masks", one(SETS.eight_poly));
accept("poly_with_geom_opacity", wire({
  layers: [[seg(0, 4, "file:///a.mp4", { geom: { flipH: true }, masks: [BASE_POLY], keyframes: OPACITY_KEYS })]],
}));
accept("poly_on_one_segment_of_two", wire({ layers: [[seg(0, 2), masked(2, 4, [BASE_POLY])]] }));

const invalid = [];
function reject(group, id, body, replacements = [], code = "E_PLAN_INVALID") {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  assert.equal(judgeRef(json), code, `${id}: ${code}`);
  invalid.push({ id, group, code, json });
}
const MARK = "__VALUE__";
/** requires を固定し、masks の要素そのものが不正であることだけを理由にする */
const POLY_REQUIRES = ["fx.mask", FEATURE];
const bad = (masks) => wire({ layers: [[masked(0, 4, masks)]], requires: POLY_REQUIRES });

reject("keys", "poly_extra_x", bad([{ ...BASE_POLY, x: 0 }]));
reject("keys", "poly_extra_width", bad([{ ...BASE_POLY, width: 100 }]));
reject("keys", "poly_extra_rotation", bad([{ ...BASE_POLY, rotation: 15 }]));
reject("keys", "poly_extra_keyframes", bad([{ ...BASE_POLY, keyframes: [key(1, 0, 0, 20, 20)] }]));
reject("keys", "poly_extra_id", bad([{ id: "m1", ...BASE_POLY }]));
reject("keys", "poly_missing_points", bad([{ shape: "custom", feather: 0, inverted: false }]));
reject("keys", "poly_missing_feather", bad([{ shape: "custom", inverted: false, points: TRI }]));
reject("keys", "rect_with_points", wire({ layers: [[masked(0, 4, [{ ...BASE_BOX, points: TRI }])]], requires: ["fx.mask"] }));

const badPoints = (id, text) => reject("points-shape", id, bad([withPoints(MARK)]), [[`"${MARK}"`, text]]);
badPoints("points_null", "null");
badPoints("points_object", JSON.stringify({ 0: [1, 1], 1: [9, 1], 2: [5, 9] }));
badPoints("points_string", '"triangle"');
badPoints("points_empty", "[]");
badPoints("points_two", "[[1,1],[9,9]]");
badPoints("points_17", JSON.stringify(ring(17, [40])));

/** 3 点目を JSON の文字列そのままに差し替える */
const badPoint = (id, text) => reject("point", id, bad([withPoints([[50, 10], [90, 85], MARK])]), [[`"${MARK}"`, text]]);
badPoint("point_null", "null");
badPoint("point_object", '{"x":10,"y":85}');
badPoint("point_len1", "[10]");
badPoint("point_len3", "[10,85,0]");
badPoint("point_string", '["10",85]');
badPoint("point_bool", "[true,85]");
badPoint("point_nested", "[[10],85]");
badPoint("point_below", "[-0.001,85]");
badPoint("point_above", "[10,100.001]");
badPoint("point_nonfinite", "[1e999,85]");

reject("total", "total_33", bad([poly(SIXTEEN), poly(ring(14, [30])), BASE_POLY]));

reject("requires", "req_missing_poly", wire({ layers: [[masked(0, 4, [BASE_POLY])]], requires: ["fx.mask"] }));
reject("requires", "req_extra_poly", wire({ layers: [[masked(0, 4, [BASE_BOX])]], requires: ["fx.mask", FEATURE] }));
reject("requires", "req_poly_without_fx_mask", wire({ layers: [[masked(0, 4, [BASE_POLY])]], requires: [FEATURE] }));
reject("requires", "req_poly_no_masks", wire({ layers: [[seg(0, 4)]], requires: [FEATURE] }));

reject("dup", "dup_points_last_invalid", one([BASE_POLY]), [
  [`"points":${JSON.stringify(TRI)}`, `"points":${JSON.stringify(TRI)},"points":[[1,1],[9,9]]`],
]);
reject("dup", "dup_shape_last_custom_with_box_keys", wire({
  layers: [[masked(0, 4, [{ ...BASE_BOX, points: TRI }])]], requires: POLY_REQUIRES,
}), [['"shape":"rectangle"', '"shape":"rectangle","shape":"custom"']]);

reject("placement", "audio_segment_poly", wire({
  layers: [[masked(0, 4, [BASE_POLY])]],
  audioLayers: [{ id: "v1", kind: "clip", segments: [{ uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true, masks: [BASE_POLY] }] }],
}));

reject("shape", "shape_unknown", bad([{ ...BASE_POLY, shape: "polygon" }]));
reject("shape", "shape_capitalized", bad([{ ...BASE_POLY, shape: "Custom" }]));
reject("shape", "shape_number", bad([{ ...BASE_POLY, shape: 2 }]));
reject("values", "poly_feather_above", bad([{ ...BASE_POLY, feather: 50.001 }]));
reject("values", "poly_feather_below", bad([{ ...BASE_POLY, feather: -0.001 }]));
reject("values", "poly_inverted_string", bad([{ ...BASE_POLY, inverted: "false" }]));
reject("count", "poly_nine_masks", bad(Array.from({ length: 9 }, () => BASE_POLY)));

reject("version", "req_unknown_fx_mask_poly2",
  wire({ layers: [[masked(0, 4, [BASE_POLY])]], requires: ["fx.mask", FEATURE, "fx.mask.poly2"] }), [], "E_PLAN_VERSION");
reject("version", "req_unknown_fx_mask_custom",
  wire({ layers: [[masked(0, 4, [BASE_POLY])]], requires: ["fx.mask", "fx.mask.custom"] }), [], "E_PLAN_VERSION");

const v1Invalid = [];
function v1Reject(id, body) {
  const json = JSON.stringify(body);
  assert.equal(judgeRef(json), "E_PLAN_INVALID", id);
  v1Invalid.push({ id, json });
}
const v1 = (masks) => wire({ version: 1, layers: [[masked(0, 4, masks)]] });
v1Reject("v1_poly_mask", v1([BASE_POLY]));
v1Reject("v1_points_null", v1([{ ...BASE_POLY, points: null }]));
v1Reject("v1_rect_with_points", v1([{ ...BASE_BOX, points: TRI }]));
v1Reject("v1_second_element_points", v1([BASE_BOX, { ...BASE_BOX, points: [] }]));

const v1Ignored = [];
function v1Ignore(id, body) {
  const json = JSON.stringify(body);
  assert.equal(judgeRef(json), null, id);
  v1Ignored.push({ id, json });
}
v1Ignore("v1_custom_without_points", v1([{ ...BASE_BOX, shape: "custom" }]));
v1Ignore("v1_masks_not_array", v1({ points: TRI }));
v1Ignore("v1_audio_points", wire({
  version: 1, layers: [[seg(0, 4)]],
  audioLayers: [{ id: "v1", kind: "clip", segments: [{ uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true, masks: [BASE_POLY] }] }],
}));

// ---------------------------------------------------------------------------------------------
// built / builtErrors(buildRenderPlan の期待出力。§2・§5 から手で組む。lib は実行しない)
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
const vtrack = (id, clips) => ({ id, type: "video", label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false });
const soloProject = (o = {}, projectExtra = {}) => baseProject({ tracks: [vtrack("v1", [clip("c1", o)])], ...projectExtra });
const TONE = "file:///tone.mp4";
const FB = "file:///b.mp4";

const vseg = (clipId, uri, start, end, sourceIn, sourceOut, speed = 1, extra = {}) => ({
  clipId, uri, start, end, sourceIn, sourceOut, speed, fit: "contain", ...extra,
});
const aseg = (uri, start, end, sourceIn, sourceOut) => ({ uri, start, end, sourceIn, sourceOut, speed: 1, gain: 1, preservePitch: true });
const alayer = (id, segments) => ({ id, kind: "clip", segments });

function plan({ requires, durationSec, videoLayers, audioLayers, luts }) {
  const head = { width: 1920, height: 1080 };
  const tail = { audioSampleRate: 48000, audioChannels: 2, durationSec, background: [0, 0, 0, 1] };
  const output = luts
    ? { ...head, fps: 30, videoCodec: "h264", videoBitrate: 8000000, audioBitrate: 192000, ...tail }
    : { ...head, videoBitrate: 8000000, audioBitrate: 192000, fps: 30, videoCodec: "h264", ...tail };
  return {
    version: requires.length > 0 ? 2 : 1,
    ...(requires.length > 0 ? { requires } : {}),
    output, videoLayers, audioLayers, texts: [],
    ...(luts ? { luts } : {}),
  };
}
const soloPlan = (requires, extra = {}) => plan({
  requires, durationSec: 4,
  videoLayers: [{ id: "v1", segments: [vseg("c1", TONE, 0, 4, 0, 4, 1, extra)] }],
  audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)])],
});

const built = [];
function addBuilt(id, project, expectedPlan, options) {
  built.push({ id, project, settings: SETTINGS, ...(options ? { options } : {}), json: JSON.stringify(expectedPlan) });
}

const EDITOR_TRI = editorPoly(TRIANGLE);
const EDITOR_RECT = editorMask();
const EDITOR_TURNED = editorMask({ rotation: 15 });
const WIRE_TURNED = { ...WIRE_RECT, rotation: 15 };
const POLY_ONLY = ["fx.mask", FEATURE];

addBuilt("poly_only", soloProject({ masks: [EDITOR_TRI] }), soloPlan(POLY_ONLY, { masks: [WIRE_TRI] }));
addBuilt("rect_and_poly", soloProject({ masks: [EDITOR_RECT, EDITOR_TRI] }), soloPlan(POLY_ONLY, { masks: [WIRE_RECT, WIRE_TRI] }));
addBuilt(
  "poly_flip_keymask",
  soloProject({ isFlippedH: true, masks: [EDITOR_TURNED, EDITOR_TRI] }),
  soloPlan(["fx.mask", FEATURE, "geom.flip", "key.mask"], { geom: { flipH: true }, masks: [WIRE_TURNED, WIRE_TRI] }),
);
{
  const legacy = editorMask({ shape: "custom" }, "c");
  addBuilt("legacy_custom_skipped", soloProject({ masks: [legacy, EDITOR_RECT] }), soloPlan(["fx.mask"], { masks: [WIRE_RECT] }));
  assert.equal(built.at(-1).json, maskV2.built.find((b) => b.id === "custom_skipped").json, "legacy_custom_skipped は mask-v2 と同じ JSON");
}
addBuilt("omit_poly_only_v1", soloProject({ masks: [EDITOR_TRI] }), soloPlan([]), { omit: [FEATURE] });
addBuilt("omit_poly_keeps_rect", soloProject({ masks: [EDITOR_RECT, EDITOR_TRI] }), soloPlan(["fx.mask"], { masks: [WIRE_RECT] }), { omit: [FEATURE] });
assert.equal(built.at(-1).json, maskV2.built.find((b) => b.id === "base_rect_default").json, "omit_poly_keeps_rect は mask-v2 と同じ JSON");
addBuilt(
  "omit_key_mask_keeps_poly",
  soloProject({ masks: [EDITOR_TURNED, EDITOR_TRI] }),
  soloPlan(POLY_ONLY, { masks: [WIRE_RECT, WIRE_TRI] }),
  { omit: ["key.mask"] },
);
addBuilt("omit_fx_mask", soloProject({ masks: [EDITOR_RECT, EDITOR_TRI] }), soloPlan([]), { omit: ["fx.mask"] });
addBuilt(
  "overlay_poly",
  baseProject({ tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: FB, masks: [EDITOR_TRI] })])] }),
  plan({
    requires: ["fx.mask", FEATURE, "layer.multi"], durationSec: 4,
    videoLayers: [
      { id: "v1", segments: [vseg("c1", TONE, 0, 4, 0, 4)] },
      { id: "v2", segments: [vseg("c2", FB, 0, 4, 0, 4, 1, { masks: [WIRE_TRI] })] },
    ],
    audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)]), alayer("v2", [aseg(FB, 0, 4, 0, 4)])],
  }),
);
// look 分割 + freeze(freeze.at = 2)。run の区切りと freeze の付き方は mask-keyframe-v1 の look_split_freeze と同じ形
const warmLayer = { id: "w", label: "調整 w", startTime: 1, endTime: 3, isVisible: true, filter: { id: "warm", name: "warm", intensity: 40 }, colorAdjustments: ZERO10 };
addBuilt(
  "look_split_freeze_poly",
  soloProject({ freezeFrameAt: 2, masks: [EDITOR_TRI] }, { adjustmentLayers: [warmLayer] }),
  plan({
    requires: ["fx.mask", FEATURE, "look.lut33", "time.freeze"], durationSec: 4, luts: LUTS,
    videoLayers: [{
      id: "v1",
      segments: [
        vseg("c1", TONE, 0, 1, 0, 4, 1, { masks: [WIRE_TRI] }),
        vseg("c1", TONE, 1, 3, 1, 4, 1, { masks: [WIRE_TRI], look: LOOK, freeze: { at: 2 } }),
        vseg("c1", TONE, 3, 4, 2, 4, 1, { masks: [WIRE_TRI], freeze: { at: 3 } }),
      ],
    }],
    audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)])],
  }),
);
// 速度ランプ: piece 列は mask-v2.json の ramp_pieces のまま、masks と requires だけを差し替える
{
  const source = maskV2.built.find((b) => b.id === "ramp_pieces");
  const expected = JSON.parse(source.json);
  expected.requires = POLY_ONLY;
  for (const s of expected.videoLayers[0].segments) s.masks = [WIRE_TRI];
  const project = JSON.parse(JSON.stringify(source.project));
  project.tracks[0].clips[0].masks = [EDITOR_TRI];
  addBuilt("ramp_pieces_poly", project, expected);
}
addBuilt(
  "timeline_offset_poly",
  baseProject({ tracks: [vtrack("v1", [clip("c1"), clip("c2", { sourceUri: FB, timelineOffset: 4, masks: [EDITOR_TRI] })])] }),
  plan({
    requires: POLY_ONLY, durationSec: 8,
    videoLayers: [{ id: "v1", segments: [vseg("c1", TONE, 0, 4, 0, 4), vseg("c2", FB, 4, 8, 0, 4, 1, { masks: [WIRE_TRI] })] }],
    audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4), aseg(FB, 4, 8, 0, 4)])],
  }),
);

const builtErrors = [];
function addBuiltError(id, project, code, options) {
  builtErrors.push({ id, project, settings: SETTINGS, ...(options ? { options } : {}), code });
}
const nGon = (n, id) => editorPoly(ring(n, [40]), {}, id);
const manyKeys = (count) => Array.from({ length: count }, (_, i) => editorKey(i / 100));
addBuiltError("points_17", soloProject({ masks: [nGon(17, "a")] }), "MASK_POINT_LIMIT");
addBuiltError("total_33", soloProject({ masks: [nGon(16, "a"), nGon(14, "b"), nGon(3, "c")] }), "MASK_POINT_LIMIT");
addBuiltError("nine_masks_with_poly",
  soloProject({ masks: [...Array.from({ length: 8 }, (_, i) => editorMask({}, `m${i}`)), EDITOR_TRI] }), "MASK_LIMIT");
addBuiltError("mask_limit_before_point_limit",
  soloProject({ masks: Array.from({ length: 9 }, (_, i) => nGon(17, `p${i}`)) }), "MASK_LIMIT");
addBuiltError("keyframe_limit_before_point_limit",
  soloProject({ masks: [editorMask({ keyframes: manyKeys(257) }), nGon(17, "a")] }), "MASK_KEYFRAME_LIMIT");

// ---------------------------------------------------------------------------------------------
// raster[](rect は canvas 内の左上原点の画素矩形。A = rect の幅 / 高さ)
// ---------------------------------------------------------------------------------------------

const raster = [];
function addRaster(id, group, canvas, r, masks, source) {
  assert(canvas[0] <= 32 && canvas[1] <= 16, `${id}: canvas`);
  const [x, y, w, h] = r;
  assert(x >= 0 && y >= 0 && x + w <= canvas[0] && y + h <= canvas[1], `${id}: rect`);
  assert(source.slice(0, 3).every((c) => c <= source[3]), `${id}: premultiplied`);
  const A = w / h;
  const alpha = [];
  const gpu = [];
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const u = (i + 0.5) / w;
      const v = (j + 0.5) / h;
      assert(safeSample(masks, u, v, 0, A), `${id}: (${i}, ${j}) が辺のごく近傍`);
      alpha.push(alphaRef(masks, u, v, 0, A));
      gpu.push(masks.every((m) => m.feather !== 0 || probeRef(m, u, v, A).D * h >= 0.25));
    }
  }
  assert(gpu.filter(Boolean).length >= (w * h) / 2, `${id}: GPU で比較できる画素が半分以上`);
  assert(alpha.some((a) => a > 0.5) && alpha.some((a) => a < 0.01), `${id}: 内と外の両方がある`);
  raster.push({ id, group, canvas, rect: r, masks, source, alpha, gpu });
}
const OPAQUE = [200, 120, 40, 255];
const TRANSLUCENT = [100, 60, 20, 128];
// 画素中心が辺に乗らないように少しずらした頂点
const R_TRI = [[51.3, 7.7], [92.3, 88.9], [8.1, 86.7]];
const R_QUAD = [[12.3, 13.9], [78.7, 9.3], [88.1, 81.7], [21.9, 90.3]];
addRaster("sharp_triangle", "sharp", [32, 16], [0, 0, 32, 16], [poly(R_TRI)], OPAQUE);
addRaster("sharp_translucent", "sharp", [32, 16], [0, 0, 32, 16], [poly(R_QUAD)], TRANSLUCENT);
addRaster("feather_quad", "feather", [32, 16], [0, 0, 32, 16], [poly(R_QUAD, 30)], OPAQUE);
addRaster("feather_max_triangle", "feather", [32, 16], [0, 0, 32, 16], [poly(R_TRI, 50)], OPAQUE);
addRaster("inverted_triangle", "inverted", [32, 16], [0, 0, 32, 16], [poly(R_TRI, 0, true)], OPAQUE);
addRaster("inverted_feather_quad", "inverted", [32, 16], [0, 0, 32, 16], [poly(R_QUAD, 20, true)], TRANSLUCENT);
addRaster("offset_triangle", "offset_rect", [32, 16], [6, 2, 12, 12], [poly(R_TRI, 25)], OPAQUE);
addRaster("offset_quad", "offset_rect", [32, 16], [15, 3, 14, 10], [poly(R_QUAD)], OPAQUE);
addRaster("concave_sharp", "concave", [32, 16], [0, 0, 32, 16], [poly(CONCAVE.map(([x, y]) => [x + 0.37, y + 0.53]))], OPAQUE);
addRaster("concave_feather", "concave", [32, 16], [4, 2, 24, 12], [poly(CONCAVE, 15)], OPAQUE);
addRaster("sixteen_sharp", "sixteen", [32, 16], [0, 0, 32, 16], [poly(ring(16, [47, 29], 11.3))], OPAQUE);
addRaster("sixteen_feather", "sixteen", [32, 16], [8, 0, 16, 16], [poly(ring(16, [48, 30], 3.1), 12)], OPAQUE);
addRaster("multi_two", "multi", [32, 16], [0, 0, 32, 16], [poly(R_QUAD, 25), poly(R_TRI, 0, true)], OPAQUE);
addRaster("multi_offset", "multi", [32, 16], [5, 1, 22, 14], [poly(R_TRI, 10), poly(R_QUAD, 40)], TRANSLUCENT);
assert(raster.filter((r) => r.group === "sixteen").every((r) => r.masks[0].points.length === 16), "sixteen は 16 点");

// ---------------------------------------------------------------------------------------------
// 自己検査
// ---------------------------------------------------------------------------------------------

assert.deepEqual([...capabilities].sort(), capabilities, "capabilities は昇順");
assert.equal(capabilities.length, 19);
assert.equal(capabilities[7], FEATURE);
for (const [name, list] of Object.entries({ uniforms, coverage, combined, normalize, built, builtErrors, raster })) {
  const ids = list.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length, `${name}: id の重複なし`);
}
const planIds = [...valid, ...invalid, ...v1Invalid, ...v1Ignored].map(({ id }) => id);
assert.equal(new Set(planIds).size, planIds.length, "plan id の重複なし");

const requireIds = (label, list, ids) => {
  for (const id of ids) assert(list.some((e) => e.id === id), `必須 ${label} ${id}`);
};
requireIds("coverage anchor", coverage.filter((e) => e.group === "anchor"), Array.from({ length: 15 }, (_, i) => `PA${i + 1}`));
for (const group of ["anchor", "grid", "ramp", "exact", "square-equal", "order", "evenodd", "degenerate"]) {
  assert(coverage.some((c) => c.group === group), `coverage group ${group}`);
}
assert(coverage.length >= 80, "coverage >= 80");
for (const row of coverage) assert(probeRef(row.mask, row.u, row.v, row.aspect).D >= 1e-6, `${row.id}: D >= 1e-6`);
requireIds("normalize", normalize, [
  "poly_basic", "poly_clamped", "poly_neg_zero", "poly_feather_clamped", "poly_ignores_box_fields", "poly_ignores_rotation_keyframes",
  "poly_17_points_kept", "points_not_array_skipped", "points_two_skipped", "point_nan_skips_mask", "point_string_skips_mask",
  "point_tuple_skips_mask", "point_null_skips_mask", "feather_nan_skipped", "legacy_custom_skipped", "mixed_order_kept",
]);
requireIds("valid", valid, [
  "poly_min3", "poly_max16", "poly_total32", "poly_bounds_0_100", "poly_neg_zero", "poly_exponent", "poly_key_order_any",
  "poly_duplicate_points", "poly_collinear", "poly_self_intersecting", "dup_points_last_wins", "mixed_box_and_poly",
  "poly_with_key_mask", "overlay_layer_poly", "poly_with_look_freeze", "poly_eight_masks",
]);
const REQUIRED_INVALID = {
  keys: [
    "poly_extra_x", "poly_extra_width", "poly_extra_rotation", "poly_extra_keyframes", "poly_extra_id", "poly_missing_points",
    "poly_missing_feather", "rect_with_points",
  ],
  "points-shape": ["points_null", "points_object", "points_string", "points_empty", "points_two", "points_17"],
  point: [
    "point_null", "point_object", "point_len1", "point_len3", "point_string", "point_bool", "point_nested", "point_below", "point_above",
    "point_nonfinite",
  ],
  total: ["total_33"],
  requires: ["req_missing_poly", "req_extra_poly", "req_poly_without_fx_mask", "req_poly_no_masks"],
  dup: ["dup_points_last_invalid", "dup_shape_last_custom_with_box_keys"],
  placement: ["audio_segment_poly"],
  version: ["req_unknown_fx_mask_poly2", "req_unknown_fx_mask_custom"],
};
for (const [group, ids] of Object.entries(REQUIRED_INVALID)) requireIds(`invalid ${group}`, invalid.filter((e) => e.group === group), ids);
requireIds("v1Invalid", v1Invalid, ["v1_poly_mask", "v1_points_null", "v1_rect_with_points", "v1_second_element_points"]);
requireIds("v1Ignored", v1Ignored, ["v1_custom_without_points", "v1_masks_not_array", "v1_audio_points"]);
for (const e of invalid) assert.equal(e.code === "E_PLAN_VERSION", e.group === "version", e.id);
requireIds("built", built, [
  "poly_only", "rect_and_poly", "poly_flip_keymask", "legacy_custom_skipped", "omit_poly_only_v1", "omit_poly_keeps_rect",
  "omit_key_mask_keeps_poly", "omit_fx_mask", "overlay_poly", "look_split_freeze_poly", "ramp_pieces_poly", "timeline_offset_poly",
]);
requireIds("builtErrors", builtErrors, [
  "points_17", "total_33", "nine_masks_with_poly", "mask_limit_before_point_limit", "keyframe_limit_before_point_limit",
]);
for (const group of ["sharp", "feather", "inverted", "offset_rect", "concave", "sixteen", "multi"]) {
  assert(raster.some((r) => r.group === group), `raster group ${group}`);
}

const file = {
  schema: 1,
  feature: FEATURE,
  source: "SPEC fx.mask.poly (R3 S6) sections 2 to 5 and 8, hand transcribed by scripts/gen-mask-poly-vectors.mjs (node built-ins only, never lib/)",
  capabilities,
  limits: { minPoints: MIN_POINTS, maxPoints: MAX_POINTS, maxSegmentPoints: MAX_SEGMENT_POINTS, maxMasks: MAX_MASKS },
  uniforms,
  coverage,
  combined,
  normalize,
  plans: { valid, invalid, v1Invalid, v1Ignored },
  built,
  builtErrors,
  raster,
};

// ---------------------------------------------------------------------------------------------
// 出力(決定的)。要素が多い配列は 1 要素 1 行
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
// plans は 2 段深い(plans.valid[] の 1 件を 1 行にする)
const entries = Object.entries(file).map(([k, v]) => `  ${JSON.stringify(k)}: ${k === "plans" ? render(v, 1, 1) : render(v, 0, 1)}`);
const content = `{\n${entries.join(",\n")}\n}\n`;
assert.deepEqual(JSON.parse(content), JSON.parse(JSON.stringify(file)), "往復");

if (check) {
  if (!existsSync(out) || readFileSync(out, "utf8") !== content) {
    console.error(`${out} differs from the regenerated vectors`);
    process.exitCode = 1;
  } else console.log(`ok: ${out} matches`);
} else {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, content);
  console.log(`wrote ${out}`);
  console.log(JSON.stringify({
    uniforms: uniforms.length, coverage: coverage.length, combined: combined.length, normalize: normalize.length,
    valid: valid.length, invalid: invalid.length, v1Invalid: v1Invalid.length, v1Ignored: v1Ignored.length,
    built: built.length, builtErrors: builtErrors.length, raster: raster.length,
  }));
}
