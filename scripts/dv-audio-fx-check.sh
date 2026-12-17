#!/usr/bin/env bash
# Check SPEC 13.2 (AF-DV-01..09, AF-DV-LOG) for one device's Documents/dv-audio-fx outputs.
# Usage: scripts/dv-audio-fx-check.sh <dir> [vectors.json]
# Set DV_REQUIRE_F0=1 to require <dir>/tones.mp4 (otherwise AF-DV-F0 is skipped when it is absent).
# AF-DV-10 (the existing DV sets after the capability update) is judged by each set's own check script.
# Exit 0 on pass, 1 on a failed gate, 2 on usage or missing tools.
#
# Fixture recipe (6 s, 48 kHz stereo, 100 Hz + 1 kHz + 10 kHz at -20 dBFS each, still colour bars):
#   T='0.1*sin(2*PI*100*t)+0.1*sin(2*PI*1000*t)+0.1*sin(2*PI*10000*t)'
#   ffmpeg -y -f lavfi -i "smptebars=s=1280x720:r=30:d=6" \
#     -f lavfi -i "aevalsrc=${T}|${T}:s=48000:d=6" \
#     -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 256k -shortest tones.mp4
# Put tones.mp4 in Documents/dv-audio-fx on the device, run dv-export?set=audio-fx for every case,
# then pull the directory and run this script on it.
set -u

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <dir> [vectors.json]" >&2
  exit 2
fi
dir=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vectors=${2:-$here/../modules/native-export/test-vectors/audio-fx-v2-dv.json}

[ -d "$dir" ] || { echo "not a directory: $dir" >&2; exit 2; }
[ -f "$vectors" ] || { echo "vector file not found: $vectors" >&2; exit 2; }
for tool in node ffmpeg ffprobe; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 2; }
done

dir=$(cd -- "$dir" && pwd) || exit 2
vectors=$(cd -- "$(dirname -- "$vectors")" && pwd)/$(basename -- "$vectors")

# Run from a neutral directory so no module in the caller's cwd can be picked up.
cd -- "${TMPDIR:-/tmp}" || exit 2
exec node - "$dir" "$vectors" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [dir, vectorsPath] = process.argv.slice(-2);
const V = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
const SR = V.sampleRate;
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
const byName = new Map(V.cases.map((entry) => [entry.name, entry]));
const pcm = (name) => pcmOf(outFile(name));
const ratioAt = (fx, ctl, freq, t0, t1) => amp(pcm(fx), freq, t0, t1) / amp(pcm(ctl), freq, t0, t1);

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
function checkExported(name) {
  const { result, error } = readLog(name);
  if (error) throw new Error(`${name}: native error ${error.code}: ${error.message}`);
  if (typeof result?.uri !== "string" || !result.uri) throw new Error(`${name}: missing native result URI`);
}
function checkTemps(label, files) {
  if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) {
    throw new Error(`${label}: missing file listing`);
  }
  const leftovers = files.filter((file) => tempPatterns.some((pattern) => pattern.test(file)));
  if (leftovers.length) throw new Error(`${label}: leftover temporary files: ${leftovers.join(", ")}`);
}

// SPEC 4.3.
function fadeGain({ start, end, inSec, outSec }, t) {
  const gIn = inSec > 0 ? (t - start) / inSec : 1;
  const gOut = outSec > 0 ? (end - t) / outSec : 1;
  const g = Math.min(1, gIn, gOut);
  return g > 0 ? g : 0;
}

