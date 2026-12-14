#!/usr/bin/env node
// 3A(リアルタイム GPU プレビュー)の共有テストベクタ生成器。
// SPEC .omc/plans/realtime-gpu-preview-3a-spec.md の §7(PreviewSessionMath)の文面だけから書いた独立実装。
// node 組み込みだけを使い、lib/ とネイティブ実装は import も実行もしない。出力は決定的(乱数はシード付き)。
// JSON に書けない数値は文字列 "NaN" / "Infinity" / "-Infinity" で表す(SPEC §7)。
//
// ベクタの形(JS / Swift / Kotlin の 3 テストが同じファイルを読む):
//   clamp[]   : { id, timeSec: number | "NaN" | "Infinity" | "-Infinity", durationUs, fps, out }
//   isAtEnd[] : { id, positionUs, durationUs, fps, out }
//   phase[]   : { id, start: Phase, steps: [{ action, outputs, phase }], final: Phase }
//               Phase  = { current: int, building: int | null, loaded: int | null }
//               action = { type: "load", generation } | { type: "buildFinished", generation, ok, code? (ok=false のときだけ) }
//                      | { type: "command", generation } | { type: "release" }
//               output = { type: "startBuild" | "cancelBuild" | "commit" | "discardBuilt" | "disposeLoaded", generation }
//                      | { type: "rejectLoad", generation, code } | { type: "pausePlayer" | "runCommand" | "dropCommand" }
//   seek[]    : { id, ops: [{ op: "request", t, out: int | null, inFlight, pending } | { op: "finished" | "reset", ... }], final }
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let out = fileURLToPath(new URL("../modules/native-export/test-vectors/preview-session-v1.json", import.meta.url));
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-preview-session-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------------------------
// シード付き乱数(mulberry32)
// ---------------------------------------------------------------------------------------------
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------
// §7.1 時刻
// ---------------------------------------------------------------------------------------------
const frameUsOf = (fps) => Math.floor(1_000_000 / fps);
const maxUsOf = (durationUs, fps) => Math.max(0, durationUs - frameUsOf(fps));

function clampRef(timeSec, durationUs, fps) {
  if (!(timeSec > 0)) return 0;
  const us = timeSec * 1e6;
  const maxUs = maxUsOf(durationUs, fps);
  if (!(us < maxUs)) return maxUs;
  return Math.round(us);
}
const isAtEndRef = (positionUs, durationUs, fps) => positionUs >= maxUsOf(durationUs, fps);

const encodeNumber = (v) => (Number.isNaN(v) ? "NaN" : v === Infinity ? "Infinity" : v === -Infinity ? "-Infinity" : v);

// 手書きの期待値(SPEC RP-53)。生成式と一致しなければ生成器自身が壊れている。
assert.equal(clampRef(NaN, 10e6, 30), 0);
assert.equal(clampRef(-1, 10e6, 30), 0);
assert.equal(clampRef(10, 10_000_000, 30), 9_966_667);
assert.equal(clampRef(Infinity, 10_000_000, 30), 9_966_667);
assert.equal(clampRef(1, 10_000, 30), 0);
assert.equal(clampRef(2.5, 10e6, 60), 2_500_000);

const FPS = [24, 30, 60];
const DURATIONS = [0, 1, 16_665, 20_000, 33_333, 33_334, 1_000_000, 10_000_000, 3_600_000_000];
const TIMES = [
  NaN, -Infinity, -1, 0, 1e-9, 4e-7, 5e-7, 6e-7, 0.5, 1, 1.0000004, 2.5, 9.966, 9.9666, 9.966666, 9.9666667, 9.97, 10, 1e9, Infinity,
];

const clamp = [];
for (const fps of FPS) {
  for (const durationUs of DURATIONS) {
    for (const timeSec of TIMES) {
      clamp.push({
        id: `clamp_t${String(encodeNumber(timeSec)).replace(/[^0-9A-Za-z]/g, "_")}_d${durationUs}_f${fps}`,
        timeSec: encodeNumber(timeSec),
        durationUs,
        fps,
        out: clampRef(timeSec, durationUs, fps),
      });
    }
  }
}
assert.equal(new Set(clamp.map((c) => c.id)).size, clamp.length, "clamp の id が重複");

