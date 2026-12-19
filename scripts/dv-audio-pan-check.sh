#!/usr/bin/env bash
# Run AP-DV-01..06 using the installed development build and Metro on port 8081.
# Usage: scripts/dv-audio-pan-check.sh --android | --ios | <run-directory>
# DV_IOS_DEVICE defaults to booted.
# Keep the printed run directory to recheck its native exports, plans, and source fixtures offline.
# Exit 0 on pass, 1 on a failed gate, 2 on missing prerequisites or invalid run data.
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: $0 --android | --ios | <run-directory>" >&2
  exit 2
fi
for tool in node ffmpeg ffprobe; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 2; }
done
if [ "$1" = --android ]; then
  command -v adb >/dev/null || { echo "missing tool: adb" >&2; exit 2; }
elif [ "$1" = --ios ]; then
  command -v xcrun >/dev/null || { echo "missing tool: xcrun" >&2; exit 2; }
fi
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

exec node - "$1" "$here/../modules/native-export/test-vectors/audio-pan-v2.json" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const [mode, vectors] = process.argv.slice(2);
const androidDevice = "emulator-5554";
const ios = mode === "--ios";
const device = ios ? process.env.DV_IOS_DEVICE || "booted" : androidDevice;
const appId = "space.manus.video.editor.app.t20260214001357";
const metro = "http://localhost:8081";
const duration = 4;
const sampleRate = 48000;
const windowStart = 1.75;
const windowEnd = 2.75;
const toneHz = 1000;
const amplitude = 0.2;
const muteMax = -60;
const activeMin = -45;
const tolerance = 0.3;
const cases = [
  { name: "stereo_center", source: "stereo", pan: 0 },
  { name: "stereo_left", source: "stereo", pan: -1, id: "AP-DV-01" },
  { name: "stereo_right", source: "stereo", pan: 1, id: "AP-DV-02" },
  { name: "stereo_half", source: "stereo", pan: 0.5, id: "AP-DV-03" },
  { name: "mono_center", source: "mono", pan: 0 },
  { name: "mono_left", source: "mono", pan: -1, id: "AP-DV-04" },
  { name: "stereo_omitted", source: "stereo", id: "AP-DV-05" },
  { name: "stacked_half", source: "stereo", pan: 0.5, id: "AP-DV-06" },
];
const fixtures = ["picture.mp4", "stereo.m4a", "mono.m4a"];
const stackFeatures = ["audio.duck", "audio.eq", "audio.fade", "audio.pan"];
const outputName = (name) => `out_${name}.mp4`;
const db = (rms) => 20 * Math.log10(rms);
const fmt = (value) => value.toFixed(2);
const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
const assert = (condition, message) => { if (!condition) throw new Error(message); };

class GateFailure extends Error {}

function run(tool, args, options = {}) {
  const result = spawnSync(tool, args, { maxBuffer: 32 * 1024 * 1024, timeout: 60_000, ...options });
  if (result.error || result.status !== 0) {
    const reason = result.error?.message || String(result.stderr).trim() || `exit ${result.status}`;
    throw new Error(`${tool} ${args[0]}: ${reason}`);
  }
  return result.stdout;
}

const adb = (args, options) => run("adb", ["-s", device, ...args], options);

function pcm(file, channels, video) {
  const label = path.basename(file);
  const probe = run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,channels,sample_rate",
    "-of", "json", file]);
  const { streams } = JSON.parse(probe);
  const audio = streams.filter((stream) => stream.codec_type === "audio");
  assert(audio.length === 1 && audio[0].channels === channels && Number(audio[0].sample_rate) === sampleRate,
    `${label}: expected one ${sampleRate} Hz audio stream with ${channels} channel(s)`);
  if (video) assert(streams.some((stream) => stream.codec_type === "video"), `${label}: missing video stream`);
  // Decode the stream at its original sample rate and channel layout. A frame is [L, R] for stereo.
  const raw = run("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-map", "0:a:0",
    "-c:a", "pcm_f32le", "-f", "f32le", "-"]);
  const frames = raw.length / (4 * channels);
  assert(Number.isInteger(frames) && Math.abs(frames / sampleRate - duration) < 0.15,
    `${label}: invalid PCM frame count ${frames} for ${duration} s`);
  return raw;
}

