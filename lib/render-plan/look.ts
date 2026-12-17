import { decodeU8RgbBase64ToCubeLut } from "../engine/cube-lut";
import { sanitizeColorWheels, sanitizeHslAdjustments } from "../engine/hsl-color";
import { presetLooks } from "../engine/looks";
import { bakeLut } from "../engine/lut";
import type { BakedLut, LutEffect } from "../engine/lut";
import { sanitizeToneCurves } from "../engine/tone-curves";

// Inputs come from persisted projects, so every value is treated as unknown.
function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, min), max) : fallback;
}

function presetEffect(filter: unknown): LutEffect | null {
  if (filter === null || typeof filter !== "object") return null;
  const { id, intensity, customLutData } = filter as Record<string, unknown>;
  // A malformed intensity counts as 100, which is what the editor shows.
  const strength = clampFinite(intensity, 0, 100, 100);
  if (customLutData !== undefined) {
    if (typeof customLutData !== "string") return null;
    const lut = decodeU8RgbBase64ToCubeLut(customLutData);
    if (!lut) return null;
    return strength > 0 ? { type: "cube", lut, intensity: strength } : null;
  }
  if (typeof id !== "string" || id === "original" || !presetLooks.has(id)) return null;
  return strength > 0 ? { type: "preset", presetId: id, intensity: strength } : null;
}

// Only the pointwise controls. Spatial ones cannot be expressed by a lookup table.
function colorEffect(adjustments: unknown): LutEffect | null {
  if (adjustments === null || typeof adjustments !== "object") return null;
  const values = adjustments as Record<string, unknown>;
  const signed = (key: string) => clampFinite(values[key], -100, 100, 0);
  const params = {
    brightness: signed("brightness"),
    contrast: signed("contrast"),
    saturation: signed("saturation"),
    exposure: signed("exposure"),
    temperature: signed("temperature"),
    highlights: signed("highlights"),
    shadows: signed("shadows"),
    fade: clampFinite(values.fade, 0, 100, 0),
  };
  return Object.values(params).some((value) => value !== 0) ? { type: "color", params } : null;
}

function hslEffect(adjustments: unknown): LutEffect | null {
  if (adjustments === null || typeof adjustments !== "object") return null;
  const hsl = sanitizeHslAdjustments((adjustments as Record<string, unknown>).hsl);
  return hsl ? { type: "hsl", hsl } : null;
}

function wheelsEffect(adjustments: unknown): LutEffect | null {
  if (adjustments === null || typeof adjustments !== "object") return null;
  const wheels = sanitizeColorWheels((adjustments as Record<string, unknown>).colorWheels);
  return wheels ? { type: "wheels", wheels } : null;
}

function curvesEffect(adjustments: unknown): LutEffect | null {
  if (adjustments === null || typeof adjustments !== "object") return null;
  const curves = sanitizeToneCurves((adjustments as Record<string, unknown>).toneCurves);
  return curves ? { type: "curves", curves } : null;
}

/** The project's colour controls baked into one table, preset first. Null when they would change no pixel. */
export function bakeProjectLook(filter: unknown, adjustments: unknown): BakedLut | null {
  const effects = [
    presetEffect(filter), colorEffect(adjustments), hslEffect(adjustments), wheelsEffect(adjustments),
    curvesEffect(adjustments),
  ]
    .filter((effect) => effect !== null);
  if (effects.length === 0) return null;
  const baked = bakeLut(effects);
  return baked.lutId === bakeLut([]).lutId ? null : baked;
}
