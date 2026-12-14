#!/usr/bin/env bash
# Checks the device cases of the blend-mode SPEC (.omc/plans/render-plan-v2-blend-spec.md, sections 4 and 12.2)
# against the files a dv-export run with set=blend left in <dir>:  out_<name>.mp4, frame_<name>.png and
# log_<name>.json  for the cases in modules/native-export/test-vectors/blend-v2-dv.json (see its logContract).
#
#   scripts/dv-blend-check.sh <dir> [vectors.json]
#   scripts/dv-blend-check.sh --self-test [vectors.json]      (BL-DV-SELF only; needs no media and no <dir>)
#
# Prints one line per gate:  BL-DV-F0 | BL-DV-SELF | BL-DV-00a..c | BL-DV-01 .. BL-DV-26 | BL-DV-LOG | BL-DF-1 .. BL-DF-5
#                            PASS|FAIL|SKIP|NOT-RUN   (reasons go to stderr)
# A case whose output or log is absent from <dir> FAILs with "missing ..." (same convention as dv-chroma-check.sh).
# BL-DV-24 / BL-DV-25 (build) also read plan_<name>.json, the plan app/dv-export.tsx built, and FAIL when it is absent.
# BL-DV-SELF checks (1) the section 4.2 blend functions against the `channel` vectors and the section 4.1 composite
# against the `pixels` vectors of blend-v2.json within 1e-9, (2) the section 4.5 table, and (3) the device vectors
# themselves: every check type and expression is known, and each judged cell's sensitivity s and tolerance agree with
# the section 12.2 rule on the nominal colours.
# Expected values are computed here from the SPEC section 4 formulas on the measured control colours (control_base at
# the cell's column, control_top / control_top_look at the cell's row, same frame index), never from the app's logs and
# never from lib/.
#
# Exit status: 0 everything ran and passed, 1 any gate failed, 2 usage / missing tools,
#              3 nothing failed but the frame cases were not run (DV_SKIP_FRAMES=1; not a full pass).
#
# Environment:
#   DV_FIXTURE_DIR       where blend-base.mp4 and blend-top.mp4 are (default <dir>)
#   DV_REQUIRE_F0=1      a missing fixture fails BL-DV-F0 instead of SKIP
#   DV_SKIP_FRAMES=1     MP4 cases only; BL-DF-n print NOT-RUN
#
# BL-DV-REG (not run here): the 15 existing sets (adjust, audio-duck, audio-fx, chroma, freeze, freeze-boundary, geom,
# key, layer-multi, look, reverse, sticker, transform, transition, transition-motion) must still PASS with their own scripts:
#   scripts/dv-{adjust,audio-duck,audio-fx,chroma,freeze,freeze-boundary,geom,key,layer-multi,look,reverse,sticker,transform,transition,transition-motion}-check.sh
# BL-DV-PV (not run here): manual, iOS only (previewCapabilities has fx.blend; a mode_multiply project previews).
#
# Fixtures (both 1280x720, 30 fps constant, 3 s = 90 frames, H.264 yuv420p tagged BT.709 limited, no audio).
#   blend-base.mp4  four vertical bands of 320x720:   C0 (40,40,40)  C1 (128,128,128) C2 (215,215,215) C3 (200,60,120)
#   blend-top.mp4   four horizontal bands of 1280x180: R0 (64,64,64) R1 (60,180,220)  R2 (200,200,200) R3 (0,255,0)
# Stacked they make 4x4 = 16 cells of 320x180; cell CcRr is the pair (Cb, Cs) = (base column c, top row r).
# Measurements are the 4x4 mean at the cell centre. Recipe:
#
#   c() { printf 'color=c=0x%s:s=%s:r=30:d=3,format=rgb24' "$1" "$2"; }
#   enc() { ffmpeg -y "$@" -c:v libx264 -bf 0 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv -movflags +write_colr; }
#   tag() { ffmpeg -y -i "$1" -c copy -bsf:v h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1 \
#                  -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +write_colr "$2"; }
#   tv='scale=out_color_matrix=bt709:out_range=tv,format=yuv420p'
#   enc -f lavfi -i "$(c 282828 320x720)" -f lavfi -i "$(c 808080 320x720)" -f lavfi -i "$(c D7D7D7 320x720)" \
#       -f lavfi -i "$(c C83C78 320x720)" -filter_complex "[0][1][2][3]hstack=inputs=4,$tv" raw-base.mp4
#   enc -f lavfi -i "$(c 404040 1280x180)" -f lavfi -i "$(c 3CB4DC 1280x180)" -f lavfi -i "$(c C8C8C8 1280x180)" \
#       -f lavfi -i "$(c 00FF00 1280x180)" -filter_complex "[0][1][2][3]vstack=inputs=4,$tv" raw-top.mp4
#   tag raw-base.mp4 blend-base.mp4; tag raw-top.mp4 blend-top.mp4
#
# Needs: node (builtin modules only), ffmpeg, ffprobe. Paths are passed as arguments and never through a shell.
set -u

