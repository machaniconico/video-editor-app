/**
 * 2B cubic-bezier keyframe export and 2A animated text / karaoke export (pure JS, no wire change).
 * Every plan built here is checked against the PlanParser.swift / PlanParser.kt rules for the fields touched.
 */
import { describe, expect, it, vi } from "vitest";
import { TEXT_ANIMATION_PRESETS } from "../lib/editor-context";
import type { TextAnimationType, TextOverlay, TimelineClip, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { EASING_CURVE_PRESETS, interpolateKeyframes, type Keyframe, type KeyframeProperty } from "../lib/keyframes";
import { buildRenderPlan, normalizeOpacityKeys, normalizeTransformKeys, opacityAt, transformAt } from "../lib/render-plan";
import { MAX_BEZIER_SEGMENTS, MAX_KEYS_PER_PROP } from "../lib/render-plan/bezier-expand";
import { MAX_TEXT_SLICES_PER_OVERLAY } from "../lib/render-plan/text-animation-export";
import type { OpacityKey, RenderPlan, SegmentKey, TextLayer, TransformKey } from "../lib/render-plan/types";
import { evaluateTextAnimation, splitGraphemes, tokenizeCaptionWords } from "../lib/text-animation";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };

function project(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "2a-2b fixture",
    videoUri: "file:///legacy.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
    trimStart: 0,
    trimEnd: 10,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [],
    ...overrides,
  };
}

function videoClip(keyframes: Keyframe[], overrides: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id: "clip",
    sourceUri: "file:///clip.mp4",
    name: "clip",
    duration: 10,
    trimStart: 0,
    trimEnd: 10,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    keyframes,
    ...overrides,
  } as TimelineClip;
}

function keyframePlan(keyframes: Keyframe[]): RenderPlan {
  const tracks = [{
    id: "video", type: "video" as const, label: "video", clips: [videoClip(keyframes)],
    isMuted: false, isSolo: false, volume: 1, color: "#fff",
  }];
  return buildRenderPlan(project({ tracks }), settings);
}

function overlay(id: string, overrides: Partial<TextOverlay> = {}): TextOverlay {
  return {
    id,
    text: "Hello big world",
    fontSize: 20,
    color: "#ffffff",
    position: "center",
    bold: false,
    italic: false,
    x: 25,
    y: 50,
    rotation: 0,
    startTime: 1,
    endTime: 6,
    ...overrides,
  };
}

function textPlan(overlays: TextOverlay[], duration = 10, fps: ExportSettings["fps"] = 30): RenderPlan {
  return buildRenderPlan(project({ duration, trimEnd: duration, textOverlays: overlays }), { ...settings, fps });
}

let kfId = 0;
function kf(property: KeyframeProperty, time: number, value: number, easing: Keyframe["easing"] = "linear", bezier?: number[]): Keyframe {
  kfId += 1;
  return { id: `k${kfId}`, property, time, value, easing, ...(bezier ? { bezier: bezier as Keyframe["bezier"] } : {}) };
}

// ---------------------------------------------------------------------------
// Native wire invariants (PlanParser.swift parseKeyframes / text, PlanParser.kt equivalents)
// ---------------------------------------------------------------------------

const KEY_RANGES: Record<string, readonly [number, number]> = {
  opacity: [0, 1], x: [-1, 1], y: [-1, 1], scale: [0, 3], rotation: [-360, 360],
};
const KEY_ORDER = ["opacity", "x", "y", "scale", "rotation"];
const EASES = ["linear", "ease-in", "ease-out", "ease-in-out"];
const isWireNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value) && Number.isFinite(Math.fround(value));
const isTime = (value: unknown) => isWireNumber(value) && (value as number) >= 0 && (value as number) <= 86_400;

function wireKeyProblems(keys: readonly SegmentKey[]): string[] {
  const problems: string[] = [];
  if (!(keys.length >= 1 && keys.length <= KEY_ORDER.length * 256)) problems.push(`key count ${keys.length}`);
  let previousRank = -1;
  let previousTime = Number.NEGATIVE_INFINITY;
  let count = 0;
  for (const key of keys) {
    if (Object.keys(key).sort().join() !== "ease,prop,t,v") problems.push(`key members ${Object.keys(key)}`);
    const rank = KEY_ORDER.indexOf(key.prop);
    if (rank < 0) problems.push(`prop ${key.prop}`);
    if (!isTime(key.t)) problems.push(`t ${key.t}`);
    if (!isWireNumber(key.v)) problems.push(`v ${key.v}`);
    const [min, max] = KEY_RANGES[key.prop] ?? [0, 0];
    if (!(key.v >= min && key.v <= max)) problems.push(`${key.prop} v ${key.v} out of [${min}, ${max}]`);
    if (!EASES.includes(key.ease)) problems.push(`ease ${key.ease}`);
    if (!(rank > previousRank || (rank === previousRank && key.t > previousTime))) problems.push(`order ${key.prop}@${key.t}`);
    count = rank === previousRank ? count + 1 : 1;
    if (count > 256) problems.push(`${key.prop} has more than 256 keys`);
    previousRank = rank;
    previousTime = key.t;
  }
  return problems;
}

function wireColorOk(color: unknown): boolean {
  return Array.isArray(color) && color.length === 4 && color.every((value) => isWireNumber(value) && value >= 0 && value <= 1);
}

