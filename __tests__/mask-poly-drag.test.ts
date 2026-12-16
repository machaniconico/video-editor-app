/** Vertex drag / midpoint insert on the preview canvas: pure helpers and source wiring. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { ClipMask } from "../lib/editor-context";
import {
  addMaskPoint, applyDraggedMaskPoint, beginMaskVertexDrag, computeMaskOverlayPolygons, computePolygonMidpoints,
  filterUnoccludedMidpoints, isMaskDragStale, pixelToMaskPercent, stepMaskVertexDrag, type MaskVertexDragState,
} from "../lib/mask-overlay";

const poly = (id: string): ClipMask => ({
  id, shape: "custom", inverted: false, feather: 0, x: 0, y: 0, width: 100, height: 100,
  points: [{ x: 50, y: 10 }, { x: 90, y: 85 }, { x: 10, y: 85 }],
});

describe("pixelToMaskPercent", () => {
  it("converts frame pixels to percentages", () => {
    expect(pixelToMaskPercent(100, 50, 400, 200)).toStrictEqual({ x: 25, y: 25 });
    expect(pixelToMaskPercent(0, 200, 400, 200)).toStrictEqual({ x: 0, y: 100 });
  });

  it("clamps outside the frame", () => {
    expect(pixelToMaskPercent(-5, 250, 400, 200)).toStrictEqual({ x: 0, y: 100 });
    expect(pixelToMaskPercent(401, -1, 400, 200)).toStrictEqual({ x: 100, y: 0 });
  });

  it("rounds to two decimals", () => {
    expect(pixelToMaskPercent(1, 2, 3, 3)).toStrictEqual({ x: 33.33, y: 66.67 });
  });

  it.each([
    [1, 1, 0, 200], [1, 1, 400, 0], [1, 1, -400, 200], [1, 1, 400, -200], [1, 1, Number.NaN, 200],
    [1, 1, 400, Number.POSITIVE_INFINITY], [Number.NaN, 1, 400, 200], [1, Number.NEGATIVE_INFINITY, 400, 200],
  ])("returns null for (%s, %s) in %s x %s", (x, y, width, height) => {
    expect(pixelToMaskPercent(x, y, width, height)).toBeNull();
  });
});

describe("stepMaskVertexDrag", () => {
  const start = { x: 50, y: 50 };
  const run = (state: MaskVertexDragState, steps: [number, number, number, number][]) => {
    let pos = null as { x: number; y: number } | null;
    for (const [pageX, pageY, w, h] of steps) {
      const next = stepMaskVertexDrag(state, pageX, pageY, w, h);
      if (!next) throw new Error("null step");
      state = next.state;
      pos = next.pos;
    }
    return { state, pos };
  };

  it("does not jump when the frame is resized mid-drag (50% @400px, +80px -> 70%, resize 200px, +1px -> 70.5%)", () => {
    const begun = beginMaskVertexDrag(start, 1000, 500, 400, 400);
    const before = run(begun, [[1080, 500, 400, 400]]);
    expect(before.pos).toStrictEqual({ x: 70, y: 50 });
    const after = run(before.state, [[1081, 500, 200, 200]]);
    expect(after.pos).toStrictEqual({ x: 70.5, y: 50 });
    // Later travel keeps the new scale: +10px more on 200px = +5%.
    expect(run(after.state, [[1091, 500, 200, 200]]).pos).toStrictEqual({ x: 75.5, y: 50 });
  });

  it("re-anchors on a resize at the last position even before the first move", () => {
    const begun = beginMaskVertexDrag(start, 0, 0, 400, 400);
    expect(run(begun, [[4, 0, 200, 200]]).pos).toStrictEqual({ x: 52, y: 50 });
  });

  it("has no cumulative rounding drift without a resize", () => {
    let state = beginMaskVertexDrag(start, 0, 0, 300, 300);
    let pos = null as { x: number; y: number } | null;
    for (let i = 1; i <= 300; i++) ({ state, pos } = run(state, [[i * 0.1, -i * 0.1, 300, 300]]));
    // 30px / 300px = exactly 10%.
    expect(pos).toStrictEqual({ x: 60, y: 40 });
    expect(state.rawPct.x).toBeCloseTo(60, 10);
  });

  it("clamps and rounds the shown position but keeps the raw position, so coming back is 1:1", () => {
    const begun = beginMaskVertexDrag(start, 0, 0, 200, 200);
    const out = run(begun, [[-500, 500, 200, 200]]);
    expect(out.pos).toStrictEqual({ x: 0, y: 100 });
    expect(run(out.state, [[0, 0, 200, 200]]).pos).toStrictEqual({ x: 50, y: 50 });
    expect(run(beginMaskVertexDrag(start, 0, 0, 300, 300), [[1, -1, 300, 300]]).pos).toStrictEqual({ x: 50.33, y: 49.67 });
  });

  it.each([
    [1, 1, 0, 200], [1, 1, 200, -1], [1, 1, Number.NaN, 200], [1, 1, 200, Number.POSITIVE_INFINITY], [Number.NaN, 1, 200, 200],
  ])("returns null for page (%s, %s) in %s x %s", (pageX, pageY, w, h) => {
    expect(stepMaskVertexDrag(beginMaskVertexDrag(start, 0, 0, 200, 200), pageX, pageY, w, h)).toBeNull();
  });

  it("returns null for a non-finite start", () => {
    expect(stepMaskVertexDrag(beginMaskVertexDrag({ x: 50, y: Number.NaN }, 0, 0, 200, 200), 1, 1, 200, 200)).toBeNull();
  });
});

describe("addMaskPoint with out-of-range saved points", () => {
  it("inserts the midpoint drawn on screen (clamped), not the raw average", () => {
    const mask: ClipMask = { ...poly("m"), points: [{ x: -40, y: 50 }, { x: 80, y: 50 }, { x: 40, y: 90 }] };
    const added = addMaskPoint(mask, 0);
    expect(added.points?.[1]).toStrictEqual({ x: 40, y: 50 });
    const [drawn] = computeMaskOverlayPolygons([mask], 100, 100);
    const shown = computePolygonMidpoints(drawn.points)[0];
    expect({ x: shown.x, y: shown.y }).toStrictEqual(added.points?.[1]);
  });
});

describe("isMaskDragStale", () => {
  const mask = poly("a");

  it("keeps the drag while the points array is the one captured at grant", () => {
    expect(isMaskDragStale([{ ...mask, feather: 10 }], "a", mask.points)).toBe(false);
  });

  it("cancels when the mask disappears or its points are replaced", () => {
    expect(isMaskDragStale([], "a", mask.points)).toBe(true);
    expect(isMaskDragStale([poly("b")], "a", mask.points)).toBe(true);
    expect(isMaskDragStale([structuredClone(mask)], "a", mask.points)).toBe(true);
  });
});

describe("applyDraggedMaskPoint", () => {
  it("moves only the target vertex without mutating the input", () => {
    const masks = [poly("a"), poly("b")];
    const before = structuredClone(masks);
    const next = applyDraggedMaskPoint(masks, "b", 1, { x: 70, y: 60 });
    expect(next).not.toBe(masks);
    expect(next[0]).toBe(masks[0]);
    expect(next[1].points).toStrictEqual([{ x: 50, y: 10 }, { x: 70, y: 60 }, { x: 10, y: 85 }]);
    expect(masks).toStrictEqual(before);
  });

  it("clamps out-of-range coordinates", () => {
    expect(applyDraggedMaskPoint([poly("a")], "a", 0, { x: -20, y: 120 })[0].points?.[0]).toStrictEqual({ x: 0, y: 100 });
  });

  it("returns the same list when nothing changes", () => {
    const masks = [poly("a")];
    expect(applyDraggedMaskPoint(masks, "missing", 0, { x: 1, y: 1 })).toBe(masks);
    for (const index of [-1, 3, 0.5, Number.NaN]) {
      expect(applyDraggedMaskPoint(masks, "a", index, { x: 1, y: 1 })).toBe(masks);
    }
    expect(applyDraggedMaskPoint(masks, "a", 0, { x: 50, y: 10 })).toBe(masks);
  });
});

describe("computePolygonMidpoints", () => {
  it("includes the closing edge of a triangle", () => {
    expect(computePolygonMidpoints([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 20 }])).toStrictEqual([
      { afterIndex: 0, x: 5, y: 0 }, { afterIndex: 1, x: 5, y: 10 }, { afterIndex: 2, x: 0, y: 10 },
    ]);
  });

  it("returns one midpoint per rectangle edge", () => {
    expect(computePolygonMidpoints([{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 20 }, { x: 0, y: 20 }])).toStrictEqual([
      { afterIndex: 0, x: 20, y: 0 }, { afterIndex: 1, x: 40, y: 10 },
      { afterIndex: 2, x: 20, y: 20 }, { afterIndex: 3, x: 0, y: 10 },
    ]);
  });

  it("returns nothing below three points", () => {
    expect(computePolygonMidpoints([])).toStrictEqual([]);
    expect(computePolygonMidpoints([{ x: 1, y: 1 }])).toStrictEqual([]);
    expect(computePolygonMidpoints([{ x: 1, y: 1 }, { x: 9, y: 9 }])).toStrictEqual([]);
  });
});

describe("filterUnoccludedMidpoints", () => {
  it("drops a midpoint that sits on a vertex of another edge", () => {
    // 200x200 frame, (10%,50%) (90%,50%) (50%,55%): edge 0's midpoint is 10px from vertex 2.
    const vertices = [{ x: 20, y: 100 }, { x: 180, y: 100 }, { x: 100, y: 110 }];
    const kept = filterUnoccludedMidpoints(computePolygonMidpoints(vertices), vertices);
    expect(kept.map((mid) => mid.afterIndex)).toStrictEqual([1, 2]);
  });

  it("drops a midpoint inside a vertex's square hit box even when it is far by Euclidean distance", () => {
    // (41,41) is 29.7px from (20,20) but inside its 44x44 hit box.
    const vertices = [{ x: 20, y: 20 }, { x: 62, y: 62 }, { x: 20, y: 150 }];
    const kept = filterUnoccludedMidpoints(computePolygonMidpoints(vertices), vertices);
    expect(kept.map((mid) => mid.afterIndex)).not.toContain(0);
  });

  it("keeps no midpoint whose centre lies in any vertex's 44x44 hit box", () => {
    const vertices = [{ x: 0, y: 0 }];
    for (const [x, y] of [[22, 22], [-22, 22], [30, 30], [30, 0], [0, -30]]) {
      expect(filterUnoccludedMidpoints([{ x, y }], vertices), `(${x},${y})`).toStrictEqual([]);
    }
    expect(filterUnoccludedMidpoints([{ x: 30.01, y: 0 }], vertices)).toStrictEqual([{ x: 30.01, y: 0 }]);
    expect(filterUnoccludedMidpoints([{ x: 0, y: -30.01 }], vertices)).toStrictEqual([{ x: 0, y: -30.01 }]);
  });
});

describe("preview wiring", () => {
  const source = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

  it("renders the interactive guide above the play overlay", () => {
    const preview = source("components/editor/editor-preview.tsx");
    for (const name of ["onMovePolyPoint", "onAddPolyPoint", "stepMaskVertexDrag", "computePolygonMidpoints"]) {
      expect(preview).toContain(name);
    }
    expect(preview).toContain('"box-none"');
    const play = preview.indexOf("styles.playOverlay");
    const guide = preview.indexOf("<MaskFrameOverlay");
    expect(play).toBeGreaterThan(-1);
    expect(guide).toBeGreaterThan(play);
    expect(preview.indexOf("styles.fullscreenBtn")).toBeGreaterThan(guide);
  });

  it("cancels, without committing, when the responder is terminated or the points change", () => {
    const preview = source("components/editor/editor-preview.tsx");
    expect(preview).toContain("onResponderTerminate={cancel}");
    const cancel = preview.match(/const cancel = \(\) => \{[\s\S]*?\n {2}\};/)?.[0];
    expect(cancel).toContain("onDrag(null)");
    expect(cancel).not.toContain("onCommit");
    expect(preview).toContain("start.startPoints === sourcePoints) onCommit(");
    expect(preview).toContain("isMaskDragStale(masks, drag.maskId, drag.startPoints)");
  });

  it("renders vertex handles after (on top of) the filtered midpoint buttons", () => {
    const preview = source("components/editor/editor-preview.tsx");
    const midpoints = preview.indexOf("filterUnoccludedMidpoints(computePolygonMidpoints(");
    expect(midpoints).toBeGreaterThan(-1);
    expect(preview.indexOf("<MaskVertexHandle")).toBeGreaterThan(midpoints);
  });

  it("swallows haptics rejections", () => {
    expect(source("components/editor/editor-preview.tsx"))
      .toContain("Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(");
  });

  it("is wired from the editor screen", () => {
    const editor = source("app/editor.tsx");
    for (const name of ["onMovePolyPoint", "onAddPolyPoint", "applyDraggedMaskPoint", "canAddMaskPoint", "addMaskPoint"]) {
      expect(editor).toContain(name);
    }
  });
});