selftest=0
if [ "${1:-}" = "--self-test" ]; then
  selftest=1
  shift
  set -- "${TMPDIR:-/tmp}" "$@"
fi
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <dir> [vectors.json] | $0 --self-test [vectors.json]" >&2
  exit 2
fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/blend-v2-dv.json}

[ -d "$dir" ] || { echo "not a directory: $dir" >&2; exit 2; }
[ -f "$vectors" ] || { echo "vector file not found: $vectors" >&2; exit 2; }
tools="node"
[ "$selftest" = 1 ] || tools="node ffmpeg ffprobe"
for tool in $tools; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 2; }
done

# Make every path absolute before changing directory below.
dir=$(cd -- "$dir" && pwd) || exit 2
vectors=$(cd -- "$(dirname -- "$vectors")" && pwd)/$(basename -- "$vectors")
if [ -n "${DV_FIXTURE_DIR:-}" ]; then
  [ -d "$DV_FIXTURE_DIR" ] || { echo "DV_FIXTURE_DIR is not a directory: $DV_FIXTURE_DIR" >&2; exit 2; }
  DV_FIXTURE_DIR=$(cd -- "$DV_FIXTURE_DIR" && pwd)
  export DV_FIXTURE_DIR
fi

# Run from a neutral directory so no module in the caller's cwd can be picked up.
cd -- "${TMPDIR:-/tmp}" || exit 2
exec node - "$dir" "$vectors" "$selftest" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [dir, vectorsPath, selfTestFlag] = process.argv.slice(-3);
const selfOnly = selfTestFlag === "1";
const V = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
const W = V.frame.width;
const H = V.frame.height;
const FPS = V.fps;
const TOL = V.tolerance;
const skipFrames = process.env.DV_SKIP_FRAMES === "1";
const SENSITIVITY_LIMIT = 8;
const PERTURB = 2 / 255;
const KNOWN_CHECK_TYPES = ["bandColor", "bandMeasure", "blendCells"];
const KNOWN_EXPRESSIONS = ["ref", "blend", "mix", "const"];

const results = new Map();
const order = [];
function gate(id) {
  if (!results.has(id)) {
    results.set(id, { status: "PASS", notes: [] });
    order.push(id);
  }
  return results.get(id);
}
function fail(id, message) {
  const r = gate(id);
  r.status = "FAIL";
  r.notes.push(message);
}
function note(id, message) {
  gate(id).notes.push(message);
}

// ---- SPEC section 4: blend functions and composite (double precision, colours 0..1) -------------------------------
const clamp01 = (x) => Math.min(1, Math.max(0, x));
/** 4.2 soft-light helper, Horner form as written. */
const D = (cb) => (cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb));
/** 4.2 B(Cb, Cs) for one channel; the inputs are clamped first. */
function B(mode, cbIn, csIn) {
  const cb = clamp01(cbIn);
  const cs = clamp01(csIn);
  switch (mode) {
    case "multiply": return cb * cs;
    case "screen": return cb + cs - cb * cs;
    case "overlay": return cb <= 0.5 ? 2 * cb * cs : cs + (2 * cb - 1) - cs * (2 * cb - 1);
    case "darken": return Math.min(cb, cs);
    case "lighten": return Math.max(cb, cs);
    case "color-dodge":
      if (cb <= 0) return 0;
      if (cs >= 1) return 1;
      return Math.min(1, cb / (1 - cs));
    case "color-burn":
      if (cb >= 1) return 1;
      if (cs <= 0) return 0;
      return 1 - Math.min(1, (1 - cb) / cs);
    case "hard-light": return cs <= 0.5 ? 2 * cb * cs : cb + (2 * cs - 1) - cb * (2 * cs - 1);
    case "soft-light": return cs <= 0.5 ? cb - (1 - 2 * cs) * cb * (1 - cb) : cb + (2 * cs - 1) * (D(cb) - cb);
    case "difference": return Math.abs(cb - cs);
    case "exclusion": return cb + cs - 2 * cb * cs;
    default: throw new Error(`unknown blend mode ${JSON.stringify(mode)}`);
  }
}
/**
 * 4.1 one layer over an opaque backdrop. P = premultiplied [r, g, b, a] (0..1), cb = backdrop [r, g, b] (0..1),
 * o = opacity, mode = blend mode or null (BASE form).
 */
function composite(mode, P, cb, oIn) {
  const o = clamp01(oIn);
  const as = P[3] * o;
  if (as === 0) return cb.slice();
  return [0, 1, 2].map((i) => {
    if (mode === null || mode === undefined) return clamp01((1 - as) * cb[i] + P[i] * o);
    const cs = P[3] > 0 ? clamp01(P[i] / P[3]) : 0;
    return clamp01((1 - as) * cb[i] + as * B(mode, cb[i], cs));
  });
}

