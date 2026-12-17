#!/usr/bin/env node
// 1D(fx.blend)の共有テストベクタ生成器。blend-v2.json(§11)と blend-v2-dv.json(§12.2)の両方を書く。
// SPEC .omc/plans/render-plan-v2-blend-spec.md の §3・§4・§5・§6・§7.3(atlas)・§9・§11・§12.2 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ とネイティブ実装は import も実行もしない。出力は決定的(乱数は使わない)。
// 例外として、既存の凍結ベクタ(読み取り専用)を参照する:
//   - chroma-v2.json: chained[] のクロマ入力(pixels の id から alpha と despilled を読む。無ければ生成を失敗させる)
//   - look-v2.json  : blobs.WARM40(LUT の実データ。調整レイヤー warm 40 の表。layer-multi の生成器と同じ扱い)
//   - audio-duck-v2 の出力は読まず、built の with_all_features だけが BASE の audio.duck の出力(duck.points)を転記した定数を持つ
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vectorsDir = fileURLToPath(new URL("../modules/native-export/test-vectors/", import.meta.url));
let out = path.join(vectorsDir, "blend-v2.json");
let outDv = path.join(vectorsDir, "blend-v2-dv.json");
const chromaVectorsPath = path.join(vectorsDir, "chroma-v2.json");
const lookVectorsPath = path.join(vectorsDir, "look-v2.json");
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--out-dv" && args[i + 1]) outDv = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-blend-vectors.mjs [--out <blend-v2.json>] [--out-dv <blend-v2-dv.json>] [--check]");
    process.exit(2);
  }
}

// §2 D1: 16 名・昇順。fx.blend は index 3(audio.fade と fx.chroma の間)
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "fx.mask", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi",
  "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const vectorCapabilities = [...capabilities.slice(0, 4), "fx.blur", ...capabilities.slice(4, 6), "fx.mask.poly", ...capabilities.slice(6, 8), "key.mask", ...capabilities.slice(8)];
// §3.2: 11 個。順序もこのとおり
const MODES = [
  "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion",
];
const MAX_LAYERS = 4;

// ---------------------------------------------------------------------------------------------
// §4 の式(独立実装・倍精度)
// ---------------------------------------------------------------------------------------------

const clamp01 = (x) => Math.min(1, Math.max(0, x));
/** §4.2 の D(Cb)。多項式はホーナー形 */
const softD = (cb) => (cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb));
const BLEND = {
  multiply: (cb, cs) => cb * cs,
  screen: (cb, cs) => cb + cs - cb * cs,
  overlay: (cb, cs) => (cb <= 0.5 ? 2 * cb * cs : cs + (2 * cb - 1) - cs * (2 * cb - 1)),
  darken: (cb, cs) => Math.min(cb, cs),
  lighten: (cb, cs) => Math.max(cb, cs),
  "color-dodge": (cb, cs) => (cb <= 0 ? 0 : cs >= 1 ? 1 : Math.min(1, cb / (1 - cs))),
  "color-burn": (cb, cs) => (cb >= 1 ? 1 : cs <= 0 ? 0 : 1 - Math.min(1, (1 - cb) / cs)),
  "hard-light": (cb, cs) => (cs <= 0.5 ? 2 * cb * cs : cb + (2 * cs - 1) - cb * (2 * cs - 1)),
  "soft-light": (cb, cs) => (cs <= 0.5 ? cb - (1 - 2 * cs) * cb * (1 - cb) : cb + (2 * cs - 1) * (softD(cb) - cb)),
  difference: (cb, cs) => Math.abs(cb - cs),
  exclusion: (cb, cs) => cb + cs - 2 * cb * cs,
};
assert.deepEqual(Object.keys(BLEND), MODES);
const unzero = (v) => (v === 0 ? 0 : v);
/** B(Cb, Cs)。入力は clamp01 する */
const channelRef = (mode, cb, cs) => unzero(BLEND[mode](clamp01(cb), clamp01(cs)));

/**
 * §4.1: src は premultiplied [r,g,b,a]、backdrop は不透明 [r,g,b]、すべて 0〜1。mode が null なら source-over(layer.multi §4)。
 *   αs = P.a·o、Cs = P.a > 0 ? clamp01(P.rgb / P.a) : 0
 *   blend あり: C = (1 − αs)·Cb + αs·B(Cb, Cs)
 *   blend なし: C = (1 − αs)·Cb + P.rgb·o
 */
function overRef(mode, src, backdrop, opacity) {
  const alphaS = src[3] * opacity;
  const result = [0, 1, 2].map((i) => {
    if (mode === null) return (1 - alphaS) * backdrop[i] + src[i] * opacity;
    const cs = src[3] > 0 ? clamp01(src[i] / src[3]) : 0;
    return (1 - alphaS) * backdrop[i] + alphaS * channelRef(mode, backdrop[i], cs);
  });
  return result.map((v) => unzero(clamp01(v)));
}

// ---------------------------------------------------------------------------------------------
// §4.5 の表を assert する(代表値・端の値・合成の例)
// ---------------------------------------------------------------------------------------------

const REP = [
  [0.25, 0.75, [0.1875, 0.8125, 0.375, 0.25, 0.75, 1, 0, 0.625, 0.375, 0.5, 0.625]],
  [0.75, 0.25, [0.1875, 0.8125, 0.625, 0.25, 0.75, 1, 0, 0.375, 0.65625, 0.5, 0.625]],
  [0.5, 0.5, [0.25, 0.75, 0.5, 0.5, 0.5, 1, 0, 0.5, 0.5, 0, 0.5]],
  [0.2, 0.4, [0.08, 0.52, 0.16, 0.2, 0.4, 1 / 3, 0, 0.16, 0.168, 0.2, 0.44]],
  [0.8, 0.6, [0.48, 0.92, 0.84, 0.6, 0.8, 1, 2 / 3, 0.84, 0.8188854381999832, 0.2, 0.44]],
];
for (const [cb, cs, values] of REP) {
  MODES.forEach((mode, i) => assert(Math.abs(channelRef(mode, cb, cs) - values[i]) <= 1e-12, `§4.5 代表値 ${mode}(${cb}, ${cs})`));
}
const ENDS = [
  ["color-dodge", 0, 1, 0], ["color-dodge", 0, 0.5, 0], ["color-dodge", 0.5, 1, 1], ["color-dodge", 1, 0, 1],
  ["color-burn", 1, 0, 1], ["color-burn", 1, 0.5, 1], ["color-burn", 0.5, 0, 0], ["color-burn", 0, 1, 0],
  ["soft-light", 0.25, 1, 0.5],
];
for (const [mode, cb, cs, want] of ENDS) assert.equal(channelRef(mode, cb, cs), want, `§4.5 端の値 ${mode}(${cb}, ${cs})`);
assert(Math.abs(softD(0.25) - Math.sqrt(0.25)) <= 1e-15, "D(0.25) は sqrt(0.25) と一致");
{
  // 合成の例(multiply、Cb = 0.25、P = (0.375, 0.5))
  const one = overRef("multiply", [0.375, 0.375, 0.375, 0.5], [0.25, 0.25, 0.25], 1);
  const half = overRef("multiply", [0.375, 0.375, 0.375, 0.5], [0.25, 0.25, 0.25], 0.5);
  assert(Math.abs(one[0] - 0.21875) <= 1e-15, "§4.5 合成の例 o = 1");
  assert(Math.abs(half[0] - 0.234375) <= 1e-15, "§4.5 合成の例 o = 0.5");
}

// ---------------------------------------------------------------------------------------------
// channel[]
// ---------------------------------------------------------------------------------------------

const channel = [];
const channelIds = new Set();
function addChannel(id, group, mode, cb, cs) {
  assert(!channelIds.has(id), `channel id 重複 ${id}`);
  channelIds.add(id);
  channel.push({ id, group, mode, cb, cs, out: channelRef(mode, cb, cs) });
}
const GRID = [0, 0.25, 0.5, 0.75, 1];
for (const mode of MODES) for (const cb of GRID) for (const cs of GRID) addChannel(`grid_${mode}_${cb}_${cs}`, "grid", mode, cb, cs);
// §4.5 の代表値(grid と同じ group。id の接頭辞 rep_ で区別する)
for (const [cb, cs] of REP) for (const mode of MODES) addChannel(`rep_${mode}_${cb}_${cs}`, "grid", mode, cb, cs);

for (const mode of MODES) for (const cb of [0, 1]) for (const cs of [0, 1]) addChannel(`edge_${mode}_${cb}_${cs}`, "edge", mode, cb, cs);
for (const [mode, cb, cs] of ENDS) addChannel(`edge_end_${mode}_${cb}_${cs}`, "edge", mode, cb, cs);
// color-dodge の特例 4 分岐(Cb == 0 / Cs == 1 / 一般 / Cb == 0 かつ Cs == 1)と color-burn の 4 分岐
for (const [cb, cs, label] of [[0, 0.5, "cb0"], [0.5, 1, "cs1"], [0.5, 0.5, "plain"], [0, 1, "cb0_cs1"], [0.25, 0.9375, "near1"]]) {
  addChannel(`edge_dodge_${label}`, "edge", "color-dodge", cb, cs);
}
for (const [cb, cs, label] of [[1, 0.5, "cb1"], [0.5, 0, "cs0"], [0.5, 0.5, "plain"], [1, 0, "cb1_cs0"], [0.75, 0.0625, "near0"]]) {
  addChannel(`edge_burn_${label}`, "edge", "color-burn", cb, cs);
}

const E255 = 1 / 255;
const OTHERS = [0, 0.3, 0.7, 1];
for (const other of OTHERS) {
  for (const v of [0.5 - E255, 0.5, 0.5 + E255]) {
    addChannel(`branch_overlay_cb${v}_cs${other}`, "branch", "overlay", v, other);
    addChannel(`branch_hard-light_cb${other}_cs${v}`, "branch", "hard-light", other, v);
    addChannel(`branch_soft-light_cb${other}_cs${v}`, "branch", "soft-light", other, v);
  }
  for (const v of [0.25 - E255, 0.25, 0.25 + E255]) addChannel(`branch_soft-light_cb${v}_cs${other}`, "branch", "soft-light", v, other);
}

const BYTE_VALUES = [0, 1, 63, 64, 127, 128, 191, 254, 255];
for (const mode of MODES) {
  for (const a of BYTE_VALUES) for (const b of BYTE_VALUES) addChannel(`bytes_${mode}_${a}_${b}`, "bytes", mode, a / 255, b / 255);
}

// ---------------------------------------------------------------------------------------------
// pixels[](バイト入力。source は premultiplied)
// ---------------------------------------------------------------------------------------------

const BACKDROPS = [[40, 40, 40], [128, 128, 128], [215, 215, 215], [200, 60, 120]];
const SOURCES = [[64, 64, 64], [60, 180, 220], [200, 200, 200], [0, 255, 0]];
const ALPHAS = [255, 128, 1, 0];
const OPACITIES = [1, 0.5, 0];
const opacityLabel = (o) => (o === 1 ? "o1" : o === 0.5 ? "o05" : "o0");
const modeLabel = (mode) => mode ?? "null";