function measure(raw, channels, label) {
  const power = Array(channels).fill(0);
  const sine = Array(channels).fill(0);
  const cosine = Array(channels).fill(0);
  const peak = Array(channels).fill(0);
  let difference = 0;
  const first = windowStart * sampleRate;
  const last = windowEnd * sampleRate;
  for (let frame = 0; frame < raw.length / (4 * channels); frame++) {
    for (let channel = 0; channel < channels; channel++) {
      const value = raw.readFloatLE(4 * (frame * channels + channel));
      assert(Number.isFinite(value), `${label}: invalid PCM sample`);
      peak[channel] = Math.max(peak[channel], Math.abs(value));
      if (frame < first || frame >= last) continue;
      const angle = 2 * Math.PI * toneHz * frame / sampleRate;
      power[channel] += value ** 2;
      sine[channel] += value * Math.sin(angle);
      cosine[channel] += value * Math.cos(angle);
    }
    if (channels === 2 && frame >= first && frame < last) {
      difference += (raw.readFloatLE(8 * frame) - raw.readFloatLE(8 * frame + 4)) ** 2;
    }
  }
  const count = last - first;
  return {
    levels: power.map((sum) => db(Math.sqrt(sum / count))),
    tone: sine.map((sum, channel) => 2 * Math.hypot(sum, cosine[channel]) / count),
    peak,
    difference: Math.sqrt(difference / count),
  };
}

function checkFixtures(dir, digests) {
  for (const name of fixtures) {
    assert(digests[name] === hash(path.join(dir, name)), `${name}: source bytes differ from the recorded run`);
  }
  for (const [source, channels] of [["stereo", 2], ["mono", 1]]) {
    const name = `${source}.m4a`;
    const m = measure(pcm(path.join(dir, name), channels, false), channels, name);
    assert(m.peak.every((peak) => peak < 1) && m.tone.every((tone) => Math.abs(tone - amplitude) < 0.02) &&
      m.levels.every((level) => Math.abs(level - db(amplitude / Math.sqrt(2))) < 0.5) &&
      m.difference < 0.005, `${name}: expected an unclipped, in-phase ${toneHz} Hz reference tone`);
  }
}

function judge(entry, levels, results) {
  const [left, right] = levels;
  const center = results.get(`${entry.source}_center`);
  const delta = center?.map((level, channel) => levels[channel] - level);
  const metrics = [`L ${fmt(left)} dBFS`, `R ${fmt(right)} dBFS`, `L-R ${fmt(left - right)} dB`];
  if (delta) metrics.push(`vs center L ${fmt(delta[0])} dB / R ${fmt(delta[1])} dB`);
  const active = (level) => level > activeMin;
  const near = (value, target, margin = tolerance) => Math.abs(value - target) <= margin;
  const result = entry.name.endsWith("_center")
    ? active(left) && active(right) && near(left - right, 0)
    : entry.pan === -1
      ? active(left) && right <= muteMax && near(delta[0], 3.01)
      : entry.pan === 1
        ? active(right) && left <= muteMax && near(delta[1], 3.01)
        : entry.pan === 0.5
          ? active(left) && active(right) && near(left - right, -4.77)
          : delta.every((value) => near(value, 0, 0.1));
  const label = [entry.id, entry.name].filter(Boolean).join(" ");
  console.log(`${label} ${result ? "PASS" : "FAIL"}  ${metrics.join(", ")}`);
  if (!result) throw new GateFailure(`${label}: channel RMS outside the acceptance limits`);
  results.set(entry.name, levels);
}

function checkExport(dir, manifest, entry, results) {
  const file = path.join(dir, outputName(entry.name));
  const log = readJson(path.join(dir, `log_${entry.name}.json`));
  assert(log.runId === manifest.runId && log.jobId === `${manifest.runId}-${entry.name}`,
    `${entry.name}: log belongs to another run`);
  assert(log.result?.uri === `${manifest.deviceUri}/${outputName(entry.name)}` &&
    log.sha256 === hash(file), `${entry.name}: missing native result or stale export`);
  assert(log.authoredPan === entry.pan && log.source === entry.source, `${entry.name}: incorrect case metadata`);
  checkPlan(log.plan, entry, manifest.deviceUri);
  if (entry.name === "stereo_omitted") {
    const center = readJson(path.join(dir, "log_stereo_center.json"));
    assert(JSON.stringify(center.plan) === JSON.stringify(log.plan),
      "AP-DV-05: authored pan 0 and omitted pan produced different wire plans");
  }
  try {
    const stats = measure(pcm(file, 2, true), 2, outputName(entry.name));
    assert(stats.peak.every((peak) => peak < 1), `${entry.name}: clipped exported audio`);
    judge(entry, stats.levels, results);
  } catch (error) {
    if (error instanceof GateFailure) throw error;
    throw new GateFailure(`${entry.id ?? entry.name} FAIL: ${error.message}`);
  }
}

