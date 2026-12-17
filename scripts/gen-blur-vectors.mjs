#!/usr/bin/env node
// fx.blur(ガウスぼかし・モザイク)の共有テストベクタ生成器。blur-v1.json を書く。
// R3 / S6 の SPEC `fx.blur` §2〜§3・§5・§7 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ とネイティブ実装は import も実行もしない。出力は決定的(乱数は使わない)。
// 例外として、既存の凍結ベクタ(読み取り専用)を参照する:
//   - mask-v2.json: built[](ramp / look 分割 / freeze / chroma+blend の run 列と出力の形)
//   - look-v2.json: blobs.WARM40(LUT の実データ)
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vectorsDir = fileURLToPath(new URL("../modules/native-export/test-vectors/", import.meta.url));
let out = path.join(vectorsDir, "blur-v1.json");
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-blur-vectors.mjs [--out <blur-v1.json>] [--check]");
    process.exit(2);
  }
}

// §2.1: 19 名・昇順。fx.blur は index 4
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip",
  "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade",
  "trans.motion",
];
const FEATURE = "fx.blur";
const GAUSS_TAPS = [1, 6, 15, 20, 15, 6, 1];
const GAUSS_DENOMINATOR = 4096;
const GAUSS_STEP_DIVISOR = 10000;
const MOSAIC_BLOCK_DIVISOR = 1000;
const MOSAIC_MIN_BLOCK = 2;
const MODES = ["gaussian", "mosaic"];
const TARGETS = ["clip", "mask"];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);
const smooth = (t) => t * t * (3 - 2 * t);
const unzero = (v) => (v === 0 ? 0 : v);
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const near = (got, want, tol, label) => assert(Math.abs(got - want) <= tol, `${label}: ${got} != ${want}`);
const isPoly = (m) => isObject(m) && m.shape === "custom";
const copy = (v) => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------------------------------
// §3 の式(独立実装・倍精度・表記どおりの演算順)
// ---------------------------------------------------------------------------------------------

const gaussianStepRef = (intensity, W, H) => (intensity * Math.min(W, H)) / GAUSS_STEP_DIVISOR;
const mosaicBlockRef = (intensity, W, H) =>
  Math.max(MOSAIC_MIN_BLOCK, Math.floor((intensity * Math.min(W, H)) / MOSAIC_BLOCK_DIVISOR + 0.5));
const clampQx = (x, W) => Math.min(Math.max(x, 0.5), Math.max(0.5, W - 0.5));

function mosaicSampleRef(x, y, B, W, H) {
  return [
    Math.min(Math.floor(x / B) * B + Math.floor(B / 2) + 0.5, Math.max(0.5, W - 0.5)),
    Math.min(Math.floor(y / B) * B + Math.floor(B / 2) + 0.5, Math.max(0.5, H - 0.5)),
  ];
}

function gaussianRef(sample, x, y, s, W, H) {
  const acc = [0, 0, 0, 0];
  for (let j = -3; j <= 3; j++) {
    for (let i = -3; i <= 3; i++) {
      const weight = GAUSS_TAPS[i + 3] * GAUSS_TAPS[j + 3];
      const S = sample(clampQx(x + i * s, W), clampQx(y + j * s, H));
      for (let c = 0; c < 4; c++) acc[c] += weight * S[c];
    }
  }
  return acc.map((v) => v / GAUSS_DENOMINATOR);
}

function mosaicRef(sample, x, y, B, W, H) {
  const [cx, cy] = mosaicSampleRef(x, y, B, W, H);
  return sample(cx, cy);
}

/** §3.4 target:"mask" */
function mixRef(original, fx, m) {
  const a = original[3];
  const f = fx[3] > 0 ? [0, 1, 2].map((c) => fx[c] * (a / fx[3])) : [0, 0, 0];
  return [...[0, 1, 2].map((c) => original[c] * (1 - m) + f[c] * m), a];
}

/** §5.2 bilinearSampler */
function bilinearRef(bytes, W, H) {
  const texel = (x, y, c) => bytes[(clamp(y, 0, H - 1) * W + clamp(x, 0, W - 1)) * 4 + c] / 255;
  const lerp = (a, b, t) => a + (b - a) * t;
  return (x, y) => {
    const fx = x - 0.5;
    const fy = y - 0.5;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    return [0, 1, 2, 3].map((c) =>
      lerp(lerp(texel(x0, y0, c), texel(x0 + 1, y0, c), tx), lerp(texel(x0, y0 + 1, c), texel(x0 + 1, y0 + 1, c), tx), ty));
  };
}

// --- テストパターン(§7) ---
function patternBytes(name, W, H) {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const at = (y * W + x) * 4;
      let rgba;
      if (name === "P_FLAT") rgba = [200, 100, 50, 255];
      else {
        const rgb = [(37 * x + 11 * y) % 256, (5 * x + 59 * y) % 256, (x * y + 3 * x + 7 * y) % 256];
        if (name === "P_OPAQUE") rgba = [...rgb, 255];
        else {
          assert.equal(name, "P_ALPHA");
          const a = [255, 128, 0][(Math.floor(x / 8) + Math.floor(y / 8)) % 3];
          rgba = [...rgb.map((c) => Math.floor((c * a) / 255 + 0.5)), a];
        }
      }
      data.set(rgba, at);
    }
  }
  return data;
}
const samplers = new Map();
function samplerOf(pattern, W, H) {
  const key = `${pattern}:${W}x${H}`;
  if (!samplers.has(key)) samplers.set(key, bilinearRef(patternBytes(pattern, W, H), W, H));
  return samplers.get(key);
}
const toByte = (v) => Math.min(255, Math.max(0, Math.floor(v * 255 + 0.5)));

