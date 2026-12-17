#!/usr/bin/env bash
# Checks the device cases of the clip-mask SPEC (.omc/plans/render-plan-v2-mask-spec.md, sections 4 and 12.2)
# against the files a dv-export run with set=mask left in <dir>:  out_<name>.mp4, frame_<name>.png and
# log_<name>.json  for the cases in modules/native-export/test-vectors/mask-v2-dv.json (see its logContract).
#
#   scripts/dv-mask-check.sh <dir> [vectors.json]
#   scripts/dv-mask-check.sh --self-test [vectors.json]      (MK-DV-SELF only; needs no media and no <dir>)
#
# Prints one line per gate:  MK-DV-F0 | MK-DV-SELF | MK-DV-00a..d | MK-DV-01 .. MK-DV-30 | MK-DV-LOG | MK-DF-1 .. MK-DF-5
#                            PASS|FAIL|SKIP|NOT-RUN   (reasons go to stderr)
# A case whose output or log is absent from <dir> FAILs with "missing ..." (same convention as dv-blend-check.sh).
# MK-DV-28 / MK-DV-29 (build) also read plan_<name>.json, the plan app/dv-export.tsx built, and FAIL when it is absent.
# MK-DV-SELF checks (1) the section 4 formulas against the `coverage`, `combined` and `pixels` vectors of mask-v2.json
# within 1e-9, (2) the section 4.6 table, and (3) the device vectors themselves: every check type is known, every
# probe's nominal M and its selection condition (section 12.2) are recomputed.
# Expected values are computed here from the SPEC section 4 formulas on the measured control colours (the flat region
# of control_quad / control_base / control_quad_look / control_chroma that the probe maps to), never from the app's
# logs and never from lib/.
#
# Exit status: 0 everything ran and passed, 1 any gate failed, 2 usage / missing tools,
#              3 nothing failed but the frame cases were not run (DV_SKIP_FRAMES=1; not a full pass).
#
# Environment:
#   DV_FIXTURE_DIR       where mask-quad.mp4 and mask-base.mp4 are (default <dir>)
#   DV_REQUIRE_F0=1      a missing fixture fails MK-DV-F0 instead of SKIP
#   DV_SKIP_FRAMES=1     MP4 cases only; MK-DF-n print NOT-RUN
#
# MK-DV-REG (not run here): the 16 existing sets (adjust, audio-duck, audio-fx, blend, chroma, freeze, freeze-boundary,
# geom, key, layer-multi, look, reverse, sticker, transform, transition, transition-motion) must still PASS with their
# own scripts:
#   scripts/dv-{adjust,audio-duck,audio-fx,blend,chroma,freeze,freeze-boundary,geom,key,layer-multi,look,reverse,sticker,transform,transition,transition-motion}-check.sh
# MK-DV-PV (not run here): manual, iOS only (previewCapabilities has fx.mask; a rect_feather project previews).
#
# Fixtures (both 1280x720, 30 fps constant, 3 s = 90 frames, H.264 yuv420p tagged BT.709 limited, no audio).
#   mask-quad.mp4  four 640x360 quadrants: TL (200,60,120)  TR (60,180,220)  BL (215,215,215)  BR (40,40,40)
#   mask-base.mp4  flat (64,96,160)
# MK-DV-00d and MK-DV-16 also use chroma.mp4 (recipe: the header of scripts/dv-chroma-check.sh). Recipe:
#
#   c() { printf 'color=c=0x%s:s=%s:r=30:d=3,format=rgb24' "$1" "$2"; }
#   enc() { ffmpeg -y "$@" -c:v libx264 -bf 0 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv -movflags +write_colr; }
#   tag() { ffmpeg -y -i "$1" -c copy -bsf:v h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1 \
#                  -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +write_colr "$2"; }
#   tv='scale=out_color_matrix=bt709:out_range=tv,format=yuv420p'
#   enc -f lavfi -i "$(c C83C78 640x360)" -f lavfi -i "$(c 3CB4DC 640x360)" -f lavfi -i "$(c D7D7D7 640x360)" \
#       -f lavfi -i "$(c 282828 640x360)" -filter_complex "[0][1]hstack[t];[2][3]hstack[b];[t][b]vstack,$tv" raw-quad.mp4
#   enc -f lavfi -i "$(c 4060A0 1280x720)" -vf "$tv" raw-base.mp4
#   tag raw-quad.mp4 mask-quad.mp4; tag raw-base.mp4 mask-base.mp4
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
vectors=${2:-$here/../modules/native-export/test-vectors/mask-v2-dv.json}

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
const KNOWN_CHECK_TYPES = ["cells", "probes", "mixProbes"];
/** SPEC 12.2 tolerances, hand copied. */
const SPEC_TOL = { bg: 4, parity: 6, ramp: 10, png: 3, hold: 12, stackExtra: 6, abs: 28 };
/** Fixture frames of a control case; a later frame index measures the control at frame 60 (the controls are still). */
const CONTROL_FRAMES = 90;
/** The hard colour edges of each control (fixture pixels). */
const CONTROL_EDGES = {
  control_quad: [[640], [360]],
  control_quad_look: [[640], [360]],
  control_chroma: [[320, 640, 960], [360]],
  control_base: [[], []],
};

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

