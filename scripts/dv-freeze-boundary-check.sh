#!/usr/bin/env bash
# Checks amendment B.6 of the RenderPlan v2 freeze SPEC (played timestamps when a trimmed source runs ahead of the
# hold) on device outputs, as written down in modules/native-export/test-vectors/freeze-v2-boundary-dv.json.
#
#   bash scripts/dv-freeze-boundary-check.sh <android|ios> <run-dir>
#
# <run-dir> holds out_freeze_trim_slow_ref.mp4, out_freeze_trim_slow_a.mp4 and out_freeze_trim_slow_b.mp4, all exported
# on the same platform by the same executable. log_<name>.json is read when present; a log with an error fails its gate.
#
# Always prints exactly these lines on stdout, there is no SKIP:
#   RF-19-ref PASS|FAIL
#   RF-19a PASS|FAIL
#   RF-19b PASS|FAIL
# A failing reference fails both paired gates. Measurements and reasons go to stderr.
# Exit status: 0 only when all three pass, 1 when any gate failed, 2 for usage / missing tools.
#
# Needs: node (builtin modules only), ffmpeg, ffprobe. Paths are passed as arguments and never through a shell.
set -u

usage() {
  echo "usage: $0 <android|ios> <run-dir>" >&2
  exit 2
}

[ "$#" -eq 2 ] || usage
case "$1" in
  android|Android) platform=android ;;
  ios|iOS) platform=ios ;;
  *) usage ;;
esac

[ -d "$2" ] || { echo "not a directory: $2" >&2; exit 2; }
here=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd) || exit 2
vectors=$here/../modules/native-export/test-vectors/freeze-v2-boundary-dv.json
[ -f "$vectors" ] || { echo "vector file not found: $vectors" >&2; exit 2; }
for tool in node ffmpeg ffprobe; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 2; }
done

# Make the run directory absolute before changing directory below.
dir=$(CDPATH= cd -- "$2" && pwd) || exit 2

# Run from a neutral directory so no module in the caller's cwd can be picked up.
cd -- "${TMPDIR:-/tmp}" || exit 2
exec node - "$platform" "$dir" "$vectors" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [platform, dir, vectorsPath] = process.argv.slice(-3);

// The gates are named here, not taken from the vector file, so none can disappear from the report.
const REF = { id: "RF-19-ref", name: "freeze_trim_slow_ref" };
const PAIRED = [
  { id: "RF-19a", name: "freeze_trim_slow_a" },
  { id: "RF-19b", name: "freeze_trim_slow_b" },
];
const GATES = [REF, ...PAIRED];
const results = new Map(GATES.map((g) => [g.id, { evaluated: false, failures: [], notes: [] }]));
const fail = (id, message) => results.get(id).failures.push(message);
const note = (id, message) => results.get(id).notes.push(message);

// Slack for binary floating point only; every real tolerance comes from the vector file.
const FLOAT = 1e-9;
const within = (a, b, tol) => Math.abs(a - b) <= tol + FLOAT;

let V;
let T;