// --- 既存マスク(fx.mask / fx.mask.poly / key.mask)の被覆 ---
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
  return Object.fromEntries(["x", "y", "width", "height", "rotation"].map((p) => [p, a[p] + (b[p] - a[p]) * e]));
}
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
  return { d: mask.shape === "ellipse" ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy), hw, hh };
}
function boxCoverageRef(mask, u, v, T, A) {
  const f = mask.feather / 50;
  const found = boxDistanceRef(mask, u, v, T, A);
  let s = 0;
  if (found !== null) s = f === 0 ? (found.d < 1 ? 1 : 0) : smooth(clamp01((1 - found.d) / f));
  return unzero(mask.inverted ? 1 - s : s);
}
function polyProbeRef(mask, u, v, A) {
  const a = mask.points.map(([x, y]) => [(x / 100) * A, y / 100]);
  const xs = mask.points.map(([x]) => x);
  const ys = mask.points.map(([, y]) => y);
  const R = Math.min(((Math.max(...xs) - Math.min(...xs)) / 100) * A, (Math.max(...ys) - Math.min(...ys)) / 100) / 2;
  const band = (mask.feather / 50) * R;
  const px = u * A;
  const py = v;
  let inside = false;
  let D = Infinity;
  for (let i = 0; i < a.length; i++) {
    const [ax, ay] = a[i];
    const [bx, by] = a[(i + 1) % a.length];
    if (ay > py !== by > py && px < ax + ((py - ay) / (by - ay)) * (bx - ax)) inside = !inside;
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
  return { inside, D, band };
}
function polyCoverageRef(mask, u, v, A) {
  const { inside, D, band } = polyProbeRef(mask, u, v, A);
  const s = inside ? (band > 0 ? smooth(clamp01(D / band)) : 1) : 0;
  return unzero(mask.inverted ? 1 - s : s);
}
const coverageRef = (mask, u, v, T, A) => (isPoly(mask) ? polyCoverageRef(mask, u, v, A) : boxCoverageRef(mask, u, v, T, A));
const alphaRef = (masks, u, v, T, A) => (masks ?? []).reduce((acc, m) => acc * coverageRef(m, u, v, T, A), 1);

/** feather 0 の境界から 0.25 px 以上離れている(GPU の float32 と比較できる) */
function hardEdgeSafe(masks, x, y, t, W, H) {
  const u = x / W;
  const v = y / H;
  const A = W / H;
  return (masks ?? []).every((m) => {
    if (m.feather !== 0) return true;
    if (isPoly(m)) return polyProbeRef(m, u, v, A).D * H >= 0.25;
    const found = boxDistanceRef(m, u, v, t, A);
    return found === null || Math.abs(found.d - 1) * Math.min(found.hw * W, found.hh * H) >= 0.25;
  });
}

const fxRef = (sample, blur, x, y, W, H) => (blur.mode === "gaussian"
  ? gaussianRef(sample, x, y, gaussianStepRef(blur.intensity, W, H), W, H)
  : mosaicRef(sample, x, y, mosaicBlockRef(blur.intensity, W, H), W, H));

/** §3.5 の 4〜5 段。x, y は D 左上を原点とする連続座標 */
function pixelRef(sample, blur, masks, x, y, t, W, H) {
  const fx = fxRef(sample, blur, x, y, W, H);
  const M = alphaRef(masks, x / W, y / H, t, W / H);
  return blur.target === "mask" ? mixRef(sample(x, y), fx, M) : fx.map((c) => c * M);
}

// ---------------------------------------------------------------------------------------------
// scalars[] / points[]
// ---------------------------------------------------------------------------------------------

const scalars = [];
function addScalar(id, mode, intensity, width, height, want) {
  const expected = (mode === "gaussian" ? gaussianStepRef : mosaicBlockRef)(intensity, width, height);
  assert.equal(expected, want, `scalar ${id}`);
  scalars.push({ id, mode, intensity, width, height, expected });
}
addScalar("s_gauss_100_160x100", "gaussian", 100, 160, 100, 1);
addScalar("s_gauss_50_200x320", "gaussian", 50, 200, 320, 1);
addScalar("s_gauss_37p5_100x100", "gaussian", 37.5, 100, 100, 0.375);
addScalar("s_gauss_100_1920x1080", "gaussian", 100, 1920, 1080, 10.8);
addScalar("s_gauss_portrait_1080x1920", "gaussian", 50, 1080, 1920, 5.4);
addScalar("s_gauss_fractional_rect", "gaussian", 33.3, 641.5, 359.25, (33.3 * 359.25) / 10000);
addScalar("s_mosaic_100_160x100", "mosaic", 100, 160, 100, 10);
addScalar("s_mosaic_25_100x100", "mosaic", 25, 100, 100, 3);
addScalar("s_mosaic_24p9_100x100", "mosaic", 24.9, 100, 100, 2);
addScalar("s_mosaic_1_100x100", "mosaic", 1, 100, 100, 2);
addScalar("s_mosaic_100_1920x1080", "mosaic", 100, 1920, 1080, 108);
addScalar("s_mosaic_fractional_rect", "mosaic", 50, 641.5, 359.25, 18);

const points = [];
function addPoint(id, x, y, block, width, height, want) {
  const expected = mosaicSampleRef(x, y, block, width, height);
  assert.deepEqual(expected, want, `point ${id}`);
  points.push({ id, x, y, block, width, height, expected });
}
addPoint("p_first", 0.5, 0.5, 10, 160, 100, [5.5, 5.5]);
addPoint("p_block_edge_left", 9.5, 9.5, 10, 160, 100, [5.5, 5.5]);
addPoint("p_block_edge_right", 10.5, 10.5, 10, 160, 100, [15.5, 15.5]);
addPoint("p_odd_block", 12.5, 17.5, 5, 160, 100, [12.5, 17.5]);
addPoint("p_even_block", 7.5, 3.5, 4, 160, 100, [6.5, 2.5]);
addPoint("p_partial_last_x", 164.5, 50.5, 10, 165, 105, [164.5, 55.5]);
addPoint("p_partial_last_y", 80.5, 103.5, 10, 165, 105, [85.5, 104.5]);
addPoint("p_last_pixel", 159.5, 99.5, 7, 160, 100, [157.5, 99.5]);
addPoint("p_block_larger_than_picture", 1.5, 0.5, 108, 40, 30, [39.5, 29.5]);
addPoint("p_one_pixel_picture", 0.5, 0.5, 2, 1, 1, [0.5, 0.5]);

// ---------------------------------------------------------------------------------------------
// kernel[](x, y は連続座標 q)
// ---------------------------------------------------------------------------------------------

const kernel = [];
function addKernel(id, pattern, width, height, mode, intensity, x, y) {
  const sample = samplerOf(pattern, width, height);
  const expected = fxRef(sample, { mode, intensity }, x, y, width, height);
  kernel.push({ id, pattern, width, height, mode, intensity, x, y, expected });
  return expected;
}
{
  const flat = addKernel("k_gauss_flat_identity", "P_FLAT", 160, 100, "gaussian", 100, 80.5, 50.5);
  [200, 100, 50, 255].forEach((c, i) => near(flat[i], c / 255, 1e-12, "k_gauss_flat_identity は定数"));
}
addKernel("k_gauss_center", "P_OPAQUE", 160, 100, "gaussian", 100, 80.5, 50.5);
addKernel("k_gauss_corner_clamp", "P_OPAQUE", 160, 100, "gaussian", 100, 0.5, 0.5);
addKernel("k_gauss_edge_clamp", "P_OPAQUE", 160, 100, "gaussian", 100, 159.5, 50.5);
addKernel("k_gauss_bottom_right_clamp", "P_OPAQUE", 160, 100, "gaussian", 100, 159.5, 99.5);
addKernel("k_gauss_fractional_step", "P_OPAQUE", 160, 100, "gaussian", 37.5, 41.5, 23.5);
addKernel("k_gauss_alpha_pattern", "P_ALPHA", 160, 100, "gaussian", 100, 16.5, 8.5);
addKernel("k_gauss_portrait", "P_OPAQUE", 100, 160, "gaussian", 80, 49.5, 101.5);
addKernel("k_gauss_one_pixel_high", "P_OPAQUE", 40, 1, "gaussian", 100, 20.5, 0.5);
const k_center = addKernel("k_mosaic_center", "P_OPAQUE", 160, 100, "mosaic", 100, 80.5, 50.5);
assert.deepEqual(k_center, samplerOf("P_OPAQUE", 160, 100)(85.5, 55.5), "k_mosaic_center はブロック中心");
const k_uniform = addKernel("k_mosaic_block_uniform", "P_OPAQUE", 160, 100, "mosaic", 100, 20.5, 30.5);
const k_peer = addKernel("k_mosaic_block_uniform_peer", "P_OPAQUE", 160, 100, "mosaic", 100, 29.5, 39.5);
assert.deepEqual(k_uniform, k_peer, "同一ブロックは同値");
addKernel("k_mosaic_partial_last", "P_OPAQUE", 165, 105, "mosaic", 95, 160.5, 100.5);
addKernel("k_mosaic_alpha_pattern", "P_ALPHA", 160, 100, "mosaic", 80, 17.5, 9.5);

// ---------------------------------------------------------------------------------------------
// mix[]
// ---------------------------------------------------------------------------------------------

const mix = [];
function addMix(id, original, fx, m) {
  const expected = mixRef(original, fx, m);
  assert(expected[3] === original[3], `mix ${id}: alpha`);
  mix.push({ id, original, fx, m, expected });
  return expected;
}
assert.deepEqual(addMix("m_zero_identity", [0.25, 0.5, 0.75, 1], [0.9, 0.1, 0.2, 1], 0), [0.25, 0.5, 0.75, 1]);
assert.deepEqual(addMix("m_one_opaque", [0.25, 0.5, 0.75, 1], [0.9, 0.1, 0.2, 1], 1), [0.9, 0.1, 0.2, 1]);
addMix("m_half_opaque", [0.25, 0.5, 0.75, 1], [0.9, 0.1, 0.2, 1], 0.5);
addMix("m_alpha_preserved", [0.1, 0.2, 0.3, 0.5], [0.4, 0.6, 0.2, 0.8], 1);
addMix("m_alpha_preserved_partial", [0.1, 0.2, 0.3, 0.5], [0.05, 0.1, 0.15, 0.25], 0.352);
assert.deepEqual(addMix("m_fx_alpha_zero", [0.4, 0.2, 0.1, 0.5], [0, 0, 0, 0], 0.75), [0.1, 0.05, 0.025, 0.5]);
assert.deepEqual(addMix("m_orig_alpha_zero", [0, 0, 0, 0], [0.3, 0.2, 0.1, 0.6], 1), [0, 0, 0, 0]);

// ---------------------------------------------------------------------------------------------
// マスクの定義
// ---------------------------------------------------------------------------------------------

const box = (shape, x, y, width, height, feather = 0, inverted = false, extra = {}) =>
  ({ shape, x, y, width, height, feather, inverted, ...extra });
const rect = (x, y, w, h, f = 0, inv = false, extra = {}) => box("rectangle", x, y, w, h, f, inv, extra);
const ellipse = (x, y, w, h, f = 0, inv = false, extra = {}) => box("ellipse", x, y, w, h, f, inv, extra);
const poly = (pts, feather = 0, inverted = false) => ({ shape: "custom", feather, inverted, points: pts.map((p) => [...p]) });
const key = (t, x, y, width, height, rotation = 0, ease = "linear") => ({ t, x, y, width, height, rotation, ease });
const TRI = [[50, 10], [90, 85], [10, 85]];
const R_TRI = [[51.3, 7.7], [92.3, 88.9], [8.1, 86.7]];
const MOVING = rect(10, 20, 30, 40, 10, false, { keyframes: [key(0, 10, 20, 30, 40), key(1, 60, 30, 30, 40)] });

// ---------------------------------------------------------------------------------------------
// pixel[](x, y は画素。参照する連続座標は画素中心 x + 0.5, y + 0.5)
// ---------------------------------------------------------------------------------------------

const G = (intensity, target) => ({ mode: "gaussian", intensity, ...(target ? { target } : {}) });
const Mz = (intensity, target) => ({ mode: "mosaic", intensity, ...(target ? { target } : {}) });

const pixel = [];
function addPixel(id, pattern, blur, masks, t, x, y, expectM) {
  const width = 160;
  const height = 100;
  const sample = samplerOf(pattern, width, height);
  const m = alphaRef(masks, (x + 0.5) / width, (y + 0.5) / height, t, width / height);
  if (expectM === "one") assert.equal(m, 1, `pixel ${id}: m`);
  else if (expectM === "zero") assert.equal(m, 0, `pixel ${id}: m`);
  else assert(m > 0.02 && m < 0.98, `pixel ${id}: m = ${m} は中間値`);
  const expected = pixelRef(sample, blur, masks, x + 0.5, y + 0.5, t, width, height);
  pixel.push({ id, pattern, width, height, blur, masks, t, x, y, expected });
  return { expected, original: sample(x + 0.5, y + 0.5) };
}
addPixel("x_clip_nomask", "P_OPAQUE", G(100), [], 0, 80, 50, "one");
addPixel("x_clip_rect_cut", "P_ALPHA", G(100), [rect(25, 25, 50, 50, 25)], 0, 48, 50, "mid");
addPixel("x_clip_inverted_cut", "P_ALPHA", G(100), [rect(25, 25, 50, 50, 25, true)], 0, 48, 50, "mid");
addPixel("x_mask_rect_inside", "P_OPAQUE", G(100, "mask"), [rect(25, 25, 50, 50)], 0, 80, 50, "one");
{
  const { expected, original } = addPixel("x_mask_rect_outside", "P_OPAQUE", G(100, "mask"), [rect(25, 25, 50, 50)], 0, 10, 8, "zero");
  assert.deepEqual(expected, original, "m = 0 は元画素");
}
addPixel("x_mask_rect_feather", "P_OPAQUE", G(100, "mask"), [rect(25, 25, 50, 50, 20)], 0, 45, 50, "mid");
addPixel("x_mask_ellipse", "P_OPAQUE", G(100, "mask"), [ellipse(25, 20, 50, 60, 25)], 0, 50, 50, "mid");
addPixel("x_mask_poly", "P_OPAQUE", G(100, "mask"), [poly(TRI, 25)], 0, 80, 75, "mid");
addPixel("x_mask_inverted", "P_OPAQUE", G(100, "mask"), [ellipse(25, 20, 50, 60, 25, true)], 0, 50, 50, "mid");
addPixel("x_mask_two_masks", "P_OPAQUE", G(100, "mask"), [rect(25, 25, 50, 50, 20), ellipse(25, 20, 50, 60, 25)], 0, 55, 50, "mid");
addPixel("x_mask_keyframed_t0", "P_OPAQUE", G(100, "mask"), [MOVING], 0, 40, 40, "one");
addPixel("x_mask_keyframed_t1", "P_OPAQUE", G(100, "mask"), [MOVING], 1, 40, 40, "zero");
addPixel("x_mask_rotated", "P_OPAQUE", G(100, "mask"), [rect(30, 35, 40, 30, 20, false, { rotation: 30 })], 0, 60, 40, "mid");
{
  // (63, 48) は α = 255 / 128 / 0 の帯の境目の近く。C_fx.a と元の α が異なる
  const masks = [rect(25, 25, 50, 50, 25)];
  const { expected, original } = addPixel("x_mask_alpha_pattern", "P_ALPHA", G(100, "mask"), masks, 0, 48, 48, "mid");
  const fx = fxRef(samplerOf("P_ALPHA", 160, 100), G(100), 48.5, 48.5, 160, 100);
  assert(original[3] > 0 && Math.abs(fx[3] - original[3]) > 1e-3, "再正規化を通る画素");
  assert(expected[3] === original[3], "alpha は元のまま");
}
addPixel("x_mosaic_mask_rect", "P_OPAQUE", Mz(100, "mask"), [rect(25, 25, 50, 50, 20)], 0, 46, 52, "mid");
addPixel("x_mosaic_clip_cut", "P_OPAQUE", Mz(100), [ellipse(25, 20, 50, 60, 25)], 0, 50, 50, "mid");
addPixel("x_gauss_frac_mask_poly_inverted", "P_ALPHA", G(37.5, "mask"), [poly(R_TRI, 30, true)], 0, 80, 75, "mid");

// ---------------------------------------------------------------------------------------------
// normalize[](§2.3)
// ---------------------------------------------------------------------------------------------

/** JSON に書けない値(NaN / ±Infinity / -0)は {"$number": "..."} で書く */
const encode = (value) => {
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $number: "NaN" };
    if (value === Infinity) return { $number: "Infinity" };
    if (value === -Infinity) return { $number: "-Infinity" };
    if (Object.is(value, -0)) return { $number: "-0" };
    return value;
  }
  if (Array.isArray(value)) return value.map(encode);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)]));
  return value;
};