function checkPlan(plan, entry, uri) {
  const featureList = entry.id === "AP-DV-06" ? stackFeatures : entry.pan ? ["audio.pan"] : [];
  const audible = plan.audioLayers.filter((layer) => layer.segments.some((segment) => segment.gain > 0));
  const layer = audible[0];
  const segment = layer?.segments[0];
  assert(plan.output.audioChannels === 2 && plan.output.audioSampleRate === sampleRate &&
    plan.output.durationSec === duration && plan.videoLayers[0]?.segments[0]?.uri === `${uri}/picture.mp4` &&
    audible.length === 1 && layer.segments.length === 1 && segment.uri === `${uri}/${entry.source}.m4a` &&
    layer.pan === (entry.pan || undefined) && plan.version === (featureList.length ? 2 : 1) &&
    JSON.stringify(plan.requires ?? []) === JSON.stringify(featureList),
    `${entry.name}: unexpected wire plan for the audio pan case`);
  if (entry.id === "AP-DV-06") {
    assert(segment.eq && segment.fade && segment.duck, "AP-DV-06: missing EQ, fade, or duck");
  }
}

function makeFixtures(dir) {
  const ffmpeg = (...args) => run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", ...args]);
  ffmpeg("-f", "lavfi", "-i", `color=c=gray:s=320x180:r=30:d=${duration}`,
    "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(dir, "picture.mp4"));
  const tone = `${amplitude}*sin(2*PI*${toneHz}*t)`;
  for (const [source, signal] of [["stereo", `${tone}|${tone}`], ["mono", tone]]) {
    ffmpeg("-f", "lavfi", "-i", `aevalsrc=${signal}:s=${sampleRate}:d=${duration}`,
      "-c:a", "aac", "-b:a", "192k", path.join(dir, `${source}.m4a`));
  }
}

async function connectRuntime(platform, expectedDeviceName) {
  assert(typeof WebSocket === "function", `${platform === "ios" ? "iOS" : "Android"} mode requires Node.js 22 or newer`);
  const response = await fetch(`${metro}/json/list`, { signal: AbortSignal.timeout(5000) });
  assert(response.ok, `Metro inspector returned HTTP ${response.status}`);
  const available = await response.json();
  let targets = available.filter((target) =>
    target.appId === appId && /React Native Bridgeless/.test(target.description));
  if (targets.length > 1) {
    const exactMatches = expectedDeviceName ? targets.filter((target) =>
      target.deviceName === expectedDeviceName || target.title?.includes(`(${expectedDeviceName})`)) : [];
    if (exactMatches.length) {
      targets = exactMatches;
    } else {
      const androidLabel = /Android|emulator|sdk_gphone/i;
      const iosLabel = /\b(?:iOS|iPhone|iPad|Simulator)\b/i;
      targets = targets.filter((target) => {
        const label = `${target.deviceName ?? ""} ${target.title ?? ""}`;
        return platform === "ios" ? iosLabel.test(label) || !androidLabel.test(label) : androidLabel.test(label);
      });
    }
  }
  assert(targets.length === 1, `expected one Metro Hermes target for ${appId}; open the dev build on ${device}. ` +
    `Available targets: ${JSON.stringify(available)}`);
  const url = new URL(targets[0].webSocketDebuggerUrl);
  assert(url.pathname === "/inspector/debug", "unexpected Metro inspector path");
  const socket = new WebSocket(`ws://localhost:8081${url.pathname}${url.search}`);
  let requestId = 0;
  const pending = new Map();
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (error || result.exceptionDetails) {
      request.reject(new Error(error?.message ?? result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text));
    } else {
      request.resolve(result.result.value);
    }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error("Metro inspector connection timed out")); }, 5000);
    socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Metro inspector connection failed")); }, { once: true });
  });
  function evaluate(expression) {
    return new Promise((resolve, reject) => {
      const id = ++requestId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Metro inspector evaluation timed out"));
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    });
  }
  return { evaluate, close: () => socket.close() };
}

