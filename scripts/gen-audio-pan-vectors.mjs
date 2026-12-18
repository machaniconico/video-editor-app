#!/usr/bin/env node
// audio.pan(トラックのステレオパンのネイティブ MP4 書き出し)の共有テストベクタ生成器。
// R3 SPEC「トラックのステレオパン(audio.pan)」の §2.6(ネイティブのパース)・§3(パンニング数式)・§5(受け入れ基準)の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ も他の生成器も import しない。出力は決定的(乱数はシード付き)。
// S7 が作成してロックする。変更せず、食い違いは仕様修正として差し戻すこと。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let out = fileURLToPath(new URL("../modules/native-export/test-vectors/audio-pan-v2.json", import.meta.url));
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-audio-pan-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

const supportedFeatures = ["geom.crop", "geom.flip"];
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "audio.pan", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip",
  "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const F32_MAX = 3.4028234663852886e38;
const f32 = Math.fround;
const unzero = (v) => (v === 0 ? 0 : v);
const encode = (v) => (Number.isFinite(v) ? unzero(v) : Number.isNaN(v) ? "NaN" : v > 0 ? "Infinity" : "-Infinity");

// ---------------------------------------------------------------------------------------------
// §3.1 ゲイン(binary64、この演算順)
// ---------------------------------------------------------------------------------------------

const leftGain = (p) => Math.sqrt(1 - p);
const rightGain = (p) => Math.sqrt(1 + p);
const validPan = (p) => typeof p === "number" && Number.isFinite(p) && p >= -1 && p <= 1;

// ---------------------------------------------------------------------------------------------
// §3.2 サンプルへの適用
// ---------------------------------------------------------------------------------------------

/** 1 サンプル: x(binary32、非有限は 0)→ y = Double(x) * g → Float(clamp(y, ±FLOAT_MAX)) */
function panSample(x, g) {
  const v = Number.isFinite(x) ? x : 0;
  const y = v * g;
  return f32(Math.min(F32_MAX, Math.max(-F32_MAX, y)));
}

// 1B の EQ(§4.1)と fade / duck(§4.3・§4.6)。pan 段より前の段を作るための独立実装。
const frequencies = { low: 200, mid: 1000, high: 6000 };
const BANDS = ["low", "mid", "high"];
const BAND_DB = { low: "lowDb", mid: "midDb", high: "highDb" };
function rawCoefficients(band, sampleRate, db) {
  const angle = 2 * Math.PI * Math.min(frequencies[band] / sampleRate, 0.449);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const a = 10 ** (db / 40);
  if (band === "mid") {
    const alpha = sin / 2;
    return [1 + alpha * a, -2 * cos, 1 - alpha * a, 1 + alpha / a, -2 * cos, 1 - alpha / a];
  }
  const plus = a + 1;
  const minus = a - 1;
  const beta = Math.sqrt(2 * a) * sin;
  if (band === "low") {
    return [
      a * (plus - minus * cos + beta), 2 * a * (minus - plus * cos), a * (plus - minus * cos - beta),
      plus + minus * cos + beta, -2 * (minus + plus * cos), plus + minus * cos - beta,
    ];
  }
  return [
    a * (plus + minus * cos + beta), -2 * a * (minus + plus * cos), a * (plus + minus * cos - beta),
    plus - minus * cos + beta, 2 * (minus - plus * cos), plus - minus * cos - beta,
  ];
}
function eqProcess(samples, sampleRate, eq) {
  let current = Float32Array.from(samples);
  for (const band of BANDS) {
    const db = eq[BAND_DB[band]];
    if (db === 0) continue;
    const [b0, b1, b2, a0, a1, a2] = rawCoefficients(band, sampleRate, db);
    const feed0 = b0 / a0;
    const feed1 = b1 / a0;
    const feed2 = b2 / a0;
    const feedback1 = a1 / a0;
    const feedback2 = a2 / a0;
    let z1 = 0;
    let z2 = 0;
    const next = new Float32Array(current.length);
    for (let i = 0; i < current.length; i++) {
      const x = Number.isFinite(current[i]) ? current[i] : 0;
      const y = feed0 * x + z1;
      z1 = feed1 * x - feedback1 * y + z2;
      z2 = feed2 * x - feedback2 * y;
      next[i] = Math.min(F32_MAX, Math.max(-F32_MAX, y));
    }
    current = next;
  }
  return current;
}
function fadeGain({ start, end, inSec, outSec }, t) {
  const gIn = inSec > 0 ? (t - start) / inSec : 1;
  const gOut = outSec > 0 ? (end - t) / outSec : 1;
  const g = Math.min(1, gIn, gOut);
  return g > 0 ? g : 0;
}
function pointGain(points, t) {
  const n = points.length;
  if (t <= points[0][0]) return points[0][1];
  if (t >= points[n - 1][0]) return points[n - 1][1];
  let k = 0;
  while (!(points[k][0] <= t && t < points[k + 1][0])) k++;
  const u = (t - points[k][0]) / (points[k + 1][0] - points[k][0]);
  const g = points[k][1] + (points[k + 1][1] - points[k][1]) * u;
  return Math.min(1, Math.max(0, g));
}
function applyGain(samples, sampleRate, segmentStart, firstFrame, duck, fade) {
  const result = new Float32Array(samples.length);
  for (let n = 0; n < samples.length; n++) {
    const t = segmentStart + (firstFrame + n) / sampleRate;
    const v = samples[n];
    let g;
    if (fade && duck) g = fadeGain(fade, t) * pointGain(duck.points, t);
    else if (fade) g = fadeGain(fade, t);
    else if (duck) g = pointGain(duck.points, t);
    result[n] = g === undefined ? v : f32(v * g);
  }
  return result;
}
function pcm16(value) {
  if (!Number.isFinite(value)) return 0;
  const r = Math.floor(value * 32768 + 0.5);
  return Math.min(32767, Math.max(-32768, r));
}

