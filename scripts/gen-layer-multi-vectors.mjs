#!/usr/bin/env node
// 1C-2(layer.multi)の共有テストベクタ生成器。
// SPEC .omc/plans/render-plan-v2-layer-multi-spec.md の §3・§4・§5・§6・§7.3・§9・§11 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ とネイティブ実装は import も実行もしない。出力は決定的(乱数はシード付き)。
// 例外として、既存の凍結ベクタ look-v2.json の blobs.WARM40(LUT の実データ)を読み取り専用で参照する(1C の生成器と同じ扱い)。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let out = fileURLToPath(new URL("../modules/native-export/test-vectors/layer-multi-v2.json", import.meta.url));
const lookVectorsPath = fileURLToPath(new URL("../modules/native-export/test-vectors/look-v2.json", import.meta.url));
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-layer-multi-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

// §2 D1: 14 名・昇順(audio.duck SPEC §2)。layer.multi は index 8(key.transform と look.lut33 の間)
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const MAX_LAYERS = 4;

// ---------------------------------------------------------------------------------------------
// §4 の式(独立実装・倍精度)
//   C_n = P_n.rgb·o_n + C_{n−1}·(1 − P_n.a·o_n)
//   straight(P, o) = P.a > 0 ? (P.rgb / P.a, P.a·o) : (0, 0, 0, 0)
// ---------------------------------------------------------------------------------------------

const overRef = (src, dst, opacity) => {
  const k = 1 - src[3] * opacity;
  return [src[0] * opacity + dst[0] * k, src[1] * opacity + dst[1] * k, src[2] * opacity + dst[2] * k];
};
const straightRef = (src, opacity) => (src[3] > 0 ? [src[0] / src[3], src[1] / src[3], src[2] / src[3], src[3] * opacity] : [0, 0, 0, 0]);

/** F6 のブレンド(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)に straight 形を通した結果。over と一致する(§4) */
const blendStraight = (s, dst) => [
  s[0] * s[3] + dst[0] * (1 - s[3]),
  s[1] * s[3] + dst[1] * (1 - s[3]),
  s[2] * s[3] + dst[2] * (1 - s[3]),
];

const premultiply = (rgb, alpha) => [rgb[0] * alpha, rgb[1] * alpha, rgb[2] * alpha, alpha];

const BLACK = [0, 0, 0];
const WHITE = [1, 1, 1];
const MID = [0.2, 0.4, 0.6];
const DST_NAMES = new Map([["black", BLACK], ["white", WHITE], ["mid", MID]]);

// 1C §4.6 の代表画素(α と despill 後の byte 値)。lib を実行して得た値を転記したもの
const SPEC46 = [
  { id: "green_0_255_0", alpha: 0, rgb255: [74.8425, 202.3425, 74.8425] },
  { id: "green_255_255_255", alpha: 1, rgb255: [255, 255, 255] },
  { id: "green_224_172_140", alpha: 1, rgb255: [224, 172, 140] },
  { id: "green_120_200_120", alpha: 0.03322002687689326, rgb255: [143.48, 183.48, 143.48] },
  { id: "green_90_160_90", alpha: 0.15497469717600112, rgb255: [110.545, 145.545, 110.545] },
  { id: "green_150_190_140", alpha: 0.6558172988110801, rgb255: [160.661988, 182.498465, 150.661988] },
  { id: "magenta_200_120_200", alpha: 0.03322002687689354, rgb255: [176.52, 136.52, 176.52] },
];
const spec46Src = (entry) => premultiply(entry.rgb255.map((v) => v / 255), entry.alpha);

const over = [];
function addOver(id, src, dst, opacity) {
  over.push({ id, src, dst, opacity, out: overRef(src, dst, opacity) });
  return over.at(-1).out;
}

// α = 0 / 1 / 中間 × opacity = 0 / 0.5 / 1 × dst = 黒 / 白 / (0.2, 0.4, 0.6)
for (const [alphaName, alpha] of [["a0", 0], ["a1", 1], ["a05", 0.5]]) {
  const src = alpha === 0 ? [0, 0, 0, 0] : premultiply([0.8, 0.3, 0.1], alpha);
  for (const [opName, opacity] of [["o0", 0], ["o05", 0.5], ["o1", 1]]) {
    for (const [dstName, dst] of DST_NAMES) addOver(`${alphaName}_${opName}_${dstName}`, src, dst, opacity);
  }
}
// α の別値(premultiplied なので α = 0 の RGB は常に 0。RGB が 0 でない α = 0 は straight だけが扱う)
addOver("a025_o1_mid", premultiply([0.2, 0.9, 0.5], 0.25), MID, 1);
addOver("a075_o05_white", premultiply([0.1, 0.2, 0.3], 0.75), WHITE, 0.5);
// 1C §4.6 の代表画素を premultiply した値
for (const entry of SPEC46) {
  addOver(`spec46_${entry.id}_o1_mid`, spec46Src(entry), MID, 1);
  addOver(`spec46_${entry.id}_o05_white`, spec46Src(entry), WHITE, 0.5);
}
// 2 段重ね(1 段目の out を 2 段目の dst に使う)3 件
for (const [n, first, second] of [
  [1, { src: premultiply([0.8, 0.3, 0.1], 0.5), opacity: 1 }, { src: premultiply([0.1, 0.6, 0.9], 0.4), opacity: 0.5 }],
  [2, { src: premultiply([0.2, 0.2, 0.9], 1), opacity: 0.5 }, { src: premultiply([0.9, 0.1, 0.1], 0.25), opacity: 1 }],
  [3, { src: spec46Src(SPEC46[5]), opacity: 1 }, { src: spec46Src(SPEC46[4]), opacity: 0.75 }],
]) {
  const middle = addOver(`chain${n}_stage1`, first.src, BLACK, first.opacity);
  addOver(`chain${n}_stage2`, second.src, middle, second.opacity);
}