/** §11.2 の gpu 印 */
function gpuMark(mode, backdropBytes, premulBytes, alpha) {
  if (!(alpha === 0 || alpha >= 32)) return false;
  if (mode === "color-dodge" || mode === "color-burn") {
    for (let i = 0; i < 3; i++) {
      const cb = backdropBytes[i] / 255;
      const cs = alpha > 0 ? clamp01(premulBytes[i] / alpha) : 0;
      if (mode === "color-dodge") {
        const smooth = cs <= 0.9;
        const special = alpha === 255 && (cb === 0 || cs === 1);
        if (!smooth && !special) return false;
      } else {
        const smooth = cs >= 0.1;
        const special = alpha === 255 && (cb === 1 || cs === 0);
        if (!smooth && !special) return false;
      }
    }
  }
  return true;
}

const pixels = [];
const pixelIds = new Set();
function addPixel(id, mode, backdropBytes, sourceBytes, opacity) {
  assert(!pixelIds.has(id), `pixel id 重複 ${id}`);
  pixelIds.add(id);
  const alpha = sourceBytes[3];
  assert(sourceBytes.slice(0, 3).every((v) => v <= alpha), `${id}: premultiplied`);
  const outValue = overRef(mode, sourceBytes.map((v) => v / 255), backdropBytes.map((v) => v / 255), opacity);
  pixels.push({
    id, mode, backdrop: backdropBytes, source: sourceBytes, opacity, out: outValue,
    bytes: outValue.map((v) => Math.round(255 * v)), gpu: gpuMark(mode, backdropBytes, sourceBytes.slice(0, 3), alpha),
  });
}
for (const mode of [...MODES, null]) {
  BACKDROPS.forEach((backdrop, bi) => {
    SOURCES.forEach((color, si) => {
      for (const alpha of ALPHAS) {
        const premul = alpha === 0 ? [0, 0, 0, 0] : [...color.map((c) => Math.round((c * alpha) / 255)), alpha];
        for (const opacity of OPACITIES) addPixel(`${modeLabel(mode)}_b${bi}_s${si}_a${alpha}_${opacityLabel(opacity)}`, mode, backdrop, premul, opacity);
      }
    });
  });
  // 背面とソースが純黒・純白の組み合わせ(A = 255、opacity = 1)
  for (const [bn, backdrop] of [["black", [0, 0, 0]], ["white", [255, 255, 255]]]) {
    for (const [sn, color] of [["black", [0, 0, 0]], ["white", [255, 255, 255]]]) {
      addPixel(`${modeLabel(mode)}_bw_${bn}_${sn}`, mode, backdrop, [...color, 255], 1);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// chained[](chroma-v2.json の pixels を id で読む)
// ---------------------------------------------------------------------------------------------

const chromaVectors = JSON.parse(readFileSync(chromaVectorsPath, "utf8"));
const chromaById = new Map(chromaVectors.pixels.map((p) => [p.id, p]));
const CHAINED_PIXELS = [
  "green_default_0_255_0", // α = 0
  "green_default_255_255_255", "green_default_224_172_140", // α = 1
  "green_default_120_200_120", "green_default_90_160_90", "green_default_150_190_140", "green_default_0_128_128", // 中間 α
  "green_soft_0_128_255", "green_soft_0_128_128", "green_soft_0_0_128", // green_soft の中間 α
];
const chained = [];
const CHAINED_BACKDROP = [200, 60, 120];
for (const chromaId of CHAINED_PIXELS) {
  const pixel = chromaById.get(chromaId);
  assert(pixel, `chroma-v2.json に pixels の id ${chromaId} がありません`);
  const premul = [...pixel.despilled.map((v) => (v / 255) * pixel.alpha), pixel.alpha];
  for (const mode of ["multiply", "screen", "overlay", "difference"]) {
    for (const opacity of [1, 0.5]) {
      chained.push({
        id: `${chromaId}_${mode}_${opacityLabel(opacity)}`, chromaPixel: chromaId, mode, backdrop: CHAINED_BACKDROP, opacity,
        out: overRef(mode, premul, CHAINED_BACKDROP.map((v) => v / 255), opacity),
      });
    }
  }
}
assert(chromaById.get("green_default_0_255_0").alpha === 0 && chromaById.get("green_default_255_255_255").alpha === 1);
assert(["green_default_120_200_120", "green_default_90_160_90", "green_default_150_190_140"].every((id) => chromaById.get(id).alpha > 0 && chromaById.get(id).alpha < 1));
assert(["green_soft_0_128_255", "green_soft_0_128_128", "green_soft_0_0_128"].every((id) => chromaById.get(id).alpha > 0 && chromaById.get(id).alpha < 1));

// ---------------------------------------------------------------------------------------------
// normalize[] / modeAt[] / atlas[]
// ---------------------------------------------------------------------------------------------

const normalize = [];
for (const mode of MODES) normalize.push({ id: `mode_${mode}`, input: mode, expected: mode });
const BAD_INPUTS = [
  ["normal", "normal"], ["empty", ""], ["capital_first", "Multiply"], ["upper", "MULTIPLY"], ["leading_space", " multiply"],
  ["trailing_space", "multiply "], ["camel_dodge", "colorDodge"], ["snake_dodge", "color_dodge"], ["hue", "hue"], ["saturation", "saturation"],
  ["color", "color"], ["luminosity", "luminosity"], ["plus_lighter", "plus-lighter"], ["fullwidth_m", "ｍultiply"], ["trailing_nul", "multiply\u0000"],
  ["null", null], ["number_0", 0], ["number_1", 1], ["true", true], ["empty_array", []], ["array_of_mode", ["multiply"]], ["empty_object", {}],
  ["object_with_mode", { mode: "multiply" }], ["false", false], ["hyphen_soft", "soft-light "], ["tab", "\tscreen"],
];
for (const [id, input] of BAD_INPUTS) normalize.push({ id: `bad_${id}`, input, expected: null });

const modeAtRef = (spans, timeUs) => {
  const hit = spans.find(([s, e]) => s <= timeUs && timeUs < e);
  return hit ? hit[2] : null;
};
const modeAt = [];
function addModeAt(id, spans, timeUs) {
  modeAt.push({ id, spans, timeUs, expected: modeAtRef(spans, timeUs) });
}
const ONE_SPAN = [[100, 200, "multiply"]];
addModeAt("single_inside", ONE_SPAN, 150);
addModeAt("single_at_start", ONE_SPAN, 100);
addModeAt("single_last_inside", ONE_SPAN, 199);
addModeAt("single_at_end", ONE_SPAN, 200);
addModeAt("single_before", ONE_SPAN, 99);
addModeAt("single_after", ONE_SPAN, 201);
const ADJACENT = [[0, 100, "screen"], [100, 200, "overlay"]];
addModeAt("adjacent_first_last", ADJACENT, 99);
addModeAt("adjacent_boundary", ADJACENT, 100);
addModeAt("adjacent_second_last", ADJACENT, 199);
addModeAt("adjacent_end", ADJACENT, 200);
const GAP = [[0, 100, "darken"], [200, 300, "lighten"]];
addModeAt("gap_inside", GAP, 150);
addModeAt("gap_start_of_gap", GAP, 100);
addModeAt("gap_end_of_gap", GAP, 200);
addModeAt("gap_second", GAP, 250);
const NULL_SPAN = [[0, 100, null], [100, 200, "difference"]];
addModeAt("null_mode_span", NULL_SPAN, 50);
addModeAt("null_then_mode", NULL_SPAN, 100);
addModeAt("empty_list", [], 0);
addModeAt("empty_list_later", [], 1_000_000);
addModeAt("negative_time", ONE_SPAN, -1);
addModeAt("negative_time_span_from_zero", [[0, 100, "exclusion"]], -1);
addModeAt("zero_time", [[0, 100, "exclusion"]], 0);
addModeAt("large_values", [[3_000_000_000, 4_000_000_000, "color-burn"]], 3_500_000_000);
addModeAt("large_values_end", [[3_000_000_000, 4_000_000_000, "color-burn"]], 4_000_000_000);
addModeAt("one_microsecond", [[10, 11, "hard-light"]], 10);
addModeAt("one_microsecond_end", [[10, 11, "hard-light"]], 11);
addModeAt("fps_grid", [[0, 1_000_000, "soft-light"], [2_000_000, 2_500_000, "color-dodge"]], 2_000_000);
addModeAt("fps_grid_second_last", [[0, 1_000_000, "soft-light"], [2_000_000, 2_500_000, "color-dodge"]], 2_499_999);

/** §7.3 BlendMath.atlas */
function atlasRef(layers, width, height) {
  const rows = layers <= 2 ? 1 : 2;
  const tiles = [];
  for (let i = 0; i < layers; i++) {
    const col = i % 2;
    const row = Math.floor(i / 2);
    tiles.push({
      x: col * width, y: row * height, anchorX: col === 0 ? -0.5 : 0.5, anchorY: rows === 1 ? 0 : row === 0 ? 0.5 : -0.5,
    });
  }
  return { width: 2 * width, height: rows * height, tiles };
}
const atlas = [];
for (const layers of [2, 3, 4]) {
  for (const [name, width, height] of [["hd", 1920, 1080], ["portrait", 1080, 1920], ["uhd", 3840, 2160]]) {
    atlas.push({ id: `layers${layers}_${name}`, layers, width, height, expected: atlasRef(layers, width, height) });
  }
}
{
  const hd3 = atlasRef(3, 1920, 1080);
  assert.deepEqual([hd3.width, hd3.height, hd3.tiles.length], [3840, 2160, 3]);
  assert.deepEqual(hd3.tiles[2], { x: 0, y: 1080, anchorX: -0.5, anchorY: -0.5 });
  const two = atlasRef(2, 1920, 1080);
  assert.deepEqual([two.width, two.height], [3840, 1080]);
  assert.deepEqual(two.tiles[1], { x: 1920, y: 0, anchorX: 0.5, anchorY: 0 });
  const four = atlasRef(4, 1080, 1920);
  assert.deepEqual([four.width, four.height], [2160, 3840]);
  assert.deepEqual(four.tiles[3], { x: 1080, y: 1920, anchorX: 0.5, anchorY: -0.5 });
}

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
/** 1 つの映像セグメント(キー順は extra の順。正規順は chroma, blend, transitionIn, geom, keyframes, look, freeze) */
const seg = (start, end, uri = "file:///a.mp4", extra = {}) => ({
  clipId: `c${++clipSeq}`, uri, start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});

function derive(layers) {
  const set = new Set();
  for (const s of layers.flat()) {
    if (typeof s.blend === "string") set.add("fx.blend");
    if (s.chroma !== undefined) set.add("fx.chroma");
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

const valid = [];
function accept(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  const parsed = JSON.parse(json); // 重複メンバは最後が有効(JSON.parse と同じ)
  valid.push({ id, json, expected: parsed.videoLayers.map((layer) => layer.segments.map((s) => (Object.hasOwn(s, "blend") ? s.blend : null))) });
}
const jsonOf = (value) => JSON.stringify(value);
const REQ2 = ["fx.blend", "layer.multi"];

accept("blend_min", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend: "multiply" })]] }));
accept("blend_all_modes", wire({
  layers: [[seg(0, 11)], MODES.map((mode, i) => seg(i, i + 1, `file:///m${i}.mp4`, { blend: mode }))],
}));
accept("blend_three_layers", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend: "screen" })], [seg(0, 4, "file:///c.mp4", { blend: "difference" })]],
}));
accept("blend_four_layers_mixed", wire({
  layers: [
    [seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend: "overlay" })], [seg(0, 4, "file:///c.mp4")], [seg(0, 4, "file:///d.mp4", { blend: "exclusion" })],
  ],
}));
accept("blend_mixed_with_normal_segment", wire({
  layers: [[seg(0, 4)], [seg(0, 2, "file:///b.mp4", { blend: "overlay" }), seg(2, 4, "file:///c.mp4")]],
}));
accept("blend_with_chroma_geom_keys_freeze", wire({
  layers: [
    [seg(0, 4)],
    [seg(0, 4, "file:///b.mp4", { chroma: CH, blend: "hard-light", geom: GEOM, keyframes: [...OPACITY_KEYS, ...TRANSFORM_KEYS], freeze: { at: 1 } })],
  ],
}));
accept("blend_with_look", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend: "soft-light", look: LOOK })]], luts: LUTS,
}));
accept("blend_base_has_transition", wire({
  layers: [
    [seg(0, 2), seg(2, 4, "file:///b.mp4", { transitionIn: { type: "fade", durationSec: 0.5 } })],
    [seg(0, 4, "file:///c.mp4", { blend: "multiply" })],
  ],
}));
accept("blend_dup_last_wins", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend: "multiply" })]] }), [
  ['"blend":"multiply"', '"blend":"hue","blend":"screen"'],
]);
accept("blend_unicode_escape", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend: "multiply" })]] }), [
  ['"blend":"multiply"', '"blend":"multipl\\u0079"'],
]);
accept("blend_key_order_any", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { freeze: { at: 1 }, keyframes: OPACITY_KEYS, blend: "darken", geom: GEOM, chroma: CH })]],
}));
accept("blend_two_layers_only_top", wire({
  layers: [[seg(0, 2), seg(2, 4, "file:///a2.mp4")], [seg(0, 4, "file:///b.mp4", { blend: "lighten" })]],
}));
accept("blend_overlay_gap", wire({
  layers: [[seg(0, 4)], [seg(0, 1, "file:///b.mp4", { blend: "color-dodge" }), seg(2, 3, "file:///c.mp4", { blend: "color-burn" })]],
}));
accept("blend_overlay_beyond_duration", wire({ layers: [[seg(0, 4)], [seg(5, 7, "file:///b.mp4", { blend: "screen" })]], durationSec: 4 }));
accept("blend_with_audio_layers", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend: "multiply" })]],
  audioLayers: [{ id: "v1", kind: "clip", segments: [{ uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true }] }],
}));
accept("blend_dup_first_invalid_last_valid", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend: "multiply" })]] }), [
  ['"blend":"multiply"', '"blend":"normal","blend":"exclusion"'],
]);