// ---------------------------------------------------------------------------------------------
// ヘルパ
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
const random = rng(20261218);

// ---------------------------------------------------------------------------------------------
// プラン(§2.6)
// ---------------------------------------------------------------------------------------------

const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };
const FADE_4 = { start: 0, end: 4, inSec: 1, outSec: 1 };
const CANON = [[0, 1], [1, 1], [1.5, 0.25], [3, 0.25], [3.5, 1], [4, 1]];
const duckOf = (points) => ({ points });
const BED = "file:///bed.m4a";
const FLIP = { geom: { flipH: true } };

const vseg = (start, end, extra = {}) => ({
  clipId: "c1", uri: "file:///tone.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const aseg = (start, end, fx = {}, o = {}) => ({
  uri: "file:///tone.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, gain: 1, preservePitch: true, ...o, ...fx,
});
const bedSeg = (fx = {}, o = {}) => aseg(0, 4, fx, { uri: BED, ...o });
/** キー順は id, kind, segments, pan(pan が undefined ならキーを作らない) */
const layer = (segments, kind = "clip", id = "v1", pan = undefined) => ({ id, kind, segments, ...(pan === undefined ? {} : { pan }) });

function derive(video, audio) {
  const set = new Set();
  for (const l of audio) {
    if ("pan" in l) set.add("audio.pan");
    for (const s of l.segments) {
      if (s.duck !== undefined) set.add("audio.duck");
      if (s.eq !== undefined) set.add("audio.eq");
      if (s.fade !== undefined) set.add("audio.fade");
    }
  }
  for (const s of video) if (s.geom) set.add("geom.flip");
  return [...set].sort();
}

function wire({ video = [vseg(0, 4)], audio = [], requires, version = 2 } = {}) {
  const durationSec = Math.max(...video.map((s) => s.end));
  return {
    version,
    ...(version === 2 ? { requires: requires ?? derive(video, audio) } : requires ? { requires } : {}),
    output: {
      width: 1280, height: 720, videoBitrate: 4000000, audioBitrate: 128000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec, background: [0, 0, 0, 1],
    },
    videoLayers: [{ id: "v1", segments: video }],
    audioLayers: audio, texts: [],
  };
}
/** clip レイヤー(pan 無し)+ bgm レイヤー(pan 付き)のプラン */
const withBedPan = (pan, requires, o = {}) => wire({
  audio: [layer([aseg(0, 4)]), layer([bedSeg(o.fx ?? {})], "bgm", "b1", pan)], requires, ...o.wire,
});

const valid = [];
function accept(id, body, replacements = []) {
  let text = JSON.stringify(body);
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    text = text.replace(from, to);
  }
  const parsed = JSON.parse(text);
  const effects = parsed.audioLayers.map((l) => l.segments.map(() => ({ pan: l.pan ?? null })));
  valid.push({ id, plan: text, effects });
}