const isAtEnd = [];
for (const fps of FPS) {
  for (const durationUs of DURATIONS) {
    const maxUs = maxUsOf(durationUs, fps);
    const positions = new Set([-1, 0, 1, maxUs - 1, maxUs, maxUs + 1, durationUs, durationUs + 1_000_000]);
    for (const positionUs of [...positions].sort((a, b) => a - b)) {
      isAtEnd.push({
        id: `end_p${positionUs < 0 ? `m${-positionUs}` : positionUs}_d${durationUs}_f${fps}`,
        positionUs,
        durationUs,
        fps,
        out: isAtEndRef(positionUs, durationUs, fps),
      });
    }
  }
}
assert.equal(new Set(isAtEnd.map((c) => c.id)).size, isAtEnd.length, "isAtEnd の id が重複");

// ---------------------------------------------------------------------------------------------
// §7.2 Phase reducer
// ---------------------------------------------------------------------------------------------
const E_CANCELLED = "E_CANCELLED";
const phaseOf = (current = 0, building = null, loaded = null) => ({ current, building, loaded });
const o = (type, generation) => ({ type, generation });
const reject = (generation, code) => ({ type: "rejectLoad", generation, code });

function reducePhaseRef(phase, action) {
  const outputs = [];
  let { current, building, loaded } = phase;
  switch (action.type) {
    case "load": {
      const g = action.generation;
      if (g <= current) {
        outputs.push(reject(g, E_CANCELLED));
        break;
      }
      if (building !== null) {
        outputs.push(o("cancelBuild", building), reject(building, E_CANCELLED));
      }
      if (loaded !== null) outputs.push({ type: "pausePlayer" });
      outputs.push(o("startBuild", g));
      current = g;
      building = g;
      break;
    }
    case "buildFinished": {
      const g = action.generation;
      if (action.ok) {
        if (g === building) {
          outputs.push(o("commit", g));
          if (loaded !== null) outputs.push(o("disposeLoaded", loaded));
          building = null;
          loaded = g;
        } else {
          outputs.push(o("discardBuilt", g));
        }
      } else if (g === building) {
        outputs.push(reject(g, action.code));
        building = null;
      }
      break;
    }
    case "command":
      outputs.push(action.generation === loaded ? { type: "runCommand" } : { type: "dropCommand" });
      break;
    case "release": {
      if (building !== null) outputs.push(o("cancelBuild", building), reject(building, E_CANCELLED));
      if (loaded !== null) outputs.push(o("disposeLoaded", loaded));
      building = null;
      loaded = null;
      break;
    }
    default:
      throw new Error(`unknown action ${action.type}`);
  }
  return { phase: { current, building, loaded }, outputs };
}

const load = (generation) => ({ type: "load", generation });
const built = (generation, ok = true, code) => (ok ? { type: "buildFinished", generation, ok: true } : { type: "buildFinished", generation, ok: false, code });
const command = (generation) => ({ type: "command", generation });
const release = () => ({ type: "release" });

const phase = [];
function addPhase(id, actions, start = phaseOf()) {
  let p = start;
  const steps = [];
  for (const action of actions) {
    const r = reducePhaseRef(p, action);
    steps.push({ action, outputs: r.outputs, phase: r.phase });
    p = r.phase;
  }
  phase.push({ id, start, steps, final: p });
  return steps;
}

