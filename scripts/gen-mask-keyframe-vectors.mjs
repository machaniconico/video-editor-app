#!/usr/bin/env node
// key.mask(マスクの位置・サイズ・回転のキーフレーム)の共有テストベクタ生成器。mask-keyframe-v1.json を書く。
// R3 / S6 の SPEC `key.mask` §3・§4・§5.1・§6・§8 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ とネイティブ実装は import も実行もしない。出力は決定的(乱数は使わない)。
// 例外として、既存の凍結ベクタ(読み取り専用)を参照する:
//   - mask-v2.json: built[] の base_rect_default(静的マスクの JSON が同じであること)と ramp_pieces(piece 列)
//   - look-v2.json: blobs.WARM40(LUT の実データ)
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vectorsDir = fileURLToPath(new URL("../modules/native-export/test-vectors/", import.meta.url));
let out = path.join(vectorsDir, "mask-keyframe-v1.json");
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-mask-keyframe-vectors.mjs [--out <mask-keyframe-v1.json>] [--check]");
    process.exit(2);
  }
}

// §2 D1・§6-1: 17 名・昇順。key.mask は index 8(geom.flip と key.opacity の間)
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity",
  "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const SHAPES = ["rectangle", "ellipse"];
const EASES = ["linear", "ease-in", "ease-out", "ease-in-out"];
const MAX_KEYFRAMES = 256;
const ROT_MIN = -360;
const ROT_MAX = 360;
const STATE_KEYS = ["x", "y", "width", "height", "rotation"];
const BASE_KEYS = ["shape", "x", "y", "width", "height", "feather", "inverted"];
const KF_KEYS = ["t", "x", "y", "width", "height", "rotation", "ease"];

// ---------------------------------------------------------------------------------------------
// §4 の式(独立実装・倍精度・表記どおりの順)
// ---------------------------------------------------------------------------------------------

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smooth = (t) => t * t * (3 - 2 * t);
const unzero = (v) => (v === 0 ? 0 : v);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

const pick = (source) => ({ x: source.x, y: source.y, width: source.width, height: source.height, rotation: source.rotation });

/** §4.2。戻り値は { out, exact } */
function stateRef(mask, T) {
  assert(Number.isFinite(T), "stateRef: T");
  const k = mask.keyframes;
  if (!k) return { out: pick({ ...mask, rotation: mask.rotation ?? 0 }), exact: true };
  if (T <= k[0].t) return { out: pick(k[0]), exact: true };
  const i = k.findIndex((key) => T < key.t);
  if (i === -1) return { out: pick(k[k.length - 1]), exact: true };
  const a = k[i - 1];
  const b = k[i];
  if (T === a.t) return { out: pick(a), exact: true };
  const u = (T - a.t) / (b.t - a.t);
  let e;
  if (b.ease === "linear") e = u;
  else if (b.ease === "ease-in") e = u * u;
  else if (b.ease === "ease-out") e = u * (2 - u);
  else {
    assert.equal(b.ease, "ease-in-out");
    e = u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u;
  }
  return { out: Object.fromEntries(STATE_KEYS.map((p) => [p, a[p] + (b[p] - a[p]) * e])), exact: false };
}

/** §4.3 の 8 つの数値と 2 つの真偽値 */
function uniformsRef(mask, T, A) {
  assert(Number.isFinite(A) && A > 0, "uniformsRef: A");
  const S = stateRef(mask, T).out;
  const hw = S.width / 200;
  const hh = S.height / 200;
  const cx = S.x / 100 + hw;
  const cy = S.y / 100 + hh;
  const f = mask.feather / 50;
  const theta = (S.rotation * Math.PI) / 180;
  return {
    cx, cy, hw, hh, feather: f, rc: unzero(Math.cos(theta)), rx: unzero(Math.sin(theta) / A), ry: unzero(Math.sin(theta) * A),
    ellipse: mask.shape === "ellipse", inverted: mask.inverted,
  };
}

/** §4.3 の距離 d(面積 0 は null) */
function distanceRef(mask, u, v, T, A) {
  const q = uniformsRef(mask, T, A);
  if (q.hw <= 0 || q.hh <= 0) return null;
  const du = u - q.cx;
  const dv = v - q.cy;
  const lx = du * q.rc + dv * q.rx;
  const ly = dv * q.rc - du * q.ry;
  const qx = Math.abs(lx) / q.hw;
  const qy = Math.abs(ly) / q.hh;
  return q.ellipse ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy);
}

function coverageRef(mask, u, v, T, A) {
  const f = mask.feather / 50;
  const d = distanceRef(mask, u, v, T, A);
  let s = 0;
  if (d !== null) s = f === 0 ? (d < 1 ? 1 : 0) : smooth(clamp01((1 - d) / f));
  return unzero(mask.inverted ? 1 - s : s);
}

const alphaRef = (masks, u, v, T, A) => masks.reduce((acc, m) => acc * coverageRef(m, u, v, T, A), 1);

/** fx.mask SPEC §4.2 の静的な式(回転なし)。static-equal の検算用に別に書く */
function staticCoverageRef(mask, u, v) {
  const hw = mask.width / 200;
  const hh = mask.height / 200;
  let s = 0;
  if (hw > 0 && hh > 0) {
    const qx = Math.abs(u - (mask.x / 100 + hw)) / hw;
    const qy = Math.abs(v - (mask.y / 100 + hh)) / hh;
    const d = mask.shape === "ellipse" ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy);
    const f = mask.feather / 50;
    s = f > 0 ? smooth(clamp01((1 - d) / f)) : d < 1 ? 1 : 0;
  }
  return mask.inverted ? 1 - s : s;
}

/** §4.4: feather 0 のサンプルは |d − 1| ≥ 1e-6 の点だけを載せる */
function safeSample(masks, u, v, T, A) {
  return masks.every((m) => {
    if (m.feather !== 0) return true;
    const d = distanceRef(m, u, v, T, A);
    return d === null || Math.abs(d - 1) >= 1e-6;
  });
}

const near = (got, want, tol, label) => assert(Math.abs(got - want) <= tol, `${label}: ${got} != ${want}`);

// ---------------------------------------------------------------------------------------------
// マスクの定義
// ---------------------------------------------------------------------------------------------

const mk = (shape, x, y, width, height, feather, inverted = false, extra = {}) => ({ shape, x, y, width, height, feather, inverted, ...extra });
const rect = (x, y, w, h, f = 0, inv = false, extra = {}) => mk("rectangle", x, y, w, h, f, inv, extra);
const ellipse = (x, y, w, h, f = 0, inv = false, extra = {}) => mk("ellipse", x, y, w, h, f, inv, extra);
const inverse = (m) => ({ ...m, inverted: !m.inverted });
const rot = (mask, rotation) => ({ ...mask, rotation });
const key = (t, x, y, width, height, rotation = 0, ease = "linear") => ({ t, x, y, width, height, rotation, ease });
const animated = (keyframes, base = rect(25, 25, 50, 50)) => ({ ...base, keyframes });

const ASPECTS = [["a1", 1], ["a169", 16 / 9], ["a916", 9 / 16]];

// §4.5 の状態表の K
const specK = (ease) => [key(2, 0, 0, 20, 20, 0, "linear"), key(4, 80, 40, 40, 60, 90, ease)];
const SPEC_ROWS = [
  [1, "linear", [0, 0, 20, 20, 0], true], [2, "linear", [0, 0, 20, 20, 0], true],
  [3, "linear", [40, 20, 30, 40, 45], false], [3, "ease-in", [20, 10, 25, 30, 22.5], false], [3, "ease-out", [60, 30, 35, 50, 67.5], false],
  [2.5, "ease-in-out", [10, 5, 22.5, 25, 11.25], false], [3.5, "ease-in-out", [70, 35, 37.5, 55, 78.75], false],
  [4, "linear", [80, 40, 40, 60, 90], true], [5, "linear", [80, 40, 40, 60, 90], true],
];

