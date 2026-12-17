#!/usr/bin/env node
// Shared test vectors for the fade transition (trans.fade). SPEC .omc/plans/render-plan-v2-trans-fade-spec.md
// sections 3, 4, 6 and 10. Read by TS (TF-B-26), Swift (PlanV2TransitionTests) and Kotlin (PlanV2TransitionTest).
//
//   node scripts/gen-transition-vectors.mjs                 write the default output file
//   node scripts/gen-transition-vectors.mjs --out <file>    write somewhere else
//   node scripts/gen-transition-vectors.mjs --check         regenerate in memory, compare with the existing file, exit 1 on a difference
//
// Independent implementation: node built-ins only, never imports lib/. The output is deterministic.
//
// File layout (SPEC 10.2):
//   capabilities, supportedFeatures   sorted name lists
//   plans.valid      {id, plan (JSON text), transitions, priors, windowsUs: one entry per video segment}
//                    transitions: {type, durationSec} or null; priors: null | {kind:"background"} | {kind:"held", index, at};
//                    windowsUs: null | [startUs, endUs]
//   plans.v1Ignored  {id, plan}  version 1 plans carrying `transitionIn`; they parse and every segment has none
//   plans.invalid    {id, group, expect (error code), plan}
//   progress.exact   {id, start, durationSec, t, p}  dyadic grid, every implementation must match bit for bit
//   progress.approx  {id, start, durationSec, t, p}  irregular values, within 1e-12
//   mix              {id, prior, current, progress, value}  tolerance 0
//   held             {id, segment: {start, end, sourceIn, sourceOut, speed, freezeAt}, sourceUs}
//   windows          {id, segment: {start, end, durationSec}, outputDurationSec, windowUs: [startUs, endUs] or null}
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = path.join(ROOT, "modules/native-export/test-vectors/transition-v2.json");