const v1Ignored = [];
function ignore(id, body, replacements = []) {
  v1Ignored.push({ id, json: applyReplacements(id, JSON.stringify(body), replacements) });
}
const v1Base = () => wire({ version: 1, layers: [[seg(0, 4, "file:///a.mp4", { blend: "multiply" })]] });
ignore("v1_blend_ignored", v1Base());
ignore("v1_blend_garbage_ignored", v1Base(), [['"blend":"multiply"', '"blend":{"x":[1,2,{"y":null}]}']]);
ignore("v1_blend_normal_ignored", v1Base(), [['"blend":"multiply"', '"blend":"normal"']]);
ignore("v1_blend_null_ignored", v1Base(), [['"blend":"multiply"', '"blend":null']]);
ignore("v1_blend_number_ignored", v1Base(), [['"blend":"multiply"', '"blend":42']]);

const invalid = [];
function reject(group, id, body, code, replacements = []) {
  const json = applyReplacements(id, typeof body === "string" ? body : JSON.stringify(body), replacements);
  invalid.push({ id, group, code: code ?? "E_PLAN_INVALID", json });
}
const top = (blend) => [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { blend })]];
const twoMultiply = () => wire({ layers: top("multiply"), requires: REQ2 });
const T_BLEND = '"blend":"multiply"';

// type: 値が文字列でない
for (const [name, text] of [
  ["null", "null"], ["number_1", "1"], ["number_0", "0"], ["true", "true"], ["false", "false"], ["empty_array", "[]"], ["array_of_mode", '["multiply"]'],
  ["array_of_null", "[null]"], ["empty_object", "{}"], ["object_with_mode", '{"mode":"multiply"}'], ["float", "1.5"],
]) reject("type", `type_${name}`, twoMultiply(), undefined, [[T_BLEND, `"blend":${text}`]]);

// value: 11 個のどれとも一致しない文字列
for (const [name, value] of [
  ["normal", "normal"], ["empty", ""], ["capital_first", "Multiply"], ["upper", "MULTIPLY"], ["leading_space", " multiply"], ["trailing_space", "multiply "],
  ["camel_dodge", "colorDodge"], ["snake_dodge", "color_dodge"], ["hue", "hue"], ["saturation", "saturation"], ["color", "color"], ["luminosity", "luminosity"],
  ["plus_lighter", "plus-lighter"], ["fullwidth_m", "ｍultiply"], ["trailing_nul", "multiply\u0000"], ["trailing_newline", "multiply\n"],
  ["zero_width_prefix", "​multiply"], ["capital_overlay", "Overlay"], ["snake_soft", "soft_light"], ["joined_soft", "softlight"], ["plus_darker", "plus-darker"],
  ["dissolve", "dissolve"], ["capital_screen", "SCREEN"], ["space_only", " "], ["hyphen_hard", "hard_light"],
]) reject("value", `value_${name}`, twoMultiply(), undefined, [[T_BLEND, `"blend":${jsonOf(value)}`]]);

// placement: レイヤー 0 と audio セグメント
reject("placement", "base_single_layer", wire({ layers: [[seg(0, 4, "file:///a.mp4", { blend: "multiply" })]], requires: ["fx.blend"] }));
reject("placement", "base_two_layers", wire({ layers: [[seg(0, 4, "file:///a.mp4", { blend: "multiply" })], [seg(0, 4, "file:///b.mp4")]], requires: REQ2 }));
reject("placement", "base_and_top", wire({
  layers: [[seg(0, 4, "file:///a.mp4", { blend: "multiply" })], [seg(0, 4, "file:///b.mp4", { blend: "screen" })]], requires: REQ2,
}));
reject("placement", "base_second_segment", wire({
  layers: [[seg(0, 2), seg(2, 4, "file:///a2.mp4", { blend: "overlay" })], [seg(0, 4, "file:///b.mp4", { blend: "screen" })]], requires: REQ2,
}));
reject("placement", "base_three_layers", wire({
  layers: [[seg(0, 4, "file:///a.mp4", { blend: "multiply" })], [seg(0, 4, "file:///b.mp4")], [seg(0, 4, "file:///c.mp4", { blend: "screen" })]], requires: REQ2,
}));
{
  const audioSeg = { uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1, preservePitch: true, blend: "multiply" };
  reject("placement", "audio_segment", wire({ layers: top("multiply"), requires: REQ2, audioLayers: [{ id: "v1", kind: "clip", segments: [audioSeg] }] }));
  reject("placement", "audio_segment_bgm", wire({ layers: top("multiply"), requires: REQ2, audioLayers: [{ id: "b1", kind: "bgm", segments: [audioSeg] }] }));
  const plainAudio = { ...audioSeg };
  delete plainAudio.blend;
  reject("placement", "audio_segment_only", wire({
    layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4")]], requires: ["layer.multi"], audioLayers: [{ id: "v1", kind: "clip", segments: [audioSeg] }],
  }));
  reject("placement", "audio_second_layer", wire({
    layers: top("multiply"), requires: REQ2,
    audioLayers: [{ id: "v1", kind: "clip", segments: [plainAudio] }, { id: "v2", kind: "clip", segments: [audioSeg] }],
  }));
}

// requires
reject("requires", "blend_without_requires", wire({ layers: top("multiply"), requires: ["layer.multi"] }));
reject("requires", "requires_without_blend", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4")]], requires: REQ2 }));
reject("requires", "requires_blend_single_layer", wire({ layers: [[seg(0, 4)]], requires: ["fx.blend"] }));
reject("requires", "requires_descending", wire({ layers: top("multiply"), requires: ["layer.multi", "fx.blend"] }));
reject("requires", "requires_blend_without_layer_multi", wire({ layers: top("multiply"), requires: ["fx.blend"] }));
reject("requires", "requires_empty_with_blend", wire({ layers: top("multiply"), requires: [] }));
reject("requires", "requires_duplicate_blend", wire({ layers: top("multiply"), requires: ["fx.blend", "fx.blend", "layer.multi"] }));
reject("requires", "requires_blend_after_chroma", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { chroma: CH, blend: "multiply" })]], requires: ["fx.chroma", "fx.blend", "layer.multi"],
}));
reject("requires", "blend_and_chroma_requires_missing_chroma", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { chroma: CH, blend: "multiply" })]], requires: REQ2,
}));
reject("requires", "requires_blend_only_other_layer_multi", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4")]], requires: ["fx.blend"] }));
reject("requires", "requires_chroma_without_blend_with_blend_listed", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { chroma: CH })]], requires: ["fx.blend", "fx.chroma", "layer.multi"],
}));

// dup
reject("dup", "blend_dup_last_invalid", twoMultiply(), undefined, [[T_BLEND, '"blend":"multiply","blend":"hue"']]);
reject("dup", "blend_dup_last_normal", twoMultiply(), undefined, [[T_BLEND, '"blend":"multiply","blend":"normal"']]);
reject("dup", "blend_dup_last_null", twoMultiply(), undefined, [[T_BLEND, '"blend":"screen","blend":null']]);
reject("dup", "blend_dup_last_number", twoMultiply(), undefined, [[T_BLEND, '"blend":"screen","blend":7']]);

// version
reject("version", "v1_with_blend_requires", wire({ version: 1, requires: REQ2, layers: [[seg(0, 4)]] }), "E_PLAN_INVALID");
reject("version", "v1_with_blend_only_requires", wire({ version: 1, requires: ["fx.blend"], layers: [[seg(0, 4)]] }), "E_PLAN_INVALID");
reject("version", "v2_unknown_feature_beside_blend", wire({ layers: top("multiply"), requires: ["fx.blend", "fx.unknown", "layer.multi"] }), "E_PLAN_VERSION");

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