const straight = [];
function addStraight(id, src, opacity) {
  const outValue = straightRef(src, opacity);
  straight.push({ id, src, opacity, out: outValue });
}
for (const [alphaName, alpha] of [["a0", 0], ["a025", 0.25], ["a05", 0.5], ["a1", 1]]) {
  const src = alpha === 0 ? [0, 0, 0, 0] : premultiply([0.8, 0.3, 0.1], alpha);
  for (const [opName, opacity] of [["o0", 0], ["o05", 0.5], ["o1", 1]]) addStraight(`${alphaName}_${opName}`, src, opacity);
}
// α = 0 は RGB が 0 でなくても全成分 0
addStraight("a0_nonzero_rgb_o1", [0.3, 0.2, 0.1, 0], 1);
addStraight("a0_nonzero_rgb_o05", [0.9, 0.9, 0.9, 0], 0.5);
// 極小 α(割り算の精度)
addStraight("tiny_alpha_o1", [1e-10, 5e-11, 0, 1e-9], 1);
addStraight("tiny_alpha_o05", [1e-10, 5e-11, 2e-10, 1e-9], 0.5);
for (const entry of SPEC46) {
  addStraight(`spec46_${entry.id}_o1`, spec46Src(entry), 1);
  addStraight(`spec46_${entry.id}_o05`, spec46Src(entry), 0.5);
}

// 式の整合: straight 形を F6 のブレンドに通すと over と一致する(§4 の注記)
for (const entry of over) {
  const s = straightRef(entry.src, entry.opacity);
  const viaBlend = s[3] > 0 ? blendStraight(s, entry.dst) : entry.dst;
  entry.out.forEach((v, i) => assert(Math.abs(v - viaBlend[i]) <= 1e-12, `${entry.id}: straight をブレンドした結果が over と一致 [${i}]`));
}

// ---------------------------------------------------------------------------------------------
// coverage(§7.3: 昇順で重ならない半開区間 [start, end)。内側 1、外 0)
// ---------------------------------------------------------------------------------------------

const alphaScaleRef = (intervals, t) => (intervals.some(([s, e]) => s <= t && t < e) ? 1 : 0);
const coverage = [];
function addCoverage(id, intervalsUs, times) {
  for (let i = 1; i < intervalsUs.length; i++) assert(intervalsUs[i - 1][1] <= intervalsUs[i][0], `${id}: 昇順で重ならない`);
  for (const [s, e] of intervalsUs) assert(s < e, `${id}: 空区間なし`);
  coverage.push({ id, intervalsUs, probes: times.map((tUs) => ({ tUs, alphaScale: alphaScaleRef(intervalsUs, tUs) })) });
}
addCoverage("empty", [], [-1, 0, 1, 500_000, 1_000_000, 9_999_999_999]);
addCoverage("single_from_zero", [[0, 1_000_000]], [-1, 0, 1, 500_000, 999_999, 1_000_000, 1_000_001]);
addCoverage("single_offset", [[500, 1500]], [0, 499, 500, 501, 1000, 1499, 1500, 1501]);
addCoverage("two_with_gap", [[0, 100], [200, 300]], [-1, 0, 99, 100, 101, 150, 199, 200, 201, 299, 300, 301]);
addCoverage("adjacent_intervals", [[0, 100], [100, 200]], [0, 99, 100, 101, 199, 200]);
addCoverage("one_microsecond_wide", [[10, 11]], [8, 9, 10, 11, 12]);
addCoverage("large_values", [[3_000_000_000, 4_000_000_000]], [2_999_999_999, 3_000_000_000, 3_500_000_000, 3_999_999_999, 4_000_000_000]);
addCoverage(
  "five_intervals",
  [[100, 200], [300, 400], [500, 600], [700, 800], [900, 1000]],
  [0, 99, 100, 199, 200, 299, 300, 399, 400, 499, 500, 599, 600, 699, 700, 799, 800, 899, 900, 999, 1000, 1001],
);
addCoverage("starts_after_zero_probe_before", [[1_000_000, 2_000_000]], [-5, 0, 999_999, 1_000_000, 1_999_999, 2_000_000]);
addCoverage("typical_fps_grid", [[0, 1_000_000], [2_000_000, 2_500_000]], [0, 33_333, 999_999, 1_000_000, 1_999_999, 2_000_000, 2_499_999, 2_500_000]);

// ---------------------------------------------------------------------------------------------
// slices(§9.2: 各レイヤーは 0 から同じ終端まで隙間なく並ぶ区間列。全レイヤーの切れ目で切る)
// ---------------------------------------------------------------------------------------------

