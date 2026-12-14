#!/usr/bin/env bash
# SPEC §12 device-output checks. Run once per device/build on the copied Documents/dv-reverse bundle.
# DV_FIXTURE_DIR may point to the original fixture bundle. --fr runs only the host fixture preflight.
set -euo pipefail
fixture_only=false
if [ "$#" -gt 0 ] && [ "$1" = --fr ]; then fixture_only=true; shift; fi
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 [--fr] DIR [vectors.json]" >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "$0")" && pwd)
vectors="$here/../modules/native-export/test-vectors/reverse-v2-dv.json"
if [ "$#" -eq 2 ]; then vectors=$2; fi
for tool in node ffmpeg ffprobe; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 2; }
done
exec node - "$fixture_only" "$1" "$vectors" "$here/../modules/native-export/test-vectors/freeze-v2-dv.json" <<'NODE'
"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [fixtureOnly, runDir, vectorsPath, freezePath] = process.argv.slice(2);
const dir = path.resolve(runDir);
const fixtureDir = path.resolve(process.env.DV_FIXTURE_DIR || dir);
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const V = readJson(vectorsPath);
const freeze = readJson(freezePath);
const T = V.timing;
const { high, low } = V.thresholds;
const X = (n) => V.bar.step * n + V.bar.offset;
const nOf = (x) => Math.round((x - V.bar.offset) / V.bar.step);
const derive = (name) => "derived_" + name + ".mp4";
const out = (name) => "out_" + name + ".mp4";
const output = (name) => path.join(dir, out(name));
const isTemp = /^(NativeExport-|native-export-frame-|native-reverse-)|\.partial/;
const log = (name) => readJson(path.join(dir, "log_" + name + ".json"));
const maxDiff = (a, b) => Math.max(...a.map((value, i) => Math.abs(value - b[i])));
const clockSize = [V.frame.width, V.frame.height];
const duration = (spec) => (spec.outUs - spec.inUs) / 1e6;
const near = (actual, expected, tolerance, label) => {
  assert(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance + 1e-9,
    label + ": " + actual + ", expected " + expected + " ± " + tolerance);
};

