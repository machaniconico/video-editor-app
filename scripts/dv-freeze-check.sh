#!/usr/bin/env bash
# Checks the device-render table of the RenderPlan v2 freeze SPEC (section 6.4, amended by B.1 and B.2) as written down
# in modules/native-export/test-vectors/freeze-v2-dv.json.
#
#   scripts/dv-freeze-check.sh <run-dir> [vectors.json]   every gate: RF-0 .. RF-18, plus F-1 when the fixtures are there
#   scripts/dv-freeze-check.sh --f1 <fixture-dir>         fixture gate F-1 only (before the lock, no device needed)
#   scripts/dv-freeze-check.sh --rf0 <run-dir>            RF-0 preflight only, on the retained LUT-core binaries
#
# <run-dir> holds out_<case>.mp4 and log_<case>.json. --f1 needs the files scripts/dv-freeze-fixtures.sh writes.
# --rf0 needs out_freeze_ref.mp4 and log_freeze_ref.json; because the binary predates the freeze, its log must list the
# three LUT-core capabilities, and the temporary-file listing (RF-16) is not required.
#
# Prints one line per gate:  <id> PASS|FAIL  (F-1 may print SKIP in the full run). Measurements and reasons go to stderr.
# Exit status: 0 only when nothing failed, 1 when any gate failed, 2 for usage / missing tools.
#
# RF-13 audio of RF-1, 3, 9, 10, 18. RF-16 no leftover temporaries in any log. RF-17 seven capabilities in every log.
# In the full run F-1 reads $DV_FIXTURE_DIR (default <run-dir>); if no fixture is there it prints SKIP unless
# DV_REQUIRE_F1=1, which turns SKIP into FAIL.
#
# Needs: node (builtin modules only), ffmpeg, ffprobe. Paths are passed as arguments and never through a shell.
set -u

usage() {
  echo "usage: $0 <run-dir> [vectors.json]" >&2
  echo "       $0 --f1 <fixture-dir>" >&2
  echo "       $0 --rf0 <run-dir>" >&2
  exit 2
}

mode=all
case "${1:-}" in
  --f1) mode=f1; shift ;;
  --rf0) mode=rf0; shift ;;
  -*) usage ;;
esac
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then usage; fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/freeze-v2-dv.json}
capability_vectors=$here/../modules/native-export/test-vectors/freeze-v2.json

[ -d "$dir" ] || { echo "not a directory: $dir" >&2; exit 2; }
[ -f "$vectors" ] || { echo "vector file not found: $vectors" >&2; exit 2; }
[ -f "$capability_vectors" ] || { echo "vector file not found: $capability_vectors" >&2; exit 2; }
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
exec node - "$mode" "$dir" "$vectors" "$capability_vectors" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [mode, dir, vectorsPath, capabilityVectorsPath] = process.argv.slice(-4);
const V = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
const W = V.frame.width;
const H = V.frame.height;
const TOL = V.tolerance;
const HI = V.thresholds.high;
const LO = V.thresholds.low;
const EPS = 0.001;
const X = (n) => V.bar.step * n + V.bar.offset;
const nOf = (barX) => Math.round((barX - V.bar.offset) / V.bar.step);

const results = new Map();
function gate(id) {
  if (!results.has(id)) results.set(id, { status: "PASS", notes: [] });
  return results.get(id);
}
function fail(id, message) {
  const r = gate(id);
  r.status = "FAIL";
  r.notes.push(message);
}
function measured(id, message) {
  gate(id).notes.push(`measured: ${message}`);
}

