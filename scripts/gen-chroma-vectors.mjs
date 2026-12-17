#!/usr/bin/env node
// 1C(fx.chroma)の共有テストベクタ生成器。
// SPEC .omc/plans/render-plan-v2-chroma-spec.md の §3・§4・§5・§6・§11 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ とネイティブ実装は import も実行もしない。出力は決定的(乱数はシード付き)。
// 例外として、既存の凍結ベクタ look-v2.json の blobs.WARM40(LUT の実データ)を読み取り専用で参照する。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let out = fileURLToPath(new URL("../modules/native-export/test-vectors/chroma-v2.json", import.meta.url));
const lookVectorsPath = fileURLToPath(new URL("../modules/native-export/test-vectors/look-v2.json", import.meta.url));
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-chroma-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "fx.mask", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const vectorCapabilities = [...capabilities.slice(0, 4), "fx.blur", ...capabilities.slice(4, 6), "fx.mask.poly", ...capabilities.slice(6, 8), "key.mask", ...capabilities.slice(8)];

// ---------------------------------------------------------------------------------------------
// §4 の数式(独立実装・倍精度・正規化値 0〜1)
// ---------------------------------------------------------------------------------------------

const clamp01 = (x) => Math.min(1, Math.max(0, x));

function ycbcr(r, g, b) {
  const y = g + 0.299 * (r - g) + 0.114 * (b - g);
  return [y, (b - y) / 1.772, (r - y) / 1.402];
}

/** §4.2 */
function uniforms(key) {
  const [kr, kg, kb] = key.color.map((v) => v / 255);
  const [keyY, keyCb, keyCr] = ycbcr(kr, kg, kb);
  const chroma = Math.sqrt(keyCb * keyCb + keyCr * keyCr);
  const achromaticWeight = clamp01((0.08 - chroma) / (0.08 - 1 / 255));
  const lumaWeight = clamp01((0.35 - chroma) / (0.35 - 0.15));
  const neutralGain = 1 + (Math.max(0.5 / Math.max(chroma, 1e-6), 1) - 1) * (1 - lumaWeight);
  const chromaScale = (1 + 1.5 * achromaticWeight) * neutralGain;
  const similarity = key.similarity / 100;
  const smoothness = key.smoothness / 100;
  const spill = (key.spill / 100) * (1 - achromaticWeight);
  const inverseChromaSquared = spill > 0 ? 1 / (chroma * chroma) : 0;
  return {
    keyY, keyCb, keyCr, chromaScale, achromaticWeight, lumaWeight,
    similarity, smoothness, spill, inverseChromaSquared,
    redOffset: kr - keyY, greenOffset: kg - keyY, blueOffset: kb - keyY,
  };
}

/** §4.3。α と、スピル抑制後の straight RGB(0〜1)と、しきい値判定に使った d を返す */
function shadeDetail(r, g, b, u) {
  const [y, cb, cr] = ycbcr(r, g, b);
  const delta = y - u.keyY;
  const side = Math.max(delta < 0 ? u.keyY : 1 - u.keyY, 0.05);
  const gain = Math.min(2.5, u.achromaticWeight + (1 - u.achromaticWeight) / side);
  const luma = delta * gain * u.lumaWeight;
  const dcb = (cb - u.keyCb) * u.chromaScale;
  const dcr = (cr - u.keyCr) * u.chromaScale;
  const d = clamp01(Math.sqrt(dcb * dcb + dcr * dcr + luma * luma));

  let alpha;
  if (d <= u.similarity) alpha = 0;
  else if (u.smoothness === 0) alpha = 1;
  else {
    const t = clamp01((d - u.similarity) / u.smoothness);
    alpha = t * t * (3 - 2 * t);
  }

  let rgb = [r, g, b];
  if (u.spill !== 0) {
    const along = cb * u.keyCb + cr * u.keyCr;
    const across = Math.abs(cb * u.keyCr - cr * u.keyCb);
    const amount = Math.max(0, along - across) * u.inverseChromaSquared * u.spill;
    const limit = (c, o) => (o > 0 ? c / o : o < 0 ? (1 - c) / -o : Infinity);
    const scale = Math.min(amount, limit(r, u.redOffset), limit(g, u.greenOffset), limit(b, u.blueOffset));
    rgb = [
      clamp01(r - scale * u.redOffset),
      clamp01(g - scale * u.greenOffset),
      clamp01(b - scale * u.blueOffset),
    ];
  }
  return { alpha, rgb, d };
}

/** Uint8ClampedArray への代入と同じ丸め: 0〜255 に clamp し、.5 ちょうどは偶数へ */
const nearTies = [];
function u8(x, label) {
  if (!(x > 0)) return 0;
  if (x >= 255) return 255;
  const floor = Math.floor(x);
  const frac = x - floor;
  if (Math.abs(frac - 0.5) <= 1e-6) nearTies.push(`${label}: ${x}`);
  if (frac < 0.5) return floor;
  if (frac > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** lib/chroma-key.ts の applyChromaKeyRgba と同じ契約(§4.3 の注記): 入力 α=0 の画素は触らず、出力 α>0 のときだけ RGB を書き換える */
function keyBytes(rgbaIn, key, label) {
  const result = Array.from(rgbaIn);
  if (rgbaIn.length === 0 || rgbaIn.length % 4 !== 0) return result;
  const u = uniforms(key);
  for (let i = 0; i < rgbaIn.length; i += 4) {
    const a = rgbaIn[i + 3];
    if (a === 0) continue;
    const s = shadeDetail(rgbaIn[i] / 255, rgbaIn[i + 1] / 255, rgbaIn[i + 2] / 255, u);
    result[i + 3] = u8(a * s.alpha, `${label}[${i + 3}]`);
    if (result[i + 3] > 0 && u.spill > 0) {
      result[i] = u8(s.rgb[0] * 255, `${label}[${i}]`);
      result[i + 1] = u8(s.rgb[1] * 255, `${label}[${i + 1}]`);
      result[i + 2] = u8(s.rgb[2] * 255, `${label}[${i + 2}]`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// §5.1 normalizeChroma の参照(sanitizeChromaKey の規則を手で転記)
// ---------------------------------------------------------------------------------------------

const isHex = (v) => typeof v === "string" && v.length === 7 && /^#[\da-f]{6}$/i.test(v);
const hexBytes = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16));
const percent = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : fallback);
const unzero = (v) => (v === 0 ? 0 : v);

function normalizeRef(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.enabled !== true) return null;
  const keyColor = isHex(raw.keyColor) ? raw.keyColor : raw.color ?? raw.keyColor ?? "#00FF00";
  if (!isHex(keyColor)) return null;
  return {
    color: hexBytes(keyColor),
    similarity: unzero(percent(raw.similarity, 35)),
    smoothness: unzero(percent(raw.smoothness, 15)),
    spill: unzero(percent(raw.spillSuppression, 50)),
  };
}

/** JSON に書けない値(NaN / ±Infinity / -0)は {"$number": "..."} で書く */
function encodeInput(value) {
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $number: "NaN" };
    if (value === Infinity) return { $number: "Infinity" };
    if (value === -Infinity) return { $number: "-Infinity" };
    if (Object.is(value, -0)) return { $number: "-0" };
    return value;
  }
  if (Array.isArray(value)) return value.map(encodeInput);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeInput(v)]));
  return value;
}

