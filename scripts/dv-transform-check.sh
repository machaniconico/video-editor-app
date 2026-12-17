#!/usr/bin/env bash
# Checks SPEC §12 against the files left by dv-export?set=transform.
# Usage: scripts/dv-transform-check.sh <dir> [vectors.json]
# Prints PASS or FAIL for the eight MP4 gates, the eight PNG gates, and KT-DV-LOG.
# F-0 checks quad.mp4 in DV_FIXTURE_DIR (default: <dir>) and may SKIP if absent.
# Set DV_REQUIRE_F0=1 to require the fixture. Exit status: 0 pass, 1 fail, 2 usage.
# Needs node, ffmpeg, and ffprobe.
set -u

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <dir> [vectors.json]" >&2
  exit 2
fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/transform-v2-dv.json}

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
const { width: W, height: H } = V.frame;
const { high: HI, low: LO } = V.thresholds;
const capabilities = ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
const tempPatterns = V.forbiddenTempPatterns.map((pattern) => new RegExp(pattern));
let failed = false;

function gate(id, check) {
  try {
    const reason = check();
    console.log(`${id} ${reason ? "SKIP" : "PASS"}`);
    if (reason) console.error(`  ${id}: ${reason}`);
  } catch (error) {
    failed = true;
    console.log(`${id} FAIL`);
    console.error(`  ${id}: ${error.message}`);
  }
}