function normalizeRef(raw, hasMasks) {
  if (!isObject(raw)) return null;
  const { mode, intensity } = raw;
  if (!MODES.includes(mode)) return null;
  if (!finite(intensity) || intensity <= 0) return null;
  const target = raw.target === "mask" ? "mask" : "clip";
  if (target === "mask" && !hasMasks) return null;
  return { mode, intensity: Math.min(100, intensity), ...(target === "mask" ? { target } : {}) };
}

const normalize = [];
function addNormalize(id, raw, hasMasks, want) {
  const expected = normalizeRef(raw, hasMasks);
  assert.deepEqual(expected, want, `normalize ${id}`);
  normalize.push({ id, raw: encode(raw), hasMasks, expected });
}
const BASE = { mode: "gaussian", intensity: 50 };
addNormalize("n_gauss_clip", { ...BASE, target: "clip" }, false, BASE);
addNormalize("n_target_omitted", { mode: "mosaic", intensity: 25 }, true, { mode: "mosaic", intensity: 25 });
addNormalize("n_target_unknown_is_clip", { ...BASE, target: "region" }, false, BASE);
addNormalize("n_target_null_is_clip", { ...BASE, target: null }, true, BASE);
addNormalize("n_target_number_is_clip", { ...BASE, target: 1 }, true, BASE);
addNormalize("n_over_100_clamped", { mode: "mosaic", intensity: 250 }, false, { mode: "mosaic", intensity: 100 });
addNormalize("n_exact_100", { mode: "mosaic", intensity: 100 }, false, { mode: "mosaic", intensity: 100 });
addNormalize("n_fractional", { mode: "gaussian", intensity: 37.5 }, false, { mode: "gaussian", intensity: 37.5 });
addNormalize("n_tiny", { mode: "gaussian", intensity: 0.001 }, false, { mode: "gaussian", intensity: 0.001 });
addNormalize("n_mask_with_masks", { ...BASE, target: "mask" }, true, { ...BASE, target: "mask" });
addNormalize("n_extra_members_dropped", { id: "b1", radius: 3, target: "mask", intensity: 50, mode: "gaussian" }, true,
  { ...BASE, target: "mask" });
