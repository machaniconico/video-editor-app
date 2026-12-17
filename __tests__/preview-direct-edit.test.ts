/** Direct on-preview manipulation: rect/ellipse mask move and resize helpers, and source wiring. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { canAddMaskKeyframe, computeRectMaskMove, computeRectMaskResize } from "../lib/mask-overlay";
import { MAX_MASK_KEYFRAMES } from "../lib/render-plan/mask";

const box = { x: 25, y: 25, width: 50, height: 50 };

describe("computeRectMaskMove", () => {
  it("adds the travel to the position", () => {
    expect(computeRectMaskMove(box, { dx: 10, dy: -5 })).toStrictEqual({ x: 35, y: 20 });
  });

  it("rounds to two decimals", () => {
    expect(computeRectMaskMove(box, { dx: 1 / 3, dy: 2 / 3 })).toStrictEqual({ x: 25.33, y: 25.67 });
  });

  it("keeps the box inside the frame", () => {
    expect(computeRectMaskMove(box, { dx: 500, dy: 500 })).toStrictEqual({ x: 50, y: 50 });
    expect(computeRectMaskMove(box, { dx: -500, dy: -500 })).toStrictEqual({ x: 0, y: 0 });
    expect(computeRectMaskMove({ ...box, width: 80, height: 10 }, { dx: 500, dy: 500 })).toStrictEqual({ x: 20, y: 90 });
  });

  it("never drags a full-frame mask off screen (B1)", () => {
    const full = { x: 0, y: 0, width: 100, height: 100 };
    expect(computeRectMaskMove(full, { dx: 100, dy: 0 })).toStrictEqual({ x: 0, y: 0 });
    expect(computeRectMaskMove(full, { dx: 0, dy: 100 })).toStrictEqual({ x: 0, y: 0 });
    expect(computeRectMaskMove({ ...full, height: 50 }, { dx: 500, dy: 500 })).toStrictEqual({ x: 0, y: 50 });
  });

  it("never rounds past 100 - size (B1)", () => {
    const start = { x: 25, y: 25, width: 50.004, height: 50.004 };
    const moved = computeRectMaskMove(start, { dx: 50, dy: 50 })!;
    expect(moved).toStrictEqual({ x: 49.99, y: 49.99 });
    expect(moved.x).toBeLessThanOrEqual(100 - start.width);
    expect(moved.y).toBeLessThanOrEqual(100 - start.height);
    expect(computeRectMaskMove({ ...start, width: 99.71, height: 70.1 }, { dx: 500, dy: 500 })).toStrictEqual({ x: 0.29, y: 29.9 });
  });

  it("clamps a point-sized box (sticker position) to 0..100 in 5% steps (B4)", () => {
    const point = { x: 98, y: 2, width: 0, height: 0 };
    expect(computeRectMaskMove(point, { dx: 5, dy: -5 })).toStrictEqual({ x: 100, y: 0 });
    expect(computeRectMaskMove(point, { dx: -5, dy: 5 })).toStrictEqual({ x: 93, y: 7 });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("returns null for %s in any input", (bad) => {
    for (const key of ["x", "y", "width", "height"] as const) {
      expect(computeRectMaskMove({ ...box, [key]: bad }, { dx: 1, dy: 1 }), key).toBeNull();
    }
    expect(computeRectMaskMove(box, { dx: bad, dy: 1 })).toBeNull();
    expect(computeRectMaskMove(box, { dx: 1, dy: bad })).toBeNull();
  });
});

describe("computeRectMaskResize", () => {
  it("converts pixel travel to percent of each frame side", () => {
    expect(computeRectMaskResize(box, { dx: 40, dy: 20 }, 400, 200)).toStrictEqual({ x: 25, y: 25, width: 60, height: 60 });
    expect(computeRectMaskResize({ ...box, rotation: 0 }, { dx: -40, dy: -20 }, 400, 200))
      .toStrictEqual({ x: 25, y: 25, width: 40, height: 40 });
  });

  it("uses the mask's local axes when rotated by 90 degrees", () => {
    const turned = { ...box, rotation: 90 };
    // Screen-down is the mask's local +x, screen-left its local +y.
    expect(computeRectMaskResize(turned, { dx: 0, dy: 40 }, 400, 200)).toStrictEqual({ x: 20, y: 35, width: 60, height: 50 });
    expect(computeRectMaskResize(turned, { dx: -20, dy: 0 }, 400, 200)).toStrictEqual({ x: 22.5, y: 20, width: 50, height: 60 });
  });

  it("follows the finger at 180 degrees while the opposite corner stays fixed (B2)", () => {
    expect(computeRectMaskResize({ ...box, rotation: 180 }, { dx: -40, dy: 0 }, 400, 200))
      .toStrictEqual({ x: 15, y: 25, width: 60, height: 50 });
  });

  it.each([180, -180])("is not blocked by sin(π) float noise when the mask touches the frame edge at %s degrees", (rotation) => {
    expect(computeRectMaskResize({ x: 25, y: 0, width: 50, height: 50, rotation }, { dx: 40, dy: 0 }, 400, 200))
      .toStrictEqual({ x: 35, y: 0, width: 40, height: 50 });
    expect(computeRectMaskResize({ x: 0, y: 25, width: 50, height: 50, rotation }, { dx: 0, dy: 20 }, 400, 200))
      .toStrictEqual({ x: 0, y: 35, width: 50, height: 40 });
  });

  it("resizes exactly at 270 degrees from the frame edge", () => {
    expect(computeRectMaskResize({ x: 25, y: 0, width: 50, height: 50, rotation: 270 }, { dx: -20, dy: 0 }, 400, 200))
      .toStrictEqual({ x: 22.5, y: 5, width: 50, height: 40 });
    expect(computeRectMaskResize({ x: 0, y: 25, width: 50, height: 50, rotation: 270 }, { dx: 0, dy: 40 }, 400, 200))
      .toStrictEqual({ x: 5, y: 35, width: 40, height: 50 });
  });

  it.each([37, 90, -135, 180, 270])("keeps the top-left corner fixed in pixel space at %s degrees", (rotation) => {
    const topLeft = (m: typeof box) => {
      const radians = (rotation * Math.PI) / 180;
      const w = (m.width / 100) * 400, h = (m.height / 100) * 200;
      return {
        x: (m.x / 100) * 400 + w / 2 - (w / 2) * Math.cos(radians) + (h / 2) * Math.sin(radians),
        y: (m.y / 100) * 200 + h / 2 - (w / 2) * Math.sin(radians) - (h / 2) * Math.cos(radians),
      };
    };
    const next = computeRectMaskResize({ ...box, rotation }, { dx: 23, dy: 11 }, 400, 200)!;
    // x/y are rounded to 0.01% of the frame.
    expect(Math.abs(topLeft(next).x - topLeft(box).x)).toBeLessThan(0.05);
    expect(Math.abs(topLeft(next).y - topLeft(box).y)).toBeLessThan(0.05);
  });

  it("shortens the resize instead of moving the corner when x would leave the frame (B2)", () => {
    const start = { x: 2.5, y: 30, width: 30, height: 40, rotation: 90 };
    const topLeft = (m: { x: number; y: number; width: number; height: number }) => {
      const w = (m.width / 100) * 400, h = (m.height / 100) * 200;
      // rotation 90: cos 0, sin 1
      return { x: (m.x / 100) * 400 + w / 2 + h / 2, y: (m.y / 100) * 200 + h / 2 - w / 2 };
    };
    expect(topLeft(start)).toStrictEqual({ x: 110, y: 40 });
    const next = computeRectMaskResize(start, { dx: 0, dy: 32 }, 400, 200)!;
    expect(next).toStrictEqual({ x: 0, y: 35, width: 35, height: 40 });
    for (const key of ["x", "y"] as const) {
      expect(next[key]).toBeGreaterThanOrEqual(0);
      expect(next[key]).toBeLessThanOrEqual(100);
    }
    expect(Math.abs(topLeft(next).x - 110)).toBeLessThan(0.5);
    expect(Math.abs(topLeft(next).y - 40)).toBeLessThan(0.5);
  });

  it.each([[0, 32], [-40, 60], [300, -300], [-300, 300]])("keeps x/y in 0..100 and the corner fixed near the edges for travel %s,%s", (dx, dy) => {
    for (const rotation of [30, 90, 135, -60, 200]) {
      const radians = (rotation * Math.PI) / 180;
      const topLeft = (m: { x: number; y: number; width: number; height: number }) => {
        const w = (m.width / 100) * 400, h = (m.height / 100) * 200;
        return {
          x: (m.x / 100) * 400 + w / 2 - (w / 2) * Math.cos(radians) + (h / 2) * Math.sin(radians),
          y: (m.y / 100) * 200 + h / 2 - (w / 2) * Math.sin(radians) - (h / 2) * Math.cos(radians),
        };
      };
      for (const start of [{ x: 2.5, y: 30, width: 30, height: 40 }, { x: 90, y: 3, width: 20, height: 30 }]) {
        const next = computeRectMaskResize({ ...start, rotation }, { dx, dy }, 400, 200)!;
        expect(next.x).toBeGreaterThanOrEqual(0);
        expect(next.x).toBeLessThanOrEqual(100);
        expect(next.y).toBeGreaterThanOrEqual(0);
        expect(next.y).toBeLessThanOrEqual(100);
        expect(Math.abs(topLeft(next).x - topLeft(start).x), `${rotation}`).toBeLessThan(0.5);
        expect(Math.abs(topLeft(next).y - topLeft(start).y), `${rotation}`).toBeLessThan(0.5);
      }
    }
  });

  it("leaves an unrounded position untouched without rotation", () => {
    const start = { ...box, x: 100 / 3, y: 200 / 7 };
    expect(computeRectMaskResize(start, { dx: 13, dy: 7 }, 400, 200)).toMatchObject({ x: start.x, y: start.y });
  });

  it("clamps each side to 4..100", () => {
    expect(computeRectMaskResize(box, { dx: 5000, dy: 5000 }, 400, 200)).toStrictEqual({ x: 25, y: 25, width: 100, height: 100 });
    expect(computeRectMaskResize(box, { dx: -5000, dy: -5000 }, 400, 200)).toStrictEqual({ x: 25, y: 25, width: 4, height: 4 });
  });

  it("rounds to two decimals", () => {
    expect(computeRectMaskResize(box, { dx: 1, dy: 2 }, 300, 300)).toStrictEqual({ x: 25, y: 25, width: 50.33, height: 50.67 });
  });

  it.each([[0, 200], [400, 0], [-400, 200], [400, -200], [Number.NaN, 200], [400, Number.POSITIVE_INFINITY]])(
    "returns null for a %s x %s frame",
    (width, height) => {
      expect(computeRectMaskResize(box, { dx: 1, dy: 1 }, width, height)).toBeNull();
    },
  );

  it("returns null for non-finite geometry or travel", () => {
    for (const key of ["x", "y", "width", "height", "rotation"] as const) {
      expect(computeRectMaskResize({ ...box, [key]: Number.NaN }, { dx: 1, dy: 1 }, 400, 200), key).toBeNull();
    }
    expect(computeRectMaskResize(box, { dx: Number.NaN, dy: 1 }, 400, 200)).toBeNull();
    expect(computeRectMaskResize(box, { dx: 1, dy: Number.POSITIVE_INFINITY }, 400, 200)).toBeNull();
  });
});

describe("full keyframe list (B5)", () => {
  const keyframes = Array.from({ length: MAX_MASK_KEYFRAMES }, (_, i) => ({
    id: `k${i}`, time: i, ...box, rotation: 0, easing: "linear" as const,
  }));
  const mask = { id: "m", shape: "rectangle" as const, inverted: false, feather: 0, ...box, keyframes };

  it("cannot save between keyframes, but can on an existing one", () => {
    expect(canAddMaskKeyframe(mask, 0.5)).toBe(false);
    expect(canAddMaskKeyframe(mask, 1)).toBe(true);
  });
});

describe("direct manipulation wiring", () => {
  const source = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
  const preview = () => source("components/editor/editor-preview.tsx");

  it("layers text and stickers above the play overlay and below the mask guide", () => {
    const code = preview();
    const play = code.indexOf("styles.playOverlay");
    const text = code.indexOf("selectTextOverlay(overlay)");
    const sticker = code.indexOf("setSelectedStickerId(stk.id)");
    const guide = code.indexOf("<MaskFrameOverlay");
    expect(play).toBeGreaterThan(-1);
    expect(text).toBeGreaterThan(play);
    expect(sticker).toBeGreaterThan(text);
    expect(guide).toBeGreaterThan(sticker);
    expect(code.indexOf("styles.fullscreenBtn")).toBeGreaterThan(guide);
  });

  it("discards a terminated drag without committing", () => {
    const code = preview();
    expect(code).toContain("onResponderTerminate: abort,");
    const abort = code.match(/const abort = \(\) => \{[\s\S]*?\n {2}\};/)?.[0];
    expect(abort).toContain("handlers.onCancel()");
    expect(abort).not.toContain("onCommit");
    expect(code).toContain("if (rectDrag && !masks.includes(rectDrag.source)) setRectDrag(null);");
  });

  it("cancels a rect drag when the playhead moves (B3)", () => {
    const code = preview();
    expect(code).toContain("source, startTimeSec: timeSec, travel: null,");
    expect(code).toContain("if (start.source !== source || start.startTimeSec !== timeSec) return abort();");
    expect(code).toContain("start.source === source && start.startTimeSec === timeSec) {");
    expect(code).toContain("}, [source, timeSec]);");
    expect(code).toContain("if (rectDrag && rectDrag.timeSec !== timeSec) setRectDrag(null);");
    expect(code).toMatch(/onCancel: \(\) => onDrag\(null\),\n {2}\}, timeSec\);/);
  });

  it("offers X/Y steppers for the selected sticker (B4)", () => {
    const code = source("components/editor/sticker-panel.tsx");
    expect(code).toContain("{isSelected && (");
    expect(code).toContain('const TOUCH_SIZE = Platform.OS === "android" ? 48 : 44;');
    expect(code).toContain("minHeight: TOUCH_SIZE");
    expect(code).toContain("accessibilityLabel={`ステッカー ${stk.emoji} を");
    expect(code).toContain("computeRectMaskMove(");
  });

  it("selects any placed sticker from the list, even one off the preview (B4)", () => {
    const code = source("components/editor/sticker-panel.tsx");
    expect(code).toContain("onPress={() => setSelectedStickerId(stk.id)}");
    expect(code).toContain("accessibilityState={{ selected: isSelected }}");
    expect(code).toContain("const isSelected = selectedStickerId === stk.id;");
    expect(code).toContain("accessibilityLabel={`ステッカー ${stk.emoji} を選択`}");
    expect(code).toMatch(/select: \{[^}]*minHeight: TOUCH_SIZE/);
    expect(source("app/editor.tsx")).toContain("sticker: { stickers, setStickers, selectedStickerId, setSelectedStickerId, addSticker },");
  });

  it("hides the rect handles when a keyframe cannot be saved (B5)", () => {
    const code = preview();
    const guard = code.indexOf("if (source.keyframes?.length && !canAddMaskKeyframe(source, timeSec)) return null;");
    expect(guard).toBeGreaterThan(-1);
    expect(code.indexOf("<RectMaskHandle")).toBeGreaterThan(guard);
  });

  it("uses 48dp handle targets on Android and 44pt elsewhere", () => {
    expect(preview()).toContain('const VERTEX_HIT = Platform.OS === "android" ? 48 : 44;');
  });

  it("wires the rect mask patch from the editor through patchMaskGeometry", () => {
    expect(preview()).toContain("onPatchRectMask={maskOverlay.onPatchRectMask}");
    const editor = source("app/editor.tsx");
    const handler = editor.match(/onPatchRectMask: \(maskId, patch\) => \{[\s\S]*?\n {8}\},/)?.[0];
    expect(handler).toContain("patchMaskGeometry(mask, clipTimeSec, patch, keyId)");
    expect(handler).toContain("updateSelectedClip(");
  });

  it("calls haptics only through the guarded, rejection-swallowing helper", () => {
    const calls = preview().match(/^.*Haptics\.impactAsync.*$/gm) ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('Platform.OS !== "web"');
    expect(calls[0]).toContain(".catch(");
  });
});
