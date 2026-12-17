#!/usr/bin/env node
// audio.duck(自動ダッキングのネイティブ MP4 書き出し・Track 1B-2)の共有テストベクタ生成器。
// SPEC .omc/plans/render-plan-v2-audio-duck-spec.md の §3〜§5・§12 と、1B SPEC の §4.1・§4.2・§4.3・§4.5 の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ も他の生成器も import しない。出力は決定的(乱数はシード付き)。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let out = fileURLToPath(new URL("../modules/native-export/test-vectors/audio-duck-v2.json", import.meta.url));
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-audio-duck-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

const supportedFeatures = ["geom.crop", "geom.flip"];
const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi",
  "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const MAX_POINTS = 8192;
const ATTACK = 0.08;
const RELEASE = 0.25;
const DEFAULT_AMOUNT = 50;
const STEPS = [8, 4, 2, 1];
const frequencies = { low: 200, mid: 1000, high: 6000 };
const F32_MAX = 3.4028234663852886e38;

// ---------------------------------------------------------------------------------------------
// §4.1〜§4.5 の数式(独立実装)
// ---------------------------------------------------------------------------------------------

const normalizeAmount = (raw) => (typeof raw === "number" && Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) + 0 : DEFAULT_AMOUNT);
const depthOf = (amount) => 1 - 10 ** (-24 * amount / 2000);
function smoothstep(x) {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
}

