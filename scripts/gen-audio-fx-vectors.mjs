#!/usr/bin/env node
// 1B(audio.eq / audio.fade)の共有テストベクタ生成器。
// SPEC .omc/plans/render-plan-v2-audio-fx-spec.md の §3・§4・§5.3・§6・§11 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ は import しない。出力は決定的(乱数はシード付き)。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let out = fileURLToPath(new URL("../modules/native-export/test-vectors/audio-fx-v2.json", import.meta.url));
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-audio-fx-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

const supportedFeatures = ["geom.crop", "geom.flip"];
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const frequencies = { low: 200, mid: 1000, high: 6000 };
const maxDb = 12;
const F32_MAX = 3.4028234663852886e38;

// ---------------------------------------------------------------------------------------------
// §4 の数式(独立実装)
// ---------------------------------------------------------------------------------------------

function rawCoefficients(band, sampleRate, db) {
  const frequency = frequencies[band];
  const angle = 2 * Math.PI * Math.min(frequency / sampleRate, 0.449);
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

const BANDS = ["low", "mid", "high"];
const BAND_DB = { low: "lowDb", mid: "midDb", high: "highDb" };

/** 1 チャンネルを一括処理する(状態はゼロ開始)。入力は binary32 の配列、出力も binary32。 */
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

function normalizeFade(fadeIn, fadeOut, start, end) {
  let a = typeof fadeIn === "number" && Number.isFinite(fadeIn) ? Math.max(0, fadeIn) : 0;
  let b = typeof fadeOut === "number" && Number.isFinite(fadeOut) ? Math.max(0, fadeOut) : 0;
  a += 0;
  b += 0;
  const length = end - start;
  if (!(Number.isFinite(length) && length > 0) || (a === 0 && b === 0)) return undefined;
  const longest = Math.max(a, b);
  const total = a / longest + b / longest;
  if (longest > length / total) {
    a = (a / longest / total) * length;
    b = (b / longest / total) * length;
  }
  return { start, end, inSec: a, outSec: b };
}

function fadeRamps(fade, from, to) {
  if (!(from < to)) return [];
  const knees = [];
  if (fade.inSec > 0) knees.push(fade.start + fade.inSec);
  if (fade.outSec > 0) knees.push(fade.end - fade.outSec);
  const inside = [...new Set(knees.filter((k) => k > from && k < to))].sort((x, y) => x - y);
  const points = [from, ...inside, to];
  const ramps = [];
  for (let i = 0; i + 1 < points.length; i++) {
    ramps.push({
      start: points[i], end: points[i + 1],
      startGain: fadeGain(fade, points[i]), endGain: fadeGain(fade, points[i + 1]),
    });
  }
  return ramps;
}

const sameEq = (x, y) => x.lowDb === y.lowDb && x.midDb === y.midDb && x.highDb === y.highDb;
function continuesRun(previous, current) {
  return previous != null && previous.eq != null && current.eq != null &&
    sameEq(previous.eq, current.eq) && previous.end === current.start;
}

function pcm16(value) {
  if (!Number.isFinite(value)) return 0;
  const r = Math.floor(value * 32768 + 0.5);
  return Math.min(32767, Math.max(-32768, r));
}

// ---------------------------------------------------------------------------------------------
// ヘルパ
// ---------------------------------------------------------------------------------------------

const unzero = (v) => (v === 0 ? 0 : v);
const encode = (v) => (Number.isFinite(v) ? unzero(v) : Number.isNaN(v) ? "NaN" : v > 0 ? "Infinity" : "-Infinity");
const f32 = Math.fround;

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

// ---------------------------------------------------------------------------------------------
// プラン
// ---------------------------------------------------------------------------------------------

const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };
const FADE_4 = { start: 0, end: 4, inSec: 1, outSec: 1 };
const eqOf = (lowDb, midDb, highDb) => ({ lowDb, midDb, highDb });

const vseg = (start, end, extra = {}) => ({
  clipId: "c1", uri: "file:///tone.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const aseg = (start, end, fx = {}, o = {}) => ({
  uri: "file:///tone.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, gain: 1, preservePitch: true, ...o, ...fx,
});
const layer = (segments, kind = "clip", id = "v1") => ({ id, kind, segments });
const FLIP = { geom: { flipH: true } };
const TFADE = { transitionIn: { type: "fade", durationSec: 0.5 } };

function derive(video, audio) {
  const set = new Set();
  for (const l of audio) {
    for (const s of l.segments) {
      if (s.eq !== undefined) set.add("audio.eq");
      if (s.fade !== undefined) set.add("audio.fade");
    }
  }
  for (const s of video) {
    if (s.geom) set.add("geom.flip");
    if (s.transitionIn?.type === "fade") set.add("trans.fade");
  }
  return [...set].sort();
}