// 手書き期待値つきのスクリプト(SPEC §7.2 の表を 1 行ずつ写したもの)
{
  const steps = addPhase("first_load_commit_command", [load(1), built(1), command(1), command(2), command(0)]);
  assert.deepEqual(steps.map((s) => s.outputs), [
    [o("startBuild", 1)], [o("commit", 1)], [{ type: "runCommand" }], [{ type: "dropCommand" }], [{ type: "dropCommand" }],
  ]);
  assert.deepEqual(steps[1].phase, phaseOf(1, null, 1));
}
{
  // RP-60: load(3) の後の load(2) / load(3) は rejectLoad(E_CANCELLED) だけ
  const steps = addPhase("stale_load_rejected", [load(3), load(2), load(3), load(1), load(0)]);
  assert.deepEqual(steps[1].outputs, [reject(2, E_CANCELLED)]);
  assert.deepEqual(steps[2].outputs, [reject(3, E_CANCELLED)]);
  assert.deepEqual(steps[1].phase, steps[0].phase);
}
{
  // RP-61: load(1), load(2), buildFinished(1,true) で discardBuilt(1)。commit(1) は出ない
  const steps = addPhase("superseded_build_discarded", [load(1), load(2), built(1), built(2)]);
  assert.deepEqual(steps[1].outputs, [o("cancelBuild", 1), reject(1, E_CANCELLED), o("startBuild", 2)]);
  assert.deepEqual(steps[2].outputs, [o("discardBuilt", 1)]);
  assert.deepEqual(steps[3].outputs, [o("commit", 2)]);
}
{
  const steps = addPhase("replace_loaded_pauses_and_disposes", [load(1), built(1), load(2), command(1), built(2), command(1), command(2)]);
  assert.deepEqual(steps[2].outputs, [{ type: "pausePlayer" }, o("startBuild", 2)]);
  assert.deepEqual(steps[3].outputs, [{ type: "runCommand" }]);
  assert.deepEqual(steps[4].outputs, [o("commit", 2), o("disposeLoaded", 1)]);
  assert.deepEqual(steps[5].outputs, [{ type: "dropCommand" }]);
  assert.deepEqual(steps[6].outputs, [{ type: "runCommand" }]);
}
{
  // loaded と building が同時にあるとき load(3): cancelBuild → rejectLoad → pausePlayer → startBuild の順
  const steps = addPhase("load_over_building_and_loaded", [load(1), built(1), load(2), load(3), built(2), built(3)]);
  assert.deepEqual(steps[3].outputs, [o("cancelBuild", 2), reject(2, E_CANCELLED), { type: "pausePlayer" }, o("startBuild", 3)]);
  assert.deepEqual(steps[4].outputs, [o("discardBuilt", 2)]);
  assert.deepEqual(steps[5].outputs, [o("commit", 3), o("disposeLoaded", 1)]);
}
{
  const steps = addPhase("build_failed_current", [load(1), built(1, false, "E_INPUT_UNREADABLE"), command(1), load(2), built(2, false, "E_ENCODER")]);
  assert.deepEqual(steps[1].outputs, [reject(1, "E_INPUT_UNREADABLE")]);
  assert.deepEqual(steps[1].phase, phaseOf(1, null, null));
  assert.deepEqual(steps[2].outputs, [{ type: "dropCommand" }]);
  assert.deepEqual(steps[4].outputs, [reject(2, "E_ENCODER")]);
}
{
  const steps = addPhase("build_failed_superseded_is_silent", [load(1), load(2), built(1, false, "E_ENCODER"), built(2, false, "E_INPUT_UNREADABLE")]);
  assert.deepEqual(steps[2].outputs, []);
  assert.deepEqual(steps[2].phase, steps[1].phase);
  assert.deepEqual(steps[3].outputs, [reject(2, "E_INPUT_UNREADABLE")]);
}
{
  const steps = addPhase("build_failed_keeps_loaded", [load(1), built(1), load(2), built(2, false, "E_ENCODER"), command(1)]);
  assert.deepEqual(steps[3].outputs, [reject(2, "E_ENCODER")]);
  assert.deepEqual(steps[3].phase, phaseOf(2, null, 1));
  assert.deepEqual(steps[4].outputs, [{ type: "runCommand" }]);
}
{
  // RP-62: 2 回目の release は Output 無し。その後 current より大きい load は受理(current は release で戻らない)
  const steps = addPhase("release_idempotent_and_reusable", [load(1), built(1), release(), release(), command(1), load(1), load(2), built(2), command(2)]);
  assert.deepEqual(steps[2].outputs, [o("disposeLoaded", 1)]);
  assert.deepEqual(steps[2].phase, phaseOf(1, null, null));
  assert.deepEqual(steps[3].outputs, []);
  assert.deepEqual(steps[3].phase, phaseOf(1, null, null));
  assert.deepEqual(steps[4].outputs, [{ type: "dropCommand" }]);
  assert.deepEqual(steps[5].outputs, [reject(1, E_CANCELLED)]);
  assert.deepEqual(steps[6].outputs, [o("startBuild", 2)]);
  assert.deepEqual(steps[8].outputs, [{ type: "runCommand" }]);
}
{
  const steps = addPhase("release_cancels_build_and_disposes_loaded", [load(1), built(1), load(2), release(), built(2), built(2, false, "E_ENCODER"), load(3), built(3)]);
  assert.deepEqual(steps[3].outputs, [o("cancelBuild", 2), reject(2, E_CANCELLED), o("disposeLoaded", 1)]);
  assert.deepEqual(steps[3].phase, phaseOf(2, null, null));
  assert.deepEqual(steps[4].outputs, [o("discardBuilt", 2)]);
  assert.deepEqual(steps[5].outputs, []);
  assert.deepEqual(steps[7].outputs, [o("commit", 3)]);
}
{
  const steps = addPhase("release_only_building", [load(4), release(), built(4)]);
  assert.deepEqual(steps[1].outputs, [o("cancelBuild", 4), reject(4, E_CANCELLED)]);
  assert.deepEqual(steps[2].outputs, [o("discardBuilt", 4)]);
}
{
  const steps = addPhase("release_on_fresh_phase", [release(), command(0), load(1)]);
  assert.deepEqual(steps[0].outputs, []);
  assert.deepEqual(steps[1].outputs, [{ type: "dropCommand" }]);
}
{
  // build が完了した後(building = nil)に同じ世代の完了が重複して届いても commit は 1 回
  const steps = addPhase("duplicate_build_finished", [load(1), built(1), built(1), built(1, false, "E_ENCODER")]);
  assert.deepEqual(steps[2].outputs, [o("discardBuilt", 1)]);
  assert.deepEqual(steps[3].outputs, []);
}
{
  // 世代が飛ぶ load(10) は受理。その後 load(5) は stale
  const steps = addPhase("generation_may_skip", [load(1), load(10), load(5), built(10), command(10)]);
  assert.deepEqual(steps[2].outputs, [reject(5, E_CANCELLED)]);
  assert.deepEqual(steps[3].outputs, [o("commit", 10)]);
}
{
  // 途中の Phase から始まるスクリプト(Phase の全フィールドを入力として使う)
  const steps = addPhase("start_from_busy_phase", [built(6), load(7), built(7)], phaseOf(6, 6, 4));
  assert.deepEqual(steps[0].outputs, [o("commit", 6), o("disposeLoaded", 4)]);
  assert.deepEqual(steps[0].phase, phaseOf(6, null, 6));
  assert.deepEqual(steps[1].outputs, [{ type: "pausePlayer" }, o("startBuild", 7)]);
  assert.deepEqual(steps[2].outputs, [o("commit", 7), o("disposeLoaded", 6)]);
}

