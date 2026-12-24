import { describe, expect, it } from "vitest";
import { FILTERS } from "../components/editor/editor-options";
import {
  COLOR_COMPARE_MODE_LABELS,
  DEFAULT_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  alignSplitFrames,
  buildBypassedLookProject,
  buildWebColorCssFilter,
  buildGradedPreviewProject,
  clampSplitRatio,
  computeSplitRatioFromDrag,
  hasActiveLookAdjustments,
  hasResettableProjectLook,
  nextCompareMode,
  nextFilterPreset,
  planProjectLookReset,
  shouldExitSplitOnPlay,
  type ColorCompareMode,
} from "../lib/color-compare";
import { DEFAULT_COLOR_ADJUSTMENTS, editorReducer, type AdjustmentLayer, type ColorAdjustments, type VideoProject } from "../lib/editor-context";
import { deriveEditorState, type EditorLocalState } from "../lib/editor-sync";

const layer = (patch: Partial<AdjustmentLayer> = {}): AdjustmentLayer => ({
  id: "adj_1",
  label: "調整 1",
  startTime: 0,
  endTime: 5,
  isVisible: true,
  filter: null,
  colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS },
  ...patch,
});

const adjustments = (patch: Partial<ColorAdjustments>): ColorAdjustments => ({ ...DEFAULT_COLOR_ADJUSTMENTS, ...patch });

describe("nextFilterPreset", () => {
  it("cycles through the built-in presets and returns to original", () => {
    let currentId = "original";
    for (const expected of ["vivid", "mono", "sepia", "warm", "cool", "dramatic", "fade", "original"]) {
      const next = nextFilterPreset(FILTERS, currentId);
      expect(next?.id).toBe(expected);
      currentId = expected;
    }
  });

  it.each([null, undefined, ""])("advances from original when the current id is %j", (currentId) => {
    expect(nextFilterPreset(FILTERS, currentId)).toBe(FILTERS[1]);
  });

  it.each(["lut-imported-1", "unknown"])("returns to original from %s", (currentId) => {
    expect(nextFilterPreset(FILTERS, currentId)).toBe(FILTERS[0]);
  });

  it("returns null when there are no presets", () => {
    expect(nextFilterPreset([], "original")).toBeNull();
  });

  it.each(["original", "unknown", undefined])("returns the only preset when the current id is %j", (currentId) => {
    const onlyPreset = { id: "original", name: "Original" };
    expect(nextFilterPreset([onlyPreset], currentId)).toBe(onlyPreset);
  });
});

describe("clampSplitRatio", () => {
  it("keeps in-range values", () => {
    expect(clampSplitRatio(0.3)).toBe(0.3);
    expect(clampSplitRatio(MIN_SPLIT_RATIO)).toBe(MIN_SPLIT_RATIO);
    expect(clampSplitRatio(MAX_SPLIT_RATIO)).toBe(MAX_SPLIT_RATIO);
  });

  it("clamps out-of-range values to [0.05, 0.95]", () => {
    expect(clampSplitRatio(-1)).toBe(0.05);
    expect(clampSplitRatio(0)).toBe(0.05);
    expect(clampSplitRatio(1)).toBe(0.95);
    expect(clampSplitRatio(Number.POSITIVE_INFINITY)).toBe(DEFAULT_SPLIT_RATIO);
  });

  it("falls back to the centre for anything that is not a finite number", () => {
    for (const value of [NaN, undefined, null, "0.2", {}, []]) {
      expect(clampSplitRatio(value)).toBe(0.5);
    }
  });
});