function mergeRef(layers) {
  const end = layers[0].at(-1)[1];
  for (const layer of layers) {
    assert.equal(layer[0][0], 0, "各レイヤーは 0 から");
    assert.equal(layer.at(-1)[1], end, "各レイヤーは同じ終端");
    for (let i = 1; i < layer.length; i++) assert.equal(layer[i - 1][1], layer[i][0], "隙間なし");
  }
  const cuts = [...new Set(layers.flatMap((layer) => layer.flatMap(([s, e]) => [s, e])))].sort((a, b) => a - b);
  const slices = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const startUs = cuts[i];
    const endUs = cuts[i + 1];
    slices.push({ startUs, endUs, indices: layers.map((layer) => layer.findIndex(([s, e]) => s <= startUs && startUs < e)) });
  }
  return slices;
}
const slices = [];
function addSlices(id, layers) {
  slices.push({ id, layers, expected: mergeRef(layers) });
}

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
const random = rng(20261215);
/** 0 から end までを n 個に分ける区間列(切れ目は乱数、昇順・重複なし) */
function randomLayer(end, n) {
  const cuts = new Set();
  while (cuts.size < n - 1) cuts.add(1 + Math.floor(random() * (end - 1)));
  const sorted = [0, ...[...cuts].sort((a, b) => a - b), end];
  return sorted.slice(0, -1).map((s, i) => [s, sorted[i + 1]]);
}

addSlices("single_layer", [[[0, 1000], [1000, 2500], [2500, 4000]]]);
addSlices("single_layer_one_interval", [[[0, 4000]]]);
addSlices("two_identical_layers", [[[0, 1000], [1000, 4000]], [[0, 1000], [1000, 4000]]]);
addSlices("two_layers_offset_cuts", [[[0, 3000], [3000, 6000]], [[0, 2000], [2000, 4000], [4000, 6000]]]);
addSlices("one_interval_vs_many", [[[0, 5000]], [[0, 1000], [1000, 2000], [2000, 3000], [3000, 5000]]]);
addSlices("three_layers_interleaved", [
  [[0, 1500], [1500, 4500], [4500, 6000]],
  [[0, 1000], [1000, 2000], [2000, 6000]],
  [[0, 2500], [2500, 3500], [3500, 6000]],
]);
addSlices("partially_coinciding_cuts", [[[0, 2000], [2000, 4000], [4000, 8000]], [[0, 2000], [2000, 3000], [3000, 8000]]]);
addSlices("four_layers_with_one_microsecond_slice", [
  [[0, 1_000_000], [1_000_000, 2_000_000]],
  [[0, 999_999], [999_999, 2_000_000]],
  [[0, 1_000_001], [1_000_001, 2_000_000]],
  [[0, 2_000_000]],
]);
addSlices("large_values", [
  [[0, 1_234_567_890], [1_234_567_890, 3_600_000_000]],
  [[0, 600_000_000], [600_000_000, 3_600_000_000]],
]);
addSlices("random_two_layers", [randomLayer(10_000, 8), randomLayer(10_000, 8)]);
addSlices("random_four_layers", [randomLayer(100_000, 6), randomLayer(100_000, 7), randomLayer(100_000, 5), randomLayer(100_000, 9)]);

// ---------------------------------------------------------------------------------------------
// inputs(§7.3 の表: 0 クロック / 1…k = L_k … L_1 / k+1 = L_0 / k+2 = held)
//   overlays[i] はレイヤー i+1 の入力 index。レイヤー j の index は k + 1 − j
// ---------------------------------------------------------------------------------------------

const inputs = [];
for (const k of [0, 1, 2, 3]) {
  for (const held of [false, true]) {
    inputs.push({
      overlays: k,
      held,
      expected: {
        clock: 0,
        overlays: Array.from({ length: k }, (_, i) => k - i),
        main: k + 1,
        held: held ? k + 2 : null,
      },
    });
  }
}
assert.deepEqual(inputs[0].expected, { clock: 0, overlays: [], main: 1, held: null });
assert.deepEqual(inputs[1].expected, { clock: 0, overlays: [], main: 1, held: 2 });
assert.deepEqual(inputs[6].expected, { clock: 0, overlays: [3, 2, 1], main: 4, held: null });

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
const CH_BLUE = { color: [0, 71, 255], similarity: 20, smoothness: 10, spill: 30 };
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
/** 1 つの映像セグメント(builder と同じキー順にするため extra は chroma, transitionIn, geom, keyframes, look, freeze の順で渡す) */
const seg = (start, end, uri = "file:///a.mp4", extra = {}) => ({
  clipId: `c${++clipSeq}`, uri, start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});