/** extra のキー順は chroma, blend, transitionIn, geom, keyframes, look, freeze */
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

const A = "file:///tone.mp4";
const B = "file:///b.mp4";
const C = "file:///c.mp4";
const D = "file:///d.mp4";

const builtCases = [];
function addBuilt(id, project, expectedPlan, options) {
  builtCases.push({ id, project, settings: SETTINGS, ...(options ? { options } : {}), json: JSON.stringify(expectedPlan) });
}

/** v1(tone.mp4)の上に v2(b.mp4)。overClip は上位クリップの追加項目 */
const pipProject = (overClip = {}) => baseProject({ tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B, ...overClip })])] });
const pipAudio = [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", [aseg(B, 0, 4, 0, 4)])];
const pipPlan = (requires, upperExtra = {}) => plan({
  requires, durationSec: 4, videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]), vlayer("v2", [vseg("c2", B, 0, 4, 0, 4, 1, upperExtra)])],
  audioLayers: pipAudio,
});

addBuilt("overlay_multiply", pipProject({ blendMode: "multiply" }), pipPlan(["fx.blend", "layer.multi"], { blend: "multiply" }));
addBuilt("overlay_normal_explicit", pipProject({ blendMode: "normal" }), pipPlan(["layer.multi"]));
addBuilt(
  "base_blend_ignored",
  baseProject({ tracks: [vtrack("v1", [clip("c1", { blendMode: "multiply" })])] }),
  plan({ requires: [], durationSec: 4, videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)])], audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)])] }),
);
addBuilt(
  "base_and_overlay_blend",
  baseProject({ tracks: [vtrack("v1", [clip("c1", { blendMode: "screen" })]), vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "multiply" })])] }),
  pipPlan(["fx.blend", "layer.multi"], { blend: "multiply" }),
);
addBuilt(
  "chroma_and_blend_key_order",
  pipProject({ chromaKey: CHROMA_ON, blendMode: "screen" }),
  pipPlan(["fx.blend", "fx.chroma", "layer.multi"], { chroma: CH, blend: "screen" }),
);
{
  const pieces = RAMP_PIECES.map(([start, end, sourceIn, sourceOut, speed]) => ({ start, end, sourceIn, sourceOut, speed }));
  const audioOf = () => pieces.map((p) => ({
    uri: B, start: p.start, end: p.end, sourceIn: p.sourceIn, sourceOut: p.sourceOut, speed: p.speed, gain: 1, preservePitch: true,
  }));
  addBuilt(
    "ramp_pieces",
    pipProject({ speedRamp: RAMP, blendMode: "overlay" }),
    plan({
      requires: ["fx.blend", "layer.multi"], durationSec: 4,
      videoLayers: [
        vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]),
        vlayer("v2", pieces.map((p) => vseg("c2", B, p.start, p.end, p.sourceIn, p.sourceOut, p.speed, { blend: "overlay" }))),
      ],
      audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", audioOf())],
    }),
  );
  const mixed = [
    ...pieces.slice(0, 3).map((p) => vseg("c2", B, p.start, p.end, p.sourceIn, p.sourceOut, p.speed, { blend: "hard-light" })),
    vseg("c2", B, pieces[3].start, pieces[3].end, pieces[3].sourceIn, pieces[3].sourceOut, pieces[3].speed, { blend: "hard-light", freeze: { at: 1.5 } }),
    vseg("c2", B, 1.8483924814931874, RAMP_END, 1.8273149657969219, 4, 1, { blend: "hard-light", freeze: { at: 1.8483924814931874 } }),
  ];
  addBuilt(
    "ramp_freeze_still",
    pipProject({ speedRamp: RAMP, freezeFrameAt: 1.5, blendMode: "hard-light" }),
    plan({
      requires: ["fx.blend", "layer.multi", "time.freeze"], durationSec: 4,
      videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]), vlayer("v2", mixed)],
      audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", audioOf())],
    }),
  );
}
addBuilt(
  "freeze_plain",
  pipProject({ freezeFrameAt: 1, blendMode: "soft-light" }),
  pipPlan(["fx.blend", "layer.multi", "time.freeze"], { blend: "soft-light", freeze: { at: 1 } }),
);
{
  const runs = (id, uri, extra) => [
    vseg(id, uri, 0, 1, 0, 4, 1, extra),
    vseg(id, uri, 1, 3, 1, 4, 1, { ...extra, look: LOOK }),
    vseg(id, uri, 3, 4, 3, 4, 1, extra),
  ];
  addBuilt(
    "look_split_runs",
    baseProject({
      tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "multiply" })])], adjustmentLayers: [warmLayer("w", 1, 3)],
    }),
    plan({
      requires: ["fx.blend", "layer.multi", "look.lut33"], durationSec: 4,
      videoLayers: [vlayer("v1", runs("c1", A, {})), vlayer("v2", runs("c2", B, { blend: "multiply" }))],
      audioLayers: pipAudio, luts: LUTS,
    }),
  );
}
addBuilt(
  "three_overlays_mixed",
  baseProject({
    tracks: [
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, blendMode: "multiply" })]),
      vtrack("v3", [clip("c3", { sourceUri: C, blendMode: "normal" })]),
      vtrack("v4", [clip("c4", { sourceUri: D, blendMode: "difference" })]),
    ],
  }),
  plan({
    requires: ["fx.blend", "layer.multi"], durationSec: 4,
    videoLayers: [
      vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]),
      vlayer("v2", [vseg("c2", B, 0, 4, 0, 4, 1, { blend: "multiply" })]),
      vlayer("v3", [vseg("c3", C, 0, 4, 0, 4)]),
      vlayer("v4", [vseg("c4", D, 0, 4, 0, 4, 1, { blend: "difference" })]),
    ],
    audioLayers: [
      alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", [aseg(B, 0, 4, 0, 4)]), alayer("v3", [aseg(C, 0, 4, 0, 4)]), alayer("v4", [aseg(D, 0, 4, 0, 4)]),
    ],
  }),
);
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
  const GEO = { crop: { t: 0.1, r: 0.1, b: 0.1, l: 0.1 }, flipH: true };
  const KEYS = [...OPACITY_KEYS, ...TRANSFORM_KEYS];
  const V1_CHROMA = { chroma: CH, geom: GEO, keyframes: KEYS };
  const v1Runs = [
    vseg("c1", A, 0, 0.5, 0, 4, 1, V1_CHROMA),
    vseg("c1", A, 0.5, 2, 0.5, 4, 1, { ...V1_CHROMA, look: LOOK }),
    vseg("c1", A, 2, 4, 2, 4, 1, V1_CHROMA),
    vseg("c2", B, 4, 8, 0, 4, 1, { transitionIn: { type: "fade", durationSec: 0.5 }, freeze: { at: 5 } }),
    vseg("c3", C, 8, 12, 0, 4, 1, { chroma: CH, transitionIn: { type: "slide-left", durationSec: 0.5 } }),
  ];
  const v2Runs = [
    vseg("d1", D, 0, 0.5, 0, 4, 1, { blend: "overlay" }),
    vseg("d1", D, 0.5, 2, 0.5, 4, 1, { blend: "overlay", look: LOOK }),
    vseg("d1", D, 2, 4, 2, 4, 1, { blend: "overlay" }),
  ];
  const allFeaturesProject = () => baseProject({
    tracks: [
      vtrack("v1", [
        clip("c1", {
          chromaKey: CHROMA_ON, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true,
          keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
          audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1,
        }),
        clip("c2", { sourceUri: B, timelineOffset: 4, transition: { type: "fade", duration: 0.5 }, freezeFrameAt: 1 }),
        clip("c3", { sourceUri: C, timelineOffset: 8, chromaKey: CHROMA_ON, transition: { type: "slide-left", duration: 0.5 } }),
      ]),
      vtrack("v2", [clip("d1", { sourceUri: D, blendMode: "overlay" })]),
      track("bgm", "b1", [clip("b1", { sourceUri: "file:///bed.m4a", duration: 12, trimEnd: 12, autoDuck: true, autoDuckAmount: 50 })]),
    ],
    adjustmentLayers: [warmLayer("w", 0.5, 2)],
    stickers: [{ id: "s1", emoji: "😀", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 4 }],
  });
  addBuilt(
    "with_all_features",
    allFeaturesProject(),
    plan({
      requires: capabilities.filter((name) => name !== "fx.mask"), durationSec: 12,
      videoLayers: [vlayer("v1", v1Runs), vlayer("v2", v2Runs)],
      audioLayers: [
        alayer("v1", [
          aseg(A, 0, 4, 0, 4, 1, { eq: VOICE, fade: { start: 0, end: 4, inSec: 1, outSec: 1 } }), aseg(B, 4, 8, 0, 4), aseg(C, 8, 12, 0, 4),
        ]),
        alayer("v2", [aseg(D, 0, 4, 0, 4)]),
        alayer("b1", [aseg("file:///bed.m4a", 0, 12, 0, 12, 1, { duck: { points: DUCK_POINTS } })], "bgm"),
      ],
      stickers: [{ id: "s1", emoji: "😀", start: 0, end: 4, x: 960, y: 540, sizePx: 192, scale: 1, rotationDeg: 0 }],
      luts: LUTS,
    }),
    { duck: { speech: [{ start: 1, end: 2.5 }, { start: 4, end: 5 }] } },
  );
}
addBuilt("omit_fx_blend", pipProject({ blendMode: "multiply" }), pipPlan(["layer.multi"]), { omit: ["fx.blend"] });
addBuilt(
  "omit_layer_multi",
  pipProject({ blendMode: "multiply" }),
  plan({ requires: [], durationSec: 4, videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)])], audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)])] }),
  { omit: ["layer.multi"] },
);
const built = builtCases;

// ---------------------------------------------------------------------------------------------
// 自己検査(blend-v2.json)
// ---------------------------------------------------------------------------------------------

assert.deepEqual([...vectorCapabilities].sort(), vectorCapabilities, "capabilities は昇順");
assert.equal(vectorCapabilities.length, 19);
assert.equal(vectorCapabilities[3], "fx.blend");
assert.equal(vectorCapabilities[5], "fx.chroma");
assert.equal(vectorCapabilities[12], "key.transform");
assert.equal(vectorCapabilities[13], "layer.multi");
assert.equal(vectorCapabilities[14], "look.lut33");
assert.equal(MODES.length, 11);
assert.equal(new Set(MODES).size, 11);

