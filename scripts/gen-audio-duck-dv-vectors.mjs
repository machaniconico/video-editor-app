#!/usr/bin/env node
// 1B-2(audio.duck)の実機ゲート用ベクタ生成器。
// SPEC .omc/plans/render-plan-v2-audio-duck-spec.md §14.2 の文面から書いた。node 組み込みだけを使い、lib/ は import しない。
// 出力は決定的。`--check` で既存ファイルとの一致だけを確かめる。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let out = fileURLToPath(new URL("../modules/native-export/test-vectors/audio-duck-v2-dv.json", import.meta.url));
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-audio-duck-dv-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

const capabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const SETTINGS = { quality: "medium", fps: 30, codec: "h264" };
const DIR = "file://{DIR}/";
const BED = `${DIR}bed.m4a`;
const VOICE = `${DIR}voice.mp4`;
const SILENT = `${DIR}silent.mp4`;
// §14.2 の既知の点列(AD-DV-01)。
const KNOTS = [[0, 1], [1, 1], [1.5, 0.25], [3, 0.25], [3.5, 1], [6, 1]];
// AD-DV-01 が名指しする測定点と期待比(± 0.05)。
const AT_01 = [[0.5, 1], [1.25, 0.625], [1.5, 0.25], [2.25, 0.25], [3.25, 0.625], [4, 1]].map(([t, want]) => ({ t, want }));
// 発話の保持中と外(AD-DV-05 / 07 / 08)。
const duckDepth = (amount) => 1 - 10 ** (-24 * amount / 2000);