describe("computeSplitRatioFromDrag", () => {
  it("moves the ratio by the travelled fraction of the frame", () => {
    expect(computeSplitRatioFromDrag(0.5, 50, 200)).toBeCloseTo(0.75, 10);
    expect(computeSplitRatioFromDrag(0.5, -50, 200)).toBeCloseTo(0.25, 10);
    expect(computeSplitRatioFromDrag(0.5, 0, 200)).toBe(0.5);
  });

  it("clamps at both ends", () => {
    expect(computeSplitRatioFromDrag(0.5, 10_000, 200)).toBe(0.95);
    expect(computeSplitRatioFromDrag(0.5, -10_000, 200)).toBe(0.05);
  });

  it("keeps the start ratio when the frame width is unusable", () => {
    expect(computeSplitRatioFromDrag(0.3, 40, 0)).toBe(0.3);
    expect(computeSplitRatioFromDrag(0.3, 40, -10)).toBe(0.3);
    expect(computeSplitRatioFromDrag(0.3, 40, NaN)).toBe(0.3);
    expect(computeSplitRatioFromDrag(0.3, 40, Infinity)).toBe(0.3);
    expect(computeSplitRatioFromDrag(2, 40, 0)).toBe(0.95);
  });

  it("ignores a non-finite travel instead of jumping", () => {
    expect(computeSplitRatioFromDrag(0.3, NaN, 200)).toBe(0.3);
  });
});

describe("nextCompareMode", () => {
  it("has a Japanese label for every comparison mode", () => {
    expect(COLOR_COMPARE_MODE_LABELS).toEqual({ off: "オフ", before: "適用前", split: "分割比較" });
  });

  it("cycles off → before → split → off", () => {
    expect(nextCompareMode("off")).toBe("before");
    expect(nextCompareMode("before")).toBe("split");
    expect(nextCompareMode("split")).toBe("off");
  });

  it("returns to the start after three steps", () => {
    let mode: ColorCompareMode = "off";
    for (let i = 0; i < 3; i++) mode = nextCompareMode(mode);
    expect(mode).toBe("off");
  });
});

describe("hasActiveLookAdjustments", () => {
  it("is false for nothing, defaults and the original filter", () => {
    expect(hasActiveLookAdjustments({})).toBe(false);
    expect(hasActiveLookAdjustments({
      filterId: "original", filterIntensity: 100, colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS }, adjustmentLayers: [],
    })).toBe(false);
    expect(hasActiveLookAdjustments({ colorAdjustments: null })).toBe(false);
  });

  it("is true for a non-original filter, unless its intensity is 0", () => {
    expect(hasActiveLookAdjustments({ filterId: "warm", filterIntensity: 60 })).toBe(true);
    expect(hasActiveLookAdjustments({ filterId: "warm" })).toBe(true);
    expect(hasActiveLookAdjustments({ filterId: "warm", filterIntensity: 0 })).toBe(false);
    expect(hasActiveLookAdjustments({ filterId: "warm", filterIntensity: NaN })).toBe(false);
  });

  it("is true for a custom LUT", () => {
    expect(hasActiveLookAdjustments({ customLutData: "AAAA" })).toBe(true);
  });

  it("is true for every non-default slider", () => {
    const keys = ["brightness", "contrast", "saturation", "exposure", "temperature", "highlights", "shadows", "sharpness", "fade", "vignetteAmount"] as const;
    for (const key of keys) {
      expect(hasActiveLookAdjustments({ colorAdjustments: adjustments({ [key]: 7 }) }), key).toBe(true);
    }
  });

  it("is true for an active HSL band, wheel or tone curve", () => {
    expect(hasActiveLookAdjustments({ colorAdjustments: adjustments({ hsl: { red: { hue: 10, saturation: 0, luminance: 0 } } }) })).toBe(true);
    expect(hasActiveLookAdjustments({ colorAdjustments: adjustments({ colorWheels: { shadows: { hue: 200, strength: 30, luminance: 0 } } }) })).toBe(true);
    expect(hasActiveLookAdjustments({
      colorAdjustments: adjustments({ toneCurves: { rgb: [{ x: 0, y: 0 }, { x: 0.25, y: 0.18 }, { x: 0.75, y: 0.82 }, { x: 1, y: 1 }] } }),
    })).toBe(true);
  });

  it("ignores no-op HSL, wheels and identity curves", () => {
    expect(hasActiveLookAdjustments({
      colorAdjustments: adjustments({
        hsl: { red: { hue: 0, saturation: 0, luminance: 0 } },
        colorWheels: { midtones: { hue: 120, strength: 0, luminance: 0 } },
        toneCurves: { rgb: [{ x: 0, y: 0 }, { x: 1, y: 1 }] },
      }),
    })).toBe(false);
  });

  it("counts visible adjustment layers with a filter or adjustments only", () => {
    expect(hasActiveLookAdjustments({
      adjustmentLayers: [layer({ filter: { id: "cool", name: "", intensity: 80 } })],
    })).toBe(true);
    expect(hasActiveLookAdjustments({
      adjustmentLayers: [layer({ colorAdjustments: adjustments({ contrast: 12 }) })],
    })).toBe(true);
    // Empty layer: nothing to compare.
    expect(hasActiveLookAdjustments({ adjustmentLayers: [layer()] })).toBe(false);
    expect(hasActiveLookAdjustments({
      adjustmentLayers: [layer({ filter: { id: "original", name: "", intensity: 100 } })],
    })).toBe(false);
  });

  it("ignores hidden adjustment layers", () => {
    expect(hasActiveLookAdjustments({
      adjustmentLayers: [layer({ isVisible: false, filter: { id: "cool", name: "", intensity: 80 }, colorAdjustments: adjustments({ contrast: 30 }) })],
    })).toBe(false);
    expect(hasActiveLookAdjustments({
      adjustmentLayers: [
        layer({ id: "hidden", isVisible: false, colorAdjustments: adjustments({ contrast: 30 }) }),
        layer({ id: "shown", colorAdjustments: adjustments({ exposure: -5 }) }),
      ],
    })).toBe(true);
  });
});

