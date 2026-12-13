#!/usr/bin/env bash
# Checks the device cases of the multi-layer video SPEC (.omc/plans/render-plan-v2-layer-multi-spec.md, sections 4, 11.2
# and 13.2) against the files a dv-export run with set=layer-multi left in <dir>:  out_<name>.mp4, frame_<name>.png and
# log_<name>.json  for the cases in modules/native-export/test-vectors/layer-multi-v2-dv.json (see its logContract).
#
#   scripts/dv-layer-multi-check.sh <dir> [vectors.json]
#   scripts/dv-layer-multi-check.sh --self-test [vectors.json]      (LM-DV-SELF only; needs no media and no <dir>)
#
# Prints one line per gate:  LM-DV-F0 | LM-DV-SELF | LM-DV-00a..c | LM-DV-01 .. LM-DV-18 | LM-DV-19 | LM-DV-LOG | LM-DF-1 .. LM-DF-5
#                            PASS|FAIL|SKIP|NOT-RUN   (reasons go to stderr)
# A case whose output or log is absent from <dir> FAILs with "missing ..." (same convention as dv-chroma-check.sh).
# LM-DV-17 / LM-DV-18 (build) also read plan_<name>.json, the plan app/dv-export.tsx built, and FAIL when it is absent.
# LM-DV-SELF checks (1) the compositing formula of SPEC section 4 against the `over` and `straight` vectors of
# layer-multi-v2.json within 1e-9, and (2) the device vectors themselves: each stored plan is a valid v2 multi-layer plan,
# every measurement point lies 16 px or more inside / outside the picture rectangle of the layer it claims to see and 3
# frames or more away from a segment boundary, and the look is observable.
# Expected values are computed here from the SPEC section 4 formulas, never taken from the app's logs and never from lib/.
#
# Exit status: 0 everything ran and passed, 1 any gate failed, 2 usage / missing tools,
#              3 nothing failed but the frame cases were not run (DV_SKIP_FRAMES=1; not a full pass).
#
# Environment:
#   DV_FIXTURE_DIR       where the fixtures are (default <dir>)
#   DV_REQUIRE_F0=1      a missing fixture fails LM-DV-F0 instead of SKIP
#   DV_SKIP_FRAMES=1     MP4 cases only; LM-DF-n print NOT-RUN
#
# LM-DV-REG (not run here): the 13 existing sets (geom, look, key, transform, freeze, freeze-boundary, transition,
# trans-motion, reverse, sticker, adjust, audio-fx, chroma) must still PASS with their own scripts:
#   scripts/dv-{geom,look,key,transform,freeze,freeze-boundary,transition,transition-motion,reverse,sticker,adjust,audio-fx,chroma}-check.sh
#
# Fixtures (all 1280x720, 30 fps constant, H.264 yuv420p tagged BT.709 limited, 3 s = 90 frames unless noted).
# Measurements are the 4x4 mean at a point. chroma.mp4 is the chroma set's fixture (recipe: scripts/dv-chroma-check.sh).
#   layer-base.mp4   2x2 flat quadrants of 640x360: Q0 (200,60,60) Q1 (60,60,200) / Q2 (220,200,40) Q3 (90,90,90), no audio
#   layer-top.mp4    flat (240,240,240), no audio
#   layer-tone.mp4   flat (20,160,160), 1 kHz sine at -12 dBFS peak (about -15 dBFS RMS), AAC
#   layer-short.mp4  flat (160,20,160), 1 s (30 frames), no audio
# Recipe (c = a flat colour; tag() applies the BT.709 limited signalling the checks rely on):
#
#   flat() { printf 'color=c=0x%s:s=%s:r=30:d=%s,format=rgb24' "$1" "$2" "$3"; }
#   enc() { ffmpeg -y "$@" -c:v libx264 -bf 0 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv -movflags +write_colr; }
#   tag() { ffmpeg -y -i "$1" -c copy -bsf:v h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1 \
#                  -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +write_colr "$2"; }
#   tv='scale=out_color_matrix=bt709:out_range=tv,format=yuv420p'
#   # layer-base.mp4
#   enc -f lavfi -i "$(flat C83C3C 640x360 3)" -f lavfi -i "$(flat 3C3CC8 640x360 3)" -f lavfi -i "$(flat DCC828 640x360 3)" \
#       -f lavfi -i "$(flat 5A5A5A 640x360 3)" -filter_complex "[0][1]hstack[t];[2][3]hstack[b];[t][b]vstack,$tv" raw-base.mp4
#   # layer-top.mp4, layer-short.mp4 (flat colour, duration)
#   enc -f lavfi -i "$(flat F0F0F0 1280x720 3)" -vf "$tv" raw-top.mp4
#   enc -f lavfi -i "$(flat A014A0 1280x720 1)" -vf "$tv" raw-short.mp4
#   # layer-tone.mp4 (the tone is 10^(-12/20) = 0.251189 of full scale)
#   enc -f lavfi -i "$(flat 14A0A0 1280x720 3)" -f lavfi -i 'aevalsrc=0.251189*sin(2*PI*1000*t):s=48000:d=3' \
#       -vf "$tv" -c:a aac -b:a 128k -shortest raw-tone.mp4
#   for n in base top short tone; do tag raw-$n.mp4 layer-$n.mp4; done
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
vectors=${2:-$here/../modules/native-export/test-vectors/layer-multi-v2-dv.json}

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
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [dir, vectorsPath, selfTestFlag] = process.argv.slice(-3);
const selfOnly = selfTestFlag === "1";
const V = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
const W = V.frame.width;
const H = V.frame.height;
const FPS = V.fps;
const TOL = V.tolerance;
const MARGIN = 16;
const BOUNDARY_FRAMES = 3;
const skipFrames = process.env.DV_SKIP_FRAMES === "1";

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

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const show = (rgb) => `rgb(${rgb.map((v) => v.toFixed(1)).join(",")})`;
const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

