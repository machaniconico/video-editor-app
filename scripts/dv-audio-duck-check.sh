#!/usr/bin/env bash
# Check SPEC 14.2 (AD-DV-01..10, AD-DV-LOG) for one device's Documents/dv-audio-duck outputs.
# Usage: scripts/dv-audio-duck-check.sh <dir> [vectors.json]
# Set DV_REQUIRE_F0=1 to require the three fixtures in <dir> (otherwise AD-DV-F0 is skipped when voice.mp4 is absent).
# AD-DV-10 (not run here): the 13 existing sets (geom, look, key, transform, freeze, transition, transition-motion,
# reverse, sticker, adjust, chroma, layer-multi, audio-fx) must still PASS with their own scripts:
#   scripts/dv-{geom,look,key,transform,freeze,transition,transition-motion,reverse,sticker,adjust,chroma,layer-multi,audio-fx}-check.sh
# This script only checks that the vectors name exactly those sets and that every check script is present; it prints
# AD-DV-10 NOT-RUN on success (never PASS; NOT-RUN is neither a failure nor a pass).
# Exit 0 on pass, 1 on a failed gate, 2 on usage, missing tools or missing inputs.
#
# Fixture recipe (6 s, 48 kHz stereo; run in a scratch directory, then copy the three files to Documents/dv-audio-duck):
#   V='0.5*sin(2*PI*3000*t)*(gte(t,1)*lt(t,2.5)+gte(t,4)*lt(t,5))'
#   ffmpeg -y -f lavfi -i "smptebars=s=1280x720:r=30:d=6" \
#     -f lavfi -i "aevalsrc='${V}|${V}':s=48000:d=6" \
#     -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 256k -shortest voice.mp4
#   B='0.1*sin(2*PI*500*t)'
#   ffmpeg -y -f lavfi -i "aevalsrc='${B}|${B}':s=48000:d=6" -c:a aac -b:a 256k bed.m4a
#   ffmpeg -y -f lavfi -i "color=c=gray:s=1280x720:r=30:d=6" \
#     -f lavfi -i "anullsrc=r=48000:cl=stereo:d=6" \
#     -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 128k -shortest silent.mp4
# Then run dv-export?set=audio-duck for every case (ids AD-DV-01..08), pull the directory and run this script on it.
set -u

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <dir> [vectors.json]" >&2
  exit 2
fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/audio-duck-v2-dv.json}

[ -d "$dir" ] || { echo "not a directory: $dir" >&2; exit 2; }
[ -f "$vectors" ] || { echo "vector file not found: $vectors" >&2; exit 2; }
for tool in node ffmpeg ffprobe; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 2; }
done

dir=$(cd -- "$dir" && pwd) || exit 2
vectors=$(cd -- "$(dirname -- "$vectors")" && pwd)/$(basename -- "$vectors")

# Run from a neutral directory so no module in the caller's cwd can be picked up.
cd -- "${TMPDIR:-/tmp}" || exit 2
DV_SCRIPTS_DIR=$here exec node - "$dir" "$vectors" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [dir, vectorsPath] = process.argv.slice(-2);
let V;
try { V = JSON.parse(fs.readFileSync(vectorsPath, "utf8")); } catch (error) {
  console.error(`invalid vectors ${vectorsPath}: ${error.message}`);
  process.exit(2);
}
const SR = V.sampleRate;
const BED_HZ = V.bedHz;
const HALF = V.analysisWindowSec / 2;
const capabilities = ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
const regressionSets = ["geom", "look", "key", "transform", "freeze", "transition", "transition-motion", "reverse", "sticker", "adjust", "chroma", "layer-multi", "audio-fx"];
const tempPatterns = V.forbiddenTempPatterns.map((pattern) => new RegExp(pattern));
let failed = false;

function gate(id, check, okStatus = "PASS") {
  try {
    const reason = check();
    console.log(`${id} ${reason ? "SKIP" : okStatus}`);
    if (reason) console.error(`  ${id}: ${reason}`);
  } catch (error) {
    failed = true;
    console.log(`${id} FAIL`);
    console.error(`  ${id}: ${error.message}`);
  }
}