// ---- SPEC section 4 (double precision) ------------------------------------------------------------------------
const clamp01 = (x) => Math.min(1, Math.max(0, x));
/** 4.2: the shape distance d, or null for a zero-area mask. */
function distance(mask, u, v) {
  const hw = mask.width / 200;
  const hh = mask.height / 200;
  if (hw <= 0 || hh <= 0) return null;
  const qx = Math.abs(u - (mask.x / 100 + hw)) / hw;
  const qy = Math.abs(v - (mask.y / 100 + hh)) / hh;
  return mask.shape === "ellipse" ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy);
}
/** 4.2: m of one mask, inversion included. */
function coverage(mask, u, v) {
  if (mask.shape !== "rectangle" && mask.shape !== "ellipse") throw new Error(`unknown mask shape ${JSON.stringify(mask.shape)}`);
  const f = mask.feather / 50;
  const d = distance(mask, u, v);
  let s = 0;
  if (d !== null) {
    if (f === 0) s = d < 1 ? 1 : 0;
    else {
      const t = clamp01((1 - d) / f);
      s = t * t * (3 - 2 * t);
    }
  }
  return mask.inverted ? 1 - s : s;
}
/** 4.3: the product over the clip's masks (1 for an empty list). */
function alphaOf(masks, u, v) {
  let m = 1;
  for (const mask of masks) m *= coverage(mask, u, v);
  return m;
}
/** 4.2 of the blend-mode SPEC: B(Cb, Cs) for one channel. */
function B(mode, cbIn, csIn) {
  const cb = clamp01(cbIn);
  const cs = clamp01(csIn);
  switch (mode) {
    case "multiply": return cb * cs;
    case "screen": return cb + cs - cb * cs;
    case "overlay": return cb <= 0.5 ? 2 * cb * cs : cs + (2 * cb - 1) - cs * (2 * cb - 1);
    case "difference": return Math.abs(cb - cs);
    default: throw new Error(`unknown blend mode ${JSON.stringify(mode)}`);
  }
}
/**
 * 4.4: one layer over an opaque backdrop. P = premultiplied [r, g, b, a] (0..1, the mask already multiplied in),
 * cb = backdrop [r, g, b], o = opacity, mode = blend mode or null (source-over).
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

// ---- scene geometry -------------------------------------------------------------------------------------------
/** The inverse of key.transform: output pixel -> point before the transform; null when nothing is drawn. */
function beforeTransform(t, size, x, y) {
  if (!t) return [x, y];
  if (!(t.scale > 0)) return null;
  const exact = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] };
  const turn = ((t.rotation % 360) + 360) % 360;
  const [cos, sin] = exact[turn] || [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)];
  const cx = size[0] / 2;
  const cy = size[1] / 2;
  const ux = x - cx - t.x * size[0];
  const uy = y - cy - t.y * size[1];
  return [cx + (cos * ux + sin * uy) / t.scale, cy + (cos * uy - sin * ux) / t.scale];
}
/** (u, v) of the layer's picture under the output point, or null outside the picture. */
function uvAt(layer, size, x, y) {
  const q = beforeTransform(layer.transform, size, x, y);
  if (!q) return null;
  const [rx, ry, rw, rh] = layer.rect;
  if (!(q[0] >= rx && q[0] < rx + rw && q[1] >= ry && q[1] < ry + rh)) return null;
  return [(q[0] - rx) / rw, (q[1] - ry) / rh];
}
/** M of the layer at the output point: 0 outside the picture, 1 for a layer without mask. */
function layerAlpha(layer, size, x, y) {
  const uv = uvAt(layer, size, x, y);
  if (!uv) return 0;
  return layer.masks ? alphaOf(layer.masks, uv[0], uv[1]) : 1;
}
/** The fixture pixel position that (u, v) of the layer shows (crop, then flip). */
function fixtureAt(layer, uv) {
  const crop = layer.crop || { l: 0, t: 0, r: 0, b: 0 };
  const u = layer.flipH ? 1 - uv[0] : uv[0];
  return [(crop.l + u * (1 - crop.l - crop.r)) * W, (crop.t + uv[1] * (1 - crop.t - crop.b)) * H];
}
/** The centre of the flat region of a control that holds the fixture point. */
function regionCentre(control, point) {
  const edges = CONTROL_EDGES[control];
  if (!edges) throw new Error(`unknown control ${control}`);
  return [0, 1].map((axis) => {
    const bounds = [0, ...edges[axis], axis === 0 ? W : H];
    let i = 0;
    while (i < bounds.length - 2 && point[axis] >= bounds[i + 1]) i++;
    return (bounds[i] + bounds[i + 1]) / 2;
  });
}
const blockCentres = ([x, y]) => {
  const list = [];
  for (let dy = -2; dy < 2; dy++) for (let dx = -2; dx < 2; dx++) list.push([x + dx + 0.5, y + dy + 0.5]);
  return list;
};
/**
 * 4.4 over the 16 pixel centres of the probe block, layer by layer from the background.
 * colourOf(control, fixturePoint) gives the straight [r, g, b] (0..1) of the picture there.
 */
