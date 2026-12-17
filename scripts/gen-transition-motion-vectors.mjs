#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let out = fileURLToPath(new URL("../modules/native-export/test-vectors/transition-motion-v2.json", import.meta.url));
let check = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === "--check") check = true;
  else {
    console.error("usage: gen-transition-motion-vectors.mjs [--out <file>] [--check]");
    process.exit(2);
  }
}

const supportedFeatures = ["geom.crop", "geom.flip"];
const capabilities = ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", ...supportedFeatures, "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
const types = ["slide-left", "slide-right", "slide-up", "slide-down", "zoom-in", "zoom-out", "wipe-left", "wipe-right", "wipe-up", "wipe-down"];
const zoomGain = 1;
const fade = "trans.fade";
const motion = "trans.motion";
const tr = (type = "wipe-left", durationSec = 0.5) => ({ type, durationSec });
const segment = (start, end, transitionIn, clipId = "c1") => ({
  clipId, uri: "file:///white.mp4", start, end, sourceIn: 0, sourceOut: end - start, speed: 1, fit: "contain",
  ...(transitionIn === undefined ? {} : { transitionIn }),
});
const flip = { geom: { flipH: true } };
const freeze = { freeze: { at: 0.5 } };
function plan(segments, requires = [motion], version = 2) {
  return {
    version, ...(version === 2 ? { requires } : {}),
    output: { width: 1280, height: 720, videoBitrate: 4000000, audioBitrate: 128000, fps: 30, videoCodec: "h264",
      audioSampleRate: 48000, audioChannels: 2, durationSec: segments.at(-1).end, background: [0, 0, 0, 1] },
    videoLayers: [{ id: "v1", segments }], audioLayers: [], texts: [],
  };
}
const canonical = (transition = tr(), requires) => plan([segment(1, 3, transition)], requires);
const pair = (type, firstEnd = 2, secondStart = firstEnd) => plan([
  segment(0, firstEnd), segment(secondStart, 4, tr(type), "c2"),
]);
const adjacent = (first, second) => [
  segment(0, 2, first), segment(2, 4, second, "c2"),
];
const freezeAndKeys = {
  ...flip, ...freeze,
  keyframes: [
    { prop: "opacity", t: 0, v: 0.5, ease: "linear" },
    { prop: "x", t: 0, v: 0.25, ease: "linear" },
  ],
};
const us = (seconds) => Math.round(seconds * 1e6);
const background = { kind: "background" };
const held = (index, at) => ({ kind: "held", index, at });
const valid = [];
function accept(id, wire, priors) {
  const segments = wire.videoLayers[0].segments;
  const transitions = segments.map((s) => s.transitionIn ?? null);
  const windowsUs = segments.map((s) => s.transitionIn === undefined ? null :
    [us(s.start), us(s.start + s.transitionIn.durationSec)]);
  valid.push({ id, plan: JSON.stringify(wire), transitions, priors, windowsUs });
}
accept("canonical", canonical(), [background]);
for (const type of types) accept(`each_type_${type}`, pair(type), [null, held(0, 2)]);
accept("fade_and_motion", plan([...adjacent(undefined, tr("fade")), segment(4, 6, tr("slide-left"), "c3")], [fade, motion]),
  [null, held(0, 2), held(1, 4)]);
accept("fade_only", canonical(tr("fade"), [fade]), [background]);
accept("motion_after_gap", plan([segment(0, 1), segment(1.5, 3, tr("wipe-right"), "c2")]), [null, background]);
accept("first_at_zero", plan([segment(0, 2, tr("zoom-out"))]), [background]);
accept("every_segment", plan([...adjacent(tr("wipe-right"), tr("slide-up")), segment(4, 6, tr("zoom-in"), "c3")]),
  [background, held(0, 2), held(1, 4)]);