function derive(layers) {
  const set = new Set();
  const all = layers.flat();
  for (const s of all) {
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

function wire({ layers, durationSec, requires, version = 2, luts } = {}) {
  const duration = durationSec ?? Math.max(...layers[0].map((s) => s.end));
  const body = {
    version,
    ...(version === 2 ? { requires: requires ?? derive(layers) } : requires ? { requires } : {}),
    output: {
      width: 1280, height: 720, videoBitrate: 4000000, audioBitrate: 128000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec: duration, background: [0, 0, 0, 1],
    },
    videoLayers: layers.map((segments, index) => ({ id: `v${index + 1}`, segments })),
    audioLayers: [],
    texts: [],
  };
  if (luts) body.luts = luts;
  return body;
}

const applyReplacements = (id, text, replacements) => {
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    assert.equal(text.split(from).length, 2, `${id}: replacement target ${from} は 1 回だけ現れる`);
    text = text.replace(from, to);
  }
  return text;
};

const unzero = (v) => (v === 0 ? 0 : v);
function summarize(s) {
  return {
    uri: s.uri,
    start: s.start,
    end: s.end,
    chroma: s.chroma
      ? { color: s.chroma.color.map(unzero), similarity: unzero(s.chroma.similarity), smoothness: unzero(s.chroma.smoothness), spill: unzero(s.chroma.spill) }
      : null,
    lutId: s.look?.lutId ?? null,
    freezeAt: s.freeze?.at ?? null,
    geom: s.geom !== undefined,
    keys: s.keyframes?.length ?? 0,
    transition: s.transitionIn?.type ?? null,
  };
}

const valid = [];
function accept(id, body, replacements = []) {
  const json = applyReplacements(id, JSON.stringify(body), replacements);
  const parsed = JSON.parse(json);
  valid.push({ id, json, expected: { layers: parsed.videoLayers.map((layer) => layer.segments.map(summarize)) } });
}

const jsonOf = (value) => JSON.stringify(value);

accept("two_layers_min", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4")]] }));
accept("four_layers_max", wire({
  layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4")], [seg(0, 4, "file:///c.mp4")], [seg(0, 4, "file:///d.mp4")]],
}));
accept("overlay_before_base_end", wire({
  layers: [[seg(0, 2), seg(2, 4, "file:///b.mp4")], [seg(0.5, 1.5, "file:///c.mp4"), seg(1.5, 3.5, "file:///d.mp4")]],
}));
accept("overlay_all_features", wire({
  layers: [
    [seg(0, 4)],
    [seg(0, 4, "file:///b.mp4", { chroma: CH, geom: GEOM, keyframes: [...OPACITY_KEYS, ...TRANSFORM_KEYS], look: LOOK, freeze: { at: 1 } })],
  ],
  luts: LUTS,
}));
accept("overlay_only_look", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { look: LOOK })]], luts: LUTS }));
accept("overlay_only_chroma", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { chroma: CH })]] }));
accept("base_transition_with_overlay", wire({
  layers: [
    [seg(0, 2), seg(2, 4, "file:///b.mp4", { transitionIn: { type: "fade", durationSec: 0.5 } })],
    [seg(0, 4, "file:///c.mp4")],
  ],
}));
accept("base_motion_with_overlay", wire({
  layers: [
    [seg(0, 2), seg(2, 4, "file:///b.mp4", { transitionIn: { type: "slide-left", durationSec: 0.5 } })],
    [seg(0, 4, "file:///c.mp4", { chroma: CH_BLUE })],
  ],
}));
accept("overlay_beyond_duration", wire({ layers: [[seg(0, 4)], [seg(5, 7, "file:///b.mp4")]], durationSec: 4 }));
accept("overlay_starts_exactly_at_duration", wire({ layers: [[seg(0, 4)], [seg(4, 6, "file:///b.mp4")]], durationSec: 4 }));
accept("overlay_gap_between_segments", wire({ layers: [[seg(0, 4)], [seg(0, 1, "file:///b.mp4"), seg(2, 3, "file:///c.mp4")]] }));
accept("overlay_starts_late", wire({ layers: [[seg(0, 4)], [seg(2.5, 3.5, "file:///b.mp4")]] }));
accept("overlay_crop_only", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { geom: { crop: GEOM.crop } })]] }));
accept("overlay_flip_v_only", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { geom: { flipV: true } })]] }));
accept("overlay_opacity_only", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { keyframes: OPACITY_KEYS })]] }));
accept("overlay_transform_only", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { keyframes: TRANSFORM_KEYS })]] }));
accept("overlay_freeze_only", wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { freeze: { at: 2 } })]] }));
accept("overlay_same_uri_as_base", wire({ layers: [[seg(0, 4)], [seg(0, 4)]] }));
{
  // レイヤーの id は読まない: 同じ id が並んでも有効
  const body = wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4")]] });
  body.videoLayers[1].id = body.videoLayers[0].id;
  accept("layers_with_same_id", body);
}
{
  const lookBody = wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { look: LOOK })]], luts: LUTS });
  accept("overlay_look_dup_last_wins", lookBody, [[`"look":${jsonOf(LOOK)}`, `"look":{},"look":${jsonOf(LOOK)}`]]);
  const freezeBody = wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { freeze: { at: 1 } })]] });
  accept("overlay_freeze_dup_last_wins", freezeBody, [['"freeze":{"at":1}', '"freeze":{},"freeze":{"at":1}']]);
  const chromaBody = wire({ layers: [[seg(0, 4)], [seg(0, 4, "file:///b.mp4", { chroma: CH })]] });
  accept("overlay_chroma_dup_last_wins", chromaBody, [[`"chroma":${jsonOf(CH)}`, `"chroma":{},"chroma":${jsonOf(CH)}`]]);
}

const invalid = [];
function reject(group, id, body, code, replacements = []) {
  const json = applyReplacements(id, typeof body === "string" ? body : JSON.stringify(body), replacements);
  invalid.push({ id, group, code: code ?? "E_PLAN_INVALID", json });
}
const two = (overlay = seg(0, 4, "file:///b.mp4"), base = seg(0, 4)) => [[base], [overlay]];