// ---- ffmpeg / ffprobe ---------------------------------------------------------------------------------
function run(tool, args, what) {
  const r = spawnSync(tool, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`${tool} could not ${what}: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  return r;
}
function probe(file, args) {
  return JSON.parse(String(run("ffprobe", ["-v", "error", ...args, "-of", "json", file], `probe ${path.basename(file)}`).stdout));
}
// BT.709 limited-range source -> full-range rgb24. ffmpeg autorotates by default.
const RGB = "scale=in_color_matrix=bt709:in_range=tv,format=rgb24";

// Every video frame of a file: timestamp and bar position on the measuring row.
const scans = new Map();
function scan(file) {
  if (!scans.has(file)) {
    const name = path.basename(file);
    const listed = probe(file, ["-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp_time"]).frames || [];
    if (!listed.length) throw new Error(`${name} has no video frame`);
    const raw = run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-vf", `${RGB},crop=${W}:1:0:${V.bar.row}`,
      "-fps_mode", "passthrough", "-f", "rawvideo", "-"], `decode ${name}`).stdout;
    if (raw.length !== listed.length * W * 3) throw new Error(`${name}: decoded ${raw.length / (W * 3)} rows for ${listed.length} frames`);
    const first = Number(listed[0].best_effort_timestamp_time);
    scans.set(file, listed.map((entry, index) => {
      const pts = Number(entry.best_effort_timestamp_time);
      let sum = 0;
      let count = 0;
      for (let x = 0; x < W; x++) {
        if (raw[(index * W + x) * 3] >= V.bar.redMin) { sum += x; count++; }
      }
      return { index, pts, t: pts - first, barX: count ? sum / count : null };
    }));
  }
  return scans.get(file);
}
function frameAt(file, t) {
  const frames = scan(file);
  const last = frames[frames.length - 1];
  if (t > last.t + 0.25) throw new Error(`${path.basename(file)} ends at ${last.t.toFixed(3)}s, no frame for ${t}s`);
  let found = frames[0];
  for (const frame of frames) if (frame.t <= t + EPS) found = frame;
  return found;
}
function barAt(file, t) {
  const frame = frameAt(file, t);
  if (frame.barX === null) throw new Error(`${path.basename(file)} @${t}s: no bar on row ${V.bar.row}`);
  return frame.barX;
}

const stills = new Map();
function still(file, index) {
  const key = `${file}#${index}`;
  if (!stills.has(key)) {
    const raw = run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-vf", `select=eq(n\\,${index}),${RGB}`,
      "-frames:v", "1", "-fps_mode", "passthrough", "-f", "rawvideo", "-"], `decode frame ${index} of ${path.basename(file)}`).stdout;
    if (raw.length !== W * H * 3) throw new Error(`${path.basename(file)} frame ${index}: ${raw.length} bytes, expected ${W}x${H} rgb24`);
    stills.set(key, raw);
  }
  return stills.get(key);
}
function patchOfFrame(file, index, x, y) {
  const buf = still(file, index);
  const sum = [0, 0, 0];
  for (let dy = -2; dy < 2; dy++) {
    for (let dx = -2; dx < 2; dx++) {
      const o = ((y + dy) * W + (x + dx)) * 3;
      sum[0] += buf[o]; sum[1] += buf[o + 1]; sum[2] += buf[o + 2];
    }
  }
  return sum.map((s) => s / 16);
}
const patch = (file, t, x, y) => patchOfFrame(file, frameAt(file, t).index, x, y);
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

function audioStream(file) {
  const info = probe(file, ["-select_streams", "a:0", "-show_entries", "stream=codec_name,sample_rate,channels,duration"]);
  return info.streams && info.streams[0] ? info.streams[0] : null;
}
function meanVolume(file, [from, to]) {
  const r = run("ffmpeg", ["-nostats", "-i", file, "-map", "0:a:0", "-af", `atrim=start=${from}:end=${to},volumedetect`, "-f", "null", "-"],
    `measure ${path.basename(file)}`);
  const match = /mean_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(String(r.stderr));
  if (!match) throw new Error(`volumedetect gave no mean_volume for ${path.basename(file)} ${from}-${to}s`);
  return match[1] === "-inf" ? -Infinity : Number(match[1]);
}
function expectAudioFormat(id, label, stream, spec) {
  if (!stream) { fail(id, `${label}: no audio stream`); return false; }
  if (stream.codec_name !== spec.codec) fail(id, `${label}: codec ${stream.codec_name}, expected ${spec.codec}`);
  if (Number(stream.sample_rate) !== spec.sampleRate) fail(id, `${label}: sample rate ${stream.sample_rate}, expected ${spec.sampleRate}`);
  if (Number(stream.channels) !== spec.channels) fail(id, `${label}: channels ${stream.channels}, expected ${spec.channels}`);
  return true;
}

