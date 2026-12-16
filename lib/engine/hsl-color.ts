import { luminance } from "./looks";

type RGB = readonly [number, number, number];

export type HslBandId = "red" | "orange" | "yellow" | "green" | "aqua" | "blue" | "purple" | "magenta";

export interface HslBandAdjustment {
  hue?: number;
  saturation?: number;
  luminance?: number;
}

export type HslAdjustments = Partial<Record<HslBandId, HslBandAdjustment>>;

export type ColorWheelZone = "shadows" | "midtones" | "highlights";

export interface ColorWheelPoint {
  hue: number;
  strength: number;
  luminance?: number;
}

export type ColorWheelAdjustments = Partial<Record<ColorWheelZone, ColorWheelPoint>>;

export interface HslBandMeta {
  id: HslBandId;
  label: string;
  centerHue: number;
  swatchHex: string;
}

export interface ColorWheelZoneMeta {
  id: ColorWheelZone;
  label: string;
}

export interface ColorWheelTintPreset {
  id: string;
  label: string;
  hue: number;
  strength: number;
}

export const HSL_BANDS: readonly HslBandMeta[] = [
  { id: "red", label: "赤", centerHue: 0, swatchHex: "#E5484D" },
  { id: "orange", label: "オレンジ", centerHue: 30, swatchHex: "#F76B15" },
  { id: "yellow", label: "黄", centerHue: 60, swatchHex: "#E5C100" },
  { id: "green", label: "緑", centerHue: 120, swatchHex: "#30A46C" },
  { id: "aqua", label: "アクア", centerHue: 180, swatchHex: "#12A594" },
  { id: "blue", label: "青", centerHue: 240, swatchHex: "#3E63DD" },
  { id: "purple", label: "紫", centerHue: 280, swatchHex: "#8E4EC6" },
  { id: "magenta", label: "マゼンタ", centerHue: 320, swatchHex: "#D6409F" },
] as const;

export const COLOR_WHEEL_ZONES: readonly ColorWheelZoneMeta[] = [
  { id: "shadows", label: "シャドウ" },
  { id: "midtones", label: "ミッドトーン" },
  { id: "highlights", label: "ハイライト" },
] as const;

export const COLOR_WHEEL_TINT_PRESETS: readonly ColorWheelTintPreset[] = [
  { id: "neutral", label: "ニュートラル", hue: 0, strength: 0 },
  { id: "warm", label: "ウォーム", hue: 30, strength: 40 },
  { id: "teal", label: "ティール", hue: 170, strength: 40 },
  { id: "cyan", label: "シアン", hue: 195, strength: 40 },
  { id: "amber", label: "アンバー", hue: 45, strength: 40 },
  { id: "rose", label: "ローズ", hue: 335, strength: 40 },
  { id: "violet", label: "バイオレット", hue: 270, strength: 40 },
] as const;

const BAND_IDS: readonly HslBandId[] = [
  "red", "orange", "yellow", "green", "aqua", "blue", "purple", "magenta",
];
const BAND_CENTERS: readonly number[] = [0, 30, 60, 120, 180, 240, 280, 320];
const ZONE_IDS: readonly ColorWheelZone[] = ["shadows", "midtones", "highlights"];

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function finiteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function clampAdjustment(value: unknown): number {
  return clamp(finiteOrZero(value), -100, 100);
}