// ---------------------------------------------------------------------------------------------
// states[]
// ---------------------------------------------------------------------------------------------

const states = [];
function addState(id, mask, t) {
  const { out: got, exact } = stateRef(mask, t);
  states.push({ id, mask, t, out: got, exact });
}
for (const [t, ease, values, exact] of SPEC_ROWS) {
  const id = `spec_t${t}_${ease}`;
  addState(id, animated(specK(ease)), t);
  const row = states.at(-1);
  STATE_KEYS.forEach((p, i) => {
    if (exact) assert.equal(row.out[p], values[i], `§4.5 ${id} ${p}`);
    else near(row.out[p], values[i], 1e-12, `§4.5 ${id} ${p}`);
  });
  assert.equal(row.exact, exact, `§4.5 ${id} exact`);
}
const SINGLE = animated([key(2, 10, 20, 30, 40, 15, "ease-in")]);
for (const t of [0, 2, 9]) addState(`single_t${t}`, SINGLE, t);
const THREE = animated([
  key(1, 0, 0, 10, 10, -90, "ease-in"),
  key(2, 50, 20, 30, 40, 0, "linear"),
  key(5, 20, 60, 50, 20, 120, "ease-out"),
]);
// 先頭の ease は使わない: 区間 [1, 2] は終点側の linear
addState("three_first_ease_unused", THREE, 1.5);
near(states.at(-1).out.x, 25, 1e-12, "先頭の ease は使わない");
addState("three_at_first", THREE, 1);
addState("three_at_middle", THREE, 2);
addState("three_at_last", THREE, 5);
addState("three_second_span_quarter", THREE, 2.75);
addState("three_second_span_three_quarters", THREE, 4.25);
addState("three_before", THREE, -3);
addState("three_after", THREE, 100);
for (const id of ["three_at_first", "three_at_middle", "three_at_last", "three_before", "three_after"]) {
  assert.equal(states.find((s) => s.id === id).exact, true, id);
}
addState("static_rotated", rot(rect(10, 20, 30, 40, 5), 33), 7);
addState("static_unrotated", rect(10, 20, 30, 40, 5), 7);
addState("static_rotation_zero", rot(ellipse(10, 20, 30, 40), 0), 7);
const WIDTH_THROUGH_ZERO = animated([key(0, 20, 20, 40, 30, 0), key(2, 50, 20, 0, 30, 30), key(4, 20, 20, 40, 30, 60)]);
addState("width_zero_before", WIDTH_THROUGH_ZERO, 1);
addState("width_zero_at_key", WIDTH_THROUGH_ZERO, 2);
addState("width_zero_after", WIDTH_THROUGH_ZERO, 3);
assert.equal(states.at(-2).out.width, 0, "幅が 0 を通る");
addState("rotation_no_wrap", animated([key(0, 0, 0, 50, 50, 10), key(2, 0, 0, 50, 50, 350)]), 1);
assert.equal(states.at(-1).out.rotation, 180, "360 で折り返さない");
addState("rotation_full_range", animated([key(0, 0, 0, 50, 50, -360), key(4, 100, 100, 100, 100, 360)]), 3);
assert.equal(states.at(-1).out.rotation, 180);
addState("base_ignored_with_keyframes", { ...animated([key(1, 1, 2, 3, 4, 5)], rect(90, 90, 10, 10)), rotation: 200 }, 1);
assert.deepEqual(states.at(-1).out, { x: 1, y: 2, width: 3, height: 4, rotation: 5 }, "D6: keyframes があればベースは使わない");

// ---------------------------------------------------------------------------------------------
// uniforms[]
// ---------------------------------------------------------------------------------------------

const uniforms = [];
function addUniforms(id, mask, t, aspect) {
  uniforms.push({ id: `u_${id}`, mask, t, aspect, uniforms: uniformsRef(mask, t, aspect) });
}
for (const [an, A] of ASPECTS) {
  addUniforms(`static_${an}`, rect(10, 20, 30, 40, 10), 0, A);
  for (const r of [0, 30, 45, 90, -90, 180, 360, -360]) addUniforms(`rect_rot${r}_${an}`, rot(rect(20, 35, 50, 30, 25), r), 1, A);
  addUniforms(`ellipse_inverted_rot30_${an}`, rot(ellipse(10, 10, 40, 60, 50, true), 30), 0, A);
  for (const t of [0, 1.5, 2, 2.75, 5, 9]) addUniforms(`anim_t${t}_${an}`, THREE, t, A);
  addUniforms(`zero_width_${an}`, rot(rect(30, 30, 0, 40), 30), 0, A);
}
addUniforms("width_zero_at_key", WIDTH_THROUGH_ZERO, 2, 16 / 9);
for (const row of uniforms) {
  if ((row.mask.rotation ?? 0) === 0 && !row.mask.keyframes) assert(row.uniforms.rc === 1 && row.uniforms.rx === 0 && row.uniforms.ry === 0, row.id);
}

// ---------------------------------------------------------------------------------------------
// coverage[]
// ---------------------------------------------------------------------------------------------

const coverage = [];
const coverageIds = new Set();
function addCoverage(id, group, mask, t, aspect, u, v) {
  assert(!coverageIds.has(id), `coverage id 重複 ${id}`);
  coverageIds.add(id);
  assert(safeSample([mask], u, v, t, aspect), `coverage ${id}: feather 0 の境界上`);
  coverage.push({ id, group, mask, t, aspect, u, v, out: coverageRef(mask, u, v, t, aspect) });
  return coverage.at(-1).out;
}

// --- anchor: §4.5 の被覆表 ---
const A1 = rot(rect(25, 25, 50, 50), 45);
const A2 = rot(rect(40, 25, 20, 50), 90);
const A3 = rot(rect(30, 45, 40, 10), 30);
const A4 = rot(ellipse(25, 25, 50, 50, 25), 45);
const A5 = rot(rect(25, 25, 50, 50, 25), 45);
const A6 = rot(rect(30, 30, 0, 40), 30);
const W = 16 / 9;
for (const [id, mask, aspect, u, v, want, tol] of [
  ["A1a", A1, 1, 0.5, 0.2, 1, 0], ["A1b", A1, 1, 0.28, 0.28, 0, 0],
  ["A2a", A2, W, 0.5, 0.66, 1, 0], ["A2b", A2, W, 0.5, 0.69, 0, 0], ["A2c", A2, W, 0.63, 0.5, 1, 0], ["A2d", A2, W, 0.645, 0.5, 0, 0],
  ["A2a_aspect1", A2, 1, 0.5, 0.66, 0, 0], ["A2d_aspect1", A2, 1, 0.645, 0.5, 1, 0],
  ["A3a", A3, 1, 0.63, 0.575, 1, 0], ["A3b", A3, 1, 0.63, 0.425, 0, 0], ["A3c", rot(A3, -30), 1, 0.63, 0.425, 1, 0],
  ["A4", A4, 1, 0.5, 0.35, 0.896, 1e-9],
  ["A5", A5, 1, 0.5, 0.2, 0.2197194, 1e-6], ["A5_inverted", inverse(A5), 1, 0.5, 0.2, 0.7802806, 1e-6],
  ["A6", A6, W, 0.3, 0.5, 0, 0], ["A6_inverted", inverse(A6), W, 0.3, 0.5, 1, 0],
]) near(addCoverage(id, "anchor", mask, 0, aspect, u, v), want, tol, `§4.5 ${id}`);
// A1a / A1b は回転なしだと逆になる
assert.equal(staticCoverageRef(A1, 0.5, 0.2), 0);
assert.equal(staticCoverageRef(A1, 0.28, 0.28), 1);

