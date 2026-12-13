import { describe, expect, it, vi } from "vitest";
import { buildCaptionOverlays, CAPTION_STYLE_PRESETS } from "../lib/auto-captions";
import {
  CUSTOM_PRESETS_STORAGE_KEY, deleteCaptionPreset, deleteColorPreset, loadCustomPresets,
  sanitizePresetName, saveCaptionPreset, saveColorPreset, type AsyncStorageLike,
} from "../lib/custom-presets";
import { DEFAULT_COLOR_ADJUSTMENTS } from "../lib/editor-context";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

function storage(initial: string | null = null) {
  let value = initial;
  return {
    getItem: vi.fn(async (_key: string) => value),
    setItem: vi.fn(async (_key: string, contents: string) => { value = contents; }),
  } satisfies AsyncStorageLike;
}

const adjustments = { ...DEFAULT_COLOR_ADJUSTMENTS, warmth: 999, brightness: 12 };
const color = { id: "color", name: "朝の色", createdAt: 10, colorAdjustments: adjustments };
const caption = { id: "caption", name: "字幕", createdAt: 20, style: CAPTION_STYLE_PRESETS[2] };

describe("custom presets", () => {
  it("persists, reloads and deletes both types using the shared versioned key", async () => {
    const adapter = storage();
    await saveColorPreset(adapter, { ...color, filterId: "warm", filterIntensity: 40 });
    await saveCaptionPreset(adapter, caption);
    const { version, colorPresets, captionPresets } = await loadCustomPresets(adapter);
    expect(version).toBe(1);
    expect(colorPresets).toEqual([{ ...color, colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS, brightness: 12 }, filterId: "warm", filterIntensity: 40 }]);
    expect(captionPresets[0]).toMatchObject({
      id: caption.id, name: caption.name, createdAt: 20,
      style: { fontSize: caption.style.fontSize, background: caption.style.background, color: caption.style.color },
    });
    expect(captionPresets[0].style).not.toHaveProperty("id");
    expect(adapter.getItem).toHaveBeenCalledWith(CUSTOM_PRESETS_STORAGE_KEY);
    expect(adapter.setItem).toHaveBeenCalledWith(CUSTOM_PRESETS_STORAGE_KEY, expect.any(String));
    await deleteColorPreset(adapter, color.id);
    expect((await loadCustomPresets(adapter)).captionPresets).toEqual(captionPresets);
    await deleteCaptionPreset(adapter, caption.id);
    expect(await loadCustomPresets(adapter)).toEqual({ version: 1, colorPresets: [], captionPresets: [] });
  });

  it.each([null, "{!!", "[]", "null", '{"version":2,"colorPresets":[{}]}'])("recovers from invalid or unsupported stored value %s", async (raw) => {
    const adapter = storage(raw);
    expect(await loadCustomPresets(adapter)).toEqual({ version: 1, colorPresets: [], captionPresets: [] });
    await saveColorPreset(adapter, color);
    expect((await loadCustomPresets(adapter)).colorPresets).toHaveLength(1);
  });

  it("keeps valid entries, discards duplicate IDs and clamps corrupted values", async () => {
    const adapter = storage(JSON.stringify({
      version: 1,
      colorPresets: [null, { ...color, name: "  ", id: "invalid" }, {
        ...color, createdAt: -100, filterId: "vivid", filterIntensity: 800,
        colorAdjustments: { brightness: -1000, sharpness: -10, contrast: "90", saturation: 1000 },
      }, color],
      captionPresets: [42, { ...caption, style: [] }, {
        ...caption,
        style: { color: "bad", fontSize: 999, y: -1, alignment: "right", outline: { width: -3 }, background: { opacity: 9, paddingH: -3 } },
      }, caption],
    }));
    const value = await loadCustomPresets(adapter);
    expect(value.colorPresets).toHaveLength(1);
    expect(value.colorPresets[0]).toMatchObject({
      createdAt: 0, filterIntensity: 100,
      colorAdjustments: { brightness: -100, sharpness: 0, contrast: 0, saturation: 100 },
    });
    expect(value.captionPresets).toHaveLength(1);
    expect(value.captionPresets[0].style).toMatchObject({
      color: "#FFFFFF", fontSize: 144, y: 0, alignment: "right",
      outline: { width: 0 }, background: { opacity: 1, paddingH: 0 },
    });
  });

  it("trims whitespace and caps names without splitting surrogate pairs", async () => {
    const adapter = storage();
    const name = `  字幕\n${"🎬".repeat(50)}  `;
    const result = await saveCaptionPreset(adapter, { ...caption, name });
    expect(result.captionPresets[0].name).toBe(`字幕 ${"🎬".repeat(37)}`);
    expect(sanitizePresetName("  ナイト  ")).toBe("ナイト");
    await expect(saveCaptionPreset(adapter, { ...caption, name: " \t\x00 " })).rejects.toThrow("プリセット名");
    expect((await loadCustomPresets(adapter)).captionPresets).toHaveLength(1);
  });

  it("caps each list at 50 and retains the most recently saved entries", async () => {
    const adapter = storage();
    for (let index = 0; index < 52; index++) {
      await saveColorPreset(adapter, { ...color, id: `c-${index}` });
      await saveCaptionPreset(adapter, { ...caption, id: `s-${index}` });
    }
    const value = await loadCustomPresets(adapter);
    expect(value.colorPresets).toHaveLength(50);
    expect(value.captionPresets).toHaveLength(50);
    expect(value.colorPresets.map(({ id }) => id)).toEqual(Array.from({ length: 50 }, (_, index) => `c-${51 - index}`));
    expect(value.captionPresets[49].id).toBe("s-2");
  });

  it("updates duplicate IDs immutably and creates distinct IDs at the same timestamp", async () => {
    const adapter = storage();
    const first = await saveColorPreset(adapter, color);
    const second = await saveColorPreset(adapter, { ...color, name: "夕方" });
    expect(second.colorPresets.map(({ name }) => name)).toEqual(["夕方"]);
    expect(first.colorPresets.map(({ name }) => name)).toEqual(["朝の色"]);
    expect(adjustments.warmth).toBe(999);
    await saveCaptionPreset(adapter, { ...caption, id: undefined });
    const result = await saveCaptionPreset(adapter, { ...caption, id: undefined });
    expect(new Set(result.captionPresets.map(({ id }) => id)).size).toBe(2);
  });

  it("serializes simultaneous writes across both panels", async () => {
    const adapter = storage();
    await Promise.all([saveColorPreset(adapter, color), saveCaptionPreset(adapter, caption)]);
    const value = await loadCustomPresets(adapter);
    expect(value.colorPresets[0].id).toBe("color");
    expect(value.captionPresets[0].id).toBe("caption");
  });

  it("surfaces a storage rejection and accepts a later retry", async () => {
    const adapter = storage();
    adapter.setItem.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(saveColorPreset(adapter, color)).rejects.toThrow("storage unavailable");
    expect((await saveColorPreset(adapter, color)).colorPresets).toHaveLength(1);
  });

  it("applies saved caption styling to newly imported cues", async () => {
    const adapter = storage();
    const style = {
      ...caption.style, fontSize: 35, bold: true, italic: true, y: 90, fontFamily: "mono", alignment: "left" as const,
      shadow: { color: "rgba(0,0,0,0.5)", offsetX: 2, offsetY: 2, blur: 4 },
    };
    const { captionPresets } = await saveCaptionPreset(adapter, { ...caption, style });
    const [overlay] = buildCaptionOverlays([{ start: 1, end: 2, text: "字幕" }], captionPresets[0].style);
    expect(overlay).toMatchObject({
      text: "字幕", startTime: 1, endTime: 2, fontSize: 35, bold: true, italic: true, y: 90, alignment: "left",
      background: style.background, fontFamily: "mono", shadow: style.shadow,
    });
  });
});
