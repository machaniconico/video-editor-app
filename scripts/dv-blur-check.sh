#!/usr/bin/env bash
# Checks the five exports and their logs from the dev-only dv-export?set=blur runner.
# The mask-quad.mp4 fixture recipe is in scripts/dv-mask-check.sh.
#   scripts/dv-blur-check.sh <dir>
#   scripts/dv-blur-check.sh --self-test  (blur-v1.json math checks, no media)
# Exit status: 0 all gates pass, 1 a gate fails, 2 usage or missing tools.
set -u

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <dir> | $0 --self-test" >&2
  exit 2
fi

required_tools=(node)
if [ "$1" != "--self-test" ]; then
  [ -d "$1" ] || { echo "not a directory: $1" >&2; exit 2; }
  required_tools+=(ffmpeg ffprobe)
fi
for tool in "${required_tools[@]}"; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 2; }
done

exec node - "${BASH_SOURCE[0]}" "$1" <<'NODE'
"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [scriptPath, input] = process.argv.slice(2);
const width = 1280;
const height = 720;
const frameIndex = 30;
const intensity = 100;
const taps = [1, 6, 15, 20, 15, 6, 1];
const divisor = 4096;
const quadrantCenters = {
  TL: [320, 180], TR: [960, 180], BL: [320, 540], BR: [960, 540],
};

const gaussianStep = (strength, w, h) => strength * Math.min(w, h) / 10000;
const mosaicBlock = (strength, w, h) => Math.max(2, Math.round(strength * Math.min(w, h) / 1000));
const mosaicAxis = (q, block, dim) =>
  Math.min(Math.floor(q / block) * block + Math.floor(block / 2) + 0.5, dim - 0.5);
const mosaicPoint = (x, y, block, w, h) => [mosaicAxis(x, block, w), mosaicAxis(y, block, h)];

// The sampler takes continuous coordinates, with texel centers at i + 0.5.
function bilinear(texelAt, w, h) {
  const axis = (q, dim) => Math.max(0, Math.min(q - 0.5, dim - 1));
  return (x, y) => {
    const u = axis(x, w);
    const v = axis(y, h);
    const left = Math.floor(u);
    const top = Math.floor(v);
    const right = Math.min(left + 1, w - 1);
    const bottom = Math.min(top + 1, h - 1);
    const dx = u - left;
    const dy = v - top;
    const tl = texelAt(left, top);
    const tr = texelAt(right, top);
    const bl = texelAt(left, bottom);
    const br = texelAt(right, bottom);
    return tl.map((c, i) => (1 - dy) * ((1 - dx) * c + dx * tr[i]) + dy * ((1 - dx) * bl[i] + dx * br[i]));
  };
}

function gaussian(sample, x, y, step, channels) {
  const sum = Array(channels).fill(0);
  for (const [j, wy] of taps.entries()) {
    for (const [i, wx] of taps.entries()) {
      const color = sample(x + (i - 3) * step, y + (j - 3) * step);
      color.forEach((c, k) => { sum[k] += c * wx * wy; });
    }
  }
  return sum.map((c) => c / divisor);
}

const maxDelta = (actual, expected) => Math.max(...actual.map((c, i) => Math.abs(c - expected[i])));
const formatRgb = (rgb) => `rgb(${rgb.map((c) => c.toFixed(1)).join(", ")})`;