// ---- F-1 ----------------------------------------------------------------------------------------------
function runF1(fixtureDir, required) {
  const F = V.f1;
  const names = [...F.fixtures.map((f) => f.file), F.audioOnly];
  gate("F-1");
  if (!required && !names.some((name) => fs.existsSync(path.join(fixtureDir, name)))) {
    gate("F-1").status = "SKIP";
    gate("F-1").notes.push(`no fixtures in ${fixtureDir}; set DV_FIXTURE_DIR or DV_REQUIRE_F1=1`);
    return;
  }
  for (const spec of F.fixtures) {
    const file = path.join(fixtureDir, spec.file);
    if (!fs.existsSync(file)) { fail("F-1", `fixture missing: ${spec.file}`); continue; }
    try {
      const video = probe(file, ["-select_streams", "v:0", "-show_entries", "stream=width,height"]).streams[0];
      if (video.width !== spec.storedWidth || video.height !== spec.storedHeight) {
        fail("F-1", `${spec.file}: stored ${video.width}x${video.height}, expected ${spec.storedWidth}x${spec.storedHeight}`);
      }
      const audio = audioStream(file);
      if (spec.audio) expectAudioFormat("F-1", spec.file, audio, V.referenceAudio);
      else if (audio) fail("F-1", `${spec.file}: must have no audio stream`);

      const frames = scan(file);
      if (frames.length !== spec.frames) fail("F-1", `${spec.file}: ${frames.length} frames, expected ${spec.frames}`);
      let checked = 0;
      let worst = 0;
      for (const frame of frames) {
        const n = frame.index * spec.sourceStep;
        const probed = F.probeFrames.includes(n);
        if (!probed && !spec.everyFrame) continue;
        checked++;
        if (!(Math.abs(frame.t - n / 30) <= F.ptsTol)) fail("F-1", `${spec.file} frame ${frame.index}: at ${frame.t}s, expected ${(n / 30).toFixed(6)}s`);
        if (frame.barX === null) fail("F-1", `${spec.file} frame ${frame.index}: no bar`);
        else {
          const error = Math.abs(frame.barX - X(n));
          worst = Math.max(worst, error);
          if (!(error <= F.barTol)) fail("F-1", `${spec.file} frame ${frame.index}: barX ${frame.barX.toFixed(3)}, expected X(${n}) = ${X(n)} +/- ${F.barTol}`);
        }
        if (probed) {
          const rgb = patchOfFrame(file, frame.index, F.redAt[0], F.redAt[1]);
          if (classify(rgb) !== "R") fail("F-1", `${spec.file} frame ${frame.index} (${F.redAt}): expected R, got ${show(rgb)}`);
        }
      }
      if (!checked) fail("F-1", `${spec.file}: no frame was checked`);
      measured("F-1", `${spec.file}: ${frames.length} frames, ${checked} checked, worst bar error ${worst.toFixed(3)} px`);
    } catch (e) { fail("F-1", `${spec.file}: ${e.message}`); }
  }

  const O = F.openGop;
  const openGop = path.join(fixtureDir, O.file);
  if (fs.existsSync(openGop)) {
    try {
      const frame = scan(openGop)[O.frame];
      if (!frame) throw new Error(`no frame ${O.frame}`);
      if (!(Math.abs(frame.pts - O.pts) <= F.ptsTol)) fail("F-1", `${O.file} frame ${O.frame}: PTS ${frame.pts}, expected ${O.pts}`);
      if (frame.barX === null || !(Math.abs(frame.barX - O.barX) <= F.barTol)) fail("F-1", `${O.file} frame ${O.frame}: barX ${frame.barX}, expected ${O.barX} +/- ${F.barTol}`);
      // Packets come in decode order.
      const packets = probe(openGop, ["-select_streams", "v:0", "-show_entries", "packet=pts_time,flags"]).packets;
      const at = packets.findIndex((p) => Math.abs(Number(p.pts_time) - O.pts) <= F.ptsTol);
      if (at < 0) throw new Error(`no packet with PTS ${O.pts}`);
      let sync = at - 1;
      while (sync >= 0 && !String(packets[sync].flags).includes("K")) sync--;
      if (sync < 0 || !(Number(packets[sync].pts_time) > Number(packets[at].pts_time))) {
        fail("F-1", `${O.file}: frame ${O.frame} does not follow, in decode order, a sync sample with a later PTS`);
      } else {
        measured("F-1", `${O.file}: frame ${O.frame} follows the sync sample at ${packets[sync].pts_time}s in decode order`);
      }
    } catch (e) { fail("F-1", `${O.file}: ${e.message}`); }
  }

  const audioOnly = path.join(fixtureDir, F.audioOnly);
  if (!fs.existsSync(audioOnly)) fail("F-1", `fixture missing: ${F.audioOnly}`);
  else {
    try {
      if (!audioStream(audioOnly)) fail("F-1", `${F.audioOnly}: no audio stream`);
      const video = probe(audioOnly, ["-select_streams", "v", "-show_entries", "stream=index"]).streams || [];
      if (video.length) fail("F-1", `${F.audioOnly}: must have no video stream`);
    } catch (e) { fail("F-1", `${F.audioOnly}: ${e.message}`); }
  }
}

