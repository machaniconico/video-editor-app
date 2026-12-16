import { describe, expect, it, vi } from "vitest";

import type { TextAnimationEasing, TextAnimationType, TextOverlay, VideoProject } from "../lib/editor-context";
import { TEXT_ANIMATION_PRESETS } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";
import { compileAnimatedText } from "../lib/render-plan/text-animation-export";
import type { TextLayer } from "../lib/render-plan/types";
import {
  applyTextEasing,
  defaultEasingForAnimation,
  evaluateTextAnimation,
  TEXT_ANIMATION_EASINGS,
  type TextAnimationInput,
} from "../lib/text-animation";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const EASINGS: readonly TextAnimationEasing[] = ["ease-out", "ease-in-out", "linear", "spring"];
const ANIMATED_TYPES = TEXT_ANIMATION_PRESETS.map((preset) => preset.type).filter((type): type is TextAnimationType => type !== "none");
const PX_SCALE = 1920 / 360;

const overlay = (patch: Partial<TextAnimationInput> = {}): TextAnimationInput => ({
  text: "Hello", startTime: 10, endTime: 14, ...patch,
});

describe("defaultEasingForAnimation", () => {
  it("returns linear for fades, typewriter and bounce, ease-out for every other animated type", () => {
    for (const type of ["fade-in", "fade-out", "typewriter", "bounce"] as const) {
      expect(defaultEasingForAnimation(type), type).toBe("linear");
    }
    for (const type of ANIMATED_TYPES) {
      if (type === "fade-in" || type === "fade-out" || type === "typewriter" || type === "bounce") continue;
      expect(defaultEasingForAnimation(type), type).toBe("ease-out");
    }
    expect(defaultEasingForAnimation("slide-up")).toBe("ease-out");
    expect(defaultEasingForAnimation("scale-up")).toBe("ease-out");
  });

  it("explicit default easing matches omitted easing for evaluateTextAnimation", () => {
    for (const type of ANIMATED_TYPES) {
      const easing = defaultEasingForAnimation(type);
      for (const phase of ["in", "out"] as const) {
        for (const step of [0, 0.1, 0.25, 0.4, 0.5, 0.75, 0.9, 1]) {
          const make = (explicit: boolean): TextAnimationInput => {
            const animation = { type, duration: 2, ...(explicit ? { easing } : {}) };
            return overlay(phase === "in" ? { animationIn: animation } : { animationOut: animation });
          };
          const t = phase === "in" ? 10 + step * 2 : 14 - step * 2;
          const omitted = evaluateTextAnimation(make(false), t);
          const explicit = evaluateTextAnimation(make(true), t);
          expect(explicit, `${type} ${phase} step=${step}`).toStrictEqual(omitted);
        }
      }
    }
  });
});

describe("TEXT_ANIMATION_EASINGS", () => {
  it("exposes the four selectable curves with their labels", () => {
    expect(TEXT_ANIMATION_EASINGS).toStrictEqual([
      { id: "ease-out", label: "イーズアウト" },
      { id: "ease-in-out", label: "滑らか" },
      { id: "linear", label: "リニア" },
      { id: "spring", label: "スプリング" },
    ]);
  });
});