// count
{
  const zero = wire({ layers: [[seg(0, 4)]], requires: [] });
  zero.videoLayers = [];
  reject("count", "v2_zero_layers", zero);
  const five = wire({ layers: [0, 1, 2, 3, 4].map((i) => [seg(0, 4, `file:///m${i}.mp4`)]) });
  reject("count", "v2_five_layers", five);
  reject("count", "v1_two_layers", wire({ version: 1, layers: two() }));
  const notArray = wire({ version: 1, layers: [[seg(0, 4)]] });
  notArray.videoLayers = notArray.videoLayers[0];
  reject("count", "layers_not_array", notArray);
  const isNull = wire({ layers: [[seg(0, 4)]], requires: [] });
  isNull.videoLayers = null;
  reject("count", "layers_null", isNull);
  const notObject = wire({ layers: two() });
  notObject.videoLayers[1] = 7;
  reject("count", "layer_not_object", notObject);
}

// requires(LM-04 の 3 形、上位だけが使う feature、未使用の feature)
reject("requires", "two_layers_without_layer_multi", wire({ layers: [[seg(0, 4, "file:///a.mp4", { chroma: CH })], [seg(0, 4, "file:///b.mp4")]], requires: ["fx.chroma"] }));
reject("requires", "one_layer_with_layer_multi", wire({ layers: [[seg(0, 4)]], requires: ["layer.multi"] }));
reject("requires", "requires_descending", wire({ layers: [[seg(0, 4, "file:///a.mp4", { chroma: CH })], [seg(0, 4, "file:///b.mp4")]], requires: ["layer.multi", "fx.chroma"] }));
reject("requires", "overlay_chroma_without_fx_chroma", wire({ layers: two(seg(0, 4, "file:///b.mp4", { chroma: CH })), requires: ["layer.multi"] }));
reject("requires", "fx_chroma_without_any_chroma", wire({ layers: two(), requires: ["fx.chroma", "layer.multi"] }));
reject("requires", "overlay_only_crop_without_requires", wire({ layers: two(seg(0, 4, "file:///b.mp4", { geom: { crop: GEOM.crop } })), requires: ["layer.multi"] }));
reject("requires", "overlay_only_flip_without_requires", wire({ layers: two(seg(0, 4, "file:///b.mp4", { geom: { flipH: true } })), requires: ["layer.multi"] }));
reject("requires", "overlay_only_opacity_without_requires", wire({ layers: two(seg(0, 4, "file:///b.mp4", { keyframes: OPACITY_KEYS })), requires: ["layer.multi"] }));
reject("requires", "overlay_only_transform_without_requires", wire({ layers: two(seg(0, 4, "file:///b.mp4", { keyframes: TRANSFORM_KEYS })), requires: ["layer.multi"] }));
reject("requires", "overlay_only_look_without_requires", wire({ layers: two(seg(0, 4, "file:///b.mp4", { look: LOOK })), requires: ["layer.multi"], luts: LUTS }));
reject("requires", "overlay_only_freeze_without_requires", wire({ layers: two(seg(0, 4, "file:///b.mp4", { freeze: { at: 1 } })), requires: ["layer.multi"] }));

// transition(上位レイヤーの transitionIn は、キーがあるだけで不正)
reject("transition", "overlay_fade", wire({
  layers: [[seg(0, 4)], [seg(0, 2, "file:///b.mp4"), seg(2, 4, "file:///c.mp4", { transitionIn: { type: "fade", durationSec: 0.5 } })]],
}));
reject("transition", "overlay_slide_left", wire({
  layers: [[seg(0, 4)], [seg(0, 2, "file:///b.mp4"), seg(2, 4, "file:///c.mp4", { transitionIn: { type: "slide-left", durationSec: 0.5 } })]],
}));
reject("transition", "overlay_transition_null", wire({
  layers: [[seg(0, 4)], [seg(0, 2, "file:///b.mp4"), seg(2, 4, "file:///c.mp4", { transitionIn: null })]],
  requires: ["layer.multi"],
}));

// order(並びの検査はレイヤーごと)
reject("order", "overlay_overlap_within_layer", wire({ layers: [[seg(0, 4)], [seg(0, 3, "file:///b.mp4"), seg(2, 4, "file:///c.mp4")]] }));
reject("order", "overlay_end_not_after_start", wire({ layers: [[seg(0, 4)], [seg(2, 2, "file:///b.mp4")]] }));

// empty
reject("empty", "overlay_segments_empty", wire({ layers: [[seg(0, 4)], []], requires: ["layer.multi"] }));
{
  const missing = wire({ layers: two() });
  delete missing.videoLayers[1].segments;
  reject("empty", "overlay_segments_missing", missing);
}
reject("empty", "base_invisible_overlay_visible", wire({ layers: [[seg(5, 6)], [seg(0, 4, "file:///b.mp4")]], durationSec: 4 }));

// reserved
reject("reserved", "overlay_blend_reserved", wire({ layers: two(seg(0, 4, "file:///b.mp4", { blend: "multiply" })) }));
reject("reserved", "overlay_kind_reserved", wire({ layers: two(seg(0, 4, "file:///b.mp4", { kind: "video" })) }));

// luts
reject("luts", "overlay_look_missing_table", wire({
  layers: [[seg(0, 2, "file:///a.mp4", { look: LOOK }), seg(2, 4)], [seg(0, 4, "file:///b.mp4", { look: { lutId: "f".repeat(64) } })]],
  luts: LUTS,
}));
reject("luts", "luts_table_unreferenced_by_any_layer", wire({ layers: two(), luts: LUTS }));