function wire({ video = [vseg(0, 4)], audio = [], requires, version = 2 } = {}) {
  const durationSec = Math.max(...video.map((s) => s.end));
  const body = {
    version,
    ...(version === 2 ? { requires: requires ?? derive(video, audio) } : requires ? { requires } : {}),
    output: {
      width: 1280, height: 720, videoBitrate: 4000000, audioBitrate: 128000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec, background: [0, 0, 0, 1],
    },
    videoLayers: [{ id: "v1", segments: video }],
    audioLayers: audio, texts: [],
  };
  return body;
}
const withFx = (fx, requires, o = {}) => wire({ audio: [layer([aseg(0, 4, fx)])], requires, ...o });

const valid = [];
function accept(id, body, replacements = []) {
  let text = JSON.stringify(body);
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    text = text.replace(from, to);
  }
  const parsed = JSON.parse(text);
  const effects = JSON.parse(JSON.stringify(parsed.audioLayers.map((l) =>
    l.segments.map((s) => ({ eq: s.eq ?? null, fade: s.fade ?? null })))));
  valid.push({ id, plan: text, effects });
}

accept("canonical_both", withFx({ eq: VOICE, fade: FADE_4 }));
accept("canonical_eq", withFx({ eq: VOICE }));
accept("canonical_fade", withFx({ fade: FADE_4 }));
accept("eq_low_only", withFx({ eq: eqOf(6, 0, 0) }));
accept("eq_mid_only", withFx({ eq: eqOf(0, 6, 0) }));
accept("eq_high_only", withFx({ eq: eqOf(0, 0, -6) }));
accept("eq_extremes", withFx({ eq: eqOf(-12, 12, -12) }));
accept("eq_negative_zero_member", withFx({ eq: eqOf("@@NZ@@", 1, 0) }), [['"@@NZ@@"', "-0"]]);
accept("fade_in_only", withFx({ fade: { start: 0, end: 4, inSec: 1, outSec: 0 } }));
accept("fade_out_only", withFx({ fade: { start: 0, end: 4, inSec: 0, outSec: 1 } }));
accept("fade_sum_equals_length", withFx({ fade: { start: 0, end: 4, inSec: 2, outSec: 2 } }));
accept("ramp_pieces", wire({
  video: [vseg(0, 6)],
  audio: [layer([
    aseg(0, 2, { eq: VOICE, fade: { start: 0, end: 6, inSec: 1, outSec: 1 } }, { sourceIn: 0, sourceOut: 1, speed: 0.5 }),
    aseg(2, 4, { eq: VOICE, fade: { start: 0, end: 6, inSec: 1, outSec: 1 } }, { sourceIn: 1, sourceOut: 3, speed: 1 }),
    aseg(4, 6, { eq: VOICE, fade: { start: 0, end: 6, inSec: 1, outSec: 1 } }, { sourceIn: 3, sourceOut: 7, speed: 2 }),
  ])],
}));
accept("boosted_gain", wire({ audio: [layer([aseg(0, 4, { eq: VOICE, fade: FADE_4 }, { gain: 1.5 })])] }));
accept("kind_audio", wire({
  audio: [layer([aseg(1, 3, { eq: eqOf(3, -3, 0), fade: { start: 1, end: 3, inSec: 0.5, outSec: 0.5 } }, { uri: "file:///voice.m4a" })], "audio", "a1")],
}));
accept("kind_bgm", wire({
  audio: [layer([aseg(0, 4, { eq: eqOf(0, 0, 6), fade: { start: 0, end: 4, inSec: 2, outSec: 1 } }, { uri: "file:///bgm.m4a", gain: 0.5 })], "bgm", "b1")],
}));
accept("mixed_segments", wire({
  video: [vseg(0, 6)],
  audio: [layer([
    aseg(0, 2),
    aseg(2, 4, { eq: VOICE }),
    aseg(4, 6, { fade: { start: 4, end: 6, inSec: 0.5, outSec: 0.5 } }),
  ])],
}));
accept("with_video_features", wire({
  video: [vseg(0, 2, FLIP), vseg(2, 4, { clipId: "c2", ...TFADE })],
  audio: [layer([aseg(0, 4, { eq: VOICE, fade: FADE_4 })])],
}));
accept("no_fx_v2_geom", wire({ video: [vseg(0, 4, FLIP)], audio: [layer([aseg(0, 4)])] }));
accept("two_layers_distributed", wire({
  video: [vseg(0, 4)],
  audio: [
    layer([aseg(0, 4, { eq: VOICE })]),
    layer([aseg(0, 2, { fade: { start: 0, end: 2, inSec: 1, outSec: 0 } }), aseg(2, 4)], "audio", "a1"),
  ],
}));