// ---- vector expressions (V.expressions): ref | blend | mix | const ------------------------------------------------
function expressionKind(expr) {
  const keys = expr && typeof expr === "object" ? Object.keys(expr) : [];
  if (keys.length !== 1 || !KNOWN_EXPRESSIONS.includes(keys[0])) throw new Error(`unknown expression ${JSON.stringify(expr)}`);
  if (!Object.prototype.hasOwnProperty.call(V.expressions, keys[0])) throw new Error(`expression ${keys[0]} is not in the vector's expressions`);
  return keys[0];
}
/** leaf(name) gives [r, g, b] in 0..1; the result is [r, g, b] in 0..1. */
function evaluate(expr, leaf) {
  switch (expressionKind(expr)) {
    case "ref": return leaf(expr.ref).map(clamp01);
    case "const": return expr.const.map((v) => v / 255);
    case "mix": {
      const { t } = expr.mix;
      const a = evaluate(expr.mix.a, leaf);
      const b = evaluate(expr.mix.b, leaf);
      return a.map((v, i) => (1 - t) * v + t * b[i]);
    }
    case "blend": {
      const { mode, backdrop, source, opacity } = expr.blend;
      const cb = evaluate(backdrop, leaf);
      const cs = evaluate(source, leaf);
      // opaque source: P = (Cs, 1)
      return composite(mode, [cs[0], cs[1], cs[2], 1], cb, opacity);
    }
    default: throw new Error("unreachable");
  }
}
function leafNames(expr, set = new Set()) {
  const kind = expressionKind(expr);
  if (kind === "ref") set.add(expr.ref);
  if (kind === "mix") { leafNames(expr.mix.a, set); leafNames(expr.mix.b, set); }
  if (kind === "blend") { leafNames(expr.blend.backdrop, set); leafNames(expr.blend.source, set); }
  return set;
}
/** 12.2: s = 255 * the largest change of the expected value when each leaf moves by +-2/255 (all sign combinations). */
function sensitivity(expr, leaf) {
  const names = [...leafNames(expr)];
  const base = evaluate(expr, leaf);
  let worst = 0;
  for (let mask = 0; mask < 1 << names.length; mask++) {
    const sign = new Map(names.map((n, i) => [n, mask & (1 << i) ? 1 : -1]));
    const moved = evaluate(expr, (n) => leaf(n).map((v) => clamp01(v + sign.get(n) * PERTURB)));
    moved.forEach((v, i) => { worst = Math.max(worst, Math.abs(v - base[i]) * 255); });
  }
  return Math.round(worst * 1000) / 1000;
}
function tolFromRule(rule, s) {
  if (!rule || rule.plusCeilS !== true) throw new Error(`unknown tolRule ${JSON.stringify(rule)}`);
  const floor = rule.floor ? TOL[rule.floor] : 0;
  if (rule.floor && typeof floor !== "number") throw new Error(`tolRule floor ${rule.floor} is not a named tolerance`);
  return Math.max(floor, rule.base + Math.ceil(s) + (rule.extra || 0));
}

// ---- processes ------------------------------------------------------------------------------------------------
function run(tool, args) {
  const r = spawnSync(tool, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`${tool} failed: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  return r;
}
function ffprobeJson(file, args) {
  return JSON.parse(String(run("ffprobe", ["-v", "error", ...args, "-of", "json", file]).stdout));
}

// ---- pixels ---------------------------------------------------------------------------------------------------
const ptsCache = new Map();
function ptsList(file) {
  if (!ptsCache.has(file)) {
    const info = ffprobeJson(file, ["-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp_time"]);
    const list = (info.frames || []).map((f) => Number(f.best_effort_timestamp_time));
    if (list.length === 0 || list.some((v) => !Number.isFinite(v))) throw new Error(`${path.basename(file)}: no usable video frame timestamps`);
    ptsCache.set(file, list);
  }
  return ptsCache.get(file);
}

const frameCache = new Map();
/** The video frame whose PTS is nearest to T (within 1/60 + 0.001 s), as rgb24 of the expected size. */
function mp4At(file, T, size) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const [w, h] = size;
  const list = ptsList(file);
  let n = 0;
  for (let i = 1; i < list.length; i++) if (Math.abs(list[i] - T) < Math.abs(list[n] - T)) n = i;
  const pts = list[n];
  if (!(Math.abs(pts - T) <= 1 / 60 + 0.001)) throw new Error(`${path.basename(file)}: no frame near ${T}s (closest PTS ${pts})`);
  const key = `${file}#${n}`;
  if (!frameCache.has(key)) {
    // BT.709 limited-range source -> full-range rgb24.
    const r = run("ffmpeg", ["-v", "error", "-i", file,
      "-vf", `select=eq(n\\,${n}),scale=in_color_matrix=bt709:in_range=tv,format=rgb24`,
      "-frames:v", "1", "-f", "rawvideo", "-"]);
    if (r.stdout.length !== w * h * 3) throw new Error(`${path.basename(file)} frame ${n}: ${r.stdout.length} bytes, expected ${w}x${h} rgb24`);
    frameCache.set(key, r.stdout);
  }
  return { buf: frameCache.get(key), width: w, label: `${path.basename(file)} @${pts.toFixed(4)}s` };
}

function png(file, size) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const [w, h] = size;
  const key = `png:${file}`;
  if (!frameCache.has(key)) {
    const stream = (ffprobeJson(file, ["-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height"]).streams || [])[0];
    if (!stream || stream.codec_name !== "png") throw new Error(`${path.basename(file)} is not a PNG`);
    if (stream.width !== w || stream.height !== h) throw new Error(`${path.basename(file)} is ${stream.width}x${stream.height}, expected ${w}x${h}`);
    const r = run("ffmpeg", ["-v", "error", "-i", file, "-vf", "format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"]);
    frameCache.set(key, r.stdout);
  }
  return { buf: frameCache.get(key), width: w, label: path.basename(file) };
}

