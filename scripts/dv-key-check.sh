#!/usr/bin/env bash
# Checks the device cases of the opacity-keyframe SPEC (.omc/plans/keyframe-opacity-preview-spec.md, sections 10.4 and
# 11) against the files a dv-export run with set=key left in <dir>:  out_<name>.mp4, frame_<name>_<k>.png and
# log_<name>.json  for the cases in modules/native-export/test-vectors/key-v2-dv.json (see its logContract).
#
#   scripts/dv-key-check.sh <dir> [vectors.json]
#
# Prints one line per gate:  F-0 | KD-0 .. KD-6d | KD-AUDIO | KD-LOG | KF-1 .. KF-12   PASS|FAIL|SKIP|NOT-RUN
# Reasons go to stderr. Expected values are computed here from the SPEC formula, never taken from the app's logs.
# Exit status: 0 everything ran and passed, 1 any gate failed, 2 usage / missing tools,
#              3 nothing failed but the frame cases were not run (not a full pass).
#
# Environment:
#   DV_FIXTURE_DIR       where white.mp4, quad.mp4, quad_short.mp4 are (default <dir>)
#   DV_REQUIRE_F0=1      a missing fixture set fails F-0 instead of SKIP
#   DV_SKIP_FRAMES=1     MP4 cases only; KF-n print NOT-RUN (Android before AND-SPIKE-KO passes, SPEC 8)
#   DV_LATENCY_P50_MS, DV_LATENCY_P95_MS   judge KF-12 against these limits (otherwise report only)
#
# Needs: node (builtin modules only), ffmpeg, ffprobe. Paths are passed as arguments and never through a shell.
set -u

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <dir> [vectors.json]" >&2
  exit 2
fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/key-v2-dv.json}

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
const HI = V.thresholds.high;
const LO = V.thresholds.low;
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

// ---- interpolation (SPEC 3.3) -------------------------------------------------------------------------------
function eased(name, u) {
  if (name === "linear") return u;
  if (name === "ease-in") return u * u;
  if (name === "ease-out") return u * (2 - u);
  if (name === "ease-in-out") return u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u;
  throw new Error(`unknown ease ${name}`);
}
function opacityAt(keys, t) {
  if (keys.length === 0) return 1;
  if (t <= keys[0].t) return keys[0].v;
  if (t >= keys[keys.length - 1].t) return keys[keys.length - 1].v;
  let i = 0;
  while (!(keys[i].t <= t && t < keys[i + 1].t)) i++;
  const u = (t - keys[i].t) / (keys[i + 1].t - keys[i].t);
  return keys[i].v + (keys[i + 1].v - keys[i].v) * eased(keys[i + 1].ease, u);
}
function checkNominal(id, keys, t, listed) {
  const computed = opacityAt(keys, t);
  if (!(Math.abs(computed - listed) <= 1e-4)) fail(id, `vector defect: alpha at ${t}s is ${computed}, the vectors say ${listed}`);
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
/** The video frame whose PTS is nearest to T; it must be within 1/60 + 0.001 s (SPEC 11). */
function mp4At(file, T) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const list = ptsList(file);
  let n = 0;
  for (let i = 1; i < list.length; i++) if (Math.abs(list[i] - T) < Math.abs(list[n] - T)) n = i;
  const pts = list[n];
  if (!(Math.abs(pts - T) <= V.ptsToleranceSec)) throw new Error(`${path.basename(file)}: no frame near ${T}s (closest PTS ${pts})`);
  const key = `${file}#${n}`;
  if (!frameCache.has(key)) {
    // BT.709 limited-range source -> full-range rgb24. ffmpeg autorotates by default.
    const r = run("ffmpeg", ["-v", "error", "-i", file,
      "-vf", `select=eq(n\\,${n}),scale=in_color_matrix=bt709:in_range=tv,format=rgb24`,
      "-frames:v", "1", "-f", "rawvideo", "-"]);
    if (r.stdout.length !== W * H * 3) throw new Error(`${path.basename(file)} frame ${n}: ${r.stdout.length} bytes, expected ${W}x${H} rgb24`);
    frameCache.set(key, r.stdout);
  }
  return { buf: frameCache.get(key), width: W, pts, label: `${path.basename(file)} @${pts.toFixed(4)}s` };
}