const v1Ignored = [];
const v1Plan = (fx) => JSON.stringify(wire({ version: 1, audio: [layer([aseg(0, 4, fx)])] }));
v1Ignored.push({ id: "v1_eq_well_formed", plan: v1Plan({ eq: VOICE }) });
v1Ignored.push({ id: "v1_fade_well_formed", plan: v1Plan({ fade: FADE_4 }) });
v1Ignored.push({ id: "v1_eq_not_an_object", plan: v1Plan({ eq: "broken" }) });
v1Ignored.push({ id: "v1_fade_null", plan: v1Plan({ fade: null }) });

const invalid = [];
function reject(group, id, body, expect, replacements = []) {
  let text = typeof body === "string" ? body : JSON.stringify(body);
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    text = text.replace(from, to);
  }
  invalid.push({ id, group, expect: expect ?? (group === "unknown-feature" ? "E_PLAN_VERSION" : "E_PLAN_INVALID"), plan: text });
}

// unknown-feature
reject("unknown-feature", "future_audio_zzz", withFx({}, ["audio.zzz"]));
reject("unknown-feature", "future_and_eq_with_broken_eq", withFx({ eq: "broken" }, ["audio.eq", "zzz.future"]));
// version
reject("version", "v1_with_requires", wire({ version: 1, requires: ["audio.eq"], audio: [layer([aseg(0, 4, { eq: VOICE })])] }), "E_PLAN_INVALID");
{
  const body = withFx({ eq: VOICE });
  delete body.requires;
  reject("version", "v2_without_requires", body, "E_PLAN_VERSION");
}
// requires-mismatch
const flipVideo = [vseg(0, 4, FLIP)];
const useBoth = { eq: VOICE, fade: FADE_4 };
for (const [id, body] of Object.entries({
  eq_without_requires: wire({ video: flipVideo, audio: [layer([aseg(0, 4, { eq: VOICE })])], requires: ["geom.flip"] }),
  requires_without_eq: wire({ audio: [layer([aseg(0, 4)])], requires: ["audio.eq"] }),
  fade_without_requires: wire({ video: flipVideo, audio: [layer([aseg(0, 4, { fade: FADE_4 })])], requires: ["geom.flip"] }),
  requires_without_fade: wire({ audio: [layer([aseg(0, 4)])], requires: ["audio.fade"] }),
  eq_with_fade_requires: withFx({ eq: VOICE }, ["audio.fade"]),
  fade_with_eq_requires: withFx({ fade: FADE_4 }, ["audio.eq"]),
  both_required_only_eq: withFx({ eq: VOICE }, ["audio.eq", "audio.fade"]),
  both_required_only_fade: withFx({ fade: FADE_4 }, ["audio.eq", "audio.fade"]),
  both_used_only_eq_required: withFx(useBoth, ["audio.eq"]),
  both_used_only_fade_required: withFx(useBoth, ["audio.fade"]),
  requires_descending: withFx(useBoth, ["audio.fade", "audio.eq"]),
  requires_audio_after_geom: wire({ video: flipVideo, audio: [layer([aseg(0, 4, { eq: VOICE })])], requires: ["geom.flip", "audio.eq"] }),
})) reject("requires-mismatch", id, body);

// eq-shape
for (const [id, value] of Object.entries({
  eq_null: null, eq_array: [-4, 4, 2], eq_string: "broken", eq_number: 5, eq_empty_object: {},
  eq_missing_lowDb: { midDb: 4, highDb: 2 }, eq_missing_midDb: { lowDb: -4, highDb: 2 }, eq_missing_highDb: { lowDb: -4, midDb: 4 },
  eq_extra_member: { ...VOICE, q: 1 }, eq_legacy_names: { low: -4, mid: 4, high: 2 },
})) reject("eq-shape", id, withFx({ eq: value }, ["audio.eq"]));

// eq-value
const eqWith = (key, value) => withFx({ eq: { ...VOICE, [key]: value } }, ["audio.eq"]);
reject("eq-value", "eq_all_zero", withFx({ eq: eqOf(0, 0, 0) }, ["audio.eq"]));
reject("eq-value", "eq_low_above_range", eqWith("lowDb", 12.0001));
reject("eq-value", "eq_high_below_range", eqWith("highDb", -12.0001));
reject("eq-value", "eq_mid_string", eqWith("midDb", "4"));
reject("eq-value", "eq_mid_null", eqWith("midDb", null));
reject("eq-value", "eq_mid_boolean", eqWith("midDb", true));
reject("eq-value", "eq_low_overflow", eqWith("lowDb", "@@T@@"), undefined, [['"@@T@@"', "1e999"]]);
reject("eq-value", "eq_low_negative_overflow", eqWith("lowDb", "@@T@@"), undefined, [['"@@T@@"', "-1e999"]]);
reject("eq-value", "eq_low_nan_token", eqWith("lowDb", "@@T@@"), undefined, [['"@@T@@"', "NaN"]]);
reject("eq-value", "eq_low_infinity_token", eqWith("lowDb", "@@T@@"), undefined, [['"@@T@@"', "Infinity"]]);
reject("eq-value", "eq_low_nan_string", eqWith("lowDb", "NaN"));