{
  const lists = { channel, pixels, chained, normalize, modeAt, atlas, built };
  for (const [name, list] of Object.entries(lists)) {
    const ids = list.map(({ id }) => id);
    assert.equal(new Set(ids).size, ids.length, `${name}: id の重複なし`);
  }
  const planIds = [...valid, ...v1Ignored, ...invalid].map(({ id }) => id);
  assert.equal(new Set(planIds).size, planIds.length, "plan id の重複なし");

  for (const entry of valid) {
    const body = JSON.parse(entry.json);
    assert.equal(body.version, 2, entry.id);
    assert.deepEqual(body.requires, derive(body.videoLayers.map((l) => l.segments)), `${entry.id} requires`);
    assert(body.videoLayers.length >= 2 && body.videoLayers.length <= MAX_LAYERS, `${entry.id} layer count`);
    assert.equal(entry.expected.length, body.videoLayers.length, entry.id);
    assert(body.requires.includes("fx.blend"), `${entry.id}: valid は fx.blend を使う`);
    assert.equal(body.videoLayers[0].segments.some((s) => Object.hasOwn(s, "blend")), false, `${entry.id}: レイヤー 0 に blend なし`);
    for (const list of entry.expected) for (const m of list) assert(m === null || MODES.includes(m), `${entry.id}: expected`);
  }
  for (const id of [
    "blend_min", "blend_all_modes", "blend_three_layers", "blend_mixed_with_normal_segment", "blend_with_chroma_geom_keys_freeze", "blend_with_look",
    "blend_base_has_transition", "blend_dup_last_wins", "blend_unicode_escape", "blend_key_order_any", "blend_two_layers_only_top", "blend_overlay_gap",
  ]) assert(valid.some((e) => e.id === id), `必須 valid ${id}`);
  assert.deepEqual(valid.find((e) => e.id === "blend_dup_last_wins").expected, [[null], ["screen"]]);
  assert.deepEqual(valid.find((e) => e.id === "blend_unicode_escape").expected, [[null], ["multiply"]]);
  assert.deepEqual(valid.find((e) => e.id === "blend_all_modes").expected, [[null], MODES]);
  assert.deepEqual(valid.find((e) => e.id === "blend_mixed_with_normal_segment").expected, [[null], ["overlay", null]]);
  for (const id of ["v1_blend_ignored", "v1_blend_garbage_ignored"]) assert(v1Ignored.some((e) => e.id === id), `必須 v1Ignored ${id}`);
  for (const id of ["blend_dup_last_wins", "blend_dup_last_invalid", "blend_dup_last_normal", "blend_unicode_escape"]) {
    assert(valid.some((e) => e.id === id) || invalid.some((e) => e.id === id), `必須 ${id}`);
  }
  for (const group of ["type", "value", "placement", "requires", "dup", "version"]) assert(invalid.some((e) => e.group === group), `invalid group ${group}`);
  for (const e of v1Ignored) assert.equal(JSON.parse(e.json).version, 1, e.id);
  for (const e of invalid.filter((x) => x.code === "E_PLAN_VERSION")) assert.equal(e.id, "v2_unknown_feature_beside_blend");

  const requiredBuilt = [
    "overlay_multiply", "overlay_normal_explicit", "base_blend_ignored", "base_and_overlay_blend", "chroma_and_blend_key_order", "ramp_pieces",
    "ramp_freeze_still", "freeze_plain", "look_split_runs", "three_overlays_mixed", "with_all_features", "omit_fx_blend", "omit_layer_multi",
  ];
  for (const id of requiredBuilt) assert(built.some((e) => e.id === id), `必須 built ${id}`);
  for (const b of built) {
    const body = JSON.parse(b.json);
    if (body.requires) {
      assert.deepEqual([...body.requires].sort(), body.requires, `${b.id} requires は昇順`);
      assert.equal(body.version, 2, b.id);
      assert.equal(body.requires.includes("layer.multi"), body.videoLayers.length >= 2, `${b.id}: layer.multi ⇔ 2 レイヤー以上`);
    } else {
      assert.equal(body.version, 1, b.id);
      assert.equal(body.videoLayers.length, 1, b.id);
    }
    let anyBlend = false;
    body.videoLayers.forEach((layer, li) => {
      for (const s of layer.segments) {
        const keys = Object.keys(s);
        assert(!("kind" in s), `${b.id}: kind なし`);
        if ("blend" in s) {
          anyBlend = true;
          assert(li > 0, `${b.id}: レイヤー 0 に blend なし`);
          assert(MODES.includes(s.blend), `${b.id}: blend は 11 個のどれか`);
          assert.equal(keys.indexOf("blend"), keys.indexOf("chroma") >= 0 ? keys.indexOf("chroma") + 1 : keys.indexOf("fit") + 1, `${b.id}: blend は chroma(無ければ fit)の直後`);
          if (keys.includes("geom")) assert(keys.indexOf("blend") < keys.indexOf("geom"), `${b.id}: blend は geom より前`);
          if (keys.includes("keyframes")) assert(keys.indexOf("blend") < keys.indexOf("keyframes"), `${b.id}: blend は keyframes より前`);
        }
        if (li > 0) assert(!("transitionIn" in s), `${b.id}: 上位に transitionIn なし`);
      }
    });
    assert.equal(Boolean(body.requires?.includes("fx.blend")), anyBlend, `${b.id}: fx.blend ⇔ blend あり`);
  }
}

// ---------------------------------------------------------------------------------------------
// 規模の下限(BL-C-11)
// ---------------------------------------------------------------------------------------------

const minimums = { channel: 1100, pixels: 600, chained: 40, normalize: 30, modeAt: 12, atlas: 6, built: 12 };
const blendFile = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-blend-spec.md sections 3 to 7 and 9 to 11, hand transcribed by scripts/gen-blend-vectors.mjs (node built-ins only, never lib/)",
  capabilities: vectorCapabilities,
  modes: MODES,
  notes: {
    channel: "B(cb, cs) of SPEC 4.2 for one channel, inputs clamped to 0..1; groups: grid (id grid_* is {0,.25,.5,.75,1}^2 x 11 modes, id rep_* is the SPEC 4.5 representative table), edge (exact), branch (+-1/255 around the 0.5 and 0.25 branches), bytes ({0,1,63,64,127,128,191,254,255}/255)",
    pixels: "backdrop and source are bytes; source is premultiplied [R,G,B,A] with R,G,B <= A. out = SPEC 4.1 over(mode, src/255, backdrop/255, opacity); mode null is plain source-over; bytes = round(255*out); gpu marks pixels a float32 kernel should reproduce within +-1 (SPEC 11.2)",
    chained: "chromaPixel is an id of chroma-v2.json pixels: src = (despilled/255*alpha, alpha) premultiplied, then over(mode, src, backdrop/255, opacity)",
    normalize: "input is the raw clip.blendMode; expected is the wire mode or null",
    modeAt: "spans are [startUs, endUs, mode|null] half-open; expected is the mode of the first span with startUs <= timeUs < endUs, else null",
    atlas: "SPEC 7.3 BlendMath.atlas; tiles in layer order, x/y in pixels from the top-left, anchors in NDC (up is +)",
    plans: "valid[].expected[layer][segment] is the segment's blend or null; v1Ignored plans parse with every blend null; invalid[].code is the expected error code",
    built: "project, settings and options are the inputs of buildRenderPlan; json is JSON.stringify of the expected plan",
  },
  channel,
  pixels,
  chained,
  normalize,
  modeAt,
  atlas,
  plans: { valid, v1Ignored, invalid },
  built,
};
for (const [name, count] of Object.entries(minimums)) assert(blendFile[name].length >= count, `${name} has ${blendFile[name].length} < ${count}`);
assert(valid.length >= 12 && v1Ignored.length >= 2 && invalid.length >= 40, "plan counts");
{
  // BL-C-11 のコマンドと同じ条件
  assert.equal(channel.filter((c) => c.group === "grid" && c.id.startsWith("grid_")).length, 275);
  assert.equal(channel.filter((c) => c.group === "bytes").length, 891);
  for (const group of ["grid", "edge", "branch", "bytes"]) assert(channel.some((c) => c.group === group), `channel group ${group}`);
  assert(pixels.some((p) => p.mode === null) && MODES.every((m) => pixels.some((p) => p.mode === m)), "pixels は 11 モードと null を含む");
  for (const alpha of [0, 1, 128, 255]) assert(pixels.some((p) => p.source[3] === alpha), `pixels A=${alpha}`);
  for (const o of OPACITIES) assert(pixels.some((p) => p.opacity === o), `pixels opacity=${o}`);
  assert(pixels.some((p) => p.gpu) && pixels.some((p) => !p.gpu), "gpu 印は true と false の両方がある");
}

// ---------------------------------------------------------------------------------------------
// DV ベクタ(§12.2)
// ---------------------------------------------------------------------------------------------

const FRAME_W = 1280;
const FRAME_H = 720;
// フィクスチャの公称色: base は縦 4 本の帯(各 320×720)、top は横 4 本の帯(各 1280×180)
const BASE_COLS = [[40, 40, 40], [128, 128, 128], [215, 215, 215], [200, 60, 120]];
const TOP_ROWS = [[64, 64, 64], [60, 180, 220], [200, 200, 200], [0, 255, 0]];
const TOLERANCE = { bg: 4, parity: 6, png: 3, hold: 12, stackExtra: 6, abs: 28, blendBase: 8 };
const SENSITIVITY_LIMIT = 8;
const PERTURB = 2 / 255;

// 式 DSL: ref(base | top | top_look)、const(0..255)、blend、mix
const ref = (name) => ({ ref: name });
const cst = (rgb) => ({ const: rgb });
const bl = (mode, backdrop, source, opacity = 1) => ({ blend: { mode, backdrop, source, opacity } });
const mix = (t, a, b) => ({ mix: { t, a, b } });

function leafNames(expr, set = new Set()) {
  if (expr.ref) set.add(expr.ref);
  else if (expr.blend) {
    leafNames(expr.blend.backdrop, set);
    leafNames(expr.blend.source, set);
  } else if (expr.mix) {
    leafNames(expr.mix.a, set);
    leafNames(expr.mix.b, set);
  }
  return set;
}
/** leaf(name) は 0〜1 の [r,g,b]。SPEC 4.1 の簡約形(ソースは不透明、αs = opacity) */
function evalExpr(expr, leaf) {
  if (expr.ref) return leaf(expr.ref);
  if (expr.const) return expr.const.map((v) => v / 255);
  if (expr.mix) {
    const a = evalExpr(expr.mix.a, leaf);
    const b = evalExpr(expr.mix.b, leaf);
    return a.map((v, i) => (1 - expr.mix.t) * v + expr.mix.t * b[i]);
  }
  const { mode, backdrop, source, opacity } = expr.blend;
  const cb = evalExpr(backdrop, leaf);
  const cs = evalExpr(source, leaf);
  return cb.map((v, i) => clamp01((1 - opacity) * v + opacity * channelRef(mode, v, cs[i])));
}
const nominalLeaf = (col, row, proxy = {}) => (name) => {
  const key = proxy[name] ?? name;
  if (key === "base") return BASE_COLS[col].map((v) => v / 255);
  if (key === "top") return TOP_ROWS[row].map((v) => v / 255);
  throw new Error(`leaf ${name}`);
};
/** セルごとの感度 s = 公称色の各チャンネルを (±2/255) に動かした全 4 通りでの出力変化の最大値 × 255 */
function sensitivity(expr, col, row, proxy) {
  const names = [...leafNames(expr)];
  const nominal = evalExpr(expr, nominalLeaf(col, row, proxy));
  let worst = 0;
  for (let mask = 0; mask < 1 << names.length; mask++) {
    const sign = new Map(names.map((name, i) => [name, mask & (1 << i) ? 1 : -1]));
    const leaf = (name) => nominalLeaf(col, row, proxy)(name).map((v) => clamp01(v + sign.get(name) * PERTURB));
    const moved = evalExpr(expr, leaf);
    moved.forEach((v, i) => {
      worst = Math.max(worst, Math.abs(v - nominal[i]) * 255);
    });
  }
  return worst;
}