// ---------------------------------------------------------------------------------------------
// keys
// ---------------------------------------------------------------------------------------------

const KEY_DEFS = [
  ["green_default", "#00FF00", 35, 15, 50],
  ["blue_default", "#0047FF", 35, 15, 50],
  ["magenta_default", "#FF00FF", 35, 15, 50],
  ["white_default", "#FFFFFF", 35, 15, 50],
  ["black_default", "#000000", 35, 15, 50],
  ["gray_default", "#808080", 35, 15, 50],
  ["lowchroma_graygreen", "#8A9A7B", 35, 15, 50],
  ["lowchroma_edge", "#8A988A", 35, 15, 50],
  ["luma_fade_mid", "#D0A040", 35, 15, 50],
  ["green_hard", "#00FF00", 35, 0, 50],
  ["green_zero", "#00FF00", 0, 0, 0],
  ["green_max", "#00FF00", 100, 100, 100],
  ["green_soft", "#00FF00", 20, 60, 0],
  ["green_spill100", "#00FF00", 5, 5, 100],
  ["green_fractional", "#00FF00", 12.5, 0.25, 99.999],
];

const keys = KEY_DEFS.map(([id, hex, similarity, smoothness, spill]) => {
  const chroma = { color: hexBytes(hex), similarity, smoothness, spill };
  return { id, chroma, uniforms: uniforms(chroma) };
});
const keyById = new Map(keys.map((k) => [k.id, k]));

{
  const byId = (id) => keyById.get(id).uniforms;
  const keyChroma = (id) => Math.sqrt(byId(id).keyCb ** 2 + byId(id).keyCr ** 2);
  const edge = keyChroma("lowchroma_edge");
  assert(edge > 1 / 255 && edge < 0.08, `lowchroma_edge chroma ${edge} は 1/255〜0.08 の間`);
  const mid = keyChroma("luma_fade_mid");
  assert(mid > 0.15 && mid < 0.35, `luma_fade_mid chroma ${mid} は 0.15〜0.35 の間`);
  const gg = keyChroma("lowchroma_graygreen");
  assert(gg > 1 / 255 && gg < 0.08, `lowchroma_graygreen chroma ${gg}`);
}

// ---------------------------------------------------------------------------------------------
// pixels
// ---------------------------------------------------------------------------------------------

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = rng(20261214);
const randByte = () => Math.floor(random() * 256);
const clampByte = (v) => Math.min(255, Math.max(0, v));

const LATTICE = [];
for (const r of [0, 128, 255]) for (const g of [0, 128, 255]) for (const b of [0, 128, 255]) LATTICE.push([r, g, b]);
// §13.2 の DV 8 セル
const DV_CELLS = [
  [0, 255, 0], [255, 255, 255], [40, 40, 40], [224, 172, 140],
  [150, 190, 140], [90, 160, 90], [0, 71, 255], [128, 128, 128],
];
// §4.6 の代表入力
const SPEC_REPS = [
  [120, 200, 120], [200, 120, 200], [200, 200, 200], [255, 0, 0], [170, 180, 160], [0, 0, 0], [255, 255, 255],
];

const pixels = [];
for (const key of keys) {
  const u = key.uniforms;
  const list = [key.chroma.color, [0, 0, 0], [255, 255, 255], ...LATTICE, ...DV_CELLS, ...SPEC_REPS];
  for (let n = 0; n < 8; n++) list.push([randByte(), randByte(), randByte()]);
  // キー色の近傍(遷移域とスピル域を厚くする)
  for (let n = 0; n < 12; n++) {
    list.push(key.chroma.color.map((v) => clampByte(v + Math.round((random() * 2 - 1) * 70))));
  }
  const seen = new Set();
  for (const rgb of list) {
    const tag = rgb.join(",");
    if (seen.has(tag)) continue;
    seen.add(tag);
    const s = shadeDetail(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, u);
    const isKeyColor = tag === key.chroma.color.join(",");
    // §4.5: smoothness = 0 の硬い段差は、しきい値から 1e-6 以上離れた画素だけを載せる(キー色そのものは例外)
    if (u.smoothness === 0 && !isKeyColor && Math.abs(s.d - u.similarity) < 1e-6) continue;
    const thresholds = [u.similarity, u.similarity + u.smoothness];
    const crisp = (s.alpha === 0 || s.alpha === 1) && thresholds.every((t) => Math.abs(s.d - t) >= 0.01);
    const wide = u.smoothness >= 0.2 && s.d > u.similarity && s.d < u.similarity + u.smoothness;
    pixels.push({
      id: `${key.id}_${rgb[0]}_${rgb[1]}_${rgb[2]}`,
      key: key.id,
      rgb,
      alpha: s.alpha,
      despilled: s.rgb.map((v) => v * 255),
      gpu: crisp || wide,
    });
  }
}

// §4.6 の代表値(lib を実行して得た値)と手転記の式が一致すること
{
  const near = (got, want, tol, what) => assert(Math.abs(got - want) <= tol, `${what}: ${got} vs ${want}`);
  const rows = [
    ["green_default", [0, 255, 0], 0, [74.8425, 202.3425, 74.8425]],
    ["green_default", [255, 255, 255], 1, [255, 255, 255]],
    ["green_default", [224, 172, 140], 1, [224, 172, 140]],
    ["green_default", [120, 200, 120], 0.03322002687689326, [143.48, 183.48, 143.48]],
    ["green_default", [90, 160, 90], 0.15497469717600112, [110.545, 145.545, 110.545]],
    ["green_default", [150, 190, 140], 0.6558172988110801, [160.661988, 182.498465, 150.661988]],
    ["blue_default", [0, 71, 255], 0, [35.3735, 70.8735, 162.8735]],
    ["blue_default", [128, 128, 128], 1, [128, 128, 128]],
    ["magenta_default", [200, 120, 200], 0.03322002687689354, [176.52, 136.52, 176.52]],
    ["white_default", [200, 200, 200], 0, [200, 200, 200]],
    ["white_default", [128, 128, 128], 0.9994918439558887, [128, 128, 128]],
    ["white_default", [255, 0, 0], 1, [255, 0, 0]],
    ["lowchroma_graygreen", [0, 0, 0], 1, [0, 0, 0]],
    ["lowchroma_graygreen", [255, 255, 255], 1, [255, 255, 255]],
    ["lowchroma_graygreen", [170, 180, 160], 0, [171.617155, 178.248959, 164.77484]],
  ];
  for (const [keyId, rgb, alpha, despilled] of rows) {
    const p = pixels.find((entry) => entry.key === keyId && entry.rgb.join(",") === rgb.join(","));
    assert(p, `§4.6 pixel ${keyId} ${rgb}`);
    near(p.alpha, alpha, 1e-9, `${p.id} alpha`);
    p.despilled.forEach((v, i) => near(v, despilled[i], 1e-5, `${p.id} despilled[${i}]`));
  }
}