describe("hasResettableProjectLook", () => {
  it("is false for missing, empty and default looks", () => {
    const defaults = {
      filterId: "original",
      filterIntensity: 100,
      colorAdjustments: adjustments({}),
    };
    expect(hasResettableProjectLook({})).toBe(false);
    expect(hasResettableProjectLook({ filterId: "", colorAdjustments: null }, defaults)).toBe(false);
    expect(hasResettableProjectLook(defaults, defaults)).toBe(false);
  });

  it.each([
    ["active filter", { filterId: "warm", filterIntensity: 60 }],
    ["filter at zero intensity", { filterId: "vivid", filterIntensity: 0 }],
    ["custom LUT", { customLutData: "AAAA" }],
    ["slider", { colorAdjustments: adjustments({ brightness: 10 }) }],
    ["HSL", { colorAdjustments: adjustments({ hsl: { red: { hue: 10, saturation: 0, luminance: 0 } } }) }],
    ["wheels", { colorAdjustments: adjustments({ colorWheels: { shadows: { hue: 200, strength: 30, luminance: 0 } } }) }],
    ["curves", { colorAdjustments: adjustments({ toneCurves: { rgb: [{ x: 0, y: 0 }, { x: 0.5, y: 0.4 }, { x: 1, y: 1 }] } }) }],
  ] as const)("can reset %s from either the staged or saved project look", (_label, look) => {
    expect(hasResettableProjectLook(look)).toBe(true);
    expect(hasResettableProjectLook({ filterId: "original", colorAdjustments: adjustments({}) }, look)).toBe(true);
  });
});