accept("duration_equals_length", canonical(tr("slide-down", 2)), [background]);
accept("tiny_duration", canonical(tr("wipe-left", 0.000001)), [background]);
accept("sub_microsecond_gap", pair("wipe-left", 2, 2.0000000001), [null, held(0, 2)]);
accept("microsecond_gap", pair("wipe-left", 2, 2.000001), [null, background]);
accept("mixed_segments", plan([...adjacent(undefined, tr("zoom-in")), segment(4, 6, undefined, "c3")]),
  [null, held(0, 2), null]);
accept("with_geom_keys_freeze", plan([{ ...segment(0, 2, tr("wipe-up")), ...freezeAndKeys }],
  ["geom.flip", "key.opacity", "key.transform", "time.freeze", motion]), [background]);
accept("prior_with_freeze", plan([{ ...segment(0, 2), ...freeze }, segment(2, 4, tr("slide-right"), "c2")],
  ["time.freeze", motion]), [null, held(0, 2)]);
accept("no_transition_v2_geom", plan([{ ...segment(0, 2), ...flip }], ["geom.flip"]), [null]);

const v1Ignored = Object.entries({
  well_formed: tr(), unknown_type: tr("wipe-in"), not_an_object: "wipe-right", null: null,
}).map(([label, transition]) => ({
  id: `v1_motion_${label}`, plan: JSON.stringify(plan([segment(0, 2, transition)], [], 1)),
}));

const invalid = [];
function reject(group, id, wire) {
  const expect = group === "unknown-feature" ? "E_PLAN_VERSION" : "E_PLAN_INVALID";
  invalid.push({ id, group, expect, plan: typeof wire === "string" ? wire : JSON.stringify(wire) });
}
reject("unknown-feature", "future_trans_type", canonical(tr("dissolve"), ["trans.dissolve"]));
reject("unknown-feature", "future_and_motion_with_broken_transition", canonical("broken", [motion, "zzz.future"]));
for (const [id, wire] of Object.entries({
  motion_without_requires: plan([{ ...segment(1, 3, tr()), ...flip }], ["geom.flip"]),
  requires_without_motion: plan([segment(1, 3)]),
  motion_with_fade_requires: canonical(tr("slide-left"), [fade]),
  fade_with_motion_requires: canonical(tr("fade")),
  both_required_only_fade: canonical(tr("fade"), [fade, motion]),
  both_required_only_motion: canonical(tr(), [fade, motion]),
  both_used_only_fade_required: plan(adjacent(tr("fade"), tr()), [fade]),
  both_used_only_motion_required: plan(adjacent(tr("fade"), tr())),
  motion_with_empty_requires: canonical(tr(), []),
})) reject("requires-mismatch", id, wire);

for (const [id, value] of Object.entries({
  transition_null: null, transition_array: [], transition_string: "broken", transition_number: 1,
  transition_empty_object: {}, extra_member_easing: { ...tr(), easing: "linear" },
  extra_member_direction: { ...tr(), direction: "left" }, extra_member_duration: { ...tr(), duration: 0.5 },
  legacy_duration_member: { type: "wipe-left", duration: 0.5 }, missing_type: { durationSec: 0.5 },
  missing_durationSec: { type: "wipe-left" },
})) reject("shape", id, canonical(value));
for (const [label, value] of Object.entries({
  bare_wipe: "wipe", bare_slide: "slide", bare_zoom: "zoom", capitalized: "Wipe-Left",
  underscore: "wipe_left", trailing_space: "wipe-left ", unicode_hyphen: "wipe‐left",
  wipe_in: "wipe-in", zoom_left: "zoom-left", slide_in: "slide-in", dissolve: "dissolve", blur: "blur",
  flash: "flash", rotate: "rotate", glitch: "glitch", none: "none", null: null, number: 5,
})) reject("type", `type_${label}`, canonical(tr(value)));
for (const [label, value] of Object.entries({
  zero: 0, negative: -0.5, above_length: 2.0001, string: "0.5", null: null, boolean: true,
})) reject("duration", `duration_${label}`, canonical(tr("wipe-left", value)));
reject("duration", "duration_overflow", JSON.stringify(canonical()).replace('"durationSec":0.5', '"durationSec":1e999'));