// --- grid: 形状 × 回転 × A ---
const GRID_U = [0.13, 0.37, 0.52, 0.73];
const GRID_V = [0.27, 0.46, 0.61, 0.83];
for (const shape of SHAPES) {
  for (const r of [0, 30, 45, 90, -90, 180, 360, -360]) {
    for (const [an, A] of ASPECTS) {
      const mask = mk(shape, 20, 35, 50, 30, 0, false, { rotation: r });
      for (const u of GRID_U) {
        for (const v of GRID_V) {
          if (safeSample([mask], u, v, 0, A)) addCoverage(`grid_${shape}_rot${r}_${an}_${u}_${v}`, "grid", mask, 0, A, u, v);
        }
      }
    }
  }
}
// キーフレームを持つマスクは、指定時刻の状態で被覆が決まる
for (const [name, mask] of [["three", THREE], ["spec", animated(specK("ease-in-out"), ellipse(0, 0, 100, 100, 10))], ["zero", WIDTH_THROUGH_ZERO]]) {
  for (const t of [0, 1.5, 2, 2.75, 3.5, 6]) {
    const S = stateRef(mask, t).out;
    const cx = S.x / 100 + S.width / 200;
    const cy = S.y / 100 + S.height / 200;
    for (const [an, A] of ASPECTS) {
      for (const [pn, u, v] of [["c", cx, cy], ["r", cx + S.width / 260, cy], ["d", cx + 0.07, cy + 0.11], ["o", 0.02, 0.97]]) {
        if (safeSample([mask], u, v, t, A)) addCoverage(`grid_anim_${name}_t${t}_${an}_${pn}`, "grid", mask, t, A, u, v);
      }
    }
  }
}

// --- ramp: 回転後の局所座標の帯(d = 1 − t·f)。局所点を (u, v) へ逆写像する ---
for (const shape of SHAPES) {
  for (const feather of [5, 25, 50]) {
    for (const r of [30, 90, -45]) {
      for (const [an, A] of [ASPECTS[0], ASPECTS[1]]) {
        const mask = mk(shape, 20, 35, 50, 30, feather, false, { rotation: r });
        const q = uniformsRef(mask, 0, A);
        const s = Math.sin((r * Math.PI) / 180);
        for (const t of [0.25, 0.5, 0.75]) {
          const d = 1 - t * q.feather;
          for (const [axis, lx, ly] of [["u", d * q.hw, 0], ["v", 0, d * q.hh]]) {
            const u = q.cx + lx * q.rc - (ly * s) / A;
            const v = q.cy + lx * s * A + ly * q.rc;
            const id = `ramp_${shape}_f${feather}_rot${r}_${an}_${axis}_t${t}`;
            near(addCoverage(id, "ramp", mask, 0, A, u, v), smooth(t), 1e-9, id);
          }
        }
      }
    }
  }
}
for (const t of [0, 1.5, 3]) {
  const mask = animated(specK("ease-out"), inverse(ellipse(0, 0, 100, 100, 25)));
  const q = uniformsRef(mask, t, W);
  const s = Math.sin((stateRef(mask, t).out.rotation * Math.PI) / 180);
  const lx = (1 - 0.5 * q.feather) * q.hw;
  near(addCoverage(`ramp_anim_inverted_t${t}`, "ramp", mask, t, W, q.cx + lx * q.rc, q.cy + lx * s * W), 0.5, 1e-9, "ramp anim");
}

// --- exact: 値が厳密に 0 か 1 の点 ---
function addExact(id, mask, t, aspect, u, v, want) {
  const got = addCoverage(id, "exact", mask, t, aspect, u, v);
  assert(got === want, `exact ${id}: ${got} != ${want}`);
}
for (const shape of SHAPES) {
  for (const feather of [0, 25]) {
    for (const r of [0, 30, 90, -180]) {
      for (const [an, A] of ASPECTS) {
        const mask = mk(shape, 25, 25, 50, 50, feather, false, { rotation: r });
        const tag = `${shape}_f${feather}_rot${r}_${an}`;
        addExact(`exact_centre_${tag}`, mask, 0, A, 0.5, 0.5, 1);
        addExact(`exact_far_${tag}`, mask, 0, A, 3, -2, 0);
        addExact(`exact_far_inv_${tag}`, inverse(mask), 0, A, 3, -2, 1);
        addExact(`exact_centre_inv_${tag}`, inverse(mask), 0, A, 0.5, 0.5, 0);
      }
    }
  }
}
for (const [zn, zero] of [["w", rect(30, 30, 0, 40, 10)], ["h", ellipse(30, 30, 40, 0)], ["both", rect(30, 30, 0, 0)]]) {
  for (const r of [0, 30, 270]) {
    for (const [u, v] of [[0.3, 0.3], [0.3, 0.5], [0.9, 0.1]]) {
      addExact(`exact_area0_${zn}_rot${r}_${u}_${v}`, rot(zero, r), 0, W, u, v, 0);
      addExact(`exact_area0_inv_${zn}_rot${r}_${u}_${v}`, rot(inverse(zero), r), 0, W, u, v, 1);
    }
  }
}
addExact("exact_anim_width_zero", WIDTH_THROUGH_ZERO, 2, 1, 0.5, 0.35, 0);
addExact("exact_anim_width_zero_inv", inverse(WIDTH_THROUGH_ZERO), 2, 1, 0.5, 0.35, 1);
addExact("exact_anim_before_first", animated(specK("linear")), 0, 1, 0.1, 0.1, 1);
addExact("exact_anim_after_last", animated(specK("linear")), 10, 1, 0.1, 0.1, 0);

// --- static-equal: rotation も keyframes も無いマスク ---
const STATIC_MASKS = [
  rect(25, 25, 50, 50, 10), ellipse(25, 25, 50, 50, 10), rect(25, 25, 50, 50, 10, true), ellipse(25, 25, 50, 50, 50, true),
  rect(10, 20, 30, 40), ellipse(12.5, 0.25, 33.3, 66.6, 7.5), rect(70, 70, 100, 100, 10), rect(30, 30, 0, 40),
];
STATIC_MASKS.forEach((mask, mi) => {
  let n = 0;
  for (const [t, [an, A]] of [[0, ASPECTS[0]], [1.5, ASPECTS[1]], [86400, ASPECTS[2]], [-5, ["a235", 2.35]]]) {
    for (const [u, v] of [[0.5, 0.5], [0.725, 0.5], [0.7125, 0.5], [0.33, 0.41], [0.62, 0.59], [0.1, 0.9], [0.725, 0.2875]]) {
      if (!safeSample([mask], u, v, t, A)) continue;
      const id = `static_m${mi}_t${t}_${an}_${n++}`;
      const got = addCoverage(id, "static-equal", mask, t, A, u, v);
      assert(got === staticCoverageRef(mask, u, v), `${id}: 静的な式とビット一致する`);
    }
  }
});
for (const row of coverage) assert(safeSample([row.mask], row.u, row.v, row.t, row.aspect), row.id);

// ---------------------------------------------------------------------------------------------
// combined[]
// ---------------------------------------------------------------------------------------------