const CELL_X = (col) => 160 + 320 * col;
const CELL_Y = (row) => 90 + 180 * row;
const cellId = (col, row) => `C${col}R${row}`;
const GRID_CELLS = [];
for (let row = 0; row < 4; row++) for (let col = 0; col < 4; col++) GRID_CELLS.push({ id: cellId(col, row), col, row, at: [CELL_X(col), CELL_Y(row)] });
const scaleAt = (cell, k) => ({ ...cell, at: cell.at.map((v) => Math.round(v * k)) });

/**
 * 判定チェック。judge = "sensitivity"(s ≤ 8 のセルだけ。許容差 8 + ceil(s) + extra、floor があれば max)か "all"(全セル。tol は名前付きの固定値)
 * 期待値は、control の測定色(base = control_base の列の色、top = control_top の行の色)を expect に入れてスクリプトが計算する。
 */
function blendCheck({ cells, frames, expect, judge = "sensitivity", tol, extra = 0, floor = null, proxy, label }) {
  const rows = cells.map((cell) => {
    const s = judge === "sensitivity" ? sensitivity(expect, cell.col, cell.row, proxy) : 0;
    return { ...cell, s: Math.round(s * 1000) / 1000 };
  });
  if (judge === "all") {
    return {
      type: "blendCells", label, frames, expect, judge, tol, cells: rows.map(({ id, col, row, at }) => ({ id, col, row, at })),
    };
  }
  const judged = rows.filter((r) => r.s <= SENSITIVITY_LIMIT);
  const skipped = rows.filter((r) => r.s > SENSITIVITY_LIMIT);
  const floorValue = floor ? TOLERANCE[floor] : 0;
  return {
    type: "blendCells", label, frames, expect, judge, tolRule: { base: TOLERANCE.blendBase, plusCeilS: true, extra, floor }, ...(proxy ? { judgeProxy: proxy } : {}),
    cells: judged.map(({ id, col, row, at, s }) => ({ id, col, row, at, s, tol: Math.max(floorValue, TOLERANCE.blendBase + Math.ceil(s) + extra) })),
    notJudged: skipped.map(({ id, s }) => ({ id, s })),
  };
}

const bandCheck = (fixture, axis, frames = [15, 60]) => ({
  type: "bandColor", fixture, axis, frames, rgb: axis === "cols" ? BASE_COLS : TOP_ROWS, tol: "abs",
});

// --- クロマ(BL-DV-14 の事前 assert 用。chroma SPEC §4.1〜§4.3 の α だけ。chroma-v2.json の green_default で検算する) ---
function chromaAlpha(rgb255, key) {
  const ycbcr = (r, g, b) => {
    const y = g + 0.299 * (r - g) + 0.114 * (b - g);
    return [y, (b - y) / 1.772, (r - y) / 1.402];
  };
  const [kr, kg, kb] = key.color.map((v) => v / 255);
  const [keyY, keyCb, keyCr] = ycbcr(kr, kg, kb);
  const chroma = Math.sqrt(keyCb * keyCb + keyCr * keyCr);
  const achromaticWeight = clamp01((0.08 - chroma) / (0.08 - 1 / 255));
  const lumaWeight = clamp01((0.35 - chroma) / (0.35 - 0.15));
  const neutralGain = 1 + (Math.max(0.5 / Math.max(chroma, 1e-6), 1) - 1) * (1 - lumaWeight);
  const chromaScale = (1 + 1.5 * achromaticWeight) * neutralGain;
  const similarity = key.similarity / 100;
  const smoothness = key.smoothness / 100;
  const [r, g, b] = rgb255.map((v) => v / 255);
  const [y, cb, cr] = ycbcr(r, g, b);
  const delta = y - keyY;
  const side = Math.max(delta < 0 ? keyY : 1 - keyY, 0.05);
  const gain = Math.min(2.5, achromaticWeight + (1 - achromaticWeight) / side);
  const L = delta * gain * lumaWeight;
  const d = clamp01(Math.sqrt(((cb - keyCb) * chromaScale) ** 2 + ((cr - keyCr) * chromaScale) ** 2 + L ** 2));
  if (d <= similarity) return 0;
  if (smoothness === 0) return 1;
  const t = clamp01((d - similarity) / smoothness);
  return t * t * (3 - 2 * t);
}
for (const pixel of chromaVectors.pixels.filter((p) => p.key === "green_default")) {
  const key = chromaVectors.keys.find((k) => k.id === "green_default").chroma;
  assert(Math.abs(chromaAlpha(pixel.rgb, key) - pixel.alpha) <= 1e-9, `chroma α の検算 ${pixel.id}`);
}
const DV_CHROMA = { color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 0 };
for (const [row, rgb] of TOP_ROWS.entries()) {
  const alpha = chromaAlpha(rgb, DV_CHROMA);
  if (row < 3) assert(alpha >= 1 - 1e-9, `BL-DV-14: R${row} の α は 1(${alpha})`);
  else assert.equal(alpha, 0, "BL-DV-14: R3 の α は 0");
}

// --- プラン(DV は 1280×720 の v2 / v1) ---
const BASE_URI = "file://{DIR}/blend-base.mp4";
const TOP_URI = "file://{DIR}/blend-top.mp4";
function dvPlan({ layers, durationSec = 3, requires, luts, width = FRAME_W, height = FRAME_H, background = [0, 0, 0, 1] }) {
  const derived = derive(layers);
  const body = {
    version: derived.length > 0 ? 2 : 1,
    ...(derived.length > 0 ? { requires: requires ?? derived } : {}),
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
const dseg = (uri, start, end, extra = {}, clipId) => ({
  clipId: clipId ?? `s${++dvSeq}`, uri, start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const baseSeg = (extra = {}, start = 0, end = 3) => dseg(BASE_URI, start, end, extra, "base");
const topSeg = (extra = {}, start = 0, end = 3) => dseg(TOP_URI, start, end, extra, "top");
const scaleKey = (v) => ({ prop: "scale", t: 0, v, ease: "linear" });
const opacityKey = (v) => ({ prop: "opacity", t: 0, v, ease: "linear" });
const dvProject = (tracks, extra = {}) => baseProject({
  videoUri: BASE_URI, tracks, ...extra,
});
const dvClip = (id, uri, o = {}) => clip(id, { sourceUri: uri, duration: 3, trimEnd: 3, ...o });

const dvCases = [];
function addCase(entry) {
  assert(!dvCases.some((c) => c.id === entry.id || c.name === entry.name), `DV case 重複 ${entry.id}`);
  dvCases.push(entry);
}
const ALL_FRAMES = [15, 60];

addCase({
  id: "BL-DV-00a", name: "control_base", fixtures: ["blend-base.mp4"],
  note: "v1 single layer: blend-base.mp4. Its four column bands have their nominal colours; every `base` leaf of the other cases is measured here.",
  checks: [bandCheck("blend-base.mp4", "cols")], plan: dvPlan({ layers: [[baseSeg()]] }),
});
addCase({
  id: "BL-DV-00b", name: "control_top", fixtures: ["blend-top.mp4"],
  note: "v1 single layer: blend-top.mp4. Its four row bands have their nominal colours; every `top` leaf of the other cases is measured here.",
  checks: [bandCheck("blend-top.mp4", "rows")], plan: dvPlan({ layers: [[topSeg()]] }),
});
addCase({
  id: "BL-DV-00c", name: "control_top_look", fixtures: ["blend-top.mp4"],
  note: "v2 single layer: blend-top.mp4 with the look WARM40 (look-v2.json blob). Its row bands, measured, are the `top_look` leaf of overlay_look. The table is inlined because the generic plan path of app/dv-export.tsx does not expand {{blob}} placeholders.",
  checks: [{ type: "bandMeasure", fixture: "blend-top.mp4", axis: "rows", frames: ALL_FRAMES, leaf: "top_look" }],
  plan: dvPlan({ layers: [[topSeg({ look: LOOK })]], luts: LUTS }),
});

const FULL_GRID = (extra) => blendCheck({ cells: GRID_CELLS, frames: ALL_FRAMES, ...extra });
const modeJudged = {};
MODES.forEach((mode, i) => {
  const id = `BL-DV-${String(i + 1).padStart(2, "0")}`;
  const check = FULL_GRID({ expect: bl(mode, ref("base"), ref("top")), label: `B(control_base, control_top) for ${mode}`, floor: "hold" });
  check.tolRule.floor = null;
  check.cells.forEach((c) => {
    c.tol = TOLERANCE.blendBase + Math.ceil(c.s);
  });
  modeJudged[mode] = check;
  addCase({
    id, name: `mode_${mode}`, fixtures: ["blend-base.mp4", "blend-top.mp4"],
    note: `Layer 0 = base, layer 1 = top with blend "${mode}". The 16 cells are (Cb, Cs) pairs; the cells with sensitivity <= 8 are judged against B(control_base, control_top).`,
    checks: [check], plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: mode })]] }),
  });
});
// 判定セルの数と分岐の両側(generator の assert)
for (const mode of MODES) {
  const cells = modeJudged[mode].cells;
  assert(cells.length >= 8, `${mode}: 判定セルは 8 個以上(${cells.length})`);
  const sides = (pick, threshold) => {
    const values = cells.flatMap((c) => (pick === "cb" ? BASE_COLS[c.col] : TOP_ROWS[c.row]).map((v) => v / 255));
    return values.some((v) => v <= threshold) && values.some((v) => v > threshold);
  };
  if (mode === "overlay") assert(sides("cb", 0.5), "overlay: Cb の分岐(0.5)の両側に判定セルがある");
  if (mode === "hard-light" || mode === "soft-light") assert(sides("cs", 0.5), `${mode}: Cs の分岐(0.5)の両側に判定セルがある`);
  if (mode === "soft-light") assert(sides("cb", 0.25), "soft-light: D の分岐(Cb = 0.25)の両側に判定セルがある");
}