// ---------------------------------------------------------------------------------------------
// bytes
// ---------------------------------------------------------------------------------------------

const bytes = [];
function addBytes(id, keyId, rgbaIn) {
  const key = keyById.get(keyId);
  assert(key, id);
  bytes.push({ id, key: keyId, rgbaIn, rgbaOut: keyBytes(rgbaIn, key.chroma, id) });
}

// 長さが 4 の倍数でない入力と空入力(コピーがそのまま返る)
addBytes("empty_green", "green_default", []);
addBytes("len1_green", "green_default", [0]);
addBytes("len2_green", "green_default", [0, 255]);
addBytes("len3_green", "green_default", [1, 2, 3]);
addBytes("len5_green", "green_default", [0, 255, 0, 255, 9]);
addBytes("len7_soft", "green_soft", [0, 255, 0, 255, 120, 200, 120]);
addBytes("len9_blue", "blue_default", [0, 71, 255, 255, 128, 128, 128, 255, 7]);

// §4.6 の α=255 入力(lib の applyChromaKeyRgba の出力をそのまま転記した期待値)
{
  const spec = [
    ["green_default", [0, 255, 0, 255], [0, 255, 0, 0]],
    ["green_default", [255, 255, 255, 255], [255, 255, 255, 255]],
    ["green_default", [224, 172, 140, 255], [224, 172, 140, 255]],
    ["green_default", [120, 200, 120, 255], [143, 183, 143, 8]],
    ["green_default", [90, 160, 90, 255], [111, 146, 111, 40]],
    ["green_default", [150, 190, 140, 255], [161, 182, 151, 167]],
    ["blue_default", [0, 71, 255, 255], [0, 71, 255, 0]],
    ["blue_default", [128, 128, 128, 255], [128, 128, 128, 255]],
    ["magenta_default", [200, 120, 200, 255], [177, 137, 177, 8]],
    ["white_default", [200, 200, 200, 255], [200, 200, 200, 0]],
    ["white_default", [128, 128, 128, 255], [128, 128, 128, 255]],
    ["white_default", [255, 0, 0, 255], [255, 0, 0, 255]],
    ["lowchroma_graygreen", [0, 0, 0, 255], [0, 0, 0, 255]],
    ["lowchroma_graygreen", [255, 255, 255, 255], [255, 255, 255, 255]],
    ["lowchroma_graygreen", [170, 180, 160, 255], [170, 180, 160, 0]],
  ];
  spec.forEach(([keyId, rgbaIn, want], index) => {
    addBytes(`spec46_${index + 1}_${keyId}`, keyId, rgbaIn);
    assert.deepEqual(bytes.at(-1).rgbaOut, want, `§4.6 bytes row ${index + 1}`);
  });
}

// 入力 α が 0 / 1 / 127 / 128 / 254 / 255 の画素(α=0 は RGB も不変)
for (const [keyId, pixel] of [
  ["green_default", [120, 200, 120]], ["green_default", [150, 190, 140]], ["green_default", [0, 255, 0]],
  ["green_soft", [150, 190, 140]], ["green_spill100", [90, 160, 90]], ["white_default", [128, 128, 128]],
]) {
  for (const a of [0, 1, 127, 128, 254, 255]) addBytes(`alpha${a}_${keyId}_${pixel.join("_")}`, keyId, [...pixel, a]);
}

// 複数画素(DV の 8 セル、キーごと)
for (const keyId of [
  "green_default", "green_soft", "green_spill100", "green_hard", "blue_default", "magenta_default", "white_default",
  "black_default", "gray_default", "lowchroma_graygreen", "lowchroma_edge", "luma_fade_mid", "green_zero", "green_max",
  "green_fractional",
]) {
  addBytes(`cells_${keyId}`, keyId, DV_CELLS.flatMap((rgb, i) => [...rgb, [255, 255, 128, 255, 255, 128, 255, 255][i]]));
}
// 乱数画素の塊(α は 0 / 128 / 255 の混在)
for (const keyId of ["green_default", "green_soft", "lowchroma_graygreen", "white_default"]) {
  const data = [];
  for (let n = 0; n < 16; n++) data.push(randByte(), randByte(), randByte(), [0, 128, 255][n % 3]);
  addBytes(`random16_${keyId}`, keyId, data);
}
// 出力 α が 0 に丸まり、RGB に触らない画素(α=1 かつ matte が小さい)
addBytes("tiny_alpha_untouched", "green_default", [120, 200, 120, 1, 120, 200, 120, 2, 120, 200, 120, 15, 120, 200, 120, 16]);

// ---------------------------------------------------------------------------------------------
// normalize
// ---------------------------------------------------------------------------------------------