// fade-shape
for (const [id, value] of Object.entries({
  fade_null: null, fade_array: [0, 4, 1, 1], fade_string: "broken", fade_empty_object: {},
  fade_missing_start: { end: 4, inSec: 1, outSec: 1 }, fade_missing_end: { start: 0, inSec: 1, outSec: 1 },
  fade_missing_inSec: { start: 0, end: 4, outSec: 1 }, fade_missing_outSec: { start: 0, end: 4, inSec: 1 },
  fade_extra_member_curve: { ...FADE_4, curve: "linear" }, fade_legacy_names: { fadeInSec: 1, fadeOutSec: 1 },
})) reject("fade-shape", id, withFx({ fade: value }, ["audio.fade"]));

// fade-value
const fadeWith = (patch) => withFx({ fade: { ...FADE_4, ...patch } }, ["audio.fade"]);
reject("fade-value", "fade_both_zero", fadeWith({ inSec: 0, outSec: 0 }));
reject("fade-value", "fade_in_negative", fadeWith({ inSec: -1 }));
reject("fade-value", "fade_out_negative", fadeWith({ outSec: -1 }));
reject("fade-value", "fade_in_above_window", fadeWith({ inSec: 5, outSec: 0 }));
reject("fade-value", "fade_out_above_window", fadeWith({ inSec: 0, outSec: 5 }));
reject("fade-value", "fade_sum_above_window", fadeWith({ inSec: 2.5, outSec: 2.5 }));
reject("fade-value", "fade_window_empty", fadeWith({ start: 0, end: 0, inSec: 0, outSec: 0.5 }));
reject("fade-value", "fade_window_reversed", fadeWith({ start: 4, end: 0 }));
reject("fade-value", "fade_window_starts_after_segment", fadeWith({ start: 1, end: 4 }));
reject("fade-value", "fade_window_ends_before_segment", fadeWith({ start: 0, end: 3 }));
reject("fade-value", "fade_start_negative", fadeWith({ start: -1, end: 4 }));
reject("fade-value", "fade_end_above_limit", fadeWith({ start: 0, end: 86400.5 }));
reject("fade-value", "fade_in_string", fadeWith({ inSec: "1" }));
reject("fade-value", "fade_in_null", fadeWith({ inSec: null }));
reject("fade-value", "fade_in_overflow", fadeWith({ inSec: "@@T@@" }), undefined, [['"@@T@@"', "1e999"]]);
reject("fade-value", "fade_in_nan_token", fadeWith({ inSec: "@@T@@" }), undefined, [['"@@T@@"', "NaN"]]);
reject("fade-value", "fade_out_infinity_token", fadeWith({ outSec: "@@T@@" }), undefined, [['"@@T@@"', "Infinity"]]);

// placement
reject("placement", "eq_on_video_segment", wire({
  video: [vseg(0, 4, { eq: VOICE })], audio: [layer([aseg(0, 4, { eq: VOICE })])], requires: ["audio.eq"],
}));
reject("placement", "fade_on_video_segment", wire({
  video: [vseg(0, 4, { fade: FADE_4 })], audio: [layer([aseg(0, 4, { fade: FADE_4 })])], requires: ["audio.fade"],
}));
// reserved
reject("reserved", "reserved_kind_on_fx_audio_segment", withFx({ eq: VOICE, kind: "video" }, ["audio.eq"]));

// ---------------------------------------------------------------------------------------------
// 数値ベクタ
// ---------------------------------------------------------------------------------------------

const sampleRates = [8000, 11025, 22050, 44100, 48000, 96000];
const dbs = [-12, -6, -0.5, 0.5, 3, 6, 12];
const coefficients = BANDS.flatMap((band) => sampleRates.flatMap((sampleRate) => dbs.map((db) => ({
  id: `coef_${band}_${sampleRate}_${db}`, band, sampleRate, db, raw: rawCoefficients(band, sampleRate, db).map(unzero),
}))));