function checkEq(entry) {
  const { vs, eqDb, eqTolDb, window: [t0, t1] } = entry.expect;
  for (const [freq, want] of Object.entries(eqDb)) {
    const got = db(ratioAt(entry.name, vs, Number(freq), t0, t1));
    if (!(Math.abs(got - want) <= eqTolDb)) {
      throw new Error(`${entry.name}: ${freq} Hz ratio ${got.toFixed(2)} dB, expected ${want.toFixed(2)} ±${eqTolDb} dB`);
    }
  }
  if (entry.expect.pitch) {
    // The tones must stay where they were: each peak beats its neighbours 5% either side.
    const p = pcm(entry.name);
    for (const freq of V.tones) {
      const peak = amp(p, freq, t0, t1);
      for (const other of [freq * 1.05, freq / 1.05]) {
        if (!(peak > 3 * amp(p, other, t0, t1))) throw new Error(`${entry.name}: ${freq} Hz tone is not a clear peak (pitch moved?)`);
      }
    }
  }
}
function checkFade(entry) {
  const { vs, fadeVs, fade, fadeAt, fadeTol, fadeEdge, fadeNormalize1k, eqDb } = entry.expect;
  const control = fadeVs ?? vs;
  const norm = fadeNormalize1k ? 10 ** (eqDb["1000"] / 20) : 1;
  const ratio = (t) => ratioAt(entry.name, control, 1000, t - 0.01, t + 0.01) / norm;
  for (const t of fadeAt) {
    const got = ratio(t);
    const want = fadeGain(fade, t);
    if (!(Math.abs(got - want) <= fadeTol)) throw new Error(`${entry.name} @${t}s: ratio ${got.toFixed(3)}, expected ${want.toFixed(3)} ±${fadeTol}`);
  }
  for (const t of fadeEdge?.ts ?? []) {
    const got = ratio(t);
    if (!(got <= fadeEdge.max)) throw new Error(`${entry.name} @${t}s: ratio ${got.toFixed(3)}, expected ≤${fadeEdge.max}`);
  }
}
// AF-DV-06 against eq/fade-stripped controls: the EQ and fade on their own (same gain), and the gain on its own.
function checkDry(entry) {
  const { steady, fade, fadeAt, fadeTol, fadeEdge, dry } = entry.expect;
  if (!dry) throw new Error(`${entry.name}: no dry baseline in the vectors`);
  checkExported(dry.vs);
  checkExported(dry.gainVs);
  const [t0, t1] = steady.window;
  for (const freq of V.tones) {
    const want = dry.eqDb[String(freq)];
    const got = db(ratioAt(entry.name, dry.vs, freq, t0, t1));
    if (!(Math.abs(got - want) <= dry.eqTolDb)) {
      throw new Error(`${entry.name} vs ${dry.vs}: ${freq} Hz ratio ${got.toFixed(2)} dB, expected ${want.toFixed(2)} ±${dry.eqTolDb} dB`);
    }
    const gain = ratioAt(dry.vs, dry.gainVs, freq, t0, t1);
    if (!(Math.abs(gain - steady.ratio) <= steady.tol)) {
      throw new Error(`${dry.vs} vs ${dry.gainVs}: ${freq} Hz ratio ${gain.toFixed(3)}, expected ${steady.ratio} ±${steady.tol}`);
    }
  }
  const norm = 10 ** (dry.eqDb["1000"] / 20);
  const ratio = (t) => ratioAt(entry.name, dry.vs, 1000, t - 0.01, t + 0.01) / norm;
  for (const t of fadeAt) {
    const got = ratio(t);
    const want = fadeGain(fade, t);
    if (!(Math.abs(got - want) <= fadeTol)) throw new Error(`${entry.name} vs ${dry.vs} @${t}s: ratio ${got.toFixed(3)}, expected ${want.toFixed(3)} ±${fadeTol}`);
  }
  for (const t of fadeEdge?.ts ?? []) {
    const got = ratio(t);
    if (!(got <= fadeEdge.max)) throw new Error(`${entry.name} vs ${dry.vs} @${t}s: ratio ${got.toFixed(3)}, expected ≤${fadeEdge.max}`);
  }
}
// Cases in the `build` form: the plan the app compiled with buildRenderPlan (plan_<name>.json) carries the effects
// resolved from the project, e.g. inherited from the linked main-audio clip.
function checkBuiltPlan(entry) {
  const want = entry.expect?.plan;
  if (!entry.build || !want) return;
  const filename = `plan_${entry.name}.json`;
  const file = path.join(dir, filename);
  if (!fs.existsSync(file)) throw new Error(`missing ${filename}`);
  let plan;
  try { plan = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error(`${filename} is not valid JSON`); }
  const layers = (plan?.audioLayers ?? []).filter((layer) => layer?.kind === want.kind);
  const segments = layers.flatMap((layer) => layer.segments ?? []);
  if (layers.length !== 1 || segments.length !== 1) throw new Error(`${filename}: expected one ${want.kind} segment`);
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b);
  if (!same(segments[0].eq, want.eq)) throw new Error(`${filename}: eq ${JSON.stringify(segments[0].eq ?? null)}, expected ${JSON.stringify(want.eq)}`);
  if (!same(segments[0].fade, want.fade)) throw new Error(`${filename}: fade ${JSON.stringify(segments[0].fade ?? null)}, expected ${JSON.stringify(want.fade)}`);
}
function checkSteady(entry) {
  const { vs, steady: { ratio, tol, window: [t0, t1] } } = entry.expect;
  for (const freq of V.tones) {
    const got = ratioAt(entry.name, vs, freq, t0, t1);
    if (!(Math.abs(got - ratio) <= tol)) throw new Error(`${entry.name}: ${freq} Hz steady ratio ${got.toFixed(3)}, expected ${ratio} ±${tol}`);
  }
}
function checkRamp(entry) {
  const { vs, fade, ramp: { boundaries, halfWidth, tol, stepWindow, stepDb } } = entry.expect;
  for (const b of boundaries) {
    for (const t of [b - halfWidth, b, b + halfWidth]) {
      const got = ratioAt(entry.name, vs, 1000, t - 0.01, t + 0.01);
      const want = fadeGain(fade, t);
      if (!(Math.abs(got - want) <= tol)) throw new Error(`${entry.name} @${t}s: ratio ${got.toFixed(3)}, expected ${want.toFixed(3)} ±${tol}`);
    }
    const before = ratioAt(entry.name, vs, 1000, b - stepWindow, b);
    const after = ratioAt(entry.name, vs, 1000, b, b + stepWindow);
    const step = Math.abs(db(after / before));
    if (!(step <= stepDb)) throw new Error(`${entry.name}: step at ${b}s is ${step.toFixed(2)} dB, expected ≤${stepDb} dB`);
  }
}
function checkRun(entry) {
  const { vs, run: { boundary, span, windowSec, tolDb } } = entry.expect;
  const steps = Math.round(span / windowSec);
  for (let i = -steps; i < steps; i++) {
    const t0 = boundary + i * windowSec;
    const got = db(ratioAt(entry.name, vs, 100, t0, t0 + windowSec));
    if (!(Math.abs(got) <= tolDb)) throw new Error(`${entry.name}: 100 Hz window at ${t0.toFixed(3)}s differs from the single segment by ${got.toFixed(2)} dB, expected ±${tolDb} dB`);
  }
}