const combined = [];
function addCombined(id, masks, t, aspect, u, v) {
  assert(!combined.some((c) => c.id === id), `combined id 重複 ${id}`);
  assert(safeSample(masks, u, v, t, aspect), `combined ${id}: feather 0 の境界上`);
  combined.push({ id, masks, t, aspect, u, v, out: alphaRef(masks, u, v, t, aspect) });
}
const SETS = {
  static_and_rotated: [rect(25, 25, 50, 50, 10), rot(rect(20, 35, 50, 30, 25), 45)],
  rotated_and_animated: [rot(ellipse(10, 10, 80, 80, 25), -30), THREE],
  inverted_animated: [inverse(rot(rect(40, 40, 20, 20, 50), 15)), animated(specK("ease-in"), ellipse(0, 0, 100, 100, 50))],
  three: [rect(5, 5, 90, 90, 10), THREE, rot(ellipse(20, 10, 60, 80, 25), 90)],
  eight: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => mk(SHAPES[i % 2], 5 + i, 5, 80, 70, 10 + i, false, { rotation: i * 13 - 45 })),
};
for (const [name, masks] of Object.entries(SETS)) {
  for (const t of [0, 1.5, 2.75, 6]) {
    for (const [an, A] of [ASPECTS[0], ASPECTS[1]]) {
      [[0.5, 0.5], [0.6, 0.45], [0.33, 0.62], [0.42, 0.31]].forEach(([u, v], pi) => {
        if (safeSample(masks, u, v, t, A)) addCombined(`${name}_t${t}_${an}_p${pi}`, masks, t, A, u, v);
      });
    }
  }
}
for (const [u, v] of [[0.5, 0.5], [0.1, 0.9], [1.5, -0.25]]) addCombined(`empty_${u}_${v}`, [], 1, 16 / 9, u, v);
assert(combined.some((c) => c.out > 0 && c.out < 1), "combined に中間値がある");

// ---------------------------------------------------------------------------------------------
// normalize[](§5.1)
// ---------------------------------------------------------------------------------------------

const finite = (v) => typeof v === "number" && Number.isFinite(v);
const clampTo = (v, lo, hi) => unzero(Math.min(hi, Math.max(lo, v)));
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function normalizeRef(raw, motion) {
  if (!Array.isArray(raw)) return null;
  const kept = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    if (!SHAPES.includes(entry.shape)) continue;
    if (!["x", "y", "width", "height", "feather"].every((k) => finite(entry[k]))) continue;
    const wire = {
      shape: entry.shape, x: clampTo(entry.x, 0, 100), y: clampTo(entry.y, 0, 100), width: clampTo(entry.width, 0, 100),
      height: clampTo(entry.height, 0, 100), feather: clampTo(entry.feather, 0, 50), inverted: entry.inverted === true,
    };
    if (motion) {
      if (finite(entry.rotation)) {
        const r = clampTo(entry.rotation, ROT_MIN, ROT_MAX);
        if (r !== 0) wire.rotation = r;
      }
      if (Array.isArray(entry.keyframes)) {
        const byTime = new Map();
        for (const k of entry.keyframes) {
          if (!isObject(k)) continue;
          if (!["time", "x", "y", "width", "height"].every((p) => finite(k[p]))) continue;
          if (k.rotation !== undefined && !finite(k.rotation)) continue;
          const t = motion.offset + k.time;
          if (!(t >= 0 && t <= 86_400)) continue;
          const ease = k.easing === "ease-in" || k.easing === "ease-out" || k.easing === "ease-in-out" ? k.easing : "linear";
          byTime.set(unzero(t), {
            t: unzero(t), x: clampTo(k.x, 0, 100), y: clampTo(k.y, 0, 100), width: clampTo(k.width, 0, 100), height: clampTo(k.height, 0, 100),
            rotation: clampTo(k.rotation ?? 0, ROT_MIN, ROT_MAX), ease,
          });
        }
        if (byTime.size > 0) wire.keyframes = [...byTime.values()].sort((a, b) => a.t - b.t);
      }
    }
    kept.push(wire);
  }
  return kept.length > 0 ? kept : null;
}

/** 編集モデルのマスクとキー(id 付き) */
const editorMask = (o = {}, id = "mask_1") => ({ id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o });
const editorKey = (time, o = {}) => ({ id: `mk_${time}`, time, x: 0, y: 0, width: 20, height: 20, rotation: 0, easing: "linear", ...o });
const WIRE_A = rect(25, 25, 50, 50, 10);

const normalize = [];
function addNormalize(id, input, offset, expected) {
  assert(!normalize.some((n) => n.id === id), `normalize id 重複 ${id}`);
  const plain = JSON.parse(JSON.stringify(input));
  assert.deepEqual(plain, input, `${id}: input は JSON で表せる`);
  const got = normalizeRef(plain, { offset });
  if (expected !== undefined) assert.deepEqual(got, expected, `${id}: expected`);
  normalize.push({ id, input, offset, expected: got });
}
addNormalize("static_no_members", [editorMask()], 0, [WIRE_A]);
addNormalize("rotation_kept", [editorMask({ rotation: 15 })], 0, [rot(WIRE_A, 15)]);
addNormalize("rotation_zero_omitted", [editorMask({ rotation: 0 })], 0, [WIRE_A]);
addNormalize("rotation_clamped_high", [editorMask({ rotation: 720 })], 0, [rot(WIRE_A, 360)]);
addNormalize("rotation_clamped_low", [editorMask({ rotation: -361 })], 0, [rot(WIRE_A, -360)]);
addNormalize("rotation_fraction", [editorMask({ rotation: -12.5 })], 0, [rot(WIRE_A, -12.5)]);
for (const [name, value] of [["string", "15"], ["null", null], ["true", true], ["array", [15]], ["object", {}]]) {
  addNormalize(`rotation_${name}_ignored`, [editorMask({ rotation: value })], 0, [WIRE_A]);
}
addNormalize("keyframes_basic", [editorMask({ keyframes: [editorKey(0), editorKey(2, { x: 80, y: 40, width: 40, height: 60, rotation: 90, easing: "ease-in" })] })], 0,
  [{ ...WIRE_A, keyframes: [key(0, 0, 0, 20, 20), key(2, 80, 40, 40, 60, 90, "ease-in")] }]);
addNormalize("keyframes_offset", [editorMask({ keyframes: [editorKey(0), editorKey(2)] })], 4,
  [{ ...WIRE_A, keyframes: [key(4, 0, 0, 20, 20), key(6, 0, 0, 20, 20)] }]);
addNormalize("keyframes_sorted", [editorMask({ keyframes: [editorKey(3), editorKey(1), editorKey(2)] })], 0,
  [{ ...WIRE_A, keyframes: [key(1, 0, 0, 20, 20), key(2, 0, 0, 20, 20), key(3, 0, 0, 20, 20)] }]);
addNormalize("keyframes_duplicate_last_wins", [editorMask({ keyframes: [editorKey(1, { x: 1 }), editorKey(2), editorKey(1, { x: 9 })] })], 0,
  [{ ...WIRE_A, keyframes: [key(1, 9, 0, 20, 20), key(2, 0, 0, 20, 20)] }]);
addNormalize("keyframes_clamped", [editorMask({ keyframes: [editorKey(1, { x: -5, y: 130, width: 250, height: -1, rotation: 999 })] })], 0,
  [{ ...WIRE_A, keyframes: [key(1, 0, 100, 100, 0, 360)] }]);