// ---- per-case checks ----------------------------------------------------------------------------------
const byName = new Map(V.cases.map((c) => [c.name, c]));
const outPath = (name) => path.join(dir, `out_${name}.mp4`);
function reference(name) {
  if (!byName.has(name)) throw new Error(`reference case ${name} is not in the vectors file`);
  if (!fs.existsSync(outPath(name))) throw new Error(`reference output out_${name}.mp4 is missing`);
  return outPath(name);
}

function runCheck(id, name, file, check) {
  const bad = (message) => fail(id, `${name} ${check.type}: ${message}`);
  switch (check.type) {
    case "playedN":
      for (const p of check.probes) {
        const x = barAt(file, p.t);
        const n = nOf(x);
        measured(id, `${name} n(${p.t}) = ${n} (barX ${x.toFixed(2)}), expected ${p.n} +/- ${check.tol}`);
        if (!(Math.abs(n - p.n) <= check.tol)) bad(`n(${p.t}) = ${n}, expected ${p.n} +/- ${check.tol}`);
      }
      break;
    case "held": {
      const tol = check.tol === undefined ? TOL.heldPx : check.tol;
      const readings = check.times.map((t) => ({ t, x: barAt(file, t) }));
      measured(id, `${name} held barX ${readings.map((r) => `${r.x.toFixed(2)}@${r.t}s`).join(" ")}`);
      const want = check.barX.reduce((best, x) => (Math.abs(x - readings[0].x) < Math.abs(best - readings[0].x) ? x : best));
      if (check.from !== undefined) {
        const tail = scan(file).filter((f) => f.t >= check.from - EPS && (check.until === undefined || f.t < check.until));
        if (!tail.length) bad(`no output frame from ${check.from}s`);
        for (const f of tail) {
          if (f.barX === null) bad(`frame ${f.index} @${f.t.toFixed(4)}s inside the hold has no bar`);
          else readings.push({ t: f.t, x: f.barX });
        }
      }
      const off = readings.filter((r) => !(Math.abs(r.x - want) <= tol));
      if (off.length) bad(`expected ${want} +/- ${tol}; ${off.length} of ${readings.length} readings differ, first ${off[0].x.toFixed(3)} @${off[0].t.toFixed(4)}s`);
      const xs = readings.map((r) => r.x);
      const spread = Math.max(...xs) - Math.min(...xs);
      if (!(spread <= TOL.stabilityPx)) bad(`held frames move by ${spread.toFixed(3)} px (limit ${TOL.stabilityPx})`);
      break;
    }
    case "monotonicHold": {
      const ns = scan(file).map((f) => {
        if (f.barX === null) throw new Error(`frame ${f.index} has no bar`);
        return nOf(f.barX);
      });
      const back = ns.findIndex((n, i) => i > 0 && n < ns[i - 1]);
      if (back > 0) bad(`n steps back from ${ns[back - 1]} to ${ns[back]} at output frame ${back}`);
      const max = Math.max(...ns);
      if (max > check.maxN) bad(`n reaches ${max}, limit ${check.maxN}`);
      const last = ns[ns.length - 1];
      if (last !== check.maxN) bad(`last frame shows n = ${last}, expected ${check.maxN}`);
      let start = ns.length - 1;
      while (start > 0 && ns[start - 1] === last) start--;
      measured(id, `${name} first constant output frame ${start}`);
      if (!check.firstConstant.includes(start)) bad(`first constant output frame is ${start}, expected one of ${check.firstConstant.join(", ")}`);
      break;
    }
    case "never": {
      const hit = scan(file).find((f) => f.barX !== null && Math.abs(f.barX - check.barX) <= check.tol);
      if (hit) bad(`frame ${hit.index} @${hit.t.toFixed(4)}s has its bar at ${hit.barX.toFixed(2)}, which must never appear`);
      break;
    }
    case "noBlank": {
      const blank = scan(file).filter((f) => f.barX === null);
      if (blank.length) bad(`${blank.length} frames without a bar, first ${blank[0].index}`);
      break;
    }
    case "blankBefore": {
      const early = scan(file).filter((f) => f.t < check.t - EPS);
      if (!early.length) bad(`no frame before ${check.t}s`);
      const hit = early.find((f) => f.barX !== null);
      if (hit) bad(`frame ${hit.index} @${hit.t.toFixed(4)}s already shows a bar`);
      break;
    }
    case "lastFrame": {
      const frames = scan(file);
      const last = frames[frames.length - 1];
      if (last.barX === null || !check.barX.some((x) => Math.abs(last.barX - x) <= TOL.heldPx)) {
        bad(`last frame barX ${last.barX}, expected one of ${check.barX.join(", ")} +/- ${TOL.heldPx}`);
      }
      break;
    }
    case "firstFrameVsRef": {
      const got = scan(file)[0].barX;
      const want = scan(reference(check.ref))[0].barX;
      if (got === null || want === null || !(Math.abs(got - want) <= check.tol)) bad(`first frame barX ${got} vs ${check.ref} ${want} (limit ${check.tol})`);
      break;
    }
    case "frameCountEquals": {
      const got = scan(file).length;
      const want = scan(reference(check.ref)).length;
      if (got !== want) bad(`${got} frames, ${check.ref} has ${want}`);
      break;
    }
    case "class":
    case "notClass":
      for (const t of check.times) {
        const rgb = patch(file, t, check.x, check.y);
        const matches = classify(rgb) === check.is;
        if (matches !== (check.type === "class")) bad(`@${t}s (${check.x},${check.y}): ${show(rgb)}, ${check.type === "class" ? "expected" : "must not be"} ${check.is}`);
      }
      break;
    case "color":
      for (const t of check.times) {
        const rgb = patch(file, t, check.x, check.y);
        if (!(maxDiff(rgb, check.rgb) <= check.tol)) bad(`@${t}s (${check.x},${check.y}): expected ${show(check.rgb)} +/- ${check.tol}, got ${show(rgb)}`);
      }
      break;
    case "colorPair": {
      const a = patch(file, check.a, check.x, check.y);
      const b = patch(file, check.b, check.x, check.y);
      if (!(maxDiff(a, b) <= check.tol)) bad(`(${check.x},${check.y}): ${show(a)} @${check.a}s vs ${show(b)} @${check.b}s (limit ${check.tol})`);
      break;
    }
    case "nDelta": {
      const delta = nOf(barAt(file, check.b)) - nOf(barAt(file, check.a));
      if (!(Math.abs(delta - check.delta) <= check.tol)) bad(`n(${check.b}) - n(${check.a}) = ${delta}, expected ${check.delta} +/- ${check.tol}`);
      break;
    }
    case "vsRef": {
      const ref = reference(check.ref);
      for (const t of check.times) {
        const got = barAt(file, t);
        const want = barAt(ref, t);
        if (!(Math.abs(got - want) <= check.barTol)) bad(`@${t}s barX ${got.toFixed(2)} vs ${check.ref} ${want.toFixed(2)} (limit ${check.barTol})`);
        for (const [x, y] of check.points) {
          const a = patch(file, t, x, y);
          const b = patch(ref, t, x, y);
          if (!(maxDiff(a, b) <= check.tol)) bad(`@${t}s (${x},${y}): ${show(a)} vs ${check.ref} ${show(b)} (limit ${check.tol})`);
        }
      }
      break;
    }
    default:
      throw new Error(`unknown check type ${check.type}`);
  }
}