describe("buildBypassedLookProject", () => {
  const project = (): VideoProject => ({
    id: "p1",
    title: "Graded",
    videoUri: "file:///v.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    trimStart: 0,
    trimEnd: 10,
    filter: { id: "warm", name: "Warm", intensity: 70 },
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [],
    colorAdjustments: adjustments({ contrast: 20, hsl: { red: { hue: 5, saturation: 0, luminance: 0 } } }),
    adjustmentLayers: [layer({ colorAdjustments: adjustments({ exposure: 10 }) })],
  });

  it("clears the whole look on the copy", () => {
    const bypassed = buildBypassedLookProject(project());
    expect(bypassed.filter).toBeNull();
    expect(bypassed.colorAdjustments).toEqual(DEFAULT_COLOR_ADJUSTMENTS);
    expect(bypassed.adjustmentLayers).toEqual([]);
    expect(hasActiveLookAdjustments({
      filterId: bypassed.filter?.id, colorAdjustments: bypassed.colorAdjustments, adjustmentLayers: bypassed.adjustmentLayers,
    })).toBe(false);
  });

  it("never mutates the original project", () => {
    const original = project();
    const snapshot = structuredClone(original);
    const filter = original.filter;
    const adjustmentsBefore = original.colorAdjustments;
    const layers = original.adjustmentLayers;
    const bypassed = buildBypassedLookProject(original);
    expect(original).toEqual(snapshot);
    expect(original.filter).toBe(filter);
    expect(original.colorAdjustments).toBe(adjustmentsBefore);
    expect(original.adjustmentLayers).toBe(layers);
    expect(bypassed).not.toBe(original);
  });

  it("keeps every non-look field and does not share the default adjustments object", () => {
    const original = project();
    const bypassed = buildBypassedLookProject(original);
    expect(bypassed.id).toBe(original.id);
    expect(bypassed.videoUri).toBe(original.videoUri);
    expect(bypassed.tracks).toBe(original.tracks);
    expect(bypassed.colorAdjustments).not.toBe(DEFAULT_COLOR_ADJUSTMENTS);
    (bypassed.colorAdjustments as ColorAdjustments).brightness = 99;
    expect(DEFAULT_COLOR_ADJUSTMENTS.brightness).toBe(0);
  });
});

const base = (): VideoProject => ({
  id: "p1",
  title: "Saved",
  videoUri: "file:///v.mp4",
  thumbnailUri: null,
  duration: 10,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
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
  colorAdjustments: adjustments({ brightness: 0 }),
  adjustmentLayers: [],
});

describe("reset project look history", () => {
  const resetPayload = { filter: null, colorAdjustments: adjustments({}) };
  const filterName = (id: string) => FILTERS.find((f) => f.id === id)?.name ?? "";

  function applyPlan(project: VideoProject, payloads: Partial<VideoProject>[]) {
    let state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };
    for (const payload of payloads) {
      state = editorReducer(state, { type: "UPDATE_CURRENT_PROJECT", payload });
    }
    return state;
  }

  it.each([
    ["a staged panel reset", { colorAdj: adjustments({}) }, { colorAdjustments: adjustments({}) }],
    ["original with stale intensity", { selectedFilter: "original", filterIntensity: 60 }, resetPayload],
    ["only the persisted look", {}, resetPayload],
  ] as const)("restores brightness in one undo with %s", (_label, edits, expected) => {
    const project = { ...base(), colorAdjustments: adjustments({ brightness: 40 }) };
    const local: EditorLocalState = { ...deriveEditorState(project), ...edits };
    const payloads = planProjectLookReset(local, project, filterName);
    expect(payloads).toEqual([expected]);
    const reset = applyPlan(project, payloads);
    expect(reset.past).toHaveLength(1);
    expect(reset.currentProject).toMatchObject(resetPayload);
    const undone = editorReducer(reset, { type: "UNDO" });
    expect(undone.currentProject?.colorAdjustments?.brightness).toBe(40);
    expect(undone.past).toHaveLength(0);
  });

  it("treats missing adjustments as defaults", () => {
    const project = { ...base(), colorAdjustments: undefined };
    expect(planProjectLookReset(deriveEditorState(project), project, filterName)).toEqual([]);
  });

  it.each([
    ["brightness alone", null],
    ["brightness with a zero-intensity filter", { id: "vivid", name: "ビビッド", intensity: 0 }],
    ["brightness with a custom LUT", { id: "lut-mine", name: "Mine", intensity: 60, customLutData: "AAAA" }],
  ] as const)("restores staged %s in one undo after reset", (_label, filter) => {
    const project = base();
    const local = {
      ...deriveEditorState({ ...project, filter }),
      colorAdj: adjustments({ brightness: 40 }),
    };
    const payloads = planProjectLookReset(local, project, filterName);
    expect(payloads).toEqual([{ colorAdjustments: local.colorAdj, ...(filter && { filter }) }, resetPayload]);
    const reset = applyPlan(project, payloads);
    expect(reset.past).toHaveLength(2);
    expect(reset.currentProject).toMatchObject(resetPayload);

    const undone = editorReducer(reset, { type: "UNDO" });
    expect(undone.currentProject?.colorAdjustments?.brightness).toBe(40);
    expect(undone.currentProject?.filter).toEqual(filter);
    const restored = editorReducer(undone, { type: "UNDO" });
    expect(restored.currentProject).toBe(project);
    expect(restored.currentProject?.colorAdjustments?.brightness).toBe(0);
  });
});