const normalize = [];
function addNormalize(id, input) {
  normalize.push({ id, input: encodeInput(input), expected: normalizeRef(input) });
}
const ON = { enabled: true };
addNormalize("defaults_only_enabled", ON);
addNormalize("full_default_green", { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 });
addNormalize("blue", { enabled: true, keyColor: "#0047FF", similarity: 35, smoothness: 15, spillSuppression: 50 });
addNormalize("lowercase_hex", { enabled: true, keyColor: "#00ff7f" });
addNormalize("mixed_case_hex", { enabled: true, keyColor: "#aBcDeF" });
addNormalize("legacy_color_field", { enabled: true, color: "#FF00FF" });
addNormalize("legacy_color_lowercase", { enabled: true, color: "#0047ff", similarity: 20 });
addNormalize("keycolor_wins_over_color", { enabled: true, keyColor: "#112233", color: "#445566" });
addNormalize("invalid_keycolor_valid_color", { enabled: true, keyColor: "green", color: "#445566" });
addNormalize("invalid_keycolor_no_color", { enabled: true, keyColor: "green" });
addNormalize("invalid_color_only", { enabled: true, color: "zzz" });
addNormalize("short_hex", { enabled: true, keyColor: "#0f0" });
addNormalize("no_hash", { enabled: true, keyColor: "00FF00" });
addNormalize("hex_with_alpha", { enabled: true, keyColor: "#00FF00FF" });
addNormalize("keycolor_null_default", { enabled: true, keyColor: null });
addNormalize("keycolor_number", { enabled: true, keyColor: 123 });
addNormalize("enabled_false", { enabled: false, keyColor: "#00FF00" });
addNormalize("enabled_missing", { keyColor: "#00FF00", similarity: 10 });
addNormalize("enabled_string_true", { enabled: "true", keyColor: "#00FF00" });
addNormalize("enabled_number_one", { enabled: 1, keyColor: "#00FF00" });
addNormalize("empty_object", {});
addNormalize("input_null", null);
addNormalize("input_string", "#00FF00");
addNormalize("input_number", 5);
addNormalize("input_true", true);
addNormalize("input_array", [{ enabled: true }]);
addNormalize("nan_to_default", { enabled: true, similarity: Number.NaN, smoothness: Number.NaN, spillSuppression: Number.NaN });
addNormalize("infinity_to_default", { enabled: true, similarity: Infinity, smoothness: -Infinity });
addNormalize("string_numbers_default", { enabled: true, similarity: "50", smoothness: "5", spillSuppression: "0" });
addNormalize("null_numbers_default", { enabled: true, similarity: null, smoothness: null, spillSuppression: null });
addNormalize("boolean_numbers_default", { enabled: true, similarity: true, smoothness: false });
addNormalize("clamp_high", { enabled: true, similarity: 150, smoothness: 250, spillSuppression: 1e9 });
addNormalize("clamp_low", { enabled: true, similarity: -5, smoothness: -1, spillSuppression: -100 });
addNormalize("negative_zero", { enabled: true, similarity: -0, smoothness: -0, spillSuppression: -0 });
addNormalize("tiny_negative_clamps_to_zero", { enabled: true, similarity: -0.0001 });
addNormalize("zero_bounds", { enabled: true, similarity: 0, smoothness: 0, spillSuppression: 0 });
addNormalize("max_bounds", { enabled: true, similarity: 100, smoothness: 100, spillSuppression: 100 });
addNormalize("fractional", { enabled: true, keyColor: "#00FF00", similarity: 12.5, smoothness: 0.25, spillSuppression: 99.999 });
addNormalize("extra_members_ignored", { enabled: true, keyColor: "#102030", foo: 1, kind: "luma" });
addNormalize("only_similarity_given", { enabled: true, similarity: 60 });
addNormalize("only_spill_given", { enabled: true, spillSuppression: 10 });

// ---------------------------------------------------------------------------------------------
// ワイヤ(plans)
// ---------------------------------------------------------------------------------------------

const CH = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 };
const CH_BLUE = { color: [0, 71, 255], similarity: 20, smoothness: 10, spill: 30 };

const vseg = (start, end, extra = {}) => ({
  clipId: "c1", uri: "file:///tone.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const aseg = (start, end, extra = {}) => ({
  uri: "file:///tone.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, gain: 1, preservePitch: true, ...extra,
});
const alayer = (segments, kind = "clip", id = "v1") => ({ id, kind, segments });
const FLIP = { geom: { flipH: true } };

function derive(video) {
  const set = new Set();
  for (const s of video) {
    if (s.chroma !== undefined) set.add("fx.chroma");
    if (s.geom?.crop) set.add("geom.crop");
    if (s.geom?.flipH || s.geom?.flipV) set.add("geom.flip");
    if (s.keyframes?.some((k) => k.prop === "opacity")) set.add("key.opacity");
    if (s.keyframes?.some((k) => k.prop !== "opacity")) set.add("key.transform");
    if (s.freeze) set.add("time.freeze");
    if (s.transitionIn?.type === "fade") set.add("trans.fade");
  }
  return [...set].sort();
}

function wire({ video = [vseg(0, 4, { chroma: CH })], audio = [], requires, version = 2 } = {}) {
  const durationSec = Math.max(...video.map((s) => s.end));
  return {
    version,
    ...(version === 2 ? { requires: requires ?? derive(video) } : requires ? { requires } : {}),
    output: {
      width: 1280, height: 720, videoBitrate: 4000000, audioBitrate: 128000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec, background: [0, 0, 0, 1],
    },
    videoLayers: [{ id: "v1", segments: video }],
    audioLayers: audio,
    texts: [],
  };
}
const withChroma = (value, extra = {}) => wire({ video: [vseg(0, 4, { chroma: value, ...extra })], requires: ["fx.chroma"] });

const applyReplacements = (id, text, replacements) => {
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    text = text.replace(from, to);
  }
  return text;
};

const valid = [];
function accept(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  const parsed = JSON.parse(json);
  const expected = parsed.videoLayers.flatMap((l) => l.segments.map((s) => {
    if (s.chroma === undefined) return null;
    return {
      color: s.chroma.color.map(unzero),
      similarity: unzero(s.chroma.similarity),
      smoothness: unzero(s.chroma.smoothness),
      spill: unzero(s.chroma.spill),
    };
  }));
  valid.push({ id, json, expected });
}

const chromaText = (value) => JSON.stringify(value);
accept("chroma_min", wire());
accept("chroma_bounds_zero", wire({ video: [vseg(0, 4, { chroma: { color: [0, 0, 0], similarity: 0, smoothness: 0, spill: 0 } })] }));
accept("chroma_bounds_max", wire({ video: [vseg(0, 4, { chroma: { color: [255, 255, 255], similarity: 100, smoothness: 100, spill: 100 } })] }));
accept("chroma_fractional", wire({ video: [vseg(0, 4, { chroma: { color: [12, 34, 56], similarity: 12.5, smoothness: 0.25, spill: 99.999 } })] }));
accept(
  "chroma_negative_zero",
  wire({ video: [vseg(0, 4, { chroma: { color: ["@@C0@@", 255, "@@C1@@"], similarity: "@@S@@", smoothness: "@@M@@", spill: "@@P@@" } })], requires: ["fx.chroma"] }),
  [['"@@C0@@"', "-0"], ['"@@C1@@"', "-0"], ['"@@S@@"', "-0"], ['"@@M@@"', "-0"], ['"@@P@@"', "-0"]],
);
accept(
  "chroma_exponent_forms",
  wire({ video: [vseg(0, 4, { chroma: { color: ["@@E0@@", "@@E1@@", "@@E2@@"], similarity: "@@S@@", smoothness: "@@M@@", spill: "@@P@@" } })], requires: ["fx.chroma"] }),
  [['"@@E0@@"', "2.55e2"], ['"@@E1@@"', "1E2"], ['"@@E2@@"', "0e0"], ['"@@S@@"', "3.5e1"], ['"@@M@@"', "1.5E1"], ['"@@P@@"', "5e+1"]],
);
accept("chroma_two_segments_one_keyed", wire({ video: [vseg(0, 2, { chroma: CH }), vseg(2, 4, { clipId: "c2" })] }));
accept("chroma_two_segments_both_keyed_differ", wire({ video: [vseg(0, 2, { chroma: CH }), vseg(2, 4, { clipId: "c2", chroma: CH_BLUE })] }));
accept("chroma_second_only_keyed", wire({ video: [vseg(0, 2), vseg(2, 4, { clipId: "c2", chroma: CH_BLUE })] }));
accept("chroma_with_geom_keys_freeze_transition", wire({
  video: [
    vseg(0, 2, {
      chroma: CH, ...FLIP,
      keyframes: [{ prop: "opacity", t: 0, v: 0, ease: "ease-out" }, { prop: "opacity", t: 1, v: 1, ease: "ease-out" }],
    }),
    vseg(2, 4, { clipId: "c2", chroma: CH_BLUE, transitionIn: { type: "fade", durationSec: 0.5 }, freeze: { at: 3 } }),
  ],
}));
{
  const body = wire({ video: [vseg(0, 4, { chroma: CH })] });
  const first = { color: [255, 0, 0], similarity: 10, smoothness: 10, spill: 10 };
  accept("chroma_dup_last_wins", body, [[`"chroma":${chromaText(CH)}`, `"chroma":{},"chroma":${chromaText(CH)}`]]);
  accept("chroma_dup_first_valid_last_wins", body, [[`"chroma":${chromaText(CH)}`, `"chroma":${chromaText(first)},"chroma":${chromaText(CH)}`]]);
  accept("chroma_inner_dup_last_wins", body, [['"similarity":35', '"similarity":999,"similarity":35']]);
  accept("chroma_inner_dup_color_last_wins", body, [['"color":[0,255,0]', '"color":[1,2],"color":[0,255,0]']]);
}