addNormalize("n_mask_without_masks", { ...BASE, target: "mask" }, false, null);
addNormalize("n_zero", { mode: "gaussian", intensity: 0 }, false, null);
addNormalize("n_negative_zero", { mode: "gaussian", intensity: -0 }, false, null);
addNormalize("n_negative", { mode: "gaussian", intensity: -1 }, false, null);
addNormalize("n_nan", { mode: "gaussian", intensity: Number.NaN }, false, null);
addNormalize("n_infinity", { mode: "gaussian", intensity: Number.POSITIVE_INFINITY }, false, null);
addNormalize("n_negative_infinity", { mode: "gaussian", intensity: Number.NEGATIVE_INFINITY }, false, null);
addNormalize("n_string_intensity", { mode: "gaussian", intensity: "50" }, false, null);
addNormalize("n_missing_intensity", { mode: "gaussian" }, false, null);
addNormalize("n_missing_mode", { intensity: 50 }, false, null);
addNormalize("n_bad_mode", { mode: "box", intensity: 50 }, false, null);
addNormalize("n_mode_capitalized", { mode: "Gaussian", intensity: 50 }, false, null);
addNormalize("n_null", null, true, null);
addNormalize("n_array", ["gaussian", 50], true, null);
addNormalize("n_string", "gaussian", true, null);
addNormalize("n_number", 50, true, null);

// ---------------------------------------------------------------------------------------------
// valid[] / invalid[](§2.4 のネイティブ parser)
// ---------------------------------------------------------------------------------------------

const maskV2 = JSON.parse(readFileSync(path.join(vectorsDir, "mask-v2.json"), "utf8"));
const WARM40 = (() => {
  const blob = JSON.parse(readFileSync(path.join(vectorsDir, "look-v2.json"), "utf8")).blobs?.WARM40;
  assert(blob && typeof blob.id === "string" && typeof blob.data === "string", "look-v2.json に blobs.WARM40 がある");
  return blob;
})();
const LUTS = { [WARM40.id]: { size: 33, format: "u8rgb", data: WARM40.data } };
const LOOK = { lutId: WARM40.id };
const CHROMA = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };
const usesKey = (m) => own(m, "rotation") || own(m, "keyframes");

let clipSeq = 0;
const seg = (start, end, uri = "file:///a.mp4", extra = {}) => ({
  clipId: `c${++clipSeq}`, uri, start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const one = (extra) => [[seg(0, 4, "file:///a.mp4", extra)]];

function derive(layers) {
  const set = new Set();
  for (const s of layers.flat()) {
    if (typeof s.blend === "string") set.add("fx.blend");
    if (s.blur !== undefined) set.add(FEATURE);
    if (s.chroma !== undefined) set.add("fx.chroma");
    if (s.masks !== undefined) set.add("fx.mask");
    if (Array.isArray(s.masks) && s.masks.some(isPoly)) set.add("fx.mask.poly");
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
    ...(version === 2 ? { requires: requires ?? derive(layers) } : {}),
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

/** §2.4 の参照実装(blur と requires だけを検査する)。戻り値は null か エラーコード */
function judgeRef(json) {
  const plan = JSON.parse(json); // 重複メンバは最後が有効
  const invalid = "E_PLAN_INVALID";
  const videoSegments = plan.videoLayers.flatMap((l) => l.segments);
  const audioSegments = plan.audioLayers.flatMap((l) => l.segments);
  if (plan.version === 1) return [...videoSegments, ...audioSegments].some((s) => own(s, "blur")) ? invalid : null;
  if (plan.requires.some((name) => !capabilities.includes(name))) return "E_PLAN_VERSION";
  if (audioSegments.some((s) => own(s, "blur"))) return invalid;
  for (const s of videoSegments) {
    if (own(s, "masks") && (!Array.isArray(s.masks) || s.masks.length < 1)) return invalid;
    if (!own(s, "blur")) continue;
    const b = s.blur;
    if (!isObject(b)) return invalid;
    const members = Object.keys(b).sort().join();
    if (members !== "intensity,mode" && members !== "intensity,mode,target") return invalid;
    if (!MODES.includes(b.mode)) return invalid;
    if (!finite(b.intensity) || !(b.intensity > 0 && b.intensity <= 100)) return invalid;
    if (own(b, "target") && !TARGETS.includes(b.target)) return invalid;
    if (b.target === "mask" && !own(s, "masks")) return invalid;
  }
  const used = derive(plan.videoLayers.map((l) => l.segments));
  return JSON.stringify(used) === JSON.stringify([...plan.requires].sort()) ? null : invalid;
}

const valid = [];
function accept(id, body, { layer = 0, segment = 0, replacements = [] } = {}) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  assert.equal(judgeRef(json), null, `${id}: valid`);
  const blur = JSON.parse(json).videoLayers[layer].segments[segment].blur;
  assert(blur, `${id}: blur がある`);
  valid.push({
    id, plan: json, layer, segment,
    expected: { mode: blur.mode, intensity: blur.intensity, target: blur.target ?? "clip" },
  });
}

const RECT = rect(10, 20, 30, 40, 0);
const ELLIPSE = ellipse(10, 20, 30, 40, 25, true);
const POLY = poly(TRI, 10);
const KEYED = rect(10, 20, 30, 40, 0, false, { rotation: 15, keyframes: [key(1, 0, 0, 20, 20), key(3, 80, 40, 40, 60, 90, "ease-in")] });
const G50 = { mode: "gaussian", intensity: 50 };
const region = (mode, intensity) => ({ mode, intensity, target: "mask" });

accept("v_gauss_clip", wire({ layers: one({ blur: G50 }) }));
accept("v_explicit_clip", wire({ layers: one({ blur: { ...G50, target: "clip" } }) }));
accept("v_mosaic", wire({ layers: one({ blur: { mode: "mosaic", intensity: 37.5 } }) }));
accept("v_clip_with_masks", wire({ layers: one({ masks: [RECT], blur: G50 }) }));
accept("v_mask_rect", wire({ layers: one({ masks: [RECT], blur: region("gaussian", 50) }) }));
accept("v_mask_ellipse", wire({ layers: one({ masks: [ELLIPSE], blur: region("mosaic", 25) }) }));
accept("v_mask_poly", wire({ layers: one({ masks: [POLY], blur: region("gaussian", 75) }) }));
accept("v_mask_keyframed", wire({ layers: one({ masks: [KEYED, POLY], blur: region("mosaic", 80) }) }));
accept("v_intensity_100", wire({ layers: one({ blur: { mode: "mosaic", intensity: 100 } }) }));
accept("v_intensity_tiny", wire({ layers: one({ blur: { mode: "gaussian", intensity: 0.001 } }) }));
accept("v_exponent", wire({ layers: one({ blur: G50 }) }), { replacements: [['"intensity":50', '"intensity":5e1']] });
accept("v_overlay_layer", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blur: G50 })]] }), { layer: 1 });
accept("v_with_chroma_look_blend", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", {
    chroma: CHROMA, blend: "multiply", geom: { flipH: true }, masks: [RECT], blur: region("gaussian", 40), look: LOOK,
  })]],
  luts: LUTS,
}), { layer: 1 });
accept("v_second_segment", wire({ layers: [[seg(0, 2), seg(2, 4, "file:///a.mp4", { blur: { mode: "mosaic", intensity: 12 } })]] }),
  { segment: 1 });
