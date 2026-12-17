#!/usr/bin/env node
// Generates modules/native-export/test-vectors/look-v2.json (RenderPlan v2 slice 2, look.lut33, SPEC §6.1 and §6.5).
//
//   node scripts/gen-look-vectors.mjs                       write the default output file
//   node scripts/gen-look-vectors.mjs --out <file>          write somewhere else
//   node scripts/gen-look-vectors.mjs --check               regenerate in memory, compare with the existing file, exit 1 on a difference
//   node scripts/gen-look-vectors.mjs --raw-dir <dir>       also write <NAME>.bin (raw 107,811-byte tables) and SHA256SUMS, so
//                                                           (cd <dir> && shasum -a 256 -c SHA256SUMS) is the independent hash check
//
// Test-author code. It never imports anything from lib/ (so lib/engine/lut.ts cannot influence the vectors) and uses node
// builtins only. Every number a SPEC table states is asserted below; a mismatch aborts with "SPEC DEFECT", writing nothing.
//
// File layout (consumed by __tests__/engine-lut-golden.test.ts, __tests__/render-plan-v2-look.test.ts,
// PlanV2LookTests.swift and PlanV2LookTest.kt):
//   blobs  { IDENT, DIR, INV, WARM40: {id, data}, V1..V9: {id} }
//   parse  54 vectors LV-01.. with plan TEMPLATES. Placeholders, expanded by every harness:
//            {{X.id}} {{X.ID}} {{X.data}} {{X.data:drop4}} {{X.data:add4}} {{X.data:set(i,c)}}
//          V1..V9 only have .id; their data is {{IDENT.data:set(0,B)}} .. {{IDENT.data:set(0,J)}}.
//   codec  expectations for LutCodec.decode / media3Pixels / cubeData
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.resolve(here, "..", "modules", "native-export", "test-vectors", "look-v2.json");

// ---------------------------------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------------------------------
const args = process.argv.slice(2);
let outPath = DEFAULT_OUT;
let rawDir = null;
let checkOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) outPath = path.resolve(args[++i]);
  else if (args[i] === "--raw-dir" && args[i + 1]) rawDir = path.resolve(args[++i]);
  else if (args[i] === "--check") checkOnly = true;
  else {
    console.error("usage: gen-look-vectors.mjs [--out <file>] [--check] [--raw-dir <dir>]");
    process.exit(2);
  }
}