function png(file, width, height) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const key = `png:${file}`;
  if (!frameCache.has(key)) {
    const stream = (ffprobeJson(file, ["-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height"]).streams || [])[0];
    if (!stream || stream.codec_name !== "png") throw new Error(`${path.basename(file)} is not a PNG`);
    const r = run("ffmpeg", ["-v", "error", "-i", file, "-vf", "format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"]);
    frameCache.set(key, { buf: r.stdout, width: stream.width, height: stream.height });
  }
  const image = frameCache.get(key);
  if (image.width !== width || image.height !== height) throw new Error(`${path.basename(file)} is ${image.width}x${image.height}, expected ${width}x${height}`);
  return { buf: image.buf, width: image.width, label: path.basename(file) };
}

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
function expectNear(id, got, want, tol, label, point) {
  const d = maxDiff(got, want);
  if (!(d <= tol)) fail(id, `${label} (${point.join(",")}): expected ${show(want)} +/-${tol}, got ${show(got)} (off by ${d.toFixed(1)})`);
}

// cells: "all", "K@<layout>" or "nonK@<layout>"
function cells(spec) {
  let layout = null;
  let wantK = null;
  if (spec !== "all") {
    const m = /^(K|nonK)@(L\d)$/.exec(spec);
    if (!m) throw new Error(`unknown cells spec ${spec}`);
    wantK = m[1] === "K";
    layout = V.layouts[m[2]];
  }
  const out = [];
  V.rows.forEach((y, ri) => V.columns.forEach((x, ci) => {
    if (layout && (layout[ri][ci] === "K") !== wantK) return;
    out.push([x, y]);
  }));
  return out;
}

// ---- export cases -----------------------------------------------------------------------------------------------
const byName = new Map(V.cases.map((c) => [c.name, c]));
const outFile = (name) => path.join(dir, `out_${name}.mp4`);

function runCheck(id, file, check) {
  switch (check.type) {
    case "patchColor": {
      for (const k of check.frames) {
        const image = mp4At(file, k / FPS);
        for (const p of V.whiteProbes) expectNear(id, px(image, p), check.rgb, TOL[check.tol], `frame ${k} ${image.label}`, p);
      }
      break;
    }
    case "alpha": {
      const zero = check.zero.frame === undefined ? null : mp4At(file, check.zero.frame / FPS);
      const one = mp4At(file, check.one.frame / FPS);
      const K = V.whiteProbes.map((p) => (zero ? px(zero, p) : check.zero.rgb));
      const Wp = V.whiteProbes.map((p) => px(one, p));
      V.whiteProbes.forEach((p, i) => {
        expectNear(id, K[i], check.background, TOL.bg, "background level K", p);
        expectNear(id, Wp[i], check.material, TOL.abs, "full level W", p);
      });
      for (const s of check.samples) {
        checkNominal(id, check.keys, s.frame / FPS, s.alpha);
        const image = mp4At(file, s.frame / FPS);
        const a = opacityAt(check.keys, image.pts);
        V.whiteProbes.forEach((p, i) => {
          const want = K[i].map((k, c) => k + (Wp[i][c] - k) * a);
          expectNear(id, px(image, p), want, TOL[check.tol], `frame ${s.frame} alpha ${a.toFixed(5)}`, p);
        });
      }
      break;
    }
    case "scaled": {
      for (const s of check.samples) {
        checkNominal(id, check.keys, s.t, s.alpha);
        const image = mp4At(file, s.t);
        const ref = mp4At(outFile(check.ref), image.pts);
        const a = opacityAt(check.keys, image.pts);
        for (const p of cells(check.cells)) {
          const want = px(ref, p).map((v, c) => check.background[c] + (v - check.background[c]) * a);
          expectNear(id, px(image, p), want, TOL[s.tol], `${image.label} alpha ${a.toFixed(5)} of ${check.ref}`, p);
        }
      }
      break;
    }
    case "gridColor": {
      const image = mp4At(file, check.t);
      for (const p of cells(check.cells)) expectNear(id, px(image, p), check.rgb, TOL[check.tol], `${check.cells} ${image.label}`, p);
      break;
    }
    case "relPoints": {
      for (const t of check.times) {
        const image = mp4At(file, t);
        const ref = mp4At(outFile(check.ref), t);
        for (const p of V.textPoints) expectNear(id, px(image, p), px(ref, p), TOL[check.tol], `text point @${t}s vs ${check.ref}`, p);
      }
      break;
    }
    case "layout": {
      const rows = V.layouts[check.layout];
      const map = check.map ? V.maps[check.map] : null;
      const image = mp4At(file, check.t);
      V.rows.forEach((y, ri) => V.columns.forEach((x, ci) => {
        const cls = rows[ri][ci];
        const rgb = px(image, [x, y]);
        if (cls === "K") expectNear(id, rgb, V.backgrounds[check.bg], TOL.abs, `${check.layout} background @${check.t}s`, [x, y]);
        else if (map) expectNear(id, rgb, map[cls], TOL.abs, `${check.layout} ${cls} through ${check.map} @${check.t}s`, [x, y]);
        else if (classify(rgb) !== cls) fail(id, `${check.layout} @${check.t}s (${x},${y}): expected ${cls}, got ${classify(rgb)} ${show(rgb)}`);
      }));
      break;
    }
    default:
      throw new Error(`unknown check type ${check.type}`);
  }
}

