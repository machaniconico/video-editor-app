#!/usr/bin/env node
// Shared test vectors for the reverse export (renderReverse). SPEC .omc/plans/render-plan-v2-reverse-spec.md
// sections 4, 6 and 10. Read by TS (RV-B-49..51), Swift (ReverseMathTests) and Kotlin (ReverseMathTest).
//
//   node scripts/gen-reverse-vectors.mjs                 write the default output file
//   node scripts/gen-reverse-vectors.mjs --out <file>    write somewhere else
//   node scripts/gen-reverse-vectors.mjs --check         regenerate in memory, compare with the existing file, exit 1 on a difference
//
// Independent implementation: node built-ins only, never imports lib/. Every integer is computed with BigInt.
// The output is deterministic (fixed seed PRNG, no clock, no environment).
//
// File layout (SPEC 10.2):
//   capabilities, reverseVersion, limits
//   windows.valid      {id, inUs, outUs}
//   windows.invalid    {id, inUs, outUs, expect: "E_PLAN_INVALID"}
//   frameMaps.valid    {id, ptsUs, inUs, outUs, frames: [[sourcePtsUs, ptsUs, durationUs], ...]}
//   frameMaps.invalid  {id, ptsUs, inUs, outUs, expect: "E_INPUT_UNREADABLE"}
//   audio              {id, inUs, outUs, sampleRate, first, count}
//   sources            {id, width, height, allowed}
//   bitrates           {id, width, height, bitrate}
//   bytes              {id, inUs, outUs, width, height, bytes}
//   outputs            {id, frames, writtenPtsUs, matches}
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = path.join(ROOT, "modules/native-export/test-vectors/reverse-v2.json");