addNormalize("keyframes_clamped_low_rotation", [editorMask({ keyframes: [editorKey(1, { rotation: -999 })] })], 0,
  [{ ...WIRE_A, keyframes: [key(1, 0, 0, 20, 20, -360)] }]);
{
  const k = editorKey(1);
  delete k.rotation;
  delete k.easing;
  delete k.id;
  addNormalize("keyframes_rotation_easing_missing", [editorMask({ keyframes: [k] })], 0, [{ ...WIRE_A, keyframes: [key(1, 0, 0, 20, 20)] }]);
}
for (const [name, easing, want] of [
  ["linear", "linear", "linear"], ["ease_in", "ease-in", "ease-in"], ["ease_out", "ease-out", "ease-out"], ["ease_in_out", "ease-in-out", "ease-in-out"],
  ["cubic_bezier", "cubic-bezier", "linear"], ["capital", "Ease-In", "linear"], ["empty", "", "linear"], ["number", 2, "linear"], ["null", null, "linear"],
]) addNormalize(`easing_${name}`, [editorMask({ keyframes: [editorKey(1, { easing })] })], 0, [{ ...WIRE_A, keyframes: [key(1, 0, 0, 20, 20, 0, want)] }]);
for (const field of ["time", "x", "y", "width", "height"]) {
  for (const [name, value] of [["string", "1"], ["null", null], ["missing", undefined]]) {
    const bad = editorKey(3, value === undefined ? {} : { [field]: value });
    if (value === undefined) delete bad[field];
    addNormalize(`key_${field}_${name}_skipped`, [editorMask({ keyframes: [bad, editorKey(1)] })], 0, [{ ...WIRE_A, keyframes: [key(1, 0, 0, 20, 20)] }]);
  }
}
for (const [name, value] of [["string", "90"], ["null", null], ["true", true]]) {
  addNormalize(`key_rotation_${name}_skipped`, [editorMask({ keyframes: [editorKey(3, { rotation: value }), editorKey(1)] })], 0,
    [{ ...WIRE_A, keyframes: [key(1, 0, 0, 20, 20)] }]);
}
for (const [name, element] of [["null", null], ["number", 3], ["string", "k"], ["array", [1]]]) {
  addNormalize(`key_element_${name}_skipped`, [editorMask({ keyframes: [element, editorKey(1)] })], 0, [{ ...WIRE_A, keyframes: [key(1, 0, 0, 20, 20)] }]);
}
addNormalize("key_time_out_of_range_dropped", [editorMask({ keyframes: [editorKey(-3), editorKey(-2), editorKey(1), editorKey(86_399), editorKey(86_398)] })], 2,
  [{ ...WIRE_A, keyframes: [key(0, 0, 0, 20, 20), key(3, 0, 0, 20, 20), key(86_400, 0, 0, 20, 20)] }]);
addNormalize("keyframes_all_invalid_omitted", [editorMask({ keyframes: [null, editorKey(-1)] })], 0, [WIRE_A]);
for (const [name, value] of [["empty", []], ["null", null], ["object", {}], ["string", "x"], ["number", 1]]) {
  addNormalize(`keyframes_${name}_omitted`, [editorMask({ keyframes: value })], 0, [WIRE_A]);
}
addNormalize("noop_keyframes_kept", [editorMask({ keyframes: [editorKey(0, { x: 25, y: 25, width: 50, height: 50 }), editorKey(1, { x: 25, y: 25, width: 50, height: 50 })] })], 0,
  [{ ...WIRE_A, keyframes: [key(0, 25, 25, 50, 50), key(1, 25, 25, 50, 50)] }]);
addNormalize("rotation_and_keyframes", [editorMask({ rotation: 30, keyframes: [editorKey(1)] })], 0,
  [{ ...WIRE_A, rotation: 30, keyframes: [key(1, 0, 0, 20, 20)] }]);
addNormalize("custom_with_motion_skipped", [editorMask({ shape: "custom", rotation: 10, keyframes: [editorKey(1)] })], 0, null);
addNormalize("invalid_base_with_keyframes_skipped", [editorMask({ x: "1", keyframes: [editorKey(1)] })], 0, null);
addNormalize("mixed_masks", [editorMask({}, "a"), editorMask({ shape: "ellipse", rotation: 45 }, "b"), editorMask({ keyframes: [editorKey(1)] }, "c")], 0,
  [WIRE_A, rot(ellipse(25, 25, 50, 50, 10), 45), { ...WIRE_A, keyframes: [key(1, 0, 0, 20, 20)] }]);
for (const [name, input] of [["empty", []], ["null", null], ["object", {}], ["number", 3]]) addNormalize(`not_array_${name}`, input, 0, null);
for (const row of normalize) {
  for (const m of row.expected ?? []) {
    const order = [...BASE_KEYS, ...(own(m, "rotation") ? ["rotation"] : []), ...(own(m, "keyframes") ? ["keyframes"] : [])];
    assert.deepEqual(Object.keys(m), order, `${row.id}: メンバ順`);
    for (const k of m.keyframes ?? []) assert.deepEqual(Object.keys(k), KF_KEYS, `${row.id}: キーのメンバ順`);
  }
}

// ---------------------------------------------------------------------------------------------
// plans(§6)
// ---------------------------------------------------------------------------------------------

const maskV2 = JSON.parse(readFileSync(path.join(vectorsDir, "mask-v2.json"), "utf8"));
const WARM40 = (() => {
  const blob = JSON.parse(readFileSync(path.join(vectorsDir, "look-v2.json"), "utf8")).blobs?.WARM40;
  assert(blob && typeof blob.id === "string" && typeof blob.data === "string", "look-v2.json に blobs.WARM40 がある");
  return blob;
})();
const LUTS = { [WARM40.id]: { size: 33, format: "u8rgb", data: WARM40.data } };
const LOOK = { lutId: WARM40.id };

const CH = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };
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
    if (Array.isArray(s.masks) && s.masks.some((m) => isObject(m) && usesKey(m))) set.add("key.mask");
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
    assert(text.includes(from), `${id}: replacement target ${from}`);
    assert.equal(text.split(from).length, 2, `${id}: replacement target ${from} は 1 回だけ現れる`);
    text = text.replace(from, () => to);
  }
  return text;
};

/** §6 の参照実装(masks と requires だけを検査する)。戻り値は null か エラーコード */
function judgeRef(json) {
  const plan = JSON.parse(json); // 重複メンバは最後が有効
  const invalid = "E_PLAN_INVALID";
  if (plan.version === 1) {
    for (const layer of plan.videoLayers) {
      for (const s of layer.segments) {
        if (Array.isArray(s.masks) && s.masks.some((m) => isObject(m) && usesKey(m))) return invalid;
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
      if (!Array.isArray(s.masks) || s.masks.length < 1 || s.masks.length > 8) return invalid;
      for (const m of s.masks) {
        if (!isObject(m)) return invalid;
        const want = [...BASE_KEYS, ...(own(m, "rotation") ? ["rotation"] : []), ...(own(m, "keyframes") ? ["keyframes"] : [])];
        if (Object.keys(m).sort().join() !== want.sort().join()) return invalid;
        if (!SHAPES.includes(m.shape) || typeof m.inverted !== "boolean") return invalid;
        if (!["x", "y", "width", "height"].every((p) => inRange(m[p], 0, 100)) || !inRange(m.feather, 0, 50)) return invalid;
        if (own(m, "rotation") && !inRange(m.rotation, ROT_MIN, ROT_MAX)) return invalid;
        if (!own(m, "keyframes")) continue;
        if (!Array.isArray(m.keyframes) || m.keyframes.length < 1 || m.keyframes.length > MAX_KEYFRAMES) return invalid;
        let previous = -Infinity;
        for (const k of m.keyframes) {
          if (!isObject(k) || Object.keys(k).sort().join() !== [...KF_KEYS].sort().join()) return invalid;
          if (!inRange(k.t, 0, 86_400) || k.t <= previous) return invalid;
          previous = k.t;
          if (!["x", "y", "width", "height"].every((p) => inRange(k[p], 0, 100)) || !inRange(k.rotation, ROT_MIN, ROT_MAX)) return invalid;
          if (!EASES.includes(k.ease)) return invalid;
        }
      }
    }
  }
  const used = derive(plan.videoLayers.map((l) => l.segments));
  return JSON.stringify(used) === JSON.stringify(plan.requires) ? null : invalid;
}

/** JSON.parse 後の -0 は +0 として読む */
const plusZero = (value) => {
  if (typeof value === "number") return unzero(value);
  if (Array.isArray(value)) return value.map(plusZero);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plusZero(v)]));
  return value;
};