function selfTest() {
  const vectorPath = path.resolve(path.dirname(scriptPath), "../modules/native-export/test-vectors/blur-v1.json");
  const vectors = JSON.parse(fs.readFileSync(vectorPath, "utf8"));
  assert.deepEqual(taps, vectors.constants.gaussTaps, "Gaussian tap weights");
  assert.equal(divisor, vectors.constants.gaussDenominator, "Gaussian normalization");
  assert(vectors.scalars.length > 0, "Missing scalar vectors");
  for (const { id, mode, intensity, width, height, expected } of vectors.scalars) {
    const scalar = mode === "gaussian" ? gaussianStep : mosaicBlock;
    const actual = scalar(intensity, width, height);
    assert(Math.abs(actual - expected) <= 1e-12, `${id}: expected ${expected}, got ${actual}`);
  }
  assert(vectors.points.length > 0, "Missing Mosaic point vectors");
  for (const { id, x, y, block, width, height, expected } of vectors.points) {
    assert.deepEqual(mosaicPoint(x, y, block, width, height), expected, id);
  }

  // Spot-check the SPEC's opaque pattern at a corner, a fractional step and a partial block.
  const opaque = (x, y) => [(37 * x + 11 * y) % 256, (5 * x + 59 * y) % 256, (x * y + 3 * x + 7 * y) % 256, 255];
  for (const id of ["k_gauss_corner_clamp", "k_gauss_fractional_step", "k_mosaic_partial_last"]) {
    const row = vectors.kernel.find((entry) => entry.id === id);
    assert(row, `Missing kernel vector ${id}`);
    assert.equal(row.pattern, "P_OPAQUE", id);
    const { mode, x, y, intensity, width, height, expected } = row;
    const sample = bilinear(opaque, width, height);
    const actual = mode === "gaussian"
      ? gaussian(sample, x, y, gaussianStep(intensity, width, height), 4)
      : sample(...mosaicPoint(x, y, mosaicBlock(intensity, width, height), width, height));
    assert(maxDelta(actual.map((c) => c / 255), expected) <= 1e-12, `${id}: expected ${expected}, got ${actual.map((c) => c / 255)}`);
  }
}

function report(id, issues) {
  console.log(`${id} ${issues.length ? "FAIL" : "PASS"}`);
  for (const issue of issues) console.error(`  ${id} ${issue}`);
  if (issues.length) process.exitCode = 1;
}

if (input === "--self-test") {
  const issues = [];
  try { selfTest(); } catch (error) { issues.push(error.message); }
  report("BL-DV-SELF", issues);
  process.exit(process.exitCode ?? 0);
}

const dir = path.resolve(input);
const forbiddenTemp = /^(?:NativeExport-|native-export-frame-)|\.partial/;

function logIssues(name) {
  const file = `log_${name}.json`;
  const log = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  assert(log && typeof log === "object" && !Array.isArray(log), `${file}: expected a log object`);
  const issues = [];
  if (log.error != null) issues.push(`export error: ${JSON.stringify(log.error)}`);
  if (!Array.isArray(log.capabilities) || log.capabilities.length !== 19 || !log.capabilities.includes("fx.blur")) {
    issues.push("expected 19 capabilities including fx.blur");
  }
  if (log.renderFrameVersion !== 1) issues.push(`expected renderFrameVersion 1, got ${log.renderFrameVersion}`);
  for (const field of ["filesAfter", "tempAfter"]) {
    if (field === "tempAfter" && log[field] === undefined) continue;
    if (!Array.isArray(log[field]) || log[field].some((entry) => typeof entry !== "string")) {
      issues.push(`${field} must be an array of file names`);
      continue;
    }
    for (const entry of log[field].filter((file) => forbiddenTemp.test(file))) {
      issues.push(`${field} contains a temporary file: ${entry}`);
    }
  }
  return issues.map((issue) => `${file}: ${issue}`);
}

function run(tool, args) {
  const result = spawnSync(tool, args, { maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`${tool} failed: ${result.error?.message || String(result.stderr).trim() || result.signal}`);
  }
  return result.stdout;
}

function decode(name) {
  const file = path.join(dir, `out_${name}.mp4`);
  assert(fs.existsSync(file), `missing ${path.basename(file)}`);
  const probe = run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "stream=width,height", "-of", "json", file]);
  const stream = JSON.parse(probe).streams?.[0];
  assert(stream?.width === width && stream.height === height,
    `${path.basename(file)}: expected ${width}x${height}, got ${stream?.width}x${stream?.height}`);
  const rgb = run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-vf",
    `select=eq(n\\,${frameIndex}),scale=in_color_matrix=bt709:in_range=tv,format=rgb24`,
    "-frames:v", "1", "-f", "rawvideo", "-"]);
  assert.equal(rgb.length, width * height * 3,
    `${path.basename(file)}: frame ${frameIndex} has ${rgb.length} bytes, expected ${width}x${height} RGB24`);
  return rgb;
}

function averageSquare(sample, x, y, size = 4) {
  const sum = [0, 0, 0];
  const edge = (size - 1) / 2;
  for (let dy = -edge; dy <= edge; dy++) {
    for (let dx = -edge; dx <= edge; dx++) {
      sample(x + dx, y + dy).forEach((c, i) => { sum[i] += c; });
    }
  }
  return sum.map((c) => c / (size * size));
}