const args = process.argv.slice(2);
let outPath = DEFAULT_OUT;
let checkOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) outPath = path.resolve(args[++i]);
  else if (args[i] === "--check") checkOnly = true;
  else {
    console.error("usage: gen-reverse-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

function defect(message) {
  console.error(`generator defect: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------------------------------
// Reference math (SPEC 4.3, 4.6, 4.10, 6.5), written from the SPEC text. Integers are BigInt.
// ---------------------------------------------------------------------------------------------------------------------

const MAX_WINDOW_US = 60_000_000n;
const MAX_SOURCE_US = 86_400_000_000n;
const MAX_LONG_EDGE = 1920n;
const MAX_SHORT_EDGE = 1080n;
const PTS_TOLERANCE_US = 1_000n;

const min = (a, b) => (a < b ? a : b);
const max = (a, b) => (a > b ? a : b);
const abs = (a) => (a < 0n ? -a : a);

/** SPEC 6.5. `inUs` and `outUs` are JS numbers (Double on the native side). */
function windowValid(inUs, outUs) {
  if (!Number.isFinite(inUs) || !Number.isFinite(outUs)) return false;
  if (!Number.isInteger(inUs) || !Number.isInteger(outUs)) return false;
  const a = BigInt(inUs);
  const b = BigInt(outUs);
  return a >= 0n && a < b && b <= MAX_SOURCE_US && b - a <= MAX_WINDOW_US;
}

/** SPEC 4.3. Returns [[sourcePtsUs, ptsUs, durationUs], ...] (BigInt) or throws an Error("E_INPUT_UNREADABLE"). */
function frameMap(ptsUs, inUs, outUs) {
  const sorted = [...ptsUs].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1]) throw new Error("E_INPUT_UNREADABLE");
  }
  const targets = [];
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i];
    const end = i + 1 < sorted.length ? sorted[i + 1] : null; // null = +infinity
    if (p < outUs && (end === null || end > inUs)) targets.push({ i, p, end });
  }
  if (targets.length === 0) throw new Error("E_INPUT_UNREADABLE");
  const m = targets[0].i;
  const frames = [];
  for (let k = targets.length - 1; k >= 0; k--) {
    const { i, p, end } = targets[k];
    const shown = end === null ? outUs : min(end, outUs);
    frames.push([p, outUs - shown, shown - (i === m ? inUs : p)]);
  }
  return frames;
}

/** SPEC 4.6 */
function audioFrames(inUs, outUs, sampleRate) {
  const sr = BigInt(sampleRate);
  const first = (inUs * sr + 500_000n) / 1_000_000n;
  const last = (outUs * sr + 500_000n) / 1_000_000n;
  return [first, last - first];
}

/** SPEC 4.10 */
function sourceAllowed(w, h) {
  return w > 0n && h > 0n && max(w, h) <= MAX_LONG_EDGE && min(w, h) <= MAX_SHORT_EDGE;
}
function videoBitrate(w, h) {
  return min(max(w * h * 20n, 4_000_000n), 48_000_000n);
}
function requiredBytes(inUs, outUs, w, h) {
  const num = (outUs - inUs) * videoBitrate(w, h);
  return 33_554_432n + (num + 3_999_999n) / 4_000_000n; // ceil for a non negative numerator
}
function outputMatches(frames, written) {
  if (frames.length !== written.length) return false;
  for (let k = 0; k < frames.length; k++) {
    if (abs(written[k] - frames[k][1]) > PTS_TOLERANCE_US) return false;
    if (k > 0 && !(written[k] > written[k - 1])) return false;
  }
  return true;
}

/** Fixed seed PRNG (mulberry32). */
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** CFR 30 fps presentation times, p_i = round(i * 1e6 / 30). Half up on an exact rational. */
const cfr = (count, perSecond = 30n, first = 0n) => {
  const list = [];
  for (let i = first; i < first + BigInt(count); i++) list.push((i * 1_000_000n * 2n + perSecond) / (perSecond * 2n));
  return list;
};
const cfr30 = (count, first = 0n) => cfr(count, 30n, first);

// ---------------------------------------------------------------------------------------------------------------------
// The literal numbers of the SPEC (4.9) guard the formulas above
// ---------------------------------------------------------------------------------------------------------------------

const asNumbers = (frames) => frames.map((f) => f.map(Number));
function anchor(label, got, want) {
  if (JSON.stringify(got) !== JSON.stringify(want)) defect(`${label} = ${JSON.stringify(got)}, SPEC says ${JSON.stringify(want)}`);
}

const us = (x) => Math.round(x * 1_000_000);
anchor("us(0.5166)", us(0.5166), 516600);
anchor("us(2.4833)", us(2.4833), 2483300);
anchor("us(1.0000002)", us(1.0000002), 1000000);
anchor("us(1.0000006)", us(1.0000006), 1000001);

{
  const frames = frameMap(cfr30(90), 0n, 3_000_000n);
  anchor("cfr_full count", frames.length, 90);
  anchor("cfr_full head", asNumbers(frames.slice(0, 2)), [[2966667, 0, 33333], [2933333, 33333, 33334]]);
  anchor("cfr_full tail", asNumbers(frames.slice(-1)), [[0, 2966667, 33333]]);
}
{
  const frames = frameMap(cfr30(90), 516_600n, 2_483_300n);
  anchor("cfr_trim count", frames.length, 60);
  anchor("cfr_trim head", asNumbers(frames.slice(0, 3)), [[2466667, 0, 16633], [2433333, 16633, 33334], [2400000, 49967, 33333]]);
  anchor("cfr_trim tail", asNumbers(frames.slice(-2)), [[533333, 1916633, 33334], [500000, 1949967, 16733]]);
  anchor("cfr_trim sum", Number(frames.reduce((s, f) => s + f[2], 0n)), 1966700);
}
anchor(
  "sparse_window",
  asNumbers(frameMap(Array.from({ length: 15 }, (_, j) => BigInt(200_000 * j)), 50_000n, 850_000n)),
  [[800000, 0, 50000], [600000, 50000, 200000], [400000, 250000, 200000], [200000, 450000, 200000], [0, 650000, 150000]],
);
{
  const frames = frameMap(cfr30(30), 0n, 3_000_000n);
  anchor("eof_hold", [frames.length, ...asNumbers([frames[0], frames[1], frames[29]]).flat()], [30, 966667, 0, 2033333, 933333, 2033333, 33334, 0, 2966667, 33333]);
}
{
  const frames = frameMap(cfr30(15, 15n), 0n, 1_000_000n);
  anchor("late_track_start", [frames.length, ...asNumbers([frames[0], frames[14]]).flat()], [15, 966667, 0, 33333, 500000, 466667, 533333]);
}
{
  const frames = frameMap(cfr30(90), 500_000n, 1_000_000n);
  anchor("boundary_exact", [frames.length, ...asNumbers([frames[14]]).flat()], [15, 500000, 466667, 33333]);
}
anchor("inside_one_frame", asNumbers(frameMap(cfr30(90), 10_000n, 20_000n)), [[0, 0, 10000]]);
anchor("one_microsecond", asNumbers(frameMap(cfr30(90), 1_000_000n, 1_000_001n)), [[1000000, 0, 1]]);
anchor("after_last_frame", asNumbers(frameMap(cfr30(30), 2_000_000n, 2_500_000n)), [[966667, 0, 500000]]);
anchor(
  "negative_pts",
  asNumbers(frameMap([-66667n, -33333n, 0n, 33333n, 66667n, 100000n], 0n, 100_000n)),
  [[66667, 0, 33333], [33333, 33333, 33334], [0, 66667, 33333]],
);
{
  const frames = frameMap(cfr30(1801), 0n, 60_000_000n);
  anchor("max_window_frames", [frames.length, ...asNumbers([frames[0], frames[1799]]).flat()], [1800, 59966667, 0, 33333, 0, 59966667, 33333]);
}
for (const [inUs, outUs, sr, first, count] of [
  [0n, 3_000_000n, 48000, 0n, 144000n],
  [516_600n, 2_483_300n, 48000, 24797n, 94401n],
  [516_600n, 2_483_300n, 44100, 22782n, 86732n],
  [0n, 10n, 48000, 0n, 0n],
  [0n, 11n, 48000, 0n, 1n],
  [0n, 60_000_000n, 48000, 0n, 2_880_000n],
  [86_340_000_000n, 86_400_000_000n, 192000, 16_577_280_000n, 11_520_000n],
]) {
  anchor(`audio(${inUs}, ${outUs}, ${sr})`, audioFrames(inUs, outUs, sr).map(String), [first, count].map(String));
}
for (const [w, h, want] of [[1920n, 1080n, 41_472_000n], [1280n, 720n, 18_432_000n], [640n, 360n, 4_608_000n], [320n, 180n, 4_000_000n]]) {
  anchor(`videoBitrate(${w}, ${h})`, String(videoBitrate(w, h)), String(want));
}
for (const [inUs, outUs, w, h, want] of [
  [0n, 3_000_000n, 1280n, 720n, 47_378_432n],
  [0n, 60_000_000n, 1920n, 1080n, 655_634_432n],
  [516_600n, 2_483_300n, 1280n, 720n, 42_616_986n],
  [0n, 1n, 320n, 180n, 33_554_433n],
]) {
  anchor(`requiredBytes([${inUs}, ${outUs}), ${w}x${h})`, String(requiredBytes(inUs, outUs, w, h)), String(want));
}

// ---------------------------------------------------------------------------------------------------------------------
// windows (SPEC 6.5, 10.3)
// ---------------------------------------------------------------------------------------------------------------------

const windowsValid = [
  { id: "min_window", inUs: 0, outUs: 1 },
  { id: "max_window", inUs: 0, outUs: 60_000_000 },
  { id: "end_of_day", inUs: 86_340_000_000, outUs: 86_400_000_000 },
  { id: "trim_example", inUs: 516_600, outUs: 2_483_300 },
  { id: "second_two", inUs: 1_000_000, outUs: 2_000_000 },
  { id: "late_micro", inUs: 86_399_999_999, outUs: 86_400_000_000 },
];
const windowsInvalid = [
  { id: "equal", inUs: 5, outUs: 5 },
  { id: "inverted", inUs: 6, outUs: 5 },
  { id: "negative_in", inUs: -1, outUs: 5 },
  { id: "fractional_in", inUs: 0.5, outUs: 5 },
  { id: "fractional_out", inUs: 0, outUs: 1_000_000.5 },
  { id: "window_over_limit", inUs: 0, outUs: 60_000_001 },
  { id: "out_over_day", inUs: 86_399_999_999, outUs: 86_400_000_001 },
  { id: "zero_zero", inUs: 0, outUs: 0 },
  { id: "negative_both", inUs: -5, outUs: -3 },
].map((entry) => ({ ...entry, expect: "E_PLAN_INVALID" }));

// ---------------------------------------------------------------------------------------------------------------------
// frameMaps (SPEC 4.3, 10.3)
// ---------------------------------------------------------------------------------------------------------------------

/** I B B P display order -> decode order: I P B B per group (SPEC 10.3 decode_order). */
function decodeOrder(list) {
  const out = [list[0]];
  let i = 0;
  while (i + 3 < list.length) {
    out.push(list[i + 3], list[i + 1], list[i + 2]);
    i += 3;
  }
  for (let j = i + 1; j < list.length; j++) if (!out.includes(list[j])) out.push(list[j]);
  return out;
}

const frameCases = []; // {id, pts: BigInt[], inUs: BigInt, outUs: BigInt}
const addFrameCase = (id, pts, inUs, outUs) => frameCases.push({ id, pts, inUs: BigInt(inUs), outUs: BigInt(outUs) });

addFrameCase("cfr_full", cfr30(90), 0, 3_000_000);
addFrameCase("cfr_trim", cfr30(90), 516_600, 2_483_300);
addFrameCase("sparse_window", Array.from({ length: 15 }, (_, j) => BigInt(200_000 * j)), 50_000, 850_000);
addFrameCase("eof_hold", cfr30(30), 0, 3_000_000);
{
  const order = decodeOrder(cfr30(90));
  if (order.length !== 90 || new Set(order).size !== 90) defect("decode_order is not a permutation of the 90 frames");
  if (order.every((p, k) => p === cfr30(90)[k])) defect("decode_order must differ from the presentation order");
  addFrameCase("decode_order", order, 516_600, 2_483_300);
}
addFrameCase("late_track_start", cfr30(15, 15n), 0, 1_000_000);
addFrameCase("boundary_exact", cfr30(90), 500_000, 1_000_000);
addFrameCase("inside_one_frame", cfr30(90), 10_000, 20_000);
addFrameCase("one_microsecond", cfr30(90), 1_000_000, 1_000_001);
addFrameCase("after_last_frame", cfr30(30), 2_000_000, 2_500_000);
addFrameCase("negative_pts", [-66667n, -33333n, 0n, 33333n, 66667n, 100000n], 0, 100_000);
addFrameCase("superset_invariance", cfr30(90), 516_600, 2_483_300);
addFrameCase("superset_invariance_subset", cfr30(60, 15n), 516_600, 2_483_300);
addFrameCase("fps240", cfr(241, 240n), 0, 1_000_000);
addFrameCase("max_window_frames", cfr30(1801), 0, 60_000_000);

// vfr_random_NN: irregular presentation times from a fixed seed, 50 to 200 frames each, 32 cases.
const VFR_COUNT = 32;
for (let k = 1; k <= VFR_COUNT; k++) {
  const rng = prng(0x5eed0000 + k);
  const int = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1)); // inclusive
  let accepted = null;
  for (let attempt = 0; attempt < 200 && !accepted; attempt++) {
    const count = int(50, 200);
    let t = [0, int(1, 400_000), -int(1, 200_000)][int(0, 2)];
    const pts = [];
    for (let i = 0; i < count; i++) {
      pts.push(BigInt(t));
      // mostly short steps, now and then a long gap (a held frame in a variable frame rate recording)
      t += rng() < 0.12 ? int(150_000, 1_500_000) : int(1_000, 90_000);
    }
    const lo = Number(pts[0]);
    const hi = Number(pts[pts.length - 1]);
    const inUs = Math.max(0, int(lo - 50_000, hi));
    const length = int(1, Math.min(60_000_000, Math.max(1, hi - inUs + 300_000)));
    const outUs = inUs + length;
    try {
      frameMap(pts, BigInt(inUs), BigInt(outUs));
    } catch {
      continue;
    }
    let ordered = pts;
    if (k % 2 === 1) {
      ordered = [...pts];
      for (let i = ordered.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [ordered[i], ordered[j]] = [ordered[j], ordered[i]];
      }
    }
    accepted = { pts: ordered, inUs, outUs };
  }
  if (!accepted) defect(`vfr_random_${k}: no acceptable random case in 200 attempts`);
  addFrameCase(`vfr_random_${String(k).padStart(2, "0")}`, accepted.pts, accepted.inUs, accepted.outUs);
}

const frameMapsValid = frameCases.map((c) => ({
  id: c.id,
  ptsUs: c.pts,
  inUs: c.inUs,
  outUs: c.outUs,
  frames: frameMap(c.pts, c.inUs, c.outUs),
}));

const frameMapsInvalid = [
  { id: "empty_list", ptsUs: [], inUs: 0n, outUs: 1_000_000n },
  { id: "all_at_or_after_out", ptsUs: [1_000_000n, 1_033_333n], inUs: 0n, outUs: 1_000_000n },
  { id: "duplicate_pts", ptsUs: [0n, 33333n, 33333n, 66667n], inUs: 0n, outUs: 1_000_000n },
  { id: "duplicate_outside_window", ptsUs: [0n, 33333n, 66667n, 2_000_000n, 2_000_000n], inUs: 0n, outUs: 100_000n },
].map((entry) => ({ ...entry, expect: "E_INPUT_UNREADABLE" }));

// ---------------------------------------------------------------------------------------------------------------------
// audio, sources, bitrates, bytes, outputs
// ---------------------------------------------------------------------------------------------------------------------

const audioCases = [
  ["spec_3s_48k", 0n, 3_000_000n, 48000],
  ["spec_trim_48k", 516_600n, 2_483_300n, 48000],
  ["spec_trim_44k", 516_600n, 2_483_300n, 44100],
  ["spec_10us_48k", 0n, 10n, 48000],
  ["spec_11us_48k", 0n, 11n, 48000],
  ["spec_60s_48k", 0n, 60_000_000n, 48000],
  ["end_of_day_192k", 86_340_000_000n, 86_400_000_000n, 192000],
];
for (const sampleRate of [8000, 44100, 48000, 96000, 192000]) {
  for (const [name, inUs, outUs] of [
    ["one_second", 0n, 1_000_000n],
    ["odd_window", 123_457n, 987_654n],
    ["one_us", 1n, 2n],
    ["half_sample", 500_000n + 1n, 1_500_001n],
    ["mid_day", 40_000_000_000n, 40_030_000_000n],
  ]) {
    audioCases.push([`${name}_${sampleRate}`, inUs, outUs, sampleRate]);
  }
}
const audio = audioCases.map(([id, inUs, outUs, sampleRate]) => {
  const [first, count] = audioFrames(inUs, outUs, sampleRate);
  return { id, inUs, outUs, sampleRate, first, count };
});

const sources = [
  ["1920x1080", 1920n, 1080n],
  ["1080x1920", 1080n, 1920n],
  ["1280x720", 1280n, 720n],
  ["1920x1088", 1920n, 1088n],
  ["1921x1080", 1921n, 1080n],
  ["2560x1440", 2560n, 1440n],
  ["3840x2160", 3840n, 2160n],
  ["0x1080", 0n, 1080n],
  ["1920x0", 1920n, 0n],
  ["minus1xminus1", -1n, -1n],
  ["1x1", 1n, 1n],
  ["1088x1920", 1088n, 1920n],
  ["1920x1081", 1920n, 1081n],
].map(([id, width, height]) => ({ id, width, height, allowed: sourceAllowed(width, height) }));

const bitrates = [
  ["1920x1080", 1920n, 1080n],
  ["1280x720", 1280n, 720n],
  ["640x360", 640n, 360n],
  ["320x180", 320n, 180n],
  ["1x1_floor", 1n, 1n],
  ["1000x200_exact_floor", 1000n, 200n],
  ["1920x1088", 1920n, 1088n],
  ["2400x1000_exact_ceiling", 2400n, 1000n],
  ["3840x2160_clamped", 3840n, 2160n],
  ["2560x1440_clamped", 2560n, 1440n],
  ["1080x1920", 1080n, 1920n],
].map(([id, width, height]) => ({ id, width, height, bitrate: videoBitrate(width, height) }));

const bytes = [
  ["spec_3s_720p", 0n, 3_000_000n, 1280n, 720n],
  ["spec_60s_1080p", 0n, 60_000_000n, 1920n, 1080n],
  ["spec_trim_720p", 516_600n, 2_483_300n, 1280n, 720n],
  ["spec_1us_180p", 0n, 1n, 320n, 180n],
  ["one_us_2160p_clamped", 0n, 1n, 3840n, 2160n],
  ["one_second_1x1", 0n, 1_000_000n, 1n, 1n],
  ["three_us_720p_rounds_up", 0n, 3n, 1280n, 720n],
  ["odd_window_360p", 123_457n, 987_654n, 640n, 360n],
  ["end_of_day_1080p", 86_340_000_000n, 86_400_000_000n, 1920n, 1080n],
  ["two_and_half_s_2400x1000", 0n, 2_500_000n, 2400n, 1000n],
].map(([id, inUs, outUs, width, height]) => ({ id, inUs, outUs, width, height, bytes: requiredBytes(inUs, outUs, width, height) }));

const OUT_FRAMES = [
  [2_966_667n, 0n, 33_333n],
  [2_933_333n, 33_333n, 33_334n],
  [2_900_000n, 66_667n, 33_333n],
];
const TICK_FRAMES = [[3n, 0n, 1n], [2n, 1n, 1n], [1n, 2n, 1n]];
const outputs = [
  ["exact", OUT_FRAMES, [0n, 33_333n, 66_667n]],
  ["all_plus_1000", OUT_FRAMES, [1000n, 34_333n, 67_667n]],
  ["all_minus_1000", OUT_FRAMES, [-1000n, 32_333n, 65_667n]],
  ["alternating_1000", OUT_FRAMES, [1000n, 32_333n, 67_667n]],
  ["one_off_by_1001", OUT_FRAMES, [0n, 34_334n, 66_667n]],
  ["one_off_by_minus_1001", OUT_FRAMES, [0n, 33_333n, 65_666n]],
  ["one_more_sample", OUT_FRAMES, [0n, 33_333n, 66_667n, 100_000n]],
  ["one_fewer_sample", OUT_FRAMES, [0n, 33_333n]],
  ["no_samples_for_frames", OUT_FRAMES, []],
  ["equal_pts", TICK_FRAMES, [0n, 1n, 1n]],
  ["decreasing_pts_within_tolerance", TICK_FRAMES, [0n, 1n, 0n]],
  ["single_exact", [OUT_FRAMES[0]], [0n]],
  ["both_empty", [], []],
].map(([id, frames, writtenPtsUs]) => ({ id, frames, writtenPtsUs, matches: outputMatches(frames, writtenPtsUs) }));

// ---------------------------------------------------------------------------------------------------------------------
// Self checks (SPEC 10.1)
// ---------------------------------------------------------------------------------------------------------------------

function requireIds(list, ids, label) {
  const have = new Set(list.map((e) => e.id));
  for (const id of ids) if (!have.has(id)) defect(`${label} is missing the required id ${id}`);
}
function uniqueIds(list, label) {
  const seen = new Set();
  for (const e of list) {
    if (seen.has(e.id)) defect(`${label}: duplicate id ${e.id}`);
    seen.add(e.id);
  }
}
function atLeast(count, want, label) {
  if (count < want) defect(`${label}: ${count} entries, SPEC wants at least ${want}`);
}

for (const [label, list] of [
  ["windows.valid", windowsValid], ["windows.invalid", windowsInvalid], ["frameMaps.valid", frameMapsValid],
  ["frameMaps.invalid", frameMapsInvalid], ["audio", audio], ["sources", sources], ["bitrates", bitrates],
  ["bytes", bytes], ["outputs", outputs],
]) {
  uniqueIds(list, label);
}

requireIds(windowsValid, ["min_window", "max_window", "end_of_day", "trim_example"], "windows.valid");
requireIds(
  windowsInvalid,
  ["equal", "inverted", "negative_in", "fractional_in", "fractional_out", "window_over_limit", "out_over_day"],
  "windows.invalid",
);
for (const w of windowsValid) if (!windowValid(w.inUs, w.outUs)) defect(`windows.valid ${w.id} is rejected by the reference`);
for (const w of windowsInvalid) if (windowValid(w.inUs, w.outUs)) defect(`windows.invalid ${w.id} is accepted by the reference`);

requireIds(
  frameMapsValid,
  [
    "cfr_full", "cfr_trim", "sparse_window", "eof_hold", "decode_order", "late_track_start", "boundary_exact", "inside_one_frame",
    "one_microsecond", "after_last_frame", "negative_pts", "superset_invariance", "superset_invariance_subset", "fps240",
    "max_window_frames",
  ],
  "frameMaps.valid",
);
requireIds(frameMapsInvalid, ["empty_list", "all_at_or_after_out", "duplicate_pts", "duplicate_outside_window"], "frameMaps.invalid");
atLeast(frameMapsValid.filter((c) => c.id.startsWith("vfr_random_")).length, 30, "frameMaps.valid vfr_random_NN");
for (const c of frameMapsInvalid) {
  let thrown = null;
  try {
    frameMap(c.ptsUs, c.inUs, c.outUs);
  } catch (error) {
    thrown = error.message;
  }
  if (thrown !== "E_INPUT_UNREADABLE") defect(`frameMaps.invalid ${c.id} did not fail with E_INPUT_UNREADABLE`);
}

/** SPEC 4.4: independent per time lookup. The V frame at tau, mirrored to the source time T = out - tau. */
function sourceFrameAt(pts, tau, outUs) {
  const t = outUs - tau;
  const before = pts.filter((p) => p < t);
  return before.length > 0 ? before.reduce((a, b) => (a > b ? a : b)) : pts.reduce((a, b) => (a < b ? a : b));
}

for (const c of frameMapsValid) {
  const { id, frames, inUs, outUs } = c;
  const length = outUs - inUs;
  if (frames.length === 0) defect(`${id}: empty frame list`);
  if (frames[0][1] !== 0n) defect(`${id}: the first PTS is not 0`);
  let total = 0n;
  for (let k = 0; k < frames.length; k++) {
    const [source, pts, duration] = frames[k];
    if (duration < 1n) defect(`${id}: frame ${k} has a duration below 1`);
    total += duration;
    if (k > 0) {
      const [prevSource, prevPts, prevDuration] = frames[k - 1];
      if (!(pts > prevPts)) defect(`${id}: PTS is not strictly increasing at ${k}`);
      if (pts !== prevPts + prevDuration) defect(`${id}: next PTS != PTS + duration at ${k}`);
      if (!(source < prevSource)) defect(`${id}: source PTS is not strictly decreasing at ${k}`);
    }
  }
  if (total !== length) defect(`${id}: durations sum to ${total}, window is ${length}`);
  // Section 4.4 cross check at both ends of every V frame (every frame for short lists, a sample for the long ones).
  const step = frames.length > 300 ? 17 : 1;
  for (let k = 0; k < frames.length; k += step) {
    const [source, pts, duration] = frames[k];
    for (const tau of [pts, pts + duration - 1n]) {
      const want = sourceFrameAt(c.ptsUs, tau, outUs);
      if (want !== source) defect(`${id}: at tau ${tau} section 4.4 picks source ${want}, the frame map says ${source}`);
    }
  }
}
{
  const byId = new Map(frameMapsValid.map((c) => [c.id, c.frames]));
  const same = (a, b) => JSON.stringify(byId.get(a).map((f) => f.map(String))) === JSON.stringify(byId.get(b).map((f) => f.map(String)));
  if (!same("decode_order", "cfr_trim")) defect("decode_order must give the frames of cfr_trim");
  if (!same("superset_invariance", "superset_invariance_subset")) defect("superset_invariance and its subset must agree");
  if (byId.get("cfr_trim").length !== 60 || byId.get("max_window_frames").length !== 1800 || byId.get("fps240").length !== 240) {
    defect("frame counts of cfr_trim / max_window_frames / fps240 differ from the SPEC");
  }
  const boundary = byId.get("boundary_exact").map((f) => f[0]);
  if (boundary.includes(cfr30(90)[14]) || boundary.includes(cfr30(90)[30])) defect("boundary_exact must not contain n = 14 or n = 30");
}

atLeast(audio.length, 20, "audio");
requireIds(audio, audioCases.slice(0, 7).map((c) => c[0]), "audio");
for (const sr of [8000, 44100, 48000, 96000, 192000]) {
  if (!audio.some((a) => a.sampleRate === sr)) defect(`audio has no sample rate ${sr}`);
}
requireIds(
  sources,
  ["1920x1080", "1080x1920", "1280x720", "1920x1088", "1921x1080", "2560x1440", "3840x2160", "0x1080", "1920x0", "minus1xminus1", "1x1"],
  "sources",
);
for (const [id, want] of [
  ["1920x1080", true], ["1080x1920", true], ["1280x720", true], ["1920x1088", false], ["1921x1080", false], ["2560x1440", false],
  ["3840x2160", false], ["0x1080", false], ["1920x0", false], ["minus1xminus1", false], ["1x1", true],
]) {
  if (sources.find((s) => s.id === id).allowed !== want) defect(`sources ${id} must be ${want}`);
}
atLeast(bitrates.length, 8, "bitrates");
atLeast(bytes.length, 8, "bytes");
atLeast(outputs.length, 8, "outputs");
if (!bitrates.some((b) => b.bitrate === 4_000_000n) || !bitrates.some((b) => b.bitrate === 48_000_000n)) {
  defect("bitrates must hit both clamps");
}
for (const [id, want] of [
  ["exact", true], ["all_plus_1000", true], ["all_minus_1000", true], ["one_off_by_1001", false], ["one_more_sample", false],
  ["one_fewer_sample", false], ["equal_pts", false], ["both_empty", true],
]) {
  if (outputs.find((o) => o.id === id).matches !== want) defect(`outputs ${id} must be ${want}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------

/** BigInt -> Number, refusing anything outside the safe integer range (SPEC 10.1). */
function plain(value, where) {
  if (typeof value === "bigint") {
    const n = Number(value);
    if (!Number.isSafeInteger(n)) defect(`${where}: ${value} is not a safe integer`);
    return n;
  }
  if (typeof value === "number") {
    const exempt = where.includes(".windows.invalid[");
    if (!exempt && !Number.isSafeInteger(value)) defect(`${where}: ${value} is not a safe integer`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, i) => plain(item, `${where}[${i}]`));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item, `${where}.${key}`)]));
  }
  return value;
}