function runChecks(id, file, checks) {
  for (const check of checks || []) {
    try { runCheck(id, file, check); } catch (e) { fail(id, `${check.type}: ${e.message}`); }
  }
}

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

function formatDuration(file) {
  return Number(ffprobeJson(file, ["-show_entries", "format=duration"]).format.duration);
}

const canonicalKeys = (keys) => (Array.isArray(keys)
  ? JSON.stringify(keys.map((k) => Object.keys(k).sort().map((name) => [name, k[name]])))
  : String(keys));

function runCase(c) {
  const id = c.id;
  gate(id);
  try {
    const log = readLog(id, c.name);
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
    const file = outFile(c.name);
    if (!fs.existsSync(file)) { fail(id, `missing ${path.basename(file)}`); return; }
    if (c.logPlanKeyframes) {
      const got = log && log.plan && log.plan.videoLayers && log.plan.videoLayers[0].segments[0].keyframes;
      if (canonicalKeys(got) !== canonicalKeys(c.logPlanKeyframes)) fail(id, `logged plan keyframes ${JSON.stringify(got)}, expected ${JSON.stringify(c.logPlanKeyframes)}`);
    }
    runChecks(id, file, c.checks);
    if (c.duration) {
      const d = formatDuration(file);
      if (!(Math.abs(d - c.duration.sec) <= c.duration.tol)) fail(id, `duration ${d}s, expected ${c.duration.sec} +/- ${c.duration.tol}`);
    }
  } catch (e) {
    fail(id, e.message);
  }
}

// ---- F-0 ----------------------------------------------------------------------------------------------------------
function runF0() {
  const fixtureDir = process.env.DV_FIXTURE_DIR || dir;
  const all = [V.f0.white, ...V.f0.quads];
  gate("F-0");
  if (!all.some((f) => fs.existsSync(path.join(fixtureDir, f)))) {
    if (process.env.DV_REQUIRE_F0 === "1") fail("F-0", `no fixtures in ${fixtureDir} and DV_REQUIRE_F0=1`);
    else {
      results.get("F-0").status = "SKIP";
      note("F-0", `no fixtures (${all.join(", ")}) in ${fixtureDir}; set DV_FIXTURE_DIR or DV_REQUIRE_F0=1`);
    }
    return;
  }
  for (const name of all) {
    const file = path.join(fixtureDir, name);
    if (!fs.existsSync(file)) { fail("F-0", `fixture missing: ${name}`); continue; }
    try {
      const image = mp4At(file, V.f0.t);
      if (name !== V.f0.white) {
        for (const p of V.f0.quadProbes) {
          const rgb = px(image, [p.x, p.y]);
          if (classify(rgb) !== p.c) fail("F-0", `${name} (${p.x},${p.y}): expected ${p.c}, got ${classify(rgb)} ${show(rgb)}`);
        }
        continue;
      }
      for (const p of V.whiteProbes) expectNear("F-0", px(image, p), V.white, TOL.abs, name, p);
      const streams = ffprobeJson(file, ["-count_frames", "-show_entries",
        "stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,color_range,color_space,color_transfer,color_primaries,has_b_frames,nb_read_frames,sample_rate,channels"]).streams || [];
      const video = streams.find((s) => s.codec_type === "video") || {};
      const audio = streams.find((s) => s.codec_type === "audio") || {};
      const want = {
        codec_name: "h264", width: W, height: H, r_frame_rate: "30/1", pix_fmt: "yuv420p", color_range: "tv",
        color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709", has_b_frames: 0, nb_read_frames: "60",
      };
      for (const [key, value] of Object.entries(want)) {
        if (video[key] !== value) fail("F-0", `${name}: ${key} is ${video[key]}, expected ${value}`);
      }
      if (audio.codec_name !== "aac" || Number(audio.sample_rate) !== 48000 || audio.channels !== 2) {
        fail("F-0", `${name}: audio must be aac 48000 Hz stereo, got ${audio.codec_name} ${audio.sample_rate} ${audio.channels}`);
      }
      if (!(Math.abs(ptsList(file)[0]) <= 1e-6)) fail("F-0", `${name}: first PTS is ${ptsList(file)[0]}, expected 0`);
    } catch (e) { fail("F-0", `${name}: ${e.message}`); }
  }
}

