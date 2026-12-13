#!/usr/bin/env bash
# Checks the device-render tables of the RenderPlan v2 colour-LUT SPEC (section 6.6, "Device render") against the files a
# dv-export run left in <dir>:  out_<case>.mp4  and  log_<case>.json  for every case in
# modules/native-export/test-vectors/look-v2-dv.json.
#
#   scripts/dv-look-check.sh <dir> [vectors.json]
#
# Prints one line per gate:  F-0 | RC-0 .. RC-15  PASS|FAIL  (F-0 may print SKIP, see below). Reasons go to stderr.
# Exit status: 0 only when nothing failed, 1 when any gate failed, 2 for usage / missing tools.
#
# RC-9  audio: aac / 48000 / 2 ch, 2 +/- 0.1 s, mean volume within +/-1 dB of RC-0, for RC-1..4, 7, 8.
# RC-15 capabilities: every log_<case>.json has a top-level "capabilities" array with all of those in the repository's
#       test-vectors/look-v2.json (even with a custom [vectors.json]) and no LUT, sharpness, vignette or adjustment one.
# F-0 (fixture recipe gate) reads quad.mp4, quad_rot.mp4 and quad_short.mp4 from $DV_FIXTURE_DIR (default <dir>).
# If none of them is there F-0 prints SKIP (not a failure) unless DV_REQUIRE_F0=1, which turns SKIP into FAIL.
#
# Needs: node (builtin modules only), ffmpeg, ffprobe. Paths are passed as arguments and never through a shell.
set -u

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <dir> [vectors.json]" >&2
  exit 2
fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/look-v2-dv.json}
capability_vectors=$here/../modules/native-export/test-vectors/look-v2.json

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
exec node - "$dir" "$vectors" "$capability_vectors" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [dir, vectorsPath, capabilityVectorsPath] = process.argv.slice(-3);
const V = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
const HI = V.thresholds.high;
const LO = V.thresholds.low;
const W = V.frame.width;
const H = V.frame.height;
const TOL = V.tolerance;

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

// ---- pixels -------------------------------------------------------------------------------------------
const frames = new Map();
function frame(file, t) {
  const key = `${file}@${t}`;
  if (!frames.has(key)) {
    // BT.709 limited-range source -> full-range rgb24. ffmpeg autorotates by default.
    const r = spawnSync(
      "ffmpeg",
      ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1",
        "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", "-f", "rawvideo", "-"],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    let value;
    if (r.error || r.status !== 0) {
      value = new Error(`ffmpeg could not decode ${path.basename(file)} @${t}s: ${r.error ? r.error.message : String(r.stderr).trim()}`);
    } else if (r.stdout.length !== W * H * 3) {
      value = new Error(`${path.basename(file)} @${t}s: decoded frame is ${r.stdout.length} bytes, expected ${W * H * 3} (${W}x${H} rgb24)`);
    } else {
      value = r.stdout;
    }
    frames.set(key, value);
  }
  const value = frames.get(key);
  if (value instanceof Error) throw value;
  return value;
}
function px(file, t, x, y) {
  const buf = frame(file, t);
  const sum = [0, 0, 0];
  for (let dy = -2; dy < 2; dy++) {
    for (let dx = -2; dx < 2; dx++) {
      const o = ((y + dy) * W + (x + dx)) * 3;
      sum[0] += buf[o]; sum[1] += buf[o + 1]; sum[2] += buf[o + 2];
    }
  }
  return sum.map((s) => s / 16);
}
function classify([r, g, b]) {
  const hi = (v) => v >= HI;
  const lo = (v) => v <= LO;
  if (lo(r) && lo(g) && lo(b)) return "K";
  if (hi(r) && lo(g) && lo(b)) return "R";
  if (lo(r) && hi(g) && lo(b)) return "G";
  if (lo(r) && lo(g) && hi(b)) return "B";
  if (hi(r) && hi(g) && lo(b)) return "Y";
  if (hi(r) && lo(g) && hi(b)) return "M";
  return "?";
}
const show = (rgb) => `rgb(${rgb.map((v) => Math.round(v)).join(",")})`;
const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
const spread = (rgb) => Math.max(...rgb) - Math.min(...rgb);