const random = rng(20261214);
function signal(kind, length, sampleRate) {
  const xs = new Float32Array(length);
  switch (kind) {
    case "impulse": xs[0] = 1; break;
    case "step": xs.fill(0.5); break;
    case "sine100": case "sine1000": case "sine10000": {
      const hz = Number(kind.slice(4));
      for (let n = 0; n < length; n++) xs[n] = f32(0.5 * Math.sin((2 * Math.PI * hz * n) / sampleRate));
      break;
    }
    case "noise": for (let n = 0; n < length; n++) xs[n] = f32((random() * 2 - 1) * 0.5); break;
    case "nonfinite":
      for (let n = 0; n < length; n++) xs[n] = f32((random() * 2 - 1) * 0.5);
      xs[3] = NaN; xs[10] = Infinity; xs[17] = -Infinity;
      break;
    case "huge": for (let n = 0; n < length; n++) xs[n] = n % 2 === 0 ? F32_MAX : -F32_MAX; break;
    default: throw new Error(kind);
  }
  return xs;
}
const signals = ["impulse", "step", "sine100", "sine1000", "sine10000", "noise", "nonfinite", "huge"];
const responseEqs = {
  eq_low: eqOf(6, 0, 0), eq_mid: eqOf(0, 6, 0), eq_high: eqOf(0, 0, -6), voice: VOICE, extremes: eqOf(12, -12, 12),
  bypass_low: eqOf(0, 3, -3), bypass_mid: eqOf(5, 0, -5), bypass_high: eqOf(-6, 6, 0), bypass_low_mid: eqOf(0, 0, 4),
};
const lengths = [64, 128, 256, 512];
const responseRates = [48000, 44100, 8000, 96000, 22050];
const responses = [];
{
  let n = 0;
  for (const kind of signals) {
    for (const [eqId, eq] of Object.entries(responseEqs)) {
      const sampleRate = responseRates[n % responseRates.length];
      const length = kind === "huge" ? 64 : lengths[n % lengths.length];
      const input = signal(kind, length, sampleRate);
      const output = eqProcess(input, sampleRate, eq);
      responses.push({
        id: `resp_${kind}_${eqId}`, sampleRate, eq,
        input: Array.from(input, encode), output: Array.from(output, encode),
      });
      n++;
    }
  }
}

const fadeSpecs = [
  ["spec_in_out", { start: 1, end: 5, inSec: 1, outSec: 2 }, [0.5, 1, 1.25, 1.5, 2, 3, 4, 4.5, 5, 6]],
  ["spec_out_only", { start: 0, end: 4, inSec: 0, outSec: 1 }, [0, 0.5, 2, 3, 3.5, 4, 5, -1]],
  ["spec_in_only", { start: 0, end: 4, inSec: 1, outSec: 0 }, [0, 0.5, 1, 2, 3.5, 4, 5, -1]],
];
const starts = [0, 1, 2.5];
const lengthsF = [4, 0.5, 10];
const inOuts = [[0.25, 0], [0, 0.25], [0.25, 0.25], [0.5, 0.5], [0.1, 0.4], [0.5, 0], [0, 0.5], [1, 0], [0, 1], [0.3, 0.7], [0.75, 0.25], [1 / 3, 1 / 3]];
let fadeCount = 0;
for (const start of starts) {
  for (const length of lengthsF) {
    for (const [fi, fo] of inOuts) {
      fadeCount++;
      if (fadeCount % 2 === 0) continue;
      const inSec = fi * length;
      const outSec = fo * length;
      const fade = { start, end: start + length, inSec, outSec };
      const times = [start - 1, start, start + inSec / 2, start + inSec, start + length / 2, fade.end - outSec,
        fade.end - outSec / 2, fade.end, fade.end + 1, start + length * 0.123456789];
      fadeSpecs.push([`gen_${fadeSpecs.length}_s${start}_l${length}_${fi.toFixed(2)}_${fo.toFixed(2)}`, fade, times]);
    }
  }
}
// 合計 = 長さ・窓の外・膝ちょうど
fadeSpecs.push(["sum_equals_length", { start: 0, end: 4, inSec: 2, outSec: 2 }, [-0.5, 0, 1, 2, 3, 4, 4.5, 1.999999, 2.000001]]);
fadeSpecs.push(["tiny_window", { start: 10, end: 10.000001, inSec: 0.0000005, outSec: 0.0000005 }, [9, 10, 10.0000002, 10.0000005, 10.0000008, 10.000001, 11, 10.00000025]]);
fadeSpecs.push(["spec_zero_in_one_out_start", { start: 0, end: 4, inSec: 0, outSec: 1 }, [0, 0.5, 1, 2, 3, 3.5, 4, 5]]);
fadeSpecs.push(["spec_one_in_zero_out_end", { start: 0, end: 4, inSec: 1, outSec: 0 }, [-1, 0, 0.5, 1, 2, 3, 4, 5]]);
const fades = fadeSpecs.map(([id, fade, times]) => ({ id, fade, times: times.map(unzero), gains: times.map((t) => unzero(fadeGain(fade, t))) }));