describe("buildGradedPreviewProject", () => {
  it("applies the staged filter, adjustments and layers before they are saved", () => {
    const stagedLayers = [layer({ colorAdjustments: adjustments({ exposure: 10 }) })];
    const staged = {
      filter: { id: "warm", name: "Warm", intensity: 60 },
      colorAdjustments: adjustments({ brightness: 50 }),
      adjustmentLayers: stagedLayers,
    };
    const graded = buildGradedPreviewProject(base(), staged);
    expect(graded.filter).toEqual(staged.filter);
    expect(graded.colorAdjustments?.brightness).toBe(50);
    expect(graded.adjustmentLayers).toEqual(stagedLayers);
    expect(hasActiveLookAdjustments({
      filterId: graded.filter?.id, filterIntensity: graded.filter?.intensity,
      colorAdjustments: graded.colorAdjustments, adjustmentLayers: graded.adjustmentLayers,
    })).toBe(true);
  });

  it("never mutates the original project or the staged inputs", () => {
    const original = base();
    const snapshot = structuredClone(original);
    const stagedLayers = [layer()];
    const stagedAdjustments = adjustments({ brightness: 50 });
    const stagedSnapshot = structuredClone({ stagedLayers, stagedAdjustments });
    const graded = buildGradedPreviewProject(original, {
      filter: { id: "warm", name: "Warm", intensity: 60 }, colorAdjustments: stagedAdjustments, adjustmentLayers: stagedLayers,
    });
    expect(graded).not.toBe(original);
    expect(original).toEqual(snapshot);
    expect(graded.adjustmentLayers).not.toBe(stagedLayers);
    expect({ stagedLayers, stagedAdjustments }).toEqual(stagedSnapshot);
    expect(graded.tracks).toBe(original.tracks);
  });

  it("keeps the project's layers when none are staged and can clear the filter", () => {
    const original = { ...base(), filter: { id: "warm", name: "Warm", intensity: 60 }, adjustmentLayers: [layer()] };
    const graded = buildGradedPreviewProject(original, { filter: null, colorAdjustments: adjustments({ contrast: 10 }) });
    expect(graded.filter).toBeNull();
    expect(graded.adjustmentLayers).toBe(original.adjustmentLayers);
  });

  it("composes with buildBypassedLookProject into a look-free copy", () => {
    const graded = buildGradedPreviewProject(base(), { filter: null, colorAdjustments: adjustments({ brightness: 50 }) });
    const bypassed = buildBypassedLookProject(graded);
    expect(bypassed.colorAdjustments).toEqual(DEFAULT_COLOR_ADJUSTMENTS);
    expect(graded.colorAdjustments?.brightness).toBe(50);
  });
});