const v1Ignored = [];
v1Ignored.push({ id: "v1_chroma_ignored", json: JSON.stringify(wire({ version: 1, video: [vseg(0, 4, { chroma: CH })] })) });
v1Ignored.push({ id: "v1_chroma_garbage_ignored", json: JSON.stringify(wire({ version: 1, video: [vseg(0, 4, { chroma: "garbage" })] })) });
v1Ignored.push({ id: "v1_chroma_null_ignored", json: JSON.stringify(wire({ version: 1, video: [vseg(0, 4, { chroma: null })] })) });
v1Ignored.push({
  id: "v1_chroma_legacy_form_ignored",
  json: JSON.stringify(wire({ version: 1, video: [vseg(0, 4, { chroma: { color: [0, 1, 0, 1], similarity: 0.5, smoothness: 0.1 } })] })),
});

const invalid = [];
function reject(group, id, body, code, replacements = []) {
  const json = applyReplacements(id, typeof body === "string" ? body : JSON.stringify(body), replacements);
  invalid.push({ id, group, code: code ?? "E_PLAN_INVALID", json });
}

// shape
for (const [id, value] of Object.entries({
  chroma_null: null, chroma_string: "#00FF00", chroma_array: [0, 255, 0, 35, 15, 50], chroma_number: 5, chroma_boolean: true,
  chroma_empty_object: {},
  chroma_missing_color: { similarity: 35, smoothness: 15, spill: 50 },
  chroma_missing_similarity: { color: [0, 255, 0], smoothness: 15, spill: 50 },
  chroma_missing_smoothness: { color: [0, 255, 0], similarity: 35, spill: 50 },
  chroma_missing_spill: { color: [0, 255, 0], similarity: 35, smoothness: 15 },
  chroma_extra_member: { ...CH, kind: "chroma" },
  chroma_legacy_reserved_form: { color: [0, 1, 0, 1], similarity: 0.5, smoothness: 0.1 },
})) reject("shape", id, withChroma(value));

// color
for (const [id, value] of Object.entries({
  color_string: "#00FF00", color_object: { r: 0, g: 255, b: 0 }, color_length_2: [0, 255], color_length_4: [0, 255, 0, 255],
  color_string_element: ["0", 255, 0], color_fraction: [0.5, 255, 0], color_above_255: [0, 256, 0], color_negative: [0, 255, -1],
  color_true_element: [true, 255, 0], color_null_element: [0, null, 0], color_nested: [[0], 255, 0],
})) reject("color", id, withChroma({ ...CH, color: value }));
reject("color", "color_overflow", withChroma({ ...CH, color: [0, "@@T@@", 0] }), undefined, [['"@@T@@"', "1e999"]]);

// range
for (const field of ["similarity", "smoothness", "spill"]) {
  for (const [tag, value] of Object.entries({ below: -0.001, above: 100.001, string: "35", null: null, boolean: true })) {
    reject("range", `${field}_${tag}`, withChroma({ ...CH, [field]: value }));
  }
  reject("range", `${field}_overflow`, withChroma({ ...CH, [field]: "@@T@@" }), undefined, [['"@@T@@"', "1e999"]]);
}

// placement(video にも chroma を付けて requires と整合させ、audio 側の置き場所だけを不正にする)
reject("placement", "chroma_on_audio_segment", wire({
  video: [vseg(0, 4, { chroma: CH })], audio: [alayer([aseg(0, 4, { chroma: CH })])], requires: ["fx.chroma"],
}));

// requires(CK-07 の 3 形)
reject("requires", "chroma_without_requires", wire({ video: [vseg(0, 4, { chroma: CH, ...FLIP })], requires: ["geom.flip"] }));
reject("requires", "requires_without_chroma", wire({ video: [vseg(0, 4, FLIP)], requires: ["fx.chroma", "geom.flip"] }));
reject("requires", "requires_descending", wire({ video: [vseg(0, 4, { chroma: CH, ...FLIP })], requires: ["geom.flip", "fx.chroma"] }));

// dup
reject("dup", "dup_outer_last_invalid", wire(), undefined, [[`"chroma":${chromaText(CH)}`, `"chroma":${chromaText(CH)},"chroma":{}`]]);
reject("dup", "dup_inner_last_invalid", wire(), undefined, [['"similarity":35', '"similarity":35,"similarity":101']]);

// version
reject("version", "v1_with_fx_chroma_requires", wire({ version: 1, requires: ["fx.chroma"], video: [vseg(0, 4, { chroma: CH })] }), "E_PLAN_INVALID");
reject("version", "v2_unknown_feature_beside_chroma", wire({ video: [vseg(0, 4, { chroma: CH })], requires: ["fx.chroma", "fx.unknown"] }), "E_PLAN_VERSION");

// ---------------------------------------------------------------------------------------------
// built(buildRenderPlan の期待出力)
// BASE(f6c785a)の buildRenderPlan が、chromaKey を無視して出した JSON(BASE_PLANS)に、
// §3.3 / §3.4 / §5.2 / D4 の変換(fit の直後に chroma、requires の昇順和集合、version 2)だけを適用して作る。
// ---------------------------------------------------------------------------------------------

