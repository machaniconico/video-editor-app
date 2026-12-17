#!/usr/bin/env node
// Shared test vectors for opacity keyframes (key.opacity). SPEC .omc/plans/keyframe-opacity-preview-spec.md
// sections 3.3, 3.4 and 10.3. Read by TS (KO-VEC-01), Swift (PlanV2OpacityTests) and Kotlin (PlanV2OpacityTest).
//
//   node scripts/gen-opacity-vectors.mjs                 write the default output file
//   node scripts/gen-opacity-vectors.mjs --out <file>    write somewhere else
//   node scripts/gen-opacity-vectors.mjs --check         regenerate in memory, compare with the existing file, exit 1 on a difference
//
// Independent implementation: node built-ins only, never imports lib/. The output is deterministic.
//
// File layout:
//   capabilities, supportedFeatures   sorted name lists
//   plans.valid      {id, plan (JSON text), keys: per video segment, the expected wire keys or null}
//   plans.v1Ignored  {id, plan}  version 1 plans carrying `keyframes`; they parse and every segment has no keys
//   plans.invalid    {id, group, expect (error code), plan}
//   samples.exact    {id, keys, t, alpha}  dyadic grid, every implementation must match bit for bit
//   samples.approx   {id, keys, t, alpha}  irregular values, within 1e-12
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = path.join(ROOT, "modules/native-export/test-vectors/opacity-v2.json");