addCase({
  id: "BL-DV-12", name: "normal_in_plan", fixtures: ["blend-base.mp4", "blend-top.mp4"],
  note: "Layer 1 has two segments: [0, 1.5) multiply, [1.5, 3) without blend. f15 is multiply; f60 is the plain layer: all 16 cells equal control_top (no carry-over of the mode; normal in a plan with blend equals BASE).",
  checks: [
    { ...FULL_GRID({ expect: bl("multiply", ref("base"), ref("top")), label: "f15 multiply" }), frames: [15] },
    { ...blendCheck({ cells: GRID_CELLS, frames: [60], expect: ref("top"), judge: "all", tol: "parity", label: "f60 normal = control_top" }) },
  ],
  plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: "multiply" }, 0, 1.5), topSeg({}, 1.5, 3)]] }),
});
addCase({
  id: "BL-DV-13", name: "multiply_opacity", fixtures: ["blend-base.mp4", "blend-top.mp4"],
  note: "Layer 1 has opacity 0.5 (fixed key) and multiply: 0.5*Cb + 0.5*multiply(Cb, Cs).",
  checks: [FULL_GRID({ expect: bl("multiply", ref("base"), ref("top"), 0.5), label: "0.5*Cb + 0.5*B" })],
  plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: "multiply", keyframes: [opacityKey(0.5)] })]] }),
});
{
  const rowCells = (rows) => GRID_CELLS.filter((c) => rows.includes(c.row));
  addCase({
    id: "BL-DV-14", name: "screen_chroma", fixtures: ["blend-base.mp4", "blend-top.mp4"], key: DV_CHROMA,
    note: "Layer 1 has chroma #00FF00 35/15/0 and screen. R0..R2 have alpha 1 under this key (asserted by the generator), R3 (0,255,0) has alpha 0: the R3 cells show control_base, the others screen(control_base, control_top).",
    checks: [
      blendCheck({ cells: rowCells([3]), frames: ALL_FRAMES, expect: ref("base"), judge: "all", tol: "bg", label: "R3 keyed out = control_base" }),
      blendCheck({ cells: rowCells([0, 1, 2]), frames: ALL_FRAMES, expect: bl("screen", ref("base"), ref("top")), label: "R0..R2 = screen" }),
    ],
    plan: dvPlan({ layers: [[baseSeg()], [topSeg({ chroma: DV_CHROMA, blend: "screen" })]] }),
  });
}
addCase({
  id: "BL-DV-15", name: "overlay_look", fixtures: ["blend-base.mp4", "blend-top.mp4"],
  note: "Layer 1 has the look WARM40 and overlay. The look is applied before the blend: expected = overlay(control_base, control_top_look). Cells are chosen with the nominal control_top as a stand-in for control_top_look (the script recomputes the sensitivity from the measured colours).",
  checks: [FULL_GRID({ expect: bl("overlay", ref("base"), ref("top_look")), proxy: { top_look: "top" }, label: "overlay(control_base, control_top_look)" })],
  plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: "overlay", look: LOOK })]], luts: LUTS }),
});
{
  // top を 0.5 倍に縮小(中央 640×360 = x 320..960、y 180..540)。縮小後の帯は 90 px ずつ(中心 y = 225, 315, 405, 495)
  const inner = [];
  for (const [xi, x] of [480, 800].entries()) {
    for (let row = 0; row < 4; row++) inner.push({ id: `IN_C${xi + 1}R${row}`, col: xi + 1, row, at: [x, 225 + 90 * row] });
  }
  const corners = [[0, 0], [3, 0], [0, 3], [3, 3]].map(([col, row]) => GRID_CELLS.find((c) => c.col === col && c.row === row));
  addCase({
    id: "BL-DV-16", name: "difference_transform", fixtures: ["blend-base.mp4", "blend-top.mp4"],
    note: "Layer 1 is scaled to 0.5 (centred) with difference. Inside the 640x360 rectangle the cells are measured at the centre of each shrunk band (x 480 / 800, y 225 / 315 / 405 / 495): difference(control_base, control_top). The four corner cells are outside the rectangle: control_base.",
    checks: [
      blendCheck({ cells: inner, frames: ALL_FRAMES, expect: bl("difference", ref("base"), ref("top")), label: "inside the rectangle" }),
      blendCheck({ cells: corners, frames: ALL_FRAMES, expect: ref("base"), judge: "all", tol: "bg", label: "outside the rectangle = control_base" }),
    ],
    plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: "difference", keyframes: [scaleKey(0.5)] })]] }),
  });
}
addCase({
  id: "BL-DV-17", name: "two_blends_stack", fixtures: ["blend-base.mp4", "blend-top.mp4"],
  note: "Three layers: base, top (multiply), base again (screen, opacity 0.5). C1 = multiply(base, top); C2 = 0.5*C1 + 0.5*screen(C1, base). Tolerance: first-stage + 6.",
  checks: [FULL_GRID({
    expect: bl("screen", bl("multiply", ref("base"), ref("top")), ref("base"), 0.5), extra: TOLERANCE.stackExtra, label: "C2 = 0.5*C1 + 0.5*screen(C1, base)",
  })],
  plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: "multiply" })], [baseSeg({ blend: "screen", keyframes: [opacityKey(0.5)] })]] }),
});
{
  const k = 1.5;
  addCase({
    id: "BL-DV-18", name: "four_layers", fixtures: ["blend-base.mp4", "blend-top.mp4"], size: [1920, 1080],
    note: "1080p output, four layers: base, top (multiply), base (screen), top (difference, opacity 0.5). C1 = multiply(base, top); C2 = screen(C1, base); C3 = 0.5*C2 + 0.5*difference(C2, top). Android uses a 2x2 atlas. Cell positions are scaled by 1.5.",
    checks: [blendCheck({
      cells: GRID_CELLS.map((c) => scaleAt(c, k)), frames: ALL_FRAMES, extra: TOLERANCE.stackExtra, label: "three stages",
      expect: bl("difference", bl("screen", bl("multiply", ref("base"), ref("top")), ref("base")), ref("top"), 0.5),
    })],
    plan: dvPlan({
      layers: [[baseSeg()], [topSeg({ blend: "multiply" })], [baseSeg({ blend: "screen" })], [topSeg({ blend: "difference", keyframes: [opacityKey(0.5)] })]],
      width: 1920, height: 1080,
    }),
  });
}
addCase({
  id: "BL-DV-19", name: "overlay_gap", fixtures: ["blend-base.mp4", "blend-top.mp4"],
  note: "Layer 1 exists only in [1, 2) (screen). f15 (0.5 s) and f75 (2.5 s) are the plain base; f45 (1.5 s) is screen(control_base, control_top).",
  checks: [
    blendCheck({ cells: GRID_CELLS, frames: [15, 75], expect: ref("base"), judge: "all", tol: "parity", label: "outside the segment = control_base" }),
    { ...FULL_GRID({ expect: bl("screen", ref("base"), ref("top")), label: "inside the segment" }), frames: [45] },
  ],
  plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: "screen" }, 1, 2)]] }),
});
addCase({
  id: "BL-DV-20", name: "base_fade_under_blend", fixtures: ["blend-base.mp4", "blend-top.mp4"],
  note: "Layer 0: base [0, 1.5) then top [1.5, 3) with a 1.0 s fade; layer 1: top (multiply) over the whole range. At p = 0.5 (f60) the backdrop is the half mix of control_base and control_top: multiply(0.5*base + 0.5*top, top). Android: held and L_0 share the same tile.",
  checks: [{ ...FULL_GRID({ expect: bl("multiply", mix(0.5, ref("base"), ref("top")), ref("top")), floor: "hold", label: "multiply over the faded backdrop" }), frames: [60] }],
  plan: dvPlan({
    layers: [[baseSeg({}, 0, 1.5), topSeg({ transitionIn: { type: "fade", durationSec: 1 } }, 1.5, 3)], [topSeg({ blend: "multiply" })]],
  }),
});
addCase({
  id: "BL-DV-21", name: "base_motion_under_blend", fixtures: ["blend-base.mp4", "blend-top.mp4"],
  note: "Same layout with a 1.0 s wipe-left transition on layer 0. At p = 0 (f45, 1.5 s) the backdrop is control_base: multiply(base, top). After the transition (f80, 2.67 s) it is control_top: multiply(top, top).",
  checks: [
    { ...FULL_GRID({ expect: bl("multiply", ref("base"), ref("top")), label: "p = 0" }), frames: [45] },
    { ...FULL_GRID({ expect: bl("multiply", ref("top"), ref("top")), label: "after the transition" }), frames: [80] },
  ],
  plan: dvPlan({
    layers: [[baseSeg({}, 0, 1.5), topSeg({ transitionIn: { type: "wipe-left", durationSec: 1 } }, 1.5, 3)], [topSeg({ blend: "multiply" })]],
  }),
});
addCase({
  id: "BL-DV-22", name: "freeze_overlay", fixtures: ["blend-base.mp4", "blend-top.mp4"],
  note: "Layer 1 is frozen at source second 1.0 with hard-light: f15 (playing) and f60 / f85 (held) have the same expectation hard-light(control_base, control_top).",
  checks: [{ ...FULL_GRID({ expect: bl("hard-light", ref("base"), ref("top")), floor: "hold", label: "hard-light, playing and held" }), frames: [15, 60, 85] }],
  plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: "hard-light", freeze: { at: 1 } })]] }),
});
{
  // レイヤー 0 は中央 400×720(x 440..840)だけを使う縦長のクロップ。左右 440 px は背景色 (51, 102, 153) のパディング
  const crop = { t: 0, r: 0.34375, b: 0, l: 0.34375 };
  const pad = GRID_CELLS.filter((c) => c.col === 0 || c.col === 3).map((c) => ({ ...c, id: `PAD_${c.id}` }));
  const inside = GRID_CELLS.filter((c) => c.col === 1 || c.col === 2);
  addCase({
    id: "BL-DV-23", name: "base_bg_gap", fixtures: ["blend-base.mp4", "blend-top.mp4"],
    note: "Layer 0 is cropped to a portrait strip (x 440..840 of the source, left and right padding) over background (0.2, 0.4, 0.6) = (51, 102, 153); layer 1 is top with multiply. The padding cells (columns C0 and C3) are multiply((51,102,153), control_top): the backdrop is the opaque composite including the background (D5). The inside cells are multiply(control_base, control_top).",
    checks: [
      blendCheck({ cells: pad, frames: ALL_FRAMES, expect: bl("multiply", cst([51, 102, 153]), ref("top")), label: "padding over the background colour" }),
      blendCheck({ cells: inside, frames: ALL_FRAMES, expect: bl("multiply", ref("base"), ref("top")), label: "inside the strip" }),
    ],
    plan: dvPlan({ layers: [[baseSeg({ geom: { crop } })], [topSeg({ blend: "multiply" })]], background: [0.2, 0.4, 0.6, 1] }),
  });
}
{
  const builtProject = dvProject(
    [
      vtrack("v1", [dvClip("c1", BASE_URI)]),
      vtrack("v2", [dvClip("c2", TOP_URI, { blendMode: "overlay", speedRamp: { preset: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 1.2 }] } })]),
    ],
  );
  addCase({
    id: "BL-DV-24", name: "built_project", fixtures: ["blend-base.mp4", "blend-top.mp4"],
    note: "buildRenderPlan on a project with two visible video tracks (array order = bottom to top): the second has blendMode overlay and a speed ramp. plan_built_project.json must require fx.blend and layer.multi; f15, f45 and f75 judged cells = overlay(control_base, control_top).",
    built: { layers: 2, requires: ["fx.blend", "layer.multi"], blendOnLayer: 1, mode: "overlay" },
    checks: [{ ...FULL_GRID({ expect: bl("overlay", ref("base"), ref("top")), label: "overlay over the ramped layer" }), frames: [15, 45, 75] }],
    build: { project: builtProject, settings: { quality: "medium", fps: 30, codec: "h264" } },
  });
}
addCase({
  id: "BL-DV-25", name: "built_base_ignored", fixtures: ["blend-base.mp4"],
  note: "buildRenderPlan on a single-track project whose only clip has blendMode multiply: the plan is v1 (no requires) and every band is control_base.",
  built: { layers: 1, version: 1 },
  checks: [{ ...blendCheck({ cells: GRID_CELLS, frames: ALL_FRAMES, expect: ref("base"), judge: "all", tol: "parity", label: "the base clip ignores blendMode" }) }],
  build: {
    project: dvProject([vtrack("v1", [dvClip("c1", BASE_URI, { blendMode: "multiply" })])]),
    settings: { quality: "medium", fps: 30, codec: "h264" },
  },
});
{
  const k = 3;
  addCase({
    id: "BL-DV-26", name: "uhd_two_layers", fixtures: ["blend-base.mp4", "blend-top.mp4"], size: [3840, 2160],
    note: "3840x2160 output, two layers, multiply. The export must succeed (Android atlas 7680x2160) and the f15 judged cells match multiply(control_base, control_top). Cell positions are scaled by 3. Three or more layers at UHD are outside the guarantee (SPEC 15 R4).",
    checks: [{ ...blendCheck({ cells: GRID_CELLS.map((c) => scaleAt(c, k)), frames: [15], expect: bl("multiply", ref("base"), ref("top")), label: "UHD multiply" }) }],
    plan: dvPlan({ layers: [[baseSeg()], [topSeg({ blend: "multiply" })]], width: 3840, height: 2160 }),
  });
}