function expectNear(id, rgb, want, tol, label, t, x, y) {
  const d = maxDiff(rgb, want);
  if (!(d <= tol)) fail(id, `${label} @${t}s (${x},${y}): expected ${show(want)} +/-${tol}, got ${show(rgb)} (off by ${d.toFixed(1)})`);
}
function expectRel(id, rgb, ref, tol, label, t, x, y) {
  const d = maxDiff(rgb, ref);
  if (!(d <= tol)) fail(id, `${label} @${t}s (${x},${y}): ${show(rgb)} vs reference ${show(ref)} (off by ${d.toFixed(1)}, limit ${tol})`);
}

// ---- grid ------------------------------------------------------------------------------------------------
// cells: "all", "K@<layout>" or "nonK@<layout>"
function cells(spec) {
  const out = [];
  let layout = null;
  let wantK = null;
  if (spec !== "all") {
    const m = /^(K|nonK)@(L\d)$/.exec(spec);
    if (!m) throw new Error(`unknown cells spec ${spec}`);
    wantK = m[1] === "K";
    layout = V.layouts[m[2]];
  }
  V.rows.forEach((y, ri) => V.columns.forEach((x, ci) => {
    if (layout && (layout[ri][ci] === "K") !== wantK) return;
    out.push({ x, y });
  }));
  return out;
}

