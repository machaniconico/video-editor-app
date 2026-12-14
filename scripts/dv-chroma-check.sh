#!/usr/bin/env bash
# Checks the device cases of the chroma key SPEC (.omc/plans/render-plan-v2-chroma-spec.md, sections 4 and 13.2)
# against the files a dv-export run with set=chroma left in <dir>:  out_<name>.mp4, frame_<name>.png and
# log_<name>.json  for the cases in modules/native-export/test-vectors/chroma-v2-dv.json (see its logContract).
#
#   scripts/dv-chroma-check.sh <dir> [vectors.json]
#
# Prints one line per gate:  CK-DV-F0 | CK-DV-SELF | CK-DV-00 .. CK-DV-16 | CK-DF-1 .. CK-DF-4 | CK-DV-LOG
#                            PASS|FAIL|SKIP|NOT-RUN   (reasons go to stderr)
# A case whose output or log is absent from <dir> FAILs with "missing ..." (same convention as dv-key-check.sh).
# CK-DV-16 (build) also reads plan_ramp_built.json, the plan app/dv-export.tsx built, and FAILs when it is absent.
# CK-DV-SELF also checks every vector expectation against the section 4 formulas on the nominal colours.
# Expected values are computed here from the SPEC section 4 formulas, never taken from the app's logs and never from lib/.
#
# Exit status: 0 everything ran and passed, 1 any gate failed, 2 usage / missing tools,
#              3 nothing failed but the frame cases were not run (DV_SKIP_FRAMES=1; not a full pass).
#
# Environment:
#   DV_FIXTURE_DIR       where chroma.mp4 is (default <dir>)
#   DV_REQUIRE_F0=1      a missing chroma.mp4 fails CK-DV-F0 instead of SKIP
#   DV_SKIP_FRAMES=1     MP4 cases only; CK-DF-n print NOT-RUN
#
# CK-DV-REG (not run here): the 12 existing sets (geom, look, key, transform, freeze, freeze-boundary, transition,
# trans-motion, reverse, sticker, adjust, audio-fx) must still PASS with their own scripts:
#   scripts/dv-{geom,look,key,transform,freeze,freeze-boundary,transition,transition-motion,reverse,sticker,adjust,audio-fx}-check.sh
#
# Fixture chroma.mp4 (1280x720, 30 fps, 3 s = 90 frames, H.264 yuv420p, BT.709 limited, no audio). Eight flat cells of
# 320x360, row 0: G (0,255,0) W (255,255,255) D (40,40,40) S (224,172,140); row 1: M1 (150,190,140) M2 (90,160,90)
# B (0,71,255) N (128,128,128). Measurements are the 4x4 mean at the cell centre. Recipe:
#
#   c() { printf 'color=c=0x%s:s=320x360:r=30:d=3,format=rgb24' "$1"; }
#   ffmpeg -f lavfi -i "$(c 00FF00)" -f lavfi -i "$(c FFFFFF)" -f lavfi -i "$(c 282828)" -f lavfi -i "$(c E0AC8C)" \
#          -f lavfi -i "$(c 96BE8C)" -f lavfi -i "$(c 5AA05A)" -f lavfi -i "$(c 0047FF)" -f lavfi -i "$(c 808080)" \
#     -filter_complex '[0][1][2][3]hstack=inputs=4[t];[4][5][6][7]hstack=inputs=4[b];[t][b]vstack,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p' \
#     -c:v libx264 -bf 0 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv -movflags +write_colr raw.mp4
#   ffmpeg -i raw.mp4 -c copy -bsf:v h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1 \
#          -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +write_colr chroma.mp4
#
# Needs: node (builtin modules only), ffmpeg, ffprobe. Paths are passed as arguments and never through a shell.
set -u

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <dir> [vectors.json]" >&2
  exit 2
fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/chroma-v2-dv.json}