// BASE(f6c785a)の buildRenderPlan が出力した JSON を転記(LUT の data だけ @@DATA@@ に置換)。chromaKey は BASE が無視するので chroma は含まない。
const BASE_PLANS = {
  plain_default: `{"version":1,"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":4,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true}]}],"texts":[]}`,
  legacy_color_field: `{"version":1,"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":4,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true}]}],"texts":[]}`,
  ramp_pieces: `{"version":1,"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":2.772588722239781,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":0.46209812037329684,"sourceIn":0,"sourceOut":0.4898481932374919,"speed":1.0600523387582224,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":0.46209812037329684,"end":0.9241962407465937,"sourceIn":0.4898481932374919,"sourceOut":1.0396841995794925,"speed":1.1898685194776957,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":0.9241962407465937,"end":1.3862943611198906,"sourceIn":1.0396841995794925,"sourceOut":1.6568542494923801,"speed":1.3355822555917753,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":1.3862943611198906,"end":1.8483924814931874,"sourceIn":1.6568542494923801,"sourceOut":2.3496042078727974,"speed":1.4991403942971961,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":1.8483924814931874,"end":2.3104906018664844,"sourceIn":2.3496042078727974,"sourceOut":3.127189745122714,"speed":1.6827281976861523,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":2.3104906018664844,"end":2.772588722239781,"sourceIn":3.127189745122714,"sourceOut":4,"speed":1.888798539522739,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///tone.mp4","start":0,"end":0.46209812037329684,"sourceIn":0,"sourceOut":0.4898481932374919,"speed":1.0600523387582224,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":0.46209812037329684,"end":0.9241962407465937,"sourceIn":0.4898481932374919,"sourceOut":1.0396841995794925,"speed":1.1898685194776957,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":0.9241962407465937,"end":1.3862943611198906,"sourceIn":1.0396841995794925,"sourceOut":1.6568542494923801,"speed":1.3355822555917753,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":1.3862943611198906,"end":1.8483924814931874,"sourceIn":1.6568542494923801,"sourceOut":2.3496042078727974,"speed":1.4991403942971961,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":1.8483924814931874,"end":2.3104906018664844,"sourceIn":2.3496042078727974,"sourceOut":3.127189745122714,"speed":1.6827281976861523,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":2.3104906018664844,"end":2.772588722239781,"sourceIn":3.127189745122714,"sourceOut":4,"speed":1.888798539522739,"gain":1,"preservePitch":true}]}],"texts":[]}`,
  ramp_freeze_still: `{"version":2,"requires":["time.freeze"],"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":2.772588722239781,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":0.46209812037329684,"sourceIn":0,"sourceOut":0.4898481932374919,"speed":1.0600523387582224,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":0.46209812037329684,"end":0.9241962407465937,"sourceIn":0.4898481932374919,"sourceOut":1.0396841995794925,"speed":1.1898685194776957,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":0.9241962407465937,"end":1.3862943611198906,"sourceIn":1.0396841995794925,"sourceOut":1.6568542494923801,"speed":1.3355822555917753,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":1.3862943611198906,"end":1.8483924814931874,"sourceIn":1.6568542494923801,"sourceOut":2.3496042078727974,"speed":1.4991403942971961,"fit":"contain","freeze":{"at":1.5}},{"clipId":"c1","uri":"file:///tone.mp4","start":1.8483924814931874,"end":2.772588722239781,"sourceIn":1.8273149657969219,"sourceOut":4,"speed":1,"fit":"contain","freeze":{"at":1.8483924814931874}}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///tone.mp4","start":0,"end":0.46209812037329684,"sourceIn":0,"sourceOut":0.4898481932374919,"speed":1.0600523387582224,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":0.46209812037329684,"end":0.9241962407465937,"sourceIn":0.4898481932374919,"sourceOut":1.0396841995794925,"speed":1.1898685194776957,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":0.9241962407465937,"end":1.3862943611198906,"sourceIn":1.0396841995794925,"sourceOut":1.6568542494923801,"speed":1.3355822555917753,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":1.3862943611198906,"end":1.8483924814931874,"sourceIn":1.6568542494923801,"sourceOut":2.3496042078727974,"speed":1.4991403942971961,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":1.8483924814931874,"end":2.3104906018664844,"sourceIn":2.3496042078727974,"sourceOut":3.127189745122714,"speed":1.6827281976861523,"gain":1,"preservePitch":true},{"uri":"file:///tone.mp4","start":2.3104906018664844,"end":2.772588722239781,"sourceIn":3.127189745122714,"sourceOut":4,"speed":1.888798539522739,"gain":1,"preservePitch":true}]}],"texts":[]}`,
  freeze_plain: `{"version":2,"requires":["time.freeze"],"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":4,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain","freeze":{"at":1}}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true}]}],"texts":[]}`,
  look_split_runs: `{"version":2,"requires":["look.lut33"],"output":{"width":1920,"height":1080,"fps":30,"videoCodec":"h264","videoBitrate":8000000,"audioBitrate":192000,"audioSampleRate":48000,"audioChannels":2,"durationSec":4,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":1,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain"},{"clipId":"c1","uri":"file:///tone.mp4","start":1,"end":3,"sourceIn":1,"sourceOut":4,"speed":1,"fit":"contain","look":{"lutId":"85e5a38e038588cc7c38e21f754c4d4a684e679d28f0bd30eec4a8a28bb52c6a"}},{"clipId":"c1","uri":"file:///tone.mp4","start":3,"end":4,"sourceIn":3,"sourceOut":4,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true}]}],"texts":[],"luts":{"85e5a38e038588cc7c38e21f754c4d4a684e679d28f0bd30eec4a8a28bb52c6a":{"size":33,"format":"u8rgb","data":"@@DATA@@"}}}`,
  with_all_features: `{"version":2,"requires":["audio.eq","audio.fade","geom.crop","geom.flip","key.opacity","key.transform","look.lut33","overlay.sticker","time.freeze","trans.fade","trans.motion"],"output":{"width":1920,"height":1080,"fps":30,"videoCodec":"h264","videoBitrate":8000000,"audioBitrate":192000,"audioSampleRate":48000,"audioChannels":2,"durationSec":12,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":0.5,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain","geom":{"crop":{"t":0.1,"r":0.1,"b":0.1,"l":0.1},"flipH":true},"keyframes":[{"prop":"opacity","t":0,"v":0,"ease":"ease-out"},{"prop":"opacity","t":1,"v":1,"ease":"ease-out"},{"prop":"x","t":0,"v":0,"ease":"linear"},{"prop":"x","t":2,"v":0.2,"ease":"linear"}]},{"clipId":"c1","uri":"file:///tone.mp4","start":0.5,"end":2,"sourceIn":0.5,"sourceOut":4,"speed":1,"fit":"contain","geom":{"crop":{"t":0.1,"r":0.1,"b":0.1,"l":0.1},"flipH":true},"keyframes":[{"prop":"opacity","t":0,"v":0,"ease":"ease-out"},{"prop":"opacity","t":1,"v":1,"ease":"ease-out"},{"prop":"x","t":0,"v":0,"ease":"linear"},{"prop":"x","t":2,"v":0.2,"ease":"linear"}],"look":{"lutId":"85e5a38e038588cc7c38e21f754c4d4a684e679d28f0bd30eec4a8a28bb52c6a"}},{"clipId":"c1","uri":"file:///tone.mp4","start":2,"end":4,"sourceIn":2,"sourceOut":4,"speed":1,"fit":"contain","geom":{"crop":{"t":0.1,"r":0.1,"b":0.1,"l":0.1},"flipH":true},"keyframes":[{"prop":"opacity","t":0,"v":0,"ease":"ease-out"},{"prop":"opacity","t":1,"v":1,"ease":"ease-out"},{"prop":"x","t":0,"v":0,"ease":"linear"},{"prop":"x","t":2,"v":0.2,"ease":"linear"}]},{"clipId":"c2","uri":"file:///b.mp4","start":4,"end":8,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain","transitionIn":{"type":"fade","durationSec":0.5},"freeze":{"at":5}},{"clipId":"c3","uri":"file:///c.mp4","start":8,"end":12,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain","transitionIn":{"type":"slide-left","durationSec":0.5}}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true,"eq":{"lowDb":-4,"midDb":4,"highDb":2},"fade":{"start":0,"end":4,"inSec":1,"outSec":1}},{"uri":"file:///b.mp4","start":4,"end":8,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true},{"uri":"file:///c.mp4","start":8,"end":12,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true}]}],"texts":[],"stickers":[{"id":"s1","emoji":"😀","start":0,"end":4,"x":960,"y":540,"sizePx":192,"scale":1,"rotationDeg":0}],"luts":{"85e5a38e038588cc7c38e21f754c4d4a684e679d28f0bd30eec4a8a28bb52c6a":{"size":33,"format":"u8rgb","data":"@@DATA@@"}}}`,
  omit_fx_chroma: `{"version":1,"output":{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264","audioSampleRate":48000,"audioChannels":2,"durationSec":4,"background":[0,0,0,1]},"videoLayers":[{"id":"v1","segments":[{"clipId":"c1","uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"fit":"contain"}]}],"audioLayers":[{"id":"v1","kind":"clip","segments":[{"uri":"file:///tone.mp4","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true}]}],"texts":[]}`,
};