const valid = [];
function accept(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  assert.equal(judgeRef(json), null, `${id}: valid`);
  const parsed = JSON.parse(json);
  assert(parsed.requires.includes("fx.mask") && parsed.requires.includes("key.mask"), `${id}: key.mask を使う`);
  valid.push({ id, json, expected: parsed.videoLayers.map((layer) => layer.segments.map((s) => (own(s, "masks") ? plusZero(s.masks) : null))) });
}

const BASE_MASK = rect(10, 20, 30, 40, 0);
const R15 = rot(BASE_MASK, 15);
const K1 = key(1, 0, 0, 20, 20, 0, "linear");
const K2 = key(3, 80, 40, 40, 60, 90, "ease-in");
const KMASK = { ...BASE_MASK, keyframes: [K1, K2] };
const one = (masks) => wire({ layers: [[masked(0, 4, masks)]] });

accept("rot_only", one([R15]));
accept("rot_zero", one([rot(BASE_MASK, 0)]));
accept("rot_neg_zero", one([R15]), [['"rotation":15', '"rotation":-0']]);
accept("rot_bounds", one([rot(BASE_MASK, 360), rot(ellipse(10, 20, 30, 40), -360)]));
accept("kf_single", one([{ ...BASE_MASK, keyframes: [K1] }]));
accept("kf_four_eases", one([{ ...BASE_MASK, keyframes: EASES.map((ease, i) => key(i, i * 10, 0, 20, 20, i * 5, ease)) }]));
accept("kf_256", one([{ ...BASE_MASK, keyframes: Array.from({ length: 256 }, (_, i) => key(i / 64, i % 101, 0, 20, 20, i, EASES[i % 4])) }]));
accept("kf_with_base_rotation", one([{ ...BASE_MASK, rotation: -45, keyframes: [K1, K2] }]));
accept("kf_exponent", one([{ ...BASE_MASK, keyframes: [key(1, 25, 10, 50, 50, 5)] }]), [[
  '"t":1,"x":25,"y":10,"width":50,"height":50,"rotation":5', '"t":1e0,"x":2.5e1,"y":1E1,"width":5e+1,"height":500e-1,"rotation":0.5e1',
]]);
accept("kf_neg_zero", one([{ ...BASE_MASK, keyframes: [key(0, 0, 0, 0, 0, 0)] }]), [[
  '"t":0,"x":0,"y":0,"width":0,"height":0,"rotation":0', '"t":-0,"x":-0,"y":-0.0,"width":-0,"height":-0e0,"rotation":-0',
]]);
accept("kf_key_order_any", wire({
  layers: [[seg(0, 4, "file:///a.mp4", {
    masks: [{
      keyframes: [{ ease: "linear", rotation: 0, height: 20, width: 20, y: 0, x: 0, t: 1 }, { ease: "ease-in", rotation: 90, height: 60, width: 40, y: 40, x: 80, t: 3 }],
      rotation: 15, inverted: false, feather: 0, height: 40, width: 30, y: 20, x: 10, shape: "rectangle",
    }],
  })]],
}));
accept("dup_keyframes_last_wins", one([KMASK]), [['"keyframes":[', '"keyframes":[],"keyframes":[']]);
accept("dup_rotation_last_wins", one([R15]), [['"rotation":15', '"rotation":999,"rotation":15']]);
accept("dup_inner_last_wins", one([{ ...BASE_MASK, keyframes: [key(2, 11, 12, 13, 14, 16, "ease-out")] }]), [
  ['"t":2', '"t":-1,"t":2'], ['"x":11', '"x":999,"x":11'], ['"y":12', '"y":"12","y":12'], ['"width":13', '"width":101,"width":13'],
  ['"height":14', '"height":null,"height":14'], ['"rotation":16', '"rotation":361,"rotation":16'], ['"ease":"ease-out"', '"ease":"Linear","ease":"ease-out"'],
]);
accept("mixed_static_and_animated", one([BASE_MASK, R15, KMASK]));
accept("kf_outside_segment", one([{ ...BASE_MASK, keyframes: [key(10, 0, 0, 20, 20), key(86_400, 1, 1, 20, 20)] }]));
accept("kf_with_freeze", wire({ layers: [[seg(0, 4, "file:///a.mp4", { masks: [KMASK], freeze: { at: 1 } })]] }));
accept("overlay_layer_kf", wire({ layers: [[seg(0, 4)], [masked(0, 4, [KMASK], "file:///b.mp4")]] }));
accept("kf_with_geom_opacity", wire({
  layers: [[seg(0, 4, "file:///a.mp4", { chroma: CH, geom: { flipH: true }, masks: [KMASK], keyframes: OPACITY_KEYS })]],
}));
accept("kf_with_look", wire({ layers: [[seg(0, 4, "file:///a.mp4", { masks: [KMASK], look: LOOK })]], luts: LUTS }));

const invalid = [];
function reject(group, id, body, replacements = [], code = "E_PLAN_INVALID") {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  assert.equal(judgeRef(json), code, `${id}: ${code}`);
  invalid.push({ id, group, code, json });
}
const MARK = "__VALUE__";
/** masks[0].rotation を JSON の文字列そのままに差し替える(requires は fx.mask と key.mask) */
const badRotation = (id, text) => reject("rotation", id, one([rot(BASE_MASK, MARK)]), [[`"${MARK}"`, text]]);
for (const [id, text] of [
  ["rot_null", "null"], ["rot_string", '"15"'], ["rot_bool", "true"], ["rot_array", "[15]"], ["rot_above", "360.0001"], ["rot_below", "-360.0001"],
  ["rot_nonfinite", "1e999"],
]) badRotation(id, text);

const badKeyframes = (group, id, text) => reject(group, id, one([{ ...BASE_MASK, keyframes: MARK }]), [[`"${MARK}"`, text]]);
badKeyframes("keyframes-shape", "kf_null", "null");
badKeyframes("keyframes-shape", "kf_object", JSON.stringify({ 0: K1 }));
badKeyframes("keyframes-shape", "kf_empty", "[]");
reject("keyframes-shape", "kf_257", one([{ ...BASE_MASK, keyframes: Array.from({ length: 257 }, (_, i) => key(i / 64, 0, 0, 20, 20)) }]));
badKeyframes("keyframes-shape", "kf_entry_null", "[null]");
badKeyframes("keyframes-shape", "kf_entry_array", "[[]]");
badKeyframes("keyframes-shape", "kf_entry_number", "[1]");

