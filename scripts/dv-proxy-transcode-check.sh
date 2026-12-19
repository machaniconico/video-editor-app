#!/usr/bin/env bash
# Exercise the Metro development build's dv-export?set=proxy route on Android or iOS.
# DV_IOS_DEVICE defaults to booted.
set -euo pipefail
if [[ $# != 1 || ( $1 != --android && $1 != --ios ) ]]; then
  echo "usage: $0 --android | --ios" >&2
  exit 2
fi
device_tool=adb
if [[ $1 == --ios ]]; then
  device_tool=xcrun
fi
for tool in "$device_tool" node ffmpeg ffprobe; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 2; }
done

exec node - "$1" <<'NODE'
"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const ios = process.argv[2] === "--ios";
const device = ios ? process.env.DV_IOS_DEVICE || "booted" : "emulator-5554";
const app = "space.manus.video.editor.app.t20260214001357";
const fixture = randomBytes(6).toString("hex");
const remote = `files/dv-proxy/${fixture}`;
const cache = ios ? "Library/Caches" : "cache";
let iosDocuments;
let iosCache;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-proxy-"));
const local = (name) => path.join(dir, name);
const cases = [
  ["PX-DV-01", "balanced", "av.mp4", [1280, 720], 1],
  ["PX-DV-02", "fast", "av.mp4", [854, 480], 1],
  ["PX-DV-03", "portrait", "rotated.mp4", [720, 1280], 0],
  ["PX-DV-04", "silent", "silent.mp4", [1280, 720], 0],
  ["PX-DV-05", "cancel", "long.mp4", [1280, 720], 0],
];

function run(tool, args, options = {}) {
  const result = spawnSync(tool, args, { timeout: 120_000, maxBuffer: 128 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${tool} ${args[0]}: ${result.error?.message || String(result.stderr).trim() || result.status}`);
  }
  return result.stdout;
}
const adb = (args, options) => run("adb", ["-s", device, ...args], options);
const shell = (command, options) => adb(["shell", "-T", command], options);
const simctl = (command, ...args) => run("xcrun", ["simctl", command, device, ...args]);
const ffmpeg = (...args) => run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", ...args]);

function probe(file) {
  const { streams, format } = JSON.parse(run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]));
  const video = streams.find((stream) => stream.codec_type === "video");
  assert(video, `${file}: missing video stream`);
  const rotation = video.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0;
  const coded = [video.width, video.height];
  const display = Math.abs(rotation) % 180 === 90 ? [video.height, video.width] : coded;
  const duration = Number(format.duration);
  const bytes = Number(format.size);
  assert(duration > 0 && bytes > 0, `${file}: invalid duration or size`);
  return { coded, display, rotation, duration, bytes, fps: video.avg_frame_rate,
    audio: streams.filter((stream) => stream.codec_type === "audio").length };
}

function makeFixtures() {
  const picture = "testsrc2=size=1920x1080:rate=30";
  const encode = ["-c:v", "libx264", "-threads", "4", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
  ffmpeg("-f", "lavfi", "-i", picture, "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000",
    "-t", "3", ...encode, "-c:a", "aac", local("av.mp4"));
  ffmpeg("-i", local("av.mp4"), "-an", "-c:v", "copy", local("silent.mp4"));
  ffmpeg("-display_rotation", "90", "-i", local("silent.mp4"), "-c:v", "copy", local("rotated.mp4"));
  ffmpeg("-f", "lavfi", "-i", picture, "-t", "20", ...encode, local("long.mp4"));
  for (const [file, audio, rotation] of [["av.mp4", 1, 0], ["silent.mp4", 0, 0], ["rotated.mp4", 0, 90], ["long.mp4", 0, 0]]) {
    const input = probe(local(file));
    assert.deepEqual(input.coded, [1920, 1080], file);
    assert.equal(input.fps, "30/1", file);
    assert.equal(input.audio, audio, file);
    assert.equal(input.rotation, rotation, file);
    if (ios) {
      fs.copyFileSync(local(file), path.join(iosDocuments, file));
    } else {
      const bytes = fs.readFileSync(local(file));
      shell(`run-as ${app} sh -c 'cat > ${remote}/${file}'`, { input: bytes });
      assert(adb(["exec-out", "run-as", app, "cat", `${remote}/${file}`]).equals(bytes), `${file}: upload mismatch`);
    }
  }
}

function readLog(logName) {
  if (!ios) {
    const logPath = `${remote}/${logName}`;
    return shell(`run-as ${app} sh -c 'if [ -s ${logPath} ]; then cat ${logPath}; fi'`);
  }
  try {
    return fs.readFileSync(path.join(iosDocuments, logName));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function runCase(name) {
  const uri = `manus20260214001357://dv-export?set=proxy&run=${name}&fixture=${fixture}`;
  if (ios) {
    simctl("openurl", uri);
  } else {
    const launch = shell(`am start -W -a android.intent.action.VIEW -d '${uri}' ${app}`).toString();
    assert(launch.includes("Status: ok"), launch.trim());
  }
  const logName = `log_${name}.json`;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const data = readLog(logName);
    if (data?.length) {
      let log;
      try { log = JSON.parse(data); } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        await sleep(200);
        continue;
      }
      fs.writeFileSync(local(logName), data);
      return log;
    }
    await sleep(200);
  }
  throw new Error(`no ${logName} from the development build within 120 seconds`);
}

const metrics = (value) => `${value.display.join("x")} ${value.duration.toFixed(3)}s ${value.bytes}B audio=${value.audio}`;

function checkFiles(attempt, name, retry = false) {
  const expectedJob = new RegExp(`^proxy_dv_${name}_[0-9]+${retry ? "_retry" : ""}$`);
  assert(expectedJob.test(attempt.jobId) && attempt.output === `${attempt.jobId}.mp4`, "invalid job or file name");
  const names = ios ? fs.readdirSync(iosCache) : shell(`run-as ${app} ls -a cache`).toString().split(/\s+/);
  const partial = `${attempt.jobId}.partial.mp4`;
  assert(!attempt.partialExists && !names.includes(partial), `leftover partial ${partial}`);
  const exists = names.includes(attempt.output);
  assert.equal(exists, Boolean(attempt.result), `unexpected cache state for ${attempt.output}`);
  assert.equal(attempt.outputExists, exists, `${ios ? "iOS" : "Android"} log and cache disagree`);
}

function checkOutput(attempt, display, audio) {
  assert(attempt.result, `native ${attempt.error?.code}: ${attempt.error?.message}`);
  assert(attempt.result.uri.endsWith(`/${cache}/${attempt.output}`), "native result points to a different output");
  if (ios) {
    fs.copyFileSync(path.join(iosCache, attempt.output), local(attempt.output));
  } else {
    const bytes = adb(["exec-out", "run-as", app, "cat", `cache/${attempt.output}`]);
    fs.writeFileSync(local(attempt.output), bytes);
  }
  const value = probe(local(attempt.output));
  console.log(`  ${attempt.output} ${metrics(value)} native_sizeBytes=${attempt.result.sizeBytes}`);
  assert.equal(attempt.result.sizeBytes, value.bytes, "native sizeBytes disagrees with ffprobe");
  assert.deepEqual(value.display, display, "display dimensions");
  assert.equal(value.audio, audio, "audio track count");
  return value;
}

async function main() {
  console.log(`PX-DV evidence: ${dir}`);
  if (ios) {
    const container = simctl("get_app_container", app, "data").toString().trim();
    assert(path.isAbsolute(container), "unexpected iOS app data path");
    iosDocuments = path.join(container, "Documents", "dv-proxy", fixture);
    iosCache = path.join(container, cache);
    fs.mkdirSync(iosDocuments, { recursive: true });
  } else {
    assert.equal(adb(["get-state"]).toString().trim(), "device");
    shell(`run-as ${app} mkdir -p ${remote}`);
  }
  makeFixtures();
  let balancedBytes;
  for (const [id, name, source, display, audio] of cases) {
    try {
      const { id: loggedId, proxyVersion, primary, retry, error } = await runCase(name);
      assert.equal(proxyVersion, 1, error?.message ?? "expected proxyVersion 1");
      assert.equal(loggedId, id);
      checkFiles(primary, name);
      let detail = "";
      if (name === "cancel") {
        assert(!primary.cancelError, JSON.stringify(primary.cancelError));
        assert.equal(primary.error?.code, "E_CANCELLED",
          primary.error ? `expected E_CANCELLED, got ${primary.error.code}: ${primary.error.message}` : "primary completed without cancellation");
        assert.equal(primary.cancelRequested, true, "cancellation was not requested");
        assert(primary.partialBytesAtCancel > 0 || (ios && typeof primary.progressAtCancel === "number" &&
          primary.progressAtCancel > 0 && primary.progressAtCancel < 1), "cancel did not target an active encoder");
        assert.equal(primary.outputExists, false, "cancelled primary must report no output");
        assert.equal(primary.partialExists, false, "cancelled primary must report no partial file");
        const cancelEvidence = primary.partialBytesAtCancel === 0
          ? `at progress=${primary.progressAtCancel}`
          : `after ${primary.partialBytesAtCancel}B written`;
        console.log(`  E_CANCELLED ${cancelEvidence}, output and partial absent`);
        assert(retry, "missing immediate retry");
        checkFiles(retry, name, true);
        checkOutput(retry, [1280, 720], 1);
      } else {
        const value = checkOutput(primary, display, audio);
        if (name === "balanced") {
          const input = probe(local(source));
          const delta = Math.abs(value.duration - input.duration);
          assert(delta <= 0.05 + 1e-9, `duration delta ${delta}s exceeds 0.05s`);
          balancedBytes = value.bytes;
          detail = ` · source ${input.duration.toFixed(3)}s, Δ ${delta.toFixed(3)}s`;
        } else if (name === "fast") {
          ffmpeg("-i", local(primary.output), "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-");
          detail = value.bytes < balancedBytes ? " · smaller than 720 balanced" : " · decoded without errors";
        }
      }
      console.log(`${id} PASS${detail}`);
    } catch (error) {
      throw new Error(`${id} FAIL: ${error.message}`);
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
NODE