const normalize = [];
const addNormalize = (id, fadeIn, fadeOut, start, end) => {
  const fade = normalizeFade(fadeIn, fadeOut, start, end);
  assert(fade, `normalize ${id} must produce a fade`);
  normalize.push({ id, fadeIn, fadeOut, start, end, fade });
};
// §4.7 の 5 例(必須)
addNormalize("spec_shrink_5_5", 5, 5, 0, 2);
addNormalize("spec_shrink_2_2_offset", 2, 2, 3, 4);
addNormalize("spec_out_zero", 1, 0, 0, 0.5);
addNormalize("spec_sum_equals_length", 4, 4, 0, 8);
addNormalize("spec_no_shrink", 0.5, 0.5, 0, 4);
{
  const values = [0, 0.001, 0.5, 1, 2, 3, 5, 100];
  const windows = [[0, 4], [1, 3], [0, 0.5], [2.5, 10]];
  for (const [start, end] of windows) {
    for (let i = 0; i < values.length; i++) {
      for (let j = 0; j < values.length; j++) {
        if ((i + j) % 3 !== 0 || (values[i] === 0 && values[j] === 0)) continue;
        addNormalize(`grid_${start}_${end}_${values[i]}_${values[j]}`, values[i], values[j], start, end);
      }
    }
  }
}
addNormalize("tiny_both", 1e-12, 1e-12, 0, 4);
addNormalize("tiny_in_only", 1e-9, 0, 0, 4);
addNormalize("tiny_with_huge", 1e-9, 1000, 0, 4);
addNormalize("negative_in_clamped", -1, 1, 0, 4);
addNormalize("negative_out_clamped", 1, -2, 0, 4);
addNormalize("asymmetric_shrink", 6, 2, 0, 4);
addNormalize("one_third_split", 3, 3, 1, 3);
addNormalize("long_window", 5, 0.001, 0, 3600);

const ramps = [];
const addRamps = (id, fade, from, to) => ramps.push({ id, fade, from, to, ramps: fadeRamps(fade, from, to).map((r) => ({
  start: unzero(r.start), end: unzero(r.end), startGain: unzero(r.startGain), endGain: unzero(r.endGain),
})) });
addRamps("spec_full_4", { start: 0, end: 4, inSec: 1, outSec: 1 }, 0, 4);
addRamps("spec_partial_4", { start: 0, end: 4, inSec: 1, outSec: 1 }, 0.5, 2);
addRamps("spec_knees_coincide", { start: 0, end: 2, inSec: 1, outSec: 1 }, 0, 2);
{
  const fade = { start: 1, end: 9, inSec: 2, outSec: 3 }; // knees 3 and 6
  const windows = [[1, 9], [0, 10], [1, 3], [3, 6], [6, 9], [2, 4], [4, 5], [2.5, 3], [3, 3.5], [5.5, 6], [6, 7], [0, 1], [9, 10], [0, 3],
    [6, 10], [3, 4], [5, 6], [-1, 12], [3.0000001, 6], [2.9999999, 6.0000001]];
  windows.forEach(([from, to], index) => addRamps(`knees_${index}_${from}_${to}`, fade, from, to));
  const inOnly = { start: 0, end: 4, inSec: 2, outSec: 0 };
  [[0, 4], [1, 3], [2, 4], [0, 2], [0, 1.999]].forEach(([from, to], index) => addRamps(`in_only_${index}`, inOnly, from, to));
  const outOnly = { start: 0, end: 4, inSec: 0, outSec: 2 };
  [[0, 4], [1, 3], [2, 4], [0, 2], [2.001, 4]].forEach(([from, to], index) => addRamps(`out_only_${index}`, outOnly, from, to));
  addRamps("empty_equal", fade, 4, 4);
  addRamps("empty_reversed", fade, 5, 4);
  addRamps("sum_equals_length_full", { start: 0, end: 4, inSec: 2, outSec: 2 }, 0, 4);
  addRamps("sum_equals_length_second_half", { start: 0, end: 4, inSec: 2, outSec: 2 }, 2, 4);
  addRamps("window_offset_clip", { start: 10, end: 14, inSec: 1, outSec: 1 }, 10.25, 13.75);
  // 膝が区間の端ちょうど(厳密に内側ではないので分割されない)
  addRamps("knee_at_from", { start: 0, end: 4, inSec: 1, outSec: 1 }, 1, 4);
  addRamps("knee_at_to", { start: 0, end: 4, inSec: 1, outSec: 1 }, 0, 3);
  addRamps("both_knees_at_edges", { start: 0, end: 4, inSec: 1, outSec: 1 }, 1, 3);
  addRamps("tiny_segment_inside_in", { start: 0, end: 4, inSec: 1, outSec: 1 }, 0.25, 0.250001);
}