accept("v_duplicate_last_wins", wire({ layers: one({ blur: G50 }) }), {
  replacements: [['"blur":{', '"blur":"x","blur":{'], ['"intensity":50', '"intensity":999,"intensity":50']],
});
accept("v_member_order", wire({ layers: one({ masks: [RECT], blur: { target: "mask", intensity: 30, mode: "mosaic" } }) }));

const invalid = [];
function reject(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  assert.equal(judgeRef(json), "E_PLAN_INVALID", `${id}: E_PLAN_INVALID`);
  invalid.push({ id, plan: json, code: "E_PLAN_INVALID" });
}
const MARK = "__VALUE__";
/** requires を固定し、blur の値そのものが不正であることだけを理由にする */
const bad = (blur, extra = {}, requires = [FEATURE]) => wire({ layers: one({ ...extra, blur }), requires });
const badText = (id, text) => reject(id, bad(MARK), [[`"${MARK}"`, text]]);
const audioSeg = (extra) => ({
  uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true, ...extra,
});
const audio = (extra) => [{ id: "v1", kind: "clip", segments: [audioSeg(extra)] }];

reject("i_v1_video", wire({ version: 1, layers: one({ blur: G50 }) }));
reject("i_v1_video_null", wire({ version: 1, layers: one({ blur: null }) }));
reject("i_v1_audio", wire({ version: 1, layers: one({}), audioLayers: audio({ blur: G50 }) }));
reject("i_v2_audio", wire({ layers: one({ blur: G50 }), audioLayers: audio({ blur: G50 }) }));
reject("i_requires_missing", wire({ layers: one({ masks: [RECT], blur: G50 }), requires: ["fx.mask"] }));
reject("i_requires_extra", wire({ layers: one({ masks: [RECT] }), requires: [FEATURE, "fx.mask"] }));
badText("i_null", "null");
badText("i_array", "[]");
badText("i_string", '"gaussian"');
badText("i_number", "1");
badText("i_boolean", "true");
reject("i_mode_missing", bad({ intensity: 50 }));
reject("i_mode_unknown", bad({ mode: "box", intensity: 50 }));
reject("i_mode_capitalized", bad({ mode: "Gaussian", intensity: 50 }));
reject("i_mode_number", bad({ mode: 1, intensity: 50 }));
reject("i_intensity_missing", bad({ mode: "gaussian" }));
reject("i_intensity_zero", bad({ mode: "gaussian", intensity: 0 }));
badText("i_intensity_negative_zero", '{"mode":"gaussian","intensity":-0}');
reject("i_intensity_negative", bad({ mode: "gaussian", intensity: -1 }));
reject("i_intensity_over", bad({ mode: "gaussian", intensity: 100.001 }));
badText("i_intensity_overflow", '{"mode":"gaussian","intensity":1e999}');
reject("i_intensity_string", bad({ mode: "gaussian", intensity: "50" }));
reject("i_intensity_bool", bad({ mode: "gaussian", intensity: true }));
reject("i_intensity_null", bad({ mode: "gaussian", intensity: null }));
reject("i_target_unknown", bad({ ...G50, target: "region" }));
reject("i_target_null", bad({ ...G50, target: null }));
reject("i_target_number", bad({ ...G50, target: 1 }));
reject("i_target_mask_no_masks", bad({ ...G50, target: "mask" }));
reject("i_target_mask_empty_masks", bad({ ...G50, target: "mask" }, { masks: [] }, [FEATURE, "fx.mask"]));
reject("i_extra_member", bad({ ...G50, radius: 1 }));
reject("i_duplicate_last_invalid", wire({ layers: one({ blur: G50 }) }), [['"intensity":50', '"intensity":50,"intensity":0']]);
reject("i_second_segment_invalid", wire({
  layers: [[seg(0, 2, "file:///a.mp4", { blur: G50 }), seg(2, 4, "file:///a.mp4", { blur: { mode: "gaussian", intensity: 101 } })]],
}));

// ---------------------------------------------------------------------------------------------
// built[](buildRenderPlan の期待出力。§2.2・§2.3 から手で組む。lib は実行しない)
// ---------------------------------------------------------------------------------------------

const T0 = "2026-01-01T00:00:00.000Z";
const TONE = "file:///tone.mp4";
const FB = "file:///b.mp4";
const baseProject = (o = {}) => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [], ...o,
});
const clip = (id, o = {}) => ({
  id, sourceUri: TONE, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const vtrack = (id, clips, o = {}) =>
  ({ id, type: "video", label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, ...o });
const soloProject = (o = {}) => baseProject({ tracks: [vtrack("v1", [clip("c1", o)])] });
const vseg = (clipId, uri, start, end, sourceIn, sourceOut, speed = 1, extra = {}) => ({
  clipId, uri, start, end, sourceIn, sourceOut, speed, fit: "contain", ...extra,
});
const aseg = (uri, start, end, sourceIn, sourceOut) => ({ uri, start, end, sourceIn, sourceOut, speed: 1, gain: 1, preservePitch: true });
const alayer = (id, segments) => ({ id, kind: "clip", segments });
function plan({ requires, durationSec, videoLayers, audioLayers }) {
  return {
    version: requires.length > 0 ? 2 : 1,
    ...(requires.length > 0 ? { requires } : {}),
    output: {
      width: 1920, height: 1080, videoBitrate: 8000000, audioBitrate: 192000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec, background: [0, 0, 0, 1],
    },
    videoLayers, audioLayers, texts: [],
  };
}
const soloPlan = (requires, extra = {}) => plan({
  requires, durationSec: 4,
  videoLayers: [{ id: "v1", segments: [vseg("c1", TONE, 0, 4, 0, 4, 1, extra)] }],
  audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)])],
});