function wireTextProblems(layer: TextLayer): string[] {
  const problems: string[] = [];
  const at = `${layer.id}`;
  if (typeof layer.id !== "string" || layer.id.length === 0) problems.push(`${at}: id`);
  if (typeof layer.text !== "string") problems.push(`${at}: text`);
  if (!isTime(layer.start) || !isTime(layer.end) || !(layer.end > layer.start)) problems.push(`${at}: window ${layer.start}..${layer.end}`);
  if (!isWireNumber(layer.fontSizePx) || !(layer.fontSizePx > 0)) problems.push(`${at}: fontSizePx ${layer.fontSizePx}`);
  if (!isWireNumber(layer.lineHeight) || !(layer.lineHeight > 0)) problems.push(`${at}: lineHeight`);
  if (!["left", "center", "right"].includes(layer.align)) problems.push(`${at}: align`);
  for (const name of ["x", "y", "rotationDeg", "letterSpacingPx"] as const) {
    if (!isWireNumber(layer[name])) problems.push(`${at}: ${name} ${layer[name]}`);
  }
  if (typeof layer.bold !== "boolean" || typeof layer.italic !== "boolean") problems.push(`${at}: bold/italic`);
  if (!(layer.fontFamily === null || typeof layer.fontFamily === "string")) problems.push(`${at}: fontFamily`);
  if (!wireColorOk(layer.color)) problems.push(`${at}: color ${layer.color}`);
  if (layer.outline && (!wireColorOk(layer.outline.color) || !isWireNumber(layer.outline.widthPx))) problems.push(`${at}: outline`);
  if (layer.shadow && (!wireColorOk(layer.shadow.color) ||
      ![layer.shadow.dx, layer.shadow.dy, layer.shadow.blurPx].every(isWireNumber))) problems.push(`${at}: shadow`);
  if (layer.background && (!wireColorOk(layer.background.color) ||
      ![layer.background.padH, layer.background.padV, layer.background.radiusPx].every(isWireNumber))) problems.push(`${at}: background`);
  return problems;
}

function expectWireValid(plan: RenderPlan): void {
  // JSON round trip: no NaN / Infinity / undefined survives into the wire.
  expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
  const problems: string[] = [];
  for (const layer of plan.videoLayers) {
    for (const segment of layer.segments) if (segment.keyframes) problems.push(...wireKeyProblems(segment.keyframes));
  }
  for (const text of plan.texts) problems.push(...wireTextProblems(text));
  const ids = plan.texts.map((text) => text.id);
  if (new Set(ids).size !== ids.length) problems.push("duplicate text ids");
  expect(problems).toStrictEqual([]);
}

// ---------------------------------------------------------------------------
// Pre-change normalizers (verbatim copy of HEAD 66318bd), the byte-identity oracle.
// ---------------------------------------------------------------------------

function legacyOpacityKeys(raw: unknown, clipOffset: number): OpacityKey[] {
  if (!Array.isArray(raw)) return [];
  const byTime = new Map<number, OpacityKey>();
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { property, time, value, easing } = entry;
    if (property !== "opacity" || !Number.isFinite(time) || !Number.isFinite(value)) continue;
    const t = clipOffset + time;
    if (!(t >= 0 && t <= 86_400)) continue;
    const v = Math.max(0, Math.min(value, 100)) / 100;
    const ease = easing === "ease-in" || easing === "ease-out" || easing === "ease-in-out" ? easing : "linear";
    byTime.set(t, { prop: "opacity", t: t || 0, v, ease });
  }
  const keys = [...byTime.values()].sort((a, b) => a.t - b.t);
  return keys.some((key) => key.v !== 1) ? keys : [];
}

const LEGACY_RANGES = { x: [-100, 100], y: [-100, 100], scale: [0, 300], rotation: [-360, 360] } as const;
const LEGACY_IDENTITY = { x: 0, y: 0, scale: 1, rotation: 0 } as const;
function legacyTransformKeys(raw: unknown, clipOffset: number): TransformKey[] {
  if (!Array.isArray(raw)) return [];
  const groups: Record<TransformKey["prop"], Map<number, TransformKey>> = {
    x: new Map(), y: new Map(), scale: new Map(), rotation: new Map(),
  };
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { property: prop, time, value, easing } = entry as Record<string, unknown>;
    if (prop !== "x" && prop !== "y" && prop !== "scale" && prop !== "rotation") continue;
    if (typeof time !== "number" || typeof value !== "number" ||
        !Number.isFinite(time) || !Number.isFinite(value)) continue;
    const t = clipOffset + time;
    if (!(t >= 0 && t <= 86_400)) continue;
    const [min, max] = LEGACY_RANGES[prop];
    const v = Math.max(min, Math.min(value, max)) / (prop === "rotation" ? 1 : 100);
    const ease = easing === "ease-in" || easing === "ease-out" || easing === "ease-in-out" ? easing : "linear";
    groups[prop].set(t, { prop, t: t || 0, v: v || 0, ease });
  }
  return (["x", "y", "scale", "rotation"] as const).flatMap((prop) => {
    const keys = [...groups[prop].values()];
    return keys.some((key) => key.v !== LEGACY_IDENTITY[prop]) ? keys.sort((a, b) => a.t - b.t) : [];
  });
}

// ---------------------------------------------------------------------------
// 2B — cubic-bezier keyframes
// ---------------------------------------------------------------------------

const NORMALIZE: Record<KeyframeProperty, (value: number) => number> = {
  opacity: (value) => Math.max(0, Math.min(value, 100)) / 100,
  x: (value) => Math.max(-100, Math.min(value, 100)) / 100,
  y: (value) => Math.max(-100, Math.min(value, 100)) / 100,
  scale: (value) => Math.max(0, Math.min(value, 300)) / 100,
  rotation: (value) => Math.max(-360, Math.min(value, 360)),
};

function exportedAt(property: KeyframeProperty, keyframes: Keyframe[], offset: number, t: number): number {
  if (property === "opacity") return opacityAt(normalizeOpacityKeys(keyframes, offset), t);
  return transformAt(normalizeTransformKeys(keyframes, offset), t)[property];
}

/** Largest |exported - preview| over 100 samples, as a fraction of the span's normalized change. */
function maxRelativeError(property: KeyframeProperty, keyframes: Keyframe[], offset: number): number {
  const times = keyframes.map((k) => k.time);
  const t0 = Math.min(...times);
  const t1 = Math.max(...times);
  const values = keyframes.map((k) => NORMALIZE[property](k.value));
  const delta = Math.max(...values) - Math.min(...values) || 1;
  let worst = 0;
  for (let i = 0; i <= 100; i++) {
    const time = t0 + ((t1 - t0) * i) / 100;
    const preview = NORMALIZE[property](interpolateKeyframes(keyframes, property, time));
    worst = Math.max(worst, Math.abs(exportedAt(property, keyframes, offset, offset + time) - preview) / delta);
  }
  return worst;
}

const SPANS: Record<KeyframeProperty, [number, number]> = {
  opacity: [0, 100], x: [-100, 100], y: [100, -100], scale: [0, 300], rotation: [-360, 360],
};