const audioWire = canonical();
audioWire.audioLayers = [{ id: "a1", kind: "clip", segments: [{ ...segment(0, 2, tr()), gain: 1, preservePitch: true }] }];
reject("audio", "motion_on_audio", audioWire);
for (const [key, value] of Object.entries({ kind: "video", blend: "normal", chroma: {} })) {
  reject("reserved", `reserved_segment_${key}`, plan([{ ...segment(1, 3, tr()), [key]: value }]));
}
reject("reserved", "reserved_root_adjustments", { ...canonical(), adjustments: [] });

const clamp = (p) => Math.min(1, Math.max(0, p));
const edge = (p, length) => Math.round(clamp(p) * length);
function placement(type, progress, width, height) {
  const p = clamp(progress);
  const [kind, direction] = type.split("-");
  const result = {
    priorDx: 0, priorDy: 0, priorScale: 1, currentDx: 0, currentDy: 0, currentScale: 1,
    revealX0: 0, revealY0: 0, revealX1: width, revealY1: height, mix: 1,
  };
  if (kind === "zoom") {
    result[direction === "in" ? "priorScale" : "currentScale"] += zoomGain * (direction === "in" ? p : 1 - p);
    result.mix = p;
  } else {
    const horizontal = direction === "left" || direction === "right";
    const negative = direction === "left" || direction === "up";
    const axis = horizontal ? "X" : "Y";
    const length = horizontal ? width : height;
    const offset = edge(p, length);
    const boundary = negative ? length - offset : offset;
    result[`reveal${axis}${negative ? 0 : 1}`] = boundary;
    if (kind === "slide") {
      result[`priorD${axis.toLowerCase()}`] = negative ? 0 - offset : offset;
      result[`currentD${axis.toLowerCase()}`] = negative ? boundary : offset - length;
    }
  }
  return result;
}
function samplePoint(f, layer, width, height, x, y) {
  return [[width, x, f[`${layer}Dx`]], [height, y, f[`${layer}Dy`]]].map(([size, pos, shift]) => {
    const center = size / 2;
    return center + ((pos + 0.5) - center) / f[`${layer}Scale`] - shift;
  });
}
function reveals(f, x, y) {
  return x >= f.revealX0 && x < f.revealX1 && y >= f.revealY0 && y < f.revealY1;
}

const dyadic = [-1, ...Array.from({ length: 65 }, (_, n) => n / 64), 2];
const irregular = [...Array.from({ length: 20 }, (_, n) => (n + 1) / 23), 0.0003, 0.0004, 0.9996, 0.9997];
const dimensions = [[1280, 720], [720, 1280], [1081, 607], [7, 5], [1, 1]];
const edges = [1, 2, 5, 6, 7, 16, 607, 720, 1080, 1081, 1280, 1920, 2160, 3840].flatMap((lengthPx) =>
  [...dyadic, ...irregular].map((progress, index) =>
    ({ id: `edge_${lengthPx}_${index}`, progress, lengthPx, edge: edge(progress, lengthPx) })));