describe("applyTextEasing", () => {
  it("clamps presence boundaries and non-finite inputs for every easing and direction", () => {
    const candidates: (TextAnimationEasing | undefined)[] = [...EASINGS, undefined, "bogus" as TextAnimationEasing];
    for (const easing of candidates) {
      for (const out of [false, true]) {
        expect(applyTextEasing(easing, 0, out)).toBe(0);
        expect(applyTextEasing(easing, -0.5, out)).toBe(0);
        expect(applyTextEasing(easing, -Infinity, out)).toBe(0);
        expect(applyTextEasing(easing, 1, out)).toBe(1);
        expect(applyTextEasing(easing, 2, out)).toBe(1);
        expect(applyTextEasing(easing, Infinity, out)).toBe(1);
        expect(applyTextEasing(easing, NaN, out)).toBe(0);
      }
    }
  });

  it("linear returns the clamped presence directly for entrance and exit", () => {
    for (const p of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      expect(applyTextEasing("linear", p, false)).toBe(p);
      expect(applyTextEasing("linear", p, true)).toBe(p);
    }
  });

  it("ease-in-out matches the symmetric cubic curve for entrance and exit", () => {
    for (const out of [false, true]) {
      expect(applyTextEasing("ease-in-out", 0.25, out)).toBeCloseTo(0.0625, 12);
      expect(applyTextEasing("ease-in-out", 0.5, out)).toBeCloseTo(0.5, 12);
      expect(applyTextEasing("ease-in-out", 0.75, out)).toBeCloseTo(0.9375, 12);
    }
  });

  it("ease-out, undefined and unknown strings fall back to the legacy cubic motion", () => {
    const legacy = (p: number) => 1 - (1 - p) ** 3;
    for (const p of [0.1, 0.3, 0.5, 0.8]) {
      for (const out of [false, true]) {
        expect(applyTextEasing("ease-out", p, out)).toBeCloseTo(legacy(p), 12);
        expect(applyTextEasing(undefined, p, out)).toBeCloseTo(legacy(p), 12);
        expect(applyTextEasing("unknown" as TextAnimationEasing, p, out)).toBeCloseTo(legacy(p), 12);
      }
    }
  });

  it("spring overshoots on entrance and dips on exit while ending exactly at the bounds", () => {
    expect(applyTextEasing("spring", 0.7, false)).toBeGreaterThan(1);
    expect(applyTextEasing("spring", 0.7, false)).toBeLessThanOrEqual(1.11);
    expect(applyTextEasing("spring", 0.4, true)).toBeLessThan(0);
    expect(applyTextEasing("spring", 0.4, true)).toBeGreaterThanOrEqual(-0.11);
    expect(applyTextEasing("spring", 0, false)).toBe(0);
    expect(applyTextEasing("spring", 1, false)).toBe(1);
    expect(applyTextEasing("spring", 0, true)).toBe(0);
    expect(applyTextEasing("spring", 1, true)).toBe(1);
  });
});

function expectFiniteState(state: ReturnType<typeof evaluateTextAnimation>) {
  for (const key of ["opacity", "translateX", "translateY", "scale", "rotationDeg"] as const) {
    expect(Number.isFinite(state[key]), key).toBe(true);
  }
  expect(state.opacity).toBeGreaterThanOrEqual(0);
  expect(state.opacity).toBeLessThanOrEqual(1);
  expect(state.scale).toBeGreaterThanOrEqual(0.05);
}