describe("2B cubic-bezier keyframe export", () => {
  it("B-01 all 9 easing presets track the preview within 0.005 for every property", () => {
    expect(EASING_CURVE_PRESETS).toHaveLength(9);
    for (const preset of EASING_CURVE_PRESETS) {
      for (const property of Object.keys(SPANS) as KeyframeProperty[]) {
        const [from, to] = SPANS[property];
        const keyframes = [kf(property, 0.5, from), kf(property, 2.5, to, preset.easing, [...preset.bezier])];
        const error = maxRelativeError(property, keyframes, 1.25);
        expect(error, `${preset.id} ${property}`).toBeLessThanOrEqual(0.005);
        const keys = property === "opacity" ? normalizeOpacityKeys(keyframes, 1.25) : normalizeTransformKeys(keyframes, 1.25);
        expect(wireKeyProblems(keys), `${preset.id} ${property}`).toStrictEqual([]);
        if (preset.easing !== "cubic-bezier") expect(keys).toHaveLength(2);
        else expect(keys.length).toBeLessThanOrEqual(MAX_BEZIER_SEGMENTS + 1);
      }
    }
  });

  it("B-02 cubic-bezier spans become ascending linear keys from the start key to the end key", () => {
    const keyframes = [kf("opacity", 0, 0, "ease-in"), kf("opacity", 2, 100, "cubic-bezier", [0.16, 1, 0.3, 1])];
    const keys = normalizeOpacityKeys(keyframes, 3);
    expect(keys[0]).toStrictEqual({ prop: "opacity", t: 3, v: 0, ease: "ease-in" });
    expect(keys[keys.length - 1]).toStrictEqual({ prop: "opacity", t: 5, v: 1, ease: "linear" });
    expect(keys.length).toBeGreaterThan(4);
    expect(keys.slice(1).every((key) => key.ease === "linear")).toBe(true);
    for (let i = 1; i < keys.length; i++) expect(keys[i].t).toBeGreaterThan(keys[i - 1].t);
  });

  it("B-03 overshooting curves are clamped to the parser ranges", () => {
    const overshoot = EASING_CURVE_PRESETS.filter((preset) => preset.bezier[1] > 1 || preset.bezier[3] < 0);
    expect(overshoot.map((preset) => preset.id)).toStrictEqual(["ease-out-back", "ease-in-back", "spring-soft"]);
    for (const preset of overshoot) {
      for (const property of Object.keys(SPANS) as KeyframeProperty[]) {
        for (const [from, to] of [SPANS[property], [SPANS[property][1], SPANS[property][0]]]) {
          const keyframes = [kf(property, 0, from), kf(property, 1, to, "cubic-bezier", [...preset.bezier])];
          const plan = keyframePlan(keyframes);
          expectWireValid(plan);
          const keys = plan.videoLayers[0].segments[0].keyframes ?? [];
          const [min, max] = KEY_RANGES[property];
          expect(keys.some((key) => key.v === min || key.v === max), `${preset.id} ${property}`).toBe(true);
          expect(maxRelativeError(property, keyframes, 0), `${preset.id} ${property}`).toBeLessThanOrEqual(0.005);
        }
      }
    }
    // Extreme control points are sanitized to y in [-1, 2] and still clamp.
    const extreme = [kf("scale", 0, 100), kf("scale", 1, 300, "cubic-bezier", [0.5, 50, 0.5, -50])];
    expectWireValid(keyframePlan(extreme));
  });

  it("B-04 linear / ease-in / ease-out / ease-in-out and invalid curves keep the pre-change bytes", () => {
    const inputs: unknown[] = [
      [kf("opacity", 0, 0), kf("opacity", 1, 100, "ease-in"), kf("opacity", 2, 30, "ease-out"), kf("opacity", 3, 80, "ease-in-out")],
      [kf("x", 0, -50), kf("x", 1, 50, "linear"), kf("scale", 0, 100), kf("scale", 2, 250, "ease-in-out"), kf("rotation", 1, 90, "ease-out")],
      [kf("opacity", 0, 0), kf("opacity", 1, 100, "cubic-bezier")],
      [kf("opacity", 0, 0), kf("opacity", 1, 100, "cubic-bezier", [Number.NaN, 0, 1, 1])],
      [kf("y", 0, 0), kf("y", 1, 100, "cubic-bezier", [0.1, 0.2] as unknown as number[])],
      [kf("rotation", 0, 0), { ...kf("rotation", 1, 45, "cubic-bezier"), bezier: "0.1,0.2,0.3,0.4" }],
      [kf("x", 0, 0), kf("x", 1, 20, "ease-in", [0.16, 1, 0.3, 1])],
      [kf("opacity", 0, 100), kf("opacity", 1, 100, "cubic-bezier", [0.16, 1, 0.3, 1])],
      [kf("scale", 0, 100), kf("scale", 1, 100, "cubic-bezier", [0.16, 1, 0.3, 1])],
      [kf("opacity", Number.NaN, 0), kf("opacity", Number.POSITIVE_INFINITY, 50), kf("opacity", 1, Number.NaN), null, "x", [1]],
      "not an array",
    ];
    for (const [index, raw] of inputs.entries()) {
      for (const offset of [0, 2.5]) {
        expect(JSON.stringify(normalizeOpacityKeys(raw, offset)), `opacity #${index}`).toBe(JSON.stringify(legacyOpacityKeys(raw, offset)));
        expect(JSON.stringify(normalizeTransformKeys(raw, offset)), `transform #${index}`).toBe(JSON.stringify(legacyTransformKeys(raw, offset)));
      }
    }
  });

  it("B-05 NaN / Infinity / duplicate / out-of-range times stay valid", () => {
    const keyframes = [
      kf("opacity", 0, 0),
      kf("opacity", Number.NaN, 50, "cubic-bezier", [0.16, 1, 0.3, 1]),
      kf("opacity", Number.POSITIVE_INFINITY, 50, "cubic-bezier", [0.16, 1, 0.3, 1]),
      kf("opacity", 1, 40, "linear"),
      kf("opacity", 1, 80, "cubic-bezier", [0.83, 0, 0.17, 1]), // duplicate time: the later one wins
      kf("opacity", 1 + 1e-12, 20, "cubic-bezier", [0.34, 1.56, 0.64, 1]), // tiny span
      kf("opacity", 90_000, 10, "cubic-bezier", [0.16, 1, 0.3, 1]), // beyond 86 400 s
      kf("x", 0, 0),
      kf("x", 2, 100, "cubic-bezier", [Number.NaN, 1, 0.3, 1]),
    ];
    const opacity = normalizeOpacityKeys(keyframes, 0);
    expect(wireKeyProblems(opacity)).toStrictEqual([]);
    expect(opacity.find((key) => key.t === 1)?.v).toBe(0.8);
    expect(opacity.filter((key) => key.t > 1 && key.t <= 1 + 1e-12)).toHaveLength(1);
    expect(opacity.every((key) => key.t <= 86_400)).toBe(true);
    // The x span has an invalid curve: exported as before (two linear keys).
    expect(normalizeTransformKeys(keyframes, 0)).toStrictEqual(legacyTransformKeys(keyframes, 0));
    expectWireValid(keyframePlan(keyframes));
  });

  it("B-06 many cubic-bezier spans stay within 256 keys per property", () => {
    const keyframes: Keyframe[] = [];
    for (let i = 0; i < 200; i++) {
      keyframes.push(kf("opacity", i * 0.1, i % 2 === 0 ? 0 : 100, "cubic-bezier", [0.83, 0, 0.17, 1]));
      keyframes.push(kf("rotation", i * 0.1, i % 2 === 0 ? -360 : 360, "cubic-bezier", [0.34, 1.56, 0.64, 1]));
    }
    const plan = keyframePlan(keyframes);
    expectWireValid(plan);
    const keys = plan.videoLayers[0].segments[0].keyframes ?? [];
    expect(keys.filter((key) => key.prop === "opacity").length).toBeLessThanOrEqual(MAX_KEYS_PER_PROP);
    expect(keys.filter((key) => key.prop === "opacity").length).toBeGreaterThan(200);
    // Few spans: the full 64-chord budget is used where needed and the fit is tight.
    const few = [kf("opacity", 0, 0), kf("opacity", 1, 100, "cubic-bezier", [0.83, 0, 0.17, 1])];
    expect(maxRelativeError("opacity", few, 0)).toBeLessThanOrEqual(0.005);
  });
});

