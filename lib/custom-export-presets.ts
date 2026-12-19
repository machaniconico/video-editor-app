import type { ExportSettings } from "./export-service";
import { resolveCustomSize } from "./render-plan/size";

export const CUSTOM_EXPORT_PRESETS_STORAGE_KEY = "video_editor_custom_export_presets_v1";
export const MAX_CUSTOM_EXPORT_PRESETS = 12;
export const MAX_PRESET_NAME_LENGTH = 32;

type Settings = Pick<ExportSettings, "quality" | "fps" | "codec" | "customWidth">;
export interface CustomExportPreset extends Settings {
  id: string;
  name: string;
  createdAt: string;
}

export const QUALITY_LABELS: Record<Settings["quality"], string> = {
  uhd: "4K UHD", high: "高品質", medium: "標準", low: "軽量",
};

function normalizeName(value: unknown): string {
  return typeof value === "string" ? Array.from(value.trim()).slice(0, MAX_PRESET_NAME_LENGTH).join("").trimEnd() : "";
}

// Presets are shared across projects. The screen also checks the current project's narrower bounds.
function readSettings(raw: Partial<Record<keyof Settings, unknown>>): Settings | null {
  const { quality, fps, codec, customWidth } = raw;
  if (quality !== "uhd" && quality !== "high" && quality !== "medium" && quality !== "low") return null;
  if (fps !== 24 && fps !== 30 && fps !== 60) return null;
  if (codec !== "h264" && codec !== "h265") return null;
  if (customWidth === undefined) return { quality, fps, codec };
  if (typeof customWidth !== "number" || resolveCustomSize(undefined, customWidth).issue !== null) return null;
  return { quality, fps, codec, customWidth };
}

export function sanitizeCustomExportPresets(raw: unknown): CustomExportPreset[] {
  if (!Array.isArray(raw)) return [];
  const result: CustomExportPreset[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const name = normalizeName(entry.name);
    const { createdAt } = entry;
    if (!id || !name || result.some(p => p.id === id)) continue;
    if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) continue;
    const settings = readSettings(entry);
    if (!settings) continue;
    result.push({ id, name, ...settings, createdAt });
    if (result.length === MAX_CUSTOM_EXPORT_PRESETS) break;
  }
  return result;
}

export function createCustomExportPreset(
  list: readonly CustomExportPreset[],
  input: Settings & { name: string },
  now = new Date(),
): { ok: true; preset: CustomExportPreset; next: CustomExportPreset[] } |
   { ok: false; reason: "empty_name" | "duplicate_name" | "limit_reached" | "invalid_settings" } {
  const name = normalizeName(input.name);
  if (!name) return { ok: false, reason: "empty_name" };
  if (list.some(p => normalizeName(p.name).toLowerCase() === name.toLowerCase())) {
    return { ok: false, reason: "duplicate_name" };
  }
  if (list.length >= MAX_CUSTOM_EXPORT_PRESETS) return { ok: false, reason: "limit_reached" };
  const settings = readSettings(input);
  if (!settings) return { ok: false, reason: "invalid_settings" };
  const base = `preset_${now.getTime()}`;
  let id = base;
  let suffix = 0;
  while (list.some(p => p.id === id)) id = `${base}_${++suffix}`;
  const preset = { id, name, ...settings, createdAt: now.toISOString() };
  return { ok: true, preset, next: [preset, ...list] };
}

export function deleteCustomExportPreset(list: readonly CustomExportPreset[], id: string): CustomExportPreset[] {
  return list.filter(p => p.id !== id);
}

export function matchesCustomExportPreset(preset: CustomExportPreset, current: Settings): boolean {
  return preset.quality === current.quality && preset.fps === current.fps &&
    preset.codec === current.codec && preset.customWidth === current.customWidth;
}

export function formatCustomExportPresetSummary(preset: CustomExportPreset): string {
  const size = preset.customWidth === undefined ? QUALITY_LABELS[preset.quality] : `幅${preset.customWidth}px`;
  return `${size} · ${preset.fps}fps · ${preset.codec === "h265" ? "H.265" : "H.264"}`;
}

export async function loadCustomExportPresets(): Promise<CustomExportPreset[]> {
  try {
    const { default: storage } = await import("@react-native-async-storage/async-storage");
    const raw = await storage.getItem(CUSTOM_EXPORT_PRESETS_STORAGE_KEY);
    return raw ? sanitizeCustomExportPresets(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export async function saveCustomExportPresets(presets: readonly CustomExportPreset[]): Promise<void> {
  const { default: storage } = await import("@react-native-async-storage/async-storage");
  await storage.setItem(CUSTOM_EXPORT_PRESETS_STORAGE_KEY, JSON.stringify(presets));
}