/** 折れ線 `points` を [from, to] に切る。端点は線形補間し、全点が 1 ならキー無し。 */
function pointGain(points, t) {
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
function cut(points, from, to) {
  const inner = points.filter(([t]) => t > from && t < to);
  const cutPoints = [[from, pointGain(points, from)], ...inner, [to, pointGain(points, to)]];
  return cutPoints.every(([, g]) => g === 1) ? undefined : cutPoints;
}

const OUTPUT = (durationSec) => ({
  width: 1280, height: 720, fps: 30, videoCodec: "h264", videoBitrate: 4000000, audioBitrate: 128000,
  audioSampleRate: 48000, audioChannels: 2, durationSec, background: [0, 0, 0, 1],
});
/** pieces: 1 本の bed(bgm レイヤー)の segment 列。duck / eq / fade / gain は任意。 */
function plan(durationSec, pieces) {
  const segments = pieces.map(({ start, end, sourceIn, sourceOut, speed = 1, gain = 1, eq, fade, duck }) => ({
    uri: BED, start, end, sourceIn, sourceOut, speed, gain, preservePitch: true,
    ...(eq ? { eq } : {}), ...(fade ? { fade } : {}), ...(duck ? { duck: { points: duck } } : {}),
  }));
  const requires = [
    ...(segments.some((s) => s.duck) ? ["audio.duck"] : []),
    ...(segments.some((s) => s.eq) ? ["audio.eq"] : []),
    ...(segments.some((s) => s.fade) ? ["audio.fade"] : []),
  ];
  return {
    version: requires.length ? 2 : 1,
    ...(requires.length ? { requires } : {}),
    output: OUTPUT(durationSec),
    videoLayers: [{ id: "video", segments: [{ clipId: "V", uri: SILENT, start: 0, end: durationSec, sourceIn: 0, sourceOut: durationSec, speed: 1, fit: "contain" }] }],
    audioLayers: [{ id: "bgm", kind: "bgm", segments }],
    texts: [],
  };
}
/** duck と requires の "audio.duck" だけを除いた対のプラン。 */
function stripDuck(p) {
  const copy = JSON.parse(JSON.stringify(p));
  for (const layer of copy.audioLayers) for (const segment of layer.segments) delete segment.duck;
  const requires = (copy.requires ?? []).filter((name) => name !== "audio.duck");
  if (requires.length) copy.requires = requires;
  else { delete copy.requires; copy.version = 1; }
  return copy;
}

const cases = [];
/** プラン固定のケース 1 組(本体 + 対)。 */
function planPair(id, name, p, expect) {
  cases.push({ id, name, role: "plan", plan: p, expect: { vs: `${name}_ctl`, ...expect } });
  cases.push({ id, name: `${name}_ctl`, role: "control", plan: stripDuck(p) });
}

// AD-DV-01
planPair("AD-DV-01", "ad01", plan(6, [{ start: 0, end: 6, sourceIn: 0, sourceOut: 6, duck: KNOTS }]),
  { ratio: { at: AT_01, tol: 0.05 } });

// AD-DV-02: eq + fade + gain 1.5。gain 1.0 の同じプラン(ad02_g1)との定常部比も見る。
const EQ_02 = { lowDb: -4, midDb: 4, highDb: 2 }; // VOICE preset (lib/audio-pro.ts)
const FADE_02 = { start: 0, end: 6, inSec: 1, outSec: 1 };
const seg02 = (gain) => [{ start: 0, end: 6, sourceIn: 0, sourceOut: 6, gain, eq: EQ_02, fade: FADE_02, duck: KNOTS }];
planPair("AD-DV-02", "ad02", plan(6, seg02(1.5)), {
  ratio: { at: AT_01, tol: 0.05 },
  gain: { vs: "ad02_g1", window: [2, 2.5], ratio: 1.5, tol: 0.1 },
});
cases.push({ id: "AD-DV-02", name: "ad02_g1", role: "gainRef", plan: plan(6, seg02(1)) });

// AD-DV-03: 2 倍速(plan 0..3)と 0.5 倍速(plan 0..6)。点列は plan 秒のまま区間に合わせて切る。
const at03 = (end) => [0.5, 1.25, 1.5, 2.25, 2.75, 3.25, 4, 5.5].filter((t) => t < end);
planPair("AD-DV-03", "ad03_fast", plan(3, [{ start: 0, end: 3, sourceIn: 0, sourceOut: 6, speed: 2, duck: cut(KNOTS, 0, 3) }]),
  { curve: KNOTS, ratio: { at: at03(3).map((t) => ({ t, want: pointGain(KNOTS, t) })), tol: 0.07 } });
planPair("AD-DV-03", "ad03_slow", plan(6, [{ start: 0, end: 6, sourceIn: 0, sourceOut: 3, speed: 0.5, duck: cut(KNOTS, 0, 6) }]),
  { curve: KNOTS, ratio: { at: at03(6).map((t) => ({ t, want: pointGain(KNOTS, t) })), tol: 0.07 } });

// AD-DV-04: 5 ピースの ramp。各ピースが自分の区間の点列を持つ。ピース 4 は恒等でキー無し。
const KNOTS_04 = [[0, 1], [1, 1], [1.5, 0.25], [3, 0.25], [3.5, 1], [4.9, 1], [5.4, 0.25], [6, 0.25]];
const RAMP = [[0, 1.2, 1], [1.2, 2.4, 1.5], [2.4, 3.6, 1], [3.6, 4.8, 0.5], [4.8, 6, 1]];
let source = 0;
const pieces04 = RAMP.map(([start, end, speed]) => {
  const sourceIn = source;
  source = Math.round((source + (end - start) * speed) * 1e9) / 1e9;
  return { start, end, sourceIn, sourceOut: source, speed, duck: cut(KNOTS_04, start, end) };
});
if (pieces04.some((piece) => piece.sourceOut > 6) || !pieces04.some((piece) => !piece.duck) || pieces04.filter((piece) => piece.duck).length < 3) {
  throw new Error("AD-DV-04 pieces are inconsistent");
}
planPair("AD-DV-04", "ad04", plan(6, pieces04), {
  curve: KNOTS_04,
  ramp: { boundaries: [1.2, 2.4, 3.6, 4.8], halfWidth: 0.05, tol: 0.07, stepWindow: 0.01, stepDb: 1.5 },
});

// resolve ケース: DV 画面が planDuckSources → resolveDuckingSpeechIntervals → buildRenderPlan(…, { duck }) を実行する。
const clip = (id, sourceUri, extra = {}) => ({
  id, name: id, sourceUri, duration: 6, trimStart: 0, trimEnd: 6, timelineOffset: 0, speed: 1, volume: 1, ...extra,
});
const track = (id, type, clips) => ({ id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "" });
function project(id, { video = VOICE, linked = false, reversed = false, amount = 50 }) {
  return {
    id, title: id, videoUri: video, thumbnailUri: null, duration: 6, createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 6,
    speed: 1, filter: null, bgmTrack: null, textOverlay: null, textOverlays: [], aspectRatio: "16:9", frameLayout: "single",
    frameSlots: [], adjustmentLayers: [],
    tracks: [
      track("video", "video", [clip("v", video, reversed ? { isReversed: true } : {})]),
      ...(linked ? [track("audio", "audio", [clip("lk", video)])] : []),
      track("bgm", "bgm", [clip("bed", BED, { autoDuck: true, autoDuckAmount: amount })]),
    ],
  };
}
function resolveCase(id, name, opts, expect, omit) {
  cases.push({
    id, name, role: "resolve",
    resolve: { project: project(name, opts), settings: SETTINGS, ...(omit ? { omit } : {}) },
    expect: { vs: `${name}_ctl`, ...expect },
  });
}
const HOLD = (ts, ratio, tol) => ({ at: ts.map((t) => ({ t, want: ratio })), tol });
const SPEECH_05 = [[1, 2.5], [4, 5]];

// AD-DV-05
const expect05 = {
  speech: { intervals: SPEECH_05, tol: 0.1 }, requiresDuck: true,
  ratio: {
    at: [1.5, 2.3, 4.5].map((t) => ({ t, want: 0.251 })).concat([0.5, 3.4, 5.7].map((t) => ({ t, want: 1 }))),
    tol: 0.04, openTol: 0.05,
  },
};
resolveCase("AD-DV-05", "ad05", {}, expect05);
resolveCase("AD-DV-05", "ad05_linked", { linked: true }, expect05);

// AD-DV-06: (a) 発話なし (b) omit
resolveCase("AD-DV-06", "ad06_silent", { video: SILENT }, { noDuck: true, sameAsControl: true });
resolveCase("AD-DV-06", "ad06_omit", {}, { noDuck: true, sameAsControl: true, waveformReads: 0 }, ["audio.duck"]);

// AD-DV-07: 逆再生(非ダッキング)+ bed。renderReverse の完了が波形読み出しより前。
resolveCase("AD-DV-07", "ad07_reverse", { reversed: true }, {
  speech: { intervals: [[1, 2], [3.5, 5]], tol: 0.15 }, requiresDuck: true, reverseBeforeWaveform: true,
  ratio: { at: [1.5, 4.2].map((t) => ({ t, want: 0.251 })), tol: 0.04 },
});

// AD-DV-08: amount 100 と 30。ホールド中の比 = 1 − duckDepth(amount)。
for (const amount of [100, 30]) {
  resolveCase("AD-DV-08", `ad08_a${amount}`, { amount }, {
    speech: { intervals: SPEECH_05, tol: 0.1 }, requiresDuck: true,
    amount, depth: duckDepth(amount),
    ratio: HOLD([1.5, 2.3, 4.5], 1 - duckDepth(amount), 0.04),
  });
}

const regressionSets = ["geom", "look", "key", "transform", "freeze", "transition", "transition-motion", "reverse", "sticker", "adjust", "chroma", "layer-multi", "audio-fx"];

const vectors = {
  schema: 1,
  source: "RenderPlan v2 audio.duck SPEC 14.2. Every plan case has a control plan without duck / audio.duck; the checker compares the 500 Hz amplitude as paired ratios against g(t). Generated by scripts/gen-audio-duck-dv-vectors.mjs.",
  launch: "manus20260214001357://dv-export?set=audio-duck&run=<name> (Documents/dv-audio-duck)",
  fixtures: [
    { name: "voice.mp4", recipe: "6 s, 48 kHz stereo AAC, 3 kHz at -6 dBFS only in [1.0, 2.5) and [4.0, 5.0), silence elsewhere, any still picture. See the header of scripts/dv-audio-duck-check.sh." },
    { name: "bed.m4a", recipe: "6 s, 48 kHz stereo AAC, 500 Hz continuous at -20 dBFS (amplitude 0.1)." },
    { name: "silent.mp4", recipe: "6 s, 48 kHz stereo AAC, still picture, digital silence." },
  ],
  frame: { width: 1280, height: 720 },
  fps: 30,
  sampleRate: 48000,
  bedHz: 500,
  analysisWindowSec: 0.02,
  capabilities,
  renderFrameVersion: 1,
  logContract: {
    everyLog: "capabilities: NativeExport.capabilities; renderFrameVersion: NativeExport.renderFrameVersion; tempAfter: names of entries in the native temporary directory after settlement",
    planCase: "result?: {uri, durationSec}; error?: {code, message}; filesAfter: names of out_<name>.mp4 and out_<name>.partial.* present after the run",
    resolveCase: "plan_<name>.json = the plan sent to native.export; plan_<name>_ctl.json = the same build without options.duck; out_<name>_ctl.mp4 = its export. resolve: {sources, events: [{type: 'renderReverse'|'readWaveform', uri, atMs}], speech: [{start, end}], rebuilt}; control: {result?, error?}",
  },
  forbiddenTempPatterns: ["^NativeExport-", "^native-export-frame-", "\\.partial", "^derived_", "^native-reverse-"],
  ptsToleranceSec: 0.01766666666666667,
  regressionSets,
  cases,
  frameCases: [],
};

const content = `${JSON.stringify(vectors, null, 2)}\n`;
if (check) {
  if (!existsSync(out) || readFileSync(out, "utf8") !== content) {
    console.error(`${out} is out of date`);
    process.exit(1);
  }
} else {
  writeFileSync(out, content);
}