accept("canonical_pan_left_half", withBedPan(-0.5));
accept("pan_right_half", withBedPan(0.5));
accept("pan_full_left", withBedPan(-1));
accept("pan_full_right", withBedPan(1));
accept("pan_smallest_step", withBedPan(0.01));
accept("pan_negative_smallest_step", withBedPan(-0.01));
accept("pan_near_edge", withBedPan(0.99));
accept("pan_non_grid_value", withBedPan(0.123456789)); // ネイティブは 0.01 の倍数を要求しない(有限・非 0・[−1, 1] だけ)
accept("pan_kind_audio", wire({ audio: [layer([aseg(1, 3, {}, { uri: "file:///voice.m4a" })], "audio", "a1", 0.3)] }));
accept("pan_kind_clip", wire({ audio: [layer([aseg(0, 4)], "clip", "v1", -0.25)] }));
accept("pan_kind_voice_over", wire({ audio: [layer([aseg(0, 2, {}, { uri: "file:///vo.m4a" })], "voiceOver", "voice-over-0", 0.4)] }));
accept("pan_two_layers_different", wire({
  audio: [
    layer([bedSeg()], "bgm", "b1", -0.7),
    layer([aseg(0, 2, {}, { uri: "file:///voice.m4a" }), aseg(2, 4, {}, { uri: "file:///voice.m4a" })], "audio", "a1", 0.7),
  ],
}));
accept("pan_one_layer_of_two", wire({
  audio: [layer([aseg(0, 4)]), layer([bedSeg()], "bgm", "b1", 0.2), layer([bedSeg()], "bgm", "b1#1")],
}));
accept("pan_multi_segment_layer", wire({
  video: [vseg(0, 6)],
  audio: [layer([
    aseg(0, 2, {}, { uri: BED }),
    aseg(2, 4, {}, { uri: BED, sourceIn: 2, sourceOut: 4 }),
    aseg(4, 6, {}, { uri: BED, sourceIn: 4, sourceOut: 6 }),
  ], "bgm", "b1", -0.35)],
}));
accept("pan_with_eq_fade_duck", wire({
  audio: [layer([bedSeg({ eq: VOICE, fade: FADE_4, duck: duckOf(CANON) })], "bgm", "b1", -0.5)],
}));
accept("pan_with_eq_only", wire({ audio: [layer([bedSeg({ eq: VOICE })], "bgm", "b1", 0.5)] }));
accept("pan_with_fade_only", wire({ audio: [layer([bedSeg({ fade: FADE_4 })], "bgm", "b1", 0.5)] }));
accept("pan_with_duck_only", wire({ audio: [layer([bedSeg({ duck: duckOf(CANON) })], "bgm", "b1", 0.5)] }));
accept("pan_with_video_features", wire({
  video: [vseg(0, 2, FLIP), vseg(2, 4, { clipId: "c2" })],
  audio: [layer([aseg(0, 4)]), layer([bedSeg()], "bgm", "b1", -0.6)],
}));
accept("pan_boosted_gain", wire({ audio: [layer([bedSeg({}, { gain: 1.5 })], "bgm", "b1", 0.5)] }));
accept("no_pan_v2_eq", wire({ audio: [layer([aseg(0, 4)]), layer([bedSeg({ eq: VOICE })], "bgm", "b1")] }));

const v1Ignored = [];
const v1Plan = (pan) => JSON.stringify(wire({ version: 1, audio: [layer([bedSeg()], "bgm", "b1", pan)] }));
v1Ignored.push({ id: "v1_pan_well_formed", plan: v1Plan(-0.5) });
v1Ignored.push({ id: "v1_pan_zero", plan: v1Plan(0) });
v1Ignored.push({ id: "v1_pan_out_of_range", plan: v1Plan(7) });
v1Ignored.push({ id: "v1_pan_string", plan: v1Plan("broken") });
v1Ignored.push({ id: "v1_pan_null", plan: v1Plan(null) });

const invalid = [];
function reject(group, id, body, expect, replacements = []) {
  let text = typeof body === "string" ? body : JSON.stringify(body);
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    text = text.replace(from, to);
  }
  invalid.push({ id, group, expect: expect ?? (group === "unknown-feature" ? "E_PLAN_VERSION" : "E_PLAN_INVALID"), plan: text });
}
const PAN_REQ = ["audio.pan"];
const panPlan = (pan) => withBedPan(pan, PAN_REQ);
const TOKEN = "@@T@@";

