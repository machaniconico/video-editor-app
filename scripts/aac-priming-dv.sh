#!/usr/bin/env bash
# Checks the Android AAC priming SPEC (.omc/plans/android-aac-priming-spec.md, sections 10 and 11): AP-DV-01 .. AP-DV-05
# against the files dv-export runs with set=audio-fx and set=layer-multi left in <af_dir> and <lm_dir>.
#
#   scripts/aac-priming-dv.sh <af_dir> <lm_dir>
#   scripts/aac-priming-dv.sh --baseline <af_base> <lm_base>     (AP-DV-RED: run once on the main (18e9a29) outputs)
#
# Prints one line per gate:  AP-DV-01 .. AP-DV-05 [AP-DV-RED]  PASS|FAIL   (reasons and measurements go to stderr)
# AP-DV-00 (device / logcat), AP-DV-06 (chroma + layer-multi regression) and AP-DV-07 (git invariants) are run by hand
# with the commands in SPEC 10.2.
#
#   AP-DV-01  scripts/dv-audio-fx-check.sh <af_dir> exits 0 with AF-DV-03/06/08 PASS and no FAIL in AF-DV-01..09, AF-DV-LOG
#   AP-DV-02  scripts/dv-layer-multi-check.sh <lm_dir> prints LM-DV-15 PASS
#   AP-DV-03  every out_<name>.mp4 with audio: one soun trak at 48000, one elst entry media_time 2048 rate 1.0, its
#             segment_duration matching (mdhd.duration - 2048) / 48000 within 0.002 s, vide elst absent or media_time 0,
#             ffprobe start_time of a:0 and v:0 within 0.005 s of 0
#   AP-DV-04  (a) onset <= 0.005 s for the audio-fx controls without a fade whose audio starts at 0 with gain > 0
#             (b) |e_on|, |e_off| <= 0.005 s for out_overlay_audio.mp4 (T_on / T_off from the plan's layer-tone.mp4 segment)
#   AP-DV-05  (a) |e_off - e_on| <= 0.002 s  (b) contiguous audio packets from pts 0 and (c) first video packet pts 0 for
#             the cases with 2+ segments on one plan layer (plus af07 / af07_ctl)  (d) audio media length matches the plan
#   AP-DV-RED (--baseline only) (a) AP-DV-03 and AP-DV-04 FAIL  (b) af01_ctl / af03_ctl onsets 2048 +/- 240 samples
#             (c) overlay_audio e_on +0.042667 s +/- 0.005 s. If (c) misses, stop: do not go on to the implementation (SPEC 12).
#
# Expected values come from the SPEC and the vector plans (plan_<name>.json for build cases), never from the app's logs.
# Exit status: 0 every gate passed (with --baseline: AP-DV-RED passed), 1 a gate failed, 2 usage / missing tools.
# DV_SKIP_FRAMES must not be set (SPEC 10: layer-multi exit 3 is not a pass).
#
# Needs: node (builtin modules only), ffmpeg, ffprobe. Paths are passed as arguments and never through a shell.
set -u

baseline=0
if [ "${1:-}" = "--baseline" ]; then
  baseline=1
  shift
fi
if [ "$#" -ne 2 ]; then
  echo "usage: $0 <af_dir> <lm_dir> | $0 --baseline <af_base> <lm_base>" >&2
  exit 2
fi
if [ -n "${DV_SKIP_FRAMES:-}" ]; then
  echo "DV_SKIP_FRAMES must not be set for this check (SPEC 10)" >&2
  exit 2
fi
af_dir=$1
lm_dir=$2
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
af_vectors=$here/../modules/native-export/test-vectors/audio-fx-v2-dv.json
lm_vectors=$here/../modules/native-export/test-vectors/layer-multi-v2-dv.json
af_check=$here/dv-audio-fx-check.sh
lm_check=$here/dv-layer-multi-check.sh

for d in "$af_dir" "$lm_dir"; do
  [ -d "$d" ] || { echo "not a directory: $d" >&2; exit 2; }
done
for f in "$af_vectors" "$lm_vectors" "$af_check" "$lm_check"; do
  [ -f "$f" ] || { echo "file not found: $f" >&2; exit 2; }