// 乱数スクリプト(40 本 × 40 手)。世代は単調に増える load を多めに、古い世代・重複完了・release も混ぜる。
{
  const rand = rng(0x3a5eed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  for (let n = 0; n < 40; n++) {
    const actions = [];
    let maxGen = 0;
    for (let i = 0; i < 40; i++) {
      const r = rand();
      if (r < 0.28) {
        actions.push(load(++maxGen));
      } else if (r < 0.34) {
        actions.push(load(Math.max(0, maxGen - Math.floor(rand() * 3))));
      } else if (r < 0.58) {
        actions.push(built(Math.max(1, maxGen - Math.floor(rand() * 2)), true));
      } else if (r < 0.7) {
        actions.push(built(Math.max(1, maxGen - Math.floor(rand() * 2)), false, pick(["E_INPUT_UNREADABLE", "E_ENCODER", "E_UNSUPPORTED_VERSION"])));
      } else if (r < 0.92) {
        actions.push(command(Math.max(0, maxGen - Math.floor(rand() * 3))));
      } else {
        actions.push(release());
      }
    }
    addPhase(`random_${String(n).padStart(2, "0")}`, actions);
  }
}
assert.equal(new Set(phase.map((s) => s.id)).size, phase.length, "phase の id が重複");

// ---------------------------------------------------------------------------------------------
// §7.3 SeekQueue
// ---------------------------------------------------------------------------------------------
function seekRef(ops) {
  const q = { inFlight: null, pending: null };
  const results = [];
  for (const op of ops) {
    let result = null;
    if (op.op === "request") {
      if (q.inFlight === null) {
        q.inFlight = op.t;
        result = op.t;
      } else if (op.t === q.inFlight && q.pending === null) {
        result = null;
      } else {
        q.pending = op.t;
        result = null;
      }
      results.push({ ...op, out: result, inFlight: q.inFlight, pending: q.pending });
    } else if (op.op === "finished") {
      q.inFlight = q.pending;
      q.pending = null;
      result = q.inFlight;
      results.push({ op: "finished", out: result, inFlight: q.inFlight, pending: q.pending });
    } else if (op.op === "reset") {
      q.inFlight = null;
      q.pending = null;
      results.push({ op: "reset", inFlight: null, pending: null });
    } else {
      throw new Error(`unknown op ${op.op}`);
    }
  }
  return { ops: results, final: { inFlight: q.inFlight, pending: q.pending } };
}
const req = (t) => ({ op: "request", t });
const fin = () => ({ op: "finished" });
const rst = () => ({ op: "reset" });

const seek = [];
function addSeek(id, ops) {
  const r = seekRef(ops);
  seek.push({ id, ...r });
  return r;
}
{
  // RP-55: request(a), request(b), request(c), finished() で開始されるのは a と c だけ
  const r = addSeek("abc_finished", [req(100), req(200), req(300), fin()]);
  assert.deepEqual(r.ops.map((x) => x.out), [100, null, null, 300]);
  assert.deepEqual(r.final, { inFlight: 300, pending: null });
}
{
  // a → b → a は最後に a で終わる
  const r = addSeek("aba_ends_with_a", [req(100), req(200), req(100), fin()]);
  assert.deepEqual(r.ops.map((x) => x.out), [100, null, null, 100]);
  assert.deepEqual(r.final, { inFlight: 100, pending: null });
}
{
  const r = addSeek("duplicate_in_flight", [req(100), req(100), req(100), fin(), fin()]);
  assert.deepEqual(r.ops.map((x) => x.out), [100, null, null, null, null]);
  assert.deepEqual(r.final, { inFlight: null, pending: null });
}
{
  const r = addSeek("finished_on_empty", [fin(), fin(), req(5), fin()]);
  assert.deepEqual(r.ops.map((x) => x.out), [null, null, 5, null]);
}
{
  const r = addSeek("reset_clears_both", [req(1), req(2), rst(), req(2), fin()]);
  assert.deepEqual(r.ops.map((x) => (x.out === undefined ? "-" : x.out)), [1, null, "-", 2, null]);
  assert.deepEqual(r.ops[2], { op: "reset", inFlight: null, pending: null });
}
{
  const r = addSeek("pending_same_as_inflight_after_other", [req(7), req(8), req(7), req(7), fin(), fin()]);
  assert.deepEqual(r.ops.map((x) => x.out), [7, null, null, null, 7, null]);
}
addSeek("zero_and_large_values", [req(0), req(0), req(9_007_199_254_740_000), fin(), req(0), fin(), fin()]);
{
  const rand = rng(0x5eec0de);
  for (let n = 0; n < 30; n++) {
    const ops = [];
    for (let i = 0; i < 40; i++) {
      const r = rand();
      if (r < 0.55) ops.push(req(Math.floor(rand() * 4) * 1_000_000));
      else if (r < 0.92) ops.push(fin());
      else ops.push(rst());
    }
    addSeek(`random_${String(n).padStart(2, "0")}`, ops);
  }
}
assert.equal(new Set(seek.map((s) => s.id)).size, seek.length, "seek の id が重複");

// ---------------------------------------------------------------------------------------------
// 出力
// ---------------------------------------------------------------------------------------------
const vectors = {
  version: 1,
  doc: "3A preview-session-v1: PreviewSessionMath shared vectors (SPEC .omc/plans/realtime-gpu-preview-3a-spec.md section 7). Generated by scripts/gen-preview-session-vectors.mjs; do not edit by hand.",
  numbers: "timeSec is a JSON number or one of the strings NaN / Infinity / -Infinity.",
  clamp,
  isAtEnd,
  phase,
  seek,
};
// 1 要素 1 行(差分を読みやすくし、サイズを抑える)
const lines = Object.entries(vectors).map(([key, value]) =>
  Array.isArray(value)
    ? `  ${JSON.stringify(key)}: [\n${value.map((item) => `    ${JSON.stringify(item)}`).join(",\n")}\n  ]`
    : `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`,
);
const text = `{\n${lines.join(",\n")}\n}\n`;
JSON.parse(text);

if (check) {
  if (!existsSync(out)) {
    console.error(`missing vector file: ${out}`);
    process.exit(1);
  }
  if (readFileSync(out, "utf8") !== text) {
    console.error(`stale vector file: ${out} (run: node scripts/gen-preview-session-vectors.mjs)`);
    process.exit(1);
  }
  console.log(`up to date: ${out}`);
} else {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, text);
  console.log(`wrote ${out}: clamp=${clamp.length} isAtEnd=${isAtEnd.length} phase=${phase.length} seek=${seek.length}`);
}