async function makePlan(runtime, entry, uri, stack) {
  if (entry.id === "AP-DV-06") {
    stack.output.width = 320;
    stack.output.height = 180;
    stack.videoLayers[0].segments[0].uri = `${uri}/picture.mp4`;
    stack.audioLayers[0].segments[0].uri = `${uri}/stereo.m4a`;
    stack.audioLayers[0].pan = entry.pan;
    return stack;
  }
  const clip = (id, uri, volume) => ({
    id, name: id, sourceUri: uri, duration, trimStart: 0, trimEnd: duration, timelineOffset: 0, speed: 1, volume,
  });
  const track = (id, type, media) => ({ id, type, label: id, clips: [media], isMuted: false, isSolo: false, volume: 1, color: "" });
  const picture = `${uri}/picture.mp4`;
  const video = track("video", "video", clip("picture", picture, 0));
  const audio = track("audio", "audio", clip("tone", `${uri}/${entry.source}.m4a`, 1));
  if (entry.pan !== undefined) audio.pan = entry.pan;
  const project = {
    id: "dv-audio-pan", title: "DV audio pan", videoUri: picture, thumbnailUri: null, duration,
    createdAt: "", updatedAt: "", trimStart: 0, trimEnd: duration, speed: 1, filter: null, bgmTrack: null,
    textOverlay: null, textOverlays: [], aspectRatio: "16:9", frameLayout: "single",
    frameSlots: [], adjustmentLayers: [], tracks: [video, audio],
  };
  // Use the loaded app's builder so an explicit project pan:0 exercises production canonicalization.
  const json = await runtime.evaluate(`(() => {
    const matches = [...__r.getModules()].filter(([, module]) => module.verboseName === "lib/render-plan/build.ts");
    if (matches.length !== 1) throw new Error("Metro has not loaded the render plan builder");
    const { buildRenderPlan } = __r(matches[0][0]);
    return JSON.stringify(buildRenderPlan(${JSON.stringify(project)},
      { quality: "low", customWidth: 320, fps: 30, codec: "h264" }));
  })()`);
  return JSON.parse(json);
}

async function nativeExport(runtime, plan, outputUri, jobId) {
  const key = `globalThis[${JSON.stringify(jobId)}]`;
  try {
    await runtime.evaluate(`(() => {
      const native = globalThis.expo.modules.NativeExport;
      ${key} = "";
      native.export(${JSON.stringify(JSON.stringify(plan))}, ${JSON.stringify(outputUri)}, ${JSON.stringify(jobId)})
        .then((result) => { ${key} = JSON.stringify({ result }); },
          (error) => { ${key} = JSON.stringify({ error: { code: error.code, message: error.message } }); });
      return true;
    })()`);
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const value = await runtime.evaluate(key);
      if (value) return JSON.parse(value);
      await sleep(250);
    }
    throw new Error(`${jobId}: native export did not settle within 120 seconds`);
  } finally {
    await runtime.evaluate(`delete ${key}`).catch(() => {});
  }
}