// dup(上位の最後のメンバが不正)
reject(
  "dup", "overlay_look_dup_last_invalid",
  wire({ layers: two(seg(0, 4, "file:///b.mp4", { look: LOOK })), luts: LUTS }), undefined,
  [[`"look":${jsonOf(LOOK)}`, `"look":${jsonOf(LOOK)},"look":{}`]],
);
reject(
  "dup", "overlay_freeze_dup_last_invalid",
  wire({ layers: two(seg(0, 4, "file:///b.mp4", { freeze: { at: 1 } })) }), undefined,
  [['"freeze":{"at":1}', '"freeze":{"at":1},"freeze":{}']],
);
reject(
  "dup", "overlay_chroma_dup_last_invalid",
  wire({ layers: two(seg(0, 4, "file:///b.mp4", { chroma: CH })) }), undefined,
  [[`"chroma":${jsonOf(CH)}`, `"chroma":${jsonOf(CH)},"chroma":{}`]],
);

// version
reject("version", "v1_with_layer_multi_requires", wire({ version: 1, requires: ["layer.multi"], layers: [[seg(0, 4)]] }), "E_PLAN_INVALID");
reject("version", "v2_unknown_feature_beside_layer_multi", wire({ layers: two(), requires: ["layer.multi", "layer.unknown"] }), "E_PLAN_VERSION");

// ---------------------------------------------------------------------------------------------
// built(buildRenderPlan の期待出力)
// 手で組んだ期待プラン(§3〜§5・D4〜D12)。BASE の単一レイヤー出力から転記した部分(ramp の piece 列、キー形、出力サイズ)以外は
// このファイルの式で作る。lib は実行しない。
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
const alayer = (id, segments) => ({ id, kind: "clip", segments });

function plan({ requires, durationSec, videoLayers, audioLayers, luts }) {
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
    ...(luts ? { luts } : {}),
  };
}

// BASE が出した ramp_freeze_still の piece 列(clip の速度ランプ 1→2、4 秒の素材、freezeFrameAt 1.5)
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
  builtCases.push({
    id, project, settings: SETTINGS, ...(options ? { options } : {}), json: JSON.stringify(expectedPlan),
  });
}

const pipProject = () => baseProject({ tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B })])] });
const pipPlan = () => plan({
  requires: ["layer.multi"],
  durationSec: 4,
  videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]), vlayer("v2", [vseg("c2", B, 0, 4, 0, 4)])],
  audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", [aseg(B, 0, 4, 0, 4)])],
});

addBuilt("pip_plain", pipProject(), pipPlan());

addBuilt(
  "pip_transform_keys",
  baseProject({
    tracks: [
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", {
        sourceUri: B, crop: { top: 10, right: 10, bottom: 10, left: 10 }, isFlippedH: true,
        keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, 0, "linear", "x"), kf(2, 20, "linear", "x")],
      })]),
    ],
  }),
  plan({
    requires: ["geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi"],
    durationSec: 4,
    videoLayers: [
      vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]),
      vlayer("v2", [vseg("c2", B, 0, 4, 0, 4, 1, { geom: GEOM, keyframes: [...OPACITY_KEYS, ...TRANSFORM_KEYS] })]),
    ],
    audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", [aseg(B, 0, 4, 0, 4)])],
  }),
);

addBuilt(
  "chroma_over_video",
  baseProject({ tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B, chromaKey: CHROMA_ON })])] }),
  plan({
    requires: ["fx.chroma", "layer.multi"],
    durationSec: 4,
    videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]), vlayer("v2", [vseg("c2", B, 0, 4, 0, 4, 1, { chroma: CH })])],
    audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", [aseg(B, 0, 4, 0, 4)])],
  }),
);

addBuilt(
  "three_tracks_hidden_middle",
  baseProject({
    tracks: [
      vtrack("v1", [clip("c1")]),
      vtrack("vh", [clip("c2", { sourceUri: B })], { isHidden: true }),
      vtrack("v3", [clip("c3", { sourceUri: C })]),
    ],
  }),
  plan({
    requires: ["layer.multi"],
    durationSec: 4,
    videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]), vlayer("v3", [vseg("c3", C, 0, 4, 0, 4)])],
    audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v3", [aseg(C, 0, 4, 0, 4)])],
  }),
);

// 上位が長い: 出力はレイヤー 0 の終端(2 秒)。映像セグメントはそのまま、音声は 2 秒で切れる
addBuilt(
  "overlay_longer_than_base",
  baseProject({
    tracks: [vtrack("v1", [clip("c1", { duration: 2, trimEnd: 2 })]), vtrack("v2", [clip("c2", { sourceUri: B })])],
  }),
  plan({
    requires: ["layer.multi"],
    durationSec: 2,
    videoLayers: [vlayer("v1", [vseg("c1", A, 0, 2, 0, 2)]), vlayer("v2", [vseg("c2", B, 0, 4, 0, 4)])],
    audioLayers: [alayer("v1", [aseg(A, 0, 2, 0, 2)]), alayer("v2", [aseg(B, 0, 2, 0, 2)])],
  }),
);