/** 4x4 mean around (x, y). */
function px(image, [x, y]) {
  const sum = [0, 0, 0];
  for (let dy = -2; dy < 2; dy++) {
    for (let dx = -2; dx < 2; dx++) {
      const o = ((y + dy) * image.width + (x + dx)) * 3;
      sum[0] += image.buf[o]; sum[1] += image.buf[o + 1]; sum[2] += image.buf[o + 2];
    }
  }
  return sum.map((s) => s / 16);
}
/** The 1280x720 cell centre of (col, row). */
const gridAt = (col, row) => V.cells[`C${col}R${row}`];
const show = (rgb) => `rgb(${rgb.map((v) => v.toFixed(1)).join(",")})`;
const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
function expectNear(id, got, want, tol, label) {
  const d = maxDiff(got, want);
  if (!(d <= tol)) fail(id, `${label}: expected ${show(want)} +/-${tol}, got ${show(got)} (off by ${d.toFixed(1)})`);
}

// ---- BL-DV-F0 -------------------------------------------------------------------------------------------------
const FIXTURE_AXIS = { "blend-base.mp4": ["cols", "base"], "blend-top.mp4": ["rows", "top"] };
function bandOf(axis, col, row) {
  if (axis === "cols") return col;
  if (axis === "rows") return row;
  throw new Error(`unknown axis ${axis}`);
}
function runF0() {
  const f0 = V.gates.f0;
  const id = f0.id;
  gate(id);
  const where = process.env.DV_FIXTURE_DIR || dir;
  const missing = Object.keys(f0.frames).filter((name) => !fs.existsSync(path.join(where, name)));
  if (missing.length) {
    if (process.env.DV_REQUIRE_F0 === "1") fail(id, `${missing.join(", ")} missing in ${where} and DV_REQUIRE_F0=1`);
    else {
      results.get(id).status = "SKIP";
      note(id, `no ${missing.join(", ")} in ${where}; set DV_FIXTURE_DIR or DV_REQUIRE_F0=1`);
    }
    return;
  }
  for (const [name, frames] of Object.entries(f0.frames)) {
    try {
      const file = path.join(where, name);
      const [axis, nominal] = FIXTURE_AXIS[name] || [];
      if (!axis) throw new Error(`no band layout known for ${name}`);
      const image = mp4At(file, f0.t, [W, H]);
      for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) {
          const band = bandOf(axis, col, row);
          expectNear(id, px(image, gridAt(col, row)), V.nominal[nominal][band], TOL.abs, `${name} cell C${col}R${row} (band ${band})`);
        }
      }
      const video = (ffprobeJson(file, ["-count_frames", "-show_entries",
        "stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,color_range,color_space,color_transfer,color_primaries,nb_read_frames"]).streams || [])
        .find((s) => s.codec_type === "video") || {};
      const want = {
        codec_name: "h264", width: W, height: H, r_frame_rate: `${FPS}/1`, pix_fmt: "yuv420p", color_range: "tv",
        color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709", nb_read_frames: String(frames),
      };
      for (const [key, value] of Object.entries(want)) {
        if (video[key] !== value) fail(id, `${name}: ${key} is ${video[key]}, expected ${value}`);
      }
    } catch (e) { fail(id, `${name}: ${e.message}`); }
  }
}

// ---- BL-DV-SELF -------------------------------------------------------------------------------------------------
/** SPEC 4.5, hand copied: (Cb, Cs) -> the 11 modes in table order. */
const SPEC_45_MODES = ["multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion"];
const SPEC_45 = [
  [0.25, 0.75, [0.1875, 0.8125, 0.375, 0.25, 0.75, 1, 0, 0.625, 0.375, 0.5, 0.625]],
  [0.75, 0.25, [0.1875, 0.8125, 0.625, 0.25, 0.75, 1, 0, 0.375, 0.65625, 0.5, 0.625]],
  [0.5, 0.5, [0.25, 0.75, 0.5, 0.5, 0.5, 1, 0, 0.5, 0.5, 0, 0.5]],
  [0.2, 0.4, [0.08, 0.52, 0.16, 0.2, 0.4, 1 / 3, 0, 0.16, 0.168, 0.2, 0.44]],
  [0.8, 0.6, [0.48, 0.92, 0.84, 0.6, 0.8, 1, 2 / 3, 0.84, 0.8188854381999832, 0.2, 0.44]],
];
const SPEC_45_EDGES = [
  ["color-dodge", 0, 1, 0], ["color-dodge", 0, 0.5, 0], ["color-dodge", 0.5, 1, 1], ["color-dodge", 1, 0, 1],
  ["color-burn", 1, 0, 1], ["color-burn", 1, 0.5, 1], ["color-burn", 0.5, 0, 0], ["color-burn", 0, 1, 0],
];