[ -d "$dir" ] || { echo "not a directory: $dir" >&2; exit 2; }
[ -f "$vectors" ] || { echo "vector file not found: $vectors" >&2; exit 2; }
for tool in node ffmpeg ffprobe; do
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
exec node - "$dir" "$vectors" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [dir, vectorsPath] = process.argv.slice(-2);
const V = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
const W = V.frame.width;
const H = V.frame.height;
const FPS = V.fps;
const TOL = V.tolerance;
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

// ---- SPEC section 4: the key formulas (double precision, RGB normalised to 0..1) ----------------------------
const clamp01 = (x) => Math.min(1, Math.max(0, x));
function ycbcr(r, g, b) {
  const y = g + 0.299 * (r - g) + 0.114 * (b - g);
  return [y, (b - y) / 1.772, (r - y) / 1.402];
}
/** 4.2 uniforms(key); key = {color: [r,g,b] 0..255, similarity, smoothness, spill} in percent. */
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
/** 4.3 shade(r,g,b,u): straight (r', g', b') and alpha. */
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

/** 4.3 + composite over an opaque background, all on the 0..255 scale; `look` maps the straight colour first. */
function composite(rgb255, key, background, look = (c) => c, opacity = 1) {
  const out = shade(rgb255[0] / 255, rgb255[1] / 255, rgb255[2] / 255, uniforms(key));
  const color = look(out.rgb.map((v) => v * 255));
  const a = out.alpha * opacity;
  return { alpha: out.alpha, rgb: color.map((v, i) => v * a + background[i] * (1 - a)) };
}