// ---- SPEC section 4: compositing (double precision) -------------------------------------------------------------
/** C_n = P_n.rgb * o + C_{n-1} * (1 - P_n.a * o); src = premultiplied [r, g, b, a], dst = opaque [r, g, b]. */
function over(src, dst, o) {
  return [0, 1, 2].map((i) => src[i] * o + dst[i] * (1 - src[3] * o));
}
/** straight(P, o) = P.a > 0 ? (P.rgb / P.a, P.a * o) : (0, 0, 0, 0). */
function straight(src, o) {
  return src[3] > 0 ? [src[0] / src[3], src[1] / src[3], src[2] / src[3], src[3] * o] : [0, 0, 0, 0];
}

// ---- the chroma key formulas (1C section 4), used for the keyed checks -----------------------------------------------
function ycbcr(r, g, b) {
  const y = g + 0.299 * (r - g) + 0.114 * (b - g);
  return [y, (b - y) / 1.772, (r - y) / 1.402];
}
function uniforms(key) {
  const K = key.color.map((v) => v / 255);
  const [keyY, keyCb, keyCr] = ycbcr(K[0], K[1], K[2]);
  const chroma = Math.sqrt(keyCb * keyCb + keyCr * keyCr);
  const achromaticWeight = clamp01((0.08 - chroma) / (0.08 - 1 / 255));
  const lumaWeight = clamp01((0.35 - chroma) / (0.35 - 0.15));
  const neutralGain = 1 + (Math.max(0.5 / Math.max(chroma, 1e-6), 1) - 1) * (1 - lumaWeight);
  const chromaScale = (1 + 1.5 * achromaticWeight) * neutralGain;
  const spill = (key.spill / 100) * (1 - achromaticWeight);
  return {
    keyY, keyCb, keyCr, chromaScale, achromaticWeight, lumaWeight,
    similarity: key.similarity / 100,
    smoothness: key.smoothness / 100,
    spill,
    inverseChromaSquared: spill > 0 ? 1 / (chroma * chroma) : 0,
    redOffset: K[0] - keyY, greenOffset: K[1] - keyY, blueOffset: K[2] - keyY,
  };
}
function shade(r, g, b, u) {
  const [y, cb, cr] = ycbcr(r, g, b);
  const delta = y - u.keyY;
  const side = Math.max(delta < 0 ? u.keyY : 1 - u.keyY, 0.05);
  const gain = Math.min(2.5, u.achromaticWeight + (1 - u.achromaticWeight) / side);
  const L = delta * gain * u.lumaWeight;
  const d = clamp01(Math.sqrt(((cb - u.keyCb) * u.chromaScale) ** 2 + ((cr - u.keyCr) * u.chromaScale) ** 2 + L * L));
  let alpha;
  if (d <= u.similarity) alpha = 0;
  else if (u.smoothness === 0) alpha = 1;
  else {
    const t = clamp01((d - u.similarity) / u.smoothness);
    alpha = t * t * (3 - 2 * t);
  }
  if (!(u.spill > 0)) return { rgb: [r, g, b], alpha };
  const along = cb * u.keyCb + cr * u.keyCr;
  const across = Math.abs(cb * u.keyCr - cr * u.keyCb);
  const amount = Math.max(0, along - across) * u.inverseChromaSquared * u.spill;
  const limit = (c, o) => (o > 0 ? c / o : o < 0 ? (1 - c) / -o : Infinity);
  const scale = Math.min(amount, limit(r, u.redOffset), limit(g, u.greenOffset), limit(b, u.blueOffset));
  const offsets = [u.redOffset, u.greenOffset, u.blueOffset];
  return { rgb: [r, g, b].map((c, i) => clamp01(c - scale * offsets[i])), alpha };
}
/** The key composite of a measured colour over an opaque background, on the 0..255 scale. */
function keyComposite(rgb255, key, background) {
  const out = shade(rgb255[0] / 255, rgb255[1] / 255, rgb255[2] / 255, uniforms(key));
  return { alpha: out.alpha, rgb: out.rgb.map((v, i) => v * 255 * out.alpha + background[i] * (1 - out.alpha)) };
}

