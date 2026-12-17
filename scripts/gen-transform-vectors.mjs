#!/usr/bin/env node
// Shared test vectors for transform keyframes (key.transform). SPEC .omc/plans/keyframe-transform-spec.md
// sections 3, 4, 6 and 10. Read by TS (KT-B-42), Swift (PlanV2TransformTests) and Kotlin (PlanV2TransformTest).
//
//   node scripts/gen-transform-vectors.mjs                 write the default output file
//   node scripts/gen-transform-vectors.mjs --out <file>    write somewhere else
//   node scripts/gen-transform-vectors.mjs --check         regenerate in memory, compare with the existing file, exit 1 on a difference
//
// Independent implementation: node built-ins only, never imports lib/. The output is deterministic.
//
// File layout (SPEC 10.2):
//   capabilities, supportedFeatures   sorted name lists
//   plans.valid      {id, plan (JSON text), opacity, transform: per video segment, the expected wire keys or null}
//   plans.v1Ignored  {id, plan}  version 1 plans carrying `keyframes`; they parse and every segment has no keys
//   plans.invalid    {id, group, expect (error code), plan}
//   samples.exact    {id, keys, t, state}  dyadic grid, every implementation must match bit for bit
//   samples.approx   {id, keys, t, state}  irregular values, within 1e-12
//   matrices.exact   {id, state, outWidth, outHeight, matrix}  tolerance 0
//   matrices.approx  {id, state, outWidth, outHeight, matrix}  within 1e-9
//   points           {id, state, outWidth, outHeight, x, y, dest or null}  within 1e-9
//   composite        {id, width, height, geom or null, outWidth, outHeight, state, x, y, source or null}  within 1e-6
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = path.join(ROOT, "modules/native-export/test-vectors/transform-v2.json");