const editorMask = (o = {}, id = "mask_1") => ({ id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o });
const editorPoly = (pts, o = {}, id = "poly_1") =>
  ({ id, shape: "custom", inverted: false, feather: 10, x: 0, y: 0, width: 100, height: 100, points: pts.map(([x, y]) => ({ x, y })), ...o });
const WIRE_RECT = rect(25, 25, 50, 50, 10);
const WIRE_TRI = poly(TRI, 10);
const EDITOR_RECT = editorMask();
const EDITOR_TRI = editorPoly(TRI);
const EDITOR_TURNED = editorMask({ rotation: 15 });
/** 編集モデルの ClipBlur */
const cb = (mode, intensity, target = "clip") => ({ mode, intensity, target });

const built = [];
function addBuilt(id, project, expectedPlan, omit = []) {
  assert(!built.some((b) => b.id === id), `built id 重複 ${id}`);
  built.push({ id, project, omit, planJson: JSON.stringify(expectedPlan) });
}

addBuilt("b_clip", soloProject({ blur: cb("gaussian", 50) }), soloPlan([FEATURE], { blur: G50 }));
addBuilt("b_clip_clamped", soloProject({ blur: cb("mosaic", 250) }), soloPlan([FEATURE], { blur: { mode: "mosaic", intensity: 100 } }));
addBuilt("b_clip_with_masks", soloProject({ masks: [EDITOR_RECT], blur: cb("mosaic", 25) }),
  soloPlan([FEATURE, "fx.mask"], { masks: [WIRE_RECT], blur: { mode: "mosaic", intensity: 25 } }));
addBuilt("b_region", soloProject({ masks: [EDITOR_RECT], blur: cb("gaussian", 60, "mask") }),
  soloPlan([FEATURE, "fx.mask"], { masks: [WIRE_RECT], blur: region("gaussian", 60) }));
addBuilt("b_region_rect_and_poly", soloProject({ masks: [EDITOR_RECT, EDITOR_TRI], blur: cb("mosaic", 60, "mask") }),
  soloPlan([FEATURE, "fx.mask", "fx.mask.poly"], { masks: [WIRE_RECT, WIRE_TRI], blur: region("mosaic", 60) }));
addBuilt("b_region_no_masks", soloProject({ blur: cb("gaussian", 50, "mask") }), soloPlan([]));
addBuilt("b_region_only_poly_omit_poly", soloProject({ masks: [EDITOR_TRI], blur: cb("gaussian", 50, "mask") }),
  soloPlan([]), ["fx.mask.poly"]);
addBuilt("b_region_omit_fx_mask", soloProject({ masks: [EDITOR_RECT], blur: cb("gaussian", 50, "mask") }), soloPlan([]), ["fx.mask"]);
addBuilt("b_region_omit_key_mask", soloProject({ masks: [EDITOR_TURNED], blur: cb("gaussian", 50, "mask") }),
  soloPlan([FEATURE, "fx.mask"], { masks: [WIRE_RECT], blur: region("gaussian", 50) }), ["key.mask"]);
addBuilt("b_omit_clip", soloProject({ masks: [EDITOR_RECT], blur: cb("gaussian", 50) }),
  soloPlan(["fx.mask"], { masks: [WIRE_RECT] }), [FEATURE]);
addBuilt("b_omit_region", soloProject({ masks: [EDITOR_TURNED, EDITOR_TRI], blur: cb("mosaic", 50, "mask") }),
  soloPlan([]), [FEATURE]);
addBuilt("b_invalid_blur_masks_cut", soloProject({ masks: [EDITOR_RECT], blur: cb("gaussian", 0, "mask") }),
  soloPlan(["fx.mask"], { masks: [WIRE_RECT] }));
addBuilt("b_overlay_layer",
  baseProject({ tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: FB, blur: cb("gaussian", 50) })])] }),
  plan({
    requires: [FEATURE, "layer.multi"], durationSec: 4,
    videoLayers: [
      { id: "v1", segments: [vseg("c1", TONE, 0, 4, 0, 4)] },
      { id: "v2", segments: [vseg("c2", FB, 0, 4, 0, 4, 1, { blur: G50 })] },
    ],
    audioLayers: [alayer("v1", [aseg(TONE, 0, 4, 0, 4)]), alayer("v2", [aseg(FB, 0, 4, 0, 4)])],
  }));
addBuilt("b_hidden_track",
  baseProject({
    tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: FB, blur: cb("gaussian", 50) })], { isHidden: true })],
  }),
  soloPlan([]));