const withEntry = (group, id, entry) => reject(group, id, one([{ ...BASE_MASK, keyframes: [entry] }]));
for (const name of ["t", "x", "rotation", "ease"]) {
  const entry = { ...K1 };
  delete entry[name];
  withEntry("keyframe-keys", `kf_missing_${name}`, entry);
}
withEntry("keyframe-keys", "kf_extra_id", { id: "k1", ...K1 });
withEntry("keyframe-keys", "kf_segment_key_shape", { prop: "x", t: 1, v: 0.5, ease: "linear" });

/** キー要素の 1 項目を JSON の文字列そのままに差し替える */
const badValue = (id, name, text) =>
  reject("keyframe-values", id, one([{ ...BASE_MASK, keyframes: [{ ...K1, [name]: MARK }] }]), [[`"${MARK}"`, text]]);
for (const [id, name, text] of [
  ["kf_t_negative", "t", "-0.001"], ["kf_t_above", "t", "86400.001"], ["kf_t_string", "t", '"1"'], ["kf_t_bool", "t", "true"],
  ["kf_t_nonfinite", "t", "1e999"], ["kf_x_below", "x", "-0.001"], ["kf_x_above", "x", "100.001"], ["kf_y_string", "y", '"10"'],
  ["kf_width_above", "width", "100.001"], ["kf_height_bool", "height", "true"], ["kf_rot_above", "rotation", "360.0001"],
  ["kf_rot_below", "rotation", "-360.0001"], ["kf_ease_bezier", "ease", '"cubic-bezier"'], ["kf_ease_case", "ease", '"Linear"'],
  ["kf_ease_number", "ease", "1"], ["kf_ease_empty", "ease", '""'],
]) badValue(id, name, text);

reject("order", "kf_t_equal", one([{ ...BASE_MASK, keyframes: [key(2, 0, 0, 20, 20), key(2, 1, 1, 20, 20)] }]));
reject("order", "kf_t_descending", one([{ ...BASE_MASK, keyframes: [key(3, 0, 0, 20, 20), key(2, 1, 1, 20, 20)] }]));
reject("keys", "mask_extra_angle", one([{ ...BASE_MASK, angle: 5 }]));
reject("requires", "req_missing_for_rotation", wire({ layers: [[masked(0, 4, [R15])]], requires: ["fx.mask"] }));
reject("requires", "req_missing_for_keyframes", wire({ layers: [[masked(0, 4, [KMASK])]], requires: ["fx.mask"] }));
reject("requires", "req_extra_key_mask", wire({ layers: [[masked(0, 4, [BASE_MASK])]], requires: ["fx.mask", "key.mask"] }));
reject("requires", "req_key_mask_without_fx_mask", wire({ layers: [[masked(0, 4, [R15])]], requires: ["key.mask"] }));
reject("requires", "req_key_mask_no_masks", wire({ layers: [[seg(0, 4)]], requires: ["key.mask"] }));
reject("dup", "dup_keyframes_last_invalid", one([KMASK]), [[`"keyframes":${JSON.stringify(KMASK.keyframes)}`, `"keyframes":${JSON.stringify(KMASK.keyframes)},"keyframes":[]`]]);
reject("dup", "dup_rotation_last_invalid", one([R15]), [['"rotation":15', '"rotation":15,"rotation":361']]);
reject("version", "req_unknown_feature", wire({ layers: [[masked(0, 4, [KMASK])]], requires: ["fx.mask", "key.mask", "key.mask2"] }), [], "E_PLAN_VERSION");

const v1Invalid = [];
function v1Reject(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  assert.equal(judgeRef(json), "E_PLAN_INVALID", id);
  v1Invalid.push({ id, json });
}
v1Reject("v1_mask_rotation", wire({ version: 1, layers: [[masked(0, 4, [R15])]] }));
v1Reject("v1_mask_keyframes", wire({ version: 1, layers: [[masked(0, 4, [KMASK])]] }));
v1Reject("v1_mask_keyframes_null", wire({ version: 1, layers: [[masked(0, 4, [{ ...BASE_MASK, keyframes: null }])]] }));
v1Reject("v1_second_element_rotation", wire({ version: 1, layers: [[masked(0, 4, [BASE_MASK, rot(BASE_MASK, 0)])]] }));

const v1Ignored = [];
function v1Ignore(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  assert.equal(judgeRef(json), null, id);
  v1Ignored.push({ id, json });
}
v1Ignore("v1_masks_static", wire({ version: 1, layers: [[masked(0, 4, [BASE_MASK])]] }));
v1Ignore("v1_masks_not_array", wire({ version: 1, layers: [[masked(0, 4, { rotation: 15 })]] }));
v1Ignore("v1_mask_extra_angle", wire({ version: 1, layers: [[masked(0, 4, [{ ...BASE_MASK, angle: 15 }])]] }));
v1Ignore("v1_audio_mask_rotation", wire({
  version: 1, layers: [[seg(0, 4)]],
  audioLayers: [{ id: "v1", kind: "clip", segments: [{ uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true, masks: [R15] }] }],
}));

// ---------------------------------------------------------------------------------------------
// built(buildRenderPlan の期待出力。§3・§5 から手で組む。lib は実行しない)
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

// 静的のみ: mask-v2.json の base_rect_default と同じ JSON
addBuilt("static_only", soloProject({ masks: [editorMask()] }), soloPlan(["fx.mask"], { masks: [WIRE_A] }));
assert.equal(built.at(-1).json, maskV2.built.find((b) => b.id === "base_rect_default").json, "static_only は mask-v2 と同じ JSON");
addBuilt("rotation_zero_omitted", soloProject({ masks: [editorMask({ rotation: 0 })] }), soloPlan(["fx.mask"], { masks: [WIRE_A] }));
addBuilt("rotation_only", soloProject({ masks: [editorMask({ rotation: 15 })] }), soloPlan(["fx.mask", "key.mask"], { masks: [rot(WIRE_A, 15)] }));

const EDITOR_KEYS = [
  editorKey(3, { x: 80, y: 40, width: 40, height: 60, rotation: 90, easing: "ease-in" }),
  editorKey(1, { easing: "cubic-bezier" }),
];
const WIRE_KEYS_AT = (offset) => [key(offset + 1, 0, 0, 20, 20, 0, "linear"), key(offset + 3, 80, 40, 40, 60, 90, "ease-in")];
const MOVING = editorMask({ rotation: 15, keyframes: EDITOR_KEYS });
const WIRE_MOVING = { ...WIRE_A, rotation: 15, keyframes: WIRE_KEYS_AT(0) };