// ---- audio -----------------------------------------------------------------------------------------------------------
function audioStream(file) {
  const info = ffprobeJson(file, ["-select_streams", "a:0", "-show_entries", "stream=codec_name,sample_rate,channels,duration"]);
  return info.streams && info.streams[0] ? info.streams[0] : null;
}
function meanVolume(file) {
  const r = spawnSync("ffmpeg", ["-nostats", "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"], { maxBuffer: 8 * 1024 * 1024 });
  const match = /mean_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(String(r.stderr));
  if (!match) throw new Error(`volumedetect gave no mean_volume for ${path.basename(file)}`);
  return match[1] === "-inf" ? -Infinity : Number(match[1]);
}
function runAudio() {
  const A = V.audio;
  const id = "KD-AUDIO";
  gate(id);
  for (const pair of A.pairs) {
    try {
      const file = outFile(pair.name);
      const refFile = outFile(pair.reference);
      if (!fs.existsSync(file) || !fs.existsSync(refFile)) { fail(id, `${pair.name}: output or reference ${pair.reference} is missing`); continue; }
      const stream = audioStream(file);
      const ref = audioStream(refFile);
      if (!ref && !stream && !pair.requireStream) continue;
      if (!ref || !stream) { fail(id, `${pair.name}: audio stream ${stream ? "present" : "absent"}, reference ${pair.reference} ${ref ? "present" : "absent"}`); continue; }
      if (stream.codec_name !== A.codec) fail(id, `${pair.name}: codec ${stream.codec_name}, expected ${A.codec}`);
      if (Number(stream.sample_rate) !== A.sampleRate) fail(id, `${pair.name}: sample rate ${stream.sample_rate}, expected ${A.sampleRate}`);
      if (Number(stream.channels) !== A.channels) fail(id, `${pair.name}: channels ${stream.channels}, expected ${A.channels}`);
      const seconds = (s, f) => (Number.isFinite(Number(s.duration)) ? Number(s.duration) : formatDuration(f));
      const duration = seconds(stream, file);
      const wantDuration = pair.durationSec === undefined ? seconds(ref, refFile) : pair.durationSec;
      if (!(Math.abs(duration - wantDuration) <= A.durationTol)) fail(id, `${pair.name}: audio duration ${duration}s, expected ${wantDuration} +/- ${A.durationTol}`);
      const mean = meanVolume(file);
      const refMean = meanVolume(refFile);
      if (mean !== refMean && !(Math.abs(mean - refMean) <= A.meanVolumeTolDb)) fail(id, `${pair.name}: mean volume ${mean} dB vs ${pair.reference} ${refMean} dB`);
    } catch (e) { fail(id, `${pair.name}: ${e.message}`); }
  }
}

// ---- capabilities and renderFrameVersion in every log -------------------------------------------------------------
function runLogs() {
  const id = "KD-LOG";
  gate(id);
  const want = JSON.stringify(["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"]);
  if (!Array.isArray(V.capabilities) || !V.capabilities.every((feature) => typeof feature === "string") ||
      JSON.stringify([...V.capabilities].sort()) !== want) {
    fail(id, `vectors capabilities must be an array of ${want}`);
    return;
  }
  const names = [...V.cases.map((c) => c.name), ...(skipFrames ? [] : V.frameCases.map((c) => c.name))];
  for (const name of names) {
    const log = readLog(id, name);
    if (!log) continue;
    const { capabilities } = log;
    if (!Array.isArray(capabilities) || !capabilities.every((feature) => typeof feature === "string") ||
        JSON.stringify([...capabilities].sort()) !== want) {
      fail(id, `log_${name}.json: capabilities ${JSON.stringify(capabilities)}, expected an array of ${want}`);
    }
    if (!skipFrames && log.renderFrameVersion !== V.renderFrameVersion) {
      fail(id, `log_${name}.json: renderFrameVersion ${JSON.stringify(log.renderFrameVersion)}, expected ${V.renderFrameVersion}`);
    }
  }
}