function run(tool, args) {
  const r = spawnSync(tool, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(tool + ": " + (r.error?.message ?? String(r.stderr).trim()));
  return r.stdout;
}
function probe(file, ...args) {
  return JSON.parse(run("ffprobe", ["-v", "error", ...args, "-of", "json", file]));
}
const videos = new Map();
function video(file) {
  if (!videos.has(file)) {
    const result = probe(file, "-select_streams", "v:0", "-show_streams", "-show_packets",
      "-show_entries", "packet=pts_time,dts_time,flags");
    assert(result.streams?.length === 1 && result.packets?.length, path.basename(file) + ": no video");
    const [stream] = result.streams;
    const rotation = stream.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0;
    const size = Math.abs(rotation) % 180 === 90 ? [stream.height, stream.width] : [stream.width, stream.height];
    videos.set(file, { stream, size, packets: result.packets });
  }
  return videos.get(file);
}

const RGB = "scale=in_color_matrix=bt709:in_range=tv,format=rgb24";
function rawVideo(file, filters, frames = []) {
  return run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-filter_threads", "2", "-i", file,
    "-map", "0:v:0", "-vf", filters, ...frames, "-threads", "2", "-fps_mode", "passthrough", "-f", "rawvideo", "-"]);
}
function barRuns(row, threshold) {
  const centers = [];
  let start = 0;
  for (let x = 0; x <= row.length / 3; x++) {
    if (x < row.length / 3 && row[3 * x] >= threshold) continue;
    if (x - start >= 8) centers.push((start + x - 1) / 2);
    start = x + 1;
  }
  return centers;
}
const scans = new Map();
function scan(file) {
  if (!scans.has(file)) {
    const { size: [width, height] } = video(file);
    const { frames } = probe(file, "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=pts_time");
    const row = height === V.frame.height ? V.bar.row : Math.floor(height / 2);
    const raw = rawVideo(file, RGB + ",crop=" + width + ":1:0:" + row);
    const stride = width * 3;
    assert(frames?.length && raw.length === frames.length * stride, "decoded row count disagrees with frame timestamps");
    const first = Number(frames[0].pts_time);
    const list = frames.map((frame, index) => {
      const pts = Number(frame.pts_time);
      assert(Number.isFinite(pts), "missing frame PTS at index " + index);
      return { index, pts, t: pts - first, row: raw.subarray(index * stride, (index + 1) * stride) };
    });
    scans.set(file, list);
  }
  return scans.get(file);
}
function center(frame, threshold = 128) {
  const bars = barRuns(frame.row, threshold);
  assert(bars.length === 1, "frame " + frame.index + " @ " + frame.t + " s: expected one bar, found " + bars.length);
  return bars[0];
}
function frameAt(file, time) {
  const frames = scan(file);
  assert(time <= frames.at(-1).t + 1 / V.frame.fps + T.ptsToleranceSec, "no output frame at " + time + " s");
  return frames.findLast(({ t }) => t <= time + T.ptsToleranceSec);
}
const stills = new Map();
function patch(file, frame, x, y) {
  const [width, height] = video(file).size;
  const key = file + "#" + frame.index;
  if (!stills.has(key)) {
    const raw = rawVideo(file, "select=eq(n\\," + frame.index + ")," + RGB, ["-frames:v", "1"]);
    assert.equal(raw.length, width * height * 3, "decoded still dimensions");
    stills.set(key, raw);
  }
  const raw = stills.get(key);
  const sum = [0, 0, 0];
  for (let dy = -2; dy < 2; dy++) {
    for (let dx = -2; dx < 2; dx++) {
      const i = ((y + dy) * width + x + dx) * 3;
      for (let c = 0; c < 3; c++) sum[c] += raw[i + c] / 16;
    }
  }
  return sum;
}
function colorClass(rgb, expected) {
  const channels = { R: [true, false, false], M: [true, false, true], K: [false, false, false] }[expected];
  return channels.every((on, i) => on ? rgb[i] >= high : rgb[i] <= low);
}
function verifyMarker(file, upright) {
  // Decode just the rows containing the four corner probes, for every frame.
  const [width, height] = video(file).size;
  const frames = scan(file);
  const top = 45;
  const bottom = height - 45;
  const rows = upright ? [top, bottom] : [top];
  for (const y of rows) {
    const raw = rawVideo(file, RGB + ",crop=" + width + ":1:0:" + y);
    assert.equal(raw.length, frames.length * width * 3, "marker row count");
    for (const { index, row } of frames) {
      const pixel = (x) => {
        const offset = (index * width + x) * 3;
        return Array.from(raw.subarray(offset, offset + 3));
      };
      for (const x of upright ? [80, width - 80] : [80]) {
        const red = x === 80 && y === top;
        // The white bar is painted over the red patch in source frames 4–6.
        // For those frames, verify the covered pixel and a visible part of the patch.
        const covered = red && row[x * 3] >= high;
        if (covered) assert(pixel(x).every((v) => v >= high), "marker occlusion at frame " + index);
        const probeX = covered ? 130 : x;
        const rgb = pixel(probeX);
        assert.equal(colorClass(rgb, "R"), red, "red marker at " + probeX + "," + y + " frame " + index + ": " + rgb);
      }
    }
  }
}