function readLog(id, name) {
  const file = path.join(dir, `log_${name}.json`);
  if (!fs.existsSync(file)) { fail(id, `missing log_${name}.json`); return null; }
  let log;
  try { log = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fail(id, `log_${name}.json is not valid JSON`); return null; }
  if (log === null || typeof log !== "object" || Array.isArray(log)) {
    fail(id, `log_${name}.json must contain a JSON object`);
    return null;
  }
  return log;
}

function runCase(c) {
  const id = c.id;
  const name = c.name;
  gate(id);
  try {
    const log = readLog(id, name);
    if (c.expectError) {
      if (!log) return;
      const code = log.error ? log.error.code : undefined;
      if (code !== c.expectError.code) fail(id, `${name}: expected error ${c.expectError.code}, log has ${code === undefined ? "no error" : code}`);
      if (log.result) fail(id, `${name}: log has a result although the export must fail`);
      const leftovers = fs.readdirSync(dir).filter((f) => f === `out_${name}.mp4` || f.startsWith(`out_${name}.partial.`));
      if (leftovers.length) fail(id, `${name}: files left behind: ${leftovers.join(", ")}`);
      if (!Array.isArray(log.filesAfter) || log.filesAfter.length) fail(id, `${name}: log.filesAfter must be an empty array, got ${JSON.stringify(log.filesAfter)}`);
      if (c.expectError.nextExportOk && log.nextExportOk !== true) fail(id, `${name}: the next export did not succeed (nextExportOk = ${log.nextExportOk})`);
      return;
    }
    if (log && log.error) fail(id, `${name}: native error ${log.error.code}: ${log.error.message}`);
    const file = outPath(name);
    if (!fs.existsSync(file)) { fail(id, `missing out_${name}.mp4`); return; }
    for (const check of c.checks || []) {
      try { runCheck(id, name, file, check); } catch (e) { fail(id, `${name} ${check.type}: ${e.message}`); }
    }
    if (c.duration) {
      const d = Number(probe(file, ["-show_entries", "format=duration"]).format.duration);
      if (!(Math.abs(d - c.duration.sec) <= c.duration.tol)) fail(id, `${name}: duration ${d}s, expected ${c.duration.sec} +/- ${c.duration.tol}`);
    }
  } catch (e) {
    fail(id, `${name}: ${e.message}`);
  }
}