// ---------------------------------------------------------------------------
// 2A — animated text and karaoke
// ---------------------------------------------------------------------------

const ANIMATED_TYPES = TEXT_ANIMATION_PRESETS.map((preset) => preset.type).filter((type) => type !== "none");
const PX_SCALE = 1920 / 360;

/** Base slices: layers that are not karaoke highlight layers. */
const baseSlices = (texts: readonly TextLayer[]) => texts.filter((text) => !/__h[lb]$/.test(text.id));

function expectSlicesOrdered(texts: readonly TextLayer[], window: { start: number; end: number }): void {
  const slices = baseSlices(texts);
  for (const [index, slice] of slices.entries()) {
    expect(slice.start).toBeGreaterThanOrEqual(window.start);
    expect(slice.end).toBeLessThanOrEqual(window.end);
    if (index > 0) expect(slice.start).toBeGreaterThanOrEqual(slices[index - 1].end);
  }
}

describe("2A animated text export", () => {
  it("A-01 static overlays keep the single pre-change TextLayer", () => {
    const expected: TextLayer = {
      id: "static", text: "Hello big world", start: 1, end: 6, x: 480, y: 540, rotationDeg: 0, fontSizePx: 107,
      fontFamily: null, bold: false, italic: false, align: "left", letterSpacingPx: 0, lineHeight: 1, color: [1, 1, 1, 1],
    };
    const variants: Partial<TextOverlay>[] = [
      {},
      { animationIn: { type: "none", duration: 0.5 }, animationOut: { type: "none", duration: 0.5 } },
      { wordHighlight: { enabled: false, activeColor: "#FFE600" } },
      { animationIn: undefined, animationOut: undefined, wordHighlight: undefined },
    ];
    const reference = JSON.stringify(textPlan([overlay("static")]));
    for (const variant of variants) {
      const plan = textPlan([overlay("static", variant)]);
      expect(plan.texts).toStrictEqual([expected]);
      expect(JSON.stringify(plan)).toBe(reference);
    }
    // Styled static text also stays one layer with the base id.
    const styled = textPlan([overlay("styled", {
      outline: { color: "#000", width: 2 }, shadow: { color: "#000", offsetX: 1, offsetY: 1, blur: 2 },
      background: { color: "#123456", opacity: 0.5, paddingH: 4, paddingV: 2, borderRadius: 3 },
    })]);
    expect(styled.texts.map((text) => text.id)).toStrictEqual(["styled"]);
  });

  it("A-02 every animation (in and out) compiles to valid non-overlapping slices that follow the preview", () => {
    expect(ANIMATED_TYPES).toHaveLength(13);
    for (const type of ANIMATED_TYPES) {
      for (const phase of ["animationIn", "animationOut"] as const) {
        const input = overlay("anim", { [phase]: { type, duration: 0.6 } });
        const plan = textPlan([input]);
        expectWireValid(plan);
        expectSlicesOrdered(plan.texts, { start: 1, end: 6 });
        expect(plan.texts.length, `${type} ${phase}`).toBeGreaterThan(1);
        expect(plan.texts.length).toBeLessThanOrEqual(MAX_TEXT_SLICES_PER_OVERLAY);
        expect(plan.texts.map((text) => text.id)).toStrictEqual(plan.texts.map((_, index) => `anim__f${index}`));
        // One hold slice covers the resting middle.
        const holds = plan.texts.filter((text) => text.end - text.start > 1);
        expect(holds, `${type} ${phase}`).toHaveLength(1);
        expect(holds[0]).toMatchObject({ text: "Hello big world", x: 480, y: 540, fontSizePx: 107, rotationDeg: 0, color: [1, 1, 1, 1] });
        // Each slice is the preview state at its midpoint.
        for (const slice of plan.texts) {
          const state = evaluateTextAnimation(input, (slice.start + slice.end) / 2);
          expect(slice.color[3]).toBeCloseTo(state.opacity, 12);
          expect(slice.x).toBeCloseTo(480 + state.translateX * PX_SCALE, 9);
          expect(slice.y).toBeCloseTo(540 + state.translateY * PX_SCALE, 9);
          expect(slice.fontSizePx).toBeCloseTo(Math.max(1, 107 * state.scale), 9);
          expect(slice.rotationDeg).toBeCloseTo(state.rotationDeg, 9);
          expect(slice.color[3]).toBeGreaterThan(0.001);
        }
        // Slices during the animation are at most one output frame long (typewriter merges equal frames); cuts sit
        // on the microsecond grid natives sample at, so a slice can be up to 1 µs longer than 1 / 30.
        const animated = plan.texts.filter((text) => text !== holds[0]);
        if (type !== "typewriter") expect(animated.every((text) => text.end - text.start <= 1 / 30 + 1e-6), `${type} ${phase}`).toBe(true);
      }
    }
  });

  it("A-03 progressions: fade opacity rises, slide travels, scale grows, rotate settles", () => {
    const series = (type: TextAnimationType, pick: (text: TextLayer) => number) =>
      textPlan([overlay("p", { animationIn: { type, duration: 0.5 } })]).texts.map(pick);
    const ascending = (values: number[]) => values.every((value, i) => i === 0 || value >= values[i - 1] - 1e-12);
    const fadeIn = series("fade-in", (text) => text.color[3]);
    expect(fadeIn[0]).toBeLessThan(0.1);
    expect(ascending(fadeIn)).toBe(true);
    expect(fadeIn[fadeIn.length - 1]).toBe(1);
    const slideUp = series("slide-up", (text) => text.y);
    expect(slideUp[0]).toBeGreaterThan(540 + 40 * PX_SCALE);
    expect(slideUp.every((value, i) => i === 0 || value <= slideUp[i - 1])).toBe(true);
    expect(slideUp[slideUp.length - 1]).toBe(540);
    const slideLeft = series("slide-left", (text) => text.x);
    expect(slideLeft[0]).toBeGreaterThan(480);
    const scaleUp = series("scale-up", (text) => text.fontSizePx);
    expect(scaleUp[0]).toBeLessThan(107 * 0.5);
    expect(ascending(scaleUp)).toBe(true);
    const rotate = series("rotate-in", (text) => Math.abs(text.rotationDeg));
    expect(rotate[0]).toBeGreaterThan(80);
    expect(rotate[rotate.length - 1]).toBe(0);
    const fadeOut = textPlan([overlay("o", { animationOut: { type: "fade-out", duration: 0.5 } })]).texts;
    expect(fadeOut[0]).toMatchObject({ start: 1, color: [1, 1, 1, 1] });
    expect(fadeOut[fadeOut.length - 1].color[3]).toBeLessThan(0.1);
    // Colours of outline / shadow / background fade with the text.
    const styled = textPlan([overlay("s", {
      animationIn: { type: "fade-in", duration: 0.5 },
      outline: { color: "#000", width: 2 }, shadow: { color: "#000", offsetX: 1, offsetY: 1, blur: 2 },
      background: { color: "#123456", opacity: 0.5, paddingH: 4, paddingV: 2, borderRadius: 3 },
    })]);
    expectWireValid(styled);
    for (const text of styled.texts) {
      expect(text.outline?.color[3]).toBeCloseTo(text.color[3], 12);
      expect(text.shadow?.color[3]).toBeCloseTo(text.color[3], 12);
      expect(text.background?.color[3]).toBeCloseTo(0.5 * text.color[3], 12);
    }
  });

  it("A-04 typewriter reveals whole graphemes only (ZWJ emoji, flags, Japanese)", () => {
    const text = "👨‍👩‍👧‍👦家族🇯🇵で🏳️‍🌈テスト";
    const graphemes = splitGraphemes(text);
    const plan = textPlan([overlay("tw", { text, animationIn: { type: "typewriter", duration: 1 } })]);
    expectWireValid(plan);
    const shown = plan.texts.map((slice) => slice.text);
    expect(shown[0]).toBe(graphemes[0]);
    expect(shown[shown.length - 1]).toBe(text);
    for (const [index, value] of shown.entries()) {
      const parts = splitGraphemes(value);
      expect(parts).toStrictEqual(graphemes.slice(0, parts.length));
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)).toBe(false);
      if (index > 0) expect(parts.length).toBeGreaterThan(splitGraphemes(shown[index - 1]).length);
    }
    expect(new Set(shown).size).toBe(graphemes.length);
  });

  it("A-05 karaoke cuts at word boundaries and highlights the active word", () => {
    const input = overlay("k", { wordHighlight: { enabled: true, activeColor: "#FF0000", activeBackgroundColor: "#111111" } });
    const plan = textPlan([input]);
    expectWireValid(plan);
    const spans = tokenizeCaptionWords(input.text, 1, 6).filter((span) => !span.isWhitespace);
    const slices = baseSlices(plan.texts);
    expect(slices.map((slice) => [slice.start, slice.end])).toStrictEqual(spans.map((span) => [span.start, span.end]));
    expect(plan.texts.map((text) => [text.id, text.text, text.color])).toStrictEqual([
      ["k__f0", "Hello big world", [1, 1, 1, 1]],
      ["k__f0__hl", "Hello", [1, 0, 0, 1]],
      ["k__f1", "Hello big world", [1, 1, 1, 1]],
      ["k__f1__hl", "Hello big", [1, 0, 0, 1]],
      ["k__f1__hb", "Hello ", [1, 1, 1, 1]],
      ["k__f2", "Hello big world", [1, 1, 1, 1]],
      ["k__f2__hl", "Hello big world", [1, 0, 0, 1]],
      ["k__f2__hb", "Hello big ", [1, 1, 1, 1]],
    ]);
    for (const text of plan.texts.filter((layer) => layer.id.includes("__h"))) {
      const base = plan.texts.find((layer) => layer.id === text.id.replace(/__h[lb]$/, ""));
      expect(text).toMatchObject({ start: base?.start, end: base?.end, x: base?.x, y: base?.y, fontSizePx: base?.fontSizePx });
      expect(text.shadow).toBeUndefined();
    }

    // Japanese without spaces: chunks of the tokenizer, a padded transparent box keeps glyphs in place.
    const ja = overlay("ja", {
      text: "今日はいい天気ですね。散歩に行こう！", alignment: "center",
      wordHighlight: { enabled: true, activeColor: "#22E58B" },
      background: { color: "#000000", opacity: 0.6, paddingH: 6, paddingV: 3, borderRadius: 4 },
    });
    const jaPlan = textPlan([ja]);
    expectWireValid(jaPlan);
    const jaSpans = tokenizeCaptionWords(ja.text, 1, 6).filter((span) => !span.isWhitespace);
    expect(baseSlices(jaPlan.texts)).toHaveLength(jaSpans.length);
    for (const layer of jaPlan.texts.filter((text) => text.id.includes("__h"))) {
      expect(layer.background).toMatchObject({ padH: 32, padV: 16, color: [0, 0, 0, 0] });
      expect(ja.text.startsWith(layer.text)).toBe(true);
    }

    // Multi-line centred, rotated or translucent text cannot place a prefix: plain slices only.
    for (const extra of [{ text: "Hello\nbig world", alignment: "center" as const }, { rotation: 15 }, { color: "rgba(255,255,255,0.5)" }]) {
      const fallback = textPlan([overlay("f", { ...extra, wordHighlight: { enabled: true, activeColor: "#FF0000" } })]);
      expectWireValid(fallback);
      expect(fallback.texts.filter((text) => text.id.includes("__h")), JSON.stringify(extra)).toStrictEqual([]);
    }
  });

  it("A-05b karaoke skips RTL / bidi text and translucent active colours, and cuts on grapheme boundaries", () => {
    const highlightIds = (plan: RenderPlan) => plan.texts.filter((text) => text.id.includes("__h")).map((text) => text.id);
    const texts = ["שלום עולם טוב", "مرحبا بالعالم الجميل", "Hello שלום world", "Hello \u202Eworld\u202C now"];
    for (const text of texts) {
      const plan = textPlan([overlay("r", { text, wordHighlight: { enabled: true, activeColor: "#FF0000" } })]);
      expectWireValid(plan);
      expect(highlightIds(plan), text).toStrictEqual([]);
      expect(plan.texts.map((layer) => layer.text)).toStrictEqual([text]);
    }

    const translucent = textPlan([overlay("t", { wordHighlight: { enabled: true, activeColor: "rgba(255,0,0,0.5)" } })]);
    expectWireValid(translucent);
    expect(highlightIds(translucent)).toStrictEqual([]);

    // The space and the combining acute are one grapheme, while the tokenizer starts a word at the mark.
    const text = "ab \u0301cd ef";
    const graphemes = splitGraphemes(text);
    const plan = textPlan([overlay("g", { text, wordHighlight: { enabled: true, activeColor: "#FF0000" } })]);
    expectWireValid(plan);
    const prefixes = plan.texts.filter((layer) => layer.id.includes("__h")).map((layer) => layer.text);
    expect(prefixes.length).toBeGreaterThan(0);
    for (const prefix of prefixes) {
      const parts = splitGraphemes(prefix);
      expect(parts, JSON.stringify(prefix)).toStrictEqual(graphemes.slice(0, parts.length));
    }
  });

  it.each(["Go 🎉", "🎉 🎈", "🇯🇵 🇺🇸", "Press 1️⃣", "Hello 世界", "123 世界"])(
    "A-05c karaoke exports %j as plain text when fallback fonts can shift the prefix",
    (text) => {
      const input = overlay("fallback", { text });
      const plan = textPlan([{ ...input, wordHighlight: { enabled: true, activeColor: "#FF0000" } }]);
      expectWireValid(plan);
      expect(plan.texts).toHaveLength(1);
      expect(plan.texts[0].id).not.toMatch(/__h[lb]$/);
      expect(plan.texts[0]).toStrictEqual({ ...textPlan([input]).texts[0], id: plan.texts[0].id });
    },
  );

  it.each(["Hello world", "こんにちは 世界", "Hello\n世界"])("A-05d karaoke preserves the highlight and cover layers for %j", (text) => {
    const plan = textPlan([overlay("safe", { text, wordHighlight: { enabled: true, activeColor: "#FF0000" } })]);
    expectWireValid(plan);
    const highlights = plan.texts.filter((layer) => layer.id.endsWith("__hl"));
    expect(highlights.length).toBeGreaterThan(1);
    expect(highlights[highlights.length - 1]).toMatchObject({ text, color: [1, 0, 0, 1] });
    expect(plan.texts.find((layer) => layer.id.endsWith("__hb"))).toMatchObject({ color: [1, 1, 1, 1] });
  });

  it("A-06 karaoke with an entrance highlights only once the text is opaque", () => {
    const input = overlay("kf", {
      animationIn: { type: "fade-in", duration: 0.5 }, wordHighlight: { enabled: true, activeColor: "#FF0000" },
    });
    const plan = textPlan([input]);
    expectWireValid(plan);
    expectSlicesOrdered(plan.texts, { start: 1, end: 6 });
    for (const layer of plan.texts.filter((text) => text.id.endsWith("__hl"))) expect(layer.start).toBeGreaterThanOrEqual(1.5 - 1e-9);
    expect(plan.texts.some((text) => text.id.endsWith("__hl"))).toBe(true);
  });

  it("A-07 long overlays are capped at 120 layers with a coarser step", () => {
    const long = overlay("long", {
      startTime: 0, endTime: 3000,
      animationIn: { type: "fade-in", duration: 1200 }, animationOut: { type: "slide-up", duration: 1200 },
    });
    const plan = textPlan([long], 3000, 60);
    expectWireValid(plan);
    expect(MAX_TEXT_SLICES_PER_OVERLAY).toBe(120);
    expect(plan.texts.length).toBeLessThanOrEqual(120);
    expect(plan.texts.length).toBeGreaterThan(50);
    expectSlicesOrdered(plan.texts, { start: 0, end: 3000 });
    expect(plan.texts[plan.texts.length - 1].end).toBeLessThanOrEqual(3000);

    const words = Array.from({ length: 400 }, (_, i) => `w${i}`).join(" ");
    const karaoke = overlay("many", { text: words, startTime: 0, endTime: 800, wordHighlight: { enabled: true, activeColor: "#FF0000" } });
    const karaokePlan = textPlan([karaoke], 800);
    expectWireValid(karaokePlan);
    expect(karaokePlan.texts.length).toBeLessThanOrEqual(MAX_TEXT_SLICES_PER_OVERLAY);
    expect(karaokePlan.texts.length).toBeGreaterThan(0);
  });

  it("A-08 windows clip to the output and degenerate inputs stay valid", () => {
    const clipped = textPlan([overlay("c", { startTime: -1, endTime: 20, animationIn: { type: "fade-in", duration: 2 }, animationOut: { type: "fade-out", duration: 2 } })]);
    expectWireValid(clipped);
    expectSlicesOrdered(clipped.texts, { start: 0, end: 10 });
    // The exit runs past the output end, so the last visible slice is fully opaque.
    expect(clipped.texts[clipped.texts.length - 1]).toMatchObject({ end: 10, color: [1, 1, 1, 1] });

    const odd = [
      overlay("nan", { animationIn: { type: "fade-in", duration: Number.NaN } }),
      overlay("inf", { animationIn: { type: "slide-up", duration: Number.POSITIVE_INFINITY } }),
      overlay("bogus", { animationIn: { type: "spin" as TextAnimationType, duration: 1 } }),
      overlay("zero", { animationOut: { type: "fade-out", duration: 0 } }),
    ];
    const plan = textPlan(odd);
    expectWireValid(plan);
    expect(plan.texts.map((text) => text.id)).toStrictEqual(["nan", "inf", "bogus", "zero"]);

    const multi = textPlan([
      overlay("a", { animationIn: { type: "bounce", duration: 0.4 } }),
      overlay("b", { animationIn: { type: "glitch", duration: 0.4 }, wordHighlight: { enabled: true, activeColor: "not a colour" } }),
    ], 10, 24);
    expectWireValid(multi);
    expect(multi.texts.filter((text) => text.id.endsWith("__hl")).every((text) => text.color.join() === [1, 230 / 255, 0, 1].join())).toBe(true);
  });
});

