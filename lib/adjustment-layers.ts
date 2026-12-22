import type { AdjustmentLayer, ColorAdjustments, ColorAdjustmentKey, VideoFilter } from "./editor-context";
import { sanitizeColorWheels, sanitizeHslAdjustments } from "./engine/hsl-color";
import { sanitizeToneCurves } from "./engine/tone-curves";
import { MAX_TIMELINE_SECONDS } from "./timeline-seek";

export type { AdjustmentLayer };
export const DEFAULT_ADJUSTMENT_LABEL = "調整レイヤー";
export const MAX_ADJUSTMENT_LAYERS = 64;
export const DEFAULT_ADJUSTMENT_DURATION = 5;
export const MIN_ADJUSTMENT_DURATION = 0.1;
export const EMPTY_ADJUSTMENT_LAYERS: readonly AdjustmentLayer[] = Object.freeze([]);

const signed = Object.freeze({ min: -100, max: 100 });
const positive = Object.freeze({ min: 0, max: 100 });
export const ADJUSTMENT_COLOR_RANGES: Readonly<Record<ColorAdjustmentKey, { min: number; max: number }>> = Object.freeze({
  brightness: signed,
  contrast: signed,
  saturation: signed,
  exposure: signed,
  temperature: signed,
  highlights: signed,
  shadows: signed,
  sharpness: positive,
  fade: positive,
  vignetteAmount: positive,
});
const colorKeys = Object.keys(ADJUSTMENT_COLOR_RANGES) as ColorAdjustmentKey[];