const args = process.argv.slice(2);
let outPath = DEFAULT_OUT;
let checkOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) outPath = path.resolve(args[++i]);
  else if (args[i] === "--check") checkOnly = true;
  else {
    console.error("usage: gen-transition-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

function defect(message) {
  console.error(`generator defect: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------------------------------
// Reference math (SPEC 4.1 - 4.6), written from the SPEC text
// ---------------------------------------------------------------------------------------------------------------------

/** SPEC 4.1. Times are non negative, so Math.round (half up) agrees with Swift .rounded() and Kotlin roundToLong. */
function us(x) {
  return Math.round(x * 1_000_000);
}

/** SPEC 4.2 */
function progress(start, durationSec, t) {
  const e = t - start;
  if (e <= 0) return 0;
  if (e >= durationSec) return 1;
  return e / durationSec;
}

/** SPEC 4.3 */
function mix(prior, current, p) {
  if (p <= 0) return prior;
  if (p >= 1) return current;
  return prior + (current - prior) * p;
}

/** SPEC 4.4. `video` is the wire order list of {start, end, transitionIn}. */
function priorOf(video, i) {
  const b = video[i];
  if (!b.transitionIn) return null;
  if (i > 0 && us(video[i - 1].end) === us(b.start)) return { kind: "held", index: i - 1, at: video[i - 1].end };
  return { kind: "background" };
}

/** SPEC 4.5. `segment.freeze` is `{at}` or absent. */
function heldSourceUs(segment) {
  if (segment.freeze) return us(segment.sourceIn + (segment.freeze.at - segment.start) * segment.speed);
  return us(Math.min(segment.sourceOut, segment.sourceIn + (segment.end - segment.start) * segment.speed)) - 1;
}

/** SPEC 4.6 */
function windowOf(segment, outputDurationSec) {
  if (!segment.transitionIn) return null;
  const startUs = us(segment.start);
  const endUs = Math.min(us(segment.start + segment.transitionIn.durationSec), us(Math.min(segment.end, outputDurationSec)));
  if (endUs <= startUs) return null;
  return [startUs, endUs];
}

/** SPEC 5.1 clamp, used only to cross check the D column of SPEC 4.9. */
function clampDuration(duration, start, end) {
  const d = Math.min(Math.max(duration, 0.1), 2);
  return Math.min(d, end - start);
}

// ---------------------------------------------------------------------------------------------------------------------
// The literal numbers of the SPEC (4.9) guard the formulas above
// ---------------------------------------------------------------------------------------------------------------------
function anchor(label, got, want) {
  if (JSON.stringify(got) !== JSON.stringify(want)) defect(`${label} = ${JSON.stringify(got)}, SPEC says ${JSON.stringify(want)}`);
}

for (const [t, p] of [[0.5, 0], [1, 0], [1.125, 0.25], [1.25, 0.5], [1.375, 0.75], [1.5, 1], [2, 1]]) {
  anchor(`progress(1, 0.5, ${t})`, progress(1, 0.5, t), p);
}
for (const [t, p] of [[1, 0], [1.5, 0.25], [2, 0.5], [2.5, 0.75], [3, 1]]) anchor(`progress(1, 2, ${t})`, progress(1, 2, t), p);
anchor("mix(0, 1, 0.25)", mix(0, 1, 0.25), 0.25);
anchor("mix(0.5, 0.25, 0.5)", mix(0.5, 0.25, 0.5), 0.375);
anchor("mix(230, 0, 0.5)", mix(230, 0, 0.5), 115);
anchor("mix(0, 239, 0.5)", mix(0, 239, 0.5), 119.5);
anchor("mix(0.2, 0.6, 1)", mix(0.2, 0.6, 1), 0.6);
anchor("mix(0.2, 0.6, 2)", mix(0.2, 0.6, 2), 0.6);
anchor("mix(0.2, 0.6, -1)", mix(0.2, 0.6, -1), 0.2);
for (const [duration, start, end, want] of [
  [0.05, 0, 10, 0.1], [0.1, 0, 10, 0.1], [0.5, 0, 10, 0.5], [2, 0, 10, 2], [5, 0, 10, 2], [1e-9, 0, 10, 0.1],
  [0.5, 2, 2.25, 0.25], [2, 1, 3, 2], [2, 1, 2, 1],
]) {
  anchor(`D(${duration}, [${start}, ${end}))`, clampDuration(duration, start, end), want);
}
const TI_OF = (durationSec) => ({ type: "fade", durationSec });
for (const [start, end, D, outDur, want] of [
  [1, 3, 0.5, 3, [1000000, 1500000]],
  [1, 3, 2, 3, [1000000, 3000000]],
  [1, 3, 2, 2.2, [1000000, 2200000]],
  [0.1, 1, 0.2, 1, [100000, 300000]],
]) {
  anchor(`windowUs([${start}, ${end}), D ${D}, ${outDur})`, windowOf({ start, end, transitionIn: TI_OF(D) }, outDur), want);
}
anchor("heldSourceUs 1", heldSourceUs({ start: 0, end: 2, sourceIn: 0.5, sourceOut: 2.5, speed: 1 }), 2499999);
anchor("heldSourceUs 2", heldSourceUs({ start: 0, end: 1, sourceIn: 0, sourceOut: 2, speed: 2 }), 1999999);
anchor("heldSourceUs 3", heldSourceUs({ start: 0, end: 1, sourceIn: 0, sourceOut: 2, speed: 1 }), 999999);
anchor("heldSourceUs 4", heldSourceUs({ start: 0, end: 2, sourceIn: 0.5, sourceOut: 2.5, speed: 1, freeze: { at: 0.5 } }), 1000000);
anchor("heldSourceUs 5", heldSourceUs({ start: 1, end: 3, sourceIn: 1, sourceOut: 3, speed: 1, freeze: { at: 0.25 } }), 250000);
anchor("heldSourceUs extra", heldSourceUs({ start: 0, end: 2, sourceIn: 0, sourceOut: 1.5, speed: 1 }), 1499999);
for (const [bStart, want] of [
  [2, { kind: "held", index: 0, at: 2 }],
  [2.0000000001, { kind: "held", index: 0, at: 2 }],
  [2.000001, { kind: "background" }],
]) {
  anchor(`prior(A.end 2, B.start ${bStart})`, priorOf([{ start: 0, end: 2 }, { start: bStart, end: 4, transitionIn: TI_OF(0.5) }], 1), want);
}
anchor(
  "prior(A.end 1.9999996, B.start 2)",
  priorOf([{ start: 0, end: 1.9999996 }, { start: 2, end: 4, transitionIn: TI_OF(0.5) }], 1),
  { kind: "held", index: 0, at: 1.9999996 },
);

// ---------------------------------------------------------------------------------------------------------------------
// Plan texts. Assembled as text so that overflowing numbers and malformed values can be expressed.
// ---------------------------------------------------------------------------------------------------------------------
const output = (durationSec) =>
  `{"width":1280,"height":720,"videoBitrate":4000000,"audioBitrate":128000,"fps":30,"videoCodec":"h264",` +
  `"audioSampleRate":48000,"audioChannels":2,"durationSec":${durationSec},"background":[0,0,0,1]}`;

const TI = `{"type":"fade","durationSec":0.5}`;
const FLIP = `{"flipH":true}`;
const wire = (value) => JSON.stringify(value);

/** `transitionIn`, `geom`, `keyframes` and `freeze` are raw JSON texts; undefined leaves the member out. Key order follows SPEC 3.3. */
function seg({ id = "c1", start = 1, end = 3, transitionIn, geom, keyframes, freeze, extra = "" } = {}) {
  let t = `{"clipId":"${id}","uri":"file:///white.mp4","start":${start},"end":${end},"sourceIn":0,"sourceOut":${end - start},"speed":1,"fit":"contain"`;
  if (transitionIn !== undefined) t += `,"transitionIn":${transitionIn}`;
  if (geom !== undefined) t += `,"geom":${geom}`;
  if (keyframes !== undefined) t += `,"keyframes":${keyframes}`;
  if (freeze !== undefined) t += `,"freeze":${freeze}`;
  return `${t}${extra}}`;
}

function audioSeg(extra = "") {
  return `{"uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"gain":1,"preservePitch":true${extra}}`;
}

function plan({ version = 2, requires, segments, audio = [], rootExtra = "", durationSec = 3 }) {
  let t = `{"version":${version}`;
  if (requires) t += `,"requires":${JSON.stringify(requires)}`;
  const audioLayers = audio.length ? `[{"id":"v1","kind":"clip","segments":[${audio.join(",")}]}]` : "[]";
  t += `,"output":${output(durationSec)},"videoLayers":[{"id":"v1","segments":[${segments.join(",")}]}],"audioLayers":${audioLayers},"texts":[]`;
  return `${t}${rootExtra}}`;
}

const FADE = ["trans.fade"];
const K = (prop, t, v, ease = "linear") => ({ prop, t, v, ease });
const KA = [K("opacity", 1, 0, "ease-out"), K("opacity", 2, 1, "ease-out")];
const KX = [K("x", 1, -1, "ease-out"), K("x", 1.5, 0, "ease-out")];

// ---- plans.valid ----------------------------------------------------------------------------------------------------
const valid = [];
const nul = null;
const bg = { kind: "background" };
const held = (index, at) => ({ kind: "held", index, at });
const ti = (durationSec) => ({ type: "fade", durationSec });
const win = (startUs, endUs) => [startUs, endUs];

/** `transitions`, `priors` and `windowsUs` are the expected values per video segment, written out independently of the plan text. */
function addValid(id, { requires, segments, transitions, priors, windowsUs, ...rest }) {
  valid.push({ id, plan: plan({ requires, segments, version: requires ? 2 : 1, ...rest }), transitions, priors, windowsUs });
}

addValid("canonical", {
  requires: FADE,
  segments: [seg({ transitionIn: TI })],
  transitions: [ti(0.5)],
  priors: [bg],
  windowsUs: [win(1000000, 1500000)],
});
addValid("crossfade_adjacent", {
  requires: FADE,
  durationSec: 4,
  segments: [seg({ id: "A", start: 0, end: 2 }), seg({ id: "B", start: 2, end: 4, transitionIn: TI })],
  transitions: [nul, ti(0.5)],
  priors: [nul, held(0, 2)],
  windowsUs: [nul, win(2000000, 2500000)],
});
addValid("fade_after_gap", {
  requires: FADE,
  segments: [seg({ id: "A", start: 0, end: 1 }), seg({ id: "B", start: 1.5, end: 3, transitionIn: TI })],
  transitions: [nul, ti(0.5)],
  priors: [nul, bg],
  windowsUs: [nul, win(1500000, 2000000)],
});
addValid("first_at_zero", {
  requires: FADE,
  durationSec: 2,
  segments: [seg({ start: 0, end: 2, transitionIn: TI })],
  transitions: [ti(0.5)],
  priors: [bg],
  windowsUs: [win(0, 500000)],
});
addValid("every_segment", {
  requires: FADE,
  segments: [
    seg({ id: "A", start: 0, end: 1, transitionIn: TI }),
    seg({ id: "B", start: 1, end: 2, transitionIn: TI }),
    seg({ id: "C", start: 2, end: 3, transitionIn: TI }),
  ],
  transitions: [ti(0.5), ti(0.5), ti(0.5)],
  priors: [bg, held(0, 1), held(1, 2)],
  windowsUs: [win(0, 500000), win(1000000, 1500000), win(2000000, 2500000)],
});
addValid("duration_equals_length", {
  requires: FADE,
  segments: [seg({ transitionIn: `{"type":"fade","durationSec":2}` })],
  transitions: [ti(2)],
  priors: [bg],
  windowsUs: [win(1000000, 3000000)],
});
addValid("tiny_duration", {
  requires: FADE,
  segments: [seg({ transitionIn: `{"type":"fade","durationSec":0.000001}` })],
  transitions: [ti(0.000001)],
  priors: [bg],
  windowsUs: [win(1000000, 1000001)],
});
addValid("sub_microsecond_gap", {
  requires: FADE,
  durationSec: 4,
  segments: [seg({ id: "A", start: 0, end: 2 }), seg({ id: "B", start: 2.0000000001, end: 4, transitionIn: TI })],
  transitions: [nul, ti(0.5)],
  priors: [nul, held(0, 2)],
  windowsUs: [nul, win(2000000, 2500000)],
});
addValid("microsecond_gap", {
  requires: FADE,
  durationSec: 4,
  segments: [seg({ id: "A", start: 0, end: 2 }), seg({ id: "B", start: 2.000001, end: 4, transitionIn: TI })],
  transitions: [nul, ti(0.5)],
  priors: [nul, bg],
  windowsUs: [nul, win(2000001, 2500001)],
});
addValid("mixed_segments", {
  requires: FADE,
  durationSec: 6,
  segments: [
    seg({ id: "A", start: 0, end: 2 }),
    seg({ id: "B", start: 2, end: 4, transitionIn: TI }),
    seg({ id: "C", start: 4, end: 6 }),
  ],
  transitions: [nul, ti(0.5), nul],
  priors: [nul, held(0, 2), nul],
  windowsUs: [nul, win(2000000, 2500000), nul],
});
addValid("with_geom_keys_freeze", {
  requires: ["geom.flip", "key.opacity", "key.transform", "time.freeze", "trans.fade"],
  segments: [seg({ transitionIn: TI, geom: FLIP, keyframes: wire([...KA, ...KX]), freeze: `{"at":1.5}` })],
  transitions: [ti(0.5)],
  priors: [bg],
  windowsUs: [win(1000000, 1500000)],
});
addValid("prior_with_freeze", {
  requires: ["time.freeze", "trans.fade"],
  durationSec: 4,
  segments: [seg({ id: "A", start: 0, end: 2, freeze: `{"at":1}` }), seg({ id: "B", start: 2, end: 4, transitionIn: TI })],
  transitions: [nul, ti(0.5)],
  priors: [nul, held(0, 2)],
  windowsUs: [nul, win(2000000, 2500000)],
});
addValid("no_transition_v2_geom", { requires: ["geom.flip"], segments: [seg({ geom: FLIP })], transitions: [nul], priors: [nul], windowsUs: [nul] });

// ---- plans.v1Ignored ------------------------------------------------------------------------------------------------
const v1Ignored = [
  { id: "v1_transition_well_formed", plan: plan({ version: 1, segments: [seg({ transitionIn: TI })] }) },
  {
    id: "v1_transition_unknown_type",
    plan: plan({ version: 1, segments: [seg({ transitionIn: `{"type":"wipe-left","durationSec":0.5}` })] }),
  },
  { id: "v1_transition_not_an_object", plan: plan({ version: 1, segments: [seg({ transitionIn: `"fade"` })] }) },
  { id: "v1_transition_null", plan: plan({ version: 1, segments: [seg({ transitionIn: "null" })] }) },
];

// ---- plans.invalid --------------------------------------------------------------------------------------------------
// Break exactly one thing; keep `requires` consistent with the rest so that the reason is single.
const invalid = [];
function bad(id, group, text) {
  invalid.push({ id, group, expect: group === "unknown-feature" ? "E_PLAN_VERSION" : "E_PLAN_INVALID", plan: text });
}
const withTransition = (transitionIn, requires = FADE) => plan({ requires, segments: [seg({ transitionIn })] });

bad(
  "future_trans_type",
  "unknown-feature",
  plan({ requires: ["trans.dissolve"], segments: [seg({ transitionIn: `{"type":"dissolve","durationSec":0.5}` })] }),
);
bad(
  "future_and_fade_with_broken_transition",
  "unknown-feature",
  plan({ requires: ["trans.fade", "zzz.future"], segments: [seg({ transitionIn: `"broken"` })] }),
);

bad(
  "transition_without_requires",
  "requires-mismatch",
  plan({ requires: ["geom.flip"], segments: [seg({ geom: FLIP, transitionIn: TI })] }),
);
bad("requires_without_transition", "requires-mismatch", plan({ requires: FADE, segments: [seg()] }));
bad(
  "requires_fade_and_flip_but_only_flip",
  "requires-mismatch",
  plan({ requires: ["geom.flip", "trans.fade"], segments: [seg({ geom: FLIP })] }),
);
bad(
  "requires_flip_but_flip_and_fade",
  "requires-mismatch",
  plan({
    requires: ["geom.flip"],
    durationSec: 4,
    segments: [seg({ id: "A", start: 0, end: 2, geom: FLIP }), seg({ id: "B", start: 2, end: 4, transitionIn: TI })],
  }),
);
bad("transition_with_empty_requires", "requires-mismatch", withTransition(TI, []));

bad("transition_null", "shape", withTransition("null"));
bad("transition_array", "shape", withTransition(`[${TI}]`));
bad("transition_string", "shape", withTransition(`"fade"`));
bad("transition_number", "shape", withTransition("5"));
bad("transition_empty_object", "shape", withTransition("{}"));
bad("extra_member_easing", "shape", withTransition(`{"type":"fade","durationSec":0.5,"easing":"linear"}`));
bad("extra_member_duration", "shape", withTransition(`{"type":"fade","durationSec":0.5,"duration":0.5}`));
bad("legacy_duration_member", "shape", withTransition(`{"type":"fade","duration":0.5}`));
bad("missing_type", "shape", withTransition(`{"durationSec":0.5}`));
bad("missing_durationSec", "shape", withTransition(`{"type":"fade"}`));

for (const [id, value] of [
  ["type_none", `"none"`],
  ["type_dissolve", `"dissolve"`],
  ["type_capitalized", `"Fade"`],
  ["type_null", "null"],
  ["type_number", "5"],
]) {
  bad(id, "type", withTransition(`{"type":${value},"durationSec":0.5}`));
}

for (const [id, value] of [
  ["duration_zero", "0"],
  ["duration_negative", "-0.5"],
  ["duration_above_length", "2.0001"],
  ["duration_string", `"0.5"`],
  ["duration_null", "null"],
  ["duration_boolean", "true"],
  ["duration_overflow", "1e999"],
]) {
  bad(id, "duration", withTransition(`{"type":"fade","durationSec":${value}}`));
}

bad(
  "transition_on_audio",
  "audio",
  plan({ requires: FADE, segments: [seg({ transitionIn: TI })], audio: [audioSeg(`,"transitionIn":${TI}`)] }),
);

for (const [name, value] of [
  ["kind", `"video"`],
  ["blend", `"normal"`],
  ["chroma", `{"color":[0,1,0,1],"similarity":0.5,"smoothness":0.1}`],
]) {
  bad(`reserved_segment_${name}`, "reserved", plan({ requires: FADE, segments: [seg({ transitionIn: TI, extra: `,"${name}":${value}` })] }));
}
bad(
  "reserved_root_adjustments",
  "reserved",
  plan({ requires: FADE, segments: [seg({ transitionIn: TI })], rootExtra: `,"adjustments":[]` }),
);

// ---------------------------------------------------------------------------------------------------------------------
// Numeric vectors
// ---------------------------------------------------------------------------------------------------------------------
/** Seeded PRNG (mulberry32), so that the irregular values are the same on every run. */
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

// progress.exact: start and t are multiples of 1/64, durationSec is a power of two in [1/8, 2].
const exactProgress = [];
{
  const seen = new Set();
  const starts = [0, 1 / 64, 1 / 8, 0.5, 1, 1.25, 3, 10.5];
  const durations = [0.125, 0.25, 0.5, 1, 2];
  for (const start of starts) {
    for (const durationSec of durations) {
      const ts = [
        start - durationSec, start - 1 / 64, start, start + durationSec / 8, start + durationSec / 4, start + durationSec / 2,
        start + (durationSec * 3) / 4, start + durationSec - 1 / 64, start + durationSec, start + durationSec + 1 / 64,
        start + 2 * durationSec,
      ];
      for (const t of ts) {
        if (t < 0) continue;
        const key = `${start}/${durationSec}/${t}`;
        if (seen.has(key)) continue;
        seen.add(key);
        exactProgress.push({ id: `exact_${exactProgress.length}`, start, durationSec, t, p: progress(start, durationSec, t) });
      }
    }
  }
}

// progress.approx: irregular values.
const approxProgress = [];
{
  const rand = prng(20261212);
  for (let i = 0; i < 240; i++) {
    const start = Math.round(rand() * 100 * 1e6) / 1e6 + rand() * 1e-7;
    const durationSec = 0.1 + rand() * 1.9;
    const t = start + durationSec * (rand() * 1.5 - 0.25);
    if (t < 0) {
      i--;
      continue;
    }
    approxProgress.push({ id: `approx_${approxProgress.length}`, start, durationSec, t, p: progress(start, durationSec, t) });
  }
}

// mix: prior and current are multiples of 1/256, progress a multiple of 1/64 (negative and above 1 included). The SPEC 4.9 rows
// with 0.2 / 0.6 are exact anyway: progress outside (0, 1) returns an operand unchanged.
const mixVectors = [];
const SPEC_MIX = [
  ["spec_0_1_025", 0, 1, 0.25], ["spec_05_025_05", 0.5, 0.25, 0.5], ["spec_230_0_05", 230, 0, 0.5], ["spec_0_239_05", 0, 239, 0.5],
  ["spec_02_06_1", 0.2, 0.6, 1], ["spec_02_06_2", 0.2, 0.6, 2], ["spec_02_06_neg1", 0.2, 0.6, -1],
];
for (const [id, prior, current, p] of SPEC_MIX) mixVectors.push({ id, prior, current, progress: p, value: mix(prior, current, p) });
{
  const rand = prng(7);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const levels = [0, 1 / 256, 3 / 256, 0.25, 0.5, 0.75, 1, 127.5, 128, 230, 239, 253, 255, 85 / 256];
  const progresses = [-1, -0.25, -1 / 64, 0, 1 / 64, 1 / 8, 0.25, 0.5, 0.75, 63 / 64, 1, 65 / 64, 1.5, 2];
  for (let i = 0; i < 160; i++) {
    const prior = pick(levels);
    const current = pick(levels);
    const p = pick(progresses);
    mixVectors.push({ id: `grid_${i}`, prior, current, progress: p, value: mix(prior, current, p) });
  }
  mixVectors.push({ id: "grid_same", prior: 0.75, current: 0.75, progress: 0.5, value: mix(0.75, 0.75, 0.5) });
}

// held
const heldVectors = [];
function addHeld(id, segment) {
  const freeze = segment.freezeAt === null ? undefined : { at: segment.freezeAt };
  heldVectors.push({ id, segment, sourceUs: heldSourceUs({ ...segment, freeze }) });
}
addHeld("spec_1", { start: 0, end: 2, sourceIn: 0.5, sourceOut: 2.5, speed: 1, freezeAt: null });
addHeld("spec_2", { start: 0, end: 1, sourceIn: 0, sourceOut: 2, speed: 2, freezeAt: null });
addHeld("spec_3", { start: 0, end: 1, sourceIn: 0, sourceOut: 2, speed: 1, freezeAt: null });
addHeld("spec_4", { start: 0, end: 2, sourceIn: 0.5, sourceOut: 2.5, speed: 1, freezeAt: 0.5 });
addHeld("spec_5", { start: 1, end: 3, sourceIn: 1, sourceOut: 3, speed: 1, freezeAt: 0.25 });
addHeld("spec_sourceout_short", { start: 0, end: 2, sourceIn: 0, sourceOut: 1.5, speed: 1, freezeAt: null });
addHeld("speed_half", { start: 0, end: 2, sourceIn: 0, sourceOut: 3, speed: 0.5, freezeAt: null });
addHeld("speed_half_clamped", { start: 0, end: 2, sourceIn: 0, sourceOut: 0.75, speed: 0.5, freezeAt: null });
addHeld("speed_half_offset", { start: 1, end: 3, sourceIn: 2, sourceOut: 3, speed: 0.5, freezeAt: null });
addHeld("speed_two_clamped", { start: 0, end: 2, sourceIn: 1, sourceOut: 3, speed: 2, freezeAt: null });
addHeld("speed_two_exact", { start: 2, end: 3, sourceIn: 1, sourceOut: 3, speed: 2, freezeAt: null });
addHeld("speed_one_offset_start", { start: 3, end: 5, sourceIn: 4, sourceOut: 6, speed: 1, freezeAt: null });
addHeld("speed_one_quarter", { start: 0, end: 1, sourceIn: 0.25, sourceOut: 1.25, speed: 1, freezeAt: null });
addHeld("freeze_speed_half", { start: 0, end: 2, sourceIn: 1, sourceOut: 2, speed: 0.5, freezeAt: 1 });
addHeld("freeze_speed_two", { start: 0, end: 2, sourceIn: 0, sourceOut: 4, speed: 2, freezeAt: 0.5 });
addHeld("freeze_at_start", { start: 2, end: 4, sourceIn: 0, sourceOut: 2, speed: 1, freezeAt: 2 });
addHeld("freeze_at_zero_offset", { start: 1, end: 3, sourceIn: 2, sourceOut: 4, speed: 1, freezeAt: 1.5 });
addHeld("freeze_late", { start: 0, end: 4, sourceIn: 0.5, sourceOut: 4.5, speed: 1, freezeAt: 3.75 });
addHeld("no_freeze_long", { start: 0, end: 10, sourceIn: 0, sourceOut: 10, speed: 1, freezeAt: null });
addHeld("no_freeze_long_speed_two", { start: 0, end: 10, sourceIn: 0, sourceOut: 20, speed: 2, freezeAt: null });
addHeld("no_freeze_irregular", { start: 0.1, end: 1.3, sourceIn: 0.2, sourceOut: 5, speed: 1, freezeAt: null });
addHeld("freeze_irregular", { start: 0.1, end: 1.3, sourceIn: 0.2, sourceOut: 5, speed: 1, freezeAt: 0.7 });

// windows
const windowVectors = [];
function addWindow(id, start, end, durationSec, outputDurationSec) {
  windowVectors.push({
    id,
    segment: { start, end, durationSec },
    outputDurationSec,
    windowUs: windowOf({ start, end, transitionIn: { type: "fade", durationSec } }, outputDurationSec),
  });
}
addWindow("spec_1", 1, 3, 0.5, 3);
addWindow("spec_2", 1, 3, 2, 3);
addWindow("spec_3", 1, 3, 2, 2.2);
addWindow("spec_4", 0.1, 1, 0.2, 1);
addWindow("null_output_before_start", 1, 3, 2, 1);
addWindow("null_output_at_start", 2, 4, 0.5, 2);
addWindow("null_output_well_before_start", 3, 5, 1, 1.5);
addWindow("at_zero", 0, 2, 0.5, 2);
addWindow("whole_segment", 0, 2, 2, 2);
addWindow("clipped_by_output_half", 0, 4, 2, 1);
addWindow("clipped_by_output_one_frame", 1, 3, 1, 1.0333334);
addWindow("clipped_by_segment_end", 1, 1.25, 0.25, 5);
addWindow("tiny", 1, 3, 0.000001, 3);
addWindow("tiny_micro_offset", 2.000001, 4, 0.5, 4);
addWindow("long_start", 100, 103, 0.5, 103);
addWindow("irregular", 0.123456, 2.2, 0.3, 2.2);
addWindow("output_equals_window_end", 1, 3, 0.5, 1.5);
addWindow("output_inside_window", 1, 3, 0.5, 1.25);
addWindow("sub_microsecond_start", 2.0000000001, 4, 0.5, 4);
addWindow("min_duration", 5, 8, 0.1, 8);
addWindow("max_duration", 5, 8, 2, 8);
addWindow("clipped_segment_end_short", 0, 0.0625, 0.0625, 3);

// ---------------------------------------------------------------------------------------------------------------------
// Self check
// ---------------------------------------------------------------------------------------------------------------------
const allIds = [...valid, ...v1Ignored, ...invalid].map((entry) => entry.id);
const duplicates = allIds.filter((id, index) => allIds.indexOf(id) !== index);
if (duplicates.length) defect(`duplicate plan ids: ${[...new Set(duplicates)].join(", ")}`);

// Recompute transitions, priors and windowsUs from each plan text.
for (const entry of valid) {
  const parsed = JSON.parse(entry.plan);
  const segments = parsed.videoLayers[0].segments;
  const recomputed = {
    transitions: segments.map((s) => s.transitionIn ?? null),
    priors: segments.map((_, i) => priorOf(segments, i)),
    windowsUs: segments.map((s) => windowOf(s, parsed.output.durationSec)),
  };
  for (const name of ["transitions", "priors", "windowsUs"]) {
    if (JSON.stringify(recomputed[name]) !== JSON.stringify(entry[name])) {
      defect(`${entry.id}: ${name} differ from the plan text: ${JSON.stringify(recomputed[name])} vs ${JSON.stringify(entry[name])}`);
    }
  }
  // requires must equal the used features, sorted.
  const used = new Set();
  for (const s of segments) {
    if (s.transitionIn) used.add("trans.fade");
    if (s.geom) used.add("geom.flip");
    if (s.keyframes?.some((k) => k.prop === "opacity")) used.add("key.opacity");
    if (s.keyframes?.some((k) => k.prop !== "opacity")) used.add("key.transform");
    if (s.freeze) used.add("time.freeze");
  }
  const want = [...used].sort();
  if (JSON.stringify(parsed.requires ?? []) !== JSON.stringify(want)) defect(`${entry.id}: requires ${JSON.stringify(parsed.requires)} != ${JSON.stringify(want)}`);
  if (parsed.version !== (want.length ? 2 : 1)) defect(`${entry.id}: wrong version`);
  if (segments[segments.length - 1].end !== parsed.output.durationSec) defect(`${entry.id}: output.durationSec must be the last end`);
}
for (const entry of v1Ignored) if (JSON.parse(entry.plan).version !== 1) defect(`${entry.id}: must be a version 1 plan`);
for (const entry of invalid) JSON.parse(entry.plan);

function requireIds(list, ids, what) {
  const present = new Set(list.map((entry) => entry.id));
  const missing = ids.filter((id) => !present.has(id));
  if (missing.length) defect(`${what} is missing ${missing.join(", ")}`);
}
requireIds(valid, [
  "canonical", "crossfade_adjacent", "fade_after_gap", "first_at_zero", "every_segment", "duration_equals_length", "tiny_duration",
  "sub_microsecond_gap", "microsecond_gap", "mixed_segments", "with_geom_keys_freeze", "prior_with_freeze", "no_transition_v2_geom",
], "plans.valid");
requireIds(v1Ignored, [
  "v1_transition_well_formed", "v1_transition_unknown_type", "v1_transition_not_an_object", "v1_transition_null",
], "plans.v1Ignored");

const REQUIRED_INVALID = {
  "unknown-feature": ["future_trans_type", "future_and_fade_with_broken_transition"],
  "requires-mismatch": [
    "transition_without_requires", "requires_without_transition", "requires_fade_and_flip_but_only_flip",
    "requires_flip_but_flip_and_fade",
  ],
  shape: [
    "transition_null", "transition_array", "transition_string", "transition_number", "transition_empty_object",
    "extra_member_easing", "extra_member_duration", "legacy_duration_member", "missing_type", "missing_durationSec",
  ],
  type: ["type_none", "type_dissolve", "type_capitalized", "type_null", "type_number"],
  duration: [
    "duration_zero", "duration_negative", "duration_above_length", "duration_string", "duration_null", "duration_boolean",
    "duration_overflow",
  ],
  audio: ["transition_on_audio"],
  reserved: ["reserved_segment_kind", "reserved_segment_blend", "reserved_segment_chroma", "reserved_root_adjustments"],
};
for (const [group, ids] of Object.entries(REQUIRED_INVALID)) {
  requireIds(invalid.filter((entry) => entry.group === group), ids, `invalid group ${group}`);
}
for (const entry of invalid) {
  if (!Object.hasOwn(REQUIRED_INVALID, entry.group)) defect(`${entry.id}: unknown group ${entry.group}`);
  const want = entry.group === "unknown-feature" ? "E_PLAN_VERSION" : "E_PLAN_INVALID";
  if (entry.expect !== want) defect(`${entry.id}: expect must be ${want}`);
}

function atLeast(count, min, what) {
  if (count < min) defect(`${what}: ${count} entries, SPEC requires ${min}`);
}
atLeast(exactProgress.length, 200, "progress.exact");
atLeast(approxProgress.length, 200, "progress.approx");
atLeast(mixVectors.length, 100, "mix");
atLeast(heldVectors.length, 20, "held");
atLeast(windowVectors.length, 20, "windows");
atLeast(windowVectors.filter((w) => w.windowUs === null).length, 2, "windows with null");

// progress.exact: dyadic start and t, power of two durations; the SPEC 4.9 rows must be present.
for (const sample of exactProgress) {
  if (!Number.isInteger(sample.start * 64) || !Number.isInteger(sample.t * 64)) defect(`${sample.id}: start or t is not a multiple of 1/64`);
  if (!(Number.isInteger(Math.log2(sample.durationSec)) && sample.durationSec >= 0.125 && sample.durationSec <= 2)) {
    defect(`${sample.id}: durationSec must be a power of two in [1/8, 2]`);
  }
  if (sample.p < 0 || sample.p > 1) defect(`${sample.id}: p out of range`);
}
for (const [start, durationSec, t, p] of [
  [1, 0.5, 0.5, 0], [1, 0.5, 1, 0], [1, 0.5, 1.125, 0.25], [1, 0.5, 1.25, 0.5], [1, 0.5, 1.375, 0.75], [1, 0.5, 1.5, 1], [1, 0.5, 2, 1],
  [1, 2, 1, 0], [1, 2, 1.5, 0.25], [1, 2, 2, 0.5], [1, 2, 2.5, 0.75], [1, 2, 3, 1],
]) {
  if (!exactProgress.some((s) => s.start === start && s.durationSec === durationSec && s.t === t && s.p === p)) {
    defect(`progress.exact is missing the SPEC row (${start}, ${durationSec}, ${t}) = ${p}`);
  }
}
for (const sample of approxProgress) if (sample.p < 0 || sample.p > 1) defect(`${sample.id}: p out of range`);
for (const [id] of SPEC_MIX) requireIds(mixVectors, [id], "mix");
for (const entry of mixVectors) {
  // The 0.2 / 0.6 rows are exact because their progress is outside (0, 1).
  if (["spec_02_06_1", "spec_02_06_2", "spec_02_06_neg1"].includes(entry.id)) continue;
  const dyadic = (value, scale) => Number.isInteger(value * scale);
  if (!dyadic(entry.prior, 256) || !dyadic(entry.current, 256) || !dyadic(entry.progress, 64)) {
    defect(`${entry.id}: mix operands must be multiples of 1/256, 1/256 and 1/64`);
  }
}
if (!mixVectors.some((m) => m.progress < 0) || !mixVectors.some((m) => m.progress > 1)) defect("mix must include progress below 0 and above 1");
for (const entry of heldVectors) {
  const frac = (x) => Math.abs((x * 1_000_000) % 1);
  const times = [entry.segment.start, entry.segment.end, entry.segment.sourceIn, entry.segment.sourceOut];
  if (entry.segment.freezeAt !== null) times.push(entry.segment.freezeAt);
  for (const x of times) {
    if (x < 0) defect(`${entry.id}: negative time`);
    if (Math.abs(frac(x) - 0.5) < 1e-6) defect(`${entry.id}: ${x} lies on a half microsecond`);
  }
  if (entry.sourceUs < 0) defect(`${entry.id}: negative source time`);
}
for (const entry of windowVectors) {
  if (Math.abs((((entry.segment.start * 1_000_000) % 1) + 1) % 1 - 0.5) < 1e-6) defect(`${entry.id}: start lies on a half microsecond`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------
const file = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-trans-fade-spec.md sections 3, 4, 6 and 10, generated by scripts/gen-transition-vectors.mjs (node built-ins only, never lib/)",
  supportedFeatures: ["geom.crop", "geom.flip"],
  capabilities: ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"],
  plans: { valid, v1Ignored, invalid },
  progress: { exact: exactProgress, approx: approxProgress },
  mix: mixVectors,
  held: heldVectors,
  windows: windowVectors,
};
const text = `${JSON.stringify(file, null, 2)}\n`;
const summary =
  `${valid.length} valid, ${v1Ignored.length} v1, ${invalid.length} invalid, ${exactProgress.length} exact, ` +
  `${approxProgress.length} approx, ${mixVectors.length} mix, ${heldVectors.length} held, ${windowVectors.length} windows`;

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