describe("2A / 2B review round 2 regressions", () => {
  it("follows the preview on the steep sub-microsecond end of an opacity curve", () => {
    const keyframes = [kf("opacity", 0, 0), kf("opacity", 1.0000005, 100, "cubic-bezier", [1, 2, 1, 0])];
    const plan = keyframePlan(keyframes);
    expectWireValid(plan);
    const keys = (plan.videoLayers[0].segments[0].keyframes ?? []).filter((key): key is OpacityKey => key.prop === "opacity");
    expect(keys.length).toBeLessThanOrEqual(65);
    const preview = NORMALIZE.opacity(interpolateKeyframes(keyframes, "opacity", 1));
    expect(preview).toBeCloseTo(0.976752, 5);
    expect(Math.abs(opacityAt(keys, 1) - preview)).toBeLessThanOrEqual(0.005);
  });

  it("allocates distinct IDs for authored, duplicate, and missing IDs", () => {
    const staticPlan = textPlan([overlay("text-1"), overlay("")]);
    expectWireValid(staticPlan);
    expect(staticPlan.texts).toHaveLength(2);
    expect(staticPlan.texts[0].id).toBe("text-1");
    const plan = textPlan([
      overlay("text-1"),
      overlay(""),
      overlay("text-1"),
      overlay("", { animationIn: { type: "fade-in", duration: 0.5 } }),
      overlay("text-3__f0"),
    ]);
    const ids = plan.texts.map((layer) => layer.id);
    expect(ids[0]).toBe("text-1");
    expect(ids).toHaveLength(new Set(ids).size);
    expect(ids.at(-1)).toBe("text-3__f0");
    expectWireValid(plan);
  });

  it.each(["color", "outline", "shadow", "background"] as const)("falls back for non-string %s colors only with active text effects", (field) => {
    const color = [1, 0, 0, 1] as unknown as string;
    const style = {
      color,
      outline: { color, width: 2 },
      shadow: { color, offsetX: 1, offsetY: 1, blur: 2 },
      background: { color, opacity: 0.5, paddingH: 4, paddingV: 2, borderRadius: 3 },
    };
    const badStyle = { [field]: style[field] };
    expect(() => textPlan([overlay("bad-color", badStyle)])).toThrow(TypeError);
    const activeEffects: Partial<TextOverlay>[] = [
      { animationIn: { type: "slide-left", duration: 0.5 } },
      { animationOut: { type: "slide-left", duration: 0.5 } },
      { wordHighlight: { enabled: true, activeColor: "#FFE600" } },
    ];
    for (const effect of activeEffects) {
      const plan = textPlan([overlay("bad-color", { ...badStyle, ...effect })]);
      const layer = baseSlices(plan.texts).find(({ start, end }) => start <= 3 && 3 < end);
      expect(field === "color" ? layer?.color : layer?.[field]?.color)
        .toStrictEqual(field === "color" ? [1, 1, 1, 1] : [0, 0, 0, field === "background" ? 0.5 : 1]);
      expectWireValid(plan);
    }
  });

  it("keeps animated export geometry float32-safe with a tiny preview width", () => {
    const plan = buildRenderPlan(project({
      textOverlays: [
        overlay("slide", { fontSize: 1e-38, animationIn: { type: "slide-left", duration: 1 } }),
        overlay("rise", { x: -1e300, y: 1e300, animationIn: { type: "slide-up", duration: 1 } }),
      ],
    }), { ...settings, previewWidth: 1e-34 });
    expectWireValid(plan);
    expect(plan.texts.length).toBeGreaterThan(2);
    for (const layer of plan.texts) {
      expect(Math.abs(layer.x)).toBeLessThanOrEqual(1e6);
      expect(Math.abs(layer.y)).toBeLessThanOrEqual(1e6);
    }
  });

  it("coarsens 60fps ten-second fades to a total of at most 240 animated layers", () => {
    const fade = { startTime: 0, endTime: 10, animationIn: { type: "fade-in", duration: 10 } } as const;
    const single = textPlan([overlay("fade", fade)], 10, 60);
    expect(single.texts.length).toBeLessThanOrEqual(120);
    const ids = ["fade-a", "fade-b", "fade-c"];
    const combined = textPlan([...ids.map((id) => overlay(id, fade)), overlay("static")], 10, 60);
    const animated = combined.texts.filter((layer) => layer.id !== "static");
    expect(animated.length).toBeLessThanOrEqual(240);
    expectWireValid(combined);
    for (const id of ids) {
      const slices = animated.filter((layer) => layer.id.startsWith(`${id}__f`));
      expect(slices.length).toBeGreaterThan(1);
      expect(slices.length).toBeLessThanOrEqual(120);
      const last = slices[slices.length - 1];
      expect(last.end).toBe(10);
      expect(last.color[3]).toBeGreaterThan(slices[0].color[3]);
    }
  });
});