describe("evaluateTextAnimation with easing", () => {
  it.each(ANIMATED_TYPES)("keeps %s finite, opacity in [0,1] and scale >= 0.05 throughout spring phases", (type) => {
    const enter = overlay({ animationIn: { type, duration: 1, easing: "spring" } });
    const leave = overlay({ animationOut: { type, duration: 1, easing: "spring" } });
    for (let step = 0; step <= 40; step += 1) {
      expectFiniteState(evaluateTextAnimation(enter, 10 + step * 0.025));
      expectFiniteState(evaluateTextAnimation(leave, 13 + step * 0.025));
    }
    expect(evaluateTextAnimation(enter, 11)).toMatchObject({ opacity: 1, translateX: 0, translateY: 0, scale: 1, rotationDeg: 0 });
    expect(evaluateTextAnimation(leave, 10)).toMatchObject({ opacity: 1, translateX: 0, translateY: 0, scale: 1, rotationDeg: 0 });
  });

  it("fade motion uses the selected easing only when one is provided", () => {
    const fadeIn = (easing?: TextAnimationEasing) =>
      overlay({ animationIn: { type: "fade-in", duration: 2, ...(easing ? { easing } : {}) } });
    expect(evaluateTextAnimation(fadeIn(), 11).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(fadeIn("ease-out"), 11).opacity).toBeCloseTo(0.875, 10);
    expect(evaluateTextAnimation(fadeIn("linear"), 11).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(fadeIn("ease-in-out"), 10.5).opacity).toBeCloseTo(0.0625, 10);
    // Spring overshoot is clamped to opaque instead of leaking opacity > 1.
    expect(evaluateTextAnimation(fadeIn("spring"), 11.4).opacity).toBe(1);

    const fadeOut = (easing?: TextAnimationEasing) =>
      overlay({ animationOut: { type: "fade-out", duration: 2, ...(easing ? { easing } : {}) } });
    expect(evaluateTextAnimation(fadeOut(), 13).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(fadeOut("linear"), 13).opacity).toBeCloseTo(0.5, 10);
    expect(evaluateTextAnimation(fadeOut("ease-in-out"), 13.5).opacity).toBeCloseTo(0.0625, 10);
    // Spring exit undershoot is clamped to transparent.
    expect(evaluateTextAnimation(fadeOut("spring"), 13.2).opacity).toBe(0);
  });

  it("bounce keeps the legacy position for omitted and linear easing", () => {
    for (const easing of [undefined, "linear"] as const) {
      const state = evaluateTextAnimation(
        { text: "Hi", startTime: 0, endTime: 4, animationIn: { type: "bounce", duration: 1, easing } },
        0.25,
      );
      expect(state.translateY, String(easing)).toBe(-18.984375);
    }
  });

  it("typewriter reveal follows the selected easing curve", () => {
    const typewriter = (easing?: TextAnimationEasing) =>
      overlay({
        text: "12345678",
        animationIn: { type: "typewriter", duration: 2, ...(easing ? { easing } : {}) },
      });
    const linear = evaluateTextAnimation(typewriter("linear"), 11).visibleCodePoints;
    const easeOut = evaluateTextAnimation(typewriter("ease-out"), 11).visibleCodePoints;
    const spring = evaluateTextAnimation(typewriter("spring"), 11).visibleCodePoints;
    expect(linear).toBe(4);
    expect(easeOut).toBe(7);
    expect(spring).toBe(8);
    expect(linear).not.toBe(easeOut);
    expect(linear).not.toBe(spring);
    // Omitted easing keeps the legacy linear reveal.
    expect(evaluateTextAnimation(typewriter(), 11).visibleCodePoints).toBe(linear);
  });

  it("slide and scale curves differ between linear and spring while settling at rest", () => {
    const linearSlide = evaluateTextAnimation(overlay({ animationIn: { type: "slide-up", duration: 2, easing: "linear" } }), 11.4);
    const springSlide = evaluateTextAnimation(overlay({ animationIn: { type: "slide-up", duration: 2, easing: "spring" } }), 11.4);
    expect(linearSlide.translateY).toBeGreaterThan(0);
    expect(springSlide.translateY).toBeLessThan(linearSlide.translateY);

    const springScale = evaluateTextAnimation(overlay({ animationIn: { type: "scale-up", duration: 2, easing: "spring" } }), 11.4);
    expect(springScale.scale).toBeGreaterThan(1);
    expect(springScale.scale).toBeGreaterThanOrEqual(0.05);

    const settled = overlay({ animationIn: { type: "slide-up", duration: 2, easing: "spring" } });
    expect(evaluateTextAnimation(settled, 12)).toEqual(evaluateTextAnimation(overlay(), 12));
  });
});

function baseLayer(): TextLayer {
  return {
    id: "ease", text: "Hello big world", start: 1, end: 6, x: 480, y: 540, rotationDeg: 0, fontSizePx: 107,
    fontFamily: null, bold: false, italic: false, align: "left", letterSpacingPx: 0, lineHeight: 1, color: [1, 1, 1, 1],
  };
}

function renderSlices(type: TextAnimationType, easing: TextAnimationEasing): TextLayer[] {
  const base = baseLayer();
  const input = { text: base.text, animationIn: { type, duration: 0.6, easing } };
  return compileAnimatedText(base, input, { start: 1, end: 6 }, 30, PX_SCALE, new Set<string>(), 120);
}

