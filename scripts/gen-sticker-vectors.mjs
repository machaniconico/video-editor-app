#!/usr/bin/env node
// Shared test vectors for the sticker overlay (overlay.sticker). SPEC .omc/plans/render-plan-v2-overlay-sticker-spec.md
// sections 4, 5, 8, 9 and 11. Read by TS (ST-B-15), Swift (PlanV2StickerTests) and Kotlin (PlanV2StickerTest).
//
//   node scripts/gen-sticker-vectors.mjs                 write the default output file
//   node scripts/gen-sticker-vectors.mjs --out <file>    write somewhere else
//   node scripts/gen-sticker-vectors.mjs --check         regenerate in memory, compare with the existing file, exit 1 on a difference
//
// Independent implementation: node built-ins only, never imports lib/. The output is deterministic.
//
// File layout (SPEC 11):
//   supportedFeatures, capabilities   sorted name lists
//   limits                            maxCount, maxEmojiUnits, maxIdUnits, minScale, maxScale, maxSizePx, maxRasterSide
//   plans.valid      {id, plan (JSON text), stickers: expected StickerLayer list in the wire names of SPEC 4.2}
//   plans.v1Ignored  {id, plan}  version 1 plans carrying `stickers`; they parse and `stickers` is empty
//   plans.invalid    {id, group, expect (error code), plan}
//   points           {id, x, y, boxWidth, boxHeight, scale, rotationDeg, u, v, px, py}  tolerance 1e-9
//   raster           {boxWidth, boxHeight, scale, rasterScale}                           tolerance 1e-12
//   windows          {start, end, timeUs, visible}
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = path.join(ROOT, "modules/native-export/test-vectors/sticker-v2.json");