// ---- ffprobe / volumedetect ---------------------------------------------------------------------------
function ffprobeJson(file, args) {
  const r = spawnSync("ffprobe", ["-v", "error", ...args, "-of", "json", file], { maxBuffer: 8 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`ffprobe failed for ${path.basename(file)}: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  return JSON.parse(String(r.stdout));
}
function formatDuration(file) {
  return Number(ffprobeJson(file, ["-show_entries", "format=duration"]).format.duration);
}
function audioStream(file) {
  const info = ffprobeJson(file, ["-select_streams", "a:0", "-show_entries", "stream=codec_name,sample_rate,channels,duration"]);
  return info.streams && info.streams[0] ? info.streams[0] : null;
}
function meanVolume(file) {
  const r = spawnSync("ffmpeg", ["-nostats", "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"], { maxBuffer: 8 * 1024 * 1024 });
  const match = /mean_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(String(r.stderr));
  if (!match) throw new Error(`volumedetect gave no mean_volume for ${path.basename(file)}`);
  return Number(match[1]);
}

// ---- F-0 ------------------------------------------------------------------------------------------------
function runF0() {
  const fixtureDir = process.env.DV_FIXTURE_DIR || dir;
  const present = V.f0.fixtures.filter((f) => fs.existsSync(path.join(fixtureDir, f)));
  gate("F-0");
  if (present.length === 0) {
    if (process.env.DV_REQUIRE_F0 === "1") fail("F-0", `no fixtures in ${fixtureDir} and DV_REQUIRE_F0=1`);
    else {
      results.get("F-0").status = "SKIP";
      results.get("F-0").notes.push(`no fixtures (${V.f0.fixtures.join(", ")}) in ${fixtureDir}; set DV_FIXTURE_DIR or DV_REQUIRE_F0=1`);
    }
    return;
  }
  for (const f of V.f0.fixtures) {
    const file = path.join(fixtureDir, f);
    if (!fs.existsSync(file)) { fail("F-0", `fixture missing: ${f}`); continue; }
    try {
      for (const p of V.f0.probes) {
        const rgb = px(file, V.f0.t, p.x, p.y);
        const got = classify(rgb);
        if (got !== p.c) fail("F-0", `${f} @${V.f0.t}s (${p.x},${p.y}): expected ${p.c}, got ${got} ${show(rgb)}`);
      }
    } catch (e) { fail("F-0", e.message); }
  }
}

// ---- RC-n -------------------------------------------------------------------------------------------------
const byId = new Map(V.cases.map((c) => [c.id, c]));
const outPath = (c) => path.join(dir, `out_${c.name}.mp4`);

function runCheck(id, c, file, check) {
  switch (check.type) {
    case "layout": {
      const rows = V.layouts[check.layout];
      const background = V.backgrounds[check.bg || "BLACK"];
      const map = check.map ? V.maps[check.map] : null;
      V.rows.forEach((y, ri) => V.columns.forEach((x, ci) => {
        const cls = rows[ri][ci];
        const rgb = px(file, check.t, x, y);
        if (cls === "K") {
          expectNear(id, rgb, background, TOL.abs, `${check.layout} K (background ${check.bg || "BLACK"})`, check.t, x, y);
        } else if (!map) {
          const got = classify(rgb);
          if (got !== cls) fail(id, `${check.layout} @${check.t}s (${x},${y}): expected ${cls}, got ${got} ${show(rgb)}`);
        } else {
          expectNear(id, rgb, map[cls], TOL.abs, `${check.layout} ${cls} through ${check.map}`, check.t, x, y);
        }
      }));
      break;
    }
    case "bgAll": {
      const background = V.backgrounds[check.bg];
      for (const { x, y } of cells("all")) expectNear(id, px(file, check.t, x, y), background, TOL.abs, `all-background ${check.bg}`, check.t, x, y);
      break;
    }
    case "relGrid": {
      const ref = byId.get(check.ref);
      if (!ref) throw new Error(`reference case ${check.ref} is not in the vectors file`);
      const refFile = outPath(ref);
      if (!fs.existsSync(refFile)) throw new Error(`reference output ${path.basename(refFile)} (${check.ref}) is missing`);
      for (const t of check.times) {
        for (const { x, y } of cells(check.cells)) {
          expectRel(id, px(file, t, x, y), px(refFile, t, x, y), check.tol, `${check.cells} vs ${check.ref}`, t, x, y);
        }
      }
      break;
    }
    case "relPoints": {
      const ref = byId.get(check.ref);
      if (!ref) throw new Error(`reference case ${check.ref} is not in the vectors file`);
      const refFile = outPath(ref);
      if (!fs.existsSync(refFile)) throw new Error(`reference output ${path.basename(refFile)} (${check.ref}) is missing`);
      for (const t of check.times) {
        for (const [x, y] of V.textPoints) {
          expectRel(id, px(file, t, x, y), px(refFile, t, x, y), check.tol, `text point vs ${check.ref}`, t, x, y);
        }
      }
      break;
    }
    case "points": {
      for (const t of check.times) {
        const rgb = px(file, t, check.x, check.y);
        const got = classify(rgb);
        if (got !== check.is) fail(id, `point @${t}s (${check.x},${check.y}): expected ${check.is}, got ${got} ${show(rgb)}`);
      }
      break;
    }
    case "pair": {
      for (const { x, y } of cells("all")) {
        expectRel(id, px(file, check.a, x, y), px(file, check.b, x, y), check.tol, `@${check.a}s vs @${check.b}s`, check.a, x, y);
      }
      break;
    }
    case "colorProbes": {
      for (const p of check.probes) {
        const rgb = px(file, check.t, p.x, p.y);
        expectNear(id, rgb, p.rgb, check.tol, "built colour", check.t, p.x, p.y);
        if (!(spread(rgb) <= check.maxSpread)) fail(id, `channel spread @${check.t}s (${p.x},${p.y}): ${show(rgb)} spreads ${spread(rgb).toFixed(1)} > ${check.maxSpread}`);
      }
      break;
    }
    default:
      throw new Error(`unknown check type ${check.type}`);
  }
}

function runCase(c) {
  const id = c.id;
  gate(id);
  try {
    const logFile = path.join(dir, `log_${c.name}.json`);
    let log = null;
    if (!fs.existsSync(logFile)) fail(id, `missing ${path.basename(logFile)}`);
    else {
      try { log = JSON.parse(fs.readFileSync(logFile, "utf8")); } catch { fail(id, `${path.basename(logFile)} is not valid JSON`); }
    }
    const leftovers = fs.readdirSync(dir).filter((f) => f === `out_${c.name}.mp4` || f.startsWith(`out_${c.name}.partial.`));

    if (c.expectError) {
      const code = log && log.error ? log.error.code : undefined;
      if (code !== c.expectError.code) fail(id, `expected error ${c.expectError.code}, log has ${code === undefined ? "no error" : code}`);
      if (log && log.result) fail(id, "log has a result although the export must fail");
      if (c.expectError.noFile && leftovers.length) fail(id, `files left behind: ${leftovers.join(", ")}`);
      if (log && Array.isArray(log.filesAfter) && log.filesAfter.length) fail(id, `log.filesAfter is not empty: ${log.filesAfter.join(", ")}`);
      return;
    }

    if (log && log.error) fail(id, `native error ${log.error.code}: ${log.error.message}`);
    const file = outPath(c);
    if (!fs.existsSync(file)) { fail(id, `missing ${path.basename(file)}`); return; }

    for (const check of c.checks || []) {
      try { runCheck(id, c, file, check); } catch (e) { fail(id, `${check.type}: ${e.message}`); }
    }
    if (c.duration) {
      const d = formatDuration(file);
      if (!(Math.abs(d - c.duration.sec) <= c.duration.tol)) fail(id, `duration ${d}s, expected ${c.duration.sec} +/- ${c.duration.tol}`);
    }
  } catch (e) {
    fail(id, e.message);
  }
}

// ---- RC-9 (audio) -----------------------------------------------------------------------------------------
function runAudio() {
  const A = V.audio;
  gate("RC-9");
  let reference = null;
  try { reference = meanVolume(outPath(byId.get(A.reference))); } catch (e) { fail("RC-9", `reference ${A.reference}: ${e.message}`); }
  for (const id of A.cases) {
    const file = outPath(byId.get(id));
    try {
      if (!fs.existsSync(file)) { fail("RC-9", `${id}: missing ${path.basename(file)}`); continue; }
      const stream = audioStream(file);
      if (!stream) { fail("RC-9", `${id}: no audio stream`); continue; }
      if (stream.codec_name !== A.codec) fail("RC-9", `${id}: codec ${stream.codec_name}, expected ${A.codec}`);
      if (Number(stream.sample_rate) !== A.sampleRate) fail("RC-9", `${id}: sample rate ${stream.sample_rate}, expected ${A.sampleRate}`);
      if (Number(stream.channels) !== A.channels) fail("RC-9", `${id}: channels ${stream.channels}, expected ${A.channels}`);
      const duration = Number.isFinite(Number(stream.duration)) ? Number(stream.duration) : formatDuration(file);
      if (!(Math.abs(duration - A.durationSec) <= A.durationTol)) fail("RC-9", `${id}: audio duration ${duration}s, expected ${A.durationSec} +/- ${A.durationTol}`);
      if (reference !== null) {
        const mean = meanVolume(file);
        if (!(Math.abs(mean - reference) <= A.meanVolumeTolDb)) fail("RC-9", `${id}: mean volume ${mean} dB vs ${A.reference} ${reference} dB (limit +/- ${A.meanVolumeTolDb})`);
      }
    } catch (e) {
      fail("RC-9", `${id}: ${e.message}`);
    }
  }
}

// ---- RC-15 (capabilities in every log) --------------------------------------------------------------------
function runCapabilities() {
  gate("RC-15");
  let required;
  try {
    required = JSON.parse(fs.readFileSync(capabilityVectorsPath, "utf8")).capabilities;
    if (!Array.isArray(required)) throw new Error("capabilities is not an array");
  } catch (e) {
    fail("RC-15", `look-v2.json: ${e.message}`);
    return;
  }
  const forbidden = ["look.lut", "look.sharpness", "look.vignette", "adjustment"];
  for (const c of V.cases) {
    const logFile = path.join(dir, `log_${c.name}.json`);
    if (!fs.existsSync(logFile)) { fail("RC-15", `missing ${path.basename(logFile)}`); continue; }
    try {
      const log = JSON.parse(fs.readFileSync(logFile, "utf8"));
      const actual = log.capabilities;
      if (!Array.isArray(actual) || !required.every((name) => actual.includes(name)) || forbidden.some((name) => actual.includes(name))) {
        fail("RC-15", `${path.basename(logFile)}: capabilities ${JSON.stringify(actual)}, expected all of ${JSON.stringify(required)} and none of ${JSON.stringify(forbidden)}`);
      }
    } catch (e) {
      fail("RC-15", `${path.basename(logFile)}: ${e.message}`);
    }
  }
}

runF0();
for (const c of V.cases) runCase(c);
runAudio();
runCapabilities();

const rank = (id) => (id === "F-0" ? -1 : Number(id.slice(3)));
let failed = 0;
for (const id of [...order].sort((a, b) => rank(a) - rank(b))) {
  const r = results.get(id);
  console.log(`${id} ${r.status}`);
  for (const note of r.notes) console.error(`  ${id}: ${note}`);
  if (r.status === "FAIL") failed++;
}
process.exit(failed === 0 ? 0 : 1);
NODE
