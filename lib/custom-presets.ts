import { CAPTION_STYLE_PRESETS, type CaptionStyle } from "./auto-captions";
import { isCustomLutFilterId, sanitizeCustomLutName } from "./custom-luts";
import { COLOR_ADJUSTMENT_LABELS, DEFAULT_COLOR_ADJUSTMENTS, type ColorAdjustmentKey, type ColorAdjustments } from "./editor-context";
import { decodeU8RgbBase64ToCubeLut } from "./engine/cube-lut";
import { sanitizeColorWheels, sanitizeHslAdjustments } from "./engine/hsl-color";
import { sanitizeToneCurves } from "./engine/tone-curves";
import type { AsyncStorageLike } from "./storage/project-storage";

export type { AsyncStorageLike } from "./storage/project-storage";
export const CUSTOM_PRESETS_STORAGE_KEY = "video_editor_custom_presets";
export const CUSTOM_PRESET_NAME_LIMIT = 40;
const PRESET_LIMIT = 50;

type PresetDetails = { id: string; name: string; createdAt: number };
export type CustomColorPreset = PresetDetails & {
  colorAdjustments: ColorAdjustments;
  filterId?: string;
  filterIntensity?: number;
  /** Set only for imported LUT filters, so the preset stays usable without the LUT library. */
  customLutData?: string;
  customLutName?: string;
};
export type CustomCaptionPreset = PresetDetails & { style: CaptionStyle };
export type CustomPresetStore = { version: 1; colorPresets: CustomColorPreset[]; captionPresets: CustomCaptionPreset[] };

type NewPreset<T extends PresetDetails> = Omit<T, "id" | "createdAt"> & Partial<Pick<T, "id" | "createdAt">>;

export function sanitizePresetName(value: string): string {
  return Array.from(value.replace(/[\p{Cc}]/gu, " ").trim()).slice(0, CUSTOM_PRESET_NAME_LIMIT).join("").trimEnd();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function cleanId(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w-]{1,100}$/u.test(value) ? value : undefined;
}

function cleanColor(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value.length > 48) return fallback;
  if (/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/iu.test(value)) return value;
  const rgba = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*([01](?:\.\d+)?|\.\d+)\s*\)$/iu.exec(value);
  if (!rgba) return fallback;
  const [, red, green, blue, alpha] = rgba;
  if (!alpha || Number(alpha) > 1 || [red, green, blue].some((channel) => Number(channel) > 255)) return fallback;
  return value;
}

function cleanDetails(value: Record<string, unknown>): PresetDetails | undefined {
  const id = cleanId(value.id);
  const name = typeof value.name === "string" ? sanitizePresetName(value.name) : "";
  if (!id || !name) return undefined;
  return { id, name, createdAt: Math.floor(clamp(value.createdAt, 0, Number.MAX_SAFE_INTEGER, 0)) };
}

const adjustmentKeys = Object.keys(DEFAULT_COLOR_ADJUSTMENTS) as ColorAdjustmentKey[];

function cleanColorPreset(input: unknown): CustomColorPreset | undefined {
  const value = asRecord(input);
  if (!value) return undefined;
  const details = cleanDetails(value);
  const adjustments = asRecord(value.colorAdjustments);
  if (!details || !adjustments) return undefined;
  const colorAdjustments: ColorAdjustments = { ...DEFAULT_COLOR_ADJUSTMENTS };
  for (const key of adjustmentKeys) {
    const { min, max } = COLOR_ADJUSTMENT_LABELS[key];
    colorAdjustments[key] = clamp(adjustments[key], min, max, colorAdjustments[key]);
  }
  const hsl = sanitizeHslAdjustments(adjustments.hsl);
  const colorWheels = sanitizeColorWheels(adjustments.colorWheels);
  if (hsl) colorAdjustments.hsl = hsl;
  if (colorWheels) colorAdjustments.colorWheels = colorWheels;
  const toneCurves = sanitizeToneCurves(adjustments.toneCurves);
  if (toneCurves) colorAdjustments.toneCurves = toneCurves;
  const filterId = cleanId(value.filterId);
  return {
    ...details, colorAdjustments,
    ...(filterId && { filterId, filterIntensity: clamp(value.filterIntensity, 0, 100, 100) }),
    ...(isCustomLutFilterId(filterId) && cleanCustomLut(value)),
  };
}

function cleanCustomLut(value: Record<string, unknown>): Pick<CustomColorPreset, "customLutData" | "customLutName"> | undefined {
  const data = value.customLutData;
  if (typeof data !== "string" || !decodeU8RgbBase64ToCubeLut(data)) return undefined;
  const name = typeof value.customLutName === "string" ? sanitizeCustomLutName(value.customLutName) : "";
  return { customLutData: data, customLutName: name || "Custom LUT" };
}