const runs = [];
const seg = (start, end, eq = null) => ({ start, end, eq });
const addRun = (id, segments) => runs.push({
  id, segments,
  continues: segments.map((s, i) => continuesRun(i === 0 ? null : segments[i - 1], s)),
});
addRun("single", [seg(0, 1, VOICE)]);
addRun("single_no_eq", [seg(0, 1)]);
addRun("continue_pair", [seg(0, 1, VOICE), seg(1, 2, VOICE)]);
addRun("continue_chain", [seg(0, 1, VOICE), seg(1, 2, VOICE), seg(2, 3.5, VOICE), seg(3.5, 4, VOICE)]);
addRun("value_differs_low", [seg(0, 1, eqOf(1, 2, 3)), seg(1, 2, eqOf(1.5, 2, 3))]);
addRun("value_differs_mid", [seg(0, 1, eqOf(1, 2, 3)), seg(1, 2, eqOf(1, 2.5, 3))]);
addRun("value_differs_high", [seg(0, 1, eqOf(1, 2, 3)), seg(1, 2, eqOf(1, 2, 3.5))]);
addRun("previous_null", [seg(0, 1), seg(1, 2, VOICE)]);
addRun("current_null", [seg(0, 1, VOICE), seg(1, 2)]);
addRun("both_null", [seg(0, 1), seg(1, 2)]);
addRun("gap_1us", [seg(0, 1, VOICE), seg(1.000001, 2, VOICE)]);
addRun("gap_1e-10", [seg(0, 1, VOICE), seg(1.0000000001, 2, VOICE)]);
addRun("overlap_1us", [seg(0, 1.000001, VOICE), seg(1, 2, VOICE)]);
addRun("gap_large", [seg(0, 1, VOICE), seg(3, 4, VOICE)]);
addRun("broken_in_middle", [seg(0, 1, VOICE), seg(1, 2, VOICE), seg(2, 3, eqOf(1, 1, 1)), seg(3, 4, eqOf(1, 1, 1)), seg(5, 6, eqOf(1, 1, 1))]);
addRun("null_in_middle", [seg(0, 1, VOICE), seg(1, 2), seg(2, 3, VOICE)]);
addRun("first_only_no_eq_then_chain", [seg(0, 1), seg(1, 2, VOICE), seg(2, 3, VOICE)]);
addRun("non_dyadic_boundaries", [seg(0, 0.1, VOICE), seg(0.1, 0.30000000000000004, VOICE), seg(0.30000000000000004, 0.7, VOICE)]);
addRun("float_sum_mismatch", [seg(0, 0.1 + 0.2, VOICE), seg(0.3, 1, VOICE)]);
addRun("zero_valued_members", [seg(0, 1, eqOf(0, 0, 6)), seg(1, 2, eqOf(0, 0, 6))]);
addRun("extremes_continue", [seg(0, 2, eqOf(-12, 12, -12)), seg(2, 4, eqOf(-12, 12, -12))]);
addRun("swapped_members", [seg(0, 1, eqOf(1, 2, 3)), seg(1, 2, eqOf(3, 2, 1))]);
addRun("speed_ramp_like_pieces", [seg(0, 0.5, VOICE), seg(0.5, 1.25, VOICE), seg(1.25, 1.75, VOICE), seg(1.75, 3, VOICE)]);
addRun("empty_fx_between", [seg(0, 1, VOICE), seg(1, 2), seg(2, 3, VOICE)]);

const pcm16Inputs = [
  0, 1, -1, 2, -2, 0.5 / 32768, -0.5 / 32768, 1.5 / 32768, NaN, Infinity, -Infinity,
  0.25, -0.25, 0.75, -0.75, 32767 / 32768, -32768 / 32768, 100 / 32768, -100 / 32768, 0.99997, -0.99997,
  2.5 / 32768, -1.5 / 32768, -2.5 / 32768, 0.49 / 32768, 0.51 / 32768, -0.49 / 32768, -0.51 / 32768,
  1e30, -1e30, 1.0000305, -1.0000305, 12345 / 32768, -12345 / 32768,
];
const pcm16Vectors = pcm16Inputs.map((value) => ({ value: encode(value), out: pcm16(value) }));

// ---------------------------------------------------------------------------------------------
// 自己検査(§11.1)
// ---------------------------------------------------------------------------------------------

