import { describe, expect, it, vi } from "vitest";
import {
  cubeLutErrorMessage,
  CUSTOM_LUTS_STORAGE_KEY,
  deleteCustomLut,
  importCustomCubeLut,
  isCustomLutFilterId,
  loadCustomLuts,
  MAX_CUSTOM_LUTS,
  type AsyncStorageLike,
} from "../lib/custom-luts";
import { loadCustomPresets, saveColorPreset } from "../lib/custom-presets";
import { DEFAULT_COLOR_ADJUSTMENTS } from "../lib/editor-context";
import { buildApplyUpdates, deriveEditorState } from "../lib/editor-sync";
import type { VideoProject } from "../lib/editor-context";
import { buildRenderPlan } from "../lib/render-plan";
import { CubeLutError, decodeU8RgbBase64ToCubeLut } from "../lib/engine/cube-lut";

function storage(initial: string | null = null) {
  let value = initial;
  return {
    getItem: vi.fn(async (_key: string) => value),
    setItem: vi.fn(async (_key: string, contents: string) => { value = contents; }),
  } satisfies AsyncStorageLike;
}

function buildCube(kind: number, title?: string): string {
  const offset = kind * 0.06;
  const lines: string[] = [];
  if (title !== undefined) lines.push(`TITLE "${title}"`);
  lines.push("LUT_3D_SIZE 2");
  for (let b = 0; b < 2; b++) {
    for (let g = 0; g < 2; g++) {
      for (let r = 0; r < 2; r++) {
        const red = Math.min(1, r * 0.5 + offset);
        const green = Math.max(0, g - kind * 0.02);
        const blue = b;
        lines.push(`${red.toFixed(6)} ${green.toFixed(6)} ${blue.toFixed(6)}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

const cube = (kind: number, title?: string) => buildCube(kind, title);

describe("custom LUT persistence", () => {
  it("imports, bakes and persists a .cube LUT, then reloads it", async () => {
    const adapter = storage();
    const entry = await importCustomCubeLut(adapter, cube(1, "  Warm Film  "));
    expect(entry.name).toBe("Warm Film");
    expect(entry.sourceSize).toBe(2);
    expect(entry.lutId).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.id).toMatch(/^[\w-]{1,100}$/);
    expect(entry.data).toHaveLength(143_748);
    expect(/^[A-Za-z0-9+/]+$/.test(entry.data)).toBe(true);
    expect(Number.isNaN(Date.parse(entry.createdAt))).toBe(false);
    expect(decodeU8RgbBase64ToCubeLut(entry.data)).not.toBeNull();
    expect(adapter.getItem).toHaveBeenCalledWith(CUSTOM_LUTS_STORAGE_KEY);
    expect(adapter.setItem).toHaveBeenCalledWith(CUSTOM_LUTS_STORAGE_KEY, expect.any(String));

    const loaded = await loadCustomLuts(adapter);
    expect(loaded).toEqual([entry]);
  });

  it("uses TITLE first, then fallbackName, then a default name", async () => {
    const adapter = storage();
    const withTitle = await importCustomCubeLut(adapter, cube(1, "Cube Title"), "Fallback");
    expect(withTitle.name).toBe("Cube Title");
    const withFallback = await importCustomCubeLut(adapter, cube(2), "  My LUT\nName  ");
    expect(withFallback.name).toBe("My LUT Name");
    const withDefault = await importCustomCubeLut(adapter, cube(3));
    expect(withDefault.name).toBe("Custom LUT");
    const sanitized = await importCustomCubeLut(adapter, cube(4), `  ${"🎬".repeat(80)}  `);
    expect(Array.from(sanitized.name).length).toBeLessThanOrEqual(60);
    expect((await loadCustomLuts(adapter)).length).toBe(4);
  });

  it("deduplicates imports by lutId", async () => {
    const adapter = storage();
    const first = await importCustomCubeLut(adapter, cube(2, "First"));
    const second = await importCustomCubeLut(adapter, cube(2, "Second"));
    expect(second.lutId).toBe(first.lutId);
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.name).toBe("Second");
    const loaded = await loadCustomLuts(adapter);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].lutId).toBe(first.lutId);
  });

  it("deletes by id and leaves unknown ids untouched", async () => {
    const adapter = storage();
    const first = await importCustomCubeLut(adapter, cube(1, "One"));
    const second = await importCustomCubeLut(adapter, cube(2, "Two"));
    const afterDelete = await deleteCustomLut(adapter, first.id);
    expect(afterDelete.map((entry) => entry.id)).toEqual([second.id]);
    expect((await loadCustomLuts(adapter)).map((entry) => entry.id)).toEqual([second.id]);
    expect((await deleteCustomLut(adapter, "missing-id")).map((entry) => entry.id)).toEqual([second.id]);
  });

  it("caps the list at MAX_CUSTOM_LUTS and keeps the most recent imports", async () => {
    expect(MAX_CUSTOM_LUTS).toBe(12);
    const adapter = storage();
    for (let kind = 1; kind <= MAX_CUSTOM_LUTS + 2; kind++) {
      await importCustomCubeLut(adapter, cube(kind, `LUT ${kind}`));
    }
    const loaded = await loadCustomLuts(adapter);
    expect(loaded).toHaveLength(MAX_CUSTOM_LUTS);
    expect(loaded.map((entry) => entry.name)).toEqual(
      Array.from({ length: MAX_CUSTOM_LUTS }, (_, index) => `LUT ${MAX_CUSTOM_LUTS + 2 - index}`),
    );
  });

  it("recovers from malformed or unsupported stored JSON", async () => {
    for (const raw of [null, "{!!", "[]", "null", '{"version":2,"luts":[{}]}', '{"version":1,"luts":"bad"}']) {
      const adapter = storage(raw);
      expect(await loadCustomLuts(adapter)).toEqual([]);
      const entry = await importCustomCubeLut(adapter, cube(1, "Recovered"));
      expect((await loadCustomLuts(adapter)).map((item) => item.id)).toEqual([entry.id]);
    }
  });

  it("ignores a persisted LUT with a built-in filter id", async () => {
    const valid = await importCustomCubeLut(storage(), cube(1, "Custom"));
    const builtIn = { ...valid, id: "original" };
    const adapter = storage(JSON.stringify({ version: 1, luts: [builtIn, valid] }));
    expect((await loadCustomLuts(adapter)).map((entry) => entry.id)).toEqual([valid.id]);
  });

  it("ignores corrupted entries, deduplicates ids/lutIds and caps loaded entries", async () => {
    const seed = storage();
    const validA = await importCustomCubeLut(seed, cube(1, "Valid A"));
    const validB = await importCustomCubeLut(seed, cube(2, "Valid B"));
    const validC = await importCustomCubeLut(seed, cube(3, "Valid C"));
    const stored = JSON.parse((await seed.getItem(CUSTOM_LUTS_STORAGE_KEY))!);

    const corrupted = [
      null,
      42,
      "text",
      [],
      {},
      { ...validA, id: "lut-bad id!" },
      { ...validA, id: "lut-no-name", name: "   " },
      { ...validA, id: "lut-bad-lut-id", lutId: "XYZ" },
      { ...validA, id: "lut-bad-data", data: "not-base64" },
      { ...validA, id: "lut-bad-size", sourceSize: 1 },
      { ...validA, id: "lut-float-size", sourceSize: 2.5 },
      { ...validA, id: "lut-bad-date", createdAt: "" },
      { ...validA, id: "lut-date-number", createdAt: 123 },
      { ...validA },
      { ...validB, id: validA.id },
      validA,
      validA,
      validB,
      validC,
    ];
    const adapter = storage(JSON.stringify({ version: 1, luts: corrupted }));
    const loaded = await loadCustomLuts(adapter);
    expect(loaded.map((entry) => entry.id)).toEqual([validA.id, validB.id, validC.id]);
    expect(loaded).not.toBe(stored.luts);

    const many: unknown[] = [];
    for (let index = 0; index < MAX_CUSTOM_LUTS + 5; index++) {
      many.push({ ...(await importCustomCubeLut(storage(), cube(index + 10, `Many ${index}`))), id: `lut-${index}` });
    }
    const capped = storage(JSON.stringify({ version: 1, luts: many }));
    expect(await loadCustomLuts(capped)).toHaveLength(MAX_CUSTOM_LUTS);
  });

  it("rejects an entry whose lutId does not match the hash of its data", async () => {
    const seed = storage();
    const good = await importCustomCubeLut(seed, cube(1, "Good"));
    const other = await importCustomCubeLut(seed, cube(2, "Other"));
    const forged = { ...other, id: "lut-forged", lutId: good.lutId };
    const adapter = storage(JSON.stringify({ version: 1, luts: [forged, good] }));
    const loaded = await loadCustomLuts(adapter);
    expect(loaded.map((entry) => entry.id)).toEqual([good.id]);
  });

  it("propagates parse errors without overwriting existing entries", async () => {
    const adapter = storage();
    const existing = await importCustomCubeLut(adapter, cube(1, "Existing"));
    let caught: unknown;
    try {
      await importCustomCubeLut(adapter, "LUT_1D_SIZE 16\n0 0 0\n", "Bad");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CubeLutError);
    expect((caught as CubeLutError).code).toBe("UNSUPPORTED_1D");
    expect((await loadCustomLuts(adapter)).map((entry) => entry.id)).toEqual([existing.id]);
  });

  it("serializes concurrent imports without losing entries", async () => {
    const adapter = storage();
    const [first, second] = await Promise.all([
      importCustomCubeLut(adapter, cube(1, "First")),
      importCustomCubeLut(adapter, cube(2, "Second")),
    ]);
    const loaded = await loadCustomLuts(adapter);
    expect(new Set(loaded.map((entry) => entry.id))).toEqual(new Set([first.id, second.id]));
    expect(loaded).toHaveLength(2);
  });
});

describe("custom LUT in editor state", () => {
  const lookup = { filterName: (id: string) => (id === "warm" ? "ウォーム" : ""), bgm: () => undefined };
  const project = (filter: VideoProject["filter"]) =>
    ({ videoUri: "a.mp4", duration: 10, trimStart: 0, trimEnd: 10, speed: 1, filter }) as VideoProject;

  async function customState() {
    const entry = await importCustomCubeLut(storage(), cube(1, "Film"));
    const filter = { id: entry.id, name: entry.name, intensity: 55, customLutData: entry.data };
    return { entry, filter, state: deriveEditorState(project(filter)) };
  }

  it("generates ids that are recognised as custom LUT filter ids", async () => {
    const { entry } = await customState();
    expect(isCustomLutFilterId(entry.id)).toBe(true);
    for (const id of ["original", "vivid", "mono", "sepia", "warm", "cool", "dramatic", "fade"]) {
      expect(isCustomLutFilterId(id)).toBe(false);
    }
  });

  it("isCustomLutFilterId accepts unknown input without throwing", () => {
    for (const value of [42, null, undefined, {}, ["lut-1"]]) expect(isCustomLutFilterId(value)).toBe(false);
    expect(isCustomLutFilterId("lut-abc")).toBe(true);
  });

  it("keeps adjacent adjustment layers with different custom LUTs as separate looks", async () => {
    const a = await importCustomCubeLut(storage(), cube(1, "A"));
    const b = await importCustomCubeLut(storage(), cube(5, "B"));
    expect(a.lutId).not.toBe(b.lutId);
    const zero = {
      brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
      highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
    };
    const layer = (id: string, startTime: number, endTime: number, entry: { id: string; name: string; data: string }) => ({
      id, label: id, startTime, endTime, isVisible: true, colorAdjustments: zero,
      filter: { id: entry.id, name: entry.name, intensity: 100, customLutData: entry.data },
    });
    const adjacent = {
      id: "p", title: "t", videoUri: "file:///v.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
      trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
      frameLayout: "single", frameSlots: [],
      tracks: [{
        id: "v1", type: "video", label: "video", isMuted: false, isSolo: false, volume: 1, color: "#fff",
        clips: [{
          id: "c", sourceUri: "file:///c.mp4", name: "c", duration: 8, trimStart: 0, trimEnd: 8,
          timelineOffset: 0, speed: 1, volume: 1,
        }],
      }],
      adjustmentLayers: [layer("l1", 0, 4, { ...a, id: "lut-same" }), layer("l2", 4, 8, { ...b, id: "lut-same" })],
    } as unknown as VideoProject;
    const plan = buildRenderPlan(adjacent, { quality: "high", fps: 30, codec: "h264" }) as any;
    const segments = plan.videoLayers[0].segments;
    expect(segments).toHaveLength(2);
    expect(new Set(segments.map((segment: any) => segment.look?.lutId)).size).toBe(2);
    expect(Object.keys(plan.luts)).toHaveLength(2);
  });

  it("round-trips a custom LUT filter including customLutData", async () => {
    const { entry, filter, state } = await customState();
    expect(state.selectedFilter).toBe(entry.id);
    expect(state.selectedCustomLutData).toBe(entry.data);
    expect(state.customLutName).toBe("Film");
    expect(buildApplyUpdates(state, lookup).filter).toEqual(filter);
  });

  it("omits stale customLutData for a built-in preset", async () => {
    const { state } = await customState();
    const updates = buildApplyUpdates({ ...state, selectedFilter: "warm" }, lookup);
    expect(updates.filter).toStrictEqual({ id: "warm", name: "ウォーム", intensity: 55 });
  });

  it("drops the whole filter for original", async () => {
    const { state } = await customState();
    expect(buildApplyUpdates({ ...state, selectedFilter: "original" }, lookup).filter).toBeNull();
  });

  it("derives no LUT fields from a built-in filter", () => {
    const state = deriveEditorState(project({ id: "warm", name: "ウォーム", intensity: 80 }));
    expect(state).not.toHaveProperty("selectedCustomLutData");
    expect(state).not.toHaveProperty("customLutName");
    expect(buildApplyUpdates(state, lookup).filter).toStrictEqual({ id: "warm", name: "ウォーム", intensity: 80 });
  });

  it("has a distinct Japanese message for every CubeLutError code", () => {
    const codes = [
      "EMPTY", "UNSUPPORTED_1D", "INVALID_SIZE", "INVALID_DOMAIN", "MALFORMED_LINE", "ENTRY_COUNT_MISMATCH", "TOO_LARGE",
    ] as const;
    const messages = codes.map((code) => cubeLutErrorMessage(new CubeLutError(code, "internal")));
    expect(new Set(messages).size).toBe(codes.length);
    for (const message of messages) expect(message).toMatch(/[ぁ-んァ-ヶ一-龠]/u);
    expect(messages).not.toContain(cubeLutErrorMessage(new Error("quota")));
  });
});

describe("custom LUT in color presets", () => {
  const base = { name: "Look", colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS }, filterIntensity: 55 };

  it("preserves customLutData and customLutName across save and load", async () => {
    const entry = await importCustomCubeLut(storage(), cube(1, "Film"));
    const adapter = storage();
    await saveColorPreset(adapter, { ...base, filterId: entry.id, customLutData: entry.data, customLutName: entry.name });
    const [preset] = (await loadCustomPresets(adapter)).colorPresets;
    expect(preset).toMatchObject({ filterId: entry.id, customLutData: entry.data, customLutName: "Film" });
  });

  it("omits LUT fields for a built-in filter", async () => {
    const entry = await importCustomCubeLut(storage(), cube(1, "Film"));
    const adapter = storage();
    await saveColorPreset(adapter, { ...base, filterId: "warm", customLutData: entry.data, customLutName: entry.name });
    const [preset] = (await loadCustomPresets(adapter)).colorPresets;
    expect(preset.filterId).toBe("warm");
    expect(preset).not.toHaveProperty("customLutData");
    expect(preset).not.toHaveProperty("customLutName");
  });

  it("drops missing or malformed LUT data but keeps the preset", async () => {
    for (const customLutData of [undefined, "not-base64"]) {
      const adapter = storage();
      await saveColorPreset(adapter, { ...base, filterId: "lut-legacy", customLutData, customLutName: "Old" });
      const [preset] = (await loadCustomPresets(adapter)).colorPresets;
      expect(preset.filterId).toBe("lut-legacy");
      expect(preset).not.toHaveProperty("customLutData");
      expect(preset).not.toHaveProperty("customLutName");
    }
  });
});