// ---- looks: 33^3 u8rgb tables, R fastest, lutId = SHA-256 of the bytes, trilinear lookup ---------------------------
const lutCache = new Map();
function caseLook(c) {
  const segment = ((c.plan && c.plan.videoLayers) || []).flatMap((l) => l.segments || []).find((s) => s.look);
  if (!segment) return null;
  const { lutId } = segment.look;
  if (!lutCache.has(lutId)) {
    const entry = c.plan.luts && c.plan.luts[lutId];
    if (!entry || entry.size !== 33 || entry.format !== "u8rgb") throw new Error(`${c.id}: no 33^3 u8rgb table for ${lutId}`);
    const bytes = Buffer.from(entry.data, "base64");
    if (bytes.length !== 33 ** 3 * 3) throw new Error(`${c.id}: table ${lutId} has ${bytes.length} bytes`);
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    if (digest !== lutId) throw new Error(`${c.id}: table bytes hash to ${digest}, not ${lutId}`);
    const n = 33;
    const at = (r, g, b, ch) => bytes[((b * n + g) * n + r) * 3 + ch];
    lutCache.set(lutId, (rgb) => {
      const p = rgb.map((v) => clamp01(v / 255) * (n - 1));
      const i0 = p.map((v) => Math.min(n - 2, Math.floor(v)));
      const f = p.map((v, i) => v - i0[i]);
      return [0, 1, 2].map((ch) => {
        let sum = 0;
        for (let corner = 0; corner < 8; corner++) {
          const d = [corner & 1, (corner >> 1) & 1, (corner >> 2) & 1];
          const w = d.reduce((acc, bit, i) => acc * (bit ? f[i] : 1 - f[i]), 1);
          if (w) sum += w * at(i0[0] + d[0], i0[1] + d[1], i0[2] + d[2], ch);
        }
        return sum;
      });
    });
  }
  return lutCache.get(lutId);
}

// ---- geometry: where a layer's picture lands on the output (key.transform spec, orientation upright) ---------------
/**
 * g = {scale, x, y, crop: {t, r, b, l}, flipH, flipV}; sources are W x H. Order: crop, flip, contain fit, scale about the
 * canvas centre, translate by (x * W, y * H). Returns the picture rectangle and the source-point -> output-point map.
 */
function layout(g) {
  const crop = g.crop || { t: 0, r: 0, b: 0, l: 0 };
  const cw = W * (1 - crop.l - crop.r);
  const ch = H * (1 - crop.t - crop.b);
  const fit = Math.min(W / cw, H / ch);
  const dw = cw * fit;
  const dh = ch * fit;
  const dx = (W - dw) / 2;
  const dy = (H - dh) / 2;
  const s = g.scale === undefined ? 1 : g.scale;
  const tx = (g.x || 0) * W;
  const ty = (g.y || 0) * H;
  const toOut = (fx, fy) => [W / 2 + s * (fx - W / 2) + tx, H / 2 + s * (fy - H / 2) + ty];
  const [x0, y0] = toOut(dx, dy);
  const [x1, y1] = toOut(dx + dw, dy + dh);
  const map = ([sx, sy]) => {
    let u = (sx - crop.l * W) / cw;
    let v = (sy - crop.t * H) / ch;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    if (g.flipH) u = 1 - u;
    if (g.flipV) v = 1 - v;
    return toOut(dx + u * dw, dy + v * dh);
  };
  return { rect: { x0, y0, x1, y1 }, map, cellMargin: Math.min(V.cells.W[0] - V.cells.G[0], V.cells.M1[1] - V.cells.G[1]) / 2 * fit * s };
}
/** The static transform of a plan segment: at most one key per x / y / scale; opacity is not geometry. */
function geometryOf(c, seg) {
  const g = { crop: seg.geom && seg.geom.crop, flipH: !!(seg.geom && seg.geom.flipH), flipV: !!(seg.geom && seg.geom.flipV) };
  for (const key of seg.keyframes || []) {
    if (key.prop === "rotation") throw new Error(`${c.id}: rotation is not supported by the checker`);
    if (key.prop === "opacity") continue;
    if (g[key.prop] !== undefined) throw new Error(`${c.id}: more than one ${key.prop} key; the checker handles static transforms only`);
    g[key.prop] = key.v;
  }
  return g;
}
function segmentAt(c, layer, k) {
  const layers = (c.plan && c.plan.videoLayers) || [];
  const t = k / FPS;
  return layer < layers.length ? (layers[layer].segments || []).find((s) => s.start <= t + 1e-9 && t < s.end - 1e-9) : undefined;
}
/** {rect, map} for the check at frame k: an explicit `xf` (build cases) or the plan segment of `check.layer`. */
function geometryFor(c, check, k) {
  if (check.xf) return layout(check.xf);
  if (check.layer === undefined) return null;
  const seg = segmentAt(c, check.layer, k);
  if (!seg) throw new Error(`layer ${check.layer} has no segment at frame ${k}`);
  return layout(geometryOf(c, seg));
}
/** Signed distance of p from a rectangle: positive inside (to the nearest edge), negative outside (worst axis). */
/**
 * The measurement points of a frame case: the vector cells and points that are at least MARGIN px from every edge of
 * every overlay picture shown at that frame (SPEC 13.2). Points on or near an edge are left out, since edge resampling
 * differs between the PNG and the MP4. Throws if an overlay is shown but no point is left inside one.
 */