addBuilt("keyframes", soloProject({ masks: [MOVING] }), soloPlan(["fx.mask", "key.mask"], { masks: [WIRE_MOVING] }));
addBuilt(
  "keyframes_flip_opacity",
  soloProject({
    isFlippedH: true,
    keyframes: [
      { id: "o0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
      { id: "o1", time: 1, property: "opacity", value: 100, easing: "ease-out" },
    ],
    masks: [MOVING],
  }),
  soloPlan(["fx.mask", "geom.flip", "key.mask", "key.opacity"], { geom: { flipH: true }, masks: [WIRE_MOVING], keyframes: OPACITY_KEYS }),
);
addBuilt(
  "timeline_offset",
  baseProject({
    tracks: [vtrack("v1", [
      clip("c1"),
      clip("c2", { sourceUri: FB, timelineOffset: 4, masks: [editorMask({ keyframes: [editorKey(-5), ...EDITOR_KEYS, editorKey(9, { x: 5 })] })] }),
    ])],
  }),
  plan({
    requires: ["fx.mask", "key.mask"], durationSec: 8,
    videoLayers: [{
      id: "v1",
      segments: [
        vseg("c1", TONE, 0, 4, 0, 4),
        vseg("c2", FB, 4, 8, 0, 4, 1, { masks: [{ ...WIRE_A, keyframes: [...WIRE_KEYS_AT(4), key(13, 5, 0, 20, 20)] }] }),
      ],
    }],
    audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4), aseg(FB, 4, 8, 0, 4)])],
  }),
);
addBuilt("omit_key_mask", soloProject({ masks: [MOVING] }), soloPlan(["fx.mask"], { masks: [WIRE_A] }), { omit: ["key.mask"] });
addBuilt("omit_fx_mask", soloProject({ masks: [MOVING] }), soloPlan([]), { omit: ["fx.mask"] });
addBuilt(
  "overlay_keyframes",
  baseProject({ tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: FB, masks: [MOVING] })])] }),
  plan({
    requires: ["fx.mask", "key.mask", "layer.multi"], durationSec: 4,
    videoLayers: [
      { id: "v1", segments: [vseg("c1", TONE, 0, 4, 0, 4)] },
      { id: "v2", segments: [vseg("c2", FB, 0, 4, 0, 4, 1, { masks: [WIRE_MOVING] })] },
    ],
    audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)]), alayer("v2", [aseg(FB, 0, 4, 0, 4)])],
  }),
);
// look 分割 + freeze(freeze.at = 2)。run の区切りと freeze の付き方は BASE の出力から転記した
const warmLayer = { id: "w", label: "調整 w", startTime: 1, endTime: 3, isVisible: true, filter: { id: "warm", name: "warm", intensity: 40 }, colorAdjustments: ZERO10 };
addBuilt(
  "look_split_freeze",
  soloProject({ freezeFrameAt: 2, masks: [MOVING] }, { adjustmentLayers: [warmLayer] }),
  plan({
    requires: ["fx.mask", "key.mask", "look.lut33", "time.freeze"], durationSec: 4, luts: LUTS,
    videoLayers: [{
      id: "v1",
      segments: [
        vseg("c1", TONE, 0, 1, 0, 4, 1, { masks: [WIRE_MOVING] }),
        vseg("c1", TONE, 1, 3, 1, 4, 1, { masks: [WIRE_MOVING], look: LOOK, freeze: { at: 2 } }),
        vseg("c1", TONE, 3, 4, 2, 4, 1, { masks: [WIRE_MOVING], freeze: { at: 3 } }),
      ],
    }],
    audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)])],
  }),
);
// 速度ランプ: piece 列は mask-v2.json の ramp_pieces のまま、masks と requires だけを差し替える
{
  const source = maskV2.built.find((b) => b.id === "ramp_pieces");
  const expected = JSON.parse(source.json);
  expected.requires = ["fx.mask", "key.mask"];
  for (const s of expected.videoLayers[0].segments) s.masks = [WIRE_MOVING];
  const project = JSON.parse(JSON.stringify(source.project));
  project.tracks[0].clips[0].masks = [MOVING];
  addBuilt("ramp_pieces", project, expected);
}

// ---------------------------------------------------------------------------------------------
// 自己検査
// ---------------------------------------------------------------------------------------------

assert.deepEqual([...capabilities].sort(), capabilities, "capabilities は昇順");
assert.equal(capabilities.length, 19);
assert.equal(capabilities[10], "key.mask");
assert.equal(capabilities[11], "key.opacity");
for (const [name, list] of Object.entries({ states, uniforms, coverage, combined, normalize, built })) {
  const ids = list.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length, `${name}: id の重複なし`);
}
const planIds = [...valid, ...invalid, ...v1Invalid, ...v1Ignored].map(({ id }) => id);
assert.equal(new Set(planIds).size, planIds.length, "plan id の重複なし");

const requireIds = (label, list, ids) => {
  for (const id of ids) assert(list.some((e) => e.id === id), `必須 ${label} ${id}`);
};
requireIds("valid", valid, [
  "rot_only", "rot_zero", "rot_neg_zero", "rot_bounds", "kf_single", "kf_four_eases", "kf_256", "kf_with_base_rotation", "kf_exponent",
  "kf_neg_zero", "kf_key_order_any", "dup_keyframes_last_wins", "dup_inner_last_wins", "mixed_static_and_animated", "kf_outside_segment",
  "kf_with_freeze", "overlay_layer_kf",
]);
const REQUIRED_INVALID = {
  rotation: ["rot_null", "rot_string", "rot_bool", "rot_array", "rot_above", "rot_below", "rot_nonfinite"],
  "keyframes-shape": ["kf_null", "kf_object", "kf_empty", "kf_257", "kf_entry_null", "kf_entry_array", "kf_entry_number"],
  "keyframe-keys": ["kf_missing_t", "kf_missing_x", "kf_missing_rotation", "kf_missing_ease", "kf_extra_id", "kf_segment_key_shape"],
  "keyframe-values": [
    "kf_t_negative", "kf_t_above", "kf_t_string", "kf_t_bool", "kf_t_nonfinite", "kf_x_below", "kf_x_above", "kf_y_string", "kf_width_above",
    "kf_height_bool", "kf_rot_above", "kf_rot_below", "kf_ease_bezier", "kf_ease_case", "kf_ease_number", "kf_ease_empty",
  ],
  order: ["kf_t_equal", "kf_t_descending"],
  keys: ["mask_extra_angle"],
  requires: ["req_missing_for_rotation", "req_missing_for_keyframes", "req_extra_key_mask", "req_key_mask_without_fx_mask", "req_key_mask_no_masks"],
  dup: ["dup_keyframes_last_invalid", "dup_rotation_last_invalid"],
  version: ["req_unknown_feature"],
};
for (const [group, ids] of Object.entries(REQUIRED_INVALID)) requireIds(`invalid ${group}`, invalid.filter((e) => e.group === group), ids);
requireIds("v1Invalid", v1Invalid, ["v1_mask_rotation", "v1_mask_keyframes", "v1_mask_keyframes_null", "v1_second_element_rotation"]);
requireIds("v1Ignored", v1Ignored, ["v1_masks_static", "v1_masks_not_array", "v1_mask_extra_angle", "v1_audio_mask_rotation"]);
for (const e of invalid) assert.equal(e.code === "E_PLAN_VERSION", e.group === "version", e.id);
assert(states.length >= 16, "states >= 16");
assert(coverage.length >= 60, "coverage >= 60");
for (const group of ["anchor", "grid", "ramp", "exact", "static-equal"]) assert(coverage.some((c) => c.group === group), `coverage group ${group}`);
assert(built.length >= 6, "built >= 6");

const file = {
  schema: 1,
  feature: "key.mask",
  source: "SPEC key.mask (R3 S6) sections 3 to 6 and 8, hand transcribed by scripts/gen-mask-keyframe-vectors.mjs (node built-ins only, never lib/)",
  capabilities,
  limits: { maxKeyframes: MAX_KEYFRAMES, rotationMin: ROT_MIN, rotationMax: ROT_MAX },
  eases: EASES,
  states,
  uniforms,
  coverage,
  combined,
  normalize,
  plans: { valid, invalid, v1Invalid, v1Ignored },
  built,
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
    states: states.length, uniforms: uniforms.length, coverage: coverage.length, combined: combined.length, normalize: normalize.length,
    valid: valid.length, invalid: invalid.length, v1Invalid: v1Invalid.length, v1Ignored: v1Ignored.length, built: built.length,
  }));
}