// ---- looks: 33^3 u8rgb tables, R fastest, lutId = SHA-256 of the bytes, trilinear lookup ---------------------
const lutCache = new Map();
/** The look of the case's first segment that names one, as a function on 0..255 RGB; null without a look. */
function caseLook(c) {
  const segment = ((c.plan && c.plan.videoLayers) || []).flatMap((l) => l.segments || []).find((s) => s.look);
  if (!segment) return null;
  const { lutId } = segment.look;
  if (!lutCache.has(lutId)) {
    const entry = c.plan.luts && c.plan.luts[lutId];
    if (!entry || entry.size !== 33 || entry.format !== "u8rgb") throw new Error(`${c.id}: no 33^3 u8rgb table for ${lutId}`);
    const bytes = Buffer.from(entry.data, "base64");
    if (bytes.length !== 33 ** 3 * 3) throw new Error(`${c.id}: table ${lutId} has ${bytes.length} bytes`);
    const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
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
const cellAt = (cell, mirror) => {
  const [x, y] = V.cells[cell];
  return [mirror ? W - x : x, y];
};
const show = (rgb) => `rgb(${rgb.map((v) => v.toFixed(1)).join(",")})`;
const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
function expectNear(id, got, want, tol, label) {
  const d = maxDiff(got, want);
  if (!(d <= tol)) fail(id, `${label}: expected ${show(want)} +/-${tol}, got ${show(got)} (off by ${d.toFixed(1)})`);
}

// ---- CK-DV-F0 -------------------------------------------------------------------------------------------------
function runF0() {
  const id = "CK-DV-F0";
  gate(id);
  const file = path.join(process.env.DV_FIXTURE_DIR || dir, "chroma.mp4");
  if (!fs.existsSync(file)) {
    if (process.env.DV_REQUIRE_F0 === "1") fail(id, `${file} is missing and DV_REQUIRE_F0=1`);
    else {
      results.get(id).status = "SKIP";
      note(id, `no chroma.mp4 in ${path.dirname(file)}; set DV_FIXTURE_DIR or DV_REQUIRE_F0=1`);
    }
    return;
  }
  try {
    const image = mp4At(file, V.f0.t);
    for (const cell of Object.keys(V.cells)) expectNear(id, px(image, cellAt(cell)), V.nominal[cell], TOL.abs, `cell ${cell}`);
    const video = (ffprobeJson(file, ["-count_frames", "-show_entries",
      "stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,color_range,color_space,color_transfer,color_primaries,nb_read_frames"]).streams || [])
      .find((s) => s.codec_type === "video") || {};
    const want = {
      codec_name: "h264", width: W, height: H, r_frame_rate: "30/1", pix_fmt: "yuv420p", color_range: "tv",
      color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709", nb_read_frames: "90",
    };
    for (const [key, value] of Object.entries(want)) {
      if (video[key] !== value) fail(id, `chroma.mp4: ${key} is ${video[key]}, expected ${value}`);
    }
  } catch (e) { fail(id, e.message); }
}

// ---- CK-DV-SELF -------------------------------------------------------------------------------------------------
function runSelf() {
  const id = "CK-DV-SELF";
  gate(id);
  const file = path.join(path.dirname(vectorsPath), "chroma-v2.json");
  let C;
  try { C = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { fail(id, `cannot read ${file}: ${e.message}`); return; }
  const keys = new Map();
  let worst = 0;
  const compare = (what, got, want, tol) => {
    const d = Math.abs(got - want);
    if (!(d <= tol)) { fail(id, `${what}: formula ${got}, vector ${want}`); return; }
    worst = Math.max(worst, d);
  };
  for (const k of C.keys) {
    const u = uniforms(k.chroma);
    keys.set(k.id, u);
    for (const name of Object.keys(k.uniforms)) compare(`${k.id} uniforms.${name}`, u[name], k.uniforms[name], 1e-9);
  }
  for (const p of C.pixels) {
    const u = keys.get(p.key);
    if (!u) { fail(id, `${p.id}: unknown key ${p.key}`); continue; }
    const out = shade(p.rgb[0] / 255, p.rgb[1] / 255, p.rgb[2] / 255, u);
    compare(`${p.id} alpha`, out.alpha, p.alpha, 1e-9);
    // despilled is on the 0..255 scale; the tolerance is 1e-9 on the normalised scale
    p.despilled.forEach((v, i) => compare(`${p.id} despilled[${i}]`, out.rgb[i] * 255, v, 1e-9 * 255));
  }
  note(id, `${C.keys.length} keys, ${C.pixels.length} pixels, largest deviation ${worst.toExponential(2)}`);
  try { selfVectors(id); } catch (e) { fail(id, `vectors: ${e.message}`); }
}

/**
 * The device vectors against the section 4 formulas on the nominal colours, so a wrong expectation cannot pass review:
 *  - patchColor "background" cells must key to alpha 0 (composite = background within 1);
 *  - patchVsControl cells must be untouched by the key (keyed composite = the control's colour within 1);
 *  - a case with a key and a look must move its key colour to alpha 1 through the look, and at least one checked
 *    cell must differ by more than its tolerance when the look runs before the key (the order is observable).
 */
function selfVectors(id) {
  const cellNames = Object.keys(V.cells);
  const segmentsOf = (c) => ((c.plan && c.plan.videoLayers) || []).flatMap((l) => l.segments || []);
  const flipped = (c) => segmentsOf(c).some((s) => s.geom && s.geom.flipH === true);
  /** The source cell shown at the measured position of `cell`. */
  const contentOf = (c, cell, mirror) => {
    if (mirror === flipped(c)) return cell;
    const [x, y] = cellAt(cell, true);
    return cellNames.find((n) => V.cells[n][0] === x && V.cells[n][1] === y);
  };
  /** The key in force at frame k: the covering segment's chroma, or the case key after the last segment (hold). */
  const keyAt = (c, k) => {
    const t = k / FPS;
    const s = segmentsOf(c).find((seg) => seg.start <= t && t < seg.end);
    return s ? (s.chroma || null) : c.key;
  };
  const identity = (rgb) => rgb;
  let checked = 0;
  for (const c of V.cases) {
    if (!c.key) continue;
    const look = caseLook(c) || identity;
    for (const check of c.checks) {
      const mirror = check.mirror === true;
      for (const k of check.frames) {
        const key = keyAt(c, k);
        if (!key) continue;
        for (const cell of check.cells) {
          const content = contentOf(c, cell, mirror);
          if (!content) { fail(id, `${c.id} ${cell}: no source cell at the mirrored position`); continue; }
          const src = V.nominal[content];
          const keyed = composite(src, key, c.background, look).rgb;
          let want = null;
          if (check.type === "patchColor" && check.rgb === "background") want = c.background;
          if (check.type === "patchVsControl") want = (caseLook(byName.get(check.control)) || identity)(src);
          if (!want) continue;
          checked++;
          if (!(maxDiff(keyed, want) <= 1)) {
            fail(id, `${c.id} ${check.type} ${cell} (source ${content}) frame ${k}: section 4 gives ${show(keyed)}, the check expects ${show(want)}`);
          }
        }
      }
    }
    if (look === identity) continue;
    const moved = composite(look(c.key.color), c.key, c.background);
    if (!(moved.alpha >= 0.999)) {
      fail(id, `${c.id}: look(${c.key.color}) = ${show(look(c.key.color))} has alpha ${moved.alpha.toFixed(4)}; it must be 1 so a look-before-key order shows`);
    }
    const caught = [];
    for (const check of c.checks) {
      for (const cell of check.cells) {
        const src = V.nominal[contentOf(c, cell, check.mirror === true)];
        const right = composite(src, c.key, c.background, look).rgb;
        const wrong = composite(look(src), c.key, c.background).rgb;
        if (maxDiff(right, wrong) > TOL[check.tol]) caught.push(`${cell}(${check.type})`);
      }
    }
    if (!caught.length) fail(id, `${c.id}: no checked cell tells key-then-look from look-then-key`);
    else note(id, `${c.id}: look-before-key is caught on ${[...new Set(caught)].join(", ")}`);
  }
  note(id, `${checked} vector cell expectations agree with section 4`);
}

// ---- export cases -----------------------------------------------------------------------------------------------
const byName = new Map(V.cases.map((c) => [c.name, c]));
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

function framesOf(c, check) {
  return check.frames.map((k) => ({ k, ck: check.controlFrame === undefined ? k : check.controlFrame }));
}

function runCheck(id, c, file, check) {
  const mirror = check.mirror === true;
  for (const { k, ck } of framesOf(c, check)) {
    const image = mp4At(file, k / FPS);
    const control = check.control ? mp4At(outFile(check.control), ck / FPS) : null;
    const colorControl = check.colorControl ? mp4At(outFile(check.colorControl), ck / FPS) : null;
    for (const cell of check.cells) {
      const at = cellAt(cell, mirror);
      const got = px(image, at);
      const label = `${check.type} ${cell}${mirror ? "(mirrored)" : ""} frame ${k} ${image.label}`;
      switch (check.type) {
        case "patchColor": {
          const want = check.rgb === "background" ? c.background : check.rgb === "nominal" ? V.nominal[cell] : check.rgb;
          expectNear(id, got, want, TOL[check.tol], label);
          break;
        }
        case "patchVsControl":
          expectNear(id, got, px(control, at), TOL[check.tol], `${label} vs ${check.control}`);
          break;
        case "patchKeyed": {
          // Section 4: key the control colour, then (look: true) apply the case's look to the despilled colour,
          // then composite over the background. colorControl replaces the colour with a measured one (spill 0 only).
          const measured = px(control, at);
          const look = check.look === true ? caseLook(c) : undefined;
          if (check.look === true && !look) throw new Error(`${c.id}: look: true but the plan has no look`);
          const opacity = check.opacity === undefined ? 1 : check.opacity;
          const out = composite(measured, c.key, c.background, look, opacity);
          const want = colorControl
            ? px(colorControl, at).map((v, i) => v * out.alpha * opacity + c.background[i] * (1 - out.alpha * opacity))
            : out.rgb;
          expectNear(id, got, want, TOL[check.tol], `${label} alpha ${out.alpha.toFixed(4)} of ${check.control}`);
          break;
        }
        case "patchMix": {
          const side = (spec) => (spec === "background" ? c.background : px(mp4At(outFile(spec.slice("control:".length)), ck / FPS), at));
          const a = side(check.a);
          const b = side(check.b);
          expectNear(id, got, a.map((v, i) => v + (b[i] - v) * check.t), TOL[check.tol], `${label} mix ${check.t}`);
          break;
        }
        default:
          throw new Error(`unknown check type ${check.type}`);
      }
    }
  }
}

/** app/dv-export.tsx writes the plan it built to plan_<name>.json; every ramp piece must carry the case key. */
function checkBuiltPlan(id, c) {
  const filename = `plan_${c.name}.json`;
  const file = path.join(dir, filename);
  if (!fs.existsSync(file)) { fail(id, `missing ${filename}`); return; }
  let plan;
  try { plan = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fail(id, `${filename} is not valid JSON`); return; }
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) { fail(id, `${filename} must contain a JSON object`); return; }
  if (plan.version !== 2) fail(id, `${filename}: version ${JSON.stringify(plan.version)}, expected 2`);
  if (!Array.isArray(plan.requires) || !plan.requires.includes("fx.chroma")) fail(id, `${filename}: requires lacks fx.chroma`);
  const layers = Array.isArray(plan.videoLayers) ? plan.videoLayers : [];
  const segments = layers.flatMap((layer) => (Array.isArray(layer && layer.segments) ? layer.segments : []));
  if (segments.length < 2) fail(id, `${filename}: the ramp must give several pieces, got ${segments.length}`);
  if (!segments.some((s) => s && s.speed !== 1)) fail(id, `${filename}: no piece has a speed other than 1, so the ramp was not compiled`);
  const want = JSON.stringify(c.key);
  const isByte = (v) => Number.isInteger(v) && v >= 0 && v <= 255;
  const isPercent = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
  segments.forEach((s, index) => {
    const where = `${filename}: segment ${index} [${s && s.start},${s && s.end})`;
    const k = s && s.chroma;
    if (k === null || typeof k !== "object" || Array.isArray(k)) { fail(id, `${where} has no chroma object`); return; }
    if (JSON.stringify(Object.keys(k)) !== JSON.stringify(["color", "similarity", "smoothness", "spill"])) {
      fail(id, `${where}: chroma keys ${JSON.stringify(Object.keys(k))}`);
    }
    if (!Array.isArray(k.color) || k.color.length !== 3 || !k.color.every(isByte)) fail(id, `${where}: chroma.color ${JSON.stringify(k.color)}`);
    for (const name of ["similarity", "smoothness", "spill"]) if (!isPercent(k[name])) fail(id, `${where}: chroma.${name} ${JSON.stringify(k[name])}`);
    if (JSON.stringify(k) !== want) fail(id, `${where}: chroma ${JSON.stringify(k)}, expected ${want}`);
    const names = Object.keys(s);
    if (names.indexOf("chroma") !== names.indexOf("fit") + 1) fail(id, `${where}: chroma is not right after fit`);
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

// ---- CK-DV-LOG ---------------------------------------------------------------------------------------------------
function runLogs() {
  const id = "CK-DV-LOG";
  gate(id);
  const want = JSON.stringify([...V.capabilities].sort());
  if (V.capabilities.length !== 14) { fail(id, `vectors capabilities must have 14 names, got ${V.capabilities.length}`); return; }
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
    for (const cell of Object.keys(V.cells)) {
      expectNear(id, px(image, cellAt(cell)), px(video, cellAt(cell)), TOL.png, `cell ${cell} ${image.label} vs ${video.label}`);
    }
  } catch (e) {
    fail(id, e.message);
  }
}

runF0();
runSelf();
for (const c of V.cases) runCase(c);
runLogs();
for (const f of V.frameCases) runFrameCase(f);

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