// unknown-feature
reject("unknown-feature", "future_audio_zzz", withBedPan(undefined, ["audio.zzz"]));
reject("unknown-feature", "future_and_pan_with_broken_pan", wire({ audio: [layer([bedSeg()], "bgm", "b1", "broken")], requires: ["audio.pan", "zzz.future"] }));
// version
reject("version", "v1_with_requires", wire({ version: 1, requires: PAN_REQ, audio: [layer([bedSeg()], "bgm", "b1", -0.5)] }), "E_PLAN_INVALID");
{
  const body = panPlan(-0.5);
  delete body.requires;
  reject("version", "v2_without_requires", body, "E_PLAN_VERSION");
}
// requires-mismatch
const flipVideo = [vseg(0, 4, FLIP)];
const bgmOnly = (pan, fx = {}) => [layer([bedSeg(fx)], "bgm", "b1", pan)];
const both = { eq: VOICE, duck: duckOf(CANON) };
for (const [id, body] of Object.entries({
  pan_without_requires: wire({ video: flipVideo, audio: bgmOnly(-0.5), requires: ["geom.flip"] }),
  pan_with_empty_requires: wire({ audio: bgmOnly(-0.5), requires: [] }),
  requires_without_pan: wire({ audio: bgmOnly(undefined), requires: PAN_REQ }),
  requires_without_pan_on_plain_clip: wire({ audio: [layer([aseg(0, 4)])], requires: PAN_REQ }),
  pan_with_eq_requires: wire({ audio: bgmOnly(-0.5), requires: ["audio.eq"] }),
  eq_with_pan_requires: wire({ audio: bgmOnly(undefined, { eq: VOICE }), requires: PAN_REQ }),
  pan_and_eq_used_only_pan_required: wire({ audio: bgmOnly(-0.5, { eq: VOICE }), requires: PAN_REQ }),
  pan_and_eq_required_only_eq_used: wire({ audio: bgmOnly(undefined, { eq: VOICE }), requires: ["audio.eq", "audio.pan"] }),
  pan_and_duck_used_only_pan_required: wire({ audio: bgmOnly(-0.5, both), requires: PAN_REQ }),
  requires_descending: wire({ audio: bgmOnly(-0.5, { eq: VOICE }), requires: ["audio.pan", "audio.eq"] }),
  requires_pan_after_geom: wire({ video: flipVideo, audio: bgmOnly(-0.5), requires: ["geom.flip", "audio.pan"] }),
  requires_duplicate_pan: wire({ audio: bgmOnly(-0.5), requires: ["audio.pan", "audio.pan"] }),
})) reject("requires-mismatch", id, body);

// pan-value
const bgmPan = (value) => wire({ audio: [layer([bedSeg()], "bgm", "b1", value)], requires: PAN_REQ });
reject("pan-value", "pan_zero", bgmPan(0));
reject("pan-value", "pan_negative_zero", bgmPan(TOKEN), undefined, [[`"${TOKEN}"`, "-0"]]);
reject("pan-value", "pan_just_above_one", bgmPan(1.0000001));
reject("pan-value", "pan_just_below_minus_one", bgmPan(-1.0000001));
reject("pan-value", "pan_one_point_five", bgmPan(1.5));
reject("pan-value", "pan_minus_one_point_five", bgmPan(-1.5));
reject("pan-value", "pan_seven", bgmPan(7));
reject("pan-value", "pan_minus_seven", bgmPan(-7));
reject("pan-value", "pan_string", bgmPan("0.5"));
reject("pan-value", "pan_null", bgmPan(null));
reject("pan-value", "pan_true", bgmPan(true));
reject("pan-value", "pan_false", bgmPan(false));
reject("pan-value", "pan_empty_array", bgmPan([]));
reject("pan-value", "pan_array_of_number", bgmPan([0.5]));
reject("pan-value", "pan_empty_object", bgmPan({}));
reject("pan-value", "pan_object", bgmPan({ value: 0.5 }));
reject("pan-value", "pan_overflow", bgmPan(TOKEN), undefined, [[`"${TOKEN}"`, "1e999"]]);
reject("pan-value", "pan_negative_overflow", bgmPan(TOKEN), undefined, [[`"${TOKEN}"`, "-1e999"]]);
reject("pan-value", "pan_nan_token", bgmPan(TOKEN), undefined, [[`"${TOKEN}"`, "NaN"]]);
reject("pan-value", "pan_infinity_token", bgmPan(TOKEN), undefined, [[`"${TOKEN}"`, "Infinity"]]);
reject("pan-value", "pan_negative_infinity_token", bgmPan(TOKEN), undefined, [[`"${TOKEN}"`, "-Infinity"]]);
reject("pan-value", "pan_on_clip_layer_zero", wire({ audio: [layer([aseg(0, 4)], "clip", "v1", 0)], requires: PAN_REQ }));
reject("pan-value", "pan_second_layer_invalid", wire({
  audio: [layer([aseg(0, 4)], "clip", "v1", -0.5), layer([bedSeg()], "bgm", "b1", 2)], requires: PAN_REQ,
}));