// masks が無ければ geom の直後、keyframes より前
addBuilt("b_geom_order",
  soloProject({
    isFlippedH: true, crop: { top: 10, right: 10, bottom: 10, left: 10 }, blur: cb("mosaic", 25),
    keyframes: [
      { id: "o0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
      { id: "o1", time: 1, property: "opacity", value: 100, easing: "ease-out" },
    ],
  }),
  soloPlan([FEATURE, "geom.crop", "geom.flip", "key.opacity"], {
    geom: { crop: { t: 0.1, r: 0.1, b: 0.1, l: 0.1 }, flipH: true },
    blur: { mode: "mosaic", intensity: 25 },
    keyframes: [{ prop: "opacity", t: 0, v: 0, ease: "ease-out" }, { prop: "opacity", t: 1, v: 1, ease: "ease-out" }],
  }));

// --- 凍結済みの mask-v2.json の行に blur を足す(run の区切り・時間の値は既存の出力そのまま) ---
const frozenRow = (id) => {
  const row = maskV2.built.find((b) => b.id === id);
  assert(row, `mask-v2.json built ${id}`);
  return { project: copy(row.project), expected: JSON.parse(row.json) };
};
/** blur を keyframes / look / freeze の直前(masks か geom の直後)に入れる */
function withBlur(segment, blur) {
  const entries = Object.entries(segment);
  const at = entries.findIndex(([k]) => k === "keyframes" || k === "look" || k === "freeze");
  entries.splice(at === -1 ? entries.length : at, 0, ["blur", { ...blur }]);
  return Object.fromEntries(entries);
}
function addRequire(expected) {
  expected.requires = [...new Set([...expected.requires, FEATURE])].sort();
}
const clipOfRow = (project, id) => project.tracks.flatMap((t) => t.clips).find((c) => c.id === id);
function blurLayer(expected, index, blur) {
  expected.videoLayers[index].segments = expected.videoLayers[index].segments.map((s) => withBlur(s, blur));
}
{
  const { project, expected } = frozenRow("ramp_pieces");
  clipOfRow(project, "c1").blur = cb("mosaic", 40, "mask");
  blurLayer(expected, 0, region("mosaic", 40));
  addRequire(expected);
  addBuilt("b_ramp_pieces", project, expected);
}
{
  const { project, expected } = frozenRow("look_split_runs");
  clipOfRow(project, "c1").blur = cb("gaussian", 30);
  blurLayer(expected, 0, { mode: "gaussian", intensity: 30 });
  // レイヤー 1 は masks を外し、rebuild を masks に頼らないことを固定する
  delete clipOfRow(project, "c2").masks;
  for (const s of expected.videoLayers[1].segments) delete s.masks;
  clipOfRow(project, "c2").blur = cb("mosaic", 60);
  blurLayer(expected, 1, { mode: "mosaic", intensity: 60 });
  assert(expected.videoLayers[1].segments.some((s) => s.look), "look の run がある");
  addRequire(expected);
  addBuilt("b_look_split", project, expected);
}
for (const [id, source] of [["b_freeze", "freeze_plain"], ["b_ramp_freeze_still", "ramp_freeze_still"]]) {
  const { project, expected } = frozenRow(source);
  clipOfRow(project, "c1").blur = cb("gaussian", 45);
  blurLayer(expected, 0, { mode: "gaussian", intensity: 45 });
  assert(expected.videoLayers[0].segments.some((s) => s.freeze), `${id}: freeze がある`);
  addRequire(expected);
  addBuilt(id, project, expected);
}
{
  const { project, expected } = frozenRow("chroma_blend_geom_mask_key_order");
  const target = clipOfRow(project, "c2");
  target.blur = cb("gaussian", 20, "mask");
  target.keyframes = [{ id: "o0", time: 0, property: "opacity", value: 50, easing: "linear" }];
  const s = expected.videoLayers[1].segments[0];
  s.keyframes = [{ prop: "opacity", t: 0, v: 0.5, ease: "linear" }];
  blurLayer(expected, 1, region("gaussian", 20));
  assert.deepEqual(Object.keys(expected.videoLayers[1].segments[0]).slice(8),
    ["chroma", "blend", "geom", "masks", "blur", "keyframes"], "キー順");
  expected.requires = [...new Set([...expected.requires, FEATURE, "key.opacity"])].sort();
  addBuilt("b_with_chroma_blend_keys", project, expected);
}

// ---------------------------------------------------------------------------------------------
// raster[](等倍フィット、rect = 画像全面、恒等 transform)
// ---------------------------------------------------------------------------------------------

const raster = [];
function addRaster(id, pattern, width, height, blur, masks, tolerance) {
  const t = 0;
  const A = width / height;
  const sample = samplerOf(pattern, width, height);
  const m = (x, y) => alphaRef(masks, (x + 0.5) / width, (y + 0.5) / height, t, A);
  const W = width - 1;
  const H = height - 1;
  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2);
  const wanted = [
    // 四隅・各辺の中点・中央・内部
    [0, 0], [W, 0], [0, H], [W, H], [cx, 0], [cx, H], [0, cy], [W, cy], [cx, cy],
    [Math.floor(width * 0.3), Math.floor(height * 0.35)], [Math.floor(width * 0.62), Math.floor(height * 0.58)],
    [Math.floor(width * 0.45), Math.floor(height * 0.8)],
    [1, 1], [W - 1, 1], [1, H - 1], [W - 1, H - 1], [2, cy], [Math.floor(width * 0.77), Math.floor(height * 0.23)],
    [Math.floor(width * 0.17), Math.floor(height * 0.71)], [Math.floor(width * 0.83), Math.floor(height * 0.67)],
  ];
  if (masks.length > 0) {
    // マスク境界の内外(走査線上で被覆が 0.5 をまたぐ画素の対)と、帯の中の画素
    for (const y of [cy, Math.floor(height * 0.65), Math.floor(height * 0.35)]) {
      for (let x = 1; x < width; x++) {
        if ((m(x - 1, y) >= 0.5) !== (m(x, y) >= 0.5)) wanted.push([x - 1, y], [x, y]);
      }
      const band = Array.from({ length: width }, (_, x) => x).filter((x) => m(x, y) > 0.05 && m(x, y) < 0.95);
      if (band.length > 0) wanted.push([band[0], y], [band[Math.floor(band.length / 2)], y]);
    }
    for (const x of [cx, Math.floor(width * 0.4)]) {
      for (let y = 1; y < height; y++) {
        if ((m(x, y - 1) >= 0.5) !== (m(x, y) >= 0.5)) wanted.push([x, y - 1], [x, y]);
      }
    }
  }
  if (blur.mode === "mosaic") {
    // ブロック境界の両側と端数ブロック
    const B = mosaicBlockRef(blur.intensity, width, height);
    for (const k of [1, 3, 8]) wanted.push([B * k - 1, cy], [B * k, cy], [cx, Math.min(H, B * k) - 1], [cx, Math.min(H, B * k)]);
    wanted.push([Math.floor(W / B) * B, Math.floor(H / B) * B], [Math.floor(W / B) * B - 1, Math.floor(H / B) * B - 1]);
  }
  const seen = new Set();
  const probes = [];
  for (const [x, y] of wanted) {
    const id2 = `${x},${y}`;
    if (seen.has(id2) || x < 0 || y < 0 || x > W || y > H) continue;
    seen.add(id2);
    if (!hardEdgeSafe(masks, x + 0.5, y + 0.5, t, width, height)) continue;
    probes.push({ x, y, rgba: pixelRef(sample, blur, masks, x + 0.5, y + 0.5, t, width, height).map(toByte) });
  }
  assert(probes.length >= 16, `${id}: probes >= 16`);
  if (masks.length > 0) {
    assert(probes.some((p) => m(p.x, p.y) < 0.01) && probes.some((p) => m(p.x, p.y) > 0.99), `${id}: マスクの内外`);
    if (masks.some((mask) => mask.feather > 0)) assert(probes.some((p) => m(p.x, p.y) > 0.05 && m(p.x, p.y) < 0.95), `${id}: 帯`);
  }
  if (blur.mode === "gaussian") {
    const integral = Number.isInteger(gaussianStepRef(blur.intensity, width, height));
    assert.equal(tolerance, integral ? 1 : 2, `${id}: 許容`);
  } else assert.equal(tolerance, 1, `${id}: 許容`);
  if (id !== "r_flat_identity") {
    assert(probes.some((p) => {
      const original = sample(p.x + 0.5, p.y + 0.5).map(toByte);
      return p.rgba.some((c, i) => Math.abs(c - original[i]) > tolerance + 2);
    }), `${id}: 効果の無い実装を落とせる probe がある`);
  }
  raster.push({ id, pattern, width, height, blur, masks, t, tolerance, probes });
}
addRaster("r_gauss_int_step_clip", "P_OPAQUE", 160, 100, G(100), [], 1);
addRaster("r_gauss_clip_rect_cut", "P_OPAQUE", 160, 100, G(100), [rect(25, 25, 50, 50)], 1);
addRaster("r_gauss_mask_rect", "P_OPAQUE", 160, 100, G(100, "mask"), [rect(25, 25, 50, 50)], 1);
addRaster("r_gauss_mask_ellipse_feather", "P_OPAQUE", 160, 100, G(100, "mask"), [ellipse(15, 10, 60, 70, 30)], 1);
addRaster("r_gauss_mask_poly_inverted", "P_OPAQUE", 160, 100, G(100, "mask"), [poly(R_TRI, 0, true)], 1);
addRaster("r_mosaic_clip", "P_OPAQUE", 160, 100, Mz(100), [], 1);
addRaster("r_mosaic_mask_rect", "P_OPAQUE", 160, 100, Mz(100, "mask"), [rect(12.5, 25, 50, 50)], 1);
addRaster("r_mosaic_partial_blocks", "P_OPAQUE", 165, 105, Mz(95), [], 1);
addRaster("r_flat_identity", "P_FLAT", 160, 100, G(100), [], 1);
addRaster("r_gauss_frac_step", "P_OPAQUE", 160, 100, G(37.5), [], 2);
// s = 0.375 では α の帯の境目しか変化しないので、小数 s は 1.75 px にする
addRaster("r_gauss_alpha_pattern_mask", "P_ALPHA", 250, 250, G(70, "mask"), [rect(25, 25, 50, 50, 20)], 2);