// ---- audio --------------------------------------------------------------------------------------------
// Part of RF-0: the reference itself has to be silent first and audible later, or RF-13 proves nothing.
function runReferenceAudio() {
  const A = V.referenceAudio;
  try {
    const file = reference(A.case);
    if (!expectAudioFormat("RF-0", A.case, audioStream(file), A)) return;
    const silence = meanVolume(file, A.silenceWindow);
    const tone = meanVolume(file, A.toneWindow);
    measured("RF-0", `audio mean ${silence} dB before the tone, ${tone} dB during it`);
    if (!(silence <= A.silenceMaxDb)) fail("RF-0", `reference audio: ${silence} dB over ${A.silenceWindow.join("-")}s, expected <= ${A.silenceMaxDb}`);
    if (!(tone > A.silenceMaxDb)) fail("RF-0", `reference audio: no tone over ${A.toneWindow.join("-")}s (${tone} dB)`);
  } catch (e) { fail("RF-0", `reference audio: ${e.message}`); }
}

function runAudio() {
  const A = V.audio;
  gate("RF-13");
  let tone = null;
  try { tone = meanVolume(reference(A.reference), A.toneWindow); } catch (e) { fail("RF-13", `reference ${A.reference}: ${e.message}`); }
  for (const name of A.cases) {
    try {
      const file = reference(name);
      const stream = audioStream(file);
      if (!expectAudioFormat("RF-13", name, stream, A)) continue;
      const duration = Number.isFinite(Number(stream.duration)) ? Number(stream.duration)
        : Number(probe(file, ["-show_entries", "format=duration"]).format.duration);
      if (!(Math.abs(duration - A.durationSec) <= A.durationTol)) fail("RF-13", `${name}: audio duration ${duration}s, expected ${A.durationSec} +/- ${A.durationTol}`);
      const silence = meanVolume(file, A.silenceWindow);
      if (!(silence <= A.silenceMaxDb)) fail("RF-13", `${name}: ${silence} dB over ${A.silenceWindow.join("-")}s, expected <= ${A.silenceMaxDb}`);
      if (tone !== null) {
        const mean = meanVolume(file, A.toneWindow);
        if (!(Math.abs(mean - tone) <= A.meanVolumeTolDb)) fail("RF-13", `${name}: ${mean} dB over ${A.toneWindow.join("-")}s vs ${A.reference} ${tone} dB (limit +/- ${A.meanVolumeTolDb})`);
      }
    } catch (e) { fail("RF-13", `${name}: ${e.message}`); }
  }
}