// 各ケースの plan が自己無矛盾(requires = 使う feature)
for (const c of dvCases) {
  if (!c.plan) continue;
  assert.deepEqual(c.plan.requires ?? [], derive(c.plan.videoLayers.map((l) => l.segments)).filter((n) => n !== "layer.multi" || c.plan.videoLayers.length > 1), c.id);
  assert(c.plan.videoLayers.length <= MAX_LAYERS, c.id);
  c.plan.videoLayers.forEach((layer, li) => layer.segments.forEach((s) => assert(li > 0 || !("blend" in s), `${c.id}: レイヤー 0 に blend なし`)));
  for (const check of c.checks ?? []) {
    if (check.type !== "blendCells") continue;
    assert(check.cells.length >= 1, `${c.id}: 判定セルが 1 つ以上(${check.label})`);
    for (const f of check.frames) assert(Number.isInteger(f) && f >= 0 && f < c.plan.output.durationSec * 30, `${c.id}: frame ${f}`);
  }
}
assert.equal(dvCases.length, 3 + 11 + 15, "DV ケース数");
for (const mode of MODES) assert(dvCases.some((c) => c.name === `mode_${mode}`), `mode ケース ${mode}`);

const dvFrameCases = [
  ["BL-DF-1", "mode_multiply", 15, "Video"],
  ["BL-DF-2", "mode_soft-light", 15, "Video"],
  ["BL-DF-3", "freeze_overlay", 60, "Image"],
  ["BL-DF-4", "base_fade_under_blend", 60, "Blend"],
  ["BL-DF-5", "two_blends_stack", 15, "Video"],
].map(([id, planCase, frameIndex, route]) => {
  const target = dvCases.find((c) => c.name === planCase);
  assert(target, `frameCase の planCase ${planCase}`);
  assert(target.checks.some((ch) => ch.frames?.includes(frameIndex)), `${planCase}: frame ${frameIndex} は判定フレーム`);
  return { id, name: `bframe_${planCase}`, planCase, size: [FRAME_W, FRAME_H], frameIndex, output: `frame_bframe_${planCase}.png`, path: route };
});

const dvFile = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-blend-spec.md sections 4, 7.3 and 12.2, hand transcribed by scripts/gen-blend-vectors.mjs (node built-ins only, never lib/)",
  description: "Device vectors for the blend-mode export (fx.blend, spec 12.2). Plans are stored (templates over file://{DIR}/<fixture>.mp4); BL-DV-24 and BL-DV-25 are the only `build` cases. The gates BL-DV-F0 / SELF / LOG / REG / PV are not cases: they are the `gates` member below. BL-DV-00c and BL-DV-15 inline the table WARM40 of look-v2.json because the generic plan path of app/dv-export.tsx does not expand {{blob}} placeholders. Expected colours are computed by the check script from the measured control colours (never from the nominal ones); the per-cell `s` and `tol` here are only the generator's choice of judged cells (sensitivity <= 8 on the nominal colours) and the tolerance 8 + ceil(s) (+ extra for stack cases, max with the floor for hold cases). Layers are bottom first; layer 0 never carries blend.",
  capabilities: vectorCapabilities,
  renderFrameVersion: 1,
  frame: { width: FRAME_W, height: FRAME_H },
  fps: 30,
  fixtures: {
    "blend-base.mp4": "1280x720, 30 fps constant, 3 s (90 frames), H.264 yuv420p tagged BT.709 limited, no audio. Four vertical bands of 320x720: C0 (40,40,40), C1 (128,128,128), C2 (215,215,215), C3 (200,60,120). Recipe: the header of scripts/dv-blend-check.sh.",
    "blend-top.mp4": "Same format. Four horizontal bands of 1280x180: R0 (64,64,64), R1 (60,180,220), R2 (200,200,200), R3 (0,255,0). Stacked over the base they make 4x4 = 16 cells of 320x180; the cell (Cc, Rr) has the pair (Cb, Cs) = (base column c, top row r). Cells are measured as the 4x4 mean at the cell centre.",
  },
  cells: Object.fromEntries(GRID_CELLS.map((c) => [c.id, c.at])),
  nominal: { base: BASE_COLS, top: TOP_ROWS },
  tolerance: TOLERANCE,
  tolerances: {
    blend: "8 + ceil(s) where s = 255 * max change of the expected value when the measured colours move by +-2/255 per channel (all 4 combinations); only cells with s <= 8 are judged",
    stack: "the blend tolerance + stackExtra (6)",
    hold: "floor of 12 on the blend tolerance",
    flat: "bg 4, parity 6, png 3, abs 28 (named in `tol`)",
  },
  expressions: {
    ref: "base = control_base measured at the cell's column; top = control_top measured at the cell's row; top_look = control_top_look measured at the cell's row (all 0..1)",
    blend: "{mode, backdrop, source, opacity}: (1 - opacity) * backdrop + opacity * B(backdrop, source), clamped to 0..1 (SPEC 4.1 with an opaque source)",
    mix: "{t, a, b}: (1 - t) * a + t * b",
    const: "bytes 0..255",
  },
  checkTypes: {
    bandColor: "every band of the fixture equals rgb +-abs at the frames",
    bandMeasure: "no judgement: the measured bands are stored as the `leaf` for the other cases",
    blendCells: "per cell: measured RGB at `at` (4x4 mean) equals evaluate(expect) +-tol; judge all uses the named tolerance, judge sensitivity uses the per-cell tol",
  },
  launch: "manus20260214001357://dv-export?set=blend&run=<name> (Documents/dv-blend)",
  logContract: {
    everyLog: "capabilities: NativeExport.capabilities (15 names); renderFrameVersion: NativeExport.renderFrameVersion (1); tempAfter: names of entries in the native temporary directory after settlement; elapsedMs of every case is recorded",
    exportCase: "result?: {uri, durationSec}; error?: {code, message}; filesAfter: names of out_<name>.mp4 and out_<name>.partial.* present after the run; plan_<name>.json beside it for build cases",
    frameCase: "attempts: [{label, frameIndex, output, result?, error?, fileExists, elapsedMs}]; the PNG is compared with the same frame of out_<planCase>.mp4",
  },
  forbiddenTempPatterns: ["^NativeExport-", "^native-export-frame-", "\\.partial"],
  gates: {
    f0: { id: "BL-DV-F0", t: 0.5, note: "every band of both fixtures at 0.5 s is its nominal colour +-abs; a missing fixture is SKIP unless DV_REQUIRE_F0=1.", frames: { "blend-base.mp4": 90, "blend-top.mp4": 90 } },
    self: { id: "BL-DV-SELF", note: "the formulas inside scripts/dv-blend-check.sh reproduce the channel and pixels members of blend-v2.json within 1e-9.", vectors: "blend-v2.json", members: ["channel", "pixels"], tolerance: 1e-9 },
    log: { id: "BL-DV-LOG", note: "every log: capabilities has 15 names, renderFrameVersion is 1, no temporary file remains; the elapsed time of each case is recorded." },
    regression: {
      id: "BL-DV-REG",
      sets: ["adjust", "audio-duck", "audio-fx", "chroma", "freeze", "freeze-boundary", "geom", "key", "layer-multi", "look", "reverse", "sticker", "transform", "transition", "transition-motion"],
      note: "the existing 15 sets pass with their own check scripts.",
    },
    preview: { id: "BL-DV-PV", platform: "ios", note: "previewCapabilities has fx.blend and a project equivalent to mode_multiply loads in the realtime preview without an error event; a person checks one screenshot (manual)." },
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
noNegativeZero({ ...blendFile, plans: undefined, built: undefined }, "$blend");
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
const blendContent = `${render(blendFile, 2, 0)}\n`;
const dvContent = `${render(dvFile, 1, 0)}\n`;
// 往復: 出力は元の値と等しい
assert.deepEqual(JSON.parse(blendContent), JSON.parse(JSON.stringify(blendFile)), "blend-v2.json の往復");
assert.deepEqual(JSON.parse(dvContent), JSON.parse(JSON.stringify(dvFile)), "blend-v2-dv.json の往復");

if (check) {
  for (const [file, content] of [[out, blendContent], [outDv, dvContent]]) {
    if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
      console.error(`${file} differs from the regenerated vectors`);
      process.exitCode = 1;
    } else console.log(`ok: ${file} matches`);
  }
} else {
  for (const [file, content] of [[out, blendContent], [outDv, dvContent]]) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    console.log(`wrote ${file}`);
  }
  console.log(JSON.stringify({
    channel: channel.length, pixels: pixels.length, chained: chained.length, normalize: normalize.length, modeAt: modeAt.length, atlas: atlas.length,
    valid: valid.length, v1Ignored: v1Ignored.length, invalid: invalid.length, built: built.length, dvCases: dvCases.length, dvFrameCases: dvFrameCases.length,
  }));
}