function runSelf() {
  const self = V.gates.self;
  const id = self.id;
  const tol = self.tolerance;
  gate(id);
  let worst = 0;
  const compare = (what, got, want) => {
    const d = Math.abs(got - want);
    if (!(d <= tol)) { fail(id, `${what}: formula ${got}, vector ${want}`); return; }
    worst = Math.max(worst, d);
  };
  for (const [cb, cs, outs] of SPEC_45) SPEC_45_MODES.forEach((m, i) => compare(`4.5 ${m}(${cb}, ${cs})`, B(m, cb, cs), outs[i]));
  for (const [m, cb, cs, out] of SPEC_45_EDGES) compare(`4.5 ${m}(${cb}, ${cs})`, B(m, cb, cs), out);
  compare("4.5 D(0.25)", D(0.25), 0.5);
  compare("4.5 multiply composite o=1", composite("multiply", [0.375, 0.375, 0.375, 0.5], [0.25, 0.25, 0.25], 1)[0], 0.21875);
  compare("4.5 multiply composite o=0.5", composite("multiply", [0.375, 0.375, 0.375, 0.5], [0.25, 0.25, 0.25], 0.5)[0], 0.234375);

  const file = path.join(path.dirname(vectorsPath), self.vectors);
  let S;
  try { S = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { fail(id, `cannot read ${file}: ${e.message}`); }
  if (S) {
    for (const member of self.members) if (!Array.isArray(S[member])) fail(id, `${self.vectors} has no ${member} array`);
    for (const v of S.channel || []) {
      try { compare(`${v.id}`, B(v.mode, v.cb, v.cs), v.out); } catch (e) { fail(id, `${v.id}: ${e.message}`); }
    }
    for (const v of S.pixels || []) {
      try {
        const P = v.source.map((x) => x / 255);
        const got = composite(v.mode, P, v.backdrop.map((x) => x / 255), v.opacity);
        got.forEach((x, i) => {
          compare(`${v.id} out[${i}]`, x, v.out[i]);
          if (Array.isArray(v.bytes) && !(Math.abs(x * 255 - v.bytes[i]) <= 0.5 + 1e-6)) fail(id, `${v.id} bytes[${i}]: formula ${x * 255}, vector ${v.bytes[i]}`);
        });
      } catch (e) { fail(id, `${v.id}: ${e.message}`); }
    }
    note(id, `${(S.channel || []).length} channel, ${(S.pixels || []).length} pixel vectors, largest deviation ${worst.toExponential(2)}`);
  }
  try { selfVectors(id); } catch (e) { fail(id, `vectors: ${e.message}`); }
}

/** The nominal 0..1 colour of a leaf for the cell (col, row); judgeProxy maps a leaf to the nominal it stands for. */
const nominalLeaf = (col, row, proxy = {}) => (name) => {
  const key = proxy[name] || name;
  if (key === "base") return V.nominal.base[col].map((v) => v / 255);
  if (key === "top") return V.nominal.top[row].map((v) => v / 255);
  throw new Error(`no nominal colour for leaf ${name}`);
};

/**
 * The device vectors against this script: every check type is one this script handles and is described in
 * checkTypes; every judged cell's s and tol follow the 12.2 rule on the nominal colours; every notJudged cell has
 * s > 8; mode_<mode> cases judge 8 or more cells, and overlay / hard-light / soft-light judge both branch sides.
 */
function selfVectors(id) {
  for (const t of Object.keys(V.checkTypes)) if (!KNOWN_CHECK_TYPES.includes(t)) fail(id, `checkTypes has ${t}, which this script does not handle`);
  for (const t of Object.keys(V.expressions)) if (!KNOWN_EXPRESSIONS.includes(t)) fail(id, `expressions has ${t}, which this script does not handle`);
  if (!V.capabilities || V.capabilities.length !== 15) fail(id, `capabilities must have 15 names, got ${V.capabilities && V.capabilities.length}`);
  let cells = 0;
  for (const c of V.cases) {
    for (const check of c.checks) {
      if (!KNOWN_CHECK_TYPES.includes(check.type) || !V.checkTypes[check.type]) { fail(id, `${c.id}: unknown check type ${check.type}`); continue; }
      if (check.type === "blendCells") leafNames(check.expect);
      if (check.type !== "blendCells" || check.judge !== "sensitivity") continue;
      const proxy = check.judgeProxy || {};
      for (const cell of check.cells) {
        const s = sensitivity(check.expect, nominalLeaf(cell.col, cell.row, proxy));
        cells++;
        if (!(Math.abs(s - cell.s) <= 0.0015)) fail(id, `${c.id} ${cell.id}: s ${s} on the nominal colours, vector ${cell.s}`);
        if (!(cell.s <= SENSITIVITY_LIMIT)) fail(id, `${c.id} ${cell.id}: judged with s ${cell.s} > ${SENSITIVITY_LIMIT}`);
        const want = tolFromRule(check.tolRule, cell.s);
        if (cell.tol !== want) fail(id, `${c.id} ${cell.id}: tol ${cell.tol}, the rule gives ${want}`);
      }
      for (const skipped of check.notJudged || []) {
        if (!(skipped.s > SENSITIVITY_LIMIT)) fail(id, `${c.id} ${skipped.id}: not judged with s ${skipped.s} <= ${SENSITIVITY_LIMIT}`);
      }
      const mode = /^mode_(.+)$/.exec(c.name);
      if (mode) {
        if (check.cells.length < 8) fail(id, `${c.id}: ${check.cells.length} judged cells, fewer than 8`);
        const branch = { overlay: "cb", "hard-light": "cs", "soft-light": "cs" }[mode[1]];
        if (branch) {
          const sides = new Set();
          for (const cell of check.cells) {
            const values = branch === "cb" ? V.nominal.base[cell.col] : V.nominal.top[cell.row];
            for (const v of values) sides.add(v / 255 <= 0.5 ? "low" : "high");
          }
          if (sides.size !== 2) fail(id, `${c.id}: judged cells cover only the ${[...sides].join("")} side of the ${mode[1]} branch`);
        }
      }
    }
  }
  note(id, `${cells} judged cells agree with the 12.2 sensitivity rule`);
}

// ---- export cases -----------------------------------------------------------------------------------------------
const byName = new Map(V.cases.map((c) => [c.name, c]));
const outFile = (name) => path.join(dir, `out_${name}.mp4`);

/** leaf name -> the control case whose bands give it (bandColor: by fixture; bandMeasure: its `leaf`). */
const leafCases = new Map();
for (const c of V.cases) {
  for (const check of c.checks) {
    if (check.type === "bandMeasure" && check.leaf) leafCases.set(check.leaf, c.name);
    if (check.type === "bandColor" && FIXTURE_AXIS[check.fixture]) leafCases.set(FIXTURE_AXIS[check.fixture][1], c.name);
  }
}
const sizeCache = new Map();
/** Output size of a case: the stored plan's output, the built plan's output, or the vector frame. */
function caseSize(c) {
  if (sizeCache.has(c.name)) return sizeCache.get(c.name);
  let out = c.plan && c.plan.output;
  if (!out && c.build) {
    try { out = JSON.parse(fs.readFileSync(path.join(dir, `plan_${c.name}.json`), "utf8")).output; } catch { out = null; }
  }
  const size = out && Number.isInteger(out.width) && Number.isInteger(out.height) ? [out.width, out.height] : [W, H];
  sizeCache.set(c.name, size);
  return size;
}
/** The measured 0..1 colour of a leaf for the cell (col, row) at frame k. */
const measuredLeaf = (col, row, k) => (name) => {
  const control = leafCases.get(name);
  if (!control) throw new Error(`no control case measures leaf ${name}`);
  const image = mp4At(outFile(control), k / FPS, caseSize(byName.get(control)));
  return px(image, gridAt(col, row)).map((v) => v / 255);
};

function readLog(id, name) {
  const file = path.join(dir, `log_${name}.json`);
  if (!fs.existsSync(file)) { fail(id, `missing ${path.basename(file)}`); return null; }
  let log;
  try { log = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fail(id, `${path.basename(file)} is not valid JSON`); return null; }
  if (log === null || typeof log !== "object" || Array.isArray(log)) {
    fail(id, `${path.basename(file)} must contain a JSON object`);
    return null;
  }
  return log;
}

function runCheck(id, c, file, check) {
  const size = caseSize(c);
  switch (check.type) {
    case "bandColor": {
      const [axis] = FIXTURE_AXIS[check.fixture] || [];
      if (check.axis !== axis) throw new Error(`axis ${check.axis} does not match ${check.fixture}`);
      for (const k of check.frames) {
        const image = mp4At(file, k / FPS, size);
        for (let row = 0; row < 4; row++) {
          for (let col = 0; col < 4; col++) {
            const band = bandOf(check.axis, col, row);
            expectNear(id, px(image, gridAt(col, row)), check.rgb[band], TOL[check.tol], `bandColor C${col}R${row} (band ${band}) frame ${k} ${image.label}`);
          }
        }
      }
      return;
    }
    case "bandMeasure": {
      for (const k of check.frames) {
        const image = mp4At(file, k / FPS, size);
        const bands = [0, 1, 2, 3].map((b) => show(px(image, check.axis === "rows" ? gridAt(0, b) : gridAt(b, 0))));
        note(id, `${check.leaf} frame ${k}: ${bands.join(" ")}`);
      }
      return;
    }
    case "blendCells": {
      const proxy = check.judgeProxy;
      for (const k of check.frames) {
        const image = mp4At(file, k / FPS, size);
        for (const cell of check.cells) {
          const leaf = measuredLeaf(cell.col, cell.row, k);
          const want = evaluate(check.expect, leaf).map((v) => v * 255);
          let tol;
          if (check.judge === "all") {
            tol = TOL[check.tol];
            if (typeof tol !== "number") throw new Error(`unknown named tolerance ${check.tol}`);
          } else if (check.judge === "sensitivity") {
            tol = cell.tol;
            if (proxy) {
              // The vector chose the cell with a nominal stand-in; recompute s from the measured colours.
              const s = sensitivity(check.expect, leaf);
              if (!(s <= SENSITIVITY_LIMIT)) { note(id, `${cell.id} frame ${k}: not judged, measured s ${s} > ${SENSITIVITY_LIMIT}`); continue; }
              tol = tolFromRule(check.tolRule, s);
            }
          } else {
            throw new Error(`unknown judge ${check.judge}`);
          }
          expectNear(id, px(image, cell.at), want, tol, `${check.label} ${cell.id} frame ${k} ${image.label}`);
        }
      }
      return;
    }
    default:
      throw new Error(`unknown check type ${check.type}`);
  }
}

/** app/dv-export.tsx writes the plan it built to plan_<name>.json. */
function checkBuiltPlan(id, c) {
  const filename = `plan_${c.name}.json`;
  const file = path.join(dir, filename);
  if (!fs.existsSync(file)) { fail(id, `missing ${filename}`); return; }
  let plan;
  try { plan = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fail(id, `${filename} is not valid JSON`); return; }
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) { fail(id, `${filename} must contain a JSON object`); return; }
  const layers = Array.isArray(plan.videoLayers) ? plan.videoLayers : [];
  const segmentsOf = (layer) => (Array.isArray(layer && layer.segments) ? layer.segments : []);
  const all = layers.flatMap(segmentsOf);
  const clips = (c.build.project.tracks || []).flatMap((t) => t.clips || []);
  const modes = [...new Set(clips.map((clip) => clip.blendMode).filter(Boolean))];
  const singleTrack = (c.build.project.tracks || []).filter((t) => t.type === "video").length === 1;
  if (singleTrack) {
    // A single-track project ignores blendMode: the plan stays v1 and carries no blend.
    if (plan.version !== 1) fail(id, `${filename}: version ${JSON.stringify(plan.version)}, expected 1`);
    if (all.some((s) => s && Object.prototype.hasOwnProperty.call(s, "blend"))) fail(id, `${filename}: a segment carries blend`);
    return;
  }
  if (plan.version !== 2) fail(id, `${filename}: version ${JSON.stringify(plan.version)}, expected 2`);
  if (!Array.isArray(plan.requires) || !plan.requires.includes("fx.blend")) fail(id, `${filename}: requires lacks fx.blend`);
  if (segmentsOf(layers[0]).some((s) => s && s.blend !== undefined)) fail(id, `${filename}: layer 0 carries blend`);
  const upper = layers.slice(1).flatMap(segmentsOf);
  if (upper.length === 0) fail(id, `${filename}: no segment above layer 0`);
  upper.forEach((s, index) => {
    if (!s || !modes.includes(s.blend)) fail(id, `${filename}: upper segment ${index} blend ${JSON.stringify(s && s.blend)}, expected one of ${JSON.stringify(modes)}`);
  });
  if (clips.some((clip) => clip.speedRamp)) {
    const validSpeed = (s) => !!s && typeof s.speed === "number" && Number.isFinite(s.speed) && s.speed > 0;
    if (upper.length < 2) fail(id, `${filename}: overlay has ${upper.length} segment(s), a compiled ramp needs at least 2`);
    else if (!upper.every(validSpeed)) fail(id, `${filename}: an overlay segment lacks a finite positive numeric speed`);
    else if (new Set(upper.map((s) => s.speed)).size < 2) fail(id, `${filename}: every overlay segment has the same speed ${upper[0].speed}, so the ramp was not compiled`);
  }
}