gate("AF-DV-F0", () => {
  const fixture = path.join(dir, V.fixture.name);
  if (!fs.existsSync(fixture)) {
    const reason = `no ${V.fixture.name} in ${dir}`;
    if (process.env.DV_REQUIRE_F0 === "1") throw new Error(reason);
    return reason;
  }
  const { streams } = ffprobeJson(fixture, ["-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels"]);
  if (Number(streams?.[0]?.sample_rate) !== SR || streams?.[0]?.channels !== 2) throw new Error(`${V.fixture.name}: expected ${SR} Hz stereo`);
  const p = pcmOf(fixture);
  for (const freq of V.tones) {
    const got = db(amp(p, freq, 1, 5) / 0.1);
    if (!(Math.abs(got) <= 1)) throw new Error(`${V.fixture.name}: ${freq} Hz is ${got.toFixed(2)} dB from -20 dBFS`);
  }
});

const checksFor = {
  "AF-DV-01": [checkEq],
  "AF-DV-02": [checkEq],
  "AF-DV-03": [checkFade],
  "AF-DV-04": [checkFade],
  "AF-DV-05": [checkRamp],
  "AF-DV-06": [checkSteady, checkFade, checkDry],
  "AF-DV-07": [checkRun],
  "AF-DV-08": [checkEq, checkFade],
};
for (const [id, checks] of Object.entries(checksFor)) {
  gate(id, () => {
    const cases = V.cases.filter((entry) => entry.id === id);
    const entries = cases.filter((entry) => entry.role === "fx");
    if (!entries.length) throw new Error("no fx cases in the vectors");
    for (const entry of cases) checkBuiltPlan(entry);
    for (const entry of entries) {
      checkExported(entry.name);
      checkExported(entry.expect.vs);
      for (const check of checks) check(entry);
    }
  });
}