function run(tool, args) {
  const r = spawnSync(tool, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`${tool} failed: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  return r;
}
function ffprobeJson(file, args) {
  return JSON.parse(String(run("ffprobe", ["-v", "error", ...args, "-of", "json", file]).stdout));
}

function decode(file, filters) {
  const buf = run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0",
    "-vf", filters, "-frames:v", "1", "-f", "rawvideo", "-"]).stdout;
  if (buf.length !== W * H * 3) {
    throw new Error(`${path.basename(file)}: decoded ${buf.length} bytes, expected ${W * H * 3} (${W}x${H} rgb24)`);
  }
  return { buf, width: W };
}

function videoStream(file) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const { streams } = ffprobeJson(file, ["-select_streams", "v:0",
    "-show_entries", "stream=codec_name,width,height,avg_frame_rate"]);
  const stream = streams?.[0];
  if (stream?.width !== W || stream?.height !== H) {
    throw new Error(`${path.basename(file)}: expected ${W}x${H}, got ${stream?.width}x${stream?.height}`);
  }
  return stream;
}

function mp4At(file, t) {
  videoStream(file);
  const { frames } = ffprobeJson(file, ["-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp_time"]);
  const pts = (frames ?? []).map((frame) => Number(frame.best_effort_timestamp_time));
  if (!pts.length || pts.some((value) => !Number.isFinite(value))) {
    throw new Error(`${path.basename(file)}: no usable video frame timestamps`);
  }
  let n = 0;
  for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i] - t) < Math.abs(pts[n] - t)) n = i;
  if (Math.abs(pts[n] - t) > V.ptsToleranceSec) {
    throw new Error(`${path.basename(file)}: no frame near ${t}s (closest PTS ${pts[n]})`);
  }
  // BT.709 limited-range video -> full-range rgb24, as in dv-key-check.sh.
  return decode(file, `select=eq(n\\,${n}),scale=in_color_matrix=bt709:in_range=tv,format=rgb24`);
}

function png(file) {
  if (videoStream(file).codec_name !== "png") throw new Error(`${path.basename(file)} is not a PNG`);
  return decode(file, "format=rgb24");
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
  return "?";
}
const show = (rgb) => `rgb(${rgb.map((v) => Math.round(v)).join(",")})`;
const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
function checkProbes(image, probes, label) {
  const errors = [];
  for (const { x, y, c } of probes) {
    const rgb = px(image, [x, y]);
    const got = classify(rgb);
    if (got !== c) errors.push(`(${x},${y}) expected ${c}, got ${got} ${show(rgb)}`);
  }
  if (errors.length) throw new Error(`${label}: ${errors.join("; ")}`);
}

function checkText(image, { x, y, width, height, minBrightPixels }) {
  let bright = 0;
  for (let row = y; row < y + height; row++) {
    for (let col = x; col < x + width; col++) {
      const i = (row * image.width + col) * 3;
      if (image.buf[i] >= HI && image.buf[i + 1] >= HI && image.buf[i + 2] >= HI) bright++;
    }
  }
  if (bright < minBrightPixels) {
    throw new Error(`text region has ${bright} bright pixels, expected at least ${minBrightPixels}`);
  }
}

const logs = new Map();
function readLog(name) {
  const filename = `log_${name}.json`;
  const file = path.join(dir, filename);
  if (!fs.existsSync(file)) throw new Error(`missing ${filename}`);
  let log;
  try { log = JSON.parse(fs.readFileSync(file, "utf8")); } catch {
    throw new Error(`${filename} is not valid JSON`);
  }
  if (!log || typeof log !== "object" || Array.isArray(log)) throw new Error(`${filename} must contain a JSON object`);
  logs.set(name, log);
  return log;
}

function checkTemps(label, files) {
  if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) {
    throw new Error(`${label}: missing file listing`);
  }
  const leftovers = files.filter((file) => tempPatterns.some((pattern) => pattern.test(file)));
  if (leftovers.length) throw new Error(`${label}: leftover temporary files: ${leftovers.join(", ")}`);
}

function checkResult({ result, error }) {
  if (error) throw new Error(`native error ${error.code}: ${error.message}`);
  if (typeof result?.uri !== "string" || !result.uri) throw new Error("missing native result URI");
  return result;
}

gate("F-0", () => {
  const fixtureDir = process.env.DV_FIXTURE_DIR || dir;
  const fixture = path.join(fixtureDir, V.f0.fixtures[0]);
  if (!fs.existsSync(fixture)) {
    const reason = `no quad.mp4 in ${fixtureDir}`;
    if (process.env.DV_REQUIRE_F0 === "1") throw new Error(reason);
    return reason;
  }
  const { avg_frame_rate } = videoStream(fixture);
  const [num, den] = (avg_frame_rate ?? "").split("/").map(Number);
  if (num / den !== V.fps) throw new Error(`quad.mp4: expected ${V.fps} fps, got ${avg_frame_rate}`);
  checkProbes(mp4At(fixture, V.f0.t), V.f0.probes, "quad.mp4");
});

for (let i = 1; i <= 8; i++) {
  const id = `KT-DV-${String(i).padStart(2, "0")}`;
  gate(id, () => {
    const c = V.cases.find((entry) => entry.id === id);
    if (!c) throw new Error("missing export vector");
    const log = readLog(c.name);
    const result = checkResult(log);
    if (!Number.isFinite(result.durationSec) || result.durationSec <= 0) throw new Error("invalid native export duration");
    checkTemps(`log_${c.name}.json filesAfter`, log.filesAfter);
    const output = `out_${c.name}.mp4`;
    for (const { t, probes } of c.frames) {
      const image = mp4At(path.join(dir, output), t);
      checkProbes(image, probes, `${output} @${t}s`);
      if (c.textRegion) checkText(image, c.textRegion);
    }
  });
}

for (let i = 1; i <= 8; i++) {
  const suffix = String(i).padStart(2, "0");
  const id = `KT-DV-FRAME-${suffix}`;
  gate(id, () => {
    const c = V.frameCases.find((entry) => entry.id === id);
    const plan = V.cases.find((entry) => entry.id === `KT-DV-${suffix}`);
    const sample = plan?.frames.find(({ t }) => t === c?.frameIndex / V.fps);
    if (!c || c.planCase !== plan?.name || !sample) throw new Error("missing matching frame vector and export sample");
    const log = readLog(c.name);
    const attempt = log.attempts?.[0];
    if (log.attempts?.length !== 1 || !attempt || attempt.label !== String(c.frameIndex) ||
        attempt.frameIndex !== c.frameIndex || attempt.output !== c.output) {
      throw new Error(`expected a single frame ${c.frameIndex} attempt for ${c.output}`);
    }
    const result = checkResult(attempt);
    if (result.width !== W || result.height !== H || result.frameIndex !== c.frameIndex || attempt.fileExists !== true ||
        !Number.isFinite(attempt.elapsedMs) || attempt.elapsedMs < 0) {
      throw new Error(`invalid renderFrame result for ${c.output}`);
    }
    checkProbes(png(path.join(dir, c.output)), sample.probes, c.output);
  });
}

gate("KT-DV-LOG", () => {
  const want = JSON.stringify(capabilities);
  const matches = (features) => Array.isArray(features) && features.every((feature) => typeof feature === "string") &&
    JSON.stringify([...features].sort()) === want;
  if (!matches(V.capabilities) || V.renderFrameVersion !== 1) throw new Error("invalid vector capabilities or renderFrameVersion");
  if (logs.size !== 16) throw new Error(`expected 16 case logs, read ${logs.size}`);
  for (const [name, log] of logs) {
    if (!matches(log.capabilities)) {
      throw new Error(`log_${name}.json: capabilities ${JSON.stringify(log.capabilities)}, expected ${want}`);
    }
    if (log.renderFrameVersion !== V.renderFrameVersion) {
      throw new Error(`log_${name}.json: renderFrameVersion ${JSON.stringify(log.renderFrameVersion)}, expected ${V.renderFrameVersion}`);
    }
    checkTemps(`log_${name}.json tempAfter`, log.tempAfter);
  }
  checkTemps(dir, fs.readdirSync(dir));
});

process.exitCode = failed ? 1 : 0;
NODE