const audioProbe = (file) => probe(file, "-select_streams", "a:0", "-show_streams").streams?.[0];
const pcmCache = new Map();
function pcm(file, channels = 1) {
  const key = file + "#" + channels;
  if (!pcmCache.has(key)) {
    const raw = run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-i", file, "-map", "0:a:0",
      "-af", "aresample=48000:first_pts=0", "-ar", "48000", "-ac", String(channels), "-f", "f32le", "-"]);
    assert(raw.length && raw.length % (4 * channels) === 0, "invalid PCM length");
    pcmCache.set(key, Array.from({ length: channels }, (_, c) => {
      const samples = new Float32Array(raw.length / (4 * channels));
      for (let i = 0; i < samples.length; i++) samples[i] = raw.readFloatLE((i * channels + c) * 4);
      return samples;
    }));
  }
  return pcmCache.get(key);
}
function samplesBetween(samples, start, end) {
  const first = Math.round(start * 48000);
  const last = Math.round(end * 48000);
  assert(first >= 0 && last > first && last <= samples.length, "PCM does not cover " + start + "–" + end + " s");
  return samples.subarray(first, last);
}
function dbfs(samples) {
  let power = 0;
  for (const sample of samples) power += sample * sample;
  return 10 * Math.log10(power / samples.length);
}
function rmsWindows(file, windows) {
  const [mono] = pcm(file);
  for (const [start, end, threshold, direction] of windows) {
    const actual = dbfs(samplesBetween(mono, start, end));
    assert(direction === "above" ? actual > threshold : actual < threshold,
      "RMS " + actual + " dBFS at " + start + "–" + end + " s, expected " + direction + " " + threshold);
  }
}
function frequency(samples, start, end) {
  const block = samplesBetween(samples, start, end);
  let first = -1;
  let last = -1;
  let crossings = 0;
  for (let i = 1; i < block.length; i++) {
    if (block[i - 1] <= 0 && block[i] > 0) {
      const position = i - block[i] / (block[i] - block[i - 1]);
      if (first < 0) first = position;
      last = position;
      crossings++;
    }
  }
  assert(crossings > 1, "no measurable tone in " + start + "–" + end + " s");
  return 48000 * (crossings - 1) / (last - first);
}
function chirp(file) {
  assert.equal(audioProbe(file)?.channels, 2, "chirp must retain both channels");
  const [left, right] = pcm(file, 2);
  const spec = V.audio.chirp;
  for (const [start, end, hz] of spec.frequencies) {
    near(frequency(left, start, end), hz, hz * spec.relativeTolerance, "left tone " + start + " s");
  }
  let descending = 0;
  const half = spec.blockSec / 2;
  for (let i = 0; i < spec.blocks; i++) {
    const start = spec.start + i * spec.blockSec;
    if (frequency(left, start + half, start + 2 * half) < frequency(left, start, start + half)) descending++;
  }
  assert(descending >= spec.minDescending, "descending chirp blocks: " + descending + "/" + spec.blocks);
  near(frequency(right, spec.start, spec.start + spec.blocks * spec.blockSec),
    spec.rightHz, spec.rightHz * spec.rightTolerance, "right tone");
}
const isKey = ({ flags }) => flags?.includes("K");
function checkFixtures() {
  const F = V.fixtures;
  const fixture = (spec) => path.join(fixtureDir, spec.file);
  for (const name of F.freezeFiles) assert(fs.statSync(path.join(fixtureDir, name)).size > 0, "empty " + name);
  const longGop = video(fixture(F.longGop));
  assert.equal(longGop.packets.length, F.longGop.frames, "long-GOP packet count");
  assert.equal(longGop.packets.filter(isKey).length, 1, "long-GOP keyframe count");
  assert(longGop.packets.some((p) => Number(p.pts_time) !== Number(p.dts_time)), "long-GOP has no reordered packets");
  const chirpFile = fixture(F.chirp);
  const audio = audioProbe(chirpFile);
  assert.equal(audio?.channels, 2, "fixture chirp channels");
  assert.equal(Number(audio.sample_rate), F.chirp.sampleRate, "fixture chirp sample rate");
  near(Number(audio.duration), F.chirp.durationSec, T.durationToleranceSec, "fixture chirp duration");
  const [left] = pcm(chirpFile, 2);
  for (const [time, hz] of F.chirp.frequencies) {
    near(frequency(left, time - 0.05, time + 0.05), hz, hz * 0.05, "fixture chirp " + time + " s");
  }
  const hlg = video(fixture(F.hlg)).stream;
  assert.equal(hlg.color_transfer, F.hlg.transfer, "HLG transfer");
  assert.equal(hlg.color_primaries, "bt2020", "HLG primaries");
  assert.equal(hlg.color_space, "bt2020nc", "HLG matrix");
  assert.equal(hlg.codec_name, "h264", "HLG codec");
  assert.equal(hlg.pix_fmt, "yuv420p", "HLG pixel format");
  assert(!audioProbe(fixture(F.hlg)), "HLG fixture must have no audio");
  assert.deepEqual(video(fixture(F.large)).size, [F.large.width, F.large.height], "1440 fixture dimensions");
  assert.equal(probe(fixture(F.large), "-select_streams", "v:0", "-count_frames", "-show_entries",
    "stream=nb_read_frames").streams[0]?.nb_read_frames, String(F.large.frames), "1440 fixture frame count");
  assert(!audioProbe(fixture(F.large)), "1440 fixture must have no audio");

  const file = fixture(F.long);
  const { size, stream, packets } = video(file);
  assert.deepEqual(size, [F.long.width, F.long.height], "60-second fixture dimensions");
  assert.equal(packets.length, F.long.frames, "60-second fixture packets");
  assert(stream.has_b_frames > 0, "60-second fixture has no B-frames");
  assert.deepEqual(packets.flatMap((p, i) => isKey(p) ? [i] : []),
    Array.from({ length: F.long.frames / F.long.framesPerKey }, (_, i) => i * F.long.framesPerKey), "60-second fixture GOPs");
  near(Number(stream.duration), F.long.durationSec, T.durationToleranceSec, "60-second fixture duration");
  const frames = scan(file);
  assert.equal(frames.length, F.long.frames, "60-second fixture decoded frames");
  for (const n of F.long.probeFrames) {
    near(center(frames[n]), n + V.bar.offset, 1, "fixture frame " + n);
    near(frames[n].pts, n / V.frame.fps, T.ptsToleranceSec, "fixture PTS " + n);
  }
  rmsWindows(file, V.audio.longForward);
}
function checkRetainedProbe() {
  const spec = V.fixtures.probe;
  const retained = path.join(fixtureDir, spec.file);
  assert.equal(createHash("sha256").update(fs.readFileSync(retained)).digest("hex"), spec.sha256, "retained 12-second probe hash");
  const retainedVideo = video(retained);
  assert.equal(retainedVideo.packets.length, spec.frames, "retained probe packets");
  assert.equal(retainedVideo.packets.filter(isKey).length, 1, "retained probe sync samples");
  near(Number(retainedVideo.stream.duration), 12, T.durationToleranceSec, "retained probe duration");
}