function run(tool, args) {
  const r = spawnSync(tool, args, { maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`${tool} failed: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  return r;
}
function ffprobeJson(file, args) {
  return JSON.parse(String(run("ffprobe", ["-v", "error", ...args, "-of", "json", file]).stdout));
}
function videoTimestamps(file) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const { streams } = ffprobeJson(file, ["-select_streams", "v:0", "-show_entries", "stream=time_base"]);
  const { frames } = ffprobeJson(file, ["-select_streams", "v:0", "-show_frames", "-show_entries", "frame=pts"]);
  const pts = (frames ?? []).map((frame) => frame.pts);
  const [tickNum, tickDen] = (streams?.[0]?.time_base ?? "").split("/").map(Number);
  if (!pts.length || !pts.every(Number.isSafeInteger) ||
      ![tickNum, tickDen].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error(`${path.basename(file)}: no usable video frame timestamps`);
  }
  return { pts, tickNum, tickDen };
}
function containerDuration(file) {
  const duration = Number(ffprobeJson(file, ["-show_entries", "format=duration"]).format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`invalid container duration in ${path.basename(file)}`);
  return duration;
}

// Decoded audio as mono f32 at the plan's sample rate (the fixture channels are identical).
const pcmCache = new Map();
function pcmOf(file) {
  if (pcmCache.has(file)) return pcmCache.get(file);
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const raw = run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-ar", String(SR),
    "-af", "pan=mono|c0=0.5*c0+0.5*c1", "-c:a", "pcm_f32le", "-f", "f32le", "-"]).stdout;
  if (!raw.length) throw new Error(`no decoded audio in ${path.basename(file)}`);
  const pcm = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
  pcmCache.set(file, pcm);
  return pcm;
}
// Amplitude of a sinusoid at `freq` over [t0, t1) seconds (Goertzel; 2|X|/N).
function amp(pcm, freq, t0, t1) {
  const i0 = Math.max(0, Math.round(t0 * SR));
  const i1 = Math.min(pcm.length, Math.round(t1 * SR));
  const n = i1 - i0;
  if (n <= 0) throw new Error(`empty analysis window ${t0}-${t1}s`);
  const w = 2 * Math.PI * freq / SR;
  const coeff = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = i0; i < i1; i++) {
    const s = pcm[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return 2 * Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2)) / n;
}
const db = (ratio) => 20 * Math.log10(ratio);
const outFile = (name) => path.join(dir, `out_${name}.mp4`);
// The audio stream as written, without resampling: its declared rate and its decoded sample count per channel.
function nativeAudio(file) {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const { streams } = ffprobeJson(file, ["-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels"]);
  const sampleRate = Number(streams?.[0]?.sample_rate);
  const channels = Number(streams?.[0]?.channels);
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(channels) || channels <= 0) {
    throw new Error(`${path.basename(file)}: no usable audio stream`);
  }
  // No -ar / -ac: the decoder's own rate and layout, so a rate mismatch shows up as a different sample count.
  const raw = run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-c:a", "pcm_f32le", "-f", "f32le", "-"]).stdout;
  if (!raw.length || raw.length % (4 * channels) !== 0) throw new Error(`${path.basename(file)}: no whole decoded audio frames`);
  return { sampleRate, samples: raw.length / (4 * channels) };
}
// g(t) of a piecewise-linear point list, held flat outside it (SPEC 4.5).
function curveGain(points, t) {
  if (t <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    if (t <= points[i][0]) {
      const [t0, g0] = points[i - 1];
      const [t1, g1] = points[i];
      return g0 + (g1 - g0) * ((t - t0) / (t1 - t0));
    }
  }
  return points[points.length - 1][1];
}
// Bed amplitude of `name` over `control`, in [t0, t1).
const ratioIn = (name, control, t0, t1) => amp(pcmOf(outFile(name)), BED_HZ, t0, t1) / amp(pcmOf(outFile(control)), BED_HZ, t0, t1);
const ratioAt = (name, control, t) => ratioIn(name, control, t - HALF, t + HALF);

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
function checkOutcome(label, outcome) {
  const { result, error } = outcome ?? {};
  if (error) throw new Error(`${label}: native error ${error.code}: ${error.message}`);
  if (typeof result?.uri !== "string" || !result.uri) throw new Error(`${label}: missing native result URI`);
}
// A plan case exports through its own log; a resolve case carries its control's outcome in its own log.
function checkExported(entry) {
  checkOutcome(entry.name, readLog(entry.name));
  if (entry.role === "resolve") checkOutcome(entry.expect.vs, readLog(entry.name).control);
  else if (entry.expect?.vs) checkOutcome(entry.expect.vs, readLog(entry.expect.vs));
}
function checkTemps(label, files) {
  if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) {
    throw new Error(`${label}: missing file listing`);
  }
  const leftovers = files.filter((file) => tempPatterns.some((pattern) => pattern.test(file)));
  if (leftovers.length) throw new Error(`${label}: leftover temporary files: ${leftovers.join(", ")}`);
}
function readPlan(filename) {
  const file = path.join(dir, filename);
  if (!fs.existsSync(file)) throw new Error(`missing ${filename}`);
  const text = fs.readFileSync(file, "utf8");
  try { return { text, plan: JSON.parse(text) }; } catch { throw new Error(`${filename} is not valid JSON`); }
}

// --- checks -----------------------------------------------------------------------------------------------

// Ratios at the measurement points: `ratio.at` = [{t, want}], tolerance `ratio.tol` (`ratio.openTol` where want is 1).
function checkRatioAt(entry) {
  const { vs, ratio } = entry.expect;
  for (const { t, want } of ratio.at) {
    const tol = want === 1 && ratio.openTol !== undefined ? ratio.openTol : ratio.tol;
    const got = ratioAt(entry.name, vs, t);
    if (!(Math.abs(got - want) <= tol)) throw new Error(`${entry.name} @${t}s: ratio ${got.toFixed(3)}, expected ${Number(want.toFixed(4))} ±${tol}`);
  }
}
// AD-DV-02: gain 1.5 against the same plan at gain 1.0, steady part.
function checkGain(entry) {
  const { vs, window: [t0, t1], ratio, tol } = entry.expect.gain;
  const got = ratioIn(entry.name, vs, t0, t1);
  if (!(Math.abs(got - ratio) <= tol)) throw new Error(`${entry.name} vs ${vs}: steady ratio ${got.toFixed(3)}, expected ${ratio} ±${tol}`);
}
// AD-DV-04: at every piece boundary the ratio follows g(t) within ±halfWidth, with no step beyond stepDb.
function checkRamp(entry) {
  const { vs, curve, ramp: { boundaries, halfWidth, tol, stepWindow, stepDb } } = entry.expect;
  for (const b of boundaries) {
    for (const t of [b - halfWidth, b, b + halfWidth]) {
      const got = ratioAt(entry.name, vs, t);
      const want = curveGain(curve, t);
      if (!(Math.abs(got - want) <= tol)) throw new Error(`${entry.name} @${t}s: ratio ${got.toFixed(3)}, expected ${want.toFixed(3)} ±${tol}`);
    }
    const before = ratioIn(entry.name, vs, b - stepWindow, b);
    const after = ratioIn(entry.name, vs, b, b + stepWindow);
    const step = Math.abs(db(after / before));
    if (!(step <= stepDb)) throw new Error(`${entry.name}: step at ${b}s is ${step.toFixed(2)} dB, expected ≤${stepDb} dB`);
  }
}
const hasDuck = (plan) => (plan.audioLayers ?? []).some((layer) => (layer.segments ?? []).some((segment) => segment.duck !== undefined));
// Resolve cases: what the screen resolved (log), what it sent (plan_<name>.json) and how it sounds.
function checkResolve(entry) {
  const { expect } = entry;
  const log = readLog(entry.name);
  const resolve = log.resolve;
  if (!resolve || !Array.isArray(resolve.speech) || !Array.isArray(resolve.events)) throw new Error(`log_${entry.name}.json: missing resolve record`);
  const { text, plan } = readPlan(`plan_${entry.name}.json`);
  const control = readPlan(`plan_${entry.name}_ctl.json`);
  const duckRequired = (plan.requires ?? []).includes("audio.duck");
  if (expect.requiresDuck) {
    if (!duckRequired || !hasDuck(plan)) throw new Error(`${entry.name}: the sent plan has no audio.duck in requires or no duck`);
  }
  if (expect.noDuck) {
    if (duckRequired || hasDuck(plan)) throw new Error(`${entry.name}: the sent plan must carry neither duck nor audio.duck`);
    if (resolve.speech.length !== 0 || resolve.rebuilt) throw new Error(`${entry.name}: expected no speech and no rebuild`);
  }
  if (expect.sameAsControl && text !== control.text) throw new Error(`${entry.name}: the sent plan differs from its control plan`);
  if (expect.speech) {
    const want = expect.speech.intervals;
    const got = resolve.speech;
    if (got.length !== want.length) throw new Error(`${entry.name}: ${got.length} speech intervals ${JSON.stringify(got)}, expected ${want.length}`);
    want.forEach(([start, end], i) => {
      if (!(Math.abs(got[i].start - start) <= expect.speech.tol) || !(Math.abs(got[i].end - end) <= expect.speech.tol)) {
        throw new Error(`${entry.name}: speech ${i} is [${got[i].start}, ${got[i].end}], expected [${start}, ${end}] ±${expect.speech.tol}`);
      }
    });
  }
  const reads = resolve.events.filter((event) => event.type === "readWaveform");
  if (expect.waveformReads !== undefined && reads.length !== expect.waveformReads) {
    throw new Error(`${entry.name}: ${reads.length} waveform reads, expected ${expect.waveformReads}`);
  }
  if (expect.reverseBeforeWaveform) {
    const firstRead = resolve.events.findIndex((event) => event.type === "readWaveform");
    const lastReverse = resolve.events.map((event) => event.type).lastIndexOf("renderReverse");
    if (lastReverse === -1 || firstRead === -1 || !(lastReverse < firstRead)) {
      throw new Error(`${entry.name}: renderReverse must complete before the first waveform read (${JSON.stringify(resolve.events.map((event) => event.type))})`);
    }
    if (!(resolve.events[lastReverse].atMs <= resolve.events[firstRead].atMs)) throw new Error(`${entry.name}: timestamps put the waveform read before renderReverse`);
  }
  if (expect.ratio) checkRatioAt(entry);
}

const casesOf = (id, ...roles) => V.cases.filter((entry) => entry.id === id && roles.includes(entry.role));
function gateCases(id, roles, checks) {
  gate(id, () => {
    const entries = casesOf(id, ...roles);
    if (!entries.length) throw new Error(`no ${roles.join("/")} cases in the vectors`);
    for (const entry of entries) {
      checkExported(entry);
      for (const check of checks) check(entry);
    }
  });
}

gate("AD-DV-F0", () => {
  const voice = path.join(dir, "voice.mp4");
  if (!fs.existsSync(voice)) {
    const reason = `no voice.mp4 in ${dir}`;
    if (process.env.DV_REQUIRE_F0 === "1") throw new Error(reason);
    return reason;
  }
  const fixtureSr = (file) => {
    const { streams } = ffprobeJson(file, ["-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels"]);
    if (Number(streams?.[0]?.sample_rate) !== SR || streams?.[0]?.channels !== 2) throw new Error(`${path.basename(file)}: expected ${SR} Hz stereo`);
  };
  for (const name of ["voice.mp4", "bed.m4a", "silent.mp4"]) {
    if (!fs.existsSync(path.join(dir, name))) throw new Error(`missing fixture ${name}`);
    fixtureSr(path.join(dir, name));
  }
  const voicePcm = pcmOf(voice);
  for (const [t0, t1] of [[1.1, 2.4], [4.1, 4.9]]) {
    const got = db(amp(voicePcm, 3000, t0, t1) / 0.5);
    if (!(Math.abs(got) <= 1)) throw new Error(`voice.mp4: 3 kHz in [${t0}, ${t1}] is ${got.toFixed(2)} dB from -6 dBFS`);
  }
  for (const [t0, t1] of [[0.1, 0.9], [2.7, 3.9], [5.2, 5.9]]) {
    if (!(amp(voicePcm, 3000, t0, t1) < 0.005)) throw new Error(`voice.mp4: not silent in [${t0}, ${t1}]`);
  }
  const bed = db(amp(pcmOf(path.join(dir, "bed.m4a")), BED_HZ, 1, 5) / 0.1);
  if (!(Math.abs(bed) <= 1)) throw new Error(`bed.m4a: 500 Hz is ${bed.toFixed(2)} dB from -20 dBFS`);
  const silent = pcmOf(path.join(dir, "silent.mp4"));
  if (!(silent.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0) < 0.001)) throw new Error("silent.mp4: audio is not silent");
});

gateCases("AD-DV-01", ["plan"], [checkRatioAt]);
gateCases("AD-DV-02", ["plan"], [checkRatioAt, checkGain]);
gateCases("AD-DV-03", ["plan"], [checkRatioAt]);
gateCases("AD-DV-04", ["plan"], [checkRamp]);
gateCases("AD-DV-05", ["resolve"], [checkResolve]);
gateCases("AD-DV-06", ["resolve"], [checkResolve]);
gateCases("AD-DV-07", ["resolve"], [checkResolve]);
gateCases("AD-DV-08", ["resolve"], [checkResolve]);

gate("AD-DV-09", () => {
  const pairs = V.cases.filter((entry) => (entry.role === "plan" || entry.role === "resolve") && Number(entry.id.slice(-2)) <= 5)
    .map((entry) => [entry.name, entry.expect.vs]);
  if (!pairs.length) throw new Error("no AD-DV-01..05 pairs in the vectors");
  for (const [duck, ctl] of pairs) {
    const label = `${duck} vs ${ctl}`;
    const a = videoTimestamps(outFile(duck));
    const b = videoTimestamps(outFile(ctl));
    if (a.pts.length !== b.pts.length) throw new Error(`${label}: video frame counts differ`);
    const scaleA = BigInt(a.tickNum) * BigInt(b.tickDen);
    const scaleB = BigInt(b.tickNum) * BigInt(a.tickDen);
    const mismatch = a.pts.findIndex((pts, i) => BigInt(pts) * scaleA !== BigInt(b.pts[i]) * scaleB);
    if (mismatch !== -1) throw new Error(`${label}: video PTS differ at frame ${mismatch}`);
    if (containerDuration(outFile(duck)) !== containerDuration(outFile(ctl))) throw new Error(`${label}: container durations differ`);
    const fa = nativeAudio(outFile(duck));
    const ca = nativeAudio(outFile(ctl));
    if (fa.sampleRate !== SR || ca.sampleRate !== SR) throw new Error(`${label}: audio sample rates ${fa.sampleRate} / ${ca.sampleRate} Hz, expected ${SR} Hz`);
    if (fa.samples !== ca.samples) throw new Error(`${label}: audio sample counts differ (${fa.samples} vs ${ca.samples})`);
  }
});

// AD-DV-10: the existing sets are judged by their own scripts after the capability update; here the vectors must name
// exactly those sets and each set's check script must exist next to this one.
gate("AD-DV-10", () => {
  if (JSON.stringify(V.regressionSets) !== JSON.stringify(regressionSets)) throw new Error(`regressionSets must be ${JSON.stringify(regressionSets)}`);
  const scripts = process.env.DV_SCRIPTS_DIR;
  const missing = regressionSets.filter((set) => !fs.existsSync(path.join(scripts, `dv-${set}-check.sh`)));
  if (missing.length) throw new Error(`missing check scripts: ${missing.map((set) => `dv-${set}-check.sh`).join(", ")}`);
}, "NOT-RUN");

gate("AD-DV-LOG", () => {
  const want = JSON.stringify(capabilities);
  const matches = (features) => Array.isArray(features) && features.every((feature) => typeof feature === "string") &&
    JSON.stringify([...features].sort()) === want;
  if (!matches(V.capabilities) || V.renderFrameVersion !== 1) throw new Error("invalid vector metadata");
  const names = V.cases.map(({ name }) => name);
  if (new Set(names).size !== names.length) throw new Error("duplicate case names");
  for (const entry of V.cases) {
    const log = readLog(entry.name);
    if (!matches(log.capabilities) || log.renderFrameVersion !== 1) throw new Error(`log_${entry.name}.json: invalid capabilities or renderFrameVersion`);
    checkTemps(`log_${entry.name}.json tempAfter`, log.tempAfter);
    checkTemps(`log_${entry.name}.json filesAfter`, log.filesAfter);
    if (entry.role === "resolve") checkTemps(`log_${entry.name}.json control.filesAfter`, log.control?.filesAfter);
  }
  checkTemps(dir, fs.readdirSync(dir));
});

process.exitCode = failed ? 1 : 0;
NODE