const args = process.argv.slice(2);
let outPath = DEFAULT_OUT;
let checkOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) outPath = path.resolve(args[++i]);
  else if (args[i] === "--check") checkOnly = true;
  else {
    console.error("usage: gen-opacity-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Reference interpolation (SPEC 3.3), written from the SPEC text
// ---------------------------------------------------------------------------------------------------------------------
const EASES = ["linear", "ease-in", "ease-out", "ease-in-out"];

function eased(name, u) {
  if (name === "linear") return u;
  if (name === "ease-in") return u * u;
  if (name === "ease-out") return u * (2 - u);
  if (name === "ease-in-out") return u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u;
  throw new Error(`unknown ease ${name}`);
}

function alphaAt(keys, t) {
  if (!Number.isFinite(t)) throw new RangeError("t");
  if (keys.length === 0) return 1;
  const first = keys[0];
  const last = keys[keys.length - 1];
  if (t <= first.t) return first.v;
  if (t >= last.t) return last.v;
  for (let i = 0; i + 1 < keys.length; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (a.t <= t && t < b.t) {
      const u = (t - a.t) / (b.t - a.t);
      const e = eased(b.ease, u);
      return a.v + (b.v - a.v) * e;
    }
  }
  throw new Error(`no interval for t=${t}`);
}

const K = (t, v, ease = "linear") => ({ prop: "opacity", t, v, ease });
const KA = [K(1, 0, "ease-out"), K(2, 1, "ease-out")];

// The literal numbers of the SPEC (KO-INT-01..04) guard the formula above.
function anchor(keys, t, want) {
  const got = alphaAt(keys, t);
  if (got !== want) {
    console.error(`generator defect: alpha(${JSON.stringify(keys)}, ${t}) = ${got}, SPEC says ${want}`);
    process.exit(1);
  }
}
[[0.5, 0], [1, 0], [1.25, 0.4375], [1.5, 0.75], [1.75, 0.9375], [2, 1], [2.5, 1]].forEach(([t, w]) => anchor(KA, t, w));
[
  ["linear", [0.25, 0.5, 0.75]],
  ["ease-in", [0.0625, 0.25, 0.5625]],
  ["ease-out", [0.4375, 0.75, 0.9375]],
  ["ease-in-out", [0.125, 0.5, 0.875]],
].forEach(([ease, wants]) => [0.25, 0.5, 0.75].forEach((t, i) => anchor([K(0, 0), K(1, 1, ease)], t, wants[i])));
anchor([K(0, 0, "ease-in"), K(2, 1, "linear")], 1, 0.5);
anchor([K(0, 0, "linear"), K(2, 1, "ease-in")], 1, 0.25);
const THREE_KEYS = [K(0, 1), K(1, 0), K(2, 1, "ease-in")];
anchor(THREE_KEYS, 0.5, 0.5);
anchor(THREE_KEYS, 1, 0);
anchor(THREE_KEYS, 1.5, 0.25);

// ---------------------------------------------------------------------------------------------------------------------
// Plan texts. Assembled as text so that overflowing numbers and malformed values can be expressed.
// ---------------------------------------------------------------------------------------------------------------------
const output =
  `{"width":1280,"height":720,"videoBitrate":4000000,"audioBitrate":128000,"fps":30,"videoCodec":"h264",` +
  `"audioSampleRate":48000,"audioChannels":2,"durationSec":3,"background":[0,0,0,1]}`;

const wire = (keys) => JSON.stringify(keys);

/** `keyframes` and `geom` are raw JSON texts; undefined leaves the member out. */
function seg({ id = "c1", start = 1, end = 3, geom, keyframes, extra = "" } = {}) {
  let t = `{"clipId":"${id}","uri":"file:///white.mp4","start":${start},"end":${end},"sourceIn":0,"sourceOut":${end - start},"speed":1,"fit":"contain"`;
  if (geom !== undefined) t += `,"geom":${geom}`;
  if (keyframes !== undefined) t += `,"keyframes":${keyframes}`;
  return `${t}${extra}}`;
}

function audioSeg(extra = "") {
  return `{"uri":"file:///white.mp4","start":1,"end":3,"sourceIn":0,"sourceOut":2,"speed":1,"gain":1,"preservePitch":true${extra}}`;
}

function plan({ version = 2, requires, segments, audio = [], rootExtra = "" }) {
  let t = `{"version":${version}`;
  if (requires) t += `,"requires":${JSON.stringify(requires)}`;
  const audioLayers = audio.length ? `[{"id":"v1","kind":"clip","segments":[${audio.join(",")}]}]` : "[]";
  t += `,"output":${output},"videoLayers":[{"id":"v1","segments":[${segments.join(",")}]}],"audioLayers":${audioLayers},"texts":[]`;
  return `${t}${rootExtra}}`;
}

const OPACITY = ["key.opacity"];
const FLIP = `{"flipH":true}`;

const valid = [];
function addValid(id, segments, keys, requires = OPACITY, extra = {}) {
  valid.push({ id, plan: plan({ requires, segments, version: requires ? 2 : 1, ...extra }), keys });
}

addValid("canonical", [seg({ keyframes: wire(KA) })], [KA]);
addValid("canonical_with_audio", [seg({ keyframes: wire(KA) })], [KA], OPACITY, { audio: [audioSeg()] });
addValid(
  "mixed_segments",
  [seg({ id: "A", start: 0, end: 1 }), seg({ id: "B", keyframes: wire(KA) })],
  [null, KA],
);
addValid("single_key", [seg({ keyframes: wire([K(0, 0.5)]) })], [[K(0, 0.5)]]);
const allOnes = [K(1, 1), K(2, 1)];
addValid("all_ones", [seg({ keyframes: wire(allOnes) })], [allOnes]);
const boundaries = [K(0, 0), K(86400, 1)];
addValid("boundaries", [seg({ keyframes: wire(boundaries) })], [boundaries]);
const eases = EASES.map((ease, i) => K(1 + i * 0.5, i % 2, ease));
addValid("four_eases", [seg({ keyframes: wire(eases) })], [eases]);
const many = (count) => Array.from({ length: count }, (_, i) => K(i / 128, (i % 5) / 4));
addValid("keys_256", [seg({ keyframes: wire(many(256)) })], [many(256)]);
addValid("with_geom_flip", [seg({ geom: FLIP, keyframes: wire(KA) })], [KA], ["geom.flip", "key.opacity"]);
// Plans that do not use key.opacity.
valid.push({ id: "no_keys_v1", plan: plan({ version: 1, segments: [seg()] }), keys: [null] });
addValid("no_keys_v2_geom", [seg({ geom: FLIP })], [null], ["geom.flip"]);

// SPEC 3.4 first row: version 1 ignores `keyframes`, whatever it holds.
const v1Ignored = [
  { id: "v1_well_formed", plan: plan({ version: 1, segments: [seg({ keyframes: wire(KA) })] }) },
  { id: "v1_not_an_array", plan: plan({ version: 1, segments: [seg({ keyframes: `"broken"` })] }) },
  { id: "v1_null", plan: plan({ version: 1, segments: [seg({ keyframes: "null" })] }) },
  { id: "v1_wrong_prop", plan: plan({ version: 1, segments: [seg({ keyframes: `[{"prop":"scale"}]` })] }) },
];

const invalid = [];
function bad(id, group, text, expect = "E_PLAN_INVALID") {
  invalid.push({ id, group, expect, plan: text });
}

// Unknown feature names come before every other check.
bad("future_feature", "unknown-feature", plan({ requires: ["key.scale"], segments: [seg()] }), "E_PLAN_VERSION");
bad(
  "future_feature_with_broken_keyframes",
  "unknown-feature",
  plan({ requires: ["key.scale"], segments: [seg({ keyframes: `"broken"` })] }),
  "E_PLAN_VERSION",
);
bad(
  "future_and_known_feature_with_broken_keyframes",
  "unknown-feature",
  plan({ requires: ["key.opacity", "key.scale"], segments: [seg({ keyframes: "[]" })] }),
  "E_PLAN_VERSION",
);

// `requires` must match the use exactly.
bad(
  "keyframes_without_requires",
  "requires-mismatch",
  plan({ requires: ["geom.flip"], segments: [seg({ geom: FLIP, keyframes: wire(KA) })] }),
);
bad("requires_without_keyframes", "requires-mismatch", plan({ requires: OPACITY, segments: [seg()] }));
bad(
  "requires_extra_opacity",
  "requires-mismatch",
  plan({ requires: ["geom.flip", "key.opacity"], segments: [seg({ geom: FLIP })] }),
);

bad(
  "keyframes_on_audio",
  "audio",
  plan({ requires: OPACITY, segments: [seg({ keyframes: wire(KA) })], audio: [audioSeg(`,"keyframes":${wire(KA)}`)] }),
);

// A first, valid keyed segment keeps `requires` truthful, so only the second segment can be the reason.
const withBroken = (keyframes) =>
  plan({
    requires: OPACITY,
    segments: [seg({ id: "ok", start: 0, end: 1, keyframes: wire([K(0, 0)]) }), seg({ id: "bad", keyframes })],
  });

bad("keyframes_null", "array", withBroken("null"));
bad("keyframes_object", "array", withBroken("{}"));
bad("keyframes_string", "array", withBroken(`"opacity"`));
bad("keyframes_number", "array", withBroken("1"));
bad("keyframes_false", "array", withBroken("false"));
bad("keyframes_empty", "array", withBroken("[]"));
bad("keys_257", "array", withBroken(wire(many(257))));

const GOOD = { prop: `"opacity"`, t: "1", v: "0.5", ease: `"linear"` };
/** One key object as text. A null member is removed; `extra` appends raw members. */
function keyText(parts = {}, extra = "") {
  const p = { ...GOOD, ...parts };
  const members = Object.entries(p).filter(([, v]) => v !== null).map(([k, v]) => `"${k}":${v}`);
  if (extra) members.push(extra);
  return `{${members.join(",")}}`;
}
const one = (parts, extra) => withBroken(`[${keyText(parts, extra)}]`);

bad("element_number", "element", withBroken("[1]"));
bad("element_null", "element", withBroken("[null]"));
bad("element_string", "element", withBroken(`["opacity"]`));
bad("element_array", "element", withBroken(`[[${keyText()}]]`));
bad("element_empty_object", "element", withBroken("[{}]"));
bad("second_element_broken", "element", withBroken(`[${keyText()},null]`));
bad("missing_prop", "element", one({ prop: null }));
bad("missing_t", "element", one({ t: null }));
bad("missing_v", "element", one({ v: null }));
bad("missing_ease", "element", one({ ease: null }));
bad("extra_member_id", "element", one({}, `"id":"kf_1"`));

bad("prop_scale", "prop", one({ prop: `"scale"` }));
bad("prop_capitalized", "prop", one({ prop: `"Opacity"` }));
bad("prop_null", "prop", one({ prop: "null" }));
bad("prop_number", "prop", one({ prop: "1" }));

bad("t_string", "t", one({ t: `"1"` }));
bad("t_null", "t", one({ t: "null" }));
bad("t_boolean", "t", one({ t: "true" }));
bad("t_overflow", "t", one({ t: "1e999" }));
bad("t_negative_overflow", "t", one({ t: "-1e999" }));
bad("t_negative", "t", one({ t: "-0.5" }));
bad("t_above_limit", "t", one({ t: "86400.5" }));
bad("t_equal_to_previous", "t", withBroken(`[${keyText({ t: "1" })},${keyText({ t: "1" })}]`));
bad("t_decreasing", "t", withBroken(`[${keyText({ t: "2" })},${keyText({ t: "1" })}]`));

bad("v_string", "v", one({ v: `"0.5"` }));
bad("v_null", "v", one({ v: "null" }));
bad("v_boolean", "v", one({ v: "true" }));
bad("v_overflow", "v", one({ v: "1e999" }));
bad("v_negative", "v", one({ v: "-0.01" }));
bad("v_above_one", "v", one({ v: "1.01" }));

bad("ease_capitalized", "ease", one({ ease: `"Linear"` }));
bad("ease_empty", "ease", one({ ease: `""` }));
bad("ease_null", "ease", one({ ease: "null" }));
bad("ease_unknown", "ease", one({ ease: `"bounce"` }));
bad("ease_number", "ease", one({ ease: "1" }));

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
    plan({ requires: OPACITY, segments: [seg({ keyframes: wire(KA), extra: `,"${name}":${value}` })] }),
  );
}
bad(
  "reserved_root_adjustments",
  "reserved",
  plan({ requires: OPACITY, segments: [seg({ keyframes: wire(KA) })], rootExtra: `,"adjustments":[]` }),
);