const args = process.argv.slice(2);
let outPath = DEFAULT_OUT;
let checkOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) outPath = path.resolve(args[++i]);
  else if (args[i] === "--check") checkOnly = true;
  else {
    console.error("usage: gen-sticker-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

function defect(message) {
  console.error(`generator defect: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------------------------------
// Contract constants (SPEC 4.1, 8.3, 10)
// ---------------------------------------------------------------------------------------------------------------------
const CAPABILITIES = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const SUPPORTED = ["geom.crop", "geom.flip"];
const LIMITS = { maxCount: 64, maxEmojiUnits: 64, maxIdUnits: 128, minScale: 0.1, maxScale: 10, maxSizePx: 4096, maxRasterSide: 1024 };
const STICKER_KEYS = ["id", "emoji", "start", "end", "x", "y", "sizePx", "scale", "rotationDeg"];
const STICKER = "overlay.sticker";

// ---------------------------------------------------------------------------------------------------------------------
// Reference math (SPEC 9.2, 9.3, 9.4), written from the SPEC text
// ---------------------------------------------------------------------------------------------------------------------

/** SPEC 9.2. y points down, a positive angle turns clockwise on screen. */
function point(x, y, boxWidth, boxHeight, scale, rotationDeg, u, v) {
  const theta = (rotationDeg * Math.PI) / 180;
  const cx = x + boxWidth / 2;
  const cy = y + boxHeight / 2;
  const dx = scale * (u - 0.5) * boxWidth;
  const dy = scale * (v - 0.5) * boxHeight;
  return [cx + dx * Math.cos(theta) - dy * Math.sin(theta), cy + dx * Math.sin(theta) + dy * Math.cos(theta)];
}

/** SPEC 9.3 */
function rasterScale(boxWidth, boxHeight, scale) {
  return Math.min(scale, LIMITS.maxRasterSide / Math.max(boxWidth, boxHeight, 1));
}

/** SPEC 9.4 */
function visible(start, end, timeUs) {
  const seconds = timeUs / 1_000_000;
  return start <= seconds && seconds < end;
}

// ---------------------------------------------------------------------------------------------------------------------
// The literal numbers of the SPEC (11) guard the formulas above
// ---------------------------------------------------------------------------------------------------------------------
function anchor(label, got, want, tol = 0) {
  const same = typeof want === "number" ? Math.abs(got - want) <= tol : JSON.stringify(got) === JSON.stringify(want);
  if (!same) defect(`${label} = ${JSON.stringify(got)}, SPEC says ${JSON.stringify(want)}`);
}

const SPEC_POINTS = [
  // id, scale, rotationDeg, u, v, px, py        (x=100, y=200, boxWidth=40, boxHeight=60)
  ["identity_tl", 1, 0, 0, 0, 100, 200],
  ["scale2_tl", 2, 0, 0, 0, 80, 170],
  ["scale2_br", 2, 0, 1, 1, 160, 290],
  ["rot90_tl", 1, 90, 0, 0, 150, 210],
  ["rot180_scale2_tl", 2, 180, 0, 0, 160, 290],
  ["rot_neg90_tr", 1, -90, 1, 0, 90, 210],
  ["center_any", 7.5, 33, 0.5, 0.5, 120, 230],
];
for (const [id, scale, rotationDeg, u, v, px, py] of SPEC_POINTS) {
  const [gx, gy] = point(100, 200, 40, 60, scale, rotationDeg, u, v);
  anchor(`point ${id} x`, gx, px, 1e-9);
  anchor(`point ${id} y`, gy, py, 1e-9);
}
const SPEC_RASTER = [[40, 60, 1, 1], [40, 60, 10, 10], [200, 240, 10, 4.266666666666667], [2000, 100, 1, 0.512], [0.5, 0.5, 10, 10]];
for (const [bw, bh, scale, want] of SPEC_RASTER) anchor(`rasterScale(${bw}, ${bh}, ${scale})`, rasterScale(bw, bh, scale), want, 1e-12);
const SPEC_WINDOWS = [
  [1, 2, 999999, false], [1, 2, 1000000, true], [1, 2, 1999999, true], [1, 2, 2000000, false],
  [0, 0.5, 0, true], [0, 0.5, 500000, false],
  [0.1, 0.3, 100000, true], [0.1, 0.3, 299999, true], [0.1, 0.3, 300000, false],
];
for (const [start, end, timeUs, want] of SPEC_WINDOWS) anchor(`window [${start}, ${end}) at ${timeUs}`, visible(start, end, timeUs), want);

// ---------------------------------------------------------------------------------------------------------------------
// Plan texts. Assembled as text so that overflowing numbers, duplicate keys and lone surrogates can be expressed.
// The base plan is what buildRenderPlan emits for a muted one-clip 1920x1080 project of 10 seconds (SPEC 5, ST-B-01).
// ---------------------------------------------------------------------------------------------------------------------
const OUTPUT =
  `{"width":1920,"height":1080,"videoBitrate":8000000,"audioBitrate":192000,"fps":30,"videoCodec":"h264",` +
  `"audioSampleRate":48000,"audioChannels":2,"durationSec":10,"background":[0,0,0,1]}`;
const SEGMENT = `{"clipId":"c1","uri":"file:///white.mp4","start":0,"end":10,"sourceIn":0,"sourceOut":10,"speed":1,"fit":"contain"`;
const CROP_SEGMENT = `${SEGMENT},"geom":{"crop":{"t":0.1,"r":0.2,"b":0.3,"l":0.35}}}`;
const TEXT_LAYER =
  `{"id":"t1","text":"A","start":0,"end":3,"x":192,"y":108,"rotationDeg":0,"fontSizePx":24,"fontFamily":null,"bold":false,` +
  `"italic":false,"align":"left","letterSpacingPx":0,"lineHeight":1,"color":[1,1,1,1]}`;

/** `tail` is the raw text after `texts` (for example `,"stickers":[...]`); undefined leaves the member out. */
function plan({ version = 2, requires, crop = false, texts = "", tail = "" }) {
  let t = `{"version":${version}`;
  if (requires) t += `,"requires":${JSON.stringify(requires)}`;
  t += `,"output":${OUTPUT},"videoLayers":[{"id":"v1","segments":[${crop ? CROP_SEGMENT : `${SEGMENT}}`}]}],"audioLayers":[],"texts":[${texts}]`;
  return `${t}${tail}}`;
}

/** One StickerLayer in wire form. Defaults give a valid sticker; `over` replaces members. */
function sticker(over = {}) {
  return { id: "s1", emoji: "🔥", start: 0, end: 3, x: 960, y: 540, sizePx: 192, scale: 1, rotationDeg: 0, ...over };
}

/** Element text from raw JSON member texts. `undefined` drops the member, `extra` appends raw members (`,"k":v`). */
function elementText(raw = {}, extra = "") {
  const members = {
    id: `"s1"`, emoji: JSON.stringify("🔥"), start: "0", end: "3", x: "960", y: "540", sizePx: "192", scale: "1", rotationDeg: "0", ...raw,
  };
  const text = STICKER_KEYS.filter((key) => members[key] !== undefined).map((key) => `"${key}":${members[key]}`).join(",");
  return `{${text}${extra}}`;
}

/** Element text of a valid StickerLayer object. */
function elementOf(layer) {
  return `{${STICKER_KEYS.map((key) => `"${key}":${JSON.stringify(layer[key])}`).join(",")}}`;
}

const stickersTail = (layers) => `,"stickers":[${layers.map(elementOf).join(",")}]`;
const rawTail = (list) => `,"stickers":[${list.join(",")}]`;
const ONE = [STICKER];

// ---- plans.valid ----------------------------------------------------------------------------------------------------
const valid = [];
function addValid(id, { stickers, requires = ONE, crop = false, texts = "", tail }) {
  valid.push({ id, plan: plan({ requires, crop, texts, tail: tail ?? stickersTail(stickers) }), stickers });
}

const FIRE = "🔥";
const sixtyFourUnits = FIRE.repeat(32); // 32 code points, 64 UTF-16 units
if (sixtyFourUnits.length !== 64) defect("emoji_64_units must be 64 UTF-16 units");
const idUnits = "i".repeat(128);

addValid("canonical", { stickers: [sticker({ id: "stk_1" })] });
addValid("two_ordered", {
  stickers: [
    sticker({ id: "first", emoji: FIRE, x: 100, y: 200, sizePx: 192, scale: 2, rotationDeg: 45, start: 0, end: 3 }),
    sticker({ id: "second", emoji: "🎉", x: 300, y: 400, sizePx: 96, scale: 0.5, rotationDeg: -90, start: 1, end: 5.5 }),
  ],
});
addValid("with_crop", { crop: true, requires: ["geom.crop", STICKER], stickers: [sticker()] });
addValid("with_texts", { texts: TEXT_LAYER, stickers: [sticker({ x: 192, y: 108 })] });
addValid("bounds_min", { stickers: [sticker({ id: "min", x: 0, y: 0, sizePx: 0.001, scale: 0.1, rotationDeg: -360, start: 0, end: 1 })] });
addValid("bounds_max", { stickers: [sticker({ id: "max", sizePx: 4096, scale: 10, rotationDeg: 360, start: 0, end: 86400 })] });
addValid("count_64", {
  stickers: Array.from({ length: 64 }, (_, i) =>
    sticker({ id: `s${i}`, emoji: ["🔥", "🎉", "❤️", "⭐"][i % 4], x: i * 30, y: (i * 17) % 1080, scale: 0.5 + (i % 5) * 0.25, rotationDeg: (i * 7) % 360, start: 0, end: 1 + (i % 9) })),
});
addValid("emoji_64_units", { stickers: [sticker({ emoji: sixtyFourUnits })] });
addValid("id_128_units", { stickers: [sticker({ id: idUnits })] });
addValid("emoji_zwj", { stickers: [sticker({ id: "family", emoji: "👨‍👩‍👧‍👦" }), sticker({ id: "heart", emoji: "❤️", x: 500 })] });
addValid("emoji_space", { stickers: [sticker({ emoji: " " })] });
addValid("emoji_multiline", { stickers: [sticker({ emoji: "🔥\n🎉" })] });
addValid("negative_xy", { stickers: [sticker({ x: -1920, y: 3840 })] });
addValid("emoji_escaped_pair", { tail: rawTail([elementText({ emoji: `"\\ud83d\\udd25"` })]), stickers: [sticker()] });
addValid("dup_root_last_valid", {
  tail: `,"stickers":[]${stickersTail([sticker({ id: "kept" })])}`,
  stickers: [sticker({ id: "kept" })],
});
addValid("dup_member_last_valid", {
  tail: rawTail([elementText({ scale: "0" }, `,"scale":2`)]),
  stickers: [sticker({ scale: 2 })],
});

// ---- plans.v1Ignored ------------------------------------------------------------------------------------------------
const v1Ignored = [
  { id: "v1_valid_stickers", plan: plan({ version: 1, tail: stickersTail([sticker()]) }) },
  { id: "v1_garbage_stickers", plan: plan({ version: 1, tail: `,"stickers":42` }) },
];

// ---- plans.invalid --------------------------------------------------------------------------------------------------
// Break exactly one thing; keep `requires` consistent with the rest so that the reason is single.
const invalid = [];
function bad(id, group, text, expect = "E_PLAN_INVALID") {
  invalid.push({ id, group, expect, plan: text });
}
const withTail = (tail, requires = ONE) => plan({ requires, tail });
const withElement = (raw, extra = "") => withTail(rawTail([elementText(raw, extra)]));

bad("stickers_without_requires", "requires-mismatch", plan({ requires: ["geom.crop"], crop: true, tail: stickersTail([sticker()]) }));
bad("requires_without_stickers", "requires-mismatch", plan({ requires: ONE }));

bad("stickers_null", "shape", withTail(`,"stickers":null`));
bad("stickers_object", "shape", withTail(`,"stickers":{}`));
bad("stickers_empty", "shape", withTail(`,"stickers":[]`));
bad("stickers_65", "shape", withTail(rawTail(Array.from({ length: 65 }, () => elementText()))));
bad("entry_null", "shape", withTail(rawTail(["null"])));
bad("entry_array", "shape", withTail(rawTail(["[]"])));
bad("entry_number", "shape", withTail(rawTail(["42"])));
for (const key of STICKER_KEYS) bad(`missing_${key}`, "shape", withElement({ [key]: undefined }));
bad("extra_key", "shape", withElement({}, `,"opacity":1`));

for (const [id, raw] of [
  ["emoji_number", { emoji: "5" }],
  ["id_number", { id: "7" }],
  ["x_string", { x: `"12"` }],
  ["scale_true", { scale: "true" }],
  ["start_null", { start: "null" }],
  ["rotation_array", { rotationDeg: "[0]" }],
]) {
  bad(id, "type", withElement(raw));
}

for (const [id, raw] of [
  ["scale_zero", { scale: "0" }],
  ["scale_negative", { scale: "-1" }],
  ["scale_below_min", { scale: "0.09999999999999999" }],
  ["scale_above_max", { scale: "10.000000000000002" }],
  ["size_zero", { sizePx: "0" }],
  ["size_negative", { sizePx: "-1" }],
  ["size_above_max", { sizePx: "4096.000000000001" }],
  ["rotation_above", { rotationDeg: "360.00000000000006" }],
  ["rotation_below", { rotationDeg: "-360.00000000000006" }],
  ["start_negative", { start: "-0.5" }],
  ["end_above_day", { start: "0", end: "86400.000000001" }],
  ["end_equals_start", { start: "1", end: "1" }],
  ["end_before_start", { start: "2", end: "1" }],
  ["emoji_empty", { emoji: `""` }],
  ["emoji_65_units", { emoji: JSON.stringify(`${sixtyFourUnits}a`) }],
  ["id_empty", { id: `""` }],
  ["id_129_units", { id: JSON.stringify(`${idUnits}i`) }],
]) {
  bad(id, "range", withElement(raw));
}

for (const [id, raw] of [
  ["x_1e999", { x: "1e999" }],
  ["y_neg_1e999", { y: "-1e999" }],
  ["scale_1e999", { scale: "1e999" }],
  ["x_1e39", { x: "1e39" }], // finite as a Double, infinite as a Float
]) {
  bad(id, "nonfinite", withElement(raw));
}

for (const [id, raw] of [
  ["emoji_lone_high", { emoji: `"\\ud83d"` }],
  ["emoji_lone_low", { emoji: `"\\udd25"` }],
  ["id_lone_high", { id: `"\\ud83d"` }],
]) {
  bad(id, "unicode", withElement(raw));
}

bad("dup_root_last_invalid", "duplicate", withTail(`${stickersTail([sticker()])},"stickers":[]`));
bad("dup_member_last_invalid", "duplicate", withTail(rawTail([elementText({ scale: "1" }, `,"scale":0`)])));

bad(
  "unknown_feature_with_bad_stickers",
  "version-order",
  plan({ requires: [STICKER, "zz.future"], tail: `,"stickers":[]` }),
  "E_PLAN_VERSION",
);
bad("v2_without_requires", "version-order", plan({ tail: stickersTail([sticker()]) }), "E_PLAN_VERSION");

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

const points = [];
function addPoint(id, x, y, boxWidth, boxHeight, scale, rotationDeg, u, v) {
  const [px, py] = point(x, y, boxWidth, boxHeight, scale, rotationDeg, u, v);
  points.push({ id, x, y, boxWidth, boxHeight, scale, rotationDeg, u, v, px, py });
}
for (const [id, scale, rotationDeg, u, v] of SPEC_POINTS) addPoint(id, 100, 200, 40, 60, scale, rotationDeg, u, v);
for (const rotationDeg of [0, 30, 45, 90, 180, 270, 359.5, -45, -180, -360, 360]) {
  for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) addPoint(`corner_rot${rotationDeg}_u${u}_v${v}`, 100, 200, 40, 60, 1, rotationDeg, u, v);
}
for (const scale of [0.1, 0.5, 1.5, 10]) {
  for (const [u, v] of [[0, 0], [1, 1], [0.25, 0.75]]) addPoint(`scale${scale}_u${u}_v${v}`, -50, 3000, 192, 216, scale, 17, u, v);
}
{
  const rand = prng(20261213);
  for (let i = 0; i < 60; i++) {
    addPoint(
      `random_${i}`,
      Math.round((rand() * 4000 - 1000) * 100) / 100,
      Math.round((rand() * 4000 - 1000) * 100) / 100,
      Math.round(rand() * 800 * 100) / 100,
      Math.round(rand() * 800 * 100) / 100,
      0.1 + rand() * 9.9,
      rand() * 720 - 360,
      rand(),
      rand(),
    );
  }
}

const raster = [];
function addRaster(boxWidth, boxHeight, scale) {
  raster.push({ boxWidth, boxHeight, scale, rasterScale: rasterScale(boxWidth, boxHeight, scale) });
}
for (const [bw, bh, scale] of SPEC_RASTER) addRaster(bw, bh, scale);
for (const [bw, bh] of [[0, 0], [1, 1], [100, 100], [1024, 1024], [1025, 10], [10, 1025], [4096, 4096], [96, 108], [192, 216], [3000, 20]]) {
  for (const scale of [0.1, 1, 2.5, 10]) addRaster(bw, bh, scale);
}

const windows = [];
function addWindow(start, end, timeUs) {
  windows.push({ start, end, timeUs, visible: visible(start, end, timeUs) });
}
for (const [start, end, timeUs] of SPEC_WINDOWS) addWindow(start, end, timeUs);
for (const [start, end, times] of [
  [0, 3, [-1, 0, 1, 1500000, 2999999, 3000000, 3000001]],
  [0, 86400, [0, 86399999999, 86400000000]],
  [2.5, 7.25, [2499999, 2500000, 7249999, 7250000]],
  [0.000001, 0.000002, [0, 1, 2]],
]) {
  for (const timeUs of times) addWindow(start, end, timeUs);
}

// ---------------------------------------------------------------------------------------------------------------------
// Reference parser: SPEC 8 applied to the plan texts, so that every vector is checked against its own expectation.
// ---------------------------------------------------------------------------------------------------------------------
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const isNum = (value) => typeof value === "number" && Number.isFinite(value);
const isFloat = (value) => isNum(value) && Number.isFinite(Math.fround(value));
const isTime = (value) => isNum(value) && value >= 0 && value <= 86400;

/** Returns `{stickers}` on success or `{code}` on failure. JSON.parse keeps the last duplicate member, as SPEC 8 requires. */
function refParse(text) {
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return { code: "E_PLAN_INVALID" };
  }
  const v2 = root.version === 2;
  if (!v2 && root.version !== 1) return { code: "E_PLAN_VERSION" };
  let requires = [];
  if (Object.hasOwn(root, "requires")) {
    if (!v2 || !Array.isArray(root.requires) || root.requires.length < 1 || root.requires.length > 64) return { code: "E_PLAN_INVALID" };
    requires = root.requires;
    for (let i = 0; i < requires.length; i++) {
      if (typeof requires[i] !== "string") return { code: "E_PLAN_INVALID" };
      if (i > 0 && !(requires[i - 1] < requires[i])) return { code: "E_PLAN_INVALID" };
    }
    if (!requires.every((name) => CAPABILITIES.includes(name))) return { code: "E_PLAN_VERSION" };
  } else if (v2) {
    return { code: "E_PLAN_VERSION" };
  }
  const used = new Set();
  if (root.videoLayers[0].segments.some((segment) => segment.geom?.crop)) used.add("geom.crop");
  const hasStickers = v2 && Object.hasOwn(root, "stickers");
  if (hasStickers) used.add(STICKER);
  if (JSON.stringify([...used].sort()) !== JSON.stringify([...requires].sort())) return { code: "E_PLAN_INVALID" };
  if (!hasStickers) return { stickers: [] };

  const list = root.stickers;
  if (!Array.isArray(list) || list.length < 1 || list.length > LIMITS.maxCount) return { code: "E_PLAN_INVALID" };
  for (const entry of list) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { code: "E_PLAN_INVALID" };
    const keys = Object.keys(entry).sort();
    if (JSON.stringify(keys) !== JSON.stringify([...STICKER_KEYS].sort())) return { code: "E_PLAN_INVALID" };
    const { id, emoji, start, end, x, y, sizePx, scale, rotationDeg } = entry;
    const text = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max && !LONE_SURROGATE.test(value);
    const ok =
      text(id, LIMITS.maxIdUnits) && text(emoji, LIMITS.maxEmojiUnits) &&
      isTime(start) && isTime(end) && end > start &&
      isFloat(x) && isFloat(y) &&
      isNum(sizePx) && sizePx > 0 && sizePx <= LIMITS.maxSizePx &&
      isNum(scale) && scale >= LIMITS.minScale && scale <= LIMITS.maxScale &&
      isNum(rotationDeg) && rotationDeg >= -360 && rotationDeg <= 360;
    if (!ok) return { code: "E_PLAN_INVALID" };
  }
  return { stickers: list };
}

// ---------------------------------------------------------------------------------------------------------------------
// Self check
// ---------------------------------------------------------------------------------------------------------------------
const allIds = [...valid, ...v1Ignored, ...invalid].map((entry) => entry.id);
const duplicates = allIds.filter((id, index) => allIds.indexOf(id) !== index);
if (duplicates.length) defect(`duplicate plan ids: ${[...new Set(duplicates)].join(", ")}`);

for (const entry of valid) {
  const got = refParse(entry.plan);
  if (got.code) defect(`${entry.id}: the reference parser rejected a valid plan with ${got.code}`);
  if (JSON.stringify(got.stickers) !== JSON.stringify(entry.stickers)) defect(`${entry.id}: stickers differ from the plan text`);
  const parsed = JSON.parse(entry.plan);
  if (parsed.version !== 2 || !parsed.requires.includes(STICKER)) defect(`${entry.id}: must be a version 2 plan requiring ${STICKER}`);
  if (entry.stickers.length < 1 || entry.stickers.length > LIMITS.maxCount) defect(`${entry.id}: sticker count`);
}
for (const entry of v1Ignored) {
  const parsed = JSON.parse(entry.plan);
  if (parsed.version !== 1 || Object.hasOwn(parsed, "requires")) defect(`${entry.id}: must be a version 1 plan without requires`);
  if (!Object.hasOwn(parsed, "stickers")) defect(`${entry.id}: must carry stickers`);
  const got = refParse(entry.plan);
  if (got.code || got.stickers.length !== 0) defect(`${entry.id}: the reference parser must accept it with no stickers`);
}
for (const entry of invalid) {
  JSON.parse(entry.plan);
  const got = refParse(entry.plan);
  if (got.code !== entry.expect) defect(`${entry.id}: reference parser says ${got.code ?? "ok"}, vector says ${entry.expect}`);
}

function requireIds(list, ids, what) {
  const present = new Set(list.map((entry) => entry.id));
  const missing = ids.filter((id) => !present.has(id));
  if (missing.length) defect(`${what} is missing ${missing.join(", ")}`);
}
requireIds(valid, [
  "canonical", "two_ordered", "with_crop", "with_texts", "bounds_min", "bounds_max", "count_64", "emoji_64_units", "id_128_units",
  "emoji_zwj", "emoji_space", "emoji_multiline", "negative_xy", "dup_root_last_valid", "dup_member_last_valid",
], "plans.valid");
requireIds(v1Ignored, ["v1_valid_stickers", "v1_garbage_stickers"], "plans.v1Ignored");

const REQUIRED_INVALID = {
  "requires-mismatch": ["stickers_without_requires", "requires_without_stickers"],
  shape: [
    "stickers_null", "stickers_object", "stickers_empty", "stickers_65", "entry_null", "entry_array", "entry_number",
    ...STICKER_KEYS.map((key) => `missing_${key}`), "extra_key",
  ],
  type: ["emoji_number", "id_number", "x_string", "scale_true", "start_null", "rotation_array"],
  range: [
    "scale_zero", "scale_negative", "scale_below_min", "scale_above_max", "size_zero", "size_negative", "size_above_max",
    "rotation_above", "rotation_below", "start_negative", "end_above_day", "end_equals_start", "end_before_start", "emoji_empty",
    "emoji_65_units", "id_empty", "id_129_units",
  ],
  nonfinite: ["x_1e999", "y_neg_1e999", "scale_1e999", "x_1e39"],
  unicode: ["emoji_lone_high", "emoji_lone_low", "id_lone_high"],
  duplicate: ["dup_root_last_invalid", "dup_member_last_invalid"],
  "version-order": ["unknown_feature_with_bad_stickers", "v2_without_requires"],
};
for (const [group, ids] of Object.entries(REQUIRED_INVALID)) {
  requireIds(invalid.filter((entry) => entry.group === group), ids, `invalid group ${group}`);
}
for (const entry of invalid) {
  if (!Object.hasOwn(REQUIRED_INVALID, entry.group)) defect(`${entry.id}: unknown group ${entry.group}`);
  const want = entry.group === "version-order" ? "E_PLAN_VERSION" : "E_PLAN_INVALID";
  if (entry.expect !== want) defect(`${entry.id}: expect must be ${want}`);
}
if (valid.find((entry) => entry.id === "count_64").stickers.length !== 64) defect("count_64 must hold 64 stickers");
if (invalid.find((entry) => entry.id === "stickers_65") === undefined) defect("stickers_65 is missing");

// Cross-check of the SPEC 11 text rows once more through the vectors themselves.
for (const [id, , , , , px, py] of SPEC_POINTS) {
  const found = points.find((p) => p.id === id);
  if (!found || Math.abs(found.px - px) > 1e-9 || Math.abs(found.py - py) > 1e-9) defect(`points ${id} is missing or off`);
}
if (points.length < 80) defect(`points: ${points.length} entries`);
if (raster.length < 40) defect(`raster: ${raster.length} entries`);
if (windows.length < 25) defect(`windows: ${windows.length} entries`);
if (!windows.some((w) => w.visible) || !windows.some((w) => !w.visible)) defect("windows must hold visible and hidden rows");

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------
const file = {
  schema: 1,
  source: "scripts/gen-sticker-vectors.mjs (.omc/plans/render-plan-v2-overlay-sticker-spec.md sections 4, 8, 9 and 11; node built-ins only, never lib/)",
  supportedFeatures: SUPPORTED,
  capabilities: CAPABILITIES,
  limits: LIMITS,
  plans: { valid, v1Ignored, invalid },
  points,
  raster,
  windows,
};
const text = `${JSON.stringify(file, null, 2)}\n`;
const summary =
  `${valid.length} valid, ${v1Ignored.length} v1, ${invalid.length} invalid, ${points.length} points, ` +
  `${raster.length} raster, ${windows.length} windows`;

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