// ---- frame API cases ----------------------------------------------------------------------------------------------
const frameByName = new Map(V.frameCases.map((c) => [c.name, c]));
const framePng = (name, k) => `frame_${name}_${k}.png`;
const inRun = (relative) => path.join(dir, relative);

function attemptOf(id, log, label) {
  const found = log && Array.isArray(log.attempts) ? log.attempts.find((a) => a.label === label) : undefined;
  if (!found) fail(id, `log has no attempt "${label}"`);
  return found;
}
/** A successful renderFrame: result echoes the request and the PNG on disk has the right size. */
function expectOk(id, attempt, frameIndex, output, [width, height]) {
  if (attempt.error) { fail(id, `${attempt.label}: error ${attempt.error.code}: ${attempt.error.message}`); return null; }
  const r = attempt.result;
  if (!r) { fail(id, `${attempt.label}: no result`); return null; }
  if (attempt.frameIndex !== frameIndex) fail(id, `${attempt.label}: requested frame ${attempt.frameIndex}, expected ${frameIndex}`);
  if (r.frameIndex !== frameIndex) fail(id, `${attempt.label}: result frameIndex ${r.frameIndex}, expected ${frameIndex}`);
  if (r.width !== width || r.height !== height) fail(id, `${attempt.label}: result size ${r.width}x${r.height}, expected ${width}x${height}`);
  if (!String(r.uri).startsWith("file://") || !decodeURIComponent(String(r.uri)).endsWith(`/${output}`)) fail(id, `${attempt.label}: result uri ${r.uri} is not the requested ${output}`);
  try { return png(inRun(output), width, height); } catch (e) { fail(id, `${attempt.label}: ${e.message}`); return null; }
}
/** A failed renderFrame leaves no file. */
function expectFailed(id, attempt, code, output, mayExist = false) {
  const got = attempt.error ? attempt.error.code : undefined;
  if (got !== code) fail(id, `${attempt.label}: expected ${code}, got ${got === undefined ? "no error" : got}`);
  if (attempt.result) fail(id, `${attempt.label}: has a result although it must fail`);
  if (!mayExist) {
    if (attempt.fileExists !== false) fail(id, `${attempt.label}: fileExists must be false`);
    if (fs.existsSync(inRun(output))) fail(id, `${attempt.label}: ${output} was left behind`);
  }
}
/** Either the stated error with no file, or a completed success. */
function expectErrorOrOk(id, attempt, code, spec, size) {
  if (attempt.error) expectFailed(id, attempt, code, spec.output);
  else expectOk(id, attempt, spec.frameIndex, spec.output, size);
}
const SIZE = [W, H];

function successFrame(id, log, name, k, size, label = String(k)) {
  const attempt = attemptOf(id, log, label);
  return attempt ? expectOk(id, attempt, k, framePng(name, k), size) : null;
}