gate("AF-DV-09", () => {
  const pairs = V.cases.filter((entry) => entry.role === "fx" && Number(entry.id.slice(-2)) <= 6)
    .flatMap((entry) => [
      ...[entry.expect.vs, entry.expect.fadeVs, entry.expect.dry?.vs].filter(Boolean).map((control) => [entry.name, control]),
      ...(entry.expect.dry ? [[entry.expect.dry.vs, entry.expect.dry.gainVs]] : []),
    ]);
  if (!pairs.length) throw new Error("no AF-DV-01..06 pairs in the vectors");
  for (const [fx, ctl] of pairs) {
    const label = `${fx} vs ${ctl}`;
    const a = videoTimestamps(outFile(fx));
    const b = videoTimestamps(outFile(ctl));
    if (a.pts.length !== b.pts.length) throw new Error(`${label}: video frame counts differ`);
    const scaleA = BigInt(a.tickNum) * BigInt(b.tickDen);
    const scaleB = BigInt(b.tickNum) * BigInt(a.tickDen);
    const mismatch = a.pts.findIndex((pts, i) => BigInt(pts) * scaleA !== BigInt(b.pts[i]) * scaleB);
    if (mismatch !== -1) throw new Error(`${label}: video PTS differ at frame ${mismatch}`);
    if (containerDuration(outFile(fx)) !== containerDuration(outFile(ctl))) throw new Error(`${label}: container durations differ`);
    const fa = nativeAudio(outFile(fx));
    const ca = nativeAudio(outFile(ctl));
    if (fa.sampleRate !== SR || ca.sampleRate !== SR) throw new Error(`${label}: audio sample rates ${fa.sampleRate} / ${ca.sampleRate} Hz, expected ${SR} Hz`);
    if (fa.samples !== ca.samples) throw new Error(`${label}: audio sample counts differ (${fa.samples} vs ${ca.samples})`);
  }
});

gate("AF-DV-LOG", () => {
  const want = JSON.stringify(capabilities);
  const matches = (features) => Array.isArray(features) && features.every((feature) => typeof feature === "string") &&
    JSON.stringify([...features].sort()) === want;
  if (!matches(V.capabilities) || V.renderFrameVersion !== 1) throw new Error("invalid vector metadata");
  const names = V.cases.map(({ name }) => name);
  if (new Set(names).size !== names.length) throw new Error("duplicate case names");
  for (const name of names) {
    const log = readLog(name);
    if (!matches(log.capabilities) || log.renderFrameVersion !== 1) throw new Error(`log_${name}.json: invalid capabilities or renderFrameVersion`);
    checkTemps(`log_${name}.json tempAfter`, log.tempAfter);
    checkTemps(`log_${name}.json filesAfter`, log.filesAfter);
  }
  checkTemps(dir, fs.readdirSync(dir));
});

process.exitCode = failed ? 1 : 0;
NODE