// ---------------------------------------------------------------------------------------------------------------------
// Samples
// ---------------------------------------------------------------------------------------------------------------------
const exact = [];
const addExact = (id, keys, t) => exact.push({ id, keys, t, alpha: alphaAt(keys, t) });

for (const t of [0.5, 1, 1.25, 1.5, 1.75, 2, 2.5]) addExact(`canonical_t${t}`, KA, t);
// Times on multiples of 0.125, values on multiples of 0.25, u on multiples of 0.25.
for (const ease of EASES) {
  for (const [from, to] of [[0, 1], [1, 0], [0.25, 0.75], [0.75, 0.25]]) {
    for (const span of [1, 2]) {
      const keys = [K(1, from), K(1 + span, to, ease)];
      const times = [0.875, 1, 1 + span * 0.25, 1 + span * 0.5, 1 + span * 0.75, 1 + span, 1 + span + 0.125];
      for (const t of times) addExact(`${ease}_${from}to${to}_span${span}_t${t}`, keys, t);
    }
  }
}
for (const t of [-5, 0, 0.5, 1, 1.5, 2, 9]) addExact(`three_keys_t${t}`, THREE_KEYS, t);
for (const t of [0, 3, 9]) addExact(`single_key_t${t}`, [K(3, 0.25)], t);
addExact("empty_keys", [], 1);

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
const random = prng(0x6f706163);
const approx = [];
for (let group = 0; group < 60; group++) {
  const keys = [];
  let t = random() * 3;
  const count = 2 + Math.floor(random() * 5);
  for (let i = 0; i < count; i++) {
    keys.push(K(t, random(), EASES[Math.floor(random() * 4)]));
    t += 0.05 + random() * 1.7;
  }
  for (let i = 0; i < 4; i++) {
    const a = Math.floor(random() * (count - 1));
    const at = keys[a].t + random() * (keys[a + 1].t - keys[a].t);
    approx.push({ id: `random_${group}_${i}`, keys, t: at, alpha: alphaAt(keys, at) });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------
const ids = [...valid, ...v1Ignored, ...invalid].map((p) => p.id);
if (new Set(ids).size !== ids.length) {
  console.error("generator defect: duplicate plan id");
  process.exit(1);
}
// Every valid plan text is JSON and its keyframes are the expected ones.
for (const entry of valid) {
  const got = JSON.parse(entry.plan).videoLayers[0].segments.map((s) => s.keyframes ?? null);
  if (JSON.stringify(got) !== JSON.stringify(entry.keys)) {
    console.error(`generator defect: ${entry.id}: plan text and expected keys differ`);
    process.exit(1);
  }
}

const file = {
  schema: 1,
  source: ".omc/plans/keyframe-opacity-preview-spec.md sections 3.3, 3.4 and 10.3, generated by scripts/gen-opacity-vectors.mjs (node built-ins only, never lib/)",
  supportedFeatures: ["geom.crop", "geom.flip"],
  capabilities: ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"],
  plans: { valid, v1Ignored, invalid },
  samples: { exact, approx },
};
const text = `${JSON.stringify(file, null, 2)}\n`;
const summary = `${valid.length} valid, ${v1Ignored.length} v1, ${invalid.length} invalid, ${exact.length} exact, ${approx.length} approx`;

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