const file = plain(
  {
    schema: 1,
    source: ".omc/plans/render-plan-v2-reverse-spec.md sections 4, 6 and 10, generated by scripts/gen-reverse-vectors.mjs (node built-ins only, never lib/)",
    capabilities: ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"],
    reverseVersion: 1,
    limits: {
      maxWindowUs: Number(MAX_WINDOW_US),
      maxSourceUs: Number(MAX_SOURCE_US),
      maxLongEdge: Number(MAX_LONG_EDGE),
      maxShortEdge: Number(MAX_SHORT_EDGE),
      ptsToleranceUs: Number(PTS_TOLERANCE_US),
    },
    windows: { valid: windowsValid, invalid: windowsInvalid },
    frameMaps: { valid: frameMapsValid, invalid: frameMapsInvalid },
    audio,
    sources,
    bitrates,
    bytes,
    outputs,
  },
  "",
);

// Compact JSON: number lists and flat objects on one line, frame triples one per line.
const isPrimitive = (v) => v === null || typeof v !== "object";
const isNumberList = (v) => Array.isArray(v) && v.every((x) => typeof x === "number");
function render(value, indent) {
  if (isPrimitive(value)) return JSON.stringify(value);
  const pad = "  ".repeat(indent + 1);
  const close = "  ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (isNumberList(value)) return `[${value.join(", ")}]`;
    if (value.every((x) => isNumberList(x))) return `[\n${value.map((x) => `${pad}${render(x, indent + 1)}`).join(",\n")}\n${close}]`;
    return `[\n${value.map((x) => `${pad}${render(x, indent + 1)}`).join(",\n")}\n${close}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return "{}";
  if (entries.every(([, v]) => isPrimitive(v) || (isNumberList(v) && v.length <= 8))) {
    return `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${render(v, indent + 1)}`).join(", ")} }`;
  }
  return `{\n${entries.map(([k, v]) => `${pad}${JSON.stringify(k)}: ${render(v, indent + 1)}`).join(",\n")}\n${close}}`;
}
const text = `${render(file, 0)}\n`;
JSON.parse(text); // the compact layout must stay valid JSON

const summary =
  `${windowsValid.length} valid windows, ${windowsInvalid.length} invalid windows, ${frameMapsValid.length} valid frame maps, ` +
  `${frameMapsInvalid.length} invalid frame maps, ${audio.length} audio, ${sources.length} sources, ${bitrates.length} bitrates, ` +
  `${bytes.length} bytes, ${outputs.length} outputs`;

if (checkOnly) {
  const existing = existsSync(outPath) ? readFileSync(outPath, "utf8") : null;
  if (existing !== text) {
    console.error(`${outPath} ${existing === null ? "does not exist" : "differs from the regenerated vectors"}`);
    process.exit(1);
  }
  console.log(`ok: ${outPath} matches (${summary})`);
} else {
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, text);
  console.log(`wrote ${outPath} (${summary})`);
}