function runCase(c) {
  const id = c.id;
  gate(id);
  try {
    const log = readLog(id, c.name);
    if (log && log.error) fail(id, `native error ${log.error.code}: ${log.error.message}`);
    if (c.build) checkBuiltPlan(id, c);
    const file = outFile(c.name);
    if (!fs.existsSync(file)) { fail(id, `missing ${path.basename(file)}`); return; }
    for (const check of c.checks) {
      try { runCheck(id, c, file, check); } catch (e) { fail(id, `${check.type}: ${e.message}`); }
    }
  } catch (e) {
    fail(id, e.message);
  }
}

// ---- BL-DV-LOG ---------------------------------------------------------------------------------------------------
function runLogs() {
  const id = V.gates.log.id;
  gate(id);
  const want = JSON.stringify([...V.capabilities].sort());
  if (V.capabilities.length !== 15) { fail(id, `vectors capabilities must have 15 names, got ${V.capabilities.length}`); return; }
  const patterns = V.forbiddenTempPatterns.map((p) => new RegExp(p));
  const entries = [...V.cases.map((c) => ({ name: c.name, kind: "mp4" })), ...(skipFrames ? [] : V.frameCases.map((c) => ({ name: c.name, kind: "frame" })))];
  const durations = [];
  for (const { name, kind } of entries) {
    const log = readLog(id, name);
    if (!log) continue;
    const { capabilities } = log;
    if (!Array.isArray(capabilities) || JSON.stringify([...capabilities].sort()) !== want) {
      fail(id, `log_${name}.json: capabilities ${JSON.stringify(capabilities)}, expected ${want}`);
    }
    if (log.renderFrameVersion !== V.renderFrameVersion) {
      fail(id, `log_${name}.json: renderFrameVersion ${JSON.stringify(log.renderFrameVersion)}, expected ${V.renderFrameVersion}`);
    }
    const isStrings = (v) => Array.isArray(v) && v.every((item) => typeof item === "string");
    if (!isStrings(log.tempAfter)) fail(id, `log_${name}.json: tempAfter missing or not an array of strings`);
    else {
      for (const entry of log.tempAfter) {
        if (patterns.some((p) => p.test(entry))) fail(id, `log_${name}.json: temporary file left: ${entry}`);
      }
    }
    const validMs = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
    let elapsed;
    if (kind === "mp4") {
      if (!isStrings(log.filesAfter)) fail(id, `log_${name}.json: filesAfter missing or not an array of strings`);
      else if (log.filesAfter.some((f) => f.includes(".partial"))) fail(id, `log_${name}.json: partial file left`);
      if (!validMs(log.elapsedMs)) fail(id, `log_${name}.json: no elapsedMs recorded`);
      else elapsed = log.elapsedMs;
    } else {
      if (!Array.isArray(log.attempts) || log.attempts.length === 0) fail(id, `log_${name}.json: attempts missing, empty or not an array`);
      else if (!log.attempts.every((a) => a && validMs(a.elapsedMs))) fail(id, `log_${name}.json: an attempt lacks a finite non-negative elapsedMs`);
      else elapsed = log.attempts[0].elapsedMs;
    }
    if (elapsed !== undefined) durations.push(`${name} ${Math.round(elapsed)}ms`);
  }
  const partial = fs.readdirSync(dir).filter((f) => f.includes(".partial"));
  if (partial.length) fail(id, `partial files in the run directory: ${partial.join(", ")}`);
  if (durations.length) note(id, `elapsed: ${durations.join(", ")}`);
}