{
  const pieces = RAMP_PIECES.map(([start, end, sourceIn, sourceOut, speed]) => ({ start, end, sourceIn, sourceOut, speed }));
  const video = [
    ...pieces.slice(0, 3).map((p) => vseg("c2", B, p.start, p.end, p.sourceIn, p.sourceOut, p.speed)),
    vseg("c2", B, pieces[3].start, pieces[3].end, pieces[3].sourceIn, pieces[3].sourceOut, pieces[3].speed, { freeze: { at: 1.5 } }),
    vseg("c2", B, 1.8483924814931874, RAMP_END, 1.8273149657969219, 4, 1, { freeze: { at: 1.8483924814931874 } }),
  ];
  const audio = pieces.map((p) => ({
    uri: B, start: p.start, end: p.end, sourceIn: p.sourceIn, sourceOut: p.sourceOut, speed: p.speed, gain: 1, preservePitch: true,
  }));
  addBuilt(
    "overlay_ramp_freeze",
    baseProject({
      tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B, speedRamp: RAMP, freezeFrameAt: 1.5 })])],
    }),
    plan({
      requires: ["layer.multi", "time.freeze"],
      durationSec: 4,
      videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]), vlayer("v2", video)],
      audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", audio)],
    }),
  );
}

addBuilt(
  "overlay_audio_own",
  baseProject({
    tracks: [
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, volume: 0.5, audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 })], { volume: 0.5 }),
    ],
  }),
  plan({
    requires: ["audio.eq", "audio.fade", "layer.multi"],
    durationSec: 4,
    videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]), vlayer("v2", [vseg("c2", B, 0, 4, 0, 4)])],
    audioLayers: [
      alayer("v1", [aseg(A, 0, 4, 0, 4)]),
      alayer("v2", [aseg(B, 0, 4, 0, 4, 0.25, { eq: VOICE, fade: { start: 0, end: 4, inSec: 1, outSec: 1 } })]),
    ],
  }),
);

// 先頭 audio トラックに上位と同じ URI のクリップがある: 上位はリンク音声(linked の volume × audio トラックの volume)。audio クリップ自身は出ない
addBuilt(
  "overlay_audio_linked",
  baseProject({
    tracks: [
      vtrack("v1", [clip("c1")]),
      vtrack("v2", [clip("c2", { sourceUri: B, volume: 0.3 })]),
      track("audio", "a1", [clip("a1c", { sourceUri: B, volume: 0.5 })], { volume: 0.5 }),
    ],
  }),
  plan({
    requires: ["layer.multi"],
    durationSec: 4,
    videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)]), vlayer("v2", [vseg("c2", B, 0, 4, 0, 4)])],
    audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", [aseg(B, 0, 4, 0, 4, 0.25)])],
  }),
);

// 上位の transition は書き出しに現れない。レイヤー 0 の fade は残り、trans.motion は要求されない
addBuilt(
  "overlay_transition_dropped",
  baseProject({
    tracks: [
      vtrack("v1", [
        clip("c1", { duration: 2, trimEnd: 2 }),
        clip("c2", { sourceUri: B, duration: 2, trimEnd: 2, timelineOffset: 2, transition: { type: "fade", duration: 0.5 } }),
      ]),
      vtrack("v2", [
        clip("c3", { sourceUri: C, duration: 2, trimEnd: 2 }),
        clip("c4", { sourceUri: D, duration: 2, trimEnd: 2, timelineOffset: 2, transition: { type: "slide-left", duration: 0.5 } }),
      ]),
    ],
  }),
  plan({
    requires: ["layer.multi", "trans.fade"],
    durationSec: 4,
    videoLayers: [
      vlayer("v1", [
        vseg("c1", A, 0, 2, 0, 2),
        vseg("c2", B, 2, 4, 0, 2, 1, { transitionIn: { type: "fade", durationSec: 0.5 } }),
      ]),
      vlayer("v2", [vseg("c3", C, 0, 2, 0, 2), vseg("c4", D, 2, 4, 0, 2)]),
    ],
    audioLayers: [
      alayer("v1", [aseg(A, 0, 2, 0, 2), aseg(B, 2, 4, 0, 2)]),
      alayer("v2", [aseg(C, 0, 2, 0, 2), aseg(D, 2, 4, 0, 2)]),
    ],
  }),
);

// 調整レイヤーの look は全レイヤーのセグメントに付き、同じ表は luts に 1 つ
{
  const runs = (id, uri) => [
    vseg(id, uri, 0, 1, 0, 4),
    vseg(id, uri, 1, 3, 1, 4, 1, { look: LOOK }),
    vseg(id, uri, 3, 4, 3, 4),
  ];
  addBuilt(
    "adjustment_two_layers",
    baseProject({ tracks: [vtrack("v1", [clip("c1")]), vtrack("v2", [clip("c2", { sourceUri: B })])], adjustmentLayers: [warmLayer("w", 1, 3)] }),
    plan({
      requires: ["layer.multi", "look.lut33"],
      durationSec: 4,
      videoLayers: [vlayer("v1", runs("c1", A)), vlayer("v2", runs("c2", B))],
      audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)]), alayer("v2", [aseg(B, 0, 4, 0, 4)])],
      luts: LUTS,
    }),
  );
}

// omit: ["layer.multi"] は、上位トラックを一切辿らない BASE のプラン(1 レイヤー、version 1)
addBuilt(
  "omit_layer_multi",
  pipProject(),
  plan({
    requires: [],
    durationSec: 4,
    videoLayers: [vlayer("v1", [vseg("c1", A, 0, 4, 0, 4)])],
    audioLayers: [alayer("v1", [aseg(A, 0, 4, 0, 4)])],
  }),
  { omit: ["layer.multi"] },
);
const built = builtCases;