function defect(message) {
  console.error(`SPEC DEFECT: ${message}`);
  process.exit(1);
}
function same(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    defect(`${label}: SPEC says ${JSON.stringify(expected)} but the SPEC formula gives ${JSON.stringify(actual)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Blobs (SPEC §6.1). Bytes are stored at ((b*33+g)*33+r)*3, R fastest.
// ---------------------------------------------------------------------------------------------------------------------
const SIZE = 33;
const BYTES = SIZE ** 3 * 3; // 107,811
const CHARS = (BYTES / 3) * 4; // 143,748
const N = (k) => Math.floor((255 * k + 16) / 32);

function build(rgbOf) {
  const out = Buffer.alloc(BYTES);
  let i = 0;
  for (let b = 0; b < SIZE; b++) {
    for (let g = 0; g < SIZE; g++) {
      for (let r = 0; r < SIZE; r++) {
        const [R, G, B] = rgbOf(r, g, b);
        out[i++] = R;
        out[i++] = G;
        out[i++] = B;
      }
    }
  }
  return out;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const toBase64 = (bytes) => Buffer.from(bytes).toString("base64");

const raw = {
  IDENT: build((r, g, b) => [N(r), N(g), N(b)]),
  DIR: build((r, g, b) => [N(b), 96 + (N(r) >> 1), 32 + (N(g) >> 1)]),
  INV: build((r, g, b) => [255 - N(r), 255 - N(g), 255 - N(b)]),
  WARM40: build((r, g, b) => [
    Math.floor((1173 * r + 3344) / 160),
    Math.floor((1173 * g + 2384) / 160),
    Math.floor((1173 * b + 720) / 160),
  ]),
};

const blobs = {};
for (const [name, bytes] of Object.entries(raw)) {
  if (bytes.length !== BYTES) defect(`${name}: ${bytes.length} bytes, expected ${BYTES}`);
  const data = toBase64(bytes);
  if (data.length !== CHARS || data.includes("=")) defect(`${name}: Base64 must be ${CHARS} characters without padding`);
  blobs[name] = { id: sha256(bytes), data };
}

// V1..V9: IDENT with character 0 replaced by B..J. The id is the hash of the bytes that mutated text decodes to.
const MUTANT_CHARS = "BCDEFGHIJ";
for (let k = 1; k <= 9; k++) {
  const data = MUTANT_CHARS[k - 1] + blobs.IDENT.data.slice(1);
  const bytes = Buffer.from(data, "base64");
  if (bytes.length !== BYTES || toBase64(bytes) !== data) defect(`V${k}: mutated text is not a canonical table`);
  blobs[`V${k}`] = { id: sha256(bytes) };
  raw[`V${k}`] = bytes;
}

// Anchors stated by the SPEC.
const nodeAt = (bytes, r, g, b) => {
  const i = ((b * SIZE + g) * SIZE + r) * 3;
  return [bytes[i], bytes[i + 1], bytes[i + 2]];
};
same([...raw.IDENT.subarray(0, 9)], [0, 0, 0, 8, 0, 0, 16, 0, 0], "IDENT bytes 0..8");
same([blobs.IDENT.data.slice(0, 12), blobs.IDENT.data.slice(-4)], ["AAAACAAAEAAA", "////"], "IDENT Base64 begin/end");
same([blobs.DIR.data.slice(0, 8), blobs.DIR.data.slice(-4)], ["AGAgAGQg", "/9+f"], "DIR Base64 begin/end");
same([blobs.INV.data.slice(0, 8), blobs.INV.data.slice(-4)], ["////9///", "AAAA"], "INV Base64 begin/end");
same([blobs.WARM40.data.slice(0, 8), blobs.WARM40.data.slice(-4)], ["FA4EHA4E", "//nv"], "WARM40 Base64 begin/end");
same(nodeAt(raw.DIR, 32, 0, 0), [0, 223, 32], "DIR node (32,0,0)");
same(nodeAt(raw.DIR, 0, 32, 0), [0, 96, 159], "DIR node (0,32,0)");
same(nodeAt(raw.DIR, 0, 0, 32), [255, 96, 32], "DIR node (0,0,32)");
same(nodeAt(raw.DIR, 16, 8, 4), [32, 160, 64], "DIR node (16,8,4)");
same(nodeAt(raw.DIR, 32, 32, 32), [255, 223, 159], "DIR node (32,32,32)");
same(Object.values(blobs).map((b) => b.id).length, 13, "number of blob ids");
if (new Set(Object.values(blobs).map((b) => b.id)).size !== 13) defect("the 13 ids are not distinct");
if (!/[a-f]/.test(blobs.DIR.id)) defect("DIR.id must contain a letter (needed by the uppercase-id vector LV-35)");
for (const [name, blob] of Object.entries(blobs)) if (!/^[0-9a-f]{64}$/.test(blob.id)) defect(`${name}: id is not lowercase hex`);

if (rawDir) {
  mkdirSync(rawDir, { recursive: true });
  let sums = "";
  for (const name of Object.keys(raw)) {
    writeFileSync(path.join(rawDir, `${name}.bin`), raw[name]);
    sums += `${blobs[name].id}  ${name}.bin\n`;
  }
  writeFileSync(path.join(rawDir, "SHA256SUMS"), sums);
}

// ---------------------------------------------------------------------------------------------------------------------
// Plan templates. All text is assembled by hand (not JSON.stringify of an object) so that duplicate members and
// deliberately malformed values can be expressed. Key order is the canonical JS order of SPEC §1.
// ---------------------------------------------------------------------------------------------------------------------
const L = (name) => `{{${name}.id}}`;
const D = (name, mod) => `{{${name}.data${mod ? `:${mod}` : ""}}}`;
const lookOf = (name) => `{"lutId":"${L(name)}"}`;

const output = (fps = 30) =>
  `{"width":1280,"height":720,"fps":${fps},"videoCodec":"h264","videoBitrate":4000000,"audioBitrate":128000,` +
  `"audioSampleRate":48000,"audioChannels":2,"durationSec":1,"background":[0,0,0,1]}`;

const C_GEOM = `{"crop":{"t":0.1,"r":0.2,"b":0.3,"l":0.35},"flipH":true}`;

function seg({ id = "c1", start = 0, end = 1, geom, look, extra = "" } = {}) {
  let t = `{"clipId":"${id}","uri":"file:///c1.mp4","start":${start},"end":${end},"sourceIn":0,"sourceOut":${end - start},"speed":1,"fit":"contain"`;
  if (geom !== undefined) t += `,"geom":${geom}`;
  if (look !== undefined) t += `,"look":${look}`;
  return `${t}${extra}}`;
}

// An entry in canonical key order: size, format, data. `parts` lets a vector replace or remove one member.
function entryText(parts) {
  const p = { size: "33", format: '"u8rgb"', data: `"${D("DIR")}"`, ...parts };
  const members = [];
  for (const key of ["size", "format", "data"]) if (p[key] !== null) members.push(`"${key}":${p[key]}`);
  if (p.extra) members.push(p.extra);
  return `{${members.join(",")}}`;
}
const entryOf = (name, mod) => entryText({ data: `"${D(name, mod)}"` });
const members = (pairs) => `{${pairs.map(([key, value]) => `"${key}":${value}`).join(",")}}`;

function plan({ version = 2, requires, fps = 30, segments, audio = "[]", luts, rootExtra = "" }) {
  let t = `{"version":${version}`;
  if (requires) t += `,"requires":${JSON.stringify(requires)}`;
  t += `,"output":${output(fps)},"videoLayers":[{"id":"video","segments":[${segments.join(",")}]}],"audioLayers":${audio},"texts":[]`;
  if (luts !== undefined) t += `,"luts":${luts}`;
  return `${t}${rootExtra}}`;
}

const LUT = ["look.lut33"];
// ids ascending, as the JS builder emits them (the native does not require it; LV-07 reverses it).
const byId = (names) => [...names].sort((a, b) => (blobs[a].id < blobs[b].id ? -1 : 1));
const lutsAscending = (names) => members(byId(names).map((n) => [L(n), entryOf(n)]));
const lutsDescending = (names) => members(byId(names).reverse().map((n) => [L(n), entryOf(n)]));
const isMutant = (name) => /^V[1-9]$/.test(name);
const expectedLut = (name) =>
  isMutant(name)
    ? { id: L(name), data: D("IDENT", `set(0,${MUTANT_CHARS[Number(name.slice(1)) - 1]})`) }
    : { id: L(name), data: D(name) };
const vEntry = (k) => entryOf("IDENT", `set(0,${MUTANT_CHARS[k - 1]})`);

const single = (name, extra = {}) =>
  plan({ requires: LUT, segments: [seg({ look: lookOf(name) })], luts: members([[L(name), entryOf(name)]]), ...extra });

const vectors = [];
const add = (id, note, planText, expect, extra = {}) => vectors.push({ id, note, plan: planText, expect, ...extra });
const ok = (looks, luts) => ({ looks, luts: luts.map(expectedLut) });

// --- valid plans ---
add("LV-01", "v2, all three features, crop C + flipH, look WARM40. Must equal the JS plan of XV-02 (text and structure).",
  plan({
    requires: ["geom.crop", "geom.flip", "look.lut33"],
    segments: [seg({ geom: C_GEOM, look: lookOf("WARM40") })],
    luts: members([[L("WARM40"), entryOf("WARM40")]]),
  }), "ok", ok([L("WARM40")], ["WARM40"]));
add("LV-02", "v2, look DIR", single("DIR"), "ok", ok([L("DIR")], ["DIR"]));
add("LV-03", "three segments: DIR, INV, none (third look is nil); luts ascending by id",
  plan({
    requires: LUT,
    segments: [seg({ id: "c1", start: 0, end: 0.25, look: lookOf("DIR") }), seg({ id: "c2", start: 0.25, end: 0.5, look: lookOf("INV") }), seg({ id: "c3", start: 0.5, end: 1 })],
    luts: lutsAscending(["DIR", "INV"]),
  }), "ok", ok([L("DIR"), L("INV"), null], ["DIR", "INV"]));
add("LV-04", "two segments sharing DIR",
  plan({
    requires: LUT,
    segments: [seg({ id: "c1", start: 0, end: 0.5, look: lookOf("DIR") }), seg({ id: "c2", start: 0.5, end: 1, look: lookOf("DIR") })],
    luts: members([[L("DIR"), entryOf("DIR")]]),
  }), "ok", ok([L("DIR"), L("DIR")], ["DIR"]));
add("LV-05", "v2, look IDENT (an identity table is still a valid table)", single("IDENT"), "ok", ok([L("IDENT")], ["IDENT"]));
add("LV-06", "v1 stays open-world: root luts:5 and segment look {lutId:\"x\"} are ignored, look nil, no luts",
  plan({ version: 1, segments: [seg({ look: `{"lutId":"x"}` })], luts: "5" }), "ok", ok([null], []));
add("LV-07", "same as LV-03 with the luts members in reverse text order",
  plan({
    requires: LUT,
    segments: [seg({ id: "c1", start: 0, end: 0.25, look: lookOf("DIR") }), seg({ id: "c2", start: 0.25, end: 0.5, look: lookOf("INV") }), seg({ id: "c3", start: 0.5, end: 1 })],
    luts: lutsDescending(["DIR", "INV"]),
  }), "ok", ok([L("DIR"), L("INV"), null], ["DIR", "INV"]));
add("LV-08", "duplicate luts member: {} first, then the valid entry. The last duplicate is effective (both parsers)",
  plan({ requires: LUT, segments: [seg({ look: lookOf("DIR") })], luts: members([[L("DIR"), "{}"], [L("DIR"), entryOf("DIR")]]) }),
  "ok", ok([L("DIR")], ["DIR"]));
const eight = Array.from({ length: 8 }, (_, k) => k + 1);
add("LV-09", "eight segments, eight luts members V1..V8 (the limit)",
  plan({
    requires: LUT,
    segments: eight.map((k) => seg({ id: `c${k}`, start: (k - 1) * 0.125, end: k * 0.125, look: lookOf(`V${k}`) })),
    luts: members(eight.map((k) => [L(`V${k}`), vEntry(k)])),
  }), "ok", ok(eight.map((k) => L(`V${k}`)), eight.map((k) => `V${k}`)));

// --- unknown features: E_PLAN_VERSION wins over every later check ---
add("LV-10", "requires look.lut (the name PV-14/PV-17/RG-10 lock as unknown); everything else is a valid LUT plan",
  plan({ requires: ["look.lut"], segments: [seg({ look: lookOf("DIR") })], luts: members([[L("DIR"), entryOf("DIR")]]) }), "E_PLAN_VERSION");
add("LV-11", "requires look.lut33 + look.vignette (declaration-only feature, no native lists it); LUT valid",
  plan({ requires: ["look.lut33", "look.vignette"], segments: [seg({ look: lookOf("DIR") })], luts: members([[L("DIR"), entryOf("DIR")]]) }), "E_PLAN_VERSION");
add("LV-12", "requires look.sharpness only", plan({ requires: ["look.sharpness"], segments: [seg()] }), "E_PLAN_VERSION");
add("LV-13", "requires look.lut33 + zzz with a bad hash: the unknown feature is reported first",
  plan({ requires: ["look.lut33", "zzz"], segments: [seg({ look: lookOf("DIR") })], luts: members([[L("DIR"), entryText({ data: `"${D("DIR", "set(0,B)")}"` })]]) }), "E_PLAN_VERSION");

// --- requires versus use ---
add("LV-20", "look.lut33 declared but no segment has a look", plan({ requires: LUT, segments: [seg()] }), "E_PLAN_INVALID");
add("LV-21", "a look is used but only geom.flip is declared",
  plan({ requires: ["geom.flip"], segments: [seg({ geom: `{"flipH":true}`, look: lookOf("DIR") })], luts: members([[L("DIR"), entryOf("DIR")]]) }), "E_PLAN_INVALID");
add("LV-22", "requires not ascending: look.lut33 before geom.crop",
  plan({
    requires: ["look.lut33", "geom.crop"],
    segments: [seg({ geom: `{"crop":{"t":0.1,"r":0.2,"b":0.3,"l":0.35}}`, look: lookOf("DIR") })],
    luts: members([[L("DIR"), entryOf("DIR")]]),
  }), "E_PLAN_INVALID");
add("LV-23", "v1 plan with a requires key (any value is invalid), plus look and luts",
  plan({ version: 1, requires: LUT, segments: [seg({ look: lookOf("DIR") })], luts: members([[L("DIR"), entryOf("DIR")]]) }), "E_PLAN_INVALID");

// --- shape of look ---
const lookShape = (lookText) =>
  plan({ requires: LUT, segments: [seg({ look: lookText })], luts: members([[L("DIR"), entryOf("DIR")]]) });
add("LV-30", "look is {}", lookShape("{}"), "E_PLAN_INVALID");
add("LV-31", "look is null (key presence counts)", lookShape("null"), "E_PLAN_INVALID");
add("LV-32", "look is []", lookShape("[]"), "E_PLAN_INVALID");
add("LV-33", "look is the id string", lookShape(`"${L("DIR")}"`), "E_PLAN_INVALID");
add("LV-34", "lutId is the number 5", lookShape(`{"lutId":5}`), "E_PLAN_INVALID");
add("LV-35", "lutId is the uppercase id", lookShape(`{"lutId":"{{DIR.ID}}"}`), "E_PLAN_INVALID");
add("LV-36", "lutId has 63 characters", lookShape(`{"lutId":"${blobs.DIR.id.slice(0, 63)}"}`), "E_PLAN_INVALID");
add("LV-37", "look has an extra vignette member", lookShape(`{"lutId":"${L("DIR")}","vignette":0.3}`), "E_PLAN_INVALID");
add("LV-38", "look is the reserved v1 shape {lut33:\"x\"}", lookShape(`{"lut33":"x"}`), "E_PLAN_INVALID");
add("LV-39", "look on a v2 audio segment (key presence counts) while a video segment has a valid look",
  plan({
    requires: LUT,
    segments: [seg({ look: lookOf("DIR") })],
    audio: `[{"id":"clip","kind":"clip","segments":[{"uri":"file:///c1.mp4","start":0,"end":1,"sourceIn":0,"sourceOut":1,"speed":1,"gain":1,"preservePitch":true,"look":${lookOf("DIR")}}]}]`,
    luts: members([[L("DIR"), entryOf("DIR")]]),
  }), "E_PLAN_INVALID");
add("LV-40", "dangling lutId: the second segment names INV, luts has only DIR",
  plan({
    requires: LUT,
    segments: [seg({ id: "c1", start: 0, end: 0.5, look: lookOf("DIR") }), seg({ id: "c2", start: 0.5, end: 1, look: lookOf("INV") })],
    luts: members([[L("DIR"), entryOf("DIR")]]),
  }), "E_PLAN_INVALID");

// --- shape of luts ---
const withLuts = (lutsText) => plan({ requires: LUT, segments: [seg({ look: lookOf("DIR") })], luts: lutsText });
add("LV-50", "luts absent while look.lut33 is declared and used", plan({ requires: LUT, segments: [seg({ look: lookOf("DIR") })] }), "E_PLAN_INVALID");
add("LV-51", "luts is []", withLuts("[]"), "E_PLAN_INVALID");
add("LV-52", "luts is null", withLuts("null"), "E_PLAN_INVALID");
add("LV-53", "luts is {} (zero members)", withLuts("{}"), "E_PLAN_INVALID");
add("LV-54", "orphan member: luts has DIR and INV, only DIR is referenced", withLuts(members([[L("DIR"), entryOf("DIR")], [L("INV"), entryOf("INV")]])), "E_PLAN_INVALID");
const nine = Array.from({ length: 9 }, (_, k) => k + 1);
add("LV-55", "nine luts members, each referenced (the limit is 8)",
  plan({
    requires: LUT,
    segments: nine.map((k) => seg({ id: `c${k}`, start: (k - 1) * 0.0625, end: k * 0.0625, look: lookOf(`V${k}`) })),
    luts: members(nine.map((k) => [L(`V${k}`), vEntry(k)])),
  }), "E_PLAN_INVALID");
add("LV-56", "luts key is the lowercase word dir, not a 64-hex id", withLuts(members([["dir", entryOf("DIR")]])), "E_PLAN_INVALID");

// --- shape of an entry ---
const entryCase = (entry) => withLuts(members([[L("DIR"), entry]]));
add("LV-57", "entry missing format", entryCase(entryText({ format: null })), "E_PLAN_INVALID");
add("LV-58", "format f32rgb", entryCase(entryText({ format: '"f32rgb"' })), "E_PLAN_INVALID");
add("LV-59", "size 17", entryCase(entryText({ size: "17" })), "E_PLAN_INVALID");
add("LV-60", "size is the string \"33\"", entryCase(entryText({ size: '"33"' })), "E_PLAN_INVALID");
add("LV-61", "entry with an extra member", entryCase(entryText({ extra: '"extra":1' })), "E_PLAN_INVALID");
add("LV-62", "entry is null", entryCase("null"), "E_PLAN_INVALID");
add("LV-63", "data is the number 5", entryCase(entryText({ data: "5" })), "E_PLAN_INVALID");

// --- data ---
const dataCase = (text) => entryCase(entryText({ data: text }));
add("LV-70", "data dropped by 4 characters", dataCase(`"${D("DIR", "drop4")}"`), "E_PLAN_INVALID");
add("LV-71", "data with 4 characters appended", dataCase(`"${D("DIR", "add4")}"`), "E_PLAN_INVALID");
add("LV-72", "data is the empty string", dataCase(`""`), "E_PLAN_INVALID");
add("LV-73", "correct length, last character is =", dataCase(`"${D("DIR", "set(143747,=)")}"`), "E_PLAN_INVALID");
add("LV-74", "correct length, character 10 is - (URL-safe alphabet)", dataCase(`"${D("DIR", "set(10,-)")}"`), "E_PLAN_INVALID");
add("LV-75", "correct length, character 10 is a space", dataCase(`"${D("DIR", "set(10, )")}"`), "E_PLAN_INVALID");

// --- hash ---
add("LV-76", "valid alphabet and length but character 0 changed to B: the hash no longer matches the key",
  withLuts(members([[L("DIR"), entryText({ data: `"${D("DIR", "set(0,B)")}"` })]])), "E_PLAN_INVALID");
add("LV-77", "DIR id over INV data", withLuts(members([[L("DIR"), entryOf("INV")]])), "E_PLAN_INVALID");
add("LV-78", "duplicate luts member: the valid entry first, then {} (the last one is effective)",
  withLuts(members([[L("DIR"), entryOf("DIR")], [L("DIR"), "{}"]])), "E_PLAN_INVALID");

// --- reserved keys and old rules still apply next to a valid look ---
add("LV-80", "valid look with fps 25", single("DIR", { fps: 25 }), "E_PLAN_INVALID");
add("LV-81", "valid look with segment kind still (reserved key)",
  plan({ requires: LUT, segments: [seg({ look: lookOf("DIR"), extra: ',"kind":"still"' })], luts: members([[L("DIR"), entryOf("DIR")]]) }), "E_PLAN_INVALID");
add("LV-82", "valid look with the reserved root key adjustments",
  plan({ requires: LUT, segments: [seg({ look: lookOf("DIR") })], luts: members([[L("DIR"), entryOf("DIR")]]), rootExtra: ',"adjustments":{}' }), "E_PLAN_INVALID");

if (vectors.length !== 54) defect(`expected 54 parse vectors, built ${vectors.length}`);
if (new Set(vectors.map((v) => v.id)).size !== 54) defect("duplicate vector ids");

// ---------------------------------------------------------------------------------------------------------------------
// Codec expectations (SPEC §6.5). Derived from the raw tables, then checked against the constants the SPEC prints.
// ---------------------------------------------------------------------------------------------------------------------
const wireOffset = (r, g, b) => ((b * SIZE + g) * SIZE + r) * 3;
const dirWire = [[32, 0, 0], [0, 32, 0], [0, 0, 32], [16, 8, 4]].map(([r, g, b]) => ({
  offset: wireOffset(r, g, b),
  rgb: nodeAt(raw.DIR, r, g, b),
}));
same(dirWire.map((e) => e.offset), [96, 3168, 104544, 13908], "DIR wire offsets");
same(dirWire.map((e) => e.rgb), [[0, 223, 32], [0, 96, 159], [255, 96, 32], [32, 160, 64]], "DIR wire colours");

// media3Pixels index = (r*33+g)*33+b, value 0xFF<<24 | R<<16 | G<<8 | B of the OUTPUT colour.
const media3 = [0, 32, 1056, 17692, 34848, 35936].map((index) => {
  const b = index % SIZE;
  const g = Math.floor(index / SIZE) % SIZE;
  const r = Math.floor(index / (SIZE * SIZE));
  const [R, G, B] = nodeAt(raw.DIR, r, g, b);
  const argb = (((0xff << 24) | (R << 16) | (G << 8) | B) >>> 0).toString(16).toUpperCase().padStart(8, "0");
  return { blob: "DIR", index, argb };
});
same(media3.map((e) => e.argb), ["FF006020", "FFFF6020", "FF00609F", "FF20A040", "FF00DF20", "FFFFDF9F"], "media3Pixels(DIR)");

// cubeData: RGBA floats, R fastest, 4 values per node; index of the first value of a node.
const cube = [[32, 0, 0], [0, 0, 32]].map(([r, g, b]) => ({
  blob: "DIR",
  index: ((b * SIZE + g) * SIZE + r) * 4,
  rgb: nodeAt(raw.DIR, r, g, b),
}));
same(cube.map((e) => e.index), [128, 139392], "cubeData(DIR) indices");
same(cube.map((e) => e.rgb), [[0, 223, 32], [255, 96, 32]], "cubeData(DIR) colours");

const codec = {
  note: "SPEC section 6.5 codec vectors. Placeholders as in the parse vectors.",
  identHead: [...raw.IDENT.subarray(0, 9)],
  dirWire,
  media3,
  cube,
  cubeCount: SIZE ** 3 * 4,
  media3Count: SIZE ** 3,
  decodeOk: ["IDENT", "DIR", "INV", "WARM40"].map((name) => ({ blob: name, id: L(name), data: D(name) })),
  decodeFail: [
    { name: "drop4", id: L("DIR"), data: D("DIR", "drop4") },
    { name: "equals", id: L("DIR"), data: D("DIR", "set(143747,=)") },
    { name: "idMismatch", id: L("DIR"), data: D("INV") },
  ],
};

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------
const file = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-lut-spec.md sections 6.1 and 6.5, generated by scripts/gen-look-vectors.mjs (node:crypto only, never lib/engine)",
  supportedFeatures: ["geom.crop", "geom.flip"],
  capabilities: ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"],
  lut: { size: SIZE, bytes: BYTES, chars: CHARS, maxMembers: 8 },
  blobs,
  codec,
  parse: vectors,
};
const text = `${JSON.stringify(file, null, 2)}\n`;

if (checkOnly) {
  const existing = existsSync(outPath) ? readFileSync(outPath, "utf8") : null;
  if (existing !== text) {
    console.error(`${outPath} ${existing === null ? "does not exist" : "differs from the regenerated vectors"}`);
    process.exit(1);
  }
  console.log(`ok: ${outPath} matches (${vectors.length} parse vectors)`);
} else {
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, text);
  console.log(`wrote ${outPath} (${text.length} bytes, ${vectors.length} parse vectors)`);
  for (const name of Object.keys(blobs)) console.log(`${blobs[name].id}  ${name}`);
}