// ---- frame cases ------------------------------------------------------------------------------------------------
function runFrameCase(f) {
  const id = f.id;
  gate(id);
  if (skipFrames) { results.get(id).status = "NOT-RUN"; return; }
  try {
    const log = readLog(id, f.name);
    if (!log) return;
    const [w, h] = f.size;
    const attempt = Array.isArray(log.attempts) ? log.attempts.find((a) => a.frameIndex === f.frameIndex) : undefined;
    if (!attempt) { fail(id, `log has no attempt for frame ${f.frameIndex}`); return; }
    if (attempt.error) { fail(id, `native error ${attempt.error.code}: ${attempt.error.message}`); return; }
    if (!attempt.result || attempt.result.frameIndex !== f.frameIndex || attempt.result.width !== w || attempt.result.height !== h) {
      fail(id, `result ${JSON.stringify(attempt.result)}, expected frame ${f.frameIndex} at ${w}x${h}`);
    }
    if (attempt.fileExists !== true) fail(id, `fileExists is ${attempt.fileExists}`);
    const planCase = byName.get(f.planCase);
    if (!planCase) throw new Error(`unknown planCase ${f.planCase}`);
    const image = png(path.join(dir, f.output), f.size);
    const video = mp4At(outFile(f.planCase), f.frameIndex / FPS, caseSize(planCase));
    const sx = w / W;
    const sy = h / H;
    for (const [cell, [x, y]] of Object.entries(V.cells)) {
      const at = [Math.round(x * sx), Math.round(y * sy)];
      expectNear(id, px(image, at), px(video, at), TOL.png, `cell ${cell} ${image.label} vs ${video.label} (${f.path} path)`);
    }
  } catch (e) {
    fail(id, e.message);
  }
}

if (selfOnly) {
  runSelf();
} else {
  runF0();
  runSelf();
  for (const c of V.cases) runCase(c);
  runLogs();
  for (const f of V.frameCases) runFrameCase(f);
}

let failed = 0;
let notRun = 0;
for (const id of order) {
  const r = results.get(id);
  console.log(`${id} ${r.status}`);
  for (const line of r.notes) console.error(`  ${id}: ${line}`);
  if (r.status === "FAIL") failed++;
  if (r.status === "NOT-RUN") notRun++;
}
if (notRun) console.error(`${notRun} frame cases NOT-RUN: this is not a full pass`);
process.exit(failed ? 1 : notRun ? 3 : 0);
NODE