// pan-empty-layer
reject("pan-empty-layer", "pan_on_empty_layer", wire({ audio: [layer([], "bgm", "b1", -0.5)], requires: PAN_REQ }));
reject("pan-empty-layer", "pan_on_empty_layer_after_valid", wire({ audio: [layer([aseg(0, 4)], "clip", "v1", 0.5), layer([], "bgm", "b1", -0.5)], requires: PAN_REQ }));

// ---------------------------------------------------------------------------------------------
// gains(§3.1)
// ---------------------------------------------------------------------------------------------

const gains = [];
const addGain = (pan) => {
  const left = leftGain(pan);
  const right = rightGain(pan);
  gains.push({ pan: unzero(pan), left, right });
};
for (let k = -100; k <= 100; k++) addGain(k / 100);
for (const p of [0.5, -0.5, 0.25, -0.25, 1 / 3, -1 / 3, 0.123456789, -0.987654321, 0.999999999, -0.999999999, 1e-9, -1e-9, 1e-300, 0.7071067811865476]) addGain(p);
// §3.1: p = 0 は厳密に (1, 1)、±1 は (0, √2) / (√2, 0)
assert.deepEqual(gains.find((g) => g.pan === 0), { pan: 0, left: 1, right: 1 });
assert.equal(gains.find((g) => g.pan === 1).left, 0);
assert.equal(gains.find((g) => g.pan === 1).right, Math.SQRT2);
assert.equal(gains.find((g) => g.pan === -1).left, Math.SQRT2);
assert.equal(gains.find((g) => g.pan === -1).right, 0);

/** 不正引数(非有限、|p| > 1): JS は RangeError、Kotlin は null、Swift は nil */
const gainsInvalid = [
  Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.0000001, -1.0000001, 1.01, -1.01, 2, -2, 7, -7, 1e300, -1e300, Number.MAX_VALUE,
].map((pan) => ({ pan: encode(pan) }));
for (const row of gainsInvalid) {
  const value = row.pan === "NaN" ? Number.NaN : row.pan === "Infinity" ? Infinity : row.pan === "-Infinity" ? -Infinity : row.pan;
  assert(!validPan(value), `gainsInvalid ${row.pan}`);
}

// ---------------------------------------------------------------------------------------------
// process(§3.2: EQ → fade×duck → pan。2ch のみ、interleaved 入力は frame-major)
// ---------------------------------------------------------------------------------------------

const eqChoices = [
  { lowDb: -4, midDb: 4, highDb: 2 }, { lowDb: 6, midDb: 0, highDb: 0 }, { lowDb: 0, midDb: 0, highDb: -6 },
  { lowDb: 0, midDb: 5, highDb: -5 }, { lowDb: 12, midDb: -12, highDb: 12 },
];
const panChoices = [-1, -0.5, -0.3, 0.01, 0.5, 1, 0.77, -0.99];
const EFFECT_SETS = [
  ["pan", false, false, false], ["eq_pan", true, false, false], ["fade_pan", false, true, false], ["duck_pan", false, false, true],
  ["eq_duck_pan", true, false, true], ["fade_duck_pan", false, true, true], ["eq_fade_duck_pan", true, true, true],
];

function duckTemplate(kind, segStart, segEnd, tA, span) {
  switch (kind % 4) {
    case 0: return [[segStart, 1], [tA + 0.25 * span, 1], [tA + 0.5 * span, 0.3], [tA + 0.75 * span, 0.3], [tA + 0.9 * span, 1], [segEnd, 1]];
    case 1: return [[segStart, 0.5], [segEnd, 0.5]];
    case 2: return [[segStart, 1], [tA + 0.3 * span, 0], [tA + 0.6 * span, 0.8], [segEnd, 1]];
    default: return [[segStart, 1], [tA + 0.1 * span, 1], [segEnd, 0.2]];
  }
}