function checkResult(result, file) {
  assert.equal(path.basename(decodeURIComponent(result?.uri ?? "")), file, "result URI");
  assert(Number.isFinite(result.durationSec) && result.durationSec > 0, "invalid result duration");
}
function checkAttempt(spec, attempt, name) {
  const filename = derive(name);
  assert(!attempt?.error && attempt?.output === filename && attempt.fileExists, "missing successful attempt: " + JSON.stringify(attempt));
  checkResult(attempt.result, filename);
  assert.equal(attempt.result.frameCount, spec.frames, "result frame count");
  near(attempt.result.durationSec, duration(spec), 1e-6, "result duration");
  assert(Number.isFinite(attempt.elapsedMs) && attempt.elapsedMs >= 0, "missing elapsed time");
  if (spec.maxElapsedSec !== undefined) {
    console.error(name + " elapsed: " + (attempt.elapsedMs / 1000).toFixed(3) + " s");
    assert(attempt.elapsedMs <= spec.maxElapsedSec * 1000, "elapsed time exceeds " + spec.maxElapsedSec + " s");
  }
  const file = path.join(dir, filename);
  const { stream, size, packets } = video(file);
  const long = spec.bars === "long";
  assert.deepEqual(size, long ? [V.fixtures.long.width, V.fixtures.long.height] : clockSize, "display dimensions");
  assert.equal(stream.codec_name, "h264");
  assert.equal(stream.pix_fmt, "yuv420p");
  assert.equal(stream.has_b_frames, 0);
  near(Number(stream.start_time), 0, 0, "video start");
  near(Number(stream.duration), duration(spec), T.durationToleranceSec, "video duration");
  assert.equal(packets.length, spec.frames, "packet count");
  assert(isKey(packets[0]), "first video packet is not a keyframe");
  let lastKey = 0;
  for (const [k, p] of packets.entries()) {
    const pts = Number(p.pts_time);
    const nominal = k / V.frame.fps;
    let expected = nominal;
    if (Array.isArray(spec.pts)) expected = spec.pts[k];
    if (spec.pts === "trim") expected = k === 0 ? 0 : 0.016633 + (k - 1) / V.frame.fps;
    if (spec.pts === "short") expected = k === 0 ? 0 : 2 + nominal;
    near(pts, expected, T.ptsToleranceSec, "packet " + k + " PTS");
    if (isKey(p)) {
      const gap = pts - lastKey;
      if (spec.pts !== "short") {
        assert(gap <= T.maxKeyGapSec + T.ptsToleranceSec, "keyframe gap " + gap + " s");
      }
      lastKey = pts;
    }
  }
  // RV-DV-07 holds its first sample for over two seconds on purpose.
  if (spec.pts !== "short") {
    assert(duration(spec) - lastKey <= T.maxKeyGapSec + T.ptsToleranceSec, "final GOP exceeds one second");
  }
  const frames = scan(file);
  assert.equal(frames.length, spec.frames, "decoded frames");
  if (spec.bars) {
    const lastSource = spec.lastSourceFrame ?? spec.frames - 1;
    for (const k of spec.probeFrames ?? frames.keys()) {
      const expected = Array.isArray(spec.bars) ? spec.bars[k] : long ? lastSource - k + V.bar.offset : X(lastSource - k);
      near(center(frames[k]), expected, long ? V.bar.longTolerance : V.bar.tolerance, "frame " + k + " bar");
    }
  }
  if (spec.red) verifyMarker(file, spec.upright);
  if (spec.bt709) {
    assert.deepEqual([stream.color_range, stream.color_space, stream.color_transfer, stream.color_primaries],
      ["tv", "bt709", "bt709", "bt709"], "BT.709 tags");
  }
  if (spec.audio === "none") assert(!audioProbe(file), "unexpected audio track");
  else if (spec.audio === "chirp") chirp(file);
  else if (spec.audio) rmsWindows(file, V.audio[spec.audio]);
  return packets;
}
function noOutput(filename, filesAfter) {
  assert(!filesAfter.includes(filename) && !fs.existsSync(path.join(dir, filename)), "unexpected output " + filename);
}
const direct = (name) => V.directCases.find((entry) => entry.name === name);
function checkDirect(spec) {
  if (spec.id === "RV-DV-14") checkRetainedProbe();
  const data = log(spec.name);
  const filename = derive(spec.name);
  assert(!data.error, JSON.stringify(data.error));
  if (spec.repeat) {
    const base = direct(spec.repeat);
    assert.equal(data.attempts?.length, 2, "repeat attempt count");
    const second = spec.name + "_2";
    const a = checkAttempt(base, data.attempts[0], spec.name);
    const b = checkAttempt(base, data.attempts[1], second);
    assert.deepEqual(a.map((p) => p.pts_time), b.map((p) => p.pts_time), "repeat packet timestamps");
    const secondFrames = scan(path.join(dir, derive(second)));
    scan(path.join(dir, filename)).forEach((f, i) =>
      near(center(f), center(secondFrames[i]), spec.barTolerance, "repeat frame " + i));
    return;
  }
  if (!spec.error) {
    checkAttempt(spec, data.primary, spec.name);
    return;
  }
  assert.equal(data.primary?.error?.code, spec.error, JSON.stringify(data.primary));
  assert(!data.primary.result && data.primary.output === filename, "unexpected result or attempt output");
  if (spec.existingContent !== undefined) {
    assert(data.existingUnchanged && data.primary.fileExists && data.filesAfter.includes(filename), "existing-output sentinel changed");
    assert.equal(fs.readFileSync(path.join(dir, filename), "utf8"), spec.existingContent, "downloaded sentinel changed");
  } else {
    assert.equal(data.primary.fileExists, false, "error left a published file");
    noOutput(filename, data.filesAfter);
  }
  if (spec.cancelAfterMs !== undefined || spec.busyWith) {
    assert.equal(data.cancelledWhilePending, true, "primary request settled before cancel");
    assert(!data.cancelError, JSON.stringify(data.cancelError));
  }
  if (spec.retry) checkAttempt(direct(spec.retry), data.retry, spec.name + "_retry");
  if (spec.busyWith) {
    const probeName = spec.name + "_probe";
    assert.equal(data.busy?.export?.error?.code, spec.busyError, "concurrent export");
    assert.equal(data.busy?.reverse?.error?.code, spec.busyError, "concurrent reverse");
    assert(!data.busy.export.result && !data.busy.reverse.result && !data.busy.reverse.fileExists, "busy probe published a result");
    noOutput(out(probeName), data.filesAfter);
    noOutput(derive(probeName), data.filesAfter);
  }
}