done
for tool in node ffmpeg ffprobe bash; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 2; }
done

# Make every path absolute before changing directory below.
af_dir=$(cd -- "$af_dir" && pwd) || exit 2
lm_dir=$(cd -- "$lm_dir" && pwd) || exit 2
af_vectors=$(cd -- "$(dirname -- "$af_vectors")" && pwd)/$(basename -- "$af_vectors")
lm_vectors=$(cd -- "$(dirname -- "$lm_vectors")" && pwd)/$(basename -- "$lm_vectors")

# Run from a neutral directory so no module in the caller's cwd can be picked up.
cd -- "${TMPDIR:-/tmp}" || exit 2
exec node - "$af_dir" "$lm_dir" "$af_vectors" "$lm_vectors" "$af_check" "$lm_check" "$baseline" <<'NODE'
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [afDir, lmDir, afVectorsPath, lmVectorsPath, afCheck, lmCheck, baselineFlag] = process.argv.slice(-7);
const baseline = baselineFlag === "1";
const AF = JSON.parse(fs.readFileSync(afVectorsPath, "utf8"));
const LM = JSON.parse(fs.readFileSync(lmVectorsPath, "utf8"));
const SR = 48000;
const PRIMING = 2048; // SPEC 5: c2.android.aac.encoder at 48 kHz.
const WIN = 48; // 1 ms RMS window (SPEC 10.1).
let failed = false;
const results = {};
const errorLines = {};

function gate(id, check) {
  try {
    check();
    results[id] = "PASS";
    console.log(`${id} PASS`);
  } catch (error) {
    failed = true;
    results[id] = "FAIL";
    errorLines[id] = String(error.message).split("\n");
    console.log(`${id} FAIL`);
    for (const line of String(error.message).split("\n")) console.error(`  ${id}: ${line}`);
  }
}
const note = (id, message) => console.error(`  ${id}: ${message}`);
function problems(list) {
  if (list.length) throw new Error(list.join("\n"));
}

