#!/usr/bin/env bash
# Check SPEC §12 for one device's Documents/dv-trans-motion outputs.
# Usage: scripts/dv-transition-motion-check.sh <dir> [vectors.json]
# Set DV_FIXTURE_DIR to locate quad.mp4 and DV_REQUIRE_F0=1 to require it.
# Set DV_REGRESSION_DIR to a root containing the existing dv-<set> runs and
# DV_PLATFORM=android or ios to include TM-DV-11.
# Exit 0 on pass, 1 on a failed gate, 2 on usage or missing tools.
set -u

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <dir> [vectors.json]" >&2
  exit 2
fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/transition-motion-v2-dv.json}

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
if [ -n "${DV_REGRESSION_DIR:-}" ]; then
  [ -d "$DV_REGRESSION_DIR" ] || { echo "DV_REGRESSION_DIR is not a directory: $DV_REGRESSION_DIR" >&2; exit 2; }
  DV_REGRESSION_DIR=$(cd -- "$DV_REGRESSION_DIR" && pwd) || exit 2
  export DV_REGRESSION_DIR
fi

# Run from a neutral directory so no module in the caller's cwd can be picked up.
cd -- "${TMPDIR:-/tmp}" || exit 2
exec node - "$dir" "$vectors" "$here" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [dir, vectorsPath, scriptsDir] = process.argv.slice(-3);
const V = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
const { width: W, height: H } = V.frame;
const { high: HI, low: LO, copy, blend, overlayDelta, overlayStableFraction, greenStep } = V.thresholds;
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
    "-vf", filters, "-frames:v", "1", "-threads:v", "1", "-f", "rawvideo", "-"]).stdout;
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
  if (logs.has(name)) return logs.get(name);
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

function exportFile(c) {
  const log = readLog(c.name);
  const result = checkResult(log);
  if (!Number.isFinite(result.durationSec) || result.durationSec <= 0) throw new Error(`invalid native export duration for ${c.name}`);
  return path.join(dir, `out_${c.name}.mp4`);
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

function checkAudioPair(withMotion, control) {
  const label = `${path.basename(withMotion)} vs ${path.basename(control)}`;
  const motionTiming = videoTimestamps(withMotion);
  const controlTiming = videoTimestamps(control);
  const motionScale = BigInt(motionTiming.tickNum) * BigInt(controlTiming.tickDen);
  const controlScale = BigInt(controlTiming.tickNum) * BigInt(motionTiming.tickDen);
  if (motionTiming.pts.length !== controlTiming.pts.length) throw new Error(`${label}: video frame counts differ`);
  const mismatch = motionTiming.pts.findIndex((pts, i) =>
    BigInt(pts) * motionScale !== BigInt(controlTiming.pts[i]) * controlScale);
  if (mismatch !== -1) throw new Error(`${label}: video PTS differ at frame ${mismatch}`);
  if (containerDuration(withMotion) !== containerDuration(control)) throw new Error(`${label}: container durations differ`);
  if (!audioPCM(withMotion).equals(audioPCM(control))) throw new Error(`${label}: decoded audio PCM differs`);
}

function checkSamples(entry, load) {
  const images = new Map();
  function sample(t, point) {
    if (!images.has(t)) images.set(t, load(t));
    return px(images.get(t), point);
  }
  const reference = ([t, x, y]) => sample(t, [x, y]);
  for (const { t, point, color, copy: from, blend: mix } of entry.samples) {
    const rgb = sample(t, point);
    const label = `${entry.name} @${t}s (${point.join(",")})`;
    if (color && classify(rgb) !== color) {
      throw new Error(`${label}: expected ${color}, got ${show(rgb)}`);
    }
    const expected = from ? reference(from) : mix ? reference(mix.from).map((v, channel) =>
      v + mix.weight * (reference(mix.to)[channel] - v)) : null;
    const tolerance = from ? copy : blend;
    if (expected && maxDiff(rgb, expected) > tolerance) {
      throw new Error(`${label}: expected ${show(expected)} ±${tolerance}, got ${show(rgb)}`);
    }
  }
  if (entry.id === "TM-DV-10") {
    const tl = [320, 180];
    for (const [from, to] of [[1, 1.2], [1.2, 1.4], [1.4, 1.6], [1.6, 1.9]]) {
      const step = sample(to, tl)[1] - sample(from, tl)[1];
      if (step < greenStep) throw new Error(`${entry.name}: fade green step ${from}–${to}s was ${step}, expected ≥${greenStep}`);
    }
  }
}

function checkOverlay(withOverlay, control) {
  const times = V.overlay.times;
  const post = times.at(-1);
  const base = mp4At(control, videoTimestamps(control), post).buf;
  const timing = videoTimestamps(withOverlay);
  const output = times.map((t) => mp4At(withOverlay, timing, t).buf);
  const final = output.at(-1);
  const delta = (a, b, i) => Math.max(Math.abs(a[i] - b[i]),
    Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
  // At the post-window sample both plans show B. Compare each overlay's region independently.
  for (const [x0, y0, x1, y1] of V.overlay.regions) {
    let changed = 0;
    let stable = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * W + x) * 3;
        if (delta(base, final, i) <= overlayDelta) continue;
        changed++;
        if (output.every((data) => delta(data, final, i) <= overlayDelta)) stable++;
      }
    }
    if (!changed || stable / changed < overlayStableFraction) {
      throw new Error(`${path.basename(withOverlay)}: ${stable}/${changed} stable overlay pixels in region ${[x0, y0, x1, y1]}`);
    }
  }
}