describe("compileAnimatedText easing parity", () => {
  const types: readonly TextAnimationType[] = ["slide-up", "scale-up", "fade-in", "bounce"];

  it("compiles finite, ordered slices for every easing and keeps spring distinct from linear", () => {
    for (const type of types) {
      for (const easing of ["linear", "ease-in-out", "spring"] as const) {
        const layers = renderSlices(type, easing);
        expect(layers.length, `${type} ${easing}`).toBeGreaterThan(1);
        layers.forEach((layer, index) => {
          expect(Number.isFinite(layer.start), `${type} ${easing} start`).toBe(true);
          expect(Number.isFinite(layer.end), `${type} ${easing} end`).toBe(true);
          for (const key of ["x", "y", "rotationDeg", "fontSizePx", "letterSpacingPx"] as const) {
            expect(Number.isFinite(layer[key]), `${type} ${easing} ${key}`).toBe(true);
          }
          expect(layer.start).toBeGreaterThanOrEqual(1);
          expect(layer.end).toBeLessThanOrEqual(6);
          if (index > 0) expect(layer.start).toBeGreaterThanOrEqual(layers[index - 1].end);
          expect(layer.fontSizePx).toBeGreaterThanOrEqual(1);
          expect(layer.color).toHaveLength(4);
          expect(layer.color.every((value) => Number.isFinite(value) && value >= 0 && value <= 1), `${type} ${easing} color`).toBe(true);
        });

        const linear = renderSlices(type, "linear");
        const spring = renderSlices(type, "spring");
        const metric = type === "scale-up" ? (layer: TextLayer) => layer.fontSizePx
          : type === "fade-in" ? (layer: TextLayer) => layer.color[3]
            : (layer: TextLayer) => layer.y;
        const linearValues = linear.map(metric);
        const springValues = spring.map(metric);
        const threshold = type === "fade-in" ? 0.05 : 1;
        const differs = linearValues.length !== springValues.length ||
          linearValues.some((value, index) => Math.abs(value - springValues[index]) > threshold);
        expect(differs, `${type} linear vs spring`).toBe(true);
      }
    }
  });

  it("builds valid render plans for all four easings on the animated text types", () => {
    let id = 0;
    const overlays: TextOverlay[] = [];
    for (const type of types) {
      for (const easing of ["linear", "ease-in-out", "spring"] as const) {
        id += 1;
        overlays.push({
          id: `overlay-${id}`, text: "Hello big world", fontSize: 20, color: "#ffffff", position: "center",
          bold: false, italic: false, x: 25, y: 50, rotation: 0, startTime: 1, endTime: 6,
          animationIn: { type, duration: 0.6, easing },
        });
      }
    }
    const project: VideoProject = {
      id: "easing-project", title: "easing", videoUri: "file:///clip.mp4", thumbnailUri: null,
      duration: 10, createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 10, filter: null,
      textOverlay: null, textOverlays: overlays, bgmTrack: null, speed: 1, frameLayout: "single",
      frameSlots: [], tracks: [],
    };
    const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
    const plan = buildRenderPlan(project, settings);
    expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
    expect(plan.texts.length).toBeGreaterThan(overlays.length);
    const ids = plan.texts.map((layer) => layer.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const layer of plan.texts) {
      expect(layer.fontSizePx).toBeGreaterThanOrEqual(1);
      expect(layer.color).toHaveLength(4);
      expect(layer.color.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)).toBe(true);
      for (const key of ["x", "y", "rotationDeg", "start", "end"] as const) {
        expect(Number.isFinite(layer[key]), `${layer.id} ${key}`).toBe(true);
      }
    }
    for (let index = 1; index <= id; index += 1) {
      const prefix = `overlay-${index}__f`;
      const slices = plan.texts.filter((layer) => layer.id.startsWith(prefix));
      expect(slices.length).toBeGreaterThan(1);
      slices.forEach((layer, sliceIndex) => {
        expect(layer.start).toBeGreaterThanOrEqual(1);
        expect(layer.end).toBeLessThanOrEqual(6);
        if (sliceIndex > 0) expect(layer.start).toBeGreaterThanOrEqual(slices[sliceIndex - 1].end);
      });
    }
  });
});