describe("shouldExitSplitOnPlay", () => {
  it("exits the split only when playback starts (paused -> playing)", () => {
    expect(shouldExitSplitOnPlay("split", false, true)).toBe(true);
  });

  it("does not exit when entering the split while already playing, nor while it stays paused or stops", () => {
    expect(shouldExitSplitOnPlay("split", true, true)).toBe(false);
    expect(shouldExitSplitOnPlay("split", false, false)).toBe(false);
    expect(shouldExitSplitOnPlay("split", true, false)).toBe(false);
  });

  it("never affects the other compare modes", () => {
    for (const mode of ["off", "before"] as const) expect(shouldExitSplitOnPlay(mode, false, true)).toBe(false);
  });
});

describe("alignSplitFrames", () => {
  const frame = (frameIndex: number, side: string) => ({ uri: `file:///${side}-${frameIndex}.png`, frameIndex });

  it("pairs two frames of the same index", () => {
    const after = frame(150, "after");
    const before = frame(150, "before");
    const result = alignSplitFrames(after, before);
    expect(result.after).toBe(after);
    expect(result.before).toBe(before);
    expect(result.aligned).toEqual({ after, before });
  });

  it("never pairs two different frame indices: holds the last matching pair (seek 1s → 5s)", () => {
    const previous = { after: frame(30, "after"), before: frame(30, "before") };
    const result = alignSplitFrames(frame(150, "after"), frame(30, "before"), previous);
    expect(result.after?.frameIndex).toBe(30);
    expect(result.before?.frameIndex).toBe(30);
    expect(result.aligned).toBe(previous);
  });

  it("hides both sides on a mismatch with nothing to hold", () => {
    expect(alignSplitFrames(frame(150, "after"), frame(30, "before"), null)).toEqual({ after: null, before: null, aligned: null });
    expect(alignSplitFrames(frame(30, "after"), frame(150, "before"))).toEqual({ after: null, before: null, aligned: null });
  });

  it("holds the previous pair while the original side is still rendering (null)", () => {
    const previous = { after: frame(30, "after"), before: frame(30, "before") };
    expect(alignSplitFrames(frame(150, "after"), null, previous).aligned).toBe(previous);
    expect(alignSplitFrames(null, frame(150, "before"), previous).aligned).toBe(previous);
    expect(alignSplitFrames(frame(150, "after"), undefined, null)).toEqual({ after: null, before: null, aligned: null });
  });

  it("reuses the held pair object when the inputs are unchanged", () => {
    const after = frame(150, "after");
    const before = frame(150, "before");
    const previous = { after, before };
    expect(alignSplitFrames(after, before, previous).aligned).toBe(previous);
    const fresh = alignSplitFrames(frame(150, "after"), before, previous).aligned;
    expect(fresh).not.toBe(previous);
    expect(fresh?.after.frameIndex).toBe(150);
  });

  it("shows the graded frame alone when no original frame will come (false)", () => {
    const after = frame(150, "after");
    expect(alignSplitFrames(after, false, { after: frame(30, "after"), before: frame(30, "before") }))
      .toEqual({ after, before: null, aligned: null });
  });

  it("shows nothing (and holds nothing) when paused frames are off on both sides", () => {
    const previous = { after: frame(30, "after"), before: frame(30, "before") };
    expect(alignSplitFrames(false, false, previous)).toEqual({ after: null, before: null, aligned: null });
  });
});

