import { describe, expect, it, vi } from "vitest";
import {
  CUSTOM_EXPORT_PRESETS_STORAGE_KEY,
  createCustomExportPreset,
  deleteCustomExportPreset,
  formatCustomExportPresetSummary,
  loadCustomExportPresets,
  matchesCustomExportPreset,
  sanitizeCustomExportPresets,
  saveCustomExportPresets,
} from "../lib/custom-export-presets";

const storage = vi.hoisted(() => ({ getItem: vi.fn(), setItem: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));

const now = new Date("2026-12-19T00:00:00Z");
const settings = { quality: "uhd", fps: 60, codec: "h265" } as const;
const item = { ...settings, id: "a", name: "YouTube", createdAt: now.toISOString() };
const many = Array.from({ length: 14 }, (_, i) => ({ ...item, id: String(i), name: String(i) }));

describe("sanitizeCustomExportPresets", () => {
  it.each([null, {}, "[]", 0])("rejects non-array %j", raw => {
    expect(sanitizeCustomExportPresets(raw)).toEqual([]);
  });

  it.each([
    { id: " " }, { name: 42 }, { name: "  " }, { createdAt: "bad" }, { quality: "max" },
    { fps: "30" }, { fps: 25 }, { codec: "av1" }, { customWidth: null }, { customWidth: "1280" },
    { customWidth: 3 }, { customWidth: 0 }, { customWidth: 3842 }, { customWidth: 12.5 },
  ])("drops invalid %j without losing later valid entries", patch => {
    expect(sanitizeCustomExportPresets([null, { ...item, ...patch }, item])).toEqual([item]);
  });

  it("keeps the first valid ID, trims and limits names, strips unrelated fields", () => {
    const name = "映".repeat(32);
    expect(sanitizeCustomExportPresets([{ ...item, name: "  " + name + "像 ", extra: 1 }, item]))
      .toEqual([{ ...item, name }]);
  });

  it("caps the valid subset at twelve", () => {
    expect(sanitizeCustomExportPresets([false, ...many])).toEqual(many.slice(0, 12));
  });
});

describe("createCustomExportPreset", () => {
  it("prepends a trimmed standard preset and keeps IDs unique within one millisecond", () => {
    const first = createCustomExportPreset([item], { ...settings, name: "  HD " }, now);
    if (!first.ok) throw Error(first.reason);
    expect(first.preset).toEqual({ ...item, name: "HD", id: expect.any(String) });
    expect(first.preset).not.toHaveProperty("customWidth");
    expect(first.next).toEqual([first.preset, item]);
    const second = createCustomExportPreset(first.next, { ...settings, name: "Custom", customWidth: 3840 }, now);
    if (!second.ok) throw Error(second.reason);
    expect(second.preset.id).not.toBe(first.preset.id);
    expect(second.preset.customWidth).toBe(3840);
  });

  it.each([["", "empty_name"], ["  ", "empty_name"], [" youTUBE ", "duplicate_name"]])(
    "rejects name %j", (name, reason) => {
      expect(createCustomExportPreset([item], { ...settings, name })).toEqual({ ok: false, reason });
    },
  );

  it("refuses overflow", () => {
    expect(createCustomExportPreset(many.slice(0, 12), item)).toEqual({ ok: false, reason: "limit_reached" });
  });

  it.each([0, 1, 381, 3842, NaN, Infinity])("rejects width %s", customWidth => {
    expect(createCustomExportPreset([], { ...item, customWidth })).toEqual({ ok: false, reason: "invalid_settings" });
  });
});

it("deletes only the requested ID without mutating the source", () => {
  const list = Object.freeze([item, many[0]]);
  expect(deleteCustomExportPreset(list, item.id)).toEqual([many[0]]);
  expect(deleteCustomExportPreset(list, "unknown")).toEqual([item, many[0]]);
});

it("matches all four settings including the size mode", () => {
  const custom = { ...item, customWidth: 1280 };
  expect(matchesCustomExportPreset(item, settings)).toBe(true);
  expect(matchesCustomExportPreset(custom, custom)).toBe(true);
  expect(matchesCustomExportPreset(custom, settings)).toBe(false);
  expect(matchesCustomExportPreset(item, custom)).toBe(false);
  expect(matchesCustomExportPreset(custom, { ...custom, customWidth: 720 })).toBe(false);
  expect(matchesCustomExportPreset(item, { ...settings, fps: 24 })).toBe(false);
  expect(matchesCustomExportPreset(item, { ...settings, codec: "h264" })).toBe(false);
  expect(matchesCustomExportPreset(custom, { ...custom, quality: "low" })).toBe(false);
});

it("summarizes both size modes", () => {
  expect(formatCustomExportPresetSummary(item)).toBe("4K UHD · 60fps · H.265");
  expect(formatCustomExportPresetSummary({ ...item, fps: 30, codec: "h264", customWidth: 1280 }))
    .toBe("幅1280px · 30fps · H.264");
});

it("stores JSON and safely handles invalid JSON, storage failures and malformed entries", async () => {
  await saveCustomExportPresets([item]);
  expect(storage.setItem).toHaveBeenCalledWith(CUSTOM_EXPORT_PRESETS_STORAGE_KEY, JSON.stringify([item]));
  storage.getItem.mockResolvedValueOnce("{").mockRejectedValueOnce(Error()).mockResolvedValueOnce(JSON.stringify([item, null]));
  expect(await loadCustomExportPresets()).toEqual([]);
  expect(await loadCustomExportPresets()).toEqual([]);
  expect(await loadCustomExportPresets()).toEqual([item]);
  storage.setItem.mockRejectedValueOnce(Error("full"));
  await expect(saveCustomExportPresets([])).rejects.toThrow("full");
});