const ids = [...valid, ...v1Ignored, ...invalid].map(({ id }) => id);
assert.equal(new Set(ids).size, ids.length, "plan id の重複なし");

for (const entry of valid) {
  const body = JSON.parse(entry.plan);
  const again = JSON.parse(JSON.stringify(body.audioLayers.map((l) => l.segments.map((s) => ({ eq: s.eq ?? null, fade: s.fade ?? null })))));
  assert.deepEqual(entry.effects, again, entry.id);
  const want = derive(body.videoLayers[0].segments, body.audioLayers);
  assert.deepEqual(body.requires, want, `${entry.id} requires`);
}

const rel = (got, want) => Math.abs(got - want) <= 1e-6 * Math.max(1, Math.abs(want));
for (const { id, band, db, raw } of coefficients) {
  const [b0, b1, b2, a0, a1, a2] = raw;
  const dc = (b0 + b1 + b2) / (a0 + a1 + a2);
  const nyquist = (b0 - b1 + b2) / (a0 - a1 + a2);
  const gain = 10 ** (db / 20);
  if (band === "low") { assert(rel(dc, gain), `${id} dc`); assert(rel(nyquist, 1), `${id} nyquist`); }
  else if (band === "high") { assert(rel(dc, 1), `${id} dc`); assert(rel(nyquist, gain), `${id} nyquist`); }
  else { assert(rel(dc, 1), `${id} dc`); assert(rel(nyquist, 1), `${id} nyquist`); }
}

const isF32 = (v) => typeof v === "string" || f32(v) === v;
for (const { id, input, output } of responses) {
  assert(input.every(isF32), `${id} input is binary32`);
  assert(output.every((v) => typeof v === "number" && Number.isFinite(v) && f32(v) === v), `${id} output is finite binary32`);
  assert.equal(input.length, output.length, id);
}

for (const { id, start, end, fade } of normalize) {
  assert(Number.isFinite(fade.start) && fade.start >= 0 && fade.start < fade.end && fade.end <= 86400, `${id} window`);
  assert(fade.start <= start && end <= fade.end, `${id} covers segment`);
  assert(fade.inSec >= 0 && fade.outSec >= 0 && !(fade.inSec === 0 && fade.outSec === 0), `${id} nonneg`);
  const length = fade.end - fade.start;
  assert(fade.inSec <= length && fade.outSec <= length && fade.inSec + fade.outSec <= length + 1e-9, `${id} sums`);
}

for (const { id, fade, times, gains } of fades) {
  assert(fade.start < fade.end && fade.inSec + fade.outSec <= fade.end - fade.start + 1e-9, `${id} fade valid`);
  assert.equal(times.length, gains.length, id);
  assert(gains.every((g) => g >= 0 && g <= 1), `${id} gains in [0,1]`);
}
for (const entry of ramps) {
  for (let i = 0; i + 1 < entry.ramps.length; i++) assert.equal(entry.ramps[i].end, entry.ramps[i + 1].start, entry.id);
}

const file = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-audio-fx-spec.md sections 3 to 6 and 11, generated by scripts/gen-audio-fx-vectors.mjs (node built-ins only, never lib/)",
  nonFiniteEncoding: "responses[].input and pcm16[].value write NaN / Infinity / -Infinity as the strings \"NaN\" / \"Infinity\" / \"-Infinity\" because JSON has no such numbers; every other number is a plain JSON number",
  supportedFeatures, capabilities, frequencies, maxDb,
  plans: { valid, v1Ignored, invalid },
  coefficients, responses, fades, normalize, ramps, runs, pcm16: pcm16Vectors,
};

// 負のゼロが無いこと(プラン文字列の中身は対象外)
(function noNegativeZero(value, where) {
  if (typeof value === "number") assert(!Object.is(value, -0), `negative zero at ${where}`);
  else if (Array.isArray(value)) value.forEach((v, i) => noNegativeZero(v, `${where}[${i}]`));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) noNegativeZero(v, `${where}.${k}`);
})(file, "$");

const minimums = { coefficients: 120, responses: 60, fades: 40, normalize: 60, ramps: 40, runs: 20, pcm16: 30 };
for (const [name, count] of Object.entries(minimums)) assert(file[name].length >= count, `${name} has ${file[name].length} < ${count}`);
assert(valid.length >= 16 && invalid.length >= 60, "plan counts");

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
    valid: valid.length, v1Ignored: v1Ignored.length, invalid: invalid.length, coefficients: coefficients.length,
    responses: responses.length, fades: fades.length, normalize: normalize.length, ramps: ramps.length, runs: runs.length,
    pcm16: pcm16Vectors.length,
  }));
}