// ---------------------------------------------------------------------------------------------
// 自己検査
// ---------------------------------------------------------------------------------------------

assert.deepEqual([...capabilities].sort(), capabilities, "capabilities は昇順");
assert.equal(capabilities.length, 19);
assert.equal(capabilities[13], "layer.multi");
assert.equal(capabilities[12], "key.transform");
assert.equal(capabilities[14], "look.lut33");

{
  const ids = [...valid, ...invalid].map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length, "plan id の重複なし");
  for (const list of [over, straight, coverage, slices, built]) {
    const own = list.map(({ id }) => id);
    assert.equal(new Set(own).size, own.length, "id の重複なし");
  }
  for (const entry of valid) {
    const body = JSON.parse(entry.json);
    assert.equal(body.version, 2, entry.id);
    assert.deepEqual(body.requires, derive(body.videoLayers.map((l) => l.segments)), `${entry.id} requires`);
    assert(body.videoLayers.length >= 2 && body.videoLayers.length <= MAX_LAYERS, `${entry.id} layer count`);
    assert.equal(entry.expected.layers.length, body.videoLayers.length, entry.id);
    for (const layer of body.videoLayers) {
      for (let i = 1; i < layer.segments.length; i++) assert(layer.segments[i].start >= layer.segments[i - 1].end, `${entry.id}: 並び`);
    }
  }
  const requiredValid = [
    "two_layers_min", "four_layers_max", "overlay_before_base_end", "overlay_all_features", "overlay_only_look", "overlay_only_chroma",
    "base_transition_with_overlay", "overlay_beyond_duration", "overlay_gap_between_segments", "overlay_look_dup_last_wins",
    "overlay_freeze_dup_last_wins", "overlay_chroma_dup_last_wins",
  ];
  for (const id of requiredValid) assert(valid.some((e) => e.id === id), `必須 valid ${id}`);
  const requiredBuilt = [
    "pip_plain", "pip_transform_keys", "chroma_over_video", "three_tracks_hidden_middle", "overlay_longer_than_base", "overlay_ramp_freeze",
    "overlay_audio_own", "overlay_audio_linked", "overlay_transition_dropped", "adjustment_two_layers", "omit_layer_multi",
  ];
  for (const id of requiredBuilt) assert(built.some((e) => e.id === id), `必須 built ${id}`);
  for (const group of ["count", "requires", "transition", "order", "empty", "reserved", "luts", "dup", "version"]) {
    assert(invalid.some((e) => e.group === group), `invalid group ${group}`);
  }
  assert.equal(inputs.length, 8);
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
    assert(body.videoLayers.length <= MAX_LAYERS, b.id);
    for (const layer of body.videoLayers) {
      for (const s of layer.segments) {
        assert(!("blend" in s) && !("kind" in s), `${b.id}: 予約キーなし`);
        const keys = Object.keys(s);
        if (s.chroma) assert.equal(keys.indexOf("chroma"), keys.indexOf("fit") + 1, `${b.id}: chroma は fit の直後`);
      }
    }
    // 上位レイヤーは transitionIn を持たない(D9)
    for (const layer of body.videoLayers.slice(1)) for (const s of layer.segments) assert(!("transitionIn" in s), `${b.id}: 上位に transitionIn なし`);
  }
}

// 負のゼロが無いこと(plans.*.json は文字列なので対象外)
function noNegativeZero(value, where) {
  if (typeof value === "number") assert(!Object.is(value, -0), `negative zero at ${where}`);
  else if (Array.isArray(value)) value.forEach((v, i) => noNegativeZero(v, `${where}[${i}]`));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) noNegativeZero(v, `${where}.${k}`);
}

const file = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-layer-multi-spec.md sections 3 to 7 and 9 to 11, hand transcribed by scripts/gen-layer-multi-vectors.mjs (node built-ins only, never lib/)",
  capabilities,
  maxLayers: MAX_LAYERS,
  notes: {
    over: "premultiplied src [r,g,b,a] over an opaque dst [r,g,b] with opacity o: out = src.rgb*o + dst*(1 - src.a*o)",
    straight: "src.a > 0 ? [rgb/a, a*o] : [0,0,0,0]",
    coverage: "intervalsUs are ascending, non-overlapping half-open [start, end); alphaScale is 1 inside and 0 outside",
    slices: "every layer runs from 0 to the same end without gaps; indices[i] is the interval number of layer i that contains the slice",
    inputs: "overlays[i] is the input index of layer i+1; layer j (1..k) sits at input k+1-j; clock 0, main k+1, held k+2 or null",
    plans: "valid[].expected.layers[layer][segment] summarises uri/start/end/chroma/lutId/freezeAt/geom/keys/transition; video is layer 0, overlays are layers 1..",
  },
  over,
  straight,
  coverage,
  slices,
  inputs,
  plans: { valid, invalid },
  built,
};
noNegativeZero({ ...file, plans: undefined, built: undefined }, "$");

const minimums = { over: 40, straight: 20, coverage: 8, slices: 8, built: 10 };
for (const [name, count] of Object.entries(minimums)) assert(file[name].length >= count, `${name} has ${file[name].length} < ${count}`);
assert(valid.length >= 12 && invalid.length >= 30, "plan counts");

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
    over: over.length, straight: straight.length, coverage: coverage.length, slices: slices.length, inputs: inputs.length,
    valid: valid.length, invalid: invalid.length, built: built.length,
  }));
}