function expectedAt(scene, size, probe, colourOf) {
  const sum = [0, 0, 0];
  const centres = blockCentres(probe.at);
  for (const [x, y] of centres) {
    let C = scene.background.map((v) => v / 255);
    for (const layer of scene.layers) {
      const uv = uvAt(layer, size, x, y);
      if (!uv) continue;
      const keyAlpha = typeof probe.keyAlpha === "number" ? probe.keyAlpha : 1;
      const a = (layer.masks ? alphaOf(layer.masks, uv[0], uv[1]) : 1) * keyAlpha;
      if (a === 0) continue;
      const colour = colourOf(layer.control, fixtureAt(layer, uv));
      C = composite(layer.blend, [colour[0] * a, colour[1] * a, colour[2] * a, a], C, layer.opacity);
    }
    C.forEach((v, i) => { sum[i] += v; });
  }
  return sum.map((v) => (v / centres.length) * 255);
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
const show = (rgb) => `rgb(${rgb.map((v) => v.toFixed(1)).join(",")})`;
const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
function expectNear(id, got, want, tol, label) {
  if (typeof tol !== "number") { fail(id, `${label}: no tolerance`); return; }
  const d = maxDiff(got, want);
  if (!(d <= tol)) fail(id, `${label}: expected ${show(want)} +/-${tol}, got ${show(got)} (off by ${d.toFixed(1)})`);
}

// ---- MK-DV-F0 -------------------------------------------------------------------------------------------------
const FIXTURE_CELLS = {
  "mask-quad.mp4": [[[320, 180], "TL"], [[960, 180], "TR"], [[320, 540], "BL"], [[960, 540], "BR"]],
  "mask-base.mp4": [[[320, 180], null], [[960, 180], null], [[320, 540], null], [[960, 540], null]],
};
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
      const cells = FIXTURE_CELLS[name];
      if (!cells) throw new Error(`no layout known for ${name}`);
      const image = mp4At(file, f0.t, [W, H]);
      for (const [at, quadrant] of cells) {
        const want = quadrant ? V.nominal.quad[quadrant] : V.nominal.base;
        expectNear(id, px(image, at), want, TOL.abs, `${name} at (${at})`);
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

// ---- MK-DV-SELF -------------------------------------------------------------------------------------------------
/** SPEC 4.6, hand copied. */
const rectMask = (x, y, width, height, feather, inverted = false) => ({ shape: "rectangle", x, y, width, height, feather, inverted });
const ellipseMask = (x, y, width, height, feather, inverted = false) => ({ shape: "ellipse", x, y, width, height, feather, inverted });
const SPEC_A = rectMask(25, 25, 50, 50, 10);
const SPEC_46 = [
  [[SPEC_A], [[0.5, 0.5, 1], [0.7, 0.5, 1], [0.7125, 0.5, 0.84375], [0.725, 0.5, 0.5], [0.7375, 0.5, 0.15625], [0.75, 0.5, 0], [0.8, 0.5, 0], [0.725, 0.2875, 0.5]]],
  [[ellipseMask(25, 25, 50, 50, 10)], [[0.62, 0.59, 1], [0.68, 0.635, 0.5], [0.725, 0.5, 0.5], [0.65, 0.7, 0]]],
  [[ellipseMask(0, 0, 100, 100, 50)], [[0.5, 0.5, 1], [0.75, 0.5, 0.5], [0.5, 0.125, 0.15625], [0.8, 0.9, 0]]],
  [[rectMask(10, 20, 30, 40, 0)], [[0.25, 0.4, 1], [0.39, 0.4, 1], [0.41, 0.4, 0], [0.25, 0.61, 0]]],
  [[rectMask(25, 25, 50, 50, 10, true)], [[0.5, 0.5, 0], [0.725, 0.5, 0.5], [0.8, 0.5, 1]]],
  [[rectMask(30, 30, 0, 40, 0)], [[0.3, 0.5, 0], [0.5, 0.5, 0]]],
  [[rectMask(30, 30, 0, 40, 0, true)], [[0.3, 0.5, 1], [0.5, 0.5, 1]]],
  [[SPEC_A, ellipseMask(25, 25, 50, 50, 50, true)], [[0.5, 0.5, 0], [0.6, 0.5, 0.352], [0.725, 0.5, 0.486]]],
];

function runSelf() {
  const self = V.gates.self;
  const id = self.id;
  const tol = self.tolerance;
  gate(id);
  if (tol !== 1e-9) fail(id, `tolerance is ${tol}, expected 1e-9`);
  let worst = 0;
  const compare = (what, got, want) => {
    const d = Math.abs(got - want);
    if (!(d <= tol)) { fail(id, `${what}: formula ${got}, vector ${want}`); return; }
    worst = Math.max(worst, d);
  };
  for (const [masks, rows] of SPEC_46) for (const [u, v, want] of rows) compare(`4.6 M(${u}, ${v})`, alphaOf(masks, u, v), want);
  const P = [0.375, 0.375, 0.375, 0.5];
  const backdrop = [0.25, 0.25, 0.25];
  compare("4.6 composite none o=1", composite(null, P, backdrop, 1)[0], 0.5);
  compare("4.6 composite multiply o=1", composite("multiply", P, backdrop, 1)[0], 0.21875);
  compare("4.6 composite none o=0.5", composite(null, P, backdrop, 0.5)[0], 0.375);
  compare("4.6 composite multiply o=0.5", composite("multiply", P, backdrop, 0.5)[0], 0.234375);
  compare("4.6 composite chroma", composite(null, [0.1875, 0.1875, 0.1875, 0.25], backdrop, 1)[0], 0.375);

  const file = path.join(path.dirname(vectorsPath), self.vectors);
  let S;
  try { S = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { fail(id, `cannot read ${file}: ${e.message}`); }
  if (S) {
    for (const member of self.members) if (!Array.isArray(S[member]) || S[member].length === 0) fail(id, `${self.vectors} has no ${member} entries`);
    for (const v of S.coverage || []) {
      try { compare(v.id, coverage(v.mask, v.u, v.v), v.out); } catch (e) { fail(id, `${v.id}: ${e.message}`); }
    }
    for (const v of S.combined || []) {
      try { compare(v.id, alphaOf(v.masks, v.u, v.v), v.out); } catch (e) { fail(id, `${v.id}: ${e.message}`); }
    }
    for (const v of S.pixels || []) {
      try {
        const m = alphaOf(v.masks, v.u, v.v);
        compare(`${v.id} m`, m, v.m);
        const got = composite(v.mode, v.source.map((x) => (x / 255) * m), v.backdrop.map((x) => x / 255), v.opacity);
        got.forEach((x, i) => {
          compare(`${v.id} out[${i}]`, x, v.out[i]);
          if (!(Math.abs(x * 255 - v.bytes[i]) <= 0.5 + 1e-6)) fail(id, `${v.id} bytes[${i}]: formula ${x * 255}, vector ${v.bytes[i]}`);
        });
      } catch (e) { fail(id, `${v.id}: ${e.message}`); }
    }
    note(id, `${(S.coverage || []).length} coverage, ${(S.combined || []).length} combined, ${(S.pixels || []).length} pixel vectors, largest deviation ${worst.toExponential(2)}`);
  }
  try { selfVectors(id); } catch (e) { fail(id, `vectors: ${e.message}`); }
}

/** SPEC 12.2 selection condition of one probe, recomputed. Returns nothing; reports to the gate. */
function selfProbe(id, label, scene, size, probe, softPicture) {
  const [outW, outH] = size;
  const [ax, ay] = probe.at;
  if (!(Number.isInteger(ax) && Number.isInteger(ay) && ax >= 2 && ay >= 2 && ax <= outW - 2 && ay <= outH - 2)) {
    fail(id, `${label}: at (${probe.at}) is not an inner integer position`);
    return;
  }
  const masked = scene.layers.filter((l) => l.masks);
  const blocks = masked.map((l) => blockCentres(probe.at).map(([x, y]) => layerAlpha(l, size, x, y)));
  const flat = blocks.flat();
  if (probe.kind === "backdrop") {
    if (probe.keyAlpha !== 0 && !flat.every((m) => m === 0)) fail(id, `${label}: backdrop needs M = 0 on every pixel`);
  } else if (probe.kind === "picture") {
    const floor = softPicture ? 1 - 1 / 255 : 1;
    if (!blocks.every((list) => list.every((m) => m === 0) || list.every((m) => m >= floor))) fail(id, `${label}: picture needs M = 0 or 1 on every pixel`);
    if (masked.length && !blocks.some((list) => list.every((m) => m >= floor))) fail(id, `${label}: picture needs a layer with M = 1`);
  } else if (probe.kind === "ramp") {
    if (!blocks.every((list) => Math.max(...list) - Math.min(...list) <= 0.08)) fail(id, `${label}: ramp spans more than 0.08 of M in the block`);
    if (!flat.some((m) => m > 0 && m < 1)) fail(id, `${label}: ramp has no partial M`);
  } else {
    fail(id, `${label}: unknown kind ${probe.kind}`);
  }
  // 8 pixels away from hard mask edges, colour edges of the control and the sides of the picture rectangle.
  for (const [dx, dy] of [[-8, 0], [8, 0], [0, -8], [0, 8], [-8, -8], [8, 8], [-8, 8], [8, -8]]) {
    const x = ax + dx;
    const y = ay + dy;
    for (const layer of scene.layers) {
      const here = uvAt(layer, size, ax, ay);
      const there = uvAt(layer, size, x, y);
      if (x >= 0 && x <= outW && y >= 0 && y <= outH && (here === null) !== (there === null)) {
        fail(id, `${label}: less than 8 px from a side of the picture rectangle`);
      }
      if (!here || !there) continue;
      for (const mask of layer.masks || []) {
        if (mask.feather === 0 && coverage(mask, there[0], there[1]) !== coverage(mask, here[0], here[1])) fail(id, `${label}: less than 8 px from a hard mask edge`);
      }
      if (layerAlpha(layer, size, ax, ay) === 0) continue;
      const edges = CONTROL_EDGES[layer.control];
      const from = fixtureAt(layer, here);
      const to = fixtureAt(layer, there);
      for (const axis of [0, 1]) {
        for (const edge of edges[axis]) {
          if (!((from[axis] - edge) * (to[axis] - edge) > 0)) fail(id, `${label}: less than 8 px from a colour edge of ${layer.control}`);
        }
      }
    }
  }
  const nominal = scene.layers.map((l) => (l.masks ? layerAlpha(l, size, ax, ay) : null));
  const stored = scene === probe.sceneB ? probe.mb : probe.m;
  if (!Array.isArray(stored) || stored.length !== nominal.length ||
      !nominal.every((m, i) => (m === null ? stored[i] === null : Math.abs(m - stored[i]) <= 1e-9))) {
    fail(id, `${label}: nominal M ${JSON.stringify(nominal)}, vector ${JSON.stringify(stored)}`);
  }
}

/** The device vectors against this script: check types, tolerances, probe nominal M and selection conditions. */
function selfVectors(id) {
  for (const t of Object.keys(V.checkTypes)) if (!KNOWN_CHECK_TYPES.includes(t)) fail(id, `checkTypes has ${t}, which this script does not handle`);
  if (!V.capabilities || V.capabilities.length !== 19 || V.capabilities[6] !== "fx.mask") fail(id, `capabilities must have 19 names with fx.mask at index 6`);
  for (const [name, value] of Object.entries(SPEC_TOL)) if (TOL[name] !== value) fail(id, `tolerance.${name} is ${TOL[name]}, expected ${value}`);
  const allowedTol = [
    { picture: SPEC_TOL.parity, backdrop: SPEC_TOL.bg, ramp: SPEC_TOL.ramp },
    { picture: SPEC_TOL.hold, backdrop: SPEC_TOL.hold, ramp: SPEC_TOL.hold },
    { picture: SPEC_TOL.parity + SPEC_TOL.stackExtra, backdrop: SPEC_TOL.bg + SPEC_TOL.stackExtra, ramp: SPEC_TOL.ramp + SPEC_TOL.stackExtra },
  ].map((t) => JSON.stringify(t));
  const controls = new Set(V.cases.map((c) => c.name).filter((n) => n.startsWith("control_")));
  for (const name of Object.keys(CONTROL_EDGES)) if (!controls.has(name)) fail(id, `no case ${name}`);
  let count = 0;
  for (const c of V.cases) {
    if (c.name.startsWith("control_")) continue;
    const size = c.size || [W, H];
    const kinds = { picture: 0, backdrop: 0, ramp: 0 };
    const rampValues = [];
    let feathered = false;
    for (const check of c.checks) {
      if (!KNOWN_CHECK_TYPES.includes(check.type) || !V.checkTypes[check.type]) { fail(id, `${c.id}: unknown check type ${check.type}`); continue; }
      if (check.type === "cells") continue;
      if (!allowedTol.includes(JSON.stringify(check.tol))) fail(id, `${c.id}: tol ${JSON.stringify(check.tol)} is not a section 12.2 set`);
      const scenes = check.type === "mixProbes" ? [check.scene, check.sceneB] : [check.scene];
      if (scenes.some((s) => s.layers.some((l) => (l.masks || []).some((m) => m.feather > 0)))) feathered = true;
      for (const probe of check.probes) {
        count++;
        kinds[probe.kind] = (kinds[probe.kind] || 0) + 1;
        selfProbe(id, `${c.id} ${probe.id}`, check.scene, size, probe, check.softPicture === true);
        if (check.type === "mixProbes") {
          selfProbe(id, `${c.id} ${probe.id} (B)`, check.sceneB, size, { at: probe.at, kind: "picture", m: probe.mb }, false);
        }
        if (probe.kind === "ramp") {
          const partial = probe.m.find((m) => m !== null && m > 0 && m < 1);
          if (partial >= 0.15 && partial <= 0.85) rampValues.push(partial);
        }
      }
    }
    if (kinds.backdrop < 2) fail(id, `${c.id}: ${kinds.backdrop} backdrop probes, fewer than 2`);
    if (c.name !== "zero_area" && kinds.picture < 2) fail(id, `${c.id}: ${kinds.picture} picture probes, fewer than 2`);
    if (feathered) {
      const spread = [];
      for (const m of rampValues.sort((a, b) => a - b)) if (!spread.length || m - spread[spread.length - 1] >= 0.2) spread.push(m);
      if (spread.length < 3) fail(id, `${c.id}: fewer than 3 ramp probes with nominal M in [0.15, 0.85] spaced by 0.2`);
    }
  }
  for (const f of V.frameCases) {
    const target = V.cases.find((c) => c.name === f.planCase);
    if (!target) fail(id, `${f.id}: unknown planCase ${f.planCase}`);
    else if (!target.checks.some((check) => check.probes && check.frames.includes(f.frameIndex))) fail(id, `${f.id}: ${f.planCase} does not judge frame ${f.frameIndex}`);
  }
  note(id, `${count} probes agree with their nominal M and selection condition`);
}

// ---- export cases -----------------------------------------------------------------------------------------------
const byName = new Map(V.cases.map((c) => [c.name, c]));
const outFile = (name) => path.join(dir, `out_${name}.mp4`);
/** Output size of a case: the vector's size member or the vector frame. */
const caseSize = (c) => c.size || [W, H];
/** The measured straight 0..1 colour of a control at the flat region that holds the fixture point, at frame k. */
const measuredColour = (k) => (control, point) => {
  if (!byName.has(control)) throw new Error(`no control case ${control}`);
  const image = mp4At(outFile(control), (k < CONTROL_FRAMES ? k : 60) / FPS, caseSize(byName.get(control)));
  return px(image, regionCentre(control, point)).map((v) => v / 255);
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
    case "cells": {
      const tol = TOL[check.tol];
      for (const k of check.frames) {
        const image = mp4At(file, k / FPS, size);
        for (const cell of check.cells) expectNear(id, px(image, cell.at), cell.rgb, tol, `cell (${cell.at}) frame ${k} ${image.label}`);
      }
      return;
    }
    case "probes": {
      for (const k of check.frames) {
        const image = mp4At(file, k / FPS, size);
        for (const probe of check.probes) {
          const want = expectedAt(check.scene, size, probe, measuredColour(k));
          expectNear(id, px(image, probe.at), want, check.tol[probe.kind], `${check.label} ${probe.id} (${probe.at}) frame ${k} ${image.label}`);
        }
      }
      return;
    }
    case "mixProbes": {
      for (const k of check.frames) {
        const image = mp4At(file, k / FPS, size);
        for (const probe of check.probes) {
          const a = expectedAt(check.scene, size, probe, measuredColour(k));
          const b = expectedAt(check.sceneB, size, probe, measuredColour(k));
          const want = a.map((v, i) => (1 - check.t) * v + check.t * b[i]);
          expectNear(id, px(image, probe.at), want, check.tol[probe.kind], `${check.label} ${probe.id} (${probe.at}) frame ${k} ${image.label}`);
        }
      }
      return;
    }
    default:
      throw new Error(`unknown check type ${check.type}`);
  }
}

/** app/dv-export.tsx writes the plan it built to plan_<name>.json. c.built says what it must hold. */
function checkBuiltPlan(id, c) {
  const filename = `plan_${c.name}.json`;
  const file = path.join(dir, filename);
  if (!fs.existsSync(file)) { fail(id, `missing ${filename}`); return; }
  let plan;
  try { plan = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fail(id, `${filename} is not valid JSON`); return; }
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) { fail(id, `${filename} must contain a JSON object`); return; }
  const want = c.built;
  const layers = Array.isArray(plan.videoLayers) ? plan.videoLayers : [];
  if (plan.version !== 2) fail(id, `${filename}: version ${JSON.stringify(plan.version)}, expected 2`);
  if (JSON.stringify(plan.requires) !== JSON.stringify(want.requires)) fail(id, `${filename}: requires ${JSON.stringify(plan.requires)}, expected ${JSON.stringify(want.requires)}`);
  if (layers.length !== want.layers) { fail(id, `${filename}: ${layers.length} video layers, expected ${want.layers}`); return; }
  const sameMask = (a, b) => !!a && Object.keys(a).length === 7 && Object.keys(b).every((key) => a[key] === b[key]);
  layers.forEach((layer, index) => {
    const segments = Array.isArray(layer && layer.segments) ? layer.segments : [];
    if (segments.length === 0) fail(id, `${filename}: layer ${index} has no segment`);
    segments.forEach((s, n) => {
      const label = `${filename}: layer ${index} segment ${n}`;
      if (index !== want.maskedLayer) {
        if (Object.prototype.hasOwnProperty.call(s, "masks")) fail(id, `${label} carries masks`);
        return;
      }
      if (!Array.isArray(s.masks) || s.masks.length !== want.masks.length || !s.masks.every((m, i) => sameMask(m, want.masks[i]))) {
        fail(id, `${label}: masks ${JSON.stringify(s.masks)}, expected ${JSON.stringify(want.masks)}`);
      }
      if (want.blend && s.blend !== want.blend) fail(id, `${label}: blend ${JSON.stringify(s.blend)}, expected ${want.blend}`);
    });
    if (index === want.maskedLayer && want.ramp) {
      if (segments.length < 2 || new Set(segments.map((s) => s.speed)).size < 2) fail(id, `${filename}: the speed ramp was not compiled into pieces`);
    }
  });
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

// ---- MK-DV-LOG ---------------------------------------------------------------------------------------------------
function runLogs() {
  const id = V.gates.log.id;
  gate(id);
  const want = JSON.stringify([...V.capabilities].sort());
  if (V.capabilities.length !== 19) { fail(id, `vectors capabilities must have 19 names, got ${V.capabilities.length}`); return; }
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
    const probes = planCase.checks.filter((check) => check.probes && check.frames.includes(f.frameIndex)).flatMap((check) => check.probes);
    if (probes.length === 0) throw new Error(`${f.planCase} has no probes at frame ${f.frameIndex}`);
    for (const probe of probes) {
      expectNear(id, px(image, probe.at), px(video, probe.at), TOL.png, `${probe.id} (${probe.at}) ${image.label} vs ${video.label} (${f.path} path)`);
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