describe("buildWebColorCssFilter", () => {
  const adj = (patch: Partial<ColorAdjustments>): ColorAdjustments => ({ ...DEFAULT_COLOR_ADJUSTMENTS, ...patch });

  it("is undefined for missing or neutral adjustments", () => {
    expect(buildWebColorCssFilter(undefined)).toBeUndefined();
    expect(buildWebColorCssFilter(null)).toBeUndefined();
    expect(buildWebColorCssFilter(adj({}))).toBeUndefined();
    // Sliders a CSS filter cannot express do not produce an empty / bogus filter.
    expect(buildWebColorCssFilter(adj({ sharpness: 40, vignetteAmount: 30 }))).toBeUndefined();
  });

  it("maps brightness +50 to a visible brightness boost", () => {
    expect(buildWebColorCssFilter(adj({ brightness: 50 }))).toBe("brightness(1.25)");
    expect(buildWebColorCssFilter(adj({ brightness: -100 }))).toBe("brightness(0.5)");
  });

  it("maps contrast and saturation to 0..2", () => {
    expect(buildWebColorCssFilter(adj({ contrast: 40 }))).toBe("contrast(1.4)");
    expect(buildWebColorCssFilter(adj({ contrast: -100 }))).toBe("contrast(0)");
    expect(buildWebColorCssFilter(adj({ saturation: -50 }))).toBe("saturate(0.5)");
    expect(buildWebColorCssFilter(adj({ saturation: 100 }))).toBe("saturate(2)");
  });

  it("maps exposure in EV, combined with brightness", () => {
    expect(buildWebColorCssFilter(adj({ exposure: 100 }))).toBe("brightness(2)");
    expect(buildWebColorCssFilter(adj({ exposure: -100 }))).toBe("brightness(0.5)");
    expect(buildWebColorCssFilter(adj({ brightness: 50, exposure: 100 }))).toBe("brightness(2.5)");
  });

  it("maps warm temperature to sepia and cool to a hue shift", () => {
    expect(buildWebColorCssFilter(adj({ temperature: 50 }))).toBe("sepia(0.2)");
    expect(buildWebColorCssFilter(adj({ temperature: -50 }))).toBe("hue-rotate(-15deg)");
  });

  it("maps fade to a contrast reduction and combines sliders in order", () => {
    expect(buildWebColorCssFilter(adj({ fade: 100 }))).toBe("contrast(0.75)");
    expect(buildWebColorCssFilter(adj({ brightness: 50, contrast: 20, saturation: 10, temperature: 25 })))
      .toBe("brightness(1.25) contrast(1.2) saturate(1.1) sepia(0.1)");
  });

  it("maps highlights to a brightness boost with a slight contrast lift", () => {
    expect(buildWebColorCssFilter(adj({ highlights: 100 }))).toBe("brightness(1.15) contrast(1.1)");
    expect(buildWebColorCssFilter(adj({ highlights: -100 }))).toBe("brightness(0.85) contrast(0.9)");
    expect(buildWebColorCssFilter(adj({ highlights: 400 }))).toBe("brightness(1.15) contrast(1.1)");
  });

  it("maps shadows to a brightness lift that softens contrast", () => {
    expect(buildWebColorCssFilter(adj({ shadows: 100 }))).toBe("brightness(1.1) contrast(0.85)");
    expect(buildWebColorCssFilter(adj({ shadows: -100 }))).toBe("brightness(0.9) contrast(1.15)");
    expect(buildWebColorCssFilter(adj({ shadows: -400 }))).toBe("brightness(0.9) contrast(1.15)");
  });

  it("folds highlights / shadows into the brightness and contrast terms", () => {
    expect(buildWebColorCssFilter(adj({ highlights: 100, shadows: 100 }))).toBe("brightness(1.265) contrast(0.935)");
    expect(buildWebColorCssFilter(adj({ brightness: 50, contrast: 40, highlights: 100 })))
      .toBe("brightness(1.438) contrast(1.54)");
    expect(buildWebColorCssFilter(adj({ contrast: -100, shadows: -100 }))).toBe("brightness(0.9) contrast(0)");
    expect(buildWebColorCssFilter(adj({ highlights: Number.NaN, shadows: Number.NEGATIVE_INFINITY }))).toBeUndefined();
  });

  it("clamps out-of-range and ignores non-finite values", () => {
    expect(buildWebColorCssFilter(adj({ brightness: 400 }))).toBe("brightness(1.5)");
    expect(buildWebColorCssFilter(adj({ brightness: Number.NaN, contrast: Number.POSITIVE_INFINITY }))).toBeUndefined();
  });
});