function checkFreezeReference(file, id) {
  const reference = freeze.cases.find((entry) => entry.id === id);
  const rgb = (time, check) => patch(file, frameAt(file, time), check.x, check.y);
  assert(reference?.checks?.length, "missing freeze reference " + id);
  for (const check of reference.checks) {
    if (check.type === "held") {
      const points = [...check.times.map((t) => frameAt(file, t)), ...scan(file).filter((f) => f.t >= check.from - T.ptsToleranceSec)];
      const centers = points.map((f) => center(f));
      const expected = check.barX.reduce((best, x) => Math.abs(x - centers[0]) < Math.abs(best - centers[0]) ? x : best);
      for (const x of centers) near(x, expected, check.tol, id + " held bar");
      near(Math.max(...centers), Math.min(...centers), freeze.tolerance.stabilityPx, id + " held stability");
    } else if (check.type === "color") {
      for (const t of check.times) near(maxDiff(rgb(t, check), check.rgb), 0, check.tol, id + " color @ " + t);
    } else if (check.type === "colorPair") {
      near(maxDiff(rgb(check.a, check), rgb(check.b, check)), 0, check.tol, id + " color pair");
    } else {
      assert.fail("unknown freeze reference check " + check.type);
    }
  }
}
function checkExport(spec) {
  const file = output(spec.name);
  const data = log(spec.name);
  assert(!data.error, JSON.stringify(data.error));
  checkResult(data.result, out(spec.name));
  assert.equal(data.planVersion, spec.version, "plan version");
  assert.equal(data.requests?.length, spec.requests, "builder reverse requests");
  assert.equal(data.stages?.length, spec.requests, "native reverse stages");
  for (const [i, request] of data.requests.entries()) {
    const filename = derive(i === 0 ? spec.name : spec.name + "_" + (i + 1));
    const stage = data.stages[i];
    assert(!stage.error && stage.output === filename && stage.fileExists, "failed reverse stage " + i);
    checkResult(stage.result, filename);
    near(stage.result.durationSec, duration(request), 1e-6, "stage duration");
    assert(stage.result.frameCount > 0, "stage returned no frames");
    noOutput(filename, data.filesAfter);
  }
  assert.deepEqual(video(file).size, clockSize, "export dimensions");
  const [rate, divisor] = video(file).stream.r_frame_rate.split("/").map(Number);
  near(rate / divisor, V.frame.fps, 0.1, "export fps");
  const frames = scan(file);
  const n = (t) => nOf(center(frameAt(file, t)));
  if (spec.durationSec !== undefined) {
    near(Number(video(file).stream.duration), spec.durationSec, spec.durationToleranceSec ?? T.durationToleranceSec, "export duration");
  }
  for (const [t, expected] of spec.played ?? []) {
    const f = frameAt(file, t);
    const active = (spec.clips ?? []).find((c) => {
      const len = ((c.trimEnd ?? 3) - (c.trimStart ?? 0)) / (c.speed ?? 1);
      return t >= (c.timelineOffset ?? 0) - T.ptsToleranceSec && t < (c.timelineOffset ?? 0) + len + T.ptsToleranceSec;
    });
    const shift = active && Math.abs(t - f.t) > T.ptsToleranceSec
      ? Math.round((t - f.t) * V.frame.fps * (active.speed ?? 1)) * (active.isReversed ? 1 : -1)
      : 0;
    near(nOf(center(f)), expected + shift, 1, "n(" + t + ")");
  }
  if (spec.nonIncreasing) {
    const sequence = frames.map((f) => nOf(center(f)));
    assert(sequence.every((value, i) => i === 0 || value <= sequence[i - 1]), "source frame number increases");
  }
  if (spec.sameFrameCountAs) assert.equal(frames.length, scan(output(spec.sameFrameCountAs)).length, "control frame count");
  if (spec.blankBefore !== undefined) {
    const blank = frames.filter(({ t }) => t < spec.blankBefore - T.ptsToleranceSec);
    assert(blank.length, "no frames in leading gap");
    const pixels = rawVideo(file, RGB + ",scale=64:36:flags=area", ["-frames:v", String(blank.length)]);
    assert.equal(pixels.length, blank.length * 64 * 36 * 3, "leading gap frame count");
    assert(pixels.every((value) => value <= low), "leading gap is not black");
  }
  if (spec.minimumSourceFrame !== undefined) {
    for (const f of frames.filter(({ t }) => t >= (spec.blankBefore ?? 0) - T.ptsToleranceSec)) {
      assert(nOf(center(f)) >= spec.minimumSourceFrame, "source frame below minimum at " + f.t + " s");
    }
  }
  if (spec.held) {
    const checks = spec.held.times.map((t) => frameAt(file, t));
    if (spec.held.from !== undefined) checks.push(...frames.filter((f) => f.t >= spec.held.from - T.ptsToleranceSec));
    for (const f of checks) near(center(f), spec.held.bar, V.bar.tolerance, "held bar @ " + f.t);
  }
  if (spec.freezeReference) checkFreezeReference(file, spec.freezeReference);
  if (spec.delta) {
    const [a, b, delta, tolerance] = spec.delta;
    near(n(b) - n(a), delta, tolerance, "source frame delta");
  }
  if (spec.textCheck) {
    const { times, point, class: expected } = spec.textCheck;
    for (const t of times) {
      const rgb = patch(file, frameAt(file, t), ...point);
      assert(colorClass(rgb, expected), "text patch @ " + t + " s: " + rgb);
    }
  }
  for (const [t, expected] of spec.fade ?? []) {
    const f = frameAt(file, t);
    const bars = barRuns(f.row, 60);
    assert.equal(bars.length, expected.length, "bar count @ " + t);
    for (const [i, x] of expected.entries()) {
      near(bars[i], x, V.bar.tolerance, "fade bar @ " + t);
      const rgb = patch(file, f, Math.round(x), V.bar.row);
      assert(rgb.every((v) => expected.length === 2 ? v >= 60 && v <= 195 : v >= high),
        "fade brightness @ " + t + " x=" + x + ": " + rgb);
    }
  }
}
function audioEdge(file, spec, end) {
  assert.equal(spec.sampleRate, 48000, "audio comparison sample rate");
  const [mono] = pcm(file);
  const window = Math.round(spec.sampleRate * spec.windowSec);
  let edge;
  for (let i = 0; i + window <= mono.length; i += window) {
    if (dbfs(mono.subarray(i, i + window)) <= spec.thresholdDb) continue;
    if (!end) return i / spec.sampleRate;
    edge = (i + window) / spec.sampleRate;
  }
  assert(edge !== undefined, "no active audio window in " + path.basename(file));
  return edge;
}
function checkComparison(spec) {
  const reversed = output(spec.reverse);
  const control = spec.control && output(spec.control);
  if (spec.type === "color") {
    const index = spec.sourceFrame;
    const frameFor = (file, nominal) => {
      const candidates = scan(file).filter((f) => Math.abs(center(f) - X(index)) <= V.bar.tolerance);
      assert(candidates.length, "missing source frame " + index + " in " + path.basename(file));
      return candidates.reduce((best, f) => Math.abs(f.t - nominal) < Math.abs(best.t - nominal) ? f : best);
    };
    const a = frameFor(reversed, (89 - index) / V.frame.fps);
    const b = frameFor(control, index / V.frame.fps);
    for (const [x, y] of spec.points) {
      near(maxDiff(patch(reversed, a, x, y), patch(control, b, x, y)), 0, spec.tolerance, "RGB difference at " + x + "," + y);
    }
  } else if (spec.type === "audioSync") {
    const off = audioEdge(reversed, spec, true);
    const on = audioEdge(control, spec, false);
    console.error("RV-DV-31 t_off=" + off.toFixed(3) + " s t_on=" + on.toFixed(3) + " s");
    near(off, on, spec.toleranceSec, "reverse audio end versus control onset");
  } else {
    assert.equal(spec.type, "audio", "unknown comparison");
  }
  if (spec.audio) rmsWindows(reversed, V.audio[spec.audio]);
}
function checkLogs() {
  const entries = fs.readdirSync(dir);
  const expected = [...V.directCases, ...V.exportCases].map(({ name }) => "log_" + name + ".json");
  const logs = new Set([...expected, ...entries.filter((name) => /^log_.*\.json$/.test(name))]);
  const media = new Set(V.exportCases.map(({ name }) => out(name)));
  for (const spec of V.directCases) {
    if (!spec.error || spec.existingContent !== undefined) media.add(derive(spec.name));
    if (spec.retry) media.add(derive(spec.name + "_retry"));
    if (spec.repeat) media.add(derive(spec.name + "_2"));
  }
  const errors = [];
  for (const name of logs) {
    try {
      const data = readJson(path.join(dir, name));
      assert.equal(V.capabilities.length, 14, "expected capabilities vector");
      assert(Array.isArray(data.capabilities), "missing capabilities");
      assert.deepEqual([...data.capabilities].sort(), [...V.capabilities].sort(), "capabilities");
      assert.equal(data.renderFrameVersion, V.renderFrameVersion, "renderFrameVersion");
      assert.equal(data.reverseVersion, V.reverseVersion, "reverseVersion");
      for (const list of ["tempAfter", "filesAfter"]) {
        assert(Array.isArray(data[list]) && data[list].every((file) => typeof file === "string" && !isTemp.test(file)), list + ": " + JSON.stringify(data[list]));
      }
    } catch (error) {
      errors.push(name + ": " + error.message);
    }
  }
  errors.push(...entries.filter((name) => isTemp.test(name)).map((name) => "leftover " + name));
  errors.push(...entries.filter((name) => /^(derived_|out_)/.test(name) && !media.has(name))
    .map((name) => "unexpected case output " + name));
  assert(!errors.length, errors.join("\n"));
}