// ---- RF-16 / RF-17 ------------------------------------------------------------------------------------
function runTemporaries() {
  gate("RF-16");
  const { key, forbidden } = V.tempListing;
  const patterns = forbidden.map((source) => new RegExp(source));
  for (const c of V.cases) {
    const log = readLog("RF-16", c.name);
    if (!log) continue;
    if (!Array.isArray(log[key])) { fail("RF-16", `log_${c.name}.json has no "${key}" array`); continue; }
    const left = log[key].filter((entry) => patterns.some((p) => p.test(path.basename(String(entry)))));
    if (left.length) fail("RF-16", `${c.name}: temporaries left behind: ${left.join(", ")}`);
  }
}

function expectCapabilities(id, name, want) {
  const log = readLog(id, name);
  if (!log) return;
  const { capabilities } = log;
  const expected = JSON.stringify([...want].sort());
  if (!Array.isArray(capabilities) || !capabilities.every((feature) => typeof feature === "string") ||
      JSON.stringify([...capabilities].sort()) !== expected) {
    fail(id, `log_${name}.json: capabilities ${JSON.stringify(capabilities)}, expected an array of ${expected}`);
  }
}

function runCapabilities() {
  gate("RF-17");
  let want;
  try {
    want = JSON.parse(fs.readFileSync(capabilityVectorsPath, "utf8")).capabilities;
    const expected = ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
    if (!Array.isArray(want) || want.length !== expected.length || JSON.stringify([...want].sort()) !== JSON.stringify(expected)) {
      throw new Error(`capabilities is not the eleven-name array ${JSON.stringify(expected)}`);
    }
  } catch (e) {
    fail("RF-17", `freeze-v2.json: ${e.message}`);
    return;
  }
  for (const c of V.cases) expectCapabilities("RF-17", c.name, want);
}

// ---- main ---------------------------------------------------------------------------------------------
if (mode === "f1") {
  runF1(dir, true);
} else if (mode === "rf0") {
  const ref = byName.get(V.referenceAudio.case);
  runCase(ref);
  runReferenceAudio();
  expectCapabilities("RF-0", ref.name, V.preflightCapabilities);
} else {
  runF1(process.env.DV_FIXTURE_DIR || dir, process.env.DV_REQUIRE_F1 === "1");
  for (const c of V.cases) runCase(c);
  runReferenceAudio();
  runAudio();
  runTemporaries();
  runCapabilities();
}

const rank = (id) => (id === "F-1" ? -1 : parseInt(id.slice(3), 10) + (/[a-z]$/.test(id) ? (id.charCodeAt(id.length - 1) - 96) / 10 : 0));
let failed = 0;
for (const id of [...results.keys()].sort((a, b) => rank(a) - rank(b))) {
  const r = results.get(id);
  console.log(`${id} ${r.status}`);
  for (const note of r.notes) console.error(`  ${id}: ${note}`);
  if (r.status === "FAIL") failed++;
}
if (mode === "all") for (const note of V.notDeviceGated) console.error(`  not checked here: ${note}`);
process.exit(failed === 0 ? 0 : 1);
NODE