const WARM40 = (() => {
  const vectors = JSON.parse(readFileSync(lookVectorsPath, "utf8"));
  const blob = vectors.blobs?.WARM40;
  assert(blob && typeof blob.id === "string" && typeof blob.data === "string", "look-v2.json に blobs.WARM40 がある");
  return blob;
})();

function derivePlan(baseText, clipIds, chroma) {
  const plan = JSON.parse(baseText);
  for (const [lutId, lut] of Object.entries(plan.luts ?? {})) {
    assert.equal(lutId, WARM40.id, "LUT は WARM40");
    assert.equal(lut.data, "@@DATA@@");
    lut.data = WARM40.data;
  }
  let any = false;
  for (const layer of plan.videoLayers) {
    layer.segments = layer.segments.map((segment) => {
      if (!clipIds.has(segment.clipId)) return segment;
      any = true;
      const next = {};
      for (const [k, v] of Object.entries(segment)) {
        next[k] = v;
        if (k === "fit") next.chroma = structuredClone(chroma[segment.clipId] ?? chroma["*"]);
      }
      assert(next.chroma, `chroma inserted for ${segment.clipId}`);
      return next;
    });
  }
  if (!any) return plan;
  const { version: _version, requires: oldRequires, ...rest } = plan;
  void _version;
  const requires = [...new Set([...(oldRequires ?? []), "fx.chroma"])].sort();
  return { version: 2, requires, ...rest };
}

const SETTINGS = { quality: "high", fps: 30, codec: "h264" };

// プロジェクト(projects.mjs の定義と同じもの。BASE_PLANS はこの定義を BASE に通した結果)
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
const vtrack = (clips) => ({
  id: "v1", type: "video", label: "v1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});
const proj = (clips, o = {}) => baseProject({ tracks: [vtrack(clips)], ...o });
const CHROMA_ON = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };
const RAMP = { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] };
const warmLayer = (id, a, b) => ({
  id, label: `調整 ${id}`, startTime: a, endTime: b, isVisible: true, filter: { id: "warm", name: "warm", intensity: 40 }, colorAdjustments: ZERO10,
});
const kf = (time, value, easing, property) => ({ id: `kf_${property}_${time}`, time, property, value, easing });

const builtCases = [
  { id: "plain_default", project: proj([clip("c1", { chromaKey: CHROMA_ON })]), clips: ["c1"], chroma: { "*": CH } },
  {
    id: "legacy_color_field",
    project: proj([clip("c1", { chromaKey: { enabled: true, color: "#0047ff", similarity: 20, smoothness: 10, spillSuppression: 30 } })]),
    clips: ["c1"], chroma: { "*": CH_BLUE },
  },
  { id: "ramp_pieces", project: proj([clip("c1", { chromaKey: CHROMA_ON, speedRamp: RAMP })]), clips: ["c1"], chroma: { "*": CH } },
  {
    id: "ramp_freeze_still",
    project: proj([clip("c1", { chromaKey: CHROMA_ON, speedRamp: RAMP, freezeFrameAt: 1.5 })]),
    clips: ["c1"], chroma: { "*": CH },
  },
  { id: "freeze_plain", project: proj([clip("c1", { chromaKey: CHROMA_ON, freezeFrameAt: 1 })]), clips: ["c1"], chroma: { "*": CH } },
  {
    id: "look_split_runs",
    project: proj([clip("c1", { chromaKey: CHROMA_ON })], { adjustmentLayers: [warmLayer("w", 1, 3)] }),
    clips: ["c1"], chroma: { "*": CH },
  },
  {
    id: "with_all_features",
    project: proj([
      clip("c1", {
        chromaKey: CHROMA_ON, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true,
        keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
        audioEq: { lowDb: -4, midDb: 4, highDb: 2 }, audioFadeIn: 1, audioFadeOut: 1,
      }),
      clip("c2", { sourceUri: "file:///b.mp4", timelineOffset: 4, transition: { type: "fade", duration: 0.5 }, freezeFrameAt: 1 }),
      clip("c3", { sourceUri: "file:///c.mp4", timelineOffset: 8, chromaKey: CHROMA_ON, transition: { type: "slide-left", duration: 0.5 } }),
    ], {
      adjustmentLayers: [warmLayer("w", 0.5, 2)],
      stickers: [{ id: "s1", emoji: "😀", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 4 }],
    }),
    clips: ["c1", "c3"], chroma: { "*": CH },
  },
  {
    id: "omit_fx_chroma", project: proj([clip("c1", { chromaKey: CHROMA_ON })]), options: { omit: ["fx.chroma"] },
    clips: [], chroma: {}, baseKey: "omit_fx_chroma",
  },
  {
    id: "omit_v2", project: proj([clip("c1", { chromaKey: CHROMA_ON })]), options: { omit: "v2" },
    clips: [], chroma: {}, baseKey: "plain_default_without_chroma",
  },
  {
    id: "disabled_ignored", project: proj([clip("c1", { chromaKey: { ...CHROMA_ON, enabled: false } })]),
    clips: [], chroma: {}, baseKey: "plain_default_without_chroma",
  },
  {
    id: "invalid_color_ignored", project: proj([clip("c1", { chromaKey: { enabled: true, keyColor: "green" } })]),
    clips: [], chroma: {}, baseKey: "plain_default_without_chroma",
  },
];