/** 入力(interleaved、f32 は binary32、s16 は整数)から出力を作る。pan 段は fx 段の最後に 1 回だけ掛け、s16 の量子化は最後の 1 回 */
function runProcess({ format, sampleRate, pan, segmentStart, firstFrame, eq, fade, duck, input }) {
  const channels = 2;
  const frames = input.length / channels;
  const gainsOf = [leftGain(pan), rightGain(pan)];
  const toFloat = (x) => (format === "s16" ? f32(x / 32768) : x);
  const output = new Array(input.length);
  for (let c = 0; c < channels; c++) {
    let channel = Float32Array.from({ length: frames }, (_, f) => toFloat(input[f * channels + c]));
    if (eq) channel = eqProcess(channel, sampleRate, eq);
    const done = applyGain(channel, sampleRate, segmentStart, firstFrame, duck, fade);
    for (let f = 0; f < frames; f++) {
      const panned = panSample(done[f], gainsOf[c]);
      output[f * channels + c] = format === "s16" ? pcm16(panned) : panned;
    }
  }
  return output.map(unzero);
}

const processVectors = [];
const pushRow = (row) => {
  const decoded = row.input.map((v) => (v === "NaN" ? Number.NaN : v === "Infinity" ? Infinity : v === "-Infinity" ? -Infinity : v));
  processVectors.push({ ...row, input: row.format === "f32" ? row.input : row.input, output: runProcess({ ...row, input: decoded }) });
};
{
  let n = 0;
  for (const format of ["f32", "s16"]) {
    for (const sampleRate of [44100, 48000]) {
      for (const [name, hasEq, hasFade, hasDuck] of EFFECT_SETS) {
        const frames = [64, 100, 128, 256, 512, 200, 333][n % 7];
        const segmentStart = n % 2 === 0 ? 0 : [1.5, 2, 10.25][n % 3];
        const firstFrame = n % 3 === 0 ? 0 : [1, 17, 480, 1000][n % 4];
        const tA = segmentStart + firstFrame / sampleRate;
        const tB = segmentStart + (firstFrame + frames) / sampleRate;
        const span = tB - tA;
        const segEnd = tB + 0.002;
        const eq = hasEq ? eqChoices[n % eqChoices.length] : null;
        const fade = hasFade ? { start: segmentStart, end: segEnd, inSec: (tB - segmentStart) * 0.5, outSec: (segEnd - tB) * 0.8 + span * 0.1 } : null;
        const duck = hasDuck ? duckOf(duckTemplate(n, segmentStart, segEnd, tA, span)) : null;
        const pan = panChoices[n % panChoices.length];

        const total = frames * 2;
        const input = new Array(total);
        for (let i = 0; i < total; i++) {
          if (format === "f32") {
            const frame = Math.floor(i / 2);
            input[i] = f32(0.35 * Math.sin((2 * Math.PI * (300 + 700 * (i % 2)) * frame) / sampleRate) + (random() * 2 - 1) * 0.15);
          } else {
            input[i] = Math.round((random() * 2 - 1) * 20000);
          }
        }
        pushRow({
          id: `proc_${format}_${sampleRate}_${name}_pan${String(pan).replace("-", "m").replace(".", "p")}`,
          format, sampleRate, channels: 2, pan, segmentStart, firstFrame, eq, fade, duck, input: input.map(encode),
        });
        n++;
      }
    }
  }
}
// 境界の行(pan 段が単独で見える)
const ramp = (frames, f) => Array.from({ length: frames * 2 }, (_, i) => f(i));
pushRow({
  id: "proc_f32_pan_zero_is_identity", format: "f32", sampleRate: 48000, channels: 2, pan: 0, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: ramp(32, (i) => f32(Math.sin(i * 0.37) * 0.8)).map(encode),
});
pushRow({
  id: "proc_f32_pan_nonfinite_input_is_zero", format: "f32", sampleRate: 48000, channels: 2, pan: 0.5, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 0.25, -0.25, Number.POSITIVE_INFINITY, 0.5, -0.5, Number.NEGATIVE_INFINITY, 1, -1].map(encode),
});
pushRow({
  id: "proc_f32_pan_float_max_saturates_left", format: "f32", sampleRate: 48000, channels: 2, pan: -1, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: [F32_MAX, F32_MAX, -F32_MAX, -F32_MAX, F32_MAX / 2, F32_MAX / 2, 1, 1].map(encode),
});
pushRow({
  id: "proc_f32_pan_float_max_saturates_right", format: "f32", sampleRate: 48000, channels: 2, pan: 1, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: [F32_MAX, F32_MAX, -F32_MAX, -F32_MAX, 1, 1].map(encode),
});
pushRow({
  id: "proc_f32_pan_full_left_silences_right", format: "f32", sampleRate: 44100, channels: 2, pan: -1, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: ramp(24, (i) => f32(Math.cos(i * 0.21) * 0.6)).map(encode),
});
pushRow({
  id: "proc_f32_pan_full_right_silences_left", format: "f32", sampleRate: 44100, channels: 2, pan: 1, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: ramp(24, (i) => f32(Math.cos(i * 0.21) * 0.6)).map(encode),
});
pushRow({
  id: "proc_s16_pan_full_left_saturates", format: "s16", sampleRate: 48000, channels: 2, pan: -1, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: [30000, 30000, -30000, -30000, 32767, 32767, -32768, -32768, 23170, 23170, -23170, -23170, 1, 1, -1, -1, 0, 0],
});
pushRow({
  id: "proc_s16_pan_full_right_saturates", format: "s16", sampleRate: 48000, channels: 2, pan: 1, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: [30000, 30000, -30000, -30000, 32767, 32767, -32768, -32768, 23170, 23170, -23170, -23170, 1, 1, -1, -1, 0, 0],
});
pushRow({
  id: "proc_s16_pan_half_rounds_once", format: "s16", sampleRate: 48000, channels: 2, pan: 0.5, segmentStart: 0, firstFrame: 0, eq: null, fade: null, duck: null,
  input: Array.from({ length: 40 }, (_, i) => Math.round(Math.sin(i * 0.9) * 21000)),
});