function safeUnit(value: number): number {
  return Number.isFinite(value) ? (value <= 0 ? 0 : value >= 1 ? 1 : value) : 0;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeHue(value: unknown): number {
  const hue = finiteOrZero(value);
  return ((hue % 360) + 360) % 360;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Convert gamma-encoded RGB in [0, 1] to HSL (h in [0, 360), s/l in [0, 1]). */
export function rgbToHsl(rgb: RGB): [number, number, number] {
  const r = safeUnit(rgb[0]);
  const g = safeUnit(rgb[1]);
  const b = safeUnit(rgb[2]);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];

  const delta = max - min;
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h: number;
  if (max === r) h = (g - b) / delta + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h *= 60;
  return [((h % 360) + 360) % 360, clamp01(s), clamp01(l)];
}

/** Convert HSL (h in degrees, s/l in [0, 1]) to clamped RGB in [0, 1]. */
export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = normalizeHue(h);
  const sat = clamp01(finiteOrZero(s));
  const light = clamp01(finiteOrZero(l));
  if (sat === 0) return [light, light, light];

  const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat;
  const p = 2 * light - q;
  const hk = hue / 360;
  const channel = (offset: number): number => {
    let t = hk + offset;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [
    clamp01(channel(1 / 3)),
    clamp01(channel(0)),
    clamp01(channel(-1 / 3)),
  ];
}

/**
 * Smooth (C1) hue weights for the 8 HSL bands.
 * All weights are in [0, 1] and sum to 1 at every hue angle.
 */
export function hslBandWeights(hueDeg: number): Record<HslBandId, number> {
  const angle = normalizeHue(hueDeg);
  const weights: Record<HslBandId, number> = {
    red: 0, orange: 0, yellow: 0, green: 0, aqua: 0, blue: 0, purple: 0, magenta: 0,
  };
  for (let i = 0; i < BAND_CENTERS.length; i++) {
    const start = BAND_CENTERS[i];
    const end = i === BAND_CENTERS.length - 1 ? 360 : BAND_CENTERS[i + 1];
    if (angle >= start && angle < end) {
      const t = (angle - start) / (end - start);
      const nextWeight = 0.5 - 0.5 * Math.cos(Math.PI * t);
      weights[BAND_IDS[i]] = 1 - nextWeight;
      weights[BAND_IDS[(i + 1) % BAND_IDS.length]] += nextWeight;
      return weights;
    }
  }
  // Unreachable for a normalized angle, but keep red as the deterministic fallback.
  weights.red = 1;
  return weights;
}

/** Validate persisted HSL adjustments, clamping each control to [-100, 100]. */
export function sanitizeHslAdjustments(input: unknown): HslAdjustments | null {
  if (!isRecord(input)) return null;
  const result: HslAdjustments = {};
  let any = false;
  for (const id of BAND_IDS) {
    if (!hasOwn(input, id)) continue;
    const raw = input[id];
    if (!isRecord(raw)) continue;
    const hue = clampAdjustment(hasOwn(raw, "hue") ? raw.hue : 0);
    const saturation = clampAdjustment(hasOwn(raw, "saturation") ? raw.saturation : 0);
    const luminance = clampAdjustment(hasOwn(raw, "luminance") ? raw.luminance : 0);
    if (hue === 0 && saturation === 0 && luminance === 0) continue;
    result[id] = { hue, saturation, luminance };
    any = true;
  }
  return any ? result : null;
}

/** Validate persisted 3-way colour wheel adjustments, normalizing hue and clamping ranges. */
export function sanitizeColorWheels(input: unknown): ColorWheelAdjustments | null {
  if (!isRecord(input)) return null;
  const result: ColorWheelAdjustments = {};
  let any = false;
  for (const zone of ZONE_IDS) {
    if (!hasOwn(input, zone)) continue;
    const raw = input[zone];
    if (!isRecord(raw)) continue;
    const hue = normalizeHue(hasOwn(raw, "hue") ? raw.hue : 0);
    const strength = clamp(finiteOrZero(hasOwn(raw, "strength") ? raw.strength : 0), 0, 100);
    const lum = clamp(finiteOrZero(hasOwn(raw, "luminance") ? raw.luminance : 0), -100, 100);
    if (strength === 0 && lum === 0) continue;
    result[zone] = { hue, strength, luminance: lum };
    any = true;
  }
  return any ? result : null;
}

/** Apply the 8-band HSL selective colour adjustments to one RGB pixel. */
export function applyHslAdjustments(rgb: RGB, hsl: HslAdjustments): [number, number, number] {
  const safeRgb: [number, number, number] = [safeUnit(rgb[0]), safeUnit(rgb[1]), safeUnit(rgb[2])];
  if (!isRecord(hsl)) return safeRgb;

  let active = false;
  const bandHue = new Array<number>(BAND_IDS.length);
  const bandSat = new Array<number>(BAND_IDS.length);
  const bandLum = new Array<number>(BAND_IDS.length);
  for (let i = 0; i < BAND_IDS.length; i++) {
    const band = hsl[BAND_IDS[i]];
    const hue = band ? clampAdjustment(band.hue) : 0;
    const saturation = band ? clampAdjustment(band.saturation) : 0;
    const lum = band ? clampAdjustment(band.luminance) : 0;
    bandHue[i] = hue;
    bandSat[i] = saturation;
    bandLum[i] = lum;
    if (hue !== 0 || saturation !== 0 || lum !== 0) active = true;
  }
  if (!active) return safeRgb;

  const [h, s, l] = rgbToHsl(safeRgb);
  const chromaFade = smoothstep(0, 0.08, s);
  const weights = hslBandWeights(h);
  let dHue = 0;
  let dSat = 0;
  let dLum = 0;
  for (let i = 0; i < BAND_IDS.length; i++) {
    const weight = weights[BAND_IDS[i]];
    if (weight === 0) continue;
    dHue += weight * bandHue[i];
    dSat += weight * bandSat[i];
    dLum += weight * bandLum[i];
  }
  const nextHue = (((h + dHue * 0.30 * chromaFade) % 360) + 360) % 360;
  const nextSat = clamp01(s * (1 + dSat / 100));
  const nextLum = clamp01(l + (dLum / 100) * 0.35 * chromaFade);
  return hslToRgb(nextHue, nextSat, nextLum);
}

/** Apply 3-way colour wheels (shadows / midtones / highlights) to one RGB pixel. */
export function applyColorWheels(rgb: RGB, wheels: ColorWheelAdjustments): [number, number, number] {
  const safeRgb: [number, number, number] = [safeUnit(rgb[0]), safeUnit(rgb[1]), safeUnit(rgb[2])];
  if (!isRecord(wheels)) return safeRgb;

  const zones: { hue: number; strength: number; lum: number; active: boolean }[] = [];
  let active = false;
  for (const zone of ZONE_IDS) {
    const point = wheels[zone];
    if (!point) {
      zones.push({ hue: 0, strength: 0, lum: 0, active: false });
      continue;
    }
    const hue = normalizeHue(point.hue);
    const strength = clamp(finiteOrZero(point.strength), 0, 100);
    const lum = clamp(finiteOrZero(point.luminance), -100, 100);
    const zoneActive = strength > 0 || lum !== 0;
    if (zoneActive) active = true;
    zones.push({ hue, strength, lum, active: zoneActive });
  }
  if (!active) return safeRgb;

  const y = clamp01(luminance(safeRgb));
  const zoneWeights = [(1 - y) ** 2, 4 * y * (1 - y), y ** 2];

  let dr = 0;
  let dg = 0;
  let db = 0;
  for (let i = 0; i < zones.length; i++) {
    const { hue, strength, lum, active: zoneActive } = zones[i];
    const weight = zoneWeights[i];
    if (!zoneActive || weight === 0) continue;
    const offset = (lum / 100) * 0.20;
    let tr = 0;
    let tg = 0;
    let tb = 0;
    if (strength > 0) {
      const tint = hslToRgb(hue, 1, 0.5);
      const mean = (tint[0] + tint[1] + tint[2]) / 3;
      const amount = (strength / 100) * 0.30;
      tr = (tint[0] - mean) * amount;
      tg = (tint[1] - mean) * amount;
      tb = (tint[2] - mean) * amount;
    }
    dr += weight * (tr + offset);
    dg += weight * (tg + offset);
    db += weight * (tb + offset);
  }
  return [
    clamp01(safeRgb[0] + dr),
    clamp01(safeRgb[1] + dg),
    clamp01(safeRgb[2] + db),
  ];
}