export type AdjustmentLayerInit = {
  id: string; startTime: number; endTime: number;
  label?: string; isVisible?: boolean;
  filter?: VideoFilter | null; colorAdjustments?: Partial<ColorAdjustments>;
};
export type AdjustmentLayerPatch = Omit<Partial<AdjustmentLayerInit>, "id">;
export type AdjustmentBase = { filter?: VideoFilter | null; colorAdjustments?: ColorAdjustments | null };
export type ResolvedAdjustment = { filter: VideoFilter | null; colorAdjustments: ColorAdjustments; layerIds: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function sameFields(value: Record<string, unknown>, fields: object): boolean {
  return Object.entries(fields).every(([key, field]) => value[key] === field &&
    Object.prototype.hasOwnProperty.call(value, key));
}

function exactFields(value: unknown, fields: object): boolean {
  return isRecord(value) && Object.keys(value).length === Object.keys(fields).length && sameFields(value, fields);
}

// Structural equality for plain persisted data.
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((entry, index) => sameData(entry, b[index]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameData(a[key], b[key]));
}

function normalizeFilter(value: unknown): VideoFilter | null {
  if (!isRecord(value) || !validId(value.id) || value.id === "original") return null;
  const customLutData = typeof value.customLutData === "string" ? value.customLutData : undefined;
  const filter: VideoFilter = {
    id: value.id,
    name: typeof value.name === "string" ? value.name : "",
    intensity: finite(value.intensity) ? clamp(value.intensity, 0, 100) : 100,
    ...(customLutData !== undefined ? { customLutData } : {}),
  };
  return exactFields(value, filter) ? value as unknown as VideoFilter : filter;
}

function normalizeSliders(value: unknown): ColorAdjustments {
  const color = {} as ColorAdjustments;
  for (const key of colorKeys) {
    const raw = isRecord(value) ? value[key] : undefined;
    const { min, max } = ADJUSTMENT_COLOR_RANGES[key];
    color[key] = finite(raw) ? clamp(raw, min, max) : 0;
  }
  return color;
}

// HSL, wheels and tone curves are optional: absent stays absent, and canonical input keeps its reference.
function normalizeColor(value: unknown): ColorAdjustments {
  const color = normalizeSliders(value);
  if (!isRecord(value)) return color;
  const hsl = sanitizeHslAdjustments(value.hsl);
  if (hsl) color.hsl = sameData(value.hsl, hsl) ? value.hsl as typeof hsl : hsl;
  const wheels = sanitizeColorWheels(value.colorWheels);
  if (wheels) color.colorWheels = sameData(value.colorWheels, wheels) ? value.colorWheels as typeof wheels : wheels;
  const curves = sanitizeToneCurves(value.toneCurves);
  if (curves) color.toneCurves = sameData(value.toneCurves, curves) ? value.toneCurves as typeof curves : curves;
  return color;
}

function normalizeLayer(value: Record<string, unknown>, id: string): AdjustmentLayer | undefined {
  if (!finite(value.startTime) || !finite(value.endTime)) return undefined;
  const startTime = clamp(value.startTime, 0, MAX_TIMELINE_SECONDS);
  const endTime = clamp(value.endTime, 0, MAX_TIMELINE_SECONDS);
  if (endTime <= startTime) return undefined;
  const color = normalizeColor(value.colorAdjustments);
  const fields: AdjustmentLayer = {
    id,
    label: Array.from((typeof value.label === "string" && value.label.trim()) || DEFAULT_ADJUSTMENT_LABEL).slice(0, 80).join("").trimEnd(),
    startTime,
    endTime,
    isVisible: typeof value.isVisible === "boolean" ? value.isVisible : true,
    filter: normalizeFilter(value.filter),
    colorAdjustments: exactFields(value.colorAdjustments, color) ? value.colorAdjustments as ColorAdjustments : color,
  };
  return sameFields(value, fields) ? value as unknown as AdjustmentLayer : { ...value, ...fields };
}

export function sanitizeAdjustmentLayers(value: unknown): AdjustmentLayer[] {
  if (!Array.isArray(value)) return [];
  const layers: AdjustmentLayer[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < value.length && layers.length < MAX_ADJUSTMENT_LAYERS; index++) {
    const raw: unknown = value[index];
    if (!isRecord(raw)) continue;
    const base = validId(raw.id) ? raw.id : `adj-${index}`;
    let id = base;
    let suffix = 2;
    while (ids.has(id)) id = `${base}~${suffix++}`;
    const layer = normalizeLayer(raw, id);
    if (!layer) continue;
    ids.add(id);
    layers.push(layer);
  }
  return value.length === layers.length && layers.every((layer, index) => layer === value[index]) ? value : layers;
}

export function createAdjustmentLayer(layers: readonly AdjustmentLayer[], init: AdjustmentLayerInit): AdjustmentLayer[] {
  if (!validId(init?.id) || layers.length >= MAX_ADJUSTMENT_LAYERS || layers.some((layer) => layer.id === init.id)) {
    return layers as AdjustmentLayer[];
  }
  const layer = normalizeLayer({ ...init }, init.id);
  return layer ? [...layers, layer] : layers as AdjustmentLayer[];
}

export function updateAdjustmentLayer(layers: readonly AdjustmentLayer[], id: string, patch: AdjustmentLayerPatch): AdjustmentLayer[] {
  const index = layers.findIndex((layer) => layer.id === id);
  if (index < 0 || !isRecord(patch)) return layers as AdjustmentLayer[];
  const layer = layers[index];
  const next = normalizeLayer({
    ...layer,
    label: patch.label ?? layer.label,
    startTime: patch.startTime === undefined ? layer.startTime : patch.startTime,
    endTime: patch.endTime === undefined ? layer.endTime : patch.endTime,
    isVisible: patch.isVisible ?? layer.isVisible,
    filter: patch.filter === undefined ? layer.filter : patch.filter,
    colorAdjustments: { ...layer.colorAdjustments, ...patch.colorAdjustments },
  }, id);
  if (!next) return layers as AdjustmentLayer[];
  const filterUnchanged = next.filter === layer.filter ||
    (next.filter !== null && exactFields(layer.filter, next.filter));
  if (filterUnchanged && sameData(layer.colorAdjustments, next.colorAdjustments) &&
      next.label === layer.label && next.startTime === layer.startTime &&
      next.endTime === layer.endTime && next.isVisible === layer.isVisible) return layers as AdjustmentLayer[];
  return layers.map((entry, i) => i === index ? next : entry);
}

export function removeAdjustmentLayer(layers: readonly AdjustmentLayer[], id: string): AdjustmentLayer[] {
  return layers.some((layer) => layer.id === id) ? layers.filter((layer) => layer.id !== id) : layers as AdjustmentLayer[];
}

export function toggleAdjustmentLayerVisibility(layers: readonly AdjustmentLayer[], id: string): AdjustmentLayer[] {
  const layer = layers.find((entry) => entry.id === id);
  return layer ? updateAdjustmentLayer(layers, id, { isVisible: !layer.isVisible }) : layers as AdjustmentLayer[];
}

export function resolveAdjustmentAtTime(
  layers: readonly AdjustmentLayer[] | null | undefined, time: number, base?: AdjustmentBase,
): ResolvedAdjustment {
  let filter = normalizeFilter(base?.filter);
  const sliders = normalizeSliders(base?.colorAdjustments);
  // Sanitizing copies, so the sums below never touch the caller's objects.
  const hsl = sanitizeHslAdjustments(base?.colorAdjustments?.hsl) ?? {};
  const colorWheels = sanitizeColorWheels(base?.colorAdjustments?.colorWheels) ?? {};
  const toneCurves = sanitizeToneCurves(base?.colorAdjustments?.toneCurves) ?? {};
  const layerIds: string[] = [];
  if (Number.isFinite(time)) {
    for (const layer of sanitizeAdjustmentLayers(layers)) {
      if (!layer.isVisible || time < layer.startTime || time >= layer.endTime) continue;
      layerIds.push(layer.id);
      filter = layer.filter ?? filter;
      for (const key of colorKeys) sliders[key] += layer.colorAdjustments[key];
      // Like the sliders, HSL sums unclamped here and is clamped once at the end.
      for (const id of Object.keys(layer.colorAdjustments.hsl ?? {}) as (keyof typeof hsl)[]) {
        const band = layer.colorAdjustments.hsl?.[id];
        const sum = hsl[id];
        hsl[id] = {
          hue: (sum?.hue ?? 0) + (band?.hue ?? 0),
          saturation: (sum?.saturation ?? 0) + (band?.saturation ?? 0),
          luminance: (sum?.luminance ?? 0) + (band?.luminance ?? 0),
        };
      }
      Object.assign(colorWheels, sanitizeColorWheels(layer.colorAdjustments.colorWheels));
      Object.assign(toneCurves, sanitizeToneCurves(layer.colorAdjustments.toneCurves));
    }
  }
  const colorAdjustments = normalizeColor({ ...sliders, hsl, colorWheels, toneCurves });
  return { filter: filter && { ...filter }, colorAdjustments, layerIds };
}

export function computeAdjustmentBoundaries(
  layers: readonly AdjustmentLayer[] | null | undefined, duration?: number,
): number[] {
  if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0)) return [];
  const boundaries = new Set<number>();
  for (const layer of sanitizeAdjustmentLayers(layers)) {
    if (!layer.isVisible) continue;
    for (const time of [layer.startTime, layer.endTime]) {
      if (time > 0 && (duration === undefined || time < duration)) boundaries.add(time);
    }
  }
  return [...boundaries].sort((a, b) => a - b);
}

export function defaultAdjustmentRange(currentTime: number, totalDuration: number) {
  if (!Number.isFinite(currentTime) || !Number.isFinite(totalDuration) || totalDuration < MIN_ADJUSTMENT_DURATION) return null;
  const startTime = clamp(currentTime, 0, totalDuration - MIN_ADJUSTMENT_DURATION);
  return { startTime, endTime: Math.min(totalDuration, startTime + DEFAULT_ADJUSTMENT_DURATION) };
}

export function resolveAdjustmentLayerRange(
  workArea: { inPoint: number; outPoint: number } | null | undefined,
  currentTime: number,
  totalDuration: number,
): { startTime: number; endTime: number } | null {
  if (!Number.isFinite(totalDuration) || totalDuration <= 0) return null;
  if (workArea && Number.isFinite(workArea.inPoint) && Number.isFinite(workArea.outPoint)) {
    const startTime = clamp(workArea.inPoint, 0, totalDuration);
    const endTime = clamp(workArea.outPoint, 0, totalDuration);
    if (endTime > startTime) return { startTime, endTime };
  }
  return defaultAdjustmentRange(currentTime, totalDuration);
}