function normalizeSpeech(raw) {
  if (!Array.isArray(raw)) return [];
  const kept = raw
    .filter((r) => r !== null && typeof r === "object" && typeof r.start === "number" && typeof r.end === "number" &&
      Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .map((r, index) => ({ start: r.start, end: r.end, index }));
  kept.sort((a, b) => a.start - b.start || a.index - b.index);
  const merged = [];
  for (const { start, end } of kept) {
    const previous = merged.at(-1);
    if (previous && start - previous.end <= 1e-9) previous.end = Math.max(previous.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

function gainAt(speech, rawAmount, t) {
  assert(Number.isFinite(t), "gainAt needs a finite time");
  const spans = normalizeSpeech(speech);
  const depth = depthOf(normalizeAmount(rawAmount));
  if (depth <= 0 || spans.length === 0) return 1;
  const initial = [];
  const final = [];
  spans.forEach((span, i) => {
    initial[i] = i === 0 ? 0 : final[i - 1] * (1 - smoothstep((span.start - spans[i - 1].end) / RELEASE));
    final[i] = initial[i] + (depth - initial[i]) * smoothstep((span.end - span.start) / ATTACK);
  });
  let index = -1;
  for (let i = 0; i < spans.length; i++) if (spans[i].start <= t) index = i;
  if (index < 0) return 1;
  const span = spans[index];
  const attenuation = t < span.end
    ? initial[index] + (depth - initial[index]) * smoothstep((t - span.start) / ATTACK)
    : final[index] * (1 - smoothstep((t - span.end) / RELEASE));
  return 1 - attenuation;
}

function buildPoints(speech, rawAmount, from, to, steps) {
  const spans = normalizeSpeech(speech);
  const depth = depthOf(normalizeAmount(rawAmount));
  if (!(to > from) || depth <= 0 || spans.length === 0) return null;
  const knots = [];
  spans.forEach((span, i) => {
    for (let k = 0; k <= steps; k++) {
      const u = span.start + (ATTACK * k) / steps;
      if (u < span.end) knots.push(u);
    }
    knots.push(span.end);
    const limit = i + 1 < spans.length ? spans[i + 1].start : Number.POSITIVE_INFINITY;
    for (let k = 1; k <= steps; k++) {
      const u = span.end + (RELEASE * k) / steps;
      if (u < limit) knots.push(u);
    }
  });
  const times = [from];
  for (const u of knots) {
    if (u > from && u < to && u !== times.at(-1)) times.push(u);
  }
  times.push(to);
  const points = times.map((u) => [u, gainAt(speech, rawAmount, u)]);
  return points.every(([, g]) => g === 1) ? null : points;
}

function pointGain(points, t) {
  assert(Number.isFinite(t) && points.length >= 2, "pointGain input");
  const n = points.length;
  if (t <= points[0][0]) return points[0][1];
  if (t >= points[n - 1][0]) return points[n - 1][1];
  let k = 0;
  while (!(points[k][0] <= t && t < points[k + 1][0])) k++;
  const u = (t - points[k][0]) / (points[k + 1][0] - points[k][0]);
  const g = points[k][1] + (points[k + 1][1] - points[k][1]) * u;
  return Math.min(1, Math.max(0, g));
}

// 1B §4.1(EQ)。係数と 1 チャンネルの一括処理。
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

// 1B §4.3(フェード)と §4.5(pcm16)
function fadeGain({ start, end, inSec, outSec }, t) {
  const gIn = inSec > 0 ? (t - start) / inSec : 1;
  const gOut = outSec > 0 ? (end - t) / outSec : 1;
  const g = Math.min(1, gIn, gOut);
  return g > 0 ? g : 0;
}
function pcm16(value) {
  if (!Number.isFinite(value)) return 0;
  const r = Math.floor(value * 32768 + 0.5);
  return Math.min(32767, Math.max(-32768, r));
}

// §4.6: 1 チャンネル(EQ 後の binary32)に fade と duck を掛ける
function applyGain(samples, sampleRate, segmentStart, firstFrame, duck, fade) {
  const result = new Float32Array(samples.length);
  for (let n = 0; n < samples.length; n++) {
    const t = segmentStart + (firstFrame + n) / sampleRate;
    const v = samples[n];
    let g;
    if (fade && duck) g = fadeGain(fade, t) * pointGain(duck.points, t);
    else if (fade) g = fadeGain(fade, t);
    else if (duck) g = pointGain(duck.points, t);
    result[n] = g === undefined ? v : Math.fround(v * g);
  }
  return result;
}

// §5.2: 発話検出(audio-pro.ts / audio-analysis.ts の文面と同じ手順の独立実装)
function detectSpeech(waveform, range) {
  const { duration, peaks } = waveform;
  if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(peaks) || peaks.length === 0) return [];
  if (peaks.some((p) => !Number.isFinite(p) || p < 0 || p > 1)) return [];
  if (!(Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start)) return [];
  const start = Math.max(0, range.start);
  const end = Math.min(duration, range.end);
  if (end <= start) return [];
  const threshold = 0.06;
  const bucketTime = (index) => (index / peaks.length) * duration;
  const quiet = [];
  let firstQuiet = -1;
  for (let index = 0; index <= peaks.length; index++) {
    if (index < peaks.length && peaks[index] <= threshold) {
      if (firstQuiet === -1) firstQuiet = index;
    } else if (firstQuiet !== -1) {
      const s = Math.max(start, bucketTime(firstQuiet));
      const e = Math.min(end, bucketTime(index));
      if (e > s) quiet.push({ start: s, end: e });
      firstQuiet = -1;
    }
  }
  const speech = [];
  let cursor = start;
  for (const q of quiet) {
    if (q.start > cursor) speech.push({ start: cursor, end: q.start });
    cursor = q.end;
  }
  if (cursor < end) speech.push({ start: cursor, end });
  const merged = [];
  for (const r of speech.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && r.start - previous.end <= 0.15 + 1e-9) previous.end = Math.max(previous.end, r.end);
    else merged.push({ start: r.start, end: r.end });
  }
  return merged.filter((r) => r.end - r.start + 1e-9 >= 0.12);
}

function speechFromWaveform(source, waveform) {
  const valid = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
  if (!valid(source.gain) || !valid(source.speed)) return [];
  if (!waveform || !Array.isArray(waveform.peaks)) return [];
  if (waveform.peaks.some((p) => !Number.isFinite(p) || p < 0 || p > 1)) return [];
  const scaled = { duration: waveform.duration, peaks: waveform.peaks.map((p) => Math.min(1, p * source.gain)) };
  const found = detectSpeech(scaled, { start: source.sourceIn, end: source.sourceOut });
  const mapped = found.map(({ start: a, end: b }) => ({
    start: Math.max(source.start, source.start + (a - source.sourceIn) / source.speed),
    end: Math.min(source.end, source.start + (b - source.sourceIn) / source.speed),
  }));
  return mapped.filter((r) => r.end > r.start);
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
const random = rng(20261215);
const round3 = (v) => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------------------------------------
// プラン
// ---------------------------------------------------------------------------------------------

const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };
const FADE_4 = { start: 0, end: 4, inSec: 1, outSec: 1 };
const CANON = [[0, 1], [1, 1], [1.5, 0.25], [3, 0.25], [3.5, 1], [4, 1]];
const duckOf = (points) => ({ points });
const BED = "file:///bed.m4a";

const vseg = (start, end, extra = {}) => ({
  clipId: "c1", uri: "file:///tone.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain", ...extra,
});
const aseg = (start, end, fx = {}, o = {}) => ({
  uri: "file:///tone.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, gain: 1, preservePitch: true, ...o, ...fx,
});
const bedSeg = (fx = {}, o = {}) => aseg(0, 4, fx, { uri: BED, ...o });
const layer = (segments, kind = "clip", id = "v1") => ({ id, kind, segments });
const FLIP = { geom: { flipH: true } };
const TFADE = { transitionIn: { type: "fade", durationSec: 0.5 } };

function derive(video, audio) {
  const set = new Set();
  for (const l of audio) {
    for (const s of l.segments) {
      if (s.duck !== undefined) set.add("audio.duck");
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
/** clip レイヤー(効果なし)+ bgm レイヤーの bed に fx を付けたプラン */
const withBed = (fx, requires, o = {}) => wire({
  audio: [layer([aseg(0, 4)]), layer([bedSeg(fx, o.seg)], "bgm", "b1")], requires, ...o.wire,
});

const withDuck = (points, requires, o) => withBed({ duck: duckOf(points) }, requires, o);

const valid = [];
function accept(id, body, replacements = []) {
  let text = JSON.stringify(body);
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    text = text.replace(from, to);
  }
  const parsed = JSON.parse(text);
  const effects = JSON.parse(JSON.stringify(parsed.audioLayers.map((l) => l.segments.map((s) => ({ duck: s.duck ?? null })))));
  valid.push({ id, plan: text, effects });
}

const maxDuck = (count, end) => {
  const points = [];
  for (let i = 0; i < count; i++) points.push([i / 2048, (50 + 5 * ((i * 7) % 11)) / 100]);
  points[points.length - 1][0] = end;
  return points;
};
const MAX_END = 8191 / 2048;

accept("canonical_duck", withDuck(CANON));
accept("duck_two_points", withDuck([[0, 1], [4, 0.5]]));
accept("duck_constant_below_one", withDuck([[0, 0.5], [4, 0.5]]));
accept("duck_zero_gain", withDuck([[0, 1], [1, 0], [3, 0], [4, 1]]));
accept("duck_negative_zero", withDuck([["@@NZ1@@", 1], [4, "@@NZ2@@"]]), [['"@@NZ1@@"', "-0"], ['"@@NZ2@@"', "-0"]]);
accept("duck_offset_segment", wire({
  video: [vseg(0, 6)],
  audio: [layer([aseg(0, 6)]), layer([aseg(2, 5, { duck: duckOf([[2, 1], [2.5, 0.4], [4.5, 0.4], [5, 1]]) }, { uri: BED })], "bgm", "b1")],
}));
accept("duck_dense_times", withDuck([[0, 1], [1, 1], [1.000000001, 0.5], [2, 0.5], [2.000000001, 1], [4, 1]]));
accept("duck_with_eq_fade", withBed({ eq: VOICE, fade: FADE_4, duck: duckOf(CANON) }));
accept("duck_boosted_gain", withDuck(CANON, undefined, { seg: { gain: 1.5 } }));
accept("duck_ramp_pieces", wire({
  video: [vseg(0, 6)],
  audio: [layer([aseg(0, 6)]), layer([
    aseg(0, 2, { duck: duckOf([[0, 1], [0.5, 0.3], [1, 0.3], [1.5, 1], [2, 1]]) }, { uri: BED, sourceIn: 0, sourceOut: 1, speed: 0.5 }),
    aseg(2, 4, {}, { uri: BED, sourceIn: 1, sourceOut: 3, speed: 1 }),
    aseg(4, 6, { duck: duckOf([[4, 1], [4.5, 1], [5, 0.3], [6, 0.3]]) }, { uri: BED, sourceIn: 3, sourceOut: 7, speed: 2 }),
  ], "bgm", "b1")],
}));
accept("duck_kind_audio", wire({
  audio: [layer([aseg(1, 3, { duck: duckOf([[1, 1], [1.5, 0.5], [2.5, 0.5], [3, 1]]) }, { uri: "file:///voice.m4a" })], "audio", "a1")],
}));
accept("duck_kind_clip", wire({
  audio: [layer([aseg(0, 4, { duck: duckOf(CANON) })], "clip", "v1")],
}));
{
  const points = maxDuck(MAX_POINTS, MAX_END);
  accept("duck_max_points", wire({
    audio: [layer([aseg(0, 4)]), layer([aseg(0, MAX_END, { duck: duckOf(points) }, { uri: BED })], "bgm", "b1")],
  }));
}
accept("duck_with_video_features", wire({
  video: [vseg(0, 2, FLIP), vseg(2, 4, { clipId: "c2", ...TFADE })],
  audio: [layer([aseg(0, 4)]), layer([bedSeg({ duck: duckOf(CANON) })], "bgm", "b1")],
}));
accept("no_duck_v2_eq", wire({ audio: [layer([aseg(0, 4)]), layer([bedSeg({ eq: VOICE })], "bgm", "b1")] }));
accept("duck_mixed_segments", wire({
  video: [vseg(0, 6)],
  audio: [layer([
    aseg(0, 2, {}, { uri: BED }),
    aseg(2, 4, { duck: duckOf([[2, 1], [3, 0.5], [4, 1]]) }, { uri: BED, sourceIn: 2, sourceOut: 4 }),
    aseg(4, 6, { fade: { start: 4, end: 6, inSec: 0.5, outSec: 0.5 } }, { uri: BED, sourceIn: 4, sourceOut: 6 }),
  ], "bgm", "b1")],
}));
accept("duck_two_layers", wire({
  audio: [
    layer([bedSeg({ duck: duckOf([[0, 0.8], [4, 0.8]]) })], "bgm", "b1"),
    layer([aseg(0, 2, { duck: duckOf([[0, 1], [1, 0.2], [2, 1]]) }, { uri: "file:///voice.m4a" }), aseg(2, 4, {}, { uri: "file:///voice.m4a" })], "audio", "a1"),
  ],
}));
accept("duck_eq_only_segment_with_duck_sibling", wire({
  audio: [layer([bedSeg({ eq: VOICE, duck: duckOf(CANON) })], "bgm", "b1")],
}));
accept("duck_fade_only_with_duck", wire({
  audio: [layer([bedSeg({ fade: FADE_4, duck: duckOf([[0, 1], [2, 0.1], [4, 1]]) })], "bgm", "b1")],
}));

const v1Ignored = [];
const v1Plan = (duck) => JSON.stringify(wire({ version: 1, audio: [layer([bedSeg({ duck })], "bgm", "b1")] }));
v1Ignored.push({ id: "v1_duck_well_formed", plan: v1Plan(duckOf(CANON)) });
v1Ignored.push({ id: "v1_duck_not_an_object", plan: v1Plan("broken") });
v1Ignored.push({ id: "v1_duck_null", plan: v1Plan(null) });
v1Ignored.push({ id: "v1_duck_points_broken", plan: v1Plan({ points: "broken" }) });

const invalid = [];
function reject(group, id, body, expect, replacements = []) {
  let text = typeof body === "string" ? body : JSON.stringify(body);
  for (const [from, to] of replacements) {
    assert(text.includes(from), `${id}: replacement target ${from}`);
    text = text.replace(from, to);
  }
  invalid.push({ id, group, expect: expect ?? (group === "unknown-feature" ? "E_PLAN_VERSION" : "E_PLAN_INVALID"), plan: text });
}
const DUCK_REQ = ["audio.duck"];
const bedDuck = (duck, requires = DUCK_REQ) => withBed({ duck }, requires);
const bedFx = (fx, requires) => withBed(fx, requires);

// unknown-feature
reject("unknown-feature", "future_audio_zzz", withBed({}, ["audio.zzz"]));
reject("unknown-feature", "future_and_duck_with_broken_duck", bedDuck("broken", ["audio.duck", "zzz.future"]));
// version
reject("version", "v1_with_requires", wire({ version: 1, requires: DUCK_REQ, audio: [layer([bedSeg({ duck: duckOf(CANON) })], "bgm", "b1")] }), "E_PLAN_INVALID");
{
  const body = bedDuck(duckOf(CANON));
  delete body.requires;
  reject("version", "v2_without_requires", body, "E_PLAN_VERSION");
}
// requires-mismatch
const flipVideo = [vseg(0, 4, FLIP)];
const bgmOnly = (fx) => [layer([bedSeg(fx)], "bgm", "b1")];
const both = { eq: VOICE, duck: duckOf(CANON) };
for (const [id, body] of Object.entries({
  duck_without_requires: wire({ video: flipVideo, audio: bgmOnly({ duck: duckOf(CANON) }), requires: ["geom.flip"] }),
  requires_without_duck: wire({ audio: bgmOnly({}), requires: DUCK_REQ }),
  duck_with_eq_requires: wire({ audio: bgmOnly({ duck: duckOf(CANON) }), requires: ["audio.eq"] }),
  eq_with_duck_requires: wire({ audio: bgmOnly({ eq: VOICE }), requires: DUCK_REQ }),
  duck_and_eq_used_only_eq_required: wire({ audio: bgmOnly(both), requires: ["audio.eq"] }),
  duck_and_eq_required_only_eq_used: wire({ audio: bgmOnly({ eq: VOICE }), requires: ["audio.duck", "audio.eq"] }),
  requires_descending: wire({ audio: bgmOnly(both), requires: ["audio.eq", "audio.duck"] }),
  requires_duck_after_geom: wire({ video: flipVideo, audio: bgmOnly({ duck: duckOf(CANON) }), requires: ["geom.flip", "audio.duck"] }),
  requires_duplicate_duck: wire({ audio: bgmOnly({ duck: duckOf(CANON) }), requires: ["audio.duck", "audio.duck"] }),
})) reject("requires-mismatch", id, body);

// duck-shape
for (const [id, value] of Object.entries({
  duck_null: null, duck_bare_array: CANON, duck_string: "broken", duck_number: 5, duck_empty_object: {},
  duck_extra_member: { points: CANON, curve: "linear" }, duck_legacy_names: { keys: CANON },
  points_null: { points: null }, points_object: { points: { t: 0, g: 1 } }, points_string: { points: "broken" },
  points_empty: { points: [] }, points_single: { points: [[0, 0.5]] },
})) reject("duck-shape", id, bedDuck(value));
{
  const above = [];
  for (let i = 0; i <= MAX_POINTS; i++) above.push([i / 2048, (50 + 5 * ((i * 7) % 11)) / 100]);
  assert.equal(above.length, MAX_POINTS + 1);
  reject("duck-shape", "points_above_limit", wire({
    audio: [layer([aseg(0, 4)]), layer([aseg(0, 4, { duck: duckOf(above) }, { uri: BED })], "bgm", "b1")],
  }));
}
const withPoint = (index, value) => bedDuck(duckOf(CANON.map((p, i) => (i === index ? value : p))));
reject("duck-shape", "point_object_form", withPoint(1, { t: 1, g: 1 }));
reject("duck-shape", "point_one_number", withPoint(2, [1.5]));
reject("duck-shape", "point_three_numbers", withPoint(2, [1.5, 0.25, 0]));
reject("duck-shape", "point_nested_array", withPoint(2, [[1.5], 0.25]));
reject("duck-shape", "point_null", withPoint(2, null));

// duck-value
const tweak = (index, member, value) => bedDuck(duckOf(CANON.map((p, i) => (i === index ? (member === 0 ? [value, p[1]] : [p[0], value]) : p))));
reject("duck-value", "duck_all_one", bedDuck(duckOf([[0, 1], [2, 1], [4, 1]])));
reject("duck-value", "g_above_one", tweak(2, 1, 1.0001));
reject("duck-value", "g_negative", tweak(2, 1, -0.0001));
reject("duck-value", "g_string", tweak(2, 1, "0.25"));
reject("duck-value", "g_null", tweak(2, 1, null));
reject("duck-value", "g_boolean", tweak(2, 1, true));
reject("duck-value", "g_overflow", tweak(2, 1, "@@T@@"), undefined, [['"@@T@@"', "1e999"]]);
reject("duck-value", "g_nan_token", tweak(2, 1, "@@T@@"), undefined, [['"@@T@@"', "NaN"]]);
reject("duck-value", "g_infinity_token", tweak(2, 1, "@@T@@"), undefined, [['"@@T@@"', "Infinity"]]);
reject("duck-value", "t_string", tweak(2, 0, "1.5"));
reject("duck-value", "t_null", tweak(2, 0, null));
reject("duck-value", "t_overflow", tweak(2, 0, "@@T@@"), undefined, [['"@@T@@"', "1e999"]]);
reject("duck-value", "t_nan_token", tweak(2, 0, "@@T@@"), undefined, [['"@@T@@"', "NaN"]]);
reject("duck-value", "t_equal_neighbors", tweak(2, 0, 1));
reject("duck-value", "t_descending", tweak(1, 0, 2));
reject("duck-value", "first_t_after_segment_start", tweak(0, 0, 0.5));
reject("duck-value", "first_t_before_segment_start", tweak(0, 0, -0.5));
reject("duck-value", "last_t_before_segment_end", tweak(5, 0, 3.75));
reject("duck-value", "last_t_after_segment_end", tweak(5, 0, 4.5));

// placement / reserved
reject("placement", "duck_on_video_segment", wire({
  video: [vseg(0, 4, { duck: duckOf(CANON) })], audio: bgmOnly({ duck: duckOf(CANON) }), requires: DUCK_REQ,
}));
reject("reserved", "reserved_kind_on_duck_audio_segment", bedFx({ duck: duckOf(CANON), kind: "video" }, DUCK_REQ));
// 追加: 1 か所だけ壊す派生
reject("duck-shape", "points_boolean", bedDuck({ points: true }));
reject("duck-shape", "duck_array_of_objects", bedDuck({ points: [{ t: 0, g: 1 }, { t: 4, g: 0.5 }] }));
reject("duck-shape", "duck_two_members_points_and_null", bedDuck({ points: CANON, extra: null }));
reject("duck-value", "g_all_one_two_points", bedDuck(duckOf([[0, 1], [4, 1]])));
reject("duck-value", "g_string_zero", tweak(3, 1, "0"));
reject("duck-value", "t_last_equals_first", bedDuck(duckOf([[0, 1], [0, 0.5]])));
reject("requires-mismatch", "requires_empty_with_duck", wire({ audio: bgmOnly({ duck: duckOf(CANON) }), requires: [] }));
reject("requires-mismatch", "duck_with_fade_requires", wire({ audio: bgmOnly({ duck: duckOf(CANON) }), requires: ["audio.fade"] }));

// ---------------------------------------------------------------------------------------------
// 数値ベクタ: depth
// ---------------------------------------------------------------------------------------------

const depth = [0, 1, 10, 25, 30, 50, 60, 75, 80, 90, 99, 100, 0.5, 12.5, 37, 45, 66.6, 99.9].map((amount) => ({
  amount, depth: depthOf(amount),
}));

// ---------------------------------------------------------------------------------------------
// gains(§4.5 の折れ線評価)
// ---------------------------------------------------------------------------------------------

const gains = [];
const addGains = (id, points, times) => {
  const ts = times.map(unzero);
  gains.push({ id, points, times: ts, gains: ts.map((t) => unzero(pointGain(points, t))) });
};
/** 範囲外・節点ちょうど・区間の中点を含む時刻列 */
function probeTimes(points) {
  const times = [points[0][0] - 1, points[0][0] - 1e-9];
  for (let i = 0; i < points.length; i++) {
    times.push(points[i][0]);
    if (i + 1 < points.length) {
      const [a, b] = [points[i][0], points[i + 1][0]];
      times.push((a + b) / 2, a + (b - a) / 4, a + ((b - a) * 3) / 4);
    }
  }
  times.push(points.at(-1)[0] + 1e-9, points.at(-1)[0] + 5);
  return times;
}
addGains("spec_canonical", CANON, [-1, 0, 1.25, 1.5, 2, 3.25, 3.5, 9]);
addGains("flat_half", [[0, 0.5], [4, 0.5]], probeTimes([[0, 0.5], [4, 0.5]]));
addGains("flat_one", [[0, 1], [4, 1]], probeTimes([[0, 1], [4, 1]]));
addGains("flat_zero", [[0, 0], [4, 0]], probeTimes([[0, 0], [4, 0]]));
addGains("rising", [[0, 0], [4, 1]], probeTimes([[0, 0], [4, 1]]));
addGains("falling", [[0, 1], [4, 0.2]], probeTimes([[0, 1], [4, 0.2]]));
addGains("rising_offset", [[10, 0.25], [12, 0.75]], probeTimes([[10, 0.25], [12, 0.75]]));
addGains("falling_three", [[1, 1], [2, 0.5], [3, 0.1]], probeTimes([[1, 1], [2, 0.5], [3, 0.1]]));
addGains("rise_hold_fall", [[0, 0.1], [1, 0.9], [2, 0.9], [3, 0.1]], probeTimes([[0, 0.1], [1, 0.9], [2, 0.9], [3, 0.1]]));
addGains("zero_gain_valley", [[0, 1], [1, 0], [3, 0], [4, 1]], probeTimes([[0, 1], [1, 0], [3, 0], [4, 1]]));
{
  const tiny = [[0, 1], [1, 1], [1.000000001, 0.2], [2, 0.2]];
  addGains("tiny_interval", tiny, [...probeTimes(tiny), 1.0000000005, 1.0000000001, 1.0000000009]);
  const tinyFlat = [[5, 1], [5.000000001, 0.5], [5.000000002, 0.25], [6, 0.25]];
  addGains("tiny_two_intervals", tinyFlat, [...probeTimes(tinyFlat), 5.0000000005, 5.0000000015]);
}
addGains("two_point_equal_g", [[2, 0.3], [3, 0.3]], probeTimes([[2, 0.3], [3, 0.3]]));
addGains("step_like", [[0, 1], [1, 1], [1.001, 0], [2, 0]], [...probeTimes([[0, 1], [1, 1], [1.001, 0], [2, 0]]), 1.0005]);
addGains("negative_times", [[-4, 0.5], [-2, 1]], probeTimes([[-4, 0.5], [-2, 1]]));
addGains("long_segment", [[0, 1], [300, 0.4], [600, 1]], [...probeTimes([[0, 1], [300, 0.4], [600, 1]]), 123.456, 456.789]);
for (const steps of STEPS) {
  const points = buildPoints([{ start: 1, end: 2 }], 50, 0, 4, steps);
  addGains(`built_k${steps}`, points, [...probeTimes(points), 1.04, 1.2, 2.1, 2.2]);
  const points2 = buildPoints([{ start: 1, end: 2 }, { start: 2.125, end: 3 }], 80, 0, 5, steps);
  addGains(`built_retrigger_k${steps}`, points2, [...probeTimes(points2), 2.05, 2.125, 2.2]);
}
for (let c = 0; c < 18; c++) {
  const n = 2 + Math.floor(random() * 11);
  const points = [];
  let t = round3(random() * 5);
  for (let i = 0; i < n; i++) {
    points.push([t, round3(random())]);
    t = round3(t + 0.001 + random() * 1.5);
  }
  if (points.every(([, g]) => g === 1)) points[0][1] = 0.5;
  addGains(`random_${c}`, points, [...probeTimes(points), round3(points[0][0] + random() * (points.at(-1)[0] - points[0][0]))]);
}
{
  const big = maxDuck(MAX_POINTS, MAX_END);
  const picks = [0, 1, 2, 100, 1000, 4095, 4096, 4097, 8189, 8190, 8191];
  const times = [-1, big[0][0], big.at(-1)[0], big.at(-1)[0] + 1];
  for (const i of picks) {
    times.push(big[i][0]);
    if (i + 1 < big.length) times.push((big[i][0] + big[i + 1][0]) / 2);
  }
  addGains("max_8192_points", big, times);
}

// ---------------------------------------------------------------------------------------------
// points(§4.4 の点列生成)
// ---------------------------------------------------------------------------------------------

const points = [];
const addPoints = (id, speech, amount, from, to, steps) =>
  points.push({ id, speech, amount, from, to, steps, points: buildPoints(speech, amount, from, to, steps) });
const R = (start, end) => ({ start, end });

// §4.7 の 5 例(必須)
addPoints("spec_k1", [R(1, 2)], 50, 0, 4, 1);
addPoints("spec_k8", [R(1, 2)], 50, 0, 4, 8);
addPoints("spec_window_hold", [R(1, 2)], 50, 1.2, 1.8, 8);
addPoints("spec_identity_after_release", [R(1, 2)], 50, 2.25, 4, 8);
addPoints("spec_identity_before", [R(1, 2)], 50, 0, 1, 8);
// 窓・恒等・縮退
addPoints("window_mid_attack_release", [R(1, 2)], 50, 1.045, 2.1, 8);
addPoints("window_far_after", [R(1, 2)], 50, 10, 12, 8);
addPoints("window_cuts_attack", [R(1, 2)], 50, 0.5, 1.04, 4);
addPoints("window_cuts_release", [R(1, 2)], 50, 2.1, 2.2, 8);
addPoints("window_inside_release_tail", [R(1, 2)], 50, 2.2, 3, 8);
addPoints("no_speech", [], 50, 0, 4, 8);
addPoints("amount_zero", [R(1, 2)], 0, 0, 4, 8);
addPoints("amount_negative_clamped", [R(1, 2)], -5, 0, 4, 8);
addPoints("to_equals_from", [R(1, 2)], 50, 2, 2, 8);
addPoints("to_before_from", [R(1, 2)], 50, 3, 2, 8);
addPoints("invalid_only_speech", [R(2, 1), R(1, 1)], 50, 0, 4, 8);
addPoints("single_amount_100", [R(1, 2)], 100, 0, 4, 8);
addPoints("single_amount_30", [R(1, 2)], 30, 0, 4, 8);
addPoints("single_amount_1", [R(1, 2)], 1, 0, 4, 4);
addPoints("amount_beyond_100", [R(1, 2)], 250, 0, 4, 2);
// 縮退した発話
addPoints("short_speech_ends_mid_attack", [R(1, 1.04)], 50, 0, 3, 8);
addPoints("short_speech_ends_mid_attack_k1", [R(1, 1.04)], 50, 0, 3, 1);
addPoints("speech_exactly_attack_long", [R(1, 1.08)], 50, 0, 3, 8);
addPoints("speech_exactly_attack_long_k4", [R(1, 1.08)], 50, 0, 3, 4);
addPoints("speech_tiny", [R(1, 1.0005)], 50, 0, 3, 8);
addPoints("retrigger_mid_release", [R(1, 2), R(2.125, 3)], 50, 0, 5, 8);
addPoints("retrigger_mid_release_k2", [R(1, 2), R(2.125, 3)], 50, 0, 5, 2);
addPoints("retrigger_immediately", [R(1, 2), R(2.0000001, 3)], 50, 0, 5, 8);
addPoints("retrigger_just_after_merge_gap", [R(1, 2), R(2.000000002, 3)], 50, 0, 5, 4);
addPoints("touching_merged", [R(1, 2), R(2, 3)], 50, 0, 5, 8);
addPoints("gap_just_over_1e-9_not_merged", [R(1, 2), R(2.000000001, 3)], 50, 0, 5, 8);
addPoints("gap_2_pow_minus_30_merged", [R(1, 2), R(2 + 2 ** -30, 3)], 50, 0, 5, 8);
addPoints("overlap_merged", [R(1, 2.5), R(2, 3)], 50, 0, 5, 4);
addPoints("unsorted_input", [R(4, 5), R(1, 2)], 50, 0, 7, 8);
addPoints("invalid_elements_dropped", [R(3, 2), R(1, 2), R(5, 5)], 50, 0, 4, 8);
addPoints("release_cut_by_next_span", [R(1, 1.5), R(1.6, 2.4)], 50, 0, 4, 8);
addPoints("gap_between_attack_and_release", [R(1, 2), R(2.1, 2.2), R(2.35, 3)], 50, 0, 4, 8);
addPoints("many_spans_k8", [R(0.5, 1), R(1.6, 2), R(2.4, 3.1), R(3.5, 3.6), R(4.5, 5)], 70, 0, 6, 8);
addPoints("many_spans_k4", [R(0.5, 1), R(1.6, 2), R(2.4, 3.1), R(3.5, 3.6), R(4.5, 5)], 70, 0, 6, 4);
addPoints("many_spans_k2", [R(0.5, 1), R(1.6, 2), R(2.4, 3.1), R(3.5, 3.6), R(4.5, 5)], 70, 0, 6, 2);
addPoints("many_spans_k1", [R(0.5, 1), R(1.6, 2), R(2.4, 3.1), R(3.5, 3.6), R(4.5, 5)], 70, 0, 6, 1);
addPoints("offset_segment", [R(3, 4)], 50, 2, 5, 8);
addPoints("speech_at_segment_start", [R(0, 1)], 50, 0, 3, 8);
addPoints("speech_covers_segment", [R(-1, 10)], 50, 0, 3, 8);
addPoints("speech_before_segment", [R(-3, -1)], 50, 0, 3, 8);
// ランダム(重なり・未ソート・不正要素を含む)
for (const steps of STEPS) {
  for (let c = 0; c < 12; c++) {
    const count = Math.floor(random() * 7);
    const speech = [];
    for (let i = 0; i < count; i++) {
      const start = round3(random() * 9);
      speech.push(R(start, round3(start + 0.005 + random() * 1.6)));
    }
    if (c % 5 === 4) speech.push(R(2, 1));
    for (let i = speech.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [speech[i], speech[j]] = [speech[j], speech[i]];
    }
    const amount = [10, 30, 50, 80, 100][Math.floor(random() * 5)];
    const from = round3(random() * 3);
    const to = round3(from + 0.5 + random() * 8);
    addPoints(`random_k${steps}_${c}`, speech, amount, from, to, steps);
  }
}

// ---------------------------------------------------------------------------------------------
// process(§4.6 のサンプル処理)
// ---------------------------------------------------------------------------------------------

const eqChoices = [
  { lowDb: -4, midDb: 4, highDb: 2 }, { lowDb: 6, midDb: 0, highDb: 0 }, { lowDb: 0, midDb: 0, highDb: -6 },
  { lowDb: 0, midDb: 5, highDb: -5 }, { lowDb: 12, midDb: -12, highDb: 12 },
];
const EFFECT_SETS = [
  ["duck", false, false, true], ["eq_duck", true, false, true], ["fade_duck", false, true, true], ["eq_fade_duck", true, true, true],
  ["eq_only", true, false, false], ["fade_only", false, true, false], ["plain", false, false, false],
];

function duckTemplate(kind, segStart, segEnd, tA, span) {
  switch (kind % 4) {
    case 0: return [[segStart, 1], [tA + 0.25 * span, 1], [tA + 0.5 * span, 0.3], [tA + 0.75 * span, 0.3], [tA + 0.9 * span, 1], [segEnd, 1]];
    case 1: return [[segStart, 0.5], [segEnd, 0.5]];
    case 2: return [[segStart, 1], [tA + 0.3 * span, 0], [tA + 0.6 * span, 0.8], [segEnd, 1]];
    default: return [[segStart, 1], [tA + 0.1 * span, 1], [segEnd, 0.2]];
  }
}

const processVectors = [];
{
  let n = 0;
  for (const format of ["f32", "s16"]) {
    for (const sampleRate of [44100, 48000]) {
      for (const channels of [1, 2]) {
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

          const total = frames * channels;
          const input = new Float32Array(total);
          if (format === "f32") {
            for (let i = 0; i < total; i++) {
              const frame = Math.floor(i / channels);
              input[i] = f32(0.35 * Math.sin((2 * Math.PI * (300 + 700 * (i % channels)) * frame) / sampleRate) + (random() * 2 - 1) * 0.15);
            }
            // 非有限の入力は EQ が 0 として扱う(1B §4.1)ので、EQ のある組だけに入れる
            if (hasEq && n % 2 === 0) {
              input[3] = NaN;
              input[10 % total] = Infinity;
              input[17 % total] = -Infinity;
            }
          } else {
            for (let i = 0; i < total; i++) input[i] = Math.round((random() * 2 - 1) * 20000);
          }

          const toFloat = (x) => (format === "s16" ? f32(x / 32768) : x);
          const output = new Array(total);
          for (let c = 0; c < channels; c++) {
            let channel = Float32Array.from({ length: frames }, (_, f) => toFloat(input[f * channels + c]));
            if (eq) channel = eqProcess(channel, sampleRate, eq);
            const done = applyGain(channel, sampleRate, segmentStart, firstFrame, duck, fade);
            for (let f = 0; f < frames; f++) output[f * channels + c] = format === "s16" ? pcm16(done[f]) : done[f];
          }
          processVectors.push({
            id: `proc_${format}_${sampleRate}_${channels}ch_${name}`, format, sampleRate, channels, segmentStart, firstFrame,
            eq, fade, duck,
            input: format === "f32" ? Array.from(input, encode) : Array.from(input),
            output: output.map(unzero),
          });
          n++;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// speech(§5.2 の発話検出)
// ---------------------------------------------------------------------------------------------

/** 各バケットの [i/n*duration, (i+1)/n*duration) が loud の区間に半分以上含まれるなら level、それ以外は floor */
function makePeaks(duration, count, loud, floor = 0) {
  const peaks = [];
  for (let i = 0; i < count; i++) {
    const mid = ((i + 0.5) / count) * duration;
    const hit = loud.find((l) => mid >= l.start && mid < l.end);
    peaks.push(hit ? hit.level : floor);
  }
  return peaks;
}
const speech = [];
const addSpeech = (id, waveform, source) => speech.push({ id, waveform, source, intervals: speechFromWaveform(source, waveform) });
const SRC = (o = {}) => ({ uri: "file:///voice.mp4", start: 0, end: 6, sourceIn: 0, sourceOut: 6, speed: 1, gain: 1, ...o });
const L = (start, end, level = 0.5) => ({ start, end, level });
const W50 = (loud, floor = 0) => ({ duration: 6, peaks: makePeaks(6, 120, loud, floor) });

addSpeech("basic_two_spans", W50([L(1, 2.5), L(4, 5)]), SRC());
addSpeech("silence_all_zero", W50([]), SRC());
addSpeech("silence_at_threshold", W50([], 0.06), SRC());
addSpeech("just_above_threshold", W50([L(1, 2.5, 0.0600001)]), SRC());
addSpeech("whole_range_loud", W50([L(0, 6, 0.8)]), SRC());
addSpeech("threshold_boundary_with_gain_2", W50([L(1, 2.5, 0.03)]), SRC({ gain: 2 }));
addSpeech("below_threshold_with_gain_half", W50([L(1, 2.5, 0.1)]), SRC({ gain: 0.5 }));
addSpeech("above_threshold_with_gain_half", W50([L(1, 2.5, 0.2)]), SRC({ gain: 0.5 }));
addSpeech("gain_2_lifts_quiet_peaks", W50([L(1, 2.5, 0.05), L(4, 5, 0.02)]), SRC({ gain: 2 }));
addSpeech("gain_2_saturates", W50([L(1, 2.5, 0.8)]), SRC({ gain: 2 }));
addSpeech("gain_1_5", W50([L(2, 3, 0.045)]), SRC({ gain: 1.5 }));
addSpeech("speed_2", { duration: 8, peaks: makePeaks(8, 160, [L(2, 4)]) }, SRC({ start: 10, end: 14, sourceIn: 1, sourceOut: 9, speed: 2 }));
addSpeech("speed_half", { duration: 6, peaks: makePeaks(6, 120, [L(1, 2)]) }, SRC({ start: 0, end: 8, sourceIn: 0, sourceOut: 4, speed: 0.5 }));
addSpeech("speed_1_trimmed", W50([L(0.5, 1.5), L(3, 4)]), SRC({ start: 5, end: 8, sourceIn: 1, sourceOut: 4 }));
addSpeech("trim_cuts_speech_start", W50([L(1, 3)]), SRC({ start: 0, end: 2, sourceIn: 2, sourceOut: 4 }));
addSpeech("trim_cuts_speech_end", W50([L(1, 3)]), SRC({ start: 0, end: 1.5, sourceIn: 0, sourceOut: 1.5 }));
addSpeech("trim_outside_speech", W50([L(1, 2)]), SRC({ start: 3, end: 5, sourceIn: 3, sourceOut: 5 }));
addSpeech("source_range_beyond_duration", W50([L(5, 6)]), SRC({ start: 0, end: 10, sourceIn: 0, sourceOut: 10 }));
addSpeech("offset_start", W50([L(1, 2)]), SRC({ start: 7, end: 13, sourceIn: 0, sourceOut: 6 }));
{
  const fine = (loud, gaps = 0) => ({ duration: 6, peaks: makePeaks(6, 600, loud, gaps) });
  addSpeech("min_length_exactly_0_12", fine([L(1, 1.12)]), SRC());
  addSpeech("min_length_just_short_0_11", fine([L(1, 1.11)]), SRC());
  addSpeech("min_length_0_13", fine([L(1, 1.13)]), SRC());
  addSpeech("merge_gap_exactly_0_15", fine([L(1, 1.5), L(1.65, 2)]), SRC());
  addSpeech("merge_gap_0_16_not_merged", fine([L(1, 1.5), L(1.66, 2)]), SRC());
  addSpeech("merge_gap_0_14", fine([L(1, 1.5), L(1.64, 2)]), SRC());
  addSpeech("short_burst_merged_into_neighbor", fine([L(1, 1.5), L(1.6, 1.62), L(1.7, 2)]), SRC());
  addSpeech("short_burst_alone_dropped", fine([L(1, 1.05)]), SRC());
}
{
  // 粗いバケット(尺 600 秒・8192 点 ≈ 73 ms)
  const coarse = (loud) => ({ duration: 600, peaks: makePeaks(600, 8192, loud) });
  addSpeech("coarse_600s_basic", coarse([L(100, 130), L(300, 301)]), SRC({ start: 0, end: 600, sourceIn: 0, sourceOut: 600 }));
  addSpeech("coarse_600s_trimmed", coarse([L(100, 130), L(300, 330)]), SRC({ start: 20, end: 220, sourceIn: 90, sourceOut: 290 }));
  addSpeech("coarse_600s_speed_2", coarse([L(100, 130)]), SRC({ start: 0, end: 100, sourceIn: 50, sourceOut: 250, speed: 2 }));
  addSpeech("coarse_409_6s", { duration: 409.6, peaks: makePeaks(409.6, 8192, [L(10, 20)]) }, SRC({ start: 0, end: 409.6, sourceIn: 0, sourceOut: 409.6 }));
}
{
  const noisy = [];
  for (let i = 0; i < 240; i++) noisy.push(round3(random() * 0.12));
  addSpeech("noise_around_threshold", { duration: 12, peaks: noisy }, SRC({ start: 0, end: 12, sourceIn: 0, sourceOut: 12 }));
  const burst = [];
  for (let i = 0; i < 240; i++) burst.push(i % 40 < 14 ? round3(0.3 + random() * 0.6) : round3(random() * 0.05));
  addSpeech("periodic_bursts", { duration: 12, peaks: burst }, SRC({ start: 0, end: 12, sourceIn: 0, sourceOut: 12 }));
  addSpeech("periodic_bursts_gain_half", { duration: 12, peaks: burst }, SRC({ start: 0, end: 12, sourceIn: 0, sourceOut: 12, gain: 0.5 }));
  addSpeech("periodic_bursts_speed_2", { duration: 12, peaks: burst }, SRC({ start: 4, end: 10, sourceIn: 0, sourceOut: 12, speed: 2 }));
}

// ---------------------------------------------------------------------------------------------
// 自己検査(§12.1)
// ---------------------------------------------------------------------------------------------

const ids = [...valid, ...v1Ignored, ...invalid].map(({ id }) => id);
assert.equal(new Set(ids).size, ids.length, "plan id の重複なし");

function assertDuckWire(duck, segment, where) {
  assert(duck && typeof duck === "object" && !Array.isArray(duck), `${where} duck is an object`);
  assert.deepEqual(Object.keys(duck), ["points"], `${where} duck members`);
  const pts = duck.points;
  assert(Array.isArray(pts) && pts.length >= 2 && pts.length <= MAX_POINTS, `${where} point count ${pts?.length}`);
  for (const p of pts) {
    assert(Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === "number" && Number.isFinite(v)), `${where} point shape`);
    assert(p[1] >= 0 && p[1] <= 1, `${where} g in [0,1]`);
  }
  assert(pts[0][0] === segment.start, `${where} first t`); // -0 === 0
  assert(pts.at(-1)[0] === segment.end, `${where} last t`);
  for (let i = 0; i + 1 < pts.length; i++) assert(pts[i][0] < pts[i + 1][0], `${where} ascending at ${i}`);
  assert(!pts.every(([, g]) => g === 1), `${where} not all one`);
}

for (const entry of valid) {
  const body = JSON.parse(entry.plan);
  assert.deepEqual(body.requires, derive(body.videoLayers[0].segments, body.audioLayers), `${entry.id} requires`);
  assert.equal(body.version, 2, entry.id);
  body.audioLayers.forEach((l, li) => l.segments.forEach((s, si) => {
    assert.deepEqual(entry.effects[li][si], JSON.parse(JSON.stringify({ duck: s.duck ?? null })), `${entry.id} effects`);
    if (s.duck !== undefined) assertDuckWire(s.duck, s, `${entry.id} L${li}S${si}`);
  }));
  assert(!body.videoLayers.some((l) => l.segments.some((s) => "duck" in s)), `${entry.id} no duck on video`);
}
{
  const canonical = JSON.parse(valid.find((v) => v.id === "canonical_duck").plan).audioLayers[1].segments[0];
  assert.equal(
    JSON.stringify(canonical),
    '{"uri":"file:///bed.m4a","start":0,"end":4,"sourceIn":0,"sourceOut":4,"speed":1,"gain":1,"preservePitch":true,"duck":{"points":[[0,1],[1,1],[1.5,0.25],[3,0.25],[3.5,1],[4,1]]}}',
  );
  assert.equal(JSON.parse(valid.find((v) => v.id === "duck_max_points").plan).audioLayers[1].segments[0].duck.points.length, MAX_POINTS);
}

for (const row of points) {
  if (row.points === null) continue;
  const pts = row.points;
  assert(pts.length >= 2 && pts.length <= MAX_POINTS, `${row.id} count`);
  assert.equal(pts[0][0], row.from, `${row.id} first t`);
  assert.equal(pts.at(-1)[0], row.to, `${row.id} last t`);
  for (let i = 0; i + 1 < pts.length; i++) assert(pts[i][0] < pts[i + 1][0], `${row.id} ascending at ${i}`);
  const floor = 1 - depthOf(normalizeAmount(row.amount));
  for (const [, g] of pts) assert(g >= floor - 1e-12 && g <= 1, `${row.id} g range`);
  assert(!pts.every(([, g]) => g === 1), `${row.id} not identity`);
  if (row.steps === 8) {
    let worst = 0;
    for (let s = 0; s <= 2000; s++) {
      const t = row.from + ((row.to - row.from) * s) / 2000;
      worst = Math.max(worst, Math.abs(pointGain(pts, t) - gainAt(row.speech, row.amount, t)));
    }
    assert(worst <= 0.012, `${row.id} K=8 error ${worst}`);
  }
}
for (const row of gains) {
  assert(row.times.length >= 8, `${row.id} needs >= 8 times`);
  assert(row.gains.every((g) => g >= 0 && g <= 1), `${row.id} gains in [0,1]`);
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
  assert.equal(row.input.length % row.channels, 0, row.id);
}
for (const row of speech) {
  for (const r of row.intervals) assert(r.end > r.start && r.start >= row.source.start && r.end <= row.source.end, `${row.id} interval within source`);
  for (let i = 0; i + 1 < row.intervals.length; i++) assert(row.intervals[i].end < row.intervals[i + 1].start, `${row.id} sorted`);
}

const file = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-audio-duck-spec.md sections 3 to 5 and 12, generated by scripts/gen-audio-duck-vectors.mjs (node built-ins only, never lib/)",
  nonFiniteEncoding: "process[].input (format f32) writes NaN / Infinity / -Infinity as the strings \"NaN\" / \"Infinity\" / \"-Infinity\" because JSON has no such numbers; every other number is a plain JSON number. Non-finite inputs appear only in entries that have eq (the EQ treats them as 0, 1B spec 4.1), so every output is finite.",
  processSemantics: "Per channel (interleaved input, frame-major): x = input (s16: binary32(int / 32768)); if eq: x = eqProcess(x) from the zero state over the whole vector; then for frame n, t = segmentStart + (firstFrame + n) / sampleRate; g = fade && duck ? fadeGain(fade, t) * duckPointGain(duck.points, t) : fade ? fadeGain : duck ? duckPointGain : none; y = g none ? x : binary32(float64(x) * g); output = f32 ? y : pcm16(y). Time depends on firstFrame, the EQ state does not.",
  supportedFeatures, capabilities,
  maxPoints: MAX_POINTS, attackSec: ATTACK, releaseSec: RELEASE, steps: STEPS,
  plans: { valid, v1Ignored, invalid },
  gains, process: processVectors, depth, points, speech,
};

// 負のゼロが無いこと(プラン文字列の中身は対象外)
(function noNegativeZero(value, where) {
  if (typeof value === "number") assert(!Object.is(value, -0), `negative zero at ${where}`);
  else if (Array.isArray(value)) value.forEach((v, i) => noNegativeZero(v, `${where}[${i}]`));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) noNegativeZero(v, `${where}.${k}`);
})(file, "$");

assert(valid.length >= 14 && invalid.length >= 50 && v1Ignored.length >= 4, "plan counts");
assert(gains.length >= 40, `gains has ${gains.length}`);
assert(processVectors.length >= 48, `process has ${processVectors.length}`);
assert(processVectors.filter((p) => p.fade === null).length >= 24, "process without fade >= 24");
assert(processVectors.filter((p) => p.format === "s16").length >= 12, "process s16 >= 12");
assert(depth.length >= 12, "depth");
assert(points.length >= 60, `points has ${points.length}`);
assert(speech.length >= 30, `speech has ${speech.length}`);
const groups = new Set(invalid.map((r) => r.group));
for (const g of ["unknown-feature", "version", "requires-mismatch", "duck-shape", "duck-value", "placement", "reserved"]) {
  assert(groups.has(g), `invalid group ${g}`);
}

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
    valid: valid.length, v1Ignored: v1Ignored.length, invalid: invalid.length, gains: gains.length, process: processVectors.length,
    depth: depth.length, points: points.length, speech: speech.length,
  }));
}