const frameRunners = {
  frame_fade(id, c, log) {
    const source = byName.get(c.planCase);
    const keys = source.checks.find((check) => check.type === "alpha").keys;
    const images = new Map(c.frames.map((k) => [k, successFrame(id, log, c.name, k, c.size)]));
    const zero = images.get(c.zeroFrame);
    const one = images.get(c.oneFrame);
    if (!zero || !one) return;
    const K = px(zero, V.centerProbe);
    const Wp = px(one, V.centerProbe);
    expectNear(id, K, V.backgrounds.BLACK, TOL.bg, "background level K", V.centerProbe);
    expectNear(id, Wp, V.white, TOL.abs, "full level W", V.centerProbe);
    for (const s of c.samples) {
      const image = images.get(s.frame);
      if (!image) continue;
      if (!s.background) checkNominal(id, keys, s.frame / FPS, s.alpha);
      const a = s.background ? 0 : opacityAt(keys, s.frame / FPS);
      const want = K.map((k, i) => k + (Wp[i] - k) * a);
      expectNear(id, px(image, V.centerProbe), want, TOL[c.tol], `frame ${s.frame} alpha ${a.toFixed(5)}`, V.centerProbe);
    }
  },

  frame_parity(id, c, log) {
    for (const target of c.targets) {
      const probes = target.probes === "white" ? V.whiteProbes
        : target.probes === "grid" ? cells("all") : [...cells("all"), ...V.textPoints];
      for (const k of target.frames) {
        try {
          const image = successFrame(id, log, target.planCase, k, SIZE, `${target.planCase}:${k}`);
          if (!image) continue;
          const video = mp4At(outFile(target.planCase), k / FPS);
          const tol = target.holdFromFrame !== undefined && k >= target.holdFromFrame ? TOL.hold : TOL.parity;
          for (const p of probes) expectNear(id, px(image, p), px(video, p), tol, `${image.label} vs MP4`, p);
        } catch (e) { fail(id, `${target.planCase} frame ${k}: ${e.message}`); }
      }
    }
  },

  frame_gap_text(id, c, log) {
    for (const k of c.frames) {
      const image = successFrame(id, log, c.name, k, SIZE);
      if (!image) continue;
      const video = mp4At(outFile(c.planCase), k / FPS);
      if (k === c.gapFrame) {
        for (const p of cells("all")) expectNear(id, px(image, p), V.backgrounds.BG, TOL.bg, `gap frame ${k} background`, p);
        for (const p of V.textPoints) {
          const rgb = px(image, p);
          if (classify(rgb) !== V.textClass) fail(id, `gap frame ${k}: no text at (${p.join(",")}), got ${show(rgb)}`);
        }
      }
      for (const p of [...cells("all"), ...V.textPoints]) expectNear(id, px(image, p), px(video, p), TOL.parity, `${image.label} vs MP4`, p);
    }
  },

  frame_range(id, c, log) {
    for (const spec of c.attempts) {
      const attempt = attemptOf(id, log, spec.label);
      if (!attempt) continue;
      if (attempt.frameIndex !== spec.frameIndex) fail(id, `${spec.label}: requested frame ${attempt.frameIndex}, expected ${spec.frameIndex}`);
      expectFailed(id, attempt, c.expectError, spec.output);
    }
  },

  frame_output(id, c, log) {
    for (const spec of c.attempts) {
      const attempt = attemptOf(id, log, spec.label);
      if (!attempt) continue;
      const existing = spec.label === "existing_file";
      expectFailed(id, attempt, c.expectError, spec.output, existing);
      if (existing) {
        const file = inRun(spec.output);
        if (!fs.existsSync(file)) fail(id, "the existing file was removed");
        else if (fs.readFileSync(file, "utf8") !== c.existingContent) fail(id, "the existing file was changed");
      }
    }
  },

  frame_busy(id, c, log) {
    const [first, second] = c.attempts;
    const a = attemptOf(id, log, first.label);
    const b = attemptOf(id, log, second.label);
    if (a) expectOk(id, a, first.frameIndex, first.output, SIZE);
    if (b) expectFailed(id, b, "E_BUSY", second.output);
  },

  frame_during_export(id, c, log) {
    const spec = c.attempts[0];
    const attempt = attemptOf(id, log, spec.label);
    if (attempt) expectFailed(id, attempt, "E_BUSY", spec.output);
    if (!(log.progressAtRequest >= c.minProgress && log.progressAtRequest < 1)) fail(id, `progressAtRequest ${log.progressAtRequest} must be in [${c.minProgress}, 1)`);
    if (!log.export || !log.export.result || log.export.error) fail(id, `the export must succeed: ${JSON.stringify(log.export)}`);
    runChecks(id, inRun(c.exportOutput), byName.get(c.planCase).checks);
  },

  frame_cancelled_by_export(id, c, log) {
    const spec = c.attempts[0];
    if (!log.export || !log.export.result || log.export.error) fail(id, `the export must succeed (never E_BUSY): ${JSON.stringify(log.export)}`);
    if (!fs.existsSync(inRun(c.exportOutput))) fail(id, `missing ${c.exportOutput}`);
    const attempt = attemptOf(id, log, spec.label);
    if (attempt) expectErrorOrOk(id, attempt, "E_CANCELLED", spec, SIZE);
  },

  frame_cancel(id, c, log) {
    for (const pair of c.pairs) {
      const cancelled = attemptOf(id, log, pair.cancel.label);
      if (cancelled) {
        expectErrorOrOk(id, cancelled, "E_CANCELLED", pair.cancel, SIZE);
        const ms = cancelled.cancelToSettleMs;
        if (!(typeof ms === "number" && ms <= c.maxCancelToSettleMs)) fail(id, `${pair.cancel.label}: cancelToSettleMs ${ms}, limit ${c.maxCancelToSettleMs}`);
      }
      const next = attemptOf(id, log, pair.next.label);
      if (next) expectOk(id, next, pair.next.frameIndex, pair.next.output, SIZE);
    }
  },

  frame_cleanup(id, c, log) {
    // Every PNG the suite asks for; anything else in the run directory is a leftover.
    const requested = new Set();
    for (const other of V.frameCases) {
      for (const spec of other.attempts || []) requested.add(spec.output);
      for (const pair of other.pairs || []) { requested.add(pair.cancel.output); requested.add(pair.next.output); }
      for (const k of other.frames || []) requested.add(framePng(other.name, k));
      for (const target of other.targets || []) for (const k of target.frames) requested.add(framePng(target.planCase, k));
    }
    const patterns = c.forbiddenTempPatterns.map((p) => new RegExp(p));
    for (const after of c.after) {
      const snapshot = Array.isArray(log.snapshots) ? log.snapshots.find((s) => s.after === after) : undefined;
      if (!snapshot || !Array.isArray(snapshot.runDir) || !Array.isArray(snapshot.tempEntries)) {
        fail(id, `no complete snapshot after "${after}"`);
        continue;
      }
      const extra = snapshot.runDir.filter((f) => (f.endsWith(".png") && !requested.has(f)) || f.includes(".partial"));
      if (extra.length) fail(id, `after ${after}: unexpected files in the run directory: ${extra.join(", ")}`);
      const temp = snapshot.tempEntries.filter((f) => patterns.some((p) => p.test(f)));
      if (temp.length) fail(id, `after ${after}: native temporary files left: ${temp.join(", ")}`);
    }
    const partial = fs.readdirSync(dir).filter((f) => f.includes(".partial"));
    if (partial.length) fail(id, `partial files in the run directory: ${partial.join(", ")}`);
  },

  frame_background(id, c, log) {
    const [during, after] = c.attempts;
    const a = attemptOf(id, log, during.label);
    if (a) expectErrorOrOk(id, a, "E_INTERRUPTED", during, SIZE);
    const b = attemptOf(id, log, after.label);
    if (b) expectOk(id, b, after.frameIndex, after.output, SIZE);
  },

  frame_latency(id, c, log) {
    const times = [];
    for (const k of c.frames) {
      successFrame(id, log, c.name, k, c.size);
      const attempt = Array.isArray(log.attempts) ? log.attempts.find((a) => a.label === String(k)) : undefined;
      if (attempt && typeof attempt.elapsedMs === "number" && attempt.elapsedMs >= 0) times.push(attempt.elapsedMs);
      else fail(id, `frame ${k}: elapsedMs is not recorded`);
    }
    if (times.length === 0) return;
    times.sort((a, b) => a - b);
    const rank = (q) => times[Math.ceil(q * times.length) - 1];
    const p50 = rank(0.5);
    const p95 = rank(0.95);
    note(id, `latency over ${times.length} frames: p50 ${p50.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms, max ${times[times.length - 1].toFixed(0)} ms`);
    const limit50 = Number(process.env.DV_LATENCY_P50_MS || NaN);
    const limit95 = Number(process.env.DV_LATENCY_P95_MS || NaN);
    if (Number.isFinite(limit50) && Number.isFinite(limit95)) {
      if (p50 > limit50) fail(id, `p50 ${p50} ms exceeds ${limit50} ms`);
      if (p95 > limit95) fail(id, `p95 ${p95} ms exceeds ${limit95} ms`);
    } else {
      note(id, "latency limits (SPEC B-2) not given: reported, not judged");
    }
  },
};

function runFrameCase(c) {
  const id = c.id;
  gate(id);
  if (skipFrames) {
    results.get(id).status = "NOT-RUN";
    return;
  }
  try {
    const log = readLog(id, c.name);
    if (!log) return;
    const runner = frameRunners[c.name];
    if (!runner) { fail(id, `no checker for ${c.name}`); return; }
    runner(id, c, log);
  } catch (e) {
    fail(id, e.message);
  }
}

for (const c of V.frameCases) if (frameByName.get(c.name) !== c) fail(c.id, "duplicate frame case name");
runF0();
for (const c of V.cases) runCase(c);
runAudio();
runLogs();
for (const c of V.frameCases) runFrameCase(c);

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