function run(tool, args) {
  const r = spawnSync(tool, args, { maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`${tool} failed: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  return r;
}
function ffprobeJson(file, args) {
  return JSON.parse(String(run("ffprobe", ["-v", "error", ...args, "-of", "json", file]).stdout));
}
const memo = (fn) => {
  const cache = new Map();
  return (key) => {
    if (!cache.has(key)) {
      try { cache.set(key, { value: fn(key) }); } catch (error) { cache.set(key, { error }); }
    }
    const hit = cache.get(key);
    if (hit.error) throw hit.error;
    return hit.value;
  };
};

// ---- Cases and plans --------------------------------------------------------------------------------------------
const sets = [
  { label: "audio-fx", dir: afDir, cases: AF.cases },
  { label: "layer-multi", dir: lmDir, cases: LM.cases },
];
const outFile = (dir, name) => path.join(dir, `out_${name}.mp4`);
function planOf(dir, entry) {
  if (entry.plan && typeof entry.plan === "object" && !Array.isArray(entry.plan)) return entry.plan;
  // Build cases: app/dv-export.tsx writes the plan it built to plan_<name>.json.
  const filename = `plan_${entry.name}.json`;
  const file = path.join(dir, filename);
  if (!fs.existsSync(file)) throw new Error(`missing ${filename}`);
  let plan;
  try { plan = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error(`${filename} is not valid JSON`); }
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new Error(`${filename} must contain a JSON object`);
  return plan;
}
const layersOf = (plan) => [...(plan.videoLayers ?? []), ...(plan.audioLayers ?? [])];

// ---- MP4 boxes (SPEC 10.1) ---------------------------------------------------------------------------------------
function boxes(buf, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString("latin1", p + 4, p + 8);
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) throw new Error(`truncated ${type} box`);
      size = Number(buf.readBigUInt64BE(p + 8));
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) throw new Error(`bad ${type} box size ${size}`);
    out.push({ type, start: p + header, end: p + size });
    p += size;
  }
  return out;
}
const child = (buf, box, type) => boxes(buf, box.start, box.end).filter((b) => b.type === type);
const one = (buf, box, type, label) => {
  const found = child(buf, box, type);
  if (found.length !== 1) throw new Error(`${label}: ${found.length} ${type} boxes`);
  return found[0];
};
function need(box, bytes, label) {
  if (box.start + bytes > box.end) throw new Error(`${label}: truncated`);
}
// mvhd and mdhd share the layout of timescale / duration after version + flags.
function timing(buf, box, label) {
  const v = buf[box.start];
  if (v === 1) {
    need(box, 32, label);
    return { timescale: buf.readUInt32BE(box.start + 20), duration: Number(buf.readBigUInt64BE(box.start + 24)) };
  }
  need(box, 20, label);
  return { timescale: buf.readUInt32BE(box.start + 12), duration: buf.readUInt32BE(box.start + 16) };
}
function editList(buf, box, label) {
  const v = buf[box.start];
  need(box, 8, label);
  const count = buf.readUInt32BE(box.start + 4);
  const size = v === 1 ? 20 : 12;
  need(box, 8 + count * size, label);
  const entries = [];
  for (let i = 0, p = box.start + 8; i < count; i++, p += size) {
    const segmentDuration = v === 1 ? Number(buf.readBigUInt64BE(p)) : buf.readUInt32BE(p);
    const mediaTime = v === 1 ? Number(buf.readBigInt64BE(p + 8)) : buf.readInt32BE(p + 4);
    const q = p + (v === 1 ? 16 : 8);
    entries.push({ segmentDuration, mediaTime, rateInteger: buf.readInt16BE(q), rateFraction: buf.readInt16BE(q + 2) });
  }
  return entries;
}
const mp4Of = memo((file) => {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const name = path.basename(file);
  const buf = fs.readFileSync(file);
  const moovs = boxes(buf, 0, buf.length).filter((b) => b.type === "moov");
  if (moovs.length !== 1) throw new Error(`${name}: ${moovs.length} moov boxes`);
  const moov = moovs[0];
  const mvhd = timing(buf, one(buf, moov, "mvhd", name), `${name} mvhd`);
  const tracks = child(buf, moov, "trak").map((trak, i) => {
    const label = `${name} trak ${i}`;
    const mdia = one(buf, trak, "mdia", label);
    const hdlr = one(buf, mdia, "hdlr", label);
    need(hdlr, 12, `${label} hdlr`);
    const handler = buf.toString("latin1", hdlr.start + 8, hdlr.start + 12);
    const mdhd = timing(buf, one(buf, mdia, "mdhd", label), `${label} mdhd`);
    const edts = child(buf, trak, "edts");
    if (edts.length > 1) throw new Error(`${label}: ${edts.length} edts boxes`);
    let elst = null;
    if (edts.length) {
      const lists = child(buf, edts[0], "elst");
      if (lists.length > 1) throw new Error(`${label}: ${lists.length} elst boxes`);
      if (lists.length) elst = editList(buf, lists[0], `${label} elst`);
    }
    return { handler, mdhd, elst };
  });
  return { mvhd, tracks };
});
const streamOf = memo((key) => {
  const [file, spec] = key.split("\u0000");
  const { streams } = ffprobeJson(file, ["-select_streams", spec, "-show_entries", "stream=codec_type,start_time,sample_rate,channels"]);
  return streams?.[0] ?? null;
});
const stream = (file, spec) => streamOf(`${file}\u0000${spec}`);
// An output "has audio" when its container has a soun track or ffprobe sees an audio stream.
function hasAudio(file) {
  return mp4Of(file).tracks.some((t) => t.handler === "soun") || stream(file, "a:0") !== null;
}
function sounTrack(file) {
  const soun = mp4Of(file).tracks.filter((t) => t.handler === "soun");
  if (soun.length !== 1) throw new Error(`${path.basename(file)}: ${soun.length} soun tracks, expected 1`);
  return soun[0];
}

// ---- PCM and onsets (SPEC 10.1) ----------------------------------------------------------------------------------
// Prefix sums of x^2 over the mono mix, so window and steady RMS are O(1).
const energyOf = memo((file) => {
  if (!fs.existsSync(file)) throw new Error(`missing ${path.basename(file)}`);
  const name = path.basename(file);
  const a = stream(file, "a:0");
  if (!a) throw new Error(`${name}: no audio stream`);
  if (Number(a.sample_rate) !== SR) throw new Error(`${name}: audio at ${a.sample_rate} Hz, expected ${SR} Hz`);
  const raw = run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0",
    "-af", "pan=mono|c0=0.5*c0+0.5*c1", "-c:a", "pcm_f32le", "-f", "f32le", "-"]).stdout;
  if (!raw.length || raw.length % 4 !== 0) throw new Error(`${name}: no decoded audio`);
  const x = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
  const prefix = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) prefix[i + 1] = prefix[i] + x[i] * x[i];
  return { name, length: x.length, prefix };
});
function rmsBetween(e, i0, i1) {
  if (!(i0 >= 0 && i1 <= e.length && i1 > i0)) throw new Error(`${e.name}: window [${i0}, ${i1}) outside the ${e.length} decoded samples`);
  return Math.sqrt(Math.max(0, e.prefix[i1] - e.prefix[i0]) / (i1 - i0));
}
const sample = (t) => Math.round(t * SR);
function steadyRms(e, t0, t1) {
  const value = rmsBetween(e, sample(t0), sample(t1));
  if (!(value > 1e-6)) throw new Error(`${e.name}: no signal in the steady window ${t0}-${t1} s`);
  return value;
}
// Smallest n >= from with rms(n) >= half; null when none (window must fit before `to`).
function onset(e, half, from, to) {
  const last = Math.min(e.length, to) - WIN;
  for (let n = Math.max(0, from); n <= last; n++) if (rmsBetween(e, n, n + WIN) >= half) return n;
  return null;
}
// Largest n <= to - WIN (and >= from) with rms(n) >= half; null when none.
function offset(e, half, from, to) {
  for (let n = Math.min(e.length, to) - WIN; n >= Math.max(0, from); n--) if (rmsBetween(e, n, n + WIN) >= half) return n;
  return null;
}

// AP-DV-04 (a): audio-fx controls whose plan has no fade and whose audio starts at output 0 with gain > 0.
function startsCleanAtZero(plan) {
  const segments = (plan.audioLayers ?? []).flatMap((layer) => layer.segments ?? []);
  if (segments.some((s) => s.fade != null)) return false;
  return segments.some((s) => s.start === 0 && (s.gain ?? 1) > 0);
}
const headOnset = memo((name) => {
  const e = energyOf(outFile(afDir, name));
  const half = 0.5 * steadyRms(e, 1.0, 2.0);
  const n = onset(e, half, 0, e.length);
  if (n === null) throw new Error(`${name}: no onset found`);
  return n;
});
function headCases() {
  return AF.cases.filter((entry) => entry.role === "control" && startsCleanAtZero(planOf(afDir, entry))).map((e) => e.name);
}

// AP-DV-04 (b): out_overlay_audio.mp4 against the plan's layer-tone.mp4 audio segment.
const overlayAudio = memo(() => {
  const entry = LM.cases.find((c) => c.name === "overlay_audio");
  if (!entry) throw new Error("no overlay_audio case in the layer-multi vectors");
  const plan = planOf(lmDir, entry);
  const segs = (plan.audioLayers ?? []).flatMap((layer) => layer.segments ?? [])
    .filter((s) => typeof s.uri === "string" && s.uri.endsWith("/layer-tone.mp4"));
  if (segs.length !== 1) throw new Error(`overlay_audio: ${segs.length} audio segments reference layer-tone.mp4, expected 1`);
  const { start: tOn, end: tOff } = segs[0];
  if (!(Number.isFinite(tOn) && Number.isFinite(tOff) && tOff - tOn > 0.4)) throw new Error(`overlay_audio: unusable segment [${tOn}, ${tOff})`);
  const e = energyOf(outFile(lmDir, "overlay_audio"));
  const half = 0.5 * steadyRms(e, tOn + 0.2, tOff - 0.2);
  const from = sample(tOn - 0.2);
  const to = sample(tOff + 0.2);
  const on = onset(e, half, from, to);
  const off = offset(e, half, from, to);
  if (on === null || off === null) throw new Error("overlay_audio: no onset / offset in the search range");
  // dOn / dOff are exact integer-sample errors (pass/fail is decided on these); eOn / eOff are seconds for messages and AP-DV-RED.
  const dOn = on - sample(tOn);
  const dOff = off + WIN - sample(tOff);
  return { tOn, tOff, dOn, dOff, eOn: on / SR - tOn, eOff: (off + WIN) / SR - tOff };
});

// ---- Gates -------------------------------------------------------------------------------------------------------
function runCheck(script, dir) {
  const env = { ...process.env };
  delete env.DV_SKIP_FRAMES;
  const r = spawnSync("bash", [script, dir], { env, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${path.basename(script)}: ${r.error.message}`);
  const lines = String(r.stdout).split("\n").map((l) => l.trim()).filter(Boolean);
  const status = new Map();
  for (const line of lines) {
    const [id, verdict] = line.split(/\s+/);
    if (id && verdict) status.set(id, verdict);
  }
  return { code: r.status, status, stderr: String(r.stderr).trim() };
}
const tail = (text) => text.split("\n").slice(-20).join("\n");

gate("AP-DV-01", () => {
  const { code, status, stderr } = runCheck(afCheck, afDir);
  const bad = [];
  if (code !== 0) bad.push(`dv-audio-fx-check.sh exited ${code}`);
  for (const id of ["AF-DV-03", "AF-DV-06", "AF-DV-08"]) {
    if (status.get(id) !== "PASS") bad.push(`${id} ${status.get(id) ?? "missing"}, expected PASS`);
  }
  const ids = [...Array.from({ length: 9 }, (_, i) => `AF-DV-0${i + 1}`), "AF-DV-LOG"];
  for (const id of ids) {
    if (!status.has(id)) bad.push(`${id} missing from the output`);
    else if (status.get(id) === "FAIL") bad.push(`${id} FAIL`);
  }
  if (bad.length && stderr) bad.push(tail(stderr));
  problems(bad);
});

gate("AP-DV-02", () => {
  const { code, status, stderr } = runCheck(lmCheck, lmDir);
  if (code === 3) {
    throw new Error(`dv-layer-multi-check.sh exited 3 (DV_SKIP_FRAMES / incomplete frames), expected complete frames${stderr ? `\n${tail(stderr)}` : ""}`);
  }
  if (status.get("LM-DV-15") !== "PASS") {
    throw new Error(`LM-DV-15 ${status.get("LM-DV-15") ?? "missing"}, expected PASS${stderr ? `\n${tail(stderr)}` : ""}`);
  }
});

gate("AP-DV-03", () => {
  const bad = [];
  for (const { label, dir, cases } of sets) {
    let audioCases = 0;
    for (const entry of cases) {
      const file = outFile(dir, entry.name);
      const name = `${label}/${path.basename(file)}`;
      try {
        if (!hasAudio(file)) continue;
        audioCases++;
        const { mvhd, tracks } = mp4Of(file);
        const soun = sounTrack(file);
        if (soun.mdhd.timescale !== SR) bad.push(`${name}: soun mdhd.timescale ${soun.mdhd.timescale}, expected ${SR}`);
        const elst = soun.elst ?? [];
        if (elst.some((x) => x.mediaTime === -1)) bad.push(`${name}: audio elst has an empty edit`);
        if (elst.length !== 1) {
          bad.push(`${name}: audio elst has ${elst.length} entries, expected 1`);
        } else {
          const [x] = elst;
          if (x.mediaTime !== PRIMING) bad.push(`${name}: audio elst media_time ${x.mediaTime}, expected ${PRIMING}`);
          if (x.rateInteger !== 1 || x.rateFraction !== 0) bad.push(`${name}: audio elst media_rate ${x.rateInteger}.${x.rateFraction}, expected 1.0`);
          const got = x.segmentDuration / mvhd.timescale;
          const want = (soun.mdhd.duration - PRIMING) / SR;
          if (!(Math.abs(got - want) <= 0.002)) bad.push(`${name}: audio elst segment ${got.toFixed(6)} s, expected ${want.toFixed(6)} s ±0.002`);
        }
        for (const vide of tracks.filter((t) => t.handler === "vide")) {
          if (vide.elst && !(vide.elst.length === 1 && vide.elst[0].mediaTime === 0)) {
            bad.push(`${name}: video elst ${JSON.stringify(vide.elst.map((x) => x.mediaTime))}, expected none or one entry at media_time 0`);
          }
        }
        for (const spec of ["a:0", "v:0"]) {
          const s = stream(file, spec);
          const start = Number(s?.start_time);
          if (!s) bad.push(`${name}: no ${spec} stream`);
          else if (!(Math.abs(start) <= 0.005)) bad.push(`${name}: ${spec} start_time ${s.start_time}, expected |t| <= 0.005 s`);
        }
      } catch (error) {
        bad.push(`${name}: ${error.message}`);
      }
    }
    if (!audioCases) bad.push(`${label}: no output with an audio stream`);
  }
  problems(bad);
});

gate("AP-DV-04", () => {
  const bad = [];
  const names = headCases();
  if (!names.length) bad.push("audio-fx: no control case without a fade that starts at 0 with gain > 0");
  for (const required of ["af01_ctl", "af03_ctl"]) if (!names.includes(required)) bad.push(`(a) ${required} not selected by the plan rule`);
  for (const name of names) {
    try {
      const n = headOnset(name);
      note("AP-DV-04", `(a) ${name} onset ${n} samples (${(n / SR).toFixed(6)} s)`);
      if (!(n / SR <= 0.005)) bad.push(`(a) ${name}: onset ${(n / SR).toFixed(6)} s, expected <= 0.005 s`);
    } catch (error) {
      bad.push(`(a) ${error.message}`);
    }
  }
  try {
    const { tOn, tOff, dOn, dOff, eOn, eOff } = overlayAudio();
    const tol = sample(0.005);
    note("AP-DV-04", `(b) overlay_audio T_on ${tOn} T_off ${tOff} e_on ${eOn.toFixed(6)} s (${dOn} samples) e_off ${eOff.toFixed(6)} s (${dOff} samples)`);
    if (!(Math.abs(dOn) <= tol)) bad.push(`(b) overlay_audio: e_on ${dOn} samples (${eOn.toFixed(6)} s), expected |e_on| <= ${tol} samples`);
    if (!(Math.abs(dOff) <= tol)) bad.push(`(b) overlay_audio: e_off ${dOff} samples (${eOff.toFixed(6)} s), expected |e_off| <= ${tol} samples`);
  } catch (error) {
    bad.push(`(b) ${error.message}`);
  }
  problems(bad);
});

gate("AP-DV-05", () => {
  const bad = [];
  try {
    const { dOn, dOff, eOn, eOff } = overlayAudio();
    const tol = sample(0.002);
    if (!(Math.abs(dOff - dOn) <= tol)) bad.push(`(a) overlay_audio: e_off - e_on ${dOff - dOn} samples (${(eOff - eOn).toFixed(6)} s), expected |d| <= ${tol} samples`);
  } catch (error) {
    bad.push(`(a) ${error.message}`);
  }
  // (b), (c): plans with 2+ segments on one layer, plus af07 / af07_ctl which the SPEC names explicitly.
  const multi = [];
  for (const { label, dir, cases } of sets) {
    for (const entry of cases) {
      try {
        const plan = planOf(dir, entry);
        const named = label === "audio-fx" && (entry.name === "af07" || entry.name === "af07_ctl");
        if (named || layersOf(plan).some((layer) => (layer.segments ?? []).length >= 2)) multi.push({ label, dir, name: entry.name });
      } catch (error) {
        bad.push(`(b) ${label}/${entry.name}: ${error.message}`);
      }
    }
  }
  if (!multi.length) bad.push("(b) no case with 2+ segments on one layer");
  for (const { label, dir, name } of multi) {
    const file = outFile(dir, name);
    const tag = `${label}/out_${name}.mp4`;
    try {
      const audio = hasAudio(file);
      if (!audio) bad.push(`(b) ${tag}: no audio stream, audio packets required`);
      if (audio) {
        const { packets } = ffprobeJson(file, ["-ignore_editlist", "1", "-select_streams", "a:0", "-show_entries", "packet=pts,duration"]);
        const pts = (packets ?? []).map((p) => Number(p.pts));
        const dur = (packets ?? []).map((p) => Number(p.duration));
        if (!pts.length || ![...pts, ...dur].every(Number.isSafeInteger)) bad.push(`(b) ${tag}: no usable audio packets`);
        else if (pts[0] !== 0) bad.push(`(b) ${tag}: first audio packet pts ${pts[0]}, expected 0`);
        else {
          const gap = pts.findIndex((p, i) => i + 1 < pts.length && pts[i + 1] - p !== dur[i]);
          if (gap !== -1) bad.push(`(b) ${tag}: audio packet ${gap} pts ${pts[gap]} + duration ${dur[gap]} != next pts ${pts[gap + 1]}`);
        }
      }
      const { packets } = ffprobeJson(file, ["-select_streams", "v:0", "-read_intervals", "%+#1", "-show_entries", "packet=pts"]);
      const first = Number(packets?.[0]?.pts);
      if (first !== 0) bad.push(`(c) ${tag}: first video packet pts ${packets?.[0]?.pts}, expected 0`);
    } catch (error) {
      bad.push(`(b/c) ${tag}: ${error.message}`);
    }
  }
  // (d): every output with audio.
  for (const { label, dir, cases } of sets) {
    for (const entry of cases) {
      const file = outFile(dir, entry.name);
      const tag = `${label}/out_${entry.name}.mp4`;
      try {
        if (!hasAudio(file)) continue;
        const plan = planOf(dir, entry);
        const { durationSec, fps } = plan.output ?? {};
        if (!(durationSec > 0 && fps > 0)) throw new Error("plan output has no durationSec / fps");
        const soun = sounTrack(file);
        const got = (soun.mdhd.duration - PRIMING) / soun.mdhd.timescale;
        const tol = 1 / fps + 0.002;
        if (soun.mdhd.timescale !== SR) bad.push(`(d) ${tag}: soun mdhd.timescale ${soun.mdhd.timescale}, expected ${SR}`);
        else if (!(Math.abs(got - durationSec) <= tol)) bad.push(`(d) ${tag}: audio ${got.toFixed(6)} s, plan ${durationSec} s ±${tol.toFixed(6)}`);
      } catch (error) {
        bad.push(`(d) ${tag}: ${error.message}`);
      }
    }
  }
  problems(bad);
});

if (baseline) {
  failed = false;
  gate("AP-DV-RED", () => {
    const bad = [];
    for (const id of ["AP-DV-03", "AP-DV-04"]) if (results[id] !== "FAIL") bad.push(`(a) ${id} ${results[id]}, expected FAIL on the baseline`);
    // The AP-DV-03 failure must be the missing elst / uncompensated media_time, never a missing output file.
    const missing = sets.flatMap(({ label, dir, cases }) => cases.filter((entry) => !fs.existsSync(outFile(dir, entry.name))).map((entry) => `${label}/out_${entry.name}.mp4`));
    if (missing.length) bad.push(`(a) baseline outputs missing: ${missing.join(", ")}`);
    const ap03Errors = errorLines["AP-DV-03"] ?? [];
    if (!ap03Errors.length) bad.push("(a) AP-DV-03 reported no errors to inspect");
    if (!ap03Errors.some((m) => /audio elst has 0 entries|audio elst media_time/.test(m))) bad.push("(a) AP-DV-03 shows no missing elst / uncompensated media_time");
    for (const name of ["af01_ctl", "af03_ctl"]) {
      try {
        const n = headOnset(name);
        if (!(Math.abs(n - PRIMING) <= 240)) bad.push(`(b) ${name}: onset ${n} samples, expected ${PRIMING} ±240`);
      } catch (error) {
        bad.push(`(b) ${error.message}`);
      }
    }
    let stop = false;
    try {
      const { eOn } = overlayAudio();
      const want = PRIMING / SR;
      if (!(Math.abs(eOn - want) <= 0.005)) {
        stop = true;
        bad.push(`(c) overlay_audio: e_on ${eOn.toFixed(6)} s, expected +${want.toFixed(6)} s ±0.005`);
      }
    } catch (error) {
      stop = true;
      bad.push(`(c) ${error.message}`);
    }
    if (stop) bad.push("STOP: (c) missed; the 2048-sample delay does not hold on this device. Do not go on to the implementation (SPEC 12).");
    problems(bad);
  });
}

process.exitCode = failed ? 1 : 0;
NODE
