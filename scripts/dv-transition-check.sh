#!/usr/bin/env bash
# Checks SPEC §12 against the files left by dv-export?set=transition.
# Usage: scripts/dv-transition-check.sh <dir> [vectors.json]
# Prints PASS or FAIL for the eight MP4 gates, the six renderFrame gates, and TF-DV-LOG.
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
vectors=${2:-$here/../modules/native-export/test-vectors/transition-v2-dv.json}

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
const { high: HI, low: LO, midpoint, stable, greenStep, textStableFraction } = V.thresholds;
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
    "-show_entries", "stream=codec_name,width,height,avg_frame_rate,time_base"]);
  const stream = streams?.[0];
  if (stream?.width !== W || stream?.height !== H) {
    throw new Error(`${path.basename(file)}: expected ${W}x${H}, got ${stream?.width}x${stream?.height}`);
  }
  return stream;
}

function videoTimestamps(file) {
  const { time_base } = videoStream(file);
  const { frames } = ffprobeJson(file, ["-select_streams", "v:0", "-show_frames",
    "-show_entries", "frame=pts"]);
  const pts = (frames ?? []).map((frame) => frame.pts);
  const [tickNum, tickDen] = (time_base ?? "").split("/").map(Number);
  if (!pts.length || !pts.every(Number.isSafeInteger) ||
      ![tickNum, tickDen].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error(`${path.basename(file)}: no usable video frame timestamps`);
  }
  return { pts, tickNum, tickDen };
}

function mp4At(file, { pts: ticks, tickNum, tickDen }, t) {
  const pts = ticks.map((tick) => tick * tickNum / tickDen);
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
  checkProbes(mp4At(fixture, videoTimestamps(fixture), V.f0.t), V.f0.probes, "quad.mp4");
});

function checkSamples(c, load) {
  const points = c.points ?? V.quadrants;
  const samples = new Map(c.frames.map(({ t }) => [t, points.map((point) => px(load(t), point))]));
  const at = (t) => {
    const sample = samples.get(t);
    if (!sample) throw new Error(`missing probe sample at ${t}s`);
    return sample;
  };
  for (const { t, colors, midpointOf, stableFrom } of c.frames) {
    const measured = at(t);
    const ends = midpointOf?.map(at);
    const baseline = stableFrom === undefined ? undefined : at(stableFrom);
    for (const [i, point] of points.entries()) {
      const rgb = measured[i];
      const label = `@${t}s (${point.join(",")})`;
      if (colors && classify(rgb) !== colors[i]) {
        throw new Error(`${label}: expected ${colors[i]}, got ${classify(rgb)} ${show(rgb)}`);
      }
      if (ends) {
        const expected = ends[0][i].map((value, channel) => (value + ends[1][i][channel]) / 2);
        if (maxDiff(rgb, expected) > midpoint) {
          throw new Error(`${label}: midpoint expected ${show(expected)} ±${midpoint}, got ${show(rgb)}`);
        }
      }
      if (baseline && maxDiff(rgb, baseline[i]) > stable) {
        throw new Error(`${label}: expected ${show(baseline[i])} ±${stable} from ${stableFrom}s, got ${show(rgb)}`);
      }
    }
  }
  if (c.greenRamp) {
    for (let i = 1; i < c.greenRamp.length; i++) {
      const from = c.greenRamp[i - 1];
      const to = c.greenRamp[i];
      const step = at(to)[0][1] - at(from)[0][1];
      if (step < greenStep) {
        throw new Error(`TL green step from ${from}s to ${to}s: ${step}, expected at least ${greenStep}`);
      }
    }
  }
}

function exportFile(c) {
  const log = readLog(c.name);
  const result = checkResult(log);
  if (!Number.isFinite(result.durationSec) || result.durationSec <= 0) throw new Error(`invalid native export duration for ${c.name}`);
  return path.join(dir, `out_${c.name}.mp4`);
}

function checkTextOverlay(controlFile, textFile) {
  const control = mp4At(controlFile, videoTimestamps(controlFile), 0).buf;
  const timing = videoTimestamps(textFile);
  const first = mp4At(textFile, timing, 0).buf;
  const last = mp4At(textFile, timing, 1.5).buf;
  let changed = 0;
  let unchanged = 0;
  for (let i = 0; i < first.length; i += 3) {
    if (first[i] === control[i] && first[i + 1] === control[i + 1] && first[i + 2] === control[i + 2]) continue;
    changed++;
    if (Math.abs(first[i] - last[i]) <= stable && Math.abs(first[i + 1] - last[i + 1]) <= stable &&
        Math.abs(first[i + 2] - last[i + 2]) <= stable) unchanged++;
  }
  if (!changed) throw new Error("text did not change any pixels at 0s");
  if (unchanged / changed < textStableFraction) {
    throw new Error(`${unchanged}/${changed} changed pixels stayed within ±${stable}, expected at least ${textStableFraction * 100}%`);
  }
}

function containerDuration(file) {
  const duration = Number(ffprobeJson(file, ["-show_entries", "format=duration"]).format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`invalid container duration in ${path.basename(file)}`);
  return duration;
}

function audioPCM(file) {
  const pcm = run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-c:a", "pcm_f32le", "-f", "f32le", "-"]).stdout;
  if (!pcm.length) throw new Error(`no decoded audio in ${path.basename(file)}`);
  return pcm;
}