async function runLive() {
  let appHome;
  let deviceName;
  if (ios) {
    appHome = run("xcrun", ["simctl", "get_app_container", device, appId, "data"]).toString().trim();
    assert(path.isAbsolute(appHome), "unexpected iOS app data path");
    const { devices } = JSON.parse(run("xcrun", ["simctl", "list", "devices", "-j"]));
    const simulator = Object.values(devices).flat().find((d) =>
      device === "booted" ? d.state === "Booted" : d.udid === device || d.name === device);
    deviceName = simulator?.name;
  } else {
    assert(adb(["get-state"]).toString().trim() === "device", `${device} is unavailable`);
    appHome = adb(["shell", "run-as", appId, "pwd"]).toString().trim();
    assert(appHome === `/data/user/0/${appId}` || appHome === `/data/data/${appId}`, "unexpected Android app data path");
  }
  const stack = JSON.parse(readJson(vectors).plans.valid.find(({ id }) => id === "pan_with_eq_fade_duck").plan);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-audio-pan-"));
  const runId = path.basename(dir);
  const relative = `${ios ? "Library/Caches" : "cache"}/${runId}`;
  const deviceDir = path.join(appHome, relative);
  const deviceUri = `file://${deviceDir}`;
  console.log(`AP-DV run directory ${dir}`);
  const runtime = await connectRuntime(ios ? "ios" : "android", deviceName);
  try {
    const capabilities = JSON.parse(await runtime.evaluate(`(() => {
      const native = globalThis.expo?.modules?.NativeExport;
      if (typeof native?.export !== "function") throw new Error("NativeExport is unavailable in the installed app");
      return JSON.stringify(native.capabilities ?? []);
    })()`));
    assert(stackFeatures.every((feature) => capabilities.includes(feature)),
      "the installed NativeExport does not advertise audio.pan, audio.eq, audio.fade and audio.duck");
    await runtime.evaluate(`(() => {
      if (!globalThis.__DEV__) throw new Error("a Metro development build is required");
      return true;
    })()`);
    makeFixtures(dir);
    const digests = Object.fromEntries(fixtures.map((name) => [name, hash(path.join(dir, name))]));
    checkFixtures(dir, digests);
    // mkdir must create a new directory; no prior output can satisfy a case in this run.
    if (ios) fs.mkdirSync(deviceDir);
    else adb(["shell", "run-as", appId, "mkdir", relative]);
    for (const name of fixtures) {
      if (ios) {
        const target = path.join(deviceDir, name);
        fs.copyFileSync(path.join(dir, name), target);
        assert(digests[name] === hash(target), `${name}: iOS upload mismatch`);
      } else {
        adb(["shell", "-T", `run-as ${appId} sh -c 'cat > ${relative}/${name}'`],
          { input: fs.readFileSync(path.join(dir, name)) });
        const remote = adb(["exec-out", "run-as", appId, "cat", `${relative}/${name}`]);
        assert(digests[name] === createHash("sha256").update(remote).digest("hex"), `${name}: Android upload mismatch`);
      }
    }
    const manifest = { device, runId, deviceUri, capabilities, fixtures: digests };
    writeJson(path.join(dir, "run.json"), manifest);
    const results = new Map();
    for (const entry of cases) {
      const plan = await makePlan(runtime, entry, deviceUri, stack);
      checkPlan(plan, entry, deviceUri);
      const jobId = `${runId}-${entry.name}`;
      const name = outputName(entry.name);
      const outputUri = `${deviceUri}/${name}`;
      const log = { runId, jobId, authoredPan: entry.pan, source: entry.source, plan,
        ...await nativeExport(runtime, plan, outputUri, jobId) };
      const logFile = path.join(dir, `log_${entry.name}.json`);
      if (log.result?.uri !== outputUri) {
        writeJson(logFile, log);
        throw new GateFailure(`${entry.id ?? entry.name} FAIL: ${log.error?.code ?? "missing native result"} ${log.error?.message ?? ""}`.trim());
      }
      if (ios) {
        fs.copyFileSync(path.join(deviceDir, name), path.join(dir, name), fs.constants.COPYFILE_EXCL);
      } else {
        const bytes = adb(["exec-out", "run-as", appId, "cat", `${relative}/${name}`]);
        fs.writeFileSync(path.join(dir, name), bytes, { flag: "wx" });
      }
      log.sha256 = hash(path.join(dir, name));
      writeJson(logFile, log);
      checkExport(dir, manifest, entry, results);
    }
  } finally {
    runtime.close();
  }
}

async function main() {
  console.log(`AP-DV per-channel RMS window ${windowStart}–${windowEnd} s`);
  if (mode === "--android" || ios) {
    await runLive();
  } else {
    const manifest = readJson(path.join(mode, "run.json"));
    const validDevice = typeof manifest.deviceUri === "string" && (
      (manifest.deviceUri.endsWith(`/cache/${manifest.runId}`) && manifest.device === androidDevice) ||
      (manifest.deviceUri.startsWith("file:///") && manifest.deviceUri.endsWith(`/Library/Caches/${manifest.runId}`) &&
        typeof manifest.device === "string" && manifest.device.trim().length > 0)
    );
    assert(validDevice && /^dv-audio-pan-[A-Za-z0-9]+$/.test(manifest.runId) &&
      stackFeatures.every((feature) => manifest.capabilities.includes(feature)), "invalid run manifest");
    checkFixtures(mode, manifest.fixtures);
    const results = new Map();
    for (const entry of cases) checkExport(mode, manifest, entry, results);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = error instanceof GateFailure ? 1 : 2;
});
NODE