// ---------------------------------------------------------------------------------------------
// 自己検査
// ---------------------------------------------------------------------------------------------

const ids = [...valid, ...v1Ignored, ...invalid].map(({ id }) => id);
assert.equal(new Set(ids).size, ids.length, "plan id の重複なし");
assert.equal(new Set(processVectors.map((r) => r.id)).size, processVectors.length, "process id の重複なし");

for (const entry of valid) {
  const body = JSON.parse(entry.plan);
  assert.deepEqual(body.requires, derive(body.videoLayers[0].segments, body.audioLayers), `${entry.id} requires`);
  assert.equal(body.version, 2, entry.id);
  body.audioLayers.forEach((l, li) => {
    if ("pan" in l) {
      assert(validPan(l.pan) && l.pan !== 0 && !Object.is(l.pan, -0), `${entry.id} L${li} pan`);
      assert(l.segments.length > 0, `${entry.id} L${li} pan needs segments`);
      assert.deepEqual(Object.keys(l), ["id", "kind", "segments", "pan"], `${entry.id} L${li} key order`);
    }
    l.segments.forEach((s, si) => assert.deepEqual(entry.effects[li][si], { pan: l.pan ?? null }, `${entry.id} effects`));
  });
  assert(!body.videoLayers.some((l) => "pan" in l || l.segments.some((s) => "pan" in s)), `${entry.id} no pan on video`);
}
{
  const canonical = JSON.parse(valid.find((v) => v.id === "canonical_pan_left_half").plan);
  assert.deepEqual(canonical.requires, ["audio.pan"]);
  assert.equal(JSON.stringify(canonical.audioLayers[1]), '{"id":"b1","kind":"bgm","segments":[{"uri":"file:///bed.m4a","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true}],"pan":-0.5}');
}
for (const row of gains) {
  assert(Math.abs(row.left * row.left + row.right * row.right - 2) <= 1e-15, `invariant ${row.pan}`);
  assert(row.left >= 0 && row.right >= 0, `non-negative ${row.pan}`);
}
for (const row of gains) {
  const mirror = gains.find((g) => g.pan === -row.pan);
  if (mirror) assert(Object.is(row.left, mirror.right), `mirror ${row.pan}`);
}
for (const row of processVectors) {
  if (row.format === "f32") {
    assert(row.input.every((v) => typeof v === "string" || f32(v) === v), `${row.id} input binary32`);
    assert(row.output.every((v) => typeof v === "number" && Number.isFinite(v) && f32(v) === v), `${row.id} output binary32`);
  } else {
    assert(row.input.every((v) => Number.isInteger(v) && v >= -32768 && v <= 32767), `${row.id} s16 input`);
    assert(row.output.every((v) => Number.isInteger(v) && v >= -32768 && v <= 32767), `${row.id} s16 output`);
  }
  assert.equal(row.input.length, row.output.length, row.id);
  assert.equal(row.input.length % 2, 0, row.id);
  assert.equal(row.channels, 2, row.id);
}
{
  // 端: 反対側のチャンネルは厳密に 0、逆側は +3.01 dB 側へ
  const left = processVectors.find((r) => r.id === "proc_f32_pan_full_left_silences_right");
  left.output.forEach((v, i) => { if (i % 2 === 1) assert.equal(v, 0, "right silenced"); });
  const sat = processVectors.find((r) => r.id === "proc_s16_pan_full_left_saturates");
  assert.equal(sat.output[0], 32767);
  assert.equal(sat.output[2], -32768);
  assert.equal(sat.output[1], 0);
  const sat2 = processVectors.find((r) => r.id === "proc_f32_pan_float_max_saturates_left");
  assert.equal(sat2.output[0], F32_MAX);
  assert.equal(sat2.output[2], -F32_MAX);
  const nonFinite = processVectors.find((r) => r.id === "proc_f32_pan_nonfinite_input_is_zero");
  assert.deepEqual(nonFinite.output.slice(0, 6), [0, 0, 0, 0, nonFinite.output[4], nonFinite.output[5]]);
}