function frameProbe(rgb) {
  return (x, y, size) => averageSquare((qx, qy) => {
    const offset = (Math.floor(qy) * width + Math.floor(qx)) * 3;
    return [rgb[offset], rgb[offset + 1], rgb[offset + 2]];
  }, x, y, size);
}

const cases = [
  { id: "BL-DV-00", name: "control_quad", probes: [] },
  { id: "BL-DV-01", name: "r_gauss_int_step_clip", probes: [
    [320, 180, "gaussian", 8], [640, 360, "gaussian", 12], [640, 180, "gaussian", 12],
  ] },
  { id: "BL-DV-02", name: "r_mosaic_clip", probes: [[644, 180, "mosaic", 12], [644, 540, "mosaic", 12]] },
  { id: "BL-DV-03", name: "r_gauss_mask_rect", probes: [
    [640, 360, "gaussian", 12], [635, 100, "TL", 10], [645, 100, "TR", 10],
  ] },
  { id: "BL-DV-04", name: "r_mosaic_mask_rect", probes: [[644, 300, "mosaic", 12], [644, 100, "TR", 10]] },
];

function checkPixels(entry, probe, colors) {
  const issues = [];
  const quad = bilinear((x, y) => colors[`${y < height / 2 ? "T" : "B"}${x < width / 2 ? "L" : "R"}`], width, height);
  const step = gaussianStep(intensity, width, height);
  const block = mosaicBlock(intensity, width, height);
  const expected = {
    gaussian: (x, y, size) => averageSquare((qx, qy) => gaussian(quad, qx, qy, step, 3), x, y, size),
    mosaic: (x, y) => averageSquare((qx, qy) => quad(...mosaicPoint(qx, qy, block, width, height)), x, y),
  };
  const expectNear = (actual, target, tolerance, label) => {
    if (!(maxDelta(actual, target) <= tolerance)) {
      issues.push(`${label}: expected ${formatRgb(target)} ±${tolerance}, got ${formatRgb(actual)}`);
    }
  };
  for (const [x, y, mode, tolerance] of entry.probes) {
    const target = expected[mode] ? expected[mode](x, y) : colors[mode];
    expectNear(probe(x, y), target, tolerance, `probe (${x}, ${y}) ${mode}`);
    if (mode === "gaussian" && x === width / 2) {
      // A hard seam and a blurred seam have the same centered mean. Check mixing across the seam
      // within the same probe using the four 2x2 sub-averages.
      for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        const sx = x + dx;
        const sy = y + dy;
        expectNear(probe(sx, sy, 2), expected.gaussian(sx, sy, 2), tolerance,
          `probe (${x}, ${y}) Gaussian 2x2 at (${sx}, ${sy})`);
      }
    }
  }
  if (entry.id === "BL-DV-01") {
    const center = probe(640, 360);
    for (const [quadrant, color] of Object.entries(colors)) {
      if (!(maxDelta(center, color) > 20)) {
        issues.push(`probe (640, 360): ${formatRgb(center)} must differ by more than 20 from ${quadrant} ${formatRgb(color)}`);
      }
    }
  }
  if (entry.id === "BL-DV-02") {
    expectNear(probe(644, 180), probe(610, 180), 4, "same-block probes (644, 180) and (610, 180)");
  }
  return issues;
}

let colors;
for (const entry of cases) {
  const { id, name } = entry;
  const issues = [];
  try { issues.push(...logIssues(name)); } catch (error) { issues.push(error.message); }
  try {
    const probe = frameProbe(decode(name));
    if (id === "BL-DV-00") {
      colors = Object.fromEntries(Object.entries(quadrantCenters).map(([quadrant, point]) => [quadrant, probe(...point)]));
    } else if (colors) {
      issues.push(...checkPixels(entry, probe, colors));
    } else {
      issues.push("control_quad frame unavailable for pixel comparisons");
    }
  } catch (error) { issues.push(error.message); }
  report(`${id} ${name}`, issues);
}

report("BL-DV-LOG", fs.readdirSync(dir).filter((file) => forbiddenTemp.test(file))
  .map((file) => `temporary file in the run directory: ${file}`));
NODE