function cleanCaptionPreset(input: unknown): CustomCaptionPreset | undefined {
  const value = asRecord(input);
  if (!value) return undefined;
  const details = cleanDetails(value);
  const style = asRecord(value.style);
  if (!details || !style) return undefined;
  const defaults = CAPTION_STYLE_PRESETS[0];
  const outline = asRecord(style.outline);
  const background = asRecord(style.background);
  const shadow = asRecord(style.shadow);
  const fontFamily = cleanId(style.fontFamily);
  return {
    ...details,
    style: {
      color: cleanColor(style.color, defaults.color),
      fontSize: clamp(style.fontSize, 8, 144, defaults.fontSize),
      bold: typeof style.bold === "boolean" ? style.bold : defaults.bold,
      italic: style.italic === true,
      y: clamp(style.y, 0, 100, defaults.y),
      alignment: style.alignment === "left" || style.alignment === "right" ? style.alignment : "center",
      ...(fontFamily && { fontFamily }),
      ...(typeof style.letterSpacing === "number" && { letterSpacing: clamp(style.letterSpacing, -10, 30, 0) }),
      ...(typeof style.lineHeight === "number" && { lineHeight: clamp(style.lineHeight, 0.5, 3, 1.2) }),
      ...(outline && { outline: { color: cleanColor(outline.color, "#000000"), width: clamp(outline.width, 0, 20, 2) } }),
      ...(background && { background: {
        color: cleanColor(background.color, "#000000"), opacity: clamp(background.opacity, 0, 1, 0.8),
        paddingH: clamp(background.paddingH, 0, 100, 10), paddingV: clamp(background.paddingV, 0, 100, 4),
        borderRadius: clamp(background.borderRadius, 0, 100, 4),
      } }),
      ...(shadow && { shadow: {
        color: cleanColor(shadow.color, "#000000"), blur: clamp(shadow.blur, 0, 100, 4),
        offsetX: clamp(shadow.offsetX, -100, 100, 0), offsetY: clamp(shadow.offsetY, -100, 100, 2),
      } }),
    },
  };
}

function cleanList<T extends PresetDetails>(value: unknown, sanitize: (item: unknown) => T | undefined): T[] {
  const presets: T[] = [];
  if (!Array.isArray(value)) return presets;
  const seen = new Set<string>();
  for (const raw of value) {
    const item = sanitize(raw);
    if (!item || seen.has(item.id)) continue;
    presets.push(item);
    seen.add(item.id);
    if (presets.length === PRESET_LIMIT) break;
  }
  return presets;
}

async function readStore(storage: AsyncStorageLike): Promise<CustomPresetStore> {
  const raw = await storage.getItem(CUSTOM_PRESETS_STORAGE_KEY);
  let input: Record<string, unknown> | undefined;
  try {
    input = raw ? asRecord(JSON.parse(raw)) : undefined;
  } catch {
    // A malformed value can be replaced by the next successful save.
  }
  if (input?.version !== 1) return { version: 1, colorPresets: [], captionPresets: [] };
  return {
    version: 1,
    colorPresets: cleanList(input.colorPresets, cleanColorPreset),
    captionPresets: cleanList(input.captionPresets, cleanCaptionPreset),
  };
}

const pendingWrites = new WeakMap<AsyncStorageLike, Promise<CustomPresetStore>>();

export async function loadCustomPresets(storage: AsyncStorageLike): Promise<CustomPresetStore> {
  await pendingWrites.get(storage)?.catch(() => undefined);
  return readStore(storage);
}

function updateStore(storage: AsyncStorageLike, edit: (store: CustomPresetStore) => CustomPresetStore): Promise<CustomPresetStore> {
  // Both panels share a storage key. Serialize read-modify-writes within this app session.
  const pending = Promise.resolve(pendingWrites.get(storage)).catch(() => undefined).then(async () => {
    const store = edit(await readStore(storage));
    await storage.setItem(CUSTOM_PRESETS_STORAGE_KEY, JSON.stringify(store));
    return store;
  });
  pendingWrites.set(storage, pending);
  return pending.finally(() => {
    if (pendingWrites.get(storage) === pending) pendingWrites.delete(storage);
  });
}

function save<T extends PresetDetails>(
  list: T[], value: NewPreset<T>, sanitize: (input: unknown) => T | undefined,
): T[] {
  const createdAt = value.createdAt ?? Date.now();
  const usedIds = new Set(list.map(({ id }) => id));
  let id = value.id;
  if (id === undefined) {
    let sequence = 0;
    do {
      id = `preset-${createdAt}-${++sequence}`;
    } while (usedIds.has(id));
  }
  const preset = sanitize({ ...value, id, createdAt });
  if (!preset) throw new Error("プリセット名と設定を確認してください。");
  return [preset, ...list.filter((item) => item.id !== id)].slice(0, PRESET_LIMIT);
}

export function saveColorPreset(storage: AsyncStorageLike, value: NewPreset<CustomColorPreset>) {
  return updateStore(storage, (store) => ({ ...store, colorPresets: save(store.colorPresets, value, cleanColorPreset) }));
}

export function deleteColorPreset(storage: AsyncStorageLike, id: string) {
  return updateStore(storage, (store) => ({ ...store, colorPresets: store.colorPresets.filter((preset) => preset.id !== id) }));
}

export function saveCaptionPreset(storage: AsyncStorageLike, value: NewPreset<CustomCaptionPreset>) {
  return updateStore(storage, (store) => ({ ...store, captionPresets: save(store.captionPresets, value, cleanCaptionPreset) }));
}

export function deleteCaptionPreset(storage: AsyncStorageLike, id: string) {
  return updateStore(storage, (store) => ({ ...store, captionPresets: store.captionPresets.filter((preset) => preset.id !== id) }));
}