const file = {
  schema: 1,
  source: "R3 SPEC render-plan v2 audio.pan (stereo pan), sections 2.6, 3 and 5, generated by scripts/gen-audio-pan-vectors.mjs (node built-ins only, never lib/)",
  nonFiniteEncoding: "process[].input (format f32) and gainsInvalid[].pan write NaN / Infinity / -Infinity as the strings \"NaN\" / \"Infinity\" / \"-Infinity\" because JSON has no such numbers; every other number is a plain JSON number. Every process output is finite.",
  gainsSemantics: "gains[]: for pan p in [-1, 1], left = sqrt(1 - p) and right = sqrt(1 + p) in binary64, evaluated exactly in that order (IEEE 754 correctly rounded, so every runtime agrees bit for bit). gainsInvalid[]: non-finite or |p| > 1 has no gains (JS throws RangeError, Kotlin returns null, Swift returns nil).",
  processSemantics: "Stereo only (channels is always 2). Input is interleaved frame-major: [L0, R0, L1, R1, ...]; ch0 = left, ch1 = right. Per channel: x = input (s16: binary32(int / 32768)); if eq: x = eqProcess(x) from the zero state over the whole vector; then for frame n, t = segmentStart + (firstFrame + n) / sampleRate; g = fade && duck ? fadeGain(fade, t) * duckPointGain(duck.points, t) : fade ? fadeGain : duck ? duckPointGain : none; x = g none ? x : binary32(float64(x) * g). Then the pan stage runs as its own multiplication and rounding (never folded into g): v = x finite ? x : 0; y = float64(v) * gain_ch (gain_0 = left, gain_1 = right); out = binary32(clamp(y, -FLOAT_MAX, FLOAT_MAX)); output = f32 ? out : pcm16(out) (quantized once, at the very end). Rows without eq / fade / duck isolate the pan stage and must match bit for bit; rows with eq depend on libm cos / sin, so a native test compares those against the vector with a small tolerance and checks the pan stage itself bit for bit against its own pre-pan result. Zero outputs are written as +0.",
  supportedFeatures, capabilities,
  plans: { valid, v1Ignored, invalid },
  gains, gainsInvalid, process: processVectors,
};

// 負のゼロが無いこと(プラン文字列の中身は対象外)
(function noNegativeZero(value, where) {
  if (typeof value === "number") assert(!Object.is(value, -0), `negative zero at ${where}`);
  else if (Array.isArray(value)) value.forEach((v, i) => noNegativeZero(v, `${where}[${i}]`));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) noNegativeZero(v, `${where}.${k}`);
})(file, "$");

assert(valid.length >= 15 && invalid.length >= 40 && v1Ignored.length >= 4, "plan counts");
assert(gains.length >= 201, `gains has ${gains.length}`);
assert(processVectors.length >= 30, `process has ${processVectors.length}`);
assert(processVectors.filter((p) => p.format === "s16").length >= 12, "process s16 >= 12");
assert(processVectors.filter((p) => p.eq === null && p.fade === null && p.duck === null).length >= 8, "pan-only rows >= 8");
assert(processVectors.filter((p) => p.eq && p.duck).length >= 4, "eq + duck + pan rows >= 4");
const groups = new Set(invalid.map((r) => r.group));
for (const g of ["unknown-feature", "version", "requires-mismatch", "pan-value", "pan-empty-layer"]) assert(groups.has(g), `invalid group ${g}`);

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
    valid: valid.length, v1Ignored: v1Ignored.length, invalid: invalid.length, gains: gains.length, gainsInvalid: gainsInvalid.length, process: processVectors.length,
  }));
}