// omit: "v2" とキー無効のケースが期待する BASE は、chromaKey の無い plain_default と同じ JSON
const BASE_TEXT = {
  ...BASE_PLANS,
  plain_default_without_chroma: BASE_PLANS.plain_default,
};

const built = builtCases.map((c) => {
  const baseText = BASE_TEXT[c.baseKey ?? c.id];
  assert(baseText, `BASE plan for ${c.id}`);
  const plan = derivePlan(baseText, new Set(c.clips), c.chroma);
  return {
    id: c.id, project: c.project, settings: SETTINGS, ...(c.options ? { options: c.options } : {}), json: JSON.stringify(plan),
  };
});

// ---------------------------------------------------------------------------------------------
// 自己検査
// ---------------------------------------------------------------------------------------------

assert.deepEqual(nearTies, [], `Uint8Clamped の .5 近傍(1e-6 以内)の期待値がある: ${nearTies.join(" / ")}`);
assert.deepEqual([...vectorCapabilities].sort(), vectorCapabilities, "capabilities は昇順");
assert.equal(vectorCapabilities.length, 19);
assert.equal(vectorCapabilities[5], "fx.chroma");

{
  const ids = [...valid, ...v1Ignored, ...invalid].map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length, "plan id の重複なし");
  for (const list of [keys, pixels, bytes, normalize, built]) {
    const own = list.map(({ id }) => id);
    assert.equal(new Set(own).size, own.length, "id の重複なし");
  }
  for (const entry of valid) {
    const body = JSON.parse(entry.json);
    assert.deepEqual(body.requires, derive(body.videoLayers[0].segments), `${entry.id} requires`);
    assert.equal(body.version, 2);
    assert.equal(entry.expected.length, body.videoLayers[0].segments.length, entry.id);
  }
  const required = {
    valid: ["chroma_min", "chroma_bounds_zero", "chroma_bounds_max", "chroma_fractional", "chroma_negative_zero", "chroma_exponent_forms",
      "chroma_two_segments_one_keyed", "chroma_with_geom_keys_freeze_transition", "chroma_dup_last_wins", "chroma_inner_dup_last_wins"],
    v1Ignored: ["v1_chroma_ignored", "v1_chroma_garbage_ignored"],
    built: ["plain_default", "legacy_color_field", "ramp_pieces", "ramp_freeze_still", "freeze_plain", "look_split_runs", "with_all_features", "omit_fx_chroma"],
    keys: ["green_default", "blue_default", "magenta_default", "white_default", "black_default", "gray_default", "lowchroma_graygreen",
      "lowchroma_edge", "luma_fade_mid", "green_hard", "green_zero", "green_max", "green_soft", "green_spill100", "green_fractional"],
  };
  const have = { valid, v1Ignored, built, keys };
  for (const [name, ids2] of Object.entries(required)) {
    for (const id of ids2) assert(have[name].some((e) => e.id === id), `必須 id ${name}.${id}`);
  }
  for (const group of ["shape", "color", "range", "placement", "requires", "dup", "version"]) {
    assert(invalid.some((e) => e.group === group), `invalid group ${group}`);
  }
  // 各 key は pixels に キー色・黒・白 と 27 格子(smoothness=0 の段差除外を除く)を持つ
  for (const key of keys) {
    const mine = pixels.filter((p) => p.key === key.id);
    assert(mine.some((p) => p.rgb.join(",") === key.chroma.color.join(",")), `${key.id} にキー色の画素`);
    assert(mine.length >= 40, `${key.id} の画素数 ${mine.length}`);
  }
  // built の整合
  const all = built.find((b) => b.id === "with_all_features");
  assert.deepEqual(JSON.parse(all.json).requires, capabilities.filter((name) => name !== "layer.multi" && name !== "audio.duck" && name !== "fx.blend" && name !== "fx.mask"), "with_all_features の requires は 12 名(単一レイヤー、audio.duck なし)");
  for (const b of built) {
    const plan = JSON.parse(b.json);
    for (const s of plan.videoLayers[0].segments) {
      const keysOf = Object.keys(s);
      if (s.chroma) assert.equal(keysOf.indexOf("chroma"), keysOf.indexOf("fit") + 1, `${b.id} key order`);
    }
    if (b.id.startsWith("omit") || b.id.endsWith("ignored")) assert(!b.json.includes("chroma"), `${b.id} has no chroma`);
  }
  // gpu 印の数(各 key で十分な数があること)
  assert(pixels.filter((p) => p.gpu).length >= 150, "gpu 画素数");
  // byte 丸めの実装確認
  for (const x of [0.5, 1.5, 2.5, 126.5, 127.5, 254.5, 255.5, -3, 300, 12.49, 12.51]) {
    const got = (() => {
      const saved = nearTies.length;
      const v = u8(x, "probe");
      nearTies.length = saved;
      return v;
    })();
    assert.equal(got, new Uint8ClampedArray([x])[0], `u8(${x})`);
  }
}

const file = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-chroma-spec.md sections 3 to 6 and 11, hand transcribed by scripts/gen-chroma-vectors.mjs (node built-ins only, never lib/)",
  nonFiniteEncoding: "normalize[].input writes NaN / Infinity / -Infinity / -0 as {\"$number\": \"NaN\" | \"Infinity\" | \"-Infinity\" | \"-0\"} because JSON cannot carry them; plans.*.json is text and may contain tokens such as -0, 2.55e2 and 1e999 on purpose",
  capabilities: vectorCapabilities,
  keys,
  pixels,
  bytes,
  normalize,
  plans: { valid, v1Ignored, invalid },
  built,
};

// 負のゼロが無いこと(文字列の中身は対象外)
(function noNegativeZero(value, where) {
  if (typeof value === "number") assert(!Object.is(value, -0), `negative zero at ${where}`);
  else if (Array.isArray(value)) value.forEach((v, i) => noNegativeZero(v, `${where}[${i}]`));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) noNegativeZero(v, `${where}.${k}`);
})(file, "$");

const minimums = { keys: 14, pixels: 300, bytes: 40, normalize: 30, built: 8 };
for (const [name, count] of Object.entries(minimums)) assert(file[name].length >= count, `${name} has ${file[name].length} < ${count}`);
assert(valid.length >= 10 && v1Ignored.length >= 2 && invalid.length >= 45, "plan counts");

const content = `${JSON.stringify(file, null, 2)}\n`;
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
    keys: keys.length, pixels: pixels.length, gpuPixels: pixels.filter((p) => p.gpu).length, bytes: bytes.length,
    normalize: normalize.length, valid: valid.length, v1Ignored: v1Ignored.length, invalid: invalid.length, built: built.length,
  }));
}