// ---- ffmpeg / ffprobe ---------------------------------------------------------------------------------
function run(tool, args, what) {
  const r = spawnSync(tool, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`${tool} could not ${what}: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  return r;
}
function probe(file, args) {
  return JSON.parse(String(run("ffprobe", ["-v", "error", ...args, "-of", "json", file], `probe ${path.basename(file)}`).stdout));
}
// BT.709 limited-range source -> full-range rgb24.
const RGB = "scale=in_color_matrix=bt709:in_range=tv,format=rgb24";

// Every video frame of a file, VFR timestamps untouched: PTS and bar position on the measuring row.
function scan(file) {
  const name = path.basename(file);
  const W = V.frame.width;
  const stream = (probe(file, ["-select_streams", "v:0", "-show_entries", "stream=width,height"]).streams || [])[0];
  if (!stream) throw new Error(`${name} has no video stream`);
  if (stream.width !== W || stream.height !== V.frame.height) {
    throw new Error(`${name} is ${stream.width}x${stream.height}, expected ${W}x${V.frame.height}`);
  }
  const listed = probe(file, ["-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp_time"]).frames || [];
  if (!listed.length) throw new Error(`${name} has no video frame`);
  const raw = run("ffmpeg", ["-nostdin", "-v", "error", "-i", file, "-map", "0:v:0", "-vf", `${RGB},crop=${W}:1:0:${V.bar.row}`,
    "-fps_mode", "passthrough", "-f", "rawvideo", "-"], `decode ${name}`).stdout;
  if (raw.length !== listed.length * W * 3) throw new Error(`${name}: decoded ${raw.length / (W * 3)} rows for ${listed.length} frames`);
  const frames = listed.map((entry, index) => {
    const pts = Number(entry.best_effort_timestamp_time);
    let sum = 0;
    let count = 0;
    for (let x = 0; x < W; x++) {
      if (raw[(index * W + x) * 3] >= V.bar.redMin) { sum += x; count++; }
    }
    return { index, pts, barX: count ? sum / count : null };
  });
  frames.forEach((f, i) => {
    if (!Number.isFinite(f.pts)) throw new Error(`${name} frame ${i} has no timestamp`);
    if (i > 0 && !(f.pts > frames[i - 1].pts)) throw new Error(`${name} frame ${i}: PTS ${f.pts} does not follow ${frames[i - 1].pts}`);
  });
  return frames;
}

function containerDuration(file) {
  const d = Number((probe(file, ["-show_entries", "format=duration"]).format || {}).duration);
  if (!(Number.isFinite(d) && d > 0)) throw new Error(`${path.basename(file)} has no container duration`);
  return d;
}

const show = (frames) => frames.map((f) => `(${f.pts.toFixed(4)}, ${f.barX === null ? "blank" : f.barX.toFixed(2)})`).join(" ") || "none";

// Source PTS of the clock_sparse frame a bar belongs to, or null when it is none of them.
function sourcePts(barX) {
  if (barX === null) return null;
  const C = V.sourceClock;
  const k = Math.round((barX - V.bar.offset) / (V.bar.step * C.sourceStep));
  if (k < 0 || k >= C.frames) return null;
  const n = k * C.sourceStep;
  return within(barX, V.bar.offset + V.bar.step * n, T.heldPx) ? n / C.fps : null;
}

function load(id, name) {
  const log = path.join(dir, `log_${name}.json`);
  if (fs.existsSync(log)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(log, "utf8"));
      if (parsed.error) fail(id, `native error ${parsed.error.code}: ${parsed.error.message}`);
    } catch (e) { fail(id, `log_${name}.json is not readable JSON: ${e.message}`); }
  }
  const file = path.join(dir, `out_${name}.mp4`);
  if (!fs.existsSync(file)) throw new Error(`missing out_${name}.mp4`);
  const out = { frames: scan(file), duration: containerDuration(file) };
  note(id, `${name}: ${out.frames.length} frames, container ${out.duration}s`);
  note(id, `(PTS, barX): ${show(out.frames)}`);
  return out;
}

// Exact slot table: same count, same PTS, same pictures.
function expectTable(id, label, frames, table) {
  if (!Array.isArray(table) || !table.length) throw new Error(`${label}: the vector file has no table`);
  if (frames.length !== table.length) fail(id, `${label}: ${frames.length} slots ${show(frames)}, expected ${table.length}`);
  table.forEach((want, i) => {
    const got = frames[i];
    if (!got) return;
    if (!within(got.pts, want.pts, T.ptsSec)) fail(id, `${label} slot ${i}: PTS ${got.pts}, expected ${want.pts}`);
    if (got.barX === null || !within(got.barX, want.barX, T.heldPx)) fail(id, `${label} slot ${i}: barX ${got.barX}, expected ${want.barX} +/- ${T.heldPx}`);
  });
}

function checkOf(c, type) {
  const found = (c.checks || []).find((check) => check.type === type);
  if (!found) throw new Error(`${c.name} has no ${type} check in the vector file`);
  return found;
}

function caseOf(g) {
  const found = (V.cases || []).find((c) => c.name === g.name && c.id === g.id);
  if (!found) throw new Error(`case ${g.id} ${g.name} is not in the vector file`);
  return found;
}

// ---- RF-19-ref: the ordinary export is really ordinary playback ---------------------------------------
function checkReference() {
  const id = REF.id;
  const c = caseOf(REF);
  checkOf(c, "ordinaryReference");
  const segment = c.plan.videoLayers[0].segments[0];
  const end = c.plan.output.durationSec;
  const latestHeld = Math.max(...PAIRED.map((g) => checkOf(caseOf(g), "pairedFreeze").heldSourcePts));
  const ref = load(id, REF.name);

  if (!within(ref.frames[0].pts, 0, T.ptsSec)) fail(id, `first frame at ${ref.frames[0].pts}s, expected 0`);
  let previous = -Infinity;
  for (const f of ref.frames) {
    const src = sourcePts(f.barX);
    if (src === null) { fail(id, `frame @${f.pts}s: barX ${f.barX} is not a clock_sparse frame`); continue; }
    if (src > segment.sourceOut) fail(id, `frame @${f.pts}s: source PTS ${src.toFixed(3)} is past sourceOut ${segment.sourceOut}`);
    if (src < previous - FLOAT) fail(id, `frame @${f.pts}s: playback steps back to source PTS ${src.toFixed(3)}`);
    previous = src;
    if (!(f.pts < end - T.ptsSec)) fail(id, `frame @${f.pts}s is outside the ${end}s clip`);
  }
  const last = sourcePts(ref.frames[ref.frames.length - 1].barX);
  if (!(last !== null && last > latestHeld + T.ptsSec)) {
    fail(id, `last frame shows source PTS ${last}, not later than ${latestHeld}: this is not an unfrozen export`);
  }
  if (platform === "android") expectTable(id, "Android reference", ref.frames, V.referenceSlots.android);
  return ref;
}

// ---- RF-19a / RF-19b ----------------------------------------------------------------------------------
function checkPaired(g, ref) {
  const id = g.id;
  const c = caseOf(g);
  const check = checkOf(c, "pairedFreeze");
  const holdStart = check.holdStart;
  const pStar = check.heldSourcePts;
  const heldX = check.heldBarX;
  const end = c.plan.output.durationSec;
  const deadline = holdStart + T.appearOutputFrames / c.plan.output.fps;
  if (![holdStart, pStar, heldX, end, deadline].every(Number.isFinite)) throw new Error("incomplete pairedFreeze parameters");
  if (!Array.isArray(check.heldTimes) || !check.heldTimes.length) throw new Error("pairedFreeze has no heldTimes");

  const out = load(id, g.name);
  const held = [];
  const expectHeld = (barX, what) => {
    if (barX === null) { fail(id, `${what}: no bar, expected held ${heldX}`); return; }
    held.push(barX);
    if (!within(barX, heldX, T.heldPx)) fail(id, `${what}: barX ${barX.toFixed(2)}, expected held ${heldX} +/- ${T.heldPx}`);
  };
  const beforeHold = (f) => f.pts < holdStart - T.ptsSec;

  // 1. Slots before H pair one to one with the ordinary export: none added, dropped or retimed.
  const want = ref.frames.filter(beforeHold);
  const got = out.frames.filter(beforeHold);
  note(id, `slots before H=${holdStart}: ordinary ${show(want)}; frozen ${show(got)}`);
  if (!want.length) fail(id, "the ordinary export has no slot before H");
  if (got.length !== want.length) fail(id, `${got.length} slots before H, the ordinary export has ${want.length}`);
  let replacing = false;
  for (let i = 0; i < Math.min(want.length, got.length); i++) {
    const r = want[i];
    const f = got[i];
    if (!within(f.pts, r.pts, T.ptsSec)) fail(id, `slot ${i} retimed: PTS ${f.pts}, ordinary ${r.pts}`);
    const src = sourcePts(r.barX);
    if (src === null) { fail(id, `ordinary slot ${i}: barX ${r.barX} is not a clock_sparse frame`); continue; }
    if (src > pStar + T.ptsSec) replacing = true;
    if (replacing) expectHeld(f.barX, `slot ${i} @${f.pts}s (ordinary source PTS ${src.toFixed(3)} is above p* ${pStar})`);
    else if (f.barX === null || !within(f.barX, r.barX, T.preservedPx)) {
      fail(id, `slot ${i} @${f.pts}s must keep the ordinary picture: barX ${f.barX}, ordinary ${r.barX.toFixed(2)} +/- ${T.preservedPx}`);
    }
  }
  if (platform === "android") expectTable(id, "Android slots before H", got, check.androidPrefix);

  // 2. Every frame: never backwards; from H on never later than p*; from the deadline on exactly the held picture.
  let previous = -Infinity;
  for (const f of out.frames) {
    const src = sourcePts(f.barX);
    if (src === null) { fail(id, `frame @${f.pts}s: barX ${f.barX} is not a clock_sparse frame`); continue; }
    if (src < previous - FLOAT) fail(id, `frame @${f.pts}s steps back to source PTS ${src.toFixed(3)}`);
    previous = src;
    if (beforeHold(f)) continue;
    if (!(f.pts < end - T.ptsSec)) fail(id, `frame @${f.pts}s is outside the ${end}s clip`);
    if (src > pStar + T.ptsSec) fail(id, `frame @${f.pts}s after H shows source PTS ${src.toFixed(3)}, later than p* ${pStar}`);
    if (f.pts >= deadline - T.ptsSec) expectHeld(f.barX, `frame @${f.pts}s`);
    else if (within(f.barX, heldX, T.heldPx)) held.push(f.barX);
  }

  // 3. What is on screen: the last frame with PTS <= t, even when that sample is well before t.
  for (const t of [deadline, ...check.heldTimes]) {
    let shown = null;
    for (const f of out.frames) if (f.pts <= t + T.ptsSec) shown = f;
    if (!shown) { fail(id, `nothing on screen at ${t.toFixed(4)}s`); continue; }
    expectHeld(shown.barX, `on screen at ${t.toFixed(4)}s (sample @${shown.pts}s)`);
  }

  // 4. The hold does not move.
  if (!held.length) fail(id, "no held reading");
  else {
    const spread = Math.max(...held) - Math.min(...held);
    note(id, `${held.length} held readings, spread ${spread.toFixed(3)} px`);
    if (!(spread <= T.stabilityPx)) fail(id, `held picture moves by ${spread.toFixed(3)} px (limit ${T.stabilityPx})`);
  }

  // 5. Container duration is that of the ordinary export.
  if (!within(out.duration, ref.duration, T.durationTolSec)) {
    fail(id, `container duration ${out.duration}s, ordinary ${ref.duration}s (limit ${T.durationTolSec})`);
  }
}

// ---- main ---------------------------------------------------------------------------------------------
function main() {
  V = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
  T = V.tolerance;
  const required = ["ptsSec", "preservedPx", "heldPx", "stabilityPx", "durationTolSec", "appearOutputFrames"];
  if (!T || !required.every((key) => Number.isFinite(T[key]))) throw new Error("incomplete tolerance in the vector file");

  let ref = null;
  try { ref = checkReference(); } catch (e) { fail(REF.id, e.message); }
  results.get(REF.id).evaluated = true;

  for (const g of PAIRED) {
    try {
      if (!ref) throw new Error("no usable ordinary export to pair with");
      checkPaired(g, ref);
      if (results.get(REF.id).failures.length) fail(g.id, `the paired reference gate ${REF.id} failed`);
    } catch (e) { fail(g.id, e.message); }
    results.get(g.id).evaluated = true;
  }
}

try {
  main();
} catch (e) {
  for (const g of GATES) fail(g.id, e.message);
}

let failed = 0;
console.error(`platform: ${platform}`);
for (const g of GATES) {
  const r = results.get(g.id);
  const passed = r.evaluated && r.failures.length === 0;
  if (!passed) failed++;
  console.log(`${g.id} ${passed ? "PASS" : "FAIL"}`);
  for (const message of r.notes) console.error(`  ${g.id}: ${message}`);
  for (const message of r.failures) console.error(`  ${g.id}: FAIL: ${message}`);
}
process.exit(failed === 0 ? 0 : 1);
NODE