const byName = new Map(V.cases.map((entry) => [entry.name, entry]));
const sampledIds = ["01", "02", "03", "04", "05", "06", "07", "10"];
const sampleCounts = [4, 4, 1, 1, 1, 2, 1, 1];
for (const [index, suffix] of sampledIds.entries()) {
  const id = `TM-DV-${suffix}`;
  const entries = V.cases.filter((entry) => entry.id === id);
  gate(id, () => {
    if (entries.length !== sampleCounts[index]) throw new Error(`expected ${sampleCounts[index]} export cases`);
    for (const entry of entries) {
      const file = exportFile(entry);
      const timing = videoTimestamps(file);
      checkSamples(entry, (t) => mp4At(file, timing, t));
    }
  });
  gate(`TM-DV-FRAME-${suffix}`, () => {
    const frameEntries = V.frameCases.filter((entry) => entry.id === `TM-DV-FRAME-${suffix}`);
    if (frameEntries.length !== sampleCounts[index] ||
        new Set(frameEntries.map((entry) => entry.planCase)).size !== entries.length) {
      throw new Error("expected one frame case per export case");
    }
    for (const c of frameEntries) {
      const entry = byName.get(c.planCase);
      if (entry?.id !== id) throw new Error(`${c.name}: invalid export case`);
      const expectedIndices = new Set(entry.samples.flatMap(({ t, copy, blend }) =>
        [t, ...(copy ? [copy[0]] : []), ...(blend ? [blend.from[0], blend.to[0]] : [])])
        .map((t) => Math.round(t * V.fps)));
      const { attempts } = readLog(c.name);
      if (c.frames.length !== expectedIndices.size || !Array.isArray(attempts) || attempts.length !== c.frames.length) {
        throw new Error(`${c.name}: incorrect frame attempt count`);
      }
      const outputs = new Map();
      for (const [i, frameIndex] of c.frames.entries()) {
        const name = `frame_${c.name}_${frameIndex}.png`;
        const attempt = attempts[i];
        if (!expectedIndices.delete(frameIndex) || attempt?.label !== String(frameIndex) ||
            attempt.frameIndex !== frameIndex || attempt.output !== name || attempt.fileExists !== true ||
            !Number.isFinite(attempt.elapsedMs) || attempt.elapsedMs < 0) {
          throw new Error(`${c.name}: invalid attempt for ${name}`);
        }
        const result = checkResult(attempt);
        if (result.frameIndex !== frameIndex || result.width !== W || result.height !== H) {
          throw new Error(`${name}: incorrect result dimensions or index`);
        }
        outputs.set(frameIndex, path.join(dir, name));
      }
      checkSamples(entry, (t) => png(outputs.get(Math.round(t * V.fps))));
    }
  });
}

function checkPairs(id, pairs, count, uniqueControls, check) {
  gate(id, () => {
    if (pairs.length !== count || pairs.some((pair) => pair.length !== 2 || pair[0] === pair[1]) ||
        new Set(pairs.map(([name]) => name)).size !== count ||
        (uniqueControls && new Set(pairs.flat()).size !== count * 2)) throw new Error("incorrect case pairs");
    for (const pair of pairs) {
      const files = pair.map((name) => {
        const entry = byName.get(name);
        if (entry?.id !== id) throw new Error(`invalid export case ${name}`);
        return exportFile(entry);
      });
      check(...files);
    }
  });
}

checkPairs("TM-DV-08", V.overlayPairs, 2, false, checkOverlay);
checkPairs("TM-DV-09", V.audioPairs, 3, true, checkAudioPair);

gate("TM-DV-11", () => {
  const root = process.env.DV_REGRESSION_DIR;
  if (!root) return "set DV_REGRESSION_DIR and DV_PLATFORM to include existing device suites";
  const platform = process.env.DV_PLATFORM;
  if (platform !== "ios" && platform !== "android") throw new Error("DV_PLATFORM must be ios or android");
  const errors = [];
  const env = { ...process.env };
  delete env.DV_FIXTURE_DIR;
  for (const set of V.regressionSets) {
    const runDir = path.join(root, `dv-${set}`);
    const args = [path.join(scriptsDir, `dv-${set}-check.sh`),
      ...(set === "freeze-boundary" ? [platform] : []), runDir];
    const outcome = spawnSync("bash", args, { encoding: "utf8", env });
    process.stdout.write(outcome.stdout ?? "");
    process.stderr.write(outcome.stderr ?? "");
    if (outcome.status !== 0 || /\b(?:NOT-RUN|FAIL)\b/.test(outcome.stdout ?? "")) errors.push(set);
  }
  if (errors.length) throw new Error(`device regression checks failed: ${errors.join(", ")}`);
});

gate("TM-DV-LOG", () => {
  const want = JSON.stringify(capabilities);
  const matches = (features) => Array.isArray(features) && features.every((feature) => typeof feature === "string") &&
    JSON.stringify([...features].sort()) === want;
  if (!matches(V.capabilities) || V.renderFrameVersion !== 1) throw new Error("invalid vector metadata");
  const entries = [...V.cases, ...V.frameCases];
  if (new Set(entries.map(({ name }) => name)).size !== entries.length) throw new Error("duplicate case names");
  for (const { name } of entries) {
    const log = readLog(name);
    if (!matches(log.capabilities) || log.renderFrameVersion !== 1) throw new Error(`log_${name}.json: invalid capabilities or renderFrameVersion`);
    checkTemps(`log_${name}.json tempAfter`, log.tempAfter);
    if (byName.has(name)) checkTemps(`log_${name}.json filesAfter`, log.filesAfter);
  }
  checkTemps(dir, fs.readdirSync(dir));
});

process.exitCode = failed ? 1 : 0;
NODE