function framePoints(f) {
  const c = V.cases.find((x) => x.name === f.planCase);
  if (!c || !c.plan) throw new Error(`${f.id}: no plan case ${f.planCase}`);
  const rects = [];
  for (let m = 1; m < c.plan.videoLayers.length; m++) {
    const seg = segmentAt(c, m, f.frameIndex);
    if (seg) rects.push(layout(geometryOf(c, seg)).rect);
  }
  const kept = Object.entries({ ...V.cells, ...V.points })
    .filter(([, p]) => rects.every((r) => Math.abs(margin(r, p)) >= MARGIN));
  if (rects.length > 0 && !kept.some(([, p]) => rects.some((r) => margin(r, p) >= MARGIN))) {
    throw new Error(`${f.id}: no measurement point ${MARGIN} px inside an overlay picture`);
  }
  return kept;
}
function margin(r, p) {
  const inside = Math.min(p[0] - r.x0, r.x1 - p[0], p[1] - r.y0, r.y1 - p[1]);
  return inside > 0 ? inside : -Math.max(r.x0 - p[0], p[0] - r.x1, r.y0 - p[1], p[1] - r.y1);
}

// ---- processes --------------------------------------------------------------------------------------------------
function run(tool, args) {
  const r = spawnSync(tool, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`${tool} failed: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  return r;
}
function ffprobeJson(file, args) {
  return JSON.parse(String(run("ffprobe", ["-v", "error", ...args, "-of", "json", file]).stdout));
}

// ---- pixels -----------------------------------------------------------------------------------------------------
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
/** The video frame whose PTS is nearest to T; it must be within 1/60 + 0.001 s. */
function mp4At(file, T) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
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
    if (r.stdout.length !== W * H * 3) throw new Error(`${path.basename(file)} frame ${n}: ${r.stdout.length} bytes, expected ${W}x${H} rgb24`);
    frameCache.set(key, r.stdout);
  }
  return { buf: frameCache.get(key), width: W, label: `${path.basename(file)} @${pts.toFixed(4)}s` };
}

function png(file) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const key = `png:${file}`;
  if (!frameCache.has(key)) {
    const stream = (ffprobeJson(file, ["-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height"]).streams || [])[0];
    if (!stream || stream.codec_name !== "png") throw new Error(`${path.basename(file)} is not a PNG`);
    if (stream.width !== W || stream.height !== H) throw new Error(`${path.basename(file)} is ${stream.width}x${stream.height}, expected ${W}x${H}`);
    const r = run("ffmpeg", ["-v", "error", "-i", file, "-vf", "format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"]);
    frameCache.set(key, r.stdout);
  }
  return { buf: frameCache.get(key), width: W, label: path.basename(file) };
}

/** 4x4 mean around (x, y); (x, y) are rounded to whole pixels. */
function px(image, [fx, fy]) {
  const x = Math.round(fx);
  const y = Math.round(fy);
  if (x < 2 || y < 2 || x > W - 2 || y > H - 2) throw new Error(`measurement point (${x},${y}) is too close to the frame edge`);
  const sum = [0, 0, 0];
  for (let dy = -2; dy < 2; dy++) {
    for (let dx = -2; dx < 2; dx++) {
      const o = ((y + dy) * image.width + (x + dx)) * 3;
      sum[0] += image.buf[o]; sum[1] += image.buf[o + 1]; sum[2] += image.buf[o + 2];
    }
  }
  return sum.map((s) => s / 16);
}
function expectNear(id, got, want, tol, label) {
  const d = maxDiff(got, want);
  if (!(d <= tol)) fail(id, `${label}: expected ${show(want)} +/-${tol}, got ${show(got)} (off by ${d.toFixed(1)})`);
}

// ---- LM-DV-F0 -----------------------------------------------------------------------------------------------------
function runF0() {
  const id = "LM-DV-F0";
  gate(id);
  const base = process.env.DV_FIXTURE_DIR || dir;
  const wanted = { ...V.f0.flat, "chroma.mp4": Object.keys(V.cells).map((cell) => [cell, V.nominal[cell]]) };
  const missing = [];
  for (const [name, samples] of Object.entries(wanted)) {
    const file = path.join(base, name);
    if (!fs.existsSync(file)) { missing.push(name); continue; }
    try {
      const image = mp4At(file, V.f0.t);
      for (const [point, rgb] of samples) {
        expectNear(id, px(image, V.cells[point] || V.points[point]), rgb, TOL.abs, `${name} ${point}`);
      }
      const probe = ffprobeJson(file, ["-count_frames", "-show_entries",
        "stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,color_range,color_space,color_transfer,color_primaries,nb_read_frames"]);
      const video = (probe.streams || []).find((s) => s.codec_type === "video") || {};
      const want = {
        codec_name: "h264", width: W, height: H, r_frame_rate: `${FPS}/1`, pix_fmt: "yuv420p", color_range: "tv",
        color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709", nb_read_frames: String(V.f0.frames[name]),
      };
      for (const [key, value] of Object.entries(want)) {
        if (video[key] !== value) fail(id, `${name}: ${key} is ${video[key]}, expected ${value}`);
      }
      if (name === "layer-tone.mp4" && !(probe.streams || []).some((s) => s.codec_type === "audio")) fail(id, `${name}: no audio stream`);
    } catch (e) { fail(id, `${name}: ${e.message}`); }
  }
  if (missing.length) {
    if (process.env.DV_REQUIRE_F0 === "1") fail(id, `missing ${missing.join(", ")} and DV_REQUIRE_F0=1`);
    else {
      if (results.get(id).status === "PASS") results.get(id).status = "SKIP";
      note(id, `no ${missing.join(", ")} in ${base}; set DV_FIXTURE_DIR or DV_REQUIRE_F0=1`);
    }
  }
}

// ---- LM-DV-SELF ---------------------------------------------------------------------------------------------------
const byName = new Map(V.cases.map((c) => [c.name, c]));

function runSelf() {
  const id = "LM-DV-SELF";
  gate(id);
  const file = path.join(path.dirname(vectorsPath), "layer-multi-v2.json");
  let L;
  try { L = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { fail(id, `cannot read ${file}: ${e.message}`); }
  if (L) {
    let worst = 0;
    const compare = (what, got, want) => {
      const d = Math.abs(got - want);
      if (!(d <= 1e-9)) { fail(id, `${what}: formula ${got}, vector ${want}`); return; }
      worst = Math.max(worst, d);
    };
    for (const v of L.over) {
      const got = over(v.src, v.dst, v.opacity);
      got.forEach((x, i) => compare(`${v.id} out[${i}]`, x, v.out[i]));
      // the straight form through a straight-alpha blend gives the same colour (only defined for a > 0)
      if (v.src[3] > 0) {
        const s = straight(v.src, v.opacity);
        const blended = [0, 1, 2].map((i) => s[i] * s[3] + v.dst[i] * (1 - s[3]));
        blended.forEach((x, i) => compare(`${v.id} straight blend[${i}]`, x, v.out[i]));
      }
    }
    for (const v of L.straight) straight(v.src, v.opacity).forEach((x, i) => compare(`${v.id} straight[${i}]`, x, v.out[i]));
    note(id, `${L.over.length} over, ${L.straight.length} straight vectors, largest deviation ${worst.toExponential(2)}`);
  }
  try { selfVectors(id); } catch (e) { fail(id, `vectors: ${e.message}`); }
}

function featuresOf(plan) {
  const set = new Set();
  const layers = plan.videoLayers;
  if (layers.length >= 2) set.add("layer.multi");
  for (const layer of layers) {
    for (const s of layer.segments) {
      if (s.chroma) set.add("fx.chroma");
      if (s.geom && s.geom.crop) set.add("geom.crop");
      if (s.geom && (s.geom.flipH || s.geom.flipV)) set.add("geom.flip");
      for (const key of s.keyframes || []) set.add(key.prop === "opacity" ? "key.opacity" : "key.transform");
      if (s.look) set.add("look.lut33");
      if (s.freeze) set.add("time.freeze");
      if (s.transitionIn) set.add(s.transitionIn.type === "fade" ? "trans.fade" : "trans.motion");
    }
  }
  return [...set].sort();
}

/** A stored plan must be a valid v2 multi-layer plan (spec section 3.2). */
function validatePlan(c) {
  const id = "LM-DV-SELF";
  const p = c.plan;
  if (p.version === 1) {
    if (p.videoLayers.length !== 1) fail(id, `${c.id}: a v1 plan has exactly one layer`);
    if (p.requires !== undefined) fail(id, `${c.id}: a v1 plan has no requires`);
    return;
  }
  if (p.version !== 2) { fail(id, `${c.id}: version ${p.version}`); return; }
  const layers = p.videoLayers;
  if (!Array.isArray(layers) || layers.length < 1 || layers.length > 4) fail(id, `${c.id}: ${layers && layers.length} layers, expected 1..4`);
  const want = featuresOf(p);
  if (JSON.stringify(p.requires) !== JSON.stringify(want)) fail(id, `${c.id}: requires ${JSON.stringify(p.requires)}, the segments need ${JSON.stringify(want)}`);
  if (!p.requires.every((f, i) => i === 0 || p.requires[i - 1] < f)) fail(id, `${c.id}: requires is not strictly ascending`);
  if (!V.capabilities.every((f) => typeof f === "string") || p.requires.some((f) => !V.capabilities.includes(f))) fail(id, `${c.id}: requires names a feature outside the capabilities`);
  if (p.requires.includes("layer.multi") !== layers.length >= 2) fail(id, `${c.id}: layer.multi in requires must match ${layers.length} layers`);
  layers.forEach((layer, n) => {
    if (!layer.segments || layer.segments.length < 1) fail(id, `${c.id}: layer ${n} has no segments`);
    let end = -Infinity;
    for (const s of layer.segments) {
      if (!(s.start >= end)) fail(id, `${c.id}: layer ${n} segment ${s.clipId} starts before the previous one ends`);
      if (!(s.end > s.start)) fail(id, `${c.id}: layer ${n} segment ${s.clipId} is empty`);
      if (n >= 1 && "transitionIn" in s) fail(id, `${c.id}: layer ${n} segment ${s.clipId} carries transitionIn`);
      if ("blend" in s || "kind" in s) fail(id, `${c.id}: segment ${s.clipId} has a reserved member`);
      end = s.end;
    }
  });
  const first = layers[0].segments;
  if (!first.some((s) => s.start < p.output.durationSec)) fail(id, `${c.id}: layer 0 is not visible inside durationSec`);
  for (const s of layers.flatMap((l) => l.segments)) {
    if (s.look && !(p.luts && p.luts[s.look.lutId])) fail(id, `${c.id}: look ${s.look.lutId} has no table`);
  }
  if (p.luts) for (const s of layers.flatMap((l) => l.segments)) if (s.look) caseLook({ id: c.id, plan: p });
}

function selfVectors(id) {
  const names = new Set(V.cases.map((c) => c.name));
  if (V.capabilities.length !== 13) fail(id, `vectors capabilities must have 13 names, got ${V.capabilities.length}`);
  if (new Set(V.capabilities).size !== V.capabilities.length || V.capabilities.some((n, i) => i > 0 && !(V.capabilities[i - 1] < n))) {
    fail(id, "capabilities must be strictly ascending");
  }
  let checked = 0;
  for (const c of V.cases) {
    if (c.plan) validatePlan(c);
    else if (!(c.build && c.build.project && c.build.settings)) fail(id, `${c.id}: neither plan nor build`);
    const duration = c.plan ? c.plan.output.durationSec : undefined;
    for (const check of c.checks) {
      for (const ref of [check.control, check.bgControl, check.a && check.a.replace("control:", ""), check.b && check.b.replace("control:", "")]) {
        if (ref && !names.has(ref)) fail(id, `${c.id}: unknown control ${ref}`);
      }
      if (check.type === "duration" || check.type === "audioRms") continue;
      if (!Array.isArray(check.frames) || check.frames.length === 0) { fail(id, `${c.id}: ${check.type} has no frames`); continue; }
      const top = check.layer !== undefined ? check.layer : check.top !== undefined ? check.top : check.xf ? 1 : 0;
      for (const k of check.frames) {
        if (c.plan) {
          // 3 frames or more away from every segment boundary of every layer (the plan's own start and end excepted)
          for (const [n, layer] of c.plan.videoLayers.entries()) {
            for (const s of layer.segments) {
              for (const edge of [s.start, s.end]) {
                if (edge <= 0 || edge >= duration) continue;
                if (Math.abs(k - edge * FPS) < BOUNDARY_FRAMES) fail(id, `${c.id} ${check.type} frame ${k}: ${Math.abs(k - edge * FPS).toFixed(1)} frames from layer ${n} boundary ${edge}s`);
              }
            }
          }
        }
        let geometry;
        try { geometry = geometryFor(c, check, k); } catch (e) { fail(id, `${c.id} ${check.type} frame ${k}: ${e.message}`); continue; }
        const points = [];
        for (const name of check.cells || []) {
          const src = V.cells[name];
          if (!src) { fail(id, `${c.id}: unknown cell ${name}`); continue; }
          const dest = geometry ? geometry.map(src) : src;
          if (!dest) { fail(id, `${c.id} ${check.type}: cell ${name} is cropped away at frame ${k}`); continue; }
          if (geometry && !(geometry.cellMargin >= MARGIN)) fail(id, `${c.id}: cells are only ${geometry.cellMargin.toFixed(1)} px from their edge on the output`);
          points.push({ name, dest });
        }
        for (const name of check.at || []) {
          if (!V.points[name]) fail(id, `${c.id}: unknown point ${name}`);
          else points.push({ name, dest: V.points[name] });
        }
        if (check.cells && !check.layer && !check.xf && top !== 0) fail(id, `${c.id}: cells with top ${top} but no layer to map them`);
        for (const p of points) {
          checked++;
          if (geometry && margin(geometry.rect, p.dest) < MARGIN) fail(id, `${c.id} ${p.name} frame ${k}: (${p.dest.map((v) => v.toFixed(0))}) is not 16 px inside its layer rectangle`);
          if (!c.plan) continue;
          for (let m = 1; m < c.plan.videoLayers.length; m++) {
            if (m < top) continue;
            const seg = segmentAt(c, m, k);
            if (!seg) {
              if (m === top) fail(id, `${c.id} ${p.name} frame ${k}: layer ${m} has no segment but is expected on top`);
              continue;
            }
            const mm = margin(layout(geometryOf(c, seg)).rect, p.dest);
            if (m === top && mm < MARGIN) fail(id, `${c.id} ${p.name} frame ${k}: ${mm.toFixed(0)} px inside layer ${m}, need ${MARGIN}`);
            if (m > top && mm > -MARGIN) fail(id, `${c.id} ${p.name} frame ${k}: layer ${m} is within ${MARGIN} px of the point (margin ${mm.toFixed(0)})`);
          }
        }
      }
      if (check.type === "patchLook") {
        const look = caseLook(c);
        if (!look) { fail(id, `${c.id}: patchLook but the plan has no look`); continue; }
        const moved = (check.cells || []).filter((cell) => maxDiff(look(V.nominal[cell]), V.nominal[cell]) > 4 * TOL[check.tol]);
        if (moved.length < 3) fail(id, `${c.id}: the look moves only ${moved.length} checked cells by more than ${4 * TOL[check.tol]}`);
        else note(id, `${c.id}: the look is observable on ${moved.join(", ")}`);
      }
    }
  }
  for (const f of V.frameCases) {
    try {
      const kept = framePoints(f);
      note(id, `${f.id}: ${kept.length} frame points ${MARGIN} px clear of every overlay edge (${kept.map(([n]) => n).join(", ")})`);
    } catch (e) { fail(id, e.message); }
  }
  note(id, `${checked} vector measurement points checked against the layer rectangles`);
}

// ---- export cases -----------------------------------------------------------------------------------------------
const outFile = (name) => path.join(dir, `out_${name}.mp4`);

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

function targetsOf(c, check, k) {
  const geometry = geometryFor(c, check, k);
  const list = [];
  for (const name of check.cells || []) {
    const src = V.cells[name];
    if (!src) throw new Error(`unknown cell ${name}`);
    const dest = geometry ? geometry.map(src) : src;
    if (!dest) throw new Error(`cell ${name} is cropped away`);
    list.push({ name, src, dest });
  }
  for (const name of check.at || []) {
    const p = V.points[name];
    if (!p) throw new Error(`unknown point ${name}`);
    list.push({ name, src: p, dest: p });
  }
  return list;
}

function rmsDb(file, from, to) {
  const r = run("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(from), "-t", String(to - from), "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"]);
  const m = /mean_volume:\s*(-?inf|-?[0-9.]+)\s*dB/.exec(String(r.stderr));
  if (!m) throw new Error(`no audio level between ${from}s and ${to}s of ${path.basename(file)}`);
  return m[1].endsWith("inf") ? -Infinity : Number(m[1]);
}

function runCheck(id, c, file, check) {
  if (check.type === "duration") {
    const info = ffprobeJson(file, ["-show_entries", "format=duration"]);
    const got = Number(info.format && info.format.duration);
    if (!(Math.abs(got - check.sec) <= check.frames / FPS + 0.002)) fail(id, `duration ${got}s, expected ${check.sec}s +/-${check.frames} frame`);
    return;
  }
  if (check.type === "audioRms") {
    const level = rmsDb(file, check.from, check.to);
    if (check.min !== undefined && !(level >= check.min)) fail(id, `RMS ${level} dBFS in [${check.from},${check.to}), expected >= ${check.min}`);
    if (check.max !== undefined && !(level <= check.max)) fail(id, `RMS ${level} dBFS in [${check.from},${check.to}), expected <= ${check.max}`);
    return;
  }
  for (const k of check.frames) {
    const image = mp4At(file, k / FPS);
    const control = (name, point) => px(mp4At(outFile(name), k / FPS), point);
    for (const t of targetsOf(c, check, k)) {
      const got = px(image, t.dest);
      const ref = check.refAt === "dest" ? t.dest : t.src;
      const label = `${check.type} ${t.name} frame ${k} ${image.label}`;
      switch (check.type) {
        case "patchColor": {
          const want = check.rgb === "nominal" ? V.nominal[t.name] || V.nominalPoints[t.name] : check.rgb;
          if (!want) throw new Error(`no nominal colour for ${t.name}`);
          expectNear(id, got, want, TOL[check.tol], label);
          break;
        }
        case "patchVsControl":
          expectNear(id, got, control(check.control, ref), TOL[check.tol], `${label} vs ${check.control}`);
          break;
        case "patchKeyed": {
          // Section 4: key the control colour, then composite it over the colour the background control shows there.
          const background = check.bgControl ? control(check.bgControl, t.dest) : [0, 0, 0];
          const out = keyComposite(control(check.control, ref), c.key, background);
          expectNear(id, got, out.rgb, TOL[check.tol], `${label} alpha ${out.alpha.toFixed(4)} of ${check.control} over ${check.bgControl || "black"}`);
          break;
        }
        case "patchLook": {
          const look = caseLook(c);
          if (!look) throw new Error(`${c.id}: patchLook but the plan has no look`);
          expectNear(id, got, look(control(check.control, ref)), TOL[check.tol], `${label} look of ${check.control}`);
          break;
        }
        case "patchMix": {
          const side = (spec) => control(spec.slice("control:".length), t.dest);
          const a = side(check.a);
          const b = side(check.b);
          expectNear(id, got, a.map((v, i) => v + (b[i] - v) * check.t), TOL[check.tol], `${label} mix ${check.t} of ${check.a} and ${check.b}`);
          break;
        }
        default:
          throw new Error(`unknown check type ${check.type}`);
      }
    }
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
  const want = c.built;
  if (plan.version !== 2) fail(id, `${filename}: version ${JSON.stringify(plan.version)}, expected 2`);
  const requires = Array.isArray(plan.requires) ? plan.requires : [];
  if (!requires.every((f, i) => i === 0 || requires[i - 1] < f)) fail(id, `${filename}: requires ${JSON.stringify(plan.requires)} is not strictly ascending`);
  for (const feature of want.requires) if (!requires.includes(feature)) fail(id, `${filename}: requires lacks ${feature}`);
  const layers = Array.isArray(plan.videoLayers) ? plan.videoLayers : [];
  if (layers.length !== want.layers) fail(id, `${filename}: ${layers.length} video layers, expected ${want.layers}`);
  if (requires.includes("layer.multi") !== layers.length >= 2) fail(id, `${filename}: layer.multi in requires does not match ${layers.length} layers`);
  layers.forEach((layer, n) => {
    const segments = Array.isArray(layer && layer.segments) ? layer.segments : [];
    if (n >= 1 && segments.some((s) => s && "transitionIn" in s)) fail(id, `${filename}: layer ${n} carries transitionIn`);
  });
  if (want.chromaOnLayer !== undefined) {
    const segments = (layers[want.chromaOnLayer] && layers[want.chromaOnLayer].segments) || [];
    if (!segments.length || !segments.every((s) => s && s.chroma && typeof s.chroma === "object")) fail(id, `${filename}: layer ${want.chromaOnLayer} segments do not all carry chroma`);
    if (layers[0] && (layers[0].segments || []).some((s) => s && s.chroma)) fail(id, `${filename}: layer 0 must not carry chroma`);
  }
  if (want.minSegments) {
    const segments = (layers[want.minSegments.layer] && layers[want.minSegments.layer].segments) || [];
    if (segments.length < want.minSegments.count) fail(id, `${filename}: layer ${want.minSegments.layer} has ${segments.length} segments, expected at least ${want.minSegments.count}`);
    if (want.requires.includes("time.freeze") && !segments.some((s) => s && s.freeze)) fail(id, `${filename}: no segment of layer ${want.minSegments.layer} carries freeze`);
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

// ---- LM-DV-19 cadence -------------------------------------------------------------------------------------------
function runCadence() {
  const id = "LM-DV-19";
  gate(id);
  for (const name of V.cadence.cases) {
    try {
      const c = byName.get(name);
      if (!c || !c.plan) throw new Error(`cadence case ${name} is not a plan case`);
      const file = outFile(name);
      const list = ptsList(file);
      const want = Math.ceil(c.plan.output.durationSec * FPS);
      if (Math.abs(list.length - want) > V.cadence.countTolerance) fail(id, `${name}: ${list.length} frames, expected ${want} +/-${V.cadence.countTolerance}`);
      const gaps = list.slice(1).map((v, i) => v - list[i]);
      const sorted = [...gaps].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      const worst = Math.max(...gaps.map((g) => Math.abs(g - median)));
      if (!(worst <= V.cadence.intervalToleranceMs / 1000 + 1e-6)) fail(id, `${name}: frame interval varies by ${(worst * 1000).toFixed(2)} ms around ${(median * 1000).toFixed(2)} ms`);
      if (!(Math.abs(median - 1 / FPS) <= 0.001)) fail(id, `${name}: median interval ${(median * 1000).toFixed(2)} ms, expected ${(1000 / FPS).toFixed(2)} ms`);
    } catch (e) { fail(id, e.message); }
  }
}

// ---- LM-DV-LOG ----------------------------------------------------------------------------------------------------
function runLogs() {
  const id = "LM-DV-LOG";
  gate(id);
  const want = JSON.stringify([...V.capabilities].sort());
  if (V.capabilities.length !== 13) { fail(id, `vectors capabilities must have 13 names, got ${V.capabilities.length}`); return; }
  const patterns = V.forbiddenTempPatterns.map((p) => new RegExp(p));
  const names = [...V.cases.map((c) => c.name), ...(skipFrames ? [] : V.frameCases.map((c) => c.name))];
  for (const name of names) {
    const log = readLog(id, name);
    if (!log) continue;
    const { capabilities } = log;
    if (!Array.isArray(capabilities) || JSON.stringify([...capabilities].sort()) !== want) {
      fail(id, `log_${name}.json: capabilities ${JSON.stringify(capabilities)}, expected ${want}`);
    }
    if (log.renderFrameVersion !== V.renderFrameVersion) {
      fail(id, `log_${name}.json: renderFrameVersion ${JSON.stringify(log.renderFrameVersion)}, expected ${V.renderFrameVersion}`);
    }
    for (const entry of Array.isArray(log.tempAfter) ? log.tempAfter : []) {
      if (patterns.some((p) => p.test(entry))) fail(id, `log_${name}.json: temporary file left: ${entry}`);
    }
    if (Array.isArray(log.filesAfter) && log.filesAfter.some((f) => f.includes(".partial"))) fail(id, `log_${name}.json: partial file left`);
  }
  const partial = fs.readdirSync(dir).filter((f) => f.includes(".partial"));
  if (partial.length) fail(id, `partial files in the run directory: ${partial.join(", ")}`);
}

// ---- frame cases ------------------------------------------------------------------------------------------------
function runFrameCase(f) {
  const id = f.id;
  gate(id);
  if (skipFrames) { results.get(id).status = "NOT-RUN"; return; }
  try {
    const log = readLog(id, f.name);
    if (!log) return;
    const attempt = Array.isArray(log.attempts) ? log.attempts.find((a) => a.frameIndex === f.frameIndex) : undefined;
    if (!attempt) { fail(id, `log has no attempt for frame ${f.frameIndex}`); return; }
    if (attempt.error) { fail(id, `native error ${attempt.error.code}: ${attempt.error.message}`); return; }
    if (!attempt.result || attempt.result.frameIndex !== f.frameIndex || attempt.result.width !== W || attempt.result.height !== H) {
      fail(id, `result ${JSON.stringify(attempt.result)}, expected frame ${f.frameIndex} at ${W}x${H}`);
    }
    if (attempt.fileExists !== true) fail(id, `fileExists is ${attempt.fileExists}`);
    const image = png(path.join(dir, f.output));
    const video = mp4At(outFile(f.planCase), f.frameIndex / FPS);
    for (const [name, point] of framePoints(f)) {
      expectNear(id, px(image, point), px(video, point), TOL.png, `point ${name} ${image.label} vs ${video.label}`);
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
  runCadence();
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