// ---------------------------------------------------------------------------------------------
// 自己検査
// ---------------------------------------------------------------------------------------------

assert.deepEqual([...capabilities].sort(), capabilities, "capabilities は昇順");
assert.equal(capabilities.length, 19);
assert.equal(capabilities.indexOf(FEATURE), 4);
assert.equal(GAUSS_TAPS.reduce((n, a) => n + GAUSS_TAPS.reduce((k, b) => k + a * b, 0), 0), GAUSS_DENOMINATOR);

const requireIds = (label, list, ids) => {
  const present = list.map((e) => e.id);
  assert.equal(new Set(present).size, present.length, `${label}: id の重複なし`);
  for (const id of ids) assert(present.includes(id), `必須 ${label} ${id}`);
};
requireIds("scalars", scalars, [
  "s_gauss_100_160x100", "s_gauss_50_200x320", "s_gauss_37p5_100x100", "s_gauss_100_1920x1080", "s_gauss_portrait_1080x1920",
  "s_mosaic_100_160x100", "s_mosaic_25_100x100", "s_mosaic_24p9_100x100", "s_mosaic_1_100x100", "s_mosaic_100_1920x1080",
]);
requireIds("points", points, [
  "p_first", "p_block_edge_left", "p_block_edge_right", "p_odd_block", "p_even_block", "p_partial_last_x", "p_partial_last_y",
  "p_last_pixel",
]);
requireIds("kernel", kernel, [
  "k_gauss_flat_identity", "k_gauss_center", "k_gauss_corner_clamp", "k_gauss_edge_clamp", "k_gauss_fractional_step",
  "k_gauss_alpha_pattern", "k_mosaic_center", "k_mosaic_block_uniform", "k_mosaic_partial_last",
]);
requireIds("mix", mix, [
  "m_zero_identity", "m_one_opaque", "m_half_opaque", "m_alpha_preserved", "m_fx_alpha_zero", "m_orig_alpha_zero",
]);
requireIds("pixel", pixel, [
  "x_clip_nomask", "x_clip_rect_cut", "x_clip_inverted_cut", "x_mask_rect_inside", "x_mask_rect_outside", "x_mask_rect_feather",
  "x_mask_ellipse", "x_mask_poly", "x_mask_inverted", "x_mask_two_masks", "x_mask_keyframed_t0", "x_mask_keyframed_t1",
  "x_mask_rotated", "x_mask_alpha_pattern", "x_mosaic_mask_rect",
]);
requireIds("normalize", normalize, [
  "n_gauss_clip", "n_target_omitted", "n_target_unknown_is_clip", "n_over_100_clamped", "n_fractional", "n_mask_with_masks",
  "n_extra_members_dropped", "n_mask_without_masks", "n_zero", "n_negative", "n_nan", "n_infinity", "n_string_intensity",
  "n_bad_mode", "n_null", "n_array",
]);
requireIds("valid", valid, [
  "v_gauss_clip", "v_explicit_clip", "v_mosaic", "v_mask_rect", "v_mask_ellipse", "v_mask_poly", "v_mask_keyframed",
  "v_intensity_100", "v_intensity_tiny", "v_exponent", "v_overlay_layer", "v_with_chroma_look_blend", "v_duplicate_last_wins",
  "v_member_order",
]);
requireIds("invalid", invalid, [
  "i_v1_video", "i_v1_audio", "i_v2_audio", "i_requires_missing", "i_requires_extra", "i_null", "i_array", "i_string", "i_number",
  "i_mode_missing", "i_mode_unknown", "i_mode_number", "i_intensity_missing", "i_intensity_zero", "i_intensity_negative_zero",
  "i_intensity_negative", "i_intensity_over", "i_intensity_overflow", "i_intensity_string", "i_target_unknown", "i_target_null",
  "i_target_number", "i_target_mask_no_masks", "i_extra_member",
]);
requireIds("built", built, [
  "b_clip", "b_clip_with_masks", "b_region", "b_region_no_masks", "b_region_only_poly_omit_poly", "b_omit_clip", "b_omit_region",
  "b_invalid_blur_masks_cut", "b_overlay_layer", "b_ramp_pieces", "b_look_split", "b_freeze", "b_hidden_track",
  "b_with_chroma_blend_keys",
]);
requireIds("raster", raster, [
  "r_gauss_int_step_clip", "r_gauss_clip_rect_cut", "r_gauss_mask_rect", "r_gauss_mask_ellipse_feather", "r_gauss_mask_poly_inverted",
  "r_mosaic_clip", "r_mosaic_mask_rect", "r_mosaic_partial_blocks", "r_flat_identity", "r_gauss_frac_step",
  "r_gauss_alpha_pattern_mask",
]);

const file = {
  version: 1,
  feature: FEATURE,
  source: "SPEC fx.blur (R3 S6) sections 2, 3, 5 and 7, hand transcribed by scripts/gen-blur-vectors.mjs (node built-ins only, never lib/)",
  notes: {
    coordinates: "kernel[] and points[] x, y are continuous q coordinates; pixel[] and raster[] probe x, y are integer pixels, evaluated at (x + 0.5, y + 0.5)",
    built: "project and omit are the inputs of buildRenderPlan with settings {quality: 'high', fps: 30, codec: 'h264'}; planJson is JSON.stringify of the expected plan",
    nonFiniteEncoding: "normalize[].raw writes NaN / Infinity / -Infinity / -0 as {\"$number\": \"NaN\" | \"Infinity\" | \"-Infinity\" | \"-0\"}",
  },
  capabilities,
  constants: {
    gaussTaps: GAUSS_TAPS, gaussDenominator: GAUSS_DENOMINATOR, gaussStepDivisor: GAUSS_STEP_DIVISOR,
    mosaicBlockDivisor: MOSAIC_BLOCK_DIVISOR, mosaicMinBlock: MOSAIC_MIN_BLOCK,
  },
  scalars,
  points,
  kernel,
  mix,
  pixel,
  normalize,
  valid,
  invalid,
  built,
  raster,
};

// ---------------------------------------------------------------------------------------------
// 出力(決定的)。配列は 1 要素 1 行
// ---------------------------------------------------------------------------------------------

const line = ([k, v]) => {
  if (Array.isArray(v) && v.some((e) => e !== null && typeof e === "object")) {
    return `  ${JSON.stringify(k)}: [\n${v.map((e) => `    ${JSON.stringify(e)}`).join(",\n")}\n  ]`;
  }
  return `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`;
};
const content = `{\n${Object.entries(file).map(line).join(",\n")}\n}\n`;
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
    scalars: scalars.length, points: points.length, kernel: kernel.length, mix: mix.length, pixel: pixel.length,
    normalize: normalize.length, valid: valid.length, invalid: invalid.length, built: built.length, raster: raster.length,
  }));
}