let failed = false;
function gate(id, cases, check) {
  const failures = [];
  if (!cases.length) failures.push("missing gate vectors");
  for (const entry of cases) {
    try { check(entry); }
    catch (error) { failures.push((entry.name ? entry.name + ": " : "") + error.message); }
  }
  console.log(id + (failures.length ? " FAIL" : " PASS"));
  for (const reason of failures) console.error(id + " " + reason);
  failed ||= failures.length > 0;
}
const idOf = (n) => "RV-DV-" + String(n).padStart(2, "0");
gate("F-R", [{}], checkFixtures);
if (fixtureOnly !== "true") {
  for (let n = 1; n <= 14; n++) gate(idOf(n), V.directCases.filter((entry) => entry.id === idOf(n)), checkDirect);
  for (let n = 21; n <= 29; n++) gate(idOf(n), V.exportCases.filter((entry) => entry.id === idOf(n)), checkExport);
  for (let n = 30; n <= 32; n++) {
    gate(idOf(n), V.comparisons.filter((entry) => entry.id === idOf(n)), (spec) => {
      if (spec.control) {
        const control = V.exportCases.find((entry) => entry.name === spec.control);
        assert(control, "missing control case");
        checkExport(control);
      }
      checkComparison(spec);
    });
  }
  gate("RV-DV-LOG", [{}], checkLogs);
}
process.exitCode = failed ? 1 : 0;
NODE