// ---------------------------------------------------------------------------
// Review round 1 regressions
// ---------------------------------------------------------------------------

describe("2A / 2B review round 1 regressions", () => {
  it("R-01 more than 256 input keys per property are decimated to 256, first and last kept, 1280 in total", () => {
    const linear = Array.from({ length: 400 }, (_, i) => kf("opacity", i * 0.01, (i * 37) % 101));
    const keys = normalizeOpacityKeys(linear, 0);
    expect(keys.length).toBeLessThanOrEqual(MAX_KEYS_PER_PROP);
    expect(keys[0]).toStrictEqual({ prop: "opacity", t: 0, v: 0, ease: "linear" });
    expect(keys[keys.length - 1]).toStrictEqual({ prop: "opacity", t: 3.99, v: ((399 * 37) % 101) / 100, ease: "linear" });

    const all: Keyframe[] = [];
    for (const property of KEY_ORDER as KeyframeProperty[]) {
      const [lo, hi] = SPANS[property];
      for (let i = 0; i < 400; i++) {
        const bezier = i % 3 === 0 ? [0.34, 1.56, 0.64, 1] : undefined;
        all.push(kf(property, i * 0.01, i % 2 === 0 ? lo : hi, bezier ? "cubic-bezier" : "linear", bezier));
      }
    }
    const plan = keyframePlan(all);
    expectWireValid(plan);
    const wire = plan.videoLayers[0].segments[0].keyframes ?? [];
    expect(wire.length).toBeLessThanOrEqual(KEY_ORDER.length * MAX_KEYS_PER_PROP);
    for (const prop of KEY_ORDER) {
      const own = wire.filter((key) => key.prop === prop);
      expect(own.length, prop).toBeLessThanOrEqual(MAX_KEYS_PER_PROP);
      expect(own[0].t, prop).toBe(0);
      expect(own[own.length - 1].t, prop).toBe(3.99);
    }
  });

  it("R-02 an S-curve whose bump falls between fixed probes follows the preview (opacity 0..1 domain)", () => {
    const keyframes = [kf("opacity", 0, 0), kf("opacity", 1, 100, "cubic-bezier", [0, 0.5, 0, -1])];
    const keys = normalizeOpacityKeys(keyframes, 0);
    expect(keys.length).toBeLessThanOrEqual(MAX_KEYS_PER_PROP);
    // Preview: the editor's keyframe evaluator, clamped to the displayable 0..1 opacity like the export.
    const preview = (t: number) => NORMALIZE.opacity(interpolateKeyframes(keyframes, "opacity", t));
    expect(preview(0.01)).toBeGreaterThan(0.09);
    expect(Math.abs(opacityAt(keys, 0.01) - preview(0.01))).toBeLessThanOrEqual(0.005);
    let worst = 0;
    for (let i = 0; i <= 1000; i++) worst = Math.max(worst, Math.abs(opacityAt(keys, i / 1000) - preview(i / 1000)));
    expect(worst).toBeLessThanOrEqual(0.005);
    expectWireValid(keyframePlan(keyframes));
  });

  it("R-03 animated slices follow native frame ticks: every 30 fps frame lands in its own consecutive slice", () => {
    const input = overlay("fade", { startTime: 0, endTime: 3, animationIn: { type: "fade-in", duration: 1 } });
    const plan = textPlan([input]);
    expectWireValid(plan);
    const slices = baseSlices(plan.texts);
    // Natives sample frame n at round(n * 1e6 / fps) µs and show a layer when start <= t < end (TextWindow).
    const sliceAt = (timeUs: number) => slices.findIndex((slice) => slice.start <= timeUs / 1e6 && timeUs / 1e6 < slice.end);
    expect([0, 33_333, 66_667, 100_000, 133_333].map(sliceAt)).toStrictEqual([0, 1, 2, 3, 4]);
    const frames = Array.from({ length: 30 }, (_, n) => sliceAt(Math.round((n * 1e6) / 30)));
    expect(frames).toStrictEqual(Array.from({ length: 30 }, (_, n) => n));
    // Truncated timestamps land in the same slices.
    expect(Array.from({ length: 30 }, (_, n) => sliceAt(Math.floor((n * 1e6) / 30)))).toStrictEqual(frames);
  });

  it("R-04 generated slice ids never collide with other overlays' ids", () => {
    const fadeIn = { type: "fade-in" as TextAnimationType, duration: 0.5 };
    const karaoke = { enabled: true, activeColor: "#FF0000" };
    const cases = [
      [overlay("a", { animationIn: fadeIn }), overlay("a__f0")],
      [overlay("a__f0"), overlay("a", { animationIn: fadeIn, wordHighlight: karaoke })],
      [overlay("a", { animationIn: fadeIn }), overlay("a__f0", { animationIn: fadeIn }), overlay("a__f1_1")],
      [overlay("b", { wordHighlight: karaoke }), overlay("b", { wordHighlight: karaoke }), overlay("b__f0__hl")],
    ];
    for (const overlays of cases) {
      const plan = textPlan(overlays);
      expectWireValid(plan);
      const ids = plan.texts.map((text) => text.id);
      for (const { id } of overlays.filter((item) => !item.animationIn && !item.wordHighlight)) expect(ids.filter((value) => value === id)).toHaveLength(1);
    }
  });

  it("R-05 a non-string karaoke activeColor falls back to the default colour", () => {
    for (const activeColor of [[1, 0, 0, 1], 42, null, { r: 1 }]) {
      const input = overlay("k", { wordHighlight: { enabled: true, activeColor } as unknown as TextOverlay["wordHighlight"] });
      const plan = textPlan([input]);
      expectWireValid(plan);
      const fallback = textPlan([overlay("k", { wordHighlight: { enabled: true } as TextOverlay["wordHighlight"] })]);
      expect(plan.texts).toStrictEqual(fallback.texts);
      expect(plan.texts.some((text) => text.id.endsWith("__hl"))).toBe(true);
    }
  });
});