function checkAudioPair(withFade, control) {
  const label = `${path.basename(withFade)} vs ${path.basename(control)}`;
  const fadeTiming = videoTimestamps(withFade);
  const controlTiming = videoTimestamps(control);
  const fadeScale = BigInt(fadeTiming.tickNum) * BigInt(controlTiming.tickDen);
  const controlScale = BigInt(controlTiming.tickNum) * BigInt(fadeTiming.tickDen);
  if (fadeTiming.pts.length !== controlTiming.pts.length) throw new Error(`${label}: video frame counts differ`);
  const mismatch = fadeTiming.pts.findIndex((pts, i) =>
    BigInt(pts) * fadeScale !== BigInt(controlTiming.pts[i]) * controlScale);
  if (mismatch !== -1) throw new Error(`${label}: video PTS differ at frame ${mismatch}`);
  if (containerDuration(withFade) !== containerDuration(control)) throw new Error(`${label}: container durations differ`);
  if (!audioPCM(withFade).equals(audioPCM(control))) throw new Error(`${label}: decoded audio PCM differs`);
}

for (let i = 1; i <= 7; i++) {
  const id = `TF-DV-${String(i).padStart(2, "0")}`;
  gate(id, () => {
    const c = V.cases.find((entry) => entry.id === id);
    if (!c) throw new Error("missing export vector");
    const file = exportFile(c);
    if (i === 7) {
      const control = V.cases.find((entry) => entry.id === "TF-DV-01");
      if (!control) throw new Error("missing TF-DV-01 control vector");
      checkTextOverlay(path.join(dir, `out_${control.name}.mp4`), file);
    } else {
      const timing = videoTimestamps(file);
      checkSamples(c, (t) => mp4At(file, timing, t));
    }
  });
}

gate("TF-DV-08", () => {
  const entries = V.cases.filter(({ id }) => id === "TF-DV-08");
  const names = V.audioPairs.flat();
  if (V.audioPairs.length !== 2 || V.audioPairs.some((pair) => pair.length !== 2) ||
      names.length !== 4 || new Set(names).size !== 4 || entries.length !== 4 ||
      !entries.every(({ name }) => names.includes(name))) {
    throw new Error("expected two distinct fade/control export pairs");
  }
  const files = new Map(entries.map((c) => [c.name, exportFile(c)]));
  for (const [fade, control] of V.audioPairs) checkAudioPair(files.get(fade), files.get(control));
});

for (let i = 1; i <= 6; i++) {
  const suffix = String(i).padStart(2, "0");
  const id = `TF-DV-FRAME-${suffix}`;
  gate(id, () => {
    const c = V.frameCases.find((entry) => entry.id === id);
    const plan = V.cases.find((entry) => entry.id === `TF-DV-${suffix}`);
    if (!c || !plan || c.planCase !== plan.name) throw new Error("missing matching frame vector");
    const indices = plan.frames.map(({ t }) => Math.round(t * V.fps));
    if (!indices.length || indices.length !== c.frames.length || indices.some((n, i) => n !== c.frames[i])) {
      throw new Error("frame indices do not match export sample times");
    }
    const { attempts } = readLog(c.name);
    if (!Array.isArray(attempts) || attempts.length !== indices.length) {
      throw new Error(`expected ${indices.length} renderFrame attempts`);
    }
    const outputs = new Map();
    for (const [i, n] of indices.entries()) {
      const expected = `frame_${c.name}_${n}.png`;
      const attempt = attempts[i];
      if (!attempt || attempt.label !== String(n) || attempt.frameIndex !== n || attempt.output !== expected) {
        throw new Error(`expected frame ${n} attempt for ${expected}`);
      }
      const result = checkResult(attempt);
      if (result.width !== W || result.height !== H || result.frameIndex !== n || attempt.fileExists !== true ||
          !Number.isFinite(attempt.elapsedMs) || attempt.elapsedMs < 0) {
        throw new Error(`invalid renderFrame result for ${expected}`);
      }
      outputs.set(plan.frames[i].t, path.join(dir, expected));
    }
    checkSamples(plan, (t) => png(outputs.get(t)));
  });
}

gate("TF-DV-LOG", () => {
  const want = JSON.stringify(capabilities);
  const matches = (features) => Array.isArray(features) && features.every((feature) => typeof feature === "string") &&
    JSON.stringify([...features].sort()) === want;
  if (!matches(V.capabilities) || V.renderFrameVersion !== 1) throw new Error("invalid vector capabilities or renderFrameVersion");
  const names = fs.readdirSync(dir);
  const logNames = new Set([...V.cases, ...V.frameCases].map(({ name }) => name));
  if (logNames.size !== 17) throw new Error("expected 17 distinct case logs in the vectors");
  for (const file of names) {
    const match = /^log_(.+)\.json$/.exec(file);
    if (match) logNames.add(match[1]);
  }
  for (const name of logNames) {
    const log = logs.get(name) ?? readLog(name);
    if (!matches(log.capabilities)) {
      throw new Error(`log_${name}.json: capabilities ${JSON.stringify(log.capabilities)}, expected ${want}`);
    }
    if (log.renderFrameVersion !== V.renderFrameVersion) {
      throw new Error(`log_${name}.json: renderFrameVersion ${JSON.stringify(log.renderFrameVersion)}, expected ${V.renderFrameVersion}`);
    }
    checkTemps(`log_${name}.json tempAfter`, log.tempAfter);
  }
  for (const { name } of V.cases) checkTemps(`log_${name}.json filesAfter`, logs.get(name).filesAfter);
  checkTemps(dir, names);
});

process.exitCode = failed ? 1 : 0;
NODE