const args = process.argv.slice(2);
let outPath = DEFAULT_OUT;
let checkOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) outPath = path.resolve(args[++i]);
  else if (args[i] === "--check") checkOnly = true;
  else {
    console.error("usage: gen-transform-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

function defect(message) {
  console.error(`generator defect: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------------------------------
// Reference math (SPEC 4.1 - 4.5), written from the SPEC text
// ---------------------------------------------------------------------------------------------------------------------
const EASES = ["linear", "ease-in", "ease-out", "ease-in-out"];
const PROPS = ["x", "y", "scale", "rotation"];
const DEFAULTS = { x: 0, y: 0, scale: 1, rotation: 0 };
const IDENTITY = Object.freeze({ ...DEFAULTS });

function eased(name, u) {
  if (name === "linear") return u;
  if (name === "ease-in") return u * u;
  if (name === "ease-out") return u * (2 - u);
  if (name === "ease-in-out") return u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u;
  throw new Error(`unknown ease ${name}`);
}

/** SPEC 4.1. `keys` holds one prop, t strictly ascending. */
function valueAt(keys, T, def) {
  if (keys.length === 0) return def;
  if (T <= keys[0].t) return keys[0].v;
  const r = keys.findIndex((k) => T < k.t);
  if (r === -1) return keys[keys.length - 1].v;
  const a = keys[r - 1];
  const b = keys[r];
  if (T === a.t) return a.v;
  const u = (T - a.t) / (b.t - a.t);
  return a.v + (b.v - a.v) * eased(b.ease, u);
}

/** SPEC 4.2. Opacity keys are ignored. */
function transformAt(keys, T) {
  if (typeof T !== "number" || !Number.isFinite(T)) throw new RangeError("t");
  const of = (prop) => valueAt(keys.filter((k) => k.prop === prop), T, DEFAULTS[prop]);
  return { x: of("x"), y: of("y"), scale: of("scale"), rotation: of("rotation") };
}

/** SPEC 4.3 */
function unitRotation(deg) {
  if (deg % 90 === 0) {
    const q = (((deg / 90) % 4) + 4) % 4;
    return [[1, 0], [0, 1], [-1, 0], [0, -1]][q];
  }
  const rad = (deg * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
}

/** SPEC 4.4, top-left origin. */
function transformMatrix(state, W, H) {
  const cx = W / 2;
  const cy = H / 2;
  const dx = state.x * W;
  const dy = state.y * H;
  const [cos, sin] = unitRotation(state.rotation);
  const a = state.scale * cos;
  const b = state.scale * sin;
  const c = 0 - b;
  const d = a;
  const tx = cx + dx - (a * cx + c * cy);
  const ty = cy + dy - (b * cx + d * cy);
  return { a, b, c, d, tx, ty };
}

/** SPEC 4.5 */
function transformDestPoint(state, W, H, px, py) {
  if (!(state.scale > 0)) return null;
  const cx = W / 2;
  const cy = H / 2;
  const ux = px - cx - state.x * W;
  const uy = py - cy - state.y * H;
  const [cos, sin] = unitRotation(state.rotation);
  const qx = cx + (cos * ux + sin * uy) / state.scale;
  const qy = cy + (cos * uy - sin * ux) / state.scale;
  return { x: qx, y: qy };
}

/**
 * The existing geometry step of SPEC 4.5 item 3: crop, flip, contain fit, half-open destination.
 * Returns the destination rectangle too, so the self check can keep every case away from its edges.
 */
function geomLayout(width, height, geom, outWidth, outHeight) {
  const crop = geom?.crop ?? { t: 0, r: 0, b: 0, l: 0 };
  const snap = (value) => Math.round(value * 1e9) / 1e9;
  const left = snap(crop.l * width);
  const right = snap(width * (1 - crop.r));
  const top = snap(crop.t * height);
  const bottom = snap(height * (1 - crop.b));
  const cw = right - left;
  const ch = bottom - top;
  const wide = outWidth / cw <= outHeight / ch;
  const fitWidth = wide ? outWidth : (cw * outHeight) / ch;
  const fitHeight = wide ? (ch * outWidth) / cw : outHeight;
  const dest = { x: (outWidth - fitWidth) / 2, y: (outHeight - fitHeight) / 2, width: fitWidth, height: fitHeight };
  const sourcePoint = (x, y) => {
    if (x < dest.x || x >= dest.x + dest.width || y < dest.y || y >= dest.y + dest.height) return null;
    let u = (x - dest.x) / dest.width;
    let v = (y - dest.y) / dest.height;
    if (geom?.flipH) u = 1 - u;
    if (geom?.flipV) v = 1 - v;
    return { x: left + u * cw, y: top + v * ch };
  };
  return { dest, sourcePoint };
}

// ---------------------------------------------------------------------------------------------------------------------
// The literal numbers of the SPEC guard the formulas above
// ---------------------------------------------------------------------------------------------------------------------
const K = (prop, t, v, ease = "linear") => ({ prop, t, v, ease });
const KA = [K("opacity", 1, 0, "ease-out"), K("opacity", 2, 1, "ease-out")];
const KX = [K("x", 1, -1, "ease-out"), K("x", 1.5, 0, "ease-out")];
const KALL = [
  K("x", 1, -1, "ease-out"), K("x", 1.5, 0, "ease-out"),
  K("y", 1, 0, "linear"), K("y", 2, 0.25, "ease-in"),
  K("scale", 1, 0.5, "ease-out"), K("scale", 3, 1, "ease-out"),
  K("rotation", 1, 0, "linear"), K("rotation", 3, 360, "linear"),
];
const S = (o = {}) => ({ ...IDENTITY, ...o });

function sameNumbers(got, want, tol) {
  return Object.keys(want).every((key) => Math.abs(got[key] - want[key]) <= tol);
}

function anchor(label, got, want, tol = 0) {
  const ok = want === null ? got === null : got !== null && sameNumbers(got, want, tol);
  if (!ok) defect(`${label} = ${JSON.stringify(got)}, SPEC says ${JSON.stringify(want)}`);
}

// KT-B-09
for (const [t, x, y, scale, rotation] of [
  [0.5, -1, 0, 0.5, 0],
  [1, -1, 0, 0.5, 0],
  [1.25, -0.25, 0.015625, 0.6171875, 45],
  [1.5, 0, 0.0625, 0.71875, 90],
  [2, 0, 0.25, 0.875, 180],
  [2.5, 0, 0.25, 0.96875, 270],
  [3, 0, 0.25, 1, 360],
  [4, 0, 0.25, 1, 360],
]) {
  anchor(`transformAt(KA+KALL, ${t})`, transformAt([...KA, ...KALL], t), { x, y, scale, rotation });
}
// KT-B-10
for (const [ease, wants] of [
  ["linear", [0.25, 0.5, 0.75]],
  ["ease-in", [0.0625, 0.25, 0.5625]],
  ["ease-out", [0.4375, 0.75, 0.9375]],
  ["ease-in-out", [0.125, 0.5, 0.875]],
]) {
  [0.25, 0.5, 0.75].forEach((t, i) =>
    anchor(`${ease} at ${t}`, transformAt([K("scale", 0, 0), K("scale", 1, 1, ease)], t), { scale: wants[i] }),
  );
}
anchor("right key ease (linear)", transformAt([K("scale", 0, 0, "ease-in"), K("scale", 2, 1)], 1), { scale: 0.5 });
anchor("right key ease (ease-in)", transformAt([K("scale", 0, 0), K("scale", 2, 1, "ease-in")], 1), { scale: 0.25 });
// KT-B-12
const THREE_ROTATIONS = [K("rotation", 0, 90), K("rotation", 1, 0), K("rotation", 2, 90, "ease-in")];
anchor("three keys at 1", transformAt(THREE_ROTATIONS, 1), { rotation: 0 });
anchor("three keys at 1.5", transformAt(THREE_ROTATIONS, 1.5), { rotation: 22.5 });

const M = (a, b, c, d, tx, ty) => ({ a, b, c, d, tx, ty });

// SPEC 4.6, every row except rotation 30: these go to matrices.exact.
const SPEC_ROWS = [
  ["spec_identity", S(), 1280, 720, M(1, 0, 0, 1, 0, 0)],
  ["spec_rotation_90", S({ rotation: 90 }), 1280, 720, M(0, 1, -1, 0, 1000, -280)],
  ["spec_rotation_neg270", S({ rotation: -270 }), 1280, 720, M(0, 1, -1, 0, 1000, -280)],
  ["spec_rotation_neg90", S({ rotation: -90 }), 1280, 720, M(0, -1, 1, 0, 280, 1000)],
  ["spec_rotation_270", S({ rotation: 270 }), 1280, 720, M(0, -1, 1, 0, 280, 1000)],
  ["spec_rotation_180", S({ rotation: 180 }), 1280, 720, M(-1, 0, 0, -1, 1280, 720)],
  ["spec_rotation_neg180", S({ rotation: -180 }), 1280, 720, M(-1, 0, 0, -1, 1280, 720)],
  ["spec_rotation_360", S({ rotation: 360 }), 1280, 720, M(1, 0, 0, 1, 0, 0)],
  ["spec_rotation_neg360", S({ rotation: -360 }), 1280, 720, M(1, 0, 0, 1, 0, 0)],
  ["spec_scale_2", S({ scale: 2 }), 1280, 720, M(2, 0, 0, 2, -640, -360)],
  ["spec_translate_scale", S({ x: 0.25, y: -0.5, scale: 0.5 }), 1280, 720, M(0.5, 0, 0, 0.5, 640, -180)],
  ["spec_translate_scale_rotation_90", S({ x: 0.25, y: -0.5, scale: 0.5, rotation: 90 }), 1280, 720, M(0, 0.5, -0.5, 0, 1140, -320)],
  ["spec_scale_0", S({ x: 0.5, y: 0.25, scale: 0, rotation: 45 }), 1280, 720, M(0, 0, 0, 0, 1280, 540)],
  ["spec_portrait", S({ x: 1, y: 1, scale: 3, rotation: -90 }), 1080, 1920, M(0, -3, 3, 0, -1260, 4500)],
];
for (const [id, state, W, H, want] of SPEC_ROWS) anchor(id, transformMatrix(state, W, H), want);

const ROT30 = M(
  0.8660254037844387, 0.49999999999999994, -0.49999999999999994, 0.8660254037844387,
  265.7437415779592, -271.7691453623979,
);
anchor("spec_rotation_30", transformMatrix(S({ rotation: 30 }), 1280, 720), ROT30, 1e-9);

// SPEC 4.6, the four destPoint examples.
const SPEC_POINTS = [
  ["spec_translate_scale_rotation_90", S({ x: 0.25, y: -0.5, scale: 0.5, rotation: 90 }), 970, 20, { x: 680, y: 340 }],
  ["spec_scale_2_center", S({ scale: 2 }), 640.5, 360.5, { x: 640.25, y: 360.25 }],
  ["spec_scale_2_left", S({ scale: 2 }), 100.5, 360.5, { x: 370.25, y: 360.25 }],
  ["spec_scale_half_outside", S({ scale: 0.5 }), 100.5, 360.5, { x: -439, y: 361 }],
];
for (const [id, state, x, y, want] of SPEC_POINTS) anchor(id, transformDestPoint(state, 1280, 720, x, y), want);

// ---------------------------------------------------------------------------------------------------------------------
// Plan texts. Assembled as text so that overflowing numbers and malformed values can be expressed.
// ---------------------------------------------------------------------------------------------------------------------
const output = (durationSec) =>
  `{"width":1280,"height":720,"videoBitrate":4000000,"audioBitrate":128000,"fps":30,"videoCodec":"h264",` +
  `"audioSampleRate":48000,"audioChannels":2,"durationSec":${durationSec},"background":[0,0,0,1]}`;

const wire = (keys) => JSON.stringify(keys);

/** `geom`, `keyframes` and `freeze` are raw JSON texts; undefined leaves the member out. */
function seg({ id = "c1", start = 1, end = 3, geom, keyframes, freeze, extra = "" } = {}) {
  let t = `{"clipId":"${id}","uri":"file:///white.mp4","start":${start},"end":${end},"sourceIn":0,"sourceOut":${end - start},"speed":1,"fit":"contain"`;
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

const OPACITY = ["key.opacity"];
const TRANSFORM = ["key.transform"];
const BOTH = ["key.opacity", "key.transform"];
const FLIP = `{"flipH":true}`;

const valid = [];
/** `opacity` and `transform` are the expected keys per video segment, written out independently of the plan text. */
function addValid(id, { requires, segments, opacity, transform, ...rest }) {
  valid.push({ id, plan: plan({ requires, segments, version: requires ? 2 : 1, ...rest }), opacity, transform });
}

addValid("canonical", { requires: TRANSFORM, segments: [seg({ keyframes: wire(KX) })], opacity: [null], transform: [KX] });
addValid("canonical_with_audio", {
  requires: TRANSFORM, segments: [seg({ keyframes: wire(KX) })], audio: [audioSeg()], opacity: [null], transform: [KX],
});
addValid("all_props", {
  requires: BOTH, segments: [seg({ keyframes: wire([...KA, ...KALL]) })], opacity: [KA], transform: [KALL],
});
const singleEach = [K("x", 1, 0.25), K("y", 1.5, -0.5), K("scale", 2, 0.5), K("rotation", 2.5, 90)];
addValid("single_key_each", {
  requires: TRANSFORM, segments: [seg({ keyframes: wire(singleEach) })], opacity: [null], transform: [singleEach],
});
const identityKeys = [K("x", 1, 0), K("y", 1, 0), K("scale", 1, 1), K("rotation", 1, 0)];
addValid("identity_values", {
  requires: TRANSFORM, segments: [seg({ keyframes: wire(identityKeys) })], opacity: [null], transform: [identityKeys],
});
const boundaryKeys = [
  K("x", 0, -1), K("x", 86400, 1),
  K("y", 0, 1), K("y", 86400, -1),
  K("scale", 0, 0), K("scale", 86400, 3),
  K("rotation", 0, -360), K("rotation", 86400, 360),
];
addValid("boundaries", {
  requires: TRANSFORM, segments: [seg({ keyframes: wire(boundaryKeys) })], opacity: [null], transform: [boundaryKeys],
});
const sameTOpacity = [K("opacity", 1.5, 0.5)];
const sameTTransform = [K("x", 1.5, 0.25), K("y", 1.5, 0.25), K("scale", 1.5, 2), K("rotation", 1.5, 45)];
addValid("same_t_across_props", {
  requires: BOTH,
  segments: [seg({ keyframes: wire([...sameTOpacity, ...sameTTransform]) })],
  opacity: [sameTOpacity],
  transform: [sameTTransform],
});
const easeKeys = EASES.map((ease, i) => K("x", 1 + i * 0.5, i % 2 === 0 ? -0.5 : 0.5, ease));
addValid("four_eases", {
  requires: TRANSFORM, segments: [seg({ keyframes: wire(easeKeys) })], opacity: [null], transform: [easeKeys],
});
const VALUE_OF = {
  opacity: (i) => (i % 5) / 4,
  x: (i) => ((i % 5) - 2) / 2,
  y: (i) => ((i % 3) - 1) / 4,
  scale: (i) => (i % 7) / 4,
  rotation: (i) => (i % 9) * 45 - 180,
};
const many = (prop, count) => Array.from({ length: count }, (_, i) => K(prop, i / 128, VALUE_OF[prop](i)));
const manyOpacity = many("opacity", 256);
const manyTransform = PROPS.flatMap((prop) => many(prop, 256));
addValid("keys_256_per_prop", {
  requires: BOTH,
  segments: [seg({ keyframes: wire([...manyOpacity, ...manyTransform]) })],
  opacity: [manyOpacity],
  transform: [manyTransform],
});
const fadeA = [K("opacity", 0, 0), K("opacity", 1, 1)];
addValid("mixed_segments", {
  requires: BOTH,
  durationSec: 4,
  segments: [
    seg({ id: "A", start: 0, end: 1, keyframes: wire(fadeA) }),
    seg({ id: "B", start: 1, end: 3, keyframes: wire(KX) }),
    seg({ id: "C", start: 3, end: 4 }),
  ],
  opacity: [fadeA, null, null],
  transform: [null, KX, null],
});
const frozenKeys = [...KX, K("rotation", 1, 0), K("rotation", 3, 360)];
addValid("with_geom_flip_freeze", {
  requires: ["geom.flip", "key.transform", "time.freeze"],
  segments: [seg({ geom: FLIP, keyframes: wire(frozenKeys), freeze: `{"at":1.5}` })],
  opacity: [null],
  transform: [frozenKeys],
});
addValid("no_keys_v2_geom", { requires: ["geom.flip"], segments: [seg({ geom: FLIP })], opacity: [null], transform: [null] });
addValid("no_keys_v1", { requires: null, segments: [seg()], opacity: [null], transform: [null] });

// SPEC 6.1 item 1: version 1 ignores `keyframes`, whatever it holds.
const v1Ignored = [
  { id: "v1_transform_well_formed", plan: plan({ version: 1, segments: [seg({ keyframes: wire(KX) })] }) },
  {
    id: "v1_transform_wrong_order",
    plan: plan({ version: 1, segments: [seg({ keyframes: wire([K("rotation", 2, 90), K("x", 1, 0.5)]) })] }),
  },
  { id: "v1_transform_not_an_array", plan: plan({ version: 1, segments: [seg({ keyframes: `"broken"` })] }) },
];

const invalid = [];
function bad(id, group, text, expect = "E_PLAN_INVALID") {
  invalid.push({ id, group, expect, plan: text });
}

// Unknown feature names come before every other check (SPEC 6.2).
bad("future_feature", "unknown-feature", plan({ requires: ["key.scale"], segments: [seg()] }), "E_PLAN_VERSION");
bad(
  "future_and_transform_with_broken_keyframes",
  "unknown-feature",
  plan({ requires: ["key.transform", "zzz.future"], segments: [seg({ keyframes: `"broken"` })] }),
  "E_PLAN_VERSION",
);

// `requires` must match the use exactly.
bad(
  "transform_without_requires",
  "requires-mismatch",
  plan({ requires: ["geom.flip"], segments: [seg({ geom: FLIP, keyframes: wire(KX) })] }),
);
bad("requires_without_transform", "requires-mismatch", plan({ requires: TRANSFORM, segments: [seg()] }));
bad("requires_opacity_but_only_transform", "requires-mismatch", plan({ requires: OPACITY, segments: [seg({ keyframes: wire(KX) })] }));
bad("requires_transform_but_only_opacity", "requires-mismatch", plan({ requires: TRANSFORM, segments: [seg({ keyframes: wire(KA) })] }));
bad("requires_both_but_only_opacity", "requires-mismatch", plan({ requires: BOTH, segments: [seg({ keyframes: wire(KA) })] }));
bad("requires_both_but_only_transform", "requires-mismatch", plan({ requires: BOTH, segments: [seg({ keyframes: wire(KX) })] }));
bad(
  "uses_both_but_requires_only_opacity",
  "requires-mismatch",
  plan({ requires: OPACITY, segments: [seg({ keyframes: wire([...KA, ...KX]) })] }),
);
bad(
  "uses_both_but_requires_only_transform",
  "requires-mismatch",
  plan({ requires: TRANSFORM, segments: [seg({ keyframes: wire([...KA, ...KX]) })] }),
);

// A first, valid keyed segment keeps `requires` truthful, so only the second segment can be the reason.
function withBroken(keyframes, requires = TRANSFORM) {
  const okKeys = requires.includes("key.opacity") ? [K("opacity", 0, 0.5), K("x", 0, 0.5)] : [K("x", 0, 0.5)];
  return plan({
    requires,
    segments: [seg({ id: "ok", start: 0, end: 1, keyframes: wire(okKeys) }), seg({ id: "bad", keyframes })],
  });
}

bad("opacity_after_x", "order", withBroken(wire([K("x", 1, 0.5), K("opacity", 2, 0.5)]), BOTH));
bad("x_after_y", "order", withBroken(wire([K("y", 1, 0.5), K("x", 2, 0.5)])));
bad("rotation_before_scale", "order", withBroken(wire([K("rotation", 1, 90), K("scale", 2, 1.5)])));
bad("prop_group_reappears", "order", withBroken(wire([K("x", 1, 0.5), K("y", 1, 0.5), K("x", 2, 0.5)])));

const GOOD = { prop: `"x"`, t: "1", v: "0.5", ease: `"linear"` };
/** One key object as text. A null member is removed; `extra` appends raw members. */
function keyText(parts = {}, extra = "") {
  const p = { ...GOOD, ...parts };
  const members = Object.entries(p).filter(([, v]) => v !== null).map(([k, v]) => `"${k}":${v}`);
  if (extra) members.push(extra);
  return `{${members.join(",")}}`;
}
const one = (parts, extra, requires) => withBroken(`[${keyText(parts, extra)}]`, requires);

bad("t_equal_within_prop", "t", withBroken(`[${keyText({ t: "1" })},${keyText({ t: "1" })}]`));
bad("t_decreasing_within_prop", "t", withBroken(`[${keyText({ t: "2" })},${keyText({ t: "1" })}]`));
bad("t_negative", "t", one({ t: "-0.5" }));
bad("t_above_limit", "t", one({ t: "86400.5" }));
bad("t_string", "t", one({ t: `"1"` }));
bad("t_null", "t", one({ t: "null" }));
bad("t_overflow", "t", one({ t: "1e999" }));

for (const [id, prop, v] of [
  ["x_below_range", "x", "-1.01"],
  ["x_above_range", "x", "1.01"],
  ["y_below_range", "y", "-1.01"],
  ["y_above_range", "y", "1.01"],
  ["scale_negative", "scale", "-0.01"],
  ["scale_above_range", "scale", "3.01"],
  ["rotation_below_range", "rotation", "-360.5"],
  ["rotation_above_range", "rotation", "360.5"],
]) {
  bad(id, "v", one({ prop: `"${prop}"`, v }));
}
bad("opacity_below_range", "v", one({ prop: `"opacity"`, v: "-0.01" }, "", BOTH));
bad("opacity_above_range", "v", one({ prop: `"opacity"`, v: "1.01" }, "", BOTH));
bad("v_string", "v", one({ v: `"0.5"` }));
bad("v_null", "v", one({ v: "null" }));
bad("v_boolean", "v", one({ v: "true" }));
bad("v_overflow", "v", one({ v: "1e999" }));

bad("prop_unknown", "prop", one({ prop: `"skew"` }));
bad("prop_capitalized", "prop", one({ prop: `"Scale"` }));
bad("prop_scaleX", "prop", one({ prop: `"scaleX"` }));
bad("prop_null", "prop", one({ prop: "null" }));
bad("prop_number", "prop", one({ prop: "1" }));

bad("keyframes_null", "shape", withBroken("null"));
bad("keyframes_object", "shape", withBroken("{}"));
bad("keyframes_string", "shape", withBroken(`"x"`));
bad("keyframes_empty", "shape", withBroken("[]"));
bad("element_null", "shape", withBroken("[null]"));
bad("element_number", "shape", withBroken("[1]"));
bad("element_array", "shape", withBroken(`[[${keyText()}]]`));
bad("extra_member_id", "shape", one({}, `"id":"kf_1"`));
bad("missing_prop", "shape", one({ prop: null }));
bad("missing_t", "shape", one({ t: null }));
bad("missing_v", "shape", one({ v: null }));
bad("missing_ease", "shape", one({ ease: null }));

bad("ease_unknown", "ease", one({ ease: `"bounce"` }));
bad("ease_capitalized", "ease", one({ ease: `"Linear"` }));
bad("ease_null", "ease", one({ ease: "null" }));

bad(
  "transform_on_audio",
  "audio",
  plan({ requires: TRANSFORM, segments: [seg({ keyframes: wire(KX) })], audio: [audioSeg(`,"keyframes":${wire(KX)}`)] }),
);

bad("x_257", "limit", withBroken(wire(many("x", 257))));
bad("rotation_257", "limit", withBroken(wire(many("rotation", 257))));

// The other reserved keys stay rejected, next to otherwise valid keyframes.
for (const [name, value] of [
  ["kind", `"video"`],
  ["blend", `"normal"`],
  ["chroma", `{"color":[0,1,0,1],"similarity":0.5,"smoothness":0.1}`],
  ["transitionIn", `{"type":"fade","durationSec":0.5}`],
]) {
  bad(
    `reserved_segment_${name}`,
    "reserved",
    plan({ requires: TRANSFORM, segments: [seg({ keyframes: wire(KX), extra: `,"${name}":${value}` })] }),
  );
}
bad(
  "reserved_root_adjustments",
  "reserved",
  plan({ requires: TRANSFORM, segments: [seg({ keyframes: wire(KX) })], rootExtra: `,"adjustments":[]` }),
);

// ---------------------------------------------------------------------------------------------------------------------
// Samples
// ---------------------------------------------------------------------------------------------------------------------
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

const exactSamples = [];
const addExact = (id, keys, t) => exactSamples.push({ id, keys, t, state: transformAt(keys, t) });

for (const t of [0.5, 1, 1.25, 1.5, 2, 2.5, 3, 4]) addExact(`all_props_t${t}`, KALL, t);
// Times on multiples of 1/64, key spacing a power of two, values with a short binary fraction.
const DYADIC_PAIRS = {
  x: [[-1, 1, 1], [0.75, -0.25, 0.5]],
  y: [[1, -1, 2], [-0.5, 0.25, 0.5]],
  scale: [[0, 3, 1], [1.5, 0.25, 2]],
  rotation: [[-360, 360, 1], [180, 22.5, 4]],
};
for (const prop of PROPS) {
  for (const ease of EASES) {
    for (const [from, to, span] of DYADIC_PAIRS[prop]) {
      const keys = [K(prop, 1, from), K(prop, 1 + span, to, ease)];
      const times = [0.875, 1, 1 + span * 0.25, 1 + span * 0.5, 1 + span * 0.75, 1 + span, 1 + span + 0.125];
      for (const t of times) addExact(`${prop}_${ease}_${from}to${to}_span${span}_t${t}`, keys, t);
    }
  }
}
for (const t of [-5, 0, 0.5, 1, 1.5, 2, 9]) addExact(`three_rotations_t${t}`, THREE_ROTATIONS, t);
for (const [prop, v] of [["x", 0.5], ["y", -0.75], ["scale", 0.25], ["rotation", 45]]) {
  for (const t of [0, 3, 9]) addExact(`single_${prop}_t${t}`, [K(prop, 3, v)], t);
}
addExact("empty_keys", [], 1);

const approxRandom = prng(0x7472616e);
const APPROX_RANGE = { x: [-1, 1], y: [-1, 1], scale: [0, 3], rotation: [-360, 360] };
const between = (random, [low, high]) => low + random() * (high - low);
const approxSamples = [];
for (let group = 0; group < 60; group++) {
  const keys = [];
  const forced = PROPS[group % PROPS.length];
  let last = 0;
  for (const prop of PROPS) {
    if (prop !== forced && approxRandom() < 0.3) continue;
    let t = approxRandom() * 3;
    const count = 1 + Math.floor(approxRandom() * 5);
    for (let i = 0; i < count; i++) {
      keys.push(K(prop, t, between(approxRandom, APPROX_RANGE[prop]), EASES[Math.floor(approxRandom() * 4)]));
      last = Math.max(last, t);
      t += 0.05 + approxRandom() * 1.7;
    }
  }
  for (let i = 0; i < 4; i++) {
    const at = approxRandom() * (last + 0.5);
    approxSamples.push({ id: `random_${group}_${i}`, keys, t: at, state: transformAt(keys, at) });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Matrices
// ---------------------------------------------------------------------------------------------------------------------
const SIZES = [[1280, 720], [1080, 1920], [1920, 1080], [3840, 2160]];
const matrixCase = (id, state, outWidth, outHeight) => ({
  id, state, outWidth, outHeight, matrix: transformMatrix(state, outWidth, outHeight),
});

const exactMatrices = SPEC_ROWS.map(([id, state, W, H]) => matrixCase(id, state, W, H));
const GRID_STATES = [
  ["x", S({ x: 0.25 })],
  ["y", S({ y: -0.25 })],
  ["half", S({ scale: 0.5 })],
  ["triple", S({ scale: 3 })],
  ["zero", S({ scale: 0 })],
  ["quarter_turn", S({ rotation: 90 })],
  ["counter_turn", S({ rotation: -90 })],
  ["half_turn", S({ rotation: 180 })],
  ["all_270", S({ x: 0.5, y: 0.5, scale: 2, rotation: 270 })],
  ["all_neg180", S({ x: -1, y: 1, scale: 0.25, rotation: -180 })],
];
for (const [W, H] of SIZES) {
  for (const [name, state] of GRID_STATES) exactMatrices.push(matrixCase(`grid_${W}x${H}_${name}`, state, W, H));
}

const matrixRandom = prng(0x6d617472);
const randomState = (random) => ({
  x: between(random, [-1, 1]),
  y: between(random, [-1, 1]),
  scale: between(random, [0.01, 3]),
  rotation: between(random, [-360, 360]),
});
const approxMatrices = [matrixCase("spec_rotation_30", S({ rotation: 30 }), 1280, 720)];
for (let i = 0; i < 60; i++) {
  const [W, H] = SIZES[i % SIZES.length];
  approxMatrices.push(matrixCase(`random_${i}`, randomState(matrixRandom), W, H));
}

// ---------------------------------------------------------------------------------------------------------------------
// Points
// ---------------------------------------------------------------------------------------------------------------------
const pointCase = (id, state, outWidth, outHeight, x, y) => ({
  id, state, outWidth, outHeight, x, y, dest: transformDestPoint(state, outWidth, outHeight, x, y),
});
const points = SPEC_POINTS.map(([id, state, x, y]) => pointCase(id, state, 1280, 720, x, y));
points.push(pointCase("scale_0_center", S({ scale: 0 }), 1280, 720, 640.5, 360.5));
points.push(pointCase("scale_0_moved_rotated", S({ x: 0.5, y: 0.25, scale: 0, rotation: 45 }), 1280, 720, 0.5, 0.5));
points.push(pointCase("scale_0_portrait", S({ scale: 0, rotation: 90 }), 1080, 1920, 540.5, 960.5));
points.push(pointCase("identity_corner", S(), 1280, 720, 0.5, 0.5));
points.push(pointCase("identity_far_corner", S(), 1280, 720, 1279.5, 719.5));
const pointRandom = prng(0x706f696e);
for (let i = 0; i < 48; i++) {
  const [W, H] = SIZES[i % SIZES.length];
  const state = randomState(pointRandom);
  if (i % 4 === 0) state.rotation = [90, -90, 180, 270, 360, -270][(i / 4) % 6];
  const x = Math.floor(pointRandom() * W) + 0.5;
  const y = Math.floor(pointRandom() * H) + 0.5;
  points.push(pointCase(`random_${i}`, state, W, H, x, y));
}

// ---------------------------------------------------------------------------------------------------------------------
// Composite: destPoint, then the existing geometry layout
// ---------------------------------------------------------------------------------------------------------------------
const geomOf = ({ t = 0, r = 0, b = 0, l = 0, flipH = false, flipV = false } = {}) => ({
  crop: { t, r, b, l }, flipH, flipV,
});
const composite = [];
function addComposite(id, { width = 1280, height = 720, geom = null, outWidth = 1280, outHeight = 720, state = S(), x, y }) {
  const q = transformDestPoint(state, outWidth, outHeight, x, y);
  const layout = geomLayout(width, height, geom, outWidth, outHeight);
  if (q !== null) {
    // No case may sit on an edge of the destination, where rounding would decide between a point and null.
    const { dest } = layout;
    const gaps = [q.x - dest.x, q.x - (dest.x + dest.width), q.y - dest.y, q.y - (dest.y + dest.height)];
    if (gaps.some((gap) => Math.abs(gap) < 0.01)) defect(`composite ${id} sits on a destination edge`);
  }
  const source = q === null ? null : layout.sourcePoint(q.x, q.y);
  composite.push({ id, width, height, geom, outWidth, outHeight, state, x, y, source });
}

// The four required cases of SPEC 10.2.
addComposite("spec_crop_flip_scale_2", { geom: geomOf({ l: 0.25, flipH: true }), state: S({ scale: 2 }), x: 640.5, y: 360.5 });
addComposite("spec_scale_half_background", { state: S({ scale: 0.5 }), x: 100.5, y: 360.5 });
addComposite("spec_portrait_source_rotation_90", { width: 720, height: 1280, state: S({ rotation: 90 }), x: 900.5, y: 360.5 });
addComposite("spec_scale_0", { state: S({ scale: 0 }), x: 640.5, y: 360.5 });

addComposite("identity_center", { x: 640.5, y: 360.5 });
addComposite("identity_corner", { x: 0.5, y: 0.5 });
addComposite("move_right_exposes_left", { state: S({ x: 0.25 }), x: 160.5, y: 360.5 });
addComposite("move_right_inside", { state: S({ x: 0.25 }), x: 400.5, y: 180.5 });
addComposite("move_down_exposes_top", { state: S({ y: 0.25 }), x: 640.5, y: 90.5 });
addComposite("move_down_inside", { state: S({ y: 0.25 }), x: 320.5, y: 270.5 });
addComposite("rotation_90_top_right", { state: S({ rotation: 90 }), x: 820.5, y: 180.5 });
addComposite("rotation_90_top_left", { state: S({ rotation: 90 }), x: 460.5, y: 180.5 });
addComposite("rotation_90_side_background", { state: S({ rotation: 90 }), x: 100.5, y: 360.5 });
addComposite("flip_then_rotation_90", { geom: geomOf({ flipH: true }), state: S({ rotation: 90 }), x: 820.5, y: 180.5 });
addComposite("flip_v_then_rotation_180", { geom: geomOf({ flipV: true }), state: S({ rotation: 180 }), x: 320.5, y: 180.5 });
addComposite("scale_half_inside", { state: S({ scale: 0.5 }), x: 400.5, y: 200.5 });
addComposite("crop_all_sides", { geom: geomOf({ t: 0.1, r: 0.2, b: 0.15, l: 0.05 }), state: S({ scale: 1.5 }), x: 700.5, y: 300.5 });
addComposite("crop_top_rotation_30", { geom: geomOf({ t: 0.25 }), state: S({ rotation: 30 }), x: 700.5, y: 400.5 });
addComposite("all_transforms", { state: S({ x: 0.25, y: -0.5, scale: 0.5, rotation: 90 }), x: 970.5, y: 20.5 });
addComposite("portrait_output_landscape_source", { outWidth: 1080, outHeight: 1920, state: S({ scale: 2, rotation: -90 }), x: 540.5, y: 700.5 });
addComposite("portrait_output_padding", { outWidth: 1080, outHeight: 1920, x: 540.5, y: 100.5 });
addComposite("padding_moved_into_view", { outWidth: 1080, outHeight: 1920, state: S({ y: -0.25 }), x: 540.5, y: 480.5 });
addComposite("pillarbox_covered_by_scale", { width: 720, height: 1280, state: S({ scale: 2 }), x: 300.5, y: 360.5 });
addComposite("uhd_output", { outWidth: 3840, outHeight: 2160, state: S({ x: -0.25, scale: 1.25, rotation: 15 }), x: 1000.5, y: 1000.5 });
addComposite("moved_fully_off_canvas", { state: S({ x: 1 }), x: 640.5, y: 360.5 });

// ---------------------------------------------------------------------------------------------------------------------
// Self check (SPEC 10.1 - 10.3)
// ---------------------------------------------------------------------------------------------------------------------
function unique(list, what) {
  const ids = list.map((entry) => entry.id);
  const repeated = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (repeated.length) defect(`duplicate ${what} id: ${repeated.join(", ")}`);
}
unique([...valid, ...v1Ignored, ...invalid], "plan");
unique(exactSamples, "exact sample");
unique(approxSamples, "approx sample");
unique([...exactMatrices, ...approxMatrices], "matrix");
unique(points, "point");
unique(composite, "composite");

// Every valid plan text is JSON and its keyframes split into the expected opacity and transform keys.
for (const entry of valid) {
  const segments = JSON.parse(entry.plan).videoLayers[0].segments;
  const pick = (test) =>
    segments.map((s) => {
      const keys = (s.keyframes ?? []).filter(test);
      return keys.length ? keys : null;
    });
  const opacity = pick((k) => k.prop === "opacity");
  const transform = pick((k) => k.prop !== "opacity");
  if (JSON.stringify(opacity) !== JSON.stringify(entry.opacity)) defect(`${entry.id}: opacity keys differ from the plan text`);
  if (JSON.stringify(transform) !== JSON.stringify(entry.transform)) defect(`${entry.id}: transform keys differ from the plan text`);
}
for (const entry of v1Ignored) {
  if (JSON.parse(entry.plan).version !== 1) defect(`${entry.id}: must be a version 1 plan`);
}
for (const entry of invalid) JSON.parse(entry.plan);

function requireIds(list, ids, what) {
  const present = new Set(list.map((entry) => entry.id));
  const missing = ids.filter((id) => !present.has(id));
  if (missing.length) defect(`${what} is missing ${missing.join(", ")}`);
}
requireIds(valid, [
  "canonical", "all_props", "single_key_each", "identity_values", "boundaries", "same_t_across_props", "four_eases",
  "keys_256_per_prop", "mixed_segments", "with_geom_flip_freeze", "no_keys_v2_geom",
], "plans.valid");
requireIds(v1Ignored, ["v1_transform_well_formed", "v1_transform_wrong_order", "v1_transform_not_an_array"], "plans.v1Ignored");

const REQUIRED_INVALID = {
  "unknown-feature": ["future_feature", "future_and_transform_with_broken_keyframes"],
  "requires-mismatch": [
    "transform_without_requires", "requires_without_transform", "requires_opacity_but_only_transform",
    "requires_transform_but_only_opacity", "requires_both_but_only_opacity", "requires_both_but_only_transform",
  ],
  order: ["opacity_after_x", "x_after_y", "rotation_before_scale", "prop_group_reappears"],
  t: ["t_equal_within_prop", "t_decreasing_within_prop", "t_negative", "t_above_limit", "t_string", "t_null", "t_overflow"],
  v: [
    "x_below_range", "x_above_range", "y_below_range", "y_above_range", "scale_negative", "scale_above_range",
    "rotation_below_range", "rotation_above_range", "v_string", "v_null", "v_boolean", "v_overflow",
  ],
  prop: ["prop_unknown", "prop_capitalized", "prop_scaleX", "prop_null", "prop_number"],
  shape: [
    "keyframes_null", "keyframes_object", "keyframes_empty", "element_null", "element_array", "extra_member_id",
    "missing_prop", "missing_t", "missing_v", "missing_ease",
  ],
  ease: ["ease_unknown", "ease_capitalized", "ease_null"],
  audio: ["transform_on_audio"],
  limit: ["x_257"],
  reserved: [
    "reserved_segment_kind", "reserved_segment_blend", "reserved_segment_chroma", "reserved_segment_transitionIn",
    "reserved_root_adjustments",
  ],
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
atLeast(exactSamples.length, 200, "samples.exact");
atLeast(approxSamples.length, 200, "samples.approx");
atLeast(exactMatrices.length, 40, "matrices.exact");
atLeast(approxMatrices.filter((m) => m.state.rotation % 90 !== 0).length, 40, "matrices.approx (non-quarter angles)");
atLeast(points.length, 40, "points");
atLeast(points.filter((p) => p.dest === null && p.state.scale === 0).length, 2, "points with dest null");
atLeast(composite.length, 20, "composite");

// samples.exact must be exactly representable: dyadic times and values, power of two key spacing.
const isInteger = (n) => Number.isInteger(n);
for (const sample of exactSamples) {
  if (!isInteger(sample.t * 64)) defect(`${sample.id}: t is not a multiple of 1/64`);
  for (const prop of PROPS) {
    const keys = sample.keys.filter((k) => k.prop === prop);
    keys.forEach((k, i) => {
      if (!isInteger(k.t * 64) || !isInteger(k.v * 16)) defect(`${sample.id}: key is not dyadic`);
      if (i > 0 && !isInteger(Math.log2(k.t - keys[i - 1].t))) defect(`${sample.id}: key spacing is not a power of two`);
    });
  }
}
for (const prop of PROPS) {
  for (const ease of EASES) {
    if (!exactSamples.some((s) => s.keys.some((k) => k.prop === prop && k.ease === ease))) {
      defect(`samples.exact has no ${ease} key for ${prop}`);
    }
  }
}
for (const [W, H] of SIZES) {
  if (!exactMatrices.some((m) => m.outWidth === W && m.outHeight === H)) defect(`matrices.exact has no ${W}x${H}`);
}
// The required composite cases give the values SPEC 10.2 names.
const compositeSource = (id) => composite.find((c) => c.id === id).source;
anchor("composite spec_crop_flip_scale_2", compositeSource("spec_crop_flip_scale_2"), { x: 799.75, y: 360.25 }, 1e-9);
anchor("composite spec_scale_half_background", compositeSource("spec_scale_half_background"), null);
anchor("composite spec_scale_0", compositeSource("spec_scale_0"), null);
if (compositeSource("spec_portrait_source_rotation_90") === null) defect("the portrait rotation case must hit the picture");

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------
const file = {
  schema: 1,
  source: ".omc/plans/keyframe-transform-spec.md sections 3, 4, 6 and 10, generated by scripts/gen-transform-vectors.mjs (node built-ins only, never lib/)",
  supportedFeatures: ["geom.crop", "geom.flip"],
  capabilities: ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"],
  plans: { valid, v1Ignored, invalid },
  samples: { exact: exactSamples, approx: approxSamples },
  matrices: { exact: exactMatrices, approx: approxMatrices },
  points,
  composite,
};
const text = `${JSON.stringify(file, null, 2)}\n`;
const summary =
  `${valid.length} valid, ${v1Ignored.length} v1, ${invalid.length} invalid, ` +
  `${exactSamples.length} exact, ${approxSamples.length} approx, ` +
  `${exactMatrices.length}+${approxMatrices.length} matrices, ${points.length} points, ${composite.length} composite`;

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