function frameRows(progresses, sizes, label) {
  return types.flatMap((type) => sizes.flatMap(([width, height]) => progresses.map((progress, index) => ({
    id: `${label}_${type}_${width}x${height}_${index}`, type, progress, width, height, frame: placement(type, progress, width, height),
  }))));
}
const frames = { exact: frameRows(dyadic, dimensions, "exact"), approx: frameRows(irregular, [[1081, 607]], "approx") };
function pointRows({ id, type, progress, width, height, frame }) {
  const xs = new Set([0, width - 1, Math.floor(width / 2), frame.revealX0 - 1, frame.revealX0, frame.revealX1 - 1, frame.revealX1]);
  const ys = new Set([0, height - 1, Math.floor(height / 2), frame.revealY0 - 1, frame.revealY0, frame.revealY1 - 1, frame.revealY1]);
  return [...xs].filter((x) => x >= 0 && x < width).flatMap((x) =>
    [...ys].filter((y) => y >= 0 && y < height).map((y) => ({
      id: `${id}_${x}_${y}`, type, progress, width, height, x, y, reveals: reveals(frame, x, y),
      prior: samplePoint(frame, "prior", width, height, x, y), current: samplePoint(frame, "current", width, height, x, y),
    })));
}
const pointFrames = frameRows([0, 0.25, 0.5, 0.75, 1], dimensions, "point");
const points = {
  exact: pointFrames.filter((row) => !row.type.startsWith("zoom") || row.progress === 0 || row.progress === 1).flatMap(pointRows),
  approx: [...pointFrames.filter((row) => row.progress > 0 && row.progress < 1), ...frames.approx]
    .filter((row) => row.type.startsWith("zoom")).flatMap(pointRows),
};
const grids = frameRows([0.25, 0.5, 0.75], [[4, 2], [5, 3], [7, 5], [16, 9]], "grid")
  .filter((row) => !row.type.startsWith("zoom"))
  .map(({ id, type, progress, width, height, frame }) => {
    const count = width * height;
    const prior = Array.from({ length: count }, (_, n) => 10 + n);
    const current = prior.map((n) => n + Math.max(10, count));
    const out = prior.map((_, index) => {
      const x = index % width;
      const y = Math.floor(index / width);
      const visible = reveals(frame, x, y);
      const [u, v] = samplePoint(frame, visible ? "current" : "prior", width, height, x, y);
      return (visible ? current : prior)[Math.floor(v) * width + Math.floor(u)];
    });
    return { id, type, progress, width, height, prior, current, out };
  });

const ids = [...valid, ...v1Ignored, ...invalid].map(({ id }) => id);
assert.equal(new Set(ids).size, ids.length);
for (const entry of valid) {
  const wire = JSON.parse(entry.plan);
  const segments = wire.videoLayers[0].segments;
  assert.deepEqual(entry.transitions, segments.map((s) => s.transitionIn ?? null), entry.id);
  assert.deepEqual(entry.priors, segments.map((s, i) => {
    if (!s.transitionIn) return null;
    const prev = segments[i - 1];
    return prev && us(prev.end) === us(s.start) ? held(i - 1, prev.end) : background;
  }), entry.id);
  assert.deepEqual(entry.windowsUs, segments.map((s) => {
    if (!s.transitionIn) return null;
    const startUs = us(s.start);
    const endUs = Math.min(us(s.start + s.transitionIn.durationSec), us(s.end), us(wire.output.durationSec));
    return endUs > startUs ? [startUs, endUs] : null;
  }), entry.id);
}
for (const { id, frame } of [...frames.exact, ...frames.approx]) {
  assert(Object.values(frame).every((value) => !Object.is(value, -0)), id);
}
for (const row of [...points.exact, ...points.approx]) {
  const { id, type, progress: p, width, height } = row;
  const { mix } = placement(type, p, width, height);
  const checkBounds = ([u, v]) => assert(u >= 0.5 && u <= width - 0.5 && v >= 0.5 && v <= height - 0.5, id);
  if (p <= 0 || (p < 1 && (!row.reveals || mix < 1))) checkBounds(row.prior);
  if (p >= 1 || (p > 0 && row.reveals && mix > 0)) checkBounds(row.current);
}
for (const { id, prior, current, out } of grids) {
  const source = new Set([...prior, ...current]);
  assert(out.every((value) => source.has(value)), id);
}

const file = {
  schema: 1,
  source: ".omc/plans/render-plan-v2-trans-motion-spec.md sections 3, 4, 6 and 10, generated by scripts/gen-transition-motion-vectors.mjs (node built-ins only, never lib/)",
  supportedFeatures, capabilities, types, zoomGain, plans: { valid, v1Ignored, invalid }, edges, frames, points, grids,
};
const content = `${JSON.stringify(file, null, 2)}\n`;
if (check) {
  if (!existsSync(out) || readFileSync(out, "utf8") !== content) {
    console.error(`${out} differs from the regenerated vectors`);
    process.exitCode = 1;
  } else console.log(`ok: ${out} matches`);
} else {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, content);
  console.log(`wrote ${out}`);
}
